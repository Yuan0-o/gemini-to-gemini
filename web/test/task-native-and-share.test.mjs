import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAppStore, effectiveTierFromState } from "../src/core/app-store.js";
import { createApiClient } from "../src/core/api-client.js";
import { createTaskPanel } from "../src/features/task-panel.js";
import { createTurnRenderer } from "../src/render/turn-renderer.js";
import { createOverlayManager } from "../src/core/overlay-manager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAIN_JS_PATH = path.resolve(__dirname, "../src/main.js");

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
    this.parentNode = null;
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
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  dispatch(type, ev = {}) {
    for (const fn of this.listeners[type] || []) fn({ preventDefault() {}, stopPropagation() {}, ...ev });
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
  querySelector(sel) {
    const clsMatch = sel.match(/^\.([a-zA-Z0-9_-]+)$/);
    if (clsMatch) return this.find((el) => el.classList.contains(clsMatch[1]));
    const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      return this.find((el) =>
        attrMatch[2] !== undefined
          ? el.getAttribute(attrMatch[1]) === attrMatch[2]
          : el.getAttribute(attrMatch[1]) !== null,
      );
    }
    return null;
  }
}

function fakeDoc() {
  const body = new FakeEl("body");
  return {
    createElement: (tag) => new FakeEl(tag),
    body,
    addEventListener() {},
    removeEventListener() {},
  };
}

// ============================================================================
// PART A: handleChatSubmit mode preservation, boot model, task meta & watch
// ============================================================================

test("main.js handleChatSubmit preserves payload.mode task, coerces task model, sets optimistic thinking & task meta", () => {
  const src = fs.readFileSync(MAIN_JS_PATH, "utf8");
  const idx = src.indexOf("async function handleChatSubmit(payload)");
  assert.ok(idx > 0, "handleChatSubmit should exist in main.js");
  const submitBlock = src.slice(idx, idx + 4500);

  // Must NOT clobber payload.mode to hardcoded "chat"
  assert.doesNotMatch(submitBlock, /\.\.\.payload,\s*\n\s*mode:\s*"chat"/);
  assert.match(submitBlock, /const resolvedMode\s*=\s*payload\.useStudioImageEndpoint\s*\?\s*"chat"\s*:\s*\(payload\.mode\s*===\s*"task"\s*\?\s*"task"\s*:\s*"chat"\)/);
  assert.match(submitBlock, /coerceTaskModel\(payload\.model,\s*submitTier\)/);
  assert.match(submitBlock, /mode:\s*resolvedMode/);
  assert.match(submitBlock, /const isTaskSubmit\s*=\s*resolvedMode\s*===\s*"task"/);
  assert.match(submitBlock, /planStatusText:\s*activeConvTaskMeta\?\.planStatusText\s*\|\|\s*"Getting started"/);
  assert.match(submitBlock, /title:\s*"Thinking it through\.\.\."/);

  // getModels() boot must not reset Task mode to auto
  assert.match(src, /if\s*\(stNow\.mode\s*===\s*"task"\)/);
  // Task panel handback wires onRelease & onClose to attachToWatchStream / api.watchConversation
  assert.match(src, /onRelease:\s*\(\{\s*cid:\s*targetCid,\s*reason,\s*response\s*\}\s*=\s*\{\}\)\s*=>/);
  assert.match(src, /response\?\.watchRequestId[\s\S]{0,120}attachToWatchStream\(clean,\s*response\.watchRequestId\)/);
  assert.match(src, /api\s*\.watchConversation\(clean\)/);
});

// ============================================================================
// PART A: app-store setSlotStatus must not flip Task -> Chat on stale flag
// ============================================================================

