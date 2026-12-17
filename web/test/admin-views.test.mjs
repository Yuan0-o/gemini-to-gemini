import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { UI_COPY } from "../src/core/ui-copy.js";
import { createAppStore } from "../src/core/app-store.js";
import { OVERLAY_TYPES, createOverlayManager } from "../src/core/overlay-manager.js";
import { ApiError } from "../src/core/api-client.js";
import {
  ADMIN_EXTENDED_COPY,
  ADMIN_SLOT_MODAL_OVERLAY_ID,
  ADMIN_TABS,
  ADMIN_USER_MODAL_OVERLAY_ID,
  LOCKED_RELAY_MODE,
  LOCKED_RELAY_PROVIDER,
  buildSlotBoundUsersMap,
  createAdminConsole,
  formatProxyProbeResult,
  getSlotPrimaryLoginActionLabel,
  isSlotAuthExpired,
  isStrictAdminUser,
  sanitizeMaskedSecretDisplay,
  sanitizeRelayConfigForDisplay,
  validateRelayConfigPatch,
} from "../src/features/admin-console.js";
import {
  LOGIN_DRAG_THRESHOLD_PX,
  REMOTE_LOGIN_COPY,
  REMOTE_LOGIN_VIEWPORT,
  buildLoginKeyInputPayload,
  buildRemoteLoginHash,
  computeLoginContainedRect,
  createRemoteLoginView,
  isPlausibleSignedInPayload,
  mapLoginClientPoint,
  parseLoginFramePayload,
  parseRemoteLoginHash,
} from "../src/features/remote-login-view.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");

/**
 * 轻量级内存 DOM 模拟器，用于 Node 环境下完整验证组件渲染、表单、M07 浮层与事件派发。
 */
function createFakeDom({ hash = "", origin = "https://gemini.local" } = {}) {
  class FakeClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || "").split(/\s+/).filter(Boolean));
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
      this._el._className = Array.from(this._set).join(" ");
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._el._className = Array.from(this._set).join(" ");
    }
    contains(name) {
      return this._set.has(name);
    }
  }

  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this._textContent = "";
      this._innerHTML = "";
      this._className = "";
      this.classList = new FakeClassList(this);
      this.focused = false;
      this._rect = { left: 0, top: 0, width: 1024, height: 680 };
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val ?? "");
      this.classList._syncFromString(this._className);
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join("");
    }
    set textContent(val) {
      this.children = [];
      this._textContent = String(val ?? "");
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(val) {
      this._innerHTML = String(val ?? "");
    }
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v);
      this.attributes.set(key, val);
      if (key === "disabled") this.disabled = true;
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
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
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(
        type,
        list.filter((item) => item !== fn),
      );
    }
    dispatchEvent(type, ev = {}) {
      const eventObj = {
        type,
        target: this,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
        ...ev,
      };
      const list = this.listeners.get(type) || [];
      for (const fn of [...list]) fn(eventObj);
      return eventObj;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent("click", {});
    }
    focus() {
      this.focused = true;
      doc.activeElement = this;
    }
    getBoundingClientRect() {
      return { ...this._rect };
    }
    _matchesSimple(selector) {
      const s = selector.trim();
      if (s.startsWith("[") && s.endsWith("]")) {
        const inner = s.slice(1, -1);
        const eqIdx = inner.indexOf("=");
        if (eqIdx < 0) return this.attributes.has(inner);
        const attr = inner.slice(0, eqIdx).trim();
        const expected = inner.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, "");
        return this.getAttribute(attr) === expected;
      }
      if (s.includes("[")) {
        const idx = s.indexOf("[");
        const tag = s.slice(0, idx).toUpperCase();
        return this.tagName === tag && this._matchesSimple(s.slice(idx));
      }
      if (s.startsWith(".")) {
        return this.classList.contains(s.slice(1));
      }
      return this.tagName === s.toUpperCase();
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c._matchesSimple(selector)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const docListeners = new Map();
  const winListeners = new Map();
  const body = new FakeElement("body");
  const documentElement = new FakeElement("html");

  const doc = {
    body,
    documentElement,
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      docListeners.set(
        type,
        list.filter((item) => item !== fn),
      );
    },
    dispatchEvent(type, ev = {}) {
      const list = docListeners.get(type) || [];
      for (const fn of [...list]) fn(ev);
    },
    getListenerCount(type) {
      return (docListeners.get(type) || []).length;
    },
  };

  const beaconCalls = [];
  const win = {
    location: { hash, origin, pathname: "/" },
    navigator: {
      sendBeacon(url, payload) {
        beaconCalls.push({ url, payload });
        return true;
      },
    },
    openCalls: [],
    open(url, name, specs) {
      win.openCalls.push({ url, name, specs });
      return { closed: false };
    },
    closedCount: 0,
    close() {
      win.closedCount += 1;
    },
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      winListeners.set(
        type,
        list.filter((item) => item !== fn),
      );
    },
    dispatchEvent(type, ev = {}) {
      const list = winListeners.get(type) || [];
      for (const fn of [...list]) fn(ev);
    },
    getListenerCount(type) {
      return (winListeners.get(type) || []).length;
    },
  };

  return { doc, win, body, beaconCalls };
}

function createBroadcastBus() {
  const channelsByName = new Map();
  return function createChannel(name) {
    const group = channelsByName.get(name) || new Set();
    channelsByName.set(name, group);
    const ch = {
      name,
      onmessage: null,
      postMessage(data) {
        for (const peer of group) {
          if (peer !== ch && typeof peer.onmessage === "function") {
            peer.onmessage({ data });
          }
        }
      },
      close() {
        group.delete(ch);
      },
    };
    group.add(ch);
    return ch;
  };
}

