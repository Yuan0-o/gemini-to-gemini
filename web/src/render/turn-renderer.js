/**
 * Full user-turn and model-reply-turn renderer plus the real upstream interaction controller (M09 Frontend-Render).
 *
 * - User turns: historical uploaded images rendered via M08 createUserImageThumbnails, non-image file pills, and an inline edit box
 *   ("Cancel" needs no request; "Save and regenerate" truncates the branch and recomputes, never appending a duplicate turn).
 * - Model turns: collapsible thinking process with stopwatch, four-stage interference-proof Markdown/KaTeX body, citation badges and "Sources (N)" drawer,
 *   four rich-card types, Deep Research plan-approval card, M08 adaptive media gallery, Canvas chip cards raised via the constructor callback onOpenCanvas
 *   (never import M10 directly), and a full bottom action bar (copy, Web Speech TTS read-aloud and stop, regenerate, draft switcher,
 *   the five-level reply-style menu hosted by the M07 overlayManager, like/dislike synced to the real upstream with a second click reverting to none,
 *   and the share dialog hosted by the M07 overlayManager, clearly distinguishing "Visible to signed-in members" from "Anyone with the public link can view").
 * - Every real upstream write snapshots state first; on failure it rolls back atomically and toasts "That didn't go through; the previous state was restored. Please try again".
 * - Never import M10 (canvas-drawer/genui-sandbox) directly, never register a global Escape listener, never call native dialogs.
 */

import {
  UI_COPY,
  formatThinkingDuration,
  formatDraftCounter,
} from "../core/ui-copy.js";
import { appStore } from "../core/app-store.js";
import { overlayManager, OVERLAY_TYPES } from "../core/overlay-manager.js";
import {
  apiClient,
  buildMediaDescriptor,
  VALID_MODIFY_STYLES,
  VALID_FEEDBACK_RATINGS,
  VALID_SHARE_MODES,
  VALID_RESEARCH_ACTIONS,
  VALID_ACTION_DECISIONS,
  generateRequestId,
} from "../core/api-client.js";
import {
  createMediaGallery,
  createUserImageThumbnails,
  formatByteSize,
  isSafeMediaStreamUrl,
} from "../features/media-gallery.js";
import { Icons, geminiSparkleSvg } from "../icons.js";
import { openAttachmentPreview, extensionFromFileTypeBadge } from "../features/attachment-preview.js";
import { chunkSpeakableText, resolveSpeechLanguage } from "../core/speech.js";
import { saveBase64ViaAndroidBridge } from "../core/android-download-bridge.js";
import { createImeEnterGuard } from "../core/input-env.js";
import {
  RENDER_EXTENDED_COPY,
  isStartingCurrencyDollar,
  isLikelyCurrencyExpression,
  renderMarkdownPipeline,
  bindMarkdownInteractions,
  isSafeHref,
} from "./markdown-katex.js";
import {
  createCitationsDrawer,
  createRichCardsStrip,
  createResearchPlanCard,
  createActionConfirmationCard,
  createInteractiveCardsStrip,
  normalizeCitationsList,
  normalizeRichCardItem,
  normalizeResearchPlan,
  normalizeActionConfirmation,
  normalizeInteractiveCardsList,
} from "./rich-cards.js";

export const MODIFY_POPOVER_OVERLAY_ID = "gem-turn-modify-popover";
export const MORE_ACTIONS_POPOVER_OVERLAY_ID = "gem-turn-more-popover";
export const SHARE_MODAL_OVERLAY_ID = "gem-turn-share-modal";

export const MODIFY_STYLE_OPTIONS = Object.freeze([
  Object.freeze({ style: "shorter", label: UI_COPY.streaming.modifyStyles.shorter }),
  Object.freeze({ style: "longer", label: UI_COPY.streaming.modifyStyles.longer }),
  Object.freeze({ style: "simpler", label: UI_COPY.streaming.modifyStyles.simpler }),
  Object.freeze({ style: "casual", label: UI_COPY.streaming.modifyStyles.casual }),
  Object.freeze({ style: "professional", label: UI_COPY.streaming.modifyStyles.professional }),
]);

export const SHARE_MODE_OPTIONS = Object.freeze([
  Object.freeze({
    mode: "internal_link",
    scopeLabel: RENDER_EXTENDED_COPY.shareInternalScope,
    actionLabel: RENDER_EXTENDED_COPY.copyInternalLink,
  }),
  Object.freeze({
    mode: "upstream_public",
    scopeLabel: RENDER_EXTENDED_COPY.sharePublicScope,
    actionLabel: RENDER_EXTENDED_COPY.generatePublicShareLink,
  }),
]);

const CHEVRON_LEFT_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>`;

const TUNE_SLIDERS_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2.2" fill="currentColor"/><circle cx="15" cy="17" r="2.2" fill="currentColor"/></svg>`;

const LOCK_ICON_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 1 1 8 0v4"/></svg>`;

const PUBLIC_GLOBE_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>`;

const ZIP_BADGE_SVG = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4" fill="#5F6368"/><rect x="10" y="5" width="2" height="2" fill="#FFFFFF"/><rect x="12" y="7" width="2" height="2" fill="#FFFFFF"/><rect x="10" y="9" width="2" height="2" fill="#FFFFFF"/><rect x="12" y="11" width="2" height="2" fill="#FFFFFF"/><rect x="10" y="13" width="4" height="5" rx="1" fill="#FFFFFF"/><rect x="11" y="14.5" width="2" height="2" fill="#5F6368"/></svg>`;

const FILE_BADGE_SVG = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4" fill="#5F6368"/><path d="M8 8.5h8M8 12h8M8 15.5h5" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round"/></svg>`;

const WRENCH_STEP_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"/></svg>`;

const MONITOR_STEP_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M8.5 20h7M12 16.5V20"/></svg>`;

const CHECK_CIRCLE_OUTLINE_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8.8 12.2 2.2 2.2 4.3-4.6"/></svg>`;

const THINKING_DOTS_HTML = `<span class="gem-thinking-dots" aria-hidden="true"><span class="gem-thinking-dot"></span><span class="gem-thinking-dot"></span><span class="gem-thinking-dot"></span></span>`;

function isSafeLocalPreviewUrl(url) {
  const raw = String(url ?? "").trim();
  return raw.startsWith("blob:") || raw.startsWith("data:image/");
}

function isArchiveAttachment(file = {}) {
  const name = String(file?.filename ?? file?.name ?? "").toLowerCase();
  const mime = String(file?.mimeType ?? "").toLowerCase();
  const fType = String(file?.fileType ?? "").toLowerCase();
  return (
    /\.(?:zip|7z|rar|tar|gz|tgz|bz2|xz)$/.test(name) ||
    fType === "zip" ||
    fType === "7z" ||
    fType === "tar" ||
    fType === "gz" ||
    mime.includes("zip") ||
    mime.includes("compressed") ||
    mime.includes("archive") ||
    mime.includes("tar")
  );
}

function formatThinkingHeaderText(thinking = {}) {
  const title = String(thinking?.title ?? "").trim();
  if (title) {
    return title;
  }
  if (thinking?.isThinking) {
    return UI_COPY.streaming.thinking;
  }
  const secs = Number(thinking?.durationSec) || 0;
  return secs > 0 ? formatThinkingDuration(secs) : UI_COPY.streaming.expandThinking;
}

const THINKING_TICK_MS = 500;

/**
 * "In Gemini" (attachments_ready) is a transient confirmation shown in
 * the thinking/status area — that area belongs to the AI thinking
 * display, so the label must clear itself after exactly 2 seconds and
 * let thinking/streaming status take over. It must never hang there.
 */
export const ATTACHMENT_READY_DISPLAY_MS = 2000;
export const ATTACHMENT_READY_TITLE = "In Gemini";

/**
 * One-shot-per-turn clear timer. schedule() replaces any pending timer
 * for the turn (no stacking, no dead loop); cancel/cancelAll release
 * timers on new turn, abort, conversation switch, and unmount/destroy.
 * Timer functions are injectable for fake-timer tests.
 */
export function createAttachmentReadyClearTimer({
  delayMs = ATTACHMENT_READY_DISPLAY_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  onClear = null,
} = {}) {
  const timers = new Map(); // turnIndex -> timeout id
  function cancel(turnIndex) {
    const id = timers.get(turnIndex);
    if (id === undefined) return false;
    clearTimeoutFn(id);
    timers.delete(turnIndex);
    return true;
  }
  function cancelAll() {
    for (const id of timers.values()) clearTimeoutFn(id);
    timers.clear();
  }
  function schedule(turnIndex) {
    cancel(turnIndex);
    const id = setTimeoutFn(() => {
      timers.delete(turnIndex);
      onClear?.(turnIndex);
    }, delayMs);
    id?.unref?.();
    timers.set(turnIndex, id);
    return id;
  }
  return {
    schedule,
    cancel,
    cancelAll,
    has: (turnIndex) => timers.has(turnIndex),
    get size() {
      return timers.size;
    },
  };
}

/**
 * Pure title clear: only clears while the title is still exactly the
 * ready label. If real thinking/streaming already replaced it, the
 * newer title is left untouched. Returns the same turn when no change.
 */
export function clearAttachmentReadyTitle(turn) {
  if (!turn || turn.thinking?.title !== ATTACHMENT_READY_TITLE) return turn;
  const next = cloneTurnSnapshot(turn);
  next.thinking.title = "";
  return next;
}

function clearElement(el) {
  if (!el) return;
  if (typeof el.innerHTML === "string") {
    el.innerHTML = "";
  }
  while (el.children && el.children.length > 0) {
    el.children[el.children.length - 1].remove?.();
  }
}

async function defaultCopyText(
  text,
  { win = globalThis.window ?? null, doc = globalThis.document ?? null } = {},
) {
  const value = String(text ?? "");
  const nav = win?.navigator ?? globalThis.navigator ?? null;
  if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
    await nav.clipboard.writeText(value);
    return true;
  }
  if (doc && typeof doc.createElement === "function" && doc.body && typeof doc.execCommand === "function") {
    const ta = doc.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;opacity:0;pointer-events:none;left:-9999px;";
    doc.body.appendChild(ta);
    ta.select?.();
    let ok = false;
    try {
      ok = Boolean(doc.execCommand("copy"));
    } finally {
      ta.remove?.();
    }
    return ok;
  }
  return false;
}

function normalizeFeedbackState(raw) {
  const s = String(raw ?? "none").trim().toLowerCase();
  return VALID_FEEDBACK_RATINGS.includes(s) ? s : "none";
}

function normalizeCanvasItem(raw, idx = 0) {
  if (!raw || typeof raw !== "object") return null;
  const canvasId = String(raw.canvasId ?? raw.id ?? `canvas_${idx}`).trim();
  if (!canvasId) return null;
  return {
    canvasId,
    title: String(raw.title ?? "").trim() || UI_COPY.canvasMedia.openCanvas,
    subtitle: String(raw.subtitle ?? "").trim(),
    language: String(raw.language ?? "").trim(),
    kind: String(raw.kind ?? "document").trim() || "document",
    content: String(raw.content ?? ""),
    isInteractive: Boolean(raw.isInteractive),
    openable: raw.openable !== false,
    inlinePreview: Boolean(raw.inlinePreview),
  };
}

const GENERATED_FILE_MIME_BY_EXT = Object.freeze({
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  pdf: "application/pdf", csv: "text/csv", tsv: "text/tab-separated-values",
  md: "text/markdown", txt: "text/plain", html: "text/html",
  json: "application/json", zip: "application/zip", rtf: "application/rtf",
});

function normalizeGeneratedFileItem(raw, idx = 0) {
  if (!raw || typeof raw !== "object") return null;
  if (String(raw.source || "").toLowerCase() === "local-reply" || raw.localExport ||
      /^Save reply as /i.test(String(raw.name || ""))) return null;
  const name = String(raw.name ?? raw.filename ?? "").trim();
  let filename = String(raw.filename ?? name ?? "").trim();
  if (!name && !filename) return null;
  // Heal stale extensionless chips ("sample_document-v2" + DOCX/WORD,
  // "report_v1.2" + EXCEL) so preview/download use the real extension.
  const urlFormat = (() => { try { return new URL(String(raw.downloadUrl||""), "http://local.invalid").searchParams.get("format") || ""; } catch { return ""; } })();
  const badgeExt = extensionFromFileTypeBadge(raw.fileType) || extensionFromFileTypeBadge(raw.format) ||
    (["doc","docx","xls","xlsx","ppt","pptx"].includes(urlFormat) ? urlFormat : "");
  const currentExt = (filename.match(/\.([a-z0-9]{2,10})$/i)?.[1] || "").toLowerCase();
  const knownExt = GENERATED_FILE_MIME_BY_EXT[currentExt] ? currentExt : "";
  const healedExt = (knownExt === "html" && ["doc","docx","xls","xlsx","ppt","pptx"].includes(badgeExt))
    ? badgeExt : knownExt || badgeExt;
  if (filename && badgeExt && ["word", "excel", "powerpoint"].includes(currentExt)) {
    filename = `${filename.slice(0, filename.length - currentExt.length - 1)}.${badgeExt}`;
  } else if (filename && badgeExt && (!knownExt || (knownExt === "html" && healedExt !== "html"))) {
    filename = filename.replace(/\.html?$/i, "");
    filename = `${filename.replace(/\.+$/, "")}.${badgeExt}`;
  }
  const rawUrl = String(raw.downloadUrl ?? "").trim();
  let safeDownloadUrl = rawUrl.startsWith("/api/gemini/") ? rawUrl : "";
  if (safeDownloadUrl && filename && healedExt) {
    try {
      const url = new URL(safeDownloadUrl, "http://local.invalid");
      url.searchParams.set("filename", filename);
      url.searchParams.set("format", healedExt);
      safeDownloadUrl = `${url.pathname}?${url.searchParams.toString()}`;
    } catch {}
  }
  const rawStreamUrl = String(raw.streamUrl ?? "").trim();
  const safeStreamUrl = rawStreamUrl.startsWith("/api/gemini/media/") || rawStreamUrl.startsWith("/api/gemini/assets/") ? rawStreamUrl : "";
  const fileId = String(raw.fileId ?? raw.mediaId ?? `gfile_${idx}`).trim() || `gfile_${idx}`;
  const rawPreview = raw.previewTable && typeof raw.previewTable === "object" ? raw.previewTable : null;
  const previewTable =
    rawPreview && Array.isArray(rawPreview.headers) && Array.isArray(rawPreview.rows) && rawPreview.headers.length > 0
      ? {
          headers: rawPreview.headers.map((h) => String(h ?? "")),
          rows: rawPreview.rows.filter(Array.isArray).map((r) => r.map((c) => String(c ?? ""))),
        }
      : null;
  return {
    fileId,
    mediaId: String(raw.mediaId ?? fileId).trim() || fileId,
    fileIndex: Number.isInteger(Number(raw.fileIndex)) && Number(raw.fileIndex) >= 0 ? Number(raw.fileIndex) : idx,
    turnIndex: Number.isInteger(Number(raw.turnIndex)) && Number(raw.turnIndex) >= 0 ? Number(raw.turnIndex) : -1,
    itemIndex: Number.isInteger(Number(raw.itemIndex)) && Number(raw.itemIndex) >= 0 ? Number(raw.itemIndex) : idx,
    slotKind: "generatedFile",
    kind: "file",
    ...(raw.assetId ? { assetId: String(raw.assetId) } : {}),
    name: name || filename,
    filename: filename || name,
    fileType: healedExt ? healedExt.toUpperCase() : String(raw.fileType ?? "").trim().toUpperCase() || "FILE",
    mimeType: (() => {
      const mime = String(raw.mimeType ?? "").trim();
      const generic = !mime || mime.toLowerCase().split(";")[0].trim() === "application/octet-stream";
      return generic && healedExt && GENERATED_FILE_MIME_BY_EXT[healedExt]
        ? GENERATED_FILE_MIME_BY_EXT[healedExt] : mime;
    })(),
    size: Number.isFinite(Number(raw.size)) && Number(raw.size) >= 0 ? Number(raw.size) : null,
    streamUrl: safeStreamUrl,
    downloadUrl: safeDownloadUrl,
    extractionState: ["ready", "pending", "unresolved"].includes(raw.extractionState)
      ? raw.extractionState
      : safeStreamUrl || safeDownloadUrl
        ? "ready"
        : "pending",
    ...(previewTable ? { previewTable } : {}),
    ...(raw.source ? { source: String(raw.source) } : {}),
    ...(raw.canvasId ? { canvasId: String(raw.canvasId) } : {}),
    ...(healedExt ? { format: healedExt } : raw.format ? { format: String(raw.format) } : {}),
    ...(raw.localExport ? { localExport: true } : {}),
    ...(raw.chipLocator && typeof raw.chipLocator === "object"
      ? { chipLocator: { kind: String(raw.chipLocator.kind || ""), ordinal: Number(raw.chipLocator.ordinal) || 0 } }
      : {}),
  };
}

export function appendDownloadParam(url) {
  const raw = String(url ?? "").trim();
  if (!raw) return "";
  if (/[?&]download=/.test(raw)) return raw;
  return `${raw}${raw.includes("?") ? "&" : "?"}download=1`;
}

/**
 * Fetch a generated file's blob: signed streamUrl first (410 recovery via
 * fetchMediaWithRecovery -> media/refresh), Playwright downloadUrl as
 * fallback. Never resends a prompt.
 */
function normalizeOfficeFormat(file) {
  const rawFmt = String(file?.format || "").trim().toLowerCase();
  const ext = String(file?.filename || file?.name || "").trim().toLowerCase().match(/\.([a-z0-9]{2,6})$/)?.[1] || "";
  const candidate = rawFmt || ext;
  if (candidate === "word") return "docx";
  if (candidate === "excel") return "xlsx";
  if (candidate === "powerpoint") return "pptx";
  return candidate;
}

export async function assertOfficeBlobMagic(blob, file) {
  const fmt = normalizeOfficeFormat(file);
  if (!["docx", "xlsx", "pptx", "doc", "xls", "ppt"].includes(fmt)) return;
  const head = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
  const isZip =
    head.length >= 4 &&
    head[0] === 0x50 &&
    head[1] === 0x4b &&
    ((head[2] === 0x03 && head[3] === 0x04) ||
      (head[2] === 0x05 && head[3] === 0x06) ||
      (head[2] === 0x07 && head[3] === 0x08));
  if (["docx", "xlsx", "pptx"].includes(fmt)) {
    if (!isZip) {
      const err = new Error(`Invalid ${fmt} file returned from upstream`);
      err.code = "UPSTREAM_BUSY";
      err.retryMode = "fetch";
      throw err;
    }
    return;
  }
  const isOle2 =
    head.length >= 4 &&
    head[0] === 0xd0 &&
    head[1] === 0xcf &&
    head[2] === 0x11 &&
    head[3] === 0xe0;
  const textHead = new TextDecoder("utf-8", { fatal: false })
    .decode(head)
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  const isHtml = textHead.startsWith("<!doctype html") || textHead.startsWith("<html");
  const isRtf = textHead.startsWith("{\\rtf");
  const isOfficeXml =
    !isHtml &&
    (textHead.startsWith("<?xml") || /^<(?:w:worddocument|workbook|pkg:package)\b/.test(textHead)) &&
    /(?:schemas-microsoft-com:office|mso-application|worddocument|spreadsheetml|presentationml|office:spreadsheet|schemas\.openxmlformats\.org|schemas\.microsoft\.com\/office)/i.test(
      textHead
    );
  if (isHtml || !(isOle2 || isZip || isRtf || isOfficeXml)) {
    const err = new Error(`Invalid ${fmt} file returned from upstream`);
    err.code = "UPSTREAM_BUSY";
    err.retryMode = "fetch";
    throw err;
  }
}

