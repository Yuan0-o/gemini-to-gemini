import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { proxyStreamRequest } from "./proxy-net.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  MAX_ATTACHMENTS_PER_MESSAGE,
  RELAY_ERROR_CODES,
  canonicalGoogleMediaUrlKey,
  createRelayError,
  isAllowedGoogleHost,
  isAllowedGoogleUrl,
  isSameGoogleSite,
  sanitizeMediaFilename,
  sanitizeMimeType,
  verifyMediaToken,
} from "./relay-provider.mjs";
import { Readable } from "node:stream";
import {
  GENERATED_FILE_CHIP_SELECTOR,
  GENERATED_FILE_NAME_SELECTOR,
  CLICK_ONLY_DOWNLOAD_BUTTON_SELECTOR,
  MAX_CANVAS_CONTENT_BYTES,
  BROWSER_TURN_EXTRACTOR_SCRIPT,
  captureUnresolvedBlobMediaFromPage,
  classifyCanvasArtifact,
  createStableId,
  hydrateMultiStepElicitationCard,
  inferMimeFromFilename,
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
import {
  x11SubmitPromptOnPage,
  x11AttachFilesOnPage,
  x11ClickElementOnPage,
  x11DismissModalsAndDialogs,
  clearStaleComposerAttachmentsAndText,
  X11_PLUS_BUTTON_SELECTOR,
  INSPECT_TASK_COMPANION_CHIP_FN,
  FIND_OVERLAY_TASK_ITEM_FN,
  FIND_SETTINGS_TASK_ITEM_FN,
  INSPECT_TASK_SETTINGS_PANEL_FN,
  READ_MODEL_MENU_TEXT_FN,
} from "./x11-native-input.mjs";
export { clearStaleComposerAttachmentsAndText };
import { isGoogleAuthUrl } from "./gemini-auth-state.mjs";
import { coerceModelForTier, normalizeModelId } from "./model-tier.mjs";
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
import {
  buildLocalFile,
  extensionOf,
  healGeneratedFileMetadata,
  inferFormatFromText,
  isGeneratedFileContentType,
  isGeneratedFileDownloadUrl,
  mimeForFormat,
  normalizeFileFormatBadge,
  normalizeFormat,
  stripKnownFileExtension,
} from "./document-files.mjs";
import { getGeneratedFileCache, generatedFileCacheKey } from "./generated-file-cache.mjs";
import {
  coerceTaskModel,
  inspectComposerModeInPage,
  isSharedSlotConsentBlocked,
  normalizeChatMode,
} from "./task-policy.mjs";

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

export const VALID_CHAT_MODES = Object.freeze(["chat", "task"]);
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
export const VALID_CANVAS_EXPORT_FORMATS = Object.freeze(["markdown", "html", "source", "document"]);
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
  "generated_files",
  "canvas",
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
  fast: ["fast", "low", "minimal", "快速", "低", "极简"],
  balanced: ["balanced", "medium", "均衡", "中"],
  deep: ["deep", "high", "深度思考", "深度", "高"],
});

// Upstream tool vocabulary, English + Chinese: the account-level language can
// override the browser locale, so menu/chip matching must cover both. Menu
// matching scores exact phrases above bare substrings and excludes
// upload/template-style entries (see configurePageComposer).
const TOOL_LABEL_MATCHERS = Object.freeze({
  deep_research: ["deep_research", "deep research", "深度研究", "深入研究"],
  canvas: ["canvas", "画布协作", "画布"],
  image_gen: [
    "image_gen",
    "create image",
    "create images",
    "generate image",
    "generate images",
    "images",
    "image",
    "生成图像",
    "生成图片",
    "创建图片",
    "创建图像",
    "图片生成",
    "图像生成",
    "画图",
  ],
  video_gen: ["video_gen", "create video", "generate video", "video", "生成视频", "创建视频", "视频生成"],
  music_gen: ["music_gen", "create music", "generate music", "music", "生成音乐", "创建音乐", "音乐生成"],
  guided_learning: ["guided_learning", "guided learning", "引导式学习", "指导式学习"],
});

