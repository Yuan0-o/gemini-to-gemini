import crypto from "node:crypto";
import https from "node:https";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getConfig } from "./db.mjs";
import { normalizeProxyUrl, createProxyAgent } from "./proxy-net.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  GOOGLE_RESUMABLE_UPLOAD_URL,
  MAX_ATTACHMENTS_PER_MESSAGE,
  RELAY_ERROR_CODES,
  createRelayError,
  initGoogleResumableUpload,
  isAllowedGoogleUrl,
  sanitizeMediaFilename,
  sanitizeMimeType,
} from "./relay-provider.mjs";

export { MAX_ATTACHMENTS_PER_MESSAGE };

/**
 * Unified zero-disk, zero-buffering streaming upload relay (M01):
 * - POST /api/gemini/upload/stream: backpressure-pipes Express raw request body through node:https
 *   directly (or via user-configured proxy) to Google's resumable upload session URL.
 * - DELETE /api/gemini/upload/:uploadId: immediately aborts the active upstream PUT/init request
 *   and removes the AbortController handle from the registry.
 * - Never writes temporary files to disk and never buffers whole file payloads in RAM.
 */

export const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const MAX_UPLOAD_RESPONSE_BYTES = 64 * 1024; // 64 KiB cap for tiny Google uploadPath response
export const MAX_STAGED_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB per-file in-memory staging cap (zero disk writes)
export const MAX_STAGED_TOTAL_BYTES = 160 * 1024 * 1024; // 160 MiB total in-memory staging cap across all users
export const MAX_STAGED_FILES_PER_USER = MAX_ATTACHMENTS_PER_MESSAGE * 3; // 30 across distinct draft batches
export const STAGED_FILE_TTL_MS = 20 * 60 * 1000; // 20 min ephemeral RAM TTL

const VALID_UPLOAD_BATCH_RE = /^[a-zA-Z0-9._-]{1,80}$/;

function normalizeUploadBatchId(raw) {
  const s = String(raw ?? "").trim();
  return VALID_UPLOAD_BATCH_RE.test(s) ? s : "__default__";
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const VALID_UPLOAD_ID_RE = /^[a-zA-Z0-9._-]{4,128}$/;
const MIME_HEADER_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}(?:\s*;[^\r\n]*)?$/i;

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

const defaultConfigStore = Object.freeze({
  getConfig,
});

function createAbortError(reason) {
  if (reason instanceof Error && (reason.name === "AbortError" || reason.code === "ABORT_ERR")) {
    return reason;
  }
  const err = new Error(typeof reason === "string" && reason ? reason : "Upload cancelled");
  err.name = "AbortError";
  err.code = "ABORT_ERR";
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

function readHeader(req, name) {
  const lower = name.toLowerCase();
  const raw = req?.headers?.[lower];
  if (Array.isArray(raw)) return String(raw[0] ?? "");
  return raw === undefined || raw === null ? "" : String(raw);
}

function setSecurityHeaders(res) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  setSecurityHeaders(res);
  if (typeof res.json === "function") {
    res.status(status).json(body);
    return;
  }
  const json = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(Buffer.byteLength(json, "utf8")));
  res.end(json);
}

function classifyUploadError(err) {
  if (err && typeof err.code === "string" && RELAY_ERROR_CODES.includes(err.code)) {
    return {
      status: Number.isInteger(err.status) ? err.status : ERROR_DEFAULT_STATUS[err.code] || 502,
      code: err.code,
      message: err.message || "Streaming upload failed",
    };
  }
  if (err?.code === "ETIMEDOUT" || /timed?\s*out/i.test(String(err?.message || ""))) {
    return {
      status: 504,
      code: "UPSTREAM_TIMEOUT",
      message: "This response timed out. Tap to retry in place.",
    };
  }
  return {
    status: 502,
    code: "PROXY_10808_ERROR",
    message: "The local 10808 relay channel is not connecting. Ask an administrator to check the proxy service.",
  };
}

