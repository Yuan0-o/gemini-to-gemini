import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { proxyStreamRequest } from "./proxy-net.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  RELAY_ERROR_CODES,
  createRelayError,
  isAllowedGoogleHost,
  isAllowedGoogleUrl,
  isSameGoogleSite,
  sanitizeMediaFilename,
  sanitizeMimeType,
} from "./relay-provider.mjs";
import {
  MAX_CANVAS_CONTENT_BYTES,
  BROWSER_TURN_EXTRACTOR_SCRIPT,
  classifyCanvasArtifact,
  createStableId,
  hydrateMultiStepElicitationCard,
  normalizeExtractedTurn,
  resolveInteractiveGenUiFrames,
} from "./turn-extractor.mjs";
import {
  TurnDeltaTracker,
  buildStreamGenerateRequest,
  executeStreamGenerateRpc,
  normalizeRpcTools,
  normalizeThinkingLevel,
} from "./stream-rpc-parser.mjs";
import { x11SubmitPromptOnPage, x11AttachFilesOnPage, x11ClickElementOnPage, x11ReadActiveToolsOnPage } from "./x11-native-input.mjs";
import { isGoogleAuthUrl } from "./gemini-auth-state.mjs";
import { coerceModelForTier } from "./model-tier.mjs";
import { startAttachProgress } from "./attach-progress.mjs";
import {
  COMPOSER_EDITOR_SELECTOR,
  READ_COMPOSER_TEXT_FN,
  FOCUS_COMPOSER_END_FN,
  CLEAR_COMPOSER_TEXT_FN,
  INSERT_COMPOSER_TEXT_FN,
  promptPresentInEditor,
} from "./composer-prompt.mjs";
import {
  READ_ATTACHMENT_STATE_FN,
  evaluateAttachmentSettle,
  attachmentSettleTimeoutMs,
  attachmentSeenTimeoutMs,
} from "./attachment-settle.mjs";

/**
 * M04 Chat Streaming, Bidirectional Stop, Branch Editing, Draft Switching,
 * Response Style Modification, Upstream Feedback, Share Links, Canvas Sync/Export,
 * and Deep Research Plan Approval.
 *
 * Strictly decoupled: communicates with slot lifecycle, queues, cookies, media signing,
 * abort controllers, cache invalidation, and temporary session isolation solely through
 * the injected SlotRuntimeContext alongside M01 and M02 primitives.
 */

export const SSE_HEARTBEAT_INTERVAL_MS = 15_000;
export const MUTATION_FALLBACK_POLL_MS = 80;
export const DEFAULT_CHAT_TIMEOUT_MS = 180_000;
export const DEFAULT_TASK_TIMEOUT_MS = 600_000;

export const VALID_CHAT_MODES = Object.freeze(["chat"]);
export const VALID_THINKING_LEVELS = Object.freeze(["fast", "balanced", "deep"]);
export const VALID_CHAT_TOOLS = Object.freeze([
  "deep_research",
  "image_gen",
  "video_gen",
  "music_gen",
  "guided_learning",
]);
export const VALID_MODIFY_STYLES = Object.freeze([
  "shorter",
  "longer",
  "simpler",
  "casual",
  "professional",
]);
export const VALID_FEEDBACK_RATINGS = Object.freeze(["up", "down", "none"]);
export const VALID_SHARE_MODES = Object.freeze(["upstream_public", "internal_link"]);
export const VALID_RESEARCH_ACTIONS = Object.freeze(["start", "edit", "cancel"]);
export const SHARE_VISIBILITY_LABELS = Object.freeze({
  upstream_public: "Public link, anyone can view",
  internal_link: "Visible to signed-in members of this site",
});
export const CHAT_SSE_EVENTS = Object.freeze([
  "queue",
  "status",
  "thinking",
  "delta",
  "citations",
  "rich_cards",
  "media",
  "research_plan",
  "action_confirmation",
  "interactive_cards",
  "done",
  "error",
]);

const GEMINI_DEFAULT_ORIGIN = "https://gemini.google.com";
const MAX_STOPPED_HISTORY = 512;
const MUTATION_BRIDGE_FN = "__gemM04MutationSignal";
const KNOWN_RELAY_CODES = new Set(RELAY_ERROR_CODES);

const THINKING_LEVEL_MATCHERS = Object.freeze({
  fast: ["fast", "low", "快速", "低"],
  balanced: ["balanced", "medium", "均衡", "中"],
  deep: ["deep", "high", "深度思考", "深度", "高"],
});

// Upstream tool vocabulary, English + Chinese: the account-level language can
// override the browser locale, so menu/chip matching must cover both. Menu
// matching scores exact phrases above bare substrings and excludes
// upload/template-style entries (see configurePageComposer).
const TOOL_LABEL_MATCHERS = Object.freeze({
  canvas: ["canvas", "画布协作", "画布"], // stale-chip detection only; Canvas tool removed
  deep_research: ["deep_research", "deep research", "深度研究", "深入研究"],
  image_gen: [
    "image_gen",
    "create image",
    "create images",
    "generate image",
    "generate images",
    "image generation",
    "make image",
    "draw image",
    "images",
    "image",
    "生成图像",
    "生成图片",
    "创建图片",
    "创建图像",
    "图片生成",
    "图像生成",
    "生成图",
    "绘图",
    "作图",
    "画图",
  ],
  video_gen: ["video_gen", "create video", "create videos", "generate video", "generate videos", "video generation", "videos", "video", "生成视频", "创建视频", "制作视频", "视频生成"],
  music_gen: ["music_gen", "create music", "generate music", "music generation", "music", "生成音乐", "创建音乐", "制作音乐", "音乐生成"],
  guided_learning: ["guided_learning", "guided learning", "引导式学习", "指导式学习"],
});

// Specific active-chip identity per tool: a Deselect/Remove （取消选择/移除）
// button naming the tool, or a companion chip labelled with the tool. A bare
// `input-companion-chip` from some other tool must never count.
const TOOL_CHIP_SPECS = Object.freeze({
  canvas: Object.freeze({
    chipWords: Object.freeze(["canvas", "画布"]),
    chipPhrases: Object.freeze(["canvas", "画布协作", "画布"]),
  }),
  deep_research: Object.freeze({
    chipWords: Object.freeze(["deep research", "research", "深度研究", "深入研究"]),
    chipPhrases: Object.freeze(["deep research", "深度研究", "深入研究"]),
  }),
  image_gen: Object.freeze({
    chipWords: Object.freeze(["image", "images", "图片", "图像"]),
    chipPhrases: Object.freeze(["create image", "create images", "images", "image", "创建图片", "创建图像", "图片", "图像", "生成图像", "生成图片"]),
  }),
  video_gen: Object.freeze({
    chipWords: Object.freeze(["video", "videos", "视频"]),
    chipPhrases: Object.freeze(["create video", "video", "videos", "创建视频", "视频", "生成视频"]),
  }),
  music_gen: Object.freeze({
    chipWords: Object.freeze(["music", "音乐"]),
    chipPhrases: Object.freeze(["create music", "music", "创建音乐", "音乐", "生成音乐"]),
  }),
  guided_learning: Object.freeze({
    chipWords: Object.freeze(["guided learning", "learning", "引导式学习", "指导式学习"]),
    chipPhrases: Object.freeze(["guided learning", "引导式学习", "指导式学习"]),
  }),
});

const TOOL_MENU_EXCLUDE_WORDS = Object.freeze([
  "upload",
  "drive",
  "photos",
  "template",
  "notebook",
  "上传",
  "模板",
]);

export const MEDIA_GEN_TOOLS = Object.freeze(["image_gen", "video_gen", "music_gen"]);
const LONG_RUNNING_CHAT_TOOLS = Object.freeze(["video_gen", "music_gen", "deep_research"]);

/** Media kinds a tool request is expected to produce (music may arrive as MP4). */
export function expectedMediaKindsForTools(tools = []) {
  const list = Array.isArray(tools) ? tools : [];
  const kinds = [];
  if (list.includes("image_gen")) kinds.push("image");
  if (list.includes("video_gen")) kinds.push("video");
  if (list.includes("music_gen")) kinds.push("audio", "video");
  return [...new Set(kinds)];
}

export function turnHasExpectedMedia(turn, expectKinds = []) {
  if (!Array.isArray(expectKinds) || expectKinds.length === 0) return false;
  const media = Array.isArray(turn?.media) ? turn.media : [];
  return media.some((m) => expectKinds.includes(String(m?.kind || "").toLowerCase()));
}

/**
 * Timing contract for a chat send. Route callers may pass `timeoutMs`
 * (undefined = default); for long-running tools it is treated as a floor and
 * raised to the tool minimum, so a route-side 180s can never truncate a
 * minutes-long video/music/research generation. Pass a larger value to
 * extend further. Stall windows are generous for media/research, and stall
 * auto-resend is disabled for long-running tools (a resend would duplicate
 * the generation and burn quota).
 */
export function resolveChatToolTiming({ tools = [], timeoutMs = undefined, model = "" } = {}) {
  const list = (Array.isArray(tools) ? tools : []).filter((t) => VALID_CHAT_TOOLS.includes(t));
  const longRunning = list.some((t) => LONG_RUNNING_CHAT_TOOLS.includes(t));
  const minimumTimeoutMs = longRunning
    ? DEFAULT_TASK_TIMEOUT_MS
    : list.includes("image_gen")
      ? 300_000
      : DEFAULT_CHAT_TIMEOUT_MS;
  const requested = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  const effectiveTimeoutMs = Math.max(requested || DEFAULT_CHAT_TIMEOUT_MS, minimumTimeoutMs);
  const isSlowReasoningModel = /^(?:neon|pro|thinking|deep)/i.test(String(model || "").trim());
  const stallTimeoutMs = longRunning
    ? 120_000
    : list.includes("image_gen")
      ? 65_000
      : isSlowReasoningModel
        ? 45_000
        : 28_000;
  return {
    timeoutMs: effectiveTimeoutMs,
    minimumTimeoutMs,
    stallTimeoutMs,
    allowStallRetry: !longRunning,
    longRunning,
    mediaKinds: expectedMediaKindsForTools(list),
    mediaGraceMs: list.includes("video_gen") || list.includes("music_gen") ? 90_000 : list.includes("image_gen") ? 45_000 : 0,
  };
}

const PLACEHOLDER_MEDIA_TEXT_RE =
  /(generating|creating|drawing|composing|rendering|please wait|正在生成|生成中|创作中|绘制中|请稍候|稍等)/i;

/**
 * Decides whether a media-tool turn may settle. Pure logic for unit tests.
 * - Expected media present: settle.
 * - Pending placeholder with an active generation signal: hold (bounded by
 *   the loop deadline).
 * - Pending/extraction-dropped media with no active signal: hold for a
 *   bounded grace, then fail loudly instead of done with media=[].
 * - Settled text answer (e.g. upstream refusal) after grace: settle with the
 *   text so the user sees the explanation.
 */
export function assessExpectedMediaWait({
  expectKinds = [],
  media = [],
  rawMediaCount = 0,
  hasPendingGenMedia = false,
  hasActiveGenerationSignal = false,
  markdown = "",
  graceElapsedMs = 0,
  graceMs = 0,
  awaitingConfirmation = false,
} = {}) {
  if (!Array.isArray(expectKinds) || expectKinds.length === 0 || awaitingConfirmation) {
    return { hold: false, fail: false, reason: "not_expected" };
  }
  if (turnHasExpectedMedia({ media }, expectKinds)) {
    return { hold: false, fail: false, reason: "media_present" };
  }
  const rawDropped = Number(rawMediaCount) > 0;
  // A clear upstream refusal will never produce media: settle with the text
  // immediately instead of holding the full grace.
  const earlyText = String(markdown || "").trim();
  if (
    !hasPendingGenMedia &&
    !rawDropped &&
    earlyText.length >= 40 &&
    /(i can'?t|i cannot|unable to|not able to|policy|抱歉|无法|不能生成|无法生成)/i.test(earlyText)
  ) {
    return { hold: false, fail: false, reason: "text_answer_without_media" };
  }
  // Upstream is still generating (stop button / spinner / busy target):
  // never settle text-only, even if the pending-media placeholder was not
  // recognized. The image card often mounts after the text description;
  // settling here returned the description with no image. Bounded by the
  // loop deadline.
  if (hasActiveGenerationSignal) {
    return { hold: true, fail: false, reason: "pending_media" };
  }
  const graceLimit = hasPendingGenMedia
    ? rawDropped
      ? Math.max(Number(graceMs) || 20_000, 1)
      : Math.max(Number(graceMs) || 0, 180_000)
    : rawDropped
      ? Math.max(Number(graceMs) || 20_000, 1)
      : Math.max(Number(graceMs) || 0, 0);
  if (Number(graceElapsedMs) < graceLimit) {
    return { hold: true, fail: false, reason: hasPendingGenMedia ? "pending_media_grace" : "media_grace" };
  }
  if (rawDropped) {
    return { hold: false, fail: true, reason: "media_extraction_failed" };
  }
  const text = String(markdown || "").trim();
  if (hasPendingGenMedia || !text || (text.length <= 240 && PLACEHOLDER_MEDIA_TEXT_RE.test(text))) {
    return { hold: false, fail: true, reason: "media_missing" };
  }
  // Text claims media was generated but none was extracted: that is an
  // extraction failure, not a text answer. Fail loudly (retryable) instead
  // of done with the description and no image.
  if (
    /(generated|created|here(?:'s| is) (?:your|the|an?))\b[^.。]{0,60}\b(image|photo|picture|video|song|music|track)\b/i.test(text) ||
    /(生成|创建)了[^。]{0,40}(图片|照片|图像|视频|音乐|歌曲)/.test(text) ||
    /这是[^。]{0,30}(图片|照片|图像)/.test(text)
  ) {
    return { hold: false, fail: true, reason: "media_extraction_failed" };
  }
  return { hold: false, fail: false, reason: "text_answer_without_media" };
}

// Confirmation-card button classification. One-time Allow is always preferred;
// "Always allow" is only chosen when it is the sole allow option, so a single
// user approval never silently grants a standing permission upstream.
const CONFIRM_NEG_RE = /don'?t allow|do not allow|deny|decline|cancel|拒绝|不允许|取消/i;
const CONFIRM_ALLOW_ONCE_RE =
  /^(?:allow|allow\s*once|allow\s*this\s*time|confirm|approve|允许|本次允许|允许一次|确认|同意)$/i;
const CONFIRM_ALLOW_ALWAYS_RE =
  /^(?:always\s*allow|allow\s*always|allow\s*for\s*this\s*(?:chat|conversation|session)|allow\s*all|始终允许|总是允许|在此对话中允许|全部允许)$/i;

export function chooseConfirmationButtonIndex(labels = [], decision = "allow") {
  const clean = (Array.isArray(labels) ? labels : []).map((l) => String(l || "").replace(/\s+/g, " ").trim());
  if (decision !== "allow") {
    return clean.findIndex((l) => CONFIRM_NEG_RE.test(l));
  }
  const onceIdx = clean.findIndex((l) => !CONFIRM_NEG_RE.test(l) && CONFIRM_ALLOW_ONCE_RE.test(l));
  if (onceIdx >= 0) return onceIdx;
  // Generic primary action (e.g. "Continue") before any standing grant.
  const genericIdx = clean.findIndex(
    (l) => l && !CONFIRM_NEG_RE.test(l) && !CONFIRM_ALLOW_ALWAYS_RE.test(l) && /^(?:continue|proceed|ok|yes|继续|好的|是)$/i.test(l)
  );
  if (genericIdx >= 0) return genericIdx;
  return clean.findIndex((l) => !CONFIRM_NEG_RE.test(l) && CONFIRM_ALLOW_ALWAYS_RE.test(l));
}

function logMediaToolOutcome(event, fields = {}) {
  // Tool names/counts only — never prompt or attachment content.
  try {
    console.info(`[slot-chat] ${event}`, fields);
  } catch {}
}

const MODIFY_STYLE_MATCHERS = Object.freeze({
  shorter: ["shorter", "更简短", "简短"],
  longer: ["longer", "更详细", "详细"],
  simpler: ["simpler", "更简洁", "简洁"],
  casual: ["more casual", "casual", "更通俗", "通俗", "轻松"],
  professional: ["more professional", "professional", "更专业", "专业"],
});

const SOURCE_FORMAT_TABLE = Object.freeze({
  javascript: { ext: "js", mime: "text/javascript; charset=utf-8" },
  js: { ext: "js", mime: "text/javascript; charset=utf-8" },
  mjs: { ext: "mjs", mime: "text/javascript; charset=utf-8" },
  typescript: { ext: "ts", mime: "text/typescript; charset=utf-8" },
  ts: { ext: "ts", mime: "text/typescript; charset=utf-8" },
  jsx: { ext: "jsx", mime: "text/jsx; charset=utf-8" },
  react: { ext: "jsx", mime: "text/jsx; charset=utf-8" },
  tsx: { ext: "tsx", mime: "text/tsx; charset=utf-8" },
  python: { ext: "py", mime: "text/x-python; charset=utf-8" },
  py: { ext: "py", mime: "text/x-python; charset=utf-8" },
  html: { ext: "html", mime: "text/html; charset=utf-8" },
  genui: { ext: "html", mime: "text/html; charset=utf-8" },
  chart: { ext: "html", mime: "text/html; charset=utf-8" },
  svg: { ext: "svg", mime: "image/svg+xml; charset=utf-8" },
  css: { ext: "css", mime: "text/css; charset=utf-8" },
  json: { ext: "json", mime: "application/json; charset=utf-8" },
  markdown: { ext: "md", mime: "text/markdown; charset=utf-8" },
  md: { ext: "md", mime: "text/markdown; charset=utf-8" },
  document: { ext: "md", mime: "text/markdown; charset=utf-8" },
  bash: { ext: "sh", mime: "text/x-shellscript; charset=utf-8" },
  sh: { ext: "sh", mime: "text/x-shellscript; charset=utf-8" },
  sql: { ext: "sql", mime: "application/sql; charset=utf-8" },
  go: { ext: "go", mime: "text/x-go; charset=utf-8" },
  rust: { ext: "rs", mime: "text/x-rustsrc; charset=utf-8" },
  rs: { ext: "rs", mime: "text/x-rustsrc; charset=utf-8" },
  java: { ext: "java", mime: "text/x-java-source; charset=utf-8" },
  cpp: { ext: "cpp", mime: "text/x-c++src; charset=utf-8" },
  c: { ext: "c", mime: "text/x-csrc; charset=utf-8" },
  yaml: { ext: "yaml", mime: "text/yaml; charset=utf-8" },
  yml: { ext: "yml", mime: "text/yaml; charset=utf-8" },
  xml: { ext: "xml", mime: "application/xml; charset=utf-8" },
});

// Per-runtime and per-page WeakMaps: zero cross-slot global business state, automatic GC cleanup.
const runtimeStates = new WeakMap();
const pageMutationBridges = new WeakMap();

function getRuntimeState(runtime) {
  if (!runtime || typeof runtime !== "object") {
    throw createRelayError(500, "PROXY_10808_ERROR", "The slot runtime context is unavailable");
  }
  let state = runtimeStates.get(runtime);
  if (!state) {
    state = {
      activeStreams: new Map(),
      stopInFlight: new Map(),
      stoppedRequestIds: new Set(),
    };
    runtimeStates.set(runtime, state);
  }
  return state;
}

function markStoppedRequestId(state, requestId) {
  const id = String(requestId || "").trim();
  if (!id) return;
  if (state.stoppedRequestIds.has(id)) {
    state.stoppedRequestIds.delete(id);
  }
  state.stoppedRequestIds.add(id);
  while (state.stoppedRequestIds.size > MAX_STOPPED_HISTORY) {
    const oldest = state.stoppedRequestIds.values().next().value;
    state.stoppedRequestIds.delete(oldest);
  }
}

function generateRequestId(prefix = "req") {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
}

function normalizeCid(raw) {
  return String(raw ?? "").trim().replace(/^c_/, "");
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

function isAbortError(err) {
  return Boolean(err && (err.name === "AbortError" || err.code === "ABORT_ERR"));
}

const RELAY_CODE_DEFAULT_STATUS = Object.freeze({
  UPSTREAM_BUSY: 503,
  UPSTREAM_TIMEOUT: 504,
  SLOT_AUTH_EXPIRED: 401,
  MEDIA_TOKEN_EXPIRED: 410,
  UNSUPPORTED_FILE: 415,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  PROXY_10808_ERROR: 502,
  TOOL_ACTIVATION_FAILED: 502,
});

/**
 * Classify a raw slot error into a relay error. UPSTREAM_BUSY is only
 * produced on positive evidence (explicit busy code, 429/503, queue/lock,
 * rate-limit/captcha text) — never as the unknown-error fallback. The old
 * fallback masked every unrecognized throw (tool activation without a
 * status, prompt-not-in-composer, transient Playwright evaluate failures
 * during upstream navigation) as "upstream busy" seconds after a
 * successful tool activation, while upstream had in fact generated.
 * Diagnostic log carries the matched category only, never message content.
 */
export function normalizeActionError(
  err,
  fallbackStatus = 502,
  fallbackCode = "PROXY_10808_ERROR",
  fallbackMessage = "The upstream service is temporarily unavailable. Please try again later."
) {
  const rawCode = String(err?.code || "");
  if (rawCode === "PROMPT_NOT_IN_COMPOSER") {
    logMediaToolOutcome("error_classified", { reason: "prompt_not_in_composer", toCode: "PROXY_10808_ERROR" });
    return createRelayError(502, "PROXY_10808_ERROR", String(err?.message || fallbackMessage), err);
  }
  if (err && typeof err === "object" && KNOWN_RELAY_CODES.has(err.code)) {
    if (Number.isInteger(err.status)) return err;
    // Known code without a status: preserve identity, fill the status.
    err.status = RELAY_CODE_DEFAULT_STATUS[err.code] || fallbackStatus;
    return err;
  }
  const msg = String(err?.message || "");
  const status = Number(err?.status) || 0;
  const classify = (reason, outStatus, outCode, outMessage) => {
    logMediaToolOutcome("error_classified", {
      reason,
      fromCode: rawCode || undefined,
      fromStatus: status || undefined,
      toCode: outCode,
    });
    return createRelayError(outStatus, outCode, outMessage, err);
  };
  if (status === 429 || status === 503 || /too many requests|rate.?limit|quota|busy|锁定|接管|captcha|unusual traffic/i.test(msg)) {
    return classify("busy_evidence", 503, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.");
  }
  if (/timeout|timed out|超时/i.test(msg)) {
    return classify("timeout_text", 504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.");
  }
  if (/auth|login|sign.?in|登录|SNlM0e|401/i.test(msg)) {
    return classify("auth_text", 401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
  }
  if (/not found|未找到|未能定位|不存在|404/i.test(msg)) {
    return classify("not_found_text", 404, "NOT_FOUND", msg || "The target content was not found");
  }
  if (/proxy|socks|10808|ECONNREFUSED|ECONNRESET|ENOTFOUND|EPIPE|sorry/i.test(msg)) {
    return classify("proxy_text", 502, "PROXY_10808_ERROR", "The local 10808 relay channel is not connected. Ask an administrator to check the proxy service.");
  }
  return classify("unknown_fallback", fallbackStatus, fallbackCode, msg || fallbackMessage);
}

/**
 * Category for a transient snapshot-read failure, or null when the error
 * is not a known navigation/context race. Category only — never content.
 */
export function classifyTransientSnapshotError(err) {
  const msg = String(err?.message || err || "");
  if (/execution context was destroyed|context was destroyed/i.test(msg)) return "context_destroyed";
  if (/frame was detached|frame.*detached/i.test(msg)) return "frame_detached";
  if (/navigat/i.test(msg)) return "navigation";
  if (/target (page|closed)|page closed|browser has been closed|target closed/i.test(msg)) return "target_closed";
  if (/protocol error|session closed|connection closed/i.test(msg)) return "protocol_error";
  return null;
}

function isPageClosed(page) {
  if (!page) return true;
  if (typeof page.isClosed === "function") {
    try {
      return Boolean(page.isClosed());
    } catch {
      return true;
    }
  }
  return false;
}

function createLinkedController(externalSignal) {
  const controller = new AbortController();
  let onExternalAbort = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else if (typeof externalSignal.addEventListener === "function") {
      onExternalAbort = () => {
        if (!controller.signal.aborted) {
          controller.abort(externalSignal.reason);
        }
      };
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  return {
    controller,
    cleanup() {
      if (externalSignal && onExternalAbort && typeof externalSignal.removeEventListener === "function") {
        externalSignal.removeEventListener("abort", onExternalAbort);
        onExternalAbort = null;
      }
    },
  };
}

function assertNonEmptyCid(cid) {
  const clean = normalizeCid(cid);
  if (!clean) {
    throw createRelayError(400, "FORBIDDEN", "Missing a valid chat identifier cid");
  }
  return clean;
}

function assertNonNegativeInteger(value, fieldName) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) {
    throw createRelayError(400, "FORBIDDEN", `Parameter ${fieldName} must be a non-negative integer`);
  }
  return num;
}

function assertRuntimeAvailable(runtime, { cid = "", userId = "", requiresPageNavigation = true } = {}) {
  if (!runtime || typeof runtime !== "object") {
    throw createRelayError(500, "PROXY_10808_ERROR", "The slot runtime context is unavailable");
  }
  if (typeof runtime.isLoginLocked === "function" && runtime.isLoginLocked()) {
    throw createRelayError(503, "UPSTREAM_BUSY", "This account slot is undergoing remote sign-in verification. Please try again later.");
  }
}

async function awaitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    throw createAbortError(signal.reason || "USER_STOP");
  }
  let onAbort = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        onAbort = () => reject(createAbortError(signal.reason || "USER_STOP"));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } catch (err) {
    Promise.resolve(promise).catch(() => {});
    throw err;
  } finally {
    if (onAbort && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
      onAbort = null;
    }
  }
}

function createQueuePositionHandler(tripletEmitter) {
  return ({ position = 0, aheadCount = position } = {}) => {
    tripletEmitter.emitEvent("queue", {
      position: Math.max(0, Math.floor(Number(position) || 0)),
      aheadCount: Math.max(0, Math.floor(Number(aheadCount) || 0)),
    });
  };
}

function safeInvalidateConvCache(runtime, cid, { isTemporary = false } = {}) {
  const cleanCid = normalizeCid(cid);
  if (!cleanCid || isTemporary) return;
  if (typeof runtime?.isTempSession === "function" && runtime.isTempSession(cleanCid)) return;
  try {
    runtime?.invalidateConvCache?.(cleanCid);
  } catch {
    // Cache invalidation must never corrupt completed upstream actions
  }
}

function normalizeUploadList(uploads) {
  if (!Array.isArray(uploads) || uploads.length === 0) return [];
  const normalized = [];
  for (const item of uploads) {
    if (!item || typeof item !== "object") continue;
    const uploadPath = String(item.uploadPath || item.remoteFileId || "").trim();
    if (!uploadPath) {
      throw createRelayError(400, "UNSUPPORTED_FILE", "The attachment is missing a valid streaming upload path. Please upload it again.");
    }
    const name = sanitizeMediaFilename(item.name || item.filename || "attachment.bin", "attachment.bin");
    const mimeType = sanitizeMimeType(item.mimeType || item.type || "application/octet-stream");
    const size = Math.max(0, Number(item.size) || 0);
    normalized.push({
      uploadId: String(item.uploadId || ""),
      uploadPath,
      name,
      mimeType,
      size,
    });
  }
  return normalized;
}

function hasInlineFilesPayload(inlineFiles) {
  if (inlineFiles === undefined || inlineFiles === null) return false;
  if (Array.isArray(inlineFiles)) return inlineFiles.length > 0;
  if (typeof inlineFiles === "string") return inlineFiles.trim().length > 0;
  if (typeof inlineFiles === "object") return Object.keys(inlineFiles).length > 0;
  return Boolean(inlineFiles);
}

// ============================================================================
// Validation & Heartbeat Exports
// ============================================================================

export function validateModifyStyle(style) {
  const norm = String(style ?? "").trim().toLowerCase();
  if (!VALID_MODIFY_STYLES.includes(norm)) {
    throw createRelayError(
      400,
      "FORBIDDEN",
      `Unsupported reply adjustment style (allowed: ${VALID_MODIFY_STYLES.join(" / ")})`
    );
  }
  return norm;
}

export function validateFeedbackRating(rating) {
  const norm = String(rating ?? "").trim().toLowerCase();
  if (!VALID_FEEDBACK_RATINGS.includes(norm)) {
    throw createRelayError(
      400,
      "FORBIDDEN",
      `Unsupported feedback rating type (allowed: ${VALID_FEEDBACK_RATINGS.join(" / ")})`
    );
  }
  return norm;
}

export function validateShareMode(mode) {
  const norm = String(mode ?? "").trim().toLowerCase();
  if (!VALID_SHARE_MODES.includes(norm)) {
    throw createRelayError(
      400,
      "FORBIDDEN",
      `Unsupported share mode (allowed: ${VALID_SHARE_MODES.join(" / ")})`
    );
  }
  return norm;
}

export function validateResearchAction(action) {
  const norm = String(action ?? "").trim().toLowerCase();
  if (!VALID_RESEARCH_ACTIONS.includes(norm)) {
    throw createRelayError(
      400,
      "FORBIDDEN",
      `Unsupported deep research approval action (allowed: ${VALID_RESEARCH_ACTIONS.join(" / ")})`
    );
  }
  return norm;
}

export function startSseHeartbeat(emit, { intervalMs = SSE_HEARTBEAT_INTERVAL_MS, signal = null } = {}) {
  const parsed = Number(intervalMs);
  const safeInterval = Number.isFinite(parsed) && parsed > 0 ? Math.max(10, Math.trunc(parsed)) : SSE_HEARTBEAT_INTERVAL_MS;
  let count = 0;
  let stopped = false;
  let timer = null;

  const sendBeat = () => {
    if (stopped) return;
    count += 1;
    try {
      if (emit && typeof emit.writeComment === "function") {
        emit.writeComment(": keep-alive\n\n");
      } else if (emit && typeof emit.write === "function") {
        emit.write(": keep-alive\n\n");
      } else if (typeof emit === "function") {
        emit("heartbeat", { comment: ": keep-alive\n\n" });
      }
    } catch {
      // Downstream already closed; stop quietly
      stop();
    }
  };

  const onAbort = () => {
    stop();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
    }
  };

  if (signal?.aborted) {
    stopped = true;
  } else {
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setInterval(sendBeat, safeInterval);
    timer.unref?.();
  }

  return {
    stop,
    getCount: () => count,
  };
}

// ============================================================================
// Triplet Emitter & Browser Helpers
// ============================================================================

function createTripletEmitter(rawEmit, { userId = "", cid = "", requestId = "" } = {}) {
  let currentCid = normalizeCid(cid);
  const safeUserId = String(userId || "");
  const safeRequestId = String(requestId || "");

  const emitEvent = (eventName, data = {}) => {
    const payload = data && typeof data === "object" ? data : {};
    const resolvedCid = normalizeCid(payload.cid || currentCid);
    if (resolvedCid && !currentCid) {
      currentCid = resolvedCid;
    }
    const enriched = {
      ...payload,
      userId: safeUserId,
      cid: resolvedCid,
      requestId: safeRequestId,
    };
    try {
      if (typeof rawEmit === "function") {
        rawEmit(eventName, enriched);
      } else if (rawEmit && typeof rawEmit.emit === "function") {
        rawEmit.emit(eventName, enriched);
      }
    } catch {
      // Ignore closed client writer errors; upstream lifecycle continues cleanup cleanly
    }
    return enriched;
  };

  return {
    emitEvent,
    getCid: () => currentCid,
    setCid: (nextCid) => {
      const clean = normalizeCid(nextCid);
      if (clean) currentCid = clean;
      return currentCid;
    },
    getTriplet: () => ({
      userId: safeUserId,
      cid: currentCid,
      requestId: safeRequestId,
    }),
  };
}

function resolveQueueOuterTimeoutMs(innerTimeoutMs, { allowExtendedTimeout = false } = {}) {
  const base = Number(innerTimeoutMs);
  if (!Number.isFinite(base) || base <= 0) return innerTimeoutMs;
  if (base >= DEFAULT_TASK_TIMEOUT_MS || (allowExtendedTimeout && base >= 60_000)) {
    return Math.max(base, MAX_ACTIVE_TASK_EXTENDED_TIMEOUT_MS) + 30_000;
  }
  return base;
}

async function runInRuntimeQueue(runtime, taskFn, queueOpts = {}) {
  const effectiveQueueOpts =
    queueOpts && typeof queueOpts === "object" && queueOpts.timeoutMs !== undefined
      ? {
          ...queueOpts,
          timeoutMs: resolveQueueOuterTimeoutMs(queueOpts.timeoutMs, {
            allowExtendedTimeout: Boolean(queueOpts.allowExtendedTimeout),
          }),
        }
      : queueOpts;
  if (typeof runtime?.runConcurrentPageTask === "function") {
    return runtime.runConcurrentPageTask((scopedRuntime) => taskFn(scopedRuntime), effectiveQueueOpts);
  }
  if (typeof runtime.enqueue === "function") {
    return runtime.enqueue(() => taskFn(runtime), effectiveQueueOpts);
  }
  return taskFn(runtime);
}

function resolveAppOrigin(page, runtime) {
  const explicitOrigin = String(runtime?.appOrigin || "").trim().replace(/\/+$/, "");
  if (explicitOrigin && /^https?:\/\//i.test(explicitOrigin)) {
    return explicitOrigin;
  }
  if (page && typeof page.url === "function") {
    try {
      const cur = String(page.url() || "");
      if (/^https?:\/\//i.test(cur)) {
        const u = new URL(cur);
        if (
          u.hostname === "gemini.google.com" ||
          u.hostname === "127.0.0.1" ||
          u.hostname === "localhost" ||
          u.hostname === "::1"
        ) {
          return u.origin;
        }
      }
    } catch {
      // Fall through to default Gemini origin
    }
  }
  return GEMINI_DEFAULT_ORIGIN;
}

function extractCidFromUrl(rawUrl) {
  const m = String(rawUrl || "").match(/\/app\/([a-zA-Z0-9_-]+)/);
  return m ? normalizeCid(m[1]) : "";
}

async function navigatePageIfNeeded(
  page,
  runtime,
  { cid = "", gemId = "", forceNewChat = false, timeoutMs = 28_000, waitSelector = "", signal = null } = {}
) {
  if (signal?.aborted) {
    throw createAbortError(signal.reason || "USER_STOP");
  }
  if (!page || isPageClosed(page)) {
    throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
  }

  const currentUrl = typeof page.url === "function" ? String(page.url() || "") : "";
  if (/\/sorry\//i.test(currentUrl)) {
    throw createRelayError(502, "PROXY_10808_ERROR", "The proxy exit triggered an upstream unusual-traffic check. Please check the proxy node.");
  }
  if (isGoogleAuthUrl(currentUrl)) {
    throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
  }

  // If a synthetic test page loaded via setContent() (about:blank / data:) already holds DOM nodes,
  // avoid navigating away unless an explicit appOrigin was configured.
  const isSyntheticBlank = !currentUrl || currentUrl === "about:blank" || currentUrl.startsWith("data:");
  if (isSyntheticBlank && !runtime?.appOrigin) {
    const hasDom = await awaitWithAbort(
      page
        .evaluate((extraSelector) => {
          if (
            document.querySelector(
              "user-query, model-response, rich-textarea, [contenteditable='true'], textarea, immersive-panel, deep-research-plan, immersive-entry-chip, [data-test-id='share-conversation'], [data-test-id='share'], [data-test-id='canvas-panel']"
            )
          ) {
            return true;
          }
          if (extraSelector) {
            try {
              if (document.querySelector(extraSelector)) return true;
            } catch {}
          }
          return Boolean(document.body && document.body.children.length > 0);
        }, waitSelector)
        .catch(() => false),
      signal
    );
    if (hasDom) {
      return;
    }
  }

  const origin = resolveAppOrigin(page, runtime);
  let targetPath = "/app";
  if (cid) {
    targetPath = `/app/${encodeURIComponent(cid)}`;
  } else if (gemId) {
    targetPath = `/gem/${encodeURIComponent(gemId)}`;
  }
  const targetUrl = `${origin}${targetPath}`;

  let needsGoto = false;
  if (cid) {
    needsGoto = !currentUrl.includes(`/app/${cid}`) && !currentUrl.includes(`/app/${encodeURIComponent(cid)}`);
  } else if (gemId) {
    needsGoto = !currentUrl.includes(`/gem/${gemId}`) && !currentUrl.includes(`/gem/${encodeURIComponent(gemId)}`);
  } else if (forceNewChat) {
    needsGoto = !currentUrl.startsWith(`${origin}/app`) || /\/app\/[a-zA-Z0-9_-]+/.test(currentUrl);
    if (!needsGoto && typeof page.evaluate === "function") {
      // Even when URL is still /app, an interrupted or unfinished previous chat leaves active turns or a Stop button on screen.
      const hasStaleChatDom = await awaitWithAbort(
        page
          .evaluate(() => {
            if (document.querySelector("user-query, model-response, response-container")) return true;
            return Array.from(
              document.querySelectorAll(
                'button[data-test-id="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"], button.stop-button'
              )
            ).some((b) => {
              if (!b || b.disabled) return false;
              if (
                b.closest(
                  "bard-sidenav, side-navigation-v2, conversations-list, mat-sidenav, nav, .conversations-container, .conversation-items-container, model-response, user-query"
                )
              ) {
                return false;
              }
              const r = b.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return false;
              const aria = String(b.getAttribute("aria-label") || "").trim();
              if (aria.length > 64 || /^(?:more\s+options|open\s+menu|更多选项|菜单)/i.test(aria)) return false;
              return true;
            });
          })
          .catch(() => false),
        signal
      );
      if (hasStaleChatDom) {
        needsGoto = true;
      }
    }
  } else {
    needsGoto = !currentUrl.startsWith(origin);
  }

  if (needsGoto && typeof page.goto === "function") {
    // Fast SPA navigation when already on gemini.google.com (disabled in native X11 Chrome to avoid synthetic DOM clicks)
    let spaNavigated = false;
    const isAlreadyOnGemini =
      !runtime?.nativeX11Display &&
      /^https:\/\/gemini\.google\.com\//i.test(currentUrl) &&
      typeof page.evaluate === "function";
    if (isAlreadyOnGemini && forceNewChat && !cid && !gemId) {
      spaNavigated = await awaitWithAbort(
        page
          .evaluate(async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const isVis = (el) => {
              if (!el) return false;
              const st = window.getComputedStyle(el);
              if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            };
            // Never SPA-click over an actively running upstream generation; let full goto cleanly detach it
            const activeStop = Array.from(
              document.querySelectorAll('button[data-test-id="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"], button.stop-button')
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
            if (activeStop) return false;

            // Always select the inner clickable <a>/<button> BEFORE any outer <gem-nav-list-item> wrapper!
            // (CSS comma-separated querySelector returns document-order first match, which hit the wrapper.)
            const newChatBtn =
              document.querySelector('[data-test-id="new-chat-button"] a[href]') ||
              document.querySelector('[data-test-id="new-chat-button"] button') ||
              document.querySelector('a[href="/app"][aria-label*="New chat" i]') ||
              document.querySelector('a[href="/app"][aria-label*="新对话"]') ||
              document.querySelector('a[data-test-id="side-nav-sparkle-button"]') ||
              document.querySelector('a[href="/app"]') ||
              Array.from(document.querySelectorAll('a[href], button')).find((el) => {
                if (!isVis(el)) return false;
                const aria = String(el.getAttribute("aria-label") || "").trim();
                const txt = String(el.textContent || "").trim();
                return /^(new chat|发起新对话|新对话)$/i.test(aria) || /^(new chat|发起新对话|新对话)$/i.test(txt);
              });
            if (!newChatBtn || !isVis(newChatBtn)) return false;
            newChatBtn.click();
            const deadline = Date.now() + 1800;
            while (Date.now() < deadline) {
              const pathClean = !/\/app\/[a-zA-Z0-9_-]+/.test(String(location.pathname || ""));
              const turnsGone = !document.querySelector("user-query, model-response, response-container");
              const editorReady = Boolean(
                document.querySelector('rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea')
              );
              if (pathClean && turnsGone && editorReady) return true;
              await wait(40);
            }
            return false;
          })
          .catch(() => false),
        signal
      );
    } else if (isAlreadyOnGemini && cid && !gemId) {
      spaNavigated = await awaitWithAbort(
        page
          .evaluate(async (targetCid) => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const link = Array.from(document.querySelectorAll('a[href*="/app/"], [data-test-id="conversation"]')).find((el) => {
              const href = String(el.getAttribute("href") || "");
              return href.includes(`/app/${targetCid}`);
            });
            if (!link) return false;
            const prevFirstTurnSig = String(
              document.querySelector("user-query, model-response")?.textContent || ""
            )
              .trim()
              .slice(0, 80);
            link.click();
            const deadline = Date.now() + 2600;
            let pathMatchedAt = 0;
            while (Date.now() < deadline) {
              const onTarget = String(location.pathname || "").includes(`/app/${targetCid}`);
              if (onTarget) {
                if (!pathMatchedAt) pathMatchedAt = Date.now();
                const hasModel = Boolean(document.querySelector("model-response, [data-role='model']"));
                const curFirstTurnSig = String(
                  document.querySelector("user-query, model-response")?.textContent || ""
                )
                  .trim()
                  .slice(0, 80);
                const turnsSwapped = !prevFirstTurnSig || (curFirstTurnSig && curFirstTurnSig !== prevFirstTurnSig);
                if (hasModel && (turnsSwapped || Date.now() - pathMatchedAt >= 450)) {
                  await wait(120);
                  return true;
                }
              }
              await wait(40);
            }
            return false;
          }, cid)
          .catch(() => false),
        signal
      );
    }

    if (!spaNavigated) {
      await awaitWithAbort(page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs }), signal);
      if (signal?.aborted) {
        throw createAbortError(signal.reason || "USER_STOP");
      }
      const landedUrl = typeof page.url === "function" ? String(page.url() || "") : "";
      if (/\/sorry\//i.test(landedUrl)) {
        throw createRelayError(502, "PROXY_10808_ERROR", "The proxy exit triggered an upstream unusual-traffic check. Please check the proxy node.");
      }
      if (isGoogleAuthUrl(landedUrl)) {
        throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
      }
      if (waitSelector && typeof page.waitForSelector === "function") {
        await awaitWithAbort(
          page.waitForSelector(waitSelector, { timeout: Math.min(timeoutMs, 10_000) }).catch(() => {}),
          signal
        );
      }
    }
  }
}

