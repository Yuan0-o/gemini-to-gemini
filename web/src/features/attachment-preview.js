/**
 * Attachment preview overlay.
 * Clicking an uploaded attachment in the conversation (or a staged composer
 * capsule) opens a full-screen preview: image / video / audio / PDF /
 * markdown / CSV table / syntax-highlighted code & text / Office
 * documents (docx/xlsx/pptx + HTML-encoded legacy doc/xls/ppt, parsed
 * client-side in a lazy chunk, no external CDN — must work from China).
 * Other binaries get a file-info state with download.
 *
 * Back behavior: opening pushes a history entry with the same URL, so the
 * phone/browser back button closes the preview and returns to the exact
 * conversation scroll position. Visible back button and Esc do the same.
 *
 * Security: text/code render via textContent (+ highlight.js output which
 * escapes source), markdown via the existing sanitized pipeline, HTML
 * files preview as code (never executed), PDF in a sandboxed iframe,
 * SVG only through <img> (scripts do not run in image context).
 */
import { ensureHljs, ensurePdfjs } from "../render/render-vendors.js";
import { Icons } from "../icons.js";
import { overlayManager as defaultOverlayManager, OVERLAY_TYPES } from "../core/overlay-manager.js";
import { apiClient as defaultApiClient, buildMediaDescriptor } from "../core/api-client.js";
import { resolveMediaBlob } from "../core/media-cache.js";
import { UI_COPY } from "../core/ui-copy.js";
import { renderMarkdownPipeline } from "../render/markdown-katex.js";
import { isSafeMediaStreamUrl, buildMediaDirectDownloadUrl, formatByteSize } from "./media-gallery.js";
import { saveBase64ViaAndroidBridge } from "../core/android-download-bridge.js";

export const ATTACHMENT_PREVIEW_OVERLAY_ID = "gem_attachment_preview";
export const PREVIEW_TEXT_MAX_BYTES = 1024 * 1024; // 1 MiB of text fetched for preview
export const PREVIEW_TEXT_MAX_LINES = 4000;
export const PREVIEW_CSV_MAX_ROWS = 500;
export const PREVIEW_CSV_MAX_COLS = 50;

const CODE_LANGUAGES = Object.freeze({
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", tsx: "typescript", mts: "typescript",
  py: "python", pyw: "python", rb: "ruby", php: "php", pl: "perl", lua: "lua",
  java: "java", kt: "kotlin", kts: "kotlin", scala: "scala", groovy: "groovy",
  c: "c", h: "c", cpp: "cpp", cxx: "cpp", cc: "cpp", hpp: "cpp", cs: "csharp",
  go: "go", rs: "rust", swift: "swift", dart: "dart", r: "r", jl: "julia",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", vue: "xml",
  css: "css", scss: "scss", less: "less",
  json: "json", jsonc: "json", yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash", ps1: "powershell", bat: "dos", cmd: "dos",
  sql: "sql", graphql: "graphql", proto: "protobuf", dockerfile: "dockerfile",
  makefile: "makefile", cmake: "cmake", gradle: "groovy", properties: "properties",
  diff: "diff", patch: "diff", tex: "latex", bib: "latex",
});

const TEXT_EXTENSIONS = new Set([
  "txt", "text", "log", "env", "gitignore", "dockerignore", "editorconfig",
  "license", "readme", "authors", "changelog", "conf", "cfg", "reg", "srt", "vtt", "ass",
]);

const OFFICE_EXTENSIONS = new Set([
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "rtf", "pages", "numbers", "key",
]);

