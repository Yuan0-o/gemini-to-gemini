import crypto from "node:crypto";
import https from "node:https";
import net from "node:net";
import { getConfig, setConfig, getAllConfig } from "./db.mjs";
import {
  normalizeProxyUrl,
  isDirectProxy,
  maskProxyUrl,
  parseProxyFields,
  buildProxyUrlFromFields,
  createProxyAgent,
  proxyRequest,
} from "./proxy-net.mjs";

/**
 * Pure-streaming relay provider (M01):
 * - Uses direct native host networking by default (or user-configured HTTP/HTTPS/SOCKS5h proxy) with zero external Worker dependency.
 * - Enforces strict Google HTTPS domain allowlist & SSRF rejection.
 * - Issues & verifies AES-256-GCM short-lived media tokens (15 min TTL, user + slot + URL bound).
 * - Provides sanitized config DTO builder (never exposes plaintext relay_secret) and explicit secret rotation.
 * - Initializes Google resumable upload sessions strictly via the local 10808 proxy.
 */

export const RELAY_PROVIDER_LOCAL_10808 = "local-10808";
export const RELAY_MODE_LOCAL_10808 = "local-10808-stream";
export const DEFAULT_LOCAL_PROXY_URL = "direct";
export const MEDIA_TOKEN_TTL_MS = 15 * 60 * 1000;
export const GOOGLE_RESUMABLE_UPLOAD_URL = "https://push.clients6.google.com/upload/";
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;

export const ALLOWED_GOOGLE_ROOT_DOMAINS = Object.freeze([
  "google.com",
  "googleusercontent.com",
  "ggpht.com",
  "gstatic.com",
  "gvt1.com",
  "youtube.com",
  "ytimg.com",
  "googlevideo.com",
  "googleapis.com",
]);

export const RELAY_ERROR_CODES = Object.freeze([
  "PROXY_10808_ERROR",
  "SLOT_AUTH_EXPIRED",
  "MEDIA_TOKEN_EXPIRED",
  "ATTACHMENT_EXPIRED",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_BUSY",
  "UNSUPPORTED_FILE",
  "FORBIDDEN",
  "NOT_FOUND",
  "SHARED_SLOT_ADMIN_ONLY",
  "TASK_TOGGLE_UNVERIFIED",
  "SLOT_QUOTA_EXHAUSTED",
]);

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MEDIA_TOKEN_VERSION = 0x01;
const MEDIA_TOKEN_AAD = Buffer.from("gemini-media-token-v1", "utf8");
const ALLOWED_MEDIA_KINDS = new Set(["image", "video", "audio", "file"]);
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MIME_BASE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;
const MAX_INIT_RESPONSE_BYTES = 32 * 1024;
const MIN_CHUNK_SIZE_BYTES = 1024 * 1024;
const MAX_CHUNK_SIZE_BYTES = 64 * 1024 * 1024;
const DEFAULT_CHUNK_SIZE_BYTES = 16 * 1024 * 1024;

const defaultConfigStore = Object.freeze({
  getConfig,
  setConfig,
  getAllConfig,
});

function createAbortError(reason) {
  if (reason instanceof Error && (reason.name === "AbortError" || reason.code === "ABORT_ERR")) {
    return reason;
  }
  const err = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted");
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

export function createRelayError(status, code, message, cause = null) {
  const err = new Error(String(message || "Relay request failed"));
  err.status = Number.isInteger(status) ? status : 500;
  err.code = RELAY_ERROR_CODES.includes(code) ? code : "PROXY_10808_ERROR";
  if (cause !== null && cause !== undefined) {
    err.cause = cause;
  }
  return err;
}

export function getAllowedGoogleRootDomain(hostname) {
  if (typeof hostname !== "string") return null;
  const raw = hostname.trim().toLowerCase();
  if (!raw || raw.length > 253) return null;
  if (/[\s[\]\x00-\x1f\x7f]/.test(raw)) return null;
  if (raw.startsWith(".") || raw.endsWith(".") || raw.includes("..")) return null;

  const unbracketed = raw.replace(/^\[|\]$/g, "");
  if (net.isIP(unbracketed) !== 0) return null;

  if (
    raw === "localhost" ||
    raw.endsWith(".localhost") ||
    raw.endsWith(".local") ||
    raw.endsWith(".internal") ||
    raw.endsWith(".arpa")
  ) {
    return null;
  }

  const labels = raw.split(".");
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return null;
  }

  for (const root of ALLOWED_GOOGLE_ROOT_DOMAINS) {
    if (raw === root || raw.endsWith(`.${root}`)) {
      return root;
    }
  }
  return null;
}

export function isAllowedGoogleHost(hostname) {
  return getAllowedGoogleRootDomain(hostname) !== null;
}

export function isAllowedGoogleUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\t\x00-\x1f\x7f]/.test(trimmed)) return false;

  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return false;
  }

  if (u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== "443") return false;
  return isAllowedGoogleHost(u.hostname);
}

export function isAllowedGoogleDownloadUrl(rawUrl) {
  return isAllowedGoogleUrl(rawUrl);
}

export function isSameGoogleSite(hostA, hostB) {
  const rootA = getAllowedGoogleRootDomain(hostA);
  const rootB = getAllowedGoogleRootDomain(hostB);
  return Boolean(rootA && rootB && rootA === rootB);
}

