import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";

/**
 * Multi-Node Master / Slave Cluster Manager (`NODE_TYPE=master` | `NODE_TYPE=slave`):
 * - Slave mode: manages SHA-256 hashed connection keys (`cluster_keys`) and verifies `X-Cluster-Key`
 *   using constant-time comparison so Master nodes can control & stream Slave browser slots.
 * - Master mode: manages Slave node registry (`cluster_nodes`), tests & syncs remote Google slots,
 *   parses composite slot targets (`node:<nodeId>:<remoteSlotId>`), and transparently zero-buffering
 *   proxies JSON, SSE streams, raw binary uploads, Range/206 media streams, and Remote Login Wizard
 *   sessions between Master and Slave.
 */

export const CLUSTER_KEY_HEADER = "x-cluster-key";
export const CLUSTER_USER_ID_HEADER = "x-cluster-user-id";
export const CLUSTER_USER_ROLE_HEADER = "x-cluster-user-role";
export const CLUSTER_SLOT_ID_HEADER = "x-cluster-slot-id";

export function normalizeNodeType(raw) {
  return String(raw ?? "master").trim().toLowerCase() === "slave" ? "slave" : "master";
}

export function hashClusterKey(rawKey) {
  return crypto.createHash("sha256").update(String(rawKey ?? "")).digest("hex");
}

export function generateClusterKey() {
  return `g2g_sk_${crypto.randomBytes(24).toString("hex")}`;
}

export function maskClusterKey(rawKey) {
  const s = String(rawKey ?? "").trim();
  if (!s) return "";
  if (s.length <= 10) return `${s.slice(0, 4)}••••`;
  return `${s.slice(0, 10)}••••${s.slice(-4)}`;
}

export function parseCompositeSlotTarget(rawTarget, explicitNodeId = "", explicitRemoteSlotId = "") {
  const rNode = String(explicitNodeId ?? "").trim();
  const rSlot = String(explicitRemoteSlotId ?? "").trim();
  if (rNode && rSlot) {
    return { isRemote: true, localSlotId: null, remoteNodeId: rNode, remoteSlotId: rSlot };
  }
  const s = String(rawTarget ?? "").trim();
  if (!s) {
    return { isRemote: false, localSlotId: null, remoteNodeId: "", remoteSlotId: "" };
  }
  if (s.startsWith("node:")) {
    const rest = s.slice(5);
    const sep = rest.indexOf(":");
    if (sep > 0 && sep < rest.length - 1) {
      return {
        isRemote: true,
        localSlotId: null,
        remoteNodeId: rest.slice(0, sep).trim(),
        remoteSlotId: rest.slice(sep + 1).trim(),
      };
    }
  }
  return { isRemote: false, localSlotId: s, remoteNodeId: "", remoteSlotId: "" };
}

export function formatCompositeSlotTarget({ slotId = null, remoteNodeId = "", remoteSlotId = "" } = {}) {
  const rn = String(remoteNodeId ?? "").trim();
  const rs = String(remoteSlotId ?? "").trim();
  if (rn && rs) return `node:${rn}:${rs}`;
  return String(slotId ?? "").trim();
}

function createClusterError(status, code, message) {
  const err = new Error(String(message || "Cluster request failed"));
  err.status = status;
  err.code = code;
  return err;
}

