import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import { hashPassword as defaultHashPassword, Paths } from "./db.mjs";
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
import { createVersionChecker } from "./version-checker.mjs";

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
  const err = new Error(String(message || "请求处理失败"));
  err.status = Number.isInteger(status) ? status : 400;
  err.code = RELAY_ERROR_CODES.includes(code) ? code : "FORBIDDEN";
  return err;
}

function sendError(res, err, fallbackStatus = 500, fallbackCode = "UPSTREAM_BUSY", fallbackMsg = "管理请求处理失败") {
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
    throw createRouteError(400, "PROXY_10808_ERROR", "代理地址包含非法字符");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) && !/^(socks5h?|https?):\/\//i.test(s)) {
    throw createRouteError(400, "PROXY_10808_ERROR", "仅支持 http://、https://、socks5h:// 或 direct 代理协议");
  }
  const normalized = normalizeProxyUrl(s);
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw createRouteError(400, "PROXY_10808_ERROR", "代理地址格式无效");
  }
  if (!["socks5h:", "http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    throw createRouteError(400, "PROXY_10808_ERROR", "仅支持 http://、https://、socks5h:// 或 direct 代理协议");
  }
  if (parsed.port) {
    const p = Number(parsed.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw createRouteError(400, "PROXY_10808_ERROR", "代理端口无效");
    }
  }
  return normalized;
}

function assertValidSlotId(slotId) {
  const id = String(slotId ?? "").trim();
  if (!VALID_SLOT_ID_RE.test(id)) {
    throw createRouteError(400, "FORBIDDEN", "无效的槽位标识");
  }
  return id;
}

function isUniqueConstraintError(err) {
  const msg = String(err?.message || "");
  return /UNIQUE constraint failed/i.test(msg);
}

