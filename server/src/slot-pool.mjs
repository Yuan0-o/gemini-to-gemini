import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { execFile, spawn } from "node:child_process";
import { chromium } from "playwright";
import { createX11FocusLock } from "./x11-native-input.mjs";
import { db as defaultDb, getConfig as defaultGetConfig, setConfig as defaultSetConfig, getAllConfig as defaultGetAllConfig } from "./db.mjs";
import {
  isDirectProxy,
  maskProxyUrl,
  normalizeProxyUrl,
  reclaimProfileLock,
  sanitizeBrowserError,
  testProxyUpstream,
  toChromiumProxyConfig,
} from "./proxy-net.mjs";
import {
  classifyGeminiLoginState,
  hasValidGeminiAuthCookies,
  isGeminiAppUrl,
  isGoogleAuthUrl,
} from "./gemini-auth-state.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  RELAY_ERROR_CODES,
  createRelayError,
  isAllowedGoogleUrl,
  signMediaToken as relaySignMediaToken,
  verifyMediaToken as relayVerifyMediaToken,
} from "./relay-provider.mjs";
import {
  invalidateConversationCache,
  normalizeCid,
  listConversations,
  getConversation,
  getConversationMediaUrls,
  pinConversation,
  renameConversation,
  deleteConversation,
  enterTempChat,
  disposeTempChat,
  refreshMediaTokens,
} from "./slot-conversations.mjs";
import { createLocalTextCacheStore } from "./local-text-cache.mjs";
import {
  streamChatMessage,
  stopGeneration,
  editUserTurn,
  regenerateTurn,
  switchDraft,
  modifyResponse,
  submitFeedback,
  createShareLink,
  openCanvas,
  syncCanvasEdit,
  exportCanvas,
  approveDeepResearch,
} from "./slot-chat-actions.mjs";
import {
  getLibrary,
  getImagesStudio,
  generateStudioImage,
  listScheduledTasks,
  getScheduledTaskDetail,
  createScheduledTask,
  updateScheduledTask,
  runScheduledTaskNow,
  deleteScheduledTask,
  computeNextAutoDispatchAt,
  getDailyBrief,
  refreshDailyBrief,
  listGems,
  createGem,
  updateGem,
  deleteGem,
  listSavedInfo,
  upsertSavedInfo,
  createSavedInfo,
  updateSavedInfo,
  deleteSavedInfo,
  listExtensions,
  toggleExtension,
  listNotebooks,
  createNotebook,
  attachNotebookSource,
} from "./slot-workspace-features.mjs";
import {
  DEFAULT_TASK_LEASE_TTL_MS,
  attachTaskStream,
  takeoverTask,
  releaseTask,
  forwardTaskInput,
  getTaskBrowserState,
  forceReleaseTaskForSlot,
  disposeTaskBrowser,
} from "./slot-task-browser.mjs";

/**
 * M06B Modular Slot Pool Orchestration Foundation:
 * - Decoupled from admin/login modules via dependency injection and the locked SlotPool operational
 *   contract (listSlotStatuses, getAdminOverview, suspendSlotForLogin, resumeSlotAfterLogin,
 *   resetSlot, stopSlot, reloadSlots, shutdownAll).
 * - Exposes the full 17-item SlotRuntimeContext contract to M03, M04, and M05.
 * - Launches every Chromium instance strictly via proxy-net.mjs toChromiumProxyConfig(proxyUrl) over
 *   local 10808 with RAM tmpfs cache /dev/shm/gemini-chrome-cache-<slotId>.
 * - Pure streaming architecture: zero in-RAM base64 media caches, zero whole-body RPC buffering,
 *   zero disk writes for business data.
 * - Maintains a 60-second in-memory Google cookie snapshot (zero disk) for lock-free concurrent M01 media
 *   and upload streaming relays.
 * - Upgraded FIFO enqueue() queue with real-time { userId, cid, requestId } aheadCount broadcasts,
 *   immediate AbortSignal dequeue cancellation, and Task takeover non-holder navigation freeze.
 * - Unified 8-enum error classification mapper that redacts stacks, paths, and credentials.
 */

export const GEMINI_APP_URL = "https://gemini.google.com/app";
export const DEFAULT_COOKIE_SNAPSHOT_TTL_MS = 60_000;
export const DEFAULT_HEALTH_CACHE_TTL_MS = 60_000;
export const DEFAULT_MODELS_CACHE_TTL_MS = 5 * 60_000;
export const DEFAULT_MAX_SLOT_QUEUE = 30;
export const DEFAULT_TASK_LEASE_MIN_TTL_MS = 5_000;
export const DEFAULT_TASK_LEASE_MAX_TTL_MS = 10 * 60_000;
export const MAX_TEMP_SESSION_IDS = 256;
export const MAX_OWNERSHIP_ENTRIES = 2000;
export const SLOT_ERROR_CODES = RELAY_ERROR_CODES;

const KNOWN_ERROR_CODES = new Set(SLOT_ERROR_CODES);

export const DEFAULT_ULTRA_MODELS = Object.freeze([
  { id: "auto", triggerLabel: "Auto", title: "Auto", subtitle: "Adapts to your needs", taskAllowed: false },
  { id: "hydrogen", triggerLabel: "Hydrogen", title: "Everyday help", subtitle: "4 Hydrogen", taskAllowed: true },
  { id: "neon", triggerLabel: "Neon", title: "Deeper analysis", subtitle: "4 Neon", taskAllowed: true },
  { id: "carbon", triggerLabel: "Carbon", title: "Code & complex work", subtitle: "4 Carbon", taskAllowed: true },
]);

export const DEFAULT_THINKING_LEVELS = Object.freeze([
  { id: "fast", label: "快速", labelEn: "Fast", subtitle: "Fast and efficient" },
  { id: "balanced", label: "均衡", labelEn: "Balanced", subtitle: "Balanced depth" },
  { id: "deep", label: "深度思考", labelEn: "Deep", subtitle: "Extra thorough" },
]);

const COOKIE_SNAPSHOT_URLS = Object.freeze([
  "https://gemini.google.com",
  "https://google.com",
  "https://accounts.google.com",
  "https://googleusercontent.com",
  "https://lh3.googleusercontent.com",
  "https://ggpht.com",
  "https://gstatic.com",
  "https://gvt1.com",
  "https://youtube.com",
  "https://ytimg.com",
  "https://googleapis.com",
  "https://push.clients6.google.com",
  "https://clients6.google.com",
]);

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

const USER_FRIENDLY_ERROR_MESSAGES = Object.freeze({
  PROXY_10808_ERROR: "服务通道暂时不可用，请稍后重试",
  SLOT_AUTH_EXPIRED: "当前绑定账号登录已失效，请联系管理员重新验证",
  MEDIA_TOKEN_EXPIRED: "媒体链接已过期，正在为你重新拉取…",
  UPSTREAM_TIMEOUT: "本次响应超时，点击即可原地重试",
  UPSTREAM_BUSY: "上游服务暂时繁忙，请稍后再试",
  UNSUPPORTED_FILE: "文件格式不支持或超出当前限制，请更换后重试",
  FORBIDDEN: "当前账号无权执行该操作",
  NOT_FOUND: "未找到请求的内容，可能已被删除",
});

const ADMIN_FRIENDLY_ERROR_MESSAGES = Object.freeze({
  PROXY_10808_ERROR: "本机 10808 中转通道连接异常，请管理员检查代理服务",
  SLOT_AUTH_EXPIRED: "当前绑定账号登录已失效，请联系管理员重新验证",
  MEDIA_TOKEN_EXPIRED: "媒体链接已过期，正在为你重新拉取…",
  UPSTREAM_TIMEOUT: "本次响应超时，点击即可原地重试",
  UPSTREAM_BUSY: "上游服务暂时繁忙，请稍后再试",
  UNSUPPORTED_FILE: "文件格式不支持或超出当前限制，请更换后重试",
  FORBIDDEN: "当前账号无权执行该操作",
  NOT_FOUND: "未找到请求的内容，可能已被删除",
});

function createAbortError(reason = "REQUEST_ABORTED") {
  if (reason instanceof Error && (reason.name === "AbortError" || reason.code === "ABORT_ERR")) {
    if (!Number.isInteger(reason.status)) reason.status = 499;
    return reason;
  }
  const err = new Error(typeof reason === "string" && reason ? reason : "请求已取消");
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  err.status = 499;
  return err;
}

function isAbortLikeError(err) {
  return Boolean(
    err &&
      (err.name === "AbortError" ||
        err.code === "ABORT_ERR" ||
        err.code === "ERR_STREAM_PREMATURE_CLOSE" ||
        err.code === "ERR_STREAM_DESTROYED")
  );
}

function isTargetClosedError(err) {
  const msg = String(err?.message || "");
  return /Target page, context or browser has been closed|Browser has been closed|Page crashed|Session closed|Execution context was destroyed/i.test(
    msg
  );
}

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function sanitizeSlotIdForPath(slotId) {
  const raw = String(slotId ?? "").trim();
  if (!raw || !/^[a-zA-Z0-9_-]{2,80}$/.test(raw)) return "";
  return raw;
}

function resolveDefaultCacheBaseDir() {
  try {
    if (process.platform !== "win32" && fs.existsSync("/dev/shm") && fs.statSync("/dev/shm").isDirectory()) {
      return "/dev/shm";
    }
  } catch {}
  return os.tmpdir();
}

function resolveDefaultChromeExecutable() {
  const envBin = String(process.env.CHROME_EXECUTABLE_PATH || "").trim();
  if (envBin) return envBin;
  if (process.platform === "win32") {
    const candidates = [
      path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    ];
    for (const c of candidates) {
      try {
        if (c && fs.existsSync(c)) return c;
      } catch {}
    }
    return "chrome";
  }
  if (process.platform === "darwin") {
    return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  }
  const linuxCandidates = [
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/local/bin/google-chrome-stable",
  ];
  for (const candidate of linuxCandidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return "/usr/bin/google-chrome-stable";
}

function shouldDisableChromeZygote() {
  if (process.platform !== "linux") return false;
  if (process.env.CHROME_NO_ZYGOTE === "1") return true;
  if (process.env.CHROME_NO_ZYGOTE === "0") return false;
  // ARM64 Linux (especially 64KB-page kernels & container seccomp environments) hits
  // SEGV_MAPERR in Chromium's zygote child when --no-sandbox is active; disabling
  // zygote spawns renderer/GPU processes directly via fork+exec with full isolation.
  return process.arch === "arm64";
}

function resolveCacheDirForSlot(cacheBaseDir, slotId) {
  const safeId = sanitizeSlotIdForPath(slotId);
  if (!safeId) return "";
  const baseResolved = path.resolve(String(cacheBaseDir || resolveDefaultCacheBaseDir()));
  const candidate = path.resolve(baseResolved, `gemini-chrome-cache-${safeId}`);
  if (!candidate.startsWith(baseResolved + path.sep)) return "";
  return candidate;
}

function removeSlotCacheDir(cacheBaseDir, slotId) {
  const cacheDir = resolveCacheDirForSlot(cacheBaseDir, slotId);
  if (!cacheDir) return false;
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function resolveSlotStorageStatePath(profileDir) {
  const clean = String(profileDir || "").trim();
  if (!clean) return "";
  const resolved = path.resolve(clean);
  if (path.basename(resolved) === "profile") {
    return path.join(path.dirname(resolved), "storage-state.json");
  }
  return path.join(resolved, "storage-state.json");
}

function isValidStorageStateFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return Boolean(parsed && typeof parsed === "object" && Array.isArray(parsed.cookies));
  } catch {
    return false;
  }
}

function createConfigStoreFromDb(dbHandle, overrides = {}) {
  const getConfigFn =
    typeof overrides.getConfig === "function"
      ? overrides.getConfig
      : (key, fallback = "") => {
          try {
            const row = dbHandle.prepare("SELECT value FROM system_config WHERE key = ?").get(key);
            return row ? row.value : fallback;
          } catch {
            return fallback;
          }
        };
  const setConfigFn =
    typeof overrides.setConfig === "function"
      ? overrides.setConfig
      : (key, value) => {
          dbHandle
            .prepare(
              "INSERT INTO system_config(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
            )
            .run(key, String(value));
        };
  const getAllConfigFn =
    typeof overrides.getAllConfig === "function"
      ? overrides.getAllConfig
      : () => {
          const rows = dbHandle.prepare("SELECT key, value FROM system_config").all();
          const out = {};
          for (const r of rows) out[r.key] = r.value;
          return out;
        };
  return {
    getConfig: getConfigFn,
    setConfig: setConfigFn,
    getAllConfig: getAllConfigFn,
  };
}

/**
 * Redacts credentials, cookies, tokens, internal file paths, and JS stack traces
 * so no internal secret or stack ever leaks across HTTP/SSE responses.
 */