test("app-store setSlotStatus: stale taskModeAvailable:false on Pro/Ultra never flips Task to Chat", () => {
  const store = createAppStore({
    doc: null,
    win: null,
    themeStorage: memoryStorage(),
    initialState: {
      user: { id: "u1", role: "user" },
      model: "neon",
      mode: "task",
      slotStatus: { accountTier: "pro", taskModeAvailable: true },
    },
  });

  // Stale taskModeAvailable:false on Pro must keep mode === "task"
  store.setSlotStatus({ accountTier: "pro", taskModeAvailable: false });
  assert.equal(store.getState().mode, "task");

  // Stale taskModeAvailable:false on Ultra must keep mode === "task"
  store.setSlotStatus({ googleTier: "Ultra", health: { taskModeAvailable: false } });
  assert.equal(store.getState().mode, "task");

  // Conclusive Free tier with taskModeAvailable:false flips new conv to chat
  store.setSlotStatus({ accountTier: "free", taskModeAvailable: false });
  assert.equal(store.getState().mode, "chat");

  // Conclusive Plus tier with taskModeAvailable:false flips new conv to chat
  store.setMode("task");
  store.setSlotStatus({ accountTier: "plus", taskModeAvailable: false });
  assert.equal(store.getState().mode, "chat");

  // Policy disabled flips even on Pro
  store.setSlotStatus({ accountTier: "pro", taskModeAvailable: true, taskModePolicy: "auto" });
  store.setMode("task");
  assert.equal(store.getState().mode, "task");
  store.setSlotStatus({ accountTier: "pro", taskModeAvailable: true, taskModePolicy: "disabled" });
  assert.equal(store.getState().mode, "chat");

  // Policy admin_only flips non-admin to chat, but keeps task for admin
  store.setSlotStatus({ accountTier: "pro", taskModeAvailable: true, taskModePolicy: "auto" });
  store.setMode("task");
  store.setSlotStatus({ accountTier: "pro", taskModeAvailable: true, taskModePolicy: "admin_only" });
  assert.equal(store.getState().mode, "chat");

  const adminStore = createAppStore({
    doc: null,
    win: null,
    themeStorage: memoryStorage(),
    initialState: {
      user: { id: "a1", role: "admin" },
      model: "neon",
      mode: "task",
      slotStatus: { accountTier: "pro", taskModeAvailable: true, taskModePolicy: "admin_only" },
    },
  });
  adminStore.setSlotStatus({ accountTier: "pro", taskModeAvailable: false, taskModePolicy: "admin_only" });
  assert.equal(adminStore.getState().mode, "task");

  // Policy dedicated_only on shared slot flips non-admin to chat, keeps task for admin
  store.setSlotStatus({ accountTier: "pro", taskModeAvailable: true, taskModePolicy: "auto", isSharedSlot: true });
  store.setMode("task");
  store.setSlotStatus({ accountTier: "pro", taskModeAvailable: true, taskModePolicy: "dedicated_only", isSharedSlot: true });
  assert.equal(store.getState().mode, "chat");
  adminStore.setSlotStatus({ accountTier: "pro", taskModeAvailable: true, taskModePolicy: "dedicated_only", isSharedSlot: true });
  assert.equal(adminStore.getState().mode, "task");

  // Policy enabled exempts stale taskModeNegative & free tier from resetting task -> chat
  store.setSlotStatus({ accountTier: "free", taskModePolicy: "enabled", taskModeAvailable: false, taskModeNegative: true });
  store.setMode("task");
  store.setSlotStatus({ accountTier: "free", taskModePolicy: "enabled", taskModeAvailable: false, taskModeNegative: true });
  assert.equal(store.getState().mode, "task");

  store.destroy();
  adminStore.destroy();
});

// ============================================================================
// PART A: api-client confirmTurnAction resumable + watchConversation + task-panel
// ============================================================================

test("api-client: confirmTurnAction uses resumable streamJobs URL & watchConversation POSTs /watch", async () => {
  const calls = [];
  const api = createApiClient({
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ ok: true, watchRequestId: "watch_123", isUpstreamGenerating: true }),
        text: async () => JSON.stringify({ ok: true, watchRequestId: "watch_123", isUpstreamGenerating: true }),
      };
    },
  });

  const w = await api.watchConversation("cid_abc");
  assert.equal(w.watchRequestId, "watch_123");
  assert.ok(calls[0].url.endsWith("/api/gemini/conversations/cid_abc/watch"));
  assert.equal(calls[0].init.method, "POST");

  // Source check confirmTurnAction passes resumeGetUrlBuilder identically to interactive-action
  const apiSrc = fs.readFileSync(path.resolve(__dirname, "../src/core/api-client.js"), "utf8");
  const cIdx = apiSrc.indexOf("const confirmTurnAction =");
  const cSlice = apiSrc.slice(cIdx, cIdx + 800);
  assert.match(cSlice, /resumeGetUrlBuilder:\s*\(afterSeq\)\s*=>/);
  assert.match(cSlice, /\/api\/gemini\/chat\/stream\/\$\{encodeURIComponent\(resolvedReqId\)\}\?afterSeq=/);
});