function createMockAdminApi(overrides = {}) {
  const calls = [];
  const record = (name, args) => calls.push({ name, args });

  const state = {
    slots: [
      {
        id: "slot-7caec1f7",
        name: "Gemini-Slot-1",
        description: "主槽位",
        enabled: true,
        proxyOverride: "",
        effectiveProxy: "socks5h://127.0.0.1:10808",
        boundUsersCount: 2,
        online: true,
        googleSignedIn: true,
        googleAccount: "slot1@example.com",
        loginInProgress: false,
        loginState: "idle",
        queueDepth: 1,
        lastError: "",
      },
      {
        id: "slot-90c63123",
        name: "Gemini-Slot-2",
        description: "备用槽位",
        enabled: true,
        proxyOverride: "",
        effectiveProxy: "socks5h://127.0.0.1:10808",
        boundUsersCount: 1,
        online: false,
        googleSignedIn: false,
        googleAccount: "",
        loginInProgress: false,
        loginState: "idle",
        queueDepth: 0,
        lastError: "",
      },
    ],
    users: [
      {
        id: "u-admin",
        username: "admin_owner",
        role: "admin",
        enabled: true,
        slotId: "slot-7caec1f7",
        slotName: "Gemini-Slot-1",
      },
      {
        id: "u-member",
        username: "member_one",
        role: "user",
        enabled: true,
        slotId: "slot-90c63123",
        slotName: "Gemini-Slot-2",
      },
    ],
    relay: {
      relayMode: LOCKED_RELAY_MODE,
      relayProvider: LOCKED_RELAY_PROVIDER,
      defaultProxy: "socks5h://127.0.0.1:10808",
      siteDomain: "gemini.example.local",
      chunkSizeBytes: 16 * 1024 * 1024,
      mediaTokenTtlMs: 900000,
      storagePolicy: "zero-business-data-on-disk",
      externalWorkerRequired: false,
      relaySecretConfigured: true,
      relaySecretMasked: "ab12****ef89",
      relaySecretFingerprint: "sha256:9f86d081884c",
      relaySecretRotatedAt: "2026-12-01T00:00:00.000Z",
      securityNotice: UI_COPY.admin.secretMaskedNotice,
    },
  };

  const api = {
    calls,
    state,
    async getMe() {
      record("getMe", []);
      return { ok: true, user: null };
    },
    async getAdminOverview() {
      record("getAdminOverview", []);
      return {
        ok: true,
        service: "gemini-native-relay-platform",
        storagePolicy: "zero-business-data-on-disk",
        relayMode: LOCKED_RELAY_MODE,
        proxy: {
          url: state.relay.defaultProxy,
          ok: true,
          reachable: true,
          tcpOpen: true,
          latencyMs: 38,
          httpStatus: 204,
          error: null,
        },
        activeUploads: 2,
        queueDepth: 1,
        totalQueued: 1,
        usersCount: state.users.length,
        enabledUsersCount: state.users.filter((u) => u.enabled).length,
        slotsCount: state.slots.length,
        enabledSlotsCount: state.slots.filter((s) => s.enabled).length,
        signedInSlotsCount: state.slots.filter((s) => s.googleSignedIn).length,
        activeLoginsCount: state.slots.filter((s) => s.loginInProgress).length,
        slots: state.slots,
        relay: state.relay,
        checkedAt: "2026-12-01T00:10:00.000Z",
      };
    },
    async testAdminProxy(payload) {
      record("testAdminProxy", [payload]);
      return {
        ok: true,
        reachable: true,
        proxyUrl: payload?.proxyUrl || "socks5h://127.0.0.1:10808",
        tcpOpen: true,
        latencyMs: 42,
        httpStatus: 204,
        error: null,
        message: "Connected (latency 42 ms)",
      };
    },
    async listAdminSlots() {
      record("listAdminSlots", []);
      return { ok: true, slots: state.slots.map((s) => ({ ...s })) };
    },
    async createAdminSlot(payload) {
      record("createAdminSlot", [payload]);
      const created = {
        id: "slot-new00001",
        name: payload.name,
        description: payload.description || "",
        enabled: payload.enabled !== false,
        proxyOverride: payload.proxyOverride || "",
        effectiveProxy: payload.proxyOverride || "socks5h://127.0.0.1:10808",
        boundUsersCount: 0,
        online: false,
        googleSignedIn: false,
        googleAccount: "",
        loginInProgress: false,
        loginState: "idle",
        queueDepth: 0,
        lastError: "",
      };
      state.slots.push(created);
      return { ok: true, slot: created };
    },
    async updateAdminSlot(id, patch) {
      record("updateAdminSlot", [id, patch]);
      state.slots = state.slots.map((s) => (s.id === id ? { ...s, ...patch } : s));
      return { ok: true, slot: state.slots.find((s) => s.id === id) };
    },
    async resetAdminSlot(id) {
      record("resetAdminSlot", [id]);
      state.slots = state.slots.map((s) =>
        s.id === id ? { ...s, googleSignedIn: false, googleAccount: "" } : s,
      );
      return { ok: true, slotId: id, reset: true };
    },
    async deleteAdminSlot(id) {
      record("deleteAdminSlot", [id]);
      state.slots = state.slots.filter((s) => s.id !== id);
      return { ok: true, id, deleted: true };
    },
    async listAdminUsers() {
      record("listAdminUsers", []);
      return { ok: true, users: state.users.map((u) => ({ ...u })) };
    },
    async createAdminUser(payload) {
      record("createAdminUser", [payload]);
      const created = {
        id: "u-created-1",
        username: payload.username,
        role: payload.role || "user",
        enabled: payload.enabled !== false,
        slotId: payload.slotId || null,
        slotName: state.slots.find((s) => s.id === payload.slotId)?.name || null,
      };
      state.users.push(created);
      return { ok: true, user: created };
    },
    async updateAdminUser(id, patch) {
      record("updateAdminUser", [id, patch]);
      state.users = state.users.map((u) => (u.id === id ? { ...u, ...patch } : u));
      return { ok: true, user: state.users.find((u) => u.id === id) };
    },
    async deleteAdminUser(id) {
      record("deleteAdminUser", [id]);
      state.users = state.users.filter((u) => u.id !== id);
      return { ok: true, id, deleted: true };
    },
    async startSlotLogin(slotId, payload) {
      record("startSlotLogin", [slotId, payload]);
      state.slots = state.slots.map((s) =>
        s.id === slotId ? { ...s, loginInProgress: true, loginState: "remote_browser" } : s,
      );
      return {
        ok: true,
        slotId,
        state: "remote_browser",
        sessionId: "sess-abc123",
        remoteMode: true,
        engine: "chromium-xvfb",
        viewport: { width: 1024, height: 680 },
        url: "https://accounts.google.com/",
        heading: "远程交互登录浏览器已就绪",
        hint: "请完成验证",
      };
    },
    async stopSlotLogin(slotId, opts) {
      record("stopSlotLogin", [slotId, opts]);
      state.slots = state.slots.map((s) =>
        s.id === slotId ? { ...s, loginInProgress: false, loginState: "idle" } : s,
      );
      return { ok: true, slotId, stopped: true };
    },
    async sendSlotLoginInput(slotId, payload) {
      record("sendSlotLoginInput", [slotId, payload]);
      return { ok: true, slotId };
    },
    openSlotLoginStream(slotId, streamOpts) {
      record("openSlotLoginStream", [slotId, streamOpts]);
      return {
        abort() {
          record("abortSlotLoginStream", [slotId]);
        },
        done: Promise.resolve(),
      };
    },
    async getAdminRelayConfig() {
      record("getAdminRelayConfig", []);
      return { ok: true, config: { ...state.relay } };
    },
    async updateAdminRelayConfig(patch) {
      record("updateAdminRelayConfig", [patch]);
      state.relay = { ...state.relay, ...patch };
      return { ok: true, message: UI_COPY.admin.configUpdated, config: { ...state.relay } };
    },
    async rotateAdminRelaySecret() {
      record("rotateAdminRelaySecret", []);
      state.relay = {
        ...state.relay,
        relaySecretMasked: "cd34****9012",
        relaySecretFingerprint: "sha256:112233445566",
        relaySecretRotatedAt: "2026-12-01T01:00:00.000Z",
      };
      return {
        ok: true,
        message: UI_COPY.admin.secretRotated,
        rotatedAt: state.relay.relaySecretRotatedAt,
        relaySecretMasked: state.relay.relaySecretMasked,
        relaySecretFingerprint: state.relay.relaySecretFingerprint,
        config: { ...state.relay },
      };
    },
    ...overrides,
  };

  return api;
}

// ==================== 1. 非管理员严格拦截 ====================

test("1. 非管理员（user 与 guest）进入管理控制台与远程登录视图立即拦截且零 /api/admin/* 请求", async () => {
  for (const userCase of [
    null,
    { id: "u-2", username: "normal_user", role: "user" },
  ]) {
    const { doc, win } = createFakeDom({ hash: "#remote-login/slot-90c63123" });
    const store = createAppStore({ doc, win });
    if (userCase) store.setUser(userCase);
    const overlays = createOverlayManager({ doc, win, autoAttach: false });
    const api = createMockAdminApi();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let unauthorizedAdminCount = 0;
    const adminConsole = createAdminConsole({
      container,
      store,
      overlays,
      api,
      doc,
      win,
      onUnauthorized: () => {
        unauthorizedAdminCount += 1;
      },
    });
    const res = await adminConsole.mount();
    assert.equal(res.authorized, false);
    assert.equal(unauthorizedAdminCount, 1);
    assert.ok(container.querySelector("[data-admin-forbidden='true']"));
    assert.equal(container.textContent.includes(ADMIN_EXTENDED_COPY.forbiddenTitle), true);
    assert.equal(
      api.calls.filter((c) => c.name !== "getMe").length,
      0,
      "非管理员严禁触发任何管理接口调用",
    );

    const rloginContainer = doc.createElement("div");
    doc.body.appendChild(rloginContainer);
    let unauthorizedLoginCount = 0;
    const remoteView = createRemoteLoginView({
      container: rloginContainer,
      slotId: "slot-90c63123",
      store,
      overlays,
      api,
      doc,
      win,
      onUnauthorized: () => {
        unauthorizedLoginCount += 1;
      },
    });
    const rRes = await remoteView.mount();
    assert.equal(rRes.authorized, false);
    assert.equal(rRes.started, false);
    assert.equal(unauthorizedLoginCount, 1);
    assert.ok(rloginContainer.querySelector("[data-rlogin-forbidden='true']"));
    assert.equal(
      api.calls.filter((c) => c.name !== "getMe").length,
      0,
      "非管理员严禁启动或连接远程登录接口",
    );

    adminConsole.destroy();
    remoteView.destroy();
    overlays.destroy();
    store.destroy();
  }

  // 运行中角色降级立即撤销访问
  const { doc, win } = createFakeDom();
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const api = createMockAdminApi();
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  let revokedReason = "";
  const adminConsole = createAdminConsole({
    container,
    store,
    overlays,
    api,
    doc,
    win,
    onUnauthorized: ({ reason }) => {
      revokedReason = reason;
    },
  });
  const m = await adminConsole.mount();
  assert.equal(m.authorized, true);
  store.setUser({ id: "u-admin", username: "admin_owner", role: "user" });
  assert.equal(revokedReason, "role_revoked");
  assert.equal(adminConsole.getState().authorized, false);
  assert.equal(adminConsole.getState().overview, null);
  assert.ok(container.querySelector("[data-admin-forbidden='true']"));

  adminConsole.destroy();
  overlays.destroy();
  store.destroy();
});

