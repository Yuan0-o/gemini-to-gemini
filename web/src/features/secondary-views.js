/**
 * Controllers for the four high-frequency secondary workspace views (M12 Frontend-Workspace).
 * - Image Studio (images): prompt, aspect ratio, image style, existing media-token reference images and streaming upload (progress/cancel/retry),
 *   generating in real time via POST SSE (never auto-replaying or crossing sessions); the gallery supports 'continue creating from this image as a reference'.
 * - Daily Brief (daily-brief): real summary cards, empty-state guidance, and 'Refresh now' (failures keep the existing brief intact with in-place retry).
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
import { resolveRecognitionLanguage } from "../core/speech.js";
import { coerceModelForTier, modelsForTier, normalizeAccountTier } from "../core/model-tier.js";
import {
  createImeEnterGuard,
  isMobileTouchInputEnv,
  shouldSubmitOnEnterKeydown,
} from "../core/input-env.js";

function tierFromStore(store) {
  const st = store?.getState?.() || {};
  return normalizeAccountTier(
    st.slotStatus?.accountTier || st.slotStatus?.googleTier || st.slotStatus?.health?.googleTier || "",
  );
}

export const SECONDARY_VIEWS = Object.freeze([
  "images",
  "daily-brief",
]);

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
  Object.freeze({ key: "auto", label: "Auto" }),
  Object.freeze({ key: "photorealistic", label: "Photorealistic" }),
  Object.freeze({ key: "illustration", label: "Illustration" }),
  Object.freeze({ key: "anime", label: "Anime" }),
  Object.freeze({ key: "cinematic", label: "Cinematic" }),
  Object.freeze({ key: "watercolor", label: "Watercolor" }),
  Object.freeze({ key: "oil_painting", label: "Oil painting" }),
  Object.freeze({ key: "3d_render", label: "3D render" }),
  Object.freeze({ key: "sketch", label: "Sketch" }),
  Object.freeze({ key: "minimalist", label: "Minimalist" }),
  Object.freeze({ key: "digital_art", label: "Digital art" }),
]);

export const IMAGE_STUDIO_MAX_REFERENCES = 8;
export const STUDIO_REF_PICKER_OVERLAY_ID = "gem-studio-ref-picker-modal";

export const SECONDARY_EXTENDED_COPY = Object.freeze({
  aspectRatio: "Aspect ratio",
  imageStyle: "Image style",
  addReferenceImage: "Add reference image",
  startGenerate: "Generate",
  refreshingBrief: "Refreshing brief...",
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
          title: normalizeText(s.title ?? s.heading) || `Brief highlight ${idx + 1}`,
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
            title: normalizeText(c.title) || normalizeText(c.domain) || "Source",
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
    initialView = "images",
    autoLoad = true,
    onJumpToChat = null,
    onSubmitToChat = null,
    onNewChat = null,
    onBack = null,
    onStateChange = null,
  } = options || {};

  let containerEl = initialContainer || null;
  let activeView = SECONDARY_VIEWS.includes(initialView) ? initialView : "images";
  let destroyed = false;
  let mounted = false;

  const viewSeq = {
    images: 0,
    "daily-brief": 0,
  };

  const SECONDARY_CACHE_TTL_MS = 90_000;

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

  const dailyBriefState = {
    brief: null,
    loaded: false,
    loading: false,
    refreshing: false,
    lastFailedAction: "",
    error: null,
  };

  let studioGallery = null;
  let activeModalBackdropEl = null;
  let activeModalOverlayId = "";
  let unsubscribeStore = null;
  let lastConsumedRefSignature = "";
  let promptInputEl = null;
  let promptImeGuard = null;
  let studioUploadInputEl = null;
  let activeStopMarker = null;

  function generateStudioUploadBatchId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
      return `batch_studio_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    }
    return `batch_studio_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
  let studioUploadBatchId = generateStudioUploadBatchId();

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
        // Ignore external state-subscription errors
      }
    }
  }

  function destroyGalleries() {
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
    if (activeModalBackdropEl) {
      activeModalBackdropEl.remove?.();
      activeModalBackdropEl = null;
    }
    if (idToClose && overlays?.has?.(idToClose)) {
      overlays.unregister(idToClose);
    }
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


  function invalidateCaches({ images = true } = {}) {
    if (images) {
      studioState.loaded = false;
      studioState.loadedAt = 0;
    }
  }

  // ===== 2. Image Studio (images) =====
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
      // Keep the existing gallery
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
      batchId: studioUploadBatchId,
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
      // Non-blocking upload cancel: ignore already-finished backend or network cleanup errors
    }
  }

  async function retryReferenceUpload(uploadId) {
    const targetId = normalizeText(uploadId);
    const idx = studioState.references.findIndex((r) => r.uploadId === targetId);
    if (idx < 0) {
      return { ok: false, uploadId: "", error: { message: "Reference image to retry not found" } };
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
    if (entry.source === "upload" && entry.uploadId && typeof api.cancelFileUpload === "function") {
      Promise.resolve(api.cancelFileUpload(entry.uploadId)).catch(() => {});
    }
    lastConsumedRefSignature = "";
    render();
    emitStateChange();
  }

  function collectReferencePickerCandidates() {
    return dedupeImageList(
      [...studioState.lastGeneratedImages, ...studioState.items],
      [],
    ).filter((imgItem) => isSafeMediaStreamUrl(imgItem.streamUrl));
  }

  function populateReferencePickerBody(body) {
    if (!body || !doc || typeof doc.createElement !== "function") return;
    body.innerHTML = "";
    const candidates = collectReferencePickerCandidates();
    if (candidates.length === 0) {
      const emptyMsg = doc.createElement("p");
      emptyMsg.className = "gem-ws-meta-sub";
      emptyMsg.setAttribute("data-ref-picker-empty", "true");
      emptyMsg.textContent =
        "No generated images to pick from yet. Upload a reference image instead, or refresh the gallery.";
      body.appendChild(emptyMsg);
      const uploadBtn = doc.createElement("button");
      uploadBtn.type = "button";
      uploadBtn.className = "gem-ws-btn gem-ws-btn--primary";
      uploadBtn.setAttribute("data-ref-picker-upload", "true");
      uploadBtn.textContent = UI_COPY.composer.uploadImage;
      uploadBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeReferencePickerModal();
        studioUploadInputEl?.click?.();
      });
      body.appendChild(uploadBtn);
      const refreshBtn = doc.createElement("button");
      refreshBtn.type = "button";
      refreshBtn.className = "gem-ws-btn gem-ws-btn--ghost";
      refreshBtn.setAttribute("data-ref-picker-refresh", "true");
      refreshBtn.textContent = UI_COPY.workspace.refreshNow;
      refreshBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void loadImagesStudio({ force: true }).then(() => populateReferencePickerBody(body));
      });
      body.appendChild(refreshBtn);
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
      thumb.addEventListener("error", () => {
        thumb.hidden = true;
        btn.setAttribute("data-picker-thumb-error", "true");
      });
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

  }

  async function generateImage({ cid = "" } = {}) {
    if (destroyed) {
      return { ok: false, requestId: "", images: [] };
    }
    if (studioState.generating) {
      return { ok: false, busy: true, requestId: studioState.activeRequestId, images: [] };
    }
    const activeModel = coerceModelForTier(store.getState().model, tierFromStore(store));
    const basePayload = buildStudioGeneratePayload({
      ...studioState,
      ...(activeModel ? { model: activeModel } : {}),
    });
    if (!basePayload.prompt) {
      return { ok: false, requestId: "", images: [], error: { message: "Please enter an image description prompt" } };
    }
    if (studioState.references.some((r) => r.status === "uploading")) {
      return { ok: false, requestId: "", images: [], error: { message: "Please wait for the reference image upload to finish" } };
    }
    // Never silently drop a selected reference: failed/missing uploads block
    // generation with a clear message instead of generating without it.
    const unsendableRefs = studioState.references.filter(
      (r) =>
        r.status === "error" ||
        (r.source === "upload" && !normalizeText(r.uploadPath)) ||
        (r.source !== "upload" && !normalizeText(r.mediaToken) && !isSafeMediaStreamUrl(r.streamUrl || "")),
    );
    if (unsendableRefs.length > 0) {
      const error = { message: UI_COPY.feedback.referenceNotSent };
      studioState.generationError = error;
      render();
      emitStateChange();
      return { ok: false, requestId: "", images: [], error };
    }
    // Refresh expired remix/reference tokens (cid + mediaId) before sending.
    if (typeof api.resolveRefreshedMediaUrl === "function") {
      for (const ref of studioState.references) {
        if (ref.source === "upload" || !ref.sourceCid || !ref.mediaId) continue;
        try {
          const refreshed = await api.resolveRefreshedMediaUrl({
            cid: ref.sourceCid,
            mediaId: ref.mediaId,
            currentUrl: ref.streamUrl || "",
            attemptedCount: 0,
            probeFirst: true,
          });
          if (refreshed?.ok && isSafeMediaStreamUrl(refreshed.streamUrl || "")) {
            ref.streamUrl = refreshed.streamUrl;
            ref.mediaToken = extractMediaToken(refreshed.streamUrl) || ref.mediaToken;
          } else if (
            refreshed &&
            refreshed.ok === false &&
            (refreshed.error?.code === "MEDIA_TOKEN_EXPIRED" ||
              Number(refreshed.error?.status) === 410)
          ) {
            const error = { message: UI_COPY.feedback.referenceExpired };
            studioState.generationError = error;
            render();
            emitStateChange();
            return { ok: false, requestId: "", images: [], error };
          }
        } catch {
          // Probe/refresh transport failure: fall through and let the
          // generation request itself surface any real expiry error.
        }
      }
    }

    const sendPayload = buildStudioGeneratePayload({
      ...studioState,
      ...(activeModel ? { model: activeModel } : {}),
    });
    if (
      sendPayload.referenceImages.length + sendPayload.uploads.length !==
      studioState.references.length
    ) {
      const error = { message: UI_COPY.feedback.referenceNotSent };
      studioState.generationError = error;
      render();
      emitStateChange();
      return { ok: false, requestId: "", images: [], error };
    }

    // 1:1 replica of the upstream Create images flow: submitting goes straight to the live chat page (#/chat/<cid>) instead of stacking duplicate cards in the studio
    if (typeof onSubmitToChat === "function") {
      const handoffPayload = {
        ...sendPayload,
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
        studioUploadBatchId = generateStudioUploadBatchId();
        studioState.selectedTemplateKey = "";
        studioState.selectedTemplateLabel = "";
        studioState.generationError = null;
        studioState.statusText = "";
        invalidateCaches({ images: true });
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
        ...sendPayload,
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

          if (
            (evName === "status" || evName === "done") &&
            data &&
            typeof data === "object" &&
            (data.error || data.toolError || data.mediaError)
          ) {
            const rawErr = data.toolError || data.mediaError || data.error;
            const msg = normalizeText(
              typeof rawErr === "object" ? rawErr.message || rawErr.error : rawErr,
            );
            if (msg) {
              streamError = { message: msg };
              studioState.generationError = streamError;
              studioState.statusText = "";
              render();
              emitStateChange();
              if (evName === "status") return;
            }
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

    const finalImages = dedupeImageList(receivedImages, []);
    if (finalImages.length === 0) {
      const error = {
        message: UI_COPY.feedback.mediaNotGeneratedTemplate.replace("{kind}", "image"),
      };
      studioState.generationError = error;
      render();
      emitStateChange();
      return { ok: false, requestId, images: [], error };
    }

    studioUploadBatchId = generateStudioUploadBatchId();
    return {
      ok: true,
      requestId,
      images: finalImages,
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
      // Ignore abort errors
    }

    try {
      await api.stopGeneration({ requestId: reqId, cid: activeCid });
    } catch {
      // Stop endpoint is idempotent as a fallback and never blocks
    }

    overlays?.toast?.(UI_COPY.streaming.stoppedRetained, { type: "info" });
    render();
    emitStateChange();
  }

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
      // Keep existing brief cards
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
    // When preempting an in-flight loadDailyBrief, clear loading synchronously so an empty brief still renders its empty state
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
      // On refresh failure, keep 100% of the previously shown brief cards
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

  // ===== Rendering helpers =====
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
    msg.textContent = UI_COPY.emptyStates[emptyKey] || UI_COPY.emptyStates.noImages;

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
    { key: "dappled", label: "Dappled", style: "photorealistic", prompt: "Portrait photography style with soft dappled sunlight filtering through tree shadows: ", bg: "linear-gradient(155deg,#c9b497 0%,#8f7e6a 55%,#4f4338 100%)" },
    { key: "hollywood", label: "Hollywood", style: "cinematic", prompt: "Classic black-and-white Hollywood studio portrait style: ", bg: "linear-gradient(155deg,#8d8d8d 0%,#4e4e4e 55%,#202020 100%)" },
    { key: "claw", label: "Claw", style: "3d_render", prompt: "Dreamy claw-machine plush toy miniature 3D style: ", bg: "linear-gradient(155deg,#8ea2ff 0%,#a97ad6 55%,#463868 100%)" },
    { key: "mural", label: "Mural", style: "illustration", prompt: "Richly colored street brick-wall mural painting style: ", bg: "linear-gradient(155deg,#b57853 0%,#5f7958 55%,#2b3634 100%)" },
    { key: "headshot", label: "Headshot", style: "photorealistic", prompt: "Modern natural-light professional business headshot style: ", bg: "linear-gradient(155deg,#b69f83 0%,#5a4b3f 55%,#141414 100%)" },
    { key: "origami", label: "Origami", style: "3d_render", prompt: "Low-poly origami geometric sculpture art style: ", bg: "linear-gradient(155deg,#d9b48f 0%,#9e7450 55%,#4a3822 100%)" },
    { key: "bloom", label: "Bloom", style: "photorealistic", prompt: "Fresh documentary photography style in a flower shop with soft natural light and blooms all around: ", bg: "linear-gradient(155deg,#d6c3b3 0%,#9f8b7d 55%,#564b42 100%)" },
    { key: "monstera", label: "Monstera", style: "photorealistic", prompt: "Fresh light-and-shadow portrait style nestled among monstera leaves in a tropical greenhouse: ", bg: "linear-gradient(155deg,#99b88b 0%,#4b7044 55%,#243a21 100%)" },
    { key: "bento", label: "Bento", style: "3d_render", prompt: "Exquisite miniature bento box handmade clay scene style: ", bg: "linear-gradient(155deg,#d4a872 0%,#915c36 55%,#3d2718 100%)" },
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
      targetKind === "aspect" ? "Aspect ratio" : targetKind === "model" ? "Select model" : "Format";
    menu.appendChild(heading);

    if (targetKind === "model") {
      const rawModels = Array.isArray(store.getState().models) ? store.getState().models : [];
      const tier = tierFromStore(store);
      const fallbackModels = modelsForTier(tier).map((m) => ({ id: m.id, label: m.triggerLabel }));
      const allowedIds = new Set(fallbackModels.map((m) => m.id));
      const modelOptions = rawModels.length > 0
        ? rawModels.map((m) => ({
            id: normalizeText(m?.id || m?.value || m).toLowerCase(),
            label: normalizeText(m?.triggerLabel || m?.label || m?.name || m?.id || m),
          })).filter((m) => allowedIds.has(m.id))
        : fallbackModels;
      const currentModel = coerceModelForTier(store.getState().model || "auto", tier);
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

  function renderImagesStudioView(shell) {
    // 1:1 replica of upstream Create images (off_desk_images.png & off_mob_images.png & user image 2):
    // No form box, no 'Refresh now', no old big blue 'Generate' button; centered Nano Banana icon + title/subtitle + floating white image input card + horizontal portrait style template gallery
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

    // Main stage container (desktop: input card on top, templates below; mobile CSS order puts templates on top and pins the input card below, matching both screenshots 1:1)
    const stage = doc.createElement("div");
    stage.className = "gem-img-stage";

    // A. Floating white rounded image input card
    const card = doc.createElement("div");
    card.className = "gem-img-composer-card";

    // Mobile-top / desktop-inline [🍌 Images ×] pill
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

    // Selected reference image preview strip (thumbnails + upload progress)
    if (studioState.references.length > 0 || studioState.selectedTemplateLabel) {
      const refList = doc.createElement("div");
      refList.className = "gem-ws-ref-list";
      refList.setAttribute("data-studio-references", "true");
      if (studioState.selectedTemplateLabel) {
        const tplPill = doc.createElement("div");
        tplPill.className = "gem-ws-ref-pill gem-ws-tpl-chip";
        const tSpan = doc.createElement("span");
        tSpan.className = "gem-ws-ref-name";
        tSpan.textContent = `Style: ${studioState.selectedTemplateLabel}`;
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
          thumb.alt = ref.name || "Reference image";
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
          ? "Stop voice input"
          : "Voice input";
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
            // Ignore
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
        overlays?.toast?.("Voice dictation is not supported in this browser", { type: "info" });
        textareaEl?.focus?.();
        return;
      }
      try {
        const rec = new SpeechCtor();
        const recLang = resolveRecognitionLanguage({ win, doc });
        if (recLang) rec.lang = recLang;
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
          overlays?.toast?.("Dictation could not recognize that; please retry or type instead", { type: "warning" });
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
        overlays?.toast?.("This browser could not start voice dictation", { type: "warning" });
        textareaEl?.focus?.();
      }
    }

    const mobileEnv = isMobileTouchInputEnv({ win });
    const promptArea = doc.createElement("textarea");
    promptArea.className = "gem-img-composer-ta";
    promptArea.value = studioState.prompt;
    promptArea.setAttribute("rows", "1");
    promptArea.setAttribute("placeholder", "Describe your image");
    promptArea.enterKeyHint = mobileEnv ? "enter" : "send";
    promptArea.setAttribute("enterkeyhint", mobileEnv ? "enter" : "send");
    promptArea.setAttribute("data-studio-prompt", "true");
    promptImeGuard?.destroy?.();
    promptImeGuard = createImeEnterGuard(promptArea);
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
      const mobileNow = isMobileTouchInputEnv({ win });
      if (!shouldSubmitOnEnterKeydown(ev, { mobile: mobileNow, imeGuard: promptImeGuard })) return;
      ev.preventDefault?.();
      if (normalizeText(studioState.prompt) && !studioState.generating) {
        void generateImage();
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
    studioUploadInputEl = uploadInput;
    card.appendChild(uploadInput);

    // Middle tool row: + button + desktop Images pill (left) / interactive model selector + send/stop button (right)
    const midRow = doc.createElement("div");
    midRow.className = "gem-img-mid-row";

    const midLeft = doc.createElement("div");
    midLeft.className = "gem-img-mid-left";
    const plusBtn = doc.createElement("button");
    plusBtn.type = "button";
    plusBtn.className = "gem-img-icon-btn";
    plusBtn.setAttribute("data-studio-upload-ref", "true");
    plusBtn.setAttribute("aria-label", UI_COPY.composer.uploadImage);
    plusBtn.setAttribute("title", "Upload a reference image (image-to-image)");
    setIconHtml(plusBtn, Icons.plus);
    plusBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      uploadInput.click?.();
    });
    const deskPill = doc.createElement("span");
    deskPill.className = "gem-img-mode-pill gem-img-mode-pill--desk";
    deskPill.innerHTML = `${NANO_BANANA_SVG.replace(/width="26" height="26"/, 'width="16" height="16"')}<span>Images</span>`;
    midLeft.appendChild(plusBtn);
    const pickerBtn = doc.createElement("button");
    pickerBtn.type = "button";
    pickerBtn.className = "gem-img-icon-btn";
    pickerBtn.setAttribute("data-studio-open-ref-picker", "true");
    pickerBtn.setAttribute("aria-label", SECONDARY_EXTENDED_COPY.addReferenceImage);
    pickerBtn.setAttribute("title", "Choose a reference image from your generated images");
    setIconHtml(pickerBtn, Icons.images);
    pickerBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      openReferencePickerModal();
    });
    midLeft.appendChild(pickerBtn);
    midLeft.appendChild(deskPill);

    const midRight = doc.createElement("div");
    midRight.className = "gem-img-mid-right";
    const activeModelId = coerceModelForTier(store.getState().model || "auto", tierFromStore(store));
    const modelLbl = activeModelId.charAt(0).toUpperCase() + activeModelId.slice(1);
    const deskModelBtn = doc.createElement("button");
    deskModelBtn.type = "button";
    deskModelBtn.className = "gem-img-desk-model gem-img-model-btn";
    deskModelBtn.setAttribute("data-studio-open-model", "true");
    deskModelBtn.setAttribute("aria-label", `Switch image model (${modelLbl})`);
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

    // Bottom 50/50 option pills: [▭ Aspect ratio ⌄] and [Format ⌄]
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

    // B. Horizontal portrait style template gallery (prefers live upstream-issued proxied thumbnails; falls back to elegant gradients offline/while loading)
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

    // C. Generation progress skeleton / latest result area (between input card and templates, results at a glance)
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
        imgBtn.setAttribute("aria-label", "Click to view full size");
        const imgEl = doc.createElement("img");
        imgEl.className = "gem-img-result-img";
        imgEl.src = imgItem.streamUrl;
        imgEl.alt = imgItem.alt || studioState.prompt || "Generated image";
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
        dlLink.innerHTML = `<span class="gem-ws-icon">${Icons.download}</span><span>Download original</span>`;
        bar.appendChild(dlLink);

        const remixBtn = doc.createElement("button");
        remixBtn.type = "button";
        remixBtn.className = "gem-img-result-btn";
        remixBtn.setAttribute("data-studio-remix", "true");
        remixBtn.textContent = "Remix this image";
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
          chatBtn.textContent = "Continue editing in chat";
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

    // Existing works display (in production, submitting goes straight to the chat stream and the studio stays a 1:1 upstream minimal canvas; standalone/test mode keeps the gallery)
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
      h3.textContent = "Your day, beautifully organized";
      const subP = doc.createElement("p");
      subP.className = "gem-ws-brief-showcase-sub";
      subP.textContent = "Bringing together the highlights of your mail, schedule, and recent chats into a personal brief every morning.";
      const feats = doc.createElement("ul");
      feats.className = "gem-ws-brief-feature-list";
      for (const line of [
        "Quickly scan key conversation threads, mail highlights, and a summary of the day",
        "Get ahead of today's schedule, to-dos, and key preparation points",
        "Ask follow-ups and dig deeper with one click, and refresh for the latest brief anytime",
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

    if (activeView === "images") renderImagesStudioView(shell);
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
          // Ignore selection-restore errors for non-text controls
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
    if (activeView === "images") return loadImagesStudio({ force });
    if (activeView === "daily-brief") return loadDailyBrief({ force });
    return { ok: true };
  }

  async function setView(view, params = {}) {
    if (destroyed) return;
    if (!SECONDARY_VIEWS.includes(view)) return;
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
    viewSeq.images += 1;
    viewSeq["daily-brief"] += 1;

    try {
      studioState.activeStreamHandle?.abort?.("DESTROY");
    } catch {
      // Ignore
    }
    try {
      activeSpeechRecognition?.abort?.();
    } catch {
      // Ignore
    }
    activeSpeechRecognition = null;
    studioState.recording = false;
    studioState.activeStreamHandle = null;
    studioState.activeRequestId = "";
    studioState.activeCid = "";
    studioState.generating = false;
    activeStopMarker = null;
    promptImeGuard?.destroy?.();
    promptImeGuard = null;
    promptInputEl = null;

    for (const ref of studioState.references) {
      if (ref.status === "uploading" && ref.handle?.cancel) {
        ref.cancelled = true;
        void ref.handle.cancel();
      }
    }

    destroyGalleries();
    closeActiveModal();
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
    loadDailyBrief,
    refreshDailyBrief,
    getState,
    destroy,
  };
}
