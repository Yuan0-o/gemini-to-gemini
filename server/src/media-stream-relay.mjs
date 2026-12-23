import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { getConfig } from "./db.mjs";
import { normalizeProxyUrl, proxyStreamRequest } from "./proxy-net.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  RELAY_ERROR_CODES,
  createRelayError,
  inferSlotKindFromMediaId,
  isAllowedGoogleUrl,
  isSameGoogleSite,
  sanitizeMediaFilename,
  sanitizeMimeType,
  verifyMediaToken,
} from "./relay-provider.mjs";
import { getUserAssetStore, matchesSlotKind, serveUserAsset } from "./user-asset-store.mjs";

/**
 * Zero-buffering, zero-disk, zero-queue streaming media relay (M01):
 * - Serves GET/HEAD /api/gemini/media/:token and legacy GET/HEAD /api/gemini/images/:imgId/png.
 * - Runs completely independently of per-slot serialized FIFO queues (never calls slot.enqueue()).
 * - Strictly enforces AES-256-GCM token validity, 15m TTL (410 MEDIA_TOKEN_EXPIRED),
 *   user ownership (req.user.id === payload.u -> 403 FORBIDDEN), and Google HTTPS allowlist.
 * - Streams upstream responses directly via proxy-net.mjs proxyStreamRequest over local 10808,
 *   preserving Range, Content-Range, Accept-Ranges, Content-Length, Content-Type, ETag, and HEAD metadata.
 * - Always sets Cache-Control: private, no-store and X-Content-Type-Options: nosniff,
 *   supports ?download=1 Content-Disposition: attachment, and aborts upstream immediately on client close.
 */

const PASSTHROUGH_REQUEST_HEADERS = Object.freeze([
  "range",
  "if-range",
  "if-none-match",
  "if-modified-since",
  "accept",
]);

const PASSTHROUGH_RESPONSE_HEADERS = Object.freeze([
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
]);

const STREAMABLE_UPSTREAM_STATUSES = new Set([200, 206, 304, 416]);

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
});

const defaultConfigStore = Object.freeze({
  getConfig,
});

function setSecurityHeaders(res) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function sendJsonError(req, res, status, code, message) {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  setSecurityHeaders(res);
  if (code === "MEDIA_TOKEN_EXPIRED") {
    try {
      res.setHeader("X-Media-Token-Expired", "1");
    } catch {}
  }
  res.statusCode = status;
  if (String(req.method || "GET").toUpperCase() === "HEAD") {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end();
    return;
  }
  if (typeof res.json === "function") {
    res.status(status).json({ ok: false, code, error: message });
    return;
  }
  const body = JSON.stringify({ ok: false, code, error: message });
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(Buffer.byteLength(body, "utf8")));
  res.end(body);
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

