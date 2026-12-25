import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { execFile, spawn } from "node:child_process";
import { chromium } from "playwright";
import { createX11FocusLock } from "./x11-native-input.mjs";
import { db as defaultDb, ensureIsolationSchema, healLegacyAccountTierRows, isConversationTombstoned, getConversationTombstone, getConfig as defaultGetConfig, setConfig as defaultSetConfig, getAllConfig as defaultGetAllConfig } from "./db.mjs";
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
  isGeneratedFileContentType,
  isGeneratedFileDownloadUrl,
} from "./document-files.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  RELAY_ERROR_CODES,
  canonicalGoogleMediaUrlKey,
  createRelayError,
  isAllowedGoogleUrl,
  signMediaToken as relaySignMediaToken,
  verifyMediaToken as relayVerifyMediaToken,
} from "./relay-provider.mjs";
import {
  invalidateConversationCache,
  purgeConversationRuntimeState,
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
import { hasTaskTurnSignals } from "./task-policy.mjs";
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
  getImagesStudio,
  generateStudioImage,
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
} from "./slot-workspace-features.mjs";
import {
  detectTaskToggleInPage,
  mergeTaskCapability,
  normalizeTaskPolicy,
  DEFAULT_TASK_MODE_POLICY,
  DEFAULT_TASK_TAKEOVER_POLICY,
} from "./task-policy.mjs";
import { disposeTaskBrowser, forceReleaseTaskForSlot } from "./slot-task-browser.mjs";
import {
  AUTHORITATIVE_TIER_SOURCE,
  accountTierLabel,
  coerceModelForTier,
  filterModelsForTier,
  isAuthoritativeTierSource,
  modelsForTier,
  normalizeAccountTier,
  parseUsagePageTier,
  readVerifiedTierFromRow,
  sortSlotsByTier,
} from "./model-tier.mjs";
import { hasUserSlotsTable, isAllowed as isUserSlotAllowed } from "./user-slots.mjs";
import { quotaFromSnapshot, readQuotaInPage } from "./slot-quota.mjs";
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
 *   immediate AbortSignal dequeue cancellation.
 * - Unified 8-enum error classification mapper that redacts stacks, paths, and credentials.
 */

export const GEMINI_APP_URL = "https://gemini.google.com/app";
export const DEFAULT_COOKIE_SNAPSHOT_TTL_MS = 60_000;
export const DEFAULT_HEALTH_CACHE_TTL_MS = 60_000;
export const DEFAULT_MODELS_CACHE_TTL_MS = 5 * 60_000;
export const DEFAULT_POST_LOGIN_TIER_PROBE_DELAY_MS = 2_000;
export const DEFAULT_MAX_SLOT_QUEUE = 30;
export const MAX_TEMP_SESSION_IDS = 256;
export const MAX_OWNERSHIP_ENTRIES = 2000;
export const SLOT_ERROR_CODES = RELAY_ERROR_CODES;

function normalizeGoogleAccountIdentity(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "not signed in" || s === "google account active") return "";
  const email = s.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  return email ? email[0].toLowerCase() : s;
}

function hashGoogleAccountIdentity(raw) {
  const norm = normalizeGoogleAccountIdentity(raw);
  if (!norm) return "";
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

function isTaskConversationItem(it) {
  if (!it || typeof it !== "object") return false;
  if (String(it.mode || "").trim().toLowerCase() === "task") return true;
  if (it.hasTask === true) return true;
  if (typeof it.url === "string" && /\/agent\//i.test(it.url)) return true;
  return false;
}

/**
 * Compute cycle-free monotonic chronological sort keys (`_sortTs`, `_sortSubGroup`)
 * across Chat threads (which carry per-slot `upstreamRank` from MaZiqc), Task threads
 * (`/agent/<cid>`, never listed by MaZiqc), unassigned upstream chats (`updatedAt: 0`),
 * and multi-slot account history.
 *
 * Within each slot:
 * - Ranked non-Task chats keep their strict `upstreamRank` order even when legacy
 *   timestamps are poisoned (clamped monotonically via suffixMax + running min),
 *   and unassigned chats (`updatedAt: 0`) inherit the successor timestamp so they stay
 *   at their true position without sinking.
 * - Task threads and post-sync local sends use their true wall-clock `updatedAt`,
 *   so Chat and Task interleave cleanly in one unified chronological list.
 */
export function prepareConversationsForChronologicalSort(items) {
  if (!Array.isArray(items) || items.length === 0) return items;
  const rankOf = (it) =>
    it?.upstreamRank === null || it?.upstreamRank === undefined || it?.upstreamRank === ""
      ? null
      : Number.isFinite(Number(it.upstreamRank))
        ? Number(it.upstreamRank)
        : null;

  const nonEmptySlots = new Set();
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const rawKey = String(it.originSlotId || it.slotId || "").trim();
    if (rawKey) nonEmptySlots.add(rawKey);
  }
  const singleSlotFallback = nonEmptySlots.size === 1 ? Array.from(nonEmptySlots)[0] : "__default__";

  const bySlot = new Map();
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const key = String(it.originSlotId || it.slotId || "").trim() || singleSlotFallback;
    if (!bySlot.has(key)) bySlot.set(key, []);
    bySlot.get(key).push(it);
  }

  for (const slotItems of bySlot.values()) {
    const ranked = [];
    const syncedOutUnranked = [];
    const chronological = [];

    for (const it of slotItems) {
      const updatedAt = Number(it.updatedAt) || 0;
      const syncedAt = Number(it.upstreamRankSyncedAt) || 0;
      const isTask = isTaskConversationItem(it);
      const rank = rankOf(it);
      const isPostSyncSend = updatedAt > 0 && updatedAt > syncedAt;

      if (isTask || isPostSyncSend) {
        chronological.push({ it, updatedAt, isPostSyncSend, isTask });
      } else if (rank !== null) {
        ranked.push({ it, rank, updatedAt });
      } else if (syncedAt > 0) {
        syncedOutUnranked.push({ it, updatedAt });
      } else {
        chronological.push({ it, updatedAt, isPostSyncSend: false, isTask: false });
      }
    }

    ranked.sort((a, b) => a.rank - b.rank);
    const n = ranked.length;
    const suffixMax = new Array(n).fill(0);
    for (let k = n - 1; k >= 0; k -= 1) {
      const raw = ranked[k].updatedAt;
      suffixMax[k] = k === n - 1 ? raw : Math.max(raw, suffixMax[k + 1]);
    }

    let prevEff = null;
    for (let k = 0; k < n; k += 1) {
      const raw = ranked[k].updatedAt;
      const cand = raw > 0 ? raw : suffixMax[k];
      const eff = prevEff !== null ? Math.min(cand, prevEff) : cand;
      prevEff = eff;
      ranked[k].it._sortTs = eff;
      ranked[k].it._sortSubGroup = 1;
    }
    const lastRankedEff = prevEff;

    for (const entry of syncedOutUnranked) {
      const raw = entry.updatedAt;
      entry.it._sortTs = lastRankedEff !== null ? Math.min(raw, lastRankedEff) : raw;
      entry.it._sortSubGroup = 2;
    }

    for (const entry of chronological) {
      entry.it._sortTs = entry.updatedAt;
      entry.it._sortSubGroup = entry.isTask ? 1 : (entry.isPostSyncSend ? 0 : 1);
    }
  }

  return items;
}

/**
 * Sidebar chronological order. When prepared via `prepareConversationsForChronologicalSort`,
 * compares monotonic `_sortTs` first for cycle-free chronological interleaving across
 * Chat, Task, and all slots. When called standalone (e.g. unit tests), falls back to the
 * direct comparator with chronological Task/cross-slot interleaving.
 */
export function compareConversationOrder(a, b) {
  const rankOf = (it) =>
    it?.upstreamRank === null || it?.upstreamRank === undefined || it?.upstreamRank === ""
      ? null
      : Number.isFinite(Number(it.upstreamRank))
        ? Number(it.upstreamRank)
        : null;
  const aUpdated = Number(a?.updatedAt) || 0;
  const bUpdated = Number(b?.updatedAt) || 0;

  if (Number.isFinite(a?._sortTs) && Number.isFinite(b?._sortTs)) {
    if (a._sortTs !== b._sortTs && (a._sortTs > 0 || b._sortTs > 0)) {
      return b._sortTs - a._sortTs;
    }
    const sa = Number.isFinite(a._sortSubGroup) ? a._sortSubGroup : 1;
    const sb = Number.isFinite(b._sortSubGroup) ? b._sortSubGroup : 1;
    if (sa !== sb) return sa - sb;
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== null && rb !== null && ra !== rb) return ra - rb;
    if (ra !== null && rb === null) return -1;
    if (ra === null && rb !== null) return 1;
    if (aUpdated !== bUpdated) return bUpdated - aUpdated;
    return String(a?.cid || "").localeCompare(String(b?.cid || ""));
  }

  // Standalone comparator fallback
  const aIsTask = isTaskConversationItem(a);
  const bIsTask = isTaskConversationItem(b);
  if ((aIsTask || bIsTask) && aUpdated > 0 && bUpdated > 0) {
    if (aUpdated !== bUpdated) return bUpdated - aUpdated;
  }
  const aOrigin = String(a?.originSlotId || a?.slotId || "");
  const bOrigin = String(b?.originSlotId || b?.slotId || "");
  if (aOrigin && bOrigin && aOrigin !== bOrigin && aUpdated && bUpdated) {
    return bUpdated - aUpdated;
  }
  const groupOf = (it) => {
    const updatedAt = Number(it?.updatedAt) || 0;
    const syncedAt = Number(it?.upstreamRankSyncedAt) || 0;
    if (updatedAt > 0 && updatedAt > syncedAt) return 0; // newer local send
    return rankOf(it) !== null ? 1 : 2;
  };
  const ga = groupOf(a);
  const gb = groupOf(b);
  if (ga !== gb) return ga - gb;
  if (ga === 1) {
    const rankDiff = rankOf(a) - rankOf(b);
    if (rankDiff !== 0) return rankDiff;
  }
  return bUpdated - aUpdated;
}

/**
 * Outer slot-operation deadline that the running task can extend.
 * Inner streaming loops lift their own deadline when plain chat turns
 * into observed video/music/research (600s) or after pre-stream setup
 * (navigation/attachment upload); without this hook the fixed outer
 * 180s timer killed those generations mid-flight. extendTimeout(ms)
 * guarantees at least `ms` remaining from now (capped at 65 minutes).
 */
