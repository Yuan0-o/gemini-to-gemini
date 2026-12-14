/**
 * 全站四大高频二级工作区视图控制器（M12 Frontend-Workspace）。
 * - 我的内容（library）：6 类筛选，接入 M08 媒体画廊与灯箱，支持“跳转原对话”、“打开画布”与“以此图为参考继续创作”。
 * - 图像创作台（images）：提示词、画幅比例、画面风格、既有媒体令牌参考图与流式上传（进度/取消/重试），
 *   经 POST SSE 实时生图（严禁自动重放与串台），作品集支持“以此图为参考继续创作”。
 * - 定时任务（scheduled）：全部/进行中/已暂停筛选、模态框新建编辑、启停原子回滚与高危二次确认删除。
 * - 每日简报（daily-brief）：真实摘要卡片、空态引导与“立即刷新”（失败完整保留既有简报并提供原地重试）。
 */

import { Icons } from "../icons.js";
import {
  UI_COPY,
  formatQueueWaiting,
  formatUploadProgress,
} from "../core/ui-copy.js";
import { appStore as defaultAppStore } from "../core/app-store.js";
import { draftStore as defaultDraftStore } from "../core/draft-store.js";
import {
  OVERLAY_TYPES,
  overlayManager as defaultOverlayManager,
} from "../core/overlay-manager.js";
import {
  MAX_UPLOAD_BYTES,
  apiClient as defaultApiClient,
  generateRequestId,
  generateUploadId,
  translateError,
} from "../core/api-client.js";
import {
  MEDIA_KINDS,
  buildRemixReferencePayload,
  createMediaGallery,
  extractMediaToken,
  isSafeMediaStreamUrl,
  normalizeMediaItem,
} from "./media-gallery.js";

export const SECONDARY_VIEWS = Object.freeze([
  "library",
  "images",
  "scheduled",
  "daily-brief",
]);

export const LIBRARY_FILTERS = Object.freeze([
  "all",
  "image",
  "video",
  "audio",
  "document",
  "canvas",
]);

export const SCHEDULED_FILTERS = Object.freeze(["all", "active", "paused"]);

export const IMAGE_STUDIO_ASPECT_RATIOS = Object.freeze([
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "21:9",
]);

export const IMAGE_STUDIO_STYLES = Object.freeze([
  Object.freeze({ key: "auto", label: "自动" }),
  Object.freeze({ key: "photorealistic", label: "写实摄影" }),
  Object.freeze({ key: "illustration", label: "插画" }),
  Object.freeze({ key: "anime", label: "动漫" }),
  Object.freeze({ key: "cinematic", label: "电影质感" }),
  Object.freeze({ key: "watercolor", label: "水彩" }),
  Object.freeze({ key: "oil_painting", label: "油画" }),
  Object.freeze({ key: "3d_render", label: "3D 渲染" }),
  Object.freeze({ key: "sketch", label: "素描" }),
  Object.freeze({ key: "minimalist", label: "极简" }),
  Object.freeze({ key: "digital_art", label: "数字艺术" }),
]);

export const IMAGE_STUDIO_MAX_REFERENCES = 8;
export const SCHEDULED_MODAL_OVERLAY_ID = "gem-scheduled-task-modal";
export const STUDIO_REF_PICKER_OVERLAY_ID = "gem-studio-ref-picker-modal";

export const SECONDARY_EXTENDED_COPY = Object.freeze({
  filterAll: "全部",
  filterImage: "图片",
  filterVideo: "视频",
  filterAudio: "音频",
  filterDocument: "文档",
  filterCanvas: "画布",
  aspectRatio: "画幅比例",
  imageStyle: "画面风格",
  addReferenceImage: "添加参考图",
  startGenerate: "开始生成",
  statusAll: "全部",
  statusActive: "进行中",
  statusPaused: "已暂停",
  refreshingBrief: "正在刷新简报…",
  editScheduledTask: "编辑定时任务",
});

const LIBRARY_FILTER_LABELS = Object.freeze({
  all: SECONDARY_EXTENDED_COPY.filterAll,
  image: SECONDARY_EXTENDED_COPY.filterImage,
  video: SECONDARY_EXTENDED_COPY.filterVideo,
  audio: SECONDARY_EXTENDED_COPY.filterAudio,
  document: SECONDARY_EXTENDED_COPY.filterDocument,
  canvas: SECONDARY_EXTENDED_COPY.filterCanvas,
});

const SCHEDULED_FILTER_LABELS = Object.freeze({
  all: SECONDARY_EXTENDED_COPY.statusAll,
  active: SECONDARY_EXTENDED_COPY.statusActive,
  paused: SECONDARY_EXTENDED_COPY.statusPaused,
});

const VALID_STYLE_KEYS = new Set(IMAGE_STUDIO_STYLES.map((s) => s.key));
const VALID_OUTPUT_FORMATS = Object.freeze(["image", "gif"]);

function normalizeText(value) {
  return String(value ?? "").trim();
}

function setIconHtml(el, svg) {
  if (el && "innerHTML" in el) {
    el.innerHTML = String(svg || "");
  }
}

function cloneList(list) {
  return Array.isArray(list) ? list.map((item) => ({ ...item })) : [];
}

function generateLocalId(prefix) {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function normalizeLibraryFilter(filter = "all") {
  const key = normalizeText(filter).toLowerCase();
  return LIBRARY_FILTERS.includes(key) ? key : "all";
}

export function normalizeScheduledFilter(status = "all") {
  const key = normalizeText(status).toLowerCase();
  return SCHEDULED_FILTERS.includes(key) ? key : "all";
}

export function sanitizeExternalHttpUrl(rawUrl) {
  const text = normalizeText(rawUrl);
  if (!text) return "";
  try {
    const parsed = new URL(text);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return "";
  } catch {
    return "";
  }
}

export function partitionLibraryItems(items = []) {
  const mediaItems = [];
  const documentItems = [];
  const canvasItems = [];

  if (!Array.isArray(items)) {
    return { mediaItems, documentItems, canvasItems };
  }

  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== "object") continue;
    const kind = normalizeText(raw.kind).toLowerCase();
    if (
      kind === MEDIA_KINDS.IMAGE ||
      kind === MEDIA_KINDS.VIDEO ||
      kind === MEDIA_KINDS.AUDIO
    ) {
      const normalized = normalizeMediaItem(raw, i);
      if (normalized) {
        mediaItems.push({
          ...raw,
          ...normalized,
          itemId: normalizeText(raw.itemId || raw.id || normalized.itemKey),
        });
      }
    } else if (kind === "canvas" || raw.canvasId) {
      canvasItems.push({
        ...raw,
        kind: "canvas",
        itemId: normalizeText(raw.itemId || raw.id || raw.canvasId) || `canvas_${i}`,
        canvasId: normalizeText(raw.canvasId || raw.id || raw.itemId) || `canvas_${i}`,
        title: normalizeText(raw.title || raw.name) || "画布文档",
        language: normalizeText(raw.language),
        cid: normalizeText(raw.cid || raw.conversationId || raw.sourceCid),
      });
    } else {
      documentItems.push({
        ...raw,
        kind: "document",
        itemId: normalizeText(raw.itemId || raw.id) || `doc_${i}`,
        title: normalizeText(raw.title || raw.name) || "未命名文档",
        subtitle: normalizeText(raw.subtitle || raw.description || raw.snippet),
        mimeType: normalizeText(raw.mimeType),
        cid: normalizeText(raw.cid || raw.conversationId || raw.sourceCid),
      });
    }
  }

  return { mediaItems, documentItems, canvasItems };
}

export function validateStudioSseEvent(
  eventData,
  expected = { userId: "", requestId: "", cid: "", strictCid: false },
) {
  if (!eventData || typeof eventData !== "object") return false;
  const expUserId = normalizeText(expected?.userId);
  const expReqId = normalizeText(expected?.requestId);
  const expCid = normalizeText(expected?.cid);
  const strictCid = Boolean(expected?.strictCid);

  if (!expUserId || !expReqId) return false;

  const evUserId = normalizeText(eventData.userId);
  if (!evUserId || evUserId !== expUserId) return false;

  const evReqId = normalizeText(eventData.requestId);
  if (!evReqId || evReqId !== expReqId) return false;

  const evCid = normalizeText(eventData.cid);
  if (expCid) {
    if (!evCid || evCid !== expCid) return false;
  } else if (strictCid && evCid !== "") {
    return false;
  }
  return true;
}

export function buildStudioGeneratePayload(studioState = {}) {
  const promptText = normalizeText(studioState.prompt);
  const aspectRatio = IMAGE_STUDIO_ASPECT_RATIOS.includes(studioState.aspectRatio)
    ? studioState.aspectRatio
    : "1:1";
  const style = VALID_STYLE_KEYS.has(studioState.style) ? studioState.style : "auto";
  const outputFormat = VALID_OUTPUT_FORMATS.includes(studioState.outputFormat)
    ? studioState.outputFormat
    : "image";

  const referenceImages = [];
  const uploads = [];
  const refs = Array.isArray(studioState.references) ? studioState.references : [];

  for (const ref of refs) {
    if (!ref || typeof ref !== "object") continue;
    if (ref.status && ref.status !== "uploaded") continue;

    if (ref.source === "upload" || ref.uploadPath) {
      const uploadPath = normalizeText(ref.uploadPath || ref.remoteFileId);
      if (!uploadPath || /^data:/i.test(uploadPath)) continue;
      uploads.push({
        uploadId: normalizeText(ref.uploadId),
        uploadPath,
        name: normalizeText(ref.name) || "reference.png",
        mimeType: normalizeText(ref.mimeType) || "image/png",
        size: Number.isFinite(Number(ref.size)) && Number(ref.size) >= 0 ? Math.floor(Number(ref.size)) : 0,
      });
      continue;
    }

    const streamUrl = normalizeText(ref.streamUrl);
    const mediaToken = normalizeText(ref.mediaToken) || extractMediaToken(streamUrl);
    if (!mediaToken && !isSafeMediaStreamUrl(streamUrl)) continue;
    referenceImages.push({
      mediaId: normalizeText(ref.mediaId),
      mediaToken,
      streamUrl: isSafeMediaStreamUrl(streamUrl) ? streamUrl : "",
      name: normalizeText(ref.name) || "reference.png",
      sourceCid: normalizeText(ref.sourceCid),
    });
  }

  const model = normalizeText(studioState.model);
  const templateLabel = normalizeText(studioState.selectedTemplateLabel || studioState.templateLabel);

  return {
    prompt: promptText,
    aspectRatio,
    style,
    outputFormat,
    ...(model ? { model } : {}),
    ...(templateLabel ? { templateLabel } : {}),
    referenceImages,
    uploads,
  };
}

const SCHEDULED_REPEAT_OPTIONS = Object.freeze([
  Object.freeze({ value: "daily", label: "每天" }),
  Object.freeze({ value: "once", label: "一次性" }),
  Object.freeze({ value: "hourly", label: "每小时" }),
  Object.freeze({ value: "weekly", label: "每周" }),
  Object.freeze({ value: "monthly", label: "每月" }),
  Object.freeze({ value: "yearly", label: "每年" }),
]);

const SCHEDULED_WEEKDAY_OPTIONS = Object.freeze([
  Object.freeze({ value: "Monday", label: "周一", short: "一" }),
  Object.freeze({ value: "Tuesday", label: "周二", short: "二" }),
  Object.freeze({ value: "Wednesday", label: "周三", short: "三" }),
  Object.freeze({ value: "Thursday", label: "周四", short: "四" }),
  Object.freeze({ value: "Friday", label: "周五", short: "五" }),
  Object.freeze({ value: "Saturday", label: "周六", short: "六" }),
  Object.freeze({ value: "Sunday", label: "周日", short: "日" }),
]);

function formatLocalDateYmd(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatShortTimestamp(value) {
  if (!value) return "";
  const ms = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const dt = new Date(ms);
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return `${m}-${d} ${hh}:${mm}`;
}

function buildScheduleDisplayText({ repeatMode = "daily", runTime = "08:30", runDays = [], runDate = "" } = {}) {
  const mode = normalizeText(repeatMode).toLowerCase() || "daily";
  const timeStr = /^\d{1,2}:\d{2}$/.test(normalizeText(runTime))
    ? normalizeText(runTime)
        .split(":")
        .map((p) => p.padStart(2, "0"))
        .join(":")
    : "08:30";
  if (mode === "hourly") return "每小时";
  if (mode === "once") {
    const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(normalizeText(runDate))
      ? normalizeText(runDate)
      : formatLocalDateYmd();
    return `一次性 ${dateStr} ${timeStr}`;
  }
  if (mode === "weekly") {
    const days = Array.isArray(runDays) && runDays.length > 0 ? runDays : ["Monday"];
    const labels = days
      .map((d) => SCHEDULED_WEEKDAY_OPTIONS.find((opt) => opt.value.toLowerCase() === String(d).toLowerCase())?.label)
      .filter(Boolean);
    const dayPart = labels.length > 0 ? labels.join("、") : "周一";
    return `每${dayPart} ${timeStr}`;
  }
  if (mode === "monthly") return `每月 ${timeStr}`;
  if (mode === "yearly") return `每年 ${timeStr}`;
  return `每天 ${timeStr}`;
}

function inferScheduleFields(task = null) {
  const today = formatLocalDateYmd();
  if (!task || typeof task !== "object") {
    return {
      repeatMode: "daily",
      runTime: "08:30",
      runDays: ["Monday"],
      runDate: today,
      scheduleText: "每天 08:30",
    };
  }
  const rawText = normalizeText(task.schedule || task.cadence || "");
  let repeatMode = normalizeText(task.repeatMode).toLowerCase();
  if (!["once", "hourly", "daily", "weekly", "monthly", "yearly"].includes(repeatMode)) {
    if (/一次性|单次|\bonce\b|\d{4}-\d{2}-\d{2}/i.test(rawText)) repeatMode = "once";
    else if (/每小时|hourly/i.test(rawText)) repeatMode = "hourly";
    else if (/每周|星期|礼拜|周[一二三四五六日天]|weekly/i.test(rawText)) repeatMode = "weekly";
    else if (/每月|monthly/i.test(rawText)) repeatMode = "monthly";
    else if (/每年|yearly/i.test(rawText)) repeatMode = "yearly";
    else repeatMode = "daily";
  }

  let runTime = normalizeText(task.runTime);
  if (!/^\d{1,2}:\d{2}$/.test(runTime)) {
    const m24 = rawText.match(/\b(\d{1,2}):(\d{2})\b/);
    if (m24) {
      runTime = `${m24[1].padStart(2, "0")}:${m24[2]}`;
    } else {
      runTime = "08:30";
    }
  } else {
    runTime = runTime
      .split(":")
      .map((p) => p.padStart(2, "0"))
      .join(":");
  }

  let runDays = Array.isArray(task.runDays)
    ? task.runDays.map((d) => normalizeText(d)).filter(Boolean)
    : [];
  if (runDays.length === 0 && repeatMode === "weekly") {
    const map = [
      [/周一|星期一|礼拜一|\bmon/i, "Monday"],
      [/周二|星期二|礼拜二|\btue/i, "Tuesday"],
      [/周三|星期三|礼拜三|\bwed/i, "Wednesday"],
      [/周四|星期四|礼拜四|\bthu/i, "Thursday"],
      [/周五|星期五|礼拜五|\bfri/i, "Friday"],
      [/周六|星期六|礼拜六|\bsat/i, "Saturday"],
      [/周日|周天|星期日|星期天|礼拜日|礼拜天|\bsun/i, "Sunday"],
    ];
    for (const [re, en] of map) {
      if (re.test(rawText)) runDays.push(en);
    }
  }
  if (runDays.length === 0) runDays = ["Monday"];

  let runDate = normalizeText(task.runDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(runDate)) {
    const dm = rawText.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    runDate = dm ? dm[1] : today;
  }

  return {
    repeatMode,
    runTime,
    runDays,
    runDate,
    scheduleText: rawText || buildScheduleDisplayText({ repeatMode, runTime, runDays, runDate }),
  };
}

function normalizeScheduledTask(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = normalizeText(raw.id ?? raw.taskId);
  if (!id) return null;
  const enabled =
    typeof raw.enabled === "boolean"
      ? raw.enabled
      : normalizeText(raw.status).toLowerCase() !== "paused";
  const status = enabled ? "active" : "paused";
  const title = normalizeText(raw.title ?? raw.name) || "定时任务";
  const promptText = normalizeText(raw.prompt ?? raw.instruction ?? raw.description) || title;
  const schedule = normalizeText(raw.schedule ?? raw.cadence ?? raw.cron ?? raw.frequency);
  const runDays = Array.isArray(raw.runDays)
    ? raw.runDays.map((d) => normalizeText(d)).filter(Boolean)
    : [];
  const runHistory = Array.isArray(raw.runHistory)
    ? raw.runHistory
        .filter((h) => h && normalizeText(h.cid))
        .map((h) => ({
          cid: normalizeText(h.cid),
          triggeredAt: h.triggeredAt || "",
          source: normalizeText(h.source || "scheduled"),
        }))
    : [];
  const lastRunCid = normalizeText(raw.lastRunCid || raw.cid || raw.threadCid);
  const autoDispatchAt =
    Number.isFinite(Number(raw.autoDispatchAt)) && Number(raw.autoDispatchAt) > 0
      ? Number(raw.autoDispatchAt)
      : null;
  return {
    ...raw,
    id,
    title,
    prompt: promptText,
    schedule,
    cadence: normalizeText(raw.cadence ?? schedule),
    subtitle: normalizeText(raw.subtitle),
    completed: Boolean(raw.completed),
    repeatMode: normalizeText(raw.repeatMode).toLowerCase(),
    runTime: normalizeText(raw.runTime),
    runDays,
    runDate: normalizeText(raw.runDate),
    timezone: normalizeText(raw.timezone) || "Asia/Shanghai",
    cid: lastRunCid,
    threadCid: normalizeText(raw.threadCid || raw.cid),
    lastRunCid,
    lastRunAt: raw.lastRunAt || null,
    nextRunAt: raw.nextRunAt || null,
    autoDispatchAt,
    exactMinute: Boolean(raw.exactMinute || autoDispatchAt),
    hasUnreadRun: Boolean(raw.hasUnreadRun),
    runHistory,
    status,
    enabled,
  };
}

function normalizeDailyBrief(raw) {
  const src = raw && typeof raw === "object" && raw.brief && typeof raw.brief === "object"
    ? raw.brief
    : raw;
  if (!src || typeof src !== "object") return null;

  const sections = Array.isArray(src.sections)
    ? src.sections
        .filter((s) => s && typeof s === "object")
        .map((s, idx) => ({
          id: normalizeText(s.id) || `sec_${idx}`,
          title: normalizeText(s.title ?? s.heading) || `简报要点 ${idx + 1}`,
          summary: normalizeText(s.summary ?? s.text ?? s.markdown),
          category: normalizeText(s.category),
          url: sanitizeExternalHttpUrl(s.url),
          cid: normalizeText(s.cid),
        }))
    : [];

  const citations = Array.isArray(src.citations)
    ? src.citations
        .filter((c) => c && typeof c === "object")
        .map((c, idx) => {
          const safeUrl = sanitizeExternalHttpUrl(c.url);
          if (!safeUrl) return null;
          return {
            index: Number.isInteger(Number(c.index)) && Number(c.index) > 0 ? Number(c.index) : idx + 1,
            title: normalizeText(c.title) || normalizeText(c.domain) || "来源",
            url: safeUrl,
            domain: normalizeText(c.domain),
          };
        })
        .filter(Boolean)
    : [];

  const title = normalizeText(src.title) || UI_COPY.nav.dailyBrief;
  const summary = normalizeText(src.summary);
  const isEmpty =
    src.isEmpty === true || (sections.length === 0 && !summary);

  return {
    title,
    summary,
    generatedAt: src.generatedAt ?? null,
    refreshedAt: src.refreshedAt ?? null,
    isEmpty,
    sections,
    citations,
    cid: normalizeText(src.cid),
  };
}

function extractImagesFromStudioEvent(data) {
  if (!data || typeof data !== "object") return [];
  const candidates = [];
  if (Array.isArray(data.media)) candidates.push(...data.media);
  if (Array.isArray(data.items)) candidates.push(...data.items);
  if (Array.isArray(data.images)) candidates.push(...data.images);
  if (data.image && typeof data.image === "object") candidates.push(data.image);
  if (Array.isArray(data.turn?.media)) candidates.push(...data.turn.media);

  const out = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const norm = normalizeMediaItem({ ...candidates[i], kind: candidates[i]?.kind || MEDIA_KINDS.IMAGE }, i);
    if (norm && norm.kind === MEDIA_KINDS.IMAGE) {
      out.push(norm);
    }
  }
  return out;
}

function dedupeImageList(incoming, existing) {
  const result = [];
  const seen = new Set();
  const push = (item) => {
    if (!item || typeof item !== "object") return;
    const key = normalizeText(item.mediaId) || normalizeText(item.streamUrl);
    if (!key || seen.has(key)) return;
    seen.add(key);
    result.push({ ...item });
  };
  for (const item of incoming) push(item);
  for (const item of existing) push(item);
  return result;
}

