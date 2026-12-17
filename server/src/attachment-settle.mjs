/**
 * Upstream attachment readiness判定 shared by the X11 and DOM attach paths.
 *
 * A file staged on our server is NOT uploaded to Google yet. At send time
 * the file is injected into the upstream Gemini composer; the message may
 * only be submitted once upstream confirms every attachment chip is
 * present and finished uploading (no progress/spinner/cancel-upload
 * affordance, image previews actually loaded, no error chip), stable
 * across consecutive polls. Anything else is "not ready" and the send
 * must wait or fail loudly — never submit without the attachment.
 */

/** DOM reader source, evaluated in the upstream page. Kept as a string so
 * both attach paths read identical state. */
export const READ_ATTACHMENT_STATE_FN = () => {
  const area =
    document.querySelector("input-area-v2, .input-area-container, form") ||
    document.querySelector("rich-textarea")?.closest("div.input-area, div[class*='input']") ||
    document;
  const isVis = (el) => {
    const st = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
  };
  const chips = Array.from(
    area.querySelectorAll(
      'uploader-file-preview, .file-preview, .file-preview-container, [data-test-id*="file-preview"]'
    )
  ).filter(isVis);
  const removeButtons = Array.from(
    area.querySelectorAll(
      'button[aria-label*="Remove file" i], button[aria-label*="Remove image" i], [data-test-id*="remove-file"], button[aria-label*="移除"]'
    )
  ).filter(isVis);
  const previewImgs = Array.from(
    area.querySelectorAll(
      'uploader-file-preview img, .file-preview img, .file-preview-container img, [data-test-id*="file-preview"] img, input-area-v2 img[src^="blob:"], input-area-v2 img[src^="data:"], input-area-v2 img[src^="https://"]'
    )
  ).filter(isVis);
  const readyImgs = previewImgs.filter((im) => im.complete && (im.naturalWidth || 0) > 0).length;
  const progressEls = Array.from(
    area.querySelectorAll(
      'mat-progress-spinner, mat-spinner, mat-progress-bar, [role="progressbar"], .loading-indicator, .uploading, [data-test-id*="upload-progress"], .upload-progress, [data-test-id*="cancel-upload"], button[aria-label*="Cancel upload" i], button[aria-label*="取消上传"]'
    )
  ).filter((el) => {
    if (!isVis(el)) return false;
    // A determinate progressbar at 100% is finished, not uploading.
    const now = Number(el.getAttribute?.("aria-valuenow"));
    const max = Number(el.getAttribute?.("aria-valuemax")) || 100;
    if (Number.isFinite(now) && max > 0 && now >= max) return false;
    return true;
  });
  const errorChips = Array.from(
    area.querySelectorAll('[data-test-id*="upload-error"], .upload-error, [class*="file-error"]')
  ).filter(isVis).length;
  return {
    chipCount: Math.max(chips.length, removeButtons.length),
    previewImgCount: previewImgs.length,
    readyImgs,
    progressCount: progressEls.length,
    errorChips,
  };
};

/**
 * Pure readiness predicate.
 * state/before: READ_ATTACHMENT_STATE_FN results.
 * expected: { files, images } counts being attached in this batch.
 */
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

export function isAttachmentSettleReady(state, before, expected = {}) {
  if (!state || !before) return false;
  state = {
    chipCount: num(state.chipCount), readyImgs: num(state.readyImgs),
    progressCount: num(state.progressCount), errorChips: num(state.errorChips),
  };
  before = { chipCount: num(before.chipCount), readyImgs: num(before.readyImgs) };
  const files = Math.max(0, Number(expected.files) || 0);
  const images = Math.max(0, Number(expected.images) || 0);
  if (state.errorChips > 0) return false;
  if (state.progressCount > 0) return false;
  // Every attached file must have produced a chip upstream.
  if (state.chipCount < before.chipCount + files) return false;
  // Image previews must actually have loaded, per expected image.
  if (images > 0 && state.readyImgs < before.readyImgs + images) return false;
  return true;
}

export function attachmentSeenUpstream(state, before) {
  if (!state || !before) return false;
  return num(state.chipCount) > num(before.chipCount) ||
    num(state.previewImgCount) > num(before.previewImgCount);
}

/** Settle deadline scaled by payload size: big files legitimately take
 * longer upstream; a flat short deadline caused false failures, and a
 * flat long one hangs small files. 45s floor, +1s per MiB, 180s cap. */
export function attachmentSettleTimeoutMs(totalBytes = 0) {
  const mib = Math.max(0, Number(totalBytes) || 0) / (1024 * 1024);
  return Math.min(180_000, Math.max(45_000, Math.round(45_000 + mib * 1000)));
}
