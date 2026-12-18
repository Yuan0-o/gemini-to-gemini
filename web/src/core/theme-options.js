/**
 * Single source of truth for the five theme options, shared by the
 * authenticated avatar popover (sidebar) and the login-page picker.
 * Order is canonical: System, Light, Rose, Dark, Jade.
 */
import { UI_COPY } from "./ui-copy.js";

export const THEME_OPTIONS = Object.freeze([
  Object.freeze({ mode: "system", label: UI_COPY.nav.themeSystem, shortLabel: "System", icon: "monitor" }),
  Object.freeze({ mode: "light", label: UI_COPY.nav.themeLight, shortLabel: "Light", icon: "sun" }),
  Object.freeze({ mode: "rose", label: UI_COPY.nav.themeRose, shortLabel: "Rose", icon: "flower" }),
  Object.freeze({ mode: "dark", label: UI_COPY.nav.themeDark, shortLabel: "Dark", icon: "moon" }),
  Object.freeze({ mode: "jade", label: UI_COPY.nav.themeJade, shortLabel: "Jade", icon: "leaf" }),
]);