export async function fetchGeneratedFileBlob(file, { api = null, cid = "", fetchImpl = null } = {}) {
  const streamUrl = String(file?.streamUrl ?? "").trim();
  if (streamUrl && api && typeof api.fetchMediaWithRecovery === "function") {
    try {
      const { response } = await api.fetchMediaWithRecovery({
        url: appendDownloadParam(streamUrl),
        cid,
        mediaId: file.mediaId || file.fileId || "",
        descriptor: buildMediaDescriptor(file),
      });
      const blob = await response.blob();
      await assertOfficeBlobMagic(blob, file);
      return blob;
    } catch (err) {
      if (!file?.downloadUrl) throw err;
      // Refresh missing/failed: fall through to generated-file route.
    }
  }
  const downloadUrl = String(file?.downloadUrl ?? "").trim();
  if (!downloadUrl) {
    const err = new Error("This file is not ready to download yet. Please retry fetching it.");
    err.retryMode = "fetch";
    throw err;
  }
  const doFetch =
    fetchImpl || (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
  if (!doFetch) throw new Error("File download is unavailable in this browser.");
  const resolvedDownloadUrl = typeof api?.resolveUrl === "function" ? api.resolveUrl(downloadUrl) : downloadUrl;
  const res = await doFetch(resolvedDownloadUrl, { method: "GET", credentials: "include" });
  if (!res.ok) {
    let errMsg = `File download failed (HTTP ${res.status})`;
    let errCode = "";
    let retryMode = res.status === 401 ? "generate" : "fetch";
    try {
      const errJson = await res.json();
      if (errJson?.error || errJson?.message) errMsg = String(errJson.error || errJson.message);
      if (errJson?.code) errCode = String(errJson.code);
      if (errJson?.retryMode === "fetch" || errJson?.retryMode === "generate") {
        retryMode = errJson.retryMode;
      }
    } catch {}
    const err = new Error(errMsg);
    err.status = res.status;
    if (errCode) err.code = errCode;
    err.retryMode = retryMode;
    throw err;
  }
  const blob = await res.blob();
  await assertOfficeBlobMagic(blob, file);
  return blob;
}

/**
 * Memoized blob fetcher for a generated-file preview: concurrent/repeat
 * calls share one promise, but a REJECTED promise is dropped so a later
 * retry/download inside the preview actually re-fetches instead of
 * replaying the transient failure forever.
 */
export function createCachedBlobFetcher(fetchFn) {
  let cachedBlobPromise = null;
  return () => {
    if (!cachedBlobPromise) {
      const promise = (async () => fetchFn())();
      cachedBlobPromise = promise;
      promise.catch(() => {
        if (cachedBlobPromise === promise) cachedBlobPromise = null;
      });
    }
    return cachedBlobPromise;
  };
}

/**
 * Retry semantics: "fetch" = upstream already generated the turn/file, only
 * extraction/download failed (re-extract from cid, NEVER resend prompt);
 * "generate" = generation itself failed (regenerate/resend).
 */
export function deriveErrorRetryMode({ retryMode = "", code = "", message = "", cid = "", turn = null } = {}) {
  const explicit = String(retryMode || turn?.errorRetryMode || "").trim().toLowerCase();
  if (explicit === "fetch" || explicit === "generate") return explicit;
  const codeUpper = String(code || turn?.errorCode || "").trim().toUpperCase();
  const msg = String(message || turn?.error || "");
  const hasCid = Boolean(String(cid || "").trim());
  if (
    hasCid &&
    (codeUpper === "MEDIA_EXTRACTION_FAILED" ||
      codeUpper === "MEDIA_TOKEN_EXPIRED" ||
      /could not be extracted|generated upstream but|file link has expired|media token expired/i.test(msg))
  ) {
    return "fetch";
  }
  return "generate";
}

function normalizeThinkingStepsList(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const valid = new Set(["thought", "terminal", "tool", "complete"]);
  return rawSteps
    .filter((s) => s && typeof s === "object")
    .map((s) => ({
      kind: valid.has(String(s.kind || "").toLowerCase()) ? String(s.kind).toLowerCase() : "thought",
      text: String(s.text ?? "").trim(),
    }))
    .filter((s) => Boolean(s.text));
}

function normalizeGoalStatusObj(rawStatus) {
  if (!rawStatus || typeof rawStatus !== "object") return null;
  const label = String(rawStatus.label ?? "").trim();
  if (!label) return null;
  const rawState = String(rawStatus.status ?? "").toLowerCase();
  const isWaiting =
    rawState === "waiting" ||
    rawState === "paused" ||
    /waiting for your input|waiting for input|waiting for user|waiting for (?:your )?(?:answer|selection|decision|approval)|needs? your (?:input|permission|confirmation|answer|selection|decision|approval)|等待.*输入|等待.*确认|需要.*确认|已暂停/i.test(
      label,
    );
  return {
    status: isWaiting ? "waiting" : rawState === "working" ? "working" : "complete",
    label,
  };
}

/**
 * Deep-clone a single Turn DTO snapshot for lossless atomic rollback when an upstream write fails.
 */
export function stripExecutionLeak(text = "", { thinking = false, hasFile = false } = {}) {
  let md = String(text || "");
  md = md.replace(/(^|\n)[ \t]*(?:Analyzing\s*Python\s*Code|AnalyzingPythonCode|Executing\s*Python\s*Code|Running\s*Python\s*Code|正在分析\s*Python\s*代码)[\s\S]*$/i, "$1");
  md = md.replace(/(^|\n)[^\n]*(?:Python\s*Code\s*output|Code\s*execution\s*output)[^\n]*[\s\S]*$/i, "$1");
  const isExecBase = (c) =>
    /\bpkgutil\b|\biter_modules\s*\(|\bfind_spec\s*\(|\bimportlib\.metadata\b|\bdistributions\s*\(\)|\bshutil\.which\s*\(/i.test(c) ||
    (/__import__\s*\(/i.test(c) && /(?:print\s*\(|ImportError|AVAILABLE)/i.test(c)) ||
    (/\bexcept\s+(?:ImportError|ModuleNotFoundError)\b/i.test(c) && /\bprint\s*\(/i.test(c)) ||
    (/\bsys\.(?:modules|path|version|executable)\b/i.test(c) && /\bprint\s*\(/i.test(c)) ||
    (/\bsubprocess\b/i.test(c) && /\bpip\b|\bwhich\b|['"]-c['"]/i.test(c)) ||
    (/(?:os\.listdir|glob\.glob|\.glob\s*\()/i.test(c) && /font/i.test(c)) ||
    /\bfrom\s+(?:docx\.(?:shared|enum|oxml|table|section)|pptx\.(?:util|dml|enum|chart|oxml)|openpyxl\.(?:styles|utils|chart|drawing|worksheet|formatting)|reportlab\.(?:lib|platypus|pdfgen|pdfbase|graphics))\b/i.test(c) ||
    /['"]\/mnt\/data\/[^'"]+['"]/.test(c) ||
    (/\b(?:libreoffice|soffice|pandoc|wkhtmltopdf|pdftoppm|unoconv)\b/i.test(c) &&
      /\b(?:subprocess|os\.system|os\.popen|check_output|check_call)\b|--headless|--convert-to/i.test(c)) ||
    (/(?:from|import)\s+(?:docx|pptx|openpyxl|xlsxwriter|pandas|matplotlib|reportlab|fpdf|weasyprint|xlwt|xlrd|pypdf|pypdf2|fitz|pdfplumber|olefile|odf|odfpy|lxml|cairosvg|zipfile)\b/i.test(c) &&
      /(?:\.save\s*\(|to_excel|to_csv|savefig|Document\s*\(|Workbook\s*\(|Presentation\s*\(|ExcelWriter\s*\(|SimpleDocTemplate\s*\(|FPDF\s*\(|load_workbook\s*\(|open_workbook\s*\(|\.(?:docx?|xlsx?|pptx?|pdf)\b)/i.test(c)) ||
    (/['"](?:docx|pptx|openpyxl|xlsxwriter|xlwt|xlrd|xlutils|reportlab|fpdf|pandas|pypdf|fitz)['"]/i.test(c) &&
      /(?:__import__|importlib|find_spec|AVAILABLE|NOT available)/i.test(c)) ||
    /matplotlib\.font_manager|fontManager\.ttflist|chinese_fonts|Python\s*Code\s*output|Code\s*execution\s*output/i.test(c) ||
    /^\s*(?:File\s+(?:saved|created|generated)\s+(?:to|at)|Successfully\s+(?:created|saved|generated)|Saved\s+to)\b[^\n]*\.(?:docx?|xlsx?|pptx?|pdf|csv|zip)\b/im.test(c);
  // Strip unfenced raw Python execution blocks if rendered outside <pre>/<code-block>.
  if (/(?:^|\n)[ \t]*(?:import|from)\s+[a-zA-Z_]/m.test(md)) {
    const segs = md.split(/(\r?\n[ \t]*\r?\n)/);
    let unfencedChanged = false;
    for (let i = 0; i < segs.length; i += 2) {
      const seg = segs[i];
      if (!seg || seg.includes("```")) continue;
      const lines = seg.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length < 2) continue;
      const startsImport =
        /^[ \t]*(?:import|from)\s+[a-zA-Z_][\w.]*/.test(lines[0]) ||
        (/^[ \t]*#/.test(lines[0]) && /^[ \t]*(?:import|from)\s+[a-zA-Z_][\w.]*/.test(lines[1] || ""));
      if (startsImport && isExecBase(seg)) {
        segs[i] = "";
        unfencedChanged = true;
      }
    }
    if (unfencedChanged) md = segs.join("");
  }
  const isExec = (c, { unclosed = false } = {}) =>
    thinking ||
    isExecBase(c) ||
    (hasFile &&
      /(?:docx|pptx|openpyxl|xlsxwriter|xlwt|xlrd|reportlab|fpdf|weasyprint|pypdf|fitz|libreoffice|soffice|pandoc|matplotlib\.font_manager|\/mnt\/data\/|zipfile\.ZipFile|Traceback\s*\(most recent call last\)|ModuleNotFoundError)/i.test(c)) ||
    (unclosed &&
      hasFile &&
      /^\s*(?:#!|#|import\s+[a-zA-Z_]|from\s+[a-zA-Z_][\w.]*\s+import\b|pip\s+install|libreoffice|soffice|python3?\s)/i.test(c));
  const beforeFences = md;
  md = md.replace(/(^|\r?\n)(`{3,})[^\r\n]*\r?\n([\s\S]*?)\r?\n\2`*[ \t]*(?=\r?\n|$)/g,
    (w, p, _f, c) => (isExec(c) ? p : w));
  md = md.replace(/(^|\r?\n)(`{3,})[^\r\n]*\r?\n([\s\S]*)$/,
    (w, p, _f, c) => (isExec(c, { unclosed: true }) ? p : w));
  if (md !== beforeFences) {
    md = md.replace(
      /(^|\r?\n)[ \t]*(?:Show\s+code|Hide\s+code|Show\s+output|Hide\s+output|Code\s+execution|Python\s+code|显示代码|隐藏代码|查看代码)[ \t]*(?=\r?\n|$)/gi,
      "$1"
    );
  }
  return md === String(text || "") ? md : md.replace(/(?:\r?\n){3,}/g, "\n\n").trim();
}

export function cloneTurnSnapshot(turn, fallbackIndex = 0) {
  const src = turn && typeof turn === "object" ? turn : {};
  const role = String(src.role ?? "model").toLowerCase() === "user" ? "user" : "model";
  const parsedTurnIndex = Number(src.turnIndex);
  const turnIndex = Number.isInteger(parsedTurnIndex) && parsedTurnIndex >= 0
    ? parsedTurnIndex
    : fallbackIndex;

  const rawThinking = src.thinking && typeof src.thinking === "object" ? src.thinking : {};
  const rawDrafts = src.drafts && typeof src.drafts === "object" ? src.drafts : {};
  const rawActions = src.turnActions && typeof src.turnActions === "object" ? src.turnActions : {};

  const totalCount = Math.max(1, Math.floor(Number(rawDrafts.totalCount) || 1));
  const rawActive = Math.floor(Number(rawDrafts.activeIndex) || 0);
  const activeIndex = Math.min(totalCount - 1, Math.max(0, rawActive));

  const normalizedGeneratedFiles = (Array.isArray(src.generatedFiles) ? src.generatedFiles : [])
    .map((f, idx) => normalizeGeneratedFileItem(f, idx))
    .filter(Boolean);
  const hasDocFile = normalizedGeneratedFiles.some((f) =>
    /^(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|html|rtf|zip|epub|odt|ods|odp)$/i.test(
      String(f.format || f.fileType || "")
    )
  );

  return {
    turnIndex,
    role,
    markdown: stripExecutionLeak(String(src.markdown ?? ""), { hasFile: hasDocFile }),
    thinking: {
      title: String(rawThinking.title ?? "").trim(),
      text: stripExecutionLeak(String(rawThinking.text ?? ""), { thinking: true }),
      steps: normalizeThinkingStepsList(rawThinking.steps).map((st) => ({ ...st, text: stripExecutionLeak(st.text, { thinking: true }) })).filter((st) => st.text),
      durationSec: Number.isFinite(Number(rawThinking.durationSec))
        ? Math.max(0, Number(rawThinking.durationSec))
        : 0,
      isThinking: Boolean(rawThinking.isThinking),
    },
    citations: normalizeCitationsList(src.citations),
    richCards: (Array.isArray(src.richCards) ? src.richCards : [])
      .map(normalizeRichCardItem)
      .filter(Boolean),
    media: Array.isArray(src.media) ? src.media.map((m) => ({ ...(m || {}) })) : [],
    generatedFiles: normalizedGeneratedFiles,
    canvases: (Array.isArray(src.canvases) ? src.canvases : [])
      .map((c, idx) => normalizeCanvasItem(c, idx))
      .filter(Boolean),
    userAttachments: Array.isArray(src.userAttachments)
      ? src.userAttachments.map((a) => ({ ...(a || {}) }))
      : [],
    attachmentsMeta: Array.isArray(src.attachmentsMeta)
      ? src.attachmentsMeta.map((a) => ({ ...(a || {}) }))
      : [],
    drafts: {
      activeIndex,
      totalCount,
      canSwitch: rawDrafts.canSwitch !== undefined ? Boolean(rawDrafts.canSwitch) : totalCount > 1,
    },
    feedbackState: normalizeFeedbackState(src.feedbackState),
    deepResearchPlan: normalizeResearchPlan(src.deepResearchPlan),
    actionConfirmation: normalizeActionConfirmation(src.actionConfirmation),
    interactiveCards: normalizeInteractiveCardsList(src.interactiveCards),
    waitingForUser: (() => {
      if (!(src.waitingForUser && typeof src.waitingForUser === "object" && src.waitingForUser.active)) return null;
      const cards = normalizeInteractiveCardsList(src.interactiveCards);
      const genuine = cards.some((c) => !c.nonBlocking && (c.status === "pending" || c.status === "executing")) ||
        src.actionConfirmation?.status === "pending";
      const hadBogus = Array.isArray(src.interactiveCards) && src.interactiveCards.length > cards.length;
      const msg = String(src.waitingForUser.message || "Waiting for your input").trim();
      if (hadBogus && !genuine && /^waiting for your (?:input|answer)$/i.test(msg)) return null;
      return { active: true, message: msg };
    })(),
    goalStatus: (() => {
      const gs = normalizeGoalStatusObj(src.goalStatus);
      if (!gs || gs.status !== "waiting") return gs;
      const cards = normalizeInteractiveCardsList(src.interactiveCards);
      const genuine = cards.some((c) => !c.nonBlocking && (c.status === "pending" || c.status === "executing")) ||
        src.actionConfirmation?.status === "pending" ||
        (src.waitingForUser?.active && !/^waiting for your (?:input|answer)$/i.test(String(src.waitingForUser.message || "")));
      const hadBogus = Array.isArray(src.interactiveCards) && src.interactiveCards.length > cards.length;
      return hadBogus && !genuine ? null : gs;
    })(),
    turnActions: {
      canEdit: rawActions.canEdit !== undefined ? Boolean(rawActions.canEdit) : role === "user",
      canRedo: rawActions.canRedo !== undefined ? Boolean(rawActions.canRedo) : role === "model",
      canModify: rawActions.canModify !== undefined ? Boolean(rawActions.canModify) : role === "model",
      canShare: rawActions.canShare !== undefined ? Boolean(rawActions.canShare) : role === "model",
      canListen: rawActions.canListen !== undefined ? Boolean(rawActions.canListen) : role === "model",
    },
    stopped: Boolean(src.stopped),
    isStreaming: Boolean(src.isStreaming),
    // Attachment status state machine: "" -> "sending" -> "ready"|"failed".
    // Monotonic only; terminal phases lock against late progress events.
    attachmentPhase: ["sending", "ready", "failed"].includes(src.attachmentPhase)
      ? src.attachmentPhase
      : "",
    attachmentElapsedSec: Math.max(0, Math.floor(Number(src.attachmentElapsedSec) || 0)),
    ...(src.error
      ? {
          error: String(
            typeof src.error === "object" ? src.error.message || src.error.error || "" : src.error,
          ).trim(),
        }
      : {}),
    ...(["fetch", "generate"].includes(src.errorRetryMode)
      ? { errorRetryMode: src.errorRetryMode }
      : {}),
    ...(src.errorCode ? { errorCode: String(src.errorCode) } : {}),
  };
}

/**
 * Deep-clone a turn-list snapshot.
 */
export function cloneTurnsSnapshot(turns = []) {
  if (!Array.isArray(turns)) return [];
  return turns.map((turn, idx) => cloneTurnSnapshot(turn, idx));
}

function stripInlineMathDelimitersForSpeech(input) {
  const src = String(input ?? "");
  let out = "";
  let i = 0;
  while (i < src.length) {
    if (
      src[i] === "$" &&
      src[i + 1] !== "$" &&
      (i === 0 || src[i - 1] !== "\\")
    ) {
      const prevChar = i > 0 ? src[i - 1] : "";
      const nextChar = i + 1 < src.length ? src[i + 1] : "";
      if (
        !nextChar ||
        /\s/.test(nextChar) ||
        /[A-Za-z0-9]/.test(prevChar) ||
        isStartingCurrencyDollar(src, i)
      ) {
        out += "$";
        i += 1;
        continue;
      }
      let j = i + 1;
      let closeIdx = -1;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "$" && src[j - 1] !== "\\") {
          if (src[j + 1] === "$") break;
          const candidateInner = src.slice(i + 1, j);
          if (!isLikelyCurrencyExpression(candidateInner, src, i, j)) {
            closeIdx = j;
          }
          break;
        }
        j += 1;
      }
      if (closeIdx >= 0) {
        out += src.slice(i + 1, closeIdx);
        i = closeIdx + 1;
        continue;
      }
    }
    out += src[i];
    i += 1;
  }
  return out;
}

/**
 * Extract plain text suitable for natural browser Web Speech API read-aloud from Markdown/LaTeX text.
 */
export function extractSpeakableText(markdown = "") {
  let text = String(markdown ?? "");
  if (!text.trim()) return "";
  // Strip fenced-code markers keeping a brief description; strip inline backticks
  text = text.replace(/```[^\n]*\n[\s\S]*?```/g, " ");
  text = text.replace(/~~~[^\n]*\n[\s\S]*?~~~/g, " ");
  text = text.replace(/`([^`]+)`/g, "$1");
  // Keep readable text for images and links
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  // Remove LaTeX delimiters (inline $...$ follows the currency pre-rejection so amounts like $19.99 are not broken)
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, "$1");
  text = text.replace(/\\\[([\s\S]*?)\\\]/g, "$1");
  text = text.replace(/\\\(([\s\S]*?)\\\)/g, "$1");
  text = stripInlineMathDelimitersForSpeech(text);
  // Remove HTML tags and Markdown decorations
  text = text.replace(/<[^>]+>/g, " ");
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, "");
  text = text.replace(/^[ \t]*>[ \t]?/gm, "");
  text = text.replace(/^[ \t]*[-*+][ \t]+/gm, "");
  text = text.replace(/[*_~]+/g, "");
  text = text.replace(/\[(\d{1,3})\]/g, "");
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Split user attachments precisely into image attachments (rendered by M08 createUserImageThumbnails) and other file-pill attachments.
 */
export function partitionUserAttachments(userAttachments = [], attachmentsMeta = []) {
  const imageAttachments = [];
  const localImageAttachments = [];
  const fileAttachments = [];
  const source = Array.isArray(userAttachments) && userAttachments.length > 0
    ? userAttachments
    : (Array.isArray(attachmentsMeta) ? attachmentsMeta : []);
  if (!Array.isArray(source)) {
    return { imageAttachments, localImageAttachments, fileAttachments };
  }

  for (const raw of source) {
    if (!raw || typeof raw !== "object") continue;
    const kind = String(raw.kind ?? "").trim().toLowerCase();
    const mimeType = String(raw.mimeType ?? "").trim().toLowerCase();
    const streamUrl = String(raw.streamUrl ?? "").trim();
    const previewUrl = String(raw.previewUrl ?? "").trim();
    const isImageKind = kind === "image" || mimeType.startsWith("image/");
    const hasSafeStream = isSafeMediaStreamUrl(streamUrl);
    const hasLocalPreview = isSafeLocalPreviewUrl(previewUrl);

    if (isImageKind && hasSafeStream) {
      imageAttachments.push({ ...raw });
    } else if (isImageKind && hasLocalPreview) {
      localImageAttachments.push({
        mediaId: String(raw.mediaId ?? "").trim(),
        name: String(raw.name ?? raw.filename ?? "Image").trim() || "Image",
        mimeType: String(raw.mimeType ?? "").trim(),
        previewUrl,
      });
    } else if (isImageKind && Boolean(String(raw.mediaId ?? "").trim()) && !hasLocalPreview && streamUrl) {
      imageAttachments.push({ ...raw });
    } else {
      fileAttachments.push({
        mediaId: String(raw.mediaId ?? "").trim(),
        ...(raw.assetId ? { assetId: String(raw.assetId) } : {}),
        ...(raw.assetExpired ? { assetExpired: true } : {}),
        ...(Number.isInteger(Number(raw.turnIndex)) && Number(raw.turnIndex) >= 0 ? { turnIndex: Number(raw.turnIndex) } : {}),
        ...(Number.isInteger(Number(raw.itemIndex)) && Number(raw.itemIndex) >= 0 ? { itemIndex: Number(raw.itemIndex) } : {}),
        ...(raw.kindOrdinal !== undefined && raw.kindOrdinal !== null && raw.kindOrdinal !== "" && Number.isInteger(Number(raw.kindOrdinal)) && Number(raw.kindOrdinal) >= 0
          ? { kindOrdinal: Number(raw.kindOrdinal) }
          : {}),
        ...(raw.slotKind ? { slotKind: String(raw.slotKind) } : {}),
        kind: kind || "file",
        name: String(raw.name ?? raw.filename ?? "Untitled file").trim() || "Untitled file",
        mimeType: String(raw.mimeType ?? "").trim(),
        size: Number.isFinite(Number(raw.size)) ? Math.max(0, Number(raw.size)) : 0,
        streamUrl: hasSafeStream ? streamUrl : "",
        ...(raw._fileRef ? { _fileRef: raw._fileRef, blob: raw._fileRef } : {}),
        ...(previewUrl ? { previewUrl } : {}),
      });
    }
  }

  return { imageAttachments, localImageAttachments, fileAttachments };
}

/**
 * Pull a human-readable failure out of an SSE payload, wherever the server
 * put it (error/warning/toolError/mediaError, string or {message}).
 * Returns "" when the payload carries no failure.
 */
export function extractStreamErrorMessage(data = {}) {
  if (!data || typeof data !== "object") return "";
  for (const key of ["toolError", "mediaError", "error", "warning", "failure"]) {
    const raw = data[key];
    if (!raw) continue;
    const msg = String(typeof raw === "object" ? raw.message || raw.error || "" : raw).trim();
    if (msg) return msg;
  }
  const phase = String(data.phase || data.status || "").trim().toLowerCase();
  if (phase === "error" || phase === "failed" || phase === "tool_failed" || phase === "media_failed") {
    return String(data.message || data.statusText || "Generation failed. Please try again.").trim();
  }
  return "";
}

const MEDIA_TOOL_KINDS = Object.freeze({
  image_gen: "image",
  video_gen: "video",
  music_gen: "audio",
});

/**
 * A media tool was requested but the finished turn has no media of that kind:
 * surface it instead of presenting an empty/text-only done as success.
 * Returns "" when media arrived or no media tool was requested.
 */
export function mediaToolFailureMessage(tools = [], turn = {}) {
  const requested = (Array.isArray(tools) ? tools : []).filter((t) => MEDIA_TOOL_KINDS[t]);
  if (requested.length === 0) return "";
  const media = Array.isArray(turn?.media) ? turn.media : [];
  const kinds = new Set(media.map((m) => String(m?.kind || "").trim().toLowerCase()));
  // Music may legitimately arrive as a video file with cover art.
  const satisfied = requested.some((t) => {
    const kind = MEDIA_TOOL_KINDS[t];
    return kinds.has(kind) || (t === "music_gen" && kinds.has("video"));
  });
  if (satisfied) return "";
  const kindLabel = requested[0] === "music_gen" ? "music" : MEDIA_TOOL_KINDS[requested[0]];
  return UI_COPY.feedback.mediaNotGeneratedTemplate.replace("{kind}", kindLabel);
}

/**
 * Merge an SSE event from the M02 TurnDeltaTracker into a single Turn DTO as a pure function.
 */
export function applyTurnSseDelta(turn, eventName, data = {}) {
  const next = cloneTurnSnapshot(turn);
  const ev = String(eventName ?? "").trim().toLowerCase();
  const payload = data && typeof data === "object" ? data : {};

  if (ev === "thinking") {
    if (payload.title !== undefined) {
      next.thinking.title = /Analyzing\s*Python\s*Code/i.test(String(payload.title ?? "")) ? "Thinking" : String(payload.title ?? "").trim();
    }
    if (Array.isArray(payload.steps)) {
      next.thinking.steps = normalizeThinkingStepsList(payload.steps).map((st)=>({...st,text:stripExecutionLeak(st.text,{thinking:true})})).filter((st)=>st.text);
    }
    const delta = String(payload.delta ?? "");
    if (payload.reset) {
      const replaceFrom = Math.max(0, Number(payload.replaceFrom) || 0);
      next.thinking.text = stripExecutionLeak(next.thinking.text.slice(0, replaceFrom) + delta, { thinking: true });
    } else if (delta) {
      next.thinking.text = stripExecutionLeak(next.thinking.text + delta, { thinking: true });
    }
    if (Number.isFinite(Number(payload.durationSec))) {
      next.thinking.durationSec = Math.max(0, Number(payload.durationSec));
    }
    if (payload.isThinking !== undefined) {
      next.thinking.isThinking = Boolean(payload.isThinking);
    } else {
      next.thinking.isThinking = true;
    }
    next.isStreaming = true;
    return next;
  }

  if (ev === "status") {
    if (payload.goalStatus !== undefined) {
      next.goalStatus = payload.goalStatus ? normalizeGoalStatusObj(payload.goalStatus) : null;
    }
    const statusMsg = String(payload.message || payload.statusText || "").trim();
    if (
      payload.stage === "uploading_attachments" ||
      payload.phase === "uploading_attachments" ||
      payload.stage === "attachments_ready" ||
      payload.phase === "attachments_ready"
    ) {
      // Attachment status is a one-way state machine:
      // sending -> ready | failed. Progress ticks (0.5s) never regress
      // the phase, never lower the elapsed seconds, never overwrite a
      // terminal state, and duplicate ticks change nothing (returning
      // the original turn lets the caller skip re-rendering).
      const prevPhase = next.attachmentPhase;
      const terminal = prevPhase === "ready" || prevPhase === "failed";
      const isReady =
        payload.stage === "attachments_ready" || payload.phase === "attachments_ready";
      const statusErrorEarly = extractStreamErrorMessage(payload);
      if (terminal) {
        if (payload.goalStatus === undefined && !statusErrorEarly) return turn;
      } else if (isReady) {
        next.attachmentPhase = "ready";
        next.thinking.title = ATTACHMENT_READY_TITLE;
        next.thinking.isThinking = true;
        next.isStreaming = true;
      } else if (statusErrorEarly) {
        next.attachmentPhase = "failed";
        next.thinking.title = "Failed · Retry";
        next.isStreaming = true;
      } else {
        const rawSecs = Number.isFinite(Number(payload.elapsedMs))
          ? Math.round(Number(payload.elapsedMs) / 1000)
          : Number((statusMsg.match(/(\d+)s\s*$/) || [])[1]) || 0;
        const secs = Math.max(next.attachmentElapsedSec, rawSecs);
        const label = secs > 0 ? `Sending to Gemini… ${secs}s` : "Sending to Gemini…";
        if (
          prevPhase === "sending" &&
          secs === next.attachmentElapsedSec &&
          next.thinking.title === label &&
          payload.goalStatus === undefined
        ) {
          return turn;
        }
        next.attachmentPhase = "sending";
        next.attachmentElapsedSec = secs;
        next.thinking.title = label;
        next.thinking.isThinking = true;
        next.isStreaming = true;
      }
    } else if (payload.stage === "retrying" || /retrying|resending/i.test(statusMsg)) {
      next.thinking.title = statusMsg || "The upstream model channel is not responding; resending automatically…";
      next.thinking.isThinking = true;
    } else if (payload.thinkingTitle && !next.thinking.title) {
      next.thinking.title = String(payload.thinkingTitle).trim();
    }
    if (payload.phase === "thinking") {
      next.thinking.isThinking = true;
    }
    const statusError = extractStreamErrorMessage(payload);
    if (statusError) next.error = statusError;
    return next;
  }

  if (ev === "delta") {
    const delta = String(payload.delta ?? "");
    const hasFile = next.generatedFiles.some((f) =>
      /^(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|html|rtf|zip|epub|odt|ods|odp)$/i.test(
        String(f.format || f.fileType || "")
      )
    );
    if (payload.reset) {
      const replaceFrom = Math.max(0, Number(payload.replaceFrom) || 0);
      next.markdown = stripExecutionLeak(next.markdown.slice(0, replaceFrom) + delta, { hasFile });
    } else if (delta) {
      next.markdown = stripExecutionLeak(next.markdown + delta, { hasFile });
    }
    if (next.thinking.isThinking && next.markdown.length > 0) {
      next.thinking.isThinking = false;
    }
    next.isStreaming = true;
    return next;
  }

  if (ev === "citations") {
    if (Array.isArray(payload.citations)) {
      next.citations = normalizeCitationsList(payload.citations);
    } else if (Array.isArray(payload.added)) {
      next.citations = normalizeCitationsList([...next.citations, ...payload.added]);
    }
    return next;
  }

  if (ev === "rich_cards") {
    if (Array.isArray(payload.richCards)) {
      next.richCards = payload.richCards.map(normalizeRichCardItem).filter(Boolean);
    } else if (Array.isArray(payload.added)) {
      next.richCards = [...next.richCards, ...payload.added]
        .map(normalizeRichCardItem)
        .filter(Boolean);
    }
    return next;
  }

  if (ev === "media") {
    if (Array.isArray(payload.media)) {
      next.media = payload.media.map((m) => ({ ...(m || {}) }));
    } else if (Array.isArray(payload.added)) {
      next.media = [...next.media, ...payload.added.map((m) => ({ ...(m || {}) }))];
    }
    return next;
  }

  if (ev === "generated_files") {
    if (Array.isArray(payload.generatedFiles)) {
      next.generatedFiles = payload.generatedFiles
        .map((gf, idx) => normalizeGeneratedFileItem(gf, idx))
        .filter(Boolean);
    } else if (Array.isArray(payload.updated)) {
      const byId = new Map(next.generatedFiles.map((gf) => [gf.fileId, gf]));
      payload.updated.forEach((raw, idx) => {
        const norm = normalizeGeneratedFileItem(raw, idx);
        if (norm) byId.set(norm.fileId, norm);
      });
      next.generatedFiles = Array.from(byId.values());
    }
    const hasFile = next.generatedFiles.some((f) =>
      /^(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|html|rtf|zip|epub|odt|ods|odp)$/i.test(
        String(f.format || f.fileType || "")
      )
    );
    if (hasFile && next.markdown) {
      next.markdown = stripExecutionLeak(next.markdown, { hasFile: true });
    }
    return next;
  }

  if (ev === "canvas") {
    if (Array.isArray(payload.canvases)) {
      next.canvases = payload.canvases
        .map((c, idx) => normalizeCanvasItem(c, idx))
        .filter(Boolean);
    } else if (Array.isArray(payload.updated)) {
      const byId = new Map(next.canvases.map((c) => [c.canvasId, c]));
      payload.updated.forEach((raw, idx) => {
        const norm = normalizeCanvasItem(raw, idx);
        if (norm) byId.set(norm.canvasId, norm);
      });
      next.canvases = Array.from(byId.values());
    }
    return next;
  }

  if (ev === "research_plan") {
    next.deepResearchPlan = normalizeResearchPlan(payload.deepResearchPlan ?? payload.plan);
    return next;
  }

  if (ev === "action_confirmation") {
    next.actionConfirmation = normalizeActionConfirmation(
      payload.actionConfirmation ?? payload,
    );
    return next;
  }

  if (ev === "interactive_cards") {
    if (Array.isArray(payload.interactiveCards)) {
      next.interactiveCards = normalizeInteractiveCardsList(payload.interactiveCards);
    }
    if (payload.waitingForUser !== undefined) {
      const genuine = next.interactiveCards.some(
        (c) => !c.nonBlocking && (c.status === "pending" || c.status === "executing"),
      );
      const msg = String(payload.waitingForUser?.message || "Waiting for your input").trim();
      next.waitingForUser =
        payload.waitingForUser && payload.waitingForUser.active &&
        (genuine || !/^waiting for your (?:input|answer)$/i.test(msg) ||
          !(Array.isArray(payload.interactiveCards) && payload.interactiveCards.length > next.interactiveCards.length))
          ? { active: true, message: msg }
          : null;
    }
    if (payload.goalStatus !== undefined) {
      const gs = payload.goalStatus ? normalizeGoalStatusObj(payload.goalStatus) : null;
      next.goalStatus =
        gs?.status === "waiting" && !next.waitingForUser &&
        Array.isArray(payload.interactiveCards) && payload.interactiveCards.length > next.interactiveCards.length
          ? null
          : gs;
    }
    return next;
  }

  if (ev === "error") {
    next.error = extractStreamErrorMessage(payload) || "Generation interrupted";
    if (payload.code) next.errorCode = String(payload.code);
    next.errorRetryMode = deriveErrorRetryMode({
      retryMode: payload.retryMode,
      code: payload.code,
      message: next.error,
      cid: payload.cid,
      turn: next,
    });
    next.thinking.isThinking = false;
    next.isStreaming = false;
    return next;
  }

  if (ev === "done") {
    const doneError = extractStreamErrorMessage(payload);
    if (payload.turn && typeof payload.turn === "object") {
      const merged = cloneTurnSnapshot(
        {
          ...next,
          ...payload.turn,
          turnIndex: next.turnIndex,
        },
        next.turnIndex,
      );
      merged.thinking.isThinking = false;
      merged.isStreaming = false;
      merged.stopped = Boolean(payload.stopped);
      if (doneError && !merged.error) merged.error = doneError;
      if (payload.retryMode || payload.code || merged.error) {
        if (payload.code) merged.errorCode = String(payload.code);
        merged.errorRetryMode = deriveErrorRetryMode({
          retryMode: payload.retryMode || merged.errorRetryMode,
          code: payload.code || merged.errorCode,
          message: merged.error || doneError,
          cid: payload.cid,
          turn: merged,
        });
      }
      return merged;
    }
    next.thinking.isThinking = false;
    next.isStreaming = false;
    next.stopped = Boolean(payload.stopped);
    if (doneError) next.error = doneError;
    return next;
  }

  return next;
}

/**
 * Browser Web Speech API single-channel mutually exclusive read-aloud controller.
 */
export function createTtsController({
  speechSynthesisImpl = globalThis.speechSynthesis ?? null,
  SpeechSynthesisUtteranceCtor = globalThis.SpeechSynthesisUtterance ?? null,
  onStateChange = null,
} = {}) {
  let activeTurnKey = null;
  let sessionToken = 0;

  function isSupported() {
    return Boolean(
      speechSynthesisImpl &&
        typeof speechSynthesisImpl.speak === "function" &&
        typeof speechSynthesisImpl.cancel === "function" &&
        typeof SpeechSynthesisUtteranceCtor === "function",
    );
  }

  function notify() {
    try {
      onStateChange?.({ activeTurnKey });
    } catch {
      // Ignore external listener errors
    }
  }

  function stop() {
    sessionToken += 1;
    const hadActive = activeTurnKey !== null;
    activeTurnKey = null;
    if (speechSynthesisImpl && typeof speechSynthesisImpl.cancel === "function") {
      try {
        speechSynthesisImpl.cancel();
      } catch {
        // Ignore cancel errors
      }
    }
    if (hadActive) {
      notify();
    }
  }

  function speak(turnKey, markdown, { lang = "" } = {}) {
    if (!isSupported()) {
      return { ok: false, unsupported: true };
    }
    const text = extractSpeakableText(markdown);
    if (!text) {
      stop();
      return { ok: false, empty: true };
    }

    // Single-channel mutual exclusion: cancel any in-flight read-aloud first
    sessionToken += 1;
    const currentToken = sessionToken;
    try {
      speechSynthesisImpl.cancel();
    } catch {
      // Ignore cancel errors
    }

    // Queue sentence-sized chunks: one long utterance gets truncated by Chrome.
    const resolvedLang = resolveSpeechLanguage({ text, lang });
    const chunks = chunkSpeakableText(text);
    let remaining = chunks.length;
    const finishChunk = () => {
      if (sessionToken !== currentToken) return;
      remaining -= 1;
      if (remaining <= 0) {
        activeTurnKey = null;
        notify();
      }
    };

    activeTurnKey = String(turnKey);
    notify();
    // Watchdog: some engines drop utterance end events; if synthesis is
    // idle while we still think we are speaking, reset the UI state.
    const watchdog = setInterval(() => {
      if (sessionToken !== currentToken) {
        clearInterval(watchdog);
        return;
      }
      if (speechSynthesisImpl && speechSynthesisImpl.speaking === false && speechSynthesisImpl.pending === false) {
        clearInterval(watchdog);
        activeTurnKey = null;
        notify();
      }
    }, 1500);
    watchdog?.unref?.();

    try {
      for (const chunk of chunks) {
        const utterance = new SpeechSynthesisUtteranceCtor(chunk);
        if (resolvedLang) utterance.lang = resolvedLang;
        utterance.onend = finishChunk;
        utterance.onerror = finishChunk;
        speechSynthesisImpl.speak(utterance);
      }
      return { ok: true, speaking: true, chunks: chunks.length, lang: resolvedLang };
    } catch {
      if (sessionToken === currentToken) {
        activeTurnKey = null;
        notify();
      }
      return { ok: false, speaking: false };
    }
  }

  function isSpeaking(turnKey = undefined) {
    if (turnKey === undefined) return activeTurnKey !== null;
    return activeTurnKey === String(turnKey);
  }

  function getActiveTurnKey() {
    return activeTurnKey;
  }

  function destroy() {
    stop();
  }

  return {
    isSupported,
    speak,
    stop,
    isSpeaking,
    getActiveTurnKey,
    destroy,
  };
}

function buildMediaSignature(items = []) {
  return JSON.stringify(
    (Array.isArray(items) ? items : []).map((it) => [
      it?.mediaId || "",
      it?.kind || "",
      it?.streamUrl || "",
      it?.posterUrl || "",
      it?.width || 0,
      it?.height || 0,
    ]),
  );
}

/**
 * Factory for the full conversation-turn rendering and interaction controller.
 */
export function createTurnRenderer(options = {}) {
  const {
    container = null,
    cid: initialCid = "",
    isTemporary: initialTemp = false,
    turns: initialTurns = [],
    store = appStore,
    overlays = overlayManager,
    api = apiClient,
    lightbox = null,
    doc = globalThis.document ?? null,
    win = globalThis.window ?? null,
    sanitizer = null,
    speechSynthesisImpl = undefined,
    SpeechSynthesisUtteranceCtor = undefined,
    copyToClipboard = null,
    triggerDownload = null,
    onOpenCanvas = null,
    onOpenLightbox = null,
    onRemixImage = null,
    onMediaUpdated = null,
    onTurnsChange = null,
    onRetryTurn = null,
    shouldSuppressTurnError = null,
  } = options || {};

  let mountEl = container;
  let currentCid = String(initialCid ?? "").trim();
  let isTemporary = Boolean(initialTemp);
  let turns = cloneTurnsSnapshot(initialTurns);
  let destroyed = false;

  // Generation anti-crosstalk and concurrent single-flight lock
  let conversationEpoch = 0;
  let editingTurnIndex = null;
  let editDraftValue = "";
  let activeTurnMutation = null; // { kind, turnIndex, requestId, handle }
  const feedbackInFlightByTurn = new Set();
  const draftInFlightByTurn = new Set();
  let shareInFlight = false;

  // Thinking-process expanded state and stopwatch timer
  const thinkingExpandedByTurn = new Map();
  const thinkingTimers = new Map(); // turnIndex -> { intervalId, startedAtMs, baseSec }
  // "In Gemini" auto-clear (2s): one-shot per turn, cancelled on
  // conversation switch / destroy / title replacement. Never loops.
  const attachmentReadyClearTimer = createAttachmentReadyClearTimer({
    onClear: (turnIndex) => {
      if (destroyed) return;
      const arrIdx = resolveTurnArrayIndex(turnIndex);
      if (arrIdx < 0) return;
      const cleared = clearAttachmentReadyTitle(turns[arrIdx]);
      if (cleared === turns[arrIdx]) return;
      turns[arrIdx] = cleared;
      rerenderSingleTurn(cleared.turnIndex);
    },
  });
  const citationsExpandedByTurn = new Map();

  // Sub-component resource tracking (fully released on conversation switch and destroy)
  const turnDomRecords = new Map(); // turnIndex -> record
  const childMediaControllers = new Set();

  // Overlay instance state (strictly hosted by the M07 overlayManager)
  let modifyPopoverState = null; // { turnIndex, backdropEl, popoverEl }
  let moreActionsPopoverState = null; // { turnIndex, backdropEl, popoverEl }
  let shareModalState = null; // { turnIndex, backdropEl, modalEl, lastUrl, lastMode, resultEl, buttons }

  const copyFn =
    typeof copyToClipboard === "function"
      ? copyToClipboard
      : (text) => defaultCopyText(text, { win, doc });

  const tts = createTtsController({
    speechSynthesisImpl:
      speechSynthesisImpl !== undefined
        ? speechSynthesisImpl
        : (win?.speechSynthesis ?? globalThis.speechSynthesis ?? null),
    SpeechSynthesisUtteranceCtor:
      SpeechSynthesisUtteranceCtor !== undefined
        ? SpeechSynthesisUtteranceCtor
        : (win?.SpeechSynthesisUtterance ?? globalThis.SpeechSynthesisUtterance ?? null),
    onStateChange: () => {
      syncAllTtsButtons();
    },
  });

  const rootListEl =
    doc && typeof doc.createElement === "function" ? doc.createElement("div") : null;
  if (rootListEl) {
    rootListEl.className = "gem-turns-list";
    rootListEl.setAttribute("role", "log");
    rootListEl.setAttribute("aria-live", "polite");
  }

  function resolveTurnArrayIndex(turnIndex) {
    const target = Number(turnIndex);
    const byField = turns.findIndex((t) => t.turnIndex === target);
    if (byField >= 0) return byField;
    if (Number.isInteger(target) && target >= 0 && target < turns.length) {
      return target;
    }
    return -1;
  }

  function makeTtsTurnKey(turnIndex) {
    return `${currentCid}::${turnIndex}`;
  }

  function emitTurnsChange(reason) {
    const cloned = cloneTurnsSnapshot(turns);
    try {
      store?.setActiveTurns?.(cloned);
    } catch {
      // Ignore store-update errors
    }
    try {
      onTurnsChange?.(cloned, { cid: currentCid, reason });
    } catch {
      // Ignore external-callback errors
    }
  }

  function clearThinkingTimer(turnIndex) {
    const entry = thinkingTimers.get(turnIndex);
    if (!entry) return;
    if (entry.intervalId) {
      clearInterval(entry.intervalId);
    }
    thinkingTimers.delete(turnIndex);
  }

  function clearAllThinkingTimers() {
    for (const key of Array.from(thinkingTimers.keys())) {
      clearThinkingTimer(key);
    }
  }

  /**
   * After a turn update: if it just became attachments-ready, arm the
   * 2s "In Gemini" clear; if the title was replaced/cleared by real
   * thinking/streaming/done/error, cancel any pending clear.
   */
  function syncAttachmentReadyClearTimer(prevTurn, nextTurn) {
    if (!nextTurn) return;
    const idx = nextTurn.turnIndex;
    const becameReady =
      nextTurn.attachmentPhase === "ready" &&
      nextTurn.thinking?.title === ATTACHMENT_READY_TITLE &&
      prevTurn?.thinking?.title !== ATTACHMENT_READY_TITLE;
    if (becameReady) {
      attachmentReadyClearTimer.schedule(idx);
    } else if (nextTurn.thinking?.title !== ATTACHMENT_READY_TITLE) {
      attachmentReadyClearTimer.cancel(idx);
    }
  }

  function ensureThinkingTimer(turn) {
    const idx = turn.turnIndex;
    if (!turn.thinking?.isThinking) {
      clearThinkingTimer(idx);
      return;
    }
    if (thinkingTimers.has(idx)) return;

    const baseSec = Number(turn.thinking.durationSec) || 0;
    const startedAtMs = Date.now();
    const intervalId = setInterval(() => {
      if (destroyed) {
        clearThinkingTimer(idx);
        return;
      }
      const arrIdx = resolveTurnArrayIndex(idx);
      if (arrIdx < 0 || !turns[arrIdx]?.thinking?.isThinking) {
        clearThinkingTimer(idx);
        return;
      }
      const elapsedSec = baseSec + (Date.now() - startedAtMs) / 1000;
      turns[arrIdx].thinking.durationSec = Math.round(elapsedSec * 10) / 10;
      const rec = turnDomRecords.get(idx);
      if (rec?.thinkLabelEl) {
        rec.thinkLabelEl.textContent = formatThinkingHeaderText(turns[arrIdx].thinking);
      }
    }, THINKING_TICK_MS);
    intervalId.unref?.();

    thinkingTimers.set(idx, { intervalId, startedAtMs, baseSec });
  }

  function cleanupTurnRecord(record) {
    if (!record) return;
    try {
      record.markdownCleanup?.();
    } catch {
      // Ignore cleanup errors
    }
    if (Array.isArray(record.inlinePreviewCleanups)) {
      for (const fn of record.inlinePreviewCleanups) {
        try {
          fn?.();
        } catch {}
      }
    }
    if (record.mediaGallery) {
      try {
        record.mediaGallery.destroy?.();
      } catch {
        // Ignore cleanup errors
      }
      childMediaControllers.delete(record.mediaGallery);
    }
    if (record.userThumbs) {
      try {
        record.userThumbs.destroy?.();
      } catch {
        // Ignore cleanup errors
      }
      childMediaControllers.delete(record.userThumbs);
    }
    try {
      record.citationsDrawer?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
    try {
      record.richCardsStrip?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
    try {
      record.researchPlanCard?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
    try {
      record.actionConfirmationCard?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
    try {
      record.interactiveCardsStrip?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
    try {
      record.actionConfirmationCard?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
  }

  function cleanupAllTurnRecords() {
    for (const rec of turnDomRecords.values()) {
      cleanupTurnRecord(rec);
    }
    turnDomRecords.clear();
    for (const ctrl of Array.from(childMediaControllers)) {
      try {
        ctrl.destroy?.();
      } catch {
        // Ignore cleanup errors
      }
    }
    childMediaControllers.clear();
  }

  function abortActiveTurnMutation() {
    if (!activeTurnMutation) return;
    const prev = activeTurnMutation;
    activeTurnMutation = null;
    try {
      prev.handle?.abort?.("CONVERSATION_SWITCH_OR_DESTROY");
    } catch {
      // Ignore abort errors
    }
    try {
      store?.endStream?.(prev.requestId);
    } catch {
      // Ignore end-of-stream errors
    }
  }

  function syncAllTtsButtons() {
    for (const [turnIdx, rec] of turnDomRecords.entries()) {
      if (!rec?.ttsBtn) continue;
      const speaking = tts.isSpeaking(makeTtsTurnKey(turnIdx));
      const label = speaking ? UI_COPY.streaming.stopReading : UI_COPY.streaming.readAloud;
      rec.ttsBtn.setAttribute("aria-pressed", speaking ? "true" : "false");
      rec.ttsBtn.setAttribute("aria-label", label);
      rec.ttsBtn.setAttribute("title", label);
      if (speaking) {
        rec.ttsBtn.classList?.add?.("is-active");
      } else if (typeof rec.ttsBtn.classList?.remove === "function") {
        rec.ttsBtn.classList.remove("is-active");
      } else {
        rec.ttsBtn.className = String(rec.ttsBtn.className || "")
          .split(/\s+/)
          .filter((c) => c && c !== "is-active")
          .join(" ");
      }
      if (rec.ttsIconEl) {
        rec.ttsIconEl.innerHTML = speaking ? Icons.stop : Icons.soundwave;
      }
      if (rec.ttsLabelEl) {
        rec.ttsLabelEl.textContent = label;
      }
    }
  }

  function buildUserTurnElement(turn) {
    const turnIdx = turn.turnIndex;
    const article = doc.createElement("article");
    article.className = "gem-turn gem-turn-user";
    article.setAttribute("data-turn-index", String(turnIdx));
    article.setAttribute("data-role", "user");

    const record = {
      turnIndex: turnIdx,
      role: "user",
      rootEl: article,
      userThumbs: null,
      userThumbsSig: "",
      markdownCleanup: null,
      mediaGallery: null,
      citationsDrawer: null,
      richCardsStrip: null,
      researchPlanCard: null,
    };

    const inner = doc.createElement("div");
    inner.className = "gem-user-turn-inner";

    // User historical uploaded-image thumbnails (M08 createUserImageThumbnails), current-turn local upload previews and non-image file pills
    const { imageAttachments, localImageAttachments, fileAttachments } = partitionUserAttachments(
      turn.userAttachments,
      turn.attachmentsMeta,
    );
    if (imageAttachments.length > 0) {
      const thumbsCtrl = createUserImageThumbnails({
        attachments: imageAttachments,
        cid: currentCid,
        doc,
        apiClient: api,
        overlayManager: overlays,
        lightbox,
        onOpenLightbox,
        onRemixImage,
        onMediaUpdated,
      });
      record.userThumbs = thumbsCtrl;
      record.userThumbsSig = buildMediaSignature(imageAttachments);
      childMediaControllers.add(thumbsCtrl);
      if (thumbsCtrl.element) {
        inner.appendChild(thumbsCtrl.element);
      }
    }

    if (localImageAttachments.length > 0) {
      const localPhotosWrap = doc.createElement("div");
      localPhotosWrap.className = "gem-user-local-photos";
      for (const photo of localImageAttachments) {
        const img = doc.createElement("img");
        img.className = "gem-user-photo-thumb";
        img.src = photo.previewUrl;
        img.alt = photo.name || "Uploaded image";
        img.loading = "eager";
        img.addEventListener("click", () => {
          openAttachmentPreview({
            attachment: { name: photo.name, mimeType: photo.mimeType, mediaId: photo.mediaId, previewUrl: photo.previewUrl },
            cid: currentCid, apiClient: api, overlayManager: overlays, doc, win,
          });
        });
        localPhotosWrap.appendChild(img);
      }
      inner.appendChild(localPhotosWrap);
    }

    if (fileAttachments.length > 0) {
      const filesWrap = doc.createElement("div");
      filesWrap.className = "gem-user-files";
      filesWrap.setAttribute("role", "list");
      for (const file of fileAttachments) {
        const pill = doc.createElement("button");
        pill.type = "button";
        pill.className = "gem-user-file-pill";
        pill.setAttribute("role", "listitem");
        pill.setAttribute("aria-label", `Preview ${file.name}`);
        pill.addEventListener("click", () => {
          openAttachmentPreview({
            attachment: file,
            cid: currentCid, apiClient: api, overlayManager: overlays, doc, win,
          });
        });

        const iconSpan = doc.createElement("span");
        iconSpan.className = "gem-user-file-pill-icon";
        iconSpan.innerHTML = isArchiveAttachment(file) ? ZIP_BADGE_SVG : FILE_BADGE_SVG;
        pill.appendChild(iconSpan);

        const meta = doc.createElement("span");
        meta.className = "gem-user-file-pill-meta";

        const nameEl = doc.createElement("span");
        nameEl.className = "gem-user-file-pill-name";
        nameEl.textContent = file.name;
        pill.setAttribute("title", file.name);
        meta.appendChild(nameEl);

        if (file.size > 0) {
          const sizeEl = doc.createElement("span");
          sizeEl.className = "gem-user-file-pill-size";
          sizeEl.textContent = formatByteSize(file.size);
          meta.appendChild(sizeEl);
        }

        pill.appendChild(meta);
        filesWrap.appendChild(pill);
      }
      inner.appendChild(filesWrap);
    }

    const isEditing = editingTurnIndex === turnIdx;
    if (isEditing) {
      const editBox = doc.createElement("div");
      editBox.className = "gem-user-edit-box";
      editBox.setAttribute("data-editing-turn", String(turnIdx));

      const textarea = doc.createElement("textarea");
      textarea.className = "gem-user-edit-textarea";
      textarea.value = editDraftValue;
      textarea.enterKeyHint = "enter";
      textarea.setAttribute("enterkeyhint", "enter");
      textarea.setAttribute("aria-label", UI_COPY.streaming.editPrompt);
      const editImeGuard = createImeEnterGuard(textarea);
      textarea.addEventListener("input", () => {
        editDraftValue = String(textarea.value ?? "");
      });
      textarea.addEventListener("keydown", (ev) => {
        if (editImeGuard.isComposingKeydown(ev)) return;
        if (ev.key === "Escape") {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          cancelUserEdit(turnIdx);
        } else if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
          ev.preventDefault?.();
          submitUserEdit(turnIdx, textarea.value);
        }
      });
      record.editTextareaEl = textarea;
      editBox.appendChild(textarea);

      const editActions = doc.createElement("div");
      editActions.className = "gem-user-edit-actions";

      const cancelBtn = doc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "gem-user-edit-btn";
      cancelBtn.setAttribute("data-user-action", "cancel-edit");
      cancelBtn.setAttribute("aria-label", RENDER_EXTENDED_COPY.cancelEdit);
      cancelBtn.setAttribute("title", RENDER_EXTENDED_COPY.cancelEdit);
      cancelBtn.textContent = UI_COPY.confirmToast.cancel;
      cancelBtn.addEventListener("click", () => {
        cancelUserEdit(turnIdx);
      });
      editActions.appendChild(cancelBtn);

      const submitBtn = doc.createElement("button");
      submitBtn.type = "button";
      submitBtn.className = "gem-user-edit-btn is-primary";
      submitBtn.setAttribute("data-user-action", "submit-edit");
      submitBtn.textContent = RENDER_EXTENDED_COPY.saveAndRegenerate;
      submitBtn.disabled = Boolean(activeTurnMutation);
      submitBtn.addEventListener("click", () => {
        submitUserEdit(turnIdx, textarea.value);
      });
      editActions.appendChild(submitBtn);

      editBox.appendChild(editActions);
      inner.appendChild(editBox);
    } else {
      const row = doc.createElement("div");
      row.className = "gem-user-bubble-row";

      const bubble = doc.createElement("div");
      bubble.className = "gem-user-bubble";
      bubble.textContent = turn.markdown;
      row.appendChild(bubble);

      if (turn.turnActions?.canEdit !== false) {
        const editBtn = doc.createElement("button");
        editBtn.type = "button";
        editBtn.className = "gem-user-edit-trigger";
        editBtn.setAttribute("data-user-action", "open-edit");
        editBtn.setAttribute("aria-label", UI_COPY.streaming.editPrompt);
        editBtn.setAttribute("title", UI_COPY.streaming.editPrompt);
        editBtn.innerHTML = Icons.pencil;
        editBtn.disabled = Boolean(activeTurnMutation);
        editBtn.addEventListener("click", () => {
          openUserEdit(turnIdx);
        });
        row.appendChild(editBtn);
      }

      inner.appendChild(row);
    }

    article.appendChild(inner);
    turnDomRecords.set(turnIdx, record);
    return article;
  }

  function populateThinkingContent(thinkContentEl, thinking) {
    clearElement(thinkContentEl);
    const steps = Array.isArray(thinking?.steps) ? thinking.steps : [];
    if (steps.length > 0) {
      thinkContentEl.className = "gem-think-content gem-think-content--steps";
      const list = doc.createElement("div");
      list.className = "gem-think-steps-list";
      for (const step of steps) {
        const row = doc.createElement("div");
        row.className = `gem-step-row gem-step-row--${step.kind || "thought"}`;

        const marker = doc.createElement("div");
        marker.className = "gem-step-marker";
        if (step.kind === "terminal") {
          const ico = doc.createElement("span");
          ico.className = "gem-step-icon";
          ico.innerHTML = MONITOR_STEP_SVG;
          marker.appendChild(ico);
        } else if (step.kind === "tool") {
          const ico = doc.createElement("span");
          ico.className = "gem-step-icon";
          ico.innerHTML = WRENCH_STEP_SVG;
          marker.appendChild(ico);
        } else if (step.kind === "complete") {
          const ico = doc.createElement("span");
          ico.className = "gem-step-icon gem-step-icon--complete";
          ico.innerHTML = CHECK_CIRCLE_OUTLINE_SVG;
          marker.appendChild(ico);
        } else {
          const line = doc.createElement("span");
          line.className = "gem-step-vert-connector";
          marker.appendChild(line);
        }

        const textSpan = doc.createElement("span");
        textSpan.className = "gem-step-text";
        textSpan.textContent = step.text;

        row.appendChild(marker);
        row.appendChild(textSpan);
        list.appendChild(row);
      }
      thinkContentEl.appendChild(list);
    } else {
      thinkContentEl.className = "gem-think-content gem-think-content--plain";
      const thinkingText = thinking?.text || "";
      const hasMarkdown = /(^|\n)\s*(#{1,6}\s|[-*>]\s|\d+\.\s)|[*_`]|\[[^\]]+\]\(/.test(thinkingText);
      const rendered = hasMarkdown
        ? renderMarkdownPipeline(thinkingText, { streaming: false })
        : null;
      if (rendered?.html) {
        thinkContentEl.innerHTML = rendered.html;
      } else {
        thinkContentEl.textContent = thinking?.text || "";
      }
    }
  }

  function buildInlinePreviewCard(canvas, turnIdx, record) {
    const card = doc.createElement("section");
    card.className = "gem-inline-preview";
    card.setAttribute("data-canvas-id", canvas.canvasId);

    const hdr = doc.createElement("div");
    hdr.className = "gem-inline-preview-header";

    const titleWrap = doc.createElement("div");
    titleWrap.className = "gem-inline-preview-title-wrap";

    const titleSpan = doc.createElement("span");
    titleSpan.className = "gem-inline-preview-title";
    titleSpan.textContent = canvas.title;
    titleWrap.appendChild(titleSpan);

    const statusBtns = doc.createElement("div");
    statusBtns.className = "gem-inline-preview-status-icons";
    const savedIcon = doc.createElement("span");
    savedIcon.className = "gem-inline-preview-icon-muted";
    savedIcon.setAttribute("title", "Saved");
    savedIcon.innerHTML = Icons.cloudDone;
    statusBtns.appendChild(savedIcon);
    titleWrap.appendChild(statusBtns);

    const actionsWrap = doc.createElement("div");
    actionsWrap.className = "gem-inline-preview-actions";

    const exportBtn = doc.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "gem-inline-preview-export-btn";
    exportBtn.innerHTML = `${Icons.docExport}<span>Export</span>${Icons.chevronDown}`;
    exportBtn.addEventListener("click", () => {
      openCanvasChip(turnIdx, canvas.canvasId);
    });
    actionsWrap.appendChild(exportBtn);

    const copyDocBtn = doc.createElement("button");
    copyDocBtn.type = "button";
    copyDocBtn.className = "gem-inline-preview-icon-btn";
    copyDocBtn.setAttribute("aria-label", UI_COPY.streaming.copy);
    copyDocBtn.setAttribute("title", UI_COPY.streaming.copy);
    copyDocBtn.innerHTML = Icons.copy;
    copyDocBtn.addEventListener("click", () => {
      void copyFn(canvas.content || "").then(() => {
        overlays?.toast?.(UI_COPY.confirmToast.copied, { type: "success" });
      });
    });
    actionsWrap.appendChild(copyDocBtn);

    const fullBtn = doc.createElement("button");
    fullBtn.type = "button";
    fullBtn.className = "gem-inline-preview-icon-btn";
    fullBtn.setAttribute("data-turn-action", "open-canvas");
    fullBtn.setAttribute("data-canvas-id", canvas.canvasId);
    fullBtn.setAttribute("aria-label", UI_COPY.canvasMedia.openCanvas);
    fullBtn.setAttribute("title", UI_COPY.canvasMedia.openCanvas);
    fullBtn.innerHTML = Icons.openInFull;
    fullBtn.addEventListener("click", () => {
      openCanvasChip(turnIdx, canvas.canvasId);
    });
    actionsWrap.appendChild(fullBtn);

    hdr.appendChild(titleWrap);
    hdr.appendChild(actionsWrap);
    card.appendChild(hdr);

    const body = doc.createElement("div");
    body.className = "gem-inline-preview-body gem-turn-markdown";
    const renderedDoc = renderMarkdownPipeline(canvas.content || "", {
      streaming: false,
      citations: [],
      sanitizer,
    });
    body.innerHTML = renderedDoc.html;
    const cleanup = bindMarkdownInteractions(body, {
      doc,
      win,
      overlays,
      copyToClipboard: copyFn,
      triggerDownload,
    });
    if (cleanup) {
      record.inlinePreviewCleanups.push(cleanup);
    }
    card.appendChild(body);
    return card;
  }

  function buildGeneratedFilesStrip(files = []) {
    const wrap = doc.createElement("div");
    wrap.className = "gem-generated-file-list";
    wrap.setAttribute("role", "list");
    for (const file of files) {
      const primaryUrl = file.streamUrl ? appendDownloadParam(file.streamUrl) : file.downloadUrl;
      const hasUrl = Boolean(primaryUrl);
      const card = hasUrl ? doc.createElement("a") : doc.createElement("div");
      card.className = "gem-generated-file-card";
      card.setAttribute("role", "listitem");
      card.setAttribute("data-generated-file-id", file.fileId);
      if (file.extractionState) {
        card.setAttribute("data-extraction-state", file.extractionState);
      }
      if (hasUrl) {
        card.href = primaryUrl;
        card.setAttribute("href", primaryUrl);
        card.setAttribute("download", file.filename);
      }

      const iconBox = doc.createElement("span");
      iconBox.className = "gem-generated-file-icon";
      iconBox.innerHTML = isArchiveAttachment(file) ? ZIP_BADGE_SVG : FILE_BADGE_SVG;
      card.appendChild(iconBox);

      const nameEl = doc.createElement("div");
      nameEl.className = "gem-generated-file-name";
      nameEl.textContent = file.name;
      nameEl.setAttribute("title", file.filename);
      card.appendChild(nameEl);

      const typeEl = doc.createElement("div");
      typeEl.className = "gem-generated-file-type";
      typeEl.textContent =
        (file.size != null && Number(file.size) > 0
          ? `${file.fileType || "FILE"} · ${formatByteSize(file.size)}`
          : file.fileType || "FILE") + (file.localExport ? " · Local export" : "");
      card.appendChild(typeEl);

      const dlBtn = doc.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "gem-generated-file-dl";
      dlBtn.setAttribute("data-generated-file-action", "download");
      const isPendingFile = !hasUrl && (file.extractionState === "pending" || file.extractionState === "unresolved");
      dlBtn.setAttribute(
        "aria-label",
        isPendingFile ? `Preparing ${file.filename}` : `Download ${file.filename}`
      );
      dlBtn.setAttribute("title", isPendingFile ? "Preparing file…" : `Download ${file.filename}`);
      dlBtn.innerHTML = isPendingFile ? Icons.spinnerRing : Icons.download;
      if (isPendingFile) {
        card.classList.add("is-pending");
        card.setAttribute("aria-busy", "true");
        typeEl.textContent = `${file.fileType || "FILE"} · Preparing…`;
      }
      card.appendChild(dlBtn);

      if (hasUrl) {
        let downloading = false;
        let retryBtn = null;
        // Share one memoized blob fetcher between preview modal and download
        // button; rejections are dropped so Retry download re-fetches cleanly.
        const sharedFetchBlob = createCachedBlobFetcher(() =>
          fetchGeneratedFileBlob(file, {
            api,
            cid: currentCid,
            fetchImpl:
              typeof win?.fetch === "function" ? win.fetch.bind(win) : globalThis.fetch,
          }),
        );
        const runDownload = async () => {
          if (downloading) return;
          downloading = true;
          card.classList.add("is-downloading");
          card.setAttribute("aria-busy", "true");
          dlBtn.innerHTML = Icons.spinnerRing;
          overlays?.toast?.(`Preparing download of ${file.filename}…`, { type: "info", duration: 2400 });
          try {
            const blob = await sharedFetchBlob();
            const androidBridge =
              win?.AndroidDownloadBridge ||
              win?.__geminiAndroidDownload ||
              win?.GeminiAndroidBridge ||
              null;
            if (
              androidBridge &&
              (typeof androidBridge.saveBase64FileAsync === "function" ||
                typeof androidBridge.saveBase64File === "function")
            ) {
              const buf = new Uint8Array(await blob.arrayBuffer());
              let binary = "";
              const chunk = 0x8000;
              for (let i = 0; i < buf.length; i += chunk) {
                binary += String.fromCharCode(...buf.subarray(i, i + chunk));
              }
              const b64 = (win?.btoa || globalThis.btoa)(binary);
              await saveBase64ViaAndroidBridge(androidBridge, {
                filename: file.filename || file.name || "download",
                mimeType: file.mimeType || blob.type || "application/octet-stream",
                base64: b64,
                win: win ?? globalThis.window ?? null,
              });
            } else {
              const blobUrl = (win?.URL || globalThis.URL).createObjectURL(blob);
              try {
                const tmpLink = doc.createElement("a");
                tmpLink.href = blobUrl;
                tmpLink.download = file.filename || file.name || "download";
                tmpLink.style.display = "none";
                doc.body?.appendChild?.(tmpLink);
                tmpLink.click();
                tmpLink.remove?.();
              } finally {
                setTimeout(() => {
                  try {
                    (win?.URL || globalThis.URL).revokeObjectURL(blobUrl);
                  } catch {}
                }, 8000);
              }
            }
            if (retryBtn) retryBtn.style.display = "none";
          } catch (err) {
            overlays?.toast?.(String(err?.message || "File download failed. Please try again"), { type: "error" });
            // Inline retry on the file card itself: re-fetch this file
            // only, never touch the turn / resend the prompt.
            if (!retryBtn) {
              retryBtn = doc.createElement("button");
              retryBtn.type = "button";
              retryBtn.className = "gem-generated-file-retry";
              retryBtn.setAttribute("data-generated-file-action", "retry-download");
              retryBtn.textContent = "Retry download";
              retryBtn.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                void runDownload();
              });
              card.appendChild(retryBtn);
            }
            retryBtn.style.display = "";
          } finally {
            downloading = false;
            card.classList.remove("is-downloading");
            card.removeAttribute("aria-busy");
            dlBtn.innerHTML = Icons.download;
          }
        };
        dlBtn.addEventListener("click", async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          await runDownload();
        });
        card.addEventListener("click", (ev) => {
          ev.preventDefault();
          // Click = preview (real upstream bytes shared via memoized blob
          // between preview modal and download button).
          openAttachmentPreview({
            attachment: {
              name: file.filename || file.name,
              mimeType: file.mimeType,
              fileType: file.fileType || "",
              format: file.format || "",
              size: file.size,
              mediaId: file.mediaId || file.fileId,
              streamUrl: file.streamUrl || "",
              fetchBlob: () => sharedFetchBlob(),
            },
            cid: currentCid,
            apiClient: api,
            overlayManager: overlays,
            doc,
            win,
          });
        });
      }

      wrap.appendChild(card);

    }
    return wrap;
  }

  function buildModelTurnElement(turn) {
    const turnIdx = turn.turnIndex;
    const article = doc.createElement("article");
    article.className = "gem-turn gem-turn-model";
    article.setAttribute("data-turn-index", String(turnIdx));
    article.setAttribute("data-role", "model");

    const hasThinking = Boolean(
      turn.thinking &&
        (turn.thinking.isThinking ||
          turn.thinking.title ||
          turn.thinking.text ||
          (Array.isArray(turn.thinking.steps) && turn.thinking.steps.length > 0) ||
          turn.thinking.durationSec > 0),
    );
    const draftSig = `${turn.drafts.activeIndex}/${turn.drafts.totalCount}/${Boolean(turn.drafts.canSwitch)}`;

    const showStreamingDots = Boolean(
      turn.isStreaming && !hasThinking && !String(turn.markdown || "").trim(),
    );

    const record = {
      turnIndex: turnIdx,
      role: "model",
      rootEl: article,
      hasThinking,
      showStreamingDots,
      thinkBoxEl: null,
      thinkPulseEl: null,
      thinkLabelEl: null,
      thinkContentEl: null,
      markdownEl: null,
      markdownCleanup: null,
      inlinePreviewCleanups: [],
      mediaGallery: null,
      mediaSig: "",
      generatedFilesCount: (turn.generatedFiles || []).length,
      citationsDrawer: null,
      citationsCount: turn.citations.length,
      richCardsStrip: null,
      richCardsCount: turn.richCards.length,
      researchPlanCard: null,
      hasResearchPlan: Boolean(turn.deepResearchPlan),
      actionConfirmationCard: null,
      hasActionConfirmation: Boolean(turn.actionConfirmation),
      hasGoalStatus: Boolean(turn.goalStatus),
      canvasesCount: turn.canvases.length,
      stopped: Boolean(turn.stopped),
      feedbackState: turn.feedbackState,
      draftSig,
      isStreaming: Boolean(turn.isStreaming),
      ttsBtn: null,
      ttsIconEl: null,
      ttsLabelEl: null,
      thumbUpBtn: null,
      thumbDownBtn: null,
    };

    const avatar = doc.createElement("div");
    avatar.className = "gem-model-avatar";
    avatar.innerHTML = geminiSparkleSvg(24);
    article.appendChild(avatar);

    const bodyCol = doc.createElement("div");
    bodyCol.className = "gem-model-body";

    // 0. T+0.5s official three-dot streaming wait animation (1:1 replica of the official text-free three-black-dot loading state)
    if (showStreamingDots) {
      const dotsRow = doc.createElement("div");
      dotsRow.className = "gem-streaming-dots-row";
      dotsRow.setAttribute("role", "status");
      dotsRow.setAttribute("aria-label", UI_COPY.streaming.thinking);
      dotsRow.innerHTML = THINKING_DOTS_HTML;
      bodyCol.appendChild(dotsRow);
    }

    // 1. Collapsible thinking process and step timeline (1:1 replica of the official spark-thinking-steps)
    if (hasThinking) {
      const hasSteps = Array.isArray(turn.thinking.steps) && turn.thinking.steps.length > 0;
      const expanded = thinkingExpandedByTurn.has(turnIdx)
        ? Boolean(thinkingExpandedByTurn.get(turnIdx))
        : Boolean(turn.thinking.isThinking && hasSteps);
      const thinkBox = doc.createElement("section");
      thinkBox.className = `gem-think-box${expanded ? " is-expanded" : ""}`;
      thinkBox.setAttribute("data-thinking-active", turn.thinking.isThinking ? "true" : "false");
      record.thinkBoxEl = thinkBox;

      const thinkToggle = doc.createElement("button");
      thinkToggle.type = "button";
      thinkToggle.className = "gem-think-toggle";
      thinkToggle.setAttribute("aria-expanded", expanded ? "true" : "false");

      const pulse = doc.createElement("span");
      pulse.className = "gem-think-pulse";
      pulse.setAttribute("aria-hidden", "true");
      pulse.innerHTML = THINKING_DOTS_HTML;
      pulse.hidden = !turn.thinking.isThinking;
      record.thinkPulseEl = pulse;
      thinkToggle.appendChild(pulse);

      const thinkLabel = doc.createElement("span");
      thinkLabel.className = "gem-think-label";
      thinkLabel.textContent = formatThinkingHeaderText(turn.thinking);
      record.thinkLabelEl = thinkLabel;
      thinkToggle.appendChild(thinkLabel);

      const hint = doc.createElement("span");
      hint.className = "gem-think-hint";
      hint.textContent = expanded
        ? UI_COPY.streaming.collapseThinking
        : UI_COPY.streaming.expandThinking;
      thinkToggle.appendChild(hint);

      const chevron = doc.createElement("span");
      chevron.className = "gem-think-chevron";
      chevron.innerHTML = Icons.chevronRight;
      chevron.hidden = Boolean(turn.thinking.isThinking && !hasSteps && !turn.thinking.text);
      thinkToggle.appendChild(chevron);

      const thinkContent = doc.createElement("div");
      thinkContent.hidden = !expanded;
      populateThinkingContent(thinkContent, turn.thinking);
      record.thinkContentEl = thinkContent;

      thinkToggle.addEventListener("click", () => {
        const currentExp = thinkingExpandedByTurn.has(turnIdx)
          ? Boolean(thinkingExpandedByTurn.get(turnIdx))
          : Boolean(thinkBox.classList?.contains?.("is-expanded"));
        const nextExpanded = !currentExp;
        thinkingExpandedByTurn.set(turnIdx, nextExpanded);
        thinkToggle.setAttribute("aria-expanded", nextExpanded ? "true" : "false");
        if (nextExpanded) {
          thinkBox.classList?.add?.("is-expanded");
        } else {
          thinkBox.classList?.remove?.("is-expanded");
        }
        hint.textContent = nextExpanded
          ? UI_COPY.streaming.collapseThinking
          : UI_COPY.streaming.expandThinking;
        thinkContent.hidden = !nextExpanded;
      });

      thinkBox.appendChild(thinkToggle);
      thinkBox.appendChild(thinkContent);
      bodyCol.appendChild(thinkBox);

      ensureThinkingTimer(turn);
    } else {
      clearThinkingTimer(turnIdx);
    }

    // 2. Deep Research interactive plan-approval card
    if (turn.deepResearchPlan) {
      const planCard = createResearchPlanCard({
        plan: turn.deepResearchPlan,
        disabled: Boolean(activeTurnMutation),
        doc,
        onApproveResearch: ({ action, editedPlan }) => {
          approveResearch(turnIdx, { action, editedPlan });
        },
      });
      record.researchPlanCard = planCard;
      if (planCard.element) {
        bodyCol.appendChild(planCard.element);
      }
    }

    // 3. Sources drawer (instantiated first so inline citation badges in the Markdown body can expand it directly)
    if (turn.citations.length > 0) {
      const drawer = createCitationsDrawer({
        citations: turn.citations,
        expanded: Boolean(citationsExpandedByTurn.get(turnIdx)),
        doc,
        onToggle: (nextExp) => {
          citationsExpandedByTurn.set(turnIdx, nextExp);
        },
      });
      record.citationsDrawer = drawer;
    }

    // Canvas removed: historical turns may still carry turn.canvases, but no
    // inline preview card or chip is ever rendered for them.
    const inlinePreviewCanvases = [];
    const chipCanvases = [];

    // 3.5 Inline document preview card (1:1 replica of the official inline-preview)
    for (const inlineCanvas of inlinePreviewCanvases) {
      bodyCol.appendChild(buildInlinePreviewCard(inlineCanvas, turnIdx, record));
    }

    // 3.8 Downloadable generated-file card (1:1 replica of the official generated-file archive download card, e.g. a ZAgent-Windows-x64-Exe ZIP)
    if (Array.isArray(turn.generatedFiles) && turn.generatedFiles.length > 0) {
      bodyCol.appendChild(buildGeneratedFilesStrip(turn.generatedFiles));
    }

    // 4. Markdown / KaTeX four-stage safe-rendered body (unclosed code/formulas render smoothly while stopped; false in the normal final state)
    const mdContainer = doc.createElement("div");
    mdContainer.className = "gem-turn-markdown";
    const rendered = renderMarkdownPipeline(turn.markdown, {
      streaming: Boolean(turn.isStreaming || turn.stopped),
      citations: turn.citations,
      sanitizer,
    });
    mdContainer.innerHTML = rendered.html;
    record.markdownEl = mdContainer;
    record.markdownCleanup = bindMarkdownInteractions(mdContainer, {
      doc,
      win,
      overlays,
      copyToClipboard: copyFn,
      triggerDownload,
      onCitationClick: (citationIdx) => {
        record.citationsDrawer?.focusCitation?.(citationIdx);
      },
    });
    bodyCol.appendChild(mdContainer);

    // 4.5 Safe command-execution confirmation card (remy-confirmation-card-v2, directly below the prompt text)
    if (turn.actionConfirmation) {
      const confirmCard = createActionConfirmationCard({
        confirmation: turn.actionConfirmation,
        disabled: Boolean(activeTurnMutation),
        doc,
        onConfirmAction: (decision) => {
          confirmAction(turnIdx, decision);
        },
      });
      record.actionConfirmationCard = confirmCard;
      if (confirmCard.element) {
        bodyCol.appendChild(confirmCard.element);
      }
    }

    // 4.6 Generic interactive confirmation / extension authorization (e.g. Google Drive Connect / No thanks) / dialog passthrough card
    const extraInteractiveCards = (Array.isArray(turn.interactiveCards) ? turn.interactiveCards : []).filter(
      (c) => !(turn.actionConfirmation && c?.isRemyConfirm),
    );
    if (extraInteractiveCards.length > 0) {
      const icStrip = createInteractiveCardsStrip({
        cards: extraInteractiveCards,
        disabled: Boolean(activeTurnMutation),
        doc,
        win,
        onTriggerAction: (actionPayload) => {
          triggerInteractiveAction(turnIdx, actionPayload);
        },
      });
      record.interactiveCardsStrip = icStrip;
      if (icStrip.element) {
        bodyCol.appendChild(icStrip.element);
      }
    }

    // 5. M08 adaptive multimedia gallery (images/videos/audio)
    if (turn.media.length > 0) {
      const gallery = createMediaGallery({
        items: turn.media,
        cid: currentCid,
        layoutMode: "adaptive",
        doc,
        apiClient: api,
        overlayManager: overlays,
        lightbox,
        appStore: store,
        onOpenLightbox,
        onRemixImage,
        onMediaUpdated,
      });
      record.mediaGallery = gallery;
      record.mediaSig = buildMediaSignature(turn.media);
      childMediaControllers.add(gallery);
      if (gallery.element) {
        bodyCol.appendChild(gallery.element);
      }
    }

    // 6. Four rich-card types strip (YouTube / Maps / Workspace / Web)
    if (turn.richCards.length > 0) {
      const strip = createRichCardsStrip({
        cards: turn.richCards,
        doc,
      });
      record.richCardsStrip = strip;
      if (strip.element) {
        bodyCol.appendChild(strip.element);
      }
    }

    // 7. Collapsed Canvas chip card (raised strictly via the constructor-injected onOpenCanvas callback; never import M10)
    if (chipCanvases.length > 0) {
      const chipList = doc.createElement("div");
      chipList.className = "gem-canvas-chip-list";
      for (const canvas of chipCanvases) {
        const chip = doc.createElement("div");
        chip.className = "gem-canvas-chip";
        chip.setAttribute("data-canvas-id", canvas.canvasId);

        const info = doc.createElement("div");
        info.className = "gem-canvas-chip-info";

        const iconBox = doc.createElement("span");
        iconBox.className = "gem-canvas-chip-icon";
        iconBox.innerHTML = canvas.kind === "code" ? Icons.code : Icons.canvas;
        info.appendChild(iconBox);

        const meta = doc.createElement("div");
        meta.className = "gem-canvas-chip-meta";
        const titleEl = doc.createElement("div");
        titleEl.className = "gem-canvas-chip-title";
        titleEl.textContent = canvas.title;
        meta.appendChild(titleEl);

        const canvasSubLabel =
          canvas.subtitle ||
          (canvas.language && canvas.language !== "chip" ? canvas.language : "") ||
          (canvas.kind === "code" ? "Code" : "Document");
        if (canvasSubLabel) {
          const langEl = doc.createElement("div");
          langEl.className = "gem-canvas-chip-lang";
          langEl.textContent = canvasSubLabel;
          meta.appendChild(langEl);
        }
        info.appendChild(meta);
        chip.appendChild(info);

        if (canvas.openable !== false) {
          const openBtn = doc.createElement("button");
          openBtn.type = "button";
          openBtn.className = "gem-canvas-chip-open-btn";
          openBtn.setAttribute("data-turn-action", "open-canvas");
          openBtn.setAttribute("data-canvas-id", canvas.canvasId);
          openBtn.textContent = UI_COPY.canvasMedia.openCanvas;
          openBtn.addEventListener("click", () => {
            openCanvasChip(turnIdx, canvas.canvasId);
          });
          chip.appendChild(openBtn);
        }

        chipList.appendChild(chip);
      }
      bodyCol.appendChild(chipList);
    }

    // 8. Mount the "Sources (N)" drawer
    if (record.citationsDrawer?.element) {
      bodyCol.appendChild(record.citationsDrawer.element);
    }

    // 8.5 Task-complete/waiting-for-input status badge (1:1 replica of the official remy-goal-status-footer: [🔵✓] Complete / [🔵⏸] Waiting for your input)
    const suppressStaleWaitingFooter = Boolean(
      turn.isStreaming &&
        turn.thinking?.isThinking &&
        turn.goalStatus?.status === "waiting" &&
        !turn.waitingForUser?.active &&
        !(Array.isArray(turn.interactiveCards) && turn.interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking)) &&
        turn.actionConfirmation?.status !== "pending",
    );
    if (turn.goalStatus && !suppressStaleWaitingFooter) {
      const goalEl = doc.createElement("div");
      goalEl.className = "gem-goal-status-footer";
      const gIcon = doc.createElement("span");
      const gStatus = String(turn.goalStatus.status || "complete").toLowerCase();
      gIcon.className = `gem-goal-status-icon${gStatus === "waiting" ? " is-waiting" : gStatus === "working" ? " is-working" : ""}`;
      gIcon.innerHTML =
        gStatus === "waiting"
          ? Icons.pauseCircleFilled
          : gStatus === "working"
            ? Icons.spinnerRing
            : Icons.checkCircleFilled;
      const gText = doc.createElement("span");
      gText.className = "gem-goal-status-text";
      gText.textContent = turn.goalStatus.label;
      goalEl.appendChild(gIcon);
      goalEl.appendChild(gText);
      bodyCol.appendChild(goalEl);
    }

    // 9. Stopped-generation retained notice bar / empty-reply recovery notice bar (never leave a blank area with a floating action bar after interrupted thinking)
    const hasVisibleModelContent = Boolean(
      String(turn.markdown || "").trim() ||
        turn.media.length > 0 ||
        (Array.isArray(turn.generatedFiles) && turn.generatedFiles.length > 0) ||
        (Array.isArray(turn.canvases) && turn.canvases.length > 0) ||
        turn.richCards.length > 0 ||
        turn.deepResearchPlan ||
        turn.actionConfirmation ||
        (Array.isArray(turn.interactiveCards) && turn.interactiveCards.length > 0) ||
        turn.goalStatus ||
        String(turn.thinking?.text || "").trim() ||
        (Array.isArray(turn.thinking?.steps) && turn.thinking.steps.length > 0)
    );
    const curArrPosition = turns.findIndex((t) => t.turnIndex === turnIdx);
    const nextTurnInList = curArrPosition >= 0 && curArrPosition + 1 < turns.length ? turns[curArrPosition + 1] : null;
    const isAnsweredClarificationTurn = Boolean(
      !hasVisibleModelContent &&
        nextTurnInList &&
        nextTurnInList.role === "user" &&
        /^responded to \d+ question/i.test(String(nextTurnInList.markdown || "").trim()),
    );
    const isEmptyCompletedTurn =
      !turn.isStreaming && !turn.stopped && !turn.error && !hasVisibleModelContent && !nextTurnInList;

    if (isAnsweredClarificationTurn) {
      const noteEl = doc.createElement("div");
      noteEl.className = "gem-elicit-answered-note";
      noteEl.textContent = "Clarification options sent";
      bodyCol.appendChild(noteEl);
    }

    // The lower chat error bar already shows this exact failure with its
    // retry button; don't duplicate it as a small pill inside the turn.
    const suppressTurnError =
      typeof shouldSuppressTurnError === "function" && shouldSuppressTurnError(turn);
    if (turn.error && !turn.isStreaming && !suppressTurnError) {
      const errorBanner = doc.createElement("div");
      errorBanner.className = "gem-stopped-banner gem-turn-error-banner";
      errorBanner.setAttribute("role", "alert");
      errorBanner.setAttribute("data-turn-error", "true");
      const errSpan = doc.createElement("span");
      errSpan.textContent = turn.error;
      errorBanner.appendChild(errSpan);
      const errRetryBtn = doc.createElement("button");
      errRetryBtn.type = "button";
      errRetryBtn.className = "gem-stopped-retry-btn";
      errRetryBtn.setAttribute("data-turn-action", "retry-error");
      errRetryBtn.textContent =
        turn.errorRetryMode === "fetch" ? "Retry fetch" : UI_COPY.feedback.clickToRetry;
      errRetryBtn.addEventListener("click", () => {
        if (typeof onRetryTurn === "function") {
          onRetryTurn(turnIdx, cloneTurnSnapshot(turn));
        } else {
          regenerateTurn(turnIdx);
        }
      });
      errorBanner.appendChild(errRetryBtn);
      bodyCol.appendChild(errorBanner);
    }

    if ((turn.stopped || isEmptyCompletedTurn) && !suppressTurnError) {
      const stoppedBanner = doc.createElement("div");
      stoppedBanner.className = "gem-stopped-banner";
      const msgSpan = doc.createElement("span");
      msgSpan.textContent = turn.stopped
        ? UI_COPY.streaming.stoppedRetained
        : "This reply was interrupted during thinking and produced no body text";
      stoppedBanner.appendChild(msgSpan);

      const retryBtn = doc.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "gem-stopped-retry-btn";
      retryBtn.setAttribute("data-turn-action", "retry-stopped");
      retryBtn.textContent = UI_COPY.feedback.clickToRetry;
      retryBtn.addEventListener("click", () => {
        if (typeof onRetryTurn === "function") {
          onRetryTurn(turnIdx, cloneTurnSnapshot(turn));
        } else {
          regenerateTurn(turnIdx);
        }
      });
      stoppedBanner.appendChild(retryBtn);
      bodyCol.appendChild(stoppedBanner);
    }

    // 10. Full model-reply bottom action bar (1:1 with the official 4-icon sequence: 👍 👎 ⧉ ⋯ + overflow menu)
    const actionsBar = doc.createElement("div");
    actionsBar.className = "gem-turn-actions";
    actionsBar.setAttribute("role", "toolbar");

    const isMutating = Boolean(activeTurnMutation);
    const feedbackBusy = feedbackInFlightByTurn.has(turnIdx);

    // 10.1 Like / dislike (real upstream sync; clicking the current state again reverts to none)
    const upBtn = doc.createElement("button");
    upBtn.type = "button";
    upBtn.className = `gem-turn-action-btn${turn.feedbackState === "up" ? " is-active" : ""}`;
    upBtn.setAttribute("data-turn-action", "feedback-up");
    upBtn.setAttribute("aria-pressed", turn.feedbackState === "up" ? "true" : "false");
    upBtn.setAttribute("aria-busy", feedbackBusy ? "true" : "false");
    upBtn.setAttribute("aria-label", UI_COPY.streaming.helpful);
    upBtn.setAttribute("title", UI_COPY.streaming.helpful);
    upBtn.disabled = feedbackBusy;
    const upIcon = doc.createElement("span");
    upIcon.innerHTML = Icons.thumbUp;
    upBtn.appendChild(upIcon);
    upBtn.addEventListener("click", () => {
      toggleFeedback(turnIdx, "up");
    });
    record.thumbUpBtn = upBtn;
    actionsBar.appendChild(upBtn);

    const downBtn = doc.createElement("button");
    downBtn.type = "button";
    downBtn.className = `gem-turn-action-btn${turn.feedbackState === "down" ? " is-active" : ""}`;
    downBtn.setAttribute("data-turn-action", "feedback-down");
    downBtn.setAttribute("aria-pressed", turn.feedbackState === "down" ? "true" : "false");
    downBtn.setAttribute("aria-busy", feedbackBusy ? "true" : "false");
    downBtn.setAttribute("aria-label", UI_COPY.streaming.notHelpful);
    downBtn.setAttribute("title", UI_COPY.streaming.notHelpful);
    downBtn.disabled = feedbackBusy;
    const downIcon = doc.createElement("span");
    downIcon.innerHTML = Icons.thumbDown;
    downBtn.appendChild(downIcon);
    downBtn.addEventListener("click", () => {
      toggleFeedback(turnIdx, "down");
    });
    record.thumbDownBtn = downBtn;
    actionsBar.appendChild(downBtn);

    // 10.2 Copy
    const copyBtn = doc.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "gem-turn-action-btn";
    copyBtn.setAttribute("data-turn-action", "copy");
    copyBtn.setAttribute("aria-label", UI_COPY.streaming.copy);
    copyBtn.setAttribute("title", UI_COPY.streaming.copy);
    const copyIcon = doc.createElement("span");
    copyIcon.innerHTML = Icons.copy;
    copyBtn.appendChild(copyIcon);
    copyBtn.addEventListener("click", () => {
      copyTurnMarkdown(turnIdx);
    });
    actionsBar.appendChild(copyBtn);

    // 10.3 More-actions trigger (⋯ holds read aloud, regenerate, adjust reply, share conversation; hosted by the M07 overlayManager)
    const hasOverflowActions =
      turn.turnActions?.canListen !== false ||
      turn.turnActions?.canRedo !== false ||
      turn.turnActions?.canModify !== false ||
      turn.turnActions?.canShare !== false;
    if (hasOverflowActions) {
      const moreBtn = doc.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "gem-turn-action-btn";
      moreBtn.setAttribute("data-turn-action", "more");
      moreBtn.setAttribute("aria-haspopup", "menu");
      moreBtn.setAttribute("aria-label", "More actions");
      moreBtn.setAttribute("title", "More actions");
      const moreIcon = doc.createElement("span");
      moreIcon.innerHTML = Icons.more;
      moreBtn.appendChild(moreIcon);
      moreBtn.addEventListener("click", () => {
        openMoreActionsMenu(turnIdx, moreBtn);
      });
      actionsBar.appendChild(moreBtn);
    }

    // 10.4 Web Speech TTS / regenerate / style adjustment / share (semantic nodes kept and raised uniformly by the ⋯ menu)
    if (turn.turnActions?.canListen !== false) {
      const speaking = tts.isSpeaking(makeTtsTurnKey(turnIdx));
      const ttsLabel = speaking ? UI_COPY.streaming.stopReading : UI_COPY.streaming.readAloud;
      const ttsBtn = doc.createElement("button");
      ttsBtn.type = "button";
      // While speaking the stop control must stay visible, not hidden
      // inside the overflow menu.
      ttsBtn.className = `gem-turn-action-btn${speaking ? " is-active is-tts-stop" : " is-overflow-hidden"}`;
      ttsBtn.setAttribute("data-turn-action", "listen");
      ttsBtn.setAttribute("aria-pressed", speaking ? "true" : "false");
      ttsBtn.setAttribute("aria-label", ttsLabel);
      ttsBtn.setAttribute("title", ttsLabel);
      const ttsIcon = doc.createElement("span");
      ttsIcon.innerHTML = speaking ? Icons.stop : Icons.soundwave;
      ttsBtn.appendChild(ttsIcon);
      const ttsText = doc.createElement("span");
      ttsText.textContent = ttsLabel;
      ttsBtn.appendChild(ttsText);
      ttsBtn.addEventListener("click", () => {
        toggleReadAloud(turnIdx);
      });
      record.ttsBtn = ttsBtn;
      record.ttsIconEl = ttsIcon;
      record.ttsLabelEl = ttsText;
      actionsBar.appendChild(ttsBtn);
    }

    if (turn.turnActions?.canRedo !== false) {
      const redoBtn = doc.createElement("button");
      redoBtn.type = "button";
      redoBtn.className = "gem-turn-action-btn is-overflow-hidden";
      redoBtn.setAttribute("data-turn-action", "regenerate");
      redoBtn.setAttribute("aria-label", UI_COPY.streaming.regenerate);
      redoBtn.setAttribute("title", UI_COPY.streaming.regenerate);
      redoBtn.disabled = isMutating;
      const redoIcon = doc.createElement("span");
      redoIcon.innerHTML = Icons.redo;
      redoBtn.appendChild(redoIcon);
      redoBtn.addEventListener("click", () => {
        regenerateTurn(turnIdx);
      });
      actionsBar.appendChild(redoBtn);
    }

    if (turn.turnActions?.canModify !== false) {
      const modBtn = doc.createElement("button");
      modBtn.type = "button";
      modBtn.className = "gem-turn-action-btn is-overflow-hidden";
      modBtn.setAttribute("data-turn-action", "modify");
      modBtn.setAttribute("aria-haspopup", "menu");
      modBtn.setAttribute("aria-label", UI_COPY.streaming.modifyLabel);
      modBtn.setAttribute("title", UI_COPY.streaming.modifyLabel);
      modBtn.disabled = isMutating;
      const modIcon = doc.createElement("span");
      modIcon.innerHTML = TUNE_SLIDERS_SVG;
      modBtn.appendChild(modIcon);
      modBtn.addEventListener("click", () => {
        openModifyMenu(turnIdx, modBtn);
      });
      actionsBar.appendChild(modBtn);
    }

    if (turn.turnActions?.canShare !== false) {
      const shareBtn = doc.createElement("button");
      shareBtn.type = "button";
      shareBtn.className = "gem-turn-action-btn is-overflow-hidden";
      shareBtn.setAttribute("data-turn-action", "share");
      shareBtn.setAttribute("aria-label", UI_COPY.streaming.shareChat);
      shareBtn.setAttribute("title", UI_COPY.streaming.shareChat);
      const shareIcon = doc.createElement("span");
      shareIcon.innerHTML = Icons.share;
      shareBtn.appendChild(shareIcon);
      shareBtn.addEventListener("click", () => {
        openShareModal(turnIdx);
      });
      actionsBar.appendChild(shareBtn);
    }

    // 10.7 Multi-draft switcher
    if (turn.drafts && turn.drafts.totalCount > 1 && turn.drafts.canSwitch !== false) {
      const draftBusy = draftInFlightByTurn.has(turnIdx);
      const switcher = doc.createElement("div");
      switcher.className = "gem-draft-switcher";
      switcher.setAttribute("data-draft-active", String(turn.drafts.activeIndex));
      switcher.setAttribute("data-draft-total", String(turn.drafts.totalCount));

      const prevBtn = doc.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "gem-draft-nav-btn";
      prevBtn.setAttribute("data-turn-action", "draft-prev");
      prevBtn.disabled = draftBusy || isMutating || turn.drafts.activeIndex <= 0;
      prevBtn.innerHTML = CHEVRON_LEFT_SVG;
      prevBtn.addEventListener("click", () => {
        switchDraft(turnIdx, Math.max(0, turn.drafts.activeIndex - 1));
      });
      switcher.appendChild(prevBtn);

      const counterEl = doc.createElement("span");
      counterEl.className = "gem-draft-counter";
      counterEl.textContent = formatDraftCounter(
        turn.drafts.activeIndex + 1,
        turn.drafts.totalCount,
      );
      switcher.appendChild(counterEl);

      const nextBtn = doc.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "gem-draft-nav-btn";
      nextBtn.setAttribute("data-turn-action", "draft-next");
      nextBtn.disabled =
        draftBusy || isMutating || turn.drafts.activeIndex >= turn.drafts.totalCount - 1;
      nextBtn.innerHTML = Icons.chevronRight;
      nextBtn.addEventListener("click", () => {
        switchDraft(turnIdx, Math.min(turn.drafts.totalCount - 1, turn.drafts.activeIndex + 1));
      });
      switcher.appendChild(nextBtn);

      actionsBar.appendChild(switcher);
    }

    // 1:1 replica of the official UI: never render an empty bottom action bar during streaming or for empty interrupted/error turns; show 👍 👎 ⧉ ⋯ only once there is actual reply content
    if (!turn.isStreaming && !isEmptyCompletedTurn && !(turn.error && !hasVisibleModelContent)) {
      bodyCol.appendChild(actionsBar);
    }
    article.appendChild(bodyCol);

    turnDomRecords.set(turnIdx, record);
    return article;
  }

  function renderAllTurns() {
    if (!rootListEl || destroyed) return;
    cleanupAllTurnRecords();
    clearAllThinkingTimers();
    clearElement(rootListEl);

    for (const turn of turns) {
      const el = turn.role === "user" ? buildUserTurnElement(turn) : buildModelTurnElement(turn);
      rootListEl.appendChild(el);
    }
  }

  function rerenderSingleTurn(turnIndex) {
    if (!rootListEl || destroyed) return;
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0) {
      renderAllTurns();
      return;
    }
    const turn = turns[arrIdx];
    const oldRec = turnDomRecords.get(turn.turnIndex);

    const nextHasThinking = Boolean(
      turn.thinking &&
        (turn.thinking.isThinking ||
          turn.thinking.title ||
          turn.thinking.text ||
          (Array.isArray(turn.thinking.steps) && turn.thinking.steps.length > 0) ||
          turn.thinking.durationSec > 0),
    );
    const nextShowStreamingDots = Boolean(
      turn.isStreaming && !nextHasThinking && !String(turn.markdown || "").trim(),
    );
    const nextDraftSig = `${turn.drafts.activeIndex}/${turn.drafts.totalCount}/${Boolean(turn.drafts.canSwitch)}`;

    // Streaming incremental in-place refresh (still strictly through the four-stage renderMarkdownPipeline and sanitization, never bypassing any stage):
    // Update in place only when no structural dimension changed, avoiding media-node flicker; any structural change or streaming final state (done) always rebuilds nodes fully.
    if (
      oldRec &&
      oldRec.role === "model" &&
      turn.role === "model" &&
      oldRec.markdownEl &&
      oldRec.isStreaming &&
      turn.isStreaming &&
      oldRec.hasThinking === nextHasThinking &&
      oldRec.showStreamingDots === nextShowStreamingDots &&
      oldRec.hasResearchPlan === Boolean(turn.deepResearchPlan) &&
      oldRec.hasActionConfirmation === Boolean(turn.actionConfirmation) &&
      oldRec.hasGoalStatus === Boolean(turn.goalStatus) &&
      oldRec.generatedFilesCount === (turn.generatedFiles || []).length &&
      oldRec.canvasesCount === turn.canvases.length &&
      oldRec.richCardsCount === turn.richCards.length &&
      oldRec.citationsCount === turn.citations.length &&
      !turn.deepResearchPlan &&
      !turn.actionConfirmation &&
      !turn.goalStatus &&
      (turn.generatedFiles || []).length === 0 &&
      turn.canvases.length === 0 &&
      turn.richCards.length === 0 &&
      turn.citations.length === 0 &&
      oldRec.stopped === Boolean(turn.stopped) &&
      oldRec.feedbackState === turn.feedbackState &&
      oldRec.draftSig === nextDraftSig &&
      buildMediaSignature(turn.media) === oldRec.mediaSig
    ) {
      const rendered = renderMarkdownPipeline(turn.markdown, {
        streaming: true,
        citations: turn.citations,
        sanitizer,
      });
      oldRec.markdownEl.innerHTML = rendered.html;
      if (nextHasThinking) {
        const hasSteps = Array.isArray(turn.thinking.steps) && turn.thinking.steps.length > 0;
        if (oldRec.thinkBoxEl) {
          oldRec.thinkBoxEl.setAttribute(
            "data-thinking-active",
            turn.thinking.isThinking ? "true" : "false",
          );
          if (hasSteps && turn.thinking.isThinking && !thinkingExpandedByTurn.has(turn.turnIndex)) {
            oldRec.thinkBoxEl.classList?.add?.("is-expanded");
            if (oldRec.thinkContentEl) {
              oldRec.thinkContentEl.hidden = false;
            }
          }
        }
        if (oldRec.thinkPulseEl) {
          oldRec.thinkPulseEl.hidden = !turn.thinking.isThinking;
        }
        if (oldRec.thinkLabelEl) {
          oldRec.thinkLabelEl.textContent = formatThinkingHeaderText(turn.thinking);
        }
        if (oldRec.thinkContentEl) {
          populateThinkingContent(oldRec.thinkContentEl, turn.thinking);
        }
      }
      ensureThinkingTimer(turn);
      return;
    }

    if (!oldRec || !oldRec.rootEl) {
      renderAllTurns();
      return;
    }

    const oldEl = oldRec.rootEl;
    cleanupTurnRecord(oldRec);
    turnDomRecords.delete(turn.turnIndex);
    const newEl = turn.role === "user" ? buildUserTurnElement(turn) : buildModelTurnElement(turn);

    if (typeof rootListEl.replaceChild === "function" && oldEl.parentNode === rootListEl) {
      rootListEl.replaceChild(newEl, oldEl);
    } else {
      const pos = (rootListEl.children || []).indexOf(oldEl);
      if (pos >= 0 && Array.isArray(rootListEl.children)) {
        oldEl.parentNode = null;
        newEl.parentNode = rootListEl;
        rootListEl.children.splice(pos, 1, newEl);
      } else {
        renderAllTurns();
      }
    }
  }

  function mount(containerEl = undefined) {
    if (containerEl !== undefined) {
      mountEl = containerEl;
    }
    if (!mountEl || !rootListEl) return;
    if (rootListEl.parentNode !== mountEl) {
      mountEl.appendChild(rootListEl);
    }
    renderAllTurns();
  }

  function removeModifyPopoverDom() {
    if (!modifyPopoverState) return;
    const prev = modifyPopoverState;
    modifyPopoverState = null;
    prev.popoverEl?.remove?.();
    prev.backdropEl?.remove?.();
  }

  function closeModifyMenu() {
    if (overlays?.has?.(MODIFY_POPOVER_OVERLAY_ID)) {
      overlays.unregister(MODIFY_POPOVER_OVERLAY_ID);
    }
    removeModifyPopoverDom();
  }

  function removeMoreActionsPopoverDom() {
    if (!moreActionsPopoverState) return;
    const prev = moreActionsPopoverState;
    moreActionsPopoverState = null;
    prev.popoverEl?.remove?.();
    prev.backdropEl?.remove?.();
  }

  function closeMoreActionsMenu() {
    if (overlays?.has?.(MORE_ACTIONS_POPOVER_OVERLAY_ID)) {
      overlays.unregister(MORE_ACTIONS_POPOVER_OVERLAY_ID);
    }
    removeMoreActionsPopoverDom();
  }

  function openMoreActionsMenu(turnIndex, anchorEl = null) {
    if (destroyed) return false;
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "model") return false;
    const turn = turns[arrIdx];
    const isMutating = Boolean(activeTurnMutation);

    closeMoreActionsMenu();
    closeModifyMenu();

    let backdropEl = null;
    let popoverEl = null;

    if (doc && typeof doc.createElement === "function") {
      backdropEl = doc.createElement("div");
      backdropEl.className = "gem-modify-backdrop";
      backdropEl.setAttribute("data-overlay-id", MORE_ACTIONS_POPOVER_OVERLAY_ID);
      backdropEl.setAttribute("data-overlay-backdrop", MORE_ACTIONS_POPOVER_OVERLAY_ID);

      popoverEl = doc.createElement("div");
      popoverEl.className = "gem-modify-popover gem-more-actions-popover";
      popoverEl.setAttribute("role", "menu");
      popoverEl.setAttribute("data-turn-index", String(turnIndex));

      if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
        const rect = anchorEl.getBoundingClientRect();
        const winW = Number(win?.innerWidth) || 1280;
        const winH = Number(win?.innerHeight) || 800;
        const left = Math.max(12, Math.min(Math.round(rect.left || 0), winW - 210));
        const preferTop = (rect.bottom || 0) + 196 > winH;
        const top = preferTop
          ? Math.max(12, Math.round((rect.top || 0) - 188))
          : Math.max(12, Math.round((rect.bottom || 0) + 6));
        popoverEl.style.top = `${top}px`;
        popoverEl.style.left = `${left}px`;
      }

      const appendMenuItem = ({ action, iconSvg, label, disabled = false, onSelect }) => {
        const itemBtn = doc.createElement("button");
        itemBtn.type = "button";
        itemBtn.className = "gem-modify-option gem-more-action-item";
        itemBtn.setAttribute("role", "menuitem");
        itemBtn.setAttribute("data-more-action", action);
        itemBtn.disabled = Boolean(disabled);
        const leftWrap = doc.createElement("span");
        leftWrap.className = "gem-more-action-label-wrap";
        const iconSpan = doc.createElement("span");
        iconSpan.className = "gem-more-action-icon";
        iconSpan.innerHTML = iconSvg;
        const textSpan = doc.createElement("span");
        textSpan.textContent = label;
        leftWrap.appendChild(iconSpan);
        leftWrap.appendChild(textSpan);
        itemBtn.appendChild(leftWrap);
        itemBtn.addEventListener("click", () => {
          closeMoreActionsMenu();
          onSelect?.();
        });
        popoverEl.appendChild(itemBtn);
      };

      if (turn.turnActions?.canListen !== false) {
        const speaking = tts.isSpeaking(makeTtsTurnKey(turnIndex));
        appendMenuItem({
          action: "listen",
          iconSvg: speaking ? Icons.stop : Icons.soundwave,
          label: speaking ? UI_COPY.streaming.stopReading : UI_COPY.streaming.readAloud,
          onSelect: () => toggleReadAloud(turnIndex),
        });
      }

      if (turn.turnActions?.canRedo !== false) {
        appendMenuItem({
          action: "regenerate",
          iconSvg: Icons.redo,
          label: UI_COPY.streaming.regenerate,
          disabled: isMutating,
          onSelect: () => regenerateTurn(turnIndex),
        });
      }

      if (turn.turnActions?.canModify !== false) {
        appendMenuItem({
          action: "modify",
          iconSvg: TUNE_SLIDERS_SVG,
          label: UI_COPY.streaming.modifyLabel,
          disabled: isMutating,
          onSelect: () => openModifyMenu(turnIndex, anchorEl),
        });
      }

      if (turn.turnActions?.canShare !== false) {
        appendMenuItem({
          action: "share",
          iconSvg: Icons.share,
          label: UI_COPY.streaming.shareChat,
          onSelect: () => openShareModal(turnIndex),
        });
      }

      doc.body?.appendChild?.(backdropEl);
      doc.body?.appendChild?.(popoverEl);
    }

    moreActionsPopoverState = {
      turnIndex,
      backdropEl,
      popoverEl,
    };

    overlays?.register?.({
      id: MORE_ACTIONS_POPOVER_OVERLAY_ID,
      type: OVERLAY_TYPES.POPOVER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl,
      meta: { turnIndex },
      onClose: () => {
        removeMoreActionsPopoverDom();
      },
    });

    return true;
  }

  function openModifyMenu(turnIndex, anchorEl = null) {
    if (destroyed || activeTurnMutation) return false;
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "model") return false;

    closeModifyMenu();

    let backdropEl = null;
    let popoverEl = null;

    if (doc && typeof doc.createElement === "function") {
      backdropEl = doc.createElement("div");
      backdropEl.className = "gem-modify-backdrop";
      backdropEl.setAttribute("data-overlay-id", MODIFY_POPOVER_OVERLAY_ID);
      backdropEl.setAttribute("data-overlay-backdrop", MODIFY_POPOVER_OVERLAY_ID);

      popoverEl = doc.createElement("div");
      popoverEl.className = "gem-modify-popover";
      popoverEl.setAttribute("role", "menu");
      popoverEl.setAttribute("data-turn-index", String(turnIndex));

      if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
        const rect = anchorEl.getBoundingClientRect();
        const top = Math.max(12, Math.round((rect.bottom || 0) + 6));
        const left = Math.max(12, Math.round(rect.left || 0));
        popoverEl.style.top = `${top}px`;
        popoverEl.style.left = `${left}px`;
      }

      const titleEl = doc.createElement("div");
      titleEl.className = "gem-modify-title";
      titleEl.textContent = UI_COPY.streaming.modifyLabel;
      popoverEl.appendChild(titleEl);

      for (const opt of MODIFY_STYLE_OPTIONS) {
        const itemBtn = doc.createElement("button");
        itemBtn.type = "button";
        itemBtn.className = "gem-modify-option";
        itemBtn.setAttribute("role", "menuitem");
        itemBtn.setAttribute("data-modify-style", opt.style);
        itemBtn.textContent = opt.label;
        itemBtn.addEventListener("click", () => {
          modifyTurn(turnIndex, opt.style);
        });
        popoverEl.appendChild(itemBtn);
      }

      doc.body?.appendChild?.(backdropEl);
      doc.body?.appendChild?.(popoverEl);
    }

    modifyPopoverState = {
      turnIndex,
      backdropEl,
      popoverEl,
    };

    overlays?.register?.({
      id: MODIFY_POPOVER_OVERLAY_ID,
      type: OVERLAY_TYPES.POPOVER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl,
      meta: { turnIndex },
      onClose: () => {
        removeModifyPopoverDom();
      },
    });

    return true;
  }

  function removeShareModalDom() {
    if (!shareModalState) return;
    const prev = shareModalState;
    shareModalState = null;
    prev.backdropEl?.remove?.();
  }

  function closeShareModal() {
    if (overlays?.has?.(SHARE_MODAL_OVERLAY_ID)) {
      overlays.unregister(SHARE_MODAL_OVERLAY_ID);
    }
    removeShareModalDom();
  }

  function renderShareModalBody() {
    if (!shareModalState?.resultEl) return;
    const resEl = shareModalState.resultEl;
    if (shareInFlight) {
      resEl.hidden = false;
      resEl.className = "gem-share-result is-loading";
      resEl.textContent =
        shareModalState.pendingMode === "upstream_public"
          ? "Generating public share link…"
          : "Creating share link…";
    } else if (shareModalState.lastUrl) {
      resEl.hidden = false;
      resEl.className = "gem-share-result is-ready";
      if (doc && typeof doc.createElement === "function") {
        resEl.textContent = "";
        const row = doc.createElement("div");
        row.className = "gem-share-result-row";

        const urlSpan = doc.createElement("span");
        urlSpan.className = "gem-share-result-url";
        urlSpan.textContent = shareModalState.lastUrl;
        row.appendChild(urlSpan);

        const copyBtn = doc.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "gem-share-copy-btn";
        copyBtn.setAttribute("data-share-copy", "1");
        copyBtn.textContent = "Copy";
        copyBtn.addEventListener("click", async () => {
          const currentUrl = shareModalState?.lastUrl || "";
          if (!currentUrl) return;
          try {
            await copyFn(currentUrl);
            overlays?.toast?.(UI_COPY.streaming.linkCopied, { type: "success" });
          } catch {
            overlays?.toast?.("Copy failed. Please select and copy the link manually.", { type: "warning" });
          }
        });
        row.appendChild(copyBtn);
        resEl.appendChild(row);
      } else {
        resEl.textContent = shareModalState.lastUrl;
      }
    } else if (shareModalState.lastError) {
      resEl.hidden = false;
      resEl.className = "gem-share-result is-error";
      resEl.textContent = shareModalState.lastError;
    } else {
      resEl.hidden = true;
      resEl.className = "gem-share-result";
      resEl.textContent = "";
    }
    for (const btn of shareModalState.buttons || []) {
      const btnMode = btn.getAttribute?.("data-share-action") || "";
      btn.disabled = shareInFlight || isTemporary;
      btn.classList?.toggle?.("is-loading", Boolean(shareInFlight && btnMode === shareModalState.pendingMode));
      const labelNode = btn._labelEl || null;
      if (labelNode) {
        if (shareInFlight && btnMode === shareModalState.pendingMode) {
          labelNode.textContent = btnMode === "upstream_public" ? "Creating…" : "Creating…";
        } else if (btn._defaultLabel) {
          labelNode.textContent = btn._defaultLabel;
        }
      }
    }
  }

  function openShareModal(turnIndex = null) {
    if (destroyed) return false;
    closeShareModal();

    let backdropEl = null;
    let modalEl = null;
    let resultEl = null;
    const buttons = [];

    if (doc && typeof doc.createElement === "function") {
      backdropEl = doc.createElement("div");
      backdropEl.className = "gem-share-backdrop";
      backdropEl.setAttribute("data-overlay-id", SHARE_MODAL_OVERLAY_ID);
      backdropEl.setAttribute("data-overlay-backdrop", SHARE_MODAL_OVERLAY_ID);

      modalEl = doc.createElement("div");
      modalEl.className = "gem-share-modal";
      modalEl.setAttribute("role", "dialog");
      modalEl.setAttribute("aria-modal", "true");
      modalEl.setAttribute("aria-label", UI_COPY.streaming.shareChat);

      const hdr = doc.createElement("div");
      hdr.className = "gem-share-hdr";

      const title = doc.createElement("h3");
      title.className = "gem-share-title";
      title.textContent = UI_COPY.streaming.shareChat;
      hdr.appendChild(title);

      const closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "gem-share-close";
      closeBtn.setAttribute("aria-label", UI_COPY.workspace.close);
      closeBtn.innerHTML = Icons.close;
      closeBtn.addEventListener("click", () => {
        overlays?.close?.(SHARE_MODAL_OVERLAY_ID, "button");
      });
      hdr.appendChild(closeBtn);
      modalEl.appendChild(hdr);

      if (isTemporary) {
        const notice = doc.createElement("div");
        notice.className = "gem-share-scope-desc";
        notice.textContent = RENDER_EXTENDED_COPY.shareUnavailableTemp;
        modalEl.appendChild(notice);
      }

      const list = doc.createElement("div");
      list.className = "gem-share-scope-list";

      for (const opt of SHARE_MODE_OPTIONS) {
        const isPublic = opt.mode === "upstream_public";
        const card = doc.createElement("div");
        card.className = `gem-share-scope-card${isPublic ? " is-public" : ""}`;
        card.setAttribute("data-share-mode", opt.mode);

        const meta = doc.createElement("div");
        meta.className = "gem-share-scope-meta";

        const label = doc.createElement("div");
        label.className = "gem-share-scope-label";
        label.textContent = opt.scopeLabel;
        meta.appendChild(label);

        const desc = doc.createElement("div");
        desc.className = "gem-share-scope-desc";
        desc.textContent = isPublic
          ? `${RENDER_EXTENDED_COPY.sharePublicScope} (public page generated by Gemini upstream)`
          : `${RENDER_EXTENDED_COPY.shareInternalScope} (only signed-in members of this site can access it)`;
        meta.appendChild(desc);
        card.appendChild(meta);

        const actionBtn = doc.createElement("button");
        actionBtn.type = "button";
        actionBtn.className = `gem-share-action-btn${isPublic ? " is-public" : ""}`;
        actionBtn.setAttribute("data-share-action", opt.mode);
        actionBtn.disabled = shareInFlight || isTemporary;

        const btnIcon = doc.createElement("span");
        btnIcon.innerHTML = isPublic ? PUBLIC_GLOBE_SVG : LOCK_ICON_SVG;
        actionBtn.appendChild(btnIcon);

        const btnText = doc.createElement("span");
        btnText.textContent = opt.actionLabel;
        actionBtn.appendChild(btnText);
        actionBtn._labelEl = btnText;
        actionBtn._defaultLabel = opt.actionLabel;

        actionBtn.addEventListener("click", () => {
          executeShare(opt.mode);
        });

        buttons.push(actionBtn);
        card.appendChild(actionBtn);
        list.appendChild(card);
      }

      modalEl.appendChild(list);

      resultEl = doc.createElement("div");
      resultEl.className = "gem-share-result";
      resultEl.hidden = true;
      modalEl.appendChild(resultEl);

      backdropEl.appendChild(modalEl);
      doc.body?.appendChild?.(backdropEl);
    }

    shareModalState = {
      turnIndex,
      backdropEl,
      modalEl,
      resultEl,
      buttons,
      lastUrl: "",
      lastMode: "",
      lastError: "",
      pendingMode: "",
    };

    overlays?.register?.({
      id: SHARE_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: false,
      backdropEl,
      meta: { turnIndex },
      onClose: () => {
        removeShareModalDom();
      },
    });

    return true;
  }

  function setConversation({ cid = "", isTemporary: nextTemp = false, turns: nextTurns = [] } = {}) {
    if (destroyed) return;
    conversationEpoch += 1;
    abortActiveTurnMutation();
    tts.stop();
    closeMoreActionsMenu();
    closeModifyMenu();
    closeShareModal();
    clearAllThinkingTimers();
    attachmentReadyClearTimer.cancelAll();
    editingTurnIndex = null;
    editDraftValue = "";
    feedbackInFlightByTurn.clear();
    draftInFlightByTurn.clear();
    shareInFlight = false;
    thinkingExpandedByTurn.clear();
    citationsExpandedByTurn.clear();

    currentCid = String(cid ?? "").trim();
    isTemporary = Boolean(nextTemp);
    turns = cloneTurnsSnapshot(nextTurns);
    renderAllTurns();
  }

  function setTurns(nextTurns = [], { cid = undefined } = {}) {
    if (destroyed) return;
    attachmentReadyClearTimer.cancelAll();
    if (cid !== undefined) {
      const nextCid = String(cid ?? "").trim();
      if (nextCid !== currentCid) tts.stop();
      currentCid = nextCid;
    }
    turns = cloneTurnsSnapshot(nextTurns);
    renderAllTurns();
  }

  function updateTurn(turnIndex, updaterOrTurn) {
    if (destroyed) return false;
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0) return false;
    const prev = turns[arrIdx];
    const updated =
      typeof updaterOrTurn === "function"
        ? updaterOrTurn(cloneTurnSnapshot(prev))
        : updaterOrTurn;
    if (!updated || typeof updated !== "object") return false;
    turns[arrIdx] = cloneTurnSnapshot({ ...prev, ...updated, turnIndex: prev.turnIndex }, prev.turnIndex);
    syncAttachmentReadyClearTimer(prev, turns[arrIdx]);
    rerenderSingleTurn(prev.turnIndex);
    return true;
  }

  function applyStreamEvent(turnIndex, eventName, data = {}) {
    if (destroyed) return false;
    // Strictly validate the { userId, cid, requestId } triple to prevent crosstalk
    const valid = store?.isActiveStreamValid?.(data?.userId, data?.cid, data?.requestId);
    if (!valid) {
      return false;
    }
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0) return false;
    const prevTurn = turns[arrIdx];
    const nextTurn = applyTurnSseDelta(prevTurn, eventName, data);
    if (nextTurn === prevTurn) return true; // deduped progress tick
    turns[arrIdx] = nextTurn;
    syncAttachmentReadyClearTimer(prevTurn, nextTurn);
    rerenderSingleTurn(nextTurn.turnIndex);
    if (String(eventName).toLowerCase() === "done") {
      emitTurnsChange("stream");
    }
    return true;
  }

  function openUserEdit(turnIndex) {
    if (destroyed || activeTurnMutation) return false;
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "user") return false;
    editingTurnIndex = turns[arrIdx].turnIndex;
    editDraftValue = turns[arrIdx].markdown;
    renderAllTurns();
    turnDomRecords.get(editingTurnIndex)?.editTextareaEl?.focus?.();
    return true;
  }

  /**
   * Cancel inline editing: restore the original message immediately with no interception and strictly zero network requests.
   */
  function cancelUserEdit(turnIndex = undefined) {
    if (destroyed) return false;
    if (editingTurnIndex === null) return false;
    if (turnIndex !== undefined && Number(turnIndex) !== editingTurnIndex) return false;
    editingTurnIndex = null;
    editDraftValue = "";
    renderAllTurns();
    return true;
  }

  /**
   * Generic mutating-turn SSE action executor:
   * - Snapshot everything before starting
   * - Single-flight mutual exclusion + appStore.beginStream triple anti-crosstalk
   * - Never auto-replay write requests
   * - On any HTTP/SSE/disconnect failure, roll back atomically to the pre-action snapshot and toast actionRollback
   */
  async function runTurnSseMutation({
    kind,
    targetTurnIndex,
    snapshot,
    prepareOptimisticTurns,
    invokeApi,
    changeReason,
    onDoneCustom = null,
  }) {
    if (destroyed) {
      return { ok: false, rolledBack: false, error: new Error("RENDERER_DESTROYED") };
    }
    if (activeTurnMutation) {
      return { ok: false, rolledBack: false, error: new Error("TURN_MUTATION_IN_FLIGHT") };
    }

    const epochAtStart = conversationEpoch;
    const requestId = generateRequestId();
    const storeState = store?.getState?.() || {};
    const userId = String(storeState.user?.id ?? "");

    prepareOptimisticTurns();
    renderAllTurns();

    store?.beginStream?.({
      userId,
      cid: currentCid,
      requestId,
      statusText: UI_COPY.streaming.generatingReply,
    });

    let completedCleanly = false;
    let streamError = null;
    let handle = null;

    const mutationRecord = {
      kind,
      turnIndex: targetTurnIndex,
      requestId,
      handle: null,
    };
    activeTurnMutation = mutationRecord;

    const rollbackNow = (err) => {
      if (epochAtStart !== conversationEpoch || destroyed) {
        return { ok: false, rolledBack: false, error: err };
      }
      turns = cloneTurnsSnapshot(snapshot);
      editingTurnIndex = null;
      editDraftValue = "";
      renderAllTurns();
      emitTurnsChange("rollback");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, rolledBack: true, error: err };
    };

    try {
      const validateEvent = (eventData) => {
        if (epochAtStart !== conversationEpoch || destroyed) return false;
        if (typeof store?.isActiveStreamValid === "function") {
          return Boolean(
            store.isActiveStreamValid(eventData?.userId, eventData?.cid, eventData?.requestId),
          );
        }
        return true;
      };

      handle = invokeApi(requestId, {
        validateEvent,
        onEvent: (frame) => {
          if (epochAtStart !== conversationEpoch || destroyed) return;
          if (!frame || frame.event === "error") return;
          // Avoid overwriting original turn before onDoneCustom handles appendedNewTurn!
          if (frame.event === "done" && typeof onDoneCustom === "function") return;
          const arrIdx = resolveTurnArrayIndex(targetTurnIndex);
          if (arrIdx < 0) return;
          const prevTurn = turns[arrIdx];
          turns[arrIdx] = applyTurnSseDelta(prevTurn, frame.event, frame.data);
          syncAttachmentReadyClearTimer(prevTurn, turns[arrIdx]);
          rerenderSingleTurn(turns[arrIdx].turnIndex);
        },
        onError: (err) => {
          streamError = err || new Error("UPSTREAM_STREAM_FAILED");
        },
        onDone: (doneData) => {
          if (epochAtStart !== conversationEpoch || destroyed) return;
          completedCleanly = true;
          if (typeof onDoneCustom === "function") {
            onDoneCustom(doneData || {});
            return;
          }
          const arrIdx = resolveTurnArrayIndex(targetTurnIndex);
          if (arrIdx >= 0) {
            turns[arrIdx] = applyTurnSseDelta(turns[arrIdx], "done", doneData || {});
          }
        },
      });

      mutationRecord.handle = handle;
      if (handle && typeof handle.done?.then === "function") {
        await handle.done;
      } else if (handle && typeof handle.then === "function") {
        await handle;
      }
    } catch (err) {
      streamError = streamError || err;
    } finally {
      if (activeTurnMutation === mutationRecord) {
        activeTurnMutation = null;
      }
      if (epochAtStart === conversationEpoch && !destroyed) {
        try {
          store?.endStream?.(requestId);
        } catch {
          // Ignore end-of-stream errors
        }
      }
    }

    if (epochAtStart !== conversationEpoch || destroyed) {
      return { ok: false, rolledBack: false, error: new Error("CONVERSATION_CHANGED") };
    }

    if (streamError || !completedCleanly) {
      return rollbackNow(streamError || new Error("STREAM_INCOMPLETE"));
    }

    renderAllTurns();
    emitTurnsChange(changeReason);
    return { ok: true, rolledBack: false };
  }

  /**
   * Save and regenerate a user turn: truncate the old follow-up replies at the branch and recompute in place, never appending a duplicate turn; roll back atomically on failure.
   */
  async function submitUserEdit(turnIndex, newPrompt) {
    if (destroyed || activeTurnMutation) {
      return { ok: false, rolledBack: false, error: new Error("TURN_MUTATION_BUSY") };
    }
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "user") {
      return { ok: false, rolledBack: false, error: new Error("USER_TURN_NOT_FOUND") };
    }

    const trimmed = String(newPrompt ?? "").trim();
    if (!trimmed) {
      return { ok: false, rolledBack: false, error: new Error("EMPTY_PROMPT") };
    }

    const snapshot = cloneTurnsSnapshot(turns);
    const userTurnIdx = turns[arrIdx].turnIndex;
    const branchModelTurnIndex = userTurnIdx + 1;

    return runTurnSseMutation({
      kind: "edit",
      targetTurnIndex: branchModelTurnIndex,
      snapshot,
      changeReason: "edit",
      prepareOptimisticTurns: () => {
        editingTurnIndex = null;
        editDraftValue = "";
        const prefix = cloneTurnsSnapshot(snapshot.slice(0, arrIdx));
        const editedUser = cloneTurnSnapshot(snapshot[arrIdx], userTurnIdx);
        editedUser.markdown = trimmed;
        const freshModel = cloneTurnSnapshot(
          {
            turnIndex: branchModelTurnIndex,
            role: "model",
            markdown: "",
            thinking: { text: "", durationSec: 0, isThinking: false },
            isStreaming: true,
          },
          branchModelTurnIndex,
        );
        // Branch-truncation recompute: replace the edited user turn and the new model reply right after it, fully truncating the old branch's follow-ups
        turns = [...prefix, editedUser, freshModel];
      },
      invokeApi: (requestId, streamOpts) =>
        api.editTurn(currentCid, userTurnIdx, { requestId, prompt: trimmed }, streamOpts),
    });
  }

  /**
   * Copy the original model reply text.
   */
  async function copyTurnMarkdown(turnIndex) {
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0) return false;
    try {
      await copyFn(turns[arrIdx].markdown);
      overlays?.toast?.(UI_COPY.streaming.copiedToClipboard, { type: "success" });
      return true;
    } catch {
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return false;
    }
  }

  /**
   * Toggle browser Web Speech TTS read-aloud / stop.
   */
  function toggleReadAloud(turnIndex) {
    if (destroyed) return { ok: false, speaking: false };
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0) return { ok: false, speaking: false };
    const key = makeTtsTurnKey(turns[arrIdx].turnIndex);
    if (tts.isSpeaking(key)) {
      tts.stop();
      return { ok: true, speaking: false };
    }
    if (!tts.isSupported()) {
      overlays?.toast?.(RENDER_EXTENDED_COPY.ttsUnsupported, { type: "info" });
      return { ok: false, speaking: false };
    }
    const res = tts.speak(key, turns[arrIdx].markdown);
    return { ok: Boolean(res.ok), speaking: Boolean(res.speaking) };
  }

  /**
   * Regenerate the model reply: snapshot before starting, roll back atomically on failure.
   */
  async function regenerateTurn(turnIndex) {
    if (destroyed || activeTurnMutation) {
      return { ok: false, rolledBack: false, error: new Error("TURN_MUTATION_BUSY") };
    }
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "model") {
      return { ok: false, rolledBack: false, error: new Error("MODEL_TURN_NOT_FOUND") };
    }

    const snapshot = cloneTurnsSnapshot(turns);
    const targetIdx = turns[arrIdx].turnIndex;

    return runTurnSseMutation({
      kind: "regenerate",
      targetTurnIndex: targetIdx,
      snapshot,
      changeReason: "regenerate",
      prepareOptimisticTurns: () => {
        turns[arrIdx] = cloneTurnSnapshot(
          {
            ...turns[arrIdx],
            markdown: "",
            thinking: { text: "", durationSec: 0, isThinking: false },
            citations: [],
            richCards: [],
            media: [],
            canvases: [],
            stopped: false,
            isStreaming: true,
          },
          targetIdx,
        );
      },
      invokeApi: (requestId, streamOpts) =>
        api.regenerateTurn(currentCid, targetIdx, { requestId }, streamOpts),
    });
  }

  /**
   * Switch the model's multi-draft version: snapshot before starting, roll back atomically on failure.
   */
  async function switchDraft(turnIndex, draftIndex) {
    if (destroyed || activeTurnMutation) {
      return { ok: false, rolledBack: false, error: new Error("TURN_MUTATION_BUSY") };
    }
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "model") {
      return { ok: false, rolledBack: false, error: new Error("MODEL_TURN_NOT_FOUND") };
    }
    const targetIdx = turns[arrIdx].turnIndex;
    if (draftInFlightByTurn.has(targetIdx)) {
      return { ok: false, rolledBack: false, error: new Error("DRAFT_SWITCH_IN_FLIGHT") };
    }

    const epochAtStart = conversationEpoch;
    const snapshot = cloneTurnsSnapshot(turns);
    const safeDraftIdx = Math.max(0, Math.floor(Number(draftIndex) || 0));

    draftInFlightByTurn.add(targetIdx);
    turns[arrIdx].drafts = {
      ...turns[arrIdx].drafts,
      activeIndex: Math.min(Math.max(0, turns[arrIdx].drafts.totalCount - 1), safeDraftIdx),
    };
    rerenderSingleTurn(targetIdx);

    try {
      const res = await api.switchDraft(currentCid, targetIdx, { draftIndex: safeDraftIdx });
      if (epochAtStart !== conversationEpoch || destroyed) {
        return { ok: false, rolledBack: false };
      }
      const nextTurnPayload = res?.turn && typeof res.turn === "object" ? res.turn : {};
      const nextActive =
        Number.isFinite(Number(res?.activeIndex)) ? Number(res.activeIndex) : safeDraftIdx;
      const nextTotal =
        Number.isFinite(Number(res?.totalCount))
          ? Math.max(1, Number(res.totalCount))
          : turns[arrIdx].drafts.totalCount;

      turns[arrIdx] = cloneTurnSnapshot(
        {
          ...turns[arrIdx],
          ...nextTurnPayload,
          turnIndex: targetIdx,
          drafts: {
            activeIndex: nextActive,
            totalCount: nextTotal,
            canSwitch: nextTotal > 1,
          },
        },
        targetIdx,
      );
      draftInFlightByTurn.delete(targetIdx);
      rerenderSingleTurn(targetIdx);
      emitTurnsChange("draft");
      return { ok: true, rolledBack: false };
    } catch (err) {
      draftInFlightByTurn.delete(targetIdx);
      if (epochAtStart !== conversationEpoch || destroyed) {
        return { ok: false, rolledBack: false, error: err };
      }
      turns = cloneTurnsSnapshot(snapshot);
      renderAllTurns();
      emitTurnsChange("rollback");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, rolledBack: true, error: err };
    }
  }

  /**
   * Five-level reply-style adjustment (shorter / longer / simpler / casual / professional): roll back atomically on failure.
   */
  async function modifyTurn(turnIndex, style) {
    closeModifyMenu();
    const normalizedStyle = String(style ?? "").trim().toLowerCase();
    if (!VALID_MODIFY_STYLES.includes(normalizedStyle)) {
      return { ok: false, rolledBack: false, error: new RangeError(`Invalid style: ${style}`) };
    }
    if (destroyed || activeTurnMutation) {
      return { ok: false, rolledBack: false, error: new Error("TURN_MUTATION_BUSY") };
    }
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "model") {
      return { ok: false, rolledBack: false, error: new Error("MODEL_TURN_NOT_FOUND") };
    }

    const snapshot = cloneTurnsSnapshot(turns);
    const targetIdx = turns[arrIdx].turnIndex;

    return runTurnSseMutation({
      kind: "modify",
      targetTurnIndex: targetIdx,
      snapshot,
      changeReason: "modify",
      prepareOptimisticTurns: () => {
        turns[arrIdx] = cloneTurnSnapshot(
          {
            ...turns[arrIdx],
            markdown: "",
            thinking: { text: "", durationSec: 0, isThinking: false },
            stopped: false,
            isStreaming: true,
          },
          targetIdx,
        );
      },
      invokeApi: (requestId, streamOpts) =>
        api.modifyTurn(currentCid, targetIdx, { requestId, style: normalizedStyle }, streamOpts),
    });
  }

  /**
   * Like / dislike with real upstream sync; clicking the currently selected state again reverts to "none"; roll back atomically on failure.
   */
  async function toggleFeedback(turnIndex, targetRating) {
    const requested = String(targetRating ?? "").trim().toLowerCase();
    if (requested !== "up" && requested !== "down") {
      return {
        ok: false,
        rating: "none",
        rolledBack: false,
        error: new RangeError(`Invalid feedback type: ${targetRating}`),
      };
    }
    if (destroyed) {
      return { ok: false, rating: "none", rolledBack: false };
    }
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "model") {
      return { ok: false, rating: "none", rolledBack: false };
    }

    const targetIdx = turns[arrIdx].turnIndex;
    if (feedbackInFlightByTurn.has(targetIdx)) {
      return {
        ok: false,
        rating: turns[arrIdx].feedbackState,
        rolledBack: false,
        error: new Error("FEEDBACK_IN_FLIGHT"),
      };
    }

    const epochAtStart = conversationEpoch;
    const snapshot = cloneTurnsSnapshot(turns);
    const prevRating = turns[arrIdx].feedbackState;
    const nextRating = prevRating === requested ? "none" : requested;

    feedbackInFlightByTurn.add(targetIdx);
    turns[arrIdx].feedbackState = nextRating;
    rerenderSingleTurn(targetIdx);

    try {
      const res = await api.submitFeedback(currentCid, targetIdx, { rating: nextRating });
      feedbackInFlightByTurn.delete(targetIdx);
      if (epochAtStart !== conversationEpoch || destroyed) {
        return { ok: false, rating: prevRating, rolledBack: false };
      }
      const serverRating =
        res && VALID_FEEDBACK_RATINGS.includes(String(res.rating ?? "").toLowerCase())
          ? String(res.rating).toLowerCase()
          : nextRating;
      turns[arrIdx].feedbackState = serverRating;
      rerenderSingleTurn(targetIdx);
      emitTurnsChange("feedback");
      overlays?.toast?.(
        serverRating === "none"
          ? UI_COPY.streaming.feedbackReverted
          : UI_COPY.streaming.thanksFeedback,
        { type: "success" },
      );
      return { ok: true, rating: serverRating, rolledBack: false };
    } catch (err) {
      feedbackInFlightByTurn.delete(targetIdx);
      if (epochAtStart !== conversationEpoch || destroyed) {
        return { ok: false, rating: prevRating, rolledBack: false, error: err };
      }
      turns = cloneTurnsSnapshot(snapshot);
      renderAllTurns();
      emitTurnsChange("rollback");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, rating: prevRating, rolledBack: true, error: err };
    }
  }

  /**
   * Share the conversation (internal_link / upstream_public), copy the link and toast "Link copied"; roll back the dialog state on failure.
   */
  async function executeShare(mode) {
    const normalizedMode = String(mode ?? "").trim().toLowerCase();
    if (!VALID_SHARE_MODES.includes(normalizedMode)) {
      return {
        ok: false,
        url: "",
        mode: normalizedMode,
        copied: false,
        rolledBack: false,
        error: new RangeError(`Invalid share mode: ${mode}`),
      };
    }
    if (destroyed || isTemporary) {
      return {
        ok: false,
        url: "",
        mode: normalizedMode,
        copied: false,
        rolledBack: false,
        error: new Error("SHARE_UNAVAILABLE"),
      };
    }
    if (shareInFlight) {
      return {
        ok: false,
        url: "",
        mode: normalizedMode,
        copied: false,
        rolledBack: false,
        error: new Error("SHARE_IN_FLIGHT"),
      };
    }

    const epochAtStart = conversationEpoch;
    const prevModalSnapshot = shareModalState
      ? {
          lastUrl: shareModalState.lastUrl,
          lastMode: shareModalState.lastMode,
          lastError: shareModalState.lastError || "",
        }
      : null;

    shareInFlight = true;
    if (shareModalState) {
      shareModalState.pendingMode = normalizedMode;
      shareModalState.lastError = "";
    }
    renderShareModalBody();

    try {
      const res = await api.shareConversation(currentCid, { mode: normalizedMode });
      shareInFlight = false;
      if (shareModalState) shareModalState.pendingMode = "";
      if (epochAtStart !== conversationEpoch || destroyed) {
        return { ok: false, url: "", mode: normalizedMode, copied: false, rolledBack: false };
      }

      const rawUrl = String(res?.url ?? res?.shareUrl ?? res?.link ?? "").trim();
      const url = isSafeHref(rawUrl) ? rawUrl : "";
      if (!url) {
        throw new Error("INVALID_SHARE_URL");
      }

      let copied = false;
      try {
        await copyFn(url);
        copied = true;
      } catch {
        copied = false;
      }

      if (shareModalState) {
        shareModalState.lastUrl = url;
        shareModalState.lastMode = normalizedMode;
        shareModalState.lastError = "";
        renderShareModalBody();
      }
      if (copied) {
        overlays?.toast?.(UI_COPY.streaming.linkCopied, { type: "success" });
      } else {
        overlays?.toast?.("Share link created, but automatic copying failed. Please copy it manually in the dialog", { type: "warning" });
      }
      return { ok: true, url, mode: normalizedMode, copied, rolledBack: false };
    } catch (err) {
      shareInFlight = false;
      if (shareModalState) shareModalState.pendingMode = "";
      if (epochAtStart !== conversationEpoch || destroyed) {
        return { ok: false, url: "", mode: normalizedMode, copied: false, rolledBack: false, error: err };
      }
      const serverMsg = String(err?.userMessage || err?.message || "").trim();
      const errMsg =
        serverMsg && serverMsg !== "INVALID_SHARE_URL"
          ? serverMsg
          : UI_COPY.feedback.actionRollback;
      if (shareModalState && prevModalSnapshot) {
        shareModalState.lastUrl = prevModalSnapshot.lastUrl;
        shareModalState.lastMode = prevModalSnapshot.lastMode;
        shareModalState.lastError = errMsg;
        renderShareModalBody();
      }
      overlays?.toast?.(errMsg, { type: "error" });
      return { ok: false, url: "", mode: normalizedMode, copied: false, rolledBack: true, error: err };
    }
  }

  /**
   * Deep Research plan approval (start / edit / cancel): sync to upstream in real time, roll back atomically to the pre-approval snapshot on failure.
   */
  async function approveResearch(turnIndex, { action = "start", editedPlan = undefined } = {}) {
    const normalizedAction = String(action ?? "").trim().toLowerCase();
    if (!VALID_RESEARCH_ACTIONS.includes(normalizedAction)) {
      return {
        ok: false,
        rolledBack: false,
        error: new RangeError(`Invalid research approval action: ${action}`),
      };
    }
    if (destroyed || activeTurnMutation) {
      return { ok: false, rolledBack: false, error: new Error("TURN_MUTATION_BUSY") };
    }
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "model") {
      return { ok: false, rolledBack: false, error: new Error("MODEL_TURN_NOT_FOUND") };
    }

    const snapshot = cloneTurnsSnapshot(turns);
    const targetIdx = turns[arrIdx].turnIndex;

    return runTurnSseMutation({
      kind: "research",
      targetTurnIndex: targetIdx,
      snapshot,
      changeReason: "research",
      prepareOptimisticTurns: () => {
        const currentPlan = turns[arrIdx].deepResearchPlan
          ? {
              ...turns[arrIdx].deepResearchPlan,
              steps: [...turns[arrIdx].deepResearchPlan.steps],
            }
          : {
              status: "pending_approval",
              title: RENDER_EXTENDED_COPY.researchPlanTitle,
              steps: [],
              sourcesCount: 0,
            };

        if (normalizedAction === "cancel") {
          currentPlan.status = "cancelled";
        } else {
          currentPlan.status = "running";
          if (normalizedAction === "edit" && Array.isArray(editedPlan?.steps)) {
            currentPlan.steps = [...editedPlan.steps];
          }
        }
        turns[arrIdx].deepResearchPlan = currentPlan;
        turns[arrIdx].isStreaming = normalizedAction !== "cancel";
      },
      invokeApi: (requestId, streamOpts) =>
        api.approveResearchPlan(
          currentCid,
          { requestId, action: normalizedAction, editedPlan },
          streamOpts,
        ),
    });
  }

  /**
   * Safe command-execution confirmation (allow / deny): sync the upstream confirmation-card action, supporting in-place refresh or appending a new model turn; roll back atomically on failure.
   */
  async function confirmAction(turnIndex, decision = "allow") {
    const normalizedDecision = String(decision ?? "").trim().toLowerCase();
    if (!VALID_ACTION_DECISIONS.includes(normalizedDecision)) {
      return {
        ok: false,
        rolledBack: false,
        error: new RangeError(`Invalid command confirmation action: ${decision}`),
      };
    }
    if (destroyed || activeTurnMutation || typeof api?.confirmTurnAction !== "function") {
      return { ok: false, rolledBack: false, error: new Error("TURN_MUTATION_BUSY") };
    }
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "model") {
      return { ok: false, rolledBack: false, error: new Error("MODEL_TURN_NOT_FOUND") };
    }

    const snapshot = cloneTurnsSnapshot(turns);
    const targetIdx = turns[arrIdx].turnIndex;
    const resolvedStatus = normalizedDecision === "allow" ? "allowed" : "denied";

    return runTurnSseMutation({
      kind: "confirm_action",
      targetTurnIndex: targetIdx,
      snapshot,
      changeReason: "confirm_action",
      prepareOptimisticTurns: () => {
        if (turns[arrIdx].actionConfirmation) {
          turns[arrIdx].actionConfirmation = {
            ...turns[arrIdx].actionConfirmation,
            status: "executing",
          };
        }
        turns[arrIdx].isStreaming = true;
      },
      onDoneCustom: (doneData) => {
        const curIdx = resolveTurnArrayIndex(targetIdx);
        if (doneData?.appendedNewTurn && doneData?.turn) {
          if (curIdx >= 0) {
            turns[curIdx].isStreaming = false;
            turns[curIdx].thinking.isThinking = false;
            if (turns[curIdx].actionConfirmation) {
              turns[curIdx].actionConfirmation = {
                ...turns[curIdx].actionConfirmation,
                status: resolvedStatus,
              };
            }
          }
          const nextTurnIdx =
            turns.length > 0 ? Math.max(...turns.map((t) => t.turnIndex)) + 1 : 0;
          const appended = cloneTurnSnapshot(
            {
              ...doneData.turn,
              turnIndex: nextTurnIdx,
            },
            nextTurnIdx,
          );
          appended.isStreaming = false;
          appended.thinking.isThinking = false;
          turns.push(appended);
          return;
        }
        if (curIdx >= 0) {
          turns[curIdx] = applyTurnSseDelta(turns[curIdx], "done", doneData || {});
          if (turns[curIdx].actionConfirmation && turns[curIdx].actionConfirmation.status === "executing") {
            turns[curIdx].actionConfirmation = {
              ...turns[curIdx].actionConfirmation,
              status: resolvedStatus,
            };
          }
        }
      },
      invokeApi: (requestId, streamOpts) =>
        api.confirmTurnAction(
          currentCid,
          targetIdx,
          { requestId, decision: normalizedDecision },
          streamOpts,
        ),
    });
  }

  /**
   * Generic interactive confirmation / extension authorization / dialog button passthrough click (e.g. Google Drive "Connect" / "No thanks", clarification options, permission approvals).
   */
  async function triggerInteractiveAction(turnIndex, actionPayload = {}) {
    if (destroyed || activeTurnMutation || typeof api?.triggerInteractiveCardAction !== "function") {
      return { ok: false, rolledBack: false, error: new Error("TURN_MUTATION_BUSY") };
    }
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0 || turns[arrIdx].role !== "model") {
      return { ok: false, rolledBack: false, error: new Error("MODEL_TURN_NOT_FOUND") };
    }
    const snapshot = cloneTurnsSnapshot(turns);
    const targetIdx = turns[arrIdx].turnIndex;
    const cardId = String(actionPayload.cardId ?? "").trim();
    const cardTitle = String(actionPayload.cardTitle ?? "").trim();
    const cardKind = String(actionPayload.cardKind ?? "").trim().toLowerCase();
    const actionLabel = String(actionPayload.actionLabel ?? "").trim();
    const actionIndex = Number.isInteger(Number(actionPayload.actionIndex)) ? Number(actionPayload.actionIndex) : -1;
    const elicitationAction = String(actionPayload.elicitationAction ?? "").trim().toLowerCase();
    const elicitationAnswers = Array.isArray(actionPayload.elicitationAnswers) ? actionPayload.elicitationAnswers : null;
    const inputValues = actionPayload.inputValues && typeof actionPayload.inputValues === "object" ? actionPayload.inputValues : null;

    const isAppendingSubmit = elicitationAction === "submit" || cardKind === "follow_up";
    const baseMaxTurnIdx = turns.length > 0 ? Math.max(...turns.map((t) => t.turnIndex)) : targetIdx;
    const optimisticUserTurnIdx = isAppendingSubmit ? baseMaxTurnIdx + 1 : -1;
    const streamTargetTurnIdx = isAppendingSubmit ? baseMaxTurnIdx + 2 : targetIdx;

    return runTurnSseMutation({
      kind: "interactive_action",
      targetTurnIndex: streamTargetTurnIdx,
      snapshot,
      changeReason: "interactive_action",
      prepareOptimisticTurns: () => {
        if (Array.isArray(turns[arrIdx].interactiveCards)) {
          turns[arrIdx].interactiveCards = turns[arrIdx].interactiveCards.map((c) =>
            (!cardId || c.cardId === cardId)
              ? { ...c, status: "executing", selectedLabel: actionLabel }
              : c,
          );
        }
        if (isAppendingSubmit) {
          turns[arrIdx].isStreaming = false;
          turns[arrIdx].waitingForUser = null;
          if (turns[arrIdx].goalStatus?.status === "waiting") {
            turns[arrIdx].goalStatus = null;
          }
          const optUserSummary =
            elicitationAction === "submit" && Array.isArray(elicitationAnswers)
              ? actionLabel || "Selection submitted"
              : actionLabel || "Continue";
          turns.push(
            cloneTurnSnapshot(
              {
                turnIndex: optimisticUserTurnIdx,
                role: "user",
                markdown: optUserSummary,
                isStreaming: false,
              },
              optimisticUserTurnIdx,
            ),
          );
          turns.push(
            cloneTurnSnapshot(
              {
                turnIndex: streamTargetTurnIdx,
                role: "model",
                markdown: "",
                thinking: {
                  title: cardKind === "follow_up" ? "Thinking…" : "Continuing the task…",
                  text: "",
                  steps: [],
                  durationSec: 0,
                  isThinking: true,
                },
                isStreaming: true,
              },
              streamTargetTurnIdx,
            ),
          );
        } else {
          turns[arrIdx].isStreaming = elicitationAction !== "dismiss";
        }
      },
      onDoneCustom: (doneData) => {
        const curIdx = resolveTurnArrayIndex(targetIdx);
        if (doneData?.dismissed) {
          if (curIdx >= 0) {
            turns[curIdx].isStreaming = false;
            turns[curIdx].thinking.isThinking = false;
            turns[curIdx].waitingForUser = null;
            if (turns[curIdx].goalStatus?.status === "waiting") {
              turns[curIdx].goalStatus = null;
            }
            if (Array.isArray(turns[curIdx].interactiveCards)) {
              turns[curIdx].interactiveCards = turns[curIdx].interactiveCards.map((c) =>
                (!cardId || c.cardId === cardId)
                  ? { ...c, status: "resolved", selectedLabel: "Dismissed" }
                  : c,
              );
            }
          }
          return;
        }
        if (isAppendingSubmit) {
          if (curIdx >= 0) {
            turns[curIdx].isStreaming = false;
            turns[curIdx].thinking.isThinking = false;
            turns[curIdx].waitingForUser = null;
            if (turns[curIdx].goalStatus?.status === "waiting") {
              turns[curIdx].goalStatus = null;
            }
            if (Array.isArray(turns[curIdx].interactiveCards)) {
              turns[curIdx].interactiveCards = turns[curIdx].interactiveCards.map((c) =>
                (!cardId || c.cardId === cardId)
                  ? { ...c, status: "resolved", selectedLabel: actionLabel || doneData?.actionLabel || "Submitted" }
                  : c,
              );
            }
          }
          const optUserPos = resolveTurnArrayIndex(optimisticUserTurnIdx);
          if (
            optUserPos >= 0 &&
            doneData?.submittedUserTurn &&
            typeof doneData.submittedUserTurn === "object" &&
            String(doneData.submittedUserTurn.markdown || "").trim()
          ) {
            turns[optUserPos] = cloneTurnSnapshot(
              {
                ...doneData.submittedUserTurn,
                role: "user",
                turnIndex: optimisticUserTurnIdx,
              },
              optimisticUserTurnIdx,
            );
            turns[optUserPos].isStreaming = false;
          }
          const streamPos = resolveTurnArrayIndex(streamTargetTurnIdx);
          if (streamPos >= 0) {
            if (doneData?.turn && typeof doneData.turn === "object") {
              turns[streamPos] = cloneTurnSnapshot(
                {
                  ...doneData.turn,
                  turnIndex: streamTargetTurnIdx,
                },
                streamTargetTurnIdx,
              );
            }
            turns[streamPos].isStreaming = false;
            turns[streamPos].thinking.isThinking = false;
            turns[streamPos].stopped = Boolean(doneData?.stopped);
          }
          return;
        }
        if (doneData?.appendedNewTurn && doneData?.turn) {
          if (curIdx >= 0) {
            const origSnap = snapshot[arrIdx] ? cloneTurnSnapshot(snapshot[arrIdx], targetIdx) : turns[curIdx];
            origSnap.isStreaming = false;
            origSnap.thinking.isThinking = false;
            origSnap.waitingForUser = null;
            if (origSnap.goalStatus?.status === "waiting") {
              origSnap.goalStatus = null;
            }
            if (Array.isArray(origSnap.interactiveCards)) {
              origSnap.interactiveCards = origSnap.interactiveCards.map((c) =>
                (!cardId || c.cardId === cardId)
                  ? { ...c, status: "resolved", selectedLabel: actionLabel || doneData.actionLabel || "Submitted" }
                  : c,
              );
            }
            turns[curIdx] = origSnap;
          }
          let nextTurnIdx =
            turns.length > 0 ? Math.max(...turns.map((t) => t.turnIndex)) + 1 : 0;
          if (doneData?.submittedUserTurn && typeof doneData.submittedUserTurn === "object" && String(doneData.submittedUserTurn.markdown || "").trim()) {
            const userTurn = cloneTurnSnapshot(
              {
                ...doneData.submittedUserTurn,
                role: "user",
                turnIndex: nextTurnIdx,
              },
              nextTurnIdx,
            );
            userTurn.isStreaming = false;
            turns.push(userTurn);
            nextTurnIdx += 1;
          }
          const appended = cloneTurnSnapshot(
            {
              ...doneData.turn,
              turnIndex: nextTurnIdx,
            },
            nextTurnIdx,
          );
          appended.isStreaming = false;
          appended.thinking.isThinking = false;
          turns.push(appended);
          return;
        }
        if (curIdx >= 0) {
          turns[curIdx] = applyTurnSseDelta(turns[curIdx], "done", doneData || {});
          if (Array.isArray(turns[curIdx].interactiveCards)) {
            turns[curIdx].interactiveCards = turns[curIdx].interactiveCards.map((c) =>
              c.status === "executing"
                ? { ...c, status: "resolved", selectedLabel: actionLabel }
                : c,
            );
          }
        }
      },
      invokeApi: (requestId, streamOpts) =>
        api.triggerInteractiveCardAction(
          currentCid,
          targetIdx,
          {
            requestId,
            cardId,
            cardTitle,
            cardKind,
            actionIndex,
            actionLabel,
            elicitationAction,
            elicitationAnswers,
            inputValues,
          },
          streamOpts,
        ),
    });
  }

  /**
   * Raise a Canvas chip: triggered strictly through the constructor-injected onOpenCanvas callback; never import M10 directly.
   */
  function openCanvasChip(turnIndex, canvasId) {
    if (destroyed) return false;
    const arrIdx = resolveTurnArrayIndex(turnIndex);
    if (arrIdx < 0) return false;
    const turn = turns[arrIdx];
    const targetId = String(canvasId ?? "").trim();
    const canvas = turn.canvases.find((c) => c.canvasId === targetId) || turn.canvases[0] || null;
    if (!canvas) return false;
    if (typeof onOpenCanvas === "function") {
      onOpenCanvas(
        { ...canvas },
        {
          cid: currentCid,
          turnIndex: turn.turnIndex,
          turn: cloneTurnSnapshot(turn),
        },
      );
      return true;
    }
    return false;
  }

  function getTurns() {
    return cloneTurnsSnapshot(turns);
  }

  function getState() {
    return Object.freeze({
      cid: currentCid,
      isTemporary,
      turnsCount: turns.length,
      editingTurnIndex,
      activeMutationKind: activeTurnMutation?.kind ?? null,
      activeTtsTurnKey: tts.getActiveTurnKey(),
      modifyMenuOpen: Boolean(modifyPopoverState),
      moreMenuOpen: Boolean(moreActionsPopoverState),
      shareModalOpen: Boolean(shareModalState),
      activeThinkingTimersCount: thinkingTimers.size,
      destroyed,
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    conversationEpoch += 1;
    abortActiveTurnMutation();
    tts.destroy();
    closeMoreActionsMenu();
    closeModifyMenu();
    closeShareModal();
    clearAllThinkingTimers();
    attachmentReadyClearTimer.cancelAll();
    cleanupAllTurnRecords();
    feedbackInFlightByTurn.clear();
    draftInFlightByTurn.clear();
    shareInFlight = false;
    clearElement(rootListEl);
    rootListEl?.remove?.();
  }

  if (mountEl) {
    mount(mountEl);
  } else {
    renderAllTurns();
  }

  return {
    element: rootListEl,
    mount,
    setConversation,
    setTurns,
    updateTurn,
    applyStreamEvent,
    getTurns,
    getState,
    openUserEdit,
    cancelUserEdit,
    submitUserEdit,
    copyTurnMarkdown,
    toggleReadAloud,
    regenerateTurn,
    switchDraft,
    openMoreActionsMenu,
    closeMoreActionsMenu,
    openModifyMenu,
    closeModifyMenu,
    modifyTurn,
    toggleFeedback,
    openShareModal,
    closeShareModal,
    executeShare,
    approveResearch,
    confirmAction,
    triggerInteractiveAction,
    abortActiveMutation: abortActiveTurnMutation,
    openCanvasChip,
    destroy,
  };
}