async function evaluateWithExtractor(page, fn, arg = undefined) {
  return page.evaluate(
    ({ extractorSrc, fnSrc, payload }) => {
      if (!window.__gemM04Extractor || window.__gemM04ExtractorSrc !== extractorSrc) {
        window.__gemM04Extractor = new Function(`return (${extractorSrc});`)();
        window.__gemM04ExtractorSrc = extractorSrc;
      }
      if (!window.__gemM04FnCache) {
        window.__gemM04FnCache = new Map();
      }
      let runner = window.__gemM04FnCache.get(fnSrc);
      if (!runner) {
        runner = new Function(`return (${fnSrc});`)();
        if (window.__gemM04FnCache.size > 16) window.__gemM04FnCache.clear();
        window.__gemM04FnCache.set(fnSrc, runner);
      }
      return runner(window.__gemM04Extractor, payload);
    },
    {
      extractorSrc: BROWSER_TURN_EXTRACTOR_SCRIPT,
      fnSrc: fn.toString(),
      payload: arg,
    }
  );
}

async function attachPageMutationObserver(page, onMutation, { rootSelector = "main, body" } = {}) {
  if (!page || isPageClosed(page) || typeof page.evaluate !== "function") {
    return {
      hasRealBridge: false,
      disconnect: async () => {},
    };
  }

  let bridge = pageMutationBridges.get(page);
  if (!bridge) {
    bridge = {
      installed: false,
      activeCallback: null,
      activeToken: 0,
      tokenCounter: 0,
    };
    pageMutationBridges.set(page, bridge);
  }

  if (!bridge.installed && typeof page.exposeFunction === "function") {
    try {
      await page.exposeFunction(MUTATION_BRIDGE_FN, (token) => {
        if (bridge.activeCallback && token === bridge.activeToken) {
          try {
            bridge.activeCallback();
          } catch {
            // Swallow listener errors inside bridge wakeup
          }
        }
      });
      bridge.installed = true;
    } catch (err) {
      if (/already been registered|already registered/i.test(String(err?.message || ""))) {
        bridge.installed = true;
      }
    }
  }

  const token = ++bridge.tokenCounter;
  bridge.activeToken = token;
  bridge.activeCallback = onMutation;

  if (bridge.installed) {
    await page
      .evaluate(
        ({ fnName, tok, rootSel }) => {
          try {
            if (window.__gemM04Observer && typeof window.__gemM04Observer.disconnect === "function") {
              window.__gemM04Observer.disconnect();
            }
          } catch {}
          if (window.__gemM04ObserverTimer) {
            clearTimeout(window.__gemM04ObserverTimer);
          }
          window.__gemM04ObserverTimer = null;
          const root = document.querySelector(rootSel) || document.body || document.documentElement;
          if (!root || typeof MutationObserver !== "function") return false;
          const debounceMs = /gemini\.google\.com/i.test(String(location.hostname || "")) ? 50 : 6;
          let scheduled = false;
          const notify = () => {
            if (scheduled) return;
            scheduled = true;
            window.__gemM04ObserverTimer = setTimeout(() => {
              scheduled = false;
              window.__gemM04ObserverTimer = null;
              try {
                if (typeof window[fnName] === "function") {
                  window[fnName](tok);
                }
              } catch {}
            }, debounceMs);
          };
          const obs = new MutationObserver(() => {
            notify();
          });
          obs.observe(root, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: [
              "class",
              "aria-busy",
              "aria-label",
              "aria-pressed",
              "aria-selected",
              "src",
              "data-status",
              "data-active-draft",
              "data-draft-count",
              "disabled",
              "style",
            ],
          });
          window.__gemM04Observer = obs;
          window.__gemM04ObserverToken = tok;
          return true;
        },
        { fnName: MUTATION_BRIDGE_FN, tok: token, rootSel: rootSelector }
      )
      .catch(() => false);
  }

  let disconnected = false;
  return {
    hasRealBridge: bridge.installed,
    async disconnect() {
      if (disconnected) return;
      disconnected = true;
      if (bridge.activeToken === token) {
        bridge.activeCallback = null;
      }
      if (!isPageClosed(page)) {
        let timer = null;
        try {
          await Promise.race([
            page
              .evaluate((tok) => {
                if (window.__gemM04ObserverToken === tok) {
                  if (window.__gemM04ObserverTimer) {
                    clearTimeout(window.__gemM04ObserverTimer);
                  }
                  window.__gemM04ObserverTimer = null;
                  if (window.__gemM04Observer && typeof window.__gemM04Observer.disconnect === "function") {
                    window.__gemM04Observer.disconnect();
                  }
                  window.__gemM04Observer = null;
                }
              }, token)
              .catch(() => {}),
            new Promise((resolve) => {
              timer = setTimeout(resolve, 500);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
        }
      }
    },
  };
}

function createWakeupChannel() {
  let pending = false;
  let disposed = false;
  let resolver = null;
  let activeCleanup = null;
  let mutationCount = 0;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    pending = false;
    if (activeCleanup) {
      const fn = activeCleanup;
      activeCleanup = null;
      fn("dispose");
    } else {
      resolver = null;
    }
  };

  return {
    trigger() {
      if (disposed) return;
      mutationCount += 1;
      if (resolver) {
        const fn = resolver;
        resolver = null;
        fn("mutation");
      } else {
        pending = true;
      }
    },
    getMutationCount: () => mutationCount,
    dispose,
    wait(timeoutMs, signal) {
      if (disposed) return Promise.resolve("dispose");
      if (signal?.aborted) return Promise.resolve("abort");
      if (pending) {
        pending = false;
        return Promise.resolve("mutation");
      }
      return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = (reason) => {
          if (settled) return;
          settled = true;
          if (resolver === onMutation) resolver = null;
          if (activeCleanup === finish) activeCleanup = null;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (signal && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
          }
          resolve(reason);
        };
        const onMutation = (r) => finish(r || "mutation");
        const onAbort = () => finish("abort");
        resolver = onMutation;
        activeCleanup = finish;
        if (signal && typeof signal.addEventListener === "function") {
          signal.addEventListener("abort", onAbort, { once: true });
        }
        timer = setTimeout(() => finish("poll"), Math.max(10, Number(timeoutMs) || MUTATION_FALLBACK_POLL_MS));
        timer.unref?.();
      });
    },
  };
}

async function clickUpstreamStopButton(page, timeoutMs = 1500, runtime = null) {
  if (!page || isPageClosed(page) || typeof page.evaluate !== "function") return false;
  const deadline = Date.now() + Math.max(400, Number(timeoutMs) || 1500);
  let clickedAny = false;

  const findAndClickOnce = async () => {
    const res = await page
      .evaluate(() => {
        const isVis = (el) => {
          if (!el) return false;
          const style = window.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const directSelector = [
          'button[data-test-id="stop-button"]',
          'button[aria-label*="Stop" i]',
          'button[aria-label*="停止"]',
          'button[aria-label*="Cancel task" i]',
          'button[aria-label*="取消任务"]',
          "button.stop-button",
          ".send-button-container button.stop",
          "input-area-v2 button.stop",
        ].join(", ");
        let target = Array.from(document.querySelectorAll(directSelector)).find((b) => {
          if (!b || b.disabled || !isVis(b)) return false;
          if (
            b.closest(
              "bard-sidenav, side-navigation-v2, conversations-list, mat-sidenav, nav, .conversations-container, .conversation-items-container, model-response, user-query"
            )
          ) {
            return false;
          }
          const testId = String(b.getAttribute("data-test-id") || "").toLowerCase();
          const cls = String(b.className || "").toLowerCase();
          if (testId === "stop-button" || cls.includes("stop-button") || cls.includes("stop-task-button")) {
            return true;
          }
          const aria = String(b.getAttribute("aria-label") || "").trim();
          return aria.length <= 64 && !/^(?:more\s+options|open\s+menu|更多选项|菜单)/i.test(aria);
        });
        if (!target) {
          // Icon-only stop button fallback (mat-icon fonticon="stop" / "stop_circle") inside composer or remy controls
          const areaBtns = Array.from(
            document.querySelectorAll("input-area-v2 button, .send-button-container button, remy-plan-pill button")
          ).filter((b) => !b.disabled && isVis(b));
          target = areaBtns.find((b) => {
            const icon = b.querySelector('mat-icon, gem-icon, [fonticon]');
            const fi = String(icon?.getAttribute("fonticon") || icon?.getAttribute("data-mat-icon-name") || icon?.textContent || "")
              .trim()
              .toLowerCase();
            return fi === "stop" || fi === "stop_circle" || fi === "stop_circle_outline";
          });
        }
        if (!target) return { found: false };
        target.setAttribute("data-gem-stop-target", "1");
        target.click();
        return { found: true };
      })
      .catch(() => ({ found: false }));
    if (res?.found) {
      clickedAny = true;
      // In Native Chrome X11 mode, also send a genuine OS click if the Stop button is still visible after DOM click
      if (runtime?.nativeX11Display) {
        await new Promise((r) => {
          const t = setTimeout(r, 120);
          t.unref?.();
        });
        const stillThere = await page
          .evaluate(() => Boolean(document.querySelector('[data-gem-stop-target="1"]')))
          .catch(() => false);
        if (stillThere) {
          const lockFn =
            runtime.pool?.withX11InputLock?.bind(runtime.pool) ||
            runtime.withX11InputLock?.bind(runtime) ||
            null;
          await x11ClickElementOnPage(page, {
            display: runtime.nativeX11Display,
            selector: '[data-gem-stop-target="1"]',
            withLock: lockFn,
            verifyDelivery: true,
          }).catch(() => {});
        }
      }
      await page
        .evaluate(() => {
          document.querySelectorAll('[data-gem-stop-target="1"]').forEach((el) => el.removeAttribute("data-gem-stop-target"));
        })
        .catch(() => {});
      return true;
    }
    return false;
  };

  for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt += 1) {
    const hit = await findAndClickOnce();
    if (hit) {
      await new Promise((r) => {
        const t = setTimeout(r, 180);
        t.unref?.();
      });
      const stillVisible = await page
        .evaluate(() =>
          Boolean(
            document.querySelector(
              'button[data-test-id="stop-button"], input-area-v2 button[aria-label*="Stop" i], input-area-v2 button[aria-label*="停止"], button.stop-button, .send-button-container button.stop'
            )
          )
        )
        .catch(() => false);
      if (!stillVisible) return true;
    } else if (attempt === 0) {
      await new Promise((r) => {
        const t = setTimeout(r, 180);
        t.unref?.();
      });
    } else {
      break;
    }
  }
  return clickedAny;
}

function buildPartialTurnFromTracker(tracker, { turnIndex = 0, latestTurn = null } = {}) {
  const snap = tracker.getSnapshot();
  const base = latestTurn && typeof latestTurn === "object" ? latestTurn : {};
  return {
    turnIndex: Number.isInteger(base.turnIndex) ? base.turnIndex : turnIndex,
    role: "model",
    markdown: snap.markdown || base.markdown || "",
    thinking: {
      title: base.thinking?.title || "",
      text: snap.thinking?.text || base.thinking?.text || "",
      steps: Array.isArray(base.thinking?.steps) ? base.thinking.steps : [],
      durationSec: snap.thinking?.durationSec ?? base.thinking?.durationSec ?? null,
      isThinking: false,
    },
    citations: snap.citations?.length ? snap.citations : base.citations || [],
    richCards: snap.richCards?.length ? snap.richCards : base.richCards || [],
    media: snap.media?.length ? snap.media : base.media || [],
    generatedFiles: Array.isArray(base.generatedFiles) ? base.generatedFiles : [],
    canvases: [],
    userAttachments: [],
    drafts: snap.drafts || base.drafts || { activeIndex: 0, totalCount: 1, canSwitch: false },
    feedbackState: snap.feedbackState || base.feedbackState || "none",
    deepResearchPlan: snap.deepResearchPlan || base.deepResearchPlan || null,
    actionConfirmation: base.actionConfirmation || null,
    interactiveCards: Array.isArray(base.interactiveCards) ? base.interactiveCards : [],
    waitingForUser: base.waitingForUser || null,
    goalStatus: base.goalStatus || null,
    turnActions: base.turnActions || {
      canEdit: false,
      canRedo: true,
      canModify: true,
      canShare: true,
      canListen: true,
    },
  };
}

async function normalizeTurnWithGenUi(page, rawTurn, { runtime, userId, cid, turnIndex, resolveFrames = true } = {}) {
  if (!rawTurn || typeof rawTurn !== "object") return null;
  let workingTurn = rawTurn;
  if (
    resolveFrames &&
    page &&
    !isPageClosed(page) &&
    Array.isArray(rawTurn.canvases) &&
    rawTurn.canvases.some((c) => (c?.frameKey || c?.svgFrameKey) && !c?.content)
  ) {
    const resolvedCanvases = await resolveInteractiveGenUiFrames(page, rawTurn.canvases, {
      timeoutMs: 2500,
      maxContentBytes: MAX_CANVAS_CONTENT_BYTES,
    });
    workingTurn = { ...rawTurn, canvases: resolvedCanvases };
  }
  return normalizeExtractedTurn(workingTurn, {
    turnIndex,
    cid,
    slotId: runtime?.slotId || "",
    userId: String(userId || ""),
    runtime,
  });
}

function fingerprintRawTurn(rawTurn) {
  if (!rawTurn || typeof rawTurn !== "object") return "";
  const md = String(rawTurn.markdown ?? rawTurn.text ?? "");
  const th = String(rawTurn.thinking?.text ?? "");
  const thTitle = String(rawTurn.thinking?.title ?? "");
  const thSteps = Array.isArray(rawTurn.thinking?.steps) ? rawTurn.thinking.steps.length : 0;
  const thActive = rawTurn.thinking?.isThinking ? 1 : 0;
  const dAct = rawTurn.drafts?.activeIndex ?? 0;
  const dTot = rawTurn.drafts?.totalCount ?? 1;
  const rp = rawTurn.deepResearchPlan
    ? `${rawTurn.deepResearchPlan.status || ""}|${(rawTurn.deepResearchPlan.steps || []).join(";")}`
    : "";
  const ac = rawTurn.actionConfirmation
    ? `${rawTurn.actionConfirmation.status || ""}|${rawTurn.actionConfirmation.title || ""}|${String(rawTurn.actionConfirmation.command || "").length}`
    : "";
  const ic = Array.isArray(rawTurn.interactiveCards)
    ? rawTurn.interactiveCards
        .map(
          (c) =>
            `${c.kind || ""}:${c.status || ""}:${c.nonBlocking ? "nb" : "b"}:${c.title || ""}:${(c.actions || []).length}:${c.elicitation?.questions?.length || 0}`
        )
        .join(",")
    : "";
  const wu = rawTurn.waitingForUser?.active ? `w:${rawTurn.waitingForUser.message || ""}` : "";
  const med = Array.isArray(rawTurn.media) ? rawTurn.media.length : 0;
  const cv = Array.isArray(rawTurn.canvases)
    ? rawTurn.canvases.map((c) => `${c.title || ""}:${String(c.content || "").length}`).join(",")
    : "";
  return `${md.length}:${md.slice(-48)}|${th.length}:${thTitle}:${thSteps}:${thActive}|${dAct}/${dTot}|${rp}|${ac}|ic=${ic}|${wu}|m=${med}|c=${cv}`;
}

const MAX_ACTIVE_TASK_EXTENDED_TIMEOUT_MS = 60 * 60_000;
/**
 * Shared MutationObserver + 80ms fallback streaming loop backed by M02 TurnDeltaTracker.
 */
export async function runPageStreamingLoop({
  runtime,
  page,
  tripletEmitter,
  controller,
  tracker,
  activeRecord,
  wakeup,
  readSnapshot,
  pollIntervalMs = MUTATION_FALLBACK_POLL_MS,
  timeoutMs = DEFAULT_CHAT_TIMEOUT_MS,
  stallTimeoutMs = 0,
  previousFingerprint = null,
  expectChange = false,
  stableTicksRequired = 2,
  onSnapshot = null,
  // Media-tool completion contract: when expectMediaKinds is non-empty the
  // loop holds settlement (bounded by mediaGraceMs / the loop deadline)
  // until matching media is extracted, instead of done with media=[].
  expectMediaKinds = [],
  mediaGraceMs = 0,
  requestedTools = [],
}) {
  const loopStartedAt = Date.now();
  const baseTimeoutMs = Math.max(500, Number(timeoutMs) || DEFAULT_CHAT_TIMEOUT_MS);
  const safePollMs = Math.max(15, Number(pollIntervalMs) || MUTATION_FALLBACK_POLL_MS);
  const allowActivityDeadlineExtension = baseTimeoutMs >= DEFAULT_TASK_TIMEOUT_MS;
  const maxExtendedDeadline = loopStartedAt + Math.max(baseTimeoutMs, MAX_ACTIVE_TASK_EXTENDED_TIMEOUT_MS);
  let deadline = loopStartedAt + baseTimeoutMs;

  const bumpDeadlineOnProgress = () => {
    if (!allowActivityDeadlineExtension) return;
    const candidateDeadline = Date.now() + Math.min(baseTimeoutMs, 600_000);
    if (candidateDeadline > deadline) {
      deadline = Math.min(maxExtendedDeadline, candidateDeadline);
    }
  };

  let hasObservedActivity = !expectChange;
  let hasObservedOutput = false;
  let stableTicks = 0;
  let lastTurnIndex = activeRecord.turnIndex ?? 0;
  let lastTaskUiSig = "";
  let observedHasComputer = false;
  let observedTaskUi = false;
  let lastStepsCount = 0;
  let lastThinkingTitle = "";
  let lastNormalizedFp = null;
  let lastNormalizedWasGenerating = null;
  let mediaWaitSince = null;
  let transientSnapshotFailures = 0;
  let transientSnapshotSince = null;
  const emittedPendingStages = new Set();

  while (!controller.signal.aborted) {
    const nowMs = Date.now();
    if (nowMs > deadline) {
      throw createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.");
    }
    if (stallTimeoutMs > 0 && !hasObservedOutput && nowMs - loopStartedAt >= stallTimeoutMs) {
      const stallErr = new Error("UPSTREAM_STREAM_STALL");
      stallErr.code = "UPSTREAM_STREAM_STALL";
      throw stallErr;
    }
    if (isPageClosed(page)) {
      throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page was closed. Please try again.");
    }

    // Snapshot reads race upstream navigation (new chat -> /app/<cid>):
    // Playwright evaluate throws "Execution context was destroyed" /
    // frame-detached for a few polls while Gemini actually generates.
    // That used to abort the whole turn seconds after send (masked as
    // UPSTREAM_BUSY). Retry transient read failures; only a persistent
    // failure (or the loop deadline) fails the turn.
    let snap;
    try {
      snap = await readSnapshot();
      transientSnapshotFailures = 0;
      transientSnapshotSince = null;
    } catch (snapErr) {
      if (isAbortError(snapErr) || controller.signal.aborted) throw snapErr;
      const category = classifyTransientSnapshotError(snapErr);
      transientSnapshotFailures += 1;
      if (!transientSnapshotSince) transientSnapshotSince = Date.now();
      if (transientSnapshotFailures === 1) {
        logMediaToolOutcome("snapshot_transient", { category, tools: requestedTools });
      }
      const transientElapsedMs = Date.now() - transientSnapshotSince;
      if (!category || transientElapsedMs > 20_000) {
        logMediaToolOutcome("snapshot_failed", {
          category: category || "non_transient",
          failures: transientSnapshotFailures,
          elapsedMs: transientElapsedMs,
          tools: requestedTools,
        });
        throw snapErr;
      }
      await wakeup.wait(safePollMs);
      continue;
    }
    if (snap?.signInGate) {
      throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
    }
    if (snap?.error) {
      throw normalizeActionError(new Error(snap.error));
    }
    if (snap?.cid && !tripletEmitter.getCid()) {
      tripletEmitter.setCid(snap.cid);
      runtime.bindCidPage?.(snap.cid, page);
    }

    // Emit live Task header badge / Computer / Remote browser transitions immediately
    if (snap && (snap.hasComputer || snap.remoteBrowserOpen)) {
      observedHasComputer = true;
    }
    if (snap && (snap.taskProgressBadge || snap.hasComputer || snap.remoteBrowserOpen)) {
      observedTaskUi = true;
      const taskUiSig = `${snap.taskProgressBadge || ""}|${snap.hasComputer ? 1 : 0}|${snap.remoteBrowserOpen ? 1 : 0}`;
      if (taskUiSig !== lastTaskUiSig) {
        lastTaskUiSig = taskUiSig;
        tripletEmitter.emitEvent("status", {
          stage: "streaming",
          taskProgressBadge: snap.taskProgressBadge || "",
          hasComputer: Boolean(snap.hasComputer),
          remoteBrowserOpen: Boolean(snap.remoteBrowserOpen),
        });
      }
    }

    if (snap?.found && snap?.rawTurn) {
      const fp = fingerprintRawTurn(snap.rawTurn);
      const changedFromPrev = previousFingerprint === null ? true : fp !== previousFingerprint;
      const hasContent = Boolean(
        String(snap.rawTurn.markdown || "").trim() ||
          String(snap.rawTurn.thinking?.text || "").trim() ||
          String(snap.rawTurn.thinking?.title || "").trim() ||
          Boolean(snap.rawTurn.thinking?.isThinking) ||
          (Array.isArray(snap.rawTurn.thinking?.steps) && snap.rawTurn.thinking.steps.length > 0) ||
          (Array.isArray(snap.rawTurn.media) && snap.rawTurn.media.length > 0) ||
          (Array.isArray(snap.rawTurn.generatedFiles) && snap.rawTurn.generatedFiles.length > 0) ||
          (Array.isArray(snap.rawTurn.canvases) && snap.rawTurn.canvases.length > 0) ||
          (Array.isArray(snap.rawTurn.citations) && snap.rawTurn.citations.length > 0) ||
          snap.rawTurn.deepResearchPlan ||
          snap.rawTurn.actionConfirmation ||
          (Array.isArray(snap.rawTurn.interactiveCards) && snap.rawTurn.interactiveCards.length > 0) ||
          snap.rawTurn.waitingForUser?.active ||
          snap.hasPendingGenImage ||
          snap.hasPendingGenMedia
      );
      if (hasContent) {
        hasObservedOutput = true;
      }
      const pendingStage = snap.hasPendingGenVideo
        ? ["generating_video", "Creating the video, please wait…"]
        : snap.hasPendingGenAudio
          ? ["generating_music", "Creating the music, please wait…"]
          : snap.hasPendingGenImage
            ? ["generating_image", "Drawing the image, please wait…"]
            : null;
      if (pendingStage && !emittedPendingStages.has(pendingStage[0])) {
        emittedPendingStages.add(pendingStage[0]);
        tripletEmitter.emitEvent("status", { stage: pendingStage[0], message: pendingStage[1] });
      }

      if (snap.isGenerating || (expectChange ? changedFromPrev : hasContent)) {
        hasObservedActivity = true;
      }

      if (hasObservedActivity) {
        if (Number.isInteger(snap.turnIndex) && snap.turnIndex >= 0) {
          lastTurnIndex = snap.turnIndex;
          activeRecord.turnIndex = lastTurnIndex;
        }

        const canSkipNormalize =
          snap.isGenerating &&
          lastNormalizedFp !== null &&
          fp === lastNormalizedFp &&
          lastNormalizedWasGenerating === true &&
          typeof onSnapshot !== "function";

        const normalized = canSkipNormalize
          ? null
          : await normalizeTurnWithGenUi(page, snap.rawTurn, {
              runtime,
              userId: tripletEmitter.getTriplet().userId,
              cid: tripletEmitter.getCid(),
              turnIndex: lastTurnIndex,
              resolveFrames: !snap.isGenerating,
            });
        if (!canSkipNormalize) {
          lastNormalizedFp = fp;
          lastNormalizedWasGenerating = Boolean(snap.isGenerating);
        }

        let tickHasChanges = false;
        if (normalized) {
          const prevConfirmSig = activeRecord.latestTurn?.actionConfirmation
            ? JSON.stringify(activeRecord.latestTurn.actionConfirmation)
            : "";
          activeRecord.latestTurn = normalized;
          const diff = tracker.push(normalized);
          tickHasChanges = Boolean(diff.hasChanges);
          let emittedThinking = false;
          if (diff.hasChanges) {
            bumpDeadlineOnProgress();
            const events = tracker.toSseEvents(diff, tripletEmitter.getTriplet());
            for (const ev of events) {
              if (ev.event === "thinking" && normalized.thinking) {
                emittedThinking = true;
                ev.data = {
                  ...ev.data,
                  title: normalized.thinking.title || "",
                  steps: Array.isArray(normalized.thinking.steps) ? normalized.thinking.steps : [],
                };
                lastThinkingTitle = normalized.thinking.title || "";
                lastStepsCount = Array.isArray(normalized.thinking.steps)
                  ? normalized.thinking.steps.length
                  : lastStepsCount;
              }
              tripletEmitter.emitEvent(ev.event, ev.data);
            }
            stableTicks = 0;
          }
          if (
            !emittedThinking &&
            ((Array.isArray(normalized.thinking?.steps) && normalized.thinking.steps.length > lastStepsCount) ||
              (normalized.thinking?.title && normalized.thinking.title !== lastThinkingTitle))
          ) {
            bumpDeadlineOnProgress();
            lastStepsCount = Array.isArray(normalized.thinking?.steps) ? normalized.thinking.steps.length : lastStepsCount;
            lastThinkingTitle = normalized.thinking?.title || lastThinkingTitle;
            tripletEmitter.emitEvent("thinking", {
              delta: "",
              reset: false,
              replaceFrom: 0,
              title: normalized.thinking.title || "",
              steps: Array.isArray(normalized.thinking?.steps) ? normalized.thinking.steps : [],
              durationSec: normalized.thinking.durationSec ?? null,
              isThinking: Boolean(normalized.thinking.isThinking),
            });
            stableTicks = 0;
          }

          const nextConfirmSig = normalized.actionConfirmation
            ? JSON.stringify(normalized.actionConfirmation)
            : "";
          if (nextConfirmSig && nextConfirmSig !== prevConfirmSig) {
            tripletEmitter.emitEvent("action_confirmation", {
              actionConfirmation: normalized.actionConfirmation,
              turnIndex: lastTurnIndex,
            });
          }
          const nextInteractiveSig = JSON.stringify({
            cards: normalized.interactiveCards || [],
            waiting: normalized.waitingForUser || null,
            goalStatus: normalized.goalStatus || null,
          });
          const hasActiveInteractive = Boolean(
            (Array.isArray(normalized.interactiveCards) && normalized.interactiveCards.length > 0) ||
              normalized.waitingForUser?.active ||
              normalized.goalStatus
          );
          if (
            nextInteractiveSig !== activeRecord._lastInteractiveSig &&
            (hasActiveInteractive || Boolean(activeRecord._emittedInteractive))
          ) {
            activeRecord._lastInteractiveSig = nextInteractiveSig;
            activeRecord._emittedInteractive = hasActiveInteractive;
            tripletEmitter.emitEvent("interactive_cards", {
              interactiveCards: normalized.interactiveCards || [],
              waitingForUser: normalized.waitingForUser || null,
              goalStatus: normalized.goalStatus || null,
              turnIndex: lastTurnIndex,
            });
          }
          if (typeof onSnapshot === "function") {
            await onSnapshot({ snap, normalized, diff });
          }
        }

        // Media-tool turns must not settle with placeholder/no media: hold
        // for a bounded grace while media is pending or extraction lagging,
        // then fail loudly rather than done with media=[].
        let mediaHold = false;
        if (Array.isArray(expectMediaKinds) && expectMediaKinds.length > 0 && !snap.awaitingConfirmation) {
          const mediaNow = normalized?.media || activeRecord.latestTurn?.media || [];
          const assessment = assessExpectedMediaWait({
            expectKinds: expectMediaKinds,
            media: mediaNow,
            rawMediaCount: Array.isArray(snap.rawTurn.media) ? snap.rawTurn.media.length : 0,
            hasPendingGenMedia: Boolean(snap.hasPendingGenMedia || snap.hasPendingGenImage),
            hasActiveGenerationSignal: Boolean(snap.hasActiveGenerationSignal),
            markdown: normalized?.markdown || snap.rawTurn.markdown || "",
            graceElapsedMs: mediaWaitSince ? Date.now() - mediaWaitSince : 0,
            graceMs: mediaGraceMs,
            awaitingConfirmation: Boolean(snap.awaitingConfirmation),
          });
          if (assessment.reason === "media_present") {
            mediaWaitSince = null;
          } else if (assessment.hold) {
            // Grace clock starts when the active generation signal drops,
            // not while media is legitimately still generating.
            if (assessment.reason === "pending_media") mediaWaitSince = null;
            else if (!mediaWaitSince) mediaWaitSince = Date.now();
            mediaHold = true;
            hasObservedOutput = true;
          } else if (assessment.fail) {
            logMediaToolOutcome("media_completion_failed", {
              tools: requestedTools,
              reason: assessment.reason,
              mediaCount: Array.isArray(mediaNow) ? mediaNow.length : 0,
            });
            throw createRelayError(
              504,
              "UPSTREAM_TIMEOUT",
              assessment.reason === "media_extraction_failed"
                ? "The media was generated upstream but could not be extracted. Please open the chat again or retry."
                : "The requested media did not finish generating upstream. Please retry."
            );
          } else if (assessment.reason === "text_answer_without_media") {
            if (mediaWaitSince) {
              logMediaToolOutcome("media_completion_text_only", { tools: requestedTools });
            }
            mediaWaitSince = null;
          }
        }

        // Settlement standard: the UPSTREAM turn has truly finished.
        // Media arriving early is NOT completion — while upstream still
        // generates (stop button / active spinner present) we keep
        // waiting even if media already reached the frontend.
        // Upstream-finished evidence: visible completion action bar,
        // no stop button, no active spinner, turn unchanged. This
        // overrides isGenerating false positives (unmapped-blob pending
        // placeholder, stuck aria-busy) that spun until the deadline.
        const upstreamFinished =
          hasObservedOutput &&
          Boolean(snap.hasActionBar) &&
          !snap.hasStopButton &&
          !(Number(snap.activeSpinnerCount) > 0) &&
          (snap.hasStopButton !== undefined || !snap.hasActiveGenerationSignal) &&
          !tickHasChanges;
        const isSettledTick =
          !mediaHold &&
          (!snap.isGenerating ||
            upstreamFinished ||
            (Boolean(snap.awaitingConfirmation) && !tickHasChanges && hasObservedOutput));
        if (isSettledTick) {
          stableTicks += 1;
          const needed = snap.awaitingConfirmation
            ? Math.max(2, stableTicksRequired)
            : observedTaskUi
              ? Math.max(2, stableTicksRequired)
              : snap.hasActionBar
                ? Math.max(1, stableTicksRequired - 1)
                : stableTicksRequired;
          if (stableTicks >= needed) {
            break;
          }
        } else {
          stableTicks = 0;
        }
      }
    } else if (snap?.isGenerating) {
      hasObservedActivity = true;
      stableTicks = 0;
    }

    if (controller.signal.aborted) break;
    await wakeup.wait(safePollMs, controller.signal);
  }

  // Stopped path: capture best partial snapshot preserving partial text, formulas & completed media, and stop upstream generation cleanly
  if (controller.signal.aborted) {
    if (!isPageClosed(page)) {
      await clickUpstreamStopButton(page, 1200, runtime).catch(() => {});
      let quickSnapTimer = null;
      let quickSnap = null;
      try {
        quickSnap = await Promise.race([
          readSnapshot().catch(() => null),
          new Promise((resolve) => {
            quickSnapTimer = setTimeout(() => resolve(null), 250);
            quickSnapTimer.unref?.();
          }),
        ]);
      } finally {
        if (quickSnapTimer) {
          clearTimeout(quickSnapTimer);
          quickSnapTimer = null;
        }
      }
      if (quickSnap?.cid && !tripletEmitter.getCid()) {
        tripletEmitter.setCid(quickSnap.cid);
      }
      if (quickSnap?.found && quickSnap?.rawTurn) {
        const partialNorm = await normalizeTurnWithGenUi(page, quickSnap.rawTurn, {
          runtime,
          userId: tripletEmitter.getTriplet().userId,
          cid: tripletEmitter.getCid(),
          turnIndex: Number.isInteger(quickSnap.turnIndex) ? quickSnap.turnIndex : lastTurnIndex,
          resolveFrames: false,
        }).catch(() => null);
        if (partialNorm) {
          activeRecord.latestTurn = partialNorm;
          tracker.push(partialNorm);
        }
      }
    }
    const stoppedTurn = buildPartialTurnFromTracker(tracker, {
      turnIndex: lastTurnIndex,
      latestTurn: activeRecord.latestTurn,
    });
    return {
      stopped: true,
      turn: stoppedTurn,
      turnIndex: lastTurnIndex,
      cid: tripletEmitter.getCid(),
      mutationWakeups: wakeup.getMutationCount(),
    };
  }

  // Normal completion: one final read with interactive GenUI frame resolution.
  // Official Gemini often mounts post-completion widgets (<remy-scheduled-task-chip>,
  // <follow-up>, <remy-output-artifact-card>) ~600–2000ms after the text & Complete pill appear.
  // Poll briefly (exiting the instant a widget mounts) so they are never dropped from done or cache.
  let finalTurn = activeRecord.latestTurn;
  if (!isPageClosed(page)) {
    if (
      observedTaskUi &&
      !controller.signal.aborted &&
      (!Array.isArray(activeRecord.latestTurn?.interactiveCards) ||
        activeRecord.latestTurn.interactiveCards.length === 0) &&
      !activeRecord.latestTurn?.actionConfirmation
    ) {
      const latestMd = String(activeRecord.latestTurn?.markdown || "");
      const latestStepsTxt = Array.isArray(activeRecord.latestTurn?.thinking?.steps)
        ? activeRecord.latestTurn.thinking.steps.map((s) => String(s?.label || s?.detail || "")).join(" ")
        : "";
      const likelyScheduledOrFollowup = /schedules|定时任务|scheduled\s+task|已为你创建定时任务/i.test(
        `${latestStepsTxt} ${latestMd}`
      );
      const settleMaxMs = likelyScheduledOrFollowup ? 2600 : 800;
      const settleDeadline = Date.now() + settleMaxMs;
      while (Date.now() < settleDeadline && !controller.signal.aborted && !isPageClosed(page)) {
        const hasAsyncWidget = await page
          .evaluate(() => {
            const els = document.querySelectorAll(
              "remy-scheduled-task-chip, elicitations, follow-up, remy-output-artifact-card, remy-elicitation-card"
            );
            for (const el of els) {
              const r = el.getBoundingClientRect();
              if (r.width >= 1 && r.height >= 1) return true;
            }
            return false;
          })
          .catch(() => false);
        if (hasAsyncWidget) break;
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 180);
          t.unref?.();
        });
      }
    }
    const finalSnap = await readSnapshot().catch(() => null);
    if (finalSnap?.cid && !tripletEmitter.getCid()) {
      tripletEmitter.setCid(finalSnap.cid);
    }
    if (finalSnap?.found && finalSnap?.rawTurn) {
      if (Number.isInteger(finalSnap.turnIndex) && finalSnap.turnIndex >= 0) {
        lastTurnIndex = finalSnap.turnIndex;
      }
      const norm = await normalizeTurnWithGenUi(page, finalSnap.rawTurn, {
        runtime,
        userId: tripletEmitter.getTriplet().userId,
        cid: tripletEmitter.getCid(),
        turnIndex: lastTurnIndex,
        resolveFrames: true,
      });
      if (norm) {
        finalTurn = norm;
        activeRecord.latestTurn = norm;
        const finalDiff = tracker.push(norm);
        if (finalDiff.hasChanges) {
          const events = tracker.toSseEvents(finalDiff, tripletEmitter.getTriplet());
          for (const ev of events) {
            tripletEmitter.emitEvent(ev.event, ev.data);
          }
        }
        const finalInteractiveSig = JSON.stringify({
          cards: norm.interactiveCards || [],
          waiting: norm.waitingForUser || null,
          goalStatus: norm.goalStatus || null,
        });
        const finalHasInteractive = Boolean(
          (Array.isArray(norm.interactiveCards) && norm.interactiveCards.length > 0) ||
            norm.waitingForUser?.active ||
            norm.goalStatus
        );
        if (
          finalInteractiveSig !== activeRecord._lastInteractiveSig &&
          (finalHasInteractive || Boolean(activeRecord._emittedInteractive))
        ) {
          activeRecord._lastInteractiveSig = finalInteractiveSig;
          activeRecord._emittedInteractive = finalHasInteractive;
          tripletEmitter.emitEvent("interactive_cards", {
            interactiveCards: norm.interactiveCards || [],
            waitingForUser: norm.waitingForUser || null,
            goalStatus: norm.goalStatus || null,
            turnIndex: lastTurnIndex,
          });
        }
      }
    }
  }

  const resolvedTurn =
    finalTurn ||
    buildPartialTurnFromTracker(tracker, {
      turnIndex: lastTurnIndex,
      latestTurn: activeRecord.latestTurn,
    });

  return {
    stopped: false,
    turn: {
      ...resolvedTurn,
      thinking: {
        ...(resolvedTurn.thinking || { text: "", durationSec: null }),
        isThinking: false,
      },
    },
    turnIndex: lastTurnIndex,
    cid: tripletEmitter.getCid(),
    hasComputer: observedHasComputer,
    mutationWakeups: wakeup.getMutationCount(),
  };
}

