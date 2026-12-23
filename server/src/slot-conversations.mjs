import crypto from "node:crypto";
import {
  MEDIA_TOKEN_TTL_MS,
  RELAY_ERROR_CODES,
  buildMediaStreamUrl,
  canonicalGoogleMediaUrlKey,
  createRelayError,
  inferSlotKindFromMediaId,
  isAllowedGoogleUrl,
  sanitizeMediaFilename,
  sanitizeMimeType,
  signMediaToken as relaySignMediaToken,
} from "./relay-provider.mjs";
import {
  BROWSER_TURN_EXTRACTOR_SCRIPT,
  GENERATED_FILE_CHIP_SELECTOR,
  captureUnresolvedBlobMediaFromPage,
  collectUserAttachmentUrlKeysFromRawTurns,
  createStableId,
  hydrateMultiStepElicitationCard,
  normalizeConversationTurns,
  resolveInteractiveGenUiFrames,
} from "./turn-extractor.mjs";
import { StreamGenerateFrameDecoder } from "./stream-rpc-parser.mjs";
import { isGeminiAppUrl, isGoogleAuthUrl } from "./gemini-auth-state.mjs";
import { hasTaskTurnSignals } from "./task-policy.mjs";

/**
 * Conversation Pagination, Pinning, Search, Reading, Mutation, Media Token Refresh & Temporary Chat Engine (M03).
 *
 * Strictly isolated from sibling slot modules and pool implementations:
 * - Depends ONLY on Node built-in `node:crypto`, M01 (`relay-provider.mjs`), M02 (`turn-extractor.mjs`,
 *   `stream-rpc-parser.mjs`), and the injected `SlotRuntimeContext`.
 * - Zero disk writes, zero base64 media caching, zero whole-response text buffering.
 * - All per-slot state lives in a `WeakMap<runtime, SlotConvState>` so slot teardown frees memory cleanly.
 */

export { GENERATED_FILE_CHIP_SELECTOR };
export const GEMINI_APP_URL = "https://gemini.google.com/app";
export const DEFAULT_LIST_LIMIT = 40;
export const MAX_LIST_LIMIT = 100;
export const MAX_RPC_PAGES_PER_CALL = 10;
export const CONV_CACHE_TTL_MS = 20_000;
export const MAX_CONV_CACHE_ENTRIES = 8;
export const MAX_CONV_CACHE_BYTES = 4 * 1024 * 1024;
export const MEDIA_REGISTRY_TTL_MS = 30 * 60 * 1000;
export const VALID_CID_RE = /^[a-zA-Z0-9_-]{3,128}$/;

const CURSOR_PREFIX = "cur_v1_";
const MAX_RPC_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_MEDIA_REGISTRY_ENTRIES = 2000;
const MAX_DISPOSED_TEMP_IDS = 500;
const MAX_DOM_SCROLL_STEPS = 12;
const MAX_TITLE_LENGTH = 200;

const RPC_LIST_CONVERSATIONS = "MaZiqc";
const RPC_RENAME_CONVERSATION = "ESY5D";
const RPC_DELETE_CONVERSATION = "GzXR5e";
const RPC_PIN_CONVERSATION = "aPya6c";

const slotStates = new WeakMap();

function getSlotState(runtime) {
  if (!runtime || typeof runtime !== "object") {
    throw createRelayError(500, "PROXY_10808_ERROR", "Invalid slot runtime context");
  }
  let state = slotStates.get(runtime);
  if (!state) {
    state = {
      convCache: new Map(),
      convCacheBytes: 0,
      stalePageCids: new Set(),
      inFlightGetConv: new Map(),
      lastPinnedItems: [],
      knownTitles: new Map(),
      tempSessions: new Map(),
      tempAliasToId: new Map(),
      disposedTempIds: new Set(),
      deletedCids: new Set(),
      unpinnedCids: new Set(),
      pendingConfirmationCids: new Set(),
      mediaRegistry: new Map(),
      tempMediaRegistry: new Map(),
    };
    slotStates.set(runtime, state);
  }
  return state;
}

