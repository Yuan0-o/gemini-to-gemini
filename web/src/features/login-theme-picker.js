/**
 * Login-page theme picker: top-right segmented pill, outside the login
 * card so the card stays symmetric and the control stays visible above
 * the mobile virtual keyboard. One click live-previews each of the five
 * themes; selection persists through appStore.setThemeMode (same
 * gem_ui_theme_mode key the workspace uses, so it survives login/logout).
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

  const bar = doc.createElement("div");
  bar.className = "gem-login-theme-bar";
  bar.setAttribute("role", "radiogroup");
  bar.setAttribute("aria-label", "Theme");

  const buttons = THEME_OPTIONS.map((opt) => {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "gem-login-theme-btn";
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", "false");
    btn.setAttribute("aria-label", opt.label);
    btn.setAttribute("title", opt.label);
    btn.dataset.themeMode = opt.mode;
    btn.tabIndex = -1;

    const icon = doc.createElement("span");
    icon.className = "gem-login-theme-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = Icons[opt.icon] || "";
    btn.appendChild(icon);

    const label = doc.createElement("span");
    label.className = "gem-login-theme-label";
    label.textContent = opt.shortLabel;
    btn.appendChild(label);

    btn.addEventListener("click", () => select(opt.mode));
    bar.appendChild(btn);
    return btn;
  });

  function syncActive(mode) {
    for (const btn of buttons) {
      const active = btn.dataset.themeMode === mode;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-checked", active ? "true" : "false");
      btn.tabIndex = active ? 0 : -1;
    }
  }

  function select(mode, { focus = false } = {}) {
    store.setThemeMode(mode);
    syncActive(mode);
    if (focus) {
      buttons.find((btn) => btn.dataset.themeMode === mode)?.focus?.();
    }
  }

  // WAI-ARIA radio-group keyboard pattern: arrows move + select,
  // Home/End jump to first/last. Roving tabindex keeps one tab stop.
  bar.addEventListener("keydown", (ev) => {
    const key = ev?.key;
    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
    const current = buttons.findIndex((btn) => btn.dataset.themeMode === store.getState?.().themeMode);
    const from = current >= 0 ? current : 0;
    let next = from;
    if (key === "ArrowRight" || key === "ArrowDown") next = (from + 1) % buttons.length;
    else if (key === "ArrowLeft" || key === "ArrowUp") next = (from - 1 + buttons.length) % buttons.length;
    else if (key === "Home") next = 0;
    else if (key === "End") next = buttons.length - 1;
    ev.preventDefault?.();
    select(buttons[next].dataset.themeMode, { focus: true });
  });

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
    bar.remove?.();
  }

  return { element: bar, destroy, syncActive };
}
