/**
 * Streaming frontend API and SSE client (M07 Frontend-Core).
 * - Wraps all REST requests and the SSE stream reader (with AbortController and idle-timeout guards).
 * - Hard safety constraint: mutating non-GET SSE (chat/stream, edit, regenerate, modify, canvas/sync,
 *   research/approve, images/generate) must never auto-replay write requests; only read-only GET SSE (login/stream, chat/stream resume)
 *   may reconnect with exponential backoff after transient drops, with a gentle user-facing message.
 * - Pure binary streaming upload (POST /api/gemini/upload/stream and DELETE /api/gemini/upload/:uploadId),
 *   with real upload progress and a 2 GiB cap; no inline base64 or external Worker uploads.
 * - Media 410 MEDIA_TOKEN_EXPIRED silent-refresh recovery; concurrent requests coalesce and each round retries at most once.
 * - The 8 enumerated error codes are translated per role (user / admin) with credentials redacted.
 */

import { ERROR_CODES, UI_COPY, formatUploadProgress } from "./ui-copy.js";

export const API_ERROR_CODES = ERROR_CODES;
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const VALID_MODIFY_STYLES = Object.freeze([
  "shorter",
  "longer",
  "simpler",
  "casual",
  "professional",
]);
export const VALID_FEEDBACK_RATINGS = Object.freeze(["up", "down", "none"]);
export const VALID_SHARE_MODES = Object.freeze(["internal_link", "upstream_public"]);
export const VALID_RESEARCH_ACTIONS = Object.freeze(["start", "edit", "cancel"]);
export const VALID_ACTION_DECISIONS = Object.freeze(["allow", "deny"]);
export const MUTATING_SSE_METHODS = Object.freeze(["POST", "PUT", "PATCH", "DELETE"]);

const ERROR_CODE_SET = new Set(ERROR_CODES);
const VALID_UPLOAD_ID_RE = /^[a-zA-Z0-9._-]{4,128}$/;
const FORBIDDEN_RELAY_CONFIG_KEYS = new Set([
  "relay_secret",
  "relaySecret",
  "secret",
  "deployCommand",
  "deploy_command",
]);

export class ApiError extends Error {
  constructor(message, {
    status = 0,
    code = "UPSTREAM_BUSY",
    userMessage = "",
    adminDetail = "",
    rawMessage = "",
    authScope = "",
    reason = "",
    retriable = true,
    cancelled = false,
    cause = null,
  } = {}) {
    super(message || userMessage || UI_COPY.feedback.serviceUnavailable);
    this.name = "ApiError";
    this.status = Number.isFinite(Number(status)) ? Number(status) : 0;
    this.code = ERROR_CODE_SET.has(code) ? code : normalizeErrorCode({ status, code, message });
    this.userMessage = userMessage || this.message;
    this.adminDetail = adminDetail || "";
    this.rawMessage = rawMessage || message || "";
    this.authScope = String(authScope || "");
    this.reason = String(reason || "");
    this.retriable = Boolean(retriable);
    this.cancelled = Boolean(cancelled);
    if (cause !== null && cause !== undefined) {
      this.cause = cause;
    }
  }
}

export function normalizeErrorCode({ status = 0, code = "", message = "", context = "" } = {}) {
  const upperCode = String(code ?? "").trim().toUpperCase();
  if (ERROR_CODE_SET.has(upperCode)) {
    return upperCode;
  }

  const httpStatus = Number(status) || 0;
  const msg = String(message ?? "").toLowerCase();

  if (httpStatus === 410 || msg.includes("media_token_expired") || msg.includes("token expired")) {
    return "MEDIA_TOKEN_EXPIRED";
  }
  if (httpStatus === 401 || msg.includes("slot_auth_expired") || msg.includes("unauthorized")) {
    return "SLOT_AUTH_EXPIRED";
  }
  if (httpStatus === 403 || msg.includes("forbidden")) {
    return "FORBIDDEN";
  }
  if (httpStatus === 404 || msg.includes("not_found")) {
    return "NOT_FOUND";
  }
  if (
    httpStatus === 413 ||
    httpStatus === 415 ||
    msg.includes("unsupported_file") ||
    msg.includes("payload too large") ||
    (context === "upload" && httpStatus === 400)
  ) {
    return "UNSUPPORTED_FILE";
  }
  if (
    httpStatus === 504 ||
    httpStatus === 408 ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("etimedout")
  ) {
    return "UPSTREAM_TIMEOUT";
  }
  if (
    httpStatus === 502 ||
    msg.includes("10808") ||
    msg.includes("socks5") ||
    msg.includes("econnrefused") ||
    msg.includes("proxy")
  ) {
    return "PROXY_10808_ERROR";
  }
  if (httpStatus === 429 || httpStatus === 503 || httpStatus === 409 || msg.includes("busy")) {
    return "UPSTREAM_BUSY";
  }
  if (httpStatus === 0 && (msg.includes("failed to fetch") || msg.includes("network"))) {
    return "PROXY_10808_ERROR";
  }
  return "UPSTREAM_BUSY";
}

