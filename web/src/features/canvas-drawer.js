/**
 * Desktop split-view and mobile drawer canvas workspace (M10 Frontend-Canvas).
 * - Strictly decoupled: never imports the document-rendering module directly; non-interactive document preview is injected entirely via the renderMarkdown constructor callback.
 * - Integrates with M07 app-store / draft-store / overlay-manager / api-client:
 *   2) Seamless 'Live preview' / 'Source code' switching, inline editing, Undo/Redo, full-screen expand, and a draggable desktop split;
 *   3) Non-temporary chats auto-stash uncommitted edits per cid in sessionStorage (header shows 'Uncommitted changes stashed' and one-click 'Discard unsynced changes' rollback); temporary chats are never persisted;
 *   4) 'Sync changes to chat' streams back upstream via POST SSE, strictly validating the { userId, cid, requestId } triple against cross-talk, with atomic rollback on failure that keeps the user draft;
 *   5) Exports in four formats (Markdown / HTML / source / document); closing the drawer is never blocked and uses zero native dialogs.
 */

import { UI_COPY } from "../core/ui-copy.js";
import { saveBase64ViaAndroidBridge } from "../core/android-download-bridge.js";
import { appStore } from "../core/app-store.js";
import { draftStore, isTemporaryChatId } from "../core/draft-store.js";
import { OVERLAY_TYPES, overlayManager } from "../core/overlay-manager.js";
import { apiClient, generateRequestId, translateError } from "../core/api-client.js";
import { Icons } from "../icons.js";
import { createGenUiSandbox, isSandboxPreviewable } from "./genui-sandbox.js";

export const CANVAS_MODES = Object.freeze(["preview", "code"]);

export const CANVAS_EXPORT_FORMATS = Object.freeze([
  "markdown",
  "html",
  "source",
  "document",
]);

export const CANVAS_RESIZE_LIMITS = Object.freeze({
  minWidthPx: 360,
  maxRatio: 0.72,
  defaultRatio: 0.5,
  mobileBreakpointPx: 960,
});

export const CANVAS_OVERLAY_ID = "gem-canvas-drawer";
export const CANVAS_EXPORT_POPOVER_ID = "gem-canvas-export-popover";

const MAX_UNDO_HISTORY = 100;
const EXPORT_FORMAT_SET = new Set(CANVAS_EXPORT_FORMATS);

const LANG_EXTENSION_MAP = Object.freeze({
  javascript: ".js",
  js: ".js",
  mjs: ".mjs",
  cjs: ".cjs",
  typescript: ".ts",
  ts: ".ts",
  jsx: ".jsx",
  react: ".jsx",
  tsx: ".tsx",
  python: ".py",
  py: ".py",
  html: ".html",
  htm: ".html",
  svg: ".svg",
  css: ".css",
  scss: ".scss",
  less: ".less",
  json: ".json",
  markdown: ".md",
  md: ".md",
  sql: ".sql",
  bash: ".sh",
  sh: ".sh",
  shell: ".sh",
  yaml: ".yml",
  yml: ".yml",
  xml: ".xml",
  go: ".go",
  rust: ".rs",
  rs: ".rs",
  java: ".java",
  c: ".c",
  cpp: ".cpp",
  "c++": ".cpp",
  csharp: ".cs",
  cs: ".cs",
  php: ".php",
  ruby: ".rb",
  rb: ".rb",
  swift: ".swift",
  kotlin: ".kt",
  txt: ".txt",
});

const KIND_EXTENSION_MAP = Object.freeze({
  html: ".html",
  svg: ".svg",
  react: ".jsx",
  chart: ".js",
  document: ".md",
  code: ".txt",
  chip: ".txt",
});

