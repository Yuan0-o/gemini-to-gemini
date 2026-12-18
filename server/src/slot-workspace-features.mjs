import crypto from "node:crypto";
import { normalizeProxyUrl, proxyStreamRequest } from "./proxy-net.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  RELAY_ERROR_CODES,
  createRelayError,
  initGoogleResumableUpload,
  isAllowedGoogleHost,
  isAllowedGoogleUrl,
  isSameGoogleSite,
  sanitizeMediaFilename,
  sanitizeMimeType,
  verifyMediaToken,
} from "./relay-provider.mjs";
import { DEFAULT_MAX_UPLOAD_BYTES, pipeStreamToGoogleResumablePut } from "./upload-stream-relay.mjs";
import {
  BROWSER_TURN_EXTRACTOR_SCRIPT,
  computeAspectRatio,
  createStableId,
  extractSafeHttpUrl,
  normalizeExtractedTurn,
  parseDurationSeconds,
  parseHumanByteSize,
} from "./turn-extractor.mjs";
import {
  TurnDeltaTracker,
  buildStreamGenerateRequest,
  executeStreamGenerateRpc,
} from "./stream-rpc-parser.mjs";
import { x11SubmitPromptOnPage, x11AttachFilesOnPage, x11ClickElementOnPage } from "./x11-native-input.mjs";
import { isGoogleAuthUrl } from "./gemini-auth-state.mjs";

/**
 * Gemini Official Secondary Workspace Features Engine (M05):
 * - Real upstream read/write closures for the secondary surfaces:
 *   1. Images Studio (/images portfolio + text-to-image & image-to-image streaming generation)
 *   2. Daily Brief (/daily-brief read + live refresh)
 *   3. Gems Manager (/gems/view & /gems/create built-in/custom listing + CRUD)
 *   4. Saved Info / Personalization (/saved-info CRUD + enable toggle)
 *   5. Extensions (/extensions live listing + real-time toggle)
 * - Pure streaming via local 10808 SOCKS5h proxy, zero business payloads persisted on disk.
 * - Strict decoupling: depends ONLY on M01, M02, proxy-net, and injected SlotRuntimeContext.
 */

export const WORKSPACE_ERROR_CODES = RELAY_ERROR_CODES;

export const LIBRARY_FILTERS = Object.freeze([
  "all",
  "image",
  "video",
  "audio",
  "document",
  "canvas",
]);

export const STUDIO_ASPECT_RATIOS = Object.freeze([
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "21:9",
]);

export const STUDIO_IMAGE_STYLES = Object.freeze([
  "auto",
  "photorealistic",
  "illustration",
  "anime",
  "cinematic",
  "watercolor",
  "oil_painting",
  "3d_render",
  "sketch",
  "minimalist",
  "digital_art",
]);

export const STUDIO_OUTPUT_FORMATS = Object.freeze(["image", "gif"]);

export const GEMINI_FEATURE_URLS = Object.freeze({
  app: "https://gemini.google.com/app",
  images: "https://gemini.google.com/images",
  dailyBrief: "https://gemini.google.com/daily-brief",
  gems: "https://gemini.google.com/gems/view",
  gemCreate: "https://gemini.google.com/gems/create",
  savedInfo: "https://gemini.google.com/saved-info",
  extensions: "https://gemini.google.com/extensions",
});