function createActiveStreamRecord({
  requestId,
  userId,
  tripletEmitter,
  controller,
  tracker,
  usesPage = true,
  turnIndex = 0,
}) {
  let resolveSettled;
  const settledPromise = new Promise((resolve) => {
    resolveSettled = resolve;
  });
  return {
    requestId,
    userId: String(userId || ""),
    tripletEmitter,
    getCid: () => tripletEmitter.getCid(),
    controller,
    tracker,
    usesPage,
    startedOnPage: false,
    turnIndex,
    latestTurn: null,
    stopRequested: false,
    doneEmitted: false,
    finalTurn: null,
    settledPromise,
    markSettled(turn) {
      if (turn) this.finalTurn = turn;
      resolveSettled(this.finalTurn);
    },
    emitDoneOnce({ stopped = false, turn = null, extra = {} } = {}) {
      if (this.doneEmitted) return null;
      this.doneEmitted = true;
      const finalTurn =
        turn ||
        this.finalTurn ||
        buildPartialTurnFromTracker(this.tracker, {
          turnIndex: this.turnIndex,
          latestTurn: this.latestTurn,
        });
      this.finalTurn = finalTurn;
      const doneEvt = this.tracker.finalize({
        ...this.tripletEmitter.getTriplet(),
        stopped: Boolean(stopped),
        turn: finalTurn,
      });
      const payload = {
        ...doneEvt.data,
        ...extra,
        stopped: Boolean(stopped),
        turn: finalTurn,
      };
      this.tripletEmitter.emitEvent("done", payload);
      return payload;
    },
  };
}

async function readModelTurnSnapshotFromPage(
  page,
  { targetMode = "latest", beforeModelCount = 0, turnIndex = -1, isTaskMode = false, elapsedMs = 0 } = {}
) {
  await hydrateMultiStepElicitationCard(page).catch(() => false);
  return evaluateWithExtractor(
    page,
    (extractor, opts) => {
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

      const allTurnNodes = Array.from(
        document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
      );
      const modelNodes = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
      const responseContainers = Array.from(document.querySelectorAll("response-container")).filter(
        (rc) =>
          !rc.closest("model-response, [data-role='model']") &&
          Boolean(rc.querySelector("spark-thinking-steps, model-thoughts, thinking-overlay, message-content, .markdown"))
      );
      const effectiveModelNodes =
        modelNodes.length > opts.beforeModelCount
          ? modelNodes
          : responseContainers.length > opts.beforeModelCount
            ? responseContainers
            : modelNodes;

      let targetEl = null;
      let resolvedTurnIndex = 0;

      if (opts.targetMode === "byTurnIndex" && opts.turnIndex >= 0) {
        const direct = allTurnNodes[opts.turnIndex];
        if (
          direct &&
          (direct.tagName.toLowerCase() === "model-response" ||
            String(direct.getAttribute("data-role") || "").toLowerCase() === "model")
        ) {
          targetEl = direct;
          resolvedTurnIndex = opts.turnIndex;
        } else if (modelNodes[opts.turnIndex]) {
          targetEl = modelNodes[opts.turnIndex];
          const globalIdx = allTurnNodes.indexOf(targetEl);
          resolvedTurnIndex = globalIdx >= 0 ? globalIdx : opts.turnIndex;
        }
      } else if (opts.targetMode === "afterUserTurn" && opts.turnIndex >= 0) {
        const userEl = allTurnNodes[opts.turnIndex];
        if (userEl) {
          const container = userEl.closest("div.conversation-container, .conversation-turn");
          if (container) {
            targetEl = container.querySelector("model-response, [data-role='model'], response-container");
          }
          if (!targetEl) {
            const nextEl = allTurnNodes[opts.turnIndex + 1];
            if (
              nextEl &&
              (nextEl.tagName.toLowerCase() === "model-response" ||
                String(nextEl.getAttribute("data-role") || "").toLowerCase() === "model")
            ) {
              targetEl = nextEl;
            }
          }
          if (targetEl) {
            const globalIdx = allTurnNodes.indexOf(targetEl);
            resolvedTurnIndex = globalIdx >= 0 ? globalIdx : opts.turnIndex + 1;
          }
        }
      } else {
        if (effectiveModelNodes.length > opts.beforeModelCount) {
          targetEl = effectiveModelNodes[effectiveModelNodes.length - 1];
          const globalIdx = allTurnNodes.indexOf(targetEl);
          resolvedTurnIndex = globalIdx >= 0 ? globalIdx : Math.max(allTurnNodes.length, 1);
        }
      }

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
        const testId = String(b.getAttribute("data-test-id") || "").toLowerCase();
        const cls = String(b.className || "").toLowerCase();
        if (testId === "stop-button" || cls.includes("stop-button") || cls.includes("stop-task-button")) {
          return true;
        }
        const aria = String(b.getAttribute("aria-label") || "").trim();
        return aria.length <= 64 && !/^(?:more\s+options|open\s+menu|更多选项|菜单)/i.test(aria);
      });

      const activeSpinners = targetEl
        ? Array.from(
            targetEl.querySelectorAll(
              'mat-progress-spinner, mat-spinner, [role="progressbar"], .loading-indicator, .response-streaming, [aria-busy="true"], thinking-overlay, thinking-dots-animation'
            )
          ).filter((el) => {
            if (
              el.closest(
                "generated-image, single-image, generated-video, generated-audio, music-card, .generated-video, .video-card, .audio-player"
              ) ||
              !isVis(el)
            )
              return false;
            const tag = (el.tagName || "").toLowerCase();
            if (tag === "thinking-overlay") {
              const hasDots = Boolean(
                el.querySelector(
                  "thinking-dots-animation, [lottie-animation], mat-spinner, mat-progress-spinner, [role='progressbar']"
                )
              );
              const hasText = Boolean(String(el.textContent || "").trim());
              return hasDots || hasText;
            }
            return true;
          })
        : [];

      const targetBusy = Boolean(
        targetEl &&
          (targetEl.getAttribute("aria-busy") === "true" ||
            targetEl.getAttribute("data-streaming") === "true" ||
            (targetEl.className || "").toString().toLowerCase().includes("streaming"))
      );

      let hasPendingGenImage = Boolean(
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
              img.getAttribute("data-original-src") ||
              img.getAttribute("data-src") ||
              img.getAttribute("src") ||
              "";
            if (rawAttr.startsWith("https://") || rawAttr.startsWith("http://")) {
              return false;
            }
            const cur = img.currentSrc || img.src || "";
            if (cur.startsWith("blob:")) {
              // No in-page blob map in native X11 mode: an unmapped blob is
              // still pending extraction (the loop bounds this wait), never
              // assumed ready.
              const mapped = window.__gemBlobUrlMap && typeof window.__gemBlobUrlMap.has === "function"
                ? window.__gemBlobUrlMap.has(cur)
                : false;
              return !(mapped && img.complete && (img.naturalWidth || 0) > 0);
            }
            return !(img.complete && (img.naturalWidth || 0) > 0);
          })
      );

      // Pending video/music generation: a generated-media card (or bare
      // video/audio element) with no playable source yet. Without this the
      // loop settles on placeholder text + no media.
      const mediaElHasPlayableSrc = (el) => {
        const candidates = [
          el.getAttribute?.("data-original-src"),
          el.getAttribute?.("data-src"),
          el.getAttribute?.("src"),
          el.currentSrc,
          el.src,
          el.querySelector?.("video, audio")?.getAttribute?.("src"),
          el.querySelector?.("video, audio")?.currentSrc,
          el.querySelector?.("source")?.getAttribute?.("src"),
          el.querySelector?.("a[href]")?.getAttribute?.("href"),
        ];
        return candidates.some((u) => /^(?:https?:|blob:)/i.test(String(u || "")));
      };
      const isPendingGenCard = (el) => {
        const rect = el.getBoundingClientRect();
        if (!rect || rect.width < 40 || rect.height < 24) return false;
        const cls = (el.className || "").toString().toLowerCase();
        if (cls.includes("error") || cls.includes("failed") || el.querySelector(".error-state, [data-error]")) {
          return false;
        }
        return !mediaElHasPlayableSrc(el);
      };
      let hasPendingGenVideo = Boolean(
        targetEl &&
          Array.from(
            targetEl.querySelectorAll("generated-video, .generated-video, .video-card, video")
          ).some(isPendingGenCard)
      );
      let hasPendingGenAudio = Boolean(
        targetEl &&
          Array.from(
            targetEl.querySelectorAll("generated-audio, music-card, .generated-audio, .audio-player, audio")
          ).some(isPendingGenCard)
      );
      const rawTurn = targetEl ? extractor.extractModelTurnElement(targetEl) : null;
      // Extracted media wins over placeholder heuristics: a blob <img>
      // with no in-page blob map (X11 mode) reads as "pending" forever
      // even after the extractor already returned the image, which kept
      // isGenerating true and the turn never settled (frontend spinner).
      const extractedKinds = new Set(
        (Array.isArray(rawTurn?.media) ? rawTurn.media : []).map((m) =>
          String(m?.kind || "").toLowerCase(),
        ),
      );
      if (extractedKinds.has("image")) hasPendingGenImage = false;
      if (extractedKinds.has("video")) hasPendingGenVideo = false;
      if (extractedKinds.has("audio") || extractedKinds.has("video")) hasPendingGenAudio = false;
      const hasPendingGenMedia = Boolean(hasPendingGenImage || hasPendingGenVideo || hasPendingGenAudio);
      const isLatestModelNode = Boolean(
        targetEl && effectiveModelNodes.length > 0 && targetEl === effectiveModelNodes[effectiveModelNodes.length - 1]
      );
      if (rawTurn && isLatestModelNode && typeof extractor.attachPageLevelWidgetsToTurn === "function") {
        extractor.attachPageLevelWidgetsToTurn(document, rawTurn);
      }
      // CRITICAL: Google Angular mounts an empty invisible <spark-waiting-for-user-banner><!----></spark-waiting-for-user-banner>
      // inside EVERY Task Mode <model-response> from T+0s! Must strictly require visibility + non-empty text!
      const hasVisibleWaitingBanner = Boolean(
        targetEl &&
          Array.from(targetEl.querySelectorAll("spark-waiting-for-user-banner")).some(
            (b) => isVis(b) && String(b.textContent || "").trim().length > 0
          )
      );
      const hasVisibleElicitation = Boolean(
        isLatestModelNode && Array.from(document.querySelectorAll("remy-elicitation-card")).some(isVis)
      );
      const hasPendingInteractive = Boolean(
        Array.isArray(rawTurn?.interactiveCards) &&
          rawTurn.interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking)
      );
      const awaitingConfirmation = Boolean(
        rawTurn?.actionConfirmation?.status === "pending" ||
          hasPendingInteractive ||
          hasVisibleElicitation ||
          rawTurn?.waitingForUser?.active ||
          hasVisibleWaitingBanner
      );
      // Require a genuinely VISIBLE primary turn-completion action button (thumb-up/down, copy, regenerate, etc.)
      // so empty/hidden or placeholder <message-actions> mounted early during Task Mode never trigger early exit.
      const hasActionBar =
        awaitingConfirmation ||
        Boolean(
          targetEl &&
            Array.from(
              targetEl.querySelectorAll(
                "message-actions button, .response-footer button, .turn-actions button, [data-test-id='thumb-up'], [data-test-id='regenerate'], button[aria-label*='Good response' i], button[aria-label*='Bad response' i], button[aria-label*='Copy' i], button[aria-label*='复制'], button[aria-label*='有帮助']"
              )
            ).some(isVis)
        );

      const m = String(location.pathname || "").match(/\/app\/([a-zA-Z0-9_-]+)/);

      // Fast, exact Task top-bar status extraction (check Google's exact remy-plan-pill & computer-use elements first!)
      const cleanTopLabel = (el) => {
        const clone = el.cloneNode(true);
        clone.querySelectorAll("mat-icon, gem-icon, .material-symbols-outlined, .google-symbols, svg").forEach((n) => n.remove());
        return String(clone.textContent || el.textContent || "").trim().replace(/\s+/g, " ");
      };
      let taskProgressBadge = "";
      let hasComputer = Array.from(
        document.querySelectorAll(
          'button[data-test-id="remy-combined-metadata-button"], button[data-test-id="remy-computer-use-button"], button[data-test-id="remy-vm-command-execution-button"], computer-use-action-menu button, computer-use-panel, vnc-viewer'
        )
      ).some(isVis);
      const exactPlanPill = document.querySelector("remy-plan-pill button, remy-plan-pill, .remy-plan-pill");
      if (exactPlanPill && isVis(exactPlanPill)) {
        const pt = cleanTopLabel(exactPlanPill);
        const bm = pt.match(/\b(getting started|complete|\d+\s*\/\s*\d+\s*steps?)\b/i);
        if (bm) taskProgressBadge = bm[1];
      }
      if (!taskProgressBadge || !hasComputer) {
        const headerBtns = Array.from(
          document.querySelectorAll("header button, top-bar-actions button, .top-bar button, top-bar-actions [role='button']")
        ).filter(isVis);
        for (const b of headerBtns) {
          const rect = b.getBoundingClientRect();
          if (rect.top > 96 || rect.width > 260) continue;
          const txt = cleanTopLabel(b);
          if (!txt || txt.length > 48) continue;
          if (!hasComputer && (/^computer$/i.test(txt) || (/\bcomputer\b/i.test(txt) && txt.length <= 24))) {
            hasComputer = true;
          } else if (!taskProgressBadge) {
            const bm = txt.match(/\b(getting started|complete|\d+\s*\/\s*\d+\s*steps?)\b/i);
            if (bm) {
              taskProgressBadge = bm[1];
            }
          }
        }
      }
      const remoteBrowserOpen = Boolean(
        document.querySelector(
          'computer-use-panel, remy-computer-use-panel, [data-test-id*="remote-browser"], [aria-label*="Remote browser" i]'
        ) ||
          Array.from(document.querySelectorAll("aside, section")).find((el) => {
            if (!isVis(el) || el.getBoundingClientRect().width <= 240) return false;
            const t = String(el.textContent || "").trim().slice(0, 120);
            return t.startsWith("Remote browser") || t.includes("Preparing your computer");
          })
      );

      const hasSubstantiveBody = Boolean(
        String(rawTurn?.markdown || "").trim() ||
          (Array.isArray(rawTurn?.media) && rawTurn.media.length > 0) ||
          (Array.isArray(rawTurn?.canvases) && rawTurn.canvases.length > 0) ||
          (Array.isArray(rawTurn?.generatedFiles) && rawTurn.generatedFiles.length > 0) ||
          rawTurn?.deepResearchPlan ||
          rawTurn?.actionConfirmation ||
          (Array.isArray(rawTurn?.interactiveCards) && rawTurn.interactiveCards.length > 0)
      );
      const hasErrorNotice = Boolean(
        targetEl &&
          targetEl.querySelector('[data-test-id="error-message"], .error-message, .response-error')
      );

      // Keep Task Mode alive across multi-step transitions (e.g. Getting started -> 1/3 steps -> Remote browser -> Complete)
      // NEVER let an empty turn with premature action bar or "Finished thinking" terminate Task Mode before real output or "Complete" badge!
      const isRealGemini = /gemini\.google\.com/i.test(String(location.hostname || ""));
      const taskBadgeInProgress = Boolean(
        taskProgressBadge && !/^complete$/i.test(taskProgressBadge)
      );
      const thinkingStillActive = Boolean(
        rawTurn?.thinking?.isThinking &&
          !hasActionBar &&
          !String(rawTurn?.markdown || "").trim()
      );
      const taskActionBarReady = Boolean(
        hasActionBar &&
          (hasSubstantiveBody ||
            /^complete$/i.test(taskProgressBadge) ||
            (Number(opts.elapsedMs) >= 22_000 && !taskBadgeInProgress && !remoteBrowserOpen))
      );
      const taskModeAwaitingFinish = Boolean(
        isRealGemini &&
          opts.isTaskMode &&
          !awaitingConfirmation &&
          !hasErrorNotice &&
          !taskActionBarReady &&
          !/^complete$/i.test(taskProgressBadge)
      );
      const chatModeAwaitingBody = Boolean(
        isRealGemini &&
          !opts.isTaskMode &&
          !awaitingConfirmation &&
          !hasErrorNotice &&
          !hasSubstantiveBody &&
          Number(opts.elapsedMs) < 35_000
      );
      const isGenerating = awaitingConfirmation
        ? false
        : Boolean(
            stopBtn ||
              activeSpinners.length > 0 ||
              targetBusy ||
              hasPendingGenMedia ||
              taskBadgeInProgress ||
              thinkingStillActive ||
              taskModeAwaitingFinish ||
              chatModeAwaitingBody ||
              rawTurn?.deepResearchPlan?.status === "running"
          );

      return {
        found: Boolean(targetEl),
        turnIndex: resolvedTurnIndex,
        totalTurns: allTurnNodes.length,
        modelCount: modelNodes.length,
        isGenerating,
        hasPendingGenImage,
        hasPendingGenVideo,
        hasPendingGenAudio,
        hasPendingGenMedia,
        hasActiveGenerationSignal: Boolean(stopBtn || activeSpinners.length > 0 || targetBusy),
        hasStopButton: Boolean(stopBtn),
        activeSpinnerCount: activeSpinners.length,
        targetBusy,
        awaitingConfirmation,
        hasActionBar: opts.isTaskMode && isRealGemini ? taskActionBarReady : hasActionBar,
        hasSubstantiveBody,
        signInGate,
        cid: m ? m[1] : "",
        taskProgressBadge,
        hasComputer,
        remoteBrowserOpen,
        rawTurn,
      };
    },
    { targetMode, beforeModelCount, turnIndex, isTaskMode, elapsedMs }
  );
}

// ============================================================================
// Page Composer Configuration Helpers (Mode / Model / Thinking / Tools / Temp)
// ============================================================================

export async function configurePageComposer(
  page,
  {
    cid = "",
    model: rawModel = "",
    thinkingLevel = "",
    tools = [],
    temporary = false,
    imageAspectRatio = "",
    imageFormat = "",
    skipModelSwitch = false,
    accountTier = "",
    // Tools handled elsewhere (e.g. X11) that stale-removal must preserve.
    preserveTools = [],
    // When false, stale-tool removal is left to the X11 submit path.
    reconcileTools = true,
  } = {}
) {
  if (!page || isPageClosed(page)) return { tools: {} };
  // Tier gate at the slot layer too: over-tier models coerce to Auto
  // (unknown tier never grants Carbon).
  const model = coerceModelForTier(rawModel, accountTier);

  // 1. Temporary chat toggle (when starting new temp chat)
  if (temporary) {
    await page
      .evaluate(() => {
        const btn = document.querySelector(
          'button[data-test-id="temporary-chat-button"], button[aria-label*="Temporary chat" i], button[aria-label*="临时对话"]'
        );
        if (btn && btn.getAttribute("aria-pressed") !== "true" && btn.getAttribute("data-active") !== "true") {
          btn.click();
        }
      })
      .catch(() => {});
  }

  // Helper: ensure the Chat mode button on Google Gemini composer is genuinely pressed (idempotent & fast)
  const ensureComposerMode = async (targetMode) => {
    if (cid || targetMode !== "chat") return;
    const modeState = await page
      .evaluate((tm) => {
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const isActiveEl = (el) => {
          if (!el) return false;
          if (
            el.getAttribute("aria-selected") === "true" ||
            el.getAttribute("aria-checked") === "true" ||
            el.getAttribute("aria-pressed") === "true" ||
            el.getAttribute("data-active") === "true"
          ) {
            return true;
          }
          const cls = String(el.className || "").toLowerCase();
          if (/\b(selected|active|is-active|is-selected|mdc-tab--active|mat-button-toggle-checked)\b/.test(cls)) {
            return true;
          }
          const parentToggle = el.closest?.("mat-button-toggle, [role='tab'], [role='radio']");
          if (parentToggle && parentToggle !== el) {
            const pCls = String(parentToggle.className || "").toLowerCase();
            if (
              parentToggle.getAttribute("aria-selected") === "true" ||
              parentToggle.getAttribute("aria-checked") === "true" ||
              /\b(selected|active|mat-button-toggle-checked)\b/.test(pCls)
            ) {
              return true;
            }
          }
          return false;
        };
        const candidates = Array.from(
          document.querySelectorAll('[role="tab"], [role="radio"], mat-button-toggle button, button[data-mode], button, [role="button"]')
        ).filter((el) => !el.closest("bard-sidenav, side-navigation-v2, mat-nav-list") && isVis(el));
        const matcher = (el) => {
          const dm = String(el.getAttribute("data-mode") || "").toLowerCase();
          const t = String(el.textContent || "").trim().toLowerCase();
          return dm === "chat" || t === "chat" || t === "对话" || t === "对话模式";
        };
        const tab = candidates.find(matcher);
        if (!tab) return { found: false, alreadyActive: false };
        if (isActiveEl(tab)) return { found: true, alreadyActive: true };
        tab.click();
        return { found: true, alreadyActive: false, clicked: true };
      }, targetMode)
      .catch(() => ({ found: false, alreadyActive: false }));

    if (modeState?.alreadyActive) {
      return;
    }
    if (modeState?.clicked) {
      await page.waitForTimeout?.(180).catch(() => {});
      return;
    }
    // Fallback to Playwright locator click if DOM query missed shadow/late-hydrated toggle
    if (typeof page.locator === "function") {
      try {
        const modeRe = /^\s*(Chat|对话|对话模式)\s*$/i;
        const btnLoc = page.locator('button, [role="tab"], [role="radio"]').filter({ hasText: modeRe }).first();
        if (await btnLoc.isVisible({ timeout: 1200 }).catch(() => false)) {
          await btnLoc.click({ timeout: 2500 });
          await page.waitForTimeout?.(200).catch(() => {});
        }
      } catch {}
    }
  };

  // 2. Force Chat mode (on new conversation)
  await ensureComposerMode("chat");

  // 3. Model & Thinking level (idempotent: skip clicking if already selected; always close overlays)
  const cleanModel = skipModelSwitch ? "" : String(model || "").trim();
  const cleanThinking = normalizeThinkingLevel(thinkingLevel);
  if (cleanModel || cleanThinking) {
    const switchRes = await page
      .evaluate(
        async ({ wantedModel, wantedThinking, thinkingWords }) => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          let changedModel = false;
          let openedMenu = false;
          const closeOverlay = async () => {
            const backdrop = document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
            if (backdrop) {
              document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
              await wait(60);
            }
          };

          if (wantedModel) {
            const w = wantedModel.toLowerCase();
            const trigger = document.querySelector('[data-test-id="bard-mode-menu-button"]');
            const currentTriggerText = String(trigger?.textContent || "").trim().toLowerCase();
            const alreadyActive =
              Boolean(trigger) &&
              ((w === "auto" && currentTriggerText.includes("auto")) ||
                (w === "hydrogen" && currentTriggerText.includes("hydrogen")) ||
                (w === "neon" && currentTriggerText.includes("neon")));

            if (!alreadyActive) {
              const directModel = Array.from(
                document.querySelectorAll('[data-mode-id], [data-model-id], option[data-model-id]')
              ).find((el) => {
                const id = String(el.getAttribute("data-mode-id") || el.getAttribute("data-model-id") || "").toLowerCase();
                const txt = String(el.textContent || "").toLowerCase();
                return id === w || txt.includes(w);
              });
              if (directModel && typeof directModel.click === "function") {
                directModel.click();
                changedModel = true;
                await wait(80);
              } else if (trigger) {
                trigger.click();
                openedMenu = true;
                let items = [];
                for (let k = 0; k < 12; k += 1) {
                  await wait(40);
                  const menu = document.querySelector('[data-test-id="gem-mode-menu"]') || document;
                  items = Array.from(
                    menu.querySelectorAll('gem-menu-item[data-mode-id], [role="menuitemradio"], [role="menuitem"]')
                  );
                  if (items.length > 0) break;
                }
                const hit = items.find((el) => {
                  const id = String(el.getAttribute("data-mode-id") || "").toLowerCase();
                  const t = String(el.textContent || "").toLowerCase();
                  return id === w || t.includes(w);
                });
                if (hit) {
                  hit.click();
                  changedModel = true;
                  await wait(120);
                }
                await closeOverlay();
              }
            }
          }

          if (wantedThinking && Array.isArray(thinkingWords) && thinkingWords.length > 0) {
            const directThinking = document.querySelector(
              `button[data-thinking-level="${wantedThinking}"], [role="menuitemradio"][data-thinking-level="${wantedThinking}"]`
            );
            if (directThinking) {
              directThinking.click();
              await wait(80);
            } else {
              const trigger = document.querySelector('[data-test-id="bard-mode-menu-button"]');
              const curTxt = String(trigger?.textContent || "").trim().toLowerCase();
              const alreadyMatches =
                thinkingWords.some((w) => curTxt.includes(w)) ||
                (wantedThinking === "balanced" && !/\b(low|high)\b|低|高|快速|深度/i.test(curTxt));
              if (trigger && !alreadyMatches) {
                trigger.click();
                openedMenu = true;
                await wait(160);
                const tlItem =
                  document.querySelector('[data-test-id="gem-mode-menu"] gem-menu-item[value="thinking_level"]') ||
                  Array.from(document.querySelectorAll('[role="menuitem"], gem-menu-item, button')).find((el) =>
                    /thinking level|思考深度/i.test(String(el.textContent || ""))
                  );
                if (tlItem) {
                  tlItem.click();
                  await wait(140);
                  const opts = Array.from(
                    document.querySelectorAll(
                      '[data-test-id="gem-mode-menu"] [role="menuitemradio"], [role="menuitemradio"], gem-menu-item'
                    )
                  );
                  const match = opts.find((el) => {
                    const attr = String(el.getAttribute("data-thinking-level") || "").toLowerCase();
                    const txt = String(el.textContent || "").toLowerCase();
                    return attr === wantedThinking || thinkingWords.some((w) => txt.includes(w));
                  });
                  if (match) {
                    match.click();
                    await wait(100);
                  }
                }
                await closeOverlay();
              }
            }
          }
          return { changedModel, openedMenu };
        },
        {
          wantedModel: cleanModel,
          wantedThinking: cleanThinking,
          thinkingWords: cleanThinking ? THINKING_LEVEL_MATCHERS[cleanThinking] || [] : [],
        }
      )
      .catch(() => ({ changedModel: false, openedMenu: false }));

    // Guarantee ANY CDK overlay menu is dismissed before typing (even if openedMenu didn't match an item!)
    if ((switchRes?.openedMenu || switchRes?.changedModel) && page.keyboard && typeof page.keyboard.press === "function") {
      const hasBackdrop = await page
        .evaluate(() => Boolean(document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing")))
        .catch(() => false);
      if (hasBackdrop) {
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout?.(80).catch(() => {});
      }
    }
    if (switchRes?.changedModel) {
      // Re-verify Chat toggle stayed pressed ONLY if we actually switched models
      await ensureComposerMode("chat");
    }
  }

  // 4. Tools: deactivate stale tools, enable each requested tool and VERIFY
  // its specific chip (or checked menu entry). Any requested tool that cannot
  // be verified throws instead of silently sending as plain chat.
  const normTools = (Array.isArray(tools) ? tools : []).filter((t) => VALID_CHAT_TOOLS.includes(t));
  const preservedTools = (Array.isArray(preserveTools) ? preserveTools : []).filter((t) =>
    VALID_CHAT_TOOLS.includes(t)
  );
  const toolSpecs = [...VALID_CHAT_TOOLS, "canvas"].map((id) => ({
    id,
    words: [...(TOOL_LABEL_MATCHERS[id] || [id])],
    chipWords: [...(TOOL_CHIP_SPECS[id]?.chipWords || [])],
    chipPhrases: [...(TOOL_CHIP_SPECS[id]?.chipPhrases || [])],
  }));
  const toolResults = {};

  // Shared in-page helpers, serialized into each evaluate below.
  // In-page tool helpers are inlined into each evaluate below (no eval()).

  // One in-page dispatch for stale-removal / activation / verification so
  // the matching helpers exist exactly once. Logic mirrors
  // tool-menu-match.mjs (scored labels, icon-ligature stripping, cross-tool
  // and upload guards, filename-chip exclusion); keep them in sync.
  const toolDomAction = async (action, payload = {}) =>
    page.evaluate(
      async ({ action, specs, spec, keep, excludeWords }) => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return r.width >= 2 && r.height >= 2;
        };
        const inTurnOrNav = (el) =>
          Boolean(
            el.closest?.(
              "model-response, user-query, [data-role='model'], [data-role='user'], bard-sidenav, side-navigation-v2, mat-sidenav, nav"
            )
          );
        const inMenu = (el) => Boolean(el.closest?.(".cdk-overlay-container, [role='menu']"));
        // Never a bare first <form>: an unrelated form earlier in the DOM
        // would scope chip search away from the real composer.
        const composerRoot = () =>
          document.querySelector("input-area-v2, .input-area-container") ||
          document.querySelector("rich-textarea")?.closest("form, div.input-area, div[class*='input']") ||
          document.body;
        const ICONS = new Set([
          "imagesmode", "photo_library", "add_photo_alternate", "movie", "videocam",
          "smart_display", "music_note", "library_music", "queue_music",
          "travel_explore", "menu_book", "auto_awesome", "close", "check",
          "expand_more", "arrow_drop_down",
        ]);
        const norm = (v) => {
          let text = String(v || "").replace(/\s+/g, " ").trim().toLowerCase();
          for (let i = 0; i < 2; i += 1) {
            const space = text.indexOf(" ");
            if (space <= 0 || !ICONS.has(text.slice(0, space))) break;
            const rest = text.slice(space + 1).trim();
            if (!rest) break;
            text = rest;
          }
          return text;
        };
        const fileRe = /\.(png|jpe?g|gif|webp|bmp|svg|mp4|mov|mp3|wav|pdf|docx?|xlsx?|pptx?|txt|md|csv|zip)\b/i;
        const phraseHit = (hay, phrase) => {
          const p = String(phrase || "").toLowerCase();
          if (!hay || !p) return 0;
          if (hay === p) return 100 + p.length;
          const firstSegment = hay.split(/[·|•\-–—:：]/)[0].trim();
          if (firstSegment === p) return 95 + p.length;
          if (hay.startsWith(p + " ") || hay.startsWith(p + "·")) return 85 + p.length;
          if (/[㐀-鿿]/.test(p)) return hay.includes(p) ? 70 + p.length : 0;
          const idx = hay.indexOf(p);
          if (idx < 0) return 0;
          const before = idx === 0 ? " " : hay[idx - 1];
          const after = hay[idx + p.length] || " ";
          return /[\s·|•\-–—:：,，()（）/]/.test(before) && /[\s·|•\-–—:：,，()（）/]/.test(after)
            ? 60 + p.length
            : 0;
        };
        const isChecked = (el) =>
          Boolean(el) &&
          (el.getAttribute("aria-checked") === "true" ||
            el.getAttribute("aria-pressed") === "true" ||
            el.getAttribute("data-active") === "true" ||
            Boolean(el.querySelector?.('[aria-checked="true"]')));
        const directToggle = (id) => {
          const el = document.querySelector('button[data-tool="' + id + '"], [data-test-id="tool-' + id + '"]');
          return el && !inTurnOrNav(el) && !inMenu(el) ? el : null;
        };
        const chipSel =
          "input-companion-chip, .input-companion-chip, [class*='companion-chip'], [data-test-id*='companion-chip']";
        const collect = (scope) => ({
          buttons: Array.from(scope.querySelectorAll("button")).filter(
            (b) => isVis(b) && !inTurnOrNav(b) && !inMenu(b)
          ),
          chips: Array.from(scope.querySelectorAll(chipSel)).filter(
            (c) => isVis(c) && !inTurnOrNav(c) && !inMenu(c)
          ),
        });
        const scoped = () => {
          const root = composerRoot();
          const found = collect(root);
          if (root !== document.body && found.chips.length === 0) return collect(document.body);
          return found;
        };
        const deselectButton = (sp) => {
          const { buttons } = scoped();
          return (
            buttons.find((b) => {
              const aria = norm(b.getAttribute("aria-label"));
              if (!/(deselect|remove|clear|close|取消选择|移除|清除|关闭)/.test(aria)) return false;
              if (fileRe.test(aria)) return false;
              return sp.chipWords.some((w) => aria.includes(w.toLowerCase()));
            }) || null
          );
        };
        const chipActive = (sp) => {
          if (isChecked(directToggle(sp.id))) return true;
          if (deselectButton(sp)) return true;
          const { buttons, chips } = scoped();
          const chipLabel = chips.some((c) => {
            const hays = [norm(c.textContent), norm(c.getAttribute("aria-label"))].filter(Boolean);
            return hays.some((hay) => {
              if (fileRe.test(hay)) return false;
              let score = 0;
              for (const phrase of sp.chipPhrases) score = Math.max(score, phraseHit(hay, phrase));
              if (score === 0) return false;
              for (const other of specs) {
                if (other.id === sp.id) continue;
                for (const phrase of other.chipPhrases) {
                  if (String(phrase).length >= 4 && phraseHit(hay, phrase) > score) return false;
                }
              }
              return true;
            });
          });
          if (chipLabel) return true;
          // The aspect-ratio companion only exists while the image tool is on.
          if (sp.id === "image_gen") {
            return buttons.some((b) =>
              /aspect ratio|画幅比例|画幅/i.test(
                String(b.getAttribute("aria-label") || "") + " " + String(b.textContent || "")
              )
            );
          }
          return false;
        };
        const plusButton = () =>
          document.querySelector(
            'button[aria-label="Upload & tools"], button[aria-label*="Upload & tools" i], ' +
              'button[aria-label*="Open upload" i], button[aria-label*="Add files" i], button[aria-label*="Attach" i], ' +
              'button[aria-label*="上传和工具"], button[aria-label*="上传与工具"], button[aria-label*="添加"], ' +
              'button[aria-label*="上传"], button[data-test-id="tools-menu-button"]'
          );
        const closeOverlay = async () => {
          const backdrop = document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
          if (backdrop) {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            await wait(80);
            const still = document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
            if (still) {
              still.click();
              await wait(80);
            }
          }
        };
        const menuItems = () =>
          Array.from(
            document.querySelectorAll(
              '[role="menuitemcheckbox"], [role="menuitemradio"], [role="menuitem"], gem-menu-item, .mat-mdc-menu-item, button[data-tool]'
            )
          ).filter((el) => isVis(el) && !inTurnOrNav(el));
        const menuLabels = () =>
          menuItems()
            .map((el) => norm(el.textContent) || norm(el.getAttribute("aria-label")))
            .filter(Boolean)
            .map((t) => t.slice(0, 40))
            .slice(0, 12);
        const findMenuItem = (sp) => {
          let best = null;
          let bestScore = 0;
          for (const el of menuItems()) {
            const attr = String(el.getAttribute("data-tool") || "").toLowerCase();
            if (attr === sp.id) return { el, score: 1000 };
            const hays = [norm(el.textContent), norm(el.getAttribute("aria-label")), norm(el.getAttribute("title"))].filter(
              Boolean
            );
            for (const hay of hays) {
              if (/^(upload|add files?|attach|上传|添加文件|添加附件)/.test(hay)) continue;
              let score = 0;
              for (const w of sp.words) score = Math.max(score, phraseHit(hay, w));
              if (score === 0) continue;
              for (const other of specs) {
                if (other.id === sp.id) continue;
                for (const w of other.words) {
                  if (String(w).length >= 4 && phraseHit(hay, w) > score) {
                    score = 0;
                    break;
                  }
                }
                if (score === 0) break;
              }
              if (score > bestScore) {
                bestScore = score;
                best = el;
              }
            }
          }
          return best ? { el: best, score: bestScore } : null;
        };
        const openMenuAndFind = async (sp) => {
          const plus = plusButton();
          if (!plus) return { item: null, reason: "tools_button_not_found", labels: [] };
          plus.click();
          let found = null;
          for (let i = 0; i < 12 && !found; i += 1) {
            await wait(150);
            found = findMenuItem(sp);
          }
          if (!found) {
            const moreTools = Array.from(
              document.querySelectorAll('[role="menuitem"], gem-menu-item, button')
            ).find((el) => isVis(el) && /more tools|更多工具/i.test(el.textContent || ""));
            if (moreTools) {
              moreTools.click();
              for (let i = 0; i < 8 && !found; i += 1) {
                await wait(150);
                found = findMenuItem(sp);
              }
            }
          }
          return { item: found?.el || null, score: found?.score || 0, labels: menuLabels() };
        };
        const waitChip = async (sp, ticks = 12) => {
          for (let i = 0; i < ticks; i += 1) {
            await wait(250);
            if (chipActive(sp)) return true;
          }
          return false;
        };

        if (action === "removeStale") {
          const removed = [];
          const stillActive = [];
          for (const sp of specs) {
            if (keep.includes(sp.id)) continue;
            if (!chipActive(sp)) continue;
            const btn = deselectButton(sp) || (isChecked(directToggle(sp.id)) ? directToggle(sp.id) : null);
            if (btn) {
              btn.click();
              await wait(220);
            }
            if (chipActive(sp)) stillActive.push(sp.id);
            else removed.push(sp.id);
          }
          return { removed, stillActive };
        }

        if (action === "verify") {
          const wanted = specs.filter((s) => keep.includes(s.id));
          const missingIds = wanted.filter((s) => !chipActive(s)).map((s) => s.id);
          if (missingIds.length === 0) return { missing: [] };
          // Checked menu entry also verifies (chip rendering may differ).
          const stillMissing = [];
          for (const sp of wanted.filter((s) => missingIds.includes(s.id))) {
            const { item } = await openMenuAndFind(sp);
            if (!item || !isChecked(item)) stillMissing.push(sp.id);
            await closeOverlay();
          }
          return { missing: stillMissing };
        }

        // action === "activate"
        if (chipActive(spec)) return { ok: true, via: "already_active", signal: "chip" };
        const direct = directToggle(spec.id);
        if (direct) {
          if (isChecked(direct)) return { ok: true, via: "direct_toggle", signal: "menu_checked" };
          direct.click();
          if (await waitChip(spec, 8)) return { ok: true, via: "direct_toggle", signal: "chip" };
          return { ok: false, reason: "tool_not_verified" };
        }
        let { item, labels, reason } = await openMenuAndFind(spec);
        if (!item) {
          await closeOverlay();
          return { ok: false, reason: reason || "tool_item_not_found", menuLabels: labels };
        }
        const label = (norm(item.textContent) || norm(item.getAttribute("aria-label"))).slice(0, 60);
        if (isChecked(item)) {
          // Already on upstream; clicking would toggle it OFF.
          await closeOverlay();
          return { ok: true, via: "menu", signal: "menu_checked", label, menuLabels: labels };
        }
        item.scrollIntoView?.({ block: "nearest" });
        item.click();
        if (await waitChip(spec)) {
          await closeOverlay();
          return { ok: true, via: "menu", signal: "chip", label, menuLabels: labels };
        }
        await closeOverlay();
        // Reopen once: checked entry proves it is on; unchecked gets one
        // more click before failing this attempt.
        const reopened = await openMenuAndFind(spec);
        if (reopened.item && isChecked(reopened.item)) {
          await closeOverlay();
          return { ok: true, via: "menu", signal: "menu_checked_reopen", label, menuLabels: reopened.labels };
        }
        if (reopened.item) {
          reopened.item.scrollIntoView?.({ block: "nearest" });
          reopened.item.click();
          if (await waitChip(spec, 8)) {
            await closeOverlay();
            return { ok: true, via: "menu", signal: "chip_after_reclick", label, menuLabels: reopened.labels };
          }
        }
        await closeOverlay();
        return { ok: false, reason: "tool_not_verified", label, menuLabels: reopened.labels || labels };
      },
      {
        action,
        specs: toolSpecs,
        spec: payload.spec || null,
        keep: payload.keep || [],
        excludeWords: [...TOOL_MENU_EXCLUDE_WORDS],
      }
    );

  if (reconcileTools) {
    // 4a. Remove stale tools that were not requested (previous turn/user).
    const staleRes = await toolDomAction("removeStale", {
      keep: [...normTools, ...preservedTools],
    }).catch(() => ({ removed: [], stillActive: [] }));
    for (const id of staleRes?.removed || []) {
      logMediaToolOutcome("tool_deactivation", { tool: id, ok: true, via: "dom" });
    }
    if ((staleRes?.stillActive || []).length > 0) {
      const staleId = staleRes.stillActive[0];
      logMediaToolOutcome("tool_deactivation", { tool: staleId, ok: false, via: "dom" });
      throw createRelayError(
        502,
        "TOOL_ACTIVATION_FAILED",
        `A stale ${staleId} tool is still active upstream and could not be removed; the message was not sent. Please retry.`
      );
    }
  }

  const activateToolDom = async (toolId) => {
    const spec = toolSpecs.find((s) => s.id === toolId);
    return toolDomAction("activate", { spec }).catch((err) => ({
      ok: false,
      reason: `evaluate_failed:${String(err?.message || err).slice(0, 80)}`,
    }));
  };

  const verifyToolsDom = async (toolIds) => {
    if (toolIds.length === 0) return [];
    const res = await toolDomAction("verify", { keep: toolIds }).catch(() => null);
    // verify checks every spec; intersect with the requested ids. Specs for
    // unrequested tools are inactive by design after stale removal, so
    // filter to toolIds only.
    const missing = Array.isArray(res?.missing) ? res.missing.filter((id) => toolIds.includes(id)) : [...toolIds];
    return missing;
  };

  for (const toolId of normTools) {
    let res = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      res = await activateToolDom(toolId);
      logMediaToolOutcome("tool_activation", {
        tool: toolId,
        ok: Boolean(res?.ok),
        via: res?.via || undefined,
        signal: res?.signal || undefined,
        reason: res?.reason || undefined,
        label: res?.label || undefined,
        menuLabels: res?.menuLabels || undefined,
        attempt,
      });
      if (res?.ok) break;
    }
    toolResults[toolId] = res;
    if (!res?.ok) {
      throw createRelayError(
        502,
        "TOOL_ACTIVATION_FAILED",
        `Could not enable the requested ${toolId} tool upstream (${res?.reason || "unknown"}); the message was not sent as plain chat. Please retry.`
      );
    }
  }

  if (normTools.length > 0) {
    const activeNow = await x11ReadActiveToolsOnPage(page).catch(() => []);
    const staleNow = activeNow.filter((t) => !normTools.includes(t) && !preservedTools.includes(t));
    if (staleNow.length > 0) {
      logMediaToolOutcome("tool_activation", { tools: normTools, ok: false, reason: `stale_tool_still_active:${staleNow.join(",")}` });
      throw createRelayError(
        502,
        "TOOL_ACTIVATION_FAILED",
        `A stale ${staleNow[0]} tool is still active upstream; the message was not sent. Please retry.`
      );
    }
  }

  // Mutual exclusion: enabling a later tool may drop an earlier one upstream.
  if (normTools.length > 1) {
    let missing = await verifyToolsDom(normTools);
    if (missing.length > 0) {
      for (const toolId of missing) {
        toolResults[toolId] = await activateToolDom(toolId);
      }
      missing = await verifyToolsDom(normTools);
      if (missing.length > 0) {
        logMediaToolOutcome("tool_activation", { tools: normTools, ok: false, reason: `mutual_exclusion:${missing.join(",")}` });
        throw createRelayError(
          502,
          "TOOL_ACTIVATION_FAILED",
          `The requested tools (${normTools.join(", ")}) cannot all be active upstream at once (${missing.join(", ")} was dropped); the message was not sent. Please select one tool and retry.`
        );
      }
    }
  }

  // Companion image options (aspect ratio / format) when image_gen is enabled.
  // Preference only: failure is logged, never silently claimed as applied.
  if (normTools.includes("image_gen") && (imageAspectRatio || imageFormat)) {
    const optRes = await page
      .evaluate(
        async ({ aspectRatio, imgFormat }) => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const pick = async (reSrc, val, aliases) => {
            if (!val) return true;
            const re = new RegExp(reSrc, "i");
            const chip = Array.from(
              document.querySelectorAll("input-companion-chip button, .input-companion-wrapper button")
            ).find((b) => re.test(b.getAttribute("aria-label") || "") || re.test(b.textContent || ""));
            if (!chip) return false;
            if (aliases.some((a) => String(chip.textContent || "").trim().toLowerCase() === a.toLowerCase())) {
              return true;
            }
            chip.click();
            await wait(120);
            const opt = Array.from(
              document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], .mat-mdc-menu-item')
            ).find((o) => {
              const t = String(o.textContent || "").trim().toLowerCase();
              return aliases.some((a) => t === a.toLowerCase() || t.includes(a.toLowerCase()));
            });
            if (!opt) return false;
            opt.click();
            await wait(80);
            return true;
          };
          const aspectOk =
            !aspectRatio || aspectRatio === "Aspect ratio"
              ? true
              : await pick("aspect ratio|画幅比例|画幅|1:1|9:16|3:4|4:3|16:9", aspectRatio, [aspectRatio]);
          const formatAliases =
            String(imgFormat || "").toLowerCase() === "image"
              ? ["Image", "图片", "静态图片"]
              : String(imgFormat || "").toLowerCase() === "gif"
                ? ["GIF", "动图"]
                : [imgFormat];
          const formatOk =
            !imgFormat || imgFormat === "Format"
              ? true
              : await pick("^format$|^image$|^gif$|输出格式|^格式$|静态图片|^图片$|^动图$", imgFormat, formatAliases);
          return { aspectOk, formatOk };
        },
        { aspectRatio: String(imageAspectRatio || ""), imgFormat: String(imageFormat || "") }
      )
      .catch(() => ({ aspectOk: false, formatOk: false }));
    if (!optRes?.aspectOk || !optRes?.formatOk) {
      console.warn("[slot-chat] image option selection failed; continuing with upstream default", {
        aspectOk: Boolean(optRes?.aspectOk),
        formatOk: Boolean(optRes?.formatOk),
      });
    }
    toolResults.image_options = optRes;
  }

  return { tools: toolResults };
}

