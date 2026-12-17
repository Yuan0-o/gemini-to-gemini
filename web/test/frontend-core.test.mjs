import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ERROR_CODES,
  HIGH_RISK_ACTION_KEYS,
  UI_COPY,
  formatCopy,
  formatUploadProgress,
  formatThinkingDuration,
  formatDraftCounter,
  formatCitationsCount,
  formatQueueWaiting,
  formatProxyLatency,
  getHighRiskConfirmSpec,
  collectAllUiCopyStrings,
} from "../src/core/ui-copy.js";
import {
  THEME_MODES,
  THEME_STORAGE_KEY,
  PANEL_MODES,
  normalizeThinkingLevel,
  createAppStore,
} from "../src/core/app-store.js";
import {
  DRAFT_STORAGE_PREFIX,
  createEmptyDraft,
  isTemporaryChatId,
  createDraftStore,
} from "../src/core/draft-store.js";
import {
  OVERLAY_TYPES,
  OVERLAY_PRIORITIES,
  createOverlayManager,
} from "../src/core/overlay-manager.js";
import {
  API_ERROR_CODES,
  MAX_UPLOAD_BYTES,
  VALID_MODIFY_STYLES,
  VALID_FEEDBACK_RATINGS,
  VALID_SHARE_MODES,
  VALID_RESEARCH_ACTIONS,
  ApiError,
  normalizeErrorCode,
  redactDiagnosticText,
  translateError,
  generateUploadId,
  generateRequestId,
  buildMediaDownloadUrl,
  SseStreamParser,
  createApiClient,
} from "../src/core/api-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_DIR = path.resolve(__dirname, "../src/core");

function createMockStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(idx) {
      return Array.from(map.keys())[idx] ?? null;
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
    _raw: map,
  };
}

function createMockDocumentAndWindow({ systemDark = false } = {}) {
  const classes = new Set();
  const attrs = new Map();
  const metaAttrs = new Map([["content", "#ffffff"]]);
  const mediaListeners = new Set();
  const winListeners = new Map();
  const docListeners = new Map();

  const mediaQueryList = {
    matches: systemDark,
    addEventListener(type, fn) {
      if (type === "change") mediaListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "change") mediaListeners.delete(fn);
    },
    setMatches(nextDark) {
      this.matches = Boolean(nextDark);
      for (const fn of [...mediaListeners]) {
        fn({ matches: this.matches });
      }
    },
  };

  const doc = {
    documentElement: {
      dataset: {},
      classList: {
        toggle(cls, force) {
          if (force) classes.add(cls);
          else classes.delete(cls);
          return classes.has(cls);
        },
        contains(cls) {
          return classes.has(cls);
        },
      },
      setAttribute(k, v) {
        attrs.set(k, v);
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
    },
    querySelector(selector) {
      if (selector === 'meta[name="theme-color"]') {
        return {
          setAttribute(k, v) {
            metaAttrs.set(k, v);
          },
          getAttribute(k) {
            return metaAttrs.get(k) ?? null;
          },
        };
      }
      return null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };

  const win = {
    matchMedia: () => mediaQueryList,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(type, ev) {
      for (const fn of [...(winListeners.get(type) ?? [])]) {
        fn(ev);
      }
    },
  };

  return { doc, win, classes, attrs, metaAttrs, mediaQueryList, winListeners, docListeners };
}

function makeSseStream(chunks, { errorAfterChunks = null } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  return new ReadableStream({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx]));
        idx += 1;
        return;
      }
      if (errorAfterChunks) {
        controller.error(errorAfterChunks);
      } else {
        controller.close();
      }
    },
  });
}

// =========================================================================
// 1. 全站中文词库 (ui-copy.js)
// =========================================================================
test("ui-copy: 100% 覆盖全部 9 大分类中文词条且递归冻结、零占位词", () => {
  const expectedLexiconStrings = [
    // 顶部与侧边栏 (26)
    "发起新对话", "临时对话", "搜索对话", "展开侧边栏", "收起侧边栏",
    "图像创作", "Gems 助手", "每日简报", "扩展应用", "个性化定制", "已保存的信息", "管理控制台",
    "已置顶", "近期对话", "加载更多对话", "重命名", "置顶",
    "取消置顶", "删除对话", "浅色模式", "深色模式", "跟随系统", "退出登录",
    // 输入区与流式上传 (22)
    "问问 Gemini", "输入你的问题，或拖入图片与文件…", "选择模型",
    "思考深度：快速 / 均衡 / 深度思考", "添加文件与工具", "上传本地文件", "上传图片",
    "导入代码文件夹", "深度研究", "画布协作", "生成图像", "生成视频", "生成音乐",
    "引导式学习", "发送", "停止生成", "正在流式上传（{progress}%）",
    "取消上传", "重新上传", "移除附件",
    // 流式态与回复操控 (31)
    "正在思考…", "已思考 {seconds} 秒", "展开思考过程", "收起思考过程",
    "正在生成回复…", "正在检索相关来源…", "正在生成图像，请稍候…",
    "正在生成视频，请稍候…", "正在创作音频，请稍候…", "已停止生成，已为你保留当前内容",
    "复制", "已复制到剪贴板", "朗读回复", "停止朗读", "编辑提问", "重新生成",
    "查看其他草稿（{current}/{total}）",
    "调整回复：更简短 / 更详细 / 更简洁 / 更通俗 / 更专业",
    "有帮助", "没帮助", "感谢反馈", "已撤销反馈", "分享对话", "链接已复制",
    "引用来源（{count}）", "复制代码", "开启自动换行", "关闭自动换行",
    "开始研究", "调整研究计划", "取消研究",
    // 画布预览与多媒体 (21)
    "打开画布", "收起画布", "实时预览", "源代码", "全屏查看",
    "下载原图", "复制图片", "图片已复制", "下载视频", "下载音频",
    "导出文件", "同步修改到对话", "放弃未同步修改", "已暂存未提交修改",
    "以此图为参考继续创作", "跳转原对话",
    "当前预览在安全沙箱中受限，可切换至源代码查看",
    // 二级工作区操作 (11)
    "立即刷新", "创建 Gem 助手", "新增偏好信息", "已启用", "已停用", "编辑", "保存", "返回", "关闭",
    // 空态与场景引导 (12)
    "你好，今天想聊点什么？",
    "暂无历史对话，发送第一条消息开始交流吧",
    "未找到匹配的对话记录",
    "当前为临时对话：记录不会保存至历史列表，离开后自动清除",
    "还没有生成的图像，试试描述你想看到的画面",
    "暂无可展示的画布内容",
    "今日简报暂未生成，点击立即刷新获取摘要",
    "暂无自定义 Gems，点击创建你的专属助手",
    "暂无已保存的偏好信息",
    // 排队与异常反馈 (12)
    "当前使用人数较多，正在排队处理（前方还有 {count} 位），可随时取消",
    "取消排队",
    "网络连接短暂波动，正在自动重连…",
    "本次响应超时，点击即可原地重试",
    "上游服务暂时繁忙，请稍后再试",
    "当前绑定账号登录已失效，请联系管理员重新验证",
    "服务通道暂时不可用，请稍后重试",
    "媒体链接已过期，正在为你重新拉取…",
    "资源加载失败，点击重试",
    "文件格式不支持或超出当前限制，请更换后重试",
    "操作未完成，已恢复先前状态，请重试",
    "点击重试",
    // 高危确认与轻提示 (12)
    "确认删除该对话？删除后将无法恢复",
    "确认删除该 Gem 助手？",
    "确认删除该用户？删除后将立即断开其会话",
    "确认重置该槽位登录状态？",
    "确认重新生成中转密钥？旧密钥将立即失效",
    "确认", "取消", "对话已删除", "操作已取消", "已保存", "已同步",
    // 管理后台与通道运维 (19)
    "系统概览", "账号槽位", "用户管理", "代理与中转", "运行正常",
    "通道异常", "已登录", "未登录", "启动远程登录", "重新登录验证",
    "停止远程登录", "检测 10808 代理连通性", "连通正常（延迟 {ms} 毫秒）",
    "本机 10808 中转通道连接异常，请管理员检查代理服务",
    "保存配置", "配置已更新生效",
    "安全提示：中转密钥已脱敏保护，如需变更请点击重新生成",
    "重新生成密钥", "密钥已轮换生效",
  ];

  const allCopy = new Set(collectAllUiCopyStrings(UI_COPY));
  for (const phrase of expectedLexiconStrings) {
    assert.ok(allCopy.has(phrase), `UI_COPY 缺少既定中文词条: ${phrase}`);
  }

  assert.equal(Object.keys(UI_COPY.emptyStates).length, 9);
  assert.equal(HIGH_RISK_ACTION_KEYS.length, 5);
  assert.equal(ERROR_CODES.length, 8);
  assert.equal(Object.isFrozen(UI_COPY), true);
  assert.equal(Object.isFrozen(UI_COPY.nav), true);
  assert.equal(Object.isFrozen(UI_COPY.composer.thinkingLevels), true);

  for (const str of allCopy) {
    assert.ok(str.trim().length > 0);
    assert.doesNotMatch(str, /\b(TODO|FIXME|TBD|placeholder|lorem|ipsum)\b/i);
  }
});