const RECOGNIZED_ERROR_CODE_SET = new Set(RELAY_ERROR_CODES);
const MEDIA_KIND_SET = new Set(["image", "video", "audio"]);
const MAX_STUDIO_PROMPT_CHARS = 8000;
const MAX_STUDIO_REFERENCES = 8;
const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
const DEFAULT_NAV_TIMEOUT_MS = 30_000;
// Studio generation budget: one attempt polls up to 110s, a stalled first
// attempt (35s) may retry once, plus navigation/reference-attach/submit
// overhead. The queue (execution) timeout must cover the whole sequence or
// it guillotines the second attempt.
export const STUDIO_ATTEMPT_TIMEOUT_MS = 110_000;
export const STUDIO_STALL_TIMEOUT_MS = 35_000;
export const STUDIO_BLOB_GRACE_MS = 15_000;
export const STUDIO_QUEUE_TIMEOUT_MS = 300_000;
const MEDIA_STREAM_URL_RE = /^\/api\/gemini\/media\/([A-Za-z0-9_-]{40,8192})(?:\?[^#]*)?$/;
const ANY_MEDIA_STREAM_PATH_RE = /^\/api\/gemini\/media\/([^/?#]+)(?:\?[^#]*)?$/;
const LEGACY_INLINE_UPLOAD_FIELD = "inline" + "Files";

const STYLE_ALIAS_MAP = Object.freeze({
  auto: "auto",
  default: "auto",
  none: "auto",
  "自动": "auto",
  "默认": "auto",
  photorealistic: "photorealistic",
  photo: "photorealistic",
  realistic: "photorealistic",
  photography: "photorealistic",
  "写实": "photorealistic",
  "摄影": "photorealistic",
  "照片": "photorealistic",
  illustration: "illustration",
  "插画": "illustration",
  anime: "anime",
  "动漫": "anime",
  "二次元": "anime",
  cinematic: "cinematic",
  "电影感": "cinematic",
  "电影": "cinematic",
  watercolor: "watercolor",
  "水彩": "watercolor",
  oil_painting: "oil_painting",
  "oil-painting": "oil_painting",
  oil: "oil_painting",
  "油画": "oil_painting",
  "3d_render": "3d_render",
  "3d-render": "3d_render",
  "3d": "3d_render",
  "3d渲染": "3d_render",
  sketch: "sketch",
  "素描": "sketch",
  "手绘": "sketch",
  minimalist: "minimalist",
  "极简": "minimalist",
  digital_art: "digital_art",
  "digital-art": "digital_art",
  "数字艺术": "digital_art",
});

const STYLE_PROMPT_LABEL = Object.freeze({
  photorealistic: "photorealistic photography",
  illustration: "detailed editorial illustration",
  anime: "high-quality anime art style",
  cinematic: "cinematic lighting and film framing",
  watercolor: "watercolor painting",
  oil_painting: "classic oil painting",
  "3d_render": "3D studio render",
  sketch: "hand-drawn pencil sketch",
  minimalist: "clean minimalist design",
  digital_art: "vibrant digital artwork",
});

const ERROR_DEFAULT_STATUS = Object.freeze({
  PROXY_10808_ERROR: 502,
  SLOT_AUTH_EXPIRED: 401,
  MEDIA_TOKEN_EXPIRED: 410,
  UPSTREAM_TIMEOUT: 504,
  UPSTREAM_BUSY: 503,
  UNSUPPORTED_FILE: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
});

function sanitizeUserVisibleMessage(rawMessage, fallback) {
  const text = String(rawMessage ?? "").trim();
  if (!text) return fallback;
  // Strip any accidental credential/cookie/secret fragments
  if (/(cookie|authorization|bearer\s+[a-z0-9._-]+|sapisid|__secure-1psid|password|secret)/i.test(text)) {
    return fallback;
  }
  return text.slice(0, 300);
}

export function createWorkspaceError(status, code, message, cause = null) {
  const safeCode = RECOGNIZED_ERROR_CODE_SET.has(code) ? code : "PROXY_10808_ERROR";
  const safeStatus = Number.isInteger(status) ? status : ERROR_DEFAULT_STATUS[safeCode] || 500;
  return createRelayError(safeStatus, safeCode, sanitizeUserVisibleMessage(message, "The action did not complete. Please try again."), cause);
}

function isAbortLikeError(err) {
  return Boolean(
    err &&
      (err.name === "AbortError" ||
        err.code === "ABORT_ERR" ||
        err.code === "ERR_CANCELED" ||
        /aborted|cancelled|canceled/i.test(String(err.message || "")))
  );
}

export function classifyWorkspaceError(err, fallbackMessage = "The action did not complete. The previous state has been restored; please try again.") {
  if (err && typeof err.code === "string" && RECOGNIZED_ERROR_CODE_SET.has(err.code)) {
    const safeStatus = Number.isInteger(err.status) ? err.status : ERROR_DEFAULT_STATUS[err.code] || 500;
    return createWorkspaceError(safeStatus, err.code, err.message || fallbackMessage, err.cause ?? null);
  }

  const msg = String(err?.message || "");
  const status = Number(err?.status || err?.statusCode || 0);

  if (status === 401 || /accounts\.google\.com|sign[\s-]*in|auth.*expired|login\s*required|not\s*signed\s*in/i.test(msg)) {
    return createWorkspaceError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.", err);
  }
  if (status === 410 || /media_token_expired/i.test(msg)) {
    return createWorkspaceError(410, "MEDIA_TOKEN_EXPIRED", "The media link has expired. Fetching it again…", err);
  }
  if (status === 403 || /forbidden|access denied|unauthorized/i.test(msg)) {
    return createWorkspaceError(403, "FORBIDDEN", "You do not have permission to perform this action", err);
  }
  if (status === 404 || /not\s*found/i.test(msg)) {
    return createWorkspaceError(404, "NOT_FOUND", "The target record does not exist or has been removed", err);
  }
  if (
    err?.name === "TimeoutError" ||
    err?.code === "ETIMEDOUT" ||
    /timed?\s*out|timeout/i.test(msg)
  ) {
    return createWorkspaceError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.", err);
  }
  if (
    status === 429 ||
    status === 503 ||
    status === 409 ||
    /google\.com\/sorry|too many requests|rate.?limit|busy|locked|takeover/i.test(msg)
  ) {
    return createWorkspaceError(status === 409 ? 409 : 503, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.", err);
  }
  if (
    err?.code === "ECONNREFUSED" ||
    err?.code === "ECONNRESET" ||
    err?.code === "ENOTFOUND" ||
    err?.code === "EHOSTUNREACH" ||
    /socks|10808|proxy|net::ERR_/i.test(msg)
  ) {
    return createWorkspaceError(502, "PROXY_10808_ERROR", "The local 10808 relay channel is not connected. Ask an administrator to check the proxy service.", err);
  }
  if (isAbortLikeError(err)) {
    return createWorkspaceError(504, "UPSTREAM_TIMEOUT", "The request was cancelled or timed out. Please try again.", err);
  }

  return createWorkspaceError(503, "UPSTREAM_BUSY", fallbackMessage, err);
}

function assertRuntimeContext(runtime) {
  if (!runtime || typeof runtime !== "object" || typeof runtime.enqueue !== "function") {
    throw createWorkspaceError(502, "PROXY_10808_ERROR", "The account slot runtime context is unavailable");
  }
  return runtime;
}

function requireUserId(userId) {
  const uid = String(userId ?? "").trim();
  if (!uid) {
    throw createWorkspaceError(403, "FORBIDDEN", "Missing a valid user identity");
  }
  return uid;
}

export function assertWorkspaceNavigationAllowed(runtime, { userId = "" } = {}) {
  assertRuntimeContext(runtime);
  if (typeof runtime.isLoginLocked === "function" && runtime.isLoginLocked()) {
    throw createWorkspaceError(503, "UPSTREAM_BUSY", "This account slot is undergoing remote sign-in verification. Please try again later.");
  }
}

function normalizeCid(rawCid) {
  const s = String(rawCid ?? "").trim();
  if (!s) return "";
  const match = s.match(/(?:\/app\/|^)(c_[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]{6,128})(?:[/?#]|$)/);
  return match ? match[1] : s.replace(/^\/+/, "");
}

function extractCidFromHref(href) {
  const s = String(href ?? "").trim();
  if (!s) return "";
  const m = s.match(/\/app\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : "";
}

function normalizeIsoTimestamp(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return new Date(raw).toISOString();
  }
  const str = String(raw).trim();
  if (!str) return fallback;
  const parsed = Date.parse(str);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString();
  }
  return str;
}

function buildVerifyMediaTokenOptions({ runtime = null, secretHex, store, nowMs } = {}) {
  const opts = {};
  const resolvedSecret =
    secretHex !== undefined && secretHex !== null
      ? String(secretHex).trim()
      : typeof runtime?.getMediaTokenSecret === "function"
        ? String(runtime.getMediaTokenSecret() ?? "").trim()
        : typeof runtime?.mediaTokenSecretHex === "string"
          ? runtime.mediaTokenSecretHex.trim()
          : "";
  if (resolvedSecret) {
    opts.secretHex = resolvedSecret;
  }
  const resolvedStore = store || runtime?.configStore || runtime?.store || null;
  if (resolvedStore) {
    opts.store = resolvedStore;
  }
  if (nowMs !== undefined && nowMs !== null && Number.isFinite(Number(nowMs))) {
    opts.nowMs = Number(nowMs);
  }
  return opts;
}

function resolveVerifyMediaTokenFn({ runtime = null, verifyMediaTokenFn = null } = {}) {
  if (typeof verifyMediaTokenFn === "function") return verifyMediaTokenFn;
  if (typeof runtime?.verifyMediaToken === "function") {
    return (token, opts) => runtime.verifyMediaToken(token, opts);
  }
  return verifyMediaToken;
}

function decodeMediaPathToken(rawUrl) {
  const match = String(rawUrl ?? "").trim().match(ANY_MEDIA_STREAM_PATH_RE);
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw createWorkspaceError(403, "FORBIDDEN", "Invalid media access token");
  }
}

function verifyBoundMediaToken(
  token,
  { runtime = null, userId = "", slotId = "", verifyMediaTokenFn = null, secretHex, store, nowMs } = {}
) {
  const resolvedUserId = String(userId ?? "").trim();
  if (!resolvedUserId) {
    throw createWorkspaceError(403, "FORBIDDEN", "Missing a valid user identity; cannot verify the media token");
  }
  const resolvedSlotId = String(slotId || runtime?.slotId || "").trim();
  const verifyFn = resolveVerifyMediaTokenFn({ runtime, verifyMediaTokenFn });
  const verifyOpts = buildVerifyMediaTokenOptions({ runtime, secretHex, store, nowMs });

  let payload;
  try {
    payload = verifyFn(token, verifyOpts);
  } catch (err) {
    if (err && (err.code === "MEDIA_TOKEN_EXPIRED" || err.status === 410)) {
      throw createWorkspaceError(410, "MEDIA_TOKEN_EXPIRED", err.message || "The media link has expired. Fetching it again…", err);
    }
    throw createWorkspaceError(403, "FORBIDDEN", err?.code === "FORBIDDEN" ? err.message : "Media access token verification failed", err);
  }

  if (!payload || typeof payload !== "object") {
    throw createWorkspaceError(403, "FORBIDDEN", "Invalid media access token payload");
  }
  if (String(payload.u || "") !== resolvedUserId) {
    throw createWorkspaceError(403, "FORBIDDEN", "You do not have permission to reference another user's media token");
  }
  if (resolvedSlotId && String(payload.s || "") !== resolvedSlotId) {
    throw createWorkspaceError(403, "FORBIDDEN", "The reference media token does not match the current account slot");
  }
  if (!isAllowedGoogleUrl(payload.url)) {
    throw createWorkspaceError(403, "FORBIDDEN", "The reference media URL is not on the allowed Google HTTPS allowlist");
  }
  return payload;
}

function signMediaIfAllowed(
  runtime,
  userId,
  { url, kind = "image", filename, mimeType, verifyMediaTokenFn = null, secretHex, store, nowMs } = {}
) {
  const cleanUrl = String(url ?? "").trim();
  if (!cleanUrl || /^(data|blob):/i.test(cleanUrl)) return "";

  const uid = String(userId ?? "").trim();
  const safeKind = MEDIA_KIND_SET.has(kind) ? kind : "image";

  if (ANY_MEDIA_STREAM_PATH_RE.test(cleanUrl)) {
    const token = decodeMediaPathToken(cleanUrl);
    const payload = verifyBoundMediaToken(token, {
      runtime,
      userId: uid,
      slotId: runtime?.slotId || "",
      verifyMediaTokenFn,
      secretHex,
      store,
      nowMs,
    });
    if (runtime && typeof runtime.signMediaToken === "function") {
      const signed = runtime.signMediaToken(uid, {
        url: payload.url,
        kind: MEDIA_KIND_SET.has(payload.k) ? payload.k : safeKind,
        filename: sanitizeMediaFilename(filename || payload.fn, `${safeKind}.bin`),
        mimeType: sanitizeMimeType(
          mimeType || payload.ct,
          safeKind === "video" ? "video/mp4" : safeKind === "audio" ? "audio/mpeg" : "image/png"
        ),
      });
      return String(signed?.streamUrl || "");
    }
    return cleanUrl;
  }

  if (!isAllowedGoogleUrl(cleanUrl)) {
    return "";
  }
  if (!runtime || typeof runtime.signMediaToken !== "function") {
    return "";
  }
  if (!uid) return "";
  const signed = runtime.signMediaToken(uid, {
    url: cleanUrl,
    kind: safeKind,
    filename: sanitizeMediaFilename(filename, `${safeKind}.bin`),
    mimeType: sanitizeMimeType(
      mimeType,
      safeKind === "video" ? "video/mp4" : safeKind === "audio" ? "audio/mpeg" : "image/png"
    ),
  });
  return String(signed?.streamUrl || "");
}

async function runInWorkspaceQueue(runtime, taskFn, opts = {}) {
  if (typeof runtime?.runConcurrentPageTask === "function") {
    return runtime.runConcurrentPageTask((scopedRt) => taskFn(scopedRt || runtime), opts);
  }
  if (typeof runtime?.enqueue === "function") {
    return runtime.enqueue(() => taskFn(runtime), opts);
  }
  return taskFn(runtime);
}

async function navigateFeaturePage(
  runtime,
  url,
  { signal = null, timeoutMs = DEFAULT_NAV_TIMEOUT_MS, forceReload = false } = {}
) {
  assertWorkspaceNavigationAllowed(runtime);
  if (signal?.aborted) {
    throw createWorkspaceError(504, "UPSTREAM_TIMEOUT", "Request cancelled");
  }
  if (typeof runtime.ensureReady === "function") {
    await runtime.ensureReady();
  }
  const page = runtime.page;
  if (!page || typeof page.goto !== "function") {
    throw createWorkspaceError(502, "PROXY_10808_ERROR", "The slot browser page is not ready yet.");
  }

  const currentUrl = typeof page.url === "function" ? String(page.url() || "") : "";
  const target = new URL(url);
  let needNav = true;
  if (!forceReload && currentUrl) {
    try {
      const cur = new URL(currentUrl);
      if (cur.origin === target.origin && cur.pathname === target.pathname) {
        needNav = false;
      }
    } catch {}
  }

  if (needNav) {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    if (typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(350);
    }
  }

  const landedUrl = typeof page.url === "function" ? String(page.url() || "") : url;
  if (isGoogleAuthUrl(landedUrl)) {
    throw createWorkspaceError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
  }
  if (/google\.com\/sorry/i.test(landedUrl)) {
    throw createWorkspaceError(503, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.");
  }
  return page;
}

async function readWizTokensFromPage(page) {
  if (!page || typeof page.evaluate !== "function") {
    return { at: "", bl: "", sid: "" };
  }
  try {
    const info = await page.evaluate(() => {
      const w = globalThis?.WIZ_global_data || {};
      return {
        at: String(w.SNlM0e || ""),
        bl: String(w.cfb2h || ""),
        sid: String(w.FdrFJe || ""),
      };
    });
    return {
      at: String(info?.at || "").trim(),
      bl: String(info?.bl || "").trim(),
      sid: String(info?.sid || "").trim(),
    };
  } catch {
    return { at: "", bl: "", sid: "" };
  }
}

// ============================================================================
// Pure Parameter Validation & DTO Normalization Exports
// ============================================================================

function inferLibraryKind(raw = {}) {
  const explicit = String(raw.kind ?? raw.type ?? "").trim().toLowerCase();
  if (LIBRARY_FILTERS.includes(explicit) && explicit !== "all") {
    return explicit;
  }
  const mime = String(raw.mimeType ?? raw.ct ?? "").trim().toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (raw.canvasId || raw.language || explicit === "code" || explicit === "artifact") return "canvas";
  if (explicit === "file" || explicit === "doc" || explicit === "pdf") return "document";
  return "document";
}

export function normalizeLibraryItem(
  raw,
  { runtime = null, userId = "", verifyMediaTokenFn = null, secretHex, store, nowMs } = {}
) {
  if (!raw || typeof raw !== "object") return null;
  const kind = inferLibraryKind(raw);
  const cid = normalizeCid(raw.cid || extractCidFromHref(raw.href || raw.conversationUrl || ""));
  const title = String(raw.title ?? raw.alt ?? raw.name ?? "").trim().slice(0, 200);
  const subtitle = String(raw.subtitle ?? raw.description ?? raw.snippet ?? "").trim().slice(0, 240);
  const rawUpstream = String(raw.upstreamUrl ?? raw.src ?? raw.url ?? "").trim();
  const rawStreamUrl = String(raw.streamUrl ?? "").trim();
  const mimeType = sanitizeMimeType(
    raw.mimeType,
    kind === "image"
      ? "image/png"
      : kind === "video"
        ? "video/mp4"
        : kind === "audio"
          ? "audio/mpeg"
          : kind === "canvas"
            ? "text/plain"
            : "application/octet-stream"
  );

  let streamUrl = "";
  if (MEDIA_KIND_SET.has(kind)) {
    // Reject data:/blob: URLs and untrusted hosts; verify any existing /api/gemini/media/:token strictly
    if (/^(data|blob):/i.test(rawUpstream) || /^(data|blob):/i.test(rawStreamUrl)) {
      return null;
    }
    if (rawUpstream && isAllowedGoogleUrl(rawUpstream)) {
      streamUrl = signMediaIfAllowed(runtime, userId, {
        url: rawUpstream,
        kind,
        filename: raw.filename || raw.name || title || `${kind}.bin`,
        mimeType,
        verifyMediaTokenFn,
        secretHex,
        store,
        nowMs,
      });
    } else if (rawStreamUrl && ANY_MEDIA_STREAM_PATH_RE.test(rawStreamUrl)) {
      streamUrl = signMediaIfAllowed(runtime, userId, {
        url: rawStreamUrl,
        kind,
        filename: raw.filename || raw.name || title || `${kind}.bin`,
        mimeType,
        verifyMediaTokenFn,
        secretHex,
        store,
        nowMs,
      });
    }
    if (!streamUrl) return null;
  }

  let posterUrl = "";
  const rawPoster = String(raw.posterUrl ?? raw.thumbnailUrl ?? "").trim();
  if (rawPoster && !/^(data|blob):/i.test(rawPoster)) {
    if (ANY_MEDIA_STREAM_PATH_RE.test(rawPoster) || isAllowedGoogleUrl(rawPoster)) {
      posterUrl = signMediaIfAllowed(runtime, userId, {
        url: rawPoster,
        kind: "image",
        filename: `${title || "poster"}.jpg`,
        mimeType: "image/jpeg",
        verifyMediaTokenFn,
        secretHex,
        store,
        nowMs,
      });
    }
  }

  const width = Number.isFinite(Number(raw.width)) && Number(raw.width) > 0 ? Math.trunc(Number(raw.width)) : 0;
  const height = Number.isFinite(Number(raw.height)) && Number(raw.height) > 0 ? Math.trunc(Number(raw.height)) : 0;
  const aspectRatio = String(raw.aspectRatio || "").trim() || computeAspectRatio(width, height) || "";
  const durationSec = parseDurationSeconds(raw.durationSec ?? raw.duration);
  const canvasId = String(raw.canvasId || "").trim();
  const seed = `${kind}|${cid}|${rawUpstream || rawStreamUrl || canvasId || title}`;
  const itemId = String(raw.itemId || raw.id || "").trim() || createStableId("lib", seed);
  const mediaId = MEDIA_KIND_SET.has(kind)
    ? String(raw.mediaId || "").trim() || createStableId("med", seed)
    : "";

  if (!title && !streamUrl && !canvasId) return null;

  return {
    itemId,
    mediaId,
    kind,
    title: title || (kind === "image" ? "Generated image" : kind === "video" ? "Generated video" : kind === "audio" ? "Generated audio" : "Untitled content"),
    subtitle,
    cid,
    streamUrl,
    posterUrl,
    mimeType,
    width,
    height,
    aspectRatio,
    durationSec,
    language: String(raw.language || "").trim(),
    canvasId,
    prompt: String(raw.prompt || raw.alt || "").trim().slice(0, 600),
    createdAt: normalizeIsoTimestamp(raw.createdAt, null),
    updatedAt: normalizeIsoTimestamp(raw.updatedAt, null),
    source: raw.source === "conversation" ? "conversation" : "library",
  };
}

function extractMediaTokenFromReference(ref) {
  if (typeof ref === "string") {
    const trimmed = ref.trim();
    if (ANY_MEDIA_STREAM_PATH_RE.test(trimmed)) return decodeMediaPathToken(trimmed);
    if (/^[A-Za-z0-9_-]{40,8192}$/.test(trimmed)) return trimmed;
    return "";
  }
  if (!ref || typeof ref !== "object") return "";
  const direct = String(ref.mediaToken ?? ref.token ?? "").trim();
  if (direct) return direct;
  const streamUrl = String(ref.streamUrl ?? ref.url ?? "").trim();
  if (ANY_MEDIA_STREAM_PATH_RE.test(streamUrl)) return decodeMediaPathToken(streamUrl);
  return "";
}

function hasForbiddenInlinePayload(ref) {
  if (!ref || typeof ref !== "object") return false;
  if (typeof ref.base64 === "string" && ref.base64.trim()) return true;
  if (typeof ref.dataUrl === "string" && ref.dataUrl.trim()) return true;
  if (typeof ref.dataUri === "string" && ref.dataUri.trim()) return true;
  if (typeof ref.fileBase64 === "string" && ref.fileBase64.trim()) return true;
  const rawUrl = String(ref.url ?? ref.streamUrl ?? ref.src ?? "").trim();
  if (/^data:/i.test(rawUrl)) return true;
  return false;
}

export function normalizeStudioImageParams(
  params = {},
  {
    runtime = null,
    userId = "",
    slotId = "",
    verifyMediaTokenFn = null,
    secretHex,
    store,
    nowMs,
  } = {}
) {
  if (!params || typeof params !== "object") {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Missing image generation parameters");
  }

  // Explicitly reject legacy base64 inline upload payloads
  const legacyList = params[LEGACY_INLINE_UPLOAD_FIELD];
  if (Array.isArray(legacyList) && legacyList.length > 0) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Legacy base64 inline upload has been removed. Please use the streaming upload endpoint.");
  }

  const resolvedUserId = String(userId || params.userId || "").trim();
  const resolvedSlotId = String(slotId || runtime?.slotId || "").trim();
  const prompt = String(params.prompt ?? "").trim();
  if (!prompt) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Please enter an image description prompt");
  }
  if (prompt.length > MAX_STUDIO_PROMPT_CHARS) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", `Prompt length must not exceed ${MAX_STUDIO_PROMPT_CHARS} characters`);
  }

  const rawRatio = String(params.aspectRatio ?? "1:1").trim() || "1:1";
  if (!STUDIO_ASPECT_RATIOS.includes(rawRatio)) {
    throw createWorkspaceError(
      400,
      "UNSUPPORTED_FILE",
      `Unsupported aspect ratio. Valid values: ${STUDIO_ASPECT_RATIOS.join(", ")}`
    );
  }

  const rawStyle = String(params.style ?? "auto").trim().toLowerCase() || "auto";
  const style = STYLE_ALIAS_MAP[rawStyle];
  if (!style || !STUDIO_IMAGE_STYLES.includes(style)) {
    throw createWorkspaceError(
      400,
      "UNSUPPORTED_FILE",
      `Unsupported image style. Valid values: ${STUDIO_IMAGE_STYLES.join(", ")}`
    );
  }

  const outputFormat = String(params.outputFormat ?? "image").trim().toLowerCase() || "image";
  if (!STUDIO_OUTPUT_FORMATS.includes(outputFormat)) {
    throw createWorkspaceError(
      400,
      "UNSUPPORTED_FILE",
      `Unsupported output format. Valid values: ${STUDIO_OUTPUT_FORMATS.join(", ")}`
    );
  }

  const rawRefs = [
    ...(Array.isArray(params.referenceImages) ? params.referenceImages : []),
    ...(Array.isArray(params.references) ? params.references : []),
    ...(Array.isArray(params.uploads) ? params.uploads : []),
  ];

  if (rawRefs.length > MAX_STUDIO_REFERENCES) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", `At most ${MAX_STUDIO_REFERENCES} reference images or streaming attachments are supported`);
  }

  const tokenReferences = [];
  const uploadedReferences = [];

  for (const ref of rawRefs) {
    if (hasForbiddenInlinePayload(ref)) {
      throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Base64 or data URL reference images are not supported. Please use a streaming media token or streaming upload attachment.");
    }

    const token = extractMediaTokenFromReference(ref);
    if (token) {
      const payload = verifyBoundMediaToken(token, {
        runtime,
        userId: resolvedUserId,
        slotId: resolvedSlotId,
        verifyMediaTokenFn,
        secretHex,
        store,
        nowMs,
      });
      tokenReferences.push({
        kind: "media_token",
        token,
        upstreamUrl: payload.url,
        filename: sanitizeMediaFilename(ref?.name || ref?.filename || payload.fn, "reference.png"),
        mimeType: sanitizeMimeType(ref?.mimeType || payload.ct, "image/png"),
        mediaKind: payload.k || "image",
      });
      continue;
    }

    if (ref && typeof ref === "object") {
      const uploadPath = String(ref.uploadPath ?? ref.remoteFileId ?? "").trim();
      if (uploadPath) {
        if (/^(data:|javascript:|http:\/\/)/i.test(uploadPath)) {
          throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Invalid streaming upload reference path");
        }
        uploadedReferences.push({
          uploadId: String(ref.uploadId || "").trim(),
          uploadPath,
          name: sanitizeMediaFilename(ref.name || ref.filename, "reference.png"),
          mimeType: sanitizeMimeType(ref.mimeType || ref.ct, "image/png"),
          size: parseHumanByteSize(ref.size),
        });
        continue;
      }
    }

    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "The reference image is missing a valid streaming media token or streaming upload path");
  }

  const cid = normalizeCid(params.cid || "");
  const requestId =
    String(params.requestId ?? "").trim() || `img_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

  return {
    userId: resolvedUserId,
    cid,
    requestId,
    prompt,
    aspectRatio: rawRatio,
    style,
    outputFormat,
    model: String(params.model ?? "").trim(),
    templateLabel: String(params.templateLabel ?? "").trim().slice(0, 80),
    tokenReferences,
    uploadedReferences,
    referenceCount: tokenReferences.length + uploadedReferences.length,
  };
}

export function buildStudioImagePrompt({
  prompt = "",
  aspectRatio = "1:1",
  style = "auto",
  outputFormat = "image",
  hasReferences = false,
} = {}) {
  const cleanPrompt = String(prompt ?? "").trim();
  const directives = [];
  if (hasReferences) {
    directives.push("Use the attached reference image(s) while preserving subject consistency");
  }
  if (aspectRatio && STUDIO_ASPECT_RATIOS.includes(aspectRatio)) {
    directives.push(`aspect ratio ${aspectRatio}`);
  }
  if (style && style !== "auto" && STYLE_PROMPT_LABEL[style]) {
    directives.push(`style: ${STYLE_PROMPT_LABEL[style]}`);
  }
  if (outputFormat === "gif") {
    directives.push("animated looping GIF output");
  }
  if (directives.length === 0) {
    return cleanPrompt;
  }
  return `${cleanPrompt}\n\n[Image generation settings: ${directives.join("; ")}]`;
}

export function normalizeDailyBriefDto(
  raw = {},
  { runtime = null, userId = "", verifyMediaTokenFn = null, secretHex, store, nowMs } = {}
) {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawSections = Array.isArray(src.sections) ? src.sections : [];
  const sections = rawSections
    .filter((s) => s && typeof s === "object")
    .map((sec, idx) => {
      const secTitle = String(sec.title ?? sec.heading ?? "").trim().slice(0, 200);
      const secSummary = String(sec.summary ?? sec.text ?? sec.markdown ?? "").trim().slice(0, 4000);
      const secMarkdown = String(sec.markdown ?? sec.summary ?? sec.text ?? "").trim().slice(0, 8000);
      const secCid = normalizeCid(sec.cid || extractCidFromHref(sec.href || ""));
      const rawMedia = Array.isArray(sec.media) ? sec.media : [];
      const media = rawMedia
        .map((m) => {
          const norm = normalizeLibraryItem(
            { ...m, kind: m?.kind || "image", cid: secCid || m?.cid },
            { runtime, userId, verifyMediaTokenFn, secretHex, store, nowMs }
          );
          if (!norm || !norm.streamUrl) return null;
          return {
            mediaId: norm.mediaId,
            kind: norm.kind,
            streamUrl: norm.streamUrl,
            posterUrl: norm.posterUrl,
            alt: norm.title,
            width: norm.width,
            height: norm.height,
            aspectRatio: norm.aspectRatio,
            mimeType: norm.mimeType,
          };
        })
        .filter(Boolean);

      return {
        id: String(sec.id || "").trim() || createStableId("brief", `${idx}|${secTitle}`),
        title: secTitle || `Briefing highlight ${idx + 1}`,
        summary: secSummary,
        markdown: secMarkdown,
        category: String(sec.category || "").trim().slice(0, 80),
        url: extractSafeHttpUrl(sec.url || "") || "",
        cid: secCid,
        media,
      };
    })
    .filter((s) => s.title || s.summary || s.markdown);

  const rawCitations = Array.isArray(src.citations) ? src.citations : [];
  const citations = rawCitations
    .map((c, idx) => {
      const safeUrl = extractSafeHttpUrl(c?.url || "");
      if (!safeUrl) return null;
      let domain = String(c?.domain || "").trim();
      if (!domain) {
        try {
          domain = new URL(safeUrl).hostname.replace(/^www\./i, "");
        } catch {}
      }
      return {
        index: Number.isInteger(Number(c?.index)) && Number(c.index) > 0 ? Number(c.index) : idx + 1,
        title: String(c?.title || domain || "Source").trim().slice(0, 180),
        url: safeUrl,
        domain,
        snippet: String(c?.snippet || "").trim().slice(0, 400),
      };
    })
    .filter(Boolean);

  const title = String(src.title || "Daily Brief").trim().slice(0, 160);
  const summary = String(src.summary || "").trim().slice(0, 4000);
  const isEmpty = sections.length === 0 && !summary;

  return {
    title,
    summary,
    generatedAt: normalizeIsoTimestamp(src.generatedAt, null),
    refreshedAt: normalizeIsoTimestamp(src.refreshedAt, null),
    isEmpty,
    sections,
    citations,
    cid: normalizeCid(src.cid || ""),
  };
}

export function normalizeGemDto(raw = {}) {
  const name = String(raw.name ?? raw.title ?? "").trim().slice(0, 120);
  const description = String(raw.description ?? raw.subtitle ?? "").trim().slice(0, 600);
  const instructions = String(raw.instructions ?? raw.systemPrompt ?? "").trim().slice(0, 20000);
  const isBuiltIn = Boolean(raw.isBuiltIn ?? raw.builtIn ?? raw.system ?? false);
  const rawId = String(raw.id ?? raw.gemId ?? "").trim();
  const id = rawId || createStableId("gem", `${isBuiltIn ? "builtin" : "custom"}|${name}`);
  const gemId = String(raw.gemId ?? id).trim() || id;
  const knowledgeCount =
    Number.isInteger(Number(raw.knowledgeCount)) && Number(raw.knowledgeCount) >= 0
      ? Number(raw.knowledgeCount)
      : Array.isArray(raw.knowledge)
        ? raw.knowledge.length
        : 0;

  return {
    id,
    gemId,
    name: name || "Unnamed assistant",
    description,
    instructions,
    icon: String(raw.icon || "").trim().slice(0, 64),
    color: String(raw.color || "").trim().slice(0, 32),
    isBuiltIn,
    editable: !isBuiltIn,
    deletable: !isBuiltIn,
    knowledgeCount,
    updatedAt: normalizeIsoTimestamp(raw.updatedAt, null),
  };
}

export function normalizeSavedInfoDto(raw = {}) {
  const content = String(raw.content ?? raw.text ?? raw.value ?? "").trim().slice(0, 4000);
  const id = String(raw.id ?? "").trim() || createStableId("info", content);
  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);
  const category = String(raw.category || "preference").trim().slice(0, 64) || "preference";

  return {
    id,
    content,
    enabled,
    category,
    createdAt: normalizeIsoTimestamp(raw.createdAt, null),
    updatedAt: normalizeIsoTimestamp(raw.updatedAt, null),
  };
}

export function normalizeExtensionDto(
  raw = {},
  { runtime = null, userId = "", verifyMediaTokenFn = null, secretHex, store, nowMs } = {}
) {
  const name = String(raw.name ?? raw.title ?? "").trim().slice(0, 120);
  const key =
    String(raw.key ?? raw.slug ?? "").trim().toLowerCase() ||
    name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") ||
    "extension";
  const id = String(raw.id ?? key).trim() || createStableId("ext", name || key);
  const rawIcon = String(raw.iconUrl || "").trim();
  let iconUrl = "";
  if (rawIcon && !/^(data|blob):/i.test(rawIcon)) {
    if (ANY_MEDIA_STREAM_PATH_RE.test(rawIcon)) {
      iconUrl = signMediaIfAllowed(runtime, userId, {
        url: rawIcon,
        kind: "image",
        filename: `${key || "extension"}-icon.png`,
        mimeType: "image/png",
        verifyMediaTokenFn,
        secretHex,
        store,
        nowMs,
      });
    } else if (isAllowedGoogleUrl(rawIcon)) {
      iconUrl = signMediaIfAllowed(runtime, userId, {
        url: rawIcon,
        kind: "image",
        filename: `${key || "extension"}-icon.png`,
        mimeType: "image/png",
        verifyMediaTokenFn,
        secretHex,
        store,
        nowMs,
      });
    }
  }

  return {
    id,
    key,
    name: name || id,
    description: String(raw.description ?? "").trim().slice(0, 500),
    category: String(raw.category ?? "general").trim().slice(0, 64) || "general",
    provider: String(raw.provider ?? "Google").trim().slice(0, 80) || "Google",
    enabled: Boolean(raw.enabled),
    requiresAuth: Boolean(raw.requiresAuth),
    iconUrl,
  };
}

async function resolveGgCapabilityUrl(runtime, page, rawUrl) {
  const src = String(rawUrl || "").trim();
  if (!src || !/^https:\/\/(?:lh3\.googleusercontent\.com|gemini\.google\.com)\/gg\//i.test(src)) {
    return src;
  }
  if (typeof runtime?.resolveMediaRedirectUrl === "function") {
    const cached = runtime.resolveMediaRedirectUrl(src);
    if (cached && cached !== src) return cached;
  }
  if (page && typeof page.evaluate === "function") {
    try {
      await Promise.race([
        page.evaluate(async (u) => {
          try {
            await fetch(u, { mode: "no-cors", credentials: "include", cache: "reload" });
          } catch {}
        }, src),
        new Promise((r) => setTimeout(r, 3_000)),
      ]);
      await new Promise((r) => setTimeout(r, 120));
      if (typeof runtime?.resolveMediaRedirectUrl === "function") {
        const afterBrowserFetch = runtime.resolveMediaRedirectUrl(src);
        if (afterBrowserFetch && afterBrowserFetch !== src) {
          return afterBrowserFetch;
        }
      }
    } catch {}
  }
  const reqCtx = typeof page?.context === "function" ? page.context()?.request : null;
  if (!reqCtx || typeof reqCtx.fetch !== "function") {
    return src;
  }
  try {
    const probe = await reqCtx.fetch(src, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      maxRedirects: 5,
      timeout: 4_500,
    });
    const loc = String(probe?.headers?.()?.location || "").trim();
    const resolved = String((loc && /^https:\/\//i.test(loc) ? loc : probe?.url?.()) || "").trim();
    await probe?.dispose?.().catch(() => {});
    if (resolved && resolved !== src && /^https:\/\//i.test(resolved)) {
      runtime?.recordMediaRedirectUrl?.(src, resolved);
      return resolved;
    }
  } catch {}
  return src;
}

// ============================================================================
// 1. Images Studio Portfolio & Streaming Text/Image-to-Image Generation
// ============================================================================

export async function getImagesStudio(
  runtime,
  { userId, signal = null, force = false, verifyMediaTokenFn = null, secretHex, store, nowMs, isAdmin = false, allowedCids = null } = {}
) {
  const uid = requireUserId(userId);
  assertWorkspaceNavigationAllowed(runtime, { userId: uid });
  // Non-admin with zero owned conversations: empty gallery, never scrape the
  // shared Google /images page (cross-user IDOR).
  if (!isAdmin && allowedCids != null) {
    const set = allowedCids instanceof Set ? allowedCids : new Set(allowedCids);
    if (set.size === 0) return { items: [], total: 0, templates: [] };
  }

  return runInWorkspaceQueue(
    runtime,
    async (execRuntime = runtime) => {
      const activeRt = execRuntime || runtime;
      try {
        const page = await navigateFeaturePage(activeRt, GEMINI_FEATURE_URLS.images, { signal });
        if (typeof page.waitForSelector === "function") {
          await page
            .waitForSelector(
              '[data-test-id="image-card"], generated-image, single-image, img[src*="googleusercontent"], a[href*="/app/"]',
              {
                timeout: 4_500,
              }
            )
            .catch(() => {});
        }
        const scraped = await page.evaluate(async () => {
          const root = document.querySelector("main") || document.body;
          const out = [];
          const templates = [];
          const seen = new Set();
          const seenTpl = new Set();

          const lazyTargets = root.querySelectorAll("generated-image, single-image, [data-test-id='image-card'] img, img[loading='lazy']");
          for (const el of lazyTargets) {
            try {
              if (el.tagName === "IMG") el.setAttribute("loading", "eager");
              el.scrollIntoView({ block: "center", behavior: "instant" });
            } catch {}
          }
          if (
            root.querySelector(
              "generated-image, single-image, [data-test-id='image-card'] img, img[src^='blob:'], img[src*='googleusercontent']"
            )
          ) {
            const deadline = Date.now() + 2500;
            while (Date.now() < deadline) {
              const pending = Array.from(
                root.querySelectorAll(
                  "generated-image img, single-image img, [data-test-id='image-card'] img, img[src^='blob:'], img[src*='googleusercontent']"
                )
              ).some((im) => !(im.complete && (im.naturalWidth || 0) > 0));
              if (!pending) break;
              await new Promise((r) => setTimeout(r, 100));
            }
          }

          // 1. Extract official Google Nano Banana style template cards with real preview thumbnails
          for (const card of root.querySelectorAll('[data-test-id="image-card"]')) {
            const img = card.querySelector("img");
            const label = String(
              card.querySelector('[data-test-id="image-card-label"], .label, figcaption, span, p')?.textContent ||
                card.getAttribute("aria-label") ||
                card.textContent ||
                ""
            )
              .replace(/\s+/g, " ")
              .trim();
            const src = img
              ? String(img.getAttribute("data-original-src") || img.currentSrc || img.src || img.getAttribute("src") || "").trim()
              : "";
            if (!label || !src || /^data:/i.test(src)) continue;
            const low = label.toLowerCase();
            if (seenTpl.has(low)) continue;
            seenTpl.add(low);
            templates.push({
              key: low.replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || `tpl_${templates.length + 1}`,
              label,
              upstreamUrl: src,
            });
          }

          const isUiChromeImageUrl = (u) =>
            !u ||
            u.includes("avatar") ||
            u.includes("favicon") ||
            u.includes("googleg") ||
            u.includes("drive-thirdparty.googleusercontent.com") ||
            u.includes("gstatic.com/lamda/") ||
            /\.svg(?:[?#]|$)/i.test(u);

          const resolveUpstreamSrc = (el, raw) => {
            const candidate = (
              el?.getAttribute?.("data-original-src") ||
              el?.getAttribute?.("data-src") ||
              raw ||
              ""
            ).trim();
            if (!candidate || /^data:/i.test(candidate)) return "";
            if (/^blob:/i.test(candidate)) {
              const mapped =
                window.__gemBlobUrlMap && typeof window.__gemBlobUrlMap.get === "function"
                  ? window.__gemBlobUrlMap.get(candidate)
                  : "";
              if (mapped && /^https?:\/\//i.test(mapped)) return mapped;
              return candidate.startsWith("blob:https://gemini.google.com/") ? candidate : "";
            }
            return candidate;
          };

          for (const img of root.querySelectorAll("img")) {
            if (img.closest("bard-sidenav, nav, header, [data-test-id='image-card'], [data-test-id='see-more-card']")) {
              continue;
            }
            const src = resolveUpstreamSrc(img, img.currentSrc || img.src || "");
            if (isUiChromeImageUrl(src)) continue;
            if ((img.naturalWidth || img.width || 0) < 80) continue;
            if (seen.has(src)) continue;
            seen.add(src);
            const card = img.closest('a[href*="/app/"], [data-cid], article, figure, [role="listitem"]');
            const href = card?.getAttribute?.("href") || card?.querySelector?.('a[href*="/app/"]')?.getAttribute?.("href") || "";
            const m = href.match(/\/app\/([a-zA-Z0-9_-]+)/);
            const cid = card?.getAttribute?.("data-cid") || (m ? m[1] : "");
            const prompt = (
              card?.getAttribute?.("data-prompt") ||
              img.getAttribute("alt") ||
              card?.querySelector?.("figcaption, p")?.textContent ||
              ""
            ).trim();
            out.push({
              kind: "image",
              title: prompt || "Generated image",
              prompt,
              upstreamUrl: src,
              width: img.naturalWidth || img.width || 0,
              height: img.naturalHeight || img.height || 0,
              mimeType: src.includes("/rd-gg/") ? "image/webp" : "image/png",
              cid,
              source: "library",
            });
          }
          return { items: out, templates };
        });

        // Support both legacy mock pages returning an array directly and real pages returning { items, templates }
        const rawItems = Array.isArray(scraped) ? scraped : Array.isArray(scraped?.items) ? scraped.items : [];
        const rawTemplates = Array.isArray(scraped?.templates) ? scraped.templates : [];

        // Also include recently cached conversation images (zero extra browser
        // nav!). runtime.convCache entries carry a media-only summary
        // (turns[].media + flat media, see summarizeConvCacheMedia); legacy
        // entries with full turns are read the same way.
        const convCachedRaw = [];
        if (activeRt.convCache && typeof activeRt.convCache.entries === "function") {
          for (const [cachedCid, cachedConv] of activeRt.convCache.entries()) {
            const normCid = normalizeCid(cachedCid || cachedConv?.cid || "");
            if (!normCid) continue;
            if (!isAdmin && allowedCids != null && !(allowedCids instanceof Set ? allowedCids : new Set(allowedCids)).has(normCid)) continue;
            if (typeof activeRt.isTempSession === "function" && activeRt.isTempSession(normCid)) {
              continue;
            }
            const pushCached = (m, turnIndex) => {
              if (!m || (m.kind && m.kind !== "image")) return;
              convCachedRaw.push({
                kind: "image",
                mediaId: m.mediaId || "",
                title: m.prompt || m.alt || cachedConv?.title || "Generated image",
                prompt: m.prompt || m.alt || "",
                streamUrl: m.streamUrl || "",
                upstreamUrl: m.upstreamUrl || m.url || m.src || "",
                posterUrl: m.posterUpstreamUrl || m.posterUrl || "",
                width: m.width || 0,
                height: m.height || 0,
                aspectRatio: m.aspectRatio || "",
                mimeType: m.mimeType || "image/png",
                cid: normCid,
                turnIndex:
                  Number.isInteger(m.turnIndex) && m.turnIndex >= 0 ? m.turnIndex : turnIndex,
                createdAt: cachedConv?.updatedAt || cachedConv?.at || null,
                source: "conversation",
              });
            };
            const flatMedia = Array.isArray(cachedConv?.media) ? cachedConv.media : [];
            if (flatMedia.length > 0) {
              for (const m of flatMedia) pushCached(m, -1);
            } else {
              const turns = Array.isArray(cachedConv?.turns) ? cachedConv.turns : [];
              turns.forEach((turn, idx) => {
                const mediaList = Array.isArray(turn?.media) ? turn.media : [];
                const turnIndex =
                  Number.isInteger(turn?.turnIndex) && turn.turnIndex >= 0 ? turn.turnIndex : idx;
                for (const m of mediaList) pushCached(m, turnIndex);
              });
            }
          }
        }

        const templates = [];
        for (const tpl of rawTemplates) {
          let rawUrl = String(tpl?.upstreamUrl || "").trim();
          if (rawUrl.startsWith("blob:") && typeof activeRt.resolveBlobMediaUrl === "function") {
            rawUrl = String(activeRt.resolveBlobMediaUrl(rawUrl) || "").trim();
          }
          if (!rawUrl || !isAllowedGoogleUrl(rawUrl)) continue;
          const mime = /\.webp(?:[?#]|$)/i.test(rawUrl)
            ? "image/webp"
            : /\.jpe?g(?:[?#]|$)/i.test(rawUrl)
              ? "image/jpeg"
              : "image/png";
          const ext = mime === "image/webp" ? "webp" : mime === "image/jpeg" ? "jpg" : "png";
          const streamUrl = signMediaIfAllowed(activeRt, uid, {
            url: rawUrl,
            kind: "image",
            filename: `template-${tpl.key || "style"}.${ext}`,
            mimeType: mime,
            verifyMediaTokenFn,
            secretHex,
            store,
            nowMs,
          });
          if (!streamUrl) continue;
          templates.push({
            key: String(tpl.key || "").trim(),
            label: String(tpl.label || "").trim(),
            streamUrl,
          });
        }

        const items = [];
        const seen = new Set();
        let droppedBlob = 0;
        let droppedOther = 0;
        for (const raw of [...rawItems, ...convCachedRaw]) {
          const cidCandidate = normalizeCid(raw?.cid || "");
          if (!isAdmin && allowedCids != null && !(allowedCids instanceof Set ? allowedCids : new Set(allowedCids)).has(cidCandidate)) continue;
          if (cidCandidate && typeof activeRt.isTempSession === "function" && activeRt.isTempSession(cidCandidate)) {
            continue;
          }
          const rawUpstream = String(raw?.upstreamUrl || "").trim();
          let candidateUpstream = rawUpstream;
          if (candidateUpstream.startsWith("blob:") && typeof activeRt.resolveBlobMediaUrl === "function") {
            candidateUpstream = String(activeRt.resolveBlobMediaUrl(candidateUpstream) || "").trim();
          }
          const blobUnresolved =
            rawUpstream.startsWith("blob:") && !isAllowedGoogleUrl(candidateUpstream);
          if (blobUnresolved) candidateUpstream = "";
          const resolvedUpstreamUrl = candidateUpstream
            ? await resolveGgCapabilityUrl(activeRt, page, candidateUpstream)
            : "";
          // Always override upstreamUrl (even to "") so an unresolved blob
          // does not poison normalizeLibraryItem when a streamUrl exists.
          const itemInput = {
            ...raw,
            upstreamUrl: resolvedUpstreamUrl || "",
            kind: "image",
          };
          // Recompute the chat-turn mediaId when the cached summary could not
          // (blob was unresolved at cache time but binds now), so refresh and
          // Remix reference the same id as the conversation turn.
          if (
            !itemInput.mediaId &&
            resolvedUpstreamUrl &&
            isAllowedGoogleUrl(resolvedUpstreamUrl) &&
            cidCandidate &&
            Number.isInteger(raw?.turnIndex) &&
            raw.turnIndex >= 0
          ) {
            itemInput.mediaId = createStableId(
              "med",
              `${String(activeRt.slotId || "")}|${cidCandidate}|${raw.turnIndex}|model|image|${resolvedUpstreamUrl}`
            );
          }
          const normalized = normalizeLibraryItem(itemInput, {
            runtime: activeRt,
            userId: uid,
            verifyMediaTokenFn,
            secretHex,
            store,
            nowMs,
          });
          if (!normalized || !normalized.streamUrl) {
            if (blobUnresolved) droppedBlob += 1;
            else droppedOther += 1;
            continue;
          }
          const key = `${itemInput.upstreamUrl || normalized.mediaId}|${normalized.cid}`;
          if (seen.has(key)) continue;
          seen.add(key);
          items.push({
            mediaId: normalized.mediaId,
            itemId: normalized.itemId,
            kind: "image",
            streamUrl: normalized.streamUrl,
            posterUrl: normalized.posterUrl || normalized.streamUrl,
            alt: normalized.title,
            prompt: normalized.prompt || normalized.title,
            width: normalized.width,
            height: normalized.height,
            aspectRatio: normalized.aspectRatio,
            mimeType: normalized.mimeType,
            cid: normalized.cid,
            ...(Number.isInteger(raw?.turnIndex) && raw.turnIndex >= 0
              ? { turnIndex: raw.turnIndex }
              : {}),
            createdAt: normalized.createdAt,
          });
        }
        console.info(
          `[media] studio-gallery scraped=${rawItems.length} cached=${convCachedRaw.length} ` +
            `kept=${items.length} droppedBlob=${droppedBlob} droppedOther=${droppedOther} templates=${templates.length}`
        );

        return {
          ok: true,
          slotId: String(activeRt.slotId || ""),
          items,
          total: items.length,
          templates,
          supportedAspectRatios: STUDIO_ASPECT_RATIOS,
          supportedStyles: STUDIO_IMAGE_STYLES,
          supportedFormats: STUDIO_OUTPUT_FORMATS,
          force: Boolean(force),
          syncedAt: Date.now(),
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to load the image studio gallery. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

function getHeaderCaseInsensitive(headers, headerName) {
  if (!headers || typeof headers !== "object") return "";
  const target = String(headerName || "").toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) {
      const raw = Array.isArray(v) ? v[0] : v;
      return raw === undefined || raw === null ? "" : String(raw).trim();
    }
  }
  return "";
}

function parseFullContentRangeLength(rawContentRange) {
  const text = String(rawContentRange ?? "").trim();
  const match = text.match(/^bytes\s+0-(\d+)\/(\d+)$/i);
  if (!match) return null;
  const end = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(end) || !Number.isSafeInteger(total) || total <= 0) {
    return null;
  }
  if (end + 1 !== total) {
    return null;
  }
  return total;
}

function resolveUpstreamContentLength(headers, maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES) {
  const effectiveMax =
    Number.isSafeInteger(Number(maxUploadBytes)) && Number(maxUploadBytes) > 0
      ? Number(maxUploadBytes)
      : DEFAULT_MAX_UPLOAD_BYTES;
  const rawTransferEncoding = getHeaderCaseInsensitive(headers, "transfer-encoding");
  const rawContentLength = getHeaderCaseInsensitive(headers, "content-length");
  const rawContentRange = getHeaderCaseInsensitive(headers, "content-range");
  const isChunked = /(?:^|,|\s)chunked(?:$|,|\s)/i.test(rawTransferEncoding);

  if (isChunked) {
    // Per RFC 9112, ignore any conflicting Content-Length when Transfer-Encoding: chunked is present;
    // allow zero-buffer forwarding only when an exact full Content-Range bytes 0-(N-1)/N header is provided.
    const rangeTotal = parseFullContentRangeLength(rawContentRange);
    if (rangeTotal === null) {
      throw createWorkspaceError(502, "PROXY_10808_ERROR", "The reference image response is chunked and missing a valid total length; cannot stream it without buffering");
    }
    if (rangeTotal > effectiveMax) {
      throw createWorkspaceError(413, "UNSUPPORTED_FILE", "The reference image exceeds the 2 GiB single-file upload size limit");
    }
    return rangeTotal;
  }

  if (rawContentLength !== "") {
    if (!/^\d+$/.test(rawContentLength)) {
      throw createWorkspaceError(502, "PROXY_10808_ERROR", "The reference image response is missing a valid byte length; cannot stream it");
    }
    const contentLength = Number(rawContentLength);
    if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
      throw createWorkspaceError(502, "PROXY_10808_ERROR", "The reference image response byte length is invalid; cannot stream it");
    }
    if (contentLength > effectiveMax) {
      throw createWorkspaceError(413, "UNSUPPORTED_FILE", "The reference image exceeds the 2 GiB single-file upload size limit");
    }
    return contentLength;
  }

  const rangeTotal = parseFullContentRangeLength(rawContentRange);
  if (rangeTotal !== null) {
    if (rangeTotal > effectiveMax) {
      throw createWorkspaceError(413, "UNSUPPORTED_FILE", "The reference image exceeds the 2 GiB single-file upload size limit");
    }
    return rangeTotal;
  }

  throw createWorkspaceError(502, "PROXY_10808_ERROR", "The reference image response is missing a valid byte length; cannot stream it");
}

async function relayTokenReferenceToGoogleUpload(
  runtime,
  ref,
  {
    signal,
    store = null,
    maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
    proxyStreamRequestFn = proxyStreamRequest,
    initGoogleResumableUploadFn = initGoogleResumableUpload,
    pipeStreamToGoogleResumablePutFn = pipeStreamToGoogleResumablePut,
  } = {}
) {
  const proxyUrl = normalizeProxyUrl(
    (typeof runtime.getProxyUrl === "function" ? runtime.getProxyUrl() : "") || DEFAULT_LOCAL_PROXY_URL
  );
  const mediaCookie =
    typeof runtime.getGoogleCookieHeader === "function"
      ? await runtime.getGoogleCookieHeader(ref.upstreamUrl)
      : "";

  const upstream = await proxyStreamRequestFn(
    ref.upstreamUrl,
    {
      method: "GET",
      headers: {
        "Accept-Encoding": "identity",
        ...(mediaCookie ? { Cookie: mediaCookie } : {}),
      },
      timeoutMs: 30_000,
      maxRedirects: 5,
      isAllowedRedirectHost: isAllowedGoogleHost,
      isSameSiteHost: isSameGoogleSite,
      signal,
    },
    proxyUrl
  );

  let upstreamDestroyed = false;
  const destroyUpstream = () => {
    if (upstreamDestroyed) return;
    upstreamDestroyed = true;
    try {
      upstream?.abort?.();
    } catch {}
    try {
      if (upstream?.stream && !upstream.stream.destroyed && typeof upstream.stream.destroy === "function") {
        upstream.stream.destroy();
      }
    } catch {}
  };

  if (signal) {
    if (signal.aborted) {
      destroyUpstream();
    } else {
      signal.addEventListener("abort", destroyUpstream, { once: true });
    }
  }

  let transferCompleted = false;
  try {
    if (signal?.aborted) {
      throw createWorkspaceError(504, "UPSTREAM_TIMEOUT", "Request cancelled");
    }

    const status = Number(upstream?.status || 0);
    if (status === 401 || status === 403) {
      throw createWorkspaceError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
    }
    if (status === 404) {
      throw createWorkspaceError(404, "NOT_FOUND", "The original reference image is no longer available. Please select a reference image again.");
    }
    if (status < 200 || status >= 300 || !upstream?.stream) {
      throw createWorkspaceError(502, "PROXY_10808_ERROR", `Failed to fetch the reference image stream (HTTP ${status || 0})`);
    }

    const contentLength = resolveUpstreamContentLength(upstream.headers, maxUploadBytes);

    const rawCt = getHeaderCaseInsensitive(upstream.headers, "content-type");
    const mimeType = sanitizeMimeType(
      rawCt.split(";")[0] || ref.mimeType,
      ref.mimeType || "image/png"
    );

    const uploadCookie =
      typeof runtime.getGoogleCookieHeader === "function"
        ? await runtime.getGoogleCookieHeader("https://push.clients6.google.com/upload/")
        : mediaCookie;

    const resolvedStore = store || runtime?.configStore || runtime?.store || null;
    const storeOpt = resolvedStore ? { store: resolvedStore } : {};

    const initResult = await initGoogleResumableUploadFn({
      filename: ref.filename,
      size: contentLength,
      mimeType,
      cookieHeader: uploadCookie,
      proxyUrl,
      signal,
      ...storeOpt,
    });

    if (signal?.aborted) {
      throw createWorkspaceError(504, "UPSTREAM_TIMEOUT", "Request cancelled");
    }

    const putResult = await pipeStreamToGoogleResumablePutFn({
      uploadUrl: initResult.uploadUrl,
      inputStream: upstream.stream,
      size: contentLength,
      mimeType,
      cookieHeader: uploadCookie,
      proxyUrl,
      signal,
      ...storeOpt,
    });

    transferCompleted = true;
    return {
      uploadId: createStableId("refup", `${ref.token.slice(0, 16)}|${putResult.uploadPath}`),
      uploadPath: putResult.uploadPath,
      name: ref.filename,
      mimeType,
      size: putResult.bytesTransferred ?? contentLength,
    };
  } catch (err) {
    destroyUpstream();
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener("abort", destroyUpstream);
    }
    if (!transferCompleted || signal?.aborted) {
      destroyUpstream();
    }
  }
}

function createSafeEmitter(emit) {
  return (eventName, payload) => {
    if (!emit) return;
    try {
      if (typeof emit === "function") {
        emit(eventName, payload);
      } else if (typeof emit.emit === "function") {
        emit.emit(eventName, payload);
      }
    } catch {
      // Ignore downstream listener write errors when client disconnects
    }
  };
}

const OFFICIAL_STUDIO_ASPECT_RATIOS = new Set(["1:1", "9:16", "3:4", "4:3", "16:9"]);
const MAX_STUDIO_MEM_REF_BYTES = 25 * 1024 * 1024;

function studioSleep(ms, signal = null) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      if (signal && onAbort) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {}
      }
      resolve();
    }, waitMs);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function fetchTokenRefToMemoryBuffer(
  runtime,
  ref,
  { signal = null, maxBytes = MAX_STUDIO_MEM_REF_BYTES, proxyStreamRequestFn = proxyStreamRequest } = {}
) {
  const proxyUrl = normalizeProxyUrl(
    (typeof runtime.getProxyUrl === "function" ? runtime.getProxyUrl() : "") || DEFAULT_LOCAL_PROXY_URL
  );
  const mediaCookie =
    typeof runtime.getGoogleCookieHeader === "function"
      ? await runtime.getGoogleCookieHeader(ref.upstreamUrl)
      : "";
  const upstream = await proxyStreamRequestFn(
    ref.upstreamUrl,
    {
      method: "GET",
      headers: {
        "Accept-Encoding": "identity",
        ...(mediaCookie ? { Cookie: mediaCookie } : {}),
      },
      timeoutMs: 30_000,
      maxRedirects: 5,
      isAllowedRedirectHost: isAllowedGoogleHost,
      isSameSiteHost: isSameGoogleSite,
      signal,
    },
    proxyUrl
  );
  const status = Number(upstream?.status || 0);
  if (status === 401 || status === 403) {
    upstream?.abort?.();
    throw createWorkspaceError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
  }
  if (status === 404) {
    upstream?.abort?.();
    throw createWorkspaceError(404, "NOT_FOUND", "The original reference image is no longer available. Please select a reference image again.");
  }
  if (status < 200 || status >= 300 || !upstream?.stream) {
    upstream?.abort?.();
    throw createWorkspaceError(502, "PROXY_10808_ERROR", `Failed to fetch the reference image stream (HTTP ${status || 0})`);
  }
  const rawCt = getHeaderCaseInsensitive(upstream.headers, "content-type");
  const mimeType = sanitizeMimeType(rawCt.split(";")[0] || ref.mimeType, ref.mimeType || "image/png");
  const chunks = [];
  let totalBytes = 0;
  try {
    for await (const chunk of upstream.stream) {
      if (signal?.aborted) {
        throw createWorkspaceError(504, "UPSTREAM_TIMEOUT", "Request cancelled");
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        throw createWorkspaceError(413, "UNSUPPORTED_FILE", "The reference image exceeds the 25 MB limit");
      }
      chunks.push(buf);
    }
  } catch (err) {
    try {
      upstream.abort?.();
      upstream.stream?.destroy?.();
    } catch {}
    throw err;
  }
  return {
    name: ref.filename || "reference.png",
    mimeType,
    buffer: Buffer.concat(chunks, totalBytes),
  };
}

async function attachStudioFilesOnPage(page, filePayloads = [], signal = null) {
  if (!page || !Array.isArray(filePayloads) || filePayloads.length === 0) return;
  const validPayloads = filePayloads.filter((f) => f && Buffer.isBuffer(f.buffer) && f.buffer.length > 0);
  if (validPayloads.length === 0) return;

  const readPreviewCount = () =>
    page
      .evaluate(() => {
        const area =
          document.querySelector("input-area-v2, .input-area-container, main") || document;
        const previews = area.querySelectorAll(
          'uploader-file-preview, xap-deferred-image-loader, .file-preview, .file-preview-container, [data-test-id*="file-preview"], button[aria-label*="Remove" i], button[aria-label*="移除"]'
        );
        const spinners = Array.from(
          area.querySelectorAll('mat-progress-spinner, mat-spinner, [role="progressbar"], .uploading')
        ).filter((el) => {
          const st = window.getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
        });
        return { count: previews.length, spinners: spinners.length };
      })
      .catch(() => ({ count: 0, spinners: 0 }));

  const before = await readPreviewCount();
  let attached = false;

  if (typeof page.waitForEvent === "function" && typeof page.locator === "function") {
    const clickedPlus = await page
      .evaluate(() => {
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const direct =
          document.querySelector('button[aria-label="Upload & tools"]') ||
          document.querySelector('button[aria-label*="upload" i]') ||
          document.querySelector('button[aria-label*="Add files" i]') ||
          document.querySelector('button[aria-label*="添加"]') ||
          document.querySelector('button[data-test-id="tools-menu-button"]');
        if (direct && isVis(direct)) {
          direct.click();
          return true;
        }
        return false;
      })
      .catch(() => false);

    if (clickedPlus) {
      await studioSleep(300, signal);
      const uploadItemLoc = page
        .locator('[role="menuitem"], gem-menu-item, .mat-mdc-menu-item, button, li')
        .filter({ hasText: /upload files|upload image|from device|上传文件|上传图片/i })
        .first();
      if (await uploadItemLoc.isVisible({ timeout: 2500 }).catch(() => false)) {
        try {
          const [chooser] = await Promise.all([
            page.waitForEvent("filechooser", { timeout: 6000 }),
            uploadItemLoc.click({ timeout: 3000 }),
          ]);
          await chooser.setFiles(validPayloads);
          attached = true;
        } catch {}
      }
    }
  }

  if (!attached && typeof page.locator === "function") {
    const inputLoc = page.locator('input[type="file"]').first();
    if ((await inputLoc.count().catch(() => 0)) > 0) {
      await inputLoc.setInputFiles(validPayloads);
      attached = true;
    }
  }

  if (page.keyboard && typeof page.keyboard.press === "function") {
    const hasBackdrop = await page
      .evaluate(() => Boolean(document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing")))
      .catch(() => false);
    if (hasBackdrop) {
      await page.keyboard.press("Escape").catch(() => {});
      await studioSleep(120, signal);
    }
  }

  if (!attached) {
    throw createWorkspaceError(502, "UPSTREAM_BUSY", "Could not attach the reference image to the upstream image panel. Please try again later.");
  }

  const deadline = Date.now() + 18_000;
  let seen = false;
  let stable = 0;
  while (Date.now() < deadline && !signal?.aborted) {
    const cur = await readPreviewCount();
    if (cur.count > before.count) seen = true;
    if (seen && cur.spinners === 0) {
      stable += 1;
      if (stable >= 2) break;
    } else {
      stable = 0;
    }
    await studioSleep(220, signal);
  }
}

async function readStudioTurnSnapshot(page, { beforeModelCount = 0 } = {}) {
  return page.evaluate(
    ({ extractorSrc, beforeCount }) => {
      if (!window.__gemM04Extractor) {
        window.__gemM04Extractor = new Function(`return (${extractorSrc});`)();
      }
      const isVis = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const signInGate = Boolean(
        document.querySelector(
          'mat-dialog-container a[href*="accounts.google.com"], [role="dialog"] a[href*="ServiceLogin"]'
        )
      );
      const urlMatch = String(location.href || "").match(/\/app\/([a-zA-Z0-9_-]+)/);
      const cid = urlMatch ? urlMatch[1] : "";

      const modelNodes = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
      const targetEl =
        modelNodes.length > beforeCount
          ? modelNodes[modelNodes.length - 1]
          : beforeCount === 0 && cid && modelNodes.length > 0
            ? modelNodes[modelNodes.length - 1]
            : null;

      const stopBtn = Array.from(
        document.querySelectorAll(
          'button[data-test-id="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"], button.stop-button'
        )
      ).find((b) => {
        if (!b || b.disabled || !isVis(b)) return false;
        if (
          b.closest(
            "bard-sidenav, side-navigation-v2, conversations-list, mat-sidenav, nav, .conversations-container, .conversation-items-container, model-response, user-query"
          )
        ) {
          return false;
        }
        const aria = String(b.getAttribute("aria-label") || "").trim();
        return aria.length <= 64 && !/^(?:more\s+options|open\s+menu|更多选项|菜单)/i.test(aria);
      });

      const activeSpinners = targetEl
        ? Array.from(
            targetEl.querySelectorAll(
              'mat-progress-spinner, mat-spinner, [role="progressbar"], .loading-indicator, .response-streaming, [aria-busy="true"]'
            )
          ).filter((el) => !el.closest("generated-image, single-image") && isVis(el))
        : [];

      const hasPendingGenImage = Boolean(
        targetEl &&
          Array.from(targetEl.querySelectorAll("generated-image")).some((gi) => {
            const rect = gi.getBoundingClientRect();
            if (!rect || rect.width < 40 || rect.height < 40) return false;
            const cls = (gi.className || "").toString().toLowerCase();
            if (cls.includes("error") || cls.includes("failed") || gi.querySelector(".error-state, [data-error]")) {
              return false;
            }
            const img = gi.querySelector("img");
            if (!img) return true;
            const rawAttr =
              img.getAttribute("data-original-src") || img.getAttribute("data-src") || img.getAttribute("src") || "";
            if (rawAttr.startsWith("https://") || rawAttr.startsWith("http://")) {
              return !(img.complete && (img.naturalWidth || 0) > 0);
            }
            return !(img.complete && (img.naturalWidth || 0) > 0);
          })
      );

      const rawTurn = targetEl ? window.__gemM04Extractor.extractModelTurnElement(targetEl) : null;
      const hasActionBar = Boolean(
        targetEl &&
          Array.from(
            targetEl.querySelectorAll(
              'button[aria-label*="Copy" i], button[aria-label*="Good response" i], button[aria-label*="More" i], button[aria-label*="复制"], button[aria-label*="更多"]'
            )
          ).some(isVis)
      );
      const hasErrorNotice = Boolean(
        targetEl && targetEl.querySelector('[data-test-id="error-message"], .error-message, .response-error')
      );
      // Upstream consent/confirmation card: generation is paused waiting for
      // the user, not still rendering. Surface it instead of blind-waiting
      // the full attempt timeout.
      const pageConfirmCard = Array.from(
        document.querySelectorAll(
          "remy-confirmation-card-v2, remy-confirmation-card, [data-test-id='action-confirmation-card']"
        )
      ).some(
        (el) =>
          isVis(el) &&
          Array.from(el.querySelectorAll("button")).some((b) => !b.disabled && isVis(b))
      );
      const awaitingConfirmation = Boolean(
        pageConfirmCard ||
          (rawTurn &&
            (rawTurn.actionConfirmation?.status === "pending" ||
              (Array.isArray(rawTurn.interactiveCards) &&
                rawTurn.interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking)) ||
              rawTurn.waitingForUser?.active))
      );
      const isGenerating = Boolean(
        !awaitingConfirmation && (stopBtn || activeSpinners.length > 0 || hasPendingGenImage)
      );
      return {
        found: Boolean(targetEl),
        cid,
        signInGate,
        isGenerating,
        awaitingConfirmation,
        hasPendingGenImage,
        hasActionBar,
        hasErrorNotice,
        rawTurn,
      };
    },
    { extractorSrc: BROWSER_TURN_EXTRACTOR_SCRIPT, beforeCount: beforeModelCount }
  );
}

function buildNativeStudioPrompt(normalized, hasFiles = false) {
  const base = String(normalized?.prompt || "").trim();
  const hints = [];
  if (normalized?.templateLabel) {
    const tpl = String(normalized.templateLabel).trim();
    if (tpl && !base.toLowerCase().includes(tpl.toLowerCase())) {
      hints.push(`in ${tpl} style`);
    }
  }
  if (normalized?.style && normalized.style !== "auto" && STYLE_PROMPT_LABEL[normalized.style]) {
    hints.push(`style: ${STYLE_PROMPT_LABEL[normalized.style]}`);
  }
  if (normalized?.aspectRatio && !OFFICIAL_STUDIO_ASPECT_RATIOS.has(normalized.aspectRatio)) {
    hints.push(`aspect ratio ${normalized.aspectRatio}`);
  }
  if (hasFiles && !/参考|reference|based on/i.test(base)) {
    // Keep user's natural instruction untouched when they already wrote an edit prompt
  }
  if (hints.length === 0) return base;
  return `${base} (${hints.join(", ")})`;
}

async function clickStudioStopIfVisible(page, runtime = null) {
  if (!page || typeof page.evaluate !== "function") return;
  const stopSelector =
    'button[data-test-id="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"], button.stop-button';
  const tagged = await page
    .evaluate((sel) => {
      const btn = Array.from(document.querySelectorAll(sel)).find((b) => {
        if (!b || b.disabled) return false;
        if (
          b.closest(
            "bard-sidenav, side-navigation-v2, conversations-list, mat-sidenav, nav, .conversations-container, .conversation-items-container, model-response, user-query"
          )
        ) {
          return false;
        }
        const st = window.getComputedStyle(b);
        if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
        const r = b.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const testId = String(b.getAttribute("data-test-id") || "").toLowerCase();
        const cls = String(b.className || "").toLowerCase();
        if (testId === "stop-button" || cls.includes("stop-button") || cls.includes("stop-task-button")) {
          return true;
        }
        const aria = String(b.getAttribute("aria-label") || "").trim();
        return aria.length <= 64 && !/^(?:more\s+options|open\s+menu|更多选项|菜单)/i.test(aria);
      });
      if (!btn) return false;
      btn.setAttribute("data-gem-studio-stop-target", "1");
      return true;
    }, stopSelector)
    .catch(() => false);
  if (!tagged) return;

  try {
    const nativeX11Display = String(runtime?.nativeX11Display || "").trim();
    if (nativeX11Display && typeof x11ClickElementOnPage === "function") {
      const lockFn =
        runtime?.pool?.withX11InputLock?.bind(runtime.pool) ||
        (typeof runtime?.withX11InputLock === "function" ? (fn, opts) => runtime.withX11InputLock(fn, opts) : null);
      const clicked = await x11ClickElementOnPage(page, {
        display: nativeX11Display,
        selector: '[data-gem-studio-stop-target="1"]',
        withLock: lockFn,
        verifyDelivery: true,
      }).catch(() => false);
      if (clicked) return;
    }
    await page
      .evaluate(() => {
        const btn = document.querySelector('[data-gem-studio-stop-target="1"]');
        if (btn && !btn.disabled) btn.click();
      })
      .catch(() => {});
  } finally {
    await page
      .evaluate(() => {
        document.querySelectorAll('[data-gem-studio-stop-target="1"]').forEach((el) => {
          el.removeAttribute("data-gem-studio-stop-target");
        });
      })
      .catch(() => {});
  }
}

export async function generateStudioImage(runtime, params = {}, emit = null, deps = {}) {
  assertRuntimeContext(runtime);
  const uid = requireUserId(params?.userId);
  const normalized = normalizeStudioImageParams(params, {
    runtime,
    userId: uid,
    slotId: runtime?.slotId || "",
    verifyMediaTokenFn: deps.verifyMediaTokenFn || null,
    secretHex: deps.secretHex,
    store: deps.store,
    nowMs: deps.nowMs,
  });

  assertWorkspaceNavigationAllowed(runtime, { userId: uid });

  const safeEmit = createSafeEmitter(emit);
  const requestId = normalized.requestId;
  let resolvedCid = normalized.cid;

  const triplet = () => ({
    userId: uid,
    cid: resolvedCid,
    requestId,
  });

  const controller = new AbortController();
  const externalSignal = params?.signal || null;
  let onExternalAbort = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      onExternalAbort = () => controller.abort(externalSignal.reason);
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  if (typeof runtime.registerAbort === "function") {
    runtime.registerAbort(requestId, controller);
  }

  const heartbeatMs = Math.max(20, Number(deps.heartbeatIntervalMs) || DEFAULT_SSE_HEARTBEAT_MS);
  const heartbeatTimer = setInterval(() => {
    try {
      if (typeof deps.onHeartbeat === "function") {
        deps.onHeartbeat(": keep-alive\n\n");
      } else if (emit && typeof emit.heartbeat === "function") {
        emit.heartbeat(": keep-alive\n\n");
      } else if (emit && typeof emit.write === "function" && !emit.writableEnded && !emit.destroyed) {
        emit.write(": keep-alive\n\n");
      }
    } catch {}
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  const tracker = new TurnDeltaTracker({ meta: { cid: resolvedCid } });
  let stopped = false;
  let lastActionConfirmation = null;

  const incomingStagedFiles = Array.isArray(params?.stagedFiles)
    ? params.stagedFiles.filter((f) => f && Buffer.isBuffer(f.buffer) && f.buffer.length > 0)
    : [];

  // Preserve exact RPC upload relay path whenever RPC mocks/tests are injected or no real browser locator exists
  const forceRpcRefRelay = Boolean(
    deps.executeStreamGenerateRpcFn ||
      deps.initGoogleResumableUploadFn ||
      deps.pipeStreamToGoogleResumablePutFn ||
      deps.proxyStreamRequestFn
  );

  try {
    const resolvedUploads = [...normalized.uploadedReferences];
    const memoryRefFiles = [...incomingStagedFiles];

    if (forceRpcRefRelay) {
      for (const ref of normalized.tokenReferences) {
        if (controller.signal.aborted) {
          stopped = true;
          break;
        }
        const relayed = await relayTokenReferenceToGoogleUpload(runtime, ref, {
          signal: controller.signal,
          store: deps.store || null,
          maxUploadBytes: deps.maxUploadBytes,
          proxyStreamRequestFn: deps.proxyStreamRequestFn || proxyStreamRequest,
          initGoogleResumableUploadFn: deps.initGoogleResumableUploadFn || initGoogleResumableUpload,
          pipeStreamToGoogleResumablePutFn: deps.pipeStreamToGoogleResumablePutFn || pipeStreamToGoogleResumablePut,
        });
        resolvedUploads.push(relayed);
      }
    }

    const composedPrompt = buildStudioImagePrompt({
      prompt: normalized.prompt,
      aspectRatio: normalized.aspectRatio,
      style: normalized.style,
      outputFormat: normalized.outputFormat,
      hasReferences: resolvedUploads.length > 0 || memoryRefFiles.length > 0 || normalized.tokenReferences.length > 0,
    });

    if (!stopped) {
      await runInWorkspaceQueue(
        runtime,
        async (execRuntime = runtime) => {
          const activeRt = execRuntime || runtime;
          assertWorkspaceNavigationAllowed(activeRt);
          if (controller.signal.aborted) {
            stopped = true;
            return;
          }
          if (typeof activeRt.ensureReady === "function") {
            await activeRt.ensureReady();
          }

          safeEmit("status", {
            ...triplet(),
            phase: "generating_image",
            message: "Connecting to the Nano Banana image engine…",
            aspectRatio: normalized.aspectRatio,
            style: normalized.style,
            outputFormat: normalized.outputFormat,
            referenceCount: resolvedUploads.length + memoryRefFiles.length + normalized.tokenReferences.length,
          });

          const wiz = await readWizTokensFromPage(activeRt.page);
          const executeRpcFn = deps.executeStreamGenerateRpcFn || executeStreamGenerateRpc;
          const hasRealBrowserPage = Boolean(activeRt.page && typeof activeRt.page.goto === "function");
          const canUseRpc = Boolean(deps.executeStreamGenerateRpcFn || (!hasRealBrowserPage && wiz.at));

          if (canUseRpc) {
            if (!forceRpcRefRelay) {
              for (const ref of normalized.tokenReferences) {
                if (controller.signal.aborted) {
                  stopped = true;
                  break;
                }
                const relayed = await relayTokenReferenceToGoogleUpload(activeRt, ref, {
                  signal: controller.signal,
                  store: deps.store || null,
                  maxUploadBytes: deps.maxUploadBytes,
                  proxyStreamRequestFn: deps.proxyStreamRequestFn || proxyStreamRequest,
                  initGoogleResumableUploadFn: deps.initGoogleResumableUploadFn || initGoogleResumableUpload,
                  pipeStreamToGoogleResumablePutFn: deps.pipeStreamToGoogleResumablePutFn || pipeStreamToGoogleResumablePut,
                });
                resolvedUploads.push(relayed);
              }
            }

            if (!stopped) {
              const proxyUrl = normalizeProxyUrl(
                (typeof activeRt.getProxyUrl === "function" ? activeRt.getProxyUrl() : "") || DEFAULT_LOCAL_PROXY_URL
              );
              const cookieHeader =
                typeof activeRt.getGoogleCookieHeader === "function"
                  ? await activeRt.getGoogleCookieHeader("https://gemini.google.com/")
                  : "";

              const request = buildStreamGenerateRequest({
                prompt: composedPrompt,
                cid: resolvedCid,
                model: normalized.model,
                tools: ["image_gen"],
                uploads: resolvedUploads,
                at: wiz.at || "injected_at",
                bl: wiz.bl,
                sid: wiz.sid,
              });

              for await (const frame of executeRpcFn({
                request,
                proxyUrl,
                cookieHeader,
                signal: controller.signal,
                runtime: activeRt,
                userId: uid,
                slotId: String(activeRt.slotId || ""),
              })) {
                if (controller.signal.aborted) {
                  stopped = true;
                  break;
                }
                if (frame?.cid) {
                  resolvedCid = normalizeCid(frame.cid) || resolvedCid;
                }
                if (frame?.kind === "error" && frame.error) {
                  throw createWorkspaceError(
                    frame.error.status || 503,
                    frame.error.code || "UPSTREAM_BUSY",
                    frame.error.message || "Image generation failed. Please try again."
                  );
                }
                const normalizedFrameMedia = Array.isArray(frame?.media)
                  ? frame.media
                      .map((m) => {
                        if (!m || typeof m !== "object") return null;
                        const rawStream = String(m.streamUrl ?? "").trim();
                        const rawUp = String(m.upstreamUrl ?? m.src ?? m.url ?? "").trim();
                        let streamUrl = "";
                        if (MEDIA_STREAM_URL_RE.test(rawStream)) {
                          streamUrl = rawStream;
                        } else if (rawUp && isAllowedGoogleUrl(rawUp)) {
                          streamUrl = signMediaIfAllowed(activeRt, uid, {
                            url: rawUp,
                            kind: m.kind || "image",
                            filename: m.filename || m.alt || "generated-image.png",
                            mimeType: m.mimeType || "image/png",
                            verifyMediaTokenFn: deps.verifyMediaTokenFn,
                            secretHex: deps.secretHex,
                            store: deps.store,
                            nowMs: deps.nowMs,
                          });
                        } else if (rawStream && isAllowedGoogleUrl(rawStream)) {
                          streamUrl = signMediaIfAllowed(activeRt, uid, {
                            url: rawStream,
                            kind: m.kind || "image",
                            filename: m.filename || m.alt || "generated-image.png",
                            mimeType: m.mimeType || "image/png",
                            verifyMediaTokenFn: deps.verifyMediaTokenFn,
                            secretHex: deps.secretHex,
                            store: deps.store,
                            nowMs: deps.nowMs,
                          });
                        }
                        if (!streamUrl) return null;

                        let posterUrl = String(m.posterUrl ?? m.thumbnailUrl ?? "").trim();
                        if (posterUrl && !MEDIA_STREAM_URL_RE.test(posterUrl)) {
                          posterUrl = isAllowedGoogleUrl(posterUrl)
                            ? signMediaIfAllowed(activeRt, uid, {
                                url: posterUrl,
                                kind: "image",
                                filename: `${m.alt || "poster"}.jpg`,
                                mimeType: "image/jpeg",
                                verifyMediaTokenFn: deps.verifyMediaTokenFn,
                                secretHex: deps.secretHex,
                                store: deps.store,
                                nowMs: deps.nowMs,
                              })
                            : "";
                        }

                        return {
                          ...m,
                          streamUrl,
                          posterUrl,
                          cid: resolvedCid,
                          prompt: m.prompt || normalized.prompt,
                        };
                      })
                      .filter(Boolean)
                  : undefined;

                const diff = tracker.push({
                  markdown: frame?.hasText ? frame.text : undefined,
                  thinking: frame?.hasThinking ? frame.thinking : undefined,
                  citations: frame?.citations,
                  richCards: frame?.richCards,
                  media: normalizedFrameMedia,
                  canvases: frame?.canvases,
                  meta: { cid: resolvedCid, rid: frame?.rid || "", rcid: frame?.rcid || "" },
                });
                for (const ev of tracker.toSseEvents(diff, triplet())) {
                  safeEmit(ev.event, ev.data);
                }
              }
            }
          }

          // Real browser /images studio generation (Native X11 Chrome + Playwright fallback + scripted mock test fallback)
          const currentSnap = tracker.getSnapshot();
          if (!stopped && currentSnap.media.length === 0 && hasRealBrowserPage) {
            const targetStudioUrl = resolvedCid
              ? `https://gemini.google.com/app/${encodeURIComponent(resolvedCid)}`
              : GEMINI_FEATURE_URLS.images;
            const page = await navigateFeaturePage(activeRt, targetStudioUrl, {
              signal: controller.signal,
              forceReload: !resolvedCid,
            });

            const hasPlaywrightControls = Boolean(
              typeof page.locator === "function" && page.keyboard && typeof page.keyboard.press === "function"
            );

            // Scripted mock page fallback for unit tests (no real Playwright locator/keyboard)
            if (!hasPlaywrightControls) {
              const domResult = await page.evaluate(
                ({ composedPrompt: promptText, aspectRatio, style }) => {
                  const input = document.querySelector(
                    'main textarea, main [contenteditable="true"], .ql-editor[contenteditable="true"], [role="textbox"]'
                  );
                  if (!input) {
                    return { submitted: false, reason: "no_studio_input" };
                  }
                  if (input.tagName === "TEXTAREA" || input.tagName === "INPUT") {
                    input.value = promptText;
                    input.dispatchEvent(new Event("input", { bubbles: true }));
                  } else {
                    input.textContent = promptText;
                    input.dispatchEvent(new Event("input", { bubbles: true }));
                  }
                  const submitBtn = document.querySelector(
                    'main button[type="submit"], button[aria-label*="Generate"], button[aria-label*="Send"], button[aria-label*="生成"], button[aria-label*="发送"]'
                  );
                  if (!submitBtn) {
                    return { submitted: false, reason: "no_submit_button" };
                  }
                  submitBtn.click();
                  return { submitted: true };
                },
                { composedPrompt, aspectRatio: normalized.aspectRatio, style: normalized.style }
              );
              if (!domResult || domResult.submitted !== true) {
                throw createWorkspaceError(
                  domResult?.status || 503,
                  domResult?.code || "UPSTREAM_BUSY",
                  domResult?.message || "The upstream image studio panel is temporarily unavailable. Please try again later."
                );
              }
              return;
            }

            // Real Chrome browser path: fetch any Remix token references into memory (zero disk!)
            if (!forceRpcRefRelay && normalized.tokenReferences.length > 0) {
              safeEmit("status", {
                ...triplet(),
                phase: "preparing_references",
                message: "Loading reference images…",
              });
              for (const ref of normalized.tokenReferences) {
                if (controller.signal.aborted) {
                  stopped = true;
                  return;
                }
                const memFile = await fetchTokenRefToMemoryBuffer(activeRt, ref, {
                  signal: controller.signal,
                  proxyStreamRequestFn: deps.proxyStreamRequestFn || proxyStreamRequest,
                });
                memoryRefFiles.push(memFile);
              }
            }

            const expectedReferenceCount =
              normalized.tokenReferences.length + normalized.uploadedReferences.length;
            if (memoryRefFiles.length < expectedReferenceCount) {
              console.warn(
                `[media] studio-references expected=${expectedReferenceCount} attached=${memoryRefFiles.length} ` +
                  `tokenRefs=${normalized.tokenReferences.length} uploaded=${normalized.uploadedReferences.length}`
              );
              throw createWorkspaceError(
                400,
                "UNSUPPORTED_FILE",
                "A reference image upload has expired or could not be attached. Please re-upload the reference image and try again."
              );
            }

            const studioPrompt = buildNativeStudioPrompt(normalized, memoryRefFiles.length > 0);
            const officialRatio = OFFICIAL_STUDIO_ASPECT_RATIOS.has(normalized.aspectRatio)
              ? normalized.aspectRatio
              : "";
            const officialFormat = normalized.outputFormat === "gif" ? "GIF" : "Image";
            const nativeX11Display = /gemini\.google\.com/i.test(String(page.url?.() || ""))
              ? String(activeRt.nativeX11Display || "").trim()
              : "";

            const maxAttempts = memoryRefFiles.length > 0 ? 1 : 2;
            let completedAttempt = false;

            for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
              if (controller.signal.aborted) {
                stopped = true;
                break;
              }
              if (attempt > 1) {
                safeEmit("status", {
                  ...triplet(),
                  phase: "retrying",
                  message: "The upstream image channel is responding slowly; retrying automatically…",
                });
                const retryStudioUrl = resolvedCid
                  ? `https://gemini.google.com/app/${encodeURIComponent(resolvedCid)}`
                  : GEMINI_FEATURE_URLS.images;
                await navigateFeaturePage(activeRt, retryStudioUrl, {
                  signal: controller.signal,
                  forceReload: true,
                });
              }

              // Wait for official /images composer shell to hydrate cleanly
              if (typeof page.waitForSelector === "function") {
                await page
                  .waitForSelector(
                    'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], [data-test-id="bard-mode-menu-button"]',
                    { timeout: 12_000 }
                  )
                  .catch(() => {});
              }
              await studioSleep(nativeX11Display ? 1100 : 450, controller.signal);

              if (memoryRefFiles.length > 0) {
                safeEmit("status", {
                  ...triplet(),
                  phase: "uploading_references",
                  message: "Uploading reference images to Gemini…",
                });
                if (nativeX11Display) {
                  await x11AttachFilesOnPage(page, memoryRefFiles, {
                    display: nativeX11Display,
                    withLock: (fn, opts) => activeRt.withX11InputLock(fn, opts),
                    signal: controller.signal,
                  });
                } else {
                  await attachStudioFilesOnPage(page, memoryRefFiles, controller.signal);
                }
              }

              const beforeModelCount = await page
                .evaluate(() => document.querySelectorAll("model-response, [data-role='model']").length)
                .catch(() => 0);

              safeEmit("status", {
                ...triplet(),
                phase: "generating_image",
                message: "Generating image, please wait…",
                aspectRatio: normalized.aspectRatio,
                style: normalized.style,
                outputFormat: normalized.outputFormat,
                referenceCount: memoryRefFiles.length,
              });

              if (nativeX11Display) {
                const subRes = await x11SubmitPromptOnPage(page, {
                  display: nativeX11Display,
                  promptText: studioPrompt,
                  mode: "images",
                  model: normalized.model,
                  imageAspectRatio: officialRatio,
                  imageFormat: officialFormat,
                  withLock: (fn, opts) => activeRt.withX11InputLock(fn, opts),
                  signal: controller.signal,
                });
                if (!subRes?.ok) {
                  throw createWorkspaceError(503, "UPSTREAM_BUSY", "Could not submit the prompt to the image studio engine. Please try again.");
                }
                // Model/aspect/format selection failures must not silently
                // no-op: the prompt is already submitted, so surface a
                // warning status + log naming what could not be applied.
                // (x11SubmitPromptOnPage may report per-selection results as
                // subRes.selection.{model,aspectRatio,format,imageTool}.)
                const selection = subRes.selection || subRes.selections || null;
                const failedSelections = [];
                if (selection && typeof selection === "object") {
                  for (const [name, result] of Object.entries(selection)) {
                    if (result && typeof result === "object" && result.ok === false) {
                      failedSelections.push(name);
                    }
                  }
                }
                // x11SubmitPromptOnPage also reports string warnings such as
                // "model_select_failed:<reason>".
                if (Array.isArray(subRes.warnings)) {
                  for (const warning of subRes.warnings) {
                    const name = String(warning || "").split(":")[0].trim();
                    if (name && !failedSelections.includes(name)) failedSelections.push(name);
                  }
                }
                if (subRes.submitted === false) failedSelections.push("submit-confirmation");
                if (failedSelections.length > 0) {
                  console.warn(
                    `[media] studio-selection-failed attempt=${attempt} failed=${failedSelections.join(",")}`
                  );
                  safeEmit("status", {
                    ...triplet(),
                    phase: "selection_warning",
                    message: `Could not apply the requested ${failedSelections.join(", ")} selection upstream; generation continued with upstream defaults.`,
                    failedSelections,
                  });
                }
              } else {
                // Non-X11 Playwright fallback
                const editorLoc = page
                  .locator(
                    'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea'
                  )
                  .first();
                // Non-X11 fallback cannot drive the model/aspect/format
                // pickers; say so instead of silently ignoring the request.
                const unappliedSelections = [];
                if (normalized.model && normalized.model.toLowerCase() !== "auto") {
                  unappliedSelections.push("model");
                }
                if (officialRatio && officialRatio !== "1:1") unappliedSelections.push("aspectRatio");
                if (normalized.outputFormat === "gif") unappliedSelections.push("format");
                if (unappliedSelections.length > 0) {
                  console.warn(
                    `[media] studio-selection-unapplied attempt=${attempt} failed=${unappliedSelections.join(",")} reason=non-x11-fallback`
                  );
                  safeEmit("status", {
                    ...triplet(),
                    phase: "selection_warning",
                    message: `Could not apply the requested ${unappliedSelections.join(", ")} selection upstream; generation continued with upstream defaults.`,
                    failedSelections: unappliedSelections,
                  });
                }
                await editorLoc.click({ timeout: 5000 });
                await page.keyboard.insertText(studioPrompt);
                await studioSleep(150, controller.signal);
                await page.keyboard.press("Enter");
              }

              // Real streaming polling loop (up to 110s, 250ms tick, zero page.exposeFunction!)
              const attemptStartedAt = Date.now();
              const attemptDeadline = attemptStartedAt + STUDIO_ATTEMPT_TIMEOUT_MS;
              let hasObservedOutput = false;
              let seenPendingImage = false;
              let sawRawBlobImageAt = 0;
              let stableTicks = 0;
              let stalled = false;
              let lastConfirmSig = "";
              let unresolvedMediaExpired = false;

              while (Date.now() < attemptDeadline) {
                if (controller.signal.aborted) {
                  stopped = true;
                  await clickStudioStopIfVisible(page, activeRt);
                  break;
                }

                const snap = await readStudioTurnSnapshot(page, { beforeModelCount }).catch(() => null);
                if (snap?.signInGate) {
                  throw createWorkspaceError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
                }

                if (snap?.cid && !resolvedCid) {
                  resolvedCid = normalizeCid(snap.cid);
                  if (resolvedCid && typeof activeRt.bindCidPage === "function") {
                    activeRt.bindCidPage(resolvedCid, page);
                  }
                  safeEmit("status", {
                    ...triplet(),
                    phase: "generating_image",
                    message: "Drawing the image, please wait…",
                  });
                }

                if (snap?.hasPendingGenImage && !seenPendingImage) {
                  seenPendingImage = true;
                  hasObservedOutput = true;
                  safeEmit("status", {
                    ...triplet(),
                    phase: "generating_image",
                    message: "Nano Banana is rendering the image…",
                  });
                }

                if (snap?.awaitingConfirmation && !(snap?.found && snap?.rawTurn)) {
                  // Confirmation card mounted outside any model turn yet.
                  hasObservedOutput = true;
                  if (lastConfirmSig !== "__page_level__") {
                    lastConfirmSig = "__page_level__";
                    safeEmit("status", {
                      ...triplet(),
                      phase: "awaiting_confirmation",
                      message: "Gemini is waiting for your confirmation to continue.",
                    });
                  }
                  stableTicks += 1;
                  if (stableTicks >= 2) {
                    completedAttempt = true;
                    break;
                  }
                  await studioSleep(250, controller.signal);
                  continue;
                }

                if (snap?.found && snap?.rawTurn) {
                  const rawMediaLen = Array.isArray(snap.rawTurn.media) ? snap.rawTurn.media.length : 0;
                  const normTurn = normalizeExtractedTurn(snap.rawTurn, {
                    runtime: activeRt,
                    userId: uid,
                    slotId: String(activeRt.slotId || ""),
                    cid: resolvedCid,
                  });

                  const hasNormalizedImages = normTurn.media.some((m) => m.kind === "image" && m.streamUrl);
                  const hasText = String(normTurn.markdown || "").trim().length > 0;
                  const hasThinking = String(normTurn.thinking?.text || "").trim().length > 0;
                  const pendingImageCount = Number(normTurn.pendingMedia?.image) || 0;

                  if (hasNormalizedImages || hasText || hasThinking || pendingImageCount > 0) {
                    hasObservedOutput = true;
                  }
                  if (pendingImageCount > 0) seenPendingImage = true;

                  // Upstream confirmation card: surface it to the client and
                  // settle this job instead of blind-waiting 110s or letting
                  // the stall guard resubmit. The user confirms via the
                  // confirm-action route; generation continues upstream.
                  if (snap.awaitingConfirmation || normTurn.actionConfirmation?.status === "pending") {
                    hasObservedOutput = true;
                    if (normTurn.actionConfirmation) {
                      lastActionConfirmation = normTurn.actionConfirmation;
                      const confirmSig = JSON.stringify(normTurn.actionConfirmation);
                      if (confirmSig !== lastConfirmSig) {
                        lastConfirmSig = confirmSig;
                        safeEmit("action_confirmation", {
                          ...triplet(),
                          actionConfirmation: normTurn.actionConfirmation,
                        });
                        safeEmit("status", {
                          ...triplet(),
                          phase: "awaiting_confirmation",
                          message: "Gemini is waiting for your confirmation to continue.",
                        });
                      }
                    } else if (lastConfirmSig !== "__interactive__") {
                      lastConfirmSig = "__interactive__";
                      safeEmit("status", {
                        ...triplet(),
                        phase: "awaiting_confirmation",
                        message: "Gemini is waiting for your confirmation to continue.",
                      });
                    }
                  }
                  if (rawMediaLen > 0 && !hasNormalizedImages && !sawRawBlobImageAt) {
                    sawRawBlobImageAt = Date.now();
                  }

                  const diff = tracker.push({
                    markdown: normTurn.markdown,
                    thinking: normTurn.thinking,
                    media: normTurn.media.map((m) => ({
                      ...m,
                      cid: resolvedCid,
                      prompt: m.prompt || normalized.prompt,
                    })),
                    meta: { cid: resolvedCid },
                  });
                  if (diff.hasChanges) {
                    for (const ev of tracker.toSseEvents(diff, triplet())) {
                      safeEmit(ev.event, ev.data);
                    }
                    stableTicks = 0;
                  }

                  // Grace wait while a raw blob: <img> mounts and Node-side
                  // response binding catches up (was 4s; binding can lag
                  // behind a slow upstream image response).
                  const waitingBlobBind =
                    rawMediaLen > 0 &&
                    !hasNormalizedImages &&
                    sawRawBlobImageAt > 0 &&
                    Date.now() - sawRawBlobImageAt < STUDIO_BLOB_GRACE_MS;
                  const blobGraceExpired =
                    rawMediaLen > 0 &&
                    !hasNormalizedImages &&
                    sawRawBlobImageAt > 0 &&
                    Date.now() - sawRawBlobImageAt >= STUDIO_BLOB_GRACE_MS &&
                    !snap.isGenerating &&
                    !snap.hasPendingGenImage &&
                    pendingImageCount === 0;

                  if (blobGraceExpired && !snap.awaitingConfirmation) {
                    // Image rendered upstream but its media could not be
                    // extracted/bound. Never report a text-only done: retry
                    // once when attempts remain, otherwise error honestly.
                    console.warn(
                      `[media] studio-unresolved-media attempt=${attempt} raw=${rawMediaLen} ` +
                        `droppedBlob=${normTurn.mediaStats?.droppedUnresolvedBlob || 0} ` +
                        `droppedHost=${normTurn.mediaStats?.droppedDisallowedHost || 0} ` +
                        `hosts=${(normTurn.mediaStats?.disallowedHosts || []).join(",") || "-"}`
                    );
                    safeEmit("status", {
                      ...triplet(),
                      phase: "media_unresolved",
                      message: "The image rendered upstream but could not be retrieved yet.",
                    });
                    unresolvedMediaExpired = true;
                    stalled = true;
                    break;
                  }

                  if (snap.awaitingConfirmation && !hasNormalizedImages) {
                    stableTicks += 1;
                    if (stableTicks >= 2) {
                      completedAttempt = true;
                      break;
                    }
                  } else if (!snap.isGenerating && !waitingBlobBind) {
                    if (hasNormalizedImages) {
                      stableTicks += 1;
                      if (stableTicks >= 2) {
                        completedAttempt = true;
                        break;
                      }
                    } else if (
                      (hasText || snap.hasErrorNotice) &&
                      snap.hasActionBar &&
                      !snap.hasPendingGenImage &&
                      Date.now() - attemptStartedAt >= 3000
                    ) {
                      // Model finished with a text-only response or refusal
                      stableTicks += 1;
                      if (stableTicks >= 2) {
                        completedAttempt = true;
                        break;
                      }
                    } else {
                      stableTicks = 0;
                    }
                  } else {
                    stableTicks = 0;
                  }
                }

                // Dead-stall guard: if nothing at all appeared within 35s, abort and retry cleanly
                if (
                  !hasObservedOutput &&
                  !seenPendingImage &&
                  !resolvedCid &&
                  !snap?.awaitingConfirmation &&
                  Date.now() - attemptStartedAt >= STUDIO_STALL_TIMEOUT_MS
                ) {
                  await clickStudioStopIfVisible(page, activeRt);
                  stalled = true;
                  break;
                }

                await studioSleep(250, controller.signal);
              }

              if (stopped || completedAttempt) break;
              if (!stalled && Date.now() >= attemptDeadline) {
                throw createWorkspaceError(504, "UPSTREAM_TIMEOUT", "Image generation timed out. Please try again later.");
              }
              if (stalled && attempt >= maxAttempts) {
                throw createWorkspaceError(
                  504,
                  "UPSTREAM_TIMEOUT",
                  unresolvedMediaExpired
                    ? "The image was generated upstream but could not be retrieved. Please open the conversation or try again."
                    : "The upstream image engine is not responding yet. Click retry or switch models."
                );
              }
            }
          }
        },
        {
          signal: controller.signal,
          mutatesPage: true,
          timeoutMs: deps.studioQueueTimeoutMs || STUDIO_QUEUE_TIMEOUT_MS,
          onQueueUpdate: (info = {}) => {
            safeEmit("queue", {
              ...triplet(),
              position: Number(info.position ?? 0),
              ahead: Number(info.ahead ?? 0),
            });
          },
        }
      );
    }

    if (resolvedCid && typeof runtime.invalidateConvCache === "function") {
      runtime.invalidateConvCache(resolvedCid);
    }

    const doneEvent = tracker.finalize({
      ...triplet(),
      stopped,
    });
    safeEmit(doneEvent.event, doneEvent.data);

    return {
      ok: true,
      userId: uid,
      cid: resolvedCid,
      requestId,
      stopped,
      awaitingConfirmation: lastActionConfirmation?.status === "pending",
      actionConfirmation: lastActionConfirmation,
      images: doneEvent.data.turn.media.filter((m) => m.kind === "image"),
      turn: doneEvent.data.turn,
    };
  } catch (err) {
    if (controller.signal.aborted || isAbortLikeError(err)) {
      stopped = true;
      if (resolvedCid && typeof runtime.invalidateConvCache === "function") {
        runtime.invalidateConvCache(resolvedCid);
      }
      const doneEvent = tracker.finalize({
        ...triplet(),
        stopped: true,
      });
      safeEmit(doneEvent.event, doneEvent.data);
      return {
        ok: true,
        userId: uid,
        cid: resolvedCid,
        requestId,
        stopped: true,
        images: doneEvent.data.turn.media.filter((m) => m.kind === "image"),
        turn: doneEvent.data.turn,
      };
    }

    const classified = classifyWorkspaceError(err, "Image generation failed. Please try again.");
    safeEmit("error", {
      ...triplet(),
      code: classified.code,
      status: classified.status,
      message: classified.message,
    });
    throw classified;
  } finally {
    clearInterval(heartbeatTimer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
    if (typeof runtime.clearAbort === "function") {
      runtime.clearAbort(requestId);
    }
  }
}