async function submitPromptOnPage(page, promptText, { attachmentCount = 0 } = {}) {
  const textStr = String(promptText ?? "");
  const hasRealLocator = Boolean(page && typeof page.locator === "function" && page.keyboard && typeof page.keyboard.insertText === "function");

  if (hasRealLocator) {
    // 0. Ensure no lingering CDK backdrop can swallow clicks on the composer editor
    const hasOpenBackdrop = await page
      .evaluate(() => Boolean(document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing")))
      .catch(() => false);
    if (hasOpenBackdrop && typeof page.keyboard.press === "function") {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout?.(80).catch(() => {});
    }

    // 1. Click real editor via Playwright hit-test so Blink/Quill focuses and places caret reliably
    const editorLoc = page.locator(COMPOSER_EDITOR_SELECTOR).first();
    const clickedEditor = await editorLoc.click({ timeout: 4000 }).then(() => true).catch(() => false);
    if (!clickedEditor) {
      const exists = await page
        .evaluate((sel) => Boolean(document.querySelector(sel)), COMPOSER_EDITOR_SELECTOR)
        .catch(() => false);
      if (!exists) {
        throw createRelayError(502, "PROXY_10808_ERROR", "Could not find the upstream chat input box");
      }
    }

    // 2. Enter the prompt, then READ BACK the composer and require it to
    // contain the prompt. Non-empty is not enough: an attachment chip's
    // file name reads as editor text even when typing missed, which sent
    // the file upstream without the user's instruction. Re-enter if
    // missing; never click send while a non-empty prompt is absent.
    if (textStr.trim()) {
      const readComposerText = () =>
        page.evaluate(READ_COMPOSER_TEXT_FN, COMPOSER_EDITOR_SELECTOR).catch(() => "");
      let verified = false;
      for (let attempt = 1; attempt <= 3 && !verified; attempt += 1) {
        if (attempt > 1) {
          await editorLoc.click({ timeout: 4000 }).catch(() => {});
        }
        await page.evaluate(CLEAR_COMPOSER_TEXT_FN, COMPOSER_EDITOR_SELECTOR).catch(() => false);
        await page.evaluate(FOCUS_COMPOSER_END_FN, COMPOSER_EDITOR_SELECTOR).catch(() => false);
        if (attempt < 3) {
          await page.keyboard.insertText(textStr).catch(() => {});
        } else {
          await page
            .evaluate(INSERT_COMPOSER_TEXT_FN, { sel: COMPOSER_EDITOR_SELECTOR, text: textStr })
            .catch(() => "");
        }
        await page.waitForTimeout?.(150).catch(() => {});
        const landed = await readComposerText();
        verified = promptPresentInEditor(landed, textStr);
        if (!verified) {
          try {
            console.info("[attach] prompt_paste_retry", {
              attempt,
              promptChars: textStr.length,
              editorChars: String(landed || "").length,
              attachments: Number(attachmentCount) || 0,
              path: "dom",
            });
          } catch {}
        }
      }
      if (!verified) {
        const landed = await readComposerText();
        try {
          console.info("[attach] prompt_missing_before_send", {
            promptChars: textStr.length,
            editorChars: String(landed || "").length,
            attachments: Number(attachmentCount) || 0,
            path: "dom",
          });
        } catch {}
        throw createRelayError(
          502,
          "PROXY_10808_ERROR",
          "The prompt text did not reach the Gemini composer, so the message was not sent without it. Please retry."
        );
      }
      try {
        console.info("[attach] prompt_verified", {
          promptChars: textStr.length,
          attachments: Number(attachmentCount) || 0,
          path: "dom",
        });
      } catch {}
    }

    // Record pre-submit DOM counts/path so we NEVER double-submit in Task Mode when Angular takes >450ms to clear editor
    const preSubmitState = await page
      .evaluate(() => ({
        userCount: document.querySelectorAll("user-query, [data-role='user']").length,
        modelCount: document.querySelectorAll("model-response, [data-role='model']").length,
        pathname: String(location.pathname || ""),
      }))
      .catch(() => ({ userCount: 0, modelCount: 0, pathname: "" }));

    // 3. Wait up to 3000ms for Angular to enable the Send button, then click it (or press Enter)
    const sendInfo = await page
      .evaluate(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const findSend = () => {
          const direct =
            document.querySelector('button[data-test-id="send-button"]') ||
            document.querySelector('button[aria-label="Send message"]') ||
            document.querySelector('button[aria-label="Submit"]') ||
            document.querySelector('button[aria-label="Send"]') ||
            document.querySelector('button[aria-label="发送消息"]') ||
            document.querySelector('button[aria-label="发送"]') ||
            document.querySelector('button[aria-label="提交"]') ||
            document.querySelector(".send-button-container button.send-button, input-area-v2 button.send-button, button.send-button");
          if (direct && isVis(direct)) return direct;
          const area = document.querySelector("input-area-v2, .input-area-container, main") || document;
          const btns = Array.from(area.querySelectorAll("button")).filter(isVis);
          return (
            btns.find((b) => {
              const aria = String(b.getAttribute("aria-label") || "").toLowerCase();
              const mat = String(b.querySelector("mat-icon, gem-icon")?.textContent || b.textContent || "").toLowerCase();
              return (
                /send|submit|发送|提交/.test(aria) ||
                /arrow_upward|send/.test(mat)
              );
            }) || null
          );
        };
        for (let i = 0; i < 60; i += 1) {
          const btn = findSend();
          if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
            btn.click();
            return {
              clicked: true,
              aria: btn.getAttribute("aria-label") || "",
              tid: btn.getAttribute("data-test-id") || "",
              iter: i,
            };
          }
          await wait(50);
        }
        return { clicked: false };
      })
      .catch((e) => ({ clicked: false, err: String(e?.message || e) }));

    const clickedSend = Boolean(sendInfo?.clicked);

    if (!clickedSend && typeof page.keyboard.press === "function") {
      await page.keyboard.press("Enter");
    }

    // 4. Fast-poll submission confirmation on real Gemini pages (exits in ~40ms when confirmed; NEVER double-submits if turn/URL/stop already changed!)
    if (/gemini\.google\.com/i.test(String(page.url?.() || ""))) {
      const confirmMaxMs = clickedSend ? 2200 : 700;
      const confirmed = await page
        .evaluate(
          async ({ before, maxWaitMs }) => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const deadline = Date.now() + maxWaitMs;
            while (Date.now() < deadline) {
              const stop = Array.from(
                document.querySelectorAll(
                  'button[aria-label*="Stop" i], button[aria-label*="停止"], button[data-test-id="stop-button"], button.stop-button'
                )
              ).find((b) => {
                if (!b || b.disabled) return false;
                if (
                  b.closest(
                    "bard-sidenav, side-navigation-v2, conversations-list, mat-sidenav, nav, .conversations-container, .conversation-items-container, model-response, user-query"
                  )
                ) {
                  return false;
                }
                const r = b.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return false;
                const aria = String(b.getAttribute("aria-label") || "").trim();
                return aria.length <= 64 && !/^(?:more\s+options|open\s+menu|更多选项|菜单)/i.test(aria);
              });
              if (stop) return true;
              if (String(location.pathname || "") !== before.pathname) return true;
              if (document.querySelectorAll("user-query, [data-role='user']").length > before.userCount) return true;
              if (document.querySelectorAll("model-response, [data-role='model']").length > before.modelCount) return true;
              if (document.querySelector("remy-plan-pill, computer-use-action-menu, spark-thinking-steps")) return true;
              const ed =
                document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
                document.querySelector('[contenteditable="true"][role="textbox"]') ||
                document.querySelector("rich-textarea textarea, textarea");
              const val = String(ed ? (ed.value !== undefined ? ed.value : ed.textContent || "") : "").trim();
              if (val.length === 0) return true;
              await wait(40);
            }
            return false;
          },
          { before: preSubmitState, maxWaitMs: confirmMaxMs }
        )
        .catch(() => true);

      if (!confirmed) {
        const sendLoc = page
          .locator(
            'button[aria-label="Send message"], button[aria-label="Submit"], button[aria-label="Send"], button[data-test-id="send-button"], button.send-button'
          )
          .first();
        const clickedAgain = await sendLoc.click({ timeout: 2000 }).then(() => true).catch(() => false);
        if (!clickedAgain && typeof page.keyboard.press === "function") {
          await page.keyboard.press("Enter").catch(() => {});
        }
      }
    }
    return;
  }

  // Fallback for synthetic/unit-test mock pages without page.keyboard.insertText.
  // Same atomicity rule: clear text (chips preserved), insert, read back,
  // and only then click send.
  await page.evaluate(CLEAR_COMPOSER_TEXT_FN, COMPOSER_EDITOR_SELECTOR).catch(() => false);
  if (textStr.trim()) {
    await page
      .evaluate(INSERT_COMPOSER_TEXT_FN, { sel: COMPOSER_EDITOR_SELECTOR, text: textStr })
      .catch(() => "");
    const landed = await page
      .evaluate(READ_COMPOSER_TEXT_FN, COMPOSER_EDITOR_SELECTOR)
      .catch(() => "");
    if (!promptPresentInEditor(landed, textStr)) {
      try {
        console.info("[attach] prompt_missing_before_send", {
          promptChars: textStr.length,
          editorChars: String(landed || "").length,
          attachments: Number(attachmentCount) || 0,
          path: "dom_fallback",
        });
      } catch {}
      throw createRelayError(
        502,
        "PROXY_10808_ERROR",
        "The prompt text did not reach the Gemini composer, so the message was not sent without it. Please retry."
      );
    }
  }
  const filled = await page.evaluate(() => {
    const editor =
      document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"][role="textbox"]') ||
      document.querySelector('textarea[data-test-id="composer-input"]') ||
      document.querySelector('textarea[aria-label*="Gemini" i]') ||
      document.querySelector("rich-textarea textarea, textarea");
    if (!editor) return { ok: false, error: "Could not find the upstream chat input box" };

    const sendBtn =
      document.querySelector('button[data-test-id="send-button"]') ||
      document.querySelector('button[aria-label="Send message"]') ||
      document.querySelector('button[aria-label="发送消息"]') ||
      document.querySelector('button[aria-label="发送"]') ||
      document.querySelector('button[aria-label="提交"]') ||
      document.querySelector(".send-button-container button.send-button, input-area-v2 button.send-button");

    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click();
      return { ok: true, submittedBy: "click" };
    }
    return { ok: true, submittedBy: "enter" };
  });

  if (!filled?.ok) {
    throw createRelayError(502, "PROXY_10808_ERROR", filled?.error || "The upstream input box is unavailable");
  }
  if (filled.submittedBy === "enter" && page.keyboard && typeof page.keyboard.press === "function") {
    await page.keyboard.press("Enter");
  }
}

export async function attachFilesOnPage(page, stagedFiles = [], signal = null, { settleTimeoutMs = null } = {}) {
  if (!page || isPageClosed(page) || !Array.isArray(stagedFiles) || stagedFiles.length === 0) {
    return;
  }
  const filePayloads = stagedFiles
    .filter((f) => f && Buffer.isBuffer(f.buffer) && f.buffer.length > 0)
    .map((f) => ({
      name: String(f.name || "upload.bin"),
      mimeType: String(f.mimeType || "application/octet-stream"),
      buffer: f.buffer,
    }));
  if (filePayloads.length === 0) {
    throw createRelayError(
      400,
      "UNSUPPORTED_FILE",
      "Attachment data is missing; the message was not sent without its attachments. Please add the attachment again."
    );
  }

  const names = filePayloads.map((f) => f.name);
  const readComposerPreviewState = () =>
    page.evaluate(READ_ATTACHMENT_STATE_FN, names).catch(() => ({
      chipCount: 0, previewImgCount: 0, readyImgs: 0, progressCount: 0,
      errorChips: 0, sendEnabled: false, nameMatches: 0,
    }));

  const beforeState = await readComposerPreviewState();
  let attached = false;

  // 1. Preferred authentic flow: click composer '+' button -> 'Upload files' and fulfill Playwright filechooser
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
          document.querySelector('button[aria-label*="Attach" i]') ||
          document.querySelector('button[aria-label*="tools" i]') ||
          document.querySelector('button[aria-label*="添加"]') ||
          document.querySelector('button[aria-label*="上传"]') ||
          document.querySelector('button[data-test-id="tools-menu-button"]');
        if (direct && isVis(direct)) {
          direct.click();
          return true;
        }
        // Fallback: leftmost visible button inside the composer container holding rich-textarea / textbox
        const editor =
          document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
          document.querySelector('[contenteditable="true"][role="textbox"]') ||
          document.querySelector("rich-textarea, textarea");
        let box = editor?.parentElement || null;
        while (box && box !== document.body) {
          const btns = Array.from(box.querySelectorAll("button")).filter(isVis);
          const r = box.getBoundingClientRect();
          if (btns.length >= 2 && r.height < 320 && r.width > 240) {
            btns.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
            btns[0].click();
            return true;
          }
          box = box.parentElement;
        }
        return false;
      })
      .catch(() => false);

    if (clickedPlus) {
      await page.waitForTimeout?.(300).catch(() => {});
      const uploadItemLoc = page
        .locator('[role="menuitem"], gem-menu-item, .mat-mdc-menu-item, button, li')
        .filter({ hasText: /upload files|upload image|from device|上传文件|上传图片/i })
        .first();
      const hasUploadItem = await uploadItemLoc.isVisible({ timeout: 3000 }).catch(() => false);
      if (hasUploadItem) {
        try {
          const [chooser] = await awaitWithAbort(
            Promise.all([
              page.waitForEvent("filechooser", { timeout: 6000 }),
              uploadItemLoc.click({ timeout: 3000 }),
            ]),
            signal
          );
          await chooser.setFiles(filePayloads);
          attached = true;
        } catch {
          // Fall through to direct <input type="file"> fallback below
        }
      }
    }
  }

  // 2. Fallback: attach directly to hidden/mounted <input type="file"> if present
  if (!attached && typeof page.locator === "function") {
    const inputLoc = page.locator('input[type="file"]').first();
    if ((await inputLoc.count().catch(() => 0)) > 0) {
      await inputLoc.setInputFiles(filePayloads);
      attached = true;
    }
  }

  // Dismiss any lingering overlay menu
  if (page.keyboard && typeof page.keyboard.press === "function") {
    const hasBackdrop = await page
      .evaluate(() => Boolean(document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing")))
      .catch(() => false);
    if (hasBackdrop) {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout?.(120).catch(() => {});
    }
  }

  if (!attached) {
    throw createRelayError(502, "UPSTREAM_BUSY", "Could not trigger the upstream file upload picker. Please try again later.");
  }

  // 3. Wait until upstream confirms the attachments are in the composer
  // and finished uploading (multi-signal, see attachment-settle). Bail
  // early when nothing appears at all. On timeout/error, fail loudly —
  // never submit without the attachment.
  const expected = {
    files: filePayloads.length,
    images: filePayloads.filter((f) => /^image\//i.test(f.mimeType)).length,
  };
  const totalBytes = filePayloads.reduce((n, f) => n + f.buffer.length, 0);
  const startedAt = Date.now();
  const uploadDeadline = startedAt + (
    Number(settleTimeoutMs) > 0
      ? Math.max(50, Number(settleTimeoutMs))
      : attachmentSettleTimeoutMs(totalBytes)
  );
  const seenDeadline = startedAt + attachmentSeenTimeoutMs(totalBytes);
  let seenPreview = false;
  let stableReadyTicks = 0;
  let settled = false;
  let upstreamError = false;
  let lastReason = "not_seen";
  let lastState = null;
  while (Date.now() < uploadDeadline) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason || "USER_STOP");
    }
    const status = await readComposerPreviewState();
    lastState = status;
    const ev = evaluateAttachmentSettle(status, beforeState, expected);
    lastReason = ev.reason;
    if (ev.seen) seenPreview = true;
    if (ev.reason === "upstream_error") { upstreamError = true; break; }
    if (ev.ready) {
      stableReadyTicks += 1;
      if (stableReadyTicks >= 3) {
        await page.waitForTimeout?.(200).catch(() => {});
        settled = true;
        break;
      }
    } else {
      stableReadyTicks = 0;
      if (!seenPreview && Date.now() >= seenDeadline) break;
    }
    await page.waitForTimeout?.(250).catch(() => {});
  }
  try {
    console.info(`[attach] ${settled ? "settled" : "settle_failed"}`, {
      path: "dom", reason: lastReason, seenPreview,
      elapsedMs: Date.now() - startedAt, files: expected.files, bytes: totalBytes,
      ...(settled ? {} : { state: lastState }),
    });
  } catch {}
  if (!settled) {
    throw createRelayError(
      502,
      "UPSTREAM_BUSY",
      upstreamError
        ? "Gemini rejected the attachment upload; the message was not sent without it. Please retry."
        : seenPreview
          ? "The attachment did not finish uploading upstream; the message was not sent without it. Please retry."
          : "The attachment never appeared in the upstream composer; the message was not sent without it. Please retry."
    );
  }
}

// ============================================================================
// 1. streamChatMessage
// ============================================================================