export function buildContentDisposition(filename, { attachment = true } = {}) {
  const safe = sanitizeMediaFilename(filename, "media.bin");
  const asciiFallback = safe.replace(/[^\x20-\x7E]/g, "_").replace(/["\\;]/g, "_").trim() || "media.bin";
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const disposition = attachment ? "attachment" : "inline";
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function classifyMediaUpstreamError(err) {
  if (err && typeof err.code === "string" && RELAY_ERROR_CODES.includes(err.code)) {
    return {
      status: Number.isInteger(err.status) ? err.status : ERROR_DEFAULT_STATUS[err.code] || 502,
      code: err.code,
      message: err.message || "Failed to load media",
    };
  }
  if (err?.code === "ERR_REDIRECT_BLOCKED") {
    return {
      status: 403,
      code: "FORBIDDEN",
      message: "Blocked by security policy: the upstream redirect target is not on the allowed Google HTTPS allowlist",
    };
  }
  if (err?.code === "ERR_TOO_MANY_REDIRECTS") {
    return {
      status: 502,
      code: "PROXY_10808_ERROR",
      message: "Too many upstream media redirects",
    };
  }
  if (err?.code === "ETIMEDOUT" || /timed?\s*out/i.test(String(err?.message || ""))) {
    return {
      status: 504,
      code: "UPSTREAM_TIMEOUT",
      message: "This response timed out. Tap to retry in place.",
    };
  }
  if (isAbortLikeError(err)) {
    return {
      status: 499,
      code: "UPSTREAM_TIMEOUT",
      message: "Request cancelled",
    };
  }
  return {
    status: 502,
    code: "PROXY_10808_ERROR",
    message: "The local 10808 relay channel is not connecting. Ask an administrator to check the proxy service.",
  };
}

function getHeaderSingle(headers, name) {
  const val = headers?.[name];
  if (Array.isArray(val)) return val[0];
  return val;
}

function isDownloadRequested(req) {
  const raw = req?.query?.download;
  if (raw === "1" || raw === "true" || raw === 1 || raw === true) return true;
  if (typeof req?.url === "string" && req.url.includes("?")) {
    try {
      const qs = new URL(req.url, "http://localhost").searchParams;
      const v = qs.get("download");
      return v === "1" || v === "true";
    } catch {
      return false;
    }
  }
  return false;
}

export const DEFAULT_MEDIA_BODY_IDLE_TIMEOUT_MS = 60_000;

export function createMediaStreamRelay({
  getSlotContext,
  getSecretHex = null,
  getDefaultProxyUrl = null,
  resolveLegacyImage = null,
  streamRequest = proxyStreamRequest,
  upstreamTimeoutMs = 30000,
  bodyIdleTimeoutMs = DEFAULT_MEDIA_BODY_IDLE_TIMEOUT_MS,
  maxRedirects = 5,
  logOutcome = null,
  store = defaultConfigStore,
  assetStore = undefined,
  isInternallyShared = null,
  isSlotAllowedForUser = null,
} = {}) {
  // assetStore === false disables server-side persistence (tests / opt-out);
  // undefined uses the shared DATA_DIR store.
  const resolvedAssetStore = assetStore === false ? null : assetStore || getUserAssetStore();
  const bgRangePersistInFlight = new Set();
  if (typeof getSlotContext !== "function") {
    throw new TypeError("createMediaStreamRelay requires a getSlotContext(slotId, req) function");
  }

  function resolveVerificationOptions() {
    if (typeof getSecretHex === "function") {
      return { secretHex: getSecretHex(), store };
    }
    return { store };
  }

  // Concise outcome log: kind/status/duration only — never the token, URL,
  // user, or filename. Range partials (video seeks) are skipped unless they
  // error, so playback does not flood the log.
  function logMediaOutcome(req, payload, status, startedAt) {
    const isRange = Boolean(getHeaderSingle(req?.headers, "range"));
    if (isRange && status < 400) return;
    const entry = {
      event: "media_relay",
      kind: String(payload?.k || "unknown"),
      status,
      download: isDownloadRequested(req),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
    if (typeof logOutcome === "function") {
      try {
        logOutcome(entry);
      } catch {}
      return;
    }
    console.info(
      `[media] kind=${entry.kind} status=${entry.status} download=${entry.download ? 1 : 0} durationMs=${entry.durationMs}`
    );
  }

  async function streamMediaToResponse(req, res, payload) {
    const startedAt = Date.now();
    try {
      await streamMediaToResponseInner(req, res, payload);
    } finally {
      logMediaOutcome(req, payload, Number(res.statusCode || 0), startedAt);
    }
  }

  async function streamMediaToResponseInner(req, res, payload) {
    setSecurityHeaders(res);

    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendJsonError(req, res, 405, "FORBIDDEN", "Only GET and HEAD media streaming requests are supported");
      return;
    }

    const reqUserId = String(req.user?.id ?? "").trim();
    if (!reqUserId || reqUserId !== String(payload?.u ?? "").trim()) {
      sendJsonError(req, res, 403, "FORBIDDEN", "Cross-user media access is not allowed");
      return;
    }

    const payloadSlotId = String(payload?.s ?? "").trim();
    if (!payloadSlotId) {
      sendJsonError(req, res, 403, "FORBIDDEN", "The media token has no valid slot binding");
      return;
    }
    // Cross-slot is allowed ONLY for a shared-read token (sh claim issued
    // after share-token validation) whose internal share is still active;
    // revoking the share immediately cuts media access. Everything else
    // cross-slot stays strictly 403.
    let sharedReadAllowed = false;
    // Account history: token owner allowed on the origin slot may stream
    // it while another slot is active (revoked/disabled stays 403).
    let ownerHistoryAllowed = false;
    if (req.user?.role !== "admin" && req.user?.slotId && String(req.user.slotId).trim() !== payloadSlotId) {
      if (typeof isSlotAllowedForUser === "function") {
        try { ownerHistoryAllowed = Boolean(await isSlotAllowedForUser(reqUserId, payloadSlotId)); } catch {}
      }
      if (ownerHistoryAllowed) {
        // fall through to asset/upstream serving below
      } else if (
        payload?.sh === 1 &&
        String(payload?.c ?? "").trim() &&
        typeof isInternallyShared === "function"
      ) {
        try {
          sharedReadAllowed = Boolean(
            await isInternallyShared(String(payload.c).trim(), payloadSlotId)
          );
        } catch {
          sharedReadAllowed = false;
        }
      }
      if (!sharedReadAllowed && !ownerHistoryAllowed) {
        sendJsonError(req, res, 403, "FORBIDDEN", "Cross-slot media access is not allowed");
        return;
      }
    } else if (payload?.sh === 1) {
      sharedReadAllowed = true;
    }

    const tokenSlotKind = inferSlotKindFromMediaId(payload?.mid, payload?.sk);
    const tokenTurnIndex =
      Number.isInteger(Number(payload?.ti)) && Number(payload.ti) >= 0 ? Number(payload.ti) : -1;
    const tokenItemIndex =
      Number.isInteger(Number(payload?.ii)) && Number(payload.ii) >= 0 ? Number(payload.ii) : -1;
    const tokenKindOrdinal =
      Number.isInteger(Number(payload?.ko)) && Number(payload.ko) >= 0 ? Number(payload.ko) : -1;

    // Server asset cache first: bytes persisted on first successful relay
    // (or at upload time) survive upstream URL expiry, server restarts,
    // logout, and device switches. Authorization: asset owner, admin, or
    // an active shared-read token for the same conversation.
    if (resolvedAssetStore && payload?.c) {
      try {
        let meta = payload?.mid
          ? resolvedAssetStore.findByMedia({
              cid: payload.c,
              mediaId: payload.mid,
              slotId: payloadSlotId,
              slotKind: tokenSlotKind,
            })
          : null;
        const fallbackOwner = String(payload?.ow || reqUserId || "").trim();
        if (!meta && tokenSlotKind === "userAttachment" && typeof resolvedAssetStore.findUserAttachment === "function") {
          const candidateByCoord = resolvedAssetStore.findUserAttachment({
            cid: payload.c,
            slotId: payloadSlotId,
            ownerUserId: fallbackOwner,
            turnIndex: tokenTurnIndex,
            itemIndex: tokenItemIndex,
            kindOrdinal: tokenKindOrdinal,
            kind: String(payload?.k || "").trim(),
            filename: String(payload?.fn || "").trim(),
            mediaId: String(payload?.mid || "").trim(),
            includeStubs: false,
            allowConversationWideSingleFallback: tokenTurnIndex < 0,
          });
          if (candidateByCoord && candidateByCoord.hasBytes !== false) {
            meta = candidateByCoord;
          }
        } else if (
          !meta &&
          tokenSlotKind === "media" &&
          tokenTurnIndex >= 0 &&
          typeof resolvedAssetStore.findGeneratedMedia === "function"
        ) {
          const candidateGen = resolvedAssetStore.findGeneratedMedia({
            cid: payload.c,
            slotId: payloadSlotId,
            ownerUserId: fallbackOwner,
            turnIndex: tokenTurnIndex,
            itemIndex: tokenItemIndex,
            kindOrdinal: tokenKindOrdinal,
            kind: String(payload?.k || "").trim(),
            mediaId: String(payload?.mid || "").trim(),
            includeStubs: false,
          });
          if (candidateGen && candidateGen.hasBytes !== false) {
            meta = candidateGen;
          }
        }
        if (meta && tokenSlotKind && !matchesSlotKind(meta, tokenSlotKind)) {
          meta = null;
        }
        if (meta) {
          const reqSlotId = String(req.user?.slotId ?? "").trim();
          const slotMatches = !meta.slotId || !reqSlotId || meta.slotId === reqSlotId;
          const authorized =
            (meta.ownerUserId === reqUserId && (slotMatches || sharedReadAllowed || ownerHistoryAllowed)) ||
            req.user?.role === "admin" ||
            (sharedReadAllowed && String(meta.cid || "").replace(/^c_/, "") === String(payload.c).replace(/^c_/, ""));
          if (authorized) {
            const buffer = resolvedAssetStore.readBuffer(meta);
            if (buffer) {
              serveUserAsset(req, res, meta, buffer, { download: isDownloadRequested(req) });
              return;
            }
          }
        }
      } catch {}
    }

    const targetUrl = String(payload?.url ?? "").trim();
    if (!isAllowedGoogleUrl(targetUrl)) {
      sendJsonError(req, res, 403, "FORBIDDEN", "Blocked by security policy: the media URL is not on the trusted Google HTTPS allowlist");
      return;
    }

    if (req.destroyed || res.destroyed || res.writableEnded) {
      return;
    }

    const controller = new AbortController();
    let upstream = null;
    let clientClosed = false;

    const abortUpstream = () => {
      if (clientClosed) return;
      clientClosed = true;
      if (!controller.signal.aborted) {
        controller.abort(new Error("CLIENT_DISCONNECTED"));
      }
      if (upstream) {
        try {
          upstream.abort();
        } catch {}
      }
    };

    const onReqAborted = () => abortUpstream();
    const onReqClose = () => {
      if (!req.complete) abortUpstream();
    };
    const onResClose = () => {
      if (!res.writableEnded) abortUpstream();
    };

    req.once("aborted", onReqAborted);
    req.once("close", onReqClose);
    res.once("close", onResClose);

    const cleanupListeners = () => {
      req.off("aborted", onReqAborted);
      req.off("close", onReqClose);
      res.off("close", onResClose);
    };

    let slotCtx = null;
    try {
      // Strictly concurrent read-only slot lookup: NEVER call slotCtx.enqueue().
      slotCtx = await getSlotContext(payloadSlotId, req);
      if (!slotCtx) {
        sendJsonError(req, res, 404, "NOT_FOUND", "The corresponding account slot was not found");
        return;
      }
      if (clientClosed || res.destroyed || res.writableEnded) return;

      const rawProxy =
        (typeof slotCtx.getProxyUrl === "function" ? slotCtx.getProxyUrl() : "") ||
        (typeof getDefaultProxyUrl === "function" ? getDefaultProxyUrl() : "") ||
        store.getConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL);
      const effectiveProxy = normalizeProxyUrl(rawProxy || DEFAULT_LOCAL_PROXY_URL);

      const cookieHeader =
        typeof slotCtx.getGoogleCookieHeader === "function"
          ? String((await slotCtx.getGoogleCookieHeader(targetUrl)) || "")
          : "";
      if (clientClosed || res.destroyed || res.writableEnded) return;

      const forwardHeaders = {
        referer: "https://gemini.google.com/",
      };
      if (cookieHeader) {
        forwardHeaders.cookie = cookieHeader;
      }
      for (const name of PASSTHROUGH_REQUEST_HEADERS) {
        const val = getHeaderSingle(req.headers, name);
        if (typeof val === "string" && val.trim() && !/[\r\n]/.test(val)) {
          forwardHeaders[name] = val.trim();
        }
      }

      let activeTargetUrl = targetUrl;
      const doStreamRequest = (headers, urlOverride = activeTargetUrl) =>
        streamRequest(
          urlOverride,
          {
            method,
            headers,
            timeoutMs: upstreamTimeoutMs,
            maxRedirects,
            isAllowedRedirectHost: (_nextHost, nextUrl) => isAllowedGoogleUrl(nextUrl.toString()),
            isSameSiteHost: (curHost, nextHost) => isSameGoogleSite(curHost, nextHost),
            signal: controller.signal,
          },
          effectiveProxy
        );
      let activeCookieHeader = cookieHeader;
      upstream = await doStreamRequest(forwardHeaders);
      // Instant-"expired" root cause: the ephemeral rd-gg upstream URL
      // refuses (403/404) when fetched with a stale cookie snapshot, long
      // before our 15-minute token expires. Retry the FETCH once with a
      // force-refreshed Google cookie header before reporting expiry, so
      // a just-generated link is usable immediately.
      if (
        (Number(upstream.status) === 403 || Number(upstream.status) === 404) &&
        typeof slotCtx.getGoogleCookieHeader === "function" &&
        !clientClosed
      ) {
        upstream.abort();
        const freshCookies = String(
          (await slotCtx.getGoogleCookieHeader(activeTargetUrl, { forceRefresh: true }).catch(() => "")) || ""
        );
        if (freshCookies) {
          activeCookieHeader = freshCookies;
          upstream = await doStreamRequest({ ...forwardHeaders, cookie: freshCookies });
        }
      }
      // FIFE =s0 fallback: if an upgraded lh*.googleusercontent.com/gg/...=s0
      // URL returns 400/403/404 and the token carries the raw fallback URL
      // (fb claim), retry once against the raw URL before giving up.
      const fallbackUrl = String(payload?.fb || "").trim();
      const postCookieStatus = Number(upstream.status || 0);
      if (
        (postCookieStatus === 400 || postCookieStatus === 403 || postCookieStatus === 404) &&
        fallbackUrl &&
        fallbackUrl !== activeTargetUrl &&
        isAllowedGoogleUrl(fallbackUrl) &&
        !clientClosed
      ) {
        upstream.abort();
        activeTargetUrl = fallbackUrl;
        const fbHeaders = { ...forwardHeaders };
        if (activeCookieHeader) fbHeaders.cookie = activeCookieHeader;
        upstream = await doStreamRequest(fbHeaders, activeTargetUrl);
      }

      if (clientClosed || res.destroyed || res.writableEnded) {
        upstream.abort();
        return;
      }

      const upStatus = Number(upstream.status || 0);
      const upContentType = String(getHeaderSingle(upstream.headers, "content-type") || "").toLowerCase();
      const upDisposition = String(getHeaderSingle(upstream.headers, "content-disposition") || "").toLowerCase();
      // A generated .html file legitimately returns 200 text/html; only a
      // login-wall HTML page (non-file kind, or file kind whose declared
      // type is not HTML and which is not an attachment) is auth expiry.
      const isGeneratedHtmlFile =
        payload?.k === "file" &&
        (String(payload?.ct || "").toLowerCase().includes("text/html") ||
          upDisposition.includes("attachment"));

      if (upStatus === 401 || (upStatus === 200 && upContentType.includes("text/html") && !isGeneratedHtmlFile)) {
        upstream.abort();
        try {
          slotCtx?.markAuthExpired?.("The linked Gemini account's sign-in has expired. Ask an administrator to verify it again.");
        } catch {}
        sendJsonError(req, res, 401, "SLOT_AUTH_EXPIRED", "The linked Gemini account's sign-in has expired. Ask an administrator to verify it again.");
        return;
      }
      const isEphemeralGoogleMediaUrl =
        /googleusercontent\.com\/(?:rd-gg(?:-dl)?|gg(?:-dl)?|rd-gg-film)\//i.test(targetUrl) ||
        /\b(?:contribution|drive)\.usercontent\.google\.com\b/i.test(targetUrl) ||
        (payload?.k === "file" &&
          /googleusercontent\.com\/(?:rd-gg-dl|gg-dl)\//i.test(targetUrl));
      if (upStatus === 403) {
        upstream.abort();
        if (isEphemeralGoogleMediaUrl) {
          sendJsonError(req, res, 410, "MEDIA_TOKEN_EXPIRED", "Media token expired. Fetching it again…");
        } else {
          sendJsonError(req, res, 403, "FORBIDDEN", "The upstream service refused access to this media resource");
        }
        return;
      }
      if (upStatus === 404) {
        upstream.abort();
        if (isEphemeralGoogleMediaUrl) {
          sendJsonError(req, res, 410, "MEDIA_TOKEN_EXPIRED", "Media token expired. Fetching it again…");
        } else {
          sendJsonError(req, res, 404, "NOT_FOUND", "This media resource does not exist or has been removed");
        }
        return;
      }
      if (upStatus === 410) {
        upstream.abort();
        sendJsonError(req, res, 410, "MEDIA_TOKEN_EXPIRED", "Media token expired. Fetching it again…");
        return;
      }
      if (upStatus === 429 || upStatus === 503) {
        upstream.abort();
        sendJsonError(req, res, 503, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.");
        return;
      }
      if (!STREAMABLE_UPSTREAM_STATUSES.has(upStatus)) {
        upstream.abort();
        sendJsonError(req, res, 502, "PROXY_10808_ERROR", `Upstream media returned an unexpected status (HTTP ${upStatus})`);
        return;
      }

      res.statusCode = upStatus;
      setSecurityHeaders(res);

      for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
        const val = getHeaderSingle(upstream.headers, name);
        if (val !== undefined && val !== null && String(val).trim() !== "") {
          res.setHeader(name, String(val));
        }
      }
      if (!res.getHeader("content-type") && upStatus !== 304) {
        res.setHeader("Content-Type", sanitizeMimeType(payload.ct, "application/octet-stream"));
      }
      // Generated files are ALWAYS attachments (never inline on the app
      // origin, so HTML/SVG/JS payloads cannot execute); security headers
      // (nosniff + private,no-store) were set above.
      if (payload?.k === "file" || isDownloadRequested(req)) {
        setSecurityHeaders(res);
        res.setHeader("Content-Disposition", buildContentDisposition(payload.fn, { attachment: true }));
      }

      if (method === "HEAD" || upStatus === 304) {
        upstream.abort();
        res.end();
        return;
      }

      if (typeof res.flushHeaders === "function") {
        res.flushHeaders();
      }

      // Tee into the server asset store on full 200 GET OR full-range 206 GET
      // (bytes 0-(total-1)/total — browsers send `Range: bytes=0-` for
      // <video>/<audio>, which previously prevented Veo/Lyria persistence).
      // For partial 206 responses (e.g. first chunk of a large video), kick off
      // a deduped background non-Range fetch so the full media lands in
      // UserAssetStore for 30 days.
      const hasRangeHeader = Boolean(getHeaderSingle(req.headers, "range"));
      const contentRangeHeader = String(getHeaderSingle(upstream.headers, "content-range") || "").trim();
      const crMatch = contentRangeHeader.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
      const crStart = crMatch ? Number(crMatch[1]) : -1;
      const crEnd = crMatch ? Number(crMatch[2]) : -1;
      const crTotal = crMatch && crMatch[3] !== "*" ? Number(crMatch[3]) : null;
      const isComplete206 = Boolean(
        upStatus === 206 &&
          crMatch &&
          crStart === 0 &&
          crTotal !== null &&
          crTotal > 0 &&
          crEnd === crTotal - 1 &&
          resolvedAssetStore &&
          crTotal <= resolvedAssetStore.maxFileBytes
      );
      const teeEligible = Boolean(
        resolvedAssetStore &&
          method === "GET" &&
          payload?.c &&
          payload?.mid &&
          ((upStatus === 200 && !hasRangeHeader) || isComplete206)
      );
      const persistBufferToAssetStore = (buffer, mimeHeader) => {
        if (!resolvedAssetStore || !Buffer.isBuffer(buffer) || buffer.length === 0) return;
        try {
          const existingStub = resolvedAssetStore.findStubByMedia?.({
            cid: String(payload.c || ""),
            mediaId: String(payload.mid || ""),
            slotId: payloadSlotId,
            slotKind: tokenSlotKind,
          });
          const persistSlotKind = tokenSlotKind || existingStub?.slotKind || "media";
          const persistSource =
            persistSlotKind === "userAttachment"
              ? "upload"
              : existingStub?.source || (persistSlotKind === "generatedFile" ? "generated-file" : "generated-media");
          resolvedAssetStore.put({
            ...(existingStub?.assetId ? { assetId: existingStub.assetId } : {}),
            ownerUserId: String(payload.ow || payload.u || "").trim(),
            slotId: payloadSlotId,
            cid: String(payload.c || ""),
            turnIndex: tokenTurnIndex,
            itemIndex: tokenItemIndex,
            kindOrdinal: tokenKindOrdinal,
            slotKind: persistSlotKind,
            mediaId: String(payload.mid || ""),
            filename: payload.fn || "media.bin",
            mimeType: sanitizeMimeType(mimeHeader || payload.ct, "application/octet-stream"),
            kind: payload.k || "image",
            source: persistSource,
            buffer,
          });
        } catch {}
      };
      if (
        !teeEligible &&
        upStatus === 206 &&
        method === "GET" &&
        resolvedAssetStore &&
        payload?.c &&
        payload?.mid &&
        (crTotal === null || crTotal <= resolvedAssetStore.maxFileBytes) &&
        !resolvedAssetStore.findByMedia({
          cid: payload.c,
          mediaId: payload.mid,
          slotId: payloadSlotId,
          slotKind: tokenSlotKind,
        })
      ) {
        const bgKey = `${payloadSlotId}|${payload.c}|${payload.mid}`;
        if (!bgRangePersistInFlight.has(bgKey)) {
          bgRangePersistInFlight.add(bgKey);
          void (async () => {
            let bgUpstream = null;
            try {
              const bgHeaders = { referer: "https://gemini.google.com/" };
              if (activeCookieHeader) bgHeaders.cookie = activeCookieHeader;
              bgUpstream = await streamRequest(
                activeTargetUrl,
                {
                  method: "GET",
                  headers: bgHeaders,
                  timeoutMs: upstreamTimeoutMs,
                  maxRedirects,
                  isAllowedRedirectHost: (_nextHost, nextUrl) => isAllowedGoogleUrl(nextUrl.toString()),
                  isSameSiteHost: (curHost, nextHost) => isSameGoogleSite(curHost, nextHost),
                },
                effectiveProxy
              );
              if (Number(bgUpstream?.status) !== 200) return;
              const bgCt = String(getHeaderSingle(bgUpstream.headers, "content-type") || "").toLowerCase();
              if (bgCt.includes("text/html") && !isGeneratedHtmlFile) return;
              const bgChunks = [];
              let bgTotal = 0;
              for await (const chunk of bgUpstream.stream) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                bgTotal += buf.length;
                if (bgTotal > resolvedAssetStore.maxFileBytes) {
                  bgUpstream.abort?.();
                  return;
                }
                bgChunks.push(buf);
              }
              if (bgTotal > 0) {
                persistBufferToAssetStore(Buffer.concat(bgChunks, bgTotal), bgCt);
              }
            } catch {
              // Best-effort background persistence for partial 206 streams.
            } finally {
              try { bgUpstream?.abort?.(); } catch {}
              bgRangePersistInFlight.delete(bgKey);
            }
          })().catch(() => {});
        }
      }
      const teeChunks = [];
      let teeBytes = 0;
      let teeOverflow = false;
      const tee = teeEligible
        ? new Transform({
            transform(chunk, _encoding, callback) {
              if (!teeOverflow) {
                teeBytes += chunk.length;
                if (teeBytes > resolvedAssetStore.maxFileBytes) {
                  teeOverflow = true;
                  teeChunks.length = 0;
                } else {
                  teeChunks.push(Buffer.from(chunk));
                }
              }
              callback(null, chunk);
            },
          })
        : null;
      const persistTee = () => {
        if (!tee || teeOverflow || teeBytes === 0) return;
        persistBufferToAssetStore(
          Buffer.concat(teeChunks, teeBytes),
          getHeaderSingle(upstream.headers, "content-type")
        );
      };

      // Body idle watchdog: upstreamTimeoutMs only covers response headers, so
      // a stalled body would otherwise hang the client (and the socket) until
      // the client gives up. Abort if no bytes arrive for bodyIdleTimeoutMs.
      const idleMs = Number(bodyIdleTimeoutMs);
      if (Number.isFinite(idleMs) && idleMs > 0) {
        let idleTimer = null;
        const armIdleTimer = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            const err = createRelayError(504, "UPSTREAM_TIMEOUT", "The media stream stalled. Tap to retry in place.");
            try {
              upstream.abort();
            } catch {}
            idleGuard.destroy(err);
          }, idleMs);
          // No unref: the watchdog must fire even if nothing else keeps the
          // event loop alive; it is always cleared when the pipeline ends.
        };
        const idleGuard = new Transform({
          transform(chunk, _encoding, callback) {
            armIdleTimer();
            callback(null, chunk);
          },
        });
        armIdleTimer();
        try {
          if (tee) await pipeline(upstream.stream, idleGuard, tee, res);
          else await pipeline(upstream.stream, idleGuard, res);
          persistTee();
        } finally {
          if (idleTimer) clearTimeout(idleTimer);
        }
      } else {
        if (tee) await pipeline(upstream.stream, tee, res);
        else await pipeline(upstream.stream, res);
        persistTee();
      }
    } catch (err) {
      if (upstream) {
        try {
          upstream.abort();
        } catch {}
      }
      if (clientClosed || isAbortLikeError(err)) {
        if (res.headersSent && !res.destroyed && !res.writableEnded) {
          try {
            res.destroy();
          } catch {}
        }
        return;
      }
      const mapped = classifyMediaUpstreamError(err);
      if (mapped.code === "SLOT_AUTH_EXPIRED") {
        try {
          slotCtx?.markAuthExpired?.(mapped.message || "The linked Gemini account's sign-in has expired. Ask an administrator to verify it again.");
        } catch {}
      }
      if (!res.headersSent) {
        sendJsonError(req, res, mapped.status, mapped.code, mapped.message);
      } else if (!res.destroyed && !res.writableEnded) {
        try {
          res.destroy();
        } catch {}
      }
    } finally {
      cleanupListeners();
    }
  }

  async function handleMediaRequest(req, res) {
    setSecurityHeaders(res);
    const token = String(req.params?.token ?? "").trim();
    if (!token) {
      sendJsonError(req, res, 403, "FORBIDDEN", "Missing media access token");
      return;
    }

    let payload;
    try {
      payload = verifyMediaToken(token, resolveVerificationOptions());
    } catch (err) {
      const mapped = classifyMediaUpstreamError(err);
      if (mapped.code === "MEDIA_TOKEN_EXPIRED") {
        // The token payload (cid/mediaId) is not recoverable here, so renewal
        // must go through POST /api/gemini/media/refresh; signal that plainly
        // instead of leaving the client with a bare broken media element.
        try {
          res.setHeader("X-Media-Token-Expired", "1");
        } catch {}
      }
      logMediaOutcome(req, null, mapped.status, Date.now());
      sendJsonError(req, res, mapped.status, mapped.code, mapped.message);
      return;
    }

    await streamMediaToResponse(req, res, payload);
  }

  async function handleLegacyImageRequest(req, res) {
    setSecurityHeaders(res);
    const reqUserId = String(req.user?.id ?? "").trim();
    if (!reqUserId) {
      sendJsonError(req, res, 403, "FORBIDDEN", "Unauthenticated media access request");
      return;
    }

    const imgId = String(req.params?.imgId ?? "").trim();
    if (!imgId) {
      sendJsonError(req, res, 404, "NOT_FOUND", "Invalid image identifier");
      return;
    }

    let payload = null;
    try {
      if (typeof resolveLegacyImage === "function") {
        const resolved = await resolveLegacyImage(imgId, req);
        if (typeof resolved === "string" && resolved.trim()) {
          payload = verifyMediaToken(resolved.trim(), resolveVerificationOptions());
        } else if (resolved && typeof resolved === "object") {
          if (typeof resolved.token === "string" && resolved.token.trim()) {
            payload = verifyMediaToken(resolved.token.trim(), resolveVerificationOptions());
          } else if (typeof resolved.url === "string" && resolved.url.trim()) {
            const ownerUserId = String(resolved.u ?? resolved.userId ?? reqUserId).trim();
            const ownerSlotId = String(resolved.s ?? resolved.slotId ?? req.user?.slotId ?? "").trim();
            if (!ownerSlotId) {
              throw createRelayError(403, "FORBIDDEN", "The image resource has no valid slot binding");
            }
            if (!isAllowedGoogleUrl(resolved.url)) {
              throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the image URL is not on the trusted Google HTTPS allowlist");
            }
            payload = {
              u: ownerUserId,
              s: ownerSlotId,
              url: resolved.url.trim(),
              k: "image",
              fn: sanitizeMediaFilename(resolved.fn ?? resolved.filename, "gemini-image.bin"),
              ct: sanitizeMimeType(resolved.ct ?? resolved.mimeType, "image/png"),
              exp: Date.now() + 60_000,
            };
          }
        }
      }

      if (!payload) {
        try {
          payload = verifyMediaToken(imgId, resolveVerificationOptions());
        } catch (tokenErr) {
          if (tokenErr?.code === "MEDIA_TOKEN_EXPIRED") {
            throw tokenErr;
          }
          payload = null;
        }
      }
    } catch (err) {
      const mapped = classifyMediaUpstreamError(err);
      sendJsonError(req, res, mapped.status, mapped.code, mapped.message);
      return;
    }

    if (!payload) {
      sendJsonError(req, res, 404, "NOT_FOUND", "The corresponding image was not found. Refresh the conversation and try again.");
      return;
    }

    await streamMediaToResponse(req, res, payload);
  }

  function registerMediaRoutes(app, ...middlewares) {
    app.get("/api/gemini/media/:token", ...middlewares, handleMediaRequest);
    app.head("/api/gemini/media/:token", ...middlewares, handleMediaRequest);
    app.get("/api/gemini/images/:imgId/png", ...middlewares, handleLegacyImageRequest);
    app.head("/api/gemini/images/:imgId/png", ...middlewares, handleLegacyImageRequest);
  }

  return {
    streamMediaToResponse,
    handleMediaRequest,
    handleLegacyImageRequest,
    registerMediaRoutes,
  };
}
