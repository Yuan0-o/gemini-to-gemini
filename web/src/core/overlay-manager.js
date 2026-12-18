/**
 * Global overlay stack manager with a built-in confirmation dialog (M07 Frontend-Core).
 * - Registers the single global Escape-key and backdrop-click listener, avoiding duplicate bindings.
 * - Closes strictly innermost-first (LIFO): confirm dialog (500) -> lightbox (400) -> popup menu (300) -> modal (200) -> split panel/side drawer (100).
 * - Built-in confirmAction dialog and toast notifications replace native browser dialogs.
 */

import { UI_COPY, getHighRiskConfirmSpec } from "./ui-copy.js";

export const OVERLAY_TYPES = Object.freeze({
  CONFIRM: "confirm",
  LIGHTBOX: "lightbox",
  POPOVER: "popover",
  MODAL: "modal",
  DRAWER: "drawer",
});

export const OVERLAY_PRIORITIES = Object.freeze({
  confirm: 500,
  lightbox: 400,
  popover: 300,
  modal: 200,
  drawer: 100,
});

const VALID_TYPES = new Set(Object.values(OVERLAY_TYPES));
const CONFIRM_Z_INDEX = 200;

function compareOverlayTopFirst(a, b) {
  if (b.priority !== a.priority) return b.priority - a.priority;
  return b.seq - a.seq;
}

