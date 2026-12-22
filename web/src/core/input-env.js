/**
 * Shared mobile / virtual-keyboard environment detection and IME composition
 * Enter guard for multi-line `<textarea>` inputs.
 *
 * - Safe for desktop touchscreen laptops: never uses bare `'ontouchstart' in win`,
 *   bare `maxTouchPoints > 0`, or `(any-pointer: coarse)`.
 * - Handles Safari/WebKit's `compositionend`-before-`keydown(Enter)` race during
 *   Chinese Pinyin / CJK IME composition without adding delay after Space/digit commit.
 */

const MOBILE_UA_RE =
  /Android|iPhone|iPod|iPad|Mobile|HarmonyOS|MicroMessenger|BlackBerry|IEMobile|Opera Mini/i;

export function isMobileTouchInputEnv({ win, nav, override } = {}) {
  if (typeof override === "boolean") return override;
  if (typeof override === "function") return Boolean(override());

  const resolvedWin = win !== undefined ? win : (globalThis.window ?? null);
  const resolvedNav =
    nav !== undefined ? nav : (resolvedWin?.navigator ?? globalThis.navigator ?? null);
  const ua = String(resolvedNav?.userAgent || "");

  // 1. Android WebView native bridge present
  if (Boolean(resolvedWin?.GeminiAndroidBridge || resolvedWin?.__geminiAndroidDownload)) {
    return true;
  }

  // 2. Client Hints mobile flag
  if (resolvedNav?.userAgentData?.mobile === true) {
    return true;
  }

  // 3. Mobile / tablet UA token
  if (MOBILE_UA_RE.test(ua)) {
    return true;
  }

  // 4. iPadOS / iOS Safari "Request Desktop Website" (Macintosh UA with multi-touch)
  if (
    (/Macintosh/i.test(ua) || resolvedNav?.platform === "MacIntel") &&
    Number(resolvedNav?.maxTouchPoints) > 1
  ) {
    return true;
  }

  // 5. Primary pointer is coarse AND cannot hover
  const mm =
    typeof resolvedWin?.matchMedia === "function"
      ? resolvedWin.matchMedia.bind(resolvedWin)
      : null;
  if (mm) {
    try {
      if (mm("(hover: none) and (pointer: coarse)")?.matches === true) {
        return true;
      }
      if (
        mm("(pointer: coarse)")?.matches === true &&
        mm("(hover: none)")?.matches === true
      ) {
        return true;
      }
    } catch {
      // Ignore matchMedia errors in non-standard environments
    }
  }

  return false;
}

export function createImeEnterGuard(textarea, { resetMs = 50 } = {}) {
  let imeComposing = false;
  let imeJustEnded = false;
  let imeResetTimer = null;

  const clearResetTimer = () => {
    if (imeResetTimer !== null) {
      clearTimeout(imeResetTimer);
      imeResetTimer = null;
    }
  };

  const onCompositionStart = () => {
    clearResetTimer();
    imeComposing = true;
    imeJustEnded = false;
  };

  const onCompositionEnd = () => {
    clearResetTimer();
    imeComposing = false;
    imeJustEnded = true;
    imeResetTimer = setTimeout(() => {
      imeResetTimer = null;
      imeJustEnded = false;
    }, resetMs);
    imeResetTimer?.unref?.();
  };

  const onKeyUp = () => {
    if (!imeComposing) {
      clearResetTimer();
      imeJustEnded = false;
    }
  };

  textarea?.addEventListener?.("compositionstart", onCompositionStart);
  textarea?.addEventListener?.("compositionend", onCompositionEnd);
  textarea?.addEventListener?.("keyup", onKeyUp);

  return {
    isComposingKeydown(ev) {
      if (!ev) return true;
      const composing =
        Boolean(ev.isComposing) ||
        ev.keyCode === 229 ||
        ev.which === 229 ||
        ev.key === "Process" ||
        imeComposing ||
        imeJustEnded;
      if (composing) {
        if (ev.key === "Enter") {
          clearResetTimer();
          imeJustEnded = false;
        }
        return true;
      }
      return false;
    },
    destroy() {
      clearResetTimer();
      textarea?.removeEventListener?.("compositionstart", onCompositionStart);
      textarea?.removeEventListener?.("compositionend", onCompositionEnd);
      textarea?.removeEventListener?.("keyup", onKeyUp);
    },
  };
}

export function shouldSubmitOnEnterKeydown(
  ev,
  { mobile = false, imeGuard = null, allowCtrlEnterOnMobile = true } = {},
) {
  if (!ev) return false;
  if (imeGuard) {
    if (imeGuard.isComposingKeydown(ev)) return false;
  } else if (
    Boolean(ev.isComposing) ||
    ev.keyCode === 229 ||
    ev.which === 229 ||
    ev.key === "Process"
  ) {
    return false;
  }
  if (ev.key !== "Enter") return false;
  if (mobile) {
    return Boolean(
      allowCtrlEnterOnMobile &&
      (ev.ctrlKey || ev.metaKey) &&
      !ev.shiftKey &&
      !ev.altKey,
    );
  }
  return !ev.shiftKey && !ev.altKey;
}