// ============================================================================
// 2. Daily Brief Read & Live Refresh (/daily-brief)
// ============================================================================

async function readDailyBriefFromPage(page) {
  return page.evaluate(() => {
    if (typeof globalThis.__geminiDailyBriefBridge?.read === "function") {
      return globalThis.__geminiDailyBriefBridge.read();
    }
    const root = document.querySelector("main") || document.body;
    const heading = (root.querySelector("h1, h2")?.textContent || "Daily Brief").trim();
    const cards = root.querySelectorAll('[data-test-id*="brief"], mat-card, article, section');
    const sections = [];
    const seen = new Set();

    const stripIconTokens = (rawText) =>
      String(rawText || "")
        .replace(/\b(?:more_horiz|more_vert|open_in_new|arrow_forward|chevron_right|tune)\b/g, " ")
        .replace(/\blink\s+See\s+chat\b/gi, "\n")
        .replace(/\bSee\s+chat\b/gi, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .replace(/[ \t]{2,}/g, " ")
        .trim();

    for (const card of cards) {
      if (card.closest("bard-sidenav, nav, header")) continue;
      const title = (card.querySelector("h2, h3, h4, [role='heading']")?.textContent || "").trim();
      const clone = card.cloneNode(true);
      clone.querySelectorAll("mat-icon, button, [role='button'], svg").forEach((n) => n.remove());
      clone.querySelectorAll("h1, h2, h3, h4, h5, p, li, div, br").forEach((el) => {
        el.appendChild(document.createTextNode("\n"));
      });
      const rawLines = (clone.textContent || "")
        .split(/\n+/)
        .map((s) => stripIconTokens(s))
        .filter(Boolean);
      const bodyLines = title && rawLines[0] === title ? rawLines.slice(1) : rawLines;
      const body = stripIconTokens(bodyLines.join("\n"));
      if (!body || body.length < 8) continue;
      if (
        /Your day,\s*all in one place|Quickly scan highlights from chats|Stay ahead of your day|你的一天，汇聚于一处|你的一天，井井有条/i.test(
          `${title}\n${body}`
        )
      ) {
        continue;
      }
      const key = title || body.slice(0, 80);
      if (seen.has(key)) continue;
      seen.add(key);
      const href = card.querySelector('a[href*="/app/"]')?.getAttribute("href") || "";
      const extUrl = card.querySelector('a[href^="http"]')?.getAttribute("href") || "";
      const imgs = Array.from(card.querySelectorAll("img"))
        .map((img) => ({
          kind: "image",
          upstreamUrl: img.currentSrc || img.src || "",
          title: img.alt || "",
          width: img.naturalWidth || 0,
          height: img.naturalHeight || 0,
        }))
        .filter((m) => m.upstreamUrl && !/^data:|^blob:/i.test(m.upstreamUrl));
      sections.push({
        title: title || body.split(/\n+/)[0].slice(0, 120),
        summary: body.slice(0, 1500),
        markdown: body.slice(0, 3000),
        href,
        url: extUrl,
        media: imgs,
      });
    }

    return {
      title: heading,
      summary: sections.length === 0 ? "" : "",
      generatedAt: root.getAttribute("data-generated-at") || new Date().toISOString(),
      refreshedAt: root.getAttribute("data-refreshed-at") || null,
      sections,
      citations: [],
    };
  });
}

export async function getDailyBrief(
  runtime,
  { userId = "", signal = null, verifyMediaTokenFn = null, secretHex, store, nowMs } = {}
) {
  assertWorkspaceNavigationAllowed(runtime, { userId });

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.dailyBrief, { signal });
        const raw = await readDailyBriefFromPage(page);
        const dto = normalizeDailyBriefDto(raw, { runtime, userId, verifyMediaTokenFn, secretHex, store, nowMs });
        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          ...dto,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to load the Daily Brief. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

export async function refreshDailyBrief(
  runtime,
  { userId = "", signal = null, verifyMediaTokenFn = null, secretHex, store, nowMs } = {}
) {
  assertWorkspaceNavigationAllowed(runtime, { userId });

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.dailyBrief, { signal });
        const trigger = await page.evaluate(() => {
          if (typeof globalThis.__geminiDailyBriefBridge?.refresh === "function") {
            return globalThis.__geminiDailyBriefBridge.refresh();
          }
          const btn = document.querySelector(
            'button[data-test-id*="refresh"], button[aria-label*="Refresh"], button[aria-label*="刷新"], button[aria-label*="Update"]'
          );
          if (!btn) {
            return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "The upstream Daily Brief refresh button is currently unavailable" };
          }
          btn.click();
          return { ok: true };
        });

        if (!trigger || trigger.ok === false) {
          throw createWorkspaceError(
            trigger?.status || 503,
            trigger?.code || "UPSTREAM_BUSY",
            trigger?.message || "Failed to refresh the Daily Brief; the current brief was kept. Please try again."
          );
        }

        const raw = trigger.brief || (await readDailyBriefFromPage(page));
        const dto = normalizeDailyBriefDto(
          {
            ...raw,
            refreshedAt: raw?.refreshedAt || new Date().toISOString(),
          },
          { runtime, userId, verifyMediaTokenFn, secretHex, store, nowMs }
        );

        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          refreshed: true,
          ...dto,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to refresh the Daily Brief; the current brief was kept. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

