/**
 * Upstream attachment readiness判定 shared by the X11 and DOM attach paths.
 *
 * A file staged on our server is NOT uploaded to Google yet. At send time
 * the file is injected into the upstream Gemini composer; the message may
 * only be submitted once upstream confirms the attachments are really in
 * the composer and finished uploading.
 *
 * Detection is deliberately multi-signal and tolerant: upstream DOM class
 * names drift, and the previous single-brittle-selector version failed
 * live in both directions — a persistent "cancel upload"/remove affordance
 * on the chip was counted as upload progress forever (45s+ hang, then
 * failure), and image readiness required a loaded <img> preview delta
 * even when upstream renders the preview as a background/canvas (never
 * satisfied). Signals now, any sufficient combination counts:
 *   - top-level attachment chips appearing (nested matches de-duplicated)
 *   - expected file names visible in the composer area
 *   - image previews actually loaded
 *   - upstream Send button enabled while chips are present
 * Blocking signals are only genuine ones: in-chip upload progress
 * (spinner/bar inside a chip, determinate bar below 100%) and NEW error
 * chips. A remove/cancel affordance on a settled chip is NOT progress.
 */

/** DOM reader source, evaluated in the upstream page. Kept as a function
 * so both attach paths read identical state. Accepts expected file names
 * for filename matching; called with no argument it still works. */
export const READ_ATTACHMENT_STATE_FN = (expectedNames) => {
  const names = Array.isArray(expectedNames) ? expectedNames : [];
  // Prefer the real composer; a bare `form` selector in a list matches in
  // document order and can pick an unrelated form earlier in the page.
  const rich = document.querySelector("rich-textarea");
  const area =
    document.querySelector("input-area-v2") ||
    document.querySelector(".input-area-container") ||
    rich?.closest("div.input-area, div[class*='input'], form") ||
    document;
  const isVis = (el) => {
    const st = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
  };
  const CONTAINER_ONLY_SEL =
    ".file-preview-container, .new-file-preview-container, .file-previews, [data-test-id='file-preview-container'], [data-test-id='file-previews']";
  const ITEM_CHIP_SEL =
    "uploader-file-preview, .new-file-preview-file, [data-test-id='uploaded-file'], user-query-file-preview, file-preview-chip, xap-deferred-image-loader, .file-preview:not(.file-preview-container):not(.new-file-preview-container), [data-test-id*='file-preview']:not([data-test-id*='container'])";
  const rawItems = Array.from(area.querySelectorAll(ITEM_CHIP_SEL)).filter(
    (el) => isVis(el) && !el.matches(CONTAINER_ONLY_SEL)
  );
  // Keep leaf-most per-file chip hosts: drop any element A that contains >=2
  // disjoint matched descendants (multi-item wrapper), then drop nested inner
  // elements inside a single-item chip host (e.g. uploader-file-preview >
  // xap-deferred-image-loader = 1 chip).
  const withoutMultiWrappers = rawItems.filter((el) => {
    const desc = rawItems.filter((other) => other !== el && el.contains(other));
    if (desc.length <= 1) return true;
    return !desc.some((d1) => desc.some((d2) => d1 !== d2 && !d1.contains(d2) && !d2.contains(d1)));
  });
  const chips = withoutMultiWrappers.filter(
    (el) => !withoutMultiWrappers.some((other) => other !== el && other.contains(el))
  );
  const removeButtons = Array.from(
    area.querySelectorAll(
      'button[aria-label*="Remove" i], button[aria-label*="Delete" i], button[aria-label*="Cancel" i], [data-test-id*="remove-file"], [data-test-id*="cancel"], button[aria-label*="移除"], button[aria-label*="删除"], button[aria-label*="取消"]'
    )
  ).filter((btn) => {
    if (btn.closest("input-companion-chip, .input-companion-chip, .send-button-container")) return false;
    if (btn.matches(".stop-task-button, .stop-button, [data-test-id='stop-button']")) return false;
    const aria = String(btn.getAttribute("aria-label") || "");
    if (/cancel\s+task|取消任务|deselect|取消选择/i.test(aria)) return false;
    if (chips.some((c) => c.contains(btn))) return true;
    return isVis(btn);
  });
  const previewImgSet = new Set(
    Array.from(
      area.querySelectorAll(
        'uploader-file-preview img, xap-deferred-image-loader img, .new-file-preview-file img, [data-test-id="uploaded-file"] img, .file-preview img, .file-preview-container img, .new-file-preview-container img, [data-test-id*="file-preview"] img, input-area-v2 img[src^="blob:"], input-area-v2 img[src^="data:"]'
      )
    )
  );
  if (area !== document && area.matches?.("input-area-v2, .input-area-container")) {
    for (const im of area.querySelectorAll('img[src^="blob:"], img[src^="data:"]')) {
      previewImgSet.add(im);
    }
  }
  const previewImgs = Array.from(previewImgSet).filter(isVis);
  const hasOverlayOrDialog = Boolean(
    document.querySelector(".cdk-overlay-pane [role='menu'], .cdk-overlay-pane [role='dialog'], mat-dialog-container")
  );
  const readyImgs = previewImgs.filter((im) => im.complete && (im.naturalWidth || 0) > 0).length;
  // Genuine upload progress only: progress elements INSIDE an attachment
  // chip, or a determinate progressbar below 100% in the composer.
  // Spinners elsewhere (send/model buttons) and the chip's persistent
  // remove/cancel affordance are not upload progress.
  const progressEls = Array.from(
    area.querySelectorAll(
      'mat-progress-spinner, mat-spinner, mat-progress-bar, [role="progressbar"], .upload-progress, [data-test-id*="upload-progress"]'
    )
  ).filter((el) => {
    if (!isVis(el)) return false;
    const now = Number(el.getAttribute?.("aria-valuenow"));
    const max = Number(el.getAttribute?.("aria-valuemax")) || 100;
    if (Number.isFinite(now) && el.hasAttribute?.("aria-valuenow")) {
      return max > 0 && now < max;
    }
    return chips.some((chip) => chip.contains(el));
  });
  const errorChips = Array.from(
    area.querySelectorAll('[data-test-id*="upload-error"], .upload-error, [class*="file-error"]')
  ).filter(isVis).length;
  // Upstream Send enabled is a strong "composer accepts this" signal.
  const sendBtn = Array.from(
    area.querySelectorAll(
      'button[data-test-id="send-button"], button[aria-label="Send message"], button[aria-label="Send"], button[aria-label="发送消息"], button[aria-label="发送"], button.send-button'
    )
  ).find(isVis);
  const sendEnabled = Boolean(
    sendBtn && !sendBtn.disabled && sendBtn.getAttribute("aria-disabled") !== "true"
  );
  // Expected file names visible in the composer (upstream may truncate
  // long names, so a prefix match counts).
  let nameMatches = 0;
  if (names.length > 0) {
    const areaText = String(area.textContent || "").replace(/\s+/g, " ").toLowerCase();
    for (const raw of names) {
      const name = String(raw || "").trim().toLowerCase();
      if (!name) continue;
      const stem = name.replace(/\.[^.]+$/, "");
      const probe = name.length > 24 ? name.slice(0, 24) : name;
      const stemProbe = stem.length > 16 ? stem.slice(0, 16) : stem;
      if (areaText.includes(probe) || (stemProbe.length >= 4 && areaText.includes(stemProbe))) {
        nameMatches += 1;
      }
    }
  }
  return {
    chipCount: Math.max(chips.length, removeButtons.length),
    previewImgCount: previewImgs.length,
    readyImgs,
    progressCount: progressEls.length,
    errorChips,
    sendEnabled,
    nameMatches,
    hasOverlayOrDialog,
  };
};

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function normalize(state, before, expected) {
  return {
    chipDelta: num(state?.chipCount) - num(before?.chipCount),
    readyImgDelta: num(state?.readyImgs) - num(before?.readyImgs),
    previewDelta: num(state?.previewImgCount) - num(before?.previewImgCount),
    progressCount: num(state?.progressCount),
    newErrors: num(state?.errorChips) - num(before?.errorChips),
    sendEnabled: Boolean(state?.sendEnabled),
    nameMatches: num(state?.nameMatches),
    files: Math.max(0, Number(expected?.files) || 0),
    images: Math.max(0, Number(expected?.images) || 0),
  };
}

