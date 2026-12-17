/**
 * M08 Frontend-Media 确定性单元测试（Node 22 node:test，零浏览器依赖）。
 * 覆盖：
 * 1. 多图自适应比例网格布局计算（1/2/3/4/5+ 张零拉伸零裁切）
 * 2. ?download=1 直链拼装、URL 安全白名单与音视频原生流式卡片属性
 * 3. 410 过期与 403 密钥轮换单次续签防死循环守卫与并发合流
 * 4. 纯客户端 PNG 转码剪贴板复制与位图释放（零后端转码）
 * 5. 参考再创作载体（匹配 draft-store 白名单）与历史用户上传图缩略图
 * 6. 灯箱接入 M07 overlay-manager 浮层栈注册、LIFO Esc 收起、遮罩与卸载清理
 * 7. M08 静态合规守卫（零 TODO/FIXME、零全局 keydown、零原生弹窗、零旧中转依赖）
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { UI_COPY } from "../src/core/ui-copy.js";
import { createApiClient } from "../src/core/api-client.js";
import {
  OVERLAY_TYPES,
  OVERLAY_PRIORITIES,
  createOverlayManager,
} from "../src/core/overlay-manager.js";
import { createDraftStore } from "../src/core/draft-store.js";
import { createAppStore } from "../src/core/app-store.js";
import {
  MEDIA_KINDS,
  MEDIA_STATES,
  IMAGE_LAYOUT_VARIANTS,
  isSafeMediaStreamUrl,
  extractMediaToken,
  buildMediaDirectDownloadUrl,
  parseAspectRatio,
  formatAspectRatioCss,
  formatMediaDuration,
  formatByteSize,
  normalizeMediaItem,
  normalizeUserImageAttachment,
  computeImageGridLayout,
  buildRemixReferencePayload,
  transcodeBlobToPngBlob,
  copyImageAsPngToClipboard,
  createMediaRecoveryController,
  createMediaGallery,
  createUserImageThumbnails,
} from "../src/features/media-gallery.js";
import {
  LIGHTBOX_OVERLAY_ID,
  LIGHTBOX_MIN_ZOOM,
  LIGHTBOX_MAX_ZOOM,
  createLightbox,
} from "../src/features/lightbox.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");

// ==================== 轻量可确定性 DOM 模拟器 ====================
class MockElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.textContent = "";
    this._innerHTML = "";
    this.src = "";
    this.href = "";
    this.alt = "";
    this.poster = "";
    this.controls = false;
    this.playsInline = false;
    this.preload = "";
    this.paused = false;
    this.loadCount = 0;
    this.focusCount = 0;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    this.style = {
      _props: new Map(),
      transform: "",
      cssText: "",
      setProperty(k, v) {
        this._props.set(k, String(v));
      },
      getPropertyValue(k) {
        return this._props.get(k) || "";
      },
    };
    this.classList = {
      add: (...cls) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.add(c);
        this.className = Array.from(set).join(" ");
      },
      contains: (c) => this.className.split(/\s+/).includes(c),
    };
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHTML = String(val ?? "");
    if (this._innerHTML === "") {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
    }
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument?.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild(child) {
    if (!child) return child;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  setAttribute(name, value) {
    this.attributes.set(String(name), String(value));
  }

  getAttribute(name) {
    return this.attributes.has(String(name))
      ? this.attributes.get(String(name))
      : null;
  }

  removeAttribute(name) {
    this.attributes.delete(String(name));
    if (name === "src") this.src = "";
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(type, event = {}) {
    const ev = {
      type,
      target: event.target ?? this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this._stopped = true;
      },
      ...event,
    };
    for (const fn of Array.from(this.listeners.get(type) || [])) {
      fn(ev);
    }
    return ev;
  }

  focus() {
    this.focusCount += 1;
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
  }

  pause() {
    this.paused = true;
  }

  load() {
    this.loadCount += 1;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children || []) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matchesSelector(el, selector) {
  if (selector.startsWith(".")) {
    return el.className.split(/\s+/).includes(selector.slice(1));
  }
  return el.tagName === selector.toUpperCase();
}

function createMockDocument() {
  const doc = {
    body: null,
    activeElement: null,
    listeners: new Map(),
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    addEventListener(type, fn) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, new Set());
      doc.listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      doc.listeners.get(type)?.delete(fn);
    },
    dispatchEvent(type, ev) {
      for (const fn of Array.from(doc.listeners.get(type) || [])) {
        fn(ev);
      }
    },
  };
  doc.body = new MockElement("body", doc);
  return doc;
}

function createMockWindow() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(type, ev) {
      for (const fn of Array.from(listeners.get(type) || [])) {
        fn(ev);
      }
    },
  };
}

function makeMockResponse(status, body, headers = {}) {
  const isJson = body !== null && typeof body === "object" && !(body instanceof Uint8Array);
  const textBody = isJson ? JSON.stringify(body) : typeof body === "string" ? body : "";
  const bytes =
    body instanceof Uint8Array
      ? body
      : new TextEncoder().encode(textBody);
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
  );
  if (isJson && !headerMap.has("content-type")) {
    headerMap.set("content-type", "application/json; charset=utf-8");
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) ?? null,
    },
    async json() {
      return isJson ? body : JSON.parse(textBody);
    },
    async text() {
      return textBody;
    },
    async blob() {
      return new Blob([bytes], {
        type: headerMap.get("content-type") || "image/webp",
      });
    },
  };
}

// ==================== 1. 多图自适应比例网格布局计算 ====================
test("computeImageGridLayout：1/2/3/4/5+ 张按原始宽高比排布且严禁拉伸裁切", () => {
  // 1 张：横图 / 方图 / 竖图分别约束合理上限宽度
  const singleLandscape = computeImageGridLayout([
    { mediaId: "img1", width: 1600, height: 900 },
  ]);
  assert.equal(singleLandscape.variant, IMAGE_LAYOUT_VARIANTS.SINGLE);
  assert.equal(singleLandscape.maxWidthPx, 708);
  assert.equal(singleLandscape.rows.length, 1);
  assert.equal(singleLandscape.rows[0].items[0].widthPercent, 100);
  assert.equal(singleLandscape.rows[0].items[0].objectFit, "contain");
  assert.equal(singleLandscape.rows[0].items[0].cssAspectRatio, "1600 / 900");

  const singleSquare = computeImageGridLayout([
    { mediaId: "sq1", width: 1024, height: 1024 },
  ]);
  assert.equal(singleSquare.maxWidthPx, 540);

  const singlePortrait = computeImageGridLayout([
    { mediaId: "pt1", aspectRatio: "9:16" },
  ]);
  assert.equal(singlePortrait.maxWidthPx, 420);
  assert.ok(Math.abs(singlePortrait.rows[0].items[0].aspectRatio - 9 / 16) < 0.001);

  // 2 张混比：单行等高，按宽高比分配宽度占比守恒
  const duoMixed = computeImageGridLayout([
    { mediaId: "d1", width: 1600, height: 900 },
    { mediaId: "d2", width: 900, height: 1200 },
  ]);
  assert.equal(duoMixed.variant, IMAGE_LAYOUT_VARIANTS.DUO);
  assert.equal(duoMixed.rows.length, 1);
  assert.equal(duoMixed.rows[0].items.length, 2);
  const duoSumPct =
    duoMixed.rows[0].items[0].widthPercent + duoMixed.rows[0].items[1].widthPercent;
  assert.ok(Math.abs(duoSumPct - 100) < 0.01);
  assert.ok(duoMixed.rows[0].items[0].widthPercent > duoMixed.rows[0].items[1].widthPercent);

  // 2 张超宽全景：拆成两行防止过扁
  const duoUltraWide = computeImageGridLayout([
    { mediaId: "uw1", width: 2400, height: 1000 },
    { mediaId: "uw2", width: 2400, height: 1000 },
  ]);
  assert.equal(duoUltraWide.rows.length, 2);

  // 3 张竖图：总比 <= 3.4，单行三列等高
  const trioPortraits = computeImageGridLayout([
    { mediaId: "t1", aspectRatio: "3:4" },
    { mediaId: "t2", aspectRatio: "3:4" },
    { mediaId: "t3", aspectRatio: "3:4" },
  ]);
  assert.equal(trioPortraits.variant, IMAGE_LAYOUT_VARIANTS.TRIO);
  assert.equal(trioPortraits.rows.length, 1);
  assert.equal(trioPortraits.rows[0].items.length, 3);

  // 3 张横图：首张宽图独占第一行，后两张同行等高
  const trioLandscapes = computeImageGridLayout([
    { mediaId: "tl1", aspectRatio: "16:9" },
    { mediaId: "tl2", aspectRatio: "16:9" },
    { mediaId: "tl3", aspectRatio: "16:9" },
  ]);
  assert.equal(trioLandscapes.rows.length, 2);
  assert.equal(trioLandscapes.rows[0].items.length, 1);
  assert.equal(trioLandscapes.rows[1].items.length, 2);

  // 4 张：默认 2+2
  const quad = computeImageGridLayout([
    { mediaId: "q1", width: 1024, height: 1024 },
    { mediaId: "q2", width: 1024, height: 1024 },
    { mediaId: "q3", width: 1024, height: 1024 },
    { mediaId: "q4", width: 1024, height: 1024 },
  ]);
  assert.equal(quad.variant, IMAGE_LAYOUT_VARIANTS.QUAD);
  assert.equal(quad.rows.length, 2);
  assert.equal(quad.rows[0].items.length, 2);
  assert.equal(quad.rows[1].items.length, 2);

  // 5-7 张混比：全覆盖索引、零裁切、宽度守恒且尾行不留孤立竖图
  const multi5 = computeImageGridLayout([
    { mediaId: "m1", aspectRatio: "4:3" },
    { mediaId: "m2", aspectRatio: "3:4" },
    { mediaId: "m3", aspectRatio: "1:1" },
    { mediaId: "m4", aspectRatio: "4:3" },
    { mediaId: "m5", aspectRatio: "3:4" },
  ]);
  assert.equal(multi5.variant, IMAGE_LAYOUT_VARIANTS.MULTI);
  const seenIndexes = [];
  for (const row of multi5.rows) {
    let pctSum = 0;
    for (const item of row.items) {
      seenIndexes.push(item.index);
      pctSum += item.widthPercent;
      assert.equal(item.objectFit, "contain");
    }
    assert.ok(Math.abs(pctSum - 100) < 0.02);
  }
  assert.deepEqual(seenIndexes, [0, 1, 2, 3, 4]);
  assert.ok(multi5.rows[multi5.rows.length - 1].items.length >= 2);
});

// ==================== 2. ?download=1 直链拼装、安全白名单与音视频卡片 ====================
test("buildMediaDirectDownloadUrl 与音视频原生流式卡片渲染校验", () => {
  assert.equal(isSafeMediaStreamUrl("/api/gemini/media/tok_abc123"), true);
  assert.equal(isSafeMediaStreamUrl("/api/gemini/images/img_9/png"), true);
  assert.equal(isSafeMediaStreamUrl("javascript:alert(1)"), false);
  assert.equal(isSafeMediaStreamUrl("data:image/png;base64,AAAA"), false);
  assert.equal(isSafeMediaStreamUrl("blob:https://gemini.example.com/123"), false);
  assert.equal(isSafeMediaStreamUrl("https://evil.example/api/gemini/media/tok"), false);
  assert.equal(isSafeMediaStreamUrl("//evil.example/api/gemini/media/tok"), false);
  assert.equal(isSafeMediaStreamUrl("/api/gemini/media/../secret"), false);

  assert.equal(extractMediaToken("/api/gemini/media/tok_xyz%2B1?v=2"), "tok_xyz+1");
  assert.equal(extractMediaToken("/api/gemini/images/img_1/png"), "");

  assert.equal(
    buildMediaDirectDownloadUrl("/api/gemini/media/tok_1"),
    "/api/gemini/media/tok_1?download=1",
  );
  assert.equal(
    buildMediaDirectDownloadUrl("/api/gemini/media/tok_1?fmt=orig#top"),
    "/api/gemini/media/tok_1?fmt=orig&download=1#top",
  );
  assert.equal(
    buildMediaDirectDownloadUrl("/api/gemini/media/tok_1?download=1"),
    "/api/gemini/media/tok_1?download=1",
  );
  assert.equal(buildMediaDirectDownloadUrl("javascript:void(0)"), "");
  assert.equal(parseAspectRatio("16 / 9").toFixed(3), (16 / 9).toFixed(3));
  assert.equal(formatAspectRatioCss(1.5), "1.5 / 1");
  assert.equal(formatMediaDuration(125), "2:05");
  assert.equal(formatMediaDuration(3665), "1:01:05");
  assert.equal(formatMediaDuration(0), "");
  assert.equal(formatByteSize(1536), "1.5 KB");

  // 验证视频和音频卡片原生属性与 ?download=1 按钮
  const doc = createMockDocument();
  const gallery = createMediaGallery({
    cid: "c_media_1",
    doc,
    items: [
      {
        mediaId: "vid_1",
        kind: "video",
        streamUrl: "/api/gemini/media/tok_vid_1",
        posterUrl: "/api/gemini/media/tok_poster_1",
        alt: "日落延时视频",
        durationSec: 18,
      },
      {
        mediaId: "aud_1",
        kind: "audio",
        streamUrl: "/api/gemini/media/tok_aud_1",
        alt: "轻音乐配乐",
        durationSec: 94,
      },
      {
        mediaId: "bad_1",
        kind: "image",
        streamUrl: "https://evil.invalid/api/gemini/media/x",
      },
    ],
  });

  // 不安全外域项已被自动过滤
  assert.equal(gallery.getItems().length, 2);

  const videoEl = gallery.element.querySelector("video");
  assert.ok(videoEl);
  assert.equal(videoEl.controls, true);
  assert.equal(videoEl.playsInline, true);
  assert.equal(videoEl.getAttribute("playsinline"), "");
  assert.equal(videoEl.preload, "metadata");
  assert.equal(videoEl.src, "/api/gemini/media/tok_vid_1");
  assert.equal(videoEl.poster, "/api/gemini/media/tok_poster_1");

  const audioEl = gallery.element.querySelector("audio");
  assert.ok(audioEl);
  assert.equal(audioEl.controls, true);
  assert.equal(audioEl.preload, "metadata");
  assert.equal(audioEl.src, "/api/gemini/media/tok_aud_1");

  const anchors = gallery.element.querySelectorAll("a");
  // Footer download + error-overlay download for each of video/audio.
  assert.equal(anchors.length, 4);
  assert.equal(anchors[0].href, "/api/gemini/media/tok_vid_1?download=1");
  assert.ok(anchors.some((a) => a.href === "/api/gemini/media/tok_aud_1?download=1"));
  assert.ok(anchors[0].children.some((c) => c.textContent === UI_COPY.canvasMedia.downloadVideo));
  assert.ok(
    anchors.some((a) =>
      a.children.some((c) => c.textContent === UI_COPY.canvasMedia.downloadAudio),
    ),
  );

  // 卸载清理释放音视频流
  gallery.destroy();
  assert.equal(videoEl.paused, true);
  assert.equal(videoEl.src, "");
  assert.equal(audioEl.paused, true);
  assert.equal(audioEl.src, "");
});

// ==================== 3. 410 过期与 403 密钥轮换单次续签防死循环守卫 ====================
test("createMediaRecoveryController：410/403 单次无感续签、并发合流与防死循环守卫", async () => {
  let headCalls = 0;
  let refreshCalls = 0;
  let headStatus = 410;

  const mockApi = createApiClient({
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || "GET").toUpperCase();
      if (method === "HEAD") {
        headCalls += 1;
        return makeMockResponse(headStatus, "");
      }
      if (url === "/api/gemini/media/refresh" && method === "POST") {
        refreshCalls += 1;
        const body = JSON.parse(init.body);
        const id = body.mediaIds[0];
        return makeMockResponse(200, {
          items: [
            {
              mediaId: id,
              streamUrl: `/api/gemini/media/fresh_${id}_${refreshCalls}`,
            },
          ],
        });
      }
      return makeMockResponse(404, { error: "not found" });
    },
  });

  const urlUpdates = [];
  const controller = createMediaRecoveryController({
    cid: "cid_410",
    apiClient: mockApi,
    onUrlUpdated: (ev) => urlUpdates.push(ev),
  });

  // 场景 A：410 过期 + 并发双触发合流 -> 仅发起 1 次续签
  controller.registerItem({
    mediaId: "m_410",
    streamUrl: "/api/gemini/media/expired_token",
  });
  const [res1, res2] = await Promise.all([
    controller.handleError("m_410"),
    controller.handleError("m_410"),
  ]);
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  assert.equal(res1.refreshed, true);
  assert.equal(res1.streamUrl, "/api/gemini/media/fresh_m_410_1");
  assert.equal(refreshCalls, 1);
  assert.equal(headCalls, 1);
  assert.equal(urlUpdates.length, 1);
  assert.equal(controller.getState("m_410").state, MEDIA_STATES.RETRYING);

  // 防死循环核心断言：续签后重载仍然失败，第 2 次 handleError 严禁再发请求，立即进入 error 态
  const resExhausted = await controller.handleError("m_410");
  assert.equal(resExhausted.ok, false);
  assert.equal(resExhausted.retryExhausted, true);
  assert.equal(resExhausted.state, MEDIA_STATES.ERROR);
  assert.equal(controller.getState("m_410").errorMessage, UI_COPY.feedback.mediaExpired);
  assert.equal(refreshCalls, 1);
  assert.equal(headCalls, 1);

  // 再次误触发 handleError 仍保持零请求
  const resExhaustedAgain = await controller.handleError("m_410");
  assert.equal(resExhaustedAgain.ok, false);
  assert.equal(refreshCalls, 1);

  // 用户显式点击“资源加载失败，点击重试”允许手动重试一次；若重载又错仍不循环
  const manualRes = await controller.manualRetry("m_410");
  assert.equal(manualRes.ok, true);
  assert.equal(refreshCalls, 2);
  const afterManualErr = await controller.handleError("m_410");
  assert.equal(afterManualErr.ok, false);
  assert.equal(afterManualErr.retryExhausted, true);
  assert.equal(refreshCalls, 2);

  // 场景 B：403（中转密钥轮换失效）自动单次续签成功
  headStatus = 403;
  controller.registerItem({
    mediaId: "m_403",
    streamUrl: "/api/gemini/media/old_key_token",
  });
  const res403 = await controller.handleError("m_403");
  assert.equal(res403.ok, true);
  assert.equal(res403.refreshed, true);
  assert.equal(res403.streamUrl, "/api/gemini/media/fresh_m_403_3");
  assert.equal(refreshCalls, 3);

  // 成功加载后状态复位为 loaded
  controller.markLoaded("m_403");
  assert.equal(controller.getState("m_403").state, MEDIA_STATES.LOADED);

  // 场景 C：无 mediaId 的媒体出错时零网络请求，直接进入 error 态
  controller.registerItem({
    mediaId: "",
    itemKey: "__no_id",
    streamUrl: "/api/gemini/media/anon_tok",
  });
  const noIdRes = await controller.handleError("__no_id");
  assert.equal(noIdRes.ok, false);
  assert.equal(noIdRes.state, MEDIA_STATES.ERROR);
  assert.equal(refreshCalls, 3);

  controller.destroy();
});

test("createMediaRecoveryController：续签接口自身失败时止步 error 态不循环", async () => {
  let refreshCalls = 0;
  const failingApi = createApiClient({
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || "GET").toUpperCase();
      if (method === "HEAD") return makeMockResponse(410, "");
      if (url === "/api/gemini/media/refresh") {
        refreshCalls += 1;
        return makeMockResponse(500, { error: "upstream error" });
      }
      return makeMockResponse(500, "");
    },
  });

  const controller = createMediaRecoveryController({
    cid: "cid_fail",
    apiClient: failingApi,
  });
  controller.registerItem({
    mediaId: "m_broken",
    streamUrl: "/api/gemini/media/bad_tok",
  });

  const first = await controller.handleError("m_broken");
  assert.equal(first.ok, false);
  assert.equal(first.state, MEDIA_STATES.ERROR);
  assert.equal(first.retryExhausted, true);
  assert.equal(refreshCalls, 1);

  const second = await controller.handleError("m_broken");
  assert.equal(second.ok, false);
  assert.equal(refreshCalls, 1);
  controller.destroy();
});

// ==================== 4. 纯客户端 PNG 转码剪贴板复制 ====================
test("copyImageAsPngToClipboard：拉取流式字节（含 410 单次续签）、客户端转 PNG、释放位图并弹轻提示", async () => {
  const requests = [];
  const mockApi = createApiClient({
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || "GET").toUpperCase();
      requests.push({ method, url });
      if (url === "/api/gemini/media/old_copy_tok") {
        return makeMockResponse(410, { code: "MEDIA_TOKEN_EXPIRED", error: "expired" });
      }
      if (url === "/api/gemini/media/refresh" && method === "POST") {
        return makeMockResponse(200, {
          items: [
            {
              mediaId: "img_copy_1",
              streamUrl: "/api/gemini/media/fresh_copy_tok",
            },
          ],
        });
      }
      if (url === "/api/gemini/media/fresh_copy_tok") {
        return makeMockResponse(200, new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
          "content-type": "image/webp",
        });
      }
      return makeMockResponse(404, "");
    },
  });

  const om = createOverlayManager({ doc: null, win: null, autoAttach: false });
  let bitmapClosed = false;
  let drawCalledWith = null;
  let toBlobMime = "";
  const writtenItems = [];
  const updatedUrls = [];

  class MockClipboardItem {
    constructor(entries) {
      this.entries = entries;
    }
  }

  const mockClipboard = {
    async write(list) {
      for (const item of list) {
        const val = await item.entries["image/png"];
        writtenItems.push({ mime: "image/png", blob: val });
      }
    },
  };

  const mockCreateImageBitmap = async (blob) => {
    assert.ok(blob instanceof Blob);
    return {
      width: 640,
      height: 480,
      close() {
        bitmapClosed = true;
      },
    };
  };

  const mockCreateCanvas = (w, h) => ({
    width: w,
    height: h,
    getContext(type) {
      assert.equal(type, "2d");
      return {
        drawImage(bm, x, y, dw, dh) {
          drawCalledWith = { width: bm.width, height: bm.height, x, y, dw, dh };
        },
      };
    },
    toBlob(cb, mime) {
      toBlobMime = mime;
      cb(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: mime }));
    },
  });

  const directPng = await transcodeBlobToPngBlob(
    new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }),
    {
      createImageBitmapImpl: mockCreateImageBitmap,
      createCanvasImpl: mockCreateCanvas,
    },
  );
  assert.equal(directPng.type, "image/png");
  assert.equal(bitmapClosed, true);

  bitmapClosed = false;
  const result = await copyImageAsPngToClipboard(
    {
      mediaId: "img_copy_1",
      kind: "image",
      streamUrl: "/api/gemini/media/old_copy_tok",
    },
    {
      cid: "cid_copy",
      apiClient: mockApi,
      overlayManager: om,
      clipboard: mockClipboard,
      ClipboardItemCtor: MockClipboardItem,
      createImageBitmapImpl: mockCreateImageBitmap,
      createCanvasImpl: mockCreateCanvas,
      onUrlUpdated: (ev) => updatedUrls.push(ev),
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.mimeType, "image/png");
  assert.equal(result.refreshed, true);
  assert.equal(result.streamUrl, "/api/gemini/media/fresh_copy_tok");
  assert.equal(bitmapClosed, true);
  assert.equal(toBlobMime, "image/png");
  assert.deepEqual(drawCalledWith, {
    width: 640,
    height: 480,
    x: 0,
    y: 0,
    dw: 640,
    dh: 480,
  });
  assert.equal(writtenItems.length, 1);
  assert.equal(writtenItems[0].blob.type, "image/png");
  assert.equal(updatedUrls.length, 1);
  assert.equal(updatedUrls[0].streamUrl, "/api/gemini/media/fresh_copy_tok");

  // 确认弹出“图片已复制”轻提示且全程未调用任何旧服务端 PNG 转码接口
  const toasts = om.getActiveToasts();
  assert.ok(toasts.some((t) => t.message === UI_COPY.canvasMedia.imageCopied));
  assert.equal(
    requests.some((r) => r.url.includes("/png")),
    false,
  );
  om.destroy();
});

// ==================== 5. 参考再创作载体与历史用户上传图缩略图 ====================
test("buildRemixReferencePayload 匹配 draft-store 白名单，createUserImageThumbnails 联动灯箱放大", () => {
  const payload = buildRemixReferencePayload(
    {
      mediaId: "gen_img_88",
      kind: "image",
      streamUrl: "/api/gemini/media/tok_remix_88",
      alt: "海边霓虹灯塔",
      prompt: "赛博朋克风格海边灯塔",
      width: 1024,
      height: 1024,
      mimeType: "image/webp",
    },
    { cid: "cid_origin" },
  );

  assert.ok(payload);
  assert.equal(payload.mediaId, "gen_img_88");
  assert.equal(payload.mediaToken, "tok_remix_88");
  assert.equal(payload.streamUrl, "/api/gemini/media/tok_remix_88");
  assert.equal(payload.kind, "image");
  assert.equal(payload.status, "uploaded");
  assert.equal(payload.sourceCid, "cid_origin");
  assert.equal("dataUrl" in payload, false);
  assert.equal("base64" in payload, false);

  // 写入 M07 draft-store 并读取验证胶囊元数据保真且零 base64
  const ds = createDraftStore({ storage: null });
  ds.saveAttachments("cid_origin", [payload]);
  const loaded = ds.loadDraft("cid_origin");
  assert.equal(loaded.attachments.length, 1);
  assert.equal(loaded.attachments[0].mediaId, "gen_img_88");
  assert.equal(loaded.attachments[0].streamUrl, "/api/gemini/media/tok_remix_88");

  // 历史用户提问上传图片缩略图仅保留安全图片附件并按准确下标唤起灯箱
  const doc = createMockDocument();
  const openedCalls = [];
  const thumbs = createUserImageThumbnails({
    cid: "cid_hist",
    doc,
    attachments: [
      {
        mediaId: "att_pdf",
        kind: "file",
        name: "notes.pdf",
        mimeType: "application/pdf",
        size: 4096,
        streamUrl: "/api/gemini/media/tok_pdf",
      },
      {
        mediaId: "att_img_1",
        kind: "image",
        name: "photo1.jpg",
        mimeType: "image/jpeg",
        size: 12000,
        streamUrl: "/api/gemini/media/tok_u1",
      },
      {
        mediaId: "att_img_bad",
        kind: "image",
        name: "evil.png",
        mimeType: "image/png",
        streamUrl: "javascript:alert(1)",
      },
      {
        mediaId: "att_img_2",
        name: "sketch.png",
        mimeType: "image/png",
        size: 8000,
        streamUrl: "/api/gemini/media/tok_u2",
      },
    ],
    onOpenLightbox: (ev) => openedCalls.push(ev),
  });

  assert.equal(thumbs.getItems().length, 2);
  assert.equal(thumbs.getItems()[0].mediaId, "att_img_1");
  assert.equal(thumbs.getItems()[1].mediaId, "att_img_2");
  assert.equal(
    normalizeUserImageAttachment({
      mediaId: "x",
      kind: "audio",
      mimeType: "audio/mpeg",
      streamUrl: "/api/gemini/media/tok_a",
    }),
    null,
  );

  const buttons = thumbs.element.querySelectorAll(".gem-user-media-thumb-btn");
  assert.equal(buttons.length, 2);
  buttons[1].dispatchEvent("click");
  assert.equal(openedCalls.length, 1);
  assert.equal(openedCalls[0].initialIndex, 1);
  assert.equal(openedCalls[0].item.mediaId, "att_img_2");
  thumbs.destroy();
});

// ==================== 6. 灯箱接入 M07 overlay-manager 浮层栈注册、LIFO 收起与卸载 ====================
test("createLightbox：浮层栈注册、LIFO Esc 逐级收起（confirm -> lightbox -> drawer）、遮罩与缩放切图", async () => {
  const doc = createMockDocument();
  const win = createMockWindow();
  const om = createOverlayManager({ doc, win, autoAttach: true });
  const appStore = createAppStore({
    doc: null,
    win: null,
    themeStorage: null,
    matchMedia: null,
  });
  const draftStore = createDraftStore({ storage: null });

  const lb = createLightbox({
    overlayManager: om,
    doc,
    appStore,
    draftStore,
  });

  // 确认仅 overlay-manager 注册了唯一全局 keydown，灯箱未向 window/document 追加全局 keydown
  assert.equal(win.listeners.get("keydown")?.size || 0, 1);
  assert.equal(doc.listeners.get("keydown")?.size || 0, 0);

  const closeOrder = [];
  om.register({
    id: "canvas_drawer_1",
    type: OVERLAY_TYPES.DRAWER,
    onClose: () => {
      closeOrder.push("drawer");
    },
  });

  const lbItems = [
    {
      mediaId: "lb_1",
      kind: "image",
      streamUrl: "/api/gemini/media/tok_lb_1",
      alt: "第一张图",
      prompt: "晨雾山谷",
      width: 1200,
      height: 800,
    },
    {
      mediaId: "lb_2",
      kind: "image",
      streamUrl: "/api/gemini/media/tok_lb_2",
      alt: "第二张图",
      prompt: "星空沙漠",
      width: 800,
      height: 1200,
    },
  ];

  const openedState = lb.open({
    items: lbItems,
    initialIndex: 0,
    cid: "cid_lb",
    onClose: ({ reason }) => {
      closeOrder.push(`lightbox:${reason}`);
    },
  });

  assert.equal(openedState.open, true);
  assert.equal(lb.isOpen(), true);
  assert.equal(om.has(LIGHTBOX_OVERLAY_ID), true);
  assert.equal(om.getTop().id, LIGHTBOX_OVERLAY_ID);
  assert.equal(om.getTop().type, OVERLAY_TYPES.LIGHTBOX);
  assert.equal(om.getTop().priority, OVERLAY_PRIORITIES.lightbox);
  assert.equal(lb.getCurrentDownloadUrl(), "/api/gemini/media/tok_lb_1?download=1");

  // 再次核查灯箱打开后全局 keydown 仍只有 1 个（来自 M07 overlay-manager）
  assert.equal(win.listeners.get("keydown")?.size || 0, 1);
  assert.equal(doc.listeners.get("keydown")?.size || 0, 0);

  // 缩放夹紧与平移守卫
  assert.equal(lb.zoomIn(), 1.25);
  assert.deepEqual(lb.setPan(30, -20), { x: 30, y: -20 });
  assert.equal(lb.setZoom(10), LIGHTBOX_MAX_ZOOM);
  assert.equal(lb.setZoom(0.1), LIGHTBOX_MIN_ZOOM);
  assert.deepEqual(lb.getState().pan, { x: 0, y: 0 });
  assert.equal(lb.toggleZoom(), 2.0);
  assert.equal(lb.toggleZoom(), 1.0);

  // 左右切换自动重置缩放与平移
  lb.setZoom(2.0);
  lb.setPan(40, 40);
  const nextState = lb.next();
  assert.equal(nextState.activeIndex, 1);
  assert.equal(nextState.zoom, 1);
  assert.deepEqual(nextState.pan, { x: 0, y: 0 });
  assert.equal(lb.getCurrentDownloadUrl(), "/api/gemini/media/tok_lb_2?download=1");

  // 提示词与元信息面板开关
  assert.equal(lb.toggleInfo(), true);
  assert.equal(lb.getState().showInfo, true);
  assert.equal(lb.toggleInfo(false), false);

  // 叠加更高优先级二次确认框（confirm=500 > lightbox=400 > drawer=100）
  const confirmPromise = om.confirmAction({
    message: UI_COPY.confirmToast.confirmDeleteConversation,
  });
  assert.equal(om.getTop().type, OVERLAY_TYPES.CONFIRM);

  // 连续 3 次 Escape 必须严格按 LIFO 顺序：confirm -> lightbox -> drawer
  await om.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(await confirmPromise, false);
  assert.equal(lb.isOpen(), true);

  await om.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(lb.isOpen(), false);
  assert.equal(om.has(LIGHTBOX_OVERLAY_ID), false);
  assert.equal(om.getTop().id, "canvas_drawer_1");

  await om.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(om.size(), 0);
  assert.deepEqual(closeOrder, ["lightbox:escape", "drawer"]);

  // 遮罩点击收起与程序化关闭防重入双触发
  let closeCount = 0;
  lb.open({
    items: lbItems,
    initialIndex: 0,
    cid: "cid_lb",
    onClose: () => {
      closeCount += 1;
    },
  });
  const backdropEl = doc.body.querySelector(".gem-lb-backdrop");
  assert.ok(backdropEl);
  assert.equal(backdropEl.getAttribute("data-overlay-backdrop"), LIGHTBOX_OVERLAY_ID);
  const backdropClosed = await om.handleBackdropClick(backdropEl);
  assert.equal(backdropClosed, true);
  assert.equal(lb.isOpen(), false);
  assert.equal(closeCount, 1);
  // 幂等重复 close 不触发二次回调
  assert.equal(await lb.close("duplicate"), false);
  assert.equal(closeCount, 1);

  // 参考再创作：先收起灯箱再写入草稿并切入图像创作台
  lb.open({ items: lbItems, initialIndex: 1, cid: "cid_lb" });
  const remixed = await lb.remixCurrentImage();
  assert.equal(remixed, true);
  assert.equal(lb.isOpen(), false);
  assert.equal(appStore.getState().view, "images");
  assert.equal(appStore.getState().viewParams.mediaToken, "tok_lb_2");
  assert.equal(draftStore.loadDraft("cid_lb").attachments[0].mediaId, "lb_2");

  // 画廊与灯箱联动：灯箱内 410 单次续签自动同步回画廊 URL 且再次失败不死循环
  let lbRefreshCalls = 0;
  const lbRefreshApi = createApiClient({
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || "GET").toUpperCase();
      if (method === "HEAD") return makeMockResponse(410, "");
      if (url === "/api/gemini/media/refresh" && method === "POST") {
        lbRefreshCalls += 1;
        return makeMockResponse(200, {
          items: [
            {
              mediaId: "sync_img_1",
              streamUrl: "/api/gemini/media/tok_synced_fresh",
            },
          ],
        });
      }
      return makeMockResponse(404, "");
    },
  });
  const syncLb = createLightbox({
    overlayManager: om,
    apiClient: lbRefreshApi,
    doc,
  });
  const syncGallery = createMediaGallery({
    cid: "cid_sync",
    doc,
    apiClient: lbRefreshApi,
    overlayManager: om,
    lightbox: syncLb,
    items: [
      {
        mediaId: "sync_img_1",
        kind: "image",
        streamUrl: "/api/gemini/media/tok_synced_old",
        width: 1024,
        height: 1024,
      },
    ],
  });
  syncGallery.openItemInLightbox("sync_img_1");
  assert.equal(syncLb.isOpen(), true);
  const lbRec1 = await syncLb.handleCurrentMediaError();
  assert.equal(lbRec1.ok, true);
  assert.equal(lbRec1.streamUrl, "/api/gemini/media/tok_synced_fresh");
  assert.equal(syncGallery.getItems()[0].streamUrl, "/api/gemini/media/tok_synced_fresh");
  assert.equal(lbRefreshCalls, 1);
  // 续签后再次出错立即终止防循环
  const lbRec2 = await syncLb.handleCurrentMediaError();
  assert.equal(lbRec2.ok, false);
  assert.equal(lbRec2.retryExhausted, true);
  assert.equal(lbRefreshCalls, 1);

  syncGallery.destroy();
  await syncLb.destroy();
  await lb.destroy();
  om.destroy();
});

// ==================== 7. M08 静态合规守卫 ====================
test("静态合规守卫：零 TODO/FIXME、零全局 keydown、零原生弹窗与旧外部中转、CSS 保持 contain 与深色主题", () => {
  const m08Files = [
    path.join(WEB_ROOT, "src/features/media-gallery.js"),
    path.join(WEB_ROOT, "src/features/lightbox.js"),
    path.join(WEB_ROOT, "src/styles/media.css"),
  ];

  for (const filePath of m08Files) {
    const content = fs.readFileSync(filePath, "utf8");
    assert.equal(/\b(TODO|FIXME)\b/.test(content), false, `${filePath} 不得含 TODO/FIXME`);
    assert.equal(/beforeunload/i.test(content), false, `${filePath} 不得注册 beforeunload`);
    assert.equal(
      /\b(window|globalThis)\.(alert|confirm|prompt)\s*\(/.test(content),
      false,
      `${filePath} 不得调用原生弹窗`,
    );
    assert.equal(
      /(window|document)\.addEventListener\s*\(\s*["']keydown["']/.test(content),
      false,
      `${filePath} 严禁注册全局 keydown 监听`,
    );
    assert.equal(
      /document\.onkeydown|window\.onkeydown/.test(content),
      false,
      `${filePath} 严禁赋值全局 onkeydown`,
    );
    assert.equal(
      /cloudflare-worker|\/api\/relay\/download\/sign/i.test(content),
      false,
      `${filePath} 不得残留旧外部中转依赖`,
    );
  }

  const cssContent = fs.readFileSync(
    path.join(WEB_ROOT, "src/styles/media.css"),
    "utf8",
  );
  assert.ok(cssContent.includes("object-fit: contain"), "media.css 必须含 object-fit: contain 杜绝裁切");
  assert.ok(cssContent.includes("html.dark"), "media.css 必须完整适配 html.dark 深色模式");
  assert.ok(cssContent.includes("prefers-reduced-motion"), "media.css 必须适配减少动态效果");
  assert.ok(
    normalizeMediaItem({
      mediaId: "ok1",
      kind: "image",
      streamUrl: "/api/gemini/media/tok_ok1",
    }) !== null,
  );
});
