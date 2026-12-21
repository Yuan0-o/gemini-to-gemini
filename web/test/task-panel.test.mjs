import test from "node:test";
import assert from "node:assert/strict";

import { CHAT_MODES, createAppStore } from "../src/core/app-store.js";
import { createApiClient } from "../src/core/api-client.js";
import { coerceTaskModel } from "../src/core/model-tier.js";
import { resolveAvailableModels } from "../src/features/composer.js";
import { createTaskPanel, proportionalPoint } from "../src/features/task-panel.js";

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this._text = "";
    this._html = "";
    this._classes = new Set();
    const self = this;
    this.classList = {
      add: (...c) => c.forEach((x) => self._classes.add(x)),
      remove: (...c) => c.forEach((x) => self._classes.delete(x)),
      toggle: (c, force) => {
        if (force === undefined ? !self._classes.has(c) : force) self._classes.add(c);
        else self._classes.delete(c);
      },
      contains: (c) => self._classes.has(c),
    };
  }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this._classes].join(" "); }
  set textContent(v) { this._text = String(v ?? ""); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  set innerHTML(v) { this._html = String(v ?? ""); if (!v) this.children = []; }
  get innerHTML() { return this._html; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  appendChild(child) { this.children.push(child); return child; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  dispatch(type, ev = {}) {
    for (const fn of this.listeners[type] || []) fn({ preventDefault() {}, ...ev });
  }
  focus() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600 }; }
  find(pred) {
    if (pred(this)) return this;
    for (const c of this.children) {
      const hit = c.find?.(pred);
      if (hit) return hit;
    }
    return null;
  }
}

function fakeDoc() {
  return { createElement: (tag) => new FakeEl(tag), body: new FakeEl("body") };
}

test("store: task mode preserved, Auto coerced, media tools cleared, panel state", () => {
  assert.deepEqual([...CHAT_MODES], ["chat", "task"]);
  const store = createAppStore({
    doc: null,
    win: null,
    themeStorage: memoryStorage(),
    initialState: {
      user: { id: "u1", role: "user" },
      model: "auto",
      slotStatus: { accountTier: "pro", taskModeAvailable: true, taskTakeoverAvailable: false },
    },
  });
  store.setTools(["image_gen"]);
  store.setMode("task");
  assert.equal(store.getState().mode, "task");
  assert.equal(store.getState().model, "neon", "Auto -> Neon on Pro");
  assert.deepEqual(store.getState().tools, [], "media tool cleared in Task");
  store.setTaskPanelState({ open: true, cid: "c1", readOnly: true });
  assert.equal(store.getState().taskPanelState.open, true);
  assert.equal(store.getState().activePanel, "task");
  store.setActiveConversation("c2");
  assert.equal(store.getState().taskPanelState.open, false, "panel resets on conversation switch");
  store.destroy();
});

test("composer models: task excludes Auto, chat keeps Auto", () => {
  assert.deepEqual(resolveAvailableModels([], "task", "pro").map((m) => m.id), ["helium", "neon"]);
  assert.deepEqual(resolveAvailableModels([], "task", "ultra").map((m) => m.id), ["helium", "neon", "carbon"]);
  assert.deepEqual(resolveAvailableModels([], "chat", "pro").map((m) => m.id), ["auto", "helium", "neon"]);
  assert.equal(coerceTaskModel("auto", "free"), null);
});