export function sanitizeMediaFilename(filename, fallback = "media.bin") {
  const safeFallback = String(fallback || "media.bin").trim() || "media.bin";
  const raw = String(filename ?? "")
    .replace(/[\r\n\x00-\x1f\x7f]+/g, " ")
    .replace(/[/\\:"*?<>|]+/g, "_")
    .trim()
    .replace(/^\.+/, "")
    .trim();
  if (!raw) return safeFallback;
  return raw.slice(0, 255);
}

export function sanitizeMimeType(mimeType, fallback = "application/octet-stream") {
  const safeFallback = String(fallback || "application/octet-stream").trim() || "application/octet-stream";
  const raw = String(mimeType ?? "").trim();
  if (!raw || /[\r\n\x00-\x1f\x7f]/.test(raw)) return safeFallback;
  const base = raw.split(";")[0].trim().toLowerCase();
  if (!MIME_BASE_RE.test(base)) return safeFallback;
  return base;
}

export function getRelaySecretHex(store = defaultConfigStore) {
  const s = String(store?.getConfig?.("relay_secret", "") ?? "").trim();
  if (!HEX_64_RE.test(s)) {
    throw createRelayError(500, "FORBIDDEN", "The relay signing key is not configured or has an invalid format");
  }
  return s;
}

function resolveSecretKey(secretHex, store = defaultConfigStore) {
  const resolved = secretHex !== undefined && secretHex !== null ? String(secretHex).trim() : getRelaySecretHex(store);
  if (!HEX_64_RE.test(resolved)) {
    throw createRelayError(500, "FORBIDDEN", "The relay signing key must be a 64-character hexadecimal string");
  }
  return Buffer.from(resolved, "hex");
}

const ALLOWED_SLOT_KINDS = new Set(["media", "userAttachment", "generatedFile", "richCard"]);

export function inferSlotKindFromMediaId(mediaId = "", explicitSlotKind = "") {
  const explicit = String(explicitSlotKind ?? "").trim();
  if (ALLOWED_SLOT_KINDS.has(explicit)) return explicit;
  const mid = String(mediaId ?? "").trim();
  if (/^(?:upl|att)_/i.test(mid)) return "userAttachment";
  if (/^(?:gf|gfile)_/i.test(mid)) return "generatedFile";
  if (/^med_/i.test(mid)) return "media";
  return "";
}

export function canonicalGoogleMediaUrlKey(rawUrl = "") {
  const raw = String(rawUrl ?? "").trim();
  if (!raw || !/^https?:\/\//i.test(raw)) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    const host = parsed.hostname.toLowerCase();
    let pathname = parsed.pathname || "/";
    if (/^lh\d*\.googleusercontent\.com$/i.test(host)) {
      pathname = pathname.replace(/=[A-Za-z0-9_-]+$/, "");
    }
    return `${parsed.protocol}//${host}${pathname}`;
  } catch {
    return "";
  }
}

function parseNonNegIntClaim(v) {
  if (v === undefined || v === null || v === "") return -1;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

export function buildMediaStreamUrl(token, { download = false } = {}) {
  const encoded = encodeURIComponent(String(token || ""));
  return download ? `/api/gemini/media/${encoded}?download=1` : `/api/gemini/media/${encoded}`;
}

export function signMediaToken(params = {}) {
  const {
    userId,
    u,
    slotId,
    s,
    url,
    kind,
    k,
    filename,
    fn,
    mimeType,
    ct,
    ttlMs = MEDIA_TOKEN_TTL_MS,
    secretHex,
    nowMs = Date.now(),
    store = defaultConfigStore,
    cid,
    c,
    mediaId,
    mid,
    shared,
    sh,
    ownerUserId,
    ow,
    fallbackUrl,
    fb,
    slotKind,
    sk,
    turnIndex,
    ti,
    itemIndex,
    ii,
    kindOrdinal,
    ko,
  } = params || {};

  const resolvedUserId = String(userId ?? u ?? "").trim();
  const resolvedSlotId = String(slotId ?? s ?? "").trim();
  const resolvedUrl = String(url ?? "").trim();
  const resolvedKind = String(kind ?? k ?? "image").trim().toLowerCase();

  if (!resolvedUserId) {
    throw createRelayError(400, "FORBIDDEN", "Issuing a media token requires a user identifier");
  }
  if (!resolvedSlotId) {
    throw createRelayError(400, "FORBIDDEN", "Issuing a media token requires a slot identifier");
  }
  if (!isAllowedGoogleUrl(resolvedUrl)) {
    throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: media links may only be issued for trusted Google HTTPS domains");
  }
  if (!ALLOWED_MEDIA_KINDS.has(resolvedKind)) {
    throw createRelayError(400, "UNSUPPORTED_FILE", "Unsupported media type");
  }

  const numericTtl = Number(ttlMs);
  if (!Number.isFinite(numericTtl) || numericTtl <= 0) {
    throw createRelayError(400, "FORBIDDEN", "Invalid media token lifetime");
  }
  const effectiveTtlMs = Math.min(Math.max(Math.trunc(numericTtl), 1000), MEDIA_TOKEN_TTL_MS);
  const now = Number.isFinite(Number(nowMs)) ? Math.trunc(Number(nowMs)) : Date.now();
  const exp = now + effectiveTtlMs;

  const defaultFilename =
    resolvedKind === "video"
      ? "video.mp4"
      : resolvedKind === "audio"
        ? "audio.bin"
        : resolvedKind === "file"
          ? "file.bin"
          : "image.bin";
  const payload = {
    u: resolvedUserId,
    s: resolvedSlotId,
    url: resolvedUrl,
    k: resolvedKind,
    fn: sanitizeMediaFilename(filename ?? fn, defaultFilename),
    ct: sanitizeMimeType(mimeType ?? ct, "application/octet-stream"),
    exp,
  };
  // Cross-device / shared-read claims (all optional, backward compatible):
  // c = conversation id, mid = stable mediaId (asset-store lookup key),
  // sh = 1 only when issued for a validated internal share read (the relay
  // re-checks the share is still active before allowing cross-slot access),
  // ow = asset owner when the viewer is not the owner.
  const resolvedCid = String(cid ?? c ?? "").trim().replace(/^c_/, "").slice(0, 128);
  if (resolvedCid) payload.c = resolvedCid;
  const resolvedMediaId = String(mediaId ?? mid ?? "").trim().slice(0, 160);
  if (resolvedMediaId) payload.mid = resolvedMediaId;
  const resolvedSlotKind = inferSlotKindFromMediaId(resolvedMediaId, slotKind ?? sk ?? "");
  if (resolvedSlotKind) payload.sk = resolvedSlotKind;
  const resolvedTi = parseNonNegIntClaim(turnIndex ?? ti);
  if (resolvedTi >= 0) payload.ti = resolvedTi;
  const resolvedIi = parseNonNegIntClaim(itemIndex ?? ii);
  if (resolvedIi >= 0) payload.ii = resolvedIi;
  const resolvedKo = parseNonNegIntClaim(kindOrdinal ?? ko);
  if (resolvedKo >= 0) payload.ko = resolvedKo;
  if (shared === true || sh === 1 || sh === "1") payload.sh = 1;
  const resolvedOwner = String(ownerUserId ?? ow ?? "").trim().slice(0, 160);
  if (resolvedOwner && resolvedOwner !== resolvedUserId) payload.ow = resolvedOwner;
  const resolvedFallbackUrl = String(fallbackUrl ?? fb ?? "").trim();
  if (
    resolvedFallbackUrl &&
    resolvedFallbackUrl !== resolvedUrl &&
    isAllowedGoogleUrl(resolvedFallbackUrl)
  ) {
    payload.fb = resolvedFallbackUrl;
  }

  const key = resolveSecretKey(secretHex, store);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(MEDIA_TOKEN_AAD);
  const enc = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  const token = Buffer.concat([Buffer.from([MEDIA_TOKEN_VERSION]), iv, enc, tag]).toString("base64url");
  return {
    token,
    streamUrl: buildMediaStreamUrl(token),
    expiresAt: exp,
    // Normalized view matching verifyMediaToken's defaults; the wire
    // payload stays compact (claims omitted when absent).
    payload: {
      ...payload,
      c: payload.c || "",
      mid: payload.mid || "",
      sk: payload.sk || "",
      ti: Number.isInteger(payload.ti) ? payload.ti : -1,
      ii: Number.isInteger(payload.ii) ? payload.ii : -1,
      ko: Number.isInteger(payload.ko) ? payload.ko : -1,
      sh: payload.sh || 0,
      ow: payload.ow || "",
      fb: payload.fb || "",
    },
  };
}

export function verifyMediaToken(token, { secretHex, nowMs = Date.now(), store = defaultConfigStore } = {}) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{40,8192}$/.test(token)) {
    throw createRelayError(403, "FORBIDDEN", "Invalid media access token");
  }

  const raw = Buffer.from(token, "base64url");
  if (raw.length < 1 + 12 + 16 + 2 || raw.toString("base64url") !== token) {
    throw createRelayError(403, "FORBIDDEN", "Invalid media access token");
  }
  if (raw[0] !== MEDIA_TOKEN_VERSION) {
    throw createRelayError(403, "FORBIDDEN", "Unsupported media access token version");
  }

  const key = resolveSecretKey(secretHex, store);
  const iv = raw.subarray(1, 13);
  const tag = raw.subarray(raw.length - 16);
  const enc = raw.subarray(13, raw.length - 16);

  let plaintext;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(MEDIA_TOKEN_AAD);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    throw createRelayError(403, "FORBIDDEN", "Media access token signature verification failed");
  }

  let parsed;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw createRelayError(403, "FORBIDDEN", "Media access token payload is corrupted");
  }

  if (!parsed || typeof parsed !== "object") {
    throw createRelayError(403, "FORBIDDEN", "Invalid media access token payload");
  }

  const u = typeof parsed.u === "string" ? parsed.u.trim() : "";
  const s = typeof parsed.s === "string" ? parsed.s.trim() : "";
  const url = typeof parsed.url === "string" ? parsed.url.trim() : "";
  const k = typeof parsed.k === "string" ? parsed.k.trim().toLowerCase() : "";
  const exp = Number(parsed.exp);

  if (!u || !s || !url || !ALLOWED_MEDIA_KINDS.has(k) || !Number.isFinite(exp) || exp <= 0) {
    throw createRelayError(403, "FORBIDDEN", "Media access token fields are incomplete");
  }

  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (exp <= now) {
    throw createRelayError(410, "MEDIA_TOKEN_EXPIRED", "Media token expired. Fetching it again…");
  }

  if (!isAllowedGoogleUrl(url)) {
    throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the media target URL is not on the trusted Google HTTPS allowlist");
  }

  return {
    u,
    s,
    url,
    k,
    fn: sanitizeMediaFilename(parsed.fn, "media.bin"),
    ct: sanitizeMimeType(parsed.ct, "application/octet-stream"),
    exp,
    c: typeof parsed.c === "string" ? parsed.c.trim().replace(/^c_/, "").slice(0, 128) : "",
    mid: typeof parsed.mid === "string" ? parsed.mid.trim().slice(0, 160) : "",
    sk:
      typeof parsed.sk === "string" && ALLOWED_SLOT_KINDS.has(parsed.sk.trim())
        ? parsed.sk.trim()
        : "",
    ti: parseNonNegIntClaim(parsed.ti),
    ii: parseNonNegIntClaim(parsed.ii),
    ko: parseNonNegIntClaim(parsed.ko),
    sh: parsed.sh === 1 ? 1 : 0,
    ow: typeof parsed.ow === "string" ? parsed.ow.trim().slice(0, 160) : "",
    fb:
      typeof parsed.fb === "string" && isAllowedGoogleUrl(parsed.fb.trim())
        ? parsed.fb.trim()
        : "",
  };
}

