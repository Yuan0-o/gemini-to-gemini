/**
 * Streaming-upload composer, dual-mode switching, three-row image creation mode, and tool/model menus (M11 Frontend-Composer).
 * - Strictly pure streaming binary upload (via M07 apiClient.uploadFileStream -> POST /api/gemini/upload/stream),
 *   with no in-memory transcoding or external relay dependency.
 * - Cancelling a single upload immediately calls DELETE /api/gemini/upload/:uploadId and removes only that attachment,
 *   fully preserving the typed text and other finished attachments; single-file failures retry independently (fresh uploadId).
 * - Two-way sync with the M07 draft-store (temporary chats are never persisted); submitting clears only the input draft and keeps unsynced canvas edits.
 * - All popup menus are managed solely by the M07 overlay-manager; no global keyboard/leave interception or native dialogs.
 */

import { UI_COPY, formatQueueWaiting, formatUploadProgress } from "../core/ui-copy.js";
import {
  CHAT_MODES,
  SUPPORTED_TOOLS,
  THINKING_LEVELS,
  appStore,
  effectiveTierFromState,
  normalizeThinkingLevel,
} from "../core/app-store.js";
import { draftStore, isTemporaryChatId } from "../core/draft-store.js";
import { OVERLAY_TYPES, overlayManager } from "../core/overlay-manager.js";
import {
  MAX_UPLOAD_BYTES,
  apiClient,
  generateRequestId,
  generateUploadId,
  translateError,
} from "../core/api-client.js";
import { Icons } from "../icons.js";
import { openAttachmentPreview } from "./attachment-preview.js";
import { resolveRecognitionLanguage } from "../core/speech.js";
import {
  allowedModelIdsForTier,
  coerceModelForTier,
  coerceTaskModel,
  normalizeAccountTier,
  normalizeModelId,
} from "../core/model-tier.js";
import {
  createImeEnterGuard,
  isMobileTouchInputEnv,
  shouldSubmitOnEnterKeydown,
} from "../core/input-env.js";

export { createImeEnterGuard, isMobileTouchInputEnv };

export const COMPOSER_PLUS_OVERLAY_ID = "gem-composer-plus-popover";
export const COMPOSER_MODEL_OVERLAY_ID = "gem-composer-model-popover";
export const COMPOSER_IMAGE_OPT_OVERLAY_ID = "gem-composer-image-opt-popover";

export const ATTACHMENT_STATUS = Object.freeze({
  QUEUED: "queued",
  UPLOADING: "uploading",
  UPLOADED: "uploaded",
  FAILED: "failed",
});

export const COMPOSER_UPLOAD_ACTIONS = Object.freeze([
  Object.freeze({ id: "upload_file", label: UI_COPY.composer.uploadLocalFile, icon: "paperclip" }),
  Object.freeze({ id: "upload_image", label: UI_COPY.composer.uploadImage, icon: "images" }),
  Object.freeze({ id: "take_photo", label: UI_COPY.composer.takePhoto, icon: "camera" }),
  Object.freeze({ id: "import_folder", label: UI_COPY.composer.importCodeFolder, icon: "code" }),
]);

// Truthful attachment stage copy: staged bytes live on our server and are
// pushed into the upstream Gemini composer at send time (the send waits for
// upstream confirmation). Never present staged as already in Gemini.
export function attachmentStageLabel(item) {
  if (!item) return "";
  if (item.status === ATTACHMENT_STATUS.UPLOADING || item.status === ATTACHMENT_STATUS.QUEUED) {
    return item.progressLabel || formatUploadProgress(item.progress);
  }
  if (item.status === ATTACHMENT_STATUS.FAILED) return "Failed";
  const staged = item.uploadStage === "staged" || String(item.uploadPath || "").startsWith("staged://");
  return staged
    ? "Ready to send"
    : "In Gemini";
}

export const COMPOSER_TOOL_ITEMS = Object.freeze([
  Object.freeze({ id: "deep_research", label: UI_COPY.composer.deepResearch, icon: "deepResearch" }),
  Object.freeze({ id: "image_gen", label: UI_COPY.composer.generateImage, icon: "nanoBanana" }),
  Object.freeze({ id: "video_gen", label: UI_COPY.composer.generateVideo, icon: "video" }),
  Object.freeze({ id: "music_gen", label: UI_COPY.composer.generateMusic, icon: "music" }),
  Object.freeze({ id: "guided_learning", label: UI_COPY.composer.guidedLearning, icon: "learning" }),
]);

export const THINKING_LEVEL_OPTIONS = Object.freeze([
  Object.freeze({
    id: THINKING_LEVELS[0],
    label: "Low",
    labelZh: UI_COPY.composer.thinkingLevels.fast,
    subtitle: "Fast and efficient",
  }),
  Object.freeze({
    id: THINKING_LEVELS[1],
    label: "Medium",
    labelZh: UI_COPY.composer.thinkingLevels.balanced,
    subtitle: "Balanced depth",
  }),
  Object.freeze({
    id: THINKING_LEVELS[2],
    label: "High",
    labelZh: UI_COPY.composer.thinkingLevels.deep,
    subtitle: "Extra thorough",
  }),
]);

export const DEFAULT_COMPOSER_MODELS = Object.freeze([
  Object.freeze({
    id: "auto",
    triggerLabel: "Auto",
    title: "Auto",
    subtitle: "Adapts to your needs",
    taskAllowed: false,
  }),
  Object.freeze({
    id: "helium",
    triggerLabel: "Helium",
    title: "Everyday help",
    subtitle: "Helium",
    taskAllowed: true,
  }),
  Object.freeze({
    id: "neon",
    triggerLabel: "Neon",
    title: "Deeper analysis",
    subtitle: "4 Neon",
    taskAllowed: true,
  }),
  Object.freeze({
    id: "carbon",
    triggerLabel: "Carbon",
    title: "Code & complex work",
    subtitle: "4 Carbon",
    taskAllowed: true,
  }),
]);

export function tierFromComposerState(state) {
  return (
    effectiveTierFromState(state) ||
    normalizeAccountTier(
      state?.slotStatus?.accountTier ||
        state?.slotStatus?.googleTier ||
        state?.slotStatus?.health?.accountTier ||
        state?.slotStatus?.health?.googleTier ||
        "",
    )
  );
}

// Pill visibility must not depend on a single status flag: after a
// restart / slot switch the capability flag can read false until the
// upstream scrape lands, while tier (Pro/Ultra) is already known.
// Explicit admin policy "enabled" always shows the entry; explicit
// policy restrictions hide it; send still strict-verifies upstream.
export function taskModeAvailableFromState(state) {
  const policy = String(state?.slotStatus?.taskModePolicy || "").toLowerCase();
  if (policy === "disabled") return false;
  if (policy === "admin_only" && state?.role !== "admin") return false;
  if (policy === "dedicated_only" && state?.slotStatus?.isSharedSlot && state?.role !== "admin") return false;
  if (policy === "enabled") return true;
  if (state?.slotStatus?.taskModeNegative || state?.slotStatus?.health?.taskModeNegative) return false;
  const tier = tierFromComposerState(state);
  if (tier === "free") return false;
  const serverAvail =
    state?.slotStatus?.taskModeAvailable ?? state?.slotStatus?.health?.taskModeAvailable;
  if (serverAvail === true) return true;
  return tier === "pro" || tier === "ultra";
}

// Thinking level is a Chat-only control (server drops it in Task and
// opening the menu flips upstream back to Chat). Free hides it unless
// upstream actually reports levels; an explicitly empty reported list
// hides it for every tier.
export function thinkingVisibleFromState(state) {
  if (state?.mode === "task") return false;
  const reported = state?.slotStatus?.thinkingLevels ?? state?.slotStatus?.health?.thinkingLevels;
  if (Array.isArray(reported)) return reported.length > 0;
  return tierFromComposerState(state) !== "free";
}

export const IMAGE_ASPECT_RATIOS = Object.freeze(["1:1", "9:16", "3:4", "4:3", "16:9"]);

export const IMAGE_OUTPUT_FORMATS = Object.freeze([
  Object.freeze({ id: "image", label: "Still image" }),
  Object.freeze({ id: "gif", label: "Animated (GIF)" }),
]);

export const DEFAULT_IGNORED_FOLDER_SEGMENTS = Object.freeze([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  ".DS_Store",
  "Thumbs.db",
]);

export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const DEFAULT_MAX_FOLDER_FILES = MAX_ATTACHMENTS_PER_MESSAGE;

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|heic|heif|ico)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv|avi|ogv)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a|flac|aac|opus|weba)$/i;
const CODE_EXT_RE =
  /\.(c|cc|cpp|cxx|h|hpp|cs|go|rs|java|kt|kts|scala|py|rb|php|js|mjs|cjs|ts|tsx|jsx|vue|svelte|html|htm|css|scss|less|json|yaml|yml|toml|xml|sql|sh|bash|zsh|ps1|md|markdown|dockerfile|makefile|gradle|ini|env|txt|csv|tsv)$/i;

const MIME_BY_EXT = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".jsx": "text/javascript",
  ".py": "text/x-python",
  ".md": "text/markdown",
  ".html": "text/html",
  ".css": "text/css",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
});

export function classifyAttachmentKind(filename = "", mimeType = "") {
  const mime = String(mimeType ?? "").trim().toLowerCase();
  const name = String(filename ?? "").trim().toLowerCase();
  if (mime.startsWith("image/") || IMAGE_EXT_RE.test(name)) return "image";
  if (mime.startsWith("video/") || VIDEO_EXT_RE.test(name)) return "video";
  if (mime.startsWith("audio/") || AUDIO_EXT_RE.test(name)) return "audio";
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/javascript" ||
    mime === "application/xml" ||
    CODE_EXT_RE.test(name)
  ) {
    return "code";
  }
  return "file";
}

export function formatFileSize(bytes = 0) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${Math.floor(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const fixed = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
  return `${fixed.replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1")} ${units[idx]}`;
}

function inferMimeType(filename, rawMime) {
  const cleanMime = String(rawMime ?? "").trim();
  if (cleanMime) return cleanMime;
  const lower = String(filename ?? "").trim().toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx >= 0) {
    const ext = lower.slice(dotIdx);
    if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  }
  return "application/octet-stream";
}

function inferBinaryFileSize(file) {
  if (!file || typeof file !== "object") return 0;
  if (Number.isSafeInteger(file.size) && file.size >= 0) return file.size;
  if (Number.isSafeInteger(file.byteLength) && file.byteLength >= 0) return file.byteLength;
  if (Number.isSafeInteger(file.length) && file.length >= 0) return file.length;
  return 0;
}

function sanitizeRelativePath(rawPath, fallbackName = "file") {
  const normalized = String(rawPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  const parts = normalized
    .split("/")
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== "." && seg !== "..");
  if (parts.length > 0) return parts.join("/");
  const cleanFallback = String(fallbackName ?? "file")
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .pop();
  return cleanFallback || "file";
}

export function flattenCodeFolderFiles(
  fileList,
  {
    maxFiles = DEFAULT_MAX_FOLDER_FILES,
    ignoredSegments = DEFAULT_IGNORED_FOLDER_SEGMENTS,
  } = {},
) {
  const rawList = Array.isArray(fileList)
    ? fileList
    : fileList && typeof fileList[Symbol.iterator] === "function"
      ? Array.from(fileList)
      : fileList && typeof fileList.length === "number"
        ? Array.from(fileList)
        : [];

  const ignoredSet = new Set(
    (Array.isArray(ignoredSegments) ? ignoredSegments : DEFAULT_IGNORED_FOLDER_SEGMENTS).map((s) =>
      String(s ?? "").trim().toLowerCase(),
    ),
  );
  const limit = Number.isFinite(Number(maxFiles)) && Number(maxFiles) > 0
    ? Math.floor(Number(maxFiles))
    : DEFAULT_MAX_FOLDER_FILES;

  const files = [];
  let skippedCount = 0;
  let truncatedCount = 0;

  for (const entry of rawList) {
    if (!entry) continue;
    const isWrapped = entry && typeof entry === "object" && entry.file && typeof entry.file === "object";
    const file = isWrapped ? entry.file : entry;
    const rawRel = isWrapped
      ? (entry.relativePath || file.webkitRelativePath || file.relativePath || file.name || "")
      : (file.webkitRelativePath || file.relativePath || file.name || "");

    const rawSegments = String(rawRel)
      .replace(/\\/g, "/")
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);

    const hasIgnored = rawSegments.some((seg) => ignoredSet.has(seg.toLowerCase()));
    if (hasIgnored) {
      skippedCount += 1;
      continue;
    }

    const relativePath = sanitizeRelativePath(rawRel, file.name || "file");
    if (files.length >= limit) {
      truncatedCount += 1;
      continue;
    }

    const mimeType = inferMimeType(relativePath, file.type || file.mimeType);
    const size = inferBinaryFileSize(file);
    files.push({
      file,
      displayName: relativePath,
      relativePath,
      mimeType,
      size,
    });
  }

  return { files, skippedCount, truncatedCount };
}

function readAllDirectoryEntries(reader) {
  return new Promise((resolve) => {
    const out = [];
    const readBatch = () => {
      try {
        reader.readEntries(
          (entries) => {
            if (!entries || entries.length === 0) {
              resolve(out);
              return;
            }
            for (const entry of entries) out.push(entry);
            readBatch();
          },
          () => resolve(out),
        );
      } catch {
        resolve(out);
      }
    };
    readBatch();
  });
}

async function traverseFileSystemEntry(entry, prefix = "") {
  if (!entry) return [];
  if (entry.isFile && typeof entry.file === "function") {
    return new Promise((resolve) => {
      try {
        entry.file(
          (file) => {
            const rel = prefix ? `${prefix}/${file.name}` : file.name;
            resolve([{ file, relativePath: rel, fromDirectory: Boolean(prefix) }]);
          },
          () => resolve([]),
        );
      } catch {
        resolve([]);
      }
    });
  }
  if (entry.isDirectory && typeof entry.createReader === "function") {
    const dirName = String(entry.name || "").trim();
    const nextPrefix = prefix && dirName ? `${prefix}/${dirName}` : (dirName || prefix);
    const reader = entry.createReader();
    const children = await readAllDirectoryEntries(reader);
    const collected = [];
    for (const child of children) {
      const sub = await traverseFileSystemEntry(child, nextPrefix);
      for (const item of sub) collected.push(item);
    }
    return collected;
  }
  return [];
}