export function normalizeSlaveEndpoint({ protocol = "", host = "", port = "", baseUrl = "" } = {}) {
  const rawBase = String(baseUrl ?? "").trim();
  let parsedUrl;
  if (rawBase) {
    if (/[\r\n\s]/.test(rawBase)) {
      throw createClusterError(400, "FORBIDDEN", "Slave node address contains invalid whitespace");
    }
    const withScheme = /^https?:\/\//i.test(rawBase) ? rawBase : `http://${rawBase}`;
    try {
      parsedUrl = new URL(withScheme);
    } catch {
      throw createClusterError(400, "FORBIDDEN", "Invalid slave node address format. Enter a valid IP address / domain and port.");
    }
  } else {
    const cleanHost = String(host ?? "").trim();
    if (!cleanHost || /[\r\n\s/?#@]/.test(cleanHost)) {
      throw createClusterError(400, "FORBIDDEN", "Enter a valid slave node IP address or domain");
    }
    const cleanProto = String(protocol || "http").trim().toLowerCase() === "https" ? "https" : "http";
    const portNum = port === "" || port === null || port === undefined
      ? cleanProto === "https" ? 443 : 18848
      : Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw createClusterError(400, "FORBIDDEN", "Slave node port must be between 1 and 65535");
    }
    const hostFormatted = cleanHost.includes(":") && !cleanHost.startsWith("[") ? `[${cleanHost}]` : cleanHost;
    try {
      parsedUrl = new URL(`${cleanProto}://${hostFormatted}:${portNum}`);
    } catch {
      throw createClusterError(400, "FORBIDDEN", "Invalid slave node address format");
    }
  }

  const proto = parsedUrl.protocol === "https:" ? "https" : parsedUrl.protocol === "http:" ? "http" : "";
  if (!proto) {
    throw createClusterError(400, "FORBIDDEN", "Only http:// or https:// can be used to connect to a slave node");
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw createClusterError(400, "FORBIDDEN", "Do not embed credentials in the address. Enter the connection key in the key field.");
  }
  const resolvedHost = parsedUrl.hostname;
  if (!resolvedHost) {
    throw createClusterError(400, "FORBIDDEN", "Missing slave node hostname or IP address");
  }
  const resolvedPort = parsedUrl.port
    ? Number(parsedUrl.port)
    : proto === "https"
      ? 443
      : 80;
  if (!Number.isInteger(resolvedPort) || resolvedPort < 1 || resolvedPort > 65535) {
    throw createClusterError(400, "FORBIDDEN", "Invalid slave node port");
  }
  const defaultPort = (proto === "http" && resolvedPort === 80) || (proto === "https" && resolvedPort === 443);
  const hostPart = resolvedHost.includes(":") && !resolvedHost.startsWith("[") ? `[${resolvedHost}]` : resolvedHost;
  const cleanBase = `${proto}://${hostPart}${defaultPort ? "" : `:${resolvedPort}`}`;

  return {
    protocol: proto,
    host: resolvedHost,
    port: resolvedPort,
    baseUrl: cleanBase,
  };
}

