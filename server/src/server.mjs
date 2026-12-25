import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import express from "express";
import { db, NODE_TYPE, getConfig, setConfig, verifyPassword, ensureMultiSlotSchema } from "./db.mjs";
import {
  listAllowed,
  parseTarget,
  formatTarget,
  hasUserSlotsTable,
  hasSessionActiveSlotColumn,
  touchLastUsed,
  isAllowed,
} from "./user-slots.mjs";
import { waitForProxyReady, testProxyUpstream, normalizeProxyUrl, maskProxyUrl } from "./proxy-net.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  RELAY_MODE_LOCAL_10808,
  RELAY_PROVIDER_LOCAL_10808,
} from "./relay-provider.mjs";
import { createMediaStreamRelay } from "./media-stream-relay.mjs";
import { createUploadStreamRelay } from "./upload-stream-relay.mjs";
import { getUserAssetStore } from "./user-asset-store.mjs";
import { slotPool } from "./slot-pool.mjs";
import { normalizeAccountTier, readVerifiedTierFromRow, sortSlotsByTier } from "./model-tier.mjs";
import { assignSlotNicknames, slotNickname } from "./slot-nickname.mjs";
import { SlotLoginManager } from "./slot-login-wizard.mjs";
import { createWorkspaceRouter } from "./workspace-routes.mjs";
import { createAdminRouter } from "./admin-routes.mjs";
import { createGateway, secretOk, handoffRedirectPath, HANDOFF_TTL_MS } from "./gateway.mjs";
import { createConversationMigrationManager } from "./conversation-migration.mjs";
import {
  runLegacyOwnershipMigration,
  crawlAndMigrateUpstreamUnowned,
  reconcileTombstonedState,
} from "./conversation-ownership-migration.mjs";
import {
  CLUSTER_KEY_HEADER,
  CLUSTER_SLOT_ID_HEADER,
  CLUSTER_USER_ID_HEADER,
  CLUSTER_USER_ROLE_HEADER,
  createClusterManager,
  formatCompositeSlotTarget,
  normalizeNodeType,
} from "./cluster-manager.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PORT = 18848;
const DEFAULT_HOST = "::";
const SHUTDOWN_WATCHDOG_MS = 15_000;
const HEALTH_PROBE_TTL_MS = 30_000;
const SESSION_CLEANUP_INTERVAL_MS = 30 * 60 * 1000;
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 12;
const SLOT_SWITCH_WINDOW_MS = 60 * 1000;
const SLOT_SWITCH_MAX_PER_MIN = 20;

export async function probeNativeX11Readiness({
  env = process.env,
  platform = process.platform,
  timeoutMs = 1500,
} = {}) {
  const required = String(env?.CHROME_NATIVE_X11 ?? "").trim() === "1";
  if (!required) {
    return { required: false, ready: true, display: "", socketPath: "", reason: "disabled" };
  }
  const display = String(env?.DISPLAY || ":77").trim();
  const match = display.match(/^:(\d+)/);
  if (!match) {
    return { required: true, ready: false, display, socketPath: "", reason: "invalid_display_env" };
  }
  const socketPath = `/tmp/.X11-unix/X${match[1]}`;
  if (platform !== "linux") {
    return { required: true, ready: false, display, socketPath, reason: "unsupported_platform_for_x11" };
  }
  if (!fs.existsSync(socketPath)) {
    return { required: true, ready: false, display, socketPath, reason: "x11_socket_missing" };
  }
  const reachable = await new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const sock = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      try { sock.destroy(); } catch {}
      finish(false);
    }, timeoutMs);
    timer.unref?.();
    sock.once("connect", () => {
      clearTimeout(timer);
      try { sock.end(); sock.destroy(); } catch {}
      finish(true);
    });
    sock.once("error", () => {
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      finish(false);
    });
  });
  return {
    required: true,
    ready: reachable,
    display,
    socketPath,
    reason: reachable ? "ok" : "x11_socket_unreachable",
  };
}

function normalizeIp(raw) {
  const ip = String(raw || "").trim();
  if (ip.startsWith("::ffff:")) return ip.slice(7);
  return ip || "unknown";
}

function isLoopbackRemote(req) {
  const ra = normalizeIp(req.socket?.remoteAddress || "");
  return ra === "127.0.0.1" || ra === "::1";
}

function getClientIp(req) {
  if (isLoopbackRemote(req)) {
    const fwd = req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"];
    if (fwd) return normalizeIp(String(fwd).split(",")[0]);
  }
  return normalizeIp(req.socket?.remoteAddress || "");
}