export async function extractDroppedFilesFromDataTransfer(dataTransfer) {
  if (!dataTransfer) return [];
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entryItems = [];
  let hasDirectory = false;

  for (const item of items) {
    if (item && typeof item.webkitGetAsEntry === "function") {
      try {
        const fsEntry = item.webkitGetAsEntry();
        if (fsEntry) {
          if (fsEntry.isDirectory) hasDirectory = true;
          entryItems.push(fsEntry);
        }
      } catch {
        // Ignore invalid entries
      }
    }
  }

  if (entryItems.length > 0 && hasDirectory) {
    const collected = [];
    for (const fsEntry of entryItems) {
      const traversed = await traverseFileSystemEntry(fsEntry, "");
      for (const f of traversed) collected.push(f);
    }
    if (collected.length > 0) return collected;
  }

  const directFiles = dataTransfer.files ? Array.from(dataTransfer.files) : [];
  if (directFiles.length > 0) return directFiles;

  const fallback = [];
  for (const item of items) {
    if (item && item.kind === "file" && typeof item.getAsFile === "function") {
      const file = item.getAsFile();
      if (file) fallback.push(file);
    }
  }
  return fallback;
}

export function toPersistableAttachments(items = []) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.status !== ATTACHMENT_STATUS.UPLOADED) continue;
    const uploadPath = String(item.uploadPath ?? "").trim();
    if (!uploadPath) continue;
    const sizeNum = Number(item.size);
    out.push({
      uploadId: String(item.uploadId ?? "").trim(),
      uploadPath,
      name: String(item.name ?? "").trim(),
      mimeType: String(item.mimeType ?? "application/octet-stream").trim() || "application/octet-stream",
      size: Number.isFinite(sizeNum) && sizeNum >= 0 ? Math.floor(sizeNum) : 0,
      kind: String(item.kind ?? classifyAttachmentKind(item.name, item.mimeType)),
      uploadStage: String(item.uploadStage || (uploadPath.startsWith("staged://") ? "staged" : "google")),
      status: ATTACHMENT_STATUS.UPLOADED,
    });
  }
  return out;
}

function normalizeModelEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id ?? raw.modelId ?? "").trim();
  if (!id) return null;
  const triggerLabel = String(raw.triggerLabel ?? raw.shortName ?? raw.label ?? raw.title ?? id).trim();
  const title = String(raw.title ?? raw.label ?? triggerLabel).trim();
  const subtitle = String(raw.subtitle ?? raw.description ?? "").trim();
  const catalog = DEFAULT_COMPOSER_MODELS.find((m) => m.id === normalizeModelId(id));
  return {
    id,
    triggerLabel,
    title,
    subtitle,
    taskAllowed: catalog ? catalog.taskAllowed : raw.taskAllowed !== false,
  };
}

// Model menu by account tier: Free=[Auto], Plus=[Auto,Helium],
// Pro=[Auto,Helium,Neon], Ultra=[+Carbon]. Unknown tier never Carbon.
export function resolveAvailableModels(models = [], mode = "chat", tier = "") {
  const allowed = new Set(allowedModelIdsForTier(tier));
  const source = Array.isArray(models) && models.length > 0 ? models : DEFAULT_COMPOSER_MODELS;
  const byId = new Map();
  for (const item of source) {
    const clean = normalizeModelEntry(item);
    if (!clean) continue;
    const id = normalizeModelId(clean.id);
    if (!allowed.has(id) || byId.has(id)) continue;
    byId.set(id, { ...clean, id });
  }
  const ordered = [...allowed].map((id) => {
    const catalog = DEFAULT_COMPOSER_MODELS.find((m) => m.id === id);
    const scraped = byId.get(id);
    if (!scraped) return normalizeModelEntry(catalog);
    // Catalog labels win so legacy scraped entries (e.g. Hydrogen) relabel
    // to the current model name (Helium).
    return catalog
      ? { ...scraped, id, triggerLabel: catalog.triggerLabel, title: catalog.title, subtitle: catalog.subtitle, taskAllowed: catalog.taskAllowed }
      : scraped;
  }).filter(Boolean);
  return mode === "task" ? ordered.filter((m) => m.taskAllowed !== false) : ordered;
}

function resolveObjectUrlApi(win) {
  const urlObj = win?.URL ?? globalThis.URL ?? null;
  if (urlObj && typeof urlObj.createObjectURL === "function" && typeof urlObj.revokeObjectURL === "function") {
    return urlObj;
  }
  return null;
}

function tryCreatePreviewUrl(file, kind, win) {
  if (kind !== "image" || !file) return "";
  const urlApi = resolveObjectUrlApi(win);
  if (!urlApi) return "";
  if (typeof Blob !== "undefined" && !(file instanceof Blob)) {
    return "";
  }
  try {
    return urlApi.createObjectURL(file);
  } catch {
    return "";
  }
}

function tryRevokePreviewUrl(url, win) {
  if (!url) return;
  const urlApi = resolveObjectUrlApi(win);
  if (!urlApi) return;
  try {
    urlApi.revokeObjectURL(url);
  } catch {
    // Ignore object URL revocation errors
  }
}

function getToolLabel(toolId) {
  const found = COMPOSER_TOOL_ITEMS.find((t) => t.id === toolId);
  return found ? found.label : toolId;
}

function getToolIcon(toolId) {
  const found = COMPOSER_TOOL_ITEMS.find((t) => t.id === toolId);
  return found ? (Icons[found.icon] || Icons.sparkleOutline) : Icons.sparkleOutline;
}

function getThinkingLabel(level) {
  const norm = normalizeThinkingLevel(level);
  const found = THINKING_LEVEL_OPTIONS.find((item) => item.id === norm);
  return found ? found.label : UI_COPY.composer.thinkingLevels.balanced;
}

function getAttachmentIcon(kind) {
  if (kind === "image") return Icons.images;
  if (kind === "video") return Icons.video;
  if (kind === "audio") return Icons.music;
  if (kind === "code") return Icons.code;
  return Icons.file;
}

function createIconSpan(doc, className, svgMarkup) {
  const el = doc.createElement("span");
  el.className = className;
  el.setAttribute("aria-hidden", "true");
  el.innerHTML = svgMarkup || "";
  return el;
}

function createTextSpan(doc, className, content) {
  const el = doc.createElement("span");
  if (className) el.className = className;
  el.textContent = String(content ?? "");
  return el;
}