function createAbortError(reason) {
  if (reason instanceof Error && (reason.name === "AbortError" || reason.code === "ABORT_ERR")) {
    return reason;
  }
  const err = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted");
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

function isAbortLikeError(err) {
  return Boolean(
    err &&
      (err.name === "AbortError" ||
        err.code === "ABORT_ERR" ||
        err.cancelled === true ||
        /aborted|cancelled/i.test(String(err.message || "")))
  );
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function normalizeError(err, fallbackCode = "PROXY_10808_ERROR", fallbackMessage = "The upstream chat operation failed") {
  if (isAbortLikeError(err)) {
    return err;
  }
  if (err && typeof err.code === "string" && RELAY_ERROR_CODES.includes(err.code)) {
    const status = Number.isInteger(err.status) ? err.status : 500;
    return createRelayError(status, err.code, err.message || fallbackMessage, err.cause ?? null);
  }
  const msg = String(err?.message || "");
  if (/timeout|timed?\s*out/i.test(msg) || err?.name === "TimeoutError" || err?.code === "ETIMEDOUT") {
    return createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.", err);
  }
  if (/401|403|accounts\.google\.com|unauthorized|unauthenticated|auth.?expired|sign.?in/i.test(msg)) {
    return createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.", err);
  }
  if (/429|\/sorry\/|captcha|rate.?limit|busy/i.test(msg)) {
    return createRelayError(429, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.", err);
  }
  if (/not\s*found|未找到/i.test(msg)) {
    return createRelayError(404, "NOT_FOUND", msg || "The target chat was not found", err);
  }
  return createRelayError(502, fallbackCode, msg || fallbackMessage, err);
}

export function normalizeCid(rawCid) {
  if (rawCid === null || rawCid === undefined) return "";
  const str = String(rawCid).trim();
  if (!str) return "";
  return str.replace(/^c_/, "").trim();
}

/**
 * Classify a landed-page cid mismatch after navigating to /app/<cid>:
 * - "ok": landed on the target chat (or temp chat, exempt)
 * - "not_found": Gemini redirected to bare /app, no turns, and the sidebar
 *   rendered without this cid (or a not-found/deleted banner is shown) —
 *   the chat is confirmed missing upstream (deleted on Google side)
 * - "busy": anything else (different chat tab, login redirect, turns
 *   present, cid still in sidebar, or insufficient evidence) — transient,
 *   must never trigger ghost self-heal deletion.
 */
export function classifyPageCidMismatch({
  cid = "", landedCid = "", href = "", rawTurnCount = 0,
  sidebarHasCid = false, sidebarLinkCount = 0, notFoundText = false, isTemp = false,
} = {}) {
  if (isTemp) return "ok";
  const cleanCid = normalizeCid(cid);
  const landed = normalizeCid(landedCid);
  if (landed && cleanCid && landed === cleanCid) return "ok";
  if (landed && landed !== cleanCid) return "busy";
  const bareApp = /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?(?:app|agent)\/?([?#]|$)/i.test(String(href || ""));
  if (!bareApp) return "busy";
  if (Number(rawTurnCount || 0) > 0) return "busy";
  if (sidebarHasCid) return "busy";
  if (notFoundText) return "not_found";
  if (Number(sidebarLinkCount || 0) > 0) return "not_found";
  return "busy";
}

function assertValidCid(rawCid) {
  const cid = normalizeCid(rawCid);
  if (!cid || !VALID_CID_RE.test(cid)) {
    throw createRelayError(400, "NOT_FOUND", "Invalid chat identifier");
  }
  return cid;
}

function assertSlotNotLoginLocked(runtime) {
  if (typeof runtime?.isLoginLocked === "function" && runtime.isLoginLocked()) {
    throw createRelayError(503, "UPSTREAM_BUSY", "This slot is undergoing remote sign-in verification. Please try again later.");
  }
}

async function assertUserAuthorizedForRuntime(runtime, userId, cid = "", { allowInternalSharedRead = false, shareToken = "", userRole = "" } = {}) {
  const normUserId = String(userId ?? "").trim();
  if (!normUserId) {
    throw createRelayError(403, "FORBIDDEN", "The request is missing a valid user identifier");
  }
  if (typeof runtime?.isUserAuthorized === "function") {
    const allowed = await runtime.isUserAuthorized(normUserId, cid, { allowInternalSharedRead, shareToken, userRole });
    if (!allowed) {
      throw createRelayError(403, "FORBIDDEN", "The current user does not have permission to access this slot's chat resources");
    }
  }
  if (String(userRole).toLowerCase() !== "admin" && typeof runtime?.userId === "string" && runtime.userId.trim() && runtime.userId.trim() !== normUserId) {
    throw createRelayError(403, "FORBIDDEN", "You do not have permission to access slot chat resources across users");
  }
  if (String(userRole).toLowerCase() !== "admin" && runtime?.allowedUserIds instanceof Set && !runtime.allowedUserIds.has(normUserId)) {
    throw createRelayError(403, "FORBIDDEN", "The current user does not have permission to access this slot's chat resources");
  }
  if (String(userRole).toLowerCase() !== "admin" && Array.isArray(runtime?.allowedUserIds) && !runtime.allowedUserIds.map(String).includes(normUserId)) {
    throw createRelayError(403, "FORBIDDEN", "The current user does not have permission to access this slot's chat resources");
  }
  return normUserId;
}

function isTempCid(runtime, state, rawCid) {
  const cid = normalizeCid(rawCid);
  if (!cid) return false;
  if (state.tempSessions.has(cid)) return true;
  if (state.tempAliasToId.has(cid)) return true;
  if (state.disposedTempIds.has(cid)) return true;
  if (typeof runtime?.isTempSession === "function") {
    try {
      if (runtime.isTempSession(cid)) return true;
    } catch {}
  }
  return false;
}

function markDisposedTempId(state, id) {
  const norm = normalizeCid(id);
  if (!norm) return;
  if (state.disposedTempIds.has(norm)) {
    state.disposedTempIds.delete(norm);
  }
  state.disposedTempIds.add(norm);
  while (state.disposedTempIds.size > MAX_DISPOSED_TEMP_IDS) {
    const oldest = state.disposedTempIds.values().next().value;
    state.disposedTempIds.delete(oldest);
  }
}

async function runInSlotQueue(runtime, taskFn, { signal = null, timeoutMs = 45_000, priority = "normal", cid = "" } = {}) {
  throwIfAborted(signal);
  assertSlotNotLoginLocked(runtime);
  if (typeof runtime?.runConcurrentPageTask === "function") {
    return await runtime.runConcurrentPageTask(
      async (scopedRuntime) => {
        throwIfAborted(signal);
        assertSlotNotLoginLocked(runtime);
        return await taskFn(scopedRuntime);
      },
      { signal, timeoutMs, priority, cid }
    );
  }
  if (typeof runtime?.enqueue === "function") {
    return await runtime.enqueue(async () => {
      throwIfAborted(signal);
      assertSlotNotLoginLocked(runtime);
      return await taskFn(runtime);
    }, { signal, timeoutMs, priority });
  }
  return await raceWithSignal(taskFn(runtime), signal);
}

export function encodeConversationCursor({ mode = "rpc", token = null, offset = 0, query = "" } = {}) {
  const normalizedMode = mode === "dom" || mode === "search" ? mode : "rpc";
  const normalizedToken = typeof token === "string" && token.trim() ? token.trim() : null;
  const normalizedOffset = Number.isFinite(Number(offset)) && Number(offset) > 0 ? Math.trunc(Number(offset)) : 0;
  const normalizedQuery = String(query ?? "").trim();

  const payload = {
    v: 1,
    m: normalizedMode,
    t: normalizedToken,
    o: normalizedOffset,
    q: normalizedQuery,
  };
  return `${CURSOR_PREFIX}${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

export function decodeConversationCursor(cursor) {
  if (cursor === null || cursor === undefined) return null;
  const raw = String(cursor).trim();
  if (!raw) return null;

  if (raw.startsWith(CURSOR_PREFIX)) {
    const encoded = raw.slice(CURSOR_PREFIX.length);
    if (!encoded || !/^[A-Za-z0-9_-]{4,4096}$/.test(encoded)) {
      return null;
    }
    try {
      const json = Buffer.from(encoded, "base64url").toString("utf8");
      const parsed = JSON.parse(json);
      if (!parsed || typeof parsed !== "object") return null;
      const mode = parsed.m === "dom" || parsed.m === "search" ? parsed.m : "rpc";
      const token = typeof parsed.t === "string" && parsed.t.trim() ? parsed.t.trim() : null;
      const offset = Number.isFinite(Number(parsed.o)) && Number(parsed.o) > 0 ? Math.trunc(Number(parsed.o)) : 0;
      const query = typeof parsed.q === "string" ? parsed.q.trim() : "";
      return { mode, token, offset, query };
    } catch {
      return null;
    }
  }

  return {
    mode: "rpc",
    token: raw,
    offset: 0,
    query: "",
  };
}

function sanitizeConversationTitle(rawTitle, fallback = "Untitled Chat") {
  const cleaned = String(rawTitle ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || /^Google Account:/i.test(cleaned)) {
    return fallback;
  }
  return cleaned.slice(0, MAX_TITLE_LENGTH);
}

function parseUpstreamTimestamp(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "number" && Number.isFinite(val)) {
    if (val > 1e12 && val < 1e15) return Math.trunc(val);
    if (val > 1e9 && val < 1e12) return Math.trunc(val * 1000);
    return null;
  }
  if (Array.isArray(val) && val.length >= 1 && typeof val[0] === "number" && Number.isFinite(val[0])) {
    const sec = val[0];
    const nanos = typeof val[1] === "number" && Number.isFinite(val[1]) ? val[1] : 0;
    if (sec > 1e9 && sec < 1e12) {
      return Math.trunc(sec * 1000 + Math.floor(nanos / 1e6));
    }
  }
  return null;
}

function extractRowTimestamp(row) {
  if (!Array.isArray(row)) {
    return parseUpstreamTimestamp(row?.updatedAt ?? row?.timestamp ?? null);
  }
  const candidateIndices = [5, 4, 3, 2, 6];
  for (const idx of candidateIndices) {
    const ts = parseUpstreamTimestamp(row[idx]);
    if (ts !== null) return ts;
  }
  return null;
}

function extractRowPinnedFlag(row) {
  if (!row || typeof row !== "object") return false;
  if (!Array.isArray(row)) {
    return Boolean(row.pinned || row.isPinned);
  }
  const flagIndices = [2, 3, 4, 6, 7, 8, 9, 10];
  for (const idx of flagIndices) {
    if (row[idx] === true) return true;
  }
  return false;
}

function parseSingleMaZiqcRow(row, forcePinned = false) {
  if (!row || typeof row !== "object") return null;
  const rawCid = Array.isArray(row) ? row[0] : row.cid ?? row.id;
  if (typeof rawCid !== "string") return null;
  const cid = normalizeCid(rawCid);
  if (!cid || !VALID_CID_RE.test(cid)) return null;

  const rawTitle = Array.isArray(row) ? row[1] : row.title;
  const title = sanitizeConversationTitle(rawTitle, "Untitled Chat");
  const pinned = Boolean(forcePinned || extractRowPinnedFlag(row));
  const updatedAt = extractRowTimestamp(row);

  return {
    cid,
    id: cid,
    title,
    pinned,
    updatedAt,
    url: `${GEMINI_APP_URL}/${cid}`,
  };
}

export function parseMaZiqcResponse(parsed) {
  if (!parsed || typeof parsed !== "object") {
    return { rows: [], pinnedRows: [], nextToken: null };
  }

  let rawRows = [];
  let rawNextToken = null;
  let rawPinnedSection = null;

  if (Array.isArray(parsed)) {
    if (Array.isArray(parsed[0])) {
      rawRows = parsed[0];
      if (Array.isArray(parsed[2])) {
        rawPinnedSection = parsed[2];
      }
    } else if (Array.isArray(parsed[2])) {
      // Real Google Gemini MaZiqc payload shape: [null, continuationTokenOrNull, [regularRows...]]
      rawRows = parsed[2];
      rawPinnedSection = null;
    }
    if (typeof parsed[1] === "string" && parsed[1].trim()) {
      rawNextToken = parsed[1].trim();
    } else if (Array.isArray(parsed[1]) && typeof parsed[1][0] === "string" && parsed[1][0].trim()) {
      rawNextToken = parsed[1][0].trim();
    } else if (typeof parsed[0] === "string" && parsed[0].trim()) {
      rawNextToken = parsed[0].trim();
    }
  } else {
    if (Array.isArray(parsed.rows)) rawRows = parsed.rows;
    else if (Array.isArray(parsed.items)) rawRows = parsed.items;
    if (typeof parsed.nextToken === "string" && parsed.nextToken.trim()) {
      rawNextToken = parsed.nextToken.trim();
    }
    if (Array.isArray(parsed.pinnedRows)) rawPinnedSection = parsed.pinnedRows;
    else if (Array.isArray(parsed.pinnedItems)) rawPinnedSection = parsed.pinnedItems;
  }

  const pinnedIdSet = new Set();
  const pinnedByCid = new Map();
  const regularByCid = new Map();

  if (Array.isArray(rawPinnedSection)) {
    for (const entry of rawPinnedSection) {
      if (typeof entry === "string") {
        const cid = normalizeCid(entry);
        if (cid && VALID_CID_RE.test(cid)) pinnedIdSet.add(cid);
      } else {
        const item = parseSingleMaZiqcRow(entry, true);
        if (item) {
          pinnedIdSet.add(item.cid);
          if (!pinnedByCid.has(item.cid)) {
            pinnedByCid.set(item.cid, item);
          }
        }
      }
    }
  }

  for (const row of rawRows) {
    const item = parseSingleMaZiqcRow(row, false);
    if (!item) continue;
    const isPinned = item.pinned || pinnedIdSet.has(item.cid);
    if (isPinned) {
      const pinnedItem = { ...item, pinned: true };
      const existing = pinnedByCid.get(item.cid);
      if (!existing || (existing.title === "Untitled Chat" && pinnedItem.title !== "Untitled Chat")) {
        pinnedByCid.set(item.cid, pinnedItem);
      }
      regularByCid.delete(item.cid);
    } else if (!pinnedByCid.has(item.cid) && !regularByCid.has(item.cid)) {
      regularByCid.set(item.cid, item);
    }
  }

  return {
    rows: Array.from(regularByCid.values()),
    pinnedRows: Array.from(pinnedByCid.values()),
    nextToken: rawNextToken,
  };
}

// ============================================================================
// Bounded In-Memory Non-Temporary Conversation Metadata Cache
// ============================================================================

function estimateJsonBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return 0;
  }
}

function stripSignedMediaFromRawTurns(rawTurns) {
  if (!Array.isArray(rawTurns)) return [];
  return rawTurns.map((turn) => {
    if (!turn || typeof turn !== "object") return turn;
    const cloned = structuredClone(turn);
    if (Array.isArray(cloned.media)) {
      for (const m of cloned.media) {
        if (m && typeof m === "object" && typeof m.streamUrl === "string" && m.streamUrl.startsWith("/api/gemini/media/")) {
          delete m.streamUrl;
        }
        if (m && typeof m === "object" && typeof m.posterUrl === "string" && m.posterUrl.startsWith("/api/gemini/media/")) {
          delete m.posterUrl;
        }
      }
    }
    if (Array.isArray(cloned.userAttachments)) {
      for (const att of cloned.userAttachments) {
        if (att && typeof att === "object" && typeof att.streamUrl === "string" && att.streamUrl.startsWith("/api/gemini/media/")) {
          delete att.streamUrl;
        }
      }
    }
    if (Array.isArray(cloned.generatedFiles)) {
      for (const gf of cloned.generatedFiles) {
        if (gf && typeof gf === "object" && typeof gf.streamUrl === "string" && gf.streamUrl.startsWith("/api/gemini/media/")) {
          delete gf.streamUrl;
        }
      }
    }
    if (Array.isArray(cloned.richCards)) {
      for (const card of cloned.richCards) {
        if (card && typeof card === "object" && typeof card.thumbnailUrl === "string" && card.thumbnailUrl.startsWith("/api/gemini/media/")) {
          delete card.thumbnailUrl;
        }
      }
    }
    return cloned;
  });
}

function removeConvCacheEntry(runtime, state, cid) {
  const normCid = normalizeCid(cid);
  if (!normCid) return;
  const existing = state.convCache.get(normCid);
  if (existing) {
    state.convCache.delete(normCid);
    state.convCacheBytes = Math.max(0, state.convCacheBytes - existing.approxBytes);
  }
  if (runtime?.convCache instanceof Map) {
    runtime.convCache.delete(normCid);
  }
}

function getConvCacheEntry(runtime, state, cid) {
  const normCid = normalizeCid(cid);
  if (!normCid) return null;
  if (isTempCid(runtime, state, normCid)) {
    removeConvCacheEntry(runtime, state, normCid);
    return null;
  }
  // If runtime exposes an external convCache Map and an external caller deleted/cleared it, honor that invalidation.
  if (runtime?.convCache instanceof Map && !runtime.convCache.has(normCid)) {
    removeConvCacheEntry(runtime, state, normCid);
    return null;
  }
  const entry = state.convCache.get(normCid);
  if (!entry) return null;
  if (Date.now() - entry.at >= CONV_CACHE_TTL_MS) {
    removeConvCacheEntry(runtime, state, normCid);
    return null;
  }
  // Touch LRU order
  state.convCache.delete(normCid);
  state.convCache.set(normCid, entry);
  return entry;
}

// Media-only summary mirrored onto runtime.convCache so the Images Studio
// gallery / reference picker can see conversation images without a browser
// navigation. Carries re-signable upstream URLs (blob: kept as-is for later
// Node-side binding), never signed streamUrls, markdown, or prompts beyond
// the media's own alt/prompt label. mediaId uses the exact turn-extractor
// seed so gallery items match the chat turn's mediaId for refresh/remix.
export function summarizeConvCacheMedia(runtime, cid, rawTurns) {
  const normCid = normalizeCid(cid);
  const slotId = String(runtime?.slotId || "");
  const turns = [];
  const media = [];
  if (!Array.isArray(rawTurns)) return { turns, media };
  for (let turnIndex = 0; turnIndex < rawTurns.length; turnIndex += 1) {
    const turn = rawTurns[turnIndex];
    if (!turn || typeof turn !== "object" || turn.role === "user") continue;
    const turnMedia = [];
    const rawMedia = Array.isArray(turn.media) ? turn.media : [];
    for (const m of rawMedia) {
      if (!m || typeof m !== "object") continue;
      const kind = String(m.kind || "image").trim().toLowerCase();
      if (kind !== "image" && kind !== "video" && kind !== "audio") continue;
      let upstreamUrl = String(m.upstreamUrl || m.url || m.src || "").trim();
      if (upstreamUrl.startsWith("blob:") && typeof runtime?.resolveBlobMediaUrl === "function") {
        const resolved = String(runtime.resolveBlobMediaUrl(upstreamUrl) || "").trim();
        if (resolved) upstreamUrl = resolved;
      }
      if (!upstreamUrl) continue;
      if (!upstreamUrl.startsWith("blob:") && !isAllowedGoogleUrl(upstreamUrl)) continue;
      let posterUpstreamUrl = String(m.posterUpstreamUrl || m.posterUrl || m.poster || "").trim();
      if (posterUpstreamUrl.startsWith("blob:") && typeof runtime?.resolveBlobMediaUrl === "function") {
        const resolvedPoster = String(runtime.resolveBlobMediaUrl(posterUpstreamUrl) || "").trim();
        if (resolvedPoster) posterUpstreamUrl = resolvedPoster;
      }
      if (posterUpstreamUrl && !isAllowedGoogleUrl(posterUpstreamUrl)) posterUpstreamUrl = "";
      const turnSeed = `${slotId}|${normCid}|${turnIndex}|model`;
      const summary = {
        kind,
        mediaId:
          String(m.mediaId || "").trim() ||
          (isAllowedGoogleUrl(upstreamUrl)
            ? createStableId("med", `${turnSeed}|${kind}|${upstreamUrl}`)
            : ""),
        upstreamUrl,
        posterUpstreamUrl,
        alt: String(m.alt || "").trim().slice(0, 200),
        prompt: String(m.prompt || "").trim().slice(0, 600),
        width: Number.isFinite(Number(m.width)) && Number(m.width) > 0 ? Math.round(Number(m.width)) : 0,
        height: Number.isFinite(Number(m.height)) && Number(m.height) > 0 ? Math.round(Number(m.height)) : 0,
        aspectRatio: String(m.aspectRatio || "").trim(),
        mimeType: String(m.mimeType || "").trim(),
        durationSec: m.durationSec ?? null,
        turnIndex,
        cid: normCid,
      };
      turnMedia.push(summary);
      if (media.length < 96) media.push(summary);
    }
    if (turnMedia.length > 0) {
      turns.push({ turnIndex, role: "model", media: turnMedia });
    }
  }
  return { turns, media };
}

function setConvCacheEntry(runtime, state, cid, { title, pinned, taskMeta = null, model = "", mode = "", rawTurns }) {
  const normCid = normalizeCid(cid);
  if (!normCid) return;
  if (isDeletedCid(runtime, state, normCid)) {
    removeConvCacheEntry(runtime, state, normCid);
    return;
  }
  if (isTempCid(runtime, state, normCid)) {
    removeConvCacheEntry(runtime, state, normCid);
    return;
  }

  const sanitizedTurns = stripSignedMediaFromRawTurns(rawTurns);
  const cleanTaskMeta =
    taskMeta && typeof taskMeta === "object"
      ? {
          hasComputerUse: Boolean(taskMeta.hasComputerUse),
          planStatusText: String(taskMeta.planStatusText || ""),
          pendingConfirmation: Boolean(taskMeta.pendingConfirmation),
          ...(taskMeta.model ? { model: String(taskMeta.model) } : {}),
          ...(taskMeta.mode ? { mode: String(taskMeta.mode) } : {}),
        }
      : { hasComputerUse: false, planStatusText: "", pendingConfirmation: false };
  const entry = {
    cid: normCid,
    title: sanitizeConversationTitle(title, "Gemini"),
    pinned: Boolean(pinned),
    taskMeta: cleanTaskMeta,
    model: String(model || cleanTaskMeta.model || ""),
    mode: String(mode || cleanTaskMeta.mode || ""),
    rawTurns: sanitizedTurns,
    at: Date.now(),
    approxBytes: 0,
  };
  entry.approxBytes = estimateJsonBytes(entry);

  if (entry.approxBytes > MAX_CONV_CACHE_BYTES) {
    removeConvCacheEntry(runtime, state, normCid);
    return;
  }

  removeConvCacheEntry(runtime, state, normCid);

  while (
    state.convCache.size >= MAX_CONV_CACHE_ENTRIES ||
    state.convCacheBytes + entry.approxBytes > MAX_CONV_CACHE_BYTES
  ) {
    const oldestKey = state.convCache.keys().next().value;
    if (oldestKey === undefined) break;
    removeConvCacheEntry(runtime, state, oldestKey);
  }

  state.convCache.set(normCid, entry);
  state.convCacheBytes += entry.approxBytes;

  if (runtime?.convCache instanceof Map) {
    const mediaSummary = summarizeConvCacheMedia(runtime, normCid, sanitizedTurns);
    runtime.convCache.set(normCid, {
      cid: normCid,
      title: entry.title,
      pinned: entry.pinned,
      at: entry.at,
      updatedAt: entry.at,
      turnCount: sanitizedTurns.length,
      // Gallery/reference-picker merge source (see getImagesStudio): turns
      // carry media summaries only, flat `media` is the same items in order.
      turns: mediaSummary.turns,
      media: mediaSummary.media,
    });
  }
}

/**
 * Delete permanence: a cid is deleted if it is in the volatile RAM set OR a
 * durable tombstone exists (runtime.isDeletedCid, backed by SQLite). The
 * durable check is what survives restarts; the Google-side chat may still
 * exist upstream and must simply never be recorded/shown again.
 */
export function isDeletedCid(runtime, state, rawCid) {
  const cid = normalizeCid(rawCid);
  if (!cid) return false;
  if (state?.deletedCids?.has(cid)) return true;
  if (typeof runtime?.isDeletedCid === "function") {
    try { if (runtime.isDeletedCid(cid)) return true; } catch {}
  }
  return false;
}

export function invalidateConversationCache(runtime, cid = null) {
  if (!runtime || typeof runtime !== "object") return;
  const state = slotStates.get(runtime);
  if (cid === null || cid === undefined || String(cid).trim() === "") {
    if (state) {
      state.convCache.clear();
      state.convCacheBytes = 0;
      const curUrl = String(runtime.page?.url?.() || "");
      const m = curUrl.match(/\/app\/([a-zA-Z0-9_-]+)/);
      if (m) state.stalePageCids.add(normalizeCid(m[1]));
    }
    if (runtime.convCache instanceof Map) {
      runtime.convCache.clear();
    }
    return;
  }
  const normCid = normalizeCid(cid);
  if (!normCid) return;
  if (state) {
    removeConvCacheEntry(runtime, state, normCid);
    state.stalePageCids.add(normCid);
  } else if (runtime.convCache instanceof Map) {
    runtime.convCache.delete(normCid);
  }
}

/**
 * Evict every piece of runtime state for a deleted cid and remember it in the
 * RAM set (the durable tombstone in SQLite is the source of truth).
 */
export function purgeConversationRuntimeState(runtime, cid) {
  if (!runtime || typeof runtime !== "object") return false;
  const normCid = normalizeCid(cid);
  if (!normCid) return false;
  const state = slotStates.get(runtime);
  if (state) {
    state.deletedCids.add(normCid);
    const inFlight = state.inFlightGetConv.get(normCid);
    if (inFlight) {
      try { inFlight.controller?.abort?.("conversation_deleted"); } catch {}
      state.inFlightGetConv.delete(normCid);
    }
    removeConvCacheEntry(runtime, state, normCid);
    state.lastPinnedItems = (state.lastPinnedItems || []).filter((i) => normalizeCid(i?.cid) !== normCid);
    state.knownTitles.delete(normCid);
    state.pendingConfirmationCids.delete(normCid);
    state.stalePageCids.add(normCid);
    for (const [id, rec] of Array.from(state.mediaRegistry.entries())) {
      if (normalizeCid(rec?.cid) === normCid) state.mediaRegistry.delete(id);
    }
    for (const [id, rec] of Array.from(state.tempMediaRegistry.entries())) {
      if (normalizeCid(rec?.cid) === normCid) state.tempMediaRegistry.delete(id);
    }
  }
  if (runtime.convCache instanceof Map) runtime.convCache.delete(normCid);
  return true;
}

// ============================================================================
// Bounded Media Registry (User-Scoped Ownership & URL Rotation Matching)
// ============================================================================

function pruneMediaRegistry(map) {
  const now = Date.now();
  for (const [key, entry] of map) {
    if (now - entry.updatedAt > MEDIA_REGISTRY_TTL_MS) {
      map.delete(key);
    }
  }
  while (map.size > MAX_MEDIA_REGISTRY_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function getUrlOriginAndPath(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    return `${u.origin}${u.pathname}`;
  } catch {
    return "";
  }
}

function registerMediaOwnership(state, { isTemp, cid, slotId, userId, record }) {
  if (!record || !record.mediaId || !record.upstreamUrl) return;
  const registry = isTemp ? state.tempMediaRegistry : state.mediaRegistry;
  pruneMediaRegistry(registry);

  const existing = registry.get(record.mediaId);
  const authorizedUsers = existing && existing.cid === cid ? new Set(existing.authorizedUsers) : new Set();
  if (userId) {
    authorizedUsers.add(userId);
  }

  const next = {
    mediaId: record.mediaId,
    cid,
    slotId: String(slotId || ""),
    kind: record.kind || "image",
    upstreamUrl: record.upstreamUrl,
    fallbackUrl: record.fallbackUrl || existing?.fallbackUrl || "",
    posterUpstreamUrl: record.posterUpstreamUrl || "",
    urlPathKey: getUrlOriginAndPath(record.upstreamUrl),
    filename: record.filename || "media.bin",
    mimeType: record.mimeType || "application/octet-stream",
    turnIndex: Number.isInteger(record.turnIndex) ? record.turnIndex : existing?.turnIndex ?? -1,
    slotKind: record.slotKind || existing?.slotKind || "media",
    itemIndex: Number.isInteger(record.itemIndex) ? record.itemIndex : existing?.itemIndex ?? -1,
    kindOrdinal: Number.isInteger(record.kindOrdinal) ? record.kindOrdinal : existing?.kindOrdinal ?? -1,
    authorizedUsers,
    updatedAt: Date.now(),
  };

  registry.delete(record.mediaId);
  registry.set(record.mediaId, next);
}

function purgeMediaRegistryForCid(map, cid) {
  const normCid = normalizeCid(cid);
  if (!normCid) return;
  for (const [mediaId, entry] of map) {
    if (entry.cid === normCid) {
      map.delete(mediaId);
    }
  }
}

// ============================================================================
// Upstream Page Checks & Bounded Streaming `batchexecute` RPC
// ============================================================================

function inspectPageUrlForErrors(pageUrl) {
  const url = String(pageUrl || "");
  if (url.includes("/sorry/")) {
    throw createRelayError(429, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.");
  }
  if (isGoogleAuthUrl(url)) {
    throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
  }
}

function mapBatchRpcErrorCode(rawErrorBlock) {
  const nums = [];
  const collect = (val, depth = 0) => {
    if (depth > 4) return;
    if (typeof val === "number" && Number.isFinite(val)) nums.push(val);
    else if (Array.isArray(val)) {
      for (const item of val) collect(item, depth + 1);
    }
  };
  collect(rawErrorBlock);
  if (nums.includes(16) || nums.includes(401)) {
    return createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
  }
  if (nums.includes(7) || nums.includes(403)) {
    return createRelayError(403, "FORBIDDEN", "The upstream refused to perform this chat operation");
  }
  if (nums.includes(5) || nums.includes(404)) {
    return createRelayError(404, "NOT_FOUND", "The upstream could not find the target chat");
  }
  if (nums.includes(8) || nums.includes(429) || nums.includes(14)) {
    return createRelayError(429, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.");
  }
  if (nums.includes(4) || nums.includes(504)) {
    return createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.");
  }
  return createRelayError(502, "PROXY_10808_ERROR", "The upstream chat RPC failed");
}

function extractWrbResultFromFrames(frames, rpcId) {
  for (const frame of frames) {
    if (!Array.isArray(frame)) continue;
    for (const entry of frame) {
      if (!Array.isArray(entry) || entry[0] !== "wrb.fr" || entry[1] !== rpcId) continue;
      if (entry[5] !== undefined && entry[5] !== null) {
        return { ok: false, rpcError: mapBatchRpcErrorCode(entry[5]) };
      }
      if (typeof entry[2] === "string") {
        try {
          return { ok: true, parsed: JSON.parse(entry[2]) };
        } catch (err) {
          return { ok: false, reason: "invalid_wrb_json", cause: err };
        }
      }
      if (entry[2] === null || entry[2] === undefined) {
        return { ok: true, parsed: null };
      }
    }
  }
  return { ok: false, reason: "no_wrb_match" };
}

/**
 * Executes a Gemini `batchexecute` RPC inside the authenticated page context using bounded
 * ReadableStream incremental reading (ZERO whole-response buffering, hard 4 MiB byte cap),
 * then decodes frames on the Node side with M02 `StreamGenerateFrameDecoder`.
 */
async function executeBatchRpc(
  page,
  { rpcId, payloadArray, timeoutMs = 15_000, maxBytes = MAX_RPC_STREAM_BYTES, signal = null } = {}
) {
  throwIfAborted(signal);
  if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
    throw createRelayError(502, "PROXY_10808_ERROR", "The slot browser page is not ready yet.");
  }

  const raw = await raceWithSignal(
    page.evaluate(
      async ({ rpcId: targetRpcId, payloadStr, timeoutMs: reqTimeout, maxBytes: capBytes }) => {
        const w = window.WIZ_global_data || {};
        const at = String(w.SNlM0e || "").trim();
        if (!at) return { ok: false, reason: "no_wiz_at" };

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), reqTimeout);
        let reader = null;
        try {
          const qs = new URLSearchParams({
            rpcids: targetRpcId,
            "source-path": "/app",
            bl: w.cfb2h || "boq_gemini-web-uiserver_20261125.05_p0",
            "f.sid": w.FdrFJe || "",
            hl: "en",
            _reqid: String(Math.floor(100000 + Math.random() * 899999)),
            rt: "c",
          });
          const fReq = JSON.stringify([[[targetRpcId, payloadStr, null, "generic"]]]);
          const body = new URLSearchParams({ "f.req": fReq, at }).toString();

          const res = await fetch(`https://gemini.google.com/_/BardChatUi/data/batchexecute?${qs.toString()}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
              "X-Same-Domain": "1",
            },
            body,
            credentials: "include",
            signal: ctrl.signal,
          });

          const finalUrl = String(res.url || "");
          if (finalUrl.includes("/sorry/")) {
            return { ok: false, status: 429, reason: "captcha" };
          }
          const isAuthRedirect = (() => {
            try {
              const base = typeof location !== "undefined" && location?.href ? location.href : "https://gemini.google.com";
              const u = new URL(finalUrl, base);
              const h = u.hostname.toLowerCase();
              return (
                h === "accounts.google.com" ||
                h.endsWith(".accounts.google.com") ||
                h === "accounts.youtube.com" ||
                h === "myaccount.google.com" ||
                h === "consent.google.com" ||
                /\b(ServiceLogin|accountchooser|signin\/v[23]|Logout|challenge)\b/i.test(u.pathname || "")
              );
            } catch {
              return false;
            }
          })();
          if (isAuthRedirect) {
            return { ok: false, status: 401, reason: "auth_expired" };
          }
          if (res.status === 401 || res.status === 403) {
            return { ok: false, status: res.status, reason: "auth_expired" };
          }
          if (res.status === 429) {
            return { ok: false, status: 429, reason: "rate_limited" };
          }
          if (!res.ok) {
            return { ok: false, status: res.status, reason: "http_error" };
          }
          if (!res.body || typeof res.body.getReader !== "function") {
            return { ok: false, status: res.status, reason: "empty_body" };
          }

          reader = res.body.getReader();
          const decoder = new TextDecoder("utf-8", { fatal: false });
          const chunks = [];
          let totalBytes = 0;

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            totalBytes += value.byteLength;
            if (totalBytes > capBytes) {
              ctrl.abort();
              await reader.cancel().catch(() => {});
              return { ok: false, status: 502, reason: "response_too_large" };
            }
            const piece = decoder.decode(value, { stream: true });
            if (piece) chunks.push(piece);
          }

          const tail = decoder.decode();
          if (tail) chunks.push(tail);
          return { ok: true, status: res.status, chunks };
        } catch (err) {
          if (err?.name === "AbortError") {
            return { ok: false, status: 504, reason: "timeout" };
          }
          return { ok: false, reason: "fetch_error", message: String(err?.message || "fetch_failed") };
        } finally {
          clearTimeout(timer);
          if (reader) {
            try {
              reader.releaseLock();
            } catch {}
          }
        }
      },
      {
        rpcId,
        payloadStr: JSON.stringify(payloadArray),
        timeoutMs,
        maxBytes,
      }
    ),
    signal
  );

  if (!raw || !raw.ok) {
    if (raw?.reason === "auth_expired") {
      return {
        ok: false,
        fatalError: createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again."),
      };
    }
    if (raw?.reason === "captcha" || raw?.reason === "rate_limited") {
      return {
        ok: false,
        fatalError: createRelayError(429, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later."),
      };
    }
    if (raw?.reason === "timeout") {
      return {
        ok: false,
        fatalError: createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry."),
      };
    }
    if (raw?.reason === "response_too_large") {
      return {
        ok: false,
        fatalError: createRelayError(502, "PROXY_10808_ERROR", "The upstream chat RPC response exceeds the safety size limit"),
      };
    }
    if (raw?.reason === "http_error" && raw?.status >= 500) {
      return {
        ok: false,
        fatalError: createRelayError(502, "PROXY_10808_ERROR", `The upstream chat endpoint returned HTTP ${raw.status}`),
      };
    }
    return { ok: false, reason: raw?.reason || "rpc_unavailable", status: raw?.status || 0 };
  }

  const decoder = new StreamGenerateFrameDecoder({ maxFrameBytes: maxBytes });
  const frames = [];
  try {
    for (const chunk of raw.chunks || []) {
      const nextFrames = decoder.push(chunk);
      if (nextFrames.length > 0) frames.push(...nextFrames);
    }
    const tailFrames = decoder.flush();
    if (tailFrames.length > 0) frames.push(...tailFrames);
  } catch (err) {
    return { ok: false, reason: "frame_decode_failed", cause: err };
  }

  const wrb = extractWrbResultFromFrames(frames, rpcId);
  if (wrb.rpcError) {
    return { ok: false, fatalError: wrb.rpcError };
  }
  if (!wrb.ok) {
    return { ok: false, reason: wrb.reason || "no_wrb_match" };
  }
  return { ok: true, status: raw.status, parsed: wrb.parsed };
}