export async function streamChatMessage(runtime, params = {}, emit) {
  const {
    userId = "",
    cid = "",
    requestId: rawRequestId = "",
    prompt = "",
    model: rawModel = "",
    thinkingLevel: rawThinkingLevel = "balanced",
    tools: rawTools = [],
    uploads: rawUploads = [],
    stagedFiles: rawStagedFiles = [],
    gemId = null,
    temporary = false,
    imageAspectRatio = "",
    imageFormat = "",
    inlineFiles = undefined,
    signal = null,
    timeoutMs = undefined,
    idleTimeoutMs = undefined,
    pollIntervalMs = MUTATION_FALLBACK_POLL_MS,
    heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
    executeRpc = executeStreamGenerateRpc,
    tlsOptions = undefined,
    httpsRequest = undefined,
    agent = undefined,
    signMediaToken = undefined,
    wizTokens = null,
  } = params || {};

  // Hard guard: legacy inlineFiles base64 transport is completely abolished
  if (hasInlineFilesPayload(inlineFiles)) {
    throw createRelayError(400, "UNSUPPORTED_FILE", "Inline inlineFiles transfer has been removed. Please use the streaming upload channel.");
  }

  // Agent/task mode was removed: every send is a chat send. Model is
  // coerced to the slot account's tier (Carbon is Ultra-only).
  const mode = "chat";
  const accountTier =
    typeof runtime?.getAccountTier === "function"
      ? runtime.getAccountTier()
      : runtime?.lastHealth?.googleTier || "";
  const model = coerceModelForTier(rawModel, accountTier);

  const rawThinkingStr = String(rawThinkingLevel ?? "").trim();
  const thinkingLevel = rawThinkingStr ? normalizeThinkingLevel(rawThinkingStr) : "";
  if (rawThinkingStr && !thinkingLevel) {
    throw createRelayError(
      400,
      "FORBIDDEN",
      `Unsupported thinking level (allowed: ${VALID_THINKING_LEVELS.join(" / ")})`
    );
  }

  if (normalizeRpcTools(rawTools).includes("canvas")) {
    throw createRelayError(400, "FORBIDDEN", "The Canvas tool has been removed. Please send without it.");
  }
  const normalizedTools = normalizeRpcTools(rawTools).filter((t) => VALID_CHAT_TOOLS.includes(t));
  const normalizedUploads = normalizeUploadList(rawUploads);
  const validStagedFiles = Array.isArray(rawStagedFiles)
    ? rawStagedFiles.filter((f) => f && Buffer.isBuffer(f.buffer) && f.buffer.length > 0)
    : [];
  const promptText = String(prompt ?? "");
  if (!promptText.trim() && normalizedUploads.length === 0) {
    throw createRelayError(400, "FORBIDDEN", "Please enter a message or attach a streaming upload file");
  }

  const initialCid = normalizeCid(cid);
  const cleanGemId = gemId ? String(gemId).trim() : "";
  const isTemporary = Boolean(temporary) || Boolean(initialCid && runtime?.isTempSession?.(initialCid));
  const hasStagedOnlyUploads = normalizedUploads.some((u) => String(u.uploadPath || "").startsWith("staged://"));
  if (hasStagedOnlyUploads && validStagedFiles.length < normalizedUploads.length) {
    throw createRelayError(400, "UNSUPPORTED_FILE", "The attachment temporary cache has expired. Please add the attachment again before sending.");
  }
  const canUsePageNativeAttach =
    normalizedUploads.length > 0 &&
    validStagedFiles.length === normalizedUploads.length &&
    !tlsOptions &&
    executeRpc === executeStreamGenerateRpc &&
    (runtime?.page ? typeof runtime.page.locator === "function" : typeof runtime?.ensureReady === "function");
  const useRpcUploadPath = normalizedUploads.length > 0 && !canUsePageNativeAttach;

  // The Google-wire RPC path cannot encode tools/temporary: never silently
  // degrade a tool request (or leak a temporary chat into history) there.
  // (The compat wire used with tlsOptions in tests does encode them.)
  if (useRpcUploadPath && !tlsOptions && (normalizedTools.length > 0 || isTemporary)) {
    logMediaToolOutcome("rpc_tool_request_rejected", { tools: normalizedTools, temporary: isTemporary });
    throw createRelayError(
      400,
      "UNSUPPORTED_FILE",
      normalizedTools.length > 0
        ? `The requested tool (${normalizedTools.join(", ")}) cannot be applied to this attachment upload, so the message was not sent as plain chat. Please re-upload the attachment (smaller files attach in-page) and retry.`
        : "Temporary chat cannot be applied to this attachment upload, so the message was not sent. Please re-upload the attachment and retry."
    );
  }

  assertRuntimeAvailable(runtime, {
    cid: initialCid,
    userId,
    requiresPageNavigation: !useRpcUploadPath,
  });

  const requestId = String(rawRequestId || "").trim() || generateRequestId("chat");
  const state = getRuntimeState(runtime);
  const tripletEmitter = createTripletEmitter(emit, { userId, cid: initialCid, requestId });
  const { controller, cleanup: cleanupLink } = createLinkedController(signal);
  const tracker = new TurnDeltaTracker({
    meta: {
      cid: initialCid,
      mode,
      model: String(model || ""),
      thinkingLevel,
      tools: normalizedTools,
      gemId: cleanGemId || null,
      temporary: isTemporary,
    },
  });

  const activeRecord = createActiveStreamRecord({
    requestId,
    userId,
    tripletEmitter,
    controller,
    tracker,
    usesPage: !useRpcUploadPath,
    turnIndex: 0,
  });

  state.activeStreams.set(requestId, activeRecord);
  runtime.registerAbort?.(requestId, controller);

  if (isTemporary && initialCid) {
    runtime.markTempSession?.(initialCid);
  }

  const heartbeat = startSseHeartbeat(emit, {
    intervalMs: heartbeatIntervalMs,
    signal: controller.signal,
  });

  // timeoutMs from the route is a floor for long-running tools (see
  // resolveChatToolTiming); undefined keeps the per-tool defaults.
  const toolTiming = resolveChatToolTiming({ tools: normalizedTools, timeoutMs, model });
  const effectiveTimeoutMs = toolTiming.timeoutMs;
  if (normalizedTools.length > 0) {
    logMediaToolOutcome("tool_request", {
      tools: normalizedTools,
      timeoutMs: effectiveTimeoutMs,
      stallTimeoutMs: toolTiming.stallTimeoutMs,
    });
  }

  let observerHandle = null;
  let wakeup = null;

  try {
    const result = await runInRuntimeQueue(
      runtime,
      async (execRuntime = runtime) => {
        const activeRt = execRuntime || runtime;
        if (controller.signal.aborted) {
          throw createAbortError(controller.signal.reason || "USER_STOP");
        }
        assertRuntimeAvailable(activeRt, {
          cid: initialCid,
          userId,
          requiresPageNavigation: !useRpcUploadPath,
        });
        await activeRt.ensureReady?.();
        if (controller.signal.aborted) {
          throw createAbortError(controller.signal.reason || "USER_STOP");
        }

        // Path A: M01 uploadPath -> M02 zero-buffering incremental executeStreamGenerateRpc
        if (useRpcUploadPath) {
          tripletEmitter.emitEvent("status", {
            stage: "streaming",
            message: "Streaming to Gemini…",
          });

          let wiz = wizTokens && typeof wizTokens === "object" ? wizTokens : null;
          if (!wiz && activeRt.page && !isPageClosed(activeRt.page)) {
            wiz = await activeRt.page
              .evaluate(() => ({
                at: String(window.WIZ_global_data?.SNlM0e || ""),
                bl: String(window.WIZ_global_data?.cfb2h || ""),
                sid: String(window.WIZ_global_data?.FdrFJe || ""),
              }))
              .catch(() => null);
          }
          if (!wiz || !String(wiz.at || "").trim()) {
            throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
          }

          const cookieHeader = (await runtime.getGoogleCookieHeader?.("https://gemini.google.com")) || "";
          const KNOWN_MODE_IDS = {
            auto: "1d44b34bcaa1c04d",
            hydrogen: "56fdd199312815e2",
            neon: "797f3d0293f288ad",
          };
          const normModelKey = String(model || "").trim().toLowerCase();
          const matchedModelEntry = Array.isArray(runtime.lastModels?.models)
            ? runtime.lastModels.models.find(
                (m) => String(m?.id || "").toLowerCase() === normModelKey || String(m?.triggerLabel || "").toLowerCase() === normModelKey
              )
            : null;
          const resolvedModeId = String(matchedModelEntry?.modeId || KNOWN_MODE_IDS[normModelKey] || "").trim();
          const rpcReq = buildStreamGenerateRequest({
            prompt: promptText,
            cid: tripletEmitter.getCid(),
            model: String(model || ""),
            modelHeaderId: resolvedModeId,
            thinkingLevel,
            tools: normalizedTools,
            uploads: normalizedUploads,
            gemId: cleanGemId,
            temporary: isTemporary,
            at: wiz.at,
            bl: wiz.bl,
            sid: wiz.sid,
            wireFormat: tlsOptions ? "compat" : "google",
          });

          const proxyUrl = runtime.getProxyUrl?.() || DEFAULT_LOCAL_PROXY_URL;
          let stopped = false;

          try {
            for await (const frame of executeRpc({
              request: rpcReq,
              proxyUrl,
              cookieHeader,
              signal: controller.signal,
              timeoutMs: effectiveTimeoutMs,
              idleTimeoutMs,
              tlsOptions,
              httpsRequest,
              agent,
              userId: String(userId || ""),
              slotId: runtime.slotId || "",
              runtime,
              signMediaToken,
            })) {
              if (frame?.error) {
                throw createRelayError(
                  frame.error.status || 502,
                  frame.error.code || "PROXY_10808_ERROR",
                  frame.error.message || "The upstream RPC returned an error"
                );
              }
              if (frame?.cid) {
                tripletEmitter.setCid(frame.cid);
              }
              if (frame?.kind === "end") {
                continue;
              }
              const diff = tracker.push(frame);
              if (diff.hasChanges) {
                const events = tracker.toSseEvents(diff, tripletEmitter.getTriplet());
                for (const ev of events) {
                  tripletEmitter.emitEvent(ev.event, ev.data);
                }
              }
              if (controller.signal.aborted) {
                stopped = true;
                break;
              }
            }
          } catch (rpcErr) {
            if (isAbortError(rpcErr) || controller.signal.aborted) {
              stopped = true;
            } else {
              throw rpcErr;
            }
          }

          const resolvedCid = tripletEmitter.getCid();
          if (isTemporary && resolvedCid) {
            runtime.markTempSession?.(resolvedCid);
          } else {
            safeInvalidateConvCache(runtime, resolvedCid, { isTemporary });
          }

          const finalTurn = buildPartialTurnFromTracker(tracker, {
            turnIndex: activeRecord.turnIndex,
            latestTurn: activeRecord.latestTurn,
          });
          const donePayload = activeRecord.emitDoneOnce({ stopped, turn: finalTurn });
          return {
            ok: true,
            cid: resolvedCid,
            requestId,
            stopped,
            turn: donePayload?.turn || finalTurn,
            meta: donePayload?.meta || tracker.getSnapshot().meta,
          };
        }

        // Path B: Page interactive streaming via MutationObserver push bridge + 80ms fallback
        const page = activeRt.page;
        if (!page || isPageClosed(page)) {
          throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
        }

        activeRecord.startedOnPage = true;
        activeRecord.page = page;
        try {
          await navigatePageIfNeeded(page, runtime, {
            cid: initialCid,
            gemId: cleanGemId,
            forceNewChat: !initialCid && !cleanGemId,
            waitSelector: initialCid
              ? "model-response, [data-role='model']"
              : "rich-textarea, [contenteditable='true'], textarea, model-response",
            signal: controller.signal,
          });

          // Ensure Gemini's Angular composer shell (model selector / hydrated input) has mounted before clicking controls
          if (typeof page.waitForSelector === "function" && /gemini\.google\.com/i.test(String(page.url?.() || ""))) {
            await awaitWithAbort(
              page
                .waitForSelector('[data-test-id="bard-mode-menu-button"]', { timeout: 10_000 })
                .catch(() => {}),
              controller.signal
            );
          }

          const requestedModelLower = String(model || "").trim().toLowerCase();
          // Default unspecified turns to 'auto', while honoring explicit
          // user model choices (Hydrogen / Neon).
          const effectivePageModel = !requestedModelLower ? "auto" : model;

          const nativeX11Display = /gemini\.google\.com/i.test(String(page.url?.() || ""))
            ? String(activeRt.nativeX11Display || "").trim()
            : "";

          if (nativeX11Display && typeof page.waitForTimeout === "function") {
            await page.waitForTimeout(1200).catch(() => {});
          }

          const hasImageGenTool = normalizedTools.includes("image_gen");
          const needsComposerDomConfig =
            !nativeX11Display ||
            isTemporary ||
            (Boolean(thinkingLevel) && normalizeThinkingLevel(thinkingLevel) !== "balanced");

          // Always reconcile the composer: in X11 mode tools are enabled and
          // verified with real clicks inside x11SubmitPromptOnPage (after
          // attachments), while DOM config handles mode/temporary/thinking;
          // otherwise DOM config activates + verifies tools and removes
          // stale ones. Skipping this entirely let stale chips hijack plain
          // messages and tool failures degrade silently.
          const configureComposerForSend = () =>
            configurePageComposer(page, {
              cid: initialCid,
              model: effectivePageModel,
              accountTier,
              thinkingLevel: needsComposerDomConfig ? thinkingLevel : "",
              tools: nativeX11Display ? [] : normalizedTools,
              preserveTools: nativeX11Display ? normalizedTools : [],
              reconcileTools: !nativeX11Display,
              temporary: isTemporary,
              imageAspectRatio: nativeX11Display ? "" : imageAspectRatio,
              imageFormat: nativeX11Display ? "" : imageFormat,
              skipModelSwitch: Boolean(nativeX11Display),
            });
          await configureComposerForSend();

          // Live attachment progress: staged files are pushed into the
          // upstream composer now (eager attach is unsafe on the pooled
          // shared slot page — navigation/conversation switches would
          // clobber chips), so report elapsed progress until verified.
          const attachStartedAt = Date.now();
          let attachProgress = null;
          const stopAttachProgress = (reason) => {
            attachProgress?.stop(reason);
            attachProgress = null;
          };
          try {
          if (canUsePageNativeAttach && validStagedFiles.length > 0) {
            attachProgress = startAttachProgress({
              signal: controller.signal,
              emit: (elapsedMs) => {
                const secs = Math.max(0, Math.round(elapsedMs / 1000));
                const label = secs > 0 ? `Sending to Gemini… ${secs}s` : "Sending to Gemini…";
                tripletEmitter.emitEvent("status", {
                  stage: "uploading_attachments",
                  phase: "uploading_attachments",
                  message: label,
                  statusText: label,
                  elapsedMs,
                  files: validStagedFiles.map((f) => String(f.name || "")),
                });
              },
            });
            if (nativeX11Display) {
              const attachRes = await x11AttachFilesOnPage(page, validStagedFiles, {
                display: nativeX11Display,
                withLock: (fn, opts) => activeRt.withX11InputLock(fn, opts),
                signal: controller.signal,
              });
              if (!attachRes?.ok) {
                throw createRelayError(
                  502,
                  "UPSTREAM_BUSY",
                  "Attachment failed · Retry"
                );
              }
            } else {
              await attachFilesOnPage(page, validStagedFiles, controller.signal);
              // Attachment flow shares the "+" menu: re-verify tools are
              // still active before submitting (throws if one was lost).
              if (normalizedTools.length > 0) {
                await configurePageComposer(page, {
                  cid: initialCid,
                  model: effectivePageModel,
              accountTier,
                  thinkingLevel: "",
                  tools: normalizedTools,
                  temporary: false,
                  imageAspectRatio,
                  imageFormat,
                  skipModelSwitch: true,
                });
              }
            }
          }

          // Pre-send re-verification: model/tool reconciliation after
          // attach can drop the attachment chip, and submitting then
          // sends a bare message Gemini cannot read the file from.
          // Confirm chips/names are still in the upstream composer;
          // re-attach once if they vanished, else fail loudly.
          if (canUsePageNativeAttach && validStagedFiles.length > 0) {
            const names = validStagedFiles.map((f) => String(f.name || ""));
            const readState = () =>
              page.evaluate(READ_ATTACHMENT_STATE_FN, names).catch(() => null);
            const present = (st) =>
              Boolean(st) &&
              (Number(st.chipCount) >= validStagedFiles.length ||
                Number(st.nameMatches) >= validStagedFiles.length);
            let st = await readState();
            if (!present(st)) {
              try {
                console.info("[attach] chip_missing_before_send_reattaching", {
                  files: validStagedFiles.length, state: st,
                });
              } catch {}
              if (nativeX11Display) {
                const reRes = await x11AttachFilesOnPage(page, validStagedFiles, {
                  display: nativeX11Display,
                  withLock: (fn, opts) => activeRt.withX11InputLock(fn, opts),
                  signal: controller.signal,
                });
                if (!reRes?.ok) {
                  throw createRelayError(502, "UPSTREAM_BUSY",
                    "Attachment failed · Retry");
                }
              } else {
                await attachFilesOnPage(page, validStagedFiles, controller.signal);
              }
              st = await readState();
              if (!present(st)) {
                throw createRelayError(502, "UPSTREAM_BUSY",
                  "Attachment failed · Retry");
              }
            }
          }

          } catch (attachErr) {
            stopAttachProgress(controller.signal.aborted ? "aborted" : "failed");
            throw attachErr;
          }
          if (attachProgress) {
            stopAttachProgress("ready");
            tripletEmitter.emitEvent("status", {
              stage: "attachments_ready",
              phase: "attachments_ready",
              message: "In Gemini",
              statusText: "In Gemini",
              elapsedMs: Date.now() - attachStartedAt,
            });
            try {
              console.info("[attach] ready_in_gemini", {
                files: validStagedFiles.length,
                elapsedMs: Date.now() - attachStartedAt,
              });
            } catch {}
          }

          // When continuing an existing conversation (initialCid), guarantee existing <model-response> turns
          // have hydrated before measuring beforeModelCount so Turn N+1 never misreads Turn N as the new reply.
          if (initialCid && /gemini\.google\.com/i.test(String(page.url?.() || ""))) {
            await awaitWithAbort(
              page
                .evaluate(async () => {
                  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
                  const deadline = Date.now() + 6000;
                  let lastCount = -1;
                  let stableTicks = 0;
                  while (Date.now() < deadline) {
                    const cnt = document.querySelectorAll("model-response, [data-role='model']").length;
                    if (cnt > 0 && cnt === lastCount) {
                      stableTicks += 1;
                      if (stableTicks >= 3) return cnt;
                    } else {
                      lastCount = cnt;
                      stableTicks = 0;
                    }
                    await wait(80);
                  }
                  return Math.max(0, lastCount);
                })
                .catch(() => 0),
              controller.signal
            );
          }

          const isGeminiPage = /gemini\.google\.com/i.test(String(page.url?.() || ""));
          const isRealGeminiChat = !canUsePageNativeAttach && isGeminiPage;
          // Stall auto-resend only for plain/image chat; resending a
          // video/music/research/canvas generation would duplicate it.
          const maxSubmitAttempts = isRealGeminiChat && toolTiming.allowStallRetry ? 2 : 1;
          let loopRes = null;

          for (let attempt = 1; attempt <= maxSubmitAttempts; attempt += 1) {
            const beforeModelCount = await page
              .evaluate(() => document.querySelectorAll("model-response, [data-role='model']").length)
              .catch(() => 0);

            if (observerHandle) {
              await observerHandle.disconnect?.().catch?.(() => {});
              observerHandle = null;
            }
            wakeup = createWakeupChannel();
            // In native X11 Chrome mode, NEVER call page.exposeFunction (Runtime.addBinding / addScriptToEvaluateOnNewDocument)
            // so Chrome tabs remain 100% free of injected CDP bindings across navigations; use 120ms polling instead.
            observerHandle = nativeX11Display
              ? { hasRealBridge: false, disconnect: async () => {} }
              : await attachPageMutationObserver(page, () => wakeup.trigger());

            tripletEmitter.emitEvent("status", {
              stage: attempt > 1 ? "retrying" : "streaming",
              message:
                attempt > 1 ? "Retrying — the upstream model channel is not responding; resending automatically…" : "Generating reply…",
            });

            const streamStartedAt = Date.now();
            if (nativeX11Display) {
              const x11SubmitArgs = {
                display: nativeX11Display,
                promptText,
                mode: "chat",
                model: effectivePageModel,
              accountTier,
                tools: normalizedTools,
                imageAspectRatio: hasImageGenTool ? imageAspectRatio : "",
                imageFormat: hasImageGenTool ? imageFormat : "",
                withLock: (fn, opts) => activeRt.withX11InputLock(fn, opts),
                signal: controller.signal,
                attachmentCount: validStagedFiles.length,
              };
              try {
                await x11SubmitPromptOnPage(page, x11SubmitArgs);
              } catch (submitErr) {
                if (submitErr?.code !== "TOOL_ACTIVATION_FAILED" || controller.signal.aborted) throw submitErr;
                // X11 could not verify a tool (thrown before typing): fall
                // back once to verified DOM activation, then submit without
                // X11 tool reconciliation. DOM failure throws a clear error.
                logMediaToolOutcome("tool_activation_x11_fallback_dom", {
                  tool: submitErr.toolId || undefined,
                  reason: submitErr.reason || undefined,
                });
                await configurePageComposer(page, {
                  cid: initialCid,
                  model: effectivePageModel,
              accountTier,
                  thinkingLevel: "",
                  tools: normalizedTools,
                  temporary: false,
                  imageAspectRatio,
                  imageFormat,
                  skipModelSwitch: true,
                });
                await x11SubmitPromptOnPage(page, { ...x11SubmitArgs, tools: undefined });
              }
            } else {
              await submitPromptOnPage(page, promptText, {
                attachmentCount: validStagedFiles.length,
              });
            }

            try {
              loopRes = await runPageStreamingLoop({
                runtime: activeRt,
                page,
                tripletEmitter,
                controller,
                tracker,
                activeRecord,
                wakeup,
                pollIntervalMs: nativeX11Display ? Math.min(Number(pollIntervalMs) || 120, 120) : pollIntervalMs,
                timeoutMs: effectiveTimeoutMs,
                // Stall detection also applies with attachments for
                // media/long-running tools (error, never auto-resend).
                stallTimeoutMs:
                  isGeminiPage && (isRealGeminiChat || toolTiming.longRunning || toolTiming.mediaKinds.length > 0)
                    ? toolTiming.stallTimeoutMs
                    : 0,
                expectChange: false,
                stableTicksRequired: 2,
                expectMediaKinds: toolTiming.mediaKinds,
                mediaGraceMs: toolTiming.mediaGraceMs,
                requestedTools: normalizedTools,
                readSnapshot: () =>
                  readModelTurnSnapshotFromPage(page, {
                    targetMode: "latest",
                    beforeModelCount,
                    isTaskMode: false,
                    elapsedMs: Date.now() - streamStartedAt,
                  }),
              });
              break;
            } catch (loopErr) {
              if (loopErr?.code === "UPSTREAM_STREAM_STALL" && !controller.signal.aborted) {
                await clickUpstreamStopButton(page, 1200).catch(() => {});
                if (attempt < maxSubmitAttempts) {
                  // Cleanly reload target page & re-apply exact requested model before auto-retrying
                  const retryUrl = initialCid
                    ? `${resolveAppOrigin(page, activeRt)}/app/${encodeURIComponent(initialCid)}`
                    : `${resolveAppOrigin(page, activeRt)}/app`;
                  await awaitWithAbort(
                    page.goto(retryUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }),
                    controller.signal
                  );
                  if (typeof page.waitForSelector === "function") {
                    await awaitWithAbort(
                      page
                        .waitForSelector(
                          initialCid ? "model-response, [data-role='model']" : '[data-test-id="bard-mode-menu-button"]',
                          { timeout: 10_000 }
                        )
                        .catch(() => {}),
                      controller.signal
                    );
                  }
                  await configureComposerForSend();
                  continue;
                }
                if (toolTiming.longRunning || toolTiming.mediaKinds.length > 0) {
                  logMediaToolOutcome("tool_generation_stall", {
                    tools: normalizedTools,
                    stallTimeoutMs: toolTiming.stallTimeoutMs,
                  });
                  throw createRelayError(
                    504,
                    "UPSTREAM_TIMEOUT",
                    `The requested ${normalizedTools.join(", ")} generation did not start upstream within ${Math.round(toolTiming.stallTimeoutMs / 1000)}s. It was not resent automatically, to avoid a duplicate generation. Please retry.`
                  );
                }
                const modelTag = String(effectivePageModel || model || "current").trim();
                throw createRelayError(
                  504,
                  "UPSTREAM_TIMEOUT",
                  `The Google upstream ${modelTag} model channel (processSession) did not respond twice in a row. Click retry, or switch the proxy exit / use the Auto model.`
                );
              }
              throw loopErr;
            }
          }

          if (normalizedTools.length > 0) {
            const doneMedia = Array.isArray(loopRes.turn?.media) ? loopRes.turn.media : [];
            logMediaToolOutcome("tool_completion", {
              tools: normalizedTools,
              stopped: Boolean(loopRes.stopped),
              mediaCount: doneMedia.length,
              mediaKinds: [...new Set(doneMedia.map((m) => String(m?.kind || "")))],
            });
          }
          const resolvedCid = loopRes.cid || extractCidFromUrl(page.url?.()) || tripletEmitter.getCid();
          if (resolvedCid) tripletEmitter.setCid(resolvedCid);

          if (isTemporary && resolvedCid) {
            runtime.markTempSession?.(resolvedCid);
          } else {
            safeInvalidateConvCache(runtime, resolvedCid, { isTemporary });
          }

          const donePayload = activeRecord.emitDoneOnce({
            stopped: loopRes.stopped,
            turn: loopRes.turn,
            extra: {
              hasComputer: Boolean(loopRes.hasComputer),
            },
          });

          return {
            ok: true,
            cid: resolvedCid,
            requestId,
            stopped: loopRes.stopped,
            hasComputer: Boolean(loopRes.hasComputer),
            turn: donePayload?.turn || loopRes.turn,
            meta: {
              ...(donePayload?.meta || tracker.getSnapshot().meta),
              mutationWakeups: loopRes.mutationWakeups,
              hasMutationBridge: Boolean(observerHandle?.hasRealBridge),
            },
          };
        } finally {
          activeRecord.startedOnPage = false;
        }
      },
      {
        priority: "high",
        signal: controller.signal,
        userId: String(userId || ""),
        cid: initialCid,
        requestId,
        timeoutMs: effectiveTimeoutMs,
        allowExtendedTimeout: effectiveTimeoutMs >= DEFAULT_TASK_TIMEOUT_MS,
        requiresPageNavigation: !useRpcUploadPath,
        onQueuePosition: createQueuePositionHandler(tripletEmitter),
      }
    );

    activeRecord.markSettled(result.turn);
    return result;
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      const resolvedCid = tripletEmitter.getCid();
      if (!isTemporary) {
        safeInvalidateConvCache(runtime, resolvedCid, { isTemporary });
      }
      const partialTurn = buildPartialTurnFromTracker(tracker, {
        turnIndex: activeRecord.turnIndex,
        latestTurn: activeRecord.latestTurn,
      });
      const donePayload = activeRecord.emitDoneOnce({
        stopped: true,
        turn: partialTurn,
      });
      activeRecord.markSettled(donePayload?.turn || partialTurn);
      return {
        ok: true,
        cid: resolvedCid,
        requestId,
        stopped: true,
        turn: donePayload?.turn || partialTurn,
        meta: donePayload?.meta || tracker.getSnapshot().meta,
      };
    }

    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
    });
    activeRecord.markSettled(null);
    throw normalizedErr;
  } finally {
    wakeup?.dispose();
    if (observerHandle) {
      await observerHandle.disconnect().catch(() => {});
    }
    heartbeat.stop();
    cleanupLink();
    state.activeStreams.delete(requestId);
    if (activeRecord.stopRequested || controller.signal.aborted) {
      markStoppedRequestId(state, requestId);
    }
    try {
      runtime.clearAbort?.(requestId);
    } catch {
      // Never mask primary error during abort handle cleanup
    }
  }
}

// ============================================================================
// 2. stopGeneration (Strictly Idempotent Bidirectional Stop)
// ============================================================================

export async function stopGeneration(runtime, { requestId = "", cid = "" } = {}) {
  const state = getRuntimeState(runtime);
  let reqId = String(requestId || "").trim();
  const fallbackCid = normalizeCid(cid);

  // If requestId is missing or stale (e.g. after refresh or clicking stop from another tab), locate active stream by cid!
  if ((!reqId || !state.activeStreams.has(reqId)) && fallbackCid) {
    for (const [activeId, rec] of state.activeStreams.entries()) {
      const recCid = normalizeCid(rec?.getCid?.() || "");
      if (recCid && recCid === fallbackCid) {
        reqId = activeId;
        break;
      }
    }
  }

  if (!reqId) {
    if (fallbackCid) {
      const targetPage = runtime.getPageForCid?.(fallbackCid) || runtime.page;
      await clickUpstreamStopButton(targetPage, 1200, runtime).catch(() => false);
      safeInvalidateConvCache(runtime, fallbackCid);
    }
    return {
      ok: true,
      alreadyStopped: true,
      stopped: true,
      requestId: "",
      cid: fallbackCid,
    };
  }

  // Concurrent duplicate stop call: coalesce onto in-flight stop and report alreadyStopped: true
  if (state.stopInFlight.has(reqId)) {
    const inFlightResult = await state.stopInFlight.get(reqId).catch(() => null);
    return {
      ok: true,
      alreadyStopped: true,
      stopped: true,
      requestId: reqId,
      cid: inFlightResult?.cid || fallbackCid,
    };
  }

  const record = state.activeStreams.get(reqId);
  if (!record) {
    if (state.stoppedRequestIds.has(reqId)) {
      if (fallbackCid) safeInvalidateConvCache(runtime, fallbackCid);
      return {
        ok: true,
        alreadyStopped: true,
        stopped: true,
        requestId: reqId,
        cid: fallbackCid,
      };
    }

    // Check if runtime holds an externally registered abort controller for this requestId
    let externallyAborted = false;
    try {
      externallyAborted = Boolean(runtime.abortRequest?.(reqId));
    } catch {
      externallyAborted = false;
    }

    if (!externallyAborted) {
      if (fallbackCid) {
        const targetPage = runtime.getPageForCid?.(fallbackCid) || runtime.page;
        await clickUpstreamStopButton(targetPage, 1200, runtime).catch(() => false);
        safeInvalidateConvCache(runtime, fallbackCid);
      }
      return {
        ok: true,
        alreadyStopped: true,
        stopped: true,
        requestId: reqId,
        cid: fallbackCid,
      };
    }

    await clickUpstreamStopButton(
      (fallbackCid && runtime.getPageForCid?.(fallbackCid)) || runtime.page,
      1200,
      runtime
    ).catch(() => false);
    if (fallbackCid) safeInvalidateConvCache(runtime, fallbackCid);
    try {
      runtime.clearAbort?.(reqId);
    } catch {}
    markStoppedRequestId(state, reqId);
    return {
      ok: true,
      alreadyStopped: false,
      stopped: true,
      requestId: reqId,
      cid: fallbackCid,
    };
  }

  const stopPromise = (async () => {
    record.stopRequested = true;

    // 1. Abort local AbortController & runtime abort registry (cancels queue or 10808 socket immediately)
    if (!record.controller.signal.aborted) {
      try {
        record.controller.abort("USER_STOP");
      } catch {}
    }
    try {
      runtime.abortRequest?.(reqId);
    } catch {}

    // 2. Click upstream Stop button on page ONLY when this request actually started running on page
    if (record.usesPage && record.startedOnPage) {
      await clickUpstreamStopButton(record.page || runtime.page, 1500, runtime).catch(() => false);
    }

    // 3. Await stream settlement (bounded so stopGeneration never hangs)
    let waitTimer = null;
    try {
      await Promise.race([
        record.settledPromise,
        new Promise((resolve) => {
          waitTimer = setTimeout(resolve, 1500);
          waitTimer.unref?.();
        }),
      ]);
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
    }

    const partialTurn =
      record.finalTurn ||
      buildPartialTurnFromTracker(record.tracker, {
        turnIndex: record.turnIndex,
        latestTurn: record.latestTurn,
      });

    // Ensure done(stopped: true) was emitted exactly once even if still queued when aborted
    record.emitDoneOnce({ stopped: true, turn: partialTurn });

    const resolvedCid = record.getCid() || fallbackCid;
    if (resolvedCid) {
      safeInvalidateConvCache(runtime, resolvedCid);
    }
    markStoppedRequestId(state, reqId);
    try {
      runtime.clearAbort?.(reqId);
    } catch {}

    return {
      ok: true,
      alreadyStopped: false,
      stopped: true,
      requestId: reqId,
      cid: resolvedCid,
      turn: partialTurn,
    };
  })();

  state.stopInFlight.set(reqId, stopPromise);
  try {
    return await stopPromise;
  } finally {
    state.stopInFlight.delete(reqId);
  }
}

// ============================================================================
// 3. editUserTurn (In-place Branch Recalculation — Never Appends Duplicate Turn)
// ============================================================================

export async function editUserTurn(
  runtime,
  {
    userId = "",
    cid = "",
    requestId: rawRequestId = "",
    turnIndex,
    prompt = "",
    signal = null,
    timeoutMs = DEFAULT_CHAT_TIMEOUT_MS,
    pollIntervalMs = MUTATION_FALLBACK_POLL_MS,
    heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
  } = {},
  emit
) {
  const cleanCid = assertNonEmptyCid(cid);
  const targetTurnIndex = assertNonNegativeInteger(turnIndex, "turnIndex");
  const nextPrompt = String(prompt ?? "").trim();
  if (!nextPrompt) {
    throw createRelayError(400, "FORBIDDEN", "The edited prompt must not be empty");
  }
  assertRuntimeAvailable(runtime, { cid: cleanCid, userId, requiresPageNavigation: true });

  const requestId = String(rawRequestId || "").trim() || generateRequestId("edit");
  const state = getRuntimeState(runtime);
  const tripletEmitter = createTripletEmitter(emit, { userId, cid: cleanCid, requestId });
  const { controller, cleanup: cleanupLink } = createLinkedController(signal);
  const tracker = new TurnDeltaTracker({ meta: { cid: cleanCid, action: "edit", editedUserTurnIndex: targetTurnIndex } });
  const targetModelTurnIndex = targetTurnIndex + 1;

  const activeRecord = createActiveStreamRecord({
    requestId,
    userId,
    tripletEmitter,
    controller,
    tracker,
    usesPage: true,
    turnIndex: targetModelTurnIndex,
  });
  state.activeStreams.set(requestId, activeRecord);
  runtime.registerAbort?.(requestId, controller);

  const heartbeat = startSseHeartbeat(emit, {
    intervalMs: heartbeatIntervalMs,
    signal: controller.signal,
  });

  let observerHandle = null;
  let wakeup = null;

  try {
    const result = await runInRuntimeQueue(
      runtime,
      async (execRuntime = runtime) => {
        const activeRt = execRuntime || runtime;
        if (controller.signal.aborted) throw createAbortError("USER_STOP");
        assertRuntimeAvailable(activeRt, { cid: cleanCid, userId, requiresPageNavigation: true });
        await activeRt.ensureReady?.();
        const page = activeRt.page;
        if (!page || isPageClosed(page)) {
          throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
        }

        activeRecord.startedOnPage = true;
        activeRecord.page = page;
        try {
          await navigatePageIfNeeded(page, runtime, {
            cid: cleanCid,
            waitSelector: "user-query, model-response, [data-role='user']",
            signal: controller.signal,
          });

          // Capture paired model turn baseline before triggering in-place edit
          const beforeSnap = await readModelTurnSnapshotFromPage(page, {
            targetMode: "afterUserTurn",
            turnIndex: targetTurnIndex,
          });
          const previousFingerprint = beforeSnap?.found ? fingerprintRawTurn(beforeSnap.rawTurn) : null;

          // Open inline editor on target user-query (strictly in-place, never bottom composer)
          const opened = await page.evaluate((idx) => {
            const allTurns = Array.from(
              document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
            );
            const userEl = allTurns[idx];
            if (!userEl) return { ok: false, code: "NOT_FOUND", message: "Could not find the target prompt turn" };
            const isUser =
              userEl.tagName.toLowerCase() === "user-query" ||
              String(userEl.getAttribute("data-role") || "").toLowerCase() === "user";
            if (!isUser) {
              return { ok: false, code: "NOT_FOUND", message: "The target turn is not a user prompt; in-place editing is not possible" };
            }
            userEl.scrollIntoView?.({ block: "center" });
            const editBtn =
              userEl.querySelector('button[data-test-id="edit-turn"]') ||
              userEl.querySelector('button[data-test-id="edit-query"]') ||
              userEl.querySelector('button[aria-label*="Edit" i]') ||
              userEl.querySelector('button[aria-label*="编辑"]');
            if (!editBtn || editBtn.disabled) {
              return { ok: false, code: "NOT_FOUND", message: "Could not find the upstream in-place edit button" };
            }
            editBtn.click();
            return { ok: true };
          }, targetTurnIndex);

          if (!opened?.ok) {
            throw createRelayError(404, "NOT_FOUND", opened?.message || "Could not find the target prompt turn");
          }

          // Wait briefly for inline input to mount inside the target user turn
          if (typeof page.waitForFunction === "function") {
            await page
              .waitForFunction(
                (idx) => {
                  const allTurns = Array.from(
                    document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
                  );
                  const el = allTurns[idx];
                  return Boolean(el && el.querySelector('textarea, [contenteditable="true"], input[type="text"]'));
                },
                targetTurnIndex,
                { timeout: 3000 }
              )
              .catch(() => {});
          }

          wakeup = createWakeupChannel();
          observerHandle = await attachPageMutationObserver(page, () => wakeup.trigger());

          tripletEmitter.emitEvent("status", {
            stage: "editing",
            message: "Regenerating the branch reply…",
          });

          const submitted = await page.evaluate(
            ({ idx, text }) => {
              const allTurns = Array.from(
                document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
              );
              const userEl = allTurns[idx];
              if (!userEl) return { ok: false, message: "The target prompt turn is no longer valid" };
              const input = userEl.querySelector('textarea, [contenteditable="true"], input[type="text"]');
              if (!input) return { ok: false, message: "Could not find the in-place edit input" };

              input.focus?.();
              if (input.tagName === "TEXTAREA" || input.tagName === "INPUT") {
                input.value = text;
                input.dispatchEvent(new Event("input", { bubbles: true }));
                input.dispatchEvent(new Event("change", { bubbles: true }));
              } else {
                input.textContent = text;
                input.dispatchEvent(new Event("input", { bubbles: true }));
              }

              const saveBtn =
                userEl.querySelector('button[data-test-id="save-edit"]') ||
                userEl.querySelector('button[data-test-id="submit-edit"]') ||
                userEl.querySelector('button[aria-label*="Update" i]') ||
                userEl.querySelector('button[aria-label*="Save" i]') ||
                userEl.querySelector('button[aria-label*="更新"]') ||
                userEl.querySelector('button[aria-label*="保存"]') ||
                userEl.querySelector('button.update-button, button[type="submit"]');
              if (!saveBtn || saveBtn.disabled) {
                return { ok: false, message: "Could not find the in-place edit Save button" };
              }
              saveBtn.click();
              return { ok: true };
            },
            { idx: targetTurnIndex, text: nextPrompt }
          );

          if (!submitted?.ok) {
            throw createRelayError(502, "PROXY_10808_ERROR", submitted?.message || "In-place edit submission failed");
          }

          const loopRes = await runPageStreamingLoop({
            runtime,
            page,
            tripletEmitter,
            controller,
            tracker,
            activeRecord,
            wakeup,
            pollIntervalMs,
            timeoutMs,
            previousFingerprint,
            expectChange: true,
            readSnapshot: () =>
              readModelTurnSnapshotFromPage(page, {
                targetMode: "afterUserTurn",
                turnIndex: targetTurnIndex,
              }),
          });

          safeInvalidateConvCache(runtime, cleanCid);

          const donePayload = activeRecord.emitDoneOnce({
            stopped: loopRes.stopped,
            turn: loopRes.turn,
            extra: {
              branchReplaced: true,
              editedUserTurnIndex: targetTurnIndex,
              turnIndex: loopRes.turnIndex,
            },
          });

          return {
            ok: true,
            cid: cleanCid,
            requestId,
            editedUserTurnIndex: targetTurnIndex,
            turnIndex: loopRes.turnIndex,
            branchReplaced: true,
            stopped: loopRes.stopped,
            turn: donePayload?.turn || loopRes.turn,
          };
        } finally {
          activeRecord.startedOnPage = false;
        }
      },
      {
        signal: controller.signal,
        userId: String(userId || ""),
        cid: cleanCid,
        requestId,
        timeoutMs,
        onQueuePosition: createQueuePositionHandler(tripletEmitter),
      }
    );

    activeRecord.markSettled(result.turn);
    return result;
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      safeInvalidateConvCache(runtime, cleanCid);
      const partialTurn = buildPartialTurnFromTracker(tracker, {
        turnIndex: activeRecord.turnIndex,
        latestTurn: activeRecord.latestTurn,
      });
      const donePayload = activeRecord.emitDoneOnce({
        stopped: true,
        turn: partialTurn,
        extra: { branchReplaced: true, editedUserTurnIndex: targetTurnIndex, turnIndex: activeRecord.turnIndex },
      });
      activeRecord.markSettled(donePayload?.turn || partialTurn);
      return {
        ok: true,
        cid: cleanCid,
        requestId,
        editedUserTurnIndex: targetTurnIndex,
        turnIndex: activeRecord.turnIndex,
        branchReplaced: true,
        stopped: true,
        turn: donePayload?.turn || partialTurn,
      };
    }

    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
    });
    activeRecord.markSettled(null);
    throw normalizedErr;
  } finally {
    wakeup?.dispose();
    if (observerHandle) await observerHandle.disconnect().catch(() => {});
    heartbeat.stop();
    cleanupLink();
    state.activeStreams.delete(requestId);
    if (activeRecord.stopRequested || controller.signal.aborted) {
      markStoppedRequestId(state, requestId);
    }
    try {
      runtime.clearAbort?.(requestId);
    } catch {}
  }
}

// ============================================================================
// 4. regenerateTurn
// ============================================================================

export async function regenerateTurn(
  runtime,
  {
    userId = "",
    cid = "",
    requestId: rawRequestId = "",
    turnIndex,
    signal = null,
    timeoutMs = DEFAULT_CHAT_TIMEOUT_MS,
    pollIntervalMs = MUTATION_FALLBACK_POLL_MS,
    heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
  } = {},
  emit
) {
  const cleanCid = assertNonEmptyCid(cid);
  const targetTurnIndex = assertNonNegativeInteger(turnIndex, "turnIndex");
  assertRuntimeAvailable(runtime, { cid: cleanCid, userId, requiresPageNavigation: true });

  const requestId = String(rawRequestId || "").trim() || generateRequestId("regen");
  const state = getRuntimeState(runtime);
  const tripletEmitter = createTripletEmitter(emit, { userId, cid: cleanCid, requestId });
  const { controller, cleanup: cleanupLink } = createLinkedController(signal);
  const tracker = new TurnDeltaTracker({ meta: { cid: cleanCid, action: "regenerate", turnIndex: targetTurnIndex } });

  const activeRecord = createActiveStreamRecord({
    requestId,
    userId,
    tripletEmitter,
    controller,
    tracker,
    usesPage: true,
    turnIndex: targetTurnIndex,
  });
  state.activeStreams.set(requestId, activeRecord);
  runtime.registerAbort?.(requestId, controller);

  const heartbeat = startSseHeartbeat(emit, {
    intervalMs: heartbeatIntervalMs,
    signal: controller.signal,
  });

  let observerHandle = null;
  let wakeup = null;

  try {
    const result = await runInRuntimeQueue(
      runtime,
      async (execRuntime = runtime) => {
        const activeRt = execRuntime || runtime;
        if (controller.signal.aborted) throw createAbortError("USER_STOP");
        assertRuntimeAvailable(activeRt, { cid: cleanCid, userId, requiresPageNavigation: true });
        await activeRt.ensureReady?.();
        const page = activeRt.page;
        if (!page || isPageClosed(page)) {
          throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
        }

        activeRecord.startedOnPage = true;
        activeRecord.page = page;
        try {
          await navigatePageIfNeeded(page, runtime, {
            cid: cleanCid,
            waitSelector: "model-response, [data-role='model']",
            signal: controller.signal,
          });

          const beforeSnap = await readModelTurnSnapshotFromPage(page, {
            targetMode: "byTurnIndex",
            turnIndex: targetTurnIndex,
          });
          if (!beforeSnap?.found) {
            throw createRelayError(404, "NOT_FOUND", "Could not find the target assistant reply turn");
          }
          const previousFingerprint = fingerprintRawTurn(beforeSnap.rawTurn);

          wakeup = createWakeupChannel();
          observerHandle = await attachPageMutationObserver(page, () => wakeup.trigger());

          tripletEmitter.emitEvent("status", {
            stage: "regenerating",
            message: "Regenerating reply…",
          });

          const triggered = await page.evaluate(async (idx) => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const allTurns = Array.from(
              document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
            );
            const modelTurns = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
            let target = allTurns[idx];
            if (
              !target ||
              (target.tagName.toLowerCase() !== "model-response" &&
                String(target.getAttribute("data-role") || "").toLowerCase() !== "model")
            ) {
              target = modelTurns[idx] || null;
            }
            if (!target) return { ok: false, message: "Could not find the target assistant reply turn" };

            const findRedo = (scope) =>
              scope.querySelector('[data-test-id="regenerate"]') ||
              scope.querySelector('button[aria-label*="Regenerate" i]') ||
              scope.querySelector('button[aria-label*="Redo" i]') ||
              scope.querySelector('button[aria-label*="重新生成"]');

            let btn = findRedo(target);
            if (!btn) {
              const moreBtn = target.querySelector('button[aria-label*="More" i], button[aria-label*="更多"]');
              if (moreBtn) {
                moreBtn.click();
                await wait(120);
                btn = Array.from(document.querySelectorAll('[role="menuitem"], button')).find((el) =>
                  /regenerate|redo|重新生成/i.test(`${el.getAttribute("aria-label") || ""} ${el.textContent || ""}`)
                );
              }
            }
            if (!btn || btn.disabled) {
              return { ok: false, message: "Could not find the upstream regenerate button" };
            }
            btn.click();
            return { ok: true };
          }, targetTurnIndex);

          if (!triggered?.ok) {
            throw createRelayError(404, "NOT_FOUND", triggered?.message || "Could not find the upstream regenerate button");
          }

          const loopRes = await runPageStreamingLoop({
            runtime,
            page,
            tripletEmitter,
            controller,
            tracker,
            activeRecord,
            wakeup,
            pollIntervalMs,
            timeoutMs,
            previousFingerprint,
            expectChange: true,
            readSnapshot: () =>
              readModelTurnSnapshotFromPage(page, {
                targetMode: "byTurnIndex",
                turnIndex: targetTurnIndex,
              }),
          });

          safeInvalidateConvCache(runtime, cleanCid);

          const donePayload = activeRecord.emitDoneOnce({
            stopped: loopRes.stopped,
            turn: loopRes.turn,
            extra: {
              turnIndex: loopRes.turnIndex,
              activeIndex: loopRes.turn.drafts.activeIndex,
              totalCount: loopRes.turn.drafts.totalCount,
            },
          });

          const finalTurn = donePayload?.turn || loopRes.turn;
          return {
            ok: true,
            cid: cleanCid,
            requestId,
            turnIndex: loopRes.turnIndex,
            activeIndex: finalTurn.drafts.activeIndex,
            totalCount: finalTurn.drafts.totalCount,
            stopped: loopRes.stopped,
            turn: finalTurn,
          };
        } finally {
          activeRecord.startedOnPage = false;
        }
      },
      {
        signal: controller.signal,
        userId: String(userId || ""),
        cid: cleanCid,
        requestId,
        timeoutMs,
        onQueuePosition: createQueuePositionHandler(tripletEmitter),
      }
    );

    activeRecord.markSettled(result.turn);
    return result;
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      safeInvalidateConvCache(runtime, cleanCid);
      const partialTurn = buildPartialTurnFromTracker(tracker, {
        turnIndex: activeRecord.turnIndex,
        latestTurn: activeRecord.latestTurn,
      });
      const donePayload = activeRecord.emitDoneOnce({ stopped: true, turn: partialTurn });
      activeRecord.markSettled(donePayload?.turn || partialTurn);
      return {
        ok: true,
        cid: cleanCid,
        requestId,
        turnIndex: activeRecord.turnIndex,
        activeIndex: partialTurn.drafts.activeIndex,
        totalCount: partialTurn.drafts.totalCount,
        stopped: true,
        turn: donePayload?.turn || partialTurn,
      };
    }

    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
    });
    activeRecord.markSettled(null);
    throw normalizedErr;
  } finally {
    wakeup?.dispose();
    if (observerHandle) await observerHandle.disconnect().catch(() => {});
    heartbeat.stop();
    cleanupLink();
    state.activeStreams.delete(requestId);
    if (activeRecord.stopRequested || controller.signal.aborted) {
      markStoppedRequestId(state, requestId);
    }
    try {
      runtime.clearAbort?.(requestId);
    } catch {}
  }
}