test("ui-copy: 模板格式化边界值与 5 项高危确认规范校验", () => {
  assert.equal(formatUploadProgress(-5), "正在流式上传（0%）");
  assert.equal(formatUploadProgress(0), "正在流式上传（0%）");
  assert.equal(formatUploadProgress(53.6), "正在流式上传（54%）");
  assert.equal(formatUploadProgress(120), "正在流式上传（100%）");
  assert.equal(formatUploadProgress(Number.NaN), "正在流式上传（0%）");

  assert.equal(formatThinkingDuration(0), "已思考 0 秒");
  assert.equal(formatThinkingDuration(-3), "已思考 0 秒");
  assert.equal(formatThinkingDuration(4.2), "已思考 4.2 秒");
  assert.equal(formatThinkingDuration(5.0), "已思考 5 秒");

  assert.equal(formatDraftCounter(2, 3), "查看其他草稿（2/3）");
  assert.equal(formatDraftCounter(9, 3), "查看其他草稿（3/3）");
  assert.equal(formatDraftCounter(0, 0), "查看其他草稿（1/1）");

  assert.equal(formatCitationsCount(0), "引用来源（0）");
  assert.equal(formatCitationsCount(4), "引用来源（4）");
  assert.equal(formatQueueWaiting(3), "当前使用人数较多，正在排队处理（前方还有 3 位），可随时取消");
  assert.equal(formatProxyLatency(48.4), "连通正常（延迟 48 毫秒）");
  assert.equal(formatCopy("测试 {a}-{b}", { a: "甲" }), "测试 甲-");

  for (const key of HIGH_RISK_ACTION_KEYS) {
    const spec = getHighRiskConfirmSpec(key);
    assert.equal(spec.actionKey, key);
    assert.equal(spec.confirmText, "确认");
    assert.equal(spec.cancelText, "取消");
    assert.equal(spec.danger, true);
    assert.ok(spec.message.startsWith("确认"));
  }
  assert.throws(() => getHighRiskConfirmSpec("unknownAction"), RangeError);
});

// =========================================================================
// 2. 防串台状态机、三态主题与互斥面板 (app-store.js)
// =========================================================================
test("app-store: 防串台三元组 isActiveStreamValid 严格拦截 userId/cid/requestId 失配", () => {
  const store = createAppStore();
  store.setUser({ id: "user-A", username: "alice", role: "user" });
  store.setActiveConversation("cid-1");

  const s1 = store.beginStream({ userId: "user-A", cid: "cid-1", requestId: "req-1" });
  assert.equal(s1.active, true);
  assert.equal(store.isActiveStreamValid("user-A", "cid-1", "req-1"), true);

  // 失配场景：不同 userId、不同 cid、不同 requestId
  assert.equal(store.isActiveStreamValid("user-B", "cid-1", "req-1"), false);
  assert.equal(store.isActiveStreamValid("user-A", "cid-2", "req-1"), false);
  assert.equal(store.isActiveStreamValid("user-A", "cid-1", "req-2"), false);
  assert.equal(store.guardStreamEvent({ userId: "user-A", cid: "cid-1", requestId: "req-1" }), true);
  assert.equal(store.guardStreamEvent({ userId: "user-A", cid: "cid-1", requestId: "req-old" }), false);

  // 连点发送：新流 req-2 覆盖 req-1，旧 req-1 立刻失效且旧 finally 不得误杀 req-2
  store.beginStream({ userId: "user-A", cid: "cid-1", requestId: "req-2" });
  assert.equal(store.isActiveStreamValid("user-A", "cid-1", "req-1"), false);
  assert.equal(store.isActiveStreamValid("user-A", "cid-1", "req-2"), true);
  store.endStream("req-1");
  assert.equal(store.isActiveStreamValid("user-A", "cid-1", "req-2"), true);

  // 连切会话：切至 cid-2 后，cid-1 的旧事件全部静默丢弃
  store.setActiveConversation("cid-2");
  assert.equal(store.isActiveStreamValid("user-A", "cid-1", "req-2"), false);
  assert.equal(store.isActiveStreamValid("user-A", "cid-2", "req-2"), false);

  // 新建对话空 cid -> 原子绑定新 cid 后拒绝其他 cid
  store.startNewConversation();
  store.beginStream({ userId: "user-A", cid: "", requestId: "req-new" });
  assert.equal(store.isActiveStreamValid("user-A", "", "req-new"), true);
  assert.equal(store.adoptActiveStreamCid("user-A", "cid-minted", "req-new"), true);
  assert.equal(store.getState().cid, "cid-minted");
  assert.equal(store.isActiveStreamValid("user-A", "cid-minted", "req-new"), true);
  assert.equal(store.isActiveStreamValid("user-A", "cid-other", "req-new"), false);

  // 排队态同样受三元组保护
  assert.equal(
    store.setQueueState({ userId: "user-A", cid: "cid-other", requestId: "req-new", aheadCount: 2 }),
    false,
  );
  assert.equal(
    store.setQueueState({ userId: "user-A", cid: "cid-minted", requestId: "req-new", aheadCount: 2 }),
    true,
  );
  assert.equal(store.getState().queueState.aheadCount, 2);

  store.destroy();
});

