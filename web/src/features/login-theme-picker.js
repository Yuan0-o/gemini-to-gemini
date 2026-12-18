/**
 * Login-page theme picker: one small round button tucked into the
 * login card's top-right corner. Clicking it expands a compact menu
 * with the five themes; picking one live-applies it and persists
 * through appStore.setThemeMode (same gem_ui_theme_mode key the
 * workspace uses, so it survives login/logout).
 */
import { Icons } from "../icons.js";
import { THEME_OPTIONS } from "../core/theme-options.js";

export function createLoginThemePicker({ doc = globalThis.document, store } = {}) {
  if (!doc || typeof doc.createElement !== "function") {
    throw new TypeError("createLoginThemePicker requires a document");
  }
  if (!store || typeof store.setThemeMode !== "function") {
    throw new TypeError("createLoginThemePicker requires a store with setThemeMode");
  }

  const root = doc.createElement("div");
  root.className = "gem-login-theme";

  const trigger = doc.createElement("button");
  trigger.type = "button";
  trigger.className = "gem-login-theme-trigger";
  trigger.setAttribute("aria-haspopup", "true");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-label", "Theme");
  trigger.setAttribute("title", "Theme");
  const triggerIcon = doc.createElement("span");
  triggerIcon.className = "gem-login-theme-trigger-icon";
  triggerIcon.setAttribute("aria-hidden", "true");
  trigger.appendChild(triggerIcon);
  root.appendChild(trigger);

  const menu = doc.createElement("div");
  menu.className = "gem-login-theme-menu";
  menu.setAttribute("role", "radiogroup");
  menu.setAttribute("aria-label", "Theme");
  menu.hidden = true;
  root.appendChild(menu);

  let open = false;
  function setOpen(next, { focusActive = false } = {}) {
    open = Boolean(next);
    menu.hidden = !open;
    root.classList.toggle("is-open", open);
    trigger.setAttribute("aria-expanded", open ? "true" : "false");
    if (open && focusActive) {
      (buttons.find((btn) => btn.dataset.themeMode === store.getState?.().themeMode) || buttons[0])?.focus?.();
    }
  }

  const buttons = THEME_OPTIONS.map((opt) => {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "gem-login-theme-item";
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", "false");
    btn.setAttribute("aria-label", opt.label);
    btn.dataset.themeMode = opt.mode;
    btn.tabIndex = -1;

    const icon = doc.createElement("span");
    icon.className = "gem-login-theme-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = Icons[opt.icon] || "";
    btn.appendChild(icon);

    const label = doc.createElement("span");
    label.className = "gem-login-theme-label";
    label.textContent = opt.label;
    btn.appendChild(label);

    const check = doc.createElement("span");
    check.className = "gem-login-theme-check";
    check.setAttribute("aria-hidden", "true");
    check.innerHTML = Icons.check || "";
    btn.appendChild(check);

    btn.addEventListener("click", () => {
      select(opt.mode);
      setOpen(false);
      trigger.focus?.();
    });
    menu.appendChild(btn);
    return btn;
  });

  function syncActive(mode) {
    for (const btn of buttons) {
      const active = btn.dataset.themeMode === mode;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-checked", active ? "true" : "false");
      btn.tabIndex = active ? 0 : -1;
    }
    const current = THEME_OPTIONS.find((opt) => opt.mode === mode) || THEME_OPTIONS[0];
    triggerIcon.innerHTML = Icons[current.icon] || "";
    trigger.setAttribute("aria-label", `Theme: ${current.label}`);
    trigger.setAttribute("title", `Theme: ${current.label}`);
  }

  function select(mode) {
    store.setThemeMode(mode);
    syncActive(mode);
  }

  trigger.addEventListener("click", () => setOpen(!open));
  trigger.addEventListener("keydown", (ev) => {
    if (ev?.key === "ArrowDown" || ev?.key === "ArrowUp") {
      ev.preventDefault?.();
      setOpen(true, { focusActive: true });
    } else if (ev?.key === "Escape" && open) {
      ev.preventDefault?.();
      setOpen(false);
    }
  });

  // Radio-group keyboard pattern inside the open menu: arrows move +
  // select (live preview, menu stays open), Home/End jump, Escape
  // closes back to the trigger, Tab closes and lets focus move on.
  menu.addEventListener("keydown", (ev) => {
    const key = ev?.key;
    if (key === "Escape") {
      ev.preventDefault?.();
      setOpen(false);
      trigger.focus?.();
      return;
    }
    if (key === "Tab") {
      setOpen(false);
      return;
    }
    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
    const current = buttons.findIndex((btn) => btn.dataset.themeMode === store.getState?.().themeMode);
    const from = current >= 0 ? current : 0;
    let next = from;
    if (key === "ArrowRight" || key === "ArrowDown") next = (from + 1) % buttons.length;
    else if (key === "ArrowLeft" || key === "ArrowUp") next = (from - 1 + buttons.length) % buttons.length;
    else if (key === "Home") next = 0;
    else if (key === "End") next = buttons.length - 1;
    ev.preventDefault?.();
    select(buttons[next].dataset.themeMode);
    buttons[next]?.focus?.();
  });

  // Click anywhere outside the picker closes the menu.
  const onDocPointerDown = (ev) => {
    if (!open) return;
    const target = ev?.target;
    if (target && typeof root.contains === "function" && root.contains(target)) return;
    setOpen(false);
  };
  doc.addEventListener?.("pointerdown", onDocPointerDown);

  syncActive(store.getState?.().themeMode || "system");
  const unsubscribe =
    typeof store.subscribe === "function"
      ? store.subscribe((mode) => syncActive(mode), (st) => st.themeMode)
      : null;

  let destroyed = false;
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    try {
      unsubscribe?.();
    } catch {}
    doc.removeEventListener?.("pointerdown", onDocPointerDown);
    root.remove?.();
  }

  return { element: root, trigger, menu, buttons, destroy, syncActive, setOpen, isOpen: () => open };
}