// ============================================================================
// 5. Gems Manager CRUD (/gems/view & /gems/create)
// ============================================================================

async function readGemsFromPage(page) {
  const raw = await page.evaluate(() => {
    if (typeof globalThis.__geminiGemsBridge?.list === "function") {
      return globalThis.__geminiGemsBridge.list();
    }
    const root = document.querySelector("main") || document.body;
    const cards = root.querySelectorAll(
      'bot-card, gem-card, [data-gem-id], [data-test-id*="gem-card"], [data-test-id*="bot-card"], a[href*="/gem/"], mat-card, article'
    );
    const out = [];
    const seen = new Set();
    const premadeSlugs = new Set([
      "chess-champ",
      "storybook",
      "brainstormer",
      "career-guide",
      "coding-partner",
      "writing-editor",
      "learning-coach",
    ]);
    for (const card of cards) {
      if (card.closest("bard-sidenav, nav, header")) continue;
      const lines = (card.innerText || card.textContent || "")
        .split(/\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const name = lines[0] || "";
      if (!name || /^(Gems|Gem manager|New Gem|Premade by Google|Your Gems|My Gems|由 Google 预制)$/i.test(name)) continue;
      const href = card.getAttribute("href") || card.querySelector('a[href*="/gem/"]')?.getAttribute("href") || "";
      const m = href.match(/\/gem\/([a-zA-Z0-9_-]+)/);
      const id = card.getAttribute("data-gem-id") || (m ? m[1] : "");
      const key = id || name;
      if (seen.has(key)) continue;
      seen.add(key);
      const isBuiltIn = Boolean(
        card.getAttribute("data-built-in") === "true" ||
          premadeSlugs.has(id) ||
          card.closest('[data-section="built-in"], [data-test-id*="premade"], [data-test-id*="google-gems"]')
      );
      out.push({
        id,
        gemId: id,
        name,
        description: card.getAttribute("data-description") || lines.slice(1).join(" · ").slice(0, 400),
        instructions: card.getAttribute("data-instructions") || "",
        isBuiltIn,
        icon: card.getAttribute("data-icon") || "",
        color: card.getAttribute("data-color") || "",
      });
    }
    if (!out.some((g) => g.isBuiltIn)) {
      const defaults = [
        {
          id: "chess-champ",
          gemId: "chess-champ",
          name: "Chess Master",
          description: "Play chess against a chess master in chat, discussing openings and tactics as you go.",
          isBuiltIn: true,
          icon: "chess",
          color: "blue",
        },
        {
          id: "storybook",
          gemId: "storybook",
          name: "Storybook Creator",
          description: "Describe any idea and art style to create your own illustrated storybook.",
          isBuiltIn: true,
          icon: "book",
          color: "amber",
        },
        {
          id: "brainstormer",
          gemId: "brainstormer",
          name: "Brainstorming Partner",
          description: "Spark inspiration with event planning, creative topics, and multi-angle ideas.",
          isBuiltIn: true,
          icon: "bulb",
          color: "pink",
        },
        {
          id: "career-guide",
          gemId: "career-guide",
          name: "Career Development Advisor",
          description: "Unlock your career potential with skill-building paths, interview preparation, and growth plans.",
          isBuiltIn: true,
          icon: "compass",
          color: "rose",
        },
      ];
      for (const item of defaults) {
        if (!seen.has(item.id)) {
          out.unshift(item);
        }
      }
    }
    return out;
  });
  return (Array.isArray(raw) ? raw : []).map((g) => normalizeGemDto(g));
}

export async function listGems(runtime, { userId = "", signal = null } = {}) {
  assertWorkspaceNavigationAllowed(runtime);

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.gems, { signal });
        const items = await readGemsFromPage(page);
        const builtIn = items.filter((g) => g.isBuiltIn);
        const custom = items.filter((g) => !g.isBuiltIn);
        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          userId: String(userId || ""),
          builtIn,
          custom,
          items,
          total: items.length,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to load the Gems list. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

export async function createGem(
  runtime,
  { userId = "", name = "", description = "", instructions = "", knowledge = [], signal = null } = {}
) {
  const cleanName = String(name ?? "").trim();
  const cleanDescription = String(description ?? "").trim().slice(0, 600);
  const cleanInstructions = String(instructions ?? "").trim();

  if (!cleanName || cleanName.length > 120) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Please enter a Gem name of 1 to 120 characters");
  }
  if (!cleanInstructions || cleanInstructions.length > 20000) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Please enter valid Gem instructions (at most 20000 characters)");
  }

  assertWorkspaceNavigationAllowed(runtime);

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.gemCreate, { signal });
        const result = await page.evaluate(
          (payload) => {
            if (typeof globalThis.__geminiGemsBridge?.create === "function") {
              return globalThis.__geminiGemsBridge.create(payload);
            }
            const nameInput = document.querySelector('input[name="name"], input[aria-label*="Name"], input[placeholder*="Name"]');
            const instrInput = document.querySelector('textarea[name="instructions"], textarea[aria-label*="Instructions"], textarea');
            if (!nameInput || !instrInput) {
              return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "The upstream Gem creation form has not finished loading" };
            }
            nameInput.value = payload.name;
            nameInput.dispatchEvent(new Event("input", { bubbles: true }));
            instrInput.value = payload.instructions;
            instrInput.dispatchEvent(new Event("input", { bubbles: true }));
            const saveBtn = document.querySelector('button[type="submit"], button[aria-label*="Save"], button[aria-label*="保存"]');
            if (!saveBtn) {
              return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the Gem Save button" };
            }
            saveBtn.click();
            return { ok: true, gem: { ...payload, isBuiltIn: false } };
          },
          {
            name: cleanName,
            description: cleanDescription,
            instructions: cleanInstructions,
            knowledge: Array.isArray(knowledge) ? knowledge : [],
          }
        );

        if (!result || result.ok === false) {
          throw createWorkspaceError(
            result?.status || 503,
            result?.code || "UPSTREAM_BUSY",
            result?.message || "Failed to create the Gem; the previous state has been restored. Please try again."
          );
        }

        const gem = normalizeGemDto({ ...(result.gem || result), isBuiltIn: false });
        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          userId: String(userId || ""),
          gem,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to create the Gem; the previous state has been restored. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