// ============================================================================
// Sidebar DOM Cooperative Scrapers & Action Helpers
// ============================================================================

async function scrapeSidebarDomSnapshot(page) {
  if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
    return { items: [], pinnedItems: [], taskItems: [], canScrollMore: false };
  }
  try {
    return await page.evaluate(() => {
      const root = document.querySelector("bard-sidenav, [data-test-id='sidenav'], nav") || document;
      const nodes = root.querySelectorAll(
        'gem-nav-list-item[data-conversation-id], gem-nav-list-item[data-test-id="conversation"], [data-test-id="conversation-item"], a.gem-nav-list-item[href*="/app/"], a.gem-nav-list-item[href*="/agent/"], [aria-label="Recent chats"] a[href*="/app/"], [aria-label*="Pinned" i] a[href*="/app/"], [aria-label*="Pinned" i] a[href*="/agent/"], [aria-label*="已置顶"] a[href*="/app/"], [aria-label*="已置顶"] a[href*="/agent/"], a[href*="/agent/"]'
      );

      const seen = new Set();
      const items = [];
      const pinnedItems = [];
      const taskItems = [];

      const isElementPinned = (el) => {
        if (
          el.getAttribute("data-pinned") === "true" ||
          el.getAttribute("aria-pinned") === "true" ||
          el.classList.contains("pinned") ||
          el.classList.contains("is-pinned")
        ) {
          return true;
        }
        const pinnedContainer = el.closest(
          '[aria-label*="Pinned" i], [aria-label*="已置顶"], [data-test-id*="pinned" i], [data-section="pinned"], .pinned-conversations, .pinned-list'
        );
        if (pinnedContainer) return true;
        if (
          el.querySelector(
            '[data-test-id*="pin-icon" i], [data-pinned="true"], mat-icon[data-mat-icon-name="keep"], mat-icon[data-mat-icon-name="push_pin"], .pin-indicator'
          )
        ) {
          return true;
        }
        return false;
      };

      for (const el of nodes) {
        let cid = "";
        let isAgentRoute = false;
        const attrId =
          el.getAttribute("data-conversation-id") ||
          el.closest("[data-conversation-id]")?.getAttribute("data-conversation-id") ||
          "";
        if (attrId) {
          cid = attrId.replace(/^c_/, "").trim();
        }
        const anchor = el.tagName.toLowerCase() === "a" ? el : el.querySelector('a[href*="/app/"], a[href*="/agent/"]');
        if (anchor) {
          const href = String(anchor.getAttribute("href") || "");
          const isAuthHref = (() => {
            try {
              const base = typeof location !== "undefined" && location?.href ? location.href : "https://gemini.google.com";
              const u = new URL(href, base);
              const h = u.hostname.toLowerCase();
              return (
                h === "accounts.google.com" ||
                h.endsWith(".accounts.google.com") ||
                h === "accounts.youtube.com" ||
                h === "myaccount.google.com" ||
                h === "consent.google.com" ||
                /\b(ServiceLogin|accountchooser|signin\/v[23]|Logout|challenge)\b/i.test(u.pathname || "")
              );
            } catch {
              return false;
            }
          })();
          if (isAuthHref) continue;
          const m = href.match(/\/(app|agent)\/([a-zA-Z0-9_-]+)/);
          if (m) {
            if (m[1] === "agent") isAgentRoute = true;
            if (!cid) cid = m[2];
          }
        }
        if (!cid || cid.length < 3 || seen.has(cid)) continue;
        seen.add(cid);

        const titleEl = el.querySelector("span.title-text, .title-text, .conversation-title");
        let title = String(titleEl?.textContent || "")
          .trim()
          .replace(/\s+/g, " ");
        if (!title) {
          const aria = String(anchor?.getAttribute("aria-label") || el.getAttribute("aria-label") || "").trim();
          if (aria && !/^Google Account:/i.test(aria)) title = aria;
        }
        if (!title) {
          const raw = String(anchor?.textContent || el.textContent || "")
            .trim()
            .replace(/\s+/g, " ");
          if (raw && !/^Google Account:/i.test(raw)) title = raw;
        }

        const pinned = isElementPinned(el);
        const isGenerating = Boolean(
          el.classList.contains("pending-animation") || anchor?.classList.contains("pending-animation")
        );
        const trailingSlot = el.querySelector(".trailing-slot-content");
        const pendingConfirmation = Boolean(
          el.getAttribute("data-pending-confirmation") === "true" ||
            (trailingSlot &&
              trailingSlot.querySelector("mat-icon, gem-icon, svg") &&
              !trailingSlot.querySelector("button[aria-label*='More' i], button[aria-label*='options' i]"))
        );
        const entry = {
          cid,
          id: cid,
          title: !title || /^Google Account:/i.test(title) ? "Untitled Chat" : title,
          pinned,
          isGenerating,
          pendingConfirmation,
          updatedAt: null,
          ...(isAgentRoute ? { mode: "task", hasTask: true } : {}),
          url: isAgentRoute
            ? `https://gemini.google.com/agent/${cid}`
            : `https://gemini.google.com/app/${cid}`,
        };

        if (pinned) pinnedItems.push(entry);
        else if (isAgentRoute) taskItems.push(entry);
        else items.push(entry);
      }

      const scroller =
        root.querySelector('[aria-label="Recent chats"], .conversations-container, .sidenav-scroll-container') ||
        document.querySelector("bard-sidenav");
      const canScrollMore = Boolean(
        scroller && scroller.scrollHeight > scroller.clientHeight + scroller.scrollTop + 20
      );

      return { items, pinnedItems, taskItems, canScrollMore };
    });
  } catch {
    return { items: [], pinnedItems: [], taskItems: [], canScrollMore: false };
  }
}

async function ensureSidebarExpanded(page) {
  if (!page || (typeof page.isClosed === "function" && page.isClosed())) return;
  const didExpand = await page
    .evaluate(() => {
      const sidenav = document.querySelector("bard-sidenav");
      const isCollapsed = Boolean(
        sidenav && sidenav.classList.contains("collapsed") && !sidenav.classList.contains("sidenav-open")
      );
      const openBtn = document.querySelector(
        'button[aria-label="Open sidebar"], button[aria-expanded="false"][aria-label*="sidebar" i], button[aria-expanded="false"][aria-label*="边栏"], button[aria-expanded="false"][aria-label*="菜单"]'
      );
      if (openBtn && (isCollapsed || openBtn.getAttribute("aria-expanded") === "false")) {
        openBtn.click();
        return true;
      }
      return false;
    })
    .catch(() => false);

  if (didExpand && typeof page.waitForTimeout === "function") {
    await page.waitForTimeout(350);
  }
}

async function scrollSidebarDomForList(page, neededRegularCount) {
  await ensureSidebarExpanded(page);
  let snapshot = await scrapeSidebarDomSnapshot(page);
  let prevTotal = snapshot.items.length + snapshot.pinnedItems.length;
  let stagnantRounds = 0;

  for (let step = 0; step < MAX_DOM_SCROLL_STEPS; step++) {
    if (snapshot.items.length >= neededRegularCount) break;
    if (!snapshot.canScrollMore && stagnantRounds >= 1) break;

    const scrolled = await page
      .evaluate(() => {
        const scroller =
          document.querySelector('[aria-label="Recent chats"], .conversations-container, .sidenav-scroll-container') ||
          document.querySelector("bard-sidenav");
        if (!scroller) return false;
        const before = scroller.scrollTop;
        const stepPx = Math.max(480, scroller.clientHeight || 480);
        scroller.scrollTop = Math.min(scroller.scrollHeight, before + stepPx);
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        return scroller.scrollTop > before || scroller.scrollHeight > scroller.clientHeight;
      })
      .catch(() => false);

    if (!scrolled) break;
    if (typeof page.waitForTimeout === "function") {
      await page.waitForTimeout(150);
    }

    snapshot = await scrapeSidebarDomSnapshot(page);
    const curTotal = snapshot.items.length + snapshot.pinnedItems.length;
    if (curTotal <= prevTotal) {
      stagnantRounds += 1;
      if (stagnantRounds >= 2) break;
    } else {
      stagnantRounds = 0;
      prevTotal = curTotal;
    }
  }

  return snapshot;
}

