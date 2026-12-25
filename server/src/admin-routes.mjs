import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import { ensureMultiSlotSchema, ensureTaskPolicyColumns, hashPassword as defaultHashPassword, Paths } from "./db.mjs";
import {
  hasUserSlotsTable,
  listAllowed as listUserAllowedSlots,
  parseTarget as parseUserSlotTarget,
  replaceAllowed as replaceUserAllowedSlots,
} from "./user-slots.mjs";
import {
  isValidTaskPolicy,
  normalizeTaskPolicy,
  TASK_MODE_DEFAULT_POLICY,
  TASK_POLICIES,
  TASK_TAKEOVER_DEFAULT_POLICY,
} from "./task-policy.mjs";
import {
  accountTierLabel,
  normalizeAccountTier,
  readVerifiedTierFromRow,
  sortSlotsByTier,
} from "./model-tier.mjs";
import {
  buildProxyUrlFromFields,
  isDirectProxy,
  maskProxyUrl,
  normalizeProxyUrl,
  parseProxyFields,
  reclaimProfileLock,
  testProxyUpstream,
} from "./proxy-net.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  RELAY_ERROR_CODES,
  RELAY_MODE_LOCAL_10808,
  RELAY_PROVIDER_LOCAL_10808,
  buildSanitizedRelayConfig,
  rotateRelaySecret,
  updateRelayConfig,
} from "./relay-provider.mjs";
import {
  formatCompositeSlotTarget,
  normalizeNodeType,
  parseCompositeSlotTarget,
} from "./cluster-manager.mjs";
import {
  migrateCachedUnownedConversations,
  crawlAndMigrateUpstreamUnowned,
  auditLegacyMigratedConversations,
  pruneLegacyMigratedConversations,
  auditGhostConversations,
  pruneGhostConversations,
  quarantineLegacyMigratedConversations,
} from "./conversation-ownership-migration.mjs";

const SERVICE_NAME = "gemini-native-relay-platform";
const STORAGE_POLICY = "zero-business-data-on-disk";
const FIXED_PROXY_PROBE_URL = "https://www.google.com/generate_204";
const VALID_SLOT_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const VALID_ROLES = new Set(["user", "admin"]);
const MAX_BEACON_BODY_BYTES = 64 * 1024;
const FORBIDDEN_RELAY_KEYS = new Set([
  "relay_secret",
  "relaySecret",
  "secret",
  "x_relay_secret",
  "xRelaySecret",
  "deployCommand",
  "deploy_command",
  "relay_nodes",
  "relayNodes",
]);

function createRouteError(status, code, message) {
  const err = new Error(String(message || "Request failed"));
  err.status = Number.isInteger(status) ? status : 400;
  err.code = RELAY_ERROR_CODES.includes(code) ? code : "FORBIDDEN";
  return err;
}

function sendError(res, err, fallbackStatus = 500, fallbackCode = "UPSTREAM_BUSY", fallbackMsg = "Admin request failed") {
  if (res.headersSent || res.writableEnded) return;
  const status = Number.isInteger(err?.status) ? err.status : fallbackStatus;
  const code = RELAY_ERROR_CODES.includes(err?.code)
    ? err.code
    : status === 404
      ? "NOT_FOUND"
      : status === 403
        ? "FORBIDDEN"
        : status === 409
          ? "UPSTREAM_BUSY"
          : status === 502
            ? "PROXY_10808_ERROR"
            : fallbackCode;
  const message = String(err?.message || fallbackMsg);
  res.status(status).json({
    ok: false,
    code,
    error: message,
  });
}

function resolveDbHandle(dbInput) {
  if (!dbInput) return null;
  if (typeof dbInput.prepare === "function") return dbInput;
  if (dbInput.db && typeof dbInput.db.prepare === "function") return dbInput.db;
  return null;
}

function createConfigStore(dbHandle) {
  return {
    getConfig(key, fallback = "") {
      const row = dbHandle.prepare("SELECT value FROM system_config WHERE key = ?").get(String(key));
      return row ? row.value : fallback;
    },
    setConfig(key, value) {
      dbHandle
        .prepare(
          "INSERT INTO system_config(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        )
        .run(String(key), String(value));
    },
    getAllConfig() {
      const rows = dbHandle.prepare("SELECT key, value FROM system_config").all();
      const out = {};
      for (const r of rows) out[r.key] = r.value;
      return out;
    },
  };
}

function validateProxyUrl(raw, { allowEmpty = false } = {}) {
  const s = String(raw ?? "").trim();
  if (!s) {
    if (allowEmpty) return "";
    return normalizeProxyUrl(DEFAULT_LOCAL_PROXY_URL);
  }
  if (isDirectProxy(s)) {
    return "direct";
  }
  if (/[\r\n\s\x00-\x1f\x7f]/.test(s)) {
    throw createRouteError(400, "PROXY_10808_ERROR", "Proxy address contains invalid characters");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) && !/^(socks5h?|https?):\/\//i.test(s)) {
    throw createRouteError(400, "PROXY_10808_ERROR", "Only http://, https://, socks5h://, or direct proxy schemes are supported");
  }
  const normalized = normalizeProxyUrl(s);
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw createRouteError(400, "PROXY_10808_ERROR", "Invalid proxy address format");
  }
  if (!["socks5h:", "http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    throw createRouteError(400, "PROXY_10808_ERROR", "Only http://, https://, socks5h://, or direct proxy schemes are supported");
  }
  if (parsed.port) {
    const p = Number(parsed.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw createRouteError(400, "PROXY_10808_ERROR", "Invalid proxy port");
    }
  }
  return normalized;
}

function assertValidSlotId(slotId) {
  const id = String(slotId ?? "").trim();
  if (!VALID_SLOT_ID_RE.test(id)) {
    throw createRouteError(400, "FORBIDDEN", "Invalid slot identifier");
  }
  return id;
}

function isUniqueConstraintError(err) {
  const msg = String(err?.message || "");
  return /UNIQUE constraint failed/i.test(msg);
}

function formatUserRow(row, { remoteNodeMap = null, allowedSlots = null } = {}) {
  const remoteNodeId = String(row.remote_node_id || "").trim();
  const remoteSlotId = String(row.remote_slot_id || "").trim();
  const isRemote = Boolean(remoteNodeId && remoteSlotId);
  const remoteNode = isRemote && remoteNodeMap ? remoteNodeMap.get(remoteNodeId) || null : null;
  const remoteSlot =
    remoteNode && Array.isArray(remoteNode.remoteSlots)
      ? remoteNode.remoteSlots.find((s) => s.slotId === remoteSlotId) || null
      : null;
  const nodeName = isRemote ? remoteNode?.name || remoteNodeId : null;
  const effectiveSlotName = isRemote ? remoteSlot?.name || remoteSlotId : row.slot_name || null;
  const effectiveSlotTarget = formatCompositeSlotTarget({
    slotId: row.slot_id || null,
    remoteNodeId,
    remoteSlotId,
  });

  const normalizedAllowed = Array.isArray(allowedSlots) ? allowedSlots : [];
  const defaultEntry = normalizedAllowed.find((a) => a.isDefault) || normalizedAllowed[0] || null;
  const defaultSlotTarget = defaultEntry?.target || effectiveSlotTarget || null;

  return {
    id: row.id,
    username: row.username,
    role: row.role,
    enabled: Boolean(row.enabled),
    slot_id: row.slot_id || null,
    slotId: row.slot_id || null,
    slot_name: effectiveSlotName,
    slotName: effectiveSlotName,
    remote_node_id: remoteNodeId,
    remoteNodeId,
    remote_slot_id: remoteSlotId,
    remoteSlotId,
    node_name: nodeName,
    nodeName,
    isRemoteSlot: isRemote,
    effectiveSlotTarget: effectiveSlotTarget || null,
    defaultSlotTarget,
    allowedSlots: normalizedAllowed,
    created_at: row.created_at,
    createdAt: row.created_at,
    updated_at: row.updated_at,
    updatedAt: row.updated_at,
  };
}

function setAdminSecurityHeaders(req, res, next) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
}

function enforceStrictAdminRole(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    res.status(403).json({
      ok: false,
      code: "FORBIDDEN",
      error: "Administrator access required",
    });
    return;
  }
  next();
}

/**
 * Tolerant body parser for POST /api/admin/slots/:id/login/stop:
 * cleanly accepts navigator.sendBeacon empty body, Content-Type: text/plain, and application/json.
 */
function parseBeaconOrJsonBody(req, res, next) {
  if (req._body || req.readableEnded) {
    if (typeof req.body === "string") {
      const trimmed = req.body.trim();
      if (!trimmed) {
        req.body = {};
      } else {
        try {
          const parsed = JSON.parse(trimmed);
          req.body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { reason: trimmed.slice(0, 120) };
        } catch {
          req.body = { reason: trimmed.slice(0, 120) };
        }
      }
    } else if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      req.body = {};
    }
    next();
    return;
  }

  const chunks = [];
  let totalBytes = 0;
  let aborted = false;

  req.on("data", (chunk) => {
    if (aborted) return;
    totalBytes += chunk.length;
    if (totalBytes > MAX_BEACON_BODY_BYTES) {
      aborted = true;
      res.status(413).json({
        ok: false,
        code: "UNSUPPORTED_FILE",
        error: "Stop-login request body is too large",
      });
      return;
    }
    chunks.push(chunk);
  });

  req.on("error", () => {
    if (aborted) return;
    aborted = true;
    req.body = {};
    next();
  });

  req.on("end", () => {
    if (aborted) return;
    req._body = true;
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) {
      req.body = {};
      next();
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      req.body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { reason: raw.slice(0, 120) };
    } catch {
      req.body = { reason: raw.slice(0, 120) };
    }
    next();
  });
}