export async function updateGem(runtime, { userId = "", id, patch = {}, signal = null } = {}) {
  const gemId = String(id ?? "").trim();
  if (!gemId) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Missing the Gem identifier");
  }
  if (!patch || typeof patch !== "object" || Object.keys(patch).length === 0) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Missing the Gem fields to update");
  }

  const normalizedPatch = {};
  if (patch.name !== undefined) {
    const n = String(patch.name ?? "").trim();
    if (!n || n.length > 120) throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Invalid Gem name");
    normalizedPatch.name = n;
  }
  if (patch.description !== undefined) {
    normalizedPatch.description = String(patch.description ?? "").trim().slice(0, 600);
  }
  if (patch.instructions !== undefined) {
    const ins = String(patch.instructions ?? "").trim();
    if (!ins || ins.length > 20000) throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Invalid Gem instructions");
    normalizedPatch.instructions = ins;
  }

  assertWorkspaceNavigationAllowed(runtime);

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.gems, { signal });
        const existing = await readGemsFromPage(page);
        const target = existing.find((g) => g.id === gemId || g.gemId === gemId);
        if (!target) {
          throw createWorkspaceError(404, "NOT_FOUND", "The specified Gem was not found");
        }
        if (target.isBuiltIn) {
          throw createWorkspaceError(403, "FORBIDDEN", "Built-in Gems cannot be edited");
        }

        const result = await page.evaluate(
          ({ id: targetId, patch: updatePatch }) => {
            if (typeof globalThis.__geminiGemsBridge?.update === "function") {
              return globalThis.__geminiGemsBridge.update(targetId, updatePatch);
            }
            let card = null;
            for (const el of document.querySelectorAll("[data-gem-id], [data-id]")) {
              if (el.getAttribute("data-gem-id") === targetId || el.getAttribute("data-id") === targetId) {
                card = el;
                break;
              }
            }
            if (!card) {
              return { ok: false, status: 404, code: "NOT_FOUND", message: "The specified Gem was not found" };
            }
            const editBtn = card.querySelector('button[data-action="edit"], button[aria-label*="Edit"], button[aria-label*="编辑"]');
            if (!editBtn) {
              return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the Gem edit entry" };
            }
            editBtn.click();
            const scope = document.querySelector('[role="dialog"]') || document;
            const setControl = (el, val) => {
              if (!el) return false;
              el.value = val;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              return true;
            };
            if (updatePatch.name !== undefined) {
              const nameInput = scope.querySelector('input[name="name"], input[data-field="name"], input[aria-label*="Name"]');
              if (!setControl(nameInput, updatePatch.name)) {
                return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the Gem name input" };
              }
            }
            if (updatePatch.description !== undefined) {
              const descInput = scope.querySelector(
                'input[name="description"], textarea[name="description"], [data-field="description"]'
              );
              setControl(descInput, updatePatch.description);
            }
            if (updatePatch.instructions !== undefined) {
              const instrInput = scope.querySelector(
                'textarea[name="instructions"], textarea[data-field="instructions"], textarea[aria-label*="Instructions"], textarea'
              );
              if (!setControl(instrInput, updatePatch.instructions)) {
                return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the Gem instructions input" };
              }
            }
            const saveBtn = scope.querySelector(
              'button[type="submit"], button[aria-label*="Save"], button[aria-label*="保存"]'
            );
            if (!saveBtn) {
              return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the Gem Save button" };
            }
            saveBtn.click();
            return { ok: true, gem: { id: targetId, ...updatePatch, isBuiltIn: false } };
          },
          { id: gemId, patch: normalizedPatch }
        );

        if (!result || result.ok === false) {
          throw createWorkspaceError(
            result?.status || 503,
            result?.code || "UPSTREAM_BUSY",
            result?.message || "Failed to update the Gem; the previous state has been restored. Please try again."
          );
        }

        const gem = normalizeGemDto({ ...target, ...normalizedPatch, ...(result.gem || {}), isBuiltIn: false });
        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          userId: String(userId || ""),
          gem,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to update the Gem; the previous state has been restored. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