function formatOriginResetClock(isoStr) {
  if (!isoStr) return "";
  const ts = Date.parse(isoStr);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function lookupSlotDisplayName(allowedSlots, slotId, fallback) {
  const id = String(slotId || "").trim();
  if (!id || !Array.isArray(allowedSlots)) return fallback;
  const match = allowedSlots.find((s) => {
    const t = String(s?.target || "").trim();
    return t === id || t === `local:${id}`;
  });
  return String(match?.name || "").trim() || fallback;
}

export function resolveCrossSlotComposerMeta(state, { exhaustionCancelled = false } = {}) {
  if (!state || state.isTemporary || !state.cid) {
    return { isCrossSlot: false };
  }
  const activeTarget = String(state.activeSlotTarget || state.user?.slotId || "").trim();
  const originSlotId = String(state.activeConvOriginSlotId || "").trim();
  if (!originSlotId || !activeTarget || originSlotId === activeTarget) {
    return { isCrossSlot: false };
  }
  const allowed = Array.isArray(state.allowedSlots) ? state.allowedSlots : [];
  const originName = lookupSlotDisplayName(allowed, originSlotId, "another workspace");
  const activeName = lookupSlotDisplayName(allowed, activeTarget, "active workspace");
  const originQuota =
    state.activeConvOriginQuota ||
    allowed.find((s) => {
      const t = String(s?.target || "").trim();
      return t === originSlotId || t === `local:${originSlotId}`;
    })?.quota ||
    null;
  const five = originQuota?.fiveHour || null;
  const weekly = originQuota?.weekly || null;
  const fiveExhausted = Boolean(five && (five.exhausted || Number(five.leftPct) <= 0));
  const weeklyExhausted = Boolean(weekly && (weekly.exhausted || Number(weekly.leftPct) <= 0));
  const originExhausted = fiveExhausted || weeklyExhausted;
  const resetIso = weeklyExhausted ? weekly?.resetAt : five?.resetAt || originQuota?.blockedUntil || null;
  const resetClock = formatOriginResetClock(resetIso);
  const leftPct = five && Number.isFinite(Number(five.leftPct)) ? Number(five.leftPct) : null;
  const isTask = String(state.mode || "").toLowerCase() === "task";
  const hasAttachments = Boolean(state.activeConvHasAttachments);
  const requiresExplicitConfirm = isTask || hasAttachments;
  const autoArmed = originExhausted && !requiresExplicitConfirm && !exhaustionCancelled;
  const willMigrate = Boolean(state.migrateNextSend || autoArmed);
  return {
    isCrossSlot: true,
    originSlotId,
    activeTarget,
    originName,
    activeName,
    originExhausted,
    resetClock,
    leftPct,
    isTask,
    hasAttachments,
    requiresExplicitConfirm,
    autoArmed,
    willMigrate,
  };
}

export function createComposer(options = {}) {
  const store = options.store ?? appStore;
  const drafts = options.drafts ?? draftStore;
  const overlays = options.overlays ?? overlayManager;
  const api = options.api ?? apiClient;
  const doc = options.doc !== undefined ? options.doc : (globalThis.document ?? null);
  const win = options.win !== undefined ? options.win : (globalThis.window ?? null);
  const draftDebounceMs =
    Number.isFinite(Number(options.draftDebounceMs)) && Number(options.draftDebounceMs) >= 0
      ? Number(options.draftDebounceMs)
      : 150;
  const maxConcurrentUploads =
    Number.isFinite(Number(options.maxConcurrentUploads)) && Number(options.maxConcurrentUploads) >= 1
      ? Math.floor(Number(options.maxConcurrentUploads))
      : 3;
  const folderSequential = options.folderSequential !== false;
  const maxFolderFiles =
    Number.isFinite(Number(options.maxFolderFiles)) && Number(options.maxFolderFiles) >= 1
      ? Math.floor(Number(options.maxFolderFiles))
      : DEFAULT_MAX_FOLDER_FILES;

  const onSubmit = typeof options.onSubmit === "function" ? options.onSubmit : null;
  const onStop = typeof options.onStop === "function" ? options.onStop : null;
  const onCancelQueue = typeof options.onCancelQueue === "function" ? options.onCancelQueue : null;
  const onModeChange = typeof options.onModeChange === "function" ? options.onModeChange : null;
  const onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : null;
  const isMobileOverride = options.isMobile;

  let containerEl = null;
  let ambientGlowEl = options.ambientGlowEl ?? null;
  let hasMessages = Boolean(options.hasMessages);
  let awaitingConfirmation = Boolean(options.awaitingConfirmation);
  let destroyed = false;

  let itemSeq = 0;
  let text = "";
  let attachments = [];
  function generateUploadBatchId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
      return `batch_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    }
    return `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
  let uploadBatchId = generateUploadBatchId();
  let isDragOver = false;
  let openMenu = null; // null | "plus" | "model" | "aspect" | "format"
  let exhaustionCancelledCid = "";
  let imageOptions = {
    aspectRatio: IMAGE_ASPECT_RATIOS[0],
    format: IMAGE_OUTPUT_FORMATS[0].id,
  };

  const initialStoreState = store.getState();
  let currentCid = String(initialStoreState.cid ?? "").trim();
  let currentIsTemporary = Boolean(initialStoreState.isTemporary);
  let currentTempId = initialStoreState.tempId ? String(initialStoreState.tempId).trim() : null;

  const cancelledItemIds = new Set();
  const activeHandles = new Map();
  let draftTimer = null;
  let popoverBackdropEl = null;
  let popoverEl = null;
  let fileInputEl = null;
  let imageInputEl = null;
  let folderInputEl = null;
  let cameraInputEl = null;
  let textareaEl = null;
  let textareaImeGuard = null;
  let actionBtnEl = null;
  let micBtnEl = null;
  let activeSpeechRec = null;
  let pillEl = null;
  let modelNameEl = null;
  let rootEl = null;
  let dragDepth = 0;
  let submitting = false;

  function nextItemId() {
    itemSeq += 1;
    return `att_${itemSeq}`;
  }

  function isCurrentTemporary() {
    return Boolean(
      currentIsTemporary ||
      isTemporaryChatId(currentCid) ||
      (currentTempId && isTemporaryChatId(currentTempId)),
    );
  }

  function getCurrentRole() {
    return store.getState().role || "user";
  }

  function getEffectiveModel(state = store.getState()) {
    const available = resolveAvailableModels(state.models, state.mode, tierFromComposerState(state));
    const currentId = String(state.model ?? "").trim();
    const matched = available.find((m) => m.id === currentId);
    if (matched) return matched;
    if (state.mode === "task") return available[available.length - 1] || null;
    const autoDefault = available.find((m) => m.id === "auto");
    return autoDefault || available.find((m) => m.id === "neon") || available[0];
  }

  function serializeAttachment(item) {
    return {
      itemId: item.itemId,
      uploadId: item.uploadId,
      uploadPath: item.uploadPath,
      name: item.name,
      relativePath: item.relativePath,
      mimeType: item.mimeType,
      size: item.size,
      kind: item.kind,
      status: item.status,
      progress: item.progress,
      progressLabel: item.progressLabel,
      error: item.error,
      canRetry: item.status === ATTACHMENT_STATUS.FAILED && Boolean(item._fileRef) && item.size <= MAX_UPLOAD_BYTES,
      source: item.source,
      sequential: Boolean(item.sequential),
      previewUrl: item.previewUrl,
      uploadStage: item.uploadStage || "",
    };
  }

  function computeSnapshot() {
    const st = store.getState();
    const effectiveModel = getEffectiveModel(st);
    const tools = Array.isArray(st.tools) ? [...st.tools] : [];
    const isImageMode = tools.includes("image_gen");
    const serialized = attachments.map(serializeAttachment);

    let uploadingCount = 0;
    let failedCount = 0;
    let uploadedCount = 0;
    for (const item of attachments) {
      if (item.status === ATTACHMENT_STATUS.UPLOADING || item.status === ATTACHMENT_STATUS.QUEUED) {
        uploadingCount += 1;
      } else if (item.status === ATTACHMENT_STATUS.FAILED) {
        failedCount += 1;
      } else if (item.status === ATTACHMENT_STATUS.UPLOADED && item.uploadPath) {
        uploadedCount += 1;
      }
    }

    const isStreaming = Boolean(st.activeStream?.active);
    const canSend =
      !isStreaming &&
      uploadingCount === 0 &&
      failedCount === 0 &&
      (text.trim().length > 0 || uploadedCount > 0);

    return Object.freeze({
      text,
      mode: st.mode,
      taskModeAvailable: taskModeAvailableFromState(st),
      model: effectiveModel?.id || st.model || "",
      modelMeta: effectiveModel ? { ...effectiveModel } : null,
      thinkingLevel: normalizeThinkingLevel(st.thinkingLevel),
      thinkingVisible: thinkingVisibleFromState(st),
      modelCount: resolveAvailableModels(st.models, st.mode, tierFromComposerState(st)).length,
      tools,
      isImageMode,
      imageOptions: { ...imageOptions },
      attachments: serialized,
      uploadingCount,
      failedCount,
      uploadedCount,
      isStreaming,
      queueState: st.queueState ? { ...st.queueState } : null,
      openMenu,
      cid: currentCid,
      isTemporary: isCurrentTemporary(),
      tempId: currentTempId,
      hasMessages,
      canSubmit: canSend,
    });
  }

  function notifyStateChange() {
    if (destroyed || !onStateChange) return;
    try {
      onStateChange(computeSnapshot());
    } catch {
      // External listener errors must not interrupt internal component state
    }
  }

  function clearDraftTimer() {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
  }

  function persistDraftImmediate({ cid = currentCid, isTemp = isCurrentTemporary() } = {}) {
    clearDraftTimer();
    if (isTemp) {
      if (currentTempId) drafts.markTemporary(currentTempId);
      if (cid) drafts.markTemporary(cid);
      return;
    }
    drafts.saveDraft(
      cid,
      {
        text,
        attachments: toPersistableAttachments(attachments),
        uploadBatchId,
      },
      { isTemporary: false },
    );
  }

  function scheduleTextDraftSave(immediate = false) {
    clearDraftTimer();
    if (isCurrentTemporary()) {
      if (currentTempId) drafts.markTemporary(currentTempId);
      return;
    }
    const targetCid = currentCid;
    const runSave = () => {
      draftTimer = null;
      if (destroyed || isCurrentTemporary() || targetCid !== currentCid) return;
      drafts.saveInputText(targetCid, text, { isTemporary: false });
    };
    if (immediate || draftDebounceMs <= 0) {
      runSave();
    } else {
      draftTimer = setTimeout(runSave, draftDebounceMs);
      draftTimer.unref?.();
    }
  }

  function persistAttachmentsNow() {
    if (isCurrentTemporary()) {
      if (currentTempId) drafts.markTemporary(currentTempId);
      return;
    }
    drafts.saveDraft(
      currentCid,
      {
        attachments: toPersistableAttachments(attachments),
        uploadBatchId,
      },
      { isTemporary: false },
    );
  }

  function syncAmbientGlow() {
    if (!ambientGlowEl) return;
    const mode = store.getState().mode;
    if (ambientGlowEl.classList && typeof ambientGlowEl.classList.toggle === "function") {
      ambientGlowEl.classList.toggle("chat-active", hasMessages);
    }
    if (typeof ambientGlowEl.setAttribute === "function") {
      ambientGlowEl.setAttribute("data-mode", mode);
    }
  }

  function abortIncompleteUploads() {
    for (const item of attachments) {
      if (item.status === ATTACHMENT_STATUS.UPLOADING || item.status === ATTACHMENT_STATUS.QUEUED) {
        cancelledItemIds.add(item.itemId);
        const handle = activeHandles.get(item.itemId) || item._handle;
        activeHandles.delete(item.itemId);
        item._handle = null;
        if (handle && typeof handle.cancel === "function") {
          Promise.resolve(handle.cancel()).catch(() => {});
        } else if (item._started && typeof api.cancelFileUpload === "function") {
          Promise.resolve(api.cancelFileUpload(item.uploadId)).catch(() => {});
        }
      }
      if (item.previewUrl) {
        tryRevokePreviewUrl(item.previewUrl, win);
        item.previewUrl = "";
      }
      if (typeof item._resolveSettled === "function") {
        const res = item._resolveSettled;
        item._resolveSettled = null;
        res(serializeAttachment(item));
      }
    }
  }

  function restoreFromDraftStore() {
    if (isCurrentTemporary()) {
      if (currentTempId) drafts.markTemporary(currentTempId);
      if (currentCid) drafts.markTemporary(currentCid);
      text = "";
      attachments = [];
      uploadBatchId = generateUploadBatchId();
      return;
    }
    const loaded = drafts.loadDraft(currentCid, { isTemporary: false });
    text = typeof loaded.text === "string" ? loaded.text : "";
    uploadBatchId = loaded.uploadBatchId || generateUploadBatchId();
    attachments = Array.isArray(loaded.attachments)
      ? loaded.attachments
          .filter((meta) => meta && typeof meta === "object" && String(meta.uploadPath ?? "").trim().length > 0)
          .slice(0, MAX_ATTACHMENTS_PER_MESSAGE)
          .map((meta) => ({
            itemId: nextItemId(),
            uploadId: String(meta.uploadId || generateUploadId()),
            uploadPath: String(meta.uploadPath).trim(),
            name: String(meta.name || "Attachment"),
            relativePath: String(meta.name || ""),
            mimeType: String(meta.mimeType || "application/octet-stream"),
            size: Number(meta.size) || 0,
            kind: String(meta.kind || classifyAttachmentKind(meta.name, meta.mimeType)),
            status: ATTACHMENT_STATUS.UPLOADED,
            progress: 100,
            progressLabel: formatUploadProgress(100),
            error: "",
            source: "restored",
            sequential: false,
            previewUrl: "",
            _fileRef: null,
            _handle: null,
            _started: true,
            _resolveSettled: null,
          }))
      : [];
  }

  function updateAttachmentProgressInPlace(item) {
    if (destroyed || !containerEl || !rootEl || !item) return false;
    const candidates = rootEl.querySelectorAll?.(`[data-attachment-id="${item.itemId}"]`) ?? [];
    const capsule =
      Array.from(candidates).find(
        (el) => el && typeof el.getAttribute === "function" && el.getAttribute("data-attachment-status") !== null,
      ) ?? null;
    if (!capsule) return false;
    const statusAttr = capsule.getAttribute("data-attachment-status");
    if (statusAttr !== ATTACHMENT_STATUS.UPLOADING && statusAttr !== ATTACHMENT_STATUS.QUEUED) {
      return false;
    }
    capsule.className = `gem-attach-capsule is-${item.status}`;
    capsule.setAttribute("data-attachment-status", item.status);
    const subEl = capsule.querySelector?.(".gem-attach-sub") ?? null;
    if (subEl) {
      subEl.textContent = item.progressLabel || formatUploadProgress(item.progress);
    }
    const fillEl = capsule.querySelector?.(".gem-attach-progress-fill") ?? null;
    if (fillEl && fillEl.style) {
      fillEl.style.width = `${Math.min(100, Math.max(0, Number(item.progress) || 0))}%`;
    }
    return Boolean(subEl || fillEl);
  }

  function startItemUpload(item) {
    if (destroyed || cancelledItemIds.has(item.itemId)) return;
    if (item.status !== ATTACHMENT_STATUS.QUEUED) return;

    item.status = ATTACHMENT_STATUS.UPLOADING;
    item.progress = 0;
    item.progressLabel = formatUploadProgress(0);
    item.error = "";
    item._started = true;

    const uploadCidSnapshot = currentCid;
    const uploadTempSnapshot = isCurrentTemporary();
    const currentItemUploadId = item.uploadId;

    const handle = api.uploadFileStream(item._fileRef, {
      uploadId: currentItemUploadId,
      batchId: uploadBatchId,
      filename: item.name,
      mimeType: item.mimeType,
      size: item.size,
      role: getCurrentRole(),
      onProgress: (evt) => {
        if (destroyed || cancelledItemIds.has(item.itemId) || item.uploadId !== currentItemUploadId) return;
        const pct = Number.isFinite(Number(evt?.percent))
          ? Math.min(100, Math.max(0, Math.round(evt.percent)))
          : item.progress;
        item.progress = pct;
        item.progressLabel = typeof evt?.label === "string" && evt.label ? evt.label : formatUploadProgress(pct);
        if (!updateAttachmentProgressInPlace(item)) {
          render();
        }
        notifyStateChange();
      },
    });

    item._handle = handle;
    activeHandles.set(item.itemId, handle);
    if (!updateAttachmentProgressInPlace(item)) {
      render();
    }
    notifyStateChange();

    Promise.resolve(handle?.promise)
      .then((res) => {
        if (destroyed || cancelledItemIds.has(item.itemId) || item.uploadId !== currentItemUploadId) return;
        activeHandles.delete(item.itemId);
        item._handle = null;
        item.status = ATTACHMENT_STATUS.UPLOADED;
        item.progress = 100;
        item.progressLabel = formatUploadProgress(100);
        item.uploadPath = String(res?.uploadPath ?? item.uploadPath ?? "").trim();
        item.uploadStage = String(res?.stage || (item.uploadPath.startsWith("staged://") ? "staged" : "google")).trim();
        if (res?.name) item.name = String(res.name);
        if (res?.mimeType) item.mimeType = String(res.mimeType);
        if (Number.isFinite(Number(res?.size)) && Number(res.size) >= 0) {
          item.size = Math.floor(Number(res.size));
        }
        item.error = "";

        if (uploadCidSnapshot === currentCid && uploadTempSnapshot === isCurrentTemporary()) {
          persistAttachmentsNow();
        }
        render();
        notifyStateChange();
        if (typeof item._resolveSettled === "function") {
          const done = item._resolveSettled;
          item._resolveSettled = null;
          done(serializeAttachment(item));
        }
      })
      .catch((err) => {
        if (destroyed || cancelledItemIds.has(item.itemId) || item.uploadId !== currentItemUploadId) return;
        activeHandles.delete(item.itemId);
        item._handle = null;
        if (err && err.cancelled) return;

        const translated = translateError(err, { role: getCurrentRole(), context: "upload" });
        item.status = ATTACHMENT_STATUS.FAILED;
        item.error = translated.message || UI_COPY.feedback.serviceUnavailable;
        item.progressLabel = "";

        render();
        notifyStateChange();
        if (typeof item._resolveSettled === "function") {
          const done = item._resolveSettled;
          item._resolveSettled = null;
          done(serializeAttachment(item));
        }
      })
      .finally(() => {
        if (!destroyed) {
          pumpUploadQueue();
        }
      });
  }

  function pumpUploadQueue() {
    if (destroyed) return;
    let activeTotal = 0;
    let activeSequential = 0;
    for (const item of attachments) {
      if (item.status === ATTACHMENT_STATUS.UPLOADING) {
        activeTotal += 1;
        if (item.sequential) activeSequential += 1;
      }
    }

    for (const item of attachments) {
      if (activeTotal >= maxConcurrentUploads) break;
      if (item.status !== ATTACHMENT_STATUS.QUEUED) continue;
      if (item.sequential && folderSequential && activeSequential >= 1) {
        continue;
      }
      activeTotal += 1;
      if (item.sequential) activeSequential += 1;
      startItemUpload(item);
    }
  }

  function enqueueNormalizedEntries(entries, { source = "picker", sequential = false } = {}) {
    const validEntries = (Array.isArray(entries) ? entries : []).filter((e) => e && e.file);
    const remaining = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - attachments.length);
    if (validEntries.length > remaining) {
      overlays.toast(UI_COPY.composer.maxAttachmentsReached, {
        type: "warning",
        durationMs: 3200,
      });
    }
    const acceptedEntries = validEntries.slice(0, remaining);
    if (acceptedEntries.length === 0) {
      return Promise.resolve([]);
    }
    const promises = [];
    for (const entry of acceptedEntries) {
      const file = entry.file;
      const displayName = String(entry.displayName || file.name || "Untitled file").trim() || "Untitled file";
      const relativePath = String(entry.relativePath || displayName);
      const mimeType = inferMimeType(displayName, entry.mimeType || file.type);
      const size = Number.isFinite(Number(entry.size)) ? Math.floor(Number(entry.size)) : inferBinaryFileSize(file);
      const kind = classifyAttachmentKind(displayName, mimeType);
      const itemId = nextItemId();
      const uploadId = generateUploadId();
      const previewUrl = tryCreatePreviewUrl(file, kind, win);

      if (size > MAX_UPLOAD_BYTES || size === 0) {
        const failedItem = {
          itemId,
          uploadId,
          uploadPath: "",
          name: displayName,
          relativePath,
          mimeType,
          size,
          kind,
          status: ATTACHMENT_STATUS.FAILED,
          progress: 0,
          progressLabel: "",
          error: size === 0 ? "Empty files cannot be attached." : UI_COPY.feedback.unsupportedFile,
          source,
          sequential: Boolean(sequential),
          previewUrl,
          _fileRef: null,
          _handle: null,
          _started: false,
          _resolveSettled: null,
        };
        attachments.push(failedItem);
        promises.push(Promise.resolve(serializeAttachment(failedItem)));
        continue;
      }

      let resolveSettled = null;
      const settledPromise = new Promise((resolve) => {
        resolveSettled = resolve;
      });

      const item = {
        itemId,
        uploadId,
        uploadPath: "",
        name: displayName,
        relativePath,
        mimeType,
        size,
        kind,
        status: ATTACHMENT_STATUS.QUEUED,
        progress: 0,
        progressLabel: formatUploadProgress(0),
        error: "",
        source,
        sequential: Boolean(sequential),
        previewUrl,
        _fileRef: file,
        _handle: null,
        _started: false,
        _resolveSettled: resolveSettled,
      };
      attachments.push(item);
      promises.push(settledPromise);
    }

    render();
    notifyStateChange();
    pumpUploadQueue();
    return Promise.all(promises);
  }

  function enqueueFiles(files, { source = "picker", sequential = false } = {}) {
    const list = Array.isArray(files)
      ? files
      : files && typeof files[Symbol.iterator] === "function"
        ? Array.from(files)
        : files && typeof files.length === "number"
          ? Array.from(files)
          : [];
    const normalized = [];
    for (const raw of list) {
      if (!raw) continue;
      const isWrapped = raw && typeof raw === "object" && raw.file && typeof raw.file === "object";
      const file = isWrapped ? raw.file : raw;
      const rel = isWrapped ? raw.relativePath : (file.webkitRelativePath || file.relativePath || file.name);
      const displayName = sanitizeRelativePath(rel || file.name || "Untitled file", file.name || "Untitled file");
      normalized.push({
        file,
        displayName,
        relativePath: displayName,
        mimeType: inferMimeType(displayName, file.type || file.mimeType),
        size: inferBinaryFileSize(file),
      });
    }
    return enqueueNormalizedEntries(normalized, { source, sequential });
  }

  async function enqueueCodeFolder(fileList) {
    const { files, skippedCount, truncatedCount } = flattenCodeFolderFiles(fileList, {
      maxFiles: maxFolderFiles,
      ignoredSegments: DEFAULT_IGNORED_FOLDER_SEGMENTS,
    });
    const willOverflowInEnqueue = attachments.length + files.length > MAX_ATTACHMENTS_PER_MESSAGE;
    if (truncatedCount > 0 && !willOverflowInEnqueue) {
      overlays.toast(UI_COPY.composer.maxAttachmentsReached, {
        type: "warning",
        durationMs: 3200,
      });
    }
    const enqueued = await enqueueNormalizedEntries(files, {
      source: "folder",
      sequential: folderSequential,
    });
    return {
      enqueued,
      skippedCount,
      truncatedCount,
    };
  }

  async function cancelAttachment(itemId) {
    const key = String(itemId ?? "").trim();
    const idx = attachments.findIndex((a) => a.itemId === key || a.uploadId === key);
    if (idx < 0) {
      return { cancelled: false, itemId: key, uploadId: "" };
    }

    const [item] = attachments.splice(idx, 1);
    cancelledItemIds.add(item.itemId);

    const handle = activeHandles.get(item.itemId) || item._handle;
    activeHandles.delete(item.itemId);
    item._handle = null;

    if (item.previewUrl) {
      tryRevokePreviewUrl(item.previewUrl, win);
      item.previewUrl = "";
    }

    persistAttachmentsNow();
    render();
    notifyStateChange();

    try {
      if (handle && typeof handle.cancel === "function") {
        await handle.cancel();
      } else if (item._started && typeof api.cancelFileUpload === "function") {
        await api.cancelFileUpload(item.uploadId);
      }
    } catch {
      // If the backend already aborted this upload handle, ignore idempotent cleanup errors
    }

    if (typeof item._resolveSettled === "function") {
      const done = item._resolveSettled;
      item._resolveSettled = null;
      done({
        ...serializeAttachment(item),
        cancelled: true,
      });
    }

    pumpUploadQueue();
    return {
      cancelled: true,
      itemId: item.itemId,
      uploadId: item.uploadId,
    };
  }

  function retryAttachment(itemId) {
    const key = String(itemId ?? "").trim();
    const item = attachments.find((a) => a.itemId === key || a.uploadId === key);
    if (!item || item.status !== ATTACHMENT_STATUS.FAILED || !item._fileRef || item.size > MAX_UPLOAD_BYTES) {
      return Promise.resolve(null);
    }

    cancelledItemIds.delete(item.itemId);
    // Must issue a fresh uploadId to avoid a backend 409 UPSTREAM_BUSY conflict
    item.uploadId = generateUploadId();
    item.status = ATTACHMENT_STATUS.QUEUED;
    item.progress = 0;
    item.progressLabel = formatUploadProgress(0);
    item.error = "";
    item._handle = null;
    item._started = false;

    const settledPromise = new Promise((resolve) => {
      item._resolveSettled = resolve;
    });

    render();
    notifyStateChange();
    pumpUploadQueue();
    return settledPromise;
  }

  function removeAttachment(itemId) {
    const key = String(itemId ?? "").trim();
    const idx = attachments.findIndex((a) => a.itemId === key || a.uploadId === key);
    if (idx < 0) return false;

    const item = attachments[idx];
    if (item.status === ATTACHMENT_STATUS.UPLOADING || item.status === ATTACHMENT_STATUS.QUEUED) {
      void cancelAttachment(item.itemId);
      return true;
    }

    attachments.splice(idx, 1);
    // Free the staged server buffer now instead of leaking up to 50MiB
    // of RAM until the 20-minute staging expiry.
    if (item.uploadId && typeof api.cancelFileUpload === "function") {
      Promise.resolve(api.cancelFileUpload(item.uploadId)).catch(() => {});
    }
    if (item.previewUrl) {
      tryRevokePreviewUrl(item.previewUrl, win);
      item.previewUrl = "";
    }
    persistAttachmentsNow();
    render();
    notifyStateChange();
    return true;
  }

  function cleanupPopoverDom() {
    if (popoverEl && typeof popoverEl.remove === "function") {
      popoverEl.remove();
    }
    if (popoverBackdropEl && typeof popoverBackdropEl.remove === "function") {
      popoverBackdropEl.remove();
    }
    popoverEl = null;
    popoverBackdropEl = null;
  }

  function closeAllMenus({ unregisterOverlays = true } = {}) {
    const prev = openMenu;
    openMenu = null;
    cleanupPopoverDom();
    if (unregisterOverlays) {
      overlays.unregister(COMPOSER_PLUS_OVERLAY_ID);
      overlays.unregister(COMPOSER_MODEL_OVERLAY_ID);
      overlays.unregister(COMPOSER_IMAGE_OPT_OVERLAY_ID);
    }
    if (prev !== null) {
      render();
      notifyStateChange();
    }
  }

  function closePlusMenu() {
    if (openMenu === "plus" || overlays.has(COMPOSER_PLUS_OVERLAY_ID)) {
      closeAllMenus({ unregisterOverlays: true });
    }
  }

  function closeModelMenu() {
    if (openMenu === "model" || overlays.has(COMPOSER_MODEL_OVERLAY_ID)) {
      closeAllMenus({ unregisterOverlays: true });
    }
  }

  function closeImageOptionMenu() {
    if (openMenu === "aspect" || openMenu === "format" || overlays.has(COMPOSER_IMAGE_OPT_OVERLAY_ID)) {
      closeAllMenus({ unregisterOverlays: true });
    }
  }

  function triggerHiddenPicker(kind) {
    if (kind === "upload_file" && fileInputEl && typeof fileInputEl.click === "function") {
      fileInputEl.click();
    } else if (kind === "upload_image" && imageInputEl && typeof imageInputEl.click === "function") {
      imageInputEl.click();
    } else if (kind === "take_photo" && cameraInputEl && typeof cameraInputEl.click === "function") {
      cameraInputEl.click();
    } else if (kind === "import_folder" && folderInputEl && typeof folderInputEl.click === "function") {
      folderInputEl.click();
    }
  }

  function positionPopoverNearAnchor(popEl, anchorEl) {
    if (!popEl || !popEl.style) return;
    if (!anchorEl || typeof anchorEl.getBoundingClientRect !== "function") {
      popEl.style.left = "50%";
      popEl.style.bottom = "88px";
      popEl.style.transform = "translateX(-50%)";
      return;
    }
    const rect = anchorEl.getBoundingClientRect();
    const vw = Number(win?.innerWidth) || 1280;
    const vh = Number(win?.innerHeight) || 800;
    const left = Math.max(12, Math.min(vw - 296, rect.left));
    popEl.style.left = `${Math.round(left)}px`;
    if (rect.top < vh * 0.62) {
      const top = Math.max(12, Math.round((rect.bottom || rect.top) + 8));
      popEl.style.top = `${top}px`;
      popEl.style.bottom = "auto";
    } else {
      const bottom = Math.max(16, vh - rect.top + 8);
      popEl.style.bottom = `${Math.round(bottom)}px`;
      popEl.style.top = "auto";
    }
  }

  function mountPopoverContainer(overlayId, anchorEl, buildContentFn) {
    if (!doc || !doc.body || typeof doc.createElement !== "function") {
      overlays.register({
        id: overlayId,
        type: OVERLAY_TYPES.POPOVER,
        closeOnEsc: true,
        closeOnBackdrop: true,
        backdropEl: null,
        onClose: () => {
          openMenu = null;
          cleanupPopoverDom();
          render();
          notifyStateChange();
        },
      });
      return;
    }

    const backdrop = doc.createElement("div");
    backdrop.className = "gem-composer-popover-backdrop";
    backdrop.setAttribute("data-overlay-backdrop", overlayId);
    backdrop.setAttribute("data-overlay-id", overlayId);

    const pop = doc.createElement("div");
    pop.className = "gem-composer-popover";
    pop.setAttribute("role", "menu");
    pop.setAttribute("data-popover-id", overlayId);
    pop.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
    });

    buildContentFn(pop);
    positionPopoverNearAnchor(pop, anchorEl);

    doc.body.appendChild(backdrop);
    doc.body.appendChild(pop);
    popoverBackdropEl = backdrop;
    popoverEl = pop;

    overlays.register({
      id: overlayId,
      type: OVERLAY_TYPES.POPOVER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl: backdrop,
      onClose: () => {
        openMenu = null;
        cleanupPopoverDom();
        render();
        notifyStateChange();
      },
    });
  }

  function openPlusMenu(anchorEl = null) {
    const wasOpen = openMenu === "plus";
    closeAllMenus({ unregisterOverlays: true });
    if (wasOpen) return;

    openMenu = "plus";
    const resolvedAnchor = anchorEl || rootEl?.querySelector?.('[data-composer-action="open-plus"]') || null;
    let moreToolsExpanded = false;

    mountPopoverContainer(COMPOSER_PLUS_OVERLAY_ID, resolvedAnchor, (pop) => {
      pop.classList.add("gem-plus-popover");

      for (const action of COMPOSER_UPLOAD_ACTIONS) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "gem-popover-item";
        btn.setAttribute("data-upload-action", action.id);
        btn.appendChild(createIconSpan(doc, "gem-popover-ico", Icons[action.icon] || Icons.paperclip));
        btn.appendChild(createTextSpan(doc, "gem-popover-label", action.label));
        btn.addEventListener("click", () => {
          closePlusMenu();
          triggerHiddenPicker(action.id);
        });
        pop.appendChild(btn);
      }

      const divider = doc.createElement("div");
      divider.className = "gem-popover-divider";
      pop.appendChild(divider);

      const primaryToolIds = new Set(["image_gen", "video_gen", "music_gen"]);
      const isTaskMode = store.getState().mode === "task";
      const primaryTools = isTaskMode
        ? []
        : COMPOSER_TOOL_ITEMS.filter((t) => primaryToolIds.has(t.id));
      const secondaryTools = COMPOSER_TOOL_ITEMS.filter(
        (t) => !primaryToolIds.has(t.id),
      );
      const activeTools = store.getState().tools;

      const buildToolBtn = (tool) => {
        const isActive = activeTools.includes(tool.id);
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = `gem-popover-item${isActive ? " is-active" : ""}`;
        btn.setAttribute("data-tool-id", tool.id);
        btn.setAttribute("role", "menuitem");
        btn.setAttribute("aria-checked", String(isActive));
        btn.setAttribute("aria-pressed", String(isActive));
        btn.appendChild(createIconSpan(doc, "gem-popover-ico", Icons[tool.icon] || Icons.sparkleOutline));
        btn.appendChild(createTextSpan(doc, "gem-popover-label", tool.label));
        btn.appendChild(createIconSpan(doc, "gem-popover-check", isActive ? Icons.check : ""));
        btn.addEventListener("click", () => {
          toggleTool(tool.id);
          closePlusMenu();
        });
        return btn;
      };

      for (const tool of primaryTools) {
        pop.appendChild(buildToolBtn(tool));
      }

      if (secondaryTools.length > 0) {
        const moreWrap = doc.createElement("div");
        moreWrap.className = "gem-popover-more-tools";
        const moreBtn = doc.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "gem-popover-item gem-popover-more-trigger";
        moreBtn.setAttribute("aria-expanded", "false");
        moreBtn.appendChild(createIconSpan(doc, "gem-popover-ico", Icons.more));
        moreBtn.appendChild(createTextSpan(doc, "gem-popover-label", "More tools"));
        const moreChev = createIconSpan(doc, "gem-popover-check", Icons.chevronRight || Icons.chevronDown);
        moreBtn.appendChild(moreChev);

        const subList = doc.createElement("div");
        subList.className = "gem-popover-subtools";
        subList.hidden = true;
        for (const tool of secondaryTools) {
          subList.appendChild(buildToolBtn(tool));
        }

        moreBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          moreToolsExpanded = !moreToolsExpanded;
          moreBtn.setAttribute("aria-expanded", String(moreToolsExpanded));
          moreBtn.classList.toggle("is-expanded", moreToolsExpanded);
          subList.hidden = !moreToolsExpanded;
        });

        moreWrap.appendChild(moreBtn);
        moreWrap.appendChild(subList);
        pop.appendChild(moreWrap);
      }
    });

    render();
    notifyStateChange();
  }

  function openModelMenu(anchorEl = null) {
    const st0 = store.getState();
    const menuModels = resolveAvailableModels(st0.models, st0.mode, tierFromComposerState(st0));
    if (menuModels.length <= 1 && !thinkingVisibleFromState(st0)) return;
    const wasOpen = openMenu === "model";
    closeAllMenus({ unregisterOverlays: true });
    if (wasOpen) return;

    openMenu = "model";
    const resolvedAnchor = anchorEl || rootEl?.querySelector?.('[data-composer-action="open-model"]') || null;
    let thinkingExpanded = false;

    mountPopoverContainer(COMPOSER_MODEL_OVERLAY_ID, resolvedAnchor, (pop) => {
      pop.classList.add("gem-model-popover-official");
      const st = store.getState();
      const models = resolveAvailableModels(st.models, st.mode, tierFromComposerState(st));
      const activeModel = getEffectiveModel(st);
      const activeThinking = normalizeThinkingLevel(st.thinkingLevel);

      // 1:1 replica of the official model dropdown (no 'Select model' heading, no blue selected background, left checkmarks aligned)
      for (const m of models) {
        const isSelected = activeModel?.id === m.id;
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = `gem-popover-item is-model-item is-official-model-row${isSelected ? " is-selected" : ""}`;
        btn.setAttribute("role", "menuitem");
        btn.setAttribute("data-model-id", m.id);
        btn.setAttribute("aria-checked", String(isSelected));

        btn.appendChild(createIconSpan(doc, "gem-popover-left-check", isSelected ? Icons.check : ""));

        const copyWrap = doc.createElement("span");
        copyWrap.className = "gem-popover-model-copy";
        copyWrap.appendChild(createTextSpan(doc, "gem-popover-label", m.title || m.triggerLabel));
        if (m.subtitle) {
          copyWrap.appendChild(createTextSpan(doc, "gem-popover-sub", m.subtitle));
        }
        btn.appendChild(copyWrap);

        btn.addEventListener("click", () => {
          setModel(m.id);
        });
        pop.appendChild(btn);
      }

      if (!thinkingVisibleFromState(st)) return;
      const divider = doc.createElement("div");
      divider.className = "gem-popover-divider";
      pop.appendChild(divider);

      const tlTrigger = doc.createElement("button");
      tlTrigger.type = "button";
      tlTrigger.className = "gem-popover-item gem-thinking-trigger";
      tlTrigger.setAttribute("aria-expanded", "false");
      tlTrigger.setAttribute("data-thinking-toggle", "true");
      tlTrigger.appendChild(createIconSpan(doc, "gem-popover-left-check", ""));
      tlTrigger.appendChild(createTextSpan(doc, "gem-popover-label", "Thinking level"));
      tlTrigger.appendChild(
        createTextSpan(doc, "gem-thinking-current", getThinkingLabel(activeThinking)),
      );
      const tlCaret = createIconSpan(doc, "gem-thinking-caret", Icons.chevronDown);
      tlTrigger.appendChild(tlCaret);

      const tlList = doc.createElement("div");
      tlList.className = "gem-thinking-submenu";
      tlList.setAttribute("role", "radiogroup");
      tlList.setAttribute("aria-label", UI_COPY.composer.thinkingDepthLabel);
      tlList.hidden = true;

      for (const opt of THINKING_LEVEL_OPTIONS) {
        const isSelected = activeThinking === opt.id;
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = `gem-popover-item is-official-model-row gem-thinking-opt-row${isSelected ? " is-selected" : ""}`;
        btn.setAttribute("role", "menuitem");
        btn.setAttribute("data-thinking-level", opt.id);
        btn.setAttribute("aria-checked", String(isSelected));
        btn.appendChild(createIconSpan(doc, "gem-popover-left-check", isSelected ? Icons.check : ""));
        const copyWrap = doc.createElement("span");
        copyWrap.className = "gem-popover-model-copy";
        copyWrap.appendChild(createTextSpan(doc, "gem-popover-label", opt.label));
        copyWrap.appendChild(createTextSpan(doc, "gem-popover-sub", opt.subtitle));
        btn.appendChild(copyWrap);
        btn.addEventListener("click", () => {
          setThinkingLevel(opt.id);
          closeModelMenu();
        });
        tlList.appendChild(btn);
      }

      tlTrigger.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        thinkingExpanded = !thinkingExpanded;
        tlTrigger.setAttribute("aria-expanded", String(thinkingExpanded));
        tlTrigger.classList.toggle("is-expanded", thinkingExpanded);
        tlList.hidden = !thinkingExpanded;
      });

      pop.appendChild(tlTrigger);

        pop.appendChild(tlList);
    });

    render();
    notifyStateChange();
  }

  function openImageOptionMenu(kind = "aspect", anchorEl = null) {
    const normalizedKind = kind === "format" ? "format" : "aspect";
    const wasOpen = openMenu === normalizedKind;
    closeAllMenus({ unregisterOverlays: true });
    if (wasOpen) return;

    openMenu = normalizedKind;
    const resolvedAnchor =
      anchorEl ||
      rootEl?.querySelector?.(`[data-composer-action="open-image-${normalizedKind}"]`) ||
      null;

    mountPopoverContainer(COMPOSER_IMAGE_OPT_OVERLAY_ID, resolvedAnchor, (pop) => {
      const title = doc.createElement("div");
      title.className = "gem-popover-section-title";
      title.textContent = normalizedKind === "aspect" ? "Aspect ratio" : "Output format";
      pop.appendChild(title);

      if (normalizedKind === "aspect") {
        for (const ratio of IMAGE_ASPECT_RATIOS) {
          const isSelected = imageOptions.aspectRatio === ratio;
          const btn = doc.createElement("button");
          btn.type = "button";
          btn.className = `gem-popover-item${isSelected ? " is-active" : ""}`;
          btn.setAttribute("data-aspect-ratio", ratio);
          btn.appendChild(createIconSpan(doc, "gem-popover-ico", Icons.aspectRatio));
          btn.appendChild(createTextSpan(doc, "gem-popover-label", ratio));
          btn.appendChild(createIconSpan(doc, "gem-popover-check", isSelected ? Icons.check : ""));
          btn.addEventListener("click", () => {
            setImageOptions({ aspectRatio: ratio });
            closeImageOptionMenu();
          });
          pop.appendChild(btn);
        }
      } else {
        for (const fmt of IMAGE_OUTPUT_FORMATS) {
          const isSelected = imageOptions.format === fmt.id;
          const btn = doc.createElement("button");
          btn.type = "button";
          btn.className = `gem-popover-item${isSelected ? " is-active" : ""}`;
          btn.setAttribute("data-image-format", fmt.id);
          btn.appendChild(createIconSpan(doc, "gem-popover-ico", Icons.images));
          btn.appendChild(createTextSpan(doc, "gem-popover-label", fmt.label));
          btn.appendChild(createIconSpan(doc, "gem-popover-check", isSelected ? Icons.check : ""));
          btn.addEventListener("click", () => {
            setImageOptions({ format: fmt.id });
            closeImageOptionMenu();
          });
          pop.appendChild(btn);
        }
      }
    });

    render();
    notifyStateChange();
  }

  function setHasMessages(nextHasMessages) {
    const normalized = Boolean(nextHasMessages);
    if (normalized === hasMessages) return;
    hasMessages = normalized;
    syncAmbientGlow();
    render();
    notifyStateChange();
  }

  function setAwaitingConfirmation(nextAwaiting) {
    const normalized = Boolean(nextAwaiting);
    if (normalized === awaitingConfirmation) return;
    awaitingConfirmation = normalized;
    render();
    notifyStateChange();
  }

  function setText(nextText, { syncDraft = true, immediateDraft = false } = {}) {
    const normalized = String(nextText ?? "");
    text = normalized;
    if (textareaEl && textareaEl.value !== text) {
      textareaEl.value = text;
    }
    autoResizeTextarea();
    if (syncDraft) {
      scheduleTextDraftSave(Boolean(immediateDraft));
    }
    updateInteractiveButtonStates();
    notifyStateChange();
  }

  function getText() {
    return text;
  }

  function computePlaceholder(snap) {
    if (snap.isImageMode) return UI_COPY.composer.describeImage;
    if (snap.tools.includes("video_gen")) return UI_COPY.composer.describeVideo;
    if (snap.tools.includes("music_gen")) return UI_COPY.composer.describeMusic;
    if (snap.mode === "task" && !hasMessages) return UI_COPY.composer.assignTask;
    if (hasMessages) {
      return snap.mode === "task"
        ? UI_COPY.composer.addTaskInstructions
        : UI_COPY.composer.askFollowUp;
    }
    return UI_COPY.composer.askGemini;
  }

  function syncModeInPlace(stateOverride = null) {
    if (destroyed || !rootEl || !pillEl) return false;
    const snap = computeSnapshot();
    const nextMode = stateOverride?.mode || snap.mode;
    rootEl.setAttribute("data-mode", nextMode);
    if (modelNameEl) {
      modelNameEl.textContent = snap.modelMeta?.triggerLabel || UI_COPY.composer.selectModel;
    }
    if (textareaEl) {
      textareaEl.placeholder = computePlaceholder({ ...snap, mode: nextMode });
      autoResizeTextarea();
    }
    updateInteractiveButtonStates();
    return true;
  }

  function setMode(mode) {
    if (!CHAT_MODES.includes(mode)) {
      throw new RangeError(`Unsupported input mode: ${String(mode)}`);
    }
    const prevMode = store.getState().mode;
    store.setMode(mode);
    syncAmbientGlow();
    render();
    notifyStateChange();
    if (prevMode !== mode && onModeChange) {
      try {
        onModeChange(mode, prevMode);
      } catch {
        // Ignore mode callback errors
      }
    }
  }

  function setModel(modelId) {
    const rawId = String(modelId ?? "").trim();
    if (!rawId) return;
    const st = store.getState();
    const tier = tierFromComposerState(st);
    const cleanId =
      st.mode === "task"
        ? coerceTaskModel(rawId, tier) || coerceModelForTier(rawId, tier)
        : coerceModelForTier(rawId, tier);
    if (!cleanId) return;
    store.setModel(cleanId);
    closeModelMenu();
    render();
    notifyStateChange();
  }

  function setThinkingLevel(level) {
    const normalized = normalizeThinkingLevel(level);
    store.setThinkingLevel(normalized);
    render();
    notifyStateChange();
  }

  function toggleTool(toolId) {
    const normalized = String(toolId ?? "").trim();
    if (!SUPPORTED_TOOLS.includes(normalized)) {
      throw new RangeError(`Unsupported tool toggle: ${normalized}`);
    }
    if (store.getState().mode === "task" && ["image_gen", "video_gen", "music_gen"].includes(normalized)) {
      return [...store.getState().tools];
    }
    const nextTools = store.toggleTool(normalized);
    if (!nextTools.includes("image_gen") && (openMenu === "aspect" || openMenu === "format")) {
      closeImageOptionMenu();
    }
    render();
    notifyStateChange();
    return nextTools;
  }

  function setImageOptions({ aspectRatio, format } = {}) {
    if (aspectRatio && IMAGE_ASPECT_RATIOS.includes(aspectRatio)) {
      imageOptions = { ...imageOptions, aspectRatio };
    }
    if (format && IMAGE_OUTPUT_FORMATS.some((f) => f.id === format)) {
      imageOptions = { ...imageOptions, format };
    }
    render();
    notifyStateChange();
    return { ...imageOptions };
  }

  function handlePasteEvent(clipboardEvent) {
    if (!clipboardEvent) return false;
    const dt = clipboardEvent.clipboardData;
    if (!dt) return false;

    const files = [];
    if (dt.files && dt.files.length > 0) {
      for (const f of Array.from(dt.files)) files.push(f);
    } else if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item && item.kind === "file" && typeof item.getAsFile === "function") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }

    if (files.length === 0) return false;
    clipboardEvent.preventDefault?.();
    void enqueueFiles(files, { source: "paste", sequential: false });
    return true;
  }

  async function handleDropEvent(dragEvent) {
    if (!dragEvent) return false;
    dragEvent.preventDefault?.();
    dragEvent.stopPropagation?.();
    dragDepth = 0;
    isDragOver = false;
    render();

    const extracted = await extractDroppedFilesFromDataTransfer(dragEvent.dataTransfer);
    if (!extracted || extracted.length === 0) return false;

    const hasDirFiles = extracted.some((entry) => entry && typeof entry === "object" && entry.fromDirectory);
    if (hasDirFiles) {
      await enqueueCodeFolder(extracted);
    } else {
      await enqueueFiles(extracted, { source: "drop", sequential: false });
    }
    return true;
  }

  function canSubmit() {
    return computeSnapshot().canSubmit;
  }

  async function submit() {
    if (submitting) {
      return { submitted: false, reason: "submitting" };
    }
    const snap = computeSnapshot();
    if (snap.isStreaming) {
      return { submitted: false, reason: "streaming" };
    }
    if (snap.uploadingCount > 0) {
      return { submitted: false, reason: "uploading" };
    }
    if (snap.failedCount > 0) {
      return { submitted: false, reason: "failed_attachments" };
    }
    if (!text.trim() && snap.uploadedCount === 0) {
      return { submitted: false, reason: "empty" };
    }

    submitting = true;
    try {
      const st = store.getState();
      const effectiveModel = getEffectiveModel(st);
      const uploads = attachments
        .filter((a) => a.status === ATTACHMENT_STATUS.UPLOADED && a.uploadPath)
        .map((a) => ({
          uploadId: a.uploadId,
          uploadPath: a.uploadPath,
          name: a.name,
          mimeType: a.mimeType,
          size: a.size,
        }));
      if (uploads.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        overlays.toast(UI_COPY.composer.maxAttachmentsReached, {
          type: "warning",
          durationMs: 3200,
        });
        return { submitted: false, reason: "too_many_attachments" };
      }

      const attachmentsPreview = attachments
        .filter((a) => a.status === ATTACHMENT_STATUS.UPLOADED && a.uploadPath)
        .map((a) => ({
          uploadId: a.uploadId,
          uploadPath: a.uploadPath,
          name: a.name,
          mimeType: a.mimeType,
          size: a.size,
          kind: a.kind,
          previewUrl: a.previewUrl || "",
          _fileRef: a._fileRef instanceof Blob ? a._fileRef : null,
        }));

      const crossMeta = resolveCrossSlotComposerMeta(st, {
        exhaustionCancelled: Boolean(currentCid && exhaustionCancelledCid === currentCid),
      });
      const payload = {
        cid:
          isCurrentTemporary() && /^temp[_-]/i.test(String(currentCid || ""))
            ? ""
            : currentCid,
        ...(isCurrentTemporary() && currentTempId ? { tempId: currentTempId } : {}),
        requestId: generateRequestId(),
        prompt: text,
        mode: st.mode,
        model: effectiveModel?.id || st.model || "",
        thinkingLevel: normalizeThinkingLevel(st.thinkingLevel),
        tools: st.mode === "task"
          ? st.tools.filter((t) => !["image_gen", "video_gen", "music_gen"].includes(t))
          : [...st.tools],
        uploads,
        attachmentsPreview,
        gemId: st.activeGemId || null,
        temporary: isCurrentTemporary(),
        ...(crossMeta.isCrossSlot && crossMeta.willMigrate ? { migrateToActiveSlot: true } : {}),
        ...(st.tools.includes("image_gen") ? { imageOptions: { ...imageOptions } } : {}),
      };

      if (onSubmit) {
        const result = await onSubmit(payload);
        if (result === false) {
          return { submitted: false, reason: "rejected", payload };
        }
      }

      // On successful submit: clear input text and attachments, keep blob previewUrls for user-bubble thumbnails, and fully preserve same-session canvasEdits
      clearDraftTimer();
      text = "";
      attachments = [];
      uploadBatchId = generateUploadBatchId();
      if (textareaEl) {
        textareaEl.value = "";
      }
      if (!isCurrentTemporary()) {
        drafts.saveDraft(currentCid, { text: "", attachments: [], uploadBatchId: "" }, { isTemporary: false });
      }
      // One-shot tools: payload.tools was already snapshotted and handed to
      // onSubmit above, so clearing the composer selection here can never
      // strip the server-bound request. The chip disappears after send and
      // only returns if the user picks the tool again (same conversation).
      if (st.tools.length > 0) {
        store.setTools([]);
      }
      closeAllMenus({ unregisterOverlays: true });
      render();
      notifyStateChange();

      return {
        submitted: true,
        payload,
      };
    } finally {
      submitting = false;
    }
  }

  let stoppingInFlight = false;
  let cancellingQueueInFlight = false;

  async function stopGeneration() {
    if (stoppingInFlight) {
      const stBusy = store.getState();
      return {
        stopped: false,
        inFlight: true,
        localStopped: false,
        serverStopped: false,
        requestId: String(stBusy.activeStream?.requestId || stBusy.queueState?.requestId || "").trim(),
        cid: String(stBusy.activeStream?.cid || currentCid || "").trim(),
      };
    }
    stoppingInFlight = true;
    const st = store.getState();
    const requestId = String(st.activeStream?.requestId || st.queueState?.requestId || "").trim();
    const cid = String(st.activeStream?.cid || currentCid || "").trim();

    let localStopped = true;
    let serverStopped = false;
    let stopError = null;

    try {
      // Single-owner contract: when parent provides onStop, NEVER issue a second fallback api.stopGeneration!
      if (onStop) {
        const res = await onStop({ requestId, cid });
        if (res && typeof res === "object") {
          localStopped = res.localStopped !== false;
          serverStopped = res.serverStopped !== undefined ? Boolean(res.serverStopped) : res.ok !== false;
          stopError = res.error || null;
        } else {
          serverStopped = res !== false;
        }
      } else if (typeof api.stopGeneration === "function") {
        await api.stopGeneration({ requestId, cid });
        serverStopped = true;
      } else {
        serverStopped = true;
      }
    } catch (err) {
      serverStopped = false;
      stopError = err;
    } finally {
      stoppingInFlight = false;
    }

    store.endStream(requestId);
    render();
    notifyStateChange();
    return {
      stopped: serverStopped,
      localStopped,
      serverStopped,
      requestId,
      cid,
      ...(stopError ? { error: stopError } : {}),
    };
  }

  async function cancelQueue() {
    if (cancellingQueueInFlight) {
      const stBusy = store.getState();
      return {
        cancelled: false,
        inFlight: true,
        localStopped: false,
        serverStopped: false,
        requestId: String(stBusy.queueState?.requestId || stBusy.activeStream?.requestId || "").trim(),
        cid: String(stBusy.queueState?.cid || stBusy.activeStream?.cid || currentCid || "").trim(),
      };
    }
    cancellingQueueInFlight = true;
    const st = store.getState();
    const requestId = String(st.queueState?.requestId || st.activeStream?.requestId || "").trim();
    const cid = String(st.queueState?.cid || st.activeStream?.cid || currentCid || "").trim();

    let localStopped = false;
    let serverStopped = false;
    let cancelError = null;

    try {
      // Single-owner contract: 1 click sends strictly 1 cancel/stop request — NEVER call api.stopGeneration twice!
      if (onCancelQueue) {
        const res = await onCancelQueue({ requestId, cid });
        if (res && typeof res === "object") {
          localStopped = Boolean(res.localStopped);
          serverStopped = res.serverStopped !== undefined ? Boolean(res.serverStopped) : res.cancelled !== false && res.ok !== false;
          cancelError = res.error || null;
        } else {
          localStopped = true;
          serverStopped = res !== false;
        }
      } else if (typeof api.stopGeneration === "function") {
        await api.stopGeneration({ requestId, cid });
        localStopped = true;
        serverStopped = true;
      } else {
        localStopped = true;
        serverStopped = true;
      }
    } catch (err) {
      serverStopped = false;
      cancelError = err;
    } finally {
      cancellingQueueInFlight = false;
    }

    if (serverStopped) {
      store.clearQueueState(requestId);
      store.endStream(requestId);
      render();
      notifyStateChange();
      return { cancelled: true, localStopped: true, serverStopped: true, requestId, cid };
    }

    // Server rejected / timed out / offline: NEVER falsely claim cancelled; preserve original requestId for retry!
    const errMsg =
      (cancelError && typeof cancelError === "object" && cancelError.message) ||
      String(cancelError || "Server cancellation failed. Please try again.");
    store.markQueueCancelError?.(requestId, errMsg);
    render();
    notifyStateChange();
    return {
      cancelled: false,
      localStopped,
      serverStopped: false,
      requestId,
      cid,
      error: cancelError,
    };
  }

  function syncFromConversation({ cid, isTemporary, tempId } = {}) {
    const st = store.getState();
    const nextCid = cid !== undefined ? String(cid ?? "").trim() : String(st.cid ?? "").trim();
    const nextTemp = isTemporary !== undefined ? Boolean(isTemporary) : Boolean(st.isTemporary);
    const nextTempId =
      tempId !== undefined
        ? (tempId ? String(tempId).trim() : null)
        : (st.tempId ? String(st.tempId).trim() : null);

    const changed =
      nextCid !== currentCid ||
      nextTemp !== currentIsTemporary ||
      nextTempId !== currentTempId;

    if (!changed) return;

    // Before switching away, flush the previous non-temporary draft and abort unfinished in-flight uploads
    if (!isCurrentTemporary()) {
      persistDraftImmediate({ cid: currentCid, isTemp: false });
    }
    abortIncompleteUploads();
    if (activeSpeechRec) {
      try { activeSpeechRec.abort?.(); } catch { /* already stopped */ }
      activeSpeechRec = null;
    }
    closeAllMenus({ unregisterOverlays: true });

    currentCid = nextCid;
    currentIsTemporary = nextTemp;
    currentTempId = nextTempId;

    restoreFromDraftStore();
    if (textareaEl && textareaEl.value !== text) {
      textareaEl.value = text;
    }
    render();
    notifyStateChange();
  }

  function migrateNewDraftToCid(newCid) {
    const targetCid = String(newCid ?? "").trim();
    if (!targetCid) return;
    if (!isCurrentTemporary()) {
      persistDraftImmediate({ cid: currentCid, isTemp: false });
      drafts.migrateNewDraftToCid(targetCid, { isTemporary: false });
    }
    currentCid = targetCid;
    notifyStateChange();
  }

  function autoResizeTextarea() {
    if (!textareaEl || !textareaEl.style) return;
    // Single-line height follows the CSS breakpoint (38px desktop,
    // 36px phone, matching the +/mic buttons). Hardcoding 38 here
    // forced the phone textarea taller than its text line and pushed
    // "Ask Gemini" above the pill center.
    let singleLine = 38;
    try {
      const v = parseFloat(
        getComputedStyle(textareaEl).getPropertyValue("--gem-composer-single-line")
      );
      if (Number.isFinite(v) && v > 0) singleLine = v;
    } catch {}
    // When empty, skip scrollHeight measurement completely so wrapped
    // ::placeholder lines can never inflate empty pill height or flip
    // .is-multiline (Chat and Task empty pills remain pixel-identical).
    if (text.length === 0) {
      textareaEl.style.height = `${singleLine}px`;
      if (pillEl && pillEl.classList) {
        pillEl.classList.toggle("is-multiline", false);
      }
      return;
    }
    textareaEl.style.height = "auto";
    const sh = Number(textareaEl.scrollHeight) || singleLine;
    const clamped = Math.min(168, Math.max(singleLine, sh));
    textareaEl.style.height = `${clamped}px`;
    if (pillEl && pillEl.classList) {
      pillEl.classList.toggle("is-multiline", clamped > 48 || text.includes("\n"));
    }
  }

  function updateInteractiveButtonStates() {
    if (!actionBtnEl) return;
    const snap = computeSnapshot();
    const isStopState = snap.isStreaming || awaitingConfirmation;
    if (micBtnEl) {
      micBtnEl.hidden = isStopState;
    }
    if (isStopState) {
      actionBtnEl.disabled = false;
      actionBtnEl.className = "gem-composer-action-btn stop-ready";
      actionBtnEl.setAttribute("aria-label", UI_COPY.composer.stopGeneration);
      actionBtnEl.setAttribute("title", UI_COPY.composer.stopGeneration);
      actionBtnEl.innerHTML = Icons.stop;
    } else {
      actionBtnEl.disabled = !snap.canSubmit;
      actionBtnEl.className = `gem-composer-action-btn${snap.canSubmit ? " send-ready" : ""}`;
      actionBtnEl.setAttribute("aria-label", UI_COPY.composer.send);
      actionBtnEl.setAttribute("title", UI_COPY.composer.send);
      actionBtnEl.innerHTML = Icons.sendUp;
    }
  }

  function buildAttachmentCapsuleElement(item) {
    const capsule = doc.createElement("div");
    const isStagedOnly = item.status === ATTACHMENT_STATUS.UPLOADED &&
      (item.uploadStage === "staged" || String(item.uploadPath || "").startsWith("staged://"));
    capsule.className = `gem-attach-capsule is-${item.status}${isStagedOnly ? " is-staged" : ""}`;
    capsule.title = "Preview attachment";
    capsule.addEventListener("click", (ev) => {
      if (ev.target?.closest?.("button")) return;
      openAttachmentPreview({
        attachment: {
          name: item.name, mimeType: item.mimeType, size: item.size,
          blob: item._fileRef instanceof Blob ? item._fileRef : null,
          previewUrl: item.previewUrl || "",
        },
        cid: currentCid, apiClient: api, overlayManager: overlays, doc, win,
      });
    });
    capsule.setAttribute("data-attachment-id", item.itemId);
    capsule.setAttribute("data-upload-id", item.uploadId);
    capsule.setAttribute("data-attachment-status", item.status);

    const topRow = doc.createElement("div");
    topRow.className = "gem-attach-top";

    if (item.kind === "image" && item.previewUrl) {
      const thumb = doc.createElement("img");
      thumb.className = "gem-attach-thumb";
      thumb.src = item.previewUrl;
      thumb.alt = item.name;
      topRow.appendChild(thumb);
    } else {
      topRow.appendChild(createIconSpan(doc, "gem-attach-ico", getAttachmentIcon(item.kind)));
    }

    const meta = doc.createElement("div");
    meta.className = "gem-attach-meta";

    const nameEl = doc.createElement("div");
    nameEl.className = "gem-attach-name";
    nameEl.textContent = item.name;
    nameEl.setAttribute("title", item.relativePath || item.name);
    meta.appendChild(nameEl);

    const subEl = doc.createElement("div");
    if (item.status === ATTACHMENT_STATUS.UPLOADING || item.status === ATTACHMENT_STATUS.QUEUED) {
      subEl.className = "gem-attach-sub";
      subEl.textContent = item.progressLabel || formatUploadProgress(item.progress);
    } else if (item.status === ATTACHMENT_STATUS.FAILED) {
      subEl.className = "gem-attach-error";
      subEl.textContent = "Failed";
    } else if (isStagedOnly) {
      // Bytes are on our server only; Google receives the file when the
      // message is sent and the send waits for upstream confirmation.
      subEl.className = "gem-attach-sub";
      subEl.textContent = `${formatFileSize(item.size)} · ${attachmentStageLabel(item)}`;
    } else {
      subEl.className = "gem-attach-sub";
      subEl.textContent = formatFileSize(item.size);
    }
    meta.appendChild(subEl);
    topRow.appendChild(meta);

    const actions = doc.createElement("div");
    actions.className = "gem-attach-actions";

    if (item.status === ATTACHMENT_STATUS.UPLOADING || item.status === ATTACHMENT_STATUS.QUEUED) {
      const cancelBtn = doc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "gem-attach-text-btn is-cancel";
      cancelBtn.setAttribute("data-attachment-action", "cancel");
      cancelBtn.setAttribute("data-attachment-id", item.itemId);
      cancelBtn.textContent = UI_COPY.composer.cancelUpload;
      cancelBtn.addEventListener("click", () => {
        void cancelAttachment(item.itemId);
      });
      actions.appendChild(cancelBtn);
    } else if (item.status === ATTACHMENT_STATUS.FAILED) {
      if (item._fileRef && item.size <= MAX_UPLOAD_BYTES) {
        const retryBtn = doc.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "gem-attach-text-btn is-retry";
        retryBtn.setAttribute("data-attachment-action", "retry");
        retryBtn.setAttribute("data-attachment-id", item.itemId);
        retryBtn.textContent = UI_COPY.composer.retryUpload;
        retryBtn.addEventListener("click", () => {
          void retryAttachment(item.itemId);
        });
        actions.appendChild(retryBtn);
      }
      const removeBtn = doc.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "gem-attach-text-btn is-remove";
      removeBtn.setAttribute("data-attachment-action", "remove");
      removeBtn.setAttribute("data-attachment-id", item.itemId);
      removeBtn.textContent = UI_COPY.composer.removeAttachment;
      removeBtn.addEventListener("click", () => {
        removeAttachment(item.itemId);
      });
      actions.appendChild(removeBtn);
    } else {
      const removeBtn = doc.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "gem-attach-icon-btn";
      removeBtn.setAttribute("data-attachment-action", "remove");
      removeBtn.setAttribute("data-attachment-id", item.itemId);
      removeBtn.setAttribute("aria-label", UI_COPY.composer.removeAttachment);
      removeBtn.setAttribute("title", UI_COPY.composer.removeAttachment);
      removeBtn.innerHTML = Icons.close;
      removeBtn.addEventListener("click", () => {
        removeAttachment(item.itemId);
      });
      actions.appendChild(removeBtn);
    }

    topRow.appendChild(actions);
    capsule.appendChild(topRow);

    if (item.status === ATTACHMENT_STATUS.UPLOADING || item.status === ATTACHMENT_STATUS.QUEUED) {
      const track = doc.createElement("div");
      track.className = "gem-attach-progress-track";
      const fill = doc.createElement("div");
      fill.className = "gem-attach-progress-fill";
      fill.style.width = `${Math.min(100, Math.max(0, Number(item.progress) || 0))}%`;
      track.appendChild(fill);
      capsule.appendChild(track);
    }

    return capsule;
  }

  function ensureHiddenFileInputs() {
    if (!doc || typeof doc.createElement !== "function") return;
    if (!fileInputEl) {
      fileInputEl = doc.createElement("input");
      fileInputEl.type = "file";
      fileInputEl.multiple = true;
      fileInputEl.className = "gem-composer-hidden-input";
      fileInputEl.setAttribute("data-composer-input", "file");
      fileInputEl.addEventListener("change", () => {
        const selected = fileInputEl.files ? Array.from(fileInputEl.files) : [];
        fileInputEl.value = "";
        if (selected.length > 0) void enqueueFiles(selected, { source: "picker" });
      });
    }
    if (!imageInputEl) {
      imageInputEl = doc.createElement("input");
      imageInputEl.type = "file";
      imageInputEl.accept = "image/*";
      imageInputEl.multiple = true;
      imageInputEl.className = "gem-composer-hidden-input";
      imageInputEl.setAttribute("data-composer-input", "image");
      imageInputEl.addEventListener("change", () => {
        const selected = imageInputEl.files ? Array.from(imageInputEl.files) : [];
        imageInputEl.value = "";
        if (selected.length > 0) void enqueueFiles(selected, { source: "image_picker" });
      });
    }
    if (!cameraInputEl) {
      cameraInputEl = doc.createElement("input");
      cameraInputEl.type = "file";
      cameraInputEl.accept = "image/*";
      cameraInputEl.setAttribute("capture", "environment");
      cameraInputEl.className = "gem-composer-hidden-input";
      cameraInputEl.setAttribute("data-composer-input", "camera");
      cameraInputEl.addEventListener("change", () => {
        const selected = cameraInputEl.files ? Array.from(cameraInputEl.files) : [];
        cameraInputEl.value = "";
        if (selected.length > 0) void enqueueFiles(selected, { source: "camera" });
      });
    }
    if (!folderInputEl) {
      folderInputEl = doc.createElement("input");
      folderInputEl.type = "file";
      folderInputEl.multiple = true;
      folderInputEl.setAttribute("webkitdirectory", "");
      folderInputEl.setAttribute("directory", "");
      folderInputEl.className = "gem-composer-hidden-input";
      folderInputEl.setAttribute("data-composer-input", "folder");
      folderInputEl.addEventListener("change", () => {
        const selected = folderInputEl.files ? Array.from(folderInputEl.files) : [];
        folderInputEl.value = "";
        if (selected.length > 0) void enqueueCodeFolder(selected);
      });
    }
  }

  function render() {
    if (destroyed || !containerEl || !doc || typeof doc.createElement !== "function") return;

    const snap = computeSnapshot();
    const hadFocus = Boolean(textareaEl && doc.activeElement === textareaEl);
    const selStart = textareaEl ? textareaEl.selectionStart : null;
    const selEnd = textareaEl ? textareaEl.selectionEnd : null;

    ensureHiddenFileInputs();

    const dock = doc.createElement("div");
    dock.className = `gem-composer-dock${hasMessages ? " has-messages" : ""}`;
    dock.setAttribute("data-mode", snap.mode);

    // 1. Multi-user shared-slot queue banner
    if (snap.queueState) {
      const queueBanner = doc.createElement("div");
      queueBanner.className = "gem-queue-banner";
      queueBanner.setAttribute("role", "status");
      queueBanner.setAttribute("aria-live", "polite");

      const queueText = snap.queueState.cancelError
        ? `${formatQueueWaiting(snap.queueState.aheadCount ?? snap.queueState.position ?? 0)} · Server cancellation failed. Please try again.`
        : formatQueueWaiting(snap.queueState.aheadCount ?? snap.queueState.position ?? 0);
      queueBanner.appendChild(createTextSpan(doc, "gem-queue-text", queueText));

      const cancelQueueBtn = doc.createElement("button");
      cancelQueueBtn.type = "button";
      cancelQueueBtn.className = "gem-queue-cancel-btn";
      cancelQueueBtn.setAttribute("data-composer-action", "cancel-queue");
      cancelQueueBtn.textContent = snap.queueState.cancelError
        ? "Retry cancel"
        : UI_COPY.feedback.cancelQueue;
      cancelQueueBtn.addEventListener("click", () => {
        void cancelQueue();
      });
      queueBanner.appendChild(cancelQueueBtn);
      dock.appendChild(queueBanner);
    }

    // 1b. Cross-slot origin workspace context bar (nicknames only, never raw emails)
    const fullStateForOrigin = store.getState();
    const originMeta = resolveCrossSlotComposerMeta(fullStateForOrigin, {
      exhaustionCancelled: Boolean(currentCid && exhaustionCancelledCid === currentCid),
    });
    if (originMeta.isCrossSlot) {
      const originBar = doc.createElement("div");
      originBar.className = `gem-origin-slot-bar${originMeta.originExhausted ? " is-exhausted" : ""}${originMeta.willMigrate ? " is-armed" : ""}`;
      originBar.setAttribute("data-origin-slot-bar", "true");
      originBar.setAttribute("role", "status");

      const infoSpan = doc.createElement("span");
      infoSpan.className = "gem-origin-slot-text";
      const resetSuffix = originMeta.resetClock ? ` (resets ${originMeta.resetClock})` : "";
      if (originMeta.originExhausted) {
        if (originMeta.willMigrate) {
          infoSpan.textContent = `${originMeta.originName} is out of quota${resetSuffix} — sending will continue on ${originMeta.activeName}`;
        } else if (originMeta.requiresExplicitConfirm) {
          const reason = originMeta.isTask ? "Task chat" : "attachments";
          infoSpan.textContent = `${originMeta.originName} is out of quota${resetSuffix} — confirm to continue this ${reason} on ${originMeta.activeName}`;
        } else {
          infoSpan.textContent = `${originMeta.originName} is out of quota${resetSuffix} · Chat is on ${originMeta.originName}`;
        }
      } else if (originMeta.willMigrate) {
        infoSpan.textContent = `Next message will continue on ${originMeta.activeName} (moving from ${originMeta.originName})`;
      } else {
        const quotaPart = originMeta.leftPct !== null ? ` (5h ${originMeta.leftPct}% left)` : "";
        infoSpan.textContent = `Chat is on ${originMeta.originName}${quotaPart}`;
      }
      originBar.appendChild(infoSpan);

      const actionBtn = doc.createElement("button");
      actionBtn.type = "button";
      actionBtn.className = "gem-origin-slot-action";
      if (originMeta.willMigrate) {
        actionBtn.setAttribute("data-origin-action", "cancel-migrate");
        actionBtn.textContent = "Cancel";
        actionBtn.addEventListener("click", () => {
          if (originMeta.autoArmed && currentCid) {
            exhaustionCancelledCid = currentCid;
          }
          store.setMigrateNextSend?.(false);
          render();
        });
      } else {
        actionBtn.setAttribute("data-origin-action", "arm-migrate");
        actionBtn.setAttribute(
          "title",
          "Moves this chat to your active workspace using a summary of earlier turns. Old binary attachments stay viewable here as placeholders."
        );
        actionBtn.textContent = originMeta.originExhausted
          ? `Continue on ${originMeta.activeName}`
          : `Move to ${originMeta.activeName}`;
        actionBtn.addEventListener("click", () => {
          if (exhaustionCancelledCid === currentCid) exhaustionCancelledCid = "";
          store.setMigrateNextSend?.(true);
          render();
        });
      }
      originBar.appendChild(actionBtn);
      dock.appendChild(originBar);
    }

    // 2. Main input pill (standard mode / task mode / three-row image creation mode)
    const pill = doc.createElement("div");
    pill.className = [
      "gem-composer-pill",
      snap.isImageMode ? "is-image-mode" : "",
      isDragOver ? "is-dragover" : "",
      text.includes("\n") ? "is-multiline" : "",
    ]
      .filter(Boolean)
      .join(" ");
    pillEl = pill;

    pill.addEventListener("dragenter", (ev) => {
      ev.preventDefault?.();
      dragDepth += 1;
      if (!isDragOver) {
        isDragOver = true;
        pill.classList.add("is-dragover");
      }
    });
    pill.addEventListener("dragover", (ev) => {
      ev.preventDefault?.();
    });
    pill.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 && isDragOver) {
        isDragOver = false;
        pill.classList.remove("is-dragover");
      }
    });
    pill.addEventListener("drop", (ev) => {
      void handleDropEvent(ev);
    });

    // In non-image modes, active tool chips render on top (in image mode the tool pill is on the second row)
    const nonImageTools = snap.isImageMode
      ? snap.tools.filter((t) => t !== "image_gen")
      : snap.tools;
    if (nonImageTools.length > 0) {
      const toolRow = doc.createElement("div");
      toolRow.className = "gem-tool-chips-row";
      for (const toolId of nonImageTools) {
        const chip = doc.createElement("span");
        chip.className = "gem-tool-chip";
        chip.setAttribute("data-active-tool", toolId);
        chip.appendChild(createIconSpan(doc, "gem-tool-chip-ico", getToolIcon(toolId)));
        chip.appendChild(createTextSpan(doc, "gem-tool-chip-label", getToolLabel(toolId)));

        const closeBtn = doc.createElement("button");
        closeBtn.type = "button";
        closeBtn.setAttribute("aria-label", `Close ${getToolLabel(toolId)}`);
        closeBtn.innerHTML = Icons.close;
        closeBtn.addEventListener("click", () => {
          toggleTool(toolId);
        });
        chip.appendChild(closeBtn);
        toolRow.appendChild(chip);
      }
      pill.appendChild(toolRow);
    }

    // Attachment streaming-upload pill area
    if (attachments.length > 0) {
      const attachList = doc.createElement("div");
      attachList.className = "gem-attach-list";
      for (const item of attachments) {
        attachList.appendChild(buildAttachmentCapsuleElement(item));
      }
      pill.appendChild(attachList);
    }

    // Build reusable controls: + button, textarea, model and thinking-depth triggers, send/stop button
    const plusBtn = doc.createElement("button");
    plusBtn.type = "button";
    plusBtn.className = `gem-plus-btn${openMenu === "plus" ? " is-open" : ""}`;
    plusBtn.setAttribute("data-composer-action", "open-plus");
    plusBtn.setAttribute("aria-label", UI_COPY.composer.addFilesAndTools);
    plusBtn.setAttribute("title", UI_COPY.composer.addFilesAndTools);
    plusBtn.setAttribute("aria-expanded", String(openMenu === "plus"));
    plusBtn.appendChild(createIconSpan(doc, "gem-plus-ico", openMenu === "plus" ? Icons.close : Icons.plus));
    if (snap.tools.length > 0) {
      const dot = doc.createElement("span");
      dot.className = "gem-plus-dot";
      dot.setAttribute("aria-hidden", "true");
      plusBtn.appendChild(dot);
    }
    plusBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      openPlusMenu(plusBtn);
    });

    textareaImeGuard?.destroy?.();
    textareaImeGuard = null;
    const mobileInputEnv = isMobileTouchInputEnv({ win, override: isMobileOverride });
    const ta = doc.createElement("textarea");
    ta.className = `gem-composer-ta${snap.isImageMode ? " is-image-ta" : ""}`;
    ta.rows = 1;
    ta.value = text;
    ta.placeholder = computePlaceholder(snap);
    ta.enterKeyHint = mobileInputEnv ? "enter" : "send";
    ta.setAttribute("enterkeyhint", mobileInputEnv ? "enter" : "send");
    ta.setAttribute("aria-label", UI_COPY.composer.askGemini);
    const imeGuard = createImeEnterGuard(ta);
    textareaImeGuard = imeGuard;
    ta.addEventListener("input", () => {
      setText(ta.value, { syncDraft: true, immediateDraft: false });
    });
    ta.addEventListener("paste", (ev) => {
      handlePasteEvent(ev);
    });
    // Enter-to-submit is bound locally to the input only; Escape is not intercepted and is handled by the global overlay-manager.
    // On mobile/virtual-keyboard environments plain Enter inserts a newline natively; users submit via the Send button (or Ctrl/Cmd+Enter on hardware keyboards).
    ta.addEventListener("keydown", (ev) => {
      const mobileNow = isMobileTouchInputEnv({ win, override: isMobileOverride });
      if (!shouldSubmitOnEnterKeydown(ev, { mobile: mobileNow, imeGuard })) return;
      ev.preventDefault?.();
      if (canSubmit()) {
        void submit();
      }
    });
    textareaEl = ta;

    const modelBtn = doc.createElement("button");
    modelBtn.type = "button";
    modelBtn.className = `gem-model-trigger${openMenu === "model" ? " is-open" : ""}`;
    modelBtn.setAttribute("data-composer-action", "open-model");
    modelBtn.setAttribute("aria-label", UI_COPY.composer.selectModel);
    modelBtn.setAttribute("aria-expanded", String(openMenu === "model"));
    const modelLabelText = snap.modelMeta?.triggerLabel || UI_COPY.composer.selectModel;
    const modelNameSpan = createTextSpan(doc, "gem-model-name", modelLabelText);
    modelNameEl = modelNameSpan;
    modelBtn.appendChild(modelNameSpan);
    if (snap.thinkingVisible) {
      modelBtn.appendChild(createTextSpan(doc, "gem-model-tier", getThinkingLabel(snap.thinkingLevel)));
    }
    // One-option menu (e.g. Free = Auto only) is a plain label: no
    // dropdown arrow, no menu.
    const modelMenuUseful = snap.modelCount > 1 || snap.thinkingVisible;
    if (modelMenuUseful) {
      modelBtn.appendChild(createIconSpan(doc, "gem-model-caret", Icons.chevronDown));
    } else {
      modelBtn.classList.add("is-static");
      modelBtn.setAttribute("aria-disabled", "true");
      modelBtn.removeAttribute?.("aria-expanded");
    }
    modelBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      openModelMenu(modelBtn);
    });

    const micBtn = doc.createElement("button");
    micBtn.type = "button";
    micBtn.className = "gem-composer-mic-btn";
    micBtn.setAttribute("data-composer-action", "dictate");
    micBtn.setAttribute("aria-label", "Voice input");
    micBtn.setAttribute("title", "Voice input");
    micBtn.innerHTML = Icons.mic;
    micBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      if (activeSpeechRec) {
        try { activeSpeechRec.stop?.(); } catch { /* already stopped */ }
        activeSpeechRec = null;
        micBtn.classList.remove("is-listening");
        render();
        return;
      }
      const SpeechRec = win?.SpeechRecognition || win?.webkitSpeechRecognition;
      if (typeof SpeechRec !== "function") {
        overlays.toast("Voice dictation is not supported in this browser", { type: "info" });
        return;
      }
      try {
        const rec = new SpeechRec();
        const recLang = resolveRecognitionLanguage({ win, doc });
        if (recLang) rec.lang = recLang;
        rec.interimResults = true;
        activeSpeechRec = rec;
        micBtn.classList.add("is-listening");
        micBtn.setAttribute("aria-label", "Stop voice input");
        rec.onresult = (resEv) => {
          let transcript = "";
          const results = resEv?.results;
          if (results && typeof results.length === "number") {
            for (let i = 0; i < results.length; i += 1) {
              if (results[i]?.isFinal === false) continue;
              transcript += String(results[i]?.[0]?.transcript || "");
            }
          }
          transcript = transcript.trim();
          if (transcript) {
            setText(text ? `${text} ${transcript}` : transcript, { syncDraft: true });
          }
        };
        rec.onend = () => {
          if (activeSpeechRec === rec) activeSpeechRec = null;
          micBtn.classList.remove("is-listening");
          micBtn.setAttribute("aria-label", "Voice input");
          render();
        };
        rec.onerror = (errEv) => {
          if (activeSpeechRec === rec) activeSpeechRec = null;
          micBtn.classList.remove("is-listening");
          micBtn.setAttribute("aria-label", "Voice input");
          const code = String(errEv?.error || "");
          const copy =
            code === "not-allowed" || code === "service-not-allowed"
              ? "Microphone access was denied. Allow microphone permission to dictate."
              : code === "audio-capture"
                ? "No microphone was found for voice dictation."
                : code === "network"
                  ? "Voice dictation needs a network connection and could not reach the speech service."
                  : code === "no-speech"
                    ? "No speech was detected. Try dictating again."
                    : "Voice dictation stopped unexpectedly. Try again.";
          if (code !== "aborted") overlays.toast(copy, { type: "error", durationMs: 4200 });
          render();
        };
        rec.start();
      } catch {
        activeSpeechRec = null;
        micBtn.classList.remove("is-listening");
      }
    });

    const isStopState = snap.isStreaming || awaitingConfirmation;
    micBtn.hidden = isStopState;
    if (activeSpeechRec) micBtn.classList.add("is-listening");
    micBtnEl = micBtn;

    const actionBtn = doc.createElement("button");
    actionBtn.type = "button";
    actionBtn.setAttribute("data-composer-action", "primary-action");
    actionBtnEl = actionBtn;
    if (isStopState) {
      actionBtn.className = "gem-composer-action-btn stop-ready";
      actionBtn.setAttribute("aria-label", UI_COPY.composer.stopGeneration);
      actionBtn.setAttribute("title", UI_COPY.composer.stopGeneration);
      actionBtn.innerHTML = Icons.stop;
    } else {
      actionBtn.className = `gem-composer-action-btn${snap.canSubmit ? " send-ready" : ""}`;
      actionBtn.disabled = !snap.canSubmit;
      actionBtn.setAttribute("aria-label", UI_COPY.composer.send);
      actionBtn.setAttribute("title", UI_COPY.composer.send);
      actionBtn.innerHTML = Icons.sendUp;
    }
    actionBtn.addEventListener("click", () => {
      const liveSnap = computeSnapshot();
      if (liveSnap.isStreaming || awaitingConfirmation) {
        awaitingConfirmation = false;
        void stopGeneration();
      } else {
        void submit();
      }
    });

    if (snap.isImageMode) {
      // 1:1 replica of the official image creation card (compact three rows): input row -> [+ Create image x ... model mic] -> two equal-width rounded aspect/format buttons
      const row1 = doc.createElement("div");
      row1.className = "gem-images-row-input";
      row1.appendChild(ta);
      pill.appendChild(row1);

      const row2 = doc.createElement("div");
      row2.className = "gem-images-mid-row";

      const row2Left = doc.createElement("div");
      row2Left.className = "gem-composer-row-group";
      row2Left.appendChild(plusBtn);

      const imgToolPill = doc.createElement("button");
      imgToolPill.type = "button";
      imgToolPill.className = "gem-images-tool-pill";
      imgToolPill.setAttribute("data-composer-action", "exit-image-mode");
      imgToolPill.appendChild(createIconSpan(doc, "gem-tool-chip-ico", getToolIcon("image_gen")));
      imgToolPill.appendChild(createTextSpan(doc, "gem-images-tool-label", UI_COPY.composer.generateImage));
      imgToolPill.appendChild(createIconSpan(doc, "gem-images-tool-x", Icons.close));
      imgToolPill.addEventListener("click", () => {
        toggleTool("image_gen");
      });
      row2Left.appendChild(imgToolPill);

      const row2Right = doc.createElement("div");
      row2Right.className = "gem-composer-row-group";
      row2Right.appendChild(modelBtn);
      row2Right.appendChild(micBtn);
      row2Right.appendChild(actionBtn);

      row2.appendChild(row2Left);
      row2.appendChild(row2Right);
      pill.appendChild(row2);

      const row3 = doc.createElement("div");
      row3.className = "gem-images-opt-row";

      const aspectBtn = doc.createElement("button");
      aspectBtn.type = "button";
      aspectBtn.className = `gem-images-opt-btn${openMenu === "aspect" ? " is-open" : ""}`;
      aspectBtn.setAttribute("data-composer-action", "open-image-aspect");
      aspectBtn.appendChild(createIconSpan(doc, "gem-opt-ico", Icons.aspectRatio));
      aspectBtn.appendChild(createTextSpan(doc, "gem-opt-label", `Aspect ${imageOptions.aspectRatio}`));
      aspectBtn.appendChild(createIconSpan(doc, "gem-opt-caret", Icons.chevronDown));
      aspectBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        openImageOptionMenu("aspect", aspectBtn);
      });
      row3.appendChild(aspectBtn);

      const currentFmt = IMAGE_OUTPUT_FORMATS.find((f) => f.id === imageOptions.format) || IMAGE_OUTPUT_FORMATS[0];
      const formatBtn = doc.createElement("button");
      formatBtn.type = "button";
      formatBtn.className = `gem-images-opt-btn${openMenu === "format" ? " is-open" : ""}`;
      formatBtn.setAttribute("data-composer-action", "open-image-format");
      formatBtn.appendChild(createIconSpan(doc, "gem-opt-ico", Icons.images));
      formatBtn.appendChild(createTextSpan(doc, "gem-opt-label", currentFmt.label));
      formatBtn.appendChild(createIconSpan(doc, "gem-opt-caret", Icons.chevronDown));
      formatBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        openImageOptionMenu("format", formatBtn);
      });
      row3.appendChild(formatBtn);

      pill.appendChild(row3);
    } else {
      const mainRow = doc.createElement("div");
      mainRow.className = "gem-composer-main-row";
      mainRow.appendChild(plusBtn);
      mainRow.appendChild(ta);
      mainRow.appendChild(modelBtn);
      mainRow.appendChild(micBtn);
      mainRow.appendChild(actionBtn);
      pill.appendChild(mainRow);
    }

    dock.appendChild(pill);

    // Upstream author's Chat|Task segmented pill (exact DOM/design),
    // below the composer; only visibility is gated on capability/policy.
    if (!hasMessages && !snap.isTemporary && snap.taskModeAvailable) {
      const segWrap = doc.createElement("div");
      segWrap.className = "gem-mode-seg mode-seg-wrap";
      segWrap.setAttribute("data-mode", snap.mode);
      segWrap.setAttribute("role", "tablist");
      segWrap.style?.setProperty?.("--gem-active-index", snap.mode === "task" ? "1" : "0");

      const slider = doc.createElement("span");
      slider.className = "gem-mode-seg-slider mode-seg-slider";
      slider.setAttribute("aria-hidden", "true");
      segWrap.appendChild(slider);

      for (const m of [
        { id: "chat", label: "Chat" },
        { id: "task", label: "Task" },
      ]) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = `gem-mode-seg-btn mode-seg-btn${snap.mode === m.id ? " active" : ""}`;
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-selected", String(snap.mode === m.id));
        btn.setAttribute("data-mode-btn", m.id);
        btn.textContent = m.label;
        btn.addEventListener("click", () => setMode(m.id));
        segWrap.appendChild(btn);
      }
      dock.appendChild(segWrap);
    }

    dock.appendChild(fileInputEl);
    dock.appendChild(imageInputEl);
    dock.appendChild(folderInputEl);
    dock.appendChild(cameraInputEl);

    containerEl.innerHTML = "";
    containerEl.appendChild(dock);
    rootEl = dock;
    autoResizeTextarea();

    if (hadFocus && typeof ta.focus === "function") {
      try {
        ta.focus();
        if (selStart !== null && selEnd !== null && typeof ta.setSelectionRange === "function") {
          ta.setSelectionRange(selStart, selEnd);
        }
      } catch {
        // Ignore focus errors
      }
    }
  }

  function mount(nextContainer, { ambientGlowEl: nextGlowEl } = {}) {
    containerEl = nextContainer ?? null;
    if (nextGlowEl !== undefined) {
      ambientGlowEl = nextGlowEl;
    }
    syncAmbientGlow();
    render();
  }

  // Restore the current non-temporary session draft on init
  restoreFromDraftStore();

  const unsubscribeStore = store.subscribe((nextState, prevState) => {
    if (destroyed) return;
    const convChanged =
      nextState.cid !== currentCid ||
      Boolean(nextState.isTemporary) !== currentIsTemporary ||
      (nextState.tempId || null) !== currentTempId;

    if (convChanged) {
      // When a new chat's first stream packet assigns the real cid, migrate the input draft automatically so follow-up text is not cleared
      if (
        currentCid === "" &&
        nextState.cid !== "" &&
        !currentIsTemporary &&
        !nextState.isTemporary &&
        nextState.activeStream?.active &&
        nextState.activeStream?.cid === nextState.cid
      ) {
        migrateNewDraftToCid(nextState.cid);
        render();
        return;
      }
      syncFromConversation({
        cid: nextState.cid,
        isTemporary: nextState.isTemporary,
        tempId: nextState.tempId,
      });
      return;
    }

    const menuAffectingChanged =
      nextState.mode !== prevState.mode ||
      nextState.models !== prevState.models ||
      tierFromComposerState(nextState) !== tierFromComposerState(prevState) ||
      nextState.thinkingLevel !== prevState.thinkingLevel;

    const relevantChanged =
      menuAffectingChanged ||
      nextState.model !== prevState.model ||
      nextState.tools !== prevState.tools ||
      nextState.activeStream !== prevState.activeStream ||
      nextState.queueState !== prevState.queueState ||
      nextState.role !== prevState.role ||
      nextState.activeConvOriginSlotId !== prevState.activeConvOriginSlotId ||
      nextState.activeConvOriginQuota !== prevState.activeConvOriginQuota ||
      nextState.activeConvHasAttachments !== prevState.activeConvHasAttachments ||
      nextState.migrateNextSend !== prevState.migrateNextSend ||
      nextState.activeSlotTarget !== prevState.activeSlotTarget ||
      nextState.allowedSlots !== prevState.allowedSlots ||
      nextState.slotStatus?.taskModePolicy !== prevState.slotStatus?.taskModePolicy ||
      taskModeAvailableFromState(nextState) !== taskModeAvailableFromState(prevState);

    if (relevantChanged) {
      const openMenuToRefresh =
        menuAffectingChanged && (openMenu === "model" || openMenu === "plus")
          ? openMenu
          : null;
      if (openMenuToRefresh) {
        closeAllMenus({ unregisterOverlays: true });
      }
      syncAmbientGlow();
      render();
      if (openMenuToRefresh === "model") {
        openModelMenu();
      } else if (openMenuToRefresh === "plus") {
        openPlusMenu();
      }
      notifyStateChange();
    }
  });

  if (options.container) {
    mount(options.container, { ambientGlowEl });
  } else {
    syncAmbientGlow();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (activeSpeechRec) {
      try { activeSpeechRec.abort?.(); } catch { /* already stopped */ }
      activeSpeechRec = null;
    }
    clearDraftTimer();
    unsubscribeStore?.();
    abortIncompleteUploads();
    for (const item of attachments) {
      if (item.previewUrl) {
        tryRevokePreviewUrl(item.previewUrl, win);
        item.previewUrl = "";
      }
    }
    closeAllMenus({ unregisterOverlays: true });
    if (containerEl) {
      containerEl.innerHTML = "";
    }
    containerEl = null;
    rootEl = null;
    textareaImeGuard?.destroy?.();
    textareaImeGuard = null;
    textareaEl = null;
    actionBtnEl = null;
    micBtnEl = null;
    pillEl = null;
    modelNameEl = null;
  }

  return {
    mount,
    setHasMessages,
    setAwaitingConfirmation,
    setText,
    getText,
    setMode,
    setModel,
    setThinkingLevel,
    toggleTool,
    setImageOptions,
    enqueueFiles,
    enqueueCodeFolder,
    cancelAttachment,
    retryAttachment,
    removeAttachment,
    handlePasteEvent,
    handleDropEvent,
    openPlusMenu,
    closePlusMenu,
    openModelMenu,
    closeModelMenu,
    openImageOptionMenu,
    closeImageOptionMenu,
    submit,
    stopGeneration,
    cancelQueue,
    syncFromConversation,
    migrateNewDraftToCid,
    canSubmit,
    getState: computeSnapshot,
    destroy,
  };
}