export function redactDiagnosticText(raw) {
  let text = String(raw ?? "").trim();
  if (!text) return "";
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  text = text.replace(/g_session=[^;\s"'&]+/gi, "g_session=[REDACTED]");
  text = text.replace(
    /(\b(?:cookie|set-cookie|authorization|x-relay-secret|relay_secret|relaySecret|password|passwd|secret|api[_-]?key|access[_-]?key|token)\s*[:=]\s*)([^\s,;'"}\]]+)/gi,
    "$1[REDACTED]",
  );
  text = text.replace(/\bcfat_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]");
  text = text.replace(/\b[a-f0-9]{48,}\b/gi, "[REDACTED_HEX]");
  if (text.length > 360) {
    text = `${text.slice(0, 360)}…`;
  }
  return text;
}

export function translateError(error, { role = "user", context = "" } = {}) {
  const isAdmin = role === "admin";
  let status = 0;
  let rawCode = "";
  let rawMessage = "";

  if (error instanceof ApiError) {
    status = error.status;
    rawCode = error.code;
    rawMessage = error.adminDetail || error.rawMessage || error.message;
  } else if (error && typeof error === "object") {
    status = Number(error.status ?? error.httpStatus ?? 0) || 0;
    rawCode = String(error.code ?? "");
    rawMessage = String(error.error ?? error.message ?? "");
  } else if (typeof error === "string") {
    rawMessage = error;
  }

  const code = normalizeErrorCode({ status, code: rawCode, message: rawMessage, context });

  let message = UI_COPY.feedback.serviceUnavailable;
  let showRetry = true;

  if (code === "ATTACHMENT_EXPIRED") {
    const clean = redactDiagnosticText(rawMessage);
    message =
      clean && clean.length <= 240 && !/\[REDACTED|stack|syntaxerror|typeerror|<[a-z!/]/i.test(clean)
        ? clean
        : UI_COPY.feedback.attachmentExpired;
    showRetry = false;
  } else if (context === "media_exhausted") {
    message = UI_COPY.feedback.mediaLoadFailed;
    showRetry = true;
  } else if (context === "auth_login") {
    const cleanAuthMsg = redactDiagnosticText(rawMessage);
    if (status === 401) {
      message = "Incorrect username or password. Please try again.";
      showRetry = false;
    } else if (
      (status === 400 || status === 403 || status === 429) &&
      cleanAuthMsg &&
      cleanAuthMsg.length <= 140 &&
      !/\[REDACTED|stack|syntaxerror|typeerror|<[a-z!/]/i.test(cleanAuthMsg)
    ) {
      message = cleanAuthMsg;
      showRetry = false;
    } else if (status === 429) {
      message = "Too many sign-in attempts. Please try again in 15 minutes.";
      showRetry = false;
    } else if (status === 403) {
      message = "This account has been disabled by an administrator or is not allowed to sign in.";
      showRetry = false;
    } else {
      message = UI_COPY.feedback.serviceUnavailable;
      showRetry = true;
    }
  } else if (context === "auth_slot") {
    const cleanSlotMsg = redactDiagnosticText(rawMessage);
    if (
      (status === 400 || status === 403 || status === 429 || status === 503) &&
      cleanSlotMsg &&
      cleanSlotMsg.length <= 160 &&
      !/\[REDACTED|stack|syntaxerror|typeerror|<[a-z!/]/i.test(cleanSlotMsg)
    ) {
      message = cleanSlotMsg;
      showRetry = status === 503;
    } else if (status === 403) {
      message = "This workspace is currently unavailable.";
      showRetry = false;
    } else if (status === 503) {
      message = "The node hosting this workspace is currently offline.";
      showRetry = true;
    } else {
      message = UI_COPY.feedback.serviceUnavailable;
      showRetry = true;
    }
  } else {
    switch (code) {
      case "SLOT_SELECTION_REQUIRED": {
        const reason = String(error?.reason ?? "").trim().toLowerCase();
        message =
          reason === "revoked"
            ? UI_COPY.feedback.slotSelectionRevoked
            : UI_COPY.feedback.slotSelectionRequired;
        showRetry = false;
        break;
      }
      case "PROXY_10808_ERROR":
        message = isAdmin
          ? UI_COPY.admin.proxy10808Abnormal
          : UI_COPY.feedback.serviceUnavailable;
        showRetry = true;
        break;
      case "SLOT_AUTH_EXPIRED":
        message = UI_COPY.feedback.slotAuthExpired;
        showRetry = false;
        break;
      case "MEDIA_TOKEN_EXPIRED":
        message = UI_COPY.feedback.mediaRefreshing;
        showRetry = false;
        break;
      case "UPSTREAM_TIMEOUT":
        message = UI_COPY.feedback.responseTimeout;
        showRetry = true;
        break;
      case "UPSTREAM_BUSY":
        message = UI_COPY.feedback.upstreamBusy;
        showRetry = true;
        break;
      case "TOOL_ACTIVATION_FAILED":
      case "TASK_TOGGLE_UNVERIFIED":
      case "ATTACHMENT_EXPIRED":
      case "CAPTCHA_REQUIRED":
      case "QUOTA_EXHAUSTED":
      case "SLOT_QUOTA_EXHAUSTED": {
        // Actionable server copy (which tool, re-upload, verify, quota
        // reset) must reach non-admins instead of a generic failure.
        const clean = redactDiagnosticText(rawMessage);
        message =
          clean && clean.length <= 240 && !/\[REDACTED|stack|syntaxerror|typeerror|<[a-z!/]/i.test(clean)
            ? clean
            : UI_COPY.feedback.serviceUnavailable;
        const reason = String(error?.reason ?? "").trim().toLowerCase();
        const nonRetriableTask =
          code === "TASK_TOGGLE_UNVERIFIED" &&
          (error?.showRetry === false ||
            reason === "task_toggle_chat_only" ||
            reason === "task_toggle_disabled" ||
            reason === "task_settings_off");
        showRetry = code !== "QUOTA_EXHAUSTED" && !nonRetriableTask;
        break;
      }
      case "UNSUPPORTED_FILE": {
        const clean = redactDiagnosticText(rawMessage);
        if (
          status === 400 &&
          clean &&
          clean.length <= 200 &&
          !/\[REDACTED|stack|syntaxerror|typeerror|<[a-z!/]/i.test(clean) &&
          /up to \d+ files|per message|empty file|direct-upload/i.test(clean)
        ) {
          message = clean;
        } else {
          message = UI_COPY.feedback.unsupportedFile;
        }
        showRetry = false;
        break;
      }
      case "FORBIDDEN":
        message = context === "media"
          ? UI_COPY.feedback.mediaLoadFailed
          : UI_COPY.feedback.actionRollback;
        showRetry = context === "mutation" || context === "media";
        break;
      case "NOT_FOUND":
        message = context === "mutation"
          ? UI_COPY.feedback.actionRollback
          : UI_COPY.feedback.mediaLoadFailed;
        showRetry = true;
        break;
      default:
        message = context === "mutation"
          ? UI_COPY.feedback.actionRollback
          : UI_COPY.feedback.serviceUnavailable;
        showRetry = true;
        break;
    }
  }

  if (!isAdmin) {
    return {
      code,
      status,
      message,
      showRetry,
      isAdminDetailVisible: false,
      detail: "",
    };
  }

  const safeDetail = redactDiagnosticText(rawMessage);
  const statusTag = status > 0 ? ` HTTP ${status}` : "";
  const detail = safeDetail ? `[${code}${statusTag}] ${safeDetail}` : `[${code}${statusTag}]`;

  return {
    code,
    status,
    message,
    showRetry,
    isAdminDetailVisible: true,
    detail,
  };
}

function generateUuidLike() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const part = () => Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${part()}-${part()}`;
}

export function generateUploadId() {
  return `upl_${generateUuidLike()}`;
}

/**
 * Stable media descriptor for /media/refresh: coordinates let the server
 * match the exact fresh candidate even when its RAM registry is cold
 * (restart / local-cache hit) and many media items share the conversation.
 */
export function buildMediaDescriptor(item = {}) {
  const mediaId = String(item?.mediaId || item?.fileId || "").trim();
  if (!mediaId) return null;
  const kind = String(item?.kind || "").trim().toLowerCase();
  const turnIndex = Number(item?.turnIndex);
  const itemIndex = Number(item?.itemIndex);
  const rawKindOrdinal = item?.kindOrdinal;
  const kindOrdinal =
    rawKindOrdinal !== undefined && rawKindOrdinal !== null && rawKindOrdinal !== ""
      ? Number(rawKindOrdinal)
      : -1;
  const resolvedSlotKind = String(
    item?.slotKind ||
      (item?.isUserAttachment
        ? "userAttachment"
        : /^(?:upl|att)_/i.test(mediaId)
          ? "userAttachment"
          : /^(?:gf|gfile)_/i.test(mediaId)
            ? "generatedFile"
            : /^med_/i.test(mediaId)
              ? "media"
              : "")
  ).trim();
  return {
    mediaId,
    ...( ["image", "video", "audio", "file"].includes(kind) ? { kind } : {}),
    ...(Number.isInteger(turnIndex) && turnIndex >= 0 ? { turnIndex } : {}),
    ...(Number.isInteger(itemIndex) && itemIndex >= 0 ? { itemIndex } : {}),
    ...(Number.isInteger(kindOrdinal) && kindOrdinal >= 0 ? { kindOrdinal } : {}),
    ...(resolvedSlotKind ? { slotKind: resolvedSlotKind } : {}),
    ...(item?.filename || item?.name
      ? { filename: String(item.filename || item.name).slice(0, 240) }
      : {}),
  };
}

export function generateRequestId() {
  return `req_${generateUuidLike()}`;
}

export function buildMediaDownloadUrl(streamUrl) {
  const raw = String(streamUrl ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw, "https://gemini.local");
    parsed.searchParams.set("download", "1");
    if (/^https?:\/\//i.test(raw)) {
      return parsed.toString();
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const sep = raw.includes("?") ? "&" : "?";
    return `${raw}${sep}download=1`;
  }
}

export class SseStreamParser {
  constructor() {
    this._decoder = new TextDecoder("utf-8", { fatal: false });
    this._buffer = "";
    this._eventName = "";
    this._dataLines = [];
    this._lastEventId = "";
    this._retryMs = null;
  }

  reset() {
    this._decoder = new TextDecoder("utf-8", { fatal: false });
    this._buffer = "";
    this._eventName = "";
    this._dataLines = [];
    this._lastEventId = "";
    this._retryMs = null;
  }

  push(chunk) {
    if (chunk === null || chunk === undefined) return [];
    const text =
      typeof chunk === "string"
        ? chunk
        : this._decoder.decode(chunk, { stream: true });
    if (!text) return [];
    this._buffer += text;
    return this._consumeLines(false);
  }

  flush() {
    const tail = this._decoder.decode();
    if (tail) this._buffer += tail;
    const events = this._consumeLines(true);
    const trailing = this._dispatchFrame();
    if (trailing) events.push(trailing);
    return events;
  }

  _consumeLines(flushAll) {
    const events = [];
    let start = 0;
    const buf = this._buffer;
    const len = buf.length;

    for (let i = 0; i < len; i += 1) {
      const ch = buf[i];
      if (ch === "\n" || ch === "\r") {
        const line = buf.slice(start, i);
        if (ch === "\r" && i + 1 < len && buf[i + 1] === "\n") {
          i += 1;
        }
        start = i + 1;
        const frame = this._processLine(line);
        if (frame) events.push(frame);
      }
    }

    this._buffer = buf.slice(start);
    if (flushAll && this._buffer.length > 0) {
      const line = this._buffer;
      this._buffer = "";
      const frame = this._processLine(line);
      if (frame) events.push(frame);
    }
    return events;
  }

  _processLine(line) {
    if (line === "") {
      return this._dispatchFrame();
    }
    if (line.startsWith(":")) {
      return null;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") {
      this._eventName = value;
    } else if (field === "data") {
      this._dataLines.push(value);
    } else if (field === "id") {
      if (!value.includes("\0")) this._lastEventId = value;
    } else if (field === "retry") {
      if (/^\d+$/.test(value)) {
        this._retryMs = Number(value);
      }
    }
    return null;
  }

  _dispatchFrame() {
    if (this._dataLines.length === 0 && !this._eventName) {
      return null;
    }
    const eventName = this._eventName || "message";
    const rawData = this._dataLines.join("\n");
    this._eventName = "";
    this._dataLines = [];

    let data = rawData;
    if (rawData) {
      try {
        data = JSON.parse(rawData);
      } catch {
        data = rawData;
      }
    }

    return {
      event: eventName,
      data,
      rawData,
      id: this._lastEventId,
      retry: this._retryMs,
    };
  }
}

function defaultAbortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Cancelled");
      err.name = "AbortError";
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, Number(ms) || 0));
    timer.unref?.();

    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      const err = new Error("Cancelled");
      err.name = "AbortError";
      reject(err);
    };

    function cleanup() {
      signal?.removeEventListener?.("abort", onAbort);
    }

    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function isAbortLikeError(err) {
  if (!err) return false;
  return (
    err.name === "AbortError" ||
    err.code === "ABORT_ERR" ||
    err.code === "ABORTED" ||
    err.cancelled === true ||
    err.isAbort === true
  );
}

function buildQuery(params = {}) {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    usp.set(k, String(v));
  }
  const qs = usp.toString();
  return qs ? `?${qs}` : "";
}

function extractRefreshedMediaItem(payload, mediaId) {
  if (!payload || typeof payload !== "object") return null;
  const targetId = String(mediaId ?? "").trim();

  if (payload.items && !Array.isArray(payload.items) && typeof payload.items === "object") {
    const direct = payload.items[targetId];
    if (direct && typeof direct === "object") return direct;
    if (typeof direct === "string") return { mediaId: targetId, streamUrl: direct };
  }

  if (payload.refreshed && !Array.isArray(payload.refreshed) && typeof payload.refreshed === "object") {
    const direct = payload.refreshed[targetId];
    if (direct && typeof direct === "object") return direct;
    if (typeof direct === "string") return { mediaId: targetId, streamUrl: direct };
  }

  const arrays = [payload.items, payload.media, payload.refreshed];
  for (const arr of arrays) {
    if (Array.isArray(arr)) {
      const hit = arr.find((item) => item && String(item.mediaId ?? item.id ?? "") === targetId);
      if (hit) return hit;
    }
  }

  if (typeof payload.streamUrl === "string" && payload.streamUrl) {
    return {
      mediaId: targetId,
      streamUrl: payload.streamUrl,
      posterUrl: payload.posterUrl ?? "",
    };
  }
  return null;
}

function assertEnumValue(value, allowedList, label) {
  const str = String(value ?? "").trim();
  if (!allowedList.includes(str)) {
    throw new ApiError(UI_COPY.feedback.actionRollback, {
      status: 400,
      code: "FORBIDDEN",
      userMessage: UI_COPY.feedback.actionRollback,
      adminDetail: `Invalid ${label} enum value: ${str}`,
      retriable: false,
    });
  }
  return str;
}

function createCombinedController(externalSignal) {
  const controller = new AbortController();
  const onExternalAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(externalSignal.reason);
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener?.("abort", onExternalAbort, { once: true });
    }
  }
  return {
    controller,
    cleanup: () => {
      externalSignal?.removeEventListener?.("abort", onExternalAbort);
    },
  };
}

function inferBinarySize(file, explicitSize) {
  if (explicitSize !== undefined && explicitSize !== null && explicitSize !== "") {
    return Number(explicitSize);
  }
  if (!file) return NaN;
  if (typeof file.size === "number") return file.size;
  if (typeof file.byteLength === "number") return file.byteLength;
  if (file.buffer && typeof file.buffer.byteLength === "number") return file.byteLength;
  return NaN;
}

function toUint8ArrayIfBuffered(file) {
  if (file instanceof Uint8Array) return file;
  if (ArrayBuffer.isView(file)) {
    return new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
  }
  if (file instanceof ArrayBuffer) {
    return new Uint8Array(file);
  }
  return null;
}

export function createApiClient({
  baseUrl = "",
  fetchImpl = globalThis.fetch?.bind(globalThis),
  xhrFactory = null,
  sendBeaconImpl = null,
  getRole = () => "user",
  onUnauthorized = null,
  onUpstreamSlotExpired = null,
  onSlotSelectionRequired = null,
  onMediaRefreshing = null,
  onNodeCooling = null,
  sleepImpl = null,
} = {}) {
  const normalizedBase = String(baseUrl ?? "").replace(/\/+$/, "");
  const pendingMediaRefreshes = new Map();
  let coolingNotified=false;let gatewayMode=false;
  function checkNodeCooling(response,path){try{if(gatewayMode&&String(path||"").includes("/api/")&&response?.headers?.get?.("x-opengemini-app")!=="1"){const err=new ApiError("旧机冷却中请稍后再登录",{status:503,code:"NODE_COOLING",userMessage:"旧机冷却中请稍后再登录",retriable:true});if(!coolingNotified){coolingNotified=true;try{onNodeCooling?.(err);}catch{}}return err;}}catch{}return null;}
  // Every in-flight request/stream/upload registers its AbortController so
  // logout / account switch can sever them all at once; nothing from the
  // previous account may complete into the next account's UI.
  const trackedControllers = new Set();

  function trackController(controller) {
    if (controller) trackedControllers.add(controller);
    return controller;
  }

  function untrackController(controller) {
    if (controller) trackedControllers.delete(controller);
  }

  /**
   * Abort all tracked in-flight work and drop deduped media refreshes.
   * Callers that still need the network afterwards (e.g. the logout POST
   * itself) simply issue a fresh request after resetting.
   */
  function resetSessionState(reason = "SESSION_RESET") {
    const controllers = Array.from(trackedControllers);
    trackedControllers.clear();
    let aborted = 0;
    for (const controller of controllers) {
      try {
        if (!controller.signal.aborted) {
          controller.abort(new Error(String(reason || "SESSION_RESET")));
          aborted += 1;
        }
      } catch {}
    }
    const droppedRefreshes = pendingMediaRefreshes.size;
    pendingMediaRefreshes.clear();
    return { aborted, droppedRefreshes };
  }

  function resolveUrl(path) {
    const p = String(path ?? "");
    if (/^https?:\/\//i.test(p)) return p;
    return `${normalizedBase}${p.startsWith("/") ? p : `/${p}`}`;
  }

  function resolveFetch() {
    const fn = fetchImpl || globalThis.fetch?.bind(globalThis);
    if (typeof fn !== "function") {
      throw new ApiError(UI_COPY.feedback.serviceUnavailable, {
        status: 0,
        code: "PROXY_10808_ERROR",
        userMessage: UI_COPY.feedback.serviceUnavailable,
        adminDetail: "No fetch implementation in this environment",
      });
    }
    return fn;
  }

  function resolveSleep() {
    return typeof sleepImpl === "function" ? sleepImpl : defaultAbortableSleep;
  }

  function resolveAuthScope({ status = 0, payload = null, rawText = "", path = "" } = {}) {
    if (Number(status) !== 401) return "";
    const explicit = payload && typeof payload === "object" ? String(payload.authScope ?? "").trim().toLowerCase() : "";
    if (explicit === "site" || explicit === "upstream_slot") {
      return explicit;
    }
    const cleanPath = String(path ?? "");
    if (/\/api\/auth\/(?:login|logout)\b/i.test(cleanPath)) {
      return "auth_credentials";
    }
    const rawMsg =
      payload && typeof payload === "object"
        ? String(payload.error ?? payload.message ?? rawText ?? "")
        : String(rawText ?? "");
    if (/^(?:not signed in|not logged in|unauthorized|session expired|your session has expired|未登录|登录状态已失效|登录已过期)/i.test(rawMsg.trim())) {
      return "site";
    }
    if (
      String(payload?.code ?? "").toUpperCase() === "SLOT_AUTH_EXPIRED" ||
      (cleanPath.includes("/api/gemini/") &&
        /linked account|slot|administrator to verify|绑定账号|槽位|管理员重新验证|google|gemini|upstream|re-?login/i.test(rawMsg))
    ) {
      return "upstream_slot";
    }
    return "site";
  }

  function buildApiErrorFromPayload({ status = 0, payload = null, rawText = "", role = "user", context = "", path = "" }) {
    const rawCode = payload && typeof payload === "object" ? String(payload.code ?? "") : "";
    const rawReason = payload && typeof payload === "object" ? String(payload.reason ?? "") : "";
    const rawMsg =
      payload && typeof payload === "object"
        ? String(payload.error ?? payload.message ?? rawText ?? "")
        : String(rawText ?? "");
    const authScope = resolveAuthScope({ status, payload, rawText, path });
    const translated = translateError(
      { status, code: rawCode, reason: rawReason, message: rawMsg },
      { role, context },
    );
    return new ApiError(translated.message, {
      status,
      code: translated.code,
      userMessage: translated.message,
      adminDetail: redactDiagnosticText(rawMsg),
      rawMessage: rawMsg,
      authScope,
      reason: rawReason,
      retriable: translated.showRetry,
    });
  }

  async function parseResponseBody(response) {
    const ct = String(response.headers?.get?.("content-type") ?? "").toLowerCase();
    if (ct.includes("application/json")) {
      try {
        const json = await response.json();
        return { json, text: "" };
      } catch {
        return { json: null, text: "" };
      }
    }
    try {
      const text = await response.text();
      if (text && text.trim().startsWith("{")) {
        try {
          return { json: JSON.parse(text), text };
        } catch {
          return { json: null, text };
        }
      }
      return { json: null, text };
    } catch {
      return { json: null, text: "" };
    }
  }

  async function requestJson(
    path,
    {
      method = "GET",
      body = undefined,
      headers = {},
      signal = null,
      timeoutMs = 30000,
      role = getRole(),
      context = "",
      keepalive = false,
    } = {},
  ) {
    const fetchFn = resolveFetch();
    const { controller, cleanup } = createCombinedController(signal);
    trackController(controller);
    let timedOut = false;
    let timer = null;

    if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error("REQUEST_TIMEOUT"));
      }, Number(timeoutMs));
      timer.unref?.();
    }

    const reqHeaders = {
      Accept: "application/json",
      ...headers,
    };
    let serializedBody = undefined;
    if (body !== undefined) {
      if (typeof body === "string") {
        serializedBody = body;
      } else {
        if (!reqHeaders["Content-Type"] && !reqHeaders["content-type"]) {
          reqHeaders["Content-Type"] = "application/json";
        }
        serializedBody = JSON.stringify(body);
      }
    }

    try {
      const response = await fetchFn(resolveUrl(path), {
        method: String(method || "GET").toUpperCase(),
        credentials: "include",
        cache: "no-store",
        headers: reqHeaders,
        body: serializedBody,
        signal: controller.signal,
        ...(keepalive ? { keepalive: true } : {}),
      });

      const coolingErr=checkNodeCooling(response,path); if(coolingErr) throw coolingErr;
      const { json, text } = await parseResponseBody(response);

      if (!response.ok) {
        const err = buildApiErrorFromPayload({
          status: response.status,
          payload: json,
          rawText: text,
          role,
          context,
          path,
        });
        if (response.status === 401 && err.authScope === "site" && typeof onUnauthorized === "function") {
          try {
            onUnauthorized(err);
          } catch {
            // Ignore signed-out callback errors
          }
        } else if (
          response.status === 401 &&
          err.authScope === "upstream_slot" &&
          typeof onUpstreamSlotExpired === "function"
        ) {
          try {
            onUpstreamSlotExpired(err);
          } catch {
            // Ignore slot-expired callback errors
          }
        } else if (
          response.status === 409 &&
          err.code === "SLOT_SELECTION_REQUIRED" &&
          typeof onSlotSelectionRequired === "function"
        ) {
          try {
            onSlotSelectionRequired({ revoked: err.reason === "revoked", error: err });
          } catch {
            // Ignore slot-selection callback errors
          }
        }
        throw err;
      }

      if (json !== null) return json;
      return text ? { ok: true, text } : { ok: true };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (timedOut) {
        const translated = translateError(
          { status: 504, code: "UPSTREAM_TIMEOUT", message: "Request timed out" },
          { role, context },
        );
        throw new ApiError(translated.message, {
          status: 504,
          code: "UPSTREAM_TIMEOUT",
          userMessage: translated.message,
          adminDetail: "Request timed out",
          retriable: true,
          cause: err,
        });
      }
      if (isAbortLikeError(err) || controller.signal.aborted) {
        throw new ApiError(UI_COPY.confirmToast.actionCancelled, {
          status: 0,
          code: "UPSTREAM_TIMEOUT",
          userMessage: UI_COPY.confirmToast.actionCancelled,
          retriable: false,
          cancelled: true,
          cause: err,
        });
      }
      const translated = translateError(err, { role, context });
      throw new ApiError(translated.message, {
        status: translated.status,
        code: translated.code,
        userMessage: translated.message,
        adminDetail: redactDiagnosticText(err?.message || String(err)),
        rawMessage: err?.message || String(err),
        retriable: translated.showRetry,
        cause: err,
      });
    } finally {
      if (timer) clearTimeout(timer);
      cleanup();
      untrackController(controller);
    }
  }

  function openSseStream(
    path,
    {
      method = "GET",
      body = undefined,
      headers = {},
      signal = null,
      allowReconnect = undefined,
      resumeGetUrlBuilder = null,
      maxReconnectAttempts = 5,
      reconnectBaseDelayMs = 1000,
      reconnectMaxDelayMs = 15000,
      idleTimeoutMs = 120000,
      validateEvent = null,
      onEvent = null,
      onStatus = null,
      onReconnectNotice = null,
      onError = null,
      onDone = null,
      role = getRole(),
    } = {},
  ) {
    const upperMethod = String(method || "GET").toUpperCase();
    // Hard safety constraint: mutating non-GET SSE must never auto-replay write requests (only switch to read-only GET resume after a server seq)
    const isReadOnlyGet = upperMethod === "GET";
    const canAutoReconnect = isReadOnlyGet && allowReconnect !== false;
    const canResumeReadOnly = typeof resumeGetUrlBuilder === "function";

    const { controller: masterController, cleanup: cleanupExternal } = createCombinedController(signal);
    trackController(masterController);
    let currentAttemptController = null;
    let attemptCount = 0;
    let reconnectCount = 0;
    let resumeCount = 0;
    let lastSeq = 0;
    let activeMethod = upperMethod;
    let activePath = path;
    let activeBody = body;
    let manuallyAborted = false;

    function abort(reason = "CLIENT_ABORT") {
      manuallyAborted = true;
      if (currentAttemptController && !currentAttemptController.signal.aborted) {
        currentAttemptController.abort(new Error(String(reason)));
      }
      if (!masterController.signal.aborted) {
        masterController.abort(new Error(String(reason)));
      }
    }

    const done = (async () => {
      const fetchFn = resolveFetch();
      const sleepFn = resolveSleep();
      let finishedCleanly = false;

      try {
        while (!manuallyAborted && !masterController.signal.aborted) {
          attemptCount += 1;
          currentAttemptController = new AbortController();
          const onMasterAbort = () => {
            if (!currentAttemptController.signal.aborted) {
              currentAttemptController.abort(masterController.signal.reason);
            }
          };
          masterController.signal.addEventListener("abort", onMasterAbort, { once: true });

          let idleTimer = null;
          let idleTimedOut = false;
          let reader = null;

          const resetIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            if (Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0) {
              idleTimer = setTimeout(() => {
                idleTimedOut = true;
                currentAttemptController?.abort(new Error("SSE_IDLE_TIMEOUT"));
              }, Number(idleTimeoutMs));
              idleTimer.unref?.();
            }
          };

          const clearIdleTimer = () => {
            if (idleTimer) {
              clearTimeout(idleTimer);
              idleTimer = null;
            }
          };

          try {
            onStatus?.("connecting", { attempt: attemptCount, reconnectCount });
            const reqHeaders = {
              Accept: "text/event-stream",
              ...headers,
            };
            let serializedBody = undefined;
            if (activeBody !== undefined && activeMethod !== "GET" && activeMethod !== "HEAD") {
              if (typeof activeBody === "string") {
                serializedBody = activeBody;
              } else {
                if (!reqHeaders["Content-Type"] && !reqHeaders["content-type"]) {
                  reqHeaders["Content-Type"] = "application/json";
                }
                serializedBody = JSON.stringify(activeBody);
              }
            }

            resetIdleTimer();
            const response = await fetchFn(resolveUrl(activePath), {
              method: activeMethod,
              credentials: "include",
              headers: reqHeaders,
              body: serializedBody,
              signal: currentAttemptController.signal,
            });

            const coolingErr=checkNodeCooling(response,activePath); if(coolingErr){clearIdleTimer();onError?.(coolingErr,translateError(coolingErr,{role}));return;}
            if (!response.ok) {
              clearIdleTimer();
              const { json, text } = await parseResponseBody(response);
              const err = buildApiErrorFromPayload({
                status: response.status,
                payload: json,
                rawText: text,
                role,
                context: isReadOnlyGet ? "" : "mutation",
                path: activePath,
              });
              if (response.status === 401 && err.authScope === "site" && typeof onUnauthorized === "function") {
                try {
                  onUnauthorized(err);
                } catch {
                  // Ignore
                }
              } else if (
                response.status === 401 &&
                err.authScope === "upstream_slot" &&
                typeof onUpstreamSlotExpired === "function"
              ) {
                try {
                  onUpstreamSlotExpired(err);
                } catch {
                  // Ignore
                }
              } else if (
                response.status === 409 &&
                err.code === "SLOT_SELECTION_REQUIRED" &&
                typeof onSlotSelectionRequired === "function"
              ) {
                try {
                  onSlotSelectionRequired({ revoked: err.reason === "revoked", error: err });
                } catch {
                  // Ignore
                }
              }
              const nonRetryableHttp =
                response.status === 401 || response.status === 403 || response.status === 404 || response.status === 409;
              if (!canAutoReconnect || nonRetryableHttp) {
                const translated = translateError(err, { role });
                onError?.(err, translated);
                return;
              }
              throw err;
            }

            onStatus?.("open", { attempt: attemptCount, reconnectCount });

            if (!response.body || typeof response.body.getReader !== "function") {
              clearIdleTimer();
              throw new ApiError(UI_COPY.feedback.serviceUnavailable, {
                status: 502,
                code: "PROXY_10808_ERROR",
                adminDetail: "SSE response has no readable stream body",
              });
            }

            const parser = new SseStreamParser();
            reader = response.body.getReader();
            let streamErrorEvent = false;

            const handleFrames = (frames) => {
              for (const frame of frames) {
                if (typeof validateEvent === "function") {
                  let valid = false;
                  try {
                    valid = Boolean(validateEvent(frame.data, frame));
                  } catch {
                    valid = false;
                  }
                  if (!valid) continue;
                }
                const frameSeq = Number(frame?.data?.seq ?? frame?.id ?? 0);
                if (Number.isFinite(frameSeq) && frameSeq > lastSeq) {
                  lastSeq = frameSeq;
                }
                onEvent?.(frame);
                if (frame.event === "done") {
                  finishedCleanly = true;
                  onDone?.(frame.data);
                } else if (frame.event === "error") {
                  streamErrorEvent = true;
                  const errPayload =
                    frame.data && typeof frame.data === "object"
                      ? frame.data
                      : { message: String(frame.rawData ?? "") };
                  const apiErr = buildApiErrorFromPayload({
                    status: Number(errPayload.status ?? 0),
                    payload: errPayload,
                    rawText: frame.rawData,
                    role,
                  });
                  const translated = translateError(apiErr, { role });
                  onError?.(apiErr, translated);
                }
              }
            };

            while (true) {
              resetIdleTimer();
              const { value, done: streamDone } = await reader.read();
              if (streamDone) break;
              if (value) {
                handleFrames(parser.push(value));
              }
              if (finishedCleanly) break;
            }

            clearIdleTimer();
            handleFrames(parser.flush());

            if (finishedCleanly || streamErrorEvent || manuallyAborted || masterController.signal.aborted) {
              return;
            }

            // Server/CDN closed early without done: if a server seq was received, switch to read-only GET resume (never replay the POST)
            if (!canAutoReconnect) {
              if (canResumeReadOnly && resumeCount < 20) {
                resumeCount += 1;
                activeMethod = "GET";
                activeBody = undefined;
                activePath = resumeGetUrlBuilder(lastSeq);
                await sleepFn(300, masterController.signal).catch(() => {});
                continue;
              }
              const interruptedErr = new ApiError(UI_COPY.feedback.responseTimeout, {
                status: 504,
                code: "UPSTREAM_TIMEOUT",
                userMessage: UI_COPY.feedback.responseTimeout,
                adminDetail: "SSE stream ended before done",
                retriable: true,
              });
              const translated = translateError(interruptedErr, { role });
              onError?.(interruptedErr, translated);
              return;
            }
            if (canAutoReconnect && canResumeReadOnly && lastSeq > 0) {
              activePath = resumeGetUrlBuilder(lastSeq);
            }
            throw new ApiError(UI_COPY.feedback.reconnecting, {
              status: 0,
              code: "UPSTREAM_TIMEOUT",
              adminDetail: "Read-only SSE connection dropped unexpectedly",
            });
          } catch (err) {
            clearIdleTimer();
            if (reader) {
              try {
                await reader.cancel();
              } catch {
                // Ignore stream-cancel errors
              }
            }

            if (manuallyAborted || masterController.signal.aborted) {
              return;
            }

            // When a CDN (e.g. EdgeOne) cuts long streams at ~30s, never replay the POST; seamlessly switch to read-only GET /chat/stream/:requestId?afterSeq=N
            if (canResumeReadOnly && resumeCount < 20 && !idleTimedOut) {
              resumeCount += 1;
              activeMethod = "GET";
              activeBody = undefined;
              activePath = resumeGetUrlBuilder(lastSeq);
              await sleepFn(Math.min(1500, 300 * resumeCount), masterController.signal).catch(() => {});
              continue;
            }

            const apiErr = idleTimedOut
              ? new ApiError(UI_COPY.feedback.responseTimeout, {
                  status: 504,
                  code: "UPSTREAM_TIMEOUT",
                  userMessage: UI_COPY.feedback.responseTimeout,
                  adminDetail: "SSE stream idle timeout",
                  retriable: true,
                  cause: err,
                })
              : err instanceof ApiError
                ? err
                : buildApiErrorFromPayload({
                    status: Number(err?.status ?? 0),
                    payload: err && typeof err === "object" ? err : null,
                    rawText: err?.message || String(err),
                    role,
                  });

            if (!canAutoReconnect || reconnectCount >= Math.max(0, Number(maxReconnectAttempts) || 0)) {
              const translated = translateError(apiErr, { role });
              onError?.(apiErr, translated);
              return;
            }

            reconnectCount += 1;
            onStatus?.("reconnecting", { attempt: attemptCount, reconnectCount });
            onReconnectNotice?.(reconnectCount, UI_COPY.feedback.reconnecting);

            const backoff = Math.min(
              Number(reconnectMaxDelayMs) || 15000,
              (Number(reconnectBaseDelayMs) || 1000) * (2 ** (reconnectCount - 1)),
            );
            try {
              await sleepFn(backoff, masterController.signal);
            } catch {
              return;
            }
          } finally {
            clearIdleTimer();
            masterController.signal.removeEventListener("abort", onMasterAbort);
            currentAttemptController = null;
          }
        }
      } finally {
        cleanupExternal();
        untrackController(masterController);
        onStatus?.("closed", { attempt: attemptCount, reconnectCount, finishedCleanly });
      }
    })();

    return {
      abort,
      done,
      getAttemptCount: () => attemptCount,
      getReconnectCount: () => reconnectCount,
    };
  }

  async function cancelFileUpload(uploadId) {
    const id = String(uploadId ?? "").trim();
    if (!id) return { ok: true, cancelled: true };
    try {
      const res = await requestJson(`/api/gemini/upload/${encodeURIComponent(id)}`, {
        method: "DELETE",
        timeoutMs: 10000,
      });
      return {
        ok: true,
        cancelled: res?.cancelled !== false,
      };
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.code === "NOT_FOUND")) {
        return { ok: true, cancelled: true };
      }
      throw err;
    }
  }

  function uploadFileStream(
    file,
    {
      uploadId = generateUploadId(),
      batchId = "",
      filename = "",
      mimeType = "",
      size = undefined,
      signal = null,
      onProgress = null,
      role = getRole(),
    } = {},
  ) {
    const resolvedUploadId = VALID_UPLOAD_ID_RE.test(String(uploadId ?? "").trim())
      ? String(uploadId).trim()
      : generateUploadId();
    const resolvedFilename = String(filename || file?.name || "upload.bin").trim() || "upload.bin";
    const resolvedMimeType =
      String(mimeType || file?.type || "application/octet-stream").trim() || "application/octet-stream";
    const resolvedSize = inferBinarySize(file, size);

    let cancelled = false;
    let activeXhr = null;
    const { controller, cleanup } = createCombinedController(signal);
    trackController(controller);

    const emitProgress = (loaded, total) => {
      if (typeof onProgress !== "function") return;
      const safeTotal = Number.isFinite(total) && total > 0 ? total : resolvedSize;
      const rawPct =
        safeTotal > 0
          ? Math.round((Math.min(loaded, safeTotal) / safeTotal) * 100)
          : loaded > 0
            ? 100
            : 0;
      const percent = Math.min(100, Math.max(0, rawPct));
      try {
        onProgress({
          uploadId: resolvedUploadId,
          loaded: Math.max(0, Math.floor(loaded)),
          total: Math.max(0, Math.floor(safeTotal || 0)),
          percent,
          label: formatUploadProgress(percent),
        });
      } catch {
        // Progress callback errors must not interrupt the streaming upload
      }
    };

    const cleanBatchId = String(batchId ?? "").trim();
    const uploadHeaders = {
      "Content-Type": "application/octet-stream",
      "X-Upload-Id": resolvedUploadId,
      ...(cleanBatchId && /^[a-zA-Z0-9._-]{1,80}$/.test(cleanBatchId)
        ? { "X-Upload-Batch": cleanBatchId }
        : {}),
      "X-File-Name": encodeURIComponent(resolvedFilename),
      "X-File-Mime": resolvedMimeType,
      "X-File-Size": Number.isSafeInteger(resolvedSize) && resolvedSize >= 0 ? String(resolvedSize) : "",
    };

    const promise = (async () => {
      try {
        if (!Number.isSafeInteger(resolvedSize) || resolvedSize < 0) {
          throw buildApiErrorFromPayload({
            status: 400,
            payload: { code: "UNSUPPORTED_FILE", error: "Missing valid file size" },
            role,
            context: "upload",
          });
        }
        if (resolvedSize > MAX_UPLOAD_BYTES) {
          throw buildApiErrorFromPayload({
            status: 413,
            payload: { code: "UNSUPPORTED_FILE", error: UI_COPY.feedback.unsupportedFile },
            role,
            context: "upload",
          });
        }

        const isReadableStream =
          file && typeof file === "object" && typeof file.getReader === "function";
        const canUseXhr =
          !isReadableStream &&
          (typeof xhrFactory === "function" || typeof globalThis.XMLHttpRequest === "function");

        if (canUseXhr) {
          return await new Promise((resolve, reject) => {
            const xhr = typeof xhrFactory === "function" ? xhrFactory() : new globalThis.XMLHttpRequest();
            activeXhr = xhr;

            const onAbortSignal = () => {
              try {
                xhr.abort();
              } catch {
                // Ignore
              }
            };
            controller.signal.addEventListener("abort", onAbortSignal, { once: true });

            const finishCleanup = () => {
              controller.signal.removeEventListener("abort", onAbortSignal);
              activeXhr = null;
            };

            xhr.open("POST", resolveUrl("/api/gemini/upload/stream"), true);
            xhr.withCredentials = true;
            for (const [k, v] of Object.entries(uploadHeaders)) {
              xhr.setRequestHeader(k, v);
            }

            if (xhr.upload) {
              xhr.upload.onprogress = (ev) => {
                if (cancelled) return;
                const total = ev && ev.lengthComputable ? ev.total : resolvedSize;
                emitProgress(ev?.loaded ?? 0, total);
              };
            }

            xhr.onload = () => {
              finishCleanup();
              let json = null;
              const rawText = typeof xhr.responseText === "string" ? xhr.responseText : "";
              if (rawText) {
                try {
                  json = JSON.parse(rawText);
                } catch {
                  json = null;
                }
              }
              if (xhr.status >= 200 && xhr.status < 300) {
                emitProgress(resolvedSize, resolvedSize);
                resolve(
                  json && typeof json === "object"
                    ? json
                    : {
                        ok: true,
                        uploadId: resolvedUploadId,
                        uploadPath: "",
                        name: resolvedFilename,
                        mimeType: resolvedMimeType,
                        size: resolvedSize,
                      },
                );
                return;
              }
              reject(
                buildApiErrorFromPayload({
                  status: xhr.status,
                  payload: json,
                  rawText,
                  role,
                  context: "upload",
                }),
              );
            };

            xhr.onerror = () => {
              finishCleanup();
              reject(
                buildApiErrorFromPayload({
                  status: 0,
                  payload: { code: "PROXY_10808_ERROR", error: "Streaming upload connection dropped" },
                  role,
                  context: "upload",
                }),
              );
            };

            xhr.onabort = () => {
              finishCleanup();
              reject(
                new ApiError(UI_COPY.confirmToast.actionCancelled, {
                  status: 499,
                  code: "UPSTREAM_TIMEOUT",
                  userMessage: UI_COPY.confirmToast.actionCancelled,
                  retriable: false,
                  cancelled: true,
                }),
              );
            };

            emitProgress(0, resolvedSize);
            xhr.send(file);
          });
        }

        // Fetch raw-binary streaming upload channel (for ReadableStream or no-XHR environments)
        const fetchFn = resolveFetch();
        emitProgress(0, resolvedSize);

        let bodyToSend = file;
        let useDuplex = false;

        if (isReadableStream && typeof ReadableStream === "function") {
          useDuplex = true;
          const reader = file.getReader();
          let sentBytes = 0;
          bodyToSend = new ReadableStream({
            async pull(streamCtrl) {
              const { value, done } = await reader.read();
              if (done) {
                streamCtrl.close();
                return;
              }
              if (value) {
                const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
                sentBytes += bytes.byteLength;
                emitProgress(sentBytes, resolvedSize);
                streamCtrl.enqueue(bytes);
              }
            },
            cancel(reason) {
              return reader.cancel(reason);
            },
          });
        } else {
          const buffered = toUint8ArrayIfBuffered(file);
          if (buffered && typeof ReadableStream === "function") {
            useDuplex = true;
            const chunkSize = 64 * 1024;
            let offset = 0;
            bodyToSend = new ReadableStream({
              pull(streamCtrl) {
                if (offset >= buffered.byteLength) {
                  streamCtrl.close();
                  return;
                }
                const nextEnd = Math.min(offset + chunkSize, buffered.byteLength);
                const slice = buffered.subarray(offset, nextEnd);
                offset = nextEnd;
                emitProgress(offset, resolvedSize);
                streamCtrl.enqueue(slice);
              },
            });
          } else if (file && typeof file.stream === "function" && typeof ReadableStream === "function") {
            useDuplex = true;
            const reader = file.stream().getReader();
            let sentBytes = 0;
            bodyToSend = new ReadableStream({
              async pull(streamCtrl) {
                const { value, done } = await reader.read();
                if (done) {
                  streamCtrl.close();
                  return;
                }
                if (value) {
                  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
                  sentBytes += bytes.byteLength;
                  emitProgress(sentBytes, resolvedSize);
                  streamCtrl.enqueue(bytes);
                }
              },
              cancel(reason) {
                return reader.cancel(reason);
              },
            });
          }
        }

        const response = await fetchFn(resolveUrl("/api/gemini/upload/stream"), {
          method: "POST",
          credentials: "include",
          headers: uploadHeaders,
          body: bodyToSend,
          signal: controller.signal,
          ...(useDuplex ? { duplex: "half" } : {}),
        });

        const { json, text } = await parseResponseBody(response);
        if (!response.ok) {
          throw buildApiErrorFromPayload({
            status: response.status,
            payload: json,
            rawText: text,
            role,
            context: "upload",
          });
        }

        emitProgress(resolvedSize, resolvedSize);
        return json && typeof json === "object"
          ? json
          : {
              ok: true,
              uploadId: resolvedUploadId,
              uploadPath: "",
              name: resolvedFilename,
              mimeType: resolvedMimeType,
              size: resolvedSize,
            };
      } catch (err) {
        if (err instanceof ApiError) throw err;
        if (cancelled || isAbortLikeError(err) || controller.signal.aborted) {
          throw new ApiError(UI_COPY.confirmToast.actionCancelled, {
            status: 499,
            code: "UPSTREAM_TIMEOUT",
            userMessage: UI_COPY.confirmToast.actionCancelled,
            retriable: false,
            cancelled: true,
            cause: err,
          });
        }
        throw buildApiErrorFromPayload({
          status: 0,
          payload: null,
          rawText: err?.message || String(err),
          role,
          context: "upload",
        });
      } finally {
        cleanup();
        untrackController(controller);
      }
    })();

    async function cancel() {
      cancelled = true;
      if (activeXhr) {
        try {
          activeXhr.abort();
        } catch {
          // Ignore
        }
      }
      if (!controller.signal.aborted) {
        controller.abort(new Error("UPLOAD_CANCELLED"));
      }
      try {
        await cancelFileUpload(resolvedUploadId);
      } catch {
        // After cancelling a streaming upload, ignore cleanup errors if the backend already finished
      }
    }

    return {
      uploadId: resolvedUploadId,
      promise,
      cancel,
    };
  }

  async function refreshMediaTokens({ cid = "", mediaIds = [], mediaDescriptors = [], shareToken = "" } = {}) {
    const descriptors = (Array.isArray(mediaDescriptors) ? mediaDescriptors : [])
      .map((d) => buildMediaDescriptor(d))
      .filter(Boolean);
    const normalizedIds = Array.isArray(mediaIds)
      ? mediaIds.map((id) => String(id ?? "").trim()).filter(Boolean)
      : [];
    return requestJson("/api/gemini/media/refresh", {
      method: "POST",
      body: {
        cid: String(cid ?? "").trim(),
        mediaIds: normalizedIds.length ? normalizedIds : descriptors.map((d) => d.mediaId),
        ...(descriptors.length ? { media: descriptors } : {}),
        ...(String(shareToken || "").trim() ? { shareToken: String(shareToken).trim() } : {}),
      },
      context: "media",
    });
  }

  async function refreshSingleMediaDedup({ cid = "", mediaId = "", descriptor = null, signal = null } = {}) {
    const normalizedCid = String(cid ?? "").trim();
    const normalizedMediaId = String(mediaId ?? "").trim();
    if (!normalizedMediaId) {
      throw new ApiError(UI_COPY.feedback.mediaLoadFailed, {
        status: 410,
        code: "MEDIA_TOKEN_EXPIRED",
        userMessage: UI_COPY.feedback.mediaLoadFailed,
        retriable: true,
      });
    }
    const key = `${normalizedCid}::${normalizedMediaId}`;
    let inFlight = pendingMediaRefreshes.get(key);
    if (!inFlight) {
      // Do not bind a single caller's AbortSignal to the shared deduped request, preventing abort contagion!
      inFlight = (async () => {
        const desc = buildMediaDescriptor({ ...(descriptor || {}), mediaId: normalizedMediaId });
        const res = await requestJson("/api/gemini/media/refresh", {
          method: "POST",
          body: {
            cid: normalizedCid,
            mediaIds: [normalizedMediaId],
            ...(desc ? { media: [desc] } : {}),
          },
          context: "media",
        });
        return extractRefreshedMediaItem(res, normalizedMediaId);
      })().finally(() => {
        pendingMediaRefreshes.delete(key);
      });
      pendingMediaRefreshes.set(key, inFlight);
    }
    if (!signal) return inFlight;
    if (signal.aborted) {
      throw new ApiError("Request cancelled", { status: 0, code: "ABORT_ERR", cancelled: true, retriable: false });
    }
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(new ApiError("Request cancelled", { status: 0, code: "ABORT_ERR", cancelled: true, retriable: false }));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      inFlight.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        }
      );
    });
  }

  async function fetchMediaWithRecovery({
    url,
    cid = "",
    mediaId = "",
    descriptor = null,
    signal = null,
    refreshOnForbidden = true,
    onRefreshing = onMediaRefreshing,
    role = getRole(),
  } = {}) {
    const fetchFn = resolveFetch();
    const initialUrl = String(url ?? "").trim();
    if (!initialUrl) {
      throw new ApiError(UI_COPY.feedback.mediaLoadFailed, {
        status: 404,
        code: "NOT_FOUND",
        userMessage: UI_COPY.feedback.mediaLoadFailed,
        retriable: true,
      });
    }

    const firstRes = await fetchFn(resolveUrl(initialUrl), {
      method: "GET",
      credentials: "include",
      signal,
    });

    if (firstRes.ok) {
      return { response: firstRes, url: initialUrl, refreshed: false };
    }

    const { json: firstJson, text: firstText } = await parseResponseBody(firstRes);
    const firstCode = normalizeErrorCode({
      status: firstRes.status,
      code: firstJson?.code,
      message: firstJson?.error || firstText,
      context: "media",
    });

    const isAssetUrl = initialUrl.startsWith("/api/gemini/assets/");
    const isAttachmentExpired =
      firstCode === "ATTACHMENT_EXPIRED" ||
      String(firstJson?.code ?? "").trim().toUpperCase() === "ATTACHMENT_EXPIRED";
    const isDeletedChat =
      firstRes.status === 404 &&
      /chat has been deleted|has been deleted/i.test(String(firstJson?.error || firstText || ""));

    const canRecover =
      !isAttachmentExpired &&
      !isDeletedChat &&
      Boolean(String(mediaId ?? "").trim()) &&
      (firstRes.status === 410 ||
        firstCode === "MEDIA_TOKEN_EXPIRED" ||
        (isAssetUrl && firstRes.status === 404 && Boolean(String(cid ?? "").trim())) ||
        (refreshOnForbidden && firstRes.status === 403));

    if (!canRecover) {
      throw buildApiErrorFromPayload({
        status: firstRes.status,
        payload: firstJson,
        rawText: firstText,
        role,
        context: isAttachmentExpired ? "media" : "media_exhausted",
      });
    }

    // First refresh notice; each round refreshes and retries exactly once
    onRefreshing?.({
      cid: String(cid ?? "").trim(),
      mediaId: String(mediaId ?? "").trim(),
      message: UI_COPY.feedback.mediaRefreshing,
    });

    let refreshedItem = null;
    try {
      refreshedItem = await refreshSingleMediaDedup({ cid, mediaId, descriptor, signal });
    } catch (refreshErr) {
      const translated = translateError(refreshErr, { role, context: "media_exhausted" });
      throw new ApiError(translated.message, {
        status: refreshErr?.status || 410,
        code: translated.code,
        userMessage: UI_COPY.feedback.mediaLoadFailed,
        adminDetail: redactDiagnosticText(refreshErr?.adminDetail || refreshErr?.message || ""),
        retriable: true,
        cause: refreshErr,
      });
    }

    let nextUrl = String(refreshedItem?.streamUrl ?? "").trim();
    if (!nextUrl) {
      throw new ApiError(UI_COPY.feedback.mediaLoadFailed, {
        status: 410,
        code: "MEDIA_TOKEN_EXPIRED",
        userMessage: UI_COPY.feedback.mediaLoadFailed,
        adminDetail: "Media token refresh response returned no new streamUrl",
        retriable: true,
      });
    }
    // Preserve ?download=1 across token refresh (generated-file downloads).
    if (/[?&]download=(?:1|true)\b/.test(initialUrl) && !/[?&]download=/.test(nextUrl)) {
      nextUrl = `${nextUrl}${nextUrl.includes("?") ? "&" : "?"}download=1`;
    }

    const secondRes = await fetchFn(resolveUrl(nextUrl), {
      method: "GET",
      credentials: "include",
      signal,
    });

    if (secondRes.ok) {
      return { response: secondRes, url: nextUrl, refreshed: true };
    }

    const { json: secondJson, text: secondText } = await parseResponseBody(secondRes);
    // At most one retry per round: stop immediately on a second failure (no loops)
    throw buildApiErrorFromPayload({
      status: secondRes.status,
      payload: secondJson,
      rawText: secondText,
      role,
      context: "media_exhausted",
    });
  }

  async function resolveRefreshedMediaUrl({
    cid = "",
    mediaId = "",
    descriptor = null,
    currentUrl = "",
    attemptedCount = 0,
    probeFirst = false,
    signal = null,
    onRefreshing = onMediaRefreshing,
    role = getRole(),
  } = {}) {
    // Hard limit of one refresh per round (no loops)
    if (Number(attemptedCount) >= 1) {
      return {
        ok: false,
        refreshed: false,
        retryExhausted: true,
        error: new ApiError(UI_COPY.feedback.mediaLoadFailed, {
          status: 410,
          code: "MEDIA_TOKEN_EXPIRED",
          userMessage: UI_COPY.feedback.mediaLoadFailed,
          adminDetail: "Media refresh limit for this round reached (1)",
          retriable: true,
        }),
      };
    }

    if (probeFirst && currentUrl) {
      try {
        const fetchFn = resolveFetch();
        const headRes = await fetchFn(resolveUrl(currentUrl), {
          method: "HEAD",
          credentials: "include",
          signal,
        });
        if (headRes.ok) {
          return { ok: true, streamUrl: currentUrl, refreshed: false };
        }
        if (headRes.status !== 410 && headRes.status !== 403 && headRes.status !== 404 && headRes.status !== 502) {
          return {
            ok: false,
            refreshed: false,
            retryExhausted: false,
            error: buildApiErrorFromPayload({
              status: headRes.status,
              payload: null,
              rawText: `HEAD ${headRes.status}`,
              role,
              context: "media_exhausted",
            }),
          };
        }
      } catch {
        // If the HEAD probe fails, still try one token refresh
      }
    }

    onRefreshing?.({
      cid: String(cid ?? "").trim(),
      mediaId: String(mediaId ?? "").trim(),
      message: UI_COPY.feedback.mediaRefreshing,
    });

    try {
      const refreshedItem = await refreshSingleMediaDedup({ cid, mediaId, descriptor, signal });
      const nextUrl = String(refreshedItem?.streamUrl ?? "").trim();
      if (!nextUrl) {
        return {
          ok: false,
          refreshed: false,
          retryExhausted: true,
          error: new ApiError(UI_COPY.feedback.mediaLoadFailed, {
            status: 410,
            code: "MEDIA_TOKEN_EXPIRED",
            userMessage: UI_COPY.feedback.mediaLoadFailed,
            retriable: true,
          }),
        };
      }
      return {
        ok: true,
        streamUrl: nextUrl,
        posterUrl: String(refreshedItem?.posterUrl ?? ""),
        refreshed: true,
      };
    } catch (err) {
      const apiErr =
        err instanceof ApiError
          ? new ApiError(UI_COPY.feedback.mediaLoadFailed, {
              status: err.status,
              code: err.code,
              userMessage: UI_COPY.feedback.mediaLoadFailed,
              adminDetail: err.adminDetail,
              retriable: true,
              cause: err,
            })
          : buildApiErrorFromPayload({
              status: 410,
              payload: null,
              rawText: err?.message || String(err),
              role,
              context: "media_exhausted",
            });
      return {
        ok: false,
        refreshed: false,
        retryExhausted: true,
        error: apiErr,
      };
    }
  }

  function resolveSendBeacon() {
    if (typeof sendBeaconImpl === "function") return sendBeaconImpl;
    if (globalThis.navigator && typeof globalThis.navigator.sendBeacon === "function") {
      return globalThis.navigator.sendBeacon.bind(globalThis.navigator);
    }
    return null;
  }

  // ===== Health check and auth =====
  const getHealth = () => requestJson("/api/health");
  const login = ({ username, password, slotTarget = "" }) =>
    requestJson("/api/auth/login", {
      method: "POST",
      body: slotTarget ? { username, password, slotTarget } : { username, password },
      context: "auth_login",
    });
  const selectSlot = (slotTarget) =>
    requestJson("/api/auth/slot", {
      method: "POST",
      body: { slotTarget: String(slotTarget ?? "").trim() },
      context: "auth_slot",
    });
  const logout = () => requestJson("/api/auth/logout", { method: "POST" });
  const getMe = () => requestJson("/api/auth/me");
  const getGeminiStatus = () => requestJson("/api/gemini/status");
  const getQuota = () => requestJson("/api/gemini/quota?refresh=1");
  const getSlotQuotas = () => requestJson("/api/auth/slots/quota");
  const getSlotQuotasSwr = () => requestJson("/api/auth/slots/quota?mode=swr");

  const streamSlotQuotas = ({ onSnapshot, onSlotQuota, onDone, onError } = {}) => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const abort = () => {
      try {
        controller?.abort?.();
      } catch {}
    };
    const promise = (async () => {
      try {
        const fetchFn = resolveFetch();
        const res = await fetchFn("/api/auth/slots/quota/stream", {
          method: "GET",
          credentials: "same-origin",
          headers: { Accept: "text/event-stream" },
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (!res || !res.ok || !res.body || typeof res.body.getReader !== "function") {
          const fallback = await getSlotQuotas().catch(() => null);
          if (fallback) {
            onSnapshot?.(fallback);
            onDone?.(fallback);
          } else {
            onError?.(new Error("Usage unavailable"));
          }
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const dispatchBlock = (block) => {
          const lines = block.split(/\r?\n/);
          let ev = "message";
          const dataLines = [];
          for (const line of lines) {
            if (line.startsWith("event:")) ev = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) return;
          let payload = null;
          try {
            payload = JSON.parse(dataLines.join("\n"));
          } catch {
            return;
          }
          if (ev === "snapshot") onSnapshot?.(payload);
          else if (ev === "slot_quota") onSlotQuota?.(payload);
          else if (ev === "done") onDone?.(payload);
          else if (ev === "error") onError?.(payload);
        };
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (block.trim()) dispatchBlock(block);
          }
        }
        if (buffer.trim()) dispatchBlock(buffer);
      } catch (err) {
        if (err?.name === "AbortError") return;
        const fallback = await getSlotQuotas().catch(() => null);
        if (fallback) {
          onSnapshot?.(fallback);
          onDone?.(fallback);
        } else {
          onError?.(err);
        }
      }
    })();
    return { abort, promise };
  };
  const getModels = () => requestJson("/api/gemini/models");

  // ===== Conversations and temporary chats =====
  const listConversations = ({ cursor = "", limit = 40, q = "", force = false } = {}) =>
    requestJson(`/api/gemini/conversations${buildQuery({ cursor, limit, q, ...(force ? { force: "1" } : {}) })}`);
  const getConversation = (cid, { signal = null, force = false, shareToken = "" } = {}) =>
    requestJson(
      `/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}${buildQuery({
        ...(force ? { force: "1" } : {}),
        ...(String(shareToken || "").trim() ? { shareToken: String(shareToken).trim() } : {}),
      })}`,
      signal ? { signal } : undefined
    );
  const renameConversation = (cid, title) =>
    requestJson(`/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}`, {
      method: "PATCH",
      body: { title: String(title ?? "") },
      context: "mutation",
    });
  const pinConversation = (cid, pinned) =>
    requestJson(`/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/pin`, {
      method: "POST",
      body: { pinned: Boolean(pinned) },
      context: "mutation",
    });
  const deleteConversation = (cid) =>
    requestJson(`/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}`, {
      method: "DELETE",
      context: "mutation",
    });
  const disposeTempChat = (tempId, { useBeacon = false } = {}) => {
    const id = String(tempId ?? "").trim();
    if (!id) return Promise.resolve({ ok: true });
    return requestJson(`/api/gemini/temp/${encodeURIComponent(id)}`, {
      method: "DELETE",
      keepalive: Boolean(useBeacon),
      timeoutMs: 8000,
    });
  };

  // ===== Streaming chat and turn controls (mutating POST SSE never auto-replays; read-only GET resume only) =====
  const streamChat = (
    {
      cid = "",
      requestId = generateRequestId(),
      prompt = "",
      mode = "chat",
      model = "",
      thinkingLevel = "balanced",
      tools = [],
      uploads = [],
      gemId = null,
      temporary = false,
      tempId = "",
      imageAspectRatio = "",
      imageFormat = "",
      migrateToActiveSlot = false,
    } = {},
    streamOpts = {},
  ) => {
    const resolvedReqId = String(requestId || generateRequestId());
    return openSseStream("/api/gemini/chat/stream", {
      ...streamOpts,
      method: "POST",
      allowReconnect: false,
      resumeGetUrlBuilder: (afterSeq) =>
        `/api/gemini/chat/stream/${encodeURIComponent(resolvedReqId)}?afterSeq=${Math.max(0, Number(afterSeq) || 0)}`,
      body: {
        cid: String(cid ?? ""),
        requestId: resolvedReqId,
        prompt: String(prompt ?? ""),
        mode: String(mode || "chat"),
        model: String(model ?? ""),
        thinkingLevel: String(thinkingLevel || "balanced"),
        tools: Array.isArray(tools) ? tools : [],
        uploads: Array.isArray(uploads) ? uploads : [],
        gemId: gemId || null,
        temporary: Boolean(temporary),
        ...(String(tempId || "").trim() ? { tempId: String(tempId).trim() } : {}),
        ...(imageAspectRatio ? { imageAspectRatio: String(imageAspectRatio) } : {}),
        ...(imageFormat ? { imageFormat: String(imageFormat) } : {}),
        ...(migrateToActiveSlot === true ? { migrateToActiveSlot: true } : {}),
      },
    });
  };

  const resumeChatStream = (requestId, { afterSeq = 0, ...streamOpts } = {}) => {
    const resolvedReqId = String(requestId ?? "").trim();
    if (!resolvedReqId) {
      throw new ApiError("Missing resume task id", { status: 400, code: "FORBIDDEN" });
    }
    return openSseStream(
      `/api/gemini/chat/stream/${encodeURIComponent(resolvedReqId)}?afterSeq=${Math.max(0, Number(afterSeq) || 0)}`,
      {
        ...streamOpts,
        method: "GET",
        allowReconnect: true,
        resumeGetUrlBuilder: (nextSeq) =>
          `/api/gemini/chat/stream/${encodeURIComponent(resolvedReqId)}?afterSeq=${Math.max(0, Number(nextSeq) || 0)}`,
      },
    );
  };

  const getChatStreamStatus = (requestId, { signal = null, timeoutMs = 8000 } = {}) => {
    const resolvedReqId = String(requestId ?? "").trim();
    if (!resolvedReqId) {
      throw new ApiError("Missing stream task id", { status: 400, code: "FORBIDDEN" });
    }
    return requestJson(`/api/gemini/chat/stream/${encodeURIComponent(resolvedReqId)}/status`, {
      method: "GET",
      signal,
      timeoutMs,
    });
  };

  const stopGeneration = ({ requestId = "", cid = "" } = {}) =>
    requestJson("/api/gemini/chat/stop", {
      method: "POST",
      body: { requestId: String(requestId ?? ""), cid: String(cid ?? "") },
      timeoutMs: 10000,
    });

  const editTurn = (cid, turnIndex, { requestId = generateRequestId(), prompt = "" } = {}, streamOpts = {}) =>
    openSseStream(
      `/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/turns/${encodeURIComponent(String(turnIndex))}/edit`,
      {
        ...streamOpts,
        method: "POST",
        allowReconnect: false,
        body: { requestId: String(requestId || generateRequestId()), prompt: String(prompt ?? "") },
      },
    );

  const regenerateTurn = (cid, turnIndex, { requestId = generateRequestId() } = {}, streamOpts = {}) =>
    openSseStream(
      `/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/turns/${encodeURIComponent(String(turnIndex))}/regenerate`,
      {
        ...streamOpts,
        method: "POST",
        allowReconnect: false,
        body: { requestId: String(requestId || generateRequestId()) },
      },
    );

  const switchDraft = (cid, turnIndex, { draftIndex = 0 } = {}) =>
    requestJson(
      `/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/turns/${encodeURIComponent(String(turnIndex))}/draft`,
      {
        method: "POST",
        body: { draftIndex: Math.max(0, Math.floor(Number(draftIndex) || 0)) },
        context: "mutation",
      },
    );

  const modifyTurn = (cid, turnIndex, { requestId = generateRequestId(), style = "" } = {}, streamOpts = {}) => {
    const validStyle = assertEnumValue(style, VALID_MODIFY_STYLES, "modify.style");
    return openSseStream(
      `/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/turns/${encodeURIComponent(String(turnIndex))}/modify`,
      {
        ...streamOpts,
        method: "POST",
        allowReconnect: false,
        body: { requestId: String(requestId || generateRequestId()), style: validStyle },
      },
    );
  };

  const submitFeedback = (cid, turnIndex, { rating = "none" } = {}) => {
    const validRating = assertEnumValue(rating, VALID_FEEDBACK_RATINGS, "feedback.rating");
    return requestJson(
      `/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/turns/${encodeURIComponent(String(turnIndex))}/feedback`,
      {
        method: "POST",
        body: { rating: validRating },
        context: "mutation",
      },
    );
  };

  const shareConversation = (cid, { mode = "internal_link" } = {}) => {
    const validMode = assertEnumValue(mode, VALID_SHARE_MODES, "share.mode");
    return requestJson(`/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/share`, {
      method: "POST",
      body: { mode: validMode },
      context: "mutation",
    });
  };

  const approveResearchPlan = (
    cid,
    { requestId = generateRequestId(), action = "start", editedPlan = undefined } = {},
    streamOpts = {},
  ) => {
    const validAction = assertEnumValue(action, VALID_RESEARCH_ACTIONS, "research.action");
    const resolvedReqId = String(requestId || generateRequestId());
    return openSseStream(
      `/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/research/approve`,
      {
        ...streamOpts,
        method: "POST",
        allowReconnect: false,
        resumeGetUrlBuilder: (afterSeq) =>
          `/api/gemini/chat/stream/${encodeURIComponent(resolvedReqId)}?afterSeq=${Math.max(0, Number(afterSeq) || 0)}`,
        body: {
          requestId: resolvedReqId,
          action: validAction,
          ...(editedPlan !== undefined ? { editedPlan } : {}),
        },
      },
    );
  };

  const confirmTurnAction = (
    cid,
    turnIndex,
    { requestId = generateRequestId(), decision = "allow" } = {},
    streamOpts = {},
  ) => {
    const validDecision = assertEnumValue(decision, VALID_ACTION_DECISIONS, "confirmAction.decision");
    const resolvedReqId = String(requestId || generateRequestId());
    return openSseStream(
      `/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/turns/${encodeURIComponent(String(turnIndex))}/confirm-action`,
      {
        ...streamOpts,
        method: "POST",
        allowReconnect: false,
        resumeGetUrlBuilder: (afterSeq) =>
          `/api/gemini/chat/stream/${encodeURIComponent(resolvedReqId)}?afterSeq=${Math.max(0, Number(afterSeq) || 0)}`,
        body: {
          requestId: resolvedReqId,
          decision: validDecision,
        },
      },
    );
  };

  const triggerInteractiveCardAction = (
    cid,
    turnIndex,
    {
      requestId = generateRequestId(),
      cardId = "",
      cardTitle = "",
      cardKind = "",
      actionIndex = -1,
      actionLabel = "",
      elicitationAction = "",
      elicitationAnswers = null,
      inputValues = null,
    } = {},
    streamOpts = {},
  ) => {
    const resolvedReqId = String(requestId || generateRequestId());
    return openSseStream(
      `/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/turns/${encodeURIComponent(String(turnIndex))}/interactive-action`,
      {
        ...streamOpts,
        method: "POST",
        allowReconnect: false,
        resumeGetUrlBuilder: (afterSeq) =>
          `/api/gemini/chat/stream/${encodeURIComponent(resolvedReqId)}?afterSeq=${Math.max(0, Number(afterSeq) || 0)}`,
        body: {
          requestId: resolvedReqId,
          cardId: String(cardId ?? ""),
          cardTitle: String(cardTitle ?? ""),
          ...(cardKind ? { cardKind: String(cardKind) } : {}),
          actionIndex: Number.isInteger(Number(actionIndex)) ? Number(actionIndex) : -1,
          actionLabel: String(actionLabel ?? ""),
          ...(elicitationAction ? { elicitationAction: String(elicitationAction) } : {}),
          ...(Array.isArray(elicitationAnswers) ? { elicitationAnswers } : {}),
          ...(inputValues && typeof inputValues === "object" ? { inputValues } : {}),
        },
      },
    );
  };

  // ===== Task mode / computer panel =====
  const openTaskStream = (cid, streamOpts = {}) =>
    openSseStream(`/api/gemini/task/stream?cid=${encodeURIComponent(String(cid ?? ""))}`, {
      idleTimeoutMs: 0,
      ...streamOpts,
      method: "GET",
      allowReconnect: true,
    });
  const takeoverTask = (cid) =>
    requestJson("/api/gemini/task/takeover", {
      method: "POST",
      body: { cid: String(cid ?? "") },
      context: "mutation",
      timeoutMs: 20000,
    });
  const releaseTask = (cid, { reason = "released", useBeacon = false, force = false } = {}) => {
    const body = { cid: String(cid ?? ""), reason: String(reason || "released"), ...(force ? { force: true } : {}) };
    if (useBeacon) {
      const beaconFn = resolveSendBeacon();
      if (beaconFn) {
        const payload =
          typeof Blob === "function"
            ? new Blob([JSON.stringify(body)], { type: "text/plain" })
            : JSON.stringify(body);
        const ok = Boolean(beaconFn(resolveUrl("/api/gemini/task/release"), payload));
        return Promise.resolve({ ok, beacon: true });
      }
      return requestJson("/api/gemini/task/release", {
        method: "POST", body, keepalive: true, timeoutMs: 8000,
      });
    }
    return requestJson("/api/gemini/task/release", {
      method: "POST", body, context: "mutation", timeoutMs: 15000,
    });
  };
  const sendTaskInput = (cid, input = {}) =>
    requestJson("/api/gemini/task/input", {
      method: "POST",
      body: { cid: String(cid ?? ""), input: input && typeof input === "object" ? input : {} },
      context: "mutation",
      timeoutMs: 15000,
    });
  const watchConversation = (cid) =>
    requestJson(`/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/watch`, {
      method: "POST",
      body: {},
      context: "mutation",
      timeoutMs: 15000,
    });

  // ===== Canvas API =====
  const openCanvas = (cid, payload = {}, { signal = null } = {}) =>
    requestJson(`/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/canvas/open`, {
      method: "POST",
      body: payload,
      ...(signal ? { signal } : {}),
      context: "mutation",
    });
  const syncCanvas = (cid, payload = {}, streamOpts = {}) =>
    openSseStream(`/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/canvas/sync`, {
      ...streamOpts,
      method: "POST",
      allowReconnect: false,
      body: {
        requestId: generateRequestId(),
        ...payload,
      },
    });
  const exportCanvas = (cid, payload = {}) =>
    requestJson(`/api/gemini/conversations/${encodeURIComponent(String(cid ?? ""))}/canvas/export`, {
      method: "POST",
      body: payload,
      context: "mutation",
    });

  // ===== Secondary workspace feature API =====
  const getImagesStudio = () => requestJson("/api/gemini/nav/images");
  const generateStudioImage = (payload = {}, streamOpts = {}) => {
    const resolvedReqId = String(payload?.requestId || generateRequestId());
    return openSseStream("/api/gemini/images/generate", {
      ...streamOpts,
      method: "POST",
      allowReconnect: false,
      resumeGetUrlBuilder: (afterSeq) =>
        `/api/gemini/chat/stream/${encodeURIComponent(resolvedReqId)}?afterSeq=${Math.max(0, Number(afterSeq) || 0)}`,
      body: {
        ...payload,
        requestId: resolvedReqId,
      },
    });
  };

  const getDailyBrief = () => requestJson("/api/gemini/daily-brief");
  const refreshDailyBrief = () =>
    requestJson("/api/gemini/daily-brief/refresh", { method: "POST", context: "mutation" });

  const listGems = () => requestJson("/api/gemini/gems");
  const createGem = (payload = {}) =>
    requestJson("/api/gemini/gems", { method: "POST", body: payload, context: "mutation" });
  const updateGem = (id, patch = {}) =>
    requestJson(`/api/gemini/gems/${encodeURIComponent(String(id ?? ""))}`, {
      method: "PATCH",
      body: patch,
      context: "mutation",
    });
  const deleteGem = (id) =>
    requestJson(`/api/gemini/gems/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
      context: "mutation",
    });

  const listSavedInfo = () => requestJson("/api/gemini/saved-info");
  const createSavedInfo = (payload = {}) =>
    requestJson("/api/gemini/saved-info", { method: "POST", body: payload, context: "mutation" });
  const updateSavedInfo = (id, patch = {}) =>
    requestJson(`/api/gemini/saved-info/${encodeURIComponent(String(id ?? ""))}`, {
      method: "PATCH",
      body: patch,
      context: "mutation",
    });
  const deleteSavedInfo = (id) =>
    requestJson(`/api/gemini/saved-info/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
      context: "mutation",
    });

  const listExtensions = () => requestJson("/api/gemini/extensions");
  const toggleExtension = (id, enabled) =>
    requestJson(`/api/gemini/extensions/${encodeURIComponent(String(id ?? ""))}`, {
      method: "PATCH",
      body: { enabled: Boolean(enabled) },
      context: "mutation",
    });

  // ===== Admin console API (no plaintext secret writes; legacy deploy-command API removed) =====
  const getAdminOverview = () => requestJson("/api/admin/overview");
  const testAdminProxy = (payload = {}) =>
    requestJson("/api/admin/proxy/test", { method: "POST", body: payload });

  const listAdminUsers = () => requestJson("/api/admin/users");
  const createAdminUser = (payload = {}) =>
    requestJson("/api/admin/users", { method: "POST", body: payload, context: "mutation" });
  const updateAdminUser = (id, patch = {}) =>
    requestJson(`/api/admin/users/${encodeURIComponent(String(id ?? ""))}`, {
      method: "PATCH",
      body: patch,
      context: "mutation",
    });
  const deleteAdminUser = (id) =>
    requestJson(`/api/admin/users/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
      context: "mutation",
    });

  const listAdminSlots = () => requestJson("/api/admin/slots");
  const createAdminSlot = (payload = {}) =>
    requestJson("/api/admin/slots", { method: "POST", body: payload, context: "mutation" });
  const updateAdminSlot = (id, patch = {}) =>
    requestJson(`/api/admin/slots/${encodeURIComponent(String(id ?? ""))}`, {
      method: "PATCH",
      body: patch,
      context: "mutation",
    });
  const deleteAdminSlot = (id) =>
    requestJson(`/api/admin/slots/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
      context: "mutation",
    });
  const resetAdminSlot = (id) =>
    requestJson(`/api/admin/slots/${encodeURIComponent(String(id ?? ""))}/reset`, {
      method: "POST",
      context: "mutation",
    });

  const buildSlotLoginBasePath = (slotId, nodeId = "") => {
    const cleanSlot = encodeURIComponent(String(slotId ?? ""));
    const cleanNode = String(nodeId ?? "").trim();
    return cleanNode
      ? `/api/admin/cluster/nodes/${encodeURIComponent(cleanNode)}/slots/${cleanSlot}/login`
      : `/api/admin/slots/${cleanSlot}/login`;
  };

  const startSlotLogin = (slotId, payload = {}, opts = {}) => {
    const nodeId = String(opts?.nodeId ?? payload?.nodeId ?? "").trim();
    const cleanPayload = payload && typeof payload === "object" ? { ...payload } : {};
    delete cleanPayload.nodeId;
    return requestJson(`${buildSlotLoginBasePath(slotId, nodeId)}/start`, {
      method: "POST",
      body: cleanPayload,
      context: "mutation",
    });
  };

  const stopSlotLogin = (slotId, { useBeacon = false, nodeId = "" } = {}) => {
    const path = `${buildSlotLoginBasePath(slotId, nodeId)}/stop`;
    if (useBeacon) {
      const beaconFn = resolveSendBeacon();
      if (beaconFn) {
        const payload =
          typeof Blob === "function"
            ? new Blob(["{}"], { type: "application/json" })
            : "{}";
        const ok = Boolean(beaconFn(resolveUrl(path), payload));
        return Promise.resolve({ ok, beacon: true });
      }
      return requestJson(path, { method: "POST", body: {}, keepalive: true, timeoutMs: 8000 });
    }
    return requestJson(path, { method: "POST", body: {}, timeoutMs: 10000 });
  };

  const sendSlotLoginInput = (slotId, payload = {}, opts = {}) => {
    const nodeId = String(opts?.nodeId ?? "").trim();
    return requestJson(`${buildSlotLoginBasePath(slotId, nodeId)}/input`, {
      method: "POST",
      body: payload,
      context: "mutation",
    });
  };

  const getSlotLoginStatus = (slotId, { nodeId = "" } = {}) =>
    requestJson(`${buildSlotLoginBasePath(slotId, nodeId)}/status`);

  const openSlotLoginStream = (slotId, streamOpts = {}) => {
    const { nodeId = "", ...restOpts } = streamOpts || {};
    return openSseStream(`${buildSlotLoginBasePath(slotId, nodeId)}/stream`, {
      allowReconnect: true,
      ...restOpts,
      method: "GET",
    });
  };

  // ===== Multi-node cluster API (master slave-node management + slave connection secrets) =====
  const listClusterKeys = () => requestJson("/api/admin/cluster/keys");
  const createClusterKey = (payload = {}) =>
    requestJson("/api/admin/cluster/keys", { method: "POST", body: payload, context: "mutation" });
  const updateClusterKey = (id, patch = {}) =>
    requestJson(`/api/admin/cluster/keys/${encodeURIComponent(String(id ?? ""))}`, {
      method: "PATCH",
      body: patch,
      context: "mutation",
    });
  const deleteClusterKey = (id) =>
    requestJson(`/api/admin/cluster/keys/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
      context: "mutation",
    });

  const listClusterNodes = () => requestJson("/api/admin/cluster/nodes");
  const testClusterNode = (payload = {}) =>
    requestJson("/api/admin/cluster/nodes/test", { method: "POST", body: payload });
  const createClusterNode = (payload = {}) =>
    requestJson("/api/admin/cluster/nodes", { method: "POST", body: payload, context: "mutation" });
  const updateClusterNode = (id, patch = {}) =>
    requestJson(`/api/admin/cluster/nodes/${encodeURIComponent(String(id ?? ""))}`, {
      method: "PATCH",
      body: patch,
      context: "mutation",
    });
  const deleteClusterNode = (id) =>
    requestJson(`/api/admin/cluster/nodes/${encodeURIComponent(String(id ?? ""))}`, {
      method: "DELETE",
      context: "mutation",
    });
  const syncClusterNode = (id) =>
    requestJson(`/api/admin/cluster/nodes/${encodeURIComponent(String(id ?? ""))}/sync`, {
      method: "POST",
      body: {},
      context: "mutation",
    });
  const createRemoteNodeSlot = (nodeId, payload = {}) =>
    requestJson(`/api/admin/cluster/nodes/${encodeURIComponent(String(nodeId ?? ""))}/slots`, {
      method: "POST",
      body: payload,
      context: "mutation",
    });
  const resetRemoteNodeSlot = (nodeId, slotId) =>
    requestJson(
      `/api/admin/cluster/nodes/${encodeURIComponent(String(nodeId ?? ""))}/slots/${encodeURIComponent(String(slotId ?? ""))}/reset`,
      { method: "POST", body: {}, context: "mutation" },
    );
  const deleteRemoteNodeSlot = (nodeId, slotId) =>
    requestJson(
      `/api/admin/cluster/nodes/${encodeURIComponent(String(nodeId ?? ""))}/slots/${encodeURIComponent(String(slotId ?? ""))}`,
      { method: "DELETE", context: "mutation" },
    );

  const getAdminRelayConfig = () => requestJson("/api/admin/relay/config");

  const updateAdminRelayConfig = (patch = {}) => {
    if (patch && typeof patch === "object") {
      for (const key of Object.keys(patch)) {
        if (FORBIDDEN_RELAY_CONFIG_KEYS.has(key)) {
          return Promise.reject(
            new ApiError(UI_COPY.admin.secretMaskedNotice, {
              status: 403,
              code: "FORBIDDEN",
              userMessage: UI_COPY.admin.secretMaskedNotice,
              adminDetail: `Security policy forbids plaintext writes to sensitive field: ${key}`,
              retriable: false,
            }),
          );
        }
      }
    }
    return requestJson("/api/admin/relay/config", {
      method: "PUT",
      body: patch,
      context: "mutation",
    });
  };

  const rotateAdminRelaySecret = () =>
    requestJson("/api/admin/relay/rotate-secret", {
      method: "POST",
      body: {},
      context: "mutation",
    });

  // --- Multi-Slot Migration API ---

  return {
    requestJson,
    resetSessionState,
    setGatewayMode:(v)=>{gatewayMode=Boolean(v);if(!v)coolingNotified=false;},
    openSseStream,
    uploadFileStream,
    cancelFileUpload,
    fetchMediaWithRecovery,
    resolveRefreshedMediaUrl,
    resolveUrl,
    getHealth,
    login,
    selectSlot,
    logout,
    getMe,
    getGeminiStatus,
    getQuota,
    getSlotQuotas,
    getSlotQuotasSwr,
    streamSlotQuotas,
    getModels,
    listConversations,
    getConversation,
    renameConversation,
    pinConversation,
    deleteConversation,
    disposeTempChat,
    refreshMediaTokens,
    streamChat,
    resumeChatStream,
    getChatStreamStatus,
    stopGeneration,
    editTurn,
    regenerateTurn,
    switchDraft,
    modifyTurn,
    submitFeedback,
    shareConversation,
    approveResearchPlan,
    confirmTurnAction,
    triggerInteractiveCardAction,
    openTaskStream,
    takeoverTask,
    releaseTask,
    sendTaskInput,
    watchConversation,
    openCanvas,
    syncCanvas,
    exportCanvas,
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
    getAdminOverview,
    testAdminProxy,
    listAdminUsers,
    createAdminUser,
    updateAdminUser,
    deleteAdminUser,
    listAdminSlots,
    createAdminSlot,
    updateAdminSlot,
    deleteAdminSlot,
    resetAdminSlot,
    startSlotLogin,
    stopSlotLogin,
    sendSlotLoginInput,
    getSlotLoginStatus,
    openSlotLoginStream,
    listClusterKeys,
    createClusterKey,
    updateClusterKey,
    deleteClusterKey,
    listClusterNodes,
    testClusterNode,
    createClusterNode,
    updateClusterNode,
    deleteClusterNode,
    syncClusterNode,
    createRemoteNodeSlot,
    resetRemoteNodeSlot,
    deleteRemoteNodeSlot,
    getAdminRelayConfig,
    updateAdminRelayConfig,
    rotateAdminRelaySecret,
  };
}

export const apiClient = createApiClient();