function toConversationSummaryDTO(raw, state, forcePinned = null) {
  const cid = normalizeCid(raw?.cid ?? raw?.id);
  const pinned = forcePinned !== null ? Boolean(forcePinned) : Boolean(raw?.pinned);
  const isTask = Boolean(
    String(raw?.mode || "").trim().toLowerCase() === "task" ||
      raw?.hasTask === true ||
      (typeof raw?.url === "string" && /\/agent\//i.test(raw.url))
  );
  let title = sanitizeConversationTitle(raw?.title, "Untitled Chat");
  if (title === "Untitled Chat" && state.knownTitles.has(cid)) {
    title = state.knownTitles.get(cid);
  } else if (title !== "Untitled Chat") {
    state.knownTitles.set(cid, title);
  }
  return {
    cid,
    id: cid,
    title,
    pinned,
    isGenerating: Boolean(raw?.isGenerating),
    pendingConfirmation: Boolean(raw?.pendingConfirmation || state.pendingConfirmationCids.has(cid)),
    updatedAt: raw?.updatedAt ?? null,
    ...(isTask ? { mode: "task", hasTask: true } : {}),
    url: isTask ? `https://gemini.google.com/agent/${cid}` : `${GEMINI_APP_URL}/${cid}`,
    isTemp: false,
  };
}

function matchesSearchKeyword(item, needle) {
  if (!needle) return true;
  const title = String(item?.title || "").toLowerCase();
  const cid = String(item?.cid || "").toLowerCase();
  return title.includes(needle) || cid.includes(needle);
}

// ============================================================================
// 1. listConversations(runtime, { cursor, limit, query })
// ============================================================================

export async function listConversations(
  runtime,
  { cursor = "", limit = DEFAULT_LIST_LIMIT, query = "", q = "", force = false, signal = null } = {}
) {
  const state = getSlotState(runtime);
  const keyword = String(query || q || "").trim();
  const needle = keyword.toLowerCase();
  const numericLimit = Number(limit);
  const effectiveLimit = Number.isFinite(numericLimit)
    ? Math.max(1, Math.min(MAX_LIST_LIMIT, Math.trunc(numericLimit)))
    : DEFAULT_LIST_LIMIT;

  const decodedCursor = decodeConversationCursor(cursor);
  // If search keyword changed relative to cursor query, restart from page 1 cleanly
  const activeCursor =
    decodedCursor && decodedCursor.query && decodedCursor.query !== keyword ? null : decodedCursor;

  return await runInSlotQueue(
    runtime,
    async (execRt = runtime) => {
      const rt = execRt || runtime;
      try {
        await rt.ensureReady?.();
        const page = rt.page;
        if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
          return { items: [], pinnedItems: [], nextCursor: null, hasMore: false };
        }

        inspectPageUrlForErrors(page.url?.());
        if (!isGeminiAppUrl(page.url?.())) {
          await page.goto(GEMINI_APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
          inspectPageUrlForErrors(page.url?.());
        }

        // Non-destructive sidebar DOM snapshot for pinned partition & recent head synergy
        const domPreScan = await scrapeSidebarDomSnapshot(page);
        const domTaskByCid = new Map();
        for (const tItem of domPreScan.taskItems || []) {
          if (!isTempCid(runtime, state, tItem.cid) && !isDeletedCid(runtime, state, tItem.cid)) {
            domTaskByCid.set(tItem.cid, toConversationSummaryDTO({ ...tItem, mode: "task", hasTask: true }, state, false));
          }
        }
        const domPinnedByCid = new Map();
        for (const pItem of domPreScan.pinnedItems) {
          if (
            !isTempCid(runtime, state, pItem.cid) &&
            !isDeletedCid(runtime, state, pItem.cid) &&
            !state.unpinnedCids.has(pItem.cid)
          ) {
            domPinnedByCid.set(pItem.cid, toConversationSummaryDTO(pItem, state, true));
          }
        }

        // Preserve pinned items across paginated pages (frontend app-store overwrites pinnedConversations on each response)
        const pinnedByCid = new Map();
        if (activeCursor) {
          for (const prevPinned of state.lastPinnedItems) {
            if (
              !isTempCid(runtime, state, prevPinned.cid) &&
              !isDeletedCid(runtime, state, prevPinned.cid) &&
              !state.unpinnedCids.has(prevPinned.cid)
            ) {
              pinnedByCid.set(prevPinned.cid, { ...prevPinned, pinned: true });
            }
          }
        }
        for (const [cid, pItem] of domPinnedByCid) {
          pinnedByCid.set(cid, pItem);
        }

        const preferDomMode = activeCursor?.mode === "dom";
        let rpcAvailable = !preferDomMode;
        const collectedRegular = [];
        const seenRegularCids = new Set();

        let rpcToken = activeCursor && activeCursor.mode !== "dom" ? activeCursor.token : null;
        let skipInFirstRpcPage = activeCursor && activeCursor.mode !== "dom" ? activeCursor.offset : 0;
        let nextCursor = null;
        let hasMore = false;
        let pagesFetched = 0;
        let rpcSucceededAtLeastOnce = false;
        const visitedTokens = new Set();

        if (rpcAvailable) {
          while (pagesFetched < MAX_RPC_PAGES_PER_CALL) {
            throwIfAborted(signal);
            const currentToken = rpcToken;
            if (currentToken) {
              if (visitedTokens.has(currentToken)) break;
              visitedTokens.add(currentToken);
            }

            const fetchSize = keyword ? Math.max(effectiveLimit, DEFAULT_LIST_LIMIT) : Math.max(effectiveLimit, 40);
            const rpcRes = await executeBatchRpc(page, {
              rpcId: RPC_LIST_CONVERSATIONS,
              payloadArray: [fetchSize, currentToken || null, [0, null, 1]],
              timeoutMs: 15_000,
              signal,
            });

            if (rpcRes.fatalError) {
              throw rpcRes.fatalError;
            }
            if (!rpcRes.ok) {
              if (!rpcSucceededAtLeastOnce) {
                rpcAvailable = false;
              }
              break;
            }

            rpcSucceededAtLeastOnce = true;
            pagesFetched += 1;

            const parsed = parseMaZiqcResponse(rpcRes.parsed);

            // Merge pinned rows discovered in RPC response
            for (const pRow of parsed.pinnedRows) {
              if (isTempCid(runtime, state, pRow.cid) || isDeletedCid(runtime, state, pRow.cid)) continue;
              state.unpinnedCids.delete(pRow.cid);
              const dto = toConversationSummaryDTO(pRow, state, true);
              pinnedByCid.set(dto.cid, dto);
            }

            // Filter regular rows on this RPC page (excluding temp & deleted & pinned & keyword mismatches)
            const pageRegularMatches = [];
            for (const row of parsed.rows) {
              if (isTempCid(runtime, state, row.cid) || isDeletedCid(runtime, state, row.cid)) continue;
              if (pinnedByCid.has(row.cid) || domPinnedByCid.has(row.cid)) {
                const existing = pinnedByCid.get(row.cid);
                const dto = toConversationSummaryDTO(row, state, true);
                if (!existing || (existing.title === "Untitled Chat" && dto.title !== "Untitled Chat")) {
                  pinnedByCid.set(dto.cid, dto);
                }
                continue;
              }
              const dto = toConversationSummaryDTO(row, state, false);
              if (!matchesSearchKeyword(dto, needle)) continue;
              pageRegularMatches.push(dto);
            }

            // Apply intra-page offset if resuming mid-page from previous cursor
            const startIdx = Math.min(skipInFirstRpcPage, pageRegularMatches.length);
            skipInFirstRpcPage = 0;

            let consumedFromThisPage = startIdx;
            for (let i = startIdx; i < pageRegularMatches.length; i++) {
              const candidate = pageRegularMatches[i];
              consumedFromThisPage = i + 1;
              if (seenRegularCids.has(candidate.cid)) continue;
              seenRegularCids.add(candidate.cid);
              collectedRegular.push(candidate);

              if (collectedRegular.length >= effectiveLimit) {
                // Check if more items remain in THIS RPC page or in upstream continuation token
                const remainingInPage = pageRegularMatches.slice(consumedFromThisPage).some((r) => !seenRegularCids.has(r.cid));
                const upstreamNext =
                  parsed.nextToken && parsed.nextToken !== currentToken && !visitedTokens.has(parsed.nextToken)
                    ? parsed.nextToken
                    : null;

                if (remainingInPage) {
                  hasMore = true;
                  nextCursor = encodeConversationCursor({
                    mode: keyword ? "search" : "rpc",
                    token: currentToken || null,
                    offset: consumedFromThisPage,
                    query: keyword,
                  });
                } else if (upstreamNext) {
                  hasMore = true;
                  nextCursor = encodeConversationCursor({
                    mode: keyword ? "search" : "rpc",
                    token: upstreamNext,
                    offset: 0,
                    query: keyword,
                  });
                } else {
                  hasMore = false;
                  nextCursor = null;
                }
                break;
              }
            }

            if (collectedRegular.length >= effectiveLimit) {
              break;
            }

            const upstreamNext =
              parsed.nextToken && parsed.nextToken !== currentToken && !visitedTokens.has(parsed.nextToken)
                ? parsed.nextToken
                : null;

            if (!upstreamNext) {
              hasMore = false;
              nextCursor = null;
              break;
            }

            rpcToken = upstreamNext;
            if (pagesFetched >= MAX_RPC_PAGES_PER_CALL) {
              hasMore = true;
              nextCursor = encodeConversationCursor({
                mode: keyword ? "search" : "rpc",
                token: upstreamNext,
                offset: 0,
                query: keyword,
              });
              break;
            }
          }

          // Merge live top sidebar Recent items omitted by MaZiqc on page 1 (e.g. active Canvas/immersive threads)
          if (!activeCursor && rpcSucceededAtLeastOnce && domPreScan.items.length > 0) {
            const domHeadItems = [];
            for (const rItem of domPreScan.items) {
              if (isTempCid(runtime, state, rItem.cid) || isDeletedCid(runtime, state, rItem.cid)) continue;
              if (pinnedByCid.has(rItem.cid) || seenRegularCids.has(rItem.cid)) continue;
              const dto = toConversationSummaryDTO(rItem, state, false);
              if (!matchesSearchKeyword(dto, needle)) continue;
              seenRegularCids.add(dto.cid);
              domHeadItems.push(dto);
            }
            if (domHeadItems.length > 0) {
              collectedRegular.unshift(...domHeadItems);
              if (collectedRegular.length > effectiveLimit) {
                collectedRegular.length = effectiveLimit;
              }
            }
          }
        }

        // Fallback to sidebar DOM incremental scrolling if MaZiqc is unavailable or cursor mode is "dom"
        if (!rpcAvailable || (!rpcSucceededAtLeastOnce && collectedRegular.length === 0)) {
          const domOffset = activeCursor?.mode === "dom" ? activeCursor.offset : 0;
          const neededCount = keyword ? domOffset + effectiveLimit + 40 : domOffset + effectiveLimit + 1;
          const domSnap = await scrollSidebarDomForList(page, neededCount);

          for (const pItem of domSnap.pinnedItems) {
            if (
              isTempCid(runtime, state, pItem.cid) ||
              isDeletedCid(runtime, state, pItem.cid) ||
              state.unpinnedCids.has(pItem.cid)
            ) {
              continue;
            }
            pinnedByCid.set(pItem.cid, toConversationSummaryDTO(pItem, state, true));
          }

          for (const tItem of domSnap.taskItems || []) {
            if (isTempCid(runtime, state, tItem.cid) || isDeletedCid(runtime, state, tItem.cid)) continue;
            domTaskByCid.set(tItem.cid, toConversationSummaryDTO({ ...tItem, mode: "task", hasTask: true }, state, false));
          }

          const domRegular = [];
          const seenDom = new Set();
          for (const rItem of domSnap.items) {
            if (isTempCid(runtime, state, rItem.cid) || isDeletedCid(runtime, state, rItem.cid)) continue;
            if (pinnedByCid.has(rItem.cid) || seenDom.has(rItem.cid)) continue;
            const dto = toConversationSummaryDTO(rItem, state, false);
            if (!matchesSearchKeyword(dto, needle)) continue;
            seenDom.add(dto.cid);
            domRegular.push(dto);
          }

          const pageSlice = domRegular.slice(domOffset, domOffset + effectiveLimit);
          collectedRegular.length = 0;
          collectedRegular.push(...pageSlice);

          const hasRemainingDom = domOffset + effectiveLimit < domRegular.length || domSnap.canScrollMore;
          hasMore = Boolean(pageSlice.length > 0 && hasRemainingDom);
          nextCursor = hasMore
            ? encodeConversationCursor({
                mode: "dom",
                token: null,
                offset: domOffset + pageSlice.length,
                query: keyword,
              })
            : null;
        }

        // Update cached pinned snapshot when loading page 1 without search filter (or merge discovered pinned items)
        const allPinnedList = Array.from(pinnedByCid.values()).filter(
          (p) => !isTempCid(runtime, state, p.cid) && !isDeletedCid(runtime, state, p.cid)
        );
        if (!activeCursor && !keyword) {
          state.lastPinnedItems = allPinnedList;
        } else if (allPinnedList.length > 0) {
          const merged = new Map(state.lastPinnedItems.map((p) => [p.cid, p]));
          for (const p of allPinnedList) {
            merged.set(p.cid, p);
          }
          state.lastPinnedItems = Array.from(merged.values()).filter(
            (p) =>
              !isTempCid(runtime, state, p.cid) &&
              !isDeletedCid(runtime, state, p.cid) &&
              !state.unpinnedCids.has(p.cid)
          );
        }

        // Apply keyword filter to pinnedItems and guarantee zero overlap with items
        const filteredPinned = allPinnedList.filter((p) => matchesSearchKeyword(p, needle));
        const pinnedIdSet = new Set(allPinnedList.map((p) => p.cid));
        const finalItems = collectedRegular.filter(
          (item) =>
            !pinnedIdSet.has(item.cid) &&
            !isTempCid(runtime, state, item.cid) &&
            !isDeletedCid(runtime, state, item.cid)
        );
        const finalTaskItems = Array.from(domTaskByCid.values()).filter(
          (item) =>
            !pinnedIdSet.has(item.cid) &&
            !isTempCid(runtime, state, item.cid) &&
            !isDeletedCid(runtime, state, item.cid) &&
            matchesSearchKeyword(item, needle)
        );

        return {
          items: finalItems,
          pinnedItems: filteredPinned,
          ...(finalTaskItems.length > 0 ? { taskItems: finalTaskItems } : {}),
          nextCursor: hasMore ? nextCursor : null,
          hasMore: Boolean(hasMore && nextCursor),
        };
      } catch (err) {
        if (isAbortLikeError(err)) throw err;
        if (
          err &&
          typeof err.code === "string" &&
          (err.code === "SLOT_AUTH_EXPIRED" ||
            err.code === "UPSTREAM_BUSY" ||
            err.code === "UPSTREAM_TIMEOUT" ||
            err.code === "PROXY_10808_ERROR")
        ) {
          throw err;
        }
        // Empty/unavailable fallback: never crash sidebar listing on benign empty state
        return {
          items: [],
          pinnedItems: [],
          nextCursor: null,
          hasMore: false,
        };
      }
    },
    { signal, timeoutMs: force ? 50_000 : 45_000, priority: "low" }
  );
}

// ============================================================================
// 2. getConversation(runtime, { userId, cid })
// ============================================================================

function normalizeAndRegisterTurns(runtime, state, { userId, cid, isTemp, rawTurns, sharedRead = false, ownerUserId = "" }) {
  const registeredById = new Map();
  const registeredInOrder = [];

  const runtimeStore = runtime?.configStore || runtime?.store;
  const turns = normalizeConversationTurns(rawTurns, {
    userId,
    slotId: runtime.slotId,
    cid,
    runtime,
    sharedRead: Boolean(sharedRead),
    ownerUserId: String(ownerUserId || ""),
    ...(runtimeStore ? { store: runtimeStore } : {}),
    onMediaRegistered: (rec) => {
      if (rec && rec.mediaId) {
        registeredById.set(rec.mediaId, { ...rec });
        registeredInOrder.push({ ...rec });
      }
    },
  });

  // Attach positional coordinates (turnIndex, slotKind, itemIndex) for resilient URL-rotation refresh matching
  const matchedIds = new Set();
  for (let tIdx = 0; tIdx < turns.length; tIdx++) {
    const turn = turns[tIdx];
    const rawTurn = rawTurns[tIdx];

    if (Array.isArray(turn.media)) {
      for (let mIdx = 0; mIdx < turn.media.length; mIdx++) {
        const m = turn.media[mIdx];
        const rec = registeredById.get(m.mediaId);
        if (rec) {
          matchedIds.add(rec.mediaId);
          registerMediaOwnership(state, {
            isTemp,
            cid,
            slotId: runtime.slotId,
            userId,
            record: { ...rec, turnIndex: tIdx, slotKind: "media", itemIndex: mIdx },
          });
        }
      }
    }

    if (Array.isArray(turn.userAttachments)) {
      for (let aIdx = 0; aIdx < turn.userAttachments.length; aIdx++) {
        const att = turn.userAttachments[aIdx];
        const rec = registeredById.get(att.mediaId);
        if (rec) {
          matchedIds.add(rec.mediaId);
          registerMediaOwnership(state, {
            isTemp,
            cid,
            slotId: runtime.slotId,
            userId,
            record: { ...rec, turnIndex: tIdx, slotKind: "userAttachment", itemIndex: aIdx },
          });
        }
      }
    }

    if (Array.isArray(turn.generatedFiles)) {
      for (let fIdx = 0; fIdx < turn.generatedFiles.length; fIdx++) {
        const gf = turn.generatedFiles[fIdx];
        const rec = registeredById.get(gf.mediaId || gf.fileId);
        if (rec) {
          matchedIds.add(rec.mediaId);
          registerMediaOwnership(state, {
            isTemp,
            cid,
            slotId: runtime.slotId,
            userId,
            record: { ...rec, turnIndex: tIdx, slotKind: "generatedFile", itemIndex: fIdx },
          });
        }
      }
    }

    if (Array.isArray(turn.richCards) && Array.isArray(rawTurn?.richCards)) {
      const turnSeed = `${runtime.slotId || ""}|${cid}|${tIdx}|${turn.role}`;
      for (let cIdx = 0; cIdx < rawTurn.richCards.length; cIdx++) {
        const rawThumb = String(rawTurn.richCards[cIdx]?.thumbnailUrl || rawTurn.richCards[cIdx]?.thumbnail || "").trim();
        if (!rawThumb) continue;
        const thumbId = createStableId("med", `${turnSeed}|card_thumb|${cIdx}`);
        const rec = registeredById.get(thumbId);
        if (rec) {
          matchedIds.add(rec.mediaId);
          registerMediaOwnership(state, {
            isTemp,
            cid,
            slotId: runtime.slotId,
            userId,
            record: { ...rec, turnIndex: tIdx, slotKind: "richCard", itemIndex: cIdx },
          });
        }
      }
    }
  }

  for (const rec of registeredInOrder) {
    if (!matchedIds.has(rec.mediaId)) {
      registerMediaOwnership(state, {
        isTemp,
        cid,
        slotId: runtime.slotId,
        userId,
        record: rec,
      });
    }
  }

  return turns;
}

async function extractRawConversationFromUpstream(
  runtime,
  state,
  { cid, isTemp, reloadIfSameUrl = false, signal = null, userId = "" }
) {
  return await runInSlotQueue(
    runtime,
    async (execRt = runtime) => {
      const rt = execRt || runtime;
      throwIfAborted(signal);
      await raceWithSignal(rt.ensureReady?.(), signal);
      throwIfAborted(signal);

      const page = rt.page;
      if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
        throw createRelayError(502, "PROXY_10808_ERROR", "The slot browser page is not ready yet.");
      }

      inspectPageUrlForErrors(page.url?.());

      const knownTaskCid = Boolean(rt?.isKnownTaskCid?.(cid));
      const encodedCid = encodeURIComponent(cid);
      const agentUrl = `https://gemini.google.com/agent/${encodedCid}`;
      const appUrl = `${GEMINI_APP_URL}/${encodedCid}`;
      let triedAgentRoute = knownTaskCid;
      let triedAppRoute = !knownTaskCid;

      if (!isTemp) {
        const currentUrl = String(page.url?.() || "");
        const targetUrl = knownTaskCid ? agentUrl : appUrl;
        const alreadyOnTarget =
          currentUrl.includes(`/app/${cid}`) ||
          currentUrl.includes(`/app/${encodedCid}`) ||
          currentUrl.includes(`/agent/${cid}`) ||
          currentUrl.includes(`/agent/${encodedCid}`);
        if (!alreadyOnTarget || reloadIfSameUrl) {
          let spaOpened = false;
          // Disable SPA sidebar click in Native X11 mode (avoids colliding with foreground X11 window)
          // and always require actual DOM turn swap before trusting SPA navigation!
          if (
            !alreadyOnTarget &&
            !reloadIfSameUrl &&
            !rt?.nativeX11Display &&
            /^https:\/\/gemini\.google\.com\//i.test(currentUrl) &&
            typeof page.evaluate === "function"
          ) {
            spaOpened = await raceWithSignal(
              page
                .evaluate(async (targetCid) => {
                  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
                  const link = Array.from(
                    document.querySelectorAll('a[href*="/app/"], a[href*="/agent/"], [data-test-id="conversation"]')
                  ).find((el) => {
                    const href = String(el.getAttribute("href") || "");
                    return href.includes(`/app/${targetCid}`) || href.includes(`/agent/${targetCid}`);
                  });
                  if (!link) return false;
                  const prevNodes = new Set(Array.from(document.querySelectorAll("model-response, user-query")));
                  const prevFirstText = (document.querySelector("user-query, model-response")?.textContent || "").trim().slice(0, 120);
                  const prevLastText = (() => {
                    const all = document.querySelectorAll("model-response, user-query");
                    return all.length > 0 ? (all[all.length - 1]?.textContent || "").trim().slice(0, 120) : "";
                  })();
                  link.click();
                  const deadline = Date.now() + 2200;
                  while (Date.now() < deadline) {
                    const p = String(location.pathname || "");
                    if (p.includes(`/app/${targetCid}`) || p.includes(`/agent/${targetCid}`)) {
                      const curNodes = Array.from(document.querySelectorAll("model-response, user-query"));
                      if (curNodes.length > 0) {
                        const hasNewNode = prevNodes.size === 0 || curNodes.some((n) => !prevNodes.has(n));
                        const curFirstText = (curNodes[0]?.textContent || "").trim().slice(0, 120);
                        const curLastText = (curNodes[curNodes.length - 1]?.textContent || "").trim().slice(0, 120);
                        const textChanged = !prevFirstText || curFirstText !== prevFirstText || curLastText !== prevLastText;
                        if (hasNewNode && textChanged) {
                          await wait(120);
                          return true;
                        }
                      }
                    }
                    await wait(50);
                  }
                  return false;
                }, cid)
                .catch(() => false),
              signal
            );
          }
          throwIfAborted(signal);
          if (!spaOpened) {
            if (alreadyOnTarget && typeof page.reload === "function") {
              await raceWithSignal(page.reload({ waitUntil: "domcontentloaded", timeout: 28_000 }), signal);
            } else {
              await raceWithSignal(page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 28_000 }), signal);
            }
            inspectPageUrlForErrors(page.url?.());
          }
        }
        state.stalePageCids.delete(cid);
      }

      throwIfAborted(signal);
      // Wait for actual conversation turn DOM to mount (exclude empty container wrapper)
      if (typeof page.waitForSelector === "function") {
        await raceWithSignal(
          page
            .waitForSelector(
              "model-response, user-query, .conversation-turn, [data-role='model'], [data-role='user']",
              { timeout: 18_000 }
            )
            .catch(() => {}),
          signal
        );
      }
      throwIfAborted(signal);

      // Official Gemini hydrates bottom-docked Task widgets (<remy-elicitation-card>, <action-card>,
      // <remy-confirmation-card-v2>) asynchronously ~500-1500ms AFTER <model-response> mounts.
      // Only wait when the last <model-response> has empty prose body and isn't already Complete (0ms for normal chats!).
      if (typeof page.evaluate === "function") {
        await raceWithSignal(
          page
            .evaluate(async () => {
              const isVis = (el) => {
                if (!el) return false;
                const cs = window.getComputedStyle(el);
                if (!cs || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
                const r = el.getBoundingClientRect();
                return r.width >= 1 && r.height >= 1;
              };
              const isHydrated = () => {
                if (isVis(document.querySelector("remy-elicitation-card"))) return true;
                const mrs = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
                const lastMr = mrs[mrs.length - 1];
                if (!lastMr) return false;
                // Scheduled-task turns hydrate <remy-scheduled-task-chip> ~800-1800ms AFTER prose & Complete pill!
                const lastMrText = String(lastMr.innerText || lastMr.textContent || "");
                const looksLikeScheduledTask =
                  Boolean(document.querySelector("remy-plan-pill")) &&
                  (/schedules|定时任务|scheduled\s+task|已为你创建定时任务/i.test(lastMrText) ||
                    Boolean(lastMr.querySelector(".remy-scheduled-task-confirmation-card-container")));
                if (looksLikeScheduledTask && !isVis(lastMr.querySelector("remy-scheduled-task-chip"))) {
                  return false;
                }
                if (
                  lastMr.querySelector(
                    "remy-confirmation-card-v2, remy-confirmation-card, remy-scheduled-task-chip, remy-output-artifact-card, remy-artifact-card, action-card, generated-image, generated-file, generated-file-chip, file-preview-chip, file-download-chip, generated-file-senna-preview, [data-test-id*='generated-file'], [data-test-id*='file-chip'], [data-test-id*='download-file'], immersive-entry-chip, inline-preview"
                  )
                ) {
                  return true;
                }
                const footerTxt = String(lastMr.querySelector("remy-goal-status-footer")?.textContent || "").trim();
                if (/complete|done|已完成/i.test(footerTxt)) return true;
                const mc = lastMr.querySelector("message-content, .markdown");
                const mcTxt = mc ? String(mc.innerText || mc.textContent || "").trim() : "";
                if (mcTxt.length > 0) return true;
                return false;
              };
              if (isHydrated()) return;
              const deadline = Date.now() + 3000;
              while (Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 120));
                if (isHydrated()) return;
              }
            })
            .catch(() => {}),
          signal
        );
      }
      throwIfAborted(signal);

      // Hydrate virtualized turns, eager images, Canvas chips & GenUI sandboxes
      await raceWithSignal(
        page
          .evaluate(async () => {
          const scroller =
            document.querySelector("infinite-scroller.chat-history, infinite-scroller, .chat-history-scroll-container") ||
            document.scrollingElement;
          if (scroller && scroller.scrollHeight > scroller.clientHeight * 1.5) {
            scroller.scrollTop = 0;
            await new Promise((r) => setTimeout(r, 80));
            scroller.scrollTop = Math.floor(scroller.scrollHeight * 0.5);
            await new Promise((r) => setTimeout(r, 80));
            scroller.scrollTop = scroller.scrollHeight;
            await new Promise((r) => setTimeout(r, 80));
          }
          document.querySelectorAll("model-response img[loading='lazy']").forEach((im) => {
            im.setAttribute("loading", "eager");
          });
          const targets = document.querySelectorAll(
            ".svg-preview, genui-sandbox, generated-image, single-image, generated-video, generated-audio, music-card, model-response video, model-response audio, immersive-entry-chip, inline-preview, generated-file, generated-file-chip, file-preview-chip, file-download-chip, generated-file-senna-preview, remy-output-artifact-card, remy-artifact-card, [data-test-id*='generated-file'], [data-test-id*='file-chip'], [data-test-id*='download-file']"
          );
          for (const el of targets) {
            try {
              el.scrollIntoView({ block: "center", behavior: "instant" });
            } catch {}
          }
          const inlinePreviews = Array.from(document.querySelectorAll("inline-preview"));
          if (inlinePreviews.length > 0) {
            const ipDeadline = Date.now() + 2600;
            while (Date.now() < ipDeadline) {
              const allLoaded = inlinePreviews.every((ip) => {
                const docEl = ip.querySelector(
                  ".doc-preview .ProseMirror, immersive-editor .ProseMirror, .doc-preview .markdown, .doc-preview, immersive-editor"
                );
                return Boolean(docEl && String(docEl.innerText || docEl.textContent || "").trim().length > 24);
              });
              if (allLoaded) break;
              await new Promise((r) => setTimeout(r, 120));
            }
          }
          const genContainers = Array.from(document.querySelectorAll("generated-image, single-image"));
          const mediaContainers = Array.from(
            document.querySelectorAll(
              "generated-video, generated-audio, music-card, model-response video, model-response audio"
            )
          );
          if (genContainers.length > 0 || mediaContainers.length > 0) {
            const deadline = Date.now() + 4500;
            while (Date.now() < deadline) {
              const imagesReady = genContainers.every((gi) => {
                const img = gi.querySelector("img");
                if (!img) return false;
                const rawAttr =
                  img.getAttribute("data-original-src") ||
                  img.getAttribute("data-src") ||
                  img.getAttribute("src") ||
                  "";
                if (rawAttr.startsWith("https://") || rawAttr.startsWith("http://")) return true;
                const cur = img.currentSrc || img.src || "";
                if (cur.startsWith("blob:")) {
                  const hasMap =
                    !window.__gemBlobUrlMap ||
                    typeof window.__gemBlobUrlMap.has !== "function" ||
                    window.__gemBlobUrlMap.has(cur);
                  return Boolean(hasMap && img.complete && (img.naturalWidth || 0) > 0);
                }
                return Boolean(img.complete && (img.naturalWidth || 0) > 0);
              });
              const avReady = mediaContainers.every((mc) => {
                const tag = String(mc.tagName || "").toLowerCase();
                const mediaEl = tag === "video" || tag === "audio" ? mc : mc.querySelector("video, audio");
                if (!mediaEl) return false;
                const srcEl = mediaEl.querySelector("source[src]");
                const candidates = [
                  srcEl?.getAttribute("data-original-src"),
                  srcEl?.getAttribute("src"),
                  mediaEl.getAttribute("data-original-src"),
                  mediaEl.getAttribute("data-src"),
                  mediaEl.getAttribute("src"),
                  mediaEl.currentSrc,
                  mediaEl.src,
                ]
                  .map((v) => String(v || "").trim())
                  .filter(Boolean);
                if (candidates.some((u) => u.startsWith("https://") || u.startsWith("http://"))) {
                  return true;
                }
                const blobUrl = candidates.find((u) => u.startsWith("blob:"));
                if (blobUrl) {
                  return Boolean(
                    window.__gemBlobUrlMap &&
                      typeof window.__gemBlobUrlMap.has === "function" &&
                      window.__gemBlobUrlMap.has(blobUrl)
                  );
                }
                return false;
              });
              if (imagesReady && avReady) break;
              await new Promise((r) => setTimeout(r, 100));
            }
          }
        })
          .catch(() => {}),
        signal
      );
      throwIfAborted(signal);

      // Temporarily expand collapsed lazy thinking steps and ALWAYS collapse them back in finally
      let expandedIndices = [];
      let expandedThoughtIndices = [];
      try {
        const expanded = await raceWithSignal(
          page
            .evaluate(() => {
              const clicked = [];
              const headers = document.querySelectorAll("spark-thinking-steps .thinking-header.clickable");
              headers.forEach((hdr, i) => {
                const host = hdr.closest("spark-thinking-steps");
                const rows = host ? host.querySelectorAll(".steps-list .step-row, .step-row").length : 0;
                if (rows === 0 && hdr.getAttribute("aria-expanded") !== "true") {
                  hdr.click();
                  clicked.push(i);
                }
              });
              // Collapsed <model-thoughts> (official thinking block) must
              // expand too, or extraction returns empty thinking text.
              const thoughtClicked = [];
              const thoughtHeaders = document.querySelectorAll(
                "model-thoughts .thinking-header, model-thoughts button[aria-expanded]"
              );
              thoughtHeaders.forEach((hdr, i) => {
                if (hdr.getAttribute("aria-expanded") === "false") {
                  hdr.click();
                  thoughtClicked.push(i);
                }
              });
              return { clicked, thoughtClicked };
            })
            .catch(() => ({ clicked: [], thoughtClicked: [] })),
          signal
        );
        expandedIndices = expanded?.clicked || [];
        expandedThoughtIndices = expanded?.thoughtClicked || [];

        if ((expandedIndices.length > 0 || expandedThoughtIndices.length > 0) && typeof page.waitForTimeout === "function") {
          await raceWithSignal(page.waitForTimeout(250), signal);
        }

        await raceWithSignal(hydrateMultiStepElicitationCard(page).catch(() => false), signal);

        let extracted = await raceWithSignal(
          page.evaluate((extractorScript) => {
            const extractor = new Function(`return (${extractorScript});`)();
            const rawTurns = extractor.extractConversationDocument(document);
            const stopVisible = Boolean(
              document.querySelector(
                'input-area-v2 button[aria-label*="Stop"], input-area-v2 button[aria-label*="停止"], .send-button-container button[aria-label*="Stop"], button.stop-button, button[data-test-id="stop-button"]'
              )
            );
            const isElVis = (el) => {
              if (!el) return false;
              const cs = window.getComputedStyle(el);
              if (!cs || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              return Boolean(r && r.width >= 1 && r.height >= 1);
            };
            const compVisible = Array.from(
              document.querySelectorAll(
                'button[data-test-id="remy-combined-metadata-button"], button[data-test-id="remy-computer-use-button"], button[data-test-id="remy-vm-command-execution-button"], computer-use-action-menu button, computer-use-panel, vnc-viewer'
              )
            ).some(isElVis);
            const planPillEl = document.querySelector("remy-plan-pill button, .remy-plan-pill");
            const planStatusText = planPillEl
              ? String(planPillEl.textContent || "").replace(/\s+/g, " ").trim()
              : "";
            const hasRemyDom = Boolean(
              document.querySelector(
                "remy-plan-pill, .remy-plan-pill, remy-goal-status-footer, [data-test-id='remy-goal-status-footer'], spark-thinking-steps, remy-elicitation-card, remy-confirmation-card-v2, remy-confirmation-card, remy-output-artifact-card, remy-artifact-card, remy-scheduled-task-chip, remy-task-card"
              )
            );
            // Detect active model label from Gemini's composer model pill (e.g. "Neon", "Helium", "Auto")
            const modeBtn =
              document.querySelector('[data-test-id="bard-mode-menu-button"]') ||
              document.querySelector("bard-mode-switcher button, .model-selector-button, input-area-v2 .logo-pill-btn") ||
              Array.from(document.querySelectorAll("input-area-v2 button, .input-area-container button")).find((b) => {
                const t = String(b.innerText || b.textContent || "").replace(/\s+/g, " ").trim();
                return /^(auto|helium|hydrogen|neon|carbon)(\s|$)/i.test(t);
              });
            const rawModelText = modeBtn
              ? String(modeBtn.innerText || modeBtn.textContent || modeBtn.getAttribute("aria-label") || "")
                  .replace(/\s+/g, " ")
                  .trim()
              : "";
            let activeModel = "";
            if (/\bcarbon\b/i.test(rawModelText)) activeModel = "carbon";
            else if (/\bneon\b/i.test(rawModelText)) activeModel = "neon";
            else if (/\b(helium|hydrogen)\b/i.test(rawModelText)) activeModel = "helium";
            else if (/\bauto\b/i.test(rawModelText)) activeModel = "auto";
            const rawTitle = String(document.title || "")
              .replace(/\s*[-–—]\s*Google Gemini.*$/i, "")
              .replace(/\s*[-–—]\s*Gemini$/i, "")
              .trim();
            const pathname = String(location.pathname || "");
            const m = pathname.match(/\/(?:app|agent)\/([a-zA-Z0-9_-]+)/);
            const pageCid = m ? m[1] : "";
            const cleanPageCid = pageCid.replace(/^c_/, "");
            const sidebarIsAgentLink = Boolean(
              cleanPageCid &&
                Array.from(document.querySelectorAll('a[href*="/agent/"]')).some((a) => {
                  const h = String(a.getAttribute("href") || "");
                  return h.includes(`/agent/${pageCid}`) || h.includes(`/agent/${cleanPageCid}`);
                })
            );
            return {
              pageCid,
              isAgentRoute: /^\/(?:u\/\d+\/)?agent\//i.test(pathname),
              hasRemyDom,
              sidebarIsAgentLink,
              title: rawTitle || "Gemini",
              isUpstreamGenerating: stopVisible,
              hasComputerUse: Boolean(compVisible),
              planStatusText,
              activeModel,
              rawTurns: Array.isArray(rawTurns) ? rawTurns : [],
            };
          }, BROWSER_TURN_EXTRACTOR_SCRIPT),
          signal
        );

        // Hard anti-cross-contamination check: verify the browser tab ACTUALLY landed on `/app/${cid}` or `/agent/${cid}`
        // before trusting or caching any extracted turns!
        const checkPageCidMismatch = (ex) => {
          if (isTemp) return false;
          const landedCid = normalizeCid(ex?.pageCid || "");
          if (landedCid && landedCid !== cid) return true;
          const curHref = String(page.url?.() || "");
          if (!landedCid && /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?(?:app|agent)\/?([?#]|$)/i.test(curHref)) {
            return true;
          }
          return false;
        };
        const runReExtract = async () =>
          raceWithSignal(
            page.evaluate((extractorScript) => {
              const extractor = new Function(`return (${extractorScript});`)();
              const rawTurns = extractor.extractConversationDocument(document);
              const stopVisible = Boolean(
                document.querySelector(
                  'input-area-v2 button[aria-label*="Stop"], input-area-v2 button[aria-label*="停止"], .send-button-container button[aria-label*="Stop"], button.stop-button, button[data-test-id="stop-button"]'
                )
              );
              const isElVis = (el) => {
                if (!el) return false;
                const cs = window.getComputedStyle(el);
                if (!cs || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
                const r = el.getBoundingClientRect();
                return Boolean(r && r.width >= 1 && r.height >= 1);
              };
              const compVisible = Array.from(
                document.querySelectorAll(
                  'button[data-test-id="remy-combined-metadata-button"], button[data-test-id="remy-computer-use-button"], button[data-test-id="remy-vm-command-execution-button"], computer-use-action-menu button, computer-use-panel, vnc-viewer'
                )
              ).some(isElVis);
              const planPillEl = document.querySelector("remy-plan-pill button, .remy-plan-pill");
              const planStatusText = planPillEl
                ? String(planPillEl.textContent || "").replace(/\s+/g, " ").trim()
                : "";
              const hasRemyDom = Boolean(
                document.querySelector(
                  "remy-plan-pill, .remy-plan-pill, remy-goal-status-footer, [data-test-id='remy-goal-status-footer'], spark-thinking-steps, remy-elicitation-card, remy-confirmation-card-v2, remy-confirmation-card, remy-output-artifact-card, remy-artifact-card, remy-scheduled-task-chip, remy-task-card"
                )
              );
              const modeBtn =
                document.querySelector('[data-test-id="bard-mode-menu-button"]') ||
                document.querySelector("bard-mode-switcher button, .model-selector-button, input-area-v2 .logo-pill-btn") ||
                Array.from(document.querySelectorAll("input-area-v2 button, .input-area-container button")).find((b) => {
                  const t = String(b.innerText || b.textContent || "").replace(/\s+/g, " ").trim();
                  return /^(auto|helium|hydrogen|neon|carbon)(\s|$)/i.test(t);
                });
              const rawModelText = modeBtn
                ? String(modeBtn.innerText || modeBtn.textContent || modeBtn.getAttribute("aria-label") || "")
                    .replace(/\s+/g, " ")
                    .trim()
                : "";
              let activeModel = "";
              if (/\bcarbon\b/i.test(rawModelText)) activeModel = "carbon";
              else if (/\bneon\b/i.test(rawModelText)) activeModel = "neon";
              else if (/\b(helium|hydrogen)\b/i.test(rawModelText)) activeModel = "helium";
              else if (/\bauto\b/i.test(rawModelText)) activeModel = "auto";
              const rawTitle = String(document.title || "")
                .replace(/\s*[-–—]\s*Google Gemini.*$/i, "")
                .replace(/\s*[-–—]\s*Gemini$/i, "")
                .trim();
              const pathname = String(location.pathname || "");
              const m = pathname.match(/\/(?:app|agent)\/([a-zA-Z0-9_-]+)/);
              const pageCid = m ? m[1] : "";
              const cleanPageCid = pageCid.replace(/^c_/, "");
              const sidebarIsAgentLink = Boolean(
                cleanPageCid &&
                  Array.from(document.querySelectorAll('a[href*="/agent/"]')).some((a) => {
                    const h = String(a.getAttribute("href") || "");
                    return h.includes(`/agent/${pageCid}`) || h.includes(`/agent/${cleanPageCid}`);
                  })
              );
              return {
                pageCid,
                isAgentRoute: /^\/(?:u\/\d+\/)?agent\//i.test(pathname),
                hasRemyDom,
                sidebarIsAgentLink,
                title: rawTitle || "Gemini",
                isUpstreamGenerating: stopVisible,
                hasComputerUse: Boolean(compVisible),
                planStatusText,
                activeModel,
                rawTurns: Array.isArray(rawTurns) ? rawTurns : [],
              };
            }, BROWSER_TURN_EXTRACTOR_SCRIPT),
            signal
          );
        const gotoAndReExtract = async (urlToTry) => {
          await raceWithSignal(
            page.goto(urlToTry, { waitUntil: "domcontentloaded", timeout: 28_000 }),
            signal
          );
          inspectPageUrlForErrors(page.url?.());
          if (typeof page.waitForSelector === "function") {
            await raceWithSignal(
              page
                .waitForSelector(
                  "model-response, user-query, .conversation-turn, [data-role='model'], [data-role='user']",
                  { timeout: 14_000 }
                )
                .catch(() => {}),
              signal
            );
          }
          throwIfAborted(signal);
          await raceWithSignal(hydrateMultiStepElicitationCard(page).catch(() => false), signal);
          extracted = await runReExtract();
          return checkPageCidMismatch(extracted);
        };
        let cidMismatch = checkPageCidMismatch(extracted);
        if (cidMismatch && typeof page.goto === "function") {
          const altUrl = !triedAgentRoute ? agentUrl : (!triedAppRoute ? appUrl : (knownTaskCid ? agentUrl : appUrl));
          if (altUrl === agentUrl) triedAgentRoute = true;
          if (altUrl === appUrl) triedAppRoute = true;
          cidMismatch = await gotoAndReExtract(altUrl);
          if (cidMismatch && (!triedAgentRoute || !triedAppRoute)) {
            const secondAlt = !triedAgentRoute ? agentUrl : appUrl;
            triedAgentRoute = true;
            triedAppRoute = true;
            cidMismatch = await gotoAndReExtract(secondAlt);
          }
        }
        if (cidMismatch) {
          let evidence = { sidebarHasCid: false, sidebarLinkCount: 0, notFoundText: false };
          try {
            evidence = await raceWithSignal(
              page.evaluate((targetCid) => {
                const links = Array.from(document.querySelectorAll('a[href*="/app/"], a[href*="/agent/"]'));
                const hrefs = links.map((a) => String(a.getAttribute("href") || ""));
                const bodyText = String(document.body?.innerText || "").slice(0, 4000);
                return {
                  sidebarHasCid: hrefs.some(
                    (h) => h.includes(`/app/${targetCid}`) || h.includes(`/agent/${targetCid}`)
                  ),
                  sidebarLinkCount: hrefs.filter((h) => /\/(?:app|agent)\/[a-zA-Z0-9_-]+/.test(h)).length,
                  notFoundText: /not found|deleted|找不到|已删除|不存在/i.test(bodyText),
                };
              }, cid),
              signal
            );
          } catch {}
          const classification = classifyPageCidMismatch({
            cid,
            landedCid: extracted?.pageCid || "",
            href: String(page.url?.() || ""),
            rawTurnCount: Array.isArray(extracted?.rawTurns) ? extracted.rawTurns.length : 0,
            sidebarHasCid: Boolean(evidence?.sidebarHasCid),
            sidebarLinkCount: Number(evidence?.sidebarLinkCount || 0),
            notFoundText: Boolean(evidence?.notFoundText),
            isTemp,
          });
          if (classification === "not_found") {
            throw createRelayError(404, "NOT_FOUND", "The upstream chat was not found (it may have been deleted)");
          }
          throw createRelayError(503, "UPSTREAM_BUSY", "The upstream chat page has not switched to the target chat yet. Please try again.");
        }

        const rawTurns = Array.isArray(extracted?.rawTurns) ? extracted.rawTurns : [];
        const disallowedUserAttachmentUrlKeys = collectUserAttachmentUrlKeysFromRawTurns(rawTurns, rt);

        for (let rIdx = 0; rIdx < rawTurns.length; rIdx += 1) {
          const rawTurn = rawTurns[rIdx];
          throwIfAborted(signal);
          if (Array.isArray(rawTurn?.canvases) && rawTurn.canvases.length > 0) {
            rawTurn.canvases = await resolveInteractiveGenUiFrames(page, rawTurn.canvases, {
              timeoutMs: 2500,
            });
          }
          const hasCaptureCandidateBlob =
            rawTurn?.role === "model" &&
            (Number(rawTurn?.unresolvedBlobMedia?.total || 0) > 0 ||
              (Array.isArray(rawTurn?.media) &&
                rawTurn.media.some((m) => {
                  const u = String(m?.upstreamUrl || m?.url || m?.src || "").trim();
                  if (!u.startsWith("blob:")) return false;
                  const mappedUrl = typeof rt?.resolveBlobMediaUrl === "function" ? rt.resolveBlobMediaUrl(u) : "";
                  if (!mappedUrl) return true;
                  const mappedKey = canonicalGoogleMediaUrlKey(mappedUrl);
                  return Boolean(
                    (mappedKey && disallowedUserAttachmentUrlKeys.has(mappedKey)) ||
                      rt?.isKnownUserAttachmentUrl?.(mappedUrl)
                  );
                })));
          if (!isTemp && userId && hasCaptureCandidateBlob) {
            rawTurns[rIdx] = await captureUnresolvedBlobMediaFromPage(page, rawTurn, {
              runtime: rt,
              userId,
              cid,
              turnIndex: rIdx,
              disallowedUserAttachmentUrlKeys,
            });
          }
        }

        const pinned = state.lastPinnedItems.some((p) => p.cid === cid);
        const title = sanitizeConversationTitle(
          extracted?.title && extracted.title !== "Gemini" ? extracted.title : state.knownTitles.get(cid) || extracted?.title,
          "Gemini"
        );
        if (!isTemp && title !== "Gemini") {
          state.knownTitles.set(cid, title);
        }

        const pendingConfirmation = rawTurns.some(
          (rt) =>
            rt?.actionConfirmation?.status === "pending" ||
            (Array.isArray(rt?.interactiveCards) && rt.interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking)) ||
            Boolean(rt?.waitingForUser?.active)
        );
        const planStatusStr = String(extracted?.planStatusText || "").trim();
        if (planStatusStr && !pendingConfirmation) {
          for (let i = rawTurns.length - 1; i >= 0; i--) {
            const rt = rawTurns[i];
            if (rt?.role === "model") {
              if (!rt.goalStatus && Array.isArray(rt?.thinking?.steps) && rt.thinking.steps.length > 0) {
                const isDone = /complete|done|已完成|完成/i.test(planStatusStr);
                if (isDone) {
                  rt.goalStatus = { status: "complete", label: planStatusStr };
                }
              }
              break;
            }
          }
        }
        const realHasComputerUse = Boolean(extracted?.hasComputerUse);
        const turnGoalLabel =
          [...rawTurns]
            .reverse()
            .find((t) => t?.role === "model" && t?.goalStatus?.label)?.goalStatus?.label || "";
        const effectivePlanStatus = planStatusStr || String(turnGoalLabel || "").trim();
        const detectedMode =
          knownTaskCid ||
          Boolean(extracted?.isAgentRoute) ||
          Boolean(extracted?.hasRemyDom) ||
          Boolean(extracted?.sidebarIsAgentLink) ||
          realHasComputerUse ||
          Boolean(effectivePlanStatus) ||
          hasTaskTurnSignals(rawTurns)
            ? "task"
            : "chat";
        let activeModel = String(extracted?.activeModel || "").trim();
        if (detectedMode === "task" && activeModel.toLowerCase() === "auto") {
          activeModel = "";
        }
        if (detectedMode === "task") {
          rt?.rememberTaskCid?.(cid);
        }
        const taskMeta = {
          hasComputerUse: realHasComputerUse,
          planStatusText: effectivePlanStatus,
          pendingConfirmation,
          ...(activeModel ? { model: activeModel } : {}),
          mode: detectedMode,
        };

        return {
          cid,
          title,
          pinned,
          isUpstreamGenerating: Boolean(extracted?.isUpstreamGenerating && !pendingConfirmation),
          ...(activeModel ? { model: activeModel } : {}),
          mode: detectedMode,
          taskMeta,
          rawTurns,
        };
      } finally {
        if (expandedIndices.length > 0 || expandedThoughtIndices.length > 0) {
          await page
            .evaluate(({ indices, thoughtIndices }) => {
              const headers = document.querySelectorAll("spark-thinking-steps .thinking-header.clickable");
              for (const i of indices) {
                if (headers[i] && headers[i].getAttribute("aria-expanded") === "true") {
                  headers[i].click();
                }
              }
              const thoughtHeaders = document.querySelectorAll(
                "model-thoughts .thinking-header, model-thoughts button[aria-expanded]"
              );
              for (const i of thoughtIndices) {
                if (thoughtHeaders[i] && thoughtHeaders[i].getAttribute("aria-expanded") === "true") {
                  thoughtHeaders[i].click();
                }
              }
            }, { indices: expandedIndices, thoughtIndices: expandedThoughtIndices })
            .catch(() => {});
        }
      }
    },
    { cid, signal, timeoutMs: 70_000, priority: "high" }
  );
}

