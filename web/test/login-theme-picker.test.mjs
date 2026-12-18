import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { THEME_OPTIONS } from "../src/core/theme-options.js";
import { createLoginThemePicker } from "../src/features/login-theme-picker.js";
import { createAppStore, THEME_STORAGE_KEY } from "../src/core/app-store.js";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Minimal DOM element mock sufficient for the picker.
class MockEl {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.attrs = new Map();
    this.listeners = new Map();
    this.classes = new Set();
    this._className = "";
    this.textContent = "";
    this.innerHTML = "";
    this.tabIndex = 0;
    this.focused = false;
    this.removed = false;
    const self = this;
    this.classList = {
      toggle(cls, force) {
        if (force) self.classes.add(cls);
        else self.classes.delete(cls);
        return self.classes.has(cls);
      },
      contains(cls) { return self.classes.has(cls); },
      add(cls) { self.classes.add(cls); },
      remove(cls) { self.classes.delete(cls); },
    };
  }
  set className(v) {
    this._className = v;
    this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  get className() { return this._className; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  appendChild(child) { this.children.push(child); child.parent = this; return child; }
  contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  dispatch(type, ev = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }
  click() { this.dispatch("click", {}); }
  focus() { this.focused = true; }
  remove() { this.removed = true; }
}

function mockDoc() {
  const classes = new Set();
  const attrs = new Map();
  const metaAttrs = new Map();
  const styleProps = new Map();
  const root = {
    dataset: {},
    classList: {
      toggle(cls, force) { if (force) classes.add(cls); else classes.delete(cls); return classes.has(cls); },
      contains(cls) { return classes.has(cls); },
    },
    setAttribute(k, v) { attrs.set(k, v); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    style: {
      setProperty(k, v) { styleProps.set(k, v); },
      colorScheme: "",
    },
  };
  const docListeners = new Map();
  return {
    createElement: (tag) => new MockEl(tag),
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn); },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    dispatch(type, ev = {}) { for (const fn of [...(docListeners.get(type) ?? [])]) fn(ev); },
    _docListeners: docListeners,
    documentElement: root,
    querySelector(sel) {
      if (sel === 'meta[name="theme-color"]') {
        return { setAttribute: (k, v) => metaAttrs.set(k, v), getAttribute: (k) => metaAttrs.get(k) ?? null };
      }
      return null;
    },
    _classes: classes, _attrs: attrs, _metaAttrs: metaAttrs, _styleProps: styleProps, _root: root,
  };
}

function mockStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(String(k)),
    _map: map,
  };
}

function harness({ systemDark = false } = {}) {
  const doc = mockDoc();
  const storage = mockStorage();
  const store = createAppStore({
    doc,
    themeStorage: storage,
    matchMedia: () => ({
      matches: systemDark,
      addEventListener() {}, removeEventListener() {},
    }),
  });
  return { doc, storage, store };
}

test("login theme picker: corner button expands menu with 5 options in canonical order", () => {
  assert.deepEqual(THEME_OPTIONS.map((o) => o.mode), ["system", "light", "rose", "dark", "jade"]);
  assert.deepEqual(THEME_OPTIONS.map((o) => o.label), ["System", "Light", "Rose Blush", "Dark", "Jade Ink"]);
  assert.deepEqual(THEME_OPTIONS.map((o) => o.shortLabel), ["System", "Light", "Rose", "Dark", "Jade"]);
  assert.deepEqual(THEME_OPTIONS.map((o) => o.icon), ["monitor", "sun", "flower", "moon", "leaf"]);

  const { doc, store } = harness();
  const picker = createLoginThemePicker({ doc, store });
  assert.equal(picker.element.className, "gem-login-theme");
  assert.equal(picker.trigger.className, "gem-login-theme-trigger");
  assert.equal(picker.trigger.getAttribute("aria-expanded"), "false");
  assert.equal(picker.menu.hidden, true);
  assert.equal(picker.menu.getAttribute("role"), "radiogroup");
  const btns = picker.buttons;
  assert.equal(picker.menu.children.length, 5);
  // Click trigger expands, click again collapses.
  picker.trigger.click();
  assert.equal(picker.menu.hidden, false);
  assert.equal(picker.trigger.getAttribute("aria-expanded"), "true");
  picker.trigger.click();
  assert.equal(picker.menu.hidden, true);
  // Outside pointerdown closes an open menu.
  picker.trigger.click();
  doc.dispatch("pointerdown", { target: new MockEl("div") });
  assert.equal(picker.menu.hidden, true);
  assert.equal(btns.length, 5);
  for (const [i, opt] of THEME_OPTIONS.entries()) {
    assert.equal(btns[i].dataset.themeMode, opt.mode);
    assert.equal(btns[i].getAttribute("role"), "radio");
    assert.equal(btns[i].getAttribute("aria-label"), opt.label);
    assert.equal(btns[i].children[1].textContent, opt.label);
    assert.ok(btns[i].children[0].innerHTML.includes("<svg"), `${opt.mode} icon svg`);
  }
  // Default system is checked and the sole tab stop.
  assert.equal(btns[0].getAttribute("aria-checked"), "true");
  assert.equal(btns[0].tabIndex, 0);
  assert.ok(btns.slice(1).every((b) => b.getAttribute("aria-checked") === "false" && b.tabIndex === -1));
  picker.destroy();
  store.destroy();
});