// ==================== 2. 系统概览与 10808 代理延迟实时探活 ====================

test("2. 系统概览展示与 10808 代理延迟探活（正常延迟 / 异常诊断 / 局部失败保留数据与重试）", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  let probeShouldFail = false;
  let overviewShouldFail = false;
  const api = createMockAdminApi({
    async getAdminOverview() {
      if (overviewShouldFail) {
        throw new ApiError("10808 error", { status: 502, code: "PROXY_10808_ERROR" });
      }
      return createMockAdminApi().getAdminOverview();
    },
    async testAdminProxy(payload) {
      if (probeShouldFail) {
        return {
          ok: false,
          reachable: false,
          proxyUrl: payload?.proxyUrl || "socks5h://127.0.0.1:10808",
          latencyMs: null,
          error: "connect ECONNREFUSED 127.0.0.1:10808",
        };
      }
      return {
        ok: true,
        reachable: true,
        proxyUrl: payload?.proxyUrl || "socks5h://127.0.0.1:10808",
        latencyMs: 42,
      };
    },
  });

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const consoleCtrl = createAdminConsole({ container, store, overlays, api, doc, win });

  await consoleCtrl.mount();
  assert.equal(consoleCtrl.getState().overview.activeUploads, 2);
  assert.equal(consoleCtrl.getState().overview.queueDepth, 1);
  assert.equal(consoleCtrl.getState().overview.signedInSlotsCount, 1);
  assert.equal(container.textContent.includes("Healthy"), true);
  assert.ok(container.querySelector("[data-admin-unauth-guide='true']"), "未登录槽位应呈现一键引导横幅");

  // 正常探活输出精确延迟文案
  await consoleCtrl.setTab("relay");
  const okProbe = await consoleCtrl.testProxy10808();
  assert.equal(okProbe.ok, true);
  assert.equal(okProbe.message, "Connected (latency 42 ms)");
  assert.equal(container.textContent.includes("Connected (latency 42 ms)"), true);

  // 异常探活输出精确诊断文案
  probeShouldFail = true;
  const failProbe = await consoleCtrl.testProxy10808();
  assert.equal(failProbe.ok, false);
  assert.equal(failProbe.statusLabel, UI_COPY.admin.statusAbnormal);
  assert.equal(failProbe.message, UI_COPY.admin.proxy10808Abnormal);
  assert.equal(container.textContent.includes(UI_COPY.admin.proxy10808Abnormal), true);

  // 局部刷新失败时保留已加载数据并呈现“点击重试”
  await consoleCtrl.setTab("overview");
  overviewShouldFail = true;
  await consoleCtrl.loadOverview();
  assert.ok(consoleCtrl.getState().overview, "刷新失败必须保留既有概览快照");
  assert.ok(container.querySelector("[data-admin-error-strip='true']"));
  assert.equal(container.textContent.includes(UI_COPY.feedback.clickToRetry), true);

  consoleCtrl.destroy();
  overlays.destroy();
  store.destroy();
});

// ==================== 3. 中转配置零明文渲染与拒绝明文提交 ====================

test("3. 中转配置恒定脱敏零明文渲染、移除旧 Worker 面板、客户端拒绝明文密钥提交", async () => {
  const syntheticHexSecret = "deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567";
  const { doc, win } = createFakeDom();
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  const api = createMockAdminApi({
    async getAdminRelayConfig() {
      // 模拟异常后端夹带敏感字段、长十六进制明文与旧外部节点池，验证前端纵深防御消毒
      return {
        ok: true,
        config: {
          relayProvider: LOCKED_RELAY_PROVIDER,
          relayMode: LOCKED_RELAY_MODE,
          defaultProxy: "socks5h://127.0.0.1:10808",
          siteDomain: "gemini.example.local",
          chunkSizeBytes: 16 * 1024 * 1024,
          relaySecretConfigured: true,
          relaySecretMasked: syntheticHexSecret,
          relay_secret: syntheticHexSecret,
          relaySecretFingerprint: syntheticHexSecret,
          legacyNodes: [{ url: "https://external-worker.invalid" }],
          deployCommand: "wrangler deploy --secret=" + syntheticHexSecret,
        },
      };
    },
  });

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const consoleCtrl = createAdminConsole({
    container,
    store,
    overlays,
    api,
    doc,
    win,
    initialTab: "relay",
  });
  await consoleCtrl.mount();

  const renderedText = container.textContent;
  assert.equal(renderedText.includes(syntheticHexSecret), false, "DOM 严禁渲染任何疑似明文长密钥");
  assert.equal(renderedText.includes("wrangler"), false, "DOM 严禁渲染旧部署命令");
  assert.equal(renderedText.includes("external-worker"), false, "DOM 严禁渲染旧外部 Worker 节点池");
  assert.equal(renderedText.includes("dead****4567"), true, "疑似明文必须被强制二次掩码");
  assert.equal(renderedText.includes(UI_COPY.admin.secretMaskedNotice), true);

  // 客户端拒绝所有明文密钥与非法外部 provider 提交（零网络请求）
  const forbiddenPatches = [
    { relay_secret: syntheticHexSecret },
    { relaySecret: syntheticHexSecret },
    { secret: "plain-secret-value" },
    { deployCommand: "echo leak" },
    { relay_nodes: [] },
    { relayProvider: "cloudflare-worker" },
    { relayMode: "external-worker" },
    { defaultProxy: "ftp://127.0.0.1:21" },
  ];
  const beforeUpdateCalls = api.calls.filter((c) => c.name === "updateAdminRelayConfig").length;
  for (const badPatch of forbiddenPatches) {
    const res = await consoleCtrl.saveRelayConfig(badPatch);
    assert.equal(res.ok, false, `应拒绝非法提交: ${JSON.stringify(badPatch)}`);
    assert.equal(res.error.code, "FORBIDDEN");
  }
  assert.equal(
    api.calls.filter((c) => c.name === "updateAdminRelayConfig").length,
    beforeUpdateCalls,
    "被拦截的非法配置提交严禁发出网络请求",
  );

  // 合法非敏感字段白名单保存成功
  const okSave = await consoleCtrl.saveRelayConfig({
    defaultProxy: "socks5h://127.0.0.1:10808",
    siteDomain: "gemini.example.org",
    chunkSizeBytes: 8 * 1024 * 1024,
  });
  assert.equal(okSave.ok, true);
  assert.equal(api.calls.filter((c) => c.name === "updateAdminRelayConfig").length, beforeUpdateCalls + 1);
  assert.equal(okSave.config.siteDomain, "gemini.example.org");

  // 纯函数消毒核验
  assert.equal(sanitizeMaskedSecretDisplay(syntheticHexSecret, true), "dead****4567");
  assert.equal(sanitizeMaskedSecretDisplay("ab12****ef89", true), "ab12****ef89");
  assert.equal(sanitizeRelayConfigForDisplay({ relay_secret: syntheticHexSecret }).relayProvider, LOCKED_RELAY_PROVIDER);
  assert.equal(validateRelayConfigPatch({ relay_secret: "abc" }).valid, false);

  consoleCtrl.destroy();
  overlays.destroy();
  store.destroy();
});