export async function getConversation(
  runtime,
  { userId, cid, force = false, signal = null, allowInternalSharedRead = false, shareToken = "", userRole = "", ownerUserId = "" } = {}
) {
  const state = getSlotState(runtime);
  const normUserId = await assertUserAuthorizedForRuntime(runtime, userId, cid, { allowInternalSharedRead, shareToken, userRole });
  const normCid = assertValidCid(cid);
  assertSlotNotLoginLocked(runtime);
  throwIfAborted(signal);

  if (state.disposedTempIds.has(normCid)) {
    throw createRelayError(404, "NOT_FOUND", "This temporary chat has been cleared");
  }
  if (isDeletedCid(runtime, state, normCid)) {
    throw createRelayError(404, "NOT_FOUND", "This chat has been deleted");
  }

  const isTemp = isTempCid(runtime, state, normCid);

  // Temporary conversations MUST NEVER read from or write to convCache
  if (isTemp) {
    removeConvCacheEntry(runtime, state, normCid);
  } else if (!force) {
    const cached = getConvCacheEntry(runtime, state, normCid);
    if (cached) {
      const turns = normalizeAndRegisterTurns(runtime, state, {
        userId: normUserId,
        cid: normCid,
        isTemp: false,
        rawTurns: cached.rawTurns,
        sharedRead: Boolean(allowInternalSharedRead),
        ownerUserId,
      });
      return {
        ok: true,
        cid: normCid,
        slotId: String(runtime.slotId || ""),
        title: cached.title,
        pinned: state.lastPinnedItems.some((p) => p.cid === normCid) || cached.pinned,
        isTemporary: false,
        isUpstreamGenerating: false,
        ...(cached.model ? { model: cached.model } : {}),
        ...(cached.mode ? { mode: cached.mode } : {}),
        taskMeta: cached.taskMeta || { hasComputerUse: false, planStatusText: "", pendingConfirmation: false },
        turns,
        cached: true,
      };
    }
  }

  const shouldReload = Boolean(!isTemp && (force || state.stalePageCids.has(normCid)));
  let rawResult;
  try {
    if (!isTemp && !force) {
      let shared = state.inFlightGetConv.get(normCid);
      if (!shared || shared.controller.signal.aborted) {
        const sharedController = new AbortController();
        const entry = {
          waiters: 0,
          controller: sharedController,
          promise: null,
        };
        entry.promise = extractRawConversationFromUpstream(runtime, state, {
          cid: normCid,
          isTemp: false,
          reloadIfSameUrl: shouldReload,
          signal: sharedController.signal,
          userId: ownerUserId || normUserId,
        }).finally(() => {
          if (state.inFlightGetConv.get(normCid) === entry) {
            state.inFlightGetConv.delete(normCid);
          }
        });
        shared = entry;
        state.inFlightGetConv.set(normCid, shared);
      }

      shared.waiters += 1;
      try {
        rawResult = await raceWithSignal(shared.promise, signal);
      } finally {
        shared.waiters = Math.max(0, shared.waiters - 1);
        if (shared.waiters === 0 && signal?.aborted && !shared.controller.signal.aborted) {
          shared.controller.abort(signal.reason);
        }
      }
    } else {
      rawResult = await extractRawConversationFromUpstream(runtime, state, {
        cid: normCid,
        isTemp,
        reloadIfSameUrl: shouldReload,
        signal,
        userId: ownerUserId || normUserId,
      });
    }
  } catch (err) {
    throw normalizeError(err, "PROXY_10808_ERROR", "Failed to read chat details");
  }

  // Deleted while the upstream read was in flight: never cache or return it.
  if (isDeletedCid(runtime, state, normCid)) {
    removeConvCacheEntry(runtime, state, normCid);
    throw createRelayError(404, "NOT_FOUND", "This chat has been deleted");
  }
  const effectiveIsTemp = isTemp || isTempCid(runtime, state, normCid);

  const hasPendingConfirmation = Boolean(rawResult.taskMeta?.pendingConfirmation);
  if (!effectiveIsTemp) {
    if (hasPendingConfirmation) {
      state.pendingConfirmationCids.add(normCid);
    } else {
      state.pendingConfirmationCids.delete(normCid);
    }
  }

  // Cache ONLY non-temporary, completed, non-pending-confirmation, non-empty conversation metadata (unsigned!)
  const lastRawModelTurn = [...(rawResult.rawTurns || [])].reverse().find((t) => t?.role === "model") || null;
  const lastModelTurnIsEmpty = Boolean(
    lastRawModelTurn &&
      !String(lastRawModelTurn.markdown || "").trim() &&
      (!Array.isArray(lastRawModelTurn.media) || lastRawModelTurn.media.length === 0) &&
      (!Array.isArray(lastRawModelTurn.canvases) || lastRawModelTurn.canvases.length === 0) &&
      (!Array.isArray(lastRawModelTurn.generatedFiles) || lastRawModelTurn.generatedFiles.length === 0) &&
      (!Array.isArray(lastRawModelTurn.interactiveCards) || lastRawModelTurn.interactiveCards.length === 0) &&
      !lastRawModelTurn.actionConfirmation &&
      !lastRawModelTurn.deepResearchPlan
  );
  if (effectiveIsTemp || hasPendingConfirmation || lastModelTurnIsEmpty) {
    removeConvCacheEntry(runtime, state, normCid);
  } else if (rawResult.rawTurns.length > 0 && !rawResult.isUpstreamGenerating) {
    setConvCacheEntry(runtime, state, normCid, {
      title: rawResult.title,
      pinned: rawResult.pinned,
      taskMeta: rawResult.taskMeta,
      model: rawResult.model || "",
      mode: rawResult.mode || "",
      rawTurns: rawResult.rawTurns,
    });
  }

  const turns = normalizeAndRegisterTurns(runtime, state, {
    userId: normUserId,
    cid: normCid,
    isTemp: effectiveIsTemp,
    rawTurns: rawResult.rawTurns,
    sharedRead: Boolean(allowInternalSharedRead),
    ownerUserId,
  });

  return {
    ok: true,
    cid: normCid,
    slotId: String(runtime.slotId || ""),
    title: rawResult.title,
    pinned: effectiveIsTemp ? false : rawResult.pinned,
    isTemporary: effectiveIsTemp,
    isUpstreamGenerating: rawResult.isUpstreamGenerating,
    ...(rawResult.model ? { model: rawResult.model } : {}),
    ...(rawResult.mode ? { mode: rawResult.mode } : {}),
    taskMeta: rawResult.taskMeta || { hasComputerUse: false, planStatusText: "", pendingConfirmation: false },
    turns,
    cached: false,
  };
}