const EXPORT_MENU_OPTIONS = Object.freeze([
  { format: "markdown", label: "Export Markdown (.md)" },
  { format: "html", label: "Export HTML (.html)" },
  { format: "source", label: "Export source code" },
  { format: "document", label: "Export document (.doc)" },
]);

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function generateCanvasFallbackId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `canvas_${globalThis.crypto.randomUUID().slice(0, 12)}`;
  }
  return `canvas_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function resolveMarkdownHtml(renderMarkdown, content, { kind = "document", language = "" } = {}) {
  if (typeof renderMarkdown !== "function") return null;
  const text = String(content ?? "");
  let input = text;
  const normKind = String(kind ?? "").trim().toLowerCase();
  const normLang = String(language ?? "").trim().toLowerCase();
  if (normKind === "code" && normLang !== "markdown" && normLang !== "md") {
    const longestFence = (text.match(/`{3,}/g) || []).reduce((m, s) => Math.max(m, s.length), 2);
    const fence = "`".repeat(longestFence + 1);
    input = `${fence}${normLang}\n${text}\n${fence}`;
  }
  try {
    const result = renderMarkdown(input);
    if (typeof result === "string") return result;
    if (result && typeof result === "object" && typeof result.html === "string") {
      return result.html;
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveCanvasFileExtension({ format = "source", language = "", kind = "" } = {}) {
  const normFormat = String(format ?? "source").trim().toLowerCase();
  if (normFormat === "markdown") return ".md";
  if (normFormat === "html") return ".html";
  if (normFormat === "document") return ".doc";

  const normLang = String(language ?? "").trim().toLowerCase();
  if (normLang && Object.prototype.hasOwnProperty.call(LANG_EXTENSION_MAP, normLang)) {
    return LANG_EXTENSION_MAP[normLang];
  }
  const normKind = String(kind ?? "").trim().toLowerCase();
  if (normKind && Object.prototype.hasOwnProperty.call(KIND_EXTENSION_MAP, normKind)) {
    return KIND_EXTENSION_MAP[normKind];
  }
  return ".txt";
}

export function sanitizeExportFilename(title = "Canvas", ext = ".txt") {
  const normalizedExt = String(ext || ".txt").trim().startsWith(".")
    ? String(ext || ".txt").trim().toLowerCase()
    : `.${String(ext || "txt").trim().toLowerCase()}`;

  let raw = String(title ?? "").trim();
  if (raw.toLowerCase().endsWith(normalizedExt)) {
    raw = raw.slice(0, -normalizedExt.length);
  }

  let stem = raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "");

  if (!stem) {
    stem = "canvas";
  }
  if (stem.length > 80) {
    stem = stem.slice(0, 80).replace(/[._-]+$/, "") || "canvas";
  }
  return `${stem}${normalizedExt}`;
}

export function buildExportArtifact({
  format = "markdown",
  title = "Canvas",
  language = "",
  kind = "document",
  content = "",
  renderedHtml = "",
} = {}) {
  const normFormat = String(format ?? "").trim().toLowerCase();
  if (!EXPORT_FORMAT_SET.has(normFormat)) {
    throw new RangeError(`Unsupported canvas export format: ${String(format ?? "")}`);
  }

  const rawContent = String(content ?? "");
  const safeTitle = String(title ?? "").trim() || "Canvas";
  const normKind = String(kind ?? "document").trim().toLowerCase();
  const normLang = String(language ?? "").trim().toLowerCase();
  const ext = resolveCanvasFileExtension({ format: normFormat, language: normLang, kind: normKind });
  const filename = sanitizeExportFilename(safeTitle, ext);

  if (normFormat === "markdown") {
    let mdBody = rawContent;
    if (normKind !== "document" && normLang !== "markdown" && normLang !== "md") {
      const maxTicks = (rawContent.match(/`{3,}/g) || []).reduce((m, s) => Math.max(m, s.length), 2);
      const fence = "`".repeat(maxTicks + 1);
      const langTag = normLang || (normKind === "html" || normKind === "svg" ? normKind : "");
      mdBody = `# ${safeTitle}\n\n${fence}${langTag}\n${rawContent}\n${fence}\n`;
    }
    return {
      filename,
      mimeType: "text/markdown;charset=utf-8",
      content: mdBody,
      format: "markdown",
    };
  }

  if (normFormat === "source") {
    let mimeType = "text/plain;charset=utf-8";
    if (normKind === "html" || normLang === "html" || normLang === "htm") {
      mimeType = "text/html;charset=utf-8";
    } else if (normKind === "svg" || normLang === "svg") {
      mimeType = "image/svg+xml;charset=utf-8";
    } else if (normLang === "json") {
      mimeType = "application/json;charset=utf-8";
    }
    return {
      filename,
      mimeType,
      content: rawContent,
      format: "source",
    };
  }

  if (normFormat === "html") {
    if (normKind === "html" && /<(?:!doctype|html)\b/i.test(rawContent)) {
      return {
        filename,
        mimeType: "text/html;charset=utf-8",
        content: rawContent,
        format: "html",
      };
    }
    const bodyHtml = renderedHtml
      ? String(renderedHtml)
      : normKind === "svg" && /<svg\b/i.test(rawContent)
        ? rawContent
        : `<pre><code>${escapeHtml(rawContent)}</code></pre>`;
    const htmlDoc = [
      "<!DOCTYPE html>",
      '<html lang="en">',
      "<head>",
      '<meta charset="UTF-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
      `<title>${escapeHtml(safeTitle)}</title>`,
      "<style>body{margin:0;padding:32px;max-width:860px;margin-inline:auto;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;line-height:1.7;color:#1f1f1f;background:#ffffff;}pre{background:#141414;color:#ffffff;padding:16px;border-radius:12px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;}</style>",
      "</head>",
      "<body>",
      bodyHtml,
      "</body>",
      "</html>",
    ].join("\n");
    return {
      filename,
      mimeType: "text/html;charset=utf-8",
      content: htmlDoc,
      format: "html",
    };
  }

  // document format: build a UTF-8 document envelope compatible with Word / WPS / printing
  const docInnerHtml = renderedHtml
    ? String(renderedHtml)
    : `<article><h1>${escapeHtml(safeTitle)}</h1><pre style="white-space:pre-wrap;font-family:inherit;">${escapeHtml(rawContent)}</pre></article>`;

  const wordDoc = [
    "<!DOCTYPE html>",
    '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" lang="en">',
    "<head>",
    '<meta charset="UTF-8">',
    `<title>${escapeHtml(safeTitle)}</title>`,
    "<style>body{font-family:'PingFang SC','Microsoft YaHei',Arial,sans-serif;font-size:11pt;line-height:1.65;color:#1f1f1f;}pre{background:#f5f6f8;padding:12px;border-radius:6px;white-space:pre-wrap;font-family:Consolas,monospace;font-size:9.5pt;}</style>",
    "</head>",
    "<body>",
    docInnerHtml,
    "</body>",
    "</html>",
  ].join("\n");

  return {
    filename,
    mimeType: "application/msword;charset=utf-8",
    content: wordDoc,
    format: "document",
  };
}

export function normalizeCanvasPayload(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const canvasId = String(src.canvasId ?? src.id ?? "").trim() || generateCanvasFallbackId();
  const title = String(src.title ?? "").trim() || "Canvas";
  const language = String(src.language ?? "").trim().toLowerCase();
  const kind = String(src.kind ?? "document").trim().toLowerCase() || "document";
  const content = String(src.content ?? "");
  const upstreamContent =
    src.upstreamContent !== undefined ? String(src.upstreamContent ?? "") : content;
  const isInteractive =
    src.isInteractive !== undefined
      ? Boolean(src.isInteractive)
      : isSandboxPreviewable({ kind, language, content, isInteractive: false });
  const openable = src.openable !== undefined ? Boolean(src.openable) : true;
  const mode = src.mode === "code" ? "code" : "preview";

  return {
    canvasId,
    title,
    language,
    kind,
    content,
    upstreamContent,
    isInteractive,
    openable,
    mode,
  };
}

function clampSplitRatio(ratio) {
  const n = Number(ratio);
  if (!Number.isFinite(n)) return CANVAS_RESIZE_LIMITS.defaultRatio;
  return Math.min(CANVAS_RESIZE_LIMITS.maxRatio, Math.max(0.28, Math.round(n * 1000) / 1000));
}

function encodeUtf8ToBase64(text) {
  const str = String(text ?? "");
  if (typeof TextEncoder === "function" && typeof btoa === "function") {
    const bytes = new TextEncoder().encode(str);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }
  if (typeof Buffer !== "undefined") {
    return Buffer.from(str, "utf8").toString("base64");
  }
  return "";
}

async function defaultTriggerDownload({ filename, mimeType, content, downloadUrl, doc, win = globalThis.window ?? null }) {
  if (!downloadUrl) {
    const androidBridge = win?.__geminiAndroidDownload ?? globalThis.window?.__geminiAndroidDownload ?? null;
    if (
      androidBridge &&
      (typeof androidBridge.saveBase64FileAsync === "function" ||
        typeof androidBridge.saveBase64File === "function")
    ) {
      const b64 = encodeUtf8ToBase64(String(content ?? ""));
      if (!b64) {
        throw new Error("Export content is empty");
      }
      // Group3-#12: STRICTLY await verified disk write from Android native layer before declaring saved!
      return await saveBase64ViaAndroidBridge(androidBridge, {
        filename: String(filename || "canvas.txt"),
        mimeType: String(mimeType || "application/octet-stream"),
        base64: b64,
        win: win ?? globalThis.window ?? null,
      });
    }
  }
  if (!doc || typeof doc.createElement !== "function") return false;
  let objectUrl = "";
  try {
    const a = doc.createElement("a");
    if (downloadUrl) {
      a.href = String(downloadUrl);
    } else if (typeof Blob === "function" && globalThis.URL && typeof globalThis.URL.createObjectURL === "function") {
      const blob = new Blob([String(content ?? "")], { type: mimeType || "application/octet-stream" });
      objectUrl = globalThis.URL.createObjectURL(blob);
      a.href = objectUrl;
    } else {
      return false;
    }
    a.download = String(filename || "canvas.txt");
    a.rel = "noopener";
    a.style.display = "none";
    doc.body?.appendChild?.(a);
    a.click?.();
    a.remove?.();
    return true;
  } catch {
    return false;
  } finally {
    if (objectUrl && globalThis.URL && typeof globalThis.URL.revokeObjectURL === "function") {
      try {
        globalThis.URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore URL release errors
      }
    }
  }
}

async function defaultCopyToClipboard(text, { doc, win } = {}) {
  const value = String(text ?? "");
  try {
    const nav = win?.navigator ?? globalThis.navigator;
    if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
      await nav.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall back to helper-textarea copy
  }
  if (!doc || !doc.body || typeof doc.createElement !== "function") return false;
  try {
    const ta = doc.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;";
    doc.body.appendChild(ta);
    ta.select?.();
    const ok = typeof doc.execCommand === "function" ? Boolean(doc.execCommand("copy")) : false;
    ta.remove?.();
    return ok;
  } catch {
    return false;
  }
}

export function createCanvasDrawer(options = {}) {
  const store = options.store ?? appStore;
  const drafts = options.drafts ?? draftStore;
  const overlays = options.overlays ?? overlayManager;
  const api = options.api ?? apiClient;
  const renderMarkdown = typeof options.renderMarkdown === "function" ? options.renderMarkdown : null;
  const doc = options.doc !== undefined ? options.doc : (globalThis.document ?? null);
  const win = options.win !== undefined ? options.win : (globalThis.window ?? null);
  const draftDebounceMs =
    Number.isFinite(Number(options.draftDebounceMs)) && Number(options.draftDebounceMs) >= 0
      ? Number(options.draftDebounceMs)
      : 200;
  const onSynced = typeof options.onSynced === "function" ? options.onSynced : null;
  const onClose = typeof options.onClose === "function" ? options.onClose : null;
  const triggerDownload =
    typeof options.triggerDownload === "function" ? options.triggerDownload : null;
  const copyToClipboard =
    typeof options.copyToClipboard === "function" ? options.copyToClipboard : null;

  let containerEl = null;
  let splitContainerEl = options.splitContainer ?? null;
  let destroyed = false;

  // Workspace state
  let isOpen = false;
  let activeCid = "";
  let activeTemporary = false;
  let currentCanvasId = "";
  let currentTitle = "";
  let currentLanguage = "";
  let currentKind = "document";
  let currentIsInteractive = false;
  let currentContent = "";
  let currentUpstreamContent = "";
  let currentMode = "preview";
  let currentFullscreen = false;
  let currentDirty = false;
  let splitRatio = CANVAS_RESIZE_LIMITS.defaultRatio;
  let exportMenuOpen = false;
  let loadingUpstream = false;

  // Undo / Redo history stacks
  let undoStack = [];
  let redoStack = [];

  // Async concurrency and debounce handles
  let openEpoch = 0;
  let syncEpoch = 0;
  let syncInFlight = false;
  let activeOpenController = null;
  let activeSyncHandle = null;
  let syncStatusText = "";
  let syncErrorInfo = null;
  let lastSyncInstruction = "";
  let draftTimer = null;
  let lastRenderedSandboxKey = "";

  // Drag state
  let isDraggingResizer = false;
  let dragMoveHandler = null;
  let dragEndHandler = null;

  // DOM references
  const dom = {
    backdropEl: null,
    workbenchEl: null,
    resizerEl: null,
    titleEl: null,
    kindBadgeEl: null,
    previewTabBtn: null,
    codeTabBtn: null,
    undoBtn: null,
    redoBtn: null,
    copyBtn: null,
    syncBtn: null,
    syncBtnLabelEl: null,
    exportWrapEl: null,
    exportBtn: null,
    exportMenuEl: null,
    fullscreenBtn: null,
    closeBtn: null,
    stashBarEl: null,
    stashTextEl: null,
    discardBtn: null,
    syncBarEl: null,
    syncTextEl: null,
    syncAdminDetailEl: null,
    syncRetryBtn: null,
    sandboxStageEl: null,
    docPreviewEl: null,
    editorWrapEl: null,
    editorEl: null,
    emptyEl: null,
  };

  const sandbox = createGenUiSandbox({
    doc,
    win,
    onRequestSourceView: () => {
      if (!destroyed && isOpen) {
        setMode("code");
      }
    },
  });

  function isCurrentTemporary() {
    return Boolean(activeTemporary || isTemporaryChatId(activeCid));
  }

  function clearDraftTimer() {
    if (draftTimer !== null) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
  }

  function flushPendingDraft() {
    clearDraftTimer();
    if (!currentCanvasId) return;
    if (isCurrentTemporary()) {
      return;
    }
    drafts.saveCanvasDraft(
      activeCid,
      {
        canvasId: currentCanvasId,
        title: currentTitle,
        language: currentLanguage,
        kind: currentKind,
        content: currentContent,
        upstreamContent: currentUpstreamContent,
      },
      { isTemporary: false },
    );
  }

  function scheduleDraftStash(immediate = false) {
    clearDraftTimer();
    if (!currentCanvasId || isCurrentTemporary()) return;
    if (immediate || draftDebounceMs <= 0) {
      flushPendingDraft();
      return;
    }
    draftTimer = setTimeout(() => {
      draftTimer = null;
      flushPendingDraft();
    }, draftDebounceMs);
    draftTimer.unref?.();
  }

  function applySplitWidthStyles() {
    const pct = `${Math.round(splitRatio * 1000) / 10}%`;
    if (dom.workbenchEl?.style?.setProperty) {
      dom.workbenchEl.style.setProperty("--gem-canvas-width", pct);
    }
    if (splitContainerEl?.style?.setProperty) {
      splitContainerEl.style.setProperty("--gem-canvas-width", pct);
    }
  }

  function syncSplitContainerClass() {
    if (!splitContainerEl?.classList) return;
    splitContainerEl.classList.toggle("has-canvas", Boolean(isOpen));
  }

  function cleanupDragListeners() {
    isDraggingResizer = false;
    if (dom.workbenchEl?.classList) {
      dom.workbenchEl.classList.remove("is-resizing");
    }
    if (dom.resizerEl?.classList) {
      dom.resizerEl.classList.remove("is-dragging");
    }
    if (win && typeof win.removeEventListener === "function") {
      if (dragMoveHandler) win.removeEventListener("pointermove", dragMoveHandler);
      if (dragEndHandler) {
        win.removeEventListener("pointerup", dragEndHandler);
        win.removeEventListener("pointercancel", dragEndHandler);
        win.removeEventListener("blur", dragEndHandler);
      }
    }
    dragMoveHandler = null;
    dragEndHandler = null;
  }

  function handleResizerPointerDown(ev) {
    if (!isOpen || currentFullscreen || !win) return;
    if (typeof win.innerWidth === "number" && win.innerWidth < CANVAS_RESIZE_LIMITS.mobileBreakpointPx) {
      return;
    }
    ev.preventDefault?.();
    cleanupDragListeners();
    isDraggingResizer = true;
    dom.workbenchEl?.classList?.add("is-resizing");
    dom.resizerEl?.classList?.add("is-dragging");

    dragMoveHandler = (moveEv) => {
      if (!isDraggingResizer) return;
      const clientX = Number(moveEv?.clientX);
      if (!Number.isFinite(clientX)) return;
      const hostRect =
        splitContainerEl && typeof splitContainerEl.getBoundingClientRect === "function"
          ? splitContainerEl.getBoundingClientRect()
          : { right: Number(win.innerWidth) || 1280, width: Number(win.innerWidth) || 1280 };
      const totalWidth = Math.max(hostRect.width || 1, CANVAS_RESIZE_LIMITS.minWidthPx);
      const rawWidthPx = hostRect.right - clientX;
      const maxWidthPx = totalWidth * CANVAS_RESIZE_LIMITS.maxRatio;
      const clampedPx = Math.min(maxWidthPx, Math.max(CANVAS_RESIZE_LIMITS.minWidthPx, rawWidthPx));
      setSplitRatio(clampedPx / totalWidth);
    };

    dragEndHandler = () => {
      cleanupDragListeners();
    };

    win.addEventListener("pointermove", dragMoveHandler);
    win.addEventListener("pointerup", dragEndHandler);
    win.addEventListener("pointercancel", dragEndHandler);
    win.addEventListener("blur", dragEndHandler);
  }

  function buildDom() {
    if (!doc || typeof doc.createElement !== "function" || !containerEl) return;
    if (dom.workbenchEl && dom.workbenchEl.parentNode === containerEl) return;

    const backdrop = doc.createElement("div");
    backdrop.className = "gem-canvas-backdrop";
    backdrop.setAttribute("data-overlay-backdrop", CANVAS_OVERLAY_ID);
    backdrop.hidden = true;
    backdrop.setAttribute("hidden", "");

    const workbench = doc.createElement("aside");
    workbench.className = "gem-canvas-workbench";
    workbench.setAttribute("role", "region");
    workbench.setAttribute("aria-label", UI_COPY.canvasMedia.openCanvas);
    workbench.hidden = true;
    workbench.setAttribute("hidden", "");

    workbench.addEventListener("click", (ev) => {
      if (!exportMenuOpen || !dom.exportWrapEl) return;
      const target = ev?.target;
      if (target && typeof dom.exportWrapEl.contains === "function" && !dom.exportWrapEl.contains(target)) {
        closeExportMenu();
      }
    });

    const resizer = doc.createElement("div");
    resizer.className = "gem-canvas-resizer";
    resizer.setAttribute("role", "separator");
    resizer.setAttribute("aria-orientation", "vertical");
    resizer.setAttribute("aria-label", UI_COPY.canvasMedia.openCanvas);
    resizer.addEventListener("pointerdown", handleResizerPointerDown);
    workbench.appendChild(resizer);

    // Header bar
    const header = doc.createElement("header");
    header.className = "gem-canvas-header";

    const titleGroup = doc.createElement("div");
    titleGroup.className = "gem-canvas-title-group";

    const titleIcon = doc.createElement("span");
    titleIcon.className = "gem-canvas-title-icon";
    titleIcon.setAttribute("aria-hidden", "true");
    titleIcon.innerHTML = Icons.canvas;

    const titleEl = doc.createElement("h2");
    titleEl.className = "gem-canvas-title";

    const kindBadge = doc.createElement("span");
    kindBadge.className = "gem-canvas-kind-badge";

    titleGroup.appendChild(titleIcon);
    titleGroup.appendChild(titleEl);
    titleGroup.appendChild(kindBadge);

    // Two-state segmented switcher (live preview / source code)
    const modeTabs = doc.createElement("div");
    modeTabs.className = "gem-canvas-mode-tabs";
    modeTabs.setAttribute("role", "tablist");

    const previewTabBtn = doc.createElement("button");
    previewTabBtn.type = "button";
    previewTabBtn.className = "gem-canvas-mode-tab";
    previewTabBtn.setAttribute("role", "tab");
    previewTabBtn.setAttribute("data-canvas-mode", "preview");
    previewTabBtn.textContent = UI_COPY.canvasMedia.livePreview;
    previewTabBtn.addEventListener("click", () => setMode("preview"));

    const codeTabBtn = doc.createElement("button");
    codeTabBtn.type = "button";
    codeTabBtn.className = "gem-canvas-mode-tab";
    codeTabBtn.setAttribute("role", "tab");
    codeTabBtn.setAttribute("data-canvas-mode", "code");
    codeTabBtn.textContent = UI_COPY.canvasMedia.sourceCode;
    codeTabBtn.addEventListener("click", () => setMode("code"));

    modeTabs.appendChild(previewTabBtn);
    modeTabs.appendChild(codeTabBtn);

    // Right toolbar
    const toolbar = doc.createElement("div");
    toolbar.className = "gem-canvas-toolbar";

    const undoBtn = doc.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "gem-canvas-icon-btn";
    undoBtn.setAttribute("data-action", "canvas-undo");
    undoBtn.setAttribute("aria-label", "Undo");
    undoBtn.setAttribute("title", "Undo");
    undoBtn.innerHTML = Icons.undo;
    undoBtn.addEventListener("click", () => undo());

    const redoBtn = doc.createElement("button");
    redoBtn.type = "button";
    redoBtn.className = "gem-canvas-icon-btn";
    redoBtn.setAttribute("data-action", "canvas-redo");
    redoBtn.setAttribute("aria-label", "Redo");
    redoBtn.setAttribute("title", "Redo");
    redoBtn.innerHTML = Icons.redoCurve;
    redoBtn.addEventListener("click", () => redo());

    const copyBtn = doc.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "gem-canvas-icon-btn";
    copyBtn.setAttribute("data-action", "canvas-copy");
    copyBtn.setAttribute("aria-label", UI_COPY.streaming.copy);
    copyBtn.setAttribute("title", UI_COPY.streaming.copy);
    copyBtn.innerHTML = Icons.copy;
    copyBtn.addEventListener("click", () => {
      void copyContent();
    });

    // Export button and popup menu
    const exportWrap = doc.createElement("div");
    exportWrap.className = "gem-canvas-export-wrap";

    const exportBtn = doc.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "gem-canvas-icon-btn";
    exportBtn.setAttribute("data-action", "canvas-export-toggle");
    exportBtn.setAttribute("aria-label", UI_COPY.canvasMedia.exportFile);
    exportBtn.setAttribute("title", UI_COPY.canvasMedia.exportFile);
    exportBtn.setAttribute("aria-haspopup", "menu");
    exportBtn.setAttribute("aria-expanded", "false");
    exportBtn.innerHTML = Icons.docExport;
    exportBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      if (exportMenuOpen) {
        closeExportMenu();
      } else {
        openExportMenu();
      }
    });

    const exportMenu = doc.createElement("div");
    exportMenu.className = "gem-canvas-export-menu";
    exportMenu.setAttribute("role", "menu");
    exportMenu.hidden = true;
    exportMenu.setAttribute("hidden", "");

    for (const opt of EXPORT_MENU_OPTIONS) {
      const itemBtn = doc.createElement("button");
      itemBtn.type = "button";
      itemBtn.className = "gem-canvas-export-item";
      itemBtn.setAttribute("role", "menuitem");
      itemBtn.setAttribute("data-export-format", opt.format);
      itemBtn.textContent = opt.label;
      itemBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void exportContent(opt.format, { preferUpstream: true, fallbackToLocalDownload: true });
      });
      exportMenu.appendChild(itemBtn);
    }

    exportWrap.appendChild(exportBtn);
    exportWrap.appendChild(exportMenu);

    // Sync-changes-to-chat button
    const syncBtn = doc.createElement("button");
    syncBtn.type = "button";
    syncBtn.className = "gem-canvas-sync-btn";
    syncBtn.setAttribute("data-action", "canvas-sync");
    const syncIconSpan = doc.createElement("span");
    syncIconSpan.setAttribute("aria-hidden", "true");
    syncIconSpan.innerHTML = Icons.cloudDone;
    const syncBtnLabel = doc.createElement("span");
    syncBtnLabel.textContent = UI_COPY.canvasMedia.syncToChat;
    syncBtn.appendChild(syncIconSpan);
    syncBtn.appendChild(syncBtnLabel);
    syncBtn.addEventListener("click", () => {
      void syncToUpstream();
    });

    const fullscreenBtn = doc.createElement("button");
    fullscreenBtn.type = "button";
    fullscreenBtn.className = "gem-canvas-icon-btn";
    fullscreenBtn.setAttribute("data-action", "canvas-fullscreen");
    fullscreenBtn.setAttribute("aria-label", UI_COPY.canvasMedia.fullscreenView);
    fullscreenBtn.setAttribute("title", UI_COPY.canvasMedia.fullscreenView);
    fullscreenBtn.innerHTML = Icons.openInFull;
    fullscreenBtn.addEventListener("click", () => toggleFullscreen());

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "gem-canvas-icon-btn";
    closeBtn.setAttribute("data-action", "canvas-close");
    closeBtn.setAttribute("aria-label", UI_COPY.canvasMedia.closeCanvas);
    closeBtn.setAttribute("title", UI_COPY.canvasMedia.closeCanvas);
    closeBtn.innerHTML = Icons.close;
    closeBtn.addEventListener("click", () => close({ reason: "button" }));

    toolbar.appendChild(undoBtn);
    toolbar.appendChild(redoBtn);
    toolbar.appendChild(copyBtn);
    toolbar.appendChild(exportWrap);
    toolbar.appendChild(syncBtn);
    toolbar.appendChild(fullscreenBtn);
    toolbar.appendChild(closeBtn);

    header.appendChild(titleGroup);
    header.appendChild(modeTabs);
    header.appendChild(toolbar);
    workbench.appendChild(header);

    // Top uncommitted-changes stash banner
    const stashBar = doc.createElement("div");
    stashBar.className = "gem-canvas-stash-bar";
    stashBar.setAttribute("role", "status");
    stashBar.hidden = true;
    stashBar.setAttribute("hidden", "");

    const stashLabel = doc.createElement("span");
    stashLabel.className = "gem-canvas-stash-label";
    const stashDot = doc.createElement("span");
    stashDot.className = "gem-canvas-stash-dot";
    stashDot.setAttribute("aria-hidden", "true");
    const stashText = doc.createElement("span");
    stashText.textContent = UI_COPY.canvasMedia.unsyncedEditsStashed;
    stashLabel.appendChild(stashDot);
    stashLabel.appendChild(stashText);

    const stashActions = doc.createElement("div");
    stashActions.className = "gem-canvas-stash-actions";
    const discardBtn = doc.createElement("button");
    discardBtn.type = "button";
    discardBtn.className = "gem-canvas-discard-btn";
    discardBtn.setAttribute("data-action", "canvas-discard");
    discardBtn.textContent = UI_COPY.canvasMedia.discardUnsyncedEdits;
    discardBtn.addEventListener("click", () => {
      discardUnsyncedEdits();
    });
    stashActions.appendChild(discardBtn);

    stashBar.appendChild(stashLabel);
    stashBar.appendChild(stashActions);
    workbench.appendChild(stashBar);

    // Sync status / failure rollback bar
    const syncBar = doc.createElement("div");
    syncBar.className = "gem-canvas-sync-bar";
    syncBar.setAttribute("role", "status");
    syncBar.setAttribute("aria-live", "polite");
    syncBar.hidden = true;
    syncBar.setAttribute("hidden", "");

    const syncTextWrap = doc.createElement("div");
    syncTextWrap.className = "gem-canvas-sync-text-wrap";
    const syncText = doc.createElement("span");
    const syncAdminDetail = doc.createElement("span");
    syncAdminDetail.className = "gem-canvas-admin-detail";
    syncAdminDetail.hidden = true;
    syncAdminDetail.setAttribute("hidden", "");
    syncTextWrap.appendChild(syncText);
    syncTextWrap.appendChild(syncAdminDetail);

    const syncActions = doc.createElement("div");
    syncActions.className = "gem-canvas-sync-actions";
    const syncRetryBtn = doc.createElement("button");
    syncRetryBtn.type = "button";
    syncRetryBtn.className = "gem-canvas-retry-btn";
    syncRetryBtn.setAttribute("data-action", "canvas-sync-retry");
    syncRetryBtn.textContent = UI_COPY.feedback.clickToRetry;
    syncRetryBtn.addEventListener("click", () => {
      void syncToUpstream({ instruction: lastSyncInstruction });
    });
    syncActions.appendChild(syncRetryBtn);

    syncBar.appendChild(syncTextWrap);
    syncBar.appendChild(syncActions);
    workbench.appendChild(syncBar);

    // Main content area
    const body = doc.createElement("div");
    body.className = "gem-canvas-body";

    const sandboxStage = doc.createElement("div");
    sandboxStage.className = "gem-sandbox-stage";
    sandboxStage.hidden = true;
    sandboxStage.setAttribute("hidden", "");

    const docPreview = doc.createElement("div");
    docPreview.className = "gem-canvas-doc-preview";
    docPreview.hidden = true;
    docPreview.setAttribute("hidden", "");

    const editorWrap = doc.createElement("div");
    editorWrap.className = "gem-canvas-editor-wrap";
    editorWrap.hidden = true;
    editorWrap.setAttribute("hidden", "");

    const editor = doc.createElement("textarea");
    editor.className = "gem-canvas-editor";
    editor.setAttribute("spellcheck", "false");
    editor.setAttribute("aria-label", UI_COPY.canvasMedia.sourceCode);
    editor.addEventListener("input", () => {
      updateContent(editor.value, { pushHistory: true, immediateStash: false });
    });
    editorWrap.appendChild(editor);

    const emptyEl = doc.createElement("div");
    emptyEl.className = "gem-canvas-empty";
    emptyEl.textContent = UI_COPY.emptyStates.noCanvas;
    emptyEl.hidden = true;
    emptyEl.setAttribute("hidden", "");

    body.appendChild(sandboxStage);
    body.appendChild(docPreview);
    body.appendChild(editorWrap);
    body.appendChild(emptyEl);
    workbench.appendChild(body);

    if (typeof containerEl.replaceChildren === "function") {
      containerEl.replaceChildren(backdrop, workbench);
    } else {
      containerEl.innerHTML = "";
      containerEl.appendChild(backdrop);
      containerEl.appendChild(workbench);
    }

    dom.backdropEl = backdrop;
    dom.workbenchEl = workbench;
    dom.resizerEl = resizer;
    dom.titleEl = titleEl;
    dom.kindBadgeEl = kindBadge;
    dom.previewTabBtn = previewTabBtn;
    dom.codeTabBtn = codeTabBtn;
    dom.undoBtn = undoBtn;
    dom.redoBtn = redoBtn;
    dom.copyBtn = copyBtn;
    dom.syncBtn = syncBtn;
    dom.syncBtnLabelEl = syncBtnLabel;
    dom.exportWrapEl = exportWrap;
    dom.exportBtn = exportBtn;
    dom.exportMenuEl = exportMenu;
    dom.fullscreenBtn = fullscreenBtn;
    dom.closeBtn = closeBtn;
    dom.stashBarEl = stashBar;
    dom.stashTextEl = stashText;
    dom.discardBtn = discardBtn;
    dom.syncBarEl = syncBar;
    dom.syncTextEl = syncText;
    dom.syncAdminDetailEl = syncAdminDetail;
    dom.syncRetryBtn = syncRetryBtn;
    dom.sandboxStageEl = sandboxStage;
    dom.docPreviewEl = docPreview;
    dom.editorWrapEl = editorWrap;
    dom.editorEl = editor;
    dom.emptyEl = emptyEl;

    sandbox.mount(sandboxStage);
    applySplitWidthStyles();
  }

  function setElHidden(el, hidden) {
    if (!el) return;
    el.hidden = Boolean(hidden);
    if (hidden) {
      el.setAttribute?.("hidden", "");
    } else {
      el.removeAttribute?.("hidden");
    }
  }

  function renderHeaderAndBanners() {
    if (!dom.workbenchEl) return;

    setElHidden(dom.backdropEl, !isOpen);
    setElHidden(dom.workbenchEl, !isOpen);
    dom.workbenchEl.classList?.toggle?.("is-fullscreen", Boolean(isOpen && currentFullscreen));

    if (dom.titleEl) {
      dom.titleEl.textContent = currentTitle || "Canvas";
    }
    if (dom.kindBadgeEl) {
      const badgeText = (currentLanguage || currentKind || "document").toUpperCase();
      dom.kindBadgeEl.textContent = badgeText;
    }

    const isPreview = currentMode === "preview";
    dom.previewTabBtn?.classList?.toggle?.("is-active", isPreview);
    dom.previewTabBtn?.setAttribute?.("aria-selected", isPreview ? "true" : "false");
    dom.codeTabBtn?.classList?.toggle?.("is-active", !isPreview);
    dom.codeTabBtn?.setAttribute?.("aria-selected", !isPreview ? "true" : "false");

    if (dom.undoBtn) dom.undoBtn.disabled = undoStack.length === 0 || syncInFlight;
    if (dom.redoBtn) dom.redoBtn.disabled = redoStack.length === 0 || syncInFlight;
    if (dom.syncBtn) {
      dom.syncBtn.disabled = syncInFlight || !isOpen || !activeCid;
    }
    if (dom.syncBtnLabelEl) {
      dom.syncBtnLabelEl.textContent = UI_COPY.canvasMedia.syncToChat;
    }
    if (dom.fullscreenBtn) {
      dom.fullscreenBtn.innerHTML = currentFullscreen ? Icons.closeFullscreen : Icons.openInFull;
      dom.fullscreenBtn.setAttribute("aria-pressed", currentFullscreen ? "true" : "false");
    }
    if (dom.exportBtn) {
      dom.exportBtn.setAttribute("aria-expanded", exportMenuOpen ? "true" : "false");
    }
    setElHidden(dom.exportMenuEl, !exportMenuOpen);

    // Top uncommitted-changes stash bar
    const showStash = isOpen && currentDirty;
    setElHidden(dom.stashBarEl, !showStash);
    if (dom.stashTextEl) {
      dom.stashTextEl.textContent = UI_COPY.canvasMedia.unsyncedEditsStashed;
    }

    // Sync status / error rollback bar
    const showSyncBar = isOpen && (syncInFlight || Boolean(syncErrorInfo));
    setElHidden(dom.syncBarEl, !showSyncBar);
    if (dom.syncBarEl) {
      dom.syncBarEl.classList?.toggle?.("is-error", Boolean(syncErrorInfo && !syncInFlight));
    }
    if (dom.syncTextEl) {
      dom.syncTextEl.textContent = syncInFlight
        ? syncStatusText || UI_COPY.streaming.generatingReply
        : syncErrorInfo?.message || "";
    }
    if (dom.syncAdminDetailEl) {
      const showAdminDetail = Boolean(!syncInFlight && syncErrorInfo?.isAdminDetailVisible && syncErrorInfo?.detail);
      setElHidden(dom.syncAdminDetailEl, !showAdminDetail);
      dom.syncAdminDetailEl.textContent = showAdminDetail ? syncErrorInfo.detail : "";
    }
    setElHidden(dom.syncRetryBtn, syncInFlight || !syncErrorInfo);
  }

  function renderContentView({ forceSandboxReload = false } = {}) {
    if (!isOpen) return;

    const hasContent = currentContent.trim().length > 0;
    const interactive = isSandboxPreviewable({
      kind: currentKind,
      language: currentLanguage,
      content: currentContent,
      isInteractive: currentIsInteractive,
    });

    if (currentMode === "code") {
      setElHidden(dom.sandboxStageEl, true);
      setElHidden(dom.docPreviewEl, true);
      setElHidden(dom.emptyEl, true);
      setElHidden(dom.editorWrapEl, false);
      if (dom.editorEl && dom.editorEl.value !== currentContent) {
        dom.editorEl.value = currentContent;
      }
      return;
    }

    // Live preview state
    setElHidden(dom.editorWrapEl, true);

    if (!hasContent) {
      sandbox.clear();
      lastRenderedSandboxKey = "";
      setElHidden(dom.sandboxStageEl, true);
      setElHidden(dom.docPreviewEl, true);
      setElHidden(dom.emptyEl, false);
      return;
    }

    setElHidden(dom.emptyEl, true);

    if (interactive) {
      setElHidden(dom.docPreviewEl, true);
      setElHidden(dom.sandboxStageEl, false);
      const theme = store.getState()?.resolvedTheme === "dark" ? "dark" : "light";
      const renderKey = `${currentCanvasId}|${currentKind}|${currentLanguage}|${theme}|${currentContent}`;
      if (forceSandboxReload || renderKey !== lastRenderedSandboxKey) {
        lastRenderedSandboxKey = renderKey;
        sandbox.render({
          content: currentContent,
          kind: currentKind,
          language: currentLanguage,
          title: currentTitle,
          theme,
        });
      }
      return;
    }

    // Non-interactive document or code: rendered via the injected renderMarkdown callback, never importing the document renderer directly
    sandbox.clear();
    lastRenderedSandboxKey = "";
    setElHidden(dom.sandboxStageEl, true);
    setElHidden(dom.docPreviewEl, false);

    if (dom.docPreviewEl) {
      const renderedHtml = resolveMarkdownHtml(renderMarkdown, currentContent, {
        kind: currentKind,
        language: currentLanguage,
      });
      if (renderedHtml !== null) {
        dom.docPreviewEl.innerHTML = renderedHtml;
      } else {
        const pre = doc.createElement("pre");
        pre.className = "gem-canvas-code-view";
        pre.textContent = currentContent;
        if (typeof dom.docPreviewEl.replaceChildren === "function") {
          dom.docPreviewEl.replaceChildren(pre);
        } else {
          dom.docPreviewEl.innerHTML = "";
          dom.docPreviewEl.appendChild(pre);
        }
      }
    }
  }

  function renderAll({ forceSandboxReload = false } = {}) {
    syncSplitContainerClass();
    renderHeaderAndBanners();
    renderContentView({ forceSandboxReload });
  }

  function mount(nextContainer, nextSplitContainer = undefined) {
    if (destroyed) return;
    containerEl = nextContainer ?? null;
    if (nextSplitContainer !== undefined) {
      splitContainerEl = nextSplitContainer;
    }
    buildDom();
    if (isOpen) {
      renderAll({ forceSandboxReload: true });
    }
  }

  function closeExportMenu({ fromOverlay = false } = {}) {
    if (!exportMenuOpen) return;
    exportMenuOpen = false;
    if (!fromOverlay) {
      overlays.unregister(CANVAS_EXPORT_POPOVER_ID);
    }
    renderHeaderAndBanners();
  }

  function openExportMenu() {
    if (destroyed || !isOpen) return;
    if (exportMenuOpen) return;
    exportMenuOpen = true;
    overlays.register({
      id: CANVAS_EXPORT_POPOVER_ID,
      type: OVERLAY_TYPES.POPOVER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      meta: { canvasId: currentCanvasId },
      onClose: () => {
        closeExportMenu({ fromOverlay: true });
      },
    });
    renderHeaderAndBanners();
  }

  function setSplitRatio(ratio) {
    splitRatio = clampSplitRatio(ratio);
    applySplitWidthStyles();
    return splitRatio;
  }


  function abortInFlightOpen() {
    openEpoch += 1;
    if (activeOpenController) {
      try {
        activeOpenController.abort(new Error("CANVAS_OPEN_SUPERSEDED"));
      } catch {
        // Ignore
      }
      activeOpenController = null;
    }
    loadingUpstream = false;
  }

  function cancelSync() {
    syncEpoch += 1;
    if (activeSyncHandle) {
      try {
        activeSyncHandle.abort("CANVAS_SYNC_CANCELLED");
      } catch {
        // Ignore
      }
      activeSyncHandle = null;
    }
    syncInFlight = false;
    syncStatusText = "";
    renderHeaderAndBanners();
  }

  function performCloseCleanup({ reason = "user", fromOverlay = false, fromStore = false } = {}) {
    const prevCid = activeCid;
    const prevCanvasId = currentCanvasId;

    flushPendingDraft();
    abortInFlightOpen();
    cancelSync();
    closeExportMenu();
    cleanupDragListeners();

    if (!fromOverlay) {
      overlays.unregister(CANVAS_OVERLAY_ID);
    }

    isOpen = false;
    currentFullscreen = false;
    syncErrorInfo = null;
    lastRenderedSandboxKey = "";
    sandbox.clear();

    if (!fromStore && store.getState()?.canvasState?.open) {
      store.closeCanvasPanel({ reason });
    }

    syncSplitContainerClass();
    renderHeaderAndBanners();

    if (typeof onClose === "function") {
      try {
        onClose({ reason, cid: prevCid, canvasId: prevCanvasId });
      } catch {
        // Ignore external close-callback errors
      }
    }
  }

  function close({ reason = "user", fromOverlay = false } = {}) {
    if (!isOpen && !store.getState()?.canvasState?.open) return;
    performCloseCleanup({ reason, fromOverlay, fromStore: false });
  }

  async function open(canvasPayload = {}, { cid = undefined, isTemporary = undefined, mode = undefined } = {}) {
    if (destroyed) {
      return { opened: false, restoredDraft: false, releasedTask: false, loadedFromUpstream: false };
    }

    // Before switching to another canvas, flush the previous canvas's undebounced edits
    if (isOpen && currentCanvasId) {
      flushPendingDraft();
    }

    abortInFlightOpen();
    cancelSync();
    closeExportMenu();

    const prevStoreState = store.getState();
    const effectiveCid = String(cid !== undefined ? cid : (prevStoreState?.cid ?? "")).trim();
    const effectiveTemporary = Boolean(
      isTemporary !== undefined
        ? isTemporary
        : (prevStoreState?.isTemporary || isTemporaryChatId(effectiveCid)),
    );

    const normalized = normalizeCanvasPayload(canvasPayload);
    let initialContent = normalized.content;
    let restoredDraft = false;

    if (!effectiveTemporary) {
      const stashed = drafts.getCanvasDraft(effectiveCid, normalized.canvasId, { isTemporary: false });
      if (stashed && typeof stashed.content === "string" && stashed.content !== normalized.upstreamContent) {
        initialContent = stashed.content;
        restoredDraft = true;
      }
    }

    const resolvedMode = mode === "code" || mode === "preview" ? mode : normalized.mode;
    const dirty = initialContent !== normalized.upstreamContent;

    activeCid = effectiveCid;
    activeTemporary = effectiveTemporary;
    currentCanvasId = normalized.canvasId;
    currentTitle = normalized.title;
    currentLanguage = normalized.language;
    currentKind = normalized.kind;
    currentIsInteractive = normalized.isInteractive;
    currentContent = initialContent;
    currentUpstreamContent = normalized.upstreamContent;
    currentMode = resolvedMode;
    currentFullscreen = false;
    currentDirty = dirty;
    syncErrorInfo = null;
    undoStack = [];
    redoStack = [];
    isOpen = true;
    lastRenderedSandboxKey = "";

    // Write canvas open state to appStore
    store.openCanvasPanel({
      canvasId: currentCanvasId,
      title: currentTitle,
      language: currentLanguage,
      kind: currentKind,
      content: currentContent,
      upstreamContent: currentUpstreamContent,
      isInteractive: currentIsInteractive,
      mode: currentMode,
      fullscreen: false,
      dirty: currentDirty,
    });

    const releasedTask = false;

    // Register on the overlay stack (DRAWER priority 100); overlayManager handles Escape and backdrop close
    overlays.register({
      id: CANVAS_OVERLAY_ID,
      type: OVERLAY_TYPES.DRAWER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl: dom.backdropEl,
      meta: { canvasId: currentCanvasId, cid: effectiveCid },
      onClose: ({ reason }) => {
        close({ reason: reason || "overlay", fromOverlay: true });
      },
    });

    renderAll({ forceSandboxReload: true });

    let loadedFromUpstream = false;
    const needsUpstreamFetch =
      (normalized.kind === "chip" || (!normalized.content && normalized.openable)) &&
      Boolean(effectiveCid) &&
      typeof api?.openCanvas === "function";

    if (needsUpstreamFetch) {
      const myOpenEpoch = openEpoch;
      const targetCanvasId = currentCanvasId;
      activeOpenController = typeof AbortController === "function" ? new AbortController() : null;
      loadingUpstream = true;
      try {
        const res = await api.openCanvas(
          effectiveCid,
          {
            canvasId: targetCanvasId,
            title: normalized.title,
            kind: normalized.kind,
            language: normalized.language,
          },
          { signal: activeOpenController?.signal },
        );
        if (destroyed || !isOpen || myOpenEpoch !== openEpoch || currentCanvasId !== targetCanvasId) {
          return { opened: false, restoredDraft, releasedTask, loadedFromUpstream: false };
        }
        const remote = res && typeof res === "object" ? (res.canvas && typeof res.canvas === "object" ? res.canvas : res) : null;
        if (remote && typeof remote.content === "string") {
          loadedFromUpstream = true;
          currentTitle = String(remote.title || currentTitle);
          currentLanguage = String(remote.language || currentLanguage).toLowerCase();
          currentKind = String(remote.kind || currentKind).toLowerCase();
          currentIsInteractive =
            remote.isInteractive !== undefined
              ? Boolean(remote.isInteractive)
              : isSandboxPreviewable({
                  kind: currentKind,
                  language: currentLanguage,
                  content: remote.content,
                });
          currentUpstreamContent = remote.content;

          const latestStashed = !effectiveTemporary
            ? drafts.getCanvasDraft(effectiveCid, targetCanvasId, { isTemporary: false })
            : null;
          if (latestStashed && latestStashed.content !== currentUpstreamContent) {
            currentContent = latestStashed.content;
            currentDirty = true;
            restoredDraft = true;
          } else if (!currentDirty) {
            currentContent = remote.content;
            currentDirty = false;
          }

          store.openCanvasPanel({
            canvasId: currentCanvasId,
            title: currentTitle,
            language: currentLanguage,
            kind: currentKind,
            content: currentContent,
            upstreamContent: currentUpstreamContent,
            isInteractive: currentIsInteractive,
            mode: currentMode,
            fullscreen: currentFullscreen,
            dirty: currentDirty,
          });
          renderAll({ forceSandboxReload: true });
        }
      } catch {
        // On-demand fetch failure must not break the already-open canvas frame
      } finally {
        if (myOpenEpoch === openEpoch) {
          loadingUpstream = false;
          activeOpenController = null;
        }
      }
    }

    return {
      opened: true,
      restoredDraft,
      releasedTask,
      loadedFromUpstream,
    };
  }

  function setMode(mode) {
    if (destroyed) return;
    const normalized = mode === "code" ? "code" : "preview";
    if (normalized === currentMode && isOpen) {
      if (normalized === "code") dom.editorEl?.focus?.();
      return;
    }
    currentMode = normalized;
    store.setCanvasMode(normalized);
    renderAll({ forceSandboxReload: normalized === "preview" });
    if (normalized === "code") {
      dom.editorEl?.focus?.();
    }
  }

  function toggleFullscreen(force = undefined) {
    if (destroyed) return false;
    const next = force !== undefined ? Boolean(force) : !currentFullscreen;
    currentFullscreen = next;
    store.setCanvasFullscreen(next);
    renderHeaderAndBanners();
    return currentFullscreen;
  }

  function updateContent(nextContent, { pushHistory = true, immediateStash = false } = {}) {
    if (destroyed) return;
    const next = String(nextContent ?? "");
    if (next === currentContent) return;

    if (pushHistory) {
      undoStack.push(currentContent);
      if (undoStack.length > MAX_UNDO_HISTORY) {
        undoStack.shift();
      }
      redoStack = [];
    }

    currentContent = next;
    currentDirty = currentContent !== currentUpstreamContent;
    syncErrorInfo = null;

    store.updateCanvasContent(currentContent, { markDirty: true });
    scheduleDraftStash(immediateStash);

    renderHeaderAndBanners();
    if (currentMode === "preview") {
      renderContentView({ forceSandboxReload: false });
    } else if (dom.editorEl && dom.editorEl.value !== currentContent) {
      dom.editorEl.value = currentContent;
    }
  }

  function undo() {
    if (destroyed || undoStack.length === 0 || syncInFlight) return false;
    const previous = undoStack.pop();
    redoStack.push(currentContent);
    if (redoStack.length > MAX_UNDO_HISTORY) {
      redoStack.shift();
    }
    updateContent(previous, { pushHistory: false, immediateStash: true });
    return true;
  }

  function redo() {
    if (destroyed || redoStack.length === 0 || syncInFlight) return false;
    const next = redoStack.pop();
    undoStack.push(currentContent);
    if (undoStack.length > MAX_UNDO_HISTORY) {
      undoStack.shift();
    }
    updateContent(next, { pushHistory: false, immediateStash: true });
    return true;
  }

  function discardUnsyncedEdits() {
    clearDraftTimer();
    const hadChanges = currentContent !== currentUpstreamContent || currentDirty;
    currentContent = currentUpstreamContent;
    currentDirty = false;
    syncErrorInfo = null;
    undoStack = [];
    redoStack = [];

    if (currentCanvasId) {
      drafts.discardCanvasDraft(activeCid, currentCanvasId, {
        isTemporary: isCurrentTemporary(),
      });
    }

    store.updateCanvasContent(currentUpstreamContent, { markDirty: false });
    if (dom.editorEl) {
      dom.editorEl.value = currentContent;
    }
    renderAll({ forceSandboxReload: true });

    return {
      discarded: hadChanges,
      content: currentContent,
    };
  }

  async function syncToUpstream({ instruction = "" } = {}) {
    if (destroyed || !isOpen) {
      return { ok: false, rolledBack: false };
    }
    if (syncInFlight) {
      return { ok: false, busy: true };
    }

    flushPendingDraft();
    lastSyncInstruction = String(instruction ?? "");

    const role = store.getState()?.role || "user";
    const expectedUserId = String(store.getState()?.user?.id ?? "").trim();

    if (!activeCid || typeof api?.syncCanvas !== "function") {
      const errObj = {
        code: "FORBIDDEN",
        message: UI_COPY.feedback.actionRollback,
      };
      const translated = translateError(errObj, { role, context: "mutation" });
      syncErrorInfo = {
        ...translated,
        message: UI_COPY.feedback.actionRollback,
      };
      renderHeaderAndBanners();
      overlays.toast(UI_COPY.feedback.actionRollback, { type: "error" });
      return { ok: false, rolledBack: true, error: errObj };
    }

    const preSyncContent = currentContent;
    const preSyncUpstreamContent = currentUpstreamContent;
    const targetCid = activeCid;
    const targetCanvasId = currentCanvasId;
    const requestId = generateRequestId();

    syncEpoch += 1;
    const mySyncEpoch = syncEpoch;
    syncInFlight = true;
    syncStatusText = UI_COPY.streaming.generatingReply;
    syncErrorInfo = null;
    renderHeaderAndBanners();

    let streamedText = "";
    let latestCanvasPayload = null;
    let outcome = null;

    function rollbackSync(rawErr) {
      currentUpstreamContent = preSyncUpstreamContent;
      currentContent = preSyncContent;
      currentDirty = preSyncContent !== preSyncUpstreamContent;

      store.openCanvasPanel({
        canvasId: targetCanvasId,
        title: currentTitle,
        language: currentLanguage,
        kind: currentKind,
        content: preSyncContent,
        upstreamContent: preSyncUpstreamContent,
        isInteractive: currentIsInteractive,
        mode: currentMode,
        fullscreen: currentFullscreen,
        dirty: currentDirty,
      });

      if (!isCurrentTemporary() && currentDirty) {
        drafts.saveCanvasDraft(
          targetCid,
          {
            canvasId: targetCanvasId,
            title: currentTitle,
            language: currentLanguage,
            kind: currentKind,
            content: preSyncContent,
            upstreamContent: preSyncUpstreamContent,
          },
          { isTemporary: false },
        );
      }

      const translated = translateError(rawErr, { role, context: "mutation" });
      syncErrorInfo = {
        ...translated,
        message: UI_COPY.feedback.actionRollback,
      };
      renderAll({ forceSandboxReload: false });
      overlays.toast(UI_COPY.feedback.actionRollback, {
        type: "error",
        actionLabel: UI_COPY.feedback.clickToRetry,
        onAction: () => {
          void syncToUpstream({ instruction: lastSyncInstruction });
        },
      });
      return translated;
    }

    const handle = api.syncCanvas(
      targetCid,
      {
        requestId,
        canvasId: targetCanvasId,
        title: currentTitle,
        kind: currentKind,
        language: currentLanguage,
        content: preSyncContent,
        previousContent: preSyncUpstreamContent,
        instruction: lastSyncInstruction,
      },
      {
        role,
        validateEvent: (data) => {
          if (destroyed || mySyncEpoch !== syncEpoch) return false;
          if (!data || typeof data !== "object") return false;
          const evUserId = String(data.userId ?? "").trim();
          const evCid = String(data.cid ?? "").trim();
          const evRequestId = String(data.requestId ?? "").trim();
          if (expectedUserId && evUserId !== expectedUserId) return false;
          if (evCid !== targetCid) return false;
          if (evRequestId !== requestId) return false;
          return true;
        },
        onEvent: (frame) => {
          if (destroyed || mySyncEpoch !== syncEpoch) return;
          const evName = frame?.event || "";
          const data = frame?.data;
          if (evName === "status" && data && typeof data === "object") {
            syncStatusText = String(data.text || data.message || UI_COPY.streaming.generatingReply);
            renderHeaderAndBanners();
          } else if (evName === "delta" && data && typeof data === "object") {
            if (typeof data.content === "string") {
              streamedText = data.content;
            } else if (typeof data.delta === "string") {
              streamedText += data.delta;
            } else if (typeof data.text === "string") {
              streamedText += data.text;
            }
          } else if (evName === "canvas" && data && typeof data === "object") {
            const cv = data.canvas && typeof data.canvas === "object" ? data.canvas : data;
            latestCanvasPayload = cv;
            if (typeof cv.content === "string") {
              streamedText = cv.content;
            }
          }
        },
        onDone: (doneData) => {
          if (destroyed || mySyncEpoch !== syncEpoch) return;
          const doneCanvas =
            doneData && typeof doneData === "object" && doneData.canvas && typeof doneData.canvas === "object"
              ? doneData.canvas
              : latestCanvasPayload;
          const finalContent =
            typeof doneCanvas?.content === "string"
              ? doneCanvas.content
              : typeof doneData?.content === "string"
                ? doneData.content
                : streamedText || preSyncContent;

          currentUpstreamContent = finalContent;
          currentContent = finalContent;
          currentDirty = false;
          if (doneCanvas?.title) currentTitle = String(doneCanvas.title);
          if (doneCanvas?.language) currentLanguage = String(doneCanvas.language).toLowerCase();
          if (doneCanvas?.kind) currentKind = String(doneCanvas.kind).toLowerCase();
          syncErrorInfo = null;
          undoStack = [];
          redoStack = [];

          store.updateCanvasContent(finalContent, { markDirty: false });
          drafts.discardCanvasDraft(targetCid, targetCanvasId, {
            isTemporary: isCurrentTemporary(),
          });

          if (dom.editorEl) {
            dom.editorEl.value = currentContent;
          }
          renderAll({ forceSandboxReload: true });
          overlays.toast(UI_COPY.confirmToast.synced, { type: "success" });

          const doneResult = {
            ok: true,
            content: finalContent,
            canvas: doneCanvas || null,
            turn: doneData?.turn || null,
          };
          outcome = doneResult;

          if (typeof onSynced === "function") {
            try {
              onSynced({
                cid: targetCid,
                canvasId: targetCanvasId,
                content: finalContent,
                canvas: doneCanvas || null,
                turn: doneData?.turn || null,
              });
            } catch {
              // Sync-success external callback errors must not break main state
            }
          }
        },
        onError: (apiErr) => {
          if (destroyed || mySyncEpoch !== syncEpoch) return;
          const translated = rollbackSync(apiErr);
          outcome = {
            ok: false,
            rolledBack: true,
            error: apiErr,
            translated,
          };
        },
      },
    );

    activeSyncHandle = handle;

    try {
      await handle.done;
    } catch (err) {
      if (!destroyed && mySyncEpoch === syncEpoch && !outcome) {
        const translated = rollbackSync(err);
        outcome = { ok: false, rolledBack: true, error: err, translated };
      }
    } finally {
      if (activeSyncHandle === handle) {
        activeSyncHandle = null;
      }
      if (mySyncEpoch === syncEpoch) {
        syncInFlight = false;
        syncStatusText = "";
        renderHeaderAndBanners();
      }
    }

    if (destroyed || mySyncEpoch !== syncEpoch) {
      return { ok: false, cancelled: true };
    }
    if (outcome) {
      return outcome;
    }

    // If neither done nor error arrives, finish with a safe rollback
    const fallbackErr = { code: "UPSTREAM_TIMEOUT", message: UI_COPY.feedback.actionRollback };
    const translated = rollbackSync(fallbackErr);
    return { ok: false, rolledBack: true, error: fallbackErr, translated };
  }

  async function exportContent(
    format,
    { preferUpstream = true, fallbackToLocalDownload = false } = {},
  ) {
    closeExportMenu();
    const normFormat = String(format ?? "").trim().toLowerCase();
    if (!EXPORT_FORMAT_SET.has(normFormat)) {
      throw new RangeError(`Unsupported canvas export format: ${String(format ?? "")}`);
    }

    const interactive = isSandboxPreviewable({
      kind: currentKind,
      language: currentLanguage,
      content: currentContent,
      isInteractive: currentIsInteractive,
    });
    const renderedHtml =
      (normFormat === "html" || normFormat === "document") && !interactive
        ? resolveMarkdownHtml(renderMarkdown, currentContent, {
            kind: currentKind,
            language: currentLanguage,
          }) || ""
        : "";

    const localArtifact = buildExportArtifact({
      format: normFormat,
      title: currentTitle,
      language: currentLanguage,
      kind: currentKind,
      content: currentContent,
      renderedHtml,
    });

    const invokeDownload = async (artifact) => {
      const res = triggerDownload
        ? await triggerDownload(artifact)
        : await defaultTriggerDownload({ ...artifact, doc, win });
      if (res === false || (res && typeof res === "object" && res.ok === false)) {
        throw new Error(res?.error || UI_COPY.feedback.actionRollback);
      }
      return res;
    };

    if (preferUpstream && activeCid && typeof api?.exportCanvas === "function") {
      try {
        const res = await api.exportCanvas(activeCid, {
          canvasId: currentCanvasId,
          title: currentTitle,
          language: currentLanguage,
          kind: currentKind,
          format: normFormat,
          content: currentContent,
        });
        const downloadUrl = String(res?.downloadUrl || res?.url || "").trim();
        const filename = String(res?.filename || localArtifact.filename);
        const mimeType = String(res?.mimeType || localArtifact.mimeType);
        if (downloadUrl) {
          await invokeDownload({ filename, mimeType, downloadUrl, format: normFormat });
          overlays.toast(UI_COPY.confirmToast.saved, { type: "success" });
          return {
            ok: true,
            format: normFormat,
            source: "upstream",
            filename,
            mimeType,
            downloadUrl,
          };
        }
        const upstreamBody = typeof res?.content === "string" ? res.content : localArtifact.content;
        await invokeDownload({ filename, mimeType, content: upstreamBody, format: normFormat });
        overlays.toast(UI_COPY.confirmToast.saved, { type: "success" });
        return {
          ok: true,
          format: normFormat,
          source: "upstream",
          filename,
          mimeType,
        };
      } catch (err) {
        if (!fallbackToLocalDownload || err?.code === "EXPORT_FAILED" || err?.code === "EXPORT_CANCELLED" || err?.code === "EXPORT_TIMEOUT") {
          overlays.toast(String(err?.message || "").trim() || UI_COPY.feedback.actionRollback, { type: "error" });
          return {
            ok: false,
            format: normFormat,
            error: err,
          };
        }
      }
    }

    try {
      const dlRes = await invokeDownload(localArtifact);
      overlays.toast(UI_COPY.confirmToast.saved, { type: "success" });
      return {
        ok: true,
        format: normFormat,
        source: "local",
        filename: dlRes?.savedName || localArtifact.filename,
        mimeType: localArtifact.mimeType,
      };
    } catch (err) {
      overlays.toast(String(err?.message || "").trim() || UI_COPY.feedback.actionRollback, { type: "error" });
      return {
        ok: false,
        format: normFormat,
        source: "local",
        error: err,
      };
    }
  }

  async function copyContent() {
    const ok = copyToClipboard
      ? Boolean(await copyToClipboard(currentContent))
      : await defaultCopyToClipboard(currentContent, { doc, win });
    if (ok) {
      overlays.toast(UI_COPY.streaming.copiedToClipboard, { type: "success" });
    }
    return ok;
  }

  function getState() {
    return Object.freeze({
      open: isOpen,
      cid: activeCid,
      isTemporary: isCurrentTemporary(),
      canvasId: currentCanvasId,
      title: currentTitle,
      language: currentLanguage,
      kind: currentKind,
      content: currentContent,
      upstreamContent: currentUpstreamContent,
      isInteractive: currentIsInteractive,
      mode: currentMode,
      fullscreen: currentFullscreen,
      dirty: currentDirty,
      splitRatio,
      exportMenuOpen,
      loadingUpstream,
      syncInFlight,
      syncError: syncErrorInfo ? { ...syncErrorInfo } : null,
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      sandbox: sandbox.getState(),
    });
  }

  // Subscribe to M07 app-store: 1) pre-close lifecycle hook stashes immediately; 2) three-state theme syncs to the sandbox; 3) external close (e.g. route change) reclaims resources
  const unregisterLifecycleHooks = store.registerPanelLifecycleHooks({
    onBeforeCloseCanvas: () => {
      flushPendingDraft();
    },
  });

  const unsubscribeTheme = store.subscribe(
    (nextTheme) => {
      if (destroyed) return;
      sandbox.setTheme(nextTheme);
    },
    (s) => s.resolvedTheme,
  );

  const unsubscribeCanvasOpen = store.subscribe(
    (nextOpen, prevOpen) => {
      if (destroyed) return;
      if (prevOpen && !nextOpen && isOpen) {
        performCloseCleanup({ reason: "store_sync", fromOverlay: false, fromStore: true });
      }
    },
    (s) => Boolean(s.canvasState?.open),
  );

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    flushPendingDraft();
    abortInFlightOpen();
    cancelSync();
    closeExportMenu();
    cleanupDragListeners();
    overlays.unregister(CANVAS_OVERLAY_ID);
    unregisterLifecycleHooks();
    unsubscribeTheme();
    unsubscribeCanvasOpen();
    sandbox.destroy();
    isOpen = false;
    syncSplitContainerClass();
    dom.backdropEl?.remove?.();
    dom.workbenchEl?.remove?.();
    for (const key of Object.keys(dom)) {
      dom[key] = null;
    }
    containerEl = null;
    splitContainerEl = null;
  }

  if (options.container) {
    mount(options.container, options.splitContainer);
  }

  return {
    mount,
    open,
    close,
    setMode,
    toggleFullscreen,
    updateContent,
    undo,
    redo,
    discardUnsyncedEdits,
    syncToUpstream,
    cancelSync,
    exportContent,
    copyContent,
    setSplitRatio,
    openExportMenu,
    closeExportMenu,
    getState,
    getSandbox: () => sandbox,
    destroy,
  };
}
