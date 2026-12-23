import crypto from "node:crypto";
import {
  canonicalGoogleMediaUrlKey,
  isAllowedGoogleUrl,
  sanitizeMediaFilename,
  sanitizeMimeType,
  signMediaToken as relaySignMediaToken,
} from "./relay-provider.mjs";
import { synthesizeDocumentFiles, dropSynthesizedCodeFiles, stripFileExecutionSource, isCodeExecutionCard, mimeForFormat, healGeneratedFileMetadata, normalizeFileFormatBadge } from "./document-files.mjs";
import { assetStreamUrl, getUserAssetStore } from "./user-asset-store.mjs";

export { synthesizeDocumentFiles } from "./document-files.mjs";

/**
 * Shared generated-file chip selector + name rules. The browser extractor
 * below is serialized standalone, so it carries an identical literal;
 * extraction, settle polling, hydration, and the download route must all
 * use this exact selector so anything extracted can also be downloaded.
 */
export const GENERATED_FILE_CHIP_SELECTOR =
  "generated-file, generated-file-chip, file-preview-chip, file-download-chip, generated-file-senna-preview, remy-output-artifact-card, remy-artifact-card, [data-test-id*='generated-file'], [data-test-id*='file-chip'], [data-test-id*='download-file'], a[download]";
export const GENERATED_FILE_NAME_SELECTOR =
  ".file-name-lr, [class*='file-name'], [class*='filename'], [data-test-id*='filename'], [data-test-id*='file-name'], .file-title, .artifact-title, .card-title, .title, .label";
export const CLICK_ONLY_DOWNLOAD_BUTTON_SELECTOR =
  "button[aria-label*='Download' i], button[aria-label*='下载'], button[aria-label*='Export' i], button[aria-label*='导出']";


/**
 * Rich Turn Extractor & Turn DTO Normalizer (M02):
 * - Exports self-contained, synchronous browser DOM extraction script (`BROWSER_TURN_EXTRACTOR_SCRIPT`)
 *   for Playwright `page.evaluate(...)`, preserving:
 *     * Fenced code blocks (language detection, dynamic backtick fences, zero mutation of `$` / TeX / HTML)
 *     * Inline code (dynamic multi-backtick fences, zero mutation)
 *     * Column-aligned GFM tables (`:---`, `:---:`, `---:`, `colspan`, pipe escaping)
 *     * `<del>` / `<s>` / `<strike>` (`~~...~~`), semantic `<sup>` / `<sub>`, `<details>` / `<summary>`
 *     * Nested `<ul>` / `<ol>` / task list checkboxes & nested `<blockquote>`
 *     * Lossless KaTeX / MathJax TeX source restoration (`annotation[encoding="application/x-tex"]`,
 *       `data-math`, `script[type^="math/tex"]`) without duplicating `.katex-html` / `mjx-assistive-mml`
 *     * Thinking text, duration seconds, and live thinking state
 *     * Inline search citation markers (`[N]`) and deduplicated citation source cards
 *     * Rich cards (YouTube, Google Maps, Google Workspace, Web)
 *     * Unified model media (generated images, `<video>`, `<audio>`) & historical user-uploaded
 *       image/media/file attachments (real upstream URLs + parsed byte size, fixing `size: 0` & lost thumbnails)
 *     * Full interactive GenUI HTML/CSS/JS/Chart/React `iframe[srcdoc]` & Canvas chip metadata
 *     * Draft counts, upstream feedback state, Deep Research plan approval cards, and turn actions
 * - Exports Playwright dynamic iframe resolver (`resolveInteractiveGenUiFrames`) with bounded size/timeout
 *   and guaranteed `ElementHandle.dispose()`.
 * - Exports Node-side normalizers (`normalizeExtractedTurn`, `normalizeConversationTurns`) strictly
 *   conforming to the unified Turn DTO contract and issuing M01 `/api/gemini/media/:token` URLs.
 */

export const MAX_CANVAS_CONTENT_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap per canvas/GenUI payload

export const ALLOWED_CANVAS_KINDS = Object.freeze([
  "html",
  "svg",
  "react",
  "chart",
  "code",
  "document",
  "chip",
]);

export const ALLOWED_RICH_CARD_TYPES = Object.freeze([
  "youtube",
  "maps",
  "workspace",
  "web",
]);

export const ALLOWED_FEEDBACK_STATES = Object.freeze(["none", "up", "down"]);

export const ALLOWED_RESEARCH_PLAN_STATUSES = Object.freeze([
  "pending_approval",
  "editing",
  "running",
  "completed",
  "cancelled",
]);

const KNOWN_ASPECT_RATIOS = Object.freeze([
  { label: "1:1", value: 1 },
  { label: "16:9", value: 16 / 9 },
  { label: "9:16", value: 9 / 16 },
  { label: "4:3", value: 4 / 3 },
  { label: "3:4", value: 3 / 4 },
  { label: "3:2", value: 3 / 2 },
  { label: "2:3", value: 2 / 3 },
  { label: "21:9", value: 21 / 9 },
]);

const EXT_TO_MIME = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  csv: "text/csv",
  html: "text/html",
  js: "text/javascript",
  ts: "text/typescript",
  py: "text/x-python",
  zip: "application/zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
  tar: "application/x-tar",
  gz: "application/gzip",
  tgz: "application/gzip",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  sh: "text/x-shellscript",
  sql: "application/sql",
  rtf: "application/rtf",
  epub: "application/epub+zip",
  tex: "application/x-tex",
  htm: "text/html",
  css: "text/css",
  java: "text/x-java-source",
  c: "text/x-c",
  cpp: "text/x-c++",
  rs: "text/rust",
  go: "text/x-go",
});

// Concise, throttled media-extraction diagnostics: counts/kinds/hostnames only,
// never URLs (signed), prompts, or content. Normalization runs on every
// streaming poll tick, so identical outcomes are logged at most once per
// throttle window per signature.
const MEDIA_LOG_THROTTLE_MS = 30_000;
const mediaLogLastAtBySignature = new Map();
export function logMediaExtractionOutcome(scope, stats) {
  if (!stats || typeof stats !== "object") return;
  const dropped =
    (stats.droppedUnresolvedBlob || 0) +
    (stats.droppedDisallowedHost || 0) +
    (stats.droppedEmpty || 0);
  if (dropped <= 0) return;
  const signature = [
    scope,
    stats.raw || 0,
    stats.kept || 0,
    stats.droppedUnresolvedBlob || 0,
    stats.droppedDisallowedHost || 0,
    stats.droppedEmpty || 0,
    (stats.disallowedHosts || []).join(","),
    JSON.stringify(stats.droppedByKind || {}),
  ].join("|");
  const now = Date.now();
  const lastAt = mediaLogLastAtBySignature.get(signature) || 0;
  if (now - lastAt < MEDIA_LOG_THROTTLE_MS) return;
  mediaLogLastAtBySignature.set(signature, now);
  if (mediaLogLastAtBySignature.size > 128) {
    mediaLogLastAtBySignature.delete(mediaLogLastAtBySignature.keys().next().value);
  }
  console.warn(
    `[media] ${scope} raw=${stats.raw || 0} kept=${stats.kept || 0} ` +
      `droppedBlob=${stats.droppedUnresolvedBlob || 0} droppedHost=${stats.droppedDisallowedHost || 0} ` +
      `droppedEmpty=${stats.droppedEmpty || 0} kinds=${JSON.stringify(stats.droppedByKind || {})}` +
      ((stats.disallowedHosts || []).length ? ` hosts=${stats.disallowedHosts.join(",")}` : "")
  );
}

function hostnameOf(rawUrl) {
  try {
    return new URL(String(rawUrl || "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function gcd(a, b) {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

export function createStableId(prefix, seed) {
  const safePrefix = String(prefix || "id")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "") || "id";
  const digest = crypto.createHash("sha256").update(String(seed ?? "")).digest("hex").slice(0, 16);
  return `${safePrefix}_${digest}`;
}

export function computeAspectRatio(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return "";
  }
  const ratio = w / h;
  for (const preset of KNOWN_ASPECT_RATIOS) {
    if (Math.abs(ratio - preset.value) / preset.value <= 0.03) {
      return preset.label;
    }
  }
  const rw = Math.round(w);
  const rh = Math.round(h);
  if (rw <= 0 || rh <= 0) return "";
  const d = gcd(rw, rh);
  const nw = Math.round(rw / d);
  const nh = Math.round(rh / d);
  if (nw <= 32 && nh <= 32) {
    return `${nw}:${nh}`;
  }
  const scale = Math.max(w, h);
  const aw = Math.max(1, Math.round((w / scale) * 16));
  const ah = Math.max(1, Math.round((h / scale) * 16));
  const ad = gcd(aw, ah);
  return `${aw / ad}:${ah / ad}`;
}

export function parseHumanByteSize(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return Math.round(raw);
  }
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) {
    const n = Number(str);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  const match = str.match(/(\d+(?:\.\d+)?)\s*(bytes?|b|kib|kb|k|mib|mb|m|gib|gb|g|tib|tb|t)\b/i);
  if (!match) return null;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val < 0) return null;
  const unit = match[2].toLowerCase();
  const multipliers = {
    b: 1,
    byte: 1,
    bytes: 1,
    k: 1024,
    kb: 1024,
    kib: 1024,
    m: 1024 ** 2,
    mb: 1024 ** 2,
    mib: 1024 ** 2,
    g: 1024 ** 3,
    gb: 1024 ** 3,
    gib: 1024 ** 3,
    t: 1024 ** 4,
    tb: 1024 ** 4,
    tib: 1024 ** 4,
  };
  const mult = multipliers[unit];
  if (!mult) return null;
  const bytes = Math.round(val * mult);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

export function parseDurationSeconds(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return Math.round(raw * 10) / 10;
  }
  const str = String(raw).trim();
  if (!str) return null;

  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const n = Number(str);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 10) / 10 : null;
  }

  // HH:MM:SS or MM:SS
  const clockMatch = str.match(/(?:^|\s)(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?(?:\s|$)/);
  if (clockMatch) {
    if (clockMatch[3] !== undefined) {
      const total = Number(clockMatch[1]) * 3600 + Number(clockMatch[2]) * 60 + Number(clockMatch[3]);
      return Number.isFinite(total) ? Math.round(total * 10) / 10 : null;
    }
    const total = Number(clockMatch[1]) * 60 + Number(clockMatch[2]);
    return Number.isFinite(total) ? Math.round(total * 10) / 10 : null;
  }

  // English / Chinese compound durations: e.g. "1h 2m 8.5s", "Thought for 8.5 seconds", "12s" (Chinese duration units also parsed below)
  let totalSec = 0;
  let matchedAny = false;

  const hourRe = /(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|hr|h|小时|时)/gi;
  const minRe = /(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|min|m(?!s)|分钟|分)/gi;
  const secRe = /(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|sec|s|秒钟|秒)/gi;
  const msRe = /(\d+(?:\.\d+)?)\s*(?:milliseconds?|ms|毫秒)/gi;

  for (const m of str.matchAll(hourRe)) {
    totalSec += Number(m[1]) * 3600;
    matchedAny = true;
  }
  for (const m of str.matchAll(minRe)) {
    totalSec += Number(m[1]) * 60;
    matchedAny = true;
  }
  for (const m of str.matchAll(secRe)) {
    totalSec += Number(m[1]);
    matchedAny = true;
  }
  for (const m of str.matchAll(msRe)) {
    totalSec += Number(m[1]) / 1000;
    matchedAny = true;
  }

  if (!matchedAny || !Number.isFinite(totalSec) || totalSec < 0) return null;
  return Math.round(totalSec * 10) / 10;
}

export function extractSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\t\x00-\x1f\x7f]/.test(trimmed)) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
  if (parsed.username || parsed.password) return "";
  if (!parsed.hostname) return "";
  return parsed.toString();
}

