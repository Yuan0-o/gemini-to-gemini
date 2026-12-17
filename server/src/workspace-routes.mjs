import crypto from "node:crypto";
import express from "express";
import { createMediaStreamRelay } from "./media-stream-relay.mjs";
import { createUploadStreamRelay } from "./upload-stream-relay.mjs";
import { verifyMediaToken } from "./relay-provider.mjs";
import {
  isGenericConversationTitle,
  deriveProvisionalTitleFromPrompt,
} from "./local-text-cache.mjs";
import {
  classifySlotError,
  createSlotError,
  formatSafeErrorResponse,
} from "./slot-pool.mjs";
import {
  normalizeCid,
  listConversations,
  getConversation,
  getConversationMediaUrls,
  extractLiveConversationFromOpenPage,
  pinConversation,
  renameConversation,
  deleteConversation,
  disposeTempChat,
  refreshMediaTokens,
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
  validateModifyStyle,
  validateFeedbackRating,
  validateShareMode,
  validateResearchAction,
  validateActionDecision,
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
  normalizeScheduledStatusFilter,
  computeNextAutoDispatchAt,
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
  listNotebooks,
  createNotebook,
  attachNotebookSource,
} from "./slot-workspace-features.mjs";
import {
  attachTaskStream,
  takeoverTask,
  releaseTask,
  forwardTaskInput,
  inspectRemoteBrowserSurface,
} from "./slot-task-browser.mjs";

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

const MAX_BEACON_TEXT_BODY_BYTES = 16 * 1024;

async function readPlainTextJsonBody(req, maxBytes = MAX_BEACON_TEXT_BODY_BYTES) {
  if (req._body) {
    return req.body && typeof req.body === "object" ? req.body : {};
  }
  const contentType = String(req.headers?.["content-type"] || "");
  if (!/^text\/plain\b/i.test(contentType) || req.readableEnded) {
    return req.body && typeof req.body === "object" ? req.body : {};
  }
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        finishReject(createSlotError(413, "UNSUPPORTED_FILE", "请求体超出 16KB 限制"));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        finishResolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        finishResolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch {
        finishResolve({});
      }
    };
    const onError = () => finishResolve({});
    const onAborted = () => finishResolve({});

    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("aborted", onAborted);
  });
}

