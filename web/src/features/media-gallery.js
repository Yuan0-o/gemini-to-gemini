/**
 * Streaming multi-image adaptive gallery, native streaming audio/video player, and client-side PNG clipboard copy (M08 Frontend-Media).
 * - Images load directly from /api/gemini/media/:token and are laid out at their original aspect ratio (1/2/3/4+ images); never stretched or cropped.
 * - On a 410 expired token or 403 key rotation, reloads once via the M07 api-client renewal, strictly preventing loops.
 * - Native streaming <video controls playsinline preload="metadata"> and <audio controls preload="metadata">,
 *   seamlessly backed by server 206 Range seeking and ?download=1 original-stream download.
 * - Clipboard copy happens strictly on the client via createImageBitmap + canvas.toBlob("image/png"), keeping the server a pure byte relay.
 * - Supports thumbnails and lightbox zoom for images uploaded in past user messages.
 */

import { Icons } from "../icons.js";
import { UI_COPY } from "../core/ui-copy.js";
import {
  apiClient as defaultApiClient,
  buildMediaDescriptor,
  buildMediaDownloadUrl,
  translateError,
} from "../core/api-client.js";
import { overlayManager as defaultOverlayManager } from "../core/overlay-manager.js";
import { resolveMediaBlob } from "../core/media-cache.js";

export const MEDIA_KINDS = Object.freeze({
  IMAGE: "image",
  VIDEO: "video",
  AUDIO: "audio",
});

export const MEDIA_STATES = Object.freeze({
  LOADING: "loading",
  LOADED: "loaded",
  REFRESHING: "refreshing",
  RETRYING: "retrying",
  ERROR: "error",
});

export const IMAGE_LAYOUT_VARIANTS = Object.freeze({
  SINGLE: "single",
  DUO: "duo",
  TRIO: "trio",
  QUAD: "quad",
  MULTI: "multi",
});

export const DEFAULT_MAX_AUTO_REFRESH_ATTEMPTS = 1;

export const ALLOWED_MEDIA_URL_PREFIXES = Object.freeze([
  "/api/gemini/media/",
  "/api/gemini/images/",
  "/api/gemini/assets/",
]);

const MIN_ASPECT_RATIO = 0.2;
const MAX_ASPECT_RATIO = 5.0;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const GALLERY_ICONS = Object.freeze({
  jumpChat: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M10 14 20 4"/><path d="M20 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4"/></svg>`,
  retry: Icons.refresh,
});

let defaultLightboxProvider = null;

// Blob URLs minted from cached/fetched media are tracked so logout and
// account switch can revoke every one of them; a blob: URL left alive
// would keep the previous account's image bytes reachable in memory.
const activeBlobUrls = new Set();

export function trackBlobUrl(blob, { urlApi = globalThis.URL, registry = null } = {}) {
  const url = urlApi.createObjectURL(blob);
  activeBlobUrls.add(url);
  if (registry && typeof registry.add === "function") registry.add(url);
  return url;
}

export function revokeTrackedBlobUrls(registry, { urlApi = globalThis.URL } = {}) {
  let revoked = 0;
  for (const url of Array.from(registry || [])) {
    try {
      urlApi?.revokeObjectURL?.(url);
      revoked += 1;
    } catch {}
    activeBlobUrls.delete(url);
    registry?.delete?.(url);
  }
  return revoked;
}

export function revokeAllTrackedBlobUrls({ urlApi = globalThis.URL } = {}) {
  return revokeTrackedBlobUrls(activeBlobUrls, { urlApi });
}

export function getTrackedBlobUrlCount() {
  return activeBlobUrls.size;
}