// ============================================================================
// 3. pinConversation / renameConversation / deleteConversation (Fail-Closed!)
// ============================================================================

async function locateSidebarItemAndOpenMenu(page, cid) {
  await ensureSidebarExpanded(page);
  const selector = `gem-nav-list-item[data-conversation-id="c_${cid}"], gem-nav-list-item[data-conversation-id="${cid}"], [data-conversation-id="c_${cid}"], [data-conversation-id="${cid}"], a[href*="/app/${cid}"], a[href*="/agent/${cid}"]`;
  const item = page.locator(selector).first();

  if ((await item.count()) === 0) {
    for (let i = 0; i < 4; i++) {
      await page
        .evaluate(() => {
          const nav = document.querySelector('[aria-label="Recent chats"], .conversations-container, bard-sidenav');
          if (nav) nav.scrollTop += 600;
        })
        .catch(() => {});
      if (typeof page.waitForTimeout === "function") {
        await page.waitForTimeout(200);
      }
      if ((await item.count()) > 0) break;
    }
  }

  if ((await item.count()) === 0) {
    throw createRelayError(404, "NOT_FOUND", "The upstream could not find this chat (it may have been deleted or not loaded yet)");
  }

  await item.hover().catch(() => {});
  if (typeof page.waitForTimeout === "function") {
    await page.waitForTimeout(150);
  }

  const moreBtn = item
    .locator(
      'button[data-test-id="actions-menu-button"], button[aria-label*="More" i], button[aria-label*="更多"], button[aria-label*="options" i]'
    )
    .first();
  const fallbackMore = item
    .locator("..")
    .locator(
      'button[data-test-id="actions-menu-button"], button[aria-label*="More" i], button[aria-label*="更多"], button[aria-label*="options" i]'
    )
    .first();

  const btn = (await moreBtn.count()) > 0 ? moreBtn : fallbackMore;
  if ((await btn.count()) === 0) {
    throw createRelayError(502, "PROXY_10808_ERROR", "Could not find the upstream actions menu button for this chat");
  }
  await btn.click();
  if (typeof page.waitForTimeout === "function") {
    await page.waitForTimeout(200);
  }
  return item;
}

export async function pinConversation(runtime, { cid, pinned, signal = null } = {}) {
  const state = getSlotState(runtime);
  const normCid = assertValidCid(cid);
  if (typeof pinned !== "boolean") {
    throw createRelayError(400, "FORBIDDEN", "The pin operation is missing the boolean parameter pinned");
  }
  if (isTempCid(runtime, state, normCid)) {
    throw createRelayError(400, "FORBIDDEN", "Temporary chats do not support pinning");
  }
  assertSlotNotLoginLocked(runtime);
  throwIfAborted(signal);

  return await runInSlotQueue(
    runtime,
    async (execRt = runtime) => {
      const rt = execRt || runtime;
      try {
        await rt.ensureReady?.();
        const page = rt.page;
        if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
          throw createRelayError(502, "PROXY_10808_ERROR", "The slot browser page is not ready yet.");
        }
        inspectPageUrlForErrors(page.url?.());

        let upstreamConfirmed = false;
        const rpcRes = await executeBatchRpc(page, {
          rpcId: RPC_PIN_CONVERSATION,
          payloadArray: [`c_${normCid}`, pinned ? 1 : 0],
          timeoutMs: 15_000,
          signal,
        });

        if (rpcRes.fatalError) {
          throw rpcRes.fatalError;
        }
        if (rpcRes.ok) {
          upstreamConfirmed = true;
        } else {
          // Fallback to official sidebar action menu
          await locateSidebarItemAndOpenMenu(page, normCid);

          const pinMenu = page
            .locator(
              '[role="menuitem"][data-action="pin"], [role="menuitem"]:text-is("Pin"), [role="menuitem"]:text-is("置顶"), button:text-is("Pin"), button:text-is("置顶")'
            )
            .first();
          const unpinMenu = page
            .locator(
              '[role="menuitem"][data-action="unpin"], [role="menuitem"]:has-text("Unpin"), [role="menuitem"]:has-text("取消置顶"), button:has-text("Unpin"), button:has-text("取消置顶")'
            )
            .first();

          if (pinned) {
            if ((await pinMenu.count()) > 0) {
              await pinMenu.click();
              if (typeof page.waitForTimeout === "function") await page.waitForTimeout(300);
              upstreamConfirmed = true;
            } else if ((await unpinMenu.count()) > 0) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              upstreamConfirmed = true;
            } else {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw createRelayError(502, "PROXY_10808_ERROR", "Could not find the Pin option in the upstream menu");
            }
          } else {
            if ((await unpinMenu.count()) > 0) {
              await unpinMenu.click();
              if (typeof page.waitForTimeout === "function") await page.waitForTimeout(300);
              upstreamConfirmed = true;
            } else if ((await pinMenu.count()) > 0) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              upstreamConfirmed = true;
            } else {
              await page.keyboard?.press?.("Escape").catch(() => {});
              throw createRelayError(502, "PROXY_10808_ERROR", "Could not find the Unpin option in the upstream menu");
            }
          }
        }

        if (!upstreamConfirmed) {
          throw createRelayError(502, "PROXY_10808_ERROR", "The upstream pin operation was not confirmed");
        }

        // Only mutate local metadata & invalidate cache AFTER upstream confirmation
        if (pinned) {
          state.unpinnedCids.delete(normCid);
          const existingTitle = state.knownTitles.get(normCid) || "Untitled Chat";
          const withoutTarget = state.lastPinnedItems.filter((p) => p.cid !== normCid);
          state.lastPinnedItems = [
            {
              cid: normCid,
              id: normCid,
              title: existingTitle,
              pinned: true,
              updatedAt: Date.now(),
              url: `${GEMINI_APP_URL}/${normCid}`,
              isTemp: false,
            },
            ...withoutTarget,
          ];
        } else {
          state.unpinnedCids.add(normCid);
          if (state.unpinnedCids.size > 500) {
            const oldest = state.unpinnedCids.values().next().value;
            if (oldest) state.unpinnedCids.delete(oldest);
          }
          state.lastPinnedItems = state.lastPinnedItems.filter((p) => p.cid !== normCid);
        }

        invalidateConversationCache(runtime, normCid);
        await runtime.invalidateConvCache?.(normCid);

        return { ok: true, cid: normCid, pinned };
      } catch (err) {
        throw normalizeError(err, "PROXY_10808_ERROR", "The action did not complete. The previous state has been restored; please try again.");
      }
    },
    { signal, timeoutMs: 35_000 }
  );
}

export async function renameConversation(runtime, { cid, title, signal = null } = {}) {
  const state = getSlotState(runtime);
  const normCid = assertValidCid(cid);
  if (isTempCid(runtime, state, normCid)) {
    throw createRelayError(400, "FORBIDDEN", "Temporary chats do not support renaming");
  }

  const cleanTitle = String(title ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanTitle || cleanTitle.length > MAX_TITLE_LENGTH) {
    throw createRelayError(400, "FORBIDDEN", "The chat title must not be empty and must not exceed 200 characters");
  }

  assertSlotNotLoginLocked(runtime);
  throwIfAborted(signal);

  return await runInSlotQueue(
    runtime,
    async (execRt = runtime) => {
      const rt = execRt || runtime;
      try {
        await rt.ensureReady?.();
        const page = rt.page;
        if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
          throw createRelayError(502, "PROXY_10808_ERROR", "The slot browser page is not ready yet.");
        }
        inspectPageUrlForErrors(page.url?.());

        let upstreamConfirmed = false;
        const rpcRes = await executeBatchRpc(page, {
          rpcId: RPC_RENAME_CONVERSATION,
          payloadArray: [`c_${normCid}`, cleanTitle],
          timeoutMs: 15_000,
          signal,
        });

        if (rpcRes.fatalError) {
          throw rpcRes.fatalError;
        }
        if (rpcRes.ok) {
          upstreamConfirmed = true;
        } else {
          await locateSidebarItemAndOpenMenu(page, normCid);

          const renameItem = page
            .locator(
              '[role="menuitem"]:has-text("Rename"), [role="menuitem"]:has-text("重命名"), button:has-text("Rename"), button:has-text("重命名")'
            )
            .first();
          if ((await renameItem.count()) === 0) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw createRelayError(502, "PROXY_10808_ERROR", "Could not find the Rename option in the current upstream menu");
          }
          await renameItem.click();
          if (typeof page.waitForTimeout === "function") await page.waitForTimeout(200);

          const input = page.locator('mat-dialog-container input, [role="dialog"] input, input[type="text"]').last();
          await input.waitFor({ state: "visible", timeout: 5_000 });
          await input.fill(cleanTitle);

          const saveBtn = page
            .locator(
              'mat-dialog-container button:has-text("Rename"), mat-dialog-container button:has-text("Save"), mat-dialog-container button:has-text("重命名"), mat-dialog-container button:has-text("保存"), [role="dialog"] button[data-test-id*="confirm"]'
            )
            .first();
          if ((await saveBtn.count()) > 0) {
            await saveBtn.click();
          } else {
            await input.press("Enter");
          }
          if (typeof page.waitForTimeout === "function") await page.waitForTimeout(350);
          upstreamConfirmed = true;
        }

        if (!upstreamConfirmed) {
          throw createRelayError(502, "PROXY_10808_ERROR", "The upstream rename operation was not confirmed");
        }

        // Only update RAM metadata & invalidate cache AFTER upstream confirmation
        state.knownTitles.set(normCid, cleanTitle);
        state.lastPinnedItems = state.lastPinnedItems.map((p) =>
          p.cid === normCid ? { ...p, title: cleanTitle } : p
        );

        invalidateConversationCache(runtime, normCid);
        await runtime.invalidateConvCache?.(normCid);

        return { ok: true, cid: normCid, title: cleanTitle };
      } catch (err) {
        throw normalizeError(err, "PROXY_10808_ERROR", "The action did not complete. The previous state has been restored; please try again.");
      }
    },
    { signal, timeoutMs: 35_000 }
  );
}

export async function deleteConversation(runtime, { cid, signal = null } = {}) {
  const state = getSlotState(runtime);
  const normCid = assertValidCid(cid);
  assertSlotNotLoginLocked(runtime);
  throwIfAborted(signal);

  return await runInSlotQueue(
    runtime,
    async (execRt = runtime) => {
      const rt = execRt || runtime;
      try {
        await rt.ensureReady?.();
        const page = rt.page;
        if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
          throw createRelayError(502, "PROXY_10808_ERROR", "The slot browser page is not ready yet.");
        }
        inspectPageUrlForErrors(page.url?.());

        let upstreamConfirmed = false;
        const rpcRes = await executeBatchRpc(page, {
          rpcId: RPC_DELETE_CONVERSATION,
          payloadArray: [`c_${normCid}`],
          timeoutMs: 15_000,
          signal,
        });

        if (rpcRes.fatalError) {
          throw rpcRes.fatalError;
        }
        if (rpcRes.ok) {
          upstreamConfirmed = true;
        } else {
          await locateSidebarItemAndOpenMenu(page, normCid);

          const delItem = page
            .locator(
              '[role="menuitem"]:has-text("Delete"), [role="menuitem"]:has-text("删除"), button:has-text("Delete"), button:has-text("删除")'
            )
            .first();
          if ((await delItem.count()) === 0) {
            await page.keyboard?.press?.("Escape").catch(() => {});
            throw createRelayError(502, "PROXY_10808_ERROR", "Could not find the Delete option in the current upstream menu");
          }
          await delItem.click();
          if (typeof page.waitForTimeout === "function") await page.waitForTimeout(250);

          const confirmBtn = page
            .locator(
              'mat-dialog-container button:has-text("Delete"), mat-dialog-container button:has-text("删除"), [role="dialog"] button:has-text("Delete"), [role="dialog"] button:has-text("删除"), button[data-test-id="confirm-button"]'
            )
            .first();
          if ((await confirmBtn.count()) > 0) {
            await confirmBtn.click();
          }
          if (typeof page.waitForTimeout === "function") await page.waitForTimeout(350);
          upstreamConfirmed = true;
        }

        if (!upstreamConfirmed) {
          throw createRelayError(502, "PROXY_10808_ERROR", "The upstream delete operation was not confirmed");
        }

        // Only purge metadata & invalidate cache AFTER upstream confirmation
        state.deletedCids.add(normCid);
        if (state.deletedCids.size > 500) {
          const oldest = state.deletedCids.values().next().value;
          if (oldest) state.deletedCids.delete(oldest);
        }
        state.unpinnedCids.delete(normCid);
        state.lastPinnedItems = state.lastPinnedItems.filter((p) => p.cid !== normCid);
        state.knownTitles.delete(normCid);
        purgeMediaRegistryForCid(state.mediaRegistry, normCid);

        invalidateConversationCache(runtime, normCid);
        await runtime.invalidateConvCache?.(normCid);

        return { ok: true, cid: normCid, deleted: true };
      } catch (err) {
        throw normalizeError(err, "PROXY_10808_ERROR", "The action did not complete. The previous state has been restored; please try again.");
      }
    },
    { signal, timeoutMs: 35_000 }
  );
}

// ============================================================================
// 4. enterTempChat & disposeTempChat (Strict Isolation & Idempotency)
// ============================================================================

export async function enterTempChat(runtime, { tempId = "", userId = "", signal = null } = {}) {
  const state = getSlotState(runtime);
  const resolvedTempId = String(tempId || "").trim()
    ? assertValidCid(tempId)
    : `temp_${crypto.randomBytes(8).toString("hex")}`;

  assertSlotNotLoginLocked(runtime);
  throwIfAborted(signal);

  return await runInSlotQueue(
    runtime,
    async (execRt = runtime) => {
      const rt = execRt || runtime;
      try {
        await rt.ensureReady?.();

        const page = rt.page;
        if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
          throw createRelayError(502, "PROXY_10808_ERROR", "The slot browser page is not ready yet.");
        }
        inspectPageUrlForErrors(page.url?.());

        // Prefer clicking official Temporary Chat toggle on Gemini UI; fallback to direct route parameter
        const clickedToggle = await page
          .evaluate(() => {
            const btn = document.querySelector(
              'button[data-test-id="temp-chat-button"], button[data-test-id="temporary-chat-button"], button[aria-label*="Temporary chat" i], button[aria-label*="临时对话"], a[href*="temporary-chat=true"]'
            );
            if (!btn || btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
            btn.click();
            return true;
          })
          .catch(() => false);

        if (clickedToggle) {
          if (typeof page.waitForTimeout === "function") {
            await page.waitForTimeout(250);
          }
        } else {
          await page.goto(`${GEMINI_APP_URL}?temporary-chat=true`, {
            waitUntil: "domcontentloaded",
            timeout: 28_000,
          });
        }

        inspectPageUrlForErrors(page.url?.());

        const pageUrl = String(page.url?.() || "");
        const cidMatch = pageUrl.match(/\/app\/([a-zA-Z0-9_-]+)/);
        const upstreamCid = cidMatch ? normalizeCid(cidMatch[1]) : "";

        // Mark temp session on SlotRuntimeContext & internal isolated registry (NEVER into convCache!)
        await runtime.markTempSession?.(resolvedTempId);
        state.disposedTempIds.delete(resolvedTempId);
        removeConvCacheEntry(runtime, state, resolvedTempId);

        if (upstreamCid && upstreamCid !== resolvedTempId) {
          await runtime.markTempSession?.(upstreamCid);
          state.disposedTempIds.delete(upstreamCid);
          state.tempAliasToId.set(upstreamCid, resolvedTempId);
          removeConvCacheEntry(runtime, state, upstreamCid);
        }

        state.tempSessions.set(resolvedTempId, {
          tempId: resolvedTempId,
          upstreamCid,
          userId: String(userId || "").trim(),
          createdAt: Date.now(),
        });

        // Guarantee temp IDs never linger in pinned snapshot
        state.lastPinnedItems = state.lastPinnedItems.filter(
          (p) => p.cid !== resolvedTempId && (!upstreamCid || p.cid !== upstreamCid)
        );

        return {
          ok: true,
          tempId: resolvedTempId,
          temporary: true,
          active: true,
        };
      } catch (err) {
        throw normalizeError(err, "PROXY_10808_ERROR", "Failed to enter the temporary chat");
      }
    },
    { signal, timeoutMs: 35_000 }
  );
}