test("task-panel: onRelease receives watchRequestId and onClose reports wasGenerating", async () => {
  const doc = fakeDoc();
  const store = createAppStore({
    doc: null,
    win: null,
    themeStorage: memoryStorage(),
    initialState: { user: { id: "u1", role: "user" }, cid: "cid-task-watch" },
  });
  let streamOpts = null;
  const releasedEvents = [];
  const closedEvents = [];
  const api = {
    openTaskStream: (_cid, opts) => {
      streamOpts = opts;
      return { abort() {}, done: Promise.resolve() };
    },
    takeoverTask: async () => ({ ok: true, takeoverActive: true }),
    releaseTask: async () => ({ ok: true, watchRequestId: "watch_resumed_1" }),
    sendTaskInput: async () => ({ ok: true }),
  };
  const overlays = { register() {}, unregister() {} };
  const panel = createTaskPanel({
    store,
    api,
    overlays,
    doc,
    win: null,
    onRelease: (ev) => releasedEvents.push(ev),
    onClose: (ev) => closedEvents.push(ev),
  });
  panel.mount(new FakeEl("div"));
  panel.open("cid-task-watch", { canTakeover: true });

  streamOpts.onEvent({
    event: "frame",
    data: {
      cid: "cid-task-watch",
      image: "data:image/jpeg;base64,a",
      canTakeover: true,
      takeoverMine: false,
      isUpstreamGenerating: true,
    },
  });

  await panel.takeOver();
  await panel.releaseControl("user");
  assert.equal(releasedEvents.length, 1);
  assert.equal(releasedEvents[0].cid, "cid-task-watch");
  assert.equal(releasedEvents[0].response.watchRequestId, "watch_resumed_1");

  panel.close({ reason: "user" });
  assert.equal(closedEvents.length, 1);
  assert.equal(closedEvents[0].wasGenerating, true);
  assert.equal(closedEvents[0].cid, "cid-task-watch");

  panel.destroy();
  store.destroy();
});

// ============================================================================
// PART B: frontend share modal loading state, copyable URL, server error toast
// ============================================================================

test("turn-renderer executeShare: loading state, copyable URL button, and server error message toast", async () => {
  const doc = fakeDoc();
  const overlays = createOverlayManager({ doc, win: null });
  const copied = [];
  let resolvePendingShare = null;
  let shareCallCount = 0;

  const api = {
    shareConversation: async (_cid, { mode }) => {
      shareCallCount += 1;
      if (shareCallCount === 1) {
        return await new Promise((resolve) => {
          resolvePendingShare = () =>
            resolve({ ok: true, mode, url: "https://g.co/gemini/share/public999" });
        });
      }
      const err = new Error("Clicked Share upstream, but the share dialog did not open");
      err.userMessage = "Clicked Share upstream, but the share dialog did not open";
      throw err;
    },
  };

  const renderer = createTurnRenderer({
    doc,
    win: null,
    api,
    overlays,
    copyToClipboard: async (txt) => {
      copied.push(txt);
    },
  });
  const host = new FakeEl("div");
  renderer.mount(host);
  renderer.setConversation({
    cid: "cid-share-ui",
    turns: [
      { turnIndex: 0, role: "user", markdown: "hi" },
      { turnIndex: 1, role: "model", markdown: "hello", turnActions: { canShare: true } },
    ],
  });

  assert.equal(renderer.openShareModal(1), true);
  const resultEl = doc.body.querySelector(".gem-share-result");
  assert.ok(resultEl, "share result element should exist");

  // Trigger public share -> verify loading state while in flight
  const sharePromise = renderer.executeShare("upstream_public");
  assert.equal(resultEl.hidden, false);
  assert.equal(resultEl.classList.contains("is-loading"), true);
  assert.match(resultEl.textContent, /Generating public share link/i);

  // Resolve -> verify copyable URL and manual Copy button in modal
  resolvePendingShare();
  const res1 = await sharePromise;
  assert.equal(res1.ok, true);
  assert.equal(res1.url, "https://g.co/gemini/share/public999");
  assert.equal(resultEl.classList.contains("is-ready"), true);
  assert.match(resultEl.textContent, /https:\/\/g\.co\/gemini\/share\/public999/);
  const copyBtn = resultEl.querySelector('[data-share-copy="1"]');
  assert.ok(copyBtn, "copy button should render next to returned URL");
  copyBtn.dispatch("click");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(copied.length, 2, "initial auto-copy + explicit Copy button click");
  assert.equal(copied[1], "https://g.co/gemini/share/public999");

  // Next share fails -> error toast carries exact server message (not generic rollback)
  const res2 = await renderer.executeShare("upstream_public");
  assert.equal(res2.ok, false);
  assert.equal(res2.rolledBack, true);
  const toasts = overlays.getActiveToasts();
  assert.ok(
    toasts.some((t) => t.message.includes("Clicked Share upstream, but the share dialog did not open")),
    `Expected server error message in toast, got: ${JSON.stringify(toasts.map((t) => t.message))}`,
  );

  renderer.destroy();
  overlays.destroy();
});