export function registerDefaultLightbox(instance) {
  if (instance && typeof instance.open === "function") {
    defaultLightboxProvider = instance;
  } else if (!instance) {
    defaultLightboxProvider = null;
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parsePositiveNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function normalizeMediaKind(kind, mimeType = "") {
  const rawKind = String(kind ?? "").trim().toLowerCase();
  if (
    rawKind === MEDIA_KINDS.IMAGE ||
    rawKind === MEDIA_KINDS.VIDEO ||
    rawKind === MEDIA_KINDS.AUDIO
  ) {
    return rawKind;
  }
  const mime = String(mimeType ?? "").trim().toLowerCase();
  if (mime.startsWith("video/")) return MEDIA_KINDS.VIDEO;
  if (mime.startsWith("audio/")) return MEDIA_KINDS.AUDIO;
  return MEDIA_KINDS.IMAGE;
}

function setIconHtml(el, svgMarkup) {
  if (!el) return;
  if ("innerHTML" in el) {
    el.innerHTML = String(svgMarkup || "");
  }
}

function getSafeCurrentOrigin() {
  try {
    const origin = globalThis.location?.origin;
    if (typeof origin === "string" && /^https?:\/\//i.test(origin)) {
      return origin;
    }
  } catch {
    // Ignore host environments without location
  }
  return "";
}

export function isSafeMediaStreamUrl(url) {
  if (typeof url !== "string") return false;
  const raw = url.trim();
  if (!raw || CONTROL_CHAR_RE.test(raw)) return false;
  if (raw.includes("\\")) return false;
  if (raw.startsWith("//")) return false;

  const isRelative = raw.startsWith("/");
  const isHttp = /^https?:\/\//i.test(raw);
  if (!isRelative && !isHttp) return false;

  let parsed;
  try {
    parsed = isRelative ? new URL(raw, "https://gemini.local") : new URL(raw);
  } catch {
    return false;
  }

  if (isRelative) {
    if (parsed.origin !== "https://gemini.local") return false;
  } else {
    const currentOrigin = getSafeCurrentOrigin();
    if (!currentOrigin || parsed.origin !== currentOrigin) {
      return false;
    }
  }

  const pathname = parsed.pathname || "";
  if (pathname.split("/").some((seg) => seg === "..")) {
    return false;
  }

  const matchedPrefix = ALLOWED_MEDIA_URL_PREFIXES.find((prefix) =>
    pathname.startsWith(prefix),
  );
  if (!matchedPrefix) return false;

  const remainder = pathname.slice(matchedPrefix.length).replace(/^\/+|\/+$/g, "");
  return remainder.length > 0;
}

export function extractMediaToken(streamUrl) {
  if (!isSafeMediaStreamUrl(streamUrl)) return "";
  try {
    const parsed = new URL(streamUrl.trim(), "https://gemini.local");
    const prefix = "/api/gemini/media/";
    if (!parsed.pathname.startsWith(prefix)) return "";
    const rest = parsed.pathname.slice(prefix.length);
    const tokenPart = rest.split("/")[0] || "";
    if (!tokenPart) return "";
    try {
      return decodeURIComponent(tokenPart).trim();
    } catch {
      return tokenPart.trim();
    }
  } catch {
    return "";
  }
}

export function buildMediaDirectDownloadUrl(streamUrl) {
  if (!isSafeMediaStreamUrl(streamUrl)) return "";
  return buildMediaDownloadUrl(streamUrl);
}

function parseAspectRatioString(str) {
  const raw = String(str ?? "").trim();
  if (!raw) return 0;
  const pairMatch = raw.match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/);
  if (pairMatch) {
    const w = Number(pairMatch[1]);
    const h = Number(pairMatch[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return w / h;
    }
    return 0;
  }
  const single = Number(raw);
  if (Number.isFinite(single) && single > 0) {
    return single;
  }
  return 0;
}

export function parseAspectRatio(item) {
  if (typeof item === "number") {
    return Number.isFinite(item) && item > 0
      ? clamp(item, MIN_ASPECT_RATIO, MAX_ASPECT_RATIO)
      : 1;
  }
  if (typeof item === "string") {
    const parsed = parseAspectRatioString(item);
    return parsed > 0 ? clamp(parsed, MIN_ASPECT_RATIO, MAX_ASPECT_RATIO) : 1;
  }
  if (!item || typeof item !== "object") return 1;

  const natW = parsePositiveNumber(item.naturalWidth);
  const natH = parsePositiveNumber(item.naturalHeight);
  if (natW > 0 && natH > 0) {
    return clamp(natW / natH, MIN_ASPECT_RATIO, MAX_ASPECT_RATIO);
  }

  const w = parsePositiveNumber(item.width);
  const h = parsePositiveNumber(item.height);
  if (w > 0 && h > 0) {
    return clamp(w / h, MIN_ASPECT_RATIO, MAX_ASPECT_RATIO);
  }

  if (typeof item.numericAspectRatio === "number" && item.numericAspectRatio > 0) {
    return clamp(item.numericAspectRatio, MIN_ASPECT_RATIO, MAX_ASPECT_RATIO);
  }

  const parsedStr = parseAspectRatioString(item.aspectRatio);
  if (parsedStr > 0) {
    return clamp(parsedStr, MIN_ASPECT_RATIO, MAX_ASPECT_RATIO);
  }

  return 1;
}

export function formatAspectRatioCss(ratio, heightOverride = null) {
  if (heightOverride !== null && heightOverride !== undefined) {
    const w = parsePositiveNumber(ratio);
    const h = parsePositiveNumber(heightOverride);
    if (w > 0 && h > 0) {
      const r = w / h;
      if (r >= MIN_ASPECT_RATIO && r <= MAX_ASPECT_RATIO) {
        const cleanW = Number.isInteger(w) ? String(w) : String(roundTo(w, 2));
        const cleanH = Number.isInteger(h) ? String(h) : String(roundTo(h, 2));
        return `${cleanW} / ${cleanH}`;
      }
      return `${String(roundTo(clamp(r, MIN_ASPECT_RATIO, MAX_ASPECT_RATIO), 4))} / 1`;
    }
  }

  if (ratio && typeof ratio === "object") {
    const w = parsePositiveNumber(ratio.naturalWidth) || parsePositiveNumber(ratio.width);
    const h = parsePositiveNumber(ratio.naturalHeight) || parsePositiveNumber(ratio.height);
    if (w > 0 && h > 0) {
      return formatAspectRatioCss(w, h);
    }
    const parsed = parseAspectRatio(ratio);
    return `${String(roundTo(parsed, 4))} / 1`;
  }

  const numeric = parseAspectRatio(ratio);
  return `${String(roundTo(numeric, 4))} / 1`;
}

export function formatMediaDuration(durationSec) {
  if (durationSec === null || durationSec === undefined || durationSec === "") {
    return "";
  }
  const num = Number(durationSec);
  if (!Number.isFinite(num) || num <= 0) return "";
  const totalSeconds = Math.max(1, Math.round(num));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const secStr = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${secStr}`;
  }
  return `${minutes}:${secStr}`;
}

export function formatByteSize(bytes) {
  if (bytes === null || bytes === undefined || bytes === "") return "";
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (num < 1024) return `${Math.round(num)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = num / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const formatted = value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
  return `${formatted} ${units[unitIdx]}`;
}

export function normalizeMediaItem(raw, fallbackIndex = 0) {
  if (!raw || typeof raw !== "object") return null;
  const streamUrl = [raw.streamUrl, raw.url, raw.src, raw.downloadUrl]
    .map((v) => String(v ?? "").trim())
    .find((v) => isSafeMediaStreamUrl(v)) || "";
  if (!streamUrl) return null;

  const mimeType = String(raw.mimeType ?? "").trim();
  const kind = normalizeMediaKind(raw.kind, mimeType);
  const rawPoster = String(raw.posterUrl ?? raw.poster ?? "").trim();
  const posterUrl = rawPoster && isSafeMediaStreamUrl(rawPoster) ? rawPoster : "";
  const mediaId = String(raw.mediaId ?? "").trim();
  const width = parsePositiveNumber(raw.naturalWidth) || parsePositiveNumber(raw.width);
  const height = parsePositiveNumber(raw.naturalHeight) || parsePositiveNumber(raw.height);
  const numericAspectRatio = parseAspectRatio({
    width,
    height,
    aspectRatio: raw.aspectRatio,
    numericAspectRatio: raw.numericAspectRatio,
  });
  const aspectRatioStr =
    String(raw.aspectRatio ?? "").trim() ||
    (width > 0 && height > 0 ? `${Math.round(width)}:${Math.round(height)}` : "");
  const durationSec = parsePositiveNumber(raw.durationSec);
  const size = parsePositiveNumber(raw.size);
  const filename = String(raw.filename ?? raw.name ?? "").trim();
  const alt = String(raw.alt ?? raw.title ?? filename ?? "").trim();
  const prompt = String(raw.prompt ?? "").trim();
  const cid = String(raw.cid ?? raw.conversationId ?? raw.sourceCid ?? "").trim();
  const mediaToken = extractMediaToken(streamUrl);

  return {
    mediaId,
    ...(raw.assetId ? { assetId: String(raw.assetId) } : {}),
    turnIndex: Number.isInteger(Number(raw.turnIndex)) && Number(raw.turnIndex) >= 0 ? Number(raw.turnIndex) : -1,
    itemIndex: Number.isInteger(Number(raw.itemIndex)) && Number(raw.itemIndex) >= 0 ? Number(raw.itemIndex) : fallbackIndex,
    ...(raw.kindOrdinal !== undefined && raw.kindOrdinal !== null && raw.kindOrdinal !== "" && Number.isInteger(Number(raw.kindOrdinal)) && Number(raw.kindOrdinal) >= 0
      ? { kindOrdinal: Number(raw.kindOrdinal) }
      : {}),
    slotKind: String(raw.slotKind || (raw.isUserAttachment ? "userAttachment" : "media")),
    itemKey: mediaId || `__media_${fallbackIndex}`,
    kind,
    streamUrl,
    posterUrl,
    alt,
    filename,
    width,
    height,
    aspectRatio: aspectRatioStr,
    numericAspectRatio,
    durationSec,
    mimeType,
    prompt,
    cid,
    size,
    mediaToken,
    isUserAttachment: Boolean(raw.isUserAttachment),
  };
}

export function normalizeUserImageAttachment(raw, fallbackIndex = 0) {
  if (!raw || typeof raw !== "object") return null;
  const rawKind = String(raw.kind ?? "").trim().toLowerCase();
  const mime = String(raw.mimeType ?? "").trim().toLowerCase();
  const isImage =
    rawKind === MEDIA_KINDS.IMAGE ||
    (!rawKind && mime.startsWith("image/")) ||
    (rawKind !== MEDIA_KINDS.VIDEO &&
      rawKind !== MEDIA_KINDS.AUDIO &&
      mime.startsWith("image/"));
  if (!isImage) return null;

  const normalized = normalizeMediaItem(
    {
      ...raw,
      kind: MEDIA_KINDS.IMAGE,
      filename: raw.name ?? raw.filename ?? "",
      alt: raw.alt ?? raw.name ?? raw.filename ?? "",
      isUserAttachment: true,
    },
    fallbackIndex,
  );
  if (!normalized) return null;

  return {
    ...normalized,
    name: String(raw.name ?? raw.filename ?? "").trim(),
    isUserAttachment: true,
  };
}

function partitionMultiRows(entries, { maxRowRatioSum, targetRowRatio }) {
  const n = entries.length;
  const dp = new Array(n + 1).fill(Infinity);
  const nextBreak = new Array(n + 1).fill(n);
  dp[n] = 0;

  for (let i = n - 1; i >= 0; i -= 1) {
    let ratioSum = 0;
    const maxCols = Math.min(4, n - i);
    for (let k = 1; k <= maxCols; k += 1) {
      const idx = i + k - 1;
      ratioSum += entries[idx].aspectRatio;
      const isLastRow = i + k === n;

      // 4 columns only for very narrow portrait combinations; regular galleries use 2-3 per row
      if (k === 4 && ratioSum > Math.min(3.2, maxRowRatioSum)) {
        break;
      }

      let rowCost = (ratioSum - targetRowRatio) ** 2;

      if (k > 1 && ratioSum > maxRowRatioSum) {
        rowCost += 8 + (ratioSum - maxRowRatioSum) * 6;
      }
      if (k === 1) {
        if (entries[i].aspectRatio >= 1.7) {
          rowCost += isLastRow ? 0.6 : 0.9;
        } else {
          // Strongly avoid an orphaned single portrait/square image (especially in the last row)
          rowCost += isLastRow ? 9.5 : 6.0;
        }
      }
      if (k === 2 || k === 3) {
        rowCost -= 0.25;
      }

      const total = rowCost + dp[i + k];
      if (total < dp[i]) {
        dp[i] = total;
        nextBreak[i] = i + k;
      }
    }
  }

  const groups = [];
  let cursor = 0;
  while (cursor < n) {
    const end = nextBreak[cursor] > cursor ? nextBreak[cursor] : cursor + 1;
    groups.push(entries.slice(cursor, end));
    cursor = end;
  }
  return groups;
}

export function computeImageGridLayout(images, options = {}) {
  const {
    containerMaxWidth = 708,
    gapPx = 10,
    maxRowRatioSum = 3.4,
    targetRowRatio = 2.6,
    maxSinglePortraitWidth = 420,
    maxSingleSquareWidth = 540,
  } = options || {};

  const list = Array.isArray(images) ? images : [];
  const totalCount = list.length;

  if (totalCount === 0) {
    return {
      variant: IMAGE_LAYOUT_VARIANTS.SINGLE,
      totalCount: 0,
      maxWidthPx: containerMaxWidth,
      gapPx,
      rows: [],
    };
  }

  const entries = list.map((item, index) => {
    const aspectRatio = parseAspectRatio(item);
    const cssAspectRatio = formatAspectRatioCss(item);
    const mediaId = String(item?.mediaId ?? "").trim();
    return {
      index,
      mediaId,
      aspectRatio,
      cssAspectRatio,
    };
  });

  let variant = IMAGE_LAYOUT_VARIANTS.MULTI;
  let maxWidthPx = containerMaxWidth;
  let rowGroups = [];

  if (totalCount === 1) {
    variant = IMAGE_LAYOUT_VARIANTS.SINGLE;
    const r = entries[0].aspectRatio;
    if (r < 0.8) {
      maxWidthPx = Math.min(containerMaxWidth, maxSinglePortraitWidth);
    } else if (r < 1.2) {
      maxWidthPx = Math.min(containerMaxWidth, maxSingleSquareWidth);
    } else {
      maxWidthPx = containerMaxWidth;
    }
    rowGroups = [[entries[0]]];
  } else if (totalCount === 2) {
    variant = IMAGE_LAYOUT_VARIANTS.DUO;
    const sum = entries[0].aspectRatio + entries[1].aspectRatio;
    if (sum > 3.8) {
      rowGroups = [[entries[0]], [entries[1]]];
    } else {
      rowGroups = [[entries[0], entries[1]]];
    }
  } else if (totalCount === 3) {
    variant = IMAGE_LAYOUT_VARIANTS.TRIO;
    const sum =
      entries[0].aspectRatio + entries[1].aspectRatio + entries[2].aspectRatio;
    if (sum <= maxRowRatioSum) {
      rowGroups = [[entries[0], entries[1], entries[2]]];
    } else if (entries[0].aspectRatio >= 1.15) {
      rowGroups = [[entries[0]], [entries[1], entries[2]]];
    } else {
      rowGroups = [[entries[0], entries[1]], [entries[2]]];
    }
  } else if (totalCount === 4) {
    variant = IMAGE_LAYOUT_VARIANTS.QUAD;
    const sum =
      entries[0].aspectRatio +
      entries[1].aspectRatio +
      entries[2].aspectRatio +
      entries[3].aspectRatio;
    if (sum <= 3.2) {
      rowGroups = [[entries[0], entries[1], entries[2], entries[3]]];
    } else {
      rowGroups = [
        [entries[0], entries[1]],
        [entries[2], entries[3]],
      ];
    }
  } else {
    variant = IMAGE_LAYOUT_VARIANTS.MULTI;
    rowGroups = partitionMultiRows(entries, { maxRowRatioSum, targetRowRatio });
  }

  const rows = rowGroups.map((group, rowIndex) => {
    const rawRatioSum = group.reduce((acc, entry) => acc + entry.aspectRatio, 0);
    const rowRatioSum = roundTo(rawRatioSum, 4);
    const isTailPartial =
      rowGroups.length > 1 &&
      group.length === 1 &&
      rowIndex === rowGroups.length - 1;
    const items = group.map((entry) => ({
      index: entry.index,
      mediaId: entry.mediaId,
      aspectRatio: roundTo(entry.aspectRatio, 4),
      cssAspectRatio: entry.cssAspectRatio,
      flexGrow: roundTo(entry.aspectRatio, 4),
      widthPercent:
        group.length === 1
          ? 100
          : roundTo((entry.aspectRatio / rawRatioSum) * 100, 4),
      objectFit: "contain",
      rowIndex,
    }));
    return {
      rowIndex,
      rowRatioSum,
      isTailPartial,
      items,
    };
  });

  return {
    variant,
    totalCount,
    maxWidthPx,
    gapPx,
    rows,
  };
}

export function buildRemixReferencePayload(item, { cid = "" } = {}) {
  const normalized = normalizeMediaItem(item);
  if (!normalized || normalized.kind !== MEDIA_KINDS.IMAGE) return null;

  const fallbackName = normalized.mediaId
    ? `${normalized.mediaId}.png`
    : "reference-image.png";
  const resolvedName = normalized.filename || normalized.alt || fallbackName;
  const resolvedCid = String(cid || normalized.cid || "").trim();

  return {
    mediaId: normalized.mediaId,
    mediaToken: normalized.mediaToken,
    streamUrl: normalized.streamUrl,
    kind: MEDIA_KINDS.IMAGE,
    name: resolvedName,
    mimeType: normalized.mimeType || "image/png",
    size: normalized.size || 0,
    status: "uploaded",
    alt: normalized.alt,
    prompt: normalized.prompt,
    width: normalized.width,
    height: normalized.height,
    aspectRatio: normalized.aspectRatio,
    sourceCid: resolvedCid,
  };
}

export async function transcodeBlobToPngBlob(
  sourceBlob,
  { createImageBitmapImpl = null, createCanvasImpl = null, doc = globalThis.document ?? null } = {},
) {
  if (!sourceBlob) {
    throw new TypeError("Missing image byte data to transcode");
  }
  const createBitmap =
    typeof createImageBitmapImpl === "function"
      ? createImageBitmapImpl
      : typeof globalThis.createImageBitmap === "function"
        ? globalThis.createImageBitmap.bind(globalThis)
        : null;
  if (!createBitmap) {
    throw new Error("This browser does not support image bitmap decoding");
  }

  const bitmap = await createBitmap(sourceBlob);
  try {
    const width = Math.max(1, Math.round(Number(bitmap?.width) || 1));
    const height = Math.max(1, Math.round(Number(bitmap?.height) || 1));

    let canvas = null;
    if (typeof createCanvasImpl === "function") {
      canvas = createCanvasImpl(width, height);
    } else if (doc && typeof doc.createElement === "function") {
      canvas = doc.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
    } else if (typeof globalThis.OffscreenCanvas === "function") {
      canvas = new globalThis.OffscreenCanvas(width, height);
    }
    if (!canvas) {
      throw new Error("This runtime does not support canvas transcoding");
    }

    canvas.width = width;
    canvas.height = height;
    const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    if (!ctx || typeof ctx.drawImage !== "function") {
      throw new Error("Could not get a 2D canvas context");
    }
    ctx.drawImage(bitmap, 0, 0, width, height);

    if (typeof canvas.toBlob === "function") {
      const pngBlob = await new Promise((resolve, reject) => {
        try {
          canvas.toBlob((blob) => {
            if (blob) resolve(blob);
            else reject(new Error("Canvas PNG export failed"));
          }, "image/png");
        } catch (err) {
          reject(err);
        }
      });
      return pngBlob;
    }

    if (typeof canvas.convertToBlob === "function") {
      return await canvas.convertToBlob({ type: "image/png" });
    }

    throw new Error("Canvas does not support exporting a PNG byte stream");
  } finally {
    try {
      bitmap?.close?.();
    } catch {
      // Ignore bitmap release errors
    }
  }
}

export async function copyImageAsPngToClipboard(
  item,
  {
    cid = "",
    apiClient = defaultApiClient,
    overlayManager = defaultOverlayManager,
    clipboard = globalThis.navigator?.clipboard ?? null,
    ClipboardItemCtor = globalThis.ClipboardItem ?? null,
    createImageBitmapImpl = globalThis.createImageBitmap?.bind(globalThis),
    createCanvasImpl = null,
    doc = globalThis.document ?? null,
    signal = null,
    onUrlUpdated = null,
  } = {},
) {
  const normalized = normalizeMediaItem(item);
  if (!normalized || !isSafeMediaStreamUrl(normalized.streamUrl)) {
    overlayManager?.toast?.(UI_COPY.feedback.mediaLoadFailed, { type: "error" });
    return { ok: false, reason: "invalid_url" };
  }

  if (
    !clipboard ||
    typeof clipboard.write !== "function" ||
    typeof ClipboardItemCtor !== "function"
  ) {
    overlayManager?.toast?.("Image clipboard is not supported in this environment; please download the original instead", {
      type: "warning",
    });
    return { ok: false, reason: "clipboard_unsupported" };
  }

  const effectiveCid = String(cid || normalized.cid || "").trim();
  let resolvedUrl = normalized.streamUrl;
  let wasRefreshed = false;
  let cachedPngBlob = null;

  async function producePngBlob() {
    if (cachedPngBlob) return cachedPngBlob;
    const fetched = await apiClient.fetchMediaWithRecovery({
      url: normalized.streamUrl,
      cid: effectiveCid,
      mediaId: normalized.mediaId,
      descriptor: buildMediaDescriptor(normalized),
      signal,
      refreshOnForbidden: true,
      onRefreshing: () => {
        overlayManager?.toast?.(UI_COPY.feedback.mediaRefreshing, { type: "info" });
      },
    });
    resolvedUrl = String(fetched?.url || normalized.streamUrl);
    wasRefreshed = Boolean(fetched?.refreshed);
    if (wasRefreshed && resolvedUrl && resolvedUrl !== normalized.streamUrl) {
      onUrlUpdated?.({
        mediaId: normalized.mediaId,
        streamUrl: resolvedUrl,
        refreshed: true,
      });
    }
    const sourceBlob = await fetched.response.blob();
    cachedPngBlob = await transcodeBlobToPngBlob(sourceBlob, {
      createImageBitmapImpl,
      createCanvasImpl,
      doc,
    });
    return cachedPngBlob;
  }

  const pngPromise = producePngBlob();
  // Prevent unhandled-rejection warnings if ClipboardItem construction throws first
  pngPromise.catch(() => {});

  try {
    let wroteViaPromise = false;
    try {
      const clipItem = new ClipboardItemCtor({ "image/png": pngPromise });
      await clipboard.write([clipItem]);
      await pngPromise;
      wroteViaPromise = true;
    } catch (firstErr) {
      // If fetching or PNG transcoding already failed, rethrow instead of retrying the write
      const concretePngBlob = await pngPromise;
      if (firstErr?.name === "NotAllowedError") {
        throw firstErr;
      }
      if (!wroteViaPromise) {
        const fallbackItem = new ClipboardItemCtor({ "image/png": concretePngBlob });
        await clipboard.write([fallbackItem]);
      }
    }

    overlayManager?.toast?.(UI_COPY.canvasMedia.imageCopied, { type: "success" });
    return {
      ok: true,
      mimeType: "image/png",
      refreshed: wasRefreshed,
      streamUrl: resolvedUrl,
    };
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") {
      return { ok: false, reason: "aborted", error };
    }
    const translated = translateError(error, { context: "media_exhausted" });
    overlayManager?.toast?.(
      translated?.message || UI_COPY.feedback.actionRollback,
      { type: "error" },
    );
    return {
      ok: false,
      reason: "copy_failed",
      error,
    };
  }
}

/** Same media URL with a cache-busting retry marker (token path unchanged). */
export function buildMediaRetryUrl(streamUrl, nonce = Date.now()) {
  const raw = String(streamUrl ?? "").trim();
  if (!isSafeMediaStreamUrl(raw)) return "";
  try {
    const parsed = new URL(raw, "https://gemini.local");
    parsed.searchParams.set("_retry", String(nonce));
    return /^https?:\/\//i.test(raw)
      ? parsed.toString()
      : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return raw;
  }
}

export function createMediaRecoveryController({
  cid = "",
  apiClient = defaultApiClient,
  maxAutoAttempts = DEFAULT_MAX_AUTO_REFRESH_ATTEMPTS,
  probeFirst = true,
  onStateChange = null,
  onUrlUpdated = null,
  onRefreshing = null,
} = {}) {
  const maxAttempts = Math.max(0, Math.floor(Number(maxAutoAttempts) || 0));
  const records = new Map();
  let destroyed = false;

  function toSnapshot(record) {
    return Object.freeze({
      mediaId: record.mediaId,
      itemKey: record.key,
      state: record.state,
      streamUrl: record.streamUrl,
      posterUrl: record.posterUrl,
      autoAttemptCount: record.autoAttemptCount,
      retryExhausted: record.retryExhausted,
      errorMessage: record.errorMessage,
    });
  }

  function emitState(record) {
    if (destroyed) return;
    onStateChange?.(toSnapshot(record));
  }

  function registerItem(rawItem) {
    const mediaId = String(rawItem?.mediaId ?? "").trim();
    const key = mediaId || String(rawItem?.itemKey ?? "").trim();
    if (!key) return null;

    const streamUrl = String(rawItem?.streamUrl ?? "").trim();
    const posterUrl = String(rawItem?.posterUrl ?? "").trim();
    const existing = records.get(key);

    if (existing) {
      if (streamUrl && streamUrl !== existing.streamUrl) {
        existing.streamUrl = streamUrl;
        if (existing.state === MEDIA_STATES.ERROR) {
          existing.state = MEDIA_STATES.LOADING;
          existing.errorMessage = "";
          existing.retryExhausted = false;
        }
      }
      if (posterUrl && posterUrl !== existing.posterUrl) {
        existing.posterUrl = posterUrl;
      }
      return toSnapshot(existing);
    }

    const record = {
      key,
      mediaId,
      cid: String(rawItem?.cid ?? cid ?? "").trim(),
      descriptor: buildMediaDescriptor(rawItem || {}),
      streamUrl,
      posterUrl,
      state: MEDIA_STATES.LOADING,
      autoAttemptCount: 0,
      retryExhausted: false,
      errorMessage: "",
      inFlight: null,
      abortController: null,
    };
    records.set(key, record);
    return toSnapshot(record);
  }

  function getRecord(mediaIdOrKey) {
    const key = String(mediaIdOrKey ?? "").trim();
    if (!key) return null;
    return records.get(key) || null;
  }

  function getState(mediaIdOrKey) {
    const record = getRecord(mediaIdOrKey);
    if (!record) {
      return Object.freeze({
        mediaId: String(mediaIdOrKey ?? "").trim(),
        state: MEDIA_STATES.LOADING,
        streamUrl: "",
        posterUrl: "",
        autoAttemptCount: 0,
        retryExhausted: false,
        errorMessage: "",
      });
    }
    return toSnapshot(record);
  }

  function markLoaded(mediaIdOrKey, _meta = {}) {
    if (destroyed) return;
    const record = getRecord(mediaIdOrKey);
    if (!record) return;
    record.state = MEDIA_STATES.LOADED;
    record.autoAttemptCount = 0;
    record.retryExhausted = false;
    record.errorMessage = "";
    emitState(record);
  }

  function updateStreamUrl(mediaIdOrKey, { streamUrl = "", posterUrl = "" } = {}) {
    const record = getRecord(mediaIdOrKey);
    if (!record) return false;
    let changed = false;
    const nextStream = String(streamUrl ?? "").trim();
    const nextPoster = String(posterUrl ?? "").trim();
    if (nextStream && isSafeMediaStreamUrl(nextStream) && nextStream !== record.streamUrl) {
      record.streamUrl = nextStream;
      changed = true;
    }
    if (nextPoster && isSafeMediaStreamUrl(nextPoster) && nextPoster !== record.posterUrl) {
      record.posterUrl = nextPoster;
      changed = true;
    }
    if (changed && !destroyed) {
      if (record.state === MEDIA_STATES.ERROR) {
        record.state = MEDIA_STATES.RETRYING;
        record.errorMessage = "";
        record.retryExhausted = false;
      }
      emitState(record);
    }
    return changed;
  }

  async function executeRefresh(record, { isPoster = false, isManual = false } = {}) {
    if (destroyed) {
      return {
        ok: false,
        state: record.state,
        refreshed: false,
        retryExhausted: record.retryExhausted,
      };
    }

    const resolvedCid = String(record.cid || cid || "").trim();
    if (!resolvedCid) {
      record.state = MEDIA_STATES.ERROR;
      record.retryExhausted = true;
      record.errorMessage = UI_COPY.feedback.mediaExpired;
      emitState(record);
      return {
        ok: false,
        state: record.state,
        refreshed: false,
        retryExhausted: true,
      };
    }

    record.state = MEDIA_STATES.REFRESHING;
    record.errorMessage = "";
    emitState(record);

    const controller = new AbortController();
    record.abortController = controller;

    const currentUrl = isPoster && record.posterUrl ? record.posterUrl : record.streamUrl;

    try {
      const result = await apiClient.resolveRefreshedMediaUrl({
        cid: record.cid || String(cid ?? "").trim(),
        mediaId: record.mediaId,
        descriptor: record.descriptor,
        currentUrl,
        attemptedCount: 0,
        probeFirst,
        signal: controller.signal,
        onRefreshing: (info) => {
          if (!destroyed) onRefreshing?.(info);
        },
      });

      if (destroyed || controller.signal.aborted) {
        return {
          ok: false,
          state: record.state,
          refreshed: false,
          retryExhausted: record.retryExhausted,
        };
      }

      const nextStreamUrl = String(result?.streamUrl ?? "").trim();
      const nextPosterUrl = String(result?.posterUrl ?? "").trim();

      if (result?.ok && nextStreamUrl && isSafeMediaStreamUrl(nextStreamUrl)) {
        record.streamUrl = nextStreamUrl;
        if (nextPosterUrl && isSafeMediaStreamUrl(nextPosterUrl)) {
          record.posterUrl = nextPosterUrl;
        }
        record.state = MEDIA_STATES.RETRYING;
        record.retryExhausted = false;
        record.errorMessage = "";
        emitState(record);
        onUrlUpdated?.({
          mediaId: record.mediaId,
          itemKey: record.key,
          streamUrl: record.streamUrl,
          posterUrl: record.posterUrl,
          refreshed: Boolean(result.refreshed),
          isManual,
        });
        return {
          ok: true,
          state: record.state,
          refreshed: Boolean(result.refreshed),
          retryExhausted: false,
          streamUrl: record.streamUrl,
          posterUrl: record.posterUrl,
        };
      }

      record.state = MEDIA_STATES.ERROR;
      record.retryExhausted = true;
      record.errorMessage = UI_COPY.feedback.mediaLoadFailed;
      emitState(record);
      return {
        ok: false,
        state: record.state,
        refreshed: false,
        retryExhausted: true,
        error: result?.error,
      };
    } catch (error) {
      if (destroyed || controller.signal.aborted) {
        return {
          ok: false,
          state: record.state,
          refreshed: false,
          retryExhausted: record.retryExhausted,
          error,
        };
      }
      record.state = MEDIA_STATES.ERROR;
      record.retryExhausted = true;
      record.errorMessage = UI_COPY.feedback.mediaLoadFailed;
      emitState(record);
      return {
        ok: false,
        state: record.state,
        refreshed: false,
        retryExhausted: true,
        error,
      };
    } finally {
      if (record.abortController === controller) {
        record.abortController = null;
      }
    }
  }

  async function handleError(mediaIdOrKey, { isPoster = false } = {}) {
    if (destroyed) {
      return {
        ok: false,
        state: MEDIA_STATES.ERROR,
        refreshed: false,
        retryExhausted: true,
      };
    }

    const record = getRecord(mediaIdOrKey);
    if (!record) {
      return {
        ok: false,
        state: MEDIA_STATES.ERROR,
        refreshed: false,
        retryExhausted: true,
      };
    }

    // Concurrent errors for the same media share the in-flight renewal request
    if (record.inFlight) {
      return record.inFlight;
    }

    // No renewable mediaId/cid (e.g. studio gallery items) or auto-renewal
    // budget exhausted: show the error state with a manual retry instead of
    // calling a refresh endpoint that cannot succeed without a cid.
    if (!record.mediaId || !(record.cid || cid) || record.autoAttemptCount >= maxAttempts) {
      record.state = MEDIA_STATES.ERROR;
      record.retryExhausted = true;
      record.errorMessage = UI_COPY.feedback.mediaExpired;
      emitState(record);
      return {
        ok: false,
        state: record.state,
        refreshed: false,
        retryExhausted: true,
      };
    }

    // Increment the counter synchronously so async races cannot trigger a second auto-renewal
    record.autoAttemptCount += 1;

    const promise = executeRefresh(record, { isPoster, isManual: false }).finally(
      () => {
        if (record.inFlight === promise) {
          record.inFlight = null;
        }
      },
    );
    record.inFlight = promise;
    return promise;
  }

  async function manualRetry(mediaIdOrKey, { isPoster = false } = {}) {
    if (destroyed) {
      return {
        ok: false,
        state: MEDIA_STATES.ERROR,
        refreshed: false,
        retryExhausted: true,
      };
    }

    const record = getRecord(mediaIdOrKey);
    if (!record) {
      return {
        ok: false,
        state: MEDIA_STATES.ERROR,
        refreshed: false,
        retryExhausted: true,
      };
    }

    if (record.inFlight) {
      return record.inFlight;
    }

    if (!record.mediaId || !(record.cid || cid)) {
      // Nothing to refresh against: reload the same URL cache-busted so a
      // transient/expired response is not served again from browser cache.
      const retryUrl = buildMediaRetryUrl(record.streamUrl) || record.streamUrl;
      record.streamUrl = retryUrl;
      record.state = MEDIA_STATES.RETRYING;
      record.retryExhausted = false;
      record.errorMessage = "";
      emitState(record);
      onUrlUpdated?.({
        mediaId: record.mediaId,
        itemKey: record.key,
        streamUrl: retryUrl,
        posterUrl: record.posterUrl,
        refreshed: false,
        isManual: true,
      });
      return {
        ok: true,
        state: record.state,
        refreshed: false,
        retryExhausted: false,
        streamUrl: record.streamUrl,
        posterUrl: record.posterUrl,
      };
    }

    // After a manual retry, cap the auto quota so a still-failing reload never becomes an auto loop
    record.autoAttemptCount = maxAttempts;
    record.retryExhausted = false;

    const promise = executeRefresh(record, { isPoster, isManual: true }).finally(
      () => {
        if (record.inFlight === promise) {
          record.inFlight = null;
        }
      },
    );
    record.inFlight = promise;
    return promise;
  }

  function abortAll() {
    for (const record of records.values()) {
      if (record.abortController && !record.abortController.signal.aborted) {
        try {
          record.abortController.abort();
        } catch {
          // Ignore abort errors
        }
      }
      record.abortController = null;
      record.inFlight = null;
    }
  }

  function destroy() {
    destroyed = true;
    abortAll();
    records.clear();
  }

  return {
    registerItem,
    getState,
    markLoaded,
    handleError,
    manualRetry,
    updateStreamUrl,
    abortAll,
    destroy,
  };
}

function invokeRemixFallback(payload, { draftStore = null, appStore = null } = {}) {
  if (!payload) return;
  const targetCid = payload.sourceCid || "";
  if (draftStore && typeof draftStore.loadDraft === "function" && typeof draftStore.saveAttachments === "function") {
    try {
      const existing = draftStore.loadDraft(targetCid);
      const list = Array.isArray(existing?.attachments) ? [...existing.attachments] : [];
      const existsIdx = list.findIndex(
        (att) =>
          (payload.mediaId && att.mediaId === payload.mediaId) ||
          (payload.streamUrl && att.streamUrl === payload.streamUrl),
      );
      if (existsIdx >= 0) {
        list[existsIdx] = payload;
      } else {
        list.push(payload);
      }
      draftStore.saveAttachments(targetCid, list);
    } catch {
      // Ignore temporary-chat or storage-restricted fallback errors
    }
  }
  if (appStore && typeof appStore.setView === "function") {
    try {
      appStore.setView("images", {
        referenceImage: payload,
        mediaToken: payload.mediaToken,
        mediaId: payload.mediaId,
        sourceCid: targetCid,
      });
    } catch {
      // Ignore view-switch errors
    }
  }
}

export function dispatchLightboxOpen({
  lightbox = null,
  onOpenLightbox = null,
  items = [],
  initialIndex = 0,
  cid = "",
  onRemixImage = null,
  onJumpToChat = null,
  onMediaUpdated = null,
}) {
  const safeItems = Array.isArray(items) ? items : [];
  if (safeItems.length === 0) return null;
  const clampedIdx = clamp(Math.floor(Number(initialIndex) || 0), 0, safeItems.length - 1);

  if (typeof onOpenLightbox === "function") {
    return onOpenLightbox({
      items: safeItems,
      initialIndex: clampedIdx,
      item: safeItems[clampedIdx],
      cid,
      onRemixImage,
      onJumpToChat,
      onMediaUpdated,
    });
  }

  const targetLb = lightbox || defaultLightboxProvider;
  if (targetLb && typeof targetLb.open === "function") {
    return targetLb.open({
      items: safeItems,
      initialIndex: clampedIdx,
      cid,
      onRemixImage,
      onJumpToChat,
      onMediaUpdated,
    });
  }

  // Lazily load the default lightbox singleton on demand, avoiding static circular dependencies
  import("./lightbox.js")
    .then((mod) => {
      if (mod?.lightbox && typeof mod.lightbox.open === "function") {
        registerDefaultLightbox(mod.lightbox);
        mod.lightbox.open({
          items: safeItems,
          initialIndex: clampedIdx,
          cid,
          onRemixImage,
          onJumpToChat,
          onMediaUpdated,
        });
      }
    })
    .catch(() => {
      // Ignore lazy-load errors in non-browser environments
    });
  return null;
}

function createActionButton(doc, { className, iconSvg, label, title = label, onClick }) {
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.setAttribute("aria-label", label);
  btn.setAttribute("title", title);
  if (iconSvg) {
    const iconSpan = doc.createElement("span");
    iconSpan.className = "gem-mg-btn-icon";
    setIconHtml(iconSpan, iconSvg);
    btn.appendChild(iconSpan);
  }
  const textSpan = doc.createElement("span");
  textSpan.className = "gem-mg-btn-label";
  textSpan.textContent = label;
  btn.appendChild(textSpan);
  if (typeof onClick === "function") {
    btn.addEventListener("click", onClick);
  }
  return btn;
}

/**
 * Download a media item through the recovery chain (browser cache ->
 * fetchMediaWithRecovery with descriptor -> Android bridge / blob anchor)
 * instead of a raw <a href="...?download=1">, which saves a JSON 410 body
 * when the token/upstream expired and does not save at all in Android
 * WebView.
 */
export async function downloadMediaItem(item, {
  cid = "",
  apiClient = defaultApiClient,
  doc = globalThis.document ?? null,
  win = globalThis.window ?? null,
  onUrlUpdated = null,
} = {}) {
  const normalized = normalizeMediaItem(item) || item;
  if (!normalized?.streamUrl || !isSafeMediaStreamUrl(normalized.streamUrl)) return false;
  const effectiveCid = String(cid || normalized.cid || "").trim();
  const fetchBlob = async () => {
    const fetched = await apiClient.fetchMediaWithRecovery({
      url: buildMediaDirectDownloadUrl(normalized.streamUrl) || normalized.streamUrl,
      cid: effectiveCid,
      mediaId: normalized.mediaId,
      descriptor: buildMediaDescriptor(normalized),
      refreshOnForbidden: true,
      onRefreshing: () => {},
    });
    if (fetched?.url && fetched.url !== normalized.streamUrl) {
      onUrlUpdated?.({ mediaId: normalized.mediaId, streamUrl: fetched.url, cid: effectiveCid });
    }
    return fetched.response.blob();
  };
  let blob = null;
  try {
    const resolved = await resolveMediaBlob({
      cid: effectiveCid,
      mediaId: normalized.mediaId,
      slotKind: normalized.slotKind || (normalized.isUserAttachment ? "userAttachment" : "media"),
      assetId: normalized.assetId || "",
      streamUrl: normalized.streamUrl,
      fetchBlob,
    });
    blob = resolved?.blob || null;
  } catch {
    blob = await fetchBlob().catch(() => null);
  }
  if (!blob) return false;
  const filename =
    normalized.filename || normalized.name ||
    (normalized.mediaId ? `${normalized.mediaId}` : "gemini-media");
  const bridge = win?.AndroidDownloadBridge || win?.__geminiAndroidDownload || null;
  if (bridge && typeof bridge.saveBase64FileAsync === "function") {
    const buf = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < buf.length; i += 0x8000) {
      binary += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    }
    await bridge.saveBase64FileAsync(
      filename,
      blob.type || normalized.mimeType || "application/octet-stream",
      (win?.btoa || globalThis.btoa)(binary)
    );
    return true;
  }
  if (!doc?.body) return false;
  const blobUrl = trackBlobUrl(blob);
  const a = doc.createElement("a");
  a.href = blobUrl;
  a.download = filename;
  doc.body.appendChild(a);
  a.click();
  a.remove?.();
  return true;
}

function createDownloadAnchor(doc, { className, iconSvg, label, href, filename = "", onDownload = null }) {
  const link = doc.createElement("a");
  link.className = className;
  link.href = href || "#";
  link.setAttribute("download", filename || "");
  link.setAttribute("rel", "noopener noreferrer");
  link.setAttribute("aria-label", label);
  link.setAttribute("title", label);
  if (iconSvg) {
    const iconSpan = doc.createElement("span");
    iconSpan.className = "gem-mg-btn-icon";
    setIconHtml(iconSpan, iconSvg);
    link.appendChild(iconSpan);
  }
  const textSpan = doc.createElement("span");
  textSpan.className = "gem-mg-btn-label";
  textSpan.textContent = label;
  link.appendChild(textSpan);
  link.addEventListener("click", (ev) => {
    ev.stopPropagation?.();
    if (typeof onDownload === "function") {
      // Recovery-chain download; the href stays as a no-JS/right-click
      // fallback but a plain click never saves an expired-token error body.
      ev.preventDefault?.();
      void onDownload();
      return;
    }
    if (!href) {
      ev.preventDefault?.();
    }
  });
  return link;
}

export function createMediaGallery({
  items = [],
  cid = "",
  layoutMode = "adaptive",
  doc = globalThis.document ?? null,
  apiClient = defaultApiClient,
  overlayManager = defaultOverlayManager,
  lightbox = null,
  appStore = null,
  draftStore = null,
  onOpenLightbox = null,
  onRemixImage = null,
  onJumpToChat = null,
  onMediaUpdated = null,
  copyDeps = null,
} = {}) {
  let destroyed = false;
  let normalizedItems = [];
  let imageItems = [];
  let videoItems = [];
  let audioItems = [];
  let currentLayout = computeImageGridLayout([]);

  const tileDomMap = new Map();
  const mediaElements = new Set();
  const activeCopyLocks = new Set();
  const activeCopyControllers = new Set();

  const rootEl =
    doc && typeof doc.createElement === "function" ? doc.createElement("div") : null;
  if (rootEl) {
    rootEl.className = "gem-mg-root";
    rootEl.setAttribute("data-layout-mode", String(layoutMode || "adaptive"));
  }

  function findItemByIdOrKey(idOrKey) {
    const target = String(idOrKey ?? "").trim();
    if (!target) return null;
    return (
      normalizedItems.find(
        (it) => it.mediaId === target || it.itemKey === target,
      ) || null
    );
  }

  function applyDomState(itemKey, snapshot) {
    const refs = tileDomMap.get(itemKey);
    if (!refs) return;
    if (refs.cardEl) {
      refs.cardEl.setAttribute("data-media-state", snapshot.state);
    }
    if (refs.refreshBadgeEl) {
      refs.refreshBadgeEl.hidden = snapshot.state !== MEDIA_STATES.REFRESHING;
    }
    if (refs.errorOverlayEl) {
      refs.errorOverlayEl.hidden = snapshot.state !== MEDIA_STATES.ERROR;
    }
    if (refs.retryTextEl && snapshot.errorMessage) {
      refs.retryTextEl.textContent = snapshot.errorMessage;
    }
    if (refs.skeletonEl) {
      refs.skeletonEl.hidden =
        snapshot.state === MEDIA_STATES.LOADED ||
        snapshot.state === MEDIA_STATES.ERROR;
    }
  }

  // Browser-local cache first: a hit renders with zero network requests
  // and no token expiry. Images fetch through fetchMediaWithRecovery on a
  // miss (expired tokens renew silently, then the blob is cached);
  // video/audio keep streaming immediately and cache in the background.
  const galleryBlobUrls = new Set();

  function assignMediaSrc(el, item) {
    if (!el || !item?.streamUrl) return;
    const streaming = item.kind === MEDIA_KINDS.VIDEO || item.kind === MEDIA_KINDS.AUDIO;
    const fetchBlob = async () => {
      const fetched = await apiClient.fetchMediaWithRecovery({
        url: item.streamUrl,
        cid: item.cid || cid,
        mediaId: item.mediaId,
        descriptor: buildMediaDescriptor(item),
        refreshOnForbidden: true,
        onRefreshing: () => {},
      });
      if (fetched?.url && fetched.url !== item.streamUrl) {
        item.streamUrl = fetched.url;
      }
      return fetched.response.blob();
    };
    if (streaming) {
      el.src = item.streamUrl;
      void resolveMediaBlob({
        cid: item.cid || cid,
        mediaId: item.mediaId,
        slotKind: item.slotKind || (item.isUserAttachment ? "userAttachment" : "media"),
        assetId: item.assetId || "",
        streamUrl: item.streamUrl,
        fetchBlob,
      })
        .then(({ blob, fromCache }) => {
          if (destroyed || !blob) return;
          if (fromCache) {
            el.src = trackBlobUrl(blob, { registry: galleryBlobUrls });
            el.load?.();
          }
          const refs = tileDomMap.get(item.itemKey);
          if (refs?.downloadLinkEl) refs.downloadLinkEl.href = trackBlobUrl(blob, { registry: galleryBlobUrls });
        })
        .catch(() => {});
      return;
    }
    void resolveMediaBlob({
      cid: item.cid || cid,
      mediaId: item.mediaId,
      slotKind: item.slotKind || (item.isUserAttachment ? "userAttachment" : "media"),
      assetId: item.assetId || "",
      streamUrl: item.streamUrl,
      fetchBlob,
    })
      .then(({ blob }) => {
        if (destroyed) return;
        if (blob) {
          el.src = trackBlobUrl(blob, { registry: galleryBlobUrls });
          const refs = tileDomMap.get(item.itemKey);
          if (refs?.downloadLinkEl) refs.downloadLinkEl.href = trackBlobUrl(blob, { registry: galleryBlobUrls });
        } else {
          el.src = item.streamUrl;
        }
      })
      .catch(() => {
        // Fetch/renewal failed: fall back to direct src so the existing
        // error/recovery overlay path handles it (retry fetch, not regen).
        if (!destroyed) el.src = item.streamUrl;
      });
  }

  function applyDomUrl(itemKey, item, { reloadElement = false } = {}) {
    const refs = tileDomMap.get(itemKey);
    if (!refs) return;
    const downloadHref = buildMediaDirectDownloadUrl(item.streamUrl);
    if (refs.downloadLinkEl && downloadHref) {
      refs.downloadLinkEl.href = downloadHref;
    }
    if (refs.mediaEl && reloadElement && item.streamUrl) {
      if (item.posterUrl && item.kind === MEDIA_KINDS.VIDEO) {
        refs.mediaEl.poster = item.posterUrl;
      }
      assignMediaSrc(refs.mediaEl, item);
    }
  }

  function syncItemUrls(mediaIdOrKey, { streamUrl = "", posterUrl = "", reloadElement = false } = {}) {
    const item = findItemByIdOrKey(mediaIdOrKey);
    if (!item) return false;
    let changed = false;
    if (streamUrl && isSafeMediaStreamUrl(streamUrl) && streamUrl !== item.streamUrl) {
      item.streamUrl = streamUrl;
      item.mediaToken = extractMediaToken(streamUrl);
      changed = true;
    }
    if (posterUrl && isSafeMediaStreamUrl(posterUrl) && posterUrl !== item.posterUrl) {
      item.posterUrl = posterUrl;
      changed = true;
    }
    if (changed || reloadElement) {
      applyDomUrl(item.itemKey, item, { reloadElement });
    }
    return changed;
  }

  const recovery = createMediaRecoveryController({
    cid,
    apiClient,
    onStateChange: (snapshot) => {
      const item = findItemByIdOrKey(snapshot.mediaId || snapshot.itemKey);
      if (!item) return;
      applyDomState(item.itemKey, snapshot);
    },
    onUrlUpdated: ({ mediaId, itemKey, streamUrl, posterUrl, refreshed }) => {
      const item = findItemByIdOrKey(mediaId || itemKey);
      if (!item) return;
      syncItemUrls(item.itemKey, {
        streamUrl,
        posterUrl,
        reloadElement: true,
      });
      if (refreshed) {
        onMediaUpdated?.({
          mediaId: item.mediaId,
          streamUrl: item.streamUrl,
          posterUrl: item.posterUrl,
          cid: item.cid || cid,
        });
      }
    },
    onRefreshing: () => {
      overlayManager?.toast?.(UI_COPY.feedback.mediaRefreshing, { type: "info" });
    },
  });

  function applyDynamicImageLayoutVariables() {
    if (!rootEl || imageItems.length === 0) return;
    currentLayout = computeImageGridLayout(imageItems);
    const gridEl = rootEl.querySelector?.(".gem-mg-image-grid");
    if (gridEl) {
      gridEl.setAttribute("data-layout-variant", currentLayout.variant);
      gridEl.style?.setProperty?.("--media-max-width", `${currentLayout.maxWidthPx}px`);
    }
    for (const row of currentLayout.rows) {
      for (const layoutItem of row.items) {
        const imgItem = imageItems[layoutItem.index];
        if (!imgItem) continue;
        const refs = tileDomMap.get(imgItem.itemKey);
        if (refs?.cardEl?.style?.setProperty) {
          refs.cardEl.style.setProperty("--media-flex-grow", String(layoutItem.flexGrow));
          refs.cardEl.style.setProperty(
            "--media-aspect-ratio",
            layoutItem.cssAspectRatio,
          );
        }
      }
    }
  }

  function handleRemix(mediaIdOrKey) {
    const item = findItemByIdOrKey(mediaIdOrKey);
    if (!item || item.kind !== MEDIA_KINDS.IMAGE) return null;
    const payload = buildRemixReferencePayload(item, { cid: item.cid || cid });
    if (!payload) return null;
    if (typeof onRemixImage === "function") {
      onRemixImage(payload, item);
    } else {
      invokeRemixFallback(payload, { draftStore, appStore });
    }
    return payload;
  }

  async function copyItem(mediaIdOrKey) {
    if (destroyed) return { ok: false, reason: "destroyed" };
    const item = findItemByIdOrKey(mediaIdOrKey);
    if (!item || item.kind !== MEDIA_KINDS.IMAGE) {
      return { ok: false, reason: "not_found" };
    }
    if (activeCopyLocks.has(item.itemKey)) {
      return { ok: false, reason: "in_progress" };
    }

    activeCopyLocks.add(item.itemKey);
    const controller = new AbortController();
    activeCopyControllers.add(controller);
    const refs = tileDomMap.get(item.itemKey);
    if (refs?.copyBtnEl) {
      refs.copyBtnEl.disabled = true;
      refs.copyBtnEl.setAttribute("data-copying", "true");
    }

    try {
      return await copyImageAsPngToClipboard(item, {
        cid: item.cid || cid,
        apiClient,
        overlayManager,
        doc,
        signal: controller.signal,
        ...(copyDeps || {}),
        onUrlUpdated: ({ mediaId, streamUrl }) => {
          recovery.updateStreamUrl(mediaId || item.itemKey, { streamUrl });
          syncItemUrls(item.itemKey, { streamUrl, reloadElement: false });
          onMediaUpdated?.({
            mediaId: item.mediaId,
            streamUrl,
            cid: item.cid || cid,
          });
        },
      });
    } finally {
      activeCopyLocks.delete(item.itemKey);
      activeCopyControllers.delete(controller);
      if (refs?.copyBtnEl) {
        refs.copyBtnEl.disabled = false;
        refs.copyBtnEl.removeAttribute?.("data-copying");
      }
    }
  }

  function openItemInLightbox(mediaIdOrIndex) {
    if (destroyed) return null;
    const pool = imageItems.length > 0 ? imageItems : normalizedItems;
    if (pool.length === 0) return null;

    let targetIndex = 0;
    let targetPool = pool;

    if (typeof mediaIdOrIndex === "number" && Number.isFinite(mediaIdOrIndex)) {
      targetIndex = clamp(Math.floor(mediaIdOrIndex), 0, pool.length - 1);
    } else {
      const targetStr = String(mediaIdOrIndex ?? "").trim();
      const imgIdx = imageItems.findIndex(
        (it) => it.mediaId === targetStr || it.itemKey === targetStr,
      );
      if (imgIdx >= 0) {
        targetPool = imageItems;
        targetIndex = imgIdx;
      } else {
        const anyIdx = normalizedItems.findIndex(
          (it) => it.mediaId === targetStr || it.itemKey === targetStr,
        );
        if (anyIdx < 0) return null;
        targetPool = normalizedItems;
        targetIndex = anyIdx;
      }
    }

    return dispatchLightboxOpen({
      lightbox,
      onOpenLightbox,
      items: targetPool.map((it) => ({ ...it })),
      initialIndex: targetIndex,
      cid,
      onRemixImage: onRemixImage
        ? (payload, item) => onRemixImage(payload, item)
        : (payload) => invokeRemixFallback(payload, { draftStore, appStore }),
      onJumpToChat,
      onMediaUpdated: ({ mediaId, streamUrl, posterUrl }) => {
        if (mediaId) {
          recovery.updateStreamUrl(mediaId, { streamUrl, posterUrl });
          syncItemUrls(mediaId, { streamUrl, posterUrl, reloadElement: true });
        }
        onMediaUpdated?.({ mediaId, streamUrl, posterUrl, cid });
      },
    });
  }

  function buildErrorAndRefreshingNodes(itemKey, item = null) {
    const refreshBadgeEl = doc.createElement("div");
    refreshBadgeEl.className = "gem-mg-refreshing-badge";
    refreshBadgeEl.hidden = true;
    const spinSpan = doc.createElement("span");
    spinSpan.className = "gem-mg-spin-icon";
    setIconHtml(spinSpan, Icons.spinnerRing);
    const refreshLabel = doc.createElement("span");
    refreshLabel.textContent = UI_COPY.feedback.mediaRefreshing;
    refreshBadgeEl.appendChild(spinSpan);
    refreshBadgeEl.appendChild(refreshLabel);

    const errorOverlayEl = doc.createElement("div");
    errorOverlayEl.className = "gem-mg-error-overlay";
    errorOverlayEl.hidden = true;
    errorOverlayEl.setAttribute("role", "alert");
    errorOverlayEl.setAttribute("data-media-error-overlay", "true");
    const retryBtn = doc.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "gem-mg-retry-btn";
    const retryIcon = doc.createElement("span");
    retryIcon.className = "gem-mg-btn-icon";
    setIconHtml(retryIcon, GALLERY_ICONS.retry);
    const retryTextEl = doc.createElement("span");
    retryTextEl.textContent = UI_COPY.feedback.mediaLoadFailed;
    retryBtn.appendChild(retryIcon);
    retryBtn.appendChild(retryTextEl);
    retryBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      void recovery.manualRetry(itemKey);
    });
    errorOverlayEl.appendChild(retryBtn);
    const downloadHref = item ? buildMediaDirectDownloadUrl(item.streamUrl) : "";
    if (downloadHref) {
      errorOverlayEl.appendChild(
        createDownloadAnchor(doc, {
          className: "gem-mg-retry-btn gem-mg-error-download",
          iconSvg: Icons.download,
          label:
            item.kind === MEDIA_KINDS.VIDEO
              ? UI_COPY.canvasMedia.downloadVideo
              : item.kind === MEDIA_KINDS.AUDIO
                ? UI_COPY.canvasMedia.downloadAudio
                : UI_COPY.canvasMedia.downloadOriginalImage,
          href: downloadHref,
          filename: item.filename || "",
          onDownload: () => downloadMediaItem(item, { cid, apiClient, doc }),
        }),
      );
    }

    return { refreshBadgeEl, errorOverlayEl, retryTextEl };
  }

  function renderImageSection() {
    if (!doc || imageItems.length === 0) return null;
    const gridEl = doc.createElement("div");
    gridEl.className = "gem-mg-image-grid";
    gridEl.setAttribute("data-layout-variant", currentLayout.variant);
    gridEl.setAttribute("data-image-count", String(imageItems.length));
    gridEl.style?.setProperty?.("--media-max-width", `${currentLayout.maxWidthPx}px`);
    gridEl.style?.setProperty?.("--media-gap", `${currentLayout.gapPx}px`);

    for (const row of currentLayout.rows) {
      const rowEl = doc.createElement("div");
      rowEl.className = row.isTailPartial
        ? "gem-mg-row gem-mg-row--tail-partial"
        : "gem-mg-row";
      rowEl.setAttribute("data-row-index", String(row.rowIndex));

      for (const layoutItem of row.items) {
        const item = imageItems[layoutItem.index];
        if (!item) continue;

        const tileEl = doc.createElement("figure");
        tileEl.className = "gem-mg-tile";
        tileEl.setAttribute("data-media-id", item.mediaId || item.itemKey);
        tileEl.setAttribute("data-media-kind", MEDIA_KINDS.IMAGE);
        tileEl.setAttribute("data-media-state", recovery.getState(item.itemKey).state);
        tileEl.style?.setProperty?.("--media-flex-grow", String(layoutItem.flexGrow));
        tileEl.style?.setProperty?.("--media-aspect-ratio", layoutItem.cssAspectRatio);

        const frameEl = doc.createElement("div");
        frameEl.className = "gem-mg-tile-frame";

        const skeletonEl = doc.createElement("div");
        skeletonEl.className = "gem-mg-skeleton";
        skeletonEl.setAttribute("aria-hidden", "true");

        const imgEl = doc.createElement("img");
        imgEl.className = "gem-mg-img";
        assignMediaSrc(imgEl, item);
        imgEl.alt = item.alt || UI_COPY.nav.images;
        imgEl.loading = "lazy";
        imgEl.decoding = "async";
        imgEl.addEventListener("load", () => {
          const natW = parsePositiveNumber(imgEl.naturalWidth);
          const natH = parsePositiveNumber(imgEl.naturalHeight);
          if (natW > 0 && natH > 0) {
            const realRatio = clamp(natW / natH, MIN_ASPECT_RATIO, MAX_ASPECT_RATIO);
            const prevRatio = item.numericAspectRatio || 1;
            item.width = natW;
            item.height = natH;
            item.numericAspectRatio = realRatio;
            if (Math.abs(realRatio - prevRatio) / prevRatio > 0.02) {
              applyDynamicImageLayoutVariables();
            }
          }
          recovery.markLoaded(item.itemKey, { naturalWidth: natW, naturalHeight: natH });
        });
        imgEl.addEventListener("error", () => {
          void recovery.handleError(item.itemKey);
        });
        imgEl.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          openItemInLightbox(layoutItem.index);
        });

        const { refreshBadgeEl, errorOverlayEl, retryTextEl } =
          buildErrorAndRefreshingNodes(item.itemKey, item);

        const actionsEl = doc.createElement("div");
        actionsEl.className = "gem-mg-actions";
        actionsEl.setAttribute("role", "toolbar");

        const fullscreenBtn = createActionButton(doc, {
          className: "gem-mg-action-btn gem-mg-action-btn--glass",
          iconSvg: Icons.shareIos || Icons.openInFull,
          label: UI_COPY.canvasMedia.fullscreenView,
          onClick: (ev) => {
            ev.stopPropagation?.();
            openItemInLightbox(layoutItem.index);
          },
        });

        const copyBtnEl = createActionButton(doc, {
          className: "gem-mg-action-btn gem-mg-action-btn--glass",
          iconSvg: Icons.copy,
          label: UI_COPY.canvasMedia.copyImage,
          onClick: (ev) => {
            ev.stopPropagation?.();
            void copyItem(item.itemKey);
          },
        });

        const downloadHref = buildMediaDirectDownloadUrl(item.streamUrl);
        const downloadLinkEl = createDownloadAnchor(doc, {
          className: "gem-mg-action-btn gem-mg-action-btn--glass",
          iconSvg: Icons.download,
          label: UI_COPY.canvasMedia.downloadOriginalImage,
          href: downloadHref,
          filename: item.filename || (item.mediaId ? `${item.mediaId}.png` : "gemini-image.png"),
          onDownload: () => downloadMediaItem(item, { cid, apiClient, doc }),
        });

        const remixBtn = createActionButton(doc, {
          className: "gem-mg-action-btn gem-mg-action-btn--accent gem-mg-action-btn--remix-hidden",
          iconSvg: Icons.sparkleOutline,
          label: UI_COPY.canvasMedia.remixFromImage,
          onClick: (ev) => {
            ev.stopPropagation?.();
            handleRemix(item.itemKey);
          },
        });

        actionsEl.appendChild(fullscreenBtn);
        actionsEl.appendChild(copyBtnEl);
        actionsEl.appendChild(downloadLinkEl);
        actionsEl.appendChild(remixBtn);

        if (typeof onJumpToChat === "function" && (item.cid || cid)) {
          const jumpBtn = createActionButton(doc, {
            className: "gem-mg-action-btn",
            iconSvg: GALLERY_ICONS.jumpChat,
            label: UI_COPY.canvasMedia.jumpToOriginalChat,
            onClick: (ev) => {
              ev.stopPropagation?.();
              onJumpToChat({ cid: item.cid || cid, item });
            },
          });
          actionsEl.appendChild(jumpBtn);
        }

        frameEl.appendChild(skeletonEl);
        frameEl.appendChild(imgEl);
        frameEl.appendChild(refreshBadgeEl);
        frameEl.appendChild(errorOverlayEl);
        frameEl.appendChild(actionsEl);
        tileEl.appendChild(frameEl);
        rowEl.appendChild(tileEl);

        tileDomMap.set(item.itemKey, {
          cardEl: tileEl,
          mediaEl: imgEl,
          skeletonEl,
          refreshBadgeEl,
          errorOverlayEl,
          retryTextEl,
          downloadLinkEl,
          copyBtnEl,
        });
      }

      gridEl.appendChild(rowEl);
    }

    return gridEl;
  }

  function renderVideoSection() {
    if (!doc || videoItems.length === 0) return null;
    const listEl = doc.createElement("div");
    listEl.className = "gem-mg-video-list";

    for (const item of videoItems) {
      const cardEl = doc.createElement("div");
      cardEl.className = "gem-mg-video-card";
      cardEl.setAttribute("data-media-id", item.mediaId || item.itemKey);
      cardEl.setAttribute("data-media-kind", MEDIA_KINDS.VIDEO);
      cardEl.setAttribute("data-media-state", recovery.getState(item.itemKey).state);

      const stageEl = doc.createElement("div");
      stageEl.className = "gem-mg-video-stage";

      const skeletonEl = doc.createElement("div");
      skeletonEl.className = "gem-mg-skeleton";
      skeletonEl.setAttribute("aria-hidden", "true");

      const videoEl = doc.createElement("video");
      videoEl.className = "gem-mg-video";
      videoEl.controls = true;
      videoEl.playsInline = true;
      videoEl.preload = "metadata";
      videoEl.setAttribute("controls", "");
      videoEl.setAttribute("playsinline", "");
      videoEl.setAttribute("preload", "metadata");
      assignMediaSrc(videoEl, item);
      if (item.posterUrl) {
        videoEl.poster = item.posterUrl;
        videoEl.setAttribute("poster", item.posterUrl);
      }
      mediaElements.add(videoEl);

      const onVideoReady = () => {
        recovery.markLoaded(item.itemKey);
      };
      videoEl.addEventListener("loadedmetadata", onVideoReady);
      videoEl.addEventListener("canplay", onVideoReady);
      videoEl.addEventListener("error", () => {
        void recovery.handleError(item.itemKey);
      });

      const { refreshBadgeEl, errorOverlayEl, retryTextEl } =
        buildErrorAndRefreshingNodes(item.itemKey, item);

      stageEl.appendChild(skeletonEl);
      stageEl.appendChild(videoEl);
      stageEl.appendChild(refreshBadgeEl);
      stageEl.appendChild(errorOverlayEl);

      const footerEl = doc.createElement("div");
      footerEl.className = "gem-mg-media-footer";

      const metaEl = doc.createElement("div");
      metaEl.className = "gem-mg-media-meta";
      const iconEl = doc.createElement("span");
      iconEl.className = "gem-mg-media-icon";
      setIconHtml(iconEl, Icons.video);
      const titleEl = doc.createElement("span");
      titleEl.className = "gem-mg-media-title";
      titleEl.textContent = item.alt || item.filename || UI_COPY.composer.generateVideo;
      metaEl.appendChild(iconEl);
      metaEl.appendChild(titleEl);

      const durationLabel = formatMediaDuration(item.durationSec);
      if (durationLabel) {
        const badgeEl = doc.createElement("span");
        badgeEl.className = "gem-mg-meta-badge";
        badgeEl.textContent = durationLabel;
        metaEl.appendChild(badgeEl);
      }
      const sizeLabel = formatByteSize(item.size);
      if (sizeLabel) {
        const sizeEl = doc.createElement("span");
        sizeEl.className = "gem-mg-meta-badge";
        sizeEl.textContent = sizeLabel;
        metaEl.appendChild(sizeEl);
      }

      const controlsEl = doc.createElement("div");
      controlsEl.className = "gem-mg-media-footer-actions";

      const downloadHref = buildMediaDirectDownloadUrl(item.streamUrl);
      const downloadLinkEl = createDownloadAnchor(doc, {
        className: "gem-mg-download-btn",
        iconSvg: Icons.download,
        label: UI_COPY.canvasMedia.downloadVideo,
        href: downloadHref,
        filename: item.filename || (item.mediaId ? `${item.mediaId}.mp4` : "gemini-video.mp4"),
        onDownload: () => downloadMediaItem(item, { cid, apiClient, doc }),
      });
      controlsEl.appendChild(downloadLinkEl);

      if (typeof onJumpToChat === "function" && (item.cid || cid)) {
        const jumpBtn = createActionButton(doc, {
          className: "gem-mg-download-btn",
          iconSvg: GALLERY_ICONS.jumpChat,
          label: UI_COPY.canvasMedia.jumpToOriginalChat,
          onClick: (ev) => {
            ev.stopPropagation?.();
            onJumpToChat({ cid: item.cid || cid, item });
          },
        });
        controlsEl.appendChild(jumpBtn);
      }

      footerEl.appendChild(metaEl);
      footerEl.appendChild(controlsEl);
      cardEl.appendChild(stageEl);
      cardEl.appendChild(footerEl);
      listEl.appendChild(cardEl);

      tileDomMap.set(item.itemKey, {
        cardEl,
        mediaEl: videoEl,
        skeletonEl,
        refreshBadgeEl,
        errorOverlayEl,
        retryTextEl,
        downloadLinkEl,
      });
    }

    return listEl;
  }

  function renderAudioSection() {
    if (!doc || audioItems.length === 0) return null;
    const listEl = doc.createElement("div");
    listEl.className = "gem-mg-audio-list";

    for (const item of audioItems) {
      const cardEl = doc.createElement("div");
      cardEl.className = "gem-mg-audio-card";
      cardEl.setAttribute("data-media-id", item.mediaId || item.itemKey);
      cardEl.setAttribute("data-media-kind", MEDIA_KINDS.AUDIO);
      cardEl.setAttribute("data-media-state", recovery.getState(item.itemKey).state);

      const headerEl = doc.createElement("div");
      headerEl.className = "gem-mg-audio-header";

      const metaEl = doc.createElement("div");
      metaEl.className = "gem-mg-media-meta";
      const iconEl = doc.createElement("span");
      iconEl.className = "gem-mg-media-icon gem-mg-media-icon--audio";
      setIconHtml(iconEl, Icons.music);
      const titleEl = doc.createElement("span");
      titleEl.className = "gem-mg-media-title";
      titleEl.textContent = item.alt || item.filename || UI_COPY.composer.generateMusic;
      metaEl.appendChild(iconEl);
      metaEl.appendChild(titleEl);

      const durationLabel = formatMediaDuration(item.durationSec);
      if (durationLabel) {
        const badgeEl = doc.createElement("span");
        badgeEl.className = "gem-mg-meta-badge";
        badgeEl.textContent = durationLabel;
        metaEl.appendChild(badgeEl);
      }
      const sizeLabel = formatByteSize(item.size);
      if (sizeLabel) {
        const sizeEl = doc.createElement("span");
        sizeEl.className = "gem-mg-meta-badge";
        sizeEl.textContent = sizeLabel;
        metaEl.appendChild(sizeEl);
      }

      const controlsEl = doc.createElement("div");
      controlsEl.className = "gem-mg-media-footer-actions";
      const downloadHref = buildMediaDirectDownloadUrl(item.streamUrl);
      const downloadLinkEl = createDownloadAnchor(doc, {
        className: "gem-mg-download-btn",
        iconSvg: Icons.download,
        label: UI_COPY.canvasMedia.downloadAudio,
        href: downloadHref,
        filename: item.filename || (item.mediaId ? `${item.mediaId}.mp3` : "gemini-audio.mp3"),
        onDownload: () => downloadMediaItem(item, { cid, apiClient, doc }),
      });
      controlsEl.appendChild(downloadLinkEl);

      if (typeof onJumpToChat === "function" && (item.cid || cid)) {
        const jumpBtn = createActionButton(doc, {
          className: "gem-mg-download-btn",
          iconSvg: GALLERY_ICONS.jumpChat,
          label: UI_COPY.canvasMedia.jumpToOriginalChat,
          onClick: (ev) => {
            ev.stopPropagation?.();
            onJumpToChat({ cid: item.cid || cid, item });
          },
        });
        controlsEl.appendChild(jumpBtn);
      }

      headerEl.appendChild(metaEl);
      headerEl.appendChild(controlsEl);

      const audioEl = doc.createElement("audio");
      audioEl.className = "gem-mg-audio";
      audioEl.controls = true;
      audioEl.preload = "metadata";
      audioEl.setAttribute("controls", "");
      audioEl.setAttribute("preload", "metadata");
      assignMediaSrc(audioEl, item);
      mediaElements.add(audioEl);

      const onAudioReady = () => {
        recovery.markLoaded(item.itemKey);
      };
      audioEl.addEventListener("loadedmetadata", onAudioReady);
      audioEl.addEventListener("canplay", onAudioReady);
      audioEl.addEventListener("error", () => {
        void recovery.handleError(item.itemKey);
      });

      const { refreshBadgeEl, errorOverlayEl, retryTextEl } =
        buildErrorAndRefreshingNodes(item.itemKey, item);
      errorOverlayEl.classList?.add?.("gem-mg-error-overlay--inline");

      cardEl.appendChild(headerEl);
      cardEl.appendChild(audioEl);
      cardEl.appendChild(refreshBadgeEl);
      cardEl.appendChild(errorOverlayEl);
      listEl.appendChild(cardEl);

      tileDomMap.set(item.itemKey, {
        cardEl,
        mediaEl: audioEl,
        skeletonEl: null,
        refreshBadgeEl,
        errorOverlayEl,
        retryTextEl,
        downloadLinkEl,
      });
    }

    return listEl;
  }

  function releaseMediaElements() {
    for (const el of mediaElements) {
      try {
        el.pause?.();
        el.removeAttribute?.("src");
        el.load?.();
      } catch {
        // Ignore media release errors
      }
    }
    mediaElements.clear();
  }

  function render() {
    if (!rootEl) return;
    releaseMediaElements();
    tileDomMap.clear();
    if ("innerHTML" in rootEl) {
      rootEl.innerHTML = "";
    }

    const imageSection = renderImageSection();
    if (imageSection) rootEl.appendChild(imageSection);

    const videoSection = renderVideoSection();
    if (videoSection) rootEl.appendChild(videoSection);

    const audioSection = renderAudioSection();
    if (audioSection) rootEl.appendChild(audioSection);
  }

  function updateItems(nextItems = []) {
    if (destroyed) return;
    const rawList = Array.isArray(nextItems) ? nextItems : [];
    const nextNormalized = [];
    for (let i = 0; i < rawList.length; i += 1) {
      const norm = normalizeMediaItem(rawList[i], i);
      if (norm) {
        nextNormalized.push(norm);
        recovery.registerItem(norm);
      }
    }
    normalizedItems = nextNormalized;
    imageItems = normalizedItems.filter((it) => it.kind === MEDIA_KINDS.IMAGE);
    videoItems = normalizedItems.filter((it) => it.kind === MEDIA_KINDS.VIDEO);
    audioItems = normalizedItems.filter((it) => it.kind === MEDIA_KINDS.AUDIO);
    currentLayout = computeImageGridLayout(imageItems);
    render();
  }

  function getItems() {
    return normalizedItems.map((it) => ({ ...it }));
  }

  function getLayout() {
    return currentLayout;
  }

  function getItemState(mediaIdOrKey) {
    const item = findItemByIdOrKey(mediaIdOrKey);
    return recovery.getState(item ? item.itemKey : mediaIdOrKey);
  }

  function retryItem(mediaIdOrKey) {
    const item = findItemByIdOrKey(mediaIdOrKey);
    return recovery.manualRetry(item ? item.itemKey : mediaIdOrKey);
  }

  function syncMediaUrl(mediaIdOrKey, urls = {}) {
    const item = findItemByIdOrKey(mediaIdOrKey);
    if (!item) return false;
    recovery.updateStreamUrl(item.itemKey, urls);
    return syncItemUrls(item.itemKey, { ...urls, reloadElement: true });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const ctrl of activeCopyControllers) {
      try {
        ctrl.abort();
      } catch {
        // Ignore abort errors
      }
    }
    activeCopyControllers.clear();
    activeCopyLocks.clear();
    recovery.destroy();
    revokeTrackedBlobUrls(galleryBlobUrls);
    releaseMediaElements();
    tileDomMap.clear();
    if (rootEl && "innerHTML" in rootEl) {
      rootEl.innerHTML = "";
    }
  }

  updateItems(items);

  return {
    element: rootEl,
    updateItems,
    getItems,
    getLayout,
    getItemState,
    retryItem,
    copyItem,
    remixItem: handleRemix,
    openItemInLightbox,
    syncMediaUrl,
    destroy,
  };
}