const ARCHIVE_EXTENSIONS = new Set(["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "zst"]);

export function fileExtension(name = "") {
  const base = String(name || "").trim().toLowerCase().split(/[\\/]/).pop() || "";
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "makefile";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1);
}

/**
 * Classify an attachment for preview. Extension wins over a generic mime
 * (upstream often reports application/octet-stream for code files).
 */
const FILE_TYPE_BADGE_EXT = Object.freeze({
  word: "docx", microsoftword: "docx", msword: "docx", worddocument: "docx",
  docxdocument: "docx", docx: "docx", doc: "doc",
  excel: "xlsx", microsoftexcel: "xlsx", msexcel: "xlsx",
  excelspreadsheet: "xlsx", spreadsheet: "xlsx", xlsx: "xlsx", xls: "xls",
  powerpoint: "pptx", microsoftpowerpoint: "pptx", presentation: "pptx",
  pptx: "pptx", ppt: "ppt", pdf: "pdf", csv: "csv", tsv: "tsv",
  markdown: "md", md: "md", text: "txt", txt: "txt", html: "html",
  json: "json", zip: "zip", rtf: "rtf",
});

/** Canonical extension for a chip badge ("WORD"->docx, "DOC"->doc, "EXCEL"->xlsx, "XLS"->xls). */
export function extensionFromFileTypeBadge(fileType = "") {
  const raw = String(fileType || "").trim().toLowerCase();
  if (!raw) return "";
  const compact = raw.replace(/[^a-z0-9]/g, "");
  if (FILE_TYPE_BADGE_EXT[compact]) return FILE_TYPE_BADGE_EXT[compact];
  const tokens = raw.split(/[^a-z0-9]+/).filter(Boolean);
  for (const token of tokens) {
    if (OFFICE_EXTENSIONS.has(token) || ["pdf", "csv", "tsv", "md", "txt", "html", "json", "zip"].includes(token)) return token;
  }
  for (const token of tokens) {
    if (FILE_TYPE_BADGE_EXT[token]) return FILE_TYPE_BADGE_EXT[token];
  }
  return "";
}

export function detectPreviewType({ name = "", mimeType = "", fileType = "", format = "" } = {}) {
  const nameExt = fileExtension(name);
  const mime = String(mimeType || "").trim().toLowerCase().split(";")[0].trim();
  // Defense in depth for stale in-memory chips: extensionless name +
  // generic MIME still previews via the DOCX/WORD/XLSX/EXCEL/DOC/XLS badge.
  const badgeExt = extensionFromFileTypeBadge(fileType) || extensionFromFileTypeBadge(format);
  const knownNameExt = OFFICE_EXTENSIONS.has(nameExt) || ARCHIVE_EXTENSIONS.has(nameExt) ||
    CODE_LANGUAGES[nameExt] || TEXT_EXTENSIONS.has(nameExt) ||
    ["md", "markdown", "csv", "tsv", "pdf", "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "mp4", "webm", "mov", "mp3", "wav", "ogg"].includes(nameExt);
  const ext = knownNameExt ? nameExt : badgeExt || nameExt;

  if (ext === "md" || ext === "markdown" || mime === "text/markdown" || mime === "text/x-markdown") {
    return { type: "markdown", language: "markdown" };
  }
  if (ext === "csv" || mime === "text/csv") return { type: "csv", delimiter: "," };
  if (ext === "tsv" || mime === "text/tab-separated-values") return { type: "csv", delimiter: "\t" };
  if (ext === "pdf" || mime === "application/pdf") return { type: "pdf" };
  if (OFFICE_EXTENSIONS.has(ext) ||
      /officedocument|msword|ms-excel|ms-powerpoint|opendocument/.test(mime)) {
    let subtype = "other";
    if (["docx", "xlsx", "pptx", "doc", "xls", "ppt"].includes(ext)) subtype = ext;
    else if (mime.includes("wordprocessingml")) subtype = "docx";
    else if (mime.includes("spreadsheetml")) subtype = "xlsx";
    else if (mime.includes("presentationml")) subtype = "pptx";
    else if (mime === "application/msword") subtype = "doc";
    else if (mime === "application/vnd.ms-excel") subtype = "xls";
    else if (mime === "application/vnd.ms-powerpoint") subtype = "ppt";
    return { type: "office", subtype };
  }
  if (ARCHIVE_EXTENSIONS.has(ext)) return { type: "archive" };
  if (CODE_LANGUAGES[ext]) return { type: "code", language: CODE_LANGUAGES[ext] };
  if (mime.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico", "heic", "heif"].includes(ext)) {
    return { type: "image" };
  }
  if (mime.startsWith("video/") || ["mp4", "webm", "mov", "m4v", "mkv", "avi"].includes(ext)) {
    return { type: "video" };
  }
  if (mime.startsWith("audio/") || ["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus", "weba"].includes(ext)) {
    return { type: "audio" };
  }
  if (TEXT_EXTENSIONS.has(ext) || mime.startsWith("text/") ||
      mime === "application/json" || mime === "application/xml" || mime === "application/javascript") {
    return { type: "text", language: mime === "application/json" ? "json" : "" };
  }
  return { type: "unknown" };
}

/** Parse CSV/TSV with quoted fields. Bounded rows/cols for preview. */
export function parseCsvPreview(text = "", { delimiter = ",", maxRows = PREVIEW_CSV_MAX_ROWS, maxCols = PREVIEW_CSV_MAX_COLS } = {}) {
  const src = String(text ?? "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let truncated = false;
  const pushField = () => {
    if (row.length < maxCols) row.push(field);
    else truncated = true;
    field = "";
  };
  const pushRow = () => {
    pushField();
    if (rows.length < maxRows) rows.push(row);
    else truncated = true;
    row = [];
  };
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      pushField();
    } else if (ch === "\n") {
      pushRow();
      if (rows.length >= maxRows && i < src.length - 1) { truncated = true; break; }
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) pushRow();
  // Drop a single trailing empty row from a final newline.
  if (rows.length > 1 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === "") {
    rows.pop();
  }
  return { rows, truncated };
}

export function truncateTextPreview(text = "", { maxLines = PREVIEW_TEXT_MAX_LINES } = {}) {
  const src = String(text ?? "");
  const lines = src.split("\n");
  if (lines.length <= maxLines) return { text: src, lines, truncated: false, totalLines: lines.length };
  const kept = lines.slice(0, maxLines);
  return { text: kept.join("\n"), lines: kept, truncated: true, totalLines: lines.length };
}

/**
 * History integration, isolated for tests: open pushes a marked entry with
 * the same URL; a popstate that leaves the marked entry closes the preview;
 * programmatic close goes through history.back() when our entry is current
 * so the history stack stays consistent.
 */
export function createPreviewHistory({ win = null, onPopClose = null } = {}) {
  let marker = "";
  let seq = 0;
  const currentMarker = () => {
    try { return String(win?.history?.state?.gemAttachmentPreview || ""); } catch { return ""; }
  };
  const onPopState = () => {
    if (!marker) return;
    if (currentMarker() === marker) return; // still on our entry
    const was = marker;
    marker = "";
    onPopClose?.(was);
  };
  return {
    push() {
      if (!win?.history?.pushState) return "";
      seq += 1;
      marker = `att-preview-${Date.now().toString(36)}-${seq}`;
      try {
        win.history.pushState({ ...(win.history.state || {}), gemAttachmentPreview: marker }, "", win.location?.href);
      } catch {
        marker = "";
        return "";
      }
      win.addEventListener?.("popstate", onPopState);
      return marker;
    },
    /** Close via history when possible; returns true if back() was issued. */
    requestClose() {
      if (marker && currentMarker() === marker && typeof win?.history?.back === "function") {
        win.history.back(); // popstate handler performs the actual close
        return true;
      }
      marker = "";
      return false;
    },
    dispose() {
      marker = "";
      win?.removeEventListener?.("popstate", onPopState);
    },
    get active() { return Boolean(marker); },
  };
}

async function readResponseTextCapped(response, maxBytes = PREVIEW_TEXT_MAX_BYTES) {
  const body = response?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    let truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          chunks.push(value.slice(0, value.byteLength - (total - maxBytes)));
          truncated = true;
          try { await reader.cancel(); } catch {}
          break;
        }
        chunks.push(value);
      }
    }
    const buf = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    return { text: new TextDecoder("utf-8", { fatal: false }).decode(buf), truncated };
  }
  const text = await response.text();
  return { text: text.slice(0, maxBytes), truncated: text.length > maxBytes };
}