// ============================================================================
// 5. switchDraft
// ============================================================================

export async function switchDraft(runtime, { userId = "", cid = "", turnIndex, draftIndex, signal = null } = {}) {
  const cleanCid = assertNonEmptyCid(cid);
  const targetTurnIndex = assertNonNegativeInteger(turnIndex, "turnIndex");
  const targetDraftIndex = assertNonNegativeInteger(draftIndex, "draftIndex");
  assertRuntimeAvailable(runtime, { cid: cleanCid, userId, requiresPageNavigation: true });

  return runInRuntimeQueue(
    runtime,
    async (execRuntime = runtime) => {
      const activeRt = execRuntime || runtime;
      if (signal?.aborted) throw createAbortError(signal.reason);
      assertRuntimeAvailable(activeRt, { cid: cleanCid, userId, requiresPageNavigation: true });
      await activeRt.ensureReady?.();
      const page = activeRt.page;
      if (!page || isPageClosed(page)) {
        throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
      }

      await navigatePageIfNeeded(page, runtime, {
        cid: cleanCid,
        waitSelector: "model-response, [data-role='model']",
        signal,
      });

      const switched = await page.evaluate(
        async ({ idx, wantedDraft }) => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const allTurns = Array.from(
            document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
          );
          const modelTurns = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
          let target = allTurns[idx];
          if (
            !target ||
            (target.tagName.toLowerCase() !== "model-response" &&
              String(target.getAttribute("data-role") || "").toLowerCase() !== "model")
          ) {
            target = modelTurns[idx] || null;
          }
          if (!target) return { ok: false, code: "NOT_FOUND", message: "Could not find the target assistant reply turn" };

          const scope = target.querySelector(
            ".draft-switcher, [data-test-id*='draft'], draft-picker, [data-draft-count], .drafts-container"
          );
          if (!scope) {
            return { ok: false, code: "NOT_FOUND", message: "This reply does not provide a multi-draft switcher" };
          }

          // Expand collapsed drafts drawer if a toggle button exists
          const toggleBtn = scope.querySelector(
            'button[data-test-id="show-drafts"], button[aria-label*="View other drafts" i], button[aria-label*="Show drafts" i], button[aria-label*="查看其他草稿"]'
          );
          let tabs = Array.from(scope.querySelectorAll('[role="tab"], .draft-item, button[data-draft-index]'));
          if (tabs.length === 0 && toggleBtn) {
            toggleBtn.click();
            await wait(120);
            tabs = Array.from(scope.querySelectorAll('[role="tab"], .draft-item, button[data-draft-index]'));
          }

          if (tabs.length > 0) {
            if (wantedDraft >= tabs.length) {
              return { ok: false, code: "NOT_FOUND", message: `Draft index ${wantedDraft} is out of range (${tabs.length} available)` };
            }
            const exact =
              tabs.find((t) => Number.parseInt(t.getAttribute("data-draft-index") || "", 10) === wantedDraft) ||
              tabs[wantedDraft];
            if (!exact) {
              return { ok: false, code: "NOT_FOUND", message: "The target draft item does not exist" };
            }
            exact.click();
            await wait(80);
            return { ok: true, totalCount: tabs.length };
          }

          // Fallback: prev/next stepper buttons with counter
          const readCounter = () => {
            const attrTotal = Number.parseInt(
              scope.getAttribute("data-draft-count") || scope.getAttribute("data-total-drafts") || "",
              10
            );
            const attrActive = Number.parseInt(scope.getAttribute("data-active-draft") || "", 10);
            if (Number.isInteger(attrTotal) && attrTotal >= 1) {
              return {
                active: Number.isInteger(attrActive) && attrActive >= 0 ? attrActive : 0,
                total: attrTotal,
              };
            }
            const m = String(scope.textContent || "").match(/(\d+)\s*(?:\/|of|／)\s*(\d+)/i);
            if (m) {
              return { active: Math.max(0, Number.parseInt(m[1], 10) - 1), total: Number.parseInt(m[2], 10) };
            }
            return { active: 0, total: 1 };
          };

          const initial = readCounter();
          if (wantedDraft >= initial.total) {
            return { ok: false, code: "NOT_FOUND", message: `Draft index ${wantedDraft} is out of range (${initial.total} available)` };
          }
          const prevBtn = scope.querySelector('button[data-draft-nav="prev"], button[aria-label*="Previous" i], button[aria-label*="上一个"]');
          const nextBtn = scope.querySelector('button[data-draft-nav="next"], button[aria-label*="Next" i], button[aria-label*="下一个"]');
          let guard = 0;
          while (guard < initial.total + 2) {
            const cur = readCounter();
            if (cur.active === wantedDraft) break;
            const btn = wantedDraft > cur.active ? nextBtn : prevBtn;
            if (!btn || btn.disabled) break;
            btn.click();
            await wait(60);
            guard += 1;
          }
          return { ok: true, totalCount: initial.total };
        },
        { idx: targetTurnIndex, wantedDraft: targetDraftIndex }
      );

      if (!switched?.ok) {
        throw createRelayError(404, "NOT_FOUND", switched?.message || "Failed to switch drafts");
      }

      const snap = await readModelTurnSnapshotFromPage(page, {
        targetMode: "byTurnIndex",
        turnIndex: targetTurnIndex,
      });
      if (!snap?.found || !snap?.rawTurn) {
        throw createRelayError(404, "NOT_FOUND", "Could not read the target turn after switching drafts");
      }

      const turn = await normalizeTurnWithGenUi(page, snap.rawTurn, {
        runtime,
        userId,
        cid: cleanCid,
        turnIndex: snap.turnIndex,
        resolveFrames: true,
      });

      safeInvalidateConvCache(runtime, cleanCid);

      return {
        ok: true,
        cid: cleanCid,
        turnIndex: snap.turnIndex,
        activeIndex: turn.drafts.activeIndex,
        totalCount: turn.drafts.totalCount,
        turn,
      };
    },
    { signal, userId: String(userId || ""), cid: cleanCid }
  );
}

// ============================================================================
// 6. modifyResponse (5-tier Enum Strict Validation + Streaming Rewrite)
// ============================================================================

export async function modifyResponse(
  runtime,
  {
    userId = "",
    cid = "",
    requestId: rawRequestId = "",
    turnIndex,
    style = "",
    signal = null,
    timeoutMs = DEFAULT_CHAT_TIMEOUT_MS,
    pollIntervalMs = MUTATION_FALLBACK_POLL_MS,
    heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
  } = {},
  emit
) {
  // Strict validation BEFORE touching queue or upstream page
  const validStyle = validateModifyStyle(style);
  const cleanCid = assertNonEmptyCid(cid);
  const targetTurnIndex = assertNonNegativeInteger(turnIndex, "turnIndex");
  assertRuntimeAvailable(runtime, { cid: cleanCid, userId, requiresPageNavigation: true });

  const requestId = String(rawRequestId || "").trim() || generateRequestId("modify");
  const state = getRuntimeState(runtime);
  const tripletEmitter = createTripletEmitter(emit, { userId, cid: cleanCid, requestId });
  const { controller, cleanup: cleanupLink } = createLinkedController(signal);
  const tracker = new TurnDeltaTracker({
    meta: { cid: cleanCid, action: "modify", turnIndex: targetTurnIndex, style: validStyle },
  });

  const activeRecord = createActiveStreamRecord({
    requestId,
    userId,
    tripletEmitter,
    controller,
    tracker,
    usesPage: true,
    turnIndex: targetTurnIndex,
  });
  state.activeStreams.set(requestId, activeRecord);
  runtime.registerAbort?.(requestId, controller);

  const heartbeat = startSseHeartbeat(emit, {
    intervalMs: heartbeatIntervalMs,
    signal: controller.signal,
  });

  let observerHandle = null;
  let wakeup = null;

  try {
    const result = await runInRuntimeQueue(
      runtime,
      async (execRuntime = runtime) => {
        const activeRt = execRuntime || runtime;
        if (controller.signal.aborted) throw createAbortError("USER_STOP");
        assertRuntimeAvailable(activeRt, { cid: cleanCid, userId, requiresPageNavigation: true });
        await activeRt.ensureReady?.();
        const page = activeRt.page;
        if (!page || isPageClosed(page)) {
          throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
        }

        activeRecord.startedOnPage = true;
        activeRecord.page = page;
        try {
          await navigatePageIfNeeded(page, runtime, {
            cid: cleanCid,
            waitSelector: "model-response, [data-role='model']",
            signal: controller.signal,
          });

          const beforeSnap = await readModelTurnSnapshotFromPage(page, {
            targetMode: "byTurnIndex",
            turnIndex: targetTurnIndex,
          });
          if (!beforeSnap?.found) {
            throw createRelayError(404, "NOT_FOUND", "Could not find the target assistant reply turn");
          }
          const previousFingerprint = fingerprintRawTurn(beforeSnap.rawTurn);

          wakeup = createWakeupChannel();
          observerHandle = await attachPageMutationObserver(page, () => wakeup.trigger());

          tripletEmitter.emitEvent("status", {
            stage: "modifying",
            style: validStyle,
            message: "Adjusting reply style…",
          });

          const styleWords = MODIFY_STYLE_MATCHERS[validStyle] || [validStyle];
          const triggered = await page.evaluate(
            async ({ idx, wantedStyle, words }) => {
              const wait = (ms) => new Promise((r) => setTimeout(r, ms));
              const allTurns = Array.from(
                document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
              );
              const modelTurns = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
              let target = allTurns[idx];
              if (
                !target ||
                (target.tagName.toLowerCase() !== "model-response" &&
                  String(target.getAttribute("data-role") || "").toLowerCase() !== "model")
              ) {
                target = modelTurns[idx] || null;
              }
              if (!target) return { ok: false, message: "Could not find the target assistant reply turn" };

              const modifyBtn =
                target.querySelector('[data-test-id="modify"]') ||
                target.querySelector('[data-test-id="modify-response"]') ||
                target.querySelector('button[aria-label*="Modify" i]') ||
                target.querySelector('button[aria-label*="调整回复"]');
              if (modifyBtn && !modifyBtn.disabled) {
                modifyBtn.click();
                await wait(100);
              }

              const findOption = () => {
                const direct = document.querySelector(
                  `[data-modify-style="${wantedStyle}"], [data-style="${wantedStyle}"], [data-test-id="modify-${wantedStyle}"]`
                );
                if (direct) return direct;
                const candidates = Array.from(
                  document.querySelectorAll('[role="menuitem"], [role="option"], .modify-option, button[data-style]')
                );
                return candidates.find((el) => {
                  const txt = `${el.getAttribute("aria-label") || ""} ${el.textContent || ""}`.toLowerCase();
                  return words.some((w) => txt.includes(w));
                });
              };

              const opt = findOption();
              if (!opt || opt.disabled) {
                return { ok: false, message: `Could not find the upstream "${wantedStyle}" reply style option` };
              }
              opt.click();
              return { ok: true };
            },
            { idx: targetTurnIndex, wantedStyle: validStyle, words: styleWords }
          );

          if (!triggered?.ok) {
            throw createRelayError(404, "NOT_FOUND", triggered?.message || "Could not find the upstream adjust-reply option");
          }

          const loopRes = await runPageStreamingLoop({
            runtime,
            page,
            tripletEmitter,
            controller,
            tracker,
            activeRecord,
            wakeup,
            pollIntervalMs,
            timeoutMs,
            previousFingerprint,
            expectChange: true,
            readSnapshot: () =>
              readModelTurnSnapshotFromPage(page, {
                targetMode: "byTurnIndex",
                turnIndex: targetTurnIndex,
              }),
          });

          safeInvalidateConvCache(runtime, cleanCid);

          const donePayload = activeRecord.emitDoneOnce({
            stopped: loopRes.stopped,
            turn: loopRes.turn,
            extra: {
              turnIndex: loopRes.turnIndex,
              style: validStyle,
            },
          });

          return {
            ok: true,
            cid: cleanCid,
            requestId,
            turnIndex: loopRes.turnIndex,
            style: validStyle,
            stopped: loopRes.stopped,
            turn: donePayload?.turn || loopRes.turn,
          };
        } finally {
          activeRecord.startedOnPage = false;
        }
      },
      {
        signal: controller.signal,
        userId: String(userId || ""),
        cid: cleanCid,
        requestId,
        timeoutMs,
        onQueuePosition: createQueuePositionHandler(tripletEmitter),
      }
    );

    activeRecord.markSettled(result.turn);
    return result;
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      safeInvalidateConvCache(runtime, cleanCid);
      const partialTurn = buildPartialTurnFromTracker(tracker, {
        turnIndex: activeRecord.turnIndex,
        latestTurn: activeRecord.latestTurn,
      });
      const donePayload = activeRecord.emitDoneOnce({
        stopped: true,
        turn: partialTurn,
        extra: { turnIndex: activeRecord.turnIndex, style: validStyle },
      });
      activeRecord.markSettled(donePayload?.turn || partialTurn);
      return {
        ok: true,
        cid: cleanCid,
        requestId,
        turnIndex: activeRecord.turnIndex,
        style: validStyle,
        stopped: true,
        turn: donePayload?.turn || partialTurn,
      };
    }

    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
    });
    activeRecord.markSettled(null);
    throw normalizedErr;
  } finally {
    wakeup?.dispose();
    if (observerHandle) await observerHandle.disconnect().catch(() => {});
    heartbeat.stop();
    cleanupLink();
    state.activeStreams.delete(requestId);
    if (activeRecord.stopRequested || controller.signal.aborted) {
      markStoppedRequestId(state, requestId);
    }
    try {
      runtime.clearAbort?.(requestId);
    } catch {}
  }
}

// ============================================================================
// 7. submitFeedback (Strict Enum + Idempotent Undo to "none" + Propagate Write Failures)
// ============================================================================

export async function submitFeedback(runtime, { userId = "", cid = "", turnIndex, rating = "", signal = null } = {}) {
  const validRating = validateFeedbackRating(rating);
  const cleanCid = assertNonEmptyCid(cid);
  const targetTurnIndex = assertNonNegativeInteger(turnIndex, "turnIndex");
  assertRuntimeAvailable(runtime, { cid: cleanCid, userId, requiresPageNavigation: true });

  return runInRuntimeQueue(
    runtime,
    async (execRuntime = runtime) => {
      const activeRt = execRuntime || runtime;
      if (signal?.aborted) throw createAbortError(signal.reason);
      assertRuntimeAvailable(activeRt, { cid: cleanCid, userId, requiresPageNavigation: true });
      await activeRt.ensureReady?.();
      const page = activeRt.page;
      if (!page || isPageClosed(page)) {
        throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
      }

      await navigatePageIfNeeded(page, runtime, {
        cid: cleanCid,
        waitSelector: "model-response, [data-role='model']",
        signal,
      });

      let networkWriteError = null;
      const onResponse = (resp) => {
        try {
          const url = String(resp.url?.() || "");
          const status = Number(resp.status?.() || 0);
          if (status >= 400 && /feedback|batchexecute|rating/i.test(url)) {
            networkWriteError = status;
          }
        } catch {}
      };
      if (typeof page.on === "function") {
        page.on("response", onResponse);
      }

      try {
        const res = await page.evaluate(
          async ({ idx, wanted }) => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const allTurns = Array.from(
              document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
            );
            const modelTurns = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
            let target = allTurns[idx];
            if (
              !target ||
              (target.tagName.toLowerCase() !== "model-response" &&
                String(target.getAttribute("data-role") || "").toLowerCase() !== "model")
            ) {
              target = modelTurns[idx] || null;
            }
            if (!target) {
              return { ok: false, status: 404, code: "NOT_FOUND", message: "Could not find the target assistant reply turn" };
            }

            const upBtn = target.querySelector(
              '[data-test-id="thumb-up"], button[aria-label*="Good response" i], button[aria-label*="Thumb up" i], button[aria-label*="有帮助"], button[data-feedback="up"]'
            );
            const downBtn = target.querySelector(
              '[data-test-id="thumb-down"], button[aria-label*="Bad response" i], button[aria-label*="Thumb down" i], button[aria-label*="没帮助"], button[data-feedback="down"]'
            );

            const isBtnActive = (btn) => {
              if (!btn) return false;
              const cls = String(btn.className || "").toLowerCase();
              return (
                btn.getAttribute("aria-pressed") === "true" ||
                btn.getAttribute("aria-checked") === "true" ||
                btn.getAttribute("data-selected") === "true" ||
                btn.getAttribute("data-active") === "true" ||
                cls.includes("selected") ||
                cls.includes("active") ||
                cls.includes("filled")
              );
            };

            const readState = () => {
              if (isBtnActive(upBtn)) return "up";
              if (isBtnActive(downBtn)) return "down";
              return "none";
            };

            const current = readState();
            if (current === wanted) {
              return { ok: true, state: current, unchanged: true };
            }

            let btnToClick = null;
            if (wanted === "up") btnToClick = upBtn;
            else if (wanted === "down") btnToClick = downBtn;
            else btnToClick = current === "up" ? upBtn : downBtn;

            if (!btnToClick || btnToClick.disabled) {
              return { ok: false, status: 404, code: "NOT_FOUND", message: "Could not find the upstream feedback button" };
            }

            target.removeAttribute("data-feedback-error");
            btnToClick.click();

            // Wait up to 1200ms for upstream write state transition or error flag
            const deadline = Date.now() + 1200;
            while (Date.now() < deadline) {
              const errMsg =
                target.getAttribute("data-feedback-error") ||
                target.querySelector('[data-test-id="feedback-error"]')?.textContent?.trim() ||
                "";
              if (errMsg) {
                return { ok: false, status: 502, code: "PROXY_10808_ERROR", message: errMsg };
              }
              if (readState() === wanted) {
                return { ok: true, state: wanted, unchanged: false };
              }
              await wait(40);
            }

            const finalState = readState();
            if (finalState !== wanted) {
              return {
                ok: false,
                status: 502,
                code: "PROXY_10808_ERROR",
                message: "The upstream feedback state did not take effect. Please try again.",
              };
            }
            return { ok: true, state: finalState, unchanged: false };
          },
          { idx: targetTurnIndex, wanted: validRating }
        );

        if (networkWriteError) {
          throw createRelayError(
            networkWriteError === 401 || networkWriteError === 403 ? 401 : 502,
            networkWriteError === 401 || networkWriteError === 403 ? "SLOT_AUTH_EXPIRED" : "PROXY_10808_ERROR",
            `Upstream feedback write-back failed (HTTP ${networkWriteError})`
          );
        }

        if (!res?.ok) {
          throw createRelayError(
            res?.status || 502,
            res?.code || "PROXY_10808_ERROR",
            res?.message || "Failed to submit feedback. Please try again."
          );
        }

        safeInvalidateConvCache(runtime, cleanCid);

        return {
          ok: true,
          cid: cleanCid,
          turnIndex: targetTurnIndex,
          rating: res.state,
          feedbackState: res.state,
          unchanged: Boolean(res.unchanged),
        };
      } finally {
        if (typeof page.off === "function") {
          page.off("response", onResponse);
        } else if (typeof page.removeListener === "function") {
          page.removeListener("response", onResponse);
        }
      }
    },
    { signal, userId: String(userId || ""), cid: cleanCid }
  );
}

// ============================================================================
// 8. createShareLink (Explicit Visibility Boundary: internal_link vs upstream_public)
// ============================================================================

function isTrustedPublicShareUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /[\r\n\t\x00-\x1f\x7f]/.test(trimmed)) return false;
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  if (u.hostname.toLowerCase() === "g.co" && u.pathname.startsWith("/gemini/share/")) {
    return true;
  }
  return isAllowedGoogleUrl(trimmed);
}

export async function createShareLink(runtime, { userId = "", cid = "", mode = "", baseUrl = "", signal = null } = {}) {
  const validMode = validateShareMode(mode);
  const cleanCid = assertNonEmptyCid(cid);

  if (validMode === "internal_link") {
    const cleanBase = String(baseUrl || "").trim().replace(/\/+$/, "");
    const safeOrigin = /^https?:\/\/[^\s/]+$/i.test(cleanBase) ? cleanBase : "";
    const url = `${safeOrigin}/#chat/${encodeURIComponent(cleanCid)}`;
    return {
      ok: true,
      cid: cleanCid,
      mode: "internal_link",
      url,
      shareUrl: url,
      visibility: "internal",
      visibilityLabel: SHARE_VISIBILITY_LABELS.internal_link,
      isPublic: false,
    };
  }

  // upstream_public mode: strictly forbid temporary sessions and verify real upstream link
  if (typeof runtime?.isTempSession === "function" && runtime.isTempSession(cleanCid)) {
    throw createRelayError(400, "FORBIDDEN", "Temporary chats do not support public share links");
  }
  assertRuntimeAvailable(runtime, { cid: cleanCid, userId, requiresPageNavigation: true });

  return runInRuntimeQueue(
    runtime,
    async (execRuntime = runtime) => {
      const activeRt = execRuntime || runtime;
      if (signal?.aborted) throw createAbortError(signal.reason);
      assertRuntimeAvailable(activeRt, { cid: cleanCid, userId, requiresPageNavigation: true });
      await activeRt.ensureReady?.();
      const page = activeRt.page;
      if (!page || isPageClosed(page)) {
        throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
      }

      await navigatePageIfNeeded(page, runtime, {
        cid: cleanCid,
        waitSelector: "model-response, [data-test-id='share'], button[aria-label*='Share' i], button[aria-label*='分享']",
        signal,
      });

      try {
        const extracted = await page.evaluate(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const shareTrigger =
            document.querySelector('[data-test-id="share-conversation"]') ||
            document.querySelector('[data-test-id="share"]') ||
            document.querySelector('button[aria-label*="Share" i]') ||
            document.querySelector('button[aria-label*="分享"]');
          if (!shareTrigger || shareTrigger.disabled) {
            return { ok: false, status: 404, code: "NOT_FOUND", message: "Could not find the upstream share entry" };
          }
          shareTrigger.click();
          await wait(150);

          const findDialog = () =>
            document.querySelector('[role="dialog"], mat-dialog-container, share-dialog, .share-dialog') || document;

          const dialog = findDialog();
          const createBtn =
            dialog.querySelector('button[data-test-id="create-public-link"]') ||
            dialog.querySelector('button[data-action="create-public-link"]') ||
            Array.from(dialog.querySelectorAll("button")).find((b) =>
              /create public link|create link|创建公开链接|生成公开链接/i.test(
                `${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`
              )
            );
          if (createBtn && !createBtn.disabled) {
            createBtn.click();
          }

          const readUrlFromDialog = () => {
            const dlg = findDialog();
            const errNode = dlg.querySelector('[data-test-id="share-error"], [data-share-error]');
            if (errNode) {
              return { error: String(errNode.textContent || errNode.getAttribute("data-share-error") || "Sharing failed").trim() };
            }
            const input =
              dlg.querySelector('input[data-test-id="share-url"]') ||
              dlg.querySelector('input[readonly][value^="https://"]') ||
              dlg.querySelector('input[type="url"], input[type="text"]');
            if (input && typeof input.value === "string" && input.value.trim().startsWith("https://")) {
              return { url: input.value.trim() };
            }
            const link = dlg.querySelector(
              'a[href^="https://g.co/gemini/share/"], a[href^="https://gemini.google.com/share/"], [data-share-url]'
            );
            if (link) {
              const u = String(link.getAttribute("href") || link.getAttribute("data-share-url") || "").trim();
              if (u.startsWith("https://")) return { url: u };
            }
            return null;
          };

          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const hit = readUrlFromDialog();
            if (hit?.error) {
              return { ok: false, status: 502, code: "PROXY_10808_ERROR", message: hit.error };
            }
            if (hit?.url) {
              return { ok: true, url: hit.url };
            }
            await wait(60);
          }

          return { ok: false, status: 502, code: "PROXY_10808_ERROR", message: "Timed out waiting for the upstream to generate a public share link" };
        });

        if (!extracted?.ok) {
          throw createRelayError(
            extracted?.status || 502,
            extracted?.code || "PROXY_10808_ERROR",
            extracted?.message || "Could not obtain the upstream public share link"
          );
        }

        const shareUrl = String(extracted.url || "").trim();
        if (!isTrustedPublicShareUrl(shareUrl)) {
          throw createRelayError(403, "FORBIDDEN", "The public share link returned by the upstream failed the safe-domain check");
        }

        return {
          ok: true,
          cid: cleanCid,
          mode: "upstream_public",
          url: shareUrl,
          shareUrl,
          visibility: "public",
          visibilityLabel: SHARE_VISIBILITY_LABELS.upstream_public,
          isPublic: true,
        };
      } finally {
        if (!isPageClosed(page)) {
          await page
            .evaluate(() => {
              const closeBtn = document.querySelector(
                '[role="dialog"] button[aria-label*="Close" i], [role="dialog"] button[aria-label*="关闭"], .share-dialog button.close'
              );
              if (closeBtn) closeBtn.click();
            })
            .catch(() => {});
          await page.keyboard?.press?.("Escape").catch(() => {});
        }
      }
    },
    { signal, userId: String(userId || ""), cid: cleanCid }
  );
}

// ============================================================================
// 12. approveDeepResearch (start / edit / cancel State Transitions)
// ============================================================================

function normalizeEditedResearchPlan(editedPlan) {
  if (typeof editedPlan === "string") {
    return editedPlan.trim();
  }
  if (Array.isArray(editedPlan)) {
    return editedPlan
      .map((item) => String(item ?? "").trim())
      .filter(Boolean)
      .join("\n");
  }
  if (editedPlan && typeof editedPlan === "object") {
    if (typeof editedPlan.text === "string" && editedPlan.text.trim()) {
      return editedPlan.text.trim();
    }
    if (Array.isArray(editedPlan.steps)) {
      const stepsText = editedPlan.steps
        .map((s) => String(s ?? "").trim())
        .filter(Boolean)
        .join("\n");
      if (stepsText) {
        return editedPlan.title ? `${String(editedPlan.title).trim()}\n${stepsText}` : stepsText;
      }
    }
  }
  return "";
}

export async function approveDeepResearch(
  runtime,
  {
    userId = "",
    cid = "",
    requestId: rawRequestId = "",
    action = "",
    editedPlan = undefined,
    signal = null,
    timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
    pollIntervalMs = MUTATION_FALLBACK_POLL_MS,
    heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
  } = {},
  emit
) {
  const validAction = validateResearchAction(action);
  const cleanCid = assertNonEmptyCid(cid);
  const formattedEditedPlan = validAction === "edit" ? normalizeEditedResearchPlan(editedPlan) : "";
  if (validAction === "edit" && !formattedEditedPlan) {
    throw createRelayError(400, "FORBIDDEN", "Adjusting the research plan requires non-empty editedPlan content");
  }
  assertRuntimeAvailable(runtime, { cid: cleanCid, userId, requiresPageNavigation: true });

  const requestId = String(rawRequestId || "").trim() || generateRequestId("research");
  const state = getRuntimeState(runtime);
  const tripletEmitter = createTripletEmitter(emit, { userId, cid: cleanCid, requestId });
  const { controller, cleanup: cleanupLink } = createLinkedController(signal);
  const tracker = new TurnDeltaTracker({
    meta: { cid: cleanCid, action: `research_${validAction}` },
  });

  const activeRecord = createActiveStreamRecord({
    requestId,
    userId,
    tripletEmitter,
    controller,
    tracker,
    usesPage: true,
    turnIndex: 0,
  });
  state.activeStreams.set(requestId, activeRecord);
  runtime.registerAbort?.(requestId, controller);

  const heartbeat = startSseHeartbeat(emit, {
    intervalMs: heartbeatIntervalMs,
    signal: controller.signal,
  });

  let observerHandle = null;
  let wakeup = null;

  try {
    const result = await runInRuntimeQueue(
      runtime,
      async (execRuntime = runtime) => {
        const activeRt = execRuntime || runtime;
        if (controller.signal.aborted) throw createAbortError("USER_STOP");
        assertRuntimeAvailable(activeRt, { cid: cleanCid, userId, requiresPageNavigation: true });
        await activeRt.ensureReady?.();
        const page = activeRt.page;
        if (!page || isPageClosed(page)) {
          throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
        }

        activeRecord.startedOnPage = true;
        activeRecord.page = page;
        try {
          await navigatePageIfNeeded(page, runtime, {
            cid: cleanCid,
            waitSelector: "deep-research-plan, research-plan-card, [data-test-id*='research-plan'], model-response",
            signal: controller.signal,
          });

          // Locate the model turn carrying the Deep Research plan card
          const locateRes = await evaluateWithExtractor(page, (extractor) => {
            const allTurns = Array.from(
              document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
            );
            const planSelector =
              "deep-research-plan, research-plan-card, [data-test-id*='research-plan'], .research-plan-card, .deep-research-plan";
            let planEl = null;
            let turnEl = null;
            let turnIdx = -1;

            for (let i = allTurns.length - 1; i >= 0; i -= 1) {
              const p = allTurns[i].querySelector(planSelector);
              if (p) {
                planEl = p;
                turnEl = allTurns[i];
                turnIdx = i;
                break;
              }
            }
            if (!planEl) {
              planEl = document.querySelector(planSelector);
            }
            if (!planEl) {
              return { found: false };
            }
            const rawTurn = turnEl ? extractor.extractModelTurnElement(turnEl) : null;
            return {
              found: true,
              turnIndex: turnIdx >= 0 ? turnIdx : Math.max(0, allTurns.length - 1),
              rawTurn,
            };
          });

          if (!locateRes?.found) {
            throw createRelayError(404, "NOT_FOUND", "No deep research plan awaiting approval was found in this chat");
          }

          const targetTurnIndex = locateRes.turnIndex;
          activeRecord.turnIndex = targetTurnIndex;
          const previousPlan = locateRes.rawTurn?.deepResearchPlan || {
            status: "pending_approval",
            title: "Deep research plan",
            steps: [],
            sourcesCount: 0,
          };
          const previousFingerprint = fingerprintRawTurn(locateRes.rawTurn);

          // Action 1: cancel -> sync cancellation to upstream & smoothly fall back to normal chat mode
          if (validAction === "cancel") {
            const cancelled = await page.evaluate(() => {
              const planEl = document.querySelector(
                "deep-research-plan, research-plan-card, [data-test-id*='research-plan'], .research-plan-card, .deep-research-plan"
              );
              if (!planEl) return { ok: false, message: "The deep research plan card does not exist" };
              const cancelBtn =
                planEl.querySelector('button[data-action="cancel"]') ||
                planEl.querySelector('button[data-test-id="research-cancel"]') ||
                planEl.querySelector('button[aria-label*="Cancel" i]') ||
                planEl.querySelector('button[aria-label*="取消研究"]') ||
                planEl.querySelector('button[aria-label*="取消"]') ||
                Array.from(planEl.querySelectorAll("button")).find((b) =>
                  /cancel|取消/i.test(String(b.textContent || ""))
                );
              if (!cancelBtn || cancelBtn.disabled) {
                return { ok: false, message: "Could not find the upstream cancel-research button" };
              }
              cancelBtn.click();
              return { ok: true };
            });

            if (!cancelled?.ok) {
              throw createRelayError(404, "NOT_FOUND", cancelled?.message || "Failed to cancel the research");
            }

            if (typeof page.waitForFunction === "function") {
              await page
                .waitForFunction(
                  () => {
                    const p = document.querySelector(
                      "deep-research-plan, research-plan-card, [data-test-id*='research-plan'], .research-plan-card, .deep-research-plan"
                    );
                    if (!p) return true;
                    const st = String(p.getAttribute("data-status") || "").toLowerCase();
                    return st === "cancelled" || String(p.className || "").toLowerCase().includes("cancelled");
                  },
                  null,
                  { timeout: 2500 }
                )
                .catch(() => {});
            }

            const afterSnap = await readModelTurnSnapshotFromPage(page, {
              targetMode: "byTurnIndex",
              turnIndex: targetTurnIndex,
            }).catch(() => null);
            const normTurn = afterSnap?.found
              ? await normalizeTurnWithGenUi(page, afterSnap.rawTurn, {
                  runtime,
                  userId,
                  cid: cleanCid,
                  turnIndex: targetTurnIndex,
                  resolveFrames: false,
                })
              : buildPartialTurnFromTracker(tracker, { turnIndex: targetTurnIndex });

            const cancelledPlan = {
              title: normTurn?.deepResearchPlan?.title || previousPlan.title || "Deep research plan",
              steps: normTurn?.deepResearchPlan?.steps?.length ? normTurn.deepResearchPlan.steps : previousPlan.steps || [],
              sourcesCount: normTurn?.deepResearchPlan?.sourcesCount ?? previousPlan.sourcesCount ?? 0,
              status: "cancelled",
            };
            const finalTurn = {
              ...normTurn,
              deepResearchPlan: cancelledPlan,
            };

            tripletEmitter.emitEvent("research_plan", {
              deepResearchPlan: cancelledPlan,
            });
            safeInvalidateConvCache(runtime, cleanCid);

            const donePayload = activeRecord.emitDoneOnce({
              stopped: false,
              turn: finalTurn,
              extra: {
                action: "cancel",
                mode: "chat",
                deepResearchPlan: cancelledPlan,
              },
            });

            return {
              ok: true,
              cid: cleanCid,
              requestId,
              action: "cancel",
              mode: "chat",
              deepResearchPlan: cancelledPlan,
              stopped: false,
              turn: donePayload?.turn || finalTurn,
            };
          }

          // Action 2 & 3: start / edit -> attach MutationObserver bridge BEFORE triggering upstream action
          wakeup = createWakeupChannel();
          observerHandle = await attachPageMutationObserver(page, () => wakeup.trigger());

          if (validAction === "edit") {
            tripletEmitter.emitEvent("status", {
              stage: "editing_plan",
              message: "Syncing the adjusted research plan…",
            });

            const edited = await page.evaluate(async (planText) => {
              const wait = (ms) => new Promise((r) => setTimeout(r, ms));
              const planEl = document.querySelector(
                "deep-research-plan, research-plan-card, [data-test-id*='research-plan'], .research-plan-card, .deep-research-plan"
              );
              if (!planEl) return { ok: false, message: "The deep research plan card does not exist" };

              const editBtn =
                planEl.querySelector('button[data-action="edit"]') ||
                planEl.querySelector('button[data-test-id="research-edit"]') ||
                planEl.querySelector('button[aria-label*="Edit" i]') ||
                planEl.querySelector('button[aria-label*="调整研究计划"]') ||
                Array.from(planEl.querySelectorAll("button")).find((b) =>
                  /edit plan|调整研究计划|编辑计划/i.test(String(b.textContent || ""))
                );
              if (!editBtn || editBtn.disabled) {
                return { ok: false, message: "Could not find the upstream edit-research-plan button" };
              }
              editBtn.click();
              await wait(120);

              const editor =
                planEl.querySelector('textarea, [contenteditable="true"], input[type="text"]') ||
                document.querySelector('rich-textarea .ql-editor[contenteditable="true"], textarea[data-test-id="composer-input"]');
              if (!editor) {
                return { ok: false, message: "Could not find the research plan edit input" };
              }
              editor.focus?.();
              if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
                editor.value = planText;
                editor.dispatchEvent(new Event("input", { bubbles: true }));
                editor.dispatchEvent(new Event("change", { bubbles: true }));
              } else {
                editor.textContent = planText;
                editor.dispatchEvent(new Event("input", { bubbles: true }));
              }

              const submitBtn =
                planEl.querySelector('button[data-action="submit-edit"]') ||
                planEl.querySelector('button[data-test-id="research-save"]') ||
                planEl.querySelector('button[aria-label*="Save" i], button[aria-label*="Update" i], button[aria-label*="提交"], button[aria-label*="保存"], button[type="submit"]') ||
                document.querySelector('button[data-test-id="send-button"], button[aria-label="Send message"]');
              if (!submitBtn || submitBtn.disabled) {
                return { ok: false, message: "Could not find the research plan submit button" };
              }
              submitBtn.click();
              return { ok: true };
            }, formattedEditedPlan);

            if (!edited?.ok) {
              throw createRelayError(404, "NOT_FOUND", edited?.message || "Failed to adjust the research plan");
            }
          } else {
            // validAction === "start"
            tripletEmitter.emitEvent("status", {
              stage: "researching",
              message: "Searching for relevant sources…",
            });

            const started = await page.evaluate(() => {
              const planEl = document.querySelector(
                "deep-research-plan, research-plan-card, [data-test-id*='research-plan'], .research-plan-card, .deep-research-plan"
              );
              if (!planEl) return { ok: false, message: "The deep research plan card does not exist" };
              const startBtn =
                planEl.querySelector('button[data-action="start"]') ||
                planEl.querySelector('button[data-test-id="research-start"]') ||
                planEl.querySelector('button[aria-label*="Start research" i]') ||
                planEl.querySelector('button[aria-label*="开始研究"]') ||
                Array.from(planEl.querySelectorAll("button")).find((b) =>
                  /start research|开始研究/i.test(String(b.textContent || ""))
                );
              if (!startBtn || startBtn.disabled) {
                return { ok: false, message: "Could not find the upstream start-research button" };
              }
              startBtn.click();
              return { ok: true };
            });

            if (!started?.ok) {
              throw createRelayError(404, "NOT_FOUND", started?.message || "Failed to start deep research");
            }

            tripletEmitter.emitEvent("research_plan", {
              deepResearchPlan: {
                ...previousPlan,
                status: "running",
              },
            });
          }

          // Research reports can land in a NEW model turn/panel; prefer the
          // latest turn once it appears, falling back to the plan turn.
          const researchBeforeModelCount = await page
            .evaluate(() => document.querySelectorAll("model-response, [data-role='model']").length)
            .catch(() => 0);
          const loopRes = await runPageStreamingLoop({
            runtime,
            page,
            tripletEmitter,
            controller,
            tracker,
            activeRecord,
            wakeup,
            pollIntervalMs,
            // Deep Research runs for minutes: caller timeout is a floor.
            timeoutMs: Math.max(Number(timeoutMs) || 0, DEFAULT_TASK_TIMEOUT_MS),
            previousFingerprint,
            expectChange: true,
            requestedTools: ["deep_research"],
            readSnapshot: async () => {
              const latestSnap = await readModelTurnSnapshotFromPage(page, {
                targetMode: "latest",
                beforeModelCount: Math.max(0, researchBeforeModelCount - 1),
              });
              if (latestSnap?.found && latestSnap.turnIndex >= targetTurnIndex) return latestSnap;
              return readModelTurnSnapshotFromPage(page, {
                targetMode: "byTurnIndex",
                turnIndex: targetTurnIndex,
              });
            },
          });

          safeInvalidateConvCache(runtime, cleanCid);

          const donePayload = activeRecord.emitDoneOnce({
            stopped: loopRes.stopped,
            turn: loopRes.turn,
            extra: {
              action: validAction,
              mode: "chat",
              deepResearchPlan: loopRes.turn.deepResearchPlan,
            },
          });

          const finalTurn = donePayload?.turn || loopRes.turn;
          return {
            ok: true,
            cid: cleanCid,
            requestId,
            action: validAction,
            mode: "chat",
            deepResearchPlan: finalTurn.deepResearchPlan,
            stopped: loopRes.stopped,
            turn: finalTurn,
          };
        } finally {
          activeRecord.startedOnPage = false;
        }
      },
      {
        signal: controller.signal,
        userId: String(userId || ""),
        cid: cleanCid,
        requestId,
        timeoutMs,
        onQueuePosition: createQueuePositionHandler(tripletEmitter),
      }
    );

    activeRecord.markSettled(result.turn);
    return result;
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      safeInvalidateConvCache(runtime, cleanCid);
      const partialTurn = buildPartialTurnFromTracker(tracker, {
        turnIndex: activeRecord.turnIndex,
        latestTurn: activeRecord.latestTurn,
      });
      const donePayload = activeRecord.emitDoneOnce({
        stopped: true,
        turn: partialTurn,
        extra: { action: validAction, mode: "chat" },
      });
      activeRecord.markSettled(donePayload?.turn || partialTurn);
      return {
        ok: true,
        cid: cleanCid,
        requestId,
        action: validAction,
        mode: "chat",
        deepResearchPlan: partialTurn.deepResearchPlan,
        stopped: true,
        turn: donePayload?.turn || partialTurn,
      };
    }

    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
    });
    activeRecord.markSettled(null);
    throw normalizedErr;
  } finally {
    wakeup?.dispose();
    if (observerHandle) await observerHandle.disconnect().catch(() => {});
    heartbeat.stop();
    cleanupLink();
    state.activeStreams.delete(requestId);
    if (activeRecord.stopRequested || controller.signal.aborted) {
      markStoppedRequestId(state, requestId);
    }
    try {
      runtime.clearAbort?.(requestId);
    } catch {}
  }
}