test("app-store: 画布面板开关、切离路由自动收起及三态主题同步", () => {
  const mockEnv = createMockDocumentAndWindow({ systemDark: false });
  const themeStorage = createMockStorage();
  const canvasClosedEvents = [];

  const store = createAppStore({
    doc: mockEnv.doc,
    win: mockEnv.win,
    themeStorage,
    onBeforeCloseCanvas: (ev) => canvasClosedEvents.push(ev),
  });

  store.setActiveConversation("cid-panel");

  // 1) 打开画布 -> 关闭触发暂存钩子
  store.openCanvasPanel({ canvasId: "cv-1", title: "Demo", content: "v1", upstreamContent: "v0" });
  assert.equal(store.getState().activePanel, PANEL_MODES.CANVAS);
  assert.equal(store.getState().canvasState.open, true);
  store.closeCanvasPanel({ reason: "user" });
  assert.equal(store.getState().canvasState.open, false);
  assert.equal(store.getState().activePanel, PANEL_MODES.NONE);
  assert.equal(canvasClosedEvents.length, 1);
  assert.equal(canvasClosedEvents[0].reason, "user");

  // 2) 再次打开画布 -> 切离 chat 路由到 images 自动收起
  store.openCanvasPanel({ canvasId: "cv-2", title: "Demo 2", content: "x" });
  store.setView("images");
  assert.equal(store.getState().view, "images");
  assert.equal(store.getState().canvasState.open, false);
  assert.equal(canvasClosedEvents.length, 2);
  assert.equal(canvasClosedEvents[1].reason, "route_change");

  // 3) 三态主题（light / dark / system）+ matchMedia 动态联动
  assert.deepEqual(THEME_MODES, ["light", "dark", "system"]);
  store.setThemeMode("dark");
  assert.equal(themeStorage.getItem(THEME_STORAGE_KEY), "dark");
  assert.equal(mockEnv.classes.has("dark"), true);
  assert.equal(mockEnv.metaAttrs.get("content"), "#131314");

  store.setThemeMode("light");
  assert.equal(mockEnv.classes.has("dark"), false);
  assert.equal(mockEnv.metaAttrs.get("content"), "#ffffff");

  store.setThemeMode("system");
  assert.equal(store.getState().resolvedTheme, "light");
  mockEnv.mediaQueryList.setMatches(true);
  assert.equal(store.getState().resolvedTheme, "dark");
  assert.equal(mockEnv.classes.has("dark"), true);
  assert.equal(mockEnv.metaAttrs.get("content"), "#131314");

  assert.equal(normalizeThinkingLevel("low"), "fast");
  assert.equal(normalizeThinkingLevel("high"), "deep");
  assert.equal(normalizeThinkingLevel("unknown"), "balanced");

  store.destroy();
});

// =========================================================================
// 3. 免拦自动草稿暂存与临时对话隔离 (draft-store.js)
// =========================================================================
test("draft-store: 按 cid 隔离存取、消毒剥离文件正文、一键放弃画布及临时对话零落存", () => {
  const storage = createMockStorage();
  const store = createDraftStore({ storage });

  // 按 cid-1 / cid-2 / 新对话隔离存取
  store.saveInputText("cid-1", "草稿正文一");
  store.saveAttachments("cid-1", [
    {
      uploadId: "upl_1234",
      uploadPath: "/upload/abc",
      name: "说明.pdf",
      mimeType: "application/pdf",
      size: 2048,
      status: "uploaded",
      // 模拟误传敏感/文件正文载荷，必须被白名单彻底剥离
      base64: "JVBERi0xLjQK...",
      dataUrl: "data:application/pdf;base64,AAA",
      file: { raw: true },
    },
  ]);
  store.saveCanvasDraft("cid-1", {
    canvasId: "cv-10",
    title: "报告",
    language: "markdown",
    kind: "document",
    content: "本地修改版",
    upstreamContent: "上游原版",
  });

  store.saveInputText("cid-2", "草稿正文二");
  store.saveInputText("", "新对话草稿");

  const d1 = store.loadDraft("cid-1");
  assert.equal(d1.text, "草稿正文一");
  assert.equal(d1.attachments.length, 1);
  assert.equal(d1.attachments[0].uploadId, "upl_1234");
  assert.equal("base64" in d1.attachments[0], false);
  assert.equal("dataUrl" in d1.attachments[0], false);
  assert.equal("file" in d1.attachments[0], false);
  assert.equal(store.hasUnsyncedCanvasEdit("cid-1", "cv-10"), true);
  assert.equal(store.loadDraft("cid-2").text, "草稿正文二");
  assert.equal(store.loadDraft("").text, "新对话草稿");

  // 一键放弃画布修改仅清除 canvasEdits，完整保留未发送输入正文与附件胶囊
  const disc = store.discardCanvasDraft("cid-1", "cv-10");
  assert.equal(disc.discarded, true);
  assert.equal(store.hasUnsyncedCanvasEdit("cid-1"), false);
  const d1After = store.loadDraft("cid-1");
  assert.equal(d1After.text, "草稿正文一");
  assert.equal(d1After.attachments.length, 1);

  // 新对话草稿迁移至正式 cid
  const migrated = store.migrateNewDraftToCid("cid-new-1");
  assert.equal(migrated.text, "新对话草稿");
  assert.equal(store.loadDraft("").text, "");

  // 清空所有内容后自动删除存储键
  store.saveInputText("cid-2", "");
  assert.equal(storage.getItem(store.getStorageKey("cid-2")), null);

  // 临时对话（flag 与 temp_* 前缀）绝对不落存
  assert.equal(isTemporaryChatId("temp_abc123"), true);
  store.markTemporary("custom-ephemeral");
  const tempRes1 = store.saveInputText("temp_abc123", "绝不落盘");
  const tempRes2 = store.saveDraft("cid-flag", { text: "无痕草稿" }, { isTemporary: true });
  const tempRes3 = store.saveCanvasDraft("custom-ephemeral", {
    canvasId: "cv-temp",
    content: "changed",
    upstreamContent: "orig",
  });
  assert.equal(tempRes1.skippedTemporary, true);
  assert.equal(tempRes2.skippedTemporary, true);
  assert.equal(tempRes3.skippedTemporary, true);
  assert.equal(storage.getItem(store.getStorageKey("temp_abc123")), null);
  assert.equal(storage.getItem(store.getStorageKey("cid-flag")), null);
  assert.equal(storage.getItem(store.getStorageKey("custom-ephemeral")), null);
  assert.deepEqual(store.loadDraft("temp_abc123"), createEmptyDraft("temp_abc123"));

  store.clearTemporaryDraft("temp_abc123");
  assert.ok(store.getStorageKey("cid-1").startsWith(DRAFT_STORAGE_PREFIX));

  // sessionStorage 写入配额满异常时平滑降级至内存存储不崩溃
  const throwingStorage = {
    get length() { return 0; },
    key() { return null; },
    getItem() { throw new Error("SecurityError"); },
    setItem() { throw new Error("QuotaExceededError"); },
    removeItem() { throw new Error("SecurityError"); },
  };
  const fallbackStore = createDraftStore({ storage: throwingStorage });
  const fbSave = fallbackStore.saveInputText("cid-fb", "隐私模式草稿");
  assert.equal(fbSave.saved, true);
  assert.equal(fallbackStore.loadDraft("cid-fb").text, "隐私模式草稿");
});