test("tier + Task metadata merge across partial same-slot updates + separate chat/task models + picker quota endpoint wiring", async () => {
  const storage = memoryStorage();
  const store = createAppStore({ doc: null, win: null, themeStorage: storage, initialState: { user: { id: "u1", username: "ZZY", role: "user" } } });
  store.setSlotStatus({
    slotId: "s1",
    accountTier: "pro",
    taskModePolicy: "enabled",
    taskTakeoverPolicy: "admin_only",
    taskModeAvailable: true,
    taskTakeoverAvailable: false,
    isSharedSlot: true,
  });
  // Partial same-slot update (like admin-console login sync) preserves tier & Task metadata
  store.setSlotStatus({ slotId: "s1", ready: true, online: true });
  assert.equal(store.getState().slotStatus.accountTier, "pro", "tier survives partial status refresh");
  assert.equal(store.getState().slotStatus.taskModePolicy, "enabled", "taskModePolicy survives partial status refresh");
  assert.equal(store.getState().slotStatus.taskTakeoverPolicy, "admin_only", "taskTakeoverPolicy survives partial status refresh");
  assert.equal(store.getState().slotStatus.taskModeAvailable, true, "taskModeAvailable survives partial status refresh");
  assert.equal(store.getState().slotStatus.taskTakeoverAvailable, false, "taskTakeoverAvailable survives partial status refresh");
  assert.equal(store.getState().slotStatus.isSharedSlot, true, "isSharedSlot survives partial status refresh");

  // Switching to a different slot must NOT inherit previous slot's tier or Task policy/availability
  store.setSlotStatus({ slotId: "s2", ready: true });
  assert.equal(store.getState().slotStatus.accountTier, undefined);
  assert.equal(store.getState().slotStatus.taskModePolicy, undefined);
  assert.equal(store.getState().slotStatus.taskModeAvailable, undefined);

  store.setSlotStatus({ slotId: "s1", accountTier: "pro", taskModeAvailable: true });
  store.setModel("helium");
  store.setMode("task");
  assert.equal(store.getState().model, "helium", "task restores its own/coerced model");
  store.setModel("neon");
  store.setMode("chat");
  assert.equal(store.getState().model, "helium", "chat model not overwritten by task Neon");
  store.setMode("task");
  assert.equal(store.getState().model, "neon", "task model remembered separately");

  const mainJs = fs.readFileSync(MAIN_JS_PATH, "utf8");
  assert.match(mainJs, /getSlotQuotas/, "picker fetches quota for all slots on login");
  // Client-side error handler must NOT set taskModeNegative on zero_state_no_task_toggle or when policy === enabled
  assert.doesNotMatch(mainJs, /errReasonLower === "zero_state_no_task_toggle"/);
  assert.match(mainJs, /errReasonLower === "task_toggle_chat_only"[\s\S]{0,80}curSlotPolicy !== "enabled"/);
  const calls = [];
  const api = createApiClient({ fetchImpl: async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, headers: { get: () => "application/json" },
      json: async () => ({ ok: true }), text: async () => '{"ok":true}' };
  } });
  await api.getSlotQuotas();
  assert.match(calls[0], /\/api\/auth\/slots\/quota/);
});