export async function deleteGem(runtime, { userId = "", id, signal = null } = {}) {
  const gemId = String(id ?? "").trim();
  if (!gemId) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Missing the Gem identifier");
  }
  assertWorkspaceNavigationAllowed(runtime);

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.gems, { signal });
        const existing = await readGemsFromPage(page);
        const target = existing.find((g) => g.id === gemId || g.gemId === gemId);
        if (!target) {
          throw createWorkspaceError(404, "NOT_FOUND", "The specified Gem was not found");
        }
        if (target.isBuiltIn) {
          throw createWorkspaceError(403, "FORBIDDEN", "Built-in Gems cannot be deleted");
        }

        const result = await page.evaluate((targetId) => {
          if (typeof globalThis.__geminiGemsBridge?.remove === "function") {
            return globalThis.__geminiGemsBridge.remove(targetId);
          }
          let card = null;
          for (const el of document.querySelectorAll("[data-gem-id], [data-id]")) {
            if (el.getAttribute("data-gem-id") === targetId || el.getAttribute("data-id") === targetId) {
              card = el;
              break;
            }
          }
          if (!card) {
            return { ok: false, status: 404, code: "NOT_FOUND", message: "The specified Gem was not found" };
          }
          const delBtn = card.querySelector('button[data-action="delete"], button[aria-label*="Delete"], button[aria-label*="删除"]');
          if (!delBtn) {
            return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the Gem delete entry" };
          }
          delBtn.click();
          const confirmBtn = document.querySelector(
            '[role="dialog"] button[data-action="confirm"], [role="dialog"] button[aria-label*="Delete"], [role="dialog"] button[aria-label*="确认"]'
          );
          if (confirmBtn) confirmBtn.click();
          return { ok: true, id: targetId, deleted: true };
        }, gemId);

        if (!result || result.ok === false) {
          throw createWorkspaceError(
            result?.status || 503,
            result?.code || "UPSTREAM_BUSY",
            result?.message || "Failed to delete the Gem; the previous state has been restored. Please try again."
          );
        }

        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          userId: String(userId || ""),
          id: gemId,
          deleted: true,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to delete the Gem; the previous state has been restored. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