// =========================================================================
// 4. 唯一全局浮层栈、LIFO Esc 逐级收起与内置确认器 (overlay-manager.js)
// =========================================================================
test("overlay-manager: 5 层嵌套按最内层优先 LIFO 逐级收起、防穿透遮罩与高危确认取消零副作用", async () => {
  const mockEnv = createMockDocumentAndWindow();
  const mgr = createOverlayManager({ doc: mockEnv.doc, win: mockEnv.win, autoAttach: true });

  // 确认仅注册唯一全局监听
  assert.equal(mgr.isAttached(), true);
  mgr.attachGlobalListeners();
  assert.equal(mockEnv.winListeners.get("keydown").size, 1);
  assert.equal(mockEnv.docListeners.get("click").size, 1);

  assert.equal(OVERLAY_PRIORITIES.confirm > OVERLAY_PRIORITIES.lightbox, true);
  assert.equal(OVERLAY_PRIORITIES.lightbox > OVERLAY_PRIORITIES.popover, true);
  assert.equal(OVERLAY_PRIORITIES.popover > OVERLAY_PRIORITIES.modal, true);
  assert.equal(OVERLAY_PRIORITIES.modal > OVERLAY_PRIORITIES.drawer, true);

  // 故意乱序注册 5 层，检验严格按 confirm -> lightbox -> popover -> modal -> drawer 逐级关闭
  const closedOrder = [];
  let taskLeaseReleased = 0;

  const modalId = mgr.register({
    id: "ov-modal",
    type: OVERLAY_TYPES.MODAL,
    onClose: () => closedOrder.push("modal"),
  });
  const drawerId = mgr.register({
    id: "ov-drawer-task",
    type: OVERLAY_TYPES.DRAWER,
    onClose: () => {
      taskLeaseReleased += 1;
      closedOrder.push("drawer");
    },
  });
  const popoverId = mgr.register({
    id: "ov-popover",
    type: OVERLAY_TYPES.POPOVER,
    onClose: () => closedOrder.push("popover"),
  });
  const lightboxId = mgr.register({
    id: "ov-lightbox",
    type: OVERLAY_TYPES.LIGHTBOX,
    onClose: () => closedOrder.push("lightbox"),
  });

  let sideEffectCount = 0;
  const confirmPromise = mgr.confirmHighRiskAction("deleteConversation");

  assert.equal(mgr.size(), 5);
  assert.equal(mgr.getTop().type, OVERLAY_TYPES.CONFIRM);

  // 试图点击下层 modal 遮罩：必须被防穿透拦截（不能误关底层）
  assert.equal(await mgr.handleBackdropClick(modalId), false);
  assert.equal(mgr.size(), 5);

  // 连续 5 次 Escape 逐级收起
  for (let i = 0; i < 5; i += 1) {
    let prevented = false;
    const closed = await mgr.handleKeydown({
      key: "Escape",
      defaultPrevented: false,
      isComposing: false,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => {},
    });
    assert.equal(closed, true);
    assert.equal(prevented, true);
  }

  const confirmed = await confirmPromise;
  if (confirmed) sideEffectCount += 1;

  assert.equal(confirmed, false);
  assert.equal(sideEffectCount, 0);
  assert.deepEqual(closedOrder, ["lightbox", "popover", "modal", "drawer"]);
  assert.equal(taskLeaseReleased, 1);
  assert.equal(mgr.size(), 0);

  // 栈空再按 Esc 零副作用，绝不误关主会话
  assert.equal(await mgr.handleKeydown({ key: "Escape" }), false);

  // 验证全部 6 项高危确认取消零副作用 & 确认返回 true
  for (const key of HIGH_RISK_ACTION_KEYS) {
    let writeExecuted = 0;
    const pCancel = mgr.confirmHighRiskAction(key);
    assert.equal(mgr.resolveActiveConfirm(false), true);
    if (await pCancel) writeExecuted += 1;
    assert.equal(writeExecuted, 0);

    const pAccept = mgr.confirmHighRiskAction(key);
    assert.equal(mgr.resolveActiveConfirm(true), true);
    assert.equal(await pAccept, true);
  }

  // 验证 toast 提示
  const t = mgr.toast(UI_COPY.confirmToast.saved, { durationMs: 60000 });
  assert.equal(mgr.getActiveToasts().length, 1);
  assert.equal(mgr.getActiveToasts()[0].message, "已保存");
  t.dismiss();
  assert.equal(mgr.getActiveToasts().length, 0);

  // 防止未使用的变量警告并确保卸载干净
  assert.ok(drawerId && popoverId && lightboxId);
  mgr.destroy();
  assert.equal(mgr.isAttached(), false);
  assert.equal(mockEnv.winListeners.get("keydown").size, 0);
});