test("api-client: task endpoints + beacon release payload", async () => {
  const calls = [];
  const beacons = [];
  const api = createApiClient({
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ ok: true }),
      };
    },
    sendBeaconImpl: (url, payload) => {
      beacons.push({ url: String(url), payload });
      return true;
    },
  });
  await api.takeoverTask("cid 1");
  await api.sendTaskInput("cid1", { type: "click", x: 0.5, y: 0.5 });
  await api.releaseTask("cid1", { reason: "user" });
  assert.ok(calls[0].url.endsWith("/api/gemini/task/takeover"));
  assert.deepEqual(JSON.parse(calls[0].init.body), { cid: "cid 1" });
  assert.ok(calls[1].url.endsWith("/api/gemini/task/input"));
  assert.deepEqual(JSON.parse(calls[1].init.body), { cid: "cid1", input: { type: "click", x: 0.5, y: 0.5 } });
  assert.ok(calls[2].url.endsWith("/api/gemini/task/release"));

  const out = await api.releaseTask("cid1", { reason: "pagehide", useBeacon: true });
  assert.equal(out.beacon, true);
  assert.equal(beacons.length, 1);
  assert.ok(beacons[0].url.endsWith("/api/gemini/task/release"));
  const text = typeof beacons[0].payload === "string"
    ? beacons[0].payload
    : await beacons[0].payload.text();
  assert.deepEqual(JSON.parse(text), { cid: "cid1", reason: "pagehide" });
  if (typeof beacons[0].payload !== "string") {
    assert.equal(beacons[0].payload.type, "text/plain");
  }
});

test("task panel: view-only vs takeover, input guard, auto-release on close", async () => {
  assert.deepEqual(
    proportionalPoint({ clientX: 400, clientY: 300 }, { left: 0, top: 0, width: 800, height: 600 }),
    { x: 0.5, y: 0.5 },
  );
  const doc = fakeDoc();
  const store = createAppStore({
    doc: null, win: null, themeStorage: memoryStorage(),
    initialState: { user: { id: "u1", role: "user" }, cid: "cid1" },
  });
  const sent = [];
  const released = [];
  let streamOpts = null;
  const api = {
    openTaskStream: (cid, opts) => {
      streamOpts = opts;
      return { abort() {}, done: Promise.resolve() };
    },
    takeoverTask: async () => ({ ok: true, takeoverActive: true }),
    releaseTask: async (cid, opts) => { released.push({ cid, opts }); return { ok: true }; },
    sendTaskInput: async (cid, input) => { sent.push({ cid, input }); return { ok: true }; },
  };
  const overlays = { register() {}, unregister() {} };
  const panel = createTaskPanel({ store, api, overlays, doc, win: null });
  const container = new FakeEl("div");
  panel.mount(container);

  // View-only: no takeover grant.
  panel.open("cid1", { canTakeover: false });
  assert.equal(panel.getState().open, true);
  assert.equal(panel.getState().readOnly, true);
  const controlBtn = container.find((el) => el.attrs["data-task-action"] === "takeover");
  assert.equal(controlBtn.textContent, "View only");
  assert.equal(controlBtn.disabled, true);
  const viewport = container.find((el) => el.classList.contains("gem-task-viewport"));
  viewport.dispatch("pointerdown", { clientX: 400, clientY: 300, button: 0 });
  assert.equal(sent.length, 0, "no input while view-only");

  // Frame updates status; takeover grant arrives via stream.
  streamOpts.onEvent({
    event: "frame",
    data: { cid: "cid1", image: "data:image/jpeg;base64,x", canTakeover: true, takeoverMine: false, isUpstreamGenerating: true },
  });
  assert.equal(controlBtn.textContent, "Take over");
  controlBtn.dispatch("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(panel.getState().takeoverActive, true);
  assert.equal(controlBtn.textContent, "Return control");

  viewport.dispatch("pointerdown", { clientX: 400, clientY: 300, button: 0 });
  viewport.dispatch("keydown", { key: "a" });
  viewport.dispatch("keydown", { key: "F12" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 2, "pointer + key forwarded, F12 not");
  assert.deepEqual(sent[0].input, { type: "mousedown", x: 0.5, y: 0.5, button: "left" });

  panel.close({ reason: "user" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(panel.isOpen(), false);
  assert.equal(released.length, 1, "close auto-releases");
  assert.equal(store.getState().taskPanelState.open, false);
  panel.destroy();
  store.destroy();
});