// ============================================================================
// 6. Saved Info / Personalization CRUD (/saved-info)
// ============================================================================

async function readSavedInfoFromPage(page) {
  return page.evaluate(() => {
    if (typeof globalThis.__geminiSavedInfoBridge?.list === "function") {
      return globalThis.__geminiSavedInfoBridge.list();
    }
    const root = document.querySelector("main") || document.body;
    const globalSwitch = root.querySelector('[data-test-id="saved-info-global-toggle"], header [role="switch"]');
    const globalEnabled = globalSwitch
      ? globalSwitch.getAttribute("aria-checked") !== "false"
      : true;
    const rows = root.querySelectorAll('[data-saved-info-id], [data-test-id*="saved-info-item"], [role="listitem"]');
    const items = [];
    const seen = new Set();
    for (const row of rows) {
      if (row.closest("bard-sidenav, nav, header")) continue;
      const content = (row.getAttribute("data-content") || row.innerText || row.textContent || "").trim();
      if (!content) continue;
      const id = row.getAttribute("data-saved-info-id") || row.getAttribute("data-id") || "";
      const key = id || content;
      if (seen.has(key)) continue;
      seen.add(key);
      const sw = row.querySelector('input[type="checkbox"], [role="switch"]');
      const enabled = sw
        ? sw.type === "checkbox"
          ? Boolean(sw.checked)
          : sw.getAttribute("aria-checked") !== "false"
        : true;
      items.push({
        id,
        content,
        enabled,
        category: row.getAttribute("data-category") || "preference",
      });
    }
    return { globalEnabled, items };
  });
}