// =========================================================================
// 5. 纯流式 API 客户端 (api-client.js)
// =========================================================================
test("api-client: 变更型 POST SSE 绝对禁止自动重放写请求且保留已收内容", async () => {
  const mutatingInvocations = [
    (client, opts) => client.streamChat({ cid: "c1", requestId: "r1", prompt: "hi" }, opts),
    (client, opts) => client.editTurn("c1", 0, { requestId: "r2", prompt: "edited" }, opts),
    (client, opts) => client.regenerateTurn("c1", 1, { requestId: "r3" }, opts),
    (client, opts) => client.modifyTurn("c1", 1, { requestId: "r4", style: "shorter" }, opts),
    (client, opts) => client.syncCanvas("c1", { canvasId: "cv1", content: "new" }, opts),
    (client, opts) => client.approveResearchPlan("c1", { requestId: "r6", action: "start" }, opts),
    (client, opts) => client.confirmTurnAction("c1", 1, { requestId: "r7", decision: "allow" }, opts),
    (client, opts) => client.generateStudioImage({ prompt: "sunset" }, opts),
  ];

  for (const invoke of mutatingInvocations) {
    let fetchCalls = 0;
    let receivedDeltas = [];
    let errorCalled = 0;

    const client = createApiClient({
      fetchImpl: async (_url, init) => {
        fetchCalls += 1;
        assert.equal(init.method, "POST");
        assert.equal(init.credentials, "include");
        return new Response(
          makeSseStream(
            ['event: delta\ndata: {"userId":"u1","cid":"c1","requestId":"r1","delta":"部分内容"}\n\n'],
            { errorAfterChunks: new Error("socket reset") },
          ),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      },
      sleepImpl: async () => {},
    });

    // 即使恶意/误传 allowReconnect: true，变更型 POST SSE 也严禁重放
    const stream = invoke(client, {
      allowReconnect: true,
      maxReconnectAttempts: 5,
      onEvent: (frame) => {
        if (frame.event === "delta") receivedDeltas.push(frame.data.delta);
      },
      onError: () => {
        errorCalled += 1;
      },
    });
    await stream.done;

    assert.equal(fetchCalls, 1, "变更型 POST SSE 严禁自动重放写请求");
    assert.equal(stream.getAttemptCount(), 1);
    assert.equal(stream.getReconnectCount(), 0);
    assert.deepEqual(receivedDeltas, ["部分内容"]);
    assert.equal(errorCalled, 1);
  }

  // 额外校验：变更型 POST SSE 收到半截内容后服务端提前 EOF（未发 done），严禁重放且通知 onError 保留内容
  let eofFetchCalls = 0;
  let eofDeltas = [];
  let eofErrors = [];
  const eofClient = createApiClient({
    fetchImpl: async () => {
      eofFetchCalls += 1;
      return new Response(
        makeSseStream(['event: delta\ndata: {"userId":"u1","cid":"c1","requestId":"r9","delta":"半截回复"}\n\n']),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  const eofStream = eofClient.streamChat(
    { cid: "c1", requestId: "r9", prompt: "test" },
    {
      allowReconnect: true,
      onEvent: (f) => {
        if (f.event === "delta") eofDeltas.push(f.data.delta);
      },
      onError: (err, tr) => eofErrors.push({ err, tr }),
    },
  );
  await eofStream.done;
  assert.equal(eofFetchCalls, 1);
  assert.deepEqual(eofDeltas, ["半截回复"]);
  assert.equal(eofErrors.length, 1);
  assert.equal(eofErrors[0].tr.message, UI_COPY.feedback.responseTimeout);
});

test("api-client: 只读 GET SSE (login/stream) 支持瞬断自动重连提示与 abort 停连", async () => {
  let resumeCalls = 0;
  const notices = [];
  const frames = [];

  const client = createApiClient({
    fetchImpl: async (url, init) => {
      assert.equal(init.method, "GET");
      resumeCalls += 1;
      if (resumeCalls === 1) {
        return new Response(
          makeSseStream(['event: frame\ndata: {"seq":1}\n\n'], {
            errorAfterChunks: new Error("transient drop"),
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      assert.match(url, /\/stream$/);
      return new Response(
        makeSseStream(['event: frame\ndata: {"seq":2}\n\nevent: done\ndata: {"ok":true}\n\n']),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    },
    sleepImpl: async () => {},
  });

  const resumeStream = client.openSlotLoginStream("slot-1", {
    onEvent: (f) => frames.push(f),
    onReconnectNotice: (attempt, msg) => notices.push({ attempt, msg }),
  });
  await resumeStream.done;

  assert.equal(resumeCalls, 2);
  assert.equal(resumeStream.getReconnectCount(), 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].msg, UI_COPY.feedback.reconnecting);
  assert.equal(frames.length, 3);

  // 验证只读 login/stream 与 appStore.isActiveStreamValid 联动丢弃串台事件
  let loginCalls = 0;
  const loginClient = createApiClient({
    fetchImpl: async () => {
      loginCalls += 1;
      return new Response(
        makeSseStream([
          'event: delta\ndata: {"userId":"u1","cid":"cid-A","requestId":"req-A","delta":"正确"}\n\n',
          'event: delta\ndata: {"userId":"u1","cid":"cid-B","requestId":"req-B","delta":"串台"}\n\n',
          'event: done\ndata: {"userId":"u1","cid":"cid-A","requestId":"req-A"}\n\n',
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  const store = createAppStore();
  store.setUser({ id: "u1", role: "user" });
  store.setActiveConversation("cid-A");
  store.beginStream({ userId: "u1", cid: "cid-A", requestId: "req-A" });

  const accepted = [];
  const loginStream = loginClient.openSlotLoginStream("slot-1", {
    validateEvent: (data) => store.guardStreamEvent(data),
    onEvent: (f) => accepted.push(f),
  });
  await loginStream.done;
  assert.equal(loginCalls, 1);
  assert.equal(accepted.length, 2);
  assert.equal(accepted[0].data.delta, "正确");
  store.destroy();

  // 验证 GET SSE 在重连等待期调用 abort() 立即停止且不再发起后续 fetch
  let abortTestCalls = 0;
  let streamHandle = null;
  const abortClient = createApiClient({
    fetchImpl: async () => {
      abortTestCalls += 1;
      throw new Error("network down");
    },
    sleepImpl: (_ms, sig) =>
      new Promise((resolve, reject) => {
        // 触发重连等待时立即中止流
        streamHandle.abort("USER_CLOSED_PANEL");
        if (sig?.aborted) {
          const e = new Error("Aborted");
          e.name = "AbortError";
          reject(e);
        } else {
          resolve();
        }
      }),
  });
  streamHandle = abortClient.openSlotLoginStream("slot-1", { maxReconnectAttempts: 5 });
  await streamHandle.done;
  assert.equal(abortTestCalls, 1);
});

test("api-client: 流式二进制上传真实进度、取消调用 DELETE 及 2 GiB 上限守卫", async () => {
  const capturedCalls = [];
  const payloadBytes = new Uint8Array(128 * 1024);
  payloadBytes.fill(65);

  const client = createApiClient({
    fetchImpl: async (url, init) => {
      const call = { url, method: init.method, headers: init.headers };
      capturedCalls.push(call);
      if (init.method === "POST" && url === "/api/gemini/upload/stream") {
        // 消费二进制流验证无 base64 转换
        const buf = await new Response(init.body).arrayBuffer();
        call.byteLength = buf.byteLength;
        return new Response(
          JSON.stringify({
            ok: true,
            uploadId: init.headers["X-Upload-Id"],
            uploadPath: "/upload/resumable/xyz",
            name: decodeURIComponent(init.headers["X-File-Name"]),
            mimeType: init.headers["X-File-Mime"],
            size: buf.byteLength,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (init.method === "DELETE" && url.startsWith("/api/gemini/upload/")) {
        return new Response(JSON.stringify({ ok: true, cancelled: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected ${init.method} ${url}`);
    },
  });

  const progressEvents = [];
  const task = client.uploadFileStream(payloadBytes, {
    filename: "中文 报告.pdf",
    mimeType: "application/pdf",
    onProgress: (p) => progressEvents.push(p),
  });

  const result = await task.promise;
  assert.equal(result.ok, true);
  assert.equal(result.uploadPath, "/upload/resumable/xyz");
  assert.equal(capturedCalls[0].headers["Content-Type"], "application/octet-stream");
  assert.equal(capturedCalls[0].headers["X-File-Name"], encodeURIComponent("中文 报告.pdf"));
  assert.equal(capturedCalls[0].headers["X-File-Mime"], "application/pdf");
  assert.equal(capturedCalls[0].headers["X-File-Size"], String(payloadBytes.byteLength));
  assert.equal(capturedCalls[0].byteLength, payloadBytes.byteLength);
  assert.ok(progressEvents.some((p) => p.percent > 0 && p.percent < 100));
  assert.equal(progressEvents[progressEvents.length - 1].percent, 100);

  // 取消流式上传必须触发 DELETE /api/gemini/upload/:uploadId
  let deleteUrl = "";
  const cancelClient = createApiClient({
    fetchImpl: async (url, init) => {
      if (init.method === "DELETE") {
        deleteUrl = url;
        return new Response(JSON.stringify({ ok: true, cancelled: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          const e = new Error("Aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    },
  });

  const cancelTask = cancelClient.uploadFileStream(new Uint8Array(1024), {
    uploadId: "upl_cancel_01",
    filename: "big.bin",
    mimeType: "application/octet-stream",
  });
  await cancelTask.cancel();
  await assert.rejects(cancelTask.promise, (err) => err instanceof ApiError && err.cancelled === true);
  assert.equal(deleteUrl, "/api/gemini/upload/upl_cancel_01");

  // 超过 2 GiB 上限立即前置拒绝且不发网络请求
  let oversizeFetched = false;
  const oversizeClient = createApiClient({
    fetchImpl: async () => {
      oversizeFetched = true;
      return new Response("ok");
    },
  });
  const overTask = oversizeClient.uploadFileStream(
    { size: MAX_UPLOAD_BYTES + 1, name: "huge.iso", type: "application/octet-stream" },
  );
  await assert.rejects(overTask.promise, (err) => err instanceof ApiError && err.code === "UNSUPPORTED_FILE");
  assert.equal(oversizeFetched, false);

  // 浏览器 XHR 原始二进制上传路径：验证真实 onprogress 进度百分比与请求头
  const xhrCapturedHeaders = {};
  const xhrProgress = [];
  const xhrClient = createApiClient({
    xhrFactory: () => {
      const xhr = {
        method: "",
        url: "",
        withCredentials: false,
        status: 200,
        responseText: "",
        upload: {},
        open(m, u) { this.method = m; this.url = u; },
        setRequestHeader(k, v) { xhrCapturedHeaders[k] = v; },
        abort() { this.onabort?.(); },
        send(body) {
          this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
          this.upload.onprogress?.({ lengthComputable: true, loaded: 100, total: 100 });
          this.responseText = JSON.stringify({
            ok: true,
            uploadId: xhrCapturedHeaders["X-Upload-Id"],
            uploadPath: "/upload/xhr/ok",
            name: "demo.png",
            mimeType: "image/png",
            size: body.byteLength,
          });
          this.onload?.();
        },
      };
      return xhr;
    },
  });
  const xhrTask = xhrClient.uploadFileStream(new Uint8Array(100), {
    filename: "demo.png",
    mimeType: "image/png",
    onProgress: (p) => xhrProgress.push(p.percent),
  });
  const xhrRes = await xhrTask.promise;
  assert.equal(xhrRes.uploadPath, "/upload/xhr/ok");
  assert.equal(xhrCapturedHeaders["Content-Type"], "application/octet-stream");
  assert.equal(xhrCapturedHeaders["X-File-Size"], "100");
  assert.ok(xhrProgress.includes(50));
  assert.equal(xhrProgress[xhrProgress.length - 1], 100);
});

test("api-client: 媒体 410 单次无感续签、并发合流及二次仍 410 防死循环终止", async () => {
  // 场景 A: 410 触发 refresh 一次，并发 2 个请求同 mediaId 合流仅调用 1 次 refresh 并成功
  let refreshCount = 0;
  let mediaFetches = 0;
  const refreshingNotices = [];

  const clientOk = createApiClient({
    fetchImpl: async (url, init) => {
      if (url === "/api/gemini/media/refresh" && init.method === "POST") {
        refreshCount += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            items: { "m-1": { mediaId: "m-1", streamUrl: "/api/gemini/media/tok-fresh" } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      mediaFetches += 1;
      if (url === "/api/gemini/media/tok-expired") {
        return new Response(
          JSON.stringify({ ok: false, code: "MEDIA_TOKEN_EXPIRED", error: "expired" }),
          { status: 410, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/gemini/media/tok-fresh") {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
    onMediaRefreshing: (ev) => refreshingNotices.push(ev),
  });

  const [r1, r2] = await Promise.all([
    clientOk.fetchMediaWithRecovery({ url: "/api/gemini/media/tok-expired", cid: "c1", mediaId: "m-1" }),
    clientOk.fetchMediaWithRecovery({ url: "/api/gemini/media/tok-expired", cid: "c1", mediaId: "m-1" }),
  ]);
  assert.equal(r1.refreshed, true);
  assert.equal(r2.refreshed, true);
  assert.equal(r1.url, "/api/gemini/media/tok-fresh");
  assert.equal(refreshCount, 1, "并发同 mediaId 过期必须合流为 1 次续签请求");
  assert.equal(mediaFetches, 4); // 2 次初次 410 + 2 次新令牌重试
  assert.equal(refreshingNotices[0].message, UI_COPY.feedback.mediaRefreshing);

  // 场景 B: 续签后二次仍返回 410 -> 严格止步（最多重试 1 次防死循环），抛温和重试提示
  let loopRefreshCalls = 0;
  let loopMediaCalls = 0;
  const clientLoop = createApiClient({
    fetchImpl: async (url) => {
      if (url === "/api/gemini/media/refresh") {
        loopRefreshCalls += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            items: [{ mediaId: "m-loop", streamUrl: "/api/gemini/media/tok-still-expired" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      loopMediaCalls += 1;
      return new Response(
        JSON.stringify({ ok: false, code: "MEDIA_TOKEN_EXPIRED", error: "still expired" }),
        { status: 410, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  await assert.rejects(
    clientLoop.fetchMediaWithRecovery({ url: "/api/gemini/media/tok-1", cid: "c1", mediaId: "m-loop" }),
    (err) => err instanceof ApiError && err.userMessage === UI_COPY.feedback.mediaLoadFailed,
  );
  assert.equal(loopRefreshCalls, 1);
  assert.equal(loopMediaCalls, 2);

  // resolveRefreshedMediaUrl attemptedCount >= 1 直接硬拦截
  const exhausted = await clientLoop.resolveRefreshedMediaUrl({
    cid: "c1",
    mediaId: "m-loop",
    attemptedCount: 1,
  });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.retryExhausted, true);
  assert.equal(loopRefreshCalls, 1);

  assert.equal(buildMediaDownloadUrl("/api/gemini/media/tok-1"), "/api/gemini/media/tok-1?download=1");
});

test("api-client: 8 枚举错误码分级脱敏映射、凭据清洗与拒绝明文写密钥", async () => {
  assert.equal(API_ERROR_CODES.length, 8);

  const sensitiveRaw =
    "socks5h://127.0.0.1:10808 ECONNREFUSED PROXY_10808_ERROR Bearer secretTok123 g_session=abc999 cfat_ABCdef123456 " +
    "a".repeat(64);

  for (const code of API_ERROR_CODES) {
    const userView = translateError({ code, status: 502, message: sensitiveRaw }, { role: "user" });
    assert.equal(userView.isAdminDetailVisible, false);
    assert.equal(userView.detail, "");
    assert.doesNotMatch(userView.message, /10808|socks5|PROXY_10808_ERROR|Bearer|g_session|cfat_|ECONNREFUSED/i);

    const adminView = translateError({ code, status: 502, message: sensitiveRaw }, { role: "admin" });
    assert.equal(adminView.isAdminDetailVisible, true);
    assert.ok(adminView.detail.includes(`[${code}`));
    assert.doesNotMatch(adminView.detail, /secretTok123|abc999|cfat_ABCdef123456/);
    assert.equal(adminView.detail.includes("a".repeat(64)), false);
  }

  // 验证普通用户与管理员对 PROXY_10808_ERROR 的精确区分文案
  assert.equal(
    translateError({ code: "PROXY_10808_ERROR" }, { role: "user" }).message,
    "服务通道暂时不可用，请稍后重试",
  );
  assert.equal(
    translateError({ code: "PROXY_10808_ERROR" }, { role: "admin" }).message,
    "本机 10808 中转通道连接异常，请管理员检查代理服务",
  );

  // 验证 redactDiagnosticText 与 normalizeErrorCode
  const redacted = redactDiagnosticText("Cookie: g_session=secret123; Authorization: Bearer mytok");
  assert.doesNotMatch(redacted, /secret123|mytok/);
  assert.equal(normalizeErrorCode({ status: 410 }), "MEDIA_TOKEN_EXPIRED");
  assert.equal(normalizeErrorCode({ status: 504 }), "UPSTREAM_TIMEOUT");

  // 验证 updateAdminRelayConfig 前置拒绝明文写密钥，不发任何请求
  let relayFetchCalled = false;
  let beaconCalledUrl = "";
  const client = createApiClient({
    fetchImpl: async () => {
      relayFetchCalled = true;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    sendBeaconImpl: (url) => {
      beaconCalledUrl = url;
      return true;
    },
  });

  await assert.rejects(
    client.updateAdminRelayConfig({ relay_secret: "plaintext-secret" }),
    (err) => err instanceof ApiError && err.code === "FORBIDDEN",
  );
  await assert.rejects(
    client.updateAdminRelayConfig({ relaySecret: "plaintext-secret" }),
    (err) => err instanceof ApiError && err.code === "FORBIDDEN",
  );
  assert.equal(relayFetchCalled, false);

  // 验证 stopSlotLogin({ useBeacon: true }) 走 sendBeacon
  const beaconRes = await client.stopSlotLogin("slot-1", { useBeacon: true });
  assert.equal(beaconRes.ok, true);
  assert.equal(beaconRes.beacon, true);
  assert.equal(beaconCalledUrl, "/api/admin/slots/slot-1/login/stop");

  // 验证非法枚举校验 & SseStreamParser 跨 chunk 多行解析
  assert.throws(() => client.modifyTurn("c1", 0, { style: "invalid" }), ApiError);
  assert.throws(() => client.submitFeedback("c1", 0, { rating: "invalid" }), ApiError);
  assert.throws(() => client.shareConversation("c1", { mode: "invalid" }), ApiError);
  assert.throws(() => client.approveResearchPlan("c1", { action: "invalid" }), ApiError);
  assert.equal(VALID_MODIFY_STYLES.length, 5);
  assert.equal(VALID_FEEDBACK_RATINGS.length, 3);
  assert.equal(VALID_SHARE_MODES.length, 2);
  assert.equal(VALID_RESEARCH_ACTIONS.length, 3);
  assert.match(generateUploadId(), /^[a-zA-Z0-9._-]{4,128}$/);
  assert.match(generateRequestId(), /^req_/);

  const parser = new SseStreamParser();
  const enc = new TextEncoder();
  const fullBytes = enc.encode('event: delta\ndata: {"text":"你好世界"}\n\n');
  const part1 = parser.push(fullBytes.subarray(0, 22));
  const part2 = parser.push(fullBytes.subarray(22));
  const merged = [...part1, ...part2, ...parser.flush()];
  assert.equal(merged.length, 1);
  assert.equal(merged[0].event, "delta");
  assert.equal(merged[0].data.text, "你好世界");
});

// =========================================================================
// 6. 静态合规门禁扫描
// =========================================================================
test("static-compliance: 零 TODO/FIXME、零 beforeunload、零原生对话框、零旧 Worker/Base64、唯一全局 Esc 监听", async () => {
  const coreFiles = [
    "ui-copy.js",
    "app-store.js",
    "draft-store.js",
    "overlay-manager.js",
    "api-client.js",
  ];

  const escapeListenerFiles = [];

  for (const filename of coreFiles) {
    const content = await fs.readFile(path.join(CORE_DIR, filename), "utf8");
    assert.doesNotMatch(content, /\b(TODO|FIXME)\b/, `${filename} 不得包含 TODO/FIXME`);
    assert.doesNotMatch(content, /beforeunload/i, `${filename} 严禁注册 beforeunload`);
    assert.doesNotMatch(content, /\b(window\.)?(alert|confirm|prompt)\s*\(/, `${filename} 严禁调用原生弹窗`);
    assert.doesNotMatch(content, /fileToBase64|inlineFiles/i, `${filename} 严禁包含 Base64 上传逻辑`);
    assert.doesNotMatch(
      content,
      /gemini-relay\.inc\.re|\/api\/relay\/upload\/init|\/api\/admin\/relay\/deploy-command/,
      `${filename} 严禁接入旧外部 Worker 或明文部署命令接口`,
    );
    if (/event\.key\s*!==?\s*["']Escape["']|addEventListener\(["']keydown["']/.test(content)) {
      escapeListenerFiles.push(filename);
    }
  }

  assert.deepEqual(
    escapeListenerFiles,
    ["overlay-manager.js"],
    "全站全局 Escape / keydown 监听必须唯一归口于 overlay-manager.js",
  );
});


test("app-store: 按站内账号在本地仅存储会话 ID (gem_owned_cids_v1:<userId>) 且多账号完全隔离", () => {
  const storageMap = new Map();
  const mockLocalStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };

  const store = createAppStore({ themeStorage: mockLocalStorage });

  // 账号 A 登录并创建对话 -> 仅会话 ID 写入 gem_owned_cids_v1:user-a，零聊天正文落盘
  store.setUser({ id: "user-a", username: "alice", role: "user" });
  store.beginStream({ userId: "user-a", cid: "", requestId: "req-new-a" });
  assert.equal(store.adoptActiveStreamCid("user-a", "e3c4614557b430d2", "req-new-a"), true);
  assert.deepEqual(store.getOwnedCids(), ["e3c4614557b430d2"]);
  assert.equal(store.hasOwnedCid("e3c4614557b430d2"), true);
  assert.equal(
    storageMap.get("gem_owned_cids_v1:user-a"),
    JSON.stringify({ v: 1, cids: ["e3c4614557b430d2"] }),
  );

  // 临时对话严禁写入本地会话 ID 存储
  store.startNewConversation({ temporary: true, tempId: "temp_secret_1" });
  store.beginStream({ userId: "user-a", cid: "", requestId: "req-temp-a" });
  store.adoptActiveStreamCid("user-a", "temp_secret_1", "req-temp-a");
  assert.deepEqual(store.getOwnedCids(), ["e3c4614557b430d2"]);

  // 切换到绑定同一谷歌槽位的站内账号 B -> 完全看不到账号 A 的会话 ID
  store.setUser({ id: "user-a2", username: "alice2", role: "user" });
  assert.deepEqual(store.getOwnedCids(), []);
  assert.equal(store.hasOwnedCid("e3c4614557b430d2"), false);

  store.syncOwnedCids(["f9b8123400112233"]);
  assert.deepEqual(store.getOwnedCids(), ["f9b8123400112233"]);
  assert.equal(
    storageMap.get("gem_owned_cids_v1:user-a2"),
    JSON.stringify({ v: 1, cids: ["f9b8123400112233"] }),
  );

  // 再次切回账号 A -> 完整恢复账号 A 专属会话 ID，且支持删除同步移除
  store.setUser({ id: "user-a", username: "alice", role: "user" });
  assert.deepEqual(store.getOwnedCids(), ["e3c4614557b430d2"]);
  store.removeOwnedCid("e3c4614557b430d2");
  assert.deepEqual(store.getOwnedCids(), []);
  assert.equal(storageMap.get("gem_owned_cids_v1:user-a"), JSON.stringify({ v: 1, cids: [] }));

  store.destroy();
});

test("Group1-#4 draft-store: QuotaExceededError falls back per-key without hiding other drafts or resurrecting deleted drafts on reload", () => {
  const backing = new Map();
  let quotaFull = false;
  const mockStorage = {
    get length() {
      return backing.size;
    },
    key(i) {
      return Array.from(backing.keys())[i] ?? null;
    },
    getItem(k) {
      return backing.has(k) ? backing.get(k) : null;
    },
    setItem(k, v) {
      if (quotaFull) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      backing.set(String(k), String(v));
    },
    removeItem(k) {
      backing.delete(String(k));
    },
  };

  const drafts = createDraftStore({ storage: mockStorage });

  // 1. Save draft A cleanly to primary storage
  drafts.saveDraft("conv_a", { text: "Draft A important content" });
  assert.equal(drafts.loadDraft("conv_a").text, "Draft A important content");

  // 2. Simulate QuotaExceededError when writing draft B
  quotaFull = true;
  const saveB = drafts.saveDraft("conv_b", { text: "Draft B overflow content" });
  assert.equal(saveB.saved, true);

  // 3. Same tab MUST still read BOTH A (from primary) and B (from per-key fallback)!
  assert.equal(drafts.loadDraft("conv_a").text, "Draft A important content");
  assert.equal(drafts.loadDraft("conv_b").text, "Draft B overflow content");

  // 4. Overwriting A while quota full updates A cleanly in fallback and does not return stale A
  drafts.saveDraft("conv_a", { text: "Draft A updated while full" });
  assert.equal(drafts.loadDraft("conv_a").text, "Draft A updated while full");

  // 5. Deleting A while quota full MUST also remove A from primary storage so A never resurrects after reload!
  drafts.discardDraft("conv_a");
  assert.equal(drafts.loadDraft("conv_a").text, "");
  assert.equal(backing.has(drafts.getStorageKey("conv_a")), false, "deleted A must be removed from primary storage");

  // 5b. Even if primary removeItem transiently throws, tombstone hides key and flushes once primary recovers
  let blockRemove = true;
  backing.set(drafts.getStorageKey("conv_c"), JSON.stringify({ v: 1, cid: "conv_c", text: "Draft C", attachments: [], canvasEdits: {}, updatedAt: Date.now() }));
  const origRemove = mockStorage.removeItem;
  mockStorage.removeItem = (k) => {
    if (blockRemove) throw new Error("Storage temporarily locked");
    origRemove(k);
  };
  drafts.discardDraft("conv_c");
  assert.equal(drafts.loadDraft("conv_c").text, "", "tombstone must hide conv_c immediately even when removeItem throws");
  blockRemove = false;
  mockStorage.removeItem = origRemove;

  // 6. Quota recovers -> saving B persists B to primary storage and flushes pending tombstones
  quotaFull = false;
  drafts.saveDraft("conv_b", { text: "Draft B persisted after recovery" });
  assert.equal(backing.has(drafts.getStorageKey("conv_b")), true);
  assert.equal(backing.has(drafts.getStorageKey("conv_c")), false, "pending tombstone conv_c must flush to primary on recovery");

  // 7. Temporary chat is NEVER persisted to primary or fallback
  drafts.saveDraft("temp_ephemeral_1", { text: "secret temp" });
  assert.equal(drafts.loadDraft("temp_ephemeral_1").text, "");
  assert.equal(backing.has(drafts.getStorageKey("temp_ephemeral_1")), false);

  // 8. Simulated page reload with same primary storage: deleted A & C do NOT resurrect, B survives!
  const reloadedDrafts = createDraftStore({ storage: mockStorage });
  assert.equal(reloadedDrafts.loadDraft("conv_a").text, "");
  assert.equal(reloadedDrafts.loadDraft("conv_c").text, "");
  assert.equal(reloadedDrafts.loadDraft("conv_b").text, "Draft B persisted after recovery");
});