// ==================== 4. 三大高危操作严格走 M07 二次确认弹窗 ====================

test("4. 重置槽位 / 删除用户 / 重新生成密钥全走 M07 二次确认框（默认聚焦取消、取消与 Esc 零副作用、确认后生效）", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });
  const api = createMockAdminApi();
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const consoleCtrl = createAdminConsole({ container, store, overlays, api, doc, win });
  await consoleCtrl.mount();
  await consoleCtrl.refreshAll();

  const cases = [
    {
      name: "resetSlotLogin",
      expectedCopy: UI_COPY.confirmToast.confirmResetSlotLogin,
      apiName: "resetAdminSlot",
      invoke: () => consoleCtrl.resetSlotLogin("slot-7caec1f7"),
    },
    {
      name: "deleteUser",
      expectedCopy: UI_COPY.confirmToast.confirmDeleteUser,
      apiName: "deleteAdminUser",
      invoke: () => consoleCtrl.deleteUser("u-member"),
    },
    {
      name: "rotateRelaySecret",
      expectedCopy: UI_COPY.confirmToast.confirmRotateRelaySecret,
      apiName: "rotateAdminRelaySecret",
      invoke: () => consoleCtrl.rotateRelaySecret(),
    },
  ];

  for (const c of cases) {
    // 4a. 通过 Escape 取消：零网络副作用
    const pEsc = c.invoke();
    const topEsc = overlays.getTop();
    assert.equal(topEsc?.type, OVERLAY_TYPES.CONFIRM, `${c.name} 必须通过 M07 confirm 栈弹出`);
    assert.equal(doc.body.textContent.includes(c.expectedCopy), true, `${c.name} 必须展示精确中文确认文案`);
    assert.equal(doc.activeElement?.textContent, UI_COPY.confirmToast.cancel, "高危弹窗默认焦点必须位于取消按钮");
    await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    const escRes = await pEsc;
    assert.equal(escRes.confirmed, false);
    assert.equal(api.calls.filter((x) => x.name === c.apiName).length, 0, `${c.name} 按 Esc 取消不得调用后端`);

    // 4b. 点击遮罩不得关闭弹窗，必须通过关闭按钮（×）/取消按钮取消且零网络副作用
    const pBg = c.invoke();
    const topBg = overlays.getTop();
    assert.equal(await overlays.handleBackdropClick(topBg.id), false, `${c.name} 点击遮罩不得关闭弹窗`);
    assert.equal(overlays.getTop()?.id, topBg.id, `${c.name} 点击遮罩后弹窗应保持打开`);
    const closeBtn = doc.body.querySelector("[data-confirm-close='true']");
    assert.ok(closeBtn, `${c.name} 确认弹窗必须提供右上角关闭按钮（×）`);
    closeBtn.click();
    const bgRes = await pBg;
    assert.equal(bgRes.confirmed, false);
    assert.equal(api.calls.filter((x) => x.name === c.apiName).length, 0, `${c.name} 点关闭按钮取消不得调用后端`);

    // 4c. 确认执行：精确调用 1 次后端
    const pOk = c.invoke();
    assert.equal(overlays.resolveActiveConfirm(true), true);
    const okRes = await pOk;
    assert.equal(okRes.confirmed, true);
    assert.equal(okRes.ok, true);
    assert.equal(api.calls.filter((x) => x.name === c.apiName).length, 1, `${c.name} 确认后应调用后端 1 次`);
  }

  // 当前登录管理员禁止自删与自停用
  const selfDel = await consoleCtrl.deleteUser("u-admin");
  assert.equal(selfDel.confirmed, false);
  assert.equal(selfDel.ok, false);
  const selfToggle = await consoleCtrl.toggleUserEnabled("u-admin");
  assert.equal(selfToggle.ok, false);

  consoleCtrl.destroy();
  overlays.destroy();
  store.destroy();
});

// ==================== 5. 槽位与用户 CRUD、模态浮层 LIFO 与失败回滚 ====================

test("5. 槽位/用户 CRUD 模态框注册于 M07 overlayManager、未登录一键引导与用户启停失败回滚", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  let failToggle = true;
  const api = createMockAdminApi({
    async updateAdminUser(id, patch) {
      if (failToggle) {
        throw new ApiError("fail", { status: 500, code: "UPSTREAM_BUSY" });
      }
      return createMockAdminApi().updateAdminUser(id, patch);
    },
  });

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const consoleCtrl = createAdminConsole({ container, store, overlays, api, doc, win });
  await consoleCtrl.mount();
  await consoleCtrl.setTab("slots");

  // 槽位按钮文案与过期判断
  assert.equal(
    getSlotPrimaryLoginActionLabel({ googleSignedIn: false, lastError: "" }),
    UI_COPY.admin.startRemoteLogin,
  );
  assert.equal(
    getSlotPrimaryLoginActionLabel({ googleSignedIn: false, lastError: "SLOT_AUTH_EXPIRED" }),
    UI_COPY.admin.reloginVerify,
  );
  assert.equal(isSlotAuthExpired({ googleSignedIn: false, lastError: "登录已失效" }), true);
  assert.equal(
    getSlotPrimaryLoginActionLabel({ loginInProgress: true }),
    UI_COPY.admin.stopRemoteLogin,
  );

  // 打开新建槽位模态框，验证挂载于 M07 MODAL 并可按 Esc 关闭
  consoleCtrl.openSlotModal(null);
  assert.equal(overlays.has(ADMIN_SLOT_MODAL_OVERLAY_ID), true);
  assert.equal(overlays.getTop().type, OVERLAY_TYPES.MODAL);
  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(overlays.has(ADMIN_SLOT_MODAL_OVERLAY_ID), false);

  // 打开新建用户模态框并提交创建
  consoleCtrl.openUserModal(null);
  assert.equal(overlays.has(ADMIN_USER_MODAL_OVERLAY_ID), true);
  const createRes = await consoleCtrl.submitUserForm({
    username: "new_member",
    password: "synthetic-test-pass",
    role: "user",
    slotId: "slot-7caec1f7",
    enabled: true,
  });
  assert.equal(createRes.ok, true);
  assert.equal(overlays.has(ADMIN_USER_MODAL_OVERLAY_ID), false);

  // 启动与停止远程登录
  const startRes = await consoleCtrl.startRemoteLogin("slot-90c63123");
  assert.equal(startRes.ok, true);
  assert.equal(startRes.started, true);
  assert.equal(win.openCalls.length, 1);
  assert.ok(win.openCalls[0].url.includes("#remote-login/slot-90c63123"));

  const stopRes = await consoleCtrl.stopRemoteLogin("slot-90c63123");
  assert.equal(stopRes.ok, true);

  // 用户启停写失败时自动回滚快照
  await consoleCtrl.setTab("users");
  const beforeEnabled = consoleCtrl.getState().users.find((u) => u.id === "u-member").enabled;
  const toggleRes = await consoleCtrl.toggleUserEnabled("u-member");
  assert.equal(toggleRes.ok, false);
  assert.equal(toggleRes.rolledBack, true);
  assert.equal(
    consoleCtrl.getState().users.find((u) => u.id === "u-member").enabled,
    beforeEnabled,
    "写操作失败必须回滚至操作前状态",
  );

  // 槽位绑定用户聚合
  const boundMap = buildSlotBoundUsersMap(consoleCtrl.getState().users);
  assert.ok(boundMap.get("slot-7caec1f7").length >= 1);

  consoleCtrl.destroy();
  overlays.destroy();
  store.destroy();
});

// ==================== 6. remote-login-view 路由、CDP 流、重连轻提示与跨窗口联动 ====================