export function createOverlayManager({
  doc = globalThis.document ?? null,
  win = globalThis.window ?? null,
  autoAttach = true,
} = {}) {
  const entries = new Map();
  const activeConfirms = new Map();
  const activeToasts = new Map();

  let seqCounter = 0;
  let idCounter = 0;
  let toastCounter = 0;
  let attached = false;
  let keydownTarget = null;
  let clickTarget = null;
  let popstateTarget = null;
  // Back-button integration for closeOnBack confirm dialogs: a popstate that
  // only dismissed the dialog (or popped its marker after Cancel/Esc) is
  // flagged here so the router can consume it instead of re-routing.
  let pendingBackPopConsume = false;
  let intentionalHistoryBackCount = 0;

  function nextId(prefix) {
    idCounter += 1;
    return `${prefix}_${idCounter}`;
  }

  function sortedEntries() {
    return Array.from(entries.values()).sort(compareOverlayTopFirst);
  }

  function toPublicEntry(entry) {
    if (!entry) return null;
    return Object.freeze({
      id: entry.id,
      type: entry.type,
      priority: entry.priority,
      seq: entry.seq,
      closeOnEsc: entry.closeOnEsc,
      closeOnBackdrop: entry.closeOnBackdrop,
      meta: entry.meta,
    });
  }

  function getTop() {
    const sorted = sortedEntries();
    return sorted.length > 0 ? toPublicEntry(sorted[0]) : null;
  }

  function getStack() {
    return Object.freeze(sortedEntries().map(toPublicEntry));
  }

  function has(id) {
    return entries.has(String(id ?? ""));
  }

  function size() {
    return entries.size;
  }

  function register({
    id = "",
    type,
    onClose = null,
    closeOnEsc = true,
    closeOnBackdrop = undefined,
    backdropEl = null,
    meta = null,
  } = {}) {
    const normalizedType = String(type ?? "").trim();
    if (!VALID_TYPES.has(normalizedType)) {
      throw new RangeError(`Unsupported overlay type: ${normalizedType}`);
    }
    const resolvedId = String(id || "").trim() || nextId(`ov_${normalizedType}`);
    const defaultCloseOnBackdrop =
      normalizedType !== OVERLAY_TYPES.MODAL && normalizedType !== OVERLAY_TYPES.CONFIRM;
    const resolvedCloseOnBackdrop =
      closeOnBackdrop === undefined ? defaultCloseOnBackdrop : closeOnBackdrop !== false;
    seqCounter += 1;
    entries.set(resolvedId, {
      id: resolvedId,
      type: normalizedType,
      priority: OVERLAY_PRIORITIES[normalizedType],
      seq: seqCounter,
      onClose: typeof onClose === "function" ? onClose : null,
      closeOnEsc: closeOnEsc !== false,
      closeOnBackdrop: resolvedCloseOnBackdrop,
      backdropEl: backdropEl ?? null,
      meta: meta ?? null,
    });
    return resolvedId;
  }

  function unregister(id) {
    return entries.delete(String(id ?? ""));
  }

  async function close(id, reason = "programmatic") {
    const key = String(id ?? "");
    const entry = entries.get(key);
    if (!entry) return false;
    // Remove from the stack before firing callbacks, so re-entrant closes cannot double-fire
    entries.delete(key);
    if (typeof entry.onClose === "function") {
      await entry.onClose({
        reason,
        id: entry.id,
        type: entry.type,
        meta: entry.meta,
      });
    }
    return true;
  }

  async function closeTop(reason = "escape") {
    const sorted = sortedEntries();
    if (sorted.length === 0) return false;
    const top = sorted[0];
    if (reason === "escape" && top.closeOnEsc === false) {
      return false;
    }
    if (reason === "backdrop" && top.closeOnBackdrop === false) {
      return false;
    }
    return close(top.id, reason);
  }

  async function closeByType(type, reason = "programmatic") {
    const normalizedType = String(type ?? "").trim();
    if (!VALID_TYPES.has(normalizedType)) return 0;
    const targets = sortedEntries().filter((item) => item.type === normalizedType);
    let closedCount = 0;
    for (const item of targets) {
      const ok = await close(item.id, reason);
      if (ok) closedCount += 1;
    }
    return closedCount;
  }

  async function closeAll(reason = "reset") {
    let closedCount = 0;
    while (entries.size > 0) {
      const sorted = sortedEntries();
      const top = sorted[0];
      if (!top) break;
      const ok = await close(top.id, reason);
      if (ok) closedCount += 1;
      else break;
    }
    return closedCount;
  }

  async function handleKeydown(event) {
    if (!event || event.defaultPrevented || event.isComposing) return false;
    if (event.key === "Tab") {
      // Focus trap: while a confirm dialog is topmost, Tab cycles inside it.
      const top = sortedEntries()[0];
      const record = top && top.type === OVERLAY_TYPES.CONFIRM
        ? activeConfirms.get(top.id)
        : null;
      const focusables = (record?.focusables || []).filter(
        (el) => el && !el.disabled && el.isConnected !== false && typeof el.focus === "function",
      );
      if (!record || focusables.length === 0) return false;
      event.preventDefault?.();
      event.stopPropagation?.();
      const current = focusables.indexOf(doc?.activeElement);
      const next = current === -1
        ? (record.cancelBtn && focusables.includes(record.cancelBtn) ? record.cancelBtn : focusables[0])
        : focusables[(current + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length];
      try { next.focus(); } catch { /* ignore non-focusable nodes */ }
      return true;
    }
    if (event.key !== "Escape") return false;
    if (entries.size === 0) return false;
    const closed = await closeTop("escape");
    if (closed) {
      event.preventDefault?.();
      event.stopPropagation?.();
    }
    return closed;
  }

  function consumeBackPop() {
    if (!pendingBackPopConsume) return false;
    pendingBackPopConsume = false;
    return true;
  }

  function handlePopState() {
    if (intentionalHistoryBackCount > 0) {
      intentionalHistoryBackCount -= 1;
      pendingBackPopConsume = true;
      return true;
    }
    // Back popped a closeOnBack confirm marker: dismiss as Cancel and flag
    // the popstate as consumed so routing (temp-chat wipe) never fires.
    for (const record of Array.from(activeConfirms.values())) {
      if (!record.historyPushed) continue;
      let marker = "";
      try { marker = String(win?.history?.state?.gemConfirmOverlay || ""); } catch { marker = ""; }
      if (marker !== record.id) {
        pendingBackPopConsume = true;
        record.settle(false, { viaBack: true });
        return true;
      }
    }
    return false;
  }

  async function handleBackdropClick(targetOrId) {
    const sorted = sortedEntries();
    if (sorted.length === 0) return false;
    const top = sorted[0];
    if (top.closeOnBackdrop === false) return false;

    let matched = false;
    if (typeof targetOrId === "string") {
      matched = targetOrId === top.id;
    } else if (targetOrId && typeof targetOrId === "object") {
      if (top.backdropEl && targetOrId === top.backdropEl) {
        matched = true;
      } else {
        const attrVal =
          typeof targetOrId.getAttribute === "function"
            ? targetOrId.getAttribute("data-overlay-backdrop")
            : targetOrId.dataset?.overlayBackdrop;
        if (attrVal && attrVal === top.id) {
          matched = true;
        }
      }
    }

    if (!matched) return false;
    return close(top.id, "backdrop");
  }

  const onGlobalKeydown = (event) => {
    void handleKeydown(event);
  };

  const onGlobalPopState = () => {
    handlePopState();
  };

  const onGlobalClick = (event) => {
    if (!event || event.defaultPrevented) return;
    if (entries.size === 0) return;
    void handleBackdropClick(event.target);
  };

  function attachGlobalListeners() {
    if (attached) return;
    keydownTarget = win && typeof win.addEventListener === "function"
      ? win
      : doc && typeof doc.addEventListener === "function"
        ? doc
        : null;
    clickTarget = doc && typeof doc.addEventListener === "function" ? doc : null;
    popstateTarget = win && typeof win.addEventListener === "function" ? win : null;

    if (keydownTarget) {
      keydownTarget.addEventListener("keydown", onGlobalKeydown);
    }
    if (popstateTarget) {
      popstateTarget.addEventListener("popstate", onGlobalPopState);
    }
    if (clickTarget) {
      clickTarget.addEventListener("click", onGlobalClick);
    }
    attached = Boolean(keydownTarget || clickTarget);
  }

  function detachGlobalListeners() {
    if (!attached) return;
    if (keydownTarget && typeof keydownTarget.removeEventListener === "function") {
      keydownTarget.removeEventListener("keydown", onGlobalKeydown);
    }
    if (clickTarget && typeof clickTarget.removeEventListener === "function") {
      clickTarget.removeEventListener("click", onGlobalClick);
    }
    if (popstateTarget && typeof popstateTarget.removeEventListener === "function") {
      popstateTarget.removeEventListener("popstate", onGlobalPopState);
    }
    keydownTarget = null;
    clickTarget = null;
    popstateTarget = null;
    attached = false;
  }

  function isAttached() {
    return attached;
  }

  function buildConfirmDialogDom({ id, title, message, confirmText, cancelText, danger, onConfirm, onCancel }) {
    if (!doc || !doc.body || typeof doc.createElement !== "function") {
      return null;
    }

    const backdrop = doc.createElement("div");
    backdrop.className = "gem-confirm-backdrop";
    backdrop.setAttribute("data-overlay-backdrop", id);
    backdrop.setAttribute("data-overlay-id", id);
    backdrop.style.cssText = [
      "position:fixed",
      "inset:0",
      `z-index:${CONFIRM_Z_INDEX}`,
      "background:var(--scrim, rgba(19, 19, 20, 0.45))",
      "display:flex",
      "align-items:center",
      "justify-content:center",
      "padding:18px",
    ].join(";");

    const dialog = doc.createElement("div");
    dialog.className = "gem-confirm-dialog";
    dialog.setAttribute("role", "alertdialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.style.cssText = [
      "position:relative",
      "width:100%",
      "max-width:420px",
      "background:var(--surface-bright, #ffffff)",
      "color:var(--on-surface, #1f1f1f)",
      "border-radius:24px",
      "padding:24px",
      "box-shadow:var(--menu-shadow, 0 4px 24px rgba(0, 0, 0, 0.16))",
      "border:1px solid var(--outline-low, #e5e7eb)",
    ].join(";");

    const titleId = title ? `${id}-title` : "";
    const messageId = `${id}-message`;
    if (titleId) dialog.setAttribute("aria-labelledby", titleId);
    dialog.setAttribute("aria-describedby", messageId);

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "gem-confirm-close";
    closeBtn.setAttribute("data-confirm-close", "true");
    closeBtn.setAttribute("aria-label", UI_COPY.workspace.close);
    closeBtn.textContent = "×";
    closeBtn.style.cssText = [
      "position:absolute",
      "top:14px",
      "right:14px",
      "width:32px",
      "height:32px",
      "border-radius:9999px",
      "border:none",
      "font-size:20px",
      "line-height:1",
      "display:inline-flex",
      "align-items:center",
      "justify-content:center",
      "cursor:pointer",
    ].join(";");
    closeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      onCancel();
    });
    dialog.appendChild(closeBtn);

    let titleEl = null;
    if (title) {
      titleEl = doc.createElement("h3");
      titleEl.className = "gem-confirm-title";
      titleEl.id = titleId;
      titleEl.setAttribute("id", titleId);
      titleEl.textContent = title;
      titleEl.style.cssText = "margin:0 0 10px;padding-right:32px;font-size:17px;font-weight:600;line-height:1.4;";
      dialog.appendChild(titleEl);
    }

    const msgEl = doc.createElement("p");
    msgEl.className = "gem-confirm-message";
    msgEl.id = messageId;
    msgEl.setAttribute("id", messageId);
    msgEl.textContent = message;
    msgEl.style.cssText = title
      ? "margin:0 0 22px;font-size:14.5px;line-height:1.6;color:var(--on-surface-variant, #444746);"
      : "margin:0 0 22px;padding-right:32px;font-size:14.5px;line-height:1.6;color:var(--on-surface-variant, #444746);";
    dialog.appendChild(msgEl);

    const actions = doc.createElement("div");
    actions.className = "gem-confirm-actions";
    actions.style.cssText = "display:flex;justify-content:flex-end;gap:10px;";

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "gem-confirm-btn-cancel";
    cancelBtn.setAttribute("data-overlay-action", "cancel");
    cancelBtn.textContent = cancelText;
    cancelBtn.style.cssText = [
      "height:38px",
      "padding:0 18px",
      "border-radius:9999px",
      "border:1px solid var(--outline-low, #e5e7eb)",
      "font-size:14px",
      "font-weight:500",
      "cursor:pointer",
    ].join(";");
    cancelBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      onCancel();
    });

    const confirmBtn = doc.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = danger ? "gem-confirm-btn-danger" : "gem-confirm-btn-primary";
    confirmBtn.setAttribute("data-overlay-action", "confirm");
    confirmBtn.textContent = confirmText;
    confirmBtn.style.cssText = [
      "height:38px",
      "padding:0 18px",
      "border-radius:9999px",
      "border:none",
      "font-size:14px",
      "font-weight:500",
      "cursor:pointer",
    ].join(";");
    confirmBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      onConfirm();
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    dialog.appendChild(actions);
    backdrop.appendChild(dialog);
    doc.body.appendChild(backdrop);

    // Focus the safe Cancel button by default, so Enter cannot trigger an irreversible delete
    cancelBtn.focus?.();

    return { backdrop, dialog, closeBtn, cancelBtn, confirmBtn, titleEl, msgEl };
  }

  function confirmAction({
    actionKey = "",
    title = "",
    message = "",
    confirmText = UI_COPY.confirmToast.confirm,
    cancelText = UI_COPY.confirmToast.cancel,
    danger = true,
    closeOnEsc = true,
    closeOnBackdrop = false,
    closeOnBack = false,
    returnFocusTo = null,
  } = {}) {
    let resolvedMessage = String(message ?? "").trim();
    let resolvedConfirmText = String(confirmText || UI_COPY.confirmToast.confirm);
    let resolvedCancelText = String(cancelText || UI_COPY.confirmToast.cancel);
    let resolvedDanger = Boolean(danger);

    if (actionKey) {
      const spec = getHighRiskConfirmSpec(actionKey);
      if (!resolvedMessage) resolvedMessage = spec.message;
      resolvedConfirmText = String(confirmText || spec.confirmText);
      resolvedCancelText = String(cancelText || spec.cancelText);
      resolvedDanger = danger !== undefined ? Boolean(danger) : spec.danger;
    }

    if (!resolvedMessage) {
      throw new TypeError("confirmAction requires a confirmation message or a valid actionKey");
    }

    const id = nextId("ov_confirm");
    // Prefer the explicit trigger (e.g. avatar/gear anchor, whose popover
    // item is already removed) over whatever happens to be focused now.
    const previousFocus = returnFocusTo && typeof returnFocusTo.focus === "function"
      ? returnFocusTo
      : (doc?.activeElement ?? null);

    return new Promise((resolve) => {
      let settled = false;
      let domRef = null;
      let historyPushed = false;

      function currentHistoryMarker() {
        try { return String(win?.history?.state?.gemConfirmOverlay || ""); } catch { return ""; }
      }

      function settle(result, { viaBack = false, reason = "" } = {}) {
        if (settled) return;
        settled = true;
        activeConfirms.delete(id);
        entries.delete(id);
        if (domRef?.backdrop && typeof domRef.backdrop.remove === "function") {
          domRef.backdrop.remove();
        }
        domRef = null;
        if (historyPushed && !viaBack && currentHistoryMarker() === id) {
          if (result || reason === "destroy" || reason === "navigation") {
            // Confirm/teardown: clear the marker in place. Calling
            // history.back() here would race the post-logout replace.
            try {
              const nextState = { ...(win.history.state || {}) };
              delete nextState.gemConfirmOverlay;
              win.history.replaceState(nextState, "");
            } catch { /* history unavailable */ }
          } else if (typeof win?.history?.back === "function") {
            // Cancel/Esc/close: pop our dummy entry; the resulting popstate
            // is flagged consumed so the router ignores it.
            intentionalHistoryBackCount += 1;
            try { win.history.back(); } catch { intentionalHistoryBackCount -= 1; }
          }
        }
        historyPushed = false;
        if (previousFocus && previousFocus.isConnected !== false && typeof previousFocus.focus === "function") {
          try {
            previousFocus.focus();
          } catch {
            // Ignore non-focusable nodes
          }
        }
        resolve(Boolean(result));
      }

      domRef = buildConfirmDialogDom({
        id,
        title: String(title ?? "").trim(),
        message: resolvedMessage,
        confirmText: resolvedConfirmText,
        cancelText: resolvedCancelText,
        danger: resolvedDanger,
        onConfirm: () => settle(true),
        onCancel: () => settle(false),
      });

      if (closeOnBack && typeof win?.history?.pushState === "function") {
        try {
          // Same URL, preserving existing state (authEpoch) so the entry is
          // never mistaken for a stale previous-account entry.
          win.history.pushState(
            { ...(win.history.state || {}), gemConfirmOverlay: id },
            "",
          );
          historyPushed = true;
        } catch {
          historyPushed = false;
        }
      }

      activeConfirms.set(id, {
        id,
        actionKey: String(actionKey || ""),
        message: resolvedMessage,
        settle,
        get historyPushed() { return historyPushed; },
        focusables: domRef
          ? [domRef.closeBtn, domRef.cancelBtn, domRef.confirmBtn].filter(Boolean)
          : [],
        cancelBtn: domRef?.cancelBtn ?? null,
      });

      register({
        id,
        type: OVERLAY_TYPES.CONFIRM,
        closeOnEsc,
        closeOnBackdrop,
        backdropEl: domRef?.backdrop ?? null,
        meta: { actionKey: String(actionKey || ""), message: resolvedMessage },
        onClose: ({ reason } = {}) => {
          settle(false, { reason: String(reason || "") });
        },
      });
    });
  }

  function confirmHighRiskAction(actionKey, overrides = {}) {
    const spec = getHighRiskConfirmSpec(actionKey);
    return confirmAction({
      actionKey: spec.actionKey,
      message: spec.message,
      confirmText: spec.confirmText,
      cancelText: spec.cancelText,
      danger: spec.danger,
      ...overrides,
    });
  }

  function resolveActiveConfirm(confirmed) {
    const sorted = sortedEntries();
    const topConfirm = sorted.find((entry) => entry.type === OVERLAY_TYPES.CONFIRM && activeConfirms.has(entry.id));
    if (!topConfirm) return false;
    const record = activeConfirms.get(topConfirm.id);
    if (!record) return false;
    record.settle(Boolean(confirmed));
    return true;
  }

  function dismissToast(id) {
    if (id !== undefined && id !== null && String(id) !== "") {
      const target = activeToasts.get(String(id));
      if (!target) return;
      if (target.timer) clearTimeout(target.timer);
      if (target.el && typeof target.el.remove === "function") {
        target.el.remove();
      }
      activeToasts.delete(String(id));
      return;
    }
    for (const key of Array.from(activeToasts.keys())) {
      dismissToast(key);
    }
  }

  function toast(message, { type = "info", durationMs = 2600, actionLabel = "", onAction = null } = {}) {
    const text = String(message ?? "").trim();
    toastCounter += 1;
    const id = `toast_${toastCounter}`;
    let el = null;

    if (doc && doc.body && typeof doc.createElement === "function") {
      el = doc.createElement("div");
      el.className = "gem-toast visible";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      el.setAttribute("data-toast-id", id);
      el.setAttribute("data-toast-type", String(type || "info"));

      const textSpan = doc.createElement("span");
      textSpan.textContent = text;
      el.appendChild(textSpan);

      if (actionLabel && typeof onAction === "function") {
        el.style.pointerEvents = "auto";
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.textContent = String(actionLabel);
        btn.style.cssText =
          "margin-left:12px;border:none;background:transparent;color:#a8c7fa;font-weight:600;cursor:pointer;padding:0;";
        btn.addEventListener("click", () => {
          dismissToast(id);
          try {
            onAction();
          } catch {
            // Toast callback errors do not propagate
          }
        });
        el.appendChild(btn);
      }

      doc.body.appendChild(el);
    }

    let timer = null;
    const delay = Number(durationMs);
    if (Number.isFinite(delay) && delay > 0) {
      timer = setTimeout(() => {
        dismissToast(id);
      }, delay);
      timer.unref?.();
    }

    activeToasts.set(id, {
      id,
      message: text,
      type: String(type || "info"),
      el,
      timer,
    });

    return {
      id,
      dismiss: () => dismissToast(id),
    };
  }

  function getActiveToasts() {
    return Object.freeze(
      Array.from(activeToasts.values()).map((item) =>
        Object.freeze({
          id: item.id,
          message: item.message,
          type: item.type,
        }),
      ),
    );
  }

  function destroy() {
    detachGlobalListeners();
    for (const record of Array.from(activeConfirms.values())) {
      record.settle(false, { reason: "destroy" });
    }
    activeConfirms.clear();
    entries.clear();
    dismissToast();
  }

  if (autoAttach) {
    attachGlobalListeners();
  }

  return {
    attachGlobalListeners,
    detachGlobalListeners,
    isAttached,
    register,
    unregister,
    close,
    closeTop,
    closeByType,
    closeAll,
    getTop,
    getStack,
    has,
    size,
    handleKeydown,
    handleBackdropClick,
    handlePopState,
    consumeBackPop,
    confirmAction,
    confirmHighRiskAction,
    resolveActiveConfirm,
    toast,
    dismissToast,
    getActiveToasts,
    destroy,
  };
}

export const overlayManager = createOverlayManager({ autoAttach: true });