export function maskSecret(secret) {
  const s = String(secret ?? "").trim();
  if (!s) return "";
  if (s.length < 12) return "********";
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

export function getSecretFingerprint(secret) {
  const s = String(secret ?? "").trim();
  if (!s) return "";
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);
}

function parseLegacyNodesSanitized(rawNodes) {
  let list = [];
  if (Array.isArray(rawNodes)) {
    list = rawNodes;
  } else if (typeof rawNodes === "string" && rawNodes.trim()) {
    try {
      const parsed = JSON.parse(rawNodes);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  return list
    .filter((n) => n && typeof n === "object")
    .map((n, i) => ({
      id: String(n.id || `legacy-${i + 1}`),
      name: String(n.name || `Legacy node #${i + 1}`),
      provider: String(n.provider || RELAY_PROVIDER_LOCAL_10808),
      baseUrl: String(n.baseUrl || "").trim().replace(/\/+$/, ""),
      enabled: Boolean(n.enabled),
      hasCustomSecret: Boolean(String(n.secret || "").trim()),
    }));
}

export function buildSanitizedRelayConfig(rawConfig = null, { store = defaultConfigStore, nodes = null } = {}) {
  const cfg = rawConfig && typeof rawConfig === "object" ? rawConfig : store.getAllConfig();
  const secret = String(cfg.relay_secret ?? "").trim();
  const rawChunk = Number(cfg.chunk_size_bytes);
  const chunkSizeBytes =
    Number.isInteger(rawChunk) && rawChunk >= MIN_CHUNK_SIZE_BYTES && rawChunk <= MAX_CHUNK_SIZE_BYTES
      ? rawChunk
      : DEFAULT_CHUNK_SIZE_BYTES;
  const legacyNodes = parseLegacyNodesSanitized(nodes !== null ? nodes : cfg.relay_nodes);

  const rawDefaultProxy = normalizeProxyUrl(cfg.default_proxy || DEFAULT_LOCAL_PROXY_URL);
  return {
    relayMode: RELAY_MODE_LOCAL_10808,
    relayProvider: RELAY_PROVIDER_LOCAL_10808,
    defaultProxy: maskProxyUrl(rawDefaultProxy),
    proxyConfig: parseProxyFields(rawDefaultProxy),
    siteDomain: String(cfg.site_domain || "").trim(),
    chunkSizeBytes,
    mediaTokenTtlMs: MEDIA_TOKEN_TTL_MS,
    storagePolicy: "zero-business-data-on-disk",
    externalWorkerRequired: false,
    relaySecretConfigured: HEX_64_RE.test(secret),
    relaySecretMasked: maskSecret(secret),
    relaySecretFingerprint: getSecretFingerprint(secret),
    relaySecretRotatedAt: cfg.relay_secret_rotated_at ? String(cfg.relay_secret_rotated_at) : null,
    securityNotice: "Security notice: the relay key is masked for protection. To change it, tap regenerate.",
    legacyNodes,
  };
}

export function updateRelayConfig(patch = {}, { store = defaultConfigStore } = {}) {
  if (!patch || typeof patch !== "object") {
    throw createRelayError(400, "FORBIDDEN", "Invalid configuration update request");
  }
  if (patch.relay_secret !== undefined || patch.relaySecret !== undefined) {
    throw createRelayError(400, "FORBIDDEN", "Changing the plaintext relay key through the configuration save endpoint is not allowed. Use the explicit key rotation feature.");
  }

  const prevStoredProxy = normalizeProxyUrl(store.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL));
  const hasStructuredProxy =
    patch.proxyMode !== undefined ||
    patch.proxy_mode !== undefined ||
    patch.proxyHost !== undefined ||
    patch.proxy_host !== undefined ||
    patch.proxyPort !== undefined ||
    patch.proxy_port !== undefined;

  if (hasStructuredProxy) {
    const mode = patch.proxyMode ?? patch.proxy_mode ?? "http";
    const host = patch.proxyHost ?? patch.proxy_host ?? "";
    const port = patch.proxyPort ?? patch.proxy_port ?? "";
    const username = patch.proxyUsername ?? patch.proxy_username ?? "";
    const password = patch.proxyPassword ?? patch.proxy_password ?? "";
    const clearPassword = Boolean(patch.clearProxyPassword ?? patch.clear_proxy_password ?? false);
    const keepExistingPassword = Boolean(
      patch.keepExistingProxyPassword ?? patch.keep_existing_proxy_password ?? (!clearPassword && !password)
    );
    let built;
    try {
      built = buildProxyUrlFromFields({
        mode,
        host,
        port,
        username,
        password,
        existingProxyUrl: prevStoredProxy,
        keepExistingPassword,
        clearPassword,
      });
    } catch (err) {
      throw createRelayError(400, "PROXY_10808_ERROR", err?.message || "Invalid proxy configuration");
    }
    store.setConfig("default_proxy", built);
  } else {
    const rawProxy = patch.default_proxy !== undefined ? patch.default_proxy : patch.defaultProxy;
    if (rawProxy !== undefined) {
      const normalized = normalizeProxyUrl(String(rawProxy).trim());
      if (isDirectProxy(normalized)) {
        store.setConfig("default_proxy", "direct");
      } else {
        let parsed;
        try {
          parsed = new URL(normalized);
        } catch {
          throw createRelayError(400, "PROXY_10808_ERROR", "Invalid proxy address format");
        }
        if (!["socks5h:", "http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
          throw createRelayError(400, "PROXY_10808_ERROR", "Only socks5h://, http://, https://, or direct proxy schemes are supported");
        }
        // Preserve existing stored password when caller re-submits masked "****" password for same host+port+user
        let finalProxy = normalized;
        if (parsed.password === "****" && !isDirectProxy(prevStoredProxy)) {
          try {
            const prev = new URL(prevStoredProxy);
            if (prev.host === parsed.host && prev.username === parsed.username && prev.password) {
              parsed.password = prev.password;
              finalProxy = parsed.toString().replace(/\/$/, "");
            }
          } catch {}
        }
        store.setConfig("default_proxy", finalProxy);
      }
    }
  }

  const rawDomain = patch.site_domain !== undefined ? patch.site_domain : patch.siteDomain;
  if (rawDomain !== undefined) {
    const domain = String(rawDomain).trim();
    if (/[\r\n\x00-\x1f\x7f\s]/.test(domain)) {
      throw createRelayError(400, "FORBIDDEN", "Site domain contains invalid characters");
    }
    store.setConfig("site_domain", domain);
  }

  const rawChunk = patch.chunk_size_bytes !== undefined ? patch.chunk_size_bytes : patch.chunkSizeBytes;
  if (rawChunk !== undefined) {
    const n = Number(rawChunk);
    if (!Number.isInteger(n) || n < MIN_CHUNK_SIZE_BYTES || n > MAX_CHUNK_SIZE_BYTES) {
      throw createRelayError(400, "UNSUPPORTED_FILE", "Chunk size must be an integer between 1MB and 64MB");
    }
    store.setConfig("chunk_size_bytes", String(n));
  }

  // Always lock primary relay mode to local-10808
  store.setConfig("relay_provider", RELAY_PROVIDER_LOCAL_10808);
  return buildSanitizedRelayConfig(null, { store });
}

export function rotateRelaySecret({ store = defaultConfigStore, now = new Date() } = {}) {
  const nextSecret = crypto.randomBytes(32).toString("hex");
  const rotatedAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString();

  store.setConfig("relay_secret", nextSecret);
  store.setConfig("relay_provider", RELAY_PROVIDER_LOCAL_10808);
  store.setConfig("relay_secret_rotated_at", rotatedAt);

  const config = buildSanitizedRelayConfig(null, { store });
  return {
    ok: true,
    rotatedAt,
    relaySecretMasked: config.relaySecretMasked,
    relaySecretFingerprint: config.relaySecretFingerprint,
    invalidatedPreviousTokens: true,
    config,
  };
}

/**
 * Initializes Google Gemini's resumable upload session via direct host network or configured proxy.
 * Never bypasses the proxy and strictly validates both the endpoint and returned X-Goog-Upload-URL against the Google HTTPS allowlist.
 */
export async function initGoogleResumableUpload({
  filename = "upload.bin",
  size,
  mimeType = "application/octet-stream",
  cookieHeader = "",
  proxyUrl = "",
  signal = null,
  timeoutMs = 20000,
  endpointUrl = GOOGLE_RESUMABLE_UPLOAD_URL,
  tlsOptions = {},
  httpsRequest = https.request,
  store = defaultConfigStore,
} = {}) {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const targetEndpoint = String(endpointUrl || GOOGLE_RESUMABLE_UPLOAD_URL).trim();
  if (!isAllowedGoogleUrl(targetEndpoint)) {
    throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the upload initialization URL is not on the trusted Google HTTPS allowlist");
  }

  const numericSize = Number(size);
  if (!Number.isInteger(numericSize) || numericSize < 0) {
    throw createRelayError(400, "UNSUPPORTED_FILE", "Invalid upload file size");
  }

  const configuredProxy = String(proxyUrl || "").trim() || store?.getConfig?.("default_proxy", DEFAULT_LOCAL_PROXY_URL);
  const effectiveProxy = normalizeProxyUrl(configuredProxy || DEFAULT_LOCAL_PROXY_URL);
  const agent = createProxyAgent(effectiveProxy);

  const safeName = sanitizeMediaFilename(filename, "upload.bin");
  const safeMime = sanitizeMimeType(mimeType, "application/octet-stream");
  const bodyStr = `File name: ${safeName}`;
  const bodyBuf = Buffer.from(bodyStr, "utf8");
  const u = new URL(targetEndpoint);

  const headers = {
    "User-Agent": DEFAULT_USER_AGENT,
    "Push-ID": "feeds/mcudyrk2a4khkz",
    "X-Goog-Upload-Protocol": "resumable",
    "X-Goog-Upload-Command": "start",
    "X-Goog-Upload-Header-Content-Length": String(numericSize),
    "X-Goog-Upload-Header-Content-Type": safeMime,
    "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
    "Content-Length": String(bodyBuf.length),
    Origin: "https://gemini.google.com",
    Referer: "https://gemini.google.com/",
    ...(cookieHeader ? { Cookie: String(cookieHeader) } : {}),
  };

  const resp = await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal.reason));
      return;
    }

    let settled = false;
    let timer = null;
    let upReq = null;
    let upRes = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (upRes && !upRes.destroyed) {
        upRes.on("error", () => {});
        try {
          upRes.destroy();
        } catch {}
      }
      if (upReq && !upReq.destroyed) {
        upReq.on("error", () => {});
        try {
          upReq.destroy();
        } catch {}
      }
      reject(err);
    };

    const onAbort = () => {
      fail(createAbortError(signal?.reason));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    upReq = httpsRequest(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: "POST",
        headers,
        agent,
        maxHeaderSize: 131072,
        ...tlsOptions,
      },
      (res) => {
        upRes = res;
        if (settled) {
          res.on("error", () => {});
          res.destroy();
          return;
        }
        const chunks = [];
        let receivedBytes = 0;

        res.on("data", (chunk) => {
          if (receivedBytes >= MAX_INIT_RESPONSE_BYTES) return;
          const remaining = MAX_INIT_RESPONSE_BYTES - receivedBytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          chunks.push(slice);
          receivedBytes += slice.length;
        });

        res.on("error", (err) => {
          fail(createRelayError(502, "PROXY_10808_ERROR", "The local 10808 relay channel is not connecting. Ask an administrator to check the proxy service.", err));
        });

        res.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );

    upReq.on("error", (err) => {
      if (signal?.aborted) {
        fail(createAbortError(signal.reason));
        return;
      }
      if (err?.code === "ETIMEDOUT") {
        fail(createRelayError(504, "UPSTREAM_TIMEOUT", "Timed out initializing the upload session. Please try again.", err));
        return;
      }
      fail(createRelayError(502, "PROXY_10808_ERROR", "The local 10808 relay channel is not connecting. Ask an administrator to check the proxy service.", err));
    });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(createRelayError(504, "UPSTREAM_TIMEOUT", "Timed out initializing the upload session. Please try again."));
      }, timeoutMs);
    }

    upReq.end(bodyBuf);
  });

  if (resp.status === 401 || resp.status === 403) {
    throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The linked Gemini account's sign-in has expired. Ask an administrator to verify it again.");
  }
  if (resp.status === 429 || resp.status === 503) {
    throw createRelayError(503, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.");
  }

  const rawUploadUrl = Array.isArray(resp.headers["x-goog-upload-url"])
    ? resp.headers["x-goog-upload-url"][0]
    : resp.headers["x-goog-upload-url"];
  const uploadUrl = String(rawUploadUrl || "").trim();

  if (!uploadUrl || resp.status < 200 || resp.status >= 300) {
    const code = resp.status >= 500 ? "UPSTREAM_BUSY" : "PROXY_10808_ERROR";
    const status = resp.status >= 500 ? 503 : 502;
    throw createRelayError(status, code, `Failed to initialize the Google resumable upload session (HTTP ${resp.status})`);
  }

  if (!isAllowedGoogleUrl(uploadUrl)) {
    throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the upload session URL returned by the upstream service is not on the trusted Google HTTPS allowlist");
  }

  const rawStatus = Array.isArray(resp.headers["x-goog-upload-status"])
    ? resp.headers["x-goog-upload-status"][0]
    : resp.headers["x-goog-upload-status"];
  const rawGranularity = Array.isArray(resp.headers["x-goog-upload-chunk-granularity"])
    ? resp.headers["x-goog-upload-chunk-granularity"][0]
    : resp.headers["x-goog-upload-chunk-granularity"];

  return {
    uploadUrl,
    status: String(rawStatus || "active"),
    chunkGranularity: Number(rawGranularity || 0),
    proxyUrl: effectiveProxy,
  };
}

