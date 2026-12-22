/**
 * M11 Frontend-Composer 单元测试套件（Node 原生 node:test，零外部网络，零读写 control.db）。
 * 覆盖：
 * 1. 单文件取消上传断流（DELETE /api/gemini/upload/:uploadId）并完整保留正文与其他已完成附件；
 * 2. 单文件失败脱敏错误、重新上传（全新 uploadId）与移除附件独立状态机；
 * 3. 代码文件夹逐文件流式推送（峰值并发 === 1）与粘贴/拖拽事件；
 * 4. 对话模式（旧 task 强制回落 chat、未知等级 Carbon 过滤）、三行图像模式、+ 工具与模型三档菜单、停止生成、排队取消与草稿同步/临时对话隔离；
 * 8. M11 全量文件静态安全、词库与解耦边界合规扫描；
 * 9. 上传进度保活输入框与畸形草稿过滤回归。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { UI_COPY, formatQueueWaiting, formatUploadProgress } from "../src/core/ui-copy.js";
import { PANEL_MODES, createAppStore } from "../src/core/app-store.js";
import { MAX_DRAFT_ATTACHMENTS, createDraftStore } from "../src/core/draft-store.js";
import { OVERLAY_TYPES, createOverlayManager } from "../src/core/overlay-manager.js";
import { ApiError, MAX_UPLOAD_BYTES, createApiClient, translateError } from "../src/core/api-client.js";
import { Icons } from "../src/icons.js";

import {
  ATTACHMENT_STATUS,
  COMPOSER_IMAGE_OPT_OVERLAY_ID,
  COMPOSER_MODEL_OVERLAY_ID,
  COMPOSER_PLUS_OVERLAY_ID,
  COMPOSER_TOOL_ITEMS,
  COMPOSER_UPLOAD_ACTIONS,
  DEFAULT_MAX_FOLDER_FILES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  THINKING_LEVEL_OPTIONS,
  classifyAttachmentKind,
  createComposer,
  extractDroppedFilesFromDataTransfer,
  flattenCodeFolderFiles,
  formatFileSize,
  isMobileTouchInputEnv,
  resolveAvailableModels,
  taskModeAvailableFromState,
  thinkingVisibleFromState,
  toPersistableAttachments,
} from "../src/features/composer.js";
import { createInteractiveCardsStrip } from "../src/render/rich-cards.js";
import { createSecondaryViews } from "../src/features/secondary-views.js";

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

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this._className = "";
    this.classList = new FakeClassList(this);
    this._textContent = "";
    this._innerHTML = "";
    this.value = "";
    this.disabled = false;
    this.files = [];
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.scrollHeight = 36;
    this.isConnected = false;
    this._rect = { left: 0, top: 0, width: 1280, height: 800 };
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
    if (child.parentNode) {
      child.remove();
    }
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

  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  getBoundingClientRect() {
    return { ...this._rect };
  }

  matchesSelector(selector) {
    const sel = String(selector || "").trim();
    if (!sel) return false;
    const attrMatch = sel.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const [, attr, expected] = attrMatch;
      const actual = this.getAttribute(attr);
      return expected !== undefined ? actual === expected : actual !== null;
    }
    if (sel.startsWith(".")) {
      return this.classList.contains(sel.slice(1));
    }
    return this.tagName.toLowerCase() === sel.toLowerCase();
  }

  querySelectorAll(selector) {
    const results = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matchesSelector(selector)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function createFakeDom() {
  const winListeners = new Map();
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    documentElement: null,
    body: null,
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(type, ev = {}) {
      for (const fn of [...(docListeners.get(type) || [])]) fn(ev);
    },
  };
  doc.documentElement = new FakeElement("html", doc);
  doc.documentElement.isConnected = true;
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.body);

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(type, ev = {}) {
      for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
    },
    listenerCount(type) {
      return (winListeners.get(type) || []).length;
    },
  };

  return { doc, win };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeFile(name, content = "hello", type = "text/plain", extra = {}) {
  const buf = new TextEncoder().encode(content);
  return {
    name,
    type,
    size: extra.size !== undefined ? extra.size : buf.byteLength,
    byteLength: buf.byteLength,
    webkitRelativePath: extra.webkitRelativePath || "",
    _bytes: buf,
  };
}

// ============================================================================
// 测试组 1：单文件取消上传断流（DELETE /api/gemini/upload/:uploadId），保留正文与其他已完成附件
// ============================================================================
test("1. 单文件取消上传立即调用 DELETE 断流，仅移除该附件并完整保留正文与其他已完成附件", async () => {
  const { doc, win } = createFakeDom();
  const storage = createMemoryStorage();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u1", role: "user" }, cid: "conv-1" },
  });
  const drafts = createDraftStore({ storage });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const cancelledUploadIds = [];
  const startedUploads = new Map();

  const mockApi = {
    uploadFileStream(file, opts) {
      const d = createDeferred();
      let aborted = false;
      const record = {
        file,
        opts,
        uploadId: opts.uploadId,
        resolve: d.resolve,
        reject: d.reject,
        emitProgress(percent) {
          opts.onProgress?.({
            uploadId: opts.uploadId,
            loaded: Math.round((file.size * percent) / 100),
            total: file.size,
            percent,
            label: formatUploadProgress(percent),
          });
        },
        isAborted: () => aborted,
      };
      startedUploads.set(file.name, record);
      return {
        uploadId: opts.uploadId,
        promise: d.promise,
        async cancel() {
          aborted = true;
          cancelledUploadIds.push(opts.uploadId);
          d.reject(
            new ApiError(UI_COPY.confirmToast.actionCancelled, {
              status: 499,
              code: "UPSTREAM_TIMEOUT",
              cancelled: true,
            }),
          );
        },
      };
    },
    async cancelFileUpload(uploadId) {
      cancelledUploadIds.push(uploadId);
      return { ok: true, cancelled: true };
    },
    async stopGeneration() {
      return { ok: true };
    },
  };

  const composer = createComposer({
    container,
    store,
    drafts,
    overlays,
    api: mockApi,
    doc,
    win,
    draftDebounceMs: 0,
  });

  // 1) 输入正文
  composer.setText("请基于这份架构文档帮我总结核心要点", { immediateDraft: true });

  // 2) 上传文件 A 并完成，再开始流式上传文件 B
  const fileA = makeFakeFile("architecture.pdf", "pdf-bytes", "application/pdf", { size: 4096 });
  const fileB = makeFakeFile("large-video.mp4", "video-bytes", "video/mp4", { size: 1024 * 1024 });

  const uploadAPromise = composer.enqueueFiles([fileA]);
  const recA = startedUploads.get("architecture.pdf");
  recA.emitProgress(60);
  recA.resolve({
    ok: true,
    uploadId: recA.uploadId,
    uploadPath: "/contrib_service/files/arch_001",
    name: "architecture.pdf",
    mimeType: "application/pdf",
    size: 4096,
  });
  await uploadAPromise;

  const uploadBPromise = composer.enqueueFiles([fileB]);
  const recB = startedUploads.get("large-video.mp4");
  recB.emitProgress(42);

  // 校验中途实时展示“正在流式上传（42%）”
  const midState = composer.getState();
  assert.equal(midState.attachments.length, 2);
  const attB = midState.attachments.find((a) => a.name === "large-video.mp4");
  assert.equal(attB.status, ATTACHMENT_STATUS.UPLOADING);
  assert.equal(attB.progress, 42);
  assert.equal(attB.progressLabel, "Uploading (42%)");
  assert.equal(composer.canSubmit(), false);

  // 3) 点击“取消上传”取消文件 B
  const cancelRes = await composer.cancelAttachment(attB.itemId);
  await uploadBPromise;

  assert.equal(cancelRes.cancelled, true);
  assert.equal(recB.isAborted(), true);
  assert.deepEqual(cancelledUploadIds, [recB.uploadId]);

  // 4) 断言：仅文件 B 移除；输入正文与已完成的文件 A 100% 保留；可立即提交；draftStore 持久化一致且零二进制
  const afterState = composer.getState();
  assert.equal(afterState.text, "请基于这份架构文档帮我总结核心要点");
  assert.equal(afterState.attachments.length, 1);
  assert.equal(afterState.attachments[0].name, "architecture.pdf");
  assert.equal(afterState.attachments[0].status, ATTACHMENT_STATUS.UPLOADED);
  assert.equal(afterState.attachments[0].uploadPath, "/contrib_service/files/arch_001");
  assert.equal(composer.canSubmit(), true);

  const persisted = drafts.loadDraft("conv-1");
  assert.equal(persisted.text, "请基于这份架构文档帮我总结核心要点");
  assert.equal(persisted.attachments.length, 1);
  assert.equal(persisted.attachments[0].uploadPath, "/contrib_service/files/arch_001");
  const rawJson = JSON.stringify(storage.dump());
  assert.equal(rawJson.includes("_fileRef"), false);
  assert.equal(rawJson.includes("previewUrl"), false);

  composer.destroy();
  overlays.destroy();
  store.destroy();
});

// ============================================================================
// 测试组 2：单文件失败温和中文提示、重新上传（新 uploadId）与移除附件独立状态机
// ============================================================================
test("2. 单文件失败展示脱敏中文错误，支持分配新 uploadId 独立重试或移除，不中断正文与其他附件", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u2", role: "user" }, cid: "conv-2" },
  });
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const uploadAttempts = [];
  let attemptIdx = 0;

  const mockApi = {
    uploadFileStream(file, opts) {
      attemptIdx += 1;
      const callNum = attemptIdx;
      uploadAttempts.push({ name: file.name, uploadId: opts.uploadId, callNum });
      if (file.name === "ok.png") {
        return {
          uploadId: opts.uploadId,
          promise: Promise.resolve({
            ok: true,
            uploadId: opts.uploadId,
            uploadPath: "/contrib_service/files/ok_png",
            name: "ok.png",
            mimeType: "image/png",
            size: file.size,
          }),
          cancel: async () => {},
        };
      }
      if (file.name === "flaky.pdf" && callNum === 2) {
        return {
          uploadId: opts.uploadId,
          promise: Promise.reject(
            new ApiError("connect ECONNREFUSED 127.0.0.1:10808 via socks5h", {
              status: 502,
              code: "PROXY_10808_ERROR",
            }),
          ),
          cancel: async () => {},
        };
      }
      if (file.name === "bad.bin") {
        return {
          uploadId: opts.uploadId,
          promise: Promise.reject(
            new ApiError("Unsupported media type", {
              status: 415,
              code: "UNSUPPORTED_FILE",
            }),
          ),
          cancel: async () => {},
        };
      }
      return {
        uploadId: opts.uploadId,
        promise: Promise.resolve({
          ok: true,
          uploadId: opts.uploadId,
          uploadPath: "/contrib_service/files/flaky_recovered",
          name: file.name,
          mimeType: file.type,
          size: file.size,
        }),
        cancel: async () => {},
      };
    },
    cancelFileUpload: async () => ({ ok: true }),
    stopGeneration: async () => ({ ok: true }),
  };

  const composer = createComposer({
    container,
    store,
    drafts,
    overlays,
    api: mockApi,
    doc,
    win,
    draftDebounceMs: 0,
  });

  composer.setText("分析这些附件");
  await composer.enqueueFiles([
    makeFakeFile("ok.png", "png", "image/png", { size: 512 }),
    makeFakeFile("flaky.pdf", "pdf", "application/pdf", { size: 2048 }),
  ]);

  const st1 = composer.getState();
  assert.equal(st1.text, "分析这些附件");
  assert.equal(st1.uploadedCount, 1);
  assert.equal(st1.failedCount, 1);
  assert.equal(composer.canSubmit(), false);

  const failedItem = st1.attachments.find((a) => a.name === "flaky.pdf");
  assert.equal(failedItem.status, ATTACHMENT_STATUS.FAILED);
  assert.equal(failedItem.canRetry, true);
  // 普通用户角色严格脱敏：严禁暴露 10808 / socks5 底层代理细节
  assert.equal(failedItem.error, UI_COPY.feedback.serviceUnavailable);
  assert.equal(failedItem.error.includes("10808"), false);
  assert.equal(failedItem.error.toLowerCase().includes("socks5"), false);

  // DOM 胶囊应呈现“重新上传”与“移除附件”按钮
  const retryBtn = container.querySelector('[data-attachment-action="retry"]');
  const removeBtn = container.querySelector('[data-attachment-action="remove"]');
  assert.ok(retryBtn);
  assert.equal(retryBtn.textContent, UI_COPY.composer.retryUpload);
  assert.ok(removeBtn);

  // 点击重试：必须分配全新 uploadId 防后端 409 冲突
  const oldUploadId = failedItem.uploadId;
  const retried = await composer.retryAttachment(failedItem.itemId);
  assert.equal(retried.status, ATTACHMENT_STATUS.UPLOADED);
  assert.notEqual(retried.uploadId, oldUploadId);
  assert.equal(retried.uploadPath, "/contrib_service/files/flaky_recovered");
  assert.equal(composer.canSubmit(), true);

  // 再测试单文件失败后直接“移除附件”恢复可提交
  await composer.enqueueFiles([makeFakeFile("bad.bin", "bin", "application/octet-stream", { size: 128 })]);
  const badItem = composer.getState().attachments.find((a) => a.name === "bad.bin");
  assert.equal(badItem.status, ATTACHMENT_STATUS.FAILED);
  assert.equal(badItem.error, UI_COPY.feedback.unsupportedFile);
  assert.equal(composer.removeAttachment(badItem.itemId), true);
  assert.equal(composer.getState().failedCount, 0);
  assert.equal(composer.getState().uploadedCount, 2);
  assert.equal(composer.getState().text, "分析这些附件");
  assert.equal(composer.canSubmit(), true);

  // 超出 2 GiB 限制的文件直接温和拒绝，不发起网络请求
  const beforeCalls = uploadAttempts.length;
  await composer.enqueueFiles([
    makeFakeFile("huge.iso", "x", "application/octet-stream", { size: MAX_UPLOAD_BYTES + 1024 }),
  ]);
  assert.equal(uploadAttempts.length, beforeCalls);
  const huge = composer.getState().attachments.find((a) => a.name === "huge.iso");
  assert.equal(huge.status, ATTACHMENT_STATUS.FAILED);
  assert.equal(huge.canRetry, false);
  assert.equal(huge.error, UI_COPY.feedback.unsupportedFile);

  composer.destroy();
  overlays.destroy();
  store.destroy();
});

// ============================================================================
// 测试组 3：代码文件夹逐文件顺序流式推送（峰值并发 === 1）与粘贴/拖拽支持
// ============================================================================
test("3. 代码文件夹过滤忽略目录并严格逐文件顺序流式推送，支持粘贴与拖拽目录展开", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({ doc, win, themeStorage: createMemoryStorage() });
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  // 1) flattenCodeFolderFiles 过滤 .git / node_modules / .. 穿越
  const folderFiles = [
    makeFakeFile("index.js", "export const a = 1;", "text/javascript", { webkitRelativePath: "my-app/src/index.js" }),
    makeFakeFile("config", "git", "text/plain", { webkitRelativePath: "my-app/.git/config" }),
    makeFakeFile("pkg.js", "nm", "text/javascript", { webkitRelativePath: "my-app/node_modules/x/pkg.js" }),
    makeFakeFile("app.py", "print(1)", "", { webkitRelativePath: "my-app/../src/app.py" }),
    makeFakeFile("README.md", "# hi", "text/markdown", { webkitRelativePath: "my-app/README.md" }),
  ];

  const flattened = flattenCodeFolderFiles(folderFiles);
  assert.equal(flattened.skippedCount, 2);
  assert.equal(flattened.files.length, 3);
  assert.deepEqual(
    flattened.files.map((f) => f.relativePath),
    ["my-app/src/index.js", "my-app/src/app.py", "my-app/README.md"],
  );
  assert.equal(classifyAttachmentKind("my-app/src/app.py", ""), "code");
  assert.equal(formatFileSize(1536), "1.5 KB");

  // 2) 逐文件顺序上传（验证峰值并发严格为 1）
  let currentInFlight = 0;
  let peakInFlight = 0;
  const uploadOrder = [];

  const mockApi = {
    uploadFileStream(file, opts) {
      currentInFlight += 1;
      peakInFlight = Math.max(peakInFlight, currentInFlight);
      uploadOrder.push(opts.filename);
      const promise = new Promise((resolve) => {
        setTimeout(() => {
          currentInFlight -= 1;
          resolve({
            ok: true,
            uploadId: opts.uploadId,
            uploadPath: `/contrib_service/files/${opts.uploadId}`,
            name: opts.filename,
            mimeType: opts.mimeType,
            size: opts.size,
          });
        }, 12);
      });
      return { uploadId: opts.uploadId, promise, cancel: async () => {} };
    },
    cancelFileUpload: async () => ({ ok: true }),
    stopGeneration: async () => ({ ok: true }),
  };

  const composer = createComposer({
    store,
    drafts,
    overlays,
    api: mockApi,
    doc,
    win,
    folderSequential: true,
    draftDebounceMs: 0,
  });

  const folderRes = await composer.enqueueCodeFolder(folderFiles);
  assert.equal(folderRes.skippedCount, 2);
  assert.equal(folderRes.enqueued.length, 3);
  assert.equal(peakInFlight, 1);
  assert.deepEqual(uploadOrder, ["my-app/src/index.js", "my-app/src/app.py", "my-app/README.md"]);

  // 3) 验证粘贴图片与拖拽文件夹条目提取
  const pastedImg = makeFakeFile("shot.png", "pngdata", "image/png");
  let pastePrevented = false;
  const handledPaste = composer.handlePasteEvent({
    clipboardData: { files: [pastedImg] },
    preventDefault() {
      pastePrevented = true;
    },
  });
  assert.equal(handledPaste, true);
  assert.equal(pastePrevented, true);

  const dropEntryFile = makeFakeFile("util.ts", "export {}", "text/typescript");
  let readOnce = false;
  const fakeDataTransfer = {
    items: [
      {
        webkitGetAsEntry: () => ({
          isDirectory: true,
          isFile: false,
          name: "pkg",
          createReader: () => ({
            readEntries(cb) {
              if (!readOnce) {
                readOnce = true;
                cb([
                  {
                    isDirectory: false,
                    isFile: true,
                    name: "util.ts",
                    file: (fn) => fn(dropEntryFile),
                  },
                ]);
              } else {
                cb([]);
              }
            },
          }),
        }),
      },
    ],
    files: [],
  };
  const dropped = await extractDroppedFilesFromDataTransfer(fakeDataTransfer);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].relativePath, "pkg/util.ts");
  assert.equal(dropped[0].fromDirectory, true);

  // 验证持久化附件消毒输出零内存引用
  const persistable = toPersistableAttachments(composer.getState().attachments);
  assert.ok(persistable.length >= 3);
  assert.equal("_fileRef" in persistable[0], false);

  composer.destroy();
  overlays.destroy();
  store.destroy();
});

// ============================================================================
// 测试组 4：双模式光效、图像三行、+ 菜单与模型三档、停止生成/取消排队与草稿/临时对话隔离
// ============================================================================
test("4. 对话模式（Task 保留、未知等级 Carbon 过滤）、三行图像创作、菜单 LIFO Esc、停止生成/排队取消与草稿隔离", async () => {
  const { doc, win } = createFakeDom();
  const storage = createMemoryStorage();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: {
      user: { id: "u4", role: "user" },
      cid: "conv-draft",
      model: "auto",
      thinkingLevel: "balanced",
    },
  });
  const drafts = createDraftStore({ storage });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  // 预存同会话画布未同步编辑，验证输入提交不会误删 canvasEdits
  drafts.saveCanvasDraft("conv-draft", {
    canvasId: "cv-1",
    title: "示例画布",
    content: "new-code",
    upstreamContent: "old-code",
  });

  const glowEl = doc.createElement("div");
  glowEl.className = "lm-glow";
  const container = doc.createElement("div");
  doc.body.appendChild(glowEl);
  doc.body.appendChild(container);

  const stoppedCalls = [];
  const submittedPayloads = [];
  const mockApi = {
    uploadFileStream: (_f, o) => ({
      uploadId: o.uploadId,
      promise: Promise.resolve({
        ok: true,
        uploadId: o.uploadId,
        uploadPath: `/contrib_service/files/${o.uploadId}`,
        name: o.filename,
        mimeType: o.mimeType,
        size: o.size,
      }),
      cancel: async () => {},
    }),
    cancelFileUpload: async () => ({ ok: true }),
    async stopGeneration(payload) {
      stoppedCalls.push(payload);
      return { ok: true };
    },
  };

  const composer = createComposer({
    container,
    ambientGlowEl: glowEl,
    store,
    drafts,
    overlays,
    api: mockApi,
    doc,
    win,
    draftDebounceMs: 0,
    onSubmit: async (payload) => {
      submittedPayloads.push(payload);
    },
  });

  // 1) Task 模式保留（Auto 自动切到任务模型）；未知等级 Carbon 从模型列表过滤、setModel 回落 auto
  assert.equal(COMPOSER_UPLOAD_ACTIONS.length, 4);
  assert.equal(COMPOSER_TOOL_ITEMS.length, 5);
  // Create image uses the Nano Banana icon; Upload an image keeps "images".
  assert.equal(COMPOSER_UPLOAD_ACTIONS.find((i) => i.id === "upload_image")?.icon, "images");
  assert.equal(COMPOSER_TOOL_ITEMS.find((i) => i.id === "image_gen")?.icon, "nanoBanana");
  assert.notEqual(Icons.nanoBanana, Icons.images);
  assert.match(Icons.nanoBanana, /width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"/);
  const plusIconSvgs = [...COMPOSER_UPLOAD_ACTIONS, ...COMPOSER_TOOL_ITEMS].map((i) => Icons[i.icon]);
  assert.equal(new Set(plusIconSvgs).size, plusIconSvgs.length, "every + menu icon is unique");
  assert.equal(COMPOSER_TOOL_ITEMS.some((i) => i.id === "canvas"), false, "Canvas entry removed from + menu");
  assert.throws(() => store.toggleTool("canvas"), /Unsupported tool/);
  store.setTools(["canvas"]);
  assert.deepEqual(store.getState().tools, [], "canvas can never be selected");
  assert.equal(THINKING_LEVEL_OPTIONS.length, 3);
  composer.setMode("task");
  assert.equal(store.getState().mode, "task", "task mode is preserved");
  assert.notEqual(store.getState().model, "auto", "Auto cannot run Task");
  assert.deepEqual(
    resolveAvailableModels([], "task", "pro").map((m) => m.id),
    ["helium", "neon"],
    "task model list excludes Auto",
  );
  composer.setMode("chat");
  assert.equal(store.getState().mode, "chat");
  assert.equal(resolveAvailableModels([{ id: "carbon" }, { id: "neon" }]).some((m) => m.id === "carbon"), false);
  assert.equal(resolveAvailableModels([]).some((m) => m.id === "carbon"), false);
  composer.setModel("carbon");
  assert.equal(store.getState().model, "auto");

  // 2) 开启 image_gen 切入三行图像创作模式并可切换画幅与格式
  composer.toggleTool("image_gen");
  assert.equal(composer.getState().isImageMode, true);
  assert.equal(
    container.querySelector(".gem-images-tool-pill")?.querySelector(".gem-tool-chip-ico")?.innerHTML,
    Icons.nanoBanana,
    "active Create image pill shows Nano Banana",
  );
  assert.ok(container.querySelector(".gem-images-mid-row"));
  assert.ok(container.querySelector(".gem-images-opt-row"));
  composer.setImageOptions({ aspectRatio: "16:9", format: "gif" });
  assert.deepEqual(composer.getState().imageOptions, { aspectRatio: "16:9", format: "gif" });

  // 3) + 号菜单与模型/思考深度三档菜单经 overlayManager 注册并按 Esc 收起
  composer.openPlusMenu();
  assert.equal(overlays.has(COMPOSER_PLUS_OVERLAY_ID), true);
  assert.equal(
    doc.body.querySelector('[data-upload-action="upload_image"]')?.querySelector(".gem-popover-ico")?.innerHTML,
    Icons.images,
  );
  assert.equal(
    doc.body.querySelector('[data-tool-id="image_gen"]')?.querySelector(".gem-popover-ico")?.innerHTML,
    Icons.nanoBanana,
  );
  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(overlays.has(COMPOSER_PLUS_OVERLAY_ID), false);
  assert.equal(composer.getState().openMenu, null);

  composer.openModelMenu();
  assert.equal(overlays.has(COMPOSER_MODEL_OVERLAY_ID), true);
  composer.setThinkingLevel("deep");
  assert.equal(store.getState().thinkingLevel, "deep");
  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(overlays.has(COMPOSER_MODEL_OVERLAY_ID), false);

  composer.openImageOptionMenu("aspect");
  assert.equal(overlays.has(COMPOSER_IMAGE_OPT_OVERLAY_ID), true);
  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(overlays.has(COMPOSER_IMAGE_OPT_OVERLAY_ID), false);

  // 4) 提交载荷校验（零 inlineFiles，保留 canvasEdits）
  composer.setText("画一只宇航猫");
  const subRes = await composer.submit();
  assert.equal(subRes.submitted, true);
  assert.equal(submittedPayloads.length, 1);
  assert.equal(submittedPayloads[0].prompt, "画一只宇航猫");
  assert.equal(submittedPayloads[0].thinkingLevel, "deep");
  assert.deepEqual(submittedPayloads[0].imageOptions, { aspectRatio: "16:9", format: "gif" });
  assert.equal("inlineFiles" in submittedPayloads[0], false);
  // One-shot tools (desktop width too): payload carried image_gen, composer
  // selection cleared after send, same conversation continues.
  assert.deepEqual(submittedPayloads[0].tools, ["image_gen"]);
  assert.deepEqual(store.getState().tools, []);
  assert.equal(store.getState().cid, "conv-draft");
  assert.equal(drafts.hasUnsyncedCanvasEdit("conv-draft", "cv-1"), true);
  assert.equal(drafts.loadDraft("conv-draft").text, "");

  // 5) 多用户共享槽位排队提示条与“取消排队” + 流式回复“停止生成”
  const streamMeta = store.beginStream({ userId: "u4", cid: "conv-draft", requestId: "req-queue-1" });
  store.setQueueState({ userId: "u4", cid: "conv-draft", requestId: streamMeta.requestId, position: 3, aheadCount: 3 });
  const queueBanner = container.querySelector(".gem-queue-banner");
  assert.ok(queueBanner);
  assert.ok(queueBanner.textContent.includes(formatQueueWaiting(3)));
  await composer.cancelQueue();
  assert.equal(store.getState().queueState, null);
  assert.equal(store.getState().activeStream.active, false);
  assert.equal(stoppedCalls.length, 1);
  assert.equal(stoppedCalls[0].requestId, "req-queue-1");

  const stream2 = store.beginStream({ userId: "u4", cid: "conv-draft", requestId: "req-stream-2" });
  const primaryBtn = container.querySelector('[data-composer-action="primary-action"]');
  assert.equal(primaryBtn.getAttribute("aria-label"), UI_COPY.composer.stopGeneration);
  await composer.stopGeneration();
  assert.equal(store.getState().activeStream.active, false);
  assert.equal(stoppedCalls.at(-1).requestId, stream2.requestId);

  // 6) 会话切换草稿恢复 & 临时对话零写 sessionStorage
  composer.setText("普通会话未发送草稿");
  store.startNewConversation({ temporary: true, tempId: "temp_secret_1" });
  assert.equal(composer.getText(), "");
  composer.setText("临时隐私内容不应落盘");
  assert.equal(storage.getItem(drafts.getStorageKey("temp_secret_1")), null);
  assert.equal(JSON.stringify(storage.dump()).includes("临时隐私内容不应落盘"), false);

  // 切回普通会话即刻恢复草稿
  store.setActiveConversation("conv-draft");
  assert.equal(composer.getText(), "普通会话未发送草稿");

  composer.destroy();
  overlays.destroy();
  store.destroy();
});

test("8. M11 源码静态合规扫描（零 TODO/FIXME、零原生弹窗/离开拦截、零重复全局 Esc 监听、零旧架构/禁止兄弟导入）", async () => {
  const m11Files = [
    path.join(WEB_ROOT, "src/features/composer.js"),
    path.join(WEB_ROOT, "src/styles/composer-task.css"),
  ];

  const forbiddenPatterns = [
    { name: "TODO stub", re: /\bTODO\b/ },
    { name: "FIXME stub", re: /\bFIXME\b/ },
    { name: "beforeunload", re: /beforeunload/i },
    { name: "window.alert", re: /\b(?:window\.)?alert\s*\(/ },
    { name: "window.confirm", re: /\b(?:window\.)?confirm\s*\(/ },
    { name: "window.prompt", re: /\b(?:window\.)?prompt\s*\(/ },
    { name: "global keydown listener", re: /\b(?:window|win|document|doc)\.addEventListener\s*\(\s*["']keydown["']/ },
    { name: "document.onkeydown", re: /\b(?:document|doc|window|win)\.onkeydown\b/ },
    { name: "base64 file upload", re: /fileToBase64|readAsDataURL|inlineFiles/ },
    { name: "legacy external worker", re: /cloudflare-worker|gemini-relay\.inc\.re/ },
    { name: "forbidden sibling import", re: /from\s+["'][^"']*(canvas-drawer|genui-sandbox|media-gallery|lightbox|turn-renderer|markdown-katex|sidebar|admin-console)[^"']*["']/ },
  ];

  for (const filePath of m11Files) {
    const content = await fs.readFile(filePath, "utf8");
    assert.ok(content.length > 200, `文件 ${filePath} 内容不应为空`);
    for (const rule of forbiddenPatterns) {
      assert.equal(
        rule.re.test(content),
        false,
        `${path.basename(filePath)} 违规命中规则: ${rule.name}`,
      );
    }
  }

  // 确认样式表保留 @property 氛围光效定义与加载态样式
  const cssContent = await fs.readFile(path.join(WEB_ROOT, "src/styles/composer-task.css"), "utf8");
  assert.ok(cssContent.includes("@property --lm-glow-base"));
  assert.ok(cssContent.includes(".gem-mode-seg"), "upstream Chat|Task segmented styles present");
  assert.ok(cssContent.includes(".gem-task-panel"), "Task panel styles present");
});

// ============================================================================
// 测试组 9：上传进度原地刷新与畸形草稿过滤回归验证
// ============================================================================
test("9. 回归验证：上传进度保活输入框与畸形草稿过滤", async () => {
  // 1) Composer：上传进度原地刷新不重建 textarea（保障中文 IME 组合态），且恢复草稿自动过滤无 uploadPath 畸形项
  {
    const { doc, win } = createFakeDom();
    const storage = createMemoryStorage();
    const drafts = createDraftStore({ storage });
    // 写入包含无 uploadPath 畸形附件与正常附件的草稿
    drafts.saveDraft("conv-malformed", {
      text: "",
      attachments: [
        { uploadId: "u_bad", name: "broken.pdf", size: 100, status: "uploaded" },
      ],
    });
    const store = createAppStore({
      doc,
      win,
      themeStorage: createMemoryStorage(),
      initialState: { user: { id: "u9", role: "user" }, cid: "conv-malformed" },
    });
    const overlays = createOverlayManager({ doc, win, autoAttach: true });
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let activeUpload = null;
    const mockApi = {
      uploadFileStream(file, opts) {
        const d = createDeferred();
        activeUpload = { opts, resolve: d.resolve };
        return {
          uploadId: opts.uploadId,
          promise: d.promise,
          cancel: async () => {},
        };
      },
      cancelFileUpload: async () => ({ ok: true }),
      stopGeneration: async () => ({ ok: true }),
    };

    const composer = createComposer({
      container,
      store,
      drafts,
      overlays,
      api: mockApi,
      doc,
      win,
      draftDebounceMs: 0,
    });

    // 无 uploadPath 的异常草稿附件被过滤，避免 canSubmit() 误为 true 却发出空 uploads
    assert.equal(composer.getState().attachments.length, 0);
    assert.equal(composer.canSubmit(), false);

    // 发起流式上传后聚焦 textarea，触发多次 onProgress，校验 textarea 实例与焦点均未被重建
    const p = composer.enqueueFiles([makeFakeFile("doc.pdf", "pdf", "application/pdf", { size: 4096 })]);
    const taBefore = container.querySelector("textarea");
    assert.ok(taBefore);
    taBefore.focus();
    assert.equal(doc.activeElement, taBefore);

    activeUpload.opts.onProgress({ percent: 35, label: formatUploadProgress(35) });
    activeUpload.opts.onProgress({ percent: 78, label: formatUploadProgress(78) });

    const taAfter = container.querySelector("textarea");
    assert.equal(taAfter, taBefore);
    assert.equal(doc.activeElement, taBefore);
    const subEl = container.querySelector(".gem-attach-sub");
    const fillEl = container.querySelector(".gem-attach-progress-fill");
    assert.equal(subEl.textContent, formatUploadProgress(78));
    assert.equal(fillEl.style.width, "78%");

    activeUpload.resolve({
      ok: true,
      uploadId: activeUpload.opts.uploadId,
      uploadPath: "/contrib_service/files/doc_009",
      name: "doc.pdf",
      mimeType: "application/pdf",
      size: 4096,
    });
    await p;
    assert.equal(composer.canSubmit(), true);

    composer.destroy();
    overlays.destroy();
    store.destroy();
  }
});

test("Group2-#9: cancelQueue sends strictly 1 stop request, never claims cancelled on failure, preserves requestId for retry", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: { user: { id: "u9b", role: "user" }, cid: "conv-q9" },
  });
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const stopRequests = [];
  let failStopWith = null;
  const mockApi = {
    uploadFileStream: () => ({ uploadId: "u", promise: Promise.resolve({}), cancel: async () => {} }),
    cancelFileUpload: async () => ({ ok: true }),
    async stopGeneration(payload) {
      stopRequests.push(payload);
      if (failStopWith) {
        throw failStopWith;
      }
      return { ok: true, stopped: true };
    },
  };

  // Case A: When parent provides onCancelQueue (exact pattern of main.js:3668), 1 click MUST send strictly 1 stopGeneration request!
  const composer = createComposer({
    container,
    store,
    drafts,
    overlays,
    api: mockApi,
    doc,
    win,
    onCancelQueue: async ({ requestId, cid }) => {
      await mockApi.stopGeneration({ requestId, cid });
      return { ok: true, cancelled: true, localStopped: true, serverStopped: true, requestId, cid };
    },
    onStop: async ({ requestId, cid }) => {
      try {
        await mockApi.stopGeneration({ requestId, cid });
        return { ok: true, localStopped: true, serverStopped: true, requestId, cid };
      } catch (err) {
        return { ok: false, localStopped: true, serverStopped: false, requestId, cid, error: err };
      }
    },
  });

  store.beginStream({ userId: "u9b", cid: "conv-q9", requestId: "req-q-001" });
  store.setQueueState({ userId: "u9b", cid: "conv-q9", requestId: "req-q-001", position: 2, aheadCount: 2 });

  const resOk = await composer.cancelQueue();
  assert.equal(stopRequests.length, 1, "one cancel click MUST send strictly 1 stopGeneration request (no duplicate call!)");
  assert.equal(resOk.cancelled, true);
  assert.equal(resOk.serverStopped, true);
  assert.equal(store.getState().queueState, null);

  // Case B: Server rejects/times out cancelQueue -> MUST NOT claim cancelled=true, MUST preserve original requestId for retry!
  stopRequests.length = 0;
  failStopWith = new Error("504 Gateway Timeout");
  store.beginStream({ userId: "u9b", cid: "conv-q9", requestId: "req-q-002" });
  store.setQueueState({ userId: "u9b", cid: "conv-q9", requestId: "req-q-002", position: 4, aheadCount: 4 });

  const resFail = await composer.cancelQueue();
  assert.equal(stopRequests.length, 1, "failed cancel MUST still send strictly 1 request (no fallback duplicate!)");
  assert.equal(resFail.cancelled, false, "MUST NOT claim cancelled=true when server rejected/timed out");
  assert.equal(resFail.serverStopped, false);
  assert.equal(store.getState().queueState?.requestId, "req-q-002", "MUST preserve original requestId so user can retry & reconcile");

  // Retry after network recovers -> reuses EXACT same req-q-002 and succeeds!
  failStopWith = null;
  const resRetry = await composer.cancelQueue();
  assert.equal(stopRequests.length, 2);
  assert.equal(stopRequests[1].requestId, "req-q-002", "retry MUST reconcile with original requestId");
  assert.equal(resRetry.cancelled, true);
  assert.equal(resRetry.serverStopped, true);
  assert.equal(store.getState().queueState, null);

  // Case C: Normal stopGeneration when server rejects -> distinguishes localStopped=true vs serverStopped=false, no duplicate request!
  stopRequests.length = 0;
  failStopWith = new Error("Offline");
  store.beginStream({ userId: "u9b", cid: "conv-q9", requestId: "req-s-003" });
  const stopFailRes = await composer.stopGeneration();
  assert.equal(stopRequests.length, 1, "failed stopGeneration must NOT issue duplicate fallback call");
  assert.equal(stopFailRes.localStopped, true);
  assert.equal(stopFailRes.serverStopped, false);

  composer.destroy();
  overlays.destroy();
  store.destroy();
});

test("10. composer single-line centering: phone 36px / desktop 38px shared CSS var + JS", async () => {
  const css = await fs.readFile(path.join(WEB_ROOT, "src/styles/composer-task.css"), "utf8");
  const js = await fs.readFile(path.join(WEB_ROOT, "src/features/composer.js"), "utf8");
  // Desktop: 7 + 24 + 7 = 38 == button height.
  assert.match(css, /--gem-composer-single-line:\s*38px/);
  // Phone: 7 + 22 + 7 = 36 == phone button height (mic included, ID specificity).
  assert.match(css, /--gem-composer-single-line:\s*36px/);
  assert.match(css, /#app \.gem-composer-mic-btn,\s*\n\s*\.gem-composer-action-btn \{\s*\n\s*width: 36px;/);
  // JS auto-resize must read the breakpoint var, never hardcode the 38 floor.
  assert.match(js, /getPropertyValue\("--gem-composer-single-line"\)/);
  assert.doesNotMatch(js, /Math\.max\(38, sh\)/);
});

test("11. composer textarea focus has no inner outline box (global focus-visible override)", async () => {
  const css = await fs.readFile(path.join(WEB_ROOT, "src/styles/composer-task.css"), "utf8");
  assert.match(css, /\.gem-composer-ta:focus,\s*\n\.gem-composer-ta:focus-visible \{\s*\n\s*outline: none !important;\s*\n\s*outline-offset: 0 !important;\s*\n\s*border-radius: 0;\s*\n\}/);
});

test("Task pill: Pro/Ultra tier shows pill even when capability flag stale-false", () => {
  assert.equal(taskModeAvailableFromState({ role:"user", slotStatus:{ accountTier:"pro", taskModeAvailable:false } }), true);
  assert.equal(taskModeAvailableFromState({ role:"user", slotStatus:{ googleTier:"Ultra", taskModeAvailable:false } }), true);
  assert.equal(taskModeAvailableFromState({ role:"user", slotStatus:{ accountTier:"free", taskModeAvailable:false } }), false);
  assert.equal(taskModeAvailableFromState({ role:"user", slotStatus:{ accountTier:"pro", taskModePolicy:"disabled", taskModeAvailable:true } }), false);
  assert.equal(taskModeAvailableFromState({ role:"user", slotStatus:{ accountTier:"pro", taskModePolicy:"admin_only" } }), false);
  assert.equal(taskModeAvailableFromState({ role:"admin", slotStatus:{ accountTier:"pro", taskModePolicy:"admin_only" } }), true);
});

test("Task pill tier table + thinking visibility", () => {
  const st = (tier, extra={}) => ({ role:"user", mode:"chat", slotStatus:{ accountTier:tier, ...extra } });
  assert.equal(taskModeAvailableFromState(st("free",{taskModeAvailable:true})), false);
  assert.equal(taskModeAvailableFromState(st("plus")), false, "Plus only if confirmed");
  assert.equal(taskModeAvailableFromState(st("plus",{taskModeAvailable:true})), true);
  assert.equal(taskModeAvailableFromState(st("",{})), false, "unknown only if confirmed");
  assert.equal(taskModeAvailableFromState(st("",{taskModeAvailable:true})), true);
  assert.equal(taskModeAvailableFromState(st("pro",{taskModeNegative:true})), false);
  // Explicit policy="enabled" forces Task pill visible across every tier & even with stale taskModeNegative
  for (const tier of ["", "free", "plus", "pro", "ultra"]) {
    assert.equal(
      taskModeAvailableFromState(st(tier, { taskModePolicy: "enabled", taskModeAvailable: false, taskModeNegative: true })),
      true,
      `policy=enabled must show Task pill for tier=${tier || "(unknown)"}`,
    );
  }
  // dedicated_only hides Task for non-admins on shared slots, allows admins and dedicated slots
  assert.equal(
    taskModeAvailableFromState(st("pro", { taskModePolicy: "dedicated_only", isSharedSlot: true, taskModeAvailable: true })),
    false,
  );
  assert.equal(
    taskModeAvailableFromState({ role: "admin", mode: "chat", slotStatus: { accountTier: "pro", taskModePolicy: "dedicated_only", isSharedSlot: true, taskModeAvailable: true } }),
    true,
  );
  assert.equal(
    taskModeAvailableFromState(st("pro", { taskModePolicy: "dedicated_only", isSharedSlot: false, taskModeAvailable: true })),
    true,
  );
  assert.equal(thinkingVisibleFromState({ mode:"task", slotStatus:{accountTier:"pro"} }), false);
  assert.equal(thinkingVisibleFromState(st("pro")), true);
  assert.equal(thinkingVisibleFromState(st("free")), false);
  assert.equal(thinkingVisibleFromState(st("free",{thinkingLevels:["low"]})), true);
  assert.equal(thinkingVisibleFromState(st("pro",{thinkingLevels:[]})), false);
});

test("Empty Task composer locks identical height to Chat despite wrapped placeholder scrollHeight=58 and uses UI_COPY.composer.assignTask", async () => {
  const { doc, win } = createFakeDom();
  const prevGetComputedStyle = globalThis.getComputedStyle;
  let mockSingleLine = "36px";
  globalThis.getComputedStyle = () => ({
    getPropertyValue: (prop) => (prop === "--gem-composer-single-line" ? mockSingleLine : ""),
  });

  // Intercept textarea creation to simulate Chromium returning scrollHeight = 58 for wrapped ::placeholder
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tagName) => {
    const el = origCreateElement(tagName);
    if (String(tagName).toLowerCase() === "textarea") {
      Object.defineProperty(el, "scrollHeight", {
        configurable: true,
        get: () => (el.value ? 84 : 58),
      });
    }
    return el;
  };

  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: {
      user: { id: "u-task-size", role: "user" },
      mode: "chat",
      slotStatus: { accountTier: "pro", taskModeAvailable: true },
    },
  });
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const composer = createComposer({
    container,
    store,
    drafts,
    overlays,
    api: {
      uploadFileStream: () => ({ uploadId: "u", promise: Promise.resolve({}), cancel: async () => {} }),
      cancelFileUpload: async () => ({ ok: true }),
    },
    doc,
    win,
  });

  try {
    // Mobile single-line = 36px: Chat empty height
    const chatTa = container.querySelector(".gem-composer-ta");
    const chatPill = container.querySelector(".gem-composer-pill");
    assert.equal(chatTa.placeholder, UI_COPY.composer.askGemini);
    assert.equal(chatTa.style.height, "36px");
    assert.equal(chatPill.classList.contains("is-multiline"), false);

    // Switch to Task: empty height MUST stay 36px (NOT 58px!) and !is-multiline
    composer.setMode("task");
    const taskTa = container.querySelector(".gem-composer-ta");
    const taskPill = container.querySelector(".gem-composer-pill");
    assert.equal(taskTa.placeholder, UI_COPY.composer.assignTask);
    assert.equal(taskTa.style.height, "36px", "empty Task mobile textarea must match Chat 36px");
    assert.equal(taskPill.classList.contains("is-multiline"), false, "empty Task must not trigger is-multiline");

    // Desktop single-line = 38px: Task empty stays 38px
    mockSingleLine = "38px";
    composer.setMode("chat");
    assert.equal(container.querySelector(".gem-composer-ta").style.height, "38px");
    composer.setMode("task");
    assert.equal(container.querySelector(".gem-composer-ta").style.height, "38px");
    assert.equal(container.querySelector(".gem-composer-pill").classList.contains("is-multiline"), false);

    // Conclusive taskModeNegative flips store mode from task back to chat on new conversation
    store.setSlotStatus({ accountTier: "pro", taskModeAvailable: false, taskModeNegative: true });
    assert.equal(store.getState().mode, "chat");
    assert.equal(taskModeAvailableFromState(store.getState()), false);

    // Non-retryable explicit showRetry=false surfaces honest copy with showRetry=false
    const tr = translateError(
      {
        status: 502,
        code: "TASK_TOGGLE_UNVERIFIED",
        reason: "task_toggle_chat_only",
        showRetry: false,
        message: "Task mode is not available on this account upstream, so the message was not sent as a chat. Please switch to Chat.",
      },
      { role: "user" },
    );
    assert.equal(tr.showRetry, false);
    assert.match(tr.message, /not available on this account upstream/);

    // Transient zero_state_no_mode_toggle stays retriable
    const trRetry = translateError(
      {
        status: 502,
        code: "TASK_TOGGLE_UNVERIFIED",
        reason: "zero_state_no_mode_toggle",
        showRetry: true,
        message: "Couldn't find Gemini's Chat/Task switch on the page yet, so nothing was sent. Please retry.",
      },
      { role: "user" },
    );
    assert.equal(trRetry.showRetry, true);
  } finally {
    globalThis.getComputedStyle = prevGetComputedStyle;
    composer.destroy();
    overlays.destroy();
    store.destroy();
  }
});

// ============================================================================
// Issue 1: Mobile Enter inserts newline, Desktop touchscreen laptop sends on Enter, Chinese IME safe
// ============================================================================
test("Issue 1: mobile Enter/newline does not submit, desktop touchscreen laptop submits, Chinese IME guarded", async () => {
  // 1) Unit checks on isMobileTouchInputEnv across mobile, tablet, desktop touchscreen laptop
  const mobileCases = [
    {
      name: "iPhone Safari UA",
      win: {
        navigator: {
          userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
        },
      },
    },
    {
      name: "Android Chrome UA",
      win: {
        navigator: {
          userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/128.0.0.0 Mobile Safari/537.36",
        },
      },
    },
    {
      name: "WeChat UA",
      win: {
        navigator: {
          userAgent: "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 MicroMessenger/8.0.50",
        },
      },
    },
    {
      name: "Android WebView native bridge",
      win: {
        GeminiAndroidBridge: {},
        navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
      },
    },
    {
      name: "iPadOS desktop mode (MacIntel + maxTouchPoints=5)",
      win: {
        navigator: {
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
          platform: "MacIntel",
          maxTouchPoints: 5,
        },
      },
    },
    {
      name: "Coarse primary pointer & hover:none",
      win: {
        navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
        matchMedia: (q) => ({ matches: q.includes("hover: none") || q.includes("pointer: coarse") }),
      },
    },
  ];

  for (const c of mobileCases) {
    assert.equal(isMobileTouchInputEnv({ win: c.win }), true, `${c.name} must detect as mobile`);
  }

  // Desktop touchscreen laptop MUST NOT be treated as mobile
  const desktopTouchWin = {
    ontouchstart: null,
    navigator: {
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/129.0.0.0 Safari/537.36",
      userAgentData: { mobile: false },
      maxTouchPoints: 10,
    },
    matchMedia: (q) => ({
      matches: q.includes("pointer: fine") || q.includes("hover: hover") || q.includes("any-pointer: coarse"),
    }),
  };
  assert.equal(
    isMobileTouchInputEnv({ win: desktopTouchWin }),
    false,
    "Windows touchscreen laptop must remain desktop",
  );

  // 2) Composer behavior on mobile: enterkeyhint='enter', plain Enter does not preventDefault or submit; Send button submits multiline
  for (const c of mobileCases) {
    const { doc, win } = createFakeDom();
    Object.assign(win, c.win);
    const store = createAppStore({ doc, win, themeStorage: createMemoryStorage() });
    const drafts = createDraftStore({ storage: createMemoryStorage() });
    const overlays = createOverlayManager({ doc, win, autoAttach: true });
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const submitted = [];
    const composer = createComposer({
      container,
      store,
      drafts,
      overlays,
      api: {
        uploadFileStream: () => ({ uploadId: "u", promise: Promise.resolve({}), cancel: async () => {} }),
        cancelFileUpload: async () => ({ ok: true }),
      },
      doc,
      win,
      onSubmit: async (payload) => {
        submitted.push(payload);
      },
    });
    try {
      const ta = container.querySelector(".gem-composer-ta");
      assert.equal(ta.getAttribute("enterkeyhint"), "enter", `${c.name}: enterkeyhint should be enter`);
      assert.equal(ta.enterKeyHint, "enter");

      composer.setText("Line 1\nLine 2");
      const enterEv = ta.dispatchEvent("keydown", {
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(enterEv.defaultPrevented, false, `${c.name}: Enter must not call preventDefault`);
      assert.equal(submitted.length, 0, `${c.name}: Enter must not submit`);

      // Clicking primary Send button submits multi-line prompt intact
      const sendBtn = container.querySelector('[data-composer-action="primary-action"]');
      sendBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(submitted.length, 1, `${c.name}: Send button must submit`);
      assert.equal(submitted[0].prompt, "Line 1\nLine 2");
    } finally {
      composer.destroy();
      overlays.destroy();
      store.destroy();
    }
  }

  // 3) Desktop touchscreen laptop + Chinese IME composition guards
  {
    const { doc, win } = createFakeDom();
    Object.assign(win, desktopTouchWin);
    const store = createAppStore({ doc, win, themeStorage: createMemoryStorage() });
    const drafts = createDraftStore({ storage: createMemoryStorage() });
    const overlays = createOverlayManager({ doc, win, autoAttach: true });
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const submitted = [];
    const composer = createComposer({
      container,
      store,
      drafts,
      overlays,
      api: {
        uploadFileStream: () => ({ uploadId: "u", promise: Promise.resolve({}), cancel: async () => {} }),
        cancelFileUpload: async () => ({ ok: true }),
      },
      doc,
      win,
      onSubmit: async (payload) => {
        submitted.push(payload);
      },
    });
    try {
      const ta = container.querySelector(".gem-composer-ta");
      assert.equal(ta.getAttribute("enterkeyhint"), "send");
      assert.equal(ta.enterKeyHint, "send");

      composer.setText("你好");

      // Shift+Enter does NOT submit
      const shiftEv = ta.dispatchEvent("keydown", {
        key: "Enter",
        shiftKey: true,
        isComposing: false,
        keyCode: 13,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(shiftEv.defaultPrevented, false);
      assert.equal(submitted.length, 0);

      // IME isComposing=true and keyCode=229 never submit
      ta.dispatchEvent("keydown", { key: "Enter", shiftKey: false, isComposing: true, keyCode: 13 });
      ta.dispatchEvent("keydown", { key: "Enter", shiftKey: false, isComposing: false, keyCode: 229 });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(submitted.length, 0);

      // Safari/WebKit sequence: compositionstart -> compositionend -> immediate keydown(Enter, isComposing=false, keyCode=13) before keyup
      ta.dispatchEvent("compositionstart");
      ta.dispatchEvent("compositionend");
      const safariEv = ta.dispatchEvent("keydown", {
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(safariEv.defaultPrevented, false, "Safari IME commit Enter must not call preventDefault");
      assert.equal(submitted.length, 0, "Safari IME commit Enter must not submit");

      // Commit via Space (compositionstart -> compositionend -> keyup(' ')) followed immediately by keydown('Enter') DOES submit with zero delay
      ta.dispatchEvent("compositionstart");
      ta.dispatchEvent("compositionend");
      ta.dispatchEvent("keyup", { key: " " });
      const spaceThenEnterEv = ta.dispatchEvent("keydown", {
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(spaceThenEnterEv.defaultPrevented, true, "Desktop Enter after Space IME commit must preventDefault");
      assert.equal(submitted.length, 1, "Desktop Enter after Space IME commit must submit immediately");
      assert.equal(submitted[0].prompt, "你好");
    } finally {
      composer.destroy();
      overlays.destroy();
      store.destroy();
    }
  }

  // 4) Elicitation custom textarea & Image Studio textarea also respect mobile Enter & IME
  {
    const { doc, win } = createFakeDom();
    win.navigator = {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
    };
    const triggered = [];
    const strip = createInteractiveCardsStrip({
      doc,
      win,
      cards: [
        {
          cardId: "elicit-1",
          kind: "elicitation",
          title: "Pick style",
          status: "pending",
          elicitation: {
            questions: [
              {
                title: "Pick style",
                mode: "single",
                allowCustomInput: true,
                options: [{ index: 0, label: "Concise" }],
              },
            ],
          },
        },
      ],
      onTriggerAction: (p) => triggered.push(p),
    });
    const elTa = strip.element.querySelector("[data-elicit-custom-input]");
    assert.equal(elTa.getAttribute("enterkeyhint"), "enter");
    elTa.value = "Custom line 1";
    elTa.dispatchEvent("input");
    const elEv = elTa.dispatchEvent("keydown", {
      key: "Enter",
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
    });
    assert.equal(elEv.defaultPrevented, false);
    assert.equal(triggered.length, 0);
    strip.destroy();

    const store = createAppStore({ doc, win, themeStorage: createMemoryStorage() });
    const drafts = createDraftStore({ storage: createMemoryStorage() });
    const overlays = createOverlayManager({ doc, win, autoAttach: true });
    const svContainer = doc.createElement("div");
    doc.body.appendChild(svContainer);
    let genCalls = 0;
    const sv = createSecondaryViews({
      container: svContainer,
      store,
      drafts,
      overlays,
      api: {
        getLibrary: async () => ({ items: [] }),
        streamChatMessage: () => {
          genCalls += 1;
          return { promise: Promise.resolve({}), abort: () => {} };
        },
      },
      doc,
      win,
      initialView: "images",
      autoLoad: false,
    });
    sv.render();
    const stTa = svContainer.querySelector("[data-studio-prompt]");
    assert.equal(stTa.getAttribute("enterkeyhint"), "enter");
    stTa.value = "A sunset\nover mountains";
    stTa.dispatchEvent("input", { target: stTa });
    const stEv = stTa.dispatchEvent("keydown", {
      key: "Enter",
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
    });
    assert.equal(stEv.defaultPrevented, false);
    assert.equal(genCalls, 0);
    sv.destroy();
    overlays.destroy();
    store.destroy();
  }
});

// ============================================================================
// Issue 5: Max 10 Attachments Per Message (Client Enforcement & Partial Batch Preservation)
// ============================================================================
test("Issue 5: composer enforces max 10 attachments per message without dropping first 10", async () => {
  assert.equal(MAX_ATTACHMENTS_PER_MESSAGE, 10);
  assert.equal(DEFAULT_MAX_FOLDER_FILES, 10);
  assert.equal(MAX_DRAFT_ATTACHMENTS, 10);
  assert.equal(UI_COPY.composer.maxAttachmentsReached, "You can attach up to 10 files per message.");

  const { doc, win } = createFakeDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: {
      user: { id: "u_att10", username: "att10", role: "user" },
      taskModePolicy: "enabled",
      taskModeAvailable: true,
    },
  });
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const uploadCalls = [];
  const cancelCalls = [];
  const submitted = [];
  let failOnceForName = "";

  const makeFile = (name, size = 128, type = "text/plain") => ({
    name,
    size,
    type,
  });

  const api = {
    uploadFileStream: (file, opts) => {
      uploadCalls.push({ name: file.name, uploadId: opts.uploadId, batchId: opts.batchId });
      if (failOnceForName && file.name === failOnceForName) {
        failOnceForName = "";
        return {
          uploadId: opts.uploadId,
          promise: Promise.reject(new ApiError("Transient failure", { status: 503, code: "UPSTREAM_BUSY" })),
          cancel: async () => {},
        };
      }
      return {
        uploadId: opts.uploadId,
        promise: Promise.resolve({
          ok: true,
          uploadId: opts.uploadId,
          uploadPath: `staged://${opts.uploadId}`,
          name: file.name,
          mimeType: file.type,
          size: file.size,
        }),
        cancel: async () => {
          cancelCalls.push(opts.uploadId);
        },
      };
    },
    cancelFileUpload: async (uploadId) => {
      cancelCalls.push(uploadId);
      return { ok: true };
    },
  };

  const toasts = [];
  const origToast = overlays.toast.bind(overlays);
  overlays.toast = (msg, opts) => {
    toasts.push({ msg, opts });
    return origToast(msg, opts);
  };

  const composer = createComposer({
    container,
    store,
    drafts,
    overlays,
    api,
    doc,
    win,
    onSubmit: async (payload) => {
      submitted.push(payload);
    },
  });

  try {
    // 1) Attach 7 files, then drop 5 files -> first 3 accepted (reaching 10), 2 rejected with 0 network calls
    const first7 = Array.from({ length: 7 }, (_, i) => makeFile(`doc-${i + 1}.txt`));
    await composer.enqueueFiles(first7, { source: "picker" });
    assert.equal(composer.getState().attachments.length, 7);
    assert.equal(uploadCalls.length, 7);
    const firstBatchId = uploadCalls[0].batchId;
    assert.ok(firstBatchId && /^batch_/.test(firstBatchId), "uploadFileStream must carry X-Upload-Batch batchId");
    assert.ok(uploadCalls.every((c) => c.batchId === firstBatchId));

    const next5 = Array.from({ length: 5 }, (_, i) => makeFile(`extra-${i + 1}.txt`));
    await composer.enqueueFiles(next5, { source: "drop" });
    const snapAt10 = composer.getState();
    assert.equal(snapAt10.attachments.length, 10, "Must cap strictly at 10 attachments");
    assert.equal(uploadCalls.length, 10, "Excess 2 files must trigger 0 network upload calls");
    assert.deepEqual(
      snapAt10.attachments.map((a) => a.name),
      [
        "doc-1.txt", "doc-2.txt", "doc-3.txt", "doc-4.txt", "doc-5.txt",
        "doc-6.txt", "doc-7.txt", "extra-1.txt", "extra-2.txt", "extra-3.txt",
      ],
    );
    assert.equal(snapAt10.canSubmit, true, "First 10 attachments must remain intact and submittable");
    assert.ok(
      toasts.some((t) => t.msg === "You can attach up to 10 files per message." && t.opts?.type === "warning"),
      "Must toast exact maxAttachmentsReached warning",
    );

    // 2) With 10 files attached, 11th via picker, paste, drop, camera, or enqueueCodeFolder rejects cleanly without mutating 1..10
    for (const source of ["picker", "paste", "drop", "camera"]) {
      const prevToastCount = toasts.length;
      await composer.enqueueFiles([makeFile(`eleventh-${source}.pdf`, 256, "application/pdf")], { source });
      assert.equal(composer.getState().attachments.length, 10);
      assert.equal(uploadCalls.length, 10);
      assert.equal(toasts.length, prevToastCount + 1);
    }

    const prevFolderToasts = toasts.length;
    await composer.enqueueCodeFolder([
      { name: "a.js", webkitRelativePath: "proj/a.js", size: 64, type: "text/javascript" },
      { name: "b.js", webkitRelativePath: "proj/b.js", size: 64, type: "text/javascript" },
    ]);
    assert.equal(composer.getState().attachments.length, 10);
    assert.equal(uploadCalls.length, 10);
    assert.equal(toasts.length, prevFolderToasts + 1);

    // 3) Removing 1 attachment frees a slot and triggers DELETE; adding a replacement (with retry) succeeds back to 10
    const victim = composer.getState().attachments[9];
    await composer.cancelAttachment(victim.itemId);
    assert.equal(composer.getState().attachments.length, 9);
    assert.ok(cancelCalls.includes(victim.uploadId), "Removing an attachment must cancel/DELETE its uploadId");

    failOnceForName = "replacement.png";
    await composer.enqueueFiles([makeFile("replacement.png", 512, "image/png")], { source: "picker" });
    assert.equal(composer.getState().attachments.length, 10);
    const failedRepl = composer.getState().attachments.find((a) => a.name === "replacement.png");
    assert.equal(failedRepl.status, "failed");
    // Retry failed item among 10 succeeds in-place (count stays 10)
    await composer.retryAttachment(failedRepl.itemId);
    const snapRetried = composer.getState();
    assert.equal(snapRetried.attachments.length, 10);
    assert.equal(snapRetried.uploadedCount, 10);
    assert.equal(snapRetried.canSubmit, true);

    // 4) Submitting 10 files in Chat mode succeeds and rotates batchId for the next message
    composer.setText("Analyze all 10 files");
    const subRes = await composer.submit();
    assert.equal(subRes.submitted, true);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].mode, "chat");
    assert.equal(submitted[0].uploads.length, 10);

    // Next upload uses a fresh batchId; verify 12-file folder into empty composer imports 10 and toasts ONCE
    const beforeEmptyFolderToasts = toasts.length;
    const folder12 = Array.from({ length: 12 }, (_, i) => ({
      name: `f${i + 1}.js`,
      webkitRelativePath: `repo/f${i + 1}.js`,
      size: 64,
      type: "text/javascript",
    }));
    await composer.enqueueCodeFolder(folder12);
    assert.equal(composer.getState().attachments.length, 10, "12-file folder into empty composer imports 10");
    assert.equal(
      toasts.length - beforeEmptyFolderToasts,
      1,
      "12-file folder into empty composer must toast exactly once",
    );
    const nextBatchId = uploadCalls[uploadCalls.length - 1].batchId;
    assert.notEqual(nextBatchId, firstBatchId, "batchId must rotate after submit");

    // Verify Task mode submit with 10 files succeeds
    composer.setMode("task");
    composer.setText("Run task on 10 files");
    const taskSub = await composer.submit();
    assert.equal(taskSub.submitted, true);
    assert.equal(submitted.length, 2);
    assert.equal(submitted[1].mode, "task");
    assert.equal(submitted[1].uploads.length, 10);

    // Verify 12-file folder into composer with 6 existing imports 4 and toasts ONCE (no double-toast)
    composer.setMode("chat");
    await composer.enqueueFiles(Array.from({ length: 6 }, (_, i) => makeFile(`pre-${i + 1}.txt`)), { source: "picker" });
    assert.equal(composer.getState().attachments.length, 6);
    const beforePartialFolderToasts = toasts.length;
    await composer.enqueueCodeFolder(folder12);
    assert.equal(composer.getState().attachments.length, 10, "6 existing + 12-file folder must import 4 to reach 10");
    assert.equal(
      toasts.length - beforePartialFolderToasts,
      1,
      "Partial folder overflow must toast once (no double-toast)",
    );

    // Clear via submit and verify Temporary chat mode allows 10 and rejects 11th non-destructively
    composer.setText("Clear before temp");
    await composer.submit();
    store.setActiveConversation("", { isTemporary: true });
    await composer.enqueueFiles(Array.from({ length: 10 }, (_, i) => makeFile(`temp-${i + 1}.txt`)), { source: "picker" });
    assert.equal(composer.getState().attachments.length, 10);
    const beforeTemp11Uploads = uploadCalls.length;
    await composer.enqueueFiles([makeFile("temp-11.txt")], { source: "picker" });
    assert.equal(composer.getState().attachments.length, 10);
    assert.equal(uploadCalls.length, beforeTemp11Uploads);
    composer.setText("Temp 10 files");
    const tempSub = await composer.submit();
    assert.equal(tempSub.submitted, true);
    assert.equal(submitted[submitted.length - 1].temporary, true);
    assert.equal(submitted[submitted.length - 1].uploads.length, 10);
    store.setActiveConversation("", { isTemporary: false });

    // 5) Draft store & composer restoreFromDraftStore cap 12-attachment payload at 10; mixed 4 restored + 8 new -> 10
    const oversizedDraftAtts = Array.from({ length: 12 }, (_, i) => ({
      uploadId: `upl_draft_${i + 1}`,
      uploadPath: `staged://upl_draft_${i + 1}`,
      name: `draft-${i + 1}.txt`,
      mimeType: "text/plain",
      size: 64,
      kind: "file",
    }));
    drafts.saveDraft("conv-cap-10", { text: "Draft text", attachments: oversizedDraftAtts });
    const loadedDraft = drafts.loadDraft("conv-cap-10");
    assert.equal(loadedDraft.attachments.length, 10, "draft-store sanitizeAttachmentsList must cap at 10");

    store.setActiveConversation("conv-cap-10");
    assert.equal(composer.getState().attachments.length, 10, "restoreFromDraftStore must cap at 10");

    // Mixed 4 restored + 8 newly picked -> accepts 6 to reach 10
    drafts.saveDraft("conv-mix-4", {
      text: "Mix draft",
      attachments: oversizedDraftAtts.slice(0, 4),
    });
    store.setActiveConversation("conv-mix-4");
    assert.equal(composer.getState().attachments.length, 4);
    const uploadsBeforeMix = uploadCalls.length;
    await composer.enqueueFiles(Array.from({ length: 8 }, (_, i) => makeFile(`mix-new-${i + 1}.txt`)), { source: "picker" });
    assert.equal(composer.getState().attachments.length, 10, "4 restored + 8 new must accept 6 to reach 10");
    assert.equal(uploadCalls.length - uploadsBeforeMix, 6, "Exactly 6 new uploads must fire");
  } finally {
    composer.destroy();
    overlays.destroy();
    store.destroy();
  }
});

test("Issue 5 sibling: Image Studio isolates studioUploadBatchId and cancels removed uploads across add/remove cycles", async () => {
  const { doc, win } = createFakeDom();
  const store = createAppStore({
    doc,
    win,
    themeStorage: createMemoryStorage(),
    initialState: {
      user: { id: "u_studio", username: "studio", role: "user" },
      view: "images",
    },
  });
  const drafts = createDraftStore({ storage: createMemoryStorage() });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  // Enforce real per-batch cap (10) in mock server to prove Studio never hits 400 on add/remove cycles
  const stagedByBatch = new Map();
  const uploadCalls = [];
  const cancelCalls = [];

  const api = {
    getImagesGallery: async () => ({ items: [], templates: [] }),
    uploadFileStream: (file, opts) => {
      const batchId = opts.batchId || "__default__";
      uploadCalls.push({ name: file.name, uploadId: opts.uploadId, batchId });
      const activeSet = stagedByBatch.get(batchId) || new Set();
      if (activeSet.size >= MAX_ATTACHMENTS_PER_MESSAGE) {
        return {
          uploadId: opts.uploadId,
          promise: Promise.reject(
            new ApiError("You can attach up to 10 files per message.", { status: 400, code: "UNSUPPORTED_FILE" }),
          ),
          cancel: async () => {},
        };
      }
      activeSet.add(opts.uploadId);
      stagedByBatch.set(batchId, activeSet);
      return {
        uploadId: opts.uploadId,
        promise: Promise.resolve({
          ok: true,
          uploadId: opts.uploadId,
          uploadPath: `staged://${opts.uploadId}`,
          name: file.name,
          mimeType: file.type,
          size: file.size,
        }),
        cancel: async () => {
          cancelCalls.push(opts.uploadId);
          activeSet.delete(opts.uploadId);
        },
      };
    },
    cancelFileUpload: async (uploadId) => {
      cancelCalls.push(uploadId);
      for (const set of stagedByBatch.values()) {
        set.delete(uploadId);
      }
      return { ok: true };
    },
  };

  let handoffCount = 0;
  const sv = createSecondaryViews({
    container,
    store,
    drafts,
    overlays,
    api,
    doc,
    win,
    initialView: "images",
    autoLoad: false,
    onSubmitToChat: async () => {
      handoffCount += 1;
      return { ok: true };
    },
  });

  try {
    // Add 6 uploaded references
    for (let i = 1; i <= 6; i += 1) {
      const res = await sv.uploadReferenceFile({ name: `ref-${i}.png`, type: "image/png", size: 256 });
      assert.equal(res.ok, true, `ref-${i} must upload cleanly`);
    }
    assert.equal(sv.getState().images.references.length, 6);
    const firstStudioBatch = uploadCalls[0].batchId;
    assert.ok(/^batch_studio_/.test(firstStudioBatch), "Studio must use isolated batch_studio_* batchId");
    assert.ok(uploadCalls.every((c) => c.batchId === firstStudioBatch));

    // Remove 4 uploaded references -> must invoke cancelFileUpload for each
    const toRemove = sv.getState().images.references.slice(0, 4).map((r) => ({ refKey: r.refKey, uploadId: r.uploadId }));
    for (const r of toRemove) {
      sv.removeReferenceItem(r.refKey);
    }
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(sv.getState().images.references.length, 2);
    for (const r of toRemove) {
      assert.ok(cancelCalls.includes(r.uploadId), `Removing uploaded ref ${r.uploadId} must call cancelFileUpload`);
    }

    // Add 6 more (total 8 active, 12 cumulative) -> all succeed without hitting server 10-cap 400
    for (let i = 7; i <= 12; i += 1) {
      const res = await sv.uploadReferenceFile({ name: `ref-${i}.png`, type: "image/png", size: 256 });
      assert.equal(res.ok, true, `ref-${i} must upload cleanly after cancellations`);
    }
    assert.equal(sv.getState().images.references.length, 8);
    assert.equal(uploadCalls.length, 12);

    // Handoff clears references and rotates studioUploadBatchId
    sv.setStudioPrompt("Generate from refs");
    const genRes = await sv.generateImage();
    assert.equal(genRes.ok, true);
    assert.equal(handoffCount, 1);
    assert.equal(sv.getState().images.references.length, 0);

    const postHandoffRes = await sv.uploadReferenceFile({ name: "ref-next-session.png", type: "image/png", size: 128 });
    assert.equal(postHandoffRes.ok, true);
    const secondStudioBatch = uploadCalls[uploadCalls.length - 1].batchId;
    assert.ok(/^batch_studio_/.test(secondStudioBatch));
    assert.notEqual(secondStudioBatch, firstStudioBatch, "studioUploadBatchId must rotate after handoff");
  } finally {
    sv.destroy();
    overlays.destroy();
    store.destroy();
  }
});

// ============================================================================
// Task history continuation model picker, tier scoping, sibling transitions & open popover refresh
// ============================================================================
test("15. Task history continuation model picker: Pro/Ultra/Plus tiers, Thinking hidden, + menu chat-only tools hidden", async () => {
  const { doc, win } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const storage = createMemoryStorage();
  const drafts = createDraftStore({ storage });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const submitted = [];

  const store = createAppStore({
    doc,
    win,
    themeStorage: storage,
    initialState: {
      user: { id: "u_zzy", username: "ZZY", role: "user" },
      cid: "task_hist_1",
      mode: "chat",
      model: "auto",
      slotStatus: { slotId: "slot-1", accountTier: "pro", taskModeAvailable: true },
      models: [
        { id: "auto", triggerLabel: "Auto" },
        { id: "helium", triggerLabel: "Helium" },
        { id: "neon", triggerLabel: "Neon" },
      ],
    },
  });

  const composer = createComposer({
    container,
    store,
    drafts,
    overlays,
    api: { uploadFileStream: async () => ({}), cancelUpload: async () => ({}), stopGeneration: async () => ({}) },
    doc,
    win,
    draftDebounceMs: 0,
    onSubmit: async (payload) => submitted.push(payload),
  });

  try {
    composer.setHasMessages(true);

    // 1) Pro Task history continuation: coerces "auto" -> "neon", hides Thinking level & mode seg, placeholder = addTaskInstructions
    store.applyConversationContext({
      cid: "task_hist_1",
      mode: "task",
      model: "auto",
      accountTier: "pro",
      originSlotId: "slot-1",
    });
    assert.equal(store.getState().mode, "task");
    assert.equal(store.getState().model, "neon");
    const triggerBtn = container.querySelector('[data-composer-action="open-model"]');
    assert.ok(triggerBtn, "model trigger button exists");
    assert.equal(triggerBtn.querySelector(".gem-model-name")?.textContent, "Neon");
    assert.equal(triggerBtn.querySelector(".gem-model-tier"), null, "Thinking level badge must NOT render in Task mode");
    assert.equal(container.querySelector(".gem-mode-seg"), null, "Zero-state Chat|Task seg hidden when hasMessages=true");
    assert.equal(container.querySelector("textarea")?.placeholder, UI_COPY.composer.addTaskInstructions);

    composer.openModelMenu();
    const proPopover = doc.body.querySelector(".gem-model-popover-official");
    assert.ok(proPopover, "Pro Task model menu opens");
    const proModelIds = proPopover.querySelectorAll("[data-model-id]").map((b) => b.getAttribute("data-model-id"));
    assert.deepEqual(proModelIds, ["helium", "neon"], "Pro Task shows only helium & neon (no auto, no carbon)");
    assert.equal(proPopover.querySelector('[data-thinking-toggle="true"]'), null, "Thinking level submenu hidden in Task");
    composer.closeModelMenu();

    // + menu in Task continuation hides Chat-only media tools, keeps upload actions & More tools
    composer.openPlusMenu();
    const plusPop = doc.body.querySelector(".gem-plus-popover");
    assert.ok(plusPop);
    assert.equal(plusPop.querySelector('[data-tool-id="image_gen"]'), null);
    assert.equal(plusPop.querySelector('[data-tool-id="video_gen"]'), null);
    assert.equal(plusPop.querySelector('[data-tool-id="music_gen"]'), null);
    assert.ok(plusPop.querySelector('[data-upload-action="upload_file"]'));
    assert.ok(plusPop.querySelector('[data-upload-action="upload_image"]'));
    assert.ok(plusPop.querySelector(".gem-popover-more-trigger"));
    composer.closePlusMenu();

    // 2) Ultra Task history continuation: shows helium/neon/carbon, selects carbon, no auto/thinking
    store.setActiveConversation("task_ultra_1");
    store.applyConversationContext({
      cid: "task_ultra_1",
      mode: "task",
      model: "carbon",
      accountTier: "ultra",
      originSlotId: "slot-2",
    });
    assert.equal(store.getState().model, "carbon");
    composer.openModelMenu();
    const ultraPopover = doc.body.querySelector(".gem-model-popover-official");
    const ultraModelIds = ultraPopover.querySelectorAll("[data-model-id]").map((b) => b.getAttribute("data-model-id"));
    assert.deepEqual(ultraModelIds, ["helium", "neon", "carbon"]);
    assert.equal(
      ultraPopover.querySelector('[data-model-id="carbon"]')?.getAttribute("aria-checked"),
      "true",
    );
    assert.equal(ultraPopover.querySelector('[data-thinking-toggle="true"]'), null);
    composer.closeModelMenu();

    // 3) Plus Task history continuation: static Helium label (no caret, menu does not open)
    store.setActiveConversation("task_plus_1");
    store.applyConversationContext({
      cid: "task_plus_1",
      mode: "task",
      model: "neon",
      accountTier: "plus",
      originSlotId: "slot-3",
    });
    assert.equal(store.getState().model, "helium");
    assert.equal(composer.getState().modelCount, 1);
    const plusTrigger = container.querySelector('[data-composer-action="open-model"]');
    assert.ok(plusTrigger.classList.contains("is-static"), "Plus Task single-model trigger is static");
    assert.equal(plusTrigger.querySelector(".gem-model-name")?.textContent, "Helium");
    composer.openModelMenu();
    assert.equal(doc.body.querySelector(".gem-model-popover-official"), null, "Static Plus Task trigger does not open 1-item menu");
  } finally {
    composer.destroy();
    overlays.destroy();
    store.destroy();
  }
});

test("16. Sibling transitions (Chat -> Task -> Chat -> New Chat -> Temp Chat), cross-slot boot race, and live popover refresh", async () => {
  const { doc, win } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const storage = createMemoryStorage();
  const drafts = createDraftStore({ storage });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const submitted = [];

  const store = createAppStore({
    doc,
    win,
    themeStorage: storage,
    initialState: {
      user: { id: "u_zzy", username: "ZZY", role: "user" },
      mode: "chat",
      model: "auto",
      slotStatus: { slotId: "slot-1", accountTier: "pro", taskModeAvailable: true },
      allowedSlots: [
        { target: "local:slot-1", tier: "pro" },
        { target: "local:slot-2", tier: "ultra" },
      ],
      models: [
        { id: "auto", triggerLabel: "Auto" },
        { id: "helium", triggerLabel: "Helium" },
        { id: "neon", triggerLabel: "Neon" },
      ],
    },
  });

  const composer = createComposer({
    container,
    store,
    drafts,
    overlays,
    api: { uploadFileStream: async () => ({}), cancelUpload: async () => ({}), stopGeneration: async () => ({}) },
    doc,
    win,
    draftDebounceMs: 0,
    onSubmit: async (payload) => submitted.push(payload),
  });

  try {
    // 1) Zero-state starts in Chat (Auto), and opening Task history must NOT pollute global prefs.mode
    assert.equal(store.getState().mode, "chat");
    assert.equal(store.getState().model, "auto");
    composer.setHasMessages(true);
    store.setActiveConversation("t1");
    store.applyConversationContext({ cid: "t1", mode: "task", model: "neon", accountTier: "pro", originSlotId: "slot-1" });
    assert.equal(store.getState().mode, "task");
    assert.equal(store.getState().model, "neon");
    assert.deepEqual(store.getConversationPrefs("t1"), { mode: "task", model: "neon" });

    // Switch to Chat history c1 -> Chat picker with Auto + Thinking level
    store.setActiveConversation("c1");
    store.applyConversationContext({ cid: "c1", mode: "chat", model: "auto", accountTier: "pro", originSlotId: "slot-1" });
    assert.equal(store.getState().mode, "chat");
    assert.equal(store.getState().model, "auto");
    composer.openModelMenu();
    const chatPop = doc.body.querySelector(".gem-model-popover-official");
    assert.deepEqual(
      chatPop.querySelectorAll("[data-model-id]").map((b) => b.getAttribute("data-model-id")),
      ["auto", "helium", "neon"],
    );
    assert.ok(chatPop.querySelector('[data-thinking-toggle="true"]'), "Chat menu shows Thinking level");

    // 2) Live open-popover refresh: while Chat menu is open, applying Task context immediately rebuilds popover without Auto or Thinking level
    store.applyConversationContext({ cid: "c1", mode: "task", model: "auto", accountTier: "pro", originSlotId: "slot-1" });
    const refreshedPop = doc.body.querySelector(".gem-model-popover-official");
    assert.ok(refreshedPop, "Popover reopens cleanly with Task options");
    assert.deepEqual(
      refreshedPop.querySelectorAll("[data-model-id]").map((b) => b.getAttribute("data-model-id")),
      ["helium", "neon"],
    );
    assert.equal(refreshedPop.querySelector('[data-thinking-toggle="true"]'), null, "Stale Thinking level removed from open popover");
    composer.closeModelMenu();

    // Submit from Task continuation emits mode: "task", model: "neon"
    composer.setText("Continue task");
    const subRes = await composer.submit();
    assert.equal(subRes.submitted, true);
    assert.equal(submitted[0].cid, "c1");
    assert.equal(submitted[0].mode, "task");
    assert.equal(submitted[0].model, "neon");

    // 3) New chat restores unpolluted zero-state Chat (Auto) and clears activeConvSlotTier
    store.startNewConversation({ temporary: false });
    composer.setHasMessages(false);
    assert.equal(store.getState().mode, "chat");
    assert.equal(store.getState().model, "auto");
    assert.equal(store.getState().activeConvSlotTier, "");
    assert.ok(container.querySelector(".gem-mode-seg"), "Zero-state Chat|Task seg remains intact for new Task");

    // 4) Explicit zero-state Task toggle persists across viewing Chat history and returning to New chat
    composer.setMode("task");
    assert.equal(store.getState().mode, "task");
    store.setActiveConversation("c_plain");
    store.applyConversationContext({ cid: "c_plain", mode: "chat", model: "auto", accountTier: "pro" });
    assert.equal(store.getState().mode, "chat");
    store.startNewConversation({ temporary: false });
    assert.equal(store.getState().mode, "task", "Explicit zero-state Task preference survives viewing Chat history");

    // 5) Temporary chat forces Chat + chatModel with zero writes to byCid / draftStore
    store.startNewConversation({ temporary: true, tempId: "temp_check_1" });
    assert.equal(store.getState().mode, "chat");
    assert.equal(store.getState().model, "auto");
    assert.equal(store.getConversationPrefs("temp_check_1"), null);

    // 6) Cross-slot continuation tier & late-arriving active-slot getModels/getGeminiStatus boot race
    store.setActiveConversation("t_ultra");
    store.applyConversationContext({
      cid: "t_ultra",
      mode: "task",
      model: "carbon",
      accountTier: "ultra",
      originSlotId: "slot-2",
    });
    assert.equal(store.getState().model, "carbon");
    assert.deepEqual(
      resolveAvailableModels(store.getState().models, "task", store.getState().activeConvSlotTier).map((m) => m.id),
      ["helium", "neon", "carbon"],
    );
    // Active slot (slot-1, pro) finishes getModels + setSlotStatus AFTER deep-link openConversation
    store.setModels(
      [
        { id: "auto", triggerLabel: "Auto" },
        { id: "helium", triggerLabel: "Helium" },
        { id: "neon", triggerLabel: "Neon" },
      ],
      "pro",
    );
    store.setSlotStatus({ slotId: "slot-1", accountTier: "pro", taskModeAvailable: true });
    assert.equal(store.getState().model, "carbon", "Late active-slot Pro status must NOT downgrade Ultra Task carbon");
    composer.openModelMenu();
    const crossSlotPop = doc.body.querySelector(".gem-model-popover-official");
    assert.deepEqual(
      crossSlotPop.querySelectorAll("[data-model-id]").map((b) => b.getAttribute("data-model-id")),
      ["helium", "neon", "carbon"],
      "Cross-slot Ultra Task picker preserves Carbon even while active slot is Pro",
    );
    composer.closeModelMenu();

    // Starting a new conversation immediately reverts to active slot's Pro tier (no Carbon)
    store.startNewConversation({ temporary: false });
    assert.equal(store.getState().activeConvSlotTier, "");
    assert.notEqual(store.getState().model, "carbon");
  } finally {
    composer.destroy();
    overlays.destroy();
    store.destroy();
  }
});