async function safeInvoke(fn, fallback = null) {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

function cleanSlotCacheDir(cacheBaseDir, slotId) {
  const baseResolved = path.resolve(cacheBaseDir);
  const cacheDir = path.resolve(baseResolved, `gemini-chrome-cache-${slotId}`);
  if (!cacheDir.startsWith(baseResolved + path.sep)) {
    return false;
  }
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function createAdminRouter({
  db,
  slotPool = null,
  loginManager = null,
  clusterManager = null,
  nodeType = "master",
  requireAuth = null,
  requireAdmin = null,
  uploadStreamRelay = null,
  getActiveUploadCount = null,
  testProxyUpstreamFn = testProxyUpstream,
  reclaimProfileLockFn = reclaimProfileLock,
  hashPasswordFn = defaultHashPassword,
  slotsDir = null,
  cacheBaseDir = "/dev/shm",
  removeDirFn = null,
  onUsersChanged = null,
} = {}) {
  const dbHandle = resolveDbHandle(db);
  if (!dbHandle) {
    throw new TypeError("createAdminRouter requires an injected db handle");
  }
  const resolvedNodeType = normalizeNodeType(nodeType || clusterManager?.nodeType || "master");
  try { ensureTaskPolicyColumns(dbHandle); } catch {}

  const parseTaskPolicyField = (body, camel, snake, fallback) => {
    const raw = body?.[camel] !== undefined ? body[camel] : body?.[snake];
    if (raw === undefined) return fallback;
    if (!isValidTaskPolicy(raw)) {
      throw createRouteError(400, "FORBIDDEN", `${camel} must be one of: ${TASK_POLICIES.join(", ")}`);
    }
    return normalizeTaskPolicy(raw, fallback);
  };

  // Ensure users table has remote_node_id / remote_slot_id columns even on lightweight mock test DBs
  try {
    const userCols = new Set(dbHandle.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
    if (userCols.size > 0) {
      if (!userCols.has("remote_node_id")) {
        dbHandle.exec("ALTER TABLE users ADD COLUMN remote_node_id TEXT NOT NULL DEFAULT ''");
      }
      if (!userCols.has("remote_slot_id")) {
        dbHandle.exec("ALTER TABLE users ADD COLUMN remote_slot_id TEXT NOT NULL DEFAULT ''");
      }
    }
  } catch {}
  try { ensureMultiSlotSchema(dbHandle); } catch {}

  // Group3-#13: Track residual slot disk cleanup tasks reliably so failed rmSync is NEVER silently swallowed!
  try {
    dbHandle.exec(`
      CREATE TABLE IF NOT EXISTS slot_cleanup_tasks (
        id TEXT PRIMARY KEY,
        slot_id TEXT NOT NULL,
        slot_name TEXT NOT NULL DEFAULT '',
        target_dir TEXT NOT NULL,
        cache_dir TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 1,
        last_error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  } catch {}

  const resolveSafeSlotCleanupTarget = (rawProfileOrSlotDir) => {
    const slotsRoot = path.resolve(resolveSlotsDir());
    const rawStr = String(rawProfileOrSlotDir || "").trim();
    if (!rawStr) {
      return { ok: false, error: "Cleanup path is empty; deletion refused" };
    }
    const candidate =
      path.basename(rawStr) === "profile" ? path.resolve(path.dirname(rawStr)) : path.resolve(rawStr);
    const rel = path.relative(slotsRoot, candidate);
    if (
      !rel ||
      rel === "." ||
      rel.startsWith("..") ||
      path.isAbsolute(rel)
    ) {
      return { ok: false, error: "Cleanup path is outside the managed slot directory; recursive deletion refused" };
    }
    try {
      if (fs.existsSync(candidate)) {
        const st = fs.lstatSync(candidate);
        if (st.isSymbolicLink()) {
          return { ok: false, error: "Cleanup path is a symbolic link; recursive deletion refused" };
        }
      }
    } catch (err) {
      return { ok: false, error: `Failed to check cleanup path: ${String(err?.message || err)}` };
    }
    return { ok: true, targetDir: candidate };
  };

  const listPendingSlotCleanups = () => {
    try {
      return dbHandle
        .prepare("SELECT * FROM slot_cleanup_tasks WHERE status != 'completed' ORDER BY updated_at DESC")
        .all()
        .map((r) => ({
          id: r.id,
          slotId: r.slot_id,
          slotName: r.slot_name,
          targetDir: r.target_dir,
          cacheDir: r.cache_dir,
          status: r.status,
          attempts: Number(r.attempts || 1),
          lastError: r.last_error || "",
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        }));
    } catch {
      return [];
    }
  };

  const attemptSlotDiskCleanup = (targetDir) => {
    const validated = resolveSafeSlotCleanupTarget(targetDir);
    if (!validated.ok) {
      return { ok: false, unsafePath: true, error: validated.error, targetDir: "" };
    }
    try {
      if (fs.existsSync(validated.targetDir)) {
        if (typeof removeDirFn === "function") {
          removeDirFn(validated.targetDir);
        } else {
          fs.rmSync(validated.targetDir, { recursive: true, force: true });
        }
      }
      if (fs.existsSync(validated.targetDir)) {
        return {
          ok: false,
          unsafePath: false,
          error: "Files remain in the target directory after cleanup (they may still be in use by a process)",
          targetDir: validated.targetDir,
        };
      }
      return { ok: true, unsafePath: false, error: "", targetDir: validated.targetDir };
    } catch (err) {
      return {
        ok: false,
        unsafePath: false,
        error: String(err?.code || err?.message || "Failed to clean up the on-disk directory").slice(0, 240),
        targetDir: validated.targetDir,
      };
    }
  };

  const buildRemoteNodeMap = () => {
    const map = new Map();
    if (clusterManager && typeof clusterManager.listNodes === "function") {
      try {
        for (const n of clusterManager.listNodes()) {
          map.set(n.id, n);
        }
      } catch {}
    }
    return map;
  };

  const configStore = createConfigStore(dbHandle);
  const resolvedCacheBaseDir = String(cacheBaseDir || "/dev/shm");
  const resolveSlotsDir = () => {
    if (slotsDir) return String(slotsDir);
    if (process.env.DATA_DIR) return path.join(process.env.DATA_DIR, "slots");
    return Paths.SLOTS_DIR;
  };

  const resolveActiveUploadCount = (poolOverview = null) => {
    if (typeof getActiveUploadCount === "function") {
      return Math.max(0, Number(getActiveUploadCount()) || 0);
    }
    if (typeof uploadStreamRelay?.getActiveUploadCount === "function") {
      return Math.max(0, Number(uploadStreamRelay.getActiveUploadCount()) || 0);
    }
    if (poolOverview && Number.isFinite(Number(poolOverview.activeUploads))) {
      return Math.max(0, Number(poolOverview.activeUploads));
    }
    return 0;
  };

  const getLoginSnapshotForSlot = async (slotId) => {
    if (!loginManager) {
      return { active: false, state: "idle", remoteMode: false, sseClients: 0 };
    }
    if (typeof loginManager.getLoginStateSnapshot === "function") {
      return loginManager.getLoginStateSnapshot(slotId);
    }
    if (typeof loginManager.getStatus === "function") {
      try {
        const s = await loginManager.getStatus(slotId);
        return {
          active: Boolean(s?.active || (s?.state && s.state !== "idle")),
          state: s?.state || "idle",
          remoteMode: Boolean(s?.remoteMode),
          sessionId: s?.sessionId || null,
          sseClients: Number(s?.sseClients || 0),
        };
      } catch {
        return { active: false, state: "idle", remoteMode: false, sseClients: 0 };
      }
    }
    return { active: false, state: "idle", remoteMode: false, sseClients: 0 };
  };

  const buildMergedSlots = async (poolStatusesInput = null) => {
    const dbRows = dbHandle.prepare("SELECT * FROM gemini_slots ORDER BY created_at ASC").all();
    const bindRows = hasUserSlotsTable(dbHandle)
      ? dbHandle
          .prepare("SELECT local_slot_id AS slot_id, COUNT(DISTINCT user_id) AS cnt FROM user_slots WHERE local_slot_id IS NOT NULL GROUP BY local_slot_id")
          .all()
      : dbHandle
          .prepare("SELECT slot_id, COUNT(*) AS cnt FROM users WHERE slot_id IS NOT NULL GROUP BY slot_id")
          .all();
    const boundCountMap = new Map(bindRows.map((r) => [r.slot_id, Number(r.cnt || 0)]));

    let rawStatuses = poolStatusesInput;
    if (!Array.isArray(rawStatuses) && typeof slotPool?.listSlotStatuses === "function") {
      try {
        rawStatuses = await slotPool.listSlotStatuses();
      } catch {
        rawStatuses = [];
      }
    }
    const statusById = new Map();
    if (Array.isArray(rawStatuses)) {
      for (const st of rawStatuses) {
        const sid = st?.slotId || st?.id;
        if (sid) statusById.set(sid, st);
      }
    }

    const defaultProxy = normalizeProxyUrl(configStore.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL));
    const slots = [];
    for (const row of dbRows) {
      const runtime = statusById.get(row.id) || {};
      const loginSnap = await getLoginSnapshotForSlot(row.id);
      const queueDepth = Math.max(
        0,
        Number(runtime.queueDepth ?? runtime.queued ?? runtime.queueLength ?? 0) || 0
      );
      const googleSignedIn = Boolean(
        runtime.googleSignedIn ?? runtime.signedIn ?? runtime.health?.googleSignedIn ?? false
      );
      const online = Boolean(runtime.online ?? runtime.ready ?? runtime.health?.online ?? false);
      const loginInProgress = Boolean(loginSnap.active || runtime.loginLocked || runtime.loginInProgress);
      const effectiveProxy = normalizeProxyUrl(row.proxy_override || defaultProxy);
      const lastCheckedAt = runtime.lastCheckedAt ?? runtime.health?.lastCheckedAt ?? null;
      const signedOutConfirmed = Boolean(lastCheckedAt && !googleSignedIn);
      const resolvedTier = signedOutConfirmed
        ? ""
        : normalizeAccountTier(
            runtime.accountTier ??
              runtime.tier ??
              (typeof slotPool?.getSlotTier === "function" ? slotPool.getSlotTier(row.id) : "") ??
              readVerifiedTierFromRow(row)
          );

      slots.push({
        id: row.id,
        slotId: row.id,
        name: row.name,
        description: row.description || "",
        enabled: Boolean(row.enabled),
        proxy_override: row.proxy_override ? maskProxyUrl(row.proxy_override) : "",
        proxyOverride: row.proxy_override ? maskProxyUrl(row.proxy_override) : "",
        effectiveProxy: maskProxyUrl(effectiveProxy),
        profile_dir: row.profile_dir,
        created_at: row.created_at,
        updated_at: row.updated_at,
        boundUsersCount: boundCountMap.get(row.id) || 0,
        taskModePolicy: normalizeTaskPolicy(row.task_mode_policy, TASK_MODE_DEFAULT_POLICY),
        task_mode_policy: normalizeTaskPolicy(row.task_mode_policy, TASK_MODE_DEFAULT_POLICY),
        taskTakeoverPolicy: normalizeTaskPolicy(row.task_takeover_policy, TASK_TAKEOVER_DEFAULT_POLICY),
        task_takeover_policy: normalizeTaskPolicy(row.task_takeover_policy, TASK_TAKEOVER_DEFAULT_POLICY),
        taskModeAvailable: Boolean(runtime.taskModeAvailable ?? runtime.health?.taskModeAvailable ?? false),
        tier: resolvedTier,
        accountTier: resolvedTier,
        googleTier: accountTierLabel(resolvedTier),
        online,
        googleSignedIn,
        signedIn: googleSignedIn,
        googleAccount: runtime.googleAccount || runtime.health?.googleAccount || "",
        loginLocked: loginInProgress,
        loginInProgress,
        loginState: loginSnap.state || "idle",
        loginSessionId: loginSnap.sessionId || null,
        queueDepth,
        busy: Boolean(runtime.busy),
        lastError: runtime.lastError || runtime.health?.error || null,
      });
    }
    return sortSlotsByTier(slots, (s) => s.tier);
  };

  const adminSubRouter = express.Router();

  // 1. Always enforce no-store security headers & strict admin RBAC on every /api/admin/* path
  adminSubRouter.use(setAdminSecurityHeaders);
  adminSubRouter.use((req, res, next) => {
    if (req.user?.fromCluster === true && req.user.role === "admin") {
      return next();
    }
    if (typeof requireAuth !== "function") {
      res.status(403).json({
        ok: false,
        code: "FORBIDDEN",
        error: "Authentication middleware is missing; admin endpoint access denied",
      });
      return;
    }
    requireAuth(req, res, next);
  });
  adminSubRouter.use(enforceStrictAdminRole);
  if (typeof requireAdmin === "function") {
    adminSubRouter.use((req, res, next) => {
      if (req.user?.fromCluster === true && req.user.role === "admin") {
        return next();
      }
      requireAdmin(req, res, next);
    });
  }

  // 2. Register sendBeacon-compatible stop endpoints BEFORE strict express.json() middleware
  adminSubRouter.post("/slots/:id/login/stop", parseBeaconOrJsonBody, async (req, res) => {
    try {
      const slotId = assertValidSlotId(req.params.id);
      if (!loginManager || typeof loginManager.stopLogin !== "function") {
        throw createRouteError(500, "UPSTREAM_BUSY", "Remote login manager is not initialized");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const reason = String(body.reason || "manual_stop").trim().slice(0, 120) || "manual_stop";
      const cancel = body.cancel !== false;
      const sessionId = body.sessionId ? String(body.sessionId).trim() : null;
      const result = await loginManager.stopLogin(slotId, { reason, cancel, sessionId });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "Failed to stop remote login");
    }
  });

  adminSubRouter.post("/cluster/nodes/:nodeId/slots/:slotId/login/stop", parseBeaconOrJsonBody, (req, res) => {
    try {
      if (resolvedNodeType !== "master" || !clusterManager) {
        throw createRouteError(400, "FORBIDDEN", "Only the master node can proxy remote login for a slave node");
      }
      const node = clusterManager.getNodeById(req.params.nodeId, { includeSecret: true });
      if (!node) {
        throw createRouteError(404, "NOT_FOUND", "Slave node not found");
      }
      const slotId = assertValidSlotId(req.params.slotId);
      res.once("finish", () => {
        setTimeout(() => {
          void clusterManager.syncNode(node.id).catch(() => {});
        }, 250).unref?.();
      });
      clusterManager.proxyHttpRequestToSlave(req, res, {
        node,
        targetPath: `/api/cluster/v1/slots/${encodeURIComponent(slotId)}/login/stop`,
      });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "Failed to stop slave node remote login");
    }
  });

  // 3. Route-scoped JSON parser (2mb limit) for all other admin endpoints
  adminSubRouter.use(express.json({ limit: "2mb" }));

  // Legacy ownership migration (ERA) + admin reassign (isolation plan §3.10)
  adminSubRouter.post("/slots/:slotId/migrate-legacy-ownership", async (req, res) => {
    try {
      const slotId = String(req.params.slotId || "").trim();
      const slot = dbHandle.prepare("SELECT id FROM gemini_slots WHERE id = ?").get(slotId);
      if (!slot) throw createRouteError(404, "NOT_FOUND", "Slot not found");
      // Nothing is auto-assigned to ERA/anyone anymore: this endpoint
      // quarantines mis-assigned legacy rows back to unassigned
      // (admin-visible only) and optionally counts unassigned upstream.
      const quarantine = quarantineLegacyMigratedConversations(dbHandle, { slotId });
      for (const q of quarantine.quarantined) {
        slotPool?.evictConversationOwnershipCache?.(q.cid, slotId);
      }
      const cached = migrateCachedUnownedConversations(dbHandle, slotId, "");
      let crawl = null;
      if (req.body?.crawlUpstream) {
        const rt = slotPool?.getSlotRuntime?.(slotId, { createIfMissing: false });
        const listFn = slotPool?.modules?.conversations?.listConversations;
        if (rt && typeof listFn === "function") {
          crawl = await crawlAndMigrateUpstreamUnowned(dbHandle, slotId, "",
            (cursor) => listFn(rt, { cursor, limit: 40 }), { force: Boolean(req.body?.force) });
        }
      }
      res.json({
        ok: true, slotId, migratedCount: 0,
        quarantinedCount: quarantine.quarantinedCount,
        keptProvenCount: quarantine.keptProvenCount,
        unassignedCount: cached.unassignedCount,
        cached, crawl,
      });
    } catch (err) { sendError(res, err); }
  });

  // Collect live upstream cids for audit/prune missing-upstream checks.
  // `complete` is true only when pagination provably finished
  // (hasMore === false or no next cursor); a partial page must never
  // drive missing-upstream deletion.
  const fetchUpstreamCids = async (slotId) => {
    const rt = slotPool?.getSlotRuntime?.(slotId, { createIfMissing: false });
    const listFn = slotPool?.modules?.conversations?.listConversations;
    if (!rt || typeof listFn !== "function") return null;
    const cids = [];
    let cursor = "";
    let complete = false;
    for (let page = 0; page < 20; page += 1) {
      const res = await listFn(rt, { cursor, limit: 100 });
      for (const it of [...(res?.pinnedItems || []), ...(res?.items || [])]) {
        const c = String(it?.cid || it?.id || "").trim().replace(/^c_/, "");
        if (c) cids.push(c);
      }
      cursor = String(res?.nextCursor || "").trim();
      if (!cursor || res?.hasMore === false) { complete = true; break; }
    }
    return { cids, complete };
  };

  adminSubRouter.get("/slots/:slotId/legacy-migration/audit", async (req, res) => {
    try {
      const slotId = String(req.params.slotId || "").trim();
      const slot = dbHandle.prepare("SELECT id FROM gemini_slots WHERE id = ?").get(slotId);
      if (!slot) throw createRouteError(404, "NOT_FOUND", "Slot not found");
      let upstreamCids = null, upstreamComplete = false, upstreamCheckError = "";
      if (req.query?.checkUpstream === "1" || req.query?.checkUpstream === "true") {
        try {
          const fetched = await fetchUpstreamCids(slotId);
          if (!fetched) upstreamCheckError = "slot runtime unavailable";
          else { upstreamCids = fetched.cids; upstreamComplete = fetched.complete; }
        } catch (err) {
          upstreamCheckError = String(err?.message || "upstream list failed");
        }
      }
      const includeAllSources = req.query?.includeAllSources === "1" || req.query?.includeAllSources === "true";
      const audit = auditLegacyMigratedConversations(dbHandle, slotId, { upstreamCids, includeAllSources });
      const ghosts = auditGhostConversations(dbHandle, slotId, { upstreamCids, upstreamComplete });
      res.json({ ok: true, ...audit, ghosts, upstreamComplete, ...(upstreamCheckError ? { upstreamCheckError } : {}) });
    } catch (err) { sendError(res, err); }
  });

  adminSubRouter.post("/slots/:slotId/legacy-migration/prune", async (req, res) => {
    try {
      const slotId = String(req.params.slotId || "").trim();
      const slot = dbHandle.prepare("SELECT id FROM gemini_slots WHERE id = ?").get(slotId);
      if (!slot) throw createRouteError(404, "NOT_FOUND", "Slot not found");
      const body = req.body && typeof req.body === "object" ? req.body : {};
      let upstreamCids = Array.isArray(body.upstreamCids) ? body.upstreamCids : null;
      // Admin-supplied upstream sets are taken as complete unless flagged otherwise.
      let upstreamComplete = upstreamCids ? body.upstreamComplete !== false : false;
      if (body.pruneMissingUpstream && !upstreamCids) {
        const fetched = await fetchUpstreamCids(slotId).catch(() => null);
        if (!fetched) {
          throw createRouteError(502, "PROXY_10808_ERROR", "Could not list upstream conversations for pruneMissingUpstream");
        }
        upstreamCids = fetched.cids;
        upstreamComplete = fetched.complete;
      }
      const result = pruneLegacyMigratedConversations(dbHandle, slotId, {
        dryRun: body.dryRun !== false,
        cids: Array.isArray(body.cids) ? body.cids : null,
        keepCids: Array.isArray(body.keepCids) ? body.keepCids : null,
        ownerUserId: String(body.ownerUserId || ""),
        pruneMissingUpstream: Boolean(body.pruneMissingUpstream),
        upstreamCids,
        upstreamComplete,
        includeAllSources: Boolean(body.includeAllSources),
        deletedByUserId: String(req.user?.id || ""),
        markDeleted: typeof slotPool?.markConversationDeleted === "function"
          ? (s, c, opts) => slotPool.markConversationDeleted(s, c, opts)
          : null,
      });
      if (!result.ok) throw createRouteError(400, "FORBIDDEN", result.error || "Prune failed");
      res.json({ ok: true, ...result });
    } catch (err) { sendError(res, err); }
  });

  // Ghost history audit/purge (all sources). Dry-run by default;
  // missing-upstream deletion requires a provably complete upstream list.
  adminSubRouter.get("/slots/:slotId/conversations/ghost-audit", async (req, res) => {
    try {
      const slotId = String(req.params.slotId || "").trim();
      const slot = dbHandle.prepare("SELECT id FROM gemini_slots WHERE id = ?").get(slotId);
      if (!slot) throw createRouteError(404, "NOT_FOUND", "Slot not found");
      let upstreamCids = null, upstreamComplete = false, upstreamCheckError = "";
      if (req.query?.checkUpstream === "1" || req.query?.checkUpstream === "true") {
        try {
          const fetched = await fetchUpstreamCids(slotId);
          if (!fetched) upstreamCheckError = "slot runtime unavailable";
          else { upstreamCids = fetched.cids; upstreamComplete = fetched.complete; }
        } catch (err) {
          upstreamCheckError = String(err?.message || "upstream list failed");
        }
      }
      const ghosts = auditGhostConversations(dbHandle, slotId, { upstreamCids, upstreamComplete });
      res.json({ ok: true, ...ghosts, ...(upstreamCheckError ? { upstreamCheckError } : {}) });
    } catch (err) { sendError(res, err); }
  });

  adminSubRouter.post("/slots/:slotId/conversations/purge-ghosts", async (req, res) => {
    try {
      const slotId = String(req.params.slotId || "").trim();
      const slot = dbHandle.prepare("SELECT id FROM gemini_slots WHERE id = ?").get(slotId);
      if (!slot) throw createRouteError(404, "NOT_FOUND", "Slot not found");
      const body = req.body && typeof req.body === "object" ? req.body : {};
      let upstreamCids = Array.isArray(body.upstreamCids) ? body.upstreamCids : null;
      let upstreamComplete = upstreamCids ? body.upstreamComplete !== false : false;
      if ((body.pruneMissingUpstream || body.checkUpstream) && !upstreamCids) {
        const fetched = await fetchUpstreamCids(slotId).catch(() => null);
        if (!fetched) {
          throw createRouteError(502, "PROXY_10808_ERROR", "Could not list upstream conversations for ghost purge");
        }
        upstreamCids = fetched.cids;
        upstreamComplete = fetched.complete;
      }
      const result = pruneGhostConversations(dbHandle, slotId, {
        dryRun: body.dryRun !== false,
        upstreamCids,
        upstreamComplete,
        pruneMissingUpstream: Boolean(body.pruneMissingUpstream),
        deletedByUserId: String(req.user?.id || ""),
        markDeleted: typeof slotPool?.markConversationDeleted === "function"
          ? (s2, c, opts) => slotPool.markConversationDeleted(s2, c, opts)
          : null,
      });
      if (!result.ok) throw createRouteError(400, "FORBIDDEN", result.error || "Ghost purge failed");
      res.json({ ok: true, ...result });
    } catch (err) { sendError(res, err); }
  });

  adminSubRouter.patch("/conversations/:cid/owner", (req, res) => {
    try {
      const cid = String(req.params.cid || "").trim().replace(/^c_/, "");
      const slotId = String(req.body?.slotId || "").trim();
      const newUserId = String(req.body?.userId || req.body?.ownerUserId || "").trim();
      if (!cid || !slotId || !newUserId) {
        throw createRouteError(400, "FORBIDDEN", "slotId, cid and userId are required");
      }
      const user = dbHandle.prepare("SELECT id, username FROM users WHERE id = ?").get(newUserId);
      if (!user) throw createRouteError(404, "NOT_FOUND", "Target user not found");
      if (slotPool?.isConversationDeleted?.(slotId, cid)) {
        throw createRouteError(404, "NOT_FOUND", "This chat has been deleted");
      }
      if (typeof slotPool?.reassignConversationOwner !== "function" ||
          !slotPool.reassignConversationOwner(slotId, cid, newUserId)) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Reassign failed");
      }
      res.json({ ok: true, slotId, cid, ownerUserId: newUserId, ownerUsername: user.username });
    } catch (err) { sendError(res, err); }
  });
  adminSubRouter.use((err, req, res, next) => {
    if (err && (err.type === "entity.parse.failed" || err instanceof SyntaxError)) {
      res.status(400).json({
        ok: false,
        code: "FORBIDDEN",
        error: "Invalid JSON request body",
      });
      return;
    }
    if (err && err.type === "entity.too.large") {
      res.status(413).json({
        ok: false,
        code: "UNSUPPORTED_FILE",
        error: "Request body exceeds the size limit",
      });
      return;
    }
    next(err);
  });

  // ================= OVERVIEW & 10808 PROXY DIAGNOSTICS =================

  adminSubRouter.get("/overview", async (req, res) => {
    try {
      const poolOverview =
        typeof slotPool?.getAdminOverview === "function"
          ? await safeInvoke(() => slotPool.getAdminOverview(), null)
          : null;
      const slots = await buildMergedSlots(Array.isArray(poolOverview?.slots) ? poolOverview.slots : null);

      const defaultProxy = normalizeProxyUrl(configStore.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL));
      let proxyResult;
      try {
        proxyResult = await testProxyUpstreamFn(defaultProxy, FIXED_PROXY_PROBE_URL);
      } catch (err) {
        proxyResult = {
          ok: false,
          tcpOpen: false,
          latencyMs: null,
          httpStatus: 0,
          error: err?.message || "Proxy connectivity check failed",
        };
      }

      const usersCounts = dbHandle
        .prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled FROM users")
        .get();
      const slotsQueueSum = slots.reduce((sum, s) => sum + (Number(s.queueDepth) || 0), 0);
      const queueDepth = Number.isFinite(Number(poolOverview?.queueDepth))
        ? Math.max(0, Number(poolOverview.queueDepth))
        : Number.isFinite(Number(poolOverview?.totalQueued))
          ? Math.max(0, Number(poolOverview.totalQueued))
          : slotsQueueSum;
      const activeUploads = resolveActiveUploadCount(poolOverview);
      const relay = buildSanitizedRelayConfig(null, { store: configStore });

      let clusterSummary = { nodeType: resolvedNodeType };
      if (clusterManager) {
        if (resolvedNodeType === "slave") {
          const keys = clusterManager.listKeys();
          clusterSummary = {
            nodeType: "slave",
            keysCount: keys.length,
            activeKeysCount: keys.filter((k) => k.enabled).length,
          };
        } else {
          const nodes = clusterManager.listNodes();
          const remoteSlots = clusterManager.listAllRemoteSlots();
          clusterSummary = {
            nodeType: "master",
            nodesCount: nodes.length,
            enabledNodesCount: nodes.filter((n) => n.enabled).length,
            onlineNodesCount: nodes.filter((n) => n.enabled && n.status === "online").length,
            remoteSlotsCount: remoteSlots.length,
            nodes,
          };
        }
      }

      res.json({
        ok: true,
        service: SERVICE_NAME,
        nodeType: resolvedNodeType,
        isSlave: resolvedNodeType === "slave",
        isMaster: resolvedNodeType === "master",
        storagePolicy: STORAGE_POLICY,
        relayMode: RELAY_MODE_LOCAL_10808,
        proxy: {
          url: maskProxyUrl(defaultProxy),
          config: parseProxyFields(defaultProxy),
          ok: Boolean(proxyResult?.ok),
          reachable: Boolean(proxyResult?.ok),
          tcpOpen: Boolean(proxyResult?.tcpOpen),
          direct: isDirectProxy(defaultProxy),
          latencyMs: proxyResult?.latencyMs ?? null,
          httpStatus: Number(proxyResult?.httpStatus || 0),
          error: proxyResult?.ok ? null : proxyResult?.error || "The proxy channel is not connecting. Ask an administrator to check the proxy configuration.",
        },
        activeUploads,
        queueDepth,
        totalQueued: queueDepth,
        usersCount: Number(usersCounts?.total || 0),
        enabledUsersCount: Number(usersCounts?.enabled || 0),
        slotsCount: slots.length,
        enabledSlotsCount: slots.filter((s) => s.enabled).length,
        signedInSlotsCount: slots.filter((s) => s.googleSignedIn).length,
        activeLoginsCount: slots.filter((s) => s.loginInProgress).length,
        slots,
        cluster: clusterSummary,
        relay,
        checkedAt: new Date().toISOString(),
      });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "Failed to load the system overview");
    }
  });

  adminSubRouter.post("/proxy/test", async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const storedDefault = normalizeProxyUrl(configStore.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL));
      let proxyUrl;
      const hasStructured =
        body.proxyMode !== undefined ||
        body.proxy_mode !== undefined ||
        body.proxyHost !== undefined ||
        body.proxy_host !== undefined ||
        body.proxyPort !== undefined ||
        body.proxy_port !== undefined;
      if (hasStructured) {
        const mode = body.proxyMode ?? body.proxy_mode ?? "http";
        const host = body.proxyHost ?? body.proxy_host ?? "";
        const port = body.proxyPort ?? body.proxy_port ?? "";
        const username = body.proxyUsername ?? body.proxy_username ?? "";
        const password = body.proxyPassword ?? body.proxy_password ?? "";
        const clearPassword = Boolean(body.clearProxyPassword ?? body.clear_proxy_password ?? false);
        const keepExistingPassword = Boolean(
          body.keepExistingProxyPassword ?? body.keep_existing_proxy_password ?? (!clearPassword && !password)
        );
        try {
          proxyUrl = buildProxyUrlFromFields({
            mode,
            host,
            port,
            username,
            password,
            existingProxyUrl: storedDefault,
            keepExistingPassword,
            clearPassword,
          });
        } catch (err) {
          throw createRouteError(400, "PROXY_10808_ERROR", err?.message || "Invalid proxy configuration");
        }
      } else {
        const rawInput =
          body.proxyUrl !== undefined
            ? body.proxyUrl
            : body.proxy !== undefined
              ? body.proxy
              : storedDefault;
        proxyUrl = validateProxyUrl(rawInput, { allowEmpty: false });
        if (!isDirectProxy(proxyUrl)) {
          try {
            const p = new URL(proxyUrl);
            if (p.password === "****" && !isDirectProxy(storedDefault)) {
              const prev = new URL(storedDefault);
              if (prev.host === p.host && prev.username === p.username && prev.password) {
                p.password = prev.password;
                proxyUrl = p.toString().replace(/\/$/, "");
              }
            }
          } catch {}
        }
      }

      const result = await testProxyUpstreamFn(proxyUrl, FIXED_PROXY_PROBE_URL);
      const ok = Boolean(result?.ok);
      const latencyMs = Number.isFinite(Number(result?.latencyMs)) ? Math.round(Number(result.latencyMs)) : null;

      res.json({
        ok,
        reachable: ok,
        proxyUrl: maskProxyUrl(proxyUrl),
        direct: isDirectProxy(proxyUrl),
        tcpOpen: Boolean(result?.tcpOpen),
        latencyMs,
        httpStatus: Number(result?.httpStatus || 0),
        error: ok ? null : result?.error || "The local 10808 relay channel is not connecting. Ask an administrator to check the proxy service.",
        code: ok ? null : "PROXY_10808_ERROR",
        message: ok
          ? `Connected (latency ${latencyMs ?? 0} ms)`
          : "The local 10808 relay channel is not connecting. Ask an administrator to check the proxy service.",
      });
    } catch (err) {
      sendError(res, err, 400, "PROXY_10808_ERROR", "The local 10808 relay channel is not connecting. Ask an administrator to check the proxy service.");
    }
  });

  // ================= USERS CRUD =================

  const buildLocalSlotNameMap = () => {
    const map = new Map();
    try {
      const rows = dbHandle.prepare("SELECT id, name FROM gemini_slots").all();
      for (const r of rows) {
        if (r?.id) map.set(String(r.id), String(r.name || r.id));
      }
    } catch {}
    return map;
  };

  const buildAdminAllowedSlotsForUser = (userId, { remoteNodeMap, localSlotMap }) => {
    const entries = listUserAllowedSlots(dbHandle, userId);
    const mapped = entries.map((e) => {
      if (e.isRemote) {
        const node = remoteNodeMap?.get(e.remoteNodeId) || null;
        const remoteSlot = Array.isArray(node?.remoteSlots)
          ? node.remoteSlots.find((s) => s.slotId === e.remoteSlotId) || null
          : null;
        const tier = normalizeAccountTier(remoteSlot?.tier || "");
        return {
          target: e.target,
          name: String(remoteSlot?.name || e.remoteSlotId),
          isRemote: true,
          nodeName: String(node?.name || e.remoteNodeId),
          tier,
          isDefault: Boolean(e.isDefault),
        };
      }
      const tier =
        typeof slotPool?.getSlotTier === "function"
          ? normalizeAccountTier(slotPool.getSlotTier(e.localSlotId))
          : "";
      return {
        target: e.target,
        name: String(localSlotMap?.get(e.localSlotId) || e.localSlotId || ""),
        isRemote: false,
        nodeName: null,
        tier,
        isDefault: Boolean(e.isDefault),
      };
    });
    return sortSlotsByTier(mapped, (s) => s.tier);
  };

  const validateSingleSlotTarget = (parsed) => {
    if (!parsed || !parsed.target) return null;
    if (parsed.isRemote) {
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "Only the master node can link users to slave node slots");
      }
      const node = clusterManager?.getNodeById?.(parsed.remoteNodeId) || null;
      if (!node) {
        throw createRouteError(400, "NOT_FOUND", "The specified slave node does not exist");
      }
      if (!VALID_SLOT_ID_RE.test(parsed.remoteSlotId)) {
        throw createRouteError(400, "FORBIDDEN", "The specified slave node slot identifier is invalid");
      }
      return {
        target: parsed.target,
        slotId: null,
        remoteNodeId: parsed.remoteNodeId,
        remoteSlotId: parsed.remoteSlotId,
      };
    }
    const slotExists = dbHandle.prepare("SELECT id FROM gemini_slots WHERE id = ?").get(parsed.localSlotId);
    if (!slotExists) {
      throw createRouteError(400, "NOT_FOUND", "The specified Gemini slot does not exist");
    }
    return {
      target: parsed.target,
      slotId: parsed.localSlotId,
      remoteNodeId: "",
      remoteSlotId: "",
    };
  };

  const resolveAndValidateUserSlotBinding = (body, existingRow = null) => {
    const hasAllowedPatch = body.allowedSlots !== undefined || body.allowed_slots !== undefined;
    const hasDefaultPatch = body.defaultSlotTarget !== undefined || body.default_slot_target !== undefined;
    const hasLegacySlotPatch =
      body.slot_id !== undefined ||
      body.slotId !== undefined ||
      body.remote_node_id !== undefined ||
      body.remoteNodeId !== undefined ||
      body.remote_slot_id !== undefined ||
      body.remoteSlotId !== undefined;

    if (!hasAllowedPatch && !hasDefaultPatch && !hasLegacySlotPatch && existingRow) {
      return {
        changed: false,
        slotId: existingRow.slot_id || null,
        remoteNodeId: String(existingRow.remote_node_id || ""),
        remoteSlotId: String(existingRow.remote_slot_id || ""),
        targets: null,
        defaultTarget: "",
      };
    }

    let rawTargets = [];
    let requestedDefault = String(
      body.defaultSlotTarget !== undefined ? body.defaultSlotTarget : (body.default_slot_target ?? "")
    ).trim();

    if (hasAllowedPatch) {
      const inputList = body.allowedSlots !== undefined ? body.allowedSlots : body.allowed_slots;
      if (!Array.isArray(inputList)) {
        throw createRouteError(400, "FORBIDDEN", "allowedSlots must be an array of slot targets");
      }
      rawTargets = inputList;
    } else if (hasLegacySlotPatch) {
      const rawSlotId = body.slot_id !== undefined ? body.slot_id : body.slotId;
      const rawRemoteNodeId = body.remote_node_id !== undefined ? body.remote_node_id : body.remoteNodeId;
      const rawRemoteSlotId = body.remote_slot_id !== undefined ? body.remote_slot_id : body.remoteSlotId;
      const parsed = parseUserSlotTarget(rawSlotId, rawRemoteNodeId, rawRemoteSlotId);
      rawTargets = parsed.target ? [parsed.target] : [];
      if (!requestedDefault && parsed.target) requestedDefault = parsed.target;
    } else if (hasDefaultPatch && existingRow) {
      rawTargets = listUserAllowedSlots(dbHandle, existingRow.id).map((e) => e.target);
    }

    const validated = [];
    const seen = new Set();
    for (const item of rawTargets) {
      const parsed =
        item && typeof item === "object"
          ? parseUserSlotTarget(item.target ?? item.slotTarget ?? item.slotId ?? "", item.remoteNodeId ?? "", item.remoteSlotId ?? "")
          : parseUserSlotTarget(item);
      if (!parsed.target || seen.has(parsed.target)) continue;
      const okItem = validateSingleSlotTarget(parsed);
      if (okItem) {
        seen.add(okItem.target);
        validated.push(okItem);
      }
    }

    const parsedDef = parseUserSlotTarget(requestedDefault).target;
    const defaultEntry =
      validated.length === 0
        ? null
        : (parsedDef && validated.find((v) => v.target === parsedDef)) || validated[0];

    return {
      changed: true,
      slotId: defaultEntry ? defaultEntry.slotId : null,
      remoteNodeId: defaultEntry ? defaultEntry.remoteNodeId : "",
      remoteSlotId: defaultEntry ? defaultEntry.remoteSlotId : "",
      targets: validated.map((v) => v.target),
      defaultTarget: defaultEntry ? defaultEntry.target : "",
    };
  };

  adminSubRouter.get("/users", (req, res) => {
    try {
      const remoteNodeMap = buildRemoteNodeMap();
      const localSlotMap = buildLocalSlotNameMap();
      const rows = dbHandle
        .prepare(
          `SELECT u.id, u.username, u.role, u.enabled, u.slot_id, u.remote_node_id, u.remote_slot_id, u.created_at, u.updated_at, s.name AS slot_name
           FROM users u LEFT JOIN gemini_slots s ON s.id = u.slot_id
           ORDER BY u.created_at ASC`
        )
        .all();
      res.json({
        ok: true,
        users: rows.map((row) =>
          formatUserRow(row, {
            remoteNodeMap,
            allowedSlots: buildAdminAllowedSlotsForUser(row.id, { remoteNodeMap, localSlotMap }),
          })
        ),
      });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "Failed to load the user list");
    }
  });

  adminSubRouter.post("/users", (req, res) => {
    try {
      const body = req.body || {};
      const username = String(body.username ?? "").trim();
      const password = String(body.password ?? "");
      const role = body.role === undefined || body.role === "" ? "user" : String(body.role).trim();
      const enabled = body.enabled === undefined ? true : Boolean(body.enabled);

      if (!username || username.length > 100) {
        throw createRouteError(400, "FORBIDDEN", "Username must not be empty and must be at most 100 characters");
      }
      if (!password || password.length < 4) {
        throw createRouteError(400, "FORBIDDEN", "Password must not be empty and must be at least 4 characters");
      }
      if (!VALID_ROLES.has(role)) {
        throw createRouteError(400, "FORBIDDEN", "Invalid user role; only user or admin are supported");
      }

      const binding = resolveAndValidateUserSlotBinding(body, null);

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      try {
        dbHandle
          .prepare(
            "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, remote_node_id, remote_slot_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
          )
          .run(
            id,
            username,
            hashPasswordFn(password),
            role,
            enabled ? 1 : 0,
            binding.slotId,
            binding.remoteNodeId,
            binding.remoteSlotId,
            now,
            now
          );
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw createRouteError(409, "UPSTREAM_BUSY", "Username already exists");
        }
        throw err;
      }

      if (binding.targets !== null) {
        replaceUserAllowedSlots(dbHandle, id, binding.targets, binding.defaultTarget);
      }

      const remoteNodeMap = buildRemoteNodeMap();
      const localSlotMap = buildLocalSlotNameMap();
      const created = dbHandle
        .prepare(
          `SELECT u.id, u.username, u.role, u.enabled, u.slot_id, u.remote_node_id, u.remote_slot_id, u.created_at, u.updated_at, s.name AS slot_name
           FROM users u LEFT JOIN gemini_slots s ON s.id = u.slot_id
           WHERE u.id = ?`
        )
        .get(id);

      try{onUsersChanged?.();}catch{}
      res.status(201).json({
        ok: true,
        id,
        user: formatUserRow(created, {
          remoteNodeMap,
          allowedSlots: buildAdminAllowedSlotsForUser(id, { remoteNodeMap, localSlotMap }),
        }),
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to create user");
    }
  });

  const handleUpdateUser = (req, res) => {
    try {
      const id = String(req.params.id || "").trim();
      const existing = dbHandle.prepare("SELECT * FROM users WHERE id = ?").get(id);
      if (!existing) {
        throw createRouteError(404, "NOT_FOUND", "User not found");
      }

      const body = req.body || {};
      const username = body.username !== undefined ? String(body.username).trim() : existing.username;
      const role = body.role !== undefined ? String(body.role).trim() : existing.role;
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : Boolean(existing.enabled);
      const hasPasswordPatch = body.password !== undefined && String(body.password) !== "";

      if (!username || username.length > 100) {
        throw createRouteError(400, "FORBIDDEN", "Username must not be empty and must be at most 100 characters");
      }
      if (!VALID_ROLES.has(role)) {
        throw createRouteError(400, "FORBIDDEN", "Invalid user role; only user or admin are supported");
      }
      if (hasPasswordPatch && String(body.password).length < 4) {
        throw createRouteError(400, "FORBIDDEN", "New password must be at least 4 characters");
      }
      if (id === req.user.id) {
        if (!enabled) {
          throw createRouteError(400, "FORBIDDEN", "You cannot disable the administrator account you are signed in with");
        }
        if (role !== "admin") {
          throw createRouteError(400, "FORBIDDEN", "You cannot demote the administrator account you are signed in with");
        }
      }

      const binding = resolveAndValidateUserSlotBinding(body, existing);

      const now = new Date().toISOString();
      const nextPasswordHash = hasPasswordPatch ? hashPasswordFn(String(body.password)) : existing.password_hash;

      try {
        dbHandle
          .prepare(
            "UPDATE users SET username = ?, password_hash = ?, role = ?, enabled = ?, slot_id = ?, remote_node_id = ?, remote_slot_id = ?, updated_at = ? WHERE id = ?"
          )
          .run(
            username,
            nextPasswordHash,
            role,
            enabled ? 1 : 0,
            binding.slotId,
            binding.remoteNodeId,
            binding.remoteSlotId,
            now,
            id
          );
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw createRouteError(409, "UPSTREAM_BUSY", "Username already exists");
        }
        throw err;
      }

      if (binding.changed && binding.targets !== null) {
        replaceUserAllowedSlots(dbHandle, id, binding.targets, binding.defaultTarget);
      }

      if (!enabled || hasPasswordPatch) {
        dbHandle.prepare("DELETE FROM web_sessions WHERE user_id = ?").run(id);
      }
      const remoteNodeMap = buildRemoteNodeMap();
      const localSlotMap = buildLocalSlotNameMap();
      const updated = dbHandle
        .prepare(
          `SELECT u.id, u.username, u.role, u.enabled, u.slot_id, u.remote_node_id, u.remote_slot_id, u.created_at, u.updated_at, s.name AS slot_name
           FROM users u LEFT JOIN gemini_slots s ON s.id = u.slot_id
           WHERE u.id = ?`
        )
        .get(id);

      try{onUsersChanged?.();}catch{}
      res.json({
        ok: true,
        user: formatUserRow(updated, {
          remoteNodeMap,
          allowedSlots: buildAdminAllowedSlotsForUser(id, { remoteNodeMap, localSlotMap }),
        }),
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to update user");
    }
  };

  adminSubRouter.patch("/users/:id", handleUpdateUser);
  adminSubRouter.put("/users/:id", handleUpdateUser);

  adminSubRouter.delete("/users/:id", (req, res) => {
    try {
      const id = String(req.params.id || "").trim();
      if (id === req.user.id) {
        throw createRouteError(400, "FORBIDDEN", "You cannot delete the administrator account you are signed in with");
      }
      const existing = dbHandle.prepare("SELECT id FROM users WHERE id = ?").get(id);
      if (!existing) {
        throw createRouteError(404, "NOT_FOUND", "User not found");
      }
      dbHandle.prepare("DELETE FROM web_sessions WHERE user_id = ?").run(id);
      dbHandle.prepare("DELETE FROM users WHERE id = ?").run(id);
      try{onUsersChanged?.();}catch{}
      res.json({ ok: true, id, deleted: true });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to delete user");
    }
  });

  adminSubRouter.post("/gateway/sync",(req,res)=>{try{onUsersChanged?.();}catch{}res.json({ok:true});});
  // ================= SLOTS CRUD & RESET =================

  adminSubRouter.get("/slots", async (req, res) => {
    try {
      const slots = await buildMergedSlots();
      const pendingCleanups = listPendingSlotCleanups();
      res.json({ ok: true, slots, pendingCleanups });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "Failed to load the slot list");
    }
  });

  adminSubRouter.get("/slots/cleanups", (req, res) => {
    try {
      res.json({ ok: true, pendingCleanups: listPendingSlotCleanups() });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "Failed to load pending slot cleanup tasks");
    }
  });

  adminSubRouter.post("/slots/cleanups/:cleanupId/retry", (req, res) => {
    try {
      const cleanupId = String(req.params.cleanupId || "").trim();
      const row = dbHandle.prepare("SELECT * FROM slot_cleanup_tasks WHERE id = ?").get(cleanupId);
      if (!row) {
        throw createRouteError(404, "NOT_FOUND", "Cleanup task not found");
      }
      const attempt = attemptSlotDiskCleanup(row.target_dir);
      if (attempt.unsafePath) {
        throw createRouteError(400, "FORBIDDEN", attempt.error);
      }
      if (row.slot_id) {
        cleanSlotCacheDir(resolvedCacheBaseDir, row.slot_id);
      }
      const nowIso = new Date().toISOString();
      const nextAttempts = Number(row.attempts || 0) + 1;
      if (attempt.ok) {
        dbHandle
          .prepare("UPDATE slot_cleanup_tasks SET status = 'completed', attempts = ?, last_error = '', updated_at = ? WHERE id = ?")
          .run(nextAttempts, nowIso, cleanupId);
        res.json({
          ok: true,
          id: cleanupId,
          slotId: row.slot_id,
          diskCleaned: true,
          status: "completed",
          attempts: nextAttempts,
        });
        return;
      }
      dbHandle
        .prepare("UPDATE slot_cleanup_tasks SET status = 'pending', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?")
        .run(nextAttempts, attempt.error, nowIso, cleanupId);
      res.json({
        ok: true,
        id: cleanupId,
        slotId: row.slot_id,
        diskCleaned: false,
        status: "pending",
        attempts: nextAttempts,
        cleanupError: attempt.error,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to retry slot directory cleanup");
    }
  });

  adminSubRouter.post("/slots", async (req, res) => {
    try {
      const body = req.body || {};
      const name = String(body.name ?? "").trim();
      const description = String(body.description ?? "");
      const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
      const rawProxyOverride = body.proxy_override !== undefined ? body.proxy_override : body.proxyOverride;
      const proxyOverride = validateProxyUrl(rawProxyOverride ?? "", { allowEmpty: true });
      const taskModePolicy = parseTaskPolicyField(body, "taskModePolicy", "task_mode_policy", TASK_MODE_DEFAULT_POLICY);
      const taskTakeoverPolicy = parseTaskPolicyField(body, "taskTakeoverPolicy", "task_takeover_policy", TASK_TAKEOVER_DEFAULT_POLICY);

      if (!name || name.length > 100) {
        throw createRouteError(400, "FORBIDDEN", "Slot name must not be empty and must be at most 100 characters");
      }

      const id = `slot-${crypto.randomBytes(4).toString("hex")}`;
      const slotRootDir = path.join(resolveSlotsDir(), id);
      const profileDir = path.join(slotRootDir, "profile");
      fs.mkdirSync(profileDir, { recursive: true });

      const now = new Date().toISOString();
      try {
        dbHandle
          .prepare(
            "INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, task_mode_policy, task_takeover_policy, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
          )
          .run(id, name, description, enabled ? 1 : 0, proxyOverride, profileDir, taskModePolicy, taskTakeoverPolicy, now, now);
      } catch (err) {
        try {
          fs.rmSync(slotRootDir, { recursive: true, force: true });
        } catch {}
        if (isUniqueConstraintError(err)) {
          throw createRouteError(409, "UPSTREAM_BUSY", "Slot name already exists");
        }
        throw err;
      }

      if (typeof slotPool?.reloadSlots === "function") {
        await safeInvoke(() => slotPool.reloadSlots());
      }

      const slots = await buildMergedSlots();
      const createdSlot = slots.find((s) => s.id === id) || null;
      try{onUsersChanged?.();}catch{}
      res.status(201).json({
        ok: true,
        id,
        slot: createdSlot,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to create slot");
    }
  });

  const handleUpdateSlot = async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      const existing = dbHandle.prepare("SELECT * FROM gemini_slots WHERE id = ?").get(id);
      if (!existing) {
        throw createRouteError(404, "NOT_FOUND", "Slot not found");
      }

      const body = req.body || {};
      const name = body.name !== undefined ? String(body.name).trim() : existing.name;
      const description = body.description !== undefined ? String(body.description) : existing.description;
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : Boolean(existing.enabled);
      const hasProxyPatch = body.proxy_override !== undefined || body.proxyOverride !== undefined;
      const rawProxyOverride = body.proxy_override !== undefined ? body.proxy_override : body.proxyOverride;
      const proxyOverride = hasProxyPatch
        ? validateProxyUrl(rawProxyOverride ?? "", { allowEmpty: true })
        : existing.proxy_override;
      const taskModePolicy = parseTaskPolicyField(
        body, "taskModePolicy", "task_mode_policy",
        normalizeTaskPolicy(existing.task_mode_policy, TASK_MODE_DEFAULT_POLICY),
      );
      const taskTakeoverPolicy = parseTaskPolicyField(
        body, "taskTakeoverPolicy", "task_takeover_policy",
        normalizeTaskPolicy(existing.task_takeover_policy, TASK_TAKEOVER_DEFAULT_POLICY),
      );

      if (!name || name.length > 100) {
        throw createRouteError(400, "FORBIDDEN", "Slot name must not be empty and must be at most 100 characters");
      }

      try {
        dbHandle
          .prepare(
            "UPDATE gemini_slots SET name = ?, description = ?, enabled = ?, proxy_override = ?, task_mode_policy = ?, task_takeover_policy = ?, updated_at = ? WHERE id = ?"
          )
          .run(name, description, enabled ? 1 : 0, proxyOverride, taskModePolicy, taskTakeoverPolicy, new Date().toISOString(), id);
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw createRouteError(409, "UPSTREAM_BUSY", "Slot name already exists");
        }
        throw err;
      }

      if (!enabled && typeof loginManager?.stopLogin === "function") {
        await safeInvoke(() => loginManager.stopLogin(id, { reason: "slot_disabled", cancel: true, skipRewarm: true }));
      }
      if (typeof slotPool?.reloadSlots === "function") {
        await safeInvoke(() => slotPool.reloadSlots());
      }

      const slots = await buildMergedSlots();
      const updatedSlot = slots.find((s) => s.id === id) || null;
      res.json({
        ok: true,
        slot: updatedSlot,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to update slot");
    }
  };

  adminSubRouter.patch("/slots/:id", handleUpdateSlot);
  adminSubRouter.put("/slots/:id", handleUpdateSlot);

  adminSubRouter.delete("/slots/:id", async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      const existing = dbHandle.prepare("SELECT * FROM gemini_slots WHERE id = ?").get(id);
      if (!existing) {
        throw createRouteError(404, "NOT_FOUND", "Slot not found");
      }

      if (typeof loginManager?.stopLogin === "function") {
        await safeInvoke(() => loginManager.stopLogin(id, { reason: "slot_deleted", cancel: true, skipRewarm: true }));
      }
      if (typeof slotPool?.stopSlot === "function") {
        await safeInvoke(() => slotPool.stopSlot(id));
      } else if (typeof slotPool?.suspendSlotForLogin === "function") {
        await safeInvoke(() => slotPool.suspendSlotForLogin(id));
      }

      await safeInvoke(() => reclaimProfileLockFn(existing.profile_dir));
      dbHandle.prepare("DELETE FROM gemini_slots WHERE id = ?").run(id);
      try { dbHandle.prepare("DELETE FROM deleted_conversations WHERE slot_id = ?").run(id); } catch {}
      try { slotPool?._deletedCids?.delete?.(id); } catch {}

      const diskResult = attemptSlotDiskCleanup(existing.profile_dir);
      const cacheCleaned = cleanSlotCacheDir(resolvedCacheBaseDir, id);

      let cleanupTask = null;
      if (!diskResult.ok) {
        const taskId = `cleanup_${crypto.randomBytes(6).toString("hex")}`;
        const nowIso = new Date().toISOString();
        const storedTarget = diskResult.targetDir || String(existing.profile_dir || "");
        dbHandle
          .prepare(
            `INSERT INTO slot_cleanup_tasks(id, slot_id, slot_name, target_dir, cache_dir, status, attempts, last_error, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?)`
          )
          .run(taskId, id, String(existing.name || ""), storedTarget, resolvedCacheBaseDir, diskResult.error, nowIso, nowIso);
        cleanupTask = {
          id: taskId,
          slotId: id,
          slotName: String(existing.name || ""),
          targetDir: storedTarget,
          status: "pending",
          attempts: 1,
          lastError: diskResult.error,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
      }

      if (typeof slotPool?.reloadSlots === "function") {
        await safeInvoke(() => slotPool.reloadSlots());
      }

      res.json({
        ok: true,
        id,
        deleted: true,
        dbRemoved: true,
        diskCleaned: Boolean(diskResult.ok),
        cacheCleaned: Boolean(cacheCleaned),
        cleanupError: diskResult.ok ? "" : diskResult.error,
        cleanupTask,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to delete slot");
    }
  });

  adminSubRouter.post("/slots/:id/reset", async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      const existing = dbHandle.prepare("SELECT * FROM gemini_slots WHERE id = ?").get(id);
      if (!existing) {
        throw createRouteError(404, "NOT_FOUND", "Slot not found");
      }

      if (typeof loginManager?.stopLogin === "function") {
        await safeInvoke(() => loginManager.stopLogin(id, { reason: "slot_reset", cancel: true, skipRewarm: true }));
      }

      let result = null;
      if (typeof slotPool?.resetSlot === "function") {
        result = await slotPool.resetSlot(id);
      }

      await safeInvoke(() => reclaimProfileLockFn(existing.profile_dir));
      const cacheCleaned = cleanSlotCacheDir(resolvedCacheBaseDir, id);

      res.json({
        ok: true,
        slotId: id,
        reset: true,
        cacheCleaned,
        result,
      });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "Failed to reset the slot sign-in state");
    }
  });

  // ================= REMOTE LOGIN WIZARD ROUTES =================

  adminSubRouter.post("/slots/:id/login/start", async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      if (!loginManager || typeof loginManager.startLogin !== "function") {
        throw createRouteError(500, "UPSTREAM_BUSY", "Remote login manager is not initialized");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await loginManager.startLogin(id, req.user.id, {
        email: String(body.email || ""),
        openRemoteBrowser: body.openRemoteBrowser !== false,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "Failed to start remote login");
    }
  });

  adminSubRouter.post("/slots/:id/login/input", async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      if (!loginManager || typeof loginManager.sendInput !== "function") {
        throw createRouteError(500, "UPSTREAM_BUSY", "Remote login manager is not initialized");
      }
      const result = await loginManager.sendInput(id, req.body || {});
      res.json({ ok: true, ...result });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "Failed to send remote login input");
    }
  });

  adminSubRouter.get("/slots/:id/login/stream", (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      if (!loginManager || typeof loginManager.attachStream !== "function") {
        throw createRouteError(500, "UPSTREAM_BUSY", "Remote login manager is not initialized");
      }
      loginManager.attachStream(id, req, res);
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "Failed to start the remote login screen stream");
    }
  });

  adminSubRouter.get("/slots/:id/login/status", async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      if (!loginManager || typeof loginManager.getStatus !== "function") {
        throw createRouteError(500, "UPSTREAM_BUSY", "Remote login manager is not initialized");
      }
      const status = await loginManager.getStatus(id);
      res.json({ ok: true, ...status });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "Failed to load the remote login status");
    }
  });

  // ================= SANITIZED RELAY CONFIG & SECRET ROTATION =================

  adminSubRouter.get("/relay/config", (req, res) => {
    try {
      const config = buildSanitizedRelayConfig(null, { store: configStore });
      res.json({ ok: true, config });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "Failed to read the relay configuration");
    }
  });

  adminSubRouter.put("/relay/config", async (req, res) => {
    try {
      const patch = req.body;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw createRouteError(400, "FORBIDDEN", "Invalid configuration update request");
      }

      for (const key of Object.keys(patch)) {
        if (FORBIDDEN_RELAY_KEYS.has(key) || /secret|deploy.?command/i.test(key)) {
          throw createRouteError(
            400,
            "FORBIDDEN",
            "Security notice: writing a plaintext relay key through the configuration endpoint is not allowed. Use the regenerate-key feature instead."
          );
        }
      }

      const rawProvider = patch.relay_provider !== undefined ? patch.relay_provider : patch.relayProvider;
      if (rawProvider !== undefined && String(rawProvider).trim() !== "" && String(rawProvider).trim() !== RELAY_PROVIDER_LOCAL_10808) {
        throw createRouteError(
          400,
          "FORBIDDEN",
          "Security policy locks relaying to the local 10808 streaming mode; switching to an external relay node is not allowed"
        );
      }

      const rawMode = patch.relay_mode !== undefined ? patch.relay_mode : patch.relayMode;
      if (rawMode !== undefined && String(rawMode).trim() !== "" && String(rawMode).trim() !== RELAY_MODE_LOCAL_10808) {
        throw createRouteError(400, "FORBIDDEN", "Security policy locks relaying to the local 10808 streaming mode");
      }

      const rawProxy = patch.default_proxy !== undefined ? patch.default_proxy : patch.defaultProxy;
      const hasStructuredProxy =
        patch.proxyMode !== undefined ||
        patch.proxy_mode !== undefined ||
        patch.proxyHost !== undefined ||
        patch.proxy_host !== undefined ||
        patch.proxyPort !== undefined ||
        patch.proxy_port !== undefined;
      if (rawProxy !== undefined && !hasStructuredProxy) {
        validateProxyUrl(rawProxy, { allowEmpty: false });
      }

      const prevProxy = normalizeProxyUrl(configStore.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL));
      const config = updateRelayConfig(patch, { store: configStore });
      const nextProxyRaw = normalizeProxyUrl(configStore.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL));

      if (nextProxyRaw !== prevProxy && typeof slotPool?.reloadSlots === "function") {
        await safeInvoke(() => slotPool.reloadSlots());
      }

      res.json({
        ok: true,
        message: "Configuration updated and in effect",
        config,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to update the relay configuration");
    }
  });

  adminSubRouter.post("/relay/rotate-secret", (req, res) => {
    try {
      const rotated = rotateRelaySecret({ store: configStore });
      res.json({
        ok: true,
        message: "Key rotated and in effect",
        ...rotated,
      });
    } catch (err) {
      sendError(res, err, 500, "FORBIDDEN", "Failed to rotate the relay key");
    }
  });

  // ================= MULTI-NODE CLUSTER (SLAVE KEYS & MASTER NODES) =================

  // --- Slave Connection Keys (used by Master to authenticate against this Slave) ---
  adminSubRouter.get("/cluster/keys", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Cluster manager is not initialized");
      }
      res.json({
        ok: true,
        nodeType: resolvedNodeType,
        keys: clusterManager.listKeys(),
      });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "Failed to load the connection key list");
    }
  });

  adminSubRouter.post("/cluster/keys", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Cluster manager is not initialized");
      }
      if (resolvedNodeType !== "slave") {
        throw createRouteError(400, "FORBIDDEN", "This is the master node (MASTER). Only a slave node (NODE_TYPE=slave) can create a master connection key.");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const created = clusterManager.createKey({ name: body.name || "" });
      try{onUsersChanged?.();}catch{}
      res.status(201).json({
        ok: true,
        key: created,
        plainKey: created.key,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to create connection key");
    }
  });

  adminSubRouter.patch("/cluster/keys/:id", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Cluster manager is not initialized");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const updated = clusterManager.updateKey(req.params.id, {
        name: body.name,
        enabled: body.enabled,
      });
      res.json({ ok: true, key: updated });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to update connection key");
    }
  });

  adminSubRouter.delete("/cluster/keys/:id", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Cluster manager is not initialized");
      }
      const result = clusterManager.deleteKey(req.params.id);
      res.json({ ok: true, id: result.id, deleted: true });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to delete connection key");
    }
  });

  // --- Master Slave-Node Registry & Remote Slot Management ---
  adminSubRouter.get("/cluster/nodes", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Cluster manager is not initialized");
      }
      res.json({
        ok: true,
        nodeType: resolvedNodeType,
        nodes: clusterManager.listNodes(),
        remoteSlots: clusterManager.listAllRemoteSlots(),
      });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "Failed to load the slave node list");
    }
  });

  adminSubRouter.post("/cluster/nodes/test", async (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Cluster manager is not initialized");
      }
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "Only the master node can test slave node connections");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      let apiKey = String(body.apiKey || body.api_key || "").trim();
      let protocol = body.protocol;
      let host = body.host;
      let port = body.port;
      let baseUrl = body.baseUrl || body.base_url || "";
      if (body.nodeId) {
        const existing = clusterManager.getNodeById(body.nodeId, { includeSecret: true });
        if (!existing) {
          throw createRouteError(404, "NOT_FOUND", "Slave node not found");
        }
        if (!apiKey) apiKey = existing.apiKey;
        if (!baseUrl && !host) {
          protocol = existing.protocol;
          host = existing.host;
          port = existing.port;
          baseUrl = existing.baseUrl;
        }
      }
      const result = await clusterManager.testSlaveConnection({
        protocol,
        host,
        port,
        baseUrl,
        apiKey,
      });
      res.json(result);
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to test the slave node connection");
    }
  });

  adminSubRouter.post("/cluster/nodes", async (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Cluster manager is not initialized");
      }
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "This is a slave node (SLAVE). Only the master node can add slave nodes.");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const allowOffline = Boolean(body.allowOffline);
      const apiKey = String(body.apiKey ?? body.api_key ?? "").trim();
      if (!allowOffline) {
        const probe = await clusterManager.testSlaveConnection({
          protocol: body.protocol,
          host: body.host,
          port: body.port,
          baseUrl: body.baseUrl ?? body.base_url ?? "",
          apiKey,
        });
        if (!probe.ok) {
          throw createRouteError(400, "FORBIDDEN", probe.error || "Could not connect to the slave node. Check the IP address, port, and key.");
        }
      }
      const created = clusterManager.createNode({
        name: body.name,
        protocol: body.protocol,
        host: body.host,
        port: body.port,
        baseUrl: body.baseUrl ?? body.base_url ?? "",
        apiKey,
        enabled: body.enabled !== false,
      });
      const synced = await clusterManager.syncNode(created.id).catch((err) => ({
        ok: false,
        node: created,
        error: err?.message || "Sync failed",
      }));
      try{onUsersChanged?.();}catch{}
      res.status(201).json({
        ok: true,
        id: created.id,
        node: synced.node || created,
        syncOk: Boolean(synced.ok),
        syncError: synced.error || null,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to add slave node");
    }
  });

  const handleUpdateClusterNode = async (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Cluster manager is not initialized");
      }
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "Only the master node can edit slave nodes");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const updated = clusterManager.updateNode(req.params.id, {
        name: body.name,
        protocol: body.protocol,
        host: body.host,
        port: body.port,
        baseUrl: body.baseUrl !== undefined ? body.baseUrl : body.base_url,
        apiKey: body.apiKey !== undefined ? body.apiKey : body.api_key,
        enabled: body.enabled,
      });
      let synced = { ok: false, node: updated, error: null };
      if (updated.enabled && body.skipSync !== true) {
        synced = await clusterManager.syncNode(updated.id).catch((err) => ({
          ok: false,
          node: updated,
          error: err?.message || "Sync failed",
        }));
      }
      res.json({
        ok: true,
        node: synced.node || updated,
        syncOk: Boolean(synced.ok),
        syncError: synced.error || null,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to update slave node");
    }
  };

  adminSubRouter.patch("/cluster/nodes/:id", handleUpdateClusterNode);
  adminSubRouter.put("/cluster/nodes/:id", handleUpdateClusterNode);

  adminSubRouter.delete("/cluster/nodes/:id", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Cluster manager is not initialized");
      }
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "Only the master node can delete slave nodes");
      }
      const result = clusterManager.deleteNode(req.params.id);
      res.json({ ok: true, id: result.id, deleted: true });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "Failed to delete slave node");
    }
  });

  adminSubRouter.post("/cluster/nodes/:id/sync", async (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "Cluster manager is not initialized");
      }
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "Only the master node can sync slave nodes");
      }
      const result = await clusterManager.syncNode(req.params.id);
      res.json({
        ok: true,
        syncOk: Boolean(result.ok),
        node: result.node,
        error: result.error || null,
      });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "Failed to sync slave node status");
    }
  });

  // Proxy Slave Slot CRUD & Remote Login Wizard from Master Admin -> Slave /api/cluster/v1/slots*
  const proxyClusterNodeSlots = (req, res) => {
    try {
      if (!clusterManager || resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "Only the master node can manage slave node slots");
      }
      const node = clusterManager.getNodeById(req.params.nodeId, { includeSecret: true });
      if (!node) {
        throw createRouteError(404, "NOT_FOUND", "Slave node not found");
      }
      const suffix = req.params[0] ? `/${req.params[0]}` : "";
      const qsIdx = String(req.originalUrl || "").indexOf("?");
      const queryStr = qsIdx >= 0 ? String(req.originalUrl).slice(qsIdx) : "";
      const targetPath = `/api/cluster/v1/slots${suffix}${queryStr}`;
      const methodUpper = String(req.method || "").toUpperCase();
      const isLoginStatus = methodUpper === "GET" && /\/login\/status$/.test(suffix);
      const isLoginStream = methodUpper === "GET" && /\/login\/stream$/.test(suffix);
      if (["POST", "PUT", "PATCH", "DELETE"].includes(methodUpper) && !suffix.includes("/login/input")) {
        res.once("finish", () => {
          setTimeout(() => {
            void clusterManager.syncNode(node.id).catch(() => {});
          }, 400).unref?.();
        });
      }

      let streamSyncTriggered = false;
      const triggerImmediateSync = () => {
        if (streamSyncTriggered) return;
        streamSyncTriggered = true;
        void clusterManager.syncNode(node.id).catch(() => {});
      };

      clusterManager.proxyHttpRequestToSlave(req, res, {
        node,
        targetPath,
        ...(isLoginStream
          ? {
              onSseEvent: (ev) => {
                if (ev?.event === "signed_in" || ev?.event === "closed") {
                  triggerImmediateSync();
                }
              },
              onClose: () => {
                triggerImmediateSync();
              },
            }
          : {}),
        ...(isLoginStatus
          ? {
              onClose: ({ statusCode, bodyTail }) => {
                if (statusCode >= 200 && statusCode < 300 && bodyTail) {
                  try {
                    const parsed = JSON.parse(bodyTail);
                    if (
                      parsed?.state === "signed_in" ||
                      parsed?.state === "idle" ||
                      parsed?.stopped === true ||
                      parsed?.health?.googleSignedIn === true
                    ) {
                      void clusterManager.syncNode(node.id).catch(() => {});
                    }
                  } catch {}
                }
              },
            }
          : {}),
      });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "Failed to proxy the slave node slot operation");
    }
  };

  adminSubRouter.all("/cluster/nodes/:nodeId/slots", proxyClusterNodeSlots);
  adminSubRouter.all("/cluster/nodes/:nodeId/slots/*", proxyClusterNodeSlots);

  // Explicitly reject unknown or removed legacy admin endpoints with 404 NOT_FOUND
  adminSubRouter.use((req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "This admin endpoint does not exist or has been retired.",
    });
  });

  // Dual-mount wrapper: supports both app.use("/api/admin", router) and app.use(router)
  const rootRouter = express.Router();
  rootRouter.use("/api/admin", adminSubRouter);
  rootRouter.use((req, res, next) => {
    const base = String(req.baseUrl || "").replace(/\/+$/, "");
    if (base === "/api/admin" || base.endsWith("/api/admin")) {
      return adminSubRouter(req, res, next);
    }
    return next();
  });

  return rootRouter;
}
