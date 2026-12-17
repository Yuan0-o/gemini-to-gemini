/**
 * M12 Frontend-Workspace 单元测试与静态合规校验套件（Node 原生 node:test，零网络，零读写 control.db）。
 * 覆盖：
 * 1. 侧边栏游标分页、双分区去重、实时搜索与分页失败完整保留既有列表 + 原地重试；
 * 2. 临时对话隐私无痕横幅、零 draft-store 写入与离开/关闭/pagehide 自动幂等销毁；
 * 3. 个性化定制直达 saved-info、管理员入口按 role 隐藏/放行、三态主题与 overlayManager 浮层 LIFO；
 * 4. 删除对话、删除定时任务、删除自定义 Gem 严格走 M07 confirmHighRiskAction（取消零副作用）与内置 Gem 保护；
 * 5. 四大高频二级视图（我的内容、图像创作台含流式上传与 POST SSE 防串台、定时任务、每日简报）全链路与回滚；
 * 6. 四大个性化视图（Gems、已保存的信息、扩展应用、笔记本）全链路与写失败原子回滚；
 * 7. 全部 12 类空态中文引导语与直接行动入口校验；
 * 8. M12 生产文件静态合规、安全与解耦扫描（零 beforeunload、零原生弹窗、零重复全局 Escape 监听）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

import { UI_COPY, formatUploadProgress } from "../src/core/ui-copy.js";
import { createAppStore } from "../src/core/app-store.js";
import { createDraftStore } from "../src/core/draft-store.js";
import { OVERLAY_TYPES, createOverlayManager } from "../src/core/overlay-manager.js";
import { ApiError } from "../src/core/api-client.js";
import { createLightbox } from "../src/features/lightbox.js";

import {
  SIDEBAR_DRAWER_OVERLAY_ID,
  SIDEBAR_ITEM_MENU_OVERLAY_ID,
  SIDEBAR_NAV_ITEMS,
  SIDEBAR_RENAME_MODAL_OVERLAY_ID,
  SIDEBAR_SETTINGS_MENU_OVERLAY_ID,
  createSidebar,
  getVisibleNavItems,
  isAdminRole,
  partitionConversations,
  resolveNavTargetView,
} from "../src/features/sidebar.js";

import {
  IMAGE_STUDIO_ASPECT_RATIOS,
  IMAGE_STUDIO_STYLES,
  LIBRARY_FILTERS,
  SCHEDULED_FILTERS,
  SCHEDULED_MODAL_OVERLAY_ID,
  SECONDARY_EXTENDED_COPY,
  STUDIO_REF_PICKER_OVERLAY_ID,
  buildStudioGeneratePayload,
  createSecondaryViews,
  normalizeLibraryFilter,
  normalizeScheduledFilter,
  partitionLibraryItems,
  sanitizeExternalHttpUrl,
  validateStudioSseEvent,
} from "../src/features/secondary-views.js";

import {
  GEM_MODAL_OVERLAY_ID,
  NOTEBOOK_MODAL_OVERLAY_ID,
  PERSONALIZATION_EXTENDED_COPY,
  SAVED_INFO_MODAL_OVERLAY_ID,
  WORKSPACE_EMPTY_STATE_SPECS,
  createPersonalizationViews,
  normalizePersonalizationView,
  partitionGems,
  renderWorkspaceEmptyState,
} from "../src/features/personalization-views.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");

function createMemoryStorage() {
  const store = new Map();
  return {
    get length() {
      return store.size;
    },
    key(i) {
      return Array.from(store.keys())[i] ?? null;
    },
    getItem(k) {
      return store.has(String(k)) ? store.get(String(k)) : null;
    },
    setItem(k, v) {
      store.set(String(k), String(v));
    },
    removeItem(k) {
      store.delete(String(k));
    },
    dump() {
      return Object.fromEntries(store.entries());
    },
  };
}

class FakeClassList {
  constructor(owner) {
    this._owner = owner;
    this._set = new Set();
  }
  syncFromString(cls) {
    this._set = new Set(String(cls || "").split(/\s+/).filter(Boolean));
  }
  toString() {
    return Array.from(this._set).join(" ");
  }
  add(...tokens) {
    for (const t of tokens) {
      if (t) this._set.add(String(t));
    }
    this._owner._className = this.toString();
  }
  remove(...tokens) {
    for (const t of tokens) this._set.delete(String(t));
    this._owner._className = this.toString();
  }
  toggle(token, force) {
    const t = String(token);
    const shouldAdd = force !== undefined ? Boolean(force) : !this._set.has(t);
    if (shouldAdd) this._set.add(t);
    else this._set.delete(t);
    this._owner._className = this.toString();
    return shouldAdd;
  }
  contains(token) {
    return this._set.has(String(token));
  }
}

function matchesSelector(el, selector) {
  const sel = String(selector || "").trim();
  if (!sel) return false;
  if (sel.includes(",")) {
    return sel.split(",").some((part) => matchesSelector(el, part.trim()));
  }
  if (sel.startsWith(".")) {
    const cls = sel.slice(1);
    return el.classList.contains(cls);
  }
  const attrEq = sel.match(/^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/);
  if (attrEq) {
    return el.getAttribute(attrEq[1]) === attrEq[2];
  }
  const attrHas = sel.match(/^\[([a-zA-Z0-9_-]+)\]$/);
  if (attrHas) {
    return el.getAttribute(attrHas[1]) !== null;
  }
  const tagAttrEq = sel.match(/^([a-zA-Z0-9_-]+)\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/);
  if (tagAttrEq) {
    return (
      el.tagName === tagAttrEq[1].toUpperCase() &&
      el.getAttribute(tagAttrEq[2]) === tagAttrEq[3]
    );
  }
  return el.tagName === sel.toUpperCase();
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.style = {
      _props: new Map(),
      setProperty(k, v) {
        this._props.set(String(k), String(v));
      },
      getPropertyValue(k) {
        return this._props.get(String(k)) || "";
      },
    };
    this._className = "";
    this.classList = new FakeClassList(this);
    this._textContent = "";
    this._innerHTML = "";
    this.value = "";
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.disabled = false;
    this.hidden = false;
    this.files = [];
    this.isConnected = false;
  }

  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  get className() {
    return this._className;
  }
  set className(v) {
    this._className = String(v ?? "");
    this.classList.syncFromString(this._className);
  }

  get textContent() {
    if (this.children.length > 0) {
      return this.children.map((c) => c.textContent).join("");
    }
    return this._textContent;
  }
  set textContent(v) {
    this.children = [];
    this._textContent = String(v ?? "");
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v) {
    this._innerHTML = String(v ?? "");
    if (this._innerHTML === "") {
      for (const child of this.children) {
        child.parentNode = null;
        child._setConnected(false);
      }
      this.children = [];
      this._textContent = "";
    }
  }

  _setConnected(flag) {
    this.isConnected = flag;
    for (const c of this.children) c._setConnected(flag);
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    child._setConnected(this.isConnected);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
    this._setConnected(false);
  }

  setAttribute(name, value) {
    const key = String(name);
    const val = String(value);
    this.attributes.set(key, val);
    if (key === "class") this.className = val;
    if (key.startsWith("data-")) {
      const camel = key
        .slice(5)
        .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = val;
    }
  }

  getAttribute(name) {
    const key = String(name);
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(String(name));
  }

  addEventListener(type, fn) {
    const key = String(type);
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(fn);
  }

  removeEventListener(type, fn) {
    const arr = this.listeners.get(String(type));
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatchEvent(type, event = {}) {
    const ev = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      ...event,
    };
    const arr = [...(this.listeners.get(String(type)) || [])];
    for (const fn of arr) fn(ev);
    return ev;
  }

  click() {
    this.dispatchEvent("click");
  }

  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
  }

  getBoundingClientRect() {
    return { top: 40, left: 200, right: 230, bottom: 70, width: 30, height: 30 };
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function createFakeDom() {
  const docListeners = new Map();
  const winListeners = new Map();

  const doc = {
    activeElement: null,
    documentElement: null,
    body: null,
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    addEventListener(type, fn) {
      const key = String(type);
      if (!docListeners.has(key)) docListeners.set(key, []);
      docListeners.get(key).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(String(type));
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(type, event = {}) {
      const arr = [...(docListeners.get(String(type)) || [])];
      for (const fn of arr) fn({ type, defaultPrevented: false, ...event });
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    getListenerCount(type) {
      return (docListeners.get(String(type)) || []).length;
    },
  };

  doc.documentElement = new FakeElement("html", doc);
  doc.documentElement.isConnected = true;
  doc.body = new FakeElement("body", doc);
  doc.body.isConnected = true;
  doc.documentElement.appendChild(doc.body);

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      const key = String(type);
      if (!winListeners.has(key)) winListeners.set(key, []);
      winListeners.get(key).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(String(type));
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(type, event = {}) {
      const arr = [...(winListeners.get(String(type)) || [])];
      for (const fn of arr) fn({ type, defaultPrevented: false, ...event });
    },
    getListenerCount(type) {
      return (winListeners.get(String(type)) || []).length;
    },
  };

  return { doc, win };
}

function createHarness({ role = "user", userId = "u_101" } = {}) {
  const { doc, win } = createFakeDom();
  const themeStorage = createMemoryStorage();
  const draftSessionStorage = createMemoryStorage();

  const store = createAppStore({
    doc,
    win,
    themeStorage,
    initialState: {
      user: { id: userId, username: role === "admin" ? "admin_u" : "member_u", role },
    },
  });
  const drafts = createDraftStore({ storage: draftSessionStorage });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });
  const container = doc.createElement("div");
  const bannerContainer = doc.createElement("div");
  doc.body.appendChild(bannerContainer);
  doc.body.appendChild(container);

  return {
    doc,
    win,
    store,
    drafts,
    draftSessionStorage,
    overlays,
    container,
    bannerContainer,
  };
}

// ============================================================================
// 1. 侧边栏游标分页、置顶双分区去重、搜索过滤与分页失败保留既有列表
// ============================================================================
test("M12-1: 侧边栏游标分页超 40 条、分页失败保留既有列表与温和重试、重命名/置顶写失败原子回滚", async () => {
  const h = createHarness({ role: "user" });

  const page1Regular = Array.from({ length: 40 }, (_, i) => ({
    cid: `cid_${i + 1}`,
    title: `历史会话 ${i + 1}`,
  }));
  const pinnedList = [
    { cid: "pin_1", title: "置顶架构讨论", pinned: true },
    { cid: "pin_2", title: "置顶部署记录", pinned: true },
  ];
  const page2Regular = Array.from({ length: 15 }, (_, i) => ({
    cid: `cid_${41 + i}`,
    title: `第二页会话 ${41 + i}`,
  }));
  const page3Regular = Array.from({ length: 5 }, (_, i) => ({
    cid: `cid_${56 + i}`,
    title: `第三页会话 ${56 + i}`,
  }));

  let page3FailOnce = true;
  let renameShouldFail = true;
  let pinShouldFail = true;
  const listCalls = [];

  const api = {
    async listConversations({ cursor = "", limit = 40, q = "" }) {
      listCalls.push({ cursor, limit, q });
      if (q === "架构") {
        return {
          pinnedItems: [pinnedList[0]],
          items: [],
          nextCursor: null,
          hasMore: false,
        };
      }
      if (q === "不存在关键词") {
        return { pinnedItems: [], items: [], nextCursor: null, hasMore: false };
      }
      if (!cursor) {
        return {
          pinnedItems: pinnedList,
          items: [...page1Regular, { cid: "temp_leak_1", title: "不应出现的临时会话", isTemp: true }],
          nextCursor: "cursor_p2",
          hasMore: true,
        };
      }
      if (cursor === "cursor_p2") {
        // 刻意不返回 pinnedItems，验证不会误清既有置顶区
        return {
          items: [...page2Regular, pinnedList[0]],
          nextCursor: "cursor_p3",
          hasMore: true,
        };
      }
      if (cursor === "cursor_p3") {
        if (page3FailOnce) {
          page3FailOnce = false;
          throw new ApiError("Gateway Timeout", {
            status: 504,
            code: "UPSTREAM_TIMEOUT",
            adminDetail: "socks5h://127.0.0.1:10808 timed out",
          });
        }
        return {
          items: page3Regular,
          nextCursor: null,
          hasMore: false,
        };
      }
      return { items: [], pinnedItems: [], nextCursor: null, hasMore: false };
    },
    async renameConversation() {
      if (renameShouldFail) {
        throw new ApiError("Rename failed", { status: 503, code: "UPSTREAM_BUSY" });
      }
      return { ok: true };
    },
    async pinConversation() {
      if (pinShouldFail) {
        throw new ApiError("Pin failed", { status: 503, code: "UPSTREAM_BUSY" });
      }
      return { ok: true };
    },
    async disposeTempChat() {
      return { ok: true, disposed: true };
    },
  };

  const sidebar = createSidebar({
    container: h.container,
    bannerContainer: h.bannerContainer,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    win: h.win,
    searchDebounceMs: 0,
  });

  await sidebar.mount();

  // 第 1 页：40 条常规 + 2 条置顶（临时会话已被过滤）
  assert.equal(h.store.getState().pinnedConversations.length, 2);
  assert.equal(h.store.getState().conversations.length, 40);
  assert.equal(h.store.getState().conversationsHasMore, true);
  assert.equal(h.store.getState().conversationsCursor, "cursor_p2");

  // 第 2 页：游标追加至 55 条常规，置顶区 2 条完整保留且不重复进入近期区
  const p2 = await sidebar.loadMoreConversations();
  assert.equal(p2.ok, true);
  assert.equal(p2.appended, 15);
  assert.equal(h.store.getState().conversations.length, 55);
  assert.equal(h.store.getState().pinnedConversations.length, 2);
  assert.equal(h.store.getState().conversationsCursor, "cursor_p3");

  // 第 3 页首次失败：既有 55 条常规 + 2 条置顶 100% 完整保留，底部呈现温和中文错态条与“点击重试”
  const p3Fail = await sidebar.loadMoreConversations();
  assert.equal(p3Fail.ok, false);
  assert.equal(h.store.getState().conversations.length, 55);
  assert.equal(h.store.getState().pinnedConversations.length, 2);
  assert.equal(h.store.getState().conversationsCursor, "cursor_p3");
  assert.equal(h.store.getState().conversationsHasMore, true);

  const errStrip = h.container.querySelector('[data-sidebar-pagination-error="true"]');
  assert.ok(errStrip, "分页失败应在底部渲染温和中文错态条");
  assert.equal(errStrip.textContent.includes("10808"), false, "普通用户界面禁止暴露底层 10808 诊断");
  const retryBtn = h.container.querySelector('[data-sidebar-retry="true"]');
  assert.ok(retryBtn);
  assert.equal(retryBtn.textContent, UI_COPY.feedback.clickToRetry);

  // 点击重试成功补齐第 3 页（总计 60 条常规 + 2 条置顶）
  const p3Ok = await sidebar.retryLoadMore();
  assert.equal(p3Ok.ok, true);
  assert.equal(h.store.getState().conversations.length, 60);
  assert.equal(h.store.getState().pinnedConversations.length, 2);
  assert.equal(h.store.getState().conversationsHasMore, false);
  assert.equal(h.container.querySelector('[data-sidebar-pagination-error="true"]'), null);

  // 重命名写失败自动原子回滚
  const renameRes = await sidebar.renameConversation("cid_1", "新名称");
  assert.equal(renameRes.ok, false);
  assert.equal(renameRes.rolledBack, true);
  assert.equal(h.store.getState().conversations.find((c) => c.cid === "cid_1").title, "历史会话 1");
  assert.ok(
    h.overlays.getActiveToasts().some((t) => t.message === UI_COPY.feedback.actionRollback),
  );

  // 置顶切换写失败自动原子回滚
  const pinRes = await sidebar.togglePinConversation("cid_1");
  assert.equal(pinRes.ok, false);
  assert.equal(pinRes.rolledBack, true);
  assert.equal(h.store.getState().pinnedConversations.length, 2);
  assert.equal(h.store.getState().conversations.length, 60);

  // 实时搜索与无匹配空态
  await sidebar.setSearchQuery("不存在关键词", { immediate: true });
  const emptySearch = h.container.querySelector('[data-sidebar-empty="search"]');
  assert.ok(emptySearch);
  assert.equal(emptySearch.textContent, UI_COPY.emptyStates.noSearchMatch);

  // 纯函数 partitionConversations 跨区去重与过滤临时对话
  const part = partitionConversations(
    [{ cid: "a", title: "A" }],
    [{ cid: "a", title: "A dup" }, { cid: "temp_x", title: "T" }, { cid: "b", title: "B" }],
  );
  assert.equal(part.pinned.length, 1);
  assert.equal(part.recent.length, 1);
  assert.equal(part.recent[0].cid, "b");

  sidebar.destroy();
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 2. 临时对话隐私横幅、零 draft-store 写入、离开与 pagehide 自动幂等销毁
// ============================================================================
test("M12-2: 临时对话无痕横幅、严禁写入 draft-store、切换/关闭/pagehide 自动幂等销毁", async () => {
  const h = createHarness({ role: "user" });
  const disposedCalls = [];

  const api = {
    async listConversations() {
      return {
        pinnedItems: [],
        items: [{ cid: "c_regular_1", title: "常规会话 1" }],
        nextCursor: null,
        hasMore: false,
      };
    },
    async disposeTempChat(tempId, opts) {
      disposedCalls.push({ tempId, useBeacon: Boolean(opts?.useBeacon) });
      return { ok: true, disposed: true };
    },
    async logout() {
      return { ok: true };
    },
  };

  const sidebar = createSidebar({
    container: h.container,
    bannerContainer: h.bannerContainer,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    win: h.win,
  });

  await sidebar.mount();

  // 进入临时对话 1
  const { tempId: t1 } = await sidebar.enterTempChat("temp_case_01");
  assert.equal(t1, "temp_case_01");
  assert.equal(h.store.getState().isTemporary, true);

  // 顶部横幅显示精确中文无痕提醒
  const banner = h.bannerContainer.querySelector('[data-temp-chat-banner="true"]');
  assert.ok(banner);
  assert.equal(
    banner.querySelector(".gem-ws-temp-banner-text").textContent,
    UI_COPY.emptyStates.tempChatBanner,
  );

  // 验证 draft-store 严禁写入临时对话草稿
  const draftRes = h.drafts.saveInputText(t1, "敏感无痕草稿内容");
  assert.equal(draftRes.saved, false);
  assert.equal(draftRes.skippedTemporary, true);
  assert.deepEqual(h.draftSessionStorage.dump(), {});

  // 切入二级视图 -> 免拦并立即幂等销毁 t1
  const navRes = await sidebar.navigateToView("library");
  assert.equal(navRes.allowed, true);
  assert.equal(disposedCalls.length, 1);
  assert.deepEqual(disposedCalls[0], { tempId: "temp_case_01", useBeacon: false });

  // 重复调用销毁同 tempId 严格幂等不重复发网
  const dup = await sidebar.disposeActiveTempChat({ tempId: "temp_case_01" });
  assert.deepEqual(dup, { ok: true, disposed: true, tempId: "temp_case_01" });
  assert.equal(disposedCalls.length, 1);

  // 进入临时对话 2 并点击横幅关闭按钮
  await sidebar.enterTempChat("temp_case_02");
  const closeBtn = h.bannerContainer.querySelector('[data-temp-banner-close="true"]');
  assert.ok(closeBtn);
  closeBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(disposedCalls.length, 2);
  assert.deepEqual(disposedCalls[1], { tempId: "temp_case_02", useBeacon: false });
  assert.equal(h.store.getState().isTemporary, false);

  // 进入临时对话 3 并触发 window pagehide -> 携带 useBeacon: true 幂等销毁
  await sidebar.enterTempChat("temp_case_03");
  h.win.dispatchEvent("pagehide");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(disposedCalls.length, 3);
  assert.deepEqual(disposedCalls[2], { tempId: "temp_case_03", useBeacon: true });

  // 退出登录时若处于临时对话也会自动幂等销毁并清空草稿与会话
  await sidebar.enterTempChat("temp_case_04");
  h.drafts.saveInputText("c_regular_1", "待清草稿");
  const logoutRes = await sidebar.logout();
  assert.equal(logoutRes.ok, true);
  assert.equal(disposedCalls.length, 4);
  assert.equal(disposedCalls[3].tempId, "temp_case_04");
  assert.equal(h.store.getState().user, null);
  assert.deepEqual(h.draftSessionStorage.dump(), {});

  sidebar.destroy();
  assert.equal(h.win.getListenerCount("pagehide"), 0, "destroy 后必须解绑 pagehide 监听");
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 3. 个性化定制直达 saved-info、管理员入口按 role 隐藏、三态主题与浮层 Esc 收起
// ============================================================================
test("M12-3: 个性化定制正确跳转 saved-info、管理员入口按 role 严格隐藏/显示与浮层 LIFO", async () => {
  const h = createHarness({ role: "user" });
  const api = {
    async listConversations() {
      return {
        pinnedItems: [],
        items: [{ cid: "c1", title: "测试会话" }],
        nextCursor: null,
        hasMore: false,
      };
    },
    async disposeTempChat() {
      return { ok: true, disposed: true };
    },
  };

  const sidebar = createSidebar({
    container: h.container,
    bannerContainer: h.bannerContainer,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    win: h.win,
  });

  await sidebar.mount();

  // 普通用户绝不渲染管理控制台且编程跳转被拦截
  assert.equal(isAdminRole(h.store.getState().user), false);
  assert.equal(
    getVisibleNavItems(h.store.getState().user).some((i) => i.key === "admin"),
    false,
  );
  assert.equal(h.container.querySelector('[data-nav-key="admin"]'), null);
  const denied = await sidebar.navigateToView("admin");
  assert.equal(denied.allowed, false);
  assert.notEqual(h.store.getState().view, "admin");

  // 侧边栏保留官方一级入口（我的内容 / 图像创作 / 定时任务 / 笔记本），其余非一级项仍支持路由解析兼容跳转
  assert.ok(
    h.container.querySelector('[data-nav-key="scheduled"]'),
    "侧边栏应展示“定时任务”一级入口",
  );
  assert.equal(resolveNavTargetView("scheduled"), "scheduled");
  assert.equal(resolveNavTargetView("personalization"), "saved-info");
  for (const removedKey of ["daily-brief", "gems", "extensions", "personalization"]) {
    assert.equal(
      h.container.querySelector(`[data-nav-key="${removedKey}"]`),
      null,
      `侧边栏严禁展示已移除红框项 ${removedKey}`,
    );
  }
  h.store.setUnreadScheduledCount(2);
  const schedBadge = h.container.querySelector('[data-scheduled-unread-badge="2"]');
  assert.ok(schedBadge, "存在未读定时任务送达结果时侧边栏应展示未读角标");
  h.store.setUnreadScheduledCount(0);
  assert.equal(h.container.querySelector('[data-scheduled-unread-badge]'), null);
  const persNav = await sidebar.navigateToView("personalization");
  assert.equal(persNav.allowed, true);
  assert.equal(h.store.getState().view, "saved-info");

  // 切换为管理员角色后显现并放行管理控制台
  h.store.setUser({ id: "u_admin", username: "root_admin", role: "admin" });
  assert.ok(h.container.querySelector('[data-nav-key="admin"]'));
  const allowed = await sidebar.navigateToView("admin");
  assert.equal(allowed.allowed, true);
  assert.equal(h.store.getState().view, "admin");

  // 三态主题切换
  sidebar.setThemeMode("dark");
  assert.equal(h.store.getState().themeMode, "dark");
  assert.equal(h.doc.documentElement.classList.contains("dark"), true);
  sidebar.setThemeMode("light");
  assert.equal(h.store.getState().themeMode, "light");
  assert.equal(h.doc.documentElement.classList.contains("dark"), false);
  sidebar.setThemeMode("system");
  assert.equal(h.store.getState().themeMode, "system");

  // 单项操作菜单、设置菜单与移动端抽屉均托管于 overlayManager 且支持 Esc LIFO 收起
  sidebar.setMobileDrawerOpen(true);
  assert.equal(h.overlays.has(SIDEBAR_DRAWER_OVERLAY_ID), true);
  sidebar.openConversationMenu("c1");
  assert.equal(h.overlays.has(SIDEBAR_ITEM_MENU_OVERLAY_ID), true);
  assert.equal(h.overlays.getTop().type, OVERLAY_TYPES.POPOVER);

  await h.overlays.handleKeydown({ key: "Escape" });
  assert.equal(h.overlays.has(SIDEBAR_ITEM_MENU_OVERLAY_ID), false);
  assert.equal(h.overlays.has(SIDEBAR_DRAWER_OVERLAY_ID), true);

  await h.overlays.handleKeydown({ key: "Escape" });
  assert.equal(h.overlays.has(SIDEBAR_DRAWER_OVERLAY_ID), false);
  assert.equal(h.store.getState().mobileDrawerOpen, false);

  // 打开重命名模态框与设置菜单并按 Esc 收起
  sidebar.openRenameModal("c1");
  assert.equal(h.overlays.has(SIDEBAR_RENAME_MODAL_OVERLAY_ID), true);
  await h.overlays.handleKeydown({ key: "Escape" });
  assert.equal(h.overlays.has(SIDEBAR_RENAME_MODAL_OVERLAY_ID), false);

  sidebar.openSettingsMenu();
  assert.equal(h.overlays.has(SIDEBAR_SETTINGS_MENU_OVERLAY_ID), true);
  await h.overlays.handleKeydown({ key: "Escape" });
  assert.equal(h.overlays.has(SIDEBAR_SETTINGS_MENU_OVERLAY_ID), false);

  sidebar.destroy();
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 4. 三大高危删除强制走 M07 confirmHighRiskAction（取消零副作用）与内置 Gem 保护
// ============================================================================
test("M12-4: 删除对话、删除定时任务、删除自定义 Gem 必须走 confirmHighRiskAction 且取消零请求", async () => {
  const h = createHarness({ role: "user" });
  const deletedConvs = [];
  const deletedTasks = [];
  const deletedGems = [];
  const deletedSaved = [];
  let failDeleteConv = false;

  const api = {
    async listConversations() {
      return {
        pinnedItems: [],
        items: [{ cid: "c_del_1", title: "待删对话" }],
        nextCursor: null,
        hasMore: false,
      };
    },
    async deleteConversation(cid) {
      deletedConvs.push(cid);
      if (failDeleteConv) {
        throw new ApiError("Delete failed", { status: 503, code: "UPSTREAM_BUSY" });
      }
      return { ok: true };
    },
    async listScheduledTasks() {
      return {
        items: [
          {
            id: "sched_1",
            title: "每日简报任务",
            prompt: "汇总科技动态",
            schedule: "每天 08:00",
            enabled: true,
            status: "active",
          },
        ],
      };
    },
    async deleteScheduledTask(id) {
      deletedTasks.push(id);
      return { ok: true };
    },
    async listGems() {
      return {
        builtIn: [{ id: "gem_builtin_1", gemId: "gem_builtin_1", name: "代码专家", isBuiltIn: true }],
        custom: [{ id: "gem_custom_1", gemId: "gem_custom_1", name: "周报助手", isBuiltIn: false }],
      };
    },
    async deleteGem(id) {
      deletedGems.push(id);
      return { ok: true };
    },
    async listSavedInfo() {
      return { items: [{ id: "info_1", content: "偏好简洁回复", enabled: true }] };
    },
    async deleteSavedInfo(id) {
      deletedSaved.push(id);
      return { ok: true };
    },
  };

  const sidebar = createSidebar({
    container: h.container,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    win: h.win,
  });
  await sidebar.mount();

  // (A) 删除对话：按 Esc 取消 -> 零网络调用且列表保留
  const delConvEscPromise = sidebar.deleteConversation("c_del_1");
  assert.equal(h.overlays.getTop().type, OVERLAY_TYPES.CONFIRM);
  assert.equal(h.overlays.getTop().meta.actionKey, "deleteConversation");
  await h.overlays.handleKeydown({ key: "Escape" });
  const delConvEscRes = await delConvEscPromise;
  assert.deepEqual(delConvEscRes, { confirmed: false, ok: false });
  assert.equal(deletedConvs.length, 0);
  assert.equal(h.store.getState().conversations.length, 1);

  // 删除对话确认后写失败 -> 原子回滚恢复对话
  failDeleteConv = true;
  const delConvFailPromise = sidebar.deleteConversation("c_del_1");
  h.overlays.resolveActiveConfirm(true);
  const delConvFailRes = await delConvFailPromise;
  assert.equal(delConvFailRes.confirmed, true);
  assert.equal(delConvFailRes.ok, false);
  assert.equal(delConvFailRes.rolledBack, true);
  assert.equal(h.store.getState().conversations.length, 1);

  // 删除对话确认成功 -> 调用 DELETE 并清理草稿
  failDeleteConv = false;
  h.drafts.saveInputText("c_del_1", "未发送草稿");
  const delConvOkPromise = sidebar.deleteConversation("c_del_1");
  h.overlays.resolveActiveConfirm(true);
  const delConvOkRes = await delConvOkPromise;
  assert.deepEqual(delConvOkRes, { confirmed: true, ok: true });
  assert.equal(h.store.getState().conversations.length, 0);
  assert.equal(h.drafts.loadDraft("c_del_1").text, "");

  // (B) 删除定时任务：取消 -> 零调用；确认 -> 调用 1 次
  const secHost = h.doc.createElement("div");
  h.doc.body.appendChild(secHost);
  const secondary = createSecondaryViews({
    container: secHost,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    initialView: "scheduled",
  });
  await secondary.mount();

  const delTaskCancelPromise = secondary.deleteScheduledTask("sched_1");
  assert.equal(h.overlays.getTop().meta.actionKey, "deleteScheduledTask");
  h.overlays.resolveActiveConfirm(false);
  const delTaskCancelRes = await delTaskCancelPromise;
  assert.deepEqual(delTaskCancelRes, { confirmed: false, ok: false });
  assert.equal(deletedTasks.length, 0);

  const delTaskOkPromise = secondary.deleteScheduledTask("sched_1");
  h.overlays.resolveActiveConfirm(true);
  const delTaskOkRes = await delTaskOkPromise;
  assert.deepEqual(delTaskOkRes, { confirmed: true, ok: true });
  assert.deepEqual(deletedTasks, ["sched_1"]);

  // (C) 删除 Gem：内置 Gem 直接拒绝（403）且不弹框；自定义 Gem 取消零调用、确认调用 1 次并清空 activeGemId
  const persHost = h.doc.createElement("div");
  h.doc.body.appendChild(persHost);
  const personalization = createPersonalizationViews({
    container: persHost,
    store: h.store,
    overlays: h.overlays,
    api,
    doc: h.doc,
    initialView: "gems",
  });
  await personalization.mount();

  const builtInDel = await personalization.deleteGem("gem_builtin_1");
  assert.equal(builtInDel.confirmed, false);
  assert.equal(builtInDel.ok, false);
  assert.equal(builtInDel.error.code, "FORBIDDEN");
  assert.equal(deletedGems.length, 0);

  h.store.setActiveGem("gem_custom_1");
  const delGemCancelPromise = personalization.deleteGem("gem_custom_1");
  assert.equal(h.overlays.getTop().meta.actionKey, "deleteGem");
  h.overlays.resolveActiveConfirm(false);
  assert.deepEqual(await delGemCancelPromise, { confirmed: false, ok: false });
  assert.equal(deletedGems.length, 0);

  const delGemOkPromise = personalization.deleteGem("gem_custom_1");
  h.overlays.resolveActiveConfirm(true);
  assert.deepEqual(await delGemOkPromise, { confirmed: true, ok: true });
  assert.deepEqual(deletedGems, ["gem_custom_1"]);
  assert.equal(h.store.getState().activeGemId, null);

  // 非高危操作：删除已保存的信息不弹高危确认弹窗
  await personalization.setView("saved-info");
  const delSavedRes = await personalization.deleteSavedInfo("info_1");
  assert.equal(delSavedRes.ok, true);
  assert.deepEqual(deletedSaved, ["info_1"]);

  sidebar.destroy();
  secondary.destroy();
  personalization.destroy();
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 5. 四大高频二级视图（我的内容、图像创作台、定时任务、每日简报）全链路与回滚
// ============================================================================
test("M12-5: 我的内容、图像创作台（参考图流式上传/取消/重试与 POST SSE 防串台）、定时任务与每日简报全链路", async () => {
  const h = createHarness({ role: "user", userId: "u_studio_1" });
  const jumpedCids = [];
  const openedCanvases = [];
  const cancelledUploads = [];
  const uploadIdsSeen = [];
  const stopCalls = [];
  const studioSseOptsSeen = [];

  let libraryFailNext = false;
  let scheduledToggleFail = true;
  let briefRefreshFail = true;
  let firstUploadShouldFail = true;

  const customLightbox = createLightbox({
    overlayManager: h.overlays,
    doc: h.doc,
    appStore: h.store,
    draftStore: h.drafts,
  });

  const api = {
    async getLibrary({ filter }) {
      if (libraryFailNext) {
        throw new ApiError("Busy", { status: 503, code: "UPSTREAM_BUSY" });
      }
      const all = [
        {
          itemId: "lib_img_1",
          mediaId: "med_img_1",
          kind: "image",
          title: "赛博夜景",
          streamUrl: "/api/gemini/media/tok_img_1",
          cid: "cid_origin_1",
        },
        {
          itemId: "lib_doc_1",
          kind: "document",
          title: "架构方案.pdf",
          subtitle: "系统设计文档",
          cid: "cid_origin_2",
        },
        {
          itemId: "lib_canv_1",
          canvasId: "canv_1",
          kind: "canvas",
          title: "React 仪表盘",
          language: "html",
          cid: "cid_origin_3",
        },
      ];
      return {
        items: filter === "all" ? all : all.filter((i) => i.kind === filter),
      };
    },
    async getImagesStudio() {
      return {
        items: [
          {
            mediaId: "med_port_1",
            kind: "image",
            streamUrl: "/api/gemini/media/tok_port_1",
            alt: "既有作品 1",
            prompt: "夕阳海面",
            cid: "cid_port_1",
          },
        ],
      };
    },
    uploadFileStream(file, { uploadId, onProgress }) {
      uploadIdsSeen.push(uploadId);
      let resolveFn;
      let rejectFn;
      let aborted = false;
      const promise = new Promise((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      });

      if (file.name === "cancel_me.png") {
        onProgress?.({ uploadId, loaded: 50, total: 100, percent: 50, label: formatUploadProgress(50) });
      } else if (file.name === "flaky.png" && firstUploadShouldFail) {
        firstUploadShouldFail = false;
        setTimeout(() => {
          if (!aborted) {
            rejectFn(new ApiError("Timeout", { status: 504, code: "UPSTREAM_TIMEOUT" }));
          }
        }, 5);
      } else {
        setTimeout(() => {
          if (!aborted) {
            onProgress?.({ uploadId, loaded: 100, total: 100, percent: 100, label: formatUploadProgress(100) });
            resolveFn({ ok: true, uploadId, uploadPath: `/upload/google/${uploadId}` });
          }
        }, 5);
      }

      return {
        uploadId,
        promise,
        async cancel() {
          aborted = true;
          cancelledUploads.push(uploadId);
          rejectFn(new ApiError("Cancelled", { cancelled: true }));
        },
      };
    },
    async cancelFileUpload(uploadId) {
      cancelledUploads.push(uploadId);
      return { ok: true, cancelled: true };
    },
    generateStudioImage(payload, streamOpts) {
      studioSseOptsSeen.push({ payload, allowReconnect: streamOpts.allowReconnect });
      let aborted = false;
      let resolveDone;
      const done = new Promise((resolve) => {
        resolveDone = resolve;
      });

      setTimeout(() => {
        if (aborted) return;
        // 故意注入串台事件（错误 userId 与错误 requestId），应被 validateEvent 静默丢弃
        const badUser = {
          userId: "other_user",
          requestId: payload.requestId,
          media: [{ mediaId: "med_bad_u", kind: "image", streamUrl: "/api/gemini/media/tok_bad_u" }],
        };
        if (streamOpts.validateEvent(badUser)) {
          streamOpts.onEvent({ event: "media", data: badUser });
        }
        const badReq = {
          userId: "u_studio_1",
          requestId: "wrong_req_id",
          media: [{ mediaId: "med_bad_r", kind: "image", streamUrl: "/api/gemini/media/tok_bad_r" }],
        };
        if (streamOpts.validateEvent(badReq)) {
          streamOpts.onEvent({ event: "media", data: badReq });
        }

        // 正常排队与流式图像事件
        const queueEv = { userId: "u_studio_1", requestId: payload.requestId, ahead: 2 };
        if (streamOpts.validateEvent(queueEv)) {
          streamOpts.onEvent({ event: "queue", data: queueEv });
        }
        const okMedia = {
          userId: "u_studio_1",
          requestId: payload.requestId,
          media: [
            {
              mediaId: "med_new_gen_1",
              kind: "image",
              streamUrl: "/api/gemini/media/tok_new_gen_1",
              prompt: payload.prompt,
            },
          ],
        };
        if (streamOpts.validateEvent(okMedia)) {
          streamOpts.onEvent({ event: "media", data: okMedia });
        }
        const doneEv = { userId: "u_studio_1", requestId: payload.requestId, stopped: false };
        if (streamOpts.validateEvent(doneEv)) {
          streamOpts.onDone?.(doneEv);
        }
        resolveDone();
      }, 10);

      return {
        abort() {
          aborted = true;
          resolveDone();
        },
        done,
      };
    },
    async stopGeneration(payload) {
      stopCalls.push(payload);
      return { ok: true };
    },
    async listScheduledTasks() {
      return {
        items: [
          {
            id: "st_1",
            title: "晨报汇总",
            prompt: "生成每日晨报",
            schedule: "每天 08:00",
            enabled: true,
            status: "active",
          },
        ],
      };
    },
    async createScheduledTask(payload) {
      return { task: { id: "st_new", ...payload } };
    },
    async updateScheduledTask(id, patch) {
      if (scheduledToggleFail) {
        throw new ApiError("Update failed", { status: 503, code: "UPSTREAM_BUSY" });
      }
      return { task: { id, ...patch } };
    },
    async getDailyBrief() {
      return {
        brief: {
          title: "今日科技简报",
          summary: "核心要点概览",
          isEmpty: false,
          sections: [{ id: "s1", title: "AI 进展", summary: "多模态纯流式升级", cid: "cid_brief_1" }],
          citations: [{ index: 1, title: "Google AI", url: "https://ai.google.dev", domain: "ai.google.dev" }],
        },
      };
    },
    async refreshDailyBrief() {
      if (briefRefreshFail) {
        throw new ApiError("Upstream busy", { status: 503, code: "UPSTREAM_BUSY" });
      }
      return {
        brief: {
          title: "已刷新今日简报",
          summary: "最新摘要",
          isEmpty: false,
          sections: [],
          citations: [],
        },
      };
    },
  };

  const secondary = createSecondaryViews({
    container: h.container,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    lightbox: customLightbox,
    doc: h.doc,
    initialView: "library",
    onJumpToChat: ({ cid }) => jumpedCids.push(cid),
    onOpenCanvas: ({ canvas }) => openedCanvases.push(canvas),
  });

  await secondary.mount();

  // 1) 我的内容：6 类筛选 + 跳转原对话 + 打开画布 + 失败保留既有列表
  assert.deepEqual(LIBRARY_FILTERS, ["all", "image", "video", "audio", "document", "canvas"]);
  assert.equal(normalizeLibraryFilter("unknown"), "all");
  assert.equal(secondary.getState().library.items.length, 3);
  const jumpDocBtn = h.container.querySelector('[data-library-jump-cid="cid_origin_2"]');
  assert.ok(jumpDocBtn);
  jumpDocBtn.click();
  assert.deepEqual(jumpedCids, ["cid_origin_2"]);
  const openCanvasBtn = h.container.querySelector('[data-library-open-canvas="canv_1"]');
  assert.ok(openCanvasBtn);
  openCanvasBtn.click();
  assert.equal(openedCanvases.length, 1);
  assert.equal(openedCanvases[0].canvasId, "canv_1");

  libraryFailNext = true;
  const libFail = await secondary.loadLibrary({ force: true });
  assert.equal(libFail.ok, false);
  assert.equal(secondary.getState().library.items.length, 3, "我的内容刷新失败必须保留既有已加载条目");
  assert.ok(h.container.querySelector('[data-view-retry="true"]'));

  // 2) 图像创作台：从灯箱/viewParams 自动预载参考图 + 流式上传取消与重试（新 uploadId）+ POST SSE 防串台
  await secondary.setView("images", {
    referenceImage: {
      mediaId: "med_port_1",
      mediaToken: "tok_port_1",
      streamUrl: "/api/gemini/media/tok_port_1",
      kind: "image",
      name: "夕阳海面.png",
    },
  });
  assert.equal(secondary.getState().images.references.length, 1);
  assert.equal(secondary.getState().images.references[0].mediaToken, "tok_port_1");

  secondary.setStudioPrompt("水彩风格的未来城市日出");
  secondary.setStudioAspectRatio("16:9");
  secondary.setStudioStyle("watercolor");

  // 取消正在流式上传的参考图：仅移除对应胶囊，完整保留提示词与既有参考图
  const cancelUploadPromise = secondary.uploadReferenceFile({
    name: "cancel_me.png",
    type: "image/png",
    size: 1024,
  });
  const cancellingRef = secondary.getState().images.references.find((r) => r.name === "cancel_me.png");
  assert.ok(cancellingRef);
  await secondary.cancelReferenceUpload(cancellingRef.uploadId);
  await cancelUploadPromise;
  assert.equal(cancelledUploads.includes(cancellingRef.uploadId), true);
  assert.equal(secondary.getState().images.prompt, "水彩风格的未来城市日出");
  assert.equal(secondary.getState().images.references.length, 1);

  // 单文件失败后点击重新上传：分配全新 uploadId 并成功
  const failUpRes = await secondary.uploadReferenceFile({
    name: "flaky.png",
    type: "image/png",
    size: 2048,
  });
  assert.equal(failUpRes.ok, false);
  const failedId = failUpRes.uploadId;
  const retryUpRes = await secondary.retryReferenceUpload(failedId);
  assert.equal(retryUpRes.ok, true);
  assert.notEqual(retryUpRes.uploadId, failedId);

  // 验证 buildStudioGeneratePayload 仅输出媒体令牌与流式上传路径，零 base64
  const builtPayload = buildStudioGeneratePayload(secondary.getState().images);
  assert.equal(builtPayload.aspectRatio, "16:9");
  assert.equal(builtPayload.style, "watercolor");
  assert.equal(builtPayload.referenceImages.length, 1);
  assert.equal(builtPayload.uploads.length, 1);

  // 发起 POST SSE 生图：严禁 allowReconnect、丢弃串台帧、前置新图
  const genRes = await secondary.generateImage();
  assert.equal(genRes.ok, true);
  assert.equal(studioSseOptsSeen[0].allowReconnect, false);
  assert.equal(genRes.images.length, 1);
  assert.equal(genRes.images[0].mediaId, "med_new_gen_1");
  assert.equal(
    secondary.getState().images.items.some((i) => i.mediaId === "med_bad_u" || i.mediaId === "med_bad_r"),
    false,
    "串台事件必须静默丢弃",
  );
  assert.equal(secondary.getState().images.items[0].mediaId, "med_new_gen_1");

  // 停止正在进行的生图流：中止句柄、调用幂等 stopGeneration 并保留既有作品集与提示
  const stoppablePromise = secondary.generateImage();
  assert.equal(secondary.getState().images.generating, true);
  await secondary.stopImageGeneration();
  const stoppedRes = await stoppablePromise;
  assert.equal(stoppedRes.stopped, true);
  assert.equal(stopCalls.length, 1);
  assert.equal(secondary.getState().images.generating, false);
  assert.equal(secondary.getState().images.items[0].mediaId, "med_new_gen_1");
  assert.ok(
    h.overlays.getActiveToasts().some((t) => t.message === UI_COPY.streaming.stoppedRetained),
  );

  // 3) 定时任务：筛选 + 结构化模态框托管 + 启停写失败原子回滚 + 立即执行与未读结果跳转
  assert.deepEqual(SCHEDULED_FILTERS, ["all", "active", "paused"]);
  assert.equal(normalizeScheduledFilter("bad"), "all");
  await secondary.setView("scheduled");
  assert.equal(secondary.getState().scheduled.items.length, 1);
  secondary.openScheduledModal(null);
  assert.equal(h.overlays.has(SCHEDULED_MODAL_OVERLAY_ID), true);
  assert.ok(h.doc.body.querySelector('[data-scheduled-repeat-select="true"]'), "应渲染重复频率选择器");
  assert.ok(h.doc.body.querySelector('[data-scheduled-time-input="true"]'), "应渲染精确到分时间选择器");
  await h.overlays.handleKeydown({ key: "Escape" });
  assert.equal(h.overlays.has(SCHEDULED_MODAL_OVERLAY_ID), false);

  const toggleFailRes = await secondary.toggleScheduledTask("st_1");
  assert.equal(toggleFailRes.ok, false);
  assert.equal(toggleFailRes.rolledBack, true);
  assert.equal(secondary.getState().scheduled.items[0].enabled, true);
  assert.equal(secondary.getState().scheduled.items[0].status, "active");

  // 4) 每日简报：真实渲染 + 刷新失败 100% 保留先前已展示简报并提供原地重试
  await secondary.setView("daily-brief");
  assert.equal(secondary.getState().dailyBrief.brief.title, "今日科技简报");
  const refreshFailRes = await secondary.refreshDailyBrief();
  assert.equal(refreshFailRes.ok, false);
  assert.equal(refreshFailRes.preservedExisting, true);
  assert.equal(secondary.getState().dailyBrief.brief.title, "今日科技简报");
  assert.ok(h.container.querySelector('[data-brief-retry="true"]'));

  briefRefreshFail = false;
  const refreshOkRes = await secondary.refreshDailyBrief();
  assert.equal(refreshOkRes.ok, true);
  assert.equal(secondary.getState().dailyBrief.brief.title, "已刷新今日简报");

  // 纯函数额外校验
  assert.equal(validateStudioSseEvent({ userId: "u1", requestId: "r1" }, { userId: "u1", requestId: "r1" }), true);
  assert.equal(validateStudioSseEvent({ userId: "u2", requestId: "r1" }, { userId: "u1", requestId: "r1" }), false);
  assert.equal(partitionLibraryItems([{ kind: "canvas", canvasId: "c1", title: "C" }]).canvasItems.length, 1);
  assert.ok(IMAGE_STUDIO_ASPECT_RATIOS.includes("16:9"));
  assert.ok(IMAGE_STUDIO_STYLES.some((s) => s.key === "cinematic"));
  assert.equal(SECONDARY_EXTENDED_COPY.startGenerate, "开始生成");

  secondary.destroy();
  await customLightbox.destroy();
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 6. 四大个性化视图（Gems、已保存信息、扩展应用、笔记本）与原子回滚
// ============================================================================
test("M12-6: 四大个性化视图 CRUD、使用此助手对话、扩展开关原子回滚与笔记本挂载", async () => {
  const h = createHarness({ role: "user" });
  h.store.setActiveConversation("cid_current_chat");

  const startedGems = [];
  const attachedEvents = [];
  let extFailOnce = true;
  let savedToggleFailOnce = true;

  const api = {
    async listGems() {
      return {
        builtIn: [{ id: "g_bi", gemId: "g_bi", name: "写作教练", isBuiltIn: true }],
        custom: [{ id: "g_cu", gemId: "g_cu", name: "译者助手", instructions: "精准中英互译", isBuiltIn: false }],
      };
    },
    async createGem(payload) {
      return { gem: { id: "g_new", gemId: "g_new", ...payload, isBuiltIn: false } };
    },
    async updateGem(id, patch) {
      return { gem: { id, gemId: id, ...patch, isBuiltIn: false } };
    },
    async listSavedInfo() {
      return {
        items: [{ id: "si_1", content: "代码注释统一用中文", enabled: true }],
      };
    },
    async createSavedInfo(payload) {
      return { item: { id: "si_2", ...payload } };
    },
    async updateSavedInfo(id, patch) {
      if (savedToggleFailOnce) {
        savedToggleFailOnce = false;
        throw new ApiError("Write failed", { status: 503, code: "UPSTREAM_BUSY" });
      }
      return { item: { id, ...patch } };
    },
    async listExtensions() {
      return {
        items: [
          { id: "ext_ws", key: "workspace", name: "Google Workspace", enabled: true },
          { id: "ext_yt", key: "youtube", name: "YouTube", enabled: false },
        ],
      };
    },
    async toggleExtension(id, enabled) {
      if (extFailOnce) {
        extFailOnce = false;
        throw new ApiError("Toggle failed", { status: 503, code: "UPSTREAM_BUSY" });
      }
      return { extension: { id, enabled } };
    },
    async listNotebooks() {
      return {
        items: [
          {
            id: "nb_1",
            notebookId: "nb_1",
            title: "季度产品研究",
            description: "核心调研材料",
            sourceCount: 2,
            sources: [
              { sourceId: "src_1", title: "访谈纪要", summary: "用户最关注流式速度" },
              { sourceId: "src_2", title: "竞品对比", summary: "多图与画布体验分析" },
            ],
          },
        ],
      };
    },
    async createNotebook(payload) {
      return { notebook: { id: "nb_new", notebookId: "nb_new", ...payload } };
    },
    async attachNotebookSource(id, { cid }) {
      return {
        ok: true,
        notebookId: id,
        cid,
        attachedCount: 2,
        attachedSources: [{ sourceId: "src_1", title: "访谈纪要" }],
        contextSummary: "访谈纪要：用户最关注流式速度",
      };
    },
  };

  const pv = createPersonalizationViews({
    container: h.container,
    store: h.store,
    overlays: h.overlays,
    api,
    doc: h.doc,
    initialView: "personalization", // 归一化到 saved-info
    onStartGemChat: (info) => startedGems.push(info),
    onAttachNotebook: (info) => attachedEvents.push(info),
  });

  assert.equal(normalizePersonalizationView("personalization"), "saved-info");
  await pv.mount();
  assert.equal(pv.getState().view, "saved-info");

  // 已保存的信息：启停写失败原子回滚 -> 再次切换成功
  const siFail = await pv.toggleSavedInfo("si_1");
  assert.equal(siFail.ok, false);
  assert.equal(siFail.rolledBack, true);
  assert.equal(pv.getState().savedInfo.items[0].enabled, true);

  const siOk = await pv.toggleSavedInfo("si_1");
  assert.equal(siOk.ok, true);
  assert.equal(pv.getState().savedInfo.items[0].enabled, false);

  pv.openSavedInfoModal(null);
  assert.equal(h.overlays.has(SAVED_INFO_MODAL_OVERLAY_ID), true);
  pv.closeSavedInfoModal();

  // Gems 助手：分区浏览 + 新建模态框 + “使用此助手对话”携带 gemId 进入新对话
  await pv.setView("gems");
  assert.equal(pv.getState().gems.builtIn.length, 1);
  assert.equal(pv.getState().gems.custom.length, 1);
  pv.openGemModal(null);
  assert.equal(h.overlays.has(GEM_MODAL_OVERLAY_ID), true);
  const createdGem = await pv.submitGemForm({
    name: "SQL 优化师",
    description: "审查索引与执行计划",
    instructions: "输出可执行的 SQL 优化建议",
  });
  assert.equal(createdGem.ok, true);
  assert.equal(h.overlays.has(GEM_MODAL_OVERLAY_ID), false);

  const chatRes = pv.startChatWithGem("g_new");
  assert.deepEqual(chatRes, { ok: true, gemId: "g_new" });
  assert.equal(h.store.getState().activeGemId, "g_new");
  assert.equal(h.store.getState().view, "chat");
  assert.equal(startedGems.length, 1);

  // 扩展应用：开关写失败精确原子回滚 -> 重试成功
  await pv.setView("extensions");
  const extFail = await pv.toggleExtension("ext_yt");
  assert.equal(extFail.ok, false);
  assert.equal(extFail.rolledBack, true);
  assert.equal(pv.getState().extensions.items.find((e) => e.id === "ext_yt").enabled, false);

  const extOk = await pv.toggleExtension("ext_yt");
  assert.equal(extOk.ok, true);
  assert.equal(pv.getState().extensions.items.find((e) => e.id === "ext_yt").enabled, true);

  // 笔记本：真实新建模态框 + 来源摘要预览 + 挂载到当前对话
  h.store.setActiveConversation("cid_current_chat");
  await pv.setView("notebooks");
  pv.openNotebookModal();
  assert.equal(h.overlays.has(NOTEBOOK_MODAL_OVERLAY_ID), true);
  const nbCreate = await pv.submitNotebookForm({
    title: "2026 路线图",
    description: "产品规划",
    sources: [{ title: "Q1 目标" }],
  });
  assert.equal(nbCreate.ok, true);

  pv.selectNotebookPreview("nb_1");
  assert.ok(h.container.querySelector('[data-notebook-sources="nb_1"]'));

  const attachRes = await pv.attachNotebookToChat("nb_1");
  assert.equal(attachRes.ok, true);
  assert.equal(attachRes.attachedCount, 2);
  assert.equal(attachedEvents.length, 1);
  assert.equal(attachedEvents[0].cid, "cid_current_chat");
  assert.ok(
    h.overlays
      .getActiveToasts()
      .some((t) => t.message === PERSONALIZATION_EXTENDED_COPY.attachedToCurrentChat),
  );

  // partitionGems 去重与分区
  const pg = partitionGems([
    { id: "a", name: "A", isBuiltIn: true },
    { id: "a", name: "A dup", isBuiltIn: true },
    { id: "b", name: "B", isBuiltIn: false },
  ]);
  assert.equal(pg.builtIn.length, 1);
  assert.equal(pg.custom.length, 1);

  pv.destroy();
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 7. 全部 12 类空态严格复用 UI_COPY.emptyStates 中文引导语与直接行动入口
// ============================================================================
test("M12-7: 全部 12 类空态完整覆盖 UI_COPY.emptyStates 与直接行动入口", () => {
  const { doc } = createFakeDom();
  const expectedKeys = Object.keys(UI_COPY.emptyStates);
  assert.equal(expectedKeys.length, 12);

  for (const key of expectedKeys) {
    assert.ok(WORKSPACE_EMPTY_STATE_SPECS[key], `缺少空态规格: ${key}`);
    assert.equal(WORKSPACE_EMPTY_STATE_SPECS[key].message, UI_COPY.emptyStates[key]);

    let clicked = false;
    const card = renderWorkspaceEmptyState(doc, {
      emptyKey: key,
      onAction: () => {
        clicked = true;
      },
    });
    assert.ok(card);
    assert.equal(card.querySelector(".gem-ws-empty-message").textContent, UI_COPY.emptyStates[key]);
    const actionBtn = card.querySelector(`[data-empty-action="${key}"]`);
    if (WORKSPACE_EMPTY_STATE_SPECS[key].actionLabel) {
      assert.ok(actionBtn, `空态 ${key} 应提供直接行动入口`);
      actionBtn.click();
      assert.equal(clicked, true);
    }
  }

  assert.equal(SIDEBAR_NAV_ITEMS.length, 5);
  assert.deepEqual(
    SIDEBAR_NAV_ITEMS.map((i) => i.key),
    ["library", "images", "scheduled", "notebooks", "admin"],
  );
  assert.equal(resolveNavTargetView("personalization"), "saved-info");
});

// ============================================================================
// 8. 静态合规、安全与模块解耦校验
// ============================================================================
test("M12-8: 零 beforeunload、零原生对话框、零重复全局 Escape 监听、零禁止依赖与零存根扫描", async () => {
  const targetFiles = [
    "src/features/sidebar.js",
    "src/features/secondary-views.js",
    "src/features/personalization-views.js",
    "src/styles/workspace-views.css",
  ];

  const forbiddenPatterns = [
    { name: "beforeunload", re: /beforeunload|onbeforeunload/i },
    { name: "native dialog", re: /\b(?:alert|confirm|prompt)\s*\(/ },
    { name: "global keydown listener", re: /(?:window|document|win|doc)\.addEventListener\s*\(\s*["']keydown/ },
    { name: "TODO/FIXME stub", re: /\b(?:TODO|FIXME|XXX|HACK)\b/ },
    { name: "legacy inline/worker payload", re: /inlineFiles|fileToBase64|cloudflare-worker/ },
    {
      name: "forbidden sibling import",
      re: /(?:composer|task-panel|canvas-drawer|genui-sandbox|admin-console|remote-login-view|markdown-katex|rich-cards|turn-renderer|main)\.js/,
    },
  ];

  for (const rel of targetFiles) {
    const absPath = path.join(WEB_ROOT, rel);
    const content = await fs.readFile(absPath, "utf8");
    assert.ok(content.length > 200, `${rel} 内容不应为空`);
    for (const rule of forbiddenPatterns) {
      assert.equal(
        rule.re.test(content),
        false,
        `${rel} 违反静态合规规则 [${rule.name}]`,
      );
    }
  }
});

// ============================================================================
// 9. 侧边栏进阶：二页置顶归区、过期分页锁保护、防抖搜索聚焦保持与并发双条目非覆盖回滚
// ============================================================================
test("M12-9: 侧边栏二页置顶归区、过期分页失败不破锁、防抖搜索不悬空并保焦点、并发双条目原子回滚与移动遮罩", async () => {
  const h = createHarness({ role: "user" });

  let rejectStalePage;
  let resolveFreshPage;
  let pageCallIdx = 0;
  let resolveRename2;
  let rejectRename1;
  let resolvePin2;
  let rejectPin1;
  let resolveDelete1;

  const api = {
    async listConversations({ cursor = "", q = "" }) {
      if (q) {
        return { pinnedItems: [], items: [{ cid: "cid_q", title: `匹配 ${q}` }], nextCursor: null, hasMore: false };
      }
      if (!cursor) {
        return {
          pinnedItems: [{ cid: "pin_1", title: "已有置顶", pinned: true }],
          items: [
            { cid: "cid_1", title: "会话一" },
            { cid: "cid_2", title: "会话二" },
            { cid: "cid_3", title: "会话三" },
          ],
          nextCursor: "cur_2",
          hasMore: true,
        };
      }
      pageCallIdx += 1;
      if (cursor === "cur_2" && pageCallIdx === 1) {
        return {
          items: [
            { cid: "pin_p2", title: "二页置顶会话", pinned: true },
            { cid: "cid_4", title: "二页普通会话" },
          ],
          nextCursor: "cur_stale",
          hasMore: true,
        };
      }
      if (cursor === "cur_stale") {
        return new Promise((_, reject) => {
          rejectStalePage = reject;
        });
      }
      if (cursor === "cur_2" && pageCallIdx >= 3) {
        return new Promise((resolve) => {
          resolveFreshPage = resolve;
        });
      }
      return { items: [], pinnedItems: [], nextCursor: null, hasMore: false };
    },
    renameConversation(cid) {
      if (cid === "cid_1") {
        return new Promise((_, reject) => {
          rejectRename1 = reject;
        });
      }
      return new Promise((resolve) => {
        resolveRename2 = resolve;
      });
    },
    pinConversation(cid) {
      if (cid === "cid_1") {
        return new Promise((_, reject) => {
          rejectPin1 = reject;
        });
      }
      return new Promise((resolve) => {
        resolvePin2 = resolve;
      });
    },
    deleteConversation() {
      return new Promise((resolve) => {
        resolveDelete1 = resolve;
      });
    },
    async disposeTempChat() {
      return { ok: true, disposed: true };
    },
  };

  const sidebar = createSidebar({
    container: h.container,
    bannerContainer: h.bannerContainer,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    win: h.win,
    searchDebounceMs: 30,
  });

  await sidebar.mount();

  // 第 2 页返回带 pinned: true 的条目，必须归入置顶区而非降级至近期区
  const p2 = await sidebar.loadMoreConversations();
  assert.equal(p2.ok, true);
  assert.equal(p2.appended, 2);
  assert.equal(h.store.getState().pinnedConversations.some((c) => c.cid === "pin_p2"), true);
  assert.equal(h.store.getState().conversations.some((c) => c.cid === "pin_p2"), false);

  // 过期分页失败绝不破坏新一轮分页锁
  const stalePagPromise = sidebar.loadMoreConversations();
  await sidebar.loadConversations({ force: true });
  const freshPagPromise = sidebar.loadMoreConversations();
  assert.equal(sidebar.getState().loadingMore, true);
  rejectStalePage(new ApiError("stale fail", { status: 504, code: "UPSTREAM_TIMEOUT" }));
  const staleRes = await stalePagPromise;
  assert.equal(staleRes.stale, true);
  assert.equal(sidebar.getState().loadingMore, true, "过期分页失败不得清掉新一轮分页状态");
  const busyRes = await sidebar.loadMoreConversations();
  assert.equal(busyRes.busy, true, "新一轮分页单飞锁应保持生效");
  resolveFreshPage({ items: [{ cid: "cid_fresh", title: "新页" }], nextCursor: null, hasMore: false });
  const freshRes = await freshPagPromise;
  assert.equal(freshRes.ok, true);

  // 并发双条目重命名：cid_2 成功 + cid_1 失败 -> 仅回滚 cid_1，完整保留 cid_2 新标题
  const r1 = sidebar.renameConversation("cid_1", "失败新标题");
  const r2 = sidebar.renameConversation("cid_2", "成功新标题");
  resolveRename2({ ok: true });
  await r2;
  rejectRename1(new ApiError("boom", { status: 503, code: "UPSTREAM_BUSY" }));
  const r1Res = await r1;
  assert.equal(r1Res.rolledBack, true);
  assert.equal(h.store.getState().conversations.find((c) => c.cid === "cid_1").title, "会话一");
  assert.equal(h.store.getState().conversations.find((c) => c.cid === "cid_2").title, "成功新标题");

  // 并发双条目置顶：cid_2 成功置顶 + cid_1 失败回滚 -> cid_1 回到近期区且 cid_2 保持置顶
  const pinP1 = sidebar.togglePinConversation("cid_1");
  const pinP2 = sidebar.togglePinConversation("cid_2");
  resolvePin2({ ok: true });
  await pinP2;
  rejectPin1(new ApiError("pin boom", { status: 503, code: "UPSTREAM_BUSY" }));
  const pin1Res = await pinP1;
  assert.equal(pin1Res.rolledBack, true);
  assert.equal(h.store.getState().pinnedConversations.some((c) => c.cid === "cid_2"), true);
  assert.equal(h.store.getState().conversations.some((c) => c.cid === "cid_1"), true);

  // 删除在途若用户切换到了其他会话，删除完成不得误清当前新会话
  h.store.setActiveConversation("cid_1", { isTemporary: false });
  const delP = sidebar.deleteConversation("cid_1");
  h.overlays.resolveActiveConfirm(true);
  await new Promise((r) => setTimeout(r, 5));
  h.store.setActiveConversation("cid_3", { isTemporary: false });
  resolveDelete1({ ok: true });
  const delRes = await delP;
  assert.equal(delRes.ok, true);
  assert.equal(h.store.getState().cid, "cid_3");

  // 移动端抽屉打开后遮罩点击直接收起（无二次重绘导致 scrimEl 失效）
  sidebar.setMobileDrawerOpen(true);
  const scrimEl = h.container.querySelector('[data-overlay-backdrop="gem-sidebar-mobile-drawer"]');
  assert.ok(scrimEl);
  const closedByScrim = await h.overlays.handleBackdropClick(scrimEl);
  assert.equal(closedByScrim, true);
  assert.equal(h.store.getState().mobileDrawerOpen, false);

  // 搜索输入框重绘保留焦点与光标，且防抖抢占 Promise 立即 resolve 不悬空
  const searchEl = h.container.querySelector('[data-sidebar-search="true"]');
  assert.ok(searchEl);
  searchEl.focus();
  searchEl.setSelectionRange(2, 2);
  const supersededSearch = sidebar.setSearchQuery("测试");
  const finalSearch = sidebar.setSearchQuery("测试2");
  await supersededSearch; // 若悬空会导致超时
  assert.equal(h.doc.activeElement?.getAttribute?.("data-sidebar-search"), "true");
  assert.equal(h.doc.activeElement?.selectionStart, 2);
  // searchTimer 使用 .unref() 防止进程退出泄漏，测试侧保持事件循环存活等待防抖窗口触发
  await Promise.all([finalSearch, new Promise((r) => setTimeout(r, 50))]);
  assert.equal(h.store.getState().conversations.some((c) => c.title === "匹配 测试2"), true);

  // destroy 立即释放未触发的防抖搜索 Promise
  const pendingBeforeDestroy = sidebar.setSearchQuery("待毁");
  sidebar.destroy();
  await pendingBeforeDestroy;

  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 10. 临时对话切离二级视图彻底清除 isTemporary 与隐藏无痕横幅
// ============================================================================
test("M12-10: 临时对话切离二级视图同步清除 isTemporary/tempId 并隐藏横幅（含外部 setView）", async () => {
  const h = createHarness({ role: "user" });
  const disposed = [];
  const api = {
    async listConversations() {
      return { pinnedItems: [], items: [], nextCursor: null, hasMore: false };
    },
    async disposeTempChat(tempId) {
      disposed.push(tempId);
      return { ok: true, disposed: true };
    },
  };

  const sidebar = createSidebar({
    container: h.container,
    bannerContainer: h.bannerContainer,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    win: h.win,
  });
  await sidebar.mount();

  // 1) 通过 sidebar.navigateToView 离开临时对话进入 library
  await sidebar.enterTempChat("temp_leave_01");
  assert.equal(h.store.getState().isTemporary, true);
  assert.equal(h.bannerContainer.hidden, false);
  assert.ok(h.bannerContainer.querySelector('[data-temp-chat-banner="true"]'));

  await sidebar.navigateToView("library");
  assert.equal(h.store.getState().view, "library");
  assert.equal(h.store.getState().isTemporary, false, "切离二级视图必须清除 store.isTemporary");
  assert.equal(h.store.getState().tempId, null);
  assert.equal(sidebar.getState().isTemporary, false);
  assert.equal(sidebar.getState().tempId, null);
  assert.equal(h.bannerContainer.hidden, true, "切入二级视图后无痕横幅必须隐藏");
  assert.equal(h.bannerContainer.querySelector('[data-temp-chat-banner="true"]'), null);
  assert.deepEqual(disposed, ["temp_leave_01"]);

  // 2) 外部直接调用 store.setView("images") 离开临时对话同样自动销毁并清除临时态
  await sidebar.enterTempChat("temp_leave_02");
  assert.equal(h.store.getState().isTemporary, true);
  h.store.setView("images");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.store.getState().view, "images");
  assert.equal(h.store.getState().isTemporary, false);
  assert.equal(h.bannerContainer.hidden, true);
  assert.deepEqual(disposed, ["temp_leave_01", "temp_leave_02"]);

  sidebar.destroy();
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 11. 我的内容六类筛选、筛选失败保现场、媒体/文档/画布显式跳转原对话与空态
// ============================================================================
test("M12-11: 我的内容六类筛选、切筛选失败保现场、图片/视频/音频/文档/画布卡片显式跳转原对话与空态", async () => {
  const h = createHarness({ role: "user" });
  const jumped = [];
  const requestedFilters = [];
  let failFilter = "";

  const fullDataset = [
    { itemId: "m_img", mediaId: "med_img", kind: "image", title: "星云图", streamUrl: "/api/gemini/media/tok_img", cid: "cid_img" },
    { itemId: "m_vid", mediaId: "med_vid", kind: "video", title: "演示视频", streamUrl: "/api/gemini/media/tok_vid", cid: "cid_vid" },
    { itemId: "m_aud", mediaId: "med_aud", kind: "audio", title: "背景配乐", streamUrl: "/api/gemini/media/tok_aud", cid: "cid_aud" },
    { itemId: "m_doc", kind: "document", title: "需求文档.md", subtitle: "概要", cid: "cid_doc" },
    { itemId: "m_canv", canvasId: "canv_implicit", title: "缺省 kind 画布", language: "tsx", cid: "cid_canv" },
  ];

  let emptyMode = false;
  const api = {
    async getLibrary({ filter }) {
      requestedFilters.push(filter);
      if (failFilter && filter === failFilter) {
        failFilter = "";
        throw new ApiError("Filter failed", { status: 503, code: "UPSTREAM_BUSY" });
      }
      if (emptyMode) return { items: [] };
      if (filter === "all") return { items: fullDataset };
      if (filter === "canvas") return { items: fullDataset.filter((i) => i.canvasId) };
      return { items: fullDataset.filter((i) => i.kind === filter) };
    },
  };

  const secondary = createSecondaryViews({
    container: h.container,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    initialView: "library",
    onJumpToChat: ({ cid }) => jumped.push(cid),
  });
  await secondary.mount();

  // 1:1 官网 Library 结构：Documents 列表支持点击跳转原对话或打开画布，Media 网格由 M08 媒体画廊承载
  const docJumpRow = h.container.querySelector('[data-library-jump-cid="cid_doc"]');
  assert.ok(docJumpRow, "Documents 列表应渲染文档行并携带来源 cid_doc");
  docJumpRow.click();
  assert.deepEqual(jumped, ["cid_doc"]);
  assert.ok(
    h.container.querySelector('[data-library-open-canvas="canv_implicit"]'),
    "Documents 列表应渲染画布行并支持打开画布",
  );
  assert.ok(
    h.container.querySelector('[data-library-media-host="true"]'),
    "Media 分区应通过 M08 画廊渲染多媒体网格",
  );

  // 切换筛选失败必须完整保留原 filter="all" 与既有 5 条内容（零清空、不闪空态）
  failFilter = "video";
  const failRes = await secondary.setLibraryFilter("video");
  assert.equal(failRes.ok, false);
  assert.equal(secondary.getState().library.filter, "all", "切筛选失败不得改写生效中的 filter");
  assert.equal(secondary.getState().library.items.length, 5);
  assert.equal(h.container.querySelector('[data-empty-state="noLibraryItems"]'), null);
  const retryBtn = h.container.querySelector('[data-view-retry="true"]');
  assert.ok(retryBtn);
  retryBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(secondary.getState().library.filter, "video", "点击重试应命中先前失败的 video 筛选");
  assert.equal(secondary.getState().library.items.length, 1);

  // 遍历全部 6 类筛选
  for (const f of LIBRARY_FILTERS) {
    const r = await secondary.setLibraryFilter(f);
    assert.equal(r.ok, true);
    assert.equal(secondary.getState().library.filter, f);
  }

  // 空态校验：canvas -> noCanvas，all -> noLibraryItems
  emptyMode = true;
  await secondary.setLibraryFilter("canvas");
  assert.ok(h.container.querySelector('[data-empty-state="noCanvas"]'));
  assert.equal(
    h.container.querySelector(".gem-ws-empty-message").textContent,
    UI_COPY.emptyStates.noCanvas,
  );
  await secondary.setLibraryFilter("all");
  assert.ok(h.container.querySelector('[data-empty-state="noLibraryItems"]'));
  assert.equal(
    h.container.querySelector(".gem-ws-empty-message").textContent,
    UI_COPY.emptyStates.noLibraryItems,
  );

  secondary.destroy();
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 12. 图像创作台双源参考图、同图二次回流、POST SSE cid 三元组防串台与停止传 cid
// ============================================================================
test("M12-12: 图像创作台双源参考图选择器、同图二次回流、POST SSE 三元组 cid 强校验与停止传 cid", async () => {
  // 纯函数三元组强验
  assert.equal(validateStudioSseEvent({ userId: "u1", requestId: "r1" }, { userId: "", requestId: "r1" }), false);
  assert.equal(validateStudioSseEvent({ userId: "u1", requestId: "r1" }, { userId: "u1", requestId: "" }), false);
  assert.equal(
    validateStudioSseEvent({ userId: "u1", requestId: "r1" }, { userId: "u1", requestId: "r1", cid: "c_req" }),
    false,
    "期望 cid 非空时事件缺失 cid 必须拒绝",
  );
  assert.equal(
    validateStudioSseEvent({ userId: "u1", requestId: "r1", cid: "c_other" }, { userId: "u1", requestId: "r1", cid: "c_req" }),
    false,
  );
  assert.equal(
    validateStudioSseEvent({ userId: "u1", requestId: "r1", cid: "c_req" }, { userId: "u1", requestId: "r1", cid: "c_req" }),
    true,
  );
  assert.equal(
    validateStudioSseEvent({ userId: "u1", requestId: "r1", cid: "c_leak" }, { userId: "u1", requestId: "r1", cid: "", strictCid: true }),
    false,
  );

  const h = createHarness({ role: "user", userId: "u_img_1" });
  const stopPayloads = [];
  let streamCtrl = null;
  let genCall = 0;

  const api = {
    async getLibrary() {
      return {
        items: [
          {
            itemId: "lib_img_safe",
            mediaId: "med_from_lib",
            kind: "image",
            title: "来自我的内容",
            streamUrl: "/api/gemini/media/tok_lib_safe",
            cid: "cid_lib",
          },
          {
            itemId: "lib_img_evil",
            mediaId: "med_evil",
            kind: "image",
            title: "恶意图片",
            streamUrl: "javascript:alert(1)",
            cid: "cid_lib",
          },
        ],
      };
    },
    async getImagesStudio() {
      return { items: [] };
    },
    generateStudioImage(payload, streamOpts) {
      genCall += 1;
      let resolveDone;
      const done = new Promise((resolve) => {
        resolveDone = resolve;
      });
      streamCtrl = { payload, streamOpts, resolveDone };
      return {
        abort() {
          resolveDone();
        },
        done,
      };
    },
    async stopGeneration(payload) {
      stopPayloads.push(payload);
      return { ok: true };
    },
  };

  const secondary = createSecondaryViews({
    container: h.container,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    initialView: "images",
  });
  await secondary.mount();

  // 1:1 官网 Create images 首屏呈现居中标题、悬浮输入卡与风格模板画廊（无多余表单与空态框）
  assert.ok(h.container.querySelector('[data-studio-prompt="true"]'));
  assert.ok(h.container.querySelector(".gem-img-template-carousel"));

  // 打开参考图选择器 -> 懒加载合并“我的内容”安全图片并拦截 javascript: URL
  secondary.openReferencePickerModal();
  assert.equal(h.overlays.has(STUDIO_REF_PICKER_OVERLAY_ID), true);
  await new Promise((r) => setTimeout(r, 15));
  const safeTile = h.doc.body.querySelector('[data-picker-media-id="med_from_lib"]');
  const evilTile = h.doc.body.querySelector('[data-picker-media-id="med_evil"]');
  assert.ok(safeTile, "参考图选择器应合并展示来自我的内容的安全图片");
  assert.equal(evilTile, null, "非白名单 URL 不得进入参考图选择器");
  safeTile.click();
  assert.equal(secondary.getState().images.references.length, 1);

  // 同图移除后，通过 viewParams 二次回流同一媒体令牌必须重新生效
  const refObj = {
    mediaId: "med_reflow",
    mediaToken: "tok_reflow",
    streamUrl: "/api/gemini/media/tok_reflow",
    kind: "image",
    name: "reflow.png",
  };
  await secondary.setView("images", { referenceImage: refObj });
  assert.equal(secondary.getState().images.references.some((r) => r.mediaId === "med_reflow"), true);
  secondary.removeReferenceItem("med_reflow");
  assert.equal(secondary.getState().images.references.some((r) => r.mediaId === "med_reflow"), false);
  await secondary.setView("images", { referenceImage: refObj });
  assert.equal(
    secondary.getState().images.references.some((r) => r.mediaId === "med_reflow"),
    true,
    "移除参考图后再次回流同图必须生效",
  );

  // 重绘保留提示词焦点与选区
  const promptEl = h.container.querySelector('[data-studio-prompt="true"]');
  promptEl.focus();
  promptEl.setSelectionRange(3, 3);
  secondary.setStudioPrompt("极光雪山湖畔");
  secondary.setStudioAspectRatio("16:9");
  assert.equal(h.doc.activeElement?.getAttribute?.("data-studio-prompt"), "true");
  assert.equal(h.doc.activeElement?.selectionStart, 3);

  // POST SSE 首帧绑定 cid，后续缺 cid / 错 cid / 切账号帧均被静默丢弃
  const gen1 = secondary.generateImage();
  const { payload: p1, streamOpts: opts1, resolveDone: finish1 } = streamCtrl;
  const firstFrame = {
    userId: "u_img_1",
    requestId: p1.requestId,
    cid: "cid_bound_1",
    media: [{ mediaId: "med_ok_1", kind: "image", streamUrl: "/api/gemini/media/tok_ok_1" }],
  };
  assert.equal(opts1.validateEvent(firstFrame), true);
  opts1.onEvent({ event: "media", data: firstFrame });

  // 缺 cid 与跨 cid 均拒收
  assert.equal(opts1.validateEvent({ userId: "u_img_1", requestId: p1.requestId }), false);
  assert.equal(
    opts1.validateEvent({ userId: "u_img_1", requestId: p1.requestId, cid: "cid_other" }),
    false,
  );
  // 切换账号后同三元组也必须拒收
  h.store.setUser({ id: "u_img_other", username: "other", role: "user" });
  assert.equal(
    opts1.validateEvent({ userId: "u_img_1", requestId: p1.requestId, cid: "cid_bound_1" }),
    false,
  );
  finish1();
  const res1 = await gen1;
  assert.equal(res1.ok, true);
  assert.equal(res1.images.length, 1);

  // 恢复账号后启动带 cid 的生图，点击停止传递 cid 且阻断停止后的残留帧
  h.store.setUser({ id: "u_img_1", username: "u1", role: "user" });
  const gen2 = secondary.generateImage({ cid: "cid_stop_99" });
  const { payload: p2, streamOpts: opts2 } = streamCtrl;
  assert.equal(secondary.getState().images.activeCid, "cid_stop_99");
  await secondary.stopImageGeneration();
  assert.equal(stopPayloads.length, 1);
  assert.deepEqual(stopPayloads[0], { requestId: p2.requestId, cid: "cid_stop_99" });

  // 停止后延迟到达的残留帧必须丢弃
  const lateFrame = {
    userId: "u_img_1",
    requestId: p2.requestId,
    cid: "cid_stop_99",
    media: [{ mediaId: "med_late_leak", kind: "image", streamUrl: "/api/gemini/media/tok_late" }],
  };
  assert.equal(opts2.validateEvent(lateFrame), false);
  opts2.onEvent({ event: "media", data: lateFrame });
  const res2 = await gen2;
  assert.equal(res2.stopped, true);
  assert.equal(secondary.getState().images.items.some((i) => i.mediaId === "med_late_leak"), false);
  assert.equal(genCall, 2);

  secondary.destroy();
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 13. 定时任务筛选失败保现场/并发回滚与每日简报空态/单飞/引文 XSS 拦截
// ============================================================================
test("M12-13: 定时任务切筛选保现场与并发回滚、每日简报空态/单飞刷新/加载重试与引文 XSS 拦截", async () => {
  assert.equal(sanitizeExternalHttpUrl("https://ai.google.dev/docs"), "https://ai.google.dev/docs");
  assert.equal(sanitizeExternalHttpUrl("http://example.com/a"), "http://example.com/a");
  assert.equal(sanitizeExternalHttpUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeExternalHttpUrl("JAVASCRIPT:void(0)"), "");
  assert.equal(sanitizeExternalHttpUrl("data:text/html,<script>alert(1)</script>"), "");

  const h = createHarness({ role: "user" });
  let failScheduledFilter = "";
  let scheduledEmpty = false;
  let rejectSt1;
  let resolveSt2;

  let briefLoadCount = 0;
  let briefLoadFailOnce = true;
  let resolveSlowBriefLoad;
  let resolveBriefRefresh;
  let briefMode = "xss";

  const api = {
    async listScheduledTasks({ status }) {
      if (failScheduledFilter && status === failScheduledFilter) {
        failScheduledFilter = "";
        throw new ApiError("Filter err", { status: 503, code: "UPSTREAM_BUSY" });
      }
      if (scheduledEmpty) return { items: [] };
      const all = [
        { id: "st_1", title: "任务 A", prompt: "内容 A", schedule: "每天 08:00", enabled: true, status: "active" },
        { id: "st_2", title: "任务 B", prompt: "内容 B", schedule: "每天 09:00", enabled: true, status: "active" },
      ];
      return { items: status === "all" ? all : all.filter((t) => t.status === status) };
    },
    updateScheduledTask(id, patch) {
      if (id === "st_1") {
        return new Promise((_, reject) => {
          rejectSt1 = reject;
        });
      }
      return new Promise((resolve) => {
        resolveSt2 = () => resolve({ task: { id, ...patch } });
      });
    },
    getDailyBrief() {
      briefLoadCount += 1;
      if (briefLoadFailOnce) {
        briefLoadFailOnce = false;
        return Promise.reject(new ApiError("Brief load err", { status: 503, code: "UPSTREAM_BUSY" }));
      }
      if (briefMode === "slow") {
        return new Promise((resolve) => {
          resolveSlowBriefLoad = resolve;
        });
      }
      return Promise.resolve({
        brief: {
          title: "安全简报",
          summary: "校验外部引文协议",
          isEmpty: false,
          sections: [],
          citations: [
            { index: 1, title: "合法来源", url: "https://ai.google.dev" },
            { index: 2, title: "恶意脚本", url: "javascript:alert(1)" },
            { index: 3, title: "恶意数据", url: "data:text/html,xss" },
          ],
        },
      });
    },
    refreshDailyBrief() {
      return new Promise((resolve) => {
        resolveBriefRefresh = resolve;
      });
    },
  };

  const secondary = createSecondaryViews({
    container: h.container,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    initialView: "scheduled",
  });
  await secondary.mount();

  // 编辑模态框标题使用精确词库“编辑定时任务”
  secondary.openScheduledModal(secondary.getState().scheduled.items[0]);
  assert.equal(
    h.doc.body.querySelector(".gem-ws-modal-title").textContent,
    SECONDARY_EXTENDED_COPY.editScheduledTask,
  );
  secondary.closeScheduledModal();

  // 定时任务切筛选失败完整保现场，重试命中失败筛选
  failScheduledFilter = "paused";
  const fRes = await secondary.setScheduledFilter("paused");
  assert.equal(fRes.ok, false);
  assert.equal(secondary.getState().scheduled.filter, "all");
  assert.equal(secondary.getState().scheduled.items.length, 2);
  assert.equal(h.container.querySelector('[data-empty-state="noScheduledTasks"]'), null);

  // 并发切换两个任务：st_2 成功暂停，st_1 失败回滚 -> 互不覆盖
  const t1 = secondary.toggleScheduledTask("st_1");
  const t2 = secondary.toggleScheduledTask("st_2");
  resolveSt2();
  await t2;
  rejectSt1(new ApiError("st1 fail", { status: 503, code: "UPSTREAM_BUSY" }));
  const t1Res = await t1;
  assert.equal(t1Res.rolledBack, true);
  assert.equal(secondary.getState().scheduled.items.find((t) => t.id === "st_1").enabled, true);
  assert.equal(secondary.getState().scheduled.items.find((t) => t.id === "st_2").enabled, false);

  // 定时任务空态
  scheduledEmpty = true;
  await secondary.loadScheduledTasks({ force: true });
  assert.ok(h.container.querySelector('[data-empty-state="noScheduledTasks"]'));
  assert.equal(
    h.container.querySelector(".gem-ws-empty-message").textContent,
    UI_COPY.emptyStates.noScheduledTasks,
  );

  // 每日简报：首次加载失败 -> 重试按钮必须重试 getDailyBrief（而非 refreshDailyBrief）
  await secondary.setView("daily-brief");
  assert.equal(briefLoadCount, 1);
  const briefRetry = h.container.querySelector('[data-brief-retry="true"]');
  assert.ok(briefRetry);
  briefRetry.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(briefLoadCount, 2);

  // 引文 URL XSS 拦截：仅渲染 https 链接，拦截 javascript:/data:
  const citeLinks = h.container.querySelectorAll(".gem-ws-cite-pill");
  assert.equal(citeLinks.length, 1);
  assert.equal(citeLinks[0].href, "https://ai.google.dev/");

  // 抢占在途 loadDailyBrief 的单飞 refreshDailyBrief：展示“正在刷新简报…”且返回空简报后正确呈现空态
  briefMode = "slow";
  const slowLoad = secondary.loadDailyBrief({ force: true });
  const refresh1 = secondary.refreshDailyBrief();
  const refreshBtn = h.container.querySelector('[data-brief-refresh="true"]');
  assert.equal(refreshBtn.textContent, SECONDARY_EXTENDED_COPY.refreshingBrief);
  assert.equal(refreshBtn.disabled, true);
  const refreshDup = await secondary.refreshDailyBrief();
  assert.equal(refreshDup.busy, true);

  resolveBriefRefresh({ brief: { title: "今日简报", summary: "", isEmpty: true, sections: [], citations: [] } });
  await refresh1;
  resolveSlowBriefLoad({ brief: { title: "过期简报", summary: "旧内容", isEmpty: false, sections: [] } });
  await slowLoad;
  assert.equal(secondary.getState().dailyBrief.loading, false);
  assert.ok(h.container.querySelector('[data-empty-state="noDailyBrief"]'));
  assert.equal(
    h.container.querySelector(".gem-ws-empty-message").textContent,
    UI_COPY.emptyStates.noDailyBrief,
  );

  secondary.destroy();
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 14. 个性化视图单飞锁、并发非覆盖回滚、空态修正与全视图 XSS textContent 防护
// ============================================================================
test("M12-14: 个性化视图单飞锁、并发双条目非覆盖回滚、空态与全视图 XSS textContent 防护", async () => {
  const h = createHarness({ role: "user" });
  const xssPayload = '<img src=x onerror="alert(1)"><script>window.__xss=1</script>';

  let resolveCreateGem;
  let rejectSi1;
  let resolveSi2;
  let rejectExt1;
  let resolveExt2;
  let extEmpty = false;

  const api = {
    async listGems() {
      return {
        builtIn: [],
        custom: [{ id: "g_xss", gemId: "g_xss", name: xssPayload, instructions: xssPayload, isBuiltIn: false }],
      };
    },
    createGem(payload) {
      return new Promise((resolve) => {
        resolveCreateGem = () => resolve({ gem: { id: "g_created", gemId: "g_created", ...payload, isBuiltIn: false } });
      });
    },
    async listSavedInfo() {
      return {
        items: [
          { id: "si_1", content: xssPayload, enabled: true },
          { id: "si_2", content: "第二条偏好", enabled: true },
        ],
      };
    },
    updateSavedInfo(id, patch) {
      if (id === "si_1") {
        return new Promise((_, reject) => {
          rejectSi1 = reject;
        });
      }
      return new Promise((resolve) => {
        resolveSi2 = () => resolve({ item: { id, ...patch } });
      });
    },
    async listExtensions() {
      if (extEmpty) return { items: [] };
      return {
        items: [
          { id: "ext_1", key: "workspace", name: "Workspace", enabled: true },
          { id: "ext_2", key: "youtube", name: "YouTube", enabled: false },
        ],
      };
    },
    toggleExtension(id, enabled) {
      if (id === "ext_1") {
        return new Promise((_, reject) => {
          rejectExt1 = reject;
        });
      }
      return new Promise((resolve) => {
        resolveExt2 = () => resolve({ extension: { id, enabled } });
      });
    },
    async listNotebooks() {
      return {
        items: [{ id: "nb_xss", notebookId: "nb_xss", title: xssPayload, description: xssPayload, sources: [] }],
      };
    },
  };

  const pv = createPersonalizationViews({
    container: h.container,
    store: h.store,
    overlays: h.overlays,
    api,
    doc: h.doc,
    initialView: "gems",
  });
  await pv.mount();

  // 内置助手为空时不渲染空白内置分区；XSS 文本仅经 textContent 输出，零注入子节点
  assert.equal(h.container.querySelector('[data-gems-section="built-in"]'), null);
  assert.equal(h.container.querySelector("img"), null);
  assert.equal(h.container.querySelector("script"), null);
  assert.equal(h.container.querySelector(".gem-ws-card-title").textContent, xssPayload);

  // 新建 Gem 单飞锁
  const create1 = pv.submitGemForm({ name: "新助手", instructions: "指令内容" });
  const createDup = await pv.submitGemForm({ name: "重复点击", instructions: "指令内容" });
  assert.equal(createDup.busy, true);
  resolveCreateGem();
  assert.equal((await create1).ok, true);

  // 已保存的信息：编辑模态框标题“编辑偏好信息”、在途禁用按钮、并发双条目非覆盖回滚
  await pv.setView("saved-info");
  assert.equal(h.container.querySelector("script"), null);
  pv.openSavedInfoModal(pv.getState().savedInfo.items[0]);
  assert.equal(
    h.doc.body.querySelector(".gem-ws-modal-title").textContent,
    PERSONALIZATION_EXTENDED_COPY.editSavedInfo,
  );
  pv.closeSavedInfoModal();

  const si1P = pv.toggleSavedInfo("si_1");
  assert.equal(h.container.querySelector('[data-saved-info-toggle="si_1"]').disabled, true);
  assert.equal(h.container.querySelector('[data-saved-info-delete="si_1"]').disabled, true);
  const si2P = pv.toggleSavedInfo("si_2");
  resolveSi2();
  await si2P;
  rejectSi1(new ApiError("si1 fail", { status: 503, code: "UPSTREAM_BUSY" }));
  assert.equal((await si1P).rolledBack, true);
  assert.equal(pv.getState().savedInfo.items.find((i) => i.id === "si_1").enabled, true);
  assert.equal(pv.getState().savedInfo.items.find((i) => i.id === "si_2").enabled, false);

  // 扩展应用：按 id 与 key 别名均受同一单飞锁拦截，并发双开关失败仅回滚目标项
  await pv.setView("extensions");
  const ext1P = pv.toggleExtension("ext_1");
  const ext1AliasDup = await pv.toggleExtension("workspace");
  assert.equal(ext1AliasDup.busy, true, "通过 key 别名并发调用同一扩展必须被单飞锁拦截");
  const ext2P = pv.toggleExtension("ext_2");
  resolveExt2();
  await ext2P;
  rejectExt1(new ApiError("ext1 fail", { status: 503, code: "UPSTREAM_BUSY" }));
  assert.equal((await ext1P).rolledBack, true);
  assert.equal(pv.getState().extensions.items.find((e) => e.id === "ext_1").enabled, true);
  assert.equal(pv.getState().extensions.items.find((e) => e.id === "ext_2").enabled, true);

  // 扩展空列表呈现友好空态与刷新入口
  extEmpty = true;
  await pv.loadExtensions({ force: true });
  assert.ok(h.container.querySelector('[data-empty-state="noExtensions"]'));

  // 笔记本 XSS 防护
  await pv.setView("notebooks");
  assert.equal(h.container.querySelector("script"), null);
  assert.equal(h.container.querySelector(".gem-ws-card-title").textContent, xssPayload);

  pv.destroy();
  h.overlays.destroy();
  h.store.destroy();
});

// ============================================================================
// 15. CSS 自定义变量全量校验、移动折叠抽屉恢复校验与隔离 Vite 打包零报错零告警
// ============================================================================
test("M12-15: CSS 变量零未定义、移动折叠抽屉恢复规则与隔离 Vite 打包零报错零告警", async () => {
  const stylesCss = await fs.readFile(path.join(WEB_ROOT, "src/styles.css"), "utf8");
  const wsCss = await fs.readFile(path.join(WEB_ROOT, "src/styles/workspace-views.css"), "utf8");

  const definedVars = new Set();
  for (const src of [stylesCss, wsCss]) {
    for (const m of src.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      definedVars.add(m[1]);
    }
  }
  const undefinedVars = [];
  for (const m of wsCss.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    if (!definedVars.has(m[1])) {
      undefinedVars.push(m[1]);
    }
  }
  assert.deepEqual(undefinedVars, [], `发现未定义 CSS 变量: ${undefinedVars.join(", ")}`);

  // 验证 <=959px 媒体查询恢复了 .is-collapsed 侧边栏的内容显示
  const media959Idx = wsCss.indexOf("@media (max-width: 959px)");
  assert.ok(media959Idx > 0);
  const media959Block = wsCss.slice(media959Idx, wsCss.indexOf("@media (max-width: 768px)", media959Idx));
  assert.ok(media959Block.includes(".gem-ws-sidebar.is-collapsed .gem-ws-nav-label"));
  assert.ok(media959Block.includes(".gem-ws-sidebar.is-collapsed .gem-ws-conv-scroll"));
  assert.ok(media959Block.includes(".gem-ws-sidebar.is-collapsed .gem-ws-theme-segment"));

  // 隔离临时目录执行 Vite 打包验证（严禁写入线上 web/dist），确认零报错且零 lightbox 双导入告警
  const viteCliJs = path.join(WEB_ROOT, "node_modules", "vite", "bin", "vite.js");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "m12-vite-build-"));
  try {
    const entryJs = path.join(tmpDir, "entry.js");
    const indexHtml = path.join(tmpDir, "index.html");
    const outDir = path.join(tmpDir, "dist");
    const toSpec = (rel) => JSON.stringify(path.join(WEB_ROOT, rel));

    await fs.writeFile(
      entryJs,
      [
        `import ${toSpec("src/styles/workspace-views.css")};`,
        `import { createSidebar } from ${toSpec("src/features/sidebar.js")};`,
        `import { createSecondaryViews } from ${toSpec("src/features/secondary-views.js")};`,
        `import { createPersonalizationViews } from ${toSpec("src/features/personalization-views.js")};`,
        `export { createSidebar, createSecondaryViews, createPersonalizationViews };`,
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      indexHtml,
      '<!doctype html><html><body><script type="module" src="./entry.js"></script></body></html>',
      "utf8",
    );

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [viteCliJs, "build", tmpDir, "--outDir", outDir, "--emptyOutDir"],
      { cwd: WEB_ROOT, timeout: 60000 },
    );
    const combined = `${stdout}\n${stderr}`;
    assert.equal(
      /dynamically imported by.*also statically imported|also statically imported.*dynamically imported/i.test(
        combined,
      ),
      false,
      `Vite 打包不应出现静态/动态双导入告警:\n${combined}`,
    );
    const builtAssets = await fs.readdir(path.join(outDir, "assets"));
    assert.ok(builtAssets.some((f) => f.endsWith(".js")), "应成功生成 JS 产物");
    assert.ok(builtAssets.some((f) => f.endsWith(".css")), "应成功生成 CSS 产物");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("M12-16: 定时任务立即执行（Run now）、未读新结果标记清除与历史送达跳转", async () => {
  const h = createHarness();
  const jumped = [];
  const startedRuns = [];
  const readMarked = [];
  const api = {
    async listScheduledTasks() {
      return {
        counts: { all: 1, active: 1, paused: 0 },
        unreadCount: 1,
        items: [
          {
            id: "uuid-sched-a",
            title: "每日 AI 早报",
            prompt: "汇总过去 24 小时 AI 头条",
            schedule: "每天 08:30",
            repeatMode: "daily",
            runTime: "08:30",
            autoDispatchAt: Date.now() + 3600_000,
            exactMinute: true,
            status: "active",
            enabled: true,
            cid: "cid_prev_1",
            lastRunCid: "cid_prev_1",
            hasUnreadRun: true,
            runHistory: [
              { cid: "cid_prev_1", triggeredAt: new Date().toISOString(), source: "auto_schedule" },
              { cid: "cid_prev_0", triggeredAt: new Date(Date.now() - 86400_000).toISOString(), source: "manual_run" },
            ],
          },
        ],
      };
    },
    async runScheduledTaskNow(id) {
      return { ok: true, id, cid: "cid_run_now_2", requestId: "watch_2", triggeredAt: new Date().toISOString() };
    },
    async markScheduledTaskRead(id) {
      readMarked.push(id);
      return { ok: true, id, unreadCount: 0 };
    },
  };

  const secondary = createSecondaryViews({
    container: h.container,
    store: h.store,
    drafts: h.drafts,
    overlays: h.overlays,
    api,
    doc: h.doc,
    win: h.win,
    initialView: "scheduled",
    autoLoad: true,
    onJumpToChat: (payload) => jumped.push(payload),
    onScheduledRunStarted: (payload) => startedRuns.push(payload),
  });
  await secondary.mount(h.container);
  await secondary.loadScheduledTasks({ force: true });

  assert.equal(h.store.getState().unreadScheduledCount, 1);
  assert.ok(h.container.querySelector('[data-scheduled-unread-pill="uuid-sched-a"]'), "应展示有新结果徽章");
  assert.ok(h.container.querySelector('[data-scheduled-run="uuid-sched-a"]'), "应展示立即执行按钮");
  assert.ok(h.container.querySelector('[data-scheduled-open-chat="cid_prev_1"]'), "应展示查看新结果按钮");

  const opened = secondary.openScheduledTaskResult(secondary.getState().scheduled.items[0]);
  assert.equal(opened, true);
  assert.equal(h.store.getState().unreadScheduledCount, 0);
  assert.deepEqual(readMarked, ["uuid-sched-a"]);
  assert.equal(jumped[0]?.cid, "cid_prev_1");

  const runRes = await secondary.runScheduledTaskNow("uuid-sched-a");
  assert.equal(runRes.ok, true);
  assert.equal(runRes.cid, "cid_run_now_2");
  assert.equal(startedRuns[0]?.cid, "cid_run_now_2");
  assert.equal(secondary.getState().scheduled.items[0].lastRunCid, "cid_run_now_2");
  secondary.destroy();
});

// ============================================================================
// 17. 退出登录仅管理员可见（普通用户 DOM 中不存在 logout 按钮与悬空分隔线）
// ============================================================================
test("M12-17: logout is absent from DOM for ordinary users and present for admin", async () => {
  for (const role of ["user", "admin"]) {
    const h = createHarness({ role });
    const sidebar = createSidebar({
      container: h.container,
      bannerContainer: h.bannerContainer,
      store: h.store,
      drafts: h.drafts,
      overlays: h.overlays,
      api: {
        async listConversations() {
          return { pinnedItems: [], items: [], nextCursor: null, hasMore: false };
        },
        async logout() {
          return { ok: true };
        },
      },
      doc: h.doc,
      win: h.win,
      autoLoad: false,
    });
    await sidebar.mount();

    const footerLogouts = h.container.querySelectorAll('[data-sidebar-action="logout"]');
    assert.equal(footerLogouts.length, role === "admin" ? 1 : 0, `${role} footer logout count`);

    sidebar.openSettingsMenu();
    const menu = h.doc.body.querySelector(".gem-ws-settings-menu");
    assert.ok(menu, `${role} settings menu should open`);
    const menuLogouts = menu.querySelectorAll('[data-sidebar-action="logout"]');
    assert.equal(menuLogouts.length, role === "admin" ? 1 : 0, `${role} settings-menu logout count`);
    const seps = menu.querySelectorAll(".gem-ws-popover-sep");
    assert.equal(seps.length, role === "admin" ? 2 : 0, `${role} settings-menu separator count`);

    sidebar.destroy();
    h.overlays.destroy();
    h.store.destroy();
  }
});