export async function disposeTempChat(runtime, { tempId = "", signal = null } = {}) {
  const resolvedTempId = normalizeCid(tempId);
  if (!resolvedTempId) {
    return { ok: true, tempId: "", disposed: true };
  }
  if (!runtime || typeof runtime !== "object") {
    return { ok: true, tempId: resolvedTempId, disposed: true };
  }

  const state = getSlotState(runtime);

  // Resolve primary tempId if caller passed the upstream alias CID
  const mappedTempId = state.tempAliasToId.get(resolvedTempId) || resolvedTempId;
  const record = state.tempSessions.get(mappedTempId) || null;

  // Fast idempotent return when already disposed and no active record exists
  if (!record && state.disposedTempIds.has(resolvedTempId)) {
    return { ok: true, tempId: resolvedTempId, disposed: true };
  }

  // Also detect temporary sessions initiated directly by M04 via runtime.markTempSession(tempId)
  let wasRuntimeTemp = false;
  if (!record && typeof runtime.isTempSession === "function") {
    try {
      wasRuntimeTemp = Boolean(runtime.isTempSession(resolvedTempId));
    } catch {}
  }

  // Atomically clean all in-memory temp session records and temp media ownership
  state.tempSessions.delete(mappedTempId);
  state.tempSessions.delete(resolvedTempId);
  markDisposedTempId(state, resolvedTempId);
  markDisposedTempId(state, mappedTempId);
  purgeMediaRegistryForCid(state.tempMediaRegistry, resolvedTempId);
  purgeMediaRegistryForCid(state.tempMediaRegistry, mappedTempId);
  removeConvCacheEntry(runtime, state, resolvedTempId);
  removeConvCacheEntry(runtime, state, mappedTempId);

  if (record?.upstreamCid) {
    state.tempAliasToId.delete(record.upstreamCid);
    markDisposedTempId(state, record.upstreamCid);
    purgeMediaRegistryForCid(state.tempMediaRegistry, record.upstreamCid);
    removeConvCacheEntry(runtime, state, record.upstreamCid);
  }

  // Only attempt upstream page exit on first disposal of a genuinely active temp session
  if (record || wasRuntimeTemp) {
    const locked = typeof runtime.isLoginLocked === "function" && runtime.isLoginLocked();

    if (!locked && !signal?.aborted) {
      try {
        await runInSlotQueue(
          runtime,
          async (execRt = runtime) => {
            const rt = execRt || runtime;
            const page = rt.page;
            if (!page || (typeof page.isClosed === "function" && page.isClosed())) return;
            const url = String(page.url?.() || "");
            const isCurrentlyOnThisTemp =
              url.includes("temporary-chat=true") ||
              url.includes(`/app/${resolvedTempId}`) ||
              (record?.upstreamCid && url.includes(`/app/${record.upstreamCid}`)) ||
              (await page
                .evaluate(() =>
                  Boolean(
                    document.querySelector(
                      '[data-test-id*="temp-chat-exit"], [data-temporary-chat="true"], .temporary-chat-banner'
                    )
                  )
                )
                .catch(() => false));

            if (!isCurrentlyOnThisTemp) return;

            const clickedExit = await page
              .evaluate(() => {
                const exitBtn = document.querySelector(
                  'button[data-test-id="exit-temp-chat-button"], button[data-test-id="new-chat-button"], button[aria-label*="Exit temporary chat" i], button[aria-label*="退出临时对话"], button[aria-label*="New chat" i], button[aria-label*="新对话"]'
                );
                if (exitBtn && !exitBtn.disabled) {
                  exitBtn.click();
                  return true;
                }
                return false;
              })
              .catch(() => false);

            if (!clickedExit && typeof page.goto === "function") {
              await page.goto(GEMINI_APP_URL, { waitUntil: "domcontentloaded", timeout: 8_000 }).catch(() => {});
            }
          },
          { signal, timeoutMs: 8_000 }
        );
      } catch {
        // Strict idempotency: transient browser errors during temp disposal MUST NOT throw
      }
    }
  }

  return { ok: true, tempId: resolvedTempId, disposed: true };
}

// ============================================================================
// 5. refreshMediaTokens(runtime, { userId, cid, mediaIds })
// ============================================================================

function invokeStrictRuntimeMediaSigner(runtime, userId, meta) {
  const resolvedUserId = String(userId ?? "").trim();
  const resolvedSlotId = String(runtime?.slotId ?? "").trim();
  const upstreamUrl = String(meta?.url ?? "").trim();
  const kind = String(meta?.kind ?? "image").trim().toLowerCase();

  if (!resolvedUserId || !resolvedSlotId) {
    throw createRelayError(403, "FORBIDDEN", "Missing user or slot identifier for issuing a media token");
  }
  if (!isAllowedGoogleUrl(upstreamUrl)) {
    throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the upstream media URL is not on the trusted Google HTTPS allowlist");
  }
  if (kind !== "image" && kind !== "video" && kind !== "audio" && kind !== "file") {
    throw createRelayError(400, "UNSUPPORTED_FILE", "Unsupported media type");
  }

  const filename = sanitizeMediaFilename(
    meta?.filename,
    kind === "video" ? "video.mp4" : kind === "audio" ? "audio.mp3" : kind === "file" ? "file.bin" : "image.png"
  );
  const mimeType = sanitizeMimeType(
    meta?.mimeType,
    kind === "video"
      ? "video/mp4"
      : kind === "audio"
        ? "audio/mpeg"
        : kind === "file"
          ? "application/octet-stream"
          : "image/png"
  );

  let signed;
  const claims = {
    cid: String(meta?.cid || ""),
    mediaId: String(meta?.mediaId || ""),
    shared: Boolean(meta?.shared),
    ownerUserId: String(meta?.ownerUserId || ""),
    ...(meta?.fallbackUrl ? { fallbackUrl: String(meta.fallbackUrl) } : {}),
    ...(meta?.slotKind ? { slotKind: String(meta.slotKind) } : {}),
    ...(Number.isInteger(Number(meta?.turnIndex)) && Number(meta.turnIndex) >= 0
      ? { turnIndex: Number(meta.turnIndex) }
      : {}),
    ...(Number.isInteger(Number(meta?.itemIndex)) && Number(meta.itemIndex) >= 0
      ? { itemIndex: Number(meta.itemIndex) }
      : {}),
    ...(Number.isInteger(Number(meta?.kindOrdinal)) && Number(meta.kindOrdinal) >= 0
      ? { kindOrdinal: Number(meta.kindOrdinal) }
      : {}),
  };
  if (typeof runtime.signMediaToken === "function") {
    signed = runtime.signMediaToken(resolvedUserId, {
      slotId: resolvedSlotId,
      url: upstreamUrl,
      kind,
      filename,
      mimeType,
      ...claims,
    });
  } else {
    const runtimeStore = runtime?.configStore || runtime?.store;
    signed = relaySignMediaToken({
      userId: resolvedUserId,
      slotId: resolvedSlotId,
      url: upstreamUrl,
      kind,
      filename,
      mimeType,
      ...claims,
      ...(runtimeStore ? { store: runtimeStore } : {}),
    });
  }

  // Defense-in-depth binding check when signer returns payload metadata
  if (signed && typeof signed === "object" && signed.payload && typeof signed.payload === "object") {
    if (
      String(signed.payload.u || "").trim() !== resolvedUserId ||
      String(signed.payload.s || "").trim() !== resolvedSlotId
    ) {
      throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the issued media token does not match the current user or slot");
    }
  }

  let streamUrl = "";
  let expiresAt = Date.now() + MEDIA_TOKEN_TTL_MS;
  if (typeof signed === "string") {
    streamUrl = signed.startsWith("/api/gemini/media/") ? signed : "";
  } else if (signed && typeof signed === "object") {
    if (typeof signed.streamUrl === "string" && signed.streamUrl.startsWith("/api/gemini/media/")) {
      streamUrl = signed.streamUrl;
    } else if (typeof signed.token === "string" && signed.token) {
      streamUrl = buildMediaStreamUrl(signed.token);
    }
    if (Number.isFinite(Number(signed.expiresAt))) {
      expiresAt = Number(signed.expiresAt);
    }
  }

  if (!streamUrl) {
    throw createRelayError(500, "FORBIDDEN", "Failed to issue the media token");
  }

  return { streamUrl, expiresAt, filename, mimeType };
}

function collectFreshCandidatesFromRawTurns(rawTurns, { slotId, cid, runtime = null }) {
  const byId = new Map();
  const list = [];
  const disallowedBySlot = new Map();

  // Record any disallowed raw URLs by positional coordinate so SSRF injection raises 403 FORBIDDEN instead of 404
  if (Array.isArray(rawTurns)) {
    for (let tIdx = 0; tIdx < rawTurns.length; tIdx++) {
      const rt = rawTurns[tIdx];
      if (!rt || typeof rt !== "object") continue;
      if (Array.isArray(rt.media)) {
        rt.media.forEach((m, mIdx) => {
          const rawUrl = String(m?.upstreamUrl || m?.url || m?.src || "").trim();
          // Unresolved blob: is missing media awaiting Node-side binding,
          // not an SSRF attempt; only flag real non-allowlisted URLs.
          if (rawUrl && !rawUrl.startsWith("blob:") && !isAllowedGoogleUrl(rawUrl)) {
            disallowedBySlot.set(`${tIdx}|media|${mIdx}`, rawUrl);
          }
        });
      }
      if (Array.isArray(rt.userAttachments)) {
        rt.userAttachments.forEach((att, aIdx) => {
          const rawUrl = String(att?.upstreamUrl || att?.url || att?.src || "").trim();
          if (rawUrl && !rawUrl.startsWith("blob:") && !isAllowedGoogleUrl(rawUrl)) {
            disallowedBySlot.set(`${tIdx}|userAttachment|${aIdx}`, rawUrl);
          }
        });
      }
      if (Array.isArray(rt.generatedFiles)) {
        rt.generatedFiles.forEach((gf, fIdx) => {
          const rawUrl = String(gf?.upstreamUrl || gf?.url || gf?.href || "").trim();
          if (rawUrl && !rawUrl.startsWith("blob:") && !isAllowedGoogleUrl(rawUrl)) {
            disallowedBySlot.set(`${tIdx}|generatedFile|${fIdx}`, rawUrl);
          }
        });
      }
      if (Array.isArray(rt.richCards)) {
        rt.richCards.forEach((card, cIdx) => {
          const rawThumb = String(card?.thumbnailUrl || card?.thumbnail || "").trim();
          if (rawThumb && !isAllowedGoogleUrl(rawThumb)) {
            disallowedBySlot.set(`${tIdx}|richCard|${cIdx}`, rawThumb);
          }
        });
      }
    }
  }

  // Dry-run M02 normalization (zero premature signing) to get canonical mediaIds and allowlisted URLs
  const registeredById = new Map();
  const turns = normalizeConversationTurns(rawTurns, {
    userId: "",
    slotId,
    cid,
    runtime,
    signMediaToken: () => "",
    onMediaRegistered: (rec) => {
      if (rec && rec.mediaId && rec.upstreamUrl) {
        registeredById.set(rec.mediaId, { ...rec });
      }
    },
  });

  const seenIds = new Set();
  const kindOrdinalCounters = new Map();
  const pushCandidate = (rec, turnIndex, slotKind, itemIndex) => {
    if (!rec || !rec.mediaId || seenIds.has(rec.mediaId)) return;
    seenIds.add(rec.mediaId);
    const kKey = `${turnIndex}|${slotKind}|${String(rec.kind || "image").toLowerCase()}`;
    const computedKindOrdinal = kindOrdinalCounters.get(kKey) || 0;
    kindOrdinalCounters.set(kKey, computedKindOrdinal + 1);
    const kindOrdinal =
      Number.isInteger(rec.kindOrdinal) && rec.kindOrdinal >= 0
        ? rec.kindOrdinal
        : computedKindOrdinal;
    const candidate = {
      ...rec,
      turnIndex,
      slotKind,
      itemIndex,
      kindOrdinal,
      urlPathKey: getUrlOriginAndPath(rec.upstreamUrl),
    };
    byId.set(candidate.mediaId, candidate);
    list.push(candidate);
  };

  for (let tIdx = 0; tIdx < turns.length; tIdx++) {
    const turn = turns[tIdx];
    const rawTurn = rawTurns[tIdx];

    if (Array.isArray(turn.media)) {
      for (let mIdx = 0; mIdx < turn.media.length; mIdx++) {
        const m = turn.media[mIdx];
        const rec = registeredById.get(m.mediaId);
        if (rec) {
          pushCandidate(rec, tIdx, "media", mIdx);
        } else if (m?.assetId && String(m.streamUrl || "").startsWith("/api/gemini/assets/")) {
          pushCandidate(
            {
              mediaId: m.mediaId,
              assetId: String(m.assetId),
              directStreamUrl: String(m.streamUrl),
              upstreamUrl: "",
              kind: String(m.kind || "image").toLowerCase(),
              filename: String(m.filename || m.name || "image.png"),
              mimeType: String(m.mimeType || "image/png"),
              kindOrdinal: m.kindOrdinal,
            },
            tIdx,
            "media",
            mIdx
          );
        }
      }
    }
    if (Array.isArray(turn.userAttachments)) {
      for (let aIdx = 0; aIdx < turn.userAttachments.length; aIdx++) {
        const rec = registeredById.get(turn.userAttachments[aIdx].mediaId);
        if (rec) pushCandidate(rec, tIdx, "userAttachment", aIdx);
      }
    }
    if (Array.isArray(turn.generatedFiles)) {
      for (let fIdx = 0; fIdx < turn.generatedFiles.length; fIdx++) {
        const gf = turn.generatedFiles[fIdx];
        const rec = registeredById.get(gf.mediaId || gf.fileId);
        if (rec) pushCandidate(rec, tIdx, "generatedFile", fIdx);
      }
    }
    if (Array.isArray(turn.richCards) && Array.isArray(rawTurn?.richCards)) {
      const turnSeed = `${slotId || ""}|${cid}|${tIdx}|${turn.role}`;
      for (let cIdx = 0; cIdx < rawTurn.richCards.length; cIdx++) {
        const rawThumb = String(rawTurn.richCards[cIdx]?.thumbnailUrl || rawTurn.richCards[cIdx]?.thumbnail || "").trim();
        if (!rawThumb) continue;
        const thumbId = createStableId("med", `${turnSeed}|card_thumb|${cIdx}`);
        const rec = registeredById.get(thumbId);
        if (rec) pushCandidate(rec, tIdx, "richCard", cIdx);
      }
    }
  }

  for (const [id, rec] of registeredById) {
    if (!seenIds.has(id)) {
      pushCandidate(rec, -1, "media", -1);
    }
  }

  return { byId, list, disallowedBySlot };
}