// ================= Backward-Compatible Provider Exports (Local-10808 Primary) =================

export class StreamRelayProvider {
  constructor({
    id = "local-10808-primary",
    name = "Local 10808 streaming relay",
    providerName = RELAY_PROVIDER_LOCAL_10808,
    baseUrl = "",
    secretHex,
    enabled = true,
  } = {}) {
    this.id = id;
    this.name = name;
    this.providerName = providerName || RELAY_PROVIDER_LOCAL_10808;
    this.baseUrl = String(baseUrl || "").trim().replace(/\/+$/, "");
    const resolvedSecret = String(secretHex || "").trim();
    if (!HEX_64_RE.test(resolvedSecret)) {
      throw createRelayError(500, "FORBIDDEN", `Streaming node "${this.name}" has an invalid relay key (it must be a 64-character hexadecimal key)`);
    }
    this.secretKey = Buffer.from(resolvedSecret, "hex");
    this.enabled = Boolean(enabled);
  }

  encryptToken(payloadObj, ttlMs = MEDIA_TOKEN_TTL_MS) {
    const payload = {
      ...payloadObj,
      exp: Date.now() + Math.min(Math.max(Number(ttlMs) || MEDIA_TOKEN_TTL_MS, 1000), MEDIA_TOKEN_TTL_MS),
    };
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.secretKey, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, enc, tag]).toString("base64url");
  }

  decryptToken(token, { nowMs = Date.now() } = {}) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32,8192}$/.test(token)) {
      throw createRelayError(403, "FORBIDDEN", "Invalid relay token");
    }
    const raw = Buffer.from(token, "base64url");
    if (raw.length < 12 + 16 + 2) {
      throw createRelayError(403, "FORBIDDEN", "Invalid relay token");
    }
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const enc = raw.subarray(12, raw.length - 16);
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.secretKey, iv);
      decipher.setAuthTag(tag);
      const parsed = JSON.parse(Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8"));
      if (parsed?.exp && Number(parsed.exp) <= nowMs) {
        throw createRelayError(410, "MEDIA_TOKEN_EXPIRED", "Relay token expired");
      }
      return parsed;
    } catch (err) {
      if (err?.code === "MEDIA_TOKEN_EXPIRED") throw err;
      throw createRelayError(403, "FORBIDDEN", "Relay token signature verification failed");
    }
  }

  createDirectUploadGrant({ upstreamUrl, headers = {}, method = "POST", ttlMs = 10 * 60 * 1000 }) {
    if (this.providerName === RELAY_PROVIDER_LOCAL_10808 || !this.baseUrl) {
      return {
        nodeId: this.id,
        nodeName: this.name,
        provider: RELAY_PROVIDER_LOCAL_10808,
        baseUrl: "",
        uploadUrl: "/api/gemini/upload/stream",
        token: "",
      };
    }
    const token = this.encryptToken({ kind: "upload-direct", url: upstreamUrl, headers, method }, ttlMs);
    return {
      nodeId: this.id,
      nodeName: this.name,
      provider: this.providerName,
      baseUrl: this.baseUrl,
      uploadUrl: `${this.baseUrl}/upload/direct`,
      token,
    };
  }

  createResumableUploadGrant({ upstreamUploadUrl, headers = {}, chunkSize, ttlMs = MEDIA_TOKEN_TTL_MS }) {
    if (this.providerName === RELAY_PROVIDER_LOCAL_10808 || !this.baseUrl) {
      return {
        nodeId: this.id,
        nodeName: this.name,
        provider: RELAY_PROVIDER_LOCAL_10808,
        baseUrl: "",
        chunkUploadUrl: "/api/gemini/upload/stream",
        token: "",
        chunkSize,
      };
    }
    const token = this.encryptToken(
      { kind: "upload-resumable", url: upstreamUploadUrl, headers, method: "POST" },
      ttlMs
    );
    return {
      nodeId: this.id,
      nodeName: this.name,
      provider: this.providerName,
      baseUrl: this.baseUrl,
      chunkUploadUrl: `${this.baseUrl}/upload/chunk`,
      token,
      chunkSize,
    };
  }

  createDownloadUrl({
    upstreamUrl,
    headers = {},
    filename = "download.bin",
    contentType = "application/octet-stream",
    inline = false,
    userId = "",
    slotId = "",
    kind = "image",
    ttlMs = MEDIA_TOKEN_TTL_MS,
  }) {
    if (!isAllowedGoogleUrl(upstreamUrl)) {
      throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: streaming download links may only be issued for trusted Google HTTPS domains");
    }
    if (userId && slotId) {
      const signed = signMediaToken({
        userId,
        slotId,
        url: upstreamUrl,
        kind,
        filename,
        mimeType: contentType,
        ttlMs,
        secretHex: this.secretKey.toString("hex"),
      });
      return buildMediaStreamUrl(signed.token, { download: !inline });
    }
    if (this.providerName === RELAY_PROVIDER_LOCAL_10808 || !this.baseUrl) {
      throw createRelayError(400, "FORBIDDEN", "Local 10808 streaming media issuance requires userId and slotId");
    }
    const token = this.encryptToken(
      { kind: "download", url: upstreamUrl, headers, filename, contentType },
      ttlMs
    );
    const qs = new URLSearchParams({ token });
    if (inline) qs.set("inline", "1");
    return `${this.baseUrl}/download?${qs.toString()}`;
  }

  async healthCheck(proxyUrl) {
    const effectiveProxy = normalizeProxyUrl(proxyUrl || DEFAULT_LOCAL_PROXY_URL);
    const t0 = Date.now();
    if (this.providerName === RELAY_PROVIDER_LOCAL_10808 || !this.baseUrl) {
      try {
        const resp = await proxyRequest(
          "https://www.google.com/generate_204",
          { method: "GET", timeoutMs: 8000 },
          effectiveProxy
        );
        const latencyMs = Date.now() - t0;
        const ok = resp.status >= 200 && resp.status < 400;
        return {
          nodeId: this.id,
          nodeName: this.name,
          provider: RELAY_PROVIDER_LOCAL_10808,
          baseUrl: effectiveProxy,
          ok,
          secretValid: true,
          status: resp.status,
          latencyMs,
        };
      } catch (err) {
        return {
          nodeId: this.id,
          nodeName: this.name,
          provider: RELAY_PROVIDER_LOCAL_10808,
          baseUrl: effectiveProxy,
          ok: false,
          secretValid: true,
          latencyMs: Date.now() - t0,
          error: err.message,
        };
      }
    }

    try {
      const probeToken = this.encryptToken({ kind: "health-probe", ts: Date.now() }, 60_000);
      const resp = await proxyRequest(
        `${this.baseUrl}/health?token=${encodeURIComponent(probeToken)}`,
        { method: "GET", timeoutMs: 8000 },
        effectiveProxy
      );
      const latencyMs = Date.now() - t0;
      const rawText = resp.body.toString("utf8");
      let data = {};
      try {
        data = JSON.parse(rawText);
      } catch {
        return {
          nodeId: this.id,
          nodeName: this.name,
          provider: this.providerName,
          baseUrl: this.baseUrl,
          ok: false,
          secretValid: false,
          status: resp.status,
          latencyMs,
          error: `Non-JSON response (HTTP ${resp.status})`,
        };
      }
      return {
        nodeId: this.id,
        nodeName: this.name,
        provider: this.providerName,
        baseUrl: this.baseUrl,
        ok: resp.status === 200 && Boolean(data.ok) && data.secretValid !== false,
        secretValid: data.secretValid === true,
        status: resp.status,
        latencyMs,
        data,
      };
    } catch (err) {
      return {
        nodeId: this.id,
        nodeName: this.name,
        provider: this.providerName,
        baseUrl: this.baseUrl,
        ok: false,
        secretValid: false,
        latencyMs: Date.now() - t0,
        error: err.message,
      };
    }
  }
}