function safeParseJsonArray(raw) {
  try {
    const parsed = JSON.parse(String(raw || "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatNodeRow(row, { includeSecret = false } = {}) {
  if (!row) return null;
  const remoteSlots = safeParseJsonArray(row.remote_slots_json);
  const out = {
    id: row.id,
    name: row.name,
    protocol: row.protocol || "http",
    host: row.host,
    port: Number(row.port) || 18848,
    baseUrl: row.base_url,
    enabled: Boolean(row.enabled),
    status: row.status || "unknown",
    latencyMs: row.latency_ms === null || row.latency_ms === undefined ? null : Number(row.latency_ms),
    lastSeenAt: row.last_seen_at || "",
    lastError: row.last_error || "",
    apiKeyMasked: maskClusterKey(row.api_key),
    hasApiKey: Boolean(row.api_key),
    remoteSlots,
    slotCount: remoteSlots.length,
    onlineSlotCount: remoteSlots.filter((s) => Boolean(s?.online && s?.googleSignedIn)).length,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (includeSecret) {
    out.apiKey = row.api_key;
  }
  return out;
}

function ensureClusterTables(db) {
  if (!db || typeof db.exec !== "function") return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS cluster_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      last_used_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS cluster_nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      protocol TEXT NOT NULL DEFAULT 'http',
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 18848,
      base_url TEXT NOT NULL,
      api_key TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'unknown',
      latency_ms INTEGER NULL,
      last_seen_at TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      remote_slots_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

const FORWARD_REQ_HEADERS = [
  "content-type",
  "content-length",
  "accept",
  "range",
  "if-none-match",
  "if-modified-since",
  "last-event-id",
  "x-upload-id",
  "x-file-name",
  "x-file-size",
  "x-file-mime",
  "user-agent",
];

const FORWARD_RES_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "content-disposition",
  "cache-control",
  "pragma",
  "etag",
  "last-modified",
  "x-accel-buffering",
  "x-content-type-options",
];

export function createClusterManager({
  db,
  nodeType = process.env.NODE_TYPE || "master",
  probeTimeoutMs = 12_000,
  syncIntervalMs = 60_000,
} = {}) {
  const resolvedNodeType = normalizeNodeType(nodeType);
  ensureClusterTables(db);

  // ================= SLAVE CONNECTION KEYS =================

  function listKeys() {
    const rows = db
      .prepare("SELECT id, name, key_prefix, enabled, created_at, last_used_at FROM cluster_keys ORDER BY created_at DESC")
      .all();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      keyPrefix: r.key_prefix,
      enabled: Boolean(r.enabled),
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at || "",
    }));
  }

  function createKey({ name = "" } = {}) {
    const cleanName = String(name ?? "").trim().slice(0, 64) || `Master key-${new Date().toISOString().slice(0, 10)}`;
    const rawKey = generateClusterKey();
    const keyHash = hashClusterKey(rawKey);
    const keyPrefix = `${rawKey.slice(0, 12)}...`;
    const id = `ck-${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO cluster_keys(id, name, key_hash, key_prefix, enabled, created_at, last_used_at) VALUES (?, ?, ?, ?, 1, ?, '')"
    ).run(id, cleanName, keyHash, keyPrefix, now);
    return {
      id,
      name: cleanName,
      key: rawKey,
      keyPrefix,
      enabled: true,
      createdAt: now,
      lastUsedAt: "",
    };
  }

  function updateKey(id, { name, enabled } = {}) {
    const cleanId = String(id ?? "").trim();
    const existing = db.prepare("SELECT * FROM cluster_keys WHERE id = ?").get(cleanId);
    if (!existing) {
      throw createClusterError(404, "NOT_FOUND", "Connection key not found");
    }
    const nextName = name !== undefined ? String(name).trim().slice(0, 64) || existing.name : existing.name;
    const nextEnabled = enabled !== undefined ? (enabled ? 1 : 0) : existing.enabled;
    db.prepare("UPDATE cluster_keys SET name = ?, enabled = ? WHERE id = ?").run(nextName, nextEnabled, cleanId);
    return {
      id: existing.id,
      name: nextName,
      keyPrefix: existing.key_prefix,
      enabled: Boolean(nextEnabled),
      createdAt: existing.created_at,
      lastUsedAt: existing.last_used_at || "",
    };
  }

  function deleteKey(id) {
    const cleanId = String(id ?? "").trim();
    const res = db.prepare("DELETE FROM cluster_keys WHERE id = ?").run(cleanId);
    if (!res.changes) {
      throw createClusterError(404, "NOT_FOUND", "Connection key not found");
    }
    return { ok: true, id: cleanId };
  }

  function verifyKey(rawKey) {
    const clean = String(rawKey ?? "").trim();
    if (!clean || clean.length < 8) return null;
    const candidateHash = hashClusterKey(clean);
    const candidateBuf = Buffer.from(candidateHash, "hex");
    const rows = db.prepare("SELECT id, name, key_hash, key_prefix, enabled FROM cluster_keys WHERE enabled = 1").all();
    for (const r of rows) {
      try {
        const expectedBuf = Buffer.from(String(r.key_hash || ""), "hex");
        if (expectedBuf.length === candidateBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
          const now = new Date().toISOString();
          try {
            db.prepare("UPDATE cluster_keys SET last_used_at = ? WHERE id = ?").run(now, r.id);
          } catch {}
          return { id: r.id, name: r.name, keyPrefix: r.key_prefix };
        }
      } catch {}
    }
    return null;
  }

  // ================= MASTER SLAVE-NODE REGISTRY =================

  function listNodes({ includeSecret = false } = {}) {
    const rows = db.prepare("SELECT * FROM cluster_nodes ORDER BY created_at ASC").all();
    return rows.map((r) => formatNodeRow(r, { includeSecret }));
  }

  function getNodeById(id, { includeSecret = false } = {}) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return null;
    const row = db.prepare("SELECT * FROM cluster_nodes WHERE id = ?").get(cleanId);
    return formatNodeRow(row, { includeSecret });
  }

  function createNode({ name = "", protocol = "http", host = "", port = 18848, baseUrl = "", apiKey = "", enabled = true } = {}) {
    const cleanName = String(name ?? "").trim().slice(0, 64);
    if (!cleanName) {
      throw createClusterError(400, "FORBIDDEN", "Enter a slave node name");
    }
    const cleanKey = String(apiKey ?? "").trim();
    if (!cleanKey || cleanKey.length < 8) {
      throw createClusterError(400, "FORBIDDEN", "Enter a valid slave node connection key");
    }
    const endpoint = normalizeSlaveEndpoint({ protocol, host, port, baseUrl });
    const dup = db.prepare("SELECT id FROM cluster_nodes WHERE name = ?").get(cleanName);
    if (dup) {
      throw createClusterError(409, "FORBIDDEN", `Slave node name "${cleanName}" already exists`);
    }
    const id = `node-${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO cluster_nodes(id, name, protocol, host, port, base_url, api_key, enabled, status, latency_ms, last_seen_at, last_error, remote_slots_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', NULL, '', '', '[]', ?, ?)`
    ).run(id, cleanName, endpoint.protocol, endpoint.host, endpoint.port, endpoint.baseUrl, cleanKey, enabled ? 1 : 0, now, now);
    return getNodeById(id);
  }

  function updateNode(id, patch = {}) {
    const cleanId = String(id ?? "").trim();
    const existing = db.prepare("SELECT * FROM cluster_nodes WHERE id = ?").get(cleanId);
    if (!existing) {
      throw createClusterError(404, "NOT_FOUND", "Slave node not found");
    }
    const nextName = patch.name !== undefined ? String(patch.name).trim().slice(0, 64) : existing.name;
    if (!nextName) {
      throw createClusterError(400, "FORBIDDEN", "Slave node name must not be empty");
    }
    if (nextName !== existing.name) {
      const dup = db.prepare("SELECT id FROM cluster_nodes WHERE name = ? AND id <> ?").get(nextName, cleanId);
      if (dup) throw createClusterError(409, "FORBIDDEN", `Slave node name "${nextName}" already exists`);
    }
    const hasEndpointUpdate =
      patch.baseUrl !== undefined || patch.host !== undefined || patch.port !== undefined || patch.protocol !== undefined;
    const endpoint = hasEndpointUpdate
      ? normalizeSlaveEndpoint({
          protocol: patch.protocol ?? existing.protocol,
          host: patch.host ?? existing.host,
          port: patch.port ?? existing.port,
          baseUrl: patch.baseUrl ?? "",
        })
      : {
          protocol: existing.protocol,
          host: existing.host,
          port: existing.port,
          baseUrl: existing.base_url,
        };
    const nextKey =
      patch.apiKey !== undefined && String(patch.apiKey).trim()
        ? String(patch.apiKey).trim()
        : existing.api_key;
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE cluster_nodes
       SET name = ?, protocol = ?, host = ?, port = ?, base_url = ?, api_key = ?, enabled = ?, updated_at = ?
       WHERE id = ?`
    ).run(nextName, endpoint.protocol, endpoint.host, endpoint.port, endpoint.baseUrl, nextKey, nextEnabled, now, cleanId);
    return getNodeById(cleanId);
  }

  function deleteNode(id) {
    const cleanId = String(id ?? "").trim();
    const existing = db.prepare("SELECT id FROM cluster_nodes WHERE id = ?").get(cleanId);
    if (!existing) {
      throw createClusterError(404, "NOT_FOUND", "Slave node not found");
    }
    try {
      db.prepare("UPDATE users SET remote_node_id = '', remote_slot_id = '' WHERE remote_node_id = ?").run(cleanId);
      db.prepare("DELETE FROM user_slots WHERE remote_node_id = ?").run(cleanId);
    } catch {}
    db.prepare("DELETE FROM cluster_nodes WHERE id = ?").run(cleanId);
    return { ok: true, id: cleanId };
  }

  async function requestSlaveJson({ baseUrl, apiKey, targetPath = "/api/cluster/v1/info", method = "GET", body = null, timeoutMs = probeTimeoutMs }) {
    const fullUrl = new URL(targetPath, baseUrl);
    const transport = fullUrl.protocol === "https:" ? https : http;
    const payload = body !== null && body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const startedAt = Date.now();

    return await new Promise((resolve, reject) => {
      const headers = {
        [CLUSTER_KEY_HEADER]: String(apiKey || ""),
        Accept: "application/json",
      };
      if (payload) {
        headers["Content-Type"] = "application/json; charset=utf-8";
        headers["Content-Length"] = String(payload.length);
      }

      const req = transport.request(
        fullUrl,
        {
          method,
          headers,
          timeout: Math.max(1000, Number(timeoutMs) || probeTimeoutMs),
        },
        (res) => {
          const chunks = [];
          let total = 0;
          res.on("data", (chunk) => {
            total += chunk.length;
            if (total <= 2 * 1024 * 1024) chunks.push(chunk);
          });
          res.on("end", () => {
            const rawText = Buffer.concat(chunks).toString("utf8");
            let json = null;
            try {
              json = rawText ? JSON.parse(rawText) : null;
            } catch {}
            resolve({
              status: Number(res.statusCode || 0),
              ok: res.statusCode >= 200 && res.statusCode < 300,
              latencyMs: Date.now() - startedAt,
              json,
              text: rawText,
            });
          });
        }
      );
      req.on("timeout", () => {
        req.destroy(new Error(`Timed out connecting to the slave node (${timeoutMs}ms)`));
      });
      req.on("error", (err) => reject(err));
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function testSlaveConnection({ protocol = "http", host = "", port = 18848, baseUrl = "", apiKey = "" } = {}) {
    const cleanKey = String(apiKey ?? "").trim();
    if (!cleanKey) {
      throw createClusterError(400, "FORBIDDEN", "Enter the slave node connection key");
    }
    const endpoint = normalizeSlaveEndpoint({ protocol, host, port, baseUrl });
    try {
      const res = await requestSlaveJson({
        baseUrl: endpoint.baseUrl,
        apiKey: cleanKey,
        targetPath: "/api/cluster/v1/info",
      });
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          baseUrl: endpoint.baseUrl,
          latencyMs: res.latencyMs,
          error: res.json?.error || "The connection key is invalid or has been disabled by the slave node",
        };
      }
      if (!res.ok || !res.json?.ok) {
        return {
          ok: false,
          baseUrl: endpoint.baseUrl,
          latencyMs: res.latencyMs,
          error: res.json?.error || `Slave node returned an unexpected status, HTTP ${res.status}`,
        };
      }
      return {
        ok: true,
        baseUrl: endpoint.baseUrl,
        latencyMs: res.latencyMs,
        nodeType: res.json.nodeType || "slave",
        proxy: res.json.proxy || "direct",
        proxyReachable: Boolean(res.json.proxyReachable),
        slots: Array.isArray(res.json.slots) ? res.json.slots : [],
      };
    } catch (err) {
      return {
        ok: false,
        baseUrl: endpoint.baseUrl,
        latencyMs: null,
        error: err?.message || "Could not connect to the slave node. Check the IP address, port, and firewall.",
      };
    }
  }

  async function syncNode(id) {
    const node = getNodeById(id, { includeSecret: true });
    if (!node) {
      throw createClusterError(404, "NOT_FOUND", "Slave node not found");
    }
    const probe = await testSlaveConnection({ baseUrl: node.baseUrl, apiKey: node.apiKey });
    const now = new Date().toISOString();
    if (probe.ok) {
      const normalizedSlots = (Array.isArray(probe.slots) ? probe.slots : []).map((s) => ({
        slotId: String(s?.slotId || s?.id || ""),
        name: String(s?.name || s?.slotId || "Slave-Slot"),
        description: String(s?.description || ""),
        enabled: s?.enabled !== false,
        online: Boolean(s?.online),
        googleSignedIn: Boolean(s?.googleSignedIn),
        googleEmail: String(s?.googleEmail || ""),
        googleDisplayName: String(s?.googleDisplayName || ""),
        tier: String(s?.tier || ""),
        effectiveProxy: String(s?.effectiveProxy || probe.proxy || "direct"),
        busy: Boolean(s?.busy),
        queueDepth: Number(s?.queueDepth || 0),
      })).filter((s) => s.slotId);
      db.prepare(
        `UPDATE cluster_nodes
         SET status = 'online', latency_ms = ?, last_seen_at = ?, last_error = '', remote_slots_json = ?, updated_at = ?
         WHERE id = ?`
      ).run(probe.latencyMs, now, JSON.stringify(normalizedSlots), now, node.id);
    } else {
      db.prepare(
        `UPDATE cluster_nodes
         SET status = 'offline', latency_ms = ?, last_error = ?, updated_at = ?
         WHERE id = ?`
      ).run(probe.latencyMs, String(probe.error || "Slave node offline").slice(0, 300), now, node.id);
    }
    return {
      ok: probe.ok,
      node: getNodeById(node.id),
      error: probe.ok ? null : probe.error,
    };
  }

  async function syncAllEnabledNodes() {
    if (resolvedNodeType !== "master") return [];
    const nodes = listNodes().filter((n) => n.enabled);
    if (nodes.length === 0) return [];
    return await Promise.all(
      nodes.map((n) => syncNode(n.id).catch((err) => ({ ok: false, node: n, error: err?.message || "Sync failed" })))
    );
  }

  function listAllRemoteSlots() {
    const nodes = listNodes();
    const out = [];
    for (const n of nodes) {
      if (!n.enabled) continue;
      for (const s of n.remoteSlots || []) {
        out.push({
          ...s,
          nodeId: n.id,
          nodeName: n.name,
          nodeStatus: n.status,
          nodeBaseUrl: n.baseUrl,
          compositeId: `node:${n.id}:${s.slotId}`,
        });
      }
    }
    return out;
  }

  // ================= ZERO-BUFFERING STREAMING PROXY (MASTER -> SLAVE) =================

  function proxyHttpRequestToSlave(
    req,
    res,
    {
      node,
      targetPath = "",
      extraHeaders = {},
      rawBodyBuffer = null,
      onSseEvent = null,
      onClose = null,
    } = {}
  ) {
    if (!node || !node.baseUrl || !node.apiKey) {
      if (!res.headersSent) {
        res.status(503).json({
          ok: false,
          code: "UPSTREAM_BUSY",
          error: "Slave node configuration is missing or unavailable. Ask an administrator to check the multi-node cluster configuration.",
        });
      }
      return;
    }

    const pathWithQuery = targetPath || req.originalUrl || req.url || "/";
    let destUrl;
    try {
      destUrl = new URL(pathWithQuery, node.baseUrl);
    } catch {
      if (!res.headersSent) {
        res.status(502).json({ ok: false, code: "UPSTREAM_BUSY", error: "Invalid slave node target address" });
      }
      return;
    }

    const transport = destUrl.protocol === "https:" ? https : http;
    const headers = {};
    for (const h of FORWARD_REQ_HEADERS) {
      const val = req.headers?.[h];
      if (val !== undefined && val !== null && val !== "") {
        headers[h] = val;
      }
    }
    headers[CLUSTER_KEY_HEADER] = String(node.apiKey);
    for (const [k, v] of Object.entries(extraHeaders || {})) {
      if (v !== undefined && v !== null && String(v) !== "") {
        headers[k.toLowerCase()] = String(v);
      }
    }

    const method = String(req.method || "GET").toUpperCase();
    let preSerializedBody = rawBodyBuffer;
    const hasParsedBody =
      preSerializedBody === null &&
      method !== "GET" &&
      method !== "HEAD" &&
      req.readableEnded &&
      req.body !== undefined;

    if (hasParsedBody) {
      if (Buffer.isBuffer(req.body)) {
        preSerializedBody = req.body;
      } else if (typeof req.body === "string") {
        preSerializedBody = Buffer.from(req.body, "utf8");
      } else if (req.body && typeof req.body === "object") {
        preSerializedBody = Buffer.from(JSON.stringify(req.body), "utf8");
        headers["content-type"] = "application/json; charset=utf-8";
      }
    }

    if (preSerializedBody !== null) {
      headers["content-length"] = String(preSerializedBody.length);
      delete headers["transfer-encoding"];
    }

    const MAX_TAP_BYTES = 8192;
    const hasSseTap = typeof onSseEvent === "function";
    const hasCloseTap = typeof onClose === "function";
    let closeTapFired = false;
    const fireCloseTap = (meta) => {
      if (!hasCloseTap || closeTapFired) return;
      closeTapFired = true;
      try {
        onClose(meta);
      } catch {}
    };

    let settled = false;
    const upstreamReq = transport.request(
      destUrl,
      {
        method,
        headers,
      },
      (upstreamRes) => {
        if (settled || res.destroyed || res.writableEnded) {
          upstreamRes.resume();
          return;
        }
        res.statusCode = upstreamRes.statusCode || 502;
        for (const h of FORWARD_RES_HEADERS) {
          const val = upstreamRes.headers?.[h];
          if (val !== undefined && val !== null) {
            res.setHeader(h, val);
          }
        }
        const isSse = String(upstreamRes.headers?.["content-type"] || "").toLowerCase().includes("text/event-stream");
        if (isSse) {
          res.setHeader("Cache-Control", "private, no-store, no-transform");
          res.setHeader("X-Accel-Buffering", "no");
        }
        if (typeof res.flushHeaders === "function") {
          res.flushHeaders();
        }

        let sseTail = "";
        let currentSseEvent = "";
        let currentSseData = "";
        let bodyTail = "";

        const flushSseBlock = () => {
          if (!hasSseTap || (!currentSseEvent && !currentSseData)) return;
          const ev = { event: currentSseEvent || "message", data: currentSseData };
          currentSseEvent = "";
          currentSseData = "";
          try {
            onSseEvent(ev);
          } catch {}
        };

        upstreamRes.on("data", (chunk) => {
          if (!res.destroyed && !res.writableEnded) {
            const ok = res.write(chunk);
            if (!ok && typeof upstreamRes.pause === "function") {
              upstreamRes.pause();
              res.once("drain", () => {
                if (!upstreamRes.destroyed) {
                  upstreamRes.resume?.();
                }
              });
            }
          }
          if (hasSseTap && isSse) {
            sseTail += chunk.toString("utf8");
            let nlIdx = sseTail.indexOf("\n");
            while (nlIdx !== -1) {
              const line = sseTail.slice(0, nlIdx).replace(/\r$/, "");
              sseTail = sseTail.slice(nlIdx + 1);
              if (line === "") {
                flushSseBlock();
              } else if (line.startsWith("event:")) {
                currentSseEvent = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                const part = line.slice(5).trim();
                currentSseData = currentSseData ? `${currentSseData}\n${part}` : part;
              }
              nlIdx = sseTail.indexOf("\n");
            }
            if (sseTail.length > MAX_TAP_BYTES) {
              sseTail = sseTail.slice(-MAX_TAP_BYTES);
            }
          } else if (hasCloseTap && !isSse && bodyTail.length < MAX_TAP_BYTES) {
            const remaining = MAX_TAP_BYTES - bodyTail.length;
            bodyTail += chunk.toString("utf8").slice(0, remaining);
          }
        });
        upstreamRes.on("end", () => {
          settled = true;
          if (hasSseTap && isSse) {
            if (sseTail) {
              const tailLine = sseTail.replace(/\r$/, "");
              if (tailLine.startsWith("event:")) currentSseEvent = tailLine.slice(6).trim();
              else if (tailLine.startsWith("data:")) {
                const part = tailLine.slice(5).trim();
                currentSseData = currentSseData ? `${currentSseData}\n${part}` : part;
              }
              sseTail = "";
            }
            flushSseBlock();
          }
          if (!res.destroyed && !res.writableEnded) {
            res.end();
          }
          fireCloseTap({
            statusCode: upstreamRes.statusCode || 0,
            isSse,
            bodyTail,
          });
        });
        upstreamRes.on("error", () => {
          settled = true;
          if (!res.destroyed && !res.writableEnded) {
            res.end();
          }
          fireCloseTap({
            statusCode: upstreamRes.statusCode || 0,
            isSse,
            bodyTail,
            error: true,
          });
        });
      }
    );

    // Unlimited timeout so long SSE Chat/Remote-Login streams never drop
    upstreamReq.setTimeout(0);

    upstreamReq.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (!res.headersSent && !res.destroyed && !res.writableEnded) {
        res.status(502).json({
          ok: false,
          code: "UPSTREAM_BUSY",
          error: `Slave node "${node.name}" connection failed. Ask an administrator to check whether the slave node is online (${err?.code || err?.message || "NETWORK_ERROR"})`,
        });
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    });

    const onClientClose = () => {
      if (!settled && !res.writableEnded) {
        settled = true;
        try {
          upstreamReq.destroy();
        } catch {}
      }
    };
    res.once("close", onClientClose);

    if (preSerializedBody !== null) {
      upstreamReq.write(preSerializedBody);
      upstreamReq.end();
    } else if (method !== "GET" && method !== "HEAD" && !req.readableEnded) {
      req.pipe(upstreamReq);
    } else {
      upstreamReq.end();
    }
  }

  let bgSyncTimer = null;
  function startBackgroundSync() {
    if (resolvedNodeType !== "master" || bgSyncTimer) return;
    // Initial non-blocking sync 3s after boot, then every syncIntervalMs
    setTimeout(() => {
      void syncAllEnabledNodes().catch(() => {});
    }, 3000).unref?.();
    bgSyncTimer = setInterval(() => {
      void syncAllEnabledNodes().catch(() => {});
    }, Math.max(15_000, Number(syncIntervalMs) || 60_000));
    bgSyncTimer.unref?.();
  }

  function stopBackgroundSync() {
    if (bgSyncTimer) {
      clearInterval(bgSyncTimer);
      bgSyncTimer = null;
    }
  }

  return {
    nodeType: resolvedNodeType,
    isSlave: resolvedNodeType === "slave",
    isMaster: resolvedNodeType === "master",
    listKeys,
    createKey,
    updateKey,
    deleteKey,
    verifyKey,
    listNodes,
    getNodeById,
    createNode,
    updateNode,
    deleteNode,
    testSlaveConnection,
    syncNode,
    syncAllEnabledNodes,
    listAllRemoteSlots,
    requestSlaveJson,
    proxyHttpRequestToSlave,
    startBackgroundSync,
    stopBackgroundSync,
  };
}