export function redactSensitiveErrorText(rawText) {
  let text = String(rawText ?? "").trim();
  if (!text) return "";

  // Drop multi-line stack traces completely
  const stackIdx = text.search(/\n\s+at\s+/);
  if (stackIdx !== -1) {
    text = text.slice(0, stackIdx).trim();
  }
  const firstLine = text.split(/\r?\n/)[0].trim();
  text = firstLine;

  // Strip secrets, cookies, bearer tokens, Cloudflare/R2 keys, 64-hex secrets, and file paths
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:cfat_[A-Za-z0-9_-]+)\b/gi, "[REDACTED]")
    .replace(/\b(?:__Secure-1PSID(?:TS|CC)?|SAPISID|SID|HSID|SSID|APISID|g_session)\s*=\s*[^;\s,'"]+/gi, "$1=[REDACTED]")
    .replace(/\b(?:cookie|authorization|set-cookie|relay_secret|tunnel_token|password|passwd|secret_access_key|access_key_id)\s*[:=]\s*[^\s,;"'}]+/gi, "[REDACTED]")
    .replace(/\b[0-9a-f]{48,128}\b/gi, "[REDACTED]")
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, "[PATH]")
    .replace(/[A-Za-z]:\\[^\s'"]+/g, "[PATH]");

  if (text.length > 220) {
    text = `${text.slice(0, 217)}...`;
  }
  return text;
}

export function createSlotError(status, code, message, cause = null) {
  const safeCode = KNOWN_ERROR_CODES.has(code) ? code : "PROXY_10808_ERROR";
  const safeStatus = Number.isInteger(status) ? status : ERROR_DEFAULT_STATUS[safeCode] || 500;
  return createRelayError(safeStatus, safeCode, String(message || USER_FRIENDLY_ERROR_MESSAGES[safeCode]), cause);
}

/**
 * Unified 8-enum error classification mapper:
 * Maps any Playwright, proxy-net, M01-M05, or runtime error into one of the exact 8 contract codes
 * while completely stripping internal stack traces and sensitive tokens.
 */
export function classifySlotError(err, fallback = {}) {
  const fallbackCode = KNOWN_ERROR_CODES.has(fallback?.code) ? fallback.code : "PROXY_10808_ERROR";
  const fallbackStatus = Number.isInteger(fallback?.status)
    ? fallback.status
    : ERROR_DEFAULT_STATUS[fallbackCode] || 502;
  const fallbackMessage = String(fallback?.message || USER_FRIENDLY_ERROR_MESSAGES[fallbackCode]);

  if (!err) {
    return {
      status: fallbackStatus,
      code: fallbackCode,
      message: fallbackMessage,
      adminMessage: ADMIN_FRIENDLY_ERROR_MESSAGES[fallbackCode] || fallbackMessage,
    };
  }

  const rawCode = String(err.code || "").trim().toUpperCase();
  const rawStatus = Number.isInteger(err.status) ? err.status : Number.isInteger(err.statusCode) ? err.statusCode : 0;
  const rawMessage = String(err.message || err || "").trim();
  const lower = rawMessage.toLowerCase();

  let code = "";
  let status = rawStatus;

  if (KNOWN_ERROR_CODES.has(rawCode)) {
    code = rawCode;
    if (!status || status < 400 || status > 599) {
      status = ERROR_DEFAULT_STATUS[code] || 500;
    }
  } else if (
    rawStatus === 410 ||
    lower.includes("media_token_expired") ||
    lower.includes("token expired") ||
    rawMessage.includes("媒体链接已过期")
  ) {
    code = "MEDIA_TOKEN_EXPIRED";
    status = 410;
  } else if (
    rawStatus === 401 ||
    lower.includes("slot_auth_expired") ||
    lower.includes("accounts.google.com") ||
    lower.includes("unauthorized") ||
    lower.includes("not signed in") ||
    rawMessage.includes("登录已失效") ||
    rawMessage.includes("未登录")
  ) {
    code = "SLOT_AUTH_EXPIRED";
    status = 401;
  } else if (
    rawStatus === 413 ||
    err.type === "entity.too.large" ||
    lower.includes("inlinefiles") ||
    lower.includes("unsupported_file") ||
    lower.includes("unsupported file") ||
    lower.includes("invalid mime") ||
    rawMessage.includes("文件格式不支持") ||
    rawMessage.includes("超出大小限制") ||
    rawMessage.includes("废除 inlineFiles")
  ) {
    code = "UNSUPPORTED_FILE";
    status = rawStatus === 413 ? 413 : 400;
  } else if (
    rawStatus === 403 ||
    rawCode === "ERR_REDIRECT_BLOCKED" ||
    lower.includes("forbidden") ||
    lower.includes("cross-slot") ||
    lower.includes("cross-user") ||
    lower.includes("allowlist") ||
    rawMessage.includes("无权") ||
    rawMessage.includes("越权") ||
    rawMessage.includes("白名单")
  ) {
    code = "FORBIDDEN";
    status = 403;
  } else if (
    rawStatus === 404 ||
    lower.includes("not_found") ||
    lower.includes("not found") ||
    rawMessage.includes("不存在") ||
    rawMessage.includes("未找到")
  ) {
    code = "NOT_FOUND";
    status = 404;
  } else if (
    rawStatus === 504 ||
    rawStatus === 499 ||
    rawCode === "ETIMEDOUT" ||
    rawCode === "ESOCKETTIMEDOUT" ||
    err.name === "TimeoutError" ||
    isAbortLikeError(err) ||
    /timed?\s*out|timeout|超时/i.test(rawMessage)
  ) {
    code = "UPSTREAM_TIMEOUT";
    status = rawStatus === 499 || isAbortLikeError(err) ? 499 : 504;
  } else if (
    rawStatus === 429 ||
    rawStatus === 503 ||
    rawStatus === 409 ||
    rawStatus === 423 ||
    /google\.com\/sorry|captcha|too many requests|rate.?limit|busy|locked|takeover|队列繁忙|远程登录验证|接管/i.test(
      rawMessage
    )
  ) {
    code = "UPSTREAM_BUSY";
    status = rawStatus === 409 ? 409 : rawStatus === 423 ? 423 : rawStatus === 429 ? 429 : 503;
  } else if (
    rawStatus === 502 ||
    rawCode === "ECONNREFUSED" ||
    rawCode === "ECONNRESET" ||
    rawCode === "ENOTFOUND" ||
    rawCode === "EHOSTUNREACH" ||
    rawCode === "ERR_TOO_MANY_REDIRECTS" ||
    /socks|10808|proxy|err_proxy|err_tunnel|net::err_|browser.*closed|singletonlock|chromium/i.test(rawMessage)
  ) {
    code = "PROXY_10808_ERROR";
    status = 502;
  } else if (rawStatus === 400) {
    code = "FORBIDDEN";
    status = 400;
  } else {
    code = fallbackCode;
    status = fallbackStatus;
  }

  // Keep safe domain-authored Chinese messages from known contract errors, never leaking raw stacks/secrets
  const isCleanDomainError =
    KNOWN_ERROR_CODES.has(rawCode) &&
    rawMessage.length > 0 &&
    rawMessage.length <= 200 &&
    !/\n\s+at\s+/.test(rawMessage) &&
    !/\/workspace\/|\/root\/|cfat_|__Secure-1PSID|Bearer\s+/i.test(rawMessage);

  const safeRedacted = redactSensitiveErrorText(rawMessage);
  const userMessage = isCleanDomainError ? safeRedacted : USER_FRIENDLY_ERROR_MESSAGES[code] || fallbackMessage;
  const adminMessage = isCleanDomainError
    ? safeRedacted
    : ADMIN_FRIENDLY_ERROR_MESSAGES[code] || safeRedacted || fallbackMessage;

  return {
    status,
    code,
    message: userMessage,
    adminMessage,
  };
}

export function formatSafeErrorResponse(err, { isAdmin = false, fallbackStatus, fallbackCode, fallbackMessage } = {}) {
  const mapped = classifySlotError(err, {
    status: fallbackStatus,
    code: fallbackCode,
    message: fallbackMessage,
  });
  const body = {
    ok: false,
    code: mapped.code,
    error: isAdmin ? mapped.adminMessage : mapped.message,
  };
  if (isAdmin && mapped.adminMessage && mapped.adminMessage !== mapped.message) {
    body.detail = mapped.adminMessage;
  }
  return {
    status: mapped.status,
    code: mapped.code,
    body,
  };
}

function cookieMatchesUrl(cookie, targetUrlObj, nowSec) {
  if (!cookie || !cookie.name || cookie.value === undefined) return false;
  if (Number.isFinite(Number(cookie.expires)) && Number(cookie.expires) > 0 && Number(cookie.expires) <= nowSec) {
    return false;
  }
  if (cookie.secure && targetUrlObj.protocol !== "https:") return false;

  const host = targetUrlObj.hostname.toLowerCase();
  const domain = String(cookie.domain || "").trim().toLowerCase().replace(/^\./, "");
  if (!domain) return false;

  const exactOrSubdomain = host === domain || host.endsWith(`.${domain}`);
  // Google auth cookies on .google.com are also attached to googleusercontent.com / ggpht.com media hops
  const googleAuthCrossDomain =
    (domain === "google.com" || domain === "googleusercontent.com") &&
    (host.endsWith(".googleusercontent.com") ||
      host === "googleusercontent.com" ||
      host.endsWith(".ggpht.com") ||
      host === "ggpht.com" ||
      host.endsWith(".google.com") ||
      host === "google.com");

  if (!exactOrSubdomain && !googleAuthCrossDomain) {
    return false;
  }

  const cookiePath = String(cookie.path || "/");
  if (exactOrSubdomain && cookiePath !== "/" && !targetUrlObj.pathname.startsWith(cookiePath)) {
    return false;
  }
  return true;
}

export class GeminiSlotRuntime {
  constructor(slotRow, pool) {
    this.slotId = String(slotRow.id).trim();
    this.name = String(slotRow.name || this.slotId);
    this.description = String(slotRow.description || "");
    this.profileDir = String(slotRow.profile_dir || "");
    this.proxyOverride = String(slotRow.proxy_override || "");
    this.enabled = Boolean(slotRow.enabled !== 0 && slotRow.enabled !== false);
    this.pool = pool;

    this.context = null;
    this.page = null;
    this.launching = null;
    this.disposed = false;
    this._loginLocked = false;
    this._invalidatingConvCache = false;

    // Expose configStore for M01/M05 helpers when running in isolated test DBs
    this.configStore = pool.configStore;
    this.store = pool.configStore;

    // Bounded in-memory caches (ZERO business data on disk, ZERO image base64 buffers!)
    this.convCache = new Map();
    this._tempSessions = new Set();

    // 60-second in-memory Google cookie snapshot for lock-free concurrent M01 media/upload relays
    this._cookieSnapshot = {
      cookies: [],
      fetchedAt: 0,
      refreshing: null,
    };

    // Active abort controllers keyed by requestId
    this._abortControllers = new Map();

    // Per-conversation (slotId, cid) Task takeover leases (backward-compatible with slot-level lookups)
    this._taskLeases = new Map();

    // Upgraded FIFO queue with real-time position broadcasting & AbortSignal immediate dequeue
    this._queueWaiters = [];
    this._runningEntry = null;
    this._queueSeq = 0;
    this.queueEmitter = new EventEmitter();
    this.queueEmitter.setMaxListeners(100);

    // Multi-tab concurrent page pool (zero user queueing up to pool.maxConcurrentTabs!)
    this._extraIdlePages = [];
    this._checkedOutPages = new Set();
    this._primaryPageInUse = false;
    this._cidPageMap = new Map();
    this._cidSerialChains = new Map();
    this._tabPoolWaiters = [];
    this._dedicatedTaskPages = new Map(); // normCid -> dedicated Page for task remote browser
    this._dedicatedTaskPageSet = new Set();
    this._taskBrowserPinnedPages = new Map(); // Page -> active task-stream observer refCount
    this._activeWatchCids = new Set();
    this._deferredCloseTabs = new Map(); // normCid -> dedicated Page waiting for resumed-task watch to finish

    // Zero-tampering Node-side blob: -> Google HTTPS media mapper (for Nano Banana generated images)
    this._recentGoogleImages = [];
    this._blobMediaMap = new Map();

    // Health & models lightweight metadata caches (zero binary blobs)
    this._inFlight = {
      health: null,
      models: null,
    };
    this.lastHealthAt = 0;
    this.lastModels = null;
    this.lastModelsAt = 0;
    this.lastActivityAt = pool.nowFn();
    this._lastStateSavedAt = 0;
    this.lastError = "";
    this.consecutiveFailures = 0;
    this._launchedProxyUrl = "";
    this._usesSharedBrowser = false;
    this._usesNativeChromeX11 = false;
    this._nativeChromeChild = null;
    this._nativeCdpBrowser = null;
    this._nativeCdpPort = 0;
    this.cachedGoogleProfile = { displayName: "", tier: "" };
    this.lastRunningCids = [];
    this.lastHealth = {
      online: false,
      captchaBlocked: false,
      browserPid: null,
      proxyUrl: maskProxyUrl(this.getProxyUrl()),
      proxyLatencyMs: null,
      proxyOk: false,
      googleSignedIn: false,
      googleAccount: "",
      googleDisplayName: "",
      googleTier: "",
      runningCids: [],
      taskModeAvailable: false,
      currentModel: "",
      availableModels: DEFAULT_ULTRA_MODELS,
      thinkingLevels: DEFAULT_THINKING_LEVELS,
      lastCheckedAt: null,
      error: null,
    };
  }

  // ================= 17-ITEM SlotRuntimeContext CONTRACT =================

  getProxyUrl() {
    const raw =
      this.proxyOverride ||
      this.pool?.configStore?.getConfig?.("default_proxy", DEFAULT_LOCAL_PROXY_URL) ||
      DEFAULT_LOCAL_PROXY_URL;
    return normalizeProxyUrl(raw);
  }

  getEffectiveProxy() {
    return this.getProxyUrl();
  }

  isLoginLocked() {
    return Boolean(this._loginLocked || this.pool?.isLoginLocked?.(this.slotId));
  }

  get nativeX11Display() {
    return this._usesNativeChromeX11 && process.platform === "linux"
      ? String(this.pool?.nativeChromeDisplay || "").trim()
      : "";
  }

  withX11InputLock(fn, opts = {}) {
    if (this.pool && typeof this.pool.withX11InputLock === "function") {
      return this.pool.withX11InputLock(fn, opts);
    }
    return Promise.resolve().then(fn);
  }

  get queueDepth() {
    return this._queueWaiters.length;
  }

  get pendingCount() {
    return (
      this._queueWaiters.length +
      (this._runningEntry ? 1 : 0) +
      this._checkedOutPages.size +
      this._tabPoolWaiters.length
    );
  }

  get busy() {
    return Boolean(this._runningEntry || this._checkedOutPages.size > 0);
  }

  _isSpecificPageClosed(page) {
    if (!page) return true;
    try {
      return typeof page.isClosed === "function" ? Boolean(page.isClosed()) : false;
    } catch {
      return true;
    }
  }

  bindCidPage(cid, page) {
    const normCid = normalizeCid(cid);
    if (!normCid || !page) return;
    this._cidPageMap.set(normCid, page);
  }

  unbindCidPage(cid, page = null) {
    const normCid = normalizeCid(cid);
    if (!normCid) return;
    if (!page || this._cidPageMap.get(normCid) === page) {
      this._cidPageMap.delete(normCid);
    }
  }

  getPageForCid(cid) {
    const normCid = normalizeCid(cid);
    if (normCid) {
      const dedicated = this._dedicatedTaskPages.get(normCid);
      if (dedicated && !this._isSpecificPageClosed(dedicated)) {
        return dedicated;
      }
      const deferred = this._deferredCloseTabs.get(normCid);
      if (deferred && !this._isSpecificPageClosed(deferred)) {
        return deferred;
      }
      const mapped = this._cidPageMap.get(normCid);
      if (mapped && !this._isSpecificPageClosed(mapped)) {
        return mapped;
      }
    }
    return this.page;
  }

  findOpenPageForCid(cid) {
    const normCid = normalizeCid(cid);
    if (!normCid) return null;
    const dedicated = this._dedicatedTaskPages.get(normCid);
    if (dedicated && !this._isSpecificPageClosed(dedicated)) return dedicated;
    const deferred = this._deferredCloseTabs.get(normCid);
    if (deferred && !this._isSpecificPageClosed(deferred)) return deferred;
    const mapped = this._cidPageMap.get(normCid);
    if (mapped && !this._isSpecificPageClosed(mapped)) {
      try {
        const u = typeof mapped.url === "function" ? String(mapped.url() || "") : "";
        if (!u || u.includes(`/app/${normCid}`)) return mapped;
      } catch {}
    }
    if (this.context && typeof this.context.pages === "function") {
      try {
        for (const p of this.context.pages()) {
          if (!p || this._isSpecificPageClosed(p)) continue;
          const u = typeof p.url === "function" ? String(p.url() || "") : "";
          if (u && u.includes(`/app/${normCid}`)) {
            return p;
          }
        }
      } catch {}
    }
    return null;
  }

  pinTaskBrowserPage(page) {
    if (!page) return;
    const count = this._taskBrowserPinnedPages.get(page) || 0;
    this._taskBrowserPinnedPages.set(page, count + 1);
  }

  unpinTaskBrowserPage(page) {
    if (!page) return;
    const count = this._taskBrowserPinnedPages.get(page) || 0;
    if (count <= 1) {
      this._taskBrowserPinnedPages.delete(page);
    } else {
      this._taskBrowserPinnedPages.set(page, count - 1);
    }
  }

  _isPagePinnedByTaskBrowser(page) {
    return Boolean(page && (this._taskBrowserPinnedPages.get(page) || 0) > 0);
  }

  _isPrimaryPageTaskLeased() {
    this._pruneExpiredTaskLeases();
    if (this._taskLeases.size === 0) return false;
    const maxTabs = Math.max(1, Number(this.pool?.maxConcurrentTabs) || 1);
    for (const [key, lease] of this._taskLeases.entries()) {
      if (!lease || lease.active === false) continue;
      if (maxTabs <= 1 || key === "__slot__") return true;
      const dedicated = this._dedicatedTaskPages.get(key);
      if (!dedicated || dedicated === this.page) return true;
    }
    return false;
  }

  setCidWatchActive(cid, active) {
    const normCid = normalizeCid(cid);
    if (!normCid) return;
    if (active) {
      this._activeWatchCids.add(normCid);
      return;
    }
    this._activeWatchCids.delete(normCid);
    const deferred = this._deferredCloseTabs.get(normCid);
    if (deferred && !this._dedicatedTaskPages.has(normCid)) {
      this._deferredCloseTabs.delete(normCid);
      this._dedicatedTaskPageSet.delete(deferred);
      this.unbindCidPage(normCid, deferred);
      if (deferred !== this.page && !this._isSpecificPageClosed(deferred)) {
        try {
          void deferred.close?.().catch?.(() => {});
        } catch {}
      }
    }
  }

  async acquireDedicatedTabForCid(cid, { signal = null } = {}) {
    const normCid = normalizeCid(cid);
    if (!normCid) {
      return { page: this.page || null, ownedByCaller: false };
    }
    if (signal?.aborted) {
      throw createAbortError(signal.reason || "USER_STOP");
    }
    if (this.disposed) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位已停用或正在重启");
    }
    if (this.isLoginLocked()) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在进行远程登录验证，请稍后再试");
    }

    // 1. Reuse existing dedicated tab for this exact cid
    const existingDedicated = this._dedicatedTaskPages.get(normCid);
    if (existingDedicated && !this._isSpecificPageClosed(existingDedicated)) {
      return { page: existingDedicated, ownedByCaller: true };
    }
    if (existingDedicated) {
      this._dedicatedTaskPages.delete(normCid);
      this._dedicatedTaskPageSet.delete(existingDedicated);
    }

    // 2. Reclaim a deferred-close dedicated tab still open for this exact cid (e.g. reopened during watch)
    const deferred = this._deferredCloseTabs.get(normCid);
    if (deferred && !this._isSpecificPageClosed(deferred)) {
      this._deferredCloseTabs.delete(normCid);
      this._dedicatedTaskPages.set(normCid, deferred);
      this._dedicatedTaskPageSet.add(deferred);
      this.bindCidPage(normCid, deferred);
      return { page: deferred, ownedByCaller: true };
    }
    if (deferred) {
      this._deferredCloseTabs.delete(normCid);
      this._dedicatedTaskPageSet.delete(deferred);
    }

    // 3. Reuse any open tab ALREADY navigated to /app/<normCid> (e.g. an active streamChatMessage tab)
    if (this.context && typeof this.context.pages === "function") {
      try {
        for (const p of this.context.pages()) {
          if (!p || this._isSpecificPageClosed(p)) continue;
          const u = typeof p.url === "function" ? String(p.url() || "") : "";
          if (u && u.includes(`/app/${normCid}`)) {
            this.bindCidPage(normCid, p);
            return { page: p, ownedByCaller: false };
          }
        }
      } catch {}
    }

    // 4. Open an isolated dedicated tab when multi-tab mode is enabled so different cids never collide!
    const maxTabs = Math.max(1, Number(this.pool?.maxConcurrentTabs) || 1);
    if (maxTabs > 1 && this.context && typeof this.context.newPage === "function") {
      const maxDedicated = Math.max(4, maxTabs + 2);
      // Reap any closed tabs before enforcing cap
      for (const p of Array.from(this._dedicatedTaskPageSet)) {
        if (this._isSpecificPageClosed(p)) {
          this._dedicatedTaskPageSet.delete(p);
        }
      }
      if (this._dedicatedTaskPageSet.size >= maxDedicated) {
        throw createSlotError(503, "UPSTREAM_BUSY", "当前槽位并发云端浏览器窗口数已达上限，请先关闭其他任务的远程画面");
      }

      let tab = null;
      while (this._extraIdlePages.length > 0) {
        const candidate = this._extraIdlePages.pop();
        if (
          candidate &&
          candidate !== this.page &&
          !this._isSpecificPageClosed(candidate) &&
          !this._checkedOutPages.has(candidate) &&
          !this._dedicatedTaskPageSet.has(candidate) &&
          !this._isPagePinnedByTaskBrowser(candidate)
        ) {
          tab = candidate;
          break;
        }
      }
      if (!tab) {
        const createTab = () => this.context.newPage();
        tab =
          this.nativeX11Display && typeof this.withX11InputLock === "function"
            ? await this.withX11InputLock(createTab, { signal })
            : await createTab();
        if (typeof tab.setDefaultTimeout === "function") {
          tab.setDefaultTimeout(30_000);
        }
      }

      this._dedicatedTaskPages.set(normCid, tab);
      this._dedicatedTaskPageSet.add(tab);
      this.bindCidPage(normCid, tab);
      if (typeof tab.once === "function") {
        tab.once("close", () => {
          if (this._dedicatedTaskPages.get(normCid) === tab) {
            this._dedicatedTaskPages.delete(normCid);
          }
          if (this._deferredCloseTabs.get(normCid) === tab) {
            this._deferredCloseTabs.delete(normCid);
          }
          this._dedicatedTaskPageSet.delete(tab);
          this._taskBrowserPinnedPages.delete(tab);
          this.unbindCidPage(normCid, tab);
        });
      }
      return { page: tab, ownedByCaller: true };
    }

    return { page: this.page || null, ownedByCaller: false };
  }

  async releaseDedicatedTabForCid(cid, page, { ownedByCaller = false } = {}) {
    const normCid = normalizeCid(cid);
    if (normCid && (!page || this._dedicatedTaskPages.get(normCid) === page)) {
      this._dedicatedTaskPages.delete(normCid);
    }
    if (!ownedByCaller || !page || page === this.page) {
      return { closed: false, deferred: false };
    }
    if (normCid && this._activeWatchCids.has(normCid) && !this.disposed && !this._isSpecificPageClosed(page)) {
      this._deferredCloseTabs.set(normCid, page);
      return { closed: false, deferred: true };
    }
    if (normCid && this._deferredCloseTabs.get(normCid) === page) {
      this._deferredCloseTabs.delete(normCid);
    }
    this._dedicatedTaskPageSet.delete(page);
    this._taskBrowserPinnedPages.delete(page);
    if (normCid) {
      this.unbindCidPage(normCid, page);
    }
    if (!this._isSpecificPageClosed(page)) {
      try {
        await page.close?.();
        return { closed: true, deferred: false };
      } catch {
        return { closed: false, deferred: false };
      }
    }
    return { closed: true, deferred: false };
  }

  async _acquirePooledPage({ signal = null } = {}) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason || "USER_STOP");
    }
    if (this.disposed) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位已停用或正在重启");
    }
    if (this.isLoginLocked()) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在进行远程登录验证，请稍后再试");
    }
    if (!this.context || !this.page || this._isPageClosed()) {
      await this.ensureReady();
    }
    if (signal?.aborted) {
      throw createAbortError(signal.reason || "USER_STOP");
    }

    // 1. Primary warm page if completely free and not pinned/leased by an active Task browser view or takeover
    if (
      !this._primaryPageInUse &&
      !this._runningEntry &&
      !this._isPagePinnedByTaskBrowser(this.page) &&
      !this._isPrimaryPageTaskLeased() &&
      this.page &&
      !this._isSpecificPageClosed(this.page)
    ) {
      this._primaryPageInUse = true;
      this._checkedOutPages.add(this.page);
      return this.page;
    }

    // 2. Reuse a pre-warmed idle extra tab if available
    while (this._extraIdlePages.length > 0) {
      const candidate = this._extraIdlePages.pop();
      if (
        candidate &&
        !this._isSpecificPageClosed(candidate) &&
        !this._dedicatedTaskPageSet.has(candidate) &&
        !this._isPagePinnedByTaskBrowser(candidate)
      ) {
        this._checkedOutPages.add(candidate);
        return candidate;
      }
    }

    // 3. Open a fresh concurrent tab inside the same authenticated BrowserContext (zero queueing!)
    const maxTabs = Math.max(1, Number(this.pool?.maxConcurrentTabs) || 1);
    if (this._checkedOutPages.size < maxTabs && this.context && typeof this.context.newPage === "function") {
      // In Native X11 Chrome mode, creating a new tab activates it in the OS window; serialize with X11 input lock
      // so background tab creation never steals focus mid-typing/click/clipboard paste!
      const createTab = () => this.context.newPage();
      const tab =
        this.nativeX11Display && typeof this.withX11InputLock === "function"
          ? await this.withX11InputLock(createTab, { signal })
          : await createTab();
      if (typeof tab.setDefaultTimeout === "function") {
        tab.setDefaultTimeout(30_000);
      }
      this._checkedOutPages.add(tab);
      return tab;
    }

    // 4. All maxTabs are simultaneously busy: wait for next released tab (cancellable via signal)
    return await new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        settled: false,
        signal,
        onAbort: null,
      };
      if (signal && typeof signal.addEventListener === "function") {
        waiter.onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = this._tabPoolWaiters.indexOf(waiter);
          if (idx !== -1) this._tabPoolWaiters.splice(idx, 1);
          reject(createAbortError(signal.reason || "QUEUE_CANCELLED"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this._tabPoolWaiters.push(waiter);
    });
  }

  _releasePooledPage(page, { recycle = true } = {}) {
    if (!page) return;
    this._checkedOutPages.delete(page);
    if (page === this.page) {
      this._primaryPageInUse = false;
    }
    for (const [k, v] of Array.from(this._cidPageMap.entries())) {
      if (v === page) this._cidPageMap.delete(k);
    }

    const pageUsable = !this.disposed && !this.isLoginLocked() && !this._isSpecificPageClosed(page);
    if (page === this.page && pageUsable && this._queueWaiters.length > 0) {
      this._pumpQueue();
      if (this._runningEntry) {
        return;
      }
    }
    if (pageUsable && recycle) {
      while (this._tabPoolWaiters.length > 0) {
        const waiter = this._tabPoolWaiters.shift();
        if (!waiter || waiter.settled) continue;
        waiter.settled = true;
        if (waiter.onAbort && waiter.signal) {
          try {
            waiter.signal.removeEventListener("abort", waiter.onAbort);
          } catch {}
        }
        if (page === this.page) this._primaryPageInUse = true;
        this._checkedOutPages.add(page);
        waiter.resolve(page);
        return;
      }
    }

    if (page !== this.page) {
      if (pageUsable && recycle && this._extraIdlePages.length < 2) {
        this._extraIdlePages.push(page);
      } else {
        try {
          void page.close?.().catch?.(() => {});
        } catch {}
      }
    }
  }

  async runConcurrentPageTask(taskFn, opts = {}) {
    this.lastActivityAt = this.pool.nowFn();
    const maxTabs = Math.max(1, Number(this.pool?.maxConcurrentTabs) || 1);
    if (maxTabs <= 1) {
      return await this.enqueue(() => taskFn(this), opts);
    }
    if (typeof taskFn !== "function") {
      throw createSlotError(400, "FORBIDDEN", "任务必须为可执行函数");
    }
    if (this.disposed) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位已停用或正在重启");
    }
    if (this.isLoginLocked()) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在进行远程登录验证，请稍后再试");
    }
    const signal = opts?.signal || null;
    if (signal?.aborted) {
      throw createAbortError(signal.reason || "QUEUE_CANCELLED");
    }

    const normCid = normalizeCid(opts?.cid);
    const runBody = async () => {
      if (signal?.aborted) {
        throw createAbortError(signal.reason || "QUEUE_CANCELLED");
      }
      const page = await this._acquirePooledPage({ signal });
      if (normCid) this.bindCidPage(normCid, page);
      const scopedRuntime = new Proxy(this, {
        get(target, prop) {
          if (prop === "page") return page;
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      const timeoutMs = opts?.timeoutMs !== undefined ? Number(opts.timeoutMs) : 180_000;
      let timer = null;
      let onAbort = null;
      let recycle = true;
      let taskSettled = false;
      const taskPromise = Promise.resolve().then(() => taskFn(scopedRuntime));
      const settledPromise = taskPromise.then(
        () => {
          taskSettled = true;
        },
        () => {
          taskSettled = true;
        }
      );
      try {
        const racers = [taskPromise];
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          racers.push(
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                recycle = false;
                reject(createSlotError(504, "UPSTREAM_TIMEOUT", `槽位操作超时 (${Math.round(timeoutMs / 1000)}s)`));
              }, timeoutMs);
              timer.unref?.();
            })
          );
        }
        if (signal && typeof signal.addEventListener === "function") {
          racers.push(
            new Promise((_, reject) => {
              if (signal.aborted) {
                recycle = false;
                reject(createAbortError(signal.reason || "QUEUE_CANCELLED"));
                return;
              }
              onAbort = () => {
                recycle = false;
                reject(createAbortError(signal.reason || "QUEUE_CANCELLED"));
              };
              signal.addEventListener("abort", onAbort, { once: true });
            })
          );
        }
        return await Promise.race(racers);
      } catch (err) {
        if (signal?.aborted || isTargetClosedError(err)) {
          recycle = false;
        }
        if (
          err?.code === "SLOT_AUTH_EXPIRED" ||
          Number(err?.status) === 401 ||
          classifySlotError(err).code === "SLOT_AUTH_EXPIRED"
        ) {
          this.markAuthExpired(err?.message);
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort && signal && typeof signal.removeEventListener === "function") {
          try {
            signal.removeEventListener("abort", onAbort);
          } catch {}
        }
        this.lastActivityAt = this.pool.nowFn();
        if (taskSettled) {
          this._releasePooledPage(page, { recycle });
        } else {
          // Do NOT double-check-out a page whose aborted/timed-out taskFn is still navigating or evaluating!
          // Extra tabs are closed immediately to cancel in-flight CDP work; primary this.page stays held until
          // taskPromise settles (with bounded safety cap) while other callers cleanly use extra tabs.
          let released = false;
          const finishRelease = () => {
            if (released) return;
            released = true;
            this._releasePooledPage(page, { recycle: false });
          };
          if (page !== this.page) {
            try {
              void page.close?.().catch?.(() => {});
            } catch {}
          }
          const safetyTimer = setTimeout(finishRelease, page === this.page ? 4000 : 1500);
          safetyTimer.unref?.();
          settledPromise.then(() => {
            clearTimeout(safetyTimer);
            finishRelease();
          });
        }
      }
    };

    // Only serialize requests targeting the exact same non-empty cid; all new chats and distinct cids run 100% concurrently!
    if (!normCid) {
      return await runBody();
    }
    const prev = this._cidSerialChains.get(normCid) || Promise.resolve();
    const waitForPrev = signal && typeof signal.addEventListener === "function"
      ? new Promise((resolve, reject) => {
          if (signal.aborted) return reject(createAbortError(signal.reason || "QUEUE_CANCELLED"));
          let settled = false;
          const abortPrev = () => {
            if (settled) return;
            settled = true;
            reject(createAbortError(signal.reason || "QUEUE_CANCELLED"));
          };
          signal.addEventListener("abort", abortPrev, { once: true });
          prev.catch(() => {}).then(() => {
            if (settled) return;
            settled = true;
            try {
              signal.removeEventListener("abort", abortPrev);
            } catch {}
            resolve();
          });
        })
      : prev.catch(() => {});

    const next = waitForPrev.then(runBody);
    const tracked = next.catch(() => {}).finally(() => {
      if (this._cidSerialChains.get(normCid) === tracked) {
        this._cidSerialChains.delete(normCid);
      }
    });
    this._cidSerialChains.set(normCid, tracked);
    return await next;
  }

  async ensureReady() {
    if (this.disposed) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位已停用或正在重启");
    }
    if (this.isLoginLocked()) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在进行远程登录验证，请稍后再试");
    }
    if (this.context && this.page && !this._isPageClosed()) {
      return { slotId: this.slotId, page: this.page, context: this.context, online: true };
    }
    if (this.launching) {
      await this.launching;
      return { slotId: this.slotId, page: this.page, context: this.context, online: Boolean(this.page && !this._isPageClosed()) };
    }
    this.launching = this._launch().finally(() => {
      this.launching = null;
    });
    await this.launching;
    return {
      slotId: this.slotId,
      page: this.page,
      context: this.context,
      online: Boolean(this.context && this.page && !this._isPageClosed()),
    };
  }

  async ensureStarted() {
    return this.ensureReady();
  }

  recordMediaRedirectUrl(fromUrl, toUrl) {
    const src = String(fromUrl ?? "").trim();
    const dst = String(toUrl ?? "").trim();
    if (!src || !dst || src === dst) return;
    if (!isAllowedGoogleUrl(src) || !isAllowedGoogleUrl(dst)) return;
    if (!this._mediaRedirectMap) {
      this._mediaRedirectMap = new Map();
    }
    this._mediaRedirectMap.delete(src);
    this._mediaRedirectMap.set(src, {
      url: dst,
      recordedAt: this.pool?.nowFn?.() ?? Date.now(),
    });
    // Force lock-free cookie snapshot refresh on next media relay so fresh lh3 cookies match /rd-gg/
    if (this._cookieSnapshot) {
      this._cookieSnapshot.fetchedAt = 0;
    }
    if (this._mediaRedirectMap.size > 512) {
      const oldest = this._mediaRedirectMap.keys().next().value;
      if (oldest) this._mediaRedirectMap.delete(oldest);
    }
  }

  resolveMediaRedirectUrl(rawUrl) {
    const src = String(rawUrl ?? "").trim();
    if (!src || !this._mediaRedirectMap) return src;
    const entry = this._mediaRedirectMap.get(src);
    if (!entry) return src;
    const url = typeof entry === "string" ? entry : entry.url;
    const recordedAt = typeof entry === "object" && entry ? Number(entry.recordedAt) || 0 : 0;
    const now = this.pool?.nowFn?.() ?? Date.now();
    if (recordedAt > 0 && now - recordedAt > 90_000) {
      this._mediaRedirectMap.delete(src);
      return src;
    }
    return url && isAllowedGoogleUrl(url) ? url : src;
  }

  recordBlobMediaUrl(blobUrl, upstreamUrl, mimeType = "") {
    const bUrl = String(blobUrl ?? "").trim();
    const uUrl = String(upstreamUrl ?? "").trim();
    if (!bUrl.startsWith("blob:") || !uUrl || !isAllowedGoogleUrl(uUrl)) return;
    if (!this._blobMediaMap) {
      this._blobMediaMap = new Map();
    }
    const cleanMime = String(mimeType || "").split(";")[0].trim().toLowerCase();
    this._blobMediaMap.delete(bUrl);
    this._blobMediaMap.set(bUrl, {
      url: uUrl,
      mimeType: cleanMime,
      recordedAt: this.pool?.nowFn?.() ?? Date.now(),
    });
    if (this._cookieSnapshot) {
      this._cookieSnapshot.fetchedAt = 0;
    }
    while (this._blobMediaMap.size > 512) {
      const oldest = this._blobMediaMap.keys().next().value;
      if (!oldest) break;
      this._blobMediaMap.delete(oldest);
    }
  }

  resolveBlobMediaMeta(rawUrl) {
    const src = String(rawUrl ?? "").trim();
    if (!src || !src.startsWith("blob:") || !this._blobMediaMap) return null;
    const entry = this._blobMediaMap.get(src);
    if (!entry) return null;
    const url = typeof entry === "string" ? entry : String(entry.url || "").trim();
    const mimeType = typeof entry === "object" && entry ? String(entry.mimeType || "").trim() : "";
    if (!url || !isAllowedGoogleUrl(url)) return null;
    return {
      url: this.resolveMediaRedirectUrl(url),
      mimeType,
    };
  }

  resolveBlobMediaUrl(rawUrl) {
    return this.resolveBlobMediaMeta(rawUrl)?.url || "";
  }

  signMediaToken(userId, meta = {}) {
    const uid = String(userId ?? "").trim();
    if (!uid) {
      throw createSlotError(403, "FORBIDDEN", "签发媒体令牌缺少用户标识");
    }
    const resolvedUrl = meta?.url ? this.resolveMediaRedirectUrl(meta.url) : meta?.url;
    return relaySignMediaToken({
      ...meta,
      url: resolvedUrl,
      userId: uid,
      slotId: this.slotId,
      store: this.pool?.configStore,
    });
  }

  verifyMediaToken(token, opts = {}) {
    return relayVerifyMediaToken(token, {
      store: this.pool?.configStore,
      ...opts,
    });
  }

  isUserAuthorized(userId, cid = "", opts = {}) {
    if (!this.pool || typeof this.pool.isUserAuthorizedForSlot !== "function") {
      return true;
    }
    return this.pool.isUserAuthorizedForSlot(userId, this.slotId, cid, opts);
  }

  registerAbort(requestId, controller) {
    const reqId = String(requestId ?? "").trim();
    if (!reqId || !controller) return false;
    this._abortControllers.set(reqId, controller);
    return true;
  }

  abortRequest(requestId, reason = "USER_STOP") {
    const reqId = String(requestId ?? "").trim();
    if (!reqId) return false;
    const ctrl = this._abortControllers.get(reqId);
    if (!ctrl) return false;
    this._abortControllers.delete(reqId);
    try {
      if (typeof ctrl.abort === "function" && !ctrl.signal?.aborted) {
        ctrl.abort(reason);
      } else if (typeof ctrl === "function") {
        ctrl(reason);
      }
    } catch {}
    return true;
  }

  clearAbort(requestId) {
    const reqId = String(requestId ?? "").trim();
    if (!reqId) return false;
    return this._abortControllers.delete(reqId);
  }

  invalidateConvCache(cid = null) {
    if (this._invalidatingConvCache) return;
    this._invalidatingConvCache = true;
    try {
      const cleanCid = cid !== null && cid !== undefined && String(cid).trim() !== "" ? normalizeCid(cid) : null;
      if (cleanCid) {
        this.convCache.delete(cleanCid);
      } else {
        this.convCache.clear();
      }
      invalidateConversationCache(this, cleanCid);
    } finally {
      this._invalidatingConvCache = false;
    }
  }

  markTempSession(tempId) {
    const clean = normalizeCid(tempId);
    if (!clean) return false;
    if (this._tempSessions.has(clean)) {
      this._tempSessions.delete(clean);
    }
    this._tempSessions.add(clean);
    while (this._tempSessions.size > MAX_TEMP_SESSION_IDS) {
      const oldest = this._tempSessions.values().next().value;
      if (oldest === undefined) break;
      this._tempSessions.delete(oldest);
    }
    this.convCache.delete(clean);
    invalidateConversationCache(this, clean);
    return true;
  }

  isTempSession(cid) {
    const clean = normalizeCid(cid);
    if (!clean) return false;
    return this._tempSessions.has(clean);
  }

  _pruneExpiredTaskLeases(now = this.pool.nowFn()) {
    for (const [k, lease] of Array.from(this._taskLeases.entries())) {
      if (!lease || lease.active === false || (Number.isFinite(lease.expiresAt) && lease.expiresAt <= now)) {
        this._taskLeases.delete(k);
      }
    }
  }

  getAllTaskLeases() {
    this._pruneExpiredTaskLeases();
    return Array.from(this._taskLeases.values()).map((l) => ({ ...l }));
  }

  getTaskLease(cid = "") {
    this._pruneExpiredTaskLeases();
    if (this._taskLeases.size === 0) return null;
    const normCid = normalizeCid(cid);
    if (normCid) {
      const exact = this._taskLeases.get(normCid) || this._taskLeases.get("__slot__") || null;
      return exact ? { ...exact } : null;
    }
    const slotWide = this._taskLeases.get("__slot__");
    if (slotWide) return { ...slotWide };
    const first = this._taskLeases.values().next().value;
    return first ? { ...first } : null;
  }

  acquireTaskLease(userId, cid = "", ttlMs = DEFAULT_TASK_LEASE_TTL_MS) {
    if (this.disposed) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位已停用");
    }
    if (this.isLoginLocked()) {
      throw createSlotError(409, "UPSTREAM_BUSY", "当前槽位正在执行远程登录验证，暂无法接管任务");
    }
    const uid = String(userId ?? "").trim();
    if (!uid) {
      throw createSlotError(403, "FORBIDDEN", "缺少有效的用户身份标识");
    }
    const now = this.pool.nowFn();
    this._pruneExpiredTaskLeases(now);

    const normCid = normalizeCid(cid);
    const maxTabs = Math.max(1, Number(this.pool?.maxConcurrentTabs) || 1);
    let leaseKey = normCid || "__slot__";
    let existing = null;

    if (normCid) {
      existing = this._taskLeases.get(normCid) || this._taskLeases.get("__slot__") || null;
      if (existing && existing.userId !== uid) {
        throw createSlotError(409, "UPSTREAM_BUSY", "当前任务窗口已由其他用户接管，请稍后再试");
      }
      // In single-tab mode (maxConcurrentTabs <= 1), only one user can hold the single page at a time
      if (!existing && maxTabs <= 1) {
        for (const other of this._taskLeases.values()) {
          if (other && other.userId !== uid) {
            throw createSlotError(409, "UPSTREAM_BUSY", "当前任务窗口已由其他用户接管，请稍后再试");
          }
        }
      }
    } else {
      // Slot-wide lease acquisition (empty cid): reject if any other user holds an active lease
      for (const other of this._taskLeases.values()) {
        if (other && other.userId !== uid) {
          throw createSlotError(409, "UPSTREAM_BUSY", "当前任务窗口已由其他用户接管，请稍后再试");
        }
        if (other && other.userId === uid && !existing) {
          existing = other;
          if (other.cid) leaseKey = other.cid;
        }
      }
    }

    const effectiveTtlMs = clamp(
      Number(ttlMs) || DEFAULT_TASK_LEASE_TTL_MS,
      DEFAULT_TASK_LEASE_MIN_TTL_MS,
      DEFAULT_TASK_LEASE_MAX_TTL_MS
    );
    const resolvedCid = normCid || existing?.cid || "";
    if (resolvedCid && leaseKey === "__slot__") {
      leaseKey = resolvedCid;
    }
    const lease = {
      active: true,
      slotId: this.slotId,
      userId: uid,
      cid: resolvedCid,
      acquiredAt: existing ? existing.acquiredAt : now,
      renewedAt: now,
      expiresAt: now + effectiveTtlMs,
      ttlMs: effectiveTtlMs,
    };
    this._taskLeases.set(leaseKey, lease);
    return {
      ok: true,
      ...lease,
    };
  }

  releaseTaskLease(userId = "", cid = "", force = false) {
    this._pruneExpiredTaskLeases();
    const uid = String(userId ?? "").trim();
    const normCid = normalizeCid(cid);

    if (this._taskLeases.size === 0) {
      return {
        ok: true,
        slotId: this.slotId,
        cid: normCid,
        released: true,
        alreadyReleased: true,
      };
    }

    // Force-release ALL leases on this slot when cid is empty (e.g. suspendSlotForLogin / close)
    if (force && !normCid) {
      const first = this._taskLeases.values().next().value;
      this._taskLeases.clear();
      return {
        ok: true,
        slotId: this.slotId,
        cid: first?.cid || "",
        released: true,
        alreadyReleased: false,
      };
    }

    // Specific cid targeted
    if (normCid) {
      const key = this._taskLeases.has(normCid) ? normCid : this._taskLeases.has("__slot__") ? "__slot__" : "";
      const existing = key ? this._taskLeases.get(key) : null;
      if (!existing) {
        return {
          ok: true,
          slotId: this.slotId,
          cid: normCid,
          released: true,
          alreadyReleased: true,
        };
      }
      if (!force && (!uid || existing.userId !== uid)) {
        throw createSlotError(403, "FORBIDDEN", "无权释放其他用户的任务接管锁");
      }
      this._taskLeases.delete(key);
      return {
        ok: true,
        slotId: this.slotId,
        cid: existing.cid || normCid,
        released: true,
        alreadyReleased: false,
      };
    }

    // Non-force release with empty cid (e.g. panel-close beacon): release all leases held by uid
    let releasedCid = "";
    let releasedCount = 0;
    for (const [k, lease] of Array.from(this._taskLeases.entries())) {
      if (uid && lease.userId === uid) {
        if (!releasedCid) releasedCid = lease.cid || "";
        this._taskLeases.delete(k);
        releasedCount += 1;
      }
    }
    if (releasedCount > 0) {
      return {
        ok: true,
        slotId: this.slotId,
        cid: releasedCid,
        released: true,
        alreadyReleased: false,
      };
    }

    // If a slot-wide lease exists and belongs to someone else (or caller lacks uid), block with 403
    const slotWide = this._taskLeases.get("__slot__");
    if (slotWide && (!uid || slotWide.userId !== uid)) {
      throw createSlotError(403, "FORBIDDEN", "无权释放其他用户的任务接管锁");
    }
    if (!uid && this._taskLeases.size > 0) {
      throw createSlotError(403, "FORBIDDEN", "无权释放其他用户的任务接管锁");
    }

    return {
      ok: true,
      slotId: this.slotId,
      cid: "",
      released: true,
      alreadyReleased: true,
    };
  }

  // ================= 60s LOCK-FREE MEMORY COOKIE SNAPSHOT =================

  updateCookieSnapshot(cookies) {
    if (!Array.isArray(cookies)) return;
    this._cookieSnapshot.cookies = cookies.map((c) => ({
      name: String(c.name || ""),
      value: String(c.value ?? ""),
      domain: String(c.domain || ".google.com"),
      path: String(c.path || "/"),
      expires: Number(c.expires || 0),
      secure: c.secure !== false,
    }));
    this._cookieSnapshot.fetchedAt = this.pool.nowFn();
  }

  clearCookieSnapshot() {
    this._cookieSnapshot.cookies = [];
    this._cookieSnapshot.fetchedAt = 0;
    this._cookieSnapshot.refreshing = null;
  }

  async _refreshCookieSnapshotFromContext() {
    if (!this.context || typeof this.context.cookies !== "function") {
      return this._cookieSnapshot.cookies;
    }
    if (this._cookieSnapshot.refreshing) {
      return this._cookieSnapshot.refreshing;
    }
    const ctxRef = this.context;
    const p = (async () => {
      try {
        const list = await ctxRef.cookies(COOKIE_SNAPSHOT_URLS);
        if (this.context === ctxRef && Array.isArray(list)) {
          this.updateCookieSnapshot(list);
          if (
            this._usesSharedBrowser &&
            hasValidGeminiAuthCookies(list, this.pool.nowFn()).hasPsid
          ) {
            await this.persistStorageState({ force: false }).catch(() => {});
          }
        }
      } catch {
        // Keep last valid in-memory snapshot if transient CDP read fails
      }
      return this._cookieSnapshot.cookies;
    })().finally(() => {
      if (this._cookieSnapshot.refreshing === p) {
        this._cookieSnapshot.refreshing = null;
      }
    });
    this._cookieSnapshot.refreshing = p;
    return p;
  }

  async persistStorageState({ force = false } = {}) {
    if (!this.context || typeof this.context.storageState !== "function") return false;
    const statePath = resolveSlotStorageStatePath(this.profileDir);
    if (!statePath) return false;
    const now = this.pool.nowFn();
    if (!force && this._lastStateSavedAt > 0 && now - this._lastStateSavedAt < 60_000) {
      return false;
    }
    const curUrl = typeof this.page?.url === "function" ? String(this.page.url() || "") : "";
    if (curUrl && isGoogleAuthUrl(curUrl)) {
      return false;
    }
    if (
      this.lastHealth?.googleSignedIn === false &&
      (this.lastHealth?.lastCheckedAt !== null || fs.existsSync(statePath))
    ) {
      return false;
    }
    let cookies = Array.isArray(this._cookieSnapshot?.cookies) ? this._cookieSnapshot.cookies : [];
    if (cookies.length === 0 && typeof this.context.cookies === "function") {
      cookies = await this.context.cookies(COOKIE_SNAPSHOT_URLS).catch(() => []);
    }
    if (!hasValidGeminiAuthCookies(cookies, now).hasPsid) {
      return false;
    }
    const tmpPath = `${statePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}`;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      await this.context.storageState({ path: tmpPath });
      if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size <= 0) {
        return false;
      }
      fs.renameSync(tmpPath, statePath);
      try {
        fs.chmodSync(statePath, 0o600);
      } catch {}
      this._lastStateSavedAt = now;
      return true;
    } catch {
      return false;
    } finally {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.rmSync(tmpPath, { force: true });
        }
      } catch {}
    }
  }

  /**
   * Lock-free concurrent Google cookie header lookup backed by a 60s in-memory snapshot (ZERO disk,
   * NEVER calls enqueue()). Safe to invoke concurrently by M01 mediaStreamRelay / uploadStreamRelay
   * even while the slot queue is saturated by a long chat/task stream.
   */
  async getGoogleCookieHeader(targetUrl = "https://gemini.google.com") {
    if (this.disposed || this.isLoginLocked()) {
      return "";
    }
    const cleanUrl = String(targetUrl || "https://gemini.google.com").trim();
    if (!isAllowedGoogleUrl(cleanUrl)) {
      return "";
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(cleanUrl);
    } catch {
      return "";
    }

    const now = this.pool.nowFn();
    const ttlMs = this.pool.cookieTtlMs;
    const isFresh =
      this._cookieSnapshot.fetchedAt > 0 &&
      now - this._cookieSnapshot.fetchedAt < ttlMs &&
      this._cookieSnapshot.cookies.length > 0;

    if (!isFresh && this.context && !this.disposed && !this.isLoginLocked()) {
      await this._refreshCookieSnapshotFromContext();
    }

    const nowSec = Math.floor(this.pool.nowFn() / 1000);
    const dedup = new Map();
    for (const c of this._cookieSnapshot.cookies) {
      if (cookieMatchesUrl(c, parsedUrl, nowSec)) {
        dedup.set(c.name, c.value);
      }
    }
    return Array.from(dedup.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  // ================= UPGRADED FIFO ENQUEUE WITH REAL-TIME QUEUE BROADCAST & ABORT =================

  _assertTaskLeaseAllowsEnqueue(opts = {}) {
    if (opts.allowDuringTakeover === true) return;
    this._pruneExpiredTaskLeases();
    if (this._taskLeases.size === 0) return;

    const callerUserId = String(opts.userId ?? "").trim();
    const callerCid = normalizeCid(opts.cid);
    const requiresNav = opts.mutatesPage === true || opts.requiresPageNavigation !== false;
    if (!requiresNav) return;

    const maxTabs = Math.max(1, Number(this.pool?.maxConcurrentTabs) || 1);
    for (const [key, lease] of this._taskLeases.entries()) {
      if (!lease || lease.active === false) continue;
      const leaseCid = normalizeCid(lease.cid);
      const usesDedicatedExtraTab =
        maxTabs > 1 &&
        key !== "__slot__" &&
        this._dedicatedTaskPages.has(key) &&
        this._dedicatedTaskPages.get(key) !== this.page;
      // If this lease lives on its own isolated extra tab, enqueue() on primary this.page won't touch it
      // unless the caller is targeting that exact leased conversation!
      if (usesDedicatedExtraTab && (!callerCid || callerCid !== leaseCid)) {
        continue;
      }

      // Non-holder page navigation on primary this.page (or on the same leased cid) is strictly frozen
      if (callerUserId && callerUserId !== lease.userId) {
        throw createSlotError(409, "UPSTREAM_BUSY", "当前槽位处于任务远程接管中，非接管用户页面导航已冻结");
      }
      if (!callerUserId && opts.mutatesPage === true) {
        throw createSlotError(409, "UPSTREAM_BUSY", "当前槽位处于任务远程接管中，页面导航已冻结");
      }
      if (leaseCid && callerCid && callerCid !== leaseCid) {
        throw createSlotError(409, "UPSTREAM_BUSY", "当前槽位正在执行另一会话的远程任务接管，请稍后再试");
      }
    }
  }

  _emitQueuePositionForEntry(entry, aheadCount, { force = false } = {}) {
    if (!entry || entry.settled) return;
    const safeAhead = Math.max(0, Math.floor(Number(aheadCount) || 0));
    if (!force && entry.lastReportedAhead === safeAhead) return;
    entry.lastReportedAhead = safeAhead;

    const payload = {
      slotId: this.slotId,
      userId: entry.userId,
      cid: entry.cid,
      requestId: entry.requestId,
      position: safeAhead,
      aheadCount: safeAhead,
      ahead: safeAhead,
      queueLength: this._queueWaiters.length,
    };

    try {
      if (typeof entry.onQueuePosition === "function") {
        entry.onQueuePosition(payload);
      }
    } catch {}
    try {
      if (typeof entry.onQueueUpdate === "function") {
        entry.onQueueUpdate(payload);
      }
    } catch {}
    try {
      if (typeof entry.onQueue === "function") {
        entry.onQueue(payload);
      }
    } catch {}
    try {
      this.queueEmitter.emit("queue", payload);
    } catch {}
    try {
      this.pool?.emit?.("queue", payload);
    } catch {}
  }

  _broadcastQueuePositions() {
    const runningOffset = this._runningEntry ? 1 : 0;
    for (let idx = 0; idx < this._queueWaiters.length; idx += 1) {
      const waiter = this._queueWaiters[idx];
      if (!waiter || waiter.settled) continue;
      waiter.waited = true;
      this._emitQueuePositionForEntry(waiter, idx + runningOffset);
    }
  }

  _detachWaiterAbort(entry) {
    if (entry.signal && entry.onWaitAbort) {
      try {
        entry.signal.removeEventListener("abort", entry.onWaitAbort);
      } catch {}
      entry.onWaitAbort = null;
    }
  }

  enqueue(taskFn, opts = {}) {
    this.lastActivityAt = this.pool.nowFn();
    if (typeof taskFn !== "function") {
      return Promise.reject(createSlotError(400, "FORBIDDEN", "队列任务必须为可执行函数"));
    }
    if (this.disposed) {
      return Promise.reject(createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位已停用或正在重启"));
    }
    if (this.isLoginLocked()) {
      return Promise.reject(createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在进行远程登录验证，请稍后再试"));
    }

    const signal = opts?.signal || null;
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason || "QUEUE_CANCELLED"));
    }

    try {
      this._assertTaskLeaseAllowsEnqueue(opts);
    } catch (leaseErr) {
      return Promise.reject(leaseErr);
    }

    if (this._queueWaiters.length >= this.pool.maxQueueSize) {
      return Promise.reject(createSlotError(503, "UPSTREAM_BUSY", "当前槽位并发队列繁忙，请稍候重试"));
    }

    return new Promise((resolve, reject) => {
      const rawPrio = String(opts?.priority || "normal").trim().toLowerCase();
      const priorityRank = rawPrio === "high" ? 0 : rawPrio === "low" ? 2 : 1;
      const entry = {
        id: ++this._queueSeq,
        priorityRank,
        taskFn,
        opts,
        signal,
        timeoutMs: opts?.timeoutMs !== undefined ? Number(opts.timeoutMs) : 180_000,
        retryOnCrash: opts?.retryOnCrash !== false,
        userId: String(opts?.userId ?? "").trim(),
        cid: normalizeCid(opts?.cid),
        requestId: String(opts?.requestId ?? "").trim(),
        onQueuePosition: typeof opts?.onQueuePosition === "function" ? opts.onQueuePosition : null,
        onQueueUpdate: typeof opts?.onQueueUpdate === "function" ? opts.onQueueUpdate : null,
        onQueue: typeof opts?.onQueue === "function" ? opts.onQueue : null,
        resolve,
        reject,
        settled: false,
        waited: false,
        lastReportedAhead: -1,
        onWaitAbort: null,
      };

      if (signal && typeof signal.addEventListener === "function") {
        entry.onWaitAbort = () => {
          const idx = this._queueWaiters.indexOf(entry);
          if (idx !== -1) {
            this._queueWaiters.splice(idx, 1);
            entry.settled = true;
            this._detachWaiterAbort(entry);
            this._broadcastQueuePositions();
            entry.reject(createAbortError(signal.reason || "QUEUE_CANCELLED"));
          }
        };
        signal.addEventListener("abort", entry.onWaitAbort, { once: true });
      }

      // Priority-aware FIFO insertion: high (chat/conv) jumps ahead of queued low (background health/list),
      // while preserving strict FIFO ordering among entries of the same priority.
      let insertIdx = this._queueWaiters.length;
      if (priorityRank < 2) {
        for (let i = 0; i < this._queueWaiters.length; i += 1) {
          if ((this._queueWaiters[i]?.priorityRank ?? 1) > priorityRank) {
            insertIdx = i;
            break;
          }
        }
      }
      this._queueWaiters.splice(insertIdx, 0, entry);

      if (this._runningEntry || this._primaryPageInUse) {
        // Slot primary page is busy -> broadcast queue positions if waiting behind another queued entry
        if (this._runningEntry) {
          this._broadcastQueuePositions();
        }
      } else {
        this._pumpQueue();
      }
    });
  }

  _pumpQueue() {
    if (this._runningEntry || this._primaryPageInUse) return;
    while (this._queueWaiters.length > 0) {
      const next = this._queueWaiters.shift();
      if (!next || next.settled) continue;
      this._detachWaiterAbort(next);

      if (this.disposed) {
        next.settled = true;
        next.reject(createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位已停用或正在重启"));
        continue;
      }
      if (this.isLoginLocked()) {
        next.settled = true;
        next.reject(createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在进行远程登录验证，请稍后再试"));
        continue;
      }
      if (next.signal?.aborted) {
        next.settled = true;
        next.reject(createAbortError(next.signal.reason || "QUEUE_CANCELLED"));
        continue;
      }
      try {
        this._assertTaskLeaseAllowsEnqueue(next.opts);
      } catch (leaseErr) {
        next.settled = true;
        next.reject(leaseErr);
        continue;
      }

      this._runningEntry = next;
      if (next.waited) {
        this._emitQueuePositionForEntry(next, 0, { force: true });
      }
      // Notify remaining waiters of their updated aheadCount
      this._broadcastQueuePositions();

      this._executeQueueEntry(next)
        .then(
          (val) => {
            if (!next.settled) {
              next.settled = true;
              next.resolve(val);
            }
          },
          (err) => {
            if (!next.settled) {
              next.settled = true;
              next.reject(err);
            }
          }
        )
        .finally(() => {
          if (this._runningEntry === next) {
            this._runningEntry = null;
          }
          this._pumpQueue();
          if (
            !this._runningEntry &&
            !this._primaryPageInUse &&
            this._tabPoolWaiters.length > 0 &&
            this.page &&
            !this.disposed &&
            !this.isLoginLocked() &&
            !this._isSpecificPageClosed(this.page)
          ) {
            while (this._tabPoolWaiters.length > 0) {
              const waiter = this._tabPoolWaiters.shift();
              if (!waiter || waiter.settled) continue;
              waiter.settled = true;
              if (waiter.onAbort && waiter.signal) {
                try {
                  waiter.signal.removeEventListener("abort", waiter.onAbort);
                } catch {}
              }
              this._primaryPageInUse = true;
              this._checkedOutPages.add(this.page);
              waiter.resolve(this.page);
              break;
            }
          }
        });
      return;
    }
  }

  async _executeQueueEntry(entry) {
    const execOnce = async () => {
      const timeoutMs = entry.timeoutMs;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return await entry.taskFn();
      }
      let timer = null;
      let timedOut = false;
      const fnPromise = Promise.resolve().then(() => entry.taskFn());
      try {
        return await Promise.race([
          fnPromise,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(createSlotError(504, "UPSTREAM_TIMEOUT", `槽位操作超时 (${Math.round(timeoutMs / 1000)}s)`));
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (timedOut) {
          if (entry.requestId) {
            try {
              const regCtrl = this._abortControllers.get(entry.requestId);
              if (regCtrl && typeof regCtrl.abort === "function" && !regCtrl.signal?.aborted) {
                regCtrl.abort("SLOT_OP_TIMEOUT");
              }
            } catch {}
          }
          let graceTimer = null;
          const settledInGrace = await Promise.race([
            fnPromise.then(
              () => true,
              () => true
            ),
            new Promise((r) => {
              graceTimer = setTimeout(() => r(false), 2000);
              graceTimer.unref?.();
            }),
          ]);
          if (graceTimer) clearTimeout(graceTimer);
          if (!settledInGrace && !this.disposed && !this.isLoginLocked()) {
            await this._closeBrowserOnly({ reclaimLock: false }).catch(() => {});
            let postCloseTimer = null;
            await Promise.race([
              fnPromise.catch(() => {}),
              new Promise((r) => {
                postCloseTimer = setTimeout(r, 3000);
                postCloseTimer.unref?.();
              }),
            ]);
            if (postCloseTimer) clearTimeout(postCloseTimer);
          }
        }
      }
    };

    try {
      return await execOnce();
    } catch (err) {
      if (
        entry.retryOnCrash &&
        !this.disposed &&
        !this.isLoginLocked() &&
        !entry.signal?.aborted &&
        isTargetClosedError(err)
      ) {
        await this._closeBrowserOnly({ reclaimLock: false }).catch(() => {});
        await this.ensureReady();
        return await execOnce();
      }
      if (
        err?.code === "SLOT_AUTH_EXPIRED" ||
        Number(err?.status) === 401 ||
        classifySlotError(err).code === "SLOT_AUTH_EXPIRED"
      ) {
        this.markAuthExpired(err?.message);
      }
      throw err;
    }
  }

  abortAllActiveRequests(reason = "SLOT_SUSPENDED") {
    let abortedCount = 0;

    // 1. Cancel all queued waiters immediately
    const waiters = this._queueWaiters.splice(0, this._queueWaiters.length);
    for (const waiter of waiters) {
      if (!waiter || waiter.settled) continue;
      this._detachWaiterAbort(waiter);
      waiter.settled = true;
      abortedCount += 1;
      try {
        waiter.reject(createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在切换状态，请求已中止"));
      } catch {}
    }

    // 2. Abort all registered request AbortControllers
    const entries = Array.from(this._abortControllers.entries());
    this._abortControllers.clear();
    for (const [, ctrl] of entries) {
      abortedCount += 1;
      try {
        if (typeof ctrl?.abort === "function" && !ctrl.signal?.aborted) {
          ctrl.abort(reason);
        } else if (typeof ctrl === "function") {
          ctrl(reason);
        }
      } catch {}
    }

    return abortedCount;
  }

  // ================= CHROMIUM LIFECYCLE (/dev/shm + 10808 REMOTE DNS) =================

  _isPageClosed() {
    if (!this.page) return true;
    try {
      return typeof this.page.isClosed === "function" ? Boolean(this.page.isClosed()) : false;
    } catch {
      return true;
    }
  }

  async _findBrowserPid() {
    if (this._nativeChromeChild && Number.isInteger(this._nativeChromeChild.pid) && this._nativeChromeChild.pid > 0) {
      try {
        process.kill(this._nativeChromeChild.pid, 0);
        return this._nativeChromeChild.pid;
      } catch {}
    }
    if (this._usesSharedBrowser && this.context && typeof this.context.browser === "function") {
      try {
        const proc = this.context.browser()?.process?.();
        if (proc && Number.isInteger(proc.pid) && proc.pid > 0) return proc.pid;
      } catch {}
      return null;
    }
    if (!this.profileDir) return null;
    try {
      const lockTarget = fs.readlinkSync(path.join(this.profileDir, "SingletonLock"));
      const m = lockTarget.match(/-(\d+)$/);
      if (m) {
        const pid = Number(m[1]);
        process.kill(pid, 0);
        return pid;
      }
    } catch {}
    if (process.platform === "win32") return null;
    return await new Promise((resolve) => {
      execFile("pgrep", ["-f", "--", `--user-data-dir=${this.profileDir}`], { timeout: 1500 }, (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const first = Number(stdout.trim().split(/\s+/)[0]);
        resolve(Number.isFinite(first) && first > 0 ? first : null);
      });
    });
  }

  async _launch() {
    if (this.disposed) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位已停用或已销毁");
    }
    if (this.isLoginLocked()) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在进行远程登录验证，请稍后再试");
    }

    const proxyUrl = this.getProxyUrl();
    await this.pool.withLifecycleLock(this.slotId, async () => {
      if (this.disposed) {
        throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位已停用或已销毁");
      }
      if (this.isLoginLocked()) {
        throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在进行远程登录验证，请稍后再试");
      }

      await this._closeBrowserOnly({ reclaimLock: true });
      if (this.profileDir) {
        fs.mkdirSync(this.profileDir, { recursive: true });
      }

      const ramCacheDir = resolveCacheDirForSlot(this.pool.cacheBaseDir, this.slotId);
      if (ramCacheDir) {
        fs.mkdirSync(ramCacheDir, { recursive: true });
      }

      const { proxy, resolverRule, direct } = toChromiumProxyConfig(proxyUrl);
      const useShared = Boolean(this.pool.sharedBrowserMode && !this.pool._hasCustomLauncher);
      const canUseNativeX11 = Boolean(
        this.pool.nativeChromeX11 &&
          !useShared &&
          !this.pool._hasCustomLauncher &&
          this.profileDir &&
          !proxy?.username &&
          !proxy?.password &&
          this.pool.nativeChromeDisplay &&
          this.pool.nativeChromeExecutable &&
          fs.existsSync(this.pool.nativeChromeExecutable)
      );
      this._usesSharedBrowser = useShared;
      this._usesNativeChromeX11 = false;

      let ctx;
      let launchedNativeChild = null;
      let launchedNativeBrowser = null;
      let launchedNativePort = 0;

      if (useShared) {
        try {
          const sharedBrowser = await this.pool.getOrLaunchSharedBrowser(!direct);
          const statePath = resolveSlotStorageStatePath(this.profileDir);
          const hasState = isValidStorageStateFile(statePath);
          ctx = await sharedBrowser.newContext({
            viewport: { width: 1440, height: 900 },
            locale: "zh-CN",
            timezoneId: "Asia/Shanghai",
            reducedMotion: "reduce",
            acceptDownloads: true,
            ...(proxy ? { proxy } : {}),
            ...(hasState ? { storageState: statePath } : {}),
          });
        } catch (err) {
          throw createSlotError(502, "PROXY_10808_ERROR", sanitizeBrowserError(err, "共享浏览器上下文启动失败"), err);
        }
      } else if (canUseNativeX11) {
        try {
          // Mark profile clean exit so Chrome never opens the "Restore pages?" focus-stealing bubble
          try {
            const prefPath = path.join(this.profileDir, "Default", "Preferences");
            if (fs.existsSync(prefPath)) {
              const pref = JSON.parse(fs.readFileSync(prefPath, "utf8"));
              if (pref && typeof pref === "object") {
                pref.profile = pref.profile && typeof pref.profile === "object" ? pref.profile : {};
                pref.profile.exit_type = "Normal";
                pref.profile.exited_cleanly = true;
                fs.writeFileSync(prefPath, JSON.stringify(pref));
              }
            }
          } catch {}

          // Allocate free loopback CDP port on 127.0.0.1
          launchedNativePort = await new Promise((resolve, reject) => {
            const srv = net.createServer();
            srv.unref();
            srv.on("error", reject);
            srv.listen(0, "127.0.0.1", () => {
              const addr = srv.address();
              const p = typeof addr === "object" && addr ? addr.port : 0;
              srv.close(() => resolve(p));
            });
          });

          const nativeProxyArg = !direct && proxy?.server ? proxy.server : "";
          const needNoSandbox =
            process.env.CHROME_NO_SANDBOX === "1" ||
            process.env.CHROME_NO_ZYGOTE === "1" ||
            (process.env.CHROME_NO_SANDBOX !== "0" && fs.existsSync("/.dockerenv"));
          const needNoZygote = needNoSandbox && shouldDisableChromeZygote();

          const chromeArgs = [
            `--user-data-dir=${this.profileDir}`,
            ...(needNoSandbox ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"] : []),
            ...(needNoZygote ? ["--no-zygote"] : []),
            ...(nativeProxyArg ? [`--proxy-server=${nativeProxyArg}`] : []),
            ...(nativeProxyArg && resolverRule ? [resolverRule] : []),
            "--no-first-run",
            "--no-default-browser-check",
            "--remote-debugging-address=127.0.0.1",
            `--remote-debugging-port=${launchedNativePort}`,
            "--window-size=1280,800",
            "--window-position=0,0",
            ...(ramCacheDir ? [`--disk-cache-dir=${ramCacheDir}`] : []),
            "--disk-cache-size=67108864",
            GEMINI_APP_URL,
          ];

          const nativeEnv =
            process.platform === "linux"
              ? { ...process.env, DISPLAY: this.pool.nativeChromeDisplay }
              : { ...process.env };
          launchedNativeChild = spawn(this.pool.nativeChromeExecutable, chromeArgs, {
            env: nativeEnv,
            stdio: "ignore",
          });

          // Wait for loopback CDP endpoint to become reachable
          const deadline = Date.now() + 18_000;
          let cdpReady = false;
          while (Date.now() < deadline) {
            if (launchedNativeChild.exitCode !== null) {
              throw new Error(`Native Chrome exited prematurely (code=${launchedNativeChild.exitCode})`);
            }
            try {
              const r = await fetch(`http://127.0.0.1:${launchedNativePort}/json/version`);
              if (r.ok) {
                cdpReady = true;
                break;
              }
            } catch {}
            await new Promise((r) => setTimeout(r, 250));
          }
          if (!cdpReady) {
            throw new Error("等待桌面 Chrome CDP 调试端口就绪超时");
          }

          launchedNativeBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${launchedNativePort}`);
          const dlTmp = path.join(this.pool.cacheBaseDir || os.tmpdir(), "gemini-dl-tmp");
          try {
            fs.mkdirSync(dlTmp, { recursive: true });
            const cdpSession = await launchedNativeBrowser.newBrowserCDPSession();
            await cdpSession
              .send("Browser.setDownloadBehavior", {
                behavior: "allowAndName",
                downloadPath: dlTmp,
                eventsEnabled: true,
              })
              .catch(() => {});
            await cdpSession.detach().catch(() => {});
          } catch {}

          const contexts = launchedNativeBrowser.contexts();
          ctx = contexts.length > 0 ? contexts[0] : await launchedNativeBrowser.newContext({ acceptDownloads: true });
          this._usesNativeChromeX11 = true;
          this._nativeChromeChild = launchedNativeChild;
          this._nativeCdpBrowser = launchedNativeBrowser;
          this._nativeCdpPort = launchedNativePort;
          launchedNativeChild.once("exit", () => {
            if (this._nativeChromeChild === launchedNativeChild) {
              this._nativeChromeChild = null;
              this._nativeCdpBrowser = null;
              this._usesNativeChromeX11 = false;
              this.context = null;
              this.page = null;
              this.lastHealth.online = false;
              this.lastHealth.browserPid = null;
            }
          });
        } catch (err) {
          if (launchedNativeBrowser) {
            try {
              await launchedNativeBrowser.close();
            } catch {}
          }
          if (launchedNativeChild && launchedNativeChild.exitCode === null) {
            try {
              launchedNativeChild.kill("SIGTERM");
            } catch {}
          }
          if (this.profileDir) {
            await this.pool.reclaimProfileLockFn(this.profileDir).catch(() => {});
          }
          throw createSlotError(502, "PROXY_10808_ERROR", sanitizeBrowserError(err, "桌面 Chrome 槽位启动失败"), err);
        }
      } else {
        const launchOptions = {
          headless: true,
          channel: "chromium",
          ...(proxy ? { proxy } : {}),
          viewport: { width: 1440, height: 900 },
          userAgent:
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
          locale: "zh-CN",
          timezoneId: "Asia/Shanghai",
          ignoreDefaultArgs: ["--enable-automation"],
          acceptDownloads: true,
          args: [
            ...(resolverRule ? [resolverRule] : []),
            "--disable-blink-features=AutomationControlled",
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            ...(shouldDisableChromeZygote() ? ["--no-zygote"] : []),
            ...(ramCacheDir ? [`--disk-cache-dir=${ramCacheDir}`] : []),
            "--disk-cache-size=67108864",
            "--media-cache-size=1",
          ],
        };

        try {
          ctx = await this.pool.launchContextFn(this.profileDir, launchOptions, this);
        } catch (err) {
          if (this.profileDir) {
            await this.pool.reclaimProfileLockFn(this.profileDir).catch(() => {});
          }
          throw createSlotError(502, "PROXY_10808_ERROR", sanitizeBrowserError(err, "后台槽位浏览器启动失败"), err);
        }
      }
      this._launchedProxyUrl = proxyUrl;

      if (this.disposed || this.isLoginLocked()) {
        if (this._usesNativeChromeX11) {
          await this._closeBrowserOnly({ reclaimLock: true }).catch(() => {});
        } else {
          try {
            await ctx.close?.();
          } catch {}
          if (this.profileDir) {
            await this.pool.reclaimProfileLockFn(this.profileDir).catch(() => {});
          }
        }
        throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位已停用或切换至远程登录");
      }

      this.context = ctx;
      // Keep native desktop Chrome completely pristine (ZERO JS prototype tampering on navigator/fetch/XHR/Blob)
      if (!this._usesNativeChromeX11 && typeof this.context.addInitScript === "function") {
        await this.context
          .addInitScript(() => {
            Object.defineProperty(navigator, "webdriver", { get: () => undefined });
            // 2C2G CPU Optimization: neutralize Gemini's 60fps decorative ambient CSS/blur animations in headless mode
            // without touching DOM visibility, transitions needed by menus, or user-visible output.
            try {
              const injectPerfStyle = () => {
                if (document.getElementById("__gem-headless-perf-css")) return;
                if (!/gemini\.google\.com$/i.test(String(location.hostname || ""))) return;
                const st = document.createElement("style");
                st.id = "__gem-headless-perf-css";
                st.textContent =
                  "*, *::before, *::after { animation-iteration-count: 1 !important; scroll-behavior: auto !important; } " +
                  "bard-sidenav .ambient-glow, .ambient-background, .background-gradient, .luminous-ambient-bg, lottie-player, dotlottie-player { animation: none !important; filter: none !important; backdrop-filter: none !important; }";
                (document.head || document.documentElement)?.appendChild(st);
              };
              if (document.readyState === "loading") {
                document.addEventListener("DOMContentLoaded", injectPerfStyle, { once: true });
              } else {
                injectPerfStyle();
              }
            } catch {}
            if (!window.__gemBlobUrlMap) {
              window.__gemBlobUrlMap = new Map();
            }
            const blobMap = window.__gemBlobUrlMap;
            const upstreamByPart = new WeakMap();
            const recordBlobMapping = (blobUrl, upstreamUrl) => {
              if (typeof blobUrl !== "string" || typeof upstreamUrl !== "string") return;
              if (!blobUrl.startsWith("blob:") || !upstreamUrl.startsWith("https://")) return;
              if (blobMap.has(blobUrl)) blobMap.delete(blobUrl);
              blobMap.set(blobUrl, upstreamUrl);
              while (blobMap.size > 512) {
                const oldest = blobMap.keys().next().value;
                if (oldest === undefined) break;
                blobMap.delete(oldest);
              }
            };

            if (typeof window.fetch === "function" && !window.__gemFetchWrapped) {
              window.__gemFetchWrapped = true;
              const origFetch = window.fetch;
              window.fetch = async function (...args) {
                let reqUrl = "";
                try {
                  reqUrl = typeof args[0] === "string" ? args[0] : String(args[0]?.url || "");
                } catch {}
                const res = await origFetch.apply(this, args);
                try {
                  const finalUrl = String(res?.url || reqUrl || "").trim();
                  if (finalUrl.startsWith("https://") && res && typeof res === "object") {
                    if (typeof res.blob === "function") {
                      const origBlob = res.blob.bind(res);
                      res.blob = async () => {
                        const b = await origBlob();
                        if (b && typeof b === "object") upstreamByPart.set(b, finalUrl);
                        return b;
                      };
                    }
                    if (typeof res.arrayBuffer === "function") {
                      const origAb = res.arrayBuffer.bind(res);
                      res.arrayBuffer = async () => {
                        const ab = await origAb();
                        if (ab && typeof ab === "object") upstreamByPart.set(ab, finalUrl);
                        return ab;
                      };
                    }
                  }
                } catch {}
                return res;
              };
            }

            if (typeof window.XMLHttpRequest === "function" && !window.__gemXhrWrapped) {
              window.__gemXhrWrapped = true;
              const origOpen = window.XMLHttpRequest.prototype.open;
              const origSend = window.XMLHttpRequest.prototype.send;
              window.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
                try {
                  this.__gemReqUrl = String(url || "");
                } catch {}
                return origOpen.call(this, method, url, ...rest);
              };
              window.XMLHttpRequest.prototype.send = function (...args) {
                try {
                  this.addEventListener("load", function () {
                    try {
                      const finalUrl = String(this.responseURL || this.__gemReqUrl || "").trim();
                      if (finalUrl.startsWith("https://") && this.response && typeof this.response === "object") {
                        upstreamByPart.set(this.response, finalUrl);
                      }
                    } catch {}
                  });
                } catch {}
                return origSend.apply(this, args);
              };
            }

            if (typeof window.Blob === "function" && !window.__gemBlobCtorWrapped) {
              window.__gemBlobCtorWrapped = true;
              const OrigBlob = window.Blob;
              window.Blob = new Proxy(OrigBlob, {
                construct(target, argArray, newTarget) {
                  const instance = Reflect.construct(target, argArray, newTarget);
                  try {
                    const parts = argArray?.[0];
                    if (Array.isArray(parts)) {
                      for (const part of parts) {
                        const key =
                          part && typeof part === "object"
                            ? part.buffer instanceof ArrayBuffer
                              ? part.buffer
                              : part
                            : null;
                        const mapped = key ? upstreamByPart.get(key) : null;
                        if (mapped) {
                          upstreamByPart.set(instance, mapped);
                          break;
                        }
                      }
                    }
                  } catch {}
                  return instance;
                },
              });
            }

            if (typeof URL === "function" && typeof URL.createObjectURL === "function" && !window.__gemCreateObjWrapped) {
              window.__gemCreateObjWrapped = true;
              const origCreateObjectURL = URL.createObjectURL.bind(URL);
              URL.createObjectURL = function (obj) {
                const blobUrl = origCreateObjectURL(obj);
                try {
                  const mapped = obj && typeof obj === "object" ? upstreamByPart.get(obj) : null;
                  if (mapped) {
                    recordBlobMapping(blobUrl, mapped);
                  }
                } catch {}
                return blobUrl;
              };
            }
          })
          .catch(() => {});
      }

      if (typeof this.context.on === "function") {
        this.context.on("response", (resp) => {
          try {
            if (!resp || typeof resp.status !== "function") return;
            const st = resp.status();
            if (st !== 200 && st !== 206 && st !== 304) return;
            const finalUrl = String(resp.url?.() || "").trim();
            if (!finalUrl) return;

            let headers = {};
            try {
              headers = typeof resp.headers === "function" ? resp.headers() || {} : {};
            } catch {}
            const ct = String(headers["content-type"] || headers["Content-Type"] || "")
              .split(";")[0]
              .trim()
              .toLowerCase();
            const cl = Number.parseInt(String(headers["content-length"] || headers["Content-Length"] || "0"), 10) || 0;
            let respPage = null;
            try {
              respPage = typeof resp.frame === "function" ? resp.frame()?.page?.() || null : null;
            } catch {}

            // Bind browser-rendered blob:https://gemini.google.com/... generated images back to their Google HTTPS origin URL
            if (finalUrl.startsWith("blob:https://gemini.google.com/")) {
              if (
                st === 200 &&
                ct.startsWith("image/") &&
                Array.isArray(this._recentGoogleImages) &&
                this._recentGoogleImages.length > 0
              ) {
                const now = this.pool?.nowFn?.() ?? Date.now();
                const fresh = this._recentGoogleImages.filter((item) => now - item.recordedAt <= 120_000);
                this._recentGoogleImages = fresh;
                let matched = null;
                if (cl > 0) {
                  matched =
                    fresh.find(
                      (item) =>
                        item.usedCount === 0 &&
                        item.page &&
                        respPage &&
                        item.page === respPage &&
                        item.ct === ct &&
                        item.cl === cl
                    ) ||
                    fresh.find((item) => item.usedCount === 0 && item.ct === ct && item.cl === cl) ||
                    fresh.find((item) => item.ct === ct && item.cl === cl) ||
                    null;
                }
                if (!matched) {
                  for (let idx = fresh.length - 1; idx >= 0; idx -= 1) {
                    const item = fresh[idx];
                    if (now - item.recordedAt > 15_000) continue;
                    if (item.usedCount > 0 || !item.isGenPath) continue;
                    if (respPage && item.page && item.page !== respPage) continue;
                    matched = item;
                    break;
                  }
                }
                if (matched && matched.url) {
                  matched.usedCount += 1;
                  this.recordBlobMediaUrl(finalUrl, matched.url, ct || matched.ct);
                }
              }
              return;
            }

            if (!isAllowedGoogleUrl(finalUrl)) return;

            if (st === 200 && ct.startsWith("image/")) {
              const isAvatarOrIcon =
                /\/(?:a|ogw)\//i.test(finalUrl) ||
                /favicon|sprite|avatar|profile/i.test(finalUrl) ||
                /=s(?:16|24|32|36|40|48|64|72|96)(?:-|$)/i.test(finalUrl);
              const isGenPath = /\/(?:rd-gg|rd-gg-dl|gg|gg-dl)\//i.test(finalUrl);
              if (!isAvatarOrIcon && (isGenPath || cl >= 8192)) {
                if (!Array.isArray(this._recentGoogleImages)) {
                  this._recentGoogleImages = [];
                }
                this._recentGoogleImages.push({
                  url: finalUrl,
                  ct,
                  cl,
                  isGenPath,
                  page: respPage,
                  usedCount: 0,
                  recordedAt: this.pool?.nowFn?.() ?? Date.now(),
                });
                if (this._recentGoogleImages.length > 128) {
                  this._recentGoogleImages.splice(0, this._recentGoogleImages.length - 128);
                }
              }
            }

            let req = typeof resp.request === "function" ? resp.request() : null;
            let hops = 0;
            while (req && hops < 8) {
              const u = String(req.url?.() || "").trim();
              if (u && u !== finalUrl && isAllowedGoogleUrl(u)) {
                this.recordMediaRedirectUrl(u, finalUrl);
              }
              req = typeof req.redirectedFrom === "function" ? req.redirectedFrom() : null;
              hops += 1;
            }
          } catch {}
        });
        this.context.on("close", () => {
          if (this.context === ctx) {
            this.context = null;
            this.page = null;
            this.lastHealth.online = false;
            this.lastHealth.browserPid = null;
          }
        });
      }

      const pages = typeof this.context.pages === "function" ? this.context.pages() : [];
      this.page = pages.length > 0 ? pages[0] : await this.context.newPage();
      if (typeof this.page.setDefaultTimeout === "function") {
        this.page.setDefaultTimeout(30_000);
      }
      if (typeof this.page.on === "function") {
        this.page.on("crash", () => {
          this._closeBrowserOnly({ reclaimLock: false }).catch(() => {});
        });
      }
    });

    if (this.disposed || !this.page || this._isPageClosed()) {
      return;
    }

    let gotoOk = true;
    try {
      const curUrl = typeof this.page.url === "function" ? String(this.page.url() || "") : "";
      if (!this._usesNativeChromeX11 || !isGeminiAppUrl(curUrl)) {
        await this.page.goto(GEMINI_APP_URL, { waitUntil: "domcontentloaded", timeout: 35_000 });
      }
      if (typeof this.page.waitForSelector === "function") {
        await this.page
          .waitForSelector('.ql-editor, [contenteditable="true"][role="textbox"], a[href*="accounts.google.com"]', {
            timeout: 15_000,
          })
          .catch(() => {});
      }
    } catch {
      if (this.disposed || this.isLoginLocked()) return;
      gotoOk = false;
    }

    if (this.disposed || this.isLoginLocked()) return;
    await this._refreshCookieSnapshotFromContext().catch(() => {});
    this.lastHealth.online = Boolean(this.context && this.page && !this._isPageClosed());
    this.lastHealth.proxyUrl = maskProxyUrl(proxyUrl);
    this.lastHealth.browserPid = await this._findBrowserPid();
    if (!gotoOk) {
      this.lastHealth.error = "初始页面加载超时，将在下次请求自动恢复";
    }
  }

  async _closeBrowserOnly({ reclaimLock = false, saveState = true } = {}) {
    const ctxRef = this.context;
    const wasShared = this._usesSharedBrowser;
    const wasNativeX11 = this._usesNativeChromeX11;
    const nativeBrowserRef = this._nativeCdpBrowser;
    const nativeChildRef = this._nativeChromeChild;
    if (ctxRef && wasShared && saveState) {
      if (hasValidGeminiAuthCookies(this._cookieSnapshot.cookies, this.pool.nowFn()).hasPsid) {
        await this.persistStorageState({ force: true }).catch(() => {});
      }
    }
    this.context = null;
    this.page = null;
    this._launchedProxyUrl = "";
    this._usesNativeChromeX11 = false;
    this._nativeCdpBrowser = null;
    this._nativeChromeChild = null;
    this._nativeCdpPort = 0;
    this._primaryPageInUse = false;
    this._checkedOutPages.clear();
    this._cidPageMap.clear();
    this._dedicatedTaskPages.clear();
    this._dedicatedTaskPageSet.clear();
    this._taskBrowserPinnedPages.clear();
    this._activeWatchCids.clear();
    this._deferredCloseTabs.clear();
    this._recentGoogleImages = [];
    this._blobMediaMap?.clear?.();
    const idleExtras = this._extraIdlePages.splice(0, this._extraIdlePages.length);
    for (const extraPage of idleExtras) {
      try {
        void extraPage?.close?.().catch?.(() => {});
      } catch {}
    }
    const tabWaiters = this._tabPoolWaiters.splice(0, this._tabPoolWaiters.length);
    for (const w of tabWaiters) {
      if (!w || w.settled) continue;
      w.settled = true;
      try {
        w.reject(createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在切换状态，请求已中止"));
      } catch {}
    }
    if (wasNativeX11) {
      if (nativeBrowserRef) {
        try {
          await nativeBrowserRef.close?.();
        } catch {}
      }
      if (nativeChildRef && nativeChildRef.exitCode === null) {
        try {
          nativeChildRef.kill("SIGTERM");
        } catch {}
        await Promise.race([
          new Promise((resolve) => nativeChildRef.once("exit", resolve)),
          new Promise((resolve) => setTimeout(resolve, 1800)),
        ]);
        if (nativeChildRef.exitCode === null) {
          try {
            nativeChildRef.kill("SIGKILL");
          } catch {}
        }
      }
    } else if (ctxRef) {
      try {
        await ctxRef.close?.();
      } catch {}
    }
    this.clearCookieSnapshot();
    this.lastHealth.online = false;
    this.lastHealth.browserPid = null;
    if (reclaimLock && this.profileDir && !wasShared) {
      await this.pool.reclaimProfileLockFn(this.profileDir).catch(() => {});
    }
    removeSlotCacheDir(this.pool.cacheBaseDir, this.slotId);
  }

  async close({ dispose = true, reclaimLock = true } = {}) {
    if (dispose) this.disposed = true;
    this.abortAllActiveRequests("SLOT_CLOSED");
    try {
      await this.pool.taskBrowser.forceReleaseTaskForSlot(this, "slot_closed");
    } catch {}
    try {
      await this.pool.taskBrowser.disposeTaskBrowser(this);
    } catch {}
    try {
      this.releaseTaskLease("", "", true);
    } catch {}
    this.invalidateConvCache(null);
    this._tempSessions.clear();
    await this._closeBrowserOnly({ reclaimLock });
  }

  // ================= STATUS & MODELS =================

  async checkHealth({ force = false, signal = null } = {}) {
    if (this.isLoginLocked()) {
      return {
        ...this.lastHealth,
        online: false,
        loginLocked: true,
        queueDepth: this.queueDepth,
        busy: this.busy,
        taskTakeoverActive: Boolean(this.getTaskLease()),
        lastCheckedAt: new Date().toISOString(),
        error: "当前账号槽位正在进行远程登录验证，请稍后再试",
      };
    }

    // Never block status checks behind a busy stream, queued interactive request, or active task takeover
    if (!force && (this.busy || this.queueDepth > 0 || this.getTaskLease())) {
      return {
        ...this.lastHealth,
        loginLocked: false,
        queueDepth: this.queueDepth,
        busy: this.busy,
        taskTakeoverActive: Boolean(this.getTaskLease()),
      };
    }

    const now = this.pool.nowFn();
    if (!force && this.lastHealthAt && this.lastHealth.online) {
      const age = now - this.lastHealthAt;
      if (age >= this.pool.healthTtlMs && !this._inFlight.health) {
        // Stale-while-revalidate: serve warm cached status immediately (<2ms) and refresh in background
        const bg = this.enqueue(async () => this._inspectHealthUnlocked(), {
          priority: "low",
          timeoutMs: 45_000,
          mutatesPage: false,
          requiresPageNavigation: false,
          allowDuringTakeover: true,
        })
          .catch(() => {})
          .finally(() => {
            if (this._inFlight.health === bg) this._inFlight.health = null;
          });
        this._inFlight.health = bg;
      }
      return {
        ...this.lastHealth,
        loginLocked: false,
        queueDepth: this.queueDepth,
        busy: this.busy,
        taskTakeoverActive: Boolean(this.getTaskLease()),
      };
    }

    if (this._inFlight.health) {
      return this._inFlight.health;
    }

    const p = this.enqueue(async () => this._inspectHealthUnlocked(), {
      priority: force ? "normal" : "low",
      signal,
      timeoutMs: 45_000,
      mutatesPage: false,
      requiresPageNavigation: false,
      allowDuringTakeover: true,
    }).finally(() => {
      if (this._inFlight.health === p) this._inFlight.health = null;
    });
    this._inFlight.health = p;
    return p;
  }

  async _inspectHealthUnlocked() {
    const proxyUrl = this.getProxyUrl();
    const proxyTest = await this.pool
      .testProxyUpstreamFn(proxyUrl, "https://www.google.com/generate_204")
      .catch((err) => ({ ok: false, latencyMs: null, error: redactSensitiveErrorText(err?.message || "代理检测失败") }));

    try {
      await this.ensureReady();
    } catch (err) {
      const mapped = classifySlotError(err);
      this.lastHealth = {
        ...this.lastHealth,
        online: false,
        captchaBlocked: false,
        proxyUrl: maskProxyUrl(proxyUrl),
        proxyLatencyMs: proxyTest?.latencyMs ?? null,
        proxyOk: Boolean(proxyTest?.ok),
        error: mapped.adminMessage,
        lastCheckedAt: new Date().toISOString(),
      };
      this.lastHealthAt = this.pool.nowFn();
      return this.lastHealth;
    }

    const curUrl = String(this.page?.url?.() || "");
    if (!isGeminiAppUrl(curUrl) && !curUrl.includes("/sorry/") && !this.getTaskLease()) {
      await this.page.goto(GEMINI_APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      if (typeof this.page.waitForSelector === "function") {
        await this.page
          .waitForSelector('.ql-editor, rich-textarea, a[href*="accounts.google.com"], a[aria-label*="Google"]', {
            timeout: 1500,
          })
          .catch(() => {});
      }
    }

    const cookies = await this._refreshCookieSnapshotFromContext();

    const domInfo = await this.page
      .evaluate(() => {
        const isVis = (el) => {
          if (!el) return false;
          if (el.hidden || el.getAttribute?.("hidden") !== null || el.getAttribute?.("aria-hidden") === "true") {
            return false;
          }
          try {
            if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
              const style = window.getComputedStyle(el);
              if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) {
                return false;
              }
            }
          } catch {}
          if (typeof el.getBoundingClientRect === "function") {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }
          return el.offsetParent !== null;
        };
        const SIGN_IN_TEXT_RE =
          /^(Sign in|Sign in to Gemini|Sign in to Google|Log in|Use another account|登录|立即登录|登入|使用 Google 账号登录|登录 Gemini)$/i;
        const extractCleanBtnText = (el) => {
          if (!el) return "";
          let raw = "";
          if (typeof el.cloneNode === "function") {
            try {
              const clone = el.cloneNode(true);
              clone.querySelectorAll?.("mat-icon, svg, i, .material-icons, .google-material-symbols").forEach((n) => n.remove());
              raw = clone.textContent || "";
            } catch {
              raw = el.textContent || "";
            }
          } else {
            raw = el.textContent || "";
          }
          const normalized = String(raw).replace(/\s+/g, " ").trim();
          if (SIGN_IN_TEXT_RE.test(normalized)) return normalized;
          if (typeof el.querySelectorAll === "function") {
            for (const child of el.querySelectorAll("span, a")) {
              const ct = String(child.textContent || "").replace(/\s+/g, " ").trim();
              if (SIGN_IN_TEXT_RE.test(ct)) return ct;
            }
          }
          return normalized;
        };
        const isSignedInAccountEl = (el) => {
          const aria = String(el?.getAttribute?.("aria-label") || "").replace(/\s+/g, " ").trim();
          return Boolean(
            aria &&
              /(Google Account|Google 账号|Google 账户)/i.test(aria) &&
              !/\b(not signed in|signed out|sign in)\b|未登录|已退出|立即登录|请登录/i.test(aria)
          );
        };
        const isSignInHref = (rawHref) => {
          const href = String(rawHref || "").trim();
          if (!href) return false;
          if (/SignOutOptions|ManageAccount|Logout/i.test(href)) return false;
          if (/accounts\.google\.com\/(?:ServiceLogin|v3\/signin|signin|AccountChooser|InteractiveLogin|AddSession)/i.test(href)) {
            return true;
          }
          if (/(?:^|\/)(?:ServiceLogin|AccountChooser)(?:\b|\?|#|$)/i.test(href)) {
            return true;
          }
          try {
            const u = new URL(href, location.href);
            if (u.hostname.toLowerCase() === "accounts.google.com" && (u.pathname === "/" || u.pathname === "")) {
              return true;
            }
          } catch {}
          return false;
        };
        const isSignInEl = (el) => {
          if (!isVis(el)) return false;
          if (isSignedInAccountEl(el)) return false;
          const aria = String(el.getAttribute?.("aria-label") || "").replace(/\s+/g, " ").trim();
          if (SIGN_IN_TEXT_RE.test(aria) || /\bsign\s*in\b|立即登录|使用\s*Google\s*账号登录/i.test(aria)) {
            return true;
          }
          const href = String(el.getAttribute?.("href") || el.getAttribute?.("data-href") || "");
          if (isSignInHref(href)) {
            return true;
          }
          const clean = extractCleanBtnText(el);
          if (SIGN_IN_TEXT_RE.test(clean)) return true;
          return /\b(Sign in|Sign in to Gemini|Sign in to Google|Log in)\b|(?:立即登录|使用 Google 账号登录|登录 Gemini)/i.test(
            clean
          );
        };
        const url = location.href;
        const title = typeof document.title === "string" ? document.title : "";
        const bodyText = document.body?.innerText || "";
        const isSorry = url.includes("/sorry/") || /unusual traffic|异常流量/i.test(bodyText);
        const signInBtn = Array.from(document.querySelectorAll("a, button")).find(isSignInEl);
        const signInLink = Array.from(
          document.querySelectorAll('a[href*="accounts.google.com"], a[href*="ServiceLogin"], a[href*="AccountChooser"]')
        ).find((el) => isVis(el) && !isSignedInAccountEl(el) && isSignInHref(el.getAttribute?.("href")));
        const hasComposer = Boolean(
          Array.from(document.querySelectorAll('.ql-editor, [contenteditable="true"][role="textbox"], rich-textarea')).find(isVis)
        );
        const acctSelector =
          'a[aria-label*="Google Account"], button[aria-label*="Google Account"], a[aria-label*="Google 账号"], button[aria-label*="Google 账号"]';
        const acctBtn = Array.from(document.querySelectorAll(acctSelector)).find((el) => isVis(el)) || null;
        const acctLabel = acctBtn ? (acctBtn.getAttribute("aria-label") || "").trim() : "";
        const hasAccountButton = Boolean(acctBtn);
        const hasAuthGateText =
          /you.?ve been signed out|you have been signed out|sign in to continue|sign in to use gemini|已退出账号|已退出登录|登录已失效|请先登录|使用前请登录/i.test(
            bodyText
          );
        const nameEl = document.querySelector(".mavatar-user-name, bard-sidenav .user-name");
        const tierEl = document.querySelector(".mavatar-tier-label, bard-sidenav .tier-label");
        const avatarImg =
          document.querySelector(
            'img[src*="googleusercontent.com/a/"], img[src*="googleusercontent.com/ogw/"], img.mavatar-image[src*="googleusercontent.com"], a[aria-label*="Google Account"] img[src*="googleusercontent.com"], a[aria-label*="Google 账号"] img[src*="googleusercontent.com"], img.gb_Q[src*="googleusercontent.com"]'
          ) ||
          Array.from(document.querySelectorAll('bard-sidenav img[src*="googleusercontent.com"]')).find((im) => {
            const s = String(im.currentSrc || im.src || "");
            return s.includes("/a/") || s.includes("/ogw/") || (!s.includes("ring") && !s.includes("badge") && !s.includes("ultra"));
          });
        const avatarUrl = avatarImg ? String(avatarImg.currentSrc || avatarImg.src || "").trim() : "";
        const modelBtn = document.querySelector(
          '[data-test-id="bard-mode-menu-button"], button[aria-label*="model"], button[aria-label*="模型"]'
        );
        const currentModel = modelBtn ? (modelBtn.textContent || "").trim().replace(/\s+/g, " ") : "";
        return {
          url,
          title,
          isSorry,
          hasComposer,
          hasSignInButton: Boolean(signInBtn),
          hasSignInLink: Boolean(signInLink),
          hasAccountButton,
          googleAccount: acctLabel,
          hasAuthGateText,
          displayName: (nameEl?.textContent || "").trim(),
          tier: (tierEl?.textContent || "").trim(),
          avatarUrl,
          currentModel,
        };
      })
      .catch(() => ({}));

    const resolvedUrl = String(domInfo?.url || this.page?.url?.() || "");
    const authClass = classifyGeminiLoginState({
      url: resolvedUrl,
      title: domInfo?.title || "",
      cookies,
      domInfo,
      nowMs: this.pool.nowFn(),
    });
    const captchaBlocked = Boolean(
      domInfo.isSorry || String(resolvedUrl).includes("/sorry/") || authClass.state === "captcha_detected"
    );
    const signedIn = Boolean(authClass.isSignedIn && !captchaBlocked);
    if (signedIn) {
      this.consecutiveFailures = 0;
      if (domInfo.displayName) this.cachedGoogleProfile.displayName = domInfo.displayName;
      if (domInfo.tier) this.cachedGoogleProfile.tier = domInfo.tier;
      if (domInfo.avatarUrl && isAllowedGoogleUrl(domInfo.avatarUrl)) {
        this.cachedGoogleProfile.avatarUrl = domInfo.avatarUrl;
      }
    } else {
      this.cachedGoogleProfile = { displayName: "", tier: "", avatarUrl: "" };
      this.invalidateConvCache(null);
    }

    const nextError = captchaBlocked
      ? "代理出口触发了人机验证，请在管理后台完成远程浏览器验证"
      : !proxyTest?.ok
        ? redactSensitiveErrorText(proxyTest?.error || "本机 10808 中转通道连接异常")
        : !signedIn
          ? "当前绑定账号登录已失效，请联系管理员重新验证"
          : null;

    this.lastError = nextError || "";
    this.lastHealth = {
      online: true,
      captchaBlocked,
      browserPid: await this._findBrowserPid(),
      proxyUrl: maskProxyUrl(proxyUrl),
      proxyLatencyMs: proxyTest?.latencyMs ?? null,
      proxyOk: Boolean(proxyTest?.ok),
      googleSignedIn: signedIn,
      googleAccount: signedIn ? domInfo.googleAccount || authClass.googleAccount || "Google Account Active" : "",
      googleDisplayName: signedIn ? this.cachedGoogleProfile.displayName || "" : "",
      googleTier: signedIn ? this.cachedGoogleProfile.tier || "Ultra" : "",
      googleAvatarUpstreamUrl: signedIn ? this.cachedGoogleProfile.avatarUrl || "" : "",
      runningCids: signedIn ? Array.from(new Set(this.lastRunningCids)) : [],
      taskModeAvailable: signedIn && !captchaBlocked,
      currentModel: domInfo.currentModel || this.lastModels?.triggerText || "Neon",
      availableModels: this.lastModels?.models || DEFAULT_ULTRA_MODELS,
      thinkingLevels: this.lastModels?.thinkingLevels || DEFAULT_THINKING_LEVELS,
      loginLocked: this.isLoginLocked(),
      queueDepth: this.queueDepth,
      busy: this.busy,
      taskTakeoverActive: Boolean(this.getTaskLease()),
      lastCheckedAt: new Date(this.pool.nowFn()).toISOString(),
      error: nextError,
    };
    this.lastHealthAt = this.pool.nowFn();
    return this.lastHealth;
  }

  async getModels({ force = false, signal = null } = {}) {
    const now = this.pool.nowFn();
    const effectiveModelsTtl = Math.max(Number(this.pool.modelsTtlMs) || 600_000, 600_000);
    if (!force && this.lastModels && this.lastModelsAt && now - this.lastModelsAt < effectiveModelsTtl) {
      return this.lastModels;
    }
    if (!force && this.lastModels && (this._runningEntry || this._queueWaiters.length > 0)) {
      return this.lastModels;
    }
    if (this.isLoginLocked() || this.getTaskLease()) {
      return (
        this.lastModels || {
          syncedFromUpstream: false,
          triggerText: "Neon",
          models: DEFAULT_ULTRA_MODELS,
          thinkingLevels: DEFAULT_THINKING_LEVELS,
          activeModel: "neon",
          activeThinkingLevel: "balanced",
        }
      );
    }
    if (this._inFlight.models) {
      return this._inFlight.models;
    }

    const p = this.enqueue(
      async () => {
        await this.ensureReady();
        if (!this.page || this._isPageClosed()) {
          return {
            syncedFromUpstream: false,
            triggerText: "Carbon",
            models: DEFAULT_ULTRA_MODELS,
            thinkingLevels: DEFAULT_THINKING_LEVELS,
            activeModel: "carbon",
            activeThinkingLevel: "balanced",
          };
        }
        const scraped = await this.page
          .evaluate(async () => {
            const trigger =
              document.querySelector('[data-test-id="bard-mode-menu-button"]') ||
              Array.from(document.querySelectorAll("button")).find(
                (b) =>
                  /\b(Auto|Carbon|Neon|Hydrogen|Gemini)\b/i.test((b.textContent || "").trim()) &&
                  b.closest("input-area-v2, .input-area-container, main")
              );
            if (!trigger) return null;
            const triggerText = (trigger.textContent || "").trim().replace(/\s+/g, " ");
            trigger.click();
            await new Promise((r) => setTimeout(r, 350));

            const menuRoot = document.querySelector('[data-test-id="gem-mode-menu"]') || document;
            let modelEls = Array.from(menuRoot.querySelectorAll("gem-menu-item[data-mode-id]"));
            if (modelEls.length === 0) {
              modelEls = Array.from(menuRoot.querySelectorAll('[role="menuitemradio"]')).filter(
                (el) => !el.closest(".cdk-overlay-popover") && !/^(low|medium|high|fast|balanced|deep|低|中|高|快速|均衡|深度)\b/i.test((el.innerText || "").trim())
              );
            }
            const models = [];
            let activeModel = "";
            for (const el of modelEls) {
              const modeId = el.getAttribute("data-mode-id") || "";
              const lines = (el.innerText || "")
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean);
              if (!lines.length) continue;
              const title = lines[0];
              const subtitle = lines[1] || "";
              const radio = el.matches('[role="menuitemradio"]') ? el : el.querySelector('[role="menuitemradio"]');
              const checked =
                el.getAttribute("aria-checked") === "true" ||
                radio?.getAttribute("aria-checked") === "true" ||
                el.classList.contains("selected");
              const lowSub = `${subtitle} ${title}`.toLowerCase();
              let id = title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
              let triggerLabel = title;
              let taskAllowed = true;
              if (lowSub.includes("auto")) {
                id = "auto";
                triggerLabel = "Auto";
                taskAllowed = false;
              } else if (lowSub.includes("hydrogen")) {
                id = "hydrogen";
                triggerLabel = "Hydrogen";
              } else if (lowSub.includes("neon")) {
                id = "neon";
                triggerLabel = "Neon";
              } else if (lowSub.includes("carbon")) {
                id = "carbon";
                triggerLabel = "Carbon";
              }
              if (checked) activeModel = id;
              models.push({ id, modeId, triggerLabel, title, subtitle, taskAllowed });
            }
            return { triggerText, models, activeModel };
          })
          .catch(() => null);

        await this.page.keyboard?.press?.("Escape").catch(() => {});

        const result =
          scraped && Array.isArray(scraped.models) && scraped.models.length >= 2
            ? {
                syncedFromUpstream: true,
                triggerText: scraped.triggerText || "Carbon",
                models: scraped.models,
                thinkingLevels: DEFAULT_THINKING_LEVELS,
                activeModel: scraped.activeModel || scraped.models[scraped.models.length - 1].id,
                activeThinkingLevel: "balanced",
              }
            : {
                syncedFromUpstream: false,
                triggerText: "Carbon",
                models: DEFAULT_ULTRA_MODELS,
                thinkingLevels: DEFAULT_THINKING_LEVELS,
                activeModel: "carbon",
                activeThinkingLevel: "balanced",
              };

        if (result.syncedFromUpstream) {
          this.lastModels = result;
          this.lastModelsAt = this.pool.nowFn();
          this.lastHealth.availableModels = result.models;
          this.lastHealth.thinkingLevels = result.thinkingLevels;
        }
        return result;
      },
      { priority: "low", signal, timeoutMs: 30_000, mutatesPage: false, requiresPageNavigation: false }
    ).finally(() => {
      if (this._inFlight.models === p) this._inFlight.models = null;
    });
    this._inFlight.models = p;
    return p;
  }

  markAuthExpired(reason = "当前绑定账号登录已失效，请联系管理员重新验证") {
    const msg = redactSensitiveErrorText(reason) || "当前绑定账号登录已失效，请联系管理员重新验证";
    this.cachedGoogleProfile = { displayName: "", tier: "", avatarUrl: "" };
    this.invalidateConvCache(null);
    this.lastError = msg;
    this.lastHealthAt = 0;
    this.lastHealth = {
      ...this.lastHealth,
      online: false,
      googleSignedIn: false,
      googleAccount: "",
      googleDisplayName: "",
      googleTier: "",
      googleAvatarUpstreamUrl: "",
      runningCids: [],
      taskModeAvailable: false,
      lastCheckedAt: new Date(this.pool.nowFn()).toISOString(),
      error: msg,
    };
    return this.lastHealth;
  }

  getStatusSnapshot() {
    const lease = this.getTaskLease();
    const hasLivePage = Boolean(this.context && this.page && !this._isPageClosed());
    const verifiedSignedInReady = Boolean(
      this.lastHealth.googleSignedIn && !this.disposed && !this.isLoginLocked() && this.enabled
    );
    return {
      id: this.slotId,
      slotId: this.slotId,
      name: this.name,
      description: this.description,
      enabled: this.enabled,
      proxyOverride: this.proxyOverride ? maskProxyUrl(this.proxyOverride) : "",
      effectiveProxy: maskProxyUrl(this.getProxyUrl()),
      online: Boolean(this.lastHealth.online && (hasLivePage || verifiedSignedInReady)),
      ready: Boolean(hasLivePage && !this.isLoginLocked()),
      googleSignedIn: Boolean(this.lastHealth.googleSignedIn),
      signedIn: Boolean(this.lastHealth.googleSignedIn),
      googleAccount: this.lastHealth.googleAccount || "",
      googleDisplayName: this.lastHealth.googleDisplayName || "",
      googleTier: this.lastHealth.googleTier || "",
      loginLocked: this.isLoginLocked(),
      loginInProgress: this.isLoginLocked(),
      queueDepth: this.queueDepth,
      waitingCount: this.queueDepth,
      pendingCount: this.pendingCount,
      busy: this.busy,
      taskTakeoverActive: Boolean(lease),
      taskLeaseOwner: lease?.userId || null,
      taskLeaseCid: lease?.cid || "",
      browserPid: this.lastHealth.browserPid || null,
      proxyLatencyMs: this.lastHealth.proxyLatencyMs ?? null,
      lastCheckedAt: this.lastHealth.lastCheckedAt || null,
      lastError: this.lastHealth.error || null,
      health: { ...this.lastHealth },
    };
  }
}

export class SlotPoolManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.setMaxListeners(100);

    this.db = options.db || defaultDb;
    this.configStore = createConfigStoreFromDb(this.db, {
      getConfig: options.getConfig || (options.db ? undefined : defaultGetConfig),
      setConfig: options.setConfig || (options.db ? undefined : defaultSetConfig),
      getAllConfig: options.getAllConfig || (options.db ? undefined : defaultGetAllConfig),
    });

    this.cacheBaseDir = String(options.cacheBaseDir || resolveDefaultCacheBaseDir());
    this.maxQueueSize = clamp(options.maxQueueSize ?? DEFAULT_MAX_SLOT_QUEUE, 1, 200);
    this.cookieTtlMs = clamp(options.cookieTtlMs ?? DEFAULT_COOKIE_SNAPSHOT_TTL_MS, 1000, 10 * 60_000);
    this.healthTtlMs = clamp(options.healthTtlMs ?? DEFAULT_HEALTH_CACHE_TTL_MS, 500, 5 * 60_000);
    this.modelsTtlMs = clamp(options.modelsTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS, 1000, 30 * 60_000);
    this.nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();

    this._hasCustomLauncher = typeof options.launchContextFn === "function";
    this.sharedBrowserMode =
      options.sharedBrowser !== undefined
        ? Boolean(options.sharedBrowser)
        : process.env.SHARED_BROWSER === "1";
    this.idleHibernateMs = Math.max(
      0,
      Number(options.idleHibernateMs ?? process.env.SLOT_IDLE_HIBERNATE_MS ?? 0) || 0
    );
    this._sharedBrowsers = new Map();
    this._sharedBrowserLaunches = new Map();
    this._idleTimer = null;

    this.launchContextFn =
      this._hasCustomLauncher
        ? options.launchContextFn
        : (profileDir, launchOptions) => chromium.launchPersistentContext(profileDir, launchOptions);
    this.launchBrowserFn =
      typeof options.launchBrowserFn === "function"
        ? options.launchBrowserFn
        : (launchOptions) => chromium.launch(launchOptions);
    this.testProxyUpstreamFn =
      typeof options.testProxyUpstreamFn === "function" ? options.testProxyUpstreamFn : testProxyUpstream;
    this.reclaimProfileLockFn =
      typeof options.reclaimProfileLockFn === "function" ? options.reclaimProfileLockFn : reclaimProfileLock;

    const bindMethod = (obj, methodName, fallbackFn) =>
      obj && typeof obj[methodName] === "function" ? obj[methodName].bind(obj) : fallbackFn;

    this.taskBrowser = {
      attachTaskStream: bindMethod(options.taskBrowser, "attachTaskStream", attachTaskStream),
      takeoverTask: bindMethod(options.taskBrowser, "takeoverTask", takeoverTask),
      releaseTask: bindMethod(options.taskBrowser, "releaseTask", releaseTask),
      forwardTaskInput: bindMethod(options.taskBrowser, "forwardTaskInput", forwardTaskInput),
      getTaskBrowserState: bindMethod(options.taskBrowser, "getTaskBrowserState", getTaskBrowserState),
      forceReleaseTaskForSlot: bindMethod(options.taskBrowser, "forceReleaseTaskForSlot", forceReleaseTaskForSlot),
      disposeTaskBrowser: bindMethod(options.taskBrowser, "disposeTaskBrowser", disposeTaskBrowser),
    };

    // Integrated M03 / M04 / M05 module hooks (zero direct import of M06A)
    this.modules = Object.freeze({
      conversations: {
        invalidateConversationCache,
        listConversations,
        getConversation,
        pinConversation,
        renameConversation,
        deleteConversation,
        enterTempChat,
        disposeTempChat,
        refreshMediaTokens,
      },
      chatActions: {
        streamChatMessage,
        stopGeneration,
        editUserTurn,
        regenerateTurn,
        switchDraft,
        modifyResponse,
        submitFeedback,
        createShareLink,
        openCanvas,
        syncCanvasEdit,
        exportCanvas,
        approveDeepResearch,
      },
      workspaceFeatures: {
        getLibrary,
        getImagesStudio,
        generateStudioImage,
        listScheduledTasks,
        getScheduledTaskDetail,
        createScheduledTask,
        updateScheduledTask,
        runScheduledTaskNow,
        deleteScheduledTask,
        getDailyBrief,
        refreshDailyBrief,
        listGems,
        createGem,
        updateGem,
        deleteGem,
        listSavedInfo,
        upsertSavedInfo,
        createSavedInfo,
        updateSavedInfo,
        deleteSavedInfo,
        listExtensions,
        toggleExtension,
        listNotebooks,
        createNotebook,
        attachNotebookSource,
      },
      taskBrowser: this.taskBrowser,
    });

    this.runtimes = new Map();
    this.loginLocks = new Set();
    this.lifecycleChains = new Map();
    this._shuttingDown = false;
    const envMaxTabs = Number(process.env.SLOT_MAX_CONCURRENT_TABS);
    this.maxConcurrentTabs =
      Number.isInteger(Number(options.maxConcurrentTabs)) && Number(options.maxConcurrentTabs) >= 1
        ? Number(options.maxConcurrentTabs)
        : !this.sharedBrowserMode && !this._hasCustomLauncher
          ? Math.max(1, Number.isInteger(envMaxTabs) && envMaxTabs >= 1 ? envMaxTabs : 6)
          : 1;

    this.nativeChromeX11 =
      options.nativeChromeX11 !== undefined
        ? Boolean(options.nativeChromeX11)
        : process.env.CHROME_NATIVE_X11 === "1";
    this.nativeChromeDisplay = String(options.nativeChromeDisplay || process.env.DISPLAY || ":77").trim();
    this.nativeChromeExecutable = String(
      options.nativeChromeExecutable || resolveDefaultChromeExecutable()
    ).trim();
    this._x11FocusLock = createX11FocusLock();

    // Persistent SQLite + bounded RAM cache for strict per-user conversation ID isolation (IDs ONLY, zero chat text on disk)
    this.strictCidIsolation = options.strictCidIsolation !== false;
    this._cidOwners = new Map(); // cid -> { slotId, userId, isTemp, updatedAt }
    this._requestOwners = new Map(); // requestId -> { slotId, userId, cid, updatedAt }
    this._internalShares = new Map(); // cid -> { slotId, cid, ownerUserId, createdAt }
    this._scheduledOwners = new Map(); // `${slotId}:${taskId}` -> record (in-memory mirror/fallback)
    this._scheduledDispatchInFlight = new Set(); // `${slotId}:${taskId}`
    this._scheduledSyncRunning = new Set(); // slotId
    this._ensureOwnershipSchema();

    // Optional Ubuntu LAN local text-only conversation cache & continuous background sync (ZERO binary media/ZIP on disk!)
    const enableLocalTextCache =
      options.localTextCache !== undefined
        ? Boolean(options.localTextCache)
        : process.env.LOCAL_TEXT_CACHE === "1";
    this.localTextCache = createLocalTextCacheStore(this.db, {
      enabled: enableLocalTextCache,
      nowFn: this.nowFn,
    });
    this._localSyncIntervalMs = Math.max(
      15_000,
      Number(options.localSyncIntervalMs ?? process.env.LOCAL_TEXT_SYNC_INTERVAL_MS ?? 90_000) || 90_000
    );
    this._localSyncTimer = null;
    this._localSyncRunning = new Set();
    if (this.localTextCache.enabled && options.autoStartLocalSync !== false) {
      this._localSyncTimer = setInterval(() => {
        void this._runPeriodicLocalTextSync().catch(() => {});
      }, this._localSyncIntervalMs);
      this._localSyncTimer.unref?.();
    }

    // Exact-minute scheduled task auto-dispatcher: wakes every 15s, 0.1ms SQLite check,
    // triggers official Gemini "Run now" ONLY when a user's exact-minute task reaches auto_dispatch_at
    // and binds the delivered conversation cid EXCLUSIVELY to that task's creator userId!
    this._scheduledDispatchIntervalMs = Math.max(
      1_000,
      Number(options.scheduledDispatchIntervalMs ?? process.env.SCHEDULED_DISPATCH_INTERVAL_MS ?? 15_000) || 15_000
    );
    this._scheduledDispatchTimer = null;
    if (options.autoStartScheduledDispatcher !== false) {
      this._scheduledDispatchTimer = setInterval(() => {
        void this.runDueScheduledDispatches().catch(() => {});
      }, this._scheduledDispatchIntervalMs);
      this._scheduledDispatchTimer.unref?.();
    }

    if (this.sharedBrowserMode && this.idleHibernateMs > 0) {
      this._idleTimer = setInterval(() => {
        void this._hibernateIdleSlots().catch(() => {});
      }, 60_000);
      this._idleTimer.unref?.();
    }
  }

  /**
   * 2C2G Memory Optimization: launches ONE shared Chromium process and isolates each Google account
   * slot inside its own BrowserContext (with per-context proxy + lightweight storage-state.json).
   */
  async getOrLaunchSharedBrowser(isProxied = false) {
    const key = isProxied ? "proxied" : "direct";
    const existing = this._sharedBrowsers.get(key);
    if (existing && (typeof existing.isConnected !== "function" || existing.isConnected())) {
      return existing;
    }
    const inFlight = this._sharedBrowserLaunches.get(key);
    if (inFlight) {
      return inFlight;
    }

    const launchPromise = (async () => {
      const dlTmp = path.join(this.cacheBaseDir || resolveDefaultCacheBaseDir(), "gemini-dl-tmp");
      const ramHttpCacheDir = path.join(this.cacheBaseDir || resolveDefaultCacheBaseDir(), `gemini-shared-cache-${key}`);
      try {
        fs.mkdirSync(dlTmp, { recursive: true });
        fs.mkdirSync(ramHttpCacheDir, { recursive: true });
      } catch {}
      const args = [
        "--headless=new",
        "--disable-blink-features=AutomationControlled",
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        ...(shouldDisableChromeZygote() ? ["--no-zygote"] : []),
        "--disable-gpu",
        "--disable-software-rasterizer",
        "--disable-webgl",
        "--disable-webgl2",
        "--disable-3d-apis",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--disable-default-apps",
        "--metrics-recording-only",
        "--no-first-run",
        "--mute-audio",
        // Keep Gemini's ~15MB JS/CSS bundles cached in RAM tmpfs (/dev/shm) with ZERO disk writes!
        `--disk-cache-dir=${ramHttpCacheDir}`,
        "--disk-cache-size=67108864",
        "--media-cache-size=1",
        "--renderer-process-limit=3",
        "--js-flags=--max-old-space-size=384",
      ];
      const launchOptions = {
        headless: true,
        ignoreDefaultArgs: ["--enable-automation", "--enable-unsafe-swiftshader"],
        downloadsPath: dlTmp,
        args,
        ...(isProxied ? { proxy: { server: "http://per-context" } } : {}),
      };
      const browser = await this.launchBrowserFn(launchOptions);
      this._sharedBrowsers.set(key, browser);
      if (typeof browser.on === "function") {
        browser.on("disconnected", () => {
          if (this._sharedBrowsers.get(key) === browser) {
            this._sharedBrowsers.delete(key);
          }
        });
      }
      return browser;
    })().finally(() => {
      if (this._sharedBrowserLaunches.get(key) === launchPromise) {
        this._sharedBrowserLaunches.delete(key);
      }
    });

    this._sharedBrowserLaunches.set(key, launchPromise);
    return launchPromise;
  }

  async _closeUnusedSharedBrowsers() {
    for (const [key, browser] of Array.from(this._sharedBrowsers.entries())) {
      const activeCount = typeof browser.contexts === "function" ? browser.contexts().length : 0;
      if (activeCount === 0) {
        this._sharedBrowsers.delete(key);
        await browser.close?.().catch(() => {});
      }
    }
  }

  async _hibernateIdleSlots() {
    if (this._shuttingDown || this.idleHibernateMs <= 0) return;
    const now = this.nowFn();
    for (const [slotId, rt] of Array.from(this.runtimes.entries())) {
      if (
        !rt ||
        rt.disposed ||
        !rt.context ||
        !rt._usesSharedBrowser ||
        rt.busy ||
        rt.queueDepth > 0 ||
        rt.isLoginLocked() ||
        rt.getTaskLease() ||
        rt._dedicatedTaskPageSet.size > 0 ||
        rt._taskBrowserPinnedPages.size > 0
      ) {
        continue;
      }
      if (now - (rt.lastActivityAt || 0) >= this.idleHibernateMs) {
        await this.withLifecycleLock(slotId, async () => {
          if (
            !rt.busy &&
            rt.queueDepth === 0 &&
            !rt.isLoginLocked() &&
            !rt.getTaskLease() &&
            rt._dedicatedTaskPageSet.size === 0 &&
            rt._taskBrowserPinnedPages.size === 0
          ) {
            await rt._closeBrowserOnly({ reclaimLock: false, saveState: true });
          }
        }).catch(() => {});
      }
    }
    await this._closeUnusedSharedBrowsers().catch(() => {});
  }

  _ensureOwnershipSchema() {
    if (!this.db || typeof this.db.exec !== "function") return;
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS user_conversations (
          slot_id TEXT NOT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
          cid TEXT NOT NULL,
          user_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (slot_id, cid)
        );
        CREATE INDEX IF NOT EXISTS idx_user_conversations_user_slot
          ON user_conversations(user_id, slot_id, updated_at DESC);
        CREATE TABLE IF NOT EXISTS shared_internal_conversations (
          slot_id TEXT NOT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
          cid TEXT NOT NULL,
          owner_user_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (slot_id, cid)
        );
        CREATE INDEX IF NOT EXISTS idx_shared_internal_cid
          ON shared_internal_conversations(cid);
        CREATE TABLE IF NOT EXISTS user_scheduled_tasks (
          slot_id TEXT NOT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          prompt TEXT NOT NULL DEFAULT '',
          schedule_text TEXT NOT NULL DEFAULT '',
          repeat_mode TEXT NOT NULL DEFAULT 'daily',
          run_time TEXT NOT NULL DEFAULT '',
          run_days TEXT NOT NULL DEFAULT '',
          run_date TEXT NOT NULL DEFAULT '',
          timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
          status TEXT NOT NULL DEFAULT 'active',
          thread_cid TEXT NOT NULL DEFAULT '',
          last_run_cid TEXT NOT NULL DEFAULT '',
          last_run_subtitle TEXT NOT NULL DEFAULT '',
          last_run_at INTEGER NULL,
          has_unread_run INTEGER NOT NULL DEFAULT 0,
          run_cids_json TEXT NOT NULL DEFAULT '[]',
          auto_dispatch_at INTEGER NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (slot_id, task_id)
        );
        CREATE INDEX IF NOT EXISTS idx_user_scheduled_tasks_user_slot
          ON user_scheduled_tasks(user_id, slot_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_user_scheduled_tasks_dispatch
          ON user_scheduled_tasks(slot_id, status, auto_dispatch_at);
      `);
    } catch {
      // Read-only or mock DB handles fall back cleanly to in-memory map
    }
  }

  withX11InputLock(fn, opts = {}) {
    return this._x11FocusLock(fn, opts);
  }

  withLifecycleLock(slotId, fn) {
    const key = String(slotId || "").trim();
    const prev = this.lifecycleChains.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.lifecycleChains.set(key, chained);

    return prev
      .catch(() => {})
      .then(() => fn())
      .finally(() => {
        release();
        if (this.lifecycleChains.get(key) === chained) {
          this.lifecycleChains.delete(key);
        }
      });
  }

  isLoginLocked(slotId) {
    return this.loginLocks.has(String(slotId ?? "").trim());
  }

  isLoginInProgress(slotId) {
    return this.isLoginLocked(slotId);
  }

  getSlotRow(slotId) {
    const id = String(slotId ?? "").trim();
    if (!id) return null;
    try {
      return this.db.prepare("SELECT * FROM gemini_slots WHERE id = ?").get(id) || null;
    } catch {
      return null;
    }
  }

  getSlotRuntime(slotId, { allowDuringLogin = false, createIfMissing = true } = {}) {
    const id = String(slotId ?? "").trim();
    if (!id) {
      throw createSlotError(403, "FORBIDDEN", "缺少有效的槽位标识");
    }
    if (!allowDuringLogin && this.loginLocks.has(id)) {
      throw createSlotError(503, "UPSTREAM_BUSY", "当前账号槽位正在进行远程登录验证，请稍后再试");
    }
    const row = this.getSlotRow(id);
    if (!row) {
      throw createSlotError(404, "NOT_FOUND", "指定的账号槽位不存在");
    }
    if (!row.enabled) {
      throw createSlotError(403, "FORBIDDEN", "指定的账号槽位已停用");
    }

    let rt = this.runtimes.get(id);
    if (!rt || rt.disposed) {
      if (!createIfMissing) return null;
      rt = new GeminiSlotRuntime(row, this);
      rt._loginLocked = this.loginLocks.has(id);
      this.runtimes.set(id, rt);
    } else {
      rt.name = String(row.name || id);
      rt.description = String(row.description || "");
      rt.profileDir = String(row.profile_dir || rt.profileDir);
      rt.proxyOverride = String(row.proxy_override || "");
      rt.enabled = Boolean(row.enabled);
      rt._loginLocked = this.loginLocks.has(id);
    }
    return rt;
  }

  getOrCreateRuntime(slotId) {
    return this.getSlotRuntime(slotId, { allowDuringLogin: false, createIfMissing: true });
  }

  /**
   * Lock-free slot context accessor for M01 mediaStreamRelay and uploadStreamRelay.
   * Returns SlotRuntimeContext without throwing if missing/disabled (returns null -> 404)
   * and NEVER blocks on slot.enqueue().
   */
  getSlotContext(slotId) {
    const id = String(slotId ?? "").trim();
    if (!id) return null;
    const row = this.getSlotRow(id);
    if (!row || !row.enabled) return null;
    let rt = this.runtimes.get(id);
    if (!rt || rt.disposed) {
      rt = new GeminiSlotRuntime(row, this);
      rt._loginLocked = this.loginLocks.has(id);
      this.runtimes.set(id, rt);
    }
    return rt;
  }

  // ================= PER-USER CONVERSATION ID OWNERSHIP & ISOLATION =================

  _pruneBoundedMap(map, maxSize = MAX_OWNERSHIP_ENTRIES) {
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  registerConversationOwner(cid, { slotId = "", userId = "", isTemp = false } = {}) {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    const uid = String(userId ?? "").trim();
    if (!normCid || !sid) return false;

    const existing = this.getConversationOwner(normCid, sid);
    if (existing && existing.userId && uid && existing.userId !== uid) {
      // Never allow another account on the same slot to hijack an already-bound conversation ID
      return false;
    }

    const now = this.nowFn();
    const resolvedUserId = uid || existing?.userId || "";
    const resolvedTemp = Boolean(isTemp || existing?.isTemp);
    const next = {
      slotId: sid,
      userId: resolvedUserId,
      isTemp: resolvedTemp,
      updatedAt: now,
    };
    this._cidOwners.delete(normCid);
    this._cidOwners.set(normCid, next);
    this._pruneBoundedMap(this._cidOwners);

    if (!resolvedTemp && resolvedUserId && this.db && typeof this.db.prepare === "function") {
      try {
        this.db
          .prepare(
            `INSERT INTO user_conversations(slot_id, cid, user_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(slot_id, cid) DO UPDATE SET updated_at = excluded.updated_at
             WHERE user_conversations.user_id = excluded.user_id`
          )
          .run(sid, normCid, resolvedUserId, now, now);
      } catch {
        // Ignore if userId is synthetic in unit tests without a matching users FK row
      }
    }
    return true;
  }

  recordSlotConversations(slotId, cids = [], userId = "") {
    const sid = String(slotId ?? "").trim();
    const uid = String(userId ?? "").trim();
    if (!sid || !uid || !Array.isArray(cids)) return;
    for (const rawCid of cids) {
      const normCid = normalizeCid(rawCid);
      if (!normCid) continue;
      this.registerConversationOwner(normCid, { slotId: sid, userId: uid, isTemp: false });
    }
  }

  listUserConversationIds(userId, slotId) {
    const uid = String(userId ?? "").trim();
    const sid = String(slotId ?? "").trim();
    if (!uid || !sid) return [];

    const ordered = [];
    const seen = new Set();

    if (this.db && typeof this.db.prepare === "function") {
      try {
        const rows = this.db
          .prepare(
            "SELECT cid FROM user_conversations WHERE user_id = ? AND slot_id = ? ORDER BY updated_at DESC"
          )
          .all(uid, sid);
        for (const r of rows) {
          const c = normalizeCid(r?.cid);
          if (c && !seen.has(c)) {
            seen.add(c);
            ordered.push(c);
          }
        }
      } catch {}
    }

    for (const [k, v] of this._cidOwners.entries()) {
      if (v && !v.isTemp && v.userId === uid && v.slotId === sid && !seen.has(k)) {
        seen.add(k);
        ordered.push(k);
      }
    }

    return ordered;
  }

  getConversationOwner(cid, slotId = "") {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    if (!normCid) return null;

    const mem = this._cidOwners.get(normCid);
    if (mem && (!sid || mem.slotId === sid) && mem.userId) {
      return { ...mem };
    }

    if (this.db && typeof this.db.prepare === "function") {
      try {
        const row = sid
          ? this.db
              .prepare("SELECT slot_id, user_id, updated_at FROM user_conversations WHERE slot_id = ? AND cid = ?")
              .get(sid, normCid)
          : this.db
              .prepare("SELECT slot_id, user_id, updated_at FROM user_conversations WHERE cid = ? LIMIT 1")
              .get(normCid);
        if (row && row.user_id) {
          const hydrated = {
            slotId: String(row.slot_id || sid).trim(),
            userId: String(row.user_id).trim(),
            isTemp: false,
            updatedAt: Number(row.updated_at) || this.nowFn(),
          };
          this._cidOwners.delete(normCid);
          this._cidOwners.set(normCid, hydrated);
          this._pruneBoundedMap(this._cidOwners);
          return { ...hydrated };
        }
      } catch {}
    }

    if (mem && (!sid || mem.slotId === sid)) {
      return { ...mem };
    }
    return null;
  }

  clearConversationOwner(cid, slotId = "") {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    if (!normCid) return false;
    const removedMem = this._cidOwners.delete(normCid);
    this._internalShares.delete(normCid);
    let removedDb = false;
    if (this.db && typeof this.db.prepare === "function") {
      try {
        const info = sid
          ? this.db.prepare("DELETE FROM user_conversations WHERE slot_id = ? AND cid = ?").run(sid, normCid)
          : this.db.prepare("DELETE FROM user_conversations WHERE cid = ?").run(normCid);
        removedDb = Number(info?.changes || 0) > 0;
        if (sid) {
          this.db.prepare("DELETE FROM shared_internal_conversations WHERE slot_id = ? AND cid = ?").run(sid, normCid);
        } else {
          this.db.prepare("DELETE FROM shared_internal_conversations WHERE cid = ?").run(normCid);
        }
      } catch {}
    }
    return Boolean(removedMem || removedDb);
  }

  _clearOwnersForSlot(slotId) {
    const sid = String(slotId ?? "").trim();
    if (!sid) return;
    for (const [k, v] of this._cidOwners.entries()) {
      if (v.slotId === sid) this._cidOwners.delete(k);
    }
    for (const [k, v] of this._requestOwners.entries()) {
      if (v.slotId === sid) this._requestOwners.delete(k);
    }
    for (const [k, v] of this._internalShares.entries()) {
      if (v.slotId === sid) this._internalShares.delete(k);
    }
    for (const [k, v] of this._scheduledOwners.entries()) {
      if (v.slotId === sid) this._scheduledOwners.delete(k);
    }
    if (this.db && typeof this.db.prepare === "function") {
      try {
        this.db.prepare("DELETE FROM user_conversations WHERE slot_id = ?").run(sid);
        this.db.prepare("DELETE FROM shared_internal_conversations WHERE slot_id = ?").run(sid);
        this.db.prepare("DELETE FROM user_scheduled_tasks WHERE slot_id = ?").run(sid);
      } catch {}
    }
  }

  _normalizeScheduledOwnerRow(row) {
    if (!row || typeof row !== "object") return null;
    let runHistory = [];
    if (Array.isArray(row.runHistory)) {
      runHistory = row.runHistory;
    } else if (typeof row.run_cids_json === "string" && row.run_cids_json.trim()) {
      try {
        const parsed = JSON.parse(row.run_cids_json);
        if (Array.isArray(parsed)) runHistory = parsed;
      } catch {}
    }
    const rawDays = row.runDays !== undefined ? row.runDays : row.run_days;
    const runDays = Array.isArray(rawDays)
      ? rawDays.map((d) => String(d || "").trim()).filter(Boolean)
      : typeof rawDays === "string" && rawDays.trim()
        ? rawDays.split(/[,，、\s]+/).filter(Boolean)
        : [];
    const lastRunAtRaw = row.lastRunAt !== undefined ? row.lastRunAt : row.last_run_at;
    const autoDispatchRaw = row.autoDispatchAt !== undefined ? row.autoDispatchAt : row.auto_dispatch_at;
    return {
      slotId: String(row.slotId || row.slot_id || "").trim(),
      taskId: String(row.taskId || row.task_id || "").trim(),
      userId: String(row.userId || row.user_id || "").trim(),
      title: String(row.title || "").trim(),
      prompt: String(row.prompt || "").trim(),
      scheduleText: String(row.scheduleText !== undefined ? row.scheduleText : row.schedule_text || "").trim(),
      repeatMode: String(row.repeatMode !== undefined ? row.repeatMode : row.repeat_mode || "").trim(),
      runTime: String(row.runTime !== undefined ? row.runTime : row.run_time || "").trim(),
      runDays,
      runDate: String(row.runDate !== undefined ? row.runDate : row.run_date || "").trim(),
      timezone: String(row.timezone || "Asia/Shanghai").trim() || "Asia/Shanghai",
      status: String(row.status || "active").trim().toLowerCase() === "paused" ? "paused" : "active",
      threadCid: normalizeCid(row.threadCid !== undefined ? row.threadCid : row.thread_cid || ""),
      lastRunCid: normalizeCid(row.lastRunCid !== undefined ? row.lastRunCid : row.last_run_cid || ""),
      lastRunSubtitle: String(
        row.lastRunSubtitle !== undefined ? row.lastRunSubtitle : row.last_run_subtitle || ""
      ).trim(),
      lastRunAt: Number.isFinite(Number(lastRunAtRaw)) && Number(lastRunAtRaw) > 0 ? Number(lastRunAtRaw) : null,
      hasUnreadRun: Boolean(row.hasUnreadRun !== undefined ? row.hasUnreadRun : row.has_unread_run),
      runHistory: runHistory
        .filter((r) => r && r.cid)
        .map((r) => ({
          cid: normalizeCid(r.cid),
          triggeredAt: r.triggeredAt || null,
          source: String(r.source || "scheduled").slice(0, 24),
        }))
        .filter((r) => r.cid)
        .slice(0, 20),
      autoDispatchAt:
        Number.isFinite(Number(autoDispatchRaw)) && Number(autoDispatchRaw) > 0 ? Number(autoDispatchRaw) : null,
      createdAt: Number(row.createdAt || row.created_at || 0) || this.nowFn(),
      updatedAt: Number(row.updatedAt || row.updated_at || 0) || this.nowFn(),
    };
  }

  getScheduledTaskOwner(taskId, slotId = "") {
    const tid = String(taskId ?? "").trim();
    const sid = String(slotId ?? "").trim();
    if (!tid) return null;
    if (sid) {
      const mem = this._scheduledOwners.get(`${sid}:${tid}`);
      if (mem) return this._normalizeScheduledOwnerRow(mem);
    }
    if (this.db && typeof this.db.prepare === "function") {
      try {
        const row = sid
          ? this.db
              .prepare("SELECT * FROM user_scheduled_tasks WHERE slot_id = ? AND task_id = ?")
              .get(sid, tid)
          : this.db.prepare("SELECT * FROM user_scheduled_tasks WHERE task_id = ? LIMIT 1").get(tid);
        if (row) {
          const norm = this._normalizeScheduledOwnerRow(row);
          if (norm?.slotId && norm?.taskId) {
            this._scheduledOwners.set(`${norm.slotId}:${norm.taskId}`, norm);
          }
          return norm;
        }
      } catch {}
    }
    if (!sid) {
      for (const v of this._scheduledOwners.values()) {
        if (v.taskId === tid) return this._normalizeScheduledOwnerRow(v);
      }
    }
    return null;
  }

  registerScheduledTaskOwner(
    taskId,
    {
      slotId = "",
      userId = "",
      title = undefined,
      prompt = undefined,
      scheduleText = undefined,
      repeatMode = undefined,
      runTime = undefined,
      runDays = undefined,
      runDate = undefined,
      timezone = undefined,
      status = undefined,
      threadCid = undefined,
      lastRunCid = undefined,
      lastRunSubtitle = undefined,
      lastRunAt = undefined,
      hasUnreadRun = undefined,
      runEntry = null,
      autoDispatchAt = undefined,
    } = {}
  ) {
    const tid = String(taskId ?? "").trim();
    const sid = String(slotId ?? "").trim();
    const uid = String(userId ?? "").trim();
    if (!tid || !sid) return null;

    const existing = this.getScheduledTaskOwner(tid, sid);
    if (existing && existing.userId && uid && existing.userId !== uid) {
      // Strictly forbid cross-user scheduled task hijacking on shared Google slots!
      return null;
    }
    const ownerUserId = existing?.userId || uid;
    if (!ownerUserId) return null;

    const now = this.nowFn();
    const normThreadCid = threadCid !== undefined ? normalizeCid(threadCid) : existing?.threadCid || "";
    const normLastRunCid = lastRunCid !== undefined ? normalizeCid(lastRunCid) : existing?.lastRunCid || normThreadCid;
    const prevHistory = Array.isArray(existing?.runHistory) ? [...existing.runHistory] : [];
    if (runEntry && runEntry.cid) {
      const rc = normalizeCid(runEntry.cid);
      if (rc) {
        const filtered = prevHistory.filter((x) => x.cid !== rc);
        filtered.unshift({
          cid: rc,
          triggeredAt: runEntry.triggeredAt || new Date(now).toISOString(),
          source: String(runEntry.source || "scheduled").slice(0, 24),
        });
        prevHistory.length = 0;
        prevHistory.push(...filtered.slice(0, 20));
      }
    }
    const nextRunDays =
      runDays !== undefined
        ? Array.isArray(runDays)
          ? runDays.map((d) => String(d || "").trim()).filter(Boolean)
          : String(runDays || "")
              .split(/[,，、\s]+/)
              .filter(Boolean)
        : existing?.runDays || [];
    const nextAutoDispatchAt =
      autoDispatchAt !== undefined
        ? Number.isFinite(Number(autoDispatchAt)) && Number(autoDispatchAt) > 0
          ? Number(autoDispatchAt)
          : null
        : existing?.autoDispatchAt ?? null;
    const nextLastRunAt =
      lastRunAt !== undefined
        ? Number.isFinite(Number(lastRunAt)) && Number(lastRunAt) > 0
          ? Number(lastRunAt)
          : typeof lastRunAt === "string" && Date.parse(lastRunAt)
            ? Date.parse(lastRunAt)
            : null
        : existing?.lastRunAt ?? null;

    const next = {
      slotId: sid,
      taskId: tid,
      userId: ownerUserId,
      title: title !== undefined && String(title).trim() ? String(title).trim().slice(0, 160) : existing?.title || "",
      prompt:
        prompt !== undefined && String(prompt).trim() ? String(prompt).trim().slice(0, 4000) : existing?.prompt || "",
      scheduleText:
        scheduleText !== undefined && String(scheduleText).trim()
          ? String(scheduleText).trim().slice(0, 160)
          : existing?.scheduleText || "",
      repeatMode:
        repeatMode !== undefined && String(repeatMode).trim()
          ? String(repeatMode).trim().toLowerCase().slice(0, 24)
          : existing?.repeatMode || "",
      runTime: runTime !== undefined ? String(runTime || "").trim().slice(0, 16) : existing?.runTime || "",
      runDays: nextRunDays,
      runDate: runDate !== undefined ? String(runDate || "").trim().slice(0, 16) : existing?.runDate || "",
      timezone:
        timezone !== undefined && String(timezone).trim()
          ? String(timezone).trim().slice(0, 64)
          : existing?.timezone || "Asia/Shanghai",
      status:
        status !== undefined
          ? String(status).trim().toLowerCase() === "paused"
            ? "paused"
            : "active"
          : existing?.status || "active",
      threadCid: normThreadCid || existing?.threadCid || "",
      lastRunCid: normLastRunCid || existing?.lastRunCid || normThreadCid || "",
      lastRunSubtitle:
        lastRunSubtitle !== undefined ? String(lastRunSubtitle || "").trim().slice(0, 200) : existing?.lastRunSubtitle || "",
      lastRunAt: nextLastRunAt,
      hasUnreadRun: hasUnreadRun !== undefined ? Boolean(hasUnreadRun) : Boolean(existing?.hasUnreadRun),
      runHistory: prevHistory,
      autoDispatchAt: nextAutoDispatchAt,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    this._scheduledOwners.set(`${sid}:${tid}`, next);
    this._pruneBoundedMap(this._scheduledOwners);

    if (this.db && typeof this.db.prepare === "function") {
      try {
        this.db
          .prepare(
            `INSERT INTO user_scheduled_tasks(
               slot_id, task_id, user_id, title, prompt, schedule_text,
               repeat_mode, run_time, run_days, run_date, timezone, status,
               thread_cid, last_run_cid, last_run_subtitle, last_run_at,
               has_unread_run, run_cids_json, auto_dispatch_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(slot_id, task_id) DO UPDATE SET
               title = excluded.title,
               prompt = excluded.prompt,
               schedule_text = excluded.schedule_text,
               repeat_mode = excluded.repeat_mode,
               run_time = excluded.run_time,
               run_days = excluded.run_days,
               run_date = excluded.run_date,
               timezone = excluded.timezone,
               status = excluded.status,
               thread_cid = excluded.thread_cid,
               last_run_cid = excluded.last_run_cid,
               last_run_subtitle = excluded.last_run_subtitle,
               last_run_at = excluded.last_run_at,
               has_unread_run = excluded.has_unread_run,
               run_cids_json = excluded.run_cids_json,
               auto_dispatch_at = excluded.auto_dispatch_at,
               updated_at = excluded.updated_at
             WHERE user_scheduled_tasks.user_id = excluded.user_id`
          )
          .run(
            next.slotId,
            next.taskId,
            next.userId,
            next.title,
            next.prompt,
            next.scheduleText,
            next.repeatMode,
            next.runTime,
            next.runDays.join(","),
            next.runDate,
            next.timezone,
            next.status,
            next.threadCid,
            next.lastRunCid,
            next.lastRunSubtitle,
            next.lastRunAt,
            next.hasUnreadRun ? 1 : 0,
            JSON.stringify(next.runHistory),
            next.autoDispatchAt,
            next.createdAt,
            next.updatedAt
          );
      } catch {}
    }

    // Bind any linked conversation IDs EXCLUSIVELY to this task's creator userId!
    if (next.threadCid) {
      this.registerConversationOwner(next.threadCid, { slotId: sid, userId: ownerUserId, isTemp: false });
    }
    if (next.lastRunCid && next.lastRunCid !== next.threadCid) {
      this.registerConversationOwner(next.lastRunCid, { slotId: sid, userId: ownerUserId, isTemp: false });
    }
    return next;
  }

  listUserScheduledTaskRecords(userId, slotId) {
    const uid = String(userId ?? "").trim();
    const sid = String(slotId ?? "").trim();
    if (!uid || !sid) return [];
    const byId = new Map();
    if (this.db && typeof this.db.prepare === "function") {
      try {
        const rows = this.db
          .prepare("SELECT * FROM user_scheduled_tasks WHERE user_id = ? AND slot_id = ? ORDER BY updated_at DESC")
          .all(uid, sid);
        for (const r of rows) {
          const norm = this._normalizeScheduledOwnerRow(r);
          if (norm?.taskId) {
            byId.set(norm.taskId, norm);
            this._scheduledOwners.set(`${sid}:${norm.taskId}`, norm);
          }
        }
      } catch {}
    }
    for (const v of this._scheduledOwners.values()) {
      if (v.slotId === sid && v.userId === uid && !byId.has(v.taskId)) {
        byId.set(v.taskId, this._normalizeScheduledOwnerRow(v));
      }
    }
    return Array.from(byId.values());
  }

  reconcileUpstreamScheduledTasks(slotId, upstreamTasks = [], { currentUserId = "" } = {}) {
    const sid = String(slotId ?? "").trim();
    const uid = String(currentUserId ?? "").trim();
    if (!sid || !Array.isArray(upstreamTasks)) return { visibleTasks: [], unreadCount: 0, newlyDelivered: 0 };

    const visibleTasks = [];
    let newlyDelivered = 0;

    for (const rawTask of upstreamTasks) {
      if (!rawTask || !rawTask.id) continue;
      const tid = String(rawTask.id).trim();
      const upstreamCid = normalizeCid(rawTask.cid || "");
      const upstreamSub = String(rawTask.subtitle || "").trim();
      const upstreamStatus = rawTask.enabled === false || rawTask.status === "paused" ? "paused" : "active";

      let ownerRec = this.getScheduledTaskOwner(tid, sid);
      // Safe legacy auto-claim: ONLY if task has NO owner yet AND its upstream threadCid is ALREADY
      // strictly owned by a user in user_conversations (zero leak for unowned/other-user tasks!).
      if (!ownerRec && upstreamCid) {
        const cidOwner = this.getConversationOwner(upstreamCid, sid);
        if (cidOwner?.userId) {
          ownerRec = this.registerScheduledTaskOwner(tid, {
            slotId: sid,
            userId: cidOwner.userId,
            title: rawTask.title || "",
            prompt: rawTask.prompt || "",
            scheduleText: rawTask.schedule || rawTask.cadence || "",
            status: upstreamStatus,
            threadCid: upstreamCid,
            lastRunCid: upstreamCid,
            lastRunSubtitle: upstreamSub,
            runEntry: { cid: upstreamCid, source: "chat_linked" },
          });
        }
      }

      if (!ownerRec || !ownerRec.userId) {
        // Strictly fail-closed: unowned upstream tasks are NEVER exposed to any user!
        continue;
      }

      // Detect newly delivered run from Google's cloud scheduler and attribute strictly to ownerRec.userId!
      const newCidAppeared = Boolean(
        upstreamCid && upstreamCid !== ownerRec.threadCid && upstreamCid !== ownerRec.lastRunCid
      );
      const subIndicatesNewRun = Boolean(
        upstreamSub &&
          ownerRec.lastRunSubtitle &&
          upstreamSub !== ownerRec.lastRunSubtitle &&
          /last run|ran|completed|running|刚刚|上次|已完成|运行中/i.test(upstreamSub)
      );
      const runDelivered = newCidAppeared || subIndicatesNewRun;
      if (runDelivered) {
        newlyDelivered += 1;
        const targetInvalidateCid = upstreamCid || ownerRec.lastRunCid || ownerRec.threadCid;
        if (targetInvalidateCid) {
          this.localTextCache?.invalidateConversationText?.(sid, targetInvalidateCid);
        }
      }

      const updatedRec =
        this.registerScheduledTaskOwner(tid, {
          slotId: sid,
          userId: ownerRec.userId,
          title: rawTask.title || ownerRec.title,
          prompt: rawTask.prompt && rawTask.prompt !== rawTask.title ? rawTask.prompt : undefined,
          scheduleText: ownerRec.scheduleText || rawTask.schedule || rawTask.cadence || "",
          status: upstreamStatus,
          threadCid: upstreamCid || ownerRec.threadCid,
          lastRunCid: newCidAppeared ? upstreamCid : ownerRec.lastRunCid || upstreamCid || ownerRec.threadCid,
          lastRunSubtitle: upstreamSub || ownerRec.lastRunSubtitle,
          lastRunAt: runDelivered ? this.nowFn() : ownerRec.lastRunAt,
          hasUnreadRun: runDelivered ? true : ownerRec.hasUnreadRun,
          ...(newCidAppeared ? { runEntry: { cid: upstreamCid, source: "google_cloud" } } : {}),
          ...(upstreamStatus === "paused" ? { autoDispatchAt: null } : {}),
        }) || ownerRec;

      if (uid && updatedRec.userId !== uid) {
        continue;
      }

      const bestCid = updatedRec.lastRunCid || upstreamCid || updatedRec.threadCid || "";
      visibleTasks.push({
        ...rawTask,
        title: rawTask.title || updatedRec.title,
        prompt: updatedRec.prompt || rawTask.prompt || rawTask.title,
        schedule: updatedRec.scheduleText || rawTask.schedule || rawTask.cadence,
        cadence: updatedRec.scheduleText || rawTask.cadence || rawTask.schedule,
        ...(upstreamSub ? { subtitle: upstreamSub } : {}),
        ...(updatedRec.repeatMode ? { repeatMode: updatedRec.repeatMode } : {}),
        ...(updatedRec.runTime ? { runTime: updatedRec.runTime } : {}),
        ...(updatedRec.runDays.length > 0 ? { runDays: updatedRec.runDays } : {}),
        ...(updatedRec.runDate ? { runDate: updatedRec.runDate } : {}),
        timezone: updatedRec.timezone || rawTask.timezone || "Asia/Shanghai",
        cid: bestCid,
        threadCid: updatedRec.threadCid || upstreamCid || "",
        lastRunCid: bestCid,
        lastRunAt: updatedRec.lastRunAt ? new Date(updatedRec.lastRunAt).toISOString() : rawTask.lastRunAt || null,
        nextRunAt: updatedRec.autoDispatchAt
          ? new Date(updatedRec.autoDispatchAt).toISOString()
          : rawTask.nextRunAt || null,
        ...(updatedRec.autoDispatchAt ? { autoDispatchAt: updatedRec.autoDispatchAt, exactMinute: true } : {}),
        hasUnreadRun: Boolean(updatedRec.hasUnreadRun),
        runHistory: updatedRec.runHistory || [],
        ownerUserId: updatedRec.userId,
      });
    }

    const unreadCount = visibleTasks.filter((t) => t.hasUnreadRun).length;
    return { visibleTasks, unreadCount, newlyDelivered };
  }

  markScheduledTaskRunRead(taskId, { slotId = "", userId = "" } = {}) {
    const tid = String(taskId ?? "").trim();
    const sid = String(slotId ?? "").trim();
    const uid = String(userId ?? "").trim();
    if (!tid || !sid || !uid) return false;
    const owner = this.getScheduledTaskOwner(tid, sid);
    if (!owner || owner.userId !== uid) return false;
    this.registerScheduledTaskOwner(tid, { slotId: sid, userId: uid, hasUnreadRun: false });
    return true;
  }

  markScheduledTaskReadByCid(cid, { slotId = "", userId = "" } = {}) {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    const uid = String(userId ?? "").trim();
    if (!normCid || !sid || !uid) return 0;
    const list = this.listUserScheduledTaskRecords(uid, sid);
    let cleared = 0;
    for (const rec of list) {
      if (rec.hasUnreadRun && (rec.lastRunCid === normCid || rec.threadCid === normCid)) {
        this.registerScheduledTaskOwner(rec.taskId, { slotId: sid, userId: uid, hasUnreadRun: false });
        cleared += 1;
      }
    }
    return cleared;
  }

  countUserUnreadScheduledRuns(userId, slotId) {
    return this.listUserScheduledTaskRecords(userId, slotId).filter((r) => r.hasUnreadRun).length;
  }

  deleteScheduledTaskOwner(taskId, slotId = "") {
    const tid = String(taskId ?? "").trim();
    const sid = String(slotId ?? "").trim();
    if (!tid) return false;
    let removed = false;
    if (sid) {
      removed = this._scheduledOwners.delete(`${sid}:${tid}`);
    } else {
      for (const [k, v] of this._scheduledOwners.entries()) {
        if (v.taskId === tid) {
          this._scheduledOwners.delete(k);
          removed = true;
        }
      }
    }
    if (this.db && typeof this.db.prepare === "function") {
      try {
        const info = sid
          ? this.db.prepare("DELETE FROM user_scheduled_tasks WHERE slot_id = ? AND task_id = ?").run(sid, tid)
          : this.db.prepare("DELETE FROM user_scheduled_tasks WHERE task_id = ?").run(tid);
        if (Number(info?.changes || 0) > 0) removed = true;
      } catch {}
    }
    return removed;
  }

  async syncSlotScheduledTasks(slotId) {
    const sid = String(slotId || "").trim();
    if (!sid || this._shuttingDown || this._scheduledSyncRunning.has(sid)) return { ok: false, skipped: true };
    const rt = this.runtimes.get(sid);
    if (!rt || rt.busy || rt.queueDepth > 0 || rt.isLoginLocked() || rt.getTaskLease()) {
      return { ok: false, skipped: true };
    }
    this._scheduledSyncRunning.add(sid);
    try {
      const listFn = this.modules?.workspaceFeatures?.listScheduledTasks;
      if (typeof listFn !== "function") return { ok: false, skipped: true };
      const res = await listFn(rt, { userId: "", status: "all" });
      const items = Array.isArray(res?.items) ? res.items : [];
      const rec = this.reconcileUpstreamScheduledTasks(sid, items);
      return { ok: true, count: items.length, newlyDelivered: rec.newlyDelivered };
    } catch {
      return { ok: false };
    } finally {
      this._scheduledSyncRunning.delete(sid);
    }
  }

  async runDueScheduledDispatches() {
    if (this._shuttingDown) return { dispatched: [] };
    const now = this.nowFn();
    const dueRows = [];
    if (this.db && typeof this.db.prepare === "function") {
      try {
        const rows = this.db
          .prepare(
            "SELECT * FROM user_scheduled_tasks WHERE status = 'active' AND auto_dispatch_at IS NOT NULL AND auto_dispatch_at <= ? ORDER BY auto_dispatch_at ASC LIMIT 5"
          )
          .all(now);
        for (const r of rows) {
          const norm = this._normalizeScheduledOwnerRow(r);
          if (norm?.slotId && norm?.taskId && norm?.userId) dueRows.push(norm);
        }
      } catch {}
    }
    if (dueRows.length === 0) return { dispatched: [] };

    const dispatched = [];
    for (const rec of dueRows) {
      if (this._shuttingDown) break;
      const lockKey = `${rec.slotId}:${rec.taskId}`;
      if (this._scheduledDispatchInFlight.has(lockKey)) continue;
      if (this.loginLocks.has(rec.slotId)) continue;

      const rt = this.getSlotRuntime(rec.slotId, { allowDuringLogin: false, createIfMissing: true });
      if (!rt || rt.isLoginLocked() || rt.getTaskLease()) continue;

      this._scheduledDispatchInFlight.add(lockKey);
      try {
        const runFn = this.modules?.workspaceFeatures?.runScheduledTaskNow;
        if (typeof runFn !== "function") continue;
        const runRes = await runFn(rt, {
          userId: rec.userId,
          id: rec.taskId,
          titleHint: rec.title,
        });
        const runCid = normalizeCid(runRes?.cid || "");
        const triggeredMs = this.nowFn();
        const isOnce = rec.repeatMode === "once";
        const nextDispatchAt = isOnce ? null : computeNextAutoDispatchAt(rec, triggeredMs);

        if (runCid) {
          // CRITICAL: Strictly attribute the delivered scheduled conversation to the task creator ONLY!
          this.registerConversationOwner(runCid, {
            slotId: rec.slotId,
            userId: rec.userId,
            isTemp: false,
          });
          // Seed conversation list cache immediately so the owner sees it right at the top of their sidebar
          if (this.localTextCache?.enabled) {
            try {
              const curList = this.localTextCache.getConversationList(rec.slotId) || { items: [], pinnedItems: [] };
              const rest = (curList.items || []).filter((it) => normalizeCid(it?.cid || it?.id) !== runCid);
              rest.unshift({
                cid: runCid,
                id: runCid,
                title: rec.title || "定时任务结果",
                pinned: false,
                isGenerating: true,
                updatedAt: triggeredMs,
                url: `https://gemini.google.com/app/${runCid}`,
                isTemp: false,
              });
              this.localTextCache.saveConversationList(rec.slotId, {
                items: rest,
                pinnedItems: curList.pinnedItems || [],
              });
              this.onLocalListSynced?.(rec.slotId);
            } catch {}
          } else {
            this.onLocalListSynced?.(rec.slotId);
          }
        }

        this.registerScheduledTaskOwner(rec.taskId, {
          slotId: rec.slotId,
          userId: rec.userId,
          status: isOnce ? "paused" : "active",
          threadCid: rec.threadCid || runCid,
          lastRunCid: runCid || rec.lastRunCid,
          lastRunAt: triggeredMs,
          hasUnreadRun: true,
          autoDispatchAt: nextDispatchAt,
          ...(runCid ? { runEntry: { cid: runCid, triggeredAt: new Date(triggeredMs).toISOString(), source: "auto_schedule" } } : {}),
        });

        // For one-shot exact-minute tasks, pause the upstream Google hourly placeholder (which is >=1h ahead)
        // after Gemini has streamed the reply so it never double-fires or interrupts the live tab early!
        if (isOnce && typeof this.modules?.workspaceFeatures?.updateScheduledTask === "function") {
          setTimeout(() => {
            if (this._shuttingDown) return;
            void this.modules.workspaceFeatures
              .updateScheduledTask(rt, {
                userId: rec.userId,
                id: rec.taskId,
                titleHint: rec.title,
                patch: { status: "paused", enabled: false },
              })
              .catch(() => {});
          }, 35_000).unref?.();
        }

        // Background cache refresh once Gemini finishes replying into runCid
        if (runCid && typeof this.modules?.conversations?.getConversation === "function") {
          setTimeout(() => {
            if (this._shuttingDown) return;
            void this.modules.conversations
              .getConversation(rt, { userId: rec.userId, cid: runCid, force: true })
              .then((conv) => {
                if (conv && this.localTextCache?.enabled && Array.isArray(conv.turns) && conv.turns.length > 0 && !conv.isUpstreamGenerating) {
                  this.localTextCache.saveConversationText(rec.slotId, runCid, {
                    userId: rec.userId,
                    title: conv.title && conv.title !== "Gemini" ? conv.title : rec.title || "定时任务结果",
                    turns: conv.turns,
                    taskMeta: conv.taskMeta || null,
                    model: conv.model || "neon",
                    mode: conv.mode || "task",
                  });
                }
              })
              .catch(() => {});
          }, 25_000).unref?.();
        }

        dispatched.push({ slotId: rec.slotId, taskId: rec.taskId, userId: rec.userId, cid: runCid });
      } catch (err) {
        // Defer retry by 90s on transient error (or clear if upstream deleted/404)
        const status = Number(err?.status || 0);
        if (status === 404) {
          this.registerScheduledTaskOwner(rec.taskId, {
            slotId: rec.slotId,
            userId: rec.userId,
            status: "paused",
            autoDispatchAt: null,
          });
        } else {
          this.registerScheduledTaskOwner(rec.taskId, {
            slotId: rec.slotId,
            userId: rec.userId,
            autoDispatchAt: this.nowFn() + 90_000,
          });
        }
      } finally {
        this._scheduledDispatchInFlight.delete(lockKey);
      }
    }
    return { dispatched };
  }

  registerInternalShare(cid, { slotId = "", userId = "" } = {}) {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    const uid = String(userId ?? "").trim();
    if (!normCid || !sid || !uid) return null;
    const now = this.nowFn();
    const record = { slotId: sid, cid: normCid, ownerUserId: uid, createdAt: now };
    this._internalShares.delete(normCid);
    this._internalShares.set(normCid, record);
    this._pruneBoundedMap(this._internalShares);
    if (this.db && typeof this.db.prepare === "function") {
      try {
        this.db
          .prepare(
            `INSERT INTO shared_internal_conversations (slot_id, cid, owner_user_id, created_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(slot_id, cid) DO UPDATE SET
               owner_user_id = excluded.owner_user_id,
               created_at = excluded.created_at`
          )
          .run(sid, normCid, uid, now);
      } catch {}
    }
    return { ...record };
  }

  getInternalShare(cid, slotId = "") {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    if (!normCid) return null;
    const mem = this._internalShares.get(normCid);
    if (mem && (!sid || mem.slotId === sid)) {
      return { ...mem };
    }
    if (this.db && typeof this.db.prepare === "function") {
      try {
        const row = sid
          ? this.db
              .prepare("SELECT slot_id, cid, owner_user_id, created_at FROM shared_internal_conversations WHERE slot_id = ? AND cid = ?")
              .get(sid, normCid)
          : this.db
              .prepare("SELECT slot_id, cid, owner_user_id, created_at FROM shared_internal_conversations WHERE cid = ? ORDER BY created_at DESC LIMIT 1")
              .get(normCid);
        if (row && row.slot_id && row.cid) {
          const hydrated = {
            slotId: String(row.slot_id).trim(),
            cid: normalizeCid(row.cid),
            ownerUserId: String(row.owner_user_id || "").trim(),
            createdAt: Number(row.created_at) || this.nowFn(),
          };
          this._internalShares.delete(normCid);
          this._internalShares.set(normCid, hydrated);
          this._pruneBoundedMap(this._internalShares);
          return { ...hydrated };
        }
      } catch {}
    }
    return null;
  }

  isInternallyShared(cid, slotId = "") {
    return Boolean(this.getInternalShare(cid, slotId));
  }

  clearInternalShare(cid, slotId = "") {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    if (!normCid) return false;
    const removedMem = this._internalShares.delete(normCid);
    let removedDb = false;
    if (this.db && typeof this.db.prepare === "function") {
      try {
        const info = sid
          ? this.db.prepare("DELETE FROM shared_internal_conversations WHERE slot_id = ? AND cid = ?").run(sid, normCid)
          : this.db.prepare("DELETE FROM shared_internal_conversations WHERE cid = ?").run(normCid);
        removedDb = Number(info?.changes || 0) > 0;
      } catch {}
    }
    return Boolean(removedMem || removedDb);
  }

  registerRequestOwner(requestId, { slotId = "", userId = "", cid = "" } = {}) {
    const reqId = String(requestId ?? "").trim();
    if (!reqId) return;
    this._requestOwners.delete(reqId);
    this._requestOwners.set(reqId, {
      slotId: String(slotId ?? "").trim(),
      userId: String(userId ?? "").trim(),
      cid: normalizeCid(cid),
      updatedAt: this.nowFn(),
    });
    this._pruneBoundedMap(this._requestOwners);
  }

  getRequestOwner(requestId) {
    const reqId = String(requestId ?? "").trim();
    if (!reqId) return null;
    const entry = this._requestOwners.get(reqId);
    return entry ? { ...entry } : null;
  }

  clearRequestOwner(requestId) {
    const reqId = String(requestId ?? "").trim();
    if (!reqId) return false;
    return this._requestOwners.delete(reqId);
  }

  isUserAuthorizedForSlot(userId, slotId, cid = "", { allowInternalSharedRead = false } = {}) {
    const uid = String(userId ?? "").trim();
    const sid = String(slotId ?? "").trim();
    if (!uid || !sid) return false;

    const normCid = normalizeCid(cid);
    const internalSharedAllowed = Boolean(allowInternalSharedRead && normCid && this.isInternallyShared(normCid, sid));

    try {
      const userRow = this.db.prepare("SELECT id, role, enabled, slot_id FROM users WHERE id = ?").get(uid);
      if (userRow) {
        if (!userRow.enabled) return false;
        if (!internalSharedAllowed && String(userRow.slot_id || "").trim() !== sid) {
          return false;
        }
      }
    } catch {
      return false;
    }

    if (internalSharedAllowed) {
      return true;
    }

    if (normCid) {
      const owner = this.getConversationOwner(normCid, sid) || this.getConversationOwner(normCid);
      if (owner) {
        if (owner.slotId && owner.slotId !== sid) return false;
        if (owner.userId && owner.userId !== uid) return false;
        if (!owner.userId && this.strictCidIsolation && !owner.isTemp) return false;
        return true;
      }
      const rt = this.runtimes.get(sid);
      if (rt && typeof rt.isTempSession === "function" && rt.isTempSession(normCid)) {
        return true;
      }
      if (this.strictCidIsolation) {
        return false;
      }
    }
    return true;
  }

  isSharedSlot(slotId) {
    const sid = String(slotId ?? "").trim();
    if (!sid || !this.db || typeof this.db.prepare !== "function") return false;
    try {
      const row = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM users WHERE slot_id = ? AND enabled = 1")
        .get(sid);
      if (Number(row?.cnt || 0) > 1) return true;
      // On Slave nodes, Master users are not stored in local `users`; check distinct owners in `user_conversations` too
      const ownerRow = this.db
        .prepare("SELECT COUNT(DISTINCT user_id) AS cnt FROM user_conversations WHERE slot_id = ?")
        .get(sid);
      return Number(ownerRow?.cnt || 0) > 1;
    } catch {
      return false;
    }
  }

  assertConversationAccess({ userId, slotId, cid, allowUnownedTemp = false, allowInternalSharedRead = false }) {
    const uid = String(userId ?? "").trim();
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!uid || !sid) {
      throw createSlotError(403, "FORBIDDEN", "当前账号未绑定可用槽位");
    }
    if (!normCid) return;

    if (allowInternalSharedRead && this.isInternallyShared(normCid, sid)) {
      return;
    }

    const owner = this.getConversationOwner(normCid, sid) || this.getConversationOwner(normCid);
    if (owner) {
      if (owner.slotId && owner.slotId !== sid) {
        throw createSlotError(403, "FORBIDDEN", "当前账号无权跨槽位访问该会话");
      }
      if (owner.userId && owner.userId !== uid) {
        throw createSlotError(403, "FORBIDDEN", "当前账号无权访问其他用户的会话资源");
      }
      if (!owner.userId && this.strictCidIsolation && !owner.isTemp) {
        throw createSlotError(403, "FORBIDDEN", "当前账号无权访问未绑定的会话资源");
      }
      return;
    }

    if (allowUnownedTemp) {
      return;
    }

    const rt = this.runtimes.get(sid);
    if (!this.isSharedSlot(sid) && rt && typeof rt.isTempSession === "function" && rt.isTempSession(normCid)) {
      return;
    }

    if (this.strictCidIsolation) {
      throw createSlotError(403, "FORBIDDEN", "当前账号无权访问该会话，会话仅创建者本人可访问");
    }
  }

  // ================= M06A LOCKED OPERATIONAL CONTRACT =================

  async listSlotStatuses() {
    const rows = this.db.prepare("SELECT * FROM gemini_slots ORDER BY created_at ASC").all();
    const defaultProxy = normalizeProxyUrl(this.configStore.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL));
    return rows.map((row) => {
      const rt = this.runtimes.get(row.id);
      if (rt && !rt.disposed) {
        rt.name = String(row.name || row.id);
        rt.description = String(row.description || "");
        rt.proxyOverride = String(row.proxy_override || "");
        rt.enabled = Boolean(row.enabled);
        return rt.getStatusSnapshot();
      }
      const loginLocked = this.loginLocks.has(row.id);
      return {
        id: row.id,
        slotId: row.id,
        name: row.name,
        description: row.description || "",
        enabled: Boolean(row.enabled),
        proxyOverride: row.proxy_override || "",
        effectiveProxy: normalizeProxyUrl(row.proxy_override || defaultProxy),
        online: false,
        ready: false,
        googleSignedIn: false,
        signedIn: false,
        googleAccount: "",
        googleDisplayName: "",
        googleTier: "",
        loginLocked,
        loginInProgress: loginLocked,
        queueDepth: 0,
        waitingCount: 0,
        pendingCount: 0,
        busy: false,
        taskTakeoverActive: false,
        taskLeaseOwner: null,
        taskLeaseCid: "",
        browserPid: null,
        proxyLatencyMs: null,
        lastCheckedAt: null,
        lastError: null,
        health: {
          online: false,
          googleSignedIn: false,
          taskModeAvailable: false,
        },
      };
    });
  }

  async getAdminOverview() {
    const slots = await this.listSlotStatuses();
    const queueDepth = slots.reduce((sum, s) => sum + (Number(s.queueDepth) || 0), 0);
    const totalPending = slots.reduce((sum, s) => sum + (Number(s.pendingCount) || 0), 0);
    const activeTasks = slots.filter((s) => s.busy).length;
    const activeTaskLeases = slots.filter((s) => s.taskTakeoverActive).length;
    return {
      ok: true,
      slots,
      queueDepth,
      totalQueued: queueDepth,
      totalPending,
      activeTasks,
      activeTaskLeases,
      loginLockedSlots: slots.filter((s) => s.loginLocked).length,
      onlineSlotsCount: slots.filter((s) => s.online).length,
      signedInSlotsCount: slots.filter((s) => s.googleSignedIn).length,
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Atomic 6-step login drain sequence required by M06A SlotLoginManager & M06B contract:
   * 1. Set login lock (immediately rejects new queued write tasks)
   * 2. Abort all active & queued requests on this slot
   * 3. Force-release Task takeover lease via M05 forceReleaseTaskForSlot & disposeTaskBrowser
   * 4. Close resident Chromium context & wipe 60s memory cookie snapshot
   * 5. Clean /dev/shm/gemini-chrome-cache-<slotId>
   * 6. Reclaim stale profile lock files via proxy-net.mjs reclaimProfileLock
   */
  async suspendSlotForLogin(slotId) {
    const id = String(slotId ?? "").trim();
    if (!id) {
      throw createSlotError(400, "FORBIDDEN", "缺少有效的槽位标识");
    }

    // Step 1 (immediate, pre-lock): mark login-locked synchronously so concurrent enqueue calls fail fast
    this.loginLocks.add(id);
    const immediateRt = this.runtimes.get(id);
    if (immediateRt) {
      immediateRt._loginLocked = true;
    }

    return await this.withLifecycleLock(id, async () => {
      this.loginLocks.add(id);
      const rt = this.runtimes.get(id);
      const row = this.getSlotRow(id);
      const profileDir = rt?.profileDir || row?.profile_dir || "";

      let abortedRequests = 0;
      if (rt) {
        rt._loginLocked = true;
        // Step 2: abort active & queued requests
        abortedRequests = rt.abortAllActiveRequests("SLOT_LOGIN_SUSPENDED");
        // Step 3: force-release Task lease & dispose Task browser stream
        try {
          await this.taskBrowser.forceReleaseTaskForSlot(rt, "slot_suspended");
        } catch {}
        try {
          await this.taskBrowser.disposeTaskBrowser(rt);
        } catch {}
        try {
          rt.releaseTaskLease("", "", true);
        } catch {}
        // Step 4 & 5: close resident Chromium, clear cookie snapshot & /dev/shm cache
        await rt._closeBrowserOnly({ reclaimLock: false });
      } else {
        try {
          await this.taskBrowser.disposeTaskBrowser(id);
        } catch {}
        removeSlotCacheDir(this.cacheBaseDir, id);
      }

      // Ensure /dev/shm cache dir is removed even if rt did not exist
      const cacheCleaned = removeSlotCacheDir(this.cacheBaseDir, id);

      // Step 6: reclaim stale profile lock files & orphaned Chromium PIDs
      let lockReclaim = { killed: [] };
      if (profileDir) {
        lockReclaim = await this.reclaimProfileLockFn(profileDir).catch(() => ({ killed: [] }));
      }

      return {
        ok: true,
        slotId: id,
        suspended: true,
        loginLocked: true,
        abortedRequests,
        cacheCleaned,
        lockReclaim,
      };
    });
  }

  markSlotAuthExpired(slotId, reason = "当前绑定账号登录已失效，请联系管理员重新验证") {
    const rt = this.runtimes.get(String(slotId ?? "").trim());
    if (rt && !rt.disposed) {
      return rt.markAuthExpired(reason);
    }
    return null;
  }

  async resumeSlotAfterLogin(slotId, options = {}) {
    const id = String(slotId ?? "").trim();
    if (!id) {
      throw createSlotError(400, "FORBIDDEN", "缺少有效的槽位标识");
    }

    return await this.withLifecycleLock(id, async () => {
      this.loginLocks.delete(id);
      const row = this.getSlotRow(id);
      let rt = this.runtimes.get(id);
      const verifiedLogin =
        options && typeof options === "object" && options.verifiedLogin?.googleSignedIn === true
          ? options.verifiedLogin
          : null;

      if ((!rt || rt.disposed) && row && verifiedLogin) {
        rt = new GeminiSlotRuntime(row, this);
        this.runtimes.set(id, rt);
      }

      if (rt) {
        rt._loginLocked = false;
        rt.clearCookieSnapshot();
        rt.invalidateConvCache(null);
        rt.lastModelsAt = 0;
        if (row) {
          rt.name = String(row.name || id);
          rt.description = String(row.description || "");
          rt.proxyOverride = String(row.proxy_override || "");
          rt.profileDir = String(row.profile_dir || rt.profileDir);
          rt.enabled = Boolean(row.enabled);
        }

        if (verifiedLogin) {
          const nowMs = this.nowFn();
          const checkedAtIso = String(verifiedLogin.checkedAt || new Date(nowMs).toISOString());
          const verifiedAccount = String(verifiedLogin.googleAccount || "").trim();
          const nextAccount =
            verifiedAccount && verifiedAccount.toLowerCase() !== "not signed in"
              ? verifiedAccount
              : rt.lastHealth?.googleAccount && rt.lastHealth.googleAccount.toLowerCase() !== "not signed in"
                ? rt.lastHealth.googleAccount
                : "Google Account Active";
          rt.lastError = "";
          rt.consecutiveFailures = 0;
          rt.lastHealthAt = nowMs;
          rt.lastHealth = {
            ...rt.lastHealth,
            online: Boolean(rt.enabled),
            captchaBlocked: false,
            proxyUrl: maskProxyUrl(rt.getProxyUrl()),
            googleSignedIn: true,
            googleAccount: nextAccount,
            taskModeAvailable: Boolean(rt.enabled),
            lastCheckedAt: checkedAtIso,
            error: null,
          };
        } else {
          rt.lastHealthAt = 0;
        }
      }
      return {
        ok: true,
        slotId: id,
        resumed: true,
        loginLocked: false,
        enabled: Boolean(row?.enabled),
        ...(rt && verifiedLogin
          ? {
              online: Boolean(rt.lastHealth.online),
              googleSignedIn: Boolean(rt.lastHealth.googleSignedIn),
              googleAccount: rt.lastHealth.googleAccount || "",
              lastError: rt.lastHealth.error || null,
            }
          : {}),
      };
    });
  }

  async stopSlot(slotId) {
    const id = String(slotId ?? "").trim();
    if (!id) return { ok: true, slotId: "", stopped: false };

    return await this.withLifecycleLock(id, async () => {
      const rt = this.runtimes.get(id);
      const row = this.getSlotRow(id);
      const profileDir = rt?.profileDir || row?.profile_dir || "";

      if (rt) {
        await rt.close({ dispose: true, reclaimLock: true });
        this.runtimes.delete(id);
      } else {
        try {
          await this.taskBrowser.disposeTaskBrowser(id);
        } catch {}
        removeSlotCacheDir(this.cacheBaseDir, id);
        if (profileDir) {
          await this.reclaimProfileLockFn(profileDir).catch(() => {});
        }
      }
      this._clearOwnersForSlot(id);
      return { ok: true, slotId: id, stopped: true };
    });
  }

  async resetSlot(slotId) {
    const id = String(slotId ?? "").trim();
    if (!id) {
      throw createSlotError(400, "FORBIDDEN", "缺少有效的槽位标识");
    }

    return await this.withLifecycleLock(id, async () => {
      this.loginLocks.delete(id);
      const rt = this.runtimes.get(id);
      const row = this.getSlotRow(id);
      const profileDir = rt?.profileDir || row?.profile_dir || "";

      if (rt) {
        rt._loginLocked = false;
        rt.cachedGoogleProfile = { displayName: "", tier: "", avatarUrl: "" };
        rt.lastError = "";
        rt.consecutiveFailures = 0;
        rt.lastHealthAt = 0;
        rt.lastHealth = {
          ...rt.lastHealth,
          online: false,
          captchaBlocked: false,
          browserPid: null,
          googleSignedIn: false,
          googleAccount: "",
          googleDisplayName: "",
          googleTier: "",
          googleAvatarUpstreamUrl: "",
          runningCids: [],
          taskModeAvailable: false,
          lastCheckedAt: null,
          error: null,
        };
        await rt.close({ dispose: true, reclaimLock: true });
        this.runtimes.delete(id);
      } else {
        try {
          await this.taskBrowser.disposeTaskBrowser(id);
        } catch {}
        removeSlotCacheDir(this.cacheBaseDir, id);
        if (profileDir) {
          await this.reclaimProfileLockFn(profileDir).catch(() => {});
        }
      }

      const cacheCleaned = removeSlotCacheDir(this.cacheBaseDir, id);
      if (profileDir) {
        try {
          const statePath = resolveSlotStorageStatePath(profileDir);
          if (statePath) fs.rmSync(statePath, { force: true });
          fs.rmSync(profileDir, { recursive: true, force: true });
          fs.mkdirSync(profileDir, { recursive: true });
        } catch {}
      }
      this._clearOwnersForSlot(id);

      return {
        ok: true,
        slotId: id,
        reset: true,
        cacheCleaned,
      };
    });
  }

  async reloadSlots() {
    const rows = this.db.prepare("SELECT * FROM gemini_slots ORDER BY created_at ASC").all();
    const rowById = new Map(rows.map((r) => [r.id, r]));

    // Stop runtimes that were deleted or disabled in DB
    for (const [slotId, rt] of Array.from(this.runtimes.entries())) {
      const row = rowById.get(slotId);
      if (!row || !row.enabled) {
        await this.stopSlot(slotId).catch(() => {});
        continue;
      }
      const launchedProxy = rt._launchedProxyUrl || "";
      rt.name = String(row.name || slotId);
      rt.description = String(row.description || "");
      rt.profileDir = String(row.profile_dir || rt.profileDir);
      rt.proxyOverride = String(row.proxy_override || "");
      rt.enabled = Boolean(row.enabled);
      const nextProxy = rt.getProxyUrl();

      // If proxy changed (global OR slot override) while browser is running and not login-locked, recycle browser so new proxy takes effect immediately
      if (launchedProxy && launchedProxy !== nextProxy && rt.context && !this.loginLocks.has(slotId)) {
        await this.withLifecycleLock(slotId, async () => {
          if (!this.loginLocks.has(slotId)) {
            await rt._closeBrowserOnly({ reclaimLock: !rt._usesSharedBrowser, saveState: true });
          }
        }).catch(() => {});
      }
    }
    if (this.sharedBrowserMode) {
      await this._closeUnusedSharedBrowsers().catch(() => {});
    }

    return {
      ok: true,
      slotIds: rows.map((r) => r.id),
      reloadedCount: rows.length,
    };
  }

  async shutdownAll() {
    this._shuttingDown = true;
    if (this._idleTimer) {
      clearInterval(this._idleTimer);
      this._idleTimer = null;
    }
    if (this._localSyncTimer) {
      clearInterval(this._localSyncTimer);
      this._localSyncTimer = null;
    }
    if (this._scheduledDispatchTimer) {
      clearInterval(this._scheduledDispatchTimer);
      this._scheduledDispatchTimer = null;
    }
    const slotIds = new Set(this.runtimes.keys());
    try {
      const rows = this.db.prepare("SELECT id FROM gemini_slots").all();
      for (const r of rows) {
        if (r?.id) slotIds.add(r.id);
      }
    } catch {}

    let stoppedCount = 0;
    for (const slotId of slotIds) {
      await this.withLifecycleLock(slotId, async () => {
        const rt = this.runtimes.get(slotId);
        if (rt) {
          await rt.close({ dispose: true, reclaimLock: true });
          this.runtimes.delete(slotId);
          stoppedCount += 1;
        } else {
          try {
            await this.taskBrowser.disposeTaskBrowser(slotId);
          } catch {}
          removeSlotCacheDir(this.cacheBaseDir, slotId);
        }
      }).catch(() => {});
    }

    this.runtimes.clear();
    this.loginLocks.clear();
    this._cidOwners.clear();
    this._requestOwners.clear();

    for (const [, browser] of Array.from(this._sharedBrowsers.entries())) {
      await browser.close?.().catch(() => {});
    }
    this._sharedBrowsers.clear();
    this._sharedBrowserLaunches.clear();

    return {
      ok: true,
      stoppedCount,
    };
  }

  async syncSlotLocalTextCache(slotId, { maxConvs = 2, includeList = true } = {}) {
    if (this._shuttingDown || !this.localTextCache?.enabled) return { ok: false, skipped: true };
    const sid = String(slotId ?? "").trim();
    if (!sid || this._localSyncRunning.has(sid) || this.loginLocks.has(sid)) {
      return { ok: false, skipped: true };
    }
    const rt = this.runtimes.get(sid);
    if (!rt || rt.disposed || !rt.context || !rt.page || rt._isPageClosed()) {
      return { ok: false, skipped: true };
    }
    if (!rt.lastHealth?.googleSignedIn || rt.busy || rt.queueDepth > 0 || rt.isLoginLocked() || rt.getTaskLease()) {
      return { ok: false, skipped: true };
    }

    this._localSyncRunning.add(sid);
    let syncedConvs = 0;
    try {
      let listRes = null;
      if (includeList) {
        listRes = await this.modules.conversations.listConversations(rt, { limit: 40 }).catch(() => null);
        if (listRes && Array.isArray(listRes.items)) {
          this.localTextCache.saveConversationList(sid, listRes);
          if (typeof this.onLocalListSynced === "function") {
            try {
              this.onLocalListSynced(sid);
            } catch {}
          }
        }
      }

      const isIdleLongEnough = this.nowFn() - (rt.lastActivityAt || 0) >= 45_000;
      if (
        maxConvs > 0 &&
        isIdleLongEnough &&
        !this._shuttingDown &&
        !rt.busy &&
        rt.queueDepth === 0 &&
        !rt.isLoginLocked() &&
        !rt.getTaskLease()
      ) {
        // Prioritize owned cids from user_conversations ordered by most recently updated
        let ownedRows = [];
        try {
          ownedRows = this.db
            .prepare("SELECT cid, user_id FROM user_conversations WHERE slot_id = ? ORDER BY updated_at DESC LIMIT 20")
            .all(sid);
        } catch {}
        const ownerByCid = new Map(ownedRows.map((r) => [normalizeCid(r.cid), String(r.user_id || "")]));
        const candidateCids = ownedRows.map((r) => normalizeCid(r.cid)).filter(Boolean);
        const needSync = this.localTextCache.getCachedCidsNeedingSync(sid, candidateCids, {
          staleAfterMs: 15 * 60_000,
          maxCount: maxConvs,
        });

        for (const cid of needSync) {
          if (this._shuttingDown || rt.busy || rt.queueDepth > 0 || rt.isLoginLocked() || rt.getTaskLease()) {
            break;
          }
          const uid = ownerByCid.get(cid) || "";
          if (!uid) continue;
          const conv = await this.modules.conversations
            .getConversation(rt, { userId: uid, cid, force: true })
            .catch(() => null);
          if (
            conv &&
            !conv.isTemporary &&
            !conv.isUpstreamGenerating &&
            !conv.taskMeta?.pendingConfirmation &&
            Array.isArray(conv.turns) &&
            conv.turns.length > 0
          ) {
            const mediaUrls = getConversationMediaUrls(rt, cid);
            this.localTextCache.saveConversationText(sid, cid, {
              userId: uid,
              title: conv.title || "",
              turns: conv.turns,
              taskMeta: conv.taskMeta || null,
              model: conv.model || "",
              mode: conv.mode || "",
              mediaUrlMap: mediaUrls,
            });
            syncedConvs += 1;
            // Gentle pacing between background sync page reads to avoid triggering upstream anti-abuse bursts
            if (syncedConvs < needSync.length) {
              await new Promise((r) => setTimeout(r, 1500));
            }
          }
        }
      }
      return { ok: true, syncedConvs };
    } finally {
      this._localSyncRunning.delete(sid);
    }
  }

  async _runPeriodicLocalTextSync() {
    if (this._shuttingDown || !this.localTextCache?.enabled) return;
    for (const [slotId] of Array.from(this.runtimes.entries())) {
      if (this._shuttingDown) break;
      await this.syncSlotLocalTextCache(slotId, { maxConvs: 2, includeList: true }).catch(() => {});
      // Also check whether Google's cloud scheduler delivered new runs for any user-owned tasks on this slot
      const hasOwnedTasks = (() => {
        if (!this.db || typeof this.db.prepare !== "function") return false;
        try {
          const r = this.db
            .prepare("SELECT COUNT(*) AS cnt FROM user_scheduled_tasks WHERE slot_id = ? AND status = 'active'")
            .get(slotId);
          return Number(r?.cnt || 0) > 0;
        } catch {
          return false;
        }
      })();
      if (hasOwnedTasks && !this._shuttingDown) {
        await this.syncSlotScheduledTasks(slotId).catch(() => {});
      }
    }
  }

  async warmUpEnabledSlots() {
    const rows = this.db.prepare("SELECT * FROM gemini_slots WHERE enabled = 1 ORDER BY created_at ASC").all();
    const results = [];
    for (const row of rows) {
      if (this._shuttingDown || this.loginLocks.has(row.id)) continue;
      // 2C2G Shared-Browser Mode: only pre-warm slots that ALREADY have a persisted storage-state.json
      // so logged-in slots answer immediately while unlogged slots consume zero RAM!
      if (this.sharedBrowserMode && !this._hasCustomLauncher) {
        const statePath = resolveSlotStorageStatePath(row.profile_dir);
        if (!isValidStorageStateFile(statePath)) {
          results.push({ slotId: row.id, ok: true, skippedUnlogged: true });
          continue;
        }
      }
      try {
        const rt = this.getSlotRuntime(row.id);
        await rt.ensureReady();
        const health = await rt.checkHealth({ force: true });
        // Pre-warm models & sidebar conversations right after boot so first visitor loads in <20ms
        await rt.getModels({ force: false }).catch(() => {});
        const listRes = await this.modules.conversations.listConversations(rt, { limit: 40 }).catch(() => null);
        if (this.localTextCache?.enabled && listRes && Array.isArray(listRes.items)) {
          this.localTextCache.saveConversationList(row.id, listRes);
          // Background pre-sync top 2 recent conversations gently without burst-triggering upstream rate limits
          if (health?.googleSignedIn) {
            setTimeout(() => {
              void this.syncSlotLocalTextCache(row.id, { maxConvs: 2, includeList: false }).catch(() => {});
            }, 4000).unref?.();
          }
        }
        results.push({ slotId: row.id, ok: true, health });
      } catch (err) {
        results.push({ slotId: row.id, ok: false, error: classifySlotError(err).adminMessage });
      }
    }
    return results;
  }

  async getSlotStatus(slotId, { force = false, signal = null } = {}) {
    const rt = this.getSlotRuntime(slotId, { allowDuringLogin: true, createIfMissing: true });
    return await rt.checkHealth({ force, signal });
  }

  async getSlotModels(slotId, { force = false, signal = null } = {}) {
    const rt = this.getSlotRuntime(slotId, { allowDuringLogin: true, createIfMissing: true });
    return await rt.getModels({ force, signal });
  }

  getSlotSummary(row) {
    const rt = this.runtimes.get(row.id);
    if (rt && !rt.disposed) {
      return {
        ...row,
        ...rt.getStatusSnapshot(),
      };
    }
    return {
      ...row,
      slotId: row.id,
      enabled: Boolean(row.enabled),
      loginLocked: this.loginLocks.has(row.id),
      loginInProgress: this.loginLocks.has(row.id),
      effectiveProxy: maskProxyUrl(
        normalizeProxyUrl(
          row.proxy_override || this.configStore.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL)
        )
      ),
      health: { online: false, googleSignedIn: false, taskModeAvailable: false },
    };
  }
}

export function createSlotPool(options = {}) {
  return new SlotPoolManager(options);
}

export const slotPool = new SlotPoolManager();