function parseTurnIndexParam(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw createSlotError(400, "FORBIDDEN", "参数 turnIndex 必须为非负整数");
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
  taskBrowserMod = null,
  migrationManager = null,
  sseHeartbeatIntervalMs = DEFAULT_SSE_HEARTBEAT_MS,
} = {}) {
  if (!slotPool || typeof slotPool.getSlotRuntime !== "function") {
    throw new TypeError("createWorkspaceRouter requires an injected slotPool instance");
  }
  if (typeof requireAuth !== "function") {
    throw new TypeError("createWorkspaceRouter requires a requireAuth middleware function");
  }

  const dbHandle = resolveDbHandle(db) || resolveDbHandle(slotPool.db);
  const useProdListSwr = !conversationsMod;
  const slotListSwrCache = new Map(); // slotId -> { ts, data, inFlight }
  const LIST_SWR_TTL_MS = 25_000;

  const invalidateSlotListSwr = (slotId) => {
    const sid = String(slotId || "").trim();
    if (sid) slotListSwrCache.delete(sid);
  };
  if (slotPool && typeof slotPool === "object") {
    slotPool.onLocalListSynced = (sid) => invalidateSlotListSwr(sid);
  }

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
    const delays = [4000, 12000, 25000];
    const runAt = (idx) => {
      if (idx >= delays.length) return;
      const delay = idx === 0 ? delays[0] : delays[idx] - delays[idx - 1];
      setTimeout(async () => {
        try {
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
  };
  const bgConvRefreshBySlot = new Set();
  const featureApi = {
    getLibrary: workspaceFeaturesMod?.getLibrary || getLibrary,
    getImagesStudio: workspaceFeaturesMod?.getImagesStudio || getImagesStudio,
    generateStudioImage: workspaceFeaturesMod?.generateStudioImage || generateStudioImage,
    listScheduledTasks: workspaceFeaturesMod?.listScheduledTasks || listScheduledTasks,
    getScheduledTaskDetail: workspaceFeaturesMod?.getScheduledTaskDetail || getScheduledTaskDetail,
    createScheduledTask: workspaceFeaturesMod?.createScheduledTask || createScheduledTask,
    updateScheduledTask: workspaceFeaturesMod?.updateScheduledTask || updateScheduledTask,
    runScheduledTaskNow: workspaceFeaturesMod?.runScheduledTaskNow || runScheduledTaskNow,
    deleteScheduledTask: workspaceFeaturesMod?.deleteScheduledTask || deleteScheduledTask,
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
    listNotebooks: workspaceFeaturesMod?.listNotebooks || listNotebooks,
    createNotebook: workspaceFeaturesMod?.createNotebook || createNotebook,
    attachNotebookSource: workspaceFeaturesMod?.attachNotebookSource || attachNotebookSource,
  };
  const bindApi = (mod, methodName, fallbackFn) =>
    mod && typeof mod[methodName] === "function" ? mod[methodName].bind(mod) : fallbackFn;

  const taskApi = {
    attachTaskStream: bindApi(taskBrowserMod, "attachTaskStream", attachTaskStream),
    takeoverTask: bindApi(taskBrowserMod, "takeoverTask", takeoverTask),
    releaseTask: bindApi(taskBrowserMod, "releaseTask", releaseTask),
    forwardTaskInput: bindApi(taskBrowserMod, "forwardTaskInput", forwardTaskInput),
  };

  const getSlotContextFn = (sid) =>
    typeof slotPool.getSlotContext === "function"
      ? slotPool.getSlotContext(sid)
      : slotPool.getSlotRuntime(sid, { allowDuringLogin: true });

  const registerScheduledChipsFromTurns = (slotId, userId, cid, turns) => {
    if (!slotId || !userId || !Array.isArray(turns) || typeof slotPool.registerScheduledTaskOwner !== "function") {
      return;
    }
    const cleanCid = normalizeCid(cid);
    for (const turn of turns) {
      const cards = Array.isArray(turn?.interactiveCards) ? turn.interactiveCards : [];
      for (const card of cards) {
        if (!card || card.kind !== "scheduled_task") continue;
        const tid = String(card.scheduledTaskId || "").trim();
        if (!tid) continue;
        const subText = String(card.subtitle || card.schedule || "").trim();
        const statusText = String(card.statusText || subText).trim();
        slotPool.registerScheduledTaskOwner(tid, {
          slotId,
          userId,
          title: String(card.title || card.text || "").trim(),
          scheduleText: subText,
          status: /paused|已暂停/i.test(statusText) ? "paused" : "active",
          threadCid: cleanCid,
          lastRunCid: cleanCid,
          ...(cleanCid ? { runEntry: { cid: cleanCid, source: "chat_created" } } : {}),
        });
      }
    }
  };

  const assertOwnedScheduledTask = (ctx, rawId) => {
    const tid = String(rawId ?? "").trim();
    if (!tid) {
      throw createSlotError(400, "UNSUPPORTED_FILE", "缺少定时任务标识");
    }
    if (slotPool.strictCidIsolation === false || typeof slotPool.getScheduledTaskOwner !== "function") {
      return { taskId: tid, userId: ctx.userId, slotId: ctx.slotId, title: "", threadCid: "", status: "active" };
    }
    const owner = slotPool.getScheduledTaskOwner(tid, ctx.slotId);
    if (!owner || owner.userId !== ctx.userId) {
      throw createSlotError(403, "FORBIDDEN", "当前账号无权操作该定时任务");
    }
    return owner;
  };

  // Auto-instantiate lock-free M01 media & upload relays when not explicitly supplied (unless disabled with false)
  const resolvedMediaRelay =
    mediaStreamRelay === false
      ? null
      : mediaStreamRelay ||
        createMediaStreamRelay({
          getSlotContext: getSlotContextFn,
          store: slotPool.configStore,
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
   * Authoritative user-to-slot binding & cross-slot / cross-user isolation check.
   */
  function resolveIsolatedSlotContext(
    req,
    { cid = "", allowDuringLogin = false, allowUnownedTemp = false, allowInternalSharedRead = false } = {}
  ) {
    const userId = String(req.user?.id ?? "").trim();
    if (!userId) {
      const siteErr = createSlotError(401, "SLOT_AUTH_EXPIRED", "登录状态已失效，请重新登录");
      siteErr.authScope = "site";
      throw siteErr;
    }

    const fromCluster = Boolean(req.user?.fromCluster);
    let boundSlotId = String(req.user?.slotId ?? "").trim();
    if (dbHandle && !fromCluster) {
      try {
        const userRow = dbHandle.prepare("SELECT id, role, enabled, slot_id FROM users WHERE id = ?").get(userId);
        if (userRow) {
          if (!userRow.enabled) {
            throw createSlotError(403, "FORBIDDEN", "当前账号已被管理员停用");
          }
          const dbSlotId = String(userRow.slot_id ?? "").trim();
          if (boundSlotId && dbSlotId && boundSlotId !== dbSlotId) {
            throw createSlotError(403, "FORBIDDEN", "当前账号槽位绑定不匹配，拒绝跨槽位访问");
          }
          boundSlotId = dbSlotId || boundSlotId;
          req.user.slotId = boundSlotId;
        }
      } catch (err) {
        if (err?.code === "FORBIDDEN") throw err;
      }
    }

    // Explicitly block any cross-slot override attempt in query, header, or body
    const requestedSlotId = String(
      req.headers?.["x-slot-id"] || req.query?.slotId || req.body?.slotId || ""
    ).trim();
    if (requestedSlotId && requestedSlotId !== boundSlotId) {
      throw createSlotError(403, "FORBIDDEN", "当前账号无权跨槽位访问其他槽位资源");
    }

    const cleanCid = normalizeCid(cid);
    let effectiveSlotId = boundSlotId;
    let isSharedRead = false;
    let sharedOwnerUserId = "";

    if (cleanCid && allowInternalSharedRead) {
      const ownOwner =
        boundSlotId && typeof slotPool.getConversationOwner === "function"
          ? slotPool.getConversationOwner(cleanCid, boundSlotId)
          : null;
      const isSelfOwned = Boolean(ownOwner && ownOwner.userId === userId);
      if (!isSelfOwned && typeof slotPool.getInternalShare === "function") {
        const shareRec = slotPool.getInternalShare(cleanCid);
        if (shareRec && shareRec.slotId) {
          effectiveSlotId = shareRec.slotId;
          isSharedRead = true;
          sharedOwnerUserId = String(shareRec.ownerUserId || "").trim();
        }
      }
    }

    if (!effectiveSlotId) {
      throw createSlotError(403, "FORBIDDEN", "当前账号未绑定可用槽位，请联系管理员配置");
    }

    if ((fromCluster || isSharedRead) && dbHandle) {
      const slotRow = dbHandle.prepare("SELECT id, enabled FROM gemini_slots WHERE id = ?").get(effectiveSlotId);
      if (!slotRow) {
        throw createSlotError(404, "NOT_FOUND", "指定的 Gemini 槽位不存在");
      }
      if (!slotRow.enabled) {
        throw createSlotError(403, "FORBIDDEN", "指定的 Gemini 槽位已被停用");
      }
    }

    const logicalConv = cleanCid && migrationManager ? migrationManager.getLogicalConversation(cleanCid) : null;
    if (logicalConv && logicalConv.ownerUserId && logicalConv.ownerUserId !== userId && !allowInternalSharedRead) {
      throw createSlotError(403, "FORBIDDEN", "当前账号无权访问该对话");
    }
    const isLogicalOwner = Boolean(logicalConv && logicalConv.ownerUserId === userId);

    if (cleanCid && typeof slotPool.assertConversationAccess === "function") {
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
          allowInternalSharedRead,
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
      cid: cleanCid,
      runtime,
      isSharedRead,
      sharedOwnerUserId,
      logicalConv,
    };
  }

  const resolveUpstreamCid = (ctx) => normalizeCid(ctx?.logicalConv?.upstreamConvId || ctx?.cid || "");

  const hasMigratedAlias = (ctx) =>
    Boolean(
      ctx?.logicalConv?.upstreamConvId &&
        normalizeCid(ctx.logicalConv.upstreamConvId) !== normalizeCid(ctx.cid)
    );

  const isPendingLazyMigration = (ctx) =>
    Boolean(ctx?.logicalConv?.activeSlotId && ctx.logicalConv.activeSlotId !== ctx.slotId);

  const buildTurnAttachmentsMeta = (uploads = [], stagedFiles = []) => {
    const out = [];
    const seen = new Set();
    const addMeta = (item) => {
      if (!item || typeof item !== "object") return;
      const name = String(item.name || item.filename || item.originalName || "").trim();
      if (!name) return;
      const mimeType = String(item.mimeType || item.mime || item.type || "application/octet-stream").trim();
      const size = Number.isFinite(Number(item.size)) ? Math.max(0, Math.floor(Number(item.size))) : 0;
      const kind = String(item.kind || (mimeType.startsWith("image/") ? "image" : "file")).trim();
      const key = `${name}|${mimeType}|${size}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ name: name.slice(0, 240), mimeType: mimeType.slice(0, 120), size, kind: kind.slice(0, 32) });
    };
    if (Array.isArray(uploads)) uploads.forEach(addMeta);
    if (Array.isArray(stagedFiles)) stagedFiles.forEach(addMeta);
    return out;
  };

  const formatCleanTimelineTurns = (cid) => {
    if (!migrationManager) return [];
    if (typeof migrationManager.getDisplayTimelineWithMapping === "function") {
      return migrationManager.getDisplayTimelineWithMapping(cid);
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
    return out;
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
        "该轮次属于跨槽位迁移前的历史记录，在当前上游槽位不可编辑或重新生成"
      );
    }
    return { upstreamTurnIndex: mapping.upstreamTurnIndex, mapping };
  };

  function syncUserSlotBindingMiddleware(req, res, next) {
    try {
      const userId = String(req.user?.id ?? "").trim();
      if (!userId) {
        const siteErr = createSlotError(401, "SLOT_AUTH_EXPIRED", "登录状态已失效，请重新登录");
        siteErr.authScope = "site";
        sendWorkspaceError(req, res, siteErr);
        return;
      }
      const fromCluster = Boolean(req.user?.fromCluster);
      if (dbHandle && !fromCluster) {
        const userRow = dbHandle.prepare("SELECT enabled, slot_id FROM users WHERE id = ?").get(userId);
        if (userRow) {
          if (!userRow.enabled) {
            sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "当前账号已被管理员停用"));
            return;
          }
          if (userRow.slot_id !== undefined && userRow.slot_id !== null) {
            const dbSlotId = String(userRow.slot_id).trim();
            if (req.user.slotId && dbSlotId && String(req.user.slotId).trim() !== dbSlotId) {
              sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "当前账号槽位绑定不匹配"));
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
          createSlotError(403, "FORBIDDEN", "当前账号无权跨槽位访问其他槽位资源")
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

  // 2. Route-scoped JSON parser (2mb limit; skips if outer app already parsed body)
  const jsonParser = express.json({ limit: "2mb" });
  geminiSubRouter.use((req, res, next) => {
    if (req._body) return next();
    return jsonParser(req, res, next);
  });
  geminiSubRouter.use((err, req, res, next) => {
    if (!err) return next();
    if (err.type === "entity.parse.failed" || err instanceof SyntaxError) {
      sendWorkspaceError(req, res, createSlotError(400, "FORBIDDEN", "JSON 请求体格式无效"));
      return;
    }
    if (err.type === "entity.too.large") {
      sendWorkspaceError(req, res, createSlotError(413, "UNSUPPORTED_FILE", "请求体超出 2MB 限制，请使用流式上传接口"));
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
        sendWorkspaceError(req, res, createSlotError(401, "UNAUTHORIZED", "请先登录"));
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
      const { googleAvatarUpstreamUrl, ...safeStatus } = status || {};
      let googleAvatarStreamUrl = "";
      if (googleAvatarUpstreamUrl && typeof runtime?.signMediaToken === "function") {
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
      res.json({
        ok: true,
        slotId,
        ...safeStatus,
        ...(googleAvatarStreamUrl ? { googleAvatarStreamUrl } : {}),
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.get("/models", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const { slotId } = resolveIsolatedSlotContext(req, { allowDuringLogin: true });
      const force = req.query?.force === "1" || req.query?.force === "true";
      const data = await slotPool.getSlotModels(slotId, { force, signal: tracker.signal });
      res.json({
        ok: true,
        slotId,
        ...data,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  // ================= M03 CONVERSATIONS, TEMP CHAT & MEDIA REFRESH =================

  geminiSubRouter.get("/conversations", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const { userId, slotId, runtime } = resolveIsolatedSlotContext(req);
      const cursor = String(req.query?.cursor ?? "").trim();
      const limit = req.query?.limit !== undefined ? Number(req.query.limit) : undefined;
      const q = String(req.query?.q ?? req.query?.query ?? "").trim();
      const force = req.query?.force === "1" || req.query?.force === "true";

      const localCache = slotPool?.localTextCache?.enabled ? slotPool.localTextCache : null;
      const canUseSwr = useProdListSwr && !cursor && !q && !force;
      let result = null;
      if (canUseSwr) {
        const cached = slotListSwrCache.get(slotId);
        const now = Date.now();
        if (cached && cached.data) {
          result = cached.data;
          if (now - cached.ts >= LIST_SWR_TTL_MS && !cached.inFlight) {
            const bg = convApi
              .listConversations(runtime, { cursor: "", limit: limit || 40, q: "", query: "", force: false })
              .then((fresh) => {
                if (fresh && Array.isArray(fresh.items)) {
                  slotListSwrCache.set(slotId, { ts: Date.now(), data: fresh, inFlight: null });
                  localCache?.saveConversationList(slotId, fresh);
                }
              })
              .catch(() => {
                const cur = slotListSwrCache.get(slotId);
                if (cur && cur.inFlight === bg) cur.inFlight = null;
              });
            cached.inFlight = bg;
          }
        } else if (localCache) {
          // Instant <5ms cold-RAM serve from Ubuntu local SQLite list cache, with silent background refresh!
          const diskList = localCache.getConversationList(slotId);
          if (diskList && (diskList.items.length > 0 || diskList.pinnedItems.length > 0)) {
            result = diskList;
            const entry = { ts: diskList.syncedAt || 0, data: diskList, inFlight: null };
            slotListSwrCache.set(slotId, entry);
            if (now - entry.ts >= LIST_SWR_TTL_MS) {
              const bg = convApi
                .listConversations(runtime, { cursor: "", limit: limit || 40, q: "", query: "", force: false })
                .then((fresh) => {
                  if (fresh && Array.isArray(fresh.items)) {
                    slotListSwrCache.set(slotId, { ts: Date.now(), data: fresh, inFlight: null });
                    localCache.saveConversationList(slotId, fresh);
                  }
                })
                .catch(() => {
                  const cur = slotListSwrCache.get(slotId);
                  if (cur && cur.inFlight === bg) cur.inFlight = null;
                });
              entry.inFlight = bg;
            }
          }
        }
      }

      if (!result) {
        result = await convApi.listConversations(runtime, {
          cursor,
          limit,
          q,
          query: q,
          force,
          signal: tracker.signal,
        });
        if (!cursor && !q && result && Array.isArray(result.items)) {
          if (useProdListSwr) {
            slotListSwrCache.set(slotId, { ts: Date.now(), data: result, inFlight: null });
          }
          localCache?.saveConversationList(slotId, result);
        }
      }

      const enforceCidFilter =
        typeof slotPool.listUserConversationIds === "function" && slotPool.strictCidIsolation !== false;
      const ownedCids = enforceCidFilter ? slotPool.listUserConversationIds(userId, slotId) : [];
      const ownedSet = enforceCidFilter ? new Set(ownedCids.map((c) => normalizeCid(c)).filter(Boolean)) : null;

      const rawItems = Array.isArray(result?.items) ? result.items : [];
      const rawPinned = Array.isArray(result?.pinnedItems) ? result.pinnedItems : [];
      const healTitle = (it) => {
        if (!it || typeof it !== "object") return it;
        const cid = normalizeCid(it.cid || it.id);
        const curTitle = String(it.title || "").trim();
        let nextTitle = curTitle;
        if (isGenericConversationTitle(curTitle) && localCache) {
          const better = localCache.resolveBetterTitle(slotId, cid, curTitle);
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
        .filter((j) => !j.isTemporary && j.userId === userId && j.slotId === slotId)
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
            title: job.provisionalTitle || "新对话",
            mode: job.mode || "chat",
            model: job.model || "",
          });
        }
      }

      // Merge any currently running background jobs for this user/slot so refreshing or switching
      // immediately displays active Chat / Task / Image conversations (including pre-cid pending jobs!)
      if (!cursor && !q) {
        const activeJobs = userSlotJobs.filter((j) => !j.done && !j.stopping);
        for (const job of activeJobs) {
          const jobCid = normalizeCid(job.cid);
          if (!jobCid) {
            const pendingId = `__pending__${job.requestId}`;
            if (!filteredItems.some((i) => i?.cid === pendingId)) {
              filteredItems.unshift({
                cid: pendingId,
                id: pendingId,
                title: job.provisionalTitle || "新对话",
                pinned: false,
                updatedAt: job.startedAt || Date.now(),
                url: "",
                isTemp: false,
                isPending: true,
                isGenerating: true,
                activeRequestId: job.requestId,
                mode: job.mode || "chat",
                model: job.model || "",
              });
            }
            continue;
          }
          const pinnedIdx = filteredPinned.findIndex((p) => normalizeCid(p?.cid) === jobCid);
          if (pinnedIdx >= 0) {
            filteredPinned[pinnedIdx] = {
              ...filteredPinned[pinnedIdx],
              isGenerating: true,
              activeRequestId: job.requestId,
            };
            continue;
          }
          const idx = filteredItems.findIndex((i) => normalizeCid(i?.cid) === jobCid);
          if (idx >= 0) {
            const existing = filteredItems[idx];
            filteredItems[idx] = {
              ...existing,
              title: isGenericConversationTitle(existing.title)
                ? job.provisionalTitle || existing.title
                : existing.title,
              isGenerating: true,
              activeRequestId: job.requestId,
            };
          } else {
            filteredItems.unshift({
              cid: jobCid,
              id: jobCid,
              title: job.provisionalTitle || "新对话",
              pinned: false,
              updatedAt: job.startedAt || Date.now(),
              url: `https://gemini.google.com/app/${jobCid}`,
              isTemp: false,
              isGenerating: true,
              activeRequestId: job.requestId,
              mode: job.mode || "chat",
              model: job.model || "",
            });
          }
        }
      }

      // Merge logical conversations across slots (Session ID Plan A + lazy migration visibility)
      if (migrationManager && !cursor) {
        const logicalList = migrationManager.listLogicalConversationsForUser(userId);
        const byLocalId = new Map();
        const byUpstreamOnActiveSlot = new Map();
        for (const lc of logicalList) {
          byLocalId.set(lc.localConvId, lc);
          if (lc.activeSlotId === slotId && lc.upstreamConvId) {
            byUpstreamOnActiveSlot.set(lc.upstreamConvId, lc);
          }
        }

        const seenLogicalIds = new Set();
        const enrichWithLogical = (list) => {
          const out = [];
          for (const it of list) {
            const rawCid = normalizeCid(it?.cid || it?.id);
            // Prefer active-slot upstream match first so A -> B -> A migrations dedupe onto the latest generation
            const lc = byUpstreamOnActiveSlot.get(rawCid) || byLocalId.get(rawCid) || null;
            if (lc) {
              if (seenLogicalIds.has(lc.localConvId)) continue;
              seenLogicalIds.add(lc.localConvId);
              out.push({
                ...it,
                cid: lc.localConvId,
                id: lc.localConvId,
                localConvId: lc.localConvId,
                upstreamConvId: lc.upstreamConvId,
                activeSlotId: lc.activeSlotId,
                activeSlotName: lc.activeSlotName,
                migrationGen: lc.migrationGen,
                routeMeta: lc.routeMeta,
                title: isGenericConversationTitle(it.title) && lc.title ? lc.title : it.title,
              });
            } else {
              out.push(it);
            }
          }
          return out;
        };

        const enrichedItems = enrichWithLogical(filteredItems);
        const enrichedPinned = enrichWithLogical(filteredPinned);

        // Append logical conversations residing on older slots (pending lazy migration on next user message)
        const qLower = q.toLowerCase();
        for (const lc of logicalList) {
          if (seenLogicalIds.has(lc.localConvId)) continue;
          if (qLower && !String(lc.title || "").toLowerCase().includes(qLower)) continue;
          seenLogicalIds.add(lc.localConvId);
          const item = {
            cid: lc.localConvId,
            id: lc.localConvId,
            localConvId: lc.localConvId,
            upstreamConvId: lc.upstreamConvId,
            activeSlotId: lc.activeSlotId,
            activeSlotName: lc.activeSlotName,
            migrationGen: lc.migrationGen,
            routeMeta: lc.routeMeta,
            title: lc.title || "新对话",
            pinned: Boolean(lc.pinned),
            updatedAt: lc.updatedAt || Date.now(),
            isTemp: false,
            isGenerating: false,
            pendingLazyMigration: lc.activeSlotId !== slotId,
            mode: lc.mode || "chat",
            model: lc.model || "",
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

      res.json({
        ok: true,
        ...result,
        items: filteredItems,
        ...(result?.pinnedItems !== undefined ? { pinnedItems: filteredPinned } : {}),
        ...(enforceCidFilter ? { ownedCids } : {}),
        ...(typeof slotPool.countUserUnreadScheduledRuns === "function"
          ? { unreadScheduledCount: slotPool.countUserUnreadScheduledRuns(userId, slotId) }
          : {}),
        resolvedJobs,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.get("/conversations/:cid/route-meta", (req, res) => {
    try {
      const { cid, logicalConv } = resolveIsolatedSlotContext(req, {
        cid: req.params.cid,
        allowInternalSharedRead: true,
      });
      const routeMeta = migrationManager ? migrationManager.getRouteMeta(cid) : null;
      res.json({
        ok: true,
        localConvId: logicalConv?.localConvId || cid,
        routeMeta,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.get("/conversations/:cid", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const { userId, slotId, cid, runtime, isSharedRead, sharedOwnerUserId, logicalConv } = resolveIsolatedSlotContext(req, {
        cid: req.params.cid,
        allowInternalSharedRead: true,
      });
      const routeMeta = migrationManager ? migrationManager.getRouteMeta(cid) : null;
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
          res.json({
            ok: true,
            cid: logicalConv.localConvId,
            id: logicalConv.localConvId,
            localConvId: logicalConv.localConvId,
            title: logicalConv.title || "新对话",
            pinned: Boolean(logicalConv.pinned),
            mode: logicalConv.mode || "chat",
            model: logicalConv.model || "",
            turns: cleanTurns,
            isTemporary: false,
            isUpstreamGenerating: Boolean(activeMigJob),
            ...(activeMigJob ? { activeRequestId: activeMigJob.requestId } : {}),
            pendingLazyMigration,
            ...(routeMeta ? { routeMeta } : {}),
            ...(isSharedRead ? { readOnlyShared: true } : {}),
          });
          return;
        }
      }

      const upstreamCid = logicalConv?.upstreamConvId || cid;
      const cacheOwnerUserId = isSharedRead ? sharedOwnerUserId || userId : userId;
      if (!isSharedRead && typeof slotPool.markScheduledTaskReadByCid === "function") {
        slotPool.markScheduledTaskReadByCid(upstreamCid, { slotId, userId });
      }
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
        });
        if (cachedConv) {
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
          // Ephemeral Google /rd-gg/ image URLs expire after ~20-30 min; if cached media is >15 min old
          // and the slot is idle, fall through to live extraction so images load immediately on first paint!
          const staleCachedMedia =
            Boolean(cachedConv.hasMedia) &&
            !activeJob &&
            ageMs >= 15 * 60_000 &&
            !runtime.busy &&
            runtime.queueDepth === 0 &&
            !runtime.isLoginLocked?.() &&
            !runtime.getTaskLease?.();

          if (!isIncompletePendingCache && !staleCachedMedia) {
            // Cap background cache refresh to at most 1 in-flight per slot so rapid sidebar clicks NEVER pile up zombie navigations!
            if (
              !activeJob &&
              !bgConvRefreshBySlot.has(slotId) &&
              (ageMs >= 5 * 60_000 || isGenericConversationTitle(cachedConv.title)) &&
              !runtime.busy &&
              runtime.queueDepth === 0 &&
              !runtime.isLoginLocked?.() &&
              !runtime.getTaskLease?.()
            ) {
              bgConvRefreshBySlot.add(slotId);
              void convApi
                .getConversation(runtime, { userId, cid: upstreamCid, force: false, allowInternalSharedRead: Boolean(isSharedRead) })
                .then((fresh) => {
                  if (
                    fresh &&
                    !fresh.isTemporary &&
                    !fresh.isUpstreamGenerating &&
                    !fresh.taskMeta?.pendingConfirmation &&
                    Array.isArray(fresh.turns) &&
                    fresh.turns.length > 0
                  ) {
                    const mediaUrls = getConversationMediaUrls(runtime, upstreamCid);
                    localCache.saveConversationText(slotId, upstreamCid, {
                      userId: cacheOwnerUserId,
                      title: fresh.title || "",
                      turns: fresh.turns,
                      taskMeta: fresh.taskMeta || null,
                      model: fresh.model || "",
                      mode: fresh.mode || "",
                      mediaUrlMap: mediaUrls,
                    });
                  }
                })
                .catch(() => {})
                .finally(() => {
                  bgConvRefreshBySlot.delete(slotId);
                });
            }
            if (!isSharedRead && Array.isArray(cachedConv.turns)) {
              registerScheduledChipsFromTurns(slotId, userId, upstreamCid, cachedConv.turns);
            }
            if (!isSharedRead && migrationManager && !logicalConv && Array.isArray(cachedConv.turns) && cachedConv.turns.length > 0) {
              try {
                migrationManager.ensureLogicalConversation({
                  localConvId: cid,
                  ownerUserId: userId,
                  title: cachedConv.title || "新对话",
                  activeSlotId: slotId,
                  upstreamConvId: upstreamCid,
                  mode: cachedConv.mode || "chat",
                  model: cachedConv.model || "",
                });
                if (migrationManager.getCleanTimeline(cid).length === 0) {
                  for (const t of cachedConv.turns) {
                    migrationManager.appendCleanTurn(cid, {
                      role: t?.role === "user" ? "user" : "assistant",
                      markdown: String(t?.markdown || ""),
                      thinking: t?.thinking || {},
                      sourceSlotId: slotId,
                      sourceUpstreamCid: upstreamCid,
                    });
                  }
                }
              } catch {}
            }
            const resolvedMeta = migrationManager ? migrationManager.getRouteMeta(cid) : routeMeta;
            res.json({
              ok: true,
              ...cachedConv,
              cid,
              ...(resolvedMeta ? { routeMeta: resolvedMeta } : {}),
              ...(isSharedRead ? { readOnlyShared: true } : {}),
              ...(activeJob
                ? {
                    isUpstreamGenerating: true,
                    activeRequestId: activeJob.requestId,
                    ...(activeJob.model ? { model: activeJob.model } : {}),
                    ...(activeJob.mode ? { mode: activeJob.mode } : {}),
                  }
                : {}),
            });
            return;
          }
        }
      }

      const result = await convApi.getConversation(runtime, {
        userId,
        cid: upstreamCid,
        force,
        signal: tracker.signal,
        allowInternalSharedRead: Boolean(isSharedRead),
      });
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
          taskMeta: result.taskMeta || null,
          model: result.model || "",
          mode: result.mode || "",
          mediaUrlMap: mediaUrls,
        });
      }
      if (!isSharedRead && Array.isArray(result?.turns)) {
        registerScheduledChipsFromTurns(slotId, userId, upstreamCid, result.turns);
      }
      if (!isSharedRead && migrationManager && !result?.isTemporary && Array.isArray(result?.turns) && result.turns.length > 0) {
        try {
          migrationManager.ensureLogicalConversation({
            localConvId: cid,
            ownerUserId: userId,
            title: result.title || "新对话",
            activeSlotId: slotId,
            upstreamConvId: upstreamCid,
            mode: result.mode || "chat",
            model: result.model || "",
          });
          if (migrationManager.getCleanTimeline(cid).length === 0) {
            for (const t of result.turns) {
              migrationManager.appendCleanTurn(cid, {
                role: t?.role === "user" ? "user" : "assistant",
                markdown: String(t?.markdown || ""),
                thinking: t?.thinking || {},
                sourceSlotId: slotId,
                sourceUpstreamCid: upstreamCid,
              });
            }
          }
        } catch {}
      }
      let effectiveActiveJob = activeJob;
      if (!effectiveActiveJob && !isSharedRead && result?.isUpstreamGenerating && !result?.isTemporary) {
        const openPage =
          (typeof runtime.getPageForCid === "function" ? runtime.getPageForCid(upstreamCid) : null) || runtime.page;
        const surface = openPage ? await inspectRemoteBrowserSurface(openPage) : null;
        if (surface?.activitySig) {
          const watchReqId = startResumedTaskWatchJob(
            { userId, slotId, cid: upstreamCid, runtime },
            { initialSurface: surface }
          );
          if (watchReqId) {
            effectiveActiveJob = streamJobs.get(watchReqId) || { requestId: watchReqId, mode: "task", model: result.model || "" };
          }
        }
      }
      const finalRouteMeta = migrationManager ? migrationManager.getRouteMeta(cid) : routeMeta;
      res.json({
        ok: true,
        ...result,
        cid,
        ...(finalRouteMeta ? { routeMeta: finalRouteMeta } : {}),
        ...(isSharedRead ? { readOnlyShared: true } : {}),
        ...(effectiveActiveJob
          ? {
              isUpstreamGenerating: true,
              activeRequestId: effectiveActiveJob.requestId,
              ...(effectiveActiveJob.model ? { model: effectiveActiveJob.model } : {}),
              ...(effectiveActiveJob.mode ? { mode: effectiveActiveJob.mode } : {}),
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
      const { userId, slotId, cid, runtime, logicalConv } = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const upstreamCid = logicalConv?.upstreamConvId || cid;
      let result = { cid, deleted: true };
      if (!logicalConv || !logicalConv.activeSlotId || logicalConv.activeSlotId === slotId) {
        result = await convApi.deleteConversation(runtime, {
          cid: upstreamCid,
          signal: tracker.signal,
        });
      }
      invalidateSlotListSwr(slotId);
      slotPool?.localTextCache?.deleteConversation?.(slotId, upstreamCid);
      if (typeof slotPool.clearConversationOwner === "function") {
        slotPool.clearConversationOwner(upstreamCid, slotId);
      }
      migrationManager?.deleteLogicalConversation(cid, userId, { isAdmin: isAdminUser(req.user) });
      emitUserWorkspaceEvent(userId, { reason: "conversation_deleted", cid });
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

  geminiSubRouter.delete("/temp/:tempId", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const rawTempId = String(req.params.tempId ?? "").trim();
      const { slotId, cid, runtime } = resolveIsolatedSlotContext(req, {
        cid: rawTempId,
        allowDuringLogin: true,
        allowUnownedTemp: true,
      });
      const result = await convApi.disposeTempChat(runtime, {
        tempId: cid || rawTempId,
        signal: tracker.signal,
      });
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
    try {
      const rawCid = String(req.body?.cid ?? "").trim();
      const ctx = resolveIsolatedSlotContext(req, {
        cid: rawCid,
        allowInternalSharedRead: true,
      });
      const { userId, runtime, isSharedRead } = ctx;
      const upstreamCid = resolveUpstreamCid(ctx);
      const mediaIds = Array.isArray(req.body?.mediaIds) ? req.body.mediaIds : [];
      const result = await convApi.refreshMediaTokens(runtime, {
        userId,
        cid: upstreamCid,
        mediaIds,
        actorUserId: userId,
        signal: tracker.signal,
        allowInternalSharedRead: Boolean(isSharedRead),
      });
      if (slotPool?.localTextCache?.enabled && result?.items?.length > 0) {
        const freshUrls = getConversationMediaUrls(runtime, upstreamCid);
        if (freshUrls && freshUrls.size > 0) {
          slotPool.localTextCache.updateCachedMediaUrls?.(runtime.slotId || req.user?.slotId, upstreamCid, freshUrls);
        }
      }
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

  // ================= M04 CHAT STREAM, STOP, TURN ACTIONS, CANVAS & DEEP RESEARCH =================

  geminiSubRouter.post("/chat/stream", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};

    // Explicit pre-flight rejection of abolished inlineFiles base64 transport (HTTP 400 UNSUPPORTED_FILE)
    if (hasInlineFilesPayload(body.inlineFiles)) {
      sendWorkspaceError(
        req,
        res,
        createSlotError(400, "UNSUPPORTED_FILE", "已废除 inlineFiles 内联传输，请改用流式上传通道")
      );
      return;
    }

    const rawPromptText = String(body.prompt ?? "");
    const hasUploadRefs = Array.isArray(body.uploads) && body.uploads.length > 0;
    if (!rawPromptText.trim() && !hasUploadRefs) {
      sendWorkspaceError(
        req,
        res,
        createSlotError(400, "UNSUPPORTED_FILE", "消息内容不能为空")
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

    const requestId = String(body.requestId || "").trim() || generateRequestId("chat");
    const isTemporary = Boolean(body.temporary);
    if (isTemporary && ctx.cid && typeof slotPool.registerConversationOwner === "function") {
      slotPool.registerConversationOwner(ctx.cid, {
        slotId: ctx.slotId,
        userId: ctx.userId,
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
    const job = {
      requestId,
      userId: ctx.userId,
      slotId: ctx.slotId,
      cid: normalizeCid(ctx.cid),
      prompt: String(body.prompt || "").trim(),
      provisionalTitle,
      mode: String(body.mode || "chat"),
      model: String(body.model || ""),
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
      const payloadObj = data && typeof data === "object" ? { ...data } : { value: data };
      const nextCid = normalizeCid(payloadObj.cid || job.cid);
      if (nextCid) {
        job.cid = nextCid;
        if (nextCid !== lastNotifiedCid) {
          lastNotifiedCid = nextCid;
          if (typeof slotPool.registerConversationOwner === "function") {
            slotPool.registerConversationOwner(nextCid, {
              slotId: ctx.slotId,
              userId: ctx.userId,
              isTemp: isTemporary,
            });
          }
          if (!isTemporary) {
            invalidateSlotListSwr(ctx.slotId);
            if (slotPool?.localTextCache?.enabled) {
              slotPool.localTextCache.upsertPendingConversation?.(ctx.slotId, nextCid, {
                userId: ctx.userId,
                prompt: body.prompt,
                mode: body.mode || "chat",
                model: body.model || "",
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

    try {
      const stagedFiles = [];
      if (
        Array.isArray(body.uploads) &&
        body.uploads.length > 0 &&
        typeof resolvedUploadRelay?.consumeStagedFile === "function"
      ) {
        for (const u of body.uploads) {
          const uid = String(u?.uploadId || "").trim();
          if (!uid) continue;
          const staged = resolvedUploadRelay.consumeStagedFile(ctx.userId, uid);
          if (staged) stagedFiles.push(staged);
        }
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
      let latestRouteMeta = null;

      if (needsLazyMigration) {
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

        const turnAttachmentsMeta = buildTurnAttachmentsMeta(body.uploads, stagedFiles);
        const migOutcome = await migrationManager.executeLazyMigrationOrSend({
          localConvId: resolvedLocalCid,
          ownerUserId: ctx.userId,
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
                mode: body.mode,
                model: body.model,
                thinkingLevel: body.thinkingLevel,
                tools: body.tools,
                uploads: body.uploads,
                stagedFiles,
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
        latestRouteMeta = migOutcome.routeMeta || migrationManager.getRouteMeta(resolvedLocalCid);
        // If failover landed on a different healthy slot, persist user binding so the next turn doesn't ping-pong migrate!
        if (activeSlotIdAfterSend && activeSlotIdAfterSend !== ctx.slotId && dbHandle) {
          try {
            dbHandle.prepare("UPDATE users SET slot_id = ? WHERE id = ?").run(activeSlotIdAfterSend, ctx.userId);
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
              mode: body.mode,
              model: body.model,
              thinkingLevel: body.thinkingLevel,
              tools: body.tools,
              uploads: body.uploads,
              stagedFiles,
              gemId: body.gemId,
              temporary: isTemporary,
              imageAspectRatio: body.imageAspectRatio,
              imageFormat: body.imageFormat,
              signal: jobController.signal,
              heartbeatIntervalMs: sseHeartbeatIntervalMs,
            },
            createStreamEmitter(resolvedLocalCid)
          );

          activeUpstreamCid = normalizeCid(result?.cid || sendUpstreamCid || job.cid);
          if (!resolvedLocalCid) resolvedLocalCid = activeUpstreamCid;

          if (!isTemporary && migrationManager && resolvedLocalCid) {
            try {
              migrationManager.ensureLogicalConversation({
                localConvId: resolvedLocalCid,
                ownerUserId: ctx.userId,
                title: provisionalTitle || "新对话",
                activeSlotId: ctx.slotId,
                upstreamConvId: activeUpstreamCid || resolvedLocalCid,
                mode: body.mode || "chat",
                model: body.model || "",
              });
              const turnAttachmentsMeta = buildTurnAttachmentsMeta(body.uploads, stagedFiles);
              migrationManager.appendCleanTurn(resolvedLocalCid, {
                role: "user",
                markdown: String(body.prompt || ""),
                attachmentsMeta: turnAttachmentsMeta,
                sourceSlotId: ctx.slotId,
                sourceUpstreamCid: activeUpstreamCid || resolvedLocalCid,
              });
              if (result?.turn && typeof result.turn.markdown === "string") {
                migrationManager.appendCleanTurn(resolvedLocalCid, {
                  role: "assistant",
                  markdown: result.turn.markdown,
                  thinking: result.turn.thinking || {},
                  sourceSlotId: ctx.slotId,
                  sourceUpstreamCid: activeUpstreamCid || resolvedLocalCid,
                });
              }
              latestRouteMeta = migrationManager.getRouteMeta(resolvedLocalCid);
            } catch {}
          }
        };

        if (!isTemporary && migrationManager && resolvedLocalCid) {
          await migrationManager.withMigrationLock(resolvedLocalCid, executeDirectSend);
        } else {
          await executeDirectSend();
        }
      }

      if (latestRouteMeta) {
        broadcastEvent("route_meta", {
          cid: resolvedLocalCid || activeUpstreamCid,
          routeMeta: latestRouteMeta,
        });
      }

      if (deferredDonePayload && !job.terminalEmitted) {
        broadcastEvent("done", {
          ...deferredDonePayload,
          ...(latestRouteMeta ? { routeMeta: latestRouteMeta } : {}),
        });
      }

      const finalCid = normalizeCid(resolvedLocalCid || activeUpstreamCid || result?.cid || job.cid);
      const ownerRegisterCid = normalizeCid(activeUpstreamCid || finalCid);
      if (ownerRegisterCid && typeof slotPool.registerConversationOwner === "function") {
        slotPool.registerConversationOwner(ownerRegisterCid, {
          slotId: activeSlotIdAfterSend,
          userId: ctx.userId,
          isTemp: isTemporary,
        });
      }
      if (!isTemporary && ownerRegisterCid && result?.turn) {
        registerScheduledChipsFromTurns(activeSlotIdAfterSend, ctx.userId, ownerRegisterCid, [result.turn]);
      }
      invalidateSlotListSwr(activeSlotIdAfterSend);
      const hasTurnContent = Boolean(
        result?.turn &&
          (String(result.turn.markdown || "").trim() ||
            (Array.isArray(result.turn.media) && result.turn.media.length > 0) ||
            (Array.isArray(result.turn.generatedFiles) && result.turn.generatedFiles.length > 0) ||
            (Array.isArray(result.turn.canvases) && result.turn.canvases.length > 0) ||
            (Array.isArray(result.turn.interactiveCards) && result.turn.interactiveCards.length > 0))
      );
      if (!isTemporary && ownerRegisterCid && slotPool?.localTextCache?.enabled) {
        if (result?.turn && (!result?.stopped || hasTurnContent)) {
          const mediaUrlMap = extractMediaUrlMapFromTurn(result.turn, activeRuntimeAfterSend, ownerRegisterCid);
          slotPool.localTextCache.appendChatTurnText(activeSlotIdAfterSend, ownerRegisterCid, {
            userId: ctx.userId,
            prompt: body.prompt,
            modelTurn: result.turn,
            model: body.model || "",
            mode: body.mode || "chat",
            hasComputerUse: Boolean(result?.hasComputer),
            stopped: Boolean(result?.stopped),
            isContinuation: Boolean(ctx.cid) && !needsLazyMigration,
            mediaUrlMap,
          });
          scheduleSmartTitleSync(activeSlotIdAfterSend, ownerRegisterCid, provisionalTitle);
        } else if (result?.stopped) {
          slotPool.localTextCache.markConversationStopped?.(activeSlotIdAfterSend, ownerRegisterCid);
        }
      }
    } catch (err) {
      if (!isTemporary && job.cid && slotPool?.localTextCache?.enabled) {
        slotPool.localTextCache.markConversationStopped?.(ctx.slotId, job.cid);
      }
      invalidateSlotListSwr(ctx.slotId);
      if (!job.terminalEmitted) {
        if (String(err?.code || "").toUpperCase() === "MIGRATION_MESSAGE_TOO_LARGE") {
          const safeMsg =
            String(err?.message || "").trim() ||
            "本轮消息超出跨槽迁移单次协议上限，未发送到上游，请精简或分段后重试。";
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
        sendWorkspaceError(req, res, createSlotError(404, "NOT_FOUND", "流式会话已结束或不存在"));
        return;
      }
      if (job.userId && job.userId !== ctx.userId && !isAdminUser(req.user)) {
        sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "无权访问其他用户的流式任务"));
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
        sendWorkspaceError(req, res, createSlotError(404, "NOT_FOUND", "流式会话已结束或不存在"));
        return;
      }
      if (job.userId && job.userId !== ctx.userId) {
        sendWorkspaceError(req, res, createSlotError(403, "FORBIDDEN", "无权访问其他用户的流式任务"));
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
          throw createSlotError(403, "FORBIDDEN", "无权停止其他用户的生成请求");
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
          "该对话位于旧槽位，请先发送一条新消息完成无感迁移后再编辑历史轮次"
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
            userId: ctx.userId,
            isTemp: Boolean(ctx.runtime?.isTempSession?.(resolvedCid)),
          });
        }
      },
    });

    try {
      const upstreamCid = ctx.logicalConv?.upstreamConvId || ctx.cid;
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
            sourceSlotId: ctx.slotId,
            sourceUpstreamCid: upstreamCid,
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
          "该对话位于旧槽位，请先发送一条新消息完成无感迁移后再重新生成回复"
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
            userId: ctx.userId,
            isTemp: Boolean(ctx.runtime?.isTempSession?.(resolvedCid)),
          });
        }
      },
    });

    try {
      const upstreamCid = ctx.logicalConv?.upstreamConvId || ctx.cid;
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
          "该对话位于旧槽位，请先发送一条新消息完成无感迁移后再调整回复风格"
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
            userId: ctx.userId,
            isTemp: Boolean(ctx.runtime?.isTempSession?.(resolvedCid)),
          });
        }
      },
    });

    const upstreamCid = resolveUpstreamCid(ctx);
    try {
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

      if (typeof chatApi.downloadGeneratedFile !== "function") {
        throw createSlotError(501, "UPSTREAM_BUSY", "生成文件下载接口未启用");
      }

      await chatApi.downloadGeneratedFile(ctx.runtime, {
        userId: ctx.userId,
        cid: upstreamCid,
        turnIndex: Number.isInteger(turnIndex) ? turnIndex : -1,
        fileIndex: Number.isInteger(fileIndex) && fileIndex >= 0 ? fileIndex : 0,
        filename,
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
          res.setHeader("Content-Disposition", `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`);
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
      if (mode === "internal_link" && typeof slotPool.registerInternalShare === "function") {
        slotPool.registerInternalShare(ctx.cid, { slotId: ctx.slotId, userId: ctx.userId });
      }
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
            userId: ctx.userId,
            isTemp: Boolean(ctx.runtime?.isTempSession?.(resolvedCid)),
          });
        }
      },
    });

    const upstreamCid = resolveUpstreamCid(ctx);
    try {
      await chatApi.approveDeepResearch(
        ctx.runtime,
        {
          userId: ctx.userId,
          cid: upstreamCid,
          requestId,
          action,
          editedPlan: body.editedPlan,
          signal: sse.signal,
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
        },
        sse.emit
      );
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      invalidateSlotListSwr(ctx.slotId);
    } catch (err) {
      sse.emitErrorOnce(err);
    } finally {
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      invalidateSlotListSwr(ctx.slotId);
      slotPool.clearRequestOwner?.(requestId);
      sse.close();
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
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }

    const requestId = String(body.requestId || "").trim() || generateRequestId("confirm");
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
            userId: ctx.userId,
            isTemp: Boolean(ctx.runtime?.isTempSession?.(resolvedCid)),
          });
        }
      },
    });

    const upstreamCid = resolveUpstreamCid(ctx);
    try {
      await chatApi.confirmTurnAction(
        ctx.runtime,
        {
          userId: ctx.userId,
          cid: upstreamCid,
          requestId,
          turnIndex,
          decision,
          signal: sse.signal,
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
        },
        sse.emit
      );
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      invalidateSlotListSwr(ctx.slotId);
    } catch (err) {
      sse.emitErrorOnce(err);
    } finally {
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      invalidateSlotListSwr(ctx.slotId);
      slotPool.clearRequestOwner?.(requestId);
      sse.close();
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
      sendWorkspaceError(req, res, createSlotError(400, "FORBIDDEN", "缺少需要点击的交互按钮标识"));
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
    const job = {
      requestId,
      userId: ctx.userId,
      slotId: ctx.slotId,
      cid: normalizeCid(ctx.cid),
      prompt: actionLabel || cardKind || "interactive_action",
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
    if (!job.isTemporary) {
      emitUserWorkspaceEvent(ctx.userId, {
        reason: "job_started",
        cid: job.cid || `__pending__${requestId}`,
        requestId,
        active: true,
      });
    }

    const upstreamCid = resolveUpstreamCid(ctx);
    const pinLocalCid = hasMigratedAlias(ctx) ? normalizeCid(ctx.cid) : "";
    const broadcastEvent = (eventName, data = {}) => {
      const safeEvent = String(eventName || "message").replace(/[\r\n]/g, "").trim() || "message";
      if (safeEvent === "heartbeat") {
        for (const sub of Array.from(job.subscribers)) {
          sub.sendComment(": keep-alive\n\n");
        }
        return true;
      }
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
          userId: ctx.userId,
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

    try {
      await chatApi.triggerInteractiveCardAction(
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
          signal: jobController.signal,
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
        },
        broadcastEvent
      );
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      invalidateSlotListSwr(ctx.slotId);
    } catch (err) {
      if (!job.terminalEmitted) {
        if (String(err?.code || "").toUpperCase() === "MIGRATION_MESSAGE_TOO_LARGE") {
          const safeMsg =
            String(err?.message || "").trim() ||
            "本轮消息超出跨槽迁移单次协议上限，未发送到上游，请精简或分段后重试。";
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
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      invalidateSlotListSwr(ctx.slotId);
      slotPool.clearRequestOwner?.(requestId);
      ctx.runtime?.clearAbort?.(requestId);
    }
  });

  // ================= CANVAS ROUTES =================

  geminiSubRouter.post("/conversations/:cid/canvas/open", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const upstreamCid = resolveUpstreamCid(ctx);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await chatApi.openCanvas(ctx.runtime, {
        userId: ctx.userId,
        cid: upstreamCid,
        canvasId: body.canvasId,
        turnIndex: body.turnIndex,
        blockIndex: body.blockIndex,
        title: body.title,
        kind: body.kind,
        language: body.language,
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

  geminiSubRouter.post("/conversations/:cid/canvas/sync", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    let ctx;
    try {
      ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
    } catch (err) {
      sendWorkspaceError(req, res, err);
      return;
    }

    const requestId = String(body.requestId || "").trim() || generateRequestId("canvas");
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
            userId: ctx.userId,
            isTemp: Boolean(ctx.runtime?.isTempSession?.(resolvedCid)),
          });
        }
      },
    });

    const upstreamCid = resolveUpstreamCid(ctx);
    try {
      await chatApi.syncCanvasEdit(
        ctx.runtime,
        {
          userId: ctx.userId,
          cid: upstreamCid,
          requestId,
          canvasId: body.canvasId,
          title: body.title,
          kind: body.kind,
          language: body.language,
          content: body.content,
          previousContent: body.previousContent,
          instruction: body.instruction,
          turnIndex: body.turnIndex,
          signal: sse.signal,
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
        },
        sse.emit
      );
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
    } catch (err) {
      sse.emitErrorOnce(err);
    } finally {
      slotPool?.localTextCache?.invalidateConversationText?.(ctx.slotId, upstreamCid);
      slotPool.clearRequestOwner?.(requestId);
      sse.close();
    }
  });

  geminiSubRouter.post("/conversations/:cid/canvas/export", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const upstreamCid = resolveUpstreamCid(ctx);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await chatApi.exportCanvas(ctx.runtime, {
        userId: ctx.userId,
        cid: upstreamCid,
        canvasId: body.canvasId,
        title: body.title,
        language: body.language,
        kind: body.kind,
        format: body.format,
        content: body.content,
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

  // ================= M05 EIGHT SECONDARY WORKSPACE FEATURES =================

  // 1. Library ("我的内容")
  geminiSubRouter.get("/nav/library", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const filter = String(req.query?.filter ?? "all").trim() || "all";
      const force = req.query?.force === "1" || req.query?.force === "true";
      const result = await featureApi.getLibrary(ctx.runtime, {
        userId: ctx.userId,
        filter,
        force,
        signal: tracker.signal,
        store: slotPool.configStore,
      });
      const enforceCidFilter =
        typeof slotPool.listUserConversationIds === "function" && slotPool.strictCidIsolation !== false;
      const ownedSet = enforceCidFilter
        ? new Set(slotPool.listUserConversationIds(ctx.userId, ctx.slotId).map((c) => normalizeCid(c)).filter(Boolean))
        : null;
      const isSharedSlot =
        typeof slotPool.isSharedSlot === "function" && Boolean(slotPool.isSharedSlot(ctx.slotId));
      const filterItemByOwner = (item) => {
        if (!ownedSet) return true;
        if (ownedSet.size === 0) return false;
        const itemCid = normalizeCid(item?.cid || item?.conversationId || item?.sourceCid || "");
        if (!itemCid) return !isSharedSlot;
        return ownedSet.has(itemCid);
      };
      const filteredItems = Array.isArray(result?.items) ? result.items.filter(filterItemByOwner) : undefined;
      let filteredCounts = result?.counts;
      if (Array.isArray(filteredItems) && result?.counts && typeof result.counts === "object" && ownedSet) {
        const nextCounts = { all: filteredItems.length, image: 0, video: 0, audio: 0, document: 0, canvas: 0 };
        for (const it of filteredItems) {
          if (nextCounts[it?.kind] !== undefined) nextCounts[it.kind] += 1;
        }
        filteredCounts = nextCounts;
      }
      const filteredResult =
        result && typeof result === "object"
          ? {
              ...result,
              ...(filteredItems !== undefined ? { items: filteredItems, total: filteredItems.length } : {}),
              ...(filteredCounts !== undefined ? { counts: filteredCounts } : {}),
              ...(Array.isArray(result.canvases) ? { canvases: result.canvases.filter(filterItemByOwner) } : {}),
              ...(Array.isArray(result.media) ? { media: result.media.filter(filterItemByOwner) } : {}),
            }
          : result;
      res.json({
        ok: true,
        ...filteredResult,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  // 2. Images Studio ("图像创作")
  geminiSubRouter.get("/nav/images", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const force = req.query?.force === "1" || req.query?.force === "true";
      const result = await featureApi.getImagesStudio(ctx.runtime, {
        userId: ctx.userId,
        force,
        signal: tracker.signal,
        store: slotPool.configStore,
      });
      const enforceCidFilter =
        typeof slotPool.listUserConversationIds === "function" && slotPool.strictCidIsolation !== false;
      const ownedSet = enforceCidFilter
        ? new Set(slotPool.listUserConversationIds(ctx.userId, ctx.slotId).map((c) => normalizeCid(c)).filter(Boolean))
        : null;
      const isSharedSlot =
        typeof slotPool.isSharedSlot === "function" && Boolean(slotPool.isSharedSlot(ctx.slotId));
      const filterItemByOwner = (item) => {
        if (!ownedSet) return true;
        if (ownedSet.size === 0) return false;
        const itemCid = normalizeCid(item?.cid || item?.conversationId || item?.sourceCid || "");
        if (!itemCid) return !isSharedSlot;
        return ownedSet.has(itemCid);
      };
      const filteredStudioItems = Array.isArray(result?.items) ? result.items.filter(filterItemByOwner) : undefined;
      const filteredResult =
        result && typeof result === "object"
          ? {
              ...result,
              ...(filteredStudioItems !== undefined
                ? { items: filteredStudioItems, total: filteredStudioItems.length }
                : {}),
            }
          : result;
      res.json({
        ok: true,
        ...filteredResult,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/images/generate", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (hasInlineFilesPayload(body.inlineFiles)) {
      sendWorkspaceError(
        req,
        res,
        createSlotError(400, "UNSUPPORTED_FILE", "已废除 inlineFiles 内联传输，请改用流式上传通道")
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
      model: String(body.model || "").trim(),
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
      const payloadObj = data && typeof data === "object" ? { ...data } : { value: data };
      const nextCid = normalizeCid(payloadObj.cid || job.cid);
      if (nextCid) {
        job.cid = nextCid;
        if (nextCid !== lastNotifiedCid) {
          lastNotifiedCid = nextCid;
          if (typeof slotPool.registerConversationOwner === "function") {
            slotPool.registerConversationOwner(nextCid, {
              slotId: ctx.slotId,
              userId: ctx.userId,
              isTemp: false,
            });
          }
          invalidateSlotListSwr(ctx.slotId);
          if (slotPool?.localTextCache?.enabled) {
            slotPool.localTextCache.upsertPendingConversation?.(ctx.slotId, nextCid, {
              userId: ctx.userId,
              prompt: body.prompt,
              mode: "chat",
              model: body.model || "",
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

    try {
      const stagedFiles = [];
      const rawRefUploads = [
        ...(Array.isArray(body.uploads) ? body.uploads : []),
        ...(Array.isArray(body.referenceImages) ? body.referenceImages : []),
      ];
      if (rawRefUploads.length > 0 && typeof resolvedUploadRelay?.consumeStagedFile === "function") {
        const seenUploadIds = new Set();
        for (const u of rawRefUploads) {
          const uploadId = String(u?.uploadId || "").trim();
          if (!uploadId || seenUploadIds.has(uploadId)) continue;
          seenUploadIds.add(uploadId);
          const staged = resolvedUploadRelay.consumeStagedFile(ctx.userId, uploadId);
          if (staged) stagedFiles.push(staged);
        }
      }

      const result = await featureApi.generateStudioImage(
        ctx.runtime,
        {
          ...body,
          stagedFiles,
          userId: ctx.userId,
          cid: ctx.cid,
          requestId,
          signal: jobController.signal,
        },
        broadcastEvent,
        {
          heartbeatIntervalMs: sseHeartbeatIntervalMs,
          store: slotPool.configStore,
        }
      );

      const finalCid = normalizeCid(result?.cid || job.cid);
      if (finalCid && typeof slotPool.registerConversationOwner === "function") {
        slotPool.registerConversationOwner(finalCid, {
          slotId: ctx.slotId,
          userId: ctx.userId,
          isTemp: false,
        });
      }
      invalidateSlotListSwr(ctx.slotId);
      const hasTurnContent = Boolean(
        result?.turn &&
          (String(result.turn.markdown || "").trim() ||
            (Array.isArray(result.turn.media) && result.turn.media.length > 0) ||
            (Array.isArray(result.turn.generatedFiles) && result.turn.generatedFiles.length > 0) ||
            (Array.isArray(result.turn.canvases) && result.turn.canvases.length > 0))
      );
      if (finalCid && slotPool?.localTextCache?.enabled) {
        if (result?.turn && (!result?.stopped || hasTurnContent)) {
          const mediaUrlMap = extractMediaUrlMapFromTurn(result.turn, ctx.runtime, finalCid);
          slotPool.localTextCache.appendChatTurnText(ctx.slotId, finalCid, {
            userId: ctx.userId,
            prompt: body.prompt,
            modelTurn: result.turn,
            model: body.model || "",
            mode: "chat",
            stopped: Boolean(result?.stopped),
            isContinuation: Boolean(ctx.cid),
            mediaUrlMap,
          });
          scheduleSmartTitleSync(ctx.slotId, finalCid, provisionalTitle);
        } else if (result?.stopped) {
          slotPool.localTextCache.markConversationStopped?.(ctx.slotId, finalCid);
        }
      }
    } catch (err) {
      if (job.cid && slotPool?.localTextCache?.enabled) {
        slotPool.localTextCache.markConversationStopped?.(ctx.slotId, job.cid);
      }
      invalidateSlotListSwr(ctx.slotId);
      if (!job.terminalEmitted) {
        if (String(err?.code || "").toUpperCase() === "MIGRATION_MESSAGE_TOO_LARGE") {
          const safeMsg =
            String(err?.message || "").trim() ||
            "本轮消息超出跨槽迁移单次协议上限，未发送到上游，请精简或分段后重试。";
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

  // 3. Scheduled Tasks CRUD ("定时任务") — strictly isolated per user on shared Google slots!
  geminiSubRouter.get("/scheduled/unread-count", (req, res) => {
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const unreadCount =
        typeof slotPool.countUserUnreadScheduledRuns === "function"
          ? slotPool.countUserUnreadScheduledRuns(ctx.userId, ctx.slotId)
          : 0;
      res.json({ ok: true, slotId: ctx.slotId, userId: ctx.userId, unreadCount });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.get("/scheduled", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const status = normalizeScheduledStatusFilter(String(req.query?.status ?? "all").trim() || "all");
      const forceReload = req.query?.refresh === "1" || req.query?.force === "1";
      const enforceIsolation =
        slotPool.strictCidIsolation !== false && typeof slotPool.reconcileUpstreamScheduledTasks === "function";

      const expectRows =
        enforceIsolation &&
        typeof slotPool.listUserScheduledTaskRecords === "function" &&
        slotPool.listUserScheduledTaskRecords(ctx.userId, ctx.slotId).length > 0;
      const result = await featureApi.listScheduledTasks(ctx.runtime, {
        userId: ctx.userId,
        status: enforceIsolation ? "all" : status,
        forceReload,
        ...(expectRows ? { expectRows: true } : {}),
        signal: tracker.signal,
      });

      if (!enforceIsolation) {
        res.json({ ok: true, ...result });
        return;
      }

      const rawItems = Array.isArray(result?.items) ? result.items : [];
      const { visibleTasks, unreadCount, newlyDelivered } = slotPool.reconcileUpstreamScheduledTasks(
        ctx.slotId,
        rawItems,
        { currentUserId: ctx.userId }
      );
      if (newlyDelivered > 0) {
        invalidateSlotListSwr(ctx.slotId);
      }

      const counts = {
        all: visibleTasks.length,
        active: visibleTasks.filter((t) => t.enabled !== false && t.status !== "paused").length,
        paused: visibleTasks.filter((t) => t.enabled === false || t.status === "paused").length,
      };
      const items =
        status === "all"
          ? visibleTasks
          : visibleTasks.filter((t) =>
              status === "paused"
                ? t.enabled === false || t.status === "paused"
                : t.enabled !== false && t.status !== "paused"
            );

      res.json({
        ok: true,
        slotId: ctx.slotId,
        userId: ctx.userId,
        status,
        counts,
        unreadCount,
        items,
        total: items.length,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.get("/scheduled/:id", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const owner = assertOwnedScheduledTask(ctx, req.params.id);
      const result = await featureApi.getScheduledTaskDetail(ctx.runtime, {
        userId: ctx.userId,
        id: owner.taskId,
        titleHint: owner.title || "",
        signal: tracker.signal,
      });
      const detail = result?.task || null;
      if (detail?.id && typeof slotPool.registerScheduledTaskOwner === "function") {
        const saved = slotPool.registerScheduledTaskOwner(detail.id, {
          slotId: ctx.slotId,
          userId: ctx.userId,
          title: detail.title || owner.title,
          prompt: detail.prompt && detail.prompt !== detail.title ? detail.prompt : owner.prompt || detail.prompt,
          scheduleText: owner.scheduleText || detail.schedule,
          repeatMode: owner.repeatMode || detail.repeatMode,
          runTime: owner.runTime || detail.runTime,
          runDays: owner.runDays?.length ? owner.runDays : detail.runDays,
          runDate: owner.runDate || detail.runDate,
          status: detail.enabled === false || detail.status === "paused" ? "paused" : "active",
          threadCid: detail.cid || owner.threadCid,
          lastRunSubtitle: detail.subtitle || owner.lastRunSubtitle,
        });
        if (saved) {
          detail.schedule = saved.scheduleText || detail.schedule;
          detail.cadence = saved.scheduleText || detail.cadence;
          if (saved.repeatMode) detail.repeatMode = saved.repeatMode;
          if (saved.runTime) detail.runTime = saved.runTime;
          if (saved.runDays?.length) detail.runDays = saved.runDays;
          if (saved.runDate) detail.runDate = saved.runDate;
          if (saved.autoDispatchAt) {
            detail.autoDispatchAt = saved.autoDispatchAt;
            detail.exactMinute = true;
            detail.nextRunAt = new Date(saved.autoDispatchAt).toISOString();
          }
          detail.cid = saved.lastRunCid || detail.cid || saved.threadCid || "";
          detail.lastRunCid = detail.cid;
          detail.hasUnreadRun = Boolean(saved.hasUnreadRun);
          detail.runHistory = saved.runHistory || [];
          detail.ownerUserId = saved.userId;
        }
      }
      res.json({ ok: true, slotId: ctx.slotId, userId: ctx.userId, task: detail });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/scheduled", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await featureApi.createScheduledTask(ctx.runtime, {
        ...body,
        userId: ctx.userId,
        signal: tracker.signal,
      });
      const task = result?.task || null;
      if (task?.id && typeof slotPool.registerScheduledTaskOwner === "function") {
        const isPaused = task.enabled === false || task.status === "paused";
        const saved = slotPool.registerScheduledTaskOwner(task.id, {
          slotId: ctx.slotId,
          userId: ctx.userId,
          title: task.title || body.title || "",
          prompt: task.prompt || body.prompt || "",
          scheduleText: task.schedule || task.cadence || body.schedule || "",
          repeatMode: task.repeatMode || body.repeatMode || "",
          runTime: task.runTime || body.runTime || "",
          runDays: task.runDays || body.runDays || [],
          runDate: task.runDate || body.runDate || "",
          timezone: task.timezone || body.timezone || "Asia/Shanghai",
          status: isPaused ? "paused" : "active",
          threadCid: task.cid || "",
          lastRunCid: task.cid || "",
          lastRunSubtitle: task.subtitle || "",
          hasUnreadRun: false,
          autoDispatchAt: isPaused ? null : task.autoDispatchAt ?? null,
        });
        if (saved) {
          task.ownerUserId = saved.userId;
          task.hasUnreadRun = false;
          task.runHistory = saved.runHistory || [];
          if (saved.autoDispatchAt) {
            task.autoDispatchAt = saved.autoDispatchAt;
            task.exactMinute = true;
            task.nextRunAt = new Date(saved.autoDispatchAt).toISOString();
          }
        }
      }
      res.json({ ok: true, ...result, ...(task ? { task } : {}) });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.patch("/scheduled/:id", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const owner = assertOwnedScheduledTask(ctx, req.params.id);
      const patch = req.body && typeof req.body === "object" ? req.body : {};
      const result = await featureApi.updateScheduledTask(ctx.runtime, {
        userId: ctx.userId,
        id: owner.taskId,
        titleHint: owner.title || "",
        patch,
        signal: tracker.signal,
      });
      const task = result?.task || null;
      if (task && typeof slotPool.registerScheduledTaskOwner === "function") {
        const nextStatus =
          task.enabled === false || task.status === "paused"
            ? "paused"
            : task.enabled === true || task.status === "active"
              ? "active"
              : owner.status || "active";
        const scheduleChanged =
          patch.schedule !== undefined ||
          patch.cadence !== undefined ||
          patch.repeatMode !== undefined ||
          patch.runTime !== undefined ||
          patch.runDays !== undefined ||
          patch.runDate !== undefined;
        let nextAutoDispatchAt = undefined;
        if (nextStatus === "paused") {
          nextAutoDispatchAt = null;
        } else if (task.autoDispatchAt !== undefined) {
          nextAutoDispatchAt = task.autoDispatchAt;
        } else if (scheduleChanged) {
          nextAutoDispatchAt = null;
        } else if (owner.status === "paused" && nextStatus === "active" && owner.runTime) {
          const minutePart = Number(String(owner.runTime).split(":")[1] || 0);
          if ((Number.isFinite(minutePart) && minutePart > 0) || owner.repeatMode === "once") {
            nextAutoDispatchAt = computeNextAutoDispatchAt(owner, Date.now());
          }
        }
        const saved = slotPool.registerScheduledTaskOwner(owner.taskId, {
          slotId: ctx.slotId,
          userId: ctx.userId,
          title: patch.title !== undefined ? task.title || patch.title : undefined,
          prompt: patch.prompt !== undefined ? task.prompt || patch.prompt : undefined,
          scheduleText: scheduleChanged ? task.schedule || patch.schedule || "" : undefined,
          repeatMode: scheduleChanged ? task.repeatMode || patch.repeatMode || "" : undefined,
          runTime: scheduleChanged ? task.runTime || patch.runTime || "" : undefined,
          runDays: scheduleChanged ? task.runDays || patch.runDays || [] : undefined,
          runDate: scheduleChanged ? task.runDate || patch.runDate || "" : undefined,
          timezone: patch.timezone !== undefined ? task.timezone || patch.timezone : undefined,
          status: nextStatus,
          ...(nextAutoDispatchAt !== undefined ? { autoDispatchAt: nextAutoDispatchAt } : {}),
        });
        if (saved) {
          task.ownerUserId = saved.userId;
          task.prompt = saved.prompt || task.prompt;
          task.schedule = saved.scheduleText || task.schedule;
          task.cadence = saved.scheduleText || task.cadence;
          if (saved.repeatMode) task.repeatMode = saved.repeatMode;
          if (saved.runTime) task.runTime = saved.runTime;
          if (saved.runDays?.length) task.runDays = saved.runDays;
          if (saved.runDate) task.runDate = saved.runDate;
          task.cid = saved.lastRunCid || task.cid || saved.threadCid || "";
          task.lastRunCid = task.cid;
          task.hasUnreadRun = Boolean(saved.hasUnreadRun);
          task.runHistory = saved.runHistory || [];
          task.autoDispatchAt = saved.autoDispatchAt ?? null;
          task.exactMinute = Boolean(saved.autoDispatchAt);
          if (saved.autoDispatchAt) {
            task.nextRunAt = new Date(saved.autoDispatchAt).toISOString();
          }
        }
      }
      res.json({ ok: true, ...result, ...(task ? { task } : {}) });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/scheduled/:id/run", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const owner = assertOwnedScheduledTask(ctx, req.params.id);
      const runRes = await featureApi.runScheduledTaskNow(ctx.runtime, {
        userId: ctx.userId,
        id: owner.taskId,
        titleHint: owner.title || "",
        signal: tracker.signal,
      });
      const runCid = normalizeCid(runRes?.cid || "");
      const runId = String(runRes?.id || owner.taskId).trim();
      const triggeredMs = Date.now();
      const triggeredAt = runRes?.triggeredAt || new Date(triggeredMs).toISOString();

      let watchReqId = "";
      if (runCid) {
        if (typeof slotPool.registerConversationOwner === "function") {
          slotPool.registerConversationOwner(runCid, {
            slotId: ctx.slotId,
            userId: ctx.userId,
            isTemp: false,
          });
        }
        if (slotPool.localTextCache?.enabled) {
          try {
            slotPool.localTextCache.invalidateConversationText?.(ctx.slotId, runCid);
            const curList = slotPool.localTextCache.getConversationList(ctx.slotId) || { items: [], pinnedItems: [] };
            const rest = (curList.items || []).filter((it) => normalizeCid(it?.cid || it?.id) !== runCid);
            rest.unshift({
              cid: runCid,
              id: runCid,
              title: owner.title || "定时任务结果",
              pinned: false,
              isGenerating: true,
              updatedAt: triggeredMs,
              url: `https://gemini.google.com/app/${runCid}`,
              isTemp: false,
            });
            slotPool.localTextCache.saveConversationList(ctx.slotId, {
              items: rest,
              pinnedItems: curList.pinnedItems || [],
            });
          } catch {}
        }
        invalidateSlotListSwr(ctx.slotId);
        watchReqId = startResumedTaskWatchJob({
          userId: ctx.userId,
          slotId: ctx.slotId,
          cid: runCid,
          runtime: ctx.runtime,
        });
      }

      if (typeof slotPool.registerScheduledTaskOwner === "function") {
        slotPool.registerScheduledTaskOwner(runId, {
          slotId: ctx.slotId,
          userId: ctx.userId,
          threadCid: owner.threadCid || runCid,
          lastRunCid: runCid || owner.lastRunCid,
          lastRunAt: triggeredMs,
          hasUnreadRun: false,
          ...(runCid ? { runEntry: { cid: runCid, triggeredAt, source: "manual_run" } } : {}),
        });
      }

      res.json({
        ok: true,
        slotId: ctx.slotId,
        userId: ctx.userId,
        id: runId,
        cid: runCid,
        href: runRes?.href || (runCid ? `/app/${runCid}` : ""),
        requestId: watchReqId,
        triggeredAt,
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  geminiSubRouter.post("/scheduled/:id/read", (req, res) => {
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const owner = assertOwnedScheduledTask(ctx, req.params.id);
      slotPool.markScheduledTaskRunRead?.(owner.taskId, { slotId: ctx.slotId, userId: ctx.userId });
      const unreadCount =
        typeof slotPool.countUserUnreadScheduledRuns === "function"
          ? slotPool.countUserUnreadScheduledRuns(ctx.userId, ctx.slotId)
          : 0;
      res.json({ ok: true, id: owner.taskId, unreadCount });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.delete("/scheduled/:id", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const owner = assertOwnedScheduledTask(ctx, req.params.id);
      const result = await featureApi.deleteScheduledTask(ctx.runtime, {
        userId: ctx.userId,
        id: owner.taskId,
        titleHint: owner.title || "",
        signal: tracker.signal,
      });
      slotPool.deleteScheduledTaskOwner?.(owner.taskId, ctx.slotId);
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  // 4. Daily Brief ("每日简报")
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

  // 5. Gems CRUD ("Gems 助手")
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

  // 6. Saved Info CRUD ("已保存的信息")
  geminiSubRouter.get("/saved-info", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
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

  // 7. Extensions ("扩展应用")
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

  // 8. Notebooks & Source Attachment ("笔记本")
  geminiSubRouter.get("/notebooks", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const result = await featureApi.listNotebooks(ctx.runtime, {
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

  geminiSubRouter.post("/notebooks", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const ctx = resolveIsolatedSlotContext(req);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await featureApi.createNotebook(ctx.runtime, {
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

  geminiSubRouter.post("/notebooks/:id/attach", async (req, res) => {
    const tracker = createRequestAbortTracker(req, res);
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const ctx = resolveIsolatedSlotContext(req, { cid: body.cid });
      const result = await featureApi.attachNotebookSource(ctx.runtime, {
        userId: ctx.userId,
        id: req.params.id,
        notebookId: req.params.id,
        cid: ctx.cid || String(body.cid ?? "").trim(),
        sourceIds: body.sourceIds,
        signal: tracker.signal,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    } finally {
      tracker.cleanup();
    }
  });

  // ================= M05 TASK REMOTE BROWSER CONTROL & LIVE RESUME SYNC =================

  async function syncLiveConversationSnapshot(runtime, page, { slotId, userId, cid }) {
    const cleanCid = normalizeCid(cid);
    if (!runtime || !page || !cleanCid || !userId) return null;
    const extractFn = convApi.extractLiveConversationFromOpenPage || extractLiveConversationFromOpenPage;
    if (typeof extractFn !== "function") return null;
    const snap = await extractFn(runtime, page, { userId, cid: cleanCid });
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
          mode: snap.mode || "task",
          mediaUrlMap: mediaUrls,
        });
      } catch {}
    }
    return snap;
  }

  function startResumedTaskWatchJob(
    ctx,
    { initialSurface = null, maxIdleMs = 20_000, maxTotalMs = 60 * 60_000 } = {}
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
    const job = {
      requestId,
      userId: ctx.userId,
      slotId: ctx.slotId,
      cid: cleanCid,
      mode: "task",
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
    ctx.runtime?.setCidWatchActive?.(cleanCid, true);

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

          const surface = await inspectRemoteBrowserSurface(page);
          if (!surface.activitySig) {
            break;
          }
          if (surface.pageCid && normalizeCid(surface.pageCid) !== cleanCid) {
            break;
          }

          const changed = surface.activitySig !== lastSig;
          if (surface.isUpstreamGenerating || changed) {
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
          if (sawActivity && !surface.isUpstreamGenerating && idleAfterActivityChecks >= 2) {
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
        if (!job.terminalEmitted) {
          const lastModelTurn = Array.isArray(lastSnap?.turns)
            ? [...lastSnap.turns].reverse().find((t) => t?.role === "model") || null
            : null;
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
        ctx.runtime?.setCidWatchActive?.(cleanCid, false);
      }
    })();

    return requestId;
  }

  geminiSubRouter.post("/conversations/:cid/watch", async (req, res) => {
    try {
      const ctx = resolveIsolatedSlotContext(req, { cid: req.params.cid });
      const upstreamCid = resolveUpstreamCid(ctx);
      const page =
        (typeof ctx.runtime.findOpenPageForCid === "function" ? ctx.runtime.findOpenPageForCid(upstreamCid) : null) ||
        (typeof ctx.runtime.getPageForCid === "function" ? ctx.runtime.getPageForCid(upstreamCid) : null) ||
        ctx.runtime.page;
      const surface = page ? await inspectRemoteBrowserSurface(page) : null;
      if (!surface?.activitySig) {
        res.json({ ok: true, cid: ctx.cid, watchRequestId: "", isUpstreamGenerating: false });
        return;
      }
      const watchRequestId = startResumedTaskWatchJob(
        { ...ctx, cid: upstreamCid },
        { initialSurface: surface }
      );
      res.json({
        ok: true,
        cid: ctx.cid,
        watchRequestId,
        isUpstreamGenerating: Boolean(surface.isUpstreamGenerating),
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.get("/task/stream", async (req, res) => {
    try {
      const rawCid = String(req.query?.cid ?? "").trim();
      const ctx = resolveIsolatedSlotContext(req, { cid: rawCid });
      const upstreamCid = resolveUpstreamCid(ctx);
      await taskApi.attachTaskStream(ctx.runtime, req, res, {
        userId: ctx.userId,
        cid: upstreamCid,
        heartbeatIntervalMs: sseHeartbeatIntervalMs,
        onConversationActivity: async ({ runtime, page, userId, cid }) =>
          syncLiveConversationSnapshot(runtime, page, {
            slotId: ctx.slotId,
            userId,
            cid,
          }),
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.post("/task/takeover", async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const ctx = resolveIsolatedSlotContext(req, { cid: body.cid });
      const upstreamCid = resolveUpstreamCid(ctx);
      const result = await taskApi.takeoverTask(ctx.runtime, {
        userId: ctx.userId,
        cid: upstreamCid,
        ttlMs: body.ttlMs,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.post("/task/release", async (req, res) => {
    try {
      const parsedBody = await readPlainTextJsonBody(req);
      const body = parsedBody && typeof parsedBody === "object" ? parsedBody : {};
      if (!req._body && Object.keys(body).length > 0) {
        req.body = body;
      }
      const reason = String(body.reason || "user").trim().slice(0, 80) || "user";
      const ctx = resolveIsolatedSlotContext(req, { cid: body.cid, allowDuringLogin: true });
      const upstreamCid = resolveUpstreamCid(ctx);
      const result = await taskApi.releaseTask(ctx.runtime, {
        userId: ctx.userId,
        cid: upstreamCid,
        force: isAdminUser(req.user) && Boolean(body.force),
        reason,
      });

      let watchRequestId = "";
      let isUpstreamGenerating = false;
      const targetCid = normalizeCid(result?.cid || upstreamCid);
      if (targetCid && reason !== "conversation_changed" && reason !== "slot_suspended") {
        const page =
          (typeof ctx.runtime.findOpenPageForCid === "function" ? ctx.runtime.findOpenPageForCid(targetCid) : null) ||
          (typeof ctx.runtime.getPageForCid === "function" ? ctx.runtime.getPageForCid(targetCid) : null) ||
          ctx.runtime.page;
        const surface = page ? await inspectRemoteBrowserSurface(page) : null;
        if (surface?.activitySig && (result?.relinquishedNative || surface.isUpstreamGenerating)) {
          isUpstreamGenerating = Boolean(surface.isUpstreamGenerating || result?.relinquishedNative);
          watchRequestId = startResumedTaskWatchJob(
            { ...ctx, cid: targetCid },
            { initialSurface: surface }
          );
        }
      }

      res.json({
        ok: true,
        ...result,
        ...(watchRequestId ? { watchRequestId, isUpstreamGenerating } : {}),
      });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  geminiSubRouter.post("/task/input", async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const ctx = resolveIsolatedSlotContext(req, { cid: body.cid });
      const upstreamCid = resolveUpstreamCid(ctx);
      const result = await taskApi.forwardTaskInput(ctx.runtime, {
        ...body,
        userId: ctx.userId,
        cid: upstreamCid,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      sendWorkspaceError(req, res, err);
    }
  });

  // Catch-all for unknown /api/gemini/* paths
  geminiSubRouter.use((req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "未找到请求的工作区接口",
    });
  });

  // ================= DEPRECATED LEGACY RELAY ROUTES (EXPLICIT 404 NOT_FOUND) =================

  const legacyRelayRouter = express.Router();
  legacyRelayRouter.use(setWorkspaceSecurityHeaders);
  legacyRelayRouter.post("/upload/init", (req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "旧版中转上传初始化接口已废弃，请改用 /api/gemini/upload/stream",
    });
  });
  legacyRelayRouter.post("/download/sign", (req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "旧版中转下载签发接口已废弃，请改用 /api/gemini/media/:token",
    });
  });
  legacyRelayRouter.use((req, res) => {
    res.status(404).json({
      ok: false,
      code: "NOT_FOUND",
      error: "旧版中转接口已废弃",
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
