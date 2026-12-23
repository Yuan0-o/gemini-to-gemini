/**
 * Full-screen media lightbox (M08 Frontend-Media).
 * - Strictly integrates with the M07 overlay-manager (OVERLAY_TYPES.LIGHTBOX, priority 400),
 *   never registering duplicate global keydown listeners on window/document; Esc and backdrop clicks close immediately in LIFO order.
 * - Supports zoom/pan, prev/next across images, a bottom thumbnail strip, prompt and metadata viewing, original download (?download=1),
 *   client-side PNG clipboard copy, continue creating from this image as a reference, and single 410/403 renewal without loops.
 */

import { Icons } from "../icons.js";
import { UI_COPY } from "../core/ui-copy.js";
import {
  OVERLAY_TYPES,
  overlayManager as defaultOverlayManager,
} from "../core/overlay-manager.js";
import { apiClient as defaultApiClient, buildMediaDescriptor } from "../core/api-client.js";
import { resolveMediaBlob } from "../core/media-cache.js";
import {
  MEDIA_KINDS,
  MEDIA_STATES,
  isSafeMediaStreamUrl,
  extractMediaToken,
  buildMediaDirectDownloadUrl,
  normalizeMediaItem,
  formatMediaDuration,
  formatByteSize,
  buildRemixReferencePayload,
  copyImageAsPngToClipboard,
  createMediaRecoveryController,
  trackBlobUrl,
  registerDefaultLightbox,
} from "./media-gallery.js";

export const LIGHTBOX_OVERLAY_ID = "gem_media_lightbox";
export const LIGHTBOX_MIN_ZOOM = 0.5;
export const LIGHTBOX_MAX_ZOOM = 4.0;
export const LIGHTBOX_ZOOM_STEP = 0.25;

const LIGHTBOX_ICONS = Object.freeze({
  chevronLeft: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>`,
  chevronRight: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`,
  zoomIn: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M11 8v6M8 11h6"/></svg>`,
  zoomOut: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M8 11h6"/></svg>`,
  zoomReset: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>`,
  info: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 10.5v6"/><circle cx="12" cy="7.5" r="0.8" fill="currentColor" stroke="none"/></svg>`,
  jumpChat: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M10 14 20 4"/><path d="M20 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4"/></svg>`,
});

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function roundZoom(value) {
  return Math.round(clamp(Number(value) || 1, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM) * 100) / 100;
}

function setIconHtml(el, svgMarkup) {
  if (el && "innerHTML" in el) {
    el.innerHTML = String(svgMarkup || "");
  }
}