function formatUserRow(row, { remoteNodeMap = null } = {}) {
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
      error: "需要管理员权限",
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
        error: "停止登录请求体过大",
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
  bridgeStore = null,
  bridgeGateway = null,
  nodeType = "master",
  requireAuth = null,
  requireAdmin = null,
  uploadStreamRelay = null,
  getActiveUploadCount = null,
  testProxyUpstreamFn = testProxyUpstream,
  reclaimProfileLockFn = reclaimProfileLock,
  hashPasswordFn = defaultHashPassword,
  versionChecker = null,
  slotsDir = null,
  cacheBaseDir = "/dev/shm",
  removeDirFn = null,
} = {}) {
  const dbHandle = resolveDbHandle(db);
  if (!dbHandle) {
    throw new TypeError("createAdminRouter requires an injected db handle");
  }
  const resolvedNodeType = normalizeNodeType(nodeType || clusterManager?.nodeType || "master");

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
      return { ok: false, error: "待清理路径为空，已拒绝执行删除" };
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
      return { ok: false, error: "待清理路径不在受管槽位目录范围内，已拒绝递归删除" };
    }
    try {
      if (fs.existsSync(candidate)) {
        const st = fs.lstatSync(candidate);
        if (st.isSymbolicLink()) {
          return { ok: false, error: "待清理路径为符号链接，已拒绝递归删除" };
        }
      }
    } catch (err) {
      return { ok: false, error: `检查待清理路径失败：${String(err?.message || err)}` };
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
          error: "目标目录清理后仍存在残留文件（可能仍被进程占用）",
          targetDir: validated.targetDir,
        };
      }
      return { ok: true, unsafePath: false, error: "", targetDir: validated.targetDir };
    } catch (err) {
      return {
        ok: false,
        unsafePath: false,
        error: String(err?.code || err?.message || "磁盘目录清理失败").slice(0, 240),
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
  const resolvedVersionChecker =
    versionChecker && typeof versionChecker.checkForUpdates === "function"
      ? versionChecker
      : createVersionChecker({
          getProxyUrl: () => normalizeProxyUrl(configStore.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL)),
        });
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
    const bindRows = dbHandle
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
    return slots;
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
        error: "缺少认证中间件，拒绝访问管理接口",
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
        throw createRouteError(500, "UPSTREAM_BUSY", "远程登录管理器未初始化");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const reason = String(body.reason || "manual_stop").trim().slice(0, 120) || "manual_stop";
      const cancel = body.cancel !== false;
      const sessionId = body.sessionId ? String(body.sessionId).trim() : null;
      const result = await loginManager.stopLogin(slotId, { reason, cancel, sessionId });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "停止远程登录失败");
    }
  });

  adminSubRouter.post("/cluster/nodes/:nodeId/slots/:slotId/login/stop", parseBeaconOrJsonBody, (req, res) => {
    try {
      if (resolvedNodeType !== "master" || !clusterManager) {
        throw createRouteError(400, "FORBIDDEN", "仅主节点支持代理操作从节点远程登录");
      }
      const node = clusterManager.getNodeById(req.params.nodeId, { includeSecret: true });
      if (!node) {
        throw createRouteError(404, "NOT_FOUND", "从节点不存在");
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
      sendError(res, err, 400, "UPSTREAM_BUSY", "停止从节点远程登录失败");
    }
  });

  // 3. Route-scoped JSON parser (2mb limit) for all other admin endpoints
  adminSubRouter.use(express.json({ limit: "2mb" }));
  adminSubRouter.use((err, req, res, next) => {
    if (err && (err.type === "entity.parse.failed" || err instanceof SyntaxError)) {
      res.status(400).json({
        ok: false,
        code: "FORBIDDEN",
        error: "JSON 请求体格式无效",
      });
      return;
    }
    if (err && err.type === "entity.too.large") {
      res.status(413).json({
        ok: false,
        code: "UNSUPPORTED_FILE",
        error: "请求体超出大小限制",
      });
      return;
    }
    next(err);
  });

  // ================= VERSION UPDATE CHECK (ADMIN ONLY) =================

  adminSubRouter.get("/version", async (req, res) => {
    try {
      const force = req.query?.force === "1" || req.query?.force === "true";
      const info = await resolvedVersionChecker.checkForUpdates({ force });
      res.json(info);
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "检查版本更新失败");
    }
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
          error: err?.message || "代理探活失败",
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

      let bridgeSummary = { hostsCount: 0, onlineHostsCount: 0 };
      if (resolvedNodeType === "master" && bridgeStore) {
        try {
          bridgeStore.sweepOfflineHosts();
          const allHosts = bridgeStore.listHostsForUser(req.user.id, { isAdmin: true, all: true });
          bridgeSummary = {
            hostsCount: allHosts.length,
            onlineHostsCount: allHosts.filter((h) => h.online).length,
            gatewayStats: bridgeGateway?.getStats?.() || null,
          };
        } catch {}
      }

      res.json({
        ok: true,
        service: SERVICE_NAME,
        nodeType: resolvedNodeType,
        isSlave: resolvedNodeType === "slave",
        isMaster: resolvedNodeType === "master",
        storagePolicy: STORAGE_POLICY,
        relayMode: RELAY_MODE_LOCAL_10808,
        bridge: bridgeSummary,
        proxy: {
          url: maskProxyUrl(defaultProxy),
          config: parseProxyFields(defaultProxy),
          ok: Boolean(proxyResult?.ok),
          reachable: Boolean(proxyResult?.ok),
          tcpOpen: Boolean(proxyResult?.tcpOpen),
          direct: isDirectProxy(defaultProxy),
          latencyMs: proxyResult?.latencyMs ?? null,
          httpStatus: Number(proxyResult?.httpStatus || 0),
          error: proxyResult?.ok ? null : proxyResult?.error || "代理通道连接异常，请管理员检查代理配置",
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
      sendError(res, err, 500, "UPSTREAM_BUSY", "获取系统概览失败");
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
          throw createRouteError(400, "PROXY_10808_ERROR", err?.message || "代理配置无效");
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
        error: ok ? null : result?.error || "本机 10808 中转通道连接异常，请管理员检查代理服务",
        code: ok ? null : "PROXY_10808_ERROR",
        message: ok
          ? `连通正常（延迟 ${latencyMs ?? 0} 毫秒）`
          : "本机 10808 中转通道连接异常，请管理员检查代理服务",
      });
    } catch (err) {
      sendError(res, err, 400, "PROXY_10808_ERROR", "本机 10808 中转通道连接异常，请管理员检查代理服务");
    }
  });

  // ================= USERS CRUD =================

  const resolveAndValidateUserSlotBinding = (body, existingRow = null) => {
    const hasSlotPatch =
      body.slot_id !== undefined ||
      body.slotId !== undefined ||
      body.remote_node_id !== undefined ||
      body.remoteNodeId !== undefined ||
      body.remote_slot_id !== undefined ||
      body.remoteSlotId !== undefined;

    if (!hasSlotPatch && existingRow) {
      return {
        slotId: existingRow.slot_id || null,
        remoteNodeId: String(existingRow.remote_node_id || ""),
        remoteSlotId: String(existingRow.remote_slot_id || ""),
      };
    }

    const rawSlotId = body.slot_id !== undefined ? body.slot_id : body.slotId;
    const rawRemoteNodeId = body.remote_node_id !== undefined ? body.remote_node_id : body.remoteNodeId;
    const rawRemoteSlotId = body.remote_slot_id !== undefined ? body.remote_slot_id : body.remoteSlotId;

    const parsed = parseCompositeSlotTarget(rawSlotId, rawRemoteNodeId, rawRemoteSlotId);
    if (parsed.isRemote) {
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "仅主节点支持将用户绑定到从节点槽位");
      }
      const node = clusterManager?.getNodeById?.(parsed.remoteNodeId) || null;
      if (!node) {
        throw createRouteError(400, "NOT_FOUND", "指定的从节点不存在");
      }
      if (!VALID_SLOT_ID_RE.test(parsed.remoteSlotId)) {
        throw createRouteError(400, "FORBIDDEN", "指定的从节点槽位标识无效");
      }
      return {
        slotId: null,
        remoteNodeId: parsed.remoteNodeId,
        remoteSlotId: parsed.remoteSlotId,
      };
    }

    if (parsed.localSlotId) {
      const slotExists = dbHandle.prepare("SELECT id FROM gemini_slots WHERE id = ?").get(parsed.localSlotId);
      if (!slotExists) {
        throw createRouteError(400, "NOT_FOUND", "指定的 Gemini 槽位不存在");
      }
      return {
        slotId: parsed.localSlotId,
        remoteNodeId: "",
        remoteSlotId: "",
      };
    }

    return {
      slotId: null,
      remoteNodeId: "",
      remoteSlotId: "",
    };
  };

  adminSubRouter.get("/users", (req, res) => {
    try {
      const remoteNodeMap = buildRemoteNodeMap();
      const rows = dbHandle
        .prepare(
          `SELECT u.id, u.username, u.role, u.enabled, u.slot_id, u.remote_node_id, u.remote_slot_id, u.created_at, u.updated_at, s.name AS slot_name
           FROM users u LEFT JOIN gemini_slots s ON s.id = u.slot_id
           ORDER BY u.created_at ASC`
        )
        .all();
      res.json({
        ok: true,
        users: rows.map((row) => formatUserRow(row, { remoteNodeMap })),
      });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "获取用户列表失败");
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
        throw createRouteError(400, "FORBIDDEN", "用户名不能为空且长度不能超过 100 个字符");
      }
      if (!password || password.length < 4) {
        throw createRouteError(400, "FORBIDDEN", "密码不能为空且长度至少为 4 位");
      }
      if (!VALID_ROLES.has(role)) {
        throw createRouteError(400, "FORBIDDEN", "无效的用户角色，仅支持 user 或 admin");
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
          throw createRouteError(409, "UPSTREAM_BUSY", "用户名已存在");
        }
        throw err;
      }

      const remoteNodeMap = buildRemoteNodeMap();
      const created = dbHandle
        .prepare(
          `SELECT u.id, u.username, u.role, u.enabled, u.slot_id, u.remote_node_id, u.remote_slot_id, u.created_at, u.updated_at, s.name AS slot_name
           FROM users u LEFT JOIN gemini_slots s ON s.id = u.slot_id
           WHERE u.id = ?`
        )
        .get(id);

      res.status(201).json({
        ok: true,
        id,
        user: formatUserRow(created, { remoteNodeMap }),
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "创建用户失败");
    }
  });

  const handleUpdateUser = (req, res) => {
    try {
      const id = String(req.params.id || "").trim();
      const existing = dbHandle.prepare("SELECT * FROM users WHERE id = ?").get(id);
      if (!existing) {
        throw createRouteError(404, "NOT_FOUND", "用户不存在");
      }

      const body = req.body || {};
      const username = body.username !== undefined ? String(body.username).trim() : existing.username;
      const role = body.role !== undefined ? String(body.role).trim() : existing.role;
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : Boolean(existing.enabled);
      const hasPasswordPatch = body.password !== undefined && String(body.password) !== "";

      if (!username || username.length > 100) {
        throw createRouteError(400, "FORBIDDEN", "用户名不能为空且长度不能超过 100 个字符");
      }
      if (!VALID_ROLES.has(role)) {
        throw createRouteError(400, "FORBIDDEN", "无效的用户角色，仅支持 user 或 admin");
      }
      if (hasPasswordPatch && String(body.password).length < 4) {
        throw createRouteError(400, "FORBIDDEN", "新密码长度至少为 4 位");
      }
      if (id === req.user.id) {
        if (!enabled) {
          throw createRouteError(400, "FORBIDDEN", "不能停用当前登录的管理员账号");
        }
        if (role !== "admin") {
          throw createRouteError(400, "FORBIDDEN", "不能降级当前登录的管理员账号权限");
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
          throw createRouteError(409, "UPSTREAM_BUSY", "用户名已存在");
        }
        throw err;
      }

      if (!enabled || hasPasswordPatch) {
        dbHandle.prepare("DELETE FROM web_sessions WHERE user_id = ?").run(id);
      }
      if (!enabled && bridgeStore) {
        try {
          const rev = bridgeStore.revokeAllForUser(id, { deleteHosts: false });
          for (const hid of rev.hostIds || []) {
            bridgeGateway?.disconnectHost?.(hid, "owner_disabled");
          }
        } catch {}
      }

      const remoteNodeMap = buildRemoteNodeMap();
      const updated = dbHandle
        .prepare(
          `SELECT u.id, u.username, u.role, u.enabled, u.slot_id, u.remote_node_id, u.remote_slot_id, u.created_at, u.updated_at, s.name AS slot_name
           FROM users u LEFT JOIN gemini_slots s ON s.id = u.slot_id
           WHERE u.id = ?`
        )
        .get(id);

      res.json({
        ok: true,
        user: formatUserRow(updated, { remoteNodeMap }),
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "更新用户失败");
    }
  };

  adminSubRouter.patch("/users/:id", handleUpdateUser);
  adminSubRouter.put("/users/:id", handleUpdateUser);

  adminSubRouter.delete("/users/:id", (req, res) => {
    try {
      const id = String(req.params.id || "").trim();
      if (id === req.user.id) {
        throw createRouteError(400, "FORBIDDEN", "不能删除当前登录的管理员账号");
      }
      const existing = dbHandle.prepare("SELECT id FROM users WHERE id = ?").get(id);
      if (!existing) {
        throw createRouteError(404, "NOT_FOUND", "用户不存在");
      }
      dbHandle.prepare("DELETE FROM web_sessions WHERE user_id = ?").run(id);
      if (bridgeStore) {
        try {
          const rev = bridgeStore.revokeAllForUser(id, { deleteHosts: true });
          for (const hid of rev.hostIds || []) {
            bridgeGateway?.disconnectHost?.(hid, "owner_deleted");
          }
        } catch {}
      }
      dbHandle.prepare("DELETE FROM users WHERE id = ?").run(id);
      res.json({ ok: true, id, deleted: true });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "删除用户失败");
    }
  });

  // ================= SLOTS CRUD & RESET =================

  adminSubRouter.get("/slots", async (req, res) => {
    try {
      const slots = await buildMergedSlots();
      const pendingCleanups = listPendingSlotCleanups();
      res.json({ ok: true, slots, pendingCleanups });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "获取槽位列表失败");
    }
  });

  adminSubRouter.get("/slots/cleanups", (req, res) => {
    try {
      res.json({ ok: true, pendingCleanups: listPendingSlotCleanups() });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "获取待清理槽位任务失败");
    }
  });

  adminSubRouter.post("/slots/cleanups/:cleanupId/retry", (req, res) => {
    try {
      const cleanupId = String(req.params.cleanupId || "").trim();
      const row = dbHandle.prepare("SELECT * FROM slot_cleanup_tasks WHERE id = ?").get(cleanupId);
      if (!row) {
        throw createRouteError(404, "NOT_FOUND", "清理任务不存在");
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
      sendError(res, err, 400, "FORBIDDEN", "重试清理槽位目录失败");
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

      if (!name || name.length > 100) {
        throw createRouteError(400, "FORBIDDEN", "槽位名称不能为空且长度不能超过 100 个字符");
      }

      const id = `slot-${crypto.randomBytes(4).toString("hex")}`;
      const slotRootDir = path.join(resolveSlotsDir(), id);
      const profileDir = path.join(slotRootDir, "profile");
      fs.mkdirSync(profileDir, { recursive: true });

      const now = new Date().toISOString();
      try {
        dbHandle
          .prepare(
            "INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
          )
          .run(id, name, description, enabled ? 1 : 0, proxyOverride, profileDir, now, now);
      } catch (err) {
        try {
          fs.rmSync(slotRootDir, { recursive: true, force: true });
        } catch {}
        if (isUniqueConstraintError(err)) {
          throw createRouteError(409, "UPSTREAM_BUSY", "槽位名称已存在");
        }
        throw err;
      }

      if (typeof slotPool?.reloadSlots === "function") {
        await safeInvoke(() => slotPool.reloadSlots());
      }

      const slots = await buildMergedSlots();
      const createdSlot = slots.find((s) => s.id === id) || null;
      res.status(201).json({
        ok: true,
        id,
        slot: createdSlot,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "创建槽位失败");
    }
  });

  const handleUpdateSlot = async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      const existing = dbHandle.prepare("SELECT * FROM gemini_slots WHERE id = ?").get(id);
      if (!existing) {
        throw createRouteError(404, "NOT_FOUND", "槽位不存在");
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

      if (!name || name.length > 100) {
        throw createRouteError(400, "FORBIDDEN", "槽位名称不能为空且长度不能超过 100 个字符");
      }

      try {
        dbHandle
          .prepare(
            "UPDATE gemini_slots SET name = ?, description = ?, enabled = ?, proxy_override = ?, updated_at = ? WHERE id = ?"
          )
          .run(name, description, enabled ? 1 : 0, proxyOverride, new Date().toISOString(), id);
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw createRouteError(409, "UPSTREAM_BUSY", "槽位名称已存在");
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
      sendError(res, err, 400, "FORBIDDEN", "更新槽位失败");
    }
  };

  adminSubRouter.patch("/slots/:id", handleUpdateSlot);
  adminSubRouter.put("/slots/:id", handleUpdateSlot);

  adminSubRouter.delete("/slots/:id", async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      const existing = dbHandle.prepare("SELECT * FROM gemini_slots WHERE id = ?").get(id);
      if (!existing) {
        throw createRouteError(404, "NOT_FOUND", "槽位不存在");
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
      sendError(res, err, 400, "FORBIDDEN", "删除槽位失败");
    }
  });

  adminSubRouter.post("/slots/:id/reset", async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      const existing = dbHandle.prepare("SELECT * FROM gemini_slots WHERE id = ?").get(id);
      if (!existing) {
        throw createRouteError(404, "NOT_FOUND", "槽位不存在");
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
      sendError(res, err, 500, "UPSTREAM_BUSY", "重置槽位登录状态失败");
    }
  });

  // ================= REMOTE LOGIN WIZARD ROUTES =================

  adminSubRouter.post("/slots/:id/login/start", async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      if (!loginManager || typeof loginManager.startLogin !== "function") {
        throw createRouteError(500, "UPSTREAM_BUSY", "远程登录管理器未初始化");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await loginManager.startLogin(id, req.user.id, {
        email: String(body.email || ""),
        openRemoteBrowser: body.openRemoteBrowser !== false,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "启动远程登录失败");
    }
  });

  adminSubRouter.post("/slots/:id/login/input", async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      if (!loginManager || typeof loginManager.sendInput !== "function") {
        throw createRouteError(500, "UPSTREAM_BUSY", "远程登录管理器未初始化");
      }
      const result = await loginManager.sendInput(id, req.body || {});
      res.json({ ok: true, ...result });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "远程登录输入发送失败");
    }
  });

  adminSubRouter.get("/slots/:id/login/stream", (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      if (!loginManager || typeof loginManager.attachStream !== "function") {
        throw createRouteError(500, "UPSTREAM_BUSY", "远程登录管理器未初始化");
      }
      loginManager.attachStream(id, req, res);
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "建立远程登录画面流失败");
    }
  });

  adminSubRouter.get("/slots/:id/login/status", async (req, res) => {
    try {
      const id = assertValidSlotId(req.params.id);
      if (!loginManager || typeof loginManager.getStatus !== "function") {
        throw createRouteError(500, "UPSTREAM_BUSY", "远程登录管理器未初始化");
      }
      const status = await loginManager.getStatus(id);
      res.json({ ok: true, ...status });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "获取远程登录状态失败");
    }
  });

  // ================= SANITIZED RELAY CONFIG & SECRET ROTATION =================

  adminSubRouter.get("/relay/config", (req, res) => {
    try {
      const config = buildSanitizedRelayConfig(null, { store: configStore });
      res.json({ ok: true, config });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "读取中转配置失败");
    }
  });

  adminSubRouter.put("/relay/config", async (req, res) => {
    try {
      const patch = req.body;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw createRouteError(400, "FORBIDDEN", "配置更新请求格式无效");
      }

      for (const key of Object.keys(patch)) {
        if (FORBIDDEN_RELAY_KEYS.has(key) || /secret|deploy.?command/i.test(key)) {
          throw createRouteError(
            400,
            "FORBIDDEN",
            "安全提示：禁止通过配置接口写入明文中转密钥，请使用重新生成密钥功能"
          );
        }
      }

      const rawProvider = patch.relay_provider !== undefined ? patch.relay_provider : patch.relayProvider;
      if (rawProvider !== undefined && String(rawProvider).trim() !== "" && String(rawProvider).trim() !== RELAY_PROVIDER_LOCAL_10808) {
        throw createRouteError(
          400,
          "FORBIDDEN",
          "安全策略锁定仅允许本机 10808 纯流式中转模式，禁止切换至外部中转节点"
        );
      }

      const rawMode = patch.relay_mode !== undefined ? patch.relay_mode : patch.relayMode;
      if (rawMode !== undefined && String(rawMode).trim() !== "" && String(rawMode).trim() !== RELAY_MODE_LOCAL_10808) {
        throw createRouteError(400, "FORBIDDEN", "安全策略锁定仅允许本机 10808 纯流式中转模式");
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
        message: "配置已更新生效",
        config,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "更新中转配置失败");
    }
  });

  adminSubRouter.post("/relay/rotate-secret", (req, res) => {
    try {
      const rotated = rotateRelaySecret({ store: configStore });
      res.json({
        ok: true,
        message: "密钥已轮换生效",
        ...rotated,
      });
    } catch (err) {
      sendError(res, err, 500, "FORBIDDEN", "轮换中转密钥失败");
    }
  });

  // ================= MULTI-NODE CLUSTER (SLAVE KEYS & MASTER NODES) =================

  // --- Slave Connection Keys (used by Master to authenticate against this Slave) ---
  adminSubRouter.get("/cluster/keys", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "集群管理器未初始化");
      }
      res.json({
        ok: true,
        nodeType: resolvedNodeType,
        keys: clusterManager.listKeys(),
      });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "获取连接密钥列表失败");
    }
  });

  adminSubRouter.post("/cluster/keys", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "集群管理器未初始化");
      }
      if (resolvedNodeType !== "slave") {
        throw createRouteError(400, "FORBIDDEN", "当前为主节点（MASTER），仅从节点（NODE_TYPE=slave）支持创建主节点连接密钥");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const created = clusterManager.createKey({ name: body.name || "" });
      res.status(201).json({
        ok: true,
        key: created,
        plainKey: created.key,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "创建连接密钥失败");
    }
  });

  adminSubRouter.patch("/cluster/keys/:id", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "集群管理器未初始化");
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const updated = clusterManager.updateKey(req.params.id, {
        name: body.name,
        enabled: body.enabled,
      });
      res.json({ ok: true, key: updated });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "更新连接密钥失败");
    }
  });

  adminSubRouter.delete("/cluster/keys/:id", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "集群管理器未初始化");
      }
      const result = clusterManager.deleteKey(req.params.id);
      res.json({ ok: true, id: result.id, deleted: true });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "删除连接密钥失败");
    }
  });

  // --- Master Slave-Node Registry & Remote Slot Management ---
  adminSubRouter.get("/cluster/nodes", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "集群管理器未初始化");
      }
      res.json({
        ok: true,
        nodeType: resolvedNodeType,
        nodes: clusterManager.listNodes(),
        remoteSlots: clusterManager.listAllRemoteSlots(),
      });
    } catch (err) {
      sendError(res, err, 500, "UPSTREAM_BUSY", "获取从节点列表失败");
    }
  });

  adminSubRouter.post("/cluster/nodes/test", async (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "集群管理器未初始化");
      }
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "仅主节点支持测试连接从节点");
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
          throw createRouteError(404, "NOT_FOUND", "从节点不存在");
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
      sendError(res, err, 400, "FORBIDDEN", "测试连接从节点失败");
    }
  });

  adminSubRouter.post("/cluster/nodes", async (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "集群管理器未初始化");
      }
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "当前为从节点（SLAVE），仅主节点支持添加从节点");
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
          throw createRouteError(400, "FORBIDDEN", probe.error || "无法连接到从节点，请核对 IP、端口和密钥");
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
        error: err?.message || "同步失败",
      }));
      res.status(201).json({
        ok: true,
        id: created.id,
        node: synced.node || created,
        syncOk: Boolean(synced.ok),
        syncError: synced.error || null,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "添加从节点失败");
    }
  });

  const handleUpdateClusterNode = async (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "集群管理器未初始化");
      }
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "仅主节点支持修改从节点");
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
          error: err?.message || "同步失败",
        }));
      }
      res.json({
        ok: true,
        node: synced.node || updated,
        syncOk: Boolean(synced.ok),
        syncError: synced.error || null,
      });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "更新从节点失败");
    }
  };

  adminSubRouter.patch("/cluster/nodes/:id", handleUpdateClusterNode);
  adminSubRouter.put("/cluster/nodes/:id", handleUpdateClusterNode);

  adminSubRouter.delete("/cluster/nodes/:id", (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "集群管理器未初始化");
      }
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "仅主节点支持删除从节点");
      }
      const result = clusterManager.deleteNode(req.params.id);
      res.json({ ok: true, id: result.id, deleted: true });
    } catch (err) {
      sendError(res, err, 400, "FORBIDDEN", "删除从节点失败");
    }
  });

  adminSubRouter.post("/cluster/nodes/:id/sync", async (req, res) => {
    try {
      if (!clusterManager) {
        throw createRouteError(500, "UPSTREAM_BUSY", "集群管理器未初始化");
      }
      if (resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "仅主节点支持同步从节点");
      }
      const result = await clusterManager.syncNode(req.params.id);
      res.json({
        ok: true,
        syncOk: Boolean(result.ok),
        node: result.node,
        error: result.error || null,
      });
    } catch (err) {
      sendError(res, err, 400, "UPSTREAM_BUSY", "同步从节点状态失败");
    }
  });

  // Proxy Slave Slot CRUD & Remote Login Wizard from Master Admin -> Slave /api/cluster/v1/slots*
  const proxyClusterNodeSlots = (req, res) => {
    try {
      if (!clusterManager || resolvedNodeType !== "master") {
        throw createRouteError(400, "FORBIDDEN", "仅主节点支持管理从节点槽位");
      }
      const node = clusterManager.getNodeById(req.params.nodeId, { includeSecret: true });
      if (!node) {
        throw createRouteError(404, "NOT_FOUND", "从节点不存在");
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
      sendError(res, err, 400, "UPSTREAM_BUSY", "代理操作从节点槽位失败");
    }
  };

  adminSubRouter.all("/cluster/nodes/:nodeId/slots", proxyClusterNodeSlots);
  adminSubRouter.all("/cluster/nodes/:nodeId/slots/*", proxyClusterNodeSlots);

  // Explicitly reject unknown or removed legacy admin endpoints with 404 NOT_FOUND
  adminSubRouter.use((req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "管理接口不存在或已废弃",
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