export function classifyCanvasArtifact({
  content = "",
  language = "",
  kindHint = "",
  title = "",
  openable = false,
} = {}) {
  const text = String(content ?? "");
  const trimmed = text.trim();
  const normLang = String(language ?? "").trim().toLowerCase();
  const normHint = String(kindHint ?? "").trim().toLowerCase();
  const normTitle = String(title ?? "").trim().toLowerCase();

  // Collapsed / chip-only canvas without inline content
  if (!trimmed && (normHint === "chip" || openable)) {
    return {
      kind: "chip",
      language: normLang || "",
      isInteractive: false,
      openable: true,
    };
  }

  // Explicit Markdown document / inline-preview (never misclassify prose mentioning HTML/JSX tags as HTML GenUI)
  if (
    (normHint === "document" || normHint === "inline-doc") &&
    (normLang === "markdown" || normLang === "md" || !normLang) &&
    !/^\s*(?:<!doctype\s+html|<html\b)/i.test(trimmed)
  ) {
    return {
      kind: "document",
      language: "markdown",
      isInteractive: false,
      openable: true,
    };
  }

  const hasScriptTag = /<script\b/i.test(trimmed);
  const hasInteractiveControls =
    /<(?:button|input|select|textarea|form|canvas|details)\b/i.test(trimmed) ||
    /\bon(?:click|change|input|submit|keydown|keyup|pointerdown|mousemove|load)\s*=/i.test(trimmed) ||
    /\baddEventListener\s*\(/i.test(trimmed);

  const isReact =
    normHint === "react" ||
    normLang === "jsx" ||
    normLang === "tsx" ||
    normLang === "react" ||
    /\.(?:jsx|tsx)\b/.test(normTitle) ||
    /type\s*=\s*["']text\/babel["']/i.test(trimmed) ||
    /\b(?:ReactDOM\.(?:createRoot|render)|from\s+["']react["']|require\(["']react["']\)|React\.createElement|useState\s*\(|useEffect\s*\()\b/.test(
      trimmed
    );

  if (isReact) {
    return {
      kind: "react",
      language: normLang === "tsx" ? "tsx" : normLang === "html" && /<!doctype|<html/i.test(trimmed) ? "html" : "jsx",
      isInteractive: true,
      openable: true,
    };
  }

  const isChart =
    normHint === "chart" ||
    /\b(?:new\s+Chart\s*\(|Chart\.register|echarts\.init|Plotly\.(?:newPlot|react|plot)|vegaEmbed\s*\(|Highcharts\.chart|d3\.(?:select|selectAll|scaleLinear|scaleBand)|from\s+["']recharts["']|<ResponsiveContainer\b)/i.test(
      trimmed
    );

  if (isChart) {
    return {
      kind: "chart",
      language: normLang || (/<(?:!doctype|html|div|canvas|svg|script)\b/i.test(trimmed) ? "html" : "javascript"),
      isInteractive: true,
      openable: true,
    };
  }

  const isPureSvg =
    /^<\?xml[\s\S]*?<svg\b/i.test(trimmed) ||
    (/^<svg\b/i.test(trimmed) && /<\/svg>\s*$/i.test(trimmed) && !/<(?:!doctype|html|body)\b/i.test(trimmed));

  if (isPureSvg || (normHint === "svg" && !/<(?:!doctype|html|body)\b/i.test(trimmed))) {
    const svgInteractive =
      hasScriptTag ||
      /<(?:animate|animateTransform|animateMotion|set)\b/i.test(trimmed) ||
      /\bon(?:click|mouseover|mouseout|mouseenter|mouseleave|pointerdown)\s*=/i.test(trimmed);
    return {
      kind: "svg",
      language: "svg",
      isInteractive: svgInteractive,
      openable: true,
    };
  }

  const looksLikeHtmlDoc =
    normHint === "html" ||
    normHint === "genui" ||
    normLang === "html" ||
    normLang === "htm" ||
    /<!doctype\s+html/i.test(trimmed) ||
    /<html\b/i.test(trimmed) ||
    (/<(?:head|body|style|script|div|section|main|canvas)\b/i.test(trimmed) &&
      (hasScriptTag || hasInteractiveControls || /<style\b/i.test(trimmed)));

  if (looksLikeHtmlDoc) {
    return {
      kind: "html",
      language: "html",
      isInteractive: hasScriptTag || hasInteractiveControls || normHint === "genui",
      openable: true,
    };
  }

  const looksLikeMarkdownDoc =
    (!normLang || normLang === "text" || normLang === "plain") &&
    /^#{1,3}\s+\S/m.test(trimmed) &&
    (/(?:^|\n)\s*(?:[-*+]|\d+\.)\s+\S/.test(trimmed) || /\*\*[^*\n]+\*\*/.test(trimmed)) &&
    !/^\s*(?:import\s+|export\s+|function\s+|const\s+|class\s+|def\s+|#include\b|package\s+)/.test(trimmed);

  if (
    normHint === "document" ||
    normHint === "inline-doc" ||
    normLang === "markdown" ||
    normLang === "md" ||
    /\.(?:md|markdown)$/i.test(normTitle) ||
    looksLikeMarkdownDoc
  ) {
    return {
      kind: "document",
      language: "markdown",
      isInteractive: false,
      openable: true,
    };
  }

  if (normHint === "code" || normHint === "inline-code" || normLang) {
    return {
      kind: "code",
      language: normLang || "text",
      isInteractive: false,
      openable: true,
    };
  }

  if (normHint === "chip") {
    return {
      kind: "chip",
      language: "",
      isInteractive: false,
      openable: true,
    };
  }

  return {
    kind: "document",
    language: "markdown",
    isInteractive: false,
    openable: Boolean(openable || trimmed.length > 0),
  };
}

function truncateUtf8Bytes(str, maxBytes) {
  const s = String(str ?? "");
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  const buf = Buffer.from(s, "utf8").subarray(0, maxBytes);
  // Decode cleanly avoiding half-decoded trailing replacement characters where possible
  let end = buf.length;
  while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0 && (buf[end - 1] & 0x80) !== 0) {
    const lead = buf[end - 1];
    const expected =
      (lead & 0xf8) === 0xf0 ? 4 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xe0) === 0xc0 ? 2 : 1;
    if (buf.length - (end - 1) < expected) {
      end -= 1;
    }
  }
  return buf.subarray(0, Math.max(0, end)).toString("utf8");
}

export function inferMimeFromFilename(filename, fallback = "application/octet-stream") {
  // Compound archive suffixes first (report.tar.gz -> gzip, not octet).
  if (/\.tar\.gz$/i.test(String(filename || "").trim())) return "application/gzip";
  const clean = String(filename || "").trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot >= 0 && dot < clean.length - 1) {
    const ext = clean.slice(dot + 1);
    if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  }
  return fallback;
}

function inferKindFromMimeOrName(kindHint, mimeType, filename) {
  const k = String(kindHint || "").trim().toLowerCase();
  if (k === "image" || k === "video" || k === "audio" || k === "file") return k;
  const m = String(mimeType || "").trim().toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  const inferredMime = inferMimeFromFilename(filename, "");
  if (inferredMime.startsWith("image/")) return "image";
  if (inferredMime.startsWith("video/")) return "video";
  if (inferredMime.startsWith("audio/")) return "audio";
  return "file";
}

/**
 * Upgrade FIFE thumbnail resize suffixes (=w400-h400, =s512, =s512-rj, etc.)
 * on non-signed Google `lh*.googleusercontent.com/gg/` user-upload image URLs
 * to full-resolution `=s0`, returning the raw URL as fallback if `=s0` is ever
 * rejected. Signed `/rd-gg/`, `/rd-gg-dl/`, `/gg-dl/`, and `/rd-gg-film/` URLs
 * are left untouched.
 */
export function upgradeGoogleFifeUrl(rawUrl) {
  const url = String(rawUrl || "").trim();
  if (!url) return { url: "", fallbackUrl: "" };
  if (!/^https:\/\/lh\d+\.googleusercontent\.com\/gg\//i.test(url)) {
    return { url, fallbackUrl: "" };
  }
  const match = url.match(/^(https:\/\/lh\d+\.googleusercontent\.com\/gg\/[^=?#]+)=((?:[whs]\d+)[^/?#]*)([?#].*)?$/i);
  if (!match) return { url, fallbackUrl: "" };
  const [, base, params, suffix = ""] = match;
  if (/^s0$/i.test(params)) return { url, fallbackUrl: "" };
  return { url: `${base}=s0${suffix}`, fallbackUrl: url };
}

function invokeMediaTokenSigner(meta, options) {
  const {
    userId = "",
    slotId = "",
    runtime = null,
    signMediaToken: customSigner = null,
    secretHex,
    store,
    nowMs,
    ttlMs,
  } = options || {};

  const resolvedUserId = String(userId || "").trim();
  const resolvedSlotId = String(slotId || runtime?.slotId || "").trim();
  const upstreamUrl = String(meta?.url || "").trim();
  const kind = String(meta?.kind || "image").trim().toLowerCase();

  if (!isAllowedGoogleUrl(upstreamUrl)) return "";
  if (kind !== "image" && kind !== "video" && kind !== "audio" && kind !== "file") return "";

  const filename = sanitizeMediaFilename(
    meta?.filename,
    kind === "video" ? "video.mp4" : kind === "audio" ? "audio.mp3" : kind === "file" ? "file.bin" : "image.png"
  );
  const mimeType = sanitizeMimeType(
    meta?.mimeType,
    kind === "video"
      ? "video/mp4"
      : kind === "audio"
        ? "audio/mpeg"
        : kind === "file"
          ? "application/octet-stream"
          : "image/png"
  );

  let result = null;
  const fallbackUrl =
    meta?.fallbackUrl && isAllowedGoogleUrl(String(meta.fallbackUrl).trim()) && String(meta.fallbackUrl).trim() !== upstreamUrl
      ? String(meta.fallbackUrl).trim()
      : "";
  const slotKind = String(meta?.slotKind || "").trim();
  const turnIndex =
    Number.isInteger(Number(meta?.turnIndex)) && Number(meta.turnIndex) >= 0
      ? Number(meta.turnIndex)
      : Number.isInteger(Number(options?.turnIndex)) && Number(options.turnIndex) >= 0
        ? Number(options.turnIndex)
        : -1;
  const itemIndex =
    Number.isInteger(Number(meta?.itemIndex)) && Number(meta.itemIndex) >= 0
      ? Number(meta.itemIndex)
      : -1;
  const kindOrdinal =
    Number.isInteger(Number(meta?.kindOrdinal)) && Number(meta.kindOrdinal) >= 0
      ? Number(meta.kindOrdinal)
      : -1;
  const roleClaims = {
    ...(slotKind ? { slotKind } : {}),
    ...(turnIndex >= 0 ? { turnIndex } : {}),
    ...(itemIndex >= 0 ? { itemIndex } : {}),
    ...(kindOrdinal >= 0 ? { kindOrdinal } : {}),
  };
  try {
    if (typeof customSigner === "function") {
      if (customSigner === relaySignMediaToken || customSigner.length <= 1) {
        if (customSigner === relaySignMediaToken && (!resolvedUserId || !resolvedSlotId)) {
          return "";
        }
        result = customSigner({
          userId: resolvedUserId,
          slotId: resolvedSlotId,
          url: upstreamUrl,
          ...(fallbackUrl ? { fallbackUrl } : {}),
          kind,
          filename,
          mimeType,
          ttlMs,
          secretHex,
          nowMs,
          store,
          cid: options?.cid || "",
          mediaId: meta?.mediaId || "",
          shared: Boolean(options?.sharedRead),
          ownerUserId: options?.ownerUserId || "",
          ...roleClaims,
        });
      } else {
        result = customSigner(resolvedUserId, {
          slotId: resolvedSlotId,
          url: upstreamUrl,
          ...(fallbackUrl ? { fallbackUrl } : {}),
          kind,
          filename,
          mimeType,
          ttlMs,
          secretHex,
          nowMs,
          store,
          cid: options?.cid || "",
          mediaId: meta?.mediaId || "",
          shared: Boolean(options?.sharedRead),
          ownerUserId: options?.ownerUserId || "",
          ...roleClaims,
        });
      }
    } else if (typeof runtime?.signMediaToken === "function") {
      result = runtime.signMediaToken(resolvedUserId, {
        slotId: resolvedSlotId,
        url: upstreamUrl,
        ...(fallbackUrl ? { fallbackUrl } : {}),
        kind,
        filename,
        mimeType,
        cid: options?.cid || "",
        mediaId: meta?.mediaId || "",
        shared: Boolean(options?.sharedRead),
        ownerUserId: options?.ownerUserId || "",
        ...roleClaims,
      });
    } else {
      if (!resolvedUserId || !resolvedSlotId) return "";
      result = relaySignMediaToken({
        userId: resolvedUserId,
        slotId: resolvedSlotId,
        url: upstreamUrl,
        ...(fallbackUrl ? { fallbackUrl } : {}),
        kind,
        filename,
        mimeType,
        ttlMs,
        secretHex,
        nowMs,
        store,
        cid: options?.cid || "",
        mediaId: meta?.mediaId || "",
        shared: Boolean(options?.sharedRead),
        ownerUserId: options?.ownerUserId || "",
        ...roleClaims,
      });
    }
  } catch {
    return "";
  }

  if (typeof result === "string") {
    return result.startsWith("/api/gemini/media/") ? result : "";
  }
  if (result && typeof result === "object" && typeof result.streamUrl === "string") {
    return result.streamUrl.startsWith("/api/gemini/media/") ? result.streamUrl : "";
  }
  if (result && typeof result === "object" && typeof result.token === "string" && result.token) {
    return `/api/gemini/media/${encodeURIComponent(result.token)}`;
  }
  return "";
}

/**
 * Self-contained browser-context extraction engine.
 * Serialized into `BROWSER_TURN_EXTRACTOR_SCRIPT` so it has zero Node.js closure dependencies
 * and is directly syntax-checked by `node --check`.
 */
function __createBrowserTurnExtractor() {
  const HOST_CSS_RE = /<style\b[^>]*\bid\s*=\s*["']genui-host-injected-css["'][^>]*>[\s\S]*?<\/style>/gi;
  const HOST_BRIDGE_RE = /<script\b[^>]*\bdata-genui-host-bridge\b[^>]*>[\s\S]*?<\/script>/gi;
  let genUiSeq = 0;

  function assignUniqueGenUiKey(ifr) {
    if (!ifr || ifr.nodeType !== 1) return "";
    const existing =
      ifr.getAttribute("data-gem-genui-key") || ifr.getAttribute("data-gem-svg-key") || "";
    if (existing && /^[a-zA-Z0-9_-]{3,80}$/.test(existing)) {
      ifr.setAttribute("data-gem-genui-key", existing);
      return existing;
    }
    const doc = ifr.ownerDocument || (typeof document !== "undefined" ? document : null);
    if (doc && typeof doc.querySelectorAll === "function") {
      const existingCount = doc.querySelectorAll("iframe[data-gem-genui-key], iframe[data-gem-svg-key]").length;
      if (existingCount > genUiSeq) {
        genUiSeq = existingCount;
      }
    }
    let candidate = "";
    do {
      genUiSeq += 1;
      candidate = `gem_genui_${genUiSeq}`;
    } while (
      doc &&
      typeof doc.querySelector === "function" &&
      doc.querySelector(`iframe[data-gem-genui-key="${candidate}"], iframe[data-gem-svg-key="${candidate}"]`)
    );
    ifr.setAttribute("data-gem-genui-key", candidate);
    return candidate;
  }

  function pickPositiveDim(...candidates) {
    for (const c of candidates) {
      if (c === null || c === undefined || c === "") continue;
      if (typeof c === "string") {
        const s = c.trim();
        if (!s) continue;
        if (/[%a-zA-Z]/.test(s) && !/^\d+(?:\.\d+)?px$/i.test(s)) continue;
        const n = Number.parseFloat(s);
        if (Number.isFinite(n) && n > 0) return Math.round(n);
      } else {
        const n = Number(c);
        if (Number.isFinite(n) && n > 0) return Math.round(n);
      }
    }
    return 0;
  }

  function extractBgImageUrl(node) {
    if (!node || node.nodeType !== 1) return "";
    const targets = [node];
    if (node.querySelectorAll) {
      for (const child of node.querySelectorAll("[style*='background']")) {
        targets.push(child);
      }
    }
    for (const t of targets) {
      const styleVal = (t.style && t.style.backgroundImage) || t.getAttribute("style") || "";
      const m = String(styleVal).match(/url\(\s*["']?(https?:\/\/[^"')\s]+)["']?\s*\)/i);
      if (m && m[1]) return m[1].trim();
    }
    return "";
  }

  function findPrimaryMarkdownRoot(rootEl) {
    const selectors = [
      "model-response-content",
      "structured-content-container",
      "message-content",
      ".markdown",
    ];
    const excludedSelector =
      "model-thoughts, spark-thinking-steps, thinking-overlay, thinking-dots-animation, deep-research-plan, research-plan-card, .research-plan-card, .deep-research-plan, immersive-entry-chip, inline-preview";
    for (const sel of selectors) {
      const candidates = rootEl.querySelectorAll(sel);
      for (const el of candidates) {
        const excludedAncestor = el.closest ? el.closest(excludedSelector) : null;
        if (excludedAncestor && rootEl.contains(excludedAncestor) && excludedAncestor !== rootEl) {
          continue;
        }
        return el;
      }
    }
    return rootEl;
  }

  function safeLowerTag(el) {
    return el && el.tagName ? String(el.tagName).toLowerCase() : "";
  }

  function safeClassName(el) {
    if (!el) return "";
    if (typeof el.className === "string") return el.className;
    if (el.className && typeof el.className.baseVal === "string") return el.className.baseVal;
    return "";
  }

  function cleanTextNoIcons(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);
    clone
      .querySelectorAll("mat-icon, gem-icon, svg, .cdk-visually-hidden, .visually-hidden, .sr-only")
      .forEach((n) => n.remove());
    return String(clone.textContent || "").replace(/\s+/g, " ").trim();
  }

  function stripOuterTexDelimiters(raw) {
    let tex = String(raw || "").trim();
    if (!tex) return "";
    if (tex.startsWith("$$") && tex.endsWith("$$") && tex.length >= 4) {
      tex = tex.slice(2, -2).trim();
    } else if (tex.startsWith("\\[") && tex.endsWith("\\]") && tex.length >= 4) {
      tex = tex.slice(2, -2).trim();
    } else if (tex.startsWith("\\(") && tex.endsWith("\\)") && tex.length >= 4) {
      tex = tex.slice(2, -2).trim();
    } else if (tex.startsWith("$") && tex.endsWith("$") && tex.length >= 2 && !tex.slice(1, -1).includes("$")) {
      tex = tex.slice(1, -1).trim();
    }
    return tex;
  }

  function extractTexFromMathNode(node) {
    if (!node || node.nodeType !== 1) return "";
    const ann = node.querySelector('annotation[encoding="application/x-tex"], annotation[encoding="application/x-latex"]');
    if (ann && ann.textContent && ann.textContent.trim()) {
      return stripOuterTexDelimiters(ann.textContent);
    }
    const directAttr =
      node.getAttribute("data-math") ||
      node.getAttribute("data-tex") ||
      node.getAttribute("data-latex") ||
      "";
    if (directAttr.trim()) {
      return stripOuterTexDelimiters(directAttr);
    }
    const nestedAttrEl = node.querySelector("[data-math], [data-tex], [data-latex]");
    if (nestedAttrEl) {
      const nestedAttr =
        nestedAttrEl.getAttribute("data-math") ||
        nestedAttrEl.getAttribute("data-tex") ||
        nestedAttrEl.getAttribute("data-latex") ||
        "";
      if (nestedAttr.trim()) return stripOuterTexDelimiters(nestedAttr);
    }
    const mathScript = node.querySelector('script[type^="math/tex"]');
    if (mathScript && mathScript.textContent && mathScript.textContent.trim()) {
      return stripOuterTexDelimiters(mathScript.textContent);
    }
    return "";
  }

  function maxBacktickRun(str) {
    let maxRun = 0;
    let cur = 0;
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) === 96) {
        cur += 1;
        if (cur > maxRun) maxRun = cur;
      } else {
        cur = 0;
      }
    }
    return maxRun;
  }

  function extractRawCodeText(codeEl) {
    if (!codeEl) return "";
    const clone = codeEl.cloneNode(true);
    clone
      .querySelectorAll("button, mat-icon, gem-icon, .copy-button, .code-block-decoration, .line-number, .hljs-ln-numbers")
      .forEach((n) => n.remove());
    clone.querySelectorAll("br").forEach((br) => {
      br.replaceWith(codeEl.ownerDocument ? codeEl.ownerDocument.createTextNode("\n") : "\n");
    });
    const raw = clone.textContent != null ? clone.textContent : codeEl.innerText || "";
    return String(raw).replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
  }

  function findDeep(root, pred) {
    const stack = [root];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) continue;
      if (cur !== root && cur.nodeType === 1 && pred(cur)) return cur;
      if (cur.shadowRoot) stack.push(cur.shadowRoot);
      if (cur.children) {
        for (let i = cur.children.length - 1; i >= 0; i--) {
          stack.push(cur.children[i]);
        }
      }
    }
    return null;
  }

  // Bounded deep query: like querySelectorAll but descends into open
  // shadow roots (Gemini mounts some file chips inside shadow DOM).
  function findDeepAll(root, selector, maxNodes = 2000) {
    const out = [];
    const seen = new Set();
    let visited = 0;
    const stack = [root];
    while (stack.length > 0 && visited < maxNodes) {
      const cur = stack.pop();
      if (!cur) continue;
      visited += 1;
      if (cur !== root && cur.nodeType === 1) {
        let matches = false;
        try { matches = typeof cur.matches === "function" && cur.matches(selector); } catch {}
        if (matches && !seen.has(cur)) { seen.add(cur); out.push(cur); }
      }
      if (cur.shadowRoot) stack.push(cur.shadowRoot);
      if (cur.children) {
        for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
      }
    }
    return out;
  }

  function countShadowHosts(root, maxNodes = 2000) {
    let hosts = 0;
    let visited = 0;
    const stack = [root];
    while (stack.length > 0 && visited < maxNodes) {
      const cur = stack.pop();
      if (!cur) continue;
      visited += 1;
      if (cur.shadowRoot) { hosts += 1; stack.push(cur.shadowRoot); }
      if (cur.children) {
        for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
      }
    }
    return hosts;
  }

  function normalizeAlignValue(raw) {
    const v = String(raw || "").trim().toLowerCase();
    if (!v) return "";
    if (v === "left" || v === "start") return "left";
    if (v === "center" || v === "-webkit-center" || v === "-moz-center") return "center";
    if (v === "right" || v === "end" || v === "-webkit-right") return "right";
    return "";
  }

  function explicitAlignFromElement(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.style && el.style.textAlign) {
      const norm = normalizeAlignValue(el.style.textAlign);
      if (norm) return norm;
    }
    const attrAlign = el.getAttribute("align") || el.getAttribute("data-align") || "";
    if (attrAlign) {
      const norm = normalizeAlignValue(attrAlign);
      if (norm) return norm;
    }
    const cls = safeClassName(el);
    const clsMatch = cls.match(/(?:^|\s)(?:text|align|col|mat-column|cell)-?(left|center|right)(?:\s|$)/i);
    if (clsMatch) {
      return clsMatch[1].toLowerCase();
    }
    return "";
  }

  function computedAlignFromElement(el, isHeaderCell) {
    if (!el || el.nodeType !== 1) return "";
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    if (!view || typeof view.getComputedStyle !== "function") return "";
    try {
      const cs = view.getComputedStyle(el);
      const raw = String(cs && cs.textAlign ? cs.textAlign : "").trim().toLowerCase();
      if (isHeaderCell) {
        // Default <th> in Chromium is center/-internal-center, so only trust computed right/end on <th>
        if (raw === "right" || raw === "end") return "right";
        return "";
      }
      // Default <td> is start/left, so computed center/right/end comes from an intentional stylesheet rule
      if (raw === "center") return "center";
      if (raw === "right" || raw === "end") return "right";
    } catch {}
    return "";
  }

  function isLikelyAvatarUrl(url) {
    const s = String(url || "").toLowerCase();
    return (
      !s ||
      s.includes("avatar") ||
      s.includes("photo.jpg") ||
      s.includes("=s32") ||
      s.includes("=s48") ||
      s.includes("=s64-c") ||
      s.includes("googleg") ||
      s.includes("favicon") ||
      s.includes("drive-thirdparty.googleusercontent.com") ||
      s.includes("gstatic.com/lamda/") ||
      s.includes("ssl.gstatic.com/docs/doclist/images/")
    );
  }

  function isUiFileIconImg(imgEl) {
    if (!imgEl || imgEl.nodeType !== 1) return false;
    if (imgEl.closest && imgEl.closest("generated-file")) {
      return true;
    }
    const dt = String(imgEl.getAttribute("data-test-id") || "").toLowerCase();
    const cls = safeClassName(imgEl).toLowerCase();
    const alt = String(imgEl.getAttribute("alt") || "").trim();
    if (
      dt === "luminous-file-icon" ||
      cls.includes("luminous-file-icon") ||
      cls.includes("file-type-icon") ||
      cls.includes("file-icon-lr")
    ) {
      return true;
    }
    if (/^[a-z0-9_+-]{1,12}\s+icon$/i.test(alt)) {
      return true;
    }
    const rawSrc = String(imgEl.getAttribute("src") || imgEl.src || "").toLowerCase();
    return rawSrc.includes("drive-thirdparty.googleusercontent.com") || rawSrc.includes("gstatic.com/lamda/");
  }

  function pickUpstreamUrl(el, fallbackAnchors) {
    if (!el || el.nodeType !== 1) return "";
    const candidates = [
      el.getAttribute("data-original-src"),
      el.getAttribute("data-full-src"),
      el.getAttribute("data-upstream-url"),
      el.getAttribute("data-src"),
      el.getAttribute("src"),
      el.currentSrc,
      el.src,
    ];
    if (el.querySelector) {
      const sourceEl = el.querySelector("source[src]");
      if (sourceEl) {
        candidates.unshift(sourceEl.getAttribute("data-original-src"), sourceEl.getAttribute("src"), sourceEl.src);
      }
    }
    if (fallbackAnchors) {
      for (const a of fallbackAnchors) {
        if (a && a.href) candidates.push(a.href);
      }
    }
    for (const c of candidates) {
      const s = String(c || "").trim();
      if (s.startsWith("https://")) return s;
    }
    for (const c of candidates) {
      const s = String(c || "").trim();
      if (s.startsWith("http://")) return s;
    }
    const win =
      (el.ownerDocument && el.ownerDocument.defaultView) || (typeof window !== "undefined" ? window : null);
    const blobMap = win && win.__gemBlobUrlMap;
    if (blobMap && typeof blobMap.get === "function") {
      for (const c of candidates) {
        const s = String(c || "").trim();
        if (s.startsWith("blob:")) {
          const mapped = String(blobMap.get(s) || "").trim();
          if (mapped.startsWith("https://")) return mapped;
        }
      }
    }
    for (const c of candidates) {
      const s = String(c || "").trim();
      if (s.startsWith("blob:https://gemini.google.com/")) return s;
    }
    return "";
  }

  function isEmptyGenUiHostShell(srcdoc) {
    const s = String(srcdoc || "").trim();
    if (!s) return false;
    if (
      /Neutralize 100vh/i.test(s) &&
      /<div\s+id=["']app-root["'][^>]*>\s*<\/div>/i.test(s) &&
      !/<svg\b/i.test(s) &&
      !/<script\b[^>]*type=["']text\/babel["']/i.test(s)
    ) {
      return true;
    }
    return false;
  }

  function cleanGenUiSrcdoc(rawSrcdoc) {
    const cleaned = String(rawSrcdoc || "")
      .replace(HOST_CSS_RE, "")
      .replace(HOST_BRIDGE_RE, "")
      .trim();
    if (isEmptyGenUiHostShell(cleaned)) return "";
    return cleaned;
  }

  function tryExtractPureStaticSvg(srcdoc) {
    if (!srcdoc) return "";
    // If srcdoc contains ANY script or interactive UI controls or canvas, keep full interactive HTML!
    if (
      /<script\b/i.test(srcdoc) ||
      /<(?:button|input|select|textarea|form|canvas)\b/i.test(srcdoc) ||
      /\bon(?:click|change|input|submit|keydown|pointerdown|mousemove|load)\s*=/i.test(srcdoc)
    ) {
      return "";
    }
    const svgOpenIdx = srcdoc.search(/<svg\b/i);
    const svgCloseIdx = svgOpenIdx >= 0 ? srcdoc.lastIndexOf("</svg>") : -1;
    if (svgOpenIdx < 0 || svgCloseIdx <= svgOpenIdx) return "";

    // Check if body has substantive non-SVG text/elements outside the SVG
    const beforeSvg = srcdoc
      .slice(0, svgOpenIdx)
      .replace(/<!doctype[^>]*>/gi, "")
      .replace(/<head\b[\s\S]*?<\/head>/gi, "")
      .replace(/<style\b[\s\S]*?<\/style>/gi, "")
      .replace(/<\/?(?:html|body|div|main|section|figure)\b[^>]*>/gi, "")
      .trim();
    const afterSvg = srcdoc
      .slice(svgCloseIdx + 6)
      .replace(/<style\b[\s\S]*?<\/style>/gi, "")
      .replace(/<\/?(?:html|body|div|main|section|figure)\b[^>]*>/gi, "")
      .trim();
    if (beforeSvg.length > 0 || afterSvg.length > 0) {
      return "";
    }

    let rawSvg = srcdoc.slice(svgOpenIdx, svgCloseIdx + 6);
    const customStyles = [];
    const styleRe = /<style\b([^>]*)>([\s\S]*?)<\/style>/gi;
    let m;
    while ((m = styleRe.exec(srcdoc)) !== null) {
      const attrs = m[1] || "";
      const css = (m[2] || "").trim();
      if (attrs.includes("genui-host-injected-css")) continue;
      if (!css || css.length > 24000) continue;
      if (css.includes("body > div, body > section") && css.length < 350) continue;
      customStyles.push(css);
    }
    if (customStyles.length > 0 && !rawSvg.includes("data-gem-svg-style")) {
      const gtIdx = rawSvg.indexOf(">");
      if (gtIdx > 0) {
        rawSvg =
          rawSvg.slice(0, gtIdx + 1) +
          '<style data-gem-svg-style="1">' +
          customStyles.join("\n") +
          "</style>" +
          rawSvg.slice(gtIdx + 1);
      }
    }
    return rawSvg;
  }

  function detectRichCardType(node, href) {
    const tag = safeLowerTag(node);
    const cls = safeClassName(node).toLowerCase();
    const explicit = String(node.getAttribute("data-card-type") || node.getAttribute("data-rich-card") || "")
      .trim()
      .toLowerCase();
    if (explicit === "youtube" || explicit === "maps" || explicit === "workspace" || explicit === "web") {
      return explicit;
    }
    const urlLower = String(href || "").toLowerCase();
    if (
      tag === "youtube-card" ||
      tag === "yt-card" ||
      tag === "base-video" ||
      cls.includes("youtube-card") ||
      cls.includes("base-video-card") ||
      urlLower.includes("youtube.com/") ||
      urlLower.includes("youtu.be/")
    ) {
      return "youtube";
    }
    if (
      tag === "maps-card" ||
      tag === "place-card" ||
      tag === "map-place-card" ||
      cls.includes("maps-card") ||
      cls.includes("place-card") ||
      urlLower.includes("google.com/maps") ||
      urlLower.includes("maps.google.com") ||
      urlLower.includes("maps.app.goo.gl")
    ) {
      return "maps";
    }
    if (
      tag === "workspace-card" ||
      tag === "drive-card" ||
      tag === "docs-card" ||
      tag === "gmail-card" ||
      tag === "calendar-card" ||
      cls.includes("workspace-card") ||
      cls.includes("drive-card") ||
      /(?:docs|drive|sheets|slides|mail|calendar)\.google\.com\//.test(urlLower)
    ) {
      return "workspace";
    }
    if (
      tag === "remy-output-artifact-card" ||
      tag === "web-card" ||
      tag === "link-preview-card" ||
      tag === "rich-card" ||
      cls.includes("remy-output-artifact-card") ||
      cls.includes("rich-card") ||
      cls.includes("web-preview-card")
    ) {
      return "web";
    }
    return "";
  }

  function isRichCardElement(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = safeLowerTag(node);
    const cls = safeClassName(node).toLowerCase();
    if (
      tag === "youtube-card" ||
      tag === "yt-card" ||
      tag === "base-video" ||
      tag === "maps-card" ||
      tag === "place-card" ||
      tag === "map-place-card" ||
      tag === "workspace-card" ||
      tag === "drive-card" ||
      tag === "docs-card" ||
      tag === "gmail-card" ||
      tag === "calendar-card" ||
      tag === "remy-output-artifact-card" ||
      tag === "web-card" ||
      tag === "link-preview-card" ||
      tag === "rich-card"
    ) {
      return true;
    }
    if (node.hasAttribute("data-card-type") || node.hasAttribute("data-rich-card")) {
      return true;
    }
    return (
      cls.includes("youtube-card") ||
      cls.includes("base-video-card") ||
      cls.includes("maps-card") ||
      cls.includes("place-card") ||
      cls.includes("workspace-card") ||
      cls.includes("drive-card") ||
      cls.includes("remy-output-artifact-card") ||
      cls.includes("rich-card") ||
      cls.includes("web-preview-card")
    );
  }

  function isCitationSourceContainer(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = safeLowerTag(node);
    const cls = safeClassName(node).toLowerCase();
    return (
      tag === "sources-carousel" ||
      tag === "sources-carousel-inline" ||
      tag === "source-inline-chip" ||
      tag === "grounding-sources" ||
      tag === "source-card" ||
      tag === "citation-card" ||
      tag === "search-sources" ||
      cls.includes("sources-carousel") ||
      cls.includes("source-inline-chip") ||
      cls.includes("grounding-sources") ||
      cls.includes("grounding-attributions") ||
      cls.includes("citations-container") ||
      cls.includes("sources-list")
    );
  }

  function isDeepResearchPlanElement(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = safeLowerTag(node);
    const cls = safeClassName(node).toLowerCase();
    const testId = String(node.getAttribute("data-test-id") || "").toLowerCase();
    return (
      tag === "deep-research-plan" ||
      tag === "research-plan-card" ||
      tag === "agentic-plan-card" ||
      cls.includes("research-plan-card") ||
      cls.includes("deep-research-plan") ||
      testId.includes("research-plan")
    );
  }

  function isActionConfirmationElement(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = safeLowerTag(node);
    const cls = safeClassName(node).toLowerCase();
    return (
      tag === "remy-confirmation-card-v2" ||
      tag === "remy-confirmation-card" ||
      tag === "spark-waiting-for-user-banner" ||
      (cls.includes("action-card") && Boolean(node.querySelector && node.querySelector("remy-confirmation-card-v2, remy-confirmation-card")))
    );
  }

  function isInteractiveCardExcludedZone(node) {
    if (!node || node.nodeType !== 1 || typeof node.closest !== "function") return false;
    return Boolean(
      node.closest(
        "message-actions, .response-footer, .turn-actions, model-thoughts, spark-thinking-steps, thinking-overlay, thinking-dots-animation, remy-goal-status-footer, code-block, pre, code-execution, executable-code, python-code, tool-code, analysis-code, [class*='code-execution'], [class*='executable-code'], [class*='python-code'], [class*='tool-code'], generated-file, generated-image, single-image, immersive-entry-chip, inline-preview, genui-sandbox, sources-carousel, sources-carousel-inline, source-inline-chip, .source-inline-chip-container, grounding-sources, expansion-link, .ec-anchor, table-block, .table-footer, .table-block-component, .horizontal-scroll-wrapper, table, thead, tbody, tfoot, tr, td, th, deep-research-plan, research-plan-card, agentic-plan-card, base-carousel, base-video, .base-video-card, remy-output-artifact-card, .draft-switcher, draft-switcher, response-container-header, bard-sidenav, input-area-v2"
      )
    );
  }

  function isVisibleDomElement(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
      const st = typeof window !== "undefined" && typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
      if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) return false;
      if (typeof el.getBoundingClientRect === "function") {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) return false;
      }
    } catch {}
    return true;
  }

  function readCurrentElicitationStepFromCard(cardEl) {
    const title = cleanTextNoIcons(cardEl.querySelector(".card-title, #elicitation-card-question"));
    const pagText = cleanTextNoIcons(cardEl.querySelector(".pagination-text"));
    let currentStepIndex = 0;
    let totalSteps = 1;
    const pm = pagText.match(/(\d+)\s*(?:\/|of|／)\s*(\d+)/i);
    if (pm) {
      const cur = Number.parseInt(pm[1], 10);
      const tot = Number.parseInt(pm[2], 10);
      if (tot >= 1) {
        totalSteps = tot;
        currentStepIndex = Math.max(0, Math.min(tot - 1, cur - 1));
      }
    }
    const optionRows = Array.from(cardEl.querySelectorAll('.card-options .option-row, .card-options [role="option"]')).filter(
      isVisibleDomElement
    );
    const options = optionRows
      .map((row, idx) => {
        const prefixEl = row.querySelector(".option-prefix");
        const textEl = row.querySelector(".option-text");
        const prefix = prefixEl ? cleanTextNoIcons(prefixEl) : String(idx + 1);
        const label = textEl ? cleanTextNoIcons(textEl) : cleanTextNoIcons(row);
        if (!label) return null;
        const selected =
          row.getAttribute("aria-selected") === "true" ||
          row.getAttribute("aria-checked") === "true" ||
          safeClassName(row).toLowerCase().includes("selected");
        return { index: idx, prefix, label, selected };
      })
      .filter(Boolean);

    const hasCheckboxOption = optionRows.some(
      (row) =>
        Boolean(row.querySelector(".multi-checkbox, .multi-checkbox-wrapper")) ||
        !safeClassName(row).toLowerCase().includes("single-select")
    );
    const mode = options.length === 0 ? "text" : hasCheckboxOption ? "multi" : "single";
    const textareaEl = cardEl.querySelector("textarea.elicitation-custom-input, .elicitation-input-footer textarea, textarea");
    const allowCustomInput = Boolean(textareaEl && isVisibleDomElement(textareaEl));
    const customInputPlaceholder = textareaEl
      ? String(textareaEl.getAttribute("placeholder") || textareaEl.getAttribute("aria-label") || "").trim()
      : "";
    const customInputValue = textareaEl ? String(textareaEl.value ?? "").trim() : "";

    const footerBtns = Array.from(cardEl.querySelectorAll(".footer-actions button")).filter(isVisibleDomElement);
    const primaryFooterBtn = footerBtns[footerBtns.length - 1] || null;
    const submitLabel = primaryFooterBtn ? cleanTextNoIcons(primaryFooterBtn) : "Submit";
    const closeBtn = cardEl.querySelector(
      '.card-actions button[aria-label*="Close" i], .card-actions button[aria-label*="关闭"], .card-actions gem-icon-button[fonticonname="close"] button'
    );
    const dismissible = Boolean(closeBtn && isVisibleDomElement(closeBtn));
    const dismissLabel = closeBtn ? String(closeBtn.getAttribute("aria-label") || "Close").trim() : "Close";

    return {
      title,
      currentStepIndex,
      totalSteps,
      mode,
      options,
      allowCustomInput,
      customInputPlaceholder,
      customInputValue,
      submitLabel,
      dismissible,
      dismissLabel,
    };
  }

  function extractElicitationCardFromElement(cardEl) {
    if (!cardEl || cardEl.nodeType !== 1 || !isVisibleDomElement(cardEl)) return null;
    const step = readCurrentElicitationStepFromCard(cardEl);
    if (!step.title && step.options.length === 0 && !step.allowCustomInput) return null;

    let questions = null;
    const cached = cardEl.__gemMultiStepCache;
    if (
      cached &&
      Array.isArray(cached.questions) &&
      cached.questions.length === step.totalSteps &&
      step.totalSteps > 1 &&
      cached.questions[step.currentStepIndex]?.title === step.title
    ) {
      questions = cached.questions.map((q, idx) =>
        idx === step.currentStepIndex
          ? {
              index: idx,
              title: step.title,
              mode: step.mode,
              options: step.options,
              allowCustomInput: step.allowCustomInput,
              customInputPlaceholder: step.customInputPlaceholder,
              customInputValue: step.customInputValue,
            }
          : q
      );
    }
    if (!questions) {
      questions = [
        {
          index: step.currentStepIndex,
          title: step.title || "Choose an option to continue",
          mode: step.mode,
          options: step.options,
          allowCustomInput: step.allowCustomInput,
          customInputPlaceholder: step.customInputPlaceholder,
          customInputValue: step.customInputValue,
        },
      ];
    }

    const actions = step.options.map((o, idx) => ({
      index: idx,
      label: o.label.slice(0, 80),
      ariaLabel: o.label.slice(0, 120),
      variant: "secondary",
      role: "option",
      disabled: false,
    }));
    actions.push({
      index: actions.length,
      label: step.submitLabel || "Submit",
      ariaLabel: step.submitLabel || "Submit",
      variant: "primary",
      role: "confirm",
      disabled: false,
    });

    return {
      sourceTag: "remy-elicitation-card",
      kind: "elicitation",
      status: "pending",
      nonBlocking: false,
      dismissible: step.dismissible,
      dismissLabel: step.dismissLabel,
      submitLabel: step.submitLabel || "Submit",
      title: questions[0]?.title || step.title || "Choose an option to continue",
      body: "",
      codeBlock: "",
      iconUrl: "",
      links: [],
      actions,
      inputs: step.allowCustomInput
        ? [
            {
              index: 0,
              type: "textarea",
              name: "custom_answer",
              label: "",
              placeholder: step.customInputPlaceholder || "Add another answer",
              value: step.customInputValue,
              checked: false,
            },
          ]
        : [],
      elicitation: {
        currentStepIndex: step.currentStepIndex,
        totalSteps: step.totalSteps,
        questions,
      },
      isRemyConfirm: false,
    };
  }

  function extractInteractiveCardFromElement(cardEl, { cardKindHint = "" } = {}) {
    if (!cardEl || cardEl.nodeType !== 1 || !isVisibleDomElement(cardEl)) return null;
    if (isInteractiveCardExcludedZone(cardEl)) return null;
    const tag = safeLowerTag(cardEl);
    const cls = safeClassName(cardEl).toLowerCase();

    // Dedicated 1:1 extractor for official bottom-docked <remy-elicitation-card>
    if (tag === "remy-elicitation-card") {
      return extractElicitationCardFromElement(cardEl);
    }

    // Dedicated extractor for <remy-scheduled-task-chip>: informational created schedule badge (NEVER pending waitingForUser!)
    if (tag === "remy-scheduled-task-chip") {
      const chipTitle = cleanTextNoIcons(cardEl.querySelector('[data-test-id="header-title"], .title'));
      const freq = cleanTextNoIcons(cardEl.querySelector('[data-test-id="frequency-badge"], .frequency-badge'));
      if (!chipTitle) return null;
      let scheduledTaskId = "";
      try {
        const jslogEl = cardEl.querySelector("[jslog]") || cardEl;
        const jslog = String(jslogEl.getAttribute("jslog") || "");
        const bm = jslog.match(/BardVeMetadataKey:([A-Za-z0-9+/=_-]+)/);
        if (bm && typeof atob === "function") {
          const decoded = atob(bm[1].replace(/-/g, "+").replace(/_/g, "/"));
          const um = decoded.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
          if (um) scheduledTaskId = um[0].toLowerCase();
        }
      } catch {}
      return {
        sourceTag: "remy-scheduled-task-chip",
        kind: "scheduled_task",
        status: "resolved",
        nonBlocking: true,
        ...(scheduledTaskId ? { scheduledTaskId } : {}),
        title: chipTitle,
        body: freq,
        codeBlock: "",
        iconUrl: "",
        links: [],
        actions: [],
        inputs: [],
        isRemyConfirm: false,
      };
    }

    // Dedicated extractor for <elicitations> / .elicitations-container (2026 Luminous non-blocking prompt suggestions)
    if (
      tag === "elicitations" ||
      cls.includes("elicitations-container") ||
      Boolean(cardEl.querySelector("button.elicitation-item"))
    ) {
      const headingEl = cardEl.querySelector(".elicitations-message, [role='heading'], h2, h3, h4");
      const fuText = headingEl ? cleanTextNoIcons(headingEl) : "";
      const fuBtns = Array.from(cardEl.querySelectorAll("button.elicitation-item, button")).filter((b) => {
        if (!isVisibleDomElement(b)) return false;
        const lbl = cleanTextNoIcons(b.querySelector(".elicitation-label") || b);
        return Boolean(lbl);
      });
      if (fuBtns.length === 0) return null;
      return {
        sourceTag: "elicitations",
        kind: "follow_up",
        status: "pending",
        nonBlocking: true,
        title: fuText || "Follow up",
        body: "",
        codeBlock: "",
        iconUrl: "",
        links: [],
        actions: fuBtns.map((b, idx) => ({
          index: idx,
          label: cleanTextNoIcons(b.querySelector(".elicitation-label") || b),
          ariaLabel: String(b.getAttribute("aria-label") || "").trim(),
          variant: "secondary",
          role: "option",
          disabled: Boolean(b.disabled || b.getAttribute("aria-disabled") === "true"),
        })),
        inputs: [],
        isRemyConfirm: false,
      };
    }

    // Dedicated extractor for <follow-up>: non-blocking suggested follow-up prompt card
    if (tag === "follow-up") {
      const fuText = cleanTextNoIcons(cardEl.querySelector(".follow-up-text"));
      const fuBtns = Array.from(cardEl.querySelectorAll(".follow-up-button-container button, button")).filter(
        (b) => isVisibleDomElement(b) && cleanTextNoIcons(b)
      );
      if (fuBtns.length === 0) return null;
      return {
        sourceTag: "follow-up",
        kind: "follow_up",
        status: "pending",
        nonBlocking: true,
        title: fuText || "Follow up",
        body: "",
        codeBlock: "",
        iconUrl: "",
        links: [],
        actions: fuBtns.map((b, idx) => ({
          index: idx,
          label: cleanTextNoIcons(b),
          ariaLabel: String(b.getAttribute("aria-label") || "").trim(),
          variant: idx === 0 ? "primary" : "secondary",
          role: "option",
          disabled: Boolean(b.disabled || b.getAttribute("aria-disabled") === "true"),
        })),
        inputs: [],
        isRemyConfirm: false,
      };
    }

    // Dedicated clean extractor for <gmail-v2> draft inside <action-card>
    const gmailEl = tag === "gmail-v2" ? cardEl : cardEl.querySelector("gmail-v2");
    if (gmailEl) {
      const recipientChips = Array.from(
        gmailEl.querySelectorAll("mat-chip, mat-chip-row, .recipient-chip, [data-test-id*='recipient']")
      )
        .map((c) => cleanTextNoIcons(c))
        .filter((s) => s && s.includes("@"));
      const uniqRecipients = [...new Set(recipientChips)];
      const rawInputs = Array.from(
        gmailEl.querySelectorAll('input:not([type="hidden"]):not([type="file"]), textarea')
      ).filter(isVisibleDomElement);
      const gmailInputs = rawInputs.map((inp, idx) => {
        const inpTag = safeLowerTag(inp);
        const aria = String(inp.getAttribute("aria-label") || "").trim();
        const ph = String(inp.getAttribute("placeholder") || "").trim();
        let val = String(inp.value ?? "").trim();
        if (!val && /to recipients/i.test(aria) && uniqRecipients.length > 0) {
          val = uniqRecipients.join(", ");
        }
        return {
          index: idx,
          type: inpTag === "textarea" ? "textarea" : "text",
          name: String(inp.getAttribute("name") || aria || "").trim().slice(0, 64),
          label: aria || ph,
          placeholder: ph,
          value: val,
          checked: false,
        };
      });
      const gmailBtns = Array.from(gmailEl.querySelectorAll("button")).filter((b) => {
        if (!isVisibleDomElement(b)) return false;
        const lbl = cleanTextNoIcons(b);
        if (!lbl || lbl.length > 60) return false;
        if (/^(cc|bcc|copy|复制|undo|redo|attach|help me write|more send options)$/i.test(lbl)) return false;
        return true;
      });
      const iconImg = cardEl.querySelector("img[src]");
      const iconUrl = iconImg ? String(iconImg.getAttribute("src") || iconImg.src || "").trim() : "";
      if (gmailBtns.length > 0 || gmailInputs.length > 0) {
        return {
          sourceTag: "gmail-v2",
          kind: "permission",
          status: gmailBtns.some((b) => !b.disabled && b.getAttribute("aria-disabled") !== "true") ? "pending" : "resolved",
          nonBlocking: false,
          title: "Gmail draft",
          body: uniqRecipients.length > 0 ? `Recipients: ${uniqRecipients.join(", ")}` : "",
          codeBlock: "",
          iconUrl: /^https?:\/\//i.test(iconUrl) ? iconUrl : "",
          links: [],
          actions: gmailBtns.map((b, idx) => ({
            index: idx,
            label: cleanTextNoIcons(b),
            ariaLabel: String(b.getAttribute("aria-label") || "").trim(),
            variant: /send|发送/i.test(cleanTextNoIcons(b)) || idx === gmailBtns.length - 1 ? "primary" : "secondary",
            role: /send|发送/i.test(cleanTextNoIcons(b)) ? "confirm" : "option",
            disabled: Boolean(b.disabled || b.getAttribute("aria-disabled") === "true"),
          })),
          inputs: gmailInputs,
          isRemyConfirm: false,
        };
      }
    }

    const effectiveSourceTag = (() => {
      const GENERIC_WRAPPERS = new Set([
        "action-card",
        "mat-dialog-container",
        "div",
        "section",
        "article",
        "dialog",
        "gem-banner",
        "dialog-card",
      ]);
      if (!GENERIC_WRAPPERS.has(tag)) return tag;
      const innerSemantic = cardEl.querySelector(
        "drive-share-confirmation-dialog, bard-mcp-tool-confirm-dialog, custom-mcp-app-consent-dialog, tool-authorization-dialog, remy-mandate-expired-dialog, extension-opt-in, workspace-extension-opt-in, mcp-consent-card, tool-consent-card, inline-consent-card, workspace-inline-consent-card, photos-consent-card, actuation-consent-card, remy-webview-authorization-card, remy-closed-mandate-card, remy-confirmation-card-v2, remy-confirmation-card, automation-plan-card, agentic-confirmation-widget, opt-in-card, consent-card, permission-card"
      );
      return innerSemantic ? safeLowerTag(innerSemantic) : tag;
    })();

    // Collect clickable action buttons inside this card (excluding tiny icon-only chrome/close/expand/copy buttons)
    const rawButtons = Array.from(
      cardEl.querySelectorAll('button, [role="button"], a[role="button"]')
    ).filter((btn) => {
      if (!isVisibleDomElement(btn)) return false;
      if (isInteractiveCardExcludedZone(btn)) return false;
      if (btn.closest("code-block, pre, message-actions, .response-footer")) return false;
      const label = cleanTextNoIcons(btn);
      if (!label || label.length > 80) return false;
      const isDriveShareConfirm = effectiveSourceTag === "drive-share-confirmation-dialog";
      if (
        /^(copy|复制|expand|collapse|展开|收起|show more|show less|see more|see less|show code|hide code|show output|hide output|显示代码|隐藏代码|更多|close|关闭|thumb|like|dislike|listen)$/i.test(label) ||
        (!isDriveShareConfirm && /^share$/i.test(label))
      ) {
        return false;
      }
      return true;
    });

    // Deduplicate nested button/role=button wrappers
    const actionButtons = [];
    for (const btn of rawButtons) {
      if (rawButtons.some((other) => other !== btn && other.contains(btn))) continue;
      actionButtons.push(btn);
    }

    // Collect optional inline inputs (text / textarea / radio / checkbox) inside elicitation/clarification cards
    const inputs = [];
    const rawInputs = Array.from(
      cardEl.querySelectorAll('input:not([type="hidden"]):not([type="file"]), textarea, select')
    ).filter((inp) => isVisibleDomElement(inp) && !isInteractiveCardExcludedZone(inp));
    rawInputs.forEach((inp, idx) => {
      const inpTag = safeLowerTag(inp);
      const inpType = inpTag === "textarea" ? "textarea" : inpTag === "select" ? "select" : String(inp.getAttribute("type") || "text").toLowerCase();
      const id = inp.getAttribute("id") || "";
      const labelEl = id ? cardEl.querySelector(`label[for="${CSS?.escape ? CSS.escape(id) : id}"]`) : inp.closest("label");
      const label =
        (labelEl ? cleanTextNoIcons(labelEl) : "") ||
        String(inp.getAttribute("aria-label") || inp.getAttribute("placeholder") || "").trim();
      inputs.push({
        index: idx,
        type: inpType,
        name: String(inp.getAttribute("name") || "").trim(),
        label,
        placeholder: String(inp.getAttribute("placeholder") || "").trim(),
        value: String(inp.value ?? "").trim(),
        checked: Boolean(inp.checked),
      });
    });

    if (actionButtons.length === 0 && inputs.length === 0) return null;
    if (actionButtons.length > 10) return null;

    // Extract title
    const titleEl = cardEl.querySelector(
      "[data-test-id='gem-banner-title-slot'] .header-text, .v2-header .header-text, .banner-title, .card-title, .consent-title, [data-test-id='mcp-consent-card-title'], .task-title, .cart-title, .final-response-title, .extension-name, .header-title, .dialog-title, [mat-dialog-title], h1, h2, h3, h4, strong"
    );
    let title = titleEl && !actionButtons.some((b) => b.contains(titleEl)) ? cleanTextNoIcons(titleEl) : "";

    // Extract code/command block if present
    const codeEl = cardEl.querySelector(".detail-container .detail-body, .collapsed-details .detail-body, pre, code");
    const codeBlock = codeEl && !actionButtons.some((b) => b.contains(codeEl)) ? String(codeEl.textContent || "").trim() : "";

    // Extract links (e.g. "Learn more", "Review risks")
    const links = [];
    const seenLinkUrls = new Set();
    for (const a of cardEl.querySelectorAll("a[href]")) {
      if (actionButtons.includes(a) || actionButtons.some((b) => b.contains(a))) continue;
      const href = String(a.href || a.getAttribute("href") || "").trim();
      const lbl = cleanTextNoIcons(a);
      if (!href || !/^https?:\/\//i.test(href) || seenLinkUrls.has(href)) continue;
      seenLinkUrls.add(href);
      links.push({ label: lbl || "Learn more", url: href });
    }

    // Extract clean body text excluding title, buttons, code block, hidden export blocks, and icons
    const bodyClone = cardEl.cloneNode(true);
    bodyClone
      .querySelectorAll(
        'button, [role="button"], mat-icon, gem-icon, svg, style, script, pre, code, gmail-v2-export-block, .detail-container, .button-group, .button-row, .actions, .cdk-visually-hidden'
      )
      .forEach((n) => n.remove());
    let bodyText = String(bodyClone.textContent || "").replace(/\s+/g, " ").trim();
    if (title && bodyText.startsWith(title)) {
      bodyText = bodyText.slice(title.length).replace(/^[\s:：\-–—]+/, "").trim();
    }
    for (const lnk of links) {
      if (lnk.label && bodyText.endsWith(lnk.label)) {
        bodyText = bodyText.slice(0, bodyText.length - lnk.label.length).trim();
      }
    }
    if (!title && bodyText) {
      const firstSentence = bodyText.split(/[。\n!?]/)[0].trim();
      if (firstSentence.length > 0 && firstSentence.length <= 64) {
        title = firstSentence;
        bodyText = bodyText.slice(firstSentence.length).replace(/^[。\s:：]+/, "").trim();
      }
    }
    if (bodyText.length > 600) bodyText = bodyText.slice(0, 600) + "…";

    const isBtnDisabled = (b) =>
      Boolean(b.disabled || b.getAttribute("aria-disabled") === "true" || b.hasAttribute("disabled"));
    const actions = actionButtons.map((btn, idx) => {
      const lbl = cleanTextNoIcons(btn);
      const bCls = safeClassName(btn).toLowerCase();
      const parentCls = safeClassName(btn.parentElement).toLowerCase();
      const aria = String(btn.getAttribute("aria-label") || "").trim();
      const isDismiss =
        /^(no thanks|not now|cancel|deny|don'?t allow|do not allow|decline|decline all|skip|dismiss|reject|later|取消|不用了|拒绝|不允许|跳过|暂不)$/i.test(lbl) ||
        bCls.includes("secondary") ||
        bCls.includes("deny") ||
        bCls.includes("cancel") ||
        parentCls.includes("secondary-button");
      const isPrimary =
        !isDismiss &&
        (bCls.includes("primary") ||
          bCls.includes("filled") ||
          bCls.includes("accent") ||
          bCls.includes("authorize") ||
          bCls.includes("continue") ||
          bCls.includes("confirm") ||
          bCls.includes("mdc-button--unelevated") ||
          bCls.includes("mat-flat-button") ||
          parentCls.includes("primary-button") ||
          /^(connect|allow|allow once|allow this time|allow always|always allow|allow for this (?:chat|conversation|session)|allow all|allow access|authorize|confirm|confirm all|approve|approve all|continue|let'?s go|turn on|enable|accept|grant|grant access|permit|trust|i agree|agree|submit|yes|proceed|start|start research|try again|连接|允许|本次允许|允许一次|始终允许|总是允许|在此对话中允许|全部允许|允许访问|授权|确认|确认全部|同意|继续|开启|启用|接受|提交|是|开始|开始研究|重试)$/i.test(lbl) ||
          (actionButtons.length === 2 && idx === 1));
      return {
        index: idx,
        label: lbl,
        ariaLabel: aria,
        variant: isPrimary ? "primary" : "secondary",
        role: isDismiss ? "dismiss" : isPrimary ? "confirm" : "option",
        disabled: isBtnDisabled(btn),
      };
    });

    const isPending = actions.some((a) => !a.disabled) || inputs.length > 0;
    const isRemyConfirm =
      tag === "remy-confirmation-card-v2" ||
      tag === "remy-confirmation-card" ||
      Boolean(cardEl.querySelector("remy-confirmation-card-v2, remy-confirmation-card"));
    const hasExplicitConsentAction = actions.some(
      (a) =>
        a.role === "confirm" &&
        /allow|authorize|connect|approve|confirm|turn on|enable|accept|grant|permit|允许|授权|连接|同意|确认|开启|启用/i.test(a.label)
    );
    const kind =
      cardKindHint ||
      (isRemyConfirm
        ? "confirmation"
        : /permission|connect|turn on|enable|google drive|gmail|workspace|extension|plugin|consent|authorize|actuation|mcp|授权|权限|连接|开启|插件|扩展/i.test(
              `${tag} ${title} ${bodyText} ${actions.map((a) => a.label).join(" ")}`
            )
          ? "permission"
          : inputs.length > 0
            ? "elicitation"
            : actions.length >= 3 && !hasExplicitConsentAction
              ? "choice"
              : "confirmation");

    // Extract optional icon/logo src if present (e.g. Google Drive triangle logo)
    const iconImg = cardEl.querySelector("img[src]");
    const iconUrl = iconImg ? String(iconImg.getAttribute("src") || iconImg.src || "").trim() : "";

    return {
      sourceTag: effectiveSourceTag,
      kind,
      status: isPending ? "pending" : "resolved",
      nonBlocking: false,
      title: title || "Confirmation required",
      body: bodyText,
      codeBlock,
      iconUrl: /^https?:\/\//i.test(iconUrl) ? iconUrl : "",
      links,
      actions,
      inputs,
      isRemyConfirm,
    };
  }

  function extractUserTurnElement(uq) {
    if (!uq || uq.nodeType !== 1) {
      return { role: "user", markdown: "", userAttachments: [], turnActions: { canEdit: true } };
    }

    const userAttachments = [];
    const seenUrls = new Set();
    const seenNodes = new WeakSet();

    // First process structured attachment containers so child <img> is paired with filename & size metadata
    const attachmentSelector = [
      "[data-test-id='uploaded-file']",
      "[data-test-id*='file']",
      "[data-test-id*='attachment']",
      ".new-file-preview-container",
      ".new-file-preview-file",
      ".file-preview",
      ".attachment-card",
      ".uploaded-image",
      "user-query-file-preview",
      "file-preview-chip",
    ].join(", ");

    const addAttachment = (el) => {
      if (!el || seenNodes.has(el)) return;
      seenNodes.add(el);
      if (el.querySelectorAll) {
        el.querySelectorAll(attachmentSelector).forEach((nested) => seenNodes.add(nested));
      }

      const rawImg = safeLowerTag(el) === "img" ? el : el.querySelector && el.querySelector("img");
      const fileTypeIcon = rawImg && isUiFileIconImg(rawImg) ? rawImg : null;
      const img = fileTypeIcon ? null : rawImg;
      const video = safeLowerTag(el) === "video" ? el : el.querySelector && el.querySelector("video");
      const audio = safeLowerTag(el) === "audio" ? el : el.querySelector && el.querySelector("audio");
      const anchor = safeLowerTag(el) === "a" ? el : el.querySelector && el.querySelector("a[href]");

      if (rawImg) seenNodes.add(rawImg);
      if (video) seenNodes.add(video);
      if (audio) seenNodes.add(audio);

      let upstreamUrl = "";
      let kindHint = String(el.getAttribute("data-kind") || "").trim().toLowerCase();
      let iconDerivedMime = "";
      if (fileTypeIcon) {
        const iconSrc = String(fileTypeIcon.getAttribute("src") || fileTypeIcon.src || "");
        const tm = iconSrc.match(/\/type\/([a-z0-9.+-]+\/[a-z0-9.+-]+)/i);
        if (tm && tm[1]) iconDerivedMime = tm[1].toLowerCase();
        kindHint = kindHint || "file";
      }

      if (video) {
        upstreamUrl = pickUpstreamUrl(video, anchor ? [anchor] : []);
        kindHint = kindHint || "video";
      } else if (audio) {
        upstreamUrl = pickUpstreamUrl(audio, anchor ? [anchor] : []);
        kindHint = kindHint || "audio";
      } else if (img) {
        const candidateUrl = pickUpstreamUrl(img, anchor ? [anchor] : []);
        if (candidateUrl && isLikelyAvatarUrl(candidateUrl) && safeLowerTag(el) === "img") {
          return;
        }
        if (el.closest && el.closest(".avatar, .user-avatar, [data-test-id='user-avatar']")) {
          return;
        }
        upstreamUrl = candidateUrl;
        kindHint = kindHint || "image";
      } else {
        const bgUrl = extractBgImageUrl(el);
        if (
          bgUrl &&
          !isLikelyAvatarUrl(bgUrl) &&
          !(el.closest && el.closest(".avatar, .user-avatar, [data-test-id='user-avatar']"))
        ) {
          upstreamUrl = bgUrl;
          kindHint = kindHint || "image";
        } else if (anchor) {
          const href = String(anchor.href || anchor.getAttribute("href") || "").trim();
          if (href.startsWith("https://") || href.startsWith("http://")) {
            upstreamUrl = href;
          }
        }
      }

      if (upstreamUrl && seenUrls.has(upstreamUrl)) return;

      const fileBtn =
        safeLowerTag(el) === "button" && safeClassName(el).includes("new-file-preview-file")
          ? el
          : el.querySelector && el.querySelector(".new-file-preview-file[aria-label], button[aria-label]");
      const nameEl =
        el.querySelector &&
        el.querySelector("[data-test-id='filename-label'], .filename-label, .file-name, .attachment-name, .filename, .title");
      const sizeEl = el.querySelector && el.querySelector(".file-size, .attachment-size, .filesize, .size");

      const cleanAttachmentLabel = (raw) => {
        const s = String(raw || "").trim();
        if (!s) return "";
        if (/^(?:show|open|view|preview)\s+(?:the\s+)?uploaded\s+(?:image|file|photo)|lightbox|查看大图|预览图片/i.test(s)) {
          return "";
        }
        return s;
      };
      let name =
        cleanAttachmentLabel(el.getAttribute("data-file-name")) ||
        cleanAttachmentLabel(el.getAttribute("data-filename")) ||
        cleanAttachmentLabel(el.getAttribute("data-name")) ||
        cleanAttachmentLabel(fileBtn ? fileBtn.getAttribute("aria-label") || "" : "") ||
        cleanAttachmentLabel(nameEl ? cleanTextNoIcons(nameEl) : "") ||
        cleanAttachmentLabel(img ? img.getAttribute("alt") || img.getAttribute("title") || "" : "") ||
        cleanAttachmentLabel(el.getAttribute("title")) ||
        cleanAttachmentLabel(el.getAttribute("aria-label")) ||
        "";

      const rawSize =
        el.getAttribute("data-file-size") ||
        el.getAttribute("data-size") ||
        (img ? img.getAttribute("data-file-size") || img.getAttribute("data-size") : "") ||
        (sizeEl ? cleanTextNoIcons(sizeEl) : "") ||
        "";

      if (!name) {
        const cloned = el.cloneNode(true);
        if (cloned.querySelectorAll) {
          cloned
            .querySelectorAll("button, mat-icon, gem-icon, svg, .file-size, .attachment-size, .filesize, .size")
            .forEach((n) => n.remove());
        }
        name = String(cloned.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
      }

      const mimeType =
        el.getAttribute("data-mime-type") ||
        el.getAttribute("data-mime") ||
        iconDerivedMime ||
        (img ? img.getAttribute("data-mime-type") : "") ||
        (video ? video.getAttribute("data-mime-type") || video.querySelector("source")?.getAttribute("type") : "") ||
        (audio ? audio.getAttribute("data-mime-type") || audio.querySelector("source")?.getAttribute("type") : "") ||
        "";

      // Extract size embedded in text if rawSize wasn't explicitly found
      let sizeCandidate = rawSize;
      if (!sizeCandidate && el.textContent) {
        const sizeMatch = String(el.textContent).match(/\b(\d+(?:\.\d+)?\s*(?:bytes?|b|kib|kb|mib|mb|gib|gb))\b/i);
        if (sizeMatch) sizeCandidate = sizeMatch[1];
      }

      if (!name && !upstreamUrl) return;
      if (upstreamUrl) seenUrls.add(upstreamUrl);

      userAttachments.push({
        kind: kindHint || (img ? "image" : video ? "video" : audio ? "audio" : "file"),
        name: name || (kindHint === "image" ? "uploaded-image.png" : "attachment.bin"),
        mimeType: mimeType || "",
        size: sizeCandidate || null,
        upstreamUrl,
      });
    };

    for (const chip of uq.querySelectorAll(attachmentSelector)) {
      addAttachment(chip);
    }
    // Then capture any standalone uploaded images/video/audio inside user-query
    for (const mediaEl of uq.querySelectorAll("img, video, audio")) {
      if (seenNodes.has(mediaEl)) continue;
      if (safeLowerTag(mediaEl) === "img") {
        if (isUiFileIconImg(mediaEl)) continue;
        const src = pickUpstreamUrl(mediaEl, []);
        if (!src || isLikelyAvatarUrl(src)) continue;
      }
      addAttachment(mediaEl);
    }

    // Extract clean user text without attachment chip text or visually hidden labels
    let txt = "";
    const lines = Array.from(uq.querySelectorAll(".query-text-line"))
      .map((el) => String(el.textContent || "").trim())
      .filter(Boolean);
    if (lines.length > 0) {
      txt = lines.join("\n");
    } else {
      const qEl = uq.querySelector(".query-text") || uq.querySelector(".user-query-bubble-with-background") || uq;
      const clone = qEl.cloneNode(true);
      clone
        .querySelectorAll(
          `.cdk-visually-hidden, [class*="visually-hidden"], .sr-only, button, mat-icon, gem-icon, ${attachmentSelector}`
        )
        .forEach((n) => n.remove());
      txt = String(clone.innerText || clone.textContent || "").trim();
    }
    txt = txt.replace(/^(?:You said|你说)\s+/i, "").trim();
    const halves = txt.split(/\n{2,}/);
    if (halves.length === 2 && halves[0].trim() === halves[1].trim()) {
      txt = halves[0].trim();
    }

    const editBtn = uq.querySelector('button[aria-label*="Edit" i], button[aria-label*="编辑"], [data-test-id="edit-prompt"]');
    const canEdit = editBtn ? !editBtn.disabled : true;

    return {
      role: "user",
      markdown: txt,
      userAttachments,
      turnActions: {
        canEdit,
        canRedo: false,
        canModify: false,
        canShare: false,
        canListen: false,
      },
    };
  }

  function extractModelTurnElement(rootEl) {
    if (!rootEl || rootEl.nodeType !== 1) {
      return {
        role: "model",
        markdown: "",
        thinking: { text: "", durationSec: null, isThinking: false },
        citations: [],
        richCards: [],
        media: [],
        pendingMedia: { image: 0, video: 0, audio: 0, file: 0, total: 0 },
        unresolvedBlobMedia: { image: 0, video: 0, audio: 0, file: 0, total: 0 },
        canvases: [],
        drafts: { activeIndex: 0, totalCount: 1, canSwitch: false },
        feedbackState: "none",
        deepResearchPlan: null,
      };
    }

    const citations = [];
    const citationKeyToIndex = new Map();
    const richCards = [];
    const seenRichCardKeys = new Set();
    const media = [];
    const seenMediaUrls = new Set();
    // Generated-media placeholders that have no playable/viewable URL yet
    // (video/music/image card mounted while upstream is still rendering), and
    // blob: media whose upstream URL still has to be bound Node-side. Callers
    // (streaming settle logic) must not treat either as "finished, no media".
    const pendingMedia = { image: 0, video: 0, audio: 0, file: 0 };
    const unresolvedBlobMedia = { image: 0, video: 0, audio: 0, file: 0 };
    const noteMediaUrlState = (kind, upstreamUrl) => {
      if (!upstreamUrl) {
        pendingMedia[kind] += 1;
      } else if (upstreamUrl.startsWith("blob:")) {
        unresolvedBlobMedia[kind] += 1;
      }
    };
    const generatedFiles = [];
    const visitedGeneratedFiles = new WeakSet();
    const seenGeneratedFileKeys = new Set();
    const canvases = [];
    const visitedCanvases = new WeakSet();
    const visitedMediaNodes = new WeakSet();
    const visitedRichCards = new WeakSet();

    const GOOGLE_FILE_DOWNLOAD_RE =
      /googleusercontent\.com\/(?:rd-gg-dl|gg-dl|gg|fife)\/|(?:contribution|drive)\.usercontent\.google\.com\/|storage\.(?:googleapis|cloud\.google)\.com\/|docs\.google\.com\/[^?#]*\/export\b|drive\.google\.com\/uc\b[^?#]*export=download|gemini\.google\.com\/[^?#]*\/download\b/i;
    const generatedFileStats = { matched: 0, droppedNoName: 0, pending: 0, documentCanvases: 0, shadowHosts: 0, clickOnlyCards: 0 };
    const resolveBlobMapUrl = (rawUrl) => {
      const src = String(rawUrl || "").trim();
      if (!src.startsWith("blob:")) return src;
      try {
        const win =
          (rootEl.ownerDocument && rootEl.ownerDocument.defaultView) ||
          (typeof window !== "undefined" ? window : null);
        const mapped = win && win.__gemBlobUrlMap && win.__gemBlobUrlMap.get(src);
        if (mapped && String(mapped).startsWith("https://")) return String(mapped).trim();
      } catch {}
      return src;
    };
    const parseFileSizeText = (text) => {
      const m = String(text || "").match(/(\d+(?:\.\d+)?)\s*(bytes?|b|kib|kb|mib|mb|gib|gb|tib|tb)\b/i);
      if (!m) return null;
      const mult = { b: 1, byte: 1, bytes: 1, kb: 1024, kib: 1024, mb: 1024 ** 2, mib: 1024 ** 2, gb: 1024 ** 3, gib: 1024 ** 3, tb: 1024 ** 4, tib: 1024 ** 4 };
      const val = Number(m[1]) * (mult[m[2].toLowerCase()] || 1);
      return Number.isFinite(val) && val >= 0 ? Math.round(val) : null;
    };
    const filenameFromUrl = (rawUrl) => {
      try {
        const u = new URL(String(rawUrl || ""));
        const base = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
        return /\.[a-z0-9]{1,10}$/i.test(base) ? base : "";
      } catch {
        return "";
      }
    };
    const isGeneratedFileAnchor = (node) => {
      if (!node || safeLowerTag(node) !== "a") return false;
      const href = String(node.getAttribute("href") || node.href || "").trim();
      if (!href) return false;
      if (node.closest && node.closest("generated-file, generated-file-chip, model-thoughts, spark-thinking-steps, thinking-overlay, .thinking, [class*='thinking'], sources-carousel, grounding-sources, generated-image, generated-video, generated-audio, music-card, youtube-card, base-video, rich-card")) {
        return false;
      }
      // Drive/Workspace cards pointing at a document or an export URL are
      // files, not just rich cards.
      if (node.closest && node.closest("workspace-card, drive-card")) {
        const docHref = String(node.getAttribute("href") || node.href || "");
        return /\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|html?|json|zip)(?:[?#]|$)/i.test(docHref) ||
          /docs\.google\.com\/[^?#]*\/export\b|drive\.google\.com\/uc\b[^?#]*export=download/i.test(docHref);
      }
      const downloadName = String(node.getAttribute("download") || "").trim();
      if (href.startsWith("blob:")) return Boolean(downloadName) || /\.[a-z0-9]{1,10}$/i.test(downloadName);
      if (GOOGLE_FILE_DOWNLOAD_RE.test(href)) return true;
      // a[download] to a Google host with a real filename (code-exec output).
      if (node.hasAttribute("download") && /^https:\/\/[^/]*(?:googleusercontent\.com|usercontent\.google\.com|googleapis\.com)\//i.test(href)) {
        return Boolean(downloadName || filenameFromUrl(href));
      }
      return false;
    };

    const GENERATED_FILE_CHIP_TAGS =
      "generated-file, generated-file-chip, file-preview-chip, file-download-chip, generated-file-senna-preview, [data-test-id*='generated-file'], [data-test-id*='file-chip'], [data-test-id*='download-file']";
    const extractGeneratedFile = (fileNode, extractOpts = {}) => {
      if (!fileNode || visitedGeneratedFiles.has(fileNode)) return;
      // A code block is reply content, never a generated file (its
      // "Download code" button + a .pptx string in the source used to
      // scrape as a literal "code / FILE" chip).
      if (
        fileNode.matches?.("code-block, pre") ||
        fileNode.closest?.("code-block, pre")
      ) {
        return;
      }
      // Nested chip (inner file-chip inside <generated-file>): the outer
      // chip already represents this file; extracting both duplicates it
      // and shifts download chip indices.
      if (fileNode.parentElement?.closest?.(GENERATED_FILE_CHIP_TAGS)) return;
      visitedGeneratedFiles.add(fileNode);
      const isAnchor = safeLowerTag(fileNode) === "a";
      generatedFileStats.matched += 1;
      const nameEl = isAnchor
        ? null
        : fileNode.querySelector(
            ".file-name-lr, [class*='file-name'], [class*='filename'], [data-test-id*='filename'], [data-test-id*='file-name'], .file-title, .artifact-title, .card-title, .title, .label"
          );
      const typeEl = isAnchor
        ? null
        : fileNode.querySelector(".file-type-lr, [class*='file-type'], .artifact-subtitle, .subtitle");
      const btnEl = isAnchor ? null : fileNode.querySelector("button[aria-label]");
      const iconImg = isAnchor ? null : fileNode.querySelector("img.file-icon-lr, img");
      if (iconImg) visitedMediaNodes.add(iconImg);

      // Direct download URL: child anchor / data attrs / the anchor itself.
      const anchorEl = isAnchor
        ? fileNode
        : fileNode.querySelector(
            "a[download][href], a[href*='googleusercontent.com'], a[href*='usercontent.google.com'], a[href^='blob:'], a[href]"
          );
      let upstreamUrl = String(
        fileNode.getAttribute?.("data-download-url") ||
          fileNode.getAttribute?.("data-url") ||
          fileNode.getAttribute?.("href") ||
          anchorEl?.getAttribute?.("data-download-url") ||
          anchorEl?.getAttribute?.("href") ||
          anchorEl?.href ||
          ""
      ).trim();
      const normalizeWorkspaceExportUrl = (rawUrl, preferredExt = "") => {
        const s = String(rawUrl || "").trim();
        if (!s) return "";
        const docMatch = s.match(
          /^https:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\/d\/([a-zA-Z0-9_-]+)(?:\/([^?#]*))?/i
        );
        if (docMatch) {
          const kind = docMatch[1].toLowerCase();
          const docId = docMatch[2];
          const tail = String(docMatch[3] || "").toLowerCase();
          if (tail.startsWith("export")) return s;
          const validExport = ["pdf", "docx", "xlsx", "pptx", "csv", "tsv", "md", "txt", "html", "rtf", "odt", "ods", "odp"];
          const ext = validExport.includes(preferredExt)
            ? preferredExt
            : preferredExt === "doc" ? "docx"
            : preferredExt === "xls" ? "xlsx"
            : preferredExt === "ppt" ? "pptx"
            : kind === "spreadsheets" ? "xlsx"
            : kind === "presentation" ? "pptx" : "docx";
          return `https://docs.google.com/${kind}/d/${docId}/export?format=${ext}`;
        }
        const driveMatch = s.match(
          /^https:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i
        );
        if (driveMatch) {
          return `https://drive.google.com/uc?id=${driveMatch[1]}&export=download`;
        }
        if (/^https:\/\/(?:docs|drive)\.google\.com\//i.test(s)) {
          if (/\/export\b|[?&]export=download\b/i.test(s)) return s;
          return "";
        }
        return s;
      };
      // Only keep URLs that can become a signed stream or a blob binding;
      // never leak arbitrary hrefs or non-export Workspace HTML viewer URLs into the DTO.
      if (
        upstreamUrl &&
        !upstreamUrl.startsWith("blob:") &&
        !/^https:\/\/[^/]*(?:googleusercontent\.com|usercontent\.google\.com|googleapis\.com|google\.com)\//i.test(upstreamUrl)
      ) {
        upstreamUrl = "";
      }
      const rawWorkspaceHref = upstreamUrl;
      upstreamUrl = resolveBlobMapUrl(upstreamUrl);

      const downloadAttrName = String(
        fileNode.getAttribute?.("download") || anchorEl?.getAttribute?.("download") || ""
      ).trim();
      const btnLabel = String(btnEl?.getAttribute("aria-label") || "")
        .replace(/^(?:Download|Export)\s+/i, "")
        .replace(/^(?:下载|导出)\s*/, "")
        .trim();
      const leafFilename = (() => {
        if (isAnchor) return "";
        for (const leaf of fileNode.querySelectorAll("span, div, p")) {
          const t = String(leaf.textContent || "").trim();
          if (t.length <= 160 && /\.[a-z0-9]{2,6}$/i.test(t) && !t.includes(" ")) return t;
        }
        return "";
      })();
      const displayName =
        (nameEl ? cleanTextNoIcons(nameEl) : "") ||
        (/^(?:download|export|下载|导出)$/i.test(btnLabel) ? "" : btnLabel) ||
        downloadAttrName ||
        leafFilename ||
        (isAnchor ? cleanTextNoIcons(fileNode) : "") ||
        filenameFromUrl(upstreamUrl);
      const titleFilename = String(
        nameEl?.getAttribute("title") || fileNode.getAttribute?.("title") || anchorEl?.getAttribute?.("title") || ""
      ).trim();
      const fileType = (typeEl ? cleanTextNoIcons(typeEl) : "").toUpperCase();
      let filename = downloadAttrName || titleFilename || displayName || filenameFromUrl(upstreamUrl);
      // Anchor label text may be prose ("Download report"); prefer URL name then.
      if (filename && !filename.includes(".") && filenameFromUrl(upstreamUrl)) {
        filename = filenameFromUrl(upstreamUrl);
      }
      const badgeExt = (() => {
        const aliases = {
          WORD: "docx", MICROSOFTWORD: "docx", WORDDOCUMENT: "docx", DOCXDOCUMENT: "docx",
          GOOGLEDOCS: "docx", GOOGLEDOC: "docx", DOCS: "docx", DOCUMENT: "docx",
          DOCX: "docx", DOC: "doc", EXCEL: "xlsx", MICROSOFTEXCEL: "xlsx",
          GOOGLESHEETS: "xlsx", GOOGLESHEET: "xlsx", SHEETS: "xlsx",
          SPREADSHEET: "xlsx", XLSX: "xlsx", XLS: "xls", POWERPOINT: "pptx",
          GOOGLESLIDES: "pptx", GOOGLESLIDE: "pptx", SLIDES: "pptx",
          PRESENTATION: "pptx", PPTX: "pptx", PPT: "ppt", PDF: "pdf",
          CSV: "csv", TSV: "tsv", MARKDOWN: "md", MD: "md", TXT: "txt",
          HTML: "html", JSON: "json", ZIP: "zip", ARCHIVE: "zip", RTF: "rtf",
          PNG: "png", JPG: "jpg", JPEG: "jpg", WEBP: "webp", GIF: "gif", SVG: "svg", IMAGE: "png",
          MP4: "mp4", WEBM: "webm", VIDEO: "mp4",
          MP3: "mp3", WAV: "wav", OGG: "ogg", AUDIO: "wav",
          PYTHON: "py", PY: "py", JS: "js", JAVASCRIPT: "js", TS: "ts", CSS: "css", SQL: "sql", XML: "xml", YAML: "yaml", YML: "yml",
        };
        const compact = fileType.replace(/[^A-Z0-9]/g, "");
        if (aliases[compact]) return aliases[compact];
        for (const token of fileType.split(/[^A-Z0-9]+/).filter(Boolean)) {
          if (aliases[token]) return aliases[token];
        }
        if (/docs\.google\.com\/spreadsheets\/d\//i.test(rawWorkspaceHref)) return "xlsx";
        if (/docs\.google\.com\/presentation\/d\//i.test(rawWorkspaceHref)) return "pptx";
        if (/docs\.google\.com\/document\/d\//i.test(rawWorkspaceHref)) return "docx";
        return /^[A-Z0-9]{2,6}$/.test(compact) && compact !== "FILE" ? compact.toLowerCase() : "";
      })();
      if (upstreamUrl && !upstreamUrl.startsWith("blob:")) {
        upstreamUrl = normalizeWorkspaceExportUrl(upstreamUrl, badgeExt);
      }
      const knownFilenameExt = /\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|html?|json|zip|rtf|epub|odt|ods|odp|png|jpe?g|gif|webp|svg|mp3|wav|ogg|mp4|webm|py|js|mjs|cjs|ts|tsx|jsx|css|sql|xml|ya?ml|sh|tar|gz|tgz|7z)$/i.test(filename || "");
      if (filename && badgeExt && !knownFilenameExt) {
        filename = `${filename.replace(/\.+$/, "")}.${badgeExt}`;
      }
      // Click-only cards must carry a real filename extension; an
      // extensionless label ("code" from "Download code") is not a file.
      if (
        extractOpts.source === "click-only" &&
        !/\.[a-z0-9]{2,10}$/i.test(String(filename || "").trim())
      ) {
        generatedFileStats.droppedNoName += 1;
        return;
      }

      // Pending/hydrating placeholder: spinner, disabled download, no name yet.
      const hasSpinner = Boolean(
        !isAnchor &&
          fileNode.querySelector(
            "mat-spinner, mat-progress-spinner, mat-progress-bar, [role='progressbar'], .spinner, [class*='spinner'], [class*='loading'], [aria-busy='true']"
          )
      );
      const downloadDisabled = Boolean(
        btnEl && (btnEl.disabled || btnEl.getAttribute("aria-disabled") === "true")
      );
      if (!displayName && !filename) {
        pendingMedia.file += 1;
        generatedFileStats.droppedNoName += 1;
        generatedFileStats.pending += 1;
        return;
      }
      if (hasSpinner || downloadDisabled) {
        pendingMedia.file += 1;
        generatedFileStats.pending += 1;
      }
      if (upstreamUrl.startsWith("blob:")) {
        unresolvedBlobMedia.file += 1;
      }

      let mimeType = "";
      if (iconImg) {
        const iconSrc = String(iconImg.getAttribute("src") || iconImg.src || "");
        const tm = iconSrc.match(/\/type\/([a-z0-9.+-]+\/[a-z0-9.+-]+)/i);
        if (tm && tm[1]) mimeType = tm[1].toLowerCase();
      }
      const sizeEl = isAnchor ? null : fileNode.querySelector(".file-size, .filesize, .size, [class*='file-size']");
      const size = parseFileSizeText(sizeEl ? cleanTextNoIcons(sizeEl) : "");
      // Dedupe by upstream URL only (node identity already handled by
      // visitedGeneratedFiles): two same-named files in one turn are
      // distinct outputs and must both survive.
      if (upstreamUrl) {
        const dedupeKey = `${filename || displayName}|${fileType}|${upstreamUrl.slice(-64)}`.toLowerCase();
        if (seenGeneratedFileKeys.has(dedupeKey)) return;
        seenGeneratedFileKeys.add(dedupeKey);
      }

      let previewTable = null;
      const sennaTbl = isAnchor
        ? null
        : fileNode.querySelector("generated-file-senna-preview table, .senna-preview-container table");
      if (sennaTbl) {
        const rawRows = Array.from(sennaTbl.querySelectorAll("tr"))
          .slice(0, 26)
          .map((tr) =>
            Array.from(tr.children)
              .slice(0, 13)
              .map((cell) => String(cell.innerText || cell.textContent || "").replace(/\s+/g, " ").trim())
          )
          .filter((r) => r.some(Boolean));
        if (rawRows.length >= 2) {
          const looksLikeColHeader =
            rawRows[0][0] === "" && rawRows[0].slice(1).every((c) => /^[A-Z]{1,2}$/.test(c));
          const dataRows = (looksLikeColHeader ? rawRows.slice(1) : rawRows).map((r) =>
            looksLikeColHeader && /^\d+$/.test(r[0]) ? r.slice(1) : r
          );
          if (dataRows.length >= 2) {
            previewTable = {
              headers: dataRows[0].slice(0, 12),
              rows: dataRows.slice(1, 25).map((r) => r.slice(0, 12)),
            };
          }
        }
      }

      generatedFiles.push({
        fileIndex: generatedFiles.length,
        name: displayName || filename,
        filename: filename || displayName,
        fileType: fileType || (filename.includes(".") ? filename.split(".").pop().toUpperCase() : "FILE"),
        mimeType,
        size,
        upstreamUrl,
        extractionState: upstreamUrl.startsWith("blob:")
          ? "unresolved"
          : hasSpinner || downloadDisabled || (!upstreamUrl && !btnEl && !anchorEl)
            ? "pending"
            : "ready",
        ...(previewTable ? { previewTable } : {}),
        ...(extractOpts.source ? { source: extractOpts.source } : {}),
        ...(extractOpts.chipLocator ? { chipLocator: extractOpts.chipLocator } : {}),
      });
    };

    const registerCitation = ({ index, title, url, snippet, faviconUrl }) => {
      const cleanUrl = String(url || "").trim();
      const cleanTitle = String(title || "").trim();
      const key = cleanUrl ? cleanUrl.toLowerCase() : `title:${cleanTitle.toLowerCase()}`;
      if (!cleanUrl && !cleanTitle) return Number(index) || 0;
      if (citationKeyToIndex.has(key)) {
        const existingIdx = citationKeyToIndex.get(key);
        const existing = citations[existingIdx - 1];
        if (existing) {
          if (!existing.title && cleanTitle) existing.title = cleanTitle;
          if (!existing.snippet && snippet) existing.snippet = String(snippet).trim();
          if (!existing.faviconUrl && faviconUrl) existing.faviconUrl = String(faviconUrl).trim();
        }
        return existingIdx;
      }
      const nextIndex = citations.length + 1;
      let domain = "";
      try {
        if (cleanUrl) domain = new URL(cleanUrl).hostname.replace(/^www\./, "");
      } catch {}
      citations.push({
        index: Number.isInteger(index) && index > 0 ? index : nextIndex,
        title: cleanTitle || domain || cleanUrl,
        url: cleanUrl,
        domain,
        snippet: String(snippet || "").trim(),
        faviconUrl: String(faviconUrl || "").trim(),
      });
      citationKeyToIndex.set(key, citations.length);
      return citations.length;
    };

    const extractRichCard = (cardNode) => {
      if (!cardNode || visitedRichCards.has(cardNode)) return;
      const tag = safeLowerTag(cardNode);
      const cls = safeClassName(cardNode).toLowerCase();
      // Avoid double-extracting child .base-video-card inside <base-video>
      if (cls.includes("base-video-card") && cardNode.closest("base-video") && cardNode.closest("base-video") !== cardNode) {
        return;
      }
      visitedRichCards.add(cardNode);

      // 1. Official 2026 Luminous / Task-mode <base-video> YouTube / Video card inside <base-carousel>
      if (tag === "base-video" || cls.includes("base-video-card")) {
        const linkEl = cardNode.querySelector("a[href]");
        let href = String(
          cardNode.getAttribute("data-url") || (linkEl ? linkEl.href || linkEl.getAttribute("href") : "") || ""
        ).trim();
        const bgEl = cardNode.querySelector(".base-video-thumbnail");
        let thumbUrl = "";
        if (bgEl) {
          const bgStyle = String(bgEl.getAttribute("style") || bgEl.style?.backgroundImage || "");
          const bgMatch = bgStyle.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
          if (bgMatch && bgMatch[1]) thumbUrl = bgMatch[1].trim();
        }
        if (!thumbUrl) {
          const thumbImg = cardNode.querySelector("img:not(.base-video-platform-icon)");
          if (thumbImg) thumbUrl = pickUpstreamUrl(thumbImg, []);
        }
        if (!href && thumbUrl) {
          const ytIdMatch = thumbUrl.match(/ytimg\.com\/vi\/([A-Za-z0-9_-]{6,20})\//i);
          if (ytIdMatch && ytIdMatch[1]) {
            href = `https://www.youtube.com/watch?v=${ytIdMatch[1]}`;
          }
        }
        const titleEl = cardNode.querySelector(".base-video-title, .title");
        const title =
          String(titleEl?.getAttribute("title") || "").trim() ||
          (titleEl ? cleanTextNoIcons(titleEl) : "") ||
          String(cardNode.querySelector("[aria-label]")?.getAttribute("aria-label") || "")
            .replace(/^Play video:\s*/i, "")
            .trim();
        const duration = cleanTextNoIcons(cardNode.querySelector(".base-video-timestamp-badge, .duration"));
        const creator = cleanTextNoIcons(cardNode.querySelector(".base-video-creator-name, .channel"));
        const platform = cleanTextNoIcons(cardNode.querySelector(".base-video-platform-name"));
        const dedupeKey = `youtube|${href || title}`;
        if ((!title && !href) || seenRichCardKeys.has(dedupeKey)) return;
        seenRichCardKeys.add(dedupeKey);
        const meta = {};
        if (creator) meta.channel = creator;
        else if (platform) meta.channel = platform;
        if (duration) meta.duration = duration;
        richCards.push({
          type: /youtube/i.test(`${href} ${platform} ${thumbUrl}`) ? "youtube" : "web",
          title: title || href,
          subtitle: platform && creator ? `${platform} · ${creator}` : creator || platform,
          url: href,
          thumbnailUrl: thumbUrl,
          meta,
        });
        return;
      }

      // 2. Official Task-mode <remy-output-artifact-card> / <remy-artifact-card>
      if (
        tag === "remy-output-artifact-card" ||
        tag === "remy-artifact-card" ||
        cls.includes("remy-output-artifact-card") ||
        cls.includes("remy-artifact-card")
      ) {
        const linkEl = safeLowerTag(cardNode) === "a" ? cardNode : cardNode.querySelector("a[href]");
        const href = String(
          cardNode.getAttribute("href") || (linkEl ? linkEl.href || linkEl.getAttribute("href") : "") || ""
        ).trim();
        const title = cleanTextNoIcons(cardNode.querySelector(".artifact-title, .file-title, .card-title, .title"));
        const subtitle = cleanTextNoIcons(cardNode.querySelector(".artifact-subtitle, .file-type-lr, [class*='file-type'], .subtitle"));
        const iconEl = cardNode.querySelector("img.artifact-icon, img");
        const thumbUrl = iconEl ? pickUpstreamUrl(iconEl, []) : "";
        const isWorkspaceHref = /(?:docs|drive|sheets|slides)\.google\.com\/(?:document\/d\/|spreadsheets\/d\/|presentation\/d\/|file\/d\/|uc\b)/i.test(href);
        const isGoogleAssetHref = /^https:\/\/[^/]*(?:googleusercontent\.com|usercontent\.google\.com|storage\.googleapis\.com)\//i.test(href);
        const hasDownloadBtn = Boolean(
          cardNode.querySelector(
            "button[aria-label*='Download' i], button[aria-label*='Export' i], button[aria-label*='下载'], button[aria-label*='导出'], a[download], .download-icon-button"
          )
        );
        const hasKnownFileExt = /\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|html?|json|zip|rtf|epub|odt|ods|odp|png|jpe?g|webp|gif|svg|mp4|webm|mp3|wav|ogg|py|js|mjs|cjs|ts|tsx|jsx|css|sql|xml|ya?ml|sh|tar|gz|tgz|7z)(?:[?#]|$)/i.test(`${title} ${href}`);
        const hasFileTypeSubtitle = /\b(?:docx?|xlsx?|pptx?|pdf|csv|tsv|zip|html?|markdown|md|txt|json|rtf|google\s+(?:docs?|sheets?|slides?)|word|excel|powerpoint|spreadsheet|presentation|image|png|jpe?g|webp|gif|svg|video|mp4|webm|audio|mp3|wav|ogg|python|archive)\b/i.test(subtitle);
        const isExternalWebArticle =
          Boolean(href) &&
          /^https?:\/\//i.test(href) &&
          !isWorkspaceHref &&
          !isGoogleAssetHref &&
          !hasDownloadBtn &&
          !hasKnownFileExt &&
          !hasFileTypeSubtitle;
        const cardType = /(?:docs|drive|sheets|slides)\.google\.com\//i.test(href) ? "workspace" : "web";
        // Extract as downloadable generated file whenever the Task artifact card
        // carries a download/export button, known file extension, file-type subtitle
        // badge, or Google Workspace/Drive/usercontent document URL (excluding pure web articles).
        if (!isExternalWebArticle && (hasDownloadBtn || hasKnownFileExt || hasFileTypeSubtitle || isWorkspaceHref || isGoogleAssetHref)) {
          extractGeneratedFile(cardNode, { source: "artifact" });
        }
        const dedupeKey = `${cardType}|${href || title}`;
        if ((!title && !href) || seenRichCardKeys.has(dedupeKey)) return;
        seenRichCardKeys.add(dedupeKey);
        richCards.push({
          type: cardType,
          title: title || href,
          subtitle,
          url: href,
          thumbnailUrl: thumbUrl,
          meta: cardType === "workspace" ? { app: "Google Workspace" } : {},
        });
        return;
      }

      const linkEl = safeLowerTag(cardNode) === "a" ? cardNode : cardNode.querySelector("a[href]");
      const href = String(
        cardNode.getAttribute("data-url") || (linkEl ? linkEl.href || linkEl.getAttribute("href") : "") || ""
      ).trim();
      const cardType = detectRichCardType(cardNode, href);
      if (!cardType) return;

      const titleEl = cardNode.querySelector(".card-title, .title, h3, h4, [data-card-title]");
      const subtitleEl = cardNode.querySelector(".card-subtitle, .subtitle, .channel, .address, .domain, .snippet, p");
      const thumbImg = cardNode.querySelector("img");
      const thumbUrl = thumbImg ? pickUpstreamUrl(thumbImg, []) : String(cardNode.getAttribute("data-thumbnail") || "").trim();

      const title =
        String(cardNode.getAttribute("data-title") || "").trim() ||
        (titleEl ? cleanTextNoIcons(titleEl) : "") ||
        (linkEl ? cleanTextNoIcons(linkEl) : "");
      const subtitle =
        String(cardNode.getAttribute("data-subtitle") || "").trim() ||
        (subtitleEl ? cleanTextNoIcons(subtitleEl) : "");

      if (
        (cardType === "workspace" || /drive-card|workspace-card/.test(tag)) &&
        (/\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|html?|json|zip)(?:[?#]|$)/i.test(`${title} ${href}`) ||
          /docs\.google\.com\/[^?#]*\/export\b|drive\.google\.com\/uc\b[^?#]*export=download/i.test(href))
      ) {
        extractGeneratedFile(cardNode, { source: "artifact" });
      }
      const dedupeKey = `${cardType}|${href || title}`;
      if ((!title && !href) || seenRichCardKeys.has(dedupeKey)) return;
      seenRichCardKeys.add(dedupeKey);

      const meta = {};
      if (cardNode.getAttribute("data-channel")) meta.channel = cardNode.getAttribute("data-channel");
      if (cardNode.getAttribute("data-duration")) meta.duration = cardNode.getAttribute("data-duration");
      if (cardNode.getAttribute("data-rating")) meta.rating = cardNode.getAttribute("data-rating");
      if (cardNode.getAttribute("data-address")) meta.address = cardNode.getAttribute("data-address");
      if (cardNode.getAttribute("data-app")) meta.app = cardNode.getAttribute("data-app");
      if (cardNode.getAttribute("data-owner")) meta.owner = cardNode.getAttribute("data-owner");
      const durBadge = cardNode.querySelector(".duration, .video-duration");
      if (durBadge && !meta.duration) meta.duration = cleanTextNoIcons(durBadge);
      const ratingEl = cardNode.querySelector(".rating, .place-rating");
      if (ratingEl && !meta.rating) meta.rating = cleanTextNoIcons(ratingEl);

      richCards.push({
        type: cardType,
        title: title || href,
        subtitle,
        url: href,
        thumbnailUrl: thumbUrl,
        meta,
      });
    };

    const extractCanvasOrGenUi = (node) => {
      if (!node || visitedCanvases.has(node)) return;
      const tag = safeLowerTag(node);
      const cls = safeClassName(node);

      // 1. Immersive entry chip / inline preview / processing card
      if (
        tag === "immersive-entry-chip" ||
        tag === "inline-preview" ||
        (tag === "gem-processing-card" && !node.closest("immersive-entry-chip"))
      ) {
        const hostChip = tag === "inline-preview" ? node.closest("immersive-entry-chip") || node : node;
        if (visitedCanvases.has(hostChip)) return;
        visitedCanvases.add(hostChip);

        const explicitId =
          hostChip.getAttribute("data-canvas-id") ||
          hostChip.getAttribute("data-immersive-id") ||
          hostChip.getAttribute("id") ||
          "";
        const previewContainer =
          hostChip.querySelector(".inline-preview-container") ||
          (cls.includes("inline-preview-container") ? hostChip : null);
        const isInlinePreviewNode = Boolean(
          tag === "inline-preview" || previewContainer || hostChip.querySelector("inline-preview")
        );
        const codePre = hostChip.querySelector("code-immersive-panel pre, .code-preview pre");
        const pmEl =
          hostChip.querySelector(
            "immersive-editor .ProseMirror, immersive-editor [contenteditable='true'], immersive-editor .markdown, .doc-preview .ProseMirror, .doc-preview .markdown, .inline-preview-container .ProseMirror, .inline-preview-container .markdown, .doc-preview, immersive-editor"
          ) ||
          findDeep(
            hostChip,
            (el) =>
              safeClassName(el).includes("ProseMirror") ||
              safeClassName(el).includes("doc-preview") ||
              safeLowerTag(el) === "immersive-editor"
          );
        const embeddedIfr = findDeep(hostChip, (el) => safeLowerTag(el) === "iframe");

        const titleEl = hostChip.querySelector(".title-container .title, .title-wrapper .title, .card-title, .title");
        const title = cleanTextNoIcons(titleEl) || hostChip.getAttribute("data-title") || "Canvas";

        // Prefer document-type inline previews (avoid mistaking a hidden iframe for HTML GenUI)
        if (pmEl) {
          const bodyMd =
            toMd(pmEl, 0, true).replace(/\n{3,}/g, "\n\n").trim() ||
            String(pmEl.innerText || pmEl.textContent || "").trim();
          if (bodyMd) {
            canvases.push({
              canvasId: explicitId,
              title,
              language: "markdown",
              kindHint: "document",
              content: bodyMd,
              openable: true,
              inlinePreview: isInlinePreviewNode,
            });
            return;
          }
        }

        // If the page auto-expanded the right-hand Canvas panel on a wide desktop, extract the matching document body directly
        if (isInlinePreviewNode) {
          // Scope to the panel matching THIS chip's id or title — never
          // grab another turn's open document.
          const panels = Array.from(
            document.querySelectorAll("immersive-panel, code-immersive-panel")
          );
          const matchingPanel = panels.find((panel) => {
            const panelId =
              panel.getAttribute("data-canvas-id") || panel.getAttribute("data-immersive-id") || "";
            if (explicitId && panelId) return panelId === explicitId;
            const panelTitleEl = panel.querySelector(
              ".title-container .title, .title-wrapper .title, .card-title, .title, header h2"
            );
            const panelTitle = panelTitleEl ? cleanTextNoIcons(panelTitleEl) : "";
            return Boolean(title && title !== "Canvas" && panelTitle && panelTitle === title);
          });
          const sideDoc = matchingPanel
            ? matchingPanel.querySelector(
                "immersive-editor .ProseMirror, .doc-preview .ProseMirror, .markdown, .ProseMirror"
              )
            : null;
          if (sideDoc) {
            const sideMd =
              toMd(sideDoc, 0, true).replace(/\n{3,}/g, "\n\n").trim() ||
              String(sideDoc.innerText || sideDoc.textContent || "").trim();
            if (sideMd && sideMd.length > title.length + 12) {
              canvases.push({
                canvasId: explicitId,
                title,
                language: "markdown",
                kindHint: "document",
                content: sideMd,
                openable: true,
                inlinePreview: true,
              });
              return;
            }
          }
        }

        if (codePre && !pmEl) {
          const codeNode = codePre.querySelector("code") || codePre;
          const langMatch = safeClassName(codeNode).match(/(?:language|lang)-([a-z0-9_+-]+)/i);
          const lang =
            (codeNode.getAttribute("data-language") ||
              hostChip.getAttribute("data-language") ||
              (langMatch ? langMatch[1] : "") ||
              "text").toLowerCase();
          const code = extractRawCodeText(codeNode);
          canvases.push({
            canvasId: explicitId,
            title,
            language: lang,
            kindHint: "code",
            content: code,
            openable: true,
            inlinePreview: isInlinePreviewNode,
          });
          return;
        }

        if (embeddedIfr) {
          const rawSrcdoc = cleanGenUiSrcdoc(embeddedIfr.srcdoc || embeddedIfr.getAttribute("srcdoc") || "");
          let frameKey = "";
          if (!rawSrcdoc) {
            frameKey = assignUniqueGenUiKey(embeddedIfr);
          }
          canvases.push({
            canvasId: explicitId,
            title,
            language: "html",
            kindHint: "genui",
            content: rawSrcdoc,
            frameKey,
            openable: true,
            inlinePreview: isInlinePreviewNode,
          });
          return;
        }

        if (previewContainer) {
          const clone = previewContainer.cloneNode(true);
          clone
            .querySelectorAll(".title-container, .title-wrapper, .header, button, mat-icon, gem-icon")
            .forEach((n) => n.remove());
          const fallbackMd =
            toMd(clone, 0, true).replace(/\n{3,}/g, "\n\n").trim() ||
            String(clone.innerText || clone.textContent || "").trim();
          canvases.push({
            canvasId: explicitId,
            title,
            language: "markdown",
            kindHint: "document",
            content: fallbackMd,
            openable: true,
            inlinePreview: true,
          });
          return;
        }

        // Collapsed canvas chip
        const procCard =
          tag === "gem-processing-card" ? hostChip : hostChip.querySelector("gem-processing-card, .transcript-card") || hostChip;
        const chipTitle = cleanTextNoIcons(procCard.querySelector(".card-title, .title")) || title;
        const subEl = procCard.querySelector(".card-subtitle, .subtitle, .timestamp, time");
        const chipSubtitle = subEl ? cleanTextNoIcons(subEl) : "";
        const langAttr = procCard.getAttribute("data-language") || hostChip.getAttribute("data-language") || "";
        const chipPending = Boolean(
          hostChip.querySelector(
            "mat-spinner, mat-progress-spinner, mat-progress-bar, [role='progressbar'], .spinner, [class*='spinner'], [aria-busy='true']"
          ) || hostChip.getAttribute("aria-busy") === "true"
        );
        if (chipPending) {
          // Canvas still generating: the turn must not settle yet.
          pendingMedia.file += 1;
          generatedFileStats.pending += 1;
        }
        canvases.push({
          canvasId: explicitId,
          title: chipTitle,
          subtitle: chipSubtitle,
          language: langAttr,
          kindHint: "chip",
          content: "",
          openable: true,
          ...(chipPending ? { pending: true } : {}),
        });
        return;
      }

      // 2. GenUI Sandbox / Interactive iframe[srcdoc] / SVG Preview
      const host =
        cls.includes("svg-preview") || cls.includes("genui-container") || cls.includes("interactive-preview")
          ? node
          : node.closest(".svg-preview, .genui-container, .interactive-preview") || node;
      if (visitedCanvases.has(host)) return;
      visitedCanvases.add(host);

      const ifr =
        safeLowerTag(host) === "iframe" ? host : findDeep(host, (el) => safeLowerTag(el) === "iframe");
      let content = "";
      let kindHint = "genui";
      let frameKey = "";
      let title =
        host.getAttribute("data-title") ||
        cleanTextNoIcons(host.querySelector(".canvas-title, .preview-title, .header-title, .title")) ||
        "";

      if (ifr) {
        visitedCanvases.add(ifr);
        const rawIfrSrcdoc = String(ifr.srcdoc || ifr.getAttribute("srcdoc") || "");
        const cleanedSrcdoc = cleanGenUiSrcdoc(rawIfrSrcdoc);
        if (cleanedSrcdoc) {
          if (!title) {
            const tMatch = cleanedSrcdoc.match(/<title[^>]*>([^<]+)<\/title>/i);
            if (tMatch) title = tMatch[1].trim();
          }
          const pureSvg = tryExtractPureStaticSvg(cleanedSrcdoc);
          if (pureSvg) {
            content = pureSvg;
            kindHint = "svg";
          } else {
            content = cleanedSrcdoc;
            kindHint = "genui";
          }
        } else if (!isEmptyGenUiHostShell(rawIfrSrcdoc)) {
          const ifrTitle = String(ifr.getAttribute("title") || "").trim();
          const rect = typeof ifr.getBoundingClientRect === "function" ? ifr.getBoundingClientRect() : null;
          const isHiddenContainer =
            /Model Generated UI Container/i.test(ifrTitle) &&
            rect &&
            (rect.width < 10 || rect.height < 10);
          if (!isHiddenContainer) {
            frameKey = assignUniqueGenUiKey(ifr);
          }
        }
      }

      if (!content && !frameKey) {
        const directSvg = findDeep(
          host,
          (el) => safeLowerTag(el) === "svg" && !(el.closest && el.closest("mat-icon, gem-icon, button"))
        );
        if (directSvg) {
          content = directSvg.outerHTML;
          kindHint = "svg";
        }
      }

      if (content || frameKey) {
        canvases.push({
          canvasId: host.getAttribute("data-canvas-id") || host.getAttribute("id") || "",
          title: title || (kindHint === "svg" ? "SVG graphic" : "Interactive preview"),
          language: kindHint === "svg" ? "svg" : "html",
          kindHint,
          content,
          frameKey,
          openable: true,
        });
      }
    };

    const extractMediaElement = (node) => {
      if (!node || visitedMediaNodes.has(node)) return;
      // Nested card markup (e.g. .video-card inside <generated-video>) is
      // visited by both markdown traversal and the extra-media scan; count
      // and extract it only once via its outermost media host.
      const mediaHost =
        node.closest &&
        node.closest("generated-video, single-video, generated-audio, music-card, generated-music, generated-image, single-image");
      if (mediaHost && mediaHost !== node && visitedMediaNodes.has(mediaHost)) return;
      visitedMediaNodes.add(node);
      const tag = safeLowerTag(node);
      const cls = safeClassName(node).toLowerCase();

      // Video
      if (tag === "video" || tag === "generated-video" || tag === "single-video" || cls.includes("generated-video") || cls.includes("video-card")) {
        const videoEl = tag === "video" ? node : node.querySelector("video") || node;
        visitedMediaNodes.add(videoEl);
        const dlAnchor = node.querySelector("a[download], a[href]");
        const upstreamUrl = pickUpstreamUrl(videoEl, dlAnchor ? [dlAnchor] : []);
        if (!upstreamUrl || seenMediaUrls.has(upstreamUrl)) {
          if (!upstreamUrl) noteMediaUrlState("video", upstreamUrl);
          return;
        }
        seenMediaUrls.add(upstreamUrl);
        noteMediaUrlState("video", upstreamUrl);

        const posterThumb = node.querySelector("img");
        const posterUrl = String(
          videoEl.getAttribute("poster") ||
            videoEl.poster ||
            node.getAttribute("data-poster") ||
            (posterThumb ? pickUpstreamUrl(posterThumb, []) : "") ||
            ""
        ).trim();
        const sourceEl = videoEl.querySelector ? videoEl.querySelector("source") : null;
        const mimeType =
          (sourceEl && sourceEl.getAttribute("type")) ||
          videoEl.getAttribute("data-mime-type") ||
          node.getAttribute("data-mime-type") ||
          "video/mp4";
        const width = pickPositiveDim(
          videoEl.videoWidth,
          videoEl.getAttribute("width"),
          videoEl.getAttribute("data-width"),
          node.getAttribute("data-width")
        );
        const height = pickPositiveDim(
          videoEl.videoHeight,
          videoEl.getAttribute("height"),
          videoEl.getAttribute("data-height"),
          node.getAttribute("data-height")
        );
        const aspectRatio = String(
          videoEl.getAttribute("data-aspect-ratio") || node.getAttribute("data-aspect-ratio") || ""
        ).trim();
        const durEl = node.querySelector(".duration, .video-duration");
        const duration =
          Number.isFinite(videoEl.duration) && videoEl.duration > 0
            ? videoEl.duration
            : videoEl.getAttribute("data-duration") ||
              node.getAttribute("data-duration") ||
              (durEl ? cleanTextNoIcons(durEl) : null);

        media.push({
          kind: "video",
          upstreamUrl,
          posterUpstreamUrl: posterUrl,
          alt: String(
            videoEl.getAttribute("aria-label") ||
              node.getAttribute("data-alt") ||
              node.getAttribute("aria-label") ||
              "Generated video"
          ).trim(),
          width,
          height,
          aspectRatio,
          durationSec: duration,
          mimeType,
          prompt: String(node.getAttribute("data-prompt") || videoEl.getAttribute("data-prompt") || "").trim(),
        });
        return;
      }

      // Audio
      if (
        tag === "audio" ||
        tag === "generated-audio" ||
        tag === "music-card" ||
        tag === "generated-music" ||
        cls.includes("generated-audio") ||
        cls.includes("music-card") ||
        cls.includes("generated-music") ||
        cls.includes("audio-player") ||
        cls.includes("music-player")
      ) {
        const audioEl = tag === "audio" ? node : node.querySelector("audio") || node;
        visitedMediaNodes.add(audioEl);
        const dlAnchor = node.querySelector("a[download], a[href]");
        const upstreamUrl = pickUpstreamUrl(audioEl, dlAnchor ? [dlAnchor] : []);
        if (!upstreamUrl || seenMediaUrls.has(upstreamUrl)) {
          if (!upstreamUrl) noteMediaUrlState("audio", upstreamUrl);
          return;
        }
        seenMediaUrls.add(upstreamUrl);
        noteMediaUrlState("audio", upstreamUrl);

        const coverImg = node.querySelector("img");
        const posterUrl = coverImg ? pickUpstreamUrl(coverImg, []) : "";
        const sourceEl = audioEl.querySelector ? audioEl.querySelector("source") : null;
        const mimeType =
          (sourceEl && sourceEl.getAttribute("type")) ||
          audioEl.getAttribute("data-mime-type") ||
          node.getAttribute("data-mime-type") ||
          "audio/mpeg";
        const durEl = node.querySelector(".duration, .audio-duration");
        const duration =
          Number.isFinite(audioEl.duration) && audioEl.duration > 0
            ? audioEl.duration
            : audioEl.getAttribute("data-duration") ||
              node.getAttribute("data-duration") ||
              (durEl ? cleanTextNoIcons(durEl) : null);

        media.push({
          kind: "audio",
          upstreamUrl,
          posterUpstreamUrl: posterUrl,
          alt: String(
            audioEl.getAttribute("aria-label") ||
              node.getAttribute("data-title") ||
              cleanTextNoIcons(node.querySelector(".title, .track-title")) ||
              "Generated audio"
          ).trim(),
          width: 0,
          height: 0,
          durationSec: duration,
          mimeType,
          prompt: String(node.getAttribute("data-prompt") || audioEl.getAttribute("data-prompt") || "").trim(),
        });
        return;
      }

      // Generated image or standalone content image
      const isGeneratedImageHost =
        tag === "generated-image" || tag === "single-image" || cls.includes("generated-image");
      const imgEl = tag === "img" ? node : (node.querySelector("img.image, button.image-button img, img") || findDeepAll(node, "img")[0] || null);
      if (!imgEl || isUiFileIconImg(imgEl)) {
        // A generated-image host with no <img> yet is a rendering placeholder.
        if (!imgEl && isGeneratedImageHost) noteMediaUrlState("image", "");
        return;
      }
      if (
        imgEl.closest &&
        imgEl.closest(".new-file-preview-container, .new-file-preview-file, [data-test-id='uploaded-file'], action-card, remy-confirmation-card-v2")
      ) {
        return;
      }
      visitedMediaNodes.add(imgEl);
      const dlAnchor = node.querySelector ? (node.querySelector("a[download], a[href*='googleusercontent']") || findDeepAll(node, "a[download], a[href]")[0] || null) : null;
      const upstreamUrl = pickUpstreamUrl(imgEl, dlAnchor ? [dlAnchor] : []);
      if (!upstreamUrl || isLikelyAvatarUrl(upstreamUrl) || seenMediaUrls.has(upstreamUrl)) {
        if (!upstreamUrl && isGeneratedImageHost) noteMediaUrlState("image", upstreamUrl);
        return;
      }
      seenMediaUrls.add(upstreamUrl);
      if (upstreamUrl.startsWith("blob:")) noteMediaUrlState("image", upstreamUrl);

      const width = pickPositiveDim(
        imgEl.naturalWidth,
        imgEl.getAttribute("width"),
        imgEl.getAttribute("data-width"),
        node.getAttribute("data-width")
      );
      const height = pickPositiveDim(
        imgEl.naturalHeight,
        imgEl.getAttribute("height"),
        imgEl.getAttribute("data-height"),
        node.getAttribute("data-height")
      );
      let aspectRatio = String(
        imgEl.getAttribute("data-aspect-ratio") || node.getAttribute("data-aspect-ratio") || ""
      ).trim();
      if (!aspectRatio && (!width || !height)) {
        const styleAttr = String(node.getAttribute("style") || "");
        const giMatch = styleAttr.match(/--gi-ratio\s*:\s*(\d+(?:\.\d+)?)/i);
        if (giMatch) {
          const r = Number.parseFloat(giMatch[1]);
          if (Number.isFinite(r) && r > 0) {
            aspectRatio = `${Math.round(r * 1000)}:1000`;
          }
        }
      }
      const explicitMime = String(imgEl.getAttribute("data-mime-type") || node.getAttribute("data-mime-type") || "").trim();
      const inferredImgMime =
        explicitMime ||
        (/\/rd-gg\/|\.webp(?:[?#]|$)/i.test(upstreamUrl)
          ? "image/webp"
          : /\.(?:jpe?g)(?:[?#]|$)/i.test(upstreamUrl)
            ? "image/jpeg"
            : "image/png");

      media.push({
        kind: "image",
        upstreamUrl,
        posterUpstreamUrl: "",
        alt: String(imgEl.getAttribute("alt") || node.getAttribute("data-alt") || "Generated image").trim(),
        width,
        height,
        aspectRatio,
        durationSec: null,
        mimeType: inferredImgMime,
        prompt: String(node.getAttribute("data-prompt") || imgEl.getAttribute("data-prompt") || "").trim(),
      });
    };

    function serializeTable(tableEl, listDepth, insideCanvas) {
      const trNodes = Array.from(tableEl.querySelectorAll("tr")).filter(
        (tr) => tr.closest("table") === tableEl
      );
      if (trNodes.length === 0) return "";

      const colElements = Array.from(tableEl.querySelectorAll("colgroup col"));
      const grid = [];
      const rowMeta = [];

      for (const tr of trNodes) {
        const cells = Array.from(tr.children).filter((c) => {
          const t = safeLowerTag(c);
          return t === "th" || t === "td";
        });
        if (cells.length === 0) continue;
        const rowValues = [];
        const cellEls = [];
        for (const cell of cells) {
          const span = Math.max(1, Math.min(20, Number.parseInt(cell.getAttribute("colspan") || "1", 10) || 1));
          const rawCellMd = Array.from(cell.childNodes)
            .map((c) => toMd(c, listDepth, insideCanvas))
            .join("")
            .replace(/\s*\n\s*/g, " ")
            .replace(/\s+/g, " ")
            .replace(/\|/g, "\\|")
            .trim();
          rowValues.push(rawCellMd);
          cellEls.push(cell);
          for (let s = 1; s < span; s++) {
            rowValues.push("");
            cellEls.push(cell);
          }
        }
        grid.push(rowValues);
        rowMeta.push(cellEls);
      }

      if (grid.length === 0) return "";
      const colCount = Math.max(...grid.map((r) => r.length));
      const pad = (r) => {
        const out = r.slice();
        while (out.length < colCount) out.push("");
        return out;
      };

      const alignments = [];
      const headerEls = rowMeta[0] || [];
      const firstBodyEls = rowMeta[1] || [];

      for (let c = 0; c < colCount; c++) {
        const colEl = colElements[c];
        const hdrEl = headerEls[c];
        const bodyEl = firstBodyEls[c];
        let align =
          explicitAlignFromElement(colEl) ||
          explicitAlignFromElement(hdrEl) ||
          explicitAlignFromElement(bodyEl);

        if (!align && bodyEl) {
          align = computedAlignFromElement(bodyEl, false);
        }
        if (!align && hdrEl) {
          align = computedAlignFromElement(hdrEl, safeLowerTag(hdrEl) === "th");
        }
        if (align === "left") alignments.push(":---");
        else if (align === "center") alignments.push(":---:");
        else if (align === "right") alignments.push("---:");
        else alignments.push("---");
      }

      const headerRow = pad(grid[0]);
      const bodyRows = grid.slice(1).map(pad);
      const lines = [
        "| " + headerRow.join(" | ") + " |",
        "| " + alignments.join(" | ") + " |",
        ...bodyRows.map((r) => "| " + r.join(" | ") + " |"),
      ];
      return "\n\n" + lines.join("\n") + "\n\n";
    }

    function serializeList(listEl, listDepth, insideCanvas) {
      const tag = safeLowerTag(listEl);
      let idx = Number.parseInt(listEl.getAttribute("start") || "1", 10);
      if (!Number.isFinite(idx) || idx < 0) idx = 1;
      const items = [];
      const indent = "  ".repeat(listDepth);
      const contIndent = "  ".repeat(listDepth + 1);

      for (const child of Array.from(listEl.children)) {
        if (safeLowerTag(child) !== "li") continue;

        let checkboxPrefix = "";
        const directCheckbox = Array.from(child.children).find(
          (c) => safeLowerTag(c) === "input" && String(c.getAttribute("type") || "").toLowerCase() === "checkbox"
        );
        if (directCheckbox) {
          checkboxPrefix = directCheckbox.checked || directCheckbox.hasAttribute("checked") ? "[x] " : "[ ] ";
        }

        const inlineParts = [];
        const nestedBlocks = [];
        for (const cNode of Array.from(child.childNodes)) {
          if (cNode === directCheckbox) continue;
          const cTag = safeLowerTag(cNode);
          if (cTag === "ul" || cTag === "ol") {
            const nestedStr = serializeList(cNode, listDepth + 1, insideCanvas).replace(/^\n+|\n+$/g, "");
            if (nestedStr) nestedBlocks.push(nestedStr);
          } else {
            inlineParts.push(toMd(cNode, listDepth + 1, insideCanvas));
          }
        }

        const marker = tag === "ol" ? `${idx++}. ` : "- ";
        const textBody = inlineParts.join("").replace(/^\n+|\n+$/g, "").trim();
        let line = indent + marker + checkboxPrefix;
        if (textBody) {
          const textLines = textBody.split("\n");
          line += textLines[0];
          for (let i = 1; i < textLines.length; i++) {
            line += "\n" + (textLines[i].trim() ? contIndent + textLines[i] : "");
          }
        }
        if (nestedBlocks.length > 0) {
          line += "\n" + nestedBlocks.join("\n");
        }
        items.push(line);
      }

      if (items.length === 0) return "";
      return (listDepth === 0 ? "\n\n" : "\n") + items.join("\n") + (listDepth === 0 ? "\n\n" : "\n");
    }

    function isFileExecutionSource(code) {
      const c = String(code || "");
      if (!c) return false;
      const docLib =
        /(?:\bfrom\s+(?:docx|pptx|openpyxl|xlsxwriter|reportlab|fpdf|weasyprint|pandas|matplotlib|zipfile|xlwt|xlrd|pypdf|pypdf2|fitz|pdfplumber|pdfkit|olefile|odf|odfpy|lxml|cairosvg|tabulate)\b|\bimport\s+(?:docx|pptx|openpyxl|xlsxwriter|reportlab|fpdf|weasyprint|pandas|matplotlib|zipfile|xlwt|xlrd|pypdf|pypdf2|fitz|pdfplumber|pdfkit|olefile|odf|odfpy|lxml|cairosvg|tabulate)\b|require\(\s*['"](?:docx|pptxgenjs|exceljs|jszip)['"]\s*\))/i.test(c);
      const extRef = /\.(?:docx?|xlsx?|pptx?|pdf|csv|tsv|zip|png|jpe?g|rtf|epub)\b/i.test(c);
      const saveCall =
        /(?:\.save|savefig|to_excel|to_csv|to_parquet|writeFileSync|writeFile|createWriteStream|\.writestr|ZipFile\s*\(|open\s*\([^)]*['"][wa]b?['"])/i.test(c);
      const literalSave =
        /(?:\.save|savefig|to_excel|to_csv|to_parquet|writeFileSync|writeFile|createWriteStream)\s*\([^)]*\.(?:docx?|xlsx?|pptx?|pdf|csv|tsv|zip|png|jpe?g|rtf|epub)\b/i.test(c);
      if (literalSave && (docLib || /\.save\s*\(/i.test(c))) return true;
      if (docLib && extRef && saveCall) return true;
      if (docLib && /(?:to_excel|to_csv|savefig)\s*\(/i.test(c)) return true;
      if (docLib && /\b(?:Document|Workbook|Presentation|ExcelWriter|SimpleDocTemplate|FPDF|load_workbook|open_workbook)\s*\(/i.test(c)) return true;
      if (
        /\bfrom\s+(?:docx\.(?:shared|enum|oxml|table|section)|pptx\.(?:util|dml|enum|chart|oxml)|openpyxl\.(?:styles|utils|chart|drawing|worksheet|formatting)|reportlab\.(?:lib|platypus|pdfgen|pdfbase|graphics))\b/i.test(c)
      ) {
        return true;
      }
      if (/['"]\/mnt\/data\/[^'"]+['"]/.test(c)) return true;
      if (
        /\b(?:libreoffice|soffice|pandoc|wkhtmltopdf|pdftoppm|unoconv)\b/i.test(c) &&
        /\b(?:subprocess|os\.system|os\.popen|check_output|check_call)\b|--headless|--convert-to/i.test(c)
      ) {
        return true;
      }
      if (/\bfrom\s+PIL\s+import\b|\bimport\s+PIL\b/i.test(c) && extRef && saveCall) return true;
      if (/Analyzing\s*Python\s*Code|Executing\s*Python\s*Code|Running\s*Python\s*Code|Python\s*Code\s*output|Code\s*execution\s*output/i.test(c)) return true;
      if (/^\s*(?:File\s+(?:saved|created|generated)\s+(?:to|at)|Successfully\s+(?:created|saved|generated)|Saved\s+to)\b[^\n]*\.(?:docx?|xlsx?|pptx?|pdf|csv|zip)\b/im.test(c)) return true;
      const docLibMention =
        /['"](?:docx|pptx|openpyxl|xlsxwriter|xlwt|xlrd|xlutils|reportlab|fpdf|pandas|pypdf|fitz)['"]/i.test(c);
      if (docLibMention && /(?:__import__|importlib|find_spec|AVAILABLE|NOT available)/i.test(c)) return true;
      // Generic environment probing (pkgutil listing installed modules,
      // find_spec/__import__ availability checks, pip/which/font scans):
      // internal execution machinery regardless of which library it probes.
      const envProbe =
        /\bpkgutil\b|\biter_modules\s*\(|\bfind_spec\s*\(|\bimportlib\.metadata\b|\bdistributions\s*\(\)|\bshutil\.which\s*\(/i.test(c) ||
        (/__import__\s*\(/i.test(c) && /(?:print\s*\(|ImportError|AVAILABLE)/i.test(c)) ||
        (/\bexcept\s+(?:ImportError|ModuleNotFoundError)\b/i.test(c) && /\bprint\s*\(/i.test(c)) ||
        (/\bsys\.(?:modules|path|version|executable)\b/i.test(c) && /\bprint\s*\(/i.test(c)) ||
        (/\bsubprocess\b/i.test(c) && /\bpip\b|\bwhich\b|['"]-c['"]/i.test(c)) ||
        (/(?:os\.listdir|glob\.glob|\.glob\s*\()/i.test(c) && /font/i.test(c));
      if (envProbe) return true;
      if (/matplotlib\.font_manager|fontManager\.ttflist|chinese_fonts/i.test(c)) return true;
      return false;
    }

    function toMd(node, listDepth = 0, insideCanvas = false) {
      if (!node) return "";
      if (node.nodeType === 3) return node.nodeValue || "";
      if (node.nodeType !== 1) return "";

      const tag = safeLowerTag(node);
      const cls = safeClassName(node);
      const clsLower = cls.toLowerCase();

      // Skip hidden UI chrome, controls, thinking blocks, citation drawers, deep research plan cards, and captured interactive cards
      if (
        tag === "mat-icon" ||
        tag === "gem-icon" ||
        tag === "model-thoughts" ||
        tag === "spark-thinking-steps" ||
        tag === "thinking-overlay" ||
        tag === "thinking-dots-animation" ||
        tag === "remy-goal-status-footer" ||
        tag === "message-actions" ||
        tag === "style" ||
        clsLower.includes("generated-image-controls") ||
        clsLower.includes("visually-hidden") ||
        clsLower.includes("cdk-visually-hidden") ||
        clsLower.includes("sr-only") ||
        clsLower.includes("ec-cue") ||
        clsLower.includes("katex-html") ||
        clsLower.includes("katex-mathml") ||
        tag === "mjx-assistive-mml" ||
        clsLower.includes("mjx_assistive_mathml") ||
        isCitationSourceContainer(node) ||
        isDeepResearchPlanElement(node) ||
        isActionConfirmationElement(node) ||
        capturedInteractiveNodes.has(node)
      ) {
        return "";
      }

      // MathJax v2 standalone <script type="math/tex"> vs regular <script>
      if (tag === "script") {
        const sType = String(node.getAttribute("type") || "").toLowerCase();
        if (sType.startsWith("math/tex")) {
          const tex = stripOuterTexDelimiters(node.textContent || "");
          if (!tex) return "";
          return sType.includes("mode=display") ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
        }
        return "";
      }

      // Hidden/collapsed subtrees (e.g. Gemini code-execution drawer holding
      // the python-docx script behind a generated .docx chip) are not reply
      // content. Math sources are exempt (handled above / below).
      if (!insideCanvas && tag !== "math" && tag !== "annotation" && !clsLower.includes("katex") && !clsLower.includes("math")) {
        const testIdLower = String(node.getAttribute?.("data-test-id") || "").toLowerCase();
        const nodeSig = `${tag} ${clsLower} ${testIdLower}`;
        let hiddenNode = Boolean(node.hidden) || node.getAttribute("aria-hidden") === "true" ||
          node.getAttribute("aria-expanded") === "false" && /expansion|code-execution|execution/.test(nodeSig) ||
          /code-execution|code_execution|execution-code|executable-code|code-execution-result|code-execution-output|code-output|execution-output|tool-code|tool-output|python-code-execution|analysis-code|sandbox-code|sandbox-output/.test(nodeSig);
        if (!hiddenNode && (tag === "mat-expansion-panel" || clsLower.includes("mat-expansion-panel"))) {
          // Angular Material puts aria-expanded on the panel HEADER, not
          // on the sibling content wrapper holding the code block.
          try {
            const panel = tag === "mat-expansion-panel" || clsLower.split(/\s+/).includes("mat-expansion-panel")
              ? node
              : node.closest && node.closest("mat-expansion-panel, .mat-expansion-panel");
            const header = panel && panel.querySelector
              ? panel.querySelector("mat-expansion-panel-header, .mat-expansion-panel-header, [aria-expanded]")
              : null;
            if (header && header.getAttribute("aria-expanded") === "false") hiddenNode = true;
            if (!hiddenNode && panel && panel.getAttribute && panel.getAttribute("aria-expanded") === "false") hiddenNode = true;
            // Even while expanded during live execution, a code-execution drawer panel
            // ("Show code" / "Hide code" / "Analyzing Python Code") is internal machinery.
            if (!hiddenNode && header) {
              const hdrText = cleanTextNoIcons(header);
              if (/^(?:show|hide)\s+(?:code|output)|analyz(?:ing|e)\s+(?:python\s+)?code|executing\s+python|code\s+execution|python\s+code(?:\s+output)?|显示代码|隐藏代码|正在分析|代码执行/i.test(hdrText)) {
                hiddenNode = true;
              }
            }
          } catch {}
        }
        if (!hiddenNode) {
          try {
            const st = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(node) : null;
            if (st && (st.display === "none" || st.visibility === "hidden")) hiddenNode = true;
            // Collapsed expansion content collapses via height:0 +
            // overflow:hidden instead of display:none.
            if (!hiddenNode && st && (st.height === "0px" || st.maxHeight === "0px") && st.overflow === "hidden" &&
                (clsLower.includes("mat-expansion-panel-content") || clsLower.includes("expansion") ||
                 (node.querySelector && node.querySelector("code-block")))) {
              hiddenNode = true;
            }
          } catch {}
        }
        if (hiddenNode) return "";
      }

      // Fenced code block — short-circuit BEFORE math/markdown/HTML so code characters are NEVER damaged!
      if (tag === "code-block" || tag === "pre") {
        const codeEl = node.querySelector("code") || (tag === "code-block" ? node.querySelector("pre") : null) || node;
        const langEl = node.querySelector(
          ".code-block-decoration span, .header span, .code-block-header span, [data-test-id='code-lang']"
        );
        let lang =
          (node.getAttribute("data-language") ||
            node.getAttribute("data-lang") ||
            codeEl.getAttribute("data-language") ||
            (langEl ? cleanTextNoIcons(langEl) : "") ||
            "").trim().toLowerCase();
        if (!lang) {
          const cm =
            safeClassName(codeEl).match(/(?:language|lang)-([a-z0-9_+-]+)/i) ||
            safeClassName(node).match(/(?:language|lang)-([a-z0-9_+-]+)/i);
          if (cm) lang = cm[1].toLowerCase();
        }
        lang = lang.replace(/[^a-z0-9_+-]/g, "");
        const code = extractRawCodeText(codeEl);
        // Code-execution source that produced a generated file in this turn
        // (python-docx/pptx/openpyxl script saving the .docx/.pptx/...) is
        // internal machinery, not reply text — official UI keeps it collapsed.
        // Always strip execution source, even mid-stream before the
        // file chip exists.
        if (!insideCanvas && isFileExecutionSource(code)) return "";
        const fence = "`".repeat(Math.max(3, maxBacktickRun(code) + 1));
        return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`;
      }

      // Inline code — short-circuit BEFORE math/markdown/HTML!
      if (tag === "code") {
        const raw = String(node.textContent || "");
        const ticks = "`".repeat(maxBacktickRun(raw) + 1);
        const needsSpace =
          raw.startsWith("`") ||
          raw.endsWith("`") ||
          (raw.length > 1 && raw.startsWith(" ") && raw.endsWith(" ") && raw.trim().length > 0);
        return needsSpace ? `${ticks} ${raw} ${ticks}` : `${ticks}${raw}${ticks}`;
      }

      // Canvas / GenUI / Interactive iframe blocks
      if (
        !insideCanvas &&
        (tag === "immersive-entry-chip" ||
          tag === "inline-preview" ||
          (tag === "gem-processing-card" && !node.closest("immersive-entry-chip")) ||
          tag === "genui-sandbox" ||
          clsLower.includes("svg-preview") ||
          clsLower.includes("genui-container") ||
          clsLower.includes("interactive-preview") ||
          (tag === "iframe" && (node.hasAttribute("srcdoc") || Boolean(node.srcdoc))))
      ) {
        extractCanvasOrGenUi(node);
        return "";
      }

      // Generated downloadable file chips (<generated-file>, e.g. ZIP archives) — NEVER treat as image!
      if (
        !insideCanvas &&
        (tag === "generated-file" ||
          tag === "generated-file-chip" ||
          tag === "file-preview-chip" ||
          tag === "file-download-chip" ||
          (tag === "generated-file-senna-preview" &&
            !(node.closest && node.closest("generated-file, generated-file-chip"))) ||
          /generated-file|file-chip|download-file/.test(
            String(node.getAttribute("data-test-id") || "")
          ))
      ) {
        extractGeneratedFile(node);
        return "";
      }
      if (!insideCanvas && tag === "a" && isGeneratedFileAnchor(node)) {
        extractGeneratedFile(node);
        return "";
      }

      // Rich cards (YouTube / Maps / Workspace / Web)
      if (!insideCanvas && isRichCardElement(node)) {
        extractRichCard(node);
        return "";
      }

      // Unified Media (Images, Video, Audio)
      if (
        !insideCanvas &&
        (tag === "generated-image" ||
          (tag === "single-image" && !node.closest("generated-image")) ||
          tag === "generated-video" ||
          tag === "video" ||
          clsLower.includes("generated-video") ||
          clsLower.includes("video-card") ||
          tag === "generated-audio" ||
          tag === "music-card" ||
          tag === "audio" ||
          clsLower.includes("generated-audio") ||
          clsLower.includes("music-card") ||
          clsLower.includes("audio-player"))
      ) {
        extractMediaElement(node);
        return "";
      }

      if (tag === "img") {
        if (!insideCanvas && !node.closest("generated-image, single-image, spark-thinking-steps, generated-file")) {
          extractMediaElement(node);
        }
        return "";
      }

      // Inline citation markers (<source-footnote>, <citation-marker>, citation <sup>/<a>/<button>)
      const isCitationMarker =
        tag === "source-footnote" ||
        tag === "citation-marker" ||
        tag === "grounding-citation" ||
        node.hasAttribute("data-citation-index") ||
        node.hasAttribute("data-source-url") ||
        ((tag === "sup" || tag === "button" || tag === "a" || tag === "span") &&
          (clsLower.includes("citation") ||
            clsLower.includes("footnote") ||
            clsLower.includes("grounding-badge") ||
            clsLower.includes("source-index")));

      if (isCitationMarker) {
        const innerAnchor = tag === "a" ? node : node.querySelector("a[href]");
        const url =
          node.getAttribute("data-source-url") ||
          node.getAttribute("data-url") ||
          (innerAnchor ? innerAnchor.href || innerAnchor.getAttribute("href") : "") ||
          "";
        const title =
          node.getAttribute("data-source-title") ||
          node.getAttribute("title") ||
          (innerAnchor ? innerAnchor.getAttribute("title") || innerAnchor.getAttribute("aria-label") : "") ||
          "";
        const rawIdx =
          node.getAttribute("data-citation-index") ||
          node.getAttribute("data-index") ||
          String(node.textContent || "").replace(/[\[\]\s]/g, "");
        const parsedIdx = Number.parseInt(rawIdx, 10);
        if (url || (Number.isInteger(parsedIdx) && parsedIdx > 0)) {
          const finalIdx = url
            ? registerCitation({
                index: Number.isInteger(parsedIdx) && parsedIdx > 0 ? parsedIdx : undefined,
                title,
                url,
                snippet: node.getAttribute("data-snippet") || "",
                faviconUrl: node.getAttribute("data-favicon") || "",
              })
            : parsedIdx;
          return `[${finalIdx}]`;
        }
      }

      // Official 2026 Luminous inline expandable concept link (<expansion-link><button class="ec-anchor"><span class="ec-anchor-text">...</span><sup class="ec-cue">?</sup></button></expansion-link>)
      // Preserve the concept term text cleanly inside prose/tables while stripping the visual "?" cue!
      if (tag === "expansion-link" || (tag === "button" && clsLower.includes("ec-anchor"))) {
        const anchorTextEl = node.querySelector(".ec-anchor-text");
        if (anchorTextEl) {
          return Array.from(anchorTextEl.childNodes)
            .map((c) => toMd(c, listDepth, insideCanvas))
            .join("");
        }
        return Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("");
      }

      if (tag === "button" || tag === "svg") {
        return "";
      }

      const rawDirectMathAttr =
        node.getAttribute("data-math") ||
        node.getAttribute("data-tex") ||
        node.getAttribute("data-latex") ||
        "";
      const rawMathTrimmed = rawDirectMathAttr.trim();
      const hasDirectMathAttr = rawMathTrimmed.length > 0;
      const dataDisplayAttr = String(node.getAttribute("data-display") || node.getAttribute("display") || "")
        .trim()
        .toLowerCase();
      const explicitInlineMath = tag === "math-inline" || clsLower.includes("math-inline");
      const directMathLooksBlock =
        hasDirectMathAttr &&
        (tag === "math-block" ||
          dataDisplayAttr === "block" ||
          dataDisplayAttr === "true" ||
          (!explicitInlineMath &&
            (tag === "div" || rawMathTrimmed.startsWith("$$") || rawMathTrimmed.startsWith("\\["))));

      // KaTeX & MathJax Block Math
      const isBlockMath =
        tag === "math-block" ||
        clsLower.includes("math-block") ||
        clsLower.includes("math-display") ||
        clsLower.includes("katex-display") ||
        clsLower.includes("mathjax_display") ||
        (tag === "mjx-container" &&
          (node.getAttribute("display") === "true" ||
            (node.hasAttribute("display") && node.getAttribute("display") !== "false"))) ||
        (tag === "math" && node.getAttribute("display") === "block") ||
        directMathLooksBlock;

      if (isBlockMath) {
        const tex = extractTexFromMathNode(node);
        if (tex) return `\n\n$$\n${tex}\n$$\n\n`;
        return "";
      }

      // KaTeX & MathJax Inline Math
      const isInlineMath =
        tag === "math-inline" ||
        clsLower.includes("math-inline") ||
        (clsLower.includes("katex") && !clsLower.includes("katex-html") && !clsLower.includes("katex-mathml")) ||
        tag === "mjx-container" ||
        tag === "math" ||
        clsLower.includes("mathjax") ||
        hasDirectMathAttr;

      if (isInlineMath) {
        const tex = extractTexFromMathNode(node);
        if (tex) return `$${tex}$`;
        return "";
      }

      // Strikethrough (<del>, <s>, <strike>, inline line-through style).
      // Leading/trailing whitespace moves outside the ~~ delimiters:
      // "~~ text ~~" is literal tildes in GFM, " ~~text~~ " renders.
      const isLineThroughSpan =
        tag === "span" &&
        /text-decoration(?:-line)?\s*:[^;]*line-through/i.test(
          String(node.getAttribute("style") || "")
        );
      if (tag === "del" || tag === "s" || tag === "strike" || isLineThroughSpan) {
        const inner = Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("");
        const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
        return m[2] ? `${m[1]}~~${m[2]}~~${m[3]}` : "";
      }

      // Semantic superscript & subscript
      if (tag === "sup") {
        const inner = Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("");
        return inner.trim() ? `<sup>${inner}</sup>` : "";
      }
      if (tag === "sub") {
        const inner = Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("");
        return inner.trim() ? `<sub>${inner}</sub>` : "";
      }

      // Collapsible <details> / <summary>
      if (tag === "details") {
        let summaryMd = "";
        const bodyParts = [];
        for (const child of Array.from(node.childNodes)) {
          if (safeLowerTag(child) === "summary" && !summaryMd) {
            summaryMd = Array.from(child.childNodes)
              .map((c) => toMd(c, listDepth, insideCanvas))
              .join("")
              .trim();
          } else {
            bodyParts.push(toMd(child, listDepth, insideCanvas));
          }
        }
        const bodyMd = bodyParts.join("").replace(/\n{3,}/g, "\n\n").trim();
        const header = summaryMd ? `<summary>${summaryMd}</summary>\n\n` : "";
        return `\n\n<details>\n${header}${bodyMd}\n\n</details>\n\n`;
      }
      if (tag === "summary") {
        const inner = Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("")
          .trim();
        return inner ? `<summary>${inner}</summary>\n\n` : "";
      }

      if (tag === "strong" || tag === "b") {
        const inner = Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("");
        return inner.trim() ? `**${inner}**` : "";
      }
      if (tag === "em" || tag === "i") {
        const inner = Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("");
        return inner.trim() ? `*${inner}*` : "";
      }
      if (tag === "a") {
        const href = String(node.getAttribute("href") || "").trim();
        const label =
          Array.from(node.childNodes)
            .map((c) => toMd(c, listDepth, insideCanvas))
            .join("")
            .trim() || href;
        if (/^https?:\/\//i.test(href)) {
          return `[${label}](${href})`;
        }
        return label;
      }
      if (/^h[1-6]$/.test(tag)) {
        const lvl = Number(tag[1]);
        const headingText = Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("")
          .trim();
        return headingText ? `\n\n${"#".repeat(lvl)} ${headingText}\n\n` : "";
      }
      if (tag === "hr") return "\n\n---\n\n";
      if (tag === "blockquote") {
        const inner = Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("")
          .replace(/(?:\n[ \t]*){2,}/g, "\n\n")
          .replace(/^\n+|\n+$/g, "")
          .trim();
        if (!inner) return "";
        const quoted = inner
          .split("\n")
          .map((line) => (line.trim() ? `> ${line}` : ">"))
          .join("\n");
        return `\n\n${quoted}\n\n`;
      }
      if (tag === "table") {
        return serializeTable(node, listDepth, insideCanvas);
      }
      if (tag === "ol" || tag === "ul") {
        return serializeList(node, listDepth, insideCanvas);
      }
      if (tag === "li") {
        const inner = Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("")
          .trim();
        return inner ? `- ${inner}\n` : "";
      }
      if (tag === "p") {
        const inner = Array.from(node.childNodes)
          .map((c) => toMd(c, listDepth, insideCanvas))
          .join("")
          .trim();
        return inner ? `\n\n${inner}\n\n` : "";
      }
      if (tag === "br") return "\n";

      return Array.from(node.childNodes)
        .map((c) => toMd(c, listDepth, insideCanvas))
        .join("");
    }

    // 0. Scan ALL interactive cards (permission/extension opt-in, elicitation, confirmation, inline choices) BEFORE markdown conversion
    //    so captured interactive cards are rendered faithfully with live passthrough buttons and excluded from duplicate markdown!
    const interactiveCards = [];
    const capturedInteractiveNodes = new Set();
    const seenCardSigs = new Set();
    const registerInteractiveCardNode = (el, opts = {}) => {
      if (!el || capturedInteractiveNodes.has(el)) return;
      for (const existing of capturedInteractiveNodes) {
        if (existing.contains(el) || el.contains(existing)) return;
      }
      const card = extractInteractiveCardFromElement(el, opts);
      if (!card) return;
      const sig = `${card.status}|${card.title}|${card.actions.map((a) => a.label).join(",")}|${card.codeBlock.slice(0, 80)}|${card.body.slice(0, 80)}`;
      if (seenCardSigs.has(sig)) return;
      seenCardSigs.add(sig);
      capturedInteractiveNodes.add(el);
      interactiveCards.push(card);
    };

    const targetedCardSelector = [
      "remy-elicitation-card",
      "remy-scheduled-task-chip",
      "remy-scheduled-task-confirmation-card",
      "remy-webview-authorization-card",
      "remy-closed-mandate-card",
      "remy-task-card",
      "follow-up",
      "action-card",
      "gmail-v2",
      "remy-confirmation-card-v2",
      "remy-confirmation-card",
      "[data-test-id='action-confirmation-card']",
      "elicitations",
      ".elicitations-container",
      "elicitation-card",
      "actuation-consent-card",
      "mcp-consent-card",
      "inline-consent-card",
      "workspace-inline-consent-card",
      "photos-consent-card",
      "vega-confirmation-card",
      "automation-plan-card",
      "agentic-confirmation-widget",
      "dialog-card",
      "extension-opt-in",
      "workspace-extension-opt-in",
      "tool-consent-card",
      "opt-in-card",
      "consent-card",
      "permission-card",
      "gem-banner",
      "[class*='extension-opt-in']",
      "[class*='permission-card']",
      "[class*='consent-card']",
      "[class*='elicitation']",
      "[class*='action-card']",
      "[class*='opt-in']",
    ].join(", ");
    for (const candidate of rootEl.querySelectorAll(targetedCardSelector)) {
      registerInteractiveCardNode(candidate);
    }
    // Universal heuristic fallback: any other visible container inside model-response holding clickable action buttons
    // (e.g. new Google Drive / Workspace / Tool / Clarification cards with arbitrary Angular tag names!)
    const allBtnCandidates = Array.from(rootEl.querySelectorAll('button, [role="button"]')).filter((btn) => {
      if (!isVisibleDomElement(btn) || isInteractiveCardExcludedZone(btn)) return false;
      if (btn.matches?.(".ec-anchor") || btn.closest?.("expansion-link, table, p, li, dd, dt, blockquote, h1, h2, h3, h4, h5, h6")) {
        return false;
      }
      for (const captured of capturedInteractiveNodes) {
        if (captured.contains(btn)) return false;
      }
      const lbl = cleanTextNoIcons(btn);
      if (!lbl || lbl.length > 60) return false;
      const aria = String(btn.getAttribute("aria-label") || "");
      if (/view source details for citation|open sources dialog|more options/i.test(aria)) {
        return false;
      }
      if (/^(copy|复制|expand|collapse|展开|收起|show more|show less|show code|hide code|show output|hide output|显示代码|隐藏代码|更多|close|关闭|learn more|了解详情|review risks|查看风险|export|导出|open|打开)$/i.test(lbl)) {
        return false;
      }
      return true;
    });
    const PROSE_NON_CARD_TAGS = new Set([
      "p",
      "li",
      "ul",
      "ol",
      "dl",
      "dt",
      "dd",
      "td",
      "th",
      "tr",
      "thead",
      "tbody",
      "tfoot",
      "caption",
      "colgroup",
      "table",
      "span",
      "a",
      "blockquote",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
    ]);
    for (const btn of allBtnCandidates) {
      let host = btn.parentElement;
      let bestHost = null;
      let depth = 0;
      while (host && host !== rootEl && depth < 6) {
        const hTag = safeLowerTag(host);
        if (
          hTag === "model-response" ||
          hTag === "response-container" ||
          hTag === "structured-content-container" ||
          hTag === "message-content"
        ) {
          break;
        }
        if (!PROSE_NON_CARD_TAGS.has(hTag)) {
          const txtLen = String(host.textContent || "").trim().length;
          if (txtLen > 12 && txtLen <= 900) {
            const btnCount = host.querySelectorAll('button, [role="button"]').length;
            if (btnCount >= 1 && btnCount <= 8) {
              bestHost = host;
              if (hTag.includes("-") || /card|banner|prompt|dialog|confirm|consent|permission|opt|action|elicit/i.test(safeClassName(host))) {
                break;
              }
            }
          }
        }
        host = host.parentElement;
        depth += 1;
      }
      if (bestHost) {
        registerInteractiveCardNode(bestHost);
      }
    }

    // 1. Convert primary Markdown content root (strictly ignoring thinking / plan / canvas / captured interactive subtrees)
    const mdRoot = findPrimaryMarkdownRoot(rootEl);
    let markdown = toMd(mdRoot, 0, false).replace(/\n{3,}/g, "\n\n").trim();

    // 2. Capture structured elements placed outside mdRoot inside rootEl
    for (const extraCanvas of findDeepAll(
      rootEl,
      "immersive-entry-chip, inline-preview, gem-processing-card, genui-sandbox, .svg-preview, .genui-container, .interactive-preview, iframe[srcdoc]"
    )) {
      extractCanvasOrGenUi(extraCanvas);
    }
    for (const extraCard of findDeepAll(
      rootEl,
      "youtube-card, yt-card, base-video, maps-card, place-card, map-place-card, workspace-card, drive-card, docs-card, gmail-card, calendar-card, remy-output-artifact-card, remy-artifact-card, web-card, link-preview-card, rich-card, [data-card-type], [data-rich-card], .youtube-card, .base-video-card, .maps-card, .place-card, .workspace-card, .remy-output-artifact-card, .remy-artifact-card, .rich-card"
    )) {
      extractRichCard(extraCard);
    }
    for (const extraGenFile of findDeepAll(rootEl, GENERATED_FILE_CHIP_TAGS)) {
      // Skip any chip nested inside another chip (not just senna-preview):
      // the outer chip is the file, the inner one is its rendering.
      if (extraGenFile.parentElement?.closest?.(GENERATED_FILE_CHIP_TAGS)) {
        continue;
      }
      extractGeneratedFile(extraGenFile);
    }
    // Click-only file cards: download button + visible filename label,
    // no anchor and no generated-file tag. Hardened against code blocks:
    // a <code-block> "Download code" button whose Python source mentions
    // "deck.pptx" must never scrape as a "code / FILE" chip.
    const CLICK_ONLY_EXCLUDED =
      "generated-file, generated-file-chip, code-block, pre, .code-block, [class*='code-block'], code-immersive-panel, immersive-entry-chip, inline-preview, table-block, .table-footer, file-preview-chip, file-download-chip, generated-file-senna-preview, [data-test-id*='generated-file'], [data-test-id*='file-chip'], [data-test-id*='download-file'], model-thoughts, spark-thinking-steps, message-actions, .response-footer, .turn-actions, sources-carousel, grounding-sources";
    const CLICK_ONLY_BOUNDARY_TAGS = new Set([
      "model-response", "response-container", "structured-content-container",
      "message-content", "code-block", "pre", "table-block",
    ]);
    const CLICK_ONLY_FILENAME_RE =
      /[^\s/\\]+\.(?:pdf|docx?|xlsx?|pptx?|zip|csv|tsv|txt|md|markdown|json|html?|xml|yaml|yml|rtf|epub)\b/i;
    // Filename must appear on a short leaf/label element (or the button's
    // own aria-label), never in arbitrary multi-line prose/code text.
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
        // Leaf-ish only: no element children besides icons.
        const nonIconChildren = Array.from(el.children || []).filter(
          (c) => !["mat-icon", "gem-icon", "svg"].includes(safeLowerTag(c))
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
    let clickOnlyOrdinal = 0;
    for (const dlBtn of findDeepAll(
      rootEl,
      "button[aria-label*='Download' i], button[aria-label*='下载'], button[aria-label*='Export' i], button[aria-label*='导出']"
    )) {
      if (dlBtn.closest && dlBtn.closest(CLICK_ONLY_EXCLUDED)) {
        continue;
      }
      let card = dlBtn.parentElement;
      for (let depth = 0; depth < 4 && card && card !== rootEl; depth += 1) {
        if (CLICK_ONLY_BOUNDARY_TAGS.has(safeLowerTag(card))) break;
        const text = String(card.textContent || "").trim();
        const containsCode = Boolean(card.querySelector?.("code-block, pre"));
        if (!containsCode && text.length <= 400 && clickOnlyCardHasFilenameLabel(card, dlBtn)) {
          const before = generatedFiles.length;
          extractGeneratedFile(card, {
            source: "click-only",
            chipLocator: { kind: "clickOnly", ordinal: clickOnlyOrdinal },
          });
          if (generatedFiles.length > before) {
            clickOnlyOrdinal += 1;
            generatedFileStats.clickOnlyCards += 1;
          }
          break;
        }
        card = card.parentElement;
      }
    }
    for (const extraAnchor of findDeepAll(rootEl, "a[download], a[href]")) {
      if (isGeneratedFileAnchor(extraAnchor)) extractGeneratedFile(extraAnchor);
    }
    for (const extraMedia of findDeepAll(
      rootEl,
      "generated-image, single-image, generated-video, single-video, video, generated-audio, music-card, generated-music, audio, .generated-video, .video-card, .generated-audio, .music-card, .audio-player, .music-player"
    )) {
      if (
        extraMedia.closest(
          "youtube-card, yt-card, maps-card, place-card, workspace-card, drive-card, rich-card, generated-file"
        )
      ) {
        continue;
      }
      extractMediaElement(extraMedia);
    }

    // 3. Extract citations from source cards / grounding drawers
    const sourceCards = rootEl.querySelectorAll(
      "sources-carousel a[href], grounding-sources a[href], source-card, citation-card, .sources-list a[href], .grounding-attributions a[href], [data-test-id*='source-card']"
    );
    for (const sc of sourceCards) {
      const linkEl = safeLowerTag(sc) === "a" ? sc : sc.querySelector("a[href]");
      const href = String(
        sc.getAttribute("data-source-url") || (linkEl ? linkEl.href || linkEl.getAttribute("href") : "") || ""
      ).trim();
      const titleEl = sc.querySelector(".source-title, .title, h4, h5");
      const snippetEl = sc.querySelector(".source-snippet, .snippet, p");
      const favImg = sc.querySelector("img.favicon, img[src*='favicon'], img");
      const title =
        String(sc.getAttribute("data-source-title") || "").trim() ||
        (titleEl ? cleanTextNoIcons(titleEl) : "") ||
        (linkEl ? cleanTextNoIcons(linkEl) : "");
      const snippet =
        String(sc.getAttribute("data-snippet") || "").trim() ||
        (snippetEl ? cleanTextNoIcons(snippetEl) : "");
      const faviconUrl =
        String(sc.getAttribute("data-favicon") || "").trim() ||
        (favImg ? String(favImg.getAttribute("src") || favImg.src || "").trim() : "");
      const explicitIdx = Number.parseInt(sc.getAttribute("data-citation-index") || sc.getAttribute("data-index") || "", 10);
      if (href || title) {
        registerCitation({
          index: Number.isInteger(explicitIdx) && explicitIdx > 0 ? explicitIdx : undefined,
          title,
          url: href,
          snippet,
          faviconUrl,
        });
      }
    }

    // 4. Thinking text, structured spark-thinking-steps timeline, duration, and active thinking state
    const thoughtsEl = rootEl.querySelector("model-thoughts, .thoughts-content, .thinking-content");
    const sparkEl = rootEl.querySelector("spark-thinking-steps");
    let thinkingText = "";
    const thinkingSteps = [];
    if (thoughtsEl) {
      const bodyEl = thoughtsEl.querySelector(".thoughts-body, .thinking-body, .markdown, .thoughts-content") || thoughtsEl;
      const bodyClone = bodyEl.cloneNode(true);
      bodyClone
        .querySelectorAll(".thoughts-header, .thinking-header, button, mat-icon, gem-icon, svg")
        .forEach((n) => n.remove());
      thinkingText = String(bodyClone.innerText || bodyClone.textContent || "").trim();
    }
    if (sparkEl) {
      const stepTexts = [];
      for (const row of sparkEl.querySelectorAll(".steps-list .step-row, .step-row")) {
        const st = cleanTextNoIcons(row.querySelector(".step-text") || row);
        if (!st) continue;
        stepTexts.push(st);
        let kind = "thought";
        const marker = row.querySelector(".step-marker");
        if (marker && marker.querySelector(".vert-connector")) {
          kind = "thought";
        } else {
          const iconHost = row.querySelector("mat-icon, gem-icon");
          const fontIcon = String(
            (iconHost && (iconHost.getAttribute("fonticon") || iconHost.getAttribute("data-mat-icon-name") || iconHost.getAttribute("fonticonname"))) ||
              ""
          ).toLowerCase();
          const tintSpan = row.querySelector(".tintable-icon, [style*='mask-image']");
          const maskStyle = String((tintSpan && tintSpan.getAttribute("style")) || "").toLowerCase();
          if (fontIcon.includes("check_circle") || /^complete$/i.test(st)) {
            kind = "complete";
          } else if (
            maskStyle.includes("monitor") ||
            maskStyle.includes("terminal") ||
            fontIcon.includes("monitor") ||
            fontIcon.includes("terminal") ||
            fontIcon.includes("computer")
          ) {
            kind = "terminal";
          } else if (
            fontIcon.includes("build") ||
            fontIcon.includes("handyman") ||
            fontIcon.includes("construction") ||
            row.querySelector(".step-icon")
          ) {
            kind = "tool";
          }
        }
        thinkingSteps.push({ kind, text: st });
      }
      if (!thinkingText && stepTexts.length > 0) {
        thinkingText = stepTexts.join("\n");
      }
    }

    let goalStatus = null;
    let waitingForUser = null;
    const convHost =
      (typeof rootEl.closest === "function" && rootEl.closest(".conversation-container, .conversation-turn")) ||
      rootEl.parentElement;
    const waitingBannerEl =
      rootEl.querySelector("spark-waiting-for-user-banner, [data-test-id='waiting-for-user-banner']") ||
      (convHost && convHost.querySelector("spark-waiting-for-user-banner, [data-test-id='waiting-for-user-banner']"));
    if (waitingBannerEl && isVisibleDomElement(waitingBannerEl)) {
      // CRITICAL: Google Angular mounts an empty placeholder <spark-waiting-for-user-banner><!----></spark-waiting-for-user-banner>
      // (width: 313, height: 0, text: "") from T+0s in EVERY Task Mode turn! Strictly require non-empty visible text!
      const waitMsg = cleanTextNoIcons(waitingBannerEl);
      if (waitMsg) {
        waitingForUser = { active: true, message: waitMsg };
      }
    }
    const goalFooterEl =
      rootEl.querySelector("remy-goal-status-footer, [data-test-id='remy-goal-status-footer']") ||
      (convHost && convHost.querySelector("remy-goal-status-footer, [data-test-id='remy-goal-status-footer']"));
    if (goalFooterEl && isVisibleDomElement(goalFooterEl)) {
      const label = cleanTextNoIcons(
        goalFooterEl.querySelector(".processing-state-text, [data-test-id='status-text']") || goalFooterEl
      );
      if (label) {
        // Pause icon alone is the running-generation pause control, not a
        // wait state; only the label proves waiting for the user.
        const isWaiting =
          /waiting for your input|waiting for input|waiting for user|needs? your (?:input|permission|confirmation)|等待.*输入|等待.*确认|需要.*确认|已暂停|paused/i.test(
            label
          );
        const isDone =
          !isWaiting &&
          (/complete|done|已完成|完成/i.test(label) ||
            Boolean(goalFooterEl.querySelector('[fonticon="check_circle"], [data-mat-icon-name="check_circle"]')));
        goalStatus = { status: isWaiting ? "waiting" : isDone ? "complete" : "working", label };
        if (isWaiting && !waitingForUser) {
          waitingForUser = { active: true, message: label };
        }
      }
    }
    if (!waitingForUser && interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking)) {
      waitingForUser = {
        active: true,
        message: goalStatus?.status === "waiting" ? goalStatus.label : "Waiting for your input",
      };
    }
    if (!goalStatus && waitingForUser?.active) {
      goalStatus = { status: "waiting", label: waitingForUser.message || "Waiting for your input" };
    }

    const thinkingOverlayEl = rootEl.querySelector("thinking-overlay");
    const thinkingOverlayHasBody = Boolean(
      thinkingOverlayEl &&
        isVisibleDomElement(thinkingOverlayEl) &&
        (Boolean(
          thinkingOverlayEl.querySelector(
            "thinking-dots-animation, [lottie-animation], mat-spinner, mat-progress-spinner, [role='progressbar']"
          )
        ) ||
          Boolean(cleanTextNoIcons(thinkingOverlayEl)))
    );
    const thinkingOverlayText = thinkingOverlayHasBody ? cleanTextNoIcons(thinkingOverlayEl) : "";

    const thinkingScope = thoughtsEl || sparkEl || (thinkingOverlayHasBody ? thinkingOverlayEl : null);
    const thinkingHeaderEl =
      (thinkingScope &&
        thinkingScope.querySelector(
          ".thoughts-header, .thinking-header, button[aria-label*='thought' i], button[aria-label*='思考'], .header"
        )) ||
      rootEl.querySelector(".thoughts-header, .thinking-header");
    const thinkingHeaderText = thinkingHeaderEl ? cleanTextNoIcons(thinkingHeaderEl) : "";
    const isGenericThinkingLabel = (txt) =>
      !txt || /^(?:Thinking|Thoughts?|Show thinking|正在思考|已思考(?:\s*[\d.]+\s*[秒分s])?)$/i.test(txt);
    const thinkingTitle = !isGenericThinkingLabel(thinkingHeaderText)
      ? thinkingHeaderText
      : !isGenericThinkingLabel(thinkingOverlayText)
        ? thinkingOverlayText
        : "";
    const rawThinkingDuration =
      (thinkingScope &&
        (thinkingScope.getAttribute("data-thinking-duration") || thinkingScope.getAttribute("data-duration-sec"))) ||
      (thinkingHeaderEl &&
        (thinkingHeaderEl.getAttribute("data-duration-sec") ||
          thinkingHeaderEl.getAttribute("aria-label") ||
          thinkingHeaderText)) ||
      "";
    const isThinking = Boolean(
      thinkingOverlayHasBody ||
        (thinkingScope &&
          (thinkingScope.getAttribute("aria-busy") === "true" ||
            thinkingScope.getAttribute("data-thinking") === "true" ||
            safeClassName(thinkingScope).toLowerCase().includes("thinking-active") ||
            safeClassName(thinkingScope).toLowerCase().includes("in-progress") ||
            thinkingScope.querySelector(
              "mat-spinner, mat-progress-spinner, [role='progressbar'], .shimmer-loading, thinking-dots-animation, [lottie-animation]"
            ) ||
            /^(?:Thinking|正在思考)/i.test(thinkingHeaderText)))
    );

    // 5. Drafts counter
    let activeIndex = 0;
    let totalCount = 1;
    let canSwitch = false;
    const draftScope = rootEl.querySelector(
      ".draft-switcher, [data-test-id*='draft'], draft-picker, [data-draft-count], .drafts-container"
    );
    if (draftScope) {
      const attrActive = Number.parseInt(draftScope.getAttribute("data-active-draft") || "", 10);
      const attrTotal = Number.parseInt(
        draftScope.getAttribute("data-draft-count") || draftScope.getAttribute("data-total-drafts") || "",
        10
      );
      if (Number.isInteger(attrTotal) && attrTotal >= 1) {
        totalCount = attrTotal;
        activeIndex = Number.isInteger(attrActive) && attrActive >= 0 ? Math.min(attrActive, totalCount - 1) : 0;
      } else {
        const tabs = Array.from(draftScope.querySelectorAll('[role="tab"], .draft-item, button[data-draft-index]'));
        if (tabs.length > 0) {
          totalCount = tabs.length;
          const found = tabs.findIndex(
            (t) =>
              t.getAttribute("aria-selected") === "true" ||
              t.getAttribute("aria-pressed") === "true" ||
              safeClassName(t).toLowerCase().includes("active") ||
              safeClassName(t).toLowerCase().includes("selected")
          );
          activeIndex = found >= 0 ? found : 0;
        } else {
          const txt = cleanTextNoIcons(draftScope);
          const m = txt.match(/(\d+)\s*(?:\/|of|／)\s*(\d+)/i);
          if (m) {
            const cur = Number.parseInt(m[1], 10);
            const tot = Number.parseInt(m[2], 10);
            if (tot >= 1) {
              totalCount = tot;
              activeIndex = Math.max(0, Math.min(tot - 1, cur - 1));
            }
          }
        }
      }
      canSwitch = totalCount > 1;
    }

    // 6. Upstream feedback state (none / up / down)
    let feedbackState = "none";
    const isBtnActive = (btn) => {
      if (!btn) return false;
      const cls = safeClassName(btn).toLowerCase();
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
    const thumbUpBtn = rootEl.querySelector(
      '[data-test-id="thumb-up"], button[aria-label*="Good response" i], button[aria-label*="Thumb up" i], button[aria-label*="有帮助"], button[data-feedback="up"]'
    );
    const thumbDownBtn = rootEl.querySelector(
      '[data-test-id="thumb-down"], button[aria-label*="Bad response" i], button[aria-label*="Thumb down" i], button[aria-label*="没帮助"], button[data-feedback="down"]'
    );
    if (isBtnActive(thumbUpBtn)) {
      feedbackState = "up";
    } else if (isBtnActive(thumbDownBtn)) {
      feedbackState = "down";
    }

    // 7. Deep Research / Agentic Plan approval card
    let deepResearchPlan = null;
    const planEl = rootEl.querySelector(
      "deep-research-plan, research-plan-card, agentic-plan-card, [data-test-id*='research-plan'], .research-plan-card, .deep-research-plan"
    );
    if (planEl) {
      const explicitStatus = String(planEl.getAttribute("data-status") || "").trim().toLowerCase();
      let status = explicitStatus;
      if (!status) {
        if (planEl.querySelector("textarea, [contenteditable='true']")) {
          status = "editing";
        } else if (planEl.querySelector("mat-spinner, mat-progress-spinner, [role='progressbar'], .running")) {
          status = "running";
        } else if (
          planEl.querySelector(
            'button[data-action="start"], button[data-test-id="confirm-button"], button[aria-label*="Start research" i], button[aria-label*="开始研究"]'
          ) ||
          /start research|开始研究/i.test(cleanTextNoIcons(planEl))
        ) {
          status = "pending_approval";
        } else if (safeClassName(planEl).toLowerCase().includes("cancelled")) {
          status = "cancelled";
        } else {
          status = "completed";
        }
      }
      const title =
        String(planEl.getAttribute("data-title") || "").trim() ||
        cleanTextNoIcons(planEl.querySelector(".plan-card-title, [data-test-id='title'], .plan-title, .title, h3, h4")) ||
        "Deep research plan";
      const steps = Array.from(planEl.querySelectorAll(".plan-step-title, [data-test-id='plan-step'] .plan-step-title, .plan-step, .research-step, ol li, ul li"))
        .map((li) => cleanTextNoIcons(li))
        .filter(Boolean);
      const rawSources =
        planEl.getAttribute("data-sources-count") ||
        (cleanTextNoIcons(planEl.querySelector(".sources-count, .research-sources")) || "").match(/\d+/)?.[0] ||
        "0";
      const sourcesCount = Math.max(0, Number.parseInt(rawSources, 10) || 0);
      deepResearchPlan = { status, title, steps, sourcesCount };
    }

    // 7b. Remy / Agent Action Confirmation Card (remy-confirmation-card-v2 / Run Command)
    // Multi-step Task turns often render multiple confirmation cards inside the same <model-response>.
    // Always scan ALL cards and prefer the latest PENDING card (falling back to the latest card if all resolved).
    let actionConfirmation = null;
    const confirmCandidates = Array.from(
      rootEl.querySelectorAll(
        "remy-confirmation-card-v2, remy-confirmation-card, action-card remy-confirmation-card-v2, [data-test-id='action-confirmation-card']"
      )
    );
    const parseConfirmCard = (confirmEl) => {
      const headerEl =
        confirmEl.querySelector("[data-test-id='gem-banner-title-slot'] .header-text, .v2-header .header-text, .banner-title h3, h3");
      const warningEl = confirmEl.querySelector(".body-row .body-text, [data-test-id='gem-banner-description-slot'] .body-row p");
      const detailBodyEl = confirmEl.querySelector(".detail-container .detail-body, .collapsed-details .detail-body");
      const detailParagraphs = detailBodyEl
        ? Array.from(detailBodyEl.querySelectorAll("p, pre, code"))
            .map((p) => String(p.textContent || "").trim())
            .filter(Boolean)
        : [];
      let detailSummary = "";
      let detailCommand = "";
      if (detailParagraphs.length >= 2) {
        detailSummary = detailParagraphs[0];
        detailCommand = detailParagraphs
          .slice(1)
          .join("\n")
          .replace(/^[\s`]+|[\s`]+$/g, "")
          .trim();
      } else if (detailParagraphs.length === 1) {
        detailCommand = detailParagraphs[0].replace(/^[\s`]+|[\s`]+$/g, "").trim();
      } else if (detailBodyEl) {
        detailCommand = cleanTextNoIcons(detailBodyEl).replace(/^[\s`]+|[\s`]+$/g, "").trim();
      }

      const discEl = confirmEl.querySelector(".disclaimer-text");
      const riskLinkEl = discEl ? discEl.querySelector("a[href]") : null;
      const risksUrl = riskLinkEl ? String(riskLinkEl.href || riskLinkEl.getAttribute("href") || "").trim() : "";
      const risksLabel = riskLinkEl ? cleanTextNoIcons(riskLinkEl) : "Review risks";
      let disclaimerText = "";
      if (discEl) {
        const discClone = discEl.cloneNode(true);
        discClone.querySelectorAll("a").forEach((a) => a.remove());
        disclaimerText = cleanTextNoIcons(discClone);
      }

      const isBtnEnabled = (b) =>
        Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true" && !b.hasAttribute("disabled"));
      const allConfirmBtns = Array.from(confirmEl.querySelectorAll(".button-group button, .button-row button, button"));
      const NEG_CONFIRM_RE =
        /^\s*(?:no\s*thanks?|not\s*now|cancel|deny|don'?t\s*allow|do\s*not\s*allow|decline|decline\s*all|skip|dismiss|reject|later|取消|不用了|拒绝|不允许|跳过|暂不)\s*$/i;
      const HIGH_ALLOW_RE =
        /^\s*(?:always\s*allow|allow\s*always|allow\s*for\s*this\s*(?:chat|conversation|session)|allow\s*all|confirm\s*all|approve\s*all|始终允许|总是允许|在此对话中允许|全部允许|确认全部)\s*$/i;
      const STD_ALLOW_RE =
        /^\s*(?:allow|allow\s*once|allow\s*this\s*time|allow\s*access|confirm|approve|continue|proceed|允许|本次允许|允许一次|允许访问|确认|同意|继续)\s*$/i;

      const denyBtn =
        confirmEl.querySelector(".secondary-button button, button[data-action='deny']") ||
        allConfirmBtns.find((b) => NEG_CONFIRM_RE.test(cleanTextNoIcons(b)));

      // Prefer a one-time/standard Allow over "Always allow" / "Allow all":
      // a single Allow click in the mirror must not silently grant standing
      // upstream permission. The always variant is only surfaced when it is
      // the sole allow option on the card.
      const pickPreferredAllowBtn = (candidates) => {
        const usable = candidates.filter((b) => {
          const txt = cleanTextNoIcons(b);
          return txt && !NEG_CONFIRM_RE.test(txt);
        });
        return (
          usable.find((b) => isBtnEnabled(b) && STD_ALLOW_RE.test(cleanTextNoIcons(b))) ||
          usable.find((b) => isBtnEnabled(b) && HIGH_ALLOW_RE.test(cleanTextNoIcons(b))) ||
          usable.find((b) => STD_ALLOW_RE.test(cleanTextNoIcons(b))) ||
          usable.find((b) => HIGH_ALLOW_RE.test(cleanTextNoIcons(b))) ||
          null
        );
      };
      const primaryAllowCandidate = confirmEl.querySelector(".primary-button button, button[data-action='allow']");
      const allowBtn =
        pickPreferredAllowBtn(allConfirmBtns) ||
        (primaryAllowCandidate && !NEG_CONFIRM_RE.test(cleanTextNoIcons(primaryAllowCandidate))
          ? primaryAllowCandidate
          : null);

      const isPending = isBtnEnabled(allowBtn) || isBtnEnabled(denyBtn);
      const allowBtnText = allowBtn ? cleanTextNoIcons(allowBtn) : "";
      const allowScope = HIGH_ALLOW_RE.test(allowBtnText)
        ? "always"
        : /allow\s*once|allow\s*this\s*time|本次允许|允许一次/i.test(allowBtnText)
          ? "once"
          : "standard";

      return {
        status: isPending ? "pending" : "resolved",
        title: (headerEl ? cleanTextNoIcons(headerEl) : "") || "Run Command",
        warningText: (warningEl ? cleanTextNoIcons(warningEl) : "") || "This action has been flagged as potentially unsafe.",
        summary: detailSummary,
        command: detailCommand,
        disclaimerText: disclaimerText || "Review actions and info you may consider sensitive.",
        risksUrl: risksUrl || "https://support.google.com/gemini?p=lm_agent_risks&hl=en",
        risksLabel: risksLabel || "Review risks",
        denyLabel: (denyBtn ? cleanTextNoIcons(denyBtn) : "") || "Don't allow",
        allowLabel: allowBtnText || "Allow",
        allowScope,
      };
    };
    if (confirmCandidates.length > 0) {
      // Deduplicate nested containers (e.g. action-card wrapping remy-confirmation-card-v2)
      const uniqueConfirmEls = confirmCandidates.filter(
        (el) => !confirmCandidates.some((other) => other !== el && el.contains(other))
      );
      const parsedConfirmations = uniqueConfirmEls.map(parseConfirmCard);
      const latestPending = [...parsedConfirmations].reverse().find((c) => c.status === "pending");
      actionConfirmation = latestPending || parsedConfirmations[parsedConfirmations.length - 1] || null;
    }

    // 8. Turn actions
    const actionsScope = rootEl.querySelector("message-actions, .response-footer, .turn-actions") || rootEl;
    const checkAction = (selector, defaultVal) => {
      const btn = actionsScope.querySelector(selector);
      if (!btn) return defaultVal;
      return !btn.disabled && btn.getAttribute("aria-disabled") !== "true";
    };

    const turnActions = {
      canEdit: false,
      canRedo: checkAction('[data-test-id="regenerate"], button[aria-label*="Regenerate" i], button[aria-label*="重新生成"]', true),
      canModify: checkAction('[data-test-id="modify"], button[aria-label*="Modify" i], button[aria-label*="调整回复"]', true),
      canShare: checkAction('[data-test-id="share"], button[aria-label*="Share" i], button[aria-label*="分享"]', true),
      canListen: checkAction('[data-test-id="listen"], button[aria-label*="Listen" i], button[aria-label*="朗读"]', true),
    };

    return {
      role: "model",
      markdown,
      thinking: {
        title: thinkingTitle,
        text: thinkingText,
        steps: thinkingSteps,
        durationSec: rawThinkingDuration || null,
        isThinking,
      },
      citations,
      richCards,
      media,
      pendingMedia: {
        ...pendingMedia,
        total: pendingMedia.image + pendingMedia.video + pendingMedia.audio + pendingMedia.file,
      },
      unresolvedBlobMedia: {
        ...unresolvedBlobMedia,
        total:
          unresolvedBlobMedia.image +
          unresolvedBlobMedia.video +
          unresolvedBlobMedia.audio +
          unresolvedBlobMedia.file,
      },
      generatedFiles,
      generatedFileStats: {
        ...generatedFileStats,
        pendingFile: pendingMedia.file,
        unresolvedFile: unresolvedBlobMedia.file,
        canvases: canvases.length,
        documentCanvases: canvases.filter((c) =>
          ["document", "chip", "code"].includes(String(c.kindHint || ""))
        ).length,
        shadowHosts: countShadowHosts(rootEl),
        clickOnlyCards: generatedFileStats.clickOnlyCards,
        richCards: richCards.length,
        customTags: [
          ...new Set(
            Array.from(rootEl.querySelectorAll("*"))
              .map((el) => safeLowerTag(el))
              .filter((t) => t.includes("-") && /file|senna|artifact|immersive|preview|download|code|drive|card/.test(t))
          ),
        ].slice(0, 16),
      },
      canvases,
      drafts: {
        activeIndex,
        totalCount,
        canSwitch,
      },
      feedbackState,
      deepResearchPlan,
      actionConfirmation,
      interactiveCards,
      waitingForUser,
      goalStatus,
      turnActions,
    };
  }

  function extractTurnElement(el) {
    if (!el || el.nodeType !== 1) return null;
    const tag = safeLowerTag(el);
    const cls = safeClassName(el).toLowerCase();
    const roleAttr = String(el.getAttribute("data-role") || "").toLowerCase();
    if (tag === "user-query" || cls.includes("user-query") || roleAttr === "user") {
      return extractUserTurnElement(el);
    }
    return extractModelTurnElement(el);
  }

  function attachPageLevelWidgetsToTurn(doc, targetModelTurn) {
    if (!doc || !targetModelTurn || targetModelTurn.role !== "model") return targetModelTurn;
    if (!Array.isArray(targetModelTurn.interactiveCards)) targetModelTurn.interactiveCards = [];

    const appendCardIfNew = (card) => {
      if (!card) return;
      const dup = targetModelTurn.interactiveCards.some(
        (existing) =>
          existing.kind === card.kind &&
          existing.title === card.title &&
          (existing.actions || []).map((a) => a.label).join(",") === (card.actions || []).map((a) => a.label).join(",")
      );
      if (dup) return;
      targetModelTurn.interactiveCards.push(card);
      if (card.status === "pending" && !card.nonBlocking && !targetModelTurn.waitingForUser?.active) {
        targetModelTurn.waitingForUser = {
          active: true,
          message: card.kind === "elicitation" ? "Waiting for your answer" : "Waiting for your input",
        };
      }
    };

    // 1. Official bottom-docked <remy-elicitation-card> inside <input-container> (outside <model-response>!)
    for (const elicitEl of Array.from(doc.querySelectorAll("remy-elicitation-card"))) {
      if (!isVisibleDomElement(elicitEl)) continue;
      const card = extractElicitationCardFromElement(elicitEl);
      if (card) appendCardIfNew(card);
    }

    // 2. Official <prompt-flow-bar> suggested continuation cards inside <input-container>
    for (const pfbEl of Array.from(doc.querySelectorAll("prompt-flow-bar"))) {
      if (!isVisibleDomElement(pfbEl)) continue;
      const btns = Array.from(pfbEl.querySelectorAll("button")).filter(
        (b) => isVisibleDomElement(b) && cleanTextNoIcons(b) && cleanTextNoIcons(b).length <= 60
      );
      if (btns.length === 0) continue;
      const heading = cleanTextNoIcons(pfbEl.querySelector("h2, h3, h4, .title, .card-title")) || "Suggested next steps";
      appendCardIfNew({
        sourceTag: "prompt-flow-bar",
        kind: "follow_up",
        status: "pending",
        nonBlocking: true,
        title: heading,
        body: "",
        codeBlock: "",
        iconUrl: "",
        links: [],
        actions: btns.slice(0, 6).map((b, idx) => ({
          index: idx,
          label: cleanTextNoIcons(b),
          ariaLabel: String(b.getAttribute("aria-label") || "").trim(),
          variant: idx === 0 ? "primary" : "secondary",
          role: "option",
          disabled: Boolean(b.disabled || b.getAttribute("aria-disabled") === "true"),
        })),
        inputs: [],
        isRemyConfirm: false,
      });
    }

    // 3. Active visible non-system modal dialogs (mandate expired, MCP/tool auth, Drive share confirm, etc.)
    // Deduplicate nested containers (e.g. <mat-dialog-container> wrapping <bard-mcp-tool-confirm-dialog>)
    // so the innermost semantic dialog component wins with its exact sourceTag!
    const rawDialogs = Array.from(
      doc.querySelectorAll(
        'mat-dialog-container, [role="dialog"], [role="alertdialog"], remy-mandate-expired-dialog, tool-authorization-dialog, bard-mcp-tool-confirm-dialog, custom-mcp-app-consent-dialog, drive-share-confirmation-dialog'
      )
    );
    const dialogs = rawDialogs.filter(
      (dlg) => !rawDialogs.some((other) => other !== dlg && dlg.contains(other))
    );
    for (const dlg of dialogs) {
      if (!isVisibleDomElement(dlg)) continue;
      if (dlg.closest("model-response")) continue;
      const textSample = String(dlg.textContent || "").trim();
      if (!textSample || textSample.length > 2000) continue;
      // Ignore Gemini's own settings/help/share/feedback/cookie/account modals,
      // while NEVER filtering out plugin/MCP/extension consent dialogs that merely mention "in Settings" in their disclaimer!
      const isExplicitConsentDialog =
        dlg.matches?.(
          "remy-mandate-expired-dialog, tool-authorization-dialog, bard-mcp-tool-confirm-dialog, custom-mcp-app-consent-dialog, drive-share-confirmation-dialog"
        ) ||
        /\b(?:allow|always allow|allow once|authorize|connect|consent|permission|extension|plugin|mcp|tool|workspace|grant access)\b|允许|授权|连接|插件|扩展|工具权限/i.test(
          textSample
        );
      if (
        /keyboard shortcuts|dark theme|help center|public link|share chat|send feedback|sign in to google|delete chat|rename chat|快捷键|深色主题|删除对话|重命名对话|分享链接/i.test(
          textSample
        ) ||
        (!isExplicitConsentDialog && /\bsettings\b|通用设置|外观设置/i.test(textSample))
      ) {
        continue;
      }
      const card = extractInteractiveCardFromElement(dlg, { cardKindHint: "dialog" });
      if (!card || card.actions.length === 0) continue;
      appendCardIfNew(card);
    }

    return targetModelTurn;
  }

  function attachActivePageDialogsToTurns(doc, turns) {
    if (!doc || !Array.isArray(turns) || turns.length === 0) return turns;
    let lastModel = null;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]?.role === "model") {
        lastModel = turns[i];
        break;
      }
    }
    if (!lastModel) return turns;
    attachPageLevelWidgetsToTurn(doc, lastModel);
    return turns;
  }

  function extractConversationDocument(doc = document) {
    if (!doc || typeof doc.querySelectorAll !== "function") return [];
    const turns = [];
    const containers = Array.from(doc.querySelectorAll("div.conversation-container, .conversation-turn"));
    if (containers.length > 0) {
      for (const c of containers) {
        const uq = c.querySelector("user-query, .user-query, [data-role='user']");
        const mr = c.querySelector("model-response, .model-response, [data-role='model']");
        if (uq) {
          const uTurn = extractUserTurnElement(uq);
          if (uTurn.markdown || uTurn.userAttachments.length > 0 || mr) turns.push(uTurn);
        }
        if (mr) {
          turns.push(extractModelTurnElement(mr));
        }
      }
      if (turns.length > 0) return attachActivePageDialogsToTurns(doc, turns);
    }

    const nodes = doc.querySelectorAll("user-query, model-response, [data-role='user'], [data-role='model']");
    for (const node of nodes) {
      const turn = extractTurnElement(node);
      if (turn) turns.push(turn);
    }
    return attachActivePageDialogsToTurns(doc, turns);
  }

  return {
    extractTurnElement,
    extractUserTurnElement,
    extractModelTurnElement,
    extractElicitationCardFromElement,
    attachPageLevelWidgetsToTurn,
    extractConversationDocument,
  };
}

export const BROWSER_TURN_EXTRACTOR_SCRIPT = `(${__createBrowserTurnExtractor.toString()})()`;

export function getBrowserTurnExtractorScript() {
  return BROWSER_TURN_EXTRACTOR_SCRIPT;
}

/**
 * When official Gemini mounts a multi-step `<remy-elicitation-card>` (`1/N`, N > 1),
 * stepping through `.card-actions button[aria-label="Next"]` is pure local Angular signal state
 * (zero network calls). This helper reads all steps once, caches them on `cardEl.__gemMultiStepCache`,
 * and restores the card back to its original step index so subsequent polls are 0ms and flicker-free.
 */
export async function hydrateMultiStepElicitationCard(page, { stepWaitMs = 45 } = {}) {
  if (!page || (typeof page.isClosed === "function" && page.isClosed()) || typeof page.evaluate !== "function") {
    return false;
  }
  try {
    const meta = await page.evaluate(() => {
      const card = document.querySelector("remy-elicitation-card");
      if (!card) return null;
      const st = window.getComputedStyle(card);
      const r = card.getBoundingClientRect();
      if (st.display === "none" || st.visibility === "hidden" || r.width < 1 || r.height < 1) return null;
      const pagText = String(card.querySelector(".pagination-text")?.textContent || "").trim();
      const m = pagText.match(/(\d+)\s*(?:\/|of|／)\s*(\d+)/i);
      if (!m) return null;
      const cur = Math.max(0, Number.parseInt(m[1], 10) - 1);
      const tot = Math.min(12, Math.max(1, Number.parseInt(m[2], 10)));
      if (tot <= 1) return null;
      const curTitle = String(card.querySelector(".card-title")?.textContent || "").replace(/\s+/g, " ").trim();
      const cached = card.__gemMultiStepCache;
      if (cached && Array.isArray(cached.questions) && cached.questions.length === tot && cached.questions[cur]?.title === curTitle) {
        return { alreadyCached: true, cur, tot };
      }
      return { alreadyCached: false, cur, tot };
    });
    if (!meta || meta.alreadyCached || meta.tot <= 1) return false;

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const readStep = async () =>
      page.evaluate(() => {
        const card = document.querySelector("remy-elicitation-card");
        if (!card) return null;
        const clean = (el) => {
          if (!el) return "";
          const c = el.cloneNode(true);
          c.querySelectorAll("mat-icon, gem-icon, .material-symbols-outlined, .google-symbols, svg").forEach((n) => n.remove());
          return String(c.textContent || "").replace(/\s+/g, " ").trim();
        };
        const title = clean(card.querySelector(".card-title, #elicitation-card-question"));
        const rows = Array.from(card.querySelectorAll('.card-options .option-row, .card-options [role="option"]'));
        const options = rows
          .map((row, idx) => {
            const prefix = clean(row.querySelector(".option-prefix")) || String(idx + 1);
            const label = clean(row.querySelector(".option-text")) || clean(row);
            if (!label) return null;
            const selected =
              row.getAttribute("aria-selected") === "true" ||
              String(row.className || "").toLowerCase().includes("selected");
            return { index: idx, prefix, label, selected };
          })
          .filter(Boolean);
        const hasMulti = rows.some(
          (row) =>
            Boolean(row.querySelector(".multi-checkbox, .multi-checkbox-wrapper")) ||
            !String(row.className || "").toLowerCase().includes("single-select")
        );
        const ta = card.querySelector("textarea.elicitation-custom-input, textarea");
        return {
          title,
          mode: options.length === 0 ? "text" : hasMulti ? "multi" : "single",
          options,
          allowCustomInput: Boolean(ta),
          customInputPlaceholder: ta ? String(ta.getAttribute("placeholder") || ta.getAttribute("aria-label") || "").trim() : "",
          customInputValue: ta ? String(ta.value ?? "").trim() : "",
        };
      });

    const clickNav = async (dir) =>
      page.evaluate((direction) => {
        const card = document.querySelector("remy-elicitation-card");
        if (!card) return false;
        const sel =
          direction === "prev"
            ? '.card-actions button[aria-label*="Previous" i], .card-actions gem-icon-button[fonticonname="chevron_left"] button'
            : '.card-actions button[aria-label*="Next" i], .card-actions gem-icon-button[fonticonname="chevron_right"] button';
        const btn = card.querySelector(sel);
        if (!btn || btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
        btn.click();
        return true;
      }, dir);

    // Move back to step 0 if needed
    for (let i = 0; i < meta.cur; i += 1) {
      if (!(await clickNav("prev"))) break;
      await sleep(stepWaitMs);
    }

    const questions = [];
    for (let i = 0; i < meta.tot; i += 1) {
      const q = await readStep();
      if (q) questions.push({ index: i, ...q });
      if (i < meta.tot - 1) {
        if (!(await clickNav("next"))) break;
        await sleep(stepWaitMs);
      }
    }

    // Restore back to original step index
    const finalPos = Math.max(0, questions.length - 1);
    const backSteps = Math.max(0, finalPos - meta.cur);
    for (let i = 0; i < backSteps; i += 1) {
      if (!(await clickNav("prev"))) break;
      await sleep(stepWaitMs);
    }

    if (questions.length === meta.tot) {
      await page.evaluate((qs) => {
        const card = document.querySelector("remy-elicitation-card");
        if (card) {
          card.__gemMultiStepCache = { totalSteps: qs.length, questions: qs };
        }
      }, questions);
      return true;
    }
  } catch {
    // Non-fatal: single-step extraction fallback remains intact
  }
  return false;
}

/**
 * Resolves dynamically-populated interactive GenUI / SVG iframes (where `srcdoc` was empty)
 * via Playwright `handle.contentFrame()`, preserving full HTML/CSS/JS/Chart/React/SVG content,
 * enforcing byte & timeout bounds, and strictly disposing every ElementHandle in `finally`.
 */
export async function resolveInteractiveGenUiFrames(
  page,
  rawCanvases,
  { timeoutMs = 2500, maxContentBytes = MAX_CANVAS_CONTENT_BYTES } = {}
) {
  if (!Array.isArray(rawCanvases) || rawCanvases.length === 0) return [];
  const results = rawCanvases.map((c) => ({ ...c }));
  if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
    return results.map(({ frameKey, ...rest }) => rest);
  }

  const effectiveTimeout = Math.max(100, Math.min(Number(timeoutMs) || 2500, 15000));
  const effectiveMaxBytes = Math.max(1024, Number(maxContentBytes) || MAX_CANVAS_CONTENT_BYTES);

  for (const item of results) {
    const frameKey = String(item.frameKey || item.svgFrameKey || "").trim();
    delete item.frameKey;
    delete item.svgFrameKey;

    if (!frameKey) continue;
    if (typeof item.content === "string" && item.content.trim().length > 0) continue;

    // Strict identifier guard to prevent CSS attribute selector injection
    if (!/^[a-zA-Z0-9_-]{3,80}$/.test(frameKey)) continue;

    let handle = null;
    try {
      handle =
        (await page.$(`iframe[data-gem-genui-key="${frameKey}"]`)) ||
        (await page.$(`iframe[data-gem-svg-key="${frameKey}"]`));
      if (!handle) continue;

      const frame = await handle.contentFrame();
      if (!frame) continue;

      await frame.waitForSelector("body, svg", { timeout: effectiveTimeout }).catch(() => {});

      let timer = null;
      const evalPromise = frame.evaluate(() => {
        const doc = document;
        if (!doc || !doc.documentElement) return { html: "", title: "", isPureSvg: false };
        const title = String(doc.title || "").trim();
        const hasScriptsOrControls = Boolean(
          doc.querySelector("script, canvas, button, input, select, textarea, form")
        );
        const svgEl = doc.querySelector("svg");
        if (!hasScriptsOrControls && svgEl) {
          const bodyClone = doc.body ? doc.body.cloneNode(true) : null;
          if (bodyClone) {
            bodyClone.querySelectorAll("svg, style").forEach((n) => n.remove());
            if (String(bodyClone.textContent || "").trim().length === 0) {
              const svgClone = svgEl.cloneNode(true);
              const styles = Array.from(doc.querySelectorAll("style:not(#genui-host-injected-css)"))
                .map((st) => String(st.textContent || "").trim())
                .filter((css) => css && css.length < 24000);
              if (styles.length > 0 && !svgClone.querySelector("style[data-gem-svg-style]")) {
                const stEl = doc.createElementNS("http://www.w3.org/2000/svg", "style");
                stEl.setAttribute("data-gem-svg-style", "1");
                stEl.textContent = styles.join("\n");
                svgClone.insertBefore(stEl, svgClone.firstChild);
              }
              return { html: svgClone.outerHTML, title, isPureSvg: true };
            }
          }
        }
        const appRoot = doc.getElementById("app-root");
        if (
          appRoot &&
          appRoot.children.length === 0 &&
          String(appRoot.textContent || "").trim().length === 0 &&
          /Neutralize 100vh/i.test(doc.documentElement.innerHTML || "")
        ) {
          return { html: "", title: "", isPureSvg: false, isEmptyHostShell: true };
        }
        const rootClone = doc.documentElement.cloneNode(true);
        rootClone.querySelectorAll("#genui-host-injected-css, script[data-genui-host-bridge]").forEach((n) => n.remove());
        return { html: "<!DOCTYPE html>\n" + rootClone.outerHTML, title, isPureSvg: false };
      });

      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), effectiveTimeout);
        timer.unref?.();
      });

      const captured = await Promise.race([evalPromise.catch(() => null), timeoutPromise]);
      if (timer) clearTimeout(timer);

      if (captured?.isEmptyHostShell) {
        item._dropEmptyGenUi = true;
      } else if (captured && typeof captured.html === "string" && captured.html.trim()) {
        item.content = truncateUtf8Bytes(captured.html.trim(), effectiveMaxBytes);
        if (captured.isPureSvg) {
          item.kindHint = "svg";
          item.language = "svg";
        } else {
          item.kindHint = "genui";
          item.language = "html";
        }
        if (captured.title && (!item.title || item.title === "Interactive preview" || item.title === "交互式预览" || item.title === "Canvas")) {
          item.title = captured.title;
        }
      }
    } catch {
      // Timeout or detached frame: gracefully preserve chip metadata without breaking turn extraction
    } finally {
      if (handle) {
        await handle.dispose().catch(() => {});
      }
    }
  }

  return results.filter((r) => !r._dropEmptyGenUi);
}

function normalizeCitations(rawCitations) {
  if (!Array.isArray(rawCitations)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of rawCitations) {
    if (!raw || typeof raw !== "object") continue;
    const url = extractSafeHttpUrl(String(raw.url || raw.href || ""));
    if (!url) continue;
    const key = url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    let domain = String(raw.domain || "").trim();
    if (!domain) {
      try {
        domain = new URL(url).hostname.replace(/^www\./, "");
      } catch {
        domain = "";
      }
    }
    const faviconUrl = extractSafeHttpUrl(String(raw.faviconUrl || raw.favicon || ""));
    const rawIdx = Number(raw.index);
    out.push({
      index: Number.isInteger(rawIdx) && rawIdx > 0 ? rawIdx : out.length + 1,
      title: String(raw.title || domain || url).trim(),
      url,
      domain,
      snippet: String(raw.snippet || raw.description || "").trim(),
      faviconUrl,
    });
  }
  return out;
}

function normalizeRichCards(rawCards, options, turnSeed) {
  if (!Array.isArray(rawCards)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawCards.length; i++) {
    const raw = rawCards[i];
    if (!raw || typeof raw !== "object") continue;
    const rawType = String(raw.type || "").trim().toLowerCase();
    const type = ALLOWED_RICH_CARD_TYPES.includes(rawType) ? rawType : "web";
    const url = extractSafeHttpUrl(String(raw.url || raw.href || ""));
    const title = String(raw.title || "").trim();
    const subtitle = String(raw.subtitle || "").trim();
    if (!url && !title) continue;

    const dedupeKey = `${type}|${url || title}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const rawThumb = String(raw.thumbnailUrl || raw.thumbnail || "").trim();
    let thumbnailUrl = "";
    if (rawThumb && isAllowedGoogleUrl(rawThumb)) {
      thumbnailUrl = invokeMediaTokenSigner(
        {
          url: rawThumb,
          kind: "image",
          filename: `card-thumb-${i + 1}.jpg`,
          mimeType: "image/jpeg",
          mediaId: createStableId("med", `${turnSeed}|card_thumb|${i}`),
          slotKind: "richCard",
          turnIndex: options?.turnIndex,
          itemIndex: i,
        },
        options
      );
      if (typeof options?.onMediaRegistered === "function") {
        options.onMediaRegistered({
          mediaId: createStableId("med", `${turnSeed}|card_thumb|${i}`),
          kind: "image",
          upstreamUrl: rawThumb,
          posterUpstreamUrl: "",
          filename: `card-thumb-${i + 1}.jpg`,
          mimeType: "image/jpeg",
        });
      }
    } else if (rawThumb.startsWith("/api/gemini/media/")) {
      thumbnailUrl = rawThumb;
    }

    const meta = raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta) ? { ...raw.meta } : {};
    out.push({
      type,
      title: title || url,
      subtitle,
      url,
      thumbnailUrl,
      meta,
    });
  }
  return out;
}

const MIME_TO_EXT = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/flac": "flac",
  "audio/aac": "aac",
});

function inferMediaExtFromUrl(upstreamUrl) {
  const m = String(upstreamUrl || "").match(
    /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|aac)(?:[?#]|$)/i
  );
  return m ? m[1].toLowerCase().replace("jpeg", "jpg") : "";
}

function resolveBlobUpstream(rawUrl, options) {
  const src = String(rawUrl || "").trim();
  if (!src.startsWith("blob:")) return { url: src, mimeType: "", wasBlob: false, resolved: false };
  const blobMeta =
    typeof options?.runtime?.resolveBlobMediaMeta === "function"
      ? options.runtime.resolveBlobMediaMeta(src)
      : null;
  const resolvedUrl =
    blobMeta?.url ||
    (typeof options?.runtime?.resolveBlobMediaUrl === "function"
      ? String(options.runtime.resolveBlobMediaUrl(src) || "").trim()
      : "");
  return {
    url: resolvedUrl || src,
    mimeType: String(blobMeta?.mimeType || "").trim().toLowerCase(),
    wasBlob: true,
    resolved: Boolean(resolvedUrl),
  };
}

// Returns { media, stats }. Stats surface every drop (unresolved blob,
// non-allowlisted host, empty) instead of silently discarding media, so
// settle logic and logs can tell "no media generated" from "media lost".
function normalizeMediaList(rawMediaList, options, turnSeed) {
  const stats = {
    raw: Array.isArray(rawMediaList) ? rawMediaList.length : 0,
    kept: 0,
    blobResolved: 0,
    droppedUnresolvedBlob: 0,
    droppedDisallowedHost: 0,
    droppedDuplicate: 0,
    droppedEmpty: 0,
    keptByKind: { image: 0, video: 0, audio: 0 },
    droppedByKind: { image: 0, video: 0, audio: 0 },
    disallowedHosts: [],
  };
  if (!Array.isArray(rawMediaList)) return { media: [], stats };
  const out = [];
  const seen = new Set();
  const kindCounts = new Map();
  const disallowedKeys =
    options?.disallowedUserAttachmentUrlKeys instanceof Set
      ? options.disallowedUserAttachmentUrlKeys
      : null;
  const noteDrop = (kind, reason, upstreamUrl = "") => {
    if (reason === "blob") stats.droppedUnresolvedBlob += 1;
    else if (reason === "host") {
      stats.droppedDisallowedHost += 1;
      const host = hostnameOf(upstreamUrl);
      if (host && !stats.disallowedHosts.includes(host) && stats.disallowedHosts.length < 8) {
        stats.disallowedHosts.push(host);
      }
    } else if (reason === "duplicate") stats.droppedDuplicate += 1;
    else stats.droppedEmpty += 1;
    if (kind in stats.droppedByKind && reason !== "duplicate") stats.droppedByKind[kind] += 1;
  };

  for (let i = 0; i < rawMediaList.length; i++) {
    const raw = rawMediaList[i];
    if (!raw || typeof raw !== "object") {
      stats.droppedEmpty += 1;
      continue;
    }

    const rawKind = String(raw.kind || "image").trim().toLowerCase();
    if (rawKind !== "image" && rawKind !== "video" && rawKind !== "audio") {
      stats.droppedEmpty += 1;
      continue;
    }

    const rawUpstreamUrl = String(raw.upstreamUrl || raw.url || raw.src || "").trim();
    const blobResolution = resolveBlobUpstream(rawUpstreamUrl, options);
    let upstreamUrl = blobResolution.url;
    let blobResolved = blobResolution.resolved;
    const wasBlobSource = blobResolution.wasBlob;
    if (wasBlobSource && blobResolved) {
      const resolvedKey = canonicalGoogleMediaUrlKey(upstreamUrl);
      const isPoisonedUserUpload = Boolean(
        (resolvedKey && disallowedKeys?.has(resolvedKey)) ||
          options?.runtime?.isKnownUserAttachmentUrl?.(upstreamUrl)
      );
      if (isPoisonedUserUpload) {
        upstreamUrl = rawUpstreamUrl;
        blobResolved = false;
      }
    }
    const blobResolvedMime = blobResolved ? blobResolution.mimeType : "";
    if (wasBlobSource && blobResolved) stats.blobResolved += 1;
    const existingStreamUrl =
      typeof raw.streamUrl === "string" &&
      (raw.streamUrl.startsWith("/api/gemini/media/") || raw.streamUrl.startsWith("/api/gemini/assets/"))
        ? raw.streamUrl
        : "";
    const existingAssetId = String(raw.assetId || "").trim();

    let streamUrl = "";
    const urlExt = inferMediaExtFromUrl(upstreamUrl);
    const inferredExt =
      MIME_TO_EXT[blobResolvedMime] ||
      urlExt ||
      (rawKind === "image" && /\/rd-gg\//i.test(upstreamUrl) ? "webp" : "");
    const defaultExt =
      inferredExt || (rawKind === "video" ? "mp4" : rawKind === "audio" ? "mp3" : "png");
    const defaultMime =
      blobResolvedMime ||
      EXT_TO_MIME[urlExt] ||
      (rawKind === "video"
        ? "video/mp4"
        : rawKind === "audio"
          ? "audio/mpeg"
          : inferredExt === "webp"
            ? "image/webp"
            : "image/png");
    const rawMimeCandidate = wasBlobSource && blobResolvedMime ? blobResolvedMime : raw.mimeType || raw.ct;
    const mimeType = sanitizeMimeType(rawMimeCandidate, defaultMime);
    const rawFilename =
      inferredExt &&
      (!raw.filename || new RegExp(`^${rawKind}-\\d+\\.(?:png|mp4|mp3)$`, "i").test(String(raw.filename || "")))
        ? `${rawKind}-${i + 1}.${inferredExt}`
        : raw.filename || raw.name || `${rawKind}-${i + 1}.${defaultExt}`;
    const filename = sanitizeMediaFilename(rawFilename, `${rawKind}-${i + 1}.${defaultExt}`);
    // Stable positional identity: NEVER hash the rotating upstream URL, or
    // a re-scrape after Google rotates /rd-gg/ produces a different mediaId
    // and refresh/asset lookup can never match the original.
    const mediaId =
      String(raw.mediaId || "").trim() ||
      createStableId("med", `${turnSeed}|media|${rawKind}|${i}`);

    const seqKindOrdinal = kindCounts.get(rawKind) || 0;
    const kindOrdinal =
      Number.isInteger(Number(raw.kindOrdinal)) && Number(raw.kindOrdinal) >= 0
        ? Number(raw.kindOrdinal)
        : seqKindOrdinal;

    if (existingAssetId && existingStreamUrl.startsWith("/api/gemini/assets/")) {
      if (seen.has(existingStreamUrl)) {
        noteDrop(rawKind, "duplicate", existingStreamUrl);
        continue;
      }
      seen.add(existingStreamUrl);
      streamUrl = existingStreamUrl;
    } else if (upstreamUrl) {
      if (!isAllowedGoogleUrl(upstreamUrl)) {
        // Strictly drop non-allowlisted / SSRF / data: / blob: / javascript: URLs,
        // but count and surface the drop instead of losing media silently.
        noteDrop(rawKind, wasBlobSource && !blobResolved ? "blob" : "host", upstreamUrl);
        continue;
      }
      const upstreamKey = canonicalGoogleMediaUrlKey(upstreamUrl);
      if (
        (upstreamKey && disallowedKeys?.has(upstreamKey)) ||
        options?.runtime?.isKnownUserAttachmentUrl?.(upstreamUrl)
      ) {
        noteDrop(rawKind, "host", upstreamUrl);
        continue;
      }
      if (seen.has(upstreamUrl)) {
        noteDrop(rawKind, "duplicate", upstreamUrl);
        continue;
      }
      seen.add(upstreamUrl);
      streamUrl = invokeMediaTokenSigner(
        {
          url: upstreamUrl,
          kind: rawKind,
          filename,
          mimeType,
          mediaId,
          slotKind: "media",
          turnIndex: options?.turnIndex,
          itemIndex: i,
          kindOrdinal,
        },
        options
      );
    } else if (existingStreamUrl) {
      if (seen.has(existingStreamUrl)) {
        noteDrop(rawKind, "duplicate", existingStreamUrl);
        continue;
      }
      seen.add(existingStreamUrl);
      streamUrl = existingStreamUrl;
    } else {
      noteDrop(rawKind, "empty");
      continue;
    }

    kindCounts.set(rawKind, Math.max(seqKindOrdinal + 1, kindOrdinal + 1));

    // Poster URL (for video/audio cover); poster may itself be a blob: URL.
    const posterResolution = resolveBlobUpstream(
      String(raw.posterUpstreamUrl || raw.posterUrl || raw.poster || "").trim(),
      options
    );
    const posterUpstreamUrl = posterResolution.url;
    let posterUrl = "";
    if (posterUpstreamUrl && isAllowedGoogleUrl(posterUpstreamUrl)) {
      posterUrl = invokeMediaTokenSigner(
        {
          url: posterUpstreamUrl,
          kind: "image",
          filename: `poster-${i + 1}.jpg`,
          mimeType: "image/jpeg",
          slotKind: "media",
          turnIndex: options?.turnIndex,
          itemIndex: i,
          kindOrdinal,
        },
        options
      );
    } else if (posterUpstreamUrl.startsWith("/api/gemini/media/")) {
      posterUrl = posterUpstreamUrl;
    }

    const width = Number.isFinite(Number(raw.width)) && Number(raw.width) > 0 ? Math.round(Number(raw.width)) : 0;
    const height = Number.isFinite(Number(raw.height)) && Number(raw.height) > 0 ? Math.round(Number(raw.height)) : 0;
    const aspectRatio = String(raw.aspectRatio || "").trim() || computeAspectRatio(width, height);
    const durationSec = parseDurationSeconds(raw.durationSec ?? raw.duration);
    if (upstreamUrl && typeof options?.onMediaRegistered === "function") {
      options.onMediaRegistered({
        mediaId,
        kind: rawKind,
        kindOrdinal,
        upstreamUrl,
        posterUpstreamUrl: isAllowedGoogleUrl(posterUpstreamUrl) ? posterUpstreamUrl : "",
        filename,
        mimeType,
        alt: String(raw.alt || "").trim(),
        width,
        height,
        aspectRatio,
        durationSec,
        prompt: String(raw.prompt || "").trim(),
      });
    }

    out.push({
      mediaId,
      ...(raw.assetId ? { assetId: String(raw.assetId) } : {}),
      turnIndex: Number.isInteger(options?.turnIndex) ? options.turnIndex : -1,
      itemIndex: i,
      kindOrdinal,
      slotKind: "media",
      kind: rawKind,
      streamUrl,
      posterUrl,
      alt: String(raw.alt || "").trim(),
      width,
      height,
      aspectRatio,
      durationSec,
      mimeType,
      prompt: String(raw.prompt || "").trim(),
    });
    stats.kept += 1;
    stats.keptByKind[rawKind] += 1;
  }
  if (typeof options?.onMediaStats === "function") {
    try {
      options.onMediaStats({ ...stats });
    } catch {}
  }
  logMediaExtractionOutcome("normalizeMediaList", stats);
  return { media: out, stats };
}

function normalizeUserAttachments(rawAttachments, options, turnSeed) {
  if (!Array.isArray(rawAttachments)) return [];
  const out = [];
  const seen = new Set();
  const kindCounts = new Map();

  for (let i = 0; i < rawAttachments.length; i++) {
    const raw = rawAttachments[i];
    if (!raw || typeof raw !== "object") continue;

    const name = sanitizeMediaFilename(raw.name || raw.filename || raw.alt || `attachment-${i + 1}.bin`, "attachment.bin");
    const rawMime = String(raw.mimeType || raw.ct || "").trim();
    const mimeType = sanitizeMimeType(rawMime || inferMimeFromFilename(name, "application/octet-stream"));
    const kind = inferKindFromMimeOrName(raw.kind, mimeType, name);
    const size = parseHumanByteSize(raw.size);

    const rawAttUrl = String(raw.upstreamUrl || raw.url || raw.src || "").trim();
    const attachmentBlob = resolveBlobUpstream(rawAttUrl, options);
    let upstreamUrl = attachmentBlob.url;
    let fallbackUrl = "";
    if (kind === "image" && upstreamUrl) {
      const fife = upgradeGoogleFifeUrl(upstreamUrl);
      upstreamUrl = fife.url;
      fallbackUrl = fife.fallbackUrl;
    }
    if (upstreamUrl && isAllowedGoogleUrl(upstreamUrl)) {
      options?.runtime?.markKnownUserAttachmentUrl?.(upstreamUrl);
    }
    if (fallbackUrl && isAllowedGoogleUrl(fallbackUrl)) {
      options?.runtime?.markKnownUserAttachmentUrl?.(fallbackUrl);
    }
    const existingStreamUrl =
      typeof raw.streamUrl === "string" &&
      (raw.streamUrl.startsWith("/api/gemini/media/") || raw.streamUrl.startsWith("/api/gemini/assets/"))
        ? raw.streamUrl
        : "";
    const existingAssetId = String(raw.assetId || "").trim();

    const dedupeKey = upstreamUrl || `${name}|${size ?? ""}|${mimeType}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const kindOrdinal = kindCounts.get(kind) || 0;
    kindCounts.set(kind, kindOrdinal + 1);

    const mediaId =
      String(raw.mediaId || "").trim() ||
      createStableId("att", `${turnSeed}|att|${kind}|${name}|${i}`);
    let streamUrl = "";
    if (upstreamUrl && isAllowedGoogleUrl(upstreamUrl)) {
      streamUrl = invokeMediaTokenSigner(
        {
          url: upstreamUrl,
          fallbackUrl,
          kind,
          filename: name,
          mimeType,
          mediaId,
          slotKind: "userAttachment",
          turnIndex: options?.turnIndex,
          itemIndex: i,
          kindOrdinal,
        },
        options
      );
    } else if (existingStreamUrl) {
      streamUrl = existingStreamUrl;
    }

    if (upstreamUrl && isAllowedGoogleUrl(upstreamUrl) && typeof options?.onMediaRegistered === "function") {
      options.onMediaRegistered({
        mediaId,
        kind,
        kindOrdinal,
        upstreamUrl,
        ...(fallbackUrl ? { fallbackUrl } : {}),
        posterUpstreamUrl: "",
        filename: name,
        mimeType,
      });
    }

    out.push({
      mediaId,
      ...(raw.assetId ? { assetId: String(raw.assetId) } : {}),
      turnIndex: Number.isInteger(options?.turnIndex) ? options.turnIndex : -1,
      itemIndex: i,
      kindOrdinal,
      slotKind: "userAttachment",
      kind,
      name,
      mimeType,
      size,
      streamUrl,
    });
  }
  return out;
}

function normalizeCanvases(rawCanvases, turnSeed, maxContentBytes = MAX_CANVAS_CONTENT_BYTES, turnIndex = 0) {
  if (!Array.isArray(rawCanvases)) return [];
  const out = [];
  const seen = new Set();

  for (let i = 0; i < rawCanvases.length; i++) {
    const raw = rawCanvases[i];
    if (!raw || typeof raw !== "object") continue;

    const rawContent = String(raw.content ?? raw.code ?? raw.svg ?? raw.markdown ?? "");
    const content = truncateUtf8Bytes(rawContent, maxContentBytes);
    const title = String(raw.title || "").trim() || "Canvas";
    const classified = classifyCanvasArtifact({
      content,
      language: raw.language || raw.lang || "",
      kindHint: raw.kind || raw.kindHint || "",
      title,
      openable: Boolean(raw.openable ?? true),
    });

    const canvasId =
      String(raw.canvasId || raw.id || "").trim() ||
      createStableId("cvs", `${turnSeed}|${classified.kind}|${title}|${content.slice(0, 256)}|${i}`);

    if (seen.has(canvasId)) continue;
    seen.add(canvasId);

    out.push({
      canvasId,
      // Positional coordinates so open/sync can locate this exact canvas
      // upstream instead of guessing by title/first chip.
      turnIndex: Number.isInteger(raw.turnIndex) && raw.turnIndex >= 0 ? raw.turnIndex : turnIndex,
      blockIndex: Number.isInteger(raw.blockIndex) && raw.blockIndex >= 0 ? raw.blockIndex : out.length,
      title,
      subtitle: String(raw.subtitle || "").trim(),
      language: classified.language,
      kind: ALLOWED_CANVAS_KINDS.includes(classified.kind) ? classified.kind : "document",
      content,
      isInteractive: Boolean(raw.isInteractive !== undefined ? raw.isInteractive : classified.isInteractive),
      openable: Boolean(raw.openable !== undefined ? raw.openable : classified.openable),
      inlinePreview: Boolean(raw.inlinePreview),
      ...(raw.pending ? { pending: true } : {}),
    });
  }
  return out;
}

function normalizeGeneratedFiles(rawList, options, turnSeed) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  const cleanCid = String(options?.cid || "").trim().replace(/^c_/, "");
  const turnIdx = Number.isInteger(options?.turnIndex) && options.turnIndex >= 0 ? options.turnIndex : 0;

  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i];
    if (!raw || typeof raw !== "object") continue;
    if (String(raw.source || "").toLowerCase() === "local-reply" || raw.localExport) continue;
    const rawName = String(raw.name || raw.filename || "").trim();
    const sanitizedFilename = sanitizeMediaFilename(raw.filename || rawName || `file-${i + 1}.bin`, `file-${i + 1}.bin`);
    // Chip display names often omit the extension ("sample_document-v2" +
    // DOCX badge, "report_v1.2" + WORD): shared healing appends the
    // badge extension, normalizes format/fileType, and upgrades MIME.
    const healed = healGeneratedFileMetadata(
      { ...raw, filename: sanitizedFilename, name: rawName || sanitizedFilename },
      { prompt: String(options?.prompt || options?.previousUserPrompt || "") }
    );
    const filename = sanitizeMediaFilename(healed.filename || sanitizedFilename, sanitizedFilename);
    const displayName = rawName || filename.replace(/\.[^.]+$/, "") || filename;
    const fileType = String(healed.fileType || "FILE").trim().toUpperCase() || "FILE";
    const fileIndex = Number.isInteger(Number(raw.fileIndex)) && Number(raw.fileIndex) >= 0 ? Number(raw.fileIndex) : i;
    const dedupeKey = `${filename}|${fileIndex}`.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const fileId =
      String(raw.fileId || raw.mediaId || "").trim() ||
      createStableId("gfile", `${turnSeed}|${fileIndex}|${filename}`);
    const source = ["canvas", "local-reply", "click-only", "artifact"].includes(String(raw.source || ""))
      ? String(raw.source)
      : "";
    const canvasId = String(raw.canvasId || "").trim().slice(0, 200);
    // Persist canvas kind so dropSynthesizedCodeFiles still recognizes
    // code canvases after serialization / cache re-normalization.
    const canvasKind =
      source === "canvas"
        ? String(raw.canvasKind || raw.kind || "").trim().toLowerCase().replace(/[^a-z-]/g, "").slice(0, 32)
        : "";
    const format = normalizeFileFormatBadge(healed.format || raw.format || raw.fileType || "") ||
      String(raw.format || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10);
    const downloadUrl = cleanCid
      ? `/api/gemini/conversations/${encodeURIComponent(cleanCid)}/generated-file?turnIndex=${turnIdx}&fileIndex=${fileIndex}&filename=${encodeURIComponent(filename)}&fileId=${encodeURIComponent(fileId)}` +
        (source ? `&source=${encodeURIComponent(source)}` : "") +
        (canvasId ? `&canvasId=${encodeURIComponent(canvasId)}` : "") +
        (format ? `&format=${encodeURIComponent(format)}` : "")
      : "";

    // Resolve the direct upstream URL when extraction captured one
    // (a[download] / googleusercontent / data-download-url / blob: bound
    // Node-side). Signing it as kind:"file" gives a refreshable
    // /api/gemini/media/:token streamUrl; the Playwright generated-file
    // route stays as fallback for click-only chips.
    const rawUpstream = String(
      raw.upstreamUrl || raw.url || raw.href || raw._upstreamUrl || ""
    ).trim();
    const blobResolution = resolveBlobUpstream(rawUpstream, options);
    let upstreamUrl = blobResolution.url;
    // Normalize Google Docs/Sheets/Slides/Drive HTML viewer URLs to direct
    // export/download endpoints so media-stream-relay never gets 401 text/html.
    if (upstreamUrl && /^https:\/\/(?:docs|drive)\.google\.com\//i.test(upstreamUrl)) {
      const dm = upstreamUrl.match(
        /^https:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\/d\/([a-zA-Z0-9_-]+)(?:\/([^?#]*))?/i
      );
      const gm = upstreamUrl.match(/^https:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i);
      if (dm && !String(dm[3] || "").toLowerCase().startsWith("export")) {
        const k = dm[1].toLowerCase();
        const exportFmt = ["pdf", "docx", "xlsx", "pptx", "csv", "tsv", "md", "txt", "html", "rtf", "odt", "ods", "odp"].includes(format)
          ? format
          : format === "doc" ? "docx"
          : format === "xls" ? "xlsx"
          : format === "ppt" ? "pptx"
          : k === "spreadsheets" ? "xlsx"
          : k === "presentation" ? "pptx" : "docx";
        upstreamUrl = `https://docs.google.com/${k}/d/${dm[2]}/export?format=${exportFmt}`;
      } else if (gm) {
        upstreamUrl = `https://drive.google.com/uc?id=${gm[1]}&export=download`;
      } else if (!/\/export\b|[?&]export=download\b/i.test(upstreamUrl)) {
        upstreamUrl = "";
      }
    }
    const blobMime = blobResolution.resolved ? blobResolution.mimeType : "";
    const specificMime = [blobMime, healed.mimeType, raw.mimeType]
      .map((m) => String(m || "").trim())
      .find((m) => m && m.toLowerCase().split(";")[0].trim() !== "application/octet-stream");
    const mimeType = sanitizeMimeType(
      specificMime || mimeForFormat(format) ||
        inferMimeFromFilename(filename, "application/octet-stream")
    );
    const size = parseHumanByteSize(raw.size);
    const existingStreamUrl =
      typeof raw.streamUrl === "string" && raw.streamUrl.startsWith("/api/gemini/media/")
        ? raw.streamUrl
        : "";
    let streamUrl = "";
    let extractionState = "pending";
    if (upstreamUrl && isAllowedGoogleUrl(upstreamUrl)) {
      streamUrl = invokeMediaTokenSigner(
        {
          url: upstreamUrl,
          kind: "file",
          filename,
          mimeType,
          mediaId: fileId,
          slotKind: "generatedFile",
          turnIndex: turnIdx,
          itemIndex: i,
        },
        options
      );
      extractionState = "ready";
      if (typeof options?.onMediaRegistered === "function") {
        options.onMediaRegistered({
          mediaId: fileId,
          kind: "file",
          upstreamUrl,
          posterUpstreamUrl: "",
          filename,
          mimeType,
        });
      }
    } else if (existingStreamUrl) {
      streamUrl = existingStreamUrl;
      extractionState = "ready";
    } else if (rawUpstream.startsWith("blob:") || String(raw.extractionState || "") === "unresolved") {
      extractionState = "unresolved";
    } else if (String(raw.extractionState || "") === "ready" && downloadUrl) {
      extractionState = "ready";
    } else if ((source === "canvas" || source === "local-reply") && downloadUrl && String(raw.extractionState || "") !== "pending") {
      extractionState = "ready";
    } else if (String(raw.extractionState || "") === "pending") {
      extractionState = "pending";
    }

    const rawPreview = raw.previewTable && typeof raw.previewTable === "object" ? raw.previewTable : null;
    const previewTable =
      rawPreview && Array.isArray(rawPreview.headers) && Array.isArray(rawPreview.rows) && rawPreview.headers.length > 0
        ? {
            headers: rawPreview.headers.slice(0, 12).map((h) => String(h ?? "").trim().slice(0, 120)),
            rows: rawPreview.rows
              .slice(0, 25)
              .filter((r) => Array.isArray(r))
              .map((r) => r.slice(0, 12).map((cell) => String(cell ?? "").trim().slice(0, 240))),
          }
        : null;

    out.push({
      fileId,
      mediaId: fileId,
      turnIndex: turnIdx,
      itemIndex: i,
      slotKind: "generatedFile",
      fileIndex,
      name: displayName,
      filename,
      fileType,
      mimeType,
      size,
      streamUrl,
      downloadUrl,
      extractionState,
      ...(previewTable ? { previewTable } : {}),
      ...(source ? { source } : {}),
      ...(canvasId ? { canvasId } : {}),
      ...(canvasKind ? { canvasKind } : {}),
      ...(format ? { format } : {}),
      ...(raw.localExport ? { localExport: true } : {}),
      ...(raw.chipLocator && typeof raw.chipLocator === "object"
        ? {
            chipLocator: {
              kind: String(raw.chipLocator.kind || ""),
              ordinal: Number.isInteger(Number(raw.chipLocator.ordinal))
                ? Number(raw.chipLocator.ordinal)
                : 0,
            },
          }
        : {}),
      ...(Number.isInteger(Number(raw.blockIndex)) && Number(raw.blockIndex) >= 0
        ? { blockIndex: Number(raw.blockIndex) }
        : {}),
    });
  }
  return out;
}

function normalizeThinkingSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const validKinds = new Set(["thought", "terminal", "tool", "complete"]);
  return rawSteps
    .filter((s) => s && typeof s === "object")
    .map((s) => ({
      kind: validKinds.has(String(s.kind || "").toLowerCase()) ? String(s.kind).toLowerCase() : "thought",
      text: String(s.text ?? "").trim(),
    }))
    .filter((s) => Boolean(s.text));
}

function normalizeGoalStatus(rawStatus) {
  if (!rawStatus || typeof rawStatus !== "object") return null;
  const label = String(rawStatus.label || "").trim();
  if (!label) return null;
  const rawState = String(rawStatus.status || "").toLowerCase();
  const isWaiting =
    rawState === "waiting" ||
    rawState === "paused" ||
    /waiting for your input|waiting for input|waiting for user|needs? your (?:input|permission|confirmation)|等待.*输入|等待.*确认|需要.*确认|已暂停/i.test(
      label
    );
  const status = isWaiting ? "waiting" : rawState === "working" ? "working" : "complete";
  return { status, label };
}

function normalizeElicitationSpec(rawElicitation) {
  if (!rawElicitation || typeof rawElicitation !== "object") return null;
  const rawQuestions = Array.isArray(rawElicitation.questions) ? rawElicitation.questions : [];
  const questions = rawQuestions
    .slice(0, 12)
    .map((q, qIdx) => {
      if (!q || typeof q !== "object") return null;
      const title = String(q.title ?? q.questionText ?? "").trim().slice(0, 300);
      const rawOptions = Array.isArray(q.options) ? q.options : [];
      const options = rawOptions
        .slice(0, 12)
        .map((o, oIdx) => {
          const label = String(o?.label ?? o?.text ?? o?.userQuery ?? "").trim().slice(0, 240);
          if (!label) return null;
          return {
            index: Number.isInteger(o?.index) ? o.index : oIdx,
            prefix: String(o?.prefix ?? oIdx + 1).trim().slice(0, 8),
            label,
            selected: Boolean(o?.selected),
          };
        })
        .filter(Boolean);
      const rawMode = String(q.mode || "").trim().toLowerCase();
      const mode =
        rawMode === "multi" || rawMode === "single" || rawMode === "text"
          ? rawMode
          : options.length === 0
            ? "text"
            : "single";
      const allowCustomInput = q.allowCustomInput !== false;
      if (!title && options.length === 0 && !allowCustomInput) return null;
      return {
        index: Number.isInteger(q.index) ? q.index : qIdx,
        title: title || "Choose an option to continue",
        mode,
        options,
        allowCustomInput,
        customInputPlaceholder: String(q.customInputPlaceholder || (mode === "text" ? "Enter your answer" : "Add another answer"))
          .trim()
          .slice(0, 120),
        customInputValue: String(q.customInputValue || "").trim().slice(0, 500),
      };
    })
    .filter(Boolean);
  if (questions.length === 0) return null;
  const totalSteps = Math.max(questions.length, Math.min(12, Number(rawElicitation.totalSteps) || questions.length));
  const currentStepIndex = Math.max(0, Math.min(totalSteps - 1, Number(rawElicitation.currentStepIndex) || 0));
  return {
    currentStepIndex,
    totalSteps,
    questions,
  };
}

function normalizeInteractiveCards(rawCards, turnSeed = "") {
  if (!Array.isArray(rawCards) || rawCards.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawCards.length; i += 1) {
    const c = rawCards[i];
    if (!c || typeof c !== "object") continue;
    if (isCodeExecutionCard(c)) continue;
    const rawActions = Array.isArray(c.actions) ? c.actions : [];
    const actions = rawActions
      .map((a, idx) => {
        const label = String(a?.label ?? "").trim();
        if (!label) return null;
        const variant = String(a?.variant || "").toLowerCase() === "primary" ? "primary" : "secondary";
        const role = ["confirm", "dismiss", "option"].includes(String(a?.role || "").toLowerCase())
          ? String(a.role).toLowerCase()
          : variant === "primary"
            ? "confirm"
            : "option";
        return {
          actionId: String(a?.actionId || `act_${idx}`),
          index: Number.isInteger(a?.index) ? a.index : idx,
          label: label.slice(0, 80),
          ariaLabel: String(a?.ariaLabel || "").trim().slice(0, 120),
          variant,
          role,
          disabled: Boolean(a?.disabled),
        };
      })
      .filter(Boolean);
    const rawInputs = Array.isArray(c.inputs) ? c.inputs : [];
    const inputs = rawInputs
      .map((inp, idx) => ({
        index: Number.isInteger(inp?.index) ? inp.index : idx,
        type: String(inp?.type || "text").toLowerCase().slice(0, 24),
        name: String(inp?.name || "").trim().slice(0, 64),
        label: String(inp?.label || "").trim().slice(0, 120),
        placeholder: String(inp?.placeholder || "").trim().slice(0, 120),
        value: String(inp?.value || "").trim().slice(0, 500),
        checked: Boolean(inp?.checked),
      }))
      .slice(0, 12);
    const rawKind = String(c.kind || "confirmation").trim().toLowerCase();
    const kind = [
      "permission",
      "confirmation",
      "elicitation",
      "choice",
      "dialog",
      "banner",
      "follow_up",
      "scheduled_task",
    ].includes(rawKind)
      ? rawKind
      : "confirmation";
    const elicitation = normalizeElicitationSpec(c.elicitation);
    if (actions.length === 0 && inputs.length === 0 && !elicitation && kind !== "scheduled_task") continue;
    const title = String(c.title || "").trim().slice(0, 240) || "Confirmation required";
    const body = String(c.body || "").trim().slice(0, 800);
    const codeBlock = String(c.codeBlock || "").trim().slice(0, 4000);
    const links = Array.isArray(c.links)
      ? c.links
          .map((l) => {
            const url = extractSafeHttpUrl(String(l?.url || ""));
            if (!url) return null;
            return { label: String(l?.label || "Learn more").trim().slice(0, 60), url };
          })
          .filter(Boolean)
          .slice(0, 6)
      : [];
    const nonBlocking = Boolean(c.nonBlocking) || kind === "follow_up" || kind === "scheduled_task";
    const rawStatus = String(c.status || "").trim().toLowerCase();
    const status =
      kind === "scheduled_task" || rawStatus === "resolved" || rawStatus === "completed"
        ? "resolved"
        : actions.some((a) => !a.disabled) || inputs.length > 0 || Boolean(elicitation)
          ? "pending"
          : "resolved";
    const sig = `${kind}|${title}|${actions.map((a) => a.label).join(",")}|${body.slice(0, 60)}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    const cardId =
      String(c.cardId || "").trim() ||
      `ic_${crypto.createHash("sha256").update(`${turnSeed}|${i}|${sig}`).digest("hex").slice(0, 16)}`;
    const iconUrl = extractSafeHttpUrl(String(c.iconUrl || ""));
    const scheduledTaskId = String(c.scheduledTaskId || "").trim().slice(0, 80);
    out.push({
      cardId,
      sourceTag: String(c.sourceTag || "").trim().slice(0, 48),
      kind,
      status,
      nonBlocking,
      ...(scheduledTaskId ? { scheduledTaskId } : {}),
      ...(c.dismissible ? { dismissible: true, dismissLabel: String(c.dismissLabel || "Close").trim().slice(0, 40) } : {}),
      ...(c.submitLabel ? { submitLabel: String(c.submitLabel).trim().slice(0, 40) } : {}),
      ...(c.selectedSummary ? { selectedSummary: String(c.selectedSummary).trim().slice(0, 400) } : {}),
      title,
      body,
      codeBlock,
      ...(iconUrl ? { iconUrl } : {}),
      links,
      actions,
      inputs,
      ...(elicitation ? { elicitation } : {}),
      isRemyConfirm: Boolean(c.isRemyConfirm),
    });
  }
  return out;
}

function normalizeWaitingForUser(rawWaiting, interactiveCards = [], actionConfirmation = null, goalStatus = null, hadBogusCard = false) {
  const genuinePending =
    actionConfirmation?.status === "pending" ||
    (Array.isArray(interactiveCards) && interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking));
  // Cached turns: waiting derived solely from a dropped code-execution
  // card (generic message, no genuine pending card) must not resurrect.
  if (hadBogusCard && !genuinePending && goalStatus?.status !== "complete") {
    const msg = String(rawWaiting?.message || goalStatus?.label || "").trim();
    if (!msg || /^waiting for your (?:input|answer)$/i.test(msg)) return null;
  }
  if (rawWaiting && typeof rawWaiting === "object" && rawWaiting.active) {
    return {
      active: true,
      message: String(rawWaiting.message || "Waiting for your input").trim().slice(0, 160),
    };
  }
  if (
    actionConfirmation?.status === "pending" ||
    (Array.isArray(interactiveCards) && interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking)) ||
    goalStatus?.status === "waiting"
  ) {
    return {
      active: true,
      message: String(goalStatus?.label || "Waiting for your input").trim().slice(0, 160),
    };
  }
  return null;
}

function normalizeDeepResearchPlan(rawPlan, turnIndex = 0) {
  if (!rawPlan || typeof rawPlan !== "object") return null;
  const rawStatus = String(rawPlan.status || "").trim().toLowerCase();
  const status = ALLOWED_RESEARCH_PLAN_STATUSES.includes(rawStatus) ? rawStatus : "pending_approval";
  const title = String(rawPlan.title || "").trim() || "Deep research plan";
  const steps = Array.isArray(rawPlan.steps)
    ? rawPlan.steps.map((s) => String(s ?? "").trim()).filter(Boolean)
    : [];
  const rawCount = Number(rawPlan.sourcesCount);
  const sourcesCount = Number.isFinite(rawCount) && rawCount >= 0 ? Math.trunc(rawCount) : 0;
  return {
    status,
    title,
    steps,
    sourcesCount,
    // Turn that owns the plan card, so approve can track the plan turn
    // explicitly instead of re-deriving it from the latest turn.
    turnIndex: Number.isInteger(rawPlan.turnIndex) && rawPlan.turnIndex >= 0 ? rawPlan.turnIndex : turnIndex,
  };
}

function normalizeActionConfirmation(rawConfirm) {
  if (!rawConfirm || typeof rawConfirm !== "object") return null;
  const rawStatus = String(rawConfirm.status || "pending").trim().toLowerCase();
  const status = rawStatus === "resolved" || rawStatus === "allowed" || rawStatus === "denied" ? rawStatus : "pending";
  const title = String(rawConfirm.title || "").trim() || "Run Command";
  const warningText =
    String(rawConfirm.warningText || "").trim() || "This action has been flagged as potentially unsafe.";
  const summary = String(rawConfirm.summary || "").trim();
  const command = String(rawConfirm.command || "").trim();
  const disclaimerText =
    String(rawConfirm.disclaimerText || "").trim() || "Review actions and info you may consider sensitive.";
  const risksUrl =
    extractSafeHttpUrl(String(rawConfirm.risksUrl || "")) ||
    "https://support.google.com/gemini?p=lm_agent_risks&hl=en";
  const risksLabel = String(rawConfirm.risksLabel || "").trim() || "Review risks";
  const denyLabel = String(rawConfirm.denyLabel || "").trim() || "Don't allow";
  const allowLabel = String(rawConfirm.allowLabel || "").trim() || "Allow";
  const rawAllowScope = String(rawConfirm.allowScope || "").trim().toLowerCase();
  const allowScope = ["once", "standard", "always"].includes(rawAllowScope)
    ? rawAllowScope
    : /^(?:always\s*allow|allow\s*always|allow\s*all|confirm\s*all|approve\s*all|始终允许|总是允许|全部允许|确认全部)$/i.test(allowLabel)
      ? "always"
      : /allow\s*once|allow\s*this\s*time|本次允许|允许一次/i.test(allowLabel)
        ? "once"
        : "standard";

  return {
    status,
    title,
    warningText,
    summary,
    command,
    disclaimerText,
    risksUrl,
    risksLabel,
    denyLabel,
    allowLabel,
    allowScope,
  };
}

/**
 * Normalizes a raw extracted browser/RPC turn into the canonical sharedContracts Turn DTO.
 */
export function normalizeExtractedTurn(rawTurn, options = {}) {
  const src = rawTurn && typeof rawTurn === "object" ? rawTurn : {};
  const turnIndex =
    Number.isInteger(options.turnIndex) && options.turnIndex >= 0
      ? options.turnIndex
      : Number.isInteger(src.turnIndex) && src.turnIndex >= 0
        ? src.turnIndex
        : 0;

  const rawRole = String(src.role || "model").trim().toLowerCase();
  const role = rawRole === "user" ? "user" : "model";
  const turnSeed = `${options.slotId || ""}|${options.cid || ""}|${turnIndex}|${role}`;

  // Clean any legacy @@GEM_BLOCK:...@@ tokens if normalizing legacy input
  const rawMd = String(src.markdown ?? src.text ?? "");
  let markdown = rawMd
    .replace(/@@GEM_BLOCK:[a-z0-9_-]+:\d+@@/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // Thinking
  const rawThinking = src.thinking && typeof src.thinking === "object" ? src.thinking : {};
  const thinkingTitle = /Analyzing\s*Python\s*Code/i.test(String(rawThinking.title ?? "")) ? "Thinking" : String(rawThinking.title ?? "").trim();
  const thinkingText = stripFileExecutionSource(String(rawThinking.text ?? src.thoughts ?? "").trim(), [], { force: true, thinking: true });
  const thinkingSteps = role === "model"
    ? normalizeThinkingSteps(rawThinking.steps)
        .map((s) => ({ ...s, text: stripFileExecutionSource(s.text, [], { force: true, thinking: true }) }))
        .filter((s) => s.text && !/Analyzing\s*Python\s*Code/i.test(s.text))
    : [];
  const durationSec = parseDurationSeconds(rawThinking.durationSec ?? src.thinkingDurationSec);
  const isThinking = Boolean(rawThinking.isThinking ?? src.isThinking ?? false);

  // Citations, Rich Cards, Media, Generated Files, Canvases, User Attachments
  const citations = role === "model" ? normalizeCitations(src.citations) : [];
  const richCards = role === "model" ? normalizeRichCards(src.richCards, { ...options, turnIndex }, turnSeed) : [];

  const combinedRawMedia = [
    ...(Array.isArray(src.media) ? src.media : []),
    ...(Array.isArray(src.rawImages)
      ? src.rawImages.map((img) => ({
          kind: "image",
          upstreamUrl: img.upstreamUrl || img.src || img.url || "",
          alt: img.alt || "",
          width: img.width || 0,
          height: img.height || 0,
          mimeType: img.mimeType || "image/png",
          prompt: img.prompt || "",
        }))
      : []),
  ];
  const { media, stats: mediaStats } =
    role === "model"
      ? normalizeMediaList(combinedRawMedia, { ...options, turnIndex }, turnSeed)
      : {
          media: [],
          stats: {
            raw: 0,
            kept: 0,
            blobResolved: 0,
            droppedUnresolvedBlob: 0,
            droppedDisallowedHost: 0,
            droppedDuplicate: 0,
            droppedEmpty: 0,
            keptByKind: { image: 0, video: 0, audio: 0 },
            droppedByKind: { image: 0, video: 0, audio: 0 },
            disallowedHosts: [],
          },
        };
  const sanitizePendingCounts = (rawCounts) => {
    const counts = { image: 0, video: 0, audio: 0, file: 0 };
    if (rawCounts && typeof rawCounts === "object") {
      for (const kind of Object.keys(counts)) {
        const n = Number(rawCounts[kind]);
        if (Number.isFinite(n) && n > 0) counts[kind] = Math.min(64, Math.trunc(n));
      }
    }
    return { ...counts, total: counts.image + counts.video + counts.audio + counts.file };
  };
  const pendingMedia =
    role === "model" ? sanitizePendingCounts(src.pendingMedia) : sanitizePendingCounts(null);
  const unresolvedBlobMedia =
    role === "model" ? sanitizePendingCounts(src.unresolvedBlobMedia) : sanitizePendingCounts(null);
  const combinedRawCanvases = [
    ...(Array.isArray(src.canvases) ? src.canvases : []),
    ...(Array.isArray(src.canvasBlocks) ? src.canvasBlocks : []),
  ];
  const canvases =
    role === "model"
      ? normalizeCanvases(
          combinedRawCanvases,
          turnSeed,
          options.maxContentBytes || MAX_CANVAS_CONTENT_BYTES,
          turnIndex
        )
      : [];

  // Canvas documents become downloadable generated files (Canvas UI stays
  // removed; only the file chip shows). H3 local-reply fallback included.
  const rawGeneratedFiles = dropSynthesizedCodeFiles(
    Array.isArray(src.generatedFiles) ? src.generatedFiles : []
  );
  // Synthesized entries index after the highest surviving DOM fileIndex:
  // dropping a bogus chip must not shift real chips or collide with them.
  markdown = stripFileExecutionSource(markdown, rawGeneratedFiles, {
    force: Boolean(
      options.prompt &&
        /docx?|xlsx?|pptx?|pdf|\bword\b|\bexcel\b|\bpowerpoint\b|\bppt\b|\bspreadsheet\b|\bslides?\b|\bdeck\b|文件|文档|表格|幻灯片|演示文稿/i.test(
          String(options.prompt)
        )
    ),
  });
  const nextSynthesizedIndex =
    rawGeneratedFiles.reduce((max, f) => {
      const idx = Number(f?.fileIndex);
      return Number.isInteger(idx) && idx >= 0 ? Math.max(max, idx + 1) : max;
    }, rawGeneratedFiles.length);
  const synthesized =
    role === "model"
      ? synthesizeDocumentFiles(
          { canvases, generatedFiles: rawGeneratedFiles, markdown },
          { prompt: String(options.prompt || options.previousUserPrompt || ""), turnIndex }
        ).map((entry, n) => ({ ...entry, fileIndex: nextSynthesizedIndex + n }))
      : [];
  const generatedFiles =
    role === "model"
      ? normalizeGeneratedFiles([...rawGeneratedFiles, ...synthesized], { ...options, turnIndex }, turnSeed)
      : [];

  const rawUserAtts = Array.isArray(src.userAttachments)
    ? src.userAttachments
    : Array.isArray(src.attachments)
      ? src.attachments
      : [];
  const userAttachments = role === "user" ? normalizeUserAttachments(rawUserAtts, { ...options, turnIndex }, turnSeed) : [];

  // Drafts
  const rawDrafts = src.drafts && typeof src.drafts === "object" ? src.drafts : {};
  const totalCount =
    Number.isInteger(Number(rawDrafts.totalCount)) && Number(rawDrafts.totalCount) >= 1
      ? Math.trunc(Number(rawDrafts.totalCount))
      : 1;
  const activeIndex =
    Number.isInteger(Number(rawDrafts.activeIndex)) && Number(rawDrafts.activeIndex) >= 0
      ? Math.min(Math.trunc(Number(rawDrafts.activeIndex)), totalCount - 1)
      : 0;
  const canSwitch =
    role === "model" && Boolean(rawDrafts.canSwitch !== undefined ? rawDrafts.canSwitch : totalCount > 1);

  // Feedback
  const rawFeedback = String(src.feedbackState || "none").trim().toLowerCase();
  const feedbackState =
    role === "model" && ALLOWED_FEEDBACK_STATES.includes(rawFeedback) ? rawFeedback : "none";

  // Deep Research Plan, Action Confirmation, Interactive Cards & Goal Status
  const deepResearchPlan =
    role === "model" ? normalizeDeepResearchPlan(src.deepResearchPlan, turnIndex) : null;
  const actionConfirmation = role === "model" ? normalizeActionConfirmation(src.actionConfirmation) : null;
  const interactiveCards = role === "model" ? normalizeInteractiveCards(src.interactiveCards, turnSeed) : [];
  const rawGoalStatus = role === "model" ? normalizeGoalStatus(src.goalStatus) : null;
  const hadBogusCard =
    role === "model" && Array.isArray(src.interactiveCards) && src.interactiveCards.some(isCodeExecutionCard);
  const waitingForUser =
    role === "model"
      ? normalizeWaitingForUser(src.waitingForUser, interactiveCards, actionConfirmation, rawGoalStatus, hadBogusCard)
      : null;
  const goalStatus =
    hadBogusCard && !waitingForUser && rawGoalStatus?.status === "waiting"
      ? null
      : rawGoalStatus || (waitingForUser?.active ? { status: "waiting", label: waitingForUser.message || "Waiting for your input" } : null);

  // Turn actions
  const rawActions = src.turnActions && typeof src.turnActions === "object" ? src.turnActions : {};
  const turnActions =
    role === "user"
      ? {
          canEdit: Boolean(rawActions.canEdit !== undefined ? rawActions.canEdit : true),
          canRedo: false,
          canModify: false,
          canShare: false,
          canListen: false,
        }
      : {
          canEdit: false,
          canRedo: Boolean(rawActions.canRedo !== undefined ? rawActions.canRedo : true),
          canModify: Boolean(rawActions.canModify !== undefined ? rawActions.canModify : true),
          canShare: Boolean(rawActions.canShare !== undefined ? rawActions.canShare : true),
          canListen: Boolean(rawActions.canListen !== undefined ? rawActions.canListen : true),
        };

  return {
    turnIndex,
    role,
    markdown,
    thinking: {
      title: role === "model" ? thinkingTitle : "",
      text: role === "model" ? thinkingText : "",
      steps: thinkingSteps,
      durationSec: role === "model" ? durationSec : null,
      isThinking: role === "model" ? isThinking : false,
    },
    citations,
    richCards,
    media,
    mediaStats,
    pendingMedia,
    unresolvedBlobMedia,
    generatedFiles,
    generatedFileStats:
      role === "model" && src.generatedFileStats && typeof src.generatedFileStats === "object"
        ? {
            matched: Number(src.generatedFileStats.matched) || 0,
            droppedNoName: Number(src.generatedFileStats.droppedNoName) || 0,
            pendingFile: Number(src.generatedFileStats.pendingFile) || 0,
            unresolvedFile: Number(src.generatedFileStats.unresolvedFile) || 0,
            canvases: Number(src.generatedFileStats.canvases) || 0,
            documentCanvases: Number(src.generatedFileStats.documentCanvases) || 0,
            shadowHosts: Number(src.generatedFileStats.shadowHosts) || 0,
            clickOnlyCards: Number(src.generatedFileStats.clickOnlyCards) || 0,
            richCards: Number(src.generatedFileStats.richCards) || 0,
            customTags: Array.isArray(src.generatedFileStats.customTags)
              ? src.generatedFileStats.customTags.slice(0, 16).map(String)
              : [],
          }
        : undefined,
    canvases,
    userAttachments,
    drafts: {
      activeIndex: role === "model" ? activeIndex : 0,
      totalCount: role === "model" ? totalCount : 1,
      canSwitch,
    },
    feedbackState,
    deepResearchPlan,
    actionConfirmation,
    interactiveCards,
    waitingForUser,
    goalStatus,
    turnActions,
  };
}

export function collectUserAttachmentUrlKeysFromRawTurns(rawTurns = [], runtime = null) {
  const keys = new Set();
  if (!Array.isArray(rawTurns)) return keys;
  for (const t of rawTurns) {
    if (String(t?.role || "").trim().toLowerCase() !== "user") continue;
    const atts = Array.isArray(t?.userAttachments) ? t.userAttachments : [];
    for (const att of atts) {
      if (!att || typeof att !== "object") continue;
      for (const rawU of [att.upstreamUrl, att.url, att.src, att._upstreamUrl]) {
        const u = String(rawU || "").trim();
        if (!u) continue;
        const key = canonicalGoogleMediaUrlKey(u);
        if (key) {
          keys.add(key);
          runtime?.markKnownUserAttachmentUrl?.(u);
        }
      }
    }
  }
  return keys;
}

export function normalizeConversationTurns(rawTurns, options = {}) {
  if (!Array.isArray(rawTurns)) return [];
  const disallowedUserAttachmentUrlKeys =
    options?.disallowedUserAttachmentUrlKeys instanceof Set
      ? new Set(options.disallowedUserAttachmentUrlKeys)
      : new Set();
  for (const k of collectUserAttachmentUrlKeysFromRawTurns(rawTurns, options?.runtime)) {
    disallowedUserAttachmentUrlKeys.add(k);
  }
  let previousUserPrompt = String(options.prompt || "");
  return rawTurns.map((raw, idx) => {
    const role = String(raw?.role || "").toLowerCase();
    const turn = normalizeExtractedTurn(raw, {
      ...options,
      disallowedUserAttachmentUrlKeys,
      turnIndex: idx,
      previousUserPrompt,
    });
    if (role === "user" || turn.role === "user") {
      previousUserPrompt = String(raw?.markdown ?? raw?.text ?? turn.markdown ?? "");
    }
    return turn;
  });
}

/**
 * Capture real bytes for unresolved in-page `blob:https://gemini.google.com/...`
 * media rendered on `<model-response>` `<img>`/`<video>`/`<audio>` (e.g. Task-mode
 * inline blobs with no separate HTTPS network response in `_recentGoogleMedia`),
 * store them into `UserAssetStore` (`source: "generated-media"`), and bind
 * `assetId` + `streamUrl` so `normalizeExtractedTurn` preserves them cleanly.
 */
export async function captureUnresolvedBlobMediaFromPage(
  page,
  rawTurn,
  {
    runtime = null,
    userId = "",
    cid = "",
    turnIndex = 0,
    assetStore = undefined,
    maxBytes = 50 * 1024 * 1024,
    disallowedUserAttachmentUrlKeys = null,
  } = {}
) {
  if (!page || typeof page.evaluate !== "function" || !rawTurn || typeof rawTurn !== "object") {
    return rawTurn;
  }
  if (rawTurn.role !== "model" && rawTurn.role !== "assistant") return rawTurn;
  const mediaList = Array.isArray(rawTurn.media) ? rawTurn.media : [];
  if (mediaList.length === 0) return rawTurn;
  const owner = String(userId || "").trim();
  const cleanCid = String(cid || "").trim().replace(/^c_/, "");
  if (!owner || !cleanCid) return rawTurn;
  const store = assetStore === false ? null : assetStore || getUserAssetStore();
  if (!store || typeof store.put !== "function") return rawTurn;

  const slotId = String(runtime?.slotId || "").trim();
  const turnSeed = `${slotId}|${cleanCid}|${Number.isInteger(turnIndex) ? turnIndex : 0}|model`;
  let mutated = false;
  const nextMedia = [];
  const kindCounts = new Map();

  for (let i = 0; i < mediaList.length; i += 1) {
    const raw = mediaList[i];
    if (!raw || typeof raw !== "object") {
      nextMedia.push(raw);
      continue;
    }
    const rawKind = String(raw.kind || "image").trim().toLowerCase();
    const seqKindOrd = kindCounts.get(rawKind) || 0;
    const kindOrdinal =
      Number.isInteger(Number(raw.kindOrdinal)) && Number(raw.kindOrdinal) >= 0
        ? Number(raw.kindOrdinal)
        : seqKindOrd;
    if (rawKind === "image" || rawKind === "video" || rawKind === "audio") {
      kindCounts.set(rawKind, Math.max(seqKindOrd + 1, kindOrdinal + 1));
    }
    const rawUrl = String(raw.upstreamUrl || raw.url || raw.src || "").trim();
    if (!rawUrl.startsWith("blob:") || (rawKind !== "image" && rawKind !== "video" && rawKind !== "audio")) {
      nextMedia.push(raw);
      continue;
    }
    // If runtime already mapped this blob: URL to a non-poisoned Google HTTPS URL, let normal path sign it.
    const mapped = resolveBlobUpstream(rawUrl, { runtime });
    const mappedKey = mapped.resolved ? canonicalGoogleMediaUrlKey(mapped.url) : "";
    const isPoisonedMappedUrl = Boolean(
      mapped.resolved &&
        ((mappedKey && disallowedUserAttachmentUrlKeys?.has(mappedKey)) ||
          runtime?.isKnownUserAttachmentUrl?.(mapped.url))
    );
    if (mapped.resolved && isAllowedGoogleUrl(mapped.url) && !isPoisonedMappedUrl) {
      nextMedia.push(raw);
      continue;
    }
    try {
      const captured = await page
        .evaluate(
          async ({ blobUrl, limit }) => {
            try {
              const r = await fetch(blobUrl);
              if (!r.ok) return null;
              const blob = await r.blob();
              if (!blob || blob.size <= 0 || blob.size > limit) return null;
              const ab = await blob.arrayBuffer();
              const bytes = new Uint8Array(ab);
              let binary = "";
              const chunk = 0x8000;
              for (let offset = 0; offset < bytes.length; offset += chunk) {
                binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
              }
              return { b64: btoa(binary), mimeType: String(blob.type || "") };
            } catch {
              return null;
            }
          },
          { blobUrl: rawUrl, limit: maxBytes }
        )
        .catch(() => null);
      if (captured?.b64) {
        const buffer = Buffer.from(captured.b64, "base64");
        if (buffer.length > 0 && buffer.length <= maxBytes) {
          const defaultMime =
            rawKind === "video" ? "video/mp4" : rawKind === "audio" ? "audio/mpeg" : "image/png";
          const mimeType = sanitizeMimeType(captured.mimeType || raw.mimeType || defaultMime, defaultMime);
          const ext = MIME_TO_EXT[mimeType] || (rawKind === "video" ? "mp4" : rawKind === "audio" ? "mp3" : "png");
          const filename = sanitizeMediaFilename(
            raw.filename || raw.name || `${rawKind}-${i + 1}.${ext}`,
            `${rawKind}-${i + 1}.${ext}`
          );
          const mediaId =
            String(raw.mediaId || "").trim() || createStableId("med", `${turnSeed}|media|${rawKind}|${i}`);
          const meta = store.put({
            ownerUserId: owner,
            slotId,
            cid: cleanCid,
            turnIndex: Number.isInteger(turnIndex) ? turnIndex : 0,
            itemIndex: i,
            kindOrdinal,
            slotKind: "media",
            mediaId,
            filename,
            mimeType,
            kind: rawKind,
            source: "generated-media",
            buffer,
          });
          if (meta?.assetId) {
            mutated = true;
            nextMedia.push({
              ...raw,
              mediaId,
              assetId: meta.assetId,
              kindOrdinal,
              mimeType: meta.mimeType,
              filename: meta.filename,
              upstreamUrl: "",
              url: "",
              src: "",
              streamUrl: assetStreamUrl(meta.assetId),
            });
            continue;
          }
        }
      }
    } catch {}
    nextMedia.push(raw);
  }

  if (!mutated) return rawTurn;
  const nextUnres = rawTurn.unresolvedBlobMedia && typeof rawTurn.unresolvedBlobMedia === "object"
    ? { ...rawTurn.unresolvedBlobMedia }
    : { image: 0, video: 0, audio: 0, file: 0, total: 0 };
  const remainingByKind = { image: 0, video: 0, audio: 0 };
  for (const m of nextMedia) {
    const u = String(m?.upstreamUrl || m?.url || m?.src || "").trim();
    const k = String(m?.kind || "image").trim().toLowerCase();
    if (u.startsWith("blob:") && k in remainingByKind) remainingByKind[k] += 1;
  }
  nextUnres.image = remainingByKind.image;
  nextUnres.video = remainingByKind.video;
  nextUnres.audio = remainingByKind.audio;
  nextUnres.total = nextUnres.image + nextUnres.video + nextUnres.audio + (Number(nextUnres.file) || 0);
  return {
    ...rawTurn,
    media: nextMedia,
    unresolvedBlobMedia: nextUnres,
  };
}