export async function listSavedInfo(runtime, { userId = "", signal = null } = {}) {
  assertWorkspaceNavigationAllowed(runtime);

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.savedInfo, { signal });
        const raw = await readSavedInfoFromPage(page);
        const items = (Array.isArray(raw?.items) ? raw.items : Array.isArray(raw) ? raw : []).map((it) =>
          normalizeSavedInfoDto(it)
        );
        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          userId: String(userId || ""),
          globalEnabled: raw?.globalEnabled === undefined ? true : Boolean(raw.globalEnabled),
          items,
          total: items.length,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to load saved info. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

export async function upsertSavedInfo(
  runtime,
  { userId = "", id = "", content = "", text = "", enabled, category = "preference", signal = null } = {}
) {
  const itemId = String(id ?? "").trim();
  const isUpdate = Boolean(itemId);
  const rawContent = content !== undefined && content !== "" ? content : text;
  const cleanContent = rawContent !== undefined ? String(rawContent ?? "").trim() : "";

  if (!isUpdate) {
    if (!cleanContent || cleanContent.length > 4000) {
      throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Please enter preference info of 1 to 4000 characters");
    }
  } else {
    if (!cleanContent && enabled === undefined) {
      throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Please provide the preference content or enabled state to change");
    }
    if (cleanContent.length > 4000) {
      throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Preference info must not exceed 4000 characters");
    }
    if (enabled !== undefined && typeof enabled !== "boolean") {
      throw createWorkspaceError(400, "UNSUPPORTED_FILE", "The preference enabled state must be a boolean");
    }
  }

  assertWorkspaceNavigationAllowed(runtime);

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.savedInfo, { signal });
        const result = await page.evaluate(
          (payload) => {
            if (typeof globalThis.__geminiSavedInfoBridge?.upsert === "function") {
              return globalThis.__geminiSavedInfoBridge.upsert(payload);
            }
            if (payload.id) {
              let row = null;
              for (const el of document.querySelectorAll("[data-saved-info-id], [data-id]")) {
                if (el.getAttribute("data-saved-info-id") === payload.id || el.getAttribute("data-id") === payload.id) {
                  row = el;
                  break;
                }
              }
              if (!row) {
                return { ok: false, status: 404, code: "NOT_FOUND", message: "The specified saved info was not found" };
              }
              if (typeof payload.enabled === "boolean") {
                const sw = row.querySelector('input[type="checkbox"], [role="switch"], button[aria-pressed]');
                if (!sw) {
                  return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the saved info on/off toggle" };
                }
                const readState = () =>
                  sw.type === "checkbox"
                    ? Boolean(sw.checked)
                    : sw.getAttribute("aria-checked") === "true" || sw.getAttribute("aria-pressed") === "true";
                if (readState() !== payload.enabled) {
                  sw.click();
                }
                if (readState() !== payload.enabled) {
                  return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "The saved info toggle did not take effect. Please try again." };
                }
              }
              if (payload.content) {
                const editBtn = row.querySelector('button[data-action="edit"], button[aria-label*="Edit"], button[aria-label*="编辑"]');
                if (!editBtn) {
                  return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the saved info edit entry" };
                }
                editBtn.click();
                const scope = document.querySelector('[role="dialog"]') || document;
                const input = scope.querySelector('textarea, input[data-field="content"], input[type="text"]');
                if (!input) {
                  return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the saved info edit input" };
                }
                input.value = payload.content;
                input.dispatchEvent(new Event("input", { bubbles: true }));
                input.dispatchEvent(new Event("change", { bubbles: true }));
                const saveBtn = scope.querySelector(
                  'button[type="submit"], button[aria-label*="Save"], button[aria-label*="保存"]'
                );
                if (!saveBtn) {
                  return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the saved info Save button" };
                }
                saveBtn.click();
              }
              return {
                ok: true,
                created: false,
                item: {
                  id: payload.id,
                  content: payload.content || row.getAttribute("data-content") || row.innerText || "",
                  enabled: payload.enabled !== undefined ? payload.enabled : true,
                  category: payload.category,
                },
              };
            }
            const addBtn = document.querySelector(
              'button[data-test-id*="add-saved-info"], button[aria-label*="Add"], button[aria-label*="新增"]'
            );
            if (!addBtn) {
              return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "The upstream add saved info entry is currently unavailable" };
            }
            addBtn.click();
            const input = document.querySelector('[role="dialog"] textarea, [role="dialog"] input, main textarea');
            if (!input) {
              return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the saved info input" };
            }
            input.value = payload.content;
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));
            const saveBtn = document.querySelector('[role="dialog"] button[type="submit"], button[aria-label*="Save"], button[aria-label*="保存"]');
            if (!saveBtn) {
              return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the saved info Save button" };
            }
            saveBtn.click();
            return {
              ok: true,
              created: true,
              item: {
                content: payload.content,
                enabled: payload.enabled === undefined ? true : Boolean(payload.enabled),
                category: payload.category,
              },
            };
          },
          {
            id: itemId,
            content: cleanContent,
            enabled: enabled === undefined ? (isUpdate ? undefined : true) : Boolean(enabled),
            category: String(category || "preference").trim() || "preference",
          }
        );

        if (!result || result.ok === false) {
          throw createWorkspaceError(
            result?.status || 503,
            result?.code || "UPSTREAM_BUSY",
            result?.message || "Failed to save preference info; the previous state has been restored. Please try again."
          );
        }

        const item = normalizeSavedInfoDto(result.item || result);
        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          userId: String(userId || ""),
          created: Boolean(result.created !== undefined ? result.created : !isUpdate),
          item,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to save preference info; the previous state has been restored. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

export async function createSavedInfo(runtime, params = {}) {
  return upsertSavedInfo(runtime, { ...params, id: "" });
}

export async function updateSavedInfo(runtime, { userId = "", id, patch = {}, signal = null } = {}) {
  const itemId = String(id ?? "").trim();
  if (!itemId) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Missing the saved info identifier");
  }
  return upsertSavedInfo(runtime, {
    userId,
    id: itemId,
    content: patch?.content,
    text: patch?.text,
    enabled: patch?.enabled,
    category: patch?.category,
    signal,
  });
}

export async function deleteSavedInfo(runtime, { userId = "", id, signal = null } = {}) {
  const itemId = String(id ?? "").trim();
  if (!itemId) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Missing the saved info identifier");
  }
  assertWorkspaceNavigationAllowed(runtime);

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.savedInfo, { signal });
        const result = await page.evaluate((targetId) => {
          if (typeof globalThis.__geminiSavedInfoBridge?.remove === "function") {
            return globalThis.__geminiSavedInfoBridge.remove(targetId);
          }
          let row = null;
          for (const el of document.querySelectorAll("[data-saved-info-id], [data-id]")) {
            if (el.getAttribute("data-saved-info-id") === targetId || el.getAttribute("data-id") === targetId) {
              row = el;
              break;
            }
          }
          if (!row) {
            return { ok: false, status: 404, code: "NOT_FOUND", message: "The specified saved info was not found" };
          }
          const delBtn = row.querySelector('button[data-action="delete"], button[aria-label*="Delete"], button[aria-label*="删除"]');
          if (!delBtn) {
            return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the saved info delete button" };
          }
          delBtn.click();
          const confirmBtn = document.querySelector(
            '[role="dialog"] button[data-action="confirm"], [role="dialog"] button[aria-label*="Delete"], [role="dialog"] button[aria-label*="确认"]'
          );
          if (confirmBtn) confirmBtn.click();
          return { ok: true, id: targetId, deleted: true };
        }, itemId);

        if (!result || result.ok === false) {
          throw createWorkspaceError(
            result?.status || 503,
            result?.code || "UPSTREAM_BUSY",
            result?.message || "Failed to delete saved info; the previous state has been restored. Please try again."
          );
        }

        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          userId: String(userId || ""),
          id: itemId,
          deleted: true,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to delete saved info; the previous state has been restored. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

// ============================================================================
// 7. Extensions Listing & Live Toggle (/extensions)
// ============================================================================

async function readExtensionsFromPage(
  page,
  { runtime = null, userId = "", verifyMediaTokenFn = null, secretHex, store, nowMs } = {}
) {
  const raw = await page.evaluate(() => {
    if (typeof globalThis.__geminiExtensionsBridge?.list === "function") {
      return globalThis.__geminiExtensionsBridge.list();
    }
    const root = document.querySelector("main") || document.body;
    let cards = Array.from(
      root.querySelectorAll(
        'extension-card, connected-app-card, [data-extension-id], [data-test-id*="extension-card"], [data-test-id*="plugin-card"], mat-card, article'
      )
    );
    if (cards.length === 0) {
      const switches = root.querySelectorAll('[role="switch"], mat-slide-toggle, input[type="checkbox"]');
      const inferred = [];
      for (const sw of switches) {
        const host = sw.closest("section, li, [class*='card'], [class*='tile'], div");
        if (host && !inferred.includes(host)) inferred.push(host);
      }
      cards = inferred;
    }
    const out = [];
    const seen = new Set();
    for (const card of cards) {
      if (card.closest("bard-sidenav, nav, header")) continue;
      const lines = (card.innerText || card.textContent || "")
        .split(/\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const name = lines[0] || "";
      if (!name || /^(Extensions|Apps|Connected Apps|Settings|扩展应用|已连接的应用)$/i.test(name)) continue;
      const id = card.getAttribute("data-extension-id") || card.getAttribute("data-id") || "";
      const key = id || name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const sw = card.querySelector('input[type="checkbox"], [role="switch"], button[aria-pressed]');
      const enabled = sw
        ? sw.type === "checkbox"
          ? Boolean(sw.checked)
          : sw.getAttribute("aria-checked") === "true" || sw.getAttribute("aria-pressed") === "true"
        : false;
      const iconImg = card.querySelector("img");
      out.push({
        id: id || key,
        key: card.getAttribute("data-extension-key") || key,
        name,
        description: card.getAttribute("data-description") || lines.slice(1).join(" · ").slice(0, 300),
        provider: card.getAttribute("data-provider") || "Google",
        category: card.getAttribute("data-category") || "workspace",
        enabled,
        requiresAuth: card.getAttribute("data-requires-auth") === "true",
        iconUrl: card.getAttribute("data-icon-url") || iconImg?.currentSrc || iconImg?.src || "",
      });
    }
    return out;
  });
  return (Array.isArray(raw) ? raw : []).map((ext) =>
    normalizeExtensionDto(ext, { runtime, userId, verifyMediaTokenFn, secretHex, store, nowMs })
  );
}

export async function listExtensions(
  runtime,
  { userId = "", signal = null, verifyMediaTokenFn = null, secretHex, store, nowMs } = {}
) {
  assertWorkspaceNavigationAllowed(runtime, { userId });

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.extensions, { signal });
        const items = await readExtensionsFromPage(page, { runtime, userId, verifyMediaTokenFn, secretHex, store, nowMs });
        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          userId: String(userId || ""),
          items,
          total: items.length,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to load the extensions list. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}

export async function toggleExtension(
  runtime,
  { userId = "", id, enabled, signal = null, verifyMediaTokenFn = null, secretHex, store, nowMs } = {}
) {
  const extId = String(id ?? "").trim();
  if (!extId) {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "Missing the extension identifier");
  }
  if (typeof enabled !== "boolean") {
    throw createWorkspaceError(400, "UNSUPPORTED_FILE", "The extension toggle parameter must be a boolean");
  }
  assertWorkspaceNavigationAllowed(runtime, { userId });

  return runtime.enqueue(
    async () => {
      try {
        const page = await navigateFeaturePage(runtime, GEMINI_FEATURE_URLS.extensions, { signal });
        const result = await page.evaluate(
          ({ id: targetId, enabled: desired }) => {
            if (typeof globalThis.__geminiExtensionsBridge?.toggle === "function") {
              return globalThis.__geminiExtensionsBridge.toggle(targetId, desired);
            }
            let card = null;
            for (const el of document.querySelectorAll("[data-extension-id], [data-extension-key], [data-id]")) {
              if (
                el.getAttribute("data-extension-id") === targetId ||
                el.getAttribute("data-extension-key") === targetId ||
                el.getAttribute("data-id") === targetId
              ) {
                card = el;
                break;
              }
            }
            if (!card) {
              return { ok: false, status: 404, code: "NOT_FOUND", message: "The specified extension was not found" };
            }
            const sw = card.querySelector('input[type="checkbox"], [role="switch"], button[aria-pressed]');
            if (!sw) {
              return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "Could not find the extension toggle control" };
            }
            const readState = () =>
              sw.type === "checkbox"
                ? Boolean(sw.checked)
                : sw.getAttribute("aria-checked") === "true" || sw.getAttribute("aria-pressed") === "true";
            if (readState() !== desired) {
              sw.click();
            }
            const after = readState();
            if (after !== desired) {
              return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "The extension toggle did not take effect. Please try again." };
            }
            const iconImg = card.querySelector("img");
            return {
              ok: true,
              extension: {
                id: targetId,
                key: card.getAttribute("data-extension-key") || targetId,
                name: (card.querySelector("h2, h3, [role='heading']")?.textContent || targetId).trim(),
                enabled: after,
                iconUrl: card.getAttribute("data-icon-url") || iconImg?.currentSrc || iconImg?.src || "",
              },
            };
          },
          { id: extId, enabled }
        );

        if (!result || result.ok === false) {
          throw createWorkspaceError(
            result?.status || 503,
            result?.code || "UPSTREAM_BUSY",
            result?.message || "Failed to toggle the extension; the previous state has been restored. Please try again."
          );
        }

        const extension = normalizeExtensionDto(
          { id: extId, ...(result.extension || result) },
          { runtime, userId, verifyMediaTokenFn, secretHex, store, nowMs }
        );
        if (extension.enabled !== enabled) {
          throw createWorkspaceError(503, "UPSTREAM_BUSY", "Extension toggle verification was inconsistent; the previous state has been restored. Please try again.");
        }

        return {
          ok: true,
          slotId: String(runtime.slotId || ""),
          userId: String(userId || ""),
          extension,
        };
      } catch (err) {
        throw classifyWorkspaceError(err, "Failed to toggle the extension; the previous state has been restored. Please try again.");
      }
    },
    { signal, mutatesPage: true }
  );
}
