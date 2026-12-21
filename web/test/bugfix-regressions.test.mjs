import test from "node:test";
import assert from "node:assert/strict";

import { createAppStore, composerPrefsStorageKeyForUser } from "../src/core/app-store.js";
import { createDraftStore } from "../src/core/draft-store.js";
import { createOverlayManager } from "../src/core/overlay-manager.js";
import { createApiClient, translateError } from "../src/core/api-client.js";
import { createComposer } from "../src/features/composer.js";
import { createSidebar } from "../src/features/sidebar.js";
import { createSecondaryViews } from "../src/features/secondary-views.js";
import { createTurnRenderer } from "../src/render/turn-renderer.js";
import { bindMarkdownInteractions } from "../src/render/markdown-katex.js";
import {
  normalizeActionConfirmation,
  normalizeInteractiveCardsList,
  createInteractiveCardsStrip,
} from "../src/render/rich-cards.js";

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return [...map.keys()][i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
    clear() {
      map.clear();
    },
  };
}

function createMinimalDom() {
  class FakeClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || "").split(/\s+/).filter(Boolean));
    }
    _syncToEl() {
      this._el._className = [...this._set].join(" ");
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
      this._syncToEl();
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._syncToEl();
    }
    toggle(name, force) {
      const next = force !== undefined ? Boolean(force) : !this._set.has(name);
      if (next) this._set.add(name);
      else this._set.delete(name);
      this._syncToEl();
      return next;
    }
    contains(name) {
      return this._set.has(name);
    }
  }

  class FakeEl {
    constructor(tag, doc) {
      this.tagName = String(tag || "div").toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = doc;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.attributes = new Map();
      this.dataset = {};
      this.style = { setProperty() {}, removeProperty() {} };
      this.listeners = new Map();
      this._className = "";
      this.classList = new FakeClassList(this);
      this._textContent = "";
      this._innerHTML = "";
      this.value = "";
      this.disabled = false;
      this.hidden = false;
      this.scrollTop = 0;
      this.scrollHeight = 36;
      this.selectionStart = 0;
      this.selectionEnd = 0;
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val || "");
      this.classList._syncFromString(this._className);
    }
    get textContent() {
      if (this.children.length > 0 && !this._textContent) {
        return this.children.map((c) => c.textContent).join("");
      }
      return this._textContent;
    }
    set textContent(val) {
      this._textContent = String(val ?? "");
      this.children = [];
      this.childNodes = this.children;
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(val) {
      this._innerHTML = String(val ?? "");
      if (val === "") {
        this.children = [];
        this.childNodes = this.children;
      }
    }
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    setAttribute(k, v) {
      this.attributes.set(String(k), String(v));
      if (k === "class") this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.has(String(k)) ? this.attributes.get(String(k)) : null;
    }
    removeAttribute(k) {
      this.attributes.delete(String(k));
    }
    hasAttribute(k) {
      return this.attributes.has(String(k));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      const event = typeof ev === "string" ? { type: ev } : ev;
      event.target = event.target || this;
      event.currentTarget = this;
      event.preventDefault = event.preventDefault || (() => {});
      event.stopPropagation = event.stopPropagation || (() => {});
      for (const fn of [...(this.listeners.get(event.type) || [])]) {
        fn(event);
      }
      return true;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: "click" });
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 320, height: 40, right: 320, bottom: 40 };
    }
    matches(sel) {
      const s = String(sel || "").trim();
      if (s.includes(",")) return s.split(",").some((part) => this.matches(part));
      if (s.startsWith(".")) return this.classList.contains(s.slice(1));
      const attrEq = s.match(/^\[([a-zA-Z0-9_-]+)=["']?([^"'\]]+)["']?\]$/);
      if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
      const attrHas = s.match(/^\[([a-zA-Z0-9_-]+)\]$/);
      if (attrHas) return this.hasAttribute(attrHas[1]);
      return this.tagName.toLowerCase() === s.toLowerCase();
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (c.matches?.(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    contains(target) {
      if (target === this) return true;
      for (const c of this.children) {
        if (c.contains?.(target)) return true;
      }
      return false;
    }
  }

  const doc = {
    activeElement: null,
    documentElement: null,
    body: null,
    createElement(tag) {
      return new FakeEl(tag, doc);
    },
    createTextNode(txt) {
      const el = new FakeEl("#text", doc);
      el.nodeType = 3;
      el._textContent = String(txt ?? "");
      return el;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new FakeEl("html", doc);
  doc.body = new FakeEl("body", doc);
  doc.documentElement.appendChild(doc.body);

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };

  return { doc, win };
}

test("Bug #1: appStore 持久化 mode/model 与会话级模型映射，task 模式持久化、未知等级 Carbon 消毒为 auto", () => {
  const { doc, win } = createMinimalDom();
  const storage = createMemoryStorage();

  const store1 = createAppStore({
    doc,
    win,
    themeStorage: storage,
    initialState: { user: { id: "u1", role: "user" } },
  });
  store1.setMode("task");
  store1.setModel("neon");
  store1.recordConversationPrefs("conv-neon-1", { mode: "task", model: "neon" });
  assert.ok(storage.getItem(composerPrefsStorageKeyForUser("u1")), "mode/model 偏好必须按账号持久化");
  assert.equal(storage.getItem("gem_ui_composer_prefs_v1"), null, "旧全局偏好键不得再写入");
  store1.destroy();

  // 模拟 F5 刷新后重建 appStore
  const store2 = createAppStore({
    doc,
    win,
    themeStorage: storage,
    initialState: { user: { id: "u1", role: "user" } },
  });
  assert.equal(store2.getState().mode, "task", "task mode persists across reload");
  assert.equal(store2.getState().model, "neon");
  assert.deepEqual(store2.getConversationPrefs("conv-neon-1"), { mode: "task", model: "neon" });

  // 未知等级：模型列表含 Carbon 须过滤，目录补齐 Auto/Helium/Neon（旧 hydrogen 条目别名迁移）
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  store2.setMode("chat");
  store2.setModel("auto");
  store2.setModels([
    { id: "hydrogen", label: "Hydrogen", triggerLabel: "Hydrogen" },
    { id: "neon", label: "Neon", triggerLabel: "Neon" },
    { id: "carbon", label: "Carbon", triggerLabel: "Carbon" },
  ]);

  const composer = createComposer({
    container,
    store: store2,
    drafts,
    overlays,
    api: { stopGeneration: async () => ({ ok: true }) },
    doc,
    win,
  });
  assert.equal(composer.getState().modelMeta.id, "auto", "当前 auto 命中目录补齐的 Auto");

  // Carbon 必须被过滤/消毒：setModel("carbon") 回落 auto，模型列表不含 carbon
  assert.ok(!store2.getState().models.some((m) => m.id === "carbon"), "setModels 必须过滤 Carbon");
  store2.setModel("carbon");
  assert.equal(store2.getState().model, "auto");
  composer.setModel("carbon");
  assert.equal(store2.getState().model, "auto", "composer setModel(carbon) 必须消毒为 auto");
  assert.equal(composer.getState().model, "auto", "未知等级有效模型绝不为 Carbon");

  // Task mode preserved; non-media tools retained, Auto coerced to a task model
  store2.toggleTool("deep_research");
  assert.deepEqual(store2.getState().tools, ["deep_research"]);
  composer.setMode("task");
  assert.equal(composer.getState().mode, "task");
  assert.notEqual(store2.getState().model, "auto");
  assert.deepEqual(store2.getState().tools, ["deep_research"]);

  composer.destroy();
  overlays.destroy();
  store2.destroy();
});

test("Bug #2: 2-arg updateStreamPhase 与停止时不重复调 /chat/stop", async () => {
  const { doc, win } = createMinimalDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u2", role: "user" }, cid: "conv-stop-1" },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  // 2-arg updateStreamPhase 兼容验证
  store.beginStream({ userId: "u2", cid: "conv-stop-1", requestId: "req-1", phase: "connecting" });
  const ok2Arg = store.updateStreamPhase("streaming", "正在执行任务…");
  assert.equal(ok2Arg, true);
  assert.equal(store.getState().activeStream.phase, "streaming");
  assert.equal(store.getState().activeStream.statusText, "正在执行任务…");

  // Composer stopGeneration 若 onStop 成功则不重复触发第二次 api.stopGeneration
  let apiStopCalls = 0;
  let onStopCalls = 0;
  const composerHost = doc.createElement("div");
  doc.body.appendChild(composerHost);
  const composer = createComposer({
    container: composerHost,
    store,
    drafts: createDraftStore({ storage: createMemoryStorage() }),
    overlays,
    api: {
      stopGeneration: async () => {
        apiStopCalls += 1;
        return { ok: true };
      },
    },
    onStop: async () => {
      onStopCalls += 1;
    },
    doc,
    win,
  });
  await composer.stopGeneration();
  assert.equal(onStopCalls, 1);
  assert.equal(apiStopCalls, 0, "onStop 已处理时不应重复发送第二次 /chat/stop");

  composer.destroy();
  overlays.destroy();
  store.destroy();
});

test("Bug #4: actionConfirmation 字段兼容与通用交互卡片（Google Drive 授权）透传渲染", async () => {
  const { doc } = createMinimalDom();

  // 后端真实字段名（title / warningText / disclaimerText / risksLabel / resolved）不得被丢弃
  const norm = normalizeActionConfirmation({
    title: "Confirm before proceeding",
    warningText: "Will connect Google Drive",
    disclaimerText: "You can change this in Settings",
    risksLabel: "Security notice",
    status: "pending",
    buttons: [
      { id: "cancel", label: "Cancel", kind: "cancel" },
      { id: "confirm", label: "Continue", kind: "confirm" },
    ],
  });
  assert.ok(norm, "normalizeActionConfirmation 不得返回 null");
  assert.equal(norm.heading, "Confirm before proceeding");
  assert.equal(norm.warning, "Will connect Google Drive");
  assert.equal(norm.footnote, "You can change this in Settings");

  const resolvedNorm = normalizeActionConfirmation({
    title: "Confirmed",
    status: "resolved",
  });
  assert.equal(resolvedNorm.status, "resolved");

  // 通用 Google Drive 权限卡片透传与按钮点击回调
  const cards = normalizeInteractiveCardsList([
    {
      cardId: "card_drive_0",
      kind: "permission",
      status: "pending",
      title: "Google Drive",
      body: "Get personalized help and insights, and ask for info from your Gmail, Docs, Drive, and other Workspace apps.",
      links: [{ label: "Learn more", url: "https://support.google.com/gemini" }],
      actions: [
        { actionId: "act_0", index: 0, label: "No thanks", variant: "secondary", role: "dismiss", disabled: false },
        { actionId: "act_1", index: 1, label: "Connect", variant: "primary", role: "confirm", disabled: false },
      ],
    },
  ]);
  assert.equal(cards.length, 1);

  const clicked = [];
  const strip = createInteractiveCardsStrip({
    cards,
    doc,
    onTriggerAction: async (payload) => {
      clicked.push(payload);
    },
  });
  assert.ok(strip?.element);
  const btns = strip.element.querySelectorAll(".gem-interactive-card-btn");
  assert.equal(btns.length, 2);
  assert.equal(btns[0].textContent, "No thanks");
  assert.equal(btns[1].textContent, "Connect");
  btns[1].click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(clicked.length, 1);
  assert.deepEqual(clicked[0], {
    cardId: "card_drive_0",
    cardTitle: "Google Drive",
    cardKind: "permission",
    actionIndex: 1,
    actionLabel: "Connect",
    inputValues: null,
  });
  strip.destroy();
});

test("Bug #5: 侧边栏无关状态更新不重建列表 DOM，__pending__ 点击安全忽略，listConversations 透传 force=1", async () => {
  const { doc, win } = createMinimalDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: {
      user: { id: "u5", username: "tester", role: "user" },
      cid: "c1",
      conversations: [
        { cid: "__pending__", title: "新对话...", isGenerating: true },
        { cid: "c1", title: "会话一" },
        { cid: "c2", title: "会话二" },
      ],
    },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  const selectedCids = [];
  const sidebar = createSidebar({
    container: host,
    store,
    drafts: createDraftStore({ storage: createMemoryStorage() }),
    overlays,
    api: { listConversations: async () => ({ items: [], pinnedItems: [], hasMore: false }) },
    autoLoad: false,
    doc,
    win,
    onSelectConversation: ({ cid }) => {
      selectedCids.push(cid);
    },
  });
  await sidebar.mount(host);

  const rowBefore = host.querySelector('[data-cid="c2"]');
  assert.ok(rowBefore, "应渲染 c2 会话行");

  // 触发大量与侧边栏无关的 store 变更（流式正文、模型、状态等），DOM 节点引用必须保持不变
  store.setModel("neon");
  store.setActiveTurns([{ turnIndex: 0, role: "user", markdown: "hi" }]);
  store.setSlotStatus({ ready: true });
  const rowAfter = host.querySelector('[data-cid="c2"]');
  assert.ok(rowAfter === rowBefore, "无关 store 更新绝不可销毁重建侧边栏 DOM 行");

  // 点击 __pending__ 不得篡改 cid 或触发 onSelectConversation
  await sidebar.selectConversation("__pending__");
  assert.equal(store.getState().cid, "c1");
  assert.equal(selectedCids.length, 0);

  // 验证 apiClient.listConversations({ force: true }) 正确透传 force=1
  const requestedUrls = [];
  const api = createApiClient({
    fetchImpl: async (url) => {
      requestedUrls.push(String(url));
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  await api.listConversations({ force: true, limit: 20 });
  assert.ok(requestedUrls[0].includes("force=1"), `Expected force=1 in ${requestedUrls[0]}`);

  sidebar.destroy();
  overlays.destroy();
  store.destroy();
});

test("Bug #6: __pending__<reqId> 点击不污染 store.cid，切换会话原地更新高亮零 DOM 销毁，resolvedJobs 正常升级，非 chat 视图拦截 adoptActiveStreamCid", async () => {
  const { doc, win } = createMinimalDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: {
      user: { id: "u6", username: "tester", role: "user" },
      view: "chat",
      cid: "c2",
      conversations: [
        { cid: "__pending__req_abc", title: "帮我写冒泡排序...", isGenerating: true, activeRequestId: "req_abc", updatedAt: Date.now() },
        { cid: "c2", title: "AI热点资讯" },
        { cid: "c3", title: "历史对话三" },
      ],
    },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  const selectedEvents = [];
  const resolvedEvents = [];
  const sidebar = createSidebar({
    container: host,
    store,
    drafts: createDraftStore({ storage: createMemoryStorage() }),
    overlays,
    api: {
      listConversations: async () => ({
        items: [
          { cid: "real_cid_999", title: "冒泡排序算法实现", isGenerating: true, activeRequestId: "req_abc" },
          { cid: "c2", title: "AI热点资讯" },
          { cid: "c3", title: "历史对话三" },
        ],
        pinnedItems: [],
        resolvedJobs: [
          { requestId: "req_abc", cid: "real_cid_999", done: false, stopping: false, isGenerating: true, title: "冒泡排序算法实现", mode: "task", model: "neon" },
        ],
        hasMore: false,
      }),
    },
    autoLoad: false,
    doc,
    win,
    onSelectConversation: (payload) => {
      selectedEvents.push(payload);
    },
    onPendingCidResolved: (info) => {
      resolvedEvents.push(info);
    },
  });
  await sidebar.mount(host);

  // 1. 点击 __pending__req_abc 绝不能写入 store.cid，必须透传 isPending + requestId 给宿主
  await sidebar.selectConversation("__pending__req_abc");
  assert.equal(store.getState().cid, "c2", "点击 __pending__<reqId> 绝不可把合成 ID 写入 store.cid");
  assert.equal(selectedEvents.length, 1);
  assert.equal(selectedEvents[0].isPending, true);
  assert.equal(selectedEvents[0].requestId, "req_abc");

  // 2. 切换普通会话 c2 -> c3 必须原地更新 .is-active，严禁销毁重建行 DOM（防止快速点击吞事件）
  const rowC2Before = host.querySelector('[data-cid="c2"]');
  const rowC3Before = host.querySelector('[data-cid="c3"]');
  assert.ok(rowC2Before && rowC3Before);
  await sidebar.selectConversation("c3");
  assert.equal(store.getState().cid, "c3");
  assert.ok(host.querySelector('[data-cid="c2"]') === rowC2Before, "切换会话时 c2 节点引用必须原地保留");
  assert.ok(host.querySelector('[data-cid="c3"]') === rowC3Before, "切换会话时 c3 节点引用必须原地保留");
  assert.ok(rowC3Before.className.includes("is-active"), "c3 应原地获得 is-active");
  assert.ok(!rowC2Before.className.includes("is-active"), "c2 应原地移除 is-active");

  // 3. 静默后台轮询收到 resolvedJobs 时，触发 onPendingCidResolved 并升级为 real_cid_999
  await sidebar.loadConversations({ force: true, silent: true });
  assert.equal(resolvedEvents.length, 1);
  assert.equal(resolvedEvents[0].requestId, "req_abc");
  assert.equal(resolvedEvents[0].cid, "real_cid_999");
  assert.ok(host.querySelector('[data-cid="real_cid_999"]'), "侧边栏应升级为服务端真实 cid");
  assert.equal(host.querySelector('[data-cid="__pending__req_abc"]'), null, "旧 pending 占位项应被清理");

  // 4. 用户切至图像创作等非 chat 视图后，adoptActiveStreamCid 必须拒绝，绝不可劫持 URL
  store.startNewConversation({ temporary: false });
  store.beginStream({ userId: "u6", cid: "", requestId: "req_img_1" });
  store.setView("images");
  assert.equal(
    store.adoptActiveStreamCid("u6", "new_cid_hijack", "req_img_1"),
    false,
    "非 chat 视图下严禁认领 cid 导致 URL 劫持",
  );
  assert.equal(store.getState().view, "images");
  assert.equal(store.getState().cid, "");

  sidebar.destroy();
  overlays.destroy();
  store.destroy();
});

test("Bug #7: 所有 MODAL 与 CONFIRM 弹窗默认禁用点击外部空白关闭，仅允许点击叉号/取消关闭", async () => {
  const { doc, win } = createMinimalDom();
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  // 1. MODAL 类型默认 closeOnBackdrop === false
  let modalClosed = false;
  overlays.register({
    id: "test-settings-modal",
    type: "modal",
    onClose: () => {
      modalClosed = true;
    },
  });
  const modalBackdropResult = await overlays.handleBackdropClick("test-settings-modal");
  assert.equal(modalBackdropResult, false, "点击弹窗外部空白绝不可关闭 MODAL");
  assert.equal(modalClosed, false);
  assert.equal(overlays.has("test-settings-modal"), true);
  await overlays.close("test-settings-modal", { reason: "close_button" });
  assert.equal(modalClosed, true);

  // 2. confirmAction 渲染右上角叉号按钮，点击外部空白不关闭，点击叉号关闭并返回 false
  const confirmPromise = overlays.confirmAction({
    title: "确认删除节点",
    message: "此操作不可撤销",
    confirmLabel: "确认删除",
    cancelLabel: "取消",
    danger: true,
  });
  const top = overlays.getTop();
  assert.ok(top);
  assert.equal(await overlays.handleBackdropClick(top.id), false, "确认框点击空白遮罩不得关闭");
  assert.equal(overlays.has(top.id), true);
  const closeBtn = doc.body.querySelector("[data-confirm-close='true']");
  assert.ok(closeBtn, "确认框必须提供右上角叉号关闭按钮");
  closeBtn.click();
  const confirmed = await confirmPromise;
  assert.equal(confirmed, false);

  // 3. 侧边栏重命名弹窗注册为 closeOnBackdrop: false
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: {
      user: { id: "u7", username: "tester", role: "user" },
      conversations: [{ cid: "c1", title: "测试会话" }],
    },
  });
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const sidebar = createSidebar({
    container: host,
    store,
    drafts: createDraftStore({ storage: createMemoryStorage() }),
    overlays,
    api: { listConversations: async () => ({ items: [], pinnedItems: [] }) },
    autoLoad: false,
    doc,
    win,
  });
  await sidebar.mount(host);
  sidebar.openRenameModal("c1");
  const renameTop = overlays.getTop();
  assert.ok(renameTop);
  assert.equal(await overlays.handleBackdropClick(renameTop.id), false, "重命名弹窗点击外部空白不得关闭");
  assert.equal(overlays.has(renameTop.id), true);
  sidebar.closeRenameModal();
  assert.equal(overlays.has(renameTop.id), false);

  sidebar.destroy();
  overlays.destroy();
  store.destroy();
});

test("Audit #06 & #09: 上游槽位 401 不触发本站退出登录，且登录 403/429 保留精确中文原因", async () => {
  let siteUnauthCalls = 0;
  let upstreamSlotCalls = 0;

  const client = createApiClient({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes("/api/gemini/conversations")) {
        return new Response(
          JSON.stringify({
            ok: false,
            code: "SLOT_AUTH_EXPIRED",
            authScope: "upstream_slot",
            error: "当前绑定账号登录已失效，请联系管理员重新验证",
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/api/auth/me")) {
        return new Response(
          JSON.stringify({ error: "未登录", authScope: "site" }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/api/auth/login")) {
        return new Response(
          JSON.stringify({ error: "该账号已被管理员停用" }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
    onUnauthorized: () => {
      siteUnauthCalls += 1;
    },
    onUpstreamSlotExpired: () => {
      upstreamSlotCalls += 1;
    },
  });

  // 1. 上游 Google 槽位 401 绝不能触发 onUnauthorized（本站登出）
  await assert.rejects(() => client.listConversations(), (err) => {
    assert.equal(err.status, 401);
    assert.equal(err.authScope, "upstream_slot");
    return true;
  });
  assert.equal(siteUnauthCalls, 0, "上游槽位过期绝不能误判为本站掉线");
  assert.equal(upstreamSlotCalls, 1, "应触发 onUpstreamSlotExpired 更新槽位横幅状态");

  // 2. 本站会话 401 必须正常触发 onUnauthorized
  await assert.rejects(() => client.getMe(), (err) => {
    assert.equal(err.status, 401);
    assert.equal(err.authScope, "site");
    return true;
  });
  assert.equal(siteUnauthCalls, 1, "本站会话失效必须触发 onUnauthorized");

  // 3. 登录 403 账号停用 & 429 限流必须保留准确后端提示
  await assert.rejects(() => client.login({ username: "u1", password: "pw" }), (err) => {
    assert.equal(err.status, 403);
    assert.equal(err.userMessage, "该账号已被管理员停用");
    const tr = translateError(err, { role: "user", context: "auth_login" });
    assert.equal(tr.message, "该账号已被管理员停用");
    return true;
  });

  const tr429 = translateError(
    { status: 429, message: "登录尝试过于频繁，请 15 分钟后再试" },
    { role: "user", context: "auth_login" },
  );
  assert.equal(tr429.message, "登录尝试过于频繁，请 15 分钟后再试");
});

test("Audit #11: 分享链接剪贴板写入失败时不误报「链接已复制」，改为警告提示", async () => {
  const { doc, win } = createMinimalDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u11", role: "user" }, cid: "cid-share-clip" },
  });
  const toasts = [];
  const overlays = {
    register() {},
    unregister() {},
    close() {},
    toast(message, opts = {}) {
      toasts.push({ message, type: opts.type || "info" });
    },
  };
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const renderer = createTurnRenderer({
    container: host,
    store,
    overlays,
    api: {
      shareConversation: async (cid) => ({
        ok: true,
        url: `https://gemini.example.com/#chat/${cid}`,
      }),
    },
    copyToClipboard: async () => {
      throw new Error("CLIPBOARD_DENIED");
    },
    doc,
    win,
  });
  renderer.setConversation({ cid: "cid-share-clip", isTemporary: false, turns: [] });

  const res = await renderer.executeShare("internal_link");
  assert.equal(res.ok, true);
  assert.equal(res.copied, false);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].type, "warning");
  assert.ok(!toasts[0].message.includes("Link copied"), "复制失败绝不可误报链接已复制");
  assert.ok(toasts[0].message.includes("copy it manually"));

  renderer.destroy();
  store.destroy();
});

test("Audit #12: 图像创作空输入框麦克风按钮无障碍标签为「语音输入」且支持真实语音听写", async () => {
  const { doc, win } = createMinimalDom();
  let lastRec = null;
  win.SpeechRecognition = class FakeSpeechRecognition {
    constructor() {
      this.lang = "";
      this.started = false;
      lastRec = this;
    }
    start() {
      this.started = true;
    }
    stop() {
      this.started = false;
      this.onend?.();
    }
    abort() {
      this.started = false;
    }
  };
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u12", role: "user" }, view: "images" },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const host = doc.createElement("div");
  doc.body.appendChild(host);

  const secondary = createSecondaryViews({
    container: host,
    store,
    drafts: createDraftStore({ storage: createMemoryStorage() }),
    overlays,
    api: { getImagesStudio: async () => ({ items: [], templates: [] }) },
    autoLoad: false,
    doc,
    win,
  });
  await secondary.mount(host);
  await secondary.setView("images");

  const micBtn = host.querySelector('[data-studio-generate="true"]');
  const promptEl = host.querySelector('[data-studio-prompt="true"]');
  assert.ok(micBtn && promptEl);
  assert.equal(micBtn.getAttribute("aria-label"), "Voice input", "空输入时麦克风按钮不可误标为开始生成");

  // 点击麦克风启动语音听写，收到结果后写入输入框并将按钮切换为「开始生成」
  micBtn.click();
  assert.ok(lastRec && lastRec.started, "点击麦克风应启动浏览器语音听写");
  assert.equal(micBtn.getAttribute("aria-label"), "Stop voice input");

  lastRec.onresult({ results: [[{ transcript: "一只在星空下的赛博朋克猫" }]] });
  assert.equal(promptEl.value, "一只在星空下的赛博朋克猫");
  assert.equal(micBtn.getAttribute("aria-label"), "Generate");

  secondary.destroy();
  overlays.destroy();
  store.destroy();
});

test("Audit #13: 退出登录请求未送达服务端时不假退出且保留本地会话与草稿", async () => {
  const { doc, win } = createMinimalDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u13", username: "alice", role: "user" } },
  });
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  drafts.saveDraft("", { text: "未发完的重要草稿" });

  const toasts = [];
  const overlays = {
    register() {},
    unregister() {},
    close() {},
    toast(message, opts = {}) {
      toasts.push({ message, type: opts.type });
    },
  };

  let onLogoutCalled = 0;
  let failNetwork = true;
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const sidebar = createSidebar({
    container: host,
    store,
    drafts,
    overlays,
    api: {
      listConversations: async () => ({ items: [], pinnedItems: [] }),
      logout: async () => {
        if (failNetwork) {
          const err = new Error("Network down");
          err.status = 503;
          throw err;
        }
        return { ok: true };
      },
    },
    onLogout: () => {
      onLogoutCalled += 1;
    },
    autoLoad: false,
    doc,
    win,
  });
  await sidebar.mount(host);

  const failedRes = await sidebar.logout({ skipConfirm: true });
  assert.equal(failedRes.ok, false);
  assert.equal(onLogoutCalled, 0, "服务端未确认退出时绝不可触发本地退出回调");
  assert.equal(store.getState().user?.id, "u13", "用户状态应保留以便重试");
  assert.equal(drafts.loadDraft("")?.text, "未发完的重要草稿");
  assert.ok(toasts.some((t) => t.type === "error" && t.message.includes("did not reach the server")));

  failNetwork = false;
  const okRes = await sidebar.logout({ skipConfirm: true });
  assert.equal(okRes.ok, true);
  assert.equal(onLogoutCalled, 1);
  assert.equal(drafts.loadDraft("")?.text, "");

  sidebar.destroy();
  store.destroy();
});

test("Audit #16: Android WebView 下 CSV 导出优先通过原生 __geminiAndroidDownload 桥接而非 blob:", async () => {
  const saved = [];
  const { doc, win } = createMinimalDom();
  win.__geminiAndroidDownload = {
    saveBase64File(fileName, mimeType, base64Data) {
      saved.push({ fileName, mimeType, text: Buffer.from(base64Data, "base64").toString("utf8") });
      return true;
    },
  };
  const container = doc.createElement("div");
  const block = doc.createElement("div");
  block.className = "gem-table-block";
  block.setAttribute("data-table-index", "0");
  const btn = doc.createElement("button");
  btn.setAttribute("data-action", "export-csv");
  const table = doc.createElement("table");
  const tr = doc.createElement("tr");
  const td1 = doc.createElement("td");
  td1.textContent = "项目";
  const td2 = doc.createElement("td");
  td2.textContent = "状态";
  tr.appendChild(td1);
  tr.appendChild(td2);
  table.appendChild(tr);
  block.appendChild(btn);
  block.appendChild(table);
  container.appendChild(block);

  const unbind = bindMarkdownInteractions(container, {
    doc,
    win,
    overlays: { toast() {} },
  });
  // Dispatch delegated click targeting the export-csv button
  for (const fn of container.listeners.get("click") || []) {
    await fn({ target: btn });
  }
  unbind();

  assert.equal(saved.length, 1);
  assert.equal(saved[0].fileName, "gemini-table-1.csv");
  assert.ok(saved[0].text.includes("项目"));
});

test("Live Sync: Clearing interactive_cards must clear waitingForUser AND goalStatus", async () => {
  const { applyTurnSseDelta } = await import("../src/render/turn-renderer.js");
  let liveTurn = { turnIndex: 1, role: "model", isStreaming: true, thinking: { isThinking: true } };
  liveTurn = applyTurnSseDelta(liveTurn, "interactive_cards", {
    interactiveCards: [],
    waitingForUser: { active: true, message: "Waiting for your input" },
    goalStatus: { status: "waiting", label: "Waiting for your input" },
  });
  assert.equal(liveTurn.goalStatus?.status, "waiting");
  liveTurn = applyTurnSseDelta(liveTurn, "interactive_cards", {
    interactiveCards: [],
    waitingForUser: null,
    goalStatus: null,
  });
  assert.equal(liveTurn.waitingForUser, null, "恢复运行后 waitingForUser 必须清空");
  assert.equal(liveTurn.goalStatus, null, "恢复运行后 goalStatus 必须清空，不再残留 Waiting for your input");
});

test("hasComputerUse strictly follows official real signal; Task panel wired in main", async () => {
  const { readFileSync } = await import("node:fs");
  const mainSrc = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.ok(
    mainSrc.includes("const hasComputerUse = Boolean(rawTaskMeta.hasComputerUse);"),
    "openConversation 不得凭空将 hasTaskSteps/lastGoalLabel 伪造为 hasComputerUse: true",
  );
  assert.ok(mainSrc.includes("createTaskPanel"), "main wires the Task computer panel");
  assert.ok(mainSrc.includes("toggleTaskPanel"), "Computer button toggles the panel");
  assert.ok(!mainSrc.includes("#/scheduled"), "main 不得再跳转定时任务页");
  assert.ok(
    !mainSrc.includes("hasComputerUse: Boolean(data?.hasComputer || hasSteps || activeConvTaskMeta?.hasComputerUse || isTaskStream)"),
    "流结束时不得对无云端浏览器的任务强行写入 hasComputerUse: true",
  );
});

test("Admin-only top-left yellow version badge: visible ONLY for admin with hasUpdate, hidden for regular users, zero modals, and Chinese README absent with no entry", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  const { doc, win } = createMinimalDom();
  const storage = createMemoryStorage();
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const drafts = createDraftStore({ storage: createMemoryStorage() });

  // 1. Admin user with available update -> renders yellow badge next to top-left Gemini logo
  const adminStore = createAppStore({
    doc,
    win,
    themeStorage: storage,
    initialState: { user: { id: "u-admin", username: "admin", role: "admin" } },
  });
  const sidebarHost = doc.createElement("div");
  const tempHost = doc.createElement("div");
  doc.body.appendChild(sidebarHost);
  doc.body.appendChild(tempHost);

  const sidebar = createSidebar({
    store: adminStore,
    drafts,
    overlays,
    api: { listConversations: async () => ({ items: [], pinnedItems: [], hasMore: false }) },
    doc,
    win,
  });
  await sidebar.mount(sidebarHost, tempHost);

  // Before updateInfo arrives -> no badge
  assert.equal(sidebarHost.querySelector('[data-admin-update-badge="true"]'), null);

  // Up-to-date (hasUpdate: false) -> still no badge
  adminStore.setUpdateInfo({
    currentVersion: "1.1.0",
    latestVersion: "1.1.0",
    hasUpdate: false,
    releaseUrl: "https://github.com/mumuhaha487/gemini-to-gemini/releases",
  });
  assert.equal(sidebarHost.querySelector('[data-admin-update-badge="true"]'), null);

  // Update available (hasUpdate: true) -> subtle yellow badge appears next to top-left brand, zero modal!
  adminStore.setUpdateInfo({
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    hasUpdate: true,
    releaseUrl: "https://github.com/mumuhaha487/gemini-to-gemini/releases/tag/v1.1.0",
  });
  const badge = sidebarHost.querySelector('[data-admin-update-badge="true"]');
  assert.ok(badge, "管理员端有新版本时必须在左上角品牌旁显示黄色版本胶囊");
  assert.equal(badge.textContent, "v1.0.0");
  assert.ok(badge.querySelector(".gem-ws-version-badge-dot"), "必须包含黄色状态圆点");
  assert.equal(badge.getAttribute("href"), "https://github.com/mumuhaha487/gemini-to-gemini/releases/tag/v1.1.0");
  assert.ok(badge.getAttribute("title")?.includes("v1.1.0"));
  assert.equal(overlays.getStack().length, 0, "版本提醒严禁弹窗或模态框打扰");

  // 2. Switching to regular user MUST wipe updateInfo and remove badge completely!
  adminStore.setUser({ id: "u-regular", username: "bob", role: "user" });
  assert.equal(adminStore.getState().updateInfo, null);
  assert.equal(sidebarHost.querySelector('[data-admin-update-badge="true"]'), null);

  // Even calling setUpdateInfo as a regular user MUST be ignored and NEVER render badge!
  adminStore.setUpdateInfo({
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    hasUpdate: true,
    releaseUrl: "https://github.com/mumuhaha487/gemini-to-gemini/releases",
  });
  assert.equal(adminStore.getState().updateInfo, null, "普通用户组严禁写入 updateInfo");
  assert.equal(sidebarHost.querySelector('[data-admin-update-badge="true"]'), null, "普通用户组严禁显示版本更新提示");

  // 3. Chinese README removed: file absent and English README has no entry/link to it
  assert.equal(existsSync(new URL("../../README.zh-CN.md", import.meta.url)), false, "README.zh-CN.md must not exist");
  const enReadmePath = new URL("../../README.md", import.meta.url);
  if (existsSync(enReadmePath)) {
    assert.ok(!readFileSync(enReadmePath, "utf8").includes("README.zh-CN"), "README.md must not link to the removed Chinese README");
  }

  sidebar.destroy();
  overlays.destroy();
  adminStore.destroy();
});

test("交互组件透传：remy-elicitation-card 单选/多选/多步/自定义回答/关闭、scheduled_task 徽章、follow_up 与 CSV 表格预览", () => {
  const { doc } = createMinimalDom();
  const triggered = [];

  const cards = [
    {
      cardId: "ic_elicit_wizard",
      sourceTag: "remy-elicitation-card",
      kind: "elicitation",
      status: "pending",
      nonBlocking: false,
      dismissible: true,
      submitLabel: "Skip",
      title: "您的预算范围是？",
      actions: [{ index: 0, label: "Submit", variant: "primary", role: "confirm" }],
      elicitation: {
        currentStepIndex: 0,
        totalSteps: 3,
        questions: [
          {
            index: 0,
            title: "您的预算范围是？",
            mode: "single",
            options: [
              { index: 0, prefix: "1", label: "经济型", selected: false },
              { index: 1, prefix: "2", label: "舒适型", selected: false },
            ],
            allowCustomInput: true,
            customInputPlaceholder: "Add something else",
            customInputValue: "",
          },
          {
            index: 1,
            title: "您感兴趣哪些旅行主题？",
            mode: "multi",
            options: [
              { index: 0, prefix: "1", label: "美食", selected: false },
              { index: 1, prefix: "2", label: "温泉", selected: false },
              { index: 2, prefix: "3", label: "动漫", selected: false },
            ],
            allowCustomInput: true,
            customInputPlaceholder: "Add something else",
            customInputValue: "",
          },
          {
            index: 2,
            title: "出发城市与人数",
            mode: "text",
            options: [],
            allowCustomInput: true,
            customInputPlaceholder: "Your answer",
            customInputValue: "",
          },
        ],
      },
    },
    {
      cardId: "ic_sched_1",
      sourceTag: "remy-scheduled-task-chip",
      kind: "scheduled_task",
      status: "resolved",
      nonBlocking: true,
      title: "总结全球AI行业头条新闻",
      body: "每天",
      actions: [],
    },
    {
      cardId: "ic_fu_1",
      sourceTag: "follow-up",
      kind: "follow_up",
      status: "pending",
      nonBlocking: true,
      title: "要不要补充进阶题？",
      actions: [{ index: 0, label: "Yes", variant: "primary", role: "option" }],
    },
  ];

  const norm = normalizeInteractiveCardsList(cards);
  assert.equal(norm.length, 3);
  assert.equal(norm[0].elicitation.questions[0].customInputPlaceholder, "Add something else");
  assert.equal(norm[0].elicitation.questions[2].customInputPlaceholder, "Your answer");
  assert.equal(norm[1].nonBlocking, true);
  assert.equal(norm[2].nonBlocking, true);

  const strip = createInteractiveCardsStrip({
    cards,
    doc,
    onTriggerAction: (payload) => triggered.push(payload),
  });

  // 1. Step 1 (single-select): click option 2 ("舒适型") -> smoothly advances to Step 2 (multi-select)
  assert.equal(strip.element.querySelector(".gem-elicit-page-text")?.textContent, "1/3");
  const step1Opt2 = strip.element.querySelector('[data-elicit-option-index="1"]');
  assert.ok(step1Opt2);
  step1Opt2.click();
  assert.equal(strip.element.querySelector(".gem-elicit-page-text")?.textContent, "2/3");

  // 2. Step 2 (multi-select checkboxes): toggle option 0 ("美食") & option 1 ("温泉"), then click Next ("下一步")
  strip.element.querySelector('[data-elicit-option-index="0"]').click();
  strip.element.querySelector('[data-elicit-option-index="1"]').click();
  const nextBtn = strip.element.querySelector('[data-elicit-submit="next"]');
  assert.equal(nextBtn?.textContent, "Next");
  nextBtn.click();
  assert.equal(strip.element.querySelector(".gem-elicit-page-text")?.textContent, "3/3");

  // 3. Step 3 (free-text): type custom text & click Submit ("提交")
  const customInput = strip.element.querySelector('[data-elicit-custom-input="true"]');
  assert.ok(customInput);
  customInput.value = "上海出发，2人";
  customInput.dispatchEvent({ type: "input" });
  const submitBtn = strip.element.querySelector('[data-elicit-submit="submit"]');
  assert.equal(submitBtn?.textContent, "Submit");
  submitBtn.click();

  assert.equal(triggered.length, 1);
  assert.equal(triggered[0].cardKind, "elicitation");
  assert.equal(triggered[0].elicitationAction, "submit");
  assert.deepEqual(triggered[0].elicitationAnswers, [
    { stepIndex: 0, selectedIndices: [1], selectedLabels: ["舒适型"], customText: "" },
    { stepIndex: 1, selectedIndices: [0, 1], selectedLabels: ["美食", "温泉"], customText: "" },
    { stepIndex: 2, selectedIndices: [], selectedLabels: [], customText: "上海出发，2人" },
  ]);

  // 4. Dismiss button (×)
  strip.element.querySelector('[data-elicit-dismiss="true"]').click();
  assert.equal(triggered.length, 2);
  assert.equal(triggered[1].elicitationAction, "dismiss");

  // 5. Scheduled task chip & Follow-up button
  const schedEl = strip.element.querySelector(".gem-scheduled-task-chip");
  assert.ok(schedEl?.textContent.includes("总结全球AI行业头条新闻"));
  assert.ok(schedEl?.textContent.includes("每天"));
  assert.ok(!schedEl.classList.contains("is-clickable"), "历史 scheduled_task 徽章必须不可点击导航");

  const fuBtn = strip.element.querySelector(".gem-followup-btn");
  assert.ok(fuBtn);
  fuBtn.click();
  assert.equal(triggered.length, 3);
  assert.equal(triggered[2].cardKind, "follow_up");
  assert.equal(triggered[2].actionLabel, "Yes");

  strip.destroy();
});

test("Regression (HIGH-04): rich-cards executing action button renders act.label via textContent without innerHTML XSS injection", () => {
  const { doc } = createMinimalDom();
  const xssPayload = `<img src=x onerror="window.__xssInjected=1">确认执行`;
  const strip = createInteractiveCardsStrip({
    cards: [
      {
        cardId: "ic_exec_xss",
        sourceTag: "interactive-card",
        kind: "action",
        status: "executing",
        selectedLabel: xssPayload,
        title: "安全卡片测试",
        actions: [{ index: 0, label: xssPayload, variant: "primary" }],
      },
    ],
    doc,
  });

  const btn = strip.element.querySelector('[data-interactive-action-index="0"]');
  assert.ok(btn, "executing action button must render");
  assert.equal(btn.disabled, true);
  assert.equal(btn.innerHTML, "", "Button itself must never receive raw innerHTML interpolation");
  assert.equal(btn.children.length, 2, "Should contain spinner span + text label span");
  const labelSpan = btn.children[1];
  assert.equal(labelSpan.tagName, "SPAN");
  assert.equal(labelSpan.innerHTML, "", "Label span must never use innerHTML");
  assert.equal(labelSpan.textContent, xssPayload, "Label text must be preserved literally via textContent");

  strip.destroy();
});

// ================= Ghost-history frontend regressions =================

function ghostSidebarHarness({ items = [], apiOverrides = {} } = {}) {
  const { doc, win } = createMinimalDom();
  const store = createAppStore({
    doc, win,
    themeStorage: createMemoryStorage(),
    initialState: {
      user: { id: "u_ghost", username: "tester", role: "user" },
      view: "chat",
      conversations: items,
      pinnedConversations: [],
    },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  const sidebar = createSidebar({
    container: host, store,
    drafts: createDraftStore({ storage: createMemoryStorage() }),
    overlays,
    api: {
      listConversations: async () => ({ items: [], pinnedItems: [], hasMore: false, nextCursor: null }),
      deleteConversation: async () => ({ ok: true }),
      ...apiOverrides,
    },
    autoLoad: false, doc, win,
  });
  return { doc, win, store, overlays, host, sidebar };
}
const ghostCids = (store) => [
  ...store.getState().pinnedConversations, ...store.getState().conversations,
].map((c) => c.cid);

test("ghost: delete during in-flight list load cannot be resurrected by stale response", async () => {
  let resolveList;
  const listGate = new Promise((r) => { resolveList = r; });
  let listCalls = 0;
  const { store, overlays, sidebar } = ghostSidebarHarness({
    items: [{ cid: "c_del_ghost", title: "Delete me" }, { cid: "c_keep", title: "Keep" }],
    apiOverrides: {
      listConversations: async () => {
        listCalls += 1;
        if (listCalls === 1) return listGate;
        // Even a fresh server response still containing the ghost is filtered.
        return {
          items: [{ cid: "c_del_ghost", title: "Delete me" }, { cid: "c_keep", title: "Keep" }],
          pinnedItems: [], hasMore: false, nextCursor: null,
          resolvedJobs: [
            { requestId: "req_done_ghost", cid: "c_done_ghost", done: true, isGenerating: false, title: "Done ghost" },
            { requestId: "req_del", cid: "c_del_ghost", done: true, isGenerating: false, title: "Delete me" },
          ],
        };
      },
    },
  });
  await sidebar.mount();
  const staleLoad = sidebar.loadConversations({ silent: true });
  const delPromise = sidebar.deleteConversation("c_del_ghost");
  overlays.resolveActiveConfirm(true);
  const delRes = await delPromise;
  assert.equal(delRes.ok, true);
  assert.ok(!ghostCids(store).includes("c_del_ghost"));

  resolveList({
    items: [{ cid: "c_del_ghost", title: "Delete me" }, { cid: "c_keep", title: "Keep" }],
    pinnedItems: [], hasMore: false, nextCursor: null,
  });
  const staleRes = await staleLoad;
  assert.equal(staleRes.stale, true, "pre-delete list response is stale");
  assert.ok(!ghostCids(store).includes("c_del_ghost"), "stale response does not resurrect");

  await sidebar.loadConversations({ force: true, silent: true });
  assert.ok(!ghostCids(store).includes("c_del_ghost"), "recently-deleted filtered from fresh list");
  assert.ok(!ghostCids(store).includes("c_done_ghost"), "done resolvedJob not re-inserted");
  assert.ok(ghostCids(store).includes("c_keep"));

  sidebar.destroy(); overlays.destroy(); store.destroy();
});

test("ghost: delete returning 404 does not roll back into sidebar", async () => {
  const { store, overlays, sidebar } = ghostSidebarHarness({
    items: [{ cid: "c_already_gone", title: "Gone" }, { cid: "c_keep2", title: "Keep" }],
    apiOverrides: {
      deleteConversation: async () => {
        throw Object.assign(new Error("not found"), { status: 404, code: "NOT_FOUND" });
      },
    },
  });
  await sidebar.mount();
  const delPromise = sidebar.deleteConversation("c_already_gone");
  overlays.resolveActiveConfirm(true);
  const res = await delPromise;
  assert.equal(res.ok, true);
  assert.equal(res.alreadyDeleted, true);
  assert.ok(!ghostCids(store).includes("c_already_gone"), "404 delete stays deleted");
  assert.ok(ghostCids(store).includes("c_keep2"));
  sidebar.destroy(); overlays.destroy(); store.destroy();
});

test("ghost: evictConversation removes pinned+recent immediately and blocks re-insertion", async () => {
  const { store, overlays, sidebar } = ghostSidebarHarness({
    items: [{ cid: "c_evict", title: "Evict" }, { cid: "c_stay", title: "Stay" }],
    apiOverrides: {
      listConversations: async () => ({
        items: [{ cid: "c_evict", title: "Evict" }, { cid: "c_stay", title: "Stay" }],
        pinnedItems: [{ cid: "c_evict", title: "Evict", pinned: true }],
        hasMore: false, nextCursor: null,
      }),
    },
  });
  await sidebar.mount();
  store.setConversations({
    items: [{ cid: "c_stay", title: "Stay" }],
    pinnedItems: [{ cid: "c_evict", title: "Evict", pinned: true }],
    append: false,
  });
  assert.ok(ghostCids(store).includes("c_evict"));
  sidebar.evictConversation("c_evict", { markDeleted: true });
  assert.ok(!ghostCids(store).includes("c_evict"), "evicted from pinned and recent");
  assert.equal(store.isRecentlyDeleted("c_evict"), true);
  await sidebar.loadConversations({ force: true, silent: true });
  assert.ok(!ghostCids(store).includes("c_evict"), "stale server list cannot re-insert evicted chat");
  assert.ok(ghostCids(store).includes("c_stay"));
  // Store-level guard: direct setConversations also filters recently-deleted.
  store.setConversations({
    items: [{ cid: "c_evict", title: "Evict" }, { cid: "c_stay", title: "Stay" }],
    pinnedItems: [], append: false,
  });
  assert.ok(!ghostCids(store).includes("c_evict"));
  sidebar.destroy(); overlays.destroy(); store.destroy();
});

test("duplicate retry: turn error pill suppressed when lower chat error bar shows same failure", () => {
  const { doc, win } = createMinimalDom();
  const store = createAppStore({
    doc, win, themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u-dedup", role: "user" }, cid: "cid-dedup" },
  });
  const overlays = { register() {}, unregister() {}, close() {}, toast() {} };
  const host = doc.createElement("div");
  doc.body.appendChild(host);
  let chatErrorMessage = "Failed to load. Click to retry.";
  const renderer = createTurnRenderer({
    container: host, store, overlays, api: {}, doc, win,
    shouldSuppressTurnError: (turn) =>
      Boolean(chatErrorMessage && turn?.error && chatErrorMessage === turn.error),
  });
  const turns = [
    { role: "user", turnIndex: 0, markdown: "give me .docs" },
    { role: "model", turnIndex: 1, markdown: "", error: "Failed to load. Click to retry." },
  ];
  renderer.setConversation({ cid: "cid-dedup", isTemporary: false, turns });
  assert.equal(host.querySelectorAll("[data-turn-error]").length, 0,
    "small upper pill must not duplicate the lower error card");
  // Without the lower bar (e.g. historical turn), the pill still shows.
  chatErrorMessage = "";
  renderer.setConversation({ cid: "cid-dedup", isTemporary: false, turns });
  assert.equal(host.querySelectorAll("[data-turn-error]").length, 1);
  renderer.destroy();
  store.destroy();
});