test("main.js openConversation & boot wiring: authoritative Task reconciliation, originSlotId/accountTier, share reset, mobile static caret", () => {
  const src = fs.readFileSync(MAIN_JS_PATH, "utf8");
  assert.match(src, /onSelectConversation:[\s\S]{0,220}openConversation\(targetCid,\s*\{\s*sidebarItem:\s*item,\s*shareToken:\s*""\s*\}\)/);
  assert.match(src, /function resetToNewChat[\s\S]{0,120}activeShareToken\s*=\s*""/);
  assert.match(src, /const isAuthoritativeTask\s*=\s*Boolean\(/);
  assert.match(src, /appStore\.applyConversationContext\?\.\(\{[\s\S]{0,260}accountTier:\s*data\?\.accountTier/);
  assert.match(src, /persistCidPrefs:\s*!data\?\.readOnlyShared/);
  assert.match(src, /detectedMode\s*!==\s*"task"\s*&&\s*hasGeneratedImages/);
  assert.match(src, /mobileModelCaretSpan\.hidden\s*=\s*!modelMenuUseful/);
  assert.match(src, /const effectiveTier\s*=\s*tierFromComposerState\(stNow\)\s*\|\|\s*accountTier/);
});

test("setSlotStatus missing slotId/signed-out guards + same-slot vs cross-slot effectiveTierFromState", () => {
  const storage = memoryStorage();
  const store = createAppStore({
    doc: null,
    win: null,
    themeStorage: storage,
    initialState: {
      user: { id: "u1", username: "alice", role: "user", slotId: "s1" },
      activeSlotTarget: "local:s1",
    },
  });

  // Missing slotId when activeSlotTarget changed to local:s2 must NOT inherit s1's pro tier
  store.setSlotStatus({ slotId: "s1", accountTier: "pro", googleSignedIn: true });
  assert.equal(store.getState().slotStatus.accountTier, "pro");
  store.setSlotSelectionState({ activeSlotTarget: "local:s2" });
  store.setSlotStatus({ googleSignedIn: true, online: true });
  assert.equal(store.getState().slotStatus.accountTier, undefined);

  // Signed-out status must NOT carry over previous pro tier on the same slot
  store.setSlotSelectionState({ activeSlotTarget: "local:s1" });
  store.setSlotStatus({ slotId: "s1", accountTier: "pro", googleSignedIn: true });
  store.setSlotStatus({ slotId: "s1", googleSignedIn: false });
  assert.equal(store.getState().slotStatus.accountTier, undefined);

  // Same-slot open conversation updates effectiveTierFromState when setSlotStatus / setModels lands
  store.setSlotStatus({ slotId: "s1", accountTier: "plus", googleSignedIn: true });
  store.setActiveConversation("c_same");
  store.applyConversationContext({ cid: "c_same", originSlotId: "s1", accountTier: "plus" });
  assert.equal(effectiveTierFromState(store.getState()), "plus");
  store.setSlotStatus({ slotId: "s1", accountTier: "pro", googleSignedIn: true });
  assert.equal(effectiveTierFromState(store.getState()), "pro");
  assert.equal(store.getState().activeConvSlotTier, "pro");

  store.setSlotStatus({ slotId: "s1", accountTier: "plus", googleSignedIn: true });
  store.setActiveConversation("c_same2");
  store.applyConversationContext({ cid: "c_same2", originSlotId: "s1", accountTier: "plus" });
  store.setModels([{ id: "auto" }, { id: "helium" }, { id: "neon" }], "pro");
  assert.equal(effectiveTierFromState(store.getState()), "pro");
  assert.equal(store.getState().activeConvSlotTier, "pro");
  assert.equal(store.getState().slotStatus.googleTier, "Pro");

  // Cross-slot conversation preserves its origin Ultra tier when active slot s1 updates to Pro
  store.setActiveConversation("c_cross");
  store.applyConversationContext({ cid: "c_cross", originSlotId: "s2", accountTier: "ultra" });
  store.setSlotStatus({ slotId: "s1", accountTier: "pro", googleSignedIn: true });
  assert.equal(effectiveTierFromState(store.getState()), "ultra");
});