/**
 * Full settle evaluation with a human-readable reason for diagnostics.
 * Ready when the attachments are demonstrably in the upstream composer
 * and no genuine upload progress/error remains.
 */
export function evaluateAttachmentSettle(state, before, expected = {}) {
  if (!state || !before) return { ready: false, seen: false, reason: "no_state" };
  const s = normalize(state, before, expected);
  const seen = s.chipDelta > 0 || s.previewDelta > 0 || s.nameMatches > 0;
  if (s.newErrors > 0) return { ready: false, seen: true, reason: "upstream_error" };
  if (s.files === 0) return { ready: true, seen, reason: "nothing_expected" };
  // Presence: chips for every file, OR every expected name visible
  // (chip selectors drifted but upstream clearly holds the files).
  const presentByChips = s.chipDelta >= s.files;
  const presentByNames = s.nameMatches >= s.files;
  if (!presentByChips && !presentByNames) {
    return { ready: false, seen, reason: seen ? "chips_incomplete" : "not_seen" };
  }
  if (s.progressCount > 0) return { ready: false, seen: true, reason: "uploading" };
  // Images: a loaded preview per image, OR upstream Send enabled with
  // the chips present (preview may be background/canvas, no <img>).
  if (s.images > 0 && s.readyImgDelta < s.images && !s.sendEnabled) {
    return { ready: false, seen: true, reason: "preview_loading" };
  }
  return {
    ready: true,
    seen: true,
    reason: presentByChips ? "chips_settled" : "names_settled",
  };
}

/** Pure readiness predicate (back-compat wrapper). */
export function isAttachmentSettleReady(state, before, expected = {}) {
  return evaluateAttachmentSettle(state, before, expected).ready;
}

export function attachmentSeenUpstream(state, before) {
  if (!state || !before) return false;
  return (
    num(state.chipCount) > num(before.chipCount) ||
    num(state.previewImgCount) > num(before.previewImgCount) ||
    num(state.nameMatches) > 0
  );
}

/**
 * Settle deadline scaled by payload size. Small files must not hang for
 * 45s on a detection miss: 25s floor, +2s per MiB, 150s cap. The wait
 * loops additionally bail out early when nothing has appeared upstream
 * at all (injection missed), so the common failure is fast.
 */
export function attachmentSettleTimeoutMs(totalBytes = 0) {
  const mib = Math.max(0, Number(totalBytes) || 0) / (1024 * 1024);
  return Math.min(150_000, Math.max(25_000, Math.round(25_000 + mib * 2000)));
}

/** How long to wait for the first upstream sign before declaring the
 * injection missed (paste fallback / fast explicit failure). */
export function attachmentSeenTimeoutMs(totalBytes = 0) {
  const mib = Math.max(0, Number(totalBytes) || 0) / (1024 * 1024);
  return Math.min(30_000, Math.max(10_000, Math.round(10_000 + mib * 1000)));
}