test("clicking each option updates store, storage, html attrs, boot-bg, colorScheme, meta", () => {
  const { doc, storage, store } = harness();
  const picker = createLoginThemePicker({ doc, store });
  const expect = {
    light: { dark: false, skin: "default", color: "#f8f9fb", scheme: "light" },
    rose: { dark: false, skin: "rose", color: "#fdf0f3", scheme: "light" },
    dark: { dark: true, skin: "default", color: "#0e0f13", scheme: "dark" },
    jade: { dark: true, skin: "jade", color: "#071410", scheme: "dark" },
    system: { dark: false, skin: "default", color: "#f8f9fb", scheme: "light" },
  };
  for (const btn of picker.buttons) {
    const mode = btn.dataset.themeMode;
    btn.click();
    const e = expect[mode];
    assert.equal(store.getState().themeMode, mode);
    assert.equal(storage._map.get(THEME_STORAGE_KEY), mode);
    assert.equal(doc._classes.has("dark"), e.dark, `${mode} html.dark`);
    assert.equal(doc._attrs.get("data-theme-mode"), mode);
    assert.equal(doc._attrs.get("data-skin"), e.skin);
    assert.equal(doc._styleProps.get("--boot-bg"), e.color);
    assert.equal(doc._root.style.colorScheme, e.scheme);
    assert.equal(doc._metaAttrs.get("content"), e.color);
    assert.equal(btn.getAttribute("aria-checked"), "true");
    assert.equal(btn.classList.contains("is-active"), true);
    assert.equal(btn.tabIndex, 0);
    assert.equal(picker.menu.hidden, true, "selecting closes menu");
    assert.equal(picker.trigger.getAttribute("aria-label"), `Theme: ${btn.getAttribute("aria-label")}`);
  }
  picker.destroy();
  store.destroy();
});

test("keyboard arrows/Home/End move selection and focus (roving tabindex)", () => {
  const { doc, store } = harness();
  const picker = createLoginThemePicker({ doc, store });
  picker.trigger.click();
  const bar = picker.menu;
  const key = (k) => bar.dispatch("keydown", { key: k, preventDefault() {} });

  key("ArrowRight");
  assert.equal(store.getState().themeMode, "light");
  assert.equal(picker.buttons[1].focused, true);
  key("ArrowRight"); key("ArrowRight"); key("ArrowRight");
  assert.equal(store.getState().themeMode, "jade");
  key("ArrowRight"); // wraps
  assert.equal(store.getState().themeMode, "system");
  key("ArrowLeft"); // wraps back
  assert.equal(store.getState().themeMode, "jade");
  key("Home");
  assert.equal(store.getState().themeMode, "system");
  key("End");
  assert.equal(store.getState().themeMode, "jade");
  assert.equal(picker.buttons[4].focused, true);
  assert.equal(picker.buttons[4].tabIndex, 0);
  assert.ok(picker.buttons.slice(0, 4).every((b) => b.tabIndex === -1));
  assert.equal(picker.menu.hidden, false, "arrow preview keeps menu open");
  key("Escape");
  assert.equal(picker.menu.hidden, true);
  assert.equal(picker.trigger.focused, true);
  picker.destroy();
  store.destroy();
});