export function parseUploadRequestMeta(req, { maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES } = {}) {
  const rawUploadId = readHeader(req, "x-upload-id").trim();
  let uploadId;
  if (rawUploadId) {
    if (!VALID_UPLOAD_ID_RE.test(rawUploadId)) {
      throw createRelayError(400, "UNSUPPORTED_FILE", "Invalid upload task identifier");
    }
    uploadId = rawUploadId;
  } else {
    uploadId = `upl_${crypto.randomUUID()}`;
  }

  const rawFileNameHeader = readHeader(req, "x-file-name").trim();
  let decodedName = "upload.bin";
  if (rawFileNameHeader) {
    try {
      decodedName = decodeURIComponent(rawFileNameHeader);
    } catch {
      throw createRelayError(400, "UNSUPPORTED_FILE", "Invalid filename encoding");
    }
  }
  const filename = sanitizeMediaFilename(decodedName, "upload.bin");

  const rawMimeHeader = readHeader(req, "x-file-mime").trim();
  let mimeType = "application/octet-stream";
  if (rawMimeHeader) {
    if (/[\r\n\x00-\x1f\x7f]/.test(rawMimeHeader) || !MIME_HEADER_RE.test(rawMimeHeader)) {
      throw createRelayError(400, "UNSUPPORTED_FILE", "Invalid file MIME type");
    }
    mimeType = sanitizeMimeType(rawMimeHeader, "application/octet-stream");
  } else {
    const contentTypeHeader = readHeader(req, "content-type").trim();
    if (contentTypeHeader && !contentTypeHeader.toLowerCase().startsWith("multipart/")) {
      mimeType = sanitizeMimeType(contentTypeHeader, "application/octet-stream");
    }
  }

  const rawSizeHeader = (readHeader(req, "x-file-size") || readHeader(req, "content-length")).trim();
  if (!rawSizeHeader || !/^\d+$/.test(rawSizeHeader)) {
    throw createRelayError(400, "UNSUPPORTED_FILE", "Missing a valid file size header");
  }
  const size = Number(rawSizeHeader);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw createRelayError(400, "UNSUPPORTED_FILE", "Invalid file size value");
  }
  if (size > maxUploadBytes) {
    throw createRelayError(413, "UNSUPPORTED_FILE", "Unsupported file format or size over the current limit. Please try a different file.");
  }

  return { uploadId, filename, mimeType, size };
}

function extractUploadPathFromResponse(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const candidate = parsed?.uploadPath || parsed?.path || parsed?.fileUri || "";
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    } catch {}
  }
  return trimmed;
}

/**
 * Pipes a Node Readable stream directly into Google's resumable upload session URL via HTTPS PUT
 * routed through the direct host network or user-configured proxy.
 * Enforces O(1) memory overhead with full Node.js backpressure, strict declared-length checks,
 * bounded response reading (64 KiB max), and instant AbortSignal socket teardown.
 */