export function getRelayNodesConfig({ store = defaultConfigStore } = {}) {
  const defaultProxy = normalizeProxyUrl(store.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL));
  const raw = store.getConfig("relay_nodes", "");
  const legacyNodes = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (let i = 0; i < parsed.length; i++) {
          const n = parsed[i];
          if (!n || typeof n !== "object") continue;
          if (n.provider === RELAY_PROVIDER_LOCAL_10808) continue;
          legacyNodes.push({
            id: String(n.id || `legacy-${i + 1}`),
            name: String(n.name || `Legacy node #${i + 1}`),
            provider: n.provider === "standalone-node" ? "standalone-node" : "cloudflare-worker",
            baseUrl: String(n.baseUrl || "").trim().replace(/\/+$/, ""),
            secret: String(n.secret || "").trim(),
            enabled: false,
          });
        }
      }
    } catch {}
  }

  return [
    {
      id: "local-10808-primary",
      name: "Local 10808 streaming relay",
      provider: RELAY_PROVIDER_LOCAL_10808,
      baseUrl: defaultProxy,
      secret: "",
      enabled: true,
    },
    ...legacyNodes,
  ];
}

export function saveRelayNodesConfig(nodes, { store = defaultConfigStore } = {}) {
  if (!Array.isArray(nodes)) {
    throw createRelayError(400, "FORBIDDEN", "nodes must be an array");
  }
  const cleanLegacy = nodes
    .filter((n) => n && typeof n === "object" && n.provider !== RELAY_PROVIDER_LOCAL_10808)
    .map((n, i) => {
      const baseUrl = String(n.baseUrl || "").trim().replace(/\/+$/, "");
      if (baseUrl && !/^https?:\/\/[^/\s]+/i.test(baseUrl)) {
        throw createRelayError(400, "FORBIDDEN", `Node #${i + 1} has an invalid address format`);
      }
      const secret = String(n.secret || "").trim();
      if (secret && !HEX_64_RE.test(secret)) {
        throw createRelayError(400, "FORBIDDEN", `Node "${n.name || baseUrl}" must have a 64-character hexadecimal dedicated key`);
      }
      return {
        id: String(n.id || `legacy-${crypto.randomBytes(3).toString("hex")}`),
        name: String(n.name || `Legacy node #${i + 1}`).trim(),
        provider: n.provider === "standalone-node" ? "standalone-node" : "cloudflare-worker",
        baseUrl,
        secret,
        enabled: false,
      };
    });

  store.setConfig("relay_nodes", JSON.stringify(cleanLegacy));
  store.setConfig("relay_provider", RELAY_PROVIDER_LOCAL_10808);
  return getRelayNodesConfig({ store });
}

