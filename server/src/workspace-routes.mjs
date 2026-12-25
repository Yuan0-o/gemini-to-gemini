import crypto from "node:crypto";
import express from "express";
import { createMediaStreamRelay } from "./media-stream-relay.mjs";
import { MAX_ATTACHMENTS_PER_MESSAGE, createUploadStreamRelay } from "./upload-stream-relay.mjs";
import { ensurePendingUserTurn } from "./pending-turn.mjs";
import { slotNickname } from "./slot-nickname.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  canonicalGoogleMediaUrlKey,
  inferSlotKindFromMediaId,
  isAllowedGoogleUrl,
  isSameGoogleSite,
  sanitizeMimeType,
  verifyMediaToken,
} from "./relay-provider.mjs";
import { normalizeProxyUrl, proxyStreamRequest } from "./proxy-net.mjs";
import {
  isGenericConversationTitle,
  deriveProvisionalTitleFromPrompt,
} from "./local-text-cache.mjs";
import {
  classifySlotError,
  compareConversationOrder,
  createSlotError,
  formatSafeErrorResponse,
  prepareConversationsForChronologicalSort,
} from "./slot-pool.mjs";
import {
  getAllowedLocalSlotIds,
  getDefaultLocalSlotId,
  hasUserSlotsTable,
  isAllowed as isUserSlotAllowed,
  listAllowed as listUserAllowedSlots,
} from "./user-slots.mjs";
import {
  healGeneratedFileMetadata,
  healGeneratedFiles,
  stripFileExecutionSource,
  stripKnownFileExtension,
} from "./document-files.mjs";
import {
  normalizeCid,
  listConversations,
  getConversation,
  getConversationMediaUrls,
  extractLiveConversationFromOpenPage,
  pinConversation,
  renameConversation,
  deleteConversation,
  purgeConversationRuntimeState,
  disposeTempChat,
  refreshMediaTokens,
  registerCachedMedia,
} from "./slot-conversations.mjs";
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
  confirmTurnAction,
  triggerInteractiveCardAction,
  downloadGeneratedFile,
  schedulePrefetchGeneratedFiles,
  validateModifyStyle,
  validateFeedbackRating,
  validateShareMode,
  validateResearchAction,
  validateActionDecision,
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
  createSavedInfo,
  updateSavedInfo,
  deleteSavedInfo,
  listExtensions,
  toggleExtension,
} from "./slot-workspace-features.mjs";
import { inspectActiveGenerationOnPage } from "./active-generation.mjs";
import { coerceModelForTier, normalizeAccountTier } from "./model-tier.mjs";
import { getGeneratedFileCache } from "./generated-file-cache.mjs";
import {
  coerceTaskModel,
  hasTaskTurnSignals,
  parseExplicitChatMode,
  policyAllowsUser,
  normalizeChatMode,
  normalizeTaskPolicy,
  TASK_MODE_DEFAULT_POLICY,
  TASK_TAKEOVER_DEFAULT_POLICY,
} from "./task-policy.mjs";
import { taskBrowserController } from "./slot-task-browser.mjs";
import {
  assetStreamUrl,
  getUserAssetStore,
  matchesSlotKind,
  serveUserAsset,
  userAssetIdFor,
} from "./user-asset-store.mjs";

/**
 * M06B Workspace Router (/api/gemini/* & deprecated /api/relay/*):
 * - Enforces authentication & strict user-bound slot isolation (cross-slot & cross-user -> 403 FORBIDDEN).
 * - Mounts M01 mediaStreamRelay (GET/HEAD /api/gemini/media/:token & /api/gemini/images/:imgId/png) and
 *   uploadStreamRelay (POST /api/gemini/upload/stream & DELETE /api/gemini/upload/:uploadId) BEFORE
 *   express.json({ limit: "2mb" }) and completely bypassing slot.enqueue().
 * - Exposes 100% of routes aligned with locked M07 api-client.js across M03, M04, and M05.
 * - Installs 15s .unref() SSE keep-alive heartbeat on every SSE endpoint, unconditionally cleaned up on close.
 * - Explicitly rejects legacy inlineFiles in /api/gemini/chat/stream & /api/gemini/images/generate (400 UNSUPPORTED_FILE).
 * - Explicitly retires legacy POST /api/relay/upload/init & POST /api/relay/download/sign (404 NOT_FOUND).
 * - Decoupled from admin/login modules with zero direct imports.
 */

export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;

// Model gating by authoritative account tier: Free=Auto, Plus=+Helium,
// Pro=+Neon, Ultra=+Carbon. Unknown tier never grants Neon or Carbon, so a
// client forcing an over-tier model via API/localStorage coerces to Auto.
export function sanitizeRequestedModel(raw, tier = "") {
  return coerceModelForTier(raw, tier);
}

/**
 * Cached generated-file lookup for the download route. Exact filename
 * (case-insensitive) wins; fileIndex is only a fallback when filename
 * is empty or unmatched, so indices shifted by chip filtering never
 * cross-wire another file's chipLocator/fileId.
 */
export function findCachedGeneratedFile(
  files = [],
  { filename = "", fileIndex = 0, fileId = "", canvasId = "" } = {}
) {
  const list = (Array.isArray(files) ? files : []).map((f) => healGeneratedFileMetadata(f, {}));
  const wantedFileId = String(fileId || "").trim();
  const wantedCanvasId = String(canvasId || "").trim();
  const wantedRaw = String(filename || "").trim();
  const wanted = String(
    healGeneratedFileMetadata({ filename: wantedRaw }, {}).filename || wantedRaw
  ).trim().toLowerCase();
  if (wanted) {
    const byName = list.find(
      (f) => String(f?.filename || "").trim().toLowerCase() === wanted
    );
    if (byName) return byName;
    // Extensionless cached chip vs healed request name (or vice versa):
    // strip only known extensions so dotted stems like report_v1.2.docx match.
    const stemOf = (n) => stripKnownFileExtension(String(n || "").trim().toLowerCase());
    const wantedStem = stemOf(wanted);
    const byStem = list.find((f) => {
      const name = String(f?.filename || "").trim().toLowerCase();
      return wantedStem && stemOf(name) === wantedStem;
    });
    if (byStem) return byStem;
  }
  if (wantedFileId) {
    const byId = list.find(
      (f) =>
        String(f?.fileId || "").trim() === wantedFileId ||
        String(f?.mediaId || "").trim() === wantedFileId
    );
    if (byId) return byId;
  }
  if (wantedCanvasId) {
    const byCanvas = list.find((f) => String(f?.canvasId || "").trim() === wantedCanvasId);
    if (byCanvas) return byCanvas;
  }
  return list.find((f) => Number(f?.fileIndex) === Number(fileIndex)) || null;
}

// Long-running generation tools (video/music/image/Deep Research) routinely
// take minutes upstream. The slot layer only enables activity-based deadline
// extension at >= 600s, so these requests must be given a bounded 600s base
// timeout instead of the 180s chat default, or they are cut off mid-generation
// (and stall-retry can double-spend generation quota).
export const LONG_GENERATION_TIMEOUT_MS = 600_000;
export const DEFAULT_ROUTE_CHAT_TIMEOUT_MS = 180_000;

const LONG_GENERATION_TOOLS = new Set(["video_gen", "music_gen", "image_gen", "deep_research"]);

const ROUTE_TOOL_ALIASES = Object.freeze({
  deep_research: "deep_research",
  deepresearch: "deep_research",
  "deep-research": "deep_research",
  "deep research": "deep_research",
  image_gen: "image_gen",
  imagegen: "image_gen",
  "image-gen": "image_gen",
  "create image": "image_gen",
  video_gen: "video_gen",
  videogen: "video_gen",
  "video-gen": "video_gen",
  "create video": "video_gen",
  music_gen: "music_gen",
  musicgen: "music_gen",
  "music-gen": "music_gen",
  "create music": "music_gen",
  guided_learning: "guided_learning",
  "guided learning": "guided_learning",
});

// Canvas was removed: old clients sending it get an explicit rejection,
// never a silent strip-and-bare-send.
const REMOVED_ROUTE_TOOLS = new Set(["canvas", "画布", "画布协作"]);
export function hasRemovedRouteTool(tools) {
  const list = Array.isArray(tools) ? tools : typeof tools === "string" && tools.trim() ? [tools] : [];
  return list.some((item) => REMOVED_ROUTE_TOOLS.has(String(item ?? "").trim().toLowerCase()));
}

export function normalizeRouteTools(tools) {
  const list = Array.isArray(tools) ? tools : typeof tools === "string" && tools.trim() ? [tools] : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const mapped = ROUTE_TOOL_ALIASES[String(item ?? "").trim().toLowerCase()];
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out;
}

export function resolveChatTimeoutMs(tools) {
  const normalized = normalizeRouteTools(tools);
  return normalized.some((t) => LONG_GENERATION_TOOLS.has(t))
    ? LONG_GENERATION_TIMEOUT_MS
    : DEFAULT_ROUTE_CHAT_TIMEOUT_MS;
}

// Concise media-route outcome log: tool/duration/media count/outcome only.
// Never log prompt text, tokens, URLs, user ids, or filenames.
export function logMediaRouteOutcome({ route, tool = "", durationMs = 0, mediaCount = 0, outcome = "ok", code = "" } = {}) {
  const safe = (v) => String(v ?? "").replace(/[^\w./:-]/g, "").slice(0, 64);
  console.info(
    `[media-route] route=${safe(route)} tool=${safe(tool) || "-"} outcome=${safe(outcome)}` +
      `${code ? ` code=${safe(code)}` : ""} media=${Math.max(0, Math.trunc(Number(mediaCount) || 0))}` +
      ` durationMs=${Math.max(0, Math.trunc(Number(durationMs) || 0))}`
  );
}

function countTurnMedia(result) {
  const media = result?.turn?.media;
  return Array.isArray(media) ? media.length : 0;
}

/**
 * Studio gallery ownership filter (strict): an item is kept only when its
 * cid is owned by the caller. Items without a cid, and every item when the
 * caller owns 0 conversations, are dropped — media tokens are signed for
 * the caller during scrape, so token validity proves nothing about owner.
 * Admin callers pass ownedCids=null (see all).
 */
export function filterStudioGalleryItems(items, { ownedCids = null } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!ownedCids) return [...list];
  const ownedSet = ownedCids instanceof Set ? ownedCids : new Set(ownedCids);
  if (ownedSet.size === 0) return [];
  return list.filter((item) => {
    const itemCid = normalizeCid(item?.cid || item?.conversationId || item?.sourceCid || "");
    return Boolean(itemCid && ownedSet.has(itemCid));
  });
}

/**
 * Parse a media-refresh request into stable-identity descriptors. Accepts the
 * legacy { mediaIds: ["id"] } shape and the richer
 * { mediaIds: [{ mediaId, kind, turnIndex, itemIndex, filename }] } /
 * { media: [...] } shapes so renewal can match by identity+kind+coordinates
 * instead of array position.
 */
export function parseMediaRefreshDescriptors(body = {}) {
  const rawList = [
    ...(Array.isArray(body?.media) ? body.media : []),
    ...(Array.isArray(body?.mediaIds) ? body.mediaIds : []),
  ];
  const seen = new Set();
  const descriptors = [];
  for (const raw of rawList) {
    const entry = raw && typeof raw === "object" ? raw : { mediaId: raw };
    const mediaId = String(entry.mediaId || entry.id || "").trim();
    if (!mediaId || seen.has(mediaId)) continue;
    seen.add(mediaId);
    const kind = String(entry.kind || "").trim().toLowerCase();
    const rawKindOrdinal = entry.kindOrdinal;
    const kindOrdinal =
      rawKindOrdinal !== undefined &&
      rawKindOrdinal !== null &&
      rawKindOrdinal !== "" &&
      Number.isInteger(Number(rawKindOrdinal)) &&
      Number(rawKindOrdinal) >= 0
        ? Number(rawKindOrdinal)
        : -1;
    descriptors.push({
      mediaId,
      kind: ["image", "video", "audio", "file"].includes(kind) ? kind : "",
      turnIndex: Number.isInteger(Number(entry.turnIndex)) && Number(entry.turnIndex) >= 0 ? Number(entry.turnIndex) : -1,
      itemIndex: Number.isInteger(Number(entry.itemIndex)) && Number(entry.itemIndex) >= 0 ? Number(entry.itemIndex) : -1,
      ...(kindOrdinal >= 0 ? { kindOrdinal } : {}),
      filename: String(entry.filename || entry.name || "").trim().slice(0, 240),
      slotKind: ["media", "userAttachment", "generatedFile", "richCard"].includes(String(entry.slotKind || ""))
        ? String(entry.slotKind)
        : "",
    });
  }
  return descriptors;
}

function resolveDbHandle(dbInput) {
  if (!dbInput) return null;
  if (typeof dbInput.prepare === "function") return dbInput;
  if (dbInput.db && typeof dbInput.db.prepare === "function") return dbInput.db;
  return null;
}

function setWorkspaceSecurityHeaders(req, res, next) {
  res.setHeader("Cache-Control", "private, no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
}

export function hasInlineFilesPayload(inlineFiles) {
  if (inlineFiles === undefined || inlineFiles === null) return false;
  if (Array.isArray(inlineFiles)) return inlineFiles.length > 0;
  if (typeof inlineFiles === "string") return inlineFiles.trim().length > 0;
  if (typeof inlineFiles === "object") return Object.keys(inlineFiles).length > 0;
  return Boolean(inlineFiles);
}

function generateRequestId(prefix = "req") {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function isAdminUser(user) {
  return Boolean(user && user.role === "admin");
}

function sendWorkspaceError(req, res, err, { fallbackStatus = 500, fallbackCode = "PROXY_10808_ERROR", fallbackMessage } = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const formatted = formatSafeErrorResponse(err, {
    isAdmin: isAdminUser(req.user),
    fallbackStatus,
    fallbackCode,
    fallbackMessage,
  });
  if (formatted.status === 401 && formatted.body && typeof formatted.body === "object") {
    formatted.body.authScope = err?.authScope === "site" ? "site" : "upstream_slot";
  }
  res.status(formatted.status).json(formatted.body);
}

function createRequestAbortTracker(req, res) {
  const controller = new AbortController();
  const abort = (reason = "CLIENT_DISCONNECTED") => {
    if (!controller.signal.aborted) {
      try {
        controller.abort(reason);
      } catch {}
    }
  };
  const onReqAborted = () => abort("CLIENT_ABORTED");
  const onReqClose = () => {
    // Node 18/22 emits req 'close' immediately after POST body is consumed (req.complete === true)
    if (!req.complete) abort("CLIENT_REQ_CLOSED");
  };
  const onResClose = () => {
    if (!res.writableEnded) abort("CLIENT_RES_CLOSED");
  };

  req.once("aborted", onReqAborted);
  req.once("close", onReqClose);
  res.once("close", onResClose);

  const cleanup = () => {
    req.off("aborted", onReqAborted);
    req.off("close", onReqClose);
    res.off("close", onResClose);
  };

  return {
    controller,
    signal: controller.signal,
    abort,
    cleanup,
  };
}

/**
 * Manages a single SSE response lifecycle with:
 * - Standard event/data framing & guaranteed { userId, cid, requestId } triplet injection
 * - 15s .unref() ': keep-alive\n\n' heartbeat timer unconditionally cleared on finish/disconnect
 * - Compatible with M04 createTripletEmitter / startSseHeartbeat and M05 createSafeEmitter
 */
export function createSseSession(
  req,
  res,
  {
    userId = "",
    cid = "",
    pinCid = false,
    requestId = "",
    heartbeatIntervalMs = DEFAULT_SSE_HEARTBEAT_MS,
    onCidResolved = null,
  } = {}
) {
  const safeUserId = String(userId ?? "").trim();
  const safeRequestId = String(requestId ?? "").trim() || generateRequestId("sse");
  let currentCid = normalizeCid(cid);
  let lastNotifiedCid = currentCid;
  const safeInterval = Math.max(20, Number(heartbeatIntervalMs) || DEFAULT_SSE_HEARTBEAT_MS);

  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "private, no-store, no-transform");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }

  let closed = false;
  let terminalEmitted = false;
  let lastWriteAt = Date.now();
  let heartbeatTimer = null;
  const abortTracker = createRequestAbortTracker(req, res);

  const canWrite = () => !closed && !res.writableEnded && !res.destroyed;

  const writeRaw = (chunk) => {
    if (!canWrite()) return false;
    try {
      res.write(chunk);
      lastWriteAt = Date.now();
      return true;
    } catch {
      close();
      return false;
    }
  };

  const writeComment = (comment = ": keep-alive\n\n") => {
    const text = String(comment || ": keep-alive\n\n");
    const formatted = text.endsWith("\n\n") ? text : `${text.replace(/\n+$/, "")}\n\n`;
    return writeRaw(formatted);
  };

  const emit = (eventName, data = {}) => {
    if (!canWrite()) return false;
    const safeEvent = String(eventName || "message").replace(/[\r\n]/g, "").trim() || "message";
    if (safeEvent === "heartbeat") {
      return writeComment(": keep-alive\n\n");
    }
    const payloadObj = data && typeof data === "object" ? { ...data } : { value: data };
    const rawPayloadCid = normalizeCid(payloadObj.cid);
    const nextCid = pinCid && currentCid ? currentCid : normalizeCid(payloadObj.cid || currentCid);
    if (!pinCid && nextCid) {
      currentCid = nextCid;
    }
    const notifyCid = rawPayloadCid || nextCid;
    if (notifyCid && notifyCid !== lastNotifiedCid && typeof onCidResolved === "function") {
      lastNotifiedCid = notifyCid;
      try {
        onCidResolved(notifyCid);
      } catch {}
    }
    const enriched = {
      ...payloadObj,
      userId: safeUserId,
      cid: nextCid,
      requestId: safeRequestId,
    };
    if (safeEvent === "done" || safeEvent === "error") {
      terminalEmitted = true;
    }
    return writeRaw(`event: ${safeEvent}\ndata: ${JSON.stringify(enriched)}\n\n`);
  };

  emit.emit = emit;
  emit.writeComment = writeComment;
  emit.heartbeat = writeComment;
  emit.write = writeRaw;

  const close = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    abortTracker.cleanup();
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {}
    }
  };

  const onSocketClose = () => {
    if (!closed) {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      closed = true;
      abortTracker.cleanup();
    }
  };

  res.once("close", onSocketClose);

  heartbeatTimer = setInterval(() => {
    if (!canWrite()) {
      close();
      return;
    }
    // Avoid double-writing immediately after an internal heartbeat or event frame
    if (Date.now() - lastWriteAt >= Math.max(15, safeInterval - 15)) {
      writeComment(": keep-alive\n\n");
    }
  }, safeInterval);
  heartbeatTimer.unref?.();

  const emitErrorOnce = (err) => {
    if (terminalEmitted || !canWrite()) return;
    const mapped = classifySlotError(err);
    emit("error", {
      code: mapped.code,
      status: mapped.status,
      message: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
      error: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
      ...(err?.reason ? { reason: String(err.reason) } : {}),
      ...(typeof err?.showRetry === "boolean" ? { showRetry: err.showRetry } : {}),
    });
  };

  return {
    emit,
    signal: abortTracker.signal,
    requestId: safeRequestId,
    getCid: () => currentCid,
    setCid: (nextCid) => {
      const clean = normalizeCid(nextCid);
      if (clean) currentCid = clean;
      return currentCid;
    },
    isTerminalEmitted: () => terminalEmitted,
    emitErrorOnce,
    close: () => {
      res.off("close", onSocketClose);
      close();
    },
  };
}

function buildRequestBaseUrl(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() || (req.secure ? "https" : "http");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  if (!host) return "";
  return `${proto}://${host}`;
}

function parseTurnIndexParam(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw createSlotError(400, "FORBIDDEN", "Parameter turnIndex must be a non-negative integer");
  }
  return n;
}

export function createWorkspaceRouter({
  db = null,
  slotPool,
  requireAuth,
  mediaStreamRelay = null,
  uploadStreamRelay = null,
  conversationsMod = null,
  chatActionsMod = null,
  workspaceFeaturesMod = null,
  migrationManager = null,
  sseHeartbeatIntervalMs = DEFAULT_SSE_HEARTBEAT_MS,
  assetStore = undefined,
  streamRequest = null,
} = {}) {
  const resolvedAssetStore = assetStore === false ? null : assetStore || getUserAssetStore();
  const assetStreamRequestFn = typeof streamRequest === "function" ? streamRequest : proxyStreamRequest;
  const hasInjectedStreamRequest = typeof streamRequest === "function";
  if (!slotPool || typeof slotPool.getSlotRuntime !== "function") {
    throw new TypeError("createWorkspaceRouter requires an injected slotPool instance");
  }
  if (typeof requireAuth !== "function") {
    throw new TypeError("createWorkspaceRouter requires a requireAuth middleware function");
  }

  const dbHandle = resolveDbHandle(db) || resolveDbHandle(slotPool.db);
  const useProdListSwr = !conversationsMod;
  // No in-memory list SWR cache: membership comes from DB + localTextCache,
  // both tombstone-filtered. (A former slotListSwrCache was dead code and a
  // ghost-resurrection risk; invalidation is now a no-op kept for callers.)
  const invalidateSlotListSwr = () => {};
  // Delete permanence: durable tombstone check (Google side ignored).
  const isDeletedOnSlot = (slotId, cid) =>
    Boolean(normalizeCid(cid) && slotPool.isConversationDeleted?.(slotId, cid));
  const isDeletedAnySlot = (cid) =>
    Boolean(normalizeCid(cid) && slotPool.isConversationDeleted?.("", cid));

  // Resumable in-memory SSE stream job ring buffer (zero disk writes, survives CDN/EdgeOne 30s disconnects)
  const streamJobs = new Map(); // requestId -> job
  const MAX_STREAM_JOBS = 128;
  const STREAM_JOB_TTL_MS = 15 * 60_000;
  const MAX_JOB_EVENTS = 2400;

  const updateJobSnapshot = (job, eventName, data = {}) => {
    if (!job || !data || typeof data !== "object") return;
    if (!job.snapshot) {
      job.snapshot = {
        markdown: "",
        thinking: null,
        media: null,
        canvases: null,
        citations: null,
        richCards: null,
        generatedFiles: null,
        actionConfirmation: null,
        interactiveCards: null,
        statusFrame: null,
      };
    }
    const snap = job.snapshot;
    if (eventName === "delta") {
      const piece = String(data.delta ?? data.text ?? "");
      if (data.reset) {
        snap.markdown = piece;
      } else if (Number.isInteger(data.replaceFrom) && data.replaceFrom >= 0) {
        snap.markdown = snap.markdown.slice(0, data.replaceFrom) + piece;
      } else {
        snap.markdown += piece;
      }
    } else if (eventName === "thinking") {
      snap.thinking = data;
    } else if (eventName === "media") {
      snap.media = data;
    } else if (eventName === "canvas" || eventName === "canvases") {
      snap.canvases = data;
    } else if (eventName === "citations") {
      snap.citations = data;
    } else if (eventName === "rich_cards") {
      snap.richCards = data;
    } else if (eventName === "generated_files") {
      snap.generatedFiles = data;
    } else if (eventName === "action_confirmation") {
      snap.actionConfirmation = data;
    } else if (eventName === "interactive_cards") {
      snap.interactiveCards = data;
    } else if (eventName === "status") {
      snap.statusFrame = data;
    } else if (eventName === "done" && data.turn && typeof data.turn === "object") {
      if (typeof data.turn.markdown === "string") snap.markdown = data.turn.markdown;
    }
  };

  const pruneStreamJobs = () => {
    const now = Date.now();
    for (const [k, j] of streamJobs.entries()) {
      if (j.done && j.doneAt > 0 && now - j.doneAt > STREAM_JOB_TTL_MS) {
        streamJobs.delete(k);
      }
    }
    while (streamJobs.size > MAX_STREAM_JOBS) {
      const oldest = streamJobs.keys().next().value;
      if (oldest === undefined) break;
      streamJobs.delete(oldest);
    }
  };

  // Delete permanence: abort + evict every stream/watch job for the deleted
  // cids so neither list merge nor completion handlers can resurrect them.
  const abortStreamJobsForDelete = (cids, { requestId = "" } = {}) => {
    const wanted = new Set((cids || []).map((c) => normalizeCid(c)).filter(Boolean));
    const wantedReq = String(requestId || "").trim();
    if (!wanted.size && !wantedReq) return 0;
    let aborted = 0;
    for (const [jobRequestId, job] of Array.from(streamJobs.entries())) {
      const jobIds = [job.cid, job.upstreamCid, job.localConvId]
        .map((c) => normalizeCid(c)).filter(Boolean);
      const matches = jobIds.some((c) => wanted.has(c)) ||
        (wantedReq && (jobRequestId === wantedReq || job.requestId === wantedReq));
      if (!matches) continue;
      job.deleted = true;
      job.stopping = true;
      job.done = true;
      job.doneAt = Date.now();
      try { job.controller?.abort?.("conversation_deleted"); } catch {}
      for (const sub of Array.from(job.subscribers || [])) {
        try { sub.close(); } catch {}
      }
      streamJobs.delete(jobRequestId);
      aborted += 1;
    }
    return aborted;
  };

  // Self-heal on confirmed upstream 404: tombstone + purge every hop so the
  // ghost can never list again, notify owner, abort in-flight jobs.
  // Only call for status===404 (never auth/login/transient errors, never temp).
  function selfHealUpstreamNotFound(ctx, cid, upstreamCid) {
    const cleanCid = normalizeCid(cid);
    const cleanUpstream = normalizeCid(upstreamCid || cid);
    if (!cleanCid && !cleanUpstream) return false;
    if (/^temp[_-]/i.test(cleanCid) || /^temp[_-]/i.test(cleanUpstream)) return false;
    try {
      const ownerInfo = slotPool.getConversationOwner?.(cleanUpstream, ctx.slotId);
      if (ownerInfo?.isTemp) return false;
    } catch {}
    const ownerUserId = ctx.effectiveOwnerUserId || ctx.ownerUserId || ctx.userId;
    const targetMap = new Map();
    const addTarget = (s, c, localConvId = "") => {
      const slot = String(s || "").trim(), cc = normalizeCid(c);
      if (slot && cc) targetMap.set(`${slot}\u0000${cc}`, { slotId: slot, cid: cc, localConvId: normalizeCid(localConvId) });
    };
    addTarget(ctx.slotId, cleanCid, ctx.logicalConv?.localConvId || "");
    addTarget(ctx.slotId, cleanUpstream, ctx.logicalConv?.localConvId || "");
    if (ctx.logicalConv) {
      addTarget(ctx.logicalConv.activeSlotId, ctx.logicalConv.upstreamConvId, ctx.logicalConv.localConvId);
      addTarget(ctx.logicalConv.activeSlotId, ctx.logicalConv.localConvId, ctx.logicalConv.localConvId);
    }
    try {
      for (const t of migrationManager?.getAllUpstreamTargetsForLogicalConv?.(
        cleanCid, { slotId: ctx.slotId, upstreamCid: cleanUpstream }) || []) {
        addTarget(t.slotId, t.cid, t.localConvId);
      }
    } catch {}
    for (const t of targetMap.values()) {
      try {
        slotPool.markConversationDeleted(t.slotId, t.cid, {
          ownerUserId, deletedByUserId: ctx.userId,
          reason: "upstream_not_found", upstreamStatus: "not_found",
          localConvId: t.localConvId || "",
        });
      } catch {}
    }
    abortStreamJobsForDelete([cleanCid, cleanUpstream, ...Array.from(targetMap.values()).map((t) => t.cid)]);
    try {
      for (const t of targetMap.values()) resolvedAssetStore?.purgeConversation?.({ cid: t.cid });
      resolvedAssetStore?.purgeConversation?.({ cid: cleanCid });
      resolvedAssetStore?.purgeConversation?.({ cid: cleanUpstream });
    } catch {}
    try {
      migrationManager?.deleteLogicalConversation(cleanCid, ownerUserId, {
        isAdmin: true, slotId: ctx.slotId, upstreamCid: cleanUpstream,
      });
    } catch {}
    try { emitUserWorkspaceEvent(ctx.userId, { reason: "conversation_deleted", cid: cleanCid }); } catch {}
    if (ownerUserId && ownerUserId !== ctx.userId) {
      try { emitUserWorkspaceEvent(ownerUserId, { reason: "conversation_deleted", cid: cleanCid }); } catch {}
    }
    return true;
  }

  const writeSseFrameToRes = (res, { seq = 0, event = "message", data = {} }) => {
    if (!res || res.writableEnded || res.destroyed) return false;
    try {
      const idLine = seq > 0 ? `id: ${seq}\n` : "";
      res.write(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      return false;
    }
  };

  const attachResToStreamJob = (job, req, res, { afterSeq = 0, heartbeatMs = sseHeartbeatIntervalMs } = {}) => {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "private, no-store, no-transform");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }
    // Kick CDN/reverse-proxy buffers (e.g. EdgeOne) so first SSE frame flushes with zero buffering delay
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.write(`: ${" ".repeat(2048)}\n\n`);
      } catch {}
    }

    let closed = false;
    let lastWriteAt = Date.now();
    const safeInterval = Math.max(20, Number(heartbeatMs) || DEFAULT_SSE_HEARTBEAT_MS);

    const subscriber = {
      res,
      send(frame) {
        if (closed) return false;
        const ok = writeSseFrameToRes(res, frame);
        if (ok) {
          lastWriteAt = Date.now();
          return true;
        }
        detach();
        return false;
      },
      sendComment(comment = ": keep-alive\n\n") {
        if (closed || res.writableEnded || res.destroyed) return false;
        try {
          res.write(comment);
          lastWriteAt = Date.now();
          return true;
        } catch {
          detach();
          return false;
        }
      },
      close() {
        detach();
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {}
        }
      },
    };

    const heartbeatTimer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        detach();
        return;
      }
      if (Date.now() - lastWriteAt >= Math.max(15, safeInterval - 15)) {
        subscriber.sendComment(": keep-alive\n\n");
      }
    }, safeInterval);
    heartbeatTimer.unref?.();

    const detach = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeatTimer);
      job.subscribers.delete(subscriber);
      res.off("close", detach);
      // NEVER abort job.controller when the browser tab closes or refreshes!
      // Submitted Chat / Task / Image jobs MUST continue to completion on the server;
      // only explicit POST /api/gemini/chat/stop aborts generation.
    };

    if (job.orphanTimer) {
      clearTimeout(job.orphanTimer);
      job.orphanTimer = null;
    }
    res.once("close", detach);

    const floor = Math.max(0, Math.floor(Number(afterSeq) || 0));
    // If ring buffer evicted earlier frames (e.g. long >600-event Task), emit a reset snapshot first so resuming clients never lose early text/steps!
    const firstBufferedSeq = job.events.length > 0 ? Number(job.events[0]?.seq || 0) : 0;
    if (firstBufferedSeq > 1 && floor < firstBufferedSeq - 1 && job.snapshot) {
      const baseMeta = {
        seq: Math.max(1, firstBufferedSeq - 1),
        userId: job.userId,
        cid: normalizeCid(job.cid),
        requestId: job.requestId,
      };
      const catchUpFrames = [];
      if (job.snapshot.statusFrame) {
        catchUpFrames.push({ seq: baseMeta.seq, event: "status", data: { ...job.snapshot.statusFrame, ...baseMeta } });
      }
      if (job.snapshot.thinking) {
        catchUpFrames.push({ seq: baseMeta.seq, event: "thinking", data: { ...job.snapshot.thinking, ...baseMeta } });
      }
      if (job.snapshot.markdown) {
        catchUpFrames.push({
          seq: baseMeta.seq,
          event: "delta",
          data: { ...baseMeta, delta: job.snapshot.markdown, reset: true, replaceFrom: 0 },
        });
      }
      if (job.snapshot.media) {
        catchUpFrames.push({ seq: baseMeta.seq, event: "media", data: { ...job.snapshot.media, ...baseMeta } });
      }
      if (job.snapshot.canvases) {
        catchUpFrames.push({ seq: baseMeta.seq, event: "canvas", data: { ...job.snapshot.canvases, ...baseMeta } });
      }
      if (job.snapshot.citations) {
        catchUpFrames.push({ seq: baseMeta.seq, event: "citations", data: { ...job.snapshot.citations, ...baseMeta } });
      }
      if (job.snapshot.richCards) {
        catchUpFrames.push({ seq: baseMeta.seq, event: "rich_cards", data: { ...job.snapshot.richCards, ...baseMeta } });
      }
      if (job.snapshot.generatedFiles) {
        catchUpFrames.push({ seq: baseMeta.seq, event: "generated_files", data: { ...job.snapshot.generatedFiles, ...baseMeta } });
      }
      if (job.snapshot.actionConfirmation) {
        catchUpFrames.push({ seq: baseMeta.seq, event: "action_confirmation", data: { ...job.snapshot.actionConfirmation, ...baseMeta } });
      }
      if (job.snapshot.interactiveCards) {
        catchUpFrames.push({ seq: baseMeta.seq, event: "interactive_cards", data: { ...job.snapshot.interactiveCards, ...baseMeta } });
      }
      for (const cf of catchUpFrames) {
        if (!subscriber.send(cf)) return subscriber;
      }
    }
    for (const ev of job.events) {
      if (ev.seq > floor) {
        if (!subscriber.send(ev)) return subscriber;
      }
    }

    if (job.done) {
      subscriber.close();
      return subscriber;
    }

    job.subscribers.add(subscriber);
    return subscriber;
  };

  const extractMediaUrlMapFromTurn = (turn, runtime, cid) => {
    const map = new Map();
    const existing = getConversationMediaUrls(runtime, cid);
    if (existing instanceof Map) {
      for (const [k, v] of existing.entries()) map.set(k, v);
    }
    const items = [
      ...(Array.isArray(turn?.media) ? turn.media : []),
      ...(Array.isArray(turn?.userAttachments) ? turn.userAttachments : []),
    ];
    for (const m of items) {
      const mid = String(m?.mediaId || m?.id || "").trim();
      if (!mid || map.has(mid)) continue;
      const rawUrl = String(m?.streamUrl || "").trim();
      const match = rawUrl.match(/\/api\/gemini\/media\/([^/?#]+)/);
      if (!match) continue;
      try {
        const token = decodeURIComponent(match[1]);
        const verified = verifyMediaToken(token, { store: slotPool.configStore });
        if (verified?.url) {
          map.set(mid, {
            url: verified.url,
            kind: verified.k || m?.kind || "image",
            filename: verified.fn || m?.name || m?.filename || "media",
            mimeType: verified.ct || m?.mimeType || "image/png",
          });
        }
      } catch {}
    }
    return map.size > 0 ? map : null;
  };

  const scheduleSmartTitleSync = (slotId, cid, provisionalTitle = "") => {
    const sid = String(slotId || "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid || !slotPool?.localTextCache?.enabled) return;
    if (isDeletedOnSlot(sid, normCid)) return;
    const delays = [4000, 12000, 25000];
    const runAt = (idx) => {
      if (idx >= delays.length) return;
      const delay = idx === 0 ? delays[0] : delays[idx] - delays[idx - 1];
      setTimeout(async () => {
        try {
          if (isDeletedOnSlot(sid, normCid)) return;
          if (typeof slotPool.syncSlotLocalTextCache === "function") {
            await slotPool.syncSlotLocalTextCache(sid, { maxConvs: 0, includeList: true });
            invalidateSlotListSwr(sid);
          }
          const list = slotPool.localTextCache?.getConversationList?.(sid);
          const item =
            list?.items?.find((i) => normalizeCid(i?.cid) === normCid) ||
            list?.pinnedItems?.find((i) => normalizeCid(i?.cid) === normCid);
          const curTitle = String(item?.title || "").trim();
          const hasRealTitle =
            curTitle &&
            !isGenericConversationTitle(curTitle) &&
            (!provisionalTitle || curTitle !== provisionalTitle);
          if (!hasRealTitle) {
            runAt(idx + 1);
          }
        } catch {}
      }, delay).unref?.();
    };
    runAt(0);
  };

  const convApi = {
    listConversations: conversationsMod?.listConversations || listConversations,
    getConversation: conversationsMod?.getConversation || getConversation,
    pinConversation: conversationsMod?.pinConversation || pinConversation,
    renameConversation: conversationsMod?.renameConversation || renameConversation,
    deleteConversation: conversationsMod?.deleteConversation || deleteConversation,
    disposeTempChat: conversationsMod?.disposeTempChat || disposeTempChat,
    refreshMediaTokens: conversationsMod?.refreshMediaTokens || refreshMediaTokens,
  };
  const chatApi = {
    streamChatMessage: chatActionsMod?.streamChatMessage || streamChatMessage,
    stopGeneration: chatActionsMod?.stopGeneration || stopGeneration,
    editUserTurn: chatActionsMod?.editUserTurn || editUserTurn,
    regenerateTurn: chatActionsMod?.regenerateTurn || regenerateTurn,
    switchDraft: chatActionsMod?.switchDraft || switchDraft,
    modifyResponse: chatActionsMod?.modifyResponse || modifyResponse,
    submitFeedback: chatActionsMod?.submitFeedback || submitFeedback,
    createShareLink: chatActionsMod?.createShareLink || createShareLink,
    openCanvas: chatActionsMod?.openCanvas || openCanvas,
    syncCanvasEdit: chatActionsMod?.syncCanvasEdit || syncCanvasEdit,
    exportCanvas: chatActionsMod?.exportCanvas || exportCanvas,
    approveDeepResearch: chatActionsMod?.approveDeepResearch || approveDeepResearch,
    confirmTurnAction: chatActionsMod?.confirmTurnAction || confirmTurnAction,
    triggerInteractiveCardAction: chatActionsMod?.triggerInteractiveCardAction || triggerInteractiveCardAction,
    downloadGeneratedFile: chatActionsMod?.downloadGeneratedFile || downloadGeneratedFile,
    schedulePrefetchGeneratedFiles:
      chatActionsMod?.schedulePrefetchGeneratedFiles || schedulePrefetchGeneratedFiles,
  };
  const bgConvRefreshBySlot = new Set();
  const mediaPrefetchInFlight = new Set();
  const assetRehydrateRefreshInFlight = new Map();
  const recentRefreshedMediaByConv = new Map();
  const RECENT_REFRESH_TTL_MS = 60_000;
  const MAX_RECENT_REFRESH_CONVS = 200;

  const pruneRecentRefreshedMedia = (now = Date.now()) => {
    for (const [key, entry] of recentRefreshedMediaByConv.entries()) {
      if (!entry || now - entry.at > RECENT_REFRESH_TTL_MS) {
        recentRefreshedMediaByConv.delete(key);
      }
    }
    while (recentRefreshedMediaByConv.size > MAX_RECENT_REFRESH_CONVS) {
      const oldestKey = recentRefreshedMediaByConv.keys().next().value;
      if (oldestKey === undefined) break;
      recentRefreshedMediaByConv.delete(oldestKey);
    }
  };

  const decodeMediaTokenFromStreamUrl = (streamUrl = "") => {
    const match = String(streamUrl || "").match(/\/api\/gemini\/media\/([^/?#]+)/);
    if (!match) return null;
    try {
      return verifyMediaToken(decodeURIComponent(match[1]), { store: slotPool.configStore });
    } catch {
      return null;
    }
  };

  const resolveSlotRuntimeById = (targetSlotId) => {
    const sid = String(targetSlotId || "").trim();
    if (!sid) return null;
    try {
      if (typeof slotPool.getSlotById === "function") {
        const found = slotPool.getSlotById(sid);
        if (found) return found;
      }
      return slotPool.getSlotRuntime(sid, { createIfMissing: true });
    } catch {
      return null;
    }
  };

  /**
   * Fetch upstream asset bytes directly via cookie-authenticated HTTPS stream
   * (zero Playwright queue lock, 1 force-refresh cookie retry on 403/404, and
   * FIFE fallback URL retry on 400/403/404 when =s0 upgrade is rejected).
   */
  const fetchUpstreamAssetBytes = async (
    targetRuntime,
    upstreamUrl,
    { fallbackUrl = "", signal = null, maxBytes = resolvedAssetStore?.maxFileBytes || 50 * 1024 * 1024, kind = "image", expectedMime = "" } = {}
  ) => {
    const primaryUrl = String(upstreamUrl || "").trim();
    if (!isAllowedGoogleUrl(primaryUrl)) {
      throw createSlotError(403, "FORBIDDEN", "Blocked by security policy: the upstream media URL is not on the trusted Google HTTPS allowlist");
    }
    const rawProxy =
      (typeof targetRuntime?.getProxyUrl === "function" ? targetRuntime.getProxyUrl() : "") ||
      slotPool?.configStore?.getConfig?.("default_proxy", DEFAULT_LOCAL_PROXY_URL) ||
      DEFAULT_LOCAL_PROXY_URL;
    const effectiveProxy = normalizeProxyUrl(rawProxy || DEFAULT_LOCAL_PROXY_URL);

    const requestOnce = async (targetUrl, cookieHeader) =>
      assetStreamRequestFn(
        targetUrl,
        {
          method: "GET",
          headers: {
            referer: "https://gemini.google.com/",
            ...(cookieHeader ? { cookie: cookieHeader } : {}),
          },
          timeoutMs: 30_000,
          maxRedirects: 5,
          isAllowedRedirectHost: (_nextHost, nextUrl) => isAllowedGoogleUrl(nextUrl.toString()),
          isSameSiteHost: (curHost, nextHost) => isSameGoogleSite(curHost, nextHost),
          signal,
        },
        effectiveProxy
      );

    const tryUrl = async (targetUrl) => {
      let cookieHeader =
        typeof targetRuntime?.getGoogleCookieHeader === "function"
          ? String((await targetRuntime.getGoogleCookieHeader(targetUrl).catch(() => "")) || "")
          : "";
      let upstream = await requestOnce(targetUrl, cookieHeader);
      if (
        (Number(upstream?.status) === 403 || Number(upstream?.status) === 404) &&
        typeof targetRuntime?.getGoogleCookieHeader === "function" &&
        !signal?.aborted
      ) {
        try { upstream.abort?.(); } catch {}
        const freshCookies = String(
          (await targetRuntime.getGoogleCookieHeader(targetUrl, { forceRefresh: true }).catch(() => "")) || ""
        );
        if (freshCookies) {
          cookieHeader = freshCookies;
          upstream = await requestOnce(targetUrl, cookieHeader);
        }
      }
      return upstream;
    };

    let upstream = await tryUrl(primaryUrl);
    const fbUrl = String(fallbackUrl || "").trim();
    const primaryStatus = Number(upstream?.status || 0);
    if (
      (primaryStatus === 400 || primaryStatus === 403 || primaryStatus === 404) &&
      fbUrl &&
      fbUrl !== primaryUrl &&
      isAllowedGoogleUrl(fbUrl) &&
      !signal?.aborted
    ) {
      try { upstream.abort?.(); } catch {}
      upstream = await tryUrl(fbUrl);
    }

    try {
      const status = Number(upstream?.status || 0);
      const getHdr = (name) => {
        const val = upstream?.headers?.[name];
        return Array.isArray(val) ? val[0] : val;
      };
      const upCt = String(getHdr("content-type") || "").toLowerCase();
      const upDisp = String(getHdr("content-disposition") || "").toLowerCase();
      const isHtmlAllowed =
        kind === "file" &&
        (String(expectedMime || "").toLowerCase().includes("text/html") || upDisp.includes("attachment"));
      if (status === 401 || (status === 200 && upCt.includes("text/html") && !isHtmlAllowed)) {
        try { targetRuntime?.markAuthExpired?.("The linked Gemini account's sign-in has expired. Ask an administrator to verify it again."); } catch {}
        throw createSlotError(401, "SLOT_AUTH_EXPIRED", "The linked Gemini account's sign-in has expired. Ask an administrator to verify it again.");
      }
      if (status === 429 || status === 503) {
        throw createSlotError(503, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.");
      }
      if (status === 403 || status === 404 || status === 410) {
        throw createSlotError(410, "MEDIA_TOKEN_EXPIRED", "Media token expired. Fetching it again…");
      }
      if (status < 200 || status >= 300) {
        throw createSlotError(502, "PROXY_10808_ERROR", `Upstream media returned an unexpected status (HTTP ${status})`);
      }
      const chunks = [];
      let total = 0;
      for await (const chunk of upstream.stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          try { upstream.abort?.(); } catch {}
          throw createSlotError(413, "UNSUPPORTED_FILE", "Media file exceeds server asset cache size limit");
        }
        chunks.push(buf);
      }
      if (total === 0) {
        throw createSlotError(502, "PROXY_10808_ERROR", "Upstream media returned an empty response");
      }
      return {
        buffer: Buffer.concat(chunks, total),
        mimeType: sanitizeMimeType(upCt || expectedMime, "application/octet-stream"),
        status,
      };
    } finally {
      try { upstream?.abort?.(); } catch {}
    }
  };

  // Auto-fetch generated/canvas files into the 30-day cache on conversation
  // open/re-entry (cache hits skip the browser; expiry is never reset).
  const scheduleFilePrefetch = (runtime, ownerUserId, cid, turns) => {
    try {
      if (!runtime || !cid || !Array.isArray(turns)) return;
      if (!turns.some((t) => Array.isArray(t?.generatedFiles) && t.generatedFiles.length > 0)) return;
      chatApi.schedulePrefetchGeneratedFiles?.(runtime, {
        userId: ownerUserId,
        ownerUserId,
        cid,
        turns,
      });
    } catch {}
  };

  // Auto-fetch unviewed turn.media (images/videos/audio) and user-uploaded media
  // into UserAssetStore (cookie-authenticated HTTPS only, zero Playwright queue
  // lock) so closing a tab before <img>/<video> loads still caches bytes for 30d.
  const scheduleMediaPrefetch = (runtime, ownerUserId, cid, turns) => {
    try {
      const cleanCid = normalizeCid(cid);
      const owner = String(ownerUserId || "").trim();
      if (!resolvedAssetStore || !runtime || !cleanCid || !owner || !Array.isArray(turns) || turns.length === 0) return;
      // Avoid accidental outbound HTTP calls during unit tests that mock conv/chat modules without injecting streamRequest.
      if (!hasInjectedStreamRequest && (conversationsMod || chatActionsMod || typeof runtime?.getGoogleCookieHeader !== "function")) {
        return;
      }
      const slotId = String(runtime.slotId || "").trim();
      const mediaUrls = getConversationMediaUrls(runtime, cleanCid);
      const tasks = [];
      for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
        const turn = turns[tIdx];
        if (!turn || typeof turn !== "object") continue;
        const turnIndex = Number.isInteger(turn.turnIndex) && turn.turnIndex >= 0 ? turn.turnIndex : tIdx;
        const collectList = (items, slotKind, source) => {
          if (!Array.isArray(items)) return;
          const kindCounts = new Map();
          for (let i = 0; i < items.length; i += 1) {
            const item = items[i];
            if (!item || typeof item !== "object") continue;
            const kind = String(item.kind || "file").toLowerCase();
            const ord = kindCounts.get(kind) || 0;
            kindCounts.set(kind, ord + 1);
            if (slotKind === "userAttachment" && !["image", "video", "audio"].includes(kind)) continue;
            const mediaId = String(item.mediaId || item.id || "").trim();
            if (!mediaId) continue;
            if (item.assetId && resolvedAssetStore.getMeta(item.assetId)) continue;
            if (resolvedAssetStore.findByMedia({ cid: cleanCid, mediaId, slotId, slotKind })) continue;
            const reg = mediaUrls instanceof Map ? mediaUrls.get(mediaId) : null;
            const decoded = !reg?.url && item.streamUrl ? decodeMediaTokenFromStreamUrl(item.streamUrl) : null;
            const upstreamUrl = String(reg?.url || decoded?.url || "").trim();
            const fallbackUrl = String(reg?.fallbackUrl || decoded?.fb || "").trim();
            if (!isAllowedGoogleUrl(upstreamUrl)) continue;
            const flightKey = `${owner}|${slotId}|${cleanCid}|${mediaId}`;
            if (mediaPrefetchInFlight.has(flightKey)) continue;
            mediaPrefetchInFlight.add(flightKey);
            tasks.push({
              flightKey,
              mediaId,
              assetId: String(item.assetId || ""),
              turnIndex,
              itemIndex: Number.isInteger(item.itemIndex) && item.itemIndex >= 0 ? item.itemIndex : i,
              kindOrdinal: Number.isInteger(item.kindOrdinal) && item.kindOrdinal >= 0 ? item.kindOrdinal : ord,
              slotKind,
              source,
              kind,
              filename: String(item.filename || item.name || reg?.filename || "media.bin"),
              mimeType: String(item.mimeType || reg?.mimeType || ""),
              upstreamUrl,
              fallbackUrl,
            });
          }
        };
        collectList(turn.media, "media", "generated-media");
        collectList(turn.userAttachments, "userAttachment", "upload");
      }
      if (tasks.length === 0) return;
      void (async () => {
        for (const task of tasks) {
          try {
            if (isDeletedOnSlot(slotId, cleanCid) || isDeletedAnySlot(cleanCid)) continue;
            if (task.assetId && resolvedAssetStore.getMeta(task.assetId)) continue;
            if (resolvedAssetStore.findByMedia({ cid: cleanCid, mediaId: task.mediaId, slotId, slotKind: task.slotKind })) continue;
            const existingStub =
              (task.assetId && resolvedAssetStore.getStubMeta?.(task.assetId)) ||
              resolvedAssetStore.findStubByMedia?.({ cid: cleanCid, mediaId: task.mediaId, slotId, slotKind: task.slotKind });
            const fetched = await fetchUpstreamAssetBytes(runtime, task.upstreamUrl, {
              fallbackUrl: task.fallbackUrl,
              kind: task.kind,
              expectedMime: task.mimeType,
            });
            if (isDeletedOnSlot(slotId, cleanCid) || isDeletedAnySlot(cleanCid)) continue;
            resolvedAssetStore.put({
              ...(existingStub?.assetId ? { assetId: existingStub.assetId } : task.assetId ? { assetId: task.assetId } : {}),
              ownerUserId: owner,
              slotId,
              cid: cleanCid,
              turnIndex: task.turnIndex,
              itemIndex: task.itemIndex,
              kindOrdinal: task.kindOrdinal,
              slotKind: task.slotKind,
              mediaId: task.mediaId,
              filename: task.filename,
              mimeType: fetched.mimeType || task.mimeType,
              kind: task.kind,
              source: task.source,
              buffer: fetched.buffer,
            });
          } catch {
            // Best-effort background warm-up; live client requests still re-fetch on demand.
          } finally {
            mediaPrefetchInFlight.delete(task.flightKey);
          }
        }
      })().catch(() => {});
    } catch {}
  };
  const featureApi = {
    getImagesStudio: workspaceFeaturesMod?.getImagesStudio || getImagesStudio,
    generateStudioImage: workspaceFeaturesMod?.generateStudioImage || generateStudioImage,
    getDailyBrief: workspaceFeaturesMod?.getDailyBrief || getDailyBrief,
    refreshDailyBrief: workspaceFeaturesMod?.refreshDailyBrief || refreshDailyBrief,
    listGems: workspaceFeaturesMod?.listGems || listGems,
    createGem: workspaceFeaturesMod?.createGem || createGem,
    updateGem: workspaceFeaturesMod?.updateGem || updateGem,
    deleteGem: workspaceFeaturesMod?.deleteGem || deleteGem,
    listSavedInfo: workspaceFeaturesMod?.listSavedInfo || listSavedInfo,
    createSavedInfo: workspaceFeaturesMod?.createSavedInfo || createSavedInfo,
    updateSavedInfo: workspaceFeaturesMod?.updateSavedInfo || updateSavedInfo,
    deleteSavedInfo: workspaceFeaturesMod?.deleteSavedInfo || deleteSavedInfo,
    listExtensions: workspaceFeaturesMod?.listExtensions || listExtensions,
    toggleExtension: workspaceFeaturesMod?.toggleExtension || toggleExtension,
  };
  const getSlotContextFn = (sid) =>
    typeof slotPool.getSlotContext === "function"
      ? slotPool.getSlotContext(sid)
      : slotPool.getSlotRuntime(sid, { allowDuringLogin: true });

  // Auto-instantiate lock-free M01 media & upload relays when not explicitly supplied (unless disabled with false)
  const resolvedMediaRelay =
    mediaStreamRelay === false
      ? null
      : mediaStreamRelay ||
        createMediaStreamRelay({
          getSlotContext: getSlotContextFn,
          store: slotPool.configStore,
          assetStore: resolvedAssetStore || false,
          // Shared-read media tokens (sh claim) are honored cross-slot only
          // while the internal share row is still active/unrevoked.
          // Account history: owner may stream media from any enabled
          // slot they are allowed on, not only the active slot. Token
          // already binds user+slot+cid; this only widens active-slot.
          isSlotAllowedForUser: (uid, slotId) => {
            if (!dbHandle) return false;
            try {
              if (!isUserSlotAllowed(dbHandle, uid, slotId)) return false;
              const row = dbHandle.prepare("SELECT enabled FROM gemini_slots WHERE id = ?").get(slotId);
              return !row || Boolean(row.enabled);
            } catch { return false; }
          },
          isInternallyShared: (cid, slotId) => {
            if (!dbHandle) return false;
            try {
              const row = dbHandle
                .prepare(
                  "SELECT share_token, revoked_at FROM shared_internal_conversations WHERE slot_id = ? AND cid IN (?, ?) LIMIT 1"
                )
                .get(slotId, normalizeCid(cid), `c_${normalizeCid(cid)}`);
              return Boolean(row && row.share_token && !row.revoked_at);
            } catch {
              return false;
            }
          },
        });

  const resolvedUploadRelay =
    uploadStreamRelay === false
      ? null
      : uploadStreamRelay ||
        createUploadStreamRelay({
          getSlotContext: getSlotContextFn,
          store: slotPool.configStore,
        });

  /**
   * Staged-attachment planning (non-destructive).
   * Classifies each upload entry and peeks the staged cache WITHOUT consuming:
   * - stagedOnly entries (uploadPath "staged://…", or no real uploadPath) can
   *   only be sent from the staged buffer; a missing one is a per-item error
   *   and nothing is consumed, so the surviving attachments stay resendable.
   * - entries with a real Google uploadPath can go over RPC when not all
   *   attachments are staged; that path cannot carry tools/temporary/non-default
   *   thinking, which the caller must reject explicitly (no silent degradation).
   * Returns { entries, missingStagedOnly, allStaged, willUseRpc, stagedIds }.
   */
  const planStagedAttachments = (userId, uploads) => {
    const list = Array.isArray(uploads) ? uploads.filter((u) => u && typeof u === "object") : [];
    const entries = list.map((u) => {
      const uploadId = String(u.uploadId || "").trim();
      const uploadPath = String(u.uploadPath || u.remoteFileId || "").trim();
      return {
        raw: u,
        uploadId,
        uploadPath,
        name: String(u.name || u.filename || "attachment").trim() || "attachment",
        stagedOnly: !uploadPath || uploadPath.startsWith("staged://"),
        stagedPresent: false,
      };
    });
    const canPeek = typeof resolvedUploadRelay?.peekStagedFile === "function";
    for (const entry of entries) {
      entry.stagedPresent = Boolean(
        entry.uploadId && canPeek && resolvedUploadRelay.peekStagedFile(userId, entry.uploadId)
      );
    }
    const missingStagedOnly =
      canPeek || !resolvedUploadRelay ? entries.filter((e) => e.stagedOnly && !e.stagedPresent) : [];
    const allStaged = entries.length > 0 && entries.every((e) => e.stagedPresent);
    return {
      entries,
      missingStagedOnly,
      allStaged,
      // Mirrors the slot layer: page-native attach iff every upload is staged.
      willUseRpc: entries.length > 0 && !allStaged && missingStagedOnly.length === 0,
      stagedIds: Array.from(
        new Set(
          entries
            .filter((e) => e.uploadId && (e.stagedPresent || !canPeek))
            .map((e) => e.uploadId)
        )
      ),
      canPeek,
    };
  };

  const stagedMissingError = (missing) => {
    const names = missing.slice(0, 3).map((e) => String(e.name || "attachment").slice(0, 40));
    const suffix = missing.length > 3 ? ` and ${missing.length - 3} more` : "";
    return createSlotError(
      410,
      "UNSUPPORTED_FILE",
      `Expired attachment${missing.length === 1 ? "" : "s"}: ${names.join(", ")}${suffix}. Re-attach and resend; other attachments are still ready.`
    );
  };

  // Atomically consume the planned staged set (all-or-nothing). Falls back to
  // per-file consume for injected relays without the atomic API.
  const consumePlannedStaged = (userId, plan) => {
    if (!plan || plan.stagedIds.length === 0) return { ok: true, files: [], missing: [] };
    if (typeof resolvedUploadRelay?.consumeStagedFiles === "function") {
      return resolvedUploadRelay.consumeStagedFiles(userId, plan.stagedIds);
    }
    if (typeof resolvedUploadRelay?.consumeStagedFile !== "function") {
      return { ok: true, files: [], missing: [] };
    }
    const files = [];
    for (const id of plan.stagedIds) {
      const staged = resolvedUploadRelay.consumeStagedFile(userId, id);
      if (staged) files.push(staged);
    }
    return { ok: true, files, missing: [] };
  };

  // Put consumed staged files back after a failed send so the identical
  // request can be resent without re-uploading.
  const restoreStagedFiles = (userId, files) => {
    if (typeof resolvedUploadRelay?.restoreStagedFile !== "function") return;
    for (const file of Array.isArray(files) ? files : []) {
      try {
        resolvedUploadRelay.restoreStagedFile(userId, file);
      } catch {}
    }
  };

  /**
   * Authoritative user-to-slot binding & cross-slot / cross-user isolation check.
   */
  const createSlotSelectionError = (revoked = false) => {
    const err = createSlotError(
      409,
      "SLOT_SELECTION_REQUIRED",
      revoked
        ? "Your administrator changed your workspace access. Choose a workspace to continue."
        : "Please choose a workspace to continue."
    );
    err.reason = revoked ? "revoked" : "required";
    return err;
  };

  // Account history: a user's own chats from every ENABLED slot they are
  // allowed on are visible/openable regardless of the session's active
  // slot; opening/continuing routes to the conversation's origin slot.
  const enabledAllowedLocalSlotIds = (userId, fallbackSlotId = "") => {
    const fallback = String(fallbackSlotId || "").trim();
    if (!dbHandle) return fallback ? [fallback] : [];
    try {
      const allowed = [...getAllowedLocalSlotIds(dbHandle, userId)];
      if (!allowed.length) return fallback ? [fallback] : [];
      const rows = dbHandle.prepare(
        `SELECT id FROM gemini_slots WHERE enabled = 1 AND id IN (${allowed.map(() => "?").join(",")})`
      ).all(...allowed);
      const enabled = new Set(rows.map((r) => String(r.id)));
      // Slots with no gemini_slots row (unit fakes / legacy) stay usable;
      // only an explicit disabled row removes a slot from history.
      const known = new Set(dbHandle.prepare(
        `SELECT id FROM gemini_slots WHERE id IN (${allowed.map(() => "?").join(",")})`
      ).all(...allowed).map((r) => String(r.id)));
      const out = allowed.filter((id) => enabled.has(id) || !known.has(id));
      if (fallback && !out.includes(fallback) && isUserSlotAllowed(dbHandle, userId, fallback)) out.unshift(fallback);
      return out.length ? out : (fallback ? [fallback] : []);
    } catch {
      return fallback ? [fallback] : [];
    }
  };
  const isSlotEnabledForHistory = (slotId) => {
    if (!dbHandle || !slotId) return true;
    try {
      const row = dbHandle.prepare("SELECT enabled FROM gemini_slots WHERE id = ?").get(slotId);
      return !row || Boolean(row.enabled);
    } catch { return true; }
  };

  const isLogicalVisibleOnSlot = (lc, ownerUid, currentSlotId, { fromCluster = false } = {}) => {
    if (!lc) return false;
    const lcSlot = String(lc.activeSlotId || "").trim();
    const curSlot = String(currentSlotId || "").trim();
    if (!lcSlot || lcSlot === curSlot) return true;
    if (fromCluster || !dbHandle) return true;
    // Origin slot still allowed (and enabled): account history shows it
    // from any active slot. Origin revoked: orphan, default slot only
    // (lazy-migration path), never on other slots.
    if (enabledAllowedLocalSlotIds(ownerUid, curSlot).includes(lcSlot)) return true;
    const defaultLocal = getDefaultLocalSlotId(dbHandle, ownerUid);
    return Boolean(defaultLocal && curSlot === defaultLocal);
  };

  function buildOriginSlotQuota(slotId) {
    const sid = String(slotId || "").trim();
    if (!sid) return null;
    try {
      const rt =
        typeof slotPool?.runtimes?.get === "function"
          ? slotPool.runtimes.get(sid)
          : null;
      let q = rt?._quota || null;
      let fetchedAtMs = Number(rt?._quotaAt || 0);
      if (!q && dbHandle) {
        const row = dbHandle
          .prepare("SELECT quota_json, quota_fetched_at FROM gemini_slots WHERE id = ?")
          .get(sid);
        if (row?.quota_json) {
          q = JSON.parse(String(row.quota_json));
          fetchedAtMs = Number(row.quota_fetched_at || 0);
        }
      }
      if (!q || typeof q !== "object") return null;
      const fetchedAt = q.fetchedAt || (fetchedAtMs ? new Date(fetchedAtMs).toISOString() : null);
      return {
        supported: q.supported !== false,
        fiveHour: q.fiveHour || null,
        weekly: q.weekly || null,
        blockedUntil: q.blockedUntil || null,
        fetchedAt,
        stale: !fetchedAtMs || Date.now() - fetchedAtMs >= 5 * 60_000,
      };
    } catch {
      return null;
    }
  }

  function resolveIsolatedSlotContext(
    req,
    { cid = "", allowDuringLogin = false, allowUnownedTemp = false, allowInternalSharedRead = false, allowTombstoned = false, skipOriginRouting = false } = {}
  ) {
    const userId = String(req.user?.id ?? "").trim();
    if (!userId) {
      const siteErr = createSlotError(401, "SLOT_AUTH_EXPIRED", "Your session has expired. Please sign in again.");
      siteErr.authScope = "site";
      throw siteErr;
    }

    const fromCluster = Boolean(req.user?.fromCluster);
    if (!fromCluster && req.user?.slotSelectionRequired) {
      throw createSlotSelectionError(Boolean(req.user?.slotRevoked));
    }

    let boundSlotId = String(req.user?.slotId ?? "").trim();
    if (dbHandle && !fromCluster) {
      try {
        const userRow = dbHandle.prepare("SELECT id, role, enabled, slot_id FROM users WHERE id = ?").get(userId);
        if (userRow) {
          if (!userRow.enabled) {
            throw createSlotError(403, "FORBIDDEN", "This account has been disabled by an administrator");
          }
          if (hasUserSlotsTable(dbHandle)) {
            if (boundSlotId) {
              if (!isUserSlotAllowed(dbHandle, userId, boundSlotId)) {
                throw createSlotError(403, "FORBIDDEN", "This account's slot binding does not match; cross-slot access denied");
              }
            } else {
              const allowed = listUserAllowedSlots(dbHandle, userId).filter((a) => !a.isRemote && a.localSlotId);
              if (allowed.length === 1) {
                boundSlotId = allowed[0].localSlotId;
                req.user.slotId = boundSlotId;
              }
            }
          } else {
            const dbSlotId = String(userRow.slot_id ?? "").trim();
            if (boundSlotId && dbSlotId && boundSlotId !== dbSlotId) {
              throw createSlotError(403, "FORBIDDEN", "This account's slot binding does not match; cross-slot access denied");
            }
            boundSlotId = dbSlotId || boundSlotId;
            req.user.slotId = boundSlotId;
          }
        }
      } catch (err) {
        if (err?.code === "FORBIDDEN" || err?.code === "SLOT_SELECTION_REQUIRED") throw err;
      }
    }

    // Explicitly block any cross-slot override attempt in query, header, or body
    const requestedSlotId = String(
      req.headers?.["x-slot-id"] || req.query?.slotId || req.body?.slotId || ""
    ).trim();
    if (requestedSlotId && requestedSlotId !== boundSlotId) {
      throw createSlotError(403, "FORBIDDEN", "This account does not have permission to access resources in other slots");
    }

    const cleanCid = normalizeCid(cid);
    let effectiveSlotId = boundSlotId;
    let isSharedRead = false;
    let sharedOwnerUserId = "";
    const isAdmin = isAdminUser(req.user);
    const shareToken = String(req.query?.shareToken || req.headers?.["x-share-token"] || req.body?.shareToken || "").trim();

    if (cleanCid && allowInternalSharedRead && !isAdmin) {
      const ownOwner =
        typeof slotPool.getConversationOwner === "function"
          ? slotPool.getConversationOwner(cleanCid, boundSlotId) ||
            slotPool.getConversationOwner(cleanCid)
          : null;
      const isSelfOwned = Boolean(ownOwner && ownOwner.userId === userId);
      if (!isSelfOwned && typeof slotPool.getInternalShare === "function") {
        const shareRec = slotPool.getInternalShare(cleanCid);
        // Raw cid alone NEVER grants cross-user access: valid unrevoked token required.
        if (shareRec && shareRec.slotId && typeof slotPool.isInternallyShared === "function" &&
            slotPool.isInternallyShared(cleanCid, shareRec.slotId, shareToken)) {
          effectiveSlotId = shareRec.slotId;
          isSharedRead = true;
          sharedOwnerUserId = String(shareRec.ownerUserId || "").trim();
        }
      }
    }

    // Account-history origin routing: an owned conversation living on
    // another slot the user is allowed on (enabled) is served from its
    // origin slot — view, attachments/media/files, rename/pin/delete/
    // share, and continuation all stay on the origin Google account.
    // Client-supplied slot overrides remain blocked above; origin is
    // derived server-side from ownership/logical records only. Revoked
    // or disabled origins keep the orphan/lazy-migration behavior.
    let originSlotId = "";
    if (cleanCid && !isSharedRead && !fromCluster && boundSlotId) {
      try {
        const logical = migrationManager ? migrationManager.getLogicalConversation(cleanCid) : null;
        let candidate = "";
        let candidateOwner = "";
        if (logical?.activeSlotId) {
          candidate = String(logical.activeSlotId).trim();
          candidateOwner = String(logical.ownerUserId || "").trim();
        }
        if ((!candidate || candidate === boundSlotId) && typeof slotPool.getConversationOwner === "function") {
          const ownerAny = slotPool.getConversationOwner(cleanCid);
          if (ownerAny?.slotId && ownerAny.slotId !== boundSlotId) {
            candidate = String(ownerAny.slotId).trim();
            candidateOwner = String(ownerAny.userId || "").trim();
          }
        }
        if ((!candidate || candidate === boundSlotId) && dbHandle) {
          const row = dbHandle.prepare(
            `SELECT slot_id, user_id FROM user_conversations
              WHERE deleted_at IS NULL AND (local_conv_id IN (?, ?) OR cid IN (?, ?))
              ORDER BY (user_id = ?) DESC, updated_at DESC LIMIT 1`
          ).get(cleanCid, `c_${cleanCid}`, cleanCid, `c_${cleanCid}`, userId);
          if (row?.slot_id && String(row.slot_id) !== boundSlotId) {
            candidate = String(row.slot_id).trim();
            candidateOwner = String(row.user_id || "").trim();
          }
        }
        if (
          candidate && candidate !== boundSlotId &&
          (candidateOwner === userId || isAdmin) &&
          isSlotEnabledForHistory(candidate) &&
          (isAdmin || enabledAllowedLocalSlotIds(userId, boundSlotId).includes(candidate))
        ) {
          originSlotId = candidate;
          if (!skipOriginRouting) {
            effectiveSlotId = candidate;
          }
        }
      } catch {}
    }

    if (!effectiveSlotId) {
      throw createSlotError(403, "FORBIDDEN", "This account is not bound to an available slot. Please ask an administrator to configure one.");
    }

    if ((fromCluster || isSharedRead) && dbHandle) {
      const slotRow = dbHandle.prepare("SELECT id, enabled FROM gemini_slots WHERE id = ?").get(effectiveSlotId);
      if (!slotRow) {
        throw createSlotError(404, "NOT_FOUND", "The specified Gemini slot does not exist");
      }
      if (!slotRow.enabled) {
        throw createSlotError(403, "FORBIDDEN", "The specified Gemini slot has been disabled");
      }
    }

    let logicalConv = cleanCid && migrationManager ? migrationManager.getLogicalConversation(cleanCid) : null;
    // Raw logical lookup: getLogicalConversation hides tombstoned rows, so a
    // chat tombstoned on an older/different slot would otherwise slip past.
    let rawLogical = null;
    if (cleanCid && !logicalConv && dbHandle) {
      try {
        rawLogical = dbHandle.prepare(
          `SELECT * FROM logical_conversations
            WHERE local_conv_id IN (?, ?) OR upstream_conv_id IN (?, ?) LIMIT 1`
        ).get(cleanCid, `c_${cleanCid}`, cleanCid, `c_${cleanCid}`) || null;
      } catch {}
      if (rawLogical && !migrationManager?.isLogicalTombstoned?.({
        localConvId: rawLogical.local_conv_id,
        activeSlotId: rawLogical.active_slot_id,
        upstreamConvId: rawLogical.upstream_conv_id,
      }) && !isDeletedAnySlot(cleanCid)) {
        // Legacy c_-prefixed row not yet normalized: synthesize the logical view.
        logicalConv = {
          localConvId: normalizeCid(rawLogical.local_conv_id),
          ownerUserId: rawLogical.owner_user_id || "",
          title: rawLogical.title || "New chat",
          activeSlotId: rawLogical.active_slot_id || "",
          upstreamConvId: normalizeCid(rawLogical.upstream_conv_id),
          migrationGen: Number(rawLogical.migration_gen || 0),
          pinned: Boolean(rawLogical.pinned),
          mode: rawLogical.mode || "chat",
          model: rawLogical.model || "",
        };
        rawLogical = null;
      }
    }
    // When explicitly migrating to the user's active slot (skipOriginRouting),
    // ensure a logical_conversations row anchored on originSlotId exists BEFORE
    // computing isLogicalOwner/assertConversationAccess, so pre-logical legacy
    // chats owned on originSlotId can migrate cleanly to boundSlotId.
    if (skipOriginRouting && cleanCid && originSlotId && originSlotId !== boundSlotId && !logicalConv && migrationManager && !isSharedRead) {
      const originOwnerCheck =
        typeof slotPool.getConversationOwner === "function"
          ? slotPool.getConversationOwner(cleanCid, originSlotId)
          : null;
      const canAnchor = Boolean(
        isAdmin ||
          originOwnerCheck?.userId === userId ||
          (dbHandle &&
            dbHandle
              .prepare(
                "SELECT 1 FROM user_conversations WHERE slot_id = ? AND user_id = ? AND deleted_at IS NULL AND (cid IN (?, ?) OR local_conv_id IN (?, ?)) LIMIT 1"
              )
              .get(originSlotId, userId, cleanCid, `c_${cleanCid}`, cleanCid, `c_${cleanCid}`))
      );
      if (canAnchor && !isDeletedAnySlot(cleanCid)) {
        try {
          let seedTitle = "New chat";
          let seedMode = "chat";
          if (dbHandle) {
            const uRow = dbHandle
              .prepare(
                "SELECT title, mode FROM user_conversations WHERE slot_id = ? AND (cid IN (?, ?) OR local_conv_id IN (?, ?)) AND deleted_at IS NULL LIMIT 1"
              )
              .get(originSlotId, cleanCid, `c_${cleanCid}`, cleanCid, `c_${cleanCid}`);
            if (uRow?.title) seedTitle = String(uRow.title);
            if (uRow?.mode) seedMode = String(uRow.mode);
          }
          logicalConv = migrationManager.ensureLogicalConversation({
            localConvId: cleanCid,
            ownerUserId: originOwnerCheck?.userId || userId,
            title: seedTitle,
            activeSlotId: originSlotId,
            upstreamConvId: cleanCid,
            mode: seedMode,
          });
        } catch {}
      }
    }

    const logicalOwnerUserId = logicalConv?.ownerUserId || rawLogical?.owner_user_id || "";
    const isLogicalOwner = Boolean(logicalConv && logicalConv.ownerUserId === userId);
    const ownerInfo = cleanCid && typeof slotPool.getConversationOwner === "function"
      ? slotPool.getConversationOwner(cleanCid, effectiveSlotId) : null;
    const isOwner = Boolean(ownerInfo?.userId === userId || isLogicalOwner);
    const isAdminRead = Boolean(isAdmin && cleanCid && !isOwner);
    // Writes triggered by a read must keep the ORIGINAL owner, never the reader.
    const effectiveOwnerUserId = isSharedRead
      ? sharedOwnerUserId || ownerInfo?.userId || ""
      : isAdminRead
        ? ownerInfo?.userId || logicalConv?.ownerUserId || ""
        : userId;

    // Delete permanence: tombstoned chats are 404 for everyone (owner,
    // admin, shared-link holder), on ANY slot/hop/alias. Only the delete
    // route itself may resolve a tombstoned cid, and only for its
    // owner/deleter/admin (idempotent). Checked before ownership 403s so
    // deleted chats never leak existence to other users.
    const tombstone = cleanCid
      ? slotPool.getConversationTombstone?.(effectiveSlotId, cleanCid) ||
        slotPool.getConversationTombstone?.("", cleanCid) ||
        (logicalConv?.upstreamConvId
          ? slotPool.getConversationTombstone?.("", logicalConv.upstreamConvId)
          : null) ||
        (rawLogical
          ? slotPool.getConversationTombstone?.("", normalizeCid(rawLogical.local_conv_id)) ||
            slotPool.getConversationTombstone?.("", normalizeCid(rawLogical.upstream_conv_id))
          : null) ||
        (migrationManager?.isLogicalTombstoned?.({
          localConvId: logicalConv?.localConvId || rawLogical?.local_conv_id || cleanCid,
          activeSlotId: logicalConv?.activeSlotId || rawLogical?.active_slot_id || effectiveSlotId,
          upstreamConvId: logicalConv?.upstreamConvId || rawLogical?.upstream_conv_id || cleanCid,
        }) ? { slotId: effectiveSlotId, cid: cleanCid, ownerUserId: logicalOwnerUserId, deletedByUserId: "" } : null)
      : null;
    if (tombstone && !allowTombstoned) {
      throw createSlotError(404, "NOT_FOUND", "This chat has been deleted");
    }
    if (tombstone && allowTombstoned && !isAdmin && !isOwner &&
        tombstone.ownerUserId !== userId && tombstone.deletedByUserId !== userId &&
        logicalOwnerUserId !== userId) {
      throw createSlotError(404, "NOT_FOUND", "This chat has been deleted");
    }
    if (logicalConv && logicalConv.ownerUserId && logicalConv.ownerUserId !== userId && !isAdmin && !isSharedRead) {
      throw createSlotError(403, "FORBIDDEN", "This account does not have permission to access this chat");
    }
    if (logicalConv && !isSharedRead && !(tombstone && allowTombstoned)) {
      if (!isLogicalVisibleOnSlot(logicalConv, logicalConv.ownerUserId || userId, effectiveSlotId, { fromCluster })) {
        throw createSlotError(404, "NOT_FOUND", "The requested content was not found. It may have been deleted.");
      }
    }

    if (cleanCid && !(tombstone && allowTombstoned) && typeof slotPool.assertConversationAccess === "function") {
      const targetCheckCid =
        isLogicalOwner && logicalConv.activeSlotId === effectiveSlotId
          ? normalizeCid(logicalConv.upstreamConvId || cleanCid)
          : cleanCid;
      if (!isLogicalOwner) {
        slotPool.assertConversationAccess({
          userId,
          slotId: effectiveSlotId,
          cid: targetCheckCid,
          allowUnownedTemp,
          allowInternalSharedRead: isSharedRead,
          shareToken,
          userRole: req.user?.role || "",
        });
      }
    }

    const runtime = slotPool.getSlotRuntime(effectiveSlotId, {
      allowDuringLogin,
      createIfMissing: true,
    });

    return {
      userId,
      slotId: effectiveSlotId,
      activeSlotId: boundSlotId,
      originSlotId: originSlotId || effectiveSlotId,
      cid: cleanCid,
      runtime,
      isSharedRead,
      sharedOwnerUserId,
      logicalConv,
      isAdmin,
      isAdminRead,
      isOwner,
      ownerUserId: ownerInfo?.userId || logicalConv?.ownerUserId || "",
      ownerUsername: ownerInfo?.username || "",
      effectiveOwnerUserId,
      shareToken,
      tombstone: tombstone || null,
    };
  }

  const resolveUpstreamCid = (ctx) => normalizeCid(ctx?.logicalConv?.upstreamConvId || ctx?.cid || "");

  const isSharedSlotFor = (slotId) =>
    typeof slotPool.isSharedSlot === "function" ? slotPool.isSharedSlot(slotId) : false;
  // Shared Google-account surfaces: mutations (and saved-info reads) admin-only on shared slots.
  const assertSharedSlotAdmin = (req, ctx) => {
    if (!isAdminUser(req.user) && isSharedSlotFor(ctx.slotId)) {
      throw createSlotError(403, "SHARED_SLOT_ADMIN_ONLY", "This shared-account setting can only be changed by an administrator");
    }
  };
  const taskAccessFor = (req, slotId, runtime = null, rawCapability = undefined) => {
    let modePolicy = runtime?.taskModePolicy;
    let takeoverPolicy = runtime?.taskTakeoverPolicy;
    if ((!modePolicy || !takeoverPolicy) && dbHandle) {
      try {
        const row = dbHandle
          .prepare("SELECT task_mode_policy, task_takeover_policy FROM gemini_slots WHERE id = ?")
          .get(slotId);
        modePolicy = modePolicy || row?.task_mode_policy;
        takeoverPolicy = takeoverPolicy || row?.task_takeover_policy;
      } catch {}
    }
    modePolicy = normalizeTaskPolicy(modePolicy, TASK_MODE_DEFAULT_POLICY);
    takeoverPolicy = normalizeTaskPolicy(takeoverPolicy, TASK_TAKEOVER_DEFAULT_POLICY);
    const forceEnabled = modePolicy === "enabled";
    const slotTier = normalizeAccountTier(slotPool.getSlotTier?.(slotId) || runtime?.getAccountTier?.() || "");
    const effectiveAvail = runtime?.effectiveTaskModeAvailable?.();
    const explicitNeg = !forceEnabled && Boolean(runtime?.cachedGoogleProfile?.taskModeNegative);
    const tierPresumed = !explicitNeg && (slotTier === "pro" || slotTier === "ultra");
    const capability = Boolean(
      forceEnabled ||
        (!explicitNeg &&
          (rawCapability ||
            effectiveAvail ||
            runtime?.lastHealth?.taskModeAvailable ||
            runtime?.cachedGoogleProfile?.taskModeAvailable ||
            tierPresumed)),
    );
    const shared = isSharedSlotFor(slotId);
    const user = req?.user || {};
    const policyAllowed = policyAllowsUser(modePolicy, user, { isSharedSlot: shared });
    const takeoverPolicyAllowed = policyAllowsUser(takeoverPolicy, user, { isSharedSlot: shared });
    const taskModeAvailable = capability && policyAllowed;
    const taskTakeoverAvailable = taskModeAvailable && takeoverPolicyAllowed;
    return {
      capability,
      detectedCapability: Boolean(runtime?.cachedGoogleProfile?.taskModeAvailable),
      tierPresumed,
      policyAllowed,
      takeoverPolicyAllowed,
      isSharedSlot: shared,
      taskModePolicy: modePolicy,
      taskTakeoverPolicy: takeoverPolicy,
      taskModeAvailable,
      taskModeNegative: explicitNeg,
      taskTakeoverAvailable,
    };
  };
  const isTaskConversationItem = (it) => {
    if (!it || typeof it !== "object") return false;
    if (String(it.mode || "").trim().toLowerCase() === "task") return true;
    if (it.hasTask === true) return true;
    if (typeof it.url === "string" && /\/agent\//i.test(it.url)) return true;
    return false;
  };

  // An existing conversation already known to be a task (logical record,
  // user_conversations.mode, active task stream job, or local cache) may continue / open its computer
  // even when the upstream toggle is not visible on the current page.
  const isKnownTaskConversation = (ctx, cid) => {
    if (normalizeChatMode(ctx?.logicalConv?.mode) === "task") return true;
    const cleanCid = normalizeCid(cid);
    if (cleanCid && ctx?.runtime?.isKnownTaskCid?.(cleanCid)) return true;
    const originRt =
      ctx?.originSlotId && ctx.originSlotId !== ctx.slotId && typeof slotPool?.runtimes?.get === "function"
        ? slotPool.runtimes.get(ctx.originSlotId)
        : null;
    if (cleanCid && originRt?.isKnownTaskCid?.(cleanCid)) return true;
    if (cleanCid && dbHandle) {
      try {
        const slotA = String(ctx?.slotId || "");
        const slotB = String(ctx?.originSlotId || slotA);
        const row = dbHandle
          .prepare(
            "SELECT mode FROM user_conversations WHERE (((slot_id = ? OR slot_id = ?) AND cid IN (?, ?)) OR (local_conv_id <> '' AND local_conv_id IN (?, ?))) AND deleted_at IS NULL LIMIT 1"
          )
          .get(slotA, slotB, cleanCid, `c_${cleanCid}`, cleanCid, `c_${cleanCid}`);
        if (String(row?.mode || "").trim().toLowerCase() === "task") return true;
      } catch {}
    }
    if (cleanCid) {
      for (const job of streamJobs.values()) {
        if (
          !job.deleted &&
          job.slotId === ctx?.slotId &&
          normalizeCid(job.cid) === cleanCid &&
          normalizeChatMode(job.mode) === "task"
        ) {
          return true;
        }
      }
    }
    try {
      const rawRec = slotPool?.localTextCache?.enabled
        ? slotPool.localTextCache.getRawConversationRecord?.(ctx.slotId, cleanCid || cid)
        : null;
      if (
        rawRec &&
        (normalizeChatMode(rawRec.mode || rawRec.taskMeta?.mode) === "task" ||
          rawRec.taskMeta?.hasComputerUse ||
          hasTaskTurnSignals(rawRec.turns, rawRec.taskMeta))
      ) {
        return true;
      }
      const cached = slotPool?.localTextCache?.enabled
        ? slotPool.localTextCache.getConversationForUser(ctx.slotId, cid, {
            userId: ctx.effectiveOwnerUserId || ctx.userId,
            isAdmin: Boolean(ctx.isAdmin),
          })
        : null;
      return Boolean(
        cached &&
          (normalizeChatMode(cached.mode || cached.taskMeta?.mode) === "task" ||
            cached.taskMeta?.hasComputerUse ||
            hasTaskTurnSignals(cached.turns, cached.taskMeta)),
      );
    } catch {
      return false;
    }
  };
  const recordTurnMediaAssets = (ctx, cid, turn, prompt = "") => {
    try {
      if (typeof slotPool.recordMediaAssets !== "function" || !turn) return;
      if (isDeletedOnSlot(ctx.slotId, cid)) return;
      const owner = ctx.effectiveOwnerUserId || ctx.userId;
      const urlMap = extractMediaUrlMapFromTurn(turn, ctx.runtime, cid);
      const media = [...(Array.isArray(turn.media) ? turn.media : []),
                     ...(Array.isArray(turn.generatedFiles) ? turn.generatedFiles : [])]
        .map((m) => {
          const reg = urlMap?.get?.(String(m?.mediaId || m?.id || m?.fileId || ""));
          return reg?.url && !m._upstreamUrl ? { ...m, _upstreamUrl: reg.url, mimeType: m.mimeType || reg.mimeType } : m;
        });
      if (media.length) slotPool.recordMediaAssets(ctx.slotId, owner, cid, media, { prompt });
    } catch {}
  };
  const assertUploadEntriesOwned = (userId, entries) => {
    if (typeof resolvedUploadRelay?.assertUploadPathOwner !== "function") return;
    for (const e of entries || []) {
      const uploadPath = String(e?.uploadPath || e?.remoteFileId || "").trim();
      if (uploadPath && !uploadPath.startsWith("staged://") &&
          !resolvedUploadRelay.assertUploadPathOwner(userId, uploadPath)) {
        throw createSlotError(403, "FORBIDDEN", "This attachment does not belong to your account. Please re-attach it.");
      }
    }
  };

  const hasMigratedAlias = (ctx) =>
    Boolean(
      ctx?.logicalConv?.upstreamConvId &&
        normalizeCid(ctx.logicalConv.upstreamConvId) !== normalizeCid(ctx.cid)
    );

  const isPendingLazyMigration = (ctx) =>
    Boolean(
      ctx?.logicalConv?.activeSlotId &&
        ctx.logicalConv.activeSlotId !== ctx.slotId &&
        isLogicalVisibleOnSlot(ctx.logicalConv, ctx.logicalConv.ownerUserId || ctx.userId, ctx.slotId)
    );

  const buildTurnAttachmentsMeta = (uploads = [], stagedFiles = [], ownerUserId = "", { turnIndex = -1 } = {}) => {
    const out = [];
    const seen = new Set();
    const kindCounts = new Map();
    const stagedList = Array.isArray(stagedFiles) ? stagedFiles : [];
    // assetId is only claimed when the staged bytes are in hand (they are
    // persisted to the user asset store on successful send); RPC-path
    // uploads without staged bytes never get a dangling assetId.
    const stagedById = new Map();
    for (const f of stagedList) {
      const uid = String(f?.uploadId || "").trim();
      if (uid) stagedById.set(uid, f);
    }
    const addMeta = (item) => {
      if (!item || typeof item !== "object") return;
      const uploadId = String(item.uploadId || "").trim();
      const matchedStaged = uploadId ? stagedById.get(uploadId) || null : null;
      const name = String(
        item.name || item.filename || item.originalName || matchedStaged?.name || matchedStaged?.filename || ""
      ).trim();
      if (!name) return;
      const rawMime = String(item.mimeType || item.mime || item.type || "").trim();
      const mimeType =
        (rawMime && rawMime !== "application/octet-stream"
          ? rawMime
          : String(matchedStaged?.mimeType || rawMime || "application/octet-stream")).trim();
      const rawSize = Number(item.size);
      const stagedSize = Buffer.isBuffer(matchedStaged?.buffer)
        ? matchedStaged.buffer.length
        : Number(matchedStaged?.size);
      const size =
        Number.isFinite(rawSize) && rawSize > 0
          ? Math.floor(rawSize)
          : Number.isFinite(stagedSize) && stagedSize > 0
            ? Math.floor(stagedSize)
            : 0;
      const inferredKind = mimeType.startsWith("image/")
        ? "image"
        : mimeType.startsWith("video/")
          ? "video"
          : mimeType.startsWith("audio/")
            ? "audio"
            : "file";
      const kind = String(item.kind || inferredKind).trim().toLowerCase() || "file";
      const itemMediaId = String(item.mediaId || "").trim();
      // Never collapse two distinct same-size attachments (e.g. two pasted screenshots);
      // dedupe strictly by uploadId/mediaId when available.
      const key = uploadId
        ? `u:${uploadId}`
        : itemMediaId
          ? `m:${itemMediaId}`
          : `f:${name}|${mimeType}|${size}|${out.length}`;
      if (seen.has(key)) return;
      seen.add(key);
      const kindOrdinal = kindCounts.get(kind) || 0;
      kindCounts.set(kind, kindOrdinal + 1);
      const assetId =
        ownerUserId && uploadId && (stagedById.has(uploadId) || Buffer.isBuffer(item.buffer))
          ? userAssetIdFor(ownerUserId, `upload|${uploadId}`)
          : String(item.assetId || "");
      out.push({
        mediaId: String(itemMediaId || uploadId || "").slice(0, 120),
        ...(assetId ? { assetId } : {}),
        ...(Number.isInteger(turnIndex) && turnIndex >= 0 ? { turnIndex } : {}),
        itemIndex: out.length,
        kindOrdinal,
        name: name.slice(0, 240),
        mimeType: mimeType.slice(0, 120),
        size,
        kind: kind.slice(0, 32),
      });
    };
    if (Array.isArray(uploads)) uploads.forEach(addMeta);
    stagedList.forEach(addMeta);
    return out;
  };

  // Persist staged upload bytes into the per-user asset store after a
  // successful non-temporary send, bound to the final conversation id, so
  // attachments load/download on any device. Never called for temp chats.
  const persistUploadAssets = (ctx, stagedFiles, cid, slotId = "", { turnIndex = -1 } = {}) => {
    if (!resolvedAssetStore || !Array.isArray(stagedFiles) || stagedFiles.length === 0) return 0;
    const cleanCid = normalizeCid(cid);
    if (!cleanCid) return 0;
    const assetOwnerId = ctx.effectiveOwnerUserId || ctx.userId;
    let stored = 0;
    const kindCounts = new Map();
    const resolvedTurnIndex = Number.isInteger(turnIndex) && turnIndex >= 0 ? turnIndex : -1;
    stagedFiles.forEach((file, i) => {
      try {
        const mimeType = String(file?.mimeType || "application/octet-stream");
        const kind = mimeType.startsWith("image/")
          ? "image"
          : mimeType.startsWith("video/")
            ? "video"
            : mimeType.startsWith("audio/")
              ? "audio"
              : "file";
        const kindOrdinal = kindCounts.get(kind) || 0;
        kindCounts.set(kind, kindOrdinal + 1);
        const meta = resolvedAssetStore.put({
          ownerUserId: assetOwnerId,
          slotId: slotId || ctx.slotId,
          cid: cleanCid,
          turnIndex: resolvedTurnIndex,
          itemIndex: i,
          kindOrdinal,
          slotKind: "userAttachment",
          mediaId: String(file?.uploadId || ""),
          seed: `upload|${String(file?.uploadId || "")}`,
          filename: file?.name || file?.filename || "attachment",
          mimeType,
          kind,
          source: "upload",
          buffer: file?.buffer,
        });
        if (meta) stored += 1;
      } catch {}
    });
    return stored;
  };

  // Durable media/file descriptors for conversation_turns.extra_json, so
  // migrated conversations keep photos and generated files. Stream URLs
  // are rebuilt at serve time (asset store / heal), never stored.
  const buildTurnExtra = (turn) => {
    if (!turn || typeof turn !== "object") return {};
    const media = (Array.isArray(turn.media) ? turn.media : []).map((m, i) => ({
      mediaId: String(m?.mediaId || ""),
      ...(m?.assetId ? { assetId: String(m.assetId) } : {}),
      kind: String(m?.kind || "image"),
      filename: String(m?.filename || m?.name || ""),
      name: String(m?.name || m?.filename || ""),
      mimeType: String(m?.mimeType || ""),
      turnIndex: Number.isInteger(m?.turnIndex) ? m.turnIndex : -1,
      itemIndex: Number.isInteger(m?.itemIndex) ? m.itemIndex : i,
      ...(Number.isInteger(m?.kindOrdinal) && m.kindOrdinal >= 0 ? { kindOrdinal: m.kindOrdinal } : {}),
      slotKind: "media",
      ...(m?.width ? { width: m.width } : {}),
      ...(m?.height ? { height: m.height } : {}),
      ...(m?.aspectRatio ? { aspectRatio: String(m.aspectRatio) } : {}),
      ...(m?.durationSec ? { durationSec: m.durationSec } : {}),
      ...(m?.alt ? { alt: String(m.alt) } : {}),
      ...(m?.prompt ? { prompt: String(m.prompt) } : {}),
    })).filter((m) => m.mediaId || m.assetId);
    const generatedFiles = (Array.isArray(turn.generatedFiles) ? turn.generatedFiles : [])
      .filter((f) => f && !f.localExport && String(f.source || "").toLowerCase() !== "local-reply")
      .map((f, i) => ({
        fileId: String(f.fileId || f.mediaId || ""),
        mediaId: String(f.mediaId || f.fileId || ""),
        fileIndex: Number.isInteger(f.fileIndex) ? f.fileIndex : i,
        itemIndex: Number.isInteger(f.itemIndex) ? f.itemIndex : i,
        slotKind: "generatedFile",
        name: String(f.name || f.filename || ""),
        filename: String(f.filename || f.name || ""),
        fileType: String(f.fileType || ""),
        mimeType: String(f.mimeType || ""),
        size: Number.isFinite(Number(f.size)) ? Number(f.size) : null,
        extractionState: String(f.extractionState || "ready"),
        ...(f.source ? { source: String(f.source) } : {}),
        ...(f.canvasId ? { canvasId: String(f.canvasId) } : {}),
        ...(f.canvasKind ? { canvasKind: String(f.canvasKind) } : {}),
        ...(f.format ? { format: String(f.format) } : {}),
        ...(f.chipLocator ? { chipLocator: f.chipLocator } : {}),
        ...(Number.isInteger(f.blockIndex) ? { blockIndex: f.blockIndex } : {}),
        ...(f.previewTable && typeof f.previewTable === "object" ? { previewTable: f.previewTable } : {}),
      }))
      .filter((f) => f.filename);
    const canvases = (Array.isArray(turn.canvases) ? turn.canvases : [])
      .filter((c) => c && typeof c === "object")
      .map((c, i) => ({
        canvasId: String(c.canvasId || c.id || ""),
        blockIndex: Number.isInteger(c.blockIndex) && c.blockIndex >= 0 ? c.blockIndex : i,
        title: String(c.title || ""),
        kind: String(c.kind || "document"),
        language: String(c.language || ""),
        isInteractive: Boolean(c.isInteractive),
        openable: c.openable !== false,
        content: String(c.content ?? "").slice(0, 300_000),
      }))
      .filter((c) => c.canvasId || c.title || c.content);
    const extra = {};
    if (media.length) extra.media = media;
    if (generatedFiles.length) extra.generatedFiles = generatedFiles;
    if (canvases.length) extra.canvases = canvases;
    if (turn.goalStatus && typeof turn.goalStatus === "object" && (turn.goalStatus.label || turn.goalStatus.status)) {
      extra.goalStatus = {
        status: String(turn.goalStatus.status || ""),
        label: String(turn.goalStatus.label || ""),
      };
    }
    return extra;
  };

  // Shared-read viewers are not the asset owner: bare asset URLs would
  // 403. Append the (already validated) share token so the asset route's
  // active-share check authorizes them; revocation still cuts access.
  // Applied only at serve time, never persisted into caches/timelines.
  const withShareTokenAssetUrls = (turns, shareToken) => {
    const token = String(shareToken || "").trim();
    if (!token || !Array.isArray(turns)) return turns;
    const suffix = `shareToken=${encodeURIComponent(token)}`;
    const fix = (item) => {
      if (!item || typeof item !== "object") return item;
      const url = String(item.streamUrl || "");
      if (!url.startsWith("/api/gemini/assets/") || url.includes("shareToken=")) return item;
      return { ...item, streamUrl: `${url}${url.includes("?") ? "&" : "?"}${suffix}` };
    };
    return turns.map((t) => ({
      ...t,
      ...(Array.isArray(t?.media) ? { media: t.media.map(fix) } : {}),
      ...(Array.isArray(t?.userAttachments) ? { userAttachments: t.userAttachments.map(fix) } : {}),
      ...(Array.isArray(t?.generatedFiles) ? { generatedFiles: t.generatedFiles.map(fix) } : {}),
    }));
  };

  const formatCleanTimelineTurns = (cid) => {
    if (!migrationManager) return [];
    // Migrated/logical turns heal exactly like cached turns: extensionless
    // generated files gain their badge extension/MIME/downloadUrl and
    // leaked execution source is stripped before serving.
    const healTurns = (turns) => {
      let prevPrompt = "";
      return (Array.isArray(turns) ? turns : []).map((t, idx) => {
        const prompt = prevPrompt;
        if (String(t?.role || "").toLowerCase() === "user") prevPrompt = String(t?.markdown || "");
        const generatedFiles = Array.isArray(t?.generatedFiles)
          ? healGeneratedFiles(t.generatedFiles, {
              cid,
              prompt,
              turnIndex: Number.isInteger(t?.turnIndex) ? t.turnIndex : idx,
            })
          : t?.generatedFiles;
        const resolveAssetFor = (item, { slotKind = "", turnIndex = -1, itemIndex = -1, kindOrdinal = -1 } = {}) => {
          // Live bytes OR persisted byte-less stub (post-30d / LRU eviction):
          // keep emitting the asset URL so /api/gemini/assets/:assetId can
          // transparently re-fetch on demand (or return 410 ATTACHMENT_EXPIRED
          // for non-refetchable uploaded docs) without blanking migrated chats.
          if (item?.assetId) {
              if (!resolvedAssetStore) return { assetId: item.assetId, streamUrl: assetStreamUrl(item.assetId), assetExpired: false };
              const live = resolvedAssetStore.getMeta(item.assetId);
              if (live && matchesSlotKind(live, slotKind)) {
                return { assetId: live.assetId, streamUrl: assetStreamUrl(live.assetId), assetExpired: false };
              }
              const stub = resolvedAssetStore.getStubMeta?.(item.assetId);
              if (stub && matchesSlotKind(stub, slotKind)) {
                return {
                  assetId: stub.assetId,
                  streamUrl: assetStreamUrl(stub.assetId),
                  assetExpired: String(stub.source || "").toLowerCase() === "upload" && String(stub.kind || "file").toLowerCase() === "file",
                };
              }
            }
            const candidateCids = Array.from(new Set([cid, t?.sourceUpstreamCid].map(normalizeCid).filter(Boolean)));
            const targetSlotId = String(t?.sourceSlotId || "").trim();
            if (resolvedAssetStore && item?.mediaId) {
              for (const c of candidateCids) {
                try {
                  const live = resolvedAssetStore.findByMedia({ cid: c, mediaId: item.mediaId, slotId: targetSlotId, slotKind });
                  if (live && matchesSlotKind(live, slotKind)) {
                    return { assetId: live.assetId, streamUrl: assetStreamUrl(live.assetId), assetExpired: false };
                  }
                  const stub = resolvedAssetStore.findStubByMedia?.({ cid: c, mediaId: item.mediaId, slotId: targetSlotId, slotKind });
                  if (stub && matchesSlotKind(stub, slotKind)) {
                    return {
                      assetId: stub.assetId,
                      streamUrl: assetStreamUrl(stub.assetId),
                      assetExpired: String(stub.source || "").toLowerCase() === "upload" && String(stub.kind || "file").toLowerCase() === "file",
                    };
                  }
                } catch {}
              }
            }
            if (resolvedAssetStore && slotKind === "media" && typeof resolvedAssetStore.findGeneratedMedia === "function") {
              for (const c of candidateCids) {
                try {
                  const found = resolvedAssetStore.findGeneratedMedia({
                    cid: c,
                    slotId: targetSlotId,
                    turnIndex,
                    kind: inferAttKind(item),
                    kindOrdinal,
                    itemIndex,
                    mediaId: item?.mediaId || "",
                    assetId: item?.assetId || "",
                    includeStubs: true,
                  });
                  if (found) {
                    return { assetId: found.assetId, streamUrl: assetStreamUrl(found.assetId), assetExpired: false };
                  }
                } catch {}
              }
            } else if (resolvedAssetStore && slotKind === "userAttachment" && typeof resolvedAssetStore.findUserAttachment === "function") {
              for (const c of candidateCids) {
                try {
                  const found = resolvedAssetStore.findUserAttachment({
                    cid: c,
                    slotId: targetSlotId,
                    turnIndex,
                    kind: inferAttKind(item),
                    kindOrdinal,
                    itemIndex,
                    filename: item?.name || item?.filename || "",
                    mediaId: item?.mediaId || "",
                    assetId: item?.assetId || "",
                    includeStubs: true,
                  });
                  if (found) {
                    return {
                      assetId: found.assetId,
                      streamUrl: assetStreamUrl(found.assetId),
                      assetExpired: found.hasBytes === false && String(found.source || "").toLowerCase() === "upload" && String(found.kind || "file").toLowerCase() === "file",
                    };
                  }
                } catch {}
              }
            }
            return { assetId: String(item?.assetId || ""), streamUrl: "", assetExpired: false };
          };
        const resolvedTurnIdx = Number.isInteger(t?.turnIndex) && t.turnIndex >= 0 ? t.turnIndex : idx;
        const mediaKindCounts = new Map();
        const media = Array.isArray(t?.media)
          ? t.media.map((m, mIdx) => {
              const mKind = inferAttKind(m);
              const seqOrd = mediaKindCounts.get(mKind) || 0;
              mediaKindCounts.set(mKind, seqOrd + 1);
              const kindOrdinal =
                Number.isInteger(Number(m?.kindOrdinal)) && Number(m.kindOrdinal) >= 0
                  ? Number(m.kindOrdinal)
                  : seqOrd;
              if (m?.streamUrl && String(m.streamUrl).startsWith("/api/gemini/assets/")) {
                return { ...m, slotKind: "media", kindOrdinal };
              }
              const resolved = resolveAssetFor(m, {
                slotKind: "media",
                turnIndex: resolvedTurnIdx,
                itemIndex: Number.isInteger(Number(m?.itemIndex)) && Number(m.itemIndex) >= 0 ? Number(m.itemIndex) : mIdx,
                kindOrdinal,
              });
              return {
                ...m,
                slotKind: "media",
                kindOrdinal,
                ...(resolved.assetId ? { assetId: resolved.assetId } : {}),
                streamUrl: resolved.streamUrl || m?.streamUrl || "",
              };
            })
          : t?.media;
        const attKindCounts = new Map();
        const userAttachments =
          Array.isArray(t?.userAttachments) && t.userAttachments.length > 0
            ? t.userAttachments.map((a, aIdx) => {
                const aKind = inferAttKind(a);
                const seqOrd = attKindCounts.get(aKind) || 0;
                attKindCounts.set(aKind, seqOrd + 1);
                const kindOrdinal =
                  Number.isInteger(Number(a?.kindOrdinal)) && Number(a.kindOrdinal) >= 0
                    ? Number(a.kindOrdinal)
                    : seqOrd;
                if (a?.streamUrl && String(a.streamUrl).startsWith("/api/gemini/assets/")) {
                  return { ...a, slotKind: "userAttachment", kindOrdinal };
                }
                const resolved = resolveAssetFor(a, {
                  slotKind: "userAttachment",
                  turnIndex: resolvedTurnIdx,
                  itemIndex: Number.isInteger(Number(a?.itemIndex)) && Number(a.itemIndex) >= 0 ? Number(a.itemIndex) : aIdx,
                  kindOrdinal,
                });
                return {
                  ...a,
                  slotKind: "userAttachment",
                  kindOrdinal,
                  ...(resolved.assetId ? { assetId: resolved.assetId } : {}),
                  streamUrl: resolved.streamUrl || a?.streamUrl || "",
                  ...(resolved.assetExpired ? { assetExpired: true } : {}),
                };
              })
            : Array.isArray(t?.attachmentsMeta) && t.attachmentsMeta.length > 0
              ? t.attachmentsMeta.map((a, i) => {
                  const aKind = inferAttKind(a);
                  const seqOrd = attKindCounts.get(aKind) || 0;
                  attKindCounts.set(aKind, seqOrd + 1);
                  const kindOrdinal =
                    Number.isInteger(Number(a?.kindOrdinal)) && Number(a.kindOrdinal) >= 0
                      ? Number(a.kindOrdinal)
                      : seqOrd;
                  const resolved = resolveAssetFor(a, {
                    slotKind: "userAttachment",
                    turnIndex: resolvedTurnIdx,
                    itemIndex: Number.isInteger(a.itemIndex) && a.itemIndex >= 0 ? a.itemIndex : i,
                    kindOrdinal,
                  });
                  return {
                    mediaId: String(a.mediaId || ""),
                    ...(resolved.assetId || a.assetId ? { assetId: String(resolved.assetId || a.assetId) } : {}),
                    kind: String(a.kind || "file"),
                    name: String(a.name || "attachment"),
                    mimeType: String(a.mimeType || "application/octet-stream"),
                    size: Number(a.size) || null,
                    turnIndex: resolvedTurnIdx,
                    itemIndex: Number.isInteger(a.itemIndex) && a.itemIndex >= 0 ? a.itemIndex : i,
                    kindOrdinal,
                    slotKind: "userAttachment",
                    streamUrl: resolved.streamUrl,
                    ...(resolved.assetExpired ? { assetExpired: true } : {}),
                  };
                })
              : t?.userAttachments;
        return {
          ...t,
          ...(generatedFiles ? { generatedFiles } : {}),
          ...(media ? { media } : {}),
          ...(userAttachments ? { userAttachments } : {}),
          markdown: stripFileExecutionSource(
            String(t?.markdown || ""),
            Array.isArray(generatedFiles) ? generatedFiles : [],
            {
              force: Boolean(
                prompt &&
                  /docx?|xlsx?|pptx?|pdf|\bword\b|\bexcel\b|\bpowerpoint\b|\bppt\b|\bspreadsheet\b|\bslides?\b|\bdeck\b|文件|文档|表格|幻灯片|演示文稿/i.test(
                    prompt
                  )
              ),
            }
          ),
        };
      });
    };
    if (typeof migrationManager.getDisplayTimelineWithMapping === "function") {
      return healTurns(migrationManager.getDisplayTimelineWithMapping(cid));
    }
    const rawTurns = migrationManager.getCleanTimeline(cid);
    const out = [];
    for (const t of rawTurns) {
      if (!t || t.isMigrationInjection || t.role === "bridge_result") continue;
      out.push({
        ...(t.extra && typeof t.extra === "object" ? t.extra : {}),
        turnIndex: out.length,
        role: t.role === "assistant" ? "model" : t.role,
        markdown: t.markdown || "",
        ...(t.thinking && Object.keys(t.thinking).length > 0 ? { thinking: t.thinking } : {}),
        ...(Array.isArray(t.attachmentsMeta) && t.attachmentsMeta.length > 0
          ? { attachmentsMeta: t.attachmentsMeta }
          : {}),
      });
    }
    return healTurns(out);
  };

  // Authoritative asset-first healing for user attachments: gathers durable
  // upload metadata from BOTH `migrationManager.getCleanTimeline(cid)` AND
  // `UserAssetStore`, always upgrades ephemeral `/api/gemini/media/...` URLs
  // to durable `/api/gemini/assets/:assetId` (with original filenames), matches
  // across reordered mixed turns by (assetId/mediaId -> non-generic name+kind ->
  // (kind, kindOrdinal) -> itemIndex), and unions any missing durable items
  // (e.g. non-image PDF/DOCX chips omitted by upstream DOM).
  const GENERIC_ATT_NAME_RE =
    /^(?:uploaded[-_ ]?image(?:\.[a-z0-9]+)?|attachment(?:\.[a-z0-9]+)?|asset(?:\.[a-z0-9]+)?|image(?:\.[a-z0-9]+)?|file(?:\.[a-z0-9]+)?)$/i;
  const isGenericAttName = (name = "") => {
    const s = String(name ?? "").trim();
    return !s || GENERIC_ATT_NAME_RE.test(s);
  };
  const inferAttKind = (att = {}) => {
    const k = String(att?.kind || "").trim().toLowerCase();
    if (k === "image" || k === "video" || k === "audio" || k === "file") return k;
    const mime = String(att?.mimeType || "").trim().toLowerCase();
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
    return "file";
  };

  const mergeAttachmentsMetaIntoTurns = (
    cid,
    turns,
    { upstreamCid = "", slotId = "", ownerUserId = "" } = {}
  ) => {
    if (!Array.isArray(turns) || turns.length === 0) return turns;
    let timeline = [];
    if (migrationManager) {
      try {
        timeline = migrationManager.getCleanTimeline(cid) || [];
      } catch {
        timeline = [];
      }
    }
    const allTimelineUsers = timeline.filter((x) => x?.role === "user");
    const metaUserTurns = allTimelineUsers.filter(
      (t) => Array.isArray(t.attachmentsMeta) && t.attachmentsMeta.length > 0
    );
    const candidateCids = Array.from(
      new Set([cid, upstreamCid].map(normalizeCid).filter(Boolean))
    );
    const totalInputUsers = turns.filter((t) => t?.role === "user").length;
    let userOrdinal = -1;

    return turns.map((t, idx) => {
      if (t?.role !== "user") return t;
      userOrdinal += 1;
      const tIdx = Number.isInteger(t.turnIndex) && t.turnIndex >= 0 ? t.turnIndex : idx;
      const prompt = String(t.markdown || "").trim();

      // 1. Collect durable descriptors from clean timeline
      const byOrdinal = allTimelineUsers[userOrdinal];
      const timelineCandidate =
        byOrdinal &&
        Array.isArray(byOrdinal.attachmentsMeta) &&
        byOrdinal.attachmentsMeta.length > 0 &&
        (!prompt || String(byOrdinal.markdown || "").trim() === prompt)
          ? byOrdinal
          : metaUserTurns.find((e) => prompt && String(e.markdown || "").trim() === prompt);

      const durableByKey = new Map();
      const durableList = [];
      const pushDurable = (entry) => {
        if (!entry) return;
        const key = entry.assetId
          ? `a:${entry.assetId}`
          : entry.mediaId
            ? `m:${entry.mediaId}`
            : `i:${entry.itemIndex}|${entry.name}`;
        if (durableByKey.has(key)) return;
        durableByKey.set(key, entry);
        durableList.push(entry);
      };

      const resolveStoreRecord = (a) => {
        if (!resolvedAssetStore) return { live: null, stub: null };
        let live = a?.assetId ? resolvedAssetStore.getMeta(a.assetId) : null;
        if (live && !matchesSlotKind(live, "userAttachment")) live = null;
        let stub = !live && a?.assetId ? resolvedAssetStore.getStubMeta?.(a.assetId) : null;
        if (stub && !matchesSlotKind(stub, "userAttachment")) stub = null;
        if (!live && !stub && a?.mediaId) {
          for (const c of candidateCids) {
            live = resolvedAssetStore.findByMedia({ cid: c, mediaId: a.mediaId, slotId, slotKind: "userAttachment" });
            if (live) break;
            stub = resolvedAssetStore.findStubByMedia?.({ cid: c, mediaId: a.mediaId, slotId, slotKind: "userAttachment" });
            if (stub) break;
          }
        }
        return { live, stub };
      };

      if (timelineCandidate) {
        const kindCounts = new Map();
        timelineCandidate.attachmentsMeta.forEach((a, i) => {
          const { live, stub } = resolveStoreRecord(a);
          const rec = live || stub;
          const resolvedAssetId = String(rec?.assetId || a.assetId || "").trim();
          const hasRecord = Boolean(resolvedAssetId && (!resolvedAssetStore || live || stub));
          const assetExpired = Boolean(
            stub &&
              String(stub.source || "").toLowerCase() === "upload" &&
              String(stub.kind || "file").toLowerCase() === "file"
          );
          const kind = inferAttKind(rec || a);
          const seqOrd = kindCounts.get(kind) || 0;
          kindCounts.set(kind, seqOrd + 1);
          const kindOrdinal =
            Number.isInteger(Number(rec?.kindOrdinal)) && Number(rec.kindOrdinal) >= 0
              ? Number(rec.kindOrdinal)
              : Number.isInteger(Number(a.kindOrdinal)) && Number(a.kindOrdinal) >= 0
                ? Number(a.kindOrdinal)
                : seqOrd;
          const itemIndex =
            Number.isInteger(Number(rec?.itemIndex)) && Number(rec.itemIndex) >= 0
              ? Number(rec.itemIndex)
              : Number.isInteger(Number(a.itemIndex)) && Number(a.itemIndex) >= 0
                ? Number(a.itemIndex)
                : i;
          pushDurable({
            mediaId: String(rec?.mediaId || a.mediaId || ""),
            ...(resolvedAssetId ? { assetId: resolvedAssetId } : {}),
            kind,
            name: String(rec?.filename || a.name || "attachment"),
            mimeType: String(rec?.mimeType || a.mimeType || "application/octet-stream"),
            size: Number(rec?.size) > 0 ? Number(rec.size) : (Number(a.size) || null),
            turnIndex: tIdx,
            itemIndex,
            kindOrdinal,
            slotKind: "userAttachment",
            streamUrl: hasRecord ? assetStreamUrl(resolvedAssetId) : "",
            ...(assetExpired ? { assetExpired: true } : {}),
          });
        });
      }

      // 2. Collect durable descriptors directly from UserAssetStore for this turn
      if (resolvedAssetStore && typeof resolvedAssetStore.listForConversationTurn === "function") {
        const storeMatches = [];
        for (const c of candidateCids) {
          const found = resolvedAssetStore.listForConversationTurn({
            cid: c,
            slotId,
            ownerUserId,
            slotKind: "userAttachment",
            turnIndex: tIdx,
            includeStubs: true,
          });
          if (found.length) storeMatches.push(...found);
        }
        if (storeMatches.length === 0 && totalInputUsers === 1 && userOrdinal === 0) {
          for (const c of candidateCids) {
            const legacy = resolvedAssetStore
              .listForConversationTurn({
                cid: c,
                slotId,
                ownerUserId,
                slotKind: "userAttachment",
                turnIndex: -1,
                includeStubs: true,
              })
              .filter((m) => Number(m.turnIndex) < 0);
            if (legacy.length) storeMatches.push(...legacy);
          }
        }
        const kindCounts = new Map();
        for (const rec of storeMatches) {
          const kind = inferAttKind(rec);
          const seqOrd = kindCounts.get(kind) || 0;
          kindCounts.set(kind, seqOrd + 1);
          const kindOrdinal =
            Number.isInteger(Number(rec.kindOrdinal)) && Number(rec.kindOrdinal) >= 0
              ? Number(rec.kindOrdinal)
              : seqOrd;
          const itemIndex =
            Number.isInteger(Number(rec.itemIndex)) && Number(rec.itemIndex) >= 0
              ? Number(rec.itemIndex)
              : durableList.length;
          const assetExpired = Boolean(
            rec.hasBytes === false &&
              String(rec.source || "").toLowerCase() === "upload" &&
              String(rec.kind || "file").toLowerCase() === "file"
          );
          pushDurable({
            mediaId: String(rec.mediaId || ""),
            assetId: String(rec.assetId || ""),
            kind,
            name: String(rec.filename || "attachment"),
            mimeType: String(rec.mimeType || "application/octet-stream"),
            size: Number(rec.size) > 0 ? Number(rec.size) : null,
            turnIndex: tIdx,
            itemIndex,
            kindOrdinal,
            slotKind: "userAttachment",
            streamUrl: assetStreamUrl(rec.assetId),
            ...(assetExpired ? { assetExpired: true } : {}),
          });
        }
      }

      if (durableList.length === 0) return t;
      durableList.sort((a, b) => (a.itemIndex ?? 0) - (b.itemIndex ?? 0));

      const existingAtts = Array.isArray(t.userAttachments) ? t.userAttachments : [];
      if (existingAtts.length === 0) {
        return { ...t, userAttachments: durableList };
      }

      // Compute per-kind ordinals on existing DOM attachments and upgrade EVERY
      // attachment (even those with ephemeral /api/gemini/media/... URLs!) to
      // its durable UserAssetStore record, then union any missing durable items.
      const existingKindCounts = new Map();
      const existingEntries = existingAtts.map((a, i) => {
        const kind = inferAttKind(a);
        const seqOrd = existingKindCounts.get(kind) || 0;
        existingKindCounts.set(kind, seqOrd + 1);
        const kindOrdinal =
          Number.isInteger(Number(a?.kindOrdinal)) && Number(a.kindOrdinal) >= 0
            ? Number(a.kindOrdinal)
            : seqOrd;
        return { att: a, kind, kindOrdinal, idx: i };
      });

      const usedDurable = new Set();
      const merged = [];

      const pickDurableMatch = (entry) => {
        const a = entry.att || {};
        const aAssetId = String(a.assetId || "").trim();
        const aMediaId = String(a.mediaId || a.id || "").trim();
        const aName = String(a.name || a.filename || "").trim();
        const aNameLower = aName.toLowerCase();

        // 1. Exact assetId or mediaId
        for (let j = 0; j < durableList.length; j += 1) {
          if (usedDurable.has(j)) continue;
          const m = durableList[j];
          if (
            (aAssetId && m.assetId === aAssetId) ||
            (aMediaId && m.mediaId && m.mediaId === aMediaId)
          ) {
            return j;
          }
        }
        // 2. Non-generic exact name + kind
        if (!isGenericAttName(aName)) {
          for (let j = 0; j < durableList.length; j += 1) {
            if (usedDurable.has(j)) continue;
            const m = durableList[j];
            if (m.name.toLowerCase() === aNameLower && m.kind === entry.kind) {
              return j;
            }
          }
        }
        // 3. Same (kind, kindOrdinal)
        for (let j = 0; j < durableList.length; j += 1) {
          if (usedDurable.has(j)) continue;
          const m = durableList[j];
          if (m.kind === entry.kind && m.kindOrdinal === entry.kindOrdinal) {
            return j;
          }
        }
        // 4. Exact itemIndex fallback
        for (let j = 0; j < durableList.length; j += 1) {
          if (usedDurable.has(j)) continue;
          const m = durableList[j];
          if (m.itemIndex === entry.idx && m.kind === entry.kind) {
            return j;
          }
        }
        return -1;
      };

      for (const entry of existingEntries) {
        const a = entry.att || {};
        const matchIdx = pickDurableMatch(entry);
        if (matchIdx < 0) {
          merged.push({ ...a, _orderKey: durableList.length + entry.idx });
          continue;
        }
        usedDurable.add(matchIdx);
        const m = durableList[matchIdx];
        const aName = String(a.name || a.filename || "").trim();
        const resolvedName =
          isGenericAttName(aName) && !isGenericAttName(m.name)
            ? m.name
            : !isGenericAttName(m.name) && m.assetId
              ? m.name
              : aName || m.name;
        const aMime = String(a.mimeType || "").trim();
        const resolvedMime =
          (!aMime || aMime === "application/octet-stream" || isGenericAttName(aName)) && m.mimeType
            ? m.mimeType
            : aMime || m.mimeType;
        const resolvedStreamUrl = m.streamUrl || a.streamUrl || "";
        const resolvedMediaId = m.assetId ? (m.mediaId || a.mediaId || "") : (a.mediaId || m.mediaId || "");
        merged.push({
          ...a,
          mediaId: resolvedMediaId,
          ...(m.assetId ? { assetId: m.assetId } : {}),
          kind: m.kind,
          name: resolvedName,
          mimeType: resolvedMime,
          size: Number(m.size) > 0 ? Number(m.size) : (Number(a.size) || null),
          turnIndex: tIdx,
          itemIndex: m.itemIndex,
          kindOrdinal: m.kindOrdinal,
          slotKind: "userAttachment",
          streamUrl: resolvedStreamUrl,
          ...(m.assetExpired ? { assetExpired: true } : {}),
          _orderKey: m.itemIndex,
        });
      }

      // Union missing durable items (e.g. report.pdf dropped by Gemini DOM in mixed turn)
      for (let j = 0; j < durableList.length; j += 1) {
        if (usedDurable.has(j)) continue;
        merged.push({ ...durableList[j], _orderKey: durableList[j].itemIndex });
      }

      merged.sort((a, b) => (a._orderKey ?? 0) - (b._orderKey ?? 0));
      return {
        ...t,
        userAttachments: merged.map(({ _orderKey, ...rest }, i) => ({
          ...rest,
          itemIndex: Number.isInteger(rest.itemIndex) && rest.itemIndex >= 0 ? rest.itemIndex : i,
        })),
      };
    });
  };

  // Symmetric strict role-separated healing for model-generated media (`slotKind: "media"`).
  // Upgrades ephemeral `/api/gemini/media/...` URLs to durable `/api/gemini/assets/:assetId`
  // from `UserAssetStore`, strips any model media token whose decoded upstream URL collides
  // with a user-uploaded attachment in the same conversation, and restores live `slotKind: "media"`
  // records when an upstream `blob:` missed hydration (without ever crossing into `userAttachment`).
  const healGeneratedMediaIntoTurns = (
    cid,
    turns,
    { upstreamCid = "", slotId = "", ownerUserId = "", runtime = null } = {}
  ) => {
    if (!Array.isArray(turns) || turns.length === 0) return turns;
    const candidateCids = Array.from(new Set([cid, upstreamCid].map(normalizeCid).filter(Boolean)));
    const userUploadUrlKeys = new Set();
    const regUrls = runtime && candidateCids[0] ? getConversationMediaUrls(runtime, candidateCids[0]) : null;

    for (const t of turns) {
      if (t?.role !== "user") continue;
      for (const a of Array.isArray(t.userAttachments) ? t.userAttachments : []) {
        const mid = String(a?.mediaId || a?.id || "").trim();
        const reg = mid && regUrls instanceof Map ? regUrls.get(mid) : null;
        const decoded = a?.streamUrl ? decodeMediaTokenFromStreamUrl(a.streamUrl) : null;
        for (const rawU of [reg?.url, decoded?.url, a?._upstreamUrl, a?.upstreamUrl, a?.url]) {
          const key = canonicalGoogleMediaUrlKey(rawU);
          if (key) userUploadUrlKeys.add(key);
        }
      }
    }

    let timelineModelCount = -1;
    if (migrationManager) {
      try {
        const tl = migrationManager.getCleanTimeline(cid) || [];
        if (tl.length > 0) {
          timelineModelCount = tl.filter((x) => x && x.role !== "user" && !x.isMigrationInjection && x.role !== "bridge_result").length;
        }
      } catch {}
    }
    const inputModelCount = turns.filter((t) => t && t.role !== "user").length;
    const timelineAligned = timelineModelCount < 0 || timelineModelCount === inputModelCount;

    return turns.map((t, idx) => {
      if (!t || t.role === "user") return t;
      const tIdx = Number.isInteger(t.turnIndex) && t.turnIndex >= 0 ? t.turnIndex : idx;
      const rawMedia = Array.isArray(t.media) ? t.media : [];

      if (rawMedia.length > 0) {
        const kindCounts = new Map();
        const nextMedia = rawMedia.map((m, mIdx) => {
          if (!m || typeof m !== "object") return m;
          const kind = inferAttKind(m);
          const seqOrd = kindCounts.get(kind) || 0;
          kindCounts.set(kind, seqOrd + 1);
          const kindOrdinal =
            Number.isInteger(Number(m.kindOrdinal)) && Number(m.kindOrdinal) >= 0
              ? Number(m.kindOrdinal)
              : seqOrd;
          const itemIndex =
            Number.isInteger(Number(m.itemIndex)) && Number(m.itemIndex) >= 0
              ? Number(m.itemIndex)
              : mIdx;

          let safeStreamUrl = String(m.streamUrl || "");
          if (safeStreamUrl.startsWith("/api/gemini/media/") && userUploadUrlKeys.size > 0) {
            const decoded = decodeMediaTokenFromStreamUrl(safeStreamUrl);
            const tokKey = decoded?.url ? canonicalGoogleMediaUrlKey(decoded.url) : "";
            if (tokKey && userUploadUrlKeys.has(tokKey)) {
              safeStreamUrl = "";
            }
          }

          let matchedRec = null;
          if (resolvedAssetStore && typeof resolvedAssetStore.findGeneratedMedia === "function") {
            for (const c of candidateCids) {
              const rec = resolvedAssetStore.findGeneratedMedia({
                cid: c,
                slotId,
                ownerUserId,
                turnIndex: tIdx,
                kind,
                kindOrdinal,
                itemIndex,
                mediaId: String(m.mediaId || m.id || ""),
                assetId: String(m.assetId || ""),
                includeStubs: true,
              });
              if (rec) {
                matchedRec = rec;
                break;
              }
            }
          }

          if (matchedRec?.assetId) {
            return {
              ...m,
              assetId: matchedRec.assetId,
              slotKind: "media",
              turnIndex: tIdx,
              itemIndex,
              kindOrdinal,
              mimeType: m.mimeType || matchedRec.mimeType || "image/png",
              streamUrl: assetStreamUrl(matchedRec.assetId),
            };
          }

          let cleanAssetId = String(m.assetId || "").trim();
          if (cleanAssetId && resolvedAssetStore) {
            const checkMeta =
              resolvedAssetStore.getMeta(cleanAssetId) ||
              resolvedAssetStore.getStubMeta?.(cleanAssetId) ||
              null;
            if (checkMeta && !matchesSlotKind(checkMeta, "media")) {
              cleanAssetId = "";
              if (safeStreamUrl.startsWith("/api/gemini/assets/")) safeStreamUrl = "";
            }
          }

          const { assetId: _dropAssetId, ...restM } = m;
          return {
            ...restM,
            ...(cleanAssetId ? { assetId: cleanAssetId } : {}),
            slotKind: "media",
            turnIndex: tIdx,
            itemIndex,
            kindOrdinal,
            streamUrl: safeStreamUrl,
          };
        });
        return { ...t, media: nextMedia };
      }

      if (
        timelineAligned &&
        resolvedAssetStore &&
        typeof resolvedAssetStore.listForConversationTurn === "function"
      ) {
        const liveByAssetId = new Map();
        for (const c of candidateCids) {
          const found = resolvedAssetStore.listForConversationTurn({
            cid: c,
            slotId,
            ownerUserId,
            slotKind: "media",
            turnIndex: tIdx,
            includeStubs: false,
          });
          for (const rec of found) {
            if (rec?.assetId && matchesSlotKind(rec, "media") && !liveByAssetId.has(rec.assetId)) {
              liveByAssetId.set(rec.assetId, rec);
            }
          }
        }
        if (liveByAssetId.size > 0) {
          const restored = Array.from(liveByAssetId.values()).map((rec, i) => ({
            mediaId: String(rec.mediaId || `med_${rec.assetId.slice(4, 20)}`),
            assetId: rec.assetId,
            turnIndex: tIdx,
            itemIndex: Number.isInteger(rec.itemIndex) && rec.itemIndex >= 0 ? rec.itemIndex : i,
            kindOrdinal: Number.isInteger(rec.kindOrdinal) && rec.kindOrdinal >= 0 ? rec.kindOrdinal : i,
            slotKind: "media",
            kind: inferAttKind(rec),
            streamUrl: assetStreamUrl(rec.assetId),
            posterUrl: "",
            alt: "",
            width: 0,
            height: 0,
            aspectRatio: "",
            durationSec: null,
            mimeType: rec.mimeType || "image/png",
            prompt: "",
          }));
          return { ...t, media: restored };
        }
      }

      return t;
    });
  };

  const alignModelTurnMediaCoords = (turn, modelTurnIndex) => {
    if (!turn || typeof turn !== "object") return turn;
    const tIdx = Number.isInteger(modelTurnIndex) && modelTurnIndex >= 0 ? modelTurnIndex : turn.turnIndex;
    const kindCounts = new Map();
    const nextMedia = Array.isArray(turn.media)
      ? turn.media.map((m, i) => {
          if (!m || typeof m !== "object") return m;
          const kind = inferAttKind(m);
          const seqOrd = kindCounts.get(kind) || 0;
          kindCounts.set(kind, seqOrd + 1);
          const kindOrdinal =
            Number.isInteger(Number(m.kindOrdinal)) && Number(m.kindOrdinal) >= 0
              ? Number(m.kindOrdinal)
              : seqOrd;
          return {
            ...m,
            slotKind: "media",
            ...(Number.isInteger(tIdx) && tIdx >= 0 ? { turnIndex: tIdx } : {}),
            itemIndex: i,
            kindOrdinal,
          };
        })
      : turn.media;
    return {
      ...turn,
      ...(Number.isInteger(tIdx) && tIdx >= 0 ? { turnIndex: tIdx } : {}),
      ...(nextMedia ? { media: nextMedia } : {}),
    };
  };

  const resolveMappedUpstreamTurnIndex = (ctx, displayTurnIndex) => {
    if (!migrationManager || !ctx?.cid || typeof migrationManager.resolveTurnUpstreamMapping !== "function") {
      return { upstreamTurnIndex: displayTurnIndex, mapping: null };
    }
    const mapping = migrationManager.resolveTurnUpstreamMapping(ctx.cid, displayTurnIndex);
    if (!mapping) {
      return { upstreamTurnIndex: displayTurnIndex, mapping: null };
    }
    if (!mapping.editableOnUpstream || mapping.upstreamTurnIndex === null) {
      throw createSlotError(
        409,
        "UPSTREAM_BUSY",
        "This turn is history from before the cross-slot migration and cannot be edited or regenerated in the current upstream slot"
      );
    }
    return { upstreamTurnIndex: mapping.upstreamTurnIndex, mapping };
  };

  function syncUserSlotBindingMiddleware(req, res, next) {
    try {
      const userId = String(req.user?.id ?? "").trim();
      if (!userId) {
        const siteErr = createSlotError(401, "SLOT_AUTH_EXPIRED", "Your session has expired. Please sign in again.");
        siteErr.authScope = "site";
        sendWorkspaceError(req, res, siteErr);
        return;
      }
      const fromCluster = Boolean(req.user?.fromCluster);
      if (!fromCluster && req.user?.slotSelectionRequired) {
        sendWorkspaceError(req, res, createSlotSelectionError(Boolean(req.user?.slotRevoked)));
        return;
      }
      if (dbHandle && !fromCluster) {
        const userRow = dbHandle.prepare("SELECT enabled, slot_id FROM users WHERE id = ?").get(userId);
        if (userRow) {
          if (!userRow.enabled) {
            sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "This account has been disabled by an administrator"));
            return;
          }
          if (hasUserSlotsTable(dbHandle)) {
            const sessionSlot = String(req.user?.slotId ?? "").trim();
            if (sessionSlot) {
              if (!isUserSlotAllowed(dbHandle, userId, sessionSlot)) {
                sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "This account's slot binding does not match"));
                return;
              }
            } else {
              const allowed = listUserAllowedSlots(dbHandle, userId).filter((a) => !a.isRemote && a.localSlotId);
              if (allowed.length === 1) {
                req.user.slotId = allowed[0].localSlotId;
              }
            }
          } else if (userRow.slot_id !== undefined && userRow.slot_id !== null) {
            const dbSlotId = String(userRow.slot_id).trim();
            if (req.user.slotId && dbSlotId && String(req.user.slotId).trim() !== dbSlotId) {
              sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "This account's slot binding does not match"));
              return;
            }
            req.user.slotId = dbSlotId;
          }
        }
      }
      const boundSlotId = String(req.user?.slotId ?? "").trim();
      const requestedSlotId = String(req.headers?.["x-slot-id"] || req.query?.slotId || "").trim();
      if (requestedSlotId && requestedSlotId !== boundSlotId) {
        sendWorkspaceError(
          req,
          res,
          createSlotError(403, "FORBIDDEN", "This account does not have permission to access resources in other slots")
        );
        return;
      }
      next();
    } catch (err) {
      sendWorkspaceError(req, res, err, { fallbackStatus: 403, fallbackCode: "FORBIDDEN" });
    }
  }

  // ================= /api/gemini SUB-ROUTER =================

  const geminiSubRouter = express.Router();
  geminiSubRouter.use(setWorkspaceSecurityHeaders);
  geminiSubRouter.use((req, res, next) => requireAuth(req, res, next));
  geminiSubRouter.use(syncUserSlotBindingMiddleware);
  // Removed surfaces (Images Studio / Daily Brief / Gems / Saved Info /
  // Extensions) answer 410 for everyone, admin included; handlers below
  // are unreachable. Legacy /images/:imgId/png media relay stays live.
  geminiSubRouter.use((req, res, next) => {
    const path = String(req.path || "");
    if (
      path === "/nav/images" ||
      path === "/images/generate" ||
      path === "/daily-brief" || path.startsWith("/daily-brief/") ||
      path === "/gems" || path.startsWith("/gems/") ||
      path === "/saved-info" || path.startsWith("/saved-info/") ||
      path === "/extensions" || path.startsWith("/extensions/")
    ) {
      sendWorkspaceError(req, res, createSlotError(410, "FORBIDDEN", "This feature has been removed."));
      return;
    }
    next();
  });

  // 1. Lock-free concurrent streaming routes mounted BEFORE express.json({ limit: "2mb" })
  //    (strictly bypasses slot.enqueue() and never buffers binary payloads)
  if (resolvedUploadRelay && typeof resolvedUploadRelay.handleUploadStream === "function") {
    geminiSubRouter.post("/upload/stream", (req, res) => {
      return resolvedUploadRelay.handleUploadStream(req, res);
    });
  }
  if (resolvedUploadRelay && typeof resolvedUploadRelay.handleAbortUpload === "function") {
    geminiSubRouter.delete("/upload/:uploadId", (req, res) => {
      return resolvedUploadRelay.handleAbortUpload(req, res);
    });
  }

  if (resolvedMediaRelay && typeof resolvedMediaRelay.handleMediaRequest === "function") {
    geminiSubRouter.get("/media/:token", (req, res) => resolvedMediaRelay.handleMediaRequest(req, res));
    geminiSubRouter.head("/media/:token", (req, res) => resolvedMediaRelay.handleMediaRequest(req, res));
  }
  if (resolvedMediaRelay && typeof resolvedMediaRelay.handleLegacyImageRequest === "function") {
    geminiSubRouter.get("/images/:imgId/png", (req, res) => resolvedMediaRelay.handleLegacyImageRequest(req, res));
    geminiSubRouter.head("/images/:imgId/png", (req, res) => resolvedMediaRelay.handleLegacyImageRequest(req, res));
  }

  // Server-persisted user assets (uploads + generated media): the
  // cross-device path ("delete as never"). Strictly owner / admin / valid
  // internal-share token for the asset's conversation; everyone else 403.
  // When 30-day TTL or per-user LRU evicted the .bin payload, the ~300 B
  // metadata stub enables coalesced transparent upstream re-fetch (Chat mode
  // only, zero Task toggles) and re-caching for another 30 days.
  const resolveAssetOriginRoute = (stubMeta, fallbackSlotId = "") => {
    const stubSlotId = String(stubMeta?.slotId || fallbackSlotId || "").trim();
    const stubCid = normalizeCid(stubMeta?.cid || "");
    let targetSlotId = stubSlotId;
    let targetUpstreamCid = stubCid;
    if (migrationManager && stubCid) {
      try {
        const logical = migrationManager.getLogicalConversation?.(stubCid);
        if (logical) {
          if (targetSlotId && targetSlotId === logical.activeSlotId && logical.upstreamConvId) {
            targetUpstreamCid = normalizeCid(logical.upstreamConvId);
          } else if (targetSlotId) {
            const routeMeta = migrationManager.getRouteMeta?.(logical.localConvId);
            const hop = (routeMeta?.migrationChain || []).find(
              (h) => String(h?.slotId || "") === targetSlotId && h?.upstreamConvId
            );
            if (hop?.upstreamConvId) {
              targetUpstreamCid = normalizeCid(hop.upstreamConvId);
            } else {
              const timeline = migrationManager.getCleanTimeline?.(logical.localConvId) || [];
              const matchingTurn = timeline.find(
                (t) => String(t?.sourceSlotId || "") === targetSlotId && t?.sourceUpstreamCid
              );
              if (matchingTurn?.sourceUpstreamCid) {
                targetUpstreamCid = normalizeCid(matchingTurn.sourceUpstreamCid);
              }
            }
          } else if (logical.activeSlotId) {
            targetSlotId = String(logical.activeSlotId);
            if (logical.upstreamConvId) targetUpstreamCid = normalizeCid(logical.upstreamConvId);
          }
        }
      } catch {}
    }
    return { targetSlotId, targetUpstreamCid };
  };

  const isMigratedOwnerSlotAllowed = (userId, stubMeta) => {
    if (!migrationManager || !stubMeta?.cid || !stubMeta?.slotId) return false;
    try {
      const stubCid = normalizeCid(stubMeta.cid);
      const stubSlotId = String(stubMeta.slotId).trim();
      let logical = migrationManager.getLogicalConversation?.(stubCid);
      if (!logical && dbHandle) {
        const row = dbHandle
          .prepare(
            `SELECT local_conv_id FROM slot_migration_history
              WHERE (from_slot_id = ? AND from_upstream_cid IN (?, ?))
                 OR (to_slot_id = ? AND to_upstream_cid IN (?, ?))
              LIMIT 1`
          )
          .get(stubSlotId, stubCid, `c_${stubCid}`, stubSlotId, stubCid, `c_${stubCid}`);
        if (row?.local_conv_id) {
          logical = migrationManager.getLogicalConversation?.(row.local_conv_id);
        }
      }
      if (!logical || String(logical.ownerUserId || "") !== String(userId || "")) return false;
      const routeMeta = migrationManager.getRouteMeta?.(logical.localConvId);
      const inChain = (routeMeta?.migrationChain || []).some(
        (h) => String(h?.slotId || "") === stubSlotId
      );
      if (!inChain && String(logical.activeSlotId || "") !== stubSlotId) {
        const turns = migrationManager.getCleanTimeline?.(logical.localConvId) || [];
        if (!turns.some((t) => String(t?.sourceSlotId || "") === stubSlotId)) return false;
      }
      if (dbHandle) {
        const slotRow = dbHandle.prepare("SELECT enabled FROM gemini_slots WHERE id = ?").get(stubSlotId);
        if (slotRow && !slotRow.enabled) return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  const rehydrateExpiredAsset = async (
    stubMeta,
    req,
    { shareAllowed = false, shareToken = "", signal = null } = {}
  ) => {
    const { targetSlotId, targetUpstreamCid } = resolveAssetOriginRoute(
      stubMeta,
      String(req.user?.slotId ?? "").trim()
    );
    if (!targetSlotId || !targetUpstreamCid || !stubMeta?.mediaId) {
      throw createSlotError(410, "MEDIA_TOKEN_EXPIRED", "This attachment link has expired.");
    }
    const targetRuntime = resolveSlotRuntimeById(targetSlotId);
    if (!targetRuntime) {
      throw createSlotError(503, "UPSTREAM_BUSY", "The upstream account slot is currently unavailable.");
    }
    const reqUserId = String(req.user?.id ?? "").trim();
    const convKey = `${targetSlotId}|${targetUpstreamCid}`;

    const buildDescriptorFromStub = (st) => ({
      mediaId: String(st.mediaId || ""),
      ...(st.kind ? { kind: String(st.kind).toLowerCase() } : {}),
      ...(Number.isInteger(st.turnIndex) && st.turnIndex >= 0 ? { turnIndex: st.turnIndex } : {}),
      ...(Number.isInteger(st.itemIndex) && st.itemIndex >= 0 ? { itemIndex: st.itemIndex } : {}),
      ...(Number.isInteger(st.kindOrdinal) && st.kindOrdinal >= 0 ? { kindOrdinal: st.kindOrdinal } : {}),
      ...(st.slotKind ? { slotKind: String(st.slotKind) } : {}),
      ...(st.filename ? { filename: String(st.filename) } : {}),
    });

    const isRefetchableStub = (st) =>
      Boolean(
        st &&
          st.mediaId &&
          !(String(st.source || "").toLowerCase() === "upload" && String(st.kind || "file").toLowerCase() === "file")
      );

    const runCoalescedRefresh = async ({ forceFresh = false } = {}) => {
      pruneRecentRefreshedMedia();
      if (!forceFresh) {
        const cached = recentRefreshedMediaByConv.get(convKey);
        if (cached && cached.urlsByMediaId.has(stubMeta.mediaId)) {
          return cached.urlsByMediaId;
        }
      } else {
        recentRefreshedMediaByConv.delete(convKey);
      }

      if (assetRehydrateRefreshInFlight.has(convKey)) {
        return assetRehydrateRefreshInFlight.get(convKey);
      }

      const promise = (async () => {
        const candidateStubs = [];
        const seenMid = new Set();
        const addStub = (st) => {
          if (!isRefetchableStub(st)) return;
          if (seenMid.has(st.mediaId)) return;
          seenMid.add(st.mediaId);
          candidateStubs.push(st);
        };
        addStub(stubMeta);
        // Opportunistically batch every other expired re-fetchable stub in the same
        // (slotId, cid) so a turn with multiple expired assets opens /app/<cid> once.
        const cidsToScan = Array.from(new Set([targetUpstreamCid, normalizeCid(stubMeta.cid)].filter(Boolean)));
        for (const c of cidsToScan) {
          const siblingStubs =
            resolvedAssetStore?.listStubsByConversation?.({
              cid: c,
              slotId: targetSlotId,
              ownerUserId: stubMeta.ownerUserId,
            }) || [];
          for (const st of siblingStubs) addStub(st);
        }

        const mediaDescriptors = candidateStubs.map(buildDescriptorFromStub);
        const mediaIds = mediaDescriptors.map((d) => d.mediaId);

        const refreshResult = await convApi.refreshMediaTokens(targetRuntime, {
          userId: reqUserId,
          cid: targetUpstreamCid,
          mediaIds,
          mediaDescriptors,
          actorUserId: reqUserId,
          signal,
          allowInternalSharedRead: Boolean(shareAllowed),
          shareToken: shareAllowed ? shareToken : "",
          userRole: req.user?.role || "",
          ownerUserId: stubMeta.ownerUserId,
        });

        const stubByMid = new Map(candidateStubs.map((st) => [st.mediaId, st]));
        const urlsByMediaId = new Map();
        const registryMap = getConversationMediaUrls(targetRuntime, targetUpstreamCid);
        const items = Array.isArray(refreshResult?.items) ? refreshResult.items : [];
        for (const item of items) {
          const mid = String(item?.mediaId || "").trim();
          if (!mid) continue;
          const matchingStub = stubByMid.get(mid) || (mid === stubMeta.mediaId ? stubMeta : null);
          const expectedSk = String(
            matchingStub?.slotKind || inferSlotKindFromMediaId(mid)
          ).trim();
          if (item?.slotKind && expectedSk && String(item.slotKind).trim() !== expectedSk) {
            continue;
          }
          if (item?.assetId && String(item?.streamUrl || "").startsWith("/api/gemini/assets/")) {
            urlsByMediaId.set(mid, {
              assetId: String(item.assetId),
              directAssetStreamUrl: String(item.streamUrl),
              upstreamUrl: "",
              fallbackUrl: "",
              slotKind: String(item.slotKind || expectedSk),
              filename: String(item?.filename || ""),
              mimeType: String(item?.mimeType || ""),
              kind: String(item?.kind || ""),
            });
            continue;
          }
          const reg = registryMap instanceof Map ? registryMap.get(mid) : null;
          const decoded = item?.streamUrl ? decodeMediaTokenFromStreamUrl(item.streamUrl) : null;
          const upstreamUrl = String(item?._upstreamUrl || item?.upstreamUrl || reg?.url || decoded?.url || "").trim();
          const fallbackUrl = String(item?.fallbackUrl || reg?.fallbackUrl || decoded?.fb || "").trim();
          if (!isAllowedGoogleUrl(upstreamUrl)) continue;
          urlsByMediaId.set(mid, {
            upstreamUrl,
            fallbackUrl,
            slotKind: String(item?.slotKind || expectedSk),
            filename: String(item?.filename || reg?.filename || ""),
            mimeType: String(item?.mimeType || reg?.mimeType || ""),
            kind: String(item?.kind || reg?.kind || ""),
          });
        }
        if (urlsByMediaId.size > 0) {
          recentRefreshedMediaByConv.set(convKey, { at: Date.now(), urlsByMediaId });
          pruneRecentRefreshedMedia();
          if (slotPool?.localTextCache?.enabled && registryMap && registryMap.size > 0) {
            try {
              slotPool.localTextCache.updateCachedMediaUrls?.(targetSlotId, targetUpstreamCid, registryMap);
            } catch {}
          }
        }
        return urlsByMediaId;
      })();

      assetRehydrateRefreshInFlight.set(convKey, promise);
      try {
        return await promise;
      } finally {
        assetRehydrateRefreshInFlight.delete(convKey);
      }
    };

    const doFetchAndStore = async () => {
      let urlsByMediaId;
      try {
        urlsByMediaId = await runCoalescedRefresh();
      } catch (err) {
        if (Number(err?.status) === 404 && String(stubMeta.source || "").toLowerCase() === "upload") {
          throw createSlotError(
            410,
            "ATTACHMENT_EXPIRED",
            "This uploaded attachment's 30-day server cache expired and it is no longer downloadable upstream."
          );
        }
        throw err;
      }
      let targetInfo = urlsByMediaId.get(stubMeta.mediaId);
      if (!targetInfo) {
        // Retry once if the cached batch predated this stub being added.
        urlsByMediaId = await runCoalescedRefresh({ forceFresh: true });
        targetInfo = urlsByMediaId.get(stubMeta.mediaId);
      }
      if (targetInfo?.slotKind && stubMeta.slotKind && targetInfo.slotKind !== stubMeta.slotKind) {
        targetInfo = null;
      }
      if (targetInfo?.assetId && !targetInfo?.upstreamUrl && resolvedAssetStore) {
        const liveCaptured =
          resolvedAssetStore.getMeta(targetInfo.assetId) ||
          resolvedAssetStore.getMeta(stubMeta.assetId);
        if (liveCaptured && matchesSlotKind(liveCaptured, stubMeta.slotKind || inferSlotKindFromMediaId(stubMeta.mediaId))) {
          const capturedBuf = resolvedAssetStore.readBuffer(liveCaptured);
          if (capturedBuf && capturedBuf.length > 0) {
            let finalMeta = liveCaptured;
            if (liveCaptured.assetId !== stubMeta.assetId) {
              const rebound = resolvedAssetStore.put({
                assetId: stubMeta.assetId,
                ownerUserId: stubMeta.ownerUserId,
                slotId: targetSlotId,
                cid: stubMeta.cid || targetUpstreamCid,
                turnIndex: stubMeta.turnIndex,
                itemIndex: stubMeta.itemIndex,
                kindOrdinal: stubMeta.kindOrdinal,
                slotKind: stubMeta.slotKind,
                mediaId: stubMeta.mediaId,
                filename: stubMeta.filename || liveCaptured.filename || targetInfo.filename,
                mimeType: liveCaptured.mimeType || targetInfo.mimeType || stubMeta.mimeType,
                kind: stubMeta.kind || liveCaptured.kind || targetInfo.kind || "image",
                source: stubMeta.source || "generated-media",
                buffer: capturedBuf,
              });
              if (rebound) finalMeta = rebound;
            }
            return { meta: finalMeta, buffer: capturedBuf, cached: false };
          }
        }
      }
      if (!targetInfo?.upstreamUrl) {
        if (String(stubMeta.source || "").toLowerCase() === "upload") {
          throw createSlotError(
            410,
            "ATTACHMENT_EXPIRED",
            "This uploaded attachment's 30-day server cache expired and it is no longer downloadable upstream."
          );
        }
        throw createSlotError(410, "MEDIA_TOKEN_EXPIRED", "Media token expired. Fetching it again…");
      }

      const fetched = await fetchUpstreamAssetBytes(targetRuntime, targetInfo.upstreamUrl, {
        fallbackUrl: targetInfo.fallbackUrl,
        signal,
        maxBytes: resolvedAssetStore?.maxFileBytes || 50 * 1024 * 1024,
        kind: targetInfo.kind || stubMeta.kind || "image",
        expectedMime: targetInfo.mimeType || stubMeta.mimeType || "",
      });

      const storedMeta = resolvedAssetStore.put({
        assetId: stubMeta.assetId,
        ownerUserId: stubMeta.ownerUserId,
        slotId: targetSlotId,
        cid: stubMeta.cid || targetUpstreamCid,
        turnIndex: stubMeta.turnIndex,
        itemIndex: stubMeta.itemIndex,
        kindOrdinal: stubMeta.kindOrdinal,
        slotKind: stubMeta.slotKind,
        mediaId: stubMeta.mediaId,
        filename: stubMeta.filename || targetInfo.filename,
        mimeType: fetched.mimeType || targetInfo.mimeType || stubMeta.mimeType,
        kind: stubMeta.kind || targetInfo.kind || "image",
        source: stubMeta.source || "generated-media",
        buffer: fetched.buffer,
      });

      return {
        meta: storedMeta || { ...stubMeta, mimeType: fetched.mimeType || stubMeta.mimeType, size: fetched.buffer.length, hasBytes: true },
        buffer: fetched.buffer,
        cached: false,
      };
    };

    if (typeof resolvedAssetStore?.ensureBytes === "function") {
      return await resolvedAssetStore.ensureBytes(stubMeta.assetId, doFetchAndStore);
    }
    return await doFetchAndStore();
  };

  const handleAssetRequest = async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const userId = String(req.user?.id ?? "").trim();
      if (!userId) {
        sendWorkspaceError(req, res, createSlotError(401, "SLOT_AUTH_EXPIRED", "Your session has expired. Please sign in again."));
        return;
      }
      const assetId = String(req.params?.assetId || "").trim();
      const liveMeta = resolvedAssetStore?.getMeta?.(assetId) || null;
      const stubMeta = liveMeta ? null : resolvedAssetStore?.getStubMeta?.(assetId) || null;
      const meta = liveMeta || stubMeta;
      if (!meta) {
        res.setHeader("X-Media-Token-Expired", "1");
        sendWorkspaceError(req, res, createSlotError(410, "MEDIA_TOKEN_EXPIRED", "This attachment link has expired. Refreshing it…"));
        return;
      }
      const isOwner = meta.ownerUserId === userId;
      const activeSlotId = String(req.user?.slotId ?? "").trim();
      const sameSlot = !meta.slotId || !activeSlotId || meta.slotId === activeSlotId;
      const shareToken = String(req.query?.shareToken || req.headers?.["x-share-token"] || "").trim();
      let shareAllowed = false;
      if (((!isOwner && !isAdminUser(req.user)) || !sameSlot) && meta.cid) {
        if (shareToken && typeof slotPool.isInternallyShared === "function") {
          shareAllowed = Boolean(
            slotPool.isInternallyShared(meta.cid, meta.slotId || "", shareToken)
          );
        }
      }
      if (!isOwner && !isAdminUser(req.user) && !shareAllowed) {
        sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "Cross-user media access is not allowed"));
        return;
      }
      // Account history: owner (or admin) may fetch attachments from any
      // enabled slot they are allowed on (or a committed migration hop of
      // their own conversation), whatever slot is active.
      const ownerHistoryAllowed = Boolean(
        meta.slotId &&
          (isAdminUser(req.user) ||
            (isOwner &&
              (enabledAllowedLocalSlotIds(userId, activeSlotId).includes(meta.slotId) ||
                isMigratedOwnerSlotAllowed(userId, meta))))
      );
      if (!sameSlot && !shareAllowed && !ownerHistoryAllowed) {
        sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "Cross-slot media access is not allowed"));
        return;
      }
      if (meta.cid && isDeletedAnySlot(meta.cid)) {
        try { resolvedAssetStore?.purgeConversation?.({ cid: meta.cid }); } catch {}
        sendWorkspaceError(req, res, createSlotError(404, "NOT_FOUND", "This chat has been deleted"));
        return;
      }
      const download = ["1", "true"].includes(String(req.query?.download || ""));
      if (meta.hasBytes !== false) {
        const buffer = resolvedAssetStore.readBuffer(meta);
        if (buffer) {
          serveUserAsset(req, res, meta, buffer, { download });
          return;
        }
      }

      const activeStub = resolvedAssetStore?.getStubMeta?.(assetId) || meta;
      const isNonRefetchableUpload =
        String(activeStub.source || "").toLowerCase() === "upload" &&
        String(activeStub.kind || "file").toLowerCase() === "file";
      if (isNonRefetchableUpload) {
        sendWorkspaceError(
          req,
          res,
          createSlotError(
            410,
            "ATTACHMENT_EXPIRED",
            "This uploaded document's 30-day server cache expired and official Gemini does not retain downloadable document copies."
          )
        );
        return;
      }

      const rehydrated = await rehydrateExpiredAsset(activeStub, req, {
        shareAllowed,
        shareToken,
        signal: tracker.signal,
      });
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      if (!rehydrated?.buffer?.length) {
        res.setHeader("X-Media-Token-Expired", "1");
        sendWorkspaceError(req, res, createSlotError(410, "MEDIA_TOKEN_EXPIRED", "This attachment link has expired."));
        return;
      }
      serveUserAsset(req, res, rehydrated.meta || activeStub, rehydrated.buffer, { download });
    } catch (err) {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        if (String(err?.code || "") === "MEDIA_TOKEN_EXPIRED") {
          try { res.setHeader("X-Media-Token-Expired", "1"); } catch {}
        }
        sendWorkspaceError(req, res, err);
      }
    } finally {
      tracker.cleanup();
    }
  };
  geminiSubRouter.get("/assets/:assetId", handleAssetRequest);
  geminiSubRouter.head("/assets/:assetId", handleAssetRequest);

  // sendBeacon release posts JSON as text/plain (no CORS preflight on
  // pagehide); parse only that route as text, handler JSON-parses it.
  geminiSubRouter.use(
    "/task/release",
    express.text({ type: ["text/plain"], limit: "16kb" }),
  );
  // 2. Route-scoped JSON parser (2mb limit; skips if outer app already parsed body)
  const jsonParser = express.json({ limit: "2mb" });
  geminiSubRouter.use((req, res, next) => {
    if (req._body) return next();
    return jsonParser(req, res, next);
  });
  geminiSubRouter.use((err, req, res, next) => {
    if (!err) return next();
    if (err.type === "entity.parse.failed" || err instanceof SyntaxError) {
      sendWorkspaceError(req, res, createSlotError(400, "FORBIDDEN", "Invalid JSON request body"));
      return;
    }
    if (err.type === "entity.too.large") {
      sendWorkspaceError(req, res, createSlotError(413, "UNSUPPORTED_FILE", "Request body exceeds the 2MB limit. Please use the streaming upload endpoint."));
      return;
    }
    next(err);
  });

  // ================= PER-USER REAL-TIME MULTI-DEVICE SYNC BUS (SSE) =================
  const userEventClients = new Map();

  function emitUserWorkspaceEvent(userId, payload = {}) {
    const uid = String(userId || "").trim();
    if (!uid) return;
    const set = userEventClients.get(uid);
    if (!set || set.size === 0) return;
    const frame = `event: workspace_sync\ndata: ${JSON.stringify({ ts: Date.now(), ...payload })}\n\n`;
    for (const client of Array.from(set)) {
      try {
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.write(frame);
        } else {
          client.close();
        }
      } catch {
        client.close();
      }
    }
  }

  geminiSubRouter.get("/events", (req, res) => {
    try {
      const { userId } = resolveIsolatedSlotContext(req, { allowDuringLogin: true });
      const uid = String(userId || "").trim();
      if (!uid) {
        sendWorkspaceError(req, res, createSlotError(401, "UNAUTHORIZED", "Please sign in first"));
        return;
      }
      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);

      let closed = false;
      let timer = null;
      const client = {
        res,
        close() {
          if (closed) return;
          closed = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          const set = userEventClients.get(uid);
          if (set) {
            set.delete(client);
            if (set.size === 0) userEventClients.delete(uid);
          }
          try {
            if (!res.writableEnded) res.end();
          } catch {}
        },
      };

      if (!userEventClients.has(uid)) {
        userEventClients.set(uid, new Set());
      }
      userEventClients.get(uid).add(client);

      timer = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed) {
          client.close();
          return;
        }
        try {
          res.write(": ping\n\n");
        } catch {
          client.close();
        }
      }, 20_000);
      timer.unref?.();

      req.on("close", () => client.close());
      res.on("close", () => client.close());
      res.on("error", () => client.close());
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  // ================= STATUS & MODELS =================

  geminiSubRouter.get("/status", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const { userId, slotId, runtime } = resolveIsolatedSlotContext(req, { allowDuringLogin: true });
      const force = req.query?.force === "1" || req.query?.force === "true";
      const status = await slotPool.getSlotStatus(slotId, { force, signal: tracker.signal });
      const { googleAvatarUpstreamUrl, ...rawSafeStatus } = status || {};
      const safeStatus = { ...rawSafeStatus };
      if (!isAdminUser(req.user)) {
        // Never expose the shared Google account identity to platform users.
        delete safeStatus.googleAccount;
        delete safeStatus.googleDisplayName;
        delete safeStatus.googleEmail;
        safeStatus.name = slotNickname(safeStatus.name, slotId);
        safeStatus.slotName = safeStatus.name;
        safeStatus.description = "";
        if (safeStatus.health && typeof safeStatus.health === "object") {
          safeStatus.health = { ...safeStatus.health };
          delete safeStatus.health.googleAccount;
          delete safeStatus.health.googleDisplayName;
          delete safeStatus.health.googleEmail;
        }
      }
      let googleAvatarStreamUrl = "";
      if (isAdminUser(req.user) && googleAvatarUpstreamUrl && typeof runtime?.signMediaToken === "function") {
        try {
          const signed = runtime.signMediaToken(userId, {
            slotId,
            url: googleAvatarUpstreamUrl,
            kind: "image",
            filename: "avatar.jpg",
            mimeType: "image/jpeg",
          });
          googleAvatarStreamUrl =
            typeof signed === "string" ? signed : String(signed?.streamUrl || "");
        } catch {}
      }
      const taskAccess = taskAccessFor(req, slotId, runtime, status?.taskModeAvailable);
      safeStatus.taskModeAvailable = taskAccess.taskModeAvailable;
      safeStatus.taskModeNegative = taskAccess.taskModeNegative;
      if (safeStatus.health && typeof safeStatus.health === "object") {
        safeStatus.health.taskModeAvailable = taskAccess.taskModeAvailable;
        safeStatus.health.taskModeNegative = taskAccess.taskModeNegative;
      }
      res.json({
        ok: true,
        slotId,
        ...safeStatus,
        taskModeAvailable: taskAccess.taskModeAvailable,
        taskModeNegative: taskAccess.taskModeNegative,
        taskTakeoverAvailable: taskAccess.taskTakeoverAvailable,
        taskModePolicy: taskAccess.taskModePolicy,
        taskTakeoverPolicy: taskAccess.taskTakeoverPolicy,
        platformUser: { id: userId, username: req.user?.username || "", role: req.user?.role || "user" },
        isSharedSlot: isSharedSlotFor(slotId),
        ...(googleAvatarStreamUrl ? { googleAvatarStreamUrl } : {}),
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.get("/quota", async (req, res) => {
    try {
      const { slotId, runtime } = resolveIsolatedSlotContext(req, { allowDuringLogin: true });
      const quota = runtime?.getQuota ? await runtime.getQuota({ refresh: req.query?.refresh === "1" }) : null;
      const { source, ...pub } = quota || {};
      res.json({
        ok: true,
        slotId,
        quota: isAdminUser(req.user) ? quota : pub,
        accountTier: normalizeAccountTier(runtime?.getAccountTier?.() || ""),
        serverNow: Date.now(),
      });
    } catch (err) { sendWorkspaceError(req, res, err); }
  });
  geminiSubRouter.get("/models", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const { slotId, runtime } = resolveIsolatedSlotContext(req, { allowDuringLogin: true });
      const force = req.query?.force === "1" || req.query?.force === "true";
      const data = await slotPool.getSlotModels(slotId, { force, signal: tracker.signal });
      if (!isAdminUser(req.user) && data && typeof data === "object") {
        if ("name" in data) data.name = slotNickname(data.name, slotId);
        delete data.googleAccount; delete data.googleDisplayName; delete data.googleEmail;
      }
      const taskAccess = taskAccessFor(req, slotId, runtime, data?.taskModeAvailable);
      res.json({
        ok: true,
        slotId,
        ...data,
        taskModeAvailable: taskAccess.taskModeAvailable,
        taskModeNegative: taskAccess.taskModeNegative,
        taskTakeoverAvailable: taskAccess.taskTakeoverAvailable,
        taskModePolicy: taskAccess.taskModePolicy,
        taskTakeoverPolicy: taskAccess.taskTakeoverPolicy,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  // ================= TASK MODE / COMPUTER PANEL =================
  // Read-only viewing and takeover are separate grants. Ownership is the
  // same isolated-slot check as every conversation route; internal
  // shared-read links never grant task viewing or control.
  const resolveTaskContext = (req, rawCid, { requireTakeover = false } = {}) => {
    const cid = normalizeCid(rawCid);
    if (!cid) throw createSlotError(400, "FORBIDDEN", "Missing conversation id");
    const ctx = resolveIsolatedSlotContext(req, { cid });
    if (ctx.isSharedRead) {
      throw createSlotError(403, "FORBIDDEN", "Shared read-only access cannot open the task computer.");
    }
    const access = taskAccessFor(req, ctx.slotId, ctx.runtime);
    const upstreamCid = resolveUpstreamCid(ctx) || cid;
    if (
      !access.policyAllowed ||
      (!access.detectedCapability && access.taskModePolicy !== "enabled" && !isKnownTaskConversation(ctx, upstreamCid))
    ) {
      throw createSlotError(403, "FORBIDDEN", "Task mode is not available for your account on this slot.");
    }
    if (requireTakeover && !access.takeoverPolicyAllowed) {
      throw createSlotError(
        403,
        "SHARED_SLOT_ADMIN_ONLY",
        access.isSharedSlot
          ? "Taking over the task computer on a shared slot is administrator-only. You can watch read-only."
          : "Taking over the task computer is not enabled for your account on this slot.",
      );
    }
    return { ctx, cid: resolveUpstreamCid(ctx) || cid, access };
  };
  const parseTaskBody = (req) => {
    if (typeof req.body === "string") {
      try { return JSON.parse(req.body || "{}"); } catch { return {}; }
    }
    return req.body && typeof req.body === "object" ? req.body : {};
  };

  geminiSubRouter.get("/task/stream", async (req, res) => {
    try {
      const { ctx, cid, access } = resolveTaskContext(req, req.query?.cid);
      await taskBrowserController.attachStream(ctx.runtime, req, res, {
        userId: ctx.userId,
        cid,
        readOnly: !access.taskTakeoverAvailable,
        canTakeover: access.taskTakeoverAvailable,
      });
    } catch (err) {
      if (!res.headersSent) sendWorkspaceError(req, res, err);
      else { try { res.end(); } catch {} }
    }
  });

  geminiSubRouter.post("/task/takeover", async (req, res) => {
    try {
      const body = parseTaskBody(req);
      const { ctx, cid } = resolveTaskContext(req, body.cid, { requireTakeover: true });
      const out = await taskBrowserController.takeover(ctx.runtime, { userId: ctx.userId, cid });
      res.json({ ok: true, cid, ...out });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.post("/task/release", async (req, res) => {
    try {
      const body = parseTaskBody(req);
      const reason = String(body.reason || "released").slice(0, 64);
      const { ctx, cid } = resolveTaskContext(req, body.cid);
      const out = await taskBrowserController.release(ctx.runtime, {
        userId: ctx.userId,
        cid,
        reason,
        force: isAdminUser(req.user) && body.force === true,
      });
      // After hand-back, resume watching the conversation stream when
      // upstream is still generating or the task plan is not yet complete.
      let watch = null;
      let watchRequestId = "";
      if (reason !== "conversation_switch" && reason !== "conversation_changed" && reason !== "slot_suspended") {
        try {
          const page = ctx.runtime?.findOpenPageForCid?.(cid) || ctx.runtime?.page || null;
          if (page && typeof inspectActiveGenerationOnPage === "function") {
            const info = await inspectActiveGenerationOnPage(page).catch(() => null);
            if (info) {
              const planRunning = Boolean(
                info.planStatusText && !/^(?:complete|已完成|完成)$/i.test(String(info.planStatusText).trim()),
              );
              if (info.isUpstreamGenerating || planRunning) {
                watchRequestId = startResumedWatchJob(
                  { ...ctx, cid },
                  { initialSurface: info, mode: "task" },
                );
              }
              watch = {
                isUpstreamGenerating: Boolean(info.isUpstreamGenerating || planRunning),
                planStatusText: info.planStatusText || "",
                ...(watchRequestId ? { watchRequestId } : {}),
              };
            }
          }
        } catch {}
      }
      res.json({
        ok: true,
        cid,
        ...out,
        ...(watchRequestId ? { watchRequestId } : {}),
        ...(watch ? { watch } : {}),
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.post("/conversations/:cid/watch", async (req, res) => {
    try {
      const ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const upstreamCid = resolveUpstreamCid(ctx) || ctx.cid;
      const page =
        (typeof ctx.runtime?.findOpenPageForCid === "function" ? ctx.runtime.findOpenPageForCid(upstreamCid) : null) ||
        (typeof ctx.runtime?.getPageForCid === "function" ? ctx.runtime.getPageForCid(upstreamCid) : null) ||
        ctx.runtime?.page ||
        null;
      const info =
        page && typeof inspectActiveGenerationOnPage === "function"
          ? await inspectActiveGenerationOnPage(page).catch(() => null)
          : null;
      const planRunning = Boolean(
        info?.planStatusText && !/^(?:complete|已完成|完成)$/i.test(String(info.planStatusText).trim()),
      );
      if (!info?.activitySig || (!info.isUpstreamGenerating && !planRunning)) {
        res.json({ ok: true, cid: ctx.cid, watchRequestId: "", isUpstreamGenerating: false });
        return;
      }
      const watchRequestId = startResumedWatchJob(
        { ...ctx, cid: upstreamCid },
        {
          initialSurface: info,
          mode: isKnownTaskConversation(ctx, upstreamCid) || planRunning ? "task" : "chat",
        },
      );
      res.json({
        ok: true,
        cid: ctx.cid,
        watchRequestId,
        isUpstreamGenerating: Boolean(info.isUpstreamGenerating || planRunning),
        planStatusText: info.planStatusText || "",
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.post("/task/input", async (req, res) => {
    try {
      const body = parseTaskBody(req);
      const { ctx, cid } = resolveTaskContext(req, body.cid, { requireTakeover: true });
      const input = body.input && typeof body.input === "object" ? body.input : body;
      const out = await taskBrowserController.forwardInput(ctx.runtime, {
        userId: ctx.userId,
        cid,
        input,
      });
      res.json({ ok: true, cid, ...out });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  // ================= M03 CONVERSATIONS, TEMP CHAT & MEDIA REFRESH =================

  geminiSubRouter.get("/conversations", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const { userId, slotId, runtime } = ctx;
      const cursor = String(req.query?.cursor ?? "").trim();
      const limit = req.query?.limit !== undefined ? Number(req.query.limit) : undefined;
      const q = String(req.query?.q ?? req.query?.query ?? "").trim();
      const force = req.query?.force === "1" || req.query?.force === "true" || req.query?.refresh === "1";
      const localCache = slotPool?.localTextCache?.enabled ? slotPool.localTextCache : null;
      const isAdmin = isAdminUser(req.user);
      const scope = String(req.query?.scope || "").trim().toLowerCase();
      const ownerFilterUserId = !isAdmin ? ""
        : scope === "mine" ? userId
        : String(req.query?.ownerUserId || req.query?.owner || "").trim();
      const offset = /^\d+$/.test(cursor) ? Number(cursor) : 0;
      const dbBacked = typeof slotPool.listConversationsFromDb === "function" && slotPool.strictCidIsolation !== false;
      // Account history: own chats from all enabled allowed slots.
      // Admin all/unowned scope stays on the active slot (unassigned
      // merge is active-slot upstream); admin "mine" is account history.
      const historySlotIds = (!isAdmin || scope === "mine") && !req.user?.fromCluster
        ? enabledAllowedLocalSlotIds(userId, slotId)
        : [slotId];

      let result = null;
      let enrichByCid = new Map();
      // When a fresh upstream list was fetched, admin "unassigned" items may
      // ONLY come from that fresh list — never from the stale cached list.
      let freshCidSet = null;
      let listSyncedAt = 0;
      let dbHasMoreBeyond = false;
      const collectEnrichment = (list, { overwrite = false, syncedAt = 0 } = {}) => {
        const stamp = Number(syncedAt) || Number(list?.syncedAt) || 0;
        if (stamp > listSyncedAt) listSyncedAt = stamp;
        for (const arr of [list?.pinnedItems || [], list?.items || []]) {
          let chatRank = 0;
          for (const it of (Array.isArray(arr) ? arr : [])) {
            const c = normalizeCid(it?.cid || it?.id);
            if (!c) continue;
            const isTask = isTaskConversationItem(it);
            if (isTask) {
              if (overwrite || !enrichByCid.has(c)) {
                enrichByCid.set(c, {
                  ...it,
                  mode: "task",
                  hasTask: true,
                  upstreamRank: null,
                  upstreamRankSyncedAt: 0,
                  url: `https://gemini.google.com/agent/${c}`,
                });
              }
              continue;
            }
            const rankIdx = chatRank++;
            if (overwrite || !enrichByCid.has(c)) {
              enrichByCid.set(c, {
                ...it,
                upstreamRank: rankIdx,
                upstreamRankSyncedAt: stamp || Number(it?.upstreamRankSyncedAt) || 0,
              });
            }
          }
        }
        for (const tIt of (Array.isArray(list?.taskItems) ? list.taskItems : [])) {
          const c = normalizeCid(tIt?.cid || tIt?.id);
          if (c && (overwrite || !enrichByCid.has(c))) {
            enrichByCid.set(c, {
              ...tIt,
              mode: "task",
              hasTask: true,
              upstreamRank: null,
              upstreamRankSyncedAt: 0,
              url: `https://gemini.google.com/agent/${c}`,
            });
          }
        }
      };
      if (localCache) collectEnrichment(localCache.getConversationList(slotId));

      if (dbBacked) {
        // Optional upstream reconciliation: titles/pinned for KNOWN rows only;
        // membership never comes from the slot-wide upstream list.
        if (force || !useProdListSwr) {
          try {
            const fresh = await convApi.listConversations(runtime, {
              cursor: "", limit: Math.max(limit || 40, 40), q: "", query: "", force, signal: tracker.signal,
            });
            if (fresh && Array.isArray(fresh.items)) {
              const freshAll = [...fresh.items, ...(fresh.pinnedItems || []), ...(fresh.taskItems || [])];
              freshCidSet = new Set(
                freshAll
                  .map((it) => normalizeCid(it?.cid || it?.id)).filter(Boolean)
              );
              const syncedAt = Date.now();
              collectEnrichment(fresh, { overwrite: true, syncedAt });
              if (!q) localCache?.saveConversationList(slotId, fresh);
              for (const it of freshAll) {
                const isTask = isTaskConversationItem(it);
                slotPool.updateConversationMeta?.(slotId, it?.cid, {
                  title: it?.title || null,
                  isPinned: Boolean(it?.pinned),
                  preserveOrder: true,
                  ...(isTask ? { mode: "task" } : {}),
                });
              }
              slotPool.syncUpstreamRanks?.(slotId, fresh, { syncedAt });
            }
          } catch (err) {
            if (!useProdListSwr) throw err;
            freshCidSet = null; // upstream failed: cached list is the fallback
          }
        }
        // Fetch enough rows that merged unassigned/logical/active rows
        // cannot starve the page: slicing happens after the final
        // rank sort below, never on corrupted timestamps beforehand.
        const pageLimit = Math.min(200, Math.max(1, limit || 40));
        result = slotPool.listConversationsFromDb({
          slotId, slotIds: historySlotIds, userId, isAdmin, ownerFilterUserId, query: q,
          pinnedOnly: req.query?.pinnedOnly === "1" || req.query?.pinnedOnly === "true",
          limit: Math.min(500, offset + pageLimit + 250), offset: 0,
        }) || { items: [], pinnedItems: [], hasMore: false, nextCursor: null };
        dbHasMoreBeyond = Boolean(result.hasMore);
        const enrich = (it) => {
          // Upstream enrichment is active-slot only; never title/rank a
          // cross-slot row from a same-cid active-slot entry.
          const src = (!it.originSlotId || it.originSlotId === slotId)
            ? enrichByCid.get(normalizeCid(it.cid)) : null;
          const betterTitle = src && !isGenericConversationTitle(src.title) ? src.title : it.title;
          const isTask = isTaskConversationItem(it) || isTaskConversationItem(src);
          const cleanCid = normalizeCid(it.cid || it.id);
          return {
            ...it,
            title: betterTitle,
            mode: isTask ? "task" : normalizeChatMode(it.mode),
            hasTask: isTask,
            upstreamRank: isTask ? null : (it.upstreamRank ?? src?.upstreamRank ?? null),
            upstreamRankSyncedAt: isTask
              ? 0
              : Math.max(Number(it.upstreamRankSyncedAt) || 0, Number(src?.upstreamRankSyncedAt) || 0),
            url: isTask
              ? `https://gemini.google.com/agent/${cleanCid}`
              : (it.url || `https://gemini.google.com/app/${cleanCid}`),
          };
        };
        result = { ...result, items: result.items.map(enrich), pinnedItems: result.pinnedItems.map(enrich) };
        if (isAdmin && (!ownerFilterUserId || ownerFilterUserId === "__unowned__")) {
          // Unassigned chats (never proven to belong to a platform user)
          // are admin-visible only: merge upstream/cache-known cids with no
          // ownership row. Platform users (ERA included) never get these.
          const known = new Set([...result.items, ...result.pinnedItems].map((i) => normalizeCid(i.cid)));
          const unassigned = [];
          for (const src of enrichByCid.values()) {
            const c = normalizeCid(src?.cid || src?.id);
            if (!c || known.has(c) || isDeletedOnSlot(slotId, c) || isDeletedAnySlot(c)) continue;
            if (freshCidSet && !freshCidSet.has(c)) continue; // stale cache ghost
            if (slotPool.getConversationOwner?.(c, slotId)) continue;
            const title = String(src?.title || "").trim() || "New chat";
            if (q && !title.toLowerCase().includes(q.toLowerCase())) continue;
            const isTask = isTaskConversationItem(src);
            unassigned.push({
              cid: c, id: c, title,
              pinned: Boolean(src?.pinned || src?.isPinned), isPinned: Boolean(src?.pinned || src?.isPinned),
              updatedAt: Number(src?.updatedAt || src?.last_message_at || src?.updated_at) || 0,
              upstreamRank: !isTask && Number.isInteger(src?.upstreamRank) ? src.upstreamRank : null,
              upstreamRankSyncedAt: isTask ? 0 : (Number(src?.upstreamRankSyncedAt) || listSyncedAt),
              mode: isTask ? "task" : "chat",
              hasTask: isTask,
              originSlotId: slotId,
              snippet: "", localConvId: "",
              url: isTask ? `https://gemini.google.com/agent/${c}` : `https://gemini.google.com/app/${c}`,
              isTemp: false, isGenerating: false,
              ownerUserId: "", ownerUsername: "", unassigned: true,
            });
          }
          if (ownerFilterUserId === "__unowned__") {
            result = { ...result, items: unassigned.filter((i) => !i.pinned),
                       pinnedItems: unassigned.filter((i) => i.pinned) };
          } else if (unassigned.length) {
            result = { ...result,
              items: [...result.items, ...unassigned.filter((i) => !i.pinned)],
              pinnedItems: [...result.pinnedItems, ...unassigned.filter((i) => i.pinned)] };
          }
        }
      } else {
        result = await convApi.listConversations(runtime, {
          cursor, limit, q, query: q, force, signal: tracker.signal,
        });
        if (!cursor && !q && result && Array.isArray(result.items)) {
          localCache?.saveConversationList(slotId, result);
          const syncedAt = Date.now();
          collectEnrichment(result, { overwrite: true, syncedAt });
          slotPool.syncUpstreamRanks?.(slotId, result, { syncedAt });
        }
      }

      const enforceCidFilter =
        typeof slotPool.listUserConversationIds === "function" && slotPool.strictCidIsolation !== false;
      const ownedCids = enforceCidFilter
        ? (dbBacked && isAdmin
            ? [...(result.pinnedItems || []), ...(result.items || [])].map((i) => normalizeCid(i.cid)).filter(Boolean)
            : slotPool.listUserConversationIds(userId, historySlotIds))
        : [];
      const ownedSet = dbBacked ? null
        : enforceCidFilter ? new Set(ownedCids.map((c) => normalizeCid(c)).filter(Boolean)) : null;

      const rawItems = Array.isArray(result?.items) ? result.items : [];
      const rawPinned = Array.isArray(result?.pinnedItems) ? result.pinnedItems : [];
      const healTitle = (it) => {
        if (!it || typeof it !== "object") return it;
        const cid = normalizeCid(it.cid || it.id);
        const curTitle = String(it.title || "").trim();
        let nextTitle = curTitle;
        if (isGenericConversationTitle(curTitle) && localCache) {
          const better = localCache.resolveBetterTitle(it.originSlotId || slotId, cid, curTitle);
          if (better && better !== curTitle) {
            nextTitle = better;
          }
        }
        // Always return a shallow clone so downstream overlays NEVER mutate slotListSwrCache in place!
        return { ...it, title: nextTitle, isGenerating: false };
      };

      const filteredItems = (
        ownedSet ? rawItems.filter((it) => ownedSet.has(normalizeCid(it?.cid))) : rawItems
      ).map(healTitle);
      const filteredPinned = (
        ownedSet ? rawPinned.filter((it) => ownedSet.has(normalizeCid(it?.cid))) : rawPinned
      ).map(healTitle);

      // Build resolvedJobs mapping (requestId -> real cid) for recent user jobs so frontend deterministically
      // upgrades any optimistic __pending__<requestId> rows even if user switched away before data.cid arrived!
      const resolvedJobs = [];
      const userSlotJobs = Array.from(streamJobs.values())
        .filter((j) => !j.isTemporary && !j.deleted && j.userId === userId && historySlotIds.includes(j.slotId) &&
                       !isDeletedOnSlot(j.slotId, j.cid) && !isDeletedAnySlot(j.cid) &&
                       !isDeletedAnySlot(j.localConvId))
        .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));

      for (const job of userSlotJobs) {
        const jobCid = normalizeCid(job.cid);
        if (jobCid) {
          resolvedJobs.push({
            requestId: job.requestId,
            cid: jobCid,
            done: Boolean(job.done),
            stopping: Boolean(job.stopping),
            isGenerating: !job.done && !job.stopping,
            title: job.provisionalTitle || "New chat",
            mode: job.mode || "chat",
            model: job.model || "",
            originSlotId: job.slotId,
          });
        }
      }

      // Merge any currently running background jobs for this user/slot so refreshing or switching
      // immediately displays active Chat / Task / Image conversations (including pre-cid pending jobs!)
      if (!q && (dbBacked || !cursor)) {
        const activeJobs = userSlotJobs.filter((j) => !j.done && !j.stopping);
        for (const job of activeJobs) {
          const jobCid = normalizeCid(job.cid);
          if (!jobCid) {
            const pendingId = `__pending__${job.requestId}`;
            if (!filteredItems.some((i) => i?.cid === pendingId)) {
              filteredItems.unshift({
                cid: pendingId,
                id: pendingId,
                title: job.provisionalTitle || "New chat",
                pinned: false,
                updatedAt: job.startedAt || Date.now(),
                url: "",
                isTemp: false,
                isPending: true,
                isGenerating: true,
                activeRequestId: job.requestId,
                mode: job.mode || "chat",
                hasTask: normalizeChatMode(job.mode) === "task",
                model: job.model || "",
                originSlotId: job.slotId,
              });
            }
            continue;
          }
          const pinnedIdx = filteredPinned.findIndex((p) => normalizeCid(p?.cid) === jobCid);
          if (pinnedIdx >= 0) {
            const existingPin = filteredPinned[pinnedIdx];
            const pinIsTask = isTaskConversationItem(existingPin) || normalizeChatMode(job.mode) === "task";
            filteredPinned[pinnedIdx] = {
              ...existingPin,
              isGenerating: true,
              activeRequestId: job.requestId,
              ...(pinIsTask ? { mode: "task", hasTask: true, upstreamRank: null, upstreamRankSyncedAt: 0 } : {}),
            };
            continue;
          }
          const idx = filteredItems.findIndex((i) => normalizeCid(i?.cid) === jobCid);
          if (idx >= 0) {
            const existing = filteredItems[idx];
            const itemIsTask = isTaskConversationItem(existing) || normalizeChatMode(job.mode) === "task";
            filteredItems[idx] = {
              ...existing,
              title: isGenericConversationTitle(existing.title)
                ? job.provisionalTitle || existing.title
                : existing.title,
              isGenerating: true,
              activeRequestId: job.requestId,
              ...(itemIsTask ? { mode: "task", hasTask: true, upstreamRank: null, upstreamRankSyncedAt: 0 } : {}),
            };
          } else {
            const jobIsTask = normalizeChatMode(job.mode) === "task";
            filteredItems.unshift({
              cid: jobCid,
              id: jobCid,
              title: job.provisionalTitle || "New chat",
              pinned: false,
              updatedAt: job.startedAt || Date.now(),
              url: jobIsTask
                ? `https://gemini.google.com/agent/${jobCid}`
                : `https://gemini.google.com/app/${jobCid}`,
              isTemp: false,
              isGenerating: true,
              activeRequestId: job.requestId,
              mode: jobIsTask ? "task" : (job.mode || "chat"),
              hasTask: jobIsTask,
              model: job.model || "",
              originSlotId: job.slotId,
            });
          }
        }
      }

      // Merge logical conversations (account history: all allowed slots,
      // plus orphans not in user's allow-list on default slot)
      if (migrationManager && (dbBacked || !cursor)) {
        const fromCluster = Boolean(req.user?.fromCluster);
        const allLogical = migrationManager.listLogicalConversationsForUser(userId);
        const logicalList = allLogical.filter((lc) =>
          isLogicalVisibleOnSlot(lc, userId, slotId, { fromCluster })
        );
        const byLocalId = new Map();
        const byUpstreamOnOriginSlot = new Map();
        for (const lc of logicalList) {
          byLocalId.set(lc.localConvId, lc);
          if (lc.activeSlotId && lc.upstreamConvId) {
            byUpstreamOnOriginSlot.set(`${lc.activeSlotId}|${lc.upstreamConvId}`, lc);
          }
        }

        const seenLogicalIds = new Set();
        const enrichWithLogical = (list) => {
          const out = [];
          for (const it of list) {
            const rawCid = normalizeCid(it?.cid || it?.id);
            // Prefer origin-slot upstream match so A -> B -> A migrations
            // dedupe onto the latest generation, cross-slot rows included.
            const lc = byUpstreamOnOriginSlot.get(`${it.originSlotId || slotId}|${rawCid}`) ||
              byLocalId.get(rawCid) || null;
            if (lc) {
              if (seenLogicalIds.has(lc.localConvId)) continue;
              seenLogicalIds.add(lc.localConvId);
              const mergedMode =
                isTaskConversationItem(it) || normalizeChatMode(lc.mode) === "task"
                  ? "task"
                  : normalizeChatMode(lc.mode || it.mode);
              const isTask = mergedMode === "task";
              const mergedUpdatedAt =
                Number(it.updatedAt) > 0
                  ? Number(it.updatedAt)
                  : Number(lc.updatedAt) || 0;
              out.push({
                ...it,
                cid: lc.localConvId,
                id: lc.localConvId,
                originSlotId: lc.activeSlotId || it.originSlotId || slotId,
                title: isGenericConversationTitle(it.title) && lc.title ? lc.title : it.title,
                updatedAt: mergedUpdatedAt,
                mode: mergedMode,
                hasTask: isTask,
                model: sanitizeRequestedModel(lc.model || it.model),
                ...(isTask ? { upstreamRank: null, upstreamRankSyncedAt: 0 } : {}),
                url: isTask
                  ? `https://gemini.google.com/agent/${lc.localConvId}`
                  : (it.url || `https://gemini.google.com/app/${lc.localConvId}`),
              });
            } else {
              out.push(it);
            }
          }
          return out;
        };

        const enrichedItems = enrichWithLogical(filteredItems);
        const enrichedPinned = enrichWithLogical(filteredPinned);

        // Append logical conversations residing on older slots (pending lazy
        // migration). Same-slot logical rows append ONLY with a matching
        // ownership row (or migrated turns): orphan logical rows (no
        // ownership, gen 0) are ghosts — clicking them 403/404s — so they
        // are never listed; startup/admin reconciliation purges them.
        const qLower = q.toLowerCase();
        for (const lc of logicalList) {
          if (seenLogicalIds.has(lc.localConvId)) continue;
          if (qLower && !String(lc.title || "").toLowerCase().includes(qLower)) continue;
          if (historySlotIds.includes(lc.activeSlotId)) {
            let hasOwnership = false, hasTurns = false;
            if (dbHandle) {
              try {
                hasOwnership = Boolean(dbHandle.prepare(
                  `SELECT 1 AS x FROM user_conversations
                    WHERE user_id = ? AND (local_conv_id IN (?, ?) OR (slot_id = ? AND cid IN (?, ?))) LIMIT 1`
                ).get(userId, lc.localConvId, `c_${lc.localConvId}`, lc.activeSlotId,
                      normalizeCid(lc.upstreamConvId), `c_${normalizeCid(lc.upstreamConvId)}`));
              } catch {}
              try {
                hasTurns = Boolean(dbHandle.prepare(
                  "SELECT 1 AS x FROM conversation_turns WHERE local_conv_id IN (?, ?) LIMIT 1"
                ).get(lc.localConvId, `c_${lc.localConvId}`));
              } catch {}
            }
            if (!hasOwnership && !(Number(lc.migrationGen || 0) > 0 && hasTurns)) continue;
          }
          seenLogicalIds.add(lc.localConvId);
          const rankSrc = lc.activeSlotId === slotId
            ? enrichByCid.get(normalizeCid(lc.upstreamConvId)) ||
              enrichByCid.get(normalizeCid(lc.localConvId))
            : null;
          const itemMode = normalizeChatMode(lc.mode || lc.taskMeta?.mode);
          const isTask = itemMode === "task";
          const item = {
            cid: lc.localConvId,
            id: lc.localConvId,
            title: lc.title || "New chat",
            pinned: Boolean(lc.pinned),
            updatedAt: Number(lc.updatedAt) || 0,
            upstreamRank: !isTask && Number.isInteger(rankSrc?.upstreamRank) ? rankSrc.upstreamRank : null,
            upstreamRankSyncedAt: isTask ? 0 : (Number(rankSrc?.upstreamRankSyncedAt) || listSyncedAt),
            isTemp: false,
            isGenerating: false,
            mode: itemMode,
            hasTask: isTask,
            model: sanitizeRequestedModel(lc.model),
            originSlotId: lc.activeSlotId || slotId,
            url: isTask
              ? `https://gemini.google.com/agent/${lc.localConvId}`
              : `https://gemini.google.com/app/${lc.localConvId}`,
          };
          if (lc.pinned) {
            enrichedPinned.push(item);
          } else {
            enrichedItems.push(item);
          }
        }

        filteredItems.length = 0;
        filteredItems.push(...enrichedItems);
        filteredPinned.length = 0;
        filteredPinned.push(...enrichedPinned);
      }

      // Final defensive tombstone filter (both dbBacked and non-dbBacked):
      // nothing tombstoned on any slot/hop/alias may leave this route.
      const notTombstonedItem = (it) => {
        const c = normalizeCid(it?.cid || it?.id);
        if (c && !c.startsWith("__pending__") && isDeletedAnySlot(c)) return false;
        const lc = normalizeCid(it?.localConvId || it?.local_conv_id);
        if (lc && isDeletedAnySlot(lc)) return false;
        return true;
      };
      const finalItems = filteredItems.filter(notTombstonedItem);
      filteredItems.length = 0;
      filteredItems.push(...finalItems);
      const finalPinned = filteredPinned.filter(notTombstonedItem);
      filteredPinned.length = 0;
      filteredPinned.push(...finalPinned);
      // Unified chronological order after all merges/appends: Chat & Task
      // interleave cleanly by true last-activity timestamp across all slots
      // while preserving ranked Chat order and unassigned upstream positions.
      if (!dbBacked) {
        // Upstream list order is the rank for non-DB Chat pages; Tasks stay unranked.
        let chatRank = 0;
        for (const it of filteredItems) {
          if (isTaskConversationItem(it)) {
            it.upstreamRank = null;
            it.upstreamRankSyncedAt = 0;
            continue;
          }
          if (it.upstreamRank === null || it.upstreamRank === undefined) it.upstreamRank = chatRank;
          if (!it.upstreamRankSyncedAt) it.upstreamRankSyncedAt = listSyncedAt || Date.now();
          chatRank += 1;
        }
        let pinChatRank = 0;
        for (const it of filteredPinned) {
          if (isTaskConversationItem(it)) {
            it.upstreamRank = null;
            it.upstreamRankSyncedAt = 0;
            continue;
          }
          if (it.upstreamRank === null || it.upstreamRank === undefined) it.upstreamRank = pinChatRank;
          if (!it.upstreamRankSyncedAt) it.upstreamRankSyncedAt = listSyncedAt || Date.now();
          pinChatRank += 1;
        }
      }
      prepareConversationsForChronologicalSort(filteredItems);
      prepareConversationsForChronologicalSort(filteredPinned);
      filteredItems.sort(compareConversationOrder);
      filteredPinned.sort(compareConversationOrder);
      for (const it of filteredItems) {
        delete it._sortTs;
        delete it._sortSubGroup;
      }
      for (const it of filteredPinned) {
        delete it._sortTs;
        delete it._sortSubGroup;
      }

      let pageItems = filteredItems;
      let pageHasMore = result?.hasMore;
      let pageNextCursor = result?.nextCursor;
      if (dbBacked) {
        const pageLimit = Math.min(200, Math.max(1, limit || 40));
        pageItems = filteredItems.slice(offset, offset + pageLimit);
        pageHasMore = filteredItems.length > offset + pageLimit || dbHasMoreBeyond;
        pageNextCursor = pageHasMore ? String(offset + pageLimit) : null;
      }

      res.json({
        ok: true,
        ...result,
        items: pageItems,
        hasMore: pageHasMore,
        nextCursor: pageNextCursor,
        ...(result?.pinnedItems !== undefined ? { pinnedItems: filteredPinned } : {}),
        ...(enforceCidFilter ? { ownedCids: ownedCids.filter((c) => !isDeletedAnySlot(c)) } : {}),
        resolvedJobs: resolvedJobs.filter((j) => !isDeletedAnySlot(j.cid)),
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.get("/conversations/:cid", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req, {
        cid: req.params.cid,
        allowInternalSharedRead: true,
      });
      const { userId, slotId, cid, runtime, isSharedRead, sharedOwnerUserId, logicalConv } = ctx;
      const upstreamCid = logicalConv?.upstreamConvId || cid;
      const effectiveSlotTier = normalizeAccountTier(
        slotPool.getSlotTier?.(slotId) || runtime?.getAccountTier?.() || ""
      );
      const resolveConversationPayloadModeAndModel = ({
        rawMode = "",
        taskMeta = null,
        turns = [],
        rawModel = "",
        job = null,
      } = {}) => {
        const isTask =
          parseExplicitChatMode(rawMode) === "task" ||
          parseExplicitChatMode(job?.mode) === "task" ||
          isKnownTaskConversation(ctx, upstreamCid) ||
          hasTaskTurnSignals(turns, taskMeta);
        const mode = isTask ? "task" : "chat";
        const candidateModel = job?.model || rawModel || taskMeta?.model || logicalConv?.model || "";
        const model = isTask
          ? coerceTaskModel(candidateModel, effectiveSlotTier) ||
            (candidateModel && String(candidateModel).trim().toLowerCase() !== "auto"
              ? sanitizeRequestedModel(candidateModel, effectiveSlotTier)
              : "")
          : sanitizeRequestedModel(candidateModel, effectiveSlotTier);
        return { mode, model, isTask };
      };
      const pendingLazyMigration = Boolean(
        logicalConv && logicalConv.activeSlotId && logicalConv.activeSlotId !== slotId
      );
      if (
        logicalConv &&
        migrationManager &&
        (pendingLazyMigration || Number(logicalConv.migrationGen || 0) > 0)
      ) {
        const cleanTurns = formatCleanTimelineTurns(cid);
        if (pendingLazyMigration || cleanTurns.length > 0) {
          const activeMigJob =
            Array.from(streamJobs.values()).find(
              (j) =>
                !j.done &&
                !j.stopping &&
                j.userId === userId &&
                j.slotId === slotId &&
                (normalizeCid(j.cid) === cid ||
                  normalizeCid(j.cid) === normalizeCid(logicalConv.upstreamConvId))
            ) || null;
          const { mode: resolvedMode, model: resolvedModel } = resolveConversationPayloadModeAndModel({
            rawMode: logicalConv.mode,
            turns: cleanTurns,
            rawModel: logicalConv.model,
            job: activeMigJob,
          });
          const lastGoalLabel =
            [...cleanTurns]
              .reverse()
              .find((t) => t?.role === "model" && t?.goalStatus?.label)?.goalStatus?.label || "";
          res.json({
            ok: true,
            cid: logicalConv.localConvId,
            id: logicalConv.localConvId,
            title: logicalConv.title || "New chat",
            pinned: Boolean(logicalConv.pinned),
            mode: resolvedMode,
            model: resolvedModel,
            taskMeta: {
              hasComputerUse: false,
              planStatusText: String(lastGoalLabel || ""),
              pendingConfirmation: false,
              mode: resolvedMode,
              ...(resolvedModel ? { model: resolvedModel } : {}),
            },
            accountTier: effectiveSlotTier,
            ...(!isSharedRead
              ? {
                  originSlotId: slotId,
                  activeSlotId: ctx.activeSlotId || slotId,
                  originSlotQuota: buildOriginSlotQuota(slotId),
                }
              : {}),
            turns: ensurePendingUserTurn(isSharedRead ? withShareTokenAssetUrls(cleanTurns, ctx.shareToken) : cleanTurns, activeMigJob),
            isTemporary: false,
            isUpstreamGenerating: Boolean(activeMigJob),
            ...(activeMigJob ? { activeRequestId: activeMigJob.requestId } : {}),
            ...(isSharedRead ? { readOnlyShared: true } : {}),
          });
          return;
        }
      }

      const cacheOwnerUserId = ctx.effectiveOwnerUserId || userId;
      const force = req.query?.force === "1" || req.query?.force === "true";
      const localCache = slotPool?.localTextCache?.enabled ? slotPool.localTextCache : null;
      const activeJob = Array.from(streamJobs.values()).find(
        (j) =>
          !j.done &&
          !j.stopping &&
          j.userId === userId &&
          j.slotId === slotId &&
          (normalizeCid(j.cid) === cid || normalizeCid(j.cid) === upstreamCid)
      ) || null;

      if (!force && localCache) {
        const cachedConv = localCache.getConversationForUser(slotId, upstreamCid, {
          userId,
          runtime,
          allowSharedRead: Boolean(isSharedRead),
          isAdmin: ctx.isAdmin,
          assetStore: resolvedAssetStore,
        });
        if (cachedConv) {
          // Hydrate RAM mediaRegistry from cached _upstreamUrls so a later
          // 410 refresh can match rotated URLs (cold after restart).
          try {
            const rawRec = localCache.getRawConversationRecord?.(slotId, upstreamCid);
            if (rawRec?.turns) {
              registerCachedMedia(runtime, { userId, cid: upstreamCid, turns: rawRec.turns });
            }
          } catch {}
          const ageMs = Date.now() - Number(cachedConv.syncedAt || 0);
          // Never serve an incomplete pending placeholder ([userTurn] only, empty last model turn, or "Getting started") when no job is running!
          const lastCachedTurn =
            Array.isArray(cachedConv.turns) && cachedConv.turns.length > 0
              ? cachedConv.turns[cachedConv.turns.length - 1]
              : null;
          const hasEmptyLastModelTurn = Boolean(
            lastCachedTurn?.role === "model" &&
              !String(lastCachedTurn.markdown || "").trim() &&
              (!Array.isArray(lastCachedTurn.media) || lastCachedTurn.media.length === 0) &&
              (!Array.isArray(lastCachedTurn.canvases) || lastCachedTurn.canvases.length === 0) &&
              (!Array.isArray(lastCachedTurn.generatedFiles) || lastCachedTurn.generatedFiles.length === 0) &&
              (!Array.isArray(lastCachedTurn.interactiveCards) || lastCachedTurn.interactiveCards.length === 0) &&
              !lastCachedTurn.actionConfirmation &&
              !lastCachedTurn.deepResearchPlan
          );
          const isIncompletePendingCache =
            !activeJob &&
            Array.isArray(cachedConv.turns) &&
            ((cachedConv.turns.length === 1 && cachedConv.turns[0]?.role === "user") ||
              hasEmptyLastModelTurn ||
              /^getting started$/i.test(String(cachedConv.taskMeta?.planStatusText || "").trim()));
          // Ephemeral Google /rd-gg/ URLs expire after ~20-30 min. Media
          // backed by the server asset store never goes stale; only
          // unbacked media older than 15 min (slot idle) falls through to
          // live extraction. Background refresh already runs at >=5 min.
          const hasUnbackedMedia = (cachedConv.turns || []).some((t) =>
            [...(t?.media || []), ...(t?.userAttachments || [])].some(
              (m) => m && !String(m.streamUrl || "").startsWith("/api/gemini/assets/")
            )
          );
          const staleCachedMedia =
            Boolean(cachedConv.hasMedia) &&
            hasUnbackedMedia &&
            !activeJob &&
            ageMs >= 15 * 60_000 &&
            !runtime.busy &&
            runtime.queueDepth === 0 &&
            !runtime.isLoginLocked?.();

          if (!isIncompletePendingCache && !staleCachedMedia) {
            // Cap background cache refresh to at most 1 in-flight per slot so rapid sidebar clicks NEVER pile up zombie navigations!
            if (
              !activeJob &&
              !bgConvRefreshBySlot.has(slotId) &&
              (ageMs >= 5 * 60_000 || isGenericConversationTitle(cachedConv.title)) &&
              !runtime.busy &&
              runtime.queueDepth === 0 &&
              !runtime.isLoginLocked?.()
            ) {
              bgConvRefreshBySlot.add(slotId);
              void convApi
                .getConversation(runtime, { userId, cid: upstreamCid, force: false, allowInternalSharedRead: Boolean(isSharedRead), shareToken: ctx.shareToken, userRole: req.user?.role || "", ownerUserId: cacheOwnerUserId })
                .then((fresh) => {
                  if (
                    fresh &&
                    !isDeletedOnSlot(slotId, upstreamCid) &&
                    !fresh.isTemporary &&
                    !fresh.isUpstreamGenerating &&
                    !fresh.taskMeta?.pendingConfirmation &&
                    Array.isArray(fresh.turns) &&
                    fresh.turns.length > 0
                  ) {
                    const mediaUrls = getConversationMediaUrls(runtime, upstreamCid);
                    const healedFreshTurns = healGeneratedMediaIntoTurns(
                      cid,
                      mergeAttachmentsMetaIntoTurns(cid, fresh.turns, {
                        upstreamCid,
                        slotId,
                        ownerUserId: cacheOwnerUserId,
                      }),
                      { upstreamCid, slotId, ownerUserId: cacheOwnerUserId, runtime }
                    );
                    localCache.saveConversationText(slotId, upstreamCid, {
                      userId: cacheOwnerUserId,
                      title: fresh.title || "",
                      turns: healedFreshTurns,
                      taskMeta: fresh.taskMeta || null,
                      model: fresh.model || "",
                      mode: fresh.mode || "",
                      mediaUrlMap: mediaUrls,
                    });
                  }
                })
                .catch((err) => {
                  if (Number(err?.status) === 404) {
                    selfHealUpstreamNotFound(ctx, cid, upstreamCid);
                  }
                })
                .finally(() => {
                  bgConvRefreshBySlot.delete(slotId);
                });
            }
            const { mode: cachedResolvedMode, model: cachedResolvedModel, isTask: cachedResolvedIsTask } =
              resolveConversationPayloadModeAndModel({
                rawMode: cachedConv.mode || cachedConv.taskMeta?.mode,
                taskMeta: cachedConv.taskMeta,
                turns: cachedConv.turns,
                rawModel: cachedConv.model,
                job: activeJob,
              });
            if (cachedResolvedIsTask) {
              runtime?.rememberTaskCid?.(upstreamCid);
              slotPool.updateConversationMeta?.(slotId, upstreamCid, {
                preserveOrder: true,
                mode: "task",
              });
            }
            if (!isSharedRead && !ctx.isAdminRead && migrationManager && !logicalConv && Array.isArray(cachedConv.turns) && cachedConv.turns.length > 0) {
              try {
                migrationManager.ensureLogicalConversation({
                  localConvId: cid,
                  ownerUserId: cacheOwnerUserId,
                  title: cachedConv.title || "New chat",
                  activeSlotId: slotId,
                  upstreamConvId: upstreamCid,
                  mode: cachedResolvedMode,
                  model: cachedResolvedModel,
                });
                if (migrationManager.getCleanTimeline(cid).length === 0) {
                  for (const t of cachedConv.turns) {
                    migrationManager.appendCleanTurn(cid, {
                      role: t?.role === "user" ? "user" : "assistant",
                      markdown: String(t?.markdown || ""),
                      thinking: t?.thinking || {},
                      attachmentsMeta: Array.isArray(t?.userAttachments) ? t.userAttachments : [],
                      extra: buildTurnExtra(t),
                      sourceSlotId: slotId,
                      sourceUpstreamCid: upstreamCid,
                      touchConversation: false,
                    });
                  }
                }
              } catch {}
            }
            const healedCachedTurns = healGeneratedMediaIntoTurns(
              cid,
              mergeAttachmentsMetaIntoTurns(cid, cachedConv.turns, {
                upstreamCid,
                slotId,
                ownerUserId: cacheOwnerUserId,
              }),
              { upstreamCid, slotId, ownerUserId: cacheOwnerUserId, runtime }
            );
            scheduleFilePrefetch(
              runtime,
              cacheOwnerUserId,
              upstreamCid,
              ensurePendingUserTurn(healedCachedTurns, activeJob)
            );
            res.json({
              ok: true,
              ...cachedConv,
              turns: ensurePendingUserTurn(
                isSharedRead
                  ? withShareTokenAssetUrls(healedCachedTurns, ctx.shareToken)
                  : healedCachedTurns,
                activeJob
              ),
              mode: cachedResolvedMode,
              model: cachedResolvedModel,
              taskMeta: {
                ...(cachedConv.taskMeta && typeof cachedConv.taskMeta === "object" ? cachedConv.taskMeta : {}),
                mode: cachedResolvedMode,
                ...(cachedResolvedModel ? { model: cachedResolvedModel } : {}),
              },
              accountTier: effectiveSlotTier,
              ...(!isSharedRead
                ? {
                    originSlotId: slotId,
                    activeSlotId: ctx.activeSlotId || slotId,
                    originSlotQuota: buildOriginSlotQuota(slotId),
                  }
                : {}),
              cid,
              ...(isSharedRead ? { readOnlyShared: true } : {}),
              ...(activeJob
                ? {
                    isUpstreamGenerating: true,
                    activeRequestId: activeJob.requestId,
                  }
                : {}),
            });
            return;
          }
        }
      }

      let result;
      try {
        result = await convApi.getConversation(runtime, {
          userId,
          cid: upstreamCid,
          force,
          signal: tracker.signal,
          allowInternalSharedRead: Boolean(isSharedRead),
          shareToken: ctx.shareToken,
          userRole: req.user?.role || "",
          ownerUserId: cacheOwnerUserId,
        });
      } catch (err) {
        // Confirmed upstream-missing (404 only — never 403/login/transient):
        // evict the ghost permanently, then still return the 404.
        if (Number(err?.status) === 404) {
          selfHealUpstreamNotFound(ctx, cid, upstreamCid);
        }
        throw err;
      }
      if (isDeletedOnSlot(slotId, upstreamCid) || isDeletedOnSlot(slotId, cid)) {
        throw createSlotError(404, "NOT_FOUND", "This chat has been deleted");
      }
      if (result && Array.isArray(result.turns)) {
        result.turns = ensurePendingUserTurn(
          healGeneratedMediaIntoTurns(
            cid,
            mergeAttachmentsMetaIntoTurns(cid, result.turns, {
              upstreamCid,
              slotId,
              ownerUserId: cacheOwnerUserId,
            }),
            { upstreamCid, slotId, ownerUserId: cacheOwnerUserId, runtime }
          ),
          activeJob
        );
      }
      const { mode: liveResolvedMode, model: liveResolvedModel, isTask: liveResolvedIsTask } =
        resolveConversationPayloadModeAndModel({
          rawMode: result?.mode || result?.taskMeta?.mode,
          taskMeta: result?.taskMeta,
          turns: result?.turns,
          rawModel: result?.model,
          job: activeJob,
        });
      if (result && Array.isArray(result.turns)) {
        for (const t of result.turns) recordTurnMediaAssets(ctx, upstreamCid, t);
        if (liveResolvedIsTask) {
          runtime?.rememberTaskCid?.(upstreamCid);
        }
        // Reading a chat must not bump it to #1 in Recent.
        slotPool.updateConversationMeta?.(slotId, upstreamCid, {
          title: result.title || null,
          preserveOrder: true,
          ...(liveResolvedIsTask ? { mode: "task" } : {}),
        });
      }
      const liveResolvedTaskMeta = {
        ...(result?.taskMeta && typeof result.taskMeta === "object" ? result.taskMeta : {}),
        mode: liveResolvedMode,
        ...(liveResolvedModel ? { model: liveResolvedModel } : {}),
      };
      const lastResTurn =
        Array.isArray(result?.turns) && result.turns.length > 0
          ? result.turns[result.turns.length - 1]
          : null;
      const resHasEmptyLastModelTurn = Boolean(
        lastResTurn?.role === "model" &&
          !String(lastResTurn.markdown || "").trim() &&
          (!Array.isArray(lastResTurn.media) || lastResTurn.media.length === 0) &&
          (!Array.isArray(lastResTurn.canvases) || lastResTurn.canvases.length === 0) &&
          (!Array.isArray(lastResTurn.generatedFiles) || lastResTurn.generatedFiles.length === 0) &&
          (!Array.isArray(lastResTurn.interactiveCards) || lastResTurn.interactiveCards.length === 0) &&
          !lastResTurn.actionConfirmation &&
          !lastResTurn.deepResearchPlan
      );
      if (
        localCache &&
        result &&
        !result.isTemporary &&
        !result.isUpstreamGenerating &&
        !result.taskMeta?.pendingConfirmation &&
        !resHasEmptyLastModelTurn &&
        Array.isArray(result.turns) &&
        result.turns.length > 0
      ) {
        const mediaUrls = getConversationMediaUrls(runtime, upstreamCid);
        localCache.saveConversationText(slotId, upstreamCid, {
          userId: cacheOwnerUserId,
          title: result.title || "",
          turns: result.turns,
          taskMeta: liveResolvedTaskMeta,
          model: liveResolvedModel,
          mode: liveResolvedMode,
          mediaUrlMap: mediaUrls,
        });
      }
      if (!isSharedRead && !ctx.isAdminRead && migrationManager && !result?.isTemporary && Array.isArray(result?.turns) && result.turns.length > 0) {
        try {
          migrationManager.ensureLogicalConversation({
            localConvId: cid,
            ownerUserId: cacheOwnerUserId,
            title: result.title || "New chat",
            activeSlotId: slotId,
            upstreamConvId: upstreamCid,
            mode: liveResolvedMode,
            model: liveResolvedModel,
          });
          if (migrationManager.getCleanTimeline(cid).length === 0) {
            for (const t of result.turns) {
              migrationManager.appendCleanTurn(cid, {
                role: t?.role === "user" ? "user" : "assistant",
                markdown: String(t?.markdown || ""),
                thinking: t?.thinking || {},
                attachmentsMeta: Array.isArray(t?.userAttachments) ? t.userAttachments : [],
                extra: buildTurnExtra(t),
                sourceSlotId: slotId,
                sourceUpstreamCid: upstreamCid,
                touchConversation: false,
              });
            }
          }
        } catch {}
      }
      let effectiveActiveJob = activeJob;
      if (!effectiveActiveJob && !isSharedRead && result?.isUpstreamGenerating && !result?.isTemporary) {
        const openPage =
          (typeof runtime.getPageForCid === "function" ? runtime.getPageForCid(upstreamCid) : null) || runtime.page;
        const surface = openPage ? await inspectActiveGenerationOnPage(openPage) : null;
        if (surface?.activitySig) {
          const watchReqId = startResumedWatchJob(
            { userId, slotId, cid: upstreamCid, runtime },
            { initialSurface: surface, mode: liveResolvedMode }
          );
          if (watchReqId) {
            effectiveActiveJob = streamJobs.get(watchReqId) || { requestId: watchReqId, mode: liveResolvedMode, model: liveResolvedModel };
          }
        }
      }
      scheduleFilePrefetch(runtime, cacheOwnerUserId, upstreamCid, result?.turns);
      if (!result?.isTemporary) {
        scheduleMediaPrefetch(runtime, cacheOwnerUserId, upstreamCid, result?.turns);
      }
      if (isSharedRead && Array.isArray(result?.turns)) {
        result = { ...result, turns: withShareTokenAssetUrls(result.turns, ctx.shareToken) };
      }
      const finalLiveResolved = resolveConversationPayloadModeAndModel({
        rawMode: liveResolvedMode,
        taskMeta: liveResolvedTaskMeta,
        turns: result?.turns,
        rawModel: liveResolvedModel,
        job: effectiveActiveJob,
      });
      res.json({
        ok: true,
        ...result,
        mode: finalLiveResolved.mode,
        model: finalLiveResolved.model,
        taskMeta: {
          ...liveResolvedTaskMeta,
          mode: finalLiveResolved.mode,
          ...(finalLiveResolved.model ? { model: finalLiveResolved.model } : {}),
        },
        accountTier: effectiveSlotTier,
        ...(!isSharedRead
          ? {
              originSlotId: slotId,
              activeSlotId: ctx.activeSlotId || slotId,
              originSlotQuota: buildOriginSlotQuota(slotId),
            }
          : {}),
        cid,
        ...(isSharedRead ? { readOnlyShared: true } : {}),
        ...(effectiveActiveJob
          ? {
              isUpstreamGenerating: true,
              activeRequestId: effectiveActiveJob.requestId,
            }
          : {}),
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.patch("/conversations/:cid", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const { userId, slotId, cid, runtime, logicalConv } = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const title = String(req.body?.title ?? "");
      const upstreamCid = logicalConv?.upstreamConvId || cid;
      let result = { cid, title };
      if (!logicalConv || !logicalConv.activeSlotId || logicalConv.activeSlotId === slotId) {
        result = await convApi.renameConversation(runtime, {
          cid: upstreamCid,
          title,
          signal: tracker.signal,
        });
      }
      invalidateSlotListSwr(slotId);
      slotPool.updateConversationMeta?.(slotId, upstreamCid, { title: result?.title || title, preserveOrder: true });
      slotPool?.localTextCache?.updateTitle?.(slotId, upstreamCid, result?.title || title);
      migrationManager?.updateLogicalConversationMeta(cid, { title: result?.title || title });
      emitUserWorkspaceEvent(userId, { reason: "conversation_renamed", cid });
      res.json({
        ok: true,
        ...result,
        cid,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/conversations/:cid/pin", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const { userId, slotId, cid, runtime, logicalConv } = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const pinned = Boolean(req.body?.pinned);
      const upstreamCid = logicalConv?.upstreamConvId || cid;
      let result = { cid, pinned };
      if (!logicalConv || !logicalConv.activeSlotId || logicalConv.activeSlotId === slotId) {
        result = await convApi.pinConversation(runtime, {
          cid: upstreamCid,
          pinned,
          signal: tracker.signal,
        });
      }
      invalidateSlotListSwr(slotId);
      slotPool.updateConversationMeta?.(slotId, upstreamCid, { isPinned: pinned, preserveOrder: true });
      slotPool?.localTextCache?.updatePinned?.(slotId, upstreamCid, pinned);
      migrationManager?.updateLogicalConversationMeta(cid, { pinned });
      emitUserWorkspaceEvent(userId, { reason: "conversation_pinned", cid });
      res.json({
        ok: true,
        ...result,
        cid,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.delete("/conversations/:cid", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid, allowTombstoned: true });
      const { userId, slotId, cid, runtime, logicalConv } = ctx;
      const upstreamCid = logicalConv?.upstreamConvId || cid;
      const deleteOwnerUserId =
        ctx.ownerUserId || logicalConv?.ownerUserId || ctx.tombstone?.ownerUserId || userId;

      // Every (slot, cid) hop of this conversation must be tombstoned:
      // current pair, upstream alias, logical row, migration history.
      const targetMap = new Map();
      const addTarget = (s, c) => {
        const slot = String(s || "").trim(), cc = normalizeCid(c);
        if (slot && cc) targetMap.set(`${slot}\u0000${cc}`, { slotId: slot, cid: cc });
      };
      addTarget(slotId, cid);
      addTarget(slotId, upstreamCid);
      if (logicalConv) {
        addTarget(logicalConv.activeSlotId, logicalConv.upstreamConvId);
        addTarget(logicalConv.activeSlotId, logicalConv.localConvId);
      }
      if (typeof migrationManager?.getAllUpstreamTargetsForLogicalConv === "function") {
        for (const t of migrationManager.getAllUpstreamTargetsForLogicalConv(cid, { slotId, upstreamCid })) {
          addTarget(t.slotId, t.cid);
        }
      }
      const targets = Array.from(targetMap.values());

      // Authorization BEFORE any tombstone: a matched logical/ownership
      // row owned by someone else (cross-slot alias) must 403 with zero
      // partial tombstones left behind.
      if (!isAdminUser(req.user)) {
        const targetOwners = new Set();
        try {
          for (const t of migrationManager?.getAllUpstreamTargetsForLogicalConv?.(
            cid, { slotId, upstreamCid }) || []) {
            if (t.ownerUserId) targetOwners.add(String(t.ownerUserId));
          }
        } catch {}
        if (logicalConv?.ownerUserId) targetOwners.add(String(logicalConv.ownerUserId));
        for (const ownerId of targetOwners) {
          if (ownerId !== userId) {
            throw createSlotError(403, "FORBIDDEN", "This account does not have permission to delete this conversation");
          }
        }
      }

      // Tombstone FIRST (durable, upstream Google side ignored by design:
      // no upstream delete call, status 'skipped'), purge local traces,
      // then abort in-flight jobs so completion cannot resurrect anything.
      for (const t of targets) {
        slotPool.markConversationDeleted(t.slotId, t.cid, {
          ownerUserId: deleteOwnerUserId,
          deletedByUserId: userId,
          reason: "user_delete",
          upstreamStatus: "skipped",
          localConvId: logicalConv?.localConvId || "",
        });
        invalidateSlotListSwr(t.slotId);
      }
      abortStreamJobsForDelete(
        [cid, upstreamCid, logicalConv?.localConvId, ...targets.map((t) => t.cid)],
        { requestId: String(req.body?.requestId || req.query?.requestId || "").trim() }
      );
      try { purgeConversationRuntimeState(runtime, upstreamCid); } catch {}
      try { purgeConversationRuntimeState(runtime, cid); } catch {}
      // Deleted conversation: purge its generated-file cache + user assets.
      try {
        for (const t of targets) resolvedAssetStore?.purgeConversation?.({ cid: t.cid });
        resolvedAssetStore?.purgeConversation?.({ cid: upstreamCid });
        resolvedAssetStore?.purgeConversation?.({ cid });
      } catch {}
      try {
        const fileCache = getGeneratedFileCache();
        for (const t of targets) {
          fileCache.purgeConversation({ slotId: t.slotId, cid: t.cid });
        }
        fileCache.purgeConversation({ cid: upstreamCid });
        fileCache.purgeConversation({ cid });
      } catch {}
      migrationManager?.deleteLogicalConversation(cid, deleteOwnerUserId, {
        isAdmin: isAdminUser(req.user), slotId, upstreamCid,
      });

      emitUserWorkspaceEvent(userId, { reason: "conversation_deleted", cid });
      if (deleteOwnerUserId && deleteOwnerUserId !== userId) {
        emitUserWorkspaceEvent(deleteOwnerUserId, { reason: "conversation_deleted", cid });
      }
      res.json({
        ok: true,
        deleted: true,
        cid,
        upstreamDeleteStatus: "skipped",
        tombstones: targets,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.delete("/temp/:tempId", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const rawTempId = String(req.params.tempId ?? "").trim();
      const { slotId, cid, runtime } = resolveIsolatedSlotContext(req, {
        cid: rawTempId,
        allowDuringLogin: true,
        allowUnownedTemp: true,
      });
      const aliasCid =
        typeof slotPool.resolveTempAlias === "function"
          ? slotPool.resolveTempAlias(cid || rawTempId, slotId)
          : "";
      const result = await convApi.disposeTempChat(runtime, {
        tempId: aliasCid || cid || rawTempId,
        signal: tracker.signal,
      });
      if (typeof slotPool.clearTempAlias === "function") {
        slotPool.clearTempAlias(cid || rawTempId, slotId);
      }
      if (typeof slotPool.clearConversationOwner === "function") {
        slotPool.clearConversationOwner(cid || rawTempId, slotId);
      }
      res.json({
        ok: true,
        disposed: true,
        ...result,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/media/refresh", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    const startedAt = Date.now();
    try {
      const rawCid = String(req.body?.cid ?? "").trim();
      const ctx = resolveIsolatedSlotContext(req, {
        cid: rawCid,
        allowInternalSharedRead: true,
      });
      const { userId, runtime, isSharedRead } = ctx;
      const upstreamCid = resolveUpstreamCid(ctx);
      // Stable-identity descriptors (mediaId + kind + coordinates) so renewal
      // matches the same media, never a positional substitute of another kind.
      const descriptors = parseMediaRefreshDescriptors(req.body || {});
      const mediaIds = descriptors.map((d) => d.mediaId);
      const result = await convApi.refreshMediaTokens(runtime, {
        userId,
        cid: upstreamCid,
        mediaIds,
        mediaDescriptors: descriptors,
        actorUserId: userId,
        signal: tracker.signal,
        allowInternalSharedRead: Boolean(isSharedRead),
        shareToken: ctx.shareToken,
        userRole: req.user?.role || "",
        ownerUserId: ctx.effectiveOwnerUserId || userId,
      });

      // Post-validate by identity: an item returned for a requested mediaId
      // whose kind does not match the requested kind is a positional
      // mis-match — surface it as missing instead of handing back wrong media.
      // Also drop poster URLs whose token is no longer valid for this user
      // (expired poster must not render as a broken image; the media itself
      // was just re-signed).
      let items = Array.isArray(result?.items) ? result.items : [];
      const refreshed =
        result?.refreshed && typeof result.refreshed === "object" ? { ...result.refreshed } : {};
      const missingIds = Array.isArray(result?.missingIds) ? [...result.missingIds] : [];
      const kindById = new Map(descriptors.filter((d) => d.kind).map((d) => [d.mediaId, d.kind]));
      const slotKindById = new Map(
        descriptors
          .map((d) => [d.mediaId, String(d.slotKind || inferSlotKindFromMediaId(d.mediaId)).trim()])
          .filter(([, sk]) => Boolean(sk))
      );
      const isPosterTokenValid = (posterUrl) => {
        const match = String(posterUrl || "").match(/\/api\/gemini\/media\/([^/?#]+)/);
        if (!match) return false;
        try {
          const payload = verifyMediaToken(decodeURIComponent(match[1]), { store: slotPool.configStore });
          return String(payload?.u || "") === userId;
        } catch {
          return false;
        }
      };
      items = items.filter((item) => {
        const itemId = String(item?.mediaId || "").trim();
        const expectedKind = kindById.get(itemId);
        if (expectedKind && String(item?.kind || "").toLowerCase() !== expectedKind) {
          delete refreshed[itemId];
          if (!missingIds.includes(itemId)) missingIds.push(itemId);
          return false;
        }
        const expectedSlotKind = slotKindById.get(itemId);
        if (expectedSlotKind && item?.slotKind && String(item.slotKind).trim() !== expectedSlotKind) {
          delete refreshed[itemId];
          if (!missingIds.includes(itemId)) missingIds.push(itemId);
          return false;
        }
        if (item && typeof item === "object" && item.posterUrl && !isPosterTokenValid(item.posterUrl)) {
          item.posterUrl = "";
          if (refreshed[itemId]) refreshed[itemId] = { ...refreshed[itemId], posterUrl: "" };
        }
        return true;
      });
      const finalResult =
        result && typeof result === "object" ? { ...result, items, refreshed, missingIds } : result;

      if (slotPool?.localTextCache?.enabled && items.length > 0) {
        const freshUrls = getConversationMediaUrls(runtime, upstreamCid);
        if (freshUrls && freshUrls.size > 0) {
          slotPool.localTextCache.updateCachedMediaUrls?.(runtime.slotId || req.user?.slotId, upstreamCid, freshUrls);
        }
      }
      logMediaRouteOutcome({
        route: "media/refresh",
        durationMs: Date.now() - startedAt,
        mediaCount: items.length,
        outcome: missingIds.length > 0 ? "partial" : "ok",
      });
      res.json({
        ok: true,
        ...finalResult,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  // ================= M04 CHAT STREAM, STOP, TURN ACTIONS, CANVAS & DEEP RESEARCH =================

  geminiSubRouter.post("/chat/stream", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const requestedMode = normalizeChatMode(body.mode);
    let requestedModel = sanitizeRequestedModel(body.model);

    // Canvas removed: reject before any job/SSE state exists.
    if (hasRemovedRouteTool(body.tools)) {
      sendWorkspaceError(
        req,
        res,
        createSlotError(400, "FORBIDDEN", "The Canvas tool has been removed. Please send without it.")
      );
      return;
    }

    // Explicit pre-flight rejection of abolished inlineFiles base64 transport (HTTP 400 UNSUPPORTED_FILE)
    if (hasInlineFilesPayload(body.inlineFiles)) {
      sendWorkspaceError(
        req,
        res,
        createSlotError(400, "UNSUPPORTED_FILE", "Inline inlineFiles transfer has been removed. Please use the streaming upload channel.")
      );
      return;
    }

    // Temporary chat: a temp_<uuid> handle is not a cid. Strip it into
    // tempId and resolve with allowUnownedTemp so non-admins are not 403d
    // on their first temporary message; follow-ups carry the real
    // upstream temp cid (registered to this user as temp on first send).
    slotPool?.recordUserActivity?.();
    const rawBodyCid = String(body.cid || "").trim();
    const bodyTempId =
      String(body.tempId || "").trim() ||
      (/^temp[_-]/i.test(rawBodyCid) ? rawBodyCid : "");
    const effectiveBodyCid = /^temp[_-]/i.test(rawBodyCid) ? "" : rawBodyCid;
    const migrateToActiveSlot = Boolean(
      body.migrateToActiveSlot === true && !body.temporary && effectiveBodyCid
    );
    let ctx;
    try {
      ctx = resolveIsolatedSlotContext(req, {
        cid: effectiveBodyCid,
        allowUnownedTemp: Boolean(body.temporary),
        skipOriginRouting: migrateToActiveSlot,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }
    const continuingKnownTask = Boolean(
      !body.temporary && effectiveBodyCid && isKnownTaskConversation(ctx, resolveUpstreamCid(ctx) || ctx.cid)
    );
    const effectiveMode = continuingKnownTask ? "task" : requestedMode;

    // Task-mode migration safety guard: block moving pending-confirmation/running Tasks
    // and never silently degrade a Task chat onto a non-Task (e.g. Free) workspace.
    const willMigrateCrossSlot = Boolean(
      !body.temporary &&
        migrationManager &&
        ctx.logicalConv &&
        ctx.logicalConv.activeSlotId &&
        ctx.logicalConv.activeSlotId !== ctx.slotId
    );
    if (willMigrateCrossSlot && effectiveMode === "task") {
      const originId = ctx.logicalConv.activeSlotId;
      const upstreamForCheck = normalizeCid(ctx.logicalConv.upstreamConvId || ctx.cid);
      const hasRunningOriginTask = Array.from(streamJobs.values()).some(
        (j) =>
          !j.done &&
          !j.stopping &&
          j.slotId === originId &&
          (normalizeCid(j.cid) === upstreamForCheck || normalizeCid(j.cid) === normalizeCid(ctx.cid))
      );
      let hasPendingConfirm = false;
      try {
        const rawRec = slotPool?.localTextCache?.enabled
          ? slotPool.localTextCache.getRawConversationRecord?.(originId, upstreamForCheck)
          : null;
        if (rawRec?.taskMeta?.pendingConfirmation) hasPendingConfirm = true;
        if (!hasPendingConfirm && Array.isArray(rawRec?.turns)) {
          hasPendingConfirm = rawRec.turns.some(
            (t) =>
              t?.actionConfirmation?.status === "pending" ||
              (Array.isArray(t?.interactiveCards) && t.interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking))
          );
        }
      } catch {}
      if (hasRunningOriginTask || hasPendingConfirm) {
        sendWorkspaceError(
          req,
          res,
          createSlotError(
            409,
            "FORBIDDEN",
            "This Task is waiting for confirmation or running on another workspace. Complete or stop it before moving."
          )
        );
        return;
      }
      const destAccess = taskAccessFor(req, ctx.slotId, ctx.runtime);
      const destTier = normalizeAccountTier(slotPool.getSlotTier?.(ctx.slotId) || "");
      if (!destAccess.policyAllowed || destTier === "free") {
        sendWorkspaceError(
          req,
          res,
          createSlotError(
            403,
            "FORBIDDEN",
            "This workspace does not support Task mode. Choose a Pro/Ultra workspace or start a new Chat."
          )
        );
        return;
      }
    }

    // Pre-send exhaustion check: when continuing natively on an origin slot whose
    // fresh (<60s) quota is known exhausted, fail fast with 429 SLOT_QUOTA_EXHAUSTED
    // so the UI can offer immediate retry on the user's active workspace.
    if (!body.temporary && !migrateToActiveSlot && ctx.cid && !willMigrateCrossSlot) {
      const originRt = ctx.runtime;
      const originQuota = originRt?._quota || null;
      const originQuotaAt = Number(originRt?._quotaAt || 0);
      const isFreshExhausted = Boolean(
        originQuota &&
          originQuota.supported !== false &&
          originQuotaAt > 0 &&
          Date.now() - originQuotaAt < 60_000 &&
          (originQuota.fiveHour?.exhausted || originQuota.weekly?.exhausted)
      );
      if (isFreshExhausted) {
        originRt?.markQuotaStale?.();
        const quotaErr = createSlotError(
          429,
          "SLOT_QUOTA_EXHAUSTED",
          "This workspace has reached its usage quota. Switch or retry on your active workspace."
        );
        res.status(429).json({
          ok: false,
          code: "SLOT_QUOTA_EXHAUSTED",
          error: quotaErr.message,
          originSlotId: ctx.originSlotId || ctx.slotId,
          activeSlotId: ctx.activeSlotId || ctx.slotId,
          blockedUntil: originQuota.blockedUntil || null,
          canMigrateToActiveSlot: Boolean(
            ctx.originSlotId && ctx.activeSlotId && ctx.originSlotId !== ctx.activeSlotId
          ),
        });
        return;
      }
    }

    requestedModel = sanitizeRequestedModel(body.model, slotPool.getSlotTier?.(ctx.slotId) || "");

    // Task mode gate: real upstream capability + slot policy + task-allowed
    // model, all checked before any job/SSE state exists. Never degrade a
    // task send to chat/Auto.
    if (effectiveMode === "task") {
      if (body.temporary) {
        sendWorkspaceError(req, res, createSlotError(400, "FORBIDDEN", "Task mode is not available in temporary chats."));
        return;
      }
      const access = taskAccessFor(req, ctx.slotId, ctx.runtime);
      // Starting Task needs the real upstream toggle; following up in an
      // existing task conversation only needs policy (the toggle may not
      // render on a conversation page, so capability can read false).
      const taskGateOk =
        access.policyAllowed &&
        (access.capability || continuingKnownTask || (ctx.cid && isKnownTaskConversation(ctx, resolveUpstreamCid(ctx) || ctx.cid)));
      if (!taskGateOk) {
        sendWorkspaceError(
          req, res,
          createSlotError(403, "FORBIDDEN", !access.policyAllowed
            ? "Task mode is not enabled for your account on this slot. Please ask an administrator."
            : "Task mode is not available on this account upstream."),
        );
        return;
      }
      const slotTier = normalizeAccountTier(slotPool.getSlotTier?.(ctx.slotId) || "");
      const taskModel =
        coerceTaskModel(body.model, slotTier) ||
        (access.taskModePolicy === "enabled" ? coerceTaskModel(body.model, "plus") : null);
      if (!taskModel) {
        sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "Task mode needs a Helium, Neon, or Carbon model, which this account tier does not include."));
        return;
      }
      requestedModel = taskModel;
    }

    // Non-destructive staged-attachment validation + RPC degradation guard,
    // before any job/SSE state exists and before consuming anything: one
    // expired attachment reports per-item and leaves the rest resendable.
    const routeTools = normalizeRouteTools(body.tools);
    if (effectiveMode === "task" && routeTools.some((t) => ["image_gen", "video_gen", "music_gen"].includes(t))) {
      sendWorkspaceError(req, res, createSlotError(400, "FORBIDDEN", "Image, video, and music tools are not available in Task mode. Switch to Chat to use them."));
      return;
    }
    const chatTimeoutMs = effectiveMode === "task"
      ? Math.max(resolveChatTimeoutMs(routeTools), 600_000)
      : resolveChatTimeoutMs(routeTools);
    const uploadPlan = planStagedAttachments(ctx.userId, body.uploads);
    const dedupedUploads = [];
    {
      const seenUploadKeys = new Set();
      for (const entry of uploadPlan.entries) {
        const key = entry.uploadId || entry.uploadPath;
        if (key && seenUploadKeys.has(key)) continue;
        if (key) seenUploadKeys.add(key);
        dedupedUploads.push(entry.raw);
      }
    }
    if (dedupedUploads.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      sendWorkspaceError(
        req,
        res,
        createSlotError(400, "UNSUPPORTED_FILE", "You can attach up to 10 files per message.")
      );
      return;
    }
    if (uploadPlan.missingStagedOnly.length > 0) {
      sendWorkspaceError(req, res, stagedMissingError(uploadPlan.missingStagedOnly));
      return;
    }
    const thinkingKey = String(body.thinkingLevel ?? "").trim().toLowerCase();
    const hasNonDefaultThinking = ["fast", "low", "deep", "high"].includes(thinkingKey);
    if (
      uploadPlan.canPeek &&
      uploadPlan.willUseRpc &&
      (routeTools.length > 0 || Boolean(body.temporary) || hasNonDefaultThinking || effectiveMode === "task")
    ) {
      // Not all attachments are staged (e.g. >50MiB direct upload), so this
      // would fall to the Google-wire RPC path, which cannot carry tools,
      // temporary mode, or non-default thinking. Fail clearly instead of
      // silently sending a plain chat (or recording a temporary chat).
      const features = [
        ...(routeTools.length > 0 ? [`tools (${routeTools.join(", ")})`] : []),
        ...(body.temporary ? ["temporary chat"] : []),
        ...(hasNonDefaultThinking ? [`thinking level "${thinkingKey}"`] : []),
        ...(effectiveMode === "task" ? ["Task mode"] : []),
      ];
      sendWorkspaceError(
        req,
        res,
        createSlotError(
          400,
          "UNSUPPORTED_FILE",
          `Direct-upload attachments cannot carry ${features.join(
            ", "
          )}. Remove that setting or use attachments under 50 MB.`
        )
      );
      return;
    }
    try {
      assertUploadEntriesOwned(ctx.userId, uploadPlan.entries);
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }

    const requestId = String(body.requestId || "").trim() || generateRequestId("chat");
    const isTemporary = Boolean(body.temporary);
    if (isTemporary && bodyTempId) {
      // Bind tempId -> user now; upstream cid is bound on first frame, so
      // DELETE /temp/:tempId can resolve and dispose the real session.
      ctx.runtime?.markTempSession?.(bodyTempId);
      if (typeof slotPool.registerConversationOwner === "function") {
        slotPool.registerConversationOwner(bodyTempId, {
          slotId: ctx.slotId,
          userId: ctx.effectiveOwnerUserId || ctx.userId,
          isTemp: true,
        });
      }
    }
    if (isTemporary && ctx.cid && typeof slotPool.registerConversationOwner === "function") {
      slotPool.registerConversationOwner(ctx.cid, {
        slotId: ctx.slotId,
        userId: ctx.effectiveOwnerUserId || ctx.userId,
        isTemp: true,
      });
    }
    if (typeof slotPool.registerRequestOwner === "function") {
      slotPool.registerRequestOwner(requestId, {
        slotId: ctx.slotId,
        userId: ctx.userId,
        cid: ctx.cid,
      });
    }

    pruneStreamJobs();
    const jobController = new AbortController();
    const provisionalTitle = deriveProvisionalTitleFromPrompt(body.prompt);
    const assetOwnerId = ctx.effectiveOwnerUserId || ctx.userId;
    const job = {
      requestId,
      userId: ctx.userId,
      slotId: ctx.slotId,
      cid: normalizeCid(ctx.cid),
      localConvId: normalizeCid(ctx.logicalConv?.localConvId || ctx.cid),
      upstreamCid: normalizeCid(ctx.logicalConv?.upstreamConvId || ctx.cid),
      prompt: String(body.prompt || "").trim(),
      attachmentsMeta: buildTurnAttachmentsMeta(dedupedUploads, [], assetOwnerId),
      provisionalTitle,
      mode: effectiveMode,
      model: String(requestedModel || ""),
      isTemporary,
      startedAt: Date.now(),
      seq: 0,
      events: [],
      done: false,
      stopping: false,
      doneAt: 0,
      terminalEmitted: false,
      subscribers: new Set(),
      controller: jobController,
    };
    streamJobs.set(requestId, job);
    // Seed the pending user turn into cache immediately for existing
    // conversations too (previously only when a new cid arrived), so a
    // mid-generation leave/return restores the user's message.
    let seededPendingTurn = false;
    if (!isTemporary && job.cid && slotPool?.localTextCache?.enabled) {
      try {
        slotPool.localTextCache.upsertPendingConversation?.(ctx.slotId, job.cid, {
          userId: ctx.userId,
          prompt: body.prompt,
          mode: effectiveMode,
          model: requestedModel || "",
          userAttachments: job.attachmentsMeta,
        });
        seededPendingTurn = true;
      } catch {}
    }
    ctx.runtime?.registerAbort?.(requestId, jobController);
    if (!job.isTemporary) {
      emitUserWorkspaceEvent(ctx.userId, {
        reason: "job_started",
        cid: job.cid || `__pending__${requestId}`,
        requestId,
        active: true,
      });
    }

    let lastNotifiedCid = job.cid;
    const broadcastEvent = (eventName, data = {}) => {
      const safeEvent = String(eventName || "message").replace(/[\r\n]/g, "").trim() || "message";
      if (safeEvent === "heartbeat") {
        for (const sub of Array.from(job.subscribers)) {
          sub.sendComment(": keep-alive\n\n");
        }
        return true;
      }
      // Deleted mid-stream: never emit/register/cache anything further.
      if (job.deleted) return false;
      const payloadObj = data && typeof data === "object" ? { ...data } : { value: data };
      const nextCid = normalizeCid(payloadObj.cid || job.cid);
      if (nextCid && (isDeletedOnSlot(ctx.slotId, nextCid) || isDeletedAnySlot(nextCid) ||
                      isDeletedAnySlot(job.localConvId))) {
        job.deleted = true;
        return false;
      }
      if (nextCid) {
        job.cid = nextCid;
        if (!job.upstreamCid) job.upstreamCid = nextCid;
        if (nextCid !== lastNotifiedCid && !job.deleted && !isDeletedOnSlot(ctx.slotId, nextCid)) {
          lastNotifiedCid = nextCid;
          if (typeof slotPool.registerConversationOwner === "function") {
            slotPool.registerConversationOwner(nextCid, {
              slotId: ctx.slotId,
              userId: ctx.effectiveOwnerUserId || ctx.userId,
              isTemp: isTemporary,
              lastMessageAt: isTemporary ? 0 : (job.startedAt || Date.now()),
              mode: effectiveMode,
            });
          }
          if (effectiveMode === "task") {
            ctx.runtime?.rememberTaskCid?.(nextCid);
          }
          if (!isTemporary) {
            invalidateSlotListSwr(ctx.slotId);
            if (slotPool?.localTextCache?.enabled) {
              slotPool.localTextCache.upsertPendingConversation?.(ctx.slotId, nextCid, {
                userId: assetOwnerId,
                prompt: body.prompt,
                mode: effectiveMode,
                model: requestedModel || "",
                userAttachments: buildTurnAttachmentsMeta(dedupedUploads, stagedFiles, assetOwnerId),
              });
            }
            emitUserWorkspaceEvent(ctx.userId, {
              reason: "conversation_created",
              cid: nextCid,
              requestId,
              active: true,
            });
          }
        }
      }
      job.seq += 1;
      const enriched = {
        ...payloadObj,
        seq: job.seq,
        userId: ctx.userId,
        cid: nextCid,
        requestId,
      };
      updateJobSnapshot(job, safeEvent, enriched);
      const frame = { seq: job.seq, event: safeEvent, data: enriched };
      job.events.push(frame);
      if (job.events.length > MAX_JOB_EVENTS) {
        job.events.splice(0, job.events.length - MAX_JOB_EVENTS);
      }
      if (safeEvent === "done" || safeEvent === "error") {
        job.terminalEmitted = true;
      }
      for (const sub of Array.from(job.subscribers)) {
        sub.send(frame);
      }
      return true;
    };
    broadcastEvent.emit = broadcastEvent;
    broadcastEvent.writeComment = (comment = ": keep-alive\n\n") => {
      for (const sub of Array.from(job.subscribers)) {
        sub.sendComment(comment);
      }
    };
    broadcastEvent.heartbeat = broadcastEvent.writeComment;
    broadcastEvent.write = broadcastEvent.writeComment;

    // Attach initial HTTP POST response as subscriber #1 (CDN socket drops detach without killing generation!)
    attachResToStreamJob(job, req, res, { afterSeq: 0, heartbeatMs: sseHeartbeatIntervalMs });

    let activeSlotIdAfterSend = ctx.slotId;
    let activeRuntimeAfterSend = ctx.runtime;
    let stagedFiles = [];

    try {
      // Consume staged buffers only when the page-native attach path will use
      // them (every attachment staged), atomically: all-or-nothing, so a
      // last-moment expiry cannot half-consume the set. On the RPC path the
      // staged copies stay put, keeping the request resendable.
      if (uploadPlan.entries.length > 0 && (uploadPlan.allStaged || !uploadPlan.canPeek)) {
        const consumed = consumePlannedStaged(ctx.userId, uploadPlan);
        if (!consumed.ok) {
          throw stagedMissingError(
            uploadPlan.entries.filter((e) => consumed.missing.includes(e.uploadId))
          );
        }
        stagedFiles = consumed.files;
        job.attachmentsMeta = buildTurnAttachmentsMeta(dedupedUploads, stagedFiles, assetOwnerId);
      }

      let deferredDonePayload = null;
      let activeClientCid = normalizeCid(ctx.cid);
      const createStreamEmitter = (pinnedLocalCid = "") => {
        const fn = (eventName, data = {}) => {
          const safeEvent = String(eventName || "message").replace(/[\r\n]/g, "").trim() || "message";
          if (safeEvent === "heartbeat") {
            return broadcastEvent("heartbeat");
          }
          const payloadObj = data && typeof data === "object" ? { ...data } : { value: data };
          const clientCid = pinnedLocalCid || activeClientCid || normalizeCid(payloadObj.cid);
          if (clientCid && !activeClientCid) activeClientCid = clientCid;
          if (job.deleted) return false;
          if (safeEvent === "done" && migrationManager) {
            deferredDonePayload = {
              ...payloadObj,
              ...(clientCid ? { cid: clientCid } : {}),
            };
            return true;
          }
          return broadcastEvent(safeEvent, {
            ...payloadObj,
            ...(clientCid ? { cid: clientCid } : {}),
          });
        };
        fn.emit = fn;
        fn.writeComment = broadcastEvent.writeComment;
        fn.heartbeat = broadcastEvent.heartbeat;
        fn.write = broadcastEvent.write;
        return fn;
      };

      const logicalConv = !isTemporary ? ctx.logicalConv || null : null;
      const needsLazyMigration = Boolean(
        !isTemporary &&
          migrationManager &&
          logicalConv &&
          logicalConv.activeSlotId &&
          logicalConv.activeSlotId !== ctx.slotId
      );

      let result = null;
      let activeUpstreamCid = normalizeCid(logicalConv?.upstreamConvId || ctx.cid);
      let resolvedLocalCid = normalizeCid(logicalConv?.localConvId || ctx.cid);

      const computeSentUserTurnIndex = (
        slotForLookup,
        upstreamForLookup,
        localForLookup,
        turnFromResult,
        isFirstOrMigrated
      ) => {
        if (Number.isInteger(turnFromResult?.turnIndex) && turnFromResult.turnIndex >= 1) {
          return turnFromResult.turnIndex - 1;
        }
        if (isFirstOrMigrated) return 0;
        try {
          const rawRec = slotPool?.localTextCache?.enabled
            ? slotPool.localTextCache.getRawConversationRecord?.(slotForLookup, upstreamForLookup)
            : null;
          if (Array.isArray(rawRec?.turns)) {
            const len = rawRec.turns.length;
            if (len > 0 && rawRec.turns[len - 1]?.role === "user") {
              return len - 1;
            }
            return len;
          }
          if (migrationManager && localForLookup) {
            const dt = migrationManager.getDisplayTimelineWithMapping?.(localForLookup) || [];
            const lastUser = [...dt].reverse().find((t) => t?.role === "user");
            if (Number.isInteger(lastUser?.upstreamTurnIndex) && lastUser.upstreamTurnIndex >= 0) {
              return lastUser.upstreamTurnIndex;
            }
            if (Number.isInteger(lastUser?.turnIndex) && lastUser.turnIndex >= 0) {
              return lastUser.turnIndex;
            }
          }
        } catch {}
        return 0;
      };

      if (needsLazyMigration) {
        // Timeline backfill guard: if conversation_turns is empty for a legacy chat,
        // backfill from localTextCache so packed migration context is never empty.
        try {
          const existingTimeline = migrationManager.getCleanTimeline(resolvedLocalCid);
          if (!existingTimeline || existingTimeline.length === 0) {
            const originSlotForBackfill = logicalConv.activeSlotId;
            const originCidForBackfill = normalizeCid(logicalConv.upstreamConvId || ctx.cid);
            const rawRec = slotPool?.localTextCache?.enabled
              ? slotPool.localTextCache.getRawConversationRecord?.(originSlotForBackfill, originCidForBackfill)
              : null;
            if (Array.isArray(rawRec?.turns) && rawRec.turns.length > 0) {
              for (const t of rawRec.turns) {
                const role = t?.role === "user" ? "user" : "assistant";
                const md = String(t?.markdown ?? t?.text ?? "").trim();
                if (!md) continue;
                migrationManager.appendCleanTurn(resolvedLocalCid, {
                  role,
                  markdown: md,
                  attachmentsMeta: Array.isArray(t?.attachments) ? t.attachments : [],
                  sourceSlotId: originSlotForBackfill,
                  sourceUpstreamCid: originCidForBackfill,
                });
              }
            }
          }
        } catch {}

        // Only allow cross-slot failover for admins (prevents multi-tenant cross-slot leaks for normal users)
        let fallbackSlots = [];
        if (dbHandle && isAdminUser(req.user)) {
          try {
            fallbackSlots = dbHandle
              .prepare("SELECT id, name FROM gemini_slots WHERE enabled = 1 AND id != ? AND id != ?")
              .all(ctx.slotId, logicalConv.activeSlotId)
              .map((r) => ({ slotId: String(r.id), slotName: String(r.name || r.id) }));
          } catch {}
        }

        const turnAttachmentsMeta = buildTurnAttachmentsMeta(dedupedUploads, stagedFiles, assetOwnerId, {
          turnIndex: 0,
        });
        const migOutcome = await migrationManager.executeLazyMigrationOrSend({
          localConvId: resolvedLocalCid,
          ownerUserId: ctx.effectiveOwnerUserId || ctx.userId,
          targetSlotId: ctx.slotId,
          latestUserMessage: body.prompt,
          latestAttachmentsMeta: turnAttachmentsMeta,
          isTemporary: false,
          fallbackSlots,
          sendOnSlotFn: async ({ slotId: sendSlotId, upstreamConvId: sendUpstreamCid, prompt: sendPrompt }) => {
            const sendRuntime =
              sendSlotId === ctx.slotId
                ? ctx.runtime
                : slotPool.getSlotRuntime(sendSlotId, { createIfMissing: true });
            if (sendRuntime !== ctx.runtime) {
              sendRuntime.registerAbort?.(requestId, jobController);
            }
            const r = await chatApi.streamChatMessage(
              sendRuntime,
              {
                userId: ctx.userId,
                cid: sendUpstreamCid,
                requestId,
                prompt: sendPrompt,
                mode: effectiveMode,
                model: requestedModel,
                thinkingLevel: body.thinkingLevel,
                tools: body.tools,
                uploads: dedupedUploads,
                stagedFiles,
                timeoutMs: chatTimeoutMs,
                gemId: body.gemId,
                temporary: false,
                imageAspectRatio: body.imageAspectRatio,
                imageFormat: body.imageFormat,
                signal: jobController.signal,
                heartbeatIntervalMs: sseHeartbeatIntervalMs,
              },
              createStreamEmitter(resolvedLocalCid)
            );
            return {
              ...r,
              upstreamConvId: normalizeCid(r?.cid || ""),
              assistantMarkdown: r?.turn?.markdown ?? "",
              thinking: r?.turn?.thinking || {},
              extra: buildTurnExtra(r?.turn),
            };
          },
        });

        result = migOutcome.result;
        activeSlotIdAfterSend = migOutcome.toSlotId || ctx.slotId;
        activeRuntimeAfterSend =
          activeSlotIdAfterSend === ctx.slotId
            ? ctx.runtime
            : slotPool.getSlotRuntime(activeSlotIdAfterSend, { createIfMissing: true });
        activeUpstreamCid = normalizeCid(migOutcome.upstreamConvId || result?.cid || "");
        // Ensure destination user_conversations row carries local_conv_id so the
        // unified sidebar deduplicates old and new hops onto one row.
        if (dbHandle && activeUpstreamCid && resolvedLocalCid) {
          try {
            const nowTs = Date.now();
            dbHandle
              .prepare(
                `INSERT INTO user_conversations(slot_id, cid, user_id, created_at, updated_at, last_message_at, local_conv_id, mode)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(slot_id, cid) DO UPDATE SET
                   local_conv_id = excluded.local_conv_id,
                   updated_at = excluded.updated_at,
                   last_message_at = excluded.last_message_at,
                   mode = CASE WHEN excluded.mode <> '' THEN excluded.mode ELSE user_conversations.mode END`
              )
              .run(
                activeSlotIdAfterSend,
                activeUpstreamCid,
                ctx.effectiveOwnerUserId || ctx.userId,
                nowTs,
                nowTs,
                nowTs,
                resolvedLocalCid,
                effectiveMode
              );
          } catch {}
        }
      } else {
        const executeDirectSend = async () => {
          const sendUpstreamCid = !isTemporary && logicalConv?.upstreamConvId ? logicalConv.upstreamConvId : ctx.cid;
          result = await chatApi.streamChatMessage(
            ctx.runtime,
            {
              userId: ctx.userId,
              cid: sendUpstreamCid,
              requestId,
              prompt: body.prompt,
              mode: effectiveMode,
              model: requestedModel,
              thinkingLevel: body.thinkingLevel,
              tools: body.tools,
              uploads: dedupedUploads,
              stagedFiles,
              timeoutMs: chatTimeoutMs,
              gemId: body.gemId,
              temporary: isTemporary,
              tempId: bodyTempId,
              imageAspectRatio: body.imageAspectRatio,
              imageFormat: body.imageFormat,
              signal: jobController.signal,
              heartbeatIntervalMs: sseHeartbeatIntervalMs,
            },
            createStreamEmitter(resolvedLocalCid)
          );

          activeUpstreamCid = normalizeCid(result?.cid || sendUpstreamCid || job.cid);
          if (isTemporary && bodyTempId && activeUpstreamCid) {
            // tempId -> upstream cid binding for reliable disposal.
            ctx.runtime?.markTempSession?.(activeUpstreamCid);
            if (typeof slotPool.registerTempAlias === "function") {
              slotPool.registerTempAlias(bodyTempId, activeUpstreamCid, ctx.slotId);
            }
          }
          if (!resolvedLocalCid) resolvedLocalCid = activeUpstreamCid;

          if (!job.deleted && !isTemporary && migrationManager && resolvedLocalCid) {
            try {
              migrationManager.ensureLogicalConversation({
                localConvId: resolvedLocalCid,
                ownerUserId: ctx.effectiveOwnerUserId || ctx.userId,
                title: provisionalTitle || "New chat",
                activeSlotId: ctx.slotId,
                upstreamConvId: activeUpstreamCid || resolvedLocalCid,
                mode: effectiveMode,
                model: requestedModel || "",
                touch: true,
              });
              const directSentUserTurnIndex = computeSentUserTurnIndex(
                ctx.slotId,
                activeUpstreamCid || resolvedLocalCid,
                resolvedLocalCid,
                result?.turn,
                !ctx.cid
              );
              const turnAttachmentsMeta = buildTurnAttachmentsMeta(dedupedUploads, stagedFiles, assetOwnerId, {
                turnIndex: directSentUserTurnIndex,
              });
              migrationManager.appendCleanTurn(resolvedLocalCid, {
                role: "user",
                markdown: String(body.prompt || ""),
                attachmentsMeta: turnAttachmentsMeta,
                sourceSlotId: ctx.slotId,
                sourceUpstreamCid: activeUpstreamCid || resolvedLocalCid,
              });
              if (result?.turn && typeof result.turn.markdown === "string") {
                const alignedDirectTurn = alignModelTurnMediaCoords(result.turn, directSentUserTurnIndex + 1);
                result.turn = alignedDirectTurn;
                migrationManager.appendCleanTurn(resolvedLocalCid, {
                  role: "assistant",
                  markdown: alignedDirectTurn.markdown,
                  thinking: alignedDirectTurn.thinking || {},
                  extra: buildTurnExtra(alignedDirectTurn),
                  sourceSlotId: ctx.slotId,
                  sourceUpstreamCid: activeUpstreamCid || resolvedLocalCid,
                });
              }
            } catch {}
          }
        };

        if (!isTemporary && migrationManager && resolvedLocalCid) {
          await migrationManager.withMigrationLock(resolvedLocalCid, executeDirectSend);
        } else {
          await executeDirectSend();
        }
      }

      if (deferredDonePayload && !job.terminalEmitted && !job.deleted) {
        broadcastEvent("done", {
          ...deferredDonePayload,
        });
      }

      const finalCid = normalizeCid(resolvedLocalCid || activeUpstreamCid || result?.cid || job.cid);
      const ownerRegisterCid = normalizeCid(activeUpstreamCid || finalCid);
      const deletedDuringStream = Boolean(
        job.deleted || isDeletedOnSlot(activeSlotIdAfterSend, ownerRegisterCid) ||
        isDeletedOnSlot(ctx.slotId, ctx.cid) || isDeletedOnSlot(activeSlotIdAfterSend, finalCid)
      );
      if (!deletedDuringStream && ownerRegisterCid && typeof slotPool.registerConversationOwner === "function") {
        const doneTs = Date.now();
        slotPool.registerConversationOwner(ownerRegisterCid, {
          slotId: activeSlotIdAfterSend,
          userId: ctx.effectiveOwnerUserId || ctx.userId,
          isTemp: isTemporary,
          lastMessageAt: isTemporary ? 0 : doneTs,
          mode: effectiveMode,
        });
        if (effectiveMode === "task") {
          activeRuntimeAfterSend?.rememberTaskCid?.(ownerRegisterCid);
        }
      }
      const sentUserTurnIndex = computeSentUserTurnIndex(
        activeSlotIdAfterSend,
        ownerRegisterCid,
        finalCid,
        result?.turn,
        !ctx.cid || needsLazyMigration
      );
      const sentModelTurnIndex = sentUserTurnIndex >= 0 ? sentUserTurnIndex + 1 : -1;
      if (result?.turn && sentModelTurnIndex >= 0) {
        result.turn = alignModelTurnMediaCoords(result.turn, sentModelTurnIndex);
      }
      if (!deletedDuringStream && !isTemporary && ownerRegisterCid) {
        // Cross-device: persist upload bytes bound to this conversation
        // (both upstream and local alias when they differ).
        persistUploadAssets(ctx, stagedFiles, ownerRegisterCid, activeSlotIdAfterSend, {
          turnIndex: sentUserTurnIndex,
        });
        if (finalCid && finalCid !== ownerRegisterCid) {
          persistUploadAssets(ctx, stagedFiles, finalCid, activeSlotIdAfterSend, {
            turnIndex: sentUserTurnIndex,
          });
        }
      }
      if (!deletedDuringStream && !isTemporary && ownerRegisterCid && result?.turn) {
        // Auto-fetch generated/canvas files and turn.media into the 30-day
        // server caches as soon as the turn returns.
        scheduleFilePrefetch(
          activeRuntimeAfterSend || ctx.runtime,
          ctx.effectiveOwnerUserId || ctx.userId,
          ownerRegisterCid,
          [result.turn]
        );
        scheduleMediaPrefetch(
          activeRuntimeAfterSend || ctx.runtime,
          ctx.effectiveOwnerUserId || ctx.userId,
          ownerRegisterCid,
          [result.turn]
        );
        recordTurnMediaAssets({ ...ctx, slotId: activeSlotIdAfterSend }, ownerRegisterCid, result.turn, body.prompt);
        slotPool.updateConversationMeta?.(activeSlotIdAfterSend, ownerRegisterCid, {
          // Follow-ups must not clobber a renamed/official title.
          title: ctx.cid ? null : provisionalTitle || null,
          lastMessageAt: Date.now(),
          snippet: String(result.turn.markdown || "").slice(0, 200) || null,
          mode: effectiveMode,
        });
      }
      invalidateSlotListSwr(activeSlotIdAfterSend);
      if (!deletedDuringStream && !isTemporary) {
        activeRuntimeAfterSend?.schedulePostSendQuotaRefresh?.();
      }
      const hasTurnContent = Boolean(
        result?.turn &&
          (String(result.turn.markdown || "").trim() ||
            (Array.isArray(result.turn.media) && result.turn.media.length > 0) ||
            (Array.isArray(result.turn.generatedFiles) && result.turn.generatedFiles.length > 0) ||
            (Array.isArray(result.turn.canvases) && result.turn.canvases.length > 0) ||
            (Array.isArray(result.turn.interactiveCards) && result.turn.interactiveCards.length > 0))
      );
      if (!deletedDuringStream && !isTemporary && ownerRegisterCid && slotPool?.localTextCache?.enabled) {
        if (result?.turn && (!result?.stopped || hasTurnContent)) {
          const mediaUrlMap = extractMediaUrlMapFromTurn(result.turn, activeRuntimeAfterSend, ownerRegisterCid);
          slotPool.localTextCache.appendChatTurnText(activeSlotIdAfterSend, ownerRegisterCid, {
            userId: assetOwnerId,
            prompt: body.prompt,
            modelTurn: result.turn,
            model: requestedModel || "",
            mode: effectiveMode,
            hasComputerUse: Boolean(result?.hasComputer),
            stopped: Boolean(result?.stopped),
            isContinuation: Boolean(ctx.cid) && !needsLazyMigration,
            mediaUrlMap,
            userAttachments: buildTurnAttachmentsMeta(dedupedUploads, stagedFiles, assetOwnerId, {
              turnIndex: sentUserTurnIndex,
            }),
          });
          scheduleSmartTitleSync(activeSlotIdAfterSend, ownerRegisterCid, provisionalTitle);
        } else if (result?.stopped) {
          slotPool.localTextCache.markConversationStopped?.(activeSlotIdAfterSend, ownerRegisterCid);
        }
      }
      if (routeTools.length > 0) {
        logMediaRouteOutcome({
          route: "chat/stream",
          tool: routeTools.join("/"),
          durationMs: Date.now() - job.startedAt,
          mediaCount: countTurnMedia(result),
          outcome: result?.stopped ? "stopped" : "ok",
        });
      }
    } catch (err) {
      // Resend-safe: a failed send restores its staged attachments instead of
      // leaving the client with dead uploadIds.
      restoreStagedFiles(ctx.userId, stagedFiles);
      if (routeTools.length > 0) {
        logMediaRouteOutcome({
          route: "chat/stream",
          tool: routeTools.join("/"),
          durationMs: Date.now() - job.startedAt,
          mediaCount: 0,
          outcome: "error",
          code: String(err?.code || ""),
        });
      }
      if (!isTemporary && job.cid && slotPool?.localTextCache?.enabled) {
        const isPreSubmitError = Boolean(
          err?.code === "TASK_TOGGLE_UNVERIFIED" ||
            err?.code === "TOOL_ACTIVATION_FAILED" ||
            err?.code === "PROMPT_NOT_IN_COMPOSER" ||
            /not sent/i.test(String(err?.message || ""))
        );
        if (seededPendingTurn && isPreSubmitError) {
          slotPool.localTextCache.invalidateConversationText?.(ctx.slotId, job.cid);
        } else {
          slotPool.localTextCache.markConversationStopped?.(ctx.slotId, job.cid);
        }
      }
      invalidateSlotListSwr(ctx.slotId);
      if (!job.terminalEmitted) {
        if (String(err?.code || "").toUpperCase() === "MIGRATION_MESSAGE_TOO_LARGE") {
          const safeMsg =
            String(err?.message || "").trim() ||
            "This message exceeds the single cross-slot migration protocol limit and was not sent upstream. Please shorten it or split it and try again.";
          broadcastEvent("error", {
            code: "MIGRATION_MESSAGE_TOO_LARGE",
            status: 413,
            preserveDraft: true,
            message: safeMsg,
            error: safeMsg,
          });
        } else {
          const mapped = classifySlotError(err);
          const isQuotaExhausted = mapped.code === "SLOT_QUOTA_EXHAUSTED";
          if (isQuotaExhausted) {
            ctx.runtime?.markQuotaStale?.();
          }
          broadcastEvent("error", {
            code: mapped.code,
            status: mapped.status,
            message: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
            error: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
            ...(isQuotaExhausted
              ? {
                  originSlotId: ctx.originSlotId || ctx.slotId,
                  activeSlotId: ctx.activeSlotId || ctx.slotId,
                  canMigrateToActiveSlot: Boolean(
                    ctx.originSlotId && ctx.activeSlotId && ctx.originSlotId !== ctx.activeSlotId
                  ),
                }
              : {}),
            ...(err?.reason ? { reason: String(err.reason) } : {}),
            ...(typeof err?.showRetry === "boolean" ? { showRetry: err.showRetry } : {}),
          });
        }
      }
    } finally {
      job.done = true;
      job.doneAt = Date.now();
      if (!job.isTemporary && !job.deleted) {
        emitUserWorkspaceEvent(ctx.userId, {
          reason: "job_done",
          cid: job.cid || "",
          requestId,
          active: false,
        });
      }
      if (job.orphanTimer) {
        clearTimeout(job.orphanTimer);
        job.orphanTimer = null;
      }
      for (const sub of Array.from(job.subscribers)) {
        sub.close();
      }
      if (typeof slotPool.clearRequestOwner === "function") {
        slotPool.clearRequestOwner(requestId);
      }
      ctx.runtime?.clearAbort?.(requestId);
      if (activeRuntimeAfterSend && activeRuntimeAfterSend !== ctx.runtime) {
        activeRuntimeAfterSend.clearAbort?.(requestId);
      }
    }
  });

  // Lightweight O(1) RAM status check for an active/recent stream job (resolves __pending__<requestId> -> real cid cleanly!)
  geminiSubRouter.get("/chat/stream/:requestId/status", (req, res) => {
    try {
      const reqId = String(req.params.requestId || "").trim();
      const ctx = resolveIsolatedSlotContext(req, { allowDuringLogin: true });
      const job = streamJobs.get(reqId);
      if (!job) {
        sendWorkspaceError(req, res, createSlotError(404, "NOT_FOUND", "The streaming session has ended or does not exist"));
        return;
      }
      if (job.userId && job.userId !== ctx.userId && !isAdminUser(req.user)) {
        sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "You do not have permission to access another user's streaming task"));
        return;
      }
      res.json({
        ok: true,
        requestId: job.requestId,
        cid: normalizeCid(job.cid),
        done: Boolean(job.done),
        stopping: Boolean(job.stopping),
        isGenerating: !job.done && !job.stopping,
        mode: job.mode || "chat",
        model: job.model || "",
        provisionalTitle: job.provisionalTitle || "",
        startedAt: job.startedAt || 0,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  // Read-only SSE resume endpoint for long Chat/Task streams across CDN/EdgeOne socket timeouts (zero mutation replay!)
  geminiSubRouter.get("/chat/stream/:requestId", (req, res) => {
    try {
      const reqId = String(req.params.requestId || "").trim();
      const ctx = resolveIsolatedSlotContext(req, { allowDuringLogin: true });
      const job = streamJobs.get(reqId);
      if (!job) {
        sendWorkspaceError(req, res, createSlotError(404, "NOT_FOUND", "The streaming session has ended or does not exist"));
        return;
      }
      if (job.userId && job.userId !== ctx.userId && !isAdminUser(req.user)) {
        sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "You do not have permission to access another user's streaming task"));
        return;
      }
      const afterSeq = Number(req.query?.afterSeq ?? req.headers["last-event-id"] ?? 0) || 0;
      attachResToStreamJob(job, req, res, { afterSeq, heartbeatMs: sseHeartbeatIntervalMs });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.post("/chat/stop", async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      let requestId = String(body.requestId ?? "").trim();
      let rawBodyCid = String(body.cid ?? "").trim();
      if (rawBodyCid.startsWith("__pending__")) {
        const extractedReqId = rawBodyCid.slice("__pending__".length).trim();
        if (!requestId && extractedReqId) requestId = extractedReqId;
        rawBodyCid = "";
      }
      const ctx = resolveIsolatedSlotContext(req, { cid: rawBodyCid, allowDuringLogin: true });

      if (requestId && typeof slotPool.getRequestOwner === "function") {
        const owner = slotPool.getRequestOwner(requestId);
        if (owner && owner.userId && owner.userId !== ctx.userId && !isAdminUser(req.user)) {
          throw createSlotError(403, "FORBIDDEN", "You do not have permission to stop another user's generation request");
        }
      }

      if (requestId && streamJobs.has(requestId)) {
        const j = streamJobs.get(requestId);
        if (j.userId && j.userId !== ctx.userId && !isAdminUser(req.user)) {
          throw createSlotError(403, "FORBIDDEN", "You do not have permission to stop another user's generation request");
        }
      }
      // Collect matching stream jobs by requestId AND/OR by cid+userId so stopping works even after refresh or stale requestId
      const matchedJobs = [];
      if (requestId && streamJobs.has(requestId)) {
        matchedJobs.push(streamJobs.get(requestId));
      }
      const upstreamCid = resolveUpstreamCid(ctx);
      if (ctx.cid || upstreamCid) {
        const targetCid = normalizeCid(ctx.cid);
        for (const j of streamJobs.values()) {
          const jCid = normalizeCid(j.cid);
          if (
            !j.done &&
            j.slotId === ctx.slotId &&
            (j.userId === ctx.userId || isAdminUser(req.user)) &&
            ((targetCid && jCid === targetCid) || (upstreamCid && jCid === upstreamCid)) &&
            !matchedJobs.includes(j)
          ) {
            matchedJobs.push(j);
            if (!requestId) requestId = j.requestId;
          }
        }
      }

      for (const job of matchedJobs) {
        job.stopping = true;
        if (!job.done) {
          job.done = true;
          job.doneAt = Date.now();
        }
        if (!job.controller.signal.aborted) {
          try {
            job.controller.abort("USER_STOP");
          } catch {}
        }
      }

      const result = await chatApi.stopGeneration(ctx.runtime, {
        requestId,
        cid: upstreamCid,
        userId: ctx.userId,
        isAdmin: isAdminUser(req.user),
      });

      const resolvedCid = normalizeCid(result?.cid || upstreamCid);
      invalidateSlotListSwr(ctx.slotId);
      if (resolvedCid && slotPool?.localTextCache?.enabled) {
        slotPool.localTextCache.markConversationStopped?.(ctx.slotId, resolvedCid);
      }

      res.json({
        ok: true,
        stopped: true,
        ...result,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.post("/conversations/:cid/turns/:turnIndex/edit", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    let ctx;
    let turnIndex;
    let upstreamTurnIndex;
    try {
      ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      turnIndex = parseTurnIndexParam(req.params.turnIndex);
      if (isPendingLazyMigration(ctx)) {
        throw createSlotError(
          409,
          "SLOT_MIGRATION_REQUIRED",
          "This chat is on the old slot. Send a new message first to complete the seamless migration, then edit historical turns."
        );
      }
      ({ upstreamTurnIndex } = resolveMappedUpstreamTurnIndex(ctx, turnIndex));
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }

    const requestId = String(body.requestId || "").trim() || generateRequestId("edit");
    if (typeof slotPool.registerRequestOwner === "function") {
      slotPool.registerRequestOwner(requestId, { slotId: ctx.slotId, userId: ctx.userId, cid: ctx.cid });
    }

    const sse = createSseSession(req, res, {
      userId: ctx.userId,
      cid: ctx.cid,
      pinCid: hasMigratedAlias(ctx),
      requestId,
      heartbeatIntervalMs: sseHeartbeatIntervalMs,
      onCidResolved: (resolvedCid) => {
        if (resolvedCid && typeof slotPool.registerConversationOwner === "function") {
          slotPool.registerConversationOwner(resolvedCid, {
            slotId: ctx.slotId,
            userId: ctx.effectiveOwnerUserId || ctx.userId,
            isTemp: Boolean(ctx.runtime?.isTempSession?.(resolvedCid)),
          });
        }
      },
    });

    try {
      const upstreamCid = ctx.logicalConv?.upstreamConvId || ctx.cid;
      resolvedAssetStore?.purgeGeneratedMediaFromTurn?.({
        cid: upstreamCid,
        slotId: ctx.slotId,
        minTurnIndex: upstreamTurnIndex,
      });
      if (ctx.cid && normalizeCid(ctx.cid) !== normalizeCid(upstreamCid)) {
        resolvedAssetStore?.purgeGeneratedMediaFromTurn?.({
          cid: ctx.cid,
          slotId: ctx.slotId,
          minTurnIndex: turnIndex,
        });
      }
      const editRes = await chatApi.editUserTurn(
        ctx.runtime,
        {
          userId: ctx.userId,
          cid: upstreamCid,
          requestId,
          turnIndex: upstreamTurnIndex,
          prompt: body.prompt,
          signal: sse.signal,
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
        },
        sse.emit
      );
      if (migrationManager && ctx.cid) {
        try {
          migrationManager.syncEditAndResendTimeline(ctx.cid, turnIndex, {
            newUserMarkdown: String(body.prompt || ""),
            newAssistantMarkdown: editRes?.turn?.markdown,
            thinking: editRes?.turn?.thinking || {},
            extra: buildTurnExtra(editRes?.turn),
            sourceSlotId: ctx.slotId,
            sourceUpstreamCid: upstreamCid,
          });
        } catch {}
      }
      const editConvMode = isKnownTaskConversation(ctx, upstreamCid)
        ? "task"
        : normalizeChatMode(ctx.logicalConv?.mode);
      slotPool.updateConversationMeta?.(ctx.slotId, upstreamCid, {
        lastMessageAt: Date.now(),
        snippet: String(editRes?.turn?.markdown || "").slice(0, 200) || null,
        mode: editConvMode,
      });
      if (migrationManager && ctx.cid) {
        try {
          migrationManager.ensureLogicalConversation({
            localConvId: ctx.cid,
            ownerUserId: ctx.effectiveOwnerUserId || ctx.userId,
            activeSlotId: ctx.slotId,
            upstreamConvId: upstreamCid,
            mode: editConvMode,
            touch: true,
          });
        } catch {}
      }
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      invalidateSlotListSwr(ctx.slotId);
    } catch (err) {
      sse.emitErrorOnce(err);
    } finally {
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, ctx.logicalConv?.upstreamConvId || ctx.cid);
      invalidateSlotListSwr(ctx.slotId);
      slotPool.clearRequestOwner?.(requestId);
      sse.close();
    }
  });

  geminiSubRouter.post("/conversations/:cid/turns/:turnIndex/regenerate", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    let ctx;
    let turnIndex;
    let upstreamTurnIndex;
    try {
      ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      turnIndex = parseTurnIndexParam(req.params.turnIndex);
      if (isPendingLazyMigration(ctx)) {
        throw createSlotError(
          409,
          "SLOT_MIGRATION_REQUIRED",
          "This chat is on the old slot. Send a new message first to complete the seamless migration, then regenerate the reply."
        );
      }
      ({ upstreamTurnIndex } = resolveMappedUpstreamTurnIndex(ctx, turnIndex));
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }

    const requestId = String(body.requestId || "").trim() || generateRequestId("regen");
    if (typeof slotPool.registerRequestOwner === "function") {
      slotPool.registerRequestOwner(requestId, { slotId: ctx.slotId, userId: ctx.userId, cid: ctx.cid });
    }

    const sse = createSseSession(req, res, {
      userId: ctx.userId,
      cid: ctx.cid,
      pinCid: hasMigratedAlias(ctx),
      requestId,
      heartbeatIntervalMs: sseHeartbeatIntervalMs,
      onCidResolved: (resolvedCid) => {
        if (resolvedCid && typeof slotPool.registerConversationOwner === "function") {
          slotPool.registerConversationOwner(resolvedCid, {
            slotId: ctx.slotId,
            userId: ctx.effectiveOwnerUserId || ctx.userId,
            isTemp: Boolean(ctx.runtime?.isTempSession?.(resolvedCid)),
          });
        }
      },
    });

    try {
      const upstreamCid = ctx.logicalConv?.upstreamConvId || ctx.cid;
      resolvedAssetStore?.purgeGeneratedMediaFromTurn?.({
        cid: upstreamCid,
        slotId: ctx.slotId,
        exactTurnIndex: upstreamTurnIndex,
      });
      if (ctx.cid && normalizeCid(ctx.cid) !== normalizeCid(upstreamCid)) {
        resolvedAssetStore?.purgeGeneratedMediaFromTurn?.({
          cid: ctx.cid,
          slotId: ctx.slotId,
          exactTurnIndex: turnIndex,
        });
      }
      const regenRes = await chatApi.regenerateTurn(
        ctx.runtime,
        {
          userId: ctx.userId,
          cid: upstreamCid,
          requestId,
          turnIndex: upstreamTurnIndex,
          signal: sse.signal,
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
        },
        sse.emit
      );
      if (migrationManager && ctx.cid && regenRes?.turn?.markdown !== undefined) {
        try {
          migrationManager.syncRegenerateTimeline(ctx.cid, {
            displayTurnIndex: turnIndex,
            newAssistantMarkdown: regenRes.turn.markdown,
            thinking: regenRes.turn.thinking || {},
            sourceSlotId: ctx.slotId,
            sourceUpstreamCid: upstreamCid,
          });
        } catch {}
      }
      const regenConvMode = isKnownTaskConversation(ctx, upstreamCid)
        ? "task"
        : normalizeChatMode(ctx.logicalConv?.mode);
      slotPool.updateConversationMeta?.(ctx.slotId, upstreamCid, {
        lastMessageAt: Date.now(),
        snippet: String(regenRes?.turn?.markdown || "").slice(0, 200) || null,
        mode: regenConvMode,
      });
      if (migrationManager && ctx.cid) {
        try {
          migrationManager.ensureLogicalConversation({
            localConvId: ctx.cid,
            ownerUserId: ctx.effectiveOwnerUserId || ctx.userId,
            activeSlotId: ctx.slotId,
            upstreamConvId: upstreamCid,
            mode: regenConvMode,
            touch: true,
          });
        } catch {}
      }
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
    } catch (err) {
      sse.emitErrorOnce(err);
    } finally {
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, ctx.logicalConv?.upstreamConvId || ctx.cid);
      slotPool.clearRequestOwner?.(requestId);
      sse.close();
    }
  });

  geminiSubRouter.post("/conversations/:cid/turns/:turnIndex/draft", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const upstreamCid = resolveUpstreamCid(ctx);
      const turnIndex = parseTurnIndexParam(req.params.turnIndex);
      const { upstreamTurnIndex } = resolveMappedUpstreamTurnIndex(ctx, turnIndex);
      const draftIndex = Number(req.body?.draftIndex ?? 0);
      const result = await chatApi.switchDraft(ctx.runtime, {
        userId: ctx.userId,
        cid: upstreamCid,
        turnIndex: upstreamTurnIndex,
        draftIndex,
        signal: tracker.signal,
      });
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      res.json({
        ok: true,
        ...result,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/conversations/:cid/turns/:turnIndex/modify", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    let ctx;
    let turnIndex;
    let upstreamTurnIndex;
    let validStyle;
    try {
      ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      turnIndex = parseTurnIndexParam(req.params.turnIndex);
      validStyle = validateModifyStyle(body.style);
      if (isPendingLazyMigration(ctx)) {
        throw createSlotError(
          409,
          "SLOT_MIGRATION_REQUIRED",
          "This chat is on the old slot. Send a new message first to complete the seamless migration, then adjust the reply style."
        );
      }
      ({ upstreamTurnIndex } = resolveMappedUpstreamTurnIndex(ctx, turnIndex));
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }

    const requestId = String(body.requestId || "").trim() || generateRequestId("mod");
    if (typeof slotPool.registerRequestOwner === "function") {
      slotPool.registerRequestOwner(requestId, { slotId: ctx.slotId, userId: ctx.userId, cid: ctx.cid });
    }

    const sse = createSseSession(req, res, {
      userId: ctx.userId,
      cid: ctx.cid,
      pinCid: hasMigratedAlias(ctx),
      requestId,
      heartbeatIntervalMs: sseHeartbeatIntervalMs,
      onCidResolved: (resolvedCid) => {
        if (resolvedCid && typeof slotPool.registerConversationOwner === "function") {
          slotPool.registerConversationOwner(resolvedCid, {
            slotId: ctx.slotId,
            userId: ctx.effectiveOwnerUserId || ctx.userId,
            isTemp: Boolean(ctx.runtime?.isTempSession?.(resolvedCid)),
          });
        }
      },
    });

    const upstreamCid = resolveUpstreamCid(ctx);
    try {
      resolvedAssetStore?.purgeGeneratedMediaFromTurn?.({
        cid: upstreamCid,
        slotId: ctx.slotId,
        exactTurnIndex: upstreamTurnIndex,
      });
      if (ctx.cid && normalizeCid(ctx.cid) !== normalizeCid(upstreamCid)) {
        resolvedAssetStore?.purgeGeneratedMediaFromTurn?.({
          cid: ctx.cid,
          slotId: ctx.slotId,
          exactTurnIndex: turnIndex,
        });
      }
      const modRes = await chatApi.modifyResponse(
        ctx.runtime,
        {
          userId: ctx.userId,
          cid: upstreamCid,
          requestId,
          turnIndex: upstreamTurnIndex,
          style: validStyle,
          signal: sse.signal,
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
        },
        sse.emit
      );
      if (migrationManager && ctx.cid && modRes?.turn?.markdown !== undefined) {
        try {
          migrationManager.syncRegenerateTimeline(ctx.cid, {
            displayTurnIndex: turnIndex,
            newAssistantMarkdown: modRes.turn.markdown,
            thinking: modRes.turn.thinking || {},
            sourceSlotId: ctx.slotId,
            sourceUpstreamCid: upstreamCid,
          });
        } catch {}
      }
      const modConvMode = isKnownTaskConversation(ctx, upstreamCid)
        ? "task"
        : normalizeChatMode(ctx.logicalConv?.mode);
      slotPool.updateConversationMeta?.(ctx.slotId, upstreamCid, {
        lastMessageAt: Date.now(),
        snippet: String(modRes?.turn?.markdown || "").slice(0, 200) || null,
        mode: modConvMode,
      });
      if (migrationManager && ctx.cid) {
        try {
          migrationManager.ensureLogicalConversation({
            localConvId: ctx.cid,
            ownerUserId: ctx.effectiveOwnerUserId || ctx.userId,
            activeSlotId: ctx.slotId,
            upstreamConvId: upstreamCid,
            mode: modConvMode,
            touch: true,
          });
        } catch {}
      }
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
    } catch (err) {
      sse.emitErrorOnce(err);
    } finally {
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      slotPool.clearRequestOwner?.(requestId);
      sse.close();
    }
  });

  geminiSubRouter.post("/conversations/:cid/turns/:turnIndex/feedback", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const upstreamCid = resolveUpstreamCid(ctx);
      const turnIndex = parseTurnIndexParam(req.params.turnIndex);
      const rating = validateFeedbackRating(req.body?.rating);
      const result = await chatApi.submitFeedback(ctx.runtime, {
        userId: ctx.userId,
        cid: upstreamCid,
        turnIndex,
        rating,
        signal: tracker.signal,
      });
      res.json({
        ok: true,
        ...result,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.get("/conversations/:cid/generated-file", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid, allowInternalSharedRead: true });
      const upstreamCid = resolveUpstreamCid(ctx);
      const rawTurnIdx = req.query?.turnIndex;
      const turnIndex = rawTurnIdx !== undefined && rawTurnIdx !== "" ? Number.parseInt(String(rawTurnIdx), 10) : -1;
      const rawFileIdx = req.query?.fileIndex;
      const fileIndex = rawFileIdx !== undefined && rawFileIdx !== "" ? Number.parseInt(String(rawFileIdx), 10) : 0;
      const filename = String(req.query?.filename || "").trim();
      const source = String(req.query?.source || "").trim();
      const canvasId = String(req.query?.canvasId || "").trim();
      const format = String(req.query?.format || "").trim();
      const queryFileId = String(req.query?.fileId || "").trim();
      // Enrich canvas/generated-file metadata from the local text cache OR
      // (when LOCAL_TEXT_CACHE=0, cache misses, or conversation was migrated)
      // from migrationManager's clean timeline (conversation_turns.extra_json).
      // Also routes pre-migration turns to their original (source_slot_id,
      // source_upstream_cid) so >30d re-fetch hits the upstream chat where
      // the Canvas or generated file actually lives.
      let canvasContent = "";
      let docTitle = "";
      let blockIndex = 0;
      let chipLocator = null;
      let fileId = "";
      let previewTable = null;
      let resolvedSource = source;
      let resolvedCanvasId = canvasId;
      let targetRuntime = ctx.runtime;
      let targetCid = upstreamCid;
      let targetTurnIndex = turnIndex;
      let foundFileMeta = false;
      try {
        const localCache = slotPool?.localTextCache?.enabled ? slotPool.localTextCache : null;
        // Raw record, NOT getConversationForUser: an unhydrated user image
        // (missingMediaSign) must never blank fileId/chipLocator/canvas
        // metadata and cause a generated-file cache miss.
        const rawRec = localCache?.getRawConversationRecord?.(ctx.slotId, upstreamCid);
        const rawTurns = Array.isArray(rawRec?.turns) ? rawRec.turns : [];
        const turn = rawTurns.find(
          (t) => Number(t.turnIndex) === turnIndex
        ) || rawTurns[turnIndex];
        const file = findCachedGeneratedFile(turn?.generatedFiles || [], {
          filename,
          fileIndex,
          fileId: queryFileId,
          canvasId,
        });
        if (file) {
          foundFileMeta = true;
          blockIndex = Number.isInteger(file.blockIndex) ? file.blockIndex : 0;
          chipLocator = file.chipLocator || null;
          docTitle = String(file.name || "");
          fileId = String(file.fileId || file.mediaId || "");
          if (file.previewTable && typeof file.previewTable === "object") previewTable = file.previewTable;
          if (!resolvedSource && file.source) resolvedSource = String(file.source);
          if (!resolvedCanvasId && file.canvasId) resolvedCanvasId = String(file.canvasId);
        }
        const canvas = (turn?.canvases || []).find(
          (c) => (resolvedCanvasId && c.canvasId === resolvedCanvasId) || Number(c.blockIndex) === blockIndex
        );
        if (canvas) {
          canvasContent = String(canvas.content || "");
          docTitle = docTitle || String(canvas.title || "");
        }
      } catch {}

      if (migrationManager && (!foundFileMeta || !canvasContent || Number(ctx.logicalConv?.migrationGen || 0) > 0)) {
        try {
          const displayTurns =
            typeof migrationManager.getDisplayTimelineWithMapping === "function"
              ? migrationManager.getDisplayTimelineWithMapping(ctx.cid) || []
              : (migrationManager.getCleanTimeline?.(ctx.cid) || []).map((t, idx) => ({
                  ...(t?.extra && typeof t.extra === "object" ? t.extra : {}),
                  turnIndex: idx,
                  logicalTurnIndex: t?.turnIndex,
                  role: t?.role === "assistant" ? "model" : t?.role,
                  sourceSlotId: t?.sourceSlotId || "",
                  sourceUpstreamCid: t?.sourceUpstreamCid || "",
                }));
          let matchedTurn =
            turnIndex >= 0
              ? displayTurns.find((t) => Number(t?.turnIndex) === turnIndex) || displayTurns[turnIndex] || null
              : null;
          let matchedFile = matchedTurn
            ? findCachedGeneratedFile(matchedTurn?.generatedFiles || [], {
                filename,
                fileIndex,
                fileId: queryFileId || fileId,
                canvasId: resolvedCanvasId,
              })
            : null;
          if (!matchedFile) {
            for (const candidateTurn of displayTurns) {
              const f = findCachedGeneratedFile(candidateTurn?.generatedFiles || [], {
                filename,
                fileIndex: -1,
                fileId: queryFileId || fileId,
                canvasId: resolvedCanvasId,
              });
              if (f) {
                matchedTurn = candidateTurn;
                matchedFile = f;
                break;
              }
            }
          }
          if (matchedFile) {
            if (!foundFileMeta) {
              blockIndex = Number.isInteger(matchedFile.blockIndex) ? matchedFile.blockIndex : blockIndex;
              chipLocator = chipLocator || matchedFile.chipLocator || null;
              docTitle = docTitle || String(matchedFile.name || "");
              fileId = fileId || String(matchedFile.fileId || matchedFile.mediaId || "");
              if (!resolvedSource && matchedFile.source) resolvedSource = String(matchedFile.source);
              if (!resolvedCanvasId && matchedFile.canvasId) resolvedCanvasId = String(matchedFile.canvasId);
            }
            if (!previewTable && matchedFile.previewTable && typeof matchedFile.previewTable === "object") {
              previewTable = matchedFile.previewTable;
            }
          }
          if (!canvasContent && matchedTurn) {
            const matchedCanvas = (matchedTurn?.canvases || []).find(
              (c) => (resolvedCanvasId && c.canvasId === resolvedCanvasId) || Number(c.blockIndex) === blockIndex
            );
            if (matchedCanvas) {
              canvasContent = String(matchedCanvas.content || "");
              docTitle = docTitle || String(matchedCanvas.title || "");
            }
          }
          // Pre-migration origin routing: if this turn was created on an earlier
          // slot/upstream conversation, re-fetch from that origin slot after
          // verifying ownership/access.
          const originSlotId = String(matchedTurn?.sourceSlotId || "").trim();
          const originUpstreamCid = normalizeCid(matchedTurn?.sourceUpstreamCid || "");
          if (
            originSlotId &&
            originUpstreamCid &&
            (originSlotId !== ctx.slotId || originUpstreamCid !== normalizeCid(upstreamCid))
          ) {
            const originAllowed =
              isAdminUser(req.user) ||
              ctx.isSharedRead ||
              enabledAllowedLocalSlotIds(ctx.userId, ctx.slotId).includes(originSlotId) ||
              isMigratedOwnerSlotAllowed(ctx.userId, { cid: ctx.cid, slotId: originSlotId });
            if (originAllowed) {
              const originRuntime = resolveSlotRuntimeById(originSlotId);
              if (originRuntime) {
                targetRuntime = originRuntime;
                targetCid = originUpstreamCid;
                const cleanTimeline = migrationManager.getCleanTimeline?.(ctx.cid) || [];
                const sameOriginTurns = cleanTimeline.filter(
                  (t) =>
                    !t?.isMigrationInjection &&
                    String(t?.sourceSlotId || "") === originSlotId &&
                    normalizeCid(t?.sourceUpstreamCid || "") === originUpstreamCid
                );
                const originOrdinal = sameOriginTurns.findIndex(
                  (t) => Number(t?.turnIndex) === Number(matchedTurn?.logicalTurnIndex ?? matchedTurn?.turnIndex)
                );
                if (originOrdinal >= 0) targetTurnIndex = originOrdinal;
              }
            }
          }
        } catch {}
      }
      if (!fileId && queryFileId) fileId = queryFileId;

      if (isKnownTaskConversation(ctx, targetCid)) {
        targetRuntime?.rememberTaskCid?.(targetCid);
      }

      if (typeof chatApi.downloadGeneratedFile !== "function") {
        throw createSlotError(501, "UPSTREAM_BUSY", "The generated-file download endpoint is not enabled");
      }

      await chatApi.downloadGeneratedFile(targetRuntime, {
        userId: ctx.userId,
        ownerUserId: ctx.effectiveOwnerUserId || ctx.userId,
        cid: targetCid,
        turnIndex: Number.isInteger(targetTurnIndex) ? targetTurnIndex : -1,
        fileIndex: Number.isInteger(fileIndex) && fileIndex >= 0 ? fileIndex : 0,
        filename,
        source: resolvedSource,
        fileId,
        canvasId: resolvedCanvasId,
        format,
        title: docTitle,
        blockIndex,
        chipLocator,
        canvasContent,
        previewTable,
        timeoutMs: 45_000,
        signal: tracker.signal,
        onStreamReady: async ({ stream, filename: resolvedName, mimeType, contentLength = "", pipeline }) => {
          if (res.headersSent || res.writableEnded) {
            stream.destroy?.();
            return;
          }
          const asciiFallback = String(resolvedName || "download.bin").replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
          const encodedUtf8 = encodeURIComponent(String(resolvedName || "download.bin"));
          res.status(200);
          res.setHeader("Content-Type", mimeType || "application/octet-stream");
          if (contentLength && /^\d+$/.test(String(contentLength))) {
            res.setHeader("Content-Length", String(contentLength));
          }
          const wantInline = String(req.query?.inline || "") === "1" &&
            /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain|audio\/|video\/)/.test(String(mimeType || ""));
          res.setHeader("Content-Disposition", `${wantInline ? "inline" : "attachment"}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`);
          res.setHeader("Cache-Control", "private, no-store");
          res.setHeader("X-Content-Type-Options", "nosniff");
          await pipeline(stream, res);
        },
      });
    } catch (err) {
      if (!res.headersSent) {
        sendWorkspaceError(req, res, err);
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {}
      }
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/conversations/:cid/share", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const upstreamCid = resolveUpstreamCid(ctx);
      const mode = validateShareMode(req.body?.mode || "internal_link");
      const baseUrl = String(req.body?.baseUrl || "").trim() || buildRequestBaseUrl(req);
      const result = await chatApi.createShareLink(ctx.runtime, {
        userId: ctx.userId,
        cid: mode === "internal_link" ? ctx.cid : upstreamCid,
        mode,
        baseUrl,
        signal: tracker.signal,
      });
      let shareRec = null;
      if (mode === "internal_link" && typeof slotPool.registerInternalShare === "function") {
        shareRec = slotPool.registerInternalShare(ctx.cid, {
          slotId: ctx.slotId, userId: ctx.effectiveOwnerUserId || ctx.userId,
        });
      }
      const shareToken = shareRec?.shareToken || "";
      res.json({
        ok: true,
        ...result,
        ...(shareToken ? {
          shareToken,
          shareUrl: `${baseUrl.replace(/\/$/, "")}/#/chat/${encodeURIComponent(ctx.cid)}?shareToken=${encodeURIComponent(shareToken)}`,
          url: `${baseUrl.replace(/\/$/, "")}/#/chat/${encodeURIComponent(ctx.cid)}?shareToken=${encodeURIComponent(shareToken)}`,
        } : {}),
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.delete("/conversations/:cid/share", async (req, res) => {
    try {
      const ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const revoked = typeof slotPool.revokeInternalShare === "function"
        ? slotPool.revokeInternalShare(ctx.cid, ctx.slotId) : false;
      res.json({ ok: true, cid: ctx.cid, revoked: Boolean(revoked) });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.post("/conversations/:cid/research/approve", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    let ctx;
    let action;
    try {
      ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      action = validateResearchAction(body.action);
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }

    const requestId = String(body.requestId || "").trim() || generateRequestId("research");
    if (typeof slotPool.registerRequestOwner === "function") {
      slotPool.registerRequestOwner(requestId, { slotId: ctx.slotId, userId: ctx.userId, cid: ctx.cid });
    }

    // Resumable streamJobs execution (like /chat/stream): a socket/tab/CDN
    // drop during a minutes-long research run detaches the subscriber
    // only; it must never abort upstream or click Stop. Clients resume
    // via GET /chat/stream/:requestId?afterSeq=N.
    pruneStreamJobs();
    const jobController = new AbortController();
    const job = {
      requestId,
      userId: ctx.userId,
      slotId: ctx.slotId,
      cid: normalizeCid(ctx.cid),
      prompt: "deep_research",
      provisionalTitle: "",
      mode: "chat",
      model: "",
      isTemporary: false,
      startedAt: Date.now(),
      seq: 0,
      events: [],
      done: false,
      stopping: false,
      doneAt: 0,
      terminalEmitted: false,
      subscribers: new Set(),
      controller: jobController,
    };
    streamJobs.set(requestId, job);
    ctx.runtime?.registerAbort?.(requestId, jobController);
    emitUserWorkspaceEvent(ctx.userId, {
      reason: "job_started",
      cid: job.cid || `__pending__${requestId}`,
      requestId,
      active: true,
    });

    const upstreamCid = resolveUpstreamCid(ctx);
    const pinLocalCid = hasMigratedAlias(ctx) ? normalizeCid(ctx.cid) : "";
    const broadcastEvent = (eventName, data = {}) => {
      const safeEvent = String(eventName || "message").replace(/[\r\n]/g, "").trim() || "message";
      if (safeEvent === "heartbeat") {
        for (const sub of Array.from(job.subscribers)) sub.sendComment(": keep-alive\n\n");
        return true;
      }
      if (job.deleted) return false;
      const payloadObj = data && typeof data === "object" ? { ...data } : { value: data };
      const rawPayloadCid = normalizeCid(payloadObj.cid);
      const nextCid = pinLocalCid || normalizeCid(payloadObj.cid || job.cid);
      if (nextCid) job.cid = nextCid;
      const ownerCid = rawPayloadCid || upstreamCid || nextCid;
      if (ownerCid && typeof slotPool.registerConversationOwner === "function") {
        slotPool.registerConversationOwner(ownerCid, {
          slotId: ctx.slotId,
          userId: ctx.effectiveOwnerUserId || ctx.userId,
          isTemp: Boolean(ctx.runtime?.isTempSession?.(ownerCid)),
        });
      }
      job.seq += 1;
      const enriched = { ...payloadObj, seq: job.seq, userId: ctx.userId, cid: nextCid, requestId };
      updateJobSnapshot(job, safeEvent, enriched);
      const frame = { seq: job.seq, event: safeEvent, data: enriched };
      job.events.push(frame);
      if (job.events.length > MAX_JOB_EVENTS) {
        job.events.splice(0, job.events.length - MAX_JOB_EVENTS);
      }
      if (safeEvent === "done" || safeEvent === "error") job.terminalEmitted = true;
      for (const sub of Array.from(job.subscribers)) sub.send(frame);
      return true;
    };
    broadcastEvent.emit = broadcastEvent;
    broadcastEvent.writeComment = (comment = ": keep-alive\n\n") => {
      for (const sub of Array.from(job.subscribers)) sub.sendComment(comment);
    };
    broadcastEvent.heartbeat = broadcastEvent.writeComment;
    broadcastEvent.write = broadcastEvent.writeComment;

    attachResToStreamJob(job, req, res, { afterSeq: 0, heartbeatMs: sseHeartbeatIntervalMs });

    try {
      const drRes = await chatApi.approveDeepResearch(
        ctx.runtime,
        {
          userId: ctx.userId,
          cid: upstreamCid,
          requestId,
          action,
          editedPlan: body.editedPlan,
          timeoutMs: LONG_GENERATION_TIMEOUT_MS,
          signal: jobController.signal,
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
        },
        broadcastEvent
      );
      slotPool.updateConversationMeta?.(ctx.slotId, upstreamCid, {
        lastMessageAt: Date.now(),
        snippet: String(drRes?.turn?.markdown || "").slice(0, 200) || null,
      });
      if (migrationManager && ctx.cid) {
        try {
          migrationManager.ensureLogicalConversation({
            localConvId: ctx.cid,
            ownerUserId: ctx.effectiveOwnerUserId || ctx.userId,
            activeSlotId: ctx.slotId,
            upstreamConvId: upstreamCid,
            touch: true,
          });
        } catch {}
      }
    } catch (err) {
      if (!job.terminalEmitted) {
        const mapped = classifySlotError(err);
        broadcastEvent("error", {
          code: mapped.code,
          status: mapped.status,
          message: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
          error: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
        });
      }
    } finally {
      job.done = true;
      job.doneAt = Date.now();
      if (!job.deleted) {
        emitUserWorkspaceEvent(ctx.userId, {
          reason: "job_done",
          cid: job.cid || "",
          requestId,
          active: false,
        });
      }
      if (job.orphanTimer) {
        clearTimeout(job.orphanTimer);
        job.orphanTimer = null;
      }
      for (const sub of Array.from(job.subscribers)) sub.close();
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      invalidateSlotListSwr(ctx.slotId);
      slotPool.clearRequestOwner?.(requestId);
      ctx.runtime?.clearAbort?.(requestId);
    }
  });

  geminiSubRouter.post("/conversations/:cid/turns/:turnIndex/confirm-action", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    let ctx;
    let turnIndex;
    let decision;
    try {
      ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      turnIndex = parseTurnIndexParam(req.params.turnIndex);
      decision = validateActionDecision(body.decision || body.action);
      if (ctx.isSharedRead) throw createSlotError(403, "FORBIDDEN", "Shared read-only access cannot answer task cards.");
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }

    const requestId = String(body.requestId || "").trim() || generateRequestId("confirm");
    if (typeof slotPool.registerRequestOwner === "function") {
      slotPool.registerRequestOwner(requestId, { slotId: ctx.slotId, userId: ctx.userId, cid: ctx.cid });
    }

    // Use CDN-resilient streamJobs + GET /chat/stream/:requestId?afterSeq=N
    // resumption identically to interactive-action so proxy/mobile socket
    // drops never abort or kill a resumed multi-step Task.
    pruneStreamJobs();
    const jobController = new AbortController();
    const upstreamCid = resolveUpstreamCid(ctx);
    const jobMode =
      normalizeChatMode(body.mode) === "task" || isKnownTaskConversation(ctx, upstreamCid || ctx.cid)
        ? "task"
        : "chat";
    const job = {
      requestId,
      userId: ctx.userId,
      slotId: ctx.slotId,
      cid: normalizeCid(ctx.cid),
      prompt: `confirm_${decision}`,
      provisionalTitle: "",
      mode: jobMode,
      model: "",
      isTemporary: false,
      startedAt: Date.now(),
      seq: 0,
      events: [],
      done: false,
      stopping: false,
      doneAt: 0,
      terminalEmitted: false,
      subscribers: new Set(),
      controller: jobController,
    };
    streamJobs.set(requestId, job);
    ctx.runtime?.registerAbort?.(requestId, jobController);
    if (!job.isTemporary) {
      emitUserWorkspaceEvent(ctx.userId, {
        reason: "job_started",
        cid: job.cid || `__pending__${requestId}`,
        requestId,
        active: true,
      });
    }

    const pinLocalCid = hasMigratedAlias(ctx) ? normalizeCid(ctx.cid) : "";
    const broadcastEvent = (eventName, data = {}) => {
      const safeEvent = String(eventName || "message").replace(/[\r\n]/g, "").trim() || "message";
      if (safeEvent === "heartbeat") {
        for (const sub of Array.from(job.subscribers)) {
          sub.sendComment(": keep-alive\n\n");
        }
        return true;
      }
      if (job.deleted) return false;
      const payloadObj = data && typeof data === "object" ? { ...data } : { value: data };
      const rawPayloadCid = normalizeCid(payloadObj.cid);
      const nextCid = pinLocalCid || normalizeCid(payloadObj.cid || job.cid);
      if (nextCid) {
        job.cid = nextCid;
      }
      const ownerCid = rawPayloadCid || upstreamCid || nextCid;
      if (ownerCid && typeof slotPool.registerConversationOwner === "function") {
        slotPool.registerConversationOwner(ownerCid, {
          slotId: ctx.slotId,
          userId: ctx.effectiveOwnerUserId || ctx.userId,
          isTemp: Boolean(ctx.runtime?.isTempSession?.(ownerCid)),
        });
      }
      job.seq += 1;
      const enriched = {
        ...payloadObj,
        seq: job.seq,
        userId: ctx.userId,
        cid: nextCid,
        requestId,
      };
      updateJobSnapshot(job, safeEvent, enriched);
      const frame = { seq: job.seq, event: safeEvent, data: enriched };
      job.events.push(frame);
      if (job.events.length > MAX_JOB_EVENTS) {
        job.events.splice(0, job.events.length - MAX_JOB_EVENTS);
      }
      if (safeEvent === "done" || safeEvent === "error") {
        job.terminalEmitted = true;
      }
      for (const sub of Array.from(job.subscribers)) {
        sub.send(frame);
      }
      return true;
    };
    broadcastEvent.emit = broadcastEvent;
    broadcastEvent.writeComment = (comment = ": keep-alive\n\n") => {
      for (const sub of Array.from(job.subscribers)) {
        sub.sendComment(comment);
      }
    };
    broadcastEvent.heartbeat = broadcastEvent.writeComment;
    broadcastEvent.write = broadcastEvent.writeComment;

    attachResToStreamJob(job, req, res, { afterSeq: 0, heartbeatMs: sseHeartbeatIntervalMs });

    const persistResumedTaskTurn = (settledTurn, { mode = jobMode, promptLabel = "" } = {}) => {
      if (!settledTurn || typeof settledTurn !== "object") return false;
      const assetOwner = ctx.effectiveOwnerUserId || ctx.userId;
      const resolvedMode = mode === "task" ? "task" : (isKnownTaskConversation(ctx, upstreamCid || ctx.cid) ? "task" : "chat");
      if (resolvedMode === "task") {
        ctx.runtime?.rememberTaskCid?.(upstreamCid);
      }
      slotPool.updateConversationMeta?.(ctx.slotId, upstreamCid, {
        lastMessageAt: Date.now(),
        snippet: String(settledTurn.markdown || "").slice(0, 200) || null,
        mode: resolvedMode,
      });
      if (migrationManager && ctx.cid) {
        try {
          migrationManager.ensureLogicalConversation({
            localConvId: ctx.cid,
            ownerUserId: assetOwner,
            activeSlotId: ctx.slotId,
            upstreamConvId: upstreamCid,
            mode: resolvedMode,
            touch: true,
          });
          if (typeof settledTurn.markdown === "string") {
            const timeline = migrationManager.getCleanTimeline(ctx.cid) || [];
            const last = timeline[timeline.length - 1];
            if (last && last.role === "assistant" && typeof migrationManager.syncRegenerateTimeline === "function") {
              migrationManager.syncRegenerateTimeline(ctx.cid, {
                displayTurnIndex: Math.max(0, timeline.length - 1),
                newAssistantMarkdown: settledTurn.markdown,
                thinking: settledTurn.thinking || {},
                extra: buildTurnExtra(settledTurn),
                sourceSlotId: ctx.slotId,
                sourceUpstreamCid: upstreamCid,
              });
            } else {
              migrationManager.appendCleanTurn(ctx.cid, {
                role: "assistant",
                markdown: settledTurn.markdown,
                thinking: settledTurn.thinking || {},
                extra: buildTurnExtra(settledTurn),
                sourceSlotId: ctx.slotId,
                sourceUpstreamCid: upstreamCid,
              });
            }
          }
        } catch {}
      }
      let persistedToCache = false;
      if (slotPool?.localTextCache?.enabled && !isDeletedOnSlot(ctx.slotId, upstreamCid)) {
        try {
          const rawRec = slotPool.localTextCache.getRawConversationRecord?.(ctx.slotId, upstreamCid);
          const mediaUrlMap = extractMediaUrlMapFromTurn(settledTurn, ctx.runtime, upstreamCid);
          if (rawRec && Array.isArray(rawRec.turns) && rawRec.turns.length > 0) {
            const updatedTurns = rawRec.turns.map((t) => ({ ...t }));
            const lastIdx = updatedTurns.length - 1;
            const targetIdx =
              Number.isInteger(settledTurn.turnIndex) && settledTurn.turnIndex >= 0 && settledTurn.turnIndex < updatedTurns.length && updatedTurns[settledTurn.turnIndex]?.role === "model"
                ? settledTurn.turnIndex
                : updatedTurns[lastIdx]?.role === "model"
                  ? lastIdx
                  : -1;
            if (targetIdx >= 0) {
              updatedTurns[targetIdx] = { ...updatedTurns[targetIdx], ...settledTurn, role: "model", turnIndex: targetIdx };
            } else {
              updatedTurns.push({ ...settledTurn, role: "model", turnIndex: updatedTurns.length });
            }
            slotPool.localTextCache.saveConversationText(ctx.slotId, upstreamCid, {
              userId: assetOwner,
              title: rawRec.title || "",
              turns: updatedTurns,
              taskMeta: { ...(rawRec.taskMeta || {}), mode: resolvedMode, pendingConfirmation: false },
              model: rawRec.model || "",
              mode: resolvedMode,
              mediaUrlMap,
            });
            persistedToCache = true;
          } else {
            slotPool.localTextCache.appendChatTurnText(ctx.slotId, upstreamCid, {
              userId: assetOwner,
              prompt: promptLabel,
              modelTurn: settledTurn,
              mode: resolvedMode,
              hasComputerUse: resolvedMode === "task",
              isContinuation: true,
              mediaUrlMap,
            });
            persistedToCache = true;
          }
        } catch {}
      }
      scheduleFilePrefetch(ctx.runtime, assetOwner, upstreamCid, [settledTurn]);
      scheduleMediaPrefetch(ctx.runtime, assetOwner, upstreamCid, [settledTurn]);
      recordTurnMediaAssets(ctx, upstreamCid, settledTurn, promptLabel);
      return persistedToCache;
    };

    let persistedConfirmCache = false;
    try {
      const confirmRes = await chatApi.confirmTurnAction(
        ctx.runtime,
        {
          userId: ctx.userId,
          cid: upstreamCid,
          requestId,
          turnIndex,
          decision,
          mode: jobMode,
          isSharedSlot: isSharedSlotFor(ctx.slotId),
          userRole: req.user?.role || "",
          signal: jobController.signal,
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
        },
        broadcastEvent
      );
      if (!job.deleted && confirmRes?.turn) {
        persistedConfirmCache = persistResumedTaskTurn(confirmRes.turn, { mode: jobMode });
      } else if (!job.deleted) {
        slotPool.updateConversationMeta?.(ctx.slotId, upstreamCid, {
          lastMessageAt: Date.now(),
          mode: jobMode,
        });
      }
      if (!persistedConfirmCache) {
        slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      }
      invalidateSlotListSwr(ctx.slotId);
    } catch (err) {
      if (!job.terminalEmitted) {
        const mapped = classifySlotError(err);
        broadcastEvent("error", {
          code: mapped.code,
          status: mapped.status,
          message: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
          error: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
        });
      }
    } finally {
      job.done = true;
      job.doneAt = Date.now();
      if (!job.isTemporary && !job.deleted) {
        emitUserWorkspaceEvent(ctx.userId, {
          reason: "job_done",
          cid: job.cid || "",
          requestId,
          active: false,
        });
      }
      if (job.orphanTimer) {
        clearTimeout(job.orphanTimer);
        job.orphanTimer = null;
      }
      for (const sub of Array.from(job.subscribers)) {
        sub.close();
      }
      if (!persistedConfirmCache) {
        slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      }
      invalidateSlotListSwr(ctx.slotId);
      slotPool.clearRequestOwner?.(requestId);
      ctx.runtime?.clearAbort?.(requestId);
    }
  });

  // Universal interactive card / extension permission / elicitation dialog click passthrough (proxied Master -> Slave automatically!)
  geminiSubRouter.post("/conversations/:cid/turns/:turnIndex/interactive-action", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    let ctx;
    let turnIndex;
    try {
      ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      turnIndex = parseTurnIndexParam(req.params.turnIndex);
      if (ctx.isSharedRead) throw createSlotError(403, "FORBIDDEN", "Shared read-only access cannot answer task cards.");
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }

    const actionLabel = String(body.actionLabel ?? body.label ?? "").trim();
    const actionIndex = Number.isInteger(Number(body.actionIndex)) ? Number(body.actionIndex) : -1;
    const cardKind = String(body.cardKind ?? "").trim().toLowerCase();
    const elicitationAction = String(body.elicitationAction ?? "").trim().toLowerCase();
    const elicitationAnswers = Array.isArray(body.elicitationAnswers) ? body.elicitationAnswers : null;
    if (!actionLabel && actionIndex < 0 && !elicitationAction) {
      sendWorkspaceError(req, res, createSlotError(400, "FORBIDDEN", "Missing the identifier of the interactive button to click."));
      return;
    }

    const requestId = String(body.requestId || "").trim() || generateRequestId("iact");
    if (typeof slotPool.registerRequestOwner === "function") {
      slotPool.registerRequestOwner(requestId, { slotId: ctx.slotId, userId: ctx.userId, cid: ctx.cid });
    }

    // Use CDN-resilient streamJobs + GET /chat/stream/:requestId?afterSeq=N resumption so EdgeOne/proxy
    // ~30s POST SSE disconnects NEVER abort upstream interactive generation or trigger client rollback!
    pruneStreamJobs();
    const jobController = new AbortController();
    const upstreamCid = resolveUpstreamCid(ctx);
    const jobMode =
      normalizeChatMode(body.mode) === "task" || isKnownTaskConversation(ctx, upstreamCid || ctx.cid)
        ? "task"
        : "chat";
    const job = {
      requestId,
      userId: ctx.userId,
      slotId: ctx.slotId,
      cid: normalizeCid(ctx.cid),
      prompt: actionLabel || cardKind || "interactive_action",
      provisionalTitle: "",
      mode: jobMode,
      model: "",
      isTemporary: false,
      startedAt: Date.now(),
      seq: 0,
      events: [],
      done: false,
      stopping: false,
      doneAt: 0,
      terminalEmitted: false,
      subscribers: new Set(),
      controller: jobController,
    };
    streamJobs.set(requestId, job);
    ctx.runtime?.registerAbort?.(requestId, jobController);
    if (!job.isTemporary) {
      emitUserWorkspaceEvent(ctx.userId, {
        reason: "job_started",
        cid: job.cid || `__pending__${requestId}`,
        requestId,
        active: true,
      });
    }

    const pinLocalCid = hasMigratedAlias(ctx) ? normalizeCid(ctx.cid) : "";
    const broadcastEvent = (eventName, data = {}) => {
      const safeEvent = String(eventName || "message").replace(/[\r\n]/g, "").trim() || "message";
      if (safeEvent === "heartbeat") {
        for (const sub of Array.from(job.subscribers)) {
          sub.sendComment(": keep-alive\n\n");
        }
        return true;
      }
      // Deleted mid-stream: never emit/register/cache anything further.
      if (job.deleted) return false;
      const payloadObj = data && typeof data === "object" ? { ...data } : { value: data };
      const rawPayloadCid = normalizeCid(payloadObj.cid);
      const nextCid = pinLocalCid || normalizeCid(payloadObj.cid || job.cid);
      if (nextCid) {
        job.cid = nextCid;
      }
      const ownerCid = rawPayloadCid || upstreamCid || nextCid;
      if (ownerCid && typeof slotPool.registerConversationOwner === "function") {
        slotPool.registerConversationOwner(ownerCid, {
          slotId: ctx.slotId,
          userId: ctx.effectiveOwnerUserId || ctx.userId,
          isTemp: false,
        });
      }
      job.seq += 1;
      const enriched = {
        ...payloadObj,
        seq: job.seq,
        userId: ctx.userId,
        cid: nextCid,
        requestId,
      };
      updateJobSnapshot(job, safeEvent, enriched);
      const frame = { seq: job.seq, event: safeEvent, data: enriched };
      job.events.push(frame);
      if (job.events.length > MAX_JOB_EVENTS) {
        job.events.splice(0, job.events.length - MAX_JOB_EVENTS);
      }
      if (safeEvent === "done" || safeEvent === "error") {
        job.terminalEmitted = true;
      }
      for (const sub of Array.from(job.subscribers)) {
        sub.send(frame);
      }
      return true;
    };
    broadcastEvent.emit = broadcastEvent;
    broadcastEvent.writeComment = (comment = ": keep-alive\n\n") => {
      for (const sub of Array.from(job.subscribers)) {
        sub.sendComment(comment);
      }
    };
    broadcastEvent.heartbeat = broadcastEvent.writeComment;
    broadcastEvent.write = broadcastEvent.writeComment;

    attachResToStreamJob(job, req, res, { afterSeq: 0, heartbeatMs: sseHeartbeatIntervalMs });

    let persistedInteractiveCache = false;
    try {
      const interRes = await chatApi.triggerInteractiveCardAction(
        ctx.runtime,
        {
          userId: ctx.userId,
          cid: upstreamCid,
          requestId,
          turnIndex,
          cardId: String(body.cardId || "").trim(),
          cardTitle: String(body.cardTitle || "").trim(),
          cardKind,
          actionIndex,
          actionLabel,
          elicitationAction,
          elicitationAnswers,
          inputValues: body.inputValues && typeof body.inputValues === "object" ? body.inputValues : null,
          isSharedSlot: isSharedSlotFor(ctx.slotId),
          userRole: req.user?.role || "",
          signal: jobController.signal,
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
        },
        broadcastEvent
      );
      if (!job.deleted) {
        const assetOwner = ctx.effectiveOwnerUserId || ctx.userId;
        const settledTurn = interRes?.turn || null;
        if (jobMode === "task") {
          ctx.runtime?.rememberTaskCid?.(upstreamCid);
        }
        slotPool.updateConversationMeta?.(ctx.slotId, upstreamCid, {
          lastMessageAt: Date.now(),
          snippet: String(settledTurn?.markdown || "").slice(0, 200) || null,
          mode: jobMode,
        });
        if (migrationManager && ctx.cid) {
          try {
            migrationManager.ensureLogicalConversation({
              localConvId: ctx.cid,
              ownerUserId: assetOwner,
              activeSlotId: ctx.slotId,
              upstreamConvId: upstreamCid,
              mode: jobMode,
              touch: true,
            });
            if (settledTurn && typeof settledTurn.markdown === "string") {
              const timeline = migrationManager.getCleanTimeline(ctx.cid) || [];
              const last = timeline[timeline.length - 1];
              if (last && last.role === "assistant" && typeof migrationManager.syncRegenerateTimeline === "function") {
                migrationManager.syncRegenerateTimeline(ctx.cid, {
                  displayTurnIndex: Math.max(0, timeline.length - 1),
                  newAssistantMarkdown: settledTurn.markdown,
                  thinking: settledTurn.thinking || {},
                  extra: buildTurnExtra(settledTurn),
                  sourceSlotId: ctx.slotId,
                  sourceUpstreamCid: upstreamCid,
                });
              } else {
                migrationManager.appendCleanTurn(ctx.cid, {
                  role: "assistant",
                  markdown: settledTurn.markdown,
                  thinking: settledTurn.thinking || {},
                  extra: buildTurnExtra(settledTurn),
                  sourceSlotId: ctx.slotId,
                  sourceUpstreamCid: upstreamCid,
                });
              }
            }
          } catch {}
        }
        if (settledTurn && !isDeletedOnSlot(ctx.slotId, upstreamCid)) {
          if (slotPool?.localTextCache?.enabled) {
            try {
              const rawRec = slotPool.localTextCache.getRawConversationRecord?.(ctx.slotId, upstreamCid);
              const mediaUrlMap = extractMediaUrlMapFromTurn(settledTurn, ctx.runtime, upstreamCid);
              if (rawRec && Array.isArray(rawRec.turns) && rawRec.turns.length > 0) {
                const updatedTurns = rawRec.turns.map((t) => ({ ...t }));
                const lastIdx = updatedTurns.length - 1;
                const targetIdx =
                  Number.isInteger(settledTurn.turnIndex) && settledTurn.turnIndex >= 0 && settledTurn.turnIndex < updatedTurns.length && updatedTurns[settledTurn.turnIndex]?.role === "model"
                    ? settledTurn.turnIndex
                    : updatedTurns[lastIdx]?.role === "model"
                      ? lastIdx
                      : -1;
                if (targetIdx >= 0) {
                  updatedTurns[targetIdx] = { ...updatedTurns[targetIdx], ...settledTurn, role: "model", turnIndex: targetIdx };
                } else {
                  updatedTurns.push({ ...settledTurn, role: "model", turnIndex: updatedTurns.length });
                }
                slotPool.localTextCache.saveConversationText(ctx.slotId, upstreamCid, {
                  userId: assetOwner,
                  title: rawRec.title || "",
                  turns: updatedTurns,
                  taskMeta: { ...(rawRec.taskMeta || {}), mode: jobMode, pendingConfirmation: false },
                  model: rawRec.model || "",
                  mode: jobMode,
                  mediaUrlMap,
                });
                persistedInteractiveCache = true;
              } else {
                slotPool.localTextCache.appendChatTurnText(ctx.slotId, upstreamCid, {
                  userId: assetOwner,
                  prompt: actionLabel || cardKind || "",
                  modelTurn: settledTurn,
                  mode: jobMode,
                  hasComputerUse: jobMode === "task",
                  isContinuation: true,
                  mediaUrlMap,
                });
                persistedInteractiveCache = true;
              }
            } catch {}
          }
          scheduleFilePrefetch(ctx.runtime, assetOwner, upstreamCid, [settledTurn]);
          scheduleMediaPrefetch(ctx.runtime, assetOwner, upstreamCid, [settledTurn]);
          recordTurnMediaAssets(ctx, upstreamCid, settledTurn, actionLabel || cardKind || "");
        }
      }
      if (!persistedInteractiveCache) {
        slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      }
      invalidateSlotListSwr(ctx.slotId);
    } catch (err) {
      if (!job.terminalEmitted) {
        if (String(err?.code || "").toUpperCase() === "MIGRATION_MESSAGE_TOO_LARGE") {
          const safeMsg =
            String(err?.message || "").trim() ||
            "This message exceeds the single cross-slot migration protocol limit and was not sent upstream. Please shorten it or split it and try again.";
          broadcastEvent("error", {
            code: "MIGRATION_MESSAGE_TOO_LARGE",
            status: 413,
            preserveDraft: true,
            message: safeMsg,
            error: safeMsg,
          });
        } else {
          const mapped = classifySlotError(err);
          broadcastEvent("error", {
            code: mapped.code,
            status: mapped.status,
            message: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
            error: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
          });
        }
      }
    } finally {
      job.done = true;
      job.doneAt = Date.now();
      if (!job.isTemporary && !job.deleted) {
        emitUserWorkspaceEvent(ctx.userId, {
          reason: "job_done",
          cid: job.cid || "",
          requestId,
          active: false,
        });
      }
      if (job.orphanTimer) {
        clearTimeout(job.orphanTimer);
        job.orphanTimer = null;
      }
      for (const sub of Array.from(job.subscribers)) {
        sub.close();
      }
      if (!persistedInteractiveCache) {
        slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      }
      invalidateSlotListSwr(ctx.slotId);
      slotPool.clearRequestOwner?.(requestId);
      ctx.runtime?.clearAbort?.(requestId);
    }
  });

  // ================= CANVAS ROUTES (REMOVED) =================
  // Canvas feature removed: old clients get an explicit 410, never a
  // silent no-op. Handler bodies (openCanvas/syncCanvasEdit/exportCanvas)
  // stay in slot-chat-actions as unreachable code for a later cleanup.
  for (const action of ["open", "sync", "export"]) {
    geminiSubRouter.post(`/conversations/:cid/canvas/${action}`, async (req, res) => {
      sendWorkspaceError(
        req,
        res,
        createSlotError(410, "FORBIDDEN", "The Canvas feature has been removed.")
      );
    });
  }

  // ================= M05 SECONDARY WORKSPACE FEATURES =================

  // 1. Images Studio
  geminiSubRouter.get("/nav/images", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const force = req.query?.force === "1" || req.query?.force === "true";
      const isAdmin = isAdminUser(req.user);
      const enforceCidFilter =
        typeof slotPool.listUserConversationIds === "function" && slotPool.strictCidIsolation !== false;
      const ownedSet = !enforceCidFilter || isAdmin
        ? null
        : new Set(slotPool.listUserConversationIds(ctx.userId, ctx.slotId).map((c) => normalizeCid(c)).filter(Boolean));
      // DB media assets are the authoritative gallery for non-admins; the
      // upstream scrape is only merged through the strict cid filter.
      const assetItems = typeof slotPool.listMediaAssets === "function"
        ? slotPool.listMediaAssets(ctx.slotId, { userId: ctx.userId, isAdmin }).map((a) => {
            let streamUrl = "";
            try {
              const signed = ctx.runtime?.signMediaToken?.(ctx.userId, {
                slotId: ctx.slotId, url: a.upstreamUrl, kind: a.kind || "image",
                filename: "image.png", mimeType: a.mimeType || "image/png",
              });
              streamUrl = typeof signed === "string" ? signed : String(signed?.streamUrl || "");
            } catch {}
            return { ...a, streamUrl, title: a.prompt || "Generated image", source: "media_assets" };
          }).filter((a) => a.streamUrl || a.upstreamUrl)
        : [];
      if (ownedSet && ownedSet.size === 0 && assetItems.length === 0) {
        res.json({ ok: true, items: [], total: 0, templates: [] });
        return;
      }
      const result = await featureApi.getImagesStudio(ctx.runtime, {
        userId: ctx.userId,
        force,
        signal: tracker.signal,
        store: slotPool.configStore,
        isAdmin,
        allowedCids: ownedSet,
      });
      const scrapedItems = Array.isArray(result?.items)
        ? filterStudioGalleryItems(result.items, { ownedCids: ownedSet })
        : [];
      const seenKeys = new Set();
      const items = [];
      for (const it of [...assetItems, ...scrapedItems]) {
        if (it?.cid && isDeletedOnSlot(ctx.slotId, it.cid)) continue;
        const key = String(it.mediaId || it.streamUrl || it.upstreamUrl || "");
        if (key && seenKeys.has(key)) continue;
        if (key) seenKeys.add(key);
        items.push(it);
      }
      res.json({
        ok: true,
        ...(result && typeof result === "object" ? result : {}),
        items,
        total: items.length,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/images/generate", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    let requestedModel = sanitizeRequestedModel(body.model);
    if (hasInlineFilesPayload(body.inlineFiles)) {
      sendWorkspaceError(
        req,
        res,
        createSlotError(400, "UNSUPPORTED_FILE", "Inline inlineFiles transfer has been removed. Please use the streaming upload channel.")
      );
      return;
    }

    let ctx;
    try {
      ctx = resolveIsolatedSlotContext(req, { cid: body.cid });
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }
    requestedModel = sanitizeRequestedModel(body.model, slotPool.getSlotTier?.(ctx.slotId) || "");

    // Reference preflight (non-destructive): staged references must still be
    // present, and expired media-token references are re-signed via
    // media/refresh when their source cid+mediaId are known. Anything that
    // cannot be honoured is a clear per-item error — never a silent drop
    // that generates an unrelated image. Nothing is consumed here.
    const studioUploadEntries = [
      ...(Array.isArray(body.uploads) ? body.uploads : []),
      ...(Array.isArray(body.referenceImages) ? body.referenceImages : []),
    ].filter(
      (u) =>
        u &&
        typeof u === "object" &&
        (String(u.uploadId || "").trim() || String(u.uploadPath || u.remoteFileId || "").trim()) &&
        !String(u.mediaToken || "").trim()
    );
    const studioPlan = planStagedAttachments(ctx.userId, studioUploadEntries);
    {
      const seenStudioUploadKeys = new Set();
      let dedupedStudioUploadCount = 0;
      for (const entry of studioPlan.entries) {
        const key = entry.uploadId || entry.uploadPath;
        if (key && seenStudioUploadKeys.has(key)) continue;
        if (key) seenStudioUploadKeys.add(key);
        dedupedStudioUploadCount += 1;
      }
      if (dedupedStudioUploadCount > MAX_ATTACHMENTS_PER_MESSAGE) {
        sendWorkspaceError(
          req,
          res,
          createSlotError(400, "UNSUPPORTED_FILE", "You can attach up to 10 files per message.")
        );
        return;
      }
    }
    if (studioPlan.canPeek || !resolvedUploadRelay) {
      // The studio browser path attaches references from staged memory only;
      // a reference that is not staged (expired, evicted, or >50MiB direct
      // upload) would otherwise be silently ignored downstream.
      const unavailableRefs = studioPlan.entries.filter((e) => !e.stagedPresent);
      if (unavailableRefs.length > 0) {
        sendWorkspaceError(req, res, stagedMissingError(unavailableRefs));
        return;
      }
    }
    try {
      assertUploadEntriesOwned(ctx.userId, studioPlan.entries);
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }
    let effectiveReferenceImages = Array.isArray(body.referenceImages) ? body.referenceImages : [];
    {
      const refreshedRefs = [];
      for (const ref of effectiveReferenceImages) {
        if (!ref || typeof ref !== "object") {
          refreshedRefs.push(ref);
          continue;
        }
        const refSourceCid = normalizeCid(ref.sourceCid || ref.cid || "");
        if (refSourceCid && typeof slotPool.assertConversationAccess === "function") {
          try {
            slotPool.assertConversationAccess({
              userId: ctx.userId, slotId: ctx.slotId, cid: refSourceCid,
              userRole: req.user?.role || "",
            });
          } catch (err) {
            sendWorkspaceError(req, res, err);
            return;
          }
        }
        const tokenMatch = String(ref.streamUrl || "").match(/\/api\/gemini\/media\/([^/?#]+)/);
        const token = String(ref.mediaToken || "").trim() || (tokenMatch ? decodeURIComponent(tokenMatch[1]) : "");
        if (!token) {
          refreshedRefs.push(ref);
          continue;
        }
        let expired = false;
        try {
          verifyMediaToken(token, { store: slotPool.configStore });
        } catch (err) {
          expired = err?.code === "MEDIA_TOKEN_EXPIRED" || err?.status === 410;
          // Non-expiry verification failures are left for the studio layer,
          // which owns the authoritative bound-token check.
        }
        if (!expired) {
          refreshedRefs.push(ref);
          continue;
        }
        const sourceCid = refSourceCid;
        const mediaId = String(ref.mediaId || "").trim();
        const refName = String(ref.name || ref.filename || "reference image").trim().slice(0, 60);
        let renewed = null;
        if (sourceCid) {
          try {
            const refreshResult = await convApi.refreshMediaTokens(ctx.runtime, {
              userId: ctx.userId,
              userRole: req.user?.role || "",
              cid: sourceCid,
              mediaIds: mediaId ? [mediaId] : [],
              mediaDescriptors: mediaId ? [{ mediaId, kind: "image", turnIndex: -1, itemIndex: -1, filename: "" }] : [],
              actorUserId: ctx.userId,
            });
            const items = Array.isArray(refreshResult?.items) ? refreshResult.items : [];
            renewed =
              items.find((i) => mediaId && String(i?.mediaId || "") === mediaId && i?.streamUrl) ||
              (!mediaId && items.filter((i) => i?.kind === "image" && i?.streamUrl).length === 1
                ? items.find((i) => i?.kind === "image" && i?.streamUrl)
                : null);
          } catch {
            renewed = null;
          }
        }
        if (!renewed?.streamUrl) {
          sendWorkspaceError(
            req,
            res,
            createSlotError(
              410,
              "MEDIA_TOKEN_EXPIRED",
              `The reference image "${refName}" has expired and could not be renewed. Re-select it and try again.`
            )
          );
          return;
        }
        const renewedTokenMatch = String(renewed.streamUrl).match(/\/api\/gemini\/media\/([^/?#]+)/);
        refreshedRefs.push({
          ...ref,
          streamUrl: renewed.streamUrl,
          mediaToken: renewedTokenMatch ? decodeURIComponent(renewedTokenMatch[1]) : "",
          mediaId: mediaId || String(renewed.mediaId || ""),
        });
      }
      effectiveReferenceImages = refreshedRefs;
    }

    const requestId = String(body.requestId || "").trim() || generateRequestId("img");
    if (typeof slotPool.registerRequestOwner === "function") {
      slotPool.registerRequestOwner(requestId, { slotId: ctx.slotId, userId: ctx.userId, cid: ctx.cid });
    }

    pruneStreamJobs();
    const jobController = new AbortController();
    const provisionalTitle = deriveProvisionalTitleFromPrompt(body.prompt);
    const job = {
      requestId,
      userId: ctx.userId,
      slotId: ctx.slotId,
      cid: normalizeCid(ctx.cid),
      prompt: String(body.prompt || "").trim(),
      provisionalTitle,
      mode: "chat",
      model: String(requestedModel || "").trim(),
      isTemporary: false,
      startedAt: Date.now(),
      seq: 0,
      events: [],
      done: false,
      stopping: false,
      doneAt: 0,
      terminalEmitted: false,
      subscribers: new Set(),
      controller: jobController,
    };
    streamJobs.set(requestId, job);
    ctx.runtime?.registerAbort?.(requestId, jobController);
    if (!job.isTemporary) {
      emitUserWorkspaceEvent(ctx.userId, {
        reason: "job_started",
        cid: job.cid || `__pending__${requestId}`,
        requestId,
        active: true,
      });
    }

    let lastNotifiedCid = job.cid;
    const broadcastEvent = (eventName, data = {}) => {
      const safeEvent = String(eventName || "message").replace(/[\r\n]/g, "").trim() || "message";
      if (safeEvent === "heartbeat") {
        for (const sub of Array.from(job.subscribers)) {
          sub.sendComment(": keep-alive\n\n");
        }
        return true;
      }
      // Deleted mid-stream: never emit/register/cache anything further.
      if (job.deleted) return false;
      const payloadObj = data && typeof data === "object" ? { ...data } : { value: data };
      const nextCid = normalizeCid(payloadObj.cid || job.cid);
      if (nextCid && (isDeletedOnSlot(ctx.slotId, nextCid) || isDeletedAnySlot(nextCid))) {
        job.deleted = true;
        return false;
      }
      if (nextCid) {
        job.cid = nextCid;
        if (nextCid !== lastNotifiedCid && !job.deleted && !isDeletedOnSlot(ctx.slotId, nextCid)) {
          lastNotifiedCid = nextCid;
          if (typeof slotPool.registerConversationOwner === "function") {
            slotPool.registerConversationOwner(nextCid, {
              slotId: ctx.slotId,
              userId: ctx.effectiveOwnerUserId || ctx.userId,
              isTemp: false,
            });
          }
          invalidateSlotListSwr(ctx.slotId);
          if (slotPool?.localTextCache?.enabled) {
            slotPool.localTextCache.upsertPendingConversation?.(ctx.slotId, nextCid, {
              userId: ctx.userId,
              prompt: body.prompt,
              mode: "chat",
              model: requestedModel || "",
              userAttachments: buildTurnAttachmentsMeta(body.uploads, stagedFiles, ctx.userId),
            });
          }
        }
      }
      job.seq += 1;
      const enriched = {
        ...payloadObj,
        seq: job.seq,
        userId: ctx.userId,
        cid: nextCid,
        requestId,
      };
      updateJobSnapshot(job, safeEvent, enriched);
      const frame = { seq: job.seq, event: safeEvent, data: enriched };
      job.events.push(frame);
      if (job.events.length > MAX_JOB_EVENTS) {
        job.events.splice(0, job.events.length - MAX_JOB_EVENTS);
      }
      if (safeEvent === "done" || safeEvent === "error") {
        job.terminalEmitted = true;
      }
      for (const sub of Array.from(job.subscribers)) {
        sub.send(frame);
      }
      return true;
    };
    broadcastEvent.emit = broadcastEvent;
    broadcastEvent.writeComment = (comment = ": keep-alive\n\n") => {
      for (const sub of Array.from(job.subscribers)) {
        sub.sendComment(comment);
      }
    };
    broadcastEvent.heartbeat = broadcastEvent.writeComment;
    broadcastEvent.write = broadcastEvent.writeComment;

    // Attach initial HTTP POST response as subscriber #1 (closing browser detaches without killing generation!)
    attachResToStreamJob(job, req, res, { afterSeq: 0, heartbeatMs: sseHeartbeatIntervalMs });

    let stagedFiles = [];
    try {
      // Atomic all-or-nothing consumption of the pre-validated reference set.
      const consumed = consumePlannedStaged(ctx.userId, studioPlan);
      if (!consumed.ok) {
        throw stagedMissingError(studioPlan.entries.filter((e) => consumed.missing.includes(e.uploadId)));
      }
      stagedFiles = consumed.files;

      const result = await featureApi.generateStudioImage(
        ctx.runtime,
        {
          ...body,
          // Tier-sanitized model must override the raw body model,
          // and references carry any re-signed tokens from preflight.
          model: requestedModel,
          referenceImages: effectiveReferenceImages,
          stagedFiles,
          timeoutMs: LONG_GENERATION_TIMEOUT_MS,
          userId: ctx.userId,
          cid: ctx.cid,
          requestId,
          signal: jobController.signal,
        },
        broadcastEvent,
        {
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
          store: slotPool.configStore,
          timeoutMs: LONG_GENERATION_TIMEOUT_MS,
        }
      );

      const finalCid = normalizeCid(result?.cid || job.cid);
      const deletedDuringGenerate = Boolean(
        job.deleted || isDeletedOnSlot(ctx.slotId, finalCid) || isDeletedOnSlot(ctx.slotId, ctx.cid)
      );
      if (!deletedDuringGenerate && finalCid && typeof slotPool.registerConversationOwner === "function") {
        slotPool.registerConversationOwner(finalCid, {
          slotId: ctx.slotId,
          userId: ctx.effectiveOwnerUserId || ctx.userId,
          isTemp: false,
          title: provisionalTitle,
          lastMessageAt: Date.now(),
        });
      }
      if (!deletedDuringGenerate && finalCid) {
        const studioUserTurnIndex =
          Number.isInteger(result?.turn?.turnIndex) && result.turn.turnIndex >= 1
            ? result.turn.turnIndex - 1
            : !ctx.cid
              ? 0
              : -1;
        if (result?.turn && studioUserTurnIndex >= 0) {
          result.turn = alignModelTurnMediaCoords(result.turn, studioUserTurnIndex + 1);
        }
        persistUploadAssets(ctx, stagedFiles, finalCid, ctx.slotId, { turnIndex: studioUserTurnIndex });
      }
      if (!deletedDuringGenerate && finalCid && result?.turn) {
        recordTurnMediaAssets(ctx, finalCid, result.turn, body.prompt);
        scheduleMediaPrefetch(ctx.runtime, ctx.effectiveOwnerUserId || ctx.userId, finalCid, [result.turn]);
      }
      invalidateSlotListSwr(ctx.slotId);
      const hasTurnContent = Boolean(
        result?.turn &&
          (String(result.turn.markdown || "").trim() ||
            (Array.isArray(result.turn.media) && result.turn.media.length > 0) ||
            (Array.isArray(result.turn.generatedFiles) && result.turn.generatedFiles.length > 0) ||
            (Array.isArray(result.turn.canvases) && result.turn.canvases.length > 0))
      );
      if (!deletedDuringGenerate && finalCid && slotPool?.localTextCache?.enabled) {
        if (result?.turn && (!result?.stopped || hasTurnContent)) {
          const mediaUrlMap = extractMediaUrlMapFromTurn(result.turn, ctx.runtime, finalCid);
          slotPool.localTextCache.appendChatTurnText(ctx.slotId, finalCid, {
            userId: ctx.userId,
            prompt: body.prompt,
            modelTurn: result.turn,
            model: requestedModel || "",
            mode: "chat",
            stopped: Boolean(result?.stopped),
            isContinuation: Boolean(ctx.cid),
            mediaUrlMap,
            userAttachments: buildTurnAttachmentsMeta(body.uploads, stagedFiles, ctx.userId),
          });
          scheduleSmartTitleSync(ctx.slotId, finalCid, provisionalTitle);
        } else if (result?.stopped) {
          slotPool.localTextCache.markConversationStopped?.(ctx.slotId, finalCid);
        }
      }
      logMediaRouteOutcome({
        route: "images/generate",
        tool: "image_gen",
        durationMs: Date.now() - job.startedAt,
        mediaCount: countTurnMedia(result),
        outcome: result?.stopped ? "stopped" : "ok",
      });
    } catch (err) {
      restoreStagedFiles(ctx.userId, stagedFiles);
      logMediaRouteOutcome({
        route: "images/generate",
        tool: "image_gen",
        durationMs: Date.now() - job.startedAt,
        mediaCount: 0,
        outcome: "error",
        code: String(err?.code || ""),
      });
      if (job.cid && slotPool?.localTextCache?.enabled) {
        slotPool.localTextCache.markConversationStopped?.(ctx.slotId, job.cid);
      }
      invalidateSlotListSwr(ctx.slotId);
      if (!job.terminalEmitted) {
        if (String(err?.code || "").toUpperCase() === "MIGRATION_MESSAGE_TOO_LARGE") {
          const safeMsg =
            String(err?.message || "").trim() ||
            "This message exceeds the single cross-slot migration protocol limit and was not sent upstream. Please shorten it or split it and try again.";
          broadcastEvent("error", {
            code: "MIGRATION_MESSAGE_TOO_LARGE",
            status: 413,
            preserveDraft: true,
            message: safeMsg,
            error: safeMsg,
          });
        } else {
          const mapped = classifySlotError(err);
          broadcastEvent("error", {
            code: mapped.code,
            status: mapped.status,
            message: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
            error: isAdminUser(req.user) ? mapped.adminMessage : mapped.message,
          });
        }
      }
    } finally {
      job.done = true;
      job.doneAt = Date.now();
      if (!job.isTemporary) {
        emitUserWorkspaceEvent(ctx.userId, {
          reason: "job_done",
          cid: job.cid || "",
          requestId,
          active: false,
        });
      }
      if (job.orphanTimer) {
        clearTimeout(job.orphanTimer);
        job.orphanTimer = null;
      }
      for (const sub of Array.from(job.subscribers)) {
        sub.close();
      }
      slotPool.clearRequestOwner?.(requestId);
      ctx.runtime?.clearAbort?.(requestId);
    }
  });

  // 2. Daily Brief
  geminiSubRouter.get("/daily-brief", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const result = await featureApi.getDailyBrief(ctx.runtime, {
        userId: ctx.userId,
        signal: tracker.signal,
        store: slotPool.configStore,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/daily-brief/refresh", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      assertSharedSlotAdmin(req, ctx);
      const result = await featureApi.refreshDailyBrief(ctx.runtime, {
        userId: ctx.userId,
        signal: tracker.signal,
        store: slotPool.configStore,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  // 3. Gems CRUD
  geminiSubRouter.get("/gems", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const result = await featureApi.listGems(ctx.runtime, {
        userId: ctx.userId,
        signal: tracker.signal,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/gems", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      assertSharedSlotAdmin(req, ctx);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await featureApi.createGem(ctx.runtime, {
        ...body,
        userId: ctx.userId,
        signal: tracker.signal,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.patch("/gems/:id", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      assertSharedSlotAdmin(req, ctx);
      const result = await featureApi.updateGem(ctx.runtime, {
        userId: ctx.userId,
        id: req.params.id,
        patch: req.body && typeof req.body === "object" ? req.body : {},
        signal: tracker.signal,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.delete("/gems/:id", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      assertSharedSlotAdmin(req, ctx);
      const result = await featureApi.deleteGem(ctx.runtime, {
        userId: ctx.userId,
        id: req.params.id,
        signal: tracker.signal,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  // 4. Saved Info CRUD
  geminiSubRouter.get("/saved-info", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      assertSharedSlotAdmin(req, ctx);
      const result = await featureApi.listSavedInfo(ctx.runtime, {
        userId: ctx.userId,
        signal: tracker.signal,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/saved-info", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      assertSharedSlotAdmin(req, ctx);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await featureApi.createSavedInfo(ctx.runtime, {
        ...body,
        userId: ctx.userId,
        signal: tracker.signal,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.patch("/saved-info/:id", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      assertSharedSlotAdmin(req, ctx);
      const result = await featureApi.updateSavedInfo(ctx.runtime, {
        userId: ctx.userId,
        id: req.params.id,
        patch: req.body && typeof req.body === "object" ? req.body : {},
        signal: tracker.signal,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.delete("/saved-info/:id", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      assertSharedSlotAdmin(req, ctx);
      const result = await featureApi.deleteSavedInfo(ctx.runtime, {
        userId: ctx.userId,
        id: req.params.id,
        signal: tracker.signal,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  // 5. Extensions
  geminiSubRouter.get("/extensions", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const result = await featureApi.listExtensions(ctx.runtime, {
        userId: ctx.userId,
        signal: tracker.signal,
        store: slotPool.configStore,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.patch("/extensions/:id", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      assertSharedSlotAdmin(req, ctx);
      const result = await featureApi.toggleExtension(ctx.runtime, {
        userId: ctx.userId,
        id: req.params.id,
        enabled: Boolean(req.body?.enabled),
        signal: tracker.signal,
        store: slotPool.configStore,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  // ================= LIVE RESUME SYNC (generating chat / Deep Research) =================

  async function syncLiveConversationSnapshot(runtime, page, { slotId, userId, cid }) {
    const cleanCid = normalizeCid(cid);
    if (!runtime || !page || !cleanCid || !userId) return null;
    if (isDeletedOnSlot(slotId, cleanCid)) return null;
    const extractFn = convApi.extractLiveConversationFromOpenPage || extractLiveConversationFromOpenPage;
    if (typeof extractFn !== "function") return null;
    const snap = await extractFn(runtime, page, { userId, cid: cleanCid });
    if (isDeletedOnSlot(slotId, cleanCid)) return null;
    if (!snap || !Array.isArray(snap.turns) || snap.turns.length === 0) return null;

    if (
      !snap.isUpstreamGenerating &&
      !snap.taskMeta?.pendingConfirmation &&
      slotPool?.localTextCache?.enabled
    ) {
      try {
        const mediaUrls = getConversationMediaUrls(runtime, cleanCid);
        slotPool.localTextCache.saveConversationText(slotId, cleanCid, {
          userId,
          title: snap.title || "",
          turns: snap.turns,
          taskMeta: snap.taskMeta || null,
          model: snap.model || "",
          mode: normalizeChatMode(snap.mode || snap.taskMeta?.mode),
          mediaUrlMap: mediaUrls,
        });
      } catch {}
    }
    return snap;
  }

  function startResumedWatchJob(
    ctx,
    { initialSurface = null, maxIdleMs = 20_000, maxTotalMs = 60 * 60_000, mode = "chat" } = {}
  ) {
    const cleanCid = normalizeCid(ctx?.cid);
    if (!cleanCid || !ctx?.userId || !ctx?.runtime) return "";

    // Reuse existing active stream/watch job for this exact (slotId, cid, userId)
    for (const existing of streamJobs.values()) {
      if (
        !existing.done &&
        !existing.stopping &&
        existing.slotId === ctx.slotId &&
        existing.userId === ctx.userId &&
        normalizeCid(existing.cid) === cleanCid
      ) {
        return existing.requestId;
      }
    }

    const requestId = `watch_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const jobController = new AbortController();
    const startedAt = Date.now();
    const watchMode = normalizeChatMode(mode);
    const job = {
      requestId,
      userId: ctx.userId,
      slotId: ctx.slotId,
      cid: cleanCid,
      mode: watchMode,
      model: "",
      provisionalTitle: "",
      startedAt,
      done: false,
      stopping: false,
      doneAt: 0,
      seq: 0,
      events: [],
      subscribers: new Set(),
      controller: jobController,
      orphanTimer: null,
      terminalEmitted: false,
      isWatchJob: true,
      snapshot: {
        markdown: "",
        thinking: { title: "", text: "", steps: [], durationSec: 0, isThinking: false },
        media: null,
        canvases: null,
        citations: null,
        richCards: null,
        generatedFiles: null,
        actionConfirmation: null,
        interactiveCards: null,
      },
    };
    pruneStreamJobs();
    streamJobs.set(requestId, job);
    if (typeof slotPool.registerRequestOwner === "function") {
      slotPool.registerRequestOwner(requestId, { slotId: ctx.slotId, userId: ctx.userId, cid: cleanCid });
    }
    ctx.runtime?.registerAbort?.(requestId, jobController);

    const resolveWatchPage = (runtime, targetCid) => {
      if (!runtime) return null;
      if (typeof runtime.findOpenPageForCid === "function") {
        const found = runtime.findOpenPageForCid(targetCid);
        if (found) return found;
      }
      if (typeof runtime.getPageForCid === "function") {
        const mapped = runtime.getPageForCid(targetCid);
        if (mapped) return mapped;
      }
      return runtime.page || null;
    };

    const emitWatchEvent = (eventName, payload = {}) => {
      if (job.done) return false;
      job.seq += 1;
      const enriched = {
        ...payload,
        seq: job.seq,
        userId: ctx.userId,
        cid: cleanCid,
        requestId,
      };
      const frame = { seq: job.seq, event: eventName, data: enriched };
      job.events.push(frame);
      if (job.events.length > MAX_JOB_EVENTS) {
        job.events.splice(0, job.events.length - MAX_JOB_EVENTS);
      }
      if (eventName === "done" || eventName === "error") {
        job.terminalEmitted = true;
      }
      for (const sub of Array.from(job.subscribers)) {
        sub.send(frame);
      }
      return true;
    };

    void (async () => {
      let lastSig = String(initialSurface?.activitySig || "");
      let sawActivity = Boolean(initialSurface?.isUpstreamGenerating);
      let idleAfterActivityChecks = 0;
      let lastSnap = null;
      const deadline = startedAt + maxTotalMs;
      const idleStartDeadline = startedAt + maxIdleMs;

      try {
        while (!job.stopping && !jobController.signal.aborted && Date.now() < deadline) {
          const page = resolveWatchPage(ctx.runtime, cleanCid);
          if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
            break;
          }

          const surface = await inspectActiveGenerationOnPage(page);
          if (!surface.activitySig) {
            break;
          }
          if (surface.pageCid && normalizeCid(surface.pageCid) !== cleanCid) {
            break;
          }

          const planRunning = Boolean(
            surface.planStatusText && !/^(?:complete|已完成|完成)$/i.test(String(surface.planStatusText).trim())
          );
          const isActiveNow = Boolean(surface.isUpstreamGenerating || (watchMode === "task" && planRunning));
          const changed = surface.activitySig !== lastSig;
          if (isActiveNow || changed) {
            sawActivity = true;
            idleAfterActivityChecks = 0;
          } else if (sawActivity) {
            idleAfterActivityChecks += 1;
          }

          if (changed || (sawActivity && !lastSnap)) {
            lastSig = surface.activitySig;
            let snap = await syncLiveConversationSnapshot(ctx.runtime, page, {
              slotId: ctx.slotId,
              userId: ctx.userId,
              cid: cleanCid,
            });
            if (snap) {
              lastSnap = snap;
              emitWatchEvent("conversation_sync", snap);
            }
          }

          if (!sawActivity && Date.now() >= idleStartDeadline) {
            break;
          }
          if (sawActivity && !isActiveNow && idleAfterActivityChecks >= 2) {
            // One final settled snapshot before finishing cleanly
            const finalSnap = await syncLiveConversationSnapshot(ctx.runtime, page, {
              slotId: ctx.slotId,
              userId: ctx.userId,
              cid: cleanCid,
            });
            if (finalSnap) {
              lastSnap = finalSnap;
              emitWatchEvent("conversation_sync", finalSnap);
            }
            break;
          }

          await new Promise((resolve) => {
            const t = setTimeout(resolve, surface.isUpstreamGenerating ? 1200 : 1600);
            t.unref?.();
          });
        }
      } catch {
        // Watch job exits silently on transient page close
      } finally {
        const lastModelTurn = Array.isArray(lastSnap?.turns)
          ? [...lastSnap.turns].reverse().find((t) => t?.role === "model") || null
          : null;
        if (!job.deleted && lastSnap && Array.isArray(lastSnap.turns) && lastSnap.turns.length > 0 && !isDeletedOnSlot(ctx.slotId, cleanCid)) {
          const resolvedWatchMode =
            normalizeChatMode(lastSnap.mode || lastSnap.taskMeta?.mode || watchMode) === "task" ||
            Boolean(lastSnap.taskMeta?.hasComputerUse) ||
            hasTaskTurnSignals(lastSnap.turns, lastSnap.taskMeta)
              ? "task"
              : "chat";
          if (resolvedWatchMode === "task") {
            ctx.runtime?.rememberTaskCid?.(cleanCid);
          }
          const watchOwner = ctx.effectiveOwnerUserId || ctx.userId;
          slotPool.updateConversationMeta?.(ctx.slotId, cleanCid, {
            lastMessageAt: Date.now(),
            snippet: String(lastModelTurn?.markdown || "").slice(0, 200) || null,
            mode: resolvedWatchMode,
          });
          if (migrationManager) {
            try {
              migrationManager.ensureLogicalConversation({
                localConvId: cleanCid,
                ownerUserId: watchOwner,
                title: lastSnap.title || "New chat",
                activeSlotId: ctx.slotId,
                upstreamConvId: cleanCid,
                mode: resolvedWatchMode,
                model: sanitizeRequestedModel(lastSnap.model),
                touch: true,
              });
            } catch {}
          }
          if (slotPool?.localTextCache?.enabled) {
            try {
              const mediaUrls = getConversationMediaUrls(ctx.runtime, cleanCid);
              slotPool.localTextCache.saveConversationText(ctx.slotId, cleanCid, {
                userId: watchOwner,
                title: lastSnap.title || "",
                turns: lastSnap.turns,
                taskMeta: lastSnap.taskMeta || null,
                model: lastSnap.model || "",
                mode: resolvedWatchMode,
                mediaUrlMap: mediaUrls,
              });
            } catch {}
          }
          scheduleFilePrefetch(ctx.runtime, watchOwner, cleanCid, lastSnap.turns);
          scheduleMediaPrefetch(ctx.runtime, watchOwner, cleanCid, lastSnap.turns);
          if (lastModelTurn) {
            recordTurnMediaAssets(ctx, cleanCid, lastModelTurn);
          }
          invalidateSlotListSwr(ctx.slotId);
        }
        if (!job.terminalEmitted) {
          emitWatchEvent("done", {
            stopped: Boolean(job.stopping),
            hasComputer: Boolean(lastSnap?.taskMeta?.hasComputerUse),
            turn: lastModelTurn,
          });
        }
        job.done = true;
        job.doneAt = Date.now();
        for (const sub of Array.from(job.subscribers)) {
          sub.close();
        }
        if (typeof slotPool.clearRequestOwner === "function") {
          slotPool.clearRequestOwner(requestId);
        }
        ctx.runtime?.clearAbort?.(requestId);
      }
    })();

    return requestId;
  }

  // Catch-all for unknown /api/gemini/* paths
  geminiSubRouter.use((req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "The requested workspace endpoint was not found",
    });
  });

  // ================= DEPRECATED LEGACY RELAY ROUTES (EXPLICIT 404 NOT_FOUND) =================

  const legacyRelayRouter = express.Router();
  legacyRelayRouter.use(setWorkspaceSecurityHeaders);
  legacyRelayRouter.post("/upload/init", (req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "The legacy relay upload init endpoint is deprecated. Use /api/gemini/upload/stream instead.",
    });
  });
  legacyRelayRouter.post("/download/sign", (req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "The legacy relay download signing endpoint is deprecated. Use /api/gemini/media/:token instead.",
    });
  });
  legacyRelayRouter.use((req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "The legacy relay endpoint is deprecated",
    });
  });

  // ================= DUAL-MOUNT ROOT ROUTER =================
  // Supports app.use(router), app.use("/api", router), and app.use("/api/gemini", router)

  const rootRouter = express.Router();
  rootRouter.use("/api/gemini", geminiSubRouter);
  rootRouter.use("/api/relay", legacyRelayRouter);
  rootRouter.use("/gemini", (req, res, next) => {
    const base = String(req.baseUrl || "").replace(/\/+$/, "");
    if (base === "/api" || base.endsWith("/api")) {
      return geminiSubRouter(req, res, next);
    }
    return next();
  });
  rootRouter.use("/relay", (req, res, next) => {
    const base = String(req.baseUrl || "").replace(/\/+$/, "");
    if (base === "/api" || base.endsWith("/api")) {
      return legacyRelayRouter(req, res, next);
    }
    return next();
  });
  rootRouter.use((req, res, next) => {
    const base = String(req.baseUrl || "").replace(/\/+$/, "");
    if (base === "/api/gemini" || base.endsWith("/api/gemini")) {
      return geminiSubRouter(req, res, next);
    }
    if (base === "/api/relay" || base.endsWith("/api/relay")) {
      return legacyRelayRouter(req, res, next);
    }
    return next();
  });

  return rootRouter;
}
