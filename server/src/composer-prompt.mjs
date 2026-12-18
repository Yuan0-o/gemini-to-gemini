/**
 * Prompt-presence verification for the upstream Gemini composer.
 *
 * Bug this guards against: attachment sent upstream WITHOUT the user's
 * prompt text. Both submit paths used to verify only that the editor was
 * NON-EMPTY after typing/pasting. With an attachment chip in/near the
 * editor, the chip's file name makes the editor read as non-empty even
 * when the paste never landed (focus lost after attach / clear), so the
 * send went out attachment-only and Gemini answered the file alone.
 *
 * The rule now: after entering text, READ BACK the composer and require
 * it to actually contain the prompt (whitespace-normalized). Re-enter if
 * missing; never click send / press Return while a non-empty prompt is
 * absent from the composer.
 */

export const COMPOSER_EDITOR_SELECTOR =
  'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea[data-test-id="composer-input"], rich-textarea textarea, textarea';

/** Collapse all whitespace runs (incl. NBSP / zero-width) for comparison. */
export function normalizeComposerText(value) {
  return String(value ?? "")
    .replace(/[\u200b\u200c\u200d\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * True when the composer text demonstrably contains the prompt.
 * An empty prompt is trivially present (attachment-only sends are legal
 * when the user typed nothing). Chip file names around the prompt do not
 * affect the result; a chip name ALONE never satisfies a real prompt.
 */
export function promptPresentInEditor(editorText, promptText) {
  const prompt = normalizeComposerText(promptText);
  if (!prompt) return true;
  const editor = normalizeComposerText(editorText);
  if (!editor) return false;
  return editor.includes(prompt);
}

/** In-page reader: current composer editor text ("" when not found). */
export const READ_COMPOSER_TEXT_FN = (sel) => {
  const el = document.querySelector(
    sel ||
      'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea[data-test-id="composer-input"], rich-textarea textarea, textarea'
  );
  if (!el) return "";
  return String(el.value !== undefined ? el.value : el.innerText || el.textContent || "");
};

/**
 * In-page: focus the composer editor and collapse the caret to the end,
 * so a following paste/insert lands in the editor (not on a chip).
 */
export const FOCUS_COMPOSER_END_FN = (sel) => {
  const el = document.querySelector(
    sel ||
      'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea[data-test-id="composer-input"], rich-textarea textarea, textarea'
  );
  if (!el) return false;
  try {
    el.focus?.();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const len = String(el.value || "").length;
      el.setSelectionRange?.(len, len);
    } else {
      const selection = window.getSelection?.();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    return document.activeElement === el || el.contains?.(document.activeElement) || true;
  } catch {
    return false;
  }
};

/**
 * In-page: clear composer TEXT while preserving attachment/tool chips.
 * Never use Ctrl+A+Backspace or textContent="" here: both can delete a
 * chip that lives inside the editor, and Ctrl+A+Backspace can drop focus
 * so the following paste goes nowhere (the original bug).
 */
export const CLEAR_COMPOSER_TEXT_FN = (sel) => {
  const el = document.querySelector(
    sel ||
      'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea[data-test-id="composer-input"], rich-textarea textarea, textarea'
  );
  if (!el) return false;
  const chipSel =
    'uploader-file-preview, .file-preview, .file-preview-container, [data-test-id*="file-preview"], xap-deferred-image-loader, [class*="tool-chip"], [data-test-id*="tool-chip"], input-companion-chip, .input-companion-wrapper, [class*="companion-chip"]';
  try {
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      el.value = "";
    } else {
      const prune = (node) => {
        for (const child of Array.from(node.childNodes || [])) {
          if (child.nodeType === 3) {
            child.remove();
          } else if (child.nodeType === 1) {
            if (child.matches?.(chipSel)) continue;
            if (child.querySelector?.(chipSel)) {
              prune(child);
            } else {
              child.remove();
            }
          }
        }
      };
      prune(el);
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  } catch {
    return false;
  }
};

/**
 * In-page fallback: insert text at the caret (execCommand insertText
 * keeps Quill/Angular state and existing chips intact), else append a
 * text node. Returns the resulting editor text for verification.
 */
export const INSERT_COMPOSER_TEXT_FN = ({ sel, text } = {}) => {
  const el = document.querySelector(
    sel ||
      'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea[data-test-id="composer-input"], rich-textarea textarea, textarea'
  );
  if (!el) return "";
  const value = String(text ?? "");
  try {
    el.focus?.();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      el.value = String(el.value || "") + value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      const selection = window.getSelection?.();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      let inserted = false;
      try {
        inserted = Boolean(document.execCommand?.("insertText", false, value));
      } catch {
        inserted = false;
      }
      if (!inserted) {
        el.appendChild(document.createTextNode(value));
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
  } catch {}
  return String(el.value !== undefined ? el.value : el.innerText || el.textContent || "");
};