function isHttpsRequest(req) {
  if (process.env.GATEWAY_FORCE_SECURE_COOKIE === "1") return true;
  if (String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https" && process.env.GATEWAY_LOGIN_URL) return true;
  if (req.secure) return true;
  if (isLoopbackRemote(req) && String(req.headers["x-forwarded-proto"] || "").toLowerCase() === "https") {
    return true;
  }
  return false;
}

function getTokenFromReq(req) {
  const auth = String(req.headers.authorization || "");
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const cookie = String(req.headers.cookie || "");
  const m = cookie.match(/(?:^|;\s*)g_session=([^;]+)/);
  if (m) {
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  }
  return "";
}

/**
 * Lossless startup migration: ensures legacy relay_provider values (e.g. cloudflare-worker)
 * are migrated to local-10808 via locked db.setConfig without altering control.db schema.
 */
export function migrateRelayConfigToLocal10808() {
  const currentProvider = String(getConfig("relay_provider", "") || "").trim();
  if (currentProvider !== RELAY_PROVIDER_LOCAL_10808) {
    setConfig("relay_provider", RELAY_PROVIDER_LOCAL_10808);
    console.log(
      `[Migration] Migrated system_config.relay_provider from "${currentProvider || "(empty)"}" -> "${RELAY_PROVIDER_LOCAL_10808}"`
    );
  }
  const currentProxy = String(getConfig("default_proxy", "") || "").trim();
  if (!currentProxy) {
    const bootDefaultProxy = String(
      process.env.DEFAULT_PROXY_URL || process.env.DEFAULT_PROXY || process.env.PROXY_URL || DEFAULT_LOCAL_PROXY_URL
    ).trim();
    setConfig("default_proxy", normalizeProxyUrl(bootDefaultProxy));
  }
}

export function createServerRuntime({
  webDistDir = process.env.WEB_DIST_DIR || path.resolve(__dirname, "../../web/dist"),
  nodeType = NODE_TYPE,
  dbInstance = db,
  slotPoolInstance = slotPool,
  loginManagerInstance = null,
  workspaceRouterOverrides = null,
  startClusterSync = true,
  skipMultiSlotMigration = false,
  testProxyUpstreamFn = testProxyUpstream,
  x11ReadinessProbeFn = probeNativeX11Readiness,
} = {}) {
  const resolvedNodeType = normalizeNodeType(nodeType);
  if (dbInstance === db) {
    migrateRelayConfigToLocal10808();
  }
  if (!skipMultiSlotMigration) {
    ensureMultiSlotSchema(dbInstance);
  }

  const getCfg = (key, fallback = "") => {
    if (dbInstance === db) return getConfig(key, fallback);
    const row = dbInstance.prepare("SELECT value FROM system_config WHERE key = ?").get(String(key));
    return row ? row.value : fallback;
  };

  const loginFailures = new Map(); // key -> { count, resetAt }
  const slotSwitchHits = new Map(); // token -> { count, resetAt }

  let proxyReachable = false;
  let lastProxyCheckAt = 0;
  let proxyProbeInFlight = null;

  function resolveDefaultProxy() {
    return normalizeProxyUrl(getCfg("default_proxy", DEFAULT_LOCAL_PROXY_URL));
  }

  async function refreshProxyHealth({ force = false } = {}) {
    const now = Date.now();
    if (!force && lastProxyCheckAt > 0 && now - lastProxyCheckAt < HEALTH_PROBE_TTL_MS) {
      return proxyReachable;
    }
    if (proxyProbeInFlight) {
      return proxyProbeInFlight;
    }
    const proxyUrl = resolveDefaultProxy();
    proxyProbeInFlight = testProxyUpstreamFn(proxyUrl, "https://www.google.com/generate_204")
      .then((res) => {
        proxyReachable = Boolean(res?.ok);
        lastProxyCheckAt = Date.now();
        return proxyReachable;
      })
      .catch(() => {
        proxyReachable = false;
        lastProxyCheckAt = Date.now();
        return false;
      })
      .finally(() => {
        proxyProbeInFlight = null;
      });
    return proxyProbeInFlight;
  }

  function setBootProxyResult(result) {
    proxyReachable = Boolean(result?.ok);
    lastProxyCheckAt = Date.now();
  }

  // Periodic cleanup of expired web sessions & stale rate-limit records
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    try {
      dbInstance.prepare("DELETE FROM web_sessions WHERE expires_at < ?").run(now);
    } catch {}
    for (const [k, rec] of loginFailures.entries()) {
      if (!rec || rec.resetAt <= now) loginFailures.delete(k);
    }
    for (const [k, rec] of slotSwitchHits.entries()) {
      if (!rec || rec.resetAt <= now) slotSwitchHits.delete(k);
    }
  }, SESSION_CLEANUP_INTERVAL_MS);
  cleanupTimer.unref?.();

  // --- Multi-Node Master / Slave Cluster Manager ---
  const clusterManager = createClusterManager({
    db: dbInstance,
    nodeType: resolvedNodeType,
  });
  if (startClusterSync && resolvedNodeType === "master") {
    clusterManager.startBackgroundSync();
  }
  // Delete permanence sweep, then legacy quarantine (unassign mis-assigned ERA rows).
  try { reconcileTombstonedState(dbInstance); } catch (e) {
    console.warn("[delete-permanence] startup reconcile failed:", e?.message || e);
  }
  try { runLegacyOwnershipMigration(dbInstance); } catch (e) {
    console.warn("[legacy-migration] startup migration failed:", e?.message || e);
  }

  // --- Multi-Slot Helpers ---
  function getLocalSlotRuntimeWithoutCreate(slotId) {
    if (!slotId) return null;
    try {
      if (typeof slotPoolInstance?.getSlotRuntime === "function") {
        return slotPoolInstance.getSlotRuntime(slotId, { createIfMissing: false }) || null;
      }
      if (slotPoolInstance?.runtimes instanceof Map) {
        return slotPoolInstance.runtimes.get(slotId) || null;
      }
    } catch {}
    return null;
  }

  function buildAllowedSlotsForUser(userId, activeTarget = "", role = "") {
    const entries = listAllowed(dbInstance, userId);
    if (!entries.length) return [];
    const activeClean = String(activeTarget || "").trim();
    const out = [];
    for (const entry of entries) {
      if (entry.isRemote) {
        const node = clusterManager.getNodeById(entry.remoteNodeId);
        const remoteSlot = Array.isArray(node?.remoteSlots)
          ? node.remoteSlots.find((s) => s.slotId === entry.remoteSlotId) || null
          : null;
        const enabled = Boolean(
          resolvedNodeType === "master" &&
          node &&
          node.enabled &&
          (remoteSlot ? remoteSlot.enabled !== false : true)
        );
        let status = "ready";
        if (!enabled) {
          status = "disabled";
        } else if (String(node.status || "").toLowerCase() === "offline") {
          status = "offline";
        } else if (remoteSlot && remoteSlot.online && remoteSlot.googleSignedIn === false) {
          status = "signin";
        }
        out.push({
          target: entry.target,
          name: String(remoteSlot?.name || entry.remoteSlotId),
          description: String(remoteSlot?.description || ""),
          isRemote: true,
          nodeName: String(node?.name || entry.remoteNodeId),
          enabled,
          status,
          tier: normalizeAccountTier(remoteSlot?.tier || ""),
          isDefault: Boolean(entry.isDefault),
          isActive: Boolean(activeClean && activeClean === entry.target),
          lastUsedAt: Number(entry.lastUsedAt || 0),
        });
      } else {
        let slotRow = null;
        try {
          slotRow = dbInstance
            .prepare("SELECT id, name, description, enabled, account_tier, account_tier_source, quota_json, quota_fetched_at FROM gemini_slots WHERE id = ?")
            .get(entry.localSlotId);
        } catch {
          try {
            slotRow = dbInstance
              .prepare("SELECT id, name, description, enabled, account_tier FROM gemini_slots WHERE id = ?")
              .get(entry.localSlotId);
          } catch {}
        }
        const enabled = Boolean(slotRow?.enabled);
        const rt = getLocalSlotRuntimeWithoutCreate(entry.localSlotId);
        let quotaObj = rt?._quota || null;
        if (!quotaObj && slotRow?.quota_json) {
          try {
            const parsed = JSON.parse(String(slotRow.quota_json));
            if (parsed && typeof parsed === "object") quotaObj = parsed;
          } catch {}
        }
        const quotaFetchedAtMs =
          Number(rt?._quotaAt || 0) ||
          Number(slotRow?.quota_fetched_at || 0) ||
          (quotaObj?.fetchedAt ? Date.parse(quotaObj.fetchedAt) || 0 : 0);
        const quotaStale = quotaObj ? (!quotaFetchedAtMs || Date.now() - quotaFetchedAtMs >= 5 * 60_000) : true;
        const quotaStatus =
          quotaObj?.supported === false
            ? "unsupported"
            : quotaObj?.fiveHour
              ? "ok"
              : rt?._quotaStatus || "pending";
        let status = "ready";
        if (!enabled) {
          status = "disabled";
        } else if (rt?.lastHealth && rt.lastHealth.lastCheckedAt !== null && rt.lastHealth.googleSignedIn === false && !quotaObj?.fiveHour) {
          // A fetched quota proves the Google session is alive; a stale
          // health probe (e.g. page left on /usage) must not label it
          // "Google sign-in needed".
          status = "signin";
        }
        let resolvedTier = "";
        if (status !== "signin") {
          if (rt && typeof rt.getAccountTier === "function") {
            resolvedTier = normalizeAccountTier(rt.getAccountTier());
          } else if (!rt) {
            resolvedTier =
              typeof slotPoolInstance?.getSlotTier === "function"
                ? normalizeAccountTier(slotPoolInstance.getSlotTier(entry.localSlotId))
                : readVerifiedTierFromRow(slotRow);
          }
        }
        out.push({
          target: entry.target,
          name: String(slotRow?.name || entry.localSlotId || ""),
          description: String(slotRow?.description || ""),
          isRemote: false,
          nodeName: "",
          enabled,
          status,
          tier: resolvedTier,
          isDefault: Boolean(entry.isDefault),
          isActive: Boolean(activeClean && activeClean === entry.target),
          lastUsedAt: Number(entry.lastUsedAt || 0),
          quota: quotaObj
            ? {
                supported: quotaObj.supported !== false,
                fiveHour: quotaObj.fiveHour || null,
                weekly: quotaObj.weekly || null,
                blockedUntil: quotaObj.blockedUntil || null,
                fetchedAt: quotaObj.fetchedAt || (quotaFetchedAtMs ? new Date(quotaFetchedAtMs).toISOString() : null),
                stale: quotaStale,
                status: quotaStatus,
              }
            : null,
          quotaStatus,
        });
      }
    }
    if (String(role || "").toLowerCase() !== "admin") {
      const nicks = assignSlotNicknames(out);
      // Nickname only the slot (Google account) name; nodeName is an
      // admin-chosen infrastructure label, not account-identifying.
      out.forEach((slot, i) => { slot.name = nicks[i]; slot.description = ""; if (!slot.isRemote) slot.nodeName = ""; });
    }
    return sortSlotsByTier(out, (s) => s.tier);
  }

  function activeSlotTargetForNick(req) {
    return String(req.user?.activeSlotTarget || req.user?.slotId || req.user?.remoteSlotId || "");
  }
  function createSessionForUser(user, { slotTarget = "", now = Date.now() } = {}) {
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = now + 7 * 24 * 3600 * 1000;
    const multiReady = hasUserSlotsTable(dbInstance) && hasSessionActiveSlotColumn(dbInstance);
    const allowedSlots = buildAllowedSlotsForUser(user.id, "", user.role);
    const enabledSlots = allowedSlots.filter((s) => s.enabled);

    let activeTarget = "";
    const requested = parseTarget(slotTarget || "").target;
    if (requested) {
      const match = allowedSlots.find((s) => s.target === requested);
      if (match && match.enabled && match.status !== "offline") {
        activeTarget = match.target;
      }
    }
    if (!activeTarget && enabledSlots.length === 1) {
      activeTarget = enabledSlots[0].target;
    }

    if (multiReady) {
      dbInstance
        .prepare("INSERT INTO web_sessions(token, user_id, expires_at, active_slot_target) VALUES (?, ?, ?, ?)")
        .run(token, user.id, expiresAt, activeTarget);
      if (activeTarget) {
        touchLastUsed(dbInstance, user.id, activeTarget, now);
      }
    } else {
      dbInstance
        .prepare("INSERT INTO web_sessions(token, user_id, expires_at) VALUES (?, ?, ?)")
        .run(token, user.id, expiresAt);
      if (!activeTarget) {
        activeTarget = formatTarget({
          slotId: user.slot_id || null,
          remoteNodeId: String(user.remote_node_id || "").trim(),
          remoteSlotId: String(user.remote_slot_id || "").trim(),
        });
      }
    }

    const parsedActive = parseTarget(activeTarget);
    const slotSelectionRequired = Boolean(multiReady && !activeTarget && allowedSlots.length > 0);
    const refreshedAllowed = allowedSlots.map((s) => ({
      ...s,
      isActive: Boolean(activeTarget && s.target === activeTarget),
      lastUsedAt: activeTarget && s.target === activeTarget ? now : s.lastUsedAt,
    }));
    return {
      token,
      expiresAt,
      activeSlotTarget: activeTarget,
      slotSelectionRequired,
      allowedSlots: refreshedAllowed,
      parsedActive,
    };
  }

  // --- Auth Middlewares ---
  function requireAuth(req, res, next) {
    if (req.user && req.user._authVerified === true) {
      return next();
    }
    const token = getTokenFromReq(req);
    if (!token) {
      return res.status(401).json({
        ok: false,
        code: "SLOT_AUTH_EXPIRED",
        authScope: "site",
        error: "Not signed in",
      });
    }
    const multiReady = hasUserSlotsTable(dbInstance) && hasSessionActiveSlotColumn(dbInstance);
    let row = null;
    try {
      row = multiReady
        ? dbInstance
            .prepare(
              `SELECT u.id, u.username, u.role, u.enabled, u.slot_id, u.remote_node_id, u.remote_slot_id,
                      s.expires_at, s.active_slot_target,
                      us.slot_target AS ok_target, us.local_slot_id, us.remote_node_id AS r_node, us.remote_slot_id AS r_slot
               FROM web_sessions s JOIN users u ON u.id = s.user_id
               LEFT JOIN user_slots us ON us.user_id = u.id AND us.slot_target = s.active_slot_target
               WHERE s.token = ?`
            )
            .get(token)
        : dbInstance
            .prepare(
              `SELECT u.id, u.username, u.role, u.enabled, u.slot_id, u.remote_node_id, u.remote_slot_id, s.expires_at
               FROM web_sessions s JOIN users u ON u.id = s.user_id
               WHERE s.token = ?`
            )
            .get(token);
    } catch {
      return res.status(503).json({
        ok: false,
        code: "UPSTREAM_BUSY",
        error: "The service channel is temporarily unavailable. Please try again later.",
      });
    }
    if (!row || row.expires_at < Date.now()) {
      return res.status(401).json({
        ok: false,
        code: "SLOT_AUTH_EXPIRED",
        authScope: "site",
        error: "Session expired. Please sign in again.",
      });
    }
    if (!row.enabled) {
      return res.status(403).json({
        ok: false,
        code: "FORBIDDEN",
        error: "This account has been disabled by an administrator.",
      });
    }

    if (!multiReady) {
      const legacyTarget = formatTarget({
        slotId: row.slot_id || null,
        remoteNodeId: String(row.remote_node_id || "").trim(),
        remoteSlotId: String(row.remote_slot_id || "").trim(),
      });
      req.user = {
        id: row.id,
        username: row.username,
        role: row.role,
        slotId: row.slot_id || null,
        remoteNodeId: String(row.remote_node_id || "").trim(),
        remoteSlotId: String(row.remote_slot_id || "").trim(),
        activeSlotTarget: legacyTarget,
        slotSelectionRequired: false,
        slotRevoked: false,
        token,
        _authVerified: true,
      };
      return next();
    }

    const sessionTarget = String(row.active_slot_target || "").trim();
    // Dynamic allow-list (ZZY primary: all enabled slots incl. future) has
    // no user_slots row, so the JOIN misses; validate via isAllowed instead
    // of treating the session as revoked on every request.
    let okTarget = String(row.ok_target || "").trim();
    if (!okTarget && sessionTarget && isAllowed(dbInstance, row.id, sessionTarget)) {
      okTarget = parseTarget(sessionTarget).target;
      const p = parseTarget(sessionTarget);
      row.local_slot_id = p.localSlotId || "";
      row.r_node = p.remoteNodeId || "";
      row.r_slot = p.remoteSlotId || "";
    }
    if (okTarget) {
      const rNode = String(row.r_node || "").trim();
      const rSlot = String(row.r_slot || "").trim();
      const isRemote = Boolean(rNode && rSlot);
      req.user = {
        id: row.id,
        username: row.username,
        role: row.role,
        slotId: isRemote ? null : (String(row.local_slot_id || "").trim() || null),
        remoteNodeId: isRemote ? rNode : "",
        remoteSlotId: isRemote ? rSlot : "",
        activeSlotTarget: okTarget,
        slotSelectionRequired: false,
        slotRevoked: false,
        token,
        _authVerified: true,
      };
      return next();
    }

    // Session target is empty or revoked (missed JOIN).
    const allowedSlots = buildAllowedSlotsForUser(row.id, "", row.role);
    const enabledSlots = allowedSlots.filter((s) => s.enabled);
    const wasRevoked = Boolean(sessionTarget);

    if (!wasRevoked && enabledSlots.length === 1) {
      const autoTarget = enabledSlots[0].target;
      const parsed = parseTarget(autoTarget);
      try {
        dbInstance.prepare("UPDATE web_sessions SET active_slot_target = ? WHERE token = ?").run(autoTarget, token);
      } catch {}
      req.user = {
        id: row.id,
        username: row.username,
        role: row.role,
        slotId: parsed.isRemote ? null : parsed.localSlotId,
        remoteNodeId: parsed.isRemote ? parsed.remoteNodeId : "",
        remoteSlotId: parsed.isRemote ? parsed.remoteSlotId : "",
        activeSlotTarget: autoTarget,
        slotSelectionRequired: false,
        slotRevoked: false,
        token,
        _authVerified: true,
      };
      return next();
    }

    const slotSelectionRequired = allowedSlots.length > 0;
    req.user = {
      id: row.id,
      username: row.username,
      role: row.role,
      slotId: null,
      remoteNodeId: "",
      remoteSlotId: "",
      activeSlotTarget: "",
      slotSelectionRequired,
      slotRevoked: Boolean(wasRevoked && slotSelectionRequired),
      token,
      _authVerified: true,
    };
    next();
  }

  function requireAdmin(req, res, next) {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({
        ok: false,
        code: "FORBIDDEN",
        error: "This account is not allowed to perform this action.",
      });
    }
    next();
  }

  function requireClusterKey(req, res, next) {
    const rawKey = String(req.headers[CLUSTER_KEY_HEADER] || "").trim();
    if (!rawKey) {
      return res.status(401).json({
        ok: false,
        code: "FORBIDDEN",
        error: "Missing slave node connection key (X-Cluster-Key)",
      });
    }
    const verified = clusterManager.verifyKey(rawKey);
    if (!verified) {
      return res.status(401).json({
        ok: false,
        code: "FORBIDDEN",
        error: "The slave node connection key is invalid or has been disabled.",
      });
    }
    req.clusterKey = verified;
    next();
  }

  function workspaceRequireAuth(req, res, next) {
    if (resolvedNodeType === "slave") {
      const rawKey = String(req.headers[CLUSTER_KEY_HEADER] || "").trim();
      if (!rawKey) {
        return res.status(403).json({
          ok: false,
          code: "FORBIDDEN",
          error: "This node runs in slave (SLAVE) admin mode and does not serve chats directly. Please access it through the master node.",
        });
      }
      const verified = clusterManager.verifyKey(rawKey);
      if (!verified) {
        return res.status(401).json({
          ok: false,
          code: "FORBIDDEN",
          error: "The slave node connection key is invalid or has been disabled.",
        });
      }
      const clusterUserId = String(req.headers[CLUSTER_USER_ID_HEADER] || "").trim();
      const clusterUserRole = String(req.headers[CLUSTER_USER_ROLE_HEADER] || "user").trim();
      const clusterSlotId = String(req.headers[CLUSTER_SLOT_ID_HEADER] || "").trim();
      if (!clusterUserId || !clusterSlotId) {
        return res.status(400).json({
          ok: false,
          code: "FORBIDDEN",
          error: "Missing cluster-forwarded user or slot context",
        });
      }
      req.user = {
        id: clusterUserId,
        username: `cluster:${clusterUserId}`,
        role: clusterUserRole === "admin" ? "admin" : "user",
        slotId: clusterSlotId,
        fromCluster: true,
        _authVerified: true,
      };
      req.clusterKey = verified;
      return next();
    }
    return requireAuth(req, res, next);
  }

  function masterRemoteSlotProxyMiddleware(req, res, next) {
    if (resolvedNodeType !== "master") return next();
    requireAuth(req, res, () => {
      if (req.user?.slotSelectionRequired) {
        return res.status(409).json({
          ok: false,
          code: "SLOT_SELECTION_REQUIRED",
          reason: req.user.slotRevoked ? "revoked" : "required",
          error: req.user.slotRevoked
            ? "Your administrator changed your workspace access. Choose a workspace to continue."
            : "Please choose a workspace to continue.",
        });
      }
      const rNodeId = String(req.user?.remoteNodeId || "").trim();
      const rSlotId = String(req.user?.remoteSlotId || "").trim();
      if (!rNodeId || !rSlotId) {
        return next();
      }
      // Account history on Master: if the requested asset or conversation
      // belongs to an enabled local Master slot (even while a remote Slave
      // slot is active), handle it locally instead of proxying to the Slave.
      const reqPath = String(req.path || "");
      const assetMatch = reqPath.match(/^\/assets\/(ast_[a-f0-9]{32})\b/);
      if (assetMatch) {
        try {
          const assetStore = getUserAssetStore();
          if (assetStore?.getMeta?.(assetMatch[1]) || assetStore?.getStubMeta?.(assetMatch[1])) {
            return next();
          }
        } catch {}
      }
      const convMatch = reqPath.match(/^\/conversations\/([^/?#]+)/);
      if (convMatch) {
        const targetCid = decodeURIComponent(convMatch[1] || "").replace(/^c_/, "").trim();
        if (targetCid) {
          try {
            const owner = slotPoolInstance.getConversationOwner?.(targetCid) || null;
            const localSlotId = String(owner?.slotId || "").trim();
            if (localSlotId) {
              const slotRow = dbInstance
                .prepare("SELECT enabled FROM gemini_slots WHERE id = ?")
                .get(localSlotId);
              const slotEnabled = !slotRow || Boolean(slotRow.enabled);
              const userCanAccessLocal =
                slotEnabled &&
                (req.user?.role === "admin" ||
                  (owner?.userId === req.user.id && isAllowed(dbInstance, req.user.id, localSlotId)));
              if (userCanAccessLocal) {
                return next();
              }
            }
          } catch {}
        }
      }
      const node = clusterManager.getNodeById(rNodeId, { includeSecret: true });
      if (!node || !node.enabled) {
        return res.status(503).json({
          ok: false,
          code: "UPSTREAM_BUSY",
          error: "The slave node linked to this account has been disabled or deleted. Ask an administrator to assign a new slot.",
        });
      }
      clusterManager.proxyHttpRequestToSlave(req, res, {
        node,
        targetPath: req.originalUrl,
        extraHeaders: {
          [CLUSTER_USER_ID_HEADER]: req.user.id,
          [CLUSTER_USER_ROLE_HEADER]: req.user.role,
          [CLUSTER_SLOT_ID_HEADER]: rSlotId,
        },
      });
    });
  }

  // --- Module Assembly (Strictly Dependency-Injected) ---
  const mediaStreamRelay = createMediaStreamRelay({
    getSlotContext: (sid) => slotPoolInstance.getSlotContext(sid),
    getDefaultProxyUrl: resolveDefaultProxy,
    assetStore: getUserAssetStore(),
    isSlotAllowedForUser: (uid, slotId) => {
      try {
        if (!isAllowed(dbInstance, uid, slotId)) return false;
        const row = dbInstance.prepare("SELECT enabled FROM gemini_slots WHERE id = ?").get(slotId);
        return !row || Boolean(row.enabled);
      } catch {
        return false;
      }
    },
    isInternallyShared: (cid, slotId) => {
      try {
        const cleanCid = String(cid ?? "").trim().replace(/^c_/, "");
        const row = dbInstance
          .prepare(
            "SELECT share_token, revoked_at FROM shared_internal_conversations WHERE slot_id = ? AND cid IN (?, ?) LIMIT 1"
          )
          .get(slotId, cleanCid, `c_${cleanCid}`);
        return Boolean(row && row.share_token && !row.revoked_at);
      } catch {
        return false;
      }
    },
  });

  const uploadStreamRelay = createUploadStreamRelay({
    getSlotContext: (sid) => slotPoolInstance.getSlotContext(sid),
    getDefaultProxyUrl: resolveDefaultProxy,
  });

  const slotLoginManager =
    loginManagerInstance ||
    new SlotLoginManager({
      db: dbInstance,
      slotPool: slotPoolInstance,
      getProxyUrl: (_slotId, slotRow) =>
        normalizeProxyUrl(slotRow?.proxy_override || getCfg("default_proxy", DEFAULT_LOCAL_PROXY_URL)),
    });

  // --- Multi-Slot Seamless Migration Engine ---
  const migrationManager = createConversationMigrationManager({
    dbHandle: dbInstance,
  });

  const workspaceRouter = createWorkspaceRouter({
    db: dbInstance,
    slotPool: slotPoolInstance,
    requireAuth: workspaceRequireAuth,
    mediaStreamRelay,
    uploadStreamRelay,
    migrationManager,
    sseHeartbeatIntervalMs: 4_000,
    ...(workspaceRouterOverrides || {}),
  });

  const gateway = createGateway({ dbInstance, nodeType: resolvedNodeType });
  gateway.scheduleRegistrySync(0);
  const adminRouter = createAdminRouter({
    onUsersChanged: () => gateway.scheduleRegistrySync(),
    db: dbInstance,
    slotPool: slotPoolInstance,
    loginManager: slotLoginManager,
    clusterManager,
    nodeType: resolvedNodeType,
    requireAuth,
    requireAdmin,
    uploadStreamRelay,
    getActiveUploadCount: () => uploadStreamRelay.getActiveUploadCount(),
  });

  // --- Express App & Exact Middleware Order ---
  const app = express();
  app.disable("x-powered-by");

  // Strict no-store cache headers on API/HTML only (keep hashed /assets/* cacheable for CDN & browser!),
  // ZERO access logging of prompts/files/tokens, plus zero-dependency brotli/gzip compression for JSON & static assets.
  app.use((req, res, next) => {
    res.setHeader("X-OpenGemini-App", "1");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const isImmutableAsset = req.path.startsWith("/assets/");
    if (!isImmutableAsset) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
      res.setHeader("Pragma", "no-cache");
    }

    // Lightweight compression for JSON/JS/CSS/HTML/SVG responses (skipping SSE & binary media/upload streams)
    const ae = String(req.headers["accept-encoding"] || "").toLowerCase();
    const wantBr = ae.includes("br");
    const wantGzip = !wantBr && ae.includes("gzip");
    if (
      (wantBr || wantGzip) &&
      (req.method === "GET" || req.method === "POST") &&
      !req.path.startsWith("/api/gemini/media/") &&
      !req.path.startsWith("/api/gemini/assets/") &&
      !req.path.startsWith("/api/gemini/upload/") &&
      !req.path.startsWith("/api/cluster/v1/") &&
      !req.path.startsWith("/api/admin/cluster/nodes/") &&
      !req.path.includes("/stream") &&
      !req.path.includes("/generated-file")
    ) {
      const origJson = res.json.bind(res);
      res.json = (payload) => {
        const raw = Buffer.from(JSON.stringify(payload ?? null), "utf8");
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Vary", "Accept-Encoding");
        if (raw.length < 1024) {
          res.setHeader("Content-Length", String(raw.length));
          return res.end(raw);
        }
        try {
          const compressed = wantBr
            ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
            : zlib.gzipSync(raw, { level: 5 });
          res.setHeader("Content-Encoding", wantBr ? "br" : "gzip");
          res.setHeader("Content-Length", String(compressed.length));
          return res.end(compressed);
        } catch {
          return origJson(payload);
        }
      };
    }
    next();
  });

  // 1. Public Liveness (/api/health) & Readiness (/api/ready) Endpoints
  app.get("/api/health", async (req, res) => {
    const force = req.query?.refresh === "1" || req.query?.refresh === "true";
    if (force || lastProxyCheckAt === 0) {
      await refreshProxyHealth({ force });
    } else if (Date.now() - lastProxyCheckAt >= HEALTH_PROBE_TTL_MS) {
      void refreshProxyHealth({ force: false });
    }
    const x11 = await x11ReadinessProbeFn().catch((err) => ({
      required: true,
      ready: false,
      display: String(process.env.DISPLAY || ""),
      reason: String(err?.message || "x11_probe_error"),
    }));
    const localTextCacheEnabled = Boolean(slotPoolInstance?.localTextCache?.enabled);
    res.json({
      ok: true,
      live: true,
      ready: Boolean(x11?.ready),
      x11,
      service: "gemini-native-relay-platform",
      nodeType: resolvedNodeType,
      isSlave: resolvedNodeType === "slave",
      isMaster: resolvedNodeType === "master",
      storagePolicy: "media-zero-disk-streaming-with-migration-history",
      storageDetails: {
        mediaRelay: "zero-disk-streaming",
        localTextCacheEnabled,
        migrationHistoryStorage: "sqlite-logical-turns",
        temporaryChatsPersisted: false,
        deletedConversationPurgesHistory: true,
      },
      proxy: maskProxyUrl(resolveDefaultProxy()),
      relayMode: RELAY_MODE_LOCAL_10808,
      proxyReachable: Boolean(proxyReachable),
      gatewayLoginUrl: gateway.effectiveLoginUrl(req.headers["x-forwarded-host"] || req.headers.host) || "",
    });
  });

  app.get("/sw-escape.js", (req, res) => { res.setHeader("Content-Type","application/javascript; charset=utf-8"); res.setHeader("Cache-Control","no-cache, no-store, must-revalidate"); res.setHeader("Service-Worker-Allowed","/"); res.send(gateway.swEscapeSource(req.headers["x-forwarded-host"] || req.headers.host)); });

  app.get("/api/ready", async (_req, res) => {
    const x11 = await x11ReadinessProbeFn().catch((err) => ({
      required: true,
      ready: false,
      display: String(process.env.DISPLAY || ""),
      reason: String(err?.message || "x11_probe_error"),
    }));
    if (!x11?.ready) {
      res.status(503).json({
        ok: false,
        ready: false,
        code: "X11_DISPLAY_UNAVAILABLE",
        error: `Native X11 display service unavailable (${x11?.display || "unknown"}: ${x11?.reason || "unavailable"})`,
        x11,
      });
      return;
    }
    res.json({
      ok: true,
      ready: true,
      service: "gemini-native-relay-platform",
      nodeType: resolvedNodeType,
      x11,
    });
  });

  // 1b. Slave Internal Cluster Control API (/api/cluster/v1/*), authenticated strictly via X-Cluster-Key
  if (resolvedNodeType === "slave") {
    app.get("/api/cluster/v1/info", requireClusterKey, async (req, res) => {
      try {
        const dbRows = dbInstance.prepare("SELECT * FROM gemini_slots ORDER BY created_at ASC").all();
        let rawStatuses = [];
        if (typeof slotPoolInstance?.listSlotStatuses === "function") {
          try {
            rawStatuses = await slotPoolInstance.listSlotStatuses();
          } catch {}
        }
        const statusById = new Map();
        for (const st of Array.isArray(rawStatuses) ? rawStatuses : []) {
          const sid = st?.slotId || st?.id;
          if (sid) statusById.set(sid, st);
        }
        const defaultProxy = resolveDefaultProxy();
        const slots = dbRows.map((row) => {
          const rt = statusById.get(row.id) || {};
          const googleSignedIn = Boolean(rt.googleSignedIn ?? rt.signedIn ?? rt.health?.googleSignedIn ?? false);
          const online = Boolean(rt.online ?? rt.ready ?? rt.health?.online ?? false);
          const account = rt.googleAccount || rt.health?.googleAccount || "";
          const rawEmail = typeof account === "string" ? account : String(account?.email || "");
          const googleEmail =
            googleSignedIn && rawEmail && rawEmail.trim().toLowerCase() !== "not signed in" ? rawEmail : "";
          const googleDisplayName =
            googleSignedIn && typeof account === "object" && account
              ? String(account.name || account.displayName || "")
              : "";
          const rtInst = getLocalSlotRuntimeWithoutCreate(row.id);
          let resolvedTier = "";
          if (!rtInst || googleSignedIn) {
            if (rtInst && typeof rtInst.getAccountTier === "function") {
              resolvedTier = normalizeAccountTier(rtInst.getAccountTier());
            } else if (!rtInst) {
              resolvedTier =
                typeof slotPoolInstance?.getSlotTier === "function"
                  ? normalizeAccountTier(slotPoolInstance.getSlotTier(row.id))
                  : readVerifiedTierFromRow(row);
            } else {
              resolvedTier = normalizeAccountTier(rt.accountTier || rt.tier || "");
            }
          }
          return {
            id: row.id,
            slotId: row.id,
            name: row.name,
            description: row.description || "",
            enabled: Boolean(row.enabled),
            online,
            googleSignedIn,
            googleEmail,
            googleDisplayName,
            tier: resolvedTier,
            effectiveProxy: maskProxyUrl(normalizeProxyUrl(row.proxy_override || defaultProxy)),
            busy: Boolean(rt.busy),
            queueDepth: Math.max(0, Number(rt.queueDepth ?? rt.queued ?? 0) || 0),
          };
        });
        const sortedSlots = sortSlotsByTier(slots, (s) => s.tier);
        res.json({
          ok: true,
          nodeType: "slave",
          service: "gemini-native-relay-platform",
          proxy: maskProxyUrl(defaultProxy),
          proxyReachable: Boolean(proxyReachable),
          slots: sortedSlots,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          code: "UPSTREAM_BUSY",
          error: err?.message || "Failed to read slave node slot status",
        });
      }
    });

    // Delegate Slave slot CRUD & remote login wizard directly to adminRouter under verified cluster key
    app.use("/api/cluster/v1/slots", requireClusterKey, (req, res, next) => {
      req.user = {
        id: "cluster-master-admin",
        username: "cluster-master",
        role: "admin",
        fromCluster: true,
        _authVerified: true,
      };
      req.url = `/api/admin/slots${req.url === "/" ? "" : req.url}`;
      return adminRouter(req, res, next);
    });
  }

  // 2. Master Remote-Slot Transparent Zero-Buffering Proxy BEFORE workspaceRouter & express.json():
  //    Intercepts /api/gemini/* for users bound to a Slave slot and streams JSON, SSE, binary uploads,
  //    and Range/206 media directly to the target Slave node with X-Cluster-Key + user/slot isolation headers.
  if (resolvedNodeType === "master") {
    app.use("/api/gemini", masterRemoteSlotProxyMiddleware);
  }

  // 3. Mount Workspace & Admin routers BEFORE global express.json({ limit: "2mb" }):
  //    - workspaceRouter mounts M01 binary POST /api/gemini/upload/stream & lock-free media BEFORE its 2mb JSON parser
  //      and retires legacy /api/relay/* endpoints with 404 NOT_FOUND.
  //    - adminRouter mounts sendBeacon-compatible POST /api/admin/slots/:id/login/stop BEFORE its 2mb JSON parser
  //      and retires legacy admin relay & plaintext config endpoints with 404 NOT_FOUND.
  app.use(workspaceRouter);
  app.use(adminRouter);

  // 4. Global JSON parser tightened to 2mb (for /api/auth/* and remaining JSON endpoints)
  app.use(express.json({ limit: "2mb" }));

  // 5. Auth Routes (preserving Cookie + Bearer auth, scrypt verification, and rate-limiting)
  app.post("/api/auth/login", (req, res) => {
    const { username, password, slotTarget = "" } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ ok: false, code: "FORBIDDEN", error: "Please enter your username and password." });
    }
    const uname = String(username).trim();
    const clientIp = getClientIp(req);
    const rlKey = `${clientIp}|${uname.toLowerCase()}`;
    const now = Date.now();
    const rec = loginFailures.get(rlKey);
    if (rec && rec.resetAt > now && rec.count >= LOGIN_MAX_FAILURES) {
      return res.status(429).json({
        ok: false,
        code: "UPSTREAM_BUSY",
        error: "Too many sign-in attempts. Please try again in 15 minutes.",
      });
    }

    const user = dbInstance.prepare("SELECT * FROM users WHERE username = ?").get(uname);
    if (!user || !verifyPassword(password, user.password_hash)) {
      const nextCount = rec && rec.resetAt > now ? rec.count + 1 : 1;
      loginFailures.set(rlKey, { count: nextCount, resetAt: now + LOGIN_RATE_WINDOW_MS });
      return res.status(401).json({
        ok: false,
        code: "FORBIDDEN",
        error: "Incorrect username or password. Please try again.",
      });
    }
    loginFailures.delete(rlKey);
    if (!user.enabled) {
      return res.status(403).json({
        ok: false,
        code: "FORBIDDEN",
        error: "This account has been disabled by an administrator.",
      });
    }
    if (resolvedNodeType === "slave" && user.role !== "admin") {
      return res.status(403).json({
        ok: false,
        code: "FORBIDDEN",
        error: "This server runs in slave (SLAVE) admin mode. Only administrators may sign in.",
      });
    }
    const session = createSessionForUser(user, { slotTarget, now });
    const isHttps = isHttpsRequest(req);
    res.setHeader(
      "Set-Cookie",
      `g_session=${session.token}; Path=/; HttpOnly; SameSite=Lax;${isHttps ? " Secure;" : ""} Max-Age=${7 * 24 * 3600}`
    );
    const parsedActive = session.parsedActive;
    const effectiveSlotId = session.activeSlotTarget || null;
    res.json({
      ok: true,
      nodeType: resolvedNodeType,
      token: session.token,
      slotSelectionRequired: session.slotSelectionRequired,
      activeSlotTarget: session.activeSlotTarget,
      allowedSlots: session.allowedSlots,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        slotId: effectiveSlotId,
        localSlotId: parsedActive.isRemote ? null : parsedActive.localSlotId,
        remoteNodeId: parsedActive.isRemote ? parsedActive.remoteNodeId : "",
        remoteSlotId: parsedActive.isRemote ? parsedActive.remoteSlotId : "",
      },
    });
  });

  app.post("/api/auth/handoff/issue", async (req, res) => {
    if (!secretOk(req.headers["x-gateway-secret"], gateway.cfg.secret)) return res.status(403).json({ok:false,code:"FORBIDDEN",error:"Gateway secret invalid."});
    const x11 = await x11ReadinessProbeFn().catch(()=>({ready:false}));
    if (!x11?.ready) return res.status(503).json({ok:false,code:"NODE_COOLING",error:"旧机冷却中请稍后再登录"});
    const {username,password,slotTarget=""}=req.body||{}; const uname=String(username||"").trim();
    const clientIp=normalizeIp(req.headers["x-client-ip"]||getClientIp(req)); const rlKey=`${clientIp}|${uname.toLowerCase()}`; const now=Date.now(); const rec=loginFailures.get(rlKey);
    if(rec&&rec.resetAt>now&&rec.count>=LOGIN_MAX_FAILURES) return res.status(429).json({ok:false,code:"UPSTREAM_BUSY",error:"Too many sign-in attempts."});
    const user=dbInstance.prepare("SELECT * FROM users WHERE username = ?").get(uname);
    if(!user||!verifyPassword(password,user.password_hash)){loginFailures.set(rlKey,{count:rec&&rec.resetAt>now?rec.count+1:1,resetAt:now+LOGIN_RATE_WINDOW_MS});gateway.scheduleRegistrySync();return res.status(401).json({ok:false,code:"FORBIDDEN",error:"Incorrect username or password."});}
    if(!user.enabled) return res.status(403).json({ok:false,code:"FORBIDDEN",error:"This account has been disabled."});
    if(resolvedNodeType==="slave"&&user.role!=="admin") return res.status(403).json({ok:false,code:"FORBIDDEN",error:"Only administrators may sign in."});
    loginFailures.delete(rlKey);
    const session = createSessionForUser(user, { slotTarget, now });
    try{return res.json({ok:true,ticket:gateway.issueTicket(session.token,user.role),expiresInMs:HANDOFF_TTL_MS,role:user.role,slotSelectionRequired:session.slotSelectionRequired});}catch{return res.status(503).json({ok:false,code:"UPSTREAM_BUSY",error:"Busy"});}
  });
  app.get("/api/auth/handoff", (req,res)=>{
    const v=gateway.consumeTicket(req.query?.t);
    if(!v){
      // Refresh / double-request after a successful consume: the session
      // cookie is already set, so go to the app instead of "expired".
      const existing=getTokenFromReq(req);
      if(existing){try{const row=dbInstance.prepare("SELECT u.role,u.enabled,s.expires_at FROM web_sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?").get(existing);if(row&&row.enabled&&row.expires_at>Date.now())return res.redirect(303,handoffRedirectPath(row.role));}catch{}}
      const base=gateway.cfg.loginUrl; return base?res.redirect(303,`${base}/?reauth=1&err=expired`):res.status(401).json({ok:false,error:"Expired"});}
    const secure=isHttpsRequest(req)||gateway.cfg.forceSecure||Boolean(gateway.cfg.loginUrl);
    res.setHeader("Set-Cookie",`g_session=${v.sessionToken}; Path=/; HttpOnly; SameSite=Lax;${secure?" Secure;":""} Max-Age=${7*24*3600}`);
    return res.redirect(303, handoffRedirectPath(v.role));
  });

  app.post("/api/auth/logout", requireAuth, (req, res) => {
    try {
      dbInstance.prepare("DELETE FROM web_sessions WHERE token = ?").run(req.user.token);
    } catch {}
    const isHttps = isHttpsRequest(req);
    res.setHeader(
      "Set-Cookie",
      `g_session=; Path=/; HttpOnly; SameSite=Lax;${isHttps ? " Secure;" : ""} Max-Age=0`
    );
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    if (isHttps) res.setHeader("Clear-Site-Data", '"cache"');
    res.json({ ok: true });
  });

  app.post("/api/auth/slot", requireAuth, (req, res) => {
    const token = String(req.user?.token || "").trim();
    const now = Date.now();
    const hit = slotSwitchHits.get(token);
    if (hit && hit.resetAt > now && hit.count >= SLOT_SWITCH_MAX_PER_MIN) {
      return res.status(429).json({
        ok: false,
        code: "UPSTREAM_BUSY",
        error: "Too many workspace switches. Please try again in a moment.",
      });
    }
    slotSwitchHits.set(token, {
      count: hit && hit.resetAt > now ? hit.count + 1 : 1,
      resetAt: hit && hit.resetAt > now ? hit.resetAt : now + SLOT_SWITCH_WINDOW_MS,
    });

    const rawTarget = String(req.body?.slotTarget ?? "").trim();
    const parsed = parseTarget(rawTarget);
    if (!parsed.target) {
      return res.status(400).json({
        ok: false,
        code: "FORBIDDEN",
        error: "Please choose a valid workspace.",
      });
    }

    const allowedEntries = listAllowed(dbInstance, req.user.id);
    const entry = allowedEntries.find((a) => a.target === parsed.target);
    if (!entry) {
      return res.status(403).json({
        ok: false,
        code: "FORBIDDEN",
        error: "This account does not have access to the requested workspace.",
      });
    }

    if (entry.isRemote) {
      if (resolvedNodeType !== "master") {
        return res.status(403).json({
          ok: false,
          code: "FORBIDDEN",
          error: "Remote workspaces are only available through the master node.",
        });
      }
      const node = clusterManager.getNodeById(entry.remoteNodeId);
      if (!node || !node.enabled) {
        return res.status(403).json({
          ok: false,
          code: "FORBIDDEN",
          error: "This workspace is currently unavailable.",
        });
      }
      const remoteSlot = Array.isArray(node.remoteSlots)
        ? node.remoteSlots.find((s) => s.slotId === entry.remoteSlotId) || null
        : null;
      if (remoteSlot && remoteSlot.enabled === false) {
        return res.status(403).json({
          ok: false,
          code: "FORBIDDEN",
          error: "This workspace is currently unavailable.",
        });
      }
      if (String(node.status || "").toLowerCase() === "offline") {
        return res.status(503).json({
          ok: false,
          code: "UPSTREAM_BUSY",
          error: "The node hosting this workspace is currently offline.",
        });
      }
    } else {
      const slotRow = dbInstance
        .prepare("SELECT id, name, enabled FROM gemini_slots WHERE id = ?")
        .get(entry.localSlotId);
      if (!slotRow || !slotRow.enabled) {
        return res.status(403).json({
          ok: false,
          code: "FORBIDDEN",
          error: "This workspace is currently unavailable.",
        });
      }
    }

    if (hasSessionActiveSlotColumn(dbInstance)) {
      try {
        dbInstance
          .prepare("UPDATE web_sessions SET active_slot_target = ? WHERE token = ?")
          .run(entry.target, token);
      } catch {
        return res.status(503).json({
          ok: false,
          code: "UPSTREAM_BUSY",
          error: "Failed to switch workspace. Please try again.",
        });
      }
    }
    touchLastUsed(dbInstance, req.user.id, entry.target, now);

    const allowedSlots = buildAllowedSlotsForUser(req.user.id, entry.target, req.user.role);
    res.json({
      ok: true,
      activeSlotTarget: entry.target,
      allowedSlots,
    });
  });

  function formatQuotaPayload(q, fetchedAtMs = 0, fallbackStatus = "pending") {
    if (!q || typeof q !== "object") return null;
    if (q.supported === false) {
      return {
        supported: false,
        fiveHour: null,
        weekly: null,
        blockedUntil: null,
        fetchedAt: q.fetchedAt || (fetchedAtMs ? new Date(fetchedAtMs).toISOString() : null),
        stale: false,
        status: "unsupported",
      };
    }
    if (!q.fiveHour) return null;
    const at = Number(fetchedAtMs || 0) || (q.fetchedAt ? Date.parse(q.fetchedAt) || 0 : 0);
    return {
      supported: true,
      fiveHour: q.fiveHour,
      weekly: q.weekly || null,
      blockedUntil: q.blockedUntil || null,
      fetchedAt: q.fetchedAt || (at ? new Date(at).toISOString() : null),
      stale: !at || Date.now() - at >= 5 * 60_000,
      status: fallbackStatus === "error" ? "error" : "ok",
    };
  }

  // Progressive SSE quota stream for the workspace picker:
  // - Immediately emits cached/SQLite-persisted snapshot (<20ms)
  // - Refreshes ONLY missing or >60s-stale enabled local slots via global concurrency-2 semaphore
  // - Emits `slot_quota` per slot as each completes; closes with `done`
  // - Honors client disconnect abort cleanly
  app.get("/api/auth/slots/quota/stream", requireAuth, async (req, res) => {
    slotPoolInstance?.recordUserActivity?.();
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    let closed = false;
    req.on?.("close", () => {
      closed = true;
    });
    const sendSse = (event, data) => {
      if (closed || res.writableEnded) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        closed = true;
      }
    };

    try {
      const activeSlotTarget = String(req.user.activeSlotTarget || req.user.slotId || "");
      const initialAllowed = buildAllowedSlotsForUser(req.user.id, activeSlotTarget, req.user.role);
      const initialQuotas = {};
      for (const s of initialAllowed) {
        if (s?.quota) initialQuotas[s.target] = s.quota;
      }
      sendSse("snapshot", { quotas: initialQuotas, allowedSlots: initialAllowed });

      const entries = listAllowed(dbInstance, req.user.id);
      const nowMs = Date.now();
      const refreshTasks = entries.map(async (entry) => {
        if (closed || entry.isRemote || !entry.localSlotId) return;
        let slotEnabled = true;
        try {
          const row = dbInstance
            .prepare("SELECT enabled FROM gemini_slots WHERE id = ?")
            .get(entry.localSlotId);
          slotEnabled = Boolean(row?.enabled);
        } catch {}
        if (!slotEnabled) return;

        const rt =
          getLocalSlotRuntimeWithoutCreate(entry.localSlotId) ||
          slotPoolInstance?.getSlotRuntime?.(entry.localSlotId, { createIfMissing: true }) ||
          null;
        if (!rt?.getQuota) return;

        const existingAt = Number(rt._quotaAt || 0);
        const currentTier = typeof rt.getAccountTier === "function" ? normalizeAccountTier(rt.getAccountTier()) : "";
        const needsRefresh = !rt._quota || !existingAt || nowMs - existingAt >= 60_000 || !currentTier;
        if (!needsRefresh) return;

        sendSse("slot_quota", { target: entry.target, status: "pending", quota: formatQuotaPayload(rt._quota, existingAt, "ok"), tier: currentTier });
        try {
          const q = await rt.getQuota({ refresh: true, maxAgeMs: 60_000, timeoutMs: 25_000 });
          if (closed) return;
          const payload = formatQuotaPayload(q, rt._quotaAt || 0, q?.status || rt._quotaStatus || "ok");
          const status = payload?.status || q?.status || rt._quotaStatus || "error";
          const nextTier = typeof rt.getAccountTier === "function" ? normalizeAccountTier(rt.getAccountTier()) : "";
          sendSse("slot_quota", { target: entry.target, status, quota: payload, tier: nextTier });
        } catch {
          if (closed) return;
          const nextTier = typeof rt.getAccountTier === "function" ? normalizeAccountTier(rt.getAccountTier()) : "";
          sendSse("slot_quota", {
            target: entry.target,
            status: "error",
            quota: formatQuotaPayload(rt._quota, rt._quotaAt || 0, "error"),
            tier: nextTier,
          });
        }
      });

      await Promise.allSettled(refreshTasks);
      if (!closed) {
        sendSse("done", {
          ok: true,
          allowedSlots: buildAllowedSlotsForUser(req.user.id, activeSlotTarget, req.user.role),
        });
      }
    } catch {
      if (!closed) sendSse("error", { code: "UPSTREAM_BUSY", error: "Usage unavailable" });
    } finally {
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {}
      }
    }
  });

  // Picker quota for EVERY allowed local slot (not just last-used):
  // SWR fast-path returns cached/persisted quotas immediately when mode=swr
  // or when staleOk=1, and schedules background refresh through the global concurrency-2 semaphore.
  app.get("/api/auth/slots/quota", requireAuth, async (req, res) => {
    slotPoolInstance?.recordUserActivity?.();
    try {
      const entries = listAllowed(dbInstance, req.user.id);
      const swrMode = String(req.query?.mode || "").toLowerCase() === "swr" || req.query?.staleOk === "1";
      const quotas = {};
      const activeSlotTarget = String(req.user.activeSlotTarget || req.user.slotId || "");

      if (swrMode) {
        const nowMs = Date.now();
        for (const entry of entries) {
          if (entry.isRemote || !entry.localSlotId) continue;
          const rt =
            getLocalSlotRuntimeWithoutCreate(entry.localSlotId) ||
            slotPoolInstance?.getSlotRuntime?.(entry.localSlotId, { createIfMissing: true }) ||
            null;
          const payload = formatQuotaPayload(rt?._quota, rt?._quotaAt || 0, rt?._quotaStatus || "ok");
          if (payload) quotas[entry.target] = payload;
          const currentTier = typeof rt?.getAccountTier === "function" ? normalizeAccountTier(rt.getAccountTier()) : "";
          if (rt?.getQuota && (!rt._quota || !rt._quotaAt || nowMs - rt._quotaAt >= 60_000 || !currentTier)) {
            void rt.getQuota({ refresh: true, maxAgeMs: 60_000, timeoutMs: 25_000 }).catch(() => {});
          }
        }
        res.json({
          ok: true,
          swr: true,
          quotas,
          allowedSlots: buildAllowedSlotsForUser(req.user.id, activeSlotTarget, req.user.role),
        });
        return;
      }

      await Promise.allSettled(entries.map(async (entry) => {
        if (entry.isRemote || !entry.localSlotId) return;
        const rt = getLocalSlotRuntimeWithoutCreate(entry.localSlotId) ||
          slotPoolInstance?.getSlotRuntime?.(entry.localSlotId, { createIfMissing: true }) || null;
        if (!rt?.getQuota) return;
        try {
          const q = await rt.getQuota({ refresh: true, maxAgeMs: 60_000, timeoutMs: 25_000 });
          const payload = formatQuotaPayload(q, rt._quotaAt || 0, q?.status || rt._quotaStatus || "ok");
          if (payload) quotas[entry.target] = payload;
        } catch {}
      }));
      res.json({
        ok: true,
        quotas,
        allowedSlots: buildAllowedSlotsForUser(req.user.id, activeSlotTarget, req.user.role),
      });
    } catch {
      res.status(502).json({ ok: false, code: "UPSTREAM_BUSY", error: "Usage unavailable" });
    }
  });

  app.get("/api/auth/me", requireAuth, (req, res) => {
    const remoteNodeId = String(req.user.remoteNodeId || "").trim();
    const remoteSlotId = String(req.user.remoteSlotId || "").trim();
    const isRemote = Boolean(resolvedNodeType === "master" && remoteNodeId && remoteSlotId);

    let slotName = null;
    let slotEnabled = false;
    let remoteNodeName = null;
    if (isRemote) {
      const node = clusterManager.getNodeById(remoteNodeId);
      remoteNodeName = node?.name || remoteNodeId;
      const remoteSlot = Array.isArray(node?.remoteSlots)
        ? node.remoteSlots.find((s) => s.slotId === remoteSlotId) || null
        : null;
      slotName = remoteSlot?.name || remoteSlotId;
      slotEnabled = Boolean(node?.enabled && (remoteSlot ? remoteSlot.enabled !== false : true));
    } else if (req.user.slotId) {
      const slot = dbInstance
        .prepare("SELECT id, name, description, enabled FROM gemini_slots WHERE id = ?")
        .get(req.user.slotId);
      slotName = slot ? slot.name : null;
      slotEnabled = slot ? Boolean(slot.enabled) : false;
    }

    if (req.user.role !== "admin" && slotName) {
      slotName = slotNickname(slotName, activeSlotTargetForNick(req));
    }
    const effectiveSlotId =
      formatCompositeSlotTarget({
        slotId: req.user.slotId || null,
        remoteNodeId: isRemote ? remoteNodeId : "",
        remoteSlotId: isRemote ? remoteSlotId : "",
      }) || null;

    const activeSlotTarget = String(req.user.activeSlotTarget || effectiveSlotId || "").trim();
    const allowedSlots = buildAllowedSlotsForUser(req.user.id, activeSlotTarget, req.user.role);

    res.json({
      ok: true,
      nodeType: resolvedNodeType,
      isSlave: resolvedNodeType === "slave",
      isMaster: resolvedNodeType === "master",
      slotSelectionRequired: Boolean(req.user.slotSelectionRequired),
      slotRevoked: Boolean(req.user.slotRevoked),
      activeSlotTarget,
      allowedSlots,
      user: {
        id: req.user.id,
        username: req.user.username,
        role: req.user.role,
        slotId: effectiveSlotId,
        localSlotId: req.user.slotId || null,
        remoteNodeId: isRemote ? remoteNodeId : "",
        remoteSlotId: isRemote ? remoteSlotId : "",
        remoteNodeName,
        isRemoteSlot: isRemote,
        slotName,
        slotEnabled,
      },
      relay: {
        provider: RELAY_PROVIDER_LOCAL_10808,
        mode: RELAY_MODE_LOCAL_10808,
        storagePolicy: "zero-business-data-on-disk",
        proxyReachable: Boolean(proxyReachable),
      },
    });
  });

  // 5. Unknown /api/* routes return structured 404 JSON
  app.use("/api", (req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "The requested endpoint was not found.",
    });
  });

  // 6. Serve Built Luminous Gemini SPA Frontend (with zero-dependency in-memory brotli/gzip compression for static JS/CSS)
  const resolvedWebDistDir = path.resolve(webDistDir);
  if (fs.existsSync(resolvedWebDistDir)) {
    const compressedAssetCache = new Map();
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      if (!req.path.startsWith("/assets/")) return next();
      const ae = String(req.headers["accept-encoding"] || "").toLowerCase();
      const enc = ae.includes("br") ? "br" : ae.includes("gzip") ? "gzip" : "";
      if (!enc) return next();
      const rel = req.path.replace(/^\/+/, "");
      if (rel.includes("..") || !/\.(?:js|css|svg|json|map)$/i.test(rel)) return next();
      const fullPath = path.resolve(resolvedWebDistDir, rel);
      if (!fullPath.startsWith(resolvedWebDistDir + path.sep) || !fs.existsSync(fullPath)) return next();
      const cacheKey = `${fullPath}:${enc}`;
      let entry = compressedAssetCache.get(cacheKey);
      if (!entry) {
        try {
          const raw = fs.readFileSync(fullPath);
          const buf =
            enc === "br"
              ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
              : zlib.gzipSync(raw, { level: 6 });
          const ext = path.extname(fullPath).toLowerCase();
          const ct =
            ext === ".js"
              ? "application/javascript; charset=utf-8"
              : ext === ".css"
                ? "text/css; charset=utf-8"
                : ext === ".svg"
                  ? "image/svg+xml"
                  : "application/json; charset=utf-8";
          entry = { buf, ct };
          if (compressedAssetCache.size > 64) compressedAssetCache.clear();
          compressedAssetCache.set(cacheKey, entry);
        } catch {
          return next();
        }
      }
      res.setHeader("Content-Type", entry.ct);
      res.setHeader("Content-Encoding", enc);
      res.setHeader("Vary", "Accept-Encoding");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.removeHeader("Pragma");
      res.setHeader("Content-Length", String(entry.buf.length));
      if (req.method === "HEAD") return res.end();
      return res.end(entry.buf);
    });
    app.use(
      express.static(resolvedWebDistDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(".html")) {
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
            res.setHeader("Pragma", "no-cache");
            res.setHeader("Expires", "0");
            res.setHeader("Vary", "Cookie");
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
            res.removeHeader("Pragma");
          } else {
            res.setHeader("Cache-Control", "public, max-age=3600");
          }
        },
      })
    );
    app.get("*", (req, res) => {
      if (req.path.startsWith("/api/")) {
        return res.status(404).json({ ok: false, code: "NOT_FOUND", error: "The requested endpoint was not found." });
      }
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.setHeader("Vary", "Cookie");
      res.sendFile(path.join(resolvedWebDistDir, "index.html"));
    });
  }

  // 7. Global JSON Error Handler (zero stack trace or credential leakage)
  app.use((err, req, res, next) => {
    if (!err) return next();
    if (res.headersSent) return next(err);
    if (err.type === "entity.too.large") {
      return res.status(413).json({
        ok: false,
        code: "UNSUPPORTED_FILE",
        error: "Request body exceeds the 2MB limit. For large files, use the streaming upload endpoint /api/gemini/upload/stream.",
      });
    }
    if (err.type === "entity.parse.failed" || (err instanceof SyntaxError && err.status === 400)) {
      return res.status(400).json({
        ok: false,
        code: "FORBIDDEN",
        error: "Invalid JSON request body",
      });
    }
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    const code = typeof err.code === "string" && err.code ? err.code : "UPSTREAM_BUSY";
    res.status(status).json({
      ok: false,
      code,
      error: status >= 500 ? "The service channel is temporarily unavailable. Please try again later." : String(err.message || "Request failed"),
    });
  });

  function stopBackgroundTimers() {
    clearInterval(cleanupTimer);
    clusterManager.stopBackgroundSync();
  }

  return {
    app,
    nodeType: resolvedNodeType,
    clusterManager,
    migrationManager,
    slotPool: slotPoolInstance,
    slotLoginManager,
    mediaStreamRelay,
    uploadStreamRelay,
    resolveDefaultProxy,
    refreshProxyHealth,
    setBootProxyResult,
    stopBackgroundTimers,
    gateway,
  };
}