export async function refreshMediaTokens(
  runtime,
  { userId, cid, mediaIds = [], mediaDescriptors = [], actorUserId = "", signal = null, allowInternalSharedRead = false, shareToken = "", userRole = "", ownerUserId = "" } = {}
) {
  const state = getSlotState(runtime);
  const normUserId = await assertUserAuthorizedForRuntime(runtime, userId, cid, { allowInternalSharedRead, shareToken, userRole });
  const normActor = String(actorUserId ?? "").trim();
  if (normActor && normActor !== normUserId) {
    throw createRelayError(403, "FORBIDDEN", "Issuing media tokens on behalf of another user is not allowed");
  }

  const normCid = assertValidCid(cid);
  assertSlotNotLoginLocked(runtime);
  throwIfAborted(signal);

  if (state.disposedTempIds.has(normCid)) {
    throw createRelayError(404, "NOT_FOUND", "This temporary chat has been cleared; its media token cannot be renewed");
  }
  if (isDeletedCid(runtime, state, normCid)) {
    throw createRelayError(404, "NOT_FOUND", "This chat has been deleted");
  }

  const isTemp = isTempCid(runtime, state, normCid);
  const activeRegistry = isTemp ? state.tempMediaRegistry : state.mediaRegistry;
  pruneMediaRegistry(state.mediaRegistry);
  pruneMediaRegistry(state.tempMediaRegistry);

  const normalizedRequestedIds = Array.isArray(mediaIds)
    ? Array.from(new Set(mediaIds.map((id) => String(id ?? "").trim()).filter(Boolean)))
    : [];

  // Strict pre-flight cross-user & cross-conversation ownership verification
  if (normalizedRequestedIds.length > 0) {
    for (const reqId of normalizedRequestedIds) {
      const existing = state.mediaRegistry.get(reqId) || state.tempMediaRegistry.get(reqId);
      if (existing) {
        if (existing.cid !== normCid) {
          throw createRelayError(403, "FORBIDDEN", "You do not have permission to renew a media token across chats");
        }
        if (!allowInternalSharedRead && String(userRole).toLowerCase() !== "admin" && existing.authorizedUsers.size > 0 && !existing.authorizedUsers.has(normUserId)) {
          throw createRelayError(403, "FORBIDDEN", "You do not have permission to renew another user's media token");
        }
      }
    }
  } else {
    // If refreshing all media in cid, reject if cid's registered media belongs strictly to other users
    let cidRegisteredCount = 0;
    let userAuthorizedCount = 0;
    for (const entry of activeRegistry.values()) {
      if (entry.cid !== normCid) continue;
      cidRegisteredCount += 1;
      if (entry.authorizedUsers.has(normUserId)) userAuthorizedCount += 1;
    }
    if (!allowInternalSharedRead && String(userRole).toLowerCase() !== "admin" && cidRegisteredCount > 0 && userAuthorizedCount === 0) {
      throw createRelayError(403, "FORBIDDEN", "You do not have permission to renew another user's media token");
    }
  }

  // Invalidate non-temp convCache before re-collecting fresh upstream URLs
  if (!isTemp) {
    invalidateConversationCache(runtime, normCid);
    await runtime.invalidateConvCache?.(normCid);
  }

  let rawResult;
  try {
    rawResult = await extractRawConversationFromUpstream(runtime, state, {
      cid: normCid,
      isTemp,
      reloadIfSameUrl: !isTemp,
      signal,
      userId: ownerUserId || normUserId,
    });
  } catch (err) {
    throw normalizeError(err, "PROXY_10808_ERROR", "Failed to re-collect the upstream media URL");
  }

  const { byId: freshById, list: freshList, disallowedBySlot } = collectFreshCandidatesFromRawTurns(
    rawResult.rawTurns,
    { slotId: String(runtime.slotId || ""), cid: normCid, runtime }
  );

  const targetIds =
    normalizedRequestedIds.length > 0 ? normalizedRequestedIds : freshList.map((item) => item.mediaId);

  const items = [];
  const refreshed = {};
  const missingIds = [];
  const usedFreshCandidates = new Set();
  const descriptorById = new Map(
    (Array.isArray(mediaDescriptors) ? mediaDescriptors : [])
      .filter((d) => d && String(d.mediaId || "").trim())
      .map((d) => [String(d.mediaId).trim(), d])
  );

  for (let reqIdx = 0; reqIdx < targetIds.length; reqIdx += 1) {
    const reqId = targetIds[reqIdx];
    const prevEntry = activeRegistry.get(reqId) || null;
    const desc = descriptorById.get(reqId) || null;
    const expectedSlotKind =
      String(desc?.slotKind || "").trim() ||
      String(prevEntry?.slotKind || "").trim() ||
      inferSlotKindFromMediaId(reqId);
    const slotKindCompatible = (cand) =>
      Boolean(cand && (!expectedSlotKind || cand.slotKind === expectedSlotKind));

    let candidate = freshById.get(reqId) || null;
    if (candidate && !slotKindCompatible(candidate)) {
      candidate = null;
    }

    // Resilient matching when Google rotates signed query parameters on the upstream URL
    if (!candidate && prevEntry) {
      if (prevEntry.urlPathKey) {
        candidate =
          freshList.find(
            (c) =>
              slotKindCompatible(c) &&
              c.urlPathKey === prevEntry.urlPathKey &&
              c.kind === prevEntry.kind
          ) || null;
      }
      if (!candidate && prevEntry.turnIndex >= 0 && prevEntry.itemIndex >= 0) {
        const slotKey = `${prevEntry.turnIndex}|${prevEntry.slotKind}|${prevEntry.itemIndex}`;
        if (disallowedBySlot.has(slotKey)) {
          throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the upstream media URL is not on the trusted Google HTTPS allowlist");
        }
        candidate =
          freshList.find(
            (c) =>
              slotKindCompatible(c) &&
              c.turnIndex === prevEntry.turnIndex &&
              c.slotKind === prevEntry.slotKind &&
              c.itemIndex === prevEntry.itemIndex &&
              c.kind === prevEntry.kind
          ) || null;
        if (!candidate) {
          const sameTurnAndKind = freshList.filter(
            (c) =>
              !usedFreshCandidates.has(c) &&
              slotKindCompatible(c) &&
              c.turnIndex === prevEntry.turnIndex &&
              c.slotKind === prevEntry.slotKind &&
              c.kind === prevEntry.kind
          );
          if (Number.isInteger(prevEntry.kindOrdinal) && prevEntry.kindOrdinal >= 0) {
            candidate =
              sameTurnAndKind.find((c) => c.kindOrdinal === prevEntry.kindOrdinal) ||
              sameTurnAndKind[prevEntry.kindOrdinal] ||
              null;
          }
          if (!candidate && sameTurnAndKind.length === 1) candidate = sameTurnAndKind[0];
        }
      }
    }

    // Descriptor match (cold registry after restart / local-cache hit / post-30d stub):
    // the client/stub sends stable coordinates, so a single requested id can
    // match its exact fresh candidate even among many media items or when
    // Gemini shifts mixed [PDF, PNG] itemIndex and renames "uploaded-image.png".
    if (!candidate && desc) {
      const descKind = String(desc.kind || "").trim().toLowerCase();
      const descTurn = Number.isInteger(Number(desc.turnIndex)) ? Number(desc.turnIndex) : -1;
      const descItem = Number.isInteger(Number(desc.itemIndex)) ? Number(desc.itemIndex) : -1;
      const rawDescOrd = desc.kindOrdinal;
      const descKindOrdinal =
        rawDescOrd !== undefined &&
        rawDescOrd !== null &&
        rawDescOrd !== "" &&
        Number.isInteger(Number(rawDescOrd)) &&
        Number(rawDescOrd) >= 0
          ? Number(rawDescOrd)
          : -1;
      const descSlotKind = String(desc.slotKind || "").trim() || expectedSlotKind;
      const descName = String(desc.filename || "").trim().toLowerCase();
      if (descTurn >= 0 && descItem >= 0) {
        candidate =
          freshList.find(
            (c) =>
              !usedFreshCandidates.has(c) &&
              slotKindCompatible(c) &&
              c.turnIndex === descTurn &&
              c.itemIndex === descItem &&
              (!descSlotKind || c.slotKind === descSlotKind) &&
              (!descKind || c.kind === descKind)
          ) || null;
      }
      if (!candidate && descName) {
        const byName = freshList.filter(
          (c) =>
            !usedFreshCandidates.has(c) &&
            slotKindCompatible(c) &&
            (!descSlotKind || c.slotKind === descSlotKind) &&
            String(c.filename || "").trim().toLowerCase() === descName &&
            (!descKind || c.kind === descKind) &&
            (descTurn < 0 || c.turnIndex === descTurn)
        );
        if (byName.length === 1) candidate = byName[0];
      }
      // Fallback #3: within-turn kindOrdinal (or unique single candidate of that kind)
      // resolves mixed turns like [report.pdf (itemIndex 0), diagram.png (itemIndex 1)]
      // where Gemini mounts images first (aIdx 0) as "uploaded-image.png".
      if (!candidate && descTurn >= 0 && descKind) {
        const sameTurnAndKind = freshList.filter(
          (c) =>
            !usedFreshCandidates.has(c) &&
            slotKindCompatible(c) &&
            c.turnIndex === descTurn &&
            (!descSlotKind || c.slotKind === descSlotKind) &&
            c.kind === descKind
        );
        if (descKindOrdinal >= 0) {
          candidate =
            sameTurnAndKind.find((c) => c.kindOrdinal === descKindOrdinal) ||
            sameTurnAndKind[descKindOrdinal] ||
            null;
        }
        if (!candidate && sameTurnAndKind.length === 1) {
          candidate = sameTurnAndKind[0];
        }
      }
    }

    // Post-restart / local-cache recovery: positional fallback is STRICTLY
    // scoped within the same slotKind so a userAttachment can NEVER satisfy a
    // generated-media request (or vice versa).
    if (!candidate && !prevEntry && freshList.length > 0 && disallowedBySlot.size === 0) {
      const freshSameRole = expectedSlotKind
        ? freshList.filter((c) => c.slotKind === expectedSlotKind)
        : freshList;
      const targetsSameRole = expectedSlotKind
        ? targetIds.filter((id) => {
            const idSlotKind =
              String(descriptorById.get(id)?.slotKind || "").trim() ||
              String(activeRegistry.get(id)?.slotKind || "").trim() ||
              inferSlotKindFromMediaId(id);
            return idSlotKind === expectedSlotKind;
          })
        : targetIds;
      if (freshSameRole.length > 0 && freshSameRole.length === targetsSameRole.length) {
        const roleReqIdx = targetsSameRole.indexOf(reqId);
        const positional =
          roleReqIdx >= 0 && freshSameRole[roleReqIdx] && !usedFreshCandidates.has(freshSameRole[roleReqIdx])
            ? freshSameRole[roleReqIdx]
            : null;
        if (positional && slotKindCompatible(positional)) {
          candidate = positional;
        }
      }
    }

    if (!candidate) {
      if (freshList.length === 0 && disallowedBySlot.size > 0) {
        throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the upstream media URL is not on the trusted Google HTTPS allowlist");
      }
      missingIds.push(reqId);
      continue;
    }
    usedFreshCandidates.add(candidate);

    if (candidate.assetId && candidate.directStreamUrl && !candidate.upstreamUrl) {
      const refreshedItem = {
        mediaId: reqId,
        assetId: candidate.assetId,
        slotKind: candidate.slotKind,
        kind: candidate.kind,
        streamUrl: candidate.directStreamUrl,
        posterUrl: "",
        filename: candidate.filename,
        mimeType: candidate.mimeType,
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      };
      items.push(refreshedItem);
      refreshed[reqId] = refreshedItem;
      continue;
    }

    if (!isAllowedGoogleUrl(candidate.upstreamUrl)) {
      throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the upstream media URL is not on the trusted Google HTTPS allowlist");
    }

    const signedMain = invokeStrictRuntimeMediaSigner(runtime, normUserId, {
      url: candidate.upstreamUrl,
      ...(candidate.fallbackUrl ? { fallbackUrl: candidate.fallbackUrl } : {}),
      kind: candidate.kind,
      filename: candidate.filename,
      mimeType: candidate.mimeType,
      cid: normCid,
      mediaId: reqId,
      slotKind: candidate.slotKind,
      turnIndex: candidate.turnIndex,
      itemIndex: candidate.itemIndex,
      kindOrdinal: candidate.kindOrdinal,
      shared: Boolean(allowInternalSharedRead),
      ownerUserId,
    });

    let posterUrl = "";
    if (candidate.posterUpstreamUrl && isAllowedGoogleUrl(candidate.posterUpstreamUrl)) {
      const signedPoster = invokeStrictRuntimeMediaSigner(runtime, normUserId, {
        url: candidate.posterUpstreamUrl,
        kind: "image",
        filename: "poster.jpg",
        mimeType: "image/jpeg",
        cid: normCid,
        mediaId: reqId,
        slotKind: candidate.slotKind,
        turnIndex: candidate.turnIndex,
        itemIndex: candidate.itemIndex,
        kindOrdinal: candidate.kindOrdinal,
        shared: Boolean(allowInternalSharedRead),
        ownerUserId,
      });
      posterUrl = signedPoster.streamUrl;
    }

    registerMediaOwnership(state, {
      isTemp,
      cid: normCid,
      slotId: runtime.slotId,
      userId: normUserId,
      record: {
        ...candidate,
        mediaId: reqId,
      },
    });
    if (candidate.mediaId !== reqId) {
      registerMediaOwnership(state, {
        isTemp,
        cid: normCid,
        slotId: runtime.slotId,
        userId: normUserId,
        record: candidate,
      });
    }

    const refreshedItem = {
      mediaId: reqId,
      slotKind: candidate.slotKind,
      kind: candidate.kind,
      streamUrl: signedMain.streamUrl,
      posterUrl,
      filename: signedMain.filename,
      mimeType: signedMain.mimeType,
      expiresAt: signedMain.expiresAt,
    };

    items.push(refreshedItem);
    refreshed[reqId] = refreshedItem;
  }

  if (missingIds.length > 0 || items.length === 0) {
    console.warn(
      `[media] refresh requested=${targetIds.length} refreshed=${items.length} missing=${missingIds.length} ` +
        `fresh=${freshList.length} disallowed=${disallowedBySlot.size}`
    );
  }
  if (items.length === 0) {
    if (disallowedBySlot.size > 0) {
      throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the upstream media URL is not on the trusted Google HTTPS allowlist");
    }
    throw createRelayError(404, "NOT_FOUND", "No renewable media resource was found in the target chat");
  }

  return {
    ok: true,
    cid: normCid,
    slotId: String(runtime.slotId || ""),
    userId: normUserId,
    items,
    refreshed,
    missingIds,
  };
}

/**
 * Hydrate the RAM mediaRegistry from local-text-cache turns (which carry
 * `_upstreamUrl`). Without this, a cache-hit conversation read never
 * registers its media, so a later 410 -> /media/refresh finds no prevEntry
 * and cannot match the rotated upstream URL. Returns entries registered.
 */
export function registerCachedMedia(runtime, { userId = "", cid = "", turns = [] } = {}) {
  if (!runtime || typeof runtime !== "object" || !Array.isArray(turns)) return 0;
  const normCid = normalizeCid(cid);
  if (!normCid) return 0;
  const state = getSlotState(runtime);
  let registered = 0;
  const registerList = (list, turnIndex, slotKind, kindOf) => {
    (Array.isArray(list) ? list : []).forEach((item, itemIndex) => {
      const mediaId = String(item?.mediaId || item?.fileId || item?.id || "").trim();
      const upstreamUrl = String(item?._upstreamUrl || "").trim();
      if (!mediaId || !upstreamUrl || !isAllowedGoogleUrl(upstreamUrl)) return;
      registerMediaOwnership(state, {
        isTemp: false,
        cid: normCid,
        slotId: runtime.slotId,
        userId,
        record: {
          mediaId,
          kind: kindOf(item),
          upstreamUrl,
          filename: item?.filename || item?.name || "media.bin",
          mimeType: item?.mimeType || "application/octet-stream",
          turnIndex,
          slotKind,
          itemIndex,
        },
      });
      registered += 1;
    });
  };
  turns.forEach((turn, tIdx) => {
    const turnIndex = Number.isInteger(turn?.turnIndex) ? turn.turnIndex : tIdx;
    registerList(turn?.media, turnIndex, "media", (m) => m?.kind || "image");
    registerList(turn?.userAttachments, turnIndex, "userAttachment", (a) => a?.kind || "file");
    registerList(turn?.generatedFiles, turnIndex, "generatedFile", () => "file");
  });
  return registered;
}

export function getConversationMediaUrls(runtime, cid) {
  const map = new Map();
  if (!runtime || typeof runtime !== "object") return map;
  const state = slotStates.get(runtime);
  const normCid = normalizeCid(cid);
  if (!state || !normCid) return map;
  for (const [mediaId, rec] of state.mediaRegistry.entries()) {
    if (normalizeCid(rec?.cid) !== normCid) continue;
    const url = String(rec?.upstreamUrl || rec?.url || "").trim();
    if (!url || !isAllowedGoogleUrl(url)) continue;
    map.set(mediaId, {
      url,
      ...(rec?.fallbackUrl && isAllowedGoogleUrl(rec.fallbackUrl) ? { fallbackUrl: String(rec.fallbackUrl) } : {}),
      kind: String(rec?.kind || "image"),
      filename: String(rec?.filename || "media"),
      mimeType: String(
        rec?.mimeType || (rec?.kind === "file" ? "application/octet-stream" : "image/png")
      ),
    });
  }
  return map;
}

/**
 * Ultra-low-overhead live DOM snapshot from an ALREADY-OPEN conversation page.
 * Zero navigation, zero slot-queue blocking — used by task remote browser sync and
 * post-takeover background watch jobs so resumed Gemini tasks stream into our UI in real time.
 */
export async function extractLiveConversationFromOpenPage(
  runtime,
  page,
  { userId = "", cid = "" } = {}
) {
  if (!runtime || !page || typeof page.evaluate !== "function") return null;
  if (typeof page.isClosed === "function" && page.isClosed()) return null;

  const normCid = normalizeCid(cid);
  const normUserId = String(userId ?? "").trim();
  if (!normCid || !normUserId) return null;

  const state = getSlotState(runtime);
  if (isDeletedCid(runtime, state, normCid)) return null;
  let extracted = null;
  try {
    await hydrateMultiStepElicitationCard(page).catch(() => false);
    extracted = await page.evaluate((extractorScript) => {
      const pathname = String(location.pathname || "");
      const m = pathname.match(/\/(?:app|agent)\/([a-zA-Z0-9_-]+)/);
      const pageCid = m ? m[1] : "";
      const isAgentRoute = /^\/(?:u\/\d+\/)?agent\//i.test(pathname);
      const extractor = new Function(`return (${extractorScript});`)();
      const rawTurns = extractor.extractConversationDocument(document);
      const isVisible = (el) => {
        if (!el) return false;
        const cs = window.getComputedStyle(el);
        if (!cs || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const stopCandidates = Array.from(
        document.querySelectorAll(
          'input-area-v2 button[aria-label*="Stop" i], input-area-v2 button[aria-label*="停止"], .send-button-container button[aria-label*="Stop" i], button.stop-button, button[data-test-id="stop-button"], button.stop-task-button'
        )
      );
      const stopVisible = stopCandidates.some(isVisible);
      const compVisible = Array.from(
        document.querySelectorAll(
          'button[data-test-id="remy-combined-metadata-button"], button[data-test-id="remy-computer-use-button"], button[data-test-id="remy-vm-command-execution-button"], computer-use-action-menu button, computer-use-panel, vnc-viewer'
        )
      ).some(isVisible);
      const planPillEl = document.querySelector("remy-plan-pill button, .remy-plan-pill");
      const planStatusText = planPillEl
        ? String(planPillEl.textContent || "").replace(/\s+/g, " ").trim()
        : "";
      const hasRemyDom = Boolean(
        document.querySelector(
          "remy-plan-pill, .remy-plan-pill, remy-goal-status-footer, [data-test-id='remy-goal-status-footer'], spark-thinking-steps, remy-elicitation-card, remy-confirmation-card-v2, remy-confirmation-card, remy-output-artifact-card, remy-artifact-card, remy-scheduled-task-chip, remy-task-card"
        )
      );
      const cleanPageCid = pageCid.replace(/^c_/, "");
      const sidebarIsAgentLink = Boolean(
        cleanPageCid &&
          Array.from(document.querySelectorAll('a[href*="/agent/"]')).some((a) => {
            const h = String(a.getAttribute("href") || "");
            return h.includes(`/agent/${pageCid}`) || h.includes(`/agent/${cleanPageCid}`);
          })
      );
      const modeBtn =
        document.querySelector('[data-test-id="bard-mode-menu-button"]') ||
        document.querySelector("bard-mode-switcher button, .model-selector-button, input-area-v2 .logo-pill-btn");
      const rawModelText = modeBtn
        ? String(modeBtn.innerText || modeBtn.textContent || modeBtn.getAttribute("aria-label") || "")
            .replace(/\s+/g, " ")
            .trim()
        : "";
      let activeModel = "";
      if (/\bcarbon\b/i.test(rawModelText)) activeModel = "carbon";
      else if (/\bneon\b/i.test(rawModelText)) activeModel = "neon";
      else if (/\b(helium|hydrogen)\b/i.test(rawModelText)) activeModel = "helium";
      else if (/\bauto\b/i.test(rawModelText)) activeModel = "auto";
      const rawTitle = String(document.title || "")
        .replace(/\s*[-–—]\s*Google Gemini.*$/i, "")
        .replace(/\s*[-–—]\s*Gemini$/i, "")
        .trim();
      return {
        __g2gLiveExtract: true,
        pageCid,
        isAgentRoute,
        hasRemyDom,
        sidebarIsAgentLink,
        title: rawTitle || "Gemini",
        isUpstreamGenerating: stopVisible,
        hasComputerUse: Boolean(compVisible),
        planStatusText,
        activeModel,
        rawTurns: Array.isArray(rawTurns) ? rawTurns : [],
      };
    }, BROWSER_TURN_EXTRACTOR_SCRIPT);
  } catch {
    return null;
  }

  if (isDeletedCid(runtime, state, normCid)) return null;
  if (!extracted || extracted.__g2gLiveExtract !== true) return null;
  const pageCid = normalizeCid(extracted.pageCid || "");
  if (pageCid && pageCid !== normCid) {
    return null;
  }

  const rawTurns = Array.isArray(extracted.rawTurns) ? extracted.rawTurns : [];
  if (rawTurns.length === 0) return null;

  const isTemp = isTempCid(runtime, state, normCid);
  const title = sanitizeConversationTitle(
    extracted.title && extracted.title !== "Gemini" ? extracted.title : state.knownTitles.get(normCid) || extracted.title,
    "Gemini"
  );
  if (!isTemp && title !== "Gemini") {
    state.knownTitles.set(normCid, title);
  }

  const pendingConfirmation = rawTurns.some(
    (rt) =>
      rt?.actionConfirmation?.status === "pending" ||
      (Array.isArray(rt?.interactiveCards) && rt.interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking)) ||
      Boolean(rt?.waitingForUser?.active)
  );
  const planStatusStr = String(extracted.planStatusText || "").trim();
  const turnGoalLabel =
    [...rawTurns]
      .reverse()
      .find((t) => t?.role === "model" && t?.goalStatus?.label)?.goalStatus?.label || "";
  const effectivePlanStatus = planStatusStr || String(turnGoalLabel || "").trim();
  const isUpstreamGenerating = Boolean(extracted.isUpstreamGenerating && !pendingConfirmation);
  const realHasComputerUse = Boolean(extracted.hasComputerUse);
  const knownTaskCid = Boolean(runtime?.isKnownTaskCid?.(normCid));
  const detectedMode =
    knownTaskCid ||
    Boolean(extracted.isAgentRoute) ||
    Boolean(extracted.hasRemyDom) ||
    Boolean(extracted.sidebarIsAgentLink) ||
    realHasComputerUse ||
    Boolean(effectivePlanStatus) ||
    hasTaskTurnSignals(rawTurns)
      ? "task"
      : "chat";
  let activeModel = String(extracted.activeModel || "").trim();
  if (detectedMode === "task" && activeModel.toLowerCase() === "auto") {
    activeModel = "";
  }
  if (detectedMode === "task") {
    runtime?.rememberTaskCid?.(normCid);
  }
  const taskMeta = {
    hasComputerUse: realHasComputerUse,
    planStatusText: effectivePlanStatus,
    pendingConfirmation,
    ...(activeModel ? { model: activeModel } : {}),
    mode: detectedMode,
  };

  const turns = normalizeAndRegisterTurns(runtime, state, {
    userId: normUserId,
    cid: normCid,
    isTemp,
    rawTurns,
  });

  if (isUpstreamGenerating && turns.length > 0) {
    const last = turns[turns.length - 1];
    if (last && last.role === "model") {
      last.isStreaming = true;
    }
  }

  if (!isTemp && !isUpstreamGenerating && !pendingConfirmation) {
    setConvCacheEntry(runtime, state, normCid, {
      title,
      pinned: state.lastPinnedItems.some((p) => p.cid === normCid),
      model: activeModel,
      mode: detectedMode,
      taskMeta,
      rawTurns,
    });
  }

  return {
    cid: normCid,
    slotId: String(runtime.slotId || ""),
    title,
    isUpstreamGenerating,
    ...(activeModel ? { model: activeModel } : {}),
    mode: detectedMode,
    taskMeta,
    turns,
  };
}