export function getAndroidDownloadBridge(win) {
  const bridge =
    win?.AndroidDownloadBridge || win?.__geminiAndroidDownload || win?.GeminiAndroidBridge || null;
  if (
    bridge &&
    (typeof bridge.saveBase64FileAsync === "function" ||
      typeof bridge.saveBase64File === "function")
  ) {
    return bridge;
  }
  return null;
}

async function blobToBase64(blob, win) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) {
    binary += String.fromCharCode(...buf.subarray(i, i + chunk));
  }
  return (win?.btoa || globalThis.btoa)(binary);
}

/**
 * Download from the preview overlay. A caller-supplied fetchBlobOverride
 * (generated/canvas files) ALWAYS wins — even when a streamUrl is also
 * present — so the 410 token-refresh + /generated-file fallback chain in
 * fetchGeneratedFileBlob is never bypassed by a raw streamUrl?download=1.
 * On Android WebView the blob goes through the native bridge (an
 * <a download> click does not save there); desktop falls back to anchor.
 * Returns false when nothing downloadable is available.
 */
export async function downloadPreviewAttachment({
  name = "download",
  mimeType = "",
  localBlob = null,
  streamUrl = "",
  localUrl = "",
  fetchBlobOverride = null,
  fetchStreamBlob = null,
  win = globalThis.window ?? null,
  doc = globalThis.document ?? null,
  onObjectUrl = null,
} = {}) {
  const androidBridge = getAndroidDownloadBridge(win);
  let blob = null;
  let href = "";
  if (typeof fetchBlobOverride === "function") {
    blob = await fetchBlobOverride();
  } else if (localBlob) {
    blob = localBlob;
  } else if ((streamUrl || !localUrl) && typeof fetchStreamBlob === "function") {
    // Always fetch through the recovery / browser-cache chain (Android bridge
    // AND desktop): a raw ?download=1 href saves a JSON 410 body when the
    // token/upstream expired, and a browser-cached blob can still download
    // offline even after the 30-day server cache expired.
    blob = await fetchStreamBlob();
  } else if (streamUrl) {
    href = buildMediaDirectDownloadUrl(streamUrl) || streamUrl;
  } else if (localUrl && androidBridge) {
    // Bridge needs bytes: read the blob:/data: preview URL back.
    try {
      const doFetch = typeof win?.fetch === "function" ? win.fetch.bind(win) : globalThis.fetch;
      blob = await (await doFetch(localUrl)).blob();
    } catch {
      href = localUrl;
    }
  } else if (localUrl) {
    href = localUrl;
  }
  if (blob) {
    if (androidBridge) {
      await saveBase64ViaAndroidBridge(androidBridge, {
        filename: name || "download",
        mimeType: mimeType || blob.type || "application/octet-stream",
        base64: await blobToBase64(blob, win),
        win: win ?? globalThis.window ?? null,
      });
      return true;
    }
    href = URL.createObjectURL(blob);
    onObjectUrl?.(href);
  }
  if (!href || !doc?.body) return false;
  const a = doc.createElement("a");
  a.href = href;
  a.download = name;
  doc.body.appendChild(a);
  a.click();
  a.remove();
  return true;
}