export async function boot({
  port = Number(process.env.PORT || DEFAULT_PORT),
  host = process.env.HOST || DEFAULT_HOST,
  webDistDir = process.env.WEB_DIST_DIR || path.resolve(__dirname, "../../web/dist"),
  proxyWaitMaxMs = Number(process.env.PROXY_WAIT_MAX_MS || 90_000),
  proxyWaitIntervalMs = Number(process.env.PROXY_WAIT_INTERVAL_MS || 2_000),
  skipSlotWarmup = process.env.SKIP_SLOT_WARMUP === "1",
  registerSignalHandlers = true,
} = {}) {
  const runtime = createServerRuntime({ webDistDir });
  const defaultProxy = runtime.resolveDefaultProxy();

  // Boot Order Guard (Wait-for-Proxy) BEFORE binding port & warming up Playwright slots
  const bootProxyResult = await waitForProxyReady(defaultProxy, {
    maxWaitMs: Math.max(0, Number.isFinite(proxyWaitMaxMs) ? proxyWaitMaxMs : 90_000),
    intervalMs: Math.max(100, Number.isFinite(proxyWaitIntervalMs) ? proxyWaitIntervalMs : 2_000),
  });
  runtime.setBootProxyResult(bootProxyResult);

  const listenOpts = host.includes(":") ? { port, host, ipv6Only: false } : { port, host };
  const server = await new Promise((resolve, reject) => {
    const srv = runtime.app.listen(listenOpts, () => resolve(srv));
    srv.once("error", reject);
  });

  // Unlimited request duration so SSE chat/remote-login streams are never dropped at Node's 5-min default
  server.requestTimeout = 0;
  // Keep-alive longer than reverse proxy / tunnel idle pools to prevent premature socket close 502s
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // No WebSocket endpoints remain; reject upgrade requests explicitly.
  server.on("upgrade", (req, socket) => {
    socket.destroy();
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const displayHost = host.includes(":") ? `[${host}]` : host;
  console.log(
    `[Server] Gemini Native Relay Platform listening on http://${displayHost}:${actualPort} (nodeType=${runtime.nodeType}, dual-stack IPv4+IPv6=${host === "::"}, relayMode=${RELAY_MODE_LOCAL_10808}, proxyReachable=${Boolean(bootProxyResult?.ok)})`
  );

  // Warm up enabled Gemini browser slots in background right after proxy guard completes
  if (!skipSlotWarmup) {
    runtime.slotPool.warmUpEnabledSlots()
      .then(async () => {
        // Upstream crawl is opt-in only and NEVER assigns chats to ERA or
        // anyone: unowned Google history stays unassigned (admin-only).
        if (process.env.LEGACY_MIGRATION_AUTO_CRAWL !== "1") return;
        try {
          const slots = db.prepare("SELECT id FROM gemini_slots WHERE enabled = 1").all();
          for (const { id: slotId } of slots) {
            const rt = runtime.slotPool.getSlotRuntime(slotId, { createIfMissing: false });
            if (!rt) continue;
            const listFn = runtime.slotPool.modules?.conversations?.listConversations;
            if (typeof listFn !== "function") continue;
            const out = await crawlAndMigrateUpstreamUnowned(db, slotId, "", (cursor) =>
              listFn(rt, { cursor, limit: 40 })
            );
            if (out.unassignedCount > 0) {
              console.log(`[legacy-quarantine] upstream crawl slot ${slotId}: ${out.unassignedCount} unassigned chats (admin-only)`);
            }
          }
        } catch (e) {
          console.warn("[legacy-migration] upstream crawl failed:", e?.message || e);
        }
      })
      .catch((e) => {
        console.error("[SlotPool] Warm-up error:", e?.message || e);
      });
  }

  let shuttingDown = false;
  let shutdownPromise = null;

  async function shutdown(signalName = "SIGTERM", { exitProcess = true } = {}) {
    if (shuttingDown) return shutdownPromise;
    shuttingDown = true;

    shutdownPromise = (async () => {
      console.log(`[Server] Received ${signalName}, starting graceful shutdown sequence...`);
      const watchdog = setTimeout(() => {
        console.error(`[Server] Graceful shutdown exceeded ${SHUTDOWN_WATCHDOG_MS}ms watchdog; forcing exit.`);
        if (exitProcess) process.exit(1);
      }, SHUTDOWN_WATCHDOG_MS);
      watchdog.unref?.();

      try {
        // 1. Stop accepting new HTTP connections & clear periodic cleanup timer
        runtime.stopBackgroundTimers();
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (!settled) {
              settled = true;
              resolve();
            }
          };
          const closeTimer = setTimeout(finish, 3000);
          closeTimer.unref?.();
          try {
            server.close(() => {
              clearTimeout(closeTimer);
              finish();
            });
            server.closeIdleConnections?.();
          } catch {
            clearTimeout(closeTimer);
            finish();
          }
        });

        // 2. Abort all active streaming uploads immediately
        try {
          const abortedCount = runtime.uploadStreamRelay.abortAll("SERVER_SHUTDOWN");
          if (abortedCount > 0) {
            console.log(`[Server] Aborted ${abortedCount} active upload stream(s).`);
          }
        } catch (err) {
          console.warn("[Server] uploadStreamRelay.abortAll warning:", err?.message || err);
        }

        // 3. Close resident Chromium slot browsers (cleaning /dev/shm caches) & stop remote login Xvfb/Chromium
        await Promise.allSettled([
          runtime.slotPool.shutdownAll(),
          runtime.slotLoginManager.stopAll(),
        ]);

        // 4. Close SQLite control database cleanly
        try {
          db.close();
        } catch (err) {
          console.warn("[Server] db.close warning:", err?.message || err);
        }
      } finally {
        clearTimeout(watchdog);
      }

      console.log("[Server] Graceful shutdown complete.");
      if (exitProcess) {
        process.exit(0);
      }
    })();

    return shutdownPromise;
  }

  if (registerSignalHandlers) {
    process.on("SIGTERM", () => {
      void shutdown("SIGTERM", { exitProcess: true });
    });
    process.on("SIGINT", () => {
      void shutdown("SIGINT", { exitProcess: true });
    });
  }

  return { server, runtime, shutdown };
}

const isDirectExecution =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  boot().catch((err) => {
    console.error("[Server] Fatal startup error:", err?.message || err);
    process.exit(1);
  });
}