test("6. remote-login-view 路由解析、CDP 画面流、瞬断自动重连轻提示与登录成功跨窗口同步刷新", async () => {
  assert.deepEqual(parseRemoteLoginHash("#remote-login/slot-90c63123?name=Slot%202"), {
    slotId: "slot-90c63123",
    slotName: "Slot 2",
  });
  assert.equal(parseRemoteLoginHash("#remote-login/../../etc/passwd"), null);
  assert.equal(buildRemoteLoginHash("slot-90c63123", "Slot 2"), "#remote-login/slot-90c63123?name=Slot%202");

  const parsedFrame = parseLoginFramePayload({
    data: "AAAA",
    width: 1024,
    height: 680,
    url: "https://accounts.google.com/v3/signin",
  });
  assert.equal(parsedFrame.imageUrl, "data:image/jpeg;base64,AAAA");
  assert.deepEqual(parsedFrame.viewport, REMOTE_LOGIN_VIEWPORT);

  const busFactory = createBroadcastBus();
  const { doc, win } = createFakeDom({ hash: "#remote-login/slot-90c63123?name=Gemini-Slot-2" });
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  let capturedStreamOpts = null;
  const api = createMockAdminApi({
    openSlotLoginStream(slotId, streamOpts) {
      api.calls.push({ name: "openSlotLoginStream", args: [slotId, streamOpts] });
      capturedStreamOpts = streamOpts;
      return {
        abort() {
          api.calls.push({ name: "abortSlotLoginStream", args: [slotId] });
        },
        done: Promise.resolve(),
      };
    },
  });

  // 挂载管理控制台以监听广播刷新
  const adminContainer = doc.createElement("div");
  doc.body.appendChild(adminContainer);
  const adminConsole = createAdminConsole({
    container: adminContainer,
    store,
    overlays,
    api,
    doc,
    win,
    broadcastChannelFactory: busFactory,
  });
  await adminConsole.mount();
  const slotsCallsBefore = api.calls.filter((c) => c.name === "listAdminSlots").length;

  // 挂载远程登录视图
  const rloginContainer = doc.createElement("div");
  doc.body.appendChild(rloginContainer);
  let successNotified = false;
  const remoteView = createRemoteLoginView({
    container: rloginContainer,
    store,
    overlays,
    api,
    doc,
    win,
    broadcastChannelFactory: busFactory,
    onLoginSuccess: () => {
      successNotified = true;
    },
  });
  const m = await remoteView.mount();
  assert.equal(m.authorized, true);
  assert.equal(m.started, true);
  assert.ok(capturedStreamOpts, "应自动建立只读 GET SSE 画面流");
  assert.equal(capturedStreamOpts.allowReconnect, true);

  // 模拟 CDP 画面帧推送
  capturedStreamOpts.onStatus("open", { attempt: 1, reconnectCount: 0 });
  const quickInputBeforeMeta = rloginContainer.querySelector("[data-rlogin-quick-input='true']");
  assert.ok(quickInputBeforeMeta, "快捷输入框应已挂载");
  quickInputBeforeMeta.value = "user@example.com";

  // 模拟后台每 2 秒推送的 meta 心跳：严禁重建 DOM、清空输入框或导致页面回顶
  capturedStreamOpts.onEvent({
    event: "meta",
    data: {
      type: "meta",
      url: "https://accounts.google.com/v3/signin/identifier",
      heading: "登录",
      state: "remote_browser",
    },
  });
  const quickInputAfterMeta = rloginContainer.querySelector("[data-rlogin-quick-input='true']");
  assert.equal(quickInputAfterMeta, quickInputBeforeMeta, "meta 事件必须原地增量更新，严禁重建输入框 DOM");
  assert.equal(quickInputAfterMeta.value, "user@example.com", "meta 事件严禁清空用户正在输入的内容");

  capturedStreamOpts.onEvent({
    event: "frame",
    data: {
      type: "frame",
      data: "/9j/4AAQSkZJRg==",
      width: 1024,
      height: 680,
      url: "https://accounts.google.com/signin",
    },
  });
  assert.equal(remoteView.getState().frameUrl, "data:image/jpeg;base64,/9j/4AAQSkZJRg==");
  assert.equal(remoteView.getState().connectionState, "connected");

  // 模拟瞬断重连轻提示
  capturedStreamOpts.onReconnectNotice(1, UI_COPY.feedback.reconnecting);
  assert.equal(remoteView.getState().connectionState, "reconnecting");
  assert.equal(remoteView.getState().reconnectNotice, UI_COPY.feedback.reconnecting);
  assert.ok(
    overlays.getActiveToasts().some((t) => t.message === UI_COPY.feedback.reconnecting),
    "瞬断重连必须触发轻提示",
  );

  // 模拟登录验证成功 -> 停止流并广播联动刷新 adminConsole 槽位
  capturedStreamOpts.onEvent({
    event: "signed_in",
    data: {
      type: "signed_in",
      slotId: "slot-90c63123",
      state: "signed_in",
      health: { googleSignedIn: true, googleAccount: "verified@example.com" },
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(successNotified, true);
  assert.equal(remoteView.getState().signedIn, true);
  assert.equal(rloginContainer.textContent.includes(REMOTE_LOGIN_COPY.verifiedSynced), true);
  assert.ok(
    api.calls.filter((c) => c.name === "listAdminSlots").length > slotsCallsBefore,
    "登录验证成功后应自动触发管理控制台同步刷新槽位状态",
  );

  remoteView.destroy();
  adminConsole.destroy();
  overlays.destroy();
  store.destroy();
});

// ==================== 7. remote-login-view 输入转发与 pagehide sendBeacon（零离开拦截） ====================

test("7. remote-login-view 坐标映射、点击/双击/拖拽/滚轮/键盘/粘贴转发与 pagehide 触发 sendBeacon 停止登录", async () => {
  // object-fit: contain 含上下黑边容器的精确换算
  const rect = { left: 100, top: 50, width: 1024, height: 880 };
  const contained = computeLoginContainedRect(rect, { width: 1024, height: 680 });
  assert.equal(contained.left, 100);
  assert.equal(contained.top, 150);
  assert.equal(contained.width, 1024);
  assert.equal(contained.height, 680);

  const insidePt = mapLoginClientPoint(612, 490, rect, { width: 1024, height: 680 });
  assert.equal(insidePt.inside, true);
  assert.ok(Math.abs(insidePt.x - 512) <= 1);
  assert.ok(Math.abs(insidePt.y - 340) <= 1);

  const outsidePt = mapLoginClientPoint(612, 80, rect, { width: 1024, height: 680 });
  assert.equal(outsidePt.inside, false);

  // 键盘过滤校验（IME、纯修饰键、Escape、Ctrl+V 均被安全忽略）
  assert.equal(buildLoginKeyInputPayload({ key: "Escape" }), null);
  assert.equal(buildLoginKeyInputPayload({ key: "Shift" }), null);
  assert.equal(buildLoginKeyInputPayload({ key: "a", isComposing: true }), null);
  assert.equal(buildLoginKeyInputPayload({ key: "v", ctrlKey: true }), null);
  assert.deepEqual(buildLoginKeyInputPayload({ key: "a" }), { type: "type", text: "a" });
  assert.deepEqual(buildLoginKeyInputPayload({ key: "Enter" }), {
    type: "key",
    key: "Enter",
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
  });

  const { doc, win, beaconCalls } = createFakeDom({ hash: "#remote-login/slot-90c63123" });
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  const sentInputs = [];
  const api = createMockAdminApi({
    async sendSlotLoginInput(slotId, payload) {
      sentInputs.push({ slotId, payload });
      return { ok: true, slotId };
    },
  });

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const remoteView = createRemoteLoginView({
    container,
    slotId: "slot-90c63123",
    store,
    overlays,
    api,
    doc,
    win,
  });
  await remoteView.mount();

  // 核心监听合规断言：零页面离开拦截、零全局 keydown、唯一 pagehide
  const forbiddenEventName = ["before", "unload"].join("");
  assert.equal(win.getListenerCount(forbiddenEventName), 0, "严禁注册页面离开拦截事件");
  assert.equal(win.getListenerCount("keydown"), 0, "严禁注册全局 window keydown 监听");
  assert.equal(doc.getListenerCount("keydown"), 0, "严禁注册全局 document keydown 监听");
  assert.equal(win.getListenerCount("pagehide"), 1, "必须注册 pagehide 监听回收登录进程");

  const vpRect = { left: 0, top: 0, width: 1024, height: 680 };

  // 单击 + 双击
  remoteView.handlePointerDown({ clientX: 200, clientY: 150, button: 0, rect: vpRect });
  remoteView.handlePointerUp({ clientX: 200, clientY: 150, button: 0, rect: vpRect });
  remoteView.handlePointerDown({ clientX: 201, clientY: 150, button: 0, rect: vpRect });
  remoteView.handlePointerUp({ clientX: 201, clientY: 150, button: 0, rect: vpRect });

  // 拖拽（拆分为 mousedown -> mousemove -> mouseup）
  remoteView.handlePointerDown({ clientX: 300, clientY: 200, button: 0, rect: vpRect });
  remoteView.handlePointerMove({
    clientX: 300 + LOGIN_DRAG_THRESHOLD_PX + 20,
    clientY: 220,
    rect: vpRect,
  });
  remoteView.handlePointerUp({
    clientX: 360,
    clientY: 240,
    button: 0,
    rect: vpRect,
  });

  // 滚轮、键盘与剪贴板粘贴
  remoteView.handleWheel({ clientX: 400, clientY: 300, deltaX: 0, deltaY: 120, rect: vpRect });
  remoteView.handleKeyDown({ key: "Enter", preventDefault() {} });
  remoteView.handleKeyDown({ key: "Escape", preventDefault() {} });
  remoteView.handlePaste({
    clipboardData: { getData: () => "user@example.com" },
    preventDefault() {},
  });

  await new Promise((r) => setTimeout(r, 80));

  const types = sentInputs.map((i) => i.payload.type);
  assert.equal(sentInputs[0].payload.type, "click");
  assert.equal(sentInputs[0].payload.clickCount, 1);
  assert.equal(sentInputs[1].payload.type, "click");
  assert.equal(sentInputs[1].payload.clickCount, 2);
  assert.ok(types.includes("mousedown"), "拖拽必须拆分发送 mousedown");
  assert.ok(types.includes("mousemove"), "拖拽必须拆分发送 mousemove");
  assert.ok(types.includes("mouseup"), "拖拽必须拆分发送 mouseup");
  assert.equal(types.includes("drag"), false, "不得发送后端不支持的 drag 类型");
  assert.ok(types.includes("wheel"), "必须转发滚轮事件");
  assert.ok(sentInputs.some((i) => i.payload.type === "key" && i.payload.key === "Enter"));
  assert.equal(
    sentInputs.some((i) => i.payload.key === "Escape"),
    false,
    "Escape 键不得转发，交由 M07 overlayManager 统一处理",
  );
  assert.ok(
    sentInputs.some((i) => i.payload.type === "paste" && i.payload.text === "user@example.com"),
    "必须转发剪贴板粘贴事件",
  );

  // 触发 pagehide -> 经 navigator.sendBeacon 精确投递 1 次停止登录请求
  win.dispatchEvent("pagehide", {});
  win.dispatchEvent("pagehide", {}); // 重复触发幂等去重
  assert.equal(beaconCalls.length, 1, "pagehide 必须且仅调用 1 次 navigator.sendBeacon");
  assert.equal(beaconCalls[0].url, "/api/admin/slots/slot-90c63123/login/stop");
  const beaconText =
    typeof beaconCalls[0].payload === "string"
      ? beaconCalls[0].payload
      : await beaconCalls[0].payload.text();
  const beaconJson = JSON.parse(beaconText);
  assert.equal(beaconJson.cancel, true);
  assert.equal(beaconJson.reason, "pagehide");
  assert.equal(beaconJson.sessionId, "sess-abc123");

  remoteView.destroy();
  overlays.destroy();
  store.destroy();

  // 补充校验：登录验证成功后触发 pagehide 不误发取消信标；输入遇 404 立即止损
  const env2 = createFakeDom({ hash: "#remote-login/slot-90c63123" });
  const store2 = createAppStore({ doc: env2.doc, win: env2.win });
  store2.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays2 = createOverlayManager({ doc: env2.doc, win: env2.win, autoAttach: false });
  let streamOpts2 = null;
  let inputCalls2 = 0;
  const api2 = createMockAdminApi({
    openSlotLoginStream(_slotId, opts) {
      streamOpts2 = opts;
      return { abort() {}, done: Promise.resolve() };
    },
    async sendSlotLoginInput() {
      inputCalls2 += 1;
      throw new ApiError("session ended", { status: 404, code: "NOT_FOUND" });
    },
  });
  const c2 = env2.doc.createElement("div");
  env2.doc.body.appendChild(c2);
  const rv2 = createRemoteLoginView({
    container: c2,
    slotId: "slot-90c63123",
    store: store2,
    overlays: overlays2,
    api: api2,
    doc: env2.doc,
    win: env2.win,
  });
  await rv2.mount();
  streamOpts2.onEvent({ event: "signed_in", data: { type: "signed_in", slotId: "slot-90c63123", state: "signed_in" } });
  env2.win.dispatchEvent("pagehide", {});
  assert.equal(env2.beaconCalls.length, 0, "登录验证成功后触发 pagehide 不得误发取消信标");
  rv2.destroy();

  // 404 会话结束止损校验
  const c3 = env2.doc.createElement("div");
  env2.doc.body.appendChild(c3);
  const rv3 = createRemoteLoginView({
    container: c3,
    slotId: "slot-90c63123",
    store: store2,
    overlays: overlays2,
    api: api2,
    doc: env2.doc,
    win: env2.win,
  });
  await rv3.mount();
  const r1 = rv3.forwardInput({ type: "key", key: "Enter" });
  const r2 = rv3.forwardInput({ type: "key", key: "Tab" });
  const [res1, res2] = await Promise.all([r1, r2]);
  assert.equal(res1.sent, false);
  assert.equal(res1.reason, "session_ended");
  assert.equal(res2.sent, false);
  assert.equal(inputCalls2, 1, "遇到 404 会话结束必须立即清空队列并停止发送");
  assert.equal(rv3.getState().loginState, "closed");
  rv3.destroy();
  overlays2.destroy();
  store2.destroy();
});

// ==================== 8. 静态安全与规范合规校验 ====================

test("8. M13 全量源码静态安全与合规校验（零 Stub、零离开拦截、零原生对话框、零重复全局 Escape、零废弃接口）", () => {
  const sourceFiles = [
    path.join(WEB_ROOT, "src/features/admin-console.js"),
    path.join(WEB_ROOT, "src/features/remote-login-view.js"),
    path.join(WEB_ROOT, "src/styles/admin.css"),
  ];
  const allM13Files = [...sourceFiles, path.join(WEB_ROOT, "test/admin-views.test.mjs")];

  const todoRe = new RegExp(`\\b(?:${["TO", "DO"].join("")}|${["FIX", "ME"].join("")})\\b`);
  const leaveGuardRe = new RegExp(["before", "unload"].join(""), "i");
  const nativeDialogRe = new RegExp(
    `(?:window\\.|globalThis\\.|\\b)(?:${["al", "ert"].join("")}|${["con", "firm"].join("")}|${["pro", "mpt"].join("")})\\s*\\(`,
  );
  const globalKeydownRe = /\b(?:window|win|document|doc)\.addEventListener\s*\(\s*["']keydown["']/;
  const legacyEndpointRe = new RegExp(
    [
      "/api/relay/upload/init",
      "/api/relay/download/sign",
      "/api/admin/relay/deploy-command",
      "/api/admin/config",
      "gemini-relay\\.inc\\.re",
    ].join("|"),
  );
  const forbiddenSiblingImportRe =
    /from\s+["'][^"']*(?:media-gallery|lightbox|genui-sandbox|canvas-drawer|composer|sidebar|secondary-views|personalization-views|markdown-katex|rich-cards|turn-renderer)/;

  for (const filePath of allM13Files) {
    const content = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(WEB_ROOT, filePath);
    assert.equal(todoRe.test(content), false, `${rel} 严禁残留占位标记`);
    assert.equal(leaveGuardRe.test(content), false, `${rel} 严禁出现页面离开拦截事件`);
    assert.equal(nativeDialogRe.test(content), false, `${rel} 严禁调用原生弹窗`);
  }

  for (const filePath of sourceFiles) {
    const content = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(WEB_ROOT, filePath);
    assert.equal(globalKeydownRe.test(content), false, `${rel} 严禁注册全局 keydown/Escape 监听`);
    assert.equal(legacyEndpointRe.test(content), false, `${rel} 严禁引用已废弃外部中转或明文配置接口`);
    assert.equal(forbiddenSiblingImportRe.test(content), false, `${rel} 严禁直接导入禁止兄弟模块`);
  }

  // 确认 ADMIN_TABS 导出完备
  assert.deepEqual(ADMIN_TABS, ["overview", "slots", "users", "relay"]);
  assert.equal(isStrictAdminUser({ role: "admin" }), true);
  assert.equal(isStrictAdminUser({ role: "user" }), false);
  assert.equal(formatProxyProbeResult({ ok: true, latencyMs: 18 }).message, "Connected (latency 18 ms)");
});

test("9. 账号槽位删除（M07 二次确认取消不触发、确认后调用 deleteAdminSlot 并移除槽位）与无闪屏持久外壳切换", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const api = createMockAdminApi();
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const adminConsole = createAdminConsole({
    container,
    store,
    overlays,
    api,
    doc,
    win,
  });

  await adminConsole.mount();
  const shellAfterMount = container.querySelector(".gem-admin-shell");
  assert.ok(shellAfterMount, "挂载后必须渲染 .gem-admin-shell");

  // 切换到账号槽位页签：外壳节点必须保持同一 DOM 引用（避免整页销毁白屏闪烁）
  await adminConsole.setTab("slots");
  const shellOnSlots = container.querySelector(".gem-admin-shell");
  assert.equal(shellOnSlots, shellAfterMount, "切换页签不得销毁重建 .gem-admin-shell 外壳");

  const delBtn = container.querySelector('[data-admin-slot-delete="slot-90c63123"]');
  assert.ok(delBtn, "槽位卡片必须渲染删除按钮 [data-admin-slot-delete]");

  // 1. 点击删除 -> 在 M07 确认框中点取消 -> 不得调用 deleteAdminSlot
  const cancelP = adminConsole.deleteSlot("slot-90c63123");
  await Promise.resolve();
  const cancelBtn = doc.body.querySelector("[data-overlay-action='cancel']");
  assert.ok(cancelBtn, "删除槽位必须弹出 M07 二次确认框");
  cancelBtn.click();
  await cancelP;
  assert.equal(api.calls.filter((c) => c.name === "deleteAdminSlot").length, 0);
  assert.equal(api.state.slots.length, 2);

  // 2. 点击删除 -> 在 M07 确认框中点确认 -> 调用 deleteAdminSlot 并从页面移除
  const confirmP = adminConsole.deleteSlot("slot-90c63123");
  await Promise.resolve();
  const okBtn = doc.body.querySelector("[data-overlay-action='confirm']");
  assert.ok(okBtn, "M07 二次确认框必须存在确认按钮");
  okBtn.click();
  await confirmP;
  assert.equal(api.calls.filter((c) => c.name === "deleteAdminSlot").length, 1);
  assert.deepEqual(api.calls.find((c) => c.name === "deleteAdminSlot").args, ["slot-90c63123"]);
  assert.equal(api.state.slots.length, 1);
  assert.equal(container.querySelector('[data-admin-slot-delete="slot-90c63123"]'), null);

  // 3. 连续切换多个管理页签：外壳始终保持零重建、无全局全屏淡入闪屏样式
  await adminConsole.setTab("users");
  assert.equal(container.querySelector(".gem-admin-shell"), shellAfterMount);
  await adminConsole.setTab("relay");
  assert.equal(container.querySelector(".gem-admin-shell"), shellAfterMount);
  await adminConsole.setTab("overview");
  assert.equal(container.querySelector(".gem-admin-shell"), shellAfterMount);

  // 4. styles.css 不得对 .gem-admin-shell / .gem-admin-panel 绑定全局 opacity:0 动画
  const stylesCss = fs.readFileSync(path.join(WEB_ROOT, "src/styles.css"), "utf8");
  assert.equal(
    /\.gem-admin-shell\s*,\s*\.gem-admin-panel[\s\S]{0,160}animation:\s*gemViewEnter/.test(stylesCss),
    false,
    "styles.css 不得在 .gem-admin-shell/.gem-admin-panel 上挂载全局 gemViewEnter 导致点击闪屏",
  );

  adminConsole.destroy();
  overlays.destroy();
  store.destroy();
});

test("10. remote-login-view 拒绝 accounts.google.com/accountchooser 伪造 signed_in，并在真实 gemini.google.com/app 登录时广播传播 health 与 googleAccount", async () => {
  const accountChooserUrl =
    "https://accounts.google.com/v3/signin/accountchooser?continue=https://gemini.google.com/app&ec=GAZAkgU";
  const busFactory = createBroadcastBus();
  const { doc, win } = createFakeDom({ hash: "#remote-login/slot-90c63123?name=Gemini-Slot-2" });
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  let capturedStreamOpts = null;
  const api = createMockAdminApi({
    openSlotLoginStream(slotId, streamOpts) {
      api.calls.push({ name: "openSlotLoginStream", args: [slotId, streamOpts] });
      capturedStreamOpts = streamOpts;
      return { abort() {}, done: Promise.resolve() };
    },
  });

  const receivedBroadcasts = [];
  const observerCh = busFactory("gemini_slot_login");
  observerCh.onmessage = (ev) => {
    receivedBroadcasts.push(ev.data);
  };

  const rloginContainer = doc.createElement("div");
  doc.body.appendChild(rloginContainer);
  let successCalls = 0;
  const remoteView = createRemoteLoginView({
    container: rloginContainer,
    store,
    overlays,
    api,
    doc,
    win,
    broadcastChannelFactory: busFactory,
    onLoginSuccess: () => {
      successCalls += 1;
    },
  });

  await remoteView.mount();
  assert.ok(capturedStreamOpts);

  // 1. 收到带 accounts.google.com/v3/signin/accountchooser 的伪造 signed_in -> 必须拒签并保持 waiting
  capturedStreamOpts.onEvent({
    event: "signed_in",
    data: {
      type: "signed_in",
      slotId: "slot-90c63123",
      state: "signed_in",
      url: accountChooserUrl,
      health: { googleSignedIn: true, googleAccount: "stale@example.com" },
    },
  });
  assert.equal(remoteView.getState().signedIn, false);
  assert.equal(remoteView.getState().loginState, "waiting");
  assert.equal(successCalls, 0);
  assert.equal(receivedBroadcasts.length, 0);
  const badgeAfterFake = rloginContainer.querySelector("[data-rlogin-badge='true']");
  assert.ok(badgeAfterFake, "远程登录状态徽标 [data-rlogin-badge='true'] 必须存在");
  assert.notEqual(badgeAfterFake.textContent.trim(), "Signed in");

  // 1b. isPlausibleSignedInPayload 直接校验：拒绝非 Gemini 域名 / 非 app 营销页 / consent & myaccount，但兼容省略 url
  assert.equal(isPlausibleSignedInPayload({ type: "signed_in", state: "signed_in" }), true);
  assert.equal(
    isPlausibleSignedInPayload({ type: "signed_in", url: "https://gemini.google.com/app" }),
    true,
  );
  for (const badUrl of [
    "https://example.com/app",
    "https://gemini.google.com/about",
    "https://gemini.google.com/faq",
    "https://consent.google.com/m?continue=https://gemini.google.com/app",
    "https://myaccount.google.com/security",
    accountChooserUrl,
  ]) {
    assert.equal(
      isPlausibleSignedInPayload({ type: "signed_in", url: badUrl }),
      false,
      `isPlausibleSignedInPayload 必须拒绝 ${badUrl}`,
    );
  }

  // 2. 收到带 pageUrl=accountchooser 的 meta state=signed_in 或 health.googleSignedIn=false -> 同样拒签
  capturedStreamOpts.onEvent({
    event: "meta",
    data: {
      type: "meta",
      slotId: "slot-90c63123",
      state: "signed_in",
      pageUrl: accountChooserUrl,
    },
  });
  assert.equal(remoteView.getState().signedIn, false);
  assert.equal(remoteView.getState().loginState, "waiting");
  assert.equal(successCalls, 0);

  capturedStreamOpts.onEvent({
    event: "signed_in",
    data: {
      type: "signed_in",
      slotId: "slot-90c63123",
      state: "signed_in",
      url: "https://gemini.google.com/app",
      health: { googleSignedIn: false },
    },
  });
  assert.equal(remoteView.getState().signedIn, false);
  assert.equal(remoteView.getState().loginState, "waiting");
  assert.equal(successCalls, 0);

  // 3. 收到真实 https://gemini.google.com/app 的 signed_in -> 成功转态并通过 gemini_slot_login 传播 health / googleAccount
  capturedStreamOpts.onEvent({
    event: "signed_in",
    data: {
      type: "signed_in",
      slotId: "slot-90c63123",
      state: "signed_in",
      url: "https://gemini.google.com/app",
      googleAccount: "verified-user@gmail.com",
      health: {
        googleSignedIn: true,
        googleAccount: "verified-user@gmail.com",
        online: true,
      },
    },
  });
  assert.equal(remoteView.getState().signedIn, true);
  assert.equal(remoteView.getState().loginState, "signed_in");
  assert.equal(successCalls, 1);
  assert.equal(receivedBroadcasts.length, 1);
  assert.equal(receivedBroadcasts[0].slotId, "slot-90c63123");
  assert.equal(receivedBroadcasts[0].health?.googleSignedIn, true);
  assert.equal(receivedBroadcasts[0].health?.googleAccount, "verified-user@gmail.com");

  observerCh.close();
  remoteView.destroy();
  overlays.destroy();
  store.destroy();
});

test("11. admin-console isSlotAuthExpired 排除瞬态非鉴权错误且 handleLoginCompleteEvent 同步更新 store.setSlotStatus(health + online)", async () => {
  // 1. 瞬态网络/代理错误不得误判为登录失效；authExpired:true 或明确鉴权错误仍判为失效
  assert.equal(isSlotAuthExpired({ googleSignedIn: false, lastError: "" }), false);
  assert.equal(isSlotAuthExpired({ googleSignedIn: false, lastError: "proxy timeout 502" }), false);
  assert.equal(isSlotAuthExpired({ googleSignedIn: false, lastError: "connect ECONNREFUSED 127.0.0.1:10808" }), false);
  assert.equal(isSlotAuthExpired({ googleSignedIn: false, authExpired: true, lastError: "" }), true);
  assert.equal(isSlotAuthExpired({ googleSignedIn: false, lastError: "SLOT_AUTH_EXPIRED" }), true);
  assert.equal(
    getSlotPrimaryLoginActionLabel({ googleSignedIn: false, lastError: "proxy timeout 502" }),
    UI_COPY.admin.startRemoteLogin,
  );

  // 2. handleLoginCompleteEvent（经 BroadcastChannel gemini_slot_login 触发）刷新槽位并更新 store.slotStatus.health + online
  const busFactory = createBroadcastBus();
  const { doc, win } = createFakeDom();
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  store.setSlotStatus({
    slotId: "slot-90c63123",
    online: false,
    googleSignedIn: false,
    googleAccount: "",
    health: { googleSignedIn: false, googleAccount: "", online: false },
  });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const api = createMockAdminApi();

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const adminConsole = createAdminConsole({
    container,
    store,
    overlays,
    api,
    doc,
    win,
    broadcastChannelFactory: busFactory,
  });
  await adminConsole.mount();

  // 模拟后端在登录成功后已恢复该槽位
  api.state.slots = api.state.slots.map((s) =>
    s.id === "slot-90c63123"
      ? {
          ...s,
          online: true,
          googleSignedIn: true,
          googleAccount: "verified-slot2@gmail.com",
          lastError: "",
        }
      : s,
  );

  const senderCh = busFactory("gemini_slot_login");
  senderCh.postMessage({
    type: "slot_login_complete",
    slotId: "slot-90c63123",
    slotName: "Gemini-Slot-2",
    googleAccount: "verified-slot2@gmail.com",
    health: {
      googleSignedIn: true,
      googleAccount: "verified-slot2@gmail.com",
      online: true,
    },
  });

  await new Promise((r) => setTimeout(r, 25));

  const nextSlotStatus = store.getState().slotStatus;
  assert.equal(nextSlotStatus.slotId, "slot-90c63123");
  assert.equal(nextSlotStatus.online, true);
  assert.equal(nextSlotStatus.googleSignedIn, true);
  assert.equal(nextSlotStatus.googleAccount, "verified-slot2@gmail.com");
  assert.equal(nextSlotStatus.health?.googleSignedIn, true);
  assert.equal(nextSlotStatus.health?.online, true);
  assert.equal(nextSlotStatus.health?.googleAccount, "verified-slot2@gmail.com");

  // 3. handleLoginCompleteEvent 去重（同一 sessionId/slotId 短窗重复投递只刷新一次）与跨槽位 store.slotStatus 保护
  const listCallsBeforeDedupe = api.calls.filter((c) => c.name === "listAdminSlots").length;
  const dupMsg = {
    type: "slot_login_complete",
    slotId: "slot-90c63123",
    sessionId: "sess-dedupe-1",
    state: "signed_in",
    googleAccount: "verified-slot2@gmail.com",
  };
  senderCh.postMessage(dupMsg);
  senderCh.postMessage(dupMsg);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(
    api.calls.filter((c) => c.name === "listAdminSlots").length - listCallsBeforeDedupe,
    1,
    "短窗内重复 slot_login_complete 事件必须去重仅刷新一次",
  );

  // 跨槽位保护：当前绑定 slot-7caec1f7，收到 slot-90c63123 登录完成事件不得覆盖 slot-7caec1f7
  store.setSlotStatus({
    slotId: "slot-7caec1f7",
    online: false,
    googleSignedIn: false,
    googleAccount: "",
  });
  senderCh.postMessage({
    type: "slot_login_complete",
    slotId: "slot-90c63123",
    sessionId: "sess-other-slot",
    state: "signed_in",
    googleAccount: "verified-slot2@gmail.com",
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(store.getState().slotStatus.slotId, "slot-7caec1f7");
  assert.equal(store.getState().slotStatus.googleSignedIn, false);

  senderCh.close();
  adminConsole.destroy();
  overlays.destroy();
  store.destroy();
});

test("12. remote-login-view mount() 从 #remote-login/slot-1?nodeId=node-a 解析并透传 nodeId", async () => {
  const { doc, win } = createFakeDom({ hash: "#remote-login/slot-1?nodeId=node-a&name=NodeA-Slot1" });
  const store = createAppStore({ doc, win });
  store.setUser({ id: "u-admin", username: "admin_owner", role: "admin" });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const baseApi = createMockAdminApi();
  const startLoginCalls = [];
  const api = createMockAdminApi({
    async startSlotLogin(slotId, payload, opts) {
      startLoginCalls.push({ slotId, payload, opts });
      return baseApi.startSlotLogin(slotId, payload, opts);
    },
  });

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const remoteView = createRemoteLoginView({
    container,
    store,
    overlays,
    api,
    doc,
    win,
  });
  const m = await remoteView.mount();
  assert.equal(m.authorized, true);
  assert.equal(m.started, true);

  assert.equal(startLoginCalls.length, 1);
  assert.equal(startLoginCalls[0].slotId, "slot-1");
  assert.equal(startLoginCalls[0].opts?.nodeId, "node-a");

  const streamCall = api.calls.find((c) => c.name === "openSlotLoginStream");
  assert.equal(streamCall?.args?.[0], "slot-1");
  assert.equal(streamCall?.args?.[1]?.nodeId, "node-a");

  remoteView.destroy();
  overlays.destroy();
  store.destroy();
});