let activePreview = null;

export function closeAttachmentPreview() {
  if (!activePreview) return false;
  activePreview.requestClose();
  return true;
}

export function openAttachmentPreview({
  attachment = {},
  cid = "",
  apiClient = defaultApiClient,
  overlayManager = defaultOverlayManager,
  mediaCache = null,
  doc = globalThis.document ?? null,
  win = globalThis.window ?? null,
} = {}) {
  if (!doc?.body) return null;
  if (activePreview) activePreview.destroy();

  const name = String(attachment.name || attachment.filename || "Attachment").trim() || "Attachment";
  const mimeType = String(attachment.mimeType || "").trim();
  const size = Number(attachment.size) > 0 ? Number(attachment.size) : 0;
  const mediaId = String(attachment.mediaId || attachment.fileId || "").trim();
  const assetId = String(attachment.assetId || "").trim();
  const slotKind = String(
    attachment.slotKind ||
      (attachment.isUserAttachment
        ? "userAttachment"
        : attachment.fileId || /^(?:gf|gfile)_/i.test(mediaId) || attachment.source === "canvas" || attachment.source === "artifact"
          ? "generatedFile"
          : /^med_/i.test(mediaId)
            ? "media"
            : "userAttachment")
  ).trim();
  const cacheMediaKey = mediaId || assetId;
  const assetExpired = Boolean(attachment.assetExpired);
  const descriptor = buildMediaDescriptor({ ...attachment, mediaId });
  let streamUrl = isSafeMediaStreamUrl(attachment.streamUrl) ? attachment.streamUrl : "";
  const localBlob = attachment.blob instanceof Blob ? attachment.blob : null;
  // Generated/canvas files fetch through their download route instead of
  // a media streamUrl; the caller supplies the blob fetcher.
  const fetchBlobOverride =
    typeof attachment.fetchBlob === "function" ? attachment.fetchBlob : null;
  const localUrl = typeof attachment.previewUrl === "string" && /^(blob:|data:image\/)/.test(attachment.previewUrl)
    ? attachment.previewUrl : "";
  const { type, language = "", delimiter = ",", subtype = "other" } = detectPreviewType({
    name, mimeType, fileType: attachment.fileType || "", format: attachment.format || "",
  });

  const abort = typeof AbortController === "function" ? new AbortController() : null;
  const objectUrls = [];
  let destroyed = false;
  let zoomed = false;

  const root = doc.createElement("div");
  root.className = "gem-att-preview";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", `Preview of ${name}`);

  const header = doc.createElement("div");
  header.className = "gem-att-preview-header";
  const backBtn = doc.createElement("button");
  backBtn.type = "button";
  backBtn.className = "gem-att-preview-btn";
  backBtn.setAttribute("aria-label", "Back to conversation");
  backBtn.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>`;
  const titleWrap = doc.createElement("div");
  titleWrap.className = "gem-att-preview-title-wrap";
  const titleEl = doc.createElement("div");
  titleEl.className = "gem-att-preview-title";
  titleEl.textContent = name;
  titleEl.title = name;
  const metaEl = doc.createElement("div");
  metaEl.className = "gem-att-preview-meta";
  metaEl.textContent = [mimeType || type, size > 0 ? formatByteSize(size) : ""].filter(Boolean).join(" · ");
  titleWrap.append(titleEl, metaEl);
  const downloadBtn = doc.createElement("button");
  downloadBtn.type = "button";
  downloadBtn.className = "gem-att-preview-btn";
  downloadBtn.setAttribute("aria-label", "Download");
  downloadBtn.title = "Download";
  downloadBtn.innerHTML = Icons.download;
  header.append(backBtn, titleWrap, downloadBtn);

  const bodyEl = doc.createElement("div");
  bodyEl.className = `gem-att-preview-body is-${type}`;
  root.append(header, bodyEl);

  const prevBodyOverflow = doc.body.style.overflow;
  const savedScrollY = win?.scrollY || 0;
  doc.body.style.overflow = "hidden";
  doc.body.appendChild(root);

  const historyCtl = createPreviewHistory({ win, onPopClose: () => destroy() });

  const controller = {
    requestClose() {
      if (!historyCtl.requestClose()) destroy();
    },
    destroy,
    get element() { return root; },
    get type() { return type; },
  };

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    historyCtl.dispose();
    try { abort?.abort(); } catch {}
    for (const u of objectUrls) { try { URL.revokeObjectURL(u); } catch {} }
    const media = bodyEl.querySelector?.("video, audio");
    try { media?.pause?.(); } catch {}
    root.remove();
    doc.body.style.overflow = prevBodyOverflow;
    try { overlayManager?.unregister?.(ATTACHMENT_PREVIEW_OVERLAY_ID); } catch {}
    if (activePreview === controller) activePreview = null;
    // Conversation scroll never moved (overlay is fixed); restore window
    // scroll defensively in case the browser adjusted it for the push.
    if (win && Math.abs((win.scrollY || 0) - savedScrollY) > 1) {
      try { win.scrollTo(0, savedScrollY); } catch {}
    }
  }

  backBtn.addEventListener("click", () => controller.requestClose());
  downloadBtn.addEventListener("click", () => { void download(); });

  try {
    overlayManager?.register?.({
      id: ATTACHMENT_PREVIEW_OVERLAY_ID,
      type: OVERLAY_TYPES.LIGHTBOX,
      closeOnEsc: true,
      closeOnBackdrop: false,
      onClose: () => controller.requestClose(),
    });
  } catch {}

  historyCtl.push();
  activePreview = controller;
  backBtn.focus?.();

  function setStatus(text, { error = false } = {}) {
    bodyEl.replaceChildren();
    const el = doc.createElement("div");
    el.className = `gem-att-preview-status${error ? " is-error" : ""}`;
    el.textContent = text;
    bodyEl.appendChild(el);
    return el;
  }

  function isAttachmentExpiredError(err) {
    return String(err?.code || "").trim().toUpperCase() === "ATTACHMENT_EXPIRED";
  }

  function expiredCopyFor(err) {
    return (
      String(err?.userMessage || err?.message || "").trim() ||
      UI_COPY.feedback.attachmentExpired
    );
  }

  function infoState(message, { disableDownload = false } = {}) {
    bodyEl.replaceChildren();
    const wrap = doc.createElement("div");
    wrap.className = "gem-att-preview-info";
    const icon = doc.createElement("div");
    icon.className = "gem-att-preview-info-icon";
    icon.innerHTML = Icons.paperclip || Icons.file || "";
    const msg = doc.createElement("p");
    msg.textContent = message;
    const dl = doc.createElement("button");
    dl.type = "button";
    dl.className = "gem-att-preview-download-btn";
    dl.textContent = "Download file";
    const canDownload = !disableDownload && Boolean(localBlob || streamUrl || localUrl || fetchBlobOverride || cacheMediaKey);
    dl.disabled = !canDownload;
    if (!canDownload) dl.title = disableDownload ? message : "Download is not available for this attachment.";
    dl.addEventListener("click", () => { void download(); });
    wrap.append(icon, msg, dl);
    bodyEl.appendChild(wrap);
  }

  async function fetchBlob() {
    if (localBlob) return localBlob;
    const fetchNetwork = async () => {
      if (fetchBlobOverride) return await fetchBlobOverride();
      if (!streamUrl) {
        const err = new Error(
          assetExpired
            ? UI_COPY.feedback.attachmentExpired
            : "This attachment is no longer available to preview."
        );
        if (assetExpired) {
          err.code = "ATTACHMENT_EXPIRED";
          err.status = 410;
          err.userMessage = UI_COPY.feedback.attachmentExpired;
        }
        throw err;
      }
      const { response, url } = await apiClient.fetchMediaWithRecovery({
        url: streamUrl, cid, mediaId, descriptor, signal: abort?.signal,
      });
      if (url) streamUrl = url;
      return await response.blob();
    };
    if (cacheMediaKey || streamUrl) {
      const { blob } = await resolveMediaBlob({
        cid,
        mediaId: cacheMediaKey,
        slotKind,
        assetId,
        streamUrl,
        fetchBlob: fetchNetwork,
        ...(mediaCache ? { cache: mediaCache } : {}),
      });
      if (blob) return blob;
    }
    return await fetchNetwork();
  }

  async function fetchText() {
    if (localBlob) {
      const buf = await localBlob.slice(0, PREVIEW_TEXT_MAX_BYTES).arrayBuffer();
      return {
        text: new TextDecoder("utf-8", { fatal: false }).decode(buf),
        truncated: localBlob.size > PREVIEW_TEXT_MAX_BYTES,
      };
    }
    if (fetchBlobOverride || cacheMediaKey || streamUrl) {
      const blob = await fetchBlob();
      const buf = await blob.slice(0, PREVIEW_TEXT_MAX_BYTES).arrayBuffer();
      return {
        text: new TextDecoder("utf-8", { fatal: false }).decode(buf),
        truncated: blob.size > PREVIEW_TEXT_MAX_BYTES,
      };
    }
    throw new Error("This attachment is no longer available to preview.");
  }

  async function download() {
    try {
      const ok = await downloadPreviewAttachment({
        name,
        mimeType,
        localBlob,
        streamUrl,
        localUrl,
        fetchBlobOverride: fetchBlobOverride ? () => fetchBlob() : null,
        fetchStreamBlob: streamUrl || cacheMediaKey ? () => fetchBlob() : null,
        win,
        doc,
        onObjectUrl: (u) => objectUrls.push(u),
      });
      if (!ok) setStatus("Download is not available for this attachment.", { error: true });
    } catch (err) {
      if (isAttachmentExpiredError(err)) {
        downloadBtn.disabled = true;
        setStatus(expiredCopyFor(err), { error: true });
      } else {
        setStatus("Download failed. Please try again.", { error: true });
      }
    }
  }

  async function render() {
    try {
      if (!localBlob && !streamUrl && !localUrl && !fetchBlobOverride && !cacheMediaKey) {
        infoState(
          assetExpired
            ? UI_COPY.feedback.attachmentExpired
            : "This attachment is no longer available. It may have expired upstream.",
          { disableDownload: true },
        );
        downloadBtn.disabled = true;
        return;
      }
      if (type === "archive" || type === "unknown" || (type === "office" && subtype === "other")) {
        infoState(
          type === "office"
            ? "Preview is not available for office documents. Download the file to open it."
            : type === "archive"
              ? "Preview is not available for archives. Download the file to open it."
              : "Preview is not available for this file type. Download the file to open it.",
        );
        return;
      }
      if (type === "office") {
        setStatus("Loading document…");
        let blob;
        try {
          blob = await fetchBlob();
        } catch (err) {
          if (destroyed || err?.name === "AbortError") return;
          if (isAttachmentExpiredError(err)) {
            downloadBtn.disabled = true;
            infoState(expiredCopyFor(err), { disableDownload: true });
          } else {
            infoState("Could not load this document. It may have expired upstream — try downloading instead.");
          }
          return;
        }
        if (destroyed) return;
        try {
          const { renderOfficePreview, PREVIEW_OFFICE_MAX_BYTES } = await import("./office-preview.js");
          if (destroyed) return;
          if (blob.size > PREVIEW_OFFICE_MAX_BYTES) {
            infoState("This document is too large to preview. Download the file to open it.");
            return;
          }
          const bytes = new Uint8Array(await blob.arrayBuffer());
          if (destroyed) return;
          await renderOfficePreview({
            subtype, bytes, doc, bodyEl,
            onObjectUrl: (u) => objectUrls.push(u),
            isDestroyed: () => destroyed,
          });
        } catch (err) {
          if (destroyed) return;
          const reason = err?.unsupported && err.reason
            ? err.reason
            : "Preview is not available for office documents.";
          infoState(`${reason} Download the file to open it.`);
        }
        return;
      }

      if (type === "image") {
        setStatus("Loading image…");
        let src = localUrl;
        if (!src) {
          const blob = await fetchBlob();
          if (destroyed) return;
          src = URL.createObjectURL(blob);
          objectUrls.push(src);
        }
        bodyEl.replaceChildren();
        const img = doc.createElement("img");
        img.className = "gem-att-preview-img";
        img.src = src;
        img.alt = name;
        img.addEventListener("click", (ev) => {
          zoomed = !zoomed;
          img.classList.toggle("is-zoomed", zoomed);
          if (zoomed) {
            const r = img.getBoundingClientRect();
            const x = r.width ? ((ev.clientX - r.left) / r.width) * 100 : 50;
            const y = r.height ? ((ev.clientY - r.top) / r.height) * 100 : 50;
            img.style.transformOrigin = `${x}% ${y}%`;
          }
        });
        bodyEl.appendChild(img);
        return;
      }

      if (type === "video" || type === "audio") {
        bodyEl.replaceChildren();
        const media = doc.createElement(type);
        media.className = "gem-att-preview-media";
        media.controls = true;
        media.playsInline = true;
        media.preload = "metadata";
        if (localBlob || fetchBlobOverride) {
          const blob = localBlob || (await fetchBlobOverride());
          if (destroyed) return;
          const src = URL.createObjectURL(blob);
          objectUrls.push(src);
          media.src = src;
        } else {
          media.src = streamUrl; // Range streaming via media relay
          let retried = false;
          media.addEventListener("error", async () => {
            if (retried || destroyed || !mediaId) return;
            retried = true;
            try {
              const res = await apiClient.resolveRefreshedMediaUrl?.({
                cid, mediaId, descriptor, currentUrl: streamUrl, probeFirst: false,
              });
              if (res?.ok && res.streamUrl && !destroyed) {
                streamUrl = res.streamUrl;
                media.src = streamUrl;
                media.load?.();
              }
            } catch {}
          });
        }
        bodyEl.appendChild(media);
        return;
      }

      if (type === "pdf") {
        setStatus("Loading PDF…");
        const blob = await fetchBlob();
        if (destroyed) return;
        const data = new Uint8Array(await blob.arrayBuffer());
        if (destroyed) return;
        if (String.fromCharCode(...data.slice(0, 4)) !== "%PDF") {
          throw new Error("This file is not a valid PDF. Download it to check.");
        }
        // Android Chrome has no inline PDF viewer: an iframe/blob PDF
        // shows a UUID placeholder + Open (or fails outright), and a
        // sandboxed iframe blocks the desktop plugin too. Render pages
        // to canvas with lazy PDF.js instead; iframe only as fallback.
        const pdfjs = await ensurePdfjs();
        if (destroyed) return;
        if (pdfjs?.getDocument) {
          const pdf = await pdfjs.getDocument({ data }).promise;
          if (destroyed) { try { await pdf.destroy(); } catch {} return; }
          bodyEl.replaceChildren();
          const pages = doc.createElement("div");
          pages.className = "gem-att-preview-pdf-pages";
          bodyEl.appendChild(pages);
          const width = Math.min(pages.clientWidth || bodyEl.clientWidth || 800, 900);
          const dpr = Math.min(win?.devicePixelRatio || 1, 2);
          const maxPages = Math.min(pdf.numPages, 100);
          for (let n = 1; n <= maxPages; n += 1) {
            if (destroyed) break;
            const page = await pdf.getPage(n);
            const base = page.getViewport({ scale: 1 });
            const scale = (width / base.width) * dpr;
            const viewport = page.getViewport({ scale });
            const canvas = doc.createElement("canvas");
            canvas.className = "gem-att-preview-pdf-page";
            canvas.width = Math.floor(viewport.width);
            canvas.height = Math.floor(viewport.height);
            canvas.style.width = "100%";
            canvas.setAttribute("aria-label", `Page ${n} of ${pdf.numPages}`);
            pages.appendChild(canvas);
            await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
          }
          if (pdf.numPages > maxPages && !destroyed) {
            const note = doc.createElement("div");
            note.className = "gem-att-preview-status";
            note.textContent = `Showing first ${maxPages} of ${pdf.numPages} pages. Download for the full file.`;
            pages.appendChild(note);
          }
          return;
        }
        const src = URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
        objectUrls.push(src);
        bodyEl.replaceChildren();
        const frame = doc.createElement("iframe");
        frame.className = "gem-att-preview-pdf";
        frame.title = name;
        frame.src = src;
        bodyEl.appendChild(frame);
        return;
      }

      // Text-family previews.
      setStatus("Loading preview…");
      const { text, truncated: bytesTruncated } = await fetchText();
      if (destroyed) return;
      bodyEl.replaceChildren();

      if (type === "markdown") {
        const wrap = doc.createElement("div");
        wrap.className = "gem-att-preview-markdown gem-turn-markdown";
        wrap.innerHTML = renderMarkdownPipeline(text, { streaming: false }).html;
        bodyEl.appendChild(wrap);
      } else if (type === "csv") {
        const { rows, truncated } = parseCsvPreview(text, { delimiter });
        const wrap = doc.createElement("div");
        wrap.className = "gem-att-preview-table-wrap";
        const table = doc.createElement("table");
        table.className = "gem-att-preview-table";
        rows.forEach((cells, ri) => {
          const tr = doc.createElement("tr");
          for (const cell of cells) {
            const td = doc.createElement(ri === 0 ? "th" : "td");
            td.textContent = cell;
            tr.appendChild(td);
          }
          table.appendChild(tr);
        });
        wrap.appendChild(table);
        bodyEl.appendChild(wrap);
        if (truncated || bytesTruncated) appendTruncationNote(`Showing the first ${rows.length} rows. Download the file for the full content.`);
      } else {
        const { lines, truncated, totalLines } = truncateTextPreview(text);
        const wrap = doc.createElement("div");
        wrap.className = "gem-att-preview-code-wrap";
        const gutter = doc.createElement("pre");
        gutter.className = "gem-att-preview-gutter";
        gutter.setAttribute("aria-hidden", "true");
        gutter.textContent = lines.map((_, i) => String(i + 1)).join("\n");
        const pre = doc.createElement("pre");
        pre.className = "gem-att-preview-code";
        const code = doc.createElement("code");
        const joined = lines.join("\n");
        const hljs = language ? await ensureHljs() : null;
        if (destroyed) return;
        if (language && hljs?.getLanguage(language)) {
          // highlight.js escapes the source; output is span markup only.
          code.innerHTML = hljs.highlight(joined, { language }).value;
          code.className = `hljs language-${language}`;
        } else {
          code.textContent = joined;
        }
        pre.appendChild(code);
        wrap.append(gutter, pre);
        bodyEl.appendChild(wrap);
        if (truncated || bytesTruncated) {
          appendTruncationNote(`Showing ${lines.length} of ${totalLines} lines. Download the file for the full content.`);
        }
      }
    } catch (err) {
      if (destroyed || err?.name === "AbortError") return;
      if (isAttachmentExpiredError(err)) {
        downloadBtn.disabled = true;
        setStatus(expiredCopyFor(err), { error: true });
      } else {
        setStatus("Could not load this attachment preview. It may have expired upstream — try downloading instead.", { error: true });
      }
    }
  }

  function appendTruncationNote(text) {
    const note = doc.createElement("div");
    note.className = "gem-att-preview-note";
    note.textContent = text;
    bodyEl.appendChild(note);
  }

  void render();
  return controller;
}