export const VALID_ACTION_DECISIONS = Object.freeze(["allow", "deny"]);

export function validateActionDecision(rawDecision) {
  const clean = String(rawDecision ?? "").trim().toLowerCase();
  if (clean === "allow" || clean === "approve") return "allow";
  if (clean === "deny" || clean === "reject" || clean === "dont_allow") return "deny";
  throw createRelayError(400, "FORBIDDEN", "The action approval parameter decision must be allow or deny");
}

export async function confirmTurnAction(
  runtime,
  {
    userId = "",
    cid = "",
    turnIndex: rawTurnIndex = -1,
    decision = "",
    requestId: rawRequestId = "",
    signal = null,
    timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
    pollIntervalMs = MUTATION_FALLBACK_POLL_MS,
    heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
  } = {},
  emit
) {
  const validDecision = validateActionDecision(decision);
  const cleanCid = assertNonEmptyCid(cid);
  const requestedTurnIndex = Number.isInteger(Number(rawTurnIndex)) ? Number(rawTurnIndex) : -1;
  assertRuntimeAvailable(runtime, { cid: cleanCid, userId, requiresPageNavigation: true });

  const requestId = String(rawRequestId || "").trim() || generateRequestId("confirm");
  const state = getRuntimeState(runtime);
  const tripletEmitter = createTripletEmitter(emit, { userId, cid: cleanCid, requestId });
  const { controller, cleanup: cleanupLink } = createLinkedController(signal);
  const tracker = new TurnDeltaTracker({
    meta: { cid: cleanCid, action: `confirm_${validDecision}` },
  });

  const activeRecord = createActiveStreamRecord({
    requestId,
    userId,
    tripletEmitter,
    controller,
    tracker,
    usesPage: true,
    turnIndex: Math.max(0, requestedTurnIndex),
  });
  state.activeStreams.set(requestId, activeRecord);
  runtime.registerAbort?.(requestId, controller);

  const heartbeat = startSseHeartbeat(emit, {
    intervalMs: heartbeatIntervalMs,
    signal: controller.signal,
  });

  let observerHandle = null;
  let wakeup = null;

  try {
    const result = await runInRuntimeQueue(
      runtime,
      async (execRuntime = runtime) => {
        const activeRt = execRuntime || runtime;
        if (controller.signal.aborted) throw createAbortError("USER_STOP");
        assertRuntimeAvailable(activeRt, { cid: cleanCid, userId, requiresPageNavigation: true });
        await activeRt.ensureReady?.();
        const page = activeRt.page;
        if (!page || isPageClosed(page)) {
          throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
        }

        activeRecord.startedOnPage = true;
        activeRecord.page = page;
        try {
          await navigatePageIfNeeded(page, runtime, {
            cid: cleanCid,
            waitSelector: "remy-confirmation-card-v2, action-card, model-response",
            signal: controller.signal,
          });

          wakeup = createWakeupChannel();
          observerHandle = await attachPageMutationObserver(page, () => wakeup.trigger());

          const clickRes = await evaluateWithExtractor(
            page,
            (extractor, opts) => {
              const allTurns = Array.from(
                document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
              );
              const modelNodes = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
              const cardSelector =
                "remy-confirmation-card-v2, remy-confirmation-card, action-card remy-confirmation-card-v2, [data-test-id='action-confirmation-card']";

              const pickDecisionBtn = (cardEl) => {
                if (!cardEl) return null;
                const cleanBtn = (b) => String(b?.textContent || "").replace(/\s+/g, " ").trim();
                const isBtnLive = (b) => Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true");
                // Regex sources are shared with chooseConfirmationButtonIndex.
                const NEG_RE = new RegExp(opts.negReSrc, "i");
                const HIGH_ALLOW_RE = new RegExp(opts.alwaysReSrc, "i");
                const STD_ALLOW_RE = new RegExp(opts.onceReSrc, "i");
                const allBtns = Array.from(cardEl.querySelectorAll(".button-group button, .button-row button, button")).filter(
                  isBtnLive
                );
                let btn = null;
                if (opts.decision === "allow") {
                  const nonNeg = allBtns.filter((b) => !NEG_RE.test(cleanBtn(b)));
                  // One-time Allow first; "Always allow" only when it is the
                  // sole allow option, so one approval never grants standing
                  // permission upstream.
                  btn =
                    nonNeg.find((b) => STD_ALLOW_RE.test(cleanBtn(b))) ||
                    (() => {
                      const p = cardEl.querySelector(".primary-button button, button[data-action='allow']");
                      return p && isBtnLive(p) && !NEG_RE.test(cleanBtn(p)) && !HIGH_ALLOW_RE.test(cleanBtn(p))
                        ? p
                        : null;
                    })() ||
                    nonNeg.find((b) => HIGH_ALLOW_RE.test(cleanBtn(b)));
                } else {
                  const s = cardEl.querySelector(".secondary-button button, button[data-action='deny']");
                  btn = (s && isBtnLive(s) ? s : null) || allBtns.find((b) => NEG_RE.test(cleanBtn(b))) || null;
                }
                return btn;
              };

              let targetCard = null;
              let targetTurnEl = null;
              let resolvedTurnIdx = -1;

              if (opts.turnIndex >= 0 && allTurns[opts.turnIndex]) {
                const candidates = Array.from(allTurns[opts.turnIndex].querySelectorAll(cardSelector)).reverse();
                const hit = candidates.find((c) => pickDecisionBtn(c));
                if (hit) {
                  targetCard = hit;
                  targetTurnEl = allTurns[opts.turnIndex];
                  resolvedTurnIdx = opts.turnIndex;
                }
              }

              if (!targetCard) {
                for (let i = allTurns.length - 1; i >= 0; i -= 1) {
                  const candidates = Array.from(allTurns[i].querySelectorAll(cardSelector)).reverse();
                  const hit = candidates.find((c) => pickDecisionBtn(c));
                  if (hit) {
                    targetCard = hit;
                    targetTurnEl = allTurns[i];
                    resolvedTurnIdx = i;
                    break;
                  }
                }
              }

              if (!targetCard) {
                return { ok: false, message: "This action confirmation card has already been handled or does not exist" };
              }

              const btn = pickDecisionBtn(targetCard);
              if (!btn) {
                return { ok: false, message: "The action confirmation button is no longer clickable" };
              }

              const beforeRawTurn = targetTurnEl ? extractor.extractModelTurnElement(targetTurnEl) : null;
              btn.click();

              return {
                ok: true,
                beforeModelCount: modelNodes.length,
                turnIndex: resolvedTurnIdx >= 0 ? resolvedTurnIdx : Math.max(0, allTurns.length - 1),
                beforeRawTurn,
              };
            },
            {
              turnIndex: requestedTurnIndex,
              decision: validDecision,
              negReSrc: CONFIRM_NEG_RE.source,
              onceReSrc: CONFIRM_ALLOW_ONCE_RE.source,
              alwaysReSrc: CONFIRM_ALLOW_ALWAYS_RE.source,
            }
          );

          if (!clickRes?.ok) {
            throw createRelayError(404, "NOT_FOUND", clickRes?.message || "Could not find the action card awaiting confirmation");
          }

          const beforeModelCount = Number(clickRes.beforeModelCount) || 0;
          const baseTurnIndex = Number(clickRes.turnIndex) || 0;
          activeRecord.turnIndex = baseTurnIndex;
          const previousFingerprint = fingerprintRawTurn(clickRes.beforeRawTurn);
          const isTaskPage = await page
            .evaluate(() => Boolean(document.querySelector("computer-use-action-menu, remy-plan-pill, .remy-plan-pill")))
            .catch(() => false);
          const loopStartMs = Date.now();

          tripletEmitter.emitEvent("status", {
            stage: validDecision === "allow" ? "executing_action" : "cancelling_action",
            message: validDecision === "allow" ? "Allowed. Syncing task output…" : "Action denied. Syncing state…",
          });

          const loopRes = await runPageStreamingLoop({
            runtime,
            page,
            tripletEmitter,
            controller,
            tracker,
            activeRecord,
            wakeup,
            pollIntervalMs,
            timeoutMs,
            previousFingerprint,
            expectChange: true,
            readSnapshot: async () => {
              const elapsedMs = Date.now() - loopStartMs;
              const latestSnap = await readModelTurnSnapshotFromPage(page, {
                targetMode: "latest",
                beforeModelCount,
                isTaskMode: isTaskPage && validDecision === "allow",
                elapsedMs,
              });
              if (latestSnap?.found) return latestSnap;
              return readModelTurnSnapshotFromPage(page, {
                targetMode: "byTurnIndex",
                turnIndex: baseTurnIndex,
                isTaskMode: isTaskPage && validDecision === "allow",
                elapsedMs,
              });
            },
          });

          safeInvalidateConvCache(runtime, cleanCid);

          const donePayload = activeRecord.emitDoneOnce({
            stopped: loopRes.stopped,
            turn: loopRes.turn,
            extra: {
              decision: validDecision,
              appendedNewTurn: loopRes.turnIndex > baseTurnIndex,
              sourceTurnIndex: baseTurnIndex,
            },
          });

          const finalTurn = donePayload?.turn || loopRes.turn;
          return {
            ok: true,
            cid: cleanCid,
            requestId,
            decision: validDecision,
            stopped: loopRes.stopped,
            turn: finalTurn,
          };
        } finally {
          activeRecord.startedOnPage = false;
        }
      },
      {
        signal: controller.signal,
        userId: String(userId || ""),
        cid: cleanCid,
        requestId,
        timeoutMs,
        onQueuePosition: createQueuePositionHandler(tripletEmitter),
      }
    );

    activeRecord.markSettled(result.turn);
    return result;
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      safeInvalidateConvCache(runtime, cleanCid);
      const partialTurn = buildPartialTurnFromTracker(tracker, {
        turnIndex: activeRecord.turnIndex,
        latestTurn: activeRecord.latestTurn,
      });
      const donePayload = activeRecord.emitDoneOnce({
        stopped: true,
        turn: partialTurn,
        extra: { decision: validDecision },
      });
      activeRecord.markSettled(donePayload?.turn || partialTurn);
      return {
        ok: true,
        cid: cleanCid,
        requestId,
        decision: validDecision,
        stopped: true,
        turn: donePayload?.turn || partialTurn,
      };
    }

    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
    });
    activeRecord.markSettled(null);
    throw normalizedErr;
  } finally {
    wakeup?.dispose();
    if (observerHandle) await observerHandle.disconnect().catch(() => {});
    heartbeat.stop();
    cleanupLink();
    state.activeStreams.delete(requestId);
    if (activeRecord.stopRequested || controller.signal.aborted) {
      markStoppedRequestId(state, requestId);
    }
    try {
      runtime.clearAbort?.(requestId);
    } catch {}
  }
}

const RESOLVED_GENERATED_FILE_CACHE_TTL_MS = 90_000;
const resolvedGeneratedFileUrlCache = new Map();

function pruneGeneratedFileUrlCache(now = Date.now()) {
  for (const [k, v] of resolvedGeneratedFileUrlCache.entries()) {
    if (!v || now - Number(v.at || 0) > RESOLVED_GENERATED_FILE_CACHE_TTL_MS) {
      resolvedGeneratedFileUrlCache.delete(k);
    }
  }
  while (resolvedGeneratedFileUrlCache.size > 128) {
    const oldest = resolvedGeneratedFileUrlCache.keys().next().value;
    if (!oldest) break;
    resolvedGeneratedFileUrlCache.delete(oldest);
  }
}

/**
 * Universal interactive card / dialog / extension permission click passthrough:
 * Locates ANY Gemini interactive card (Google Drive Connect / No thanks, Workspace opt-in,
 * Remy Allow/Deny, elicitation form, choice card, or active page dialog), fills optional inputs,
 * clicks the exact button (via real OS X11 click when nativeX11Display is enabled), and streams
 * any resumed Gemini response / next confirmation card!
 */