export function createUserImageThumbnails({
  attachments = [],
  cid = "",
  doc = globalThis.document ?? null,
  apiClient = defaultApiClient,
  overlayManager = defaultOverlayManager,
  lightbox = null,
  onOpenLightbox = null,
  onRemixImage = null,
  onMediaUpdated = null,
  copyDeps = null,
} = {}) {
  let destroyed = false;
  let imageItems = [];
  const thumbDomMap = new Map();

  const rootEl =
    doc && typeof doc.createElement === "function" ? doc.createElement("div") : null;
  if (rootEl) {
    rootEl.className = "gem-user-media-strip";
    rootEl.setAttribute("role", "list");
  }

  function findItem(idOrKey) {
    const target = String(idOrKey ?? "").trim();
    if (!target) return null;
    return (
      imageItems.find((it) => it.mediaId === target || it.itemKey === target) ||
      null
    );
  }

  function applyThumbState(itemKey, snapshot) {
    const refs = thumbDomMap.get(itemKey);
    if (!refs) return;
    if (refs.thumbEl) {
      refs.thumbEl.setAttribute("data-media-state", snapshot.state);
    }
    if (refs.skeletonEl) {
      refs.skeletonEl.hidden =
        snapshot.state === MEDIA_STATES.LOADED ||
        snapshot.state === MEDIA_STATES.ERROR;
    }
    if (refs.errorEl) {
      refs.errorEl.hidden = snapshot.state !== MEDIA_STATES.ERROR;
    }
  }

  const recovery = createMediaRecoveryController({
    cid,
    apiClient,
    onStateChange: (snapshot) => {
      const item = findItem(snapshot.mediaId || snapshot.itemKey);
      if (!item) return;
      applyThumbState(item.itemKey, snapshot);
    },
    onUrlUpdated: ({ mediaId, itemKey, streamUrl, refreshed }) => {
      const item = findItem(mediaId || itemKey);
      if (!item) return;
      if (streamUrl && isSafeMediaStreamUrl(streamUrl)) {
        item.streamUrl = streamUrl;
        item.mediaToken = extractMediaToken(streamUrl);
        const refs = thumbDomMap.get(item.itemKey);
        if (refs?.imgEl) {
          refs.imgEl.src = streamUrl;
        }
      }
      if (refreshed) {
        onMediaUpdated?.({
          mediaId: item.mediaId,
          streamUrl: item.streamUrl,
          cid: item.cid || cid,
        });
      }
    },
    onRefreshing: () => {
      overlayManager?.toast?.(UI_COPY.feedback.mediaRefreshing, { type: "info" });
    },
  });

  function openItemInLightbox(mediaIdOrIndex) {
    if (destroyed || imageItems.length === 0) return null;
    let targetIndex = 0;
    if (typeof mediaIdOrIndex === "number" && Number.isFinite(mediaIdOrIndex)) {
      targetIndex = clamp(Math.floor(mediaIdOrIndex), 0, imageItems.length - 1);
    } else {
      const targetStr = String(mediaIdOrIndex ?? "").trim();
      const idx = imageItems.findIndex(
        (it) => it.mediaId === targetStr || it.itemKey === targetStr,
      );
      if (idx < 0) return null;
      targetIndex = idx;
    }

    return dispatchLightboxOpen({
      lightbox,
      onOpenLightbox,
      items: imageItems.map((it) => ({ ...it })),
      initialIndex: targetIndex,
      cid,
      onRemixImage,
      onMediaUpdated: ({ mediaId, streamUrl }) => {
        const item = findItem(mediaId);
        if (item && streamUrl && isSafeMediaStreamUrl(streamUrl)) {
          item.streamUrl = streamUrl;
          item.mediaToken = extractMediaToken(streamUrl);
          recovery.updateStreamUrl(item.itemKey, { streamUrl });
          const refs = thumbDomMap.get(item.itemKey);
          if (refs?.imgEl) refs.imgEl.src = streamUrl;
        }
        onMediaUpdated?.({ mediaId, streamUrl, cid });
      },
    });
  }

  function render() {
    if (!rootEl) return;
    thumbDomMap.clear();
    if ("innerHTML" in rootEl) {
      rootEl.innerHTML = "";
    }
    if (imageItems.length === 0) {
      rootEl.hidden = true;
      return;
    }
    rootEl.hidden = false;

    imageItems.forEach((item, index) => {
      const thumbEl = doc.createElement("div");
      thumbEl.className = "gem-user-media-thumb";
      thumbEl.setAttribute("role", "listitem");
      thumbEl.setAttribute("data-media-id", item.mediaId || item.itemKey);
      thumbEl.setAttribute("data-media-state", recovery.getState(item.itemKey).state);

      const skeletonEl = doc.createElement("div");
      skeletonEl.className = "gem-mg-skeleton";
      skeletonEl.setAttribute("aria-hidden", "true");

      const openBtn = doc.createElement("button");
      openBtn.type = "button";
      openBtn.className = "gem-user-media-thumb-btn";
      openBtn.setAttribute(
        "aria-label",
        item.name ? `${UI_COPY.canvasMedia.fullscreenView}: ${item.name}` : UI_COPY.canvasMedia.fullscreenView,
      );
      openBtn.setAttribute("title", item.name || UI_COPY.canvasMedia.fullscreenView);
      openBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        openItemInLightbox(index);
      });

      const imgEl = doc.createElement("img");
      imgEl.className = "gem-user-media-thumb-img";
      // Browser cache -> recovery fetch (descriptor) instead of raw src,
      // so an expired token renews instead of a broken thumbnail.
      void resolveMediaBlob({
        cid: item.cid || cid,
        mediaId: item.mediaId,
        slotKind: item.slotKind || "userAttachment",
        assetId: item.assetId || "",
        streamUrl: item.streamUrl,
        fetchBlob: async () => {
          const fetched = await apiClient.fetchMediaWithRecovery({
            url: item.streamUrl,
            cid: item.cid || cid,
            mediaId: item.mediaId,
            descriptor: buildMediaDescriptor(item),
            refreshOnForbidden: true,
            onRefreshing: () => {},
          });
          if (fetched?.url && fetched.url !== item.streamUrl) item.streamUrl = fetched.url;
          return fetched.response.blob();
        },
      })
        .then(({ blob }) => {
          if (destroyed) return;
          imgEl.src = blob ? trackBlobUrl(blob) : item.streamUrl;
        })
        .catch(() => {
          if (!destroyed) imgEl.src = item.streamUrl;
        });
      imgEl.alt = item.name || item.alt || UI_COPY.composer.uploadImage;
      imgEl.loading = "lazy";
      imgEl.decoding = "async";
      imgEl.addEventListener("load", () => {
        recovery.markLoaded(item.itemKey);
      });
      imgEl.addEventListener("error", () => {
        void recovery.handleError(item.itemKey);
      });

      const zoomBadge = doc.createElement("span");
      zoomBadge.className = "gem-user-media-zoom-badge";
      zoomBadge.setAttribute("aria-hidden", "true");
      setIconHtml(zoomBadge, Icons.openInFull);

      openBtn.appendChild(imgEl);
      openBtn.appendChild(zoomBadge);

      const errorEl = doc.createElement("button");
      errorEl.type = "button";
      errorEl.className = "gem-user-media-retry";
      errorEl.hidden = true;
      errorEl.setAttribute("aria-label", UI_COPY.feedback.mediaLoadFailed);
      errorEl.setAttribute("title", UI_COPY.feedback.mediaLoadFailed);
      const retryIcon = doc.createElement("span");
      setIconHtml(retryIcon, Icons.refresh);
      const retryText = doc.createElement("span");
      retryText.textContent = UI_COPY.feedback.clickToRetry;
      errorEl.appendChild(retryIcon);
      errorEl.appendChild(retryText);
      errorEl.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void recovery.manualRetry(item.itemKey);
      });

      thumbEl.appendChild(skeletonEl);
      thumbEl.appendChild(openBtn);
      thumbEl.appendChild(errorEl);
      rootEl.appendChild(thumbEl);

      thumbDomMap.set(item.itemKey, {
        thumbEl,
        imgEl,
        skeletonEl,
        errorEl,
      });
    });
  }

  function updateAttachments(nextAttachments = []) {
    if (destroyed) return;
    const rawList = Array.isArray(nextAttachments) ? nextAttachments : [];
    const nextImages = [];
    for (let i = 0; i < rawList.length; i += 1) {
      const norm = normalizeUserImageAttachment(rawList[i], i);
      if (norm) {
        nextImages.push(norm);
        recovery.registerItem(norm);
      }
    }
    imageItems = nextImages;
    render();
  }

  function getItems() {
    return imageItems.map((it) => ({ ...it }));
  }

  function getItemState(mediaIdOrKey) {
    const item = findItem(mediaIdOrKey);
    return recovery.getState(item ? item.itemKey : mediaIdOrKey);
  }

  function retryItem(mediaIdOrKey) {
    const item = findItem(mediaIdOrKey);
    return recovery.manualRetry(item ? item.itemKey : mediaIdOrKey);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    recovery.destroy();
    thumbDomMap.clear();
    if (rootEl && "innerHTML" in rootEl) {
      rootEl.innerHTML = "";
    }
  }

  // Keep copyDeps passthrough to the lightbox to avoid unused warnings
  void copyDeps;
  updateAttachments(attachments);

  return {
    element: rootEl,
    updateAttachments,
    getItems,
    getItemState,
    retryItem,
    openItemInLightbox,
    destroy,
  };
}