export function createLightbox({
  overlayManager = defaultOverlayManager,
  apiClient = defaultApiClient,
  doc = globalThis.document ?? null,
  overlayId = LIGHTBOX_OVERLAY_ID,
  appStore = null,
  draftStore = null,
  copyDeps = null,
} = {}) {
  const resolvedOverlayId = String(overlayId || LIGHTBOX_OVERLAY_ID).trim() || LIGHTBOX_OVERLAY_ID;

  let isOpened = false;
  let cid = "";
  let loop = true;
  let items = [];
  let activeIndex = 0;
  let zoom = 1;
  let pan = { x: 0, y: 0 };
  let showInfo = false;
  let copying = false;

  let callbacks = {
    onRemixImage: null,
    onJumpToChat: null,
    onMediaUpdated: null,
    onClose: null,
  };

  let previousFocus = null;
  let rootEl = null;
  let domRefs = null;
  let recovery = null;
  let activeCopyController = null;
  let activeDrag = null;

  function getActiveItem() {
    if (!isOpened || items.length === 0) return null;
    return items[activeIndex] || null;
  }

  function getCurrentRecoverySnapshot() {
    const active = getActiveItem();
    if (!active || !recovery) {
      return {
        state: MEDIA_STATES.LOADING,
        errorMessage: "",
      };
    }
    return recovery.getState(active.itemKey);
  }

  function getState() {
    const active = getActiveItem();
    const snap = getCurrentRecoverySnapshot();
    return Object.freeze({
      open: isOpened,
      overlayId: resolvedOverlayId,
      cid,
      items: Object.freeze(items.map((it) => Object.freeze({ ...it }))),
      activeIndex: isOpened ? activeIndex : -1,
      activeItem: active ? Object.freeze({ ...active }) : null,
      zoom,
      pan: Object.freeze({ x: pan.x, y: pan.y }),
      showInfo,
      copying,
      mediaState: snap.state,
      mediaError: snap.errorMessage || "",
    });
  }

  function isOpen() {
    return isOpened;
  }

  function getCurrentDownloadUrl() {
    const active = getActiveItem();
    if (!active) return "";
    return buildMediaDirectDownloadUrl(active.streamUrl);
  }

  function releaseActiveMediaElement() {
    if (!domRefs?.activeMediaEl) return;
    const tag = String(domRefs.activeMediaEl.tagName ?? "").toUpperCase();
    if (tag === "VIDEO" || tag === "AUDIO") {
      try {
        domRefs.activeMediaEl.pause?.();
        domRefs.activeMediaEl.removeAttribute?.("src");
        domRefs.activeMediaEl.load?.();
      } catch {
        // Ignore media release errors
      }
    }
  }

  function createRecoveryForSession(sessionCid, normalizedList) {
    if (recovery) {
      recovery.destroy();
    }
    recovery = createMediaRecoveryController({
      cid: sessionCid,
      apiClient,
      onStateChange: (snapshot) => {
        const active = getActiveItem();
        if (!active) return;
        if (
          (snapshot.mediaId && snapshot.mediaId === active.mediaId) ||
          snapshot.itemKey === active.itemKey
        ) {
          syncMediaStatusDom();
        }
      },
      onUrlUpdated: ({ mediaId, itemKey, streamUrl, posterUrl, refreshed }) => {
        const idx = items.findIndex(
          (it) =>
            (mediaId && it.mediaId === mediaId) ||
            (itemKey && it.itemKey === itemKey),
        );
        if (idx < 0) return;
        const target = items[idx];
        if (streamUrl && isSafeMediaStreamUrl(streamUrl)) {
          target.streamUrl = streamUrl;
          target.mediaToken = extractMediaToken(streamUrl);
        }
        if (posterUrl && isSafeMediaStreamUrl(posterUrl)) {
          target.posterUrl = posterUrl;
        }
        if (idx === activeIndex) {
          renderStageMedia();
          syncToolbarDom();
        }
        if (refreshed) {
          callbacks.onMediaUpdated?.({
            mediaId: target.mediaId,
            streamUrl: target.streamUrl,
            posterUrl: target.posterUrl,
            cid: target.cid || cid,
          });
        }
      },
      onRefreshing: () => {
        overlayManager?.toast?.(UI_COPY.feedback.mediaRefreshing, { type: "info" });
      },
    });

    for (const item of normalizedList) {
      recovery.registerItem(item);
    }
  }

  function syncMediaStatusDom() {
    if (!domRefs || !isOpened) return;
    const snap = getCurrentRecoverySnapshot();
    if (domRefs.stageEl) {
      domRefs.stageEl.setAttribute("data-media-state", snap.state);
    }
    if (domRefs.skeletonEl) {
      domRefs.skeletonEl.hidden =
        snap.state === MEDIA_STATES.LOADED || snap.state === MEDIA_STATES.ERROR;
    }
    if (domRefs.refreshBadgeEl) {
      domRefs.refreshBadgeEl.hidden = snap.state !== MEDIA_STATES.REFRESHING;
    }
    if (domRefs.errorBoxEl) {
      domRefs.errorBoxEl.hidden = snap.state !== MEDIA_STATES.ERROR;
    }
    if (domRefs.errorTextEl) {
      domRefs.errorTextEl.textContent = snap.errorMessage || UI_COPY.feedback.mediaLoadFailed;
    }
  }

  function applyTransformDom() {
    if (!domRefs?.mediaWrapEl) return;
    domRefs.mediaWrapEl.style.transform = `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`;
    domRefs.mediaWrapEl.setAttribute("data-zoomed", zoom > 1 ? "true" : "false");
    if (domRefs.zoomValueEl) {
      domRefs.zoomValueEl.textContent = `${Math.round(zoom * 100)}%`;
    }
    if (domRefs.zoomInBtn) {
      domRefs.zoomInBtn.disabled = zoom >= LIGHTBOX_MAX_ZOOM;
    }
    if (domRefs.zoomOutBtn) {
      domRefs.zoomOutBtn.disabled = zoom <= LIGHTBOX_MIN_ZOOM;
    }
  }

  function syncToolbarDom() {
    if (!domRefs || !isOpened) return;
    const active = getActiveItem();
    const isImage = active?.kind === MEDIA_KINDS.IMAGE;
    const multi = items.length > 1;

    if (domRefs.counterEl) {
      domRefs.counterEl.textContent =
        items.length > 0 ? `${activeIndex + 1} / ${items.length}` : "";
      domRefs.counterEl.hidden = !multi;
    }
    if (domRefs.titleEl) {
      domRefs.titleEl.textContent =
        active?.alt || active?.filename || UI_COPY.canvasMedia.fullscreenView;
    }
    if (domRefs.downloadLinkEl) {
      const href = getCurrentDownloadUrl();
      domRefs.downloadLinkEl.href = href || "#";
      const dlLabel =
        active?.kind === MEDIA_KINDS.VIDEO
          ? UI_COPY.canvasMedia.downloadVideo
          : active?.kind === MEDIA_KINDS.AUDIO
            ? UI_COPY.canvasMedia.downloadAudio
            : UI_COPY.canvasMedia.downloadOriginalImage;
      domRefs.downloadLinkEl.setAttribute("aria-label", dlLabel);
      domRefs.downloadLinkEl.setAttribute("title", dlLabel);
      domRefs.downloadLinkEl.setAttribute(
        "download",
        active?.filename || (active?.mediaId ? `${active.mediaId}` : "gemini-media"),
      );
      if (domRefs.downloadLabelEl) {
        domRefs.downloadLabelEl.textContent = dlLabel;
      }
    }
    if (domRefs.copyBtnEl) {
      domRefs.copyBtnEl.hidden = !isImage;
      domRefs.copyBtnEl.disabled = copying || !isImage;
    }
    if (domRefs.remixBtnEl) {
      // Images Studio was removed: never surface the remix entry.
      domRefs.remixBtnEl.hidden = true;
    }
    if (domRefs.jumpBtnEl) {
      const canJump =
        typeof callbacks.onJumpToChat === "function" &&
        Boolean(active?.cid || cid);
      domRefs.jumpBtnEl.hidden = !canJump;
    }
    if (domRefs.zoomBarEl) {
      domRefs.zoomBarEl.hidden = !isImage;
    }
    if (domRefs.prevBtnEl) {
      domRefs.prevBtnEl.hidden = !multi;
      domRefs.prevBtnEl.disabled = !loop && activeIndex <= 0;
    }
    if (domRefs.nextBtnEl) {
      domRefs.nextBtnEl.hidden = !multi;
      domRefs.nextBtnEl.disabled = !loop && activeIndex >= items.length - 1;
    }
    if (domRefs.infoBtnEl) {
      domRefs.infoBtnEl.setAttribute("aria-pressed", showInfo ? "true" : "false");
    }
  }

  function renderInfoPanelDom() {
    if (!domRefs?.infoPanelEl || !doc) return;
    domRefs.infoPanelEl.hidden = !showInfo;
    if (!showInfo) return;

    const active = getActiveItem();
    if (!active) return;
    if ("innerHTML" in domRefs.infoBodyEl) {
      domRefs.infoBodyEl.innerHTML = "";
    }

    if (active.prompt) {
      const promptBlock = doc.createElement("div");
      promptBlock.className = "gem-lb-info-section";

      const promptHeader = doc.createElement("div");
      promptHeader.className = "gem-lb-info-section-head";
      const promptTitle = doc.createElement("span");
      promptTitle.className = "gem-lb-info-label";
      promptTitle.textContent = "Prompt";

      const copyPromptBtn = doc.createElement("button");
      copyPromptBtn.type = "button";
      copyPromptBtn.className = "gem-lb-info-copy-btn";
      copyPromptBtn.textContent = UI_COPY.streaming.copy;
      copyPromptBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation?.();
        try {
          if (globalThis.navigator?.clipboard?.writeText) {
            await globalThis.navigator.clipboard.writeText(active.prompt);
            overlayManager?.toast?.(UI_COPY.streaming.copiedToClipboard, {
              type: "success",
            });
          }
        } catch {
          overlayManager?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
        }
      });

      promptHeader.appendChild(promptTitle);
      promptHeader.appendChild(copyPromptBtn);

      const promptText = doc.createElement("p");
      promptText.className = "gem-lb-info-prompt";
      promptText.textContent = active.prompt;

      promptBlock.appendChild(promptHeader);
      promptBlock.appendChild(promptText);
      domRefs.infoBodyEl.appendChild(promptBlock);
    }

    const metaList = doc.createElement("dl");
    metaList.className = "gem-lb-info-meta";

    const rows = [];
    if (active.filename) rows.push(["File name", active.filename]);
    if (active.width > 0 && active.height > 0) {
      rows.push(["Resolution", `${Math.round(active.width)} × ${Math.round(active.height)}`]);
    }
    if (active.aspectRatio) rows.push(["Aspect ratio", active.aspectRatio]);
    if (active.mimeType) rows.push(["File type", active.mimeType]);
    const dur = formatMediaDuration(active.durationSec);
    if (dur) rows.push(["Duration", dur]);
    const sz = formatByteSize(active.size);
    if (sz) rows.push(["File size", sz]);
    if (rows.length === 0) {
      rows.push(["Media type", active.kind === MEDIA_KINDS.VIDEO ? "Video" : active.kind === MEDIA_KINDS.AUDIO ? "Audio" : "Image"]);
    }

    for (const [k, v] of rows) {
      const dt = doc.createElement("dt");
      dt.textContent = k;
      const dd = doc.createElement("dd");
      dd.textContent = v;
      metaList.appendChild(dt);
      metaList.appendChild(dd);
    }

    domRefs.infoBodyEl.appendChild(metaList);
  }

  function renderFilmstripDom() {
    if (!domRefs?.filmstripEl || !doc) return;
    if (items.length <= 1) {
      domRefs.filmstripEl.hidden = true;
      return;
    }
    domRefs.filmstripEl.hidden = false;
    if ("innerHTML" in domRefs.filmstripEl) {
      domRefs.filmstripEl.innerHTML = "";
    }

    items.forEach((item, index) => {
      const thumbBtn = doc.createElement("button");
      thumbBtn.type = "button";
      thumbBtn.className =
        index === activeIndex
          ? "gem-lb-filmstrip-item is-active"
          : "gem-lb-filmstrip-item";
      thumbBtn.setAttribute("aria-label", `Go to item ${index + 1}`);
      thumbBtn.setAttribute("aria-current", index === activeIndex ? "true" : "false");
      thumbBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        goTo(index);
      });

      if (item.kind === MEDIA_KINDS.IMAGE) {
        const img = doc.createElement("img");
        img.src = item.streamUrl;
        img.alt = item.alt || "";
        img.loading = "lazy";
        thumbBtn.appendChild(img);
      } else {
        const iconSpan = doc.createElement("span");
        iconSpan.className = "gem-lb-filmstrip-icon";
        setIconHtml(
          iconSpan,
          item.kind === MEDIA_KINDS.VIDEO ? Icons.video : Icons.music,
        );
        thumbBtn.appendChild(iconSpan);
      }

      domRefs.filmstripEl.appendChild(thumbBtn);
    });
  }

  function renderStageMedia() {
    if (!domRefs?.mediaWrapEl || !doc) return;
    releaseActiveMediaElement();
    if ("innerHTML" in domRefs.mediaWrapEl) {
      domRefs.mediaWrapEl.innerHTML = "";
    }
    domRefs.activeMediaEl = null;

    const active = getActiveItem();
    if (!active) return;

    if (active.kind === MEDIA_KINDS.VIDEO) {
      const video = doc.createElement("video");
      video.className = "gem-lb-video";
      video.controls = true;
      video.playsInline = true;
      video.preload = "metadata";
      video.setAttribute("controls", "");
      video.setAttribute("playsinline", "");
      video.setAttribute("preload", "metadata");
      video.src = active.streamUrl;
      if (active.posterUrl) video.poster = active.posterUrl;
      const onReady = () => recovery?.markLoaded(active.itemKey);
      video.addEventListener("loadedmetadata", onReady);
      video.addEventListener("canplay", onReady);
      video.addEventListener("error", () => {
        void handleCurrentMediaError();
      });
      domRefs.mediaWrapEl.appendChild(video);
      domRefs.activeMediaEl = video;
    } else if (active.kind === MEDIA_KINDS.AUDIO) {
      const audioWrap = doc.createElement("div");
      audioWrap.className = "gem-lb-audio-stage";
      const iconBox = doc.createElement("div");
      iconBox.className = "gem-lb-audio-icon";
      setIconHtml(iconBox, Icons.music);
      const audio = doc.createElement("audio");
      audio.className = "gem-lb-audio";
      audio.controls = true;
      audio.preload = "metadata";
      audio.setAttribute("controls", "");
      audio.setAttribute("preload", "metadata");
      audio.src = active.streamUrl;
      const onReady = () => recovery?.markLoaded(active.itemKey);
      audio.addEventListener("loadedmetadata", onReady);
      audio.addEventListener("canplay", onReady);
      audio.addEventListener("error", () => {
        void handleCurrentMediaError();
      });
      audioWrap.appendChild(iconBox);
      audioWrap.appendChild(audio);
      domRefs.mediaWrapEl.appendChild(audioWrap);
      domRefs.activeMediaEl = audio;
    } else {
      const img = doc.createElement("img");
      img.className = "gem-lb-image";
      // Cache/recovery first (descriptor) so an expired token renews
      // instead of a broken stage; raw src only as fallback.
      void resolveMediaBlob({
        cid: active.cid || cid,
        mediaId: active.mediaId,
        slotKind: active.slotKind || (active.isUserAttachment ? "userAttachment" : "media"),
        assetId: active.assetId || "",
        streamUrl: active.streamUrl,
        fetchBlob: async () => {
          const fetched = await apiClient.fetchMediaWithRecovery({
            url: active.streamUrl,
            cid: active.cid || cid,
            mediaId: active.mediaId,
            descriptor: buildMediaDescriptor(active),
            refreshOnForbidden: true,
            onRefreshing: () => {},
          });
          if (fetched?.url && fetched.url !== active.streamUrl) active.streamUrl = fetched.url;
          return fetched.response.blob();
        },
      })
        .then(({ blob }) => {
          if (domRefs?.activeMediaEl !== img) return;
          img.src = blob ? trackBlobUrl(blob) : active.streamUrl;
        })
        .catch(() => {
          if (domRefs?.activeMediaEl === img && !img.src) img.src = active.streamUrl;
        });
      img.alt = active.alt || UI_COPY.canvasMedia.fullscreenView;
      img.draggable = false;
      img.addEventListener("load", () => {
        const natW = Number(img.naturalWidth) || 0;
        const natH = Number(img.naturalHeight) || 0;
        if (natW > 0 && natH > 0) {
          active.width = natW;
          active.height = natH;
          if (showInfo) renderInfoPanelDom();
        }
        recovery?.markLoaded(active.itemKey);
      });
      img.addEventListener("error", () => {
        void handleCurrentMediaError();
      });
      img.addEventListener("dblclick", (ev) => {
        ev.stopPropagation?.();
        toggleZoom();
      });
      domRefs.mediaWrapEl.appendChild(img);
      domRefs.activeMediaEl = img;
    }

    applyTransformDom();
    syncMediaStatusDom();
  }

  function makeToolButton({ className, iconSvg, label, showLabel = false, onClick }) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = className;
    btn.setAttribute("aria-label", label);
    btn.setAttribute("title", label);
    const iconSpan = doc.createElement("span");
    iconSpan.className = "gem-lb-btn-icon";
    setIconHtml(iconSpan, iconSvg);
    btn.appendChild(iconSpan);
    if (showLabel) {
      const labelSpan = doc.createElement("span");
      labelSpan.className = "gem-lb-btn-label";
      labelSpan.textContent = label;
      btn.appendChild(labelSpan);
    }
    if (typeof onClick === "function") {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        onClick(ev);
      });
    }
    return btn;
  }

  function buildDom() {
    if (!doc || !doc.body || typeof doc.createElement !== "function") {
      return null;
    }
    if (rootEl && rootEl.isConnected) {
      return rootEl;
    }

    rootEl = doc.createElement("div");
    rootEl.className = "gem-lb-backdrop";
    rootEl.setAttribute("role", "dialog");
    rootEl.setAttribute("aria-modal", "true");
    rootEl.setAttribute("aria-label", UI_COPY.canvasMedia.fullscreenView);
    rootEl.setAttribute("tabindex", "-1");
    rootEl.setAttribute("data-overlay-backdrop", resolvedOverlayId);
    rootEl.setAttribute("data-overlay-id", resolvedOverlayId);

    // Bind local shortcuts only on the lightbox container; Escape bubbles to the M07 overlay-manager's single global listener to close in LIFO order
    rootEl.addEventListener("keydown", (ev) => {
      if (!ev || !isOpened || ev.isComposing) return;
      if (ev.key === "Escape") return;
      if (ev.key === "ArrowLeft") {
        ev.preventDefault?.();
        prev();
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault?.();
        next();
      } else if (ev.key === "+" || ev.key === "=") {
        ev.preventDefault?.();
        zoomIn();
      } else if (ev.key === "-" || ev.key === "_") {
        ev.preventDefault?.();
        zoomOut();
      } else if (ev.key === "0") {
        ev.preventDefault?.();
        resetZoom();
      } else if (ev.key === "i" || ev.key === "I") {
        ev.preventDefault?.();
        toggleInfo();
      }
    });

    const topbar = doc.createElement("header");
    topbar.className = "gem-lb-topbar";

    const topLeft = doc.createElement("div");
    topLeft.className = "gem-lb-topbar-left";
    const counterEl = doc.createElement("span");
    counterEl.className = "gem-lb-counter";
    const titleEl = doc.createElement("span");
    titleEl.className = "gem-lb-title";
    topLeft.appendChild(counterEl);
    topLeft.appendChild(titleEl);

    const topActions = doc.createElement("div");
    topActions.className = "gem-lb-topbar-actions";

    const downloadLinkEl = doc.createElement("a");
    downloadLinkEl.className = "gem-lb-tool-btn";
    downloadLinkEl.setAttribute("rel", "noopener noreferrer");
    downloadLinkEl.setAttribute("download", "");
    const dlIcon = doc.createElement("span");
    dlIcon.className = "gem-lb-btn-icon";
    setIconHtml(dlIcon, Icons.download);
    const downloadLabelEl = doc.createElement("span");
    downloadLabelEl.className = "gem-lb-btn-label";
    downloadLabelEl.textContent = UI_COPY.canvasMedia.downloadOriginalImage;
    downloadLinkEl.appendChild(dlIcon);
    downloadLinkEl.appendChild(downloadLabelEl);
    downloadLinkEl.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      // Route through fetchMediaWithRecovery so an expired token renews
      // instead of downloading a JSON 410 error file.
      ev.preventDefault?.();
      void downloadCurrentMedia();
    });

    const copyBtnEl = makeToolButton({
      className: "gem-lb-tool-btn",
      iconSvg: Icons.copy,
      label: UI_COPY.canvasMedia.copyImage,
      showLabel: true,
      onClick: () => void copyCurrentImage(),
    });

    const remixBtnEl = makeToolButton({
      className: "gem-lb-tool-btn gem-lb-tool-btn--accent",
      iconSvg: Icons.sparkleOutline,
      label: UI_COPY.canvasMedia.remixFromImage,
      showLabel: true,
      onClick: () => void remixCurrentImage(),
    });

    const jumpBtnEl = makeToolButton({
      className: "gem-lb-tool-btn",
      iconSvg: LIGHTBOX_ICONS.jumpChat,
      label: UI_COPY.canvasMedia.jumpToOriginalChat,
      showLabel: true,
      onClick: () => {
        const active = getActiveItem();
        if (active && typeof callbacks.onJumpToChat === "function") {
          const targetCid = active.cid || cid;
          void close("jump_to_chat").then(() => {
            callbacks.onJumpToChat?.({ cid: targetCid, item: active });
          });
        }
      },
    });

    const infoBtnEl = makeToolButton({
      className: "gem-lb-tool-btn",
      iconSvg: LIGHTBOX_ICONS.info,
      label: "View prompt and details",
      showLabel: false,
      onClick: () => toggleInfo(),
    });

    const closeBtnEl = makeToolButton({
      className: "gem-lb-tool-btn gem-lb-close-btn",
      iconSvg: Icons.close,
      label: UI_COPY.workspace.close,
      showLabel: false,
      onClick: () => void close("close_button"),
    });

    topActions.appendChild(downloadLinkEl);
    topActions.appendChild(copyBtnEl);
    topActions.appendChild(remixBtnEl);
    topActions.appendChild(jumpBtnEl);
    topActions.appendChild(infoBtnEl);
    topActions.appendChild(closeBtnEl);
    topbar.appendChild(topLeft);
    topbar.appendChild(topActions);

    const bodyEl = doc.createElement("div");
    bodyEl.className = "gem-lb-body";

    const stageEl = doc.createElement("div");
    stageEl.className = "gem-lb-stage";
    // Clicking empty stage area also hits the M07 non-passthrough backdrop handling
    stageEl.setAttribute("data-overlay-backdrop", resolvedOverlayId);

    const skeletonEl = doc.createElement("div");
    skeletonEl.className = "gem-lb-skeleton gem-mg-skeleton";
    skeletonEl.setAttribute("aria-hidden", "true");

    const mediaWrapEl = doc.createElement("div");
    mediaWrapEl.className = "gem-lb-media-wrap";

    // Component-local wheel zoom and pointer-drag pan (zero window global listeners)
    stageEl.addEventListener("wheel", (ev) => {
      const active = getActiveItem();
      if (!active || active.kind !== MEDIA_KINDS.IMAGE) return;
      ev.preventDefault?.();
      if (ev.deltaY < 0) zoomIn();
      else if (ev.deltaY > 0) zoomOut();
    });

    mediaWrapEl.addEventListener("pointerdown", (ev) => {
      const active = getActiveItem();
      if (!active || active.kind !== MEDIA_KINDS.IMAGE || zoom <= 1) return;
      activeDrag = {
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        originX: pan.x,
        originY: pan.y,
      };
      mediaWrapEl.setPointerCapture?.(ev.pointerId);
      mediaWrapEl.setAttribute("data-dragging", "true");
    });

    mediaWrapEl.addEventListener("pointermove", (ev) => {
      if (!activeDrag || ev.pointerId !== activeDrag.pointerId) return;
      const dx = ev.clientX - activeDrag.startX;
      const dy = ev.clientY - activeDrag.startY;
      setPan(activeDrag.originX + dx, activeDrag.originY + dy);
    });

    const endDrag = (ev) => {
      if (!activeDrag || (ev && ev.pointerId !== activeDrag.pointerId)) return;
      try {
        mediaWrapEl.releasePointerCapture?.(activeDrag.pointerId);
      } catch {
        // Ignore pointer release errors
      }
      activeDrag = null;
      mediaWrapEl.removeAttribute?.("data-dragging");
    };
    mediaWrapEl.addEventListener("pointerup", endDrag);
    mediaWrapEl.addEventListener("pointercancel", endDrag);

    const refreshBadgeEl = doc.createElement("div");
    refreshBadgeEl.className = "gem-mg-refreshing-badge";
    refreshBadgeEl.hidden = true;
    const spinSpan = doc.createElement("span");
    spinSpan.className = "gem-mg-spin-icon";
    setIconHtml(spinSpan, Icons.spinnerRing);
    const refreshText = doc.createElement("span");
    refreshText.textContent = UI_COPY.feedback.mediaRefreshing;
    refreshBadgeEl.appendChild(spinSpan);
    refreshBadgeEl.appendChild(refreshText);

    const errorBoxEl = doc.createElement("div");
    errorBoxEl.className = "gem-lb-error-box";
    errorBoxEl.hidden = true;
    const retryBtn = doc.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "gem-mg-retry-btn";
    const retryIcon = doc.createElement("span");
    retryIcon.className = "gem-mg-btn-icon";
    setIconHtml(retryIcon, Icons.refresh);
    const errorTextEl = doc.createElement("span");
    errorTextEl.textContent = UI_COPY.feedback.mediaLoadFailed;
    retryBtn.appendChild(retryIcon);
    retryBtn.appendChild(errorTextEl);
    retryBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      void retryCurrentMedia();
    });
    errorBoxEl.appendChild(retryBtn);

    const prevBtnEl = makeToolButton({
      className: "gem-lb-nav-btn gem-lb-nav-btn--prev",
      iconSvg: LIGHTBOX_ICONS.chevronLeft,
      label: "Previous",
      onClick: () => prev(),
    });

    const nextBtnEl = makeToolButton({
      className: "gem-lb-nav-btn gem-lb-nav-btn--next",
      iconSvg: LIGHTBOX_ICONS.chevronRight,
      label: "Next",
      onClick: () => next(),
    });

    const zoomBarEl = doc.createElement("div");
    zoomBarEl.className = "gem-lb-zoom-bar";
    const zoomOutBtn = makeToolButton({
      className: "gem-lb-zoom-btn",
      iconSvg: LIGHTBOX_ICONS.zoomOut,
      label: "Zoom out",
      onClick: () => zoomOut(),
    });
    const zoomValueEl = doc.createElement("span");
    zoomValueEl.className = "gem-lb-zoom-value";
    zoomValueEl.textContent = "100%";
    const zoomInBtn = makeToolButton({
      className: "gem-lb-zoom-btn",
      iconSvg: LIGHTBOX_ICONS.zoomIn,
      label: "Zoom in",
      onClick: () => zoomIn(),
    });
    const zoomResetBtn = makeToolButton({
      className: "gem-lb-zoom-btn",
      iconSvg: LIGHTBOX_ICONS.zoomReset,
      label: "Reset zoom",
      onClick: () => resetZoom(),
    });
    zoomBarEl.appendChild(zoomOutBtn);
    zoomBarEl.appendChild(zoomValueEl);
    zoomBarEl.appendChild(zoomInBtn);
    zoomBarEl.appendChild(zoomResetBtn);

    stageEl.appendChild(skeletonEl);
    stageEl.appendChild(mediaWrapEl);
    stageEl.appendChild(refreshBadgeEl);
    stageEl.appendChild(errorBoxEl);
    stageEl.appendChild(prevBtnEl);
    stageEl.appendChild(nextBtnEl);
    stageEl.appendChild(zoomBarEl);

    const infoPanelEl = doc.createElement("aside");
    infoPanelEl.className = "gem-lb-info-panel";
    infoPanelEl.hidden = true;
    const infoHeader = doc.createElement("div");
    infoHeader.className = "gem-lb-info-header";
    const infoTitle = doc.createElement("span");
    infoTitle.textContent = "Media details";
    const infoCloseBtn = makeToolButton({
      className: "gem-lb-info-close",
      iconSvg: Icons.close,
      label: UI_COPY.workspace.close,
      onClick: () => toggleInfo(false),
    });
    infoHeader.appendChild(infoTitle);
    infoHeader.appendChild(infoCloseBtn);
    const infoBodyEl = doc.createElement("div");
    infoBodyEl.className = "gem-lb-info-body";
    infoPanelEl.appendChild(infoHeader);
    infoPanelEl.appendChild(infoBodyEl);

    bodyEl.appendChild(stageEl);
    bodyEl.appendChild(infoPanelEl);

    const filmstripEl = doc.createElement("div");
    filmstripEl.className = "gem-lb-filmstrip";
    filmstripEl.hidden = true;

    rootEl.appendChild(topbar);
    rootEl.appendChild(bodyEl);
    rootEl.appendChild(filmstripEl);
    doc.body.appendChild(rootEl);

    domRefs = {
      counterEl,
      titleEl,
      downloadLinkEl,
      downloadLabelEl,
      copyBtnEl,
      remixBtnEl,
      jumpBtnEl,
      infoBtnEl,
      closeBtnEl,
      stageEl,
      skeletonEl,
      mediaWrapEl,
      refreshBadgeEl,
      errorBoxEl,
      errorTextEl,
      prevBtnEl,
      nextBtnEl,
      zoomBarEl,
      zoomOutBtn,
      zoomValueEl,
      zoomInBtn,
      infoPanelEl,
      infoBodyEl,
      filmstripEl,
      activeMediaEl: null,
    };

    return rootEl;
  }

  function finalizeClose(reason = "programmatic") {
    if (!isOpened) return;
    const closedIndex = activeIndex;
    const closedItem = items[activeIndex] ? { ...items[activeIndex] } : null;
    const closeCb = callbacks.onClose;

    isOpened = false;
    zoom = 1;
    pan = { x: 0, y: 0 };
    showInfo = false;
    copying = false;
    activeDrag = null;

    if (activeCopyController && !activeCopyController.signal.aborted) {
      try {
        activeCopyController.abort();
      } catch {
        // Ignore abort errors
      }
    }
    activeCopyController = null;

    if (recovery) {
      recovery.destroy();
      recovery = null;
    }

    releaseActiveMediaElement();
    if (rootEl && typeof rootEl.remove === "function") {
      rootEl.remove();
    }
    rootEl = null;
    domRefs = null;

    const focusTarget = previousFocus;
    previousFocus = null;
    if (focusTarget && focusTarget.isConnected && typeof focusTarget.focus === "function") {
      try {
        focusTarget.focus();
      } catch {
        // Ignore non-focusable elements
      }
    }

    items = [];
    activeIndex = 0;
    cid = "";
    callbacks = {
      onRemixImage: null,
      onJumpToChat: null,
      onMediaUpdated: null,
      onClose: null,
    };

    if (typeof closeCb === "function") {
      closeCb({ reason, activeIndex: closedIndex, activeItem: closedItem });
    }
  }

  function open({
    items: rawItems = [],
    initialIndex = 0,
    cid: nextCid = "",
    loop: nextLoop = true,
    showInfo: nextShowInfo = false,
    onRemixImage = null,
    onJumpToChat = null,
    onMediaUpdated = null,
    onClose = null,
  } = {}) {
    const rawList = Array.isArray(rawItems) ? rawItems : [];
    const normalizedList = [];
    for (let i = 0; i < rawList.length; i += 1) {
      const norm = normalizeMediaItem(rawList[i], i);
      if (norm) normalizedList.push(norm);
    }

    if (normalizedList.length === 0) {
      return getState();
    }

    const wasAlreadyOpen = isOpened;
    if (!wasAlreadyOpen) {
      previousFocus = doc?.activeElement ?? null;
    }

    items = normalizedList;
    activeIndex = clamp(Math.floor(Number(initialIndex) || 0), 0, items.length - 1);
    cid = String(nextCid ?? "").trim();
    loop = nextLoop !== false;
    showInfo = Boolean(nextShowInfo);
    zoom = 1;
    pan = { x: 0, y: 0 };
    copying = false;
    isOpened = true;
    callbacks = {
      onRemixImage: typeof onRemixImage === "function" ? onRemixImage : null,
      onJumpToChat: typeof onJumpToChat === "function" ? onJumpToChat : null,
      onMediaUpdated: typeof onMediaUpdated === "function" ? onMediaUpdated : null,
      onClose: typeof onClose === "function" ? onClose : null,
    };

    createRecoveryForSession(cid, items);
    const backdropEl = buildDom();

    // In-place updates create no duplicate overlay-stack entries; first open registers as LIGHTBOX (priority 400)
    if (!wasAlreadyOpen || !overlayManager.has(resolvedOverlayId)) {
      overlayManager.register({
        id: resolvedOverlayId,
        type: OVERLAY_TYPES.LIGHTBOX,
        closeOnEsc: true,
        closeOnBackdrop: true,
        backdropEl,
        meta: { cid, count: items.length },
        onClose: ({ reason }) => {
          finalizeClose(reason || "overlay");
        },
      });
    }

    renderStageMedia();
    syncToolbarDom();
    renderInfoPanelDom();
    renderFilmstripDom();

    if (!wasAlreadyOpen && rootEl && typeof rootEl.focus === "function") {
      try {
        rootEl.focus();
      } catch {
        // Ignore focus errors
      }
    }

    return getState();
  }

  async function close(reason = "programmatic") {
    if (!isOpened && !overlayManager.has(resolvedOverlayId)) {
      return false;
    }
    if (overlayManager.has(resolvedOverlayId)) {
      return await overlayManager.close(resolvedOverlayId, reason);
    }
    finalizeClose(reason);
    return true;
  }

  function goTo(index) {
    if (!isOpened || items.length === 0) return getState();
    let target = Math.floor(Number(index) || 0);
    if (loop) {
      target = ((target % items.length) + items.length) % items.length;
    } else {
      target = clamp(target, 0, items.length - 1);
    }
    if (target === activeIndex) return getState();
    activeIndex = target;
    zoom = 1;
    pan = { x: 0, y: 0 };
    renderStageMedia();
    syncToolbarDom();
    renderInfoPanelDom();
    renderFilmstripDom();
    return getState();
  }

  function next() {
    if (!isOpened || items.length <= 1) return getState();
    if (!loop && activeIndex >= items.length - 1) return getState();
    return goTo(activeIndex + 1);
  }

  function prev() {
    if (!isOpened || items.length <= 1) return getState();
    if (!loop && activeIndex <= 0) return getState();
    return goTo(activeIndex - 1);
  }

  function setZoom(level) {
    zoom = roundZoom(level);
    if (zoom <= 1) {
      pan = { x: 0, y: 0 };
    }
    applyTransformDom();
    return zoom;
  }

  function zoomIn() {
    return setZoom(zoom + LIGHTBOX_ZOOM_STEP);
  }

  function zoomOut() {
    return setZoom(zoom - LIGHTBOX_ZOOM_STEP);
  }

  function resetZoom() {
    pan = { x: 0, y: 0 };
    return setZoom(1);
  }

  function toggleZoom() {
    if (zoom > 1.01) {
      return resetZoom();
    }
    return setZoom(2.0);
  }

  function setPan(x, y) {
    if (zoom <= 1) {
      pan = { x: 0, y: 0 };
    } else {
      const nextX = Number.isFinite(Number(x)) ? Number(x) : 0;
      const nextY = Number.isFinite(Number(y)) ? Number(y) : 0;
      pan = { x: nextX, y: nextY };
    }
    applyTransformDom();
    return { ...pan };
  }

  function toggleInfo(force) {
    if (typeof force === "boolean") {
      showInfo = force;
    } else {
      showInfo = !showInfo;
    }
    syncToolbarDom();
    renderInfoPanelDom();
    return showInfo;
  }

  async function downloadCurrentMedia() {
    const active = getActiveItem();
    if (!isOpened || !active || !active.streamUrl) return false;
    try {
      const fetched = await apiClient.fetchMediaWithRecovery({
        url: active.streamUrl,
        cid: active.cid || cid,
        mediaId: active.mediaId,
        descriptor: buildMediaDescriptor(active),
        refreshOnForbidden: true,
        onRefreshing: () => {},
      });
      if (fetched?.url && fetched.url !== active.streamUrl) {
        updateMediaUrl(active.mediaId || active.itemKey, { streamUrl: fetched.url });
        callbacks.onMediaUpdated?.({
          mediaId: active.mediaId,
          streamUrl: fetched.url,
          cid: active.cid || cid,
        });
      }
      const blob = await fetched.response.blob();
      const filename =
        active.filename || active.name || `gemini-${active.kind || "media"}`;
      const bridge =
        globalThis.AndroidDownloadBridge || globalThis.__geminiAndroidDownload || null;
      if (bridge && typeof bridge.saveBase64FileAsync === "function") {
        const buf = new Uint8Array(await blob.arrayBuffer());
        let binary = "";
        for (let i = 0; i < buf.length; i += 0x8000) {
          binary += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        }
        await bridge.saveBase64FileAsync(filename, blob.type || "application/octet-stream", btoa(binary));
        return true;
      }
      const blobUrl = URL.createObjectURL(blob);
      try {
        const a = doc.createElement("a");
        a.href = blobUrl;
        a.download = filename;
        doc.body?.appendChild?.(a);
        a.click();
        a.remove?.();
      } finally {
        setTimeout(() => {
          try { URL.revokeObjectURL(blobUrl); } catch {}
        }, 8000);
      }
      return true;
    } catch {
      overlayManager?.toast?.("Download failed. Please try again.", { type: "error" });
      return false;
    }
  }

  async function copyCurrentImage() {
    const active = getActiveItem();
    if (!isOpened || !active || active.kind !== MEDIA_KINDS.IMAGE) {
      return { ok: false, reason: "not_image" };
    }
    if (copying) {
      return { ok: false, reason: "in_progress" };
    }

    copying = true;
    syncToolbarDom();
    const controller = new AbortController();
    activeCopyController = controller;

    try {
      return await copyImageAsPngToClipboard(active, {
        cid: active.cid || cid,
        apiClient,
        overlayManager,
        doc,
        signal: controller.signal,
        ...(copyDeps || {}),
        onUrlUpdated: ({ mediaId, streamUrl }) => {
          updateMediaUrl(mediaId || active.itemKey, { streamUrl });
          callbacks.onMediaUpdated?.({
            mediaId: active.mediaId,
            streamUrl,
            cid: active.cid || cid,
          });
        },
      });
    } finally {
      if (activeCopyController === controller) {
        activeCopyController = null;
      }
      copying = false;
      syncToolbarDom();
    }
  }

  async function remixCurrentImage() {
    const active = getActiveItem();
    if (!isOpened || !active || active.kind !== MEDIA_KINDS.IMAGE) {
      return false;
    }
    const payload = buildRemixReferencePayload(active, {
      cid: active.cid || cid,
    });
    if (!payload) return false;

    const remixCb = callbacks.onRemixImage;
    const itemSnapshot = { ...active };

    // Close the lightbox first, then go straight to the image studio / composer reference attachment
    await close("remix");

    if (typeof remixCb === "function") {
      remixCb(payload, itemSnapshot);
      return true;
    }

    if (
      draftStore &&
      typeof draftStore.loadDraft === "function" &&
      typeof draftStore.saveAttachments === "function"
    ) {
      try {
        const targetCid = payload.sourceCid || "";
        const existing = draftStore.loadDraft(targetCid);
        const list = Array.isArray(existing?.attachments) ? [...existing.attachments] : [];
        const idx = list.findIndex(
          (att) =>
            (payload.mediaId && att.mediaId === payload.mediaId) ||
            (payload.streamUrl && att.streamUrl === payload.streamUrl),
        );
        if (idx >= 0) list[idx] = payload;
        else list.push(payload);
        draftStore.saveAttachments(targetCid, list);
      } catch {
        // Ignore storage fallback errors
      }
    }

    if (appStore && typeof appStore.setView === "function") {
      try {
        appStore.setView("images", {
          referenceImage: payload,
          mediaToken: payload.mediaToken,
          mediaId: payload.mediaId,
          sourceCid: payload.sourceCid || "",
        });
      } catch {
        // Ignore view-switch errors
      }
    }
    return true;
  }

  async function handleCurrentMediaError() {
    const active = getActiveItem();
    if (!active || !recovery) {
      return {
        ok: false,
        state: MEDIA_STATES.ERROR,
        refreshed: false,
        retryExhausted: true,
      };
    }
    return recovery.handleError(active.itemKey);
  }

  async function retryCurrentMedia() {
    const active = getActiveItem();
    if (!active || !recovery) {
      return {
        ok: false,
        state: MEDIA_STATES.ERROR,
        refreshed: false,
        retryExhausted: true,
      };
    }
    return recovery.manualRetry(active.itemKey);
  }

  function updateMediaUrl(mediaIdOrKey, { streamUrl = "", posterUrl = "" } = {}) {
    const key = String(mediaIdOrKey ?? "").trim();
    if (!key) return false;
    const idx = items.findIndex((it) => it.mediaId === key || it.itemKey === key);
    if (idx < 0) return false;
    const item = items[idx];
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
    if (changed) {
      recovery?.updateStreamUrl(item.itemKey, { streamUrl, posterUrl });
      if (idx === activeIndex && isOpened) {
        renderStageMedia();
        syncToolbarDom();
      }
    }
    return changed;
  }

  async function destroy() {
    await close("destroy");
    overlayManager.unregister(resolvedOverlayId);
  }

  return {
    open,
    close,
    isOpen,
    getState,
    next,
    prev,
    goTo,
    zoomIn,
    zoomOut,
    setZoom,
    resetZoom,
    toggleZoom,
    setPan,
    toggleInfo,
    getCurrentDownloadUrl,
    copyCurrentImage,
    remixCurrentImage,
    handleCurrentMediaError,
    retryCurrentMedia,
    updateMediaUrl,
    destroy,
  };
}

export const lightbox = createLightbox();
registerDefaultLightbox(lightbox);