export async function triggerInteractiveCardAction(
  runtime,
  {
    userId = "",
    cid = "",
    turnIndex: rawTurnIndex = -1,
    cardId = "",
    cardTitle = "",
    cardKind = "",
    actionIndex = -1,
    actionLabel = "",
    elicitationAction = "",
    elicitationAnswers = null,
    inputValues = null,
    requestId: rawRequestId = "",
    signal = null,
    timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
    pollIntervalMs = MUTATION_FALLBACK_POLL_MS,
    heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
  } = {},
  emit
) {
  const cleanCid = assertNonEmptyCid(cid);
  const requestedTurnIndex = Number.isInteger(Number(rawTurnIndex)) ? Number(rawTurnIndex) : -1;
  const reqActionIndex = Number.isInteger(Number(actionIndex)) ? Number(actionIndex) : -1;
  const reqActionLabel = String(actionLabel ?? "").trim();
  const reqCardTitle = String(cardTitle ?? "").trim();
  const reqCardKind = String(cardKind ?? "").trim().toLowerCase();
  const reqElicitAction = String(elicitationAction ?? "").trim().toLowerCase();
  const reqElicitAnswers = Array.isArray(elicitationAnswers) ? elicitationAnswers : null;
  if (!reqActionLabel && reqActionIndex < 0 && !reqElicitAction) {
    throw createRelayError(400, "FORBIDDEN", "Missing the identifier of the interactive button to click.");
  }
  assertRuntimeAvailable(runtime, { cid: cleanCid, userId, requiresPageNavigation: true });

  const requestId = String(rawRequestId || "").trim() || generateRequestId("iact");
  const state = getRuntimeState(runtime);
  const tripletEmitter = createTripletEmitter(emit, { userId, cid: cleanCid, requestId });
  const { controller, cleanup: cleanupLink } = createLinkedController(signal);
  const tracker = new TurnDeltaTracker({
    meta: { cid: cleanCid, action: `interactive_${reqElicitAction || reqActionLabel || reqActionIndex}` },
  });

  const activeRecord = createActiveStreamRecord({
    requestId,
    userId,
    tripletEmitter,
    controller,
    tracker,
    usesPage: true,
    turnIndex: Math.max(0, requestedTurnIndex),
  });
  state.activeStreams.set(requestId, activeRecord);
  runtime.registerAbort?.(requestId, controller);

  const heartbeat = startSseHeartbeat(emit, {
    intervalMs: heartbeatIntervalMs,
    signal: controller.signal,
  });

  let observerHandle = null;
  let wakeup = null;

  try {
    const result = await runInRuntimeQueue(
      runtime,
      async (execRuntime = runtime) => {
        const activeRt = execRuntime || runtime;
        if (controller.signal.aborted) throw createAbortError("USER_STOP");
        assertRuntimeAvailable(activeRt, { cid: cleanCid, userId, requiresPageNavigation: true });
        await activeRt.ensureReady?.();
        const page = activeRt.page;
        if (!page || isPageClosed(page)) {
          throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
        }

        activeRecord.startedOnPage = true;
        activeRecord.page = page;
        const clickTag = `gem-iact-${crypto.randomBytes(6).toString("hex")}`;

        try {
          const isElicitationRequest = Boolean(
            reqCardKind === "elicitation" ||
              reqElicitAction === "submit" ||
              reqElicitAction === "dismiss" ||
              Boolean(reqElicitAnswers)
          );
          await navigatePageIfNeeded(page, activeRt, {
            cid: cleanCid,
            waitSelector: isElicitationRequest
              ? "remy-elicitation-card, model-response"
              : "remy-elicitation-card, elicitations, .elicitations-container, action-card, remy-confirmation-card-v2, follow-up, prompt-flow-bar, model-response",
            signal: controller.signal,
          });

          // CRITICAL: <remy-elicitation-card> mounts ~1-2.5s AFTER <model-response>, AND if this pool
          // tab was previously on the same /app/:cid where Close (×) locally hid the card, we MUST wait
          // briefly and force-reload the tab if the card is still missing so the user's click NEVER fails!
          if (isElicitationRequest) {
            const waitForElicitCard = async (maxMs = 2800) => {
              const deadline = Date.now() + maxMs;
              while (Date.now() < deadline && !controller.signal.aborted) {
                const found = await page
                  .evaluate(() => {
                    const c = document.querySelector("remy-elicitation-card");
                    if (!c) return false;
                    const st = window.getComputedStyle(c);
                    const r = c.getBoundingClientRect();
                    return st.display !== "none" && st.visibility !== "hidden" && r.width >= 1 && r.height >= 1;
                  })
                  .catch(() => false);
                if (found) return true;
                await new Promise((r) => {
                  const t = setTimeout(r, 150);
                  t.unref?.();
                });
              }
              return false;
            };
            let cardReady = await waitForElicitCard(2400);
            if (!cardReady && !controller.signal.aborted) {
              const curUrl = String(page.url?.() || "");
              if (curUrl.includes(cleanCid) && typeof page.reload === "function") {
                await page
                  .reload({ waitUntil: "domcontentloaded", timeout: 28_000 })
                  .catch(() => {});
              } else if (typeof page.goto === "function") {
                await page
                  .goto(`${GEMINI_APP_URL}/${cleanCid}`, { waitUntil: "domcontentloaded", timeout: 28_000 })
                  .catch(() => {});
              }
              cardReady = await waitForElicitCard(7000);
            }
          } else if (!controller.signal.aborted && /gemini\.google\.com/i.test(String(page.url?.() || ""))) {
            // Non-elicitation cards (<elicitations>, <follow-up>, <prompt-flow-bar>, <action-card>, dialogs)
            // can mount 500–2500ms after <model-response> on navigation; poll briefly and exit immediately once visible.
            const mountDeadline = Date.now() + 2600;
            while (Date.now() < mountDeadline && !controller.signal.aborted) {
              const ready = await page
                .evaluate((targetLabel) => {
                  const isVis = (el) => {
                    if (!el) return false;
                    const st = window.getComputedStyle(el);
                    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
                    const r = el.getBoundingClientRect();
                    return r.width >= 1 && r.height >= 1;
                  };
                  const sel =
                    'elicitations, .elicitations-container, button.elicitation-item, follow-up, prompt-flow-bar, action-card, remy-confirmation-card-v2, remy-confirmation-card, gmail-v2, [role="dialog"], mat-dialog-container';
                  for (const el of document.querySelectorAll(sel)) {
                    if (isVis(el) && el.querySelectorAll?.('button, [role="button"]').length > 0) return true;
                    if (el.tagName.toLowerCase() === "button" && isVis(el)) return true;
                  }
                  if (targetLabel) {
                    const normTarget = targetLabel.toLowerCase();
                    for (const b of document.querySelectorAll("model-response button")) {
                      if (!isVis(b)) continue;
                      const txt = String(b.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
                      if (txt && (txt === normTarget || txt.includes(normTarget))) return true;
                    }
                  }
                  return false;
                }, reqActionLabel)
                .catch(() => false);
              if (ready) break;
              await new Promise((r) => {
                const t = setTimeout(r, 140);
                t.unref?.();
              });
            }
          }

          wakeup = createWakeupChannel();
          observerHandle = await attachPageMutationObserver(page, () => wakeup.trigger());

          // =========================================================================
          // DEDICATED UPSTREAM RELAY FOR OFFICIAL <remy-elicitation-card>
          // Supports: single-select, multi-select checkboxes, custom "Add option" /
          // free-text, multi-step 1/N wizard answers, Skip, Submit, and Close (×)!
          // =========================================================================
          const elicitationCheck = await evaluateWithExtractor(page, (extractor) => {
            const card = document.querySelector("remy-elicitation-card");
            if (!card) return { visible: false };
            const st = window.getComputedStyle(card);
            const r = card.getBoundingClientRect();
            if (st.display === "none" || st.visibility === "hidden" || r.width < 1 || r.height < 1) {
              return { visible: false };
            }
            const allTurns = Array.from(
              document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
            );
            const modelNodes = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
            const userNodes = Array.from(document.querySelectorAll("user-query, [data-role='user']"));
            const lastModelEl = modelNodes[modelNodes.length - 1] || null;
            const resolvedTurnIdx = lastModelEl ? allTurns.indexOf(lastModelEl) : Math.max(0, allTurns.length - 1);
            const pagText = String(card.querySelector(".pagination-text")?.textContent || "").trim();
            const pm = pagText.match(/(\d+)\s*(?:\/|of|／)\s*(\d+)/i);
            const currentStepIndex = pm ? Math.max(0, Number.parseInt(pm[1], 10) - 1) : 0;
            const totalSteps = pm ? Math.max(1, Number.parseInt(pm[2], 10)) : 1;
            const beforeRawTurn = lastModelEl ? extractor.extractModelTurnElement(lastModelEl) : null;
            if (beforeRawTurn && typeof extractor.attachPageLevelWidgetsToTurn === "function") {
              extractor.attachPageLevelWidgetsToTurn(document, beforeRawTurn);
            }
            return {
              visible: true,
              currentStepIndex,
              totalSteps,
              beforeModelCount: modelNodes.length,
              beforeUserCount: userNodes.length,
              turnIndex: resolvedTurnIdx >= 0 ? resolvedTurnIdx : Math.max(0, allTurns.length - 1),
              beforeRawTurn,
            };
          });

          const shouldUseElicitationFlow = Boolean(
            elicitationCheck?.visible &&
              (reqCardKind === "elicitation" ||
                reqElicitAction === "submit" ||
                reqElicitAction === "dismiss" ||
                Boolean(reqElicitAnswers))
          );

          if (shouldUseElicitationFlow) {
            const sleepMs = (ms) =>
              new Promise((resolve) => {
                const t = setTimeout(resolve, ms);
                t.unref?.();
              });

            const performClickSelector = async (selector) => {
              let ok = false;
              if (!controller.signal.aborted && activeRt.nativeX11Display) {
                const lockFn =
                  activeRt.pool?.withX11InputLock?.bind(activeRt.pool) ||
                  activeRt.withX11InputLock?.bind(activeRt) ||
                  null;
                ok = await x11ClickElementOnPage(page, {
                  display: activeRt.nativeX11Display,
                  selector,
                  withLock: lockFn,
                  signal: controller.signal,
                  verifyDelivery: true,
                }).catch(() => false);
              }
              if (!ok && !controller.signal.aborted && typeof page.locator === "function") {
                ok = await page
                  .locator(selector)
                  .first()
                  .click({ timeout: 4000 })
                  .then(() => true)
                  .catch(() => false);
              }
              if (!ok && !controller.signal.aborted) {
                ok = await page
                  .evaluate((sel) => {
                    const el = document.querySelector(sel);
                    if (!el) return false;
                    el.click();
                    return true;
                  }, selector)
                  .catch(() => false);
              }
              return ok;
            };

            const baseTurnIndex = Number(elicitationCheck.turnIndex) || 0;
            activeRecord.turnIndex = baseTurnIndex;

            // Case 1: Close / Dismiss (×)
            if (reqElicitAction === "dismiss") {
              const closeSel =
                'remy-elicitation-card .card-actions button[aria-label*="Close" i], remy-elicitation-card .card-actions button[aria-label*="关闭"], remy-elicitation-card .card-actions gem-icon-button[fonticonname="close"] button, remy-elicitation-card button[aria-label*="Close" i], remy-elicitation-card button[aria-label*="关闭"]';
              const isElicitStillVis = async () =>
                page
                  .evaluate(() => {
                    const c = document.querySelector("remy-elicitation-card");
                    if (!c) return false;
                    const r = c.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  })
                  .catch(() => false);
              const waitUntilHidden = async (maxChecks = 8, intervalMs = 150) => {
                for (let w = 0; w < maxChecks; w += 1) {
                  await sleepMs(intervalMs);
                  if (!(await isElicitStillVis())) return true;
                }
                return !(await isElicitStillVis());
              };

              // Attempt 1: Fast direct Playwright locator click (avoids X11 offset misses on 32x32 icon button)
              let cardHidden = false;
              if (typeof page.locator === "function") {
                await page
                  .locator(closeSel)
                  .first()
                  .click({ timeout: 3000 })
                  .catch(() => {});
                tripletEmitter.emitEvent("status", {
                  stage: "cancelling_action",
                  message: "Selection card dismissed. Restoring the input box…",
                });
                cardHidden = await waitUntilHidden(6, 120);
              }

              // Attempt 2: Native X11 click fallback
              if (!cardHidden) {
                await performClickSelector(closeSel);
                cardHidden = await waitUntilHidden(6, 150);
              }

              // Attempt 3: Direct DOM click fallback
              if (!cardHidden) {
                await page
                  .evaluate((sel) => {
                    const el = document.querySelector(sel);
                    if (el) el.click();
                  }, closeSel)
                  .catch(() => {});
                cardHidden = await waitUntilHidden(6, 150);
              }

              if (!cardHidden) {
                throw createRelayError(502, "UPSTREAM_BUSY", "Dismissing the selection card did not take effect. Please try again.");
              }

              await sleepMs(350);
              const afterDismissSnap = await readModelTurnSnapshotFromPage(page, {
                targetMode: "byTurnIndex",
                turnIndex: baseTurnIndex,
                isTaskMode: false,
                elapsedMs: 0,
              }).catch(() => null);
              const normAfter =
                afterDismissSnap?.rawTurn
                  ? await normalizeTurnWithGenUi(page, afterDismissSnap.rawTurn, {
                      runtime,
                      userId: tripletEmitter.getTriplet().userId,
                      cid: cleanCid,
                      turnIndex: baseTurnIndex,
                      resolveFrames: false,
                    }).catch(() => null)
                  : null;
              const resolvedTurn = normAfter || {
                ...(elicitationCheck.beforeRawTurn || { role: "model", markdown: "" }),
                turnIndex: baseTurnIndex,
                interactiveCards: [],
                waitingForUser: null,
              };
              resolvedTurn.waitingForUser = null;
              safeInvalidateConvCache(runtime, cleanCid);
              const donePayload = activeRecord.emitDoneOnce({
                stopped: false,
                turn: resolvedTurn,
                extra: {
                  cardId: String(cardId || ""),
                  actionLabel: "Dismissed",
                  dismissed: true,
                  appendedNewTurn: false,
                  sourceTurnIndex: baseTurnIndex,
                },
              });
              return {
                ok: true,
                cid: cleanCid,
                requestId,
                cardId: String(cardId || ""),
                actionLabel: "Dismissed",
                dismissed: true,
                stopped: false,
                turn: donePayload?.turn || resolvedTurn,
              };
            }

            // Case 2: Submit answers (single-step OR multi-step wizard)
            const totalSteps = Math.max(1, Number(elicitationCheck.totalSteps) || 1);
            const normalizedAnswers = Array.isArray(reqElicitAnswers)
              ? reqElicitAnswers
              : [
                  {
                    stepIndex: 0,
                    selectedIndices: reqActionIndex >= 0 ? [reqActionIndex] : [],
                    selectedLabels: reqActionLabel && !/^(submit|提交|next|下一步|skip|跳过)$/i.test(reqActionLabel) ? [reqActionLabel] : [],
                    customText:
                      inputValues && typeof inputValues === "object"
                        ? String(inputValues.custom_answer ?? inputValues["0"] ?? "").trim()
                        : "",
                  },
                ];

            const answerSummaryParts = [];
            for (const a of normalizedAnswers) {
              const chosen = [
                ...(Array.isArray(a?.selectedLabels) ? a.selectedLabels.map((s) => String(s || "").trim()).filter(Boolean) : []),
                ...(String(a?.customText || "").trim() ? [String(a.customText).trim()] : []),
              ];
              if (chosen.length > 0) answerSummaryParts.push(chosen.join(", "));
            }
            const summaryLabel = answerSummaryParts.join(" / ").slice(0, 120) || reqActionLabel || "Submit";

            // Return card to step 0 before stepping sequentially through all questions
            for (let b = 0; b < (Number(elicitationCheck.currentStepIndex) || 0); b += 1) {
              const moved = await page
                .evaluate(() => {
                  const btn = document.querySelector(
                    'remy-elicitation-card .card-actions button[aria-label*="Previous" i], remy-elicitation-card .card-actions gem-icon-button[fonticonname="chevron_left"] button'
                  );
                  if (!btn || btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
                  btn.click();
                  return true;
                })
                .catch(() => false);
              if (!moved) break;
              await sleepMs(120);
            }

            const readLiveElicitStep = async () =>
              page
                .evaluate(() => {
                  const card = document.querySelector("remy-elicitation-card");
                  if (!card) return { visible: false };
                  const r = card.getBoundingClientRect();
                  if (r.width < 1 || r.height < 1) return { visible: false };
                  const pag = String(card.querySelector(".pagination-text")?.textContent || "").trim();
                  const pm = pag.match(/(\d+)\s*(?:\/|of|／)\s*(\d+)/i);
                  const stepIdx = pm ? Math.max(0, Number.parseInt(pm[1], 10) - 1) : 0;
                  const rows = Array.from(card.querySelectorAll('.card-options .option-row, .card-options [role="option"]'));
                  const hasMulti = rows.some(
                    (row) =>
                      Boolean(row.querySelector(".multi-checkbox, .multi-checkbox-wrapper")) ||
                      !String(row.className || "").toLowerCase().includes("single-select")
                  );
                  const mode = rows.length === 0 ? "text" : hasMulti ? "multi" : "single";
                  const options = rows.map((row, idx) => ({
                    index: idx,
                    label: String(row.querySelector(".option-text")?.textContent || row.textContent || "")
                      .replace(/\s+/g, " ")
                      .trim(),
                    selected:
                      row.getAttribute("aria-selected") === "true" ||
                      String(row.className || "").toLowerCase().includes("selected"),
                  }));
                  const footerBtn = card.querySelector(".footer-actions button");
                  const footerText = footerBtn ? String(footerBtn.textContent || "").replace(/\s+/g, " ").trim() : "";
                  return { visible: true, stepIdx, mode, options, footerText };
                })
                .catch(() => ({ visible: false }));

            const fillCustomInputOnCard = async (text) => {
              const cleanVal = String(text ?? "").trim();
              if (!cleanVal) return false;
              const taSel = "remy-elicitation-card textarea.elicitation-custom-input, remy-elicitation-card textarea";
              let filled = false;
              if (typeof page.locator === "function") {
                filled = await page
                  .locator(taSel)
                  .first()
                  .fill(cleanVal, { timeout: 3000 })
                  .then(() => true)
                  .catch(() => false);
              }
              if (!filled) {
                filled = await page
                  .evaluate(
                    ({ sel, val }) => {
                      const ta = document.querySelector(sel);
                      if (!ta) return false;
                      ta.focus?.();
                      ta.value = val;
                      ta.dispatchEvent(new Event("input", { bubbles: true }));
                      ta.dispatchEvent(new Event("change", { bubbles: true }));
                      return true;
                    },
                    { sel: taSel, val: cleanVal }
                  )
                  .catch(() => false);
              }
              return filled;
            };

            const clickAndVerify = async (selector, verifyFn, waitMs = 360) => {
              // Tier 1: Native X11 click (or selector click)
              await performClickSelector(selector);
              await sleepMs(waitMs);
              if (await verifyFn()) return true;
              // Tier 2: Direct Playwright locator click if X11 coordinates missed
              if (typeof page.locator === "function") {
                await page
                  .locator(selector)
                  .first()
                  .click({ timeout: 4000 })
                  .catch(() => {});
                await sleepMs(waitMs);
                if (await verifyFn()) return true;
              }
              // Tier 3: Direct DOM click fallback
              await page
                .evaluate((sel) => {
                  const el = document.querySelector(sel);
                  if (el) el.click();
                }, selector)
                .catch(() => {});
              await sleepMs(waitMs);
              return Boolean(await verifyFn());
            };

            let submittedSuccessfully = false;
            for (let s = 0; s < totalSteps; s += 1) {
              const live = await readLiveElicitStep();
              if (!live.visible) {
                submittedSuccessfully = true;
                break;
              }
              const ans =
                normalizedAnswers.find((a) => Number(a?.stepIndex) === s) ||
                normalizedAnswers[s] ||
                {};
              const selectedIndices = Array.isArray(ans.selectedIndices)
                ? ans.selectedIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
                : [];
              const selectedLabels = Array.isArray(ans.selectedLabels)
                ? ans.selectedLabels.map((x) => String(x || "").trim()).filter(Boolean)
                : [];
              const customText = String(ans.customText ?? "").trim();
              const isLastStep = s === totalSteps - 1;

              // Resolve target row indices from indices or label matching
              const resolvedIndices = [];
              if (selectedIndices.length > 0) {
                for (const idx of selectedIndices) {
                  if (idx < live.options.length && !resolvedIndices.includes(idx)) resolvedIndices.push(idx);
                }
              }
              if (resolvedIndices.length === 0 && selectedLabels.length > 0) {
                for (const lbl of selectedLabels) {
                  const low = lbl.toLowerCase();
                  const hit = live.options.find(
                    (o) => o.label.toLowerCase() === low || o.label.toLowerCase().includes(low) || low.includes(o.label.toLowerCase())
                  );
                  if (hit && !resolvedIndices.includes(hit.index)) resolvedIndices.push(hit.index);
                }
              }

              if (live.mode === "single" && !customText && resolvedIndices.length > 0) {
                // Single-select row click either auto-advances/submits OR highlights the row for Submit!
                const targetIdx = resolvedIndices[0];
                const rowTag = `${clickTag}-s${s}-o${targetIdx}`;
                await page.evaluate(
                  ({ idx, tag }) => {
                    const rows = document.querySelectorAll('remy-elicitation-card .card-options .option-row, remy-elicitation-card .card-options [role="option"]');
                    if (rows[idx]) rows[idx].setAttribute("data-gem-iact-target", tag);
                  },
                  { idx: targetIdx, tag: rowTag }
                );
                await clickAndVerify(`[data-gem-iact-target="${rowTag}"]`, async () => {
                  const st = await readLiveElicitStep();
                  return !st.visible || st.stepIdx !== s || Boolean(st.options[targetIdx]?.selected);
                }, 380);
                const afterClick = await readLiveElicitStep();
                if (!afterClick.visible) {
                  submittedSuccessfully = true;
                  break;
                }
                // If still on same step (e.g. single-select highlighted without auto-advancing), click footer button
                if (afterClick.stepIdx === s) {
                  await clickAndVerify("remy-elicitation-card .footer-actions button", async () => {
                    const st = await readLiveElicitStep();
                    return !st.visible || st.stepIdx !== s;
                  }, 420);
                }
              } else if (live.mode === "multi") {
                // Toggle every chosen checkbox option and verify each actually toggled selected!
                for (const targetIdx of resolvedIndices) {
                  const rowTag = `${clickTag}-m${s}-o${targetIdx}`;
                  const needsToggle = await page.evaluate(
                    ({ idx, tag }) => {
                      const rows = document.querySelectorAll('remy-elicitation-card .card-options .option-row, remy-elicitation-card .card-options [role="option"]');
                      const row = rows[idx];
                      if (!row) return false;
                      const already =
                        row.getAttribute("aria-selected") === "true" ||
                        String(row.className || "").toLowerCase().includes("selected");
                      if (already) return false;
                      row.setAttribute("data-gem-iact-target", tag);
                      return true;
                    },
                    { idx: targetIdx, tag: rowTag }
                  );
                  if (needsToggle) {
                    await clickAndVerify(`[data-gem-iact-target="${rowTag}"]`, async () => {
                      const st = await readLiveElicitStep();
                      return !st.visible || Boolean(st.options[targetIdx]?.selected);
                    }, 220);
                  }
                }
                if (customText) {
                  await fillCustomInputOnCard(customText);
                  await sleepMs(180);
                  const postFill = await readLiveElicitStep();
                  if (/add option|添加选项/i.test(postFill.footerText || "")) {
                    await clickAndVerify("remy-elicitation-card .footer-actions button", async () => {
                      const st = await readLiveElicitStep();
                      return !st.visible || !/add option|添加选项/i.test(st.footerText || "");
                    }, 260);
                  }
                }
                // Click footer button (Next / Skip / Submit) and verify step advanced or card closed
                await clickAndVerify("remy-elicitation-card .footer-actions button", async () => {
                  const st = await readLiveElicitStep();
                  return !st.visible || st.stepIdx !== s;
                }, 420);
              } else {
                // Free-text-only OR custom answer on single-select step OR skipped step
                if (customText) {
                  await fillCustomInputOnCard(customText);
                  await sleepMs(200);
                }
                await clickAndVerify("remy-elicitation-card .footer-actions button", async () => {
                  const st = await readLiveElicitStep();
                  return !st.visible || st.stepIdx !== s;
                }, 420);
              }

              if (isLastStep) {
                const finalCheck = await readLiveElicitStep();
                if (!finalCheck.visible) {
                  submittedSuccessfully = true;
                } else {
                  submittedSuccessfully = await clickAndVerify(
                    "remy-elicitation-card .footer-actions button",
                    async () => !(await readLiveElicitStep()).visible,
                    480
                  );
                }
              }
            }

            if (!submittedSuccessfully) {
              const checkGone = await readLiveElicitStep();
              submittedSuccessfully = !checkGone.visible;
            }
            if (!submittedSuccessfully) {
              throw createRelayError(502, "UPSTREAM_BUSY", "Failed to submit the interactive selection card. Please try again.");
            }

            const beforeModelCount = Number(elicitationCheck.beforeModelCount) || 0;
            const beforeUserCount = Number(elicitationCheck.beforeUserCount) || 0;
            const previousFingerprint = fingerprintRawTurn(elicitationCheck.beforeRawTurn);
            const loopStartMs = Date.now();

            tripletEmitter.emitEvent("status", {
              stage: "executing_action",
              message: `Submitted selection "${summaryLabel}". Continuing the task…`,
            });

            const loopRes = await runPageStreamingLoop({
              runtime,
              page,
              tripletEmitter,
              controller,
              tracker,
              activeRecord,
              wakeup,
              pollIntervalMs,
              timeoutMs,
              previousFingerprint,
              expectChange: true,
              readSnapshot: async () => {
                const elapsedMs = Date.now() - loopStartMs;
                const latestSnap = await readModelTurnSnapshotFromPage(page, {
                  targetMode: "latest",
                  beforeModelCount,
                  isTaskMode: true,
                  elapsedMs,
                });
                if (latestSnap?.found) return latestSnap;
                return readModelTurnSnapshotFromPage(page, {
                  targetMode: "byTurnIndex",
                  turnIndex: baseTurnIndex,
                  isTaskMode: true,
                  elapsedMs,
                });
              },
            });

            // Capture the user summary turn that official Gemini appended when submitting <remy-elicitation-card>
            const submittedUserTurn = await evaluateWithExtractor(
              page,
              (extractor, prevCount) => {
                const userNodes = Array.from(document.querySelectorAll("user-query, [data-role='user']"));
                if (userNodes.length <= prevCount) return null;
                const lastUser = userNodes[userNodes.length - 1];
                return lastUser ? extractor.extractUserTurnElement(lastUser) : null;
              },
              beforeUserCount
            ).catch(() => null);

            safeInvalidateConvCache(runtime, cleanCid);

            const donePayload = activeRecord.emitDoneOnce({
              stopped: loopRes.stopped,
              turn: loopRes.turn,
              extra: {
                cardId: String(cardId || ""),
                actionLabel: summaryLabel,
                appendedNewTurn: loopRes.turnIndex > baseTurnIndex,
                sourceTurnIndex: baseTurnIndex,
                ...(submittedUserTurn && submittedUserTurn.markdown ? { submittedUserTurn } : {}),
              },
            });

            const finalTurn = donePayload?.turn || loopRes.turn;
            return {
              ok: true,
              cid: cleanCid,
              requestId,
              cardId: String(cardId || ""),
              actionLabel: summaryLabel,
              stopped: loopRes.stopped,
              turn: finalTurn,
            };
          }

          const located = await evaluateWithExtractor(
            page,
            (extractor, opts) => {
              const cleanTxt = (el) => {
                if (!el) return "";
                const clone = el.cloneNode(true);
                clone.querySelectorAll("mat-icon, gem-icon, .material-symbols-outlined, .google-symbols, svg, style").forEach((n) => n.remove());
                return String(clone.textContent || "").replace(/\s+/g, " ").trim();
              };
              const isVis = (el) => {
                if (!el) return false;
                try {
                  const st = window.getComputedStyle(el);
                  if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                } catch {
                  return true;
                }
              };
              const isExcluded = (el) =>
                Boolean(
                  el.closest(
                    "message-actions, .response-footer, .turn-actions, model-thoughts, spark-thinking-steps, code-block, pre, generated-file, generated-image, bard-sidenav, input-area-v2"
                  )
                );
              const isEnabled = (b) =>
                Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true" && !b.hasAttribute("disabled"));

              const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
              const targetLbl = norm(opts.actionLabel);
              const targetTitle = norm(opts.cardTitle);

              const collectClickableButtons = (scope) => {
                if (!scope) return [];
                const raw = Array.from(scope.querySelectorAll('button, [role="button"], a[role="button"]')).filter((b) => {
                  if (!isVis(b) || !isEnabled(b) || isExcluded(b)) return false;
                  const l = cleanTxt(b);
                  return Boolean(l && l.length <= 80);
                });
                return raw.filter((b) => !raw.some((other) => other !== b && other.contains(b)));
              };

              const pickBestButton = (scope) => {
                const btns = collectClickableButtons(scope);
                if (btns.length === 0) return null;
                if (targetLbl) {
                  const exact = btns.find((b) => norm(cleanTxt(b)) === targetLbl || norm(b.getAttribute("aria-label")) === targetLbl);
                  if (exact) return exact;
                  const partial = btns.find((b) => norm(cleanTxt(b)).includes(targetLbl) || targetLbl.includes(norm(cleanTxt(b))));
                  if (partial) return partial;
                }
                if (opts.actionIndex >= 0 && btns[opts.actionIndex]) {
                  return btns[opts.actionIndex];
                }
                return null;
              };

              const allTurns = Array.from(
                document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
              );
              const modelNodes = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
              const userNodes = Array.from(document.querySelectorAll("user-query, [data-role='user']"));

              let targetBtn = null;
              let targetScope = null;
              let targetTurnEl = null;
              let resolvedTurnIdx = -1;

              // 1. Check active visible non-system dialogs & <prompt-flow-bar> / <follow-up> / <elicitations> outside model-response first if matching
              const pageWidgets = Array.from(
                document.querySelectorAll(
                  'mat-dialog-container, [role="dialog"], [role="alertdialog"], remy-mandate-expired-dialog, tool-authorization-dialog, bard-mcp-tool-confirm-dialog, custom-mcp-app-consent-dialog, drive-share-confirmation-dialog, prompt-flow-bar, follow-up, elicitations'
                )
              ).filter(isVis);
              for (const dlg of pageWidgets) {
                if (dlg.closest("model-response")) continue;
                const txt = norm(dlg.textContent || "");
                const dlgTag = dlg.tagName.toLowerCase();
                if (targetTitle && !txt.includes(targetTitle) && dlgTag !== "prompt-flow-bar" && dlgTag !== "follow-up" && dlgTag !== "elicitations") continue;
                const btn = pickBestButton(dlg);
                if (btn) {
                  targetBtn = btn;
                  targetScope = dlg;
                  resolvedTurnIdx = Math.max(0, allTurns.length - 1);
                  targetTurnEl = allTurns[resolvedTurnIdx] || modelNodes[modelNodes.length - 1] || null;
                  break;
                }
              }

              // 2. Search requested turn first, then scan backwards across all model turns
              const searchOrder = [];
              if (opts.turnIndex >= 0 && allTurns[opts.turnIndex]) {
                searchOrder.push(opts.turnIndex);
              }
              for (let i = allTurns.length - 1; i >= 0; i -= 1) {
                if (!searchOrder.includes(i)) searchOrder.push(i);
              }

              if (!targetBtn) {
                const cardSel =
                  "elicitations, .elicitations-container, follow-up, action-card, gmail-v2, remy-confirmation-card-v2, remy-confirmation-card, remy-scheduled-task-confirmation-card, remy-webview-authorization-card, remy-closed-mandate-card, remy-task-card, elicitation-card, actuation-consent-card, mcp-consent-card, inline-consent-card, workspace-inline-consent-card, photos-consent-card, vega-confirmation-card, automation-plan-card, agentic-confirmation-widget, dialog-card, extension-opt-in, workspace-extension-opt-in, tool-consent-card, opt-in-card, consent-card, permission-card, gem-banner, [class*='opt-in'], [class*='permission'], [class*='consent'], [class*='elicitation'], [class*='action-card']";
                for (const idx of searchOrder) {
                  const turnEl = allTurns[idx];
                  if (!turnEl) continue;
                  const cards = Array.from(turnEl.querySelectorAll(cardSel)).filter(isVis);
                  for (const card of cards) {
                    if (targetTitle && !norm(card.textContent || "").includes(targetTitle) && card.tagName.toLowerCase() !== "gmail-v2") {
                      continue;
                    }
                    const btn = pickBestButton(card);
                    if (btn) {
                      targetBtn = btn;
                      targetScope = card;
                      targetTurnEl = turnEl;
                      resolvedTurnIdx = idx;
                      break;
                    }
                  }
                  if (targetBtn) break;
                  // Broad fallback: any clickable non-chrome button inside the turn matching label
                  const turnBtn = pickBestButton(turnEl);
                  if (turnBtn) {
                    targetBtn = turnBtn;
                    targetScope = turnEl;
                    targetTurnEl = turnEl;
                    resolvedTurnIdx = idx;
                    break;
                  }
                }
              }

              if (!targetBtn) {
                return { ok: false, message: "This interactive confirmation button has expired, been handled, or does not exist" };
              }

              // Fill optional inline inputs inside the card before clicking submit/confirm
              if (opts.inputValues && typeof opts.inputValues === "object" && targetScope) {
                const isGmailCard = Boolean(targetScope.matches?.("gmail-v2") || targetScope.querySelector?.("gmail-v2"));
                const existingChips = isGmailCard
                  ? Array.from(targetScope.querySelectorAll("mat-chip, mat-chip-row, .recipient-chip"))
                      .map((c) => cleanTxt(c))
                      .filter((s) => s.includes("@"))
                      .join(", ")
                  : "";
                const inputs = Array.from(
                  targetScope.querySelectorAll('input:not([type="hidden"]):not([type="file"]), textarea, select')
                ).filter(isVis);
                inputs.forEach((inp, idx) => {
                  const keyByName = inp.getAttribute("name") || inp.getAttribute("aria-label") || "";
                  const val =
                    opts.inputValues[String(idx)] !== undefined
                      ? opts.inputValues[String(idx)]
                      : keyByName && opts.inputValues[keyByName] !== undefined
                        ? opts.inputValues[keyByName]
                        : undefined;
                  if (val === undefined) return;
                  const aria = String(inp.getAttribute("aria-label") || "");
                  // Do not duplicate already-chip-tokenized Gmail recipients into the empty "To recipients" input
                  if (isGmailCard && /to recipients/i.test(aria) && existingChips && String(val).trim() === existingChips) {
                    return;
                  }
                  const type = String(inp.getAttribute("type") || "text").toLowerCase();
                  if (type === "checkbox" || type === "radio") {
                    const desired = Boolean(val);
                    if (Boolean(inp.checked) !== desired) inp.click();
                  } else {
                    inp.focus?.();
                    inp.value = String(val);
                    inp.dispatchEvent(new Event("input", { bubbles: true }));
                    inp.dispatchEvent(new Event("change", { bubbles: true }));
                  }
                });
              }

              const beforeRawTurn = targetTurnEl ? extractor.extractModelTurnElement(targetTurnEl) : null;
              const isTaskPage = Boolean(document.querySelector("computer-use-action-menu, remy-plan-pill, .remy-plan-pill"));
              const isFollowUp = Boolean(
                targetBtn.matches?.("button.elicitation-item") ||
                  targetBtn.closest?.("elicitations, .elicitations-container, follow-up, prompt-flow-bar") ||
                  targetScope?.matches?.("elicitations, .elicitations-container, follow-up, prompt-flow-bar")
              );
              targetBtn.setAttribute("data-gem-iact-target", opts.clickTag);
              targetBtn.scrollIntoView?.({ block: "center", behavior: "instant" });

              return {
                ok: true,
                beforeModelCount: modelNodes.length,
                beforeUserCount: userNodes.length,
                turnIndex: resolvedTurnIdx >= 0 ? resolvedTurnIdx : Math.max(0, allTurns.length - 1),
                beforeRawTurn,
                clickedLabel: cleanTxt(targetBtn),
                isTaskPage,
                isFollowUp,
              };
            },
            {
              turnIndex: requestedTurnIndex,
              cardTitle: reqCardTitle,
              actionIndex: reqActionIndex,
              actionLabel: reqActionLabel,
              inputValues,
              clickTag,
            }
          );

          let effectiveLocated = located;
          let submittedFollowUpViaComposer = false;
          if (!effectiveLocated?.ok) {
            if (reqCardKind === "follow_up" && reqActionLabel) {
              // Follow-up suggestion button may have been cleared on upstream reload; seamlessly submit as continuation prompt!
              const preMeta = await page
                .evaluate(() => {
                  const allTurns = Array.from(
                    document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
                  );
                  const modelNodes = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
                  const userNodes = Array.from(document.querySelectorAll("user-query, [data-role='user']"));
                  const isTaskPage = Boolean(document.querySelector("computer-use-action-menu, remy-plan-pill, .remy-plan-pill"));
                  return {
                    beforeModelCount: modelNodes.length,
                    beforeUserCount: userNodes.length,
                    turnIndex: Math.max(0, allTurns.length - 1),
                    isTaskPage,
                  };
                })
                .catch(() => ({ beforeModelCount: 0, beforeUserCount: 0, turnIndex: Math.max(0, requestedTurnIndex), isTaskPage: false }));
              await submitPromptOnPage(page, reqActionLabel);
              submittedFollowUpViaComposer = true;
              effectiveLocated = {
                ok: true,
                ...preMeta,
                beforeRawTurn: null,
                clickedLabel: reqActionLabel,
                isFollowUp: true,
              };
            } else {
              throw createRelayError(404, "NOT_FOUND", effectiveLocated?.message || "Could not find the corresponding interactive confirmation button");
            }
          }

          const isFollowUpClick = Boolean(reqCardKind === "follow_up" || effectiveLocated.isFollowUp);
          const beforeModelCount = Number(effectiveLocated.beforeModelCount) || 0;
          const beforeUserCount = Number(effectiveLocated.beforeUserCount) || 0;

          if (!submittedFollowUpViaComposer) {
            // Click using genuine OS X11 pointer gesture in Native Chrome mode (ensures Workspace/Drive OAuth consent clicks are 100% trusted!)
            let clicked = false;
            try {
              if (!controller.signal.aborted && activeRt.nativeX11Display) {
                const lockFn =
                  activeRt.pool?.withX11InputLock?.bind(activeRt.pool) ||
                  activeRt.withX11InputLock?.bind(activeRt) ||
                  null;
                clicked = await x11ClickElementOnPage(page, {
                  display: activeRt.nativeX11Display,
                  selector: `[data-gem-iact-target="${clickTag}"]`,
                  withLock: lockFn,
                  signal: controller.signal,
                  verifyDelivery: true,
                }).catch(() => false);
              }
              if (!clicked && !controller.signal.aborted && typeof page.locator === "function") {
                clicked = await page
                  .locator(`[data-gem-iact-target="${clickTag}"]`)
                  .first()
                  .click({ timeout: 5000 })
                  .then(() => true)
                  .catch(() => false);
              }
              if (!clicked && !controller.signal.aborted) {
                clicked = await page
                  .evaluate((tag) => {
                    const el = document.querySelector(`[data-gem-iact-target="${tag}"]`);
                    if (!el) return false;
                    el.click();
                    return true;
                  }, clickTag)
                  .catch(() => false);
              }

              // For follow-up prompt suggestions (<elicitations>/<follow-up>), verify click triggered submission;
              // if X11 offset missed on a scrolled tile, retry direct DOM click or composer fallback so it never stalls!
              if (clicked && isFollowUpClick && /gemini\.google\.com/i.test(String(page.url?.() || ""))) {
                const verifyTriggered = async (maxWaitMs = 2000) => {
                  const deadline = Date.now() + maxWaitMs;
                  while (Date.now() < deadline && !controller.signal.aborted) {
                    const started = await page
                      .evaluate(
                        ({ prevUsers, prevModels, tag }) => {
                          if (document.querySelectorAll("user-query, [data-role='user']").length > prevUsers) return true;
                          if (document.querySelectorAll("model-response, [data-role='model']").length > prevModels) return true;
                          const stop = Array.from(
                            document.querySelectorAll(
                              'button[aria-label*="Stop" i], button[aria-label*="停止"], button[data-test-id="stop-button"], button.stop-button'
                            )
                          ).find((b) => {
                            if (!b || b.disabled) return false;
                            if (
                              b.closest(
                                "bard-sidenav, side-navigation-v2, conversations-list, mat-sidenav, nav, .conversations-container, .conversation-items-container, model-response, user-query"
                              )
                            ) {
                              return false;
                            }
                            const r = b.getBoundingClientRect();
                            if (r.width <= 0 || r.height <= 0) return false;
                            const aria = String(b.getAttribute("aria-label") || "").trim();
                            return aria.length <= 64 && !/^(?:more\s+options|open\s+menu|更多选项|菜单)/i.test(aria);
                          });
                          if (stop) return true;
                          const el = document.querySelector(`[data-gem-iact-target="${tag}"]`);
                          if (!el || el.getBoundingClientRect().width < 1) return true;
                          return false;
                        },
                        { prevUsers: beforeUserCount, prevModels: beforeModelCount, tag: clickTag }
                      )
                      .catch(() => true);
                    if (started) return true;
                    await new Promise((r) => {
                      const t = setTimeout(r, 120);
                      t.unref?.();
                    });
                  }
                  return false;
                };
                const didTrigger = await verifyTriggered(2000);
                if (!didTrigger && !controller.signal.aborted) {
                  await page
                    .evaluate((tag) => {
                      const el = document.querySelector(`[data-gem-iact-target="${tag}"]`);
                      if (el) el.click();
                    }, clickTag)
                    .catch(() => {});
                  const didRetryTrigger = await verifyTriggered(2200);
                  if (!didRetryTrigger && !controller.signal.aborted && (effectiveLocated.clickedLabel || reqActionLabel)) {
                    await submitPromptOnPage(page, effectiveLocated.clickedLabel || reqActionLabel);
                  }
                }
              }
            } finally {
              await page
                .evaluate((tag) => {
                  document.querySelectorAll(`[data-gem-iact-target="${tag}"]`).forEach((el) => {
                    el.removeAttribute("data-gem-iact-target");
                  });
                }, clickTag)
                .catch(() => {});
            }

            if (!clicked) {
              throw createRelayError(502, "UPSTREAM_BUSY", "Failed to trigger the upstream interactive button click. Please try again.");
            }
          }

          const baseTurnIndex = Number(effectiveLocated.turnIndex) || 0;
          activeRecord.turnIndex = baseTurnIndex;
          const previousFingerprint = isFollowUpClick ? null : fingerprintRawTurn(effectiveLocated.beforeRawTurn);
          const isDismissAction =
            !isFollowUpClick &&
            /^(no thanks|not now|cancel|deny|don'?t allow|decline|skip|dismiss|取消|不用了|拒绝|不允许|跳过)$/i.test(
              effectiveLocated.clickedLabel || reqActionLabel
            );
          const isTaskFollowup = Boolean(effectiveLocated.isTaskPage && !isDismissAction);
          const loopStartMs = Date.now();

          tripletEmitter.emitEvent("status", {
            stage: isDismissAction ? "cancelling_action" : "executing_action",
            message: isFollowUpClick
              ? `Sent follow-up "${effectiveLocated.clickedLabel || reqActionLabel}". Waiting for the reply…`
              : isDismissAction
                ? `Clicked "${effectiveLocated.clickedLabel || reqActionLabel}". Syncing state…`
                : `Confirmed "${effectiveLocated.clickedLabel || reqActionLabel}". Continuing the task…`,
          });

          const loopRes = await runPageStreamingLoop({
            runtime,
            page,
            tripletEmitter,
            controller,
            tracker,
            activeRecord,
            wakeup,
            pollIntervalMs,
            timeoutMs,
            previousFingerprint,
            expectChange: !isFollowUpClick,
            readSnapshot: async () => {
              const elapsedMs = Date.now() - loopStartMs;
              const latestSnap = await readModelTurnSnapshotFromPage(page, {
                targetMode: "latest",
                beforeModelCount,
                isTaskMode: isTaskFollowup,
                elapsedMs,
              });
              if (latestSnap?.found || isFollowUpClick) return latestSnap;
              return readModelTurnSnapshotFromPage(page, {
                targetMode: "byTurnIndex",
                turnIndex: baseTurnIndex,
                isTaskMode: isTaskFollowup,
                elapsedMs,
              });
            },
          });

          const appendedNewTurn = Boolean(isFollowUpClick || loopRes.turnIndex > baseTurnIndex);
          const submittedUserTurn = appendedNewTurn
            ? await evaluateWithExtractor(
                page,
                (extractor, prevCount) => {
                  const userNodes = Array.from(document.querySelectorAll("user-query, [data-role='user']"));
                  if (userNodes.length <= prevCount) return null;
                  const lastUser = userNodes[userNodes.length - 1];
                  return lastUser ? extractor.extractUserTurnElement(lastUser) : null;
                },
                beforeUserCount
              ).catch(() => null)
            : null;

          safeInvalidateConvCache(runtime, cleanCid);

          const donePayload = activeRecord.emitDoneOnce({
            stopped: loopRes.stopped,
            turn: loopRes.turn,
            extra: {
              cardId: String(cardId || ""),
              actionLabel: effectiveLocated.clickedLabel || reqActionLabel,
              appendedNewTurn,
              sourceTurnIndex: baseTurnIndex,
              ...(submittedUserTurn && submittedUserTurn.markdown ? { submittedUserTurn } : {}),
            },
          });

          const finalTurn = donePayload?.turn || loopRes.turn;
          return {
            ok: true,
            cid: cleanCid,
            requestId,
            cardId: String(cardId || ""),
            actionLabel: effectiveLocated.clickedLabel || reqActionLabel,
            stopped: loopRes.stopped,
            turn: finalTurn,
          };
        } finally {
          activeRecord.startedOnPage = false;
        }
      },
      {
        signal: controller.signal,
        userId: String(userId || ""),
        cid: cleanCid,
        requestId,
        timeoutMs,
        onQueuePosition: createQueuePositionHandler(tripletEmitter),
      }
    );

    activeRecord.markSettled(result.turn);
    return result;
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      safeInvalidateConvCache(runtime, cleanCid);
      const partialTurn = buildPartialTurnFromTracker(tracker, {
        turnIndex: activeRecord.turnIndex,
        latestTurn: activeRecord.latestTurn,
      });
      const donePayload = activeRecord.emitDoneOnce({
        stopped: true,
        turn: partialTurn,
        extra: { cardId: String(cardId || ""), actionLabel: reqActionLabel },
      });
      activeRecord.markSettled(donePayload?.turn || partialTurn);
      return {
        ok: true,
        cid: cleanCid,
        requestId,
        cardId: String(cardId || ""),
        actionLabel: reqActionLabel,
        stopped: true,
        turn: donePayload?.turn || partialTurn,
      };
    }

    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
    });
    activeRecord.markSettled(null);
    throw normalizedErr;
  } finally {
    wakeup?.dispose();
    if (observerHandle) await observerHandle.disconnect().catch(() => {});
    heartbeat.stop();
    cleanupLink();
    state.activeStreams.delete(requestId);
    if (activeRecord.stopRequested || controller.signal.aborted) {
      markStoppedRequestId(state, requestId);
    }
    try {
      runtime.clearAbort?.(requestId);
    } catch {}
  }
}

/**
 * Triggers Google Gemini's native generated-file download card (e.g. ZIP / PDF / Markdown archives
 * produced by Task / Computer Use turns) and streams the file directly to the caller!
 * Fast-path optimizations:
 * 1. Short-lived (90s) per-file resolved Google download URL cache -> instant (<200ms) direct stream!
 * 2. Reuses any already-open tab on /app/<cid> instead of a cold page.goto() (saves 2-4s)!
 * 3. Releases the Playwright browser tab & cid lock IMMEDIATELY once the Google download URL is obtained,
 *    streaming the file body outside the lock with zero tab/queue blocking!
 */
export async function downloadGeneratedFile(
  runtime,
  {
    userId = "",
    cid,
    turnIndex = -1,
    fileIndex = 0,
    filename = "",
    signal = null,
    timeoutMs = 60_000,
    onStreamReady = null,
  } = {}
) {
  const cleanCid = normalizeCid(cid);
  if (!cleanCid) {
    throw createRelayError(400, "NOT_FOUND", "Missing a valid chat ID");
  }
  const reqTurnIdx = Number.isInteger(Number(turnIndex)) ? Number(turnIndex) : -1;
  const reqFileIdx = Number.isInteger(Number(fileIndex)) && Number(fileIndex) >= 0 ? Number(fileIndex) : 0;
  const reqName = String(filename || "").trim();
  const slotKey = String(runtime?.slotId || "default");
  const cacheKey = `${slotKey}|${cleanCid}|${reqTurnIdx}|${reqFileIdx}|${reqName.toLowerCase()}`;

  const { controller, cleanup: cleanupLink } = createLinkedController(signal);

  const streamDirectHttpsUrl = async (upstreamDlUrl, suggestedFilename, fallbackMime) => {
    const cookieHeader = (await runtime.getGoogleCookieHeader?.(upstreamDlUrl).catch(() => "")) || "";
    const proxyUrl = runtime.getProxyUrl?.() || DEFAULT_LOCAL_PROXY_URL;
    const upstream = await proxyStreamRequest(
      upstreamDlUrl,
      {
        method: "GET",
        headers: {
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
          Referer: "https://gemini.google.com/",
          Accept: "*/*",
        },
        timeoutMs: Math.min(timeoutMs, 45_000),
        maxRedirects: 5,
        isAllowedRedirectHost: (h) => isAllowedGoogleHost(h),
        isSameSiteHost: (a, b) => isSameGoogleSite(a, b),
        signal: controller.signal,
      },
      proxyUrl
    );
    try {
      if (upstream.status < 200 || upstream.status >= 300) {
        upstream.abort();
        return { ok: false, status: upstream.status };
      }
      const upCt = Array.isArray(upstream.headers["content-type"])
        ? upstream.headers["content-type"][0]
        : upstream.headers["content-type"];
      const resolvedMime =
        upCt && !/^application\/octet-stream/i.test(String(upCt))
          ? sanitizeMimeType(upCt, fallbackMime)
          : fallbackMime;
      const rawLen = Array.isArray(upstream.headers["content-length"])
        ? upstream.headers["content-length"][0]
        : upstream.headers["content-length"];
      const contentLength = rawLen && /^\d+$/.test(String(rawLen).trim()) ? String(rawLen).trim() : "";

      if (typeof onStreamReady === "function") {
        await onStreamReady({
          stream: upstream.stream,
          filename: suggestedFilename,
          mimeType: resolvedMime,
          contentLength,
          pipeline,
        });
      } else {
        upstream.abort();
      }
      return { ok: true, filename: suggestedFilename, mimeType: resolvedMime, zeroDiskDirectStream: true };
    } finally {
      upstream.abort();
    }
  };

  try {
    // Fast Path 0: Stream directly from 90s resolved URL cache with ZERO Playwright overhead!
    pruneGeneratedFileUrlCache();
    const cachedHit = resolvedGeneratedFileUrlCache.get(cacheKey);
    if (cachedHit && isAllowedGoogleUrl(cachedHit.url) && Date.now() - cachedHit.at <= RESOLVED_GENERATED_FILE_CACHE_TTL_MS) {
      const fastRes = await streamDirectHttpsUrl(cachedHit.url, cachedHit.filename, cachedHit.mimeType).catch(() => null);
      if (fastRes?.ok) {
        return fastRes;
      }
      resolvedGeneratedFileUrlCache.delete(cacheKey);
    }

    // Acquire browser tab ONLY long enough to trigger download & extract URL (or stream blob:)
    const resolved = await runInRuntimeQueue(
      runtime,
      async (execRuntime = runtime) => {
        const activeRt = execRuntime || runtime;
        if (controller.signal.aborted) throw createAbortError(controller.signal.reason);
        await activeRt.ensureReady?.();

        // Fast Path 1: Check if an already-open page in this context is ALREADY parked on /app/<cleanCid>
        let page = activeRt.page;
        try {
          const allPages = typeof activeRt.context?.pages === "function" ? activeRt.context.pages() : [];
          const warmMatch = allPages.find(
            (p) => p && !isPageClosed(p) && String(p.url?.() || "").includes(`/app/${cleanCid}`)
          );
          if (warmMatch) {
            const hasChip = await warmMatch
              .evaluate(() => Boolean(document.querySelector("generated-file")))
              .catch(() => false);
            if (hasChip) {
              page = warmMatch;
            }
          }
        } catch {}

        if (!page || isPageClosed(page)) {
          throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page is not ready yet.");
        }
        await navigatePageIfNeeded(page, activeRt, {
          cid: cleanCid,
          waitSelector: "generated-file",
          signal: controller.signal,
        });

        // Brief wait if model-response mounted before <generated-file> finished hydrating
        if (typeof page.waitForSelector === "function") {
          await page.waitForSelector("generated-file", { timeout: 6000 }).catch(() => {});
        }

        const tagId = `gem-dl-${crypto.randomBytes(6).toString("hex")}`;
        const located = await page.evaluate(
          ({ tIdx, fIdx, fName, tag }) => {
            const allTurns = Array.from(
              document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
            );
            const pickFromScope = (scope) => {
              if (!scope) return null;
              const chips = Array.from(scope.querySelectorAll("generated-file"));
              if (chips.length === 0) return null;
              if (fName) {
                const normReq = fName.toLowerCase().replace(/\.[^.]+$/, "");
                const matched = chips.find((ch) => {
                  const nameEl = ch.querySelector(".file-name-lr, [class*='file-name']");
                  const raw = String(nameEl?.getAttribute("title") || nameEl?.textContent || "").trim().toLowerCase();
                  const stem = raw.replace(/\.[^.]+$/, "");
                  return raw === fName.toLowerCase() || (normReq && stem === normReq);
                });
                if (matched) return matched;
              }
              return chips[fIdx] || chips[0] || null;
            };

            let targetChip = tIdx >= 0 && allTurns[tIdx] ? pickFromScope(allTurns[tIdx]) : null;
            if (!targetChip) {
              targetChip = pickFromScope(document);
            }
            if (!targetChip) {
              return { ok: false, message: "Could not find the corresponding generated-file download card" };
            }
            const clickTarget =
              targetChip.querySelector("button[aria-label*='Download' i], button[aria-label*='下载'], .download-icon-button button, .chip-lr.clickable") ||
              targetChip;
            clickTarget.setAttribute("data-gem-dl-target", tag);
            clickTarget.scrollIntoView?.({ block: "center", behavior: "instant" });
            const nameEl = targetChip.querySelector(".file-name-lr, [class*='file-name']");
            const fallbackName = String(nameEl?.getAttribute("title") || nameEl?.textContent || "").trim();
            return { ok: true, fallbackName };
          },
          { tIdx: reqTurnIdx, fIdx: reqFileIdx, fName: reqName, tag: tagId }
        );

        if (!located?.ok) {
          throw createRelayError(404, "NOT_FOUND", located?.message || "Could not find the generated file download entry");
        }

        const locator = page.locator(`[data-gem-dl-target="${tagId}"]`).first();
        let download = null;
        try {
          const [dl] = await Promise.all([
            page.waitForEvent("download", { timeout: Math.min(timeoutMs, 35_000) }),
            locator.click({ timeout: 10_000 }),
          ]);
          download = dl;
        } finally {
          await page
            .evaluate((tag) => {
              document.querySelectorAll(`[data-gem-dl-target="${tag}"]`).forEach((el) => {
                el.removeAttribute("data-gem-dl-target");
              });
            }, tagId)
            .catch(() => {});
        }

        const suggestedFilename = sanitizeMediaFilename(
          download.suggestedFilename?.() || reqName || located.fallbackName || "gemini-file.zip",
          "gemini-file.zip"
        );
        const lowerName = suggestedFilename.toLowerCase();
        const mimeType = sanitizeMimeType(
          lowerName.endsWith(".zip")
            ? "application/zip"
            : lowerName.endsWith(".pdf")
              ? "application/pdf"
              : lowerName.endsWith(".tar.gz") || lowerName.endsWith(".tgz")
                ? "application/gzip"
                : lowerName.endsWith(".md")
                  ? "text/markdown; charset=utf-8"
                  : lowerName.endsWith(".json")
                    ? "application/json; charset=utf-8"
                    : "application/octet-stream",
          "application/octet-stream"
        );

        const upstreamDlUrl = String(download.url?.() || "").trim();
        if (isAllowedGoogleUrl(upstreamDlUrl)) {
          // Cancel Chromium's duplicate temp file asynchronously without delaying our direct stream!
          void Promise.resolve(download.cancel?.())
            .catch(() => {})
            .then(() => download.delete?.())
            .catch(() => {});
          resolvedGeneratedFileUrlCache.set(cacheKey, {
            url: upstreamDlUrl,
            filename: suggestedFilename,
            mimeType,
            at: Date.now(),
          });
          // Return immediately so the browser tab & cid lock are released BEFORE streaming the file body!
          return { mode: "https", upstreamDlUrl, suggestedFilename, mimeType };
        }

        // Fallback path (blob: URLs or local synthetic tests): stream from RAM tmpfs (/dev/shm) and immediately delete
        const readStream = await download.createReadStream();
        if (!readStream) {
          const failure = await download.failure?.().catch(() => null);
          throw createRelayError(502, "UPSTREAM_BUSY", failure || "Failed to initialize the upstream file download stream");
        }

        const abortRead = () => {
          try {
            readStream.destroy();
          } catch {}
        };
        controller.signal.addEventListener("abort", abortRead, { once: true });

        try {
          if (typeof onStreamReady === "function") {
            await onStreamReady({
              stream: readStream,
              filename: suggestedFilename,
              mimeType,
              pipeline,
            });
          } else {
            readStream.destroy();
          }
        } finally {
          controller.signal.removeEventListener("abort", abortRead);
          await download.delete?.().catch(() => {});
        }

        return { mode: "blob_done", filename: suggestedFilename, mimeType };
      },
      {
        signal: controller.signal,
        userId: String(userId || ""),
        cid: cleanCid,
        timeoutMs,
      }
    );

    if (resolved?.mode === "https") {
      const directRes = await streamDirectHttpsUrl(
        resolved.upstreamDlUrl,
        resolved.suggestedFilename,
        resolved.mimeType
      );
      if (!directRes?.ok) {
        resolvedGeneratedFileUrlCache.delete(cacheKey);
        if (directRes?.status === 401 || directRes?.status === 403) {
          throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
        }
        throw createRelayError(502, "UPSTREAM_BUSY", `The upstream file stream returned status ${directRes?.status || 502}`);
      }
      return directRes;
    }

    return { ok: true, filename: resolved?.filename || reqName, mimeType: resolved?.mimeType || "application/octet-stream" };
  } catch (err) {
    throw normalizeActionError(err);
  } finally {
    cleanupLink();
  }
}