test("destroy unsubscribes: later store changes do not touch picker", () => {
  const { doc, store } = harness();
  const picker = createLoginThemePicker({ doc, store });
  picker.destroy();
  assert.equal(picker.element.removed, true);
  store.setThemeMode("jade");
  // Picker still shows system checked (no leaked subscription).
  assert.equal(picker.buttons[0].getAttribute("aria-checked"), "true");
  assert.equal(picker.buttons[4].getAttribute("aria-checked"), "false");
  picker.destroy(); // idempotent
  store.destroy();
});

test("syncThemeFromStorage adopts cross-tab write without re-writing storage", () => {
  const { doc, storage, store } = harness();
  const picker = createLoginThemePicker({ doc, store });
  let writes = 0;
  const origSet = storage.setItem;
  storage.setItem = (k, v) => { writes += 1; origSet(k, v); };

  // Simulate other tab: direct map write, then storage-event handler path.
  storage._map.set(THEME_STORAGE_KEY, "rose");
  store.syncThemeFromStorage();
  assert.equal(store.getState().themeMode, "rose");
  assert.equal(doc._attrs.get("data-skin"), "rose");
  assert.equal(picker.buttons[2].getAttribute("aria-checked"), "true");
  assert.equal(writes, 0, "sync must not re-write storage");

  storage._map.set(THEME_STORAGE_KEY, "ink"); // legacy migrates
  store.syncThemeFromStorage();
  assert.equal(store.getState().themeMode, "jade");
  picker.destroy();
  store.destroy();
});

test("index.html FOUC: colorScheme + inline html,body boot-bg style before </head>", () => {
  const html = fs.readFileSync(path.join(WEB_ROOT, "index.html"), "utf8");
  assert.match(html, /gemRoot\.style\.colorScheme = gemResolved;/);
  assert.ok(html.includes("<style>html,body{margin:0;background:var(--boot-bg,#f8f9fb)}</style>"));
  assert.ok(html.indexOf("colorScheme") < html.indexOf("</head>"));
  assert.ok(html.indexOf("html,body{margin:0") < html.indexOf("</head>"));
  assert.ok(html.indexOf("html,body{margin:0") < html.indexOf("/src/main.js"));
});

test("login picker CSS: card-corner button + expanding menu, no top pill", () => {
  const styles = fs.readFileSync(path.join(WEB_ROOT, "src/styles.css"), "utf8");
  assert.match(styles, /\.gem-login-theme \{[^}]*position: absolute;[^}]*top: 14px;[^}]*right: 14px;/s);
  assert.match(styles, /\.gem-login-theme-trigger \{[^}]*width: 34px;[^}]*height: 34px;[^}]*border-radius: 9999px;/s);
  assert.match(styles, /\.gem-login-theme-menu \{[^}]*position: absolute;[^}]*top: calc\(100% \+ 8px\);[^}]*right: 0;/s);
  assert.ok(!styles.includes("gem-login-theme-bar"), "old top pill removed");
  const beautify = fs.readFileSync(path.join(WEB_ROOT, "src/styles/beautify.css"), "utf8");
  assert.match(beautify, /\.gem-login-theme-menu \{\s*background: var\(--menu-bg-glass\);/);
  assert.ok(!beautify.includes("gem-login-theme-bar"));
  assert.match(beautify, /html\[data-skin="rose"\] \.lm-glow \{[^}]*--lm-glow-base: rgba\(255, 135, 175, 0\.56\)/s);
  assert.match(beautify, /html\.dark\[data-skin="jade"\] \.lm-glow \{[^}]*--lm-glow-base: rgba\(32, 201, 151, 0\.24\)/s);
  const main = fs.readFileSync(path.join(WEB_ROOT, "src/main.js"), "utf8");
  assert.match(main, /createLoginThemePicker\(\{ doc: document, store: appStore \}\)/);
  assert.match(main, /card\.appendChild\(themePicker\.element\)/);
  assert.ok(!main.includes("shell.appendChild(themePicker.element)"));
  assert.match(main, /ev\?\.key === THEME_STORAGE_KEY/);
});