export function pipeStreamToGoogleResumablePut({
  uploadUrl,
  inputStream,
  size,
  mimeType = "application/octet-stream",
  cookieHeader = "",
  proxyUrl = "",
  signal = null,
  idleTimeoutMs = 60000,
  finalizeTimeoutMs = 30000,
  tlsOptions = {},
  httpsRequest = https.request,
  store = defaultConfigStore,
  onChunk = null,
  slotCtx = null,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal.reason));
      return;
    }

    const targetUrl = String(uploadUrl ?? "").trim();
    if (!isAllowedGoogleUrl(targetUrl)) {
      reject(createRelayError(403, "FORBIDDEN", "Blocked by security policy: the upload target URL is not on the trusted Google HTTPS allowlist"));
      return;
    }

    const expectedSize = Number(size);
    if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
      reject(createRelayError(400, "UNSUPPORTED_FILE", "Invalid upload byte length"));
      return;
    }

    if (!inputStream || typeof inputStream.pipe !== "function") {
      reject(createRelayError(400, "UNSUPPORTED_FILE", "Invalid upload input stream"));
      return;
    }

    const configuredProxy = String(proxyUrl || "").trim() || store?.getConfig?.("default_proxy", DEFAULT_LOCAL_PROXY_URL);
    const effectiveProxy = normalizeProxyUrl(configuredProxy || DEFAULT_LOCAL_PROXY_URL);
    const agent = createProxyAgent(effectiveProxy);
    const safeMime = sanitizeMimeType(mimeType, "application/octet-stream");
    const u = new URL(targetUrl);

    let settled = false;
    let idleTimer = null;
    let finalizeTimer = null;
    let bytesTransferred = 0;
    let upReq = null;
    let upRes = null;
    let sizeGuard = null;

    const clearTimers = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (finalizeTimer) {
        clearTimeout(finalizeTimer);
        finalizeTimer = null;
      }
    };

    const detachAll = () => {
      clearTimers();
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      inputStream.off("aborted", onInputAborted);
      inputStream.off("close", onInputClose);
      inputStream.off("error", onInputError);
      if (sizeGuard) {
        try {
          inputStream.unpipe(sizeGuard);
        } catch {}
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      detachAll();
      if (upRes && !upRes.destroyed) {
        upRes.on("error", () => {});
        try {
          upRes.destroy();
        } catch {}
      }
      if (sizeGuard && !sizeGuard.destroyed) {
        sizeGuard.on("error", () => {});
        try {
          sizeGuard.destroy();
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

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          fail(createRelayError(504, "UPSTREAM_TIMEOUT", "Streaming upload idle timeout. Please try again."));
        }, idleTimeoutMs);
      }
    };

    const startFinalizeTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (finalizeTimer) clearTimeout(finalizeTimer);
      if (Number.isFinite(finalizeTimeoutMs) && finalizeTimeoutMs > 0) {
        finalizeTimer = setTimeout(() => {
          fail(createRelayError(504, "UPSTREAM_TIMEOUT", "Timed out waiting for the upstream service to confirm the upload. Please try again."));
        }, finalizeTimeoutMs);
      }
    };

    const onAbort = () => {
      try {
        inputStream.pause();
      } catch {}
      fail(createAbortError(signal?.reason));
    };

    const onInputAborted = () => {
      fail(createAbortError("CLIENT_DISCONNECTED"));
    };

    const onInputClose = () => {
      if (!inputStream.readableEnded && !settled) {
        fail(createAbortError("INPUT_STREAM_CLOSED"));
      }
    };

    const onInputError = (err) => {
      fail(isAbortLikeError(err) ? createAbortError(err) : createRelayError(400, "UNSUPPORTED_FILE", "Reading the upload stream was interrupted", err));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    inputStream.once("aborted", onInputAborted);
    inputStream.once("close", onInputClose);
    inputStream.once("error", onInputError);

    upReq = httpsRequest(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: "PUT",
        agent,
        maxHeaderSize: 131072,
        ...tlsOptions,
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          "Push-ID": "feeds/mcudyrk2a4khkz",
          "X-Goog-Upload-Protocol": "resumable",
          "X-Goog-Upload-Command": "upload, finalize",
          "X-Goog-Upload-Offset": "0",
          "Content-Length": String(expectedSize),
          "Content-Type": safeMime,
          Origin: "https://gemini.google.com",
          Referer: "https://gemini.google.com/",
          ...(cookieHeader ? { Cookie: String(cookieHeader) } : {}),
        },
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
          if (receivedBytes >= MAX_UPLOAD_RESPONSE_BYTES) return;
          const remaining = MAX_UPLOAD_RESPONSE_BYTES - receivedBytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          chunks.push(slice);
          receivedBytes += slice.length;
        });

        res.on("error", (err) => {
          if (signal?.aborted) {
            fail(createAbortError(signal.reason));
            return;
          }
          fail(createRelayError(502, "PROXY_10808_ERROR", "The local 10808 relay channel is not connecting. Ask an administrator to check the proxy service.", err));
        });

        res.on("end", () => {
          if (settled) return;
          const status = res.statusCode || 0;
          const rawText = Buffer.concat(chunks).toString("utf8");

          if (status === 401 || status === 403) {
            try {
              slotCtx?.markAuthExpired?.("The linked Gemini account's sign-in has expired. Ask an administrator to verify it again.");
            } catch {}
            fail(createRelayError(401, "SLOT_AUTH_EXPIRED", "The linked Gemini account's sign-in has expired. Ask an administrator to verify it again."));
            return;
          }
          if (status === 429 || status === 503) {
            fail(createRelayError(503, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later."));
            return;
          }
          if (status < 200 || status >= 300) {
            const code = status >= 500 ? "UPSTREAM_BUSY" : "PROXY_10808_ERROR";
            const mappedStatus = status >= 500 ? 503 : 502;
            fail(createRelayError(mappedStatus, code, `Upstream streaming upload failed (HTTP ${status})`));
            return;
          }

          const uploadPath = extractUploadPathFromResponse(rawText);
          if (!uploadPath) {
            fail(createRelayError(502, "PROXY_10808_ERROR", "The upstream service did not return a valid file reference path"));
            return;
          }

          settled = true;
          detachAll();
          resolve({
            status,
            uploadPath,
            headers: res.headers,
            bytesTransferred,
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
        fail(createRelayError(504, "UPSTREAM_TIMEOUT", "Streaming upload connection timed out. Please try again.", err));
        return;
      }
      fail(createRelayError(502, "PROXY_10808_ERROR", "The local 10808 relay channel is not connecting. Ask an administrator to check the proxy service.", err));
    });

    if (expectedSize === 0) {
      startFinalizeTimer();
      try {
        inputStream.resume();
      } catch {}
      upReq.end();
      return;
    }

    resetIdleTimer();

    // O(1) zero-copy passthrough Transform enforcing exact declared byte length with full backpressure.
    sizeGuard = new Transform({
      transform(chunk, _encoding, callback) {
        bytesTransferred += chunk.length;
        resetIdleTimer();
        if (bytesTransferred > expectedSize) {
          callback(createRelayError(413, "UNSUPPORTED_FILE", "Actual uploaded bytes exceed the declared size"));
          return;
        }
        if (typeof onChunk === "function") {
          try {
            onChunk(chunk);
          } catch {}
        }
        callback(null, chunk);
      },
      flush(callback) {
        if (bytesTransferred !== expectedSize) {
          callback(createRelayError(400, "UNSUPPORTED_FILE", "Upload stream ended early; byte count does not match the declared size"));
          return;
        }
        callback();
      },
    });

    // Pipe inputStream -> sizeGuard and pipeline sizeGuard -> upReq so backpressure propagates end-to-end
    // while allowing instant unpipe + upstream destroy on DELETE cancel without prematurely resetting client res.
    inputStream.pipe(sizeGuard);
    pipeline(sizeGuard, upReq)
      .then(() => {
        if (!settled) {
          startFinalizeTimer();
        }
      })
      .catch((pipeErr) => {
        if (settled) return;
        if (signal?.aborted || isAbortLikeError(pipeErr)) {
          fail(createAbortError(signal?.reason || pipeErr));
          return;
        }
        if (pipeErr?.code && RELAY_ERROR_CODES.includes(pipeErr.code)) {
          fail(pipeErr);
          return;
        }
        fail(createRelayError(502, "PROXY_10808_ERROR", "The local 10808 relay channel is not connecting. Ask an administrator to check the proxy service.", pipeErr));
      });
  });
}