export function createExtendableDeadline(timeoutMs, onTimeout) {
  const base = Number(timeoutMs);
  let timer = null;
  let timedOut = false;
  let cleared = false;
  let deadlineAt = Number.isFinite(base) && base > 0 ? Date.now() + base : 0;
  let rejectFn = null;
  const promise = new Promise((_, reject) => {
    rejectFn = reject;
  });
  // Avoid unhandled rejection when the task wins and nobody races us.
  promise.catch(() => {});
  const arm = () => {
    if (cleared || timedOut || !deadlineAt) return;
    if (timer) clearTimeout(timer);
    const remaining = Math.max(0, deadlineAt - Date.now());
    timer = setTimeout(() => {
      timedOut = true;
      try {
        onTimeout?.();
      } catch {}
      const totalSec = Math.round((Number(timeoutMs) || remaining) / 1000);
      rejectFn(
        createSlotError(504, "UPSTREAM_TIMEOUT", `Slot operation timed out (${totalSec}s)`)
      );
    }, remaining);
    timer.unref?.();
  };
  arm();
  return {
    promise,
    get timedOut() {
      return timedOut;
    },
    extendTimeout(ms) {
      const want = Number(ms);
      if (cleared || timedOut || !Number.isFinite(want) || want <= 0) return false;
      const capped = Math.min(want, 65 * 60_000);
      const candidate = Date.now() + capped;
      if (candidate <= deadlineAt) return false;
      deadlineAt = candidate;
      arm();
      return true;
    },
    clear() {
      cleared = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

const KNOWN_ERROR_CODES = new Set([...SLOT_ERROR_CODES, "SLOT_SELECTION_REQUIRED"]);

export const DEFAULT_THINKING_LEVELS = Object.freeze([
  { id: "fast", label: "Low", labelEn: "Low", subtitle: "Fast and efficient" },
  { id: "balanced", label: "Medium", labelEn: "Medium", subtitle: "Balanced depth" },
  { id: "deep", label: "High", labelEn: "High", subtitle: "Extra thorough" },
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
  ATTACHMENT_EXPIRED: 410,
  UPSTREAM_TIMEOUT: 504,
  UPSTREAM_BUSY: 503,
  UNSUPPORTED_FILE: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  SHARED_SLOT_ADMIN_ONLY: 403,
  SLOT_SELECTION_REQUIRED: 409,
  TASK_TOGGLE_UNVERIFIED: 502,
  SLOT_QUOTA_EXHAUSTED: 429,
});

const USER_FRIENDLY_ERROR_MESSAGES = Object.freeze({
  PROXY_10808_ERROR: "The service channel is temporarily unavailable. Please try again later.",
  SLOT_AUTH_EXPIRED: "The bound account's sign-in has expired. Please ask an administrator to verify it again.",
  MEDIA_TOKEN_EXPIRED: "The media link has expired. Fetching it again…",
  ATTACHMENT_EXPIRED:
    "This uploaded document's 30-day server cache expired and official Gemini does not retain downloadable document copies.",
  UPSTREAM_TIMEOUT: "This response timed out. Click to retry.",
  UPSTREAM_BUSY: "The upstream service is busy. Please try again later.",
  UNSUPPORTED_FILE: "This file format is not supported or exceeds the current limit. Please choose another file and try again.",
  FORBIDDEN: "This account does not have permission to perform this action.",
  NOT_FOUND: "The requested content was not found. It may have been deleted.",
  SHARED_SLOT_ADMIN_ONLY: "This shared-account setting can only be changed by an administrator.",
  SLOT_SELECTION_REQUIRED: "Please choose a workspace to continue.",
  TASK_TOGGLE_UNVERIFIED: "Couldn't switch Gemini to Task, so nothing was sent. Please retry.",
  SLOT_QUOTA_EXHAUSTED: "This workspace has reached its usage quota. Switch or retry on your active workspace.",
});

const ADMIN_FRIENDLY_ERROR_MESSAGES = Object.freeze({
  PROXY_10808_ERROR: "The local 10808 relay channel is not connected. Ask an administrator to check the proxy service.",
  SLOT_AUTH_EXPIRED: "The bound account's sign-in has expired. Please ask an administrator to verify it again.",
  MEDIA_TOKEN_EXPIRED: "The media link has expired. Fetching it again…",
  ATTACHMENT_EXPIRED:
    "This uploaded document's 30-day server cache expired and official Gemini does not retain downloadable document copies.",
  UPSTREAM_TIMEOUT: "This response timed out. Click to retry.",
  UPSTREAM_BUSY: "The upstream service is busy. Please try again later.",
  UNSUPPORTED_FILE: "This file format is not supported or exceeds the current limit. Please choose another file and try again.",
  FORBIDDEN: "This account does not have permission to perform this action.",
  NOT_FOUND: "The requested content was not found. It may have been deleted.",
  SHARED_SLOT_ADMIN_ONLY: "This shared-account setting can only be changed by an administrator.",
  SLOT_SELECTION_REQUIRED: "Please choose a workspace to continue.",
  TASK_TOGGLE_UNVERIFIED: "Couldn't switch Gemini to Task, so nothing was sent. Please retry.",
  SLOT_QUOTA_EXHAUSTED: "This workspace has reached its usage quota. Switch or retry on your active workspace.",
});

function createAbortError(reason = "REQUEST_ABORTED") {
  if (reason instanceof Error && (reason.name === "AbortError" || reason.code === "ABORT_ERR")) {
    if (!Number.isInteger(reason.status)) reason.status = 499;
    return reason;
  }
  const err = new Error(typeof reason === "string" && reason ? reason : "Request cancelled");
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
  return process.env.DATA_DIR || path.resolve(__dirname, "../../data");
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
    lower.includes("media link has expired") ||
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
    lower.includes("sign-in has expired") ||
    lower.includes("session has expired") ||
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
    lower.includes("file format is not supported") ||
    lower.includes("exceeds the current limit") ||
    (lower.includes("exceeds the") && lower.includes("limit")) ||
    lower.includes("inlinefiles transfer has been removed") ||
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
    lower.includes("does not have permission") ||
    lower.includes("no permission") ||
    lower.includes("not authorized") ||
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
    lower.includes("does not exist") ||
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
    /google\.com\/sorry|captcha|too many requests|rate.?limit|busy|locked|takeover|remote sign-in verification|queue is busy|队列繁忙|远程登录验证|接管/i.test(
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

  // Keep safe domain-authored messages from known contract errors, never leaking raw stacks/secrets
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
  if (err && typeof err.reason === "string" && err.reason) {
    body.reason = err.reason;
  }
  if (err && (err.retryMode === "fetch" || err.retryMode === "generate")) {
    body.retryMode = err.retryMode;
    if (err.cid) body.cid = String(err.cid);
    if (Number.isInteger(err.turnIndex)) body.turnIndex = err.turnIndex;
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

// ---------------------------------------------------------------------------
// Node-side blob: -> Google HTTPS media binding (image/video/audio).
// Native X11 Chrome is kept pristine (no JS prototype tampering), so when the
// upstream player renders generated media from a blob: URL we bind it back to
// the Google HTTPS response observed on the same page by content-type,
// content-length / content-range total, recency, and page identity.
// ---------------------------------------------------------------------------

const BLOB_MEDIA_LOG_THROTTLE_MS = 30_000;
const blobMediaLogLastAtBySignature = new Map();
export function logBlobMediaOutcome(scope, detail) {
  const signature = `${scope}|${detail}`;
  const now = Date.now();
  if (now - (blobMediaLogLastAtBySignature.get(signature) || 0) < BLOB_MEDIA_LOG_THROTTLE_MS) return;
  blobMediaLogLastAtBySignature.set(signature, now);
  if (blobMediaLogLastAtBySignature.size > 128) {
    blobMediaLogLastAtBySignature.delete(blobMediaLogLastAtBySignature.keys().next().value);
  }
  console.warn(`[media] ${scope} ${detail}`);
}

export function mediaKindFromContentType(ct) {
  const clean = String(ct || "").split(";")[0].trim().toLowerCase();
  if (clean.startsWith("image/")) return "image";
  if (clean.startsWith("video/")) return "video";
  if (clean.startsWith("audio/")) return "audio";
  return "";
}

export { isGeneratedFileContentType, isGeneratedFileDownloadUrl };

export function mediaKindFromUrlExtension(rawUrl) {
  const m = String(rawUrl || "").match(
    /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|aac)(?:[?#]|$)/i
  );
  if (!m) return "";
  const ext = m[1].toLowerCase();
  if (["mp4", "webm", "mov", "m4v"].includes(ext)) return "video";
  if (["mp3", "wav", "ogg", "m4a", "flac", "aac"].includes(ext)) return "audio";
  return "image";
}

// Classify an upstream HTTPS response as recordable generated media.
// Returns { kind, isGenPath } or null. Avatars/icons/UI chrome are excluded;
// generated-path and video/audio responses are always recordable, plain
// images are recorded regardless of size (exact ct+cl matching guards binds).
export function classifyGoogleMediaResponse({ url = "", ct = "", cl = 0, contentDisposition = "" } = {}) {
  const cleanCt = String(ct || "").split(";")[0].trim().toLowerCase();
  const disposition = String(contentDisposition || "").toLowerCase();
  const isAttachment = disposition.includes("attachment");
  const isGenPath = /\/(?:rd-gg|rd-gg-dl|gg|gg-dl)\//i.test(String(url || ""));
  const isFilePath = isGeneratedFileDownloadUrl(url);
  let kind = mediaKindFromContentType(cleanCt);
  if (!kind && (cleanCt === "application/octet-stream" || cleanCt === "binary/octet-stream")) {
    // Generated video/audio is sometimes served as octet-stream; only trust
    // it on a generated-media path or with a media file extension.
    kind = mediaKindFromUrlExtension(url);
    if (!kind && (isAttachment || isFilePath)) kind = "file";
    if (!kind) return null;
  }
  if (!kind) {
    // Generated files: explicit attachment (any type incl. .html/.json),
    // a generated-file download path with a non-HTML/non-RPC payload, or a
    // known document/archive/data MIME type.
    if (isAttachment) {
      kind = "file";
    } else if (
      isFilePath &&
      cleanCt &&
      cleanCt !== "text/html" &&
      !/json-rpc|batchexecute/i.test(String(url || ""))
    ) {
      kind = "file";
    } else if (isGeneratedFileContentType(cleanCt)) {
      kind = "file";
    } else {
      return null;
    }
  }
  if (kind === "image") {
    const isAvatarOrIcon =
      /\/(?:a|ogw)\//i.test(url) ||
      /favicon|sprite|avatar|profile/i.test(url) ||
      /=s(?:16|24|32|36|40|48|64|72|96)(?:-|$)/i.test(url);
    if (isAvatarOrIcon) return null;
  }
  return { kind, isGenPath: isGenPath || isFilePath, cl: Number(cl) || 0 };
}

export function parseContentRangeTotal(rawContentRange) {
  const m = String(rawContentRange || "").match(/^bytes\s+\d+-\d+\/(\d+)$/i);
  if (!m) return 0;
  const total = Number(m[1]);
  return Number.isSafeInteger(total) && total > 0 ? total : 0;
}

// Pick the recent upstream media entry a blob: response most likely came from.
// Preference order: unused + same page + exact ct/length, unused + exact,
// exact (already used, e.g. re-render), then most recent unused same-kind
// generated media on the same page (covers chunked/range responses whose
// content-length is a chunk size, not the file size).
export function matchRecentGoogleMediaForBlob(
  recent,
  { ct = "", cl = 0, total = 0, page = null, now = Date.now() } = {}
) {
  if (!Array.isArray(recent) || recent.length === 0) return null;
  const cleanCt = String(ct || "").split(";")[0].trim().toLowerCase();
  const kind =
    mediaKindFromContentType(cleanCt) ||
    (isGeneratedFileContentType(cleanCt) ||
    (cleanCt.startsWith("application/") && !cleanCt.includes("javascript")) ||
    (cleanCt.startsWith("text/") && cleanCt !== "text/javascript" && cleanCt !== "text/html")
      ? "file"
      : "");
  const fresh = recent.filter(
    (item) => item && item.isKnownUserAttachment !== true && now - (item.recordedAt || 0) <= 120_000
  );
  const kindMatches = (item) => !kind || !item.kind || item.kind === kind;
  const lengthMatches = (item) => {
    const itemLen = Number(item.total || item.cl) || 0;
    if (total > 0 && itemLen > 0) return itemLen === total;
    if (cl > 0 && itemLen > 0) return itemLen === cl;
    return false;
  };
  const ctMatches = (item) => !cleanCt || !item.ct || item.ct === cleanCt;
  const exact = (item) => kindMatches(item) && ctMatches(item) && lengthMatches(item);
  const notDirectImgThumb = (item) => !item.isDirectImgTag && !item.isFifeResizedThumb;

  if (cl > 0 || total > 0) {
    // Strict page isolation: when the caller's page is known, never bind a
    // blob to media recorded on another tab/user's page. Prefer fetch/xhr
    // responses over direct <img> tag / resized thumbnail loads.
    const pageOk = (item) => !page || item.page === page;
    const matched =
      fresh.find((item) => item.usedCount === 0 && pageOk(item) && notDirectImgThumb(item) && exact(item)) ||
      fresh.find((item) => pageOk(item) && notDirectImgThumb(item) && exact(item)) ||
      fresh.find((item) => item.usedCount === 0 && pageOk(item) && exact(item)) ||
      fresh.find((item) => pageOk(item) && exact(item)) ||
      null;
    if (matched) return matched;
  }
  // Fallback: most recent unused generated media of the same kind, same page
  // when page identity is known. Images NEVER heuristically bind to direct
  // <img> tag loads or FIFE-resized user-upload thumbnails (e.g. <user-query>).
  for (let idx = fresh.length - 1; idx >= 0; idx -= 1) {
    const item = fresh[idx];
    if (now - item.recordedAt > 60_000) continue;
    if (item.usedCount > 0) continue;
    if (!kindMatches(item)) continue;
    if (kind === "image" && (!item.isGenPath || item.isDirectImgTag || item.isFifeResizedThumb)) continue;
    if (page && item.page !== page) continue;
    return item;
  }
  return null;
}

export class GeminiSlotRuntime {
  constructor(slotRow, pool) {
    this.slotId = String(slotRow.id).trim();
    this.name = String(slotRow.name || this.slotId);
    this.description = String(slotRow.description || "");
    this.profileDir = String(slotRow.profile_dir || "");
    this.proxyOverride = String(slotRow.proxy_override || "");
    this.taskModePolicy = normalizeTaskPolicy(slotRow.task_mode_policy, DEFAULT_TASK_MODE_POLICY);
    this.taskTakeoverPolicy = normalizeTaskPolicy(
      slotRow.task_takeover_policy,
      DEFAULT_TASK_TAKEOVER_POLICY,
    );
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
    this._knownTaskCids = new Set();
    this._nativeDownloadDir = "";

    // 60-second in-memory Google cookie snapshot for lock-free concurrent M01 media/upload relays
    this._cookieSnapshot = {
      cookies: [],
      fetchedAt: 0,
      refreshing: null,
    };

    // Active abort controllers keyed by requestId
    this._abortControllers = new Map();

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
    // Bounded dedicated Task-browser tabs (max enforced by the controller).
    this._dedicatedTaskPages = new Map();
    this._taskBrowserPinnedPages = new Set();
    this._cidSerialChains = new Map();
    this._tabPoolWaiters = [];

    // Zero-tampering Node-side blob: -> Google HTTPS media mapper (generated image/video/audio)
    this._recentGoogleMedia = [];
    this._blobMediaMap = new Map();
    this._knownUserAttachmentUrlKeys = new Set();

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
    const verifiedTier = readVerifiedTierFromRow(slotRow);
    this._tierState = {
      tier: verifiedTier,
      source: verifiedTier ? AUTHORITATIVE_TIER_SOURCE : "",
      raw: verifiedTier ? String(slotRow.account_tier_raw || "").trim().slice(0, 120) : "",
      updatedAt: verifiedTier ? Number(slotRow.account_tier_updated_at || 0) || 0 : 0,
      accountHash: verifiedTier ? String(slotRow.account_tier_account || "").trim() : "",
    };
    this._lastUsageProbeAt = 0;
    this.cachedGoogleProfile = {
      displayName: "",
      avatarUrl: "",
      taskModeAvailable: false,
    };
    this._lastQuota = null;
    this._quota = null;
    this._quotaAt = 0;
    this._quotaStatus = "";
    this._lastPostSendQuotaAt = 0;
    this._postSendQuotaTimer = null;
    if (slotRow.quota_json) {
      try {
        const parsedQuota = JSON.parse(String(slotRow.quota_json));
        if (parsedQuota && typeof parsedQuota === "object") {
          this._quota = parsedQuota;
          this._quotaAt = Number(slotRow.quota_fetched_at || 0) || (parsedQuota.fetchedAt ? Date.parse(parsedQuota.fetchedAt) || 0 : 0);
          this._quotaStatus = parsedQuota.supported === false ? "unsupported" : parsedQuota.fiveHour ? "ok" : "";
        }
      } catch {}
    }
    this._lastScrapedModels = null;
    this._lastScrapedModelsAt = 0;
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
      googleTier: accountTierLabel(verifiedTier),
      accountTier: verifiedTier,
      runningCids: [],
      taskModeAvailable: false,
      currentModel: "",
      availableModels: modelsForTier(verifiedTier),
      thinkingLevels: DEFAULT_THINKING_LEVELS,
      lastCheckedAt: null,
      error: null,
    };
  }

  // Subscription tier is determined strictly from gemini.google.com/usage
  // (single authoritative source = "usage", explicit unknown = "").
  _applyTaskEvidence(evidence) {
    this.cachedGoogleProfile.taskModeAvailable = mergeTaskCapability(
      this.cachedGoogleProfile.taskModeAvailable,
      evidence,
    );
    if (evidence && typeof evidence === "object") {
      if (evidence.available === true) {
        this.cachedGoogleProfile.taskModeNegative = false;
        this.cachedGoogleProfile.taskModeNegativeAt = 0;
        this._loggedZeroStateControls = false;
      } else if (evidence.conclusive === true) {
        this.cachedGoogleProfile.taskModeNegative = true;
        this.cachedGoogleProfile.taskModeNegativeAt = this.pool.nowFn();
        if (evidence.reason === "zero_state_no_task_toggle" && !this._loggedZeroStateControls) {
          this._loggedZeroStateControls = true;
          try {
            console.info("[task] zero_state_controls", {
              slotId: this.slotId,
              tier: this.getAccountTier(),
              currentModelText: String(evidence.currentModelText || ""),
              controls: Array.isArray(evidence.composerControls)
                ? evidence.composerControls.slice(0, 25)
                : [],
            });
          } catch {}
        }
      }
    }
    if (this.lastHealth && typeof this.lastHealth === "object") {
      this.lastHealth.taskModeAvailable = this.effectiveTaskModeAvailable();
      this.lastHealth.taskModeNegative =
        this.taskModePolicy !== "enabled" && Boolean(this.cachedGoogleProfile.taskModeNegative);
    }
  }

  // Effective capability for status/UI/send gating. Explicit admin
  // taskModePolicy === "enabled" affirms Task capability; "disabled"
  // always turns it off. Otherwise detected toggle wins, and Pro/Ultra
  // accounts are presumed Task-capable unless a conclusive chat-only /
  // upsell pill was seen. Send still strict-verifies the upstream toggle
  // and fails fast, so a wrong presumption never silently degrades to Chat.
  effectiveTaskModeAvailable(signedInOverride = null) {
    const signedIn = signedInOverride ?? this.lastHealth?.googleSignedIn;
    if (!signedIn || this.taskModePolicy === "disabled") return false;
    if (this.taskModePolicy === "enabled") return true;
    if (this.cachedGoogleProfile?.taskModeAvailable) return true;
    if (this.cachedGoogleProfile?.taskModeNegative) {
      // Conclusive-negative expires after 4h so one bad check cannot
      // block Task for good (plan/tier may change upstream).
      const at = Number(this.cachedGoogleProfile.taskModeNegativeAt) || 0;
      if (!at || this.pool.nowFn() - at < 4 * 60 * 60 * 1000) return false;
      this.cachedGoogleProfile.taskModeNegative = false;
      this.cachedGoogleProfile.taskModeNegativeAt = 0;
    }
    const tier = this.getAccountTier();
    return tier === "pro" || tier === "ultra";
  }

  _persistQuota(q, fetchedAtMs) {
    if (!q || typeof q !== "object") return;
    const payload = {
      supported: q.supported,
      fiveHour: q.fiveHour || null,
      weekly: q.weekly || null,
      blockedUntil: q.blockedUntil || null,
      fetchedAt: q.fetchedAt || new Date(fetchedAtMs).toISOString(),
      source: q.source || "dom",
    };
    try {
      this.pool?.db
        ?.prepare?.("UPDATE gemini_slots SET quota_json = ?, quota_fetched_at = ? WHERE id = ?")
        .run(JSON.stringify(payload), Number(fetchedAtMs) || this.pool.nowFn(), this.slotId);
    } catch {}
  }

  markQuotaStale() {
    this._quotaAt = 0;
    if (this._quota && typeof this._quota === "object") {
      this._quota = { ...this._quota, stale: true };
    }
  }

  schedulePostSendQuotaRefresh() {
    const now = this.pool.nowFn();
    if (this.disposed || this.pool?._shuttingDown || this.isLoginLocked()) return;
    if (this._postSendQuotaTimer) return;
    const minIntervalMs = 90_000;
    const elapsed = now - (this._lastPostSendQuotaAt || 0);
    const delayMs = elapsed >= minIntervalMs ? 1500 : Math.max(1500, minIntervalMs - elapsed);
    this._postSendQuotaTimer = setTimeout(() => {
      this._postSendQuotaTimer = null;
      if (this.disposed || this.pool?._shuttingDown || this.isLoginLocked()) return;
      if (this.busy || this.queueDepth > 0) return;
      this._lastPostSendQuotaAt = this.pool.nowFn();
      void this.getQuota({ refresh: true, allowColdLaunch: false }).catch(() => {});
    }, delayMs);
    this._postSendQuotaTimer.unref?.();
  }

  // On-demand quota + authoritative /usage tier probe: persisted in SQLite,
  // cached 60s, globally semaphore-limited, total 30s deadline covering tab
  // acquisition too, never main page.
  async getQuota({ refresh = false, allowColdLaunch = true, maxAgeMs = 60_000, timeoutMs = 30_000 } = {}) {
    const now = this.pool.nowFn();
    const ageLimit = Math.max(0, Number(maxAgeMs) || 60_000);
    const needsTierProbe = Boolean(
      refresh &&
      !this.getAccountTier() &&
      (!this._lastUsageProbeAt || now - this._lastUsageProbeAt >= ageLimit)
    );
    if (this._quota && !needsTierProbe && (!refresh || (this._quotaAt > 0 && now - this._quotaAt < ageLimit))) {
      return this._quota;
    }
    if (this._quotaInFlight) return this._quotaInFlight;
    if (!allowColdLaunch && (!this.context || this._isPageClosed())) {
      return this._quota || { supported: null, fiveHour: null, weekly: null, fetchedAt: null, stale: true, status: "pending" };
    }
    this._quotaInFlight = (async () => {
      const releasePermit = await this.pool._acquireQuotaPermit();
      const deadlineMs = Math.max(1000, Number(timeoutMs) || 30_000);
      let timer = null;
      try {
        const workPromise = (async () => {
          const snap = await this.runConcurrentPageTask(async (rt) => {
            await rt.page.goto("https://gemini.google.com/usage", { waitUntil: "domcontentloaded", timeout: Math.min(20000, deadlineMs) });
            if (typeof rt.page.waitForFunction === "function") {
              await rt.page
                .waitForFunction(
                  () => {
                    const txt = document.body?.innerText || "";
                    if (/\d{1,3}\s*%/.test(txt)) return true;
                    if (document.querySelectorAll('mat-progress-bar[aria-valuenow], [role="progressbar"][aria-valuenow]').length >= 2) return true;
                    return (
                      /usage\s+limits?|用量上限|用量限制|使用限额|使用上限/i.test(txt) &&
                      /your\s+plan(?:'s)?\s+limits|current\s+usage|weekly\s+limit|not\s+(?:available|tracked)|当前用量|每周限/i.test(txt)
                    );
                  },
                  { timeout: 6000 }
                )
                .catch(() => {});
              await rt.page.waitForTimeout?.(300);
            } else {
              await rt.page.waitForTimeout?.(300);
            }
            return rt.page.evaluate(readQuotaInPage);
          }, { timeoutMs: deadlineMs });
          return snap;
        })();
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("QUOTA_FETCH_TIMEOUT")), deadlineMs);
          timer.unref?.();
        });
        const snap = await Promise.race([workPromise, timeoutPromise]);
        const fetchedAtMs = this.pool.nowFn();
        this._lastUsageProbeAt = fetchedAtMs;
        const onUsagePage = !snap?.url || /gemini\.google\.com\/usage/i.test(String(snap.url));
        if (onUsagePage && snap) {
          const usageDetail = parseUsagePageTier(snap);
          if (usageDetail.tier) {
            this.setUsageTier(usageDetail.tier, { raw: usageDetail.raw });
          }
        }
        const q = quotaFromSnapshot(
          onUsagePage ? { ...(snap || {}), settled: true } : snap,
          fetchedAtMs
        );
        if (q) {
          this._quota = q;
          this._quotaAt = fetchedAtMs;
          this._quotaStatus = q.supported === false ? "unsupported" : "ok";
          this._persistQuota(q, fetchedAtMs);
          // Usage page only renders quota for a signed-in account: repair
          // any stale signed-out health (probe ran while page was /usage).
          if (q.supported !== false && this.lastHealth && !this.lastHealth.googleSignedIn) {
            this.lastHealth = {
              ...this.lastHealth,
              online: true,
              googleSignedIn: true,
              taskModeAvailable: this.effectiveTaskModeAvailable(true),
              error: null,
            };
            this.lastError = "";
          }
        } else {
          this._quotaStatus = "error";
        }
      } catch {
        this._quotaStatus = "error";
      } finally {
        if (timer) clearTimeout(timer);
        releasePermit();
      }
      if (this._quota) {
        const staleNow = this.pool.nowFn() - (this._quotaAt || 0) >= 5 * 60_000;
        return { ...this._quota, stale: Boolean(this._quota.stale || staleNow), status: this._quotaStatus || (this._quota.supported === false ? "unsupported" : "ok") };
      }
      return { supported: null, fiveHour: null, weekly: null, fetchedAt: null, stale: true, status: this._quotaStatus || "error" };
    })().finally(() => { this._quotaInFlight = null; });
    return this._quotaInFlight;
  }

  getAccountTier() {
    const st = this._tierState;
    if (!st || !isAuthoritativeTierSource(st.source)) return "";
    return normalizeAccountTier(st.tier);
  }

  getAccountTierSource() {
    const st = this._tierState;
    if (!st || !isAuthoritativeTierSource(st.source) || !normalizeAccountTier(st.tier)) return "";
    return AUTHORITATIVE_TIER_SOURCE;
  }

  _syncHealthTierDisplay(tier = this.getAccountTier()) {
    const clean = normalizeAccountTier(tier);
    if (this.lastHealth && typeof this.lastHealth === "object") {
      this.lastHealth.accountTier = clean;
      this.lastHealth.googleTier = accountTierLabel(clean);
      this.lastHealth.taskModeAvailable = this.effectiveTaskModeAvailable();
      this.lastHealth.availableModels = filterModelsForTier(this._lastScrapedModels || this.lastModels?.models, clean);
    }
    if (this.lastModels && typeof this.lastModels === "object") {
      const nextModels = filterModelsForTier(this._lastScrapedModels || this.lastModels.models, clean);
      this.lastModels = {
        ...this.lastModels,
        accountTier: clean,
        models: nextModels,
        activeModel: coerceModelForTier(this.lastModels.activeModel || "auto", clean),
      };
    }
  }

  _persistTierAccountHash(accountHash) {
    if (!accountHash) return;
    try {
      this.pool?.db
        ?.prepare?.("UPDATE gemini_slots SET account_tier_account = ? WHERE id = ?")
        .run(accountHash, this.slotId);
    } catch {}
  }

  setUsageTier(rawTier, { raw = "", accountId = "" } = {}) {
    const clean = normalizeAccountTier(rawTier);
    if (!clean) return "";
    const prevTier = this.getAccountTier();
    const nowMs = this.pool.nowFn();
    const safeRaw = String(raw || rawTier || "").replace(/\s+/g, " ").trim().slice(0, 120);
    const acctHash =
      hashGoogleAccountIdentity(accountId || this.lastHealth?.googleAccount || "") ||
      this._tierState?.accountHash ||
      "";
    this._tierState = {
      tier: clean,
      source: AUTHORITATIVE_TIER_SOURCE,
      raw: safeRaw,
      updatedAt: nowMs,
      accountHash: acctHash,
    };
    this._syncHealthTierDisplay(clean);

    let changed = prevTier !== clean;
    try {
      const existing = this.pool?.db
        ?.prepare?.("SELECT account_tier, account_tier_source FROM gemini_slots WHERE id = ?")
        .get(this.slotId);
      if (!existing || existing.account_tier !== clean || existing.account_tier_source !== AUTHORITATIVE_TIER_SOURCE) {
        changed = true;
      }
      try {
        this.pool?.db
          ?.prepare?.(
            "UPDATE gemini_slots SET account_tier = ?, account_tier_source = ?, account_tier_raw = ?, account_tier_updated_at = ?, account_tier_account = ? WHERE id = ?"
          )
          .run(clean, AUTHORITATIVE_TIER_SOURCE, safeRaw, nowMs, acctHash, this.slotId);
      } catch {
        this.pool?.db
          ?.prepare?.(
            "UPDATE gemini_slots SET account_tier = ?, account_tier_source = ?, account_tier_raw = ?, account_tier_updated_at = ? WHERE id = ?"
          )
          .run(clean, AUTHORITATIVE_TIER_SOURCE, safeRaw, nowMs, this.slotId);
      }
    } catch {}
    if (changed) {
      try {
        console.info("[tier] resolved", {
          slotId: this.slotId,
          prevTier: prevTier || "",
          nextTier: clean,
          source: AUTHORITATIVE_TIER_SOURCE,
          raw: safeRaw,
        });
      } catch {}
    }
    return clean;
  }

  clearAccountTierCache({ clearDb = false } = {}) {
    this._tierState = {
      tier: "",
      source: "",
      raw: "",
      updatedAt: 0,
      accountHash: "",
    };
    this._lastUsageProbeAt = 0;
    this._lastScrapedModels = null;
    this._lastScrapedModelsAt = 0;
    this.lastModels = null;
    this.lastModelsAt = 0;
    this._quota = null;
    this._quotaAt = 0;
    this._quotaStatus = "";
    if (this.lastHealth && typeof this.lastHealth === "object") {
      this.lastHealth.googleTier = "";
      this.lastHealth.accountTier = "";
      this.lastHealth.availableModels = modelsForTier("");
    }
    if (clearDb) {
      try {
        this.pool?.db
          ?.prepare?.(
            "UPDATE gemini_slots SET account_tier = '', account_tier_source = '', account_tier_raw = '', account_tier_updated_at = 0, account_tier_account = '' WHERE id = ?"
          )
          .run(this.slotId);
      } catch {
        try {
          this.pool?.db
            ?.prepare?.(
              "UPDATE gemini_slots SET account_tier = '', account_tier_source = '', account_tier_raw = '', account_tier_updated_at = 0 WHERE id = ?"
            )
            .run(this.slotId);
        } catch {
          try {
            this.pool?.db?.prepare?.("UPDATE gemini_slots SET account_tier = '' WHERE id = ?").run(this.slotId);
          } catch {}
        }
      }
    }
  }

  coerceModel(model) {
    return coerceModelForTier(model, this.getAccountTier());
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
    const mapped = this._cidPageMap.get(normCid);
    if (mapped && !this._isSpecificPageClosed(mapped)) {
      try {
        const u = typeof mapped.url === "function" ? String(mapped.url() || "") : "";
        if (!u || u.includes(`/app/${normCid}`) || u.includes(`/agent/${normCid}`)) return mapped;
      } catch {}
    }
    if (this.context && typeof this.context.pages === "function") {
      try {
        for (const p of this.context.pages()) {
          if (!p || this._isSpecificPageClosed(p)) continue;
          const u = typeof p.url === "function" ? String(p.url() || "") : "";
          if (u && (u.includes(`/app/${normCid}`) || u.includes(`/agent/${normCid}`))) {
            return p;
          }
        }
      } catch {}
    }
    return null;
  }

  pinTaskPage(cid, page) {
    const normCid = normalizeCid(cid);
    if (!normCid || !page) return false;
    if (!this._dedicatedTaskPages.has(normCid) && this._dedicatedTaskPages.size >= 2) return false;
    this._dedicatedTaskPages.set(normCid, page);
    this._taskBrowserPinnedPages.add(page);
    return true;
  }

  unpinTaskPage(cid, page = null) {
    const normCid = normalizeCid(cid);
    const pinned = this._dedicatedTaskPages.get(normCid);
    if (pinned && (!page || pinned === page)) {
      this._dedicatedTaskPages.delete(normCid);
      this._taskBrowserPinnedPages.delete(pinned);
    }
  }

  getTaskPage(cid) {
    const page = this._dedicatedTaskPages.get(normalizeCid(cid));
    return page && !this._isSpecificPageClosed(page) ? page : null;
  }

  async _acquirePooledPage({ signal = null, userId = "", onQueuePosition = null } = {}) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason || "USER_STOP");
    }
    if (this.disposed) {
      throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is disabled or restarting");
    }
    if (this.isLoginLocked()) {
      throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is undergoing remote sign-in verification. Please try again later.");
    }
    if (!this.context || !this.page || this._isPageClosed()) {
      await this.ensureReady();
    }
    if (signal?.aborted) {
      throw createAbortError(signal.reason || "USER_STOP");
    }

    // 1. Primary warm page if completely free
    if (
      !this._primaryPageInUse &&
      !this._runningEntry &&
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
      if (candidate && !this._isSpecificPageClosed(candidate)) {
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
        userId: String(userId || ""),
        onQueuePosition: typeof onQueuePosition === "function" ? onQueuePosition : null,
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
      try { waiter.onQueuePosition?.({ position: this._tabPoolWaiters.length, totalWaiting: this._tabPoolWaiters.length, maxConcurrentTabs: maxTabs }); } catch {}
    });
  }

  _finishReleasePooledPage(page, { recycle = true } = {}) {
    if (!page) return;
    this._checkedOutPages.delete(page);
    if (page === this.page) {
      this._primaryPageInUse = false;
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
        // Fairness: prefer a waiter whose user holds no tab over one already holding a tab.
        const activeByUser = new Map();
        for (const pg of this._checkedOutPages) if (pg?._ownerUserId) activeByUser.set(pg._ownerUserId, (activeByUser.get(pg._ownerUserId) || 0) + 1);
        let pickIdx = this._tabPoolWaiters.findIndex((w) => !w.settled && !(w.userId && activeByUser.get(w.userId) > 0));
        if (pickIdx < 0) pickIdx = 0;
        const waiter = this._tabPoolWaiters.splice(pickIdx, 1)[0];
        if (!waiter || waiter.settled) continue;
        waiter.settled = true;
        if (waiter.onAbort && waiter.signal) {
          try {
            waiter.signal.removeEventListener("abort", waiter.onAbort);
          } catch {}
        }
        if (page === this.page) this._primaryPageInUse = true;
        this._checkedOutPages.add(page);
        try { page._ownerUserId = waiter.userId || ""; } catch {}
        this._tabPoolWaiters.forEach((w, i) => { try { w.onQueuePosition?.({ position: i + 1, totalWaiting: this._tabPoolWaiters.length, maxConcurrentTabs: Math.max(1, Number(this.pool?.maxConcurrentTabs) || 1) }); } catch {} });
        waiter.resolve(page);
        return;
      }
    }

    if (page !== this.page) {
      if (pageUsable && recycle && this._extraIdlePages.length < 2) {
        // Sanitize recycled extra tab so prior user's DOM is not resident.
        try { void page.goto?.("about:blank", { timeout: 3000 }).catch?.(() => {}); } catch {}
        this._extraIdlePages.push(page);
      } else {
        try {
          void page.close?.().catch?.(() => {});
        } catch {}
      }
    }
  }

  async _healPrimaryPage(page) {
    let targetPage = page;
    try {
      let responsive = false;
      if (typeof page.evaluate === "function") {
        let timer = null;
        try {
          responsive = await Promise.race([
            page.evaluate(() => true).then((v) => v === true).catch(() => false),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(false), 2500);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        responsive = true;
      }

      if (responsive && !this.disposed && !this.isLoginLocked() && !this._isSpecificPageClosed(page)) {
        if (typeof page.goto === "function") {
          let healUrl = GEMINI_APP_URL;
          try {
            const curUrl = typeof page.url === "function" ? String(page.url() || "") : "";
            if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(curUrl)) {
              healUrl = `${new URL(curUrl).origin}/app`;
            }
          } catch {}
          try {
            await page.goto(healUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
            page._gemDirty = false;
          } catch {
            responsive = false;
          }
        } else {
          page._gemDirty = false;
        }
      }

      if (!responsive && !this.disposed && !this.isLoginLocked() && this.context && typeof this.context.newPage === "function") {
        try {
          const fresh = await this.context.newPage();
          if (typeof fresh.setDefaultTimeout === "function") {
            fresh.setDefaultTimeout(30_000);
          }
          fresh._gemDirty = false;
          if (this.page === page) {
            this.page = fresh;
          }
          try {
            void page.close?.().catch?.(() => {});
          } catch {}
          targetPage = fresh;
        } catch {}
      }
    } catch {} finally {
      if (targetPage !== page) {
        this._checkedOutPages.delete(page);
      }
      this._finishReleasePooledPage(targetPage, { recycle: true });
    }
  }

  _releasePooledPage(page, { recycle = true } = {}) {
    if (!page) return;
    if (this._taskBrowserPinnedPages?.has(page)) return; // pinned task tab: controller owns it
    try { page._lastOwnerUserId = page._ownerUserId || page._lastOwnerUserId || ""; page._ownerUserId = ""; page._activeCid = ""; } catch {}
    for (const [k, v] of Array.from(this._cidPageMap.entries())) {
      if (v === page) this._cidPageMap.delete(k);
    }

    const pageUsable = !this.disposed && !this.isLoginLocked() && !this._isSpecificPageClosed(page);
    if (page === this.page && (!recycle || page._gemDirty) && pageUsable) {
      // Hold primary page while probing/navigating (or replacing if wedged) so
      // queued waiters never race with the self-healing navigation.
      this._primaryPageInUse = true;
      this._checkedOutPages.add(page);
      void this._healPrimaryPage(page);
      return;
    }

    this._finishReleasePooledPage(page, { recycle });
  }

  async runConcurrentPageTask(taskFn, opts = {}) {
    this.lastActivityAt = this.pool.nowFn();
    const maxTabs = Math.max(1, Number(this.pool?.maxConcurrentTabs) || 1);
    if (maxTabs <= 1) {
      return await this.enqueue(() => taskFn(this), opts);
    }
    if (typeof taskFn !== "function") {
      throw createSlotError(400, "FORBIDDEN", "Task must be an executable function");
    }
    if (this.disposed) {
      throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is disabled or restarting");
    }
    if (this.isLoginLocked()) {
      throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is undergoing remote sign-in verification. Please try again later.");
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
      const page = await this._acquirePooledPage({ signal, userId: opts?.userId || "", onQueuePosition: opts?.onQueuePosition || null });
      try { page._ownerUserId = String(opts?.userId || ""); page._activeCid = normCid || ""; } catch {}
      if (normCid) this.bindCidPage(normCid, page);
      const scopedRuntime = new Proxy(this, {
        get(target, prop) {
          if (prop === "page") return page;
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      const timeoutMs = opts?.timeoutMs !== undefined ? Number(opts.timeoutMs) : 180_000;
      let onAbort = null;
      let recycle = true;
      let taskSettled = false;
      const deadline = createExtendableDeadline(timeoutMs, () => {
        recycle = false;
        // Kill the orphaned polling loop: aborting the registered
        // controller stops runPageStreamingLoop before this page is
        // recycled to the next user.
        const reqId = String(opts?.requestId || "").trim();
        if (reqId) {
          try {
            const regCtrl = this._abortControllers.get(reqId);
            if (regCtrl && typeof regCtrl.abort === "function" && !regCtrl.signal?.aborted) {
              regCtrl.abort("SLOT_OP_TIMEOUT");
            }
          } catch {}
        }
      });
      const taskControls = { extendTimeout: (ms) => deadline.extendTimeout(ms) };
      const taskPromise = Promise.resolve().then(() => taskFn(scopedRuntime, taskControls));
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
          racers.push(deadline.promise);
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
        deadline.clear();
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
      throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is disabled or restarting");
    }
    if (this.isLoginLocked()) {
      throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is undergoing remote sign-in verification. Please try again later.");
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

  markKnownUserAttachmentUrl(rawUrl) {
    const key = canonicalGoogleMediaUrlKey(rawUrl);
    if (!key) return;
    if (!this._knownUserAttachmentUrlKeys) {
      this._knownUserAttachmentUrlKeys = new Set();
    }
    this._knownUserAttachmentUrlKeys.delete(key);
    this._knownUserAttachmentUrlKeys.add(key);
    while (this._knownUserAttachmentUrlKeys.size > 512) {
      const oldest = this._knownUserAttachmentUrlKeys.values().next().value;
      if (!oldest) break;
      this._knownUserAttachmentUrlKeys.delete(oldest);
    }
    if (Array.isArray(this._recentGoogleMedia) && this._recentGoogleMedia.length > 0) {
      this._recentGoogleMedia = this._recentGoogleMedia.filter(
        (item) => canonicalGoogleMediaUrlKey(item?.url) !== key
      );
    }
    if (this._blobMediaMap instanceof Map && this._blobMediaMap.size > 0) {
      for (const [bUrl, entry] of Array.from(this._blobMediaMap.entries())) {
        const u = typeof entry === "string" ? entry : String(entry?.url || "");
        if (canonicalGoogleMediaUrlKey(u) === key) {
          this._blobMediaMap.delete(bUrl);
        }
      }
    }
  }

  isKnownUserAttachmentUrl(rawUrl) {
    const key = canonicalGoogleMediaUrlKey(rawUrl);
    return Boolean(key && this._knownUserAttachmentUrlKeys?.has(key));
  }

  recordBlobMediaUrl(blobUrl, upstreamUrl, mimeType = "") {
    const bUrl = String(blobUrl ?? "").trim();
    const uUrl = String(upstreamUrl ?? "").trim();
    if (!bUrl.startsWith("blob:") || !uUrl) return;
    if (this.isKnownUserAttachmentUrl(uUrl)) return;
    if (!isAllowedGoogleUrl(uUrl)) {
      let host = "";
      try {
        host = new URL(uUrl).hostname.toLowerCase();
      } catch {}
      logBlobMediaOutcome(
        "blob-bind-host-not-allowlisted",
        `kind=${mediaKindFromContentType(mimeType) || "-"} host=${host || "-"}`
      );
      return;
    }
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
    const resolvedUrl = this.resolveMediaRedirectUrl(url);
    if (this.isKnownUserAttachmentUrl(url) || this.isKnownUserAttachmentUrl(resolvedUrl)) {
      this._blobMediaMap.delete(src);
      return null;
    }
    return {
      url: resolvedUrl,
      mimeType,
    };
  }

  resolveBlobMediaUrl(rawUrl) {
    return this.resolveBlobMediaMeta(rawUrl)?.url || "";
  }

  signMediaToken(userId, meta = {}) {
    const uid = String(userId ?? "").trim();
    if (!uid) {
      throw createSlotError(403, "FORBIDDEN", "Missing user identifier for issuing a media token");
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

  isDeletedCid(cid) {
    if (!this.pool || typeof this.pool.isConversationDeleted !== "function") return false;
    return this.pool.isConversationDeleted(this.slotId, cid);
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

  rememberTaskCid(cid) {
    const normCid = normalizeCid(cid);
    if (!normCid) return false;
    this._knownTaskCids.delete(normCid);
    this._knownTaskCids.add(normCid);
    while (this._knownTaskCids.size > 512) {
      const oldest = this._knownTaskCids.values().next().value;
      if (!oldest) break;
      this._knownTaskCids.delete(oldest);
    }
    return true;
  }

  isKnownTaskCid(cid) {
    const normCid = normalizeCid(cid);
    if (!normCid) return false;
    if (this._knownTaskCids.has(normCid)) return true;
    try {
      const db = this.pool?.db;
      if (db && typeof db.prepare === "function") {
        const ucRow = db
          .prepare(
            "SELECT mode FROM user_conversations WHERE slot_id = ? AND cid IN (?, ?) AND deleted_at IS NULL LIMIT 1"
          )
          .get(this.slotId, normCid, `c_${normCid}`);
        if (String(ucRow?.mode || "").trim().toLowerCase() === "task") {
          this.rememberTaskCid(normCid);
          return true;
        }
        try {
          const lcRow = db
            .prepare(
              "SELECT mode FROM logical_conversations WHERE (local_conv_id IN (?, ?) OR (active_slot_id = ? AND upstream_conv_id IN (?, ?))) LIMIT 1"
            )
            .get(normCid, `c_${normCid}`, this.slotId, normCid, `c_${normCid}`);
          if (String(lcRow?.mode || "").trim().toLowerCase() === "task") {
            this.rememberTaskCid(normCid);
            return true;
          }
        } catch {}
      }
    } catch {}
    try {
      const rawRec = this.pool?.localTextCache?.getRawConversationRecord?.(this.slotId, normCid);
      if (
        rawRec &&
        (String(rawRec.mode || "").trim().toLowerCase() === "task" ||
          String(rawRec.taskMeta?.mode || "").trim().toLowerCase() === "task" ||
          rawRec.taskMeta?.hasComputerUse === true ||
          hasTaskTurnSignals(rawRec.turns, rawRec.taskMeta))
      ) {
        this.rememberTaskCid(normCid);
        return true;
      }
    } catch {}
    return false;
  }

  /**
   * Read and immediately unlink a Chrome CDP `allowAndName` download file
   * stored in `_nativeDownloadDir/<guid>`. Keeps all filesystem I/O inside
   * `slot-pool.mjs` while letting `slot-chat-actions.mjs` capture real bytes
   * on CDP connections without a second GET on one-time upstream URLs.
   */
  consumeNativeDownloadFile(guid) {
    const dir = String(this._nativeDownloadDir || "").trim();
    const safeGuid = String(guid || "").trim();
    if (!dir || !safeGuid || safeGuid.includes("/") || safeGuid.includes("\\") || safeGuid.includes("..")) {
      return null;
    }
    const resolvedDir = path.resolve(dir);
    const fullPath = path.resolve(resolvedDir, safeGuid);
    if (!fullPath.startsWith(`${resolvedDir}${path.sep}`)) return null;
    try {
      if (!fs.existsSync(fullPath)) return null;
      const buf = fs.readFileSync(fullPath);
      return buf.length > 0 ? buf : null;
    } catch {
      return null;
    } finally {
      try {
        fs.unlinkSync(fullPath);
      } catch {}
    }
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
  async getGoogleCookieHeader(targetUrl = "https://gemini.google.com", { forceRefresh = false } = {}) {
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
      !forceRefresh &&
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
      return Promise.reject(createSlotError(400, "FORBIDDEN", "Queued task must be an executable function"));
    }
    if (this.disposed) {
      return Promise.reject(createSlotError(503, "UPSTREAM_BUSY", "This account slot is disabled or restarting"));
    }
    if (this.isLoginLocked()) {
      return Promise.reject(createSlotError(503, "UPSTREAM_BUSY", "This account slot is undergoing remote sign-in verification. Please try again later."));
    }

    const signal = opts?.signal || null;
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason || "QUEUE_CANCELLED"));
    }

    if (this._queueWaiters.length >= this.pool.maxQueueSize) {
      return Promise.reject(createSlotError(503, "UPSTREAM_BUSY", "This slot's concurrency queue is busy. Please try again shortly."));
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
        next.reject(createSlotError(503, "UPSTREAM_BUSY", "This account slot is disabled or restarting"));
        continue;
      }
      if (this.isLoginLocked()) {
        next.settled = true;
        next.reject(createSlotError(503, "UPSTREAM_BUSY", "This account slot is undergoing remote sign-in verification. Please try again later."));
        continue;
      }
      if (next.signal?.aborted) {
        next.settled = true;
        next.reject(createAbortError(next.signal.reason || "QUEUE_CANCELLED"));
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
        return await entry.taskFn({ extendTimeout: () => false });
      }
      const deadline = createExtendableDeadline(timeoutMs, () => {});
      const taskControls = { extendTimeout: (ms) => deadline.extendTimeout(ms) };
      const fnPromise = Promise.resolve().then(() => entry.taskFn(taskControls));
      try {
        return await Promise.race([fnPromise, deadline.promise]);
      } finally {
        deadline.clear();
        if (deadline.timedOut) {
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
        waiter.reject(createSlotError(503, "UPSTREAM_BUSY", "This account slot is switching state; the request was aborted"));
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
      throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is disabled or has been destroyed");
    }
    if (this.isLoginLocked()) {
      throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is undergoing remote sign-in verification. Please try again later.");
    }

    const proxyUrl = this.getProxyUrl();
    await this.pool.withLifecycleLock(this.slotId, async () => {
      if (this.disposed) {
        throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is disabled or has been destroyed");
      }
      if (this.isLoginLocked()) {
        throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is undergoing remote sign-in verification. Please try again later.");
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
            locale: "en-US",
            timezoneId: "Asia/Shanghai",
            reducedMotion: "reduce",
            acceptDownloads: true,
            ...(proxy ? { proxy } : {}),
            ...(hasState ? { storageState: statePath } : {}),
          });
        } catch (err) {
          throw createSlotError(502, "PROXY_10808_ERROR", sanitizeBrowserError(err, "Failed to start the shared browser context"), err);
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
            "--disable-renderer-backgrounding",
            "--disable-background-timer-throttling",
            "--disable-backgrounding-occluded-windows",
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
            throw new Error("Timed out waiting for the desktop Chrome CDP debug port to be ready");
          }

          launchedNativeBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${launchedNativePort}`);
          const dlTmp = path.join(
            this.pool.cacheBaseDir || process.env.DATA_DIR || path.resolve(__dirname, "../../data"),
            "gemini-dl-tmp"
          );
          this._nativeDownloadDir = dlTmp;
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
          throw createSlotError(502, "PROXY_10808_ERROR", sanitizeBrowserError(err, "Failed to start the desktop Chrome slot"), err);
        }
      } else {
        const launchOptions = {
          headless: true,
          channel: "chromium",
          ...(proxy ? { proxy } : {}),
          viewport: { width: 1440, height: 900 },
          userAgent:
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
          locale: "en-US",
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
            "--disable-renderer-backgrounding",
            "--disable-background-timer-throttling",
            "--disable-backgrounding-occluded-windows",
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
          throw createSlotError(502, "PROXY_10808_ERROR", sanitizeBrowserError(err, "Failed to start the background slot browser"), err);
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
        throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is disabled or has switched to remote sign-in");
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
            const contentDisposition = String(
              headers["content-disposition"] || headers["Content-Disposition"] || ""
            );
            let respPage = null;
            try {
              respPage = typeof resp.frame === "function" ? resp.frame()?.page?.() || null : null;
            } catch {}

            const contentRangeTotal = parseContentRangeTotal(
              headers["content-range"] || headers["Content-Range"] || ""
            );

            // Bind browser-rendered blob:https://gemini.google.com/... generated
            // image/video/audio back to its Google HTTPS origin URL. Video/audio
            // players issue range requests against the blob, so 206 counts too.
            if (finalUrl.startsWith("blob:https://gemini.google.com/")) {
              const blobKind =
                mediaKindFromContentType(ct) ||
                (isGeneratedFileContentType(ct) ||
                (ct.startsWith("application/") && !ct.includes("javascript")) ||
                (ct.startsWith("text/") && ct !== "text/javascript" && ct !== "text/html")
                  ? "file"
                  : "");
              if ((st === 200 || st === 206) && (blobKind || !ct)) {
                const now = this.pool?.nowFn?.() ?? Date.now();
                if (!Array.isArray(this._recentGoogleMedia)) this._recentGoogleMedia = [];
                this._recentGoogleMedia = this._recentGoogleMedia.filter(
                  (item) => now - item.recordedAt <= 120_000
                );
                const matched = matchRecentGoogleMediaForBlob(this._recentGoogleMedia, {
                  ct,
                  cl,
                  total: contentRangeTotal,
                  page: respPage,
                  now,
                });
                if (matched && matched.url) {
                  matched.usedCount += 1;
                  this.recordBlobMediaUrl(finalUrl, matched.url, ct || matched.ct);
                } else if (blobKind) {
                  // Surface, don't silently drop: extraction will report the
                  // unresolved blob and settle logic can keep waiting.
                  logBlobMediaOutcome(
                    "blob-bind-miss",
                    `kind=${blobKind} ct=${ct || "-"} cl=${cl} total=${contentRangeTotal} recent=${this._recentGoogleMedia.length}`
                  );
                }
              }
              return;
            }

            if (!isAllowedGoogleUrl(finalUrl)) {
              // Media on a non-allowlisted host (e.g. a future googlevideo.com
              // delivery host) can never be signed; log the hostname only so
              // the allowlist gap is visible instead of media vanishing.
              const kind =
                mediaKindFromContentType(ct) || (isGeneratedFileContentType(ct) ? "file" : "");
              if (kind && (st === 200 || st === 206)) {
                let host = "";
                try {
                  host = new URL(finalUrl).hostname.toLowerCase();
                } catch {}
                if (host) logBlobMediaOutcome("media-host-not-allowlisted", `kind=${kind} host=${host}`);
              }
              return;
            }

            const reqObj = typeof resp.request === "function" ? resp.request() : null;
            const resourceType = String(
              typeof reqObj?.resourceType === "function" ? reqObj.resourceType() : ""
            )
              .trim()
              .toLowerCase();
            const isDirectImgTag = resourceType === "image";
            const isFifeResizedThumb =
              /^https:\/\/lh\d+\.googleusercontent\.com\/gg\/[^=?#]+=(?:[whs]\d+)(?!0(?:[?#]|$))/i.test(finalUrl);

            if (st === 304 && !this.isKnownUserAttachmentUrl(finalUrl)) {
              if (!Array.isArray(this._recentGoogleMedia)) {
                this._recentGoogleMedia = [];
              }
              const now = this.pool?.nowFn?.() ?? Date.now();
              const existing = this._recentGoogleMedia.find((item) => item.url === finalUrl);
              if (existing) {
                existing.recordedAt = now;
                if (respPage) existing.page = respPage;
                if (!isDirectImgTag) existing.isDirectImgTag = false;
              } else if (!isDirectImgTag && !isFifeResizedThumb) {
                const urlKind = mediaKindFromUrlExtension(finalUrl);
                const isRdGg = /\/rd-gg(?:-dl|-film)?\//i.test(finalUrl);
                let classified = null;
                if (ct || urlKind || /\/(?:rd-gg|rd-gg-dl|rd-gg-film|gg|gg-dl)\//i.test(finalUrl)) {
                  const inferredCt =
                    ct ||
                    (urlKind === "video" || /rd-gg-film/i.test(finalUrl)
                      ? "video/mp4"
                      : urlKind === "audio"
                        ? "audio/mpeg"
                        : "image/png");
                  classified = classifyGoogleMediaResponse({
                    url: finalUrl,
                    ct: inferredCt,
                    cl,
                    contentDisposition,
                  });
                }
                if (!classified && isRdGg) {
                  classified = {
                    kind: /film/i.test(finalUrl) ? "video" : "image",
                    isGenPath: true,
                    cl: Number(cl) || 0,
                  };
                }
                if (classified) {
                  this._recentGoogleMedia.push({
                    url: finalUrl,
                    kind: classified.kind,
                    ct,
                    cl,
                    total: contentRangeTotal || cl || 0,
                    isGenPath: classified.isGenPath,
                    isDirectImgTag,
                    isFifeResizedThumb,
                    page: respPage,
                    usedCount: 0,
                    recordedAt: now,
                  });
                  if (this._recentGoogleMedia.length > 256) {
                    this._recentGoogleMedia.splice(0, this._recentGoogleMedia.length - 256);
                  }
                }
              }
            } else if ((st === 200 || st === 206) && !this.isKnownUserAttachmentUrl(finalUrl)) {
              const classified = classifyGoogleMediaResponse({ url: finalUrl, ct, cl, contentDisposition });
              if (classified) {
                if (!Array.isArray(this._recentGoogleMedia)) {
                  this._recentGoogleMedia = [];
                }
                const now = this.pool?.nowFn?.() ?? Date.now();
                const total = contentRangeTotal || (st === 200 ? cl : 0);
                const existing = this._recentGoogleMedia.find((item) => item.url === finalUrl);
                if (existing) {
                  // Range/chunk repeats of the same upstream media: refresh
                  // recency and fill in the total length when it appears.
                  existing.recordedAt = now;
                  if (total > 0) existing.total = total;
                  if (cl > 0 && !existing.cl) existing.cl = cl;
                  if (respPage && !existing.page) existing.page = respPage;
                  if (!isDirectImgTag) existing.isDirectImgTag = false;
                } else {
                  this._recentGoogleMedia.push({
                    url: finalUrl,
                    kind: classified.kind,
                    ct,
                    cl,
                    total,
                    isGenPath: classified.isGenPath,
                    isDirectImgTag,
                    isFifeResizedThumb,
                    page: respPage,
                    usedCount: 0,
                    recordedAt: now,
                  });
                  if (this._recentGoogleMedia.length > 256) {
                    this._recentGoogleMedia.splice(0, this._recentGoogleMedia.length - 256);
                  }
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
      this.lastHealth.error = "Initial page load timed out; it will recover automatically on the next request";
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
    this._recentGoogleMedia = [];
    this._blobMediaMap?.clear?.();
    this._knownUserAttachmentUrlKeys?.clear?.();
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
        w.reject(createSlotError(503, "UPSTREAM_BUSY", "This account slot is switching state; the request was aborted"));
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
    await forceReleaseTaskForSlot(this, "slot_closed").catch(() => {});
    await disposeTaskBrowser(this).catch(() => {});
    this._dedicatedTaskPages.clear();
    this._taskBrowserPinnedPages.clear();
    this.abortAllActiveRequests("SLOT_CLOSED");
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
        lastCheckedAt: new Date().toISOString(),
        error: "This account slot is undergoing remote sign-in verification. Please try again later.",
      };
    }

    // Never block status checks behind a busy stream or queued interactive request
    if (!force && (this.busy || this.queueDepth > 0)) {
      return {
        ...this.lastHealth,
        loginLocked: false,
        queueDepth: this.queueDepth,
        busy: this.busy,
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
      .catch((err) => ({ ok: false, latencyMs: null, error: redactSensitiveErrorText(err?.message || "Proxy check failed") }));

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
    if (!isGeminiAppUrl(curUrl) && !curUrl.includes("/sorry/")) {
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
      const prevAcctId = normalizeGoogleAccountIdentity(this.lastHealth?.googleAccount);
      const nextAcctRaw = domInfo.googleAccount || authClass.googleAccount || "";
      const nextAcctId = normalizeGoogleAccountIdentity(nextAcctRaw);
      const nextAcctHash = hashGoogleAccountIdentity(nextAcctRaw);
      const storedAcctHash = String(this._tierState?.accountHash || "");
      const occupantChanged = Boolean(
        (prevAcctId && nextAcctId && prevAcctId !== nextAcctId) ||
        (storedAcctHash && nextAcctHash && storedAcctHash !== nextAcctHash)
      );
      if (occupantChanged) {
        this.clearAccountTierCache({ clearDb: true });
        this.cachedGoogleProfile.displayName = "";
        this.cachedGoogleProfile.avatarUrl = "";
        this.cachedGoogleProfile.taskModeAvailable = false;
        this.cachedGoogleProfile.taskModeNegative = false;
        this.cachedGoogleProfile.taskModeNegativeAt = 0;
        this.invalidateConvCache(null);
      } else if (nextAcctHash && this._tierState?.tier && !storedAcctHash) {
        this._tierState.accountHash = nextAcctHash;
        this._persistTierAccountHash(nextAcctHash);
      }
      if (domInfo.displayName) this.cachedGoogleProfile.displayName = domInfo.displayName;
      if (domInfo.avatarUrl && isAllowedGoogleUrl(domInfo.avatarUrl)) {
        this.cachedGoogleProfile.avatarUrl = domInfo.avatarUrl;
      }
      // Tri-state: pill only exists on new-chat zero state; inconclusive
      // (conversation page) keeps prior capability instead of clearing it.
      const taskEvidence = await this.page.evaluate(detectTaskToggleInPage).catch(() => null);
      this._applyTaskEvidence(taskEvidence);
    } else {
      this.clearAccountTierCache({ clearDb: true });
      this.cachedGoogleProfile.displayName = "";
      this.cachedGoogleProfile.avatarUrl = "";
      this.cachedGoogleProfile.taskModeAvailable = false;
      this.cachedGoogleProfile.taskModeNegative = false;
      this.cachedGoogleProfile.taskModeNegativeAt = 0;
      this.invalidateConvCache(null);
    }

    const nextError = captchaBlocked
      ? "The proxy exit triggered a human verification check. Please complete remote browser verification in the admin console."
      : !proxyTest?.ok
        ? redactSensitiveErrorText(proxyTest?.error || "The local 10808 relay channel is not connected")
        : !signedIn
          ? "The bound account's sign-in has expired. Please ask an administrator to verify it again."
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
      googleTier: signedIn ? accountTierLabel(this.getAccountTier()) : "",
      accountTier: signedIn ? this.getAccountTier() : "",
      googleAvatarUpstreamUrl: signedIn ? this.cachedGoogleProfile.avatarUrl || "" : "",
      runningCids: signedIn ? Array.from(new Set(this.lastRunningCids)) : [],
      taskModeAvailable: this.effectiveTaskModeAvailable(signedIn),
      taskModeNegative:
        signedIn && this.taskModePolicy !== "enabled"
          ? Boolean(this.cachedGoogleProfile?.taskModeNegative)
          : false,
      currentModel: domInfo.currentModel || this.lastModels?.triggerText || "Neon",
      availableModels: filterModelsForTier(this.lastModels?.models, this.getAccountTier()),
      thinkingLevels: this.lastModels?.thinkingLevels || DEFAULT_THINKING_LEVELS,
      loginLocked: this.isLoginLocked(),
      queueDepth: this.queueDepth,
      busy: this.busy,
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
    if (this.isLoginLocked()) {
      return (
        this.lastModels || {
          syncedFromUpstream: false,
          triggerText: "Neon",
          models: modelsForTier(this.getAccountTier()),
          accountTier: this.getAccountTier(),
          thinkingLevels: DEFAULT_THINKING_LEVELS,
          activeModel: coerceModelForTier("neon", this.getAccountTier()),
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
            triggerText: "Auto",
            models: modelsForTier(this.getAccountTier()),
            accountTier: this.getAccountTier(),
            thinkingLevels: DEFAULT_THINKING_LEVELS,
            activeModel: "auto",
            activeThinkingLevel: "balanced",
          };
        }
        const taskEvidence = await this.page.evaluate(detectTaskToggleInPage).catch(() => null);
        this._applyTaskEvidence(taskEvidence);
        this.lastHealth.taskModeAvailable = this.effectiveTaskModeAvailable();
        const scraped = await this.page
          .evaluate(async () => {
            const trigger =
              document.querySelector('[data-test-id="bard-mode-menu-button"]') ||
              Array.from(document.querySelectorAll("button")).find(
                (b) =>
                  /\b(Auto|Helium|Hydrogen|Neon|Carbon|Gemini)\b/i.test((b.textContent || "").trim()) &&
                  b.closest("input-area-v2, .input-area-container, main")
              );
            if (!trigger) return null;
            const triggerText = (trigger.textContent || "").trim().replace(/\s+/g, " ");
            trigger.click();

            const findMenuItems = () => {
              const root =
                document.querySelector('[data-test-id="gem-mode-menu"]') ||
                document.querySelector('.cdk-overlay-pane [role="menu"]') ||
                document.querySelector('.cdk-overlay-container') ||
                document;
              let els = Array.from(root.querySelectorAll("gem-menu-item[data-mode-id]"));
              if (els.length === 0) {
                els = Array.from(root.querySelectorAll('[role="menuitemradio"]')).filter(
                  (el) =>
                    !el.closest(".cdk-overlay-popover") &&
                    !/^(low|medium|high|minimal|fast|balanced|deep|低|中|高|极简|快速|均衡|深度)\b/i.test((el.innerText || "").trim())
                );
              }
              return els;
            };
            let modelEls = findMenuItems();
            const pollDeadline = Date.now() + 1500;
            while (modelEls.length === 0 && Date.now() < pollDeadline) {
              await new Promise((r) => setTimeout(r, 100));
              modelEls = findMenuItems();
            }
            if (modelEls.length > 0) {
              await new Promise((r) => setTimeout(r, 150));
              modelEls = findMenuItems();
            }

            const cleanItemText = (el) => {
              try {
                if (typeof el.cloneNode === "function") {
                  const clone = el.cloneNode(true);
                  const icons = clone.querySelectorAll?.("mat-icon, svg, i, .material-icons, .google-material-symbols") || [];
                  for (const ic of icons) ic.remove?.();
                  return String(clone.innerText ?? clone.textContent ?? "");
                }
              } catch {}
              return String(el.innerText ?? el.textContent ?? "");
            };

            const models = [];
            let activeModel = "";
            for (const el of modelEls) {
              const modeId = el.getAttribute("data-mode-id") || "";
              const cleanLines = cleanItemText(el)
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean);
              const fallbackLines = String(el.innerText ?? el.textContent ?? "")
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean);
              const lines = cleanLines.length > 0 ? cleanLines : fallbackLines;
              if (!lines.length) continue;
              const title = lines[0];
              const subtitle = lines[1] || "";
              const fullText = lines.join(" ").toLowerCase();
              const radio = el.matches('[role="menuitemradio"]') ? el : el.querySelector('[role="menuitemradio"]');
              const checked =
                el.getAttribute("aria-checked") === "true" ||
                radio?.getAttribute("aria-checked") === "true" ||
                el.classList.contains("selected");
              let id = title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
              let triggerLabel = title;
              let taskAllowed = true;
              if (/\bauto\b|自动|自動/.test(fullText)) {
                id = "auto";
                triggerLabel = "Auto";
                taskAllowed = false;
              } else if (fullText.includes("helium") || fullText.includes("hydrogen")) {
                id = "helium";
                triggerLabel = "Helium";
              } else if (fullText.includes("neon")) {
                id = "neon";
                triggerLabel = "Neon";
              } else if (fullText.includes("carbon")) {
                id = "carbon";
                triggerLabel = "Carbon";
              }
              const hasLockIcon = Array.from(
                el.querySelectorAll?.("mat-icon, .material-icons, .google-material-symbols") || []
              ).some((n) => /^lock(_outline)?$/i.test((n.textContent || "").trim()));
              const hasUpsellLink = Boolean(
                el.querySelector?.('a[href*="one.google.com"], a[href*="/subscriptions"], a[href*="explore-plan"], a[href*="upgrade"], [data-test-id*="upsell"]')
              );
              const hasTierPillChip =
                !checked &&
                Array.from(
                  el.querySelectorAll?.('.badge, [class*="badge"], [class*="pill"], [class*="chip"]') || []
                ).some((n) => /^(?:pro|plus|ultra)$/i.test(String(n.textContent || "").trim()));
              const cls = `${String(el.className || "")} ${String(radio?.className || "")}`.toLowerCase();
              const locked =
                el.getAttribute("aria-disabled") === "true" ||
                radio?.getAttribute("aria-disabled") === "true" ||
                el.hasAttribute("disabled") ||
                Boolean(radio?.hasAttribute?.("disabled")) ||
                hasLockIcon ||
                hasUpsellLink ||
                hasTierPillChip ||
                /\b(disabled|locked|upsell)\b/.test(cls) ||
                /\b(upgrade|ultra only|pro only|plus only)\b|升级|仅限\s*(ultra|pro|plus)|需要\s*(ultra|pro|plus)/i.test(fullText);
              if (checked && !locked) activeModel = id;
              models.push({ id, modeId, triggerLabel, title, subtitle, taskAllowed, available: !locked, locked });
            }
            return { triggerText, models, activeModel };
          })
          .catch(() => null);

        await this.page.keyboard?.press?.("Escape").catch(() => {});

        const scrapedModels = Array.isArray(scraped?.models) ? scraped.models : [];
        if (scraped && scrapedModels.length >= 1) {
          this._lastScrapedModels = scrapedModels;
          this._lastScrapedModelsAt = this.pool.nowFn();
        }
        // Single authoritative tier from /usage only; model menu NEVER infers or overrides tier.
        const accountTier = this.getAccountTier();
        const tierModels = filterModelsForTier(scrapedModels, accountTier);
        const result =
          scraped && scrapedModels.length >= 1
            ? {
                syncedFromUpstream: true,
                accountTier,
                triggerText:
                  scraped.triggerText &&
                  coerceModelForTier(scraped.triggerText, accountTier) ===
                    String(scraped.triggerText).trim().toLowerCase()
                    ? scraped.triggerText
                    : "Auto",
                models: tierModels,
                thinkingLevels: DEFAULT_THINKING_LEVELS,
                activeModel: coerceModelForTier(scraped.activeModel || "auto", accountTier),
                activeThinkingLevel: "balanced",
              }
            : {
                syncedFromUpstream: false,
                accountTier,
                triggerText: "Auto",
                models: modelsForTier(accountTier),
                thinkingLevels: DEFAULT_THINKING_LEVELS,
                activeModel: "auto",
                activeThinkingLevel: "balanced",
              };

        this._syncHealthTierDisplay(accountTier);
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

  markAuthExpired(reason = "The bound account's sign-in has expired. Please ask an administrator to verify it again.") {
    const msg = redactSensitiveErrorText(reason) || "The bound account's sign-in has expired. Please ask an administrator to verify it again.";
    this.clearAccountTierCache({ clearDb: true });
    this.cachedGoogleProfile.displayName = "";
    this.cachedGoogleProfile.avatarUrl = "";
    this.cachedGoogleProfile.taskModeAvailable = false;
    this.cachedGoogleProfile.taskModeNegative = false;
    this.cachedGoogleProfile.taskModeNegativeAt = 0;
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
      accountTier: "",
      googleAvatarUpstreamUrl: "",
      runningCids: [],
      lastCheckedAt: new Date(this.pool.nowFn()).toISOString(),
      error: msg,
    };
    return this.lastHealth;
  }

  getStatusSnapshot() {
    const hasLivePage = Boolean(this.context && this.page && !this._isPageClosed());
    const verifiedSignedInReady = Boolean(
      this.lastHealth.googleSignedIn && !this.disposed && !this.isLoginLocked() && this.enabled
    );
    const taskModeAvailable = this.effectiveTaskModeAvailable();
    const taskModeNegative =
      this.taskModePolicy !== "enabled" && Boolean(this.cachedGoogleProfile?.taskModeNegative);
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
      googleTier:
        this.lastHealth.lastCheckedAt && !this.lastHealth.googleSignedIn
          ? ""
          : this.lastHealth.googleTier || accountTierLabel(this.getAccountTier()),
      accountTier:
        this.lastHealth.lastCheckedAt && !this.lastHealth.googleSignedIn
          ? ""
          : this.getAccountTier(),
      taskModeAvailable,
      taskModeNegative,
      taskModePolicy: this.taskModePolicy,
      taskTakeoverPolicy: this.taskTakeoverPolicy,
      loginLocked: this.isLoginLocked(),
      loginInProgress: this.isLoginLocked(),
      queueDepth: this.queueDepth,
      waitingCount: this.queueDepth,
      pendingCount: this.pendingCount,
      busy: this.busy,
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
    healLegacyAccountTierRows(this.db);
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
    const rawProbeDelay = options.postLoginTierProbeDelayMs;
    this.postLoginTierProbeDelayMs =
      rawProbeDelay !== undefined && rawProbeDelay !== null && Number.isFinite(Number(rawProbeDelay))
        ? Math.max(0, Number(rawProbeDelay))
        : DEFAULT_POST_LOGIN_TIER_PROBE_DELAY_MS;
    this._postLoginProbeTimers = new Map();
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

    // Global quota fetch semaphore (default 2) + active-idle 5m background refresh
    const envQuotaConc = Number(process.env.SLOT_QUOTA_CONCURRENCY);
    this.maxQuotaConcurrency = Math.max(
      1,
      Number.isInteger(Number(options.quotaConcurrency)) && Number(options.quotaConcurrency) >= 1
        ? Number(options.quotaConcurrency)
        : Number.isInteger(envQuotaConc) && envQuotaConc >= 1
          ? envQuotaConc
          : 2
    );
    this._quotaActive = 0;
    this._quotaWaiters = [];
    this._lastUserActivityAt = this.nowFn();
    const rawQuotaSweepMs = options.quotaSweepIntervalMs;
    this.quotaSweepIntervalMs =
      rawQuotaSweepMs !== undefined && rawQuotaSweepMs !== null && Number.isFinite(Number(rawQuotaSweepMs))
        ? Math.max(0, Number(rawQuotaSweepMs))
        : 5 * 60_000;
    this._quotaSweepTimer = null;
    if (this.quotaSweepIntervalMs > 0) {
      this._quotaSweepTimer = setInterval(() => {
        void this._runPeriodicQuotaSweep().catch(() => {});
      }, this.quotaSweepIntervalMs);
      this._quotaSweepTimer.unref?.();
    }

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
        getImagesStudio,
        generateStudioImage,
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
      },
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
    this._deletedCids = new Map(); // slotId -> Set<cid> (durable tombstones, SQLite is source of truth)
    this._ensureOwnershipSchema();
    this._hydrateDeletedCids();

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
        rt.isLoginLocked()
      ) {
        continue;
      }
      if (now - (rt.lastActivityAt || 0) >= this.idleHibernateMs) {
        await this.withLifecycleLock(slotId, async () => {
          if (
            !rt.busy &&
            rt.queueDepth === 0 &&
            !rt.isLoginLocked()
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
    try { ensureIsolationSchema(this.db); } catch {}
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
      throw createSlotError(403, "FORBIDDEN", "Missing a valid slot identifier");
    }
    if (!allowDuringLogin && this.loginLocks.has(id)) {
      throw createSlotError(503, "UPSTREAM_BUSY", "This account slot is undergoing remote sign-in verification. Please try again later.");
    }
    const row = this.getSlotRow(id);
    if (!row) {
      throw createSlotError(404, "NOT_FOUND", "The specified account slot does not exist");
    }
    if (!row.enabled) {
      throw createSlotError(403, "FORBIDDEN", "The specified account slot has been disabled");
    }

    let rt = this.runtimes.get(id);
    if (!rt || rt.disposed) {
      if (!createIfMissing) return null;
      rt = new GeminiSlotRuntime(row, this);
      rt._loginLocked = this.loginLocks.has(id);
      this.runtimes.set(id, rt);
    } else {
      const prevTaskModePolicy = rt.taskModePolicy;
      const prevTaskTakeoverPolicy = rt.taskTakeoverPolicy;
      rt.name = String(row.name || id);
      rt.description = String(row.description || "");
      rt.profileDir = String(row.profile_dir || rt.profileDir);
      rt.proxyOverride = String(row.proxy_override || "");
      rt.taskModePolicy = normalizeTaskPolicy(row.task_mode_policy, DEFAULT_TASK_MODE_POLICY);
      rt.taskTakeoverPolicy = normalizeTaskPolicy(row.task_takeover_policy, DEFAULT_TASK_TAKEOVER_POLICY);
      rt.enabled = Boolean(row.enabled);
      rt._loginLocked = this.loginLocks.has(id);
      if (rt.taskModePolicy !== prevTaskModePolicy || rt.taskTakeoverPolicy !== prevTaskTakeoverPolicy) {
        if (rt.cachedGoogleProfile && typeof rt.cachedGoogleProfile === "object") {
          rt.cachedGoogleProfile.taskModeNegative = false;
          rt.cachedGoogleProfile.taskModeNegativeAt = 0;
          rt._loggedZeroStateControls = false;
        }
        if (rt.lastHealth && typeof rt.lastHealth === "object") {
          rt.lastHealth.taskModeAvailable = rt.effectiveTaskModeAvailable();
          rt.lastHealth.taskModeNegative =
            rt.taskModePolicy !== "enabled" && Boolean(rt.cachedGoogleProfile?.taskModeNegative);
        }
      }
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

  _hydrateDeletedCids() {
    try {
      const rows = this.db.prepare("SELECT slot_id, cid FROM deleted_conversations").all();
      for (const r of rows) {
        const sid = String(r.slot_id || "").trim(), c = normalizeCid(r.cid);
        if (!sid || !c) continue;
        if (!this._deletedCids.has(sid)) this._deletedCids.set(sid, new Set());
        this._deletedCids.get(sid).add(c);
      }
    } catch {}
  }

  /** Durable delete-permanence check (RAM fast path + SQLite source of truth). */
  isConversationDeleted(slotId, cid) {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    if (!normCid) return false;
    if (sid) {
      if (this._deletedCids.get(sid)?.has(normCid)) return true;
    } else {
      for (const set of this._deletedCids.values()) if (set.has(normCid)) return true;
    }
    if (isConversationTombstoned(this.db, sid, normCid)) {
      if (sid) {
        if (!this._deletedCids.has(sid)) this._deletedCids.set(sid, new Set());
        this._deletedCids.get(sid).add(normCid);
      }
      return true;
    }
    return false;
  }

  getConversationTombstone(slotId, cid) {
    return getConversationTombstone(this.db, slotId, cid);
  }

  listDeletedConversations(slotId, { limit = 200, offset = 0 } = {}) {
    const sid = String(slotId ?? "").trim();
    if (!sid || !this.db?.prepare) return [];
    try {
      return this.db.prepare(
        `SELECT slot_id, cid, owner_user_id, deleted_by_user_id, deleted_at, reason,
                upstream_delete_status, upstream_delete_attempts, upstream_deleted_at, last_upstream_error
           FROM deleted_conversations WHERE slot_id = ?
          ORDER BY deleted_at DESC LIMIT ? OFFSET ?`
      ).all(sid, Math.min(1000, Math.max(1, Number(limit) || 200)), Math.max(0, Number(offset) || 0))
        .map((r) => ({
          slotId: r.slot_id, cid: normalizeCid(r.cid),
          ownerUserId: r.owner_user_id || "", deletedByUserId: r.deleted_by_user_id || "",
          deletedAt: Number(r.deleted_at) || 0, reason: r.reason || "user_delete",
          upstreamDeleteStatus: r.upstream_delete_status || "skipped",
          upstreamDeleteAttempts: Number(r.upstream_delete_attempts) || 0,
          upstreamDeletedAt: r.upstream_deleted_at ? Number(r.upstream_deleted_at) : null,
          lastUpstreamError: r.last_upstream_error || "",
        }));
    } catch { return []; }
  }

  /**
   * Tombstone-first permanent platform delete. The Google-side chat is
   * ignored by design (upstream_delete_status='skipped', no upstream call):
   * once tombstoned, the cid is never recorded or shown again on this slot.
   * Purges ownership/share/media/cache traces in one transaction, then
   * evicts RAM/runtime state. Returns the tombstone record.
   */
  markConversationDeleted(slotId, cid, { ownerUserId = "", deletedByUserId = "", reason = "user_delete", upstreamStatus = "skipped", localConvId = "" } = {}) {
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    const cleanLocal = normalizeCid(localConvId);
    if (!sid || !normCid) return null;
    const now = this.nowFn();
    const status = ["pending", "deleted", "not_found", "failed_permanent", "skipped"].includes(upstreamStatus)
      ? upstreamStatus : "skipped";
    if (this.db?.prepare) {
      this._ensureOwnershipSchema();
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare(
          `INSERT INTO deleted_conversations
             (slot_id, cid, owner_user_id, deleted_by_user_id, deleted_at, reason, upstream_delete_status)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(slot_id, cid) DO UPDATE SET
             owner_user_id = CASE WHEN excluded.owner_user_id <> '' THEN excluded.owner_user_id ELSE deleted_conversations.owner_user_id END,
             deleted_by_user_id = CASE WHEN excluded.deleted_by_user_id <> '' THEN excluded.deleted_by_user_id ELSE deleted_conversations.deleted_by_user_id END,
             deleted_at = excluded.deleted_at,
             reason = excluded.reason,
             upstream_delete_status = CASE
               WHEN deleted_conversations.upstream_delete_status IN ('deleted', 'not_found')
                 THEN deleted_conversations.upstream_delete_status
               ELSE excluded.upstream_delete_status END`
        ).run(sid, normCid, String(ownerUserId || ""), String(deletedByUserId || ""), now,
              String(reason || "user_delete"), status);
        // Unified purge: every local trace of this conversation, including
        // ownership rows linked only via local_conv_id (logical row may
        // already be gone) and c_-prefixed legacy variants.
        const idVariants = Array.from(new Set(
          [normCid, cleanLocal].filter(Boolean).flatMap((c) => [c, `c_${c}`])
        ));
        const idPh = idVariants.map(() => "?").join(", ");
        const logicalLocalIds = new Set([normCid, cleanLocal].filter(Boolean));
        try {
          for (const r of this.db.prepare(
            `SELECT local_conv_id FROM logical_conversations
              WHERE local_conv_id IN (${idPh})
                 OR (active_slot_id = ? AND upstream_conv_id IN (${idPh}))`
          ).all(...idVariants, sid, ...idVariants)) {
            const lc = normalizeCid(r.local_conv_id);
            if (lc) logicalLocalIds.add(lc);
          }
        } catch {}
        for (const t of ["shared_internal_conversations", "user_media_assets", "cached_conversation_texts"]) {
          try { this.db.prepare(`DELETE FROM ${t} WHERE slot_id = ? AND cid IN (${idPh})`).run(sid, ...idVariants); } catch {}
        }
        try {
          this.db.prepare(
            `DELETE FROM user_conversations
              WHERE (slot_id = ? AND cid IN (${idPh})) OR local_conv_id IN (${idPh})`
          ).run(sid, ...idVariants, ...idVariants);
        } catch {}
        for (const lc of logicalLocalIds) {
          try { this.db.prepare("DELETE FROM conversation_turns WHERE local_conv_id IN (?, ?)").run(lc, `c_${lc}`); } catch {}
          try { this.db.prepare("DELETE FROM slot_migration_history WHERE local_conv_id IN (?, ?)").run(lc, `c_${lc}`); } catch {}
          try { this.db.prepare("DELETE FROM logical_conversations WHERE local_conv_id IN (?, ?)").run(lc, `c_${lc}`); } catch {}
        }
        // Scrub the cid/local id from EVERY slot's cached sidebar list JSON:
        // a migrated ghost can sit in another slot's cached list.
        try {
          const deadIds = new Set([...logicalLocalIds, normCid].filter(Boolean));
          const rows = this.db.prepare("SELECT slot_id, items_json, pinned_json FROM cached_conversation_lists").all();
          for (const row of rows) {
            const scrub = (json) => {
              try {
                const arr = JSON.parse(json || "[]");
                const kept = (Array.isArray(arr) ? arr : []).filter(
                  (i) => !deadIds.has(normalizeCid(i?.cid || i?.id)) &&
                         !deadIds.has(normalizeCid(i?.localConvId || i?.local_conv_id)));
                return { json: JSON.stringify(kept), removed: (Array.isArray(arr) ? arr.length : 0) - kept.length };
              } catch { return { json: json || "[]", removed: 0 }; }
            };
            const items = scrub(row.items_json), pinned = scrub(row.pinned_json);
            if (items.removed || pinned.removed) {
              this.db.prepare("UPDATE cached_conversation_lists SET items_json = ?, pinned_json = ? WHERE slot_id = ?")
                .run(items.json, pinned.json, row.slot_id);
            }
          }
        } catch {}
        this.db.exec("COMMIT");
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    }
    if (!this._deletedCids.has(sid)) this._deletedCids.set(sid, new Set());
    this._deletedCids.get(sid).add(normCid);
    const memOwner = this._cidOwners.get(normCid);
    if (memOwner && memOwner.slotId === sid) this._cidOwners.delete(normCid);
    const memShare = this._internalShares.get(normCid);
    if (memShare && memShare.slotId === sid) this._internalShares.delete(normCid);
    const rt = this.runtimes.get(sid);
    if (rt) {
      try { purgeConversationRuntimeState(rt, normCid); } catch {}
      try { rt.invalidateConvCache?.(normCid); } catch {}
    }
    return this.getConversationTombstone(sid, normCid) || {
      slotId: sid, cid: normCid, ownerUserId: String(ownerUserId || ""),
      deletedByUserId: String(deletedByUserId || ""), deletedAt: now,
      reason: String(reason || "user_delete"), upstreamDeleteStatus: status,
      upstreamDeleteAttempts: 0, upstreamDeletedAt: null, lastUpstreamError: "",
    };
  }

  registerTempAlias(tempId, upstreamCid, slotId = "") {
    const tid = normalizeCid(tempId);
    const cid = normalizeCid(upstreamCid);
    if (!tid || !cid || tid === cid) return false;
    if (!this._tempAliases) this._tempAliases = new Map();
    this._tempAliases.set(`${String(slotId || "").trim()}::${tid}`, cid);
    while (this._tempAliases.size > 512) {
      const oldest = this._tempAliases.keys().next().value;
      if (oldest === undefined) break;
      this._tempAliases.delete(oldest);
    }
    return true;
  }

  resolveTempAlias(tempId, slotId = "") {
    const tid = normalizeCid(tempId);
    if (!tid || !this._tempAliases) return "";
    return (
      this._tempAliases.get(`${String(slotId || "").trim()}::${tid}`) ||
      this._tempAliases.get(`::${tid}`) ||
      ""
    );
  }

  clearTempAlias(tempId, slotId = "") {
    const tid = normalizeCid(tempId);
    if (!tid || !this._tempAliases) return;
    this._tempAliases.delete(`${String(slotId || "").trim()}::${tid}`);
    this._tempAliases.delete(`::${tid}`);
  }

  registerConversationOwner(cid, { slotId = "", userId = "", isTemp = false, title = "", isPinned = null, snippet = "", lastMessageAt = 0, localConvId = "", source = "", mode = "" } = {}) {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    const uid = String(userId ?? "").trim();
    if (!normCid || !sid) return false;
    if (this.isConversationDeleted(sid, normCid) || this.isConversationDeleted("", normCid)) return false;
    if (localConvId && this.isConversationDeleted("", localConvId)) return false;

    const existing = this.getConversationOwner(normCid, sid);
    if (existing && existing.userId && uid && existing.userId !== uid) {
      // Never allow another account on the same slot to hijack an already-bound conversation ID
      return false;
    }

    const now = this.nowFn();
    const resolvedUserId = uid || existing?.userId || "";
    const resolvedTemp = Boolean(isTemp || existing?.isTemp);
    const cleanMode = String(mode || "").trim().toLowerCase() === "task"
      ? "task"
      : String(mode || "").trim().toLowerCase() === "chat"
        ? "chat"
        : "";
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
        const cleanTitle = String(title || "").trim().slice(0, 200);
        // Ownership registration is not a message: only an explicit
        // lastMessageAt may advance ordering timestamps on an existing row.
        // A brand-new row receives created_at = now and updated_at = ts
        // (explicitTs || now) so running/paused Task rows never stick at 0.
        const explicitTs = Number(lastMessageAt) > 0 ? Number(lastMessageAt) : 0;
        const ts = explicitTs || now;
        this.db
          .prepare(
            `INSERT INTO user_conversations(slot_id, cid, user_id, created_at, updated_at, title, is_pinned, pinned_at, last_message_at, snippet, local_conv_id, source, mode)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(slot_id, cid) DO UPDATE SET
               updated_at = CASE WHEN ? > 0 THEN MAX(user_conversations.updated_at, excluded.updated_at) ELSE user_conversations.updated_at END,
               title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE user_conversations.title END,
               is_pinned = CASE WHEN ? IS NULL THEN user_conversations.is_pinned ELSE excluded.is_pinned END,
               pinned_at = CASE WHEN ? IS NULL THEN user_conversations.pinned_at ELSE excluded.pinned_at END,
               last_message_at = CASE WHEN ? > 0 THEN MAX(user_conversations.last_message_at, excluded.last_message_at) ELSE user_conversations.last_message_at END,
               snippet = CASE WHEN excluded.snippet <> '' THEN excluded.snippet ELSE user_conversations.snippet END,
               local_conv_id = CASE WHEN excluded.local_conv_id <> '' THEN excluded.local_conv_id ELSE user_conversations.local_conv_id END,
               mode = CASE WHEN excluded.mode = 'task' THEN 'task' WHEN excluded.mode <> '' AND user_conversations.mode = '' THEN excluded.mode ELSE user_conversations.mode END,
               upstream_rank = CASE WHEN excluded.mode = 'task' THEN NULL ELSE user_conversations.upstream_rank END,
               upstream_rank_synced_at = CASE WHEN excluded.mode = 'task' THEN 0 ELSE user_conversations.upstream_rank_synced_at END
             WHERE user_conversations.user_id = excluded.user_id`
          )
          .run(sid, normCid, resolvedUserId, now, ts, cleanTitle, isPinned ? 1 : 0,
               isPinned ? ts : null, explicitTs, String(snippet || "").slice(0, 500),
               String(localConvId || ""), String(source || "platform"), cleanMode,
               explicitTs,
               isPinned === null ? null : (isPinned ? 1 : 0),
               isPinned === null ? null : (isPinned ? 1 : 0),
               explicitTs);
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
    const slotIds = [...new Set((Array.isArray(slotId) ? slotId : [slotId])
      .map((s) => String(s ?? "").trim()).filter(Boolean))];
    const sid = slotIds[0] || "";
    if (!uid || !slotIds.length) return [];

    const ordered = [];
    const seen = new Set();

    if (this.db && typeof this.db.prepare === "function") {
      try {
        const rows = this.db
          .prepare(
            `SELECT uc.cid FROM user_conversations uc WHERE uc.user_id = ? AND uc.slot_id IN (${slotIds.map(() => "?").join(",")}) AND uc.deleted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM deleted_conversations d WHERE (d.slot_id = uc.slot_id AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END) = (CASE WHEN substr(uc.cid,1,2)='c_' THEN substr(uc.cid,3) ELSE uc.cid END)) OR (uc.local_conv_id <> '' AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END) = (CASE WHEN substr(uc.local_conv_id,1,2)='c_' THEN substr(uc.local_conv_id,3) ELSE uc.local_conv_id END)))
           ORDER BY uc.updated_at DESC`
          )
          .all(uid, ...slotIds);
        for (const r of rows) {
          const c = normalizeCid(r?.cid);
          if (c && !seen.has(c)) {
            seen.add(c);
            ordered.push(c);
          }
        }
      } catch {}
    }

    // With a DB, ownership membership comes from DB only: a stale RAM entry
    // (e.g. a quarantined legacy row) must never re-show a chat to a user.
    if (!this.db?.prepare) {
      for (const [k, v] of this._cidOwners.entries()) {
        if (v && !v.isTemp && v.userId === uid && slotIds.includes(v.slotId) && !seen.has(k) && !this.isConversationDeleted(v.slotId, k)) {
          seen.add(k);
          ordered.push(k);
        }
      }
    }

    return ordered;
  }

  getConversationOwner(cid, slotId = "") {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    if (!normCid) return null;
    if (this.isConversationDeleted(sid, normCid) || this.isConversationDeleted("", normCid)) return null;

    const mem = this._cidOwners.get(normCid);
    if (this.db && typeof this.db.prepare === "function") {
      try {
        const row = sid
          ? this.db
              .prepare("SELECT uc.slot_id, uc.user_id, uc.updated_at, uc.source, uc.local_conv_id, u.username FROM user_conversations uc LEFT JOIN users u ON u.id = uc.user_id WHERE uc.slot_id = ? AND uc.cid = ? AND uc.deleted_at IS NULL")
              .get(sid, normCid)
          : this.db
              .prepare("SELECT uc.slot_id, uc.user_id, uc.updated_at, uc.source, uc.local_conv_id, u.username FROM user_conversations uc LEFT JOIN users u ON u.id = uc.user_id WHERE uc.cid = ? AND uc.deleted_at IS NULL LIMIT 1")
              .get(normCid);
        if (row && row.user_id) {
          const hydrated = {
            slotId: String(row.slot_id || sid).trim(),
            userId: String(row.user_id).trim(),
            username: String(row.username || ""),
            source: String(row.source || ""),
            localConvId: String(row.local_conv_id || ""),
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
      // DB present but no ownership row: only temp RAM owners survive;
      // anything else was unassigned/quarantined and must not resurrect.
      if (this.db?.prepare && !mem.isTemp) {
        this._cidOwners.delete(normCid);
        return null;
      }
      return { ...mem };
    }
    return null;
  }

  /** RAM-only eviction after external ownership changes (quarantine). */
  evictConversationOwnershipCache(cid, slotId = "") {
    const normCid = normalizeCid(cid);
    if (!normCid) return;
    this._cidOwners.delete(normCid);
    this._internalShares.delete(normCid);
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
          try { this.db.prepare("DELETE FROM user_media_assets WHERE slot_id = ? AND cid = ?").run(sid, normCid); } catch {}
        } else {
          this.db.prepare("DELETE FROM shared_internal_conversations WHERE cid = ?").run(normCid);
          try { this.db.prepare("DELETE FROM user_media_assets WHERE cid = ?").run(normCid); } catch {}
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
    if (this.db && typeof this.db.prepare === "function") {
      try {
        this.db.prepare("DELETE FROM user_conversations WHERE slot_id = ?").run(sid);
        this.db.prepare("DELETE FROM shared_internal_conversations WHERE slot_id = ?").run(sid);
      } catch {}
    }
  }

  registerInternalShare(cid, { slotId = "", userId = "" } = {}) {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    const uid = String(userId ?? "").trim();
    if (!normCid || !sid || !uid) return null;
    if (this.isConversationDeleted(sid, normCid)) return null;
    const now = this.nowFn();
    const existingShare = this.getInternalShare(normCid, sid);
    const shareToken = existingShare?.shareToken && !existingShare.revokedAt
      ? existingShare.shareToken : crypto.randomBytes(24).toString("base64url");
    const record = { slotId: sid, cid: normCid, ownerUserId: uid, createdAt: now, shareToken, revokedAt: null };
    this._internalShares.delete(normCid);
    this._internalShares.set(normCid, record);
    this._pruneBoundedMap(this._internalShares);
    if (this.db && typeof this.db.prepare === "function") {
      try {
        this.db
          .prepare(
            `INSERT INTO shared_internal_conversations (slot_id, cid, owner_user_id, created_at, share_token, revoked_at)
             VALUES (?, ?, ?, ?, ?, NULL)
             ON CONFLICT(slot_id, cid) DO UPDATE SET
               owner_user_id = excluded.owner_user_id,
               created_at = excluded.created_at,
               share_token = excluded.share_token,
               revoked_at = NULL`
          )
          .run(sid, normCid, uid, now, shareToken);
      } catch {}
    }
    return { ...record };
  }

  getInternalShare(cid, slotId = "") {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    if (!normCid) return null;
    if (this.isConversationDeleted(sid, normCid)) return null;
    const mem = this._internalShares.get(normCid);
    if (!this.db?.prepare && mem && (!sid || mem.slotId === sid)) {
      return { ...mem };
    }
    if (this.db && typeof this.db.prepare === "function") {
      try {
        const row = sid
          ? this.db
              .prepare("SELECT slot_id, cid, owner_user_id, created_at, share_token, revoked_at FROM shared_internal_conversations WHERE slot_id = ? AND cid = ?")
              .get(sid, normCid)
          : this.db
              .prepare("SELECT slot_id, cid, owner_user_id, created_at, share_token, revoked_at FROM shared_internal_conversations WHERE cid = ? ORDER BY created_at DESC LIMIT 1")
              .get(normCid);
        if (row && row.slot_id && row.cid) {
          const hydrated = {
            slotId: String(row.slot_id).trim(),
            cid: normalizeCid(row.cid),
            ownerUserId: String(row.owner_user_id || "").trim(),
            createdAt: Number(row.created_at) || this.nowFn(),
            shareToken: String(row.share_token || ""),
            revokedAt: row.revoked_at ? Number(row.revoked_at) : null,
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

  isInternallyShared(cid, slotId = "", shareToken = "") {
    const rec = this.getInternalShare(cid, slotId);
    if (!rec || rec.revokedAt) return false;
    const token = String(shareToken || "").trim();
    if (!token || !rec.shareToken) return false;
    const a = Buffer.from(token), b = Buffer.from(rec.shareToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  revokeInternalShare(cid, slotId = "") {
    const normCid = normalizeCid(cid);
    const sid = String(slotId ?? "").trim();
    if (!normCid) return false;
    const mem = this._internalShares.get(normCid);
    if (mem && (!sid || mem.slotId === sid)) mem.revokedAt = this.nowFn();
    let changed = Boolean(mem);
    if (this.db?.prepare) {
      try {
        const info = sid
          ? this.db.prepare("UPDATE shared_internal_conversations SET revoked_at = ? WHERE slot_id = ? AND cid = ?").run(this.nowFn(), sid, normCid)
          : this.db.prepare("UPDATE shared_internal_conversations SET revoked_at = ? WHERE cid = ?").run(this.nowFn(), normCid);
        changed = changed || Number(info?.changes || 0) > 0;
      } catch {}
    }
    return changed;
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

  isUserAuthorizedForSlot(userId, slotId, cid = "", { allowInternalSharedRead = false, shareToken = "", userRole = "" } = {}) {
    const uid = String(userId ?? "").trim();
    const sid = String(slotId ?? "").trim();
    if (!uid || !sid) return false;

    const normCid = normalizeCid(cid);
    if (normCid && (this.isConversationDeleted(sid, normCid) || this.isConversationDeleted("", normCid))) return false;
    const internalSharedAllowed = Boolean(allowInternalSharedRead && normCid && this.isInternallyShared(normCid, sid, shareToken));
    let role = String(userRole || "").trim().toLowerCase();

    try {
      const userRow = this.db.prepare("SELECT id, role, enabled, slot_id FROM users WHERE id = ?").get(uid);
      if (userRow) {
        if (!userRow.enabled) return false;
        role = role || String(userRow.role || "").toLowerCase();
        // Admin sees all on the slot; ownership is never mutated by a read.
        if (role === "admin") return true;
        if (!internalSharedAllowed && !isUserSlotAllowed(this.db, uid, sid)) {
          return false;
        }
      } else if (role === "admin") {
        return true; // cluster-forwarded admin (no local users row)
      }
    } catch {
      if (role !== "admin") return false;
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

  /** DB-backed per-user list/search: pagination can never be starved by other users. */
  listConversationsFromDb({ slotId, slotIds = null, userId, isAdmin = false, ownerFilterUserId = "", query = "", pinnedOnly = false, limit = 40, offset = 0 } = {}) {
    const allSlotIds = [...new Set((Array.isArray(slotIds) && slotIds.length ? slotIds : [slotId])
      .map((s) => String(s || "").trim()).filter(Boolean))];
    const sid = allSlotIds[0] || "";
    const uid = String(userId || "").trim();
    if (!sid || !this.db?.prepare) return null;
    const lim = Math.min(500, Math.max(1, Number(limit) || 40));
    const off = Math.max(0, Number(offset) || 0);
    const where = [`uc.slot_id IN (${allSlotIds.map(() => "?").join(",")})`, "uc.deleted_at IS NULL",
      "NOT EXISTS (SELECT 1 FROM deleted_conversations d WHERE (d.slot_id = uc.slot_id AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END) = (CASE WHEN substr(uc.cid,1,2)='c_' THEN substr(uc.cid,3) ELSE uc.cid END)) OR (uc.local_conv_id <> '' AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END) = (CASE WHEN substr(uc.local_conv_id,1,2)='c_' THEN substr(uc.local_conv_id,3) ELSE uc.local_conv_id END)))"];
    const params = [...allSlotIds];
    if (!isAdmin) { where.push("uc.user_id = ?"); params.push(uid); }
    else if (ownerFilterUserId === "__unowned__") { where.push("(uc.user_id = '' OR uc.user_id IS NULL)"); }
    else if (ownerFilterUserId) { where.push("uc.user_id = ?"); params.push(String(ownerFilterUserId)); }
    if (pinnedOnly) where.push("uc.is_pinned = 1");
    let hasCacheTable = false;
    let hasSearchText = false;
    try {
      hasCacheTable = Boolean(
        this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cached_conversation_texts'").get()
      );
      if (hasCacheTable) {
        hasSearchText = this.db
          .prepare("PRAGMA table_info(cached_conversation_texts)")
          .all()
          .some((c) => c.name === "search_text");
      }
    } catch {}
    const q = String(query || "").trim();
    if (q) {
      const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
      if (hasCacheTable && hasSearchText) {
        where.push(`(uc.title LIKE ? ESCAPE '\\' OR uc.snippet LIKE ? ESCAPE '\\' OR EXISTS (
          SELECT 1 FROM cached_conversation_texts c WHERE c.slot_id = uc.slot_id AND c.cid = uc.cid AND c.search_text LIKE ? ESCAPE '\\'))`);
        params.push(like, like, like);
      } else if (hasCacheTable) {
        where.push(`(uc.title LIKE ? ESCAPE '\\' OR uc.snippet LIKE ? ESCAPE '\\' OR EXISTS (
          SELECT 1 FROM cached_conversation_texts c WHERE c.slot_id = uc.slot_id AND c.cid = uc.cid AND c.turns_json LIKE ? ESCAPE '\\'))`);
        params.push(like, like, like);
      } else {
        where.push("(uc.title LIKE ? ESCAPE '\\' OR uc.snippet LIKE ? ESCAPE '\\')");
        params.push(like, like);
      }
    }
    try {
      let hasLogicalTable = false;
      try {
        hasLogicalTable = Boolean(
          this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='logical_conversations'").get()
        );
      } catch {}
      const logicalTaskClause = hasLogicalTable
        ? `WHEN EXISTS (
             SELECT 1 FROM logical_conversations l
              WHERE ((uc.local_conv_id <> '' AND l.local_conv_id = uc.local_conv_id)
                     OR (l.active_slot_id = uc.slot_id AND l.upstream_conv_id = uc.cid))
                AND l.mode = 'task'
           ) THEN 'task'`
        : "";
      const cacheTaskClause = hasCacheTable
        ? `WHEN EXISTS (
             SELECT 1 FROM cached_conversation_texts c
              WHERE c.slot_id = uc.slot_id AND c.cid = uc.cid
                AND (c.task_meta_json LIKE '%"mode":"task"%'
                     OR c.task_meta_json LIKE '%"hasComputerUse":true%'
                     OR (c.task_meta_json LIKE '%"planStatusText":"%' AND c.task_meta_json NOT LIKE '%"planStatusText":""%')
                     OR c.task_meta_json LIKE '%"pendingConfirmation":true%'
                     OR c.turns_json LIKE '%"goalStatus":{%"%'
                     OR (c.turns_json LIKE '%"steps":[{%' AND json_valid(c.turns_json) AND EXISTS (
                       SELECT 1 FROM json_each(c.turns_json) jt
                        WHERE json_array_length(json_extract(jt.value, '$.thinking.steps')) > 0
                     ))
                     OR c.turns_json LIKE '%"actionConfirmation":{%"%'
                     OR c.turns_json LIKE '%"waitingForUser":{"active":true%'
                     OR c.turns_json LIKE '%"source":"artifact"%'
                     OR c.turns_json LIKE '%"remy-%')
           ) THEN 'task'`
        : "";
      const modeExpr = `CASE WHEN uc.mode = 'task' THEN 'task' ${logicalTaskClause} ${cacheTaskClause} ELSE COALESCE(uc.mode, '') END`;
      const fetchLimit = Math.min(2000, Math.max(500, off + lim + 250));
      const rows = this.db.prepare(
        `SELECT uc.cid, uc.slot_id, uc.user_id, uc.title, uc.is_pinned, uc.last_message_at, uc.updated_at,
                uc.snippet, uc.local_conv_id, uc.source, uc.upstream_rank, uc.upstream_rank_synced_at,
                ${modeExpr} AS resolved_mode,
                u.username AS owner_username
           FROM user_conversations uc LEFT JOIN users u ON u.id = uc.user_id
          WHERE ${where.join(" AND ")}
          ORDER BY uc.is_pinned DESC,
            CASE
              WHEN COALESCE(NULLIF(uc.last_message_at, 0), uc.updated_at) > COALESCE(uc.upstream_rank_synced_at, 0)
                AND COALESCE(NULLIF(uc.last_message_at, 0), uc.updated_at) > 0 THEN 0
              WHEN (${modeExpr}) = 'task' OR uc.upstream_rank IS NOT NULL THEN 1
              ELSE 2
            END ASC,
            COALESCE(NULLIF(uc.last_message_at, 0), uc.updated_at) DESC,
            CASE WHEN uc.upstream_rank IS NULL THEN 1 ELSE 0 END ASC,
            uc.upstream_rank ASC,
            uc.updated_at DESC
          LIMIT ? OFFSET 0`
      ).all(...params, fetchLimit);
      const mapped = rows.map((r) => {
        const cleanCid = normalizeCid(r.cid);
        const isTask = String(r.resolved_mode || "").trim().toLowerCase() === "task";
        return {
          cid: cleanCid, id: cleanCid,
          title: String(r.title || "") || "New chat",
          pinned: Boolean(r.is_pinned), isPinned: Boolean(r.is_pinned),
          updatedAt: Number(r.last_message_at) > 0 ? Number(r.last_message_at) : Number(r.updated_at) || 0,
          upstreamRank: isTask || r.upstream_rank === null || r.upstream_rank === undefined ? null : Number(r.upstream_rank),
          upstreamRankSyncedAt: isTask ? 0 : (Number(r.upstream_rank_synced_at) || 0),
          mode: isTask ? "task" : "chat",
          hasTask: isTask,
          snippet: String(r.snippet || ""), localConvId: String(r.local_conv_id || ""),
          originSlotId: String(r.slot_id || sid),
          ...(q ? { matchedQuery: true } : {}),
          url: isTask ? `https://gemini.google.com/agent/${cleanCid}` : `https://gemini.google.com/app/${cleanCid}`,
          isTemp: false, isGenerating: false,
          ...(isAdmin ? { ownerUserId: String(r.user_id || ""), ownerUsername: String(r.owner_username || "") } : {}),
        };
      });
      const pinnedAll = mapped.filter((i) => i.pinned);
      const recentAll = mapped.filter((i) => !i.pinned);
      prepareConversationsForChronologicalSort(pinnedAll);
      prepareConversationsForChronologicalSort(recentAll);
      pinnedAll.sort(compareConversationOrder);
      recentAll.sort(compareConversationOrder);
      const sortedAll = [...pinnedAll, ...recentAll];
      const hasMore = sortedAll.length > off + lim;
      const items = sortedAll.slice(off, off + lim);
      for (const it of sortedAll) {
        delete it._sortTs;
        delete it._sortSubGroup;
      }
      return {
        items: items.filter((i) => !i.pinned),
        pinnedItems: items.filter((i) => i.pinned),
        allItems: items, hasMore, nextCursor: hasMore ? String(off + lim) : null,
      };
    } catch { return null; }
  }

  updateConversationMeta(slotId, cid, { title = null, isPinned = null, snippet = null, lastMessageAt = 0, preserveOrder = false, mode = null } = {}) {
    const sid = String(slotId || "").trim(), normCid = normalizeCid(cid);
    if (!sid || !normCid || !this.db?.prepare) return false;
    if (this.isConversationDeleted(sid, normCid) || this.isConversationDeleted("", normCid)) return false;
    try {
      const now = this.nowFn();
      const cleanMode = mode === "task" || mode === "chat" ? mode : null;
      const info = this.db.prepare(
        `UPDATE user_conversations SET
           title = CASE WHEN ? IS NULL OR ? = '' THEN title ELSE ? END,
           is_pinned = CASE WHEN ? IS NULL THEN is_pinned ELSE ? END,
           pinned_at = CASE WHEN ? IS NULL THEN pinned_at WHEN ? = 1 THEN ? ELSE NULL END,
           snippet = CASE WHEN ? IS NULL OR ? = '' THEN snippet ELSE ? END,
           last_message_at = MAX(last_message_at, ?),
           updated_at = CASE WHEN ? = 1 THEN updated_at ELSE ? END,
           mode = CASE WHEN ? = 'task' THEN 'task' WHEN ? = 'chat' AND mode = '' THEN 'chat' ELSE mode END,
           upstream_rank = CASE WHEN ? = 'task' THEN NULL ELSE upstream_rank END,
           upstream_rank_synced_at = CASE WHEN ? = 'task' THEN 0 ELSE upstream_rank_synced_at END
         WHERE slot_id = ? AND cid = ? AND deleted_at IS NULL`
      ).run(title, title, title ? String(title).slice(0, 200) : null,
            isPinned === null ? null : (isPinned ? 1 : 0), isPinned ? 1 : 0,
            isPinned === null ? null : (isPinned ? 1 : 0), isPinned ? 1 : 0, now,
            snippet, snippet, snippet ? String(snippet).slice(0, 500) : null,
            Number(lastMessageAt) || 0, preserveOrder ? 1 : 0, now,
            cleanMode, cleanMode, cleanMode, cleanMode,
            sid, normCid);
      return Number(info?.changes || 0) > 0;
    } catch { return false; }
  }

  /**
   * Persist Gemini sidebar order: rank = index within its section
   * (pinned / recent), stamped with the sync time. Rows absent from
   * the synced list get stamped too (unless they look like a very
   * recent local send upstream has not listed yet) so poisoned
   * timestamps cannot keep them above the ranked list.
   * Task rows (`mode = 'task'`) are excluded: MaZiqc only lists /app/
   * Chat threads and must never stamp Chat rank metadata onto Tasks.
   */
  syncUpstreamRanks(slotId, { items = [], pinnedItems = [] } = {}, { syncedAt = 0 } = {}) {
    const sid = String(slotId || "").trim();
    if (!sid || !this.db?.prepare) return false;
    const stamp = Number(syncedAt) > 0 ? Number(syncedAt) : this.nowFn();
    try {
      const upd = this.db.prepare(
        `UPDATE user_conversations SET upstream_rank = ?, upstream_rank_synced_at = ?
          WHERE slot_id = ? AND cid IN (?, ?) AND deleted_at IS NULL AND mode <> 'task'`
      );
      const listed = new Set();
      for (const arr of [pinnedItems, items]) {
        let chatRank = 0;
        for (const it of (Array.isArray(arr) ? arr : [])) {
          if (isTaskConversationItem(it)) continue;
          const cid = normalizeCid(it?.cid || it?.id);
          if (!cid || listed.has(cid)) continue;
          listed.add(cid);
          upd.run(chatRank++, stamp, sid, cid, `c_${cid}`);
        }
      }
      // Stamp unlisted Chat rows older than the sync (grace window keeps a
      // just-sent chat that upstream has not listed yet on top).
      const graceMs = 120_000;
      this.db.prepare(
        `UPDATE user_conversations SET upstream_rank_synced_at = ?
          WHERE slot_id = ? AND deleted_at IS NULL AND mode <> 'task' AND upstream_rank_synced_at < ?
            AND COALESCE(NULLIF(last_message_at, 0), updated_at) <= ?`
      ).run(stamp, sid, stamp, stamp - graceMs);
      return true;
    } catch {
      return false;
    }
  }

  recordMediaAssets(slotId, userId, cid, media = [], { prompt = "" } = {}) {
    const sid = String(slotId || "").trim(), uid = String(userId || "").trim();
    if (!sid || !uid || !Array.isArray(media) || !this.db?.prepare) return 0;
    if (normalizeCid(cid) && (this.isConversationDeleted(sid, cid) || this.isConversationDeleted("", cid))) return 0;
    let n = 0;
    for (const m of media) {
      const url = String(m?._upstreamUrl || m?.upstreamUrl || m?.url || "").trim();
      if (!url || !/^https:\/\//i.test(url)) continue;
      const hash = crypto.createHash("sha256").update(url).digest("hex");
      try {
        const info = this.db.prepare(
          `INSERT OR IGNORE INTO user_media_assets(slot_id, user_id, cid, media_id, url_hash, upstream_url, kind, prompt, mime_type, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(sid, uid, normalizeCid(cid), String(m?.mediaId || m?.id || ""), hash, url,
              String(m?.kind || "image"), String(m?.prompt || prompt || "").slice(0, 500),
              String(m?.mimeType || ""), this.nowFn());
        n += Number(info?.changes || 0);
      } catch {}
    }
    return n;
  }

  listMediaAssets(slotId, { userId = "", isAdmin = false, limit = 200 } = {}) {
    const sid = String(slotId || "").trim();
    if (!sid || !this.db?.prepare) return [];
    try {
      const rows = isAdmin
        ? this.db.prepare(`SELECT a.*, u.username AS owner_username FROM user_media_assets a LEFT JOIN users u ON u.id=a.user_id
             WHERE a.slot_id=? AND NOT EXISTS (SELECT 1 FROM deleted_conversations d WHERE d.slot_id=a.slot_id AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END) = (CASE WHEN substr(a.cid,1,2)='c_' THEN substr(a.cid,3) ELSE a.cid END))
             ORDER BY a.created_at DESC LIMIT ?`).all(sid, limit)
        : this.db.prepare(`SELECT a.*, '' AS owner_username FROM user_media_assets a
             WHERE a.slot_id=? AND a.user_id=? AND NOT EXISTS (SELECT 1 FROM deleted_conversations d WHERE d.slot_id=a.slot_id AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END) = (CASE WHEN substr(a.cid,1,2)='c_' THEN substr(a.cid,3) ELSE a.cid END))
             ORDER BY a.created_at DESC LIMIT ?`).all(sid, String(userId || ""), limit);
      return rows.map((r) => ({
        cid: normalizeCid(r.cid), mediaId: String(r.media_id || ""), kind: String(r.kind || "image"),
        upstreamUrl: String(r.upstream_url || ""), prompt: String(r.prompt || ""),
        mimeType: String(r.mime_type || ""), createdAt: Number(r.created_at) || 0,
        ...(isAdmin ? { ownerUserId: String(r.user_id || ""), ownerUsername: String(r.owner_username || "") } : {}),
      }));
    } catch { return []; }
  }

  /** Admin-only ownership transfer (the ONLY path that mutates user_id). */
  reassignConversationOwner(slotId, cid, newUserId) {
    const sid = String(slotId || "").trim(), normCid = normalizeCid(cid), uid = String(newUserId || "").trim();
    if (!sid || !normCid || !uid || !this.db?.prepare) return false;
    if (this.isConversationDeleted(sid, normCid) || this.isConversationDeleted("", normCid)) return false;
    const now = this.nowFn();
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const info = this.db.prepare(
          `INSERT INTO user_conversations(slot_id, cid, user_id, created_at, updated_at, source)
           VALUES (?, ?, ?, ?, ?, 'admin_assigned')
           ON CONFLICT(slot_id, cid) DO UPDATE SET user_id = excluded.user_id, source = 'admin_assigned', updated_at = excluded.updated_at WHERE user_conversations.deleted_at IS NULL`
        ).run(sid, normCid, uid, now, now);
        try { this.db.prepare("UPDATE cached_conversation_texts SET user_id=? WHERE slot_id=? AND cid=?").run(uid, sid, normCid); } catch {}
        try { this.db.prepare("UPDATE logical_conversations SET owner_user_id=? WHERE active_slot_id=? AND upstream_conv_id=?").run(uid, sid, normCid); } catch {}
        try { this.db.prepare("UPDATE user_media_assets SET user_id=? WHERE slot_id=? AND cid=?").run(uid, sid, normCid); } catch {}
        this.db.exec("COMMIT");
        this._cidOwners.set(normCid, { slotId: sid, userId: uid, isTemp: false, updatedAt: now });
        return Number(info?.changes || 0) > 0;
      } catch (e) { try { this.db.exec("ROLLBACK"); } catch {} throw e; }
    } catch { return false; }
  }

  isSharedSlot(slotId) {
    const sid = String(slotId ?? "").trim();
    if (!sid || !this.db || typeof this.db.prepare !== "function") return false;
    try {
      const distinctUsers = new Set();
      if (hasUserSlotsTable(this.db)) {
        const rows = this.db
          .prepare(
            `SELECT DISTINCT us.user_id AS uid
             FROM user_slots us JOIN users u ON u.id = us.user_id
             WHERE us.local_slot_id = ? AND u.enabled = 1`
          )
          .all(sid);
        for (const r of rows) {
          if (r?.uid) distinctUsers.add(String(r.uid));
        }
      } else {
        const rows = this.db
          .prepare("SELECT id AS uid FROM users WHERE slot_id = ? AND enabled = 1")
          .all(sid);
        for (const r of rows) {
          if (r?.uid) distinctUsers.add(String(r.uid));
        }
      }
      if (distinctUsers.size > 1) return true;
      // On Slave nodes, Master users are not stored in local `users`; union distinct owners in `user_conversations` too
      const ownerRows = this.db
        .prepare("SELECT DISTINCT user_id AS uid FROM user_conversations uc WHERE uc.slot_id = ? AND uc.deleted_at IS NULL AND uc.user_id <> '' AND NOT EXISTS (SELECT 1 FROM deleted_conversations d WHERE (d.slot_id = uc.slot_id AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END) = (CASE WHEN substr(uc.cid,1,2)='c_' THEN substr(uc.cid,3) ELSE uc.cid END)) OR (uc.local_conv_id <> '' AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END) = (CASE WHEN substr(uc.local_conv_id,1,2)='c_' THEN substr(uc.local_conv_id,3) ELSE uc.local_conv_id END)))")
        .all(sid);
      for (const r of ownerRows) {
        if (r?.uid) distinctUsers.add(String(r.uid));
      }
      return distinctUsers.size > 1;
    } catch {
      return false;
    }
  }

  assertConversationAccess({ userId, slotId, cid, allowUnownedTemp = false, allowInternalSharedRead = false, shareToken = "", userRole = "", allowAdmin = true }) {
    const uid = String(userId ?? "").trim();
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!uid || !sid) {
      throw createSlotError(403, "FORBIDDEN", "This account is not bound to an available slot");
    }
    if (!normCid) return;
    if (this.isConversationDeleted(sid, normCid) || this.isConversationDeleted("", normCid)) {
      throw createSlotError(404, "NOT_FOUND", "This chat has been deleted");
    }

    if (allowAdmin && String(userRole || "").toLowerCase() === "admin") {
      const owner = this.getConversationOwner(normCid, sid);
      return { allowed: true, isAdminAccess: true, ownerUserId: owner?.userId || "" };
    }
    if (allowInternalSharedRead && this.isInternallyShared(normCid, sid, shareToken)) {
      return { allowed: true, isSharedRead: true };
    }

    const owner = this.getConversationOwner(normCid, sid) || this.getConversationOwner(normCid);
    if (owner) {
      if (owner.slotId && owner.slotId !== sid) {
        throw createSlotError(403, "FORBIDDEN", "This account does not have permission to access this chat across slots");
      }
      if (owner.userId && owner.userId !== uid) {
        throw createSlotError(403, "FORBIDDEN", "This account does not have permission to access another user's chat resources");
      }
      if (!owner.userId && this.strictCidIsolation && !owner.isTemp) {
        throw createSlotError(403, "FORBIDDEN", "This account does not have permission to access unbound chat resources");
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
      throw createSlotError(403, "FORBIDDEN", "This account does not have permission to access this chat; only its creator can access it");
    }
  }

  // ================= M06A LOCKED OPERATIONAL CONTRACT =================

  async listSlotStatuses() {
    const rows = this.db.prepare("SELECT * FROM gemini_slots ORDER BY created_at ASC").all();
    const defaultProxy = normalizeProxyUrl(this.configStore.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL));
    const list = rows.map((row) => {
      const rt = this.runtimes.get(row.id);
      if (rt && !rt.disposed) {
        rt.name = String(row.name || row.id);
        rt.description = String(row.description || "");
        rt.proxyOverride = String(row.proxy_override || "");
        rt.enabled = Boolean(row.enabled);
        return rt.getStatusSnapshot();
      }
      const loginLocked = this.loginLocks.has(row.id);
      const persistedTier = readVerifiedTierFromRow(row);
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
        googleTier: accountTierLabel(persistedTier),
        accountTier: persistedTier,
        loginLocked,
        loginInProgress: loginLocked,
        queueDepth: 0,
        waitingCount: 0,
        pendingCount: 0,
        busy: false,
        browserPid: null,
        proxyLatencyMs: null,
        lastCheckedAt: null,
        lastError: null,
        health: {
          online: false,
          googleSignedIn: false,
        },
      };
    });
    return sortSlotsByTier(list, (s) => s.accountTier);
  }

  async getAdminOverview() {
    const slots = await this.listSlotStatuses();
    const queueDepth = slots.reduce((sum, s) => sum + (Number(s.queueDepth) || 0), 0);
    const totalPending = slots.reduce((sum, s) => sum + (Number(s.pendingCount) || 0), 0);
    const activeTasks = slots.filter((s) => s.busy).length;
    return {
      ok: true,
      slots,
      queueDepth,
      totalQueued: queueDepth,
      totalPending,
      activeTasks,
      loginLockedSlots: slots.filter((s) => s.loginLocked).length,
      onlineSlotsCount: slots.filter((s) => s.online).length,
      signedInSlotsCount: slots.filter((s) => s.googleSignedIn).length,
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Atomic 5-step login drain sequence required by M06A SlotLoginManager & M06B contract:
   * 1. Set login lock (immediately rejects new queued write tasks)
   * 2. Abort all active & queued requests on this slot
   * 3. Close resident Chromium context & wipe 60s memory cookie snapshot
   * 4. Clean /dev/shm/gemini-chrome-cache-<slotId>
   * 5. Reclaim stale profile lock files via proxy-net.mjs reclaimProfileLock
   */
  async suspendSlotForLogin(slotId) {
    const id = String(slotId ?? "").trim();
    if (!id) {
      throw createSlotError(400, "FORBIDDEN", "Missing a valid slot identifier");
    }

    // Step 1 (immediate, pre-lock): mark login-locked synchronously so concurrent enqueue calls fail fast
    this._cancelPostLoginTierProbe(id);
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
        await forceReleaseTaskForSlot(rt, "login_suspended").catch(() => {});
        abortedRequests = rt.abortAllActiveRequests("SLOT_LOGIN_SUSPENDED");
        // Step 3 & 4: close resident Chromium, clear cookie snapshot & /dev/shm cache
        await rt._closeBrowserOnly({ reclaimLock: false });
      } else {
        removeSlotCacheDir(this.cacheBaseDir, id);
      }

      // Ensure /dev/shm cache dir is removed even if rt did not exist
      const cacheCleaned = removeSlotCacheDir(this.cacheBaseDir, id);

      // Step 5: reclaim stale profile lock files & orphaned Chromium PIDs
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

  markSlotAuthExpired(slotId, reason = "The bound account's sign-in has expired. Please ask an administrator to verify it again.") {
    const rt = this.runtimes.get(String(slotId ?? "").trim());
    if (rt && !rt.disposed) {
      return rt.markAuthExpired(reason);
    }
    return null;
  }

  _cancelPostLoginTierProbe(slotId) {
    const id = String(slotId ?? "").trim();
    if (!id || !this._postLoginProbeTimers) return;
    const timer = this._postLoginProbeTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this._postLoginProbeTimers.delete(id);
    }
  }

  _schedulePostLoginTierProbe(slotId) {
    const id = String(slotId ?? "").trim();
    if (!id || this._shuttingDown) return;
    this._cancelPostLoginTierProbe(id);
    const delayMs = Math.max(0, Number(this.postLoginTierProbeDelayMs ?? DEFAULT_POST_LOGIN_TIER_PROBE_DELAY_MS) || 0);
    const timer = setTimeout(() => {
      this._postLoginProbeTimers?.delete(id);
      const rt = this.runtimes.get(id);
      if (!rt || this._shuttingDown || rt.disposed || !rt.enabled || rt.isLoginLocked() || rt.busy) return;
      void (async () => {
        try {
          await rt.checkHealth({ force: true }).catch(() => {});
          if (this._shuttingDown || rt.disposed || rt.isLoginLocked()) return;
          if (!rt.getAccountTier()) {
            await rt.getQuota({ refresh: true }).catch(() => {});
          }
          if (this._shuttingDown || rt.disposed || rt.isLoginLocked()) return;
          await rt.getModels({ force: true }).catch(() => {});
        } catch {}
      })();
    }, delayMs);
    timer.unref?.();
    this._postLoginProbeTimers.set(id, timer);
  }

  clearSlotPersistedTier(slotId) {
    const id = String(slotId ?? "").trim();
    if (!id) return;
    this._cancelPostLoginTierProbe(id);
    try {
      this.db
        ?.prepare?.(
          "UPDATE gemini_slots SET account_tier = '', account_tier_source = '', account_tier_raw = '', account_tier_updated_at = 0, account_tier_account = '' WHERE id = ?"
        )
        .run(id);
    } catch {
      try {
        this.db
          ?.prepare?.(
            "UPDATE gemini_slots SET account_tier = '', account_tier_source = '', account_tier_raw = '', account_tier_updated_at = 0 WHERE id = ?"
          )
          .run(id);
      } catch {
        try {
          this.db?.prepare?.("UPDATE gemini_slots SET account_tier = '' WHERE id = ? AND account_tier != ''").run(id);
        } catch {}
      }
    }
  }

  async resumeSlotAfterLogin(slotId, options = {}) {
    const id = String(slotId ?? "").trim();
    if (!id) {
      throw createSlotError(400, "FORBIDDEN", "Missing a valid slot identifier");
    }

    return await this.withLifecycleLock(id, async () => {
      this.loginLocks.delete(id);
      const row = this.getSlotRow(id);
      let rt = this.runtimes.get(id);
      const verifiedLogin =
        options && typeof options === "object" && options.verifiedLogin?.googleSignedIn === true
          ? options.verifiedLogin
          : null;

      if (verifiedLogin) {
        this.clearSlotPersistedTier(id);
      }

      if ((!rt || rt.disposed) && row && verifiedLogin) {
        rt = new GeminiSlotRuntime(
          {
            ...row,
            account_tier: "",
            account_tier_source: "",
            account_tier_raw: "",
            account_tier_updated_at: 0,
            account_tier_account: "",
          },
          this
        );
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
          rt.clearAccountTierCache({ clearDb: true });
          rt.cachedGoogleProfile.displayName = "";
          rt.cachedGoogleProfile.avatarUrl = "";
          rt.cachedGoogleProfile.taskModeAvailable = false;
          rt.cachedGoogleProfile.taskModeNegative = false;
          rt.cachedGoogleProfile.taskModeNegativeAt = 0;

          const nowMs = this.nowFn();
          const checkedAtIso = String(verifiedLogin.checkedAt || new Date(nowMs).toISOString());
          const verifiedAccount = String(verifiedLogin.googleAccount || "").trim();
          const nextAccount =
            verifiedAccount && verifiedAccount.toLowerCase() !== "not signed in"
              ? verifiedAccount
              : rt.lastHealth?.googleAccount && rt.lastHealth.googleAccount.toLowerCase() !== "not signed in"
                ? rt.lastHealth.googleAccount
                : "Google Account Active";
          if (verifiedLogin.usageTier) {
            rt.setUsageTier(verifiedLogin.usageTier, {
              raw: verifiedLogin.usageTierRaw || verifiedLogin.usageTier,
              accountId: nextAccount,
            });
          }
          const currentTier = rt.getAccountTier();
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
            googleTier: accountTierLabel(currentTier),
            accountTier: currentTier,
            taskModeAvailable: rt.effectiveTaskModeAvailable(true),
            lastCheckedAt: checkedAtIso,
            error: null,
          };
          if (!rt.getAccountTier() && options?.skipTierProbe !== true) {
            this._schedulePostLoginTierProbe(id);
          }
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
      this._cancelPostLoginTierProbe(id);
      const rt = this.runtimes.get(id);
      const row = this.getSlotRow(id);
      const profileDir = rt?.profileDir || row?.profile_dir || "";

      if (rt) {
        await rt.close({ dispose: true, reclaimLock: true });
        this.runtimes.delete(id);
      } else {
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
      throw createSlotError(400, "FORBIDDEN", "Missing a valid slot identifier");
    }

    return await this.withLifecycleLock(id, async () => {
      this._cancelPostLoginTierProbe(id);
      this.loginLocks.delete(id);
      const rt = this.runtimes.get(id);
      const row = this.getSlotRow(id);
      const profileDir = rt?.profileDir || row?.profile_dir || "";

      this.clearSlotPersistedTier(id);
      if (rt) {
        rt._loginLocked = false;
        rt.clearAccountTierCache({ clearDb: true });
        rt.cachedGoogleProfile.displayName = "";
        rt.cachedGoogleProfile.avatarUrl = "";
        rt.cachedGoogleProfile.taskModeAvailable = false;
        rt.cachedGoogleProfile.taskModeNegative = false;
        rt.cachedGoogleProfile.taskModeNegativeAt = 0;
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
          accountTier: "",
          googleAvatarUpstreamUrl: "",
          runningCids: [],
          lastCheckedAt: null,
          error: null,
        };
        await rt.close({ dispose: true, reclaimLock: true });
        this.runtimes.delete(id);
      } else {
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
      const prevProxy = rt.getProxyUrl();
      const prevTaskModePolicy = rt.taskModePolicy;
      const prevTaskTakeoverPolicy = rt.taskTakeoverPolicy;
      rt.name = String(row.name || slotId);
      rt.description = String(row.description || "");
      rt.profileDir = String(row.profile_dir || rt.profileDir);
      rt.proxyOverride = String(row.proxy_override || "");
      rt.taskModePolicy = normalizeTaskPolicy(row.task_mode_policy, DEFAULT_TASK_MODE_POLICY);
      rt.taskTakeoverPolicy = normalizeTaskPolicy(row.task_takeover_policy, DEFAULT_TASK_TAKEOVER_POLICY);
      rt.enabled = Boolean(row.enabled);
      const nextProxy = rt.getProxyUrl();
      const policyChanged =
        rt.taskModePolicy !== prevTaskModePolicy || rt.taskTakeoverPolicy !== prevTaskTakeoverPolicy;
      const proxyChanged = nextProxy !== prevProxy || (launchedProxy && launchedProxy !== nextProxy);
      if (policyChanged || proxyChanged) {
        if (rt.cachedGoogleProfile && typeof rt.cachedGoogleProfile === "object") {
          rt.cachedGoogleProfile.taskModeNegative = false;
          rt.cachedGoogleProfile.taskModeNegativeAt = 0;
          rt._loggedZeroStateControls = false;
        }
      }
      if (rt.lastHealth && typeof rt.lastHealth === "object") {
        rt.lastHealth.taskModeAvailable = rt.effectiveTaskModeAvailable();
        rt.lastHealth.taskModeNegative =
          rt.taskModePolicy !== "enabled" && Boolean(rt.cachedGoogleProfile?.taskModeNegative);
      }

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
    if (this._postLoginProbeTimers) {
      for (const timer of this._postLoginProbeTimers.values()) {
        clearTimeout(timer);
      }
      this._postLoginProbeTimers.clear();
    }
    if (this._idleTimer) {
      clearInterval(this._idleTimer);
      this._idleTimer = null;
    }
    if (this._localSyncTimer) {
      clearInterval(this._localSyncTimer);
      this._localSyncTimer = null;
    }
    if (this._quotaSweepTimer) {
      clearInterval(this._quotaSweepTimer);
      this._quotaSweepTimer = null;
    }
    for (const rt of this.runtimes.values()) {
      if (rt?._postSendQuotaTimer) {
        clearTimeout(rt._postSendQuotaTimer);
        rt._postSendQuotaTimer = null;
      }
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
    if (!rt.lastHealth?.googleSignedIn || rt.busy || rt.queueDepth > 0 || rt.isLoginLocked() || (rt._checkedOutPages?.size || 0) > 0) {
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
          for (const it of [...listRes.items, ...(listRes.pinnedItems || [])]) {
            this.updateConversationMeta(sid, it?.cid, { title: it?.title || null, isPinned: Boolean(it?.pinned), preserveOrder: true });
          }
          this.syncUpstreamRanks(sid, listRes);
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
        !rt.isLoginLocked()
      ) {
        // Prioritize owned cids from user_conversations ordered by most recently updated
        let ownedRows = [];
        try {
          ownedRows = this.db
            .prepare(`SELECT uc.cid, uc.user_id FROM user_conversations uc WHERE uc.slot_id = ? AND uc.deleted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM deleted_conversations d WHERE (d.slot_id = uc.slot_id AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END) = (CASE WHEN substr(uc.cid,1,2)='c_' THEN substr(uc.cid,3) ELSE uc.cid END)) OR (uc.local_conv_id <> '' AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END) = (CASE WHEN substr(uc.local_conv_id,1,2)='c_' THEN substr(uc.local_conv_id,3) ELSE uc.local_conv_id END)))
           ORDER BY uc.updated_at DESC LIMIT 20`)
            .all(sid);
        } catch {}
        const ownerByCid = new Map(ownedRows.map((r) => [normalizeCid(r.cid), String(r.user_id || "")]));
        const candidateCids = ownedRows.map((r) => normalizeCid(r.cid)).filter(Boolean);
        const needSync = this.localTextCache.getCachedCidsNeedingSync(sid, candidateCids, {
          staleAfterMs: 15 * 60_000,
          maxCount: maxConvs,
        });

        for (const cid of needSync) {
          if (this._shuttingDown || rt.busy || rt.queueDepth > 0 || rt.isLoginLocked()) {
            break;
          }
          const uid = ownerByCid.get(cid) || "";
          if (!uid) continue;
          const conv = await this.modules.conversations
            .getConversation(rt, { userId: uid, cid, force: true })
            .catch((err) => {
              // Self-heal: confirmed upstream-missing chat is a ghost —
              // tombstone + purge so it never lists again. Auth/transient
              // errors (403/503/login) never trigger this.
              if (Number(err?.status) === 404 || String(err?.code || "").toUpperCase() === "NOT_FOUND") {
                try {
                  this.markConversationDeleted(sid, cid, {
                    ownerUserId: uid, deletedByUserId: uid,
                    reason: "upstream_not_found", upstreamStatus: "not_found",
                  });
                } catch {}
              }
              return null;
            });
          if (
            conv &&
            !this.isConversationDeleted(sid, cid) &&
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
    }
  }

  recordUserActivity() {
    this._lastUserActivityAt = this.nowFn();
  }

  _acquireQuotaPermit() {
    if (this._quotaActive < this.maxQuotaConcurrency) {
      this._quotaActive += 1;
      let released = false;
      return Promise.resolve(() => {
        if (released) return;
        released = true;
        this._quotaActive = Math.max(0, this._quotaActive - 1);
        const next = this._quotaWaiters.shift();
        if (next) next();
      });
    }
    return new Promise((resolve) => {
      this._quotaWaiters.push(() => {
        this._quotaActive += 1;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this._quotaActive = Math.max(0, this._quotaActive - 1);
          const next = this._quotaWaiters.shift();
          if (next) next();
        });
      });
    });
  }

  async _runPeriodicQuotaSweep() {
    if (this._shuttingDown) return;
    const now = this.nowFn();
    // Only sweep when at least one user was active in the last 15 minutes
    if (now - (this._lastUserActivityAt || 0) > 15 * 60_000) return;
    const staleThresholdMs = 5 * 60_000;
    const tasks = [];
    for (const rt of this.runtimes.values()) {
      if (this._shuttingDown || !rt || rt.disposed || !rt.enabled || rt.isLoginLocked()) continue;
      if (rt.busy || rt.queueDepth > 0) continue;
      if (!rt.lastHealth?.googleSignedIn) continue;
      if (rt.getAccountTier() && rt._quotaAt > 0 && now - rt._quotaAt < staleThresholdMs) continue;
      tasks.push(rt.getQuota({ refresh: true, allowColdLaunch: false, maxAgeMs: staleThresholdMs }).catch(() => {}));
    }
    if (tasks.length) {
      await Promise.allSettled(tasks);
    }
  }

  async warmUpEnabledSlots() {
    const rows = this.db.prepare("SELECT * FROM gemini_slots WHERE enabled = 1 ORDER BY created_at ASC").all();
    const results = [];
    const staleThresholdMs = 5 * 60_000;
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
        // Warm up quota + authoritative /usage tier for ALL signed-in slots whose quota is
        // missing/stale OR whose verified /usage tier is still unknown (e.g. after legacy self-heal).
        if (health?.googleSignedIn && (!rt.getAccountTier() || !rt._quotaAt || this.nowFn() - rt._quotaAt > staleThresholdMs)) {
          void rt.getQuota({ refresh: true, maxAgeMs: staleThresholdMs }).catch(() => {});
        }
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

  // Synchronous tier lookup for request-time model coercion. Unknown
  // tier ("") never grants Neon or Carbon. For cold runtimes, only trusts
  // verified DB rows with account_tier_source === "usage".
  getSlotTier(slotId) {
    const rt = this.runtimes.get(slotId);
    if (rt) {
      if (rt.lastHealth && rt.lastHealth.lastCheckedAt !== null && rt.lastHealth.lastCheckedAt !== undefined && rt.lastHealth.googleSignedIn === false) {
        return "";
      }
      if (typeof rt.getAccountTier === "function") {
        return normalizeAccountTier(rt.getAccountTier());
      }
    }
    try {
      return readVerifiedTierFromRow(this.getSlotRow(slotId));
    } catch {
      return "";
    }
  }

  coerceSlotModel(slotId, model) {
    return coerceModelForTier(model, this.getSlotTier(slotId));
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
    };
  }
}

export function createSlotPool(options = {}) {
  return new SlotPoolManager(options);
}

export const slotPool = new SlotPoolManager();
