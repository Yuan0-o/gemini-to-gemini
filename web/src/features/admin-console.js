/**
 * Admin-only operations console (M13 Frontend-Admin).
 * - Strictly requires role === "admin"; non-admins are blocked immediately and no /api/admin/* requests are made.
 * - Four tabs: system overview, account slots, user management, proxy & relay.
 * - Live health checks and diagnostics for the local 10808 channel, one-click remote-login guidance for signed-out/expired slots, and always-masked keys with safe rotation.
 * - The old external Worker node pool and plaintext deployment-command panel are fully removed; both client and server reject plaintext key submission.
 * - Zero native alert/confirm/prompt and zero duplicate global Escape listeners (all dialogs and confirmations are hosted by the M07 overlayManager).
 */

import { UI_COPY, formatProxyLatency } from "../core/ui-copy.js";
import { appStore } from "../core/app-store.js";
import { accountTierLabel, normalizeAccountTier } from "../core/model-tier.js";
import { OVERLAY_TYPES, overlayManager } from "../core/overlay-manager.js";
import {
  ApiError,
  apiClient,
  redactDiagnosticText,
  translateError,
} from "../core/api-client.js";
import { Icons } from "../icons.js";

export const ADMIN_TABS = Object.freeze(["overview", "slots", "users", "relay"]);

const ALL_ADMIN_TABS = Object.freeze(["overview", "slots", "cluster", "users", "relay"]);

export const ADMIN_TAB_LABELS = Object.freeze({
  overview: UI_COPY.admin.overview,
  slots: UI_COPY.admin.slots,
  users: UI_COPY.admin.users,
  relay: UI_COPY.admin.proxyRelay,
});

const EXTENDED_TAB_LABELS = Object.freeze({
  ...ADMIN_TAB_LABELS,
  cluster: "Cluster",
});

export const ADMIN_EXTENDED_COPY = Object.freeze({
  createUser: "New user",
  createSlot: "New slot",
  resetLoginState: "Reset sign-in state",
  remoteLoginInProgress: "Remote login in progress; please complete account verification in the new window",
  loginVerifiedSynced: "Sign-in verified; slot status synced",
  forbiddenTitle: "No permission to access the admin console",
  forbiddenDesc: "Only admin accounts can view the system overview, slot sign-in status, and the local 10808 relay configuration.",
});

export const ADMIN_SLOT_MODAL_OVERLAY_ID = "gem-admin-slot-modal";
export const ADMIN_USER_MODAL_OVERLAY_ID = "gem-admin-user-modal";
export const ADMIN_NODE_MODAL_OVERLAY_ID = "gem-admin-cluster-node-modal";
export const ADMIN_LOGIN_BROADCAST_CHANNEL = "gemini_slot_login";
export const LOCKED_RELAY_PROVIDER = "local-10808";
export const LOCKED_RELAY_MODE = "local-10808-stream";

export const ALLOWED_RELAY_CONFIG_KEYS = Object.freeze([
  "defaultProxy",
  "default_proxy",
  "proxyMode",
  "proxy_mode",
  "proxyHost",
  "proxy_host",
  "proxyPort",
  "proxy_port",
  "proxyUsername",
  "proxy_username",
  "proxyPassword",
  "proxy_password",
  "clearProxyPassword",
  "clear_proxy_password",
  "keepExistingProxyPassword",
  "keep_existing_proxy_password",
  "siteDomain",
  "site_domain",
  "chunkSizeBytes",
  "chunk_size_bytes",
]);

export const FORBIDDEN_RELAY_CONFIG_KEYS = Object.freeze([
  "relay_secret",
  "relaySecret",
  "secret",
  "x_relay_secret",
  "xRelaySecret",
  "deployCommand",
  "deploy_command",
  "relay_nodes",
  "relayNodes",
  "relayBaseUrl",
  "relay_base_url",
]);

const DEFAULT_LOCAL_PROXY = "direct";
const DEFAULT_STORAGE_POLICY = "zero-business-data-on-disk";
const DEFAULT_CHUNK_SIZE_BYTES = 16 * 1024 * 1024;
const MIN_CHUNK_SIZE_BYTES = 1024 * 1024;
const MAX_CHUNK_SIZE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MEDIA_TOKEN_TTL_MS = 15 * 60 * 1000;

const ALLOWED_RELAY_KEY_SET = new Set(ALLOWED_RELAY_CONFIG_KEYS);
const FORBIDDEN_RELAY_KEY_SET = new Set(FORBIDDEN_RELAY_CONFIG_KEYS);
const FORBIDDEN_RELAY_KEY_RE = /(?:secret|deploy.?command|worker|nodes|base.?url|r2|token|cookie|password)/i;
const SLOT_AUTH_EXPIRED_RE = /(?:slot_auth_expired|unauthorized|session expired|login expired|sign[- ]?in (?:expired|required)|signed out|authentication (?:expired|required|failed)|expired|captcha|verify|login|失效|过期|验证|登录)/i;
const VALID_ROLES = new Set(["user", "admin"]);

export function isStrictAdminUser(user) {
  return Boolean(user && typeof user === "object" && user.role === "admin");
}

export function isSlotAuthExpired(slot) {
  if (!slot || typeof slot !== "object") return false;
  const signedIn = Boolean(slot.googleSignedIn ?? slot.signedIn);
  if (signedIn) return false;
  if (slot.authExpired === true) return true;
  const errText = String(slot.lastError ?? slot.error ?? "").trim();
  if (!errText) return false;
  return Boolean(slot.authExpired === true) || SLOT_AUTH_EXPIRED_RE.test(errText);
}

export function getSlotPrimaryLoginActionLabel(slot) {
  if (!slot || typeof slot !== "object") return UI_COPY.admin.startRemoteLogin;
  const loginInProgress = Boolean(
    slot.loginInProgress ||
      slot.loginState === "remote_browser" ||
      slot.loginState === "starting" ||
      slot.loginState === "saving",
  );
  if (loginInProgress) return UI_COPY.admin.stopRemoteLogin;
  const signedIn = Boolean(slot.googleSignedIn ?? slot.signedIn);
  if (signedIn || isSlotAuthExpired(slot)) {
    return UI_COPY.admin.reloginVerify;
  }
  return UI_COPY.admin.startRemoteLogin;
}

export function formatProxyProbeResult(result, { role = "admin" } = {}) {
  const ok = Boolean(result && (result.ok === true || result.reachable === true));
  const rawLatency = result?.latencyMs;
  const latencyMs =
    rawLatency !== null && rawLatency !== undefined && Number.isFinite(Number(rawLatency))
      ? Math.max(0, Math.round(Number(rawLatency)))
      : null;

  if (ok) {
    return {
      ok: true,
      statusLabel: UI_COPY.admin.statusHealthy,
      message: formatProxyLatency(latencyMs ?? 0),
      latencyMs,
      detail: "",
    };
  }

  const rawDetail = String(result?.error ?? result?.detail ?? "").trim();
  const safeDetail = role === "admin" && rawDetail ? redactDiagnosticText(rawDetail) : "";

  return {
    ok: false,
    statusLabel: UI_COPY.admin.statusAbnormal,
    message: UI_COPY.admin.proxy10808Abnormal,
    latencyMs,
    detail: safeDetail,
  };
}

export function sanitizeMaskedSecretDisplay(rawMasked, configured = false) {
  const text = String(rawMasked ?? "").trim();
  if (!text) {
    return configured ? "Configured (****)" : "Not configured";
  }
  const hasLongHex = /[a-f0-9]{24,}/i.test(text);
  const hasTokenPrefix = /\bcfat_[A-Za-z0-9_-]{6,}\b/i.test(text);
  const looksAlreadyMasked =
    !hasLongHex &&
    !hasTokenPrefix &&
    /\*{4,}|•{4,}/.test(text) &&
    text.length <= 28;

  if (looksAlreadyMasked) {
    return text;
  }
  if (text.length >= 10) {
    return `${text.slice(0, 4)}****${text.slice(-4)}`;
  }
  return "********";
}

function sanitizeFingerprint(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  if (/^[a-f0-9]{24,}$/i.test(text)) {
    return `sha256:${text.slice(0, 12)}`;
  }
  if (text.length > 28) {
    return `${text.slice(0, 20)}…`;
  }
  return text;
}

function normalizeChunkSizeBytes(raw) {
  const n = Number(raw);
  if (Number.isInteger(n) && n >= MIN_CHUNK_SIZE_BYTES && n <= MAX_CHUNK_SIZE_BYTES) {
    return n;
  }
  return DEFAULT_CHUNK_SIZE_BYTES;
}

function parseProxyFieldsClient(rawProxy, rawProxyCfg = null) {
  if (rawProxyCfg && typeof rawProxyCfg === "object") {
    return {
      mode: String(rawProxyCfg.mode || "http").toLowerCase(),
      host: String(rawProxyCfg.host || ""),
      port: String(rawProxyCfg.port || ""),
      username: String(rawProxyCfg.username || ""),
      hasPassword: Boolean(rawProxyCfg.hasPassword),
    };
  }
  const s = String(rawProxy || "").trim();
  if (!s || /^direct$|^none$/i.test(s)) {
    return { mode: "direct", host: "", port: "", username: "", hasPassword: false };
  }
  try {
    const u = new URL(s);
    const proto = u.protocol.replace(/:$/, "").toLowerCase();
    const mode = proto === "http" || proto === "https" || proto === "socks5h" ? proto : "http";
    let username = "";
    try {
      username = decodeURIComponent(u.username || "");
    } catch {
      username = u.username || "";
    }
    return {
      mode,
      host: String(u.hostname || "").replace(/^\[|\]$/g, ""),
      port: String(u.port || (mode === "http" ? "80" : mode === "https" ? "443" : "10808")),
      username,
      hasPassword: Boolean(u.password),
    };
  } catch {
    return { mode: "http", host: "", port: "", username: "", hasPassword: false };
  }
}

export function sanitizeRelayConfigForDisplay(rawConfig = {}) {
  const cfg =
    rawConfig && typeof rawConfig === "object"
      ? rawConfig.config && typeof rawConfig.config === "object"
        ? rawConfig.config
        : rawConfig
      : {};

  const defaultProxy =
    String(cfg.defaultProxy ?? cfg.default_proxy ?? DEFAULT_LOCAL_PROXY).trim() ||
    DEFAULT_LOCAL_PROXY;
  const proxyConfig = parseProxyFieldsClient(defaultProxy, cfg.proxyConfig ?? cfg.proxy_config ?? null);
  const siteDomain = String(cfg.siteDomain ?? cfg.site_domain ?? "").trim();
  const chunkSizeBytes = normalizeChunkSizeBytes(cfg.chunkSizeBytes ?? cfg.chunk_size_bytes);
  const rawTtl = Number(cfg.mediaTokenTtlMs ?? cfg.media_token_ttl_ms);
  const mediaTokenTtlMs =
    Number.isFinite(rawTtl) && rawTtl > 0 ? Math.round(rawTtl) : DEFAULT_MEDIA_TOKEN_TTL_MS;
  const storagePolicy =
    String(cfg.storagePolicy ?? cfg.storage_policy ?? DEFAULT_STORAGE_POLICY).trim() ||
    DEFAULT_STORAGE_POLICY;
  const rawMasked = cfg.relaySecretMasked ?? cfg.relay_secret_masked ?? "";
  const rawFingerprint = cfg.relaySecretFingerprint ?? cfg.relay_secret_fingerprint ?? "";
  const configured = Boolean(
    cfg.relaySecretConfigured ??
      cfg.relay_secret_configured ??
      (Boolean(String(rawMasked).trim()) || Boolean(String(rawFingerprint).trim())),
  );

  return Object.freeze({
    relayMode: LOCKED_RELAY_MODE,
    relayProvider: LOCKED_RELAY_PROVIDER,
    defaultProxy,
    proxyConfig: Object.freeze(proxyConfig),
    siteDomain,
    chunkSizeBytes,
    mediaTokenTtlMs,
    storagePolicy,
    externalWorkerRequired: false,
    relaySecretConfigured: configured,
    relaySecretMasked: sanitizeMaskedSecretDisplay(rawMasked, configured),
    relaySecretFingerprint: sanitizeFingerprint(rawFingerprint),
    relaySecretRotatedAt: String(
      cfg.relaySecretRotatedAt ?? cfg.relay_secret_rotated_at ?? "",
    ).trim(),
    securityNotice: UI_COPY.admin.secretMaskedNotice,
  });
}

function validateProxyUrlClient(raw, { allowEmpty = false } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) {
    if (allowEmpty) return { valid: true, value: "" };
    return { valid: false, reason: "Proxy address must not be empty" };
  }
  if (/^(direct|none)$/i.test(text)) {
    return { valid: true, value: "direct" };
  }
  if (/[\r\n\s\x00-\x1f\x7f]/.test(text)) {
    return { valid: false, reason: "Proxy address contains invalid whitespace or control characters" };
  }
  if (!/^(socks5h|https?):\/\//i.test(text)) {
    return { valid: false, reason: "Only http://, https://, socks5h://, or direct proxy schemes are supported" };
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { valid: false, reason: "Invalid proxy address format" };
  }
  if (!["socks5h:", "http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    return { valid: false, reason: "Only http://, https://, socks5h://, or direct proxy schemes are supported" };
  }
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { valid: false, reason: "Invalid proxy port range (1-65535)" };
    }
  }
  return { valid: true, value: text };
}

export function validateRelayConfigPatch(patch = {}) {
  const reject = (adminDetail, userMessage = UI_COPY.admin.secretMaskedNotice) => ({
    valid: false,
    sanitizedPatch: {},
    error: new ApiError(userMessage, {
      status: 403,
      code: "FORBIDDEN",
      userMessage,
      adminDetail,
      retriable: false,
    }),
  });

  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return reject("Relay configuration update must be an object", "Invalid configuration format");
  }

  for (const key of Object.keys(patch)) {
    if (FORBIDDEN_RELAY_KEY_SET.has(key)) {
      return reject(`Security policy forbids submitting sensitive or deprecated fields via the configuration API: ${key}`);
    }
    if (key === "relayProvider" || key === "relay_provider") {
      const val = String(patch[key] ?? "").trim();
      if (val && val !== LOCKED_RELAY_PROVIDER) {
        return reject(
          `Security policy locks the relay provider to ${LOCKED_RELAY_PROVIDER}; refusing to switch to ${val}`,
          "Security policy locks relaying to the local 10808 pure-streaming mode; switching to an external relay node is forbidden",
        );
      }
      continue;
    }
    if (key === "relayMode" || key === "relay_mode") {
      const val = String(patch[key] ?? "").trim();
      if (val && val !== LOCKED_RELAY_MODE) {
        return reject(
          `Security policy locks the relay mode to ${LOCKED_RELAY_MODE}; refusing to switch to ${val}`,
          "Security policy locks relaying to the local 10808 pure-streaming mode",
        );
      }
      continue;
    }
    if (ALLOWED_RELAY_KEY_SET.has(key)) {
      continue;
    }
    if (FORBIDDEN_RELAY_KEY_RE.test(key)) {
      return reject(`Security policy forbids submitting sensitive or deprecated fields via the configuration API: ${key}`);
    }
    return reject(`Modifying non-allowlisted configuration fields is not allowed: ${key}`, "Contains unsupported configuration fields");
  }

  const sanitizedPatch = {};

  const hasStructuredProxy =
    patch.proxyMode !== undefined ||
    patch.proxy_mode !== undefined ||
    patch.proxyHost !== undefined ||
    patch.proxy_host !== undefined ||
    patch.proxyPort !== undefined ||
    patch.proxy_port !== undefined;

  if (hasStructuredProxy) {
    const mode = String(patch.proxyMode ?? patch.proxy_mode ?? "http").trim().toLowerCase();
    if (!["http", "https", "socks5h", "direct"].includes(mode)) {
      return reject("Unsupported proxy scheme", "Only HTTP, HTTPS, SOCKS5h, or direct mode is supported");
    }
    sanitizedPatch.proxyMode = mode;
    if (mode !== "direct") {
      const host = String(patch.proxyHost ?? patch.proxy_host ?? "").trim();
      const portStr = String(patch.proxyPort ?? patch.proxy_port ?? "").trim();
      const portNum = Number(portStr);
      if (!host || /[\r\n\s/\\@#?\x00-\x1f\x7f]/.test(host)) {
        return reject("Invalid proxy IP / host", "Please enter a valid proxy IP or host address");
      }
      if (!portStr || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return reject("Invalid proxy port", "Please enter a valid proxy port (1-65535)");
      }
      const username = String(patch.proxyUsername ?? patch.proxy_username ?? "").trim();
      const password = String(patch.proxyPassword ?? patch.proxy_password ?? "");
      const clearProxyPassword = Boolean(patch.clearProxyPassword ?? patch.clear_proxy_password ?? false);
      if (!username && password && !clearProxyPassword) {
        return reject("A username is required when a proxy password is set", "Please also enter a proxy username when setting a proxy password");
      }
      sanitizedPatch.proxyHost = host;
      sanitizedPatch.proxyPort = String(portNum);
      sanitizedPatch.proxyUsername = username;
      if (password) sanitizedPatch.proxyPassword = password;
      if (clearProxyPassword) sanitizedPatch.clearProxyPassword = true;
      if (patch.keepExistingProxyPassword !== undefined || patch.keep_existing_proxy_password !== undefined) {
        sanitizedPatch.keepExistingProxyPassword = Boolean(
          patch.keepExistingProxyPassword ?? patch.keep_existing_proxy_password,
        );
      }
    }
  } else {
    const hasProxy = patch.defaultProxy !== undefined || patch.default_proxy !== undefined;
    if (hasProxy) {
      const rawProxy = patch.defaultProxy !== undefined ? patch.defaultProxy : patch.default_proxy;
      const checked = validateProxyUrlClient(rawProxy, { allowEmpty: false });
      if (!checked.valid) {
        return reject(checked.reason, checked.reason);
      }
      sanitizedPatch.defaultProxy = checked.value;
    }
  }

  const hasDomain = patch.siteDomain !== undefined || patch.site_domain !== undefined;
  if (hasDomain) {
    const rawDomain = patch.siteDomain !== undefined ? patch.siteDomain : patch.site_domain;
    const domain = String(rawDomain ?? "").trim();
    if (domain.length > 255 || /[\r\n\s\x00-\x1f\x7f]/.test(domain)) {
      return reject("Site domain contains invalid characters or exceeds 255 characters", "Invalid site domain format");
    }
    sanitizedPatch.siteDomain = domain;
  }

  const hasChunk = patch.chunkSizeBytes !== undefined || patch.chunk_size_bytes !== undefined;
  if (hasChunk) {
    const rawChunk =
      patch.chunkSizeBytes !== undefined ? patch.chunkSizeBytes : patch.chunk_size_bytes;
    const num = Number(rawChunk);
    if (!Number.isInteger(num) || num < MIN_CHUNK_SIZE_BYTES || num > MAX_CHUNK_SIZE_BYTES) {
      return reject(
        `Chunk size must be an integer between ${MIN_CHUNK_SIZE_BYTES} and ${MAX_CHUNK_SIZE_BYTES}`,
        "Chunk size must be between 1 MiB and 64 MiB",
      );
    }
    sanitizedPatch.chunkSizeBytes = num;
  }

  return {
    valid: true,
    sanitizedPatch,
    error: null,
  };
}

export function buildSlotBoundUsersMap(users = []) {
  const map = new Map();
  if (!Array.isArray(users)) return map;
  for (const item of users) {
    if (!item || typeof item !== "object") continue;
    const sid = String(item.slotId ?? item.slot_id ?? "").trim();
    if (!sid) continue;
    const list = map.get(sid) || [];
    list.push({
      id: String(item.id ?? ""),
      username: String(item.username ?? ""),
      role: item.role === "admin" ? "admin" : "user",
      enabled: Boolean(item.enabled),
    });
    map.set(sid, list);
  }
  return map;
}

export const TASK_POLICY_OPTIONS = Object.freeze([
  Object.freeze({ id: "auto", label: "Auto (any bound user)" }),
  Object.freeze({ id: "enabled", label: "Enabled (any bound user)" }),
  Object.freeze({ id: "dedicated_only", label: "Dedicated slots only (admins on shared)" }),
  Object.freeze({ id: "admin_only", label: "Admins only" }),
  Object.freeze({ id: "disabled", label: "Disabled (nobody)" }),
]);
export function normalizeTaskPolicyClient(raw, fallback = "auto") {
  const v = String(raw ?? "").trim().toLowerCase();
  return TASK_POLICY_OPTIONS.some((o) => o.id === v) ? v : fallback;
}

function normalizeSlotItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id ?? raw.slotId ?? "").trim();
  if (!id) return null;
  const googleSignedIn = Boolean(raw.googleSignedIn ?? raw.signedIn);
  const loginState = String(raw.loginState ?? "idle");
  const loginInProgress = Boolean(
    raw.loginInProgress ||
      loginState === "remote_browser" ||
      loginState === "starting" ||
      loginState === "saving",
  );
  return {
    id,
    slotId: id,
    name: String(raw.name ?? id),
    description: String(raw.description ?? ""),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    proxyOverride: String(raw.proxyOverride ?? raw.proxy_override ?? ""),
    effectiveProxy: String(raw.effectiveProxy ?? DEFAULT_LOCAL_PROXY),
    boundUsersCount: Math.max(0, Number(raw.boundUsersCount) || 0),
    online: Boolean(raw.online ?? raw.ready ?? googleSignedIn),
    googleSignedIn,
    signedIn: googleSignedIn,
    googleAccount: String(raw.googleAccount ?? ""),
    loginLocked: Boolean(raw.loginLocked),
    loginInProgress,
    loginState,
    loginSessionId: raw.loginSessionId ? String(raw.loginSessionId) : null,
    queueDepth: Math.max(0, Number(raw.queueDepth) || 0),
    busy: Boolean(raw.busy),
    taskModePolicy: normalizeTaskPolicyClient(raw.taskModePolicy ?? raw.task_mode_policy, "auto"),
    taskTakeoverPolicy: normalizeTaskPolicyClient(raw.taskTakeoverPolicy ?? raw.task_takeover_policy, "dedicated_only"),
    taskModeAvailable: Boolean(raw.taskModeAvailable),
    tier: normalizeAccountTier(raw.tier ?? raw.accountTier ?? ""),
    accountTier: normalizeAccountTier(raw.accountTier ?? raw.tier ?? ""),
    lastError: raw.lastError ? redactDiagnosticText(String(raw.lastError)) : "",
  };
}

function normalizeUserItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id ?? "").trim();
  if (!id) return null;
  const slotId = raw.slotId ?? raw.slot_id ?? null;
  const slotName = raw.slotName ?? raw.slot_name ?? null;
  const remoteNodeId = String(raw.remoteNodeId ?? raw.remote_node_id ?? "").trim();
  const remoteSlotId = String(raw.remoteSlotId ?? raw.remote_slot_id ?? "").trim();
  const isRemoteSlot = Boolean(raw.isRemoteSlot || (remoteNodeId && remoteSlotId));
  const nodeName = raw.nodeName ?? raw.node_name ?? null;
  const effectiveSlotTarget =
    raw.effectiveSlotTarget ||
    (isRemoteSlot ? `node:${remoteNodeId}:${remoteSlotId}` : slotId ? String(slotId) : null);
  const rawAllowed = Array.isArray(raw.allowedSlots) ? raw.allowedSlots : null;
  const allowedSlots = rawAllowed
    ? rawAllowed
        .filter((a) => a && typeof a === "object" && String(a.target || "").trim())
        .map((a) => ({
          target: String(a.target).trim(),
          name: String(a.name || a.target).trim(),
          isRemote: Boolean(a.isRemote),
          nodeName: a.nodeName ? String(a.nodeName) : null,
          isDefault: Boolean(a.isDefault),
        }))
    : effectiveSlotTarget
      ? [
          {
            target: effectiveSlotTarget,
            name: String(slotName || (isRemoteSlot ? remoteSlotId : slotId) || effectiveSlotTarget),
            isRemote: isRemoteSlot,
            nodeName: nodeName ? String(nodeName) : null,
            isDefault: true,
          },
        ]
      : [];
  const defaultSlotTarget =
    String(raw.defaultSlotTarget || "").trim() ||
    allowedSlots.find((a) => a.isDefault)?.target ||
    effectiveSlotTarget ||
    null;
  return {
    id,
    username: String(raw.username ?? ""),
    role: raw.role === "admin" ? "admin" : "user",
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    slotId: slotId ? String(slotId) : null,
    slotName: slotName ? String(slotName) : null,
    remoteNodeId,
    remoteSlotId,
    nodeName: nodeName ? String(nodeName) : null,
    isRemoteSlot,
    effectiveSlotTarget,
    defaultSlotTarget,
    allowedSlots,
    createdAt: String(raw.createdAt ?? raw.created_at ?? ""),
    updatedAt: String(raw.updatedAt ?? raw.updated_at ?? ""),
  };
}

function buildRemoteLoginHashForSlot(slotId, slotName = "", nodeId = "") {
  const base = `#remote-login/${encodeURIComponent(String(slotId ?? "").trim())}`;
  const cleanName = String(slotName ?? "").trim();
  const cleanNode = String(nodeId ?? "").trim();
  const parts = [];
  if (cleanName) parts.push(`name=${encodeURIComponent(cleanName)}`);
  if (cleanNode) parts.push(`nodeId=${encodeURIComponent(cleanNode)}`);
  return parts.length > 0 ? `${base}?${parts.join("&")}` : base;
}

function formatDateTimeShort(iso) {
  const s = String(iso ?? "").trim();
  if (!s) return "—";
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toISOString().replace("T", " ").slice(0, 19);
}

function formatChunkSizeLabel(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "16 MiB";
  const mib = n / (1024 * 1024);
  return Number.isInteger(mib) ? `${mib} MiB` : `${mib.toFixed(1)} MiB`;
}