// Specific active-chip identity per tool: a Deselect/Remove （取消选择/移除）
// button naming the tool, or a companion chip labelled with the tool. A bare
// `input-companion-chip` from some other tool must never count.
const TOOL_CHIP_SPECS = Object.freeze({
  deep_research: Object.freeze({
    chipWords: Object.freeze(["deep research", "research", "深度研究", "深入研究"]),
    chipPhrases: Object.freeze(["deep research", "深度研究", "深入研究"]),
  }),
  canvas: Object.freeze({
    chipWords: Object.freeze(["canvas", "画布"]),
    chipPhrases: Object.freeze(["canvas", "画布协作", "画布"]),
  }),
  image_gen: Object.freeze({
    chipWords: Object.freeze(["image", "images", "图片", "图像"]),
    chipPhrases: Object.freeze(["images", "image", "图片", "图像", "生成图像", "生成图片"]),
  }),
  video_gen: Object.freeze({
    chipWords: Object.freeze(["video", "videos", "视频"]),
    chipPhrases: Object.freeze(["video", "videos", "视频", "生成视频"]),
  }),
  music_gen: Object.freeze({
    chipWords: Object.freeze(["music", "音乐"]),
    chipPhrases: Object.freeze(["music", "音乐", "生成音乐"]),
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

// Canvas was removed as a selectable tool, but an upstream tab can still
// carry a leftover Canvas chip. Keep its label/chip specs available ONLY to
// the stale-chip cleanup in configurePageComposer (step 4a) so it is
// deselected before any send; it can never be requested or activated.
const STALE_ONLY_TOOL_IDS = Object.freeze(["canvas"]);
const REMOVED_TOOL_ALIASES = Object.freeze(["canvas", "画布", "画布协作"]);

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
export function resolveChatToolTiming({ tools = [], timeoutMs = undefined, model = "", mode = "chat" } = {}) {
  const list = (Array.isArray(tools) ? tools : []).filter((t) => VALID_CHAT_TOOLS.includes(t));
  const isTask = normalizeChatMode(mode) === "task";
  const longRunning = isTask || list.some((t) => LONG_RUNNING_CHAT_TOOLS.includes(t));
  const minimumTimeoutMs = longRunning
    ? DEFAULT_TASK_TIMEOUT_MS
    : list.includes("image_gen")
      ? 300_000
      : DEFAULT_CHAT_TIMEOUT_MS;
  const requested = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  const effectiveTimeoutMs = Math.max(requested || DEFAULT_CHAT_TIMEOUT_MS, minimumTimeoutMs);
  // Auto (and unspecified, which resolves to Auto downstream) is served by
  // the same slow upstream channel as Neon on paid accounts; timing it as
  // a fast model false-stalled CC's second slot twice per send.
  const modelKey = String(model || "").trim();
  const isSlowReasoningModel = !modelKey || /^(?:auto|neon|carbon|ultra|pro|thinking|deep)/i.test(modelKey);
  const stallTimeoutMs = isTask
    ? 0
    : longRunning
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
    mediaGraceMs: list.includes("video_gen") || list.includes("music_gen") ? 90_000 : list.includes("image_gen") ? 20_000 : 0,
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
  upstreamFinished = false,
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
  // Active generation (stop button/spinner/busy) means upstream is still
  // working even when the pending-media placeholder is not recognised
  // (new/shadow DOM, small placeholder). The grace clock must not run
  // from submit and fail image generation at 20s mid-flight; the loop
  // resets the clock on "pending_media" and the loop deadline bounds it.
  if (hasActiveGenerationSignal && !upstreamFinished) {
    return { hold: true, fail: false, reason: "pending_media" };
  }
  const graceLimit = hasPendingGenMedia
    ? rawDropped
      ? Math.min(Math.max(Number(graceMs) || 20_000, 1), 20_000)
      : Math.max(Number(graceMs) || 0, Number(graceMs) > 0 && Number(graceMs) <= 20_000 ? 60_000 : 180_000)
    : rawDropped
      ? Math.min(Math.max(Number(graceMs) || 20_000, 1), 20_000)
      : Math.max(Number(graceMs) || 0, 0);
  const effectiveGrace = upstreamFinished ? Math.max(graceLimit, Math.min(45_000, (Number(graceMs)||0)*3)) : graceLimit;
  if (Number(graceElapsedMs) < effectiveGrace) {
    return { hold: true, fail: false, reason: hasPendingGenMedia ? "pending_media_grace" : "media_grace" };
  }
  if (rawDropped || upstreamFinished || (!hasActiveGenerationSignal && !String(markdown || "").trim())) {
    // Turn finished upstream (action bar/chips, no stop) but no media was
    // extracted: image-only replies render inside shadow DOM / lazily and
    // re-entry finds them. Never claim generation failed / resend prompt;
    // retry must re-fetch from the existing conversation.
    return { hold: false, fail: true, reason: "media_extraction_failed" };
  }
  const text = String(markdown || "").trim();
  if (hasPendingGenMedia || !text || (text.length <= 240 && PLACEHOLDER_MEDIA_TEXT_RE.test(text))) {
    return { hold: false, fail: true, reason: "media_missing" };
  }
  return { hold: false, fail: false, reason: "text_answer_without_media" };
}

export const OBSERVED_MEDIA_GRACE_MS = 20_000;
// Video/music generation + blob binding is minute-scale (explicit tool
// grace is 90s); plain-chat observed video/audio gets the same window.
export const OBSERVED_MEDIA_GRACE_BY_KIND_MS = Object.freeze({
  image: OBSERVED_MEDIA_GRACE_MS,
  video: 90_000,
  audio: 90_000,
  file: 45_000,
});

/**
 * Plain-chat (tools=[]) counterpart: Gemini may generate media autonomously
 * from the prompt. Only observed media evidence holds settlement; grace
 * expiry settles with text, never fails (unlike explicit tool mode).
 */
export function promptOrReplySuggestsFile({ prompt = "", markdown = "", stepsText = "" } = {}) {
  const p = String(prompt || "");
  const reply = `${String(markdown || "")} ${String(stepsText || "")}`;
  if (/can'?t|cannot|unable to (?:generate|create)|无法生成|不能生成|无法创建/i.test(reply)) {
    return false;
  }
  const promptHint =
    /(?:generate|create|export|make|build|output|convert|produce)[^.!?\n]{0,80}\b(?:pdf|docx?|xlsx?|pptx?|csv|zip|archive|report file|document file|spreadsheet|presentation)\b/i.test(p) ||
    /(?:生成|制作|导出|创建|输出|转成|做成)[^。！？\n]{0,40}(?:pdf|word|docx|excel|xlsx|ppt|pptx|csv|zip|压缩包|文件|文档|表格)/i.test(p) ||
    /\b(?:pdf|docx|xlsx|pptx)\b[^.!?\n]{0,40}\b(?:file|document|download)\b/i.test(p);
  const replyHint =
    /\.pdf\b|\bpdf\b|download|generated file|attached file|file (?:is )?ready|ready to download|document is ready|code execution|ran (?:the )?code/i.test(reply) ||
    /文档已生成|文档已完成|文件已生成|文件已准备好|点击下载|可以下载|已为你生成|代码执行/.test(reply);
  return promptHint || replyHint;
}

export function assessObservedMediaWait({
  media = [],
  generatedFiles = [],
  hasPendingGenMedia = false,
  pendingFileMedia = 0,
  unresolvedFileMedia = 0,
  droppedUnresolvedBlob = 0,
  unresolvedBlobMedia = 0,
  hasActiveGenerationSignal = false,
  graceElapsedMs = 0,
  graceMs = undefined,
  observedKinds = [],
  awaitingConfirmation = false,
} = {}) {
  if (awaitingConfirmation) return { hold: false, fail: false, reason: "awaiting_confirmation" };
  const pending = Boolean(hasPendingGenMedia) || Number(pendingFileMedia) > 0;
  const dropped = Number(droppedUnresolvedBlob) > 0;
  const unresolvedFile = Number(unresolvedFileMedia) > 0;
  const unresolved =
    (Number(unresolvedBlobMedia) > 0 && !(Array.isArray(media) && media.length > 0)) ||
    unresolvedFile;
  const hasReadyFile =
    Array.isArray(generatedFiles) &&
    generatedFiles.some((f) => f && (f.streamUrl || f.downloadUrl) && f.extractionState !== "pending" && f.extractionState !== "unresolved");
  if (
    Array.isArray(media) &&
    media.length > 0 &&
    !dropped &&
    !pending &&
    !unresolvedFile
  ) {
    return { hold: false, fail: false, reason: "media_present" };
  }
  if (hasReadyFile && !pending && !unresolvedFile && !dropped) {
    return { hold: false, fail: false, reason: "generated_file_present" };
  }
  if (!pending && !dropped && !unresolved) {
    return { hold: false, fail: false, reason: "no_observed_media" };
  }
  if (pending && hasActiveGenerationSignal) {
    return { hold: true, fail: false, reason: "observed_pending_media" };
  }
  const kindGrace = (Array.isArray(observedKinds) ? observedKinds : []).reduce(
    (max, k) => Math.max(max, OBSERVED_MEDIA_GRACE_BY_KIND_MS[String(k || "").toLowerCase()] || 0),
    0
  );
  const graceLimit = Math.max(
    Number(graceMs) > 0 ? Number(graceMs) : kindGrace || OBSERVED_MEDIA_GRACE_MS,
    0
  );
  if (Number(graceElapsedMs) < graceLimit) {
    return { hold: true, fail: false, reason: "observed_media_grace", graceLimitMs: graceLimit };
  }
  return { hold: false, fail: false, reason: "observed_media_grace_expired" };
}

/**
 * Completion evidence that overrides stuck generating signals.
 * Gemini only renders the completion action bar AND follow-up suggestion
 * chips (<elicitations>/<follow-up>, extracted as non-blocking follow_up
 * cards) after the turn ends. A Docs-link reply can keep a pending-file
 * placeholder + stuck aria-busy/spinner alive indefinitely, and the
 * observed-media grace clock kept resetting while an "active" signal was
 * present, so the frontend stop button never cleared. Sustained evidence
 * (action bar, no stop button, substantive body, plus suggestion chips or
 * no spinner) settles the turn; explicit media tools / deep research /
 * blocking confirmations are never overridden.
 */
export function assessUpstreamFinished({
  hasObservedOutput = false,
  hasActionBar = false,
  hasStopButton = false,
  activeSpinnerCount = 0,
  hasSubstantiveBody = true,
  hasSuggestionChips = false,
  sustainedMs = 0,
  tickHasChanges = false,
  expectMediaKinds = [],
  deepResearchRunning = false,
  awaitingConfirmation = false,
  taskRunning = false,
  remoteBrowserOpen = false,
} = {}) {
  const evidence = Boolean(
    hasObservedOutput && hasActionBar && !hasStopButton && hasSubstantiveBody &&
      (hasSuggestionChips || !(Number(activeSpinnerCount) > 0))
  );
  if (!evidence) return { evidence: false, finished: false, reason: "no_evidence" };
  if (awaitingConfirmation || deepResearchRunning || taskRunning || remoteBrowserOpen) {
    return { evidence: true, finished: false, reason: "blocking_state" };
  }
  const explicitMedia = Array.isArray(expectMediaKinds) && expectMediaKinds.length > 0;
  // Suggestion chips are post-completion UI: settle after a short sustain
  // even if extraction keeps reporting tick changes / pending file.
  // Without chips require no spinner (above) and a longer sustain when
  // ticks keep changing.
  const neededMs = hasSuggestionChips ? 1200 : tickHasChanges ? 3000 : 0;
  if (Number(sustainedMs) < neededMs) {
    return { evidence: true, finished: false, reason: "sustaining", neededMs };
  }
  // Explicit media tool: only the no-spinner path may override, and only
  // once ticks are quiet (media arrival alone is not completion).
  if (explicitMedia && (hasSuggestionChips && Number(activeSpinnerCount) > 0 || tickHasChanges)) {
    return { evidence: true, finished: false, reason: "explicit_media_wait" };
  }
  return { evidence: true, finished: true, reason: hasSuggestionChips ? "suggestion_chips" : "action_bar_quiet" };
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

function normalizeActionError(
  err,
  fallbackStatus = 502,
  fallbackCode = "UPSTREAM_BUSY",
  fallbackMessage = "The upstream service is temporarily unavailable. Please try again later."
) {
  if (err && typeof err === "object" && KNOWN_RELAY_CODES.has(err.code) && Number.isInteger(err.status)) {
    return err;
  }
  if (err?.code === "TOOL_ACTIVATION_FAILED" || err?.code === "TASK_TOGGLE_UNVERIFIED") {
    const e = new Error(String(err.message || "Could not activate Task mode upstream; the message was not sent."));
    e.code = err.code;
    e.reason = err.reason || undefined;
    if (typeof err.showRetry === "boolean") e.showRetry = err.showRetry;
    e.status = Number.isInteger(err.status) ? err.status : 502;
    return e;
  }
  const msg = String(err?.message || "");
  if (err?.code === "UPSTREAM_STREAM_STALL" || /UPSTREAM_STREAM_STALL/.test(msg)) {
    return createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream model did not start responding. Click to retry.", err);
  }
  if (/timeout|timed out|超时/i.test(msg)) {
    return createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.", err);
  }
  if (/auth|login|sign.?in|登录|SNlM0e|401/i.test(msg)) {
    return createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.", err);
  }
  if (
    /quota.{0,24}(?:exhaust|exceed|reach|limit)|usage limit(?:s)? (?:reached|exceeded)|reached (?:your|the).{0,24}limit|out of quota|limit reached|额度已用完|已达(?:到)?.*?(?:上限|限额)|用量已达上限/i.test(
      msg
    )
  ) {
    const quotaErr = createRelayError(
      429,
      "SLOT_QUOTA_EXHAUSTED",
      "This workspace has reached its usage quota. Switch or retry on your active workspace.",
      err
    );
    return quotaErr;
  }
  if (/busy|429|503|锁定|接管/i.test(msg)) {
    return createRelayError(503, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.", err);
  }
  if (/not found|未找到|未能定位|不存在|404/i.test(msg)) {
    return createRelayError(404, "NOT_FOUND", msg || "The target content was not found", err);
  }
  if (/proxy|socks|10808|ECONNREFUSED|ECONNRESET|ENOTFOUND|EPIPE|sorry/i.test(msg)) {
    return createRelayError(502, "PROXY_10808_ERROR", "The local 10808 relay channel is not connected. Ask an administrator to check the proxy service.", err);
  }
  return createRelayError(fallbackStatus, fallbackCode, msg || fallbackMessage, err);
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
  const seenKeys = new Set();
  for (const item of uploads) {
    if (!item || typeof item !== "object") continue;
    const uploadPath = String(item.uploadPath || item.remoteFileId || "").trim();
    if (!uploadPath) {
      throw createRelayError(400, "UNSUPPORTED_FILE", "The attachment is missing a valid streaming upload path. Please upload it again.");
    }
    const uploadId = String(item.uploadId || "").trim();
    const dedupeKey = uploadId || uploadPath;
    if (dedupeKey && seenKeys.has(dedupeKey)) continue;
    if (dedupeKey) seenKeys.add(dedupeKey);
    const name = sanitizeMediaFilename(item.name || item.filename || "attachment.bin", "attachment.bin");
    const mimeType = sanitizeMimeType(item.mimeType || item.type || "application/octet-stream");
    const size = Math.max(0, Number(item.size) || 0);
    normalized.push({
      uploadId,
      uploadPath,
      name,
      mimeType,
      size,
    });
  }
  if (normalized.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw createRelayError(400, "UNSUPPORTED_FILE", "You can attach up to 10 files per message.");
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

export function validateCanvasExportFormat(format) {
  const norm = String(format ?? "").trim().toLowerCase();
  if (!VALID_CANVAS_EXPORT_FORMATS.includes(norm)) {
    throw createRelayError(
      400,
      "FORBIDDEN",
      `Unsupported canvas export format (allowed: ${VALID_CANVAS_EXPORT_FORMATS.join(" / ")})`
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
    return runtime.runConcurrentPageTask(
      (scopedRuntime, controls) => taskFn(scopedRuntime, controls),
      effectiveQueueOpts
    );
  }
  if (typeof runtime.enqueue === "function") {
    return runtime.enqueue((controls) => taskFn(runtime, controls), effectiveQueueOpts);
  }
  return taskFn(runtime, { extendTimeout: () => false });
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
  const m = String(rawUrl || "").match(/\/(?:app|agent)\/([a-zA-Z0-9_-]+)/);
  return m ? normalizeCid(m[1]) : "";
}

export async function healPoisonedPageAndX11(page, activeRt, { cid = "", forceReload = false, signal = null } = {}) {
  const display = String(activeRt?.nativeX11Display || "").trim();
  if (display) {
    const lockFn =
      typeof activeRt?.withX11InputLock === "function"
        ? (fn, opts) => activeRt.withX11InputLock(fn, opts)
        : null;
    await x11DismissModalsAndDialogs(display, { withLock: lockFn, signal: null }).catch(() => {});
  }
  const cleanRes = await clearStaleComposerAttachmentsAndText(page, { forceReload }).catch(() => ({
    cleaned: false,
    state: null,
  }));
  if (forceReload || !cleanRes?.cleaned) {
    try {
      if (page) page._gemDirty = true;
    } catch {}
  }
  if (
    forceReload &&
    signal !== false &&
    page &&
    !isPageClosed(page) &&
    typeof page.goto === "function"
  ) {
    const curUrl = typeof page.url === "function" ? String(page.url() || "") : "";
    if (/^https?:\/\//i.test(curUrl)) {
      const origin = resolveAppOrigin(page, activeRt);
      const reloadUrl = cid ? `${origin}/app/${encodeURIComponent(cid)}` : `${origin}/app`;
      try {
        await awaitWithAbort(
          page.goto(reloadUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }),
          signal || null
        );
        page._gemDirty = false;
      } catch {}
    }
  }
  return cleanRes;
}

async function navigatePageIfNeeded(
  page,
  runtime,
  { cid = "", gemId = "", mode = "", forceNewChat = false, temporary = false, timeoutMs = 28_000, waitSelector = "", signal = null } = {}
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
  const preferAgentPath = Boolean(
    cid && (String(mode || "").trim().toLowerCase() === "task" || runtime?.isKnownTaskCid?.(cid))
  );
  let targetPath = "/app";
  if (cid) {
    targetPath = preferAgentPath
      ? `/agent/${encodeURIComponent(cid)}`
      : `/app/${encodeURIComponent(cid)}`;
  } else if (gemId) {
    targetPath = `/gem/${encodeURIComponent(gemId)}`;
  } else if (temporary) {
    targetPath = "/app?temporary-chat=true";
  }
  const targetUrl = `${origin}${targetPath}`;

  let needsGoto = false;
  if (cid) {
    const encodedCid = encodeURIComponent(cid);
    const onTargetCid =
      currentUrl.includes(`/app/${cid}`) ||
      currentUrl.includes(`/app/${encodedCid}`) ||
      currentUrl.includes(`/agent/${cid}`) ||
      currentUrl.includes(`/agent/${encodedCid}`);
    needsGoto = Boolean(page._gemDirty) || !onTargetCid;
  } else if (gemId) {
    needsGoto =
      Boolean(page._gemDirty) ||
      (!currentUrl.includes(`/gem/${gemId}`) && !currentUrl.includes(`/gem/${encodeURIComponent(gemId)}`));
  } else if (forceNewChat) {
    const ownerSwitched = Boolean(page._lastOwnerUserId && page._ownerUserId && page._lastOwnerUserId !== page._ownerUserId);
    const onTempUrl = /temporary-chat=true/i.test(currentUrl);
    needsGoto =
      Boolean(page._gemDirty) ||
      ownerSwitched ||
      !currentUrl.startsWith(`${origin}/app`) ||
      /\/(?:app|agent)\/[a-zA-Z0-9_-]+/.test(currentUrl) ||
      (temporary && !onTempUrl) ||
      (!temporary && onTempUrl);
    if (!needsGoto && typeof page.evaluate === "function") {
      // Even when URL is still /app, an interrupted or unfinished previous chat leaves active turns,
      // a Stop button, leftover attachment chips/.upload-error, unsent editor text, or open overlays on screen.
      const hasStaleChatDom = await awaitWithAbort(
        page
          .evaluate(() => {
            if (document.querySelector("user-query, model-response, response-container")) return true;
            const isVis = (el) => {
              if (!el) return false;
              const st = window.getComputedStyle(el);
              if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
              const r = el.getBoundingClientRect();
              return Boolean(r && r.width > 0 && r.height > 0);
            };
            const area = document.querySelector("input-area-v2, .input-area-container") || document;
            if (
              area.querySelector(
                'uploader-file-preview, .new-file-preview-file, [data-test-id="uploaded-file"], xap-deferred-image-loader, .file-preview, .upload-error, [data-test-id*="upload-error"]'
              )
            ) {
              return true;
            }
            const ed = area.querySelector(
              'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea'
            );
            if (ed) {
              const edTxt = String(ed.value !== undefined ? ed.value : ed.innerText || ed.textContent || "").trim();
              if (edTxt.length > 0) return true;
            }
            if (
              document.querySelector(
                '.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane [role="menu"], .cdk-overlay-pane [role="dialog"], mat-dialog-container, [role="dialog"]'
              )
            ) {
              const ov = Array.from(
                document.querySelectorAll(
                  '.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane [role="menu"], .cdk-overlay-pane [role="dialog"], mat-dialog-container, [role="dialog"]'
                )
              );
              if (ov.some(isVis)) return true;
            }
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
    needsGoto = Boolean(page._gemDirty) || !currentUrl.startsWith(origin);
  }

  if (needsGoto && typeof page.goto === "function") {
    // Fast SPA navigation when already on gemini.google.com (disabled in native X11 Chrome or when page is dirty)
    let spaNavigated = false;
    const isAlreadyOnGemini =
      !page._gemDirty &&
      !(page._lastOwnerUserId && page._ownerUserId && page._lastOwnerUserId !== page._ownerUserId) &&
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
            const link = Array.from(
              document.querySelectorAll('a[href*="/app/"], a[href*="/agent/"], [data-test-id="conversation"]')
            ).find((el) => {
              const href = String(el.getAttribute("href") || "");
              return href.includes(`/app/${targetCid}`) || href.includes(`/agent/${targetCid}`);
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
              const p = String(location.pathname || "");
              const onTarget = p.includes(`/app/${targetCid}`) || p.includes(`/agent/${targetCid}`);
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
      try {
        page._gemDirty = false;
      } catch {}
      if (signal?.aborted) {
        throw createAbortError(signal.reason || "USER_STOP");
      }
      let landedUrl = typeof page.url === "function" ? String(page.url() || "") : "";
      if (/\/sorry\//i.test(landedUrl)) {
        throw createRelayError(502, "PROXY_10808_ERROR", "The proxy exit triggered an upstream unusual-traffic check. Please check the proxy node.");
      }
      if (isGoogleAuthUrl(landedUrl)) {
        throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
      }
      // If navigating to /app/<cid> redirected to bare /app (or /agent/<cid>
      // redirected to bare /app|/agent), probe the alternate /agent/ or /app/
      // route once so Task threads living at /agent/<cid> always open cleanly.
      if (cid) {
        const encCid = encodeURIComponent(cid);
        const landedOnCid =
          landedUrl.includes(`/app/${cid}`) ||
          landedUrl.includes(`/app/${encCid}`) ||
          landedUrl.includes(`/agent/${cid}`) ||
          landedUrl.includes(`/agent/${encCid}`);
        if (!landedOnCid && /^https:\/\/[^/]+\/(?:u\/\d+\/)?(?:app|agent)\/?([?#]|$)/i.test(landedUrl)) {
          const altPath = preferAgentPath ? `/app/${encCid}` : `/agent/${encCid}`;
          await awaitWithAbort(
            page.goto(`${origin}${altPath}`, { waitUntil: "domcontentloaded", timeout: timeoutMs }),
            signal
          );
          landedUrl = typeof page.url === "function" ? String(page.url() || "") : "";
          if (/\/sorry\//i.test(landedUrl)) {
            throw createRelayError(502, "PROXY_10808_ERROR", "The proxy exit triggered an upstream unusual-traffic check. Please check the proxy node.");
          }
          if (isGoogleAuthUrl(landedUrl)) {
            throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
          }
        }
        if (landedUrl.includes(`/agent/${cid}`) || landedUrl.includes(`/agent/${encCid}`)) {
          runtime?.rememberTaskCid?.(cid);
        }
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
    generatedFiles: snap.generatedFiles?.length
      ? snap.generatedFiles
      : Array.isArray(base.generatedFiles)
        ? base.generatedFiles
        : [],
    canvases: snap.canvases?.length ? snap.canvases : base.canvases || [],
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

/**
 * Preceding user prompt for a model turn, read from the page DOM.
 * Re-normalization paths that have no prompt in scope (draft switch,
 * canvas sync, research cancel, elicitation dismiss) use this so a
 * synthesized canvas file keeps its requested format (e.g. .md)
 * instead of reverting to the PDF default on re-sync.
 */
export async function readPrecedingUserPromptFromPage(page, turnIndex) {
  if (!page || isPageClosed(page) || typeof page.evaluate !== "function") return "";
  try {
    const text = await page.evaluate((idx) => {
      const nodes = Array.from(
        document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
      );
      const isUser = (el) =>
        el.tagName.toLowerCase() === "user-query" ||
        String(el.getAttribute("data-role") || "").toLowerCase() === "user";
      let start;
      if (Number.isInteger(idx) && idx >= 0) {
        if (idx >= nodes.length) return "";
        start = idx - 1;
      } else {
        start = nodes.length - 1;
      }
      for (let i = start; i >= 0; i -= 1) {
        if (isUser(nodes[i])) return String(nodes[i].textContent || "").trim().slice(0, 4000);
      }
      return "";
    }, turnIndex);
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

export async function normalizeTurnWithGenUi(page, rawTurn, { runtime, userId, cid, turnIndex, resolveFrames = true, prompt = "" } = {}) {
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
    workingTurn = { ...workingTurn, canvases: resolvedCanvases };
  }
  let disallowedUserAttachmentUrlKeys = null;
  const hasBlobMedia =
    Array.isArray(workingTurn?.media) &&
    workingTurn.media.some((m) => String(m?.upstreamUrl || m?.url || m?.src || "").trim().startsWith("blob:"));
  if (
    resolveFrames &&
    page &&
    !isPageClosed(page) &&
    userId &&
    (Number(workingTurn?.unresolvedBlobMedia?.total || 0) > 0 || hasBlobMedia) &&
    !runtime?.isTempSession?.(cid)
  ) {
    try {
      const userUrls = await page
        .evaluate(() => {
          const urls = [];
          const userNodes = document.querySelectorAll("user-query, .user-query, [data-role='user']");
          for (const node of userNodes) {
            const mediaEls = node.querySelectorAll("img[src], video[src], audio[src], source[src]");
            for (const el of mediaEls) {
              const s = String(el.getAttribute("src") || el.currentSrc || "").trim();
              if (s && /^https?:\/\//i.test(s)) urls.push(s);
            }
          }
          return urls;
        })
        .catch(() => []);
      if (Array.isArray(userUrls) && userUrls.length > 0) {
        disallowedUserAttachmentUrlKeys = new Set();
        for (const u of userUrls) {
          const k = canonicalGoogleMediaUrlKey(u);
          if (k) disallowedUserAttachmentUrlKeys.add(k);
          runtime?.markKnownUserAttachmentUrl?.(u);
        }
      }
    } catch {}
    if (String(cid || "").trim()) {
      workingTurn = await captureUnresolvedBlobMediaFromPage(page, workingTurn, {
        runtime,
        userId: String(userId || ""),
        cid: String(cid || ""),
        turnIndex,
        disallowedUserAttachmentUrlKeys,
      });
    }
  }
  // No prompt in scope (draft switch / canvas sync / stop / dismiss
  // re-normalization): recover the preceding user prompt from the DOM
  // when canvases are present so synthesized file formats survive.
  const effectivePrompt =
    prompt ||
    (Array.isArray(workingTurn.canvases) && workingTurn.canvases.length > 0
      ? await readPrecedingUserPromptFromPage(page, turnIndex)
      : "");
  return normalizeExtractedTurn(workingTurn, {
    turnIndex,
    cid,
    slotId: runtime?.slotId || "",
    userId: String(userId || ""),
    runtime,
    prompt: effectivePrompt,
    ...(disallowedUserAttachmentUrlKeys ? { disallowedUserAttachmentUrlKeys } : {}),
  });
}

export function fingerprintRawTurn(rawTurn) {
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
  const med = Array.isArray(rawTurn.media)
    ? rawTurn.media
        .map((m) => `${m?.kind || ""}:${String(m?.upstreamUrl || m?.url || "").slice(-48)}`)
        .join(",")
    : "";
  const pend = Number(rawTurn.pendingMedia?.total) || 0;
  const unres = Number(rawTurn.unresolvedBlobMedia?.total) || 0;
  const gf = Array.isArray(rawTurn.generatedFiles)
    ? rawTurn.generatedFiles
        .map(
          (g) =>
            `${g?.filename || g?.name || ""}:${String(g?.upstreamUrl || g?.url || g?.href || "").slice(-48)}:${g?.extractionState || ""}`
        )
        .join(",")
    : "";
  const pendFile = Number(rawTurn.pendingMedia?.file) || 0;
  const unresFile = Number(rawTurn.unresolvedBlobMedia?.file) || 0;
  const cv = Array.isArray(rawTurn.canvases)
    ? rawTurn.canvases.map((c) => `${c.title || ""}:${String(c.content || "").length}`).join(",")
    : "";
  return `${md.length}:${md.slice(-48)}|${th.length}:${thTitle}:${thSteps}:${thActive}|${dAct}/${dTot}|${rp}|${ac}|ic=${ic}|${wu}|m=${med}|p=${pend}|u=${unres}|gf=${gf}|pf=${pendFile}|uf=${unresFile}|c=${cv}`;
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
  isTaskMode = false,
  onSnapshot = null,
  // Media-tool completion contract: when expectMediaKinds is non-empty the
  // loop holds settlement (bounded by mediaGraceMs / the loop deadline)
  // until matching media is extracted, instead of done with media=[].
  expectMediaKinds = [],
  mediaGraceMs = 0,
  observedMediaGraceMs = undefined,
  requestedTools = [],
  onDeadlineExtended = null,
  expectsFileHint = false,
  promptText = "",
}) {
  const loopStartedAt = Date.now();
  const baseTimeoutMs = Math.max(500, Number(timeoutMs) || DEFAULT_CHAT_TIMEOUT_MS);
  const safePollMs = Math.max(15, Number(pollIntervalMs) || MUTATION_FALLBACK_POLL_MS);
  const allowActivityDeadlineExtension = baseTimeoutMs >= DEFAULT_TASK_TIMEOUT_MS;
  const maxExtendedDeadline = loopStartedAt + Math.max(baseTimeoutMs, MAX_ACTIVE_TASK_EXTENDED_TIMEOUT_MS);
  let deadline = loopStartedAt + baseTimeoutMs;

  const extendDeadlineTo = (candidate) => {
    if (candidate > deadline) {
      deadline = Math.min(maxExtendedDeadline, candidate);
      try {
        onDeadlineExtended?.(deadline - Date.now() + 30_000);
      } catch {}
    }
  };
  const bumpDeadlineOnProgress = () => {
    if (!allowActivityDeadlineExtension) return;
    extendDeadlineTo(Date.now() + Math.min(baseTimeoutMs, 600_000));
  };

  let hasObservedActivity = !expectChange;
  let hasObservedOutput = false;
  // A visible Stop button means upstream accepted the send and is
  // working, even before any extractable text arrives. (isGenerating
  // alone has false positives — stuck spinner/aria-busy — so it does
  // not count.)
  let hasObservedAlive = false;
  let stableTicks = 0;
  let lastTurnIndex = activeRecord.turnIndex ?? 0;
  let lastTaskUiSig = "";
  let observedHasComputer = false;
  let observedTaskUi = false;
  let lastStepsCount = 0;
  let lastThinkingTitle = "";
  let lastNormalizedFp = null;
  let lastNormalizedCid = "";
  let lastNormalizedWasGenerating = null;
  let mediaWaitSince = null;
  let observedMediaWaitSince = null;
  let finishedEvidenceSince = null;
  let lastNormalizedHadUnresolvedBlob = false;
  const emittedPendingStages = new Set();

  while (!controller.signal.aborted) {
    const nowMs = Date.now();
    if (nowMs > deadline) {
      throw createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.");
    }
    if (stallTimeoutMs > 0 && !hasObservedOutput && !hasObservedAlive && nowMs - loopStartedAt >= stallTimeoutMs) {
      const stallErr = new Error("UPSTREAM_STREAM_STALL");
      stallErr.code = "UPSTREAM_STREAM_STALL";
      throw stallErr;
    }
    if (isPageClosed(page)) {
      throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page was closed. Please try again.");
    }

    const snap = await readSnapshot();
    if (snap?.hasStopButton || snap?.taskProgressBadge || snap?.hasComputer || snap?.remoteBrowserOpen) {
      hasObservedAlive = true;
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
          taskMeta: {
            hasComputerUse: Boolean(snap.hasComputer || snap.remoteBrowserOpen),
            planStatusText: snap.taskProgressBadge || "",
          },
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
      if (hasContent && (!expectChange || changedFromPrev || snap.isGenerating)) {
        hasObservedOutput = true;
      }
      const pendingStage = snap.hasPendingGenVideo
        ? ["generating_video", "Creating the video, please wait…"]
        : snap.hasPendingGenAudio
          ? ["generating_music", "Creating the music, please wait…"]
          : snap.hasPendingGenImage
            ? ["generating_image", "Drawing the image, please wait…"]
            : snap.hasPendingGenFile
              ? ["generating_file", "Creating the file, please wait…"]
              : null;
      if (pendingStage && !emittedPendingStages.has(pendingStage[0])) {
        emittedPendingStages.add(pendingStage[0]);
        tripletEmitter.emitEvent("status", { stage: pendingStage[0], message: pendingStage[1] });
      }

      if (snap.isGenerating || (expectChange ? changedFromPrev : hasContent)) {
        hasObservedActivity = true;
      }

      if (snap.rawTurn.deepResearchPlan?.status === "running") {
        extendDeadlineTo(loopStartedAt + DEFAULT_TASK_TIMEOUT_MS);
      }
      if (hasObservedActivity) {
        activeRecord.latestRawTurn = snap.rawTurn;
        if (Number.isInteger(snap.turnIndex) && snap.turnIndex >= 0) {
          lastTurnIndex = snap.turnIndex;
          activeRecord.turnIndex = lastTurnIndex;
        }

        const canSkipNormalize =
          !(snap.cid && snap.cid !== lastNormalizedCid) &&
          !lastNormalizedHadUnresolvedBlob &&
          !(Number(snap.rawTurn.unresolvedBlobMedia?.total) > 0) &&
          !(Number(snap.rawTurn.pendingMedia?.file) > 0) &&
          !snap.hasPendingGenMedia &&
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
              prompt: promptText,
            });
        if (!canSkipNormalize) {
          lastNormalizedCid = snap.cid || lastNormalizedCid;
          lastNormalizedFp = fp;
          lastNormalizedWasGenerating = Boolean(snap.isGenerating);
          lastNormalizedHadUnresolvedBlob =
            Number(normalized?.mediaStats?.droppedUnresolvedBlob || 0) > 0;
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
            hasPendingGenMedia: Boolean(
              snap.hasPendingGenMedia || snap.hasPendingGenImage ||
              Number(snap.rawTurn.pendingMedia?.total) > 0 ||
              Number(snap.rawTurn.unresolvedBlobMedia?.total) > 0 ||
              Number(normalized?.mediaStats?.droppedUnresolvedBlob || 0) > 0
            ),
            hasActiveGenerationSignal: Boolean(snap.hasActiveGenerationSignal),
            markdown: normalized?.markdown || snap.rawTurn.markdown || "",
            graceElapsedMs: mediaWaitSince ? Date.now() - mediaWaitSince : 0,
            graceMs: mediaGraceMs,
            awaitingConfirmation: Boolean(snap.awaitingConfirmation),
            upstreamFinished: Boolean(snap.hasActionBar && !snap.hasStopButton && !snap.hasActiveGenerationSignal),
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
            const mediaErr = createRelayError(
              504,
              "UPSTREAM_TIMEOUT",
              assessment.reason === "media_extraction_failed"
                ? "The media was generated upstream but could not be extracted. Please open the chat again or retry."
                : "The requested media did not finish generating upstream. Please retry."
            );
            if (assessment.reason === "media_extraction_failed") {
              // Upstream already generated it: retry must re-fetch /
              // re-extract from the existing cid, never resend the prompt.
              mediaErr.retryMode = "fetch";
              mediaErr.cid = tripletEmitter.getCid() || "";
              mediaErr.turnIndex = lastTurnIndex;
            } else {
              mediaErr.retryMode = "generate";
            }
            throw mediaErr;
          } else if (assessment.reason === "text_answer_without_media") {
            if (mediaWaitSince) {
              logMediaToolOutcome("media_completion_text_only", { tools: requestedTools });
            }
            mediaWaitSince = null;
          }
        }

        // Plain chat: Gemini may generate media from the prompt alone.
        // Hold settlement only on observed media evidence (pending card /
        // unresolved blob), bounded grace, never fail the turn.
        if (
          !(Array.isArray(expectMediaKinds) && expectMediaKinds.length > 0) &&
          !snap.awaitingConfirmation
        ) {
          const mediaNow = normalized?.media || activeRecord.latestTurn?.media || [];
          const observedKinds = [
            ...(snap.hasPendingGenImage || Number(snap.rawTurn.pendingMedia?.image) > 0 || Number(snap.rawTurn.unresolvedBlobMedia?.image) > 0 ? ["image"] : []),
            ...(snap.hasPendingGenVideo || Number(snap.rawTurn.pendingMedia?.video) > 0 || Number(snap.rawTurn.unresolvedBlobMedia?.video) > 0 ? ["video"] : []),
            ...(snap.hasPendingGenAudio || Number(snap.rawTurn.pendingMedia?.audio) > 0 || Number(snap.rawTurn.unresolvedBlobMedia?.audio) > 0 ? ["audio"] : []),
            ...(Number(snap.rawTurn.pendingMedia?.file) > 0 || Number(snap.rawTurn.unresolvedBlobMedia?.file) > 0 ? ["file"] : []),
            ...(Array.isArray(snap.rawTurn.media) ? snap.rawTurn.media.map((m) => String(m?.kind || "").toLowerCase()) : []),
          ];
          const assessment = assessObservedMediaWait({
            media: mediaNow,
            generatedFiles: normalized?.generatedFiles || activeRecord.latestTurn?.generatedFiles || [],
            pendingFileMedia: Number(snap.rawTurn.pendingMedia?.file) || 0,
            unresolvedFileMedia: Number(snap.rawTurn.unresolvedBlobMedia?.file) || 0,
            hasPendingGenMedia: Boolean(
              snap.hasPendingGenMedia ||
                snap.hasPendingGenImage ||
                Number(snap.rawTurn.pendingMedia?.total) > 0
            ),
            droppedUnresolvedBlob: Number(
              normalized?.mediaStats?.droppedUnresolvedBlob ??
                activeRecord.latestTurn?.mediaStats?.droppedUnresolvedBlob ??
                0
            ),
            unresolvedBlobMedia: Number(snap.rawTurn.unresolvedBlobMedia?.total) || 0,
            hasActiveGenerationSignal: Boolean(snap.hasActiveGenerationSignal),
            graceElapsedMs: observedMediaWaitSince ? Date.now() - observedMediaWaitSince : 0,
            graceMs: observedMediaGraceMs,
            observedKinds,
            awaitingConfirmation: Boolean(snap.awaitingConfirmation),
          });
          if (assessment.hold) {
            // Observed video/music/research is minute-scale like the
            // explicit tools: lift the plain-chat deadline once so the
            // 180s chat timeout cannot truncate generation mid-flight.
            if (observedKinds.some((k) => k === "video" || k === "audio")) {
              extendDeadlineTo(loopStartedAt + DEFAULT_TASK_TIMEOUT_MS);
            }
            if (assessment.reason === "observed_pending_media") observedMediaWaitSince = null;
            else if (!observedMediaWaitSince) observedMediaWaitSince = Date.now();
            mediaHold = true;
            hasObservedOutput = true;
          } else {
            if (assessment.reason === "observed_media_grace_expired" && observedMediaWaitSince) {
              console.log(
                "[slot-chat] observed_media_grace_expired",
                JSON.stringify({
                  pendingFile: Number(snap.rawTurn.pendingMedia?.file) || 0,
                  unresolvedFile: Number(snap.rawTurn.unresolvedBlobMedia?.file) || 0,
                  rawFileCount: Array.isArray(snap.rawTurn.generatedFiles)
                    ? snap.rawTurn.generatedFiles.length
                    : 0,
                  observedKinds,
                  graceElapsedMs: Date.now() - observedMediaWaitSince,
                })
              );
            }
            observedMediaWaitSince = null;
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
        const hasSuggestionChips = Boolean(
          (Array.isArray(snap.rawTurn.interactiveCards) &&
            snap.rawTurn.interactiveCards.some(
              (c) => c?.kind === "follow_up" && c?.nonBlocking && (c.actions || []).length > 0
            )) ||
            (Array.isArray(normalized?.interactiveCards) &&
              normalized.interactiveCards.some(
                (c) => c?.kind === "follow_up" && c?.nonBlocking && (c.actions || []).length > 0
              ))
        );
        const taskBadgeComplete = /^(?:complete|已完成|完成)$/i.test(String(snap.taskProgressBadge || "").trim());
        const taskRunning = Boolean(isTaskMode && !taskBadgeComplete);
        const finishedProbe = assessUpstreamFinished({
          hasObservedOutput,
          hasActionBar: Boolean(snap.hasActionBar),
          hasStopButton: Boolean(snap.hasStopButton),
          activeSpinnerCount: Number(snap.activeSpinnerCount) || 0,
          hasSubstantiveBody: snap.hasSubstantiveBody !== false,
          hasSuggestionChips,
          sustainedMs: finishedEvidenceSince ? Date.now() - finishedEvidenceSince : 0,
          tickHasChanges,
          expectMediaKinds,
          deepResearchRunning: snap.rawTurn.deepResearchPlan?.status === "running",
          awaitingConfirmation: Boolean(snap.awaitingConfirmation),
          taskRunning,
          remoteBrowserOpen: Boolean(snap.remoteBrowserOpen),
        });
        if (finishedProbe.evidence) {
          if (!finishedEvidenceSince) finishedEvidenceSince = Date.now();
        } else {
          finishedEvidenceSince = null;
        }
        const upstreamFinished = finishedProbe.finished &&
          (snap.hasStopButton !== undefined || !snap.hasActiveGenerationSignal || hasSuggestionChips);
        if (upstreamFinished && mediaHold && hasSuggestionChips && !(Array.isArray(expectMediaKinds) && expectMediaKinds.length > 0)) {
          // Plain-chat pending-file/media placeholder must not outlive
          // sustained post-completion UI (Docs link + suggestion chips).
          console.log("[slot-chat] settle_override_media_hold", JSON.stringify({ reason: finishedProbe.reason }));
          mediaHold = false;
        }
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
          prompt: promptText,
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
    // Generated-file chips can mount after text/action-bar settle; when the
    // turn references a downloadable/generated file (or code ran) and no
    // file was extracted yet, briefly poll for the chip/anchor.
    if (
      !controller.signal.aborted &&
      typeof page.evaluate === "function" &&
      !(Array.isArray(activeRecord.latestTurn?.generatedFiles) && activeRecord.latestTurn.generatedFiles.length > 0)
    ) {
      const latestMdForFile = String(activeRecord.latestTurn?.markdown || "");
      const latestStepsForFile = Array.isArray(activeRecord.latestTurn?.thinking?.steps)
        ? activeRecord.latestTurn.thinking.steps.map((st) => String(st?.label || st?.detail || st?.text || "")).join(" ")
        : "";
      const referencesFile =
        expectsFileHint ||
        promptOrReplySuggestsFile({ markdown: latestMdForFile, stepsText: latestStepsForFile });
      if (referencesFile) {
        const fileSettleStartedAt = Date.now();
        const fileSettleDeadline = fileSettleStartedAt + 8000;
        let foundFileChip = false;
        while (Date.now() < fileSettleDeadline && !controller.signal.aborted && !isPageClosed(page)) {
          const hasFileChip = await page
            .evaluate(
              ({ turnIdx, chipSelector }) => {
                const turns = Array.from(
                  document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
                );
                const modelTurns = turns.filter(
                  (t) =>
                    t.tagName.toLowerCase() === "model-response" ||
                    String(t.getAttribute("data-role") || "").toLowerCase() === "model"
                );
                const scope =
                  (Number.isInteger(turnIdx) && turns[turnIdx]) ||
                  modelTurns[modelTurns.length - 1] ||
                  document;
                if (scope.querySelector(chipSelector)) return true;
                // A finished Canvas chip is a downloadable document too;
                // a spinning one is still pending, keep waiting.
                const canvasChip = scope.querySelector("immersive-entry-chip, inline-preview");
                if (
                  canvasChip &&
                  !canvasChip.querySelector(
                    "mat-spinner, mat-progress-spinner, mat-progress-bar, [role='progressbar'], .spinner, [class*='spinner'], [aria-busy='true']"
                  )
                ) {
                  return true;
                }
                return false;
              },
              { turnIdx: lastTurnIndex, chipSelector: GENERATED_FILE_CHIP_SELECTOR }
            )
            .catch(() => false);
          if (hasFileChip) {
            foundFileChip = true;
            break;
          }
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 200);
            t.unref?.();
          });
        }
        if (!foundFileChip) {
          const stats = activeRecord.latestTurn?.generatedFileStats || {};
          console.warn(
            "[slot-chat] generated_file_missing_after_done",
            JSON.stringify({
              canvases: stats.canvases ?? activeRecord.latestTurn?.canvases?.length ?? 0,
              richCards: stats.richCards ?? activeRecord.latestTurn?.richCards?.length ?? 0,
              pendingFile: stats.pendingFile ?? 0,
              unresolvedFile: stats.unresolvedFile ?? 0,
              droppedNoName: stats.droppedNoName ?? 0,
              customTags: stats.customTags ?? [],
              documentCanvases: stats.documentCanvases ?? 0,
              shadowHosts: stats.shadowHosts ?? 0,
              clickOnlyCards: stats.clickOnlyCards ?? 0,
              settleWaitedMs: Date.now() - fileSettleStartedAt,
            })
          );
          void collectFileDomProbe(page, lastTurnIndex).catch(() => null);
        }
      }
    }
    const finalSnap = await readSnapshot().catch(() => null);
    if (finalSnap?.cid && !tripletEmitter.getCid()) {
      tripletEmitter.setCid(finalSnap.cid);
    }
    if (finalSnap?.found && finalSnap?.rawTurn) {
      activeRecord.latestRawTurn = finalSnap.rawTurn;
      if (Number.isInteger(finalSnap.turnIndex) && finalSnap.turnIndex >= 0) {
        lastTurnIndex = finalSnap.turnIndex;
        activeRecord.turnIndex = lastTurnIndex;
      }
      const norm = await normalizeTurnWithGenUi(page, finalSnap.rawTurn, {
        runtime,
        userId: tripletEmitter.getTriplet().userId,
        cid: tripletEmitter.getCid(),
        turnIndex: lastTurnIndex,
        resolveFrames: true,
        prompt: promptText,
      });
      if (norm) {
        if (
          Array.isArray(activeRecord.latestTurn?.media) &&
          activeRecord.latestTurn.media.length > 0 &&
          !(Array.isArray(norm.media) && norm.media.length > 0) &&
          Number(norm.mediaStats?.droppedUnresolvedBlob || 0) > 0
        ) {
          norm.media = activeRecord.latestTurn.media;
        }
        if (
          Array.isArray(activeRecord.latestTurn?.generatedFiles) &&
          activeRecord.latestTurn.generatedFiles.length > 0 &&
          !(Array.isArray(norm.generatedFiles) && norm.generatedFiles.length > 0)
        ) {
          norm.generatedFiles = activeRecord.latestTurn.generatedFiles;
        }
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

  // Auto-fetch generated/canvas files server-side as soon as the turn
  // returns (not only on click) into the 1-day cache.
  if (
    Array.isArray(resolvedTurn?.generatedFiles) &&
    resolvedTurn.generatedFiles.some((f) => f?.extractionState === "ready")
  ) {
    schedulePrefetchGeneratedFiles(runtime, {
      userId: tripletEmitter.getTriplet().userId,
      cid: tripletEmitter.getCid(),
      turns: [{ ...resolvedTurn, turnIndex: lastTurnIndex }],
    });
  }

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

export async function readModelTurnSnapshotFromPage(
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

      const rawTurnNodes = Array.from(
        document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
      );
      const allTurnNodes = rawTurnNodes.filter(
        (el) => !rawTurnNodes.some((other) => other !== el && el.contains(other))
      );
      const rawModelNodes = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
      const modelNodes = rawModelNodes.filter(
        (el) => !rawModelNodes.some((other) => other !== el && el.contains(other))
      );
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
          'button[data-test-id="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"], button[aria-label*="Cancel task" i], button[aria-label*="取消任务"], button.stop-button, button.stop-task-button'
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
                "generated-image, single-image, generated-video, generated-audio, music-card, generated-music, .generated-video, .video-card, .generated-audio, .music-card, .audio-player, .music-player"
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

      const deepQueryAll = (root, selector) => {
        const out = []; const seen = new Set(); const stack = [root];
        while (stack.length && out.length < 200) {
          const cur = stack.pop(); if (!cur || seen.has(cur)) continue; seen.add(cur);
          try { for (const el of cur.querySelectorAll?.(selector) || []) if (!out.includes(el)) out.push(el); } catch {}
          if (cur.shadowRoot) stack.push(cur.shadowRoot);
          for (const c of cur.children || []) stack.push(c);
        }
        return out;
      };
      let hasPendingGenImage = Boolean(
        targetEl &&
          deepQueryAll(targetEl, "generated-image, single-image").some((gi) => {
            const rect = gi.getBoundingClientRect();
            if (!rect || rect.width < 40 || rect.height < 40) return false;
            const cls = (gi.className || "").toString().toLowerCase();
            if (cls.includes("error") || cls.includes("failed") || gi.querySelector(".error-state, [data-error]")) {
              return false;
            }
            const img = gi.querySelector("img") || deepQueryAll(gi, "img")[0] || null;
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
          el.querySelector?.("a[download]")?.getAttribute?.("href"),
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
            targetEl.querySelectorAll("generated-video, single-video, .generated-video, .video-card, video")
          ).some(isPendingGenCard)
      );
      let hasPendingGenAudio = Boolean(
        targetEl &&
          Array.from(
            targetEl.querySelectorAll("generated-audio, music-card, generated-music, .generated-audio, .music-card, .audio-player, .music-player, audio")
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
      if (Number(rawTurn?.pendingMedia?.image) > 0) hasPendingGenImage = true;
      if (Number(rawTurn?.pendingMedia?.video) > 0) hasPendingGenVideo = true;
      if (Number(rawTurn?.pendingMedia?.audio) > 0) hasPendingGenAudio = true;
      if (extractedKinds.has("image")) hasPendingGenImage = false;
      if (extractedKinds.has("video")) hasPendingGenVideo = false;
      if (extractedKinds.has("audio") || extractedKinds.has("video")) hasPendingGenAudio = false;
      const hasPendingGenFile = Boolean(
        Number(rawTurn?.pendingMedia?.file) > 0 &&
          !(Array.isArray(rawTurn?.generatedFiles) && rawTurn.generatedFiles.some((f) => f?.extractionState === "ready"))
      );
      const hasPendingGenMedia = Boolean(
        hasPendingGenImage || hasPendingGenVideo || hasPendingGenAudio || hasPendingGenFile
      );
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

      const m = String(location.pathname || "").match(/\/(?:app|agent)\/([a-zA-Z0-9_-]+)/);

      // Fast, exact Task top-bar status extraction (check Google's exact remy-plan-pill & computer-use elements first!)
      const cleanTopLabel = (el) => {
        const clone = el.cloneNode(true);
        clone
          .querySelectorAll(
            "mat-icon, gem-icon, google-symbol, .material-symbols-outlined, .material-symbols-rounded, .material-symbols-sharp, .google-symbols, .google-material-icons, svg"
          )
          .forEach((n) => n.remove());
        return String(clone.textContent || el.textContent || "").trim().replace(/\s+/g, " ");
      };
      let taskProgressBadge = "";
      let hasComputer = Array.from(
        document.querySelectorAll(
          'button[data-test-id="remy-combined-metadata-button"], button[data-test-id="remy-computer-use-button"], button[data-test-id="remy-vm-command-execution-button"], computer-use-action-menu button, computer-use-panel, vnc-viewer'
        )
      ).some(isVis);
      const PLAN_BADGE_RE = /(\b(?:getting started|complete|\d+\s*\/\s*\d+\s*steps?)\b|正在开始|准备中|已完成|完成|第?\s*\d+\s*[/／]\s*\d+\s*步)/i;
      const PLAN_COMPLETE_RE = /^(?:complete|已完成|完成)$/i;
      const exactPlanPill = document.querySelector("remy-plan-pill button, remy-plan-pill, .remy-plan-pill");
      if (exactPlanPill && isVis(exactPlanPill)) {
        const pt = cleanTopLabel(exactPlanPill);
        if (pt && pt.length <= 48) taskProgressBadge = pt;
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
            const bm = txt.match(PLAN_BADGE_RE);
            if (bm) {
              taskProgressBadge = bm[1];
            }
          }
        }
      }
      const remoteBrowserOpen = Boolean(
        Array.from(
          document.querySelectorAll(
            'computer-use-panel, remy-computer-use-panel, vnc-viewer, [data-test-id*="remote-browser"], [aria-label*="Remote browser" i], [aria-label*="远程浏览器"], [aria-label*="遠端瀏覽器"]'
          )
        ).some(isVis) ||
          Array.from(document.querySelectorAll("aside, section")).find((el) => {
            if (!isVis(el) || el.getBoundingClientRect().width <= 240) return false;
            const t = String(el.textContent || "").trim().slice(0, 120);
            return (
              t.startsWith("Remote browser") ||
              t.includes("Preparing your computer") ||
              /远程浏览器|遠端瀏覽器|正在准备.*(?:计算机|电脑)/.test(t)
            );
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
      const taskBadgeComplete = Boolean(taskProgressBadge && PLAN_COMPLETE_RE.test(taskProgressBadge));
      const taskBadgeInProgress = Boolean(taskProgressBadge && !taskBadgeComplete);
      const thinkingStillActive = Boolean(
        rawTurn?.thinking?.isThinking &&
          !hasActionBar &&
          !String(rawTurn?.markdown || "").trim()
      );
      const taskActionBarReady = Boolean(
        hasActionBar &&
          !taskBadgeInProgress &&
          !remoteBrowserOpen &&
          (hasSubstantiveBody ||
            taskBadgeComplete ||
            Number(opts.elapsedMs) >= 22_000)
      );
      const taskModeAwaitingFinish = Boolean(
        isRealGemini &&
          opts.isTaskMode &&
          !awaitingConfirmation &&
          !hasErrorNotice &&
          !taskActionBarReady &&
          !taskBadgeComplete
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
        hasPendingGenFile,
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
    mode: rawMode = "chat",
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
    // Native-X11 slots: DOM mode check is best-effort here; the genuine
    // X11 click + pre-Enter gate in x11SubmitPromptOnPage is the hard
    // check, so a missed DOM search must not kill the send first.
    deferTaskToggleToX11 = false,
    runtime = null,
    signal = null,
    onTaskEvidence = null,
    taskToggleWaitMs = 8000,
  } = {}
) {
  if (!page || isPageClosed(page)) return { tools: {} };
  // Tier gate at the slot layer too: over-tier models coerce to Auto
  // (unknown tier never grants Carbon).
  const mode = normalizeChatMode(rawMode);
  const model = mode === "task"
    ? (coerceTaskModel(rawModel, accountTier) || coerceModelForTier(rawModel, accountTier))
    : coerceModelForTier(rawModel, accountTier);

  // 1. Temporary chat: engage AND verify before typing. Fail closed —
  // a temporary prompt must never leak into permanent Google history.
  if (temporary && !cid) {
    const readTempState = () =>
      page
        .evaluate(() => {
          const btn = document.querySelector(
            'button[data-test-id="temp-chat-button"], button[data-test-id="temporary-chat-button"]'
          );
          return Boolean(
            /temporary-chat=true/i.test(String(location.href || "")) ||
              document.querySelector(
                '[data-test-id*="temp-chat-exit"], [data-temporary-chat="true"], .temporary-chat-banner'
              ) ||
              (btn &&
                (btn.getAttribute("aria-pressed") === "true" ||
                  btn.getAttribute("data-active") === "true"))
          );
        })
        .catch(() => false);
    let tempActive = await readTempState();
    if (tempActive) {
      // URL may claim temporary while the toggle is still off (SPA did
      // not engage it): click the toggle too when present and unpressed.
      await page
        .evaluate(() => {
          const btn = document.querySelector(
            'button[data-test-id="temp-chat-button"], button[data-test-id="temporary-chat-button"]'
          );
          if (btn && btn.getAttribute("aria-pressed") === "false") btn.click();
        })
        .catch(() => {});
    }
    if (!tempActive) {
      await page
        .evaluate(() => {
          const btn = document.querySelector(
            'button[data-test-id="temp-chat-button"], button[data-test-id="temporary-chat-button"], button[aria-label*="Temporary chat" i], button[aria-label*="临时对话"], a[href*="temporary-chat=true"]'
          );
          if (btn && btn.getAttribute("aria-pressed") !== "true" && btn.getAttribute("data-active") !== "true") {
            btn.click();
          }
        })
        .catch(() => {});
      for (let i = 0; i < 10 && !tempActive; i += 1) {
        await page.waitForTimeout?.(150).catch(() => {});
        tempActive = await readTempState();
      }
    }
    if (!tempActive && typeof page.goto === "function") {
      const cur = String(page.url?.() || "");
      if (/^https?:\/\//i.test(cur)) {
        const origin = new URL(cur).origin;
        await page
          .goto(`${origin}/app?temporary-chat=true`, { waitUntil: "domcontentloaded", timeout: 28_000 })
          .catch(() => {});
        for (let i = 0; i < 10 && !tempActive; i += 1) {
          await page.waitForTimeout?.(150).catch(() => {});
          tempActive = await readTempState();
        }
      }
    }
    if (!tempActive) {
      throw createRelayError(
        502,
        "UPSTREAM_BUSY",
        "Temporary chat could not be verified upstream, so the message was not sent. Please retry."
      );
    }
  }

  // Helper: ensure the Chat/Task mode tab is genuinely selected on a new
  // conversation. Chat keeps the legacy best-effort behaviour; Task is
  // strict — absent/unverifiable tab fails fast and never degrades to Chat.
  const ensureComposerMode = async (targetMode) => {
    const target = normalizeChatMode(targetMode);
    if (cid) return; // existing conversation keeps its upstream mode
    const readAndClick = (click) =>
      page
        .evaluate(inspectComposerModeInPage, { targetMode: target, click: Boolean(click) })
        .catch(() => ({
          found: false,
          active: false,
          disabled: false,
          chatFound: false,
          upgradeFound: false,
          isHydratedZeroState: false,
          composerControls: [],
        }));

    const reportEvidence = (ev) => { try { onTaskEvidence?.(ev); } catch {} };
    // X11 slots defer Task activation to genuine X11 pointer clicks under
    // the X11 focus lock (after X11 model selection); only do a non-mutating
    // read here so we never waste 1s on untrusted DOM clicks.
    if (deferTaskToggleToX11 && target === "task") {
      const probe = await readAndClick(false);
      if (probe?.active) reportEvidence({ available: true });
      return probe;
    }
    let state = await readAndClick(true);
    // Wait properly for late hydration: up to ~8s on DOM slots.
    if (!state?.found && !state?.disabled) {
      const polls = Math.max(0, Math.round((Number(taskToggleWaitMs) || 0) / 250));
      for (let w = 0; w < polls && !state?.found && !state?.disabled; w += 1) {
        if (signal?.aborted) break;
        await page.waitForTimeout?.(250).catch(() => {});
        state = await readAndClick(true);
      }
    }
    // One /app reload + retry before failing (DOM slots only; an X11
    // reload would fight the genuine-click path).
    if (target === "task" && !state?.found && !state?.disabled && !deferTaskToggleToX11 &&
        typeof page.goto === "function" && /gemini\.google\.com/i.test(String(page.url?.() || "")) &&
        !signal?.aborted) {
      try {
        const origin = new URL(String(page.url())).origin;
        await page.goto(`${origin}/app`, { waitUntil: "domcontentloaded", timeout: 28_000 }).catch(() => {});
        for (let w = 0; w < 16 && !state?.found && !state?.disabled; w += 1) {
          if (signal?.aborted) break;
          await page.waitForTimeout?.(250).catch(() => {});
          state = await readAndClick(true);
        }
      } catch {}
    }
    if (state?.active) {
      if (target === "task") reportEvidence({ available: true });
      return state;
    }
    if (state?.clicked) {
      for (let i = 0; i < 12; i += 1) {
        await page.waitForTimeout?.(150).catch(() => {});
        state = await readAndClick(false);
        if (state?.active) {
          if (target === "task") reportEvidence({ available: true });
          return state;
        }
      }
    }
    if (target === "task") {
      // Locator fallback for late-hydrated/shadow toggles, scoped to visible
      // composer/main controls with digit-aware ligature prefix (e.g. robot_2).
      if (typeof page.locator === "function" && !state?.disabled) {
        try {
          const btnLoc = page
            .locator("main, input-area-v2")
            .locator(
              'button:visible, [role="tab"]:visible, [role="radio"]:visible, [role="option"]:visible, [role="switch"]:visible, mat-chip-option:visible, label:visible'
            )
            .filter({
              hasText:
                /^\s*(?:[a-z0-9_]+\s*)*(Task|Tasks|Task mode|Agent|Agent mode|任务|任务模式|任務|任務模式|智能体|智能体模式|智慧體|智慧體模式)(?:\s*(?:New|Beta|Preview|Labs|新|测试版|測試版|实验|實驗|预览|預覽))?\s*$/i,
            })
            .first();
          if (await btnLoc.isVisible({ timeout: 1200 }).catch(() => false)) {
            await btnLoc.click({ timeout: 2500 });
            state = { ...state, found: true, clicked: true };
            for (let i = 0; i < 12; i += 1) {
              await page.waitForTimeout?.(150).catch(() => {});
              state = await readAndClick(false);
              if (state?.active) { reportEvidence({ available: true }); return state; }
            }
          }
        } catch {}
      }
      const chatOnly = Boolean(state?.chatFound && !state?.found) || Boolean(state?.upgradeFound && !state?.found);

      // Stages 2-4 authentic Task activation waterfall for non-X11 DOM slots
      // (skipped immediately if an affirmative Chat-only or disabled pill was seen).
      const sidenavControls = [];
      let plusMenuItems = [];
      let settingsMenuItems = [];
      let taskSettingsOff = false;

      if (!state?.found && !state?.disabled && !chatOnly) {
        // Stage 2: Collapsed sidenav drawer top Agent/Task entry
        try {
          const openedNav = await page
            .evaluate(() => {
              const nav = document.querySelector("bard-sidenav, side-navigation-v2, mat-sidenav");
              const collapsed =
                !nav ||
                (() => {
                  const st = window.getComputedStyle(nav);
                  const r = nav.getBoundingClientRect();
                  return st.display === "none" || st.visibility === "hidden" || r.width < 120 || r.height < 40;
                })();
              if (!collapsed) return false;
              const btn = document.querySelector(
                '[data-test-id="side-nav-menu-button"], button[aria-label*="Main menu" i], button[aria-label*="主菜单"]'
              );
              if (!btn) return false;
              btn.click();
              return true;
            })
            .catch(() => false);
          if (openedNav) {
            await page.waitForTimeout?.(350).catch(() => {});
            const s2 = await readAndClick(true);
            if (Array.isArray(s2?.composerControls)) sidenavControls.push(...s2.composerControls.slice(0, 15));
            if (s2?.active) {
              reportEvidence({ available: true });
              return { ...s2, activationKind: s2.isAgentPath ? "agent_route" : "toggle" };
            }
            if (s2?.clicked) {
              for (let i = 0; i < 12; i += 1) {
                await page.waitForTimeout?.(150).catch(() => {});
                const s2After = await readAndClick(false);
                if (s2After?.active) {
                  reportEvidence({ available: true });
                  return { ...s2After, activationKind: s2After.isAgentPath ? "agent_route" : "toggle" };
                }
              }
            }
            await page.keyboard?.press?.("Escape").catch(() => {});
            await page.waitForTimeout?.(150).catch(() => {});
          }
        } catch {}

        // Stage 3: '+' ("Upload & tools") menu Task/Agent item
        try {
          const clickedPlus = await page
            .evaluate((sel) => {
              const isVis = (el) => {
                if (!el) return false;
                const st = window.getComputedStyle(el);
                if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
                const r = el.getBoundingClientRect();
                return Boolean(r && r.width >= 2 && r.height >= 2);
              };
              const btn = Array.from(document.querySelectorAll(sel)).find(isVis);
              if (!btn) return false;
              btn.click();
              return true;
            }, X11_PLUS_BUTTON_SELECTOR)
            .catch(() => false);
          if (clickedPlus) {
            await page.waitForTimeout?.(400).catch(() => {});
            const scan = await page.evaluate(FIND_OVERLAY_TASK_ITEM_FN, { click: true }).catch(() => ({
              found: false,
              clicked: false,
              items: [],
            }));
            if (Array.isArray(scan?.items)) plusMenuItems = scan.items;
            if (scan?.clicked) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              for (let i = 0; i < 9; i += 1) {
                await page.waitForTimeout?.(200).catch(() => {});
                const chipSt = await page.evaluate(INSPECT_TASK_COMPANION_CHIP_FN).catch(() => ({
                  hasChip: false,
                  hasTaskPlaceholder: false,
                }));
                const togAfter = await readAndClick(false);
                if (togAfter?.active || chipSt.hasChip || chipSt.hasTaskPlaceholder) {
                  reportEvidence({ available: true });
                  return {
                    ...togAfter,
                    found: true,
                    active: true,
                    activationKind: togAfter?.active ? (togAfter.isAgentPath ? "agent_route" : "toggle") : "tool_chip",
                  };
                }
              }
            } else {
              await page.keyboard?.press?.("Escape").catch(() => {});
              await page.waitForTimeout?.(150).catch(() => {});
            }
          }

          // Stage 3b: check `gem-mode-menu` for a Task/Agent item if `+` menu had none
          const clickedModeBtn = await page
            .evaluate(() => {
              const btn = document.querySelector('[data-test-id="bard-mode-menu-button"]');
              if (!btn) return false;
              const st = window.getComputedStyle(btn);
              const r = btn.getBoundingClientRect();
              if (st.display === "none" || st.visibility === "hidden" || r.width < 2 || r.height < 2) return false;
              btn.click();
              return true;
            })
            .catch(() => false);
          if (clickedModeBtn) {
            await page.waitForTimeout?.(350).catch(() => {});
            const modeScan = await page
              .evaluate(FIND_OVERLAY_TASK_ITEM_FN, {
                click: true,
                selector:
                  '[data-test-id="gem-mode-menu"] [role="menuitem"], [data-test-id="gem-mode-menu"] [role="menuitemradio"], [data-test-id="gem-mode-menu"] gem-menu-item, .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container gem-menu-item',
              })
              .catch(() => ({ found: false, clicked: false, items: [] }));
            if (modeScan?.clicked) {
              await page.keyboard?.press?.("Escape").catch(() => {});
              for (let i = 0; i < 9; i += 1) {
                await page.waitForTimeout?.(200).catch(() => {});
                const chipSt = await page.evaluate(INSPECT_TASK_COMPANION_CHIP_FN).catch(() => ({
                  hasChip: false,
                  hasTaskPlaceholder: false,
                }));
                const togAfter = await readAndClick(false);
                if (togAfter?.active || chipSt.hasChip || chipSt.hasTaskPlaceholder) {
                  reportEvidence({ available: true });
                  return {
                    ...togAfter,
                    found: true,
                    active: true,
                    activationKind: togAfter?.active ? (togAfter.isAgentPath ? "agent_route" : "toggle") : "tool_chip",
                  };
                }
              }
            } else {
              await page.keyboard?.press?.("Escape").catch(() => {});
              await page.waitForTimeout?.(150).catch(() => {});
            }
          }
        } catch {}

        // Stage 4: Read-only Settings -> Task settings verification for unified Chat+Task cohort
        try {
          const modelTxt = await page.evaluate(READ_MODEL_MENU_TEXT_FN).catch(() => state?.currentModelText || "");
          const modelStillAuto = /(?:^|\b)auto(?:\b|$)|自动|自動/i.test(String(modelTxt || "").trim());
          if (!modelStillAuto) {
            const cached = runtime?.cachedGoogleProfile?.unifiedTaskMode;
            const now = Date.now();
            if (cached && cached.verified === true && now - (Number(cached.checkedAt) || 0) < 4 * 60 * 60 * 1000) {
              if (cached.enabled === true) {
                reportEvidence({ available: true });
                return { ...state, found: true, active: true, activationKind: "unified_verified" };
              }
              taskSettingsOff = true;
            } else {
              const clickedSettings = await page
                .evaluate(() => {
                  const isVis = (el) => {
                    if (!el) return false;
                    const st = window.getComputedStyle(el);
                    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
                    const r = el.getBoundingClientRect();
                    return Boolean(r && r.width >= 2 && r.height >= 2);
                  };
                  const btn = Array.from(
                    document.querySelectorAll(
                      '[data-test-id="settings-and-help-button"], button[aria-label*="Settings" i], button[aria-label*="设置"], button[aria-label*="設定"]'
                    )
                  ).find(isVis);
                  if (!btn) return false;
                  btn.click();
                  return true;
                })
                .catch(() => false);
              if (clickedSettings) {
                await page.waitForTimeout?.(400).catch(() => {});
                const settingsScan = await page.evaluate(FIND_SETTINGS_TASK_ITEM_FN, { click: true }).catch(() => ({
                  found: false,
                  clicked: false,
                  items: [],
                }));
                if (Array.isArray(settingsScan?.items)) settingsMenuItems = settingsScan.items;
                if (settingsScan?.clicked) {
                  await page.waitForTimeout?.(450).catch(() => {});
                  const panelRes = await page.evaluate(INSPECT_TASK_SETTINGS_PANEL_FN).catch(() => ({
                    found: false,
                    enabled: null,
                  }));
                  await page.keyboard?.press?.("Escape").catch(() => {});
                  await page.waitForTimeout?.(120).catch(() => {});
                  if (panelRes?.found && panelRes.enabled === true) {
                    if (runtime && typeof runtime === "object") {
                      if (!runtime.cachedGoogleProfile || typeof runtime.cachedGoogleProfile !== "object") {
                        runtime.cachedGoogleProfile = {};
                      }
                      runtime.cachedGoogleProfile.unifiedTaskMode = {
                        verified: true,
                        enabled: true,
                        checkedAt: Date.now(),
                      };
                    }
                    reportEvidence({ available: true });
                    return { ...state, found: true, active: true, activationKind: "unified_verified" };
                  }
                  if (panelRes?.found && panelRes.enabled === false) {
                    if (runtime && typeof runtime === "object") {
                      if (!runtime.cachedGoogleProfile || typeof runtime.cachedGoogleProfile !== "object") {
                        runtime.cachedGoogleProfile = {};
                      }
                      runtime.cachedGoogleProfile.unifiedTaskMode = {
                        verified: true,
                        enabled: false,
                        checkedAt: Date.now(),
                      };
                    }
                    taskSettingsOff = true;
                  }
                } else {
                  await page.keyboard?.press?.("Escape").catch(() => {});
                  await page.waitForTimeout?.(120).catch(() => {});
                }
              }
            }
          }
        } catch {}
      }

      if (!taskSettingsOff && runtime && typeof runtime === "object") {
        runtime.lastTaskToggleDiag = {
          url: String(page.url?.() || ""),
          currentModelText: String(state?.currentModelText || ""),
          composerControls: Array.isArray(state?.composerControls) ? state.composerControls : [],
          sidenavControls,
          plusMenuItems,
          settingsMenuItems,
          at: Date.now(),
        };
      }

      const zeroStateUnavailable =
        !taskSettingsOff && Boolean(state?.isHydratedZeroState) && !state?.found && !state?.disabled && !chatOnly;
      if (chatOnly) {
        reportEvidence({
          available: false,
          conclusive: true,
        });
      } else if (zeroStateUnavailable) {
        try {
          console.info("[task] zero_state_controls", {
            currentModelText: String(state?.currentModelText || ""),
            controls: Array.isArray(state?.composerControls) ? state.composerControls.slice(0, 25) : [],
          });
        } catch {}
      }
      const reason = taskSettingsOff
        ? "task_settings_off"
        : state?.disabled
          ? "task_toggle_disabled"
          : chatOnly
            ? "task_toggle_chat_only"
            : zeroStateUnavailable
              ? "zero_state_no_mode_toggle"
              : state?.clicked
                ? "task_toggle_clicked_not_active"
                : "task_toggle_missing";
      const message = taskSettingsOff
        ? "Task mode is turned off in this Google account's Gemini Task settings upstream, so nothing was sent."
        : state?.disabled
          ? "Task is greyed out upstream for this model or account, so the message was not sent. Please switch to Chat or try another model."
          : chatOnly
            ? "Task mode is not available on this account upstream, so the message was not sent as a chat. Please switch to Chat."
            : zeroStateUnavailable
              ? "Couldn't find Gemini's Chat/Task switch on the page yet, so nothing was sent. Please retry."
              : state?.clicked
                ? "Gemini's Task switch was clicked but did not stay active, so the message was not sent. Please retry."
                : "Couldn't switch Gemini to Task, so nothing was sent. Please retry.";
      try {
        console.info("[task] toggle_unverified", {
          reason,
          found: Boolean(state?.found),
          disabled: Boolean(state?.disabled),
          clicked: Boolean(state?.clicked),
          chatFound: Boolean(state?.chatFound),
          isHydratedZeroState: Boolean(state?.isHydratedZeroState),
          url: String(page.url?.() || "").slice(0, 120),
        });
      } catch {}
      const err = new Error(message);
      err.code = "TASK_TOGGLE_UNVERIFIED";
      err.status = 502;
      err.reason = reason;
      err.showRetry = !(taskSettingsOff || state?.disabled || chatOnly);
      err.taskToggle = state;
      throw err;
    }
    // Chat fallback locator (legacy best-effort).
    if (typeof page.locator === "function") {
      try {
        const btnLoc = page
          .locator("main, input-area-v2")
          .locator(
            'button:visible, [role="tab"]:visible, [role="radio"]:visible, [role="option"]:visible, [role="switch"]:visible, mat-chip-option:visible, label:visible'
          )
          .filter({
            hasText:
              /^\s*(?:[a-z0-9_]+\s*)*(Chat|Chat mode|对话|对话模式|對話|對話模式|聊天)(?:\s*(?:New|Beta|Preview|Labs|新|测试版|測試版|实验|實驗|预览|預覽))?\s*$/i,
          })
          .first();
        if (await btnLoc.isVisible({ timeout: 1200 }).catch(() => false)) {
          await btnLoc.click({ timeout: 2500 });
          await page.waitForTimeout?.(200).catch(() => {});
        }
      } catch {}
    }
    return state;
  };

  // 3. Model & Thinking level (idempotent: skip clicking if already selected; always close overlays)
  // Task: model FIRST — upstream may grey out Task while Auto is the
  // selected model, so searching for the switch before picking a Task
  // model (Helium/Neon/Carbon) misses it. Thinking menu never opens
  // in Task. Chat keeps mode-first legacy order.
  const applyModelAndThinking = async () => {
  const cleanModel = skipModelSwitch ? "" : String(model || "").trim();
  // Upstream author: NEVER open thinking-level menu in Task mode (it
  // flips composer back to Chat).
  const cleanThinking = mode === "task" ? "" : normalizeThinkingLevel(thinkingLevel);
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
                (w === "helium" && /helium|hydrogen/.test(currentTriggerText)) ||
                (w === "neon" && currentTriggerText.includes("neon")) ||
                (w === "carbon" && currentTriggerText.includes("carbon")));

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
                  return id === w || t.includes(w) || (w === "helium" && t.includes("hydrogen"));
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
                (wantedThinking === "balanced" && !/\b(low|high|minimal)\b|低|高|极简|快速|深度/i.test(curTxt));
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
    if (switchRes?.changedModel && mode !== "task") {
      // Re-verify mode toggle stayed pressed ONLY if we actually switched models
      await ensureComposerMode(mode);
    }
  }
  };

  let taskToggleState = null;
  if (mode === "task") {
    await applyModelAndThinking();
    taskToggleState = await ensureComposerMode(mode);
  } else {
    await ensureComposerMode(mode);
    await applyModelAndThinking();
  }

  // 4. Tools: deactivate stale tools, enable each requested tool and VERIFY
  // its specific chip (or checked menu entry). Any requested tool that cannot
  // be verified throws instead of silently sending as plain chat.
  const normTools = (Array.isArray(tools) ? tools : []).filter((t) => VALID_CHAT_TOOLS.includes(t));
  const preservedTools = (Array.isArray(preserveTools) ? preserveTools : []).filter((t) =>
    VALID_CHAT_TOOLS.includes(t)
  );
  const toolSpecs = [...VALID_CHAT_TOOLS, ...STALE_ONLY_TOOL_IDS].map((id) => ({
    id,
    words: [...(TOOL_LABEL_MATCHERS[id] || [id])],
    chipWords: [...(TOOL_CHIP_SPECS[id]?.chipWords || [])],
    chipPhrases: [...(TOOL_CHIP_SPECS[id]?.chipPhrases || [])],
  }));
  const toolResults = {};

  // Shared in-page helpers, serialized into each evaluate below.
  // In-page tool helpers are inlined into each evaluate below (no eval()).

  if (reconcileTools) {
    // 4a. Remove stale tools that were not requested (previous turn/user).
    const staleRes = await page
      .evaluate(
        async ({ specs, keep }) => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVis = (el) => {
      if (!el) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
      const r = el.getBoundingClientRect();
      return r.width >= 2 && r.height >= 2;
    };
    const inTurnOrNav = (el) => Boolean(el.closest?.(
      "model-response, user-query, [data-role='model'], [data-role='user'], bard-sidenav, side-navigation-v2, mat-sidenav, nav"
    ));
    const composerRoot = () =>
      document.querySelector("input-area-v2, .input-area-container, form") ||
      document.querySelector("rich-textarea")?.closest("div.input-area, div[class*='input']") ||
      document.body;
    const isChecked = (el) => Boolean(el) && (
      el.getAttribute("aria-checked") === "true" ||
      el.getAttribute("aria-pressed") === "true" ||
      el.getAttribute("data-active") === "true" ||
      el.querySelector?.('[aria-checked="true"]') !== null && el.querySelector?.('[aria-checked="true"]') !== undefined
    );
    const directToggle = (id) => {
      const el = document.querySelector('button[data-tool="' + id + '"], [data-test-id="tool-' + id + '"]');
      return el && !inTurnOrNav(el) ? el : null;
    };
    const deselectButton = (spec) => {
      const root = composerRoot();
      return Array.from(root.querySelectorAll("button")).filter((b) => isVis(b) && !inTurnOrNav(b)).find((b) => {
        const aria = String(b.getAttribute("aria-label") || "").toLowerCase();
        if (!/(deselect|remove|取消选择|移除)/.test(aria)) return false;
        return spec.chipWords.some((w) => aria.includes(w.toLowerCase()));
      }) || null;
    };
    const chipActive = (spec) => {
      if (isChecked(directToggle(spec.id))) return true;
      if (deselectButton(spec)) return true;
      const root = composerRoot();
      const chipLabel = Array.from(root.querySelectorAll("input-companion-chip, .input-companion-chip"))
        .filter((c) => isVis(c) && !inTurnOrNav(c))
        .some((c) => {
          const txt = String(c.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
          return spec.chipPhrases.some((p) => txt === p.toLowerCase() || txt.startsWith(p.toLowerCase() + " "));
        });
      if (chipLabel) return true;
      // The aspect-ratio companion only exists while the image tool is on.
      if (spec.id === "image_gen") {
        return Array.from(root.querySelectorAll("button")).some((b) =>
          isVis(b) && !inTurnOrNav(b) &&
          /aspect ratio|画幅比例|画幅/i.test(String(b.getAttribute("aria-label") || "") + " " + String(b.textContent || ""))
        );
      }
      return false;
    };
    const plusButton = () => document.querySelector(
      'button[aria-label="Upload & tools"], button[aria-label*="Upload & tools" i], ' +
      'button[aria-label*="Open upload" i], button[aria-label*="Add files" i], button[aria-label*="Attach" i], ' +
      'button[aria-label*="上传和工具"], button[aria-label*="上传与工具"], button[aria-label*="添加"], ' +
      'button[aria-label*="上传"], button[data-test-id="tools-menu-button"]'
    );
    const closeOverlay = async (wait) => {
      const backdrop = document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
      if (backdrop) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await wait(80);
        const still = document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
        if (still) { still.click(); await wait(80); }
      }
    };
    const findMenuItem = (spec, excludeWords) => {
      const items = Array.from(document.querySelectorAll(
        '[role="menuitemcheckbox"], [role="menuitem"], gem-menu-item, button[data-tool]'
      )).filter((el) => isVis(el) && !inTurnOrNav(el));
      let best = null;
      let bestScore = 0;
      for (const el of items) {
        const attr = String(el.getAttribute("data-tool") || "").toLowerCase();
        const txt = String(el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        const aria = String(el.getAttribute("aria-label") || "").trim().toLowerCase();
        if (attr === spec.id) return el;
        const hay = txt || aria;
        if (!hay) continue;
        if (excludeWords.some((w) => hay.includes(w))) continue;
        let score = 0;
        for (const w of spec.words) {
          const word = w.toLowerCase();
          if (hay === word) score = Math.max(score, 3);
          else if (hay.startsWith(word)) score = Math.max(score, 2);
          else if (hay.includes(word)) score = Math.max(score, 1);
        }
        if (score > bestScore) { bestScore = score; best = el; }
      }
      return best;
    };
          const removed = [];
          const stillActive = [];
          for (const spec of specs) {
            if (keep.includes(spec.id)) continue;
            if (!chipActive(spec)) continue;
            const btn = deselectButton(spec) || (isChecked(directToggle(spec.id)) ? directToggle(spec.id) : null);
            if (btn) {
              btn.click();
              await wait(220);
            }
            if (chipActive(spec)) stillActive.push(spec.id);
            else removed.push(spec.id);
          }
          return { removed, stillActive };
        },
        { specs: toolSpecs, keep: [...normTools, ...preservedTools] }
      )
      .catch(() => ({ removed: [], stillActive: [] }));
    for (const id of staleRes?.removed || []) {
      logMediaToolOutcome("tool_deactivation", { tool: id, ok: true, via: "dom" });
    }
    if ((staleRes?.stillActive || []).length > 0) {
      const staleId = staleRes.stillActive[0];
      logMediaToolOutcome("tool_deactivation", { tool: staleId, ok: false, via: "dom" });
      throw createRelayError(
        502,
        "UPSTREAM_BUSY",
        `A stale ${staleId} tool is still active upstream and could not be removed; the message was not sent. Please retry.`
      );
    }
  }

  const activateToolDom = async (toolId) => {
    const spec = toolSpecs.find((s) => s.id === toolId);
    return page
      .evaluate(
        async ({ spec, excludeWords }) => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVis = (el) => {
      if (!el) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
      const r = el.getBoundingClientRect();
      return r.width >= 2 && r.height >= 2;
    };
    const inTurnOrNav = (el) => Boolean(el.closest?.(
      "model-response, user-query, [data-role='model'], [data-role='user'], bard-sidenav, side-navigation-v2, mat-sidenav, nav"
    ));
    const composerRoot = () =>
      document.querySelector("input-area-v2, .input-area-container, form") ||
      document.querySelector("rich-textarea")?.closest("div.input-area, div[class*='input']") ||
      document.body;
    const isChecked = (el) => Boolean(el) && (
      el.getAttribute("aria-checked") === "true" ||
      el.getAttribute("aria-pressed") === "true" ||
      el.getAttribute("data-active") === "true" ||
      el.querySelector?.('[aria-checked="true"]') !== null && el.querySelector?.('[aria-checked="true"]') !== undefined
    );
    const directToggle = (id) => {
      const el = document.querySelector('button[data-tool="' + id + '"], [data-test-id="tool-' + id + '"]');
      return el && !inTurnOrNav(el) ? el : null;
    };
    const deselectButton = (spec) => {
      const root = composerRoot();
      return Array.from(root.querySelectorAll("button")).filter((b) => isVis(b) && !inTurnOrNav(b)).find((b) => {
        const aria = String(b.getAttribute("aria-label") || "").toLowerCase();
        if (!/(deselect|remove|取消选择|移除)/.test(aria)) return false;
        return spec.chipWords.some((w) => aria.includes(w.toLowerCase()));
      }) || null;
    };
    const chipActive = (spec) => {
      if (isChecked(directToggle(spec.id))) return true;
      if (deselectButton(spec)) return true;
      const root = composerRoot();
      const chipLabel = Array.from(root.querySelectorAll("input-companion-chip, .input-companion-chip"))
        .filter((c) => isVis(c) && !inTurnOrNav(c))
        .some((c) => {
          const txt = String(c.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
          return spec.chipPhrases.some((p) => txt === p.toLowerCase() || txt.startsWith(p.toLowerCase() + " "));
        });
      if (chipLabel) return true;
      // The aspect-ratio companion only exists while the image tool is on.
      if (spec.id === "image_gen") {
        return Array.from(root.querySelectorAll("button")).some((b) =>
          isVis(b) && !inTurnOrNav(b) &&
          /aspect ratio|画幅比例|画幅/i.test(String(b.getAttribute("aria-label") || "") + " " + String(b.textContent || ""))
        );
      }
      return false;
    };
    const plusButton = () => document.querySelector(
      'button[aria-label="Upload & tools"], button[aria-label*="Upload & tools" i], ' +
      'button[aria-label*="Open upload" i], button[aria-label*="Add files" i], button[aria-label*="Attach" i], ' +
      'button[aria-label*="上传和工具"], button[aria-label*="上传与工具"], button[aria-label*="添加"], ' +
      'button[aria-label*="上传"], button[data-test-id="tools-menu-button"]'
    );
    const closeOverlay = async (wait) => {
      const backdrop = document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
      if (backdrop) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await wait(80);
        const still = document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
        if (still) { still.click(); await wait(80); }
      }
    };
    const findMenuItem = (spec, excludeWords) => {
      const items = Array.from(document.querySelectorAll(
        '[role="menuitemcheckbox"], [role="menuitem"], gem-menu-item, button[data-tool]'
      )).filter((el) => isVis(el) && !inTurnOrNav(el));
      let best = null;
      let bestScore = 0;
      for (const el of items) {
        const attr = String(el.getAttribute("data-tool") || "").toLowerCase();
        const txt = String(el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        const aria = String(el.getAttribute("aria-label") || "").trim().toLowerCase();
        if (attr === spec.id) return el;
        const hay = txt || aria;
        if (!hay) continue;
        if (excludeWords.some((w) => hay.includes(w))) continue;
        let score = 0;
        for (const w of spec.words) {
          const word = w.toLowerCase();
          if (hay === word) score = Math.max(score, 3);
          else if (hay.startsWith(word)) score = Math.max(score, 2);
          else if (hay.includes(word)) score = Math.max(score, 1);
        }
        if (score > bestScore) { bestScore = score; best = el; }
      }
      return best;
    };
          if (chipActive(spec)) return { ok: true, via: "already_active" };
          const direct = directToggle(spec.id);
          if (direct) {
            direct.click();
            for (let i = 0; i < 8; i += 1) {
              await wait(150);
              if (chipActive(spec)) return { ok: true, via: "direct_toggle" };
            }
            return { ok: false, reason: "tool_not_verified" };
          }
          const plus = plusButton();
          if (!plus) return { ok: false, reason: "tools_button_not_found" };
          plus.click();
          let item = null;
          for (let i = 0; i < 7; i += 1) {
            await wait(120);
            item = findMenuItem(spec, excludeWords);
            if (item) break;
          }
          if (!item) {
            const moreTools = Array.from(document.querySelectorAll('[role="menuitem"], gem-menu-item, button')).find(
              (el) => /more tools|更多工具/i.test(el.textContent || "")
            );
            if (moreTools) {
              moreTools.click();
              for (let i = 0; i < 6; i += 1) {
                await wait(120);
                item = findMenuItem(spec, excludeWords);
                if (item) break;
              }
            }
          }
          if (!item) {
            await closeOverlay(wait);
            return { ok: false, reason: "tool_item_not_found" };
          }
          if (!isChecked(item)) item.click();
          for (let i = 0; i < 10; i += 1) {
            await wait(150);
            if (chipActive(spec)) {
              await closeOverlay(wait);
              return { ok: true, via: "menu_chip" };
            }
          }
          // Some tools show no chip; a checked menu entry is proof enough.
          const recheck = findMenuItem(spec, excludeWords);
          if (recheck && isChecked(recheck)) {
            await closeOverlay(wait);
            return { ok: true, via: "menu_checked" };
          }
          await closeOverlay(wait);
          return { ok: false, reason: "tool_not_verified" };
        },
        { spec, excludeWords: [...TOOL_MENU_EXCLUDE_WORDS] }
      )
      .catch((err) => ({ ok: false, reason: `evaluate_failed:${String(err?.message || err).slice(0, 80)}` }));
  };

  const verifyToolsDom = async (toolIds) => {
    if (toolIds.length === 0) return [];
    const specs = toolSpecs.filter((s) => toolIds.includes(s.id));
    const missing = await page
      .evaluate(
        async ({ specs, excludeWords }) => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVis = (el) => {
      if (!el) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
      const r = el.getBoundingClientRect();
      return r.width >= 2 && r.height >= 2;
    };
    const inTurnOrNav = (el) => Boolean(el.closest?.(
      "model-response, user-query, [data-role='model'], [data-role='user'], bard-sidenav, side-navigation-v2, mat-sidenav, nav"
    ));
    const composerRoot = () =>
      document.querySelector("input-area-v2, .input-area-container, form") ||
      document.querySelector("rich-textarea")?.closest("div.input-area, div[class*='input']") ||
      document.body;
    const isChecked = (el) => Boolean(el) && (
      el.getAttribute("aria-checked") === "true" ||
      el.getAttribute("aria-pressed") === "true" ||
      el.getAttribute("data-active") === "true" ||
      el.querySelector?.('[aria-checked="true"]') !== null && el.querySelector?.('[aria-checked="true"]') !== undefined
    );
    const directToggle = (id) => {
      const el = document.querySelector('button[data-tool="' + id + '"], [data-test-id="tool-' + id + '"]');
      return el && !inTurnOrNav(el) ? el : null;
    };
    const deselectButton = (spec) => {
      const root = composerRoot();
      return Array.from(root.querySelectorAll("button")).filter((b) => isVis(b) && !inTurnOrNav(b)).find((b) => {
        const aria = String(b.getAttribute("aria-label") || "").toLowerCase();
        if (!/(deselect|remove|取消选择|移除)/.test(aria)) return false;
        return spec.chipWords.some((w) => aria.includes(w.toLowerCase()));
      }) || null;
    };
    const chipActive = (spec) => {
      if (isChecked(directToggle(spec.id))) return true;
      if (deselectButton(spec)) return true;
      const root = composerRoot();
      const chipLabel = Array.from(root.querySelectorAll("input-companion-chip, .input-companion-chip"))
        .filter((c) => isVis(c) && !inTurnOrNav(c))
        .some((c) => {
          const txt = String(c.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
          return spec.chipPhrases.some((p) => txt === p.toLowerCase() || txt.startsWith(p.toLowerCase() + " "));
        });
      if (chipLabel) return true;
      // The aspect-ratio companion only exists while the image tool is on.
      if (spec.id === "image_gen") {
        return Array.from(root.querySelectorAll("button")).some((b) =>
          isVis(b) && !inTurnOrNav(b) &&
          /aspect ratio|画幅比例|画幅/i.test(String(b.getAttribute("aria-label") || "") + " " + String(b.textContent || ""))
        );
      }
      return false;
    };
    const plusButton = () => document.querySelector(
      'button[aria-label="Upload & tools"], button[aria-label*="Upload & tools" i], ' +
      'button[aria-label*="Open upload" i], button[aria-label*="Add files" i], button[aria-label*="Attach" i], ' +
      'button[aria-label*="上传和工具"], button[aria-label*="上传与工具"], button[aria-label*="添加"], ' +
      'button[aria-label*="上传"], button[data-test-id="tools-menu-button"]'
    );
    const closeOverlay = async (wait) => {
      const backdrop = document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
      if (backdrop) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await wait(80);
        const still = document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
        if (still) { still.click(); await wait(80); }
      }
    };
    const findMenuItem = (spec, excludeWords) => {
      const items = Array.from(document.querySelectorAll(
        '[role="menuitemcheckbox"], [role="menuitem"], gem-menu-item, button[data-tool]'
      )).filter((el) => isVis(el) && !inTurnOrNav(el));
      let best = null;
      let bestScore = 0;
      for (const el of items) {
        const attr = String(el.getAttribute("data-tool") || "").toLowerCase();
        const txt = String(el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        const aria = String(el.getAttribute("aria-label") || "").trim().toLowerCase();
        if (attr === spec.id) return el;
        const hay = txt || aria;
        if (!hay) continue;
        if (excludeWords.some((w) => hay.includes(w))) continue;
        let score = 0;
        for (const w of spec.words) {
          const word = w.toLowerCase();
          if (hay === word) score = Math.max(score, 3);
          else if (hay.startsWith(word)) score = Math.max(score, 2);
          else if (hay.includes(word)) score = Math.max(score, 1);
        }
        if (score > bestScore) { bestScore = score; best = el; }
      }
      return best;
    };
          const missingIds = specs.filter((s) => !chipActive(s)).map((s) => s.id);
          if (missingIds.length === 0) return [];
          // Fall back to checked menu entries for chip-less tools.
          const plus = plusButton();
          if (!plus) return missingIds;
          plus.click();
          await wait(300);
          const stillMissing = [];
          for (const spec of specs.filter((s) => missingIds.includes(s.id))) {
            const item = findMenuItem(spec, excludeWords);
            if (!item || !isChecked(item)) stillMissing.push(spec.id);
          }
          await closeOverlay(wait);
          return stillMissing;
        },
        { specs, excludeWords: [...TOOL_MENU_EXCLUDE_WORDS] }
      )
      .catch(() => [...toolIds]);
    return Array.isArray(missing) ? missing : [...toolIds];
  };

  for (const toolId of normTools) {
    let res = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      res = await activateToolDom(toolId);
      logMediaToolOutcome("tool_activation", {
        tool: toolId,
        ok: Boolean(res?.ok),
        via: res?.via || undefined,
        reason: res?.reason || undefined,
        attempt,
      });
      if (res?.ok) break;
    }
    toolResults[toolId] = res;
    if (!res?.ok) {
      throw createRelayError(
        502,
        "UPSTREAM_BUSY",
        `Could not enable the requested ${toolId} tool upstream (${res?.reason || "unknown"}); the message was not sent as plain chat. Please retry.`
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
          "UPSTREAM_BUSY",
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

  return { tools: toolResults, taskToggle: taskToggleState };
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
        throw createRelayError(502, "UPSTREAM_BUSY", "Could not find the upstream chat input box");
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
          "UPSTREAM_BUSY",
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
        "UPSTREAM_BUSY",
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
    throw createRelayError(502, "UPSTREAM_BUSY", filled?.error || "The upstream input box is unavailable");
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
    const multiLoc = page.locator('input[type="file"][multiple]').first();
    if ((await multiLoc.count().catch(() => 0)) > 0) {
      await multiLoc.setInputFiles(filePayloads);
      attached = true;
    } else {
      const inputLoc = page.locator('input[type="file"]').first();
      if ((await inputLoc.count().catch(() => 0)) > 0) {
        if (filePayloads.length > 1) {
          const enabledMulti = await inputLoc
            .evaluate((el) => {
              try {
                el.multiple = true;
              } catch {}
              return Boolean(el.multiple);
            })
            .catch(() => false);
          if (enabledMulti) {
            await inputLoc.setInputFiles(filePayloads);
          } else {
            for (const f of filePayloads) {
              await inputLoc.setInputFiles([f]);
            }
          }
        } else {
          await inputLoc.setInputFiles(filePayloads);
        }
        attached = true;
      }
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
    mode: rawMode = "chat",
    model: rawModel = "",
    thinkingLevel: rawThinkingLevel = "balanced",
    tools: rawTools = [],
    uploads: rawUploads = [],
    stagedFiles: rawStagedFiles = [],
    gemId = null,
    temporary = false,
    tempId = "",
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

  const mode = normalizeChatMode(rawMode);
  const accountTier =
    typeof runtime?.getAccountTier === "function"
      ? runtime.getAccountTier()
      : runtime?.lastHealth?.googleTier || "";
  // Task cannot run on Auto: coerce to the highest task-allowed tier model,
  // or reject outright on tiers with none (Free) — never degrade to chat.
  let model = coerceModelForTier(rawModel, accountTier);
  if (mode === "task") {
    const taskModel = coerceTaskModel(rawModel, accountTier);
    if (!taskModel) {
      throw createRelayError(
        403,
        "FORBIDDEN",
        "Task mode needs a Helium, Neon, or Carbon model, which this account tier does not include.",
      );
    }
    model = taskModel;
  }

  const rawThinkingStr = String(rawThinkingLevel ?? "").trim();
  const thinkingLevel = rawThinkingStr ? normalizeThinkingLevel(rawThinkingStr) : "";
  if (rawThinkingStr && !thinkingLevel) {
    throw createRelayError(
      400,
      "FORBIDDEN",
      `Unsupported thinking level (allowed: ${VALID_THINKING_LEVELS.join(" / ")})`
    );
  }

  // Canvas removed: reject explicitly, never strip it and bare-send.
  const rawToolList = Array.isArray(rawTools) ? rawTools : typeof rawTools === "string" && rawTools.trim() ? [rawTools] : [];
  if (rawToolList.some((t) => REMOVED_TOOL_ALIASES.includes(String(t ?? "").trim().toLowerCase()))) {
    throw createRelayError(400, "FORBIDDEN", "The Canvas tool has been removed. Please send without it.");
  }
  const normalizedTools = normalizeRpcTools(rawTools).filter((t) => VALID_CHAT_TOOLS.includes(t));
  if (mode === "task" && normalizedTools.some((t) => MEDIA_GEN_TOOLS.includes(t))) {
    throw createRelayError(
      400,
      "FORBIDDEN",
      "Image, video, and music tools are not available in Task mode. Switch to Chat to use them.",
    );
  }
  const normalizedUploads = normalizeUploadList(rawUploads);
  const validStagedFiles = Array.isArray(rawStagedFiles)
    ? rawStagedFiles.filter((f) => f && Buffer.isBuffer(f.buffer) && f.buffer.length > 0)
    : [];
  const promptText = String(prompt ?? "");
  if (!promptText.trim() && normalizedUploads.length === 0) {
    throw createRelayError(400, "FORBIDDEN", "Please enter a message or attach a streaming upload file");
  }

  const rawInitialCid = normalizeCid(cid);
  // temp_<uuid> is a client handle, never an upstream cid.
  const initialCid = /^temp[_-]/i.test(rawInitialCid) ? "" : rawInitialCid;
  const cleanTempId =
    String(tempId || "").trim() || (/^temp[_-]/i.test(rawInitialCid) ? rawInitialCid : "");
  const cleanGemId = gemId ? String(gemId).trim() : "";
  const isTemporary =
    Boolean(temporary) || Boolean(cleanTempId) ||
    Boolean(initialCid && runtime?.isTempSession?.(initialCid));
  if (mode === "task" && isTemporary) {
    throw createRelayError(400, "FORBIDDEN", "Task mode is not available in temporary chats.");
  }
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
  if (useRpcUploadPath && !tlsOptions && (normalizedTools.length > 0 || isTemporary || mode === "task")) {
    logMediaToolOutcome("rpc_tool_request_rejected", { tools: normalizedTools, temporary: isTemporary });
    throw createRelayError(
      400,
      "UNSUPPORTED_FILE",
      normalizedTools.length > 0
        ? `The requested tool (${normalizedTools.join(", ")}) cannot be applied to this attachment upload, so the message was not sent as plain chat. Please re-upload the attachment (smaller files attach in-page) and retry.`
        : mode === "task"
          ? "Task mode cannot be applied to this attachment upload, so the message was not sent as plain chat. Please re-upload the attachment (smaller files attach in-page) and retry."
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
  if (isTemporary && cleanTempId) {
    runtime.markTempSession?.(cleanTempId);
  }

  const heartbeat = startSseHeartbeat(emit, {
    intervalMs: heartbeatIntervalMs,
    signal: controller.signal,
  });

  // timeoutMs from the route is a floor for long-running tools (see
  // resolveChatToolTiming); undefined keeps the per-tool defaults.
  const toolTiming = resolveChatToolTiming({ tools: normalizedTools, timeoutMs, model, mode });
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
      async (execRuntime = runtime, taskControls = null) => {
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
            neon: "797f3d0293f288ad",
          };
          const normModelKey = normalizeModelId(model);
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
            mode,
            temporary: isTemporary && !initialCid,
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
          // user model choices (Helium / Neon).
          const effectivePageModel = mode === "task" ? model : !requestedModelLower ? "auto" : model;

          const nativeX11Display = /gemini\.google\.com/i.test(String(page.url?.() || ""))
            ? String(activeRt.nativeX11Display || "").trim()
            : "";

          if (nativeX11Display && typeof page.waitForTimeout === "function") {
            await page.waitForTimeout(1200).catch(() => {});
          }

          // Pre-turn self-healing: if the page is flagged dirty OR still holds
          // leftover attachment chips / upload errors from an earlier failed
          // turn, sanitize in-page and force a clean reload if anything remains.
          const preAttachState =
            typeof page.evaluate === "function"
              ? await page.evaluate(READ_ATTACHMENT_STATE_FN, []).catch(() => null)
              : null;
          if (
            Boolean(page._gemDirty) ||
            Boolean(preAttachState && (preAttachState.chipCount > 0 || preAttachState.errorChips > 0))
          ) {
            const cleaned = await clearStaleComposerAttachmentsAndText(page).catch(() => ({
              cleaned: false,
              state: null,
            }));
            const stillDirty =
              Boolean(page._gemDirty) ||
              !cleaned?.cleaned ||
              Boolean(cleaned?.state && (cleaned.state.chipCount > 0 || cleaned.state.errorChips > 0));
            if (stillDirty && typeof page.goto === "function") {
              const curUrl = typeof page.url === "function" ? String(page.url() || "") : "";
              if (/^https?:\/\//i.test(curUrl)) {
                const origin = resolveAppOrigin(page, activeRt);
                const preferAgent = Boolean(
                  initialCid && (mode === "task" || activeRt?.isKnownTaskCid?.(initialCid))
                );
                const healUrl = initialCid
                  ? `${origin}/${preferAgent ? "agent" : "app"}/${encodeURIComponent(initialCid)}`
                  : `${origin}/app`;
                await awaitWithAbort(
                  page.goto(healUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }),
                  controller.signal
                );
                try {
                  page._gemDirty = false;
                } catch {}
              }
            } else {
              try {
                page._gemDirty = false;
              } catch {}
            }
          }

          // Mark dirty right before touching composer/attachments; cleared only
          // when the turn completes cleanly after the streaming loop.
          try {
            page._gemDirty = true;
          } catch {}

          const hasImageGenTool = normalizedTools.includes("image_gen");
          // Thinking level must be applied in X11 too, including resetting
          // back to balanced (previously balanced was skipped, so a prior
          // fast/deep selection stuck upstream forever).
          const needsComposerDomConfig =
            !nativeX11Display || isTemporary || mode === "task" || (Boolean(thinkingLevel) && mode !== "task");

          // Always reconcile the composer: in X11 mode tools are enabled and
          // verified with real clicks inside x11SubmitPromptOnPage (after
          // attachments), while DOM config handles mode/temporary/thinking;
          // otherwise DOM config activates + verifies tools and removes
          // stale ones. Skipping this entirely let stale chips hijack plain
          // messages and tool failures degrade silently.
          const configureComposerForSend = () =>
            configurePageComposer(page, {
              cid: initialCid,
              mode,
              model: effectivePageModel,
              accountTier,
              thinkingLevel: needsComposerDomConfig ? thinkingLevel : "",
              tools: nativeX11Display ? [] : normalizedTools,
              preserveTools: nativeX11Display ? normalizedTools : [],
              reconcileTools: !nativeX11Display,
              temporary: isTemporary,
              imageAspectRatio: nativeX11Display ? "" : imageAspectRatio,
              imageFormat: nativeX11Display ? "" : imageFormat,
              // On X11 slots, model switching + Task toggle both run via genuine
              // X11 pointer clicks under withX11InputLock (model-first -> Task)
              // instead of untrusted DOM .click() calls.
              skipModelSwitch: Boolean(nativeX11Display),
              deferTaskToggleToX11: Boolean(nativeX11Display),
              runtime: activeRt,
              signal: controller.signal,
              onTaskEvidence: (ev) => activeRt._applyTaskEvidence?.(ev),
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
                  mode,
                  model: effectivePageModel,
              accountTier,
                  thinkingLevel: "",
                  tools: normalizedTools,
                  temporary: false,
                  imageAspectRatio,
                  imageFormat,
                  skipModelSwitch: mode !== "task",
                  signal: controller.signal,
                  onTaskEvidence: (ev) => activeRt._applyTaskEvidence?.(ev),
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
              .evaluate(() => {
                const modelCount = document.querySelectorAll("model-response, [data-role='model']").length;
                const standalone = Array.from(document.querySelectorAll("response-container")).filter(
                  (rc) =>
                    !rc.closest("model-response, [data-role='model']") &&
                    Boolean(rc.querySelector("spark-thinking-steps, model-thoughts, thinking-overlay, message-content, .markdown"))
                ).length;
                return Math.max(modelCount, standalone);
              })
              .catch(() => null);
            if (beforeModelCount === null && initialCid) {
              // Undercounting (0) would misread historical Turn N as the
              // new reply; fail fast instead of entering the loop blind.
              throw createRelayError(
                504,
                "UPSTREAM_TIMEOUT",
                "The upstream conversation did not finish loading. Please retry."
              );
            }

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
              mode,
              stage: attempt > 1 ? "retrying" : "streaming",
              message:
                attempt > 1 ? "Retrying — the upstream model channel is not responding; resending automatically…" : "Generating reply…",
            });

            const streamStartedAt = Date.now();
            // Re-verify Task toggle right before submit (attach/model
            // flows can flip it); strict, never silent Chat.
            if (mode === "task" && !initialCid && !nativeX11Display) {
              await configureComposerForSend();
            }
            let x11Submitted = null;
            let x11PromptStillInComposer = false;
            if (nativeX11Display) {
              const KNOWN_X11_MODE_IDS = {
                auto: "1d44b34bcaa1c04d",
                neon: "797f3d0293f288ad",
              };
              const normEffectiveKey = normalizeModelId(effectivePageModel);
              const matchedMetaEntry = Array.isArray(activeRt.lastModels?.models)
                ? activeRt.lastModels.models.find(
                    (m) =>
                      String(m?.id || "").toLowerCase() === normEffectiveKey ||
                      String(m?.triggerLabel || "").toLowerCase() === normEffectiveKey
                  )
                : null;
              const modelMeta = normEffectiveKey
                ? {
                    id: normEffectiveKey,
                    modeId: String(matchedMetaEntry?.modeId || KNOWN_X11_MODE_IDS[normEffectiveKey] || "").trim(),
                    title: String(matchedMetaEntry?.title || matchedMetaEntry?.label || "").trim(),
                    subtitle: String(matchedMetaEntry?.subtitle || matchedMetaEntry?.description || "").trim(),
                  }
                : null;
              const x11SubmitArgs = {
                display: nativeX11Display,
                promptText,
                mode,
                model: effectivePageModel,
                modelMeta,
                runtime: activeRt,
                accountTier,
                tools: normalizedTools,
                imageAspectRatio: hasImageGenTool ? imageAspectRatio : "",
                imageFormat: hasImageGenTool ? imageFormat : "",
                withLock: (fn, opts) => activeRt.withX11InputLock(fn, opts),
                signal: controller.signal,
                attachmentCount: validStagedFiles.length,
                expectTaskToggle: mode === "task" && !initialCid,
                onTaskEvidence: (ev) => activeRt._applyTaskEvidence?.(ev),
              };
              try {
                const submitRes = await x11SubmitPromptOnPage(page, x11SubmitArgs);
                x11Submitted = submitRes?.submitted !== false;
                if (mode === "task" && x11Submitted) activeRt._applyTaskEvidence?.({ available: true });
                x11PromptStillInComposer = submitRes?.promptStillInComposer === true;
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
                  mode,
                  model: effectivePageModel,
                  accountTier,
                  thinkingLevel: "",
                  tools: normalizedTools,
                  temporary: false,
                  imageAspectRatio,
                  imageFormat,
                  skipModelSwitch: true,
                  signal: controller.signal,
                  onTaskEvidence: (ev) => activeRt._applyTaskEvidence?.(ev),
                });
                const retrySubmitRes = await x11SubmitPromptOnPage(page, { ...x11SubmitArgs, tools: undefined });
                x11Submitted = retrySubmitRes?.submitted !== false;
                x11PromptStillInComposer = retrySubmitRes?.promptStillInComposer === true;
              }
            } else {
              await submitPromptOnPage(page, promptText, {
                attachmentCount: validStagedFiles.length,
              });
            }

            // Pre-stream setup (navigation/attach) must not starve the
            // stream budget: reset the outer deadline from loop start.
            taskControls?.extendTimeout?.(effectiveTimeoutMs + 30_000);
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
                onDeadlineExtended: (remainingMs) => taskControls?.extendTimeout?.(remainingMs),
                // Stall detection everywhere on a real Gemini page,
                // attachments included (fail fast, never auto-resend with
                // attachments: maxSubmitAttempts stays 1 there). The short
                // 12s window applies only when the prompt is provably still
                // in the composer (send never happened); an unconfirmed
                // submit whose prompt left the composer keeps the full
                // window — it may be generating behind a slow handshake.
                stallTimeoutMs: isGeminiPage
                  ? x11Submitted === false && x11PromptStillInComposer
                    ? toolTiming.stallTimeoutMs > 0
                      ? Math.min(toolTiming.stallTimeoutMs, 12_000)
                      : 12_000
                    : toolTiming.stallTimeoutMs
                  : 0,
                expectChange: false,
                isTaskMode: mode === "task",
                stableTicksRequired: mode === "task" ? 4 : 2,
                expectMediaKinds: toolTiming.mediaKinds,
                mediaGraceMs: toolTiming.mediaGraceMs,
                requestedTools: normalizedTools,
                expectsFileHint: promptOrReplySuggestsFile({ prompt: promptText }),
                promptText,
                readSnapshot: () =>
                  readModelTurnSnapshotFromPage(page, {
                    targetMode: "latest",
                    beforeModelCount,
                    isTaskMode: mode === "task",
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
                  `The Google upstream ${modelTag} model channel did not respond in time. Click retry, or try another model.`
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

          if (!isTemporary && resolvedCid && loopRes?.turn && activeRecord.latestRawTurn) {
            const mediaList = Array.isArray(loopRes.turn.media) ? loopRes.turn.media : [];
            const rawMediaList = Array.isArray(activeRecord.latestRawTurn.media)
              ? activeRecord.latestRawTurn.media
              : [];
            const rawHasBlob = rawMediaList.some((m) =>
              String(m?.upstreamUrl || m?.url || m?.src || "").trim().startsWith("blob:")
            );
            const hasLateCidOrUncapturedBlob =
              mediaList.some((m) => {
                const su = String(m?.streamUrl || "");
                const match = su.match(/\/api\/gemini\/media\/([^/?#]+)/);
                if (match) {
                  try {
                    const p = verifyMediaToken(decodeURIComponent(match[1]), {
                      store: activeRt?.configStore || activeRt?.store,
                    });
                    if (String(p?.c || "") !== String(resolvedCid).replace(/^c_/, "")) return true;
                  } catch {
                    return true;
                  }
                }
                return rawHasBlob && !m?.assetId;
              }) || (rawHasBlob && mediaList.length === 0);
            if (hasLateCidOrUncapturedBlob) {
              const reNorm = await normalizeTurnWithGenUi(page, activeRecord.latestRawTurn, {
                runtime: activeRt,
                userId,
                cid: resolvedCid,
                turnIndex: activeRecord.turnIndex,
                resolveFrames: true,
                prompt: promptText,
              }).catch(() => null);
              if (reNorm && (Array.isArray(reNorm.media) && reNorm.media.length > 0)) {
                loopRes.turn = {
                  ...loopRes.turn,
                  media: reNorm.media,
                };
                activeRecord.latestTurn = loopRes.turn;
              }
            }
          }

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
              mode,
              model,
              taskMeta: {
                mode,
                model,
                hasComputerUse: Boolean(loopRes.hasComputer),
              },
            },
          });

          // Clean post-loop completion: page is no longer dirty from unsubmitted state.
          try {
            page._gemDirty = false;
          } catch {}

          return {
            ok: true,
            cid: resolvedCid,
            requestId,
            stopped: loopRes.stopped,
            hasComputer: Boolean(loopRes.hasComputer),
            mode,
            model,
            taskMeta: { mode, model, hasComputerUse: Boolean(loopRes.hasComputer) },
            turn: donePayload?.turn || loopRes.turn,
            meta: {
              ...(donePayload?.meta || tracker.getSnapshot().meta),
              mutationWakeups: loopRes.mutationWakeups,
              hasMutationBridge: Boolean(observerHandle?.hasRealBridge),
            },
          };
        } catch (pageErr) {
          // Mandatory self-healing on any attach / Task toggle / tool / submit failure:
          // dismiss stray X11 dialogs/overlays, clear stale composer chips/text, and
          // keep page._gemDirty = true so the next request reloads cleanly.
          try {
            const errDisplay =
              activeRt._forceX11DismissForTest || /gemini\.google\.com/i.test(String(page.url?.() || ""))
                ? String(activeRt.nativeX11Display || "").trim()
                : "";
            if (errDisplay) {
              const dismissFn =
                typeof activeRt._x11DismissModals === "function"
                  ? activeRt._x11DismissModals
                  : x11DismissModalsAndDialogs;
              await dismissFn(errDisplay, {
                withLock:
                  typeof activeRt.withX11InputLock === "function"
                    ? (fn, opts) => activeRt.withX11InputLock(fn, opts)
                    : null,
              });
            }
            await clearStaleComposerAttachmentsAndText(page, { forceReload: true });
          } catch {}
          try {
            page._gemDirty = true;
          } catch {}
          throw pageErr;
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

    // Kill any orphaned polling loop before the page is recycled.
    if (!controller.signal.aborted) {
      try {
        controller.abort("STREAM_CLEANUP");
      } catch {}
    }
    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
      ...(normalizedErr.reason ? { reason: normalizedErr.reason } : {}),
      ...(typeof normalizedErr.showRetry === "boolean" ? { showRetry: normalizedErr.showRetry } : {}),
      ...(normalizedErr.retryMode ? { retryMode: normalizedErr.retryMode } : {}),
      ...(normalizedErr.cid ? { cid: normalizedErr.cid } : {}),
      ...(Number.isInteger(normalizedErr.turnIndex) ? { turnIndex: normalizedErr.turnIndex } : {}),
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

export async function stopGeneration(runtime, { requestId = "", cid = "", userId = "", isAdmin = false } = {}) {
  const state = getRuntimeState(runtime);
  let reqId = String(requestId || "").trim();
  const fallbackCid = normalizeCid(cid);
  const cidBoundPage = () => {
    if (!fallbackCid) return null;
    const pg = runtime.getPageForCid?.(fallbackCid) || null;
    if (!pg) return null;
    try {
      const url = String(pg.url?.() || "");
      if (url && !url.includes(fallbackCid)) return null;
    } catch {}
    return pg;
  };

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
      const targetPage = cidBoundPage();
      if (targetPage) await clickUpstreamStopButton(targetPage, 1200, runtime).catch(() => false);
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
        const targetPage = cidBoundPage();
        if (targetPage) await clickUpstreamStopButton(targetPage, 1200, runtime).catch(() => false);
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

    const extTargetPage = cidBoundPage();
    if (extTargetPage) await clickUpstreamStopButton(extTargetPage, 1200, runtime).catch(() => false);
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
    if (record.usesPage && record.startedOnPage && record.page) {
      await clickUpstreamStopButton(record.page, 1500, runtime).catch(() => false);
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
            stallTimeoutMs: 45_000,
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

    // Kill any orphaned polling loop before the page is recycled.
    if (!controller.signal.aborted) {
      try {
        controller.abort("STREAM_CLEANUP");
      } catch {}
    }
    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
      ...(normalizedErr.reason ? { reason: normalizedErr.reason } : {}),
      ...(typeof normalizedErr.showRetry === "boolean" ? { showRetry: normalizedErr.showRetry } : {}),
      ...(normalizedErr.retryMode ? { retryMode: normalizedErr.retryMode } : {}),
      ...(normalizedErr.cid ? { cid: normalizedErr.cid } : {}),
      ...(Number.isInteger(normalizedErr.turnIndex) ? { turnIndex: normalizedErr.turnIndex } : {}),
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
            stallTimeoutMs: 45_000,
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

    // Kill any orphaned polling loop before the page is recycled.
    if (!controller.signal.aborted) {
      try {
        controller.abort("STREAM_CLEANUP");
      } catch {}
    }
    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
      ...(normalizedErr.reason ? { reason: normalizedErr.reason } : {}),
      ...(typeof normalizedErr.showRetry === "boolean" ? { showRetry: normalizedErr.showRetry } : {}),
      ...(normalizedErr.retryMode ? { retryMode: normalizedErr.retryMode } : {}),
      ...(normalizedErr.cid ? { cid: normalizedErr.cid } : {}),
      ...(Number.isInteger(normalizedErr.turnIndex) ? { turnIndex: normalizedErr.turnIndex } : {}),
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
            stallTimeoutMs: 45_000,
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

    // Kill any orphaned polling loop before the page is recycled.
    if (!controller.signal.aborted) {
      try {
        controller.abort("STREAM_CLEANUP");
      } catch {}
    }
    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
      ...(normalizedErr.reason ? { reason: normalizedErr.reason } : {}),
      ...(typeof normalizedErr.showRetry === "boolean" ? { showRetry: normalizedErr.showRetry } : {}),
      ...(normalizedErr.retryMode ? { retryMode: normalizedErr.retryMode } : {}),
      ...(normalizedErr.cid ? { cid: normalizedErr.cid } : {}),
      ...(Number.isInteger(normalizedErr.turnIndex) ? { turnIndex: normalizedErr.turnIndex } : {}),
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

export function isTrustedPublicShareUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /[\r\n\t\x00-\x1f\x7f]/.test(trimmed)) return false;
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (host === "g.co" && /^\/gemini\/share\/[A-Za-z0-9_-]+/.test(u.pathname)) {
    return true;
  }
  if (host === "gemini.google.com" && /^\/share\/[A-Za-z0-9_-]+/.test(u.pathname)) {
    return true;
  }
  return isAllowedGoogleUrl(trimmed);
}

function logShareStage(event, fields = {}) {
  // Stage & structural flags only — never conversation content, URLs, or secrets.
  try {
    console.info(`[share] ${event}`, fields);
  } catch {}
}

export async function createShareLink(
  runtime,
  {
    userId = "",
    cid = "",
    mode = "",
    baseUrl = "",
    signal = null,
    triggerTimeoutMs = 3500,
    dialogTimeoutMs = 3500,
    generateTimeoutMs = 15000,
  } = {}
) {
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

      await navigatePageIfNeeded(page, activeRt, {
        cid: cleanCid,
        waitSelector: "model-response, [data-test-id='share-conversation'], [data-test-id='share-button'], [data-test-id='share'], button[aria-label*='Share' i], button[aria-label*='分享']",
        signal,
      });

      const shareTag = `gem-share-${crypto.randomBytes(5).toString("hex")}`;
      const nativeX11Display = activeRt.nativeX11Display || "";
      const lockFn =
        activeRt.pool?.withX11InputLock?.bind(activeRt.pool) ||
        activeRt.withX11InputLock?.bind(activeRt) ||
        null;
      const startedAt = Date.now();
      const sleepMs = (ms) =>
        new Promise((resolve) => {
          const t = setTimeout(resolve, ms);
          t.unref?.();
        });

      const tryTrustedClick = async (attrName, attrVal) => {
        const sel = `[${attrName}="${attrVal}"]`;
        if (nativeX11Display && !signal?.aborted) {
          const ok = await x11ClickElementOnPage(page, {
            display: nativeX11Display,
            selector: sel,
            withLock: lockFn,
            signal,
            verifyDelivery: true,
          }).catch(() => false);
          if (ok) return true;
        }
        // Fallback for shadow-DOM targets where top-level querySelector cannot reach them:
        // find viewport coordinates via deep shadow walk and issue a trusted pointer click.
        const pt = await page
          .evaluate(({ a, v }) => {
            const stack = [document];
            const seen = new Set();
            while (stack.length) {
              const root = stack.pop();
              if (!root || seen.has(root)) continue;
              seen.add(root);
              let hit = null;
              try { hit = root.querySelector?.(`[${a}="${v}"]`); } catch {}
              if (hit) {
                hit.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
                const r = hit.getBoundingClientRect?.();
                if (r && r.width > 0 && r.height > 0) {
                  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
                }
                return null;
              }
              try {
                for (const el of root.querySelectorAll?.("*") || []) {
                  if (el.shadowRoot) stack.push(el.shadowRoot);
                }
              } catch {}
            }
            return null;
          }, { a: attrName, v: attrVal })
          .catch(() => null);
        if (pt && typeof page.mouse?.click === "function") {
          await page.mouse.click(pt.x, pt.y).catch(() => {});
          return true;
        }
        return false;
      };

      const checkDialogState = async () =>
        page
          .evaluate(() => {
            const deepQueryAll = (root, sel) => {
              const out = [];
              const seen = new Set();
              const stack = [root];
              while (stack.length && out.length < 400) {
                const cur = stack.pop();
                if (!cur || seen.has(cur)) continue;
                seen.add(cur);
                try {
                  for (const el of cur.querySelectorAll?.(sel) || []) {
                    if (!out.includes(el)) out.push(el);
                  }
                } catch {}
                try {
                  for (const el of cur.querySelectorAll?.("*") || []) {
                    if (el.shadowRoot) stack.push(el.shadowRoot);
                  }
                } catch {}
              }
              return out;
            };
            const visible = (el) => {
              if (!el) return false;
              const st = window.getComputedStyle?.(el);
              if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) return false;
              const r = el.getBoundingClientRect?.();
              return !r || (r.width > 0 && r.height > 0);
            };
            const dlgSel =
              'share-dialog, share-conversation-dialog, public-share-dialog, [data-test-id="share-dialog"], mat-dialog-container, [role="dialog"], [role="alertdialog"], .share-dialog';
            const dlg = deepQueryAll(document, dlgSel).find(visible) || null;
            return { open: Boolean(dlg), tag: dlg ? String(dlg.tagName || "").toLowerCase() : "" };
          })
          .catch(() => ({ open: false, tag: "" }));

      try {
        // ==================== STAGE 1: SHARE TRIGGER DISCOVERY ====================
        const locateAndClickTrigger = async ({ allowTurnLevel = false } = {}) =>
          page.evaluate(
            async ({ tag, allowTurn }) => {
              const wait = (ms) => new Promise((r) => setTimeout(r, ms));
              const deepQueryAll = (root, sel) => {
                const out = [];
                const seen = new Set();
                const stack = [root];
                while (stack.length && out.length < 600) {
                  const cur = stack.pop();
                  if (!cur || seen.has(cur)) continue;
                  seen.add(cur);
                  try {
                    for (const el of cur.querySelectorAll?.(sel) || []) {
                      if (!out.includes(el)) out.push(el);
                    }
                  } catch {}
                  try {
                    for (const el of cur.querySelectorAll?.("*") || []) {
                      if (el.shadowRoot) stack.push(el.shadowRoot);
                    }
                  } catch {}
                }
                return out;
              };
              const visible = (el) => {
                if (!el || el.disabled || el.getAttribute?.("aria-disabled") === "true") return false;
                const st = window.getComputedStyle?.(el);
                if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) return false;
                const r = el.getBoundingClientRect?.();
                return !r || (r.width > 0 && r.height > 0);
              };
              const stripIconsText = (el) => {
                try {
                  const clone = el.cloneNode(true);
                  clone.querySelectorAll?.(
                    "mat-icon, gem-icon, svg, i, .material-icons, .material-symbols-outlined, .google-symbols, .google-material-symbols, [class*='icon']"
                  ).forEach((n) => n.remove());
                  return String(clone.textContent || "");
                } catch {
                  return String(el.textContent || "");
                }
              };
              const stripLigature = (raw) =>
                String(raw || "")
                  .replace(/\b(?:ios_share|share_windows|add_link|content_copy|more_vert|more_horiz|open_in_new)\b/gi, " ")
                  .replace(/(?:ios_share|share_windows|add_link|content_copy|more_vert|more_horiz)(?=[A-Za-z\u4e00-\u9fff])/gi, "")
                  .replace(/^(?:share|link|public)(?=[A-Z\u4e00-\u9fff])/, "")
                  .replace(/\s+/g, " ")
                  .trim();
              const rawLabelOf = (el) =>
                `${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("title") || ""} ${el.textContent || ""}`
                  .replace(/\s+/g, " ")
                  .trim();
              const labelOf = (el) =>
                `${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("title") || ""} ${stripLigature(stripIconsText(el))} ${stripLigature(el.textContent || "")}`
                  .replace(/\s+/g, " ")
                  .trim();
              const isExcludedScope = (el) =>
                Boolean(
                  el.closest?.(
                    "bard-sidenav, side-navigation-v2, conversations-list, mat-sidenav, nav, user-query"
                  )
                );
              const isInTurnFooter = (el) =>
                Boolean(el.closest?.("message-actions, .response-footer, model-response"));
              const isShareCandidate = (el) => {
                const tid = String(el.getAttribute?.("data-test-id") || el.getAttribute?.("data-testid") || "").toLowerCase();
                if (tid === "share-conversation" || tid === "share-button" || tid === "share") return true;
                const lbl = labelOf(el);
                const raw = rawLabelOf(el);
                if (/drive|docs|sheets|gmail|screen\s*share|shared\s+with|google\s+docs/i.test(lbl)) return false;
                if (/\bshare\b|分享/i.test(lbl)) return true;
                if (/(?:^|\s)(?:shareShare|ios_share|share_windows)(?:\s|$)/i.test(raw)) return true;
                return false;
              };
              const isPreferredShare = (el) => {
                const tid = String(el.getAttribute?.("data-test-id") || el.getAttribute?.("data-testid") || "").toLowerCase();
                if (tid === "share-conversation" || tid === "share-button" || tid === "share") return true;
                const aria = String(el.getAttribute?.("aria-label") || "").trim();
                const cleaned = stripLigature(stripIconsText(el)) || stripLigature(el.textContent || "");
                return /^(?:share conversation|share chat|share & export|share and export|share|分享对话|分享聊天|分享和导出|分享与导出|分享)$/i.test(
                  aria || cleaned
                );
              };

              const findTopBarShare = () => {
                const preferred = deepQueryAll(
                  document,
                  '[data-test-id="share-conversation"], [data-test-id="share-button"], [data-test-id="share"], share-button button'
                ).find((el) => visible(el) && !isExcludedScope(el) && !isInTurnFooter(el));
                if (preferred) return { el: preferred, kind: "direct_testid" };
                const buttons = deepQueryAll(document, 'button, [role="button"]').filter(
                  (b) => visible(b) && !isExcludedScope(b) && !isInTurnFooter(b)
                );
                const exact = buttons.find(isPreferredShare);
                if (exact) return { el: exact, kind: "direct_label" };
                const broad = buttons.find(isShareCandidate);
                if (broad) return { el: broad, kind: "direct_broad" };
                return null;
              };

              const clickAndTag = (el, kind) => {
                try {
                  for (const old of deepQueryAll(document, `[data-gem-share-target="${tag}"]`)) {
                    old.removeAttribute("data-gem-share-target");
                  }
                } catch {}
                el.setAttribute("data-gem-share-target", tag);
                el.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
                el.click();
                return { found: true, kind };
              };

              const direct = findTopBarShare();
              if (direct) return clickAndTag(direct.el, direct.kind);

              // Check conversation overflow menu ("More options" / "更多" / more_vert)
              const moreBtns = deepQueryAll(document, 'button, [role="button"]').filter((b) => {
                if (!visible(b) || isExcludedScope(b) || isInTurnFooter(b)) return false;
                const tid = String(b.getAttribute?.("data-test-id") || b.getAttribute?.("data-testid") || "").toLowerCase();
                if (/more[-_]?options|more[-_]?actions|conversation[-_]?actions|actions[-_]?menu/.test(tid)) return true;
                const lbl = labelOf(b);
                const raw = rawLabelOf(b);
                if (/more options|more actions|conversation actions|更多选项|更多操作|^更多$/i.test(lbl)) return true;
                if (/\b(?:more_vert|more_horiz)\b/i.test(raw) && Boolean(b.closest?.("header, top-bar-actions, .top-bar, .conversation-actions-container, [class*='header'], [class*='toolbar']"))) {
                  return true;
                }
                return false;
              });
              for (const moreBtn of moreBtns.slice(0, 3)) {
                moreBtn.click();
                const menuDeadline = Date.now() + 1800;
                while (Date.now() < menuDeadline) {
                  await wait(70);
                  const menuItems = deepQueryAll(
                    document,
                    '[role="menuitem"], [role="menu"] button, .mat-mdc-menu-panel button, .cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"]'
                  ).filter((b) => visible(b) && isShareCandidate(b));
                  if (menuItems.length > 0) {
                    const picked = menuItems.find(isPreferredShare) || menuItems[0];
                    return clickAndTag(picked, "overflow_menu");
                  }
                  const lateDirect = findTopBarShare();
                  if (lateDirect) return clickAndTag(lateDirect.el, lateDirect.kind);
                }
              }

              // Fallback: turn-level "Share & export" / "Share" button on latest model response
              if (allowTurn) {
                const turnBtns = deepQueryAll(
                  document,
                  'message-actions button, .response-footer button, model-response button[aria-label*="Share" i], model-response button[aria-label*="分享"]'
                )
                  .filter((b) => visible(b) && isShareCandidate(b))
                  .reverse();
                if (turnBtns.length > 0) {
                  const picked = turnBtns[0];
                  picked.click();
                  // Turn "Share & export" may open a submenu with a "Share" item, or open dialog directly
                  const subDeadline = Date.now() + 1200;
                  while (Date.now() < subDeadline) {
                    await wait(70);
                    const subItem = deepQueryAll(
                      document,
                      '[role="menuitem"], [role="menu"] button, .mat-mdc-menu-panel button, .cdk-overlay-pane button'
                    ).find((b) => visible(b) && isShareCandidate(b));
                    if (subItem) return clickAndTag(subItem, "turn_submenu");
                    const dlgOpen = deepQueryAll(
                      document,
                      'share-dialog, share-conversation-dialog, public-share-dialog, [data-test-id="share-dialog"], mat-dialog-container, [role="dialog"], .share-dialog'
                    ).some(visible);
                    if (dlgOpen) {
                      picked.setAttribute("data-gem-share-target", tag);
                      return { found: true, kind: "turn_direct" };
                    }
                  }
                  picked.setAttribute("data-gem-share-target", tag);
                  return { found: true, kind: "turn_direct" };
                }
              }

              return { found: false, kind: "" };
            },
            { tag: shareTag, allowTurn: allowTurnLevel }
          );

        let triggerRes = { found: false, kind: "" };
        const triggerDeadline = Date.now() + Math.max(400, Number(triggerTimeoutMs) || 3500);
        let triggerPolls = 0;
        while (Date.now() < triggerDeadline && !signal?.aborted) {
          triggerPolls += 1;
          const allowTurn = Date.now() - startedAt >= Math.min(1200, Math.floor((Number(triggerTimeoutMs) || 3500) / 2));
          triggerRes = await locateAndClickTrigger({ allowTurnLevel: allowTurn }).catch(() => ({ found: false, kind: "" }));
          if (triggerRes?.found) break;
          await sleepMs(120);
        }

        if (!triggerRes?.found) {
          logShareStage("stage_failed", {
            stage: "trigger",
            polls: triggerPolls,
            elapsedMs: Date.now() - startedAt,
          });
          throw createRelayError(
            404,
            "NOT_FOUND",
            "Could not find the upstream Share button on this conversation page"
          );
        }
        logShareStage("stage_reached", {
          stage: "trigger",
          triggerKind: triggerRes.kind,
          elapsedMs: Date.now() - startedAt,
        });

        // ==================== STAGE 2: WAIT FOR DIALOG (+ X11 FALLBACK CLICK) ====================
        let dialogState = await checkDialogState();
        let retriedTriggerX11 = false;
        const dialogDeadline = Date.now() + Math.max(500, Number(dialogTimeoutMs) || 3500);
        const retryTriggerAfter = Date.now() + Math.min(1000, Math.floor((Number(dialogTimeoutMs) || 3500) / 2));
        while (!dialogState.open && Date.now() < dialogDeadline && !signal?.aborted) {
          if (!retriedTriggerX11 && Date.now() >= retryTriggerAfter) {
            retriedTriggerX11 = true;
            await tryTrustedClick("data-gem-share-target", shareTag);
          }
          await sleepMs(80);
          dialogState = await checkDialogState();
        }
        if (!dialogState.open) {
          logShareStage("stage_failed", {
            stage: "dialog",
            triggerKind: triggerRes.kind,
            retriedTrustedClick: retriedTriggerX11,
            elapsedMs: Date.now() - startedAt,
          });
          throw createRelayError(
            502,
            "PROXY_10808_ERROR",
            "Clicked Share upstream, but the share dialog did not open"
          );
        }
        logShareStage("stage_reached", {
          stage: "dialog",
          dialogTag: dialogState.tag,
          elapsedMs: Date.now() - startedAt,
        });

        // ==================== STAGES 3 & 4: CREATE LINK + EXTRACT URL ====================
        const createTag = `${shareTag}-create`;
        const genDeadline = Date.now() + Math.max(1000, Number(generateTimeoutMs) || 15000);
        let createClicks = 0;
        let lastCreateClickAt = 0;
        let copyTried = false;
        let lastStage = "dialog";
        let extractedUrl = "";
        let upstreamErrorMsg = "";

        while (Date.now() < genDeadline && !signal?.aborted) {
          const step = await page
            .evaluate(
              async ({ cTag, allowCreateClick, allowCopySpy }) => {
                const deepQueryAll = (root, sel) => {
                  const out = [];
                  const seen = new Set();
                  const stack = [root];
                  while (stack.length && out.length < 600) {
                    const cur = stack.pop();
                    if (!cur || seen.has(cur)) continue;
                    seen.add(cur);
                    try {
                      for (const el of cur.querySelectorAll?.(sel) || []) {
                        if (!out.includes(el)) out.push(el);
                      }
                    } catch {}
                    try {
                      for (const el of cur.querySelectorAll?.("*") || []) {
                        if (el.shadowRoot) stack.push(el.shadowRoot);
                      }
                    } catch {}
                  }
                  return out;
                };
                const visible = (el) => {
                  if (!el || el.disabled || el.getAttribute?.("aria-disabled") === "true") return false;
                  const st = window.getComputedStyle?.(el);
                  if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) return false;
                  const r = el.getBoundingClientRect?.();
                  return !r || (r.width > 0 && r.height > 0);
                };
                const stripIconsText = (el) => {
                  try {
                    const clone = el.cloneNode(true);
                    clone.querySelectorAll?.(
                      "mat-icon, gem-icon, svg, i, .material-icons, .material-symbols-outlined, .google-symbols, .google-material-symbols, [class*='icon']"
                    ).forEach((n) => n.remove());
                    return String(clone.textContent || "");
                  } catch {
                    return String(el.textContent || "");
                  }
                };
                const stripLigature = (raw) =>
                  String(raw || "")
                    .replace(/\b(?:ios_share|share_windows|add_link|content_copy|more_vert|more_horiz|open_in_new)\b/gi, " ")
                    .replace(/(?:ios_share|share_windows|add_link|content_copy|more_vert|more_horiz)(?=[A-Za-z\u4e00-\u9fff])/gi, "")
                    .replace(/^(?:share|link|public)(?=[A-Z\u4e00-\u9fff])/, "")
                    .replace(/\s+/g, " ")
                    .trim();
                const labelOf = (el) =>
                  `${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("title") || ""} ${stripLigature(stripIconsText(el))} ${stripLigature(el.textContent || "")}`
                    .replace(/\s+/g, " ")
                    .trim();

                const SHARE_URL_RE =
                  /https:\/\/(?:g\.co\/gemini\/share\/[A-Za-z0-9_-]+|gemini\.google\.com\/share\/[A-Za-z0-9_-]+)/i;
                const dlgSel =
                  'share-dialog, share-conversation-dialog, public-share-dialog, [data-test-id="share-dialog"], mat-dialog-container, [role="dialog"], [role="alertdialog"], .share-dialog';
                const dialogs = deepQueryAll(document, dlgSel).filter((d) => {
                  const st = window.getComputedStyle?.(d);
                  if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) return false;
                  const r = d.getBoundingClientRect?.();
                  return !r || (r.width > 0 && r.height > 0);
                });
                const dlg = dialogs[dialogs.length - 1] || null;
                if (!dlg) return { dialogOpen: false };

                const readUrl = (root) => {
                  const errNode = deepQueryAll(root, '[data-test-id="share-error"], [data-share-error]').find(
                    (n) => String(n.textContent || n.getAttribute?.("data-share-error") || "").trim()
                  );
                  if (errNode) {
                    return {
                      error: String(errNode.textContent || errNode.getAttribute?.("data-share-error") || "").trim(),
                    };
                  }
                  const explicitInput = deepQueryAll(root, 'input[data-test-id="share-url"], input[readonly][value^="https://"]').find(
                    (i) => typeof i.value === "string" && i.value.trim().startsWith("https://")
                  );
                  if (explicitInput) return { url: explicitInput.value.trim(), source: "input_explicit" };

                  for (const inp of deepQueryAll(root, "input, textarea")) {
                    const val = String(inp.value || inp.getAttribute?.("value") || "").trim();
                    const m = val.match(SHARE_URL_RE);
                    if (m) return { url: m[0], source: "input" };
                  }
                  for (const a of deepQueryAll(root, "a[href], [data-share-url], [data-url], [data-clipboard-text], [data-copy-text], [data-link]")) {
                    const explicitShareAttr = String(a.getAttribute?.("data-share-url") || "").trim();
                    if (explicitShareAttr.startsWith("https://")) {
                      return { url: explicitShareAttr, source: "data_share_url" };
                    }
                    for (const attr of ["href", "data-url", "data-clipboard-text", "data-copy-text", "data-link", "aria-label", "title"]) {
                      const v = String(a.getAttribute?.(attr) || "").trim();
                      const m = v.match(SHARE_URL_RE);
                      if (m) return { url: m[0], source: `attr_${attr}` };
                    }
                  }
                  // Check textContent across dialog and any nested shadow roots
                  const textParts = [String(root.textContent || "")];
                  for (const el of deepQueryAll(root, "*")) {
                    if (el.shadowRoot) textParts.push(String(el.shadowRoot.textContent || ""));
                  }
                  const textHit = textParts.join(" ").match(SHARE_URL_RE);
                  if (textHit) return { url: textHit[0], source: "dialog_text" };
                  return null;
                };

                const hit = readUrl(dlg);
                if (hit?.error) return { dialogOpen: true, error: hit.error };
                if (hit?.url) return { dialogOpen: true, url: hit.url, source: hit.source };

                const CREATE_RE =
                  /create\s+public\s+link|create\s+link|generate\s+public\s+link|generate\s+link|create\s+share\s+link|创建公开链接|生成公开链接|生成链接|创建链接|创建分享链接/i;
                const btns = deepQueryAll(dlg, 'button, [role="button"]').filter(visible);
                const createBtn =
                  deepQueryAll(
                    dlg,
                    'button[data-test-id="create-public-link"], button[data-action="create-public-link"], button[data-test-id*="create-link" i]'
                  ).find(visible) || btns.find((b) => CREATE_RE.test(labelOf(b)));

                if (createBtn) {
                  createBtn.setAttribute("data-gem-share-create", cTag);
                  if (allowCreateClick) {
                    createBtn.click();
                    return { dialogOpen: true, clickedCreate: true, hasCreateBtn: true };
                  }
                  return { dialogOpen: true, clickedCreate: false, hasCreateBtn: true };
                }

                // Handle copy-link button flow if dialog shows Copy link without exposing URL in an input
                const COPY_RE = /copy\s+public\s+link|copy\s+link|复制公开链接|复制链接/i;
                const copyBtn = btns.find((b) => COPY_RE.test(labelOf(b)));
                if (copyBtn && allowCopySpy) {
                  for (const attr of ["data-share-url", "data-url", "data-clipboard-text", "data-copy-text", "data-link", "aria-label", "title"]) {
                    const v = String(copyBtn.getAttribute?.(attr) || "").trim();
                    const m = v.match(SHARE_URL_RE);
                    if (m) return { dialogOpen: true, url: m[0], source: "copy_btn_attr" };
                  }
                  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
                  // Intercept navigator.clipboard.writeText + copy selection briefly during copyBtn.click()
                  let captured = "";
                  const onCopyEv = (ev) => {
                    try {
                      const selTxt = String(window.getSelection?.()?.toString?.() || "");
                      const m = selTxt.match(SHARE_URL_RE);
                      if (m && !captured) captured = m[0];
                      const clipTxt = String(ev?.clipboardData?.getData?.("text/plain") || "");
                      const cm = clipTxt.match(SHARE_URL_RE);
                      if (cm && !captured) captured = cm[0];
                    } catch {}
                  };
                  document.addEventListener("copy", onCopyEv, true);
                  const clip = navigator?.clipboard;
                  const origWrite = clip && typeof clip.writeText === "function" ? clip.writeText.bind(clip) : null;
                  let patchedClip = false;
                  try {
                    if (clip) {
                      const spyWrite = async (txt) => {
                        const m = String(txt || "").match(SHARE_URL_RE);
                        if (m) captured = m[0];
                        return origWrite ? origWrite(txt).catch(() => {}) : undefined;
                      };
                      try {
                        Object.defineProperty(clip, "writeText", {
                          value: spyWrite,
                          configurable: true,
                          writable: true,
                        });
                        patchedClip = true;
                      } catch {
                        try {
                          clip.writeText = spyWrite;
                          patchedClip = true;
                        } catch {}
                      }
                    }
                    copyBtn.click();
                    await wait(150);
                  } catch {
                  } finally {
                    document.removeEventListener("copy", onCopyEv, true);
                    if (clip && patchedClip) {
                      try {
                        if (origWrite) {
                          Object.defineProperty(clip, "writeText", {
                            value: origWrite,
                            configurable: true,
                            writable: true,
                          });
                        } else {
                          delete clip.writeText;
                        }
                      } catch {}
                    }
                  }
                  if (captured) return { dialogOpen: true, url: captured, source: "copy_clipboard_spy" };
                  const postHit = readUrl(dlg);
                  if (postHit?.url) return { dialogOpen: true, url: postHit.url, source: `post_copy_${postHit.source}` };
                  return { dialogOpen: true, triedCopy: true };
                }

                return { dialogOpen: true, hasCreateBtn: false };
              },
              {
                cTag: createTag,
                allowCreateClick: createClicks === 0 || (createClicks < 4 && Date.now() - lastCreateClickAt >= 1100),
                allowCopySpy: !copyTried,
              }
            )
            .catch(() => ({ dialogOpen: false }));

          if (step?.error) {
            upstreamErrorMsg = step.error;
            break;
          }
          if (step?.url) {
            extractedUrl = step.url;
            lastStage = "url";
            logShareStage("stage_reached", {
              stage: "url",
              source: step.source || "unknown",
              createClicks,
              elapsedMs: Date.now() - startedAt,
            });
            break;
          }
          if (step?.clickedCreate) {
            createClicks += 1;
            lastCreateClickAt = Date.now();
            lastStage = "create";
            if (createClicks === 1) {
              logShareStage("stage_reached", {
                stage: "create",
                elapsedMs: Date.now() - startedAt,
              });
            } else if (createClicks === 2 && nativeX11Display) {
              // If synthetic click didn't trigger link generation on native X11,
              // issue a genuine trusted pointer click on the create button.
              await tryTrustedClick("data-gem-share-create", createTag);
            }
          }
          if (step?.triedCopy) {
            copyTried = true;
          }
          await sleepMs(80);
        }

        if (upstreamErrorMsg) {
          logShareStage("stage_failed", {
            stage: lastStage,
            reason: "upstream_error_node",
            elapsedMs: Date.now() - startedAt,
          });
          throw createRelayError(502, "PROXY_10808_ERROR", upstreamErrorMsg);
        }

        if (!extractedUrl) {
          const failStage = createClicks > 0 ? "url" : "create";
          logShareStage("stage_failed", {
            stage: failStage,
            createClicks,
            copyTried,
            elapsedMs: Date.now() - startedAt,
          });
          throw createRelayError(
            502,
            "PROXY_10808_ERROR",
            failStage === "url"
              ? "Public link creation was triggered, but no share URL appeared in the upstream dialog"
              : "Share dialog opened, but the public link could not be generated upstream"
          );
        }

        const shareUrl = String(extractedUrl || "").trim();
        if (!isTrustedPublicShareUrl(shareUrl)) {
          logShareStage("stage_failed", {
            stage: "url",
            reason: "untrusted_domain",
            elapsedMs: Date.now() - startedAt,
          });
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
            .evaluate(({ tTag, cTag }) => {
              const stack = [document];
              const seen = new Set();
              while (stack.length) {
                const root = stack.pop();
                if (!root || seen.has(root)) continue;
                seen.add(root);
                try {
                  root.querySelectorAll?.(`[data-gem-share-target="${tTag}"]`).forEach((n) => n.removeAttribute("data-gem-share-target"));
                  root.querySelectorAll?.(`[data-gem-share-create="${cTag}"]`).forEach((n) => n.removeAttribute("data-gem-share-create"));
                  const closeBtn = root.querySelector?.(
                    '[role="dialog"] button[aria-label*="Close" i], [role="dialog"] button[aria-label*="关闭"], .share-dialog button.close, share-dialog button[aria-label*="Close" i], share-dialog button[aria-label*="关闭"]'
                  );
                  if (closeBtn) closeBtn.click();
                } catch {}
                try {
                  for (const el of root.querySelectorAll?.("*") || []) {
                    if (el.shadowRoot) stack.push(el.shadowRoot);
                  }
                } catch {}
              }
            }, { tTag: shareTag, cTag: `${shareTag}-create` })
            .catch(() => {});
          await page.keyboard?.press?.("Escape").catch(() => {});
        }
      }
    },
    { signal, userId: String(userId || ""), cid: cleanCid }
  );
}

// ============================================================================
// 9. openCanvas / 10. syncCanvasEdit / 11. exportCanvas
// ============================================================================

async function extractOpenCanvasPanel(page, { fallbackTitle = "", fallbackKind = "", fallbackLanguage = "" } = {}) {
  const raw = await evaluateWithExtractor(
    page,
    (extractor, opts) => {
      const panel =
        document.querySelector("immersive-panel") ||
        document.querySelector("code-immersive-panel") ||
        document.querySelector('[data-test-id="canvas-panel"]') ||
        document.querySelector(".inline-preview-container");
      if (!panel) return null;

      const titleEl = panel.querySelector(
        ".title-container .title, [data-test-id='canvas-title'], [data-test-id*='title'], header h2, .panel-title"
      );
      let title = "";
      if (titleEl) {
        const cl = titleEl.cloneNode(true);
        cl.querySelectorAll("mat-icon, gem-icon, svg").forEach((n) => n.remove());
        title = String(cl.textContent || "").trim();
      }
      if (!title) title = opts.fallbackTitle || "Canvas";

      const canvasId = String(panel.getAttribute("data-canvas-id") || "").trim();
      const attrLang = String(panel.getAttribute("data-language") || "").trim().toLowerCase();
      const attrKind = String(panel.getAttribute("data-kind") || "").trim().toLowerCase();

      const syncError =
        String(panel.getAttribute("data-canvas-sync-error") || "").trim() ||
        String(panel.querySelector('[data-test-id="canvas-error"]')?.textContent || "").trim();

      const isBusy = Boolean(
        panel.getAttribute("aria-busy") === "true" ||
          panel.getAttribute("data-streaming") === "true" ||
          panel.querySelector('mat-progress-spinner, mat-spinner, [role="progressbar"], .shimmer-loading')
      );

      // Check for genuine interactive iframe inside panel (ignore hidden/empty GenUI runtime shell)
      const iframe = Array.from(panel.querySelectorAll("iframe")).find((ifr) => {
        const sdoc = String(ifr.srcdoc || ifr.getAttribute("srcdoc") || "");
        if (
          /Neutralize 100vh/i.test(sdoc) &&
          /<div\s+id=["']app-root["'][^>]*>\s*<\/div>/i.test(sdoc) &&
          !/<svg\b/i.test(sdoc)
        ) {
          return false;
        }
        const ifrTitle = String(ifr.getAttribute("title") || "");
        const rect = typeof ifr.getBoundingClientRect === "function" ? ifr.getBoundingClientRect() : null;
        if (/Model Generated UI Container/i.test(ifrTitle) && rect && (rect.width < 10 || rect.height < 10)) {
          return false;
        }
        return true;
      });
      if (iframe) {
        const srcdoc = String(iframe.srcdoc || iframe.getAttribute("srcdoc") || "").trim();
        if (srcdoc) {
          return {
            canvasId,
            title,
            language: attrLang || "html",
            kindHint: attrKind || "genui",
            content: srcdoc,
            isBusy,
            syncError,
          };
        }
        let frameKey =
          String(iframe.getAttribute("data-gem-genui-key") || "").trim() ||
          String(iframe.getAttribute("data-gem-svg-key") || "").trim();
        if (!frameKey) {
          frameKey = `m04_cv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
          iframe.setAttribute("data-gem-genui-key", frameKey);
        }
        return {
          canvasId,
          title,
          language: attrLang || "html",
          kindHint: attrKind || "genui",
          content: "",
          frameKey,
          isBusy,
          syncError,
        };
      }

      const textarea = panel.querySelector('textarea[data-test-id="canvas-editor"], textarea.canvas-editor');
      if (textarea) {
        return {
          canvasId,
          title,
          language: attrLang || opts.fallbackLanguage || "",
          kindHint: attrKind || opts.fallbackKind || "",
          content: String(textarea.value || ""),
          isBusy,
          syncError,
        };
      }

      const codePre = panel.querySelector("code-immersive-panel pre, .code-preview pre, pre");
      const pmEl = panel.querySelector("immersive-editor .ProseMirror, .ProseMirror, [data-test-id='canvas-document']");

      if (codePre && !pmEl) {
        const codeNode = codePre.querySelector("code") || codePre;
        const langMatch = String(codeNode.className || "").match(/language-([a-z0-9_+-]+)/i);
        const language = attrLang || (langMatch ? langMatch[1].toLowerCase() : opts.fallbackLanguage || "");
        const content = String(codeNode.innerText ?? codeNode.textContent ?? "").replace(/^\n+|\n+$/g, "");
        return {
          canvasId,
          title,
          language,
          kindHint: attrKind || opts.fallbackKind || "code",
          content,
          isBusy,
          syncError,
        };
      }

      if (pmEl) {
        const extracted = extractor.extractModelTurnElement(pmEl);
        const content = String(extracted?.markdown || pmEl.innerText || pmEl.textContent || "").trim();
        return {
          canvasId,
          title,
          language: attrLang || opts.fallbackLanguage || "markdown",
          kindHint: attrKind || opts.fallbackKind || "document",
          content,
          isBusy,
          syncError,
        };
      }

      const fallbackText = String(panel.innerText || panel.textContent || "").trim();
      return {
        canvasId,
        title,
        language: attrLang || opts.fallbackLanguage || "",
        kindHint: attrKind || opts.fallbackKind || "",
        content: fallbackText,
        isBusy,
        syncError,
      };
    },
    { fallbackTitle, fallbackKind, fallbackLanguage }
  );

  if (!raw) return null;

  let content = String(raw.content || "");
  let language = String(raw.language || fallbackLanguage || "").trim().toLowerCase();
  let kindHint = String(raw.kindHint || fallbackKind || "").trim().toLowerCase();
  let title = String(raw.title || fallbackTitle || "Canvas").trim();

  if (raw.frameKey && !content) {
    const resolved = await resolveInteractiveGenUiFrames(page, [raw], {
      timeoutMs: 2500,
      maxContentBytes: MAX_CANVAS_CONTENT_BYTES,
    });
    if (resolved[0]) {
      content = String(resolved[0].content || "");
      language = String(resolved[0].language || language || "").trim().toLowerCase();
      kindHint = String(resolved[0].kindHint || kindHint || "").trim().toLowerCase();
      title = String(resolved[0].title || title || "Canvas").trim();
    }
  }

  const classified = classifyCanvasArtifact({
    content,
    language,
    kindHint,
    title,
    openable: true,
  });

  return {
    canvasId: String(raw.canvasId || ""),
    title,
    language: classified.language || language,
    kind: classified.kind,
    content,
    isInteractive: Boolean(classified.isInteractive),
    openable: true,
    isBusy: Boolean(raw.isBusy),
    syncError: String(raw.syncError || ""),
  };
}

async function clickCanvasChipIfNeeded(page, { canvasId = "", turnIndex = -1, blockIndex = 0, title = "" } = {}) {
  const res = await page.evaluate(
    ({ wantedId, tIdx, bIdx, wantedTitle }) => {
      // Check if matching panel with explicit matching data-canvas-id is already open
      const existingPanel = document.querySelector(
        'immersive-panel, code-immersive-panel, [data-test-id="canvas-panel"]'
      );
      if (existingPanel) {
        const openId = String(existingPanel.getAttribute("data-canvas-id") || "").trim();
        if (openId && wantedId && openId === wantedId) {
          return { ok: true, alreadyOpen: true };
        }
      }

      const allTurns = Array.from(
        document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
      );
      const modelTurns = Array.from(document.querySelectorAll("model-response, [data-role='model']"));
      let scope = document;
      if (tIdx >= 0) {
        const direct = allTurns[tIdx];
        if (
          direct &&
          (direct.tagName.toLowerCase() === "model-response" ||
            String(direct.getAttribute("data-role") || "").toLowerCase() === "model")
        ) {
          scope = direct;
        } else if (modelTurns[tIdx]) {
          scope = modelTurns[tIdx];
        }
      }

      const chips = Array.from(
        scope.querySelectorAll("immersive-entry-chip, gem-processing-card, [data-canvas-id], .canvas-chip")
      );
      let targetChip = null;
      if (wantedId) {
        targetChip =
          chips.find((c) => String(c.getAttribute("data-canvas-id") || "").trim() === wantedId) ||
          document.querySelector(`[data-canvas-id="${CSS.escape(wantedId)}"]`);
      }
      if (!targetChip && wantedTitle) {
        const tLow = wantedTitle.trim().toLowerCase();
        const matches = chips.filter((c) => String(c.textContent || "").toLowerCase().includes(tLow));
        if (matches.length > 0) {
          targetChip = tIdx >= 0 ? matches[0] : matches[matches.length - 1];
        }
      }
      if (!targetChip && chips.length > 0) {
        targetChip = chips[Math.max(0, bIdx)] || chips[0];
      }
      if (!targetChip) {
        if (existingPanel) {
          return { ok: true, alreadyOpen: true };
        }
        return { ok: false, message: "Could not locate the target canvas card in the upstream chat" };
      }

      const buttons = Array.from(targetChip.querySelectorAll("button"));
      const openBtn =
        buttons.find((b) => /open|canvas|打开/i.test(`${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`)) ||
        buttons[buttons.length - 1] ||
        targetChip;
      openBtn.click();
      return { ok: true, alreadyOpen: false };
    },
    {
      wantedId: String(canvasId || "").trim(),
      tIdx: Number.isInteger(turnIndex) ? turnIndex : -1,
      bIdx: Number.isInteger(blockIndex) && blockIndex >= 0 ? blockIndex : 0,
      wantedTitle: String(title || ""),
    }
  );
  return res;
}

export async function openCanvas(
  runtime,
  {
    userId = "",
    cid = "",
    canvasId = "",
    turnIndex = -1,
    blockIndex = 0,
    title = "",
    kind = "",
    language = "",
    signal = null,
  } = {}
) {
  const cleanCid = assertNonEmptyCid(cid);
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
        waitSelector: "immersive-entry-chip, gem-processing-card, immersive-panel, model-response",
        signal,
      });

      const clicked = await clickCanvasChipIfNeeded(page, { canvasId, turnIndex, blockIndex, title });
      if (!clicked?.ok) {
        throw createRelayError(404, "NOT_FOUND", clicked?.message || "Could not find the target canvas card");
      }

      if (typeof page.waitForFunction === "function") {
        await page
          .waitForFunction(
            () => {
              const p = document.querySelector(
                'immersive-panel, code-immersive-panel, [data-test-id="canvas-panel"], .inline-preview-container'
              );
              if (!p) return false;
              const ta = p.querySelector("textarea");
              if (ta && ta.value.trim().length > 0) return true;
              if (p.querySelector("iframe")) return true;
              return String(p.textContent || "").trim().length > 0;
            },
            null,
            { timeout: 5000 }
          )
          .catch(() => {});
      }

      const extracted = await extractOpenCanvasPanel(page, {
        fallbackTitle: title,
        fallbackKind: kind,
        fallbackLanguage: language,
      });

      if (!extracted) {
        throw createRelayError(404, "NOT_FOUND", "Could not read the canvas content. Please try again.");
      }

      const resolvedCanvasId =
        String(canvasId || extracted.canvasId || "").trim() ||
        createStableId("cv", `${cleanCid}|${turnIndex}|${blockIndex}|${extracted.title}`);

      const canvas = {
        canvasId: resolvedCanvasId,
        title: extracted.title,
        language: extracted.language,
        kind: extracted.kind,
        content: extracted.content,
        isInteractive: extracted.isInteractive,
        openable: true,
      };

      return {
        ok: true,
        cid: cleanCid,
        canvas,
        ...canvas,
      };
    },
    { signal, userId: String(userId || ""), cid: cleanCid }
  );
}

export async function syncCanvasEdit(
  runtime,
  {
    userId = "",
    cid = "",
    requestId: rawRequestId = "",
    canvasId = "",
    title = "",
    kind = "",
    language = "",
    content = "",
    previousContent = "",
    instruction = "",
    turnIndex = -1,
    signal = null,
    timeoutMs = DEFAULT_CHAT_TIMEOUT_MS,
    pollIntervalMs = MUTATION_FALLBACK_POLL_MS,
    heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
  } = {},
  emit
) {
  const cleanCid = assertNonEmptyCid(cid);
  const cleanInstruction = String(instruction ?? "").trim();
  const hasContent = typeof content === "string" && content.length > 0;
  if (!cleanInstruction && !hasContent) {
    throw createRelayError(400, "FORBIDDEN", "Please provide canvas edit content or an inline edit instruction");
  }
  assertRuntimeAvailable(runtime, { cid: cleanCid, userId, requiresPageNavigation: true });

  const requestId = String(rawRequestId || "").trim() || generateRequestId("canvas");
  const state = getRuntimeState(runtime);
  const tripletEmitter = createTripletEmitter(emit, { userId, cid: cleanCid, requestId });
  const { controller, cleanup: cleanupLink } = createLinkedController(signal);
  const tracker = new TurnDeltaTracker({
    meta: { cid: cleanCid, action: "canvas_sync", canvasId: String(canvasId || "") },
  });

  const activeRecord = createActiveStreamRecord({
    requestId,
    userId,
    tripletEmitter,
    controller,
    tracker,
    usesPage: true,
    turnIndex: Number.isInteger(turnIndex) && turnIndex >= 0 ? turnIndex : 0,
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
            waitSelector: "immersive-panel, code-immersive-panel, immersive-entry-chip, [data-test-id='canvas-panel']",
            signal: controller.signal,
          });

          const opened = await clickCanvasChipIfNeeded(page, { canvasId, turnIndex, title });
          if (!opened?.ok) {
            throw createRelayError(404, "NOT_FOUND", opened?.message || "Could not find the target canvas panel");
          }

          const beforePanel = await extractOpenCanvasPanel(page, {
            fallbackTitle: title,
            fallbackKind: kind,
            fallbackLanguage: language,
          });
          const baselineContent = String(beforePanel?.content ?? previousContent ?? "");

          wakeup = createWakeupChannel();
          observerHandle = await attachPageMutationObserver(page, () => wakeup.trigger());

          tripletEmitter.emitEvent("status", {
            stage: "syncing_canvas",
            message: "Syncing edits to the upstream canvas…",
          });

          // Write instruction and/or inline edited content back to upstream Canvas panel
          const writeRes = await page.evaluate(
            ({ nextContent, hasNextContent, nextInstruction }) => {
              const panel =
                document.querySelector("immersive-panel") ||
                document.querySelector("code-immersive-panel") ||
                document.querySelector('[data-test-id="canvas-panel"]') ||
                document.querySelector(".inline-preview-container");
              if (!panel) return { ok: false, status: 404, code: "NOT_FOUND", message: "The upstream canvas panel is not open" };

              panel.removeAttribute("data-canvas-sync-error");

              let touched = false;
              if (hasNextContent) {
                const editor =
                  panel.querySelector('textarea[data-test-id="canvas-editor"], textarea.canvas-editor') ||
                  panel.querySelector('immersive-editor .ProseMirror[contenteditable="true"], .ProseMirror[contenteditable="true"]') ||
                  panel.querySelector('[contenteditable="true"]');
                if (editor) {
                  editor.focus?.();
                  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
                    editor.value = nextContent;
                    editor.dispatchEvent(new Event("input", { bubbles: true }));
                    editor.dispatchEvent(new Event("change", { bubbles: true }));
                  } else {
                    editor.textContent = nextContent;
                    editor.dispatchEvent(new Event("input", { bubbles: true }));
                  }
                  touched = true;
                }
              }

              if (nextInstruction) {
                const instrInput =
                  panel.querySelector('[data-test-id="canvas-instruction-input"]') ||
                  panel.querySelector('input[aria-label*="Ask Gemini" i], input[aria-label*="修改"], textarea[data-test-id*="instruction"]') ||
                  document.querySelector('rich-textarea .ql-editor[contenteditable="true"], textarea[data-test-id="composer-input"]');
                if (instrInput) {
                  instrInput.focus?.();
                  if (instrInput.tagName === "TEXTAREA" || instrInput.tagName === "INPUT") {
                    instrInput.value = nextInstruction;
                    instrInput.dispatchEvent(new Event("input", { bubbles: true }));
                    instrInput.dispatchEvent(new Event("change", { bubbles: true }));
                  } else {
                    instrInput.textContent = nextInstruction;
                    instrInput.dispatchEvent(new Event("input", { bubbles: true }));
                  }
                  touched = true;
                }
              }

              const submitBtn =
                panel.querySelector('button[data-test-id="canvas-sync-submit"]') ||
                panel.querySelector('button[data-test-id="canvas-save"]') ||
                panel.querySelector('button[aria-label*="Sync" i], button[aria-label*="Apply" i], button[aria-label*="Save" i], button[aria-label*="同步"], button[aria-label*="应用"], button[aria-label*="保存"]') ||
                document.querySelector('button[data-test-id="send-button"], button[aria-label="Send message"]');
              if (submitBtn && !submitBtn.disabled) {
                submitBtn.click();
                touched = true;
              }

              if (!touched) {
                return { ok: false, status: 502, code: "PROXY_10808_ERROR", message: "The upstream canvas has no writable edit control" };
              }
              return { ok: true };
            },
            { nextContent: content, hasNextContent: hasContent, nextInstruction: cleanInstruction }
          );

          if (!writeRes?.ok) {
            throw createRelayError(
              writeRes?.status || 502,
              writeRes?.code || "PROXY_10808_ERROR",
              writeRes?.message || "Canvas write-back failed"
            );
          }

          const safePollMs = Math.max(15, Number(pollIntervalMs) || MUTATION_FALLBACK_POLL_MS);
          const deadline = Date.now() + Math.max(500, Number(timeoutMs) || DEFAULT_CHAT_TIMEOUT_MS);
          let latestCanvas = null;
          let lastEmittedContent = "";
          let stableTicks = 0;
          let hasObservedChange = false;

          while (!controller.signal.aborted) {
            if (Date.now() > deadline) {
              throw createRelayError(504, "UPSTREAM_TIMEOUT", "Canvas sync timed out. Please try again.");
            }
            if (isPageClosed(page)) {
              throw createRelayError(504, "UPSTREAM_TIMEOUT", "The upstream chat page was closed. Please try again.");
            }

            const panelSnap = await extractOpenCanvasPanel(page, {
              fallbackTitle: title || beforePanel?.title,
              fallbackKind: kind || beforePanel?.kind,
              fallbackLanguage: language || beforePanel?.language,
            });
            if (!panelSnap) {
              throw createRelayError(502, "PROXY_10808_ERROR", "The upstream canvas panel closed unexpectedly");
            }
            if (panelSnap.syncError) {
              throw createRelayError(502, "PROXY_10808_ERROR", panelSnap.syncError);
            }

            const resolvedCanvasId =
              String(canvasId || panelSnap.canvasId || beforePanel?.canvasId || "").trim() ||
              createStableId("cv", `${cleanCid}|${panelSnap.title}`);

            const canvasDto = {
              canvasId: resolvedCanvasId,
              title: panelSnap.title,
              language: panelSnap.language,
              kind: panelSnap.kind,
              content: panelSnap.content,
              isInteractive: panelSnap.isInteractive,
              openable: true,
            };

            if (panelSnap.isBusy || panelSnap.content !== baselineContent || hasContent) {
              hasObservedChange = true;
            }

            if (hasObservedChange) {
              latestCanvas = canvasDto;
              const diff = tracker.push({
                markdown: canvasDto.content,
                canvases: [canvasDto],
              });

              if (diff.deltaText || diff.textReset) {
                tripletEmitter.emitEvent("delta", {
                  delta: diff.deltaText,
                  reset: diff.textReset,
                  replaceFrom: diff.replaceFrom,
                });
              }

              if (canvasDto.content !== lastEmittedContent || diff.canvasesChanged) {
                lastEmittedContent = canvasDto.content;
                tripletEmitter.emitEvent("canvas", {
                  canvas: canvasDto,
                  canvases: [canvasDto],
                });
                stableTicks = 0;
              }

              if (!panelSnap.isBusy) {
                stableTicks += 1;
                if (stableTicks >= 2) break;
              } else {
                stableTicks = 0;
              }
            }

            if (controller.signal.aborted) break;
            await wakeup.wait(safePollMs, controller.signal);
          }

          const stopped = controller.signal.aborted;
          const finalCanvas = latestCanvas || {
            canvasId: String(canvasId || beforePanel?.canvasId || createStableId("cv", `${cleanCid}|${title}`)),
            title: title || beforePanel?.title || "Canvas",
            language: language || beforePanel?.language || "",
            kind: kind || beforePanel?.kind || "code",
            content: hasContent ? content : baselineContent,
            isInteractive: Boolean(beforePanel?.isInteractive),
            openable: true,
          };

          // Try reading latest model turn for client reconciliation
          let syncedTurn = null;
          if (!isPageClosed(page)) {
            const turnSnap = await readModelTurnSnapshotFromPage(page, {
              targetMode: turnIndex >= 0 ? "byTurnIndex" : "latest",
              turnIndex,
              beforeModelCount: 0,
            }).catch(() => null);
            if (turnSnap?.found && turnSnap?.rawTurn) {
              syncedTurn = await normalizeTurnWithGenUi(page, turnSnap.rawTurn, {
                runtime,
                userId,
                cid: cleanCid,
                turnIndex: turnSnap.turnIndex,
                resolveFrames: !stopped,
              }).catch(() => null);
            }
          }

          safeInvalidateConvCache(runtime, cleanCid);

          const donePayload = activeRecord.emitDoneOnce({
            stopped,
            turn: syncedTurn,
            extra: {
              canvas: finalCanvas,
              content: finalCanvas.content,
            },
          });

          return {
            ok: true,
            cid: cleanCid,
            requestId,
            stopped,
            canvas: finalCanvas,
            content: finalCanvas.content,
            turn: donePayload?.turn || syncedTurn,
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
        stopped: true,
        canvas: partialTurn.canvases?.[0] || null,
        content: partialTurn.markdown || "",
        turn: donePayload?.turn || partialTurn,
      };
    }

    // Kill any orphaned polling loop before the page is recycled.
    if (!controller.signal.aborted) {
      try {
        controller.abort("STREAM_CLEANUP");
      } catch {}
    }
    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
      ...(normalizedErr.reason ? { reason: normalizedErr.reason } : {}),
      ...(typeof normalizedErr.showRetry === "boolean" ? { showRetry: normalizedErr.showRetry } : {}),
      ...(normalizedErr.retryMode ? { retryMode: normalizedErr.retryMode } : {}),
      ...(normalizedErr.cid ? { cid: normalizedErr.cid } : {}),
      ...(Number.isInteger(normalizedErr.turnIndex) ? { turnIndex: normalizedErr.turnIndex } : {}),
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

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildDynamicCodeFence(content, language) {
  const matches = String(content).match(/`{3,}/g) || [];
  let maxLen = 2;
  for (const m of matches) {
    if (m.length > maxLen) maxLen = m.length;
  }
  const fence = "`".repeat(maxLen + 1);
  const lang = String(language || "").replace(/[^a-z0-9_+-]/gi, "");
  return `${fence}${lang}\n${content}\n${fence}`;
}

function resolveBaseStem(title, canvasId) {
  const cleaned = sanitizeMediaFilename(title || canvasId || "canvas", "canvas");
  return cleaned.replace(/\.[a-z0-9]{1,8}$/i, "") || "canvas";
}

export async function exportCanvas(
  runtime,
  {
    userId = "",
    cid = "",
    canvasId = "",
    title = "",
    language = "",
    kind = "",
    format = "",
    content = undefined,
    signal = null,
  } = {}
) {
  // Strict 4-format enum validation BEFORE any upstream call
  const validFormat = validateCanvasExportFormat(format);

  let resolvedContent = typeof content === "string" ? content : "";
  let resolvedTitle = String(title || "").trim();
  let resolvedLanguage = String(language || "").trim().toLowerCase();
  let resolvedKind = String(kind || "").trim().toLowerCase();
  let resolvedCanvasId = String(canvasId || "").trim();

  if (!resolvedContent && cid && runtime) {
    const opened = await openCanvas(runtime, {
      userId,
      cid,
      canvasId: resolvedCanvasId,
      title: resolvedTitle,
      kind: resolvedKind,
      language: resolvedLanguage,
      signal,
    });
    resolvedContent = String(opened?.canvas?.content || opened?.content || "");
    resolvedTitle = resolvedTitle || String(opened?.canvas?.title || "");
    resolvedLanguage = resolvedLanguage || String(opened?.canvas?.language || "").toLowerCase();
    resolvedKind = resolvedKind || String(opened?.canvas?.kind || "").toLowerCase();
    resolvedCanvasId = resolvedCanvasId || String(opened?.canvas?.canvasId || "");
  }

  if (!resolvedContent) {
    throw createRelayError(400, "NOT_FOUND", "Missing canvas content to export");
  }

  const stem = resolveBaseStem(resolvedTitle, resolvedCanvasId);
  const trimmed = resolvedContent.trim();
  let filename = "";
  let mimeType = "";
  let output = "";

  if (validFormat === "markdown") {
    filename = sanitizeMediaFilename(`${stem}.md`, "canvas.md");
    mimeType = "text/markdown; charset=utf-8";
    const isAlreadyMarkdown =
      resolvedKind === "document" ||
      resolvedKind === "markdown" ||
      resolvedLanguage === "markdown" ||
      resolvedLanguage === "md";
    output = isAlreadyMarkdown ? resolvedContent : buildDynamicCodeFence(resolvedContent, resolvedLanguage || resolvedKind);
  } else if (validFormat === "html") {
    filename = sanitizeMediaFilename(`${stem}.html`, "canvas.html");
    mimeType = "text/html; charset=utf-8";
    if (/^<!doctype\s+html\b|^<html\b/i.test(trimmed)) {
      output = resolvedContent;
    } else if (resolvedKind === "svg" || /^<svg\b/i.test(trimmed)) {
      output = [
        "<!DOCTYPE html>",
        '<html lang="en">',
        "<head>",
        '  <meta charset="utf-8">',
        `  <title>${escapeHtml(resolvedTitle || stem)}</title>`,
        "  <style>body{margin:0;padding:24px;display:flex;justify-content:center;align-items:center;min-height:100vh;background:#fff;}</style>",
        "</head>",
        `<body>${resolvedContent}</body>`,
        "</html>",
      ].join("\n");
    } else {
      output = [
        "<!DOCTYPE html>",
        '<html lang="en">',
        "<head>",
        '  <meta charset="utf-8">',
        `  <title>${escapeHtml(resolvedTitle || stem)}</title>`,
        "  <style>body{font-family:system-ui,-apple-system,sans-serif;max-width:900px;margin:32px auto;padding:0 20px;line-height:1.65;color:#1f1f1f;}pre{background:#f5f7fa;padding:16px;border-radius:8px;overflow:auto;}</style>",
        "</head>",
        `<body><h1>${escapeHtml(resolvedTitle || stem)}</h1><pre><code>${escapeHtml(resolvedContent)}</code></pre></body>`,
        "</html>",
      ].join("\n");
    }
  } else if (validFormat === "source") {
    const spec = SOURCE_FORMAT_TABLE[resolvedLanguage] || SOURCE_FORMAT_TABLE[resolvedKind] || {
      ext: "txt",
      mime: "text/plain; charset=utf-8",
    };
    filename = sanitizeMediaFilename(`${stem}.${spec.ext}`, `canvas.${spec.ext}`);
    mimeType = spec.mime;
    output = resolvedContent;
  } else {
    // document format: UTF-8 Word-compatible Office HTML document (pure memory, zero disk writes)
    filename = sanitizeMediaFilename(`${stem}.doc`, "canvas.doc");
    mimeType = "application/msword; charset=utf-8";
    const paragraphs = resolvedContent
      .split(/\r?\n\r?\n/)
      .map((block) => `<p>${escapeHtml(block).replace(/\r?\n/g, "<br>")}</p>`)
      .join("\n");
    output = [
      '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">',
      "<head>",
      '  <meta charset="utf-8">',
      `  <title>${escapeHtml(resolvedTitle || stem)}</title>`,
      "  <style>body{font-family:'Segoe UI',Calibri,sans-serif;font-size:11pt;line-height:1.6;color:#202124;}h1{font-size:18pt;margin-bottom:12pt;}</style>",
      "</head>",
      `<body><h1>${escapeHtml(resolvedTitle || stem)}</h1>${paragraphs}</body>`,
      "</html>",
    ].join("\n");
  }

  return {
    ok: true,
    cid: normalizeCid(cid),
    canvasId: resolvedCanvasId,
    format: validFormat,
    filename,
    mimeType,
    content: output,
    byteLength: Buffer.byteLength(output, "utf8"),
  };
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
            stallTimeoutMs: 120_000,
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

    // Kill any orphaned polling loop before the page is recycled.
    if (!controller.signal.aborted) {
      try {
        controller.abort("STREAM_CLEANUP");
      } catch {}
    }
    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
      ...(normalizedErr.reason ? { reason: normalizedErr.reason } : {}),
      ...(typeof normalizedErr.showRetry === "boolean" ? { showRetry: normalizedErr.showRetry } : {}),
      ...(normalizedErr.retryMode ? { retryMode: normalizedErr.retryMode } : {}),
      ...(normalizedErr.cid ? { cid: normalizedErr.cid } : {}),
      ...(Number.isInteger(normalizedErr.turnIndex) ? { turnIndex: normalizedErr.turnIndex } : {}),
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

const ACCOUNT_CONSENT_SELECTORS = [
  "drive-share-confirmation-dialog",
  "extension-opt-in",
  "workspace-extension-opt-in",
  "photos-consent-card",
  "mcp-consent-card",
  "gmail-consent-card",
  "drive-consent-card",
  "[data-test-id*='drive-share']",
  "[data-test-id*='extension-opt-in']",
  "[data-test-id*='workspace-extension']",
  "[data-test-id*='photos-consent']",
  "[data-test-id*='mcp-consent']",
].join(", ");

/**
 * Shared-slot consent guard: a non-admin on a shared Google account may
 * answer sandbox-local task cards, but affirmative clicks on Google
 * account-level consent surfaces (Drive/Gmail/Workspace/Photos/extension/
 * MCP/sharing) are admin-only. Checked from request metadata AND the live
 * DOM before any click, so a lying client cannot bypass it.
 */
export async function assertSharedSlotConsentAllowed(page, {
  isSharedSlot = false,
  userRole = "",
  cardKind = "",
  cardTitle = "",
  actionLabel = "",
  decision = "",
  skipDomScan = false,
} = {}) {
  const user = { role: userRole };
  if (!isSharedSlotConsentBlocked({ isSharedSlot, user, cardKind, cardTitle, actionLabel, decision })) {
    // Metadata alone does not prove account-level; still DOM-scan below when
    // shared + non-admin + affirmative.
    if (!isSharedSlot || userRole === "admin") return;
    const affirmative = decision ? decision === "allow" : !/^(deny|decline|no|no thanks|cancel|dismiss|reject|not now|skip|close)\b/i.test(String(actionLabel || "").trim());
    if (!affirmative || skipDomScan || !page || typeof page.evaluate !== "function") return;
  } else {
    throw createRelayError(
      403,
      "SHARED_SLOT_ADMIN_ONLY",
      "This Google account consent can only be approved by an administrator on a shared slot.",
    );
  }
  const found = await page
    .evaluate((sel) => {
      for (const el of document.querySelectorAll(sel)) {
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0) {
          return el.tagName.toLowerCase();
        }
      }
      return "";
    }, ACCOUNT_CONSENT_SELECTORS)
    .catch(() => "");
  if (found) {
    throw createRelayError(
      403,
      "SHARED_SLOT_ADMIN_ONLY",
      "This Google account consent can only be approved by an administrator on a shared slot.",
    );
  }
}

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
    mode = "",
    requestId: rawRequestId = "",
    signal = null,
    timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
    pollIntervalMs = MUTATION_FALLBACK_POLL_MS,
    heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
    isSharedSlot = false,
    userRole = "",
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
      async (execRuntime = runtime, taskControls = null) => {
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
        const confirmClickTag = `gem-confirm-${crypto.randomBytes(6).toString("hex")}`;
        try {
          await navigatePageIfNeeded(page, runtime, {
            cid: cleanCid,
            waitSelector: "remy-confirmation-card-v2, action-card, model-response",
            signal: controller.signal,
          });
          await assertSharedSlotConsentAllowed(page, {
            isSharedSlot,
            userRole,
            cardKind: "remy-confirmation-card-v2",
            decision: validDecision,
          });

          const nativeX11Display = activeRt.nativeX11Display || "";
          wakeup = createWakeupChannel();
          observerHandle = nativeX11Display
            ? { hasRealBridge: false, disconnect: async () => {} }
            : await attachPageMutationObserver(page, () => wakeup.trigger());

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
              if (opts.deferClick) {
                btn.setAttribute("data-gem-confirm-target", opts.clickTag);
                btn.scrollIntoView?.({ block: "center", behavior: "instant" });
              } else {
                btn.click();
              }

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
              deferClick: Boolean(nativeX11Display),
              clickTag: confirmClickTag,
            }
          );

          if (!clickRes?.ok) {
            throw createRelayError(404, "NOT_FOUND", clickRes?.message || "Could not find the action card awaiting confirmation");
          }

          if (nativeX11Display) {
            let clicked = false;
            try {
              const lockFn =
                activeRt.pool?.withX11InputLock?.bind(activeRt.pool) ||
                activeRt.withX11InputLock?.bind(activeRt) ||
                null;
              clicked = await x11ClickElementOnPage(page, {
                display: nativeX11Display,
                selector: `[data-gem-confirm-target="${confirmClickTag}"]`,
                withLock: lockFn,
                signal: controller.signal,
                verifyDelivery: true,
              }).catch(() => false);
              if (!clicked && !controller.signal.aborted && typeof page.locator === "function") {
                clicked = await page
                  .locator(`[data-gem-confirm-target="${confirmClickTag}"]`)
                  .first()
                  .click({ timeout: 5000 })
                  .then(() => true)
                  .catch(() => false);
              }
              if (!clicked && !controller.signal.aborted) {
                clicked = await page
                  .evaluate((tag) => {
                    const el = document.querySelector(`[data-gem-confirm-target="${tag}"]`);
                    if (!el) return false;
                    el.click();
                    return true;
                  }, confirmClickTag)
                  .catch(() => false);
              }
            } finally {
              await page
                .evaluate((tag) => {
                  document.querySelectorAll(`[data-gem-confirm-target="${tag}"]`).forEach((el) => {
                    el.removeAttribute("data-gem-confirm-target");
                  });
                }, confirmClickTag)
                .catch(() => {});
            }
            if (!clicked) {
              throw createRelayError(502, "UPSTREAM_BUSY", "Failed to trigger the action confirmation click. Please try again.");
            }
          }

          const beforeModelCount = Number(clickRes.beforeModelCount) || 0;
          const baseTurnIndex = Number(clickRes.turnIndex) || 0;
          activeRecord.turnIndex = baseTurnIndex;
          const previousFingerprint = fingerprintRawTurn(clickRes.beforeRawTurn);
          const isTaskPage =
            normalizeChatMode(mode) === "task" ||
            (await page
              .evaluate(() =>
                Boolean(
                  document.querySelector(
                    "computer-use-action-menu, computer-use-panel, vnc-viewer, remy-plan-pill, .remy-plan-pill, remy-goal-status-footer, agentic-plan-card"
                  )
                )
              )
              .catch(() => false));
          const isTaskConfirm = Boolean(isTaskPage && validDecision === "allow");
          const effectiveConfirmTimeoutMs = isTaskConfirm ? Math.max(timeoutMs, DEFAULT_TASK_TIMEOUT_MS) : timeoutMs;
          const loopStartMs = Date.now();

          tripletEmitter.emitEvent("status", {
            stage: validDecision === "allow" ? "executing_action" : "cancelling_action",
            message: validDecision === "allow" ? "Allowed. Syncing task output…" : "Action denied. Syncing state…",
          });

          taskControls?.extendTimeout?.(effectiveConfirmTimeoutMs + 30_000);
          const loopRes = await runPageStreamingLoop({
            runtime,
            page,
            tripletEmitter,
            controller,
            tracker,
            activeRecord,
            wakeup,
            pollIntervalMs: nativeX11Display ? Math.min(Number(pollIntervalMs) || 120, 120) : pollIntervalMs,
            timeoutMs: effectiveConfirmTimeoutMs,
            onDeadlineExtended: (remainingMs) => taskControls?.extendTimeout?.(remainingMs),
            stallTimeoutMs: isTaskConfirm ? 0 : 45_000,
            isTaskMode: isTaskConfirm,
            stableTicksRequired: isTaskConfirm ? 4 : 2,
            previousFingerprint,
            expectChange: true,
            readSnapshot: async () => {
              const elapsedMs = Date.now() - loopStartMs;
              const latestSnap = await readModelTurnSnapshotFromPage(page, {
                targetMode: "latest",
                beforeModelCount,
                isTaskMode: isTaskConfirm,
                elapsedMs,
              });
              if (latestSnap?.found) return latestSnap;
              return readModelTurnSnapshotFromPage(page, {
                targetMode: "byTurnIndex",
                turnIndex: baseTurnIndex,
                isTaskMode: isTaskConfirm,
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
        allowExtendedTimeout: true,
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

    // Kill any orphaned polling loop before the page is recycled.
    if (!controller.signal.aborted) {
      try {
        controller.abort("STREAM_CLEANUP");
      } catch {}
    }
    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
      ...(normalizedErr.reason ? { reason: normalizedErr.reason } : {}),
      ...(typeof normalizedErr.showRetry === "boolean" ? { showRetry: normalizedErr.showRetry } : {}),
      ...(normalizedErr.retryMode ? { retryMode: normalizedErr.retryMode } : {}),
      ...(normalizedErr.cid ? { cid: normalizedErr.cid } : {}),
      ...(Number.isInteger(normalizedErr.turnIndex) ? { turnIndex: normalizedErr.turnIndex } : {}),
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
    isSharedSlot = false,
    userRole = "",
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
  if (isSharedSlotConsentBlocked({
    isSharedSlot,
    user: { role: userRole },
    cardKind: reqCardKind,
    cardTitle: reqCardTitle,
    actionLabel: reqActionLabel,
  })) {
    throw createRelayError(
      403,
      "SHARED_SLOT_ADMIN_ONLY",
      "This Google account consent can only be approved by an administrator on a shared slot.",
    );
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
      async (execRuntime = runtime, taskControls = null) => {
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
        const nativeX11Display = activeRt.nativeX11Display || "";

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

          await assertSharedSlotConsentAllowed(page, {
            isSharedSlot,
            userRole,
            cardKind: reqCardKind,
            cardTitle: reqCardTitle,
            actionLabel: reqActionLabel,
            skipDomScan: isElicitationRequest,
          });

          wakeup = createWakeupChannel();
          observerHandle = nativeX11Display
            ? { hasRealBridge: false, disconnect: async () => {} }
            : await attachPageMutationObserver(page, () => wakeup.trigger());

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

            const effectiveElicitTimeoutMs = Math.max(timeoutMs, DEFAULT_TASK_TIMEOUT_MS);
            taskControls?.extendTimeout?.(effectiveElicitTimeoutMs + 30_000);
            const loopRes = await runPageStreamingLoop({
              runtime,
              page,
              tripletEmitter,
              controller,
              tracker,
              activeRecord,
              wakeup,
              pollIntervalMs: nativeX11Display ? Math.min(Number(pollIntervalMs) || 120, 120) : pollIntervalMs,
              timeoutMs: effectiveElicitTimeoutMs,
              onDeadlineExtended: (remainingMs) => taskControls?.extendTimeout?.(remainingMs),
              stallTimeoutMs: 0,
              isTaskMode: true,
              stableTicksRequired: 4,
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
                              'button[aria-label*="Stop" i], button[aria-label*="停止"], button[aria-label*="Cancel task" i], button[aria-label*="取消任务"], button[data-test-id="stop-button"], button.stop-button, button.stop-task-button'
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

          const effectiveInteractTimeoutMs = isTaskFollowup
            ? Math.max(timeoutMs, DEFAULT_TASK_TIMEOUT_MS)
            : timeoutMs;
          taskControls?.extendTimeout?.(effectiveInteractTimeoutMs + 30_000);
          const loopRes = await runPageStreamingLoop({
            runtime,
            page,
            tripletEmitter,
            controller,
            tracker,
            activeRecord,
            wakeup,
            pollIntervalMs: nativeX11Display ? Math.min(Number(pollIntervalMs) || 120, 120) : pollIntervalMs,
            timeoutMs: effectiveInteractTimeoutMs,
            onDeadlineExtended: (remainingMs) => taskControls?.extendTimeout?.(remainingMs),
            stallTimeoutMs: 0,
            isTaskMode: isTaskFollowup,
            stableTicksRequired: isTaskFollowup ? 4 : 2,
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
        allowExtendedTimeout: true,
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

    // Kill any orphaned polling loop before the page is recycled.
    if (!controller.signal.aborted) {
      try {
        controller.abort("STREAM_CLEANUP");
      } catch {}
    }
    const normalizedErr = normalizeActionError(err);
    tripletEmitter.emitEvent("error", {
      code: normalizedErr.code,
      status: normalizedErr.status,
      message: normalizedErr.message,
      ...(normalizedErr.reason ? { reason: normalizedErr.reason } : {}),
      ...(typeof normalizedErr.showRetry === "boolean" ? { showRetry: normalizedErr.showRetry } : {}),
      ...(normalizedErr.retryMode ? { retryMode: normalizedErr.retryMode } : {}),
      ...(normalizedErr.cid ? { cid: normalizedErr.cid } : {}),
      ...(Number.isInteger(normalizedErr.turnIndex) ? { turnIndex: normalizedErr.turnIndex } : {}),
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

/** Map a direct generated-file stream failure: only 401/login-wall is auth
 * expiry; expired ephemeral URLs are 410 fetch-retry, never 401. */
export function classifyGeneratedFileStreamFailure(status, { authExpired = false } = {}) {
  const st = Number(status) || 0;
  if (authExpired || st === 401) {
    return { status: 401, code: "SLOT_AUTH_EXPIRED", retryMode: "generate" };
  }
  if (st === 403 || st === 404 || st === 410) {
    return { status: 410, code: "MEDIA_TOKEN_EXPIRED", retryMode: "fetch" };
  }
  return { status: 502, code: "UPSTREAM_BUSY", retryMode: "fetch" };
}

const ZIP_MAGIC_FORMATS = new Set(["pptx", "docx", "xlsx", "zip", "epub", "odt", "ods", "odp"]);
const LEGACY_OFFICE_FORMATS = new Set(["doc", "xls", "ppt"]);
const OFFICE_FORMATS = new Set(["doc", "docx", "xls", "xlsx", "ppt", "pptx"]);

function createInvalidGeneratedFileError(message) {
  const err = createRelayError(502, "UPSTREAM_BUSY", message);
  err.retryMode = "fetch";
  return err;
}

/**
 * Magic-byte gate before the 1-day cache:
 * - OOXML/ZIP formats require PK (0x50 0x4B) ZIP signature.
 * - Legacy doc/xls/ppt require OLE2 (D0 CF 11 E0), ZIP (OOXML served under
 *   legacy extension), RTF ({\rtf), or Office-XML — explicitly rejecting
 *   <!doctype html / <html sign-in or error pages.
 * - PDF requires %PDF.
 */
export function assertGeneratedFileMagic(buffer, { filename = "", format = "" } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const formats = new Set(
    [normalizeFileFormatBadge(format) || normalizeFormat(format), normalizeFormat(extensionOf(filename))].filter(Boolean)
  );
  const isZip = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08));
  const isOle2 = buf.length >= 4 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;
  const head = buf.subarray(0, 1024).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
  const isHtml = head.startsWith("<!doctype html") || head.startsWith("<html");
  const isRtf = head.startsWith("{\\rtf");
  const isOfficeXml =
    !isHtml &&
    (head.startsWith("<?xml") || /^<(?:w:worddocument|workbook|pkg:package)\b/.test(head)) &&
    /(?:schemas-microsoft-com:office|mso-application|worddocument|spreadsheetml|presentationml|office:spreadsheet|schemas\.openxmlformats\.org|schemas\.microsoft\.com\/office)/i.test(head);

  for (const fmt of formats) {
    if (ZIP_MAGIC_FORMATS.has(fmt) && !isZip) {
      throw createInvalidGeneratedFileError(`The upstream ${fmt} download was not a valid file`);
    }
    if (LEGACY_OFFICE_FORMATS.has(fmt) && (isHtml || !(isOle2 || isZip || isRtf || isOfficeXml))) {
      throw createInvalidGeneratedFileError(`The upstream ${fmt} download was not a valid file`);
    }
    if (fmt === "pdf" && buf.subarray(0, 4).toString("latin1") !== "%PDF") {
      throw createInvalidGeneratedFileError("The upstream pdf download was not a valid file");
    }
  }
  return true;
}

function isValidGeneratedFileBytes(buffer, { filename = "", format = "" } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (!buf.length) return false;
  try {
    assertGeneratedFileMagic(buf, { filename, format });
    const fmt = normalizeFileFormatBadge(format) || normalizeFormat(format) || normalizeFormat(extensionOf(filename));
    if (!["html", "htm", "json", "txt", "md", "markdown"].includes(fmt)) {
      const head = buf.subarray(0, 512).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
      if (head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith(")]}'")) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Upstream suggestedFilename is often generic ("download"); when it
 * lacks a known extension but the requested name has one (.pptx),
 * keep the requested name so Content-Type/Disposition stay correct.
 */
export function preserveRequestedFilename(suggested = "", requested = "", fallback = "") {
  const cleanSuggested = String(suggested || "").trim();
  const cleanRequested = String(requested || "").trim();
  const suggestedExt = normalizeFormat(extensionOf(cleanSuggested));
  const requestedExt = normalizeFormat(extensionOf(cleanRequested));
  const suggestedStem = cleanSuggested.replace(/\.[^.]+$/, "").trim().toLowerCase();
  if (
    cleanRequested &&
    requestedExt &&
    (!suggestedExt ||
      suggestedExt === "bin" ||
      // Generic upstream names ("download", Chromium's "download.txt")
      // must not clobber the known requested extension.
      (["download", "file", "untitled"].includes(suggestedStem) &&
        suggestedExt !== requestedExt))
  ) {
    return cleanRequested;
  }
  return cleanSuggested || cleanRequested || String(fallback || "").trim();
}

/**
 * Structure-only DOM probe for missing generated files. Logs tag counts,
 * test-id kinds, reduced button-label kinds, anchor host+first-segment,
 * shadow-host counts, and panel state — never raw text, URLs, or query
 * strings — so H1 (canvas) / H2 (missed chip) / H3 (nothing produced)
 * can be told apart from production logs safely.
 */
export function sanitizeFileDomProbe(raw = {}) {
  const cleanCountMap = (obj) => {
    const out = {};
    if (obj && typeof obj === "object") {
      for (const [k, v] of Object.entries(obj).slice(0, 40)) {
        const key = String(k).toLowerCase();
        if (!/^[a-z][a-z0-9-]*$/.test(key)) continue;
        out[key.slice(0, 40)] = Math.min(999, Number(v) || 0);
      }
    }
    return out;
  };
  const cleanList = (arr, max = 40) =>
    (Array.isArray(arr) ? arr : [])
      .map((v) => String(v).toLowerCase())
      .filter((v) => /^[a-z0-9][a-z0-9._-]*$/.test(v) && !v.includes(".."))
      .map((v) => v.slice(0, 40))
      .slice(0, max);
  return {
    turnTags: cleanCountMap(raw.turnTags),
    siblingTags: cleanCountMap(raw.siblingTags),
    panelTags: cleanCountMap(raw.panelTags),
    overlayTags: cleanCountMap(raw.overlayTags),
    shadowHosts: Math.min(999, Number(raw.shadowHosts) || 0),
    shadowHostTags: cleanList(raw.shadowHostTags),
    testIds: cleanList(raw.testIds),
    buttons: (Array.isArray(raw.buttons) ? raw.buttons : []).slice(0, 40).map((b) => ({
      kind: ["download", "export", "share", "pdf", "docs", "print", "copy", "other"].includes(b?.kind)
        ? b.kind
        : "other",
      hasExt: Boolean(b?.hasExt),
      ext: /^[a-z0-9]{2,6}$/.test(String(b?.ext || "").toLowerCase())
        ? String(b.ext).toLowerCase()
        : "",
    })),
    anchors: (Array.isArray(raw.anchors) ? raw.anchors : []).slice(0, 40).map((a) => ({
      host: String(a?.host || "").toLowerCase().replace(/[^a-z0-9.-]/g, "").slice(0, 40),
      firstSegment: String(a?.firstSegment || "").toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 40),
      hasDownload: Boolean(a?.hasDownload),
    })),
    panelOpen: Boolean(raw.panelOpen),
    panelSizeBucket: ["none", "small", "medium", "large"].includes(raw.panelSizeBucket)
      ? raw.panelSizeBucket
      : "none",
    iframeHosts: cleanList(raw.iframeHosts, 10),
  };
}

export async function collectFileDomProbe(page, turnIdx = -1) {
  if (!page || typeof page.evaluate !== "function" || isPageClosed(page)) return null;
  const raw = await page
    .evaluate((tIdx) => {
      const tagCounts = (scope) => {
        const counts = {};
        if (!scope) return counts;
        const stack = [scope];
        let visited = 0;
        while (stack.length && visited < 3000) {
          const cur = stack.pop();
          if (!cur) continue;
          visited += 1;
          if (cur.nodeType === 1) {
            const tag = String(cur.tagName || "").toLowerCase();
            if (tag.includes("-")) counts[tag] = (counts[tag] || 0) + 1;
          }
          if (cur.shadowRoot) stack.push(cur.shadowRoot);
          if (cur.children) for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
        }
        return Object.fromEntries(Object.entries(counts).slice(0, 40));
      };
      const turns = Array.from(
        document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
      );
      const modelTurns = turns.filter(
        (t) => t.tagName.toLowerCase() === "model-response" || t.getAttribute("data-role") === "model"
      );
      const turn = (Number.isInteger(tIdx) && turns[tIdx]) || modelTurns[modelTurns.length - 1] || null;
      const container = turn?.closest("conversation-container") || turn?.parentElement || null;
      const panel = document.querySelector("immersive-panel, code-immersive-panel");
      const overlay = document.querySelector(
        "[role='menu'], .cdk-overlay-container, mat-menu, [data-test-id*='export-menu']"
      );
      let shadowHosts = 0;
      const shadowHostTags = [];
      const stack = [document.body];
      let visited = 0;
      while (stack.length && visited < 3000) {
        const cur = stack.pop();
        if (!cur) continue;
        visited += 1;
        if (cur.shadowRoot) {
          shadowHosts += 1;
          const tag = String(cur.tagName || "").toLowerCase();
          if (tag && !shadowHostTags.includes(tag)) shadowHostTags.push(tag);
          stack.push(cur.shadowRoot);
        }
        if (cur.children) for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
      }
      const testIds = [];
      for (const el of document.querySelectorAll("[data-test-id]")) {
        const v = String(el.getAttribute("data-test-id") || "");
        if (/file|download|export|share|canvas|immersive|artifact/i.test(v) && !testIds.includes(v)) {
          testIds.push(v);
        }
        if (testIds.length >= 40) break;
      }
      const buttons = Array.from(document.querySelectorAll("button[aria-label]"))
        .slice(0, 80)
        .map((b) => {
          const label = String(b.getAttribute("aria-label") || "").toLowerCase();
          const kind = /download|下载/.test(label)
            ? "download"
            : /export|导出/.test(label)
              ? "export"
              : /share|分享/.test(label)
                ? "share"
                : /pdf/.test(label)
                  ? "pdf"
                  : /docs|文档/.test(label)
                    ? "docs"
                    : /print|打印/.test(label)
                      ? "print"
                      : /copy|复制/.test(label)
                        ? "copy"
                        : "other";
          const extMatch = label.match(/\.([a-z0-9]{2,6})\b/);
          return { kind, hasExt: Boolean(extMatch), ext: extMatch ? extMatch[1] : "" };
        })
        .filter((b) => b.kind !== "other" || b.hasExt)
        .slice(0, 40);
      const anchors = Array.from(document.querySelectorAll("a[href]"))
        .slice(0, 80)
        .map((a) => {
          try {
            const u = new URL(a.href);
            return {
              host: u.hostname,
              firstSegment: u.pathname.split("/").filter(Boolean)[0] || "",
              hasDownload: a.hasAttribute("download"),
            };
          } catch {
            return { host: "", firstSegment: "", hasDownload: a.hasAttribute("download") };
          }
        })
        .filter((a) => /google|drive|docs/.test(a.host) || a.hasDownload)
        .slice(0, 40);
      const panelTextLen = panel ? String(panel.textContent || "").length : 0;
      const iframeHosts = Array.from(document.querySelectorAll("iframe[src]"))
        .map((f) => {
          try { return new URL(f.src).hostname; } catch { return ""; }
        })
        .filter(Boolean)
        .slice(0, 10);
      return {
        turnTags: tagCounts(turn),
        siblingTags: tagCounts(container),
        panelTags: tagCounts(panel),
        overlayTags: tagCounts(overlay),
        shadowHosts,
        shadowHostTags,
        testIds,
        buttons,
        anchors,
        panelOpen: Boolean(panel),
        panelSizeBucket: !panel ? "none" : panelTextLen < 500 ? "small" : panelTextLen < 5000 ? "medium" : "large",
        iframeHosts,
      };
    }, turnIdx)
    .catch(() => null);
  if (!raw) return null;
  const probe = sanitizeFileDomProbe(raw);
  console.warn("[slot-chat] file_dom_probe", JSON.stringify(probe));
  return probe;
}

const prefetchInFlight = new Set();

/**
 * Auto-fetch every ready generated/canvas file in `turns` into the 30-day
 * server cache (fire-and-forget friendly; sequential to avoid queue
 * pileup). Cache hits are skipped without touching the browser, and
 * access never resets the expiry countdown.
 */
export async function prefetchGeneratedFiles(
  runtime,
  { userId = "", ownerUserId = "", cid = "", turns = [] } = {}
) {
  const cleanCid = normalizeCid(cid);
  if (!runtime || !cleanCid || !Array.isArray(turns)) return { fetched: 0, skipped: 0 };
  const owner = String(ownerUserId || userId || "");
  const cache = runtime.generatedFileCache || getGeneratedFileCache();
  let fetched = 0;
  let skipped = 0;
  for (const turn of turns) {
    const files = Array.isArray(turn?.generatedFiles) ? turn.generatedFiles : [];
    for (const rawFile of files) {
      if (!rawFile || rawFile.extractionState === "pending" || rawFile.extractionState === "unresolved") continue;
      if (String(rawFile.source || "").toLowerCase() === "local-reply" || rawFile.localExport) continue;
      const file = healGeneratedFileMetadata(rawFile, {
        cid: cleanCid,
        turnIndex: Number.isInteger(turn.turnIndex) ? turn.turnIndex : -1,
        fileIndex: Number.isInteger(rawFile.fileIndex) ? rawFile.fileIndex : 0,
      });
      const identity = {
        ownerUserId: owner,
        slotId: String(runtime.slotId || ""),
        cid: cleanCid,
        turnIndex: Number.isInteger(turn.turnIndex) ? turn.turnIndex : -1,
        fileIndex: Number.isInteger(file.fileIndex) ? file.fileIndex : 0,
        fileId: String(file.fileId || file.mediaId || ""),
        canvasId: String(file.canvasId || ""),
        source: String(file.source || ""),
        format: String(file.format || extensionOf(file.filename || "")),
        filename: String(file.filename || ""),
      };
      if (cache.get(identity)) { skipped += 1; continue; }
      const flightKey = generatedFileCacheKey(identity);
      if (prefetchInFlight.has(flightKey)) { skipped += 1; continue; }
      prefetchInFlight.add(flightKey);
      try {
        const canvas =
          (Array.isArray(turn.canvases) ? turn.canvases : []).find(
            (c) => file.canvasId && c.canvasId === file.canvasId
          ) ||
          (Array.isArray(turn.canvases) ? turn.canvases[file.blockIndex || 0] : null);
        await downloadGeneratedFile(runtime, {
          userId: owner,
          ownerUserId: owner,
          cid: cleanCid,
          turnIndex: identity.turnIndex,
          fileIndex: identity.fileIndex,
          filename: identity.filename,
          source: identity.source,
          fileId: identity.fileId,
          canvasId: identity.canvasId,
          format: identity.format,
          title: String(canvas?.title || file.name || ""),
          blockIndex: Number.isInteger(file.blockIndex) ? file.blockIndex : 0,
          chipLocator: file.chipLocator || null,
          canvasContent: String(canvas?.content || ""),
          previewTable: file.previewTable || null,
          timeoutMs: 45_000,
          onStreamReady: async ({ stream }) => {
            for await (const _chunk of stream) { /* cache layer buffers */ }
          },
        });
        fetched += 1;
      } catch {
        skipped += 1;
      } finally {
        prefetchInFlight.delete(flightKey);
      }
    }
  }
  return { fetched, skipped };
}

export function schedulePrefetchGeneratedFiles(runtime, opts = {}) {
  const promise = prefetchGeneratedFiles(runtime, opts).catch(() => null);
  promise.catch?.(() => {});
  return promise;
}

/**
 * Try Gemini's own Canvas export: open Share/Export in the panel and
 * click an item matching the requested format / download. Returns
 * { buffer, filename } on a captured download, { docUrl } when Export
 * to Docs/Sheets/Slides opened a Google doc, or null.
 */
const NATIVE_EXPORT_FORMAT_ALIASES = Object.freeze({
  md: ["md", "markdown"],
  txt: ["txt", "plain text", "text"],
  docx: ["docx", "word"],
  doc: ["doc", "word"],
  xlsx: ["xlsx", "excel"],
  xls: ["xls", "excel"],
  pptx: ["pptx", "powerpoint"],
  ppt: ["ppt", "powerpoint"],
  html: ["html", "web page", "webpage"],
  pdf: ["pdf"],
  csv: ["csv"],
  tsv: ["tsv"],
  json: ["json"],
  zip: ["zip"],
});

/** Menu-label aliases for a native canvas export format (md <-> Markdown). */
export function nativeExportFormatAliases(format = "") {
  const fmt = normalizeFileFormatBadge(format) || normalizeFormat(format);
  return NATIVE_EXPORT_FORMAT_ALIASES[fmt] || (fmt ? [fmt] : []);
}

async function attemptNativeCanvasExport(page, { format = "", timeoutMs = 12_000, allowDocsExport = false } = {}) {
  const fmt = normalizeFileFormatBadge(format) || normalizeFormat(format);
  const opened = await page
    .evaluate(() => {
      const panel = document.querySelector(
        "immersive-panel, code-immersive-panel, [data-test-id='canvas-panel']"
      );
      if (!panel) return false;
      const buttons = Array.from(panel.querySelectorAll("button"));
      const exportBtn = buttons.find((b) =>
        /share|export|download|分享|导出|下载/i.test(
          `${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`
        )
      );
      if (!exportBtn) return false;
      exportBtn.click();
      return true;
    })
    .catch(() => false);
  if (!opened) return null;
  await new Promise((r) => { const t = setTimeout(r, 600); t.unref?.(); });

  const itemTag = `gem-canvas-export-${crypto.randomBytes(6).toString("hex")}`;
  const found = await page
    .evaluate(
      ({ wantedFormat, wantedAliases, tag, allowDocs }) => {
        const items = Array.from(
          document.querySelectorAll(
            "[role='menuitem'], [role='option'], mat-menu button, .cdk-overlay-container button, [data-test-id*='export'] button"
          )
        );
        const scored = items
          .map((el) => {
            const text = String(el.textContent || el.getAttribute("aria-label") || "").toLowerCase();
            const matchesAlias = (alias) => {
              const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(text);
            };
            let score = -1;
            if (wantedFormat && (wantedAliases || [wantedFormat]).some(matchesAlias)) score = 100;
            else if (/download|下载/.test(text)) score = 60;
            else if (/pdf/.test(text)) score = 50;
            else if (/export|导出/.test(text)) score = 40;
            if (/docs|sheets|slides/.test(text)) score = allowDocs ? Math.min(score, 20) : -1;
            return { el, score, text };
          })
          .filter((x) => x.score >= 0)
          .sort((a, b) => b.score - a.score);
        if (!scored.length) return null;
        scored[0].el.setAttribute("data-gem-export-target", tag);
        return { score: scored[0].score };
      },
      { wantedFormat: fmt, wantedAliases: nativeExportFormatAliases(fmt), tag: itemTag, allowDocs: allowDocsExport }
    )
    .catch(() => null);
  if (!found) return null;

  const context = page.context?.();
  const newPagePromise = context?.waitForEvent
    ? context.waitForEvent("page", { timeout: Math.min(timeoutMs, 10_000) }).catch(() => null)
    : Promise.resolve(null);
  try {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: Math.min(timeoutMs, 10_000) }).catch(() => null),
      page.locator(`[data-gem-export-target="${itemTag}"]`).first().click({ timeout: 5_000 }),
    ]);
    if (download) {
      const suggested = String(download.suggestedFilename?.() || "");
      const stream = await download.createReadStream().catch(() => null);
      if (stream) {
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        await download.delete?.().catch(() => {});
        const buffer = Buffer.concat(chunks);
        if (buffer.length) return { buffer, filename: suggested };
      }
    }
    const newPage = await Promise.race([
      newPagePromise,
      new Promise((r) => { const t = setTimeout(() => r(null), 1500); t.unref?.(); }),
    ]);
    if (newPage && newPage !== page) {
      const popupDownload = await newPage
        .waitForEvent("download", { timeout: 5000 })
        .catch(() => null);
      if (popupDownload) {
        const suggested = String(popupDownload.suggestedFilename?.() || "");
        const stream = await popupDownload.createReadStream().catch(() => null);
        if (stream) {
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          await popupDownload.delete?.().catch(() => {});
          await newPage.close?.().catch(() => {});
          const buffer = Buffer.concat(chunks);
          if (buffer.length) return { buffer, filename: suggested };
        }
      }
      const popupUrl = String(newPage.url?.() || "");
      if (isAllowedGoogleUrl(popupUrl) && /(?:export|download|googleusercontent|usercontent\.google)/i.test(popupUrl)) {
        await newPage.close?.().catch(() => {});
        return { directUrl: popupUrl };
      }
    }
    const docUrl = String(newPage?.url?.() || page.url?.() || "");
    if (/docs\.google\.com\/(?:document|spreadsheets|presentation)\/d\/[a-zA-Z0-9_-]+/.test(docUrl)) {
      if (newPage && newPage !== page) await newPage.close?.().catch(() => {});
      return { docUrl };
    }
    // Gemini's "Export to Docs / Sheets / Slides" often renders an "Open Docs"
    // snackbar link on the current page instead of auto-opening a popup tab.
    if (allowDocsExport && typeof page.evaluate === "function") {
      const snackDeadline = Date.now() + Math.min(4000, Math.max(1000, timeoutMs));
      while (Date.now() < snackDeadline) {
        const foundLink = await page
          .evaluate(() => {
            const links = Array.from(document.querySelectorAll("a[href*='docs.google.com/']"));
            for (let i = links.length - 1; i >= 0; i -= 1) {
              const href = String(links[i].getAttribute("href") || links[i].href || "");
              if (/^https:\/\/docs\.google\.com\/(?:document|spreadsheets|presentation)\/d\/[a-zA-Z0-9_-]+/i.test(href)) {
                return href;
              }
            }
            return "";
          })
          .catch(() => "");
        if (foundLink) return { docUrl: foundLink };
        await new Promise((r) => { const t = setTimeout(r, 300); t.unref?.(); });
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    await page
      .evaluate((tag) => {
        document.querySelectorAll(`[data-gem-export-target="${tag}"]`).forEach((el) =>
          el.removeAttribute("data-gem-export-target")
        );
      }, itemTag)
      .catch(() => {});
  }
}

/**
 * Lossless RFC 4180 CSV/TSV serialization from a cached `<generated-file-senna-preview>`
 * table. Used strictly as a post-30d safety net when a non-Canvas Chat Python
 * sandbox CSV/TSV chip's upstream download has expired (never for Office/binary).
 */
export function serializePreviewTableDelimited(previewTable, delimiter = ",") {
  if (
    !previewTable ||
    typeof previewTable !== "object" ||
    !Array.isArray(previewTable.headers) ||
    previewTable.headers.length === 0 ||
    !Array.isArray(previewTable.rows)
  ) {
    return null;
  }
  const delim = delimiter === "\t" ? "\t" : ",";
  const escapeCell = (raw) => {
    const s = String(raw ?? "");
    if (s.includes(delim) || s.includes('"') || s.includes("\r") || s.includes("\n")) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  const lines = [previewTable.headers.map(escapeCell).join(delim)];
  for (const row of previewTable.rows) {
    if (!Array.isArray(row)) continue;
    lines.push(row.map(escapeCell).join(delim));
  }
  return Buffer.from(`${lines.join("\r\n")}\r\n`, "utf8");
}

/**
 * Triggers Google Gemini's native generated-file download card (e.g. ZIP / PDF / Markdown archives
 * produced in Chat turns) and streams the file directly to the caller!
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
    ownerUserId = "",
    cid,
    turnIndex = -1,
    fileIndex = 0,
    filename = "",
    source = "",
    fileId = "",
    canvasId = "",
    format = "",
    title = "",
    blockIndex = 0,
    chipLocator = null,
    canvasContent = "",
    previewTable = null,
    signal = null,
    timeoutMs = 45_000,
    onStreamReady = null,
    _streamRequest = proxyStreamRequest,
    _bypassCache = false,
    _useCache = undefined,
  } = {}
) {
  const cleanCid = normalizeCid(cid);
  if (!cleanCid) {
    throw createRelayError(400, "NOT_FOUND", "Missing a valid chat ID");
  }
  const reqTurnIdx = Number.isInteger(Number(turnIndex)) ? Number(turnIndex) : -1;
  const reqFileIdx = Number.isInteger(Number(fileIndex)) && Number(fileIndex) >= 0 ? Number(fileIndex) : 0;
  const healedReq = healGeneratedFileMetadata(
    { filename: String(filename || "").trim(), format: String(format || "").trim() },
    {}
  );
  const reqName = String(healedReq.filename || filename || "").trim();
  const reqSource = String(source || "").trim();
  const reqFormat =
    normalizeFileFormatBadge(format) || healedReq.format ||
    normalizeFormat(extensionOf(reqName) || "");
  const owner = String(ownerUserId || userId || "").trim();

  // 30-day server cache: auto-fetched/clicked files are served from cache
  // until the fixed expiry (access never resets it); after expiry the
  // next access re-fetches upstream and caches another 30 days. Identity
  // includes the owner, so cross-account reads are impossible.
  const useCache =
    !_bypassCache &&
    Boolean(owner) &&
    (_useCache !== undefined ? Boolean(_useCache) : _streamRequest === proxyStreamRequest);
  if (useCache) {
    const cache = runtime?.generatedFileCache || getGeneratedFileCache();
    const identity = {
      ownerUserId: owner,
      slotId: String(runtime?.slotId || ""),
      cid: cleanCid,
      turnIndex: reqTurnIdx,
      fileIndex: reqFileIdx,
      fileId: String(fileId || ""),
      canvasId: String(canvasId || ""),
      source: reqSource,
      format: reqFormat,
      filename: reqName,
    };
    const entry = await cache.ensure(identity, async () => {
      const chunks = [];
      let resolvedName = reqName;
      let resolvedMime = mimeForFormat(reqFormat);
      const inner = await downloadGeneratedFile(runtime, {
        userId,
        ownerUserId: owner,
        cid: cleanCid,
        turnIndex: reqTurnIdx,
        fileIndex: reqFileIdx,
        filename: reqName,
        source: reqSource,
        fileId,
        canvasId,
        format: reqFormat,
        title,
        blockIndex,
        chipLocator,
        canvasContent,
        previewTable,
        signal,
        timeoutMs,
        _streamRequest,
        _bypassCache: true,
        onStreamReady: async ({ stream, filename: fn, mimeType }) => {
          if (fn) resolvedName = fn;
          if (mimeType) resolvedMime = mimeType;
          for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        },
      });
      const buffer = Buffer.concat(chunks);
      const resolvedFilename = preserveRequestedFilename(
        inner?.filename || resolvedName || "",
        reqName,
        "download.bin"
      );
      // Strict magic-byte gate before caching: reject HTML interstitials /
      // corrupt Office payloads cleanly instead of caching or synthesizing.
      assertGeneratedFileMagic(buffer, { filename: resolvedFilename, format: reqFormat });
      const innerMime = String(inner?.mimeType || "");
      return {
        buffer,
        filename: resolvedFilename,
        mimeType:
          innerMime && innerMime !== "application/octet-stream"
            ? innerMime
            : mimeForFormat(reqFormat || extensionOf(resolvedFilename)) !== "application/octet-stream"
              ? mimeForFormat(reqFormat || extensionOf(resolvedFilename))
              : innerMime || resolvedMime,
      };
    });
    if (!entry?.buffer?.length) {
      const err = createRelayError(502, "UPSTREAM_BUSY", "The generated file could not be fetched");
      err.retryMode = "fetch";
      throw err;
    }
    if (typeof onStreamReady === "function") {
      await onStreamReady({
        stream: Readable.from([entry.buffer]),
        filename: entry.filename,
        mimeType: entry.mimeType,
        contentLength: String(entry.buffer.length),
        pipeline,
      });
    }
    return {
      ok: true,
      filename: entry.filename,
      mimeType: entry.mimeType,
      cached: Boolean(entry.cached),
      cacheExpiresAt: entry.expiresAt || null,
    };
  }
  const slotKey = String(runtime?.slotId || "default");
  const cacheKey = `${slotKey}|${cleanCid}|${reqTurnIdx}|${reqFileIdx}|${reqName.toLowerCase()}`;

  const { controller, cleanup: cleanupLink } = createLinkedController(signal);

  const streamDirectHttpsUrl = async (upstreamDlUrl, suggestedFilename, fallbackMime) => {
    const proxyUrl = runtime.getProxyUrl?.() || DEFAULT_LOCAL_PROXY_URL;
    const doFetch = async (cookieHeader) =>
      _streamRequest(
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
    let cookieHeader = (await runtime.getGoogleCookieHeader?.(upstreamDlUrl).catch(() => "")) || "";
    let upstream = await doFetch(cookieHeader);
    // Stale cookie snapshot: one force-refreshed retry on 403/404, same as
    // the media relay, before declaring the ephemeral URL expired.
    if (
      (upstream.status === 403 || upstream.status === 404) &&
      typeof runtime.getGoogleCookieHeader === "function" &&
      !controller.signal.aborted
    ) {
      upstream.abort();
      const freshCookies =
        (await runtime.getGoogleCookieHeader(upstreamDlUrl, { forceRefresh: true }).catch(() => "")) || "";
      if (freshCookies) {
        cookieHeader = freshCookies;
        upstream = await doFetch(cookieHeader);
      }
    }
    try {
      const headerVal = (name) => {
        const v = upstream.headers?.[name];
        return Array.isArray(v) ? v[0] : v;
      };
      const upCt = String(headerVal("content-type") || "").toLowerCase();
      const upDisposition = String(headerVal("content-disposition") || "").toLowerCase();
      const isHtmlFile =
        String(fallbackMime || "").toLowerCase().includes("text/html") ||
        /\.html?$/i.test(String(suggestedFilename || "")) ||
        upDisposition.includes("attachment");
      if (
        upstream.status === 401 ||
        (upstream.status >= 200 && upstream.status < 300 && upCt.includes("text/html") && !isHtmlFile)
      ) {
        upstream.abort();
        return { ok: false, status: 401, authExpired: true };
      }
      if (upstream.status < 200 || upstream.status >= 300) {
        const status = upstream.status;
        upstream.abort();
        return { ok: false, status };
      }
      const resolvedMime =
        upCt && !/^application\/octet-stream/i.test(upCt)
          ? sanitizeMimeType(upCt, fallbackMime)
          : fallbackMime;
      const rawLen = headerVal("content-length");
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
    if (reqSource === "local-reply") {
      const err = createRelayError(
        404,
        "NOT_FOUND",
        "Local reply fallback downloads are disabled. Please download the upstream generated file."
      );
      err.retryMode = "fetch";
      throw err;
    }

    // Canvas branch: for Office formats, use Gemini's native Canvas export or
    // Google Docs/Sheets/Slides /export?format=docx|xlsx|pptx only — never
    // synthesize an Office document from reply text or canvas markdown.
    if (reqSource === "canvas") {
      const fmt = reqFormat || "pdf";
      const isOfficeCanvas = OFFICE_FORMATS.has(fmt);
      const docTitle =
        String(title || "").trim() || stripKnownFileExtension(reqName) || "Document";
      const emitBuffer = async (buffer, outName, outMime) => {
        if (typeof onStreamReady === "function") {
          await onStreamReady({
            stream: Readable.from([buffer]),
            filename: outName,
            mimeType: outMime,
            contentLength: String(buffer.length),
            pipeline,
          });
        }
        return { ok: true, filename: outName, mimeType: outMime, source: reqSource };
      };

      let panelContent = String(canvasContent || "");
      let panelTitle = docTitle;
      let native = null;
      let docUrl = "";
      let nativeDirectUrl = "";
      try {
        const queueRes = await runInRuntimeQueue(
          runtime,
          async (execRuntime = runtime) => {
            const activeRt = execRuntime || runtime;
            if (controller.signal.aborted) throw createAbortError(controller.signal.reason);
            await activeRt.ensureReady?.();
            const page = activeRt.page;
            if (!page || isPageClosed(page)) return null;
            await navigatePageIfNeeded(page, activeRt, {
              cid: cleanCid,
              waitSelector: "immersive-entry-chip, inline-preview, immersive-panel, model-response",
              signal: controller.signal,
            });
            const clicked = await clickCanvasChipIfNeeded(page, {
              canvasId: String(canvasId || ""),
              turnIndex: reqTurnIdx,
              blockIndex: Number.isInteger(Number(blockIndex)) ? Number(blockIndex) : 0,
              title: docTitle,
            }).catch(() => null);
            if (typeof page.waitForFunction === "function") {
              await page
                .waitForFunction(
                  () =>
                    Boolean(
                      document.querySelector(
                        "immersive-panel, code-immersive-panel, [data-test-id='canvas-panel']"
                      )
                    ),
                  null,
                  { timeout: 5000 }
                )
                .catch(() => {});
            }
            const extracted = await extractOpenCanvasPanel(page, {
              fallbackTitle: docTitle,
            }).catch(() => null);
            const content = String(extracted?.content || "");
            let nativeRes = null;
            if (clicked?.ok !== false) {
              nativeRes = await attemptNativeCanvasExport(page, {
                format: fmt,
                timeoutMs: Math.min(timeoutMs, 25_000),
                allowDocsExport: isOfficeCanvas || (!content && !panelContent),
              }).catch(() => null);
            }
            return {
              content,
              title: String(extracted?.title || ""),
              native: nativeRes?.buffer ? nativeRes : null,
              docUrl: String(nativeRes?.docUrl || ""),
              directUrl: String(nativeRes?.directUrl || ""),
            };
          },
          { signal: controller.signal, userId: String(userId || ""), cid: cleanCid, timeoutMs }
        );
        if (queueRes) {
          if (queueRes.content) panelContent = queueRes.content;
          if (queueRes.title) panelTitle = queueRes.title;
          native = queueRes.native;
          docUrl = queueRes.docUrl;
          nativeDirectUrl = queueRes.directUrl || "";
        }
      } catch (err) {
        if (controller.signal.aborted) throw err;
      }

      if (native?.buffer?.length) {
        const nativeExt = normalizeFormat(extensionOf(native.filename || ""));
        const nativeOk = !isOfficeCanvas || isValidGeneratedFileBytes(native.buffer, { filename: reqName || native.filename, format: fmt });
        if (nativeOk && (nativeExt === fmt || isOfficeCanvas || !panelContent.trim())) {
          return emitBuffer(
            native.buffer,
            reqName || native.filename || `${panelTitle}.${fmt}`,
            mimeForFormat(nativeExt || fmt)
          );
        }
      }
      if (nativeDirectUrl && isAllowedGoogleUrl(nativeDirectUrl)) {
        const directRes = await streamDirectHttpsUrl(
          nativeDirectUrl,
          reqName || `${panelTitle}.${fmt}`,
          mimeForFormat(fmt)
        ).catch(() => null);
        if (directRes?.ok) return directRes;
      }
      if (docUrl) {
        const idMatch = docUrl.match(/\/(?:document|spreadsheets|presentation)\/d\/([a-zA-Z0-9_-]+)/);
        const kindMatch = docUrl.match(/docs\.google\.com\/(document|spreadsheets|presentation)\//);
        if (idMatch && kindMatch) {
          const exportFormat = ["pdf", "docx", "xlsx", "pptx", "csv", "md", "txt", "html"].includes(fmt)
            ? fmt
            : fmt === "doc" ? "docx" : fmt === "xls" ? "xlsx" : fmt === "ppt" ? "pptx" : "pdf";
          const exportUrl = `https://docs.google.com/${kindMatch[1]}/d/${idMatch[1]}/export?format=${exportFormat}`;
          const directRes = await streamDirectHttpsUrl(
            exportUrl,
            reqName || `${panelTitle}.${exportFormat}`,
            mimeForFormat(exportFormat)
          ).catch(() => null);
          if (directRes?.ok) return directRes;
        }
      }
      if (!isOfficeCanvas && panelContent.trim()) {
        const local = await buildLocalFile({ title: panelTitle, content: panelContent, format: fmt });
        return emitBuffer(local.buffer, reqName || local.filename, local.mimeType);
      }
      if (!isOfficeCanvas && native?.buffer?.length) {
        return emitBuffer(native.buffer, reqName || native.filename, mimeForFormat(fmt));
      }
      const err = isOfficeCanvas
        ? createRelayError(
            502,
            "UPSTREAM_BUSY",
            "Could not export the upstream Office document from Canvas. Please retry downloading it."
          )
        : createRelayError(
            404,
            "NOT_FOUND",
            "Could not fetch the canvas document. Please retry fetching it."
          );
      err.retryMode = "fetch";
      throw err;
    }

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

        // Fast Path 1: Check if an already-open page in this context is ALREADY parked on /app/<cleanCid> or /agent/<cleanCid>
        let page = activeRt.page;
        try {
          const allPages = typeof activeRt.context?.pages === "function" ? activeRt.context.pages() : [];
          const encCleanCid = encodeURIComponent(cleanCid);
          const warmMatch = allPages.find((p) => {
            if (!p || isPageClosed(p)) return false;
            const u = String(p.url?.() || "");
            return (
              u.includes(`/app/${cleanCid}`) ||
              u.includes(`/app/${encCleanCid}`) ||
              u.includes(`/agent/${cleanCid}`) ||
              u.includes(`/agent/${encCleanCid}`)
            );
          });
          if (warmMatch) {
            const hasChip = await warmMatch
              .evaluate(
                (sel) => Boolean(document.querySelector(sel)),
                GENERATED_FILE_CHIP_SELECTOR
              )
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
          mode: activeRt?.isKnownTaskCid?.(cleanCid) ? "task" : "",
          waitSelector: GENERATED_FILE_CHIP_SELECTOR,
          signal: controller.signal,
        });

        // Brief wait if model-response mounted before <generated-file> finished hydrating
        if (typeof page.waitForSelector === "function") {
          await page
            .waitForSelector(GENERATED_FILE_CHIP_SELECTOR, { timeout: 6000 })
            .catch(() => {});
        }

        const tagId = `gem-dl-${crypto.randomBytes(6).toString("hex")}`;
        const runLocateChip = async () =>
          page.evaluate(
            ({ tIdx, fIdx, fName, tag, chipSelector, nameSelector, clickOnlySelector, locator }) => {
              const findDeepAll = (root, selector, maxNodes = 3000) => {
                const out = [];
                const seen = new Set();
                let visited = 0;
                const stack = [root];
                while (stack.length && visited < maxNodes) {
                  const cur = stack.pop();
                  if (!cur) continue;
                  visited += 1;
                  if (cur !== root && cur.nodeType === 1) {
                    let m = false;
                    try { m = cur.matches(selector); } catch {}
                    if (m && !seen.has(cur)) { seen.add(cur); out.push(cur); }
                  }
                  if (cur.shadowRoot) stack.push(cur.shadowRoot);
                  if (cur.children) {
                    for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
                  }
                }
                return out;
              };
              const allTurns = Array.from(
                document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
              );
              const cleanTextNoIcons = (el) => {
                if (!el) return "";
                try {
                  const clone = el.cloneNode(true);
                  clone
                    .querySelectorAll("mat-icon, gem-icon, svg, .cdk-visually-hidden, .visually-hidden, .sr-only")
                    .forEach((n) => n.remove());
                  return String(clone.textContent || "").replace(/\s+/g, " ").trim();
                } catch {
                  return String(el.textContent || "").replace(/\s+/g, " ").trim();
                }
              };
              const chipCardSelector = `${chipSelector}, remy-output-artifact-card, drive-card, workspace-card`;
              const collectChips = (scope) =>
                findDeepAll(scope, chipCardSelector).filter((ch) => {
                  // Nested chip inside another chip: outer chip is the file.
                  if (ch.parentElement?.closest?.(chipCardSelector)) return false;
                  if (ch.tagName && ch.tagName.toLowerCase() === "a") {
                    const href = String(ch.getAttribute("href") || ch.href || "");
                    return (
                      href.startsWith("blob:") ||
                      /^https:\/\/[^/]*(?:googleusercontent\.com|usercontent\.google\.com|googleapis\.com|google\.com)\//i.test(href)
                    );
                  }
                  return true;
                });
              // Click-only cards: EXACT same hardened rule as the extractor
              // (code-block/pre/boundary exclusions, short filename label),
              // addressed by ordinal, so extractor and downloader agree.
              const CLICK_ONLY_EXCLUDED =
                "generated-file, generated-file-chip, code-block, pre, .code-block, [class*='code-block'], code-immersive-panel, immersive-entry-chip, inline-preview, table-block, .table-footer, file-preview-chip, file-download-chip, generated-file-senna-preview, [data-test-id*='generated-file'], [data-test-id*='file-chip'], [data-test-id*='download-file'], model-thoughts, spark-thinking-steps, message-actions, .response-footer, .turn-actions, sources-carousel, grounding-sources";
              const CLICK_ONLY_BOUNDARY_TAGS = new Set([
                "model-response", "response-container", "structured-content-container",
                "message-content", "code-block", "pre", "table-block",
              ]);
              const CLICK_ONLY_FILENAME_RE =
                /[^\s/\\]+\.(?:pdf|docx?|xlsx?|pptx?|zip|csv|tsv|txt|md|markdown|json|html?|xml|yaml|yml|rtf|epub)\b/i;
              const clickOnlyCardHasFilenameLabel = (card, dlBtn) => {
                const btnLabel = String(dlBtn.getAttribute?.("aria-label") || "")
                  .replace(/^(?:Download|Export)\s+/i, "")
                  .replace(/^(?:下载|导出)\s*/, "")
                  .trim();
                if (btnLabel.length <= 160 && CLICK_ONLY_FILENAME_RE.test(btnLabel)) return true;
                const candidates = card.querySelectorAll
                  ? card.querySelectorAll(
                      ".file-name-lr, [class*='file-name'], [class*='filename'], [data-test-id*='filename'], [data-test-id*='file-name'], .file-title, .card-title, .title, .label, span, div, p"
                    )
                  : [];
                for (const el of candidates) {
                  const btnAncestor = el.closest?.("button");
                  if (el.closest?.("code-block, pre, mat-icon, gem-icon") || (btnAncestor && btnAncestor !== dlBtn)) continue;
                  const raw = String(el.textContent || "");
                  if (raw.includes("\n")) continue;
                  const text = cleanTextNoIcons(el);
                  if (!text || text.length > 160) continue;
                  if (/[=;{}<>"'`]/.test(text)) continue;
                  const nonIconChildren = Array.from(el.children || []).filter(
                    (c) => !["mat-icon", "gem-icon", "svg"].includes(String(c.tagName || "").toLowerCase())
                  );
                  const isNameLabel = el.matches?.(
                    ".file-name-lr, [class*='file-name'], [class*='filename'], [data-test-id*='filename'], [data-test-id*='file-name'], .file-title"
                  );
                  if (nonIconChildren.length > 0 && !isNameLabel) continue;
                  if (text.split(/\s+/).length > 6) continue;
                  if (CLICK_ONLY_FILENAME_RE.test(text)) return true;
                }
                return false;
              };
              const collectClickOnly = (scope) => {
                const cards = [];
                for (const btn of findDeepAll(scope, clickOnlySelector)) {
                  if (btn.closest && btn.closest(CLICK_ONLY_EXCLUDED)) continue;
                  let card = btn.parentElement;
                  for (let depth = 0; depth < 4 && card && card !== scope; depth += 1) {
                    if (CLICK_ONLY_BOUNDARY_TAGS.has(String(card.tagName || "").toLowerCase())) break;
                    const text = String(card.textContent || "").trim();
                    const containsCode = Boolean(card.querySelector?.("code-block, pre"));
                    if (!containsCode && text.length <= 400 && clickOnlyCardHasFilenameLabel(card, btn)) {
                      if (!cards.includes(card)) cards.push(card);
                      break;
                    }
                    card = card.parentElement;
                  }
                }
                return cards;
              };
              const chipName = (ch) => {
                const nameEl = findDeepAll(ch, nameSelector)[0] || ch.querySelector?.(nameSelector);
                const leaf = (() => {
                  for (const el of findDeepAll(ch, "span, div, p")) {
                    const t = cleanTextNoIcons(el);
                    if (t.length <= 160 && /\.[a-z0-9]{2,6}$/i.test(t) && !t.includes(" ")) return t;
                  }
                  return "";
                })();
                return String(
                  ch.getAttribute?.("download") ||
                    nameEl?.getAttribute("title") ||
                    (nameEl ? cleanTextNoIcons(nameEl) : "") ||
                    ch.getAttribute?.("title") ||
                    leaf ||
                    (ch.tagName && ch.tagName.toLowerCase() === "a" ? cleanTextNoIcons(ch) : "") ||
                    ""
                ).trim();
              };
              // Strip only known file extensions so dotted stems like
              // report_v1.2.docx match extensionless chips named report_v1.2.
              const KNOWN_EXT_RE =
                /\.(?:pdf|docx?|xlsx?|pptx?|zip|csv|tsv|txt|md|markdown|json|html?|xml|yaml|yml|rtf|epub|odt|ods|odp|png|jpe?g|webp|gif|svg|mp4|mp3|wav|bin)$/i;
              const stemOf = (name) => String(name || "").trim().toLowerCase().replace(KNOWN_EXT_RE, "");
              const pickFromScope = (scope, { filenameOnly = false } = {}) => {
                if (!scope) return null;
                const chips = collectChips(scope);
                if (chips.length === 0) return null;
                if (fName) {
                  const normReq = stemOf(fName);
                  const matched = chips.find((ch) => {
                    const raw = chipName(ch).toLowerCase();
                    return raw === fName.toLowerCase() || (normReq && stemOf(raw) === normReq);
                  });
                  if (matched) return matched;
                  if (filenameOnly) return null;
                }
                return filenameOnly ? null : chips[fIdx] || chips[0] || null;
              };

              let targetChip = null;
              if (locator && locator.kind === "clickOnly") {
                const ordinal = Number(locator.ordinal) || 0;
                const scope = (tIdx >= 0 && allTurns[tIdx]) || document;
                targetChip =
                  collectClickOnly(scope)[ordinal] ||
                  collectClickOnly(document)[ordinal] ||
                  null;
              }
              if (!targetChip) {
                targetChip =
                  (tIdx >= 0 && allTurns[tIdx] ? pickFromScope(allTurns[tIdx], { filenameOnly: Boolean(fName) }) : null) ||
                  (fName ? pickFromScope(document, { filenameOnly: true }) : null) ||
                  (tIdx >= 0 && allTurns[tIdx] ? pickFromScope(allTurns[tIdx]) : null) ||
                  pickFromScope(document);
              }
              if (!targetChip) {
                // Click-only fallback by filename even without a locator.
                const scope = (tIdx >= 0 && allTurns[tIdx]) || document;
                const cards = collectClickOnly(scope);
                const normReq = stemOf(fName);
                targetChip =
                  cards.find((c) => {
                    const raw = chipName(c).toLowerCase();
                    return raw === String(fName || "").toLowerCase() || (normReq && stemOf(raw) === normReq);
                  }) ||
                  cards[0] ||
                  null;
              }
              if (!targetChip) {
                return {
                  ok: false,
                  turnsPresent: allTurns.length > 0,
                  message: "Could not find the corresponding generated-file download card",
                };
              }
              targetChip.setAttribute("data-gem-dl-chip", tag);
              // Hover-revealed download icons mount on mouseenter in some
              // chip variants; dispatch before collecting candidates (the
              // Node side also does a real Playwright hover + re-query).
              try {
                targetChip.scrollIntoView?.({ block: "center", behavior: "instant" });
                for (const type of ["mouseenter", "mouseover", "mousemove"]) {
                  targetChip.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
                }
              } catch {}
              const isAnchor = targetChip.tagName && targetChip.tagName.toLowerCase() === "a";
              const anchorEl = isAnchor
                ? targetChip
                : findDeepAll(
                    targetChip,
                    "a[download][href], a[href*='googleusercontent.com'], a[href*='usercontent.google.com'], a[href^='blob:']"
                  )[0] || null;
              let directUrl = String(
                targetChip.getAttribute?.("data-download-url") ||
                  targetChip.getAttribute?.("data-url") ||
                  anchorEl?.getAttribute?.("data-download-url") ||
                  anchorEl?.getAttribute?.("href") ||
                  anchorEl?.href ||
                  ""
              ).trim();
              if (directUrl.startsWith("blob:") && window.__gemBlobUrlMap) {
                const mapped = window.__gemBlobUrlMap.get(directUrl);
                if (mapped && String(mapped).startsWith("https://")) directUrl = String(mapped).trim();
              }
              // Deep (Shadow DOM piercing) explicit download control.
              // Material icons appear as fonticon, data-mat-icon-name, or
              // ligature text (<mat-icon>download</mat-icon>).
              const DOWNLOAD_ICON_NAMES = new Set(["download", "file_download", "save_alt"]);
              const isDownloadIcon = (icon) => {
                const named = String(
                  icon.getAttribute?.("fonticon") ||
                    icon.getAttribute?.("data-mat-icon-name") ||
                    icon.getAttribute?.("data-icon") ||
                    ""
                ).trim().toLowerCase();
                if (DOWNLOAD_ICON_NAMES.has(named)) return true;
                return DOWNLOAD_ICON_NAMES.has(String(icon.textContent || "").trim().toLowerCase());
              };
              const iconBtn = (() => {
                for (const icon of findDeepAll(targetChip, "mat-icon, gem-icon")) {
                  if (!isDownloadIcon(icon)) continue;
                  return (
                    icon.closest?.("button, a") ||
                    icon.closest?.("[role='button']") ||
                    icon
                  );
                }
                return null;
              })();
              const explicitBtn = findDeepAll(
                targetChip,
                "button[aria-label*='Download' i], button[aria-label*='下载'], button[aria-label*='Export' i], button[aria-label*='导出'], a[aria-label*='Download' i], a[aria-label*='下载'], .download-icon-button button, button.download-icon-button, .download-icon-button a"
              )[0] || null;
              // Actual <button>/<a> targets first, wrapper divs (.download-icon-button,
              // .chip-lr.clickable, targetChip) last so we trigger downloads directly
              // before opening a preview modal.
              const explicitInteractive = findDeepAll(
                targetChip,
                "button.download-icon-button, .download-icon-button button, [class*='download'] button, button[class*='download'], a.download-icon-button, .download-icon-button a, [class*='download'] a, a[class*='download']"
              );
              const otherInteractive = findDeepAll(targetChip, "button, a[href]").filter((el) => {
                const lbl = `${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("title") || ""}`.toLowerCase();
                return !/\b(?:copy|delete|remove|close|dismiss)\b|复制|删除|关闭/.test(lbl);
              });
              const wrapperTargets = [
                ...findDeepAll(targetChip, ".download-icon-button, [role='button']"),
                findDeepAll(targetChip, ".chip-lr.clickable")[0],
                targetChip,
              ];
              const clickCandidates = [];
              for (const el of [
                isAnchor ? targetChip : null,
                explicitBtn,
                iconBtn,
                anchorEl,
                ...explicitInteractive,
                ...otherInteractive,
                ...wrapperTargets,
              ]) {
                if (el && !clickCandidates.includes(el)) clickCandidates.push(el);
              }
              clickCandidates.forEach((el, idx) => el.setAttribute("data-gem-dl-target", `${tag}-${idx}`));
              clickCandidates[0]?.scrollIntoView?.({ block: "center", behavior: "instant" });
              const chipDisabled = Boolean(
                targetChip.disabled ||
                  targetChip.getAttribute?.("aria-disabled") === "true" ||
                  /\b(?:file\s+)?expired\b|no longer available|已过期/i.test(String(targetChip.textContent || ""))
              );
              return {
                ok: true,
                fallbackName: chipName(targetChip),
                directUrl,
                candidateCount: clickCandidates.length,
                hasExplicit: Boolean(explicitBtn || iconBtn),
                chipDisabled,
              };
            },
            {
              tIdx: reqTurnIdx,
              fIdx: reqFileIdx,
              fName: reqName,
              tag: tagId,
              chipSelector: GENERATED_FILE_CHIP_SELECTOR,
              nameSelector: GENERATED_FILE_NAME_SELECTOR,
              clickOnlySelector: CLICK_ONLY_DOWNLOAD_BUTTON_SELECTOR,
              locator: chipLocator && typeof chipLocator === "object" ? chipLocator : null,
            }
          );

        const delayMs = (ms) => new Promise((r) => setTimeout(r, ms));
        let located = await runLocateChip();

        // Scroll virtualized conversation turns if the chip isn't mounted yet.
        if (!located?.ok) {
          const scrolled = await page
            .evaluate((tIdx) => {
              const turns = Array.from(
                document.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']")
              );
              const scroller =
                document.querySelector("infinite-scroller, chat-window-content, .chat-history, [data-test-id='chat-history-container'], main") ||
                document.scrollingElement ||
                document.documentElement;
              let moved = false;
              if (tIdx >= 0 && turns[tIdx]) {
                try {
                  turns[tIdx].scrollIntoView({ block: "center", behavior: "instant" });
                  moved = true;
                } catch {}
              } else if (scroller && scroller.scrollHeight > scroller.clientHeight + 20) {
                scroller.scrollTop = scroller.scrollHeight;
                moved = true;
              }
              return moved;
            }, reqTurnIdx)
            .catch(() => false);
          if (scrolled) {
            await delayMs(350);
            located = await runLocateChip();
          }
          if (!located?.ok) {
            // Sweep through virtualized scroll heights from top to bottom.
            const steps = [0.25, 0.5, 0.75, 1.0];
            for (const frac of steps) {
              if (controller.signal.aborted) break;
              const didMove = await page
                .evaluate((ratio) => {
                  const scroller =
                    document.querySelector("infinite-scroller, chat-window-content, .chat-history, [data-test-id='chat-history-container'], main") ||
                    document.scrollingElement ||
                    document.documentElement;
                  if (!scroller || scroller.scrollHeight <= scroller.clientHeight + 20) return false;
                  scroller.scrollTop = Math.floor((scroller.scrollHeight - scroller.clientHeight) * ratio);
                  return true;
                }, frac)
                .catch(() => false);
              if (!didMove) break;
              await delayMs(300);
              located = await runLocateChip();
              if (located?.ok) break;
            }
          }
        }

        if (!located?.ok) {
          void collectFileDomProbe(page, reqTurnIdx).catch(() => null);
          if (located?.turnsPresent && reqSource === "generated") {
            const err = createRelayError(
              410,
              "ATTACHMENT_EXPIRED",
              "This generated file is no longer available upstream. Please ask Gemini to generate it again."
            );
            err.retryMode = "generate";
            throw err;
          }
          const err = createRelayError(404, "NOT_FOUND", located?.message || "Could not find the generated file download entry");
          err.retryMode = "fetch";
          throw err;
        }

        // Direct allowlisted href / blob-mapped URL: stream it without a
        // Chromium download click (click can consume one-time URLs).
        if (located.directUrl && isAllowedGoogleUrl(located.directUrl)) {
          await page
            .evaluate((tag) => {
              document.querySelectorAll(`[data-gem-dl-target^="${tag}"], [data-gem-dl-chip="${tag}"]`).forEach((el) => {
                el.removeAttribute("data-gem-dl-target");
                el.removeAttribute("data-gem-dl-chip");
              });
            }, tagId)
            .catch(() => {});
          const directName = sanitizeMediaFilename(
            reqName || located.fallbackName || "file.bin",
            "file.bin"
          );
          return {
            mode: "https",
            upstreamDlUrl: located.directUrl,
            suggestedFilename: directName,
            mimeType: sanitizeMimeType(inferMimeFromFilename(directName, mimeForFormat(reqFormat)), mimeForFormat(reqFormat)),
            download: null,
          };
        }

        const parseContentDispositionFilename = (cd = "") => {
          const raw = String(cd || "");
          if (!raw) return "";
          const utf8 = raw.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
          if (utf8?.[1]) {
            try { return decodeURIComponent(utf8[1].trim().replace(/^["']|["']$/g, "")); } catch {}
          }
          const quoted = raw.match(/filename\s*=\s*"([^"]+)"/i);
          if (quoted?.[1]) return quoted[1].trim();
          const bare = raw.match(/filename\s*=\s*([^;\r\n]+)/i);
          if (bare?.[1]) return bare[1].trim().replace(/^["']|["']$/g, "");
          return "";
        };

        const readStreamToBuffer = async (stream) => {
          const chunks = [];
          const onAbort = () => { try { stream.destroy?.(); } catch {} };
          controller.signal.addEventListener("abort", onAbort, { once: true });
          try {
            for await (const chunk of stream) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            return Buffer.concat(chunks);
          } finally {
            controller.signal.removeEventListener("abort", onAbort);
          }
        };

        // Install non-destructive in-page URL.createObjectURL + <a download> hook
        // to capture XHR/fetch -> Blob downloads that don't emit Playwright download events.
        const blobHookInstalled = await page
          .evaluate((tag) => {
            try {
              const store = (window.__gemDlBlobHooks = window.__gemDlBlobHooks || {});
              const state = {
                tag,
                blobMap: new Map(),
                blobs: [],
                clicks: [],
                origCreateObjectURL: URL.createObjectURL,
                origAnchorClick: HTMLAnchorElement.prototype.click,
              };
              URL.createObjectURL = function (obj) {
                const url = state.origCreateObjectURL.call(this, obj);
                try {
                  if (obj instanceof Blob) {
                    state.blobMap.set(url, obj);
                    state.blobs.push({
                      url,
                      blob: obj,
                      name: typeof obj.name === "string" ? obj.name : "",
                      type: String(obj.type || ""),
                      size: Number(obj.size) || 0,
                      at: Date.now(),
                      consumed: false,
                    });
                    if (state.blobs.length > 30) {
                      const old = state.blobs.shift();
                      if (old?.url) state.blobMap.delete(old.url);
                    }
                  }
                } catch {}
                return url;
              };
              HTMLAnchorElement.prototype.click = function () {
                try {
                  const href = String(this.getAttribute("href") || this.href || "");
                  const dlAttr = this.getAttribute("download");
                  if (href.startsWith("blob:") && (dlAttr !== null || this.download || state.blobMap.has(href))) {
                    state.clicks.push({
                      href,
                      download: String(dlAttr || this.download || ""),
                      blob: state.blobMap.get(href) || null,
                      at: Date.now(),
                      consumed: false,
                    });
                  }
                } catch {}
                return state.origAnchorClick.apply(this, arguments);
              };
              store[tag] = state;
              return true;
            } catch {
              return false;
            }
          }, tagId)
          .catch(() => false);

        // Requested MIME family matching: allow image/video/audio/JS/CSS blobs & responses
        // when they match the requested generated file format or filename extension.
        const reqExtLower = normalizeFormat(reqFormat || extensionOf(reqName || located.fallbackName || ""));
        const requestedMediaCodePrefixes = [];
        if (["png", "jpg", "jpeg", "webp", "gif", "svg", "avif", "bmp", "ico"].includes(reqExtLower)) {
          requestedMediaCodePrefixes.push("image/");
        } else if (["mp4", "webm", "mov", "m4v", "avi", "mkv"].includes(reqExtLower)) {
          requestedMediaCodePrefixes.push("video/");
        } else if (["mp3", "wav", "ogg", "m4a", "flac", "aac"].includes(reqExtLower)) {
          requestedMediaCodePrefixes.push("audio/");
        } else if (["js", "mjs", "cjs", "jsx", "ts", "tsx"].includes(reqExtLower)) {
          requestedMediaCodePrefixes.push("text/javascript", "application/javascript", "text/ecmascript", "application/x-javascript");
        } else if (reqExtLower === "css") {
          requestedMediaCodePrefixes.push("text/css");
        }
        const isRequestedMediaOrCodeType = (ct) => {
          const clean = String(ct || "").split(";")[0].trim().toLowerCase();
          if (!clean || requestedMediaCodePrefixes.length === 0) return false;
          return requestedMediaCodePrefixes.some((p) => (p.endsWith("/") ? clean.startsWith(p) : clean === p));
        };

        const readCapturedBlobFromPage = async (sinceTs, { includeUnclicked = false } = {}) => {
          if (!blobHookInstalled) return null;
          const res = await page
            .evaluate(async ({ tag, minTs, allowUnclicked, allowedPrefixes }) => {
              const state = window.__gemDlBlobHooks?.[tag];
              if (!state) return null;
              const toBase64 = async (blob) => {
                const ab = await blob.arrayBuffer();
                const bytes = new Uint8Array(ab);
                if (!bytes.length || bytes.length > 64 * 1024 * 1024) return "";
                let binary = "";
                const chunk = 0x8000;
                for (let i = 0; i < bytes.length; i += chunk) {
                  binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
                }
                return btoa(binary);
              };
              // Priority 1: <a download href="blob:..."> click (all MIME types allowed!)
              for (let i = state.clicks.length - 1; i >= 0; i -= 1) {
                const c = state.clicks[i];
                if (c.consumed || c.at < minTs) continue;
                let blob = c.blob || state.blobMap.get(c.href) || null;
                if (!blob && c.href) {
                  try {
                    const r = await fetch(c.href);
                    if (r.ok) blob = await r.blob();
                  } catch {}
                }
                if (blob && blob.size > 0) {
                  c.consumed = true;
                  const b64 = await toBase64(blob);
                  if (b64) {
                    return {
                      b64,
                      filename: c.download || (typeof blob.name === "string" ? blob.name : ""),
                      mimeType: String(blob.type || ""),
                    };
                  }
                }
              }
              // Priority 2: newly created file Blob (XHR/fetch -> URL.createObjectURL)
              if (allowUnclicked) {
                const prefixes = Array.isArray(allowedPrefixes) ? allowedPrefixes : [];
                for (let i = state.blobs.length - 1; i >= 0; i -= 1) {
                  const b = state.blobs[i];
                  if (b.consumed || b.at < minTs || !b.blob || b.size <= 0) continue;
                  const t = b.type.toLowerCase();
                  const matchesRequested = prefixes.some((p) => (p.endsWith("/") ? t.startsWith(p) : t === p));
                  if (
                    !matchesRequested &&
                    /^(?:image|audio|video|font)\/|text\/(?:css|javascript)|application\/javascript/.test(t)
                  ) {
                    continue;
                  }
                  const b64 = await toBase64(b.blob);
                  if (b64) {
                    b.consumed = true;
                    return { b64, filename: b.name || "", mimeType: b.type || "" };
                  }
                }
              }
              return null;
            }, {
              tag: tagId,
              minTs: sinceTs,
              allowUnclicked: includeUnclicked,
              allowedPrefixes: requestedMediaCodePrefixes,
            })
            .catch(() => null);
          if (!res?.b64) return null;
          const buffer = Buffer.from(res.b64, "base64");
          if (!buffer.length) return null;
          if (!isValidGeneratedFileBytes(buffer, { filename: res.filename || reqName, format: reqFormat })) {
            return null;
          }
          return {
            __capturedBuffer: true,
            buffer,
            filename: res.filename || "",
            mimeType: res.mimeType || "",
          };
        };

        const readBlobOrDataUrlFromPage = async (rawUrl) => {
          const u = String(rawUrl || "").trim();
          if (!u.startsWith("blob:") && !u.startsWith("data:")) return null;
          const res = await page
            .evaluate(async (targetUrl) => {
              try {
                const r = await fetch(targetUrl);
                if (!r.ok) return null;
                const blob = await r.blob();
                if (!blob || blob.size <= 0 || blob.size > 64 * 1024 * 1024) return null;
                const ab = await blob.arrayBuffer();
                const bytes = new Uint8Array(ab);
                let binary = "";
                const chunk = 0x8000;
                for (let i = 0; i < bytes.length; i += chunk) {
                  binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
                }
                return { b64: btoa(binary), mimeType: String(blob.type || "") };
              } catch {
                return null;
              }
            }, u)
            .catch(() => null);
          if (!res?.b64) return null;
          const buffer = Buffer.from(res.b64, "base64");
          if (!buffer.length) return null;
          return { buffer, mimeType: res.mimeType || "" };
        };

        let capturedResult = null;
        let popupDownloadUrl = "";
        let popupSuggestedName = "";
        const popupPages = [];
        const popupWaiters = new Set();
        const browserContext = typeof page.context === "function" ? page.context() : null;
        const onPopupPage = (popup) => {
          if (!popup || popup === page) return;
          popupPages.push(popup);
          for (const waiter of [...popupWaiters]) waiter();
        };
        try { browserContext?.on?.("page", onPopupPage); } catch {}
        const waitForPopup = async (ms) => {
          if (popupPages.length) return popupPages.shift();
          await Promise.race([
            new Promise((resolve) => {
              const waiter = () => { popupWaiters.delete(waiter); resolve(); };
              popupWaiters.add(waiter);
            }),
            new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }),
          ]);
          return popupPages.length ? popupPages.shift() : null;
        };
        const captureFromPopup = async (popup, ms = 8000) => {
          if (!popup || popup === page) return null;
          try {
            const popupDownload = await popup
              .waitForEvent("download", { timeout: Math.min(Math.max(ms, 1000), 4000) })
              .catch(() => null);
            if (popupDownload) {
              const suggested = String(popupDownload.suggestedFilename?.() || "");
              const stream = await popupDownload.createReadStream?.().catch(() => null);
              if (stream) {
                const buffer = await readStreamToBuffer(stream);
                await popupDownload.delete?.().catch(() => {});
                if (buffer.length) {
                  return { __capturedBuffer: true, buffer, filename: suggested, mimeType: "" };
                }
              }
              const dlUrl = String(popupDownload.url?.() || "").trim();
              await popupDownload.delete?.().catch(() => {});
              if (isAllowedGoogleUrl(dlUrl)) {
                popupDownloadUrl = dlUrl;
                popupSuggestedName = suggested || reqName || located.fallbackName || "";
                return { __popupUrl: true };
              }
            }
            await popup.waitForLoadState?.("domcontentloaded", { timeout: 3000 }).catch(() => {});
            const popupUrl = String(popup.url?.() || "");
            const docsMatch = popupUrl.match(
              /docs\.google\.com\/(document|spreadsheets|presentation)\/d\/([a-zA-Z0-9_-]+)/
            );
            if (docsMatch && isAllowedGoogleUrl(popupUrl)) {
              const exportFormat = ["pdf", "docx", "xlsx", "pptx", "csv", "md", "txt", "html"].includes(reqFormat)
                ? reqFormat
                : reqFormat === "doc" ? "docx"
                : reqFormat === "xls" ? "xlsx"
                : reqFormat === "ppt" ? "pptx"
                : docsMatch[1] === "spreadsheets" ? "xlsx"
                : docsMatch[1] === "presentation" ? "pptx" : "docx";
              popupDownloadUrl =
                `https://docs.google.com/${docsMatch[1]}/d/${docsMatch[2]}/export?format=${exportFormat}`;
              popupSuggestedName = reqName
                ? `${stripKnownFileExtension(reqName) || "download"}.${exportFormat}`
                : `${located.fallbackName || "download"}.${exportFormat}`;
              return { __popupUrl: true };
            }
            if (
              isAllowedGoogleUrl(popupUrl) &&
              /(?:export|download|googleusercontent|usercontent\.google)/i.test(popupUrl)
            ) {
              popupDownloadUrl = popupUrl;
              popupSuggestedName = reqName || located.fallbackName || "";
              return { __popupUrl: true };
            }
          } catch {} finally {
            await popup.close?.().catch(() => {});
          }
          return null;
        };
        // Tag the best Download/Export/format menuitem or button inside Gemini's
        // preview panel or CDK overlay menu, supporting two-step Export -> format
        // flows without clicking the same trigger twice.
        const wantedAliases = nativeExportFormatAliases(reqFormat);
        const tagOverlayDownloadButton = async () => {
          try {
            return await page.evaluate(
              ({ tag, wantedFormat, aliases }) => {
                const findDeepAll = (root, selector, maxNodes = 3000) => {
                  const out = [];
                  const seen = new Set();
                  let visited = 0;
                  const stack = [root];
                  while (stack.length && visited < maxNodes) {
                    const cur = stack.pop();
                    if (!cur) continue;
                    visited += 1;
                    if (cur !== root && cur.nodeType === 1) {
                      let m = false;
                      try { m = cur.matches(selector); } catch {}
                      if (m && !seen.has(cur)) { seen.add(cur); out.push(cur); }
                    }
                    if (cur.shadowRoot) stack.push(cur.shadowRoot);
                    if (cur.children) {
                      for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
                    }
                  }
                  return out;
                };
                document.querySelectorAll(`[data-gem-dl-overlay="${tag}"]`).forEach((el) =>
                  el.removeAttribute("data-gem-dl-overlay")
                );
                const containers = findDeepAll(
                  document,
                  "[role='menu'], mat-menu, .cdk-overlay-container, mat-dialog-container, [role='dialog'], [role='alertdialog'], immersive-panel, code-immersive-panel, file-preview-panel, generated-file-preview, remy-artifact-panel, remy-artifact-viewer, remy-immersive-panel, artifact-panel, artifact-viewer, side-panel, mat-drawer, mat-sidenav, [class*='artifact-panel'], [class*='artifact-viewer'], [data-test-id*='file-preview'], [data-test-id*='preview-panel'], [data-test-id*='export']"
                );
                const chip = document.querySelector(`[data-gem-dl-chip="${tag}"]`);
                const scored = [];
                const seen = new Set();
                for (const container of containers) {
                  if (chip && container.contains && container.contains(chip)) continue;
                  const inMenu = Boolean(
                    container.matches?.("[role='menu'], mat-menu, .cdk-overlay-container, [data-test-id*='export']")
                  );
                  for (const btn of findDeepAll(
                    container,
                    "[role='menuitem'], [role='option'], button, a[href], a[download], [role='button']"
                  )) {
                    if (seen.has(btn)) continue;
                    seen.add(btn);
                    if (btn.getAttribute?.("data-gem-dl-clicked") === tag) continue;
                    if (btn.disabled || btn.getAttribute?.("aria-disabled") === "true") continue;
                    const label = `${btn.getAttribute?.("aria-label") || ""} ${btn.getAttribute?.("title") || ""} ${String(btn.textContent || "").trim().slice(0, 120)}`.toLowerCase();
                    const icon = btn.querySelector?.("mat-icon, gem-icon");
                    const iconName = String(
                      icon?.getAttribute?.("fonticon") ||
                        icon?.getAttribute?.("data-mat-icon-name") ||
                        icon?.textContent || ""
                    ).trim().toLowerCase();
                    const matchesAlias = (alias) => {
                      const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                      return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(label);
                    };
                    let score = -1;
                    if (wantedFormat && (aliases || [wantedFormat]).some(matchesAlias)) {
                      score = inMenu ? 130 : 110;
                    } else if (
                      /download|下载/.test(label) ||
                      ["download", "file_download", "save_alt"].includes(iconName)
                    ) {
                      score = inMenu ? 95 : 90;
                    } else if (
                      (["doc", "docx"].includes(wantedFormat) && /\bdocs\b|google\s*文档/.test(label)) ||
                      (["xls", "xlsx"].includes(wantedFormat) && /\bsheets\b|google\s*表格/.test(label)) ||
                      (["ppt", "pptx"].includes(wantedFormat) && /\bslides\b|google\s*幻灯片/.test(label))
                    ) {
                      score = 75;
                    } else if (/export|导出|share|分享/.test(label)) {
                      score = 60;
                    } else if (/\b(?:docs|sheets|slides)\b/.test(label)) {
                      score = 50;
                    }
                    if (score >= 0) scored.push({ btn, score });
                  }
                }
                if (!scored.length) return false;
                scored.sort((a, b) => b.score - a.score);
                scored[0].btn.setAttribute("data-gem-dl-overlay", tag);
                return true;
              },
              { tag: tagId, wantedFormat: reqFormat, aliases: wantedAliases }
            );
          } catch {
            return false;
          }
        };

        let anyObservedExpiredStatus = 0;
        let lastClickStartTs = Date.now();
        // Scoped CDP Browser.downloadWillBegin / downloadProgress listener for
        // Native X11 Chrome (`connectOverCDP`) where `download.createReadStream()`
        // rejects and Chrome writes the real bytes into `_nativeDownloadDir/<guid>`.
        let cdpDlSession = null;
        const cdpDownloads = new Map();
        const cdpOrderedGuids = [];
        const cdpOnWillBegin = (ev) => {
          const guid = String(ev?.guid || "").trim();
          if (!guid) return;
          let resolveDone = null;
          const donePromise = new Promise((r) => { resolveDone = r; });
          cdpDownloads.set(guid, {
            guid,
            url: String(ev?.url || ""),
            suggestedFilename: String(ev?.suggestedFilename || ""),
            state: "inProgress",
            donePromise,
            resolveDone,
            at: Date.now(),
          });
          cdpOrderedGuids.push(guid);
        };
        const cdpOnProgress = (ev) => {
          const guid = String(ev?.guid || "").trim();
          const entry = cdpDownloads.get(guid);
          if (!entry) return;
          if (ev?.state === "completed" || ev?.state === "canceled") {
            entry.state = ev.state;
            entry.resolveDone?.(entry.state);
          }
        };
        if (
          activeRt?._usesNativeChromeX11 &&
          activeRt?._nativeDownloadDir &&
          typeof activeRt?._nativeCdpBrowser?.newBrowserCDPSession === "function"
        ) {
          try {
            cdpDlSession = await activeRt._nativeCdpBrowser.newBrowserCDPSession();
            cdpDlSession.on?.("Browser.downloadWillBegin", cdpOnWillBegin);
            cdpDlSession.on?.("Browser.downloadProgress", cdpOnProgress);
          } catch {
            cdpDlSession = null;
          }
        }

        const consumeCdpDownloadedBuffer = async (targetUrl = "") => {
          if (!cdpOrderedGuids.length || typeof activeRt?.consumeNativeDownloadFile !== "function") {
            return null;
          }
          // Prefer most recent matching URL, otherwise latest guid captured during this click
          let chosen = null;
          for (let i = cdpOrderedGuids.length - 1; i >= 0; i -= 1) {
            const entry = cdpDownloads.get(cdpOrderedGuids[i]);
            if (!entry || entry.consumed) continue;
            if (targetUrl && entry.url === targetUrl) {
              chosen = entry;
              break;
            }
            if (!chosen) chosen = entry;
          }
          if (!chosen) return null;
          if (chosen.state === "inProgress") {
            let waitTimer = null;
            await Promise.race([
              chosen.donePromise,
              new Promise((r) => {
                waitTimer = setTimeout(r, 3000);
                waitTimer.unref?.();
              }),
            ]);
            if (waitTimer) clearTimeout(waitTimer);
          }
          if (chosen.state !== "completed") return null;
          chosen.consumed = true;
          const buf = activeRt.consumeNativeDownloadFile(chosen.guid);
          if (!buf?.length) return null;
          return { buffer: buf, filename: chosen.suggestedFilename || "" };
        };

        const clickAndCapture = async (locator, dlTimeout) => {
          const clickStartTs = Date.now();
          lastClickStartTs = clickStartTs;
          let settled = false;
          let resolveResponse = null;
          const responsePromise = new Promise((resolve) => { resolveResponse = resolve; });
          const onResponse = async (resp) => {
            if (settled) return;
            try {
              const status = Number(resp.status?.() || 0);
              const url = String(resp.url?.() || "");
              if ((status === 404 || status === 410) && isAllowedGoogleUrl(url) && isGeneratedFileDownloadUrl(url)) {
                anyObservedExpiredStatus = status;
                return;
              }
              if (status < 200 || status >= 300) return;
              if (!isAllowedGoogleUrl(url)) return;
              const headers = resp.headers?.() || {};
              const ct = String(headers["content-type"] || "").toLowerCase();
              const cd = String(headers["content-disposition"] || "").toLowerCase();
              const isAttach = cd.includes("attachment");
              const isFileMime = isGeneratedFileContentType(ct);
              const isReqMediaCode = isRequestedMediaOrCodeType(ct);
              const isFileUrl =
                isGeneratedFileDownloadUrl(url) &&
                !ct.includes("text/html") &&
                !/json-rpc|batchexecute/i.test(url) &&
                (isReqMediaCode || !/^(?:image|font|audio|video)\/|text\/css|javascript/i.test(ct));
              if (!isAttach && !isFileMime && !isFileUrl && !(isReqMediaCode && isGeneratedFileDownloadUrl(url))) {
                return;
              }
              const body = await resp.body?.().catch(() => null);
              if (settled || !body?.length) return;
              const parsedName = parseContentDispositionFilename(headers["content-disposition"] || "");
              if (!isValidGeneratedFileBytes(body, { filename: parsedName || reqName, format: reqFormat })) {
                return;
              }
              settled = true;
              resolveResponse({
                __capturedBuffer: true,
                buffer: body,
                filename: parsedName,
                mimeType: ct,
              });
            } catch {}
          };
          try { page.on?.("response", onResponse); } catch {}

          const dlPromise = page
            .waitForEvent("download", { timeout: dlTimeout })
            .catch(() => null);
          const popupPromise = waitForPopup(dlTimeout).then(async (popup) =>
            popup ? captureFromPopup(popup, dlTimeout) : null
          );

          let stopPollers = false;
          // In-page Blob hook poller: poll clicked <a download href="blob:...">
          // quickly (40ms) so blob downloads win cleanly over CDP Download objects
          // whose createReadStream() rejects over remote CDP connections.
          const blobPromise = (async () => {
            if (!blobHookInstalled) return null;
            const deadline = Date.now() + dlTimeout;
            await delayMs(Math.min(40, dlTimeout));
            while (!stopPollers && !settled && Date.now() < deadline) {
              const elapsed = Date.now() - clickStartTs;
              const captured = await readCapturedBlobFromPage(clickStartTs, {
                includeUnclicked: elapsed >= 900,
              });
              if (captured) return captured;
              await delayMs(120);
            }
            return null;
          })();

          // Preview panel / two-step Export menu -> format item poller.
          const overlayPoll = (async () => {
            const deadline = Date.now() + Math.min(6000, dlTimeout);
            let clicksDone = 0;
            while (!stopPollers && !settled && clicksDone < 2 && Date.now() < deadline) {
              await delayMs(clicksDone === 0 ? 250 : 350);
              if (stopPollers || settled) break;
              if (await tagOverlayDownloadButton()) {
                clicksDone += 1;
                try {
                  const overlayLoc = page.locator(`[data-gem-dl-overlay="${tagId}"]`).first();
                  await page.evaluate((tag) => {
                    const el = document.querySelector(`[data-gem-dl-overlay="${tag}"]`);
                    if (el) el.setAttribute("data-gem-dl-clicked", tag);
                  }, tagId).catch(() => {});
                  await overlayLoc.click({ timeout: 5000 });
                } catch {}
              }
            }
            return clicksDone > 0;
          })();

          try {
            await locator.click({ timeout: 10_000 });
            const raceSources = [
              dlPromise.then((d) => (d ? { __win: "dl", value: d } : null)),
              responsePromise.then((r) => (r ? { __win: "resp", value: r } : null)),
              blobPromise.then((b) => (b ? { __win: "blob", value: b } : null)),
              popupPromise.then((p) => (p ? { __win: "popup", value: p } : null)),
            ];
            const firstNonNull = await new Promise((resolve) => {
              let pending = raceSources.length;
              let done = false;
              const timer = setTimeout(() => {
                if (!done) { done = true; resolve(null); }
              }, dlTimeout);
              timer.unref?.();
              for (const p of raceSources) {
                p.then(
                  (res) => {
                    if (done) {
                      if (res?.__win === "dl") res.value?.delete?.().catch(() => {});
                      return;
                    }
                    if (res) {
                      done = true;
                      clearTimeout(timer);
                      resolve(res);
                    } else if (--pending === 0) {
                      done = true;
                      clearTimeout(timer);
                      resolve(null);
                    }
                  },
                  () => {
                    if (!done && --pending === 0) {
                      done = true;
                      clearTimeout(timer);
                      resolve(null);
                    }
                  }
                );
              }
            });
            if (firstNonNull?.value) return firstNonNull.value;
            // Final check for a late blob or popup right at the deadline.
            const lateBlob = await readCapturedBlobFromPage(clickStartTs, { includeUnclicked: true });
            if (lateBlob) return lateBlob;
            if (popupPages.length) {
              return captureFromPopup(popupPages.shift(), 8000);
            }
            return null;
          } finally {
            settled = true;
            stopPollers = true;
            try { page.off?.("response", onResponse); } catch {}
            resolveResponse?.(null);
            void overlayPoll.catch(() => {});
          }
        };

        try {
          const candidateCount = Math.max(1, Number(located.candidateCount) || 1);
          const candidateTags = [];
          // Real hover first: hover-only download icons mount/become
          // visible on :hover, then re-query explicit buttons that
          // were absent during the initial locate.
          try {
            const chipLoc = page.locator(`[data-gem-dl-chip="${tagId}"]`).first();
            await chipLoc.hover({ timeout: 3000 }).catch(async () => {
              await page.evaluate((tag) => {
                const chip = document.querySelector(`[data-gem-dl-chip="${tag}"]`);
                if (!chip) return;
                for (const type of ["mouseenter", "mouseover", "mousemove"]) {
                  chip.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
                }
              }, tagId).catch(() => {});
            });
            await delayMs(200);
            const hoverCount = await page.evaluate((tag) => {
              const chip = document.querySelector(`[data-gem-dl-chip="${tag}"]`);
              if (!chip) return 0;
              const findDeepAll = (root, selector, maxNodes = 2000) => {
                const out = [];
                const seen = new Set();
                let visited = 0;
                const stack = [root];
                while (stack.length && visited < maxNodes) {
                  const cur = stack.pop();
                  if (!cur) continue;
                  visited += 1;
                  if (cur !== root && cur.nodeType === 1) {
                    let m = false;
                    try { m = cur.matches(selector); } catch {}
                    if (m && !seen.has(cur)) { seen.add(cur); out.push(cur); }
                  }
                  if (cur.shadowRoot) stack.push(cur.shadowRoot);
                  if (cur.children) {
                    for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
                  }
                }
                return out;
              };
              let n = 0;
              const freshButtons = findDeepAll(
                chip,
                "button[aria-label*='Download' i], button[aria-label*='下载'], button[aria-label*='Export' i], button[aria-label*='导出'], button.download-icon-button, .download-icon-button button, [class*='download'] button, button[class*='download'], a[download], .download-icon-button a"
              ).filter((el) => !el.hasAttribute("data-gem-dl-target"));
              const freshWrappers = findDeepAll(chip, ".download-icon-button").filter(
                (el) => !el.hasAttribute("data-gem-dl-target") && !freshButtons.includes(el)
              );
              for (const el of [...freshButtons, ...freshWrappers]) {
                el.setAttribute("data-gem-dl-target", `${tag}-h${n}`);
                n += 1;
              }
              return n;
            }, tagId).catch(() => 0);
            for (let h = 0; h < Number(hoverCount || 0); h += 1) {
              candidateTags.push(`${tagId}-h${h}`);
            }
          } catch {}
          for (let ci = 0; ci < candidateCount; ci += 1) {
            candidateTags.push(`${tagId}-${ci}`);
          }
          const clickDeadline = Date.now() + Math.min(Math.max(timeoutMs, 5_000), 45_000);
          for (let ci = 0; ci < candidateTags.length && !capturedResult; ci += 1) {
            const remaining = clickDeadline - Date.now();
            if (remaining <= 1000) break;
            const locator = page.locator(`[data-gem-dl-target="${candidateTags[ci]}"]`).first();
            const targetTimeout = ci === candidateTags.length - 1 ? 25_000 : 15_000;
            const dlTimeout = Math.max(1000, Math.min(remaining, timeoutMs, targetTimeout));
            try {
              capturedResult = await clickAndCapture(locator, dlTimeout);
            } catch {}
            // Two-step Export menu -> format item retry before pressing Escape
            // (overlay/menu may have mounted right after the candidate click).
            for (let step = 0; step < 2 && !capturedResult; step += 1) {
              const stepRemaining = clickDeadline - Date.now();
              if (stepRemaining <= 1000) break;
              try {
                if (!(await tagOverlayDownloadButton())) break;
                await page.evaluate((tag) => {
                  const el = document.querySelector(`[data-gem-dl-overlay="${tag}"]`);
                  if (el) el.setAttribute("data-gem-dl-clicked", tag);
                }, tagId).catch(() => {});
                capturedResult = await clickAndCapture(
                  page.locator(`[data-gem-dl-overlay="${tagId}"]`).first(),
                  Math.max(1000, Math.min(stepRemaining, timeoutMs, 15_000))
                );
              } catch {
                break;
              }
            }
            if (!capturedResult) {
              try { await page.keyboard.press("Escape"); } catch {}
            }
          }
          if (!capturedResult) {
            if (anyObservedExpiredStatus === 404 || anyObservedExpiredStatus === 410 || located?.chipDisabled) {
              const err = createRelayError(
                410,
                "ATTACHMENT_EXPIRED",
                "This generated file is no longer available upstream. Please ask Gemini to generate it again."
              );
              err.retryMode = "generate";
              throw err;
            }
            const err = createRelayError(502, "UPSTREAM_BUSY", "Upstream file download did not start");
            err.retryMode = "fetch";
            throw err;
          }

          if (capturedResult?.__capturedBuffer && Buffer.isBuffer(capturedResult.buffer)) {
            const bufName = sanitizeMediaFilename(
              preserveRequestedFilename(
                capturedResult.filename || "",
                reqName,
                located.fallbackName || "file.bin"
              ),
              "file.bin"
            );
            const rawCt = String(capturedResult.mimeType || "").split(";")[0].trim().toLowerCase();
            const fallbackMime = inferMimeFromFilename(bufName, mimeForFormat(reqFormat));
            const resolvedMime = sanitizeMimeType(
              rawCt && rawCt !== "application/octet-stream" ? rawCt : fallbackMime,
              fallbackMime
            );
            return {
              mode: "buffer",
              buffer: capturedResult.buffer,
              filename: bufName,
              mimeType: resolvedMime,
            };
          }

          if (capturedResult?.__popupUrl && popupDownloadUrl && isAllowedGoogleUrl(popupDownloadUrl)) {
            const popupName = sanitizeMediaFilename(
              preserveRequestedFilename(popupSuggestedName, reqName, located.fallbackName || "file.bin"),
              "file.bin"
            );
            return {
              mode: "https",
              upstreamDlUrl: popupDownloadUrl,
              suggestedFilename: popupName,
              mimeType: sanitizeMimeType(
                inferMimeFromFilename(popupName, mimeForFormat(reqFormat)),
                mimeForFormat(reqFormat)
              ),
              download: null,
            };
          }

          const download = capturedResult;
          const suggestedFilename = sanitizeMediaFilename(
            preserveRequestedFilename(
              download.suggestedFilename?.() || "",
              reqName,
              located.fallbackName || "file.bin"
            ),
            "file.bin"
          );
          const mimeType = sanitizeMimeType(
            inferMimeFromFilename(suggestedFilename, mimeForFormat(reqFormat)),
            mimeForFormat(reqFormat)
          );
          const upstreamDlUrl = String(download.url?.() || "").trim();

          // Step 1: When Playwright's Download event won the race against a
          // `blob:` click (common on connectOverCDP), read the captured Blob
          // BEFORE hooks are torn down!
          if (upstreamDlUrl.startsWith("blob:") || blobHookInstalled) {
            const hookedBlob = await readCapturedBlobFromPage(lastClickStartTs, { includeUnclicked: true });
            if (hookedBlob?.buffer?.length) {
              await download.delete?.().catch(() => {});
              const hookCt = String(hookedBlob.mimeType || "").split(";")[0].trim().toLowerCase();
              const resolvedHookMime = sanitizeMimeType(
                hookCt && hookCt !== "application/octet-stream" ? hookCt : mimeType,
                mimeType
              );
              const resolvedHookName = sanitizeMediaFilename(
                preserveRequestedFilename(hookedBlob.filename || suggestedFilename, reqName, located.fallbackName || "file.bin"),
                suggestedFilename
              );
              return { mode: "buffer", buffer: hookedBlob.buffer, filename: resolvedHookName, mimeType: resolvedHookMime };
            }
          }

          // Step 2: If download.url() is a blob: or data: URL, fetch its real
          // bytes directly inside the live page while still in runInRuntimeQueue.
          if (upstreamDlUrl.startsWith("blob:") || upstreamDlUrl.startsWith("data:")) {
            const directBlob = await readBlobOrDataUrlFromPage(upstreamDlUrl);
            if (
              directBlob?.buffer?.length &&
              isValidGeneratedFileBytes(directBlob.buffer, { filename: suggestedFilename, format: reqFormat })
            ) {
              await download.delete?.().catch(() => {});
              const bCt = String(directBlob.mimeType || "").split(";")[0].trim().toLowerCase();
              const resolvedBlobMime = sanitizeMimeType(
                bCt && bCt !== "application/octet-stream" ? bCt : mimeType,
                mimeType
              );
              return { mode: "buffer", buffer: directBlob.buffer, filename: suggestedFilename, mimeType: resolvedBlobMime };
            }
          }

          // Step 3: Consume download.createReadStream() directly when available
          // (works on local Playwright launch; rejects on remote connectOverCDP).
          const readStream =
            typeof download.createReadStream === "function"
              ? await download.createReadStream().catch(() => null)
              : null;
          if (readStream) {
            let buffer = Buffer.alloc(0);
            try {
              buffer = await readStreamToBuffer(readStream);
            } finally {
              await download.delete?.().catch(() => {});
            }
            if (buffer.length > 0) {
              return { mode: "buffer", buffer, filename: suggestedFilename, mimeType };
            }
          }

          // Step 4: Native X11 Chrome CDP download capture — read real bytes
          // directly from `_nativeDownloadDir/<guid>` without burning one-time
          // Remy/usercontent URLs on a second Node GET!
          const cdpCaptured = await consumeCdpDownloadedBuffer(upstreamDlUrl);
          if (
            cdpCaptured?.buffer?.length &&
            isValidGeneratedFileBytes(cdpCaptured.buffer, {
              filename: cdpCaptured.filename || suggestedFilename,
              format: reqFormat,
            })
          ) {
            await download.delete?.().catch(() => {});
            const cdpName = sanitizeMediaFilename(
              preserveRequestedFilename(cdpCaptured.filename || suggestedFilename, reqName, located.fallbackName || "file.bin"),
              suggestedFilename
            );
            return {
              mode: "buffer",
              buffer: cdpCaptured.buffer,
              filename: cdpName,
              mimeType: sanitizeMimeType(inferMimeFromFilename(cdpName, mimeType), mimeType),
            };
          }

          // Step 5: Fall back to HTTPS relay only when URL is on trusted Google allowlist.
          await download.delete?.().catch(() => {});
          if (isAllowedGoogleUrl(upstreamDlUrl)) {
            return { mode: "https", upstreamDlUrl, suggestedFilename, mimeType, download: null };
          }
          const failure = await download.failure?.().catch(() => null);
          const err = createRelayError(
            502,
            "UPSTREAM_BUSY",
            failure || "Failed to initialize the upstream file download stream"
          );
          err.retryMode = "fetch";
          throw err;
        } finally {
          try { browserContext?.off?.("page", onPopupPage); } catch {}
          for (const popup of popupPages.splice(0)) {
            await popup.close?.().catch(() => {});
          }
          if (cdpDlSession) {
            try { cdpDlSession.off?.("Browser.downloadWillBegin", cdpOnWillBegin); } catch {}
            try { cdpDlSession.off?.("Browser.downloadProgress", cdpOnProgress); } catch {}
            await cdpDlSession.detach?.().catch(() => {});
          }
          // Clean up any unconsumed CDP download files immediately
          for (const entry of cdpDownloads.values()) {
            if (!entry.consumed && entry.state === "completed") {
              try { activeRt?.consumeNativeDownloadFile?.(entry.guid); } catch {}
            }
          }
          await page
            .evaluate((tag) => {
              try {
                const state = window.__gemDlBlobHooks?.[tag];
                if (state) {
                  if (state.origCreateObjectURL) URL.createObjectURL = state.origCreateObjectURL;
                  if (state.origAnchorClick) HTMLAnchorElement.prototype.click = state.origAnchorClick;
                  delete window.__gemDlBlobHooks[tag];
                }
              } catch {}
              document.querySelectorAll(
                `[data-gem-dl-target^="${tag}"], [data-gem-dl-chip="${tag}"], [data-gem-dl-overlay="${tag}"], [data-gem-dl-clicked="${tag}"]`
              ).forEach((el) => {
                el.removeAttribute("data-gem-dl-target");
                el.removeAttribute("data-gem-dl-chip");
                el.removeAttribute("data-gem-dl-overlay");
                el.removeAttribute("data-gem-dl-clicked");
              });
            }, tagId)
            .catch(() => {});
        }
      },
      {
        signal: controller.signal,
        userId: String(userId || ""),
        cid: cleanCid,
        timeoutMs,
      }
    );

    if (resolved?.mode === "buffer") {
      if (typeof onStreamReady === "function") {
        await onStreamReady({
          stream: Readable.from([resolved.buffer]),
          filename: resolved.filename,
          mimeType: resolved.mimeType,
          contentLength: String(resolved.buffer.length),
          pipeline,
        });
      }
      return {
        ok: true,
        filename: resolved.filename,
        mimeType: resolved.mimeType,
        zeroDiskDirectStream: false,
      };
    }

    if (resolved?.mode === "https") {
      const directRes = await streamDirectHttpsUrl(
        resolved.upstreamDlUrl,
        resolved.suggestedFilename,
        resolved.mimeType
      ).catch((err) => ({ ok: false, status: 0, error: err }));
      if (directRes?.ok) {
        resolvedGeneratedFileUrlCache.set(cacheKey, {
          url: resolved.upstreamDlUrl,
          filename: resolved.suggestedFilename,
          mimeType: resolved.mimeType,
          at: Date.now(),
        });
        return directRes;
      }
      resolvedGeneratedFileUrlCache.delete(cacheKey);
      const classified = classifyGeneratedFileStreamFailure(directRes?.status, {
        authExpired: Boolean(directRes?.authExpired),
      });
      const failErr = createRelayError(
        classified.status,
        classified.code,
        classified.code === "SLOT_AUTH_EXPIRED"
          ? "The bound account's sign-in has expired. Please ask an administrator to verify it again."
          : classified.code === "MEDIA_TOKEN_EXPIRED"
            ? "The generated file link has expired. Fetching it again…"
            : `The upstream file stream returned status ${directRes?.status || 502}`
      );
      failErr.retryMode = classified.retryMode;
      failErr.cid = cleanCid;
      failErr.turnIndex = reqTurnIdx;
      throw failErr;
    }

    return { ok: true, filename: resolved?.filename || reqName, mimeType: resolved?.mimeType || "application/octet-stream" };
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) throw err;
    const normalized = normalizeActionError(err);
    // CSV/TSV previewTable safety net for non-Canvas Python sandbox chips:
    // only after real upstream download fails (expired sandbox kernel),
    // never for Office/PDF/binary formats, and never on auth expiry.
    const isDelimitedFormat = reqFormat === "csv" || reqFormat === "tsv";
    const isUpstreamExpiredOrMissing =
      normalized.status !== 401 &&
      normalized.code !== "SLOT_AUTH_EXPIRED" &&
      (normalized.status === 404 ||
        normalized.status === 410 ||
        normalized.code === "ATTACHMENT_EXPIRED" ||
        normalized.code === "MEDIA_TOKEN_EXPIRED" ||
        normalized.code === "NOT_FOUND" ||
        normalized.code === "UPSTREAM_BUSY");
    if (reqSource !== "canvas" && isDelimitedFormat && isUpstreamExpiredOrMissing && previewTable) {
      const delimiter = reqFormat === "tsv" ? "\t" : ",";
      const fallbackBuf = serializePreviewTableDelimited(previewTable, delimiter);
      if (fallbackBuf?.length) {
        const fallbackName = sanitizeMediaFilename(
          preserveRequestedFilename("", reqName, `data.${reqFormat}`),
          `data.${reqFormat}`
        );
        const fallbackMime =
          reqFormat === "tsv"
            ? "text/tab-separated-values; charset=utf-8"
            : "text/csv; charset=utf-8";
        if (typeof onStreamReady === "function") {
          await onStreamReady({
            stream: Readable.from([fallbackBuf]),
            filename: fallbackName,
            mimeType: fallbackMime,
            contentLength: String(fallbackBuf.length),
            pipeline,
          });
        }
        return {
          ok: true,
          filename: fallbackName,
          mimeType: fallbackMime,
          previewTableFallback: true,
          zeroDiskDirectStream: false,
        };
      }
    }
    if (!normalized.retryMode) {
      normalized.retryMode =
        normalized.status === 401 || normalized.code === "ATTACHMENT_EXPIRED" ? "generate" : "fetch";
    }
    normalized.cid = normalized.cid || cleanCid;
    if (normalized.turnIndex === undefined) normalized.turnIndex = reqTurnIdx;
    throw normalized;
  } finally {
    cleanupLink();
  }
}