export function getEnabledRelayProviders({ store = defaultConfigStore } = {}) {
  const globalSecret = getRelaySecretHex(store);
  const primary = new StreamRelayProvider({
    id: "local-10808-primary",
    name: "Local 10808 streaming relay",
    providerName: RELAY_PROVIDER_LOCAL_10808,
    baseUrl: "",
    secretHex: globalSecret,
    enabled: true,
  });
  return [primary];
}

export function getAllRelayProviders({ store = defaultConfigStore } = {}) {
  return getEnabledRelayProviders({ store });
}

export function getActiveRelayProvider({ store = defaultConfigStore } = {}) {
  return getEnabledRelayProviders({ store })[0];
}

export function createMultiNodeDownloadLinks({
  upstreamUrl,
  headers = {},
  filename = "download.bin",
  contentType = "application/octet-stream",
  inline = false,
  userId = "",
  slotId = "",
  kind = "image",
  store = defaultConfigStore,
}) {
  if (!isAllowedGoogleUrl(upstreamUrl)) {
    throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: streaming download links may only be issued for trusted Google HTTPS domains");
  }
  const provider = getActiveRelayProvider({ store });
  const url = provider.createDownloadUrl({
    upstreamUrl,
    headers,
    filename,
    contentType,
    inline,
    userId,
    slotId,
    kind,
  });
  const entry = {
    nodeId: provider.id,
    nodeName: provider.name,
    provider: provider.providerName,
    url,
  };
  return {
    downloadUrl: url,
    fallbackDownloadUrls: [],
    allDownloadLinks: [entry],
  };
}