export function createAdminConsole({
  container = null,
  store = appStore,
  overlays = overlayManager,
  api = apiClient,
  doc = globalThis.document ?? null,
  win = globalThis.window ?? null,
  initialTab = "overview",
  nodeType = "master",
  broadcastChannelFactory = null,
  openWindowImpl = null,
  onOpenRemoteLogin = null,
  onUnauthorized = null,
  onBack = null,
  onLogout = null,
  onStateChange = null,
  onSlotStatusRefresh = null,
} = {}) {
  let mountContainer = container;
  let mounted = false;
  let destroyed = false;
  let authorized = false;

  let currentNodeType = String(nodeType || "master").trim().toLowerCase() === "slave" ? "slave" : "master";
  let activeTab = ALL_ADMIN_TABS.includes(initialTab) ? initialTab : "overview";
  let overview = null;
  let slots = [];
  let users = [];
  let relay = null;
  let clusterKeys = [];
  let clusterNodes = [];
  let remoteSlots = [];
  let newlyCreatedPlainKey = null;
  let proxyProbe = null;
  let proxyProbeInFlight = false;
  let relaySaving = false;
  let relayRotating = false;

  const loadingTabs = { overview: false, slots: false, cluster: false, users: false, relay: false };
  const tabErrors = { overview: null, slots: null, cluster: null, users: null, relay: null };
  const loadEpochs = { overview: 0, slots: 0, cluster: 0, users: 0, relay: 0 };

  const busySlotIds = new Set();
  const busyUserIds = new Set();
  const busyClusterIds = new Set();

  let activeSlotModalEl = null;
  let editingSlot = null;
  let slotModalError = "";
  let slotFormSubmitting = false;

  let activeUserModalEl = null;
  let editingUser = null;
  let userModalError = "";
  let userFormSubmitting = false;

  let activeNodeModalEl = null;
  let editingNode = null;
  let nodeModalError = "";
  let nodeFormSubmitting = false;
  let nodeFormTesting = false;
  let nodeTestResult = null;

  let relayFormDraft = null;
  let relayFormError = "";

  let unsubscribeStore = null;
  let broadcastChannel = null;
  let messageListenerAttached = false;
  const LOGIN_COMPLETE_DEDUPE_MS = 2000;
  const recentLoginCompleteAt = new Map();
  const inFlightLoginComplete = new Map();

  function getCurrentUser() {
    return store?.getState?.()?.user ?? null;
  }

  function isCurrentUserAdmin() {
    return isStrictAdminUser(getCurrentUser());
  }

  function getCurrentUserId() {
    return String(getCurrentUser()?.id ?? "");
  }

  function notifyStateChange() {
    if (typeof onStateChange !== "function") return;
    try {
      onStateChange(getState());
    } catch {
      // Status-callback errors must not affect the console
    }
  }

  function clearAllInMemoryAdminData() {
    overview = null;
    slots = [];
    users = [];
    relay = null;
    clusterKeys = [];
    clusterNodes = [];
    remoteSlots = [];
    newlyCreatedPlainKey = null;
    proxyProbe = null;
    relayFormDraft = null;
    relayFormError = "";
    tabErrors.overview = null;
    tabErrors.slots = null;
    tabErrors.cluster = null;
    tabErrors.users = null;
    tabErrors.relay = null;
    loadingTabs.overview = false;
    loadingTabs.slots = false;
    loadingTabs.cluster = false;
    loadingTabs.users = false;
    loadingTabs.relay = false;
    loadEpochs.overview += 1;
    loadEpochs.slots += 1;
    loadEpochs.cluster += 1;
    loadEpochs.users += 1;
    loadEpochs.relay += 1;
  }

  function clearNode(el) {
    if (!el) return;
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function createEl(tag, { className = "", text = "", attrs = null } = {}) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null && text !== "") {
      el.textContent = String(text);
    }
    if (attrs && typeof attrs === "object") {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    return el;
  }

  function createIconSpan(iconKey, className = "gem-admin-icon") {
    const span = createEl("span", {
      className,
      attrs: { "aria-hidden": "true" },
    });
    const svg = Icons[iconKey] || "";
    if (svg) {
      span.innerHTML = svg;
    }
    return span;
  }

  function appendModalToHost(backdropEl) {
    if (!doc || !backdropEl) return;
    const host = doc.body || mountContainer;
    if (host && typeof host.appendChild === "function") {
      host.appendChild(backdropEl);
    }
  }

  function removeElementSafe(el) {
    if (!el) return;
    if (typeof el.remove === "function") {
      el.remove();
    } else if (el.parentNode && typeof el.parentNode.removeChild === "function") {
      el.parentNode.removeChild(el);
    }
  }

  function handleBackClick() {
    if (typeof onBack === "function") {
      onBack();
    } else if (typeof store?.setView === "function") {
      store.setView("chat");
    }
  }

  function revokeAccess(reason = "forbidden") {
    authorized = false;
    closeSlotModal();
    closeUserModal();
    closeNodeModal();
    clearAllInMemoryAdminData();
    render();
    notifyStateChange();
    if (typeof onUnauthorized === "function") {
      try {
        onUnauthorized({
          role: store?.getState?.()?.role ?? "guest",
          reason,
        });
      } catch {
        // Callback errors are not rethrown
      }
    }
  }

  function assertAdminOrRevoke(reason = "forbidden") {
    if (isCurrentUserAdmin()) {
      authorized = true;
      return true;
    }
    revokeAccess(reason);
    return false;
  }

  function formatErrorState(err, context = "") {
    const translated = translateError(err, { role: "admin", context });
    return {
      code: translated.code,
      message: translated.message,
      detail: translated.detail,
    };
  }

  async function loadOverview() {
    if (destroyed || !assertAdminOrRevoke()) return null;
    const epoch = (loadEpochs.overview += 1);
    loadingTabs.overview = true;
    tabErrors.overview = null;
    render();
    notifyStateChange();

    try {
      const res = await api.getAdminOverview();
      if (destroyed || epoch !== loadEpochs.overview || !isCurrentUserAdmin()) return null;
      const sanitizedRelay = res?.relay ? sanitizeRelayConfigForDisplay(res.relay) : relay;
      const normalizedSlots = Array.isArray(res?.slots)
        ? res.slots.map(normalizeSlotItem).filter(Boolean)
        : slots;

      if (res?.nodeType) {
        currentNodeType = String(res.nodeType).toLowerCase() === "slave" ? "slave" : "master";
      }
      if (Array.isArray(res?.cluster?.nodes)) {
        clusterNodes = res.cluster.nodes;
      }

      overview = {
        service: String(res?.service ?? "gemini-native-relay-platform"),
        nodeType: currentNodeType,
        cluster: res?.cluster && typeof res.cluster === "object" ? res.cluster : null,
        storagePolicy: String(res?.storagePolicy ?? DEFAULT_STORAGE_POLICY),
        relayMode: LOCKED_RELAY_MODE,
        proxy: res?.proxy ? formatProxyProbeResult(res.proxy, { role: "admin" }) : null,
        proxyUrl: String(res?.proxy?.url ?? sanitizedRelay?.defaultProxy ?? DEFAULT_LOCAL_PROXY),
        activeUploads: Math.max(0, Number(res?.activeUploads) || 0),
        queueDepth: Math.max(0, Number(res?.queueDepth ?? res?.totalQueued) || 0),
        usersCount: Math.max(0, Number(res?.usersCount) || 0),
        enabledUsersCount: Math.max(0, Number(res?.enabledUsersCount) || 0),
        slotsCount: Number.isFinite(Number(res?.slotsCount))
          ? Math.max(0, Number(res.slotsCount))
          : normalizedSlots.length,
        enabledSlotsCount: Number.isFinite(Number(res?.enabledSlotsCount))
          ? Math.max(0, Number(res.enabledSlotsCount))
          : normalizedSlots.filter((s) => s.enabled).length,
        signedInSlotsCount: Number.isFinite(Number(res?.signedInSlotsCount))
          ? Math.max(0, Number(res.signedInSlotsCount))
          : normalizedSlots.filter((s) => s.googleSignedIn).length,
        activeLoginsCount: Number.isFinite(Number(res?.activeLoginsCount))
          ? Math.max(0, Number(res.activeLoginsCount))
          : normalizedSlots.filter((s) => s.loginInProgress).length,
        checkedAt: String(res?.checkedAt ?? new Date().toISOString()),
      };

      if (Array.isArray(res?.slots)) {
        slots = normalizedSlots;
      }
      if (sanitizedRelay) {
        relay = sanitizedRelay;
        if (!relayFormDraft) {
          relayFormDraft = buildRelayDraftFromConfig(sanitizedRelay);
        }
      }
      if (overview.proxy && !proxyProbe) {
        proxyProbe = {
          ...overview.proxy,
          proxyUrl: overview.proxyUrl,
          checkedAt: overview.checkedAt,
        };
      }
      if (typeof store?.setRelayMeta === "function") {
        store.setRelayMeta({
          relayMode: LOCKED_RELAY_MODE,
          proxy: overview.proxyUrl,
          proxyReachable: overview.proxy ? overview.proxy.ok : null,
        });
      }
      tabErrors.overview = null;
      return overview;
    } catch (err) {
      if (destroyed || epoch !== loadEpochs.overview) return null;
      tabErrors.overview = formatErrorState(err, "overview");
      return null;
    } finally {
      if (epoch === loadEpochs.overview) {
        loadingTabs.overview = false;
        render();
        notifyStateChange();
      }
    }
  }

  async function loadSlots() {
    if (destroyed || !assertAdminOrRevoke()) return null;
    const epoch = (loadEpochs.slots += 1);
    loadingTabs.slots = true;
    tabErrors.slots = null;
    render();
    notifyStateChange();

    try {
      const res = await api.listAdminSlots();
      if (destroyed || epoch !== loadEpochs.slots || !isCurrentUserAdmin()) return null;
      const list = Array.isArray(res?.slots) ? res.slots : Array.isArray(res) ? res : [];
      slots = list.map(normalizeSlotItem).filter(Boolean);
      tabErrors.slots = null;
      return slots;
    } catch (err) {
      if (destroyed || epoch !== loadEpochs.slots) return null;
      tabErrors.slots = formatErrorState(err, "slots");
      return null;
    } finally {
      if (epoch === loadEpochs.slots) {
        loadingTabs.slots = false;
        render();
        notifyStateChange();
      }
    }
  }

  async function loadUsers() {
    if (destroyed || !assertAdminOrRevoke()) return null;
    const epoch = (loadEpochs.users += 1);
    loadingTabs.users = true;
    tabErrors.users = null;
    render();
    notifyStateChange();

    try {
      const res = await api.listAdminUsers();
      if (destroyed || epoch !== loadEpochs.users || !isCurrentUserAdmin()) return null;
      const list = Array.isArray(res?.users) ? res.users : Array.isArray(res) ? res : [];
      users = list.map(normalizeUserItem).filter(Boolean);
      tabErrors.users = null;
      return users;
    } catch (err) {
      if (destroyed || epoch !== loadEpochs.users) return null;
      tabErrors.users = formatErrorState(err, "users");
      return null;
    } finally {
      if (epoch === loadEpochs.users) {
        loadingTabs.users = false;
        render();
        notifyStateChange();
      }
    }
  }

  function buildRelayDraftFromConfig(cfg) {
    const pc = cfg?.proxyConfig || parseProxyFieldsClient(cfg?.defaultProxy || DEFAULT_LOCAL_PROXY);
    return {
      defaultProxy: cfg?.defaultProxy || DEFAULT_LOCAL_PROXY,
      proxyMode: pc.mode || "http",
      proxyHost: pc.host || "",
      proxyPort: pc.port || "",
      proxyUsername: pc.username || "",
      proxyPassword: "",
      hasPassword: Boolean(pc.hasPassword),
      clearProxyPassword: false,
      siteDomain: cfg?.siteDomain || "",
      chunkSizeBytes: String(cfg?.chunkSizeBytes || DEFAULT_CHUNK_SIZE_BYTES),
    };
  }

  async function loadRelayConfig() {
    if (destroyed || !assertAdminOrRevoke()) return null;
    const epoch = (loadEpochs.relay += 1);
    loadingTabs.relay = true;
    tabErrors.relay = null;
    render();
    notifyStateChange();

    try {
      const res = await api.getAdminRelayConfig();
      if (destroyed || epoch !== loadEpochs.relay || !isCurrentUserAdmin()) return null;
      relay = sanitizeRelayConfigForDisplay(res?.config ?? res ?? {});
      relayFormDraft = buildRelayDraftFromConfig(relay);
      relayFormError = "";
      tabErrors.relay = null;
      return relay;
    } catch (err) {
      if (destroyed || epoch !== loadEpochs.relay) return null;
      tabErrors.relay = formatErrorState(err, "relay");
      return null;
    } finally {
      if (epoch === loadEpochs.relay) {
        loadingTabs.relay = false;
        render();
        notifyStateChange();
      }
    }
  }

  async function loadCluster() {
    if (destroyed || !assertAdminOrRevoke()) return null;
    const epoch = (loadEpochs.cluster += 1);
    loadingTabs.cluster = true;
    tabErrors.cluster = null;
    render();
    notifyStateChange();

    try {
      if (currentNodeType === "slave") {
        if (typeof api.listClusterKeys !== "function") return [];
        const res = await api.listClusterKeys();
        if (destroyed || epoch !== loadEpochs.cluster || !isCurrentUserAdmin()) return null;
        if (res?.nodeType) {
          currentNodeType = String(res.nodeType).toLowerCase() === "slave" ? "slave" : "master";
        }
        clusterKeys = Array.isArray(res?.keys) ? res.keys : [];
        tabErrors.cluster = null;
        return clusterKeys;
      }
      if (typeof api.listClusterNodes !== "function") return [];
      const res = await api.listClusterNodes();
      if (destroyed || epoch !== loadEpochs.cluster || !isCurrentUserAdmin()) return null;
      if (res?.nodeType) {
        currentNodeType = String(res.nodeType).toLowerCase() === "slave" ? "slave" : "master";
      }
      clusterNodes = Array.isArray(res?.nodes) ? res.nodes : [];
      remoteSlots = Array.isArray(res?.remoteSlots) ? res.remoteSlots : [];
      tabErrors.cluster = null;
      return clusterNodes;
    } catch (err) {
      if (destroyed || epoch !== loadEpochs.cluster) return null;
      tabErrors.cluster = formatErrorState(err, "cluster");
      return null;
    } finally {
      if (epoch === loadEpochs.cluster) {
        loadingTabs.cluster = false;
        render();
        notifyStateChange();
      }
    }
  }

  async function refreshActiveTab() {
    if (destroyed || !assertAdminOrRevoke()) return false;
    if (activeTab === "overview") {
      const [ov] = await Promise.all([loadOverview(), users.length === 0 ? loadUsers() : null]);
      return Boolean(ov);
    }
    if (activeTab === "slots") {
      const [slotList] = await Promise.all([loadSlots(), loadUsers()]);
      return Boolean(slotList);
    }
    if (activeTab === "cluster") {
      const data = await loadCluster();
      return Boolean(data);
    }
    if (activeTab === "users") {
      const [userList] = await Promise.all([
        loadUsers(),
        slots.length === 0 ? loadSlots() : null,
        currentNodeType === "master" && typeof api.listClusterNodes === "function" ? loadCluster() : null,
      ]);
      return Boolean(userList);
    }
    if (activeTab === "relay") {
      const cfg = await loadRelayConfig();
      return Boolean(cfg);
    }
    return false;
  }

  async function refreshAll() {
    if (destroyed || !assertAdminOrRevoke()) return false;
    const results = await Promise.all([
      loadOverview(),
      loadSlots(),
      loadCluster(),
      loadUsers(),
      loadRelayConfig(),
    ]);
    return results.some(Boolean);
  }

  async function setTab(tab) {
    if (destroyed || !assertAdminOrRevoke()) return false;
    const nextTab = ALL_ADMIN_TABS.includes(tab) ? tab : "overview";
    activeTab = nextTab;
    render();
    notifyStateChange();
    await refreshActiveTab();
    return true;
  }

  async function testProxy10808(proxyInput) {
    if (destroyed || !assertAdminOrRevoke()) {
      return formatProxyProbeResult({ ok: false, error: "Admin permission required" }, { role: "user" });
    }
    if (proxyProbeInFlight) {
      return (
        proxyProbe ||
        formatProxyProbeResult({ ok: false, error: "Proxy health check in progress" }, { role: "admin" })
      );
    }

    let requestPayload;
    let displayTarget = "";
    if (proxyInput && typeof proxyInput === "object" && !Array.isArray(proxyInput)) {
      const checkStructured = validateRelayConfigPatch({
        proxyMode: proxyInput.proxyMode,
        proxyHost: proxyInput.proxyHost,
        proxyPort: proxyInput.proxyPort,
        proxyUsername: proxyInput.proxyUsername,
        ...(proxyInput.proxyPassword ? { proxyPassword: proxyInput.proxyPassword } : {}),
        ...(proxyInput.clearProxyPassword ? { clearProxyPassword: true } : {}),
        keepExistingProxyPassword: !proxyInput.clearProxyPassword && !proxyInput.proxyPassword,
      });
      if (!checkStructured.valid) {
        const invalidRes = formatProxyProbeResult(
          { ok: false, error: checkStructured.error?.userMessage || "Invalid proxy configuration" },
          { role: "admin" },
        );
        proxyProbe = { ...invalidRes, proxyUrl: "", checkedAt: new Date().toISOString() };
        render();
        notifyStateChange();
        return invalidRes;
      }
      requestPayload = checkStructured.sanitizedPatch;
      displayTarget =
        requestPayload.proxyMode === "direct"
          ? "direct"
          : `${requestPayload.proxyMode}://${requestPayload.proxyHost}:${requestPayload.proxyPort}`;
    } else {
      const targetUrl = String(
        proxyInput ?? relayFormDraft?.defaultProxy ?? relay?.defaultProxy ?? DEFAULT_LOCAL_PROXY,
      ).trim();
      const checked = validateProxyUrlClient(targetUrl, { allowEmpty: false });
      if (!checked.valid) {
        const invalidRes = formatProxyProbeResult(
          { ok: false, error: checked.reason },
          { role: "admin" },
        );
        proxyProbe = { ...invalidRes, proxyUrl: targetUrl, checkedAt: new Date().toISOString() };
        render();
        notifyStateChange();
        return invalidRes;
      }
      requestPayload = { proxyUrl: checked.value };
      displayTarget = checked.value;
    }

    proxyProbeInFlight = true;
    render();
    notifyStateChange();

    try {
      const res = await api.testAdminProxy(requestPayload);
      if (destroyed || !isCurrentUserAdmin()) {
        return formatProxyProbeResult({ ok: false }, { role: "admin" });
      }
      const formatted = formatProxyProbeResult(res, { role: "admin" });
      proxyProbe = {
        ...formatted,
        proxyUrl: String(res?.proxyUrl ?? displayTarget),
        checkedAt: new Date().toISOString(),
      };
      if (overview) {
        overview = { ...overview, proxy: formatted, proxyUrl: proxyProbe.proxyUrl };
      }
      if (typeof store?.setRelayMeta === "function") {
        store.setRelayMeta({
          relayMode: LOCKED_RELAY_MODE,
          proxy: proxyProbe.proxyUrl,
          proxyReachable: formatted.ok,
        });
      }
      overlays?.toast?.(formatted.message, {
        type: formatted.ok ? "info" : "error",
        durationMs: 3200,
      });
      return formatted;
    } catch (err) {
      const formatted = formatProxyProbeResult(
        { ok: false, error: err?.adminDetail || err?.message || "" },
        { role: "admin" },
      );
      proxyProbe = {
        ...formatted,
        proxyUrl: displayTarget,
        checkedAt: new Date().toISOString(),
      };
      if (overview) {
        overview = { ...overview, proxy: formatted, proxyUrl: displayTarget };
      }
      overlays?.toast?.(formatted.message, { type: "error", durationMs: 3500 });
      return formatted;
    } finally {
      proxyProbeInFlight = false;
      render();
      notifyStateChange();
    }
  }

  function closeSlotModal() {
    if (activeSlotModalEl) {
      removeElementSafe(activeSlotModalEl);
      activeSlotModalEl = null;
    }
    editingSlot = null;
    slotModalError = "";
    slotFormSubmitting = false;
    if (overlays?.has?.(ADMIN_SLOT_MODAL_OVERLAY_ID)) {
      overlays.unregister(ADMIN_SLOT_MODAL_OVERLAY_ID);
    }
    notifyStateChange();
  }

  function openSlotModal(slotOrNull = null) {
    if (destroyed || !assertAdminOrRevoke()) return;
    closeSlotModal();
    editingSlot = slotOrNull ? normalizeSlotItem(slotOrNull) : null;
    slotModalError = "";
    slotFormSubmitting = false;

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      backdropEl = buildSlotModalDom();
      activeSlotModalEl = backdropEl;
      appendModalToHost(backdropEl);
    }

    overlays?.register?.({
      id: ADMIN_SLOT_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: false,
      backdropEl,
      meta: { kind: "admin_slot_modal", slotId: editingSlot?.id || null },
      onClose: () => {
        if (activeSlotModalEl) {
          removeElementSafe(activeSlotModalEl);
          activeSlotModalEl = null;
        }
        editingSlot = null;
        slotModalError = "";
        slotFormSubmitting = false;
        notifyStateChange();
      },
    });
    notifyStateChange();
  }

  async function submitSlotForm(formData = {}, { slotId = null } = {}) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false, error: formatErrorState({ status: 403, code: "FORBIDDEN" }) };
    }
    if (slotFormSubmitting) {
      return { ok: false, error: { code: "UPSTREAM_BUSY", message: UI_COPY.feedback.upstreamBusy } };
    }
    const targetId = String(slotId ?? editingSlot?.id ?? "").trim();
    const name = String(formData.name ?? "").trim();
    const description = String(formData.description ?? "").trim();
    const enabled = formData.enabled === undefined ? true : Boolean(formData.enabled);
    const rawProxyOverride = String(formData.proxyOverride ?? formData.proxy_override ?? "").trim();

    if (!name || name.length > 100) {
      slotModalError = "Slot name must not be empty and must be at most 100 characters";
      updateSlotModalErrorDom();
      return { ok: false, error: { code: "FORBIDDEN", message: slotModalError } };
    }

    const proxyCheck = validateProxyUrlClient(rawProxyOverride, { allowEmpty: true });
    if (!proxyCheck.valid) {
      slotModalError = proxyCheck.reason;
      updateSlotModalErrorDom();
      return { ok: false, error: { code: "PROXY_10808_ERROR", message: proxyCheck.reason } };
    }

    slotFormSubmitting = true;
    slotModalError = "";
    updateSlotModalErrorDom();

    const payload = {
      name,
      description,
      enabled,
      proxyOverride: proxyCheck.value,
      taskModePolicy: normalizeTaskPolicyClient(formData.taskModePolicy ?? formData.task_mode_policy, "auto"),
      taskTakeoverPolicy: normalizeTaskPolicyClient(formData.taskTakeoverPolicy ?? formData.task_takeover_policy, "dedicated_only"),
    };

    try {
      const res = targetId
        ? await api.updateAdminSlot(targetId, payload)
        : await api.createAdminSlot(payload);
      if (destroyed || !isCurrentUserAdmin()) return { ok: false };
      const savedSlot = normalizeSlotItem(res?.slot ?? null);
      closeSlotModal();
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "info" });
      await Promise.all([loadSlots(), loadOverview()]);
      return { ok: true, slot: savedSlot };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      slotModalError = errState.detail || errState.message;
      slotFormSubmitting = false;
      updateSlotModalErrorDom();
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, error: errState };
    }
  }

  async function startRemoteLogin(slotId, { slotName = "", email = "", nodeId = "" } = {}) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false, started: false, popupOpened: false, hash: "" };
    }
    const id = String(slotId ?? "").trim();
    const cleanNodeId = String(nodeId ?? "").trim();
    const busyKey = cleanNodeId ? `${cleanNodeId}:${id}` : id;
    if (!id || busySlotIds.has(busyKey)) {
      return { ok: false, started: false, popupOpened: false, hash: "" };
    }

    const slotMeta = cleanNodeId ? null : slots.find((s) => s.id === id);
    const resolvedName = String(slotName || slotMeta?.name || id);
    const hash = buildRemoteLoginHashForSlot(id, resolvedName, cleanNodeId);
    busySlotIds.add(busyKey);
    render();
    notifyStateChange();

    try {
      if (cleanNodeId) {
        await api.startSlotLogin(
          id,
          { openRemoteBrowser: true, email: String(email ?? "").trim() },
          { nodeId: cleanNodeId },
        );
      } else {
        await api.startSlotLogin(id, {
          openRemoteBrowser: true,
          email: String(email ?? "").trim(),
        });
      }
      if (destroyed || !isCurrentUserAdmin()) {
        return { ok: false, started: false, popupOpened: false, hash };
      }

      let popupOpened = false;
      const baseOrigin =
        win?.location?.origin && win.location.origin !== "null"
          ? `${win.location.origin}${win.location.pathname || "/"}`
          : "/";
      const epochSearch =
        win?.location?.search && /[?&]s=/.test(win.location.search) ? win.location.search : "";
      const popupUrl = `${baseOrigin}${epochSearch}${hash}`;

      if (typeof onOpenRemoteLogin === "function") {
        onOpenRemoteLogin({
          slotId: id,
          slotName: resolvedName,
          ...(cleanNodeId ? { nodeId: cleanNodeId } : {}),
          hash,
          url: popupUrl,
        });
        popupOpened = true;
      } else {
        const opener =
          typeof openWindowImpl === "function"
            ? openWindowImpl
            : typeof win?.open === "function"
              ? win.open.bind(win)
              : null;
        if (opener) {
          const openedWin = opener(
            popupUrl,
            `gemini_remote_login_${cleanNodeId ? `${cleanNodeId}_` : ""}${id}`,
            "width=1140,height=840,noopener=no",
          );
          popupOpened = Boolean(openedWin);
        }
        if (!popupOpened && typeof store?.setView === "function") {
          store.setView("remote-login", {
            slotId: id,
            slotName: resolvedName,
            ...(cleanNodeId ? { nodeId: cleanNodeId } : {}),
          });
        }
      }

      overlays?.toast?.(ADMIN_EXTENDED_COPY.remoteLoginInProgress, {
        type: "info",
        durationMs: 3600,
      });
      if (cleanNodeId) {
        await loadCluster();
      } else {
        await Promise.all([loadSlots(), loadOverview()]);
      }
      return { ok: true, started: true, popupOpened, hash };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(errState.message || UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, started: false, popupOpened: false, hash, error: errState };
    } finally {
      busySlotIds.delete(busyKey);
      render();
      notifyStateChange();
    }
  }

  async function stopRemoteLogin(slotId) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false };
    }
    const id = String(slotId ?? "").trim();
    if (!id || busySlotIds.has(id)) {
      return { ok: false };
    }

    busySlotIds.add(id);
    render();
    notifyStateChange();

    try {
      await api.stopSlotLogin(id, { useBeacon: false });
      if (destroyed || !isCurrentUserAdmin()) return { ok: false };
      overlays?.toast?.(UI_COPY.confirmToast.synced, { type: "info" });
      await Promise.all([loadSlots(), loadOverview()]);
      return { ok: true };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, error: errState };
    } finally {
      busySlotIds.delete(id);
      render();
      notifyStateChange();
    }
  }

  async function resetSlotLogin(slotId) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { confirmed: false, ok: false };
    }
    const id = String(slotId ?? "").trim();
    if (!id || busySlotIds.has(id)) {
      return { confirmed: false, ok: false };
    }

    const confirmed = Boolean(await overlays.confirmHighRiskAction("resetSlotLogin"));
    if (!confirmed) {
      overlays?.toast?.(UI_COPY.confirmToast.actionCancelled, { type: "info", durationMs: 2000 });
      return { confirmed: false, ok: false };
    }

    busySlotIds.add(id);
    render();
    notifyStateChange();

    try {
      await api.resetAdminSlot(id);
      if (destroyed || !isCurrentUserAdmin()) return { confirmed: true, ok: false };
      overlays?.toast?.(UI_COPY.confirmToast.synced, { type: "info" });
      await Promise.all([loadSlots(), loadOverview()]);
      return { confirmed: true, ok: true };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { confirmed: true, ok: false, error: errState };
    } finally {
      busySlotIds.delete(id);
      render();
      notifyStateChange();
    }
  }

  async function deleteSlot(slotId) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { confirmed: false, ok: false };
    }
    const id = String(slotId ?? "").trim();
    if (!id || busySlotIds.has(id)) {
      return { confirmed: false, ok: false };
    }

    const targetSlot = slots.find((s) => s.id === id);
    const slotLabel = targetSlot?.name ? `"${targetSlot.name}"` : `(${id})`;
    const confirmFn =
      typeof overlays?.confirmAction === "function"
        ? () =>
            overlays.confirmAction({
              title: "Delete account slot",
              message: `Delete account slot ${slotLabel}? This stops its browser, clears its sign-in state, and automatically unbinds any bound users.`,
              confirmText: UI_COPY.confirmToast.confirm,
              cancelText: UI_COPY.confirmToast.cancel,
              danger: true,
            })
        : () => overlays.confirmHighRiskAction("resetSlotLogin");

    const confirmed = Boolean(await confirmFn());
    if (!confirmed) {
      overlays?.toast?.(UI_COPY.confirmToast.actionCancelled, { type: "info", durationMs: 2000 });
      return { confirmed: false, ok: false };
    }

    busySlotIds.add(id);
    render();
    notifyStateChange();

    try {
      const res = await api.deleteAdminSlot(id);
      if (destroyed || !isCurrentUserAdmin()) return { confirmed: true, ok: false };
      slots = slots.filter((s) => s.id !== id);
      if (res && res.diskCleaned === false) {
        overlays?.toast?.("Account slot deleted (its disk directory is busy and was queued for background cleanup)", {
          type: "info",
          durationMs: 3600,
        });
      } else {
        overlays?.toast?.("Account slot deleted", { type: "info" });
      }
      await Promise.all([loadSlots(), loadOverview(), loadUsers()]);
      return { confirmed: true, ok: true, result: res };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(errState?.userMessage || "Failed to delete the account slot", { type: "error" });
      return { confirmed: true, ok: false, error: errState };
    } finally {
      busySlotIds.delete(id);
      render();
      notifyStateChange();
    }
  }

  function closeUserModal() {
    if (activeUserModalEl) {
      const pwInput = activeUserModalEl.querySelector?.("input[name='password']");
      if (pwInput) pwInput.value = "";
      removeElementSafe(activeUserModalEl);
      activeUserModalEl = null;
    }
    editingUser = null;
    userModalError = "";
    userFormSubmitting = false;
    if (overlays?.has?.(ADMIN_USER_MODAL_OVERLAY_ID)) {
      overlays.unregister(ADMIN_USER_MODAL_OVERLAY_ID);
    }
    notifyStateChange();
  }

  function openUserModal(userOrNull = null) {
    if (destroyed || !assertAdminOrRevoke()) return;
    closeUserModal();
    editingUser = userOrNull ? normalizeUserItem(userOrNull) : null;
    userModalError = "";
    userFormSubmitting = false;

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      backdropEl = buildUserModalDom();
      activeUserModalEl = backdropEl;
      appendModalToHost(backdropEl);
    }

    overlays?.register?.({
      id: ADMIN_USER_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: false,
      backdropEl,
      meta: { kind: "admin_user_modal", userId: editingUser?.id || null },
      onClose: () => {
        if (activeUserModalEl) {
          const pwInput = activeUserModalEl.querySelector?.("input[name='password']");
          if (pwInput) pwInput.value = "";
          removeElementSafe(activeUserModalEl);
          activeUserModalEl = null;
        }
        editingUser = null;
        userModalError = "";
        userFormSubmitting = false;
        notifyStateChange();
      },
    });
    notifyStateChange();
  }

  async function submitUserForm(formData = {}, { userId = null } = {}) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false, error: formatErrorState({ status: 403, code: "FORBIDDEN" }) };
    }
    if (userFormSubmitting) {
      return { ok: false, error: { code: "UPSTREAM_BUSY", message: UI_COPY.feedback.upstreamBusy } };
    }
    const targetId = String(userId ?? editingUser?.id ?? "").trim();
    const isEdit = Boolean(targetId);
    const username = String(formData.username ?? "").trim();
    const password = String(formData.password ?? "");
    const role = String(formData.role ?? "user").trim();
    const enabled = formData.enabled === undefined ? true : Boolean(formData.enabled);
    const rawSlotId = String(formData.slotId ?? formData.slot_id ?? "").trim();
    const hasExplicitAllowed = Array.isArray(formData.allowedSlots);
    const allowedSlots = hasExplicitAllowed
      ? Array.from(
          new Set(
            formData.allowedSlots
              .map((v) => String(v ?? "").trim())
              .filter(Boolean),
          ),
        )
      : rawSlotId
        ? [rawSlotId]
        : [];
    const requestedDefault = String(formData.defaultSlotTarget ?? formData.default_slot_target ?? "").trim();
    const defaultSlotTarget =
      allowedSlots.length === 0
        ? ""
        : requestedDefault && allowedSlots.includes(requestedDefault)
          ? requestedDefault
          : allowedSlots[0];
    const slotId = defaultSlotTarget || rawSlotId || null;

    if (!username || username.length > 100) {
      userModalError = "Username must not be empty and must be at most 100 characters";
      updateUserModalErrorDom();
      return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
    }
    if (!VALID_ROLES.has(role)) {
      userModalError = "Invalid user role; only user or admin is supported";
      updateUserModalErrorDom();
      return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
    }
    if (!isEdit && password.length < 4) {
      userModalError = "New user password must be at least 4 characters";
      updateUserModalErrorDom();
      return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
    }
    if (isEdit && password && password.length < 4) {
      userModalError = "New password must be at least 4 characters";
      updateUserModalErrorDom();
      return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
    }
    if (isEdit && targetId === getCurrentUserId()) {
      if (!enabled) {
        userModalError = "You cannot disable the currently signed-in admin account";
        updateUserModalErrorDom();
        return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
      }
      if (role !== "admin") {
        userModalError = "You cannot demote the currently signed-in admin account";
        updateUserModalErrorDom();
        return { ok: false, error: { code: "FORBIDDEN", message: userModalError } };
      }
    }

    userFormSubmitting = true;
    userModalError = "";
    updateUserModalErrorDom();

    const payload = {
      username,
      role,
      enabled,
      slotId,
      allowedSlots,
      defaultSlotTarget: defaultSlotTarget || null,
    };
    if (password) {
      payload.password = password;
    }

    try {
      const res = isEdit
        ? await api.updateAdminUser(targetId, payload)
        : await api.createAdminUser(payload);
      if (destroyed || !isCurrentUserAdmin()) return { ok: false };
      const savedUser = normalizeUserItem(res?.user ?? null);
      closeUserModal();
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "info" });
      if (isEdit && targetId === String(store?.getState?.()?.user?.id || "")) {
        try {
          const meRes = typeof api.getMe === "function" ? await api.getMe() : null;
          if (meRes?.user && typeof store?.setUser === "function") {
            store.setUser(meRes.user);
          } else if (savedUser && typeof store?.setUser === "function") {
            const cur = store.getState()?.user || {};
            store.setUser({ ...cur, ...savedUser });
          }
        } catch {}
      }
      await Promise.all([loadUsers(), loadOverview()]);
      return { ok: true, user: savedUser };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      userModalError = errState.detail || errState.message;
      userFormSubmitting = false;
      updateUserModalErrorDom();
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, error: errState };
    }
  }

  async function toggleUserEnabled(userId) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false };
    }
    const id = String(userId ?? "").trim();
    if (!id || busyUserIds.has(id)) return { ok: false };

    if (id === getCurrentUserId()) {
      const errState = {
        code: "FORBIDDEN",
        message: "You cannot disable the currently signed-in admin account",
        detail: "[FORBIDDEN] You cannot disable the currently signed-in admin account",
      };
      overlays?.toast?.(errState.message, { type: "error" });
      return { ok: false, error: errState };
    }

    const idx = users.findIndex((u) => u.id === id);
    if (idx < 0) {
      return { ok: false, error: { code: "NOT_FOUND", message: "User not found" } };
    }

    const snapshot = users.map((u) => ({ ...u }));
    const nextEnabled = !users[idx].enabled;

    busyUserIds.add(id);
    users = users.map((u) => (u.id === id ? { ...u, enabled: nextEnabled } : u));
    render();
    notifyStateChange();

    try {
      const res = await api.updateAdminUser(id, { enabled: nextEnabled });
      if (destroyed || !isCurrentUserAdmin()) return { ok: false };
      const updated = normalizeUserItem(res?.user ?? null);
      if (updated) {
        users = users.map((u) => (u.id === id ? updated : u));
      }
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "info" });
      await loadOverview();
      return { ok: true, user: updated || users.find((u) => u.id === id) };
    } catch (err) {
      users = snapshot;
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, rolledBack: true, error: errState };
    } finally {
      busyUserIds.delete(id);
      render();
      notifyStateChange();
    }
  }

  async function deleteUser(userId) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { confirmed: false, ok: false };
    }
    const id = String(userId ?? "").trim();
    if (!id || busyUserIds.has(id)) {
      return { confirmed: false, ok: false };
    }

    if (id === getCurrentUserId()) {
      const errState = {
        code: "FORBIDDEN",
        message: "You cannot delete the currently signed-in admin account",
        detail: "[FORBIDDEN] You cannot delete the currently signed-in admin account",
      };
      overlays?.toast?.(errState.message, { type: "error" });
      return { confirmed: false, ok: false, error: errState };
    }

    const confirmed = Boolean(await overlays.confirmHighRiskAction("deleteUser"));
    if (!confirmed) {
      overlays?.toast?.(UI_COPY.confirmToast.actionCancelled, { type: "info", durationMs: 2000 });
      return { confirmed: false, ok: false };
    }

    busyUserIds.add(id);
    render();
    notifyStateChange();

    try {
      await api.deleteAdminUser(id);
      if (destroyed || !isCurrentUserAdmin()) return { confirmed: true, ok: false };
      users = users.filter((u) => u.id !== id);
      overlays?.toast?.(UI_COPY.confirmToast.synced, { type: "info" });
      await Promise.all([loadUsers(), loadOverview()]);
      return { confirmed: true, ok: true };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { confirmed: true, ok: false, error: errState };
    } finally {
      busyUserIds.delete(id);
      render();
      notifyStateChange();
    }
  }

  async function saveRelayConfig(patch = {}) {
    if (destroyed || !assertAdminOrRevoke()) {
      return { ok: false, error: formatErrorState({ status: 403, code: "FORBIDDEN" }) };
    }
    if (relaySaving) {
      return { ok: false, error: { code: "UPSTREAM_BUSY", message: UI_COPY.feedback.upstreamBusy } };
    }

    const validation = validateRelayConfigPatch(patch);
    if (!validation.valid) {
      const errState = formatErrorState(validation.error, "mutation");
      relayFormError = validation.error.userMessage || errState.message;
      render();
      notifyStateChange();
      overlays?.toast?.(relayFormError, { type: "error" });
      return {
        ok: false,
        error: {
          ...errState,
          status: 403,
          code: "FORBIDDEN",
          userMessage: validation.error.userMessage,
        },
      };
    }

    relaySaving = true;
    relayFormError = "";
    render();
    notifyStateChange();

    try {
      const res = await api.updateAdminRelayConfig(validation.sanitizedPatch);
      if (destroyed || !isCurrentUserAdmin()) return { ok: false };
      relay = sanitizeRelayConfigForDisplay(res?.config ?? res ?? {});
      relayFormDraft = buildRelayDraftFromConfig(relay);
      relayFormError = "";
      overlays?.toast?.(UI_COPY.admin.configUpdated, { type: "info" });
      return { ok: true, config: relay };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      relayFormError = errState.detail || errState.message;
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, error: errState };
    } finally {
      relaySaving = false;
      render();
      notifyStateChange();
    }
  }

  async function rotateRelaySecret() {
    if (destroyed || !assertAdminOrRevoke()) {
      return { confirmed: false, ok: false };
    }
    if (relayRotating) {
      return { confirmed: false, ok: false };
    }

    const confirmed = Boolean(await overlays.confirmHighRiskAction("rotateRelaySecret"));
    if (!confirmed) {
      overlays?.toast?.(UI_COPY.confirmToast.actionCancelled, { type: "info", durationMs: 2000 });
      return { confirmed: false, ok: false };
    }

    relayRotating = true;
    render();
    notifyStateChange();

    try {
      const res = await api.rotateAdminRelaySecret();
      if (destroyed || !isCurrentUserAdmin()) return { confirmed: true, ok: false };
      relay = sanitizeRelayConfigForDisplay({
        ...(relay || {}),
        ...(res?.config || {}),
        relaySecretConfigured: true,
        relaySecretMasked: res?.relaySecretMasked ?? res?.config?.relaySecretMasked,
        relaySecretFingerprint:
          res?.relaySecretFingerprint ?? res?.config?.relaySecretFingerprint,
        relaySecretRotatedAt: res?.rotatedAt ?? res?.config?.relaySecretRotatedAt,
      });
      overlays?.toast?.(UI_COPY.admin.secretRotated, { type: "info" });
      return { confirmed: true, ok: true, config: relay };
    } catch (err) {
      const errState = formatErrorState(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { confirmed: true, ok: false, error: errState };
    } finally {
      relayRotating = false;
      render();
      notifyStateChange();
    }
  }

  // ================= MULTI-NODE CLUSTER ACTIONS & MODAL =================

  function closeNodeModal() {
    if (activeNodeModalEl) {
      const keyInput = activeNodeModalEl.querySelector?.("input[name='apiKey']");
      if (keyInput) keyInput.value = "";
      removeElementSafe(activeNodeModalEl);
      activeNodeModalEl = null;
    }
    editingNode = null;
    nodeModalError = "";
    nodeFormSubmitting = false;
    nodeFormTesting = false;
    nodeTestResult = null;
    if (overlays?.has?.(ADMIN_NODE_MODAL_OVERLAY_ID)) {
      overlays.unregister(ADMIN_NODE_MODAL_OVERLAY_ID);
    }
    notifyStateChange();
  }

  function updateNodeModalStateDom() {
    if (!activeNodeModalEl) return;
    const errEl = activeNodeModalEl.querySelector?.("[data-modal-error]");
    if (errEl) {
      errEl.textContent = nodeModalError;
      errEl.style.display = nodeModalError ? "block" : "none";
    }
    const testEl = activeNodeModalEl.querySelector?.("[data-node-test-result]");
    if (testEl) {
      if (nodeTestResult) {
        testEl.textContent = nodeTestResult.text;
        testEl.className = `gem-admin-node-test-banner ${nodeTestResult.ok ? "is-ok" : "is-error"}`;
        testEl.style.display = "block";
      } else {
        testEl.style.display = "none";
      }
    }
    const submitBtn = activeNodeModalEl.querySelector?.("button[type='submit']");
    if (submitBtn) submitBtn.disabled = nodeFormSubmitting || nodeFormTesting;
    const testBtn = activeNodeModalEl.querySelector?.("[data-node-test-btn]");
    if (testBtn) testBtn.disabled = nodeFormSubmitting || nodeFormTesting;
  }

  function openNodeModal(nodeOrNull = null) {
    if (destroyed || !assertAdminOrRevoke()) return;
    closeNodeModal();
    editingNode = nodeOrNull ? { ...nodeOrNull } : null;
    nodeModalError = "";
    nodeFormSubmitting = false;
    nodeFormTesting = false;
    nodeTestResult = null;

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      backdropEl = buildNodeModalDom();
      activeNodeModalEl = backdropEl;
      appendModalToHost(backdropEl);
    }

    overlays?.register?.({
      id: ADMIN_NODE_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: false,
      backdropEl,
      meta: { kind: "admin_node_modal", nodeId: editingNode?.id || null },
      onClose: () => {
        if (activeNodeModalEl) {
          removeElementSafe(activeNodeModalEl);
          activeNodeModalEl = null;
        }
        editingNode = null;
        nodeModalError = "";
        nodeFormSubmitting = false;
        nodeFormTesting = false;
        nodeTestResult = null;
        notifyStateChange();
      },
    });
    notifyStateChange();
  }

  function buildNodeModalDom() {
    const isEdit = Boolean(editingNode);
    const backdrop = createEl("div", {
      className: "gem-admin-modal-backdrop",
      attrs: { role: "presentation", "data-overlay-backdrop": ADMIN_NODE_MODAL_OVERLAY_ID },
    });
    const card = createEl("div", {
      className: "gem-admin-modal-card",
      attrs: { role: "dialog", "aria-modal": "true" },
    });

    const head = createEl("div", { className: "gem-admin-modal-head" });
    head.appendChild(
      createEl("h3", {
        className: "gem-admin-modal-title",
        text: isEdit ? `Edit slave node: ${editingNode.name}` : "Add slave node",
      }),
    );
    const closeBtn = createEl("button", {
      className: "gem-admin-icon-btn",
      attrs: { type: "button", "aria-label": UI_COPY.workspace.close },
    });
    closeBtn.appendChild(createIconSpan("close"));
    closeBtn.addEventListener("click", () => {
      void overlays?.close?.(ADMIN_NODE_MODAL_OVERLAY_ID, "button");
    });
    head.appendChild(closeBtn);
    card.appendChild(head);

    const form = createEl("form", { className: "gem-admin-form" });

    const nameField = createEl("label", { className: "gem-admin-field" });
    nameField.appendChild(createEl("span", { className: "gem-admin-label", text: "Slave node name" }));
    const nameInput = createEl("input", {
      className: "gem-admin-input",
      attrs: { type: "text", name: "name", maxlength: "64", required: true, placeholder: "e.g. US-node-01 or Tokyo-node" },
    });
    nameInput.value = editingNode?.name || "";
    nameField.appendChild(nameInput);
    form.appendChild(nameField);

    const endpointRow = createEl("div", { className: "gem-admin-inline-grid-3" });
    const protoField = createEl("label", { className: "gem-admin-field" });
    protoField.appendChild(createEl("span", { className: "gem-admin-label", text: "Protocol" }));
    const protoSelect = createEl("select", { className: "gem-admin-select", attrs: { name: "protocol" } });
    protoSelect.appendChild(createEl("option", { text: "HTTP", attrs: { value: "http" } }));
    protoSelect.appendChild(createEl("option", { text: "HTTPS", attrs: { value: "https" } }));
    protoSelect.value = editingNode?.protocol || "http";
    protoField.appendChild(protoSelect);
    endpointRow.appendChild(protoField);

    const hostField = createEl("label", { className: "gem-admin-field" });
    hostField.appendChild(createEl("span", { className: "gem-admin-label", text: "Slave node IP / domain" }));
    const hostInput = createEl("input", {
      className: "gem-admin-input",
      attrs: { type: "text", name: "host", required: true, placeholder: "e.g. 10.0.0.8 or slave.example.com" },
    });
    hostInput.value = editingNode?.host || "";
    hostField.appendChild(hostInput);
    endpointRow.appendChild(hostField);

    const portField = createEl("label", { className: "gem-admin-field" });
    portField.appendChild(createEl("span", { className: "gem-admin-label", text: "Port" }));
    const portInput = createEl("input", {
      className: "gem-admin-input",
      attrs: { type: "number", name: "port", min: "1", max: "65535", required: true, placeholder: "18848" },
    });
    portInput.value = String(editingNode?.port || 18848);
    portField.appendChild(portInput);
    endpointRow.appendChild(portField);
    form.appendChild(endpointRow);

    const keyField = createEl("label", { className: "gem-admin-field" });
    keyField.appendChild(
      createEl("span", {
        className: "gem-admin-label",
        text: isEdit ? "Connection key (leave blank to keep the current key)" : "Slave node connection key (generate it in the slave node's Cluster tab)",
      }),
    );
    const keyInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "password",
        name: "apiKey",
        autocomplete: "off",
        placeholder: isEdit ? `${editingNode?.apiKeyMasked || "••••••••"} (leave blank to keep unchanged)` : "g2g_sk_...",
      },
    });
    keyField.appendChild(keyInput);
    form.appendChild(keyField);

    const checkWrap = createEl("label", { className: "gem-admin-checkbox-row" });
    const enabledCheck = createEl("input", { attrs: { type: "checkbox", name: "enabled" } });
    enabledCheck.checked = editingNode ? Boolean(editingNode.enabled) : true;
    checkWrap.appendChild(enabledCheck);
    checkWrap.appendChild(createEl("span", { text: "Enable this slave node and sync slots automatically" }));
    form.appendChild(checkWrap);

    const testBanner = createEl("div", {
      className: "gem-admin-node-test-banner",
      attrs: { "data-node-test-result": "true", role: "status" },
    });
    testBanner.style.display = "none";
    form.appendChild(testBanner);

    const errBox = createEl("div", {
      className: "gem-admin-form-error",
      attrs: { "data-modal-error": "true", role: "alert" },
    });
    errBox.style.display = "none";
    form.appendChild(errBox);

    const actions = createEl("div", { className: "gem-admin-modal-actions" });
    const testBtn = createEl("button", {
      className: "gem-admin-btn is-secondary",
      text: "Test connection",
      attrs: { type: "button", "data-node-test-btn": "true" },
    });
    testBtn.addEventListener("click", async () => {
      nodeFormTesting = true;
      nodeModalError = "";
      nodeTestResult = null;
      updateNodeModalStateDom();
      try {
        const res = await api.testClusterNode({
          ...(isEdit ? { nodeId: editingNode.id } : {}),
          protocol: protoSelect.value,
          host: hostInput.value.trim(),
          port: Number(portInput.value) || 18848,
          apiKey: keyInput.value.trim(),
        });
        if (res?.ok) {
          const slotCount = Array.isArray(res.slots) ? res.slots.length : 0;
          nodeTestResult = {
            ok: true,
            text: `Connected (${res.latencyMs ?? 0}ms latency); found ${slotCount} slave account slot(s)`,
          };
        } else {
          nodeTestResult = { ok: false, text: res?.error || "Connection failed; please check the address, port, and key" };
        }
      } catch (err) {
        nodeTestResult = { ok: false, text: formatErrorState(err, "cluster").message };
      } finally {
        nodeFormTesting = false;
        updateNodeModalStateDom();
      }
    });

    const cancelBtn = createEl("button", {
      className: "gem-admin-btn is-secondary",
      text: UI_COPY.confirmToast.cancel,
      attrs: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => {
      void overlays?.close?.(ADMIN_NODE_MODAL_OVERLAY_ID, "button");
    });

    const saveBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      text: isEdit ? UI_COPY.workspace.save : "Verify and add slave node",
      attrs: { type: "submit" },
    });

    actions.appendChild(testBtn);
    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    form.appendChild(actions);

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault?.();
      if (nodeFormSubmitting) return;
      const name = nameInput.value.trim();
      const host = hostInput.value.trim();
      const port = Number(portInput.value) || 18848;
      const apiKey = keyInput.value.trim();
      if (!name) {
        nodeModalError = "Please enter a slave node name";
        updateNodeModalStateDom();
        return;
      }
      if (!host) {
        nodeModalError = "Please enter the slave node IP or domain";
        updateNodeModalStateDom();
        return;
      }
      if (!isEdit && !apiKey) {
        nodeModalError = "Please enter the slave node connection key";
        updateNodeModalStateDom();
        return;
      }
      nodeFormSubmitting = true;
      nodeModalError = "";
      updateNodeModalStateDom();
      try {
        const payload = {
          name,
          protocol: protoSelect.value,
          host,
          port,
          enabled: Boolean(enabledCheck.checked),
          ...(apiKey ? { apiKey } : {}),
        };
        if (isEdit) {
          await api.updateClusterNode(editingNode.id, payload);
        } else {
          await api.createClusterNode(payload);
        }
        closeNodeModal();
        overlays?.toast?.(isEdit ? "Slave node configuration updated" : "Slave node connected and slots synced", { type: "info" });
        await Promise.all([loadCluster(), loadOverview()]);
      } catch (err) {
        nodeFormSubmitting = false;
        const errState = formatErrorState(err, "mutation");
        nodeModalError = errState.detail || errState.message;
        updateNodeModalStateDom();
      }
    });

    card.appendChild(form);
    backdrop.appendChild(card);
    return backdrop;
  }

  async function createSlaveClusterKey(name = "") {
    if (destroyed || !assertAdminOrRevoke() || typeof api.createClusterKey !== "function") return;
    try {
      const res = await api.createClusterKey({ name });
      if (res?.plainKey) {
        newlyCreatedPlainKey = {
          id: res.key?.id || "",
          name: res.key?.name || name || "Master node connection key",
          plainKey: res.plainKey,
        };
      }
      overlays?.toast?.("Connection key generated; copy and save it now", { type: "info" });
      await Promise.all([loadCluster(), loadOverview()]);
    } catch (err) {
      overlays?.toast?.(formatErrorState(err, "mutation").message, { type: "error" });
    }
  }

  async function toggleSlaveClusterKey(keyItem) {
    if (!keyItem?.id || busyClusterIds.has(keyItem.id)) return;
    busyClusterIds.add(keyItem.id);
    render();
    try {
      await api.updateClusterKey(keyItem.id, { enabled: !keyItem.enabled });
      overlays?.toast?.(keyItem.enabled ? "Key disabled" : "Key enabled", { type: "info" });
      await Promise.all([loadCluster(), loadOverview()]);
    } catch (err) {
      overlays?.toast?.(formatErrorState(err, "mutation").message, { type: "error" });
    } finally {
      busyClusterIds.delete(keyItem.id);
      render();
    }
  }

  async function deleteSlaveClusterKey(keyItem) {
    if (!keyItem?.id || busyClusterIds.has(keyItem.id)) return;
    busyClusterIds.add(keyItem.id);
    render();
    try {
      await api.deleteClusterKey(keyItem.id);
      if (newlyCreatedPlainKey?.id === keyItem.id) newlyCreatedPlainKey = null;
      overlays?.toast?.("Connection key deleted", { type: "info" });
      await Promise.all([loadCluster(), loadOverview()]);
    } catch (err) {
      overlays?.toast?.(formatErrorState(err, "mutation").message, { type: "error" });
    } finally {
      busyClusterIds.delete(keyItem.id);
      render();
    }
  }

  async function syncSingleClusterNode(nodeId) {
    if (!nodeId || busyClusterIds.has(nodeId)) return;
    busyClusterIds.add(nodeId);
    render();
    try {
      const res = await api.syncClusterNode(nodeId);
      overlays?.toast?.(res?.syncOk ? "Slave node slots synced" : res?.error || "Slave node offline", {
        type: res?.syncOk ? "info" : "error",
      });
      await Promise.all([loadCluster(), loadOverview()]);
    } catch (err) {
      overlays?.toast?.(formatErrorState(err, "mutation").message, { type: "error" });
    } finally {
      busyClusterIds.delete(nodeId);
      render();
    }
  }

  async function toggleClusterNodeEnabled(node) {
    if (!node?.id || busyClusterIds.has(node.id)) return;
    busyClusterIds.add(node.id);
    render();
    try {
      await api.updateClusterNode(node.id, { enabled: !node.enabled });
      overlays?.toast?.(node.enabled ? "Slave node disabled" : "Slave node enabled", { type: "info" });
      await Promise.all([loadCluster(), loadOverview()]);
    } catch (err) {
      overlays?.toast?.(formatErrorState(err, "mutation").message, { type: "error" });
    } finally {
      busyClusterIds.delete(node.id);
      render();
    }
  }

  async function deleteClusterNodeById(node) {
    if (!node?.id || busyClusterIds.has(node.id)) return;
    busyClusterIds.add(node.id);
    render();
    try {
      await api.deleteClusterNode(node.id);
      overlays?.toast?.(`Removed slave node "${node.name}"`, { type: "info" });
      await Promise.all([loadCluster(), loadOverview(), loadUsers()]);
    } catch (err) {
      overlays?.toast?.(formatErrorState(err, "mutation").message, { type: "error" });
    } finally {
      busyClusterIds.delete(node.id);
      render();
    }
  }

  async function createSlotOnSlaveNode(node) {
    if (!node?.id || busyClusterIds.has(node.id)) return;
    const nextIdx = (node.remoteSlots?.length || 0) + 1;
    busyClusterIds.add(node.id);
    render();
    try {
      await api.createRemoteNodeSlot(node.id, {
        name: `${node.name}-Slot-${nextIdx}`,
        description: "Created remotely by the master node",
        enabled: true,
      });
      await api.syncClusterNode(node.id);
      overlays?.toast?.(`Added an account slot on slave node "${node.name}"`, { type: "info" });
      await Promise.all([loadCluster(), loadOverview()]);
    } catch (err) {
      overlays?.toast?.(formatErrorState(err, "mutation").message, { type: "error" });
    } finally {
      busyClusterIds.delete(node.id);
      render();
    }
  }

  async function resetSlotOnSlaveNode(node, remoteSlot) {
    const busyKey = `${node.id}:${remoteSlot.slotId}`;
    if (busyClusterIds.has(busyKey)) return;
    busyClusterIds.add(busyKey);
    render();
    try {
      await api.resetRemoteNodeSlot(node.id, remoteSlot.slotId);
      await api.syncClusterNode(node.id);
      overlays?.toast?.(`Reset sign-in state for slave slot "${remoteSlot.name}"`, { type: "info" });
      await loadCluster();
    } catch (err) {
      overlays?.toast?.(formatErrorState(err, "mutation").message, { type: "error" });
    } finally {
      busyClusterIds.delete(busyKey);
      render();
    }
  }

  async function handleLoginCompleteEvent(payload = {}) {
    if (destroyed || !isCurrentUserAdmin()) return;
    const payloadSlotId = String(payload?.slotId ?? "").trim();
    const payloadNodeId = String(payload?.nodeId ?? "").trim();
    const payloadSessionId = String(payload?.sessionId ?? "").trim();
    const payloadState = String(payload?.state ?? "signed_in").trim();
    const dedupeKey = `${payloadSlotId}:${payloadNodeId}:${payloadSessionId}:${payloadState}`;

    if (inFlightLoginComplete.has(dedupeKey)) {
      return inFlightLoginComplete.get(dedupeKey);
    }

    const now = Date.now();
    for (const [k, ts] of recentLoginCompleteAt.entries()) {
      if (now - ts > LOGIN_COMPLETE_DEDUPE_MS) {
        recentLoginCompleteAt.delete(k);
      }
    }
    const prevAt = recentLoginCompleteAt.get(dedupeKey) || 0;
    if (now - prevAt < LOGIN_COMPLETE_DEDUPE_MS) {
      return;
    }
    recentLoginCompleteAt.set(dedupeKey, now);

    const run = (async () => {
      overlays?.toast?.(ADMIN_EXTENDED_COPY.loginVerifiedSynced, {
        type: "info",
        durationMs: 3600,
      });

      const curSlotStatus = store?.getState?.()?.slotStatus ?? null;
      const curSlotId = String(curSlotStatus?.slotId ?? "").trim();
      const curNodeId = String(curSlotStatus?.nodeId ?? curSlotStatus?.remoteNodeId ?? "").trim();
      const canUpdateStoreSlotStatus =
        Boolean(payloadSlotId) &&
        typeof store?.setSlotStatus === "function" &&
        (!curSlotId || (curSlotId === payloadSlotId && curNodeId === payloadNodeId));

      if (payloadNodeId) {
        if (typeof api.syncClusterNode === "function") {
          try {
            await api.syncClusterNode(payloadNodeId);
          } catch {}
        }
        await Promise.all([loadCluster(), loadOverview(), loadSlots()]);
        if (canUpdateStoreSlotStatus) {
          const matchedNode = clusterNodes.find((n) => n?.id === payloadNodeId);
          const matchedRemote = Array.isArray(matchedNode?.remoteSlots)
            ? matchedNode.remoteSlots.find((rs) => rs?.slotId === payloadSlotId)
            : null;
          if (matchedRemote) {
            const signedIn = Boolean(matchedRemote.googleSignedIn);
            const googleAccount = String(matchedRemote.googleEmail || matchedRemote.googleAccount || "").trim();
            const online = Boolean(matchedRemote.online ?? signedIn);
            store.setSlotStatus({
              slotId: matchedRemote.slotId,
              nodeId: payloadNodeId,
              googleSignedIn: signedIn,
              googleAccount,
              online,
              health: {
                googleSignedIn: signedIn,
                googleAccount,
                online,
              },
            });
          } else if (typeof api.getGeminiStatus === "function") {
            try {
              const freshStatus = await api.getGeminiStatus();
              if (freshStatus && !destroyed) store.setSlotStatus(freshStatus);
            } catch {}
          }
        }
      } else {
        const reloadTasks = [loadSlots(), loadOverview()];
        if (currentNodeType === "master" && typeof api.listClusterNodes === "function") {
          reloadTasks.push(loadCluster());
        }
        await Promise.all(reloadTasks);
        if (canUpdateStoreSlotStatus) {
          const updated = slots.find((s) => s.id === payloadSlotId);
          if (updated) {
            store.setSlotStatus({
              slotId: updated.id,
              googleSignedIn: updated.googleSignedIn,
              googleAccount: updated.googleAccount,
              online: updated.online,
              health: {
                googleSignedIn: updated.googleSignedIn,
                googleAccount: updated.googleAccount,
                online: updated.online,
              },
            });
          }
        }
      }

      if (typeof onSlotStatusRefresh === "function") {
        try {
          await onSlotStatusRefresh(payload);
        } catch {}
      }
    })();

    inFlightLoginComplete.set(dedupeKey, run);
    try {
      return await run;
    } finally {
      inFlightLoginComplete.delete(dedupeKey);
    }
  }

  function onCrossWindowMessage(ev) {
    if (destroyed || !isCurrentUserAdmin()) return;
    const expectedOrigin = win?.location?.origin;
    if (expectedOrigin && expectedOrigin !== "null" && ev?.origin && ev.origin !== expectedOrigin) {
      return;
    }
    const data = ev?.data;
    if (data && typeof data === "object" && data.type === "slot_login_complete") {
      void handleLoginCompleteEvent(data);
    }
  }

  function attachCrossWindowSync() {
    detachCrossWindowSync();
    const ChannelCtor =
      typeof broadcastChannelFactory === "function"
        ? broadcastChannelFactory
        : win?.BroadcastChannel ?? globalThis.BroadcastChannel ?? null;

    if (ChannelCtor) {
      try {
        broadcastChannel =
          typeof broadcastChannelFactory === "function"
            ? broadcastChannelFactory(ADMIN_LOGIN_BROADCAST_CHANNEL)
            : new ChannelCtor(ADMIN_LOGIN_BROADCAST_CHANNEL);
        if (broadcastChannel) {
          broadcastChannel.onmessage = (ev) => {
            const data = ev?.data ?? ev;
            if (data && typeof data === "object" && data.type === "slot_login_complete") {
              void handleLoginCompleteEvent(data);
            }
          };
        }
      } catch {
        broadcastChannel = null;
      }
    }

    if (win && typeof win.addEventListener === "function") {
      win.addEventListener("message", onCrossWindowMessage);
      messageListenerAttached = true;
    }
  }

  function detachCrossWindowSync() {
    if (broadcastChannel) {
      try {
        broadcastChannel.onmessage = null;
        broadcastChannel.close?.();
      } catch {
        // Ignore close errors
      }
      broadcastChannel = null;
    }
    if (messageListenerAttached && win && typeof win.removeEventListener === "function") {
      win.removeEventListener("message", onCrossWindowMessage);
      messageListenerAttached = false;
    }
  }

  // ==================== DOM rendering helpers ====================

  function updateSlotModalErrorDom() {
    if (!activeSlotModalEl) return;
    const errEl = activeSlotModalEl.querySelector?.("[data-modal-error]");
    if (errEl) {
      errEl.textContent = slotModalError;
      errEl.style.display = slotModalError ? "block" : "none";
    }
    const submitBtn = activeSlotModalEl.querySelector?.("button[type='submit']");
    if (submitBtn) submitBtn.disabled = slotFormSubmitting;
  }

  function updateUserModalErrorDom() {
    if (!activeUserModalEl) return;
    const errEl = activeUserModalEl.querySelector?.("[data-modal-error]");
    if (errEl) {
      errEl.textContent = userModalError;
      errEl.style.display = userModalError ? "block" : "none";
    }
    const submitBtn = activeUserModalEl.querySelector?.("button[type='submit']");
    if (submitBtn) submitBtn.disabled = userFormSubmitting;
  }

  function buildSlotModalDom() {
    const isEdit = Boolean(editingSlot);
    const backdrop = createEl("div", {
      className: "gem-admin-modal-backdrop",
      attrs: {
        role: "presentation",
        "data-overlay-backdrop": ADMIN_SLOT_MODAL_OVERLAY_ID,
      },
    });
    const card = createEl("div", {
      className: "gem-admin-modal-card",
      attrs: {
        role: "dialog",
        "aria-modal": "true",
        "aria-label": isEdit ? `${UI_COPY.workspace.edit}${UI_COPY.admin.slots}` : ADMIN_EXTENDED_COPY.createSlot,
      },
    });

    const head = createEl("div", { className: "gem-admin-modal-head" });
    head.appendChild(
      createEl("h3", {
        className: "gem-admin-modal-title",
        text: isEdit ? `${UI_COPY.workspace.edit} · ${editingSlot.name}` : ADMIN_EXTENDED_COPY.createSlot,
      }),
    );
    const closeBtn = createEl("button", {
      className: "gem-admin-icon-btn",
      attrs: { type: "button", "aria-label": UI_COPY.workspace.close },
    });
    closeBtn.appendChild(createIconSpan("close"));
    closeBtn.addEventListener("click", () => {
      void overlays?.close?.(ADMIN_SLOT_MODAL_OVERLAY_ID, "button");
    });
    head.appendChild(closeBtn);
    card.appendChild(head);

    const form = createEl("form", { className: "gem-admin-form" });

    const nameField = createEl("label", { className: "gem-admin-field" });
    nameField.appendChild(createEl("span", { className: "gem-admin-label", text: "Slot name" }));
    const nameInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "text",
        name: "name",
        maxlength: "100",
        required: true,
        placeholder: "e.g. Gemini-Slot-1",
      },
    });
    nameInput.value = editingSlot?.name || "";
    nameField.appendChild(nameInput);
    form.appendChild(nameField);

    const descField = createEl("label", { className: "gem-admin-field" });
    descField.appendChild(createEl("span", { className: "gem-admin-label", text: "Notes (optional)" }));
    const descInput = createEl("input", {
      className: "gem-admin-input",
      attrs: { type: "text", name: "description", placeholder: "Record its purpose or group" },
    });
    descInput.value = editingSlot?.description || "";
    descField.appendChild(descInput);
    form.appendChild(descField);

    const proxyField = createEl("label", { className: "gem-admin-field" });
    proxyField.appendChild(
      createEl("span", {
        className: "gem-admin-label",
        text: "Proxy override address (leave blank to use the local 10808 by default)",
      }),
    );
    const proxyInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "text",
        name: "proxyOverride",
        placeholder: DEFAULT_LOCAL_PROXY,
      },
    });
    proxyInput.value = editingSlot?.proxyOverride || "";
    proxyField.appendChild(proxyInput);
    form.appendChild(proxyField);

    const buildPolicyField = (labelText, name, value) => {
      const field = createEl("label", { className: "gem-admin-field" });
      field.appendChild(createEl("span", { className: "gem-admin-label", text: labelText }));
      const select = createEl("select", {
        className: "gem-admin-input",
        attrs: { name },
      });
      for (const opt of TASK_POLICY_OPTIONS) {
        const optionEl = createEl("option", { text: opt.label, attrs: { value: opt.id } });
        select.appendChild(optionEl);
      }
      select.value = value;
      field.appendChild(select);
      form.appendChild(field);
      return select;
    };
    const taskModePolicySelect = buildPolicyField(
      "Task mode policy (who may start Task chats)",
      "taskModePolicy",
      editingSlot?.taskModePolicy || "auto",
    );
    const taskTakeoverPolicySelect = buildPolicyField(
      "Computer takeover policy (who may control the task browser)",
      "taskTakeoverPolicy",
      editingSlot?.taskTakeoverPolicy || "dedicated_only",
    );
    if (editingSlot) {
      const capNote = createEl("p", {
        className: "gem-admin-field-note",
        text: editingSlot.taskModeAvailable
          ? "Upstream Task toggle detected on this slot."
          : "No upstream Task toggle detected on this slot yet; Task stays hidden until Google offers it.",
      });
      form.appendChild(capNote);
    }

    const checkWrap = createEl("label", { className: "gem-admin-checkbox-row" });
    const enabledCheck = createEl("input", {
      attrs: { type: "checkbox", name: "enabled" },
    });
    enabledCheck.checked = editingSlot ? Boolean(editingSlot.enabled) : true;
    checkWrap.appendChild(enabledCheck);
    checkWrap.appendChild(createEl("span", { text: UI_COPY.workspace.enabled }));
    form.appendChild(checkWrap);

    const errBox = createEl("div", {
      className: "gem-admin-form-error",
      attrs: { "data-modal-error": "true", role: "alert" },
    });
    errBox.style.display = "none";
    form.appendChild(errBox);

    const actions = createEl("div", { className: "gem-admin-modal-actions" });
    const cancelBtn = createEl("button", {
      className: "gem-admin-btn is-secondary",
      text: UI_COPY.confirmToast.cancel,
      attrs: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => {
      void overlays?.close?.(ADMIN_SLOT_MODAL_OVERLAY_ID, "button");
    });
    const saveBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      text: UI_COPY.workspace.save,
      attrs: { type: "submit" },
    });
    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    form.appendChild(actions);

    form.addEventListener("submit", (ev) => {
      ev.preventDefault?.();
      void submitSlotForm(
        {
          name: nameInput.value,
          description: descInput.value,
          proxyOverride: proxyInput.value,
          taskModePolicy: taskModePolicySelect.value,
          taskTakeoverPolicy: taskTakeoverPolicySelect.value,
          enabled: Boolean(enabledCheck.checked),
        },
        { slotId: editingSlot?.id || null },
      );
    });

    card.appendChild(form);
    backdrop.appendChild(card);
    return backdrop;
  }

  function buildUserModalDom() {
    const isEdit = Boolean(editingUser);
    const isSelf = isEdit && editingUser.id === getCurrentUserId();
    const backdrop = createEl("div", {
      className: "gem-admin-modal-backdrop",
      attrs: {
        role: "presentation",
        "data-overlay-backdrop": ADMIN_USER_MODAL_OVERLAY_ID,
      },
    });
    const card = createEl("div", {
      className: "gem-admin-modal-card",
      attrs: {
        role: "dialog",
        "aria-modal": "true",
        "aria-label": isEdit ? `${UI_COPY.workspace.edit}${UI_COPY.admin.users}` : ADMIN_EXTENDED_COPY.createUser,
      },
    });

    const head = createEl("div", { className: "gem-admin-modal-head" });
    head.appendChild(
      createEl("h3", {
        className: "gem-admin-modal-title",
        text: isEdit ? `${UI_COPY.workspace.edit} · ${editingUser.username}` : ADMIN_EXTENDED_COPY.createUser,
      }),
    );
    const closeBtn = createEl("button", {
      className: "gem-admin-icon-btn",
      attrs: { type: "button", "aria-label": UI_COPY.workspace.close },
    });
    closeBtn.appendChild(createIconSpan("close"));
    closeBtn.addEventListener("click", () => {
      void overlays?.close?.(ADMIN_USER_MODAL_OVERLAY_ID, "button");
    });
    head.appendChild(closeBtn);
    card.appendChild(head);

    const form = createEl("form", { className: "gem-admin-form" });

    const nameField = createEl("label", { className: "gem-admin-field" });
    nameField.appendChild(createEl("span", { className: "gem-admin-label", text: "Username" }));
    const nameInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "text",
        name: "username",
        maxlength: "100",
        required: true,
        autocomplete: "off",
      },
    });
    nameInput.value = editingUser?.username || "";
    nameField.appendChild(nameInput);
    form.appendChild(nameField);

    const pwField = createEl("label", { className: "gem-admin-field" });
    pwField.appendChild(
      createEl("span", {
        className: "gem-admin-label",
        text: isEdit ? "Reset password (leave blank to keep unchanged)" : "Sign-in password (at least 4 characters)",
      }),
    );
    const pwInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "password",
        name: "password",
        autocomplete: "new-password",
        placeholder: isEdit ? "Leave blank to keep the current password" : "Enter an initial sign-in password",
      },
    });
    pwInput.value = "";
    pwField.appendChild(pwInput);
    form.appendChild(pwField);

    const roleField = createEl("label", { className: "gem-admin-field" });
    roleField.appendChild(createEl("span", { className: "gem-admin-label", text: "Account role" }));
    const roleSelect = createEl("select", {
      className: "gem-admin-select",
      attrs: { name: "role" },
    });
    const optUser = createEl("option", { text: "Regular user (user)", attrs: { value: "user" } });
    const optAdmin = createEl("option", { text: "Admin (admin)", attrs: { value: "admin" } });
    roleSelect.appendChild(optUser);
    roleSelect.appendChild(optAdmin);
    roleSelect.value = editingUser?.role || "user";
    if (isSelf) roleSelect.disabled = true;
    roleField.appendChild(roleSelect);
    form.appendChild(roleField);

    const slotField = createEl("div", { className: "gem-admin-field" });
    slotField.appendChild(createEl("span", { className: "gem-admin-label", text: "Allowed workspaces (local and slave slots)" }));

    const initialTargets = new Set(
      Array.isArray(editingUser?.allowedSlots) && editingUser.allowedSlots.length > 0
        ? editingUser.allowedSlots.map((a) => String(a.target || "").trim()).filter(Boolean)
        : editingUser?.effectiveSlotTarget || editingUser?.slotId
          ? [String(editingUser.effectiveSlotTarget || editingUser.slotId).trim()]
          : [],
    );
    let selectedDefaultTarget =
      String(editingUser?.defaultSlotTarget || editingUser?.effectiveSlotTarget || editingUser?.slotId || "").trim();
    if (selectedDefaultTarget && !initialTargets.has(selectedDefaultTarget)) {
      selectedDefaultTarget = "";
    }
    if (!selectedDefaultTarget && initialTargets.size > 0) {
      selectedDefaultTarget = Array.from(initialTargets)[0];
    }

    const checklist = createEl("div", {
      className: "gem-admin-slot-checklist",
      attrs: { "data-slot-checklist": "true" },
    });
    const rowEntries = [];

    const syncDefaultPills = () => {
      const checkedTargets = rowEntries.filter((e) => e.checkbox.checked).map((e) => e.target);
      if (checkedTargets.length === 0) {
        selectedDefaultTarget = "";
      } else if (!checkedTargets.includes(selectedDefaultTarget)) {
        selectedDefaultTarget = checkedTargets[0];
      }
      for (const entry of rowEntries) {
        const isChecked = Boolean(entry.checkbox.checked);
        const isDef = isChecked && entry.target === selectedDefaultTarget;
        entry.rowEl.className = isChecked
          ? "gem-admin-slot-check-row is-checked"
          : "gem-admin-slot-check-row";
        entry.defaultBtn.disabled = !isChecked;
        entry.defaultBtn.className = isDef
          ? "gem-admin-default-pill is-active"
          : "gem-admin-default-pill";
        entry.defaultBtn.setAttribute("aria-checked", isDef ? "true" : "false");
      }
    };

    const appendSlotCheckRow = ({ target, name, status }) => {
      const rowEl = createEl("div", {
        className: "gem-admin-slot-check-row",
        attrs: { "data-slot-target": target },
      });
      const labelEl = createEl("label", { className: "gem-admin-slot-check-label" });
      const checkbox = createEl("input", {
        attrs: { type: "checkbox", name: "allowedSlots", value: target },
      });
      checkbox.checked = initialTargets.has(target);
      const dot = createEl("span", {
        className: `gem-admin-slot-dot is-${status}`,
        attrs: { "data-slot-status": status, "aria-hidden": "true" },
      });
      const nameSpan = createEl("span", {
        className: "gem-admin-slot-name",
        text: name,
      });
      labelEl.appendChild(checkbox);
      labelEl.appendChild(dot);
      labelEl.appendChild(nameSpan);

      const defaultBtn = createEl("button", {
        className: "gem-admin-default-pill",
        text: "Default",
        attrs: {
          type: "button",
          role: "radio",
          "aria-checked": "false",
          "data-default-slot-btn": target,
        },
      });
      defaultBtn.addEventListener("click", (ev) => {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        if (!checkbox.checked) return;
        selectedDefaultTarget = target;
        syncDefaultPills();
      });
      checkbox.addEventListener("change", () => {
        if (checkbox.checked && !selectedDefaultTarget) {
          selectedDefaultTarget = target;
        }
        syncDefaultPills();
      });

      rowEl.appendChild(labelEl);
      rowEl.appendChild(defaultBtn);
      checklist.appendChild(rowEl);
      rowEntries.push({ target, rowEl, checkbox, defaultBtn });
    };

    const enabledClusterNodes =
      currentNodeType === "master"
        ? clusterNodes.filter((n) => n.enabled && Array.isArray(n.remoteSlots) && n.remoteSlots.length > 0)
        : [];

    if (slots.length > 0) {
      checklist.appendChild(createEl("div", { className: "gem-admin-slot-group-label", text: "Local" }));
      for (const s of slots) {
        const st = !s.enabled ? "disabled" : s.googleSignedIn ? "ready" : "signin";
        appendSlotCheckRow({ target: s.id, name: s.name || s.id, status: st });
      }
    }
    for (const node of enabledClusterNodes) {
      checklist.appendChild(
        createEl("div", { className: "gem-admin-slot-group-label", text: `Node · ${node.name}` }),
      );
      for (const rs of node.remoteSlots) {
        const st =
          !node.enabled || rs.enabled === false
            ? "disabled"
            : String(node.status || "").toLowerCase() === "offline"
              ? "offline"
              : rs.googleSignedIn
                ? "ready"
                : "signin";
        appendSlotCheckRow({
          target: `node:${node.id}:${rs.slotId}`,
          name: rs.name || rs.slotId,
          status: st,
        });
      }
    }
    if (rowEntries.length === 0) {
      checklist.appendChild(createEl("div", { className: "gem-admin-slot-empty", text: "No slots available" }));
    }
    syncDefaultPills();
    slotField.appendChild(checklist);
    form.appendChild(slotField);

    const checkWrap = createEl("label", { className: "gem-admin-checkbox-row" });
    const enabledCheck = createEl("input", {
      attrs: { type: "checkbox", name: "enabled" },
    });
    enabledCheck.checked = editingUser ? Boolean(editingUser.enabled) : true;
    if (isSelf) enabledCheck.disabled = true;
    checkWrap.appendChild(enabledCheck);
    checkWrap.appendChild(createEl("span", { text: UI_COPY.workspace.enabled }));
    form.appendChild(checkWrap);

    const errBox = createEl("div", {
      className: "gem-admin-form-error",
      attrs: { "data-modal-error": "true", role: "alert" },
    });
    errBox.style.display = "none";
    form.appendChild(errBox);

    const actions = createEl("div", { className: "gem-admin-modal-actions" });
    const cancelBtn = createEl("button", {
      className: "gem-admin-btn is-secondary",
      text: UI_COPY.confirmToast.cancel,
      attrs: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => {
      void overlays?.close?.(ADMIN_USER_MODAL_OVERLAY_ID, "button");
    });
    const saveBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      text: UI_COPY.workspace.save,
      attrs: { type: "submit" },
    });
    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    form.appendChild(actions);

    form.addEventListener("submit", (ev) => {
      ev.preventDefault?.();
      const rawPw = pwInput.value;
      pwInput.value = "";
      const checkedTargets = rowEntries.filter((e) => e.checkbox.checked).map((e) => e.target);
      const defTarget = checkedTargets.includes(selectedDefaultTarget)
        ? selectedDefaultTarget
        : (checkedTargets[0] || "");
      void submitUserForm(
        {
          username: nameInput.value,
          password: rawPw,
          role: roleSelect.value,
          slotId: defTarget || null,
          allowedSlots: checkedTargets,
          defaultSlotTarget: defTarget || null,
          enabled: Boolean(enabledCheck.checked),
        },
        { userId: editingUser?.id || null },
      );
    });

    card.appendChild(form);
    backdrop.appendChild(card);
    return backdrop;
  }

  function renderErrorStrip(errState, onRetry) {
    const strip = createEl("div", {
      className: "gem-admin-error-strip",
      attrs: { role: "alert", "data-admin-error-strip": "true" },
    });
    const textWrap = createEl("div", { className: "gem-admin-error-copy" });
    textWrap.appendChild(createEl("strong", { text: errState.message }));
    if (errState.detail) {
      textWrap.appendChild(
        createEl("span", { className: "gem-admin-error-detail", text: errState.detail }),
      );
    }
    strip.appendChild(textWrap);
    const retryBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      text: UI_COPY.feedback.clickToRetry,
      attrs: { type: "button", "data-admin-action": "retry-tab" },
    });
    retryBtn.addEventListener("click", () => {
      void onRetry();
    });
    strip.appendChild(retryBtn);
    return strip;
  }

  function renderForbiddenView() {
    const wrap = createEl("section", {
      className: "gem-admin-forbidden-wrap",
      attrs: { "data-admin-forbidden": "true", role: "alert" },
    });
    const card = createEl("div", { className: "gem-admin-forbidden-card" });
    const iconBox = createEl("div", { className: "gem-admin-forbidden-icon" });
    iconBox.appendChild(createIconSpan("shield"));
    card.appendChild(iconBox);
    card.appendChild(
      createEl("h2", {
        className: "gem-admin-forbidden-title",
        text: ADMIN_EXTENDED_COPY.forbiddenTitle,
      }),
    );
    card.appendChild(
      createEl("p", {
        className: "gem-admin-forbidden-desc",
        text: ADMIN_EXTENDED_COPY.forbiddenDesc,
      }),
    );
    const backBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      text: UI_COPY.workspace.back,
      attrs: { type: "button", "data-admin-action": "back" },
    });
    backBtn.addEventListener("click", handleBackClick);
    card.appendChild(backBtn);
    wrap.appendChild(card);
    return wrap;
  }

  function renderOverviewTab() {
    const panel = createEl("div", {
      className: "gem-admin-panel",
      attrs: { "data-admin-panel": "overview" },
    });

    if (tabErrors.overview) {
      panel.appendChild(renderErrorStrip(tabErrors.overview, loadOverview));
    }

    const activeProbe = proxyProbe || overview?.proxy || null;
    const isProxyHealthy = Boolean(activeProbe?.ok);

    const banner = createEl("div", {
      className: `gem-admin-health-banner ${
        proxyProbeInFlight ? "is-checking" : activeProbe ? (isProxyHealthy ? "is-ok" : "is-error") : ""
      }`,
      attrs: { "data-admin-proxy-banner": "true" },
    });
    const bannerMain = createEl("div", { className: "gem-admin-health-main" });
    const badge = createEl("span", {
      className: `gem-admin-badge ${
        proxyProbeInFlight ? "is-amber" : activeProbe ? (isProxyHealthy ? "is-green" : "is-red") : "is-neutral"
      }`,
    });
    badge.appendChild(createEl("span", { className: "gem-admin-dot" }));
    badge.appendChild(
      createEl("span", {
        text: activeProbe
          ? activeProbe.statusLabel
          : loadingTabs.overview
            ? "Checking..."
            : UI_COPY.admin.statusAbnormal,
      }),
    );
    bannerMain.appendChild(badge);
    bannerMain.appendChild(
      createEl("span", {
        className: "gem-admin-health-msg",
        text: activeProbe
          ? activeProbe.message
          : "Reading local 10808 pure-streaming relay channel status...",
      }),
    );
    if (activeProbe && !activeProbe.ok && activeProbe.detail) {
      bannerMain.appendChild(
        createEl("span", { className: "gem-admin-health-detail", text: activeProbe.detail }),
      );
    }
    banner.appendChild(bannerMain);

    const probeBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      attrs: {
        type: "button",
        "data-admin-action": "test-proxy",
        disabled: proxyProbeInFlight,
      },
    });
    probeBtn.appendChild(createIconSpan("bolt"));
    probeBtn.appendChild(createEl("span", { text: UI_COPY.admin.testProxy10808 }));
    probeBtn.addEventListener("click", () => {
      void testProxy10808();
    });
    banner.appendChild(probeBtn);
    panel.appendChild(banner);

    const kpiGrid = createEl("div", { className: "gem-admin-kpi-grid" });
    const kpis = [
      {
        label: "Service & 10808 channel",
        value: activeProbe ? activeProbe.statusLabel : "—",
        sub: `${overview?.proxyUrl || relay?.defaultProxy || DEFAULT_LOCAL_PROXY} · ${LOCKED_RELAY_MODE}`,
        tone: activeProbe ? (isProxyHealthy ? "green" : "red") : "neutral",
      },
      {
        label: "Signed-in / online slots",
        value: `${overview?.signedInSlotsCount ?? slots.filter((s) => s.googleSignedIn).length} / ${overview?.slotsCount ?? slots.length}`,
        sub: `${overview?.enabledSlotsCount ?? slots.filter((s) => s.enabled).length} enabled · ${overview?.activeLoginsCount ?? slots.filter((s) => s.loginInProgress).length} signing in`,
        tone:
          (overview?.slotsCount ?? slots.length) > 0 &&
          (overview?.signedInSlotsCount ?? slots.filter((s) => s.googleSignedIn).length) > 0
            ? "green"
            : "amber",
      },
      {
        label: "Active streaming uploads",
        value: String(overview?.activeUploads ?? 0),
        sub: "Pure streaming, zero disk writes (O(1) memory backpressure)",
        tone: "neutral",
      },
      {
        label: "Queued tasks overview",
        value: String(overview?.queueDepth ?? 0),
        sub: `Enabled users ${overview?.enabledUsersCount ?? users.filter((u) => u.enabled).length} / ${overview?.usersCount ?? users.length}`,
        tone: (overview?.queueDepth ?? 0) > 0 ? "amber" : "neutral",
      },
      currentNodeType === "slave"
        ? {
            label: "Cluster (slave node)",
            value: `${overview?.cluster?.activeKeysCount ?? clusterKeys.filter((k) => k.enabled).length} key(s)`,
            sub: "Admin console only · waiting for a master node to connect with a key",
            tone: "amber",
          }
        : {
            label: "Cluster (slave node)",
            value: `${overview?.cluster?.onlineNodesCount ?? clusterNodes.filter((n) => n.enabled && n.status === "online").length} / ${overview?.cluster?.nodesCount ?? clusterNodes.length} online`,
            sub: `${overview?.cluster?.remoteSlotsCount ?? remoteSlots.length} remote slot(s) available`,
            tone: (overview?.cluster?.onlineNodesCount ?? 0) > 0 ? "green" : "neutral",
          },
    ];

    for (const kpi of kpis) {
      const card = createEl("div", { className: `gem-admin-kpi-card is-${kpi.tone}` });
      card.appendChild(createEl("div", { className: "gem-admin-kpi-label", text: kpi.label }));
      card.appendChild(createEl("div", { className: "gem-admin-kpi-value", text: kpi.value }));
      card.appendChild(createEl("div", { className: "gem-admin-kpi-sub", text: kpi.sub }));
      kpiGrid.appendChild(card);
    }
    panel.appendChild(kpiGrid);

    const unauthSlots = slots.filter((s) => s.enabled && !s.googleSignedIn);
    if (unauthSlots.length > 0) {
      const alertStrip = createEl("div", {
        className: "gem-admin-alert-strip",
        attrs: { "data-admin-unauth-guide": "true" },
      });
      const alertCopy = createEl("div", { className: "gem-admin-alert-copy" });
      alertCopy.appendChild(
        createEl("strong", {
          text: `Found ${unauthSlots.length} account slot(s) signed out or with expired sign-in; please guide them through verification soon`,
        }),
      );
      alertCopy.appendChild(
        createEl("span", {
          text: unauthSlots.map((s) => s.name).join(", "),
        }),
      );
      alertStrip.appendChild(alertCopy);

      const guideActions = createEl("div", { className: "gem-admin-alert-actions" });
      for (const s of unauthSlots) {
        const label = getSlotPrimaryLoginActionLabel(s);
        const btn = createEl("button", {
          className: "gem-admin-btn is-primary is-sm",
          text: `${s.name} · ${label}`,
          attrs: {
            type: "button",
            "data-admin-slot-guide": s.id,
            disabled: busySlotIds.has(s.id),
          },
        });
        btn.addEventListener("click", () => {
          if (s.loginInProgress) {
            void stopRemoteLogin(s.id);
          } else {
            void startRemoteLogin(s.id, { slotName: s.name });
          }
        });
        guideActions.appendChild(btn);
      }
      alertStrip.appendChild(guideActions);
      panel.appendChild(alertStrip);
    }

    return panel;
  }

  function renderSlotsTab() {
    const panel = createEl("div", {
      className: "gem-admin-panel",
      attrs: { "data-admin-panel": "slots" },
    });

    if (tabErrors.slots) {
      panel.appendChild(renderErrorStrip(tabErrors.slots, loadSlots));
    }

    const toolbar = createEl("div", { className: "gem-admin-toolbar" });
    toolbar.appendChild(
      createEl("div", {
        className: "gem-admin-section-title",
        text: `${UI_COPY.admin.slots} (${slots.length})`,
      }),
    );
    const barActions = createEl("div", { className: "gem-admin-toolbar-actions" });
    const refreshBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      attrs: { type: "button", disabled: loadingTabs.slots },
    });
    refreshBtn.appendChild(createIconSpan("refresh"));
    refreshBtn.appendChild(createEl("span", { text: UI_COPY.workspace.refreshNow }));
    refreshBtn.addEventListener("click", () => {
      void loadSlots();
    });
    const addBtn = createEl("button", {
      className: "gem-admin-btn is-primary is-sm",
      attrs: { type: "button", "data-admin-action": "create-slot" },
    });
    addBtn.appendChild(createIconSpan("plus"));
    addBtn.appendChild(createEl("span", { text: ADMIN_EXTENDED_COPY.createSlot }));
    addBtn.addEventListener("click", () => openSlotModal(null));
    barActions.appendChild(refreshBtn);
    barActions.appendChild(addBtn);
    toolbar.appendChild(barActions);
    panel.appendChild(toolbar);

    const boundMap = buildSlotBoundUsersMap(users);
    const grid = createEl("div", { className: "gem-admin-slot-grid" });

    if (slots.length === 0) {
      grid.appendChild(
        createEl("div", {
          className: "gem-admin-empty-box",
          text: loadingTabs.slots ? "Loading account slots..." : "No account slots yet; click 'New slot' to add one.",
        }),
      );
    }

    for (const slot of slots) {
      const card = createEl("article", {
        className: "gem-admin-slot-card",
        attrs: { "data-slot-id": slot.id },
      });

      const head = createEl("div", { className: "gem-admin-slot-head" });
      const titleWrap = createEl("div", { className: "gem-admin-slot-title-wrap" });
      titleWrap.appendChild(createEl("h3", { className: "gem-admin-slot-name", text: slot.name }));
      titleWrap.appendChild(createEl("code", { className: "gem-admin-code-chip", text: slot.id }));
      head.appendChild(titleWrap);

      const badges = createEl("div", { className: "gem-admin-badge-group" });
      const tierText = accountTierLabel(slot.tier || slot.accountTier || "");
      if (tierText) {
        badges.appendChild(
          createEl("span", {
            className: "gem-admin-badge gem-ws-popover-tier-badge",
            attrs: { "data-account-tier": tierText.toLowerCase() },
            text: tierText,
          }),
        );
      }
      const loginBadge = createEl("span", {
        className: `gem-admin-badge ${
          slot.loginInProgress ? "is-amber" : slot.googleSignedIn ? "is-green" : "is-red"
        }`,
        attrs: { "data-slot-login-badge": slot.id },
      });
      loginBadge.appendChild(
        createEl("span", {
          className: `gem-admin-dot ${slot.loginInProgress ? "is-pulse" : ""}`,
        }),
      );
      loginBadge.appendChild(
        createEl("span", {
          text: slot.loginInProgress
            ? "Remote login in progress"
            : slot.googleSignedIn
              ? UI_COPY.admin.loggedIn
              : UI_COPY.admin.notLoggedIn,
        }),
      );
      badges.appendChild(loginBadge);

      badges.appendChild(
        createEl("span", {
          className: `gem-admin-badge ${slot.enabled ? "is-neutral" : "is-red"}`,
          text: slot.enabled ? UI_COPY.workspace.enabled : UI_COPY.workspace.disabled,
        }),
      );
      head.appendChild(badges);
      card.appendChild(head);

      const metaList = createEl("div", { className: "gem-admin-slot-meta" });
      metaList.appendChild(
        createEl("div", {
          className: "gem-admin-meta-item",
          text: `Queued tasks: ${slot.queueDepth} · Proxy channel: ${slot.effectiveProxy}`,
        }),
      );
      if (slot.googleAccount) {
        metaList.appendChild(
          createEl("div", {
            className: "gem-admin-meta-item",
            text: `Signed-in account: ${slot.googleAccount}`,
          }),
        );
      }
      if (slot.lastError) {
        metaList.appendChild(
          createEl("div", {
            className: "gem-admin-meta-item is-error",
            text: `Diagnostic: ${slot.lastError}`,
          }),
        );
      }

      const boundUsers = boundMap.get(slot.id) || [];
      const boundRow = createEl("div", { className: "gem-admin-bound-users" });
      boundRow.appendChild(
        createEl("span", {
          className: "gem-admin-bound-label",
          text: `Bound users (${boundUsers.length || slot.boundUsersCount}):`,
        }),
      );
      if (boundUsers.length > 0) {
        for (const u of boundUsers) {
          boundRow.appendChild(
            createEl("span", {
              className: `gem-admin-user-chip ${u.enabled ? "" : "is-disabled"}`,
              text: `${u.username}${u.role === "admin" ? " (admin)" : ""}`,
            }),
          );
        }
      } else {
        boundRow.appendChild(
          createEl("span", { className: "gem-admin-muted", text: "No bound members" }),
        );
      }
      metaList.appendChild(boundRow);
      card.appendChild(metaList);

      const actions = createEl("div", { className: "gem-admin-slot-actions" });
      const primaryLabel = getSlotPrimaryLoginActionLabel(slot);
      const isBusy = busySlotIds.has(slot.id);

      const loginBtn = createEl("button", {
        className: `gem-admin-btn is-sm ${slot.loginInProgress ? "is-amber" : "is-primary"}`,
        attrs: {
          type: "button",
          "data-admin-slot-login": slot.id,
          disabled: isBusy || !slot.enabled,
        },
      });
      loginBtn.appendChild(createIconSpan(slot.loginInProgress ? "stop" : "monitor"));
      loginBtn.appendChild(createEl("span", { text: primaryLabel }));
      loginBtn.addEventListener("click", () => {
        if (slot.loginInProgress) {
          void stopRemoteLogin(slot.id);
        } else {
          void startRemoteLogin(slot.id, { slotName: slot.name });
        }
      });
      actions.appendChild(loginBtn);

      const editBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        attrs: { type: "button", "data-admin-slot-edit": slot.id, disabled: isBusy },
      });
      editBtn.appendChild(createIconSpan("pencil"));
      editBtn.appendChild(createEl("span", { text: UI_COPY.workspace.edit }));
      editBtn.addEventListener("click", () => openSlotModal(slot));
      actions.appendChild(editBtn);

      const resetBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        attrs: { type: "button", "data-admin-slot-reset": slot.id, disabled: isBusy },
      });
      resetBtn.appendChild(createIconSpan("redo"));
      resetBtn.appendChild(createEl("span", { text: ADMIN_EXTENDED_COPY.resetLoginState }));
      resetBtn.addEventListener("click", () => {
        void resetSlotLogin(slot.id);
      });
      actions.appendChild(resetBtn);

      const deleteBtn = createEl("button", {
        className: "gem-admin-btn is-danger is-sm",
        attrs: { type: "button", "data-admin-slot-delete": slot.id, disabled: isBusy },
      });
      deleteBtn.appendChild(createIconSpan("trash"));
      deleteBtn.appendChild(createEl("span", { text: "Delete slot" }));
      deleteBtn.addEventListener("click", () => {
        void deleteSlot(slot.id);
      });
      actions.appendChild(deleteBtn);

      card.appendChild(actions);
      grid.appendChild(card);
    }

    panel.appendChild(grid);
    return panel;
  }

  function renderUsersTab() {
    const panel = createEl("div", {
      className: "gem-admin-panel",
      attrs: { "data-admin-panel": "users" },
    });

    if (tabErrors.users) {
      panel.appendChild(renderErrorStrip(tabErrors.users, loadUsers));
    }

    const toolbar = createEl("div", { className: "gem-admin-toolbar" });
    toolbar.appendChild(
      createEl("div", {
        className: "gem-admin-section-title",
        text: `${UI_COPY.admin.users} (${users.length})`,
      }),
    );
    const barActions = createEl("div", { className: "gem-admin-toolbar-actions" });
    const refreshBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      attrs: { type: "button", disabled: loadingTabs.users },
    });
    refreshBtn.appendChild(createIconSpan("refresh"));
    refreshBtn.appendChild(createEl("span", { text: UI_COPY.workspace.refreshNow }));
    refreshBtn.addEventListener("click", () => {
      void loadUsers();
    });
    const addBtn = createEl("button", {
      className: "gem-admin-btn is-primary is-sm",
      attrs: { type: "button", "data-admin-action": "create-user" },
    });
    addBtn.appendChild(createIconSpan("plus"));
    addBtn.appendChild(createEl("span", { text: ADMIN_EXTENDED_COPY.createUser }));
    addBtn.addEventListener("click", () => openUserModal(null));
    barActions.appendChild(refreshBtn);
    barActions.appendChild(addBtn);
    toolbar.appendChild(barActions);
    panel.appendChild(toolbar);

    const tableWrap = createEl("div", { className: "gem-admin-table-wrap" });
    const table = createEl("table", { className: "gem-admin-table" });

    const thead = createEl("thead");
    const headRow = createEl("tr");
    for (const label of ["Username", "Role", "Bound slot", "Status", "Actions"]) {
      headRow.appendChild(createEl("th", { text: label }));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = createEl("tbody");
    const currentId = getCurrentUserId();

    if (users.length === 0) {
      const emptyTr = createEl("tr");
      const emptyTd = createEl("td", {
        className: "gem-admin-table-empty",
        text: loadingTabs.users ? "Loading user list..." : "No user records",
        attrs: { colspan: "5" },
      });
      emptyTr.appendChild(emptyTd);
      tbody.appendChild(emptyTr);
    }

    for (const user of users) {
      const isSelf = user.id === currentId;
      const isBusy = busyUserIds.has(user.id);
      const tr = createEl("tr", { attrs: { "data-user-id": user.id } });

      const tdName = createEl("td", { attrs: { "data-label": "Username" } });
      tdName.appendChild(createEl("strong", { text: user.username }));
      if (isSelf) {
        tdName.appendChild(
          createEl("span", { className: "gem-admin-self-tag", text: "Current account" }),
        );
      }
      tr.appendChild(tdName);

      const tdRole = createEl("td", { attrs: { "data-label": "Role" } });
      tdRole.appendChild(
        createEl("span", {
          className: `gem-admin-badge ${user.role === "admin" ? "is-amber" : "is-neutral"}`,
          text: user.role === "admin" ? "Admin" : "Regular user",
        }),
      );
      tr.appendChild(tdRole);

      const tdSlot = createEl("td", {
        attrs: { "data-label": "Bound slot" },
      });
      const userAllowed = Array.isArray(user.allowedSlots) ? user.allowedSlots : [];
      const defaultAllowed = userAllowed.find((a) => a.isDefault) || userAllowed[0] || null;
      const extraAllowed = defaultAllowed
        ? userAllowed.filter((a) => a.target !== defaultAllowed.target)
        : [];
      if (user.isRemoteSlot) {
        tdSlot.appendChild(
          createEl("span", {
            className: "gem-admin-badge is-amber",
            text: `Slave node · ${user.nodeName || user.remoteNodeId}`,
          }),
        );
        tdSlot.appendChild(
          createEl("span", {
            className: "gem-admin-remote-slot-label",
            text: ` ${user.slotName || user.remoteSlotId}`,
          }),
        );
      } else {
        tdSlot.appendChild(
          createEl("span", {
            text: defaultAllowed?.name || user.slotName || user.slotId || "Not bound",
          }),
        );
      }
      if (extraAllowed.length > 0) {
        const tooltip = extraAllowed
          .map((a) => (a.isRemote && a.nodeName ? `${a.name} (${a.nodeName})` : a.name))
          .join(", ");
        tdSlot.appendChild(
          createEl("span", {
            className: "gem-admin-badge is-neutral gem-admin-slot-more-pill",
            text: `+${extraAllowed.length}`,
            attrs: { title: tooltip, "data-extra-slots": String(extraAllowed.length) },
          }),
        );
      }
      tr.appendChild(tdSlot);

      const tdStatus = createEl("td", { attrs: { "data-label": "Status" } });
      tdStatus.appendChild(
        createEl("span", {
          className: `gem-admin-badge ${user.enabled ? "is-green" : "is-red"}`,
          text: user.enabled ? UI_COPY.workspace.enabled : UI_COPY.workspace.disabled,
        }),
      );
      tr.appendChild(tdStatus);

      const tdOps = createEl("td", {
        className: "gem-admin-table-actions",
        attrs: { "data-label": "Actions" },
      });

      const editBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        text: UI_COPY.workspace.edit,
        attrs: { type: "button", "data-admin-user-edit": user.id, disabled: isBusy },
      });
      editBtn.addEventListener("click", () => openUserModal(user));
      tdOps.appendChild(editBtn);

      const toggleBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        text: user.enabled ? "Disable" : "Enable",
        attrs: {
          type: "button",
          "data-admin-user-toggle": user.id,
          disabled: isBusy || isSelf,
        },
      });
      toggleBtn.addEventListener("click", () => {
        void toggleUserEnabled(user.id);
      });
      tdOps.appendChild(toggleBtn);

      const delBtn = createEl("button", {
        className: "gem-admin-btn is-danger is-sm",
        attrs: {
          type: "button",
          "data-admin-user-delete": user.id,
          disabled: isBusy || isSelf,
        },
      });
      delBtn.appendChild(createIconSpan("trash"));
      delBtn.appendChild(createEl("span", { text: "Delete" }));
      delBtn.addEventListener("click", () => {
        void deleteUser(user.id);
      });
      tdOps.appendChild(delBtn);

      tr.appendChild(tdOps);
      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    tableWrap.appendChild(table);
    panel.appendChild(tableWrap);
    return panel;
  }

  function renderRelayTab() {
    const panel = createEl("div", {
      className: "gem-admin-panel gem-admin-relay-grid",
      attrs: { "data-admin-panel": "relay" },
    });

    if (tabErrors.relay) {
      panel.appendChild(renderErrorStrip(tabErrors.relay, loadRelayConfig));
    }

    const cfg = relay || sanitizeRelayConfigForDisplay({});
    const draft =
      relayFormDraft && typeof relayFormDraft.proxyMode === "string"
        ? relayFormDraft
        : buildRelayDraftFromConfig(cfg);
    relayFormDraft = draft;
    const activeProxyMode = String(draft.proxyMode || "http").toLowerCase();

    // 1. Proxy & egress live health-check card
    const proxyCard = createEl("section", {
      className: "gem-admin-card gem-admin-proxy-card",
      attrs: { "data-admin-proxy-card": "true" },
    });
    const proxyHead = createEl("div", { className: "gem-admin-card-head" });
    proxyHead.appendChild(createEl("h3", { className: "gem-admin-card-title", text: "Proxy egress & end-to-end live health check" }));
    proxyHead.appendChild(
      createEl("span", {
        className: "gem-admin-badge is-green",
        text: activeProxyMode === "direct" ? "Direct egress (no proxy)" : `${activeProxyMode.toUpperCase()} proxy · ${cfg.defaultProxy}`,
      }),
    );
    proxyCard.appendChild(proxyHead);

    const probeRow = createEl("div", { className: "gem-admin-probe-row" });
    const testBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      attrs: {
        type: "button",
        "data-admin-action": "test-proxy",
        disabled: proxyProbeInFlight,
      },
    });
    testBtn.appendChild(createIconSpan("bolt"));
    testBtn.appendChild(
      createEl("span", {
        text: proxyProbeInFlight ? "Checking egress proxy connectivity..." : "Test current proxy connectivity",
      }),
    );
    testBtn.addEventListener("click", () => {
      void testProxy10808({ ...relayFormDraft });
    });
    probeRow.appendChild(testBtn);
    proxyCard.appendChild(probeRow);

    const activeProbe = proxyProbe || overview?.proxy || null;
    const probeBox = createEl("div", {
      className: `gem-admin-probe-result ${
        activeProbe ? (activeProbe.ok ? "is-ok" : "is-error") : "is-idle"
      }`,
      attrs: { "data-admin-probe-result": "true", role: "status" },
    });
    if (activeProbe) {
      probeBox.appendChild(
        createEl("span", {
          className: `gem-admin-badge ${activeProbe.ok ? "is-green" : "is-red"}`,
          text: activeProbe.statusLabel,
        }),
      );
      probeBox.appendChild(createEl("strong", { text: activeProbe.message }));
      if (!activeProbe.ok && activeProbe.detail) {
        probeBox.appendChild(
          createEl("span", { className: "gem-admin-probe-detail", text: activeProbe.detail }),
        );
      }
    } else {
      probeBox.appendChild(
        createEl("span", {
          className: "gem-admin-muted",
          text: "Click the button above to test connectivity and latency to the Google upstream in real time using the HTTP/HTTPS/SOCKS5h proxy below (or direct mode).",
        }),
      );
    }
    proxyCard.appendChild(probeBox);
    panel.appendChild(proxyCard);

    // 2. HTTP proxy & relay settings form (applies to both the shared browser and server-side streaming forwarding)
    const cfgCard = createEl("section", {
      className: "gem-admin-card",
      attrs: { "data-admin-relay-config-card": "true" },
    });
    cfgCard.appendChild(
      createEl("h3", { className: "gem-admin-card-title", text: "HTTP proxy & pure-streaming relay settings" }),
    );
    const metaChips = createEl("div", { className: "gem-admin-meta-chips" });
    metaChips.appendChild(
      createEl("span", { className: "gem-admin-code-chip", text: `Storage policy: ${cfg.storagePolicy}` }),
    );
    metaChips.appendChild(
      createEl("span", {
        className: "gem-admin-code-chip",
        text: `Media token TTL: ${Math.round(cfg.mediaTokenTtlMs / 60000)} min`,
      }),
    );
    metaChips.appendChild(
      createEl("span", {
        className: "gem-admin-code-chip",
        text: `Current chunk size: ${formatChunkSizeLabel(cfg.chunkSizeBytes)}`,
      }),
    );
    cfgCard.appendChild(metaChips);

    const cfgForm = createEl("form", {
      className: "gem-admin-form",
      attrs: { "data-admin-relay-form": "true" },
    });

    const modeField = createEl("label", { className: "gem-admin-field" });
    modeField.appendChild(
      createEl("span", { className: "gem-admin-label", text: "Egress proxy mode (applies to both the browser and server media/file forwarding)" }),
    );
    const modeSelect = createEl("select", {
      className: "gem-admin-input",
      attrs: { name: "proxyMode", "data-admin-proxy-mode": "true" },
    });
    const modeOpts = [
      { value: "direct", label: "Direct mode (default; uses this machine's own network)" },
      { value: "http", label: "HTTP proxy (IP + port + optional credentials)" },
      { value: "https", label: "HTTPS proxy" },
      { value: "socks5h", label: "SOCKS5h proxy (remote DNS resolution)" },
    ];
    for (const opt of modeOpts) {
      const optEl = createEl("option", { text: opt.label, attrs: { value: opt.value } });
      if (opt.value === draft.proxyMode) optEl.setAttribute("selected", "selected");
      modeSelect.appendChild(optEl);
    }
    modeSelect.value = draft.proxyMode;
    modeSelect.addEventListener("change", () => {
      relayFormDraft = { ...relayFormDraft, proxyMode: modeSelect.value };
      render();
    });
    modeField.appendChild(modeSelect);
    cfgForm.appendChild(modeField);

    if (draft.proxyMode !== "direct") {
      const hostField = createEl("label", { className: "gem-admin-field" });
      hostField.appendChild(createEl("span", { className: "gem-admin-label", text: "Proxy server IP / host" }));
      const hostInput = createEl("input", {
        className: "gem-admin-input",
        attrs: { type: "text", name: "proxyHost", placeholder: "e.g. 127.0.0.1 or proxy.example.com" },
      });
      hostInput.value = draft.proxyHost;
      hostInput.addEventListener("input", () => {
        relayFormDraft = { ...relayFormDraft, proxyHost: hostInput.value };
      });
      hostField.appendChild(hostInput);
      cfgForm.appendChild(hostField);

      const portField = createEl("label", { className: "gem-admin-field" });
      portField.appendChild(createEl("span", { className: "gem-admin-label", text: "Proxy port (1 - 65535)" }));
      const portInput = createEl("input", {
        className: "gem-admin-input",
        attrs: { type: "number", name: "proxyPort", min: "1", max: "65535", placeholder: "e.g. 8080" },
      });
      portInput.value = draft.proxyPort;
      portInput.addEventListener("input", () => {
        relayFormDraft = { ...relayFormDraft, proxyPort: portInput.value };
      });
      portField.appendChild(portInput);
      cfgForm.appendChild(portField);

      const userField = createEl("label", { className: "gem-admin-field" });
      userField.appendChild(
        createEl("span", { className: "gem-admin-label", text: "Proxy username (optional; leave blank if no auth)" }),
      );
      const userInput = createEl("input", {
        className: "gem-admin-input",
        attrs: { type: "text", name: "proxyUsername", autocomplete: "off", placeholder: "Leave blank if no account auth" },
      });
      userInput.value = draft.proxyUsername;
      userInput.addEventListener("input", () => {
        relayFormDraft = { ...relayFormDraft, proxyUsername: userInput.value };
      });
      userField.appendChild(userInput);
      cfgForm.appendChild(userField);

      const passField = createEl("label", { className: "gem-admin-field" });
      passField.appendChild(
        createEl("span", {
          className: "gem-admin-label",
          text: draft.hasPassword
            ? "Proxy password (saved encrypted; leave blank to keep, or enter a new one to replace)"
            : "Proxy password (optional; leave blank if no auth)",
        }),
      );
      const passInput = createEl("input", {
        className: "gem-admin-input",
        attrs: {
          type: "password",
          name: "proxyPassword",
          autocomplete: "new-password",
          placeholder: draft.hasPassword ? "•••••••• (leave blank to keep current password)" : "Leave blank if no password auth",
        },
      });
      passInput.value = draft.proxyPassword;
      passInput.addEventListener("input", () => {
        relayFormDraft = { ...relayFormDraft, proxyPassword: passInput.value };
      });
      passField.appendChild(passInput);
      cfgForm.appendChild(passField);

      if (draft.hasPassword) {
        const clearWrap = createEl("label", { className: "gem-admin-checkbox-row" });
        const clearCheck = createEl("input", {
          attrs: { type: "checkbox", name: "clearProxyPassword" },
        });
        clearCheck.checked = Boolean(draft.clearProxyPassword);
        clearCheck.addEventListener("change", () => {
          relayFormDraft = { ...relayFormDraft, clearProxyPassword: Boolean(clearCheck.checked) };
        });
        clearWrap.appendChild(clearCheck);
        clearWrap.appendChild(createEl("span", { text: "Clear the saved proxy password (switch to passwordless connection)" }));
        cfgForm.appendChild(clearWrap);
      }
    }

    const domainField = createEl("label", { className: "gem-admin-field" });
    domainField.appendChild(createEl("span", { className: "gem-admin-label", text: "Public access domain" }));
    const domainInput = createEl("input", {
      className: "gem-admin-input",
      attrs: { type: "text", name: "siteDomain", placeholder: "e.g. gemini.example.com" },
    });
    domainInput.value = draft.siteDomain;
    domainInput.addEventListener("input", () => {
      relayFormDraft = { ...relayFormDraft, siteDomain: domainInput.value };
    });
    domainField.appendChild(domainInput);
    cfgForm.appendChild(domainField);

    const chunkField = createEl("label", { className: "gem-admin-field" });
    chunkField.appendChild(
      createEl("span", { className: "gem-admin-label", text: "Streaming chunk size (bytes, 1 MiB - 64 MiB)" }),
    );
    const chunkInput = createEl("input", {
      className: "gem-admin-input",
      attrs: {
        type: "number",
        name: "chunkSizeBytes",
        min: String(MIN_CHUNK_SIZE_BYTES),
        max: String(MAX_CHUNK_SIZE_BYTES),
        step: String(1024 * 1024),
      },
    });
    chunkInput.value = draft.chunkSizeBytes;
    chunkInput.addEventListener("input", () => {
      relayFormDraft = { ...relayFormDraft, chunkSizeBytes: chunkInput.value };
    });
    chunkField.appendChild(chunkInput);
    cfgForm.appendChild(chunkField);

    if (relayFormError) {
      cfgForm.appendChild(
        createEl("div", {
          className: "gem-admin-form-error",
          text: relayFormError,
          attrs: { role: "alert" },
        }),
      );
    }

    const saveBtn = createEl("button", {
      className: "gem-admin-btn is-primary",
      text: "Save proxy & relay settings (applies immediately)",
      attrs: { type: "submit", "data-admin-action": "save-relay-config", disabled: relaySaving },
    });
    cfgForm.appendChild(saveBtn);

    cfgForm.addEventListener("submit", (ev) => {
      ev.preventDefault?.();
      const d = relayFormDraft || draft;
      const submitPayload = {
        proxyMode: d.proxyMode,
        ...(d.proxyMode !== "direct"
          ? {
              proxyHost: d.proxyHost,
              proxyPort: d.proxyPort,
              proxyUsername: d.proxyUsername,
              ...(d.proxyPassword ? { proxyPassword: d.proxyPassword } : {}),
              ...(d.clearProxyPassword ? { clearProxyPassword: true } : {}),
              keepExistingProxyPassword: !d.clearProxyPassword && !d.proxyPassword,
            }
          : {}),
        siteDomain: domainInput.value,
        chunkSizeBytes: Number(chunkInput.value),
      };
      void saveRelayConfig(submitPayload);
    });

    cfgCard.appendChild(cfgForm);
    panel.appendChild(cfgCard);

    // 3. Relay key masked display & safe rotation card
    const secretCard = createEl("section", {
      className: "gem-admin-card gem-admin-secret-card",
      attrs: { "data-admin-secret-card": "true" },
    });
    secretCard.appendChild(
      createEl("h3", { className: "gem-admin-card-title", text: "Relay signing key protection" }),
    );

    const secretRow = createEl("div", { className: "gem-admin-secret-row" });
    secretRow.appendChild(
      createEl("code", {
        className: "gem-admin-secret-code",
        text: cfg.relaySecretMasked,
        attrs: { "data-admin-secret-masked": "true" },
      }),
    );
    if (cfg.relaySecretFingerprint) {
      secretRow.appendChild(
        createEl("span", {
          className: "gem-admin-code-chip",
          text: `Fingerprint: ${cfg.relaySecretFingerprint}`,
        }),
      );
    }
    if (cfg.relaySecretRotatedAt) {
      secretRow.appendChild(
        createEl("span", {
          className: "gem-admin-muted",
          text: `Last rotated: ${formatDateTimeShort(cfg.relaySecretRotatedAt)}`,
        }),
      );
    }
    secretCard.appendChild(secretRow);

    const noticeBox = createEl("div", {
      className: "gem-admin-security-notice",
      attrs: { "data-admin-security-notice": "true" },
    });
    noticeBox.appendChild(createIconSpan("shield"));
    noticeBox.appendChild(createEl("span", { text: cfg.securityNotice }));
    secretCard.appendChild(noticeBox);

    const rotateBtn = createEl("button", {
      className: "gem-admin-btn is-danger",
      attrs: {
        type: "button",
        "data-admin-action": "rotate-secret",
        disabled: relayRotating,
      },
    });
    rotateBtn.appendChild(createIconSpan("redo"));
    rotateBtn.appendChild(createEl("span", { text: UI_COPY.admin.rotateSecret }));
    rotateBtn.addEventListener("click", () => {
      void rotateRelaySecret();
    });
    secretCard.appendChild(rotateBtn);
    panel.appendChild(secretCard);

    return panel;
  }

  function renderClusterTab() {
    const panel = createEl("div", {
      className: "gem-admin-panel",
      attrs: { "data-admin-panel": "cluster" },
    });

    if (tabErrors.cluster) {
      panel.appendChild(renderErrorStrip(tabErrors.cluster, loadCluster));
    }

    if (currentNodeType === "slave") {
      // ===== SLAVE MODE: CONNECTION KEY MANAGEMENT =====
      const introCard = createEl("section", { className: "gem-admin-card" });
      const introHead = createEl("div", { className: "gem-admin-card-head" });
      introHead.appendChild(createEl("h3", { className: "gem-admin-card-title", text: "Slave node connection keys (NODE_TYPE=slave)" }));
      introHead.appendChild(createEl("span", { className: "gem-admin-badge is-amber", text: "Slave mode · admin console only" }));
      introCard.appendChild(introHead);
      introCard.appendChild(
        createEl("p", {
          className: "gem-admin-muted",
          text: "This node runs in slave mode (no direct chat frontend). Generate a connection key here, then go to the master node's admin console under 'Cluster -> Add slave node' and enter this machine's IP / port and the key below to join this machine's Google account slots to the master cluster.",
        }),
      );

      const createForm = createEl("form", { className: "gem-admin-inline-create-row" });
      const nameInput = createEl("input", {
        className: "gem-admin-input",
        attrs: { type: "text", name: "keyName", maxlength: "64", placeholder: "Label, e.g. Beijing-master-01 (optional)" },
      });
      const createBtn = createEl("button", {
        className: "gem-admin-btn is-primary",
        attrs: { type: "submit", "data-admin-action": "create-cluster-key" },
      });
      createBtn.appendChild(createIconSpan("plus"));
      createBtn.appendChild(createEl("span", { text: "Generate new connection key" }));
      createForm.appendChild(nameInput);
      createForm.appendChild(createBtn);
      createForm.addEventListener("submit", (ev) => {
        ev.preventDefault?.();
        const keyName = nameInput.value.trim();
        nameInput.value = "";
        void createSlaveClusterKey(keyName);
      });
      introCard.appendChild(createForm);

      if (newlyCreatedPlainKey?.plainKey) {
        const revealBox = createEl("div", {
          className: "gem-admin-key-reveal-box",
          attrs: { "data-cluster-key-reveal": "true", role: "status" },
        });
        revealBox.appendChild(
          createEl("strong", {
            text: `Key "${newlyCreatedPlainKey.name}" generated (shown in plaintext only this once; copy it now):`,
          }),
        );
        const keyLine = createEl("div", { className: "gem-admin-key-reveal-row" });
        keyLine.appendChild(createEl("code", { className: "gem-admin-secret-code", text: newlyCreatedPlainKey.plainKey }));
        const copyBtn = createEl("button", {
          className: "gem-admin-btn is-primary is-sm",
          text: "Copy key",
          attrs: { type: "button" },
        });
        copyBtn.addEventListener("click", () => {
          const raw = newlyCreatedPlainKey?.plainKey || "";
          if (win?.navigator?.clipboard?.writeText) {
            void win.navigator.clipboard.writeText(raw).then(() => {
              overlays?.toast?.("Copied to clipboard", { type: "info" });
            });
          } else {
            overlays?.toast?.("Please select the key above and copy it manually", { type: "info" });
          }
        });
        const dismissBtn = createEl("button", {
          className: "gem-admin-btn is-secondary is-sm",
          text: "I have saved it",
          attrs: { type: "button" },
        });
        dismissBtn.addEventListener("click", () => {
          newlyCreatedPlainKey = null;
          render();
        });
        keyLine.appendChild(copyBtn);
        keyLine.appendChild(dismissBtn);
        revealBox.appendChild(keyLine);
        introCard.appendChild(revealBox);
      }

      panel.appendChild(introCard);

      const tableWrap = createEl("div", { className: "gem-admin-table-wrap" });
      const table = createEl("table", { className: "gem-admin-table" });
      const thead = createEl("thead");
      const hRow = createEl("tr");
      for (const col of ["Key name", "Key prefix", "Status", "Last used", "Created", "Actions"]) {
        hRow.appendChild(createEl("th", { text: col }));
      }
      thead.appendChild(hRow);
      table.appendChild(thead);

      const tbody = createEl("tbody");
      if (clusterKeys.length === 0) {
        const emptyTr = createEl("tr");
        emptyTr.appendChild(
          createEl("td", {
            className: "gem-admin-table-empty",
            text: loadingTabs.cluster ? "Loading connection keys..." : "No connection keys yet; click 'Generate new connection key' above to create one.",
            attrs: { colspan: "6" },
          }),
        );
        tbody.appendChild(emptyTr);
      }
      for (const k of clusterKeys) {
        const isBusy = busyClusterIds.has(k.id);
        const tr = createEl("tr", { attrs: { "data-cluster-key-id": k.id } });
        tr.appendChild(createEl("td", { text: k.name, attrs: { "data-label": "Key name" } }));
        const tdPrefix = createEl("td", { attrs: { "data-label": "Key prefix" } });
        tdPrefix.appendChild(createEl("code", { className: "gem-admin-code-chip", text: k.keyPrefix }));
        tr.appendChild(tdPrefix);

        const tdState = createEl("td", { attrs: { "data-label": "Status" } });
        tdState.appendChild(
          createEl("span", {
            className: `gem-admin-badge ${k.enabled ? "is-green" : "is-red"}`,
            text: k.enabled ? UI_COPY.workspace.enabled : UI_COPY.workspace.disabled,
          }),
        );
        tr.appendChild(tdState);
        tr.appendChild(createEl("td", { text: formatDateTimeShort(k.lastUsedAt), attrs: { "data-label": "Last used" } }));
        tr.appendChild(createEl("td", { text: formatDateTimeShort(k.createdAt), attrs: { "data-label": "Created" } }));

        const tdOps = createEl("td", { className: "gem-admin-table-actions", attrs: { "data-label": "Actions" } });
        const toggleBtn = createEl("button", {
          className: "gem-admin-btn is-secondary is-sm",
          text: k.enabled ? "Disable" : "Enable",
          attrs: { type: "button", disabled: isBusy },
        });
        toggleBtn.addEventListener("click", () => void toggleSlaveClusterKey(k));
        tdOps.appendChild(toggleBtn);

        const delBtn = createEl("button", {
          className: "gem-admin-btn is-danger is-sm",
          text: "Revoke & delete",
          attrs: { type: "button", disabled: isBusy },
        });
        delBtn.addEventListener("click", () => void deleteSlaveClusterKey(k));
        tdOps.appendChild(delBtn);

        tr.appendChild(tdOps);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      panel.appendChild(tableWrap);
      return panel;
    }

    // ===== MASTER MODE: SLAVE NODE REGISTRY & REMOTE SLOTS =====
    const toolbar = createEl("div", { className: "gem-admin-toolbar" });
    toolbar.appendChild(
      createEl("div", {
        className: "gem-admin-section-title",
        text: `Cluster · Slave node management (${clusterNodes.length} node(s) · ${remoteSlots.length} remote slot(s))`,
      }),
    );
    const barActions = createEl("div", { className: "gem-admin-toolbar-actions" });
    const refreshBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      attrs: { type: "button", disabled: loadingTabs.cluster },
    });
    refreshBtn.appendChild(createIconSpan("refresh"));
    refreshBtn.appendChild(createEl("span", { text: "Refresh node list" }));
    refreshBtn.addEventListener("click", () => void loadCluster());

    const addNodeBtn = createEl("button", {
      className: "gem-admin-btn is-primary is-sm",
      attrs: { type: "button", "data-admin-action": "add-cluster-node" },
    });
    addNodeBtn.appendChild(createIconSpan("plus"));
    addNodeBtn.appendChild(createEl("span", { text: "Add slave node" }));
    addNodeBtn.addEventListener("click", () => openNodeModal(null));
    barActions.appendChild(refreshBtn);
    barActions.appendChild(addNodeBtn);
    toolbar.appendChild(barActions);
    panel.appendChild(toolbar);

    if (clusterNodes.length === 0) {
      const emptyBox = createEl("div", { className: "gem-admin-empty-box" });
      emptyBox.appendChild(
        createEl("div", {
          text: loadingTabs.cluster
            ? "Loading slave node list..."
            : "No slave nodes connected yet. Start the container on another server with NODE_TYPE=slave, generate a connection key in that node's admin console, then click 'Add slave node' at the top right and enter its IP + port + key to manage and assign its account slots centrally.",
        }),
      );
      panel.appendChild(emptyBox);
      return panel;
    }

    const nodeList = createEl("div", { className: "gem-admin-cluster-list" });
    for (const node of clusterNodes) {
      const isBusy = busyClusterIds.has(node.id);
      const isOnline = Boolean(node.enabled && node.status === "online");
      const card = createEl("article", {
        className: "gem-admin-card gem-admin-cluster-card",
        attrs: { "data-cluster-node-id": node.id },
      });

      const head = createEl("div", { className: "gem-admin-slot-head" });
      const titleWrap = createEl("div", { className: "gem-admin-slot-title-wrap" });
      titleWrap.appendChild(createEl("h3", { className: "gem-admin-slot-name", text: node.name }));
      titleWrap.appendChild(createEl("code", { className: "gem-admin-code-chip", text: node.baseUrl }));
      head.appendChild(titleWrap);

      const badges = createEl("div", { className: "gem-admin-badge-group" });
      const statusBadge = createEl("span", {
        className: `gem-admin-badge ${!node.enabled ? "is-neutral" : isOnline ? "is-green" : "is-red"}`,
      });
      statusBadge.appendChild(createEl("span", { className: "gem-admin-dot" }));
      statusBadge.appendChild(
        createEl("span", {
          text: !node.enabled
            ? "Disabled"
            : isOnline
              ? `Online${node.latencyMs !== null ? ` · ${node.latencyMs}ms` : ""}`
              : "Offline / connection error",
        }),
      );
      badges.appendChild(statusBadge);
      badges.appendChild(
        createEl("span", {
          className: "gem-admin-badge is-neutral",
          text: `Slots ${node.onlineSlotCount}/${node.slotCount}`,
        }),
      );
      head.appendChild(badges);
      card.appendChild(head);

      const meta = createEl("div", { className: "gem-admin-slot-meta" });
      meta.appendChild(
        createEl("div", {
          className: "gem-admin-meta-item",
          text: `Connection key: ${node.apiKeyMasked || "****"} · Last synced: ${formatDateTimeShort(node.lastSeenAt)}`,
        }),
      );
      if (node.lastError) {
        meta.appendChild(
          createEl("div", {
            className: "gem-admin-meta-item is-error",
            text: `Connection diagnostic: ${node.lastError}`,
          }),
        );
      }
      card.appendChild(meta);

      const nodeActions = createEl("div", { className: "gem-admin-slot-actions" });
      const syncBtn = createEl("button", {
        className: "gem-admin-btn is-primary is-sm",
        attrs: { type: "button", disabled: isBusy },
      });
      syncBtn.appendChild(createIconSpan("refresh"));
      syncBtn.appendChild(createEl("span", { text: "Sync slots" }));
      syncBtn.addEventListener("click", () => void syncSingleClusterNode(node.id));
      nodeActions.appendChild(syncBtn);

      const addRemoteSlotBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        attrs: { type: "button", disabled: isBusy || !node.enabled },
      });
      addRemoteSlotBtn.appendChild(createIconSpan("plus"));
      addRemoteSlotBtn.appendChild(createEl("span", { text: "Add slot on slave node" }));
      addRemoteSlotBtn.addEventListener("click", () => void createSlotOnSlaveNode(node));
      nodeActions.appendChild(addRemoteSlotBtn);

      const editBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        text: "Edit",
        attrs: { type: "button", disabled: isBusy },
      });
      editBtn.addEventListener("click", () => openNodeModal(node));
      nodeActions.appendChild(editBtn);

      const toggleBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        text: node.enabled ? "Disable" : "Enable",
        attrs: { type: "button", disabled: isBusy },
      });
      toggleBtn.addEventListener("click", () => void toggleClusterNodeEnabled(node));
      nodeActions.appendChild(toggleBtn);

      const delBtn = createEl("button", {
        className: "gem-admin-btn is-danger is-sm",
        text: "Remove node",
        attrs: { type: "button", disabled: isBusy },
      });
      delBtn.addEventListener("click", () => void deleteClusterNodeById(node));
      nodeActions.appendChild(delBtn);

      card.appendChild(nodeActions);

      // Remote Slots sub-list
      const remoteList = Array.isArray(node.remoteSlots) ? node.remoteSlots : [];
      const slotsBox = createEl("div", { className: "gem-admin-remote-slots-box" });
      slotsBox.appendChild(
        createEl("div", {
          className: "gem-admin-remote-slots-title",
          text: `Google account slots on this slave node (${remoteList.length} - assignable to platform users directly in 'User management')`,
        }),
      );
      if (remoteList.length === 0) {
        slotsBox.appendChild(
          createEl("div", { className: "gem-admin-muted", text: "No slots found yet; click 'Sync slots' or 'Add slot on slave node'." }),
        );
      } else {
        for (const rs of remoteList) {
          const rsBusy = busyClusterIds.has(`${node.id}:${rs.slotId}`) || busySlotIds.has(`${node.id}:${rs.slotId}`);
          const row = createEl("div", { className: "gem-admin-remote-slot-row" });
          const left = createEl("div", { className: "gem-admin-remote-slot-info" });
          left.appendChild(createEl("strong", { text: rs.name }));
          left.appendChild(createEl("code", { className: "gem-admin-code-chip", text: rs.slotId }));
          left.appendChild(
            createEl("span", {
              className: `gem-admin-badge ${rs.googleSignedIn ? "is-green" : "is-red"}`,
              text: rs.googleSignedIn ? UI_COPY.admin.loggedIn : UI_COPY.admin.notLoggedIn,
            }),
          );
          if (rs.googleEmail) {
            left.appendChild(createEl("span", { className: "gem-admin-muted", text: rs.googleEmail }));
          }
          left.appendChild(
            createEl("span", { className: "gem-admin-muted", text: `Egress: ${rs.effectiveProxy || "direct"}` }),
          );
          row.appendChild(left);

          const right = createEl("div", { className: "gem-admin-remote-slot-ops" });
          const loginBtn = createEl("button", {
            className: "gem-admin-btn is-primary is-sm",
            attrs: { type: "button", disabled: rsBusy || !node.enabled },
          });
          loginBtn.appendChild(createIconSpan("monitor"));
          loginBtn.appendChild(createEl("span", { text: rs.googleSignedIn ? "Sign in again" : "Remote login" }));
          loginBtn.addEventListener("click", () => {
            void startRemoteLogin(rs.slotId, {
              slotName: `[${node.name}] ${rs.name}`,
              nodeId: node.id,
            });
          });
          right.appendChild(loginBtn);

          const resetBtn = createEl("button", {
            className: "gem-admin-btn is-danger is-sm",
            text: "Reset sign-in",
            attrs: { type: "button", disabled: rsBusy || !node.enabled },
          });
          resetBtn.addEventListener("click", () => void resetSlotOnSlaveNode(node, rs));
          right.appendChild(resetBtn);

          row.appendChild(right);
          slotsBox.appendChild(row);
        }
      }
      card.appendChild(slotsBox);
      nodeList.appendChild(card);
    }
    panel.appendChild(nodeList);
    return panel;
  }

  let shellEl = null;
  let shellNodeType = "";
  let bodyEl = null;
  const tabButtonsMap = new Map();
  let lastRenderedTab = null;

  function resetPersistentShell() {
    shellEl = null;
    shellNodeType = "";
    bodyEl = null;
    tabButtonsMap.clear();
    lastRenderedTab = null;
  }

  function isShellAttached() {
    if (!shellEl || !mountContainer) return false;
    if (typeof mountContainer.contains === "function") {
      return mountContainer.contains(shellEl);
    }
    const ch = mountContainer.children || mountContainer.childNodes || [];
    for (let i = 0; i < ch.length; i += 1) {
      if (ch[i] === shellEl) return true;
    }
    return false;
  }

  function buildPersistentShell() {
    clearNode(mountContainer);
    tabButtonsMap.clear();

    const shell = createEl("div", {
      className: `gem-admin-shell ${currentNodeType === "slave" ? "is-slave-mode" : ""}`,
      attrs: { "data-admin-console": "true", "data-node-type": currentNodeType },
    });

    const header = createEl("header", { className: "gem-admin-header" });
    const titleGroup = createEl("div", { className: "gem-admin-title-group" });
    if (currentNodeType !== "slave") {
      const backBtn = createEl("button", {
        className: "gem-admin-btn is-secondary is-sm",
        text: UI_COPY.workspace.back,
        attrs: { type: "button", "data-admin-action": "back" },
      });
      backBtn.addEventListener("click", handleBackClick);
      titleGroup.appendChild(backBtn);
    }

    const heading = createEl("div", { className: "gem-admin-heading" });
    heading.appendChild(createIconSpan("shield", "gem-admin-heading-icon"));
    heading.appendChild(
      createEl("h1", {
        className: "gem-admin-title",
        text: currentNodeType === "slave" ? "Slave node admin console" : UI_COPY.nav.adminConsole,
      }),
    );
    heading.appendChild(
      createEl("span", {
        className: `gem-admin-badge ${currentNodeType === "slave" ? "is-amber" : "is-green"}`,
        text: currentNodeType === "slave" ? "SLAVE · Admin only" : "MASTER · Master node",
      }),
    );
    titleGroup.appendChild(heading);
    header.appendChild(titleGroup);

    const headerActions = createEl("div", { className: "gem-admin-toolbar-actions" });
    const refreshAllBtn = createEl("button", {
      className: "gem-admin-btn is-secondary is-sm",
      attrs: { type: "button", "data-admin-action": "refresh-all" },
    });
    refreshAllBtn.appendChild(createIconSpan("refresh"));
    refreshAllBtn.appendChild(createEl("span", { text: UI_COPY.workspace.refreshNow }));
    refreshAllBtn.addEventListener("click", () => {
      void refreshActiveTab();
    });
    headerActions.appendChild(refreshAllBtn);

    if (currentNodeType === "slave" && typeof onLogout === "function") {
      const logoutBtn = createEl("button", {
        className: "gem-admin-btn is-danger is-sm",
        text: "Sign out",
        attrs: { type: "button", "data-admin-action": "slave-logout" },
      });
      logoutBtn.addEventListener("click", () => {
        onLogout();
      });
      headerActions.appendChild(logoutBtn);
    }

    header.appendChild(headerActions);
    shell.appendChild(header);

    const tabsNav = createEl("nav", {
      className: "gem-admin-tabs",
      attrs: { role: "tablist", "aria-label": UI_COPY.nav.adminConsole },
    });
    for (const tabKey of ALL_ADMIN_TABS) {
      const isActive = tabKey === activeTab;
      const tabBtn = createEl("button", {
        className: `gem-admin-tab ${isActive ? "is-active" : ""}`,
        text:
          tabKey === "cluster"
            ? currentNodeType === "slave"
              ? "Connection keys"
              : "Cluster"
            : EXTENDED_TAB_LABELS[tabKey],
        attrs: {
          type: "button",
          role: "tab",
          "aria-selected": isActive ? "true" : "false",
          "data-admin-tab": tabKey,
        },
      });
      tabBtn.addEventListener("click", () => {
        void setTab(tabKey);
      });
      tabButtonsMap.set(tabKey, tabBtn);
      tabsNav.appendChild(tabBtn);
    }
    shell.appendChild(tabsNav);

    const body = createEl("div", { className: "gem-admin-body" });
    shell.appendChild(body);
    mountContainer.appendChild(shell);

    shellEl = shell;
    shellNodeType = currentNodeType;
    bodyEl = body;
  }

  function render() {
    if (!mountContainer || !doc || typeof doc.createElement !== "function") return;

    if (!authorized || !isCurrentUserAdmin()) {
      resetPersistentShell();
      clearNode(mountContainer);
      mountContainer.appendChild(renderForbiddenView());
      return;
    }

    const prevScrollTop = typeof mountContainer.scrollTop === "number" ? mountContainer.scrollTop : 0;
    const needRebuildShell = !isShellAttached() || shellNodeType !== currentNodeType;
    if (needRebuildShell) {
      buildPersistentShell();
    }

    // Update tab active states in place without recreating header or tab bar (eliminates full-screen flicker!)
    for (const [tabKey, btn] of tabButtonsMap.entries()) {
      const isActive = tabKey === activeTab;
      btn.className = `gem-admin-tab ${isActive ? "is-active" : ""}`;
      btn.setAttribute("aria-selected", isActive ? "true" : "false");
    }

    const tabChanged = lastRenderedTab !== null && lastRenderedTab !== activeTab;
    let panel = null;
    if (activeTab === "overview") {
      panel = renderOverviewTab();
    } else if (activeTab === "slots") {
      panel = renderSlotsTab();
    } else if (activeTab === "cluster") {
      panel = renderClusterTab();
    } else if (activeTab === "users") {
      panel = renderUsersTab();
    } else if (activeTab === "relay") {
      panel = renderRelayTab();
    }

    if (bodyEl) {
      clearNode(bodyEl);
      if (panel) {
        if (tabChanged) {
          panel.className = `${panel.className || "gem-admin-panel"} gem-tab-enter`.trim();
        }
        bodyEl.appendChild(panel);
      }
    }
    lastRenderedTab = activeTab;
    if (typeof mountContainer.scrollTop === "number" && !tabChanged) {
      mountContainer.scrollTop = prevScrollTop;
    }
  }

  async function mount(containerEl = null) {
    if (destroyed) return { authorized: false };
    if (containerEl) mountContainer = containerEl;
    mounted = true;

    if (!unsubscribeStore && typeof store?.subscribe === "function") {
      unsubscribeStore = store.subscribe((nextState) => {
        if (destroyed || !mounted) return;
        const stillAdmin = isStrictAdminUser(nextState?.user);
        if (authorized && !stillAdmin) {
          revokeAccess("role_revoked");
        }
      });
    }

    if (!isCurrentUserAdmin()) {
      revokeAccess("forbidden");
      return { authorized: false };
    }

    authorized = true;
    attachCrossWindowSync();
    render();
    notifyStateChange();
    await refreshActiveTab();
    return { authorized: true };
  }

  function getState() {
    return Object.freeze({
      mounted,
      destroyed,
      authorized,
      nodeType: currentNodeType,
      activeTab,
      overview: overview ? { ...overview } : null,
      slots: slots.map((s) => ({ ...s })),
      users: users.map((u) => ({ ...u })),
      clusterKeys: clusterKeys.map((k) => ({ ...k })),
      clusterNodes: clusterNodes.map((n) => ({ ...n })),
      relay: relay ? { ...relay } : null,
      proxyProbe: proxyProbe ? { ...proxyProbe } : null,
      proxyProbeInFlight,
      relaySaving,
      relayRotating,
      loadingTabs: { ...loadingTabs },
      tabErrors: { ...tabErrors },
      slotModalOpen: Boolean(activeSlotModalEl || overlays?.has?.(ADMIN_SLOT_MODAL_OVERLAY_ID)),
      userModalOpen: Boolean(activeUserModalEl || overlays?.has?.(ADMIN_USER_MODAL_OVERLAY_ID)),
      nodeModalOpen: Boolean(activeNodeModalEl || overlays?.has?.(ADMIN_NODE_MODAL_OVERLAY_ID)),
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    mounted = false;
    closeSlotModal();
    closeUserModal();
    closeNodeModal();
    detachCrossWindowSync();
    if (typeof unsubscribeStore === "function") {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    clearAllInMemoryAdminData();
    resetPersistentShell();
    if (mountContainer) {
      clearNode(mountContainer);
    }
    notifyStateChange();
  }

  return {
    mount,
    setTab,
    refreshAll,
    refreshActiveTab,
    loadOverview,
    loadSlots,
    loadCluster,
    loadUsers,
    loadRelayConfig,
    testProxy10808,
    openSlotModal,
    closeSlotModal,
    submitSlotForm,
    openNodeModal,
    closeNodeModal,
    startRemoteLogin,
    stopRemoteLogin,
    resetSlotLogin,
    deleteSlot,
    openUserModal,
    closeUserModal,
    submitUserForm,
    toggleUserEnabled,
    deleteUser,
    saveRelayConfig,
    rotateRelaySecret,
    handleLoginCompleteEvent,
    getState,
    destroy,
  };
}