export function createUploadStreamRelay({
  getSlotContext,
  getDefaultProxyUrl = null,
  initUpload = initGoogleResumableUpload,
  streamPut = pipeStreamToGoogleResumablePut,
  maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
  initTimeoutMs = 20000,
  idleTimeoutMs = 60000,
  finalizeTimeoutMs = 30000,
  tlsOptions = {},
  store = defaultConfigStore,
} = {}) {
  if (typeof getSlotContext !== "function") {
    throw new TypeError("createUploadStreamRelay requires a getSlotContext(slotId, req) function");
  }

  /** @type {Map<string, { uploadId: string, userId: string, slotId: string, controller: AbortController, startedAt: number, abort: (reason?: string) => void }>} */
  const activeUploads = new Map();

  // Ephemeral bounded in-memory attachment staging (zero disk writes) so small/medium files (<=25MB)
  // can be attached directly via Google Gemini's native browser composer for 100% multimodal & Task parity.
  const stagedFiles = new Map(); // `${userId}:${uploadId}` -> { uploadId, userId, name, mimeType, size, buffer, createdAt }
  let stagedTotalBytes = 0;
  const stagedKey = (userId, uploadId) => `${String(userId ?? "").trim()}:${String(uploadId ?? "").trim()}`;
  const activeKey = stagedKey;
  // uploadPath -> { userId, slotId, createdAt } (bounded, 2h TTL): a leaked
  // Google uploadPath must not be replayable by another account.
  const uploadedPathOwners = new Map();
  function prunePathOwners(now = Date.now()) {
    for (const [k, v] of uploadedPathOwners.entries()) if (now - v.createdAt > 2 * 3600_000) uploadedPathOwners.delete(k);
    while (uploadedPathOwners.size > 2000) uploadedPathOwners.delete(uploadedPathOwners.keys().next().value);
  }
  function registerUploadPath(userId, uploadPath, slotId = "") {
    const path = String(uploadPath || "").trim();
    if (!path || path.startsWith("staged://") || !String(userId || "").trim()) return false;
    prunePathOwners();
    uploadedPathOwners.delete(path);
    uploadedPathOwners.set(path, { userId: String(userId).trim(), slotId: String(slotId || ""), createdAt: Date.now() });
    return true;
  }
  function assertUploadPathOwner(userId, uploadPath) {
    const path = String(uploadPath || "").trim();
    if (!path || path.startsWith("staged://")) return true;
    prunePathOwners();
    const rec = uploadedPathOwners.get(path);
    if (!rec) return false; // unknown provenance: never attach
    return rec.userId === String(userId || "").trim();
  }
  function assertUploadOwnership(userId, entry = {}) {
    const uploadPath = String(entry.uploadPath || entry.remoteFileId || "").trim();
    if (uploadPath && !uploadPath.startsWith("staged://")) return assertUploadPathOwner(userId, uploadPath);
    const uploadId = String(entry.uploadId || (uploadPath.startsWith("staged://") ? uploadPath.slice(9) : "")).trim();
    if (uploadId) return Boolean(peekStagedFile(userId, uploadId));
    return true;
  }

  function pruneStagedFiles(now = Date.now()) {
    for (const [id, item] of stagedFiles.entries()) {
      if (now - item.createdAt > STAGED_FILE_TTL_MS) {
        stagedFiles.delete(id);
        stagedTotalBytes = Math.max(0, stagedTotalBytes - item.size);
      }
    }
    while (stagedTotalBytes > MAX_STAGED_TOTAL_BYTES && stagedFiles.size > 0) {
      const oldestKey = stagedFiles.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = stagedFiles.get(oldestKey);
      stagedFiles.delete(oldestKey);
      stagedTotalBytes = Math.max(0, stagedTotalBytes - (oldest?.size || 0));
    }
  }

  function storeStagedFile({ uploadId, userId, batchId = "__default__", name, mimeType, buffer, createdAt = null }) {
    if (!uploadId || !userId || !Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_STAGED_FILE_BYTES) {
      return false;
    }
    pruneStagedFiles();
    const uid = String(userId);
    const cleanBatch = normalizeUploadBatchId(batchId);
    const key = stagedKey(uid, uploadId);
    if (stagedFiles.has(key)) {
      const prev = stagedFiles.get(key);
      stagedFiles.delete(key);
      stagedTotalBytes = Math.max(0, stagedTotalBytes - (prev?.size || 0));
    }
    const created = Number.isFinite(Number(createdAt)) && Number(createdAt) > 0 ? Number(createdAt) : Date.now();
    stagedFiles.set(key, {
      uploadId,
      userId: uid,
      batchId: cleanBatch,
      name: String(name || "upload.bin"),
      mimeType: String(mimeType || "application/octet-stream"),
      size: buffer.length,
      buffer,
      createdAt: created,
    });
    stagedTotalBytes += buffer.length;
    // Multi-batch RAM abuse guard: if a single user accumulates >30 staged files
    // across distinct batches, evict oldest entries from OTHER batches only —
    // never evict from the active batch.
    let userCount = 0;
    for (const item of stagedFiles.values()) {
      if (item.userId === uid) userCount += 1;
    }
    if (userCount > MAX_STAGED_FILES_PER_USER) {
      for (const [k, item] of stagedFiles.entries()) {
        if (userCount <= MAX_STAGED_FILES_PER_USER) break;
        if (item.userId === uid && item.batchId !== cleanBatch) {
          stagedFiles.delete(k);
          stagedTotalBytes = Math.max(0, stagedTotalBytes - (item.size || 0));
          userCount -= 1;
        }
      }
    }
    pruneStagedFiles();
    return stagedFiles.has(key);
  }

  // Non-destructive staged lookup: metadata only (never the buffer), so callers
  // can validate a whole attachment set before consuming any of it. One expired
  // item must not destroy the rest of the set.
  function peekStagedFile(userId, uploadId) {
    pruneStagedFiles();
    const id = String(uploadId ?? "").trim();
    const key = stagedKey(userId, id);
    if (!id || !stagedFiles.has(key)) return null;
    const item = stagedFiles.get(key);
    if (item.userId !== String(userId ?? "").trim()) return null;
    return {
      uploadId: item.uploadId,
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      createdAt: item.createdAt,
      expiresAt: item.createdAt + STAGED_FILE_TTL_MS,
    };
  }

  function hasStagedFile(userId, uploadId) {
    return peekStagedFile(userId, uploadId) !== null;
  }

  // Validate a set of staged uploadIds without consuming anything.
  // Returns { ok, present: [meta...], missing: [uploadId...] } (deduped, order kept).
  function validateStagedFiles(userId, uploadIds) {
    const ids = Array.isArray(uploadIds) ? uploadIds : [];
    const seen = new Set();
    const present = [];
    const missing = [];
    for (const raw of ids) {
      const id = String(raw ?? "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const meta = peekStagedFile(userId, id);
      if (meta) present.push(meta);
      else missing.push(id);
    }
    return { ok: missing.length === 0, present, missing };
  }

  // Atomic consume: either every requested staged file is consumed, or none is.
  // On any missing/expired item the survivors stay staged so the client can
  // re-attach only the missing file and resend the same request.
  function consumeStagedFiles(userId, uploadIds) {
    const validation = validateStagedFiles(userId, uploadIds);
    if (!validation.ok) {
      return { ok: false, files: [], present: validation.present, missing: validation.missing };
    }
    const files = [];
    for (const meta of validation.present) {
      const staged = consumeStagedFile(userId, meta.uploadId);
      if (staged) files.push(staged);
    }
    if (files.length !== validation.present.length) {
      // Lost a race with TTL/eviction between validate and consume: put back
      // whatever was taken so the set is never half-consumed.
      for (const file of files) restoreStagedFile(userId, file);
      return { ok: false, files: [], present: validation.present, missing: validation.missing };
    }
    return { ok: true, files, present: validation.present, missing: [] };
  }

  // Put a previously consumed staged file back (e.g. the send failed before
  // completion) so the same request can be resent without re-uploading.
  // Preserves the original createdAt when known, so restore never extends TTL.
  function restoreStagedFile(userId, staged) {
    if (!staged || typeof staged !== "object") return false;
    const id = String(staged.uploadId ?? "").trim();
    if (!id || stagedFiles.has(stagedKey(userId, id))) return false;
    return storeStagedFile({
      uploadId: id,
      userId,
      batchId: staged.batchId || "__default__",
      name: staged.name,
      mimeType: staged.mimeType,
      buffer: staged.buffer,
      createdAt: staged.createdAt,
    });
  }

  function consumeStagedFile(userId, uploadId) {
    pruneStagedFiles();
    const id = String(uploadId ?? "").trim();
    const key = stagedKey(userId, id);
    if (!id || !stagedFiles.has(key)) return null;
    const item = stagedFiles.get(key);
    if (item.userId !== String(userId ?? "").trim()) return null;
    stagedFiles.delete(key);
    stagedTotalBytes = Math.max(0, stagedTotalBytes - item.size);
    return {
      uploadId: item.uploadId,
      batchId: item.batchId || "__default__",
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      buffer: item.buffer,
      createdAt: item.createdAt,
      expiresAt: item.createdAt + STAGED_FILE_TTL_MS,
    };
  }

  function deleteStagedFile(userId, uploadId, { role = "user" } = {}) {
    const id = String(uploadId ?? "").trim();
    if (!id) return false;
    let key = stagedKey(userId, id);
    if (!stagedFiles.has(key) && role === "admin") {
      for (const [k, v] of stagedFiles.entries()) if (v.uploadId === id) { key = k; break; }
    }
    if (!stagedFiles.has(key)) return false;
    const item = stagedFiles.get(key);
    if (userId !== null && role !== "admin" && item.userId !== String(userId).trim()) {
      return false;
    }
    stagedFiles.delete(key);
    stagedTotalBytes = Math.max(0, stagedTotalBytes - item.size);
    return true;
  }

  function abortUpload(uploadId, { userId = null, role = "user", reason = "UPLOAD_CANCELLED" } = {}) {
    const id = String(uploadId ?? "").trim();
    deleteStagedFile(userId, id, { role });
    let aKey = activeKey(userId, id);
    if (id && !activeUploads.has(aKey) && role === "admin") {
      for (const [k, v] of activeUploads.entries()) if (v.uploadId === id) { aKey = k; break; }
    }
    if (!id || !activeUploads.has(aKey)) {
      if (id && userId !== null && role !== "admin") {
        for (const v of activeUploads.values()) {
          if (v.uploadId === id && v.userId !== String(userId).trim()) {
            throw createRelayError(403, "FORBIDDEN", "Cross-user upload cancellation is not allowed");
          }
        }
      }
      throw createRelayError(404, "NOT_FOUND", "No in-progress upload task was found");
    }
    const entry = activeUploads.get(aKey);
    if (userId !== null && role !== "admin" && entry.userId !== String(userId).trim()) {
      throw createRelayError(403, "FORBIDDEN", "Cross-user upload cancellation is not allowed");
    }
    activeUploads.delete(aKey);
    entry.abort(reason);
    return { ok: true, uploadId: id, cancelled: true };
  }

  function abortAll(reason = "SHUTDOWN") {
    stagedFiles.clear();
    stagedTotalBytes = 0;
    const entries = Array.from(activeUploads.values());
    activeUploads.clear();
    for (const entry of entries) {
      try {
        entry.abort(reason);
      } catch {}
    }
    return entries.length;
  }

  function getActiveUploadCount() {
    return activeUploads.size;
  }

  function hasActiveUpload(uploadId, userId = "") {
    const id = String(uploadId ?? "").trim();
    if (userId) return activeUploads.has(activeKey(userId, id));
    for (const v of activeUploads.values()) if (v.uploadId === id) return true;
    return false;
  }

  async function handleUploadStream(req, res) {
    setSecurityHeaders(res);

    const userId = String(req.user?.id ?? "").trim();
    if (!userId) {
      sendJson(res, 403, { ok: false, code: "FORBIDDEN", error: "Unauthenticated upload request" });
      return;
    }

    const slotId = String(req.user?.slotId ?? "").trim();
    if (!slotId) {
      sendJson(res, 409, { ok: false, code: "FORBIDDEN", error: "This account is not linked to an available slot. Ask an administrator to configure one." });
      return;
    }

    let meta;
    try {
      meta = parseUploadRequestMeta(req, { maxUploadBytes });
    } catch (err) {
      const mapped = classifyUploadError(err);
      sendJson(res, mapped.status, { ok: false, code: mapped.code, error: mapped.message });
      return;
    }

    const { uploadId, filename, mimeType, size } = meta;
    const batchId = normalizeUploadBatchId(readHeader(req, "x-upload-batch"));

    if (activeUploads.has(activeKey(userId, uploadId))) {
      sendJson(res, 409, { ok: false, code: "UPSTREAM_BUSY", error: "A task with the same upload identifier is already in progress" });
      return;
    }

    // Per-batch attachment cap (10 per message): checked BEFORE inserting into
    // activeUploads, calling initUpload, or mutating any existing staged files
    // so the first 10 staged files remain 100% intact and resendable.
    pruneStagedFiles();
    let inBatchCount = 0;
    for (const item of stagedFiles.values()) {
      if (item.userId === userId && item.batchId === batchId && item.uploadId !== uploadId) {
        inBatchCount += 1;
      }
    }
    for (const active of activeUploads.values()) {
      if (active.userId === userId && active.batchId === batchId && active.uploadId !== uploadId) {
        inBatchCount += 1;
      }
    }
    if (inBatchCount >= MAX_ATTACHMENTS_PER_MESSAGE) {
      sendJson(res, 400, {
        ok: false,
        code: "UNSUPPORTED_FILE",
        error: "You can attach up to 10 files per message.",
      });
      return;
    }

    if (size > 0 && req.readableEnded) {
      sendJson(res, 400, { ok: false, code: "UNSUPPORTED_FILE", error: "The upload request stream was already consumed or is empty" });
      return;
    }

    const controller = new AbortController();
    let clientDisconnected = false;
    let cancelReason = null;

    const entry = {
      uploadId,
      userId,
      batchId,
      slotId,
      controller,
      startedAt: Date.now(),
      abort: (reason = "UPLOAD_CANCELLED") => {
        if (cancelReason === null) cancelReason = reason;
        if (!controller.signal.aborted) {
          controller.abort(new Error(reason));
        }
      },
    };

    // Register BEFORE any async I/O so DELETE /api/gemini/upload/:uploadId works immediately.
    activeUploads.set(activeKey(userId, uploadId), entry);

    const onClientDisconnect = () => {
      clientDisconnected = true;
      entry.abort("CLIENT_DISCONNECTED");
    };
    const onReqClose = () => {
      if (!req.complete) onClientDisconnect();
    };
    const onResClose = () => {
      if (!res.writableEnded) onClientDisconnect();
    };

    req.once("aborted", onClientDisconnect);
    req.once("close", onReqClose);
    res.once("close", onResClose);

    let slotCtx = null;
    try {
      // Strictly concurrent read-only slot lookup: NEVER call slotCtx.enqueue().
      slotCtx = await getSlotContext(slotId, req);
      if (!slotCtx) {
        sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: "The linked account slot was not found" });
        return;
      }

      if (controller.signal.aborted) {
        throw createAbortError(controller.signal.reason);
      }

      const rawProxy =
        (typeof slotCtx.getProxyUrl === "function" ? slotCtx.getProxyUrl() : "") ||
        (typeof getDefaultProxyUrl === "function" ? getDefaultProxyUrl() : "") ||
        store.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL);
      const effectiveProxy = normalizeProxyUrl(rawProxy || DEFAULT_LOCAL_PROXY_URL);

      const cookieHeader =
        typeof slotCtx.getGoogleCookieHeader === "function"
          ? String((await slotCtx.getGoogleCookieHeader(GOOGLE_RESUMABLE_UPLOAD_URL)) || "")
          : "";

      if (controller.signal.aborted) {
        throw createAbortError(controller.signal.reason);
      }

      // Native Desktop Chrome + X11 mode: stage directly in RAM (zero disk writes, zero old Google resumable upload RPC!)
      // so the real Chrome browser uploads the file authentically via OS X11 clipboard/filechooser with zero BotGuard risk.
      const preferDirectBrowserStaging =
        process.env.CHROME_NATIVE_X11 === "1" &&
        initUpload === initGoogleResumableUpload &&
        streamPut === pipeStreamToGoogleResumablePut &&
        size > 0 &&
        size <= MAX_STAGED_FILE_BYTES;

      if (preferDirectBrowserStaging) {
        const chunks = [];
        let received = 0;
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(createAbortError(controller.signal.reason || "UPLOAD_CANCELLED"));
          if (controller.signal.aborted) {
            onAbort();
            return;
          }
          controller.signal.addEventListener("abort", onAbort, { once: true });
          const cleanup = () => {
            controller.signal.removeEventListener("abort", onAbort);
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onErr);
          };
          const onData = (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            received += buf.length;
            if (received > MAX_STAGED_FILE_BYTES) {
              cleanup();
              reject(createRelayError(400, "UNSUPPORTED_FILE", "Uploaded file exceeds the size limit"));
              return;
            }
            chunks.push(buf);
          };
          const onEnd = () => {
            cleanup();
            resolve();
          };
          const onErr = (err) => {
            cleanup();
            reject(err);
          };
          req.on("data", onData);
          req.once("end", onEnd);
          req.once("error", onErr);
        });

        if (controller.signal.aborted) {
          throw createAbortError(controller.signal.reason);
        }
        const finalBuf = Buffer.concat(chunks, received);
        if (finalBuf.length === 0) {
          throw createRelayError(400, "UNSUPPORTED_FILE", "Uploaded file is empty");
        }
        storeStagedFile({
          uploadId,
          userId,
          batchId,
          name: filename,
          mimeType,
          buffer: finalBuf,
        });
        sendJson(res, 200, {
          ok: true,
          // Bytes are staged on our server only; Google receives the file
          // at send time. Clients must not present this as upstream success.
          stage: "staged",
          uploadId,
          uploadPath: `staged://${uploadId}`,
          name: filename,
          mimeType,
          size: finalBuf.length,
        });
        return;
      }

      const initResult = await initUpload({
        filename,
        size,
        mimeType,
        cookieHeader,
        proxyUrl: effectiveProxy,
        signal: controller.signal,
        timeoutMs: initTimeoutMs,
        tlsOptions,
        store,
      });

      if (controller.signal.aborted) {
        throw createAbortError(controller.signal.reason);
      }

      const shouldStageInRam = size > 0 && size <= MAX_STAGED_FILE_BYTES && streamPut === pipeStreamToGoogleResumablePut;
      const stagedChunks = shouldStageInRam ? [] : null;
      let stagedBytes = 0;

      const putResult = await streamPut({
        uploadUrl: initResult.uploadUrl,
        inputStream: req,
        size,
        mimeType,
        cookieHeader,
        proxyUrl: effectiveProxy,
        signal: controller.signal,
        idleTimeoutMs,
        finalizeTimeoutMs,
        tlsOptions,
        store,
        onChunk: stagedChunks
          ? (chunk) => {
              const buf = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk);
              stagedBytes += buf.length;
              if (stagedBytes <= MAX_STAGED_FILE_BYTES) {
                stagedChunks.push(buf);
              }
            }
          : null,
      });

      if (stagedChunks && stagedBytes === size) {
        storeStagedFile({
          uploadId,
          userId,
          batchId,
          name: filename,
          mimeType,
          buffer: Buffer.concat(stagedChunks, stagedBytes),
        });
      }

      registerUploadPath(userId, putResult.uploadPath, slotId);
      sendJson(res, 200, {
        ok: true,
        stage: "google",
        uploadId,
        uploadPath: putResult.uploadPath,
        name: filename,
        mimeType,
        size,
      });
    } catch (err) {
      if (clientDisconnected || res.destroyed || res.writableEnded) {
        return;
      }
      if (isAbortLikeError(err) || controller.signal.aborted) {
        if (!res.headersSent) {
          res.setHeader("Connection", "close");
          sendJson(res, 499, {
            ok: false,
            code: "UPSTREAM_TIMEOUT",
            cancelled: true,
            uploadId,
            error: "Operation cancelled",
          });
        }
        return;
      }
      const mapped = classifyUploadError(err);
      if (mapped.code === "SLOT_AUTH_EXPIRED") {
        try {
          slotCtx?.markAuthExpired?.(mapped.message || "The linked Gemini account's sign-in has expired. Ask an administrator to verify it again.");
        } catch {}
      }
      if (!res.headersSent) {
        res.setHeader("Connection", "close");
        sendJson(res, mapped.status, {
          ok: false,
          code: mapped.code,
          error: mapped.message,
        });
      }
    } finally {
      req.off("aborted", onClientDisconnect);
      req.off("close", onReqClose);
      res.off("close", onResClose);
      if (activeUploads.get(activeKey(userId, uploadId)) === entry) {
        activeUploads.delete(activeKey(userId, uploadId));
      }
    }
  }

  function handleAbortUpload(req, res) {
    setSecurityHeaders(res);
    const userId = String(req.user?.id ?? "").trim();
    if (!userId) {
      sendJson(res, 403, { ok: false, code: "FORBIDDEN", error: "Unauthenticated cancellation request" });
      return;
    }

    try {
      const result = abortUpload(req.params?.uploadId, {
        userId,
        role: req.user?.role || "user",
        reason: "UPLOAD_CANCELLED",
      });
      sendJson(res, 200, result);
    } catch (err) {
      const mapped = classifyUploadError(err);
      sendJson(res, mapped.status, {
        ok: false,
        code: mapped.code,
        error: mapped.message,
      });
    }
  }

  function registerUploadRoutes(app, ...middlewares) {
    app.post("/api/gemini/upload/stream", ...middlewares, handleUploadStream);
    app.delete("/api/gemini/upload/:uploadId", ...middlewares, handleAbortUpload);
  }

  return {
    handleUploadStream,
    handleAbortUpload,
    abortUpload,
    abortAll,
    getActiveUploadCount,
    hasActiveUpload,
    consumeStagedFile,
    consumeStagedFiles,
    peekStagedFile,
    hasStagedFile,
    validateStagedFiles,
    restoreStagedFile,
    storeStagedFile,
    deleteStagedFile,
    registerUploadPath,
    assertUploadPathOwner,
    assertUploadOwnership,
    registerUploadRoutes,
  };
}