export function createSecondaryViews(options = {}) {
  const {
    container: initialContainer = null,
    store = defaultAppStore,
    drafts = defaultDraftStore,
    overlays = defaultOverlayManager,
    api = defaultApiClient,
    lightbox = null,
    doc = globalThis.document ?? null,
    win = globalThis.window ?? null,
    initialView = "library",
    autoLoad = true,
    onJumpToChat = null,
    onScheduledRunStarted = null,
    onSubmitToChat = null,
    onOpenCanvas = null,
    onNewChat = null,
    onBack = null,
    onStateChange = null,
  } = options || {};

  let containerEl = initialContainer || null;
  let activeView = SECONDARY_VIEWS.includes(initialView) ? initialView : "library";
  let destroyed = false;
  let mounted = false;

  const viewSeq = {
    library: 0,
    images: 0,
    scheduled: 0,
    "daily-brief": 0,
  };

  const SECONDARY_CACHE_TTL_MS = 90_000;

  const libraryState = {
    filter: "all",
    pendingFilter: "",
    lastFailedFilter: "",
    items: [],
    loaded: false,
    loadedAt: 0,
    loading: false,
    error: null,
  };

  const studioState = {
    prompt: "",
    aspectRatio: "1:1",
    style: "auto",
    outputFormat: "image",
    selectedTemplateKey: "",
    selectedTemplateLabel: "",
    templates: [],
    references: [],
    items: [],
    loaded: false,
    loadedAt: 0,
    loading: false,
    error: null,
    generating: false,
    activeRequestId: "",
    activeCid: "",
    activeStreamHandle: null,
    queueAhead: null,
    statusText: "",
    generationError: null,
    lastGeneratedImages: [],
    lastGeneratedCid: "",
    lastGeneratedText: "",
    recording: false,
  };
  let activeSpeechRecognition = null;

  const scheduledState = {
    filter: "all",
    pendingFilter: "",
    lastFailedFilter: "",
    items: [],
    counts: null,
    unreadCount: 0,
    loaded: false,
    loading: false,
    error: null,
  };
  const runningScheduledIds = new Set();
  let scheduledModalGen = 0;
  let scheduledEditingId = "";
  let scheduledFilterMenuOpen = false;
  let scheduledOpenRowMenuId = "";
  let scheduledQuickDraft = "";
  let scheduledOutsideClickBound = false;

  const handleScheduledDocClick = () => {
    if (!scheduledFilterMenuOpen && !scheduledOpenRowMenuId) return;
    scheduledFilterMenuOpen = false;
    scheduledOpenRowMenuId = "";
    syncScheduledMenusDom();
  };

  function syncScheduledMenusDom() {
    if (!containerEl || typeof containerEl.querySelectorAll !== "function") return;
    const filterMenu = containerEl.querySelector(".gem-sched-filter-menu");
    if (filterMenu) {
      filterMenu.classList?.toggle?.("is-open", scheduledFilterMenuOpen);
    }
    const filterBtn = containerEl.querySelector(".gem-sched-filter-btn");
    if (filterBtn) {
      filterBtn.setAttribute?.("aria-expanded", scheduledFilterMenuOpen ? "true" : "false");
    }
    const rowMenus = containerEl.querySelectorAll(".gem-sched-row-menu");
    for (const m of rowMenus) {
      const id = m.getAttribute?.("data-scheduled-row-menu") || "";
      m.classList?.toggle?.("is-open", Boolean(id && id === scheduledOpenRowMenuId));
    }
  }

  function syncScheduledPaneLayoutClass() {
    if (!containerEl) return;
    const isOpen = activeModalOverlayId === SCHEDULED_MODAL_OVERLAY_ID;
    containerEl.classList?.toggle?.("has-sched-pane", isOpen);
    const shell = containerEl.querySelector?.('.gem-ws-view-shell[data-secondary-view="scheduled"]');
    shell?.classList?.toggle?.("has-sched-pane", isOpen);
    const rows = containerEl.querySelectorAll?.(".gem-sched-row") || [];
    for (const r of rows) {
      const rid = r.getAttribute?.("data-scheduled-id") || "";
      r.classList?.toggle?.("is-selected", Boolean(isOpen && scheduledEditingId && rid === scheduledEditingId));
    }
  }

  const dailyBriefState = {
    brief: null,
    loaded: false,
    loading: false,
    refreshing: false,
    lastFailedAction: "",
    error: null,
  };

  const pendingScheduledIds = new Set();
  let libraryGallery = null;
  let studioGallery = null;
  let activeModalBackdropEl = null;
  let activeModalOverlayId = "";
  let unsubscribeStore = null;
  let lastConsumedRefSignature = "";
  let promptInputEl = null;
  let activeStopMarker = null;
  let pickerLibraryImages = [];
  let pickerLibraryLoaded = false;
  let pickerLibraryLoading = false;

  function getRole() {
    return store.getState().user?.role === "admin" ? "admin" : "user";
  }

  function translateLocalError(err, context = "") {
    return translateError(err, { role: getRole(), context });
  }

  function emitStateChange() {
    if (typeof onStateChange === "function" && !destroyed) {
      try {
        onStateChange(getState());
      } catch {
        // 忽略外部状态订阅异常
      }
    }
  }

  function destroyGalleries() {
    if (libraryGallery) {
      libraryGallery.destroy();
      libraryGallery = null;
    }
    if (studioGallery) {
      studioGallery.destroy();
      studioGallery = null;
    }
  }

  function closeActiveModal(expectedId = "") {
    if (expectedId && activeModalOverlayId && activeModalOverlayId !== expectedId) {
      return;
    }
    const idToClose = activeModalOverlayId;
    activeModalOverlayId = "";
    if (idToClose === SCHEDULED_MODAL_OVERLAY_ID) {
      scheduledEditingId = "";
    }
    if (activeModalBackdropEl) {
      activeModalBackdropEl.remove?.();
      activeModalBackdropEl = null;
    }
    if (idToClose && overlays?.has?.(idToClose)) {
      overlays.unregister(idToClose);
    }
    if (idToClose === SCHEDULED_MODAL_OVERLAY_ID) {
      syncScheduledPaneLayoutClass();
    }
  }

  function closeScheduledModal() {
    closeActiveModal(SCHEDULED_MODAL_OVERLAY_ID);
  }

  function closeReferencePickerModal() {
    closeActiveModal(STUDIO_REF_PICKER_OVERLAY_ID);
  }

  function handleJumpToChat({ cid = "", item = null } = {}) {
    const targetCid = normalizeText(cid || item?.cid);
    if (!targetCid) return;
    if (typeof onJumpToChat === "function") {
      onJumpToChat({ cid: targetCid, item });
      return;
    }
    store.setView("chat");
    store.setActiveConversation(targetCid, { isTemporary: false });
  }

  function handleOpenCanvas(item) {
    if (!item || typeof item !== "object") return;
    const cid = normalizeText(item.cid);
    const canvasPayload = {
      canvasId: normalizeText(item.canvasId || item.itemId || item.id),
      title: normalizeText(item.title),
      language: normalizeText(item.language),
      kind: "document",
      content: String(item.content ?? item.subtitle ?? ""),
      isInteractive: Boolean(item.isInteractive),
    };
    if (typeof onOpenCanvas === "function") {
      onOpenCanvas({ cid, canvas: canvasPayload, item });
      return;
    }
    store.setView("chat");
    if (cid) {
      store.setActiveConversation(cid, { isTemporary: false });
    }
    store.openCanvasPanel(canvasPayload);
  }

  function invalidateCaches({ library = true, images = true } = {}) {
    if (library) {
      libraryState.loaded = false;
      libraryState.loadedAt = 0;
    }
    if (images) {
      studioState.loaded = false;
      studioState.loadedAt = 0;
      pickerLibraryLoaded = false;
    }
  }

  // ===== 1. 我的内容（library） =====
  async function loadLibrary({ filter, force = false } = {}) {
    if (destroyed) return { ok: false, items: [] };
    const prevFilter = libraryState.filter;
    const nextFilter =
      filter !== undefined ? normalizeLibraryFilter(filter) : prevFilter;
    const filterChanged = nextFilter !== prevFilter;
    const cacheFresh =
      libraryState.loaded &&
      libraryState.loadedAt > 0 &&
      Date.now() - libraryState.loadedAt < SECONDARY_CACHE_TTL_MS;

    if (cacheFresh && !force && !filterChanged && !libraryState.error) {
      return { ok: true, items: cloneList(libraryState.items) };
    }

    const seq = ++viewSeq.library;
    libraryState.loading = true;
    libraryState.pendingFilter = nextFilter;
    libraryState.error = null;
    render();

    try {
      const res = await api.getLibrary({ filter: nextFilter });
      if (destroyed || seq !== viewSeq.library) {
        return { ok: false, stale: true, items: [] };
      }
      const rawItems = Array.isArray(res?.items)
        ? res.items
        : Array.isArray(res)
          ? res
          : [];
      libraryState.filter = nextFilter;
      libraryState.pendingFilter = "";
      libraryState.lastFailedFilter = "";
      libraryState.items = rawItems.map((it) => ({ ...it }));
      libraryState.loaded = true;
      libraryState.loadedAt = Date.now();
      libraryState.loading = false;
      libraryState.error = null;
      render();
      emitStateChange();
      return { ok: true, items: cloneList(libraryState.items) };
    } catch (err) {
      if (destroyed || seq !== viewSeq.library) {
        return { ok: false, stale: true, items: [] };
      }
      const translated = translateLocalError(err, "library");
      libraryState.loading = false;
      libraryState.pendingFilter = "";
      libraryState.lastFailedFilter = nextFilter;
      libraryState.error = translated;
      // 加载/切换筛选失败完整保留原 filter 与既有已加载内容，绝不清空列表
      render();
      emitStateChange();
      return { ok: false, items: cloneList(libraryState.items), error: translated };
    }
  }

  async function setLibraryFilter(filter) {
    const normalized = normalizeLibraryFilter(filter);
    return loadLibrary({ filter: normalized, force: true });
  }

  // ===== 2. 图像创作台（images） =====
  async function loadImagesStudio({ force = false } = {}) {
    if (destroyed) return { ok: false, items: [] };
    const cacheFresh =
      studioState.loaded &&
      studioState.loadedAt > 0 &&
      Date.now() - studioState.loadedAt < SECONDARY_CACHE_TTL_MS;
    if (cacheFresh && !force && !studioState.error) {
      return { ok: true, items: cloneList(studioState.items) };
    }

    const seq = ++viewSeq.images;
    studioState.loading = true;
    studioState.error = null;
    render();

    try {
      const res = await api.getImagesStudio();
      if (destroyed || seq !== viewSeq.images) {
        return { ok: false, stale: true, items: [] };
      }
      const rawItems = Array.isArray(res?.items)
        ? res.items
        : Array.isArray(res)
          ? res
          : [];
      const normalized = rawItems
        .map((it, idx) => normalizeMediaItem({ ...it, kind: MEDIA_KINDS.IMAGE }, idx))
        .filter(Boolean);
      const rawTemplates = Array.isArray(res?.templates) ? res.templates : [];
      const normalizedTemplates = rawTemplates
        .map((tpl, idx) => {
          const label = normalizeText(tpl?.label);
          const streamUrl = normalizeText(tpl?.streamUrl);
          if (!label || !isSafeMediaStreamUrl(streamUrl)) return null;
          return {
            key: normalizeText(tpl?.key) || `tpl_${idx + 1}`,
            label,
            streamUrl,
          };
        })
        .filter(Boolean);
      if (normalizedTemplates.length > 0) {
        studioState.templates = normalizedTemplates;
      }
      studioState.items = dedupeImageList(normalized, []);
      studioState.loaded = true;
      studioState.loadedAt = Date.now();
      studioState.loading = false;
      studioState.error = null;
      render();
      emitStateChange();
      return { ok: true, items: cloneList(studioState.items), templates: cloneList(studioState.templates) };
    } catch (err) {
      if (destroyed || seq !== viewSeq.images) {
        return { ok: false, stale: true, items: [] };
      }
      const translated = translateLocalError(err, "images");
      studioState.loading = false;
      studioState.error = translated;
      // 保留既有作品集
      render();
      emitStateChange();
      return { ok: false, items: cloneList(studioState.items), error: translated };
    }
  }

  function setStudioPrompt(text) {
    studioState.prompt = String(text ?? "");
    emitStateChange();
  }

  function setStudioAspectRatio(aspectRatio) {
    if (!IMAGE_STUDIO_ASPECT_RATIOS.includes(aspectRatio)) return;
    studioState.aspectRatio = aspectRatio;
    render();
    emitStateChange();
  }

  function setStudioStyle(style) {
    if (!VALID_STYLE_KEYS.has(style)) return;
    studioState.style = style;
    render();
    emitStateChange();
  }

  function setStudioOutputFormat(format) {
    if (!VALID_OUTPUT_FORMATS.includes(format)) return;
    studioState.outputFormat = format;
    render();
    emitStateChange();
  }

  function addReferenceFromMedia(mediaOrPayload) {
    if (!mediaOrPayload || typeof mediaOrPayload !== "object") {
      return { added: false, reason: "invalid" };
    }

    let payload = buildRemixReferencePayload(mediaOrPayload, {
      cid: mediaOrPayload.sourceCid || mediaOrPayload.cid || "",
    });
    if (!payload) {
      const directToken = normalizeText(mediaOrPayload.mediaToken || mediaOrPayload.token);
      const streamUrl = normalizeText(mediaOrPayload.streamUrl);
      if (!directToken && !isSafeMediaStreamUrl(streamUrl)) {
        return { added: false, reason: "unsafe_url" };
      }
      payload = {
        mediaId: normalizeText(mediaOrPayload.mediaId),
        mediaToken: directToken || extractMediaToken(streamUrl),
        streamUrl: isSafeMediaStreamUrl(streamUrl) ? streamUrl : "",
        name: normalizeText(mediaOrPayload.name || mediaOrPayload.alt) || "reference.png",
        mimeType: normalizeText(mediaOrPayload.mimeType) || "image/png",
        sourceCid: normalizeText(mediaOrPayload.sourceCid || mediaOrPayload.cid),
        status: "uploaded",
      };
    }

    const dedupKey = payload.mediaToken || payload.mediaId || payload.streamUrl;
    const duplicate = studioState.references.some(
      (r) =>
        (payload.mediaToken && r.mediaToken === payload.mediaToken) ||
        (payload.mediaId && r.mediaId === payload.mediaId) ||
        (payload.streamUrl && r.streamUrl === payload.streamUrl),
    );
    if (duplicate) {
      if (activeView !== "images") {
        activeView = "images";
        store.setView("images");
      }
      render();
      return { added: false, reason: "duplicate" };
    }

    if (studioState.references.length >= IMAGE_STUDIO_MAX_REFERENCES) {
      overlays?.toast?.(UI_COPY.feedback.unsupportedFile, { type: "warning" });
      return { added: false, reason: "limit_exceeded" };
    }

    const refKey = `ref_tok_${dedupKey || generateLocalId("ref")}`;
    studioState.references.push({
      refKey,
      source: "media_token",
      mediaId: payload.mediaId,
      mediaToken: payload.mediaToken,
      streamUrl: payload.streamUrl,
      name: payload.name || "reference.png",
      mimeType: payload.mimeType || "image/png",
      sourceCid: payload.sourceCid || "",
      status: "uploaded",
      progress: 100,
      error: null,
    });

    if (activeView !== "images") {
      activeView = "images";
      if (store.getState().view !== "images") {
        store.setView("images");
      }
    }
    render();
    emitStateChange();
    return { added: true, refKey };
  }

  async function uploadReferenceFile(file) {
    if (!file || typeof file !== "object") {
      return { ok: false, uploadId: "", error: { message: UI_COPY.feedback.unsupportedFile } };
    }
    if (studioState.references.length >= IMAGE_STUDIO_MAX_REFERENCES) {
      return { ok: false, uploadId: "", error: { message: UI_COPY.feedback.unsupportedFile } };
    }

    const fileSize = Number(file.size ?? 0);
    if (Number.isFinite(fileSize) && fileSize > MAX_UPLOAD_BYTES) {
      const translated = translateLocalError(
        { status: 413, code: "UNSUPPORTED_FILE", message: UI_COPY.feedback.unsupportedFile },
        "upload",
      );
      overlays?.toast?.(translated.message, { type: "error" });
      return { ok: false, uploadId: "", error: translated };
    }

    const uploadId = generateUploadId();
    const refKey = `ref_upl_${uploadId}`;
    const entry = {
      refKey,
      source: "upload",
      uploadId,
      uploadPath: "",
      name: normalizeText(file.name) || "reference.png",
      mimeType: normalizeText(file.type) || "image/png",
      size: Number.isFinite(fileSize) && fileSize >= 0 ? Math.floor(fileSize) : 0,
      progress: 0,
      progressLabel: formatUploadProgress(0),
      status: "uploading",
      error: null,
      fileRef: file,
      handle: null,
      cancelled: false,
    };

    studioState.references.push(entry);
    render();
    emitStateChange();

    const uploadHandle = api.uploadFileStream(file, {
      uploadId,
      filename: entry.name,
      mimeType: entry.mimeType,
      size: entry.size,
      role: getRole(),
      onProgress: (info) => {
        if (destroyed || entry.cancelled) return;
        const pct = Number.isFinite(Number(info?.percent)) ? Number(info.percent) : 0;
        entry.progress = pct;
        entry.progressLabel = formatUploadProgress(pct);
        render();
        emitStateChange();
      },
    });
    entry.handle = uploadHandle;
    entry.uploadId = uploadHandle?.uploadId || uploadId;

    try {
      const res = await uploadHandle.promise;
      if (destroyed || entry.cancelled) {
        return { ok: false, uploadId: entry.uploadId, cancelled: true };
      }
      entry.status = "uploaded";
      entry.progress = 100;
      entry.progressLabel = formatUploadProgress(100);
      entry.uploadPath = normalizeText(
        res?.uploadPath ?? res?.remoteFileId ?? res?.path ?? res?.file?.uploadPath,
      );
      entry.error = null;
      entry.handle = null;
      render();
      emitStateChange();
      return {
        ok: true,
        uploadId: entry.uploadId,
        item: {
          refKey: entry.refKey,
          uploadId: entry.uploadId,
          uploadPath: entry.uploadPath,
          name: entry.name,
          mimeType: entry.mimeType,
          size: entry.size,
          status: entry.status,
        },
      };
    } catch (err) {
      entry.handle = null;
      if (destroyed || entry.cancelled || err?.cancelled) {
        return { ok: false, uploadId: entry.uploadId, cancelled: true };
      }
      const translated = translateLocalError(err, "upload");
      entry.status = "error";
      entry.error = translated;
      render();
      emitStateChange();
      return { ok: false, uploadId: entry.uploadId, error: translated };
    }
  }

  async function cancelReferenceUpload(uploadId) {
    const targetId = normalizeText(uploadId);
    if (!targetId) return;
    const idx = studioState.references.findIndex((r) => r.uploadId === targetId);
    if (idx < 0) return;

    const entry = studioState.references[idx];
    entry.cancelled = true;
    studioState.references.splice(idx, 1);
    render();
    emitStateChange();

    try {
      if (entry.handle && typeof entry.handle.cancel === "function") {
        await entry.handle.cancel();
      } else if (typeof api.cancelFileUpload === "function") {
        await api.cancelFileUpload(targetId);
      }
    } catch {
      // 免拦取消上传：忽略后端已结束或网络清理异常
    }
  }

  async function retryReferenceUpload(uploadId) {
    const targetId = normalizeText(uploadId);
    const idx = studioState.references.findIndex((r) => r.uploadId === targetId);
    if (idx < 0) {
      return { ok: false, uploadId: "", error: { message: "未找到待重试的参考图" } };
    }
    const entry = studioState.references[idx];
    const fileRef = entry.fileRef;
    studioState.references.splice(idx, 1);
    render();
    if (!fileRef) {
      return { ok: false, uploadId: "", error: { message: UI_COPY.feedback.unsupportedFile } };
    }
    return uploadReferenceFile(fileRef);
  }

  function removeReferenceItem(refKey) {
    const target = normalizeText(refKey);
    const idx = studioState.references.findIndex(
      (r) => r.refKey === target || r.uploadId === target || r.mediaId === target,
    );
    if (idx < 0) return;
    const entry = studioState.references[idx];
    if (entry.status === "uploading" && entry.uploadId) {
      void cancelReferenceUpload(entry.uploadId);
      return;
    }
    studioState.references.splice(idx, 1);
    lastConsumedRefSignature = "";
    render();
    emitStateChange();
  }

  function collectReferencePickerCandidates() {
    const libraryImages = partitionLibraryItems(libraryState.items).mediaItems.filter(
      (it) => it.kind === MEDIA_KINDS.IMAGE,
    );
    const merged = dedupeImageList(
      studioState.items,
      dedupeImageList(libraryImages, pickerLibraryImages),
    );
    return merged.filter((imgItem) => isSafeMediaStreamUrl(imgItem.streamUrl));
  }

  function populateReferencePickerBody(body) {
    if (!body || !doc || typeof doc.createElement !== "function") return;
    body.innerHTML = "";
    const candidates = collectReferencePickerCandidates();
    if (candidates.length === 0) {
      const emptyMsg = doc.createElement("p");
      emptyMsg.className = "gem-ws-meta-sub";
      emptyMsg.textContent = UI_COPY.emptyStates.noImages;
      body.appendChild(emptyMsg);
      return;
    }

    for (const imgItem of candidates) {
      if (!isSafeMediaStreamUrl(imgItem.streamUrl)) continue;
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "gem-ws-picker-tile";
      btn.setAttribute("data-picker-media-id", imgItem.mediaId || imgItem.itemKey);

      const thumb = doc.createElement("img");
      thumb.src = imgItem.streamUrl;
      thumb.alt = imgItem.alt || UI_COPY.nav.images;
      thumb.className = "gem-ws-picker-thumb";
      const caption = doc.createElement("span");
      caption.className = "gem-ws-picker-caption";
      caption.textContent = imgItem.prompt || imgItem.title || imgItem.alt || UI_COPY.nav.images;

      btn.appendChild(thumb);
      btn.appendChild(caption);
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        addReferenceFromMedia(imgItem);
        closeReferencePickerModal();
      });
      body.appendChild(btn);
    }
  }

  function openReferencePickerModal() {
    closeActiveModal();
    activeModalOverlayId = STUDIO_REF_PICKER_OVERLAY_ID;

    let backdropEl = null;
    let bodyEl = null;
    if (doc && typeof doc.createElement === "function") {
      const backdrop = doc.createElement("div");
      backdrop.className = "gem-ws-modal-backdrop";
      backdrop.setAttribute("data-overlay-backdrop", STUDIO_REF_PICKER_OVERLAY_ID);
      backdrop.setAttribute("data-studio-ref-picker", "true");

      const card = doc.createElement("div");
      card.className = "gem-ws-modal-card";
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "true");

      const header = doc.createElement("div");
      header.className = "gem-ws-modal-header";
      const titleEl = doc.createElement("h3");
      titleEl.className = "gem-ws-modal-title";
      titleEl.textContent = SECONDARY_EXTENDED_COPY.addReferenceImage;
      const closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "gem-ws-icon-btn";
      closeBtn.setAttribute("aria-label", UI_COPY.workspace.close);
      setIconHtml(closeBtn, Icons.close);
      closeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeReferencePickerModal();
      });
      header.appendChild(titleEl);
      header.appendChild(closeBtn);

      const body = doc.createElement("div");
      body.className = "gem-ws-picker-grid";
      bodyEl = body;
      populateReferencePickerBody(body);

      card.appendChild(header);
      card.appendChild(body);
      backdrop.appendChild(card);
      const host = doc.body || containerEl;
      host?.appendChild?.(backdrop);
      activeModalBackdropEl = backdrop;
      backdropEl = backdrop;
    }

    overlays?.register?.({
      id: STUDIO_REF_PICKER_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: false,
      backdropEl,
      onClose: () => {
        activeModalOverlayId = "";
        if (activeModalBackdropEl) {
          activeModalBackdropEl.remove?.();
          activeModalBackdropEl = null;
        }
      },
    });

    // 若我的内容尚未拉取，非阻塞懒加载图片令牌并合并呈现
    if (
      !libraryState.loaded &&
      !pickerLibraryLoaded &&
      !pickerLibraryLoading &&
      typeof api.getLibrary === "function"
    ) {
      pickerLibraryLoading = true;
      void Promise.resolve(api.getLibrary({ filter: "image" }))
        .then((res) => {
          pickerLibraryLoading = false;
          pickerLibraryLoaded = true;
          if (destroyed) return;
          const rawItems = Array.isArray(res?.items)
            ? res.items
            : Array.isArray(res)
              ? res
              : [];
          pickerLibraryImages = partitionLibraryItems(rawItems).mediaItems.filter(
            (it) => it.kind === MEDIA_KINDS.IMAGE && isSafeMediaStreamUrl(it.streamUrl),
          );
          if (activeModalOverlayId === STUDIO_REF_PICKER_OVERLAY_ID && bodyEl) {
            populateReferencePickerBody(bodyEl);
          }
        })
        .catch(() => {
          pickerLibraryLoading = false;
        });
    }
  }

  async function generateImage({ cid = "" } = {}) {
    if (destroyed) {
      return { ok: false, requestId: "", images: [] };
    }
    if (studioState.generating) {
      return { ok: false, busy: true, requestId: studioState.activeRequestId, images: [] };
    }
    const activeModel = normalizeText(store.getState().model);
    const basePayload = buildStudioGeneratePayload({
      ...studioState,
      ...(activeModel ? { model: activeModel } : {}),
    });
    if (!basePayload.prompt) {
      return { ok: false, requestId: "", images: [], error: { message: "请输入图像描述提示词" } };
    }
    if (studioState.references.some((r) => r.status === "uploading")) {
      return { ok: false, requestId: "", images: [], error: { message: "请等待参考图流式上传完成" } };
    }

    // 1:1 复刻官网 Create images 交互：提交后直接进入实时对话流页面（#/chat/<cid>），不在创作台堆叠重复卡片
    if (typeof onSubmitToChat === "function") {
      const handoffPayload = {
        ...basePayload,
        ...(cid ? { cid: normalizeText(cid) } : {}),
        referencesPreview: studioState.references.map((r) => ({
          name: r.name,
          streamUrl: r.streamUrl || "",
          mimeType: r.mimeType || "image/png",
        })),
      };
      const handoffRes = await onSubmitToChat(handoffPayload);
      if (handoffRes && handoffRes.ok !== false) {
        studioState.prompt = "";
        studioState.references = [];
        studioState.selectedTemplateKey = "";
        studioState.selectedTemplateLabel = "";
        studioState.generationError = null;
        studioState.statusText = "";
        invalidateCaches({ library: true, images: true });
        render();
        emitStateChange();
      }
      return handoffRes;
    }

    const requestId = generateRequestId();
    const expectedUserId = normalizeText(store.getState().user?.id);
    if (!expectedUserId) {
      return {
        ok: false,
        requestId: "",
        images: [],
        error: translateLocalError({ status: 401, code: "FORBIDDEN" }, "images_generate"),
      };
    }

    let boundCid = normalizeText(cid);
    const receivedImages = [];
    let streamError = null;
    let stoppedByUser = false;

    const markStopped = () => {
      stoppedByUser = true;
    };
    activeStopMarker = markStopped;

    studioState.generating = true;
    studioState.activeRequestId = requestId;
    studioState.activeCid = boundCid;
    studioState.queueAhead = null;
    studioState.statusText = UI_COPY.streaming.generatingImage;
    studioState.generationError = null;
    studioState.lastGeneratedImages = [];
    studioState.lastGeneratedCid = "";
    studioState.lastGeneratedText = "";
    render();
    emitStateChange();

    const streamHandle = api.generateStudioImage(
      {
        ...basePayload,
        requestId,
        ...(boundCid ? { cid: boundCid } : {}),
      },
      {
        allowReconnect: false,
        role: getRole(),
        validateEvent: (data) => {
          if (
            destroyed ||
            stoppedByUser ||
            !studioState.generating ||
            studioState.activeRequestId !== requestId
          ) {
            return false;
          }
          const liveUserId = normalizeText(store.getState().user?.id);
          if (!liveUserId || liveUserId !== expectedUserId) {
            return false;
          }
          const valid = validateStudioSseEvent(data, {
            userId: expectedUserId,
            requestId,
            cid: boundCid,
          });
          if (!valid) return false;
          const evCid = normalizeText(data?.cid);
          if (!boundCid && evCid) {
            boundCid = evCid;
            studioState.activeCid = evCid;
            studioState.lastGeneratedCid = evCid;
          }
          return true;
        },
        onEvent: (frame) => {
          if (
            destroyed ||
            stoppedByUser ||
            !studioState.generating ||
            studioState.activeRequestId !== requestId
          ) {
            return;
          }
          const liveUserId = normalizeText(store.getState().user?.id);
          if (!liveUserId || liveUserId !== expectedUserId) return;

          const evName = frame?.event || "message";
          const data = frame?.data;

          if (evName === "queue" && data && typeof data === "object") {
            const ahead = Number(data.ahead ?? data.aheadCount ?? data.position ?? 0);
            studioState.queueAhead = Number.isFinite(ahead) && ahead >= 0 ? ahead : 0;
            studioState.statusText = formatQueueWaiting(studioState.queueAhead);
            render();
            emitStateChange();
            return;
          }

          if (evName === "status" || evName === "thinking") {
            studioState.queueAhead = null;
            studioState.statusText =
              normalizeText(data?.message || data?.statusText || data?.text) ||
              UI_COPY.streaming.generatingImage;
            render();
            emitStateChange();
            return;
          }

          if (evName === "delta" && data && typeof data === "object") {
            const piece = String(data.delta ?? data.text ?? "");
            if (piece) {
              if (data.reset) {
                studioState.lastGeneratedText = piece;
              } else {
                const start = Number.isInteger(data.replaceFrom) && data.replaceFrom >= 0
                  ? data.replaceFrom
                  : studioState.lastGeneratedText.length;
                studioState.lastGeneratedText = studioState.lastGeneratedText.slice(0, start) + piece;
              }
            }
            return;
          }

          if (evName === "media" || evName === "done") {
            const batch = extractImagesFromStudioEvent(data);
            if (batch.length > 0) {
              for (const img of batch) {
                receivedImages.push(img);
              }
              studioState.lastGeneratedImages = dedupeImageList(receivedImages, []);
              studioState.items = dedupeImageList(batch, studioState.items);
              render();
              emitStateChange();
            }
          }
        },
        onError: (err, translated) => {
          if (
            destroyed ||
            stoppedByUser ||
            !studioState.generating ||
            studioState.activeRequestId !== requestId
          ) {
            return;
          }
          streamError = translated || translateLocalError(err, "images_generate");
          studioState.generationError = streamError;
          studioState.statusText = "";
        },
        onDone: (data) => {
          if (
            destroyed ||
            stoppedByUser ||
            !studioState.generating ||
            studioState.activeRequestId !== requestId
          ) {
            return;
          }
          const liveUserId = normalizeText(store.getState().user?.id);
          if (!liveUserId || liveUserId !== expectedUserId) return;
          if (data?.stopped === true) {
            stoppedByUser = true;
          }
          const doneCid = normalizeText(data?.cid || boundCid);
          if (doneCid) {
            boundCid = doneCid;
            studioState.lastGeneratedCid = doneCid;
          }
          const finalMd = normalizeText(data?.turn?.markdown);
          if (finalMd) {
            studioState.lastGeneratedText = finalMd;
          }
          const finalBatch = extractImagesFromStudioEvent(data);
          if (finalBatch.length > 0) {
            for (const img of finalBatch) receivedImages.push(img);
            studioState.lastGeneratedImages = dedupeImageList(receivedImages, []);
            studioState.items = dedupeImageList(finalBatch, studioState.items);
          }
        },
      },
    );

    studioState.activeStreamHandle = streamHandle;

    try {
      await streamHandle.done;
    } catch (err) {
      if (!stoppedByUser && !streamError) {
        streamError = translateLocalError(err, "images_generate");
        studioState.generationError = streamError;
        studioState.statusText = "";
      }
    } finally {
      if (activeStopMarker === markStopped) {
        activeStopMarker = null;
      }
      if (studioState.activeRequestId === requestId) {
        if (!studioState.generating) {
          stoppedByUser = true;
        }
        studioState.generating = false;
        studioState.activeStreamHandle = null;
        studioState.activeRequestId = "";
        studioState.activeCid = "";
        studioState.queueAhead = null;
        if (!stoppedByUser) {
          studioState.statusText = "";
        }
      }
      render();
      emitStateChange();
    }

    if (stoppedByUser) {
      return {
        ok: true,
        stopped: true,
        requestId,
        images: dedupeImageList(receivedImages, []),
      };
    }

    if (streamError) {
      return {
        ok: false,
        requestId,
        images: dedupeImageList(receivedImages, []),
        error: streamError,
      };
    }

    return {
      ok: true,
      requestId,
      images: dedupeImageList(receivedImages, []),
    };
  }

  async function stopImageGeneration() {
    const reqId = studioState.activeRequestId;
    const activeCid = studioState.activeCid;
    const handle = studioState.activeStreamHandle;
    if (!studioState.generating && !reqId && !handle) return;

    if (typeof activeStopMarker === "function") {
      activeStopMarker();
      activeStopMarker = null;
    }

    studioState.generating = false;
    studioState.activeStreamHandle = null;
    studioState.activeRequestId = "";
    studioState.activeCid = "";
    studioState.queueAhead = null;
    studioState.statusText = UI_COPY.streaming.stoppedRetained;

    try {
      handle?.abort?.("USER_STOP");
    } catch {
      // 忽略中止异常
    }

    try {
      await api.stopGeneration({ requestId: reqId, cid: activeCid });
    } catch {
      // 停止接口幂等兜底，绝不阻塞
    }

    overlays?.toast?.(UI_COPY.streaming.stoppedRetained, { type: "info" });
    render();
    emitStateChange();
  }

  function insertItemAt(list, item, index) {
    const copy = cloneList(list);
    const pos = Number.isInteger(index) && index >= 0 ? Math.min(index, copy.length) : 0;
    copy.splice(pos, 0, { ...item });
    return copy;
  }

  // ===== 3. 定时任务（scheduled） =====
  function syncScheduledUnreadCount(explicitCount = undefined) {
    const next =
      typeof explicitCount === "number" && Number.isFinite(explicitCount)
        ? Math.max(0, Math.floor(explicitCount))
        : scheduledState.items.filter((t) => t?.hasUnreadRun).length;
    scheduledState.unreadCount = next;
    store?.setUnreadScheduledCount?.(next);
  }

  function recomputeScheduledCounts(explicitCounts = null) {
    if (explicitCounts && typeof explicitCounts === "object") {
      scheduledState.counts = {
        all: Math.max(0, Number(explicitCounts.all) || 0),
        active: Math.max(0, Number(explicitCounts.active) || 0),
        paused: Math.max(0, Number(explicitCounts.paused) || 0),
      };
      return;
    }
    if (scheduledState.filter === "all") {
      scheduledState.counts = {
        all: scheduledState.items.length,
        active: scheduledState.items.filter((t) => t.enabled).length,
        paused: scheduledState.items.filter((t) => !t.enabled).length,
      };
    }
  }

  async function loadScheduledTasks({ status, force = false, refresh = false } = {}) {
    if (destroyed) return { ok: false, items: [] };
    const prevFilter = scheduledState.filter;
    const nextFilter =
      status !== undefined ? normalizeScheduledFilter(status) : prevFilter;
    const filterChanged = nextFilter !== prevFilter;

    if (scheduledState.loaded && !force && !refresh && !filterChanged && !scheduledState.error) {
      return { ok: true, items: cloneList(scheduledState.items) };
    }

    const seq = ++viewSeq.scheduled;
    scheduledState.loading = true;
    scheduledState.pendingFilter = nextFilter;
    scheduledState.error = null;
    render();

    try {
      const res = await api.listScheduledTasks({
        status: nextFilter,
        ...(refresh ? { refresh: true } : {}),
      });
      if (destroyed || seq !== viewSeq.scheduled) {
        return { ok: false, stale: true, items: [] };
      }
      const rawItems = Array.isArray(res?.items)
        ? res.items
        : Array.isArray(res?.tasks)
          ? res.tasks
          : Array.isArray(res)
            ? res
            : [];
      scheduledState.filter = nextFilter;
      scheduledState.pendingFilter = "";
      scheduledState.lastFailedFilter = "";
      scheduledState.items = rawItems.map(normalizeScheduledTask).filter(Boolean);
      recomputeScheduledCounts(res?.counts || null);
      syncScheduledUnreadCount(typeof res?.unreadCount === "number" ? res.unreadCount : undefined);
      scheduledState.loaded = true;
      scheduledState.loading = false;
      scheduledState.error = null;
      render();
      emitStateChange();
      return { ok: true, items: cloneList(scheduledState.items) };
    } catch (err) {
      if (destroyed || seq !== viewSeq.scheduled) {
        return { ok: false, stale: true, items: [] };
      }
      const translated = translateLocalError(err, "scheduled");
      scheduledState.loading = false;
      scheduledState.pendingFilter = "";
      scheduledState.lastFailedFilter = nextFilter;
      scheduledState.error = translated;
      // 加载/切换筛选失败完整保留原 filter 与既有列表
      render();
      emitStateChange();
      return { ok: false, items: cloneList(scheduledState.items), error: translated };
    }
  }

  async function setScheduledFilter(status) {
    const normalized = normalizeScheduledFilter(status);
    return loadScheduledTasks({ status: normalized, force: true });
  }

  function openScheduledModal(taskOrNull = null) {
    closeActiveModal();
    scheduledFilterMenuOpen = false;
    scheduledOpenRowMenuId = "";
    syncScheduledMenusDom();

    const seed = taskOrNull && typeof taskOrNull === "object" ? taskOrNull : null;
    const editing = seed && normalizeText(seed.id) ? seed : null;
    const modalGen = ++scheduledModalGen;
    activeModalOverlayId = SCHEDULED_MODAL_OVERLAY_ID;
    scheduledEditingId = editing ? editing.id : "__create__";

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      const initialFields = inferScheduleFields(seed);
      let currentRepeat = initialFields.repeatMode;
      let currentDays = [...initialFields.runDays];
      let manualScheduleDirty = false;
      let promptDirty = false;
      let formDirty = !editing;
      let paneMenuOpen = false;

      // 1:1 复刻官网 Scheduled 右侧滑出侧栏（01c / 01d / 01e），零厚重居中灰黑弹窗
      const backdrop = doc.createElement("div");
      backdrop.className = "gem-sched-drawer-host";
      backdrop.setAttribute("data-overlay-backdrop", SCHEDULED_MODAL_OVERLAY_ID);
      backdrop.setAttribute("data-scheduled-modal", editing ? "edit" : "create");

      // 移动端点击遮罩可收起右侧抽屉
      const mobileScrim = doc.createElement("div");
      mobileScrim.className = "gem-sched-drawer-scrim";
      mobileScrim.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeScheduledModal();
      });
      backdrop.appendChild(mobileScrim);

      const card = doc.createElement("aside");
      card.className = "gem-sched-drawer-card";
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "false");

      // 顶栏：隐藏语义标题（兼容无障碍与单测）+ 右侧 ⋮ 更多菜单（编辑态）与 × 关闭按钮
      const header = doc.createElement("div");
      header.className = "gem-sched-pane-top";

      const titleEl = doc.createElement("h3");
      titleEl.className = "gem-ws-modal-title gem-ws-sr-only";
      titleEl.textContent = editing
        ? SECONDARY_EXTENDED_COPY.editScheduledTask
        : UI_COPY.workspace.newScheduledTask;
      header.appendChild(titleEl);

      const topActions = doc.createElement("div");
      topActions.className = "gem-sched-pane-top-actions";

      let paneMenuEl = null;
      if (editing) {
        const overflowWrap = doc.createElement("div");
        overflowWrap.className = "gem-sched-menu-wrap";

        const moreBtn = doc.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "gem-sched-pane-ico-btn";
        moreBtn.setAttribute("aria-label", "更多操作");
        moreBtn.setAttribute("data-scheduled-pane-more", editing.id);
        setIconHtml(moreBtn, Icons.dotsVertical);

        paneMenuEl = doc.createElement("div");
        paneMenuEl.className = "gem-sched-pane-menu";
        paneMenuEl.setAttribute("role", "menu");

        const toggleItem = doc.createElement("button");
        toggleItem.type = "button";
        toggleItem.className = "gem-sched-menu-item";
        toggleItem.setAttribute("role", "menuitem");
        toggleItem.innerHTML = `<span class="gem-ws-icon">${editing.enabled ? Icons.pauseOutline : Icons.playOutline}</span><span>${editing.enabled ? "暂停" : "恢复"}</span>`;
        toggleItem.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          paneMenuOpen = false;
          paneMenuEl?.classList?.remove?.("is-open");
          closeScheduledModal();
          void toggleScheduledTask(editing.id);
        });

        const runItem = doc.createElement("button");
        runItem.type = "button";
        runItem.className = "gem-sched-menu-item";
        runItem.setAttribute("role", "menuitem");
        runItem.innerHTML = `<span class="gem-ws-icon">${Icons.playOutline}</span><span>立即执行</span>`;
        runItem.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          paneMenuOpen = false;
          paneMenuEl?.classList?.remove?.("is-open");
          closeScheduledModal();
          void runScheduledTaskNow(editing.id);
        });

        const delItem = doc.createElement("button");
        delItem.type = "button";
        delItem.className = "gem-sched-menu-item is-danger";
        delItem.setAttribute("role", "menuitem");
        delItem.innerHTML = `<span class="gem-ws-icon">${Icons.trash}</span><span>删除</span>`;
        delItem.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          paneMenuOpen = false;
          paneMenuEl?.classList?.remove?.("is-open");
          closeScheduledModal();
          void deleteScheduledTask(editing.id);
        });

        paneMenuEl.appendChild(toggleItem);
        paneMenuEl.appendChild(runItem);
        paneMenuEl.appendChild(delItem);

        moreBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          paneMenuOpen = !paneMenuOpen;
          paneMenuEl?.classList?.toggle?.("is-open", paneMenuOpen);
        });

        overflowWrap.appendChild(moreBtn);
        overflowWrap.appendChild(paneMenuEl);
        topActions.appendChild(overflowWrap);
      }

      const closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "gem-sched-pane-ico-btn";
      closeBtn.setAttribute("aria-label", UI_COPY.workspace.close);
      setIconHtml(closeBtn, Icons.close);
      closeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeScheduledModal();
      });
      topActions.appendChild(closeBtn);
      header.appendChild(topActions);

      const form = doc.createElement("form");
      form.className = "gem-sched-pane-form";
      form.addEventListener("click", () => {
        if (paneMenuOpen) {
          paneMenuOpen = false;
          paneMenuEl?.classList?.remove?.("is-open");
        }
      });

      const bodyScroll = doc.createElement("div");
      bodyScroll.className = "gem-sched-pane-body";

      // 1. 胶囊标题输入框（Name your schedule）
      const titleInput = doc.createElement("input");
      titleInput.type = "text";
      titleInput.name = "title";
      titleInput.className = "gem-sched-pane-title-input";
      titleInput.value = seed?.title || "";
      titleInput.setAttribute("placeholder", "给定时任务起个名字");
      titleInput.setAttribute("data-scheduled-title-input", "true");
      bodyScroll.appendChild(titleInput);

      // 2. Plan 执行计划文本域
      const planGroup = doc.createElement("div");
      planGroup.className = "gem-sched-pane-group";
      const promptLabel = doc.createElement("label");
      promptLabel.className = "gem-sched-pane-label";
      promptLabel.textContent = "计划";
      const promptTextarea = doc.createElement("textarea");
      promptTextarea.name = "prompt";
      promptTextarea.className = "gem-sched-pane-textarea";
      promptTextarea.value = seed?.prompt || "";
      promptTextarea.setAttribute("rows", "4");
      promptTextarea.setAttribute("placeholder", "描述执行计划");
      promptTextarea.setAttribute("data-scheduled-prompt-input", "true");
      planGroup.appendChild(promptLabel);
      planGroup.appendChild(promptTextarea);
      bodyScroll.appendChild(planGroup);

      // 3. Frequency 分组浅灰圆角卡（Repeat / Days / Date / Time）
      const freqGroup = doc.createElement("div");
      freqGroup.className = "gem-sched-pane-group";
      const freqLabel = doc.createElement("div");
      freqLabel.className = "gem-sched-pane-label";
      freqLabel.textContent = "频率";

      const freqCard = doc.createElement("div");
      freqCard.className = "gem-sched-freq-card";

      const repeatRow = doc.createElement("div");
      repeatRow.className = "gem-sched-freq-row";
      const repeatLabel = doc.createElement("label");
      repeatLabel.className = "gem-sched-freq-key";
      repeatLabel.textContent = "重复";
      const repeatSelect = doc.createElement("select");
      repeatSelect.name = "repeatMode";
      repeatSelect.className = "gem-sched-inline-control";
      repeatSelect.setAttribute("data-scheduled-repeat-select", "true");
      for (const optDef of SCHEDULED_REPEAT_OPTIONS) {
        const opt = doc.createElement("option");
        opt.value = optDef.value;
        opt.textContent = optDef.label;
        if (optDef.value === currentRepeat) {
          opt.selected = true;
        }
        repeatSelect.appendChild(opt);
      }
      repeatSelect.value = currentRepeat;
      repeatRow.appendChild(repeatLabel);
      repeatRow.appendChild(repeatSelect);

      const weekdaysField = doc.createElement("div");
      weekdaysField.className = "gem-sched-freq-row gem-sched-freq-row--stack";
      const weekdaysLabel = doc.createElement("label");
      weekdaysLabel.className = "gem-sched-freq-key";
      weekdaysLabel.textContent = "星期";
      const weekdaysRow = doc.createElement("div");
      weekdaysRow.className = "gem-ws-sched-weekdays";
      const dayButtons = new Map();
      for (const wd of SCHEDULED_WEEKDAY_OPTIONS) {
        const dBtn = doc.createElement("button");
        dBtn.type = "button";
        const active = currentDays.includes(wd.value);
        dBtn.className = active ? "gem-ws-sched-day-btn is-active" : "gem-ws-sched-day-btn";
        dBtn.setAttribute("data-scheduled-weekday", wd.value);
        dBtn.setAttribute("aria-pressed", active ? "true" : "false");
        dBtn.textContent = wd.label;
        dBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          if (currentDays.includes(wd.value)) {
            if (currentDays.length > 1) {
              currentDays = currentDays.filter((x) => x !== wd.value);
            }
          } else {
            currentDays = SCHEDULED_WEEKDAY_OPTIONS.map((o) => o.value).filter(
              (v) => currentDays.includes(v) || v === wd.value,
            );
          }
          manualScheduleDirty = false;
          markFormDirty();
          syncPickerVisibilityAndText(true);
        });
        dayButtons.set(wd.value, dBtn);
        weekdaysRow.appendChild(dBtn);
      }
      weekdaysField.appendChild(weekdaysLabel);
      weekdaysField.appendChild(weekdaysRow);

      const dateField = doc.createElement("div");
      dateField.className = "gem-sched-freq-row";
      const dateLabel = doc.createElement("label");
      dateLabel.className = "gem-sched-freq-key";
      dateLabel.textContent = "日期";
      const dateInput = doc.createElement("input");
      dateInput.type = "date";
      dateInput.name = "runDate";
      dateInput.className = "gem-sched-inline-control";
      dateInput.value = initialFields.runDate;
      dateInput.setAttribute("data-scheduled-date-input", "true");
      dateField.appendChild(dateLabel);
      dateField.appendChild(dateInput);

      const timeField = doc.createElement("div");
      timeField.className = "gem-sched-freq-row";
      const timeLabel = doc.createElement("label");
      timeLabel.className = "gem-sched-freq-key";
      timeLabel.textContent = "时间";
      const timeInput = doc.createElement("input");
      timeInput.type = "time";
      timeInput.name = "runTime";
      timeInput.className = "gem-sched-inline-control";
      timeInput.value = initialFields.runTime;
      timeInput.setAttribute("data-scheduled-time-input", "true");
      timeField.appendChild(timeLabel);
      timeField.appendChild(timeInput);

      freqCard.appendChild(repeatRow);
      freqCard.appendChild(weekdaysField);
      freqCard.appendChild(dateField);
      freqCard.appendChild(timeField);
      freqGroup.appendChild(freqLabel);
      freqGroup.appendChild(freqCard);
      bodyScroll.appendChild(freqGroup);

      // 4. 独立浅灰计划描述行（自动同步且支持自然语言微调）
      const endsCard = doc.createElement("div");
      endsCard.className = "gem-sched-ends-card";
      const scheduleLabel = doc.createElement("label");
      scheduleLabel.className = "gem-sched-freq-key";
      scheduleLabel.textContent = "周期描述";
      const scheduleInput = doc.createElement("input");
      scheduleInput.type = "text";
      scheduleInput.name = "schedule";
      scheduleInput.className = "gem-sched-inline-control gem-sched-inline-control--text";
      scheduleInput.value = initialFields.scheduleText;
      scheduleInput.setAttribute("placeholder", "每天 08:30 或 2分钟后");
      scheduleInput.setAttribute("data-scheduled-cadence-input", "true");
      endsCard.appendChild(scheduleLabel);
      endsCard.appendChild(scheduleInput);
      bodyScroll.appendChild(endsCard);

      // 5. 编辑态近期送达历史快捷入口（仅超过 1 条时低调展示）
      if (editing && Array.isArray(editing.runHistory) && editing.runHistory.length > 1) {
        const histRow = doc.createElement("div");
        histRow.className = "gem-ws-scheduled-history";
        const hLabel = doc.createElement("span");
        hLabel.className = "gem-ws-scheduled-history-label";
        hLabel.textContent = "最近送达：";
        histRow.appendChild(hLabel);
        for (const entry of editing.runHistory.slice(0, 3)) {
          const hBtn = doc.createElement("button");
          hBtn.type = "button";
          hBtn.className = "gem-ws-scheduled-history-link";
          hBtn.setAttribute("data-scheduled-history-cid", entry.cid);
          hBtn.textContent = formatShortTimestamp(entry.triggeredAt) || entry.cid.slice(0, 8);
          hBtn.addEventListener("click", (ev) => {
            ev.stopPropagation?.();
            closeScheduledModal();
            openScheduledTaskResult(editing, entry.cid);
          });
          histRow.appendChild(hBtn);
        }
        bodyScroll.appendChild(histRow);
      }

      const hintP = doc.createElement("p");
      hintP.className = "gem-sched-pane-note";
      hintP.textContent = "定时任务支持精确到分钟自动触发，执行结果仅发送至当前创建账号。";
      bodyScroll.appendChild(hintP);

      // 底部按钮栏：新建态 Cancel + Create；编辑态未改且有会话时优先全宽“前往对话”，修改后切换为 Cancel + Save
      const footer = doc.createElement("div");
      footer.className = "gem-sched-pane-footer";

      const editResultCid = editing ? normalizeText(editing.lastRunCid || editing.cid || editing.threadCid) : "";
      const goChatBtn = editing && editResultCid ? doc.createElement("button") : null;
      if (goChatBtn) {
        goChatBtn.type = "button";
        goChatBtn.className = "gem-sched-go-chat-btn";
        goChatBtn.setAttribute("data-scheduled-pane-go-chat", editResultCid);
        goChatBtn.textContent = "前往对话";
        goChatBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          closeScheduledModal();
          openScheduledTaskResult(editing, editResultCid);
        });
      }

      const editActionsRow = doc.createElement("div");
      editActionsRow.className = "gem-sched-footer-actions";

      const cancelBtn = doc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "gem-sched-text-btn";
      cancelBtn.textContent = UI_COPY.confirmToast.cancel;
      cancelBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeScheduledModal();
      });

      const saveBtn = doc.createElement("button");
      saveBtn.type = "submit";
      saveBtn.className = "gem-sched-submit-btn";
      saveBtn.setAttribute("data-scheduled-save", "true");
      saveBtn.textContent = editing ? UI_COPY.workspace.save : "创建";

      editActionsRow.appendChild(cancelBtn);
      editActionsRow.appendChild(saveBtn);
      if (goChatBtn) footer.appendChild(goChatBtn);
      footer.appendChild(editActionsRow);

      const syncFooterState = () => {
        const hasCore = Boolean(normalizeText(titleInput.value) && normalizeText(promptTextarea.value));
        saveBtn.disabled = !hasCore;
        if (goChatBtn) {
          const showGoChatOnly = Boolean(editing && !formDirty);
          goChatBtn.style.display = showGoChatOnly ? "" : "none";
          editActionsRow.style.display = showGoChatOnly ? "none" : "flex";
        }
      };

      const markFormDirty = () => {
        formDirty = true;
        syncFooterState();
      };

      titleInput.addEventListener("input", markFormDirty);
      promptTextarea.addEventListener("input", () => {
        promptDirty = true;
        markFormDirty();
      });
      scheduleInput.addEventListener("input", () => {
        manualScheduleDirty = true;
        markFormDirty();
      });

      const setFieldVisible = (el, visible) => {
        if (!el) return;
        if (el.style) el.style.display = visible ? "" : "none";
        if (visible) el.removeAttribute?.("hidden");
        else el.setAttribute?.("hidden", "true");
      };

      const syncPickerVisibilityAndText = (updateText = false) => {
        setFieldVisible(dateField, currentRepeat === "once");
        setFieldVisible(timeField, currentRepeat !== "hourly");
        setFieldVisible(weekdaysField, currentRepeat === "weekly");
        for (const [val, btn] of dayButtons.entries()) {
          const active = currentDays.includes(val);
          btn.className = active ? "gem-ws-sched-day-btn is-active" : "gem-ws-sched-day-btn";
          btn.setAttribute("aria-pressed", active ? "true" : "false");
        }
        if (updateText && !manualScheduleDirty) {
          scheduleInput.value = buildScheduleDisplayText({
            repeatMode: currentRepeat,
            runTime: timeInput.value,
            runDays: currentDays,
            runDate: dateInput.value,
          });
        }
      };

      repeatSelect.addEventListener("change", () => {
        currentRepeat = normalizeText(repeatSelect.value).toLowerCase() || "daily";
        manualScheduleDirty = false;
        markFormDirty();
        syncPickerVisibilityAndText(true);
      });
      dateInput.addEventListener("change", () => {
        manualScheduleDirty = false;
        markFormDirty();
        syncPickerVisibilityAndText(true);
      });
      timeInput.addEventListener("change", () => {
        manualScheduleDirty = false;
        markFormDirty();
        syncPickerVisibilityAndText(true);
      });
      syncPickerVisibilityAndText(false);
      syncFooterState();

      form.appendChild(bodyScroll);
      form.appendChild(footer);

      const initialScheduleSig = JSON.stringify({
        repeat: initialFields.repeatMode,
        date: initialFields.runDate,
        time: initialFields.runTime,
        days: [...initialFields.runDays],
        text: initialFields.scheduleText,
      });

      form.addEventListener("submit", (ev) => {
        ev.preventDefault?.();
        const timezone =
          (typeof Intl !== "undefined" && Intl.DateTimeFormat?.().resolvedOptions?.().timeZone) ||
          editing?.timezone ||
          "Asia/Shanghai";
        const curScheduleSig = JSON.stringify({
          repeat: currentRepeat,
          date: dateInput.value,
          time: timeInput.value,
          days: [...currentDays],
          text: normalizeText(scheduleInput.value),
        });
        const scheduleChanged = !editing || manualScheduleDirty || curScheduleSig !== initialScheduleSig;
        const formPayload = {
          title: titleInput.value,
          prompt: promptTextarea.value,
          schedule: scheduleInput.value,
          scheduleChanged,
          timezone,
          enabled: editing ? editing.enabled : true,
        };
        if (scheduleChanged && !manualScheduleDirty) {
          formPayload.repeatMode = currentRepeat;
          if (currentRepeat !== "hourly") formPayload.runTime = timeInput.value;
          if (currentRepeat === "weekly") formPayload.runDays = [...currentDays];
          if (currentRepeat === "once") formPayload.runDate = dateInput.value;
        }
        saveBtn.disabled = true;
        saveBtn.textContent = "保存中…";
        void submitScheduledTask(formPayload, { id: editing?.id || null }).finally(() => {
          if (modalGen === scheduledModalGen) {
            saveBtn.textContent = editing ? UI_COPY.workspace.save : "创建";
            syncFooterState();
          }
        });
      });

      card.appendChild(header);
      card.appendChild(form);
      backdrop.appendChild(card);
      const host = doc.body || containerEl;
      host?.appendChild?.(backdrop);
      activeModalBackdropEl = backdrop;
      backdropEl = backdrop;
      syncScheduledPaneLayoutClass();
      if (!editing) {
        titleInput.focus?.();
      }

      // 编辑已有任务时，若列表态尚未包含完整 Prompt，静默拉取官方侧边栏详情回填
      if (
        editing &&
        typeof api.getScheduledTaskDetail === "function" &&
        (!normalizeText(editing.prompt) || normalizeText(editing.prompt) === normalizeText(editing.title))
      ) {
        void api
          .getScheduledTaskDetail(editing.id)
          .then((res) => {
            if (destroyed || modalGen !== scheduledModalGen || activeModalOverlayId !== SCHEDULED_MODAL_OVERLAY_ID) {
              return;
            }
            const detail = res?.task || null;
            if (!detail) return;
            if (!promptDirty && normalizeText(detail.prompt)) {
              promptTextarea.value = detail.prompt;
            }
            if (!manualScheduleDirty) {
              const inferred = inferScheduleFields(detail);
              currentRepeat = inferred.repeatMode;
              currentDays = [...inferred.runDays];
              repeatSelect.value = currentRepeat;
              dateInput.value = inferred.runDate;
              timeInput.value = inferred.runTime;
              scheduleInput.value = inferred.scheduleText;
              syncPickerVisibilityAndText(false);
            }
            syncFooterState();
            scheduledState.items = scheduledState.items.map((t) =>
              t.id === editing.id ? normalizeScheduledTask({ ...t, ...detail }) : t,
            );
          })
          .catch(() => {});
      }
    }

    overlays?.register?.({
      id: SCHEDULED_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: false,
      backdropEl,
      onClose: () => {
        scheduledModalGen += 1;
        activeModalOverlayId = "";
        scheduledEditingId = "";
        if (activeModalBackdropEl) {
          activeModalBackdropEl.remove?.();
          activeModalBackdropEl = null;
        }
        syncScheduledPaneLayoutClass();
      },
    });
  }

  async function submitScheduledTask(formData = {}, { id = null } = {}) {
    const title = normalizeText(formData.title);
    const promptText = normalizeText(formData.prompt ?? title);
    const schedule = normalizeText(formData.schedule ?? formData.cadence);
    if (!title || !promptText || !schedule) {
      overlays?.toast?.("请填写任务名称、执行内容与计划周期", { type: "warning" });
      return { ok: false, error: { message: "请填写任务名称、执行内容与计划周期" } };
    }

    const targetId = normalizeText(id);
    const lockKey = targetId || "__create_scheduled__";
    if (pendingScheduledIds.has(lockKey)) return { ok: false, busy: true };

    const enabled = formData.enabled === undefined ? true : Boolean(formData.enabled);
    const status = enabled ? "active" : "paused";
    const includeSchedule = !targetId || formData.scheduleChanged !== false;
    const optimisticPatch = {
      title,
      prompt: promptText,
      schedule,
      cadence: schedule,
      timezone: normalizeText(formData.timezone) || "Asia/Shanghai",
      enabled,
      status,
      ...(formData.repeatMode ? { repeatMode: normalizeText(formData.repeatMode).toLowerCase() } : {}),
      ...(formData.runTime ? { runTime: normalizeText(formData.runTime) } : {}),
      ...(Array.isArray(formData.runDays) && formData.runDays.length > 0 ? { runDays: [...formData.runDays] } : {}),
      ...(formData.runDate ? { runDate: normalizeText(formData.runDate) } : {}),
    };
    const payload = includeSchedule
      ? optimisticPatch
      : {
          title,
          prompt: promptText,
          timezone: normalizeText(formData.timezone) || "Asia/Shanghai",
          enabled,
          status,
        };

    const prevIndex = targetId
      ? scheduledState.items.findIndex((t) => t.id === targetId)
      : -1;
    const prevItem = prevIndex >= 0 ? { ...scheduledState.items[prevIndex] } : null;
    const tempId = targetId ? "" : generateLocalId("sched_tmp");
    pendingScheduledIds.add(lockKey);

    if (targetId) {
      scheduledState.items = scheduledState.items.map((t) =>
        t.id === targetId ? { ...t, ...payload } : t,
      );
    } else {
      scheduledState.items = [{ id: tempId, ...payload }, ...scheduledState.items];
    }
    recomputeScheduledCounts(null);
    render();

    try {
      const res = targetId
        ? await api.updateScheduledTask(targetId, payload)
        : await api.createScheduledTask(payload);
      const raw = res?.task || res?.item || res;
      const saved = normalizeScheduledTask({
        id: raw?.id || targetId || generateLocalId("sched"),
        ...(prevItem || {}),
        ...optimisticPatch,
        ...(raw && typeof raw === "object" ? raw : {}),
      });

      if (targetId) {
        const existsNow = scheduledState.items.some((t) => t.id === targetId);
        scheduledState.items = existsNow
          ? scheduledState.items.map((t) => (t.id === targetId ? saved : t))
          : insertItemAt(scheduledState.items, saved, prevIndex);
      } else {
        const hasTemp = scheduledState.items.some((t) => t.id === tempId);
        scheduledState.items = hasTemp
          ? scheduledState.items.map((t) => (t.id === tempId ? saved : t))
          : [saved, ...scheduledState.items];
      }
      recomputeScheduledCounts(null);
      closeScheduledModal();
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      render();
      emitStateChange();
      return { ok: true, task: saved };
    } catch (err) {
      // 条目级原子回滚：仅还原目标任务，保留其他并发成功写入
      if (targetId) {
        if (prevItem) {
          const existsNow = scheduledState.items.some((t) => t.id === targetId);
          scheduledState.items = existsNow
            ? scheduledState.items.map((t) => (t.id === targetId ? prevItem : t))
            : insertItemAt(scheduledState.items, prevItem, prevIndex);
        }
      } else {
        scheduledState.items = scheduledState.items.filter((t) => t.id !== tempId);
      }
      recomputeScheduledCounts(null);
      const translated = translateLocalError(err, "mutation");
      const toastMsg =
        Number(err?.status) === 400 && normalizeText(err?.userMessage || translated?.message)
          ? normalizeText(err?.userMessage || translated?.message)
          : UI_COPY.feedback.actionRollback;
      overlays?.toast?.(toastMsg, { type: "error" });
      render();
      emitStateChange();
      return { ok: false, rolledBack: true, error: translated };
    } finally {
      pendingScheduledIds.delete(lockKey);
      render();
    }
  }

  async function toggleScheduledTask(id) {
    const targetId = normalizeText(id);
    if (!targetId || pendingScheduledIds.has(targetId)) {
      return { ok: false, busy: pendingScheduledIds.has(targetId) };
    }
    const existing = scheduledState.items.find((t) => t.id === targetId);
    if (!existing) return { ok: false };

    const prevEnabled = existing.enabled;
    const prevStatus = existing.status;
    const nextEnabled = !prevEnabled;
    const nextStatus = nextEnabled ? "active" : "paused";

    pendingScheduledIds.add(targetId);
    scheduledState.items = scheduledState.items.map((t) =>
      t.id === targetId ? { ...t, enabled: nextEnabled, status: nextStatus } : t,
    );
    recomputeScheduledCounts(null);
    render();

    try {
      const res = await api.updateScheduledTask(targetId, {
        enabled: nextEnabled,
        status: nextStatus,
      });
      const raw = res?.task || res?.item || res;
      const resolvedEnabled =
        raw && typeof raw.enabled === "boolean" ? raw.enabled : nextEnabled;
      scheduledState.items = scheduledState.items.map((t) =>
        t.id === targetId
          ? normalizeScheduledTask({
              ...t,
              ...(raw && typeof raw === "object" ? raw : {}),
              enabled: resolvedEnabled,
              status: resolvedEnabled ? "active" : "paused",
            })
          : t,
      );
      recomputeScheduledCounts(null);
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      render();
      emitStateChange();
      return { ok: true, enabled: resolvedEnabled };
    } catch (err) {
      // 条目级原子回滚：仅恢复目标任务状态，不覆盖并发变更
      scheduledState.items = scheduledState.items.map((t) =>
        t.id === targetId ? { ...t, enabled: prevEnabled, status: prevStatus } : t,
      );
      recomputeScheduledCounts(null);
      const translated = translateLocalError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { ok: false, enabled: prevEnabled, rolledBack: true, error: translated };
    } finally {
      pendingScheduledIds.delete(targetId);
      render();
    }
  }

  async function runScheduledTaskNow(id) {
    const targetId = normalizeText(id);
    if (!targetId || runningScheduledIds.has(targetId) || pendingScheduledIds.has(targetId)) {
      return { ok: false, busy: true };
    }
    const existing = scheduledState.items.find((t) => t.id === targetId);
    if (!existing) return { ok: false };
    if (typeof api.runScheduledTaskNow !== "function") {
      return { ok: false, error: { message: "当前版本暂不支持立即执行" } };
    }

    runningScheduledIds.add(targetId);
    render();

    try {
      const res = await api.runScheduledTaskNow(targetId);
      const runCid = normalizeText(res?.cid);
      const triggeredAt = res?.triggeredAt || new Date().toISOString();
      if (runCid) {
        store?.recordOwnedCid?.(runCid);
        scheduledState.items = scheduledState.items.map((t) => {
          if (t.id !== targetId) return t;
          const nextHistory = [
            { cid: runCid, triggeredAt, source: "manual_run" },
            ...(Array.isArray(t.runHistory) ? t.runHistory.filter((h) => h.cid !== runCid) : []),
          ].slice(0, 20);
          return {
            ...t,
            cid: runCid,
            threadCid: t.threadCid || runCid,
            lastRunCid: runCid,
            lastRunAt: triggeredAt,
            hasUnreadRun: false,
            runHistory: nextHistory,
          };
        });
        syncScheduledUnreadCount();
      }
      overlays?.toast?.("已触发定时任务执行，正在打开结果对话…", { type: "success" });
      render();
      emitStateChange();
      if (runCid) {
        if (typeof onScheduledRunStarted === "function") {
          onScheduledRunStarted({
            id: targetId,
            cid: runCid,
            requestId: normalizeText(res?.requestId),
            task: existing,
          });
        } else {
          onJumpToChat?.({ cid: runCid, source: "scheduled_run" });
        }
      }
      return { ok: true, id: targetId, cid: runCid, requestId: normalizeText(res?.requestId) };
    } catch (err) {
      const translated = translateLocalError(err, "mutation");
      overlays?.toast?.(translated?.message || "立即执行失败，请稍后重试", { type: "error" });
      render();
      emitStateChange();
      return { ok: false, error: translated };
    } finally {
      runningScheduledIds.delete(targetId);
      render();
    }
  }

  function openScheduledTaskResult(task, explicitCid = "") {
    if (!task || typeof task !== "object") return false;
    const targetCid = normalizeText(explicitCid || task.lastRunCid || task.cid || task.threadCid);
    if (!targetCid) return false;
    if (task.hasUnreadRun) {
      scheduledState.items = scheduledState.items.map((t) =>
        t.id === task.id ? { ...t, hasUnreadRun: false } : t,
      );
      syncScheduledUnreadCount();
      if (typeof api.markScheduledTaskRead === "function") {
        void api
          .markScheduledTaskRead(task.id)
          .then((res) => {
            if (typeof res?.unreadCount === "number") {
              syncScheduledUnreadCount(res.unreadCount);
            }
          })
          .catch(() => {});
      }
      render();
    }
    store?.recordOwnedCid?.(targetCid);
    onJumpToChat?.({ cid: targetCid, source: "scheduled_result" });
    return true;
  }

  async function deleteScheduledTask(id) {
    const targetId = normalizeText(id);
    if (!targetId || pendingScheduledIds.has(targetId)) {
      return { confirmed: false, ok: false, busy: pendingScheduledIds.has(targetId) };
    }
    const existing = scheduledState.items.find((t) => t.id === targetId);
    if (!existing) return { confirmed: false, ok: false };

    pendingScheduledIds.add(targetId);

    let confirmed = false;
    try {
      confirmed = Boolean(await overlays.confirmHighRiskAction("deleteScheduledTask"));
    } catch {
      confirmed = false;
    }

    if (!confirmed) {
      pendingScheduledIds.delete(targetId);
      return { confirmed: false, ok: false };
    }

    const prevIndex = scheduledState.items.findIndex((t) => t.id === targetId);
    const prevItem = prevIndex >= 0 ? { ...scheduledState.items[prevIndex] } : { ...existing };
    scheduledState.items = scheduledState.items.filter((t) => t.id !== targetId);
    recomputeScheduledCounts(null);
    syncScheduledUnreadCount();
    render();

    try {
      await api.deleteScheduledTask(targetId);
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      render();
      emitStateChange();
      return { confirmed: true, ok: true };
    } catch (err) {
      if (!scheduledState.items.some((t) => t.id === targetId)) {
        scheduledState.items = insertItemAt(scheduledState.items, prevItem, prevIndex);
      }
      recomputeScheduledCounts(null);
      syncScheduledUnreadCount();
      const translated = translateLocalError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { confirmed: true, ok: false, rolledBack: true, error: translated };
    } finally {
      pendingScheduledIds.delete(targetId);
      render();
    }
  }

  // ===== 4. 每日简报（daily-brief） =====
  async function loadDailyBrief({ force = false } = {}) {
    if (destroyed) return { ok: false, brief: null };
    if (dailyBriefState.loaded && !force && !dailyBriefState.error) {
      return {
        ok: true,
        brief: dailyBriefState.brief ? { ...dailyBriefState.brief } : null,
      };
    }

    const seq = ++viewSeq["daily-brief"];
    dailyBriefState.loading = true;
    dailyBriefState.error = null;
    render();

    try {
      const res = await api.getDailyBrief();
      if (destroyed || seq !== viewSeq["daily-brief"]) {
        return { ok: false, stale: true, brief: null };
      }
      dailyBriefState.brief = normalizeDailyBrief(res);
      dailyBriefState.loaded = true;
      dailyBriefState.loading = false;
      dailyBriefState.lastFailedAction = "";
      dailyBriefState.error = null;
      render();
      emitStateChange();
      return {
        ok: true,
        brief: dailyBriefState.brief ? { ...dailyBriefState.brief } : null,
      };
    } catch (err) {
      if (destroyed || seq !== viewSeq["daily-brief"]) {
        return { ok: false, stale: true, brief: null };
      }
      const translated = translateLocalError(err, "daily-brief");
      dailyBriefState.loading = false;
      dailyBriefState.lastFailedAction = "load";
      dailyBriefState.error = translated;
      // 保留既有简报卡片
      render();
      emitStateChange();
      return {
        ok: false,
        brief: dailyBriefState.brief ? { ...dailyBriefState.brief } : null,
        error: translated,
      };
    }
  }

  async function refreshDailyBrief() {
    if (destroyed) return { ok: false, brief: null };
    if (dailyBriefState.refreshing) {
      return {
        ok: false,
        busy: true,
        brief: dailyBriefState.brief ? { ...dailyBriefState.brief } : null,
      };
    }

    const seq = ++viewSeq["daily-brief"];
    const prevBrief = dailyBriefState.brief ? { ...dailyBriefState.brief } : null;
    // 抢占在途 loadDailyBrief 时同步清除 loading，防止空简报永久不渲染空态
    dailyBriefState.loading = false;
    dailyBriefState.refreshing = true;
    dailyBriefState.error = null;
    render();

    try {
      const res = await api.refreshDailyBrief();
      if (destroyed || seq !== viewSeq["daily-brief"]) {
        dailyBriefState.refreshing = false;
        return { ok: false, stale: true, brief: prevBrief };
      }
      dailyBriefState.brief = normalizeDailyBrief(res);
      dailyBriefState.loaded = true;
      dailyBriefState.loading = false;
      dailyBriefState.refreshing = false;
      dailyBriefState.lastFailedAction = "";
      dailyBriefState.error = null;
      overlays?.toast?.(UI_COPY.confirmToast.synced, { type: "success" });
      render();
      emitStateChange();
      return {
        ok: true,
        brief: dailyBriefState.brief ? { ...dailyBriefState.brief } : null,
      };
    } catch (err) {
      if (destroyed || seq !== viewSeq["daily-brief"]) {
        dailyBriefState.refreshing = false;
        return { ok: false, stale: true, brief: prevBrief };
      }
      const translated = translateLocalError(err, "mutation");
      // 刷新失败 100% 保留先前已展示的简报卡片
      dailyBriefState.brief = prevBrief;
      dailyBriefState.loading = false;
      dailyBriefState.refreshing = false;
      dailyBriefState.lastFailedAction = "refresh";
      dailyBriefState.error = translated;
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return {
        ok: false,
        brief: prevBrief,
        preservedExisting: Boolean(prevBrief),
        error: translated,
      };
    }
  }

  // ===== 渲染辅助 =====
  function createHeader(titleText, actionBtnSpec = null) {
    const header = doc.createElement("header");
    header.className = "gem-ws-view-header";

    const left = doc.createElement("div");
    left.className = "gem-ws-view-header-left";

    const backBtn = doc.createElement("button");
    backBtn.type = "button";
    backBtn.className = "gem-ws-btn gem-ws-btn--ghost gem-ws-back-btn";
    backBtn.setAttribute("data-view-back", "true");
    backBtn.textContent = UI_COPY.workspace.back;
    backBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      if (typeof onBack === "function") onBack();
      else store.setView("chat");
    });

    const heading = doc.createElement("h2");
    heading.className = "gem-ws-view-title";
    heading.textContent = titleText;

    left.appendChild(backBtn);
    left.appendChild(heading);
    header.appendChild(left);

    if (actionBtnSpec && actionBtnSpec.label) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = actionBtnSpec.variant === "tonal"
        ? "gem-ws-btn gem-ws-btn--tonal"
        : "gem-ws-btn gem-ws-btn--primary";
      if (actionBtnSpec.attr) btn.setAttribute(actionBtnSpec.attr, "true");
      if (actionBtnSpec.disabled) btn.disabled = true;
      btn.textContent = actionBtnSpec.label;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        actionBtnSpec.onClick?.();
      });
      header.appendChild(btn);
    }

    return header;
  }

  function createErrorStrip(errObj, onRetry, attrName = "data-view-retry") {
    if (!errObj) return null;
    const strip = doc.createElement("div");
    strip.className = "gem-ws-error-strip";
    strip.setAttribute("role", "alert");
    strip.setAttribute("data-view-error", "true");

    const msg = doc.createElement("span");
    msg.className = "gem-ws-error-text";
    msg.textContent = errObj.message || UI_COPY.feedback.serviceUnavailable;

    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "gem-ws-retry-btn";
    btn.setAttribute(attrName, "true");
    btn.textContent = UI_COPY.feedback.clickToRetry;
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      onRetry?.();
    });

    strip.appendChild(msg);
    strip.appendChild(btn);
    return strip;
  }

  function createEmptyCard(emptyKey, iconSvg, actionLabel = "", onAction = null) {
    const card = doc.createElement("div");
    card.className = "gem-ws-empty-card";
    card.setAttribute("data-empty-state", emptyKey);

    const iconEl = doc.createElement("div");
    iconEl.className = "gem-ws-empty-icon";
    setIconHtml(iconEl, iconSvg);

    const msg = doc.createElement("p");
    msg.className = "gem-ws-empty-message";
    msg.textContent = UI_COPY.emptyStates[emptyKey] || UI_COPY.emptyStates.noLibraryItems;

    card.appendChild(iconEl);
    card.appendChild(msg);

    if (actionLabel && typeof onAction === "function") {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "gem-ws-btn gem-ws-btn--primary gem-ws-empty-action";
      btn.setAttribute("data-empty-action", emptyKey);
      btn.textContent = actionLabel;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        onAction();
      });
      card.appendChild(btn);
    }

    return card;
  }

  const NANO_BANANA_SVG = `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="4"/><path d="M8.5 15.5c3.5 1 7.2-1.2 8-5.5-1.2.4-2.5.4-3.3-.2-.8 2.2-2.6 4.1-4.7 5.7z" fill="#fbbc04" stroke="#1f1f1f" stroke-width="1.3"/></svg>`;

  const OFFICIAL_IMAGE_TEMPLATES = Object.freeze([
    { key: "dappled", label: "Dappled", style: "photorealistic", prompt: "柔和斑驳日光穿透树影的人像摄影风格：", bg: "linear-gradient(155deg,#c9b497 0%,#8f7e6a 55%,#4f4338 100%)" },
    { key: "hollywood", label: "Hollywood", style: "cinematic", prompt: "经典黑白好莱坞电影棚拍人像风格：", bg: "linear-gradient(155deg,#8d8d8d 0%,#4e4e4e 55%,#202020 100%)" },
    { key: "claw", label: "Claw", style: "3d_render", prompt: "梦幻抓娃娃机毛绒玩偶微缩3D风格：", bg: "linear-gradient(155deg,#8ea2ff 0%,#a97ad6 55%,#463868 100%)" },
    { key: "mural", label: "Mural", style: "illustration", prompt: "色彩浓郁的街头砖墙彩绘壁画风格：", bg: "linear-gradient(155deg,#b57853 0%,#5f7958 55%,#2b3634 100%)" },
    { key: "headshot", label: "Headshot", style: "photorealistic", prompt: "现代自然光专业商务肖像风格：", bg: "linear-gradient(155deg,#b69f83 0%,#5a4b3f 55%,#141414 100%)" },
    { key: "origami", label: "Origami", style: "3d_render", prompt: "低多边形折纸几何雕塑艺术风格：", bg: "linear-gradient(155deg,#d9b48f 0%,#9e7450 55%,#4a3822 100%)" },
    { key: "bloom", label: "Bloom", style: "photorealistic", prompt: "花店自然柔光与繁花围绕的清新纪实摄影风格：", bg: "linear-gradient(155deg,#d6c3b3 0%,#9f8b7d 55%,#564b42 100%)" },
    { key: "monstera", label: "Monstera", style: "photorealistic", prompt: "热带温室龟背竹叶片掩映的清新光影人像风格：", bg: "linear-gradient(155deg,#99b88b 0%,#4b7044 55%,#243a21 100%)" },
    { key: "bento", label: "Bento", style: "3d_render", prompt: "精致微缩便当盒手工黏土场景风格：", bg: "linear-gradient(155deg,#d4a872 0%,#915c36 55%,#3d2718 100%)" },
  ]);

  let studioPopoverEl = null;
  let studioPopoverKind = "";

  function closeStudioPopover() {
    studioPopoverKind = "";
    if (studioPopoverEl) {
      studioPopoverEl.remove?.();
      studioPopoverEl = null;
    }
    if (overlays?.has?.("gem-studio-option-popover")) {
      overlays.unregister("gem-studio-option-popover");
    }
  }

  function openStudioOptionPopover(kind, anchorEl) {
    const targetKind = kind === "format" ? "format" : kind === "model" ? "model" : "aspect";
    const wasSame = studioPopoverKind === targetKind && studioPopoverEl;
    closeStudioPopover();
    if (wasSame || !doc || !doc.body) return;
    studioPopoverKind = targetKind;

    const backdrop = doc.createElement("div");
    backdrop.className = "gem-ws-popover-backdrop";
    backdrop.setAttribute("data-overlay-backdrop", "gem-studio-option-popover");
    backdrop.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      closeStudioPopover();
    });

    const menu = doc.createElement("div");
    menu.className = "gem-ws-popover gem-studio-opt-popover";
    menu.setAttribute("role", "menu");
    menu.addEventListener("click", (ev) => ev.stopPropagation?.());

    if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
      const r = anchorEl.getBoundingClientRect();
      const vw = Number(win?.innerWidth) || 1280;
      const vh = Number(win?.innerHeight) || 800;
      menu.style.left = `${Math.max(12, Math.min(vw - 210, Math.round(r.left)))}px`;
      if (r.bottom + 240 < vh) {
        menu.style.top = `${Math.round(r.bottom + 6)}px`;
      } else {
        menu.style.bottom = `${Math.max(16, Math.round(vh - r.top + 6))}px`;
      }
    }

    const heading = doc.createElement("div");
    heading.className = "gem-studio-opt-title";
    heading.textContent =
      targetKind === "aspect" ? "Aspect ratio" : targetKind === "model" ? "选择模型" : "Format";
    menu.appendChild(heading);

    if (targetKind === "model") {
      const rawModels = Array.isArray(store.getState().models) ? store.getState().models : [];
      const fallbackModels = [
        { id: "auto", label: "Auto" },
        { id: "hydrogen", label: "Hydrogen" },
        { id: "neon", label: "Neon" },
        { id: "carbon", label: "Carbon" },
      ];
      const modelOptions = rawModels.length > 0
        ? rawModels.map((m) => ({
            id: normalizeText(m?.id || m?.value || m),
            label: normalizeText(m?.triggerLabel || m?.label || m?.name || m?.id || m),
          })).filter((m) => m.id)
        : fallbackModels;
      const currentModel = normalizeText(store.getState().model || "auto").toLowerCase();
      for (const mObj of modelOptions) {
        const btn = doc.createElement("button");
        btn.type = "button";
        const isAct = currentModel === mObj.id.toLowerCase();
        btn.className = `gem-ws-popover-item gem-studio-opt-row${isAct ? " is-selected" : ""}`;
        btn.setAttribute("data-studio-model", mObj.id);
        const lbl = doc.createElement("span");
        lbl.textContent = mObj.label || mObj.id.charAt(0).toUpperCase() + mObj.id.slice(1);
        btn.appendChild(lbl);
        if (isAct) {
          const chk = doc.createElement("span");
          chk.className = "gem-studio-opt-check";
          setIconHtml(chk, Icons.check);
          btn.appendChild(chk);
        }
        btn.addEventListener("click", () => {
          store.setModel?.(mObj.id);
          closeStudioPopover();
          render();
          emitStateChange();
        });
        menu.appendChild(btn);
      }
    } else if (targetKind === "aspect") {
      const ratios = [
        { val: "1:1", w: 14, h: 14 },
        { val: "9:16", w: 10, h: 16 },
        { val: "3:4", w: 12, h: 15 },
        { val: "4:3", w: 15, h: 12 },
        { val: "16:9", w: 16, h: 10 },
      ];
      for (const rObj of ratios) {
        const btn = doc.createElement("button");
        btn.type = "button";
        const isAct = studioState.aspectRatio === rObj.val;
        btn.className = `gem-ws-popover-item gem-studio-opt-row${isAct ? " is-selected" : ""}`;
        btn.setAttribute("data-studio-ratio", rObj.val);
        const ico = doc.createElement("span");
        ico.className = "gem-studio-ratio-glyph";
        ico.innerHTML = `<svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="${(20 - rObj.w) / 2}" y="${(20 - rObj.h) / 2}" width="${rObj.w}" height="${rObj.h}" rx="2.5"/></svg>`;
        const lbl = doc.createElement("span");
        lbl.textContent = rObj.val;
        btn.appendChild(ico);
        btn.appendChild(lbl);
        if (isAct) {
          const chk = doc.createElement("span");
          chk.className = "gem-studio-opt-check";
          setIconHtml(chk, Icons.check);
          btn.appendChild(chk);
        }
        btn.addEventListener("click", () => {
          setStudioAspectRatio(rObj.val);
          closeStudioPopover();
        });
        menu.appendChild(btn);
      }
    } else {
      const formats = [
        { val: "image", label: "Image", icon: Icons.images },
        { val: "gif", label: "GIF", icon: Icons.video || Icons.images },
      ];
      for (const fObj of formats) {
        const btn = doc.createElement("button");
        btn.type = "button";
        const isAct = studioState.outputFormat === fObj.val;
        btn.className = `gem-ws-popover-item gem-studio-opt-row${isAct ? " is-selected" : ""}`;
        btn.setAttribute("data-studio-format", fObj.val);
        const ico = doc.createElement("span");
        ico.className = "gem-ws-icon";
        setIconHtml(ico, fObj.icon);
        const lbl = doc.createElement("span");
        lbl.textContent = fObj.label;
        btn.appendChild(ico);
        btn.appendChild(lbl);
        if (isAct) {
          const chk = doc.createElement("span");
          chk.className = "gem-studio-opt-check";
          setIconHtml(chk, Icons.check);
          btn.appendChild(chk);
        }
        btn.addEventListener("click", () => {
          studioState.outputFormat = fObj.val;
          closeStudioPopover();
          render();
        });
        menu.appendChild(btn);
      }
    }

    backdrop.appendChild(menu);
    doc.body.appendChild(backdrop);
    studioPopoverEl = backdrop;
    overlays?.register?.({
      id: "gem-studio-option-popover",
      type: OVERLAY_TYPES.POPOVER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl: backdrop,
      onClose: () => {
        studioPopoverKind = "";
        if (studioPopoverEl) {
          studioPopoverEl.remove?.();
          studioPopoverEl = null;
        }
      },
    });
  }

  function renderLibraryView(shell) {
    // 1:1 复刻官网 Library（off_desk_library.png & off_mob_library.png）：极简居中布局、无多余“立即刷新”与 6 筛选条，分为 Documents 与 Media 两区
    shell.classList.add("gem-ws-library-official");

    const titleEl = doc.createElement("h1");
    titleEl.className = "gem-lib-page-title";
    titleEl.textContent = UI_COPY.nav.library;
    shell.appendChild(titleEl);

    const errStrip = createErrorStrip(
      libraryState.error,
      () =>
        void loadLibrary({
          filter: libraryState.lastFailedFilter || libraryState.filter,
          force: true,
        }),
    );
    if (errStrip) shell.appendChild(errStrip);

    const partitionedAll = partitionLibraryItems(libraryState.items);
    const docsCombined = [...partitionedAll.canvasItems, ...partitionedAll.documentItems];
    const mediaItems = partitionedAll.mediaItems;
    const hasAny = docsCombined.length > 0 || mediaItems.length > 0;

    if (!hasAny && libraryState.loading) {
      const skel = doc.createElement("div");
      skel.className = "gem-lib-loading-skeleton";
      skel.setAttribute("aria-busy", "true");
      for (let i = 0; i < 3; i += 1) {
        const bar = doc.createElement("div");
        bar.className = "gem-lib-skel-row";
        skel.appendChild(bar);
      }
      shell.appendChild(skel);
      return;
    }

    if (!hasAny && !libraryState.loading) {
      const emptyKey = libraryState.filter === "canvas" ? "noCanvas" : "noLibraryItems";
      shell.appendChild(
        createEmptyCard(
          emptyKey,
          libraryState.filter === "canvas" ? Icons.canvas : Icons.library,
          UI_COPY.nav.newChat,
          () => {
            if (typeof onNewChat === "function") {
              try {
                onNewChat({ reason: "empty_new_chat" });
              } catch {
                // 忽略回调异常
              }
              return;
            }
            store.startNewConversation({ temporary: false });
            try {
              onBack?.({ reason: "empty_new_chat" });
            } catch {
              // 忽略回调异常
            }
          },
        ),
      );
      return;
    }

    // 1. Documents 分区（1:1 官网浅灰圆角行列表）
    if (docsCombined.length > 0) {
      const docSec = doc.createElement("section");
      docSec.className = "gem-lib-section";
      docSec.setAttribute("data-library-documents", "true");

      const secHead = doc.createElement("div");
      secHead.className = "gem-lib-section-head";
      const secTitle = doc.createElement("h2");
      secTitle.className = "gem-lib-section-title";
      secTitle.textContent = "Documents";
      secHead.appendChild(secTitle);
      docSec.appendChild(secHead);

      const list = doc.createElement("div");
      list.className = "gem-lib-doc-list";
      for (const item of docsCombined) {
        const row = doc.createElement("button");
        row.type = "button";
        row.className = "gem-lib-doc-row";
        if (item.canvasId) {
          row.setAttribute("data-canvas-id", item.canvasId);
          row.setAttribute("data-library-open-canvas", item.canvasId);
        } else {
          row.setAttribute("data-doc-id", item.itemId || "");
        }
        if (item.cid) {
          row.setAttribute("data-library-jump-cid", item.cid);
        }

        const ico = doc.createElement("span");
        ico.className = "gem-lib-doc-ico";
        setIconHtml(ico, Icons.canvas || Icons.library);
        const meta = doc.createElement("span");
        meta.className = "gem-lib-doc-meta";
        const t = doc.createElement("span");
        t.className = "gem-lib-doc-title";
        t.textContent = item.title || "未命名文档";
        meta.appendChild(t);
        if (item.subtitle || item.updatedAt) {
          const sub = doc.createElement("span");
          sub.className = "gem-lib-doc-sub";
          sub.textContent = item.subtitle || item.updatedAt;
          meta.appendChild(sub);
        }
        row.appendChild(ico);
        row.appendChild(meta);
        row.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          if (item.canvasId) handleOpenCanvas(item);
          else if (item.cid) handleJumpToChat({ cid: item.cid, item });
        });
        list.appendChild(row);
      }
      docSec.appendChild(list);
      shell.appendChild(docSec);
    }

    // 2. Media 分区（1:1 官网紧凑正方形圆角网格，无杂乱底部文字条）
    if (mediaItems.length > 0) {
      const mediaSec = doc.createElement("section");
      mediaSec.className = "gem-lib-section";
      const secHead = doc.createElement("div");
      secHead.className = "gem-lib-section-head";
      const secTitle = doc.createElement("h2");
      secTitle.className = "gem-lib-section-title";
      secTitle.textContent = "Media";
      secHead.appendChild(secTitle);
      mediaSec.appendChild(secHead);

      const mediaHost = doc.createElement("div");
      mediaHost.className = "gem-ws-library-media-host gem-lib-media-grid-wrap";
      mediaHost.setAttribute("data-library-media-host", "true");
      libraryGallery = createMediaGallery({
        items: mediaItems,
        doc,
        apiClient: api,
        overlayManager: overlays,
        lightbox,
        appStore: store,
        draftStore: drafts,
        onJumpToChat: (payload) => handleJumpToChat(payload),
        onRemixImage: (payload) => {
          addReferenceFromMedia(payload);
        },
      });
      if (libraryGallery?.element) {
        mediaHost.appendChild(libraryGallery.element);
      }
      mediaSec.appendChild(mediaHost);
      shell.appendChild(mediaSec);
    }
  }

  function renderImagesStudioView(shell) {
    // 1:1 复刻官网 Create images（off_desk_images.png & off_mob_images.png & 用户图 2）：
    // 零表单框、零“立即刷新”、零旧版大蓝“开始生成”按钮；居中 Nano Banana 图标 + 标题副标题 + 悬浮白色图像输入卡 + 横向肖像风格模板画廊
    shell.classList.add("gem-ws-images-official");

    const hero = doc.createElement("div");
    hero.className = "gem-img-hero";
    const heroIco = doc.createElement("div");
    heroIco.className = "gem-img-hero-ico";
    setIconHtml(heroIco, NANO_BANANA_SVG);
    const heroTitle = doc.createElement("h1");
    heroTitle.className = "gem-img-hero-title";
    heroTitle.textContent = "Create images";
    const heroSub = doc.createElement("p");
    heroSub.className = "gem-img-hero-sub";
    heroSub.textContent = "Try a template or describe an idea in chat. Create with Nano Banana.";
    hero.appendChild(heroIco);
    hero.appendChild(heroTitle);
    hero.appendChild(heroSub);
    shell.appendChild(hero);

    const errStrip = createErrorStrip(studioState.error, () => void loadImagesStudio({ force: true }));
    if (errStrip) shell.appendChild(errStrip);

    // 主舞台容器（桌面端：输入卡在上、模板在下方；移动端 CSS order 自动切为模板在上、输入卡固定在下方，1:1 对齐双端截图）
    const stage = doc.createElement("div");
    stage.className = "gem-img-stage";

    // A. 悬浮白色圆角图像输入卡
    const card = doc.createElement("div");
    card.className = "gem-img-composer-card";

    // 移动端顶部 / 桌面端行内 [🍌 Images ×] 胶囊
    const badgeRow = doc.createElement("div");
    badgeRow.className = "gem-img-badge-row";
    const imgPill = doc.createElement("button");
    imgPill.type = "button";
    imgPill.className = "gem-img-mode-pill";
    imgPill.innerHTML = `${NANO_BANANA_SVG.replace(/width="26" height="26"/, 'width="16" height="16"')}<span>Images</span><span class="gem-img-mode-pill-x">${Icons.close}</span>`;
    imgPill.addEventListener("click", () => {
      if (typeof onBack === "function") onBack();
      else store.setView("chat");
    });
    badgeRow.appendChild(imgPill);
    card.appendChild(badgeRow);

    // 已选参考图预览条（支持显示缩略图 + 上传进度）
    if (studioState.references.length > 0 || studioState.selectedTemplateLabel) {
      const refList = doc.createElement("div");
      refList.className = "gem-ws-ref-list";
      refList.setAttribute("data-studio-references", "true");
      if (studioState.selectedTemplateLabel) {
        const tplPill = doc.createElement("div");
        tplPill.className = "gem-ws-ref-pill gem-ws-tpl-chip";
        const tSpan = doc.createElement("span");
        tSpan.className = "gem-ws-ref-name";
        tSpan.textContent = `风格：${studioState.selectedTemplateLabel}`;
        tplPill.appendChild(tSpan);
        const tRm = doc.createElement("button");
        tRm.type = "button";
        tRm.className = "gem-ws-ref-action";
        tRm.textContent = "×";
        tRm.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          studioState.selectedTemplateKey = "";
          studioState.selectedTemplateLabel = "";
          studioState.style = "auto";
          render();
          emitStateChange();
        });
        tplPill.appendChild(tRm);
        refList.appendChild(tplPill);
      }
      for (const ref of studioState.references) {
        const pill = doc.createElement("div");
        pill.className = `gem-ws-ref-pill${ref.status === "error" ? " is-error" : ref.status === "uploading" ? " is-uploading" : ""}`;
        pill.setAttribute("data-ref-key", ref.refKey);
        if (isSafeMediaStreamUrl(ref.streamUrl)) {
          const thumb = doc.createElement("img");
          thumb.className = "gem-ws-ref-thumb";
          thumb.src = ref.streamUrl;
          thumb.alt = ref.name || "参考图";
          pill.appendChild(thumb);
        }
        const nameSpan = doc.createElement("span");
        nameSpan.className = "gem-ws-ref-name";
        nameSpan.textContent =
          ref.status === "uploading" && ref.progressLabel
            ? `${ref.name} (${ref.progressLabel})`
            : ref.name;
        pill.appendChild(nameSpan);
        const rmBtn = doc.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "gem-ws-ref-action";
        rmBtn.setAttribute("data-ref-remove", ref.refKey);
        rmBtn.textContent = "×";
        rmBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          removeReferenceItem(ref.refKey);
        });
        pill.appendChild(rmBtn);
        refList.appendChild(pill);
      }
      card.appendChild(refList);
    }

    let sendBtnRef = null;
    function syncStudioSubmitButtonUi() {
      if (!sendBtnRef) return;
      const hasVal = Boolean(normalizeText(studioState.prompt));
      const isRec = !hasVal && Boolean(studioState.recording);
      setIconHtml(sendBtnRef, hasVal ? Icons.sendUp : isRec ? Icons.stop : Icons.mic);
      sendBtnRef.classList.toggle("is-ready", hasVal);
      sendBtnRef.classList.toggle("is-recording", isRec);
      const label = hasVal
        ? SECONDARY_EXTENDED_COPY.startGenerate
        : isRec
          ? "停止语音输入"
          : "语音输入";
      sendBtnRef.setAttribute("aria-label", label);
      sendBtnRef.setAttribute("title", label);
    }

    function stopStudioDictation() {
      if (activeSpeechRecognition) {
        try {
          activeSpeechRecognition.stop?.();
        } catch {
          try {
            activeSpeechRecognition.abort?.();
          } catch {
            // 忽略
          }
        }
        activeSpeechRecognition = null;
      }
      if (studioState.recording) {
        studioState.recording = false;
        syncStudioSubmitButtonUi();
      }
    }

    function toggleStudioDictation(textareaEl) {
      if (studioState.recording && activeSpeechRecognition) {
        stopStudioDictation();
        return;
      }
      const SpeechCtor = win?.SpeechRecognition || win?.webkitSpeechRecognition;
      if (typeof SpeechCtor !== "function") {
        overlays?.toast?.("当前浏览器暂不支持语音听写", { type: "info" });
        textareaEl?.focus?.();
        return;
      }
      try {
        const rec = new SpeechCtor();
        rec.lang = "zh-CN";
        rec.interimResults = false;
        rec.maxAlternatives = 1;
        activeSpeechRecognition = rec;
        studioState.recording = true;
        syncStudioSubmitButtonUi();
        rec.onresult = (event) => {
          const results = event?.results;
          let transcript = "";
          if (results && typeof results.length === "number") {
            for (let i = 0; i < results.length; i += 1) {
              const seg = results[i]?.[0]?.transcript;
              if (seg) transcript += String(seg);
            }
          }
          const clean = normalizeText(transcript);
          if (clean) {
            studioState.prompt = studioState.prompt ? `${studioState.prompt} ${clean}` : clean;
            if (textareaEl) {
              textareaEl.value = studioState.prompt;
              textareaEl.focus?.();
            }
          }
          studioState.recording = false;
          if (activeSpeechRecognition === rec) activeSpeechRecognition = null;
          syncStudioSubmitButtonUi();
        };
        rec.onerror = () => {
          studioState.recording = false;
          if (activeSpeechRecognition === rec) activeSpeechRecognition = null;
          syncStudioSubmitButtonUi();
          overlays?.toast?.("语音听写未能识别，请重试或直接输入", { type: "warning" });
        };
        rec.onend = () => {
          studioState.recording = false;
          if (activeSpeechRecognition === rec) activeSpeechRecognition = null;
          syncStudioSubmitButtonUi();
        };
        rec.start?.();
      } catch {
        studioState.recording = false;
        activeSpeechRecognition = null;
        syncStudioSubmitButtonUi();
        overlays?.toast?.("当前浏览器无法启动语音听写", { type: "warning" });
        textareaEl?.focus?.();
      }
    }

    const promptArea = doc.createElement("textarea");
    promptArea.className = "gem-img-composer-ta";
    promptArea.value = studioState.prompt;
    promptArea.setAttribute("rows", "1");
    promptArea.setAttribute("placeholder", "Describe your image");
    promptArea.setAttribute("data-studio-prompt", "true");
    promptArea.addEventListener("input", (ev) => {
      studioState.prompt = ev?.target?.value ?? promptArea.value ?? "";
      syncStudioSubmitButtonUi();
      if (promptArea.style) {
        promptArea.style.height = "auto";
        if (Number(promptArea.scrollHeight) > 0) {
          promptArea.style.height = `${Math.min(140, Math.max(32, promptArea.scrollHeight))}px`;
        }
      }
    });
    promptArea.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault?.();
        if (normalizeText(studioState.prompt) && !studioState.generating) {
          void generateImage();
        }
      }
    });
    promptInputEl = promptArea;
    card.appendChild(promptArea);

    const uploadInput = doc.createElement("input");
    uploadInput.type = "file";
    uploadInput.className = "gem-ws-sr-only";
    uploadInput.setAttribute("accept", "image/*");
    uploadInput.setAttribute("data-studio-upload-input", "true");
    uploadInput.addEventListener("change", (ev) => {
      const files = ev?.target?.files || uploadInput.files || [];
      for (const file of files) {
        void uploadReferenceFile(file);
      }
      uploadInput.value = "";
    });
    card.appendChild(uploadInput);

    // 中间工具行：+ 按钮 + 桌面端 Images 胶囊（左） / 可交互模型选择器 + 发送/停止按钮（右）
    const midRow = doc.createElement("div");
    midRow.className = "gem-img-mid-row";

    const midLeft = doc.createElement("div");
    midLeft.className = "gem-img-mid-left";
    const plusBtn = doc.createElement("button");
    plusBtn.type = "button";
    plusBtn.className = "gem-img-icon-btn";
    plusBtn.setAttribute("data-studio-upload-ref", "true");
    plusBtn.setAttribute("aria-label", UI_COPY.composer.uploadImage);
    plusBtn.setAttribute("title", "上传参考图（图生图）");
    setIconHtml(plusBtn, Icons.plus);
    plusBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      uploadInput.click?.();
    });
    const deskPill = doc.createElement("span");
    deskPill.className = "gem-img-mode-pill gem-img-mode-pill--desk";
    deskPill.innerHTML = `${NANO_BANANA_SVG.replace(/width="26" height="26"/, 'width="16" height="16"')}<span>Images</span>`;
    midLeft.appendChild(plusBtn);
    midLeft.appendChild(deskPill);

    const midRight = doc.createElement("div");
    midRight.className = "gem-img-mid-right";
    const activeModelId = store.getState().model || "auto";
    const modelLbl = activeModelId.charAt(0).toUpperCase() + activeModelId.slice(1);
    const deskModelBtn = doc.createElement("button");
    deskModelBtn.type = "button";
    deskModelBtn.className = "gem-img-desk-model gem-img-model-btn";
    deskModelBtn.setAttribute("data-studio-open-model", "true");
    deskModelBtn.setAttribute("aria-label", `切换生图模型 (${modelLbl})`);
    deskModelBtn.innerHTML = `<span>${modelLbl}</span><span class="gem-ws-icon">${Icons.chevronDown}</span>`;
    deskModelBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      openStudioOptionPopover("model", deskModelBtn);
    });
    midRight.appendChild(deskModelBtn);

    if (studioState.generating) {
      const stopBtn = doc.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "gem-img-submit-btn is-stop";
      stopBtn.setAttribute("data-studio-stop", "true");
      stopBtn.setAttribute("aria-label", UI_COPY.composer.stopGeneration);
      setIconHtml(stopBtn, Icons.stop);
      stopBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void stopImageGeneration();
      });
      midRight.appendChild(stopBtn);
    } else {
      const sendBtn = doc.createElement("button");
      sendBtn.type = "button";
      const hasPromptText = Boolean(normalizeText(studioState.prompt));
      sendBtn.className = `gem-img-submit-btn${hasPromptText ? " is-ready" : ""}`;
      sendBtn.setAttribute("data-studio-generate", "true");
      sendBtnRef = sendBtn;
      syncStudioSubmitButtonUi();
      sendBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        if (normalizeText(studioState.prompt)) {
          stopStudioDictation();
          void generateImage();
        } else {
          toggleStudioDictation(promptArea);
        }
      });
      midRight.appendChild(sendBtn);
    }

    midRow.appendChild(midLeft);
    midRow.appendChild(midRight);
    card.appendChild(midRow);

    // 底部 50/50 选项胶囊：[▭ Aspect ratio ⌄] 与 [Format ⌄]
    const optRow = doc.createElement("div");
    optRow.className = "gem-img-opt-row";

    const aspectBtn = doc.createElement("button");
    aspectBtn.type = "button";
    aspectBtn.className = `gem-img-opt-pill${studioState.aspectRatio && studioState.aspectRatio !== "1:1" ? " is-selected" : ""}`;
    aspectBtn.setAttribute("data-studio-open-aspect", "true");
    aspectBtn.innerHTML = `<span class="gem-ws-icon">${Icons.aspectRatio || Icons.images}</span><span class="gem-img-opt-label">${studioState.aspectRatio && studioState.aspectRatio !== "1:1" ? studioState.aspectRatio : "Aspect ratio"}</span><span class="gem-ws-icon">${Icons.chevronDown}</span>`;
    aspectBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      openStudioOptionPopover("aspect", aspectBtn);
    });

    const formatBtn = doc.createElement("button");
    formatBtn.type = "button";
    formatBtn.className = `gem-img-opt-pill${studioState.outputFormat === "gif" ? " is-selected" : ""}`;
    formatBtn.setAttribute("data-studio-open-format", "true");
    formatBtn.innerHTML = `<span class="gem-img-opt-label">${studioState.outputFormat === "gif" ? "GIF" : "Format"}</span><span class="gem-ws-icon">${Icons.chevronDown}</span>`;
    formatBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      openStudioOptionPopover("format", formatBtn);
    });

    optRow.appendChild(aspectBtn);
    optRow.appendChild(formatBtn);
    card.appendChild(optRow);

    if (studioState.statusText && !studioState.generationError) {
      const statusEl = doc.createElement("div");
      statusEl.className = "gem-ws-studio-status";
      statusEl.setAttribute("data-studio-status", "true");
      statusEl.textContent = studioState.statusText;
      card.appendChild(statusEl);
    }

    if (studioState.generationError) {
      const genErrStrip = createErrorStrip(
        studioState.generationError,
        () => void generateImage(),
        "data-studio-generate-retry",
      );
      if (genErrStrip) card.appendChild(genErrStrip);
    }

    // B. 横向肖像风格模板画廊（优先渲染官网实时签发代理缩略图，离线/加载中自动回退优雅渐变）
    const carousel = doc.createElement("div");
    carousel.className = "gem-img-template-carousel";
    carousel.setAttribute("role", "list");
    const useLiveTemplates = Array.isArray(studioState.templates) && studioState.templates.length > 0;
    const displayTemplates = useLiveTemplates
      ? studioState.templates.map((tpl, idx) => ({
          key: tpl.key,
          label: tpl.label,
          streamUrl: tpl.streamUrl,
          style: "auto",
          bg: OFFICIAL_IMAGE_TEMPLATES[idx % OFFICIAL_IMAGE_TEMPLATES.length].bg,
          prompt: "",
        }))
      : OFFICIAL_IMAGE_TEMPLATES;

    for (const tpl of displayTemplates) {
      const tplCard = doc.createElement("button");
      tplCard.type = "button";
      const isSelected =
        (studioState.selectedTemplateKey && studioState.selectedTemplateKey === tpl.key) ||
        (!useLiveTemplates && studioState.style === tpl.style && studioState.prompt.startsWith(tpl.prompt));
      tplCard.className = `gem-img-tpl-card${isSelected ? " is-active" : ""}`;
      tplCard.setAttribute("data-studio-style", tpl.style);
      tplCard.setAttribute("data-template-key", tpl.key);
      tplCard.style.background = tpl.bg;
      if (tpl.streamUrl && isSafeMediaStreamUrl(tpl.streamUrl)) {
        const thumbImg = doc.createElement("img");
        thumbImg.className = "gem-img-tpl-img";
        thumbImg.src = tpl.streamUrl;
        thumbImg.alt = tpl.label;
        thumbImg.setAttribute("loading", "lazy");
        tplCard.appendChild(thumbImg);
      }
      const lbl = doc.createElement("span");
      lbl.className = "gem-img-tpl-label";
      lbl.textContent = tpl.label;
      tplCard.appendChild(lbl);
      tplCard.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        if (studioState.selectedTemplateKey === tpl.key) {
          studioState.selectedTemplateKey = "";
          studioState.selectedTemplateLabel = "";
          studioState.style = "auto";
        } else {
          studioState.selectedTemplateKey = tpl.key;
          studioState.selectedTemplateLabel = tpl.label;
          if (tpl.style && tpl.style !== "auto") {
            studioState.style = tpl.style;
          }
          if (!useLiveTemplates && tpl.prompt) {
            if (
              !normalizeText(studioState.prompt) ||
              OFFICIAL_IMAGE_TEMPLATES.some((t) => studioState.prompt === t.prompt)
            ) {
              studioState.prompt = tpl.prompt;
            }
          }
        }
        render();
        emitStateChange();
        promptInputEl?.focus?.();
      });
      carousel.appendChild(tplCard);
    }

    stage.appendChild(card);

    // C. 本次生成进度骨架 / 最新生成结果展示区（位于输入卡与模板之间，生成结果一目了然）
    if (studioState.generating) {
      const genStage = doc.createElement("div");
      genStage.className = "gem-img-result-stage is-generating";
      genStage.setAttribute("data-studio-generating-card", "true");
      const skelBox = doc.createElement("div");
      skelBox.className = "gem-img-gen-skeleton";
      const ratioCss = (studioState.aspectRatio || "1:1").replace(":", " / ");
      skelBox.style.aspectRatio = ratioCss;
      const skelInner = doc.createElement("div");
      skelInner.className = "gem-img-gen-skeleton-inner";
      const skelSpin = doc.createElement("div");
      skelSpin.className = "gem-img-gen-spinner";
      const skelLabel = doc.createElement("div");
      skelLabel.className = "gem-img-gen-label";
      skelLabel.textContent = String(studioState.statusText || UI_COPY.streaming.generatingImage);
      const skelMeta = doc.createElement("div");
      skelMeta.className = "gem-img-gen-meta";
      skelMeta.textContent = `${modelLbl} · ${studioState.aspectRatio || "1:1"} · ${studioState.outputFormat === "gif" ? "GIF" : "Image"}`;
      skelInner.appendChild(skelSpin);
      skelInner.appendChild(skelLabel);
      skelInner.appendChild(skelMeta);
      skelBox.appendChild(skelInner);
      genStage.appendChild(skelBox);
      stage.appendChild(genStage);
    } else if (studioState.lastGeneratedImages.length > 0 || studioState.lastGeneratedText) {
      const resStage = doc.createElement("div");
      resStage.className = "gem-img-result-stage";
      resStage.setAttribute("data-studio-result-stage", "true");

      for (const imgItem of studioState.lastGeneratedImages) {
        if (!isSafeMediaStreamUrl(imgItem.streamUrl)) continue;
        const fig = doc.createElement("div");
        fig.className = "gem-img-result-card";

        const imgBtn = doc.createElement("button");
        imgBtn.type = "button";
        imgBtn.className = "gem-img-result-preview-btn";
        imgBtn.setAttribute("aria-label", "点击查看大图");
        const imgEl = doc.createElement("img");
        imgEl.className = "gem-img-result-img";
        imgEl.src = imgItem.streamUrl;
        imgEl.alt = imgItem.alt || studioState.prompt || "生成图像";
        imgBtn.appendChild(imgEl);
        imgBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          lightbox?.open?.(studioState.lastGeneratedImages, studioState.lastGeneratedImages.indexOf(imgItem));
        });
        fig.appendChild(imgBtn);

        const bar = doc.createElement("div");
        bar.className = "gem-img-result-actions";

        const dlLink = doc.createElement("a");
        dlLink.className = "gem-img-result-btn gem-img-result-btn--primary";
        dlLink.href = imgItem.streamUrl.includes("?")
          ? `${imgItem.streamUrl}&download=1`
          : `${imgItem.streamUrl}?download=1`;
        dlLink.setAttribute("download", "");
        dlLink.setAttribute("data-studio-download", "true");
        dlLink.innerHTML = `<span class="gem-ws-icon">${Icons.download}</span><span>下载原图</span>`;
        bar.appendChild(dlLink);

        const remixBtn = doc.createElement("button");
        remixBtn.type = "button";
        remixBtn.className = "gem-img-result-btn";
        remixBtn.setAttribute("data-studio-remix", "true");
        remixBtn.textContent = "以此图继续改图";
        remixBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          addReferenceFromMedia(imgItem);
        });
        bar.appendChild(remixBtn);

        const resultCid = normalizeText(imgItem.cid || studioState.lastGeneratedCid);
        if (resultCid) {
          const chatBtn = doc.createElement("button");
          chatBtn.type = "button";
          chatBtn.className = "gem-img-result-btn";
          chatBtn.setAttribute("data-studio-open-chat", resultCid);
          chatBtn.textContent = "在对话中继续修改";
          chatBtn.addEventListener("click", (ev) => {
            ev.stopPropagation?.();
            handleJumpToChat({ cid: resultCid });
          });
          bar.appendChild(chatBtn);
        }

        fig.appendChild(bar);
        resStage.appendChild(fig);
      }

      if (studioState.lastGeneratedText) {
        const txtCard = doc.createElement("div");
        txtCard.className = "gem-img-result-text";
        txtCard.setAttribute("data-studio-result-text", "true");
        txtCard.textContent = studioState.lastGeneratedText;
        resStage.appendChild(txtCard);
      }

      stage.appendChild(resStage);
    }

    stage.appendChild(carousel);
    shell.appendChild(stage);

    // 已有作品展示（生产环境提交直达对话流，创作台保持 1:1 官网极简画布；独立挂载/测试模式保留画廊）
    if (typeof onSubmitToChat !== "function" && studioState.items.length > 0) {
      const galleryPane = doc.createElement("div");
      galleryPane.className = "gem-ws-studio-gallery";
      studioGallery = createMediaGallery({
        items: studioState.items,
        doc,
        apiClient: api,
        overlayManager: overlays,
        lightbox,
        appStore: store,
        draftStore: drafts,
        onJumpToChat: (payload) => handleJumpToChat(payload),
        onRemixImage: (payload) => {
          addReferenceFromMedia(payload);
        },
      });
      if (studioGallery?.element) {
        galleryPane.appendChild(studioGallery.element);
      }
      shell.appendChild(galleryPane);
    }
  }

  function renderScheduledView(shell) {
    // 1:1 复刻官网 Scheduled（01_scheduled_list.png & 用户图 1/2）：极简居中单列、中性筛选下拉、输入胶囊 + 右侧新建圆钮、单卡分组列表 + 右侧滑出抽屉
    shell.classList.add("gem-ws-scheduled-official");
    if (activeModalOverlayId === SCHEDULED_MODAL_OVERLAY_ID) {
      shell.classList.add("has-sched-pane");
    }

    if (doc && typeof doc.addEventListener === "function" && !scheduledOutsideClickBound) {
      doc.addEventListener("click", handleScheduledDocClick);
      scheduledOutsideClickBound = true;
    }

    // 1. 顶栏：左侧“定时任务”标题 + 右侧单个浅灰筛选下拉胶囊 [ ▽ 全部 ]
    const header = doc.createElement("div");
    header.className = "gem-sched-header";

    const titleEl = doc.createElement("h1");
    titleEl.className = "gem-sched-title";
    titleEl.textContent = UI_COPY.nav.scheduled;

    const filterWrap = doc.createElement("div");
    filterWrap.className = "gem-sched-filter-wrap";

    const filterBtn = doc.createElement("button");
    filterBtn.type = "button";
    filterBtn.className = "gem-sched-filter-btn";
    filterBtn.setAttribute("aria-haspopup", "menu");
    filterBtn.setAttribute("aria-expanded", scheduledFilterMenuOpen ? "true" : "false");
    filterBtn.setAttribute("data-scheduled-filter-trigger", "true");
    filterBtn.innerHTML = `<span class="gem-ws-icon">${Icons.filter}</span><span>${SCHEDULED_FILTER_LABELS[scheduledState.filter] || "全部"}</span>`;
    filterBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      scheduledOpenRowMenuId = "";
      scheduledFilterMenuOpen = !scheduledFilterMenuOpen;
      syncScheduledMenusDom();
    });

    const filterMenu = doc.createElement("div");
    filterMenu.className = scheduledFilterMenuOpen
      ? "gem-sched-filter-menu is-open"
      : "gem-sched-filter-menu";
    filterMenu.setAttribute("role", "menu");
    for (const status of SCHEDULED_FILTERS) {
      const opt = doc.createElement("button");
      opt.type = "button";
      opt.className =
        scheduledState.filter === status
          ? "gem-sched-menu-item is-active"
          : "gem-sched-menu-item";
      opt.setAttribute("role", "menuitemradio");
      opt.setAttribute("aria-checked", scheduledState.filter === status ? "true" : "false");
      opt.setAttribute("data-scheduled-filter", status);

      const labelSpan = doc.createElement("span");
      labelSpan.textContent = SCHEDULED_FILTER_LABELS[status];
      opt.appendChild(labelSpan);

      const cnt = scheduledState.counts?.[status];
      if (typeof cnt === "number" && scheduledState.loaded) {
        const cntSpan = doc.createElement("span");
        cntSpan.className = "gem-sched-menu-count";
        cntSpan.textContent = String(cnt);
        opt.appendChild(cntSpan);
      }

      opt.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        scheduledFilterMenuOpen = false;
        syncScheduledMenusDom();
        void setScheduledFilter(status);
      });
      filterMenu.appendChild(opt);
    }

    filterWrap.appendChild(filterBtn);
    filterWrap.appendChild(filterMenu);
    header.appendChild(titleEl);
    header.appendChild(filterWrap);
    shell.appendChild(header);

    // 2. 简洁副标题（1:1 官网单行灰色说明，无多余横幅/蓝色按钮）
    const subP = doc.createElement("p");
    subP.className = "gem-sched-subtitle";
    subP.textContent = "让 Gemini 自动处理例行任务、追踪更新并为你采取行动。";
    shell.appendChild(subP);

    // 3. 输入胶囊行：左侧白底“描述一项任务”胶囊输入框（带麦克风）+ 右侧独立浅灰圆形新建按钮 [ ✎ ]
    const composerRow = doc.createElement("div");
    composerRow.className = "gem-sched-composer-row";

    const pillWrap = doc.createElement("div");
    pillWrap.className = "gem-sched-composer-pill";

    const quickInput = doc.createElement("input");
    quickInput.type = "text";
    quickInput.className = "gem-sched-composer-input";
    quickInput.value = scheduledQuickDraft;
    quickInput.setAttribute("placeholder", "描述一项任务");
    quickInput.setAttribute("data-scheduled-quick-input", "true");
    quickInput.addEventListener("input", (ev) => {
      scheduledQuickDraft = ev?.target?.value ?? quickInput.value ?? "";
    });
    quickInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault?.();
        const text = normalizeText(scheduledQuickDraft || quickInput.value);
        scheduledQuickDraft = "";
        quickInput.value = "";
        if (text) {
          openScheduledModal({
            title: text.length > 28 ? text.slice(0, 28) : text,
            prompt: text,
            enabled: true,
          });
        } else {
          openScheduledModal(null);
        }
      }
    });

    const micBtn = doc.createElement("button");
    micBtn.type = "button";
    micBtn.className = "gem-sched-pill-mic-btn";
    micBtn.setAttribute("aria-label", "语音描述任务");
    micBtn.setAttribute("title", "描述任务");
    setIconHtml(micBtn, Icons.mic);
    micBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      const text = normalizeText(scheduledQuickDraft || quickInput.value);
      if (text) {
        scheduledQuickDraft = "";
        quickInput.value = "";
        openScheduledModal({
          title: text.length > 28 ? text.slice(0, 28) : text,
          prompt: text,
          enabled: true,
        });
      } else {
        quickInput.focus?.();
      }
    });

    pillWrap.appendChild(quickInput);
    pillWrap.appendChild(micBtn);

    const createBtn = doc.createElement("button");
    createBtn.type = "button";
    createBtn.className = "gem-sched-compose-btn";
    createBtn.setAttribute("data-scheduled-create", "true");
    createBtn.setAttribute("aria-label", UI_COPY.workspace.newScheduledTask);
    createBtn.setAttribute("title", UI_COPY.workspace.newScheduledTask);
    setIconHtml(createBtn, Icons.newChat);
    createBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      const text = normalizeText(scheduledQuickDraft || quickInput.value);
      scheduledQuickDraft = "";
      quickInput.value = "";
      openScheduledModal(
        text
          ? { title: text.length > 28 ? text.slice(0, 28) : text, prompt: text, enabled: true }
          : null,
      );
    });

    composerRow.appendChild(pillWrap);
    composerRow.appendChild(createBtn);
    shell.appendChild(composerRow);

    const errStrip = createErrorStrip(
      scheduledState.error,
      () =>
        void loadScheduledTasks({
          status: scheduledState.lastFailedFilter || scheduledState.filter,
          force: true,
          refresh: true,
        }),
    );
    if (errStrip) shell.appendChild(errStrip);

    const visibleTasks =
      scheduledState.filter === "all"
        ? scheduledState.items
        : scheduledState.items.filter((t) => t.status === scheduledState.filter);

    if (scheduledState.loading && visibleTasks.length === 0) {
      const skel = doc.createElement("div");
      skel.className = "gem-lib-loading-skeleton";
      skel.setAttribute("aria-busy", "true");
      for (let i = 0; i < 3; i += 1) {
        const bar = doc.createElement("div");
        bar.className = "gem-lib-skel-row";
        skel.appendChild(bar);
      }
      shell.appendChild(skel);
      return;
    }

    const buildTaskSection = (sectionTitle, tasks) => {
      if (!tasks.length) return null;
      const sec = doc.createElement("section");
      sec.className = "gem-sched-section";

      const heading = doc.createElement("h2");
      heading.className = "gem-sched-sec-title";
      heading.textContent = sectionTitle;
      sec.appendChild(heading);

      const groupCard = doc.createElement("div");
      groupCard.className = "gem-sched-group-card";

      for (const task of tasks) {
        const isRunning = runningScheduledIds.has(task.id);
        const isBusy = pendingScheduledIds.has(task.id) || isRunning;
        const resultCid = normalizeText(task.lastRunCid || task.cid || task.threadCid);
        const isSelected =
          activeModalOverlayId === SCHEDULED_MODAL_OVERLAY_ID && scheduledEditingId === task.id;

        const rowClasses = ["gem-sched-row"];
        if (!task.enabled) rowClasses.push("is-paused");
        if (isSelected) rowClasses.push("is-selected");
        if (task.hasUnreadRun) rowClasses.push("has-unread");

        const row = doc.createElement("article");
        row.className = rowClasses.join(" ");
        row.setAttribute("data-scheduled-id", task.id);
        row.setAttribute("data-scheduled-status", task.status);
        if (task.hasUnreadRun) row.setAttribute("data-scheduled-unread", "true");

        row.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          scheduledFilterMenuOpen = false;
          scheduledOpenRowMenuId = "";
          syncScheduledMenusDom();
          openScheduledModal(task);
        });

        const copy = doc.createElement("div");
        copy.className = "gem-sched-row-copy";

        const titleRow = doc.createElement("div");
        titleRow.className = "gem-sched-row-title-line";
        const titleSpan = doc.createElement("span");
        titleSpan.className = "gem-sched-row-title";
        titleSpan.textContent = task.title;
        titleRow.appendChild(titleSpan);

        if (task.hasUnreadRun) {
          const unreadDot = doc.createElement("span");
          unreadDot.className = "gem-sched-unread-pill";
          unreadDot.setAttribute("data-scheduled-unread-pill", task.id);
          unreadDot.textContent = "新结果";
          titleRow.appendChild(unreadDot);
        }

        const metaParts = [];
        const primarySchedule = normalizeText(task.schedule || task.cadence);
        const subtitleText = normalizeText(task.subtitle);
        if (primarySchedule && subtitleText && subtitleText.toLowerCase().startsWith(primarySchedule.toLowerCase())) {
          metaParts.push(subtitleText);
        } else {
          if (primarySchedule) metaParts.push(primarySchedule);
          if (subtitleText && subtitleText !== primarySchedule) {
            metaParts.push(subtitleText);
          }
        }
        if (isRunning) {
          metaParts.push("执行中…");
        } else if (task.enabled && task.autoDispatchAt) {
          const nextStr = formatShortTimestamp(task.autoDispatchAt);
          if (nextStr) metaParts.push(`预计触发 ${nextStr}`);
        } else if (task.lastRunAt) {
          const lastStr = formatShortTimestamp(task.lastRunAt);
          if (lastStr) metaParts.push(`上次运行 ${lastStr}`);
        }

        const subSpan = doc.createElement("div");
        subSpan.className = "gem-sched-row-sub";
        subSpan.textContent = metaParts.join(" · ") || (task.enabled ? "等待运行" : "已暂停");

        copy.appendChild(titleRow);
        copy.appendChild(subSpan);

        // 右侧悬停动作图标（1:1 官网：前往对话气泡 + ⋮ 更多菜单，零杂乱平铺蓝色按钮）
        const rowActions = doc.createElement("div");
        rowActions.className = "gem-sched-row-actions";

        if (resultCid) {
          const openBtn = doc.createElement("button");
          openBtn.type = "button";
          openBtn.className = "gem-sched-row-ico-btn";
          openBtn.setAttribute("data-scheduled-open-chat", resultCid);
          openBtn.setAttribute("aria-label", "前往对话");
          openBtn.setAttribute("title", "前往对话");
          setIconHtml(openBtn, Icons.chatBubble);
          openBtn.addEventListener("click", (ev) => {
            ev.stopPropagation?.();
            openScheduledTaskResult(task, resultCid);
          });
          rowActions.appendChild(openBtn);
        }

        const menuWrap = doc.createElement("div");
        menuWrap.className = "gem-sched-menu-wrap";

        const moreBtn = doc.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "gem-sched-row-ico-btn";
        moreBtn.setAttribute("aria-label", "更多操作");
        moreBtn.setAttribute("title", "更多操作");
        moreBtn.disabled = isBusy;
        setIconHtml(moreBtn, Icons.dotsVertical);
        moreBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          scheduledFilterMenuOpen = false;
          scheduledOpenRowMenuId = scheduledOpenRowMenuId === task.id ? "" : task.id;
          syncScheduledMenusDom();
        });

        const rowMenu = doc.createElement("div");
        rowMenu.className =
          scheduledOpenRowMenuId === task.id
            ? "gem-sched-row-menu is-open"
            : "gem-sched-row-menu";
        rowMenu.setAttribute("role", "menu");
        rowMenu.setAttribute("data-scheduled-row-menu", task.id);

        const toggleBtn = doc.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = "gem-sched-menu-item";
        toggleBtn.setAttribute("role", "menuitem");
        toggleBtn.setAttribute("data-scheduled-toggle", task.id);
        toggleBtn.disabled = isBusy;
        toggleBtn.innerHTML = `<span class="gem-ws-icon">${task.enabled ? Icons.pauseOutline : Icons.playOutline}</span><span>${task.enabled ? "暂停" : "恢复"}</span>`;
        toggleBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          scheduledOpenRowMenuId = "";
          syncScheduledMenusDom();
          void toggleScheduledTask(task.id);
        });

        const runBtn = doc.createElement("button");
        runBtn.type = "button";
        runBtn.className = "gem-sched-menu-item";
        runBtn.setAttribute("role", "menuitem");
        runBtn.setAttribute("data-scheduled-run", task.id);
        runBtn.disabled = isBusy;
        runBtn.innerHTML = `<span class="gem-ws-icon">${Icons.playOutline}</span><span>${isRunning ? "执行中…" : "立即执行"}</span>`;
        runBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          scheduledOpenRowMenuId = "";
          syncScheduledMenusDom();
          void runScheduledTaskNow(task.id);
        });

        const editBtn = doc.createElement("button");
        editBtn.type = "button";
        editBtn.className = "gem-sched-menu-item";
        editBtn.setAttribute("role", "menuitem");
        editBtn.setAttribute("data-scheduled-edit", task.id);
        editBtn.disabled = isBusy;
        editBtn.innerHTML = `<span class="gem-ws-icon">${Icons.pencil}</span><span>${UI_COPY.workspace.edit}</span>`;
        editBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          scheduledOpenRowMenuId = "";
          syncScheduledMenusDom();
          openScheduledModal(task);
        });

        const delBtn = doc.createElement("button");
        delBtn.type = "button";
        delBtn.className = "gem-sched-menu-item is-danger";
        delBtn.setAttribute("role", "menuitem");
        delBtn.setAttribute("data-scheduled-delete", task.id);
        delBtn.setAttribute("aria-label", `删除 ${task.title}`);
        delBtn.disabled = isBusy;
        delBtn.innerHTML = `<span class="gem-ws-icon">${Icons.trash}</span><span>删除</span>`;
        delBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          scheduledOpenRowMenuId = "";
          syncScheduledMenusDom();
          void deleteScheduledTask(task.id);
        });

        rowMenu.appendChild(toggleBtn);
        rowMenu.appendChild(runBtn);
        rowMenu.appendChild(editBtn);
        rowMenu.appendChild(delBtn);

        menuWrap.appendChild(moreBtn);
        menuWrap.appendChild(rowMenu);
        rowActions.appendChild(menuWrap);

        row.appendChild(copy);
        row.appendChild(rowActions);
        groupCard.appendChild(row);
      }

      sec.appendChild(groupCard);
      return sec;
    };

    if (visibleTasks.length === 0 && !scheduledState.loading) {
      const emptyNote = doc.createElement("div");
      emptyNote.className = "gem-sched-empty-note";
      emptyNote.setAttribute("data-empty-state", "noScheduledTasks");
      const msg = doc.createElement("p");
      msg.className = "gem-ws-empty-message";
      msg.textContent = UI_COPY.emptyStates.noScheduledTasks;
      emptyNote.appendChild(msg);
      shell.appendChild(emptyNote);
    } else if (scheduledState.filter === "all") {
      const activeTasks = visibleTasks.filter((t) => t.enabled);
      const pausedTasks = visibleTasks.filter((t) => !t.enabled);
      const activeSec = buildTaskSection("进行中", activeTasks);
      const pausedSec = buildTaskSection("已暂停", pausedTasks);
      if (activeSec) shell.appendChild(activeSec);
      if (pausedSec) shell.appendChild(pausedSec);
    } else {
      const sec = buildTaskSection(
        scheduledState.filter === "paused" ? "已暂停" : "进行中",
        visibleTasks,
      );
      if (sec) shell.appendChild(sec);
    }

    // 4. 推荐区（1:1 官网 Suggested 单卡细分割线列表，点击右侧滑出新建抽屉并预填）
    const sugSec = doc.createElement("section");
    sugSec.className = "gem-sched-section";
    const sugHeading = doc.createElement("h2");
    sugHeading.className = "gem-sched-sec-title";
    sugHeading.textContent = "推荐";
    sugSec.appendChild(sugHeading);

    const sugCard = doc.createElement("div");
    sugCard.className = "gem-sched-group-card";
    const suggestedTemplates = [
      {
        title: "整理我的订阅",
        desc: "每周梳理近期重点订阅与续费提醒，列出可精简项目。",
        prompt: "每周梳理近期重点待办事项、订阅续费节点与效率优化建议。",
        schedule: "每周一 09:00",
        repeatMode: "weekly",
        runDays: ["Monday"],
        runTime: "09:00",
      },
      {
        title: "每日早间科技简报",
        desc: "每天早上汇总过去 24 小时 AI 与科技行业的关键进展。",
        prompt: "每天早上汇总过去 24 小时 AI 与科技行业的关键进展与深度解读。",
        schedule: "每天 08:30",
        repeatMode: "daily",
        runTime: "08:30",
      },
      {
        title: "每周代码与学习复盘",
        desc: "结合本周重点技术主题生成结构化复习提纲与实践清单。",
        prompt: "结合本周重点技术主题生成结构化复习提纲与实践清单。",
        schedule: "每周五 18:00",
        repeatMode: "weekly",
        runDays: ["Friday"],
        runTime: "18:00",
      },
      {
        title: "起草工作进度周报",
        desc: "根据近期项目进展与里程碑整理一份清晰的工作总结。",
        prompt: "根据近期核心项目进展，帮我整理一份结构化的工作进度周报与下周计划。",
        schedule: "每周五 17:00",
        repeatMode: "weekly",
        runDays: ["Friday"],
        runTime: "17:00",
      },
      {
        title: "追踪前沿研究与开源动态",
        desc: "检索最新大模型论文与热门开源仓库更新并提炼亮点。",
        prompt: "检索最新大模型论文与热门开源仓库更新并提炼核心亮点。",
        schedule: "每天 20:00",
        repeatMode: "daily",
        runTime: "20:00",
      },
    ];

    for (const tpl of suggestedTemplates) {
      const sRow = doc.createElement("button");
      sRow.type = "button";
      sRow.className = "gem-sched-row gem-sched-row--suggested";
      const copy = doc.createElement("div");
      copy.className = "gem-sched-row-copy";
      const tEl = doc.createElement("span");
      tEl.className = "gem-sched-row-title";
      tEl.textContent = tpl.title;
      const dEl = doc.createElement("span");
      dEl.className = "gem-sched-row-sub";
      dEl.textContent = tpl.desc;
      copy.appendChild(tEl);
      copy.appendChild(dEl);
      sRow.appendChild(copy);
      sRow.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        openScheduledModal({
          title: tpl.title,
          prompt: tpl.prompt,
          schedule: tpl.schedule,
          repeatMode: tpl.repeatMode,
          runDays: tpl.runDays,
          runTime: tpl.runTime,
          enabled: true,
        });
      });
      sugCard.appendChild(sRow);
    }

    sugSec.appendChild(sugCard);
    shell.appendChild(sugSec);
  }

  function renderDailyBriefView(shell) {
    shell.appendChild(
      createHeader(UI_COPY.nav.dailyBrief, {
        label: dailyBriefState.refreshing
          ? SECONDARY_EXTENDED_COPY.refreshingBrief
          : UI_COPY.workspace.refreshNow,
        attr: "data-brief-refresh",
        variant: "tonal",
        disabled: dailyBriefState.refreshing,
        onClick: () => void refreshDailyBrief(),
      }),
    );

    const errStrip = createErrorStrip(
      dailyBriefState.error,
      () => {
        if (dailyBriefState.lastFailedAction === "load") {
          void loadDailyBrief({ force: true });
        } else {
          void refreshDailyBrief();
        }
      },
      "data-brief-retry",
    );
    if (errStrip) shell.appendChild(errStrip);

    const brief = dailyBriefState.brief;
    if ((!brief || brief.isEmpty) && !dailyBriefState.loading && !dailyBriefState.refreshing) {
      const introCard = doc.createElement("div");
      introCard.className = "gem-ws-brief-showcase";
      const badgeRow = doc.createElement("div");
      badgeRow.className = "gem-ws-brief-badges";
      for (const svg of [Icons.gmailMini, Icons.calendarMini, Icons.mapsMini]) {
        const b = doc.createElement("span");
        b.className = "gem-ws-brief-app-badge";
        setIconHtml(b, svg);
        badgeRow.appendChild(b);
      }
      const h3 = doc.createElement("h3");
      h3.className = "gem-ws-brief-showcase-title";
      h3.textContent = "你的一天，井井有条";
      const subP = doc.createElement("p");
      subP.className = "gem-ws-brief-showcase-sub";
      subP.textContent = "汇聚邮件、日程与近期对话精华，每天清晨为你呈上专属简报。";
      const feats = doc.createElement("ul");
      feats.className = "gem-ws-brief-feature-list";
      for (const line of [
        "快速浏览重要对话脉络、邮件重点与每日动态摘要",
        "提前梳理今日日程安排、待办事项与关键准备要点",
        "支持一键追问与展开深度跟进，随时刷新最新简报",
      ]) {
        const li = doc.createElement("li");
        li.textContent = line;
        feats.appendChild(li);
      }
      introCard.appendChild(badgeRow);
      introCard.appendChild(h3);
      introCard.appendChild(subP);
      introCard.appendChild(feats);

      const emptyCard = createEmptyCard(
        "noDailyBrief",
        Icons.dailyBrief,
        UI_COPY.workspace.refreshNow,
        () => void refreshDailyBrief(),
      );
      emptyCard.classList.add("gem-ws-empty-card--embedded");
      introCard.appendChild(emptyCard);
      shell.appendChild(introCard);
      return;
    }

    if (!brief) return;

    const cleanBriefCopy = (txt, stripHeading = "") => {
      let s = String(txt || "")
        .replace(/\b(?:more_horiz|more_vert|open_in_new|arrow_forward|chevron_right|tune)\b/g, " ")
        .replace(/\blink\s+See\s+chat\b/gi, "\n")
        .replace(/\bSee\s+chat\b/gi, "\n")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
      if (stripHeading && s.startsWith(stripHeading)) {
        s = s.slice(stripHeading.length).trim();
      }
      return s;
    };

    const hero = doc.createElement("article");
    hero.className = "gem-ws-card gem-ws-brief-hero";
    hero.setAttribute("data-brief-hero", "true");

    const titleEl = doc.createElement("h3");
    titleEl.className = "gem-ws-brief-hero-title";
    titleEl.textContent = brief.title;
    hero.appendChild(titleEl);

    const firstSecSummary = cleanBriefCopy(brief.sections?.[0]?.summary || "", brief.sections?.[0]?.title || "");
    const cleanHeroSummary = cleanBriefCopy(brief.summary || "", brief.sections?.[0]?.title || "");
    if (cleanHeroSummary && cleanHeroSummary !== firstSecSummary) {
      const sum = doc.createElement("p");
      sum.className = "gem-ws-brief-summary";
      sum.textContent = cleanHeroSummary;
      hero.appendChild(sum);
    }

    if (brief.cid) {
      const jumpBtn = doc.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "gem-ws-btn gem-ws-btn--ghost";
      jumpBtn.setAttribute("data-brief-jump-cid", brief.cid);
      jumpBtn.textContent = UI_COPY.canvasMedia.jumpToOriginalChat;
      jumpBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        handleJumpToChat({ cid: brief.cid, item: brief });
      });
      hero.appendChild(jumpBtn);
    }
    shell.appendChild(hero);

    if (brief.sections.length > 0) {
      const secGrid = doc.createElement("div");
      secGrid.className = "gem-ws-brief-sections";
      for (const sec of brief.sections) {
        const card = doc.createElement("article");
        card.className = "gem-ws-card gem-ws-brief-section";
        card.setAttribute("data-brief-section-id", sec.id);

        const h4 = doc.createElement("h4");
        h4.className = "gem-ws-card-title";
        h4.textContent = sec.title;
        card.appendChild(h4);

        const cleanSecBody = cleanBriefCopy(sec.summary || "", sec.title);
        if (cleanSecBody) {
          const lines = cleanSecBody
            .split(/\n+/)
            .map((l) => l.trim())
            .filter(Boolean);
          if (lines.length > 1) {
            const itemsWrap = doc.createElement("div");
            itemsWrap.className = "gem-ws-brief-items";
            for (const line of lines) {
              const p = doc.createElement("p");
              p.className = "gem-ws-brief-item-desc";
              p.textContent = line;
              itemsWrap.appendChild(p);
            }
            card.appendChild(itemsWrap);
          } else {
            const p = doc.createElement("p");
            p.className = "gem-ws-brief-item-desc";
            p.textContent = cleanSecBody;
            card.appendChild(p);
          }
        }

        if (sec.cid) {
          const btn = doc.createElement("button");
          btn.type = "button";
          btn.className = "gem-ws-btn gem-ws-btn--ghost";
          btn.textContent = UI_COPY.canvasMedia.jumpToOriginalChat;
          btn.addEventListener("click", (ev) => {
            ev.stopPropagation?.();
            handleJumpToChat({ cid: sec.cid, item: sec });
          });
          card.appendChild(btn);
        }

        secGrid.appendChild(card);
      }
      shell.appendChild(secGrid);
    }

    if (brief.citations.length > 0) {
      const citeBar = doc.createElement("div");
      citeBar.className = "gem-ws-brief-citations";
      for (const cite of brief.citations) {
        const safeUrl = sanitizeExternalHttpUrl(cite.url);
        if (!safeUrl) continue;
        const link = doc.createElement("a");
        link.className = "gem-ws-cite-pill";
        link.href = safeUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = cite.title;
        citeBar.appendChild(link);
      }
      if (citeBar.children.length > 0) {
        shell.appendChild(citeBar);
      }
    }
  }

  function render() {
    if (destroyed || !containerEl || !doc || typeof doc.createElement !== "function") return;
    const prevActive = doc.activeElement;
    const wasPromptFocused = Boolean(
      activeView === "images" &&
        prevActive &&
        (prevActive === promptInputEl ||
          prevActive.getAttribute?.("data-studio-prompt") === "true"),
    );
    const prevSelStart = wasPromptFocused ? prevActive.selectionStart : null;
    const prevSelEnd = wasPromptFocused ? prevActive.selectionEnd : null;

    destroyGalleries();
    containerEl.innerHTML = "";
    promptInputEl = null;

    const shell = doc.createElement("section");
    shell.className = "gem-ws-view-shell";
    shell.setAttribute("data-secondary-view", activeView);

    if (activeView === "library") renderLibraryView(shell);
    else if (activeView === "images") renderImagesStudioView(shell);
    else if (activeView === "scheduled") renderScheduledView(shell);
    else if (activeView === "daily-brief") renderDailyBriefView(shell);

    containerEl.appendChild(shell);

    if (wasPromptFocused && activeView === "images" && promptInputEl) {
      promptInputEl.focus?.();
      if (
        typeof promptInputEl.setSelectionRange === "function" &&
        Number.isInteger(prevSelStart) &&
        Number.isInteger(prevSelEnd)
      ) {
        try {
          promptInputEl.setSelectionRange(prevSelStart, prevSelEnd);
        } catch {
          // 忽略非文本控件选区恢复异常
        }
      }
    }
  }

  function consumePendingReferenceParams(params = {}) {
    if (!params || typeof params !== "object") return;
    const refObj =
      params.referenceImage && typeof params.referenceImage === "object"
        ? params.referenceImage
        : params.mediaToken
          ? {
              mediaToken: params.mediaToken,
              mediaId: params.mediaId || "",
              streamUrl: `/api/gemini/media/${encodeURIComponent(params.mediaToken)}`,
              sourceCid: params.sourceCid || "",
              kind: MEDIA_KINDS.IMAGE,
            }
          : null;
    if (!refObj) return;
    const sig = `${refObj.mediaToken || ""}|${refObj.mediaId || ""}|${refObj.streamUrl || ""}`;
    if (!sig || sig === lastConsumedRefSignature) return;
    lastConsumedRefSignature = sig;
    addReferenceFromMedia(refObj);
  }

  async function loadCurrentView({ force = false } = {}) {
    if (activeView === "library") return loadLibrary({ force });
    if (activeView === "images") return loadImagesStudio({ force });
    if (activeView === "scheduled") return loadScheduledTasks({ force });
    if (activeView === "daily-brief") return loadDailyBrief({ force });
    return { ok: true };
  }

  async function setView(view, params = {}) {
    if (destroyed) return;
    if (!SECONDARY_VIEWS.includes(view)) return;
    if (view !== "scheduled") {
      closeScheduledModal();
    }
    activeView = view;
    if (activeView === "images") {
      consumePendingReferenceParams(params);
    }
    render();
    emitStateChange();
    if (autoLoad) {
      await loadCurrentView({ force: false });
    }
  }

  async function mount(nextContainer = null, view = null) {
    if (destroyed) return;
    if (nextContainer) containerEl = nextContainer;
    if (view && SECONDARY_VIEWS.includes(view)) {
      activeView = view;
    }

    const currentStoreState = store.getState();
    if (activeView === "images" && currentStoreState.view === "images") {
      consumePendingReferenceParams(currentStoreState.viewParams);
    }

    if (!unsubscribeStore) {
      unsubscribeStore = store.subscribe((nextState) => {
        if (destroyed) return;
        if (nextState.view !== "scheduled") {
          closeScheduledModal();
        }
        if (SECONDARY_VIEWS.includes(nextState.view)) {
          const changed = nextState.view !== activeView;
          activeView = nextState.view;
          if (activeView === "images") {
            consumePendingReferenceParams(nextState.viewParams);
          }
          render();
          if (changed && autoLoad) {
            void loadCurrentView({ force: false });
          }
        }
      });
    }

    mounted = true;
    render();
    if (autoLoad) {
      await loadCurrentView({ force: false });
    }
  }

  function getState() {
    return Object.freeze({
      mounted,
      destroyed,
      view: activeView,
      library: Object.freeze({
        filter: libraryState.filter,
        items: cloneList(libraryState.items),
        loading: libraryState.loading,
        loaded: libraryState.loaded,
        error: libraryState.error ? { ...libraryState.error } : null,
      }),
      images: Object.freeze({
        prompt: studioState.prompt,
        aspectRatio: studioState.aspectRatio,
        style: studioState.style,
        outputFormat: studioState.outputFormat,
        references: studioState.references.map((r) => ({
          refKey: r.refKey,
          source: r.source,
          mediaId: r.mediaId || "",
          mediaToken: r.mediaToken || "",
          uploadId: r.uploadId || "",
          uploadPath: r.uploadPath || "",
          streamUrl: r.streamUrl || "",
          name: r.name,
          status: r.status,
          progress: r.progress,
          error: r.error ? { ...r.error } : null,
        })),
        items: cloneList(studioState.items),
        loading: studioState.loading,
        loaded: studioState.loaded,
        error: studioState.error ? { ...studioState.error } : null,
        generating: studioState.generating,
        activeRequestId: studioState.activeRequestId,
        activeCid: studioState.activeCid,
        queueAhead: studioState.queueAhead,
        statusText: studioState.statusText,
        generationError: studioState.generationError ? { ...studioState.generationError } : null,
        lastGeneratedImages: cloneList(studioState.lastGeneratedImages),
      }),
      scheduled: Object.freeze({
        filter: scheduledState.filter,
        items: cloneList(scheduledState.items),
        loading: scheduledState.loading,
        loaded: scheduledState.loaded,
        error: scheduledState.error ? { ...scheduledState.error } : null,
      }),
      dailyBrief: Object.freeze({
        brief: dailyBriefState.brief ? { ...dailyBriefState.brief } : null,
        loading: dailyBriefState.loading,
        loaded: dailyBriefState.loaded,
        refreshing: dailyBriefState.refreshing,
        error: dailyBriefState.error ? { ...dailyBriefState.error } : null,
      }),
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    viewSeq.library += 1;
    viewSeq.images += 1;
    viewSeq.scheduled += 1;
    viewSeq["daily-brief"] += 1;

    try {
      studioState.activeStreamHandle?.abort?.("DESTROY");
    } catch {
      // 忽略
    }
    try {
      activeSpeechRecognition?.abort?.();
    } catch {
      // 忽略
    }
    activeSpeechRecognition = null;
    studioState.recording = false;
    studioState.activeStreamHandle = null;
    studioState.activeRequestId = "";
    studioState.activeCid = "";
    studioState.generating = false;
    activeStopMarker = null;
    promptInputEl = null;

    for (const ref of studioState.references) {
      if (ref.status === "uploading" && ref.handle?.cancel) {
        ref.cancelled = true;
        void ref.handle.cancel();
      }
    }

    destroyGalleries();
    closeActiveModal();
    if (scheduledOutsideClickBound && doc && typeof doc.removeEventListener === "function") {
      doc.removeEventListener("click", handleScheduledDocClick);
      scheduledOutsideClickBound = false;
    }
    if (unsubscribeStore) {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    if (containerEl) {
      containerEl.innerHTML = "";
    }
  }

  return {
    mount,
    setView,
    render,
    invalidateCaches,
    loadLibrary,
    setLibraryFilter,
    loadImagesStudio,
    setStudioPrompt,
    setStudioAspectRatio,
    setStudioStyle,
    setStudioOutputFormat,
    addReferenceFromMedia,
    uploadReferenceFile,
    cancelReferenceUpload,
    retryReferenceUpload,
    removeReferenceItem,
    openReferencePickerModal,
    closeReferencePickerModal,
    generateImage,
    stopImageGeneration,
    loadScheduledTasks,
    setScheduledFilter,
    openScheduledModal,
    closeScheduledModal,
    submitScheduledTask,
    toggleScheduledTask,
    runScheduledTaskNow,
    openScheduledTaskResult,
    deleteScheduledTask,
    loadDailyBrief,
    refreshDailyBrief,
    getState,
    destroy,
  };
}
