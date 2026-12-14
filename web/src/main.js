import "katex/dist/katex.min.css";
import "highlight.js/styles/github-dark.min.css";
import "./styles.css";
import "./styles/media.css";
import "./styles/render.css";
import "./styles/canvas.css";
import "./styles/composer-task.css";
import "./styles/workspace-views.css";
import "./styles/admin.css";

import { Icons, geminiSparkleSvg } from "./icons.js";
import { UI_COPY } from "./core/ui-copy.js";
import { appStore } from "./core/app-store.js";
import { draftStore } from "./core/draft-store.js";
import { createNativeShareQueueController } from "./core/android-download-bridge.js";
import { overlayManager, OVERLAY_TYPES } from "./core/overlay-manager.js";
import { createApiClient, generateRequestId, translateError } from "./core/api-client.js";
import { registerDefaultLightbox } from "./features/media-gallery.js";
import { renderMarkdownPipeline } from "./render/markdown-katex.js";
import { createTurnRenderer } from "./render/turn-renderer.js";
import { createComposer, resolveAvailableModels } from "./features/composer.js";
import { createTaskPanel } from "./features/task-panel.js";
import { createSidebar, isDesktopAppBridgeAvailable } from "./features/sidebar.js";
import { createSecondaryViews, SECONDARY_VIEWS } from "./features/secondary-views.js";
import { createBridgeSettingsView, createRouteBadgeController, formatRouteBadgeLabel } from "./features/bridge-settings.js";
import { isRunningInsideNativeClient, openClientDownloadModal } from "./features/client-download-modal.js";

const PERSONALIZATION_VIEWS = Object.freeze(["gems", "saved-info", "extensions", "notebooks"]);
const COMPUTER_POPOVER_OVERLAY_ID = "gem-computer-action-popover";

function parseRemoteLoginHash(rawHash = "") {
  const hash = String(rawHash || "").trim();
  const match = hash.match(/^#\/?remote-login\/([^/?#]+)(?:\?(.*))?$/i);
  if (!match) return null;
  let slotId = "";
  try {
    slotId = decodeURIComponent(match[1] || "").trim();
  } catch {
    slotId = String(match[1] || "").trim();
  }
  if (!slotId) return null;
  let slotName = "";
  let nodeId = "";
  if (match[2]) {
    try {
      const qs = new URLSearchParams(match[2]);
      slotName = String(qs.get("name") || "").trim();
      nodeId = String(qs.get("nodeId") || "").trim();
    } catch {
      slotName = "";
      nodeId = "";
    }
  }
  return { slotId, slotName, nodeId };
}

function buildRemoteLoginHash(slotId, slotName = "", nodeId = "") {
  const cleanId = encodeURIComponent(String(slotId || "").trim());
  const cleanName = String(slotName || "").trim();
  const cleanNode = String(nodeId || "").trim();
  const parts = [];
  if (cleanName) parts.push(`name=${encodeURIComponent(cleanName)}`);
  if (cleanNode) parts.push(`nodeId=${encodeURIComponent(cleanNode)}`);
  return parts.length > 0 ? `#/remote-login/${cleanId}?${parts.join("&")}` : `#/remote-login/${cleanId}`;
}

// 登录页与工作台壳层词条（严格遵循 workflow_plan/ui_copy_lexicon.md 第一节）
const AUTH_COPY = Object.freeze({
  title: "登录 Gemini 工作台",
  subtitle: "媒体纯流式中转 · 普通会话文本按需本地保存以支持跨槽迁移 · 临时对话不落盘",
  username: "用户名",
  password: "密码",
  submit: "立即登录",
  submitting: "正在登录…",
  invalidCredentials: "用户名或密码错误，请重新输入",
  sessionExpired: "登录状态已失效，请重新登录",
  unauthorizedPage: "当前账号无权访问该页面",
  invalidRemoteLoginRoute: "未找到对应的远程登录槽位，已返回工作台",
  emptyFields: "请输入用户名和密码",
  slotNeedLoginHint: "当前绑定账号登录已失效，请联系管理员重新验证",
  slotNeedLoginAdminAction: "前往管理控制台",
  loadingConversation: "正在加载对话内容…",
  openTaskScreen: "Computer",
  viewRemoteBrowser: "View remote browser",
  chatGreeting: "你好，从哪里开始？",
  taskGreeting: "随时吩咐，交给我来办",
  conversationNoAccess: "当前账号无权访问该对话",
  clearGem: "取消助手",
  usingGemPrefix: "当前助手：",
  scrollToBottom: "滚动到底部",
  desktopSuggestions: Object.freeze([
    {
      icon: "scheduled",
      label: "在商品补货或动态更新时提醒我",
      prompt: "帮我设置一条提醒方案，跟踪我关注的动态或商品更新并总结要点。",
    },
    {
      icon: "notebook",
      label: "为我的岗位推荐 3 个进阶实战项目",
      prompt: "结合全栈与 AI 工程方向，为我推荐 3 个能显著提升实战能力的进阶项目。",
    },
    {
      icon: "pencil",
      label: "结合日常经历给我几个写作灵感",
      prompt: "结合日常生活与观察视角，给我 5 个有温度且切入角度新颖的写作灵感。",
    },
  ]),
  quickPrompts: Object.freeze([
    { label: "推导公式与代码", prompt: "请用数学公式和 Python 代码对比讲解快速傅里叶变换（FFT）的核心原理。" },
    { label: "深度调研方案", prompt: "帮我制定一份结构化技术方案，对比常见流式传输架构的优缺点并生成表格。" },
    { label: "交互式画布原型", prompt: "请用 Canvas 创建一个可交互的番茄钟与任务清单网页原型。" },
    { label: "创意图像构思", prompt: "帮我构思一张赛博朋克风格雨夜咖啡馆的高质感画面提示词。" },
  ]),
});

const ROUTE_VIEW_SET = new Set([
  "chat",
  ...SECONDARY_VIEWS,
  ...PERSONALIZATION_VIEWS,
  "personalization",
  "bridge",
  "admin",
]);

const VIEW_TITLE_MAP = Object.freeze({
  chat: "Gemini",
  library: UI_COPY.nav.library,
  images: UI_COPY.nav.images,
  scheduled: UI_COPY.nav.scheduled,
  "daily-brief": UI_COPY.nav.dailyBrief,
  gems: UI_COPY.nav.gems,
  "saved-info": UI_COPY.nav.savedInfo,
  extensions: UI_COPY.nav.extensions,
  notebooks: UI_COPY.nav.notebooks,
  bridge: "本地桥接与令牌",
  admin: UI_COPY.nav.adminConsole,
});

function parseAppHash(rawHash = "") {
  const hash = String(rawHash || "").trim();
  const parsedRemote = parseRemoteLoginHash(hash);
  if (parsedRemote) {
    return {
      kind: "remote-login",
      slotId: parsedRemote.slotId,
      slotName: parsedRemote.slotName || "",
      nodeId: parsedRemote.nodeId || "",
      valid: true,
    };
  }
  if (/^#\/?remote-login(?:\/|$|\?)/i.test(hash)) {
    return {
      kind: "remote-login",
      slotId: "",
      slotName: "",
      nodeId: "",
      valid: false,
    };
  }
  const clean = hash.replace(/^#\/?/, "").trim();
  if (!clean) {
    return { kind: "workspace", view: "chat", cid: "" };
  }
  const [seg0, seg1] = clean.split("/");
  let head = "";
  try {
    head = decodeURIComponent(seg0 || "").trim();
  } catch {
    head = String(seg0 || "").trim();
  }
  if (head === "chat") {
    let cid = "";
    if (seg1) {
      try {
        cid = decodeURIComponent(seg1).trim();
      } catch {
        cid = String(seg1).trim();
      }
    }
    return { kind: "workspace", view: "chat", cid };
  }
  if (head === "personalization") {
    return { kind: "workspace", view: "saved-info", cid: "" };
  }
  if (ROUTE_VIEW_SET.has(head)) {
    return { kind: "workspace", view: head, cid: "" };
  }
  return { kind: "workspace", view: "chat", cid: "" };
}

function buildAppHash(view, cid = "") {
  if (view === "chat") {
    return cid ? `#/chat/${encodeURIComponent(cid)}` : "#/chat";
  }
  return `#/${encodeURIComponent(view)}`;
}

function setThemeMetaColor(resolvedTheme) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", resolvedTheme === "dark" ? "#131314" : "#faf9f9");
  }
}

function syncViewportHeight() {
  const height = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  if (Number.isFinite(height) && height > 0) {
    document.documentElement.style.setProperty("--vvh", `${Math.round(height)}px`);
  }
}

function setIconHtml(el, svg) {
  if (el) el.innerHTML = svg || "";
}

function createAppController() {
  const rootEl = document.getElementById("app");
  if (!rootEl) {
    throw new Error("未找到 #app 挂载容器");
  }

  let sharedLightbox = null;
  let currentMode = "boot"; // boot | login | remote-login | workspace | slave-admin
  let serverNodeType = "master"; // master | slave
  let pendingPostLoginHash = "";
  let expectedSilentHash = "";
  let lastSilentHash = "";
  let lastSilentHashAt = 0;
  const pendingWorkspaceTimers = new Set();
  let bgRunningPollTimer = null;
  let bgRunningPollIntervalMs = 0;
  const detachedPendingJobs = new Map(); // requestId -> { requestId, cid, prompt, title, mode, model, startedAt, useStudioImageEndpoint }

  // Workspace controller instances
  let sidebarCtrl = null;
  let turnRenderer = null;
  let canvasDrawer = null;
  let taskPanel = null;
  let composerCtrl = null;
  let secondaryViewsCtrl = null;
  let personalizationViewsCtrl = null;
  let bridgeSettingsCtrl = null;
  let adminConsoleCtrl = null;
  let remoteLoginCtrl = null;
  const routeBadgeCtrl = createRouteBadgeController({ overlays: overlayManager });

  // Workspace DOM refs
  let dom = null;
  let unsubscribeWorkspaceStore = null;
  let scheduledUnreadPollTimer = null;
  let workspaceEventSource = null;
  let workspaceEventReconnectTimer = null;
  let workspaceSyncDebounceTimer = null;
  let workspaceFocusSyncCleanup = null;
  let workspaceLoginBroadcastChannel = null;
  let lastFocusSyncAt = 0;
  let lastVisibleTopView = "";
  let slotStatusRefreshInFlight = null;
  let lastSlotStatusRefreshAt = 0;

  // Chat streaming & conversation load state
  let activeChatStream = null; // { handle, requestId, cid, modelTurnIndex, prompt, lastPayload }
  let activeWatchStream = null; // { handle, requestId, cid }
  let lastVisibilitySyncAt = 0;
  let lastTaskPanelObservedGenerating = false;
  let activeGemName = "";
  let activeConvTaskMeta = null;
  let activeConvRouteMeta = null;
  let lastRenderedMobileAvatarUrl = null;
  let autoImageToolActive = false;
  let convLoadEpoch = 0;
  let convLoadController = null;
  let chatErrorState = null; // { message, canRetry, retryAction }
  let lastFailedSubmitPayload = null;
  let convLoading = false;

  const api = createApiClient({
    getRole: () => appStore.getState().role,
    onUnauthorized: (err) => {
      if (err?.authScope === "upstream_slot") {
        const st = appStore.getState();
        appStore.setSlotStatus({
          ...(st.slotStatus || {}),
          googleSignedIn: false,
          health: { ...(st.slotStatus?.health || {}), googleSignedIn: false },
        });
        return;
      }
      handleSessionExpired();
    },
    onUpstreamSlotExpired: () => {
      const st = appStore.getState();
      appStore.setSlotStatus({
        ...(st.slotStatus || {}),
        googleSignedIn: false,
        health: { ...(st.slotStatus?.health || {}), googleSignedIn: false },
      });
    },
    onMediaRefreshing: ({ message }) => {
      if (message) {
        overlayManager.toast(message, { type: "info", durationMs: 2000 });
      }
    },
  });

  const DRAFT_OWNER_STORAGE_KEY = "gem_draft_owner_uid";

  function syncDraftOwnerUser(user) {
    const nextUid = String(user?.id || "").trim();
    try {
      const prevUid = String(window.sessionStorage?.getItem?.(DRAFT_OWNER_STORAGE_KEY) || "").trim();
      if (!nextUid) {
        draftStore.clearAllDrafts();
        window.sessionStorage?.removeItem?.(DRAFT_OWNER_STORAGE_KEY);
        return;
      }
      if (prevUid && prevUid !== nextUid) {
        draftStore.clearAllDrafts();
      }
      window.sessionStorage?.setItem?.(DRAFT_OWNER_STORAGE_KEY, nextUid);
    } catch {
      if (!nextUid) {
        draftStore.clearAllDrafts();
      }
    }
  }

  async function ensureLightboxReady() {
    if (sharedLightbox) return sharedLightbox;
    try {
      const mod = await import("./features/lightbox.js");
      sharedLightbox = mod.createLightbox({
        overlayManager,
        apiClient: api,
        appStore,
        draftStore,
      });
      registerDefaultLightbox(sharedLightbox);
    } catch {
      sharedLightbox = null;
    }
    return sharedLightbox;
  }

  function scheduleWorkspaceTimeout(fn, delayMs) {
    const id = setTimeout(() => {
      pendingWorkspaceTimers.delete(id);
      fn();
    }, delayMs);
    pendingWorkspaceTimers.add(id);
    return id;
  }

  function clearAllWorkspaceTimers() {
    for (const id of Array.from(pendingWorkspaceTimers)) {
      clearTimeout(id);
    }
    pendingWorkspaceTimers.clear();
    if (bgRunningPollTimer) {
      clearInterval(bgRunningPollTimer);
      bgRunningPollTimer = null;
      bgRunningPollIntervalMs = 0;
    }
  }

  function hasAnyUnresolvedPendingJob() {
    for (const entry of detachedPendingJobs.values()) {
      if (entry && !entry.cid) return true;
    }
    const st = appStore.getState();
    const allItems = [...(st.pinnedConversations || []), ...(st.conversations || [])];
    return allItems.some((c) => {
      if (!c?.isGenerating) return false;
      const cidStr = String(c.cid || "");
      if (!cidStr.startsWith("__pending__")) return false;
      const reqId = cidStr.slice("__pending__".length).trim();
      if (activeChatStream && activeChatStream.requestId === reqId) return false;
      return true;
    });
  }

  async function probeDetachedPendingJobs() {
    if (typeof api.getChatStreamStatus !== "function" || detachedPendingJobs.size === 0) return;
    const now = Date.now();
    for (const [reqId, entry] of Array.from(detachedPendingJobs.entries())) {
      if (!entry) {
        detachedPendingJobs.delete(reqId);
        continue;
      }
      if (activeChatStream?.requestId === reqId) {
        detachedPendingJobs.delete(reqId);
        continue;
      }
      if (now - Number(entry.startedAt || 0) > 15 * 60_000) {
        detachedPendingJobs.delete(reqId);
        clearSidebarGeneratingState({ cid: entry.cid, requestId: reqId, removeOrphanPending: !entry.cid });
        continue;
      }
      try {
        const statusRes = await api.getChatStreamStatus(reqId);
        const realCid = String(statusRes?.cid || "").trim();
        if (realCid) {
          entry.cid = realCid;
          appStore.recordOwnedCid?.(realCid);
          if (entry.mode || entry.model || statusRes?.mode || statusRes?.model) {
            appStore.recordConversationPrefs?.(realCid, {
              mode: statusRes?.mode || entry.mode || "chat",
              model: statusRes?.model || entry.model || "",
            });
          }
          upsertSidebarOptimisticItem({
            cid: realCid,
            replaceCid: `__pending__${reqId}`,
            title: entry.title || statusRes?.provisionalTitle || "新对话",
            isGenerating: Boolean(statusRes?.isGenerating),
            activeRequestId: statusRes?.isGenerating ? reqId : "",
            moveToTop: false,
          });
        }
        if (statusRes?.done || statusRes?.stopping) {
          detachedPendingJobs.delete(reqId);
          clearSidebarGeneratingState({ cid: realCid || entry.cid, requestId: reqId, removeOrphanPending: !realCid && !entry.cid });
          if (entry.useStudioImageEndpoint) {
            secondaryViewsCtrl?.invalidateCaches?.({ library: true, images: true });
          }
        }
      } catch (err) {
        if (Number(err?.status) === 404) {
          detachedPendingJobs.delete(reqId);
          clearSidebarGeneratingState({ cid: entry.cid, requestId: reqId, removeOrphanPending: !entry.cid });
        }
      }
    }
  }

  function ensureBackgroundTaskPoller() {
    const desiredInterval = hasAnyUnresolvedPendingJob() ? 2500 : 5000;
    if (bgRunningPollTimer && bgRunningPollIntervalMs === desiredInterval) return;
    if (bgRunningPollTimer) {
      clearInterval(bgRunningPollTimer);
      bgRunningPollTimer = null;
      bgRunningPollIntervalMs = 0;
    }
    bgRunningPollIntervalMs = desiredInterval;
    bgRunningPollTimer = setInterval(async () => {
      if (currentMode !== "workspace" || !sidebarCtrl) {
        clearInterval(bgRunningPollTimer);
        bgRunningPollTimer = null;
        bgRunningPollIntervalMs = 0;
        return;
      }
      await probeDetachedPendingJobs();
      const st = appStore.getState();
      const allItems = [...(st.pinnedConversations || []), ...(st.conversations || [])];
      const hasBgRunning =
        detachedPendingJobs.size > 0 ||
        allItems.some((c) => {
          if (!c?.isGenerating) return false;
          const cidStr = String(c.cid || "");
          if (!cidStr) return false;
          if (cidStr.startsWith("__pending__")) {
            const reqId = cidStr.slice("__pending__".length).trim();
            if (activeChatStream && activeChatStream.requestId === reqId) return false;
            return true;
          }
          if (activeChatStream && activeChatStream.cid === cidStr) return false;
          return true;
        });
      if (!hasBgRunning) {
        clearInterval(bgRunningPollTimer);
        bgRunningPollTimer = null;
        bgRunningPollIntervalMs = 0;
        return;
      }
      void sidebarCtrl.loadConversations({ force: true, silent: true });
      const nextDesired = hasAnyUnresolvedPendingJob() ? 2500 : 5000;
      if (nextDesired !== bgRunningPollIntervalMs) {
        ensureBackgroundTaskPoller();
      }
    }, desiredInterval);
  }

  function clearSidebarGeneratingState({ cid = "", requestId = "", removeOrphanPending = true } = {}) {
    if (requestId) {
      detachedPendingJobs.delete(String(requestId).trim());
    }
    const st = appStore.getState();
    const cleanCid = String(cid || "").trim();
    const pendingCid = requestId ? `__pending__${requestId}` : "";
    const patchList = (list) => {
      let changed = false;
      const out = [];
      for (const item of Array.isArray(list) ? list : []) {
        const iCid = String(item?.cid || "").trim();
        const isOrphanPending = Boolean(pendingCid && iCid === pendingCid);
        if (isOrphanPending && removeOrphanPending) {
          changed = true;
          continue;
        }
        const matchByCid = Boolean(cleanCid && iCid === cleanCid);
        const matchByReq = Boolean(requestId && String(item?.activeRequestId || "") === requestId);
        if (matchByCid || matchByReq || isOrphanPending) {
          if (item.isGenerating || item.activeRequestId || item.pendingConfirmation) {
            changed = true;
            out.push({
              ...item,
              isGenerating: false,
              activeRequestId: "",
              pendingConfirmation: false,
            });
            continue;
          }
        }
        out.push(item);
      }
      return { changed, out };
    };
    const nextPinned = patchList(st.pinnedConversations);
    const nextConvs = patchList(st.conversations);
    if (nextPinned.changed || nextConvs.changed) {
      appStore.setConversations({
        items: nextConvs.out,
        pinnedItems: nextPinned.out,
        nextCursor: st.conversationsCursor,
        hasMore: st.conversationsHasMore,
        append: false,
      });
    }
  }

  function updateHashSilently(nextHash, { push = false } = {}) {
    const target = String(nextHash || "#/chat");
    lastSilentHash = target;
    lastSilentHashAt = Date.now();
    if (window.location.hash === target) return;
    expectedSilentHash = target;
    try {
      if (push) {
        window.history.pushState(null, "", target);
      } else {
        window.history.replaceState(null, "", target);
      }
    } catch {
      // Fall through to location.hash below
    }
    // Under Chromium history IPC throttling, pushState/replaceState may silently no-op; verify and fallback!
    if (window.location.hash !== target) {
      expectedSilentHash = target;
      window.location.hash = target;
    } else {
      expectedSilentHash = "";
    }
  }

  function destroyRemoteLoginMode({ stopRemote = false } = {}) {
    if (remoteLoginCtrl) {
      remoteLoginCtrl.destroy({ stopRemote });
      remoteLoginCtrl = null;
    }
  }

  function abortActiveWatchStream() {
    const prev = activeWatchStream;
    if (prev?.handle) {
      try {
        prev.handle.abort("WATCH_CLEANUP");
      } catch {}
    }
    activeWatchStream = null;
    lastTaskPanelObservedGenerating = false;
  }

  function abortActiveChatStreamOnly({ keepRunningInBackground = false } = {}) {
    abortActiveWatchStream();
    const prev = activeChatStream;
    if (keepRunningInBackground && prev && prev.requestId) {
      detachedPendingJobs.set(prev.requestId, {
        requestId: prev.requestId,
        cid: String(prev.cid || "").trim(),
        prompt: String(prev.prompt || "").trim(),
        title: deriveOptimisticTitle(prev.prompt || ""),
        mode: String(prev.mode || appStore.getState().mode || "chat"),
        model: String(prev.model || appStore.getState().model || ""),
        startedAt: Number(prev.startedAt || Date.now()),
        useStudioImageEndpoint: Boolean(prev.useStudioImageEndpoint),
      });
      ensureBackgroundTaskPoller();
    }
    if (prev?.handle) {
      try {
        prev.handle.abort("SWITCH_OR_CLEANUP");
      } catch {}
    }
    activeChatStream = null;
  }

  function abortConvLoad() {
    convLoadEpoch += 1;
    if (convLoadController) {
      try {
        convLoadController.abort("CONV_SWITCH");
      } catch {}
      convLoadController = null;
    }
    convLoading = false;
  }

  function destroyWorkspaceShell() {
    closeComputerPopover();
    routeBadgeCtrl.close();
    clearAllWorkspaceTimers();
    detachedPendingJobs.clear();
    abortActiveChatStreamOnly();
    abortConvLoad();
    if (unsubscribeWorkspaceStore) {
      unsubscribeWorkspaceStore();
      unsubscribeWorkspaceStore = null;
    }
    try {
      taskPanel?.destroy?.();
    } catch {}
    try {
      canvasDrawer?.destroy?.();
    } catch {}
    try {
      composerCtrl?.destroy?.();
    } catch {}
    try {
      turnRenderer?.destroy?.();
    } catch {}
    try {
      secondaryViewsCtrl?.destroy?.();
    } catch {}
    try {
      personalizationViewsCtrl?.destroy?.();
    } catch {}
    try {
      bridgeSettingsCtrl?.destroy?.();
    } catch {}
    try {
      adminConsoleCtrl?.destroy?.();
    } catch {}
    try {
      sidebarCtrl?.destroy?.();
    } catch {}
    if (scheduledUnreadPollTimer) {
      clearInterval(scheduledUnreadPollTimer);
      scheduledUnreadPollTimer = null;
    }
    stopWorkspaceEventSync();
    lastVisibleTopView = "";
    sidebarCtrl = null;
    turnRenderer = null;
    canvasDrawer = null;
    taskPanel = null;
    composerCtrl = null;
    secondaryViewsCtrl = null;
    personalizationViewsCtrl = null;
    bridgeSettingsCtrl = null;
    adminConsoleCtrl = null;
    dom = null;
    activeGemName = "";
    activeConvTaskMeta = null;
    activeConvRouteMeta = null;
    lastRenderedMobileAvatarUrl = null;
    chatErrorState = null;
    lastFailedSubmitPayload = null;
  }

  function refreshSlotStatus({ force = false } = {}) {
    if (currentMode !== "workspace" || typeof api.getGeminiStatus !== "function") {
      return Promise.resolve(null);
    }
    if (slotStatusRefreshInFlight) {
      return slotStatusRefreshInFlight;
    }
    const now = Date.now();
    if (!force && now - lastSlotStatusRefreshAt < 2000) {
      return Promise.resolve(appStore.getState().slotStatus);
    }
    lastSlotStatusRefreshAt = now;
    slotStatusRefreshInFlight = Promise.resolve()
      .then(() => api.getGeminiStatus())
      .then((st) => {
        if (st && currentMode === "workspace") {
          appStore.setSlotStatus(st);
        }
        return st || null;
      })
      .catch(() => null)
      .finally(() => {
        slotStatusRefreshInFlight = null;
      });
    return slotStatusRefreshInFlight;
  }

  function stopWorkspaceEventSync() {
    if (workspaceEventReconnectTimer) {
      clearTimeout(workspaceEventReconnectTimer);
      workspaceEventReconnectTimer = null;
    }
    if (workspaceSyncDebounceTimer) {
      clearTimeout(workspaceSyncDebounceTimer);
      workspaceSyncDebounceTimer = null;
    }
    if (workspaceEventSource) {
      try {
        workspaceEventSource.close();
      } catch {}
      workspaceEventSource = null;
    }
    if (workspaceLoginBroadcastChannel) {
      try {
        workspaceLoginBroadcastChannel.onmessage = null;
        workspaceLoginBroadcastChannel.close?.();
      } catch {}
      workspaceLoginBroadcastChannel = null;
    }
    if (typeof workspaceFocusSyncCleanup === "function") {
      try {
        workspaceFocusSyncCleanup();
      } catch {}
      workspaceFocusSyncCleanup = null;
    }
  }

  function scheduleSilentCrossDeviceSync(ev = {}) {
    if (currentMode !== "workspace" || !dom) return;
    if (workspaceSyncDebounceTimer) clearTimeout(workspaceSyncDebounceTimer);
    workspaceSyncDebounceTimer = setTimeout(() => {
      workspaceSyncDebounceTimer = null;
      if (currentMode !== "workspace" || !dom) return;
      void sidebarCtrl?.loadConversations?.({ silent: true, force: false });
      const st = appStore.getState();
      const targetCid = String(ev?.cid || "").trim();
      const eventReqId = String(ev?.requestId || "").trim();
      if (ev?.reason === "conversation_deleted" && targetCid && st.cid === targetCid) {
        resetToNewChat({ fromHistory: true });
        return;
      }
      if (
        st.view === "chat" &&
        !st.isTemporary &&
        targetCid &&
        st.cid === targetCid &&
        !convLoading &&
        (!activeChatStream || (eventReqId && activeChatStream.requestId !== eventReqId))
      ) {
        if (!activeChatStream) {
          void openConversation(st.cid, { fromHistory: true });
        }
      }
    }, 220);
  }

  function startWorkspaceEventSync() {
    stopWorkspaceEventSync();
    if (serverNodeType === "slave" || currentMode !== "workspace") return;

    const triggerFocusSync = () => {
      if (currentMode !== "workspace" || !dom) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - lastFocusSyncAt < 5000) return;
      lastFocusSyncAt = now;
      void sidebarCtrl?.loadConversations?.({ silent: true, force: false });
      const slotSt = appStore.getState().slotStatus;
      if (slotSt && (slotSt.googleSignedIn === false || slotSt.health?.googleSignedIn === false)) {
        void refreshSlotStatus();
      }
    };
    const onLoginSyncMessage = (ev) => {
      if (currentMode !== "workspace" || !dom) return;
      const expectedOrigin = typeof window !== "undefined" ? window?.location?.origin : "";
      if (ev?.origin && expectedOrigin && expectedOrigin !== "null" && ev.origin !== expectedOrigin) {
        return;
      }
      const data = ev?.data ?? ev;
      if (data && typeof data === "object" && data.type === "slot_login_complete") {
        void refreshSlotStatus({ force: true });
      }
    };
    if (typeof BroadcastChannel === "function") {
      try {
        workspaceLoginBroadcastChannel = new BroadcastChannel("gemini_slot_login");
        workspaceLoginBroadcastChannel.onmessage = onLoginSyncMessage;
      } catch {
        workspaceLoginBroadcastChannel = null;
      }
    }
    if (typeof window !== "undefined" && typeof document !== "undefined") {
      window.addEventListener("focus", triggerFocusSync);
      window.addEventListener("message", onLoginSyncMessage);
      document.addEventListener("visibilitychange", triggerFocusSync);
      workspaceFocusSyncCleanup = () => {
        window.removeEventListener("focus", triggerFocusSync);
        window.removeEventListener("message", onLoginSyncMessage);
        document.removeEventListener("visibilitychange", triggerFocusSync);
      };
    }

    if (typeof EventSource !== "function") return;
    const connect = () => {
      if (currentMode !== "workspace" || serverNodeType === "slave") return;
      if (workspaceEventSource) {
        try {
          workspaceEventSource.close();
        } catch {}
        workspaceEventSource = null;
      }
      try {
        const es = new EventSource("/api/gemini/events", { withCredentials: true });
        workspaceEventSource = es;
        es.addEventListener("workspace_sync", (msg) => {
          try {
            const payload = JSON.parse(String(msg?.data || "{}"));
            scheduleSilentCrossDeviceSync(payload);
          } catch {
            scheduleSilentCrossDeviceSync({});
          }
        });
        es.onerror = () => {
          if (workspaceEventSource !== es) return;
          try {
            es.close();
          } catch {}
          workspaceEventSource = null;
          if (currentMode === "workspace" && !workspaceEventReconnectTimer) {
            workspaceEventReconnectTimer = setTimeout(() => {
              workspaceEventReconnectTimer = null;
              connect();
            }, 3500);
          }
        };
      } catch {}
    };
    connect();
  }

  function handleSessionExpired() {
    if (currentMode === "login") return;
    const currentHash = window.location.hash || "";
    if (currentHash) {
      pendingPostLoginHash = currentHash;
    }
    destroyRemoteLoginMode({ stopRemote: false });
    destroyWorkspaceShell();
    syncDraftOwnerUser(null);
    appStore.clearSession();
    renderLoginScreen({ notice: AUTH_COPY.sessionExpired });
  }

  // ==================== LOGIN SCREEN ====================
  function renderLoginScreen({ notice = "" } = {}) {
    currentMode = "login";
    rootEl.innerHTML = "";

    const shell = document.createElement("div");
    shell.className = "login-shell";

    const glow = document.createElement("div");
    glow.className = "lm-glow";
    shell.appendChild(glow);

    const card = document.createElement("div");
    card.className = "login-card";

    const brand = document.createElement("div");
    brand.className = "login-brand";

    const sparkleWrap = document.createElement("div");
    sparkleWrap.innerHTML = geminiSparkleSvg(40);
    brand.appendChild(sparkleWrap);

    const h1 = document.createElement("h1");
    h1.id = "gem-login-title";
    h1.textContent = serverNodeType === "slave" ? "从节点后台管理端（SLAVE）" : AUTH_COPY.title;
    brand.appendChild(h1);

    const sub = document.createElement("p");
    sub.id = "gem-login-subtitle";
    sub.textContent =
      serverNodeType === "slave"
        ? "多机集群从节点 · 仅开放管理员控制台与连接密钥管理"
        : AUTH_COPY.subtitle;
    brand.appendChild(sub);

    card.appendChild(brand);

    const errBanner = document.createElement("div");
    errBanner.className = "err-banner";
    errBanner.setAttribute("role", "alert");
    if (notice) {
      errBanner.textContent = notice;
      errBanner.hidden = false;
    } else {
      errBanner.hidden = true;
    }
    card.appendChild(errBanner);

    const form = document.createElement("form");
    form.className = "gem-login-form";
    form.noValidate = true;

    const userField = document.createElement("div");
    userField.className = "field";
    const userLabel = document.createElement("label");
    userLabel.htmlFor = "gem-login-username";
    userLabel.textContent = AUTH_COPY.username;
    const userInput = document.createElement("input");
    userInput.id = "gem-login-username";
    userInput.name = "username";
    userInput.type = "text";
    userInput.autocomplete = "username";
    userInput.required = true;
    userField.appendChild(userLabel);
    userField.appendChild(userInput);

    const passField = document.createElement("div");
    passField.className = "field";
    const passLabel = document.createElement("label");
    passLabel.htmlFor = "gem-login-password";
    passLabel.textContent = AUTH_COPY.password;
    const passInput = document.createElement("input");
    passInput.id = "gem-login-password";
    passInput.name = "password";
    passInput.type = "password";
    passInput.autocomplete = "current-password";
    passInput.required = true;
    passField.appendChild(passLabel);
    passField.appendChild(passInput);

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "btn-primary gem-login-submit";
    submitBtn.textContent = AUTH_COPY.submit;

    form.appendChild(userField);
    form.appendChild(passField);
    form.appendChild(submitBtn);
    card.appendChild(form);
    shell.appendChild(card);
    rootEl.appendChild(shell);

    userInput.focus();

    let submitting = false;
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (submitting) return;
      const username = userInput.value.trim();
      const password = passInput.value;
      if (!username || !password) {
        errBanner.textContent = AUTH_COPY.emptyFields;
        errBanner.hidden = false;
        return;
      }

      submitting = true;
      submitBtn.disabled = true;
      submitBtn.textContent = AUTH_COPY.submitting;
      errBanner.hidden = true;

      try {
        const loginRes = await api.login({ username, password });
        if (loginRes?.nodeType) {
          serverNodeType = String(loginRes.nodeType).toLowerCase() === "slave" ? "slave" : "master";
        }
        const me = await api.getMe();
        if (me?.nodeType) {
          serverNodeType = String(me.nodeType).toLowerCase() === "slave" ? "slave" : "master";
        }
        if (!me?.user) {
          throw new Error(AUTH_COPY.invalidCredentials);
        }
        syncDraftOwnerUser(me.user);
        appStore.setUser(me.user);
        if (me.preferences?.autoApproval) {
          appStore.setAutoApproval(me.preferences.autoApproval);
        }
        if (me.relay) {
          appStore.setRelayMeta(me.relay);
        }
        const targetHash =
          pendingPostLoginHash ||
          window.location.hash ||
          (serverNodeType === "slave" ? "#/admin" : "#/chat");
        pendingPostLoginHash = "";
        await routeCurrentHash(targetHash, { fromHistory: true });
      } catch (err) {
        const status = Number(err?.status || 0);
        if (status === 401) {
          errBanner.textContent = AUTH_COPY.invalidCredentials;
        } else {
          const translated = translateError(err, { role: "user", context: "auth_login" });
          errBanner.textContent = translated.message || AUTH_COPY.invalidCredentials;
        }
        errBanner.hidden = false;
        passInput.value = "";
        passInput.focus();
      } finally {
        submitting = false;
        submitBtn.disabled = false;
        submitBtn.textContent = AUTH_COPY.submit;
      }
    });
  }

  async function ensureCanvasDrawer() {
    if (canvasDrawer) return canvasDrawer;
    const mod = await import("./features/canvas-drawer.js");
    canvasDrawer = mod.createCanvasDrawer({
      store: appStore,
      drafts: draftStore,
      overlays: overlayManager,
      api,
      renderMarkdown: (md, opts) => renderMarkdownPipeline(md, { streaming: false, ...opts }).html,
      onReleaseTask: ({ cid }) => {
        void taskPanel?.release?.({ cid, silent: true });
      },
      onSynced: (syncPayload) => {
        handleCanvasSynced(syncPayload);
      },
      onClose: () => {
        syncPanelHostVisibility();
      },
    });
    if (dom?.canvasHostEl && dom?.workspaceSplitEl) {
      canvasDrawer.mount(dom.canvasHostEl, dom.workspaceSplitEl);
    }
    return canvasDrawer;
  }

  async function ensurePersonalizationViews() {
    if (personalizationViewsCtrl) return personalizationViewsCtrl;
    const mod = await import("./features/personalization-views.js");
    personalizationViewsCtrl = mod.createPersonalizationViews({
      store: appStore,
      overlays: overlayManager,
      api,
      autoLoad: false,
      onStartGemChat: (payload) => {
        startChatWithGem(payload);
      },
      onAttachNotebook: (payload) => {
        handleNotebookAttached(payload);
      },
      onBack: () => {
        activateView("chat");
      },
    });
    if (dom?.personalizationHostEl) {
      await personalizationViewsCtrl.mount(dom.personalizationHostEl);
    }
    return personalizationViewsCtrl;
  }

  async function ensureBridgeSettingsView() {
    if (bridgeSettingsCtrl) return bridgeSettingsCtrl;
    bridgeSettingsCtrl = createBridgeSettingsView({
      store: appStore,
      overlays: overlayManager,
      api,
      onBack: () => {
        activateView("chat");
      },
    });
    return bridgeSettingsCtrl;
  }

  async function ensureAdminConsole() {
    if (adminConsoleCtrl) return adminConsoleCtrl;
    const mod = await import("./features/admin-console.js");
    adminConsoleCtrl = mod.createAdminConsole({
      store: appStore,
      overlays: overlayManager,
      api,
      nodeType: serverNodeType,
      onOpenRemoteLogin: ({ slotId, slotName, nodeId } = {}) => {
        openRemoteLoginPopup(slotId, slotName, nodeId);
      },
      onUnauthorized: () => {
        if (serverNodeType === "slave") {
          handleLogoutComplete();
        } else {
          activateView("chat");
        }
      },
      onBack: () => {
        if (serverNodeType !== "slave") {
          activateView("chat");
        }
      },
      onLogout: () => {
        void api
          .logout()
          .then(() => {
            handleLogoutComplete();
          })
          .catch((err) => {
            if (Number(err?.status || 0) === 401) {
              handleLogoutComplete();
              return;
            }
            overlayManager.toast("退出登录未能送达服务器，当前会话可能仍然有效，请检查网络后重试", {
              type: "error",
              durationMs: 4200,
            });
          });
      },
    });
    return adminConsoleCtrl;
  }

  let computerPopoverRefs = null;

  function closeComputerPopover() {
    if (computerPopoverRefs) {
      computerPopoverRefs.backdrop?.remove?.();
      computerPopoverRefs.popover?.remove?.();
      computerPopoverRefs = null;
    }
    overlayManager.unregister(COMPUTER_POPOVER_OVERLAY_ID);
  }

  function openComputerPopover(anchorEl) {
    if (computerPopoverRefs) {
      closeComputerPopover();
      return;
    }
    const backdrop = document.createElement("div");
    backdrop.className = "gem-computer-popover-backdrop";
    backdrop.addEventListener("click", () => {
      closeComputerPopover();
    });

    const pop = document.createElement("div");
    pop.className = "gem-computer-popover";
    pop.setAttribute("role", "menu");

    const itemBtn = document.createElement("button");
    itemBtn.type = "button";
    itemBtn.className = "gem-computer-popover-item";
    itemBtn.setAttribute("role", "menuitem");
    const ico = document.createElement("span");
    ico.className = "gem-inline-ico";
    setIconHtml(ico, Icons.monitor);
    const lbl = document.createElement("span");
    lbl.textContent = AUTH_COPY.viewRemoteBrowser;
    itemBtn.appendChild(ico);
    itemBtn.appendChild(lbl);
    itemBtn.addEventListener("click", () => {
      closeComputerPopover();
      openTaskPanelForCurrentChat();
    });
    pop.appendChild(itemBtn);

    document.body.appendChild(backdrop);
    document.body.appendChild(pop);

    const rect = anchorEl?.getBoundingClientRect?.();
    if (rect) {
      const top = Math.max(12, Math.round(rect.bottom + 8));
      const right = Math.max(12, Math.round(window.innerWidth - rect.right));
      pop.style.top = `${top}px`;
      pop.style.right = `${right}px`;
    } else {
      pop.style.top = "56px";
      pop.style.right = "20px";
    }

    computerPopoverRefs = { backdrop, popover: pop };
    overlayManager.register({
      id: COMPUTER_POPOVER_OVERLAY_ID,
      type: OVERLAY_TYPES.POPOVER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl: backdrop,
      onClose: () => {
        if (computerPopoverRefs) {
          computerPopoverRefs.backdrop?.remove?.();
          computerPopoverRefs.popover?.remove?.();
          computerPopoverRefs = null;
        }
      },
    });
  }

  // ==================== REMOTE LOGIN STANDALONE VIEW ====================
  async function mountRemoteLoginRoute(slotId, slotName = "", nodeId = "") {
    destroyWorkspaceShell();
    destroyRemoteLoginMode({ stopRemote: false });

    const cleanSlotId = String(slotId || "").trim();
    const cleanSlotName = String(slotName || "").trim();
    const cleanNodeId = String(nodeId || "").trim();
    const user = appStore.getState().user;
    if (!user) {
      pendingPostLoginHash = buildRemoteLoginHash(cleanSlotId, cleanSlotName, cleanNodeId);
      renderLoginScreen();
      return;
    }

    currentMode = "remote-login";
    rootEl.innerHTML = "";
    const host = document.createElement("div");
    host.className = "gem-remote-login-root";
    rootEl.appendChild(host);

    const mod = await import("./features/remote-login-view.js");
    remoteLoginCtrl = mod.createRemoteLoginView({
      slotId: cleanSlotId,
      slotName: cleanSlotName,
      nodeId: cleanNodeId,
      store: appStore,
      overlays: overlayManager,
      api,
      autoStart: true,
      onUnauthorized: () => {
        overlayManager.toast(AUTH_COPY.unauthorizedPage, { type: "error" });
        if (!window.opener) {
          window.location.hash = serverNodeType === "slave" ? "#/admin" : "#/chat";
        }
      },
      onStop: () => {
        if (window.opener && !window.opener.closed) {
          window.close();
        } else {
          window.location.hash = "#/admin";
        }
      },
    });
    await remoteLoginCtrl.mount(host, { slotId: cleanSlotId, slotName: cleanSlotName });
  }

  // ==================== SLAVE BACKEND-ONLY ADMIN SHELL ====================
  async function mountSlaveAdminOnlyShell() {
    destroyRemoteLoginMode({ stopRemote: false });
    const user = appStore.getState().user;
    if (!user || user.role !== "admin") {
      overlayManager.toast("当前为从节点后台管理端，仅管理员可访问", { type: "error" });
      await api.logout().catch(() => {});
      handleLogoutComplete();
      return;
    }
    if (currentMode === "slave-admin" && adminConsoleCtrl) {
      updateHashSilently("#/admin");
      return;
    }
    destroyWorkspaceShell();
    currentMode = "slave-admin";
    rootEl.innerHTML = "";

    const slaveShell = document.createElement("div");
    slaveShell.className = "gem-slave-admin-root";
    rootEl.appendChild(slaveShell);

    document.title = "从节点后台管理端 · Gemini";
    updateHashSilently("#/admin");
    appStore.setView("admin");
    const ctrl = await ensureAdminConsole();
    await ctrl.mount(slaveShell);
  }

  // ==================== WORKSPACE SHELL ====================
  function buildWorkspaceDom() {
    rootEl.innerHTML = "";

    const appShell = document.createElement("div");
    appShell.className = "app-shell";

    const sidebarHostEl = document.createElement("div");
    sidebarHostEl.className = "gem-sidebar-host";

    const mainStageEl = document.createElement("main");
    mainStageEl.className = "main-stage";

    const ambientGlowEl = document.createElement("div");
    ambientGlowEl.className = "lm-glow";
    mainStageEl.appendChild(ambientGlowEl);

    // Mobile & compact header (<= 959px)
    const mobileHeaderEl = document.createElement("header");
    mobileHeaderEl.className = "mobile-header";

    const mobileLeft = document.createElement("div");
    mobileLeft.className = "mobile-hdr-left";

    const mobileMenuBtn = document.createElement("button");
    mobileMenuBtn.type = "button";
    mobileMenuBtn.className = "mobile-hdr-btn";
    mobileMenuBtn.setAttribute("aria-label", UI_COPY.nav.expandSidebar);
    setIconHtml(mobileMenuBtn, Icons.hamburgerTwoLine);

    const mobileTitleBtn = document.createElement("button");
    mobileTitleBtn.type = "button";
    mobileTitleBtn.className = "mobile-model-btn";
    const mobileBrandSpan = document.createElement("span");
    mobileBrandSpan.className = "gem-brand-word";
    mobileBrandSpan.textContent = "Gemini";
    const mobileModelSubWrap = document.createElement("span");
    mobileModelSubWrap.className = "mobile-model-sub";
    const mobileModelNameSpan = document.createElement("span");
    mobileModelNameSpan.className = "mobile-model-name";
    mobileModelNameSpan.textContent = "Neon";
    const mobileModelCaretSpan = document.createElement("span");
    mobileModelCaretSpan.className = "mobile-model-caret";
    setIconHtml(mobileModelCaretSpan, Icons.chevronDown);
    mobileModelSubWrap.appendChild(mobileModelNameSpan);
    mobileModelSubWrap.appendChild(mobileModelCaretSpan);
    mobileTitleBtn.appendChild(mobileBrandSpan);
    mobileTitleBtn.appendChild(mobileModelSubWrap);

    mobileLeft.appendChild(mobileMenuBtn);
    mobileLeft.appendChild(mobileTitleBtn);

    const mobileRight = document.createElement("div");
    mobileRight.className = "mobile-hdr-right";

    const mobileNewChatBtn = document.createElement("button");
    mobileNewChatBtn.type = "button";
    mobileNewChatBtn.className = "mobile-hdr-icon-btn";
    mobileNewChatBtn.title = UI_COPY.nav.newChat;
    mobileNewChatBtn.setAttribute("aria-label", UI_COPY.nav.newChat);
    setIconHtml(mobileNewChatBtn, Icons.newChat);

    const mobileTempBtn = document.createElement("button");
    mobileTempBtn.type = "button";
    mobileTempBtn.className = "mobile-hdr-icon-btn mobile-temp-btn";
    mobileTempBtn.title = UI_COPY.nav.tempChat;
    mobileTempBtn.setAttribute("aria-label", UI_COPY.nav.tempChat);
    setIconHtml(mobileTempBtn, Icons.tempChat);
    mobileTempBtn.addEventListener("click", () => {
      const st = appStore.getState();
      if (st.isTemporary) {
        void sidebarCtrl?.exitTempChat?.({ reason: "header_toggle" });
      } else {
        void sidebarCtrl?.enterTempChat?.();
      }
    });

    const mobileTaskBtn = document.createElement("button");
    mobileTaskBtn.type = "button";
    mobileTaskBtn.className = "mobile-hdr-icon-btn mobile-hdr-task-circle";
    mobileTaskBtn.title = AUTH_COPY.openTaskScreen;
    mobileTaskBtn.setAttribute("aria-label", AUTH_COPY.openTaskScreen);
    mobileTaskBtn.hidden = true;
    setIconHtml(mobileTaskBtn, Icons.monitor);

    const mobileStepPillEl = document.createElement("span");
    mobileStepPillEl.className = "hdr-status-pill mobile-step-pill";
    mobileStepPillEl.hidden = true;

    const mobileRouteBadgeBtn = document.createElement("button");
    mobileRouteBadgeBtn.type = "button";
    mobileRouteBadgeBtn.className = "hdr-status-pill gem-route-badge-mobile";
    mobileRouteBadgeBtn.setAttribute("data-route-badge-mobile", "true");
    mobileRouteBadgeBtn.hidden = true;
    mobileRouteBadgeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      routeBadgeCtrl.toggle(activeConvRouteMeta, mobileRouteBadgeBtn);
    });

    const mobileConvMenuBtn = document.createElement("button");
    mobileConvMenuBtn.type = "button";
    mobileConvMenuBtn.className = "mobile-hdr-icon-btn";
    mobileConvMenuBtn.title = "对话操作";
    mobileConvMenuBtn.setAttribute("aria-label", "对话操作");
    mobileConvMenuBtn.hidden = true;
    setIconHtml(mobileConvMenuBtn, Icons.dotsVertical);
    mobileConvMenuBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const cid = appStore.getState().cid;
      if (cid) {
        sidebarCtrl?.openConversationMenu?.(cid, mobileConvMenuBtn);
      }
    });

    const mobileAvatarBtn = document.createElement("button");
    mobileAvatarBtn.type = "button";
    mobileAvatarBtn.className = "mobile-avatar-ring-btn";
    mobileAvatarBtn.title = "设置与账号";
    mobileAvatarBtn.setAttribute("aria-label", "设置与账号");
    const mobileAvatarInner = document.createElement("span");
    mobileAvatarInner.className = "mobile-avatar-inner";
    mobileAvatarInner.textContent = "G";
    mobileAvatarBtn.appendChild(mobileAvatarInner);
    mobileAvatarBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      sidebarCtrl?.openSettingsMenu?.(mobileAvatarBtn);
    });

    mobileRight.appendChild(mobileTempBtn);
    mobileRight.appendChild(mobileNewChatBtn);
    mobileRight.appendChild(mobileTaskBtn);
    mobileRight.appendChild(mobileRouteBadgeBtn);
    mobileRight.appendChild(mobileStepPillEl);
    mobileRight.appendChild(mobileConvMenuBtn);
    mobileRight.appendChild(mobileAvatarBtn);
    mobileHeaderEl.appendChild(mobileLeft);
    mobileHeaderEl.appendChild(mobileRight);
    mainStageEl.appendChild(mobileHeaderEl);

    // Desktop floating top-right utility bar
    const desktopTopRightEl = document.createElement("div");
    desktopTopRightEl.className = "desktop-top-right";

    const desktopRouteBadgeBtn = document.createElement("button");
    desktopRouteBadgeBtn.type = "button";
    desktopRouteBadgeBtn.className = "top-pill-btn gem-route-badge";
    desktopRouteBadgeBtn.setAttribute("data-route-badge", "true");
    desktopRouteBadgeBtn.title = "点击查看当前槽位与完整跨槽位迁移链";
    desktopRouteBadgeBtn.hidden = true;
    desktopRouteBadgeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      routeBadgeCtrl.toggle(activeConvRouteMeta, desktopRouteBadgeBtn);
    });

    const desktopTaskBtn = document.createElement("button");
    desktopTaskBtn.type = "button";
    desktopTaskBtn.className = "top-pill-btn";
    desktopTaskBtn.hidden = true;
    const desktopTaskIco = document.createElement("span");
    desktopTaskIco.className = "gem-inline-ico";
    setIconHtml(desktopTaskIco, Icons.monitor);
    const desktopTaskLbl = document.createElement("span");
    desktopTaskLbl.textContent = AUTH_COPY.openTaskScreen;
    desktopTaskBtn.appendChild(desktopTaskIco);
    desktopTaskBtn.appendChild(desktopTaskLbl);

    const desktopStepPillEl = document.createElement("span");
    desktopStepPillEl.className = "top-pill-btn status-pill-ro";
    desktopStepPillEl.hidden = true;

    const desktopConvMenuBtn = document.createElement("button");
    desktopConvMenuBtn.type = "button";
    desktopConvMenuBtn.className = "top-icon-circle-btn";
    desktopConvMenuBtn.title = "对话操作";
    desktopConvMenuBtn.setAttribute("aria-label", "对话操作");
    desktopConvMenuBtn.hidden = true;
    setIconHtml(desktopConvMenuBtn, Icons.dotsVertical);
    desktopConvMenuBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const cid = appStore.getState().cid;
      if (cid) {
        sidebarCtrl?.openConversationMenu?.(cid, desktopConvMenuBtn);
      }
    });

    const desktopAdminBtn = document.createElement("button");
    desktopAdminBtn.type = "button";
    desktopAdminBtn.className = "top-pill-btn admin-pill-subtle";
    desktopAdminBtn.hidden = true;
    const desktopAdminIco = document.createElement("span");
    desktopAdminIco.className = "gem-inline-ico";
    setIconHtml(desktopAdminIco, Icons.shield);
    const desktopAdminLbl = document.createElement("span");
    desktopAdminLbl.textContent = UI_COPY.nav.adminConsole;
    desktopAdminBtn.appendChild(desktopAdminIco);
    desktopAdminBtn.appendChild(desktopAdminLbl);

    const desktopGetAppBtn = document.createElement("button");
    desktopGetAppBtn.type = "button";
    desktopGetAppBtn.className = "top-pill-btn gem-get-app-btn";
    desktopGetAppBtn.title = "下载 GTG Windows / Android 客户端";
    desktopGetAppBtn.setAttribute("aria-label", "获取客户端");
    desktopGetAppBtn.setAttribute("data-top-action", "get-app");
    desktopGetAppBtn.hidden = isRunningInsideNativeClient(window);
    const desktopGetAppIco = document.createElement("span");
    desktopGetAppIco.className = "gem-inline-ico";
    setIconHtml(desktopGetAppIco, Icons.download);
    const desktopGetAppLbl = document.createElement("span");
    desktopGetAppLbl.textContent = "获取客户端";
    desktopGetAppBtn.appendChild(desktopGetAppIco);
    desktopGetAppBtn.appendChild(desktopGetAppLbl);
    desktopGetAppBtn.addEventListener("click", () => {
      openClientDownloadModal({ overlays: overlayManager, doc: document });
    });

    const desktopTempBtn = document.createElement("button");
    desktopTempBtn.type = "button";
    desktopTempBtn.className = "top-icon-circle-btn";
    desktopTempBtn.title = UI_COPY.nav.tempChat;
    desktopTempBtn.setAttribute("aria-label", UI_COPY.nav.tempChat);
    desktopTempBtn.setAttribute("data-top-action", "temp-chat");
    setIconHtml(desktopTempBtn, Icons.tempChat);
    desktopTempBtn.addEventListener("click", () => {
      const st = appStore.getState();
      if (st.isTemporary) {
        void sidebarCtrl?.exitTempChat?.({ reason: "header_toggle" });
      } else {
        void sidebarCtrl?.enterTempChat?.();
      }
    });

    desktopTopRightEl.appendChild(desktopRouteBadgeBtn);
    desktopTopRightEl.appendChild(desktopTaskBtn);
    desktopTopRightEl.appendChild(desktopStepPillEl);
    desktopTopRightEl.appendChild(desktopConvMenuBtn);
    desktopTopRightEl.appendChild(desktopGetAppBtn);
    desktopTopRightEl.appendChild(desktopTempBtn);
    desktopTopRightEl.appendChild(desktopAdminBtn);

    // Slot status warning banner (non-intrusive)
    const slotBannerEl = document.createElement("div");
    slotBannerEl.className = "gem-slot-banner";
    slotBannerEl.hidden = true;
    mainStageEl.appendChild(slotBannerEl);

    // Temp chat privacy banner host (rendered by M12 sidebar)
    const tempBannerHostEl = document.createElement("div");
    tempBannerHostEl.className = "gem-temp-banner-host";
    mainStageEl.appendChild(tempBannerHostEl);

    // Chat workspace split container (Chat pane + Canvas/Task split pane)
    const workspaceSplitEl = document.createElement("div");
    workspaceSplitEl.className = "workspace-split";

    const chatPaneEl = document.createElement("section");
    chatPaneEl.className = "chat-pane is-empty";
    chatPaneEl.appendChild(desktopTopRightEl);

    // Zero-state hero (hidden once conversation has turns)
    const zeroStateWrapEl = document.createElement("div");
    zeroStateWrapEl.className = "zero-state-wrap";

    const zeroSparkleEl = document.createElement("div");
    zeroSparkleEl.className = "zero-sparkle-mobile";
    zeroSparkleEl.innerHTML = geminiSparkleSvg(40);
    zeroStateWrapEl.appendChild(zeroSparkleEl);

    const zeroTitleEl = document.createElement("h1");
    zeroTitleEl.className = "zero-title";
    zeroTitleEl.textContent = UI_COPY.emptyStates.greeting;
    zeroStateWrapEl.appendChild(zeroTitleEl);

    const activeGemBadgeEl = document.createElement("div");
    activeGemBadgeEl.className = "gem-active-gem-badge";
    activeGemBadgeEl.hidden = true;
    zeroStateWrapEl.appendChild(activeGemBadgeEl);

    // Scrollable conversation thread
    const threadScrollEl = document.createElement("div");
    threadScrollEl.className = "gem-chat-scroll";
    threadScrollEl.hidden = true;

    const threadInnerEl = document.createElement("div");
    threadInnerEl.className = "gem-chat-thread-inner";

    const convLoadingEl = document.createElement("div");
    convLoadingEl.className = "gem-chat-loading";
    convLoadingEl.hidden = true;
    convLoadingEl.textContent = AUTH_COPY.loadingConversation;

    const turnsHostEl = document.createElement("div");
    turnsHostEl.className = "gem-turns-host";

    const chatErrorBarEl = document.createElement("div");
    chatErrorBarEl.className = "gem-chat-error-bar";
    chatErrorBarEl.hidden = true;

    threadInnerEl.appendChild(convLoadingEl);
    threadInnerEl.appendChild(turnsHostEl);
    threadInnerEl.appendChild(chatErrorBarEl);
    threadScrollEl.appendChild(threadInnerEl);

    // Scroll to bottom floating button
    const scrollBottomBtn = document.createElement("button");
    scrollBottomBtn.type = "button";
    scrollBottomBtn.className = "scroll-bottom-btn";
    scrollBottomBtn.title = AUTH_COPY.scrollToBottom;
    scrollBottomBtn.setAttribute("aria-label", AUTH_COPY.scrollToBottom);
    setIconHtml(scrollBottomBtn, Icons.arrowDown);

    const composerHostEl = document.createElement("div");
    composerHostEl.className = "gem-composer-host";
    composerHostEl.appendChild(scrollBottomBtn);

    const composerMountEl = document.createElement("div");
    composerMountEl.className = "gem-composer-mount";
    composerHostEl.appendChild(composerMountEl);

    const desktopSuggestionsEl = document.createElement("div");
    desktopSuggestionsEl.className = "suggestions-list gem-zero-suggestions";
    for (const sug of AUTH_COPY.desktopSuggestions) {
      const sBtn = document.createElement("button");
      sBtn.type = "button";
      sBtn.className = "suggestion-row";
      const sIco = document.createElement("span");
      sIco.className = "gem-inline-ico";
      setIconHtml(sIco, Icons[sug.icon] || Icons.sparkleOutline);
      const sTxt = document.createElement("span");
      sTxt.textContent = sug.label;
      sBtn.appendChild(sIco);
      sBtn.appendChild(sTxt);
      sBtn.addEventListener("click", () => {
        composerCtrl?.setText?.(sug.prompt, { syncDraft: true });
        dom?.composerMountEl?.querySelector?.("textarea")?.focus?.();
      });
      desktopSuggestionsEl.appendChild(sBtn);
    }
    composerHostEl.appendChild(desktopSuggestionsEl);

    const disclaimerEl = document.createElement("p");
    disclaimerEl.className = "gem-chat-disclaimer";
    disclaimerEl.textContent = "Gemini 是一款 AI 工具，可能会出错，请核实重要信息。";
    composerHostEl.appendChild(disclaimerEl);

    chatPaneEl.appendChild(zeroStateWrapEl);
    chatPaneEl.appendChild(threadScrollEl);
    chatPaneEl.appendChild(composerHostEl);

    // Split panel hosts (Canvas & Task Panel are strictly mutually exclusive)
    const canvasHostEl = document.createElement("div");
    canvasHostEl.className = "gem-split-panel-slot gem-canvas-host";
    canvasHostEl.hidden = true;

    const taskHostEl = document.createElement("div");
    taskHostEl.className = "gem-split-panel-slot gem-task-host";
    taskHostEl.hidden = true;

    workspaceSplitEl.appendChild(chatPaneEl);
    workspaceSplitEl.appendChild(canvasHostEl);
    workspaceSplitEl.appendChild(taskHostEl);
    mainStageEl.appendChild(workspaceSplitEl);

    // Full-page view hosts for Secondary Views, Personalization Views, and Admin Console
    const secondaryHostEl = document.createElement("section");
    secondaryHostEl.className = "gem-view-host";
    secondaryHostEl.hidden = true;

    const personalizationHostEl = document.createElement("section");
    personalizationHostEl.className = "gem-view-host";
    personalizationHostEl.hidden = true;

    const bridgeHostEl = document.createElement("section");
    bridgeHostEl.className = "gem-view-host";
    bridgeHostEl.hidden = true;

    const adminHostEl = document.createElement("section");
    adminHostEl.className = "gem-view-host";
    adminHostEl.hidden = true;

    mainStageEl.appendChild(secondaryHostEl);
    mainStageEl.appendChild(personalizationHostEl);
    mainStageEl.appendChild(bridgeHostEl);
    mainStageEl.appendChild(adminHostEl);

    appShell.appendChild(sidebarHostEl);
    appShell.appendChild(mainStageEl);
    rootEl.appendChild(appShell);

    // Scroll tracking for scroll-to-bottom button
    threadScrollEl.addEventListener("scroll", () => {
      const dist = threadScrollEl.scrollHeight - threadScrollEl.scrollTop - threadScrollEl.clientHeight;
      scrollBottomBtn.classList.toggle("visible", dist > 180);
    });
    scrollBottomBtn.addEventListener("click", () => {
      threadScrollEl.scrollTo({ top: threadScrollEl.scrollHeight, behavior: "smooth" });
    });

    // Header actions
    mobileMenuBtn.addEventListener("click", () => {
      sidebarCtrl?.setMobileDrawerOpen?.(true);
    });
    mobileTitleBtn.addEventListener("click", () => {
      const st = appStore.getState();
      if (st.view === "chat" || st.view === "images") {
        composerCtrl?.openModelMenu?.(mobileTitleBtn);
      } else {
        activateView("chat");
      }
    });
    mobileNewChatBtn.addEventListener("click", () => {
      sidebarCtrl?.startNewChat?.();
    });
    const toggleTaskPanelHandler = (ev) => {
      ev?.stopPropagation?.();
      const st = appStore.getState();
      if (st.taskPanelState.open) {
        closeComputerPopover();
        taskPanel?.close?.();
      } else {
        openComputerPopover(ev?.currentTarget || desktopTaskBtn);
      }
    };
    desktopTaskBtn.addEventListener("click", toggleTaskPanelHandler);
    mobileTaskBtn.addEventListener("click", toggleTaskPanelHandler);
    desktopAdminBtn.addEventListener("click", () => {
      const st = appStore.getState();
      if (st.role === "admin") {
        activateView(st.view === "admin" ? "chat" : "admin");
      }
    });

    return {
      appShell,
      sidebarHostEl,
      mainStageEl,
      ambientGlowEl,
      mobileTitleBtn,
      mobileBrandSpan,
      mobileModelSubWrap,
      mobileModelNameSpan,
      mobileTempBtn,
      mobileNewChatBtn,
      mobileTaskBtn,
      mobileRouteBadgeBtn,
      mobileStepPillEl,
      mobileConvMenuBtn,
      mobileAvatarBtn,
      mobileAvatarInner,
      desktopTopRightEl,
      desktopRouteBadgeBtn,
      desktopTaskBtn,
      desktopStepPillEl,
      desktopConvMenuBtn,
      desktopTempBtn,
      desktopAdminBtn,
      desktopSuggestionsEl,
      slotBannerEl,
      tempBannerHostEl,
      workspaceSplitEl,
      chatPaneEl,
      zeroStateWrapEl,
      zeroTitleEl,
      activeGemBadgeEl,
      threadScrollEl,
      convLoadingEl,
      turnsHostEl,
      chatErrorBarEl,
      composerHostEl,
      composerMountEl,
      canvasHostEl,
      taskHostEl,
      secondaryHostEl,
      personalizationHostEl,
      bridgeHostEl,
      adminHostEl,
    };
  }

  function scrollChatToBottom({ force = false } = {}) {
    if (!dom?.threadScrollEl) return;
    const el = dom.threadScrollEl;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (force || dist < 160) {
      el.scrollTop = el.scrollHeight;
      dom?.scrollBottomBtn?.classList?.remove?.("visible");
    }
  }

  function renderChatErrorBar() {
    if (!dom?.chatErrorBarEl) return;
    const bar = dom.chatErrorBarEl;
    bar.innerHTML = "";
    if (!chatErrorState) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const msg = document.createElement("span");
    msg.className = "gem-chat-error-text";
    msg.textContent = chatErrorState.message;
    bar.appendChild(msg);

    if (chatErrorState.canRetry && typeof chatErrorState.retryAction === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "gem-chat-error-retry";
      btn.textContent = UI_COPY.feedback.clickToRetry;
      btn.addEventListener("click", () => {
        const fn = chatErrorState?.retryAction;
        chatErrorState = null;
        renderChatErrorBar();
        fn?.();
      });
      bar.appendChild(btn);
    }
  }

  function renderSlotStatusBanner(state) {
    if (!dom?.slotBannerEl) return;
    const el = dom.slotBannerEl;
    el.innerHTML = "";

    const slotStatus = state?.slotStatus;
    const isAdmin = state?.role === "admin";
    const needsAuth =
      slotStatus &&
      (slotStatus.googleSignedIn === false || slotStatus.health?.googleSignedIn === false);
    const proxyDown = state?.relay?.proxyReachable === false;

    if (!needsAuth && !proxyDown) {
      el.hidden = true;
      return;
    }

    el.hidden = false;
    const text = document.createElement("span");
    text.textContent = needsAuth
      ? AUTH_COPY.slotNeedLoginHint
      : isAdmin
        ? UI_COPY.admin.proxy10808Abnormal
        : UI_COPY.feedback.serviceUnavailable;
    el.appendChild(text);

    if (isAdmin && state.view !== "admin") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "gem-slot-banner-btn";
      btn.textContent = AUTH_COPY.slotNeedLoginAdminAction;
      btn.addEventListener("click", () => activateView("admin"));
      el.appendChild(btn);
    }
  }

  function renderActiveGemBadge(state) {
    if (!dom?.activeGemBadgeEl) return;
    const el = dom.activeGemBadgeEl;
    el.innerHTML = "";
    if (!state?.activeGemId) {
      activeGemName = "";
      el.hidden = true;
      return;
    }
    el.hidden = false;
    const label = document.createElement("span");
    label.textContent = `${AUTH_COPY.usingGemPrefix}${activeGemName || state.activeGemId}`;
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "gem-active-gem-clear";
    clearBtn.title = AUTH_COPY.clearGem;
    clearBtn.setAttribute("aria-label", AUTH_COPY.clearGem);
    setIconHtml(clearBtn, Icons.close);
    clearBtn.addEventListener("click", () => {
      activeGemName = "";
      appStore.setActiveGem(null);
    });
    el.appendChild(label);
    el.appendChild(clearBtn);
  }

  function syncPanelHostVisibility() {
    if (!dom) return;
    const st = appStore.getState();
    const canvasOpen = Boolean(st.canvasState?.open);
    const taskOpen = Boolean(st.taskPanelState?.open);
    dom.canvasHostEl.hidden = !canvasOpen;
    dom.taskHostEl.hidden = !taskOpen;
    dom.workspaceSplitEl.classList.toggle("has-canvas", canvasOpen);
    dom.workspaceSplitEl.classList.toggle("has-remote-browser", taskOpen);
  }

  function computeAwaitingConfirmation(turnsList = []) {
    if (!Array.isArray(turnsList) || turnsList.length === 0) return false;
    const lastTurn = turnsList[turnsList.length - 1];
    const hasPendingActionConfirm = Boolean(
      lastTurn?.actionConfirmation &&
        (lastTurn.actionConfirmation.status === "pending" ||
          lastTurn.actionConfirmation.status === "executing"),
    );
    const hasPendingInteractive = Boolean(
      Array.isArray(lastTurn?.interactiveCards) &&
        lastTurn.interactiveCards.some(
          (c) => c && !c.nonBlocking && (c.status === "pending" || c.status === "executing"),
        ),
    );
    const isWaitingGoal = Boolean(
      lastTurn?.waitingForUser?.active ||
        String(lastTurn?.goalStatus?.status || "").toLowerCase() === "waiting",
    );
    return hasPendingActionConfirm || hasPendingInteractive || isWaitingGoal;
  }

  function syncChatEmptyState(turns = null) {
    if (!dom) return;
    const st = appStore.getState();
    const list = Array.isArray(turns) ? turns : (turnRenderer?.getTurns?.() || []);
    const hasMessages = list.length > 0 || convLoading || Boolean(chatErrorState);
    const mode = st.mode === "task" ? "task" : "chat";
    const awaitingConf = computeAwaitingConfirmation(list) || Boolean(activeConvTaskMeta?.pendingConfirmation);
    dom.chatPaneEl.setAttribute("data-mode", mode);
    dom.chatPaneEl.classList.toggle("has-messages", hasMessages);
    dom.chatPaneEl.classList.toggle("is-empty", !hasMessages);
    dom.zeroStateWrapEl.hidden = hasMessages;
    if (dom.zeroTitleEl) {
      dom.zeroTitleEl.textContent = mode === "task" ? AUTH_COPY.taskGreeting : AUTH_COPY.chatGreeting;
    }
    dom.threadScrollEl.hidden = !hasMessages;
    if (!hasMessages) {
      dom.scrollBottomBtn?.classList?.remove?.("visible");
      if (dom.threadScrollEl) {
        dom.threadScrollEl.scrollTop = 0;
      }
    }
    dom.convLoadingEl.hidden = !convLoading;
    if (dom.desktopSuggestionsEl) {
      dom.desktopSuggestionsEl.hidden = hasMessages || mode !== "task";
    }
    composerCtrl?.setHasMessages?.(hasMessages);
    composerCtrl?.setAwaitingConfirmation?.(awaitingConf);
  }

  function syncMobileAvatar(state) {
    if (!dom?.mobileAvatarInner) return;
    const avatarUrl = String(
      state?.slotStatus?.googleAvatarStreamUrl ||
        state?.slotStatus?.health?.googleAvatarStreamUrl ||
        "",
    ).trim();
    const displayName = String(
      state?.slotStatus?.googleDisplayName ||
        state?.slotStatus?.health?.googleDisplayName ||
        state?.user?.username ||
        "G",
    ).trim();
    const initial = (displayName[0] || "G").toUpperCase();

    if (avatarUrl && avatarUrl !== lastRenderedMobileAvatarUrl) {
      lastRenderedMobileAvatarUrl = avatarUrl;
      dom.mobileAvatarInner.innerHTML = "";
      const img = document.createElement("img");
      img.src = avatarUrl;
      img.alt = "";
      img.addEventListener("error", () => {
        lastRenderedMobileAvatarUrl = "";
        if (dom?.mobileAvatarInner) {
          dom.mobileAvatarInner.innerHTML = "";
          dom.mobileAvatarInner.textContent = initial;
        }
      });
      dom.mobileAvatarInner.appendChild(img);
    } else if (!avatarUrl) {
      lastRenderedMobileAvatarUrl = "";
      dom.mobileAvatarInner.innerHTML = "";
      dom.mobileAvatarInner.textContent = initial;
    }
  }

  function syncViewVisibility(state) {
    if (!dom) return;
    const view = state.view || "chat";
    const isChat = view === "chat";
    const isImages = view === "images";
    const isLibrary = view === "library";
    const hasCid = Boolean(state.cid && !state.isTemporary);
    const currentTurns = turnRenderer?.getTurns?.() || [];
    const hasActiveThread = currentTurns.length > 0 || hasCid || Boolean(state.activeStream?.active);
    const isSecondary = SECONDARY_VIEWS.includes(view);
    const isPersonal = PERSONALIZATION_VIEWS.includes(view);
    const isBridgeView = view === "bridge";
    const isAdminView = view === "admin";
    const mode = state.mode === "task" ? "task" : "chat";

    dom.workspaceSplitEl.hidden = !isChat;
    dom.secondaryHostEl.hidden = !isSecondary;
    dom.personalizationHostEl.hidden = !isPersonal;
    if (dom.bridgeHostEl) dom.bridgeHostEl.hidden = !isBridgeView;
    dom.adminHostEl.hidden = !isAdminView;

    // Trigger smooth one-shot enter animation ONLY on actual top-level view switches (zero white flash!)
    if (lastVisibleTopView !== view) {
      const targetEl = isChat
        ? dom.workspaceSplitEl
        : isSecondary
          ? dom.secondaryHostEl
          : isPersonal
            ? dom.personalizationHostEl
            : isBridgeView
              ? dom.bridgeHostEl
              : isAdminView
                ? dom.adminHostEl
                : null;
      if (targetEl && lastVisibleTopView) {
        targetEl.classList.remove("gem-view-enter");
        void targetEl.offsetWidth;
        targetEl.classList.add("gem-view-enter");
        targetEl.addEventListener(
          "animationend",
          () => targetEl.classList.remove("gem-view-enter"),
          { once: true },
        );
      }
      lastVisibleTopView = view;
    }

    if (dom.chatPaneEl) {
      dom.chatPaneEl.setAttribute("data-mode", mode);
    }
    if (dom.zeroTitleEl) {
      dom.zeroTitleEl.textContent = mode === "task" ? AUTH_COPY.taskGreeting : AUTH_COPY.chatGreeting;
    }
    if (dom.desktopSuggestionsEl) {
      const hasMessages = currentTurns.length > 0 || convLoading || Boolean(chatErrorState);
      dom.desktopSuggestionsEl.hidden = hasMessages || mode !== "task";
    }

    // 1:1 复刻官网移动端顶栏：Chat 与 Images 均显示 Gemini <Model> ⌄，Library 仅显示 Gemini
    if (isChat || isImages || isLibrary) {
      dom.mobileBrandSpan.textContent = "Gemini";
    } else {
      dom.mobileBrandSpan.textContent = VIEW_TITLE_MAP[view] || "Gemini";
    }
    if (dom.mobileModelSubWrap && dom.mobileModelNameSpan) {
      const availableModels = resolveAvailableModels(state.models, state.mode);
      const activeModel =
        availableModels.find((m) => m.id === state.model) ||
        availableModels.find((m) => m.id === "neon") ||
        availableModels[0] ||
        null;
      dom.mobileModelNameSpan.textContent = activeModel?.triggerLabel || "Neon";
      dom.mobileModelSubWrap.hidden = !(isChat || isImages);
    }

    syncMobileAvatar(state);

    // 1:1 复刻官网：零态（无论 Chat 还是 Task）绝不显示 [Computer] 与 [Getting started] 胶囊！
    // 仅在已有对话或正在运行的 Task 轮次中按真实状态展示 [Computer] 与进度胶囊。
    const hasComputerUse = Boolean(activeConvTaskMeta?.hasComputerUse);
    const stepText = hasActiveThread ? String(activeConvTaskMeta?.planStatusText || "").trim() : "";
    const showTaskShortcut =
      isChat && hasActiveThread && (Boolean(state.taskPanelState?.open) || hasComputerUse);
    const showTempShortcut = isChat && (!hasActiveThread || Boolean(state.isTemporary));

    // Desktop top-right controls (including Session ID Plan A Route Badge)
    const routeBadgeLabel =
      isChat && hasActiveThread && !state.isTemporary && activeConvRouteMeta
        ? formatRouteBadgeLabel(activeConvRouteMeta)
        : "";
    if (dom.desktopRouteBadgeBtn) {
      dom.desktopRouteBadgeBtn.textContent = routeBadgeLabel;
      dom.desktopRouteBadgeBtn.hidden = !routeBadgeLabel;
    }
    dom.desktopTaskBtn.hidden = !showTaskShortcut;
    if (dom.desktopStepPillEl) {
      dom.desktopStepPillEl.textContent = stepText;
      dom.desktopStepPillEl.hidden = !isChat || !hasActiveThread || !stepText;
    }
    if (dom.desktopConvMenuBtn) {
      dom.desktopConvMenuBtn.hidden = !isChat || !hasActiveThread;
    }
    dom.desktopTempBtn.hidden = !showTempShortcut;
    dom.desktopTempBtn.classList.toggle("is-active", Boolean(state.isTemporary));
    dom.desktopAdminBtn.hidden = true;
    dom.desktopTopRightEl.hidden =
      Boolean(dom.desktopRouteBadgeBtn?.hidden) &&
      dom.desktopTaskBtn.hidden &&
      Boolean(dom.desktopStepPillEl?.hidden) &&
      Boolean(dom.desktopConvMenuBtn?.hidden) &&
      dom.desktopTempBtn.hidden;

    // Mobile header right controls (Images/Library 顶部右侧完全留白 1:1 复刻官网)
    const hideMobileRightOnCleanViews = isImages || isLibrary;
    if (dom.mobileRouteBadgeBtn) {
      const mobileShortLabel =
        routeBadgeLabel && activeConvRouteMeta
          ? `${activeConvRouteMeta.activeSlotName || "槽位"} #${activeConvRouteMeta.upstreamConvId || activeConvRouteMeta.localConvId || ""}`
          : "";
      dom.mobileRouteBadgeBtn.textContent = mobileShortLabel;
      dom.mobileRouteBadgeBtn.hidden = hideMobileRightOnCleanViews || !mobileShortLabel;
    }
    if (dom.mobileTempBtn) {
      dom.mobileTempBtn.hidden = hideMobileRightOnCleanViews || !showTempShortcut;
      dom.mobileTempBtn.classList.toggle("is-active", Boolean(state.isTemporary));
    }
    if (dom.mobileNewChatBtn) {
      dom.mobileNewChatBtn.hidden = hideMobileRightOnCleanViews || (isChat && !hasActiveThread);
    }
    dom.mobileTaskBtn.hidden = hideMobileRightOnCleanViews || !showTaskShortcut;
    if (dom.mobileStepPillEl) {
      dom.mobileStepPillEl.textContent = stepText;
      dom.mobileStepPillEl.hidden = hideMobileRightOnCleanViews || !isChat || !hasActiveThread || !stepText;
    }
    if (dom.mobileConvMenuBtn) {
      dom.mobileConvMenuBtn.hidden = hideMobileRightOnCleanViews || !isChat || !hasActiveThread;
    }
    if (dom.mobileAvatarBtn) {
      dom.mobileAvatarBtn.hidden = hideMobileRightOnCleanViews || (isChat && hasActiveThread);
    }

    dom.ambientGlowEl.classList.toggle("mode-task", state.mode === "task");
    dom.ambientGlowEl.classList.toggle("view-flat", !isChat && view !== "daily-brief");

    renderActiveGemBadge(state);
    renderSlotStatusBanner(state);
    syncPanelHostVisibility();
  }

  function openTaskPanelForCurrentChat(cidOverride = "") {
    if (!taskPanel) return;
    const st = appStore.getState();
    const targetCid = String(cidOverride || st.cid || "").trim();
    taskPanel.open({ cid: targetCid });
    syncPanelHostVisibility();
  }

  async function openCanvasInDrawer(canvasPayload = {}) {
    const drawer = await ensureCanvasDrawer();
    if (!drawer) return;
    const st = appStore.getState();
    await drawer.open(canvasPayload, {
      cid: canvasPayload?.cid || st.cid || "",
      isTemporary: Boolean(st.isTemporary),
    });
    syncPanelHostVisibility();
  }

  async function openCanvasFromLibrary(arg = {}) {
    const item = arg?.canvas || arg?.item || arg || {};
    const cid = String(arg?.cid || item?.cid || "").trim();
    if (cid) {
      await openConversation(cid);
    } else {
      activateView("chat");
    }
    openCanvasInDrawer({
      canvasId: item.canvasId || item.id || `canvas_${Date.now()}`,
      title: item.title || UI_COPY.canvasMedia.openCanvas,
      language: item.language || "",
      kind: item.kind || "document",
      content: item.content || "",
      isInteractive: Boolean(item.isInteractive),
      cid,
    });
  }

  function remixMediaInImagesStudio(mediaItem) {
    if (!mediaItem) return;
    activateView("images", { referenceImage: mediaItem });
  }

  function startChatWithGem(arg) {
    if (!arg) return;
    const gem = arg?.gem || arg;
    const gemId = arg?.gemId || gem?.id || gem?.gemId || null;
    const gemName = gem?.name || gem?.title || "";
    activeGemName = String(gemName || "").trim();
    appStore.setActiveGem(gemId);
    resetToNewChat({ isTemporary: false, tempId: null, keepGem: true, fromHistory: true });
    activateView("chat");
  }

  function handleNotebookAttached(arg = {}) {
    const cid = String(arg?.cid || "").trim();
    if (cid && cid !== appStore.getState().cid) {
      void openConversation(cid);
    } else {
      activateView("chat");
    }
  }

  function openRemoteLoginPopup(slotId, slotName = "", nodeId = "") {
    const cleanSlotId = String(slotId || "").trim();
    if (!cleanSlotId) return;
    const cleanSlotName = String(slotName || "").trim();
    const cleanNodeId = String(nodeId || "").trim();
    const targetHash = buildRemoteLoginHash(cleanSlotId, cleanSlotName, cleanNodeId);
    const url = `${window.location.origin}${window.location.pathname}${targetHash}`;
    const popup = window.open(
      url,
      `gemini_remote_login_${cleanNodeId ? `${cleanNodeId}_` : ""}${cleanSlotId}`,
      "width=1120,height=800,resizable=yes",
    );
    if (!popup) {
      if (window.location.hash === targetHash) {
        void mountRemoteLoginRoute(cleanSlotId, cleanSlotName, cleanNodeId);
      } else {
        window.location.hash = targetHash;
      }
    }
  }

  function resetToNewChat({ isTemporary = false, tempId = null, keepGem = false, fromHistory = false } = {}) {
    const prevView = appStore.getState().view;
    abortActiveChatStreamOnly({ keepRunningInBackground: Boolean(activeChatStream) });
    abortConvLoad();
    activeConvTaskMeta = null;
    activeConvRouteMeta = null;
    routeBadgeCtrl.close();
    chatErrorState = null;
    lastFailedSubmitPayload = null;
    if (!keepGem) {
      activeGemName = "";
      appStore.setActiveGem(null);
    }
    if (autoImageToolActive) {
      autoImageToolActive = false;
      appStore.setTools(appStore.getState().tools.filter((t) => t !== "image_gen"));
    }
    appStore.startNewConversation({ temporary: isTemporary, tempId });
    const effectiveTempId = appStore.getState().tempId;
    turnRenderer?.setConversation?.({
      cid: isTemporary ? (effectiveTempId || "") : "",
      isTemporary,
      turns: [],
    });
    composerCtrl?.syncFromConversation?.({
      cid: isTemporary ? (effectiveTempId || "") : "",
      isTemporary,
      tempId: effectiveTempId,
    });
    renderChatErrorBar();
    syncChatEmptyState([]);
    syncViewVisibility(appStore.getState());
    updateHashSilently("#/chat", { push: !fromHistory });
    if (prevView === "admin") {
      void refreshSlotStatus({ force: true });
    }
  }

  async function openConversation(cid, { fromHistory = false } = {}) {
    const cleanCid = String(cid || "").trim();
    if (!cleanCid) {
      resetToNewChat({ fromHistory });
      return;
    }
    if (cleanCid.startsWith("__pending__")) {
      const reqId = cleanCid.slice("__pending__".length).trim();
      if (!reqId) return;
      // Already attached to this exact pending stream: just ensure chat view + URL
      if (activeChatStream?.requestId === reqId) {
        if (appStore.getState().view !== "chat") {
          appStore.setView("chat");
        }
        updateHashSilently(activeChatStream.cid ? buildAppHash("chat", activeChatStream.cid) : "#/chat", {
          push: !fromHistory,
        });
        syncViewVisibility(appStore.getState());
        return;
      }

      const detachedMeta = detachedPendingJobs.get(reqId) || null;
      if (detachedMeta?.cid) {
        return await openConversation(detachedMeta.cid, { fromHistory });
      }

      // Query lightweight server job status to either jump to real cid or re-attach live before cid arrives
      if (typeof api.getChatStreamStatus === "function") {
        try {
          const statusRes = await api.getChatStreamStatus(reqId);
          const resolvedCid = String(statusRes?.cid || "").trim();
          if (resolvedCid) {
            if (detachedMeta) detachedMeta.cid = resolvedCid;
            appStore.recordOwnedCid?.(resolvedCid);
            if (statusRes?.mode || statusRes?.model || detachedMeta?.mode || detachedMeta?.model) {
              appStore.recordConversationPrefs?.(resolvedCid, {
                mode: statusRes?.mode || detachedMeta?.mode || "chat",
                model: statusRes?.model || detachedMeta?.model || "",
              });
            }
            upsertSidebarOptimisticItem({
              cid: resolvedCid,
              replaceCid: cleanCid,
              title: detachedMeta?.title || statusRes?.provisionalTitle || "新对话",
              isGenerating: Boolean(statusRes?.isGenerating),
              activeRequestId: statusRes?.isGenerating ? reqId : "",
              moveToTop: false,
            });
            return await openConversation(resolvedCid, { fromHistory });
          }

          if (statusRes && !statusRes.done && !statusRes.stopping) {
            abortActiveChatStreamOnly({ keepRunningInBackground: Boolean(activeChatStream) });
            abortConvLoad();
            activeConvTaskMeta =
              (statusRes.mode || detachedMeta?.mode) === "task"
                ? { hasComputerUse: false, planStatusText: "Getting started", pendingConfirmation: false }
                : null;
            chatErrorState = null;
            lastFailedSubmitPayload = null;
            appStore.setView("chat");
            appStore.startNewConversation({ temporary: false });
            const targetMode = String(statusRes.mode || detachedMeta?.mode || "").trim();
            const targetModel = String(statusRes.model || detachedMeta?.model || "").trim();
            if (targetMode && appStore.getState().mode !== targetMode) appStore.setMode(targetMode);
            if (targetModel && appStore.getState().model !== targetModel) appStore.setModel(targetModel);
            updateHashSilently("#/chat", { push: !fromHistory });
            const promptText = String(detachedMeta?.prompt || statusRes.provisionalTitle || "").trim();
            const existingTurns = promptText
              ? [
                  {
                    turnIndex: 0,
                    role: "user",
                    markdown: promptText,
                    userAttachments: [],
                    turnActions: { canEdit: true },
                  },
                ]
              : [];
            turnRenderer?.setConversation?.({ cid: "", isTemporary: false, turns: existingTurns });
            composerCtrl?.syncFromConversation?.({ cid: "", isTemporary: false, tempId: null });
            renderChatErrorBar();
            syncViewVisibility(appStore.getState());
            attachToBackgroundStream({
              cid: "",
              requestId: reqId,
              existingTurns,
              prompt: promptText,
              mode: targetMode || "chat",
              model: targetModel,
              useStudioImageEndpoint: Boolean(detachedMeta?.useStudioImageEndpoint),
            });
            return;
          }

          // Job done without cid or stopped: clean up orphan pending row & refresh sidebar
          detachedPendingJobs.delete(reqId);
          clearSidebarGeneratingState({ requestId: reqId, removeOrphanPending: true });
          void sidebarCtrl?.loadConversations?.({ force: true, silent: true });
          return;
        } catch (err) {
          if (Number(err?.status) === 404) {
            detachedPendingJobs.delete(reqId);
            clearSidebarGeneratingState({ requestId: reqId, removeOrphanPending: true });
            void sidebarCtrl?.loadConversations?.({ force: true, silent: true });
          }
          return;
        }
      }
      return;
    }

    // If user switches away while a background stream is running (EVEN before its cid arrived!),
    // track it in detachedPendingJobs and keep background poller alive so its real cid & completion sync cleanly!
    const shouldKeepBg = Boolean(activeChatStream && (!activeChatStream.cid || activeChatStream.cid !== cleanCid));
    abortActiveChatStreamOnly({ keepRunningInBackground: shouldKeepBg });
    abortConvLoad();
    activeConvTaskMeta = null;
    activeConvRouteMeta = null;
    routeBadgeCtrl.close();
    chatErrorState = null;
    lastFailedSubmitPayload = null;

    const myEpoch = ++convLoadEpoch;
    const ctrl = new AbortController();
    convLoadController = ctrl;
    convLoading = true;

    const curSt = appStore.getState();
    const prevView = curSt.view;
    if (curSt.view !== "chat") {
      appStore.setView("chat");
      if (prevView === "admin") {
        void refreshSlotStatus({ force: true });
      }
    }
    if (curSt.cid !== cleanCid || curSt.isTemporary) {
      appStore.setActiveConversation(cleanCid, { isTemporary: false, tempId: null });
    }
    updateHashSilently(buildAppHash("chat", cleanCid), { push: !fromHistory });
    turnRenderer?.setConversation?.({ cid: cleanCid, isTemporary: false, turns: [] });
    composerCtrl?.syncFromConversation?.({ cid: cleanCid, isTemporary: false, tempId: null });
    renderChatErrorBar();
    syncChatEmptyState([]);
    syncViewVisibility(appStore.getState());

    try {
      const data = await api.getConversation(cleanCid, { signal: ctrl.signal });
      if (myEpoch !== convLoadEpoch || ctrl.signal.aborted) return;
      activeConvRouteMeta = data?.routeMeta && typeof data.routeMeta === "object" ? data.routeMeta : null;
      const turns = Array.isArray(data?.turns) ? data.turns : [];
      const rawTaskMeta =
        data?.taskMeta && typeof data.taskMeta === "object" ? { ...data.taskMeta } : {};
      const lastGoalLabel =
        [...turns]
          .reverse()
          .find((t) => t?.role === "model" && t?.goalStatus?.label)?.goalStatus?.label || "";
      const hasTaskSteps = turns.some(
        (t) => t?.role === "model" && Array.isArray(t?.thinking?.steps) && t.thinking.steps.length > 0,
      );
      const hasPendingCard = computeAwaitingConfirmation(turns);
      const hasComputerUse = Boolean(rawTaskMeta.hasComputerUse);
      const planStatusText = String(rawTaskMeta.planStatusText || lastGoalLabel || "").trim();
      const hasTaskSignals = Boolean(
        hasComputerUse || planStatusText || rawTaskMeta.pendingConfirmation || hasPendingCard || hasTaskSteps,
      );
      activeConvTaskMeta = hasTaskSignals
        ? {
            ...rawTaskMeta,
            hasComputerUse,
            planStatusText,
            pendingConfirmation: Boolean(rawTaskMeta.pendingConfirmation || hasPendingCard),
          }
        : null;

      // Restore conversation's real model & mode (fixes Bug #1: Task/Neon resetting to Hydrogen on refresh!)
      const savedPrefs = appStore.getConversationPrefs?.(cleanCid) || null;
      const detectedMode =
        data?.mode === "task" || data?.taskMeta?.mode === "task" || hasTaskSignals
          ? "task"
          : savedPrefs?.mode === "task"
            ? "task"
            : data?.mode === "chat"
              ? "chat"
              : "";
      const detectedModel = String(
        data?.model || data?.taskMeta?.model || savedPrefs?.model || "",
      ).trim();
      if (detectedMode && appStore.getState().mode !== detectedMode) {
        appStore.setMode(detectedMode);
      }
      if (detectedModel && appStore.getState().model !== detectedModel) {
        appStore.setModel(detectedModel);
      }
      if (detectedMode || detectedModel) {
        appStore.recordConversationPrefs?.(cleanCid, { mode: detectedMode, model: detectedModel });
      }

      if (!data?.readOnlyShared) {
        appStore.recordOwnedCid?.(cleanCid);
      }
      convLoading = false;
      const hasGeneratedImages = turns.some(
        (t) =>
          t?.role === "model" &&
          Array.isArray(t?.media) &&
          t.media.some(
            (m) =>
              m?.kind === "image" &&
              (Boolean(m?.prompt) || Number(m?.width) >= 128),
          ),
      );
      const isMobileViewport = typeof window !== "undefined" && Number(window.innerWidth) <= 768;
      if (hasGeneratedImages && !isMobileViewport && appStore.getState().mode !== "task") {
        if (!appStore.getState().tools.includes("image_gen")) {
          autoImageToolActive = true;
          appStore.setTools([...appStore.getState().tools, "image_gen"]);
        }
      } else if (autoImageToolActive) {
        autoImageToolActive = false;
        appStore.setTools(appStore.getState().tools.filter((t) => t !== "image_gen"));
      }
      appStore.setActiveTurns(turns);
      turnRenderer?.setConversation?.({ cid: cleanCid, isTemporary: false, turns });
      syncChatEmptyState(turns);
      syncViewVisibility(appStore.getState());
      scrollChatToBottom({ force: true });

      // 若该会话仍在服务端后台运行（例如发布后关闭/刷新浏览器再重新打开），自动重连只读 SSE 续收实时进度！
      const resumeReqId = String(data?.activeRequestId || "").trim();
      if (resumeReqId && data?.isUpstreamGenerating && typeof api.resumeChatStream === "function") {
        if (resumeReqId.startsWith("watch_")) {
          attachToWatchStream(cleanCid, resumeReqId);
        } else {
          attachToBackgroundStream({
            cid: cleanCid,
            requestId: resumeReqId,
            existingTurns: turns,
            mode: detectedMode || appStore.getState().mode || "chat",
            model: detectedModel || appStore.getState().model || "",
          });
        }
      } else {
        // Ensure stale sidebar spinner clears if backend confirmed this conversation is no longer generating
        clearSidebarGeneratingState({ cid: cleanCid, removeOrphanPending: false });
      }
    } catch (err) {
      if (myEpoch !== convLoadEpoch || ctrl.signal.aborted || err?.name === "AbortError" || err?.code === "ABORT_ERR" || err?.cancelled) return;
      convLoading = false;
      if (Number(err?.status) === 403 || String(err?.code || "").toUpperCase() === "FORBIDDEN") {
        appStore.removeOwnedCid?.(cleanCid);
        overlayManager.toast(AUTH_COPY.conversationNoAccess, { type: "error" });
        resetToNewChat({ fromHistory: true });
        return;
      }
      const translated = translateError(err, { role: appStore.getState().role });
      chatErrorState = {
        message: translated.message,
        canRetry: true,
        retryAction: () => {
          void openConversation(cleanCid, { fromHistory: true });
        },
      };
      renderChatErrorBar();
      syncChatEmptyState();
    } finally {
      if (convLoadController === ctrl) {
        convLoadController = null;
      }
    }
  }

  function activateView(rawView, params = {}, { fromHistory = false } = {}) {
    const view = rawView === "personalization" ? "saved-info" : rawView;
    const st = appStore.getState();
    const prevView = st.view;

    if (view === "admin" && st.role !== "admin") {
      overlayManager.toast(AUTH_COPY.unauthorizedPage, { type: "error" });
      appStore.setView("chat");
      updateHashSilently("#/chat", { push: false });
      return;
    }

    if (view === "bridge" && !isDesktopAppBridgeAvailable(window)) {
      appStore.setView("chat");
      updateHashSilently("#/chat", { push: false });
      return;
    }

    if (view !== "chat") {
      // Detach any active chat stream into background poller & abort any pending conversation fetch
      // so leaving immediately after submitting NEVER allows stale SSE/cid adoption to hijack the URL!
      abortActiveChatStreamOnly({ keepRunningInBackground: Boolean(activeChatStream) });
      abortConvLoad();
      appStore.clearQueueState();
      appStore.endStream("");
      taskPanel?.handleRouteLeave?.();
    }

    appStore.setView(view, params);
    updateHashSilently(buildAppHash(view, view === "chat" ? appStore.getState().cid : ""), {
      push: !fromHistory,
    });

    if (prevView === "admin" && view !== "admin") {
      void refreshSlotStatus({ force: true });
    }

    if (SECONDARY_VIEWS.includes(view)) {
      void secondaryViewsCtrl?.setView?.(view, params);
      if (view === "library") {
        void secondaryViewsCtrl?.loadLibrary?.();
      } else if (view === "images") {
        void secondaryViewsCtrl?.loadImagesStudio?.();
      } else if (view === "scheduled") {
        const hasUnread = Number(appStore.getState().unreadScheduledCount) > 0;
        void secondaryViewsCtrl?.loadScheduledTasks?.({ force: hasUnread });
      } else if (view === "daily-brief") {
        void secondaryViewsCtrl?.loadDailyBrief?.();
      }
    } else if (PERSONALIZATION_VIEWS.includes(view)) {
      void ensurePersonalizationViews().then((ctrl) => {
        if (!ctrl || appStore.getState().view !== view) return;
        void ctrl.setView?.(view);
        if (view === "gems") {
          void ctrl.loadGems?.();
        } else if (view === "saved-info") {
          void ctrl.loadSavedInfo?.();
        } else if (view === "extensions") {
          void ctrl.loadExtensions?.();
        } else if (view === "notebooks") {
          void ctrl.loadNotebooks?.();
        }
      });
    } else if (view === "bridge") {
      void ensureBridgeSettingsView().then((ctrl) => {
        if (!ctrl || appStore.getState().view !== "bridge") return;
        void ctrl.mount?.(dom.bridgeHostEl);
      });
    } else if (view === "admin") {
      void ensureAdminConsole().then((ctrl) => {
        if (!ctrl || appStore.getState().view !== "admin") return;
        void ctrl.mount?.(dom.adminHostEl);
      });
    }

    syncViewVisibility(appStore.getState());
  }

  function deriveOptimisticTitle(prompt = "") {
    const clean = String(prompt ?? "").replace(/\s+/g, " ").trim();
    if (!clean) return "新对话";
    return clean.length > 36 ? `${clean.slice(0, 36)}…` : clean;
  }

  function upsertSidebarOptimisticItem({
    cid = "",
    replaceCid = "",
    title = "",
    isGenerating = false,
    activeRequestId = "",
    moveToTop = true,
  } = {}) {
    const targetCid = String(cid || "").trim();
    if (!targetCid) return;
    const st = appStore.getState();
    const pinned = Array.isArray(st.pinnedConversations) ? [...st.pinnedConversations] : [];
    const items = Array.isArray(st.conversations) ? [...st.conversations] : [];
    const oldCid = String(replaceCid || "").trim();

    const pinnedIdx = pinned.findIndex((c) => c?.cid === targetCid || (oldCid && c?.cid === oldCid));
    if (pinnedIdx >= 0) {
      const prev = pinned[pinnedIdx];
      pinned[pinnedIdx] = {
        ...prev,
        cid: targetCid,
        title: title && (!prev.title || /^(untitled chat|未命名对话|新对话)$/i.test(prev.title)) ? title : prev.title,
        isGenerating: Boolean(isGenerating),
        activeRequestId: isGenerating ? activeRequestId || prev.activeRequestId || "" : "",
      };
      appStore.setConversations({
        items,
        pinnedItems: pinned,
        nextCursor: st.conversationsCursor,
        hasMore: st.conversationsHasMore,
        append: false,
      });
      return;
    }

    const existingIdx = items.findIndex((c) => c?.cid === targetCid || (oldCid && c?.cid === oldCid));
    const prev = existingIdx >= 0 ? items[existingIdx] : null;
    const nextItem = {
      ...(prev || {}),
      cid: targetCid,
      id: targetCid,
      title:
        prev?.title && !/^(untitled chat|未命名对话|新对话)$/i.test(String(prev.title).trim())
          ? prev.title
          : title || prev?.title || "新对话",
      pinned: false,
      updatedAt: moveToTop ? Date.now() : (prev?.updatedAt || Date.now()),
      isGenerating: Boolean(isGenerating),
      activeRequestId: isGenerating ? activeRequestId || prev?.activeRequestId || "" : "",
    };
    let nextItems;
    if (!moveToTop && existingIdx >= 0) {
      nextItems = items
        .map((c, idx) => (idx === existingIdx ? nextItem : c))
        .filter((c, idx) => idx === existingIdx || (c?.cid !== targetCid && (!oldCid || c?.cid !== oldCid)));
    } else {
      nextItems = items.filter((c) => c?.cid !== targetCid && (!oldCid || c?.cid !== oldCid));
      nextItems.unshift(nextItem);
    }
    appStore.setConversations({
      items: nextItems,
      pinnedItems: pinned,
      nextCursor: st.conversationsCursor,
      hasMore: st.conversationsHasMore,
      append: false,
    });
  }

  function applyLiveConversationSync(syncData = {}) {
    if (!syncData || typeof syncData !== "object" || !turnRenderer) return;
    const st = appStore.getState();
    const targetCid = String(syncData.cid || "").trim();
    if (!targetCid || st.view !== "chat" || String(st.cid || "") !== targetCid) return;

    const incomingTurns = Array.isArray(syncData.turns) ? syncData.turns : null;
    if (incomingTurns && incomingTurns.length > 0) {
      turnRenderer.setTurns(incomingTurns, { cid: targetCid });
      appStore.setActiveTurns(incomingTurns);
    }

    const rawTaskMeta = syncData.taskMeta && typeof syncData.taskMeta === "object" ? syncData.taskMeta : null;
    const isGenerating = Boolean(syncData.isUpstreamGenerating);
    lastTaskPanelObservedGenerating = isGenerating;

    const turnsForMeta = incomingTurns || turnRenderer.getTurns() || [];
    const hasPendingCard = computeAwaitingConfirmation(turnsForMeta);
    const hasSteps = turnsForMeta.some(
      (t) => t?.role === "model" && Array.isArray(t?.thinking?.steps) && t.thinking.steps.length > 0,
    );
    const planStatusText = String(
      rawTaskMeta?.planStatusText ||
        syncData.planStatusText ||
        (isGenerating ? activeConvTaskMeta?.planStatusText || "Thinking..." : activeConvTaskMeta?.planStatusText || ""),
    ).trim();
    const hasComputerUse = Boolean(
      rawTaskMeta && Object.prototype.hasOwnProperty.call(rawTaskMeta, "hasComputerUse")
        ? rawTaskMeta.hasComputerUse
        : activeConvTaskMeta?.hasComputerUse,
    );
    if (hasComputerUse || planStatusText || hasPendingCard || hasSteps) {
      activeConvTaskMeta = {
        ...(activeConvTaskMeta || {}),
        ...(rawTaskMeta || {}),
        hasComputerUse,
        planStatusText: hasPendingCard
          ? planStatusText || "Waiting for your input"
          : isGenerating
            ? planStatusText || "Getting started"
            : planStatusText || "Complete",
        pendingConfirmation: Boolean(rawTaskMeta?.pendingConfirmation || hasPendingCard),
      };
    }

    if (isGenerating) {
      upsertSidebarOptimisticItem({
        cid: targetCid,
        title: String(syncData.title || "").trim(),
        isGenerating: true,
        activeRequestId: String(syncData.requestId || activeWatchStream?.requestId || "").trim(),
        moveToTop: false,
      });
    } else {
      clearSidebarGeneratingState({
        cid: targetCid,
        requestId: String(syncData.requestId || "").trim(),
        removeOrphanPending: false,
      });
    }

    syncChatEmptyState(turnsForMeta);
    syncViewVisibility(appStore.getState());
    scrollChatToBottom({ force: false });
  }

  function attachToWatchStream(cid, watchRequestId) {
    const cleanCid = String(cid || "").trim();
    const reqId = String(watchRequestId || "").trim();
    if (!cleanCid || !reqId || typeof api.resumeChatStream !== "function") return;
    if (activeWatchStream?.requestId === reqId && activeWatchStream?.cid === cleanCid) return;
    if (activeChatStream?.requestId === reqId) return;

    abortActiveWatchStream();
    const watchRecord = { handle: null, requestId: reqId, cid: cleanCid };
    activeWatchStream = watchRecord;
    lastTaskPanelObservedGenerating = true;

    upsertSidebarOptimisticItem({
      cid: cleanCid,
      isGenerating: true,
      activeRequestId: reqId,
      moveToTop: false,
    });

    const handle = api.resumeChatStream(reqId, {
      afterSeq: 0,
      validateEvent: (data) => {
        if (activeWatchStream?.requestId !== reqId) return false;
        const st = appStore.getState();
        if (st.view !== "chat" || String(st.cid || "") !== cleanCid) return false;
        if (data?.cid && String(data.cid).trim() !== cleanCid) return false;
        return true;
      },
      onEvent: (frame) => {
        if (activeWatchStream?.requestId !== reqId) return;
        const ev = String(frame?.event || "").toLowerCase();
        const data = frame?.data && typeof frame.data === "object" ? frame.data : {};
        if (ev === "route_meta") {
          if (data?.routeMeta && typeof data.routeMeta === "object") {
            activeConvRouteMeta = data.routeMeta;
            if (routeBadgeCtrl.isOpen()) routeBadgeCtrl.close();
            syncViewVisibility(appStore.getState());
          }
          return;
        }
        if (ev === "bridge_call") {
          appStore.updateStreamPhase(
            "streaming",
            `正在调用本机 ${data?.deviceName || "Windows"} 执行 ${data?.action || "bridge"}…`
          );
          return;
        }
        if (ev === "bridge_result") {
          appStore.updateStreamPhase(
            "streaming",
            `本机 ${data?.action || "bridge"} 已返回（${data?.status || "ok"}），继续生成中…`
          );
          return;
        }
        if (ev === "auto_approved") {
          const curTurns = turnRenderer?.getTurns?.() || [];
          const targetIdx =
            Number.isInteger(data?.turnIndex) && data.turnIndex >= 0
              ? data.turnIndex
              : (() => {
                  for (let i = curTurns.length - 1; i >= 0; i -= 1) {
                    if (curTurns[i]?.role === "model") return curTurns[i].turnIndex;
                  }
                  return -1;
                })();
          if (targetIdx >= 0) {
            turnRenderer.applyStreamEvent(targetIdx, "auto_approved", data);
          }
          if (activeConvTaskMeta?.pendingConfirmation) {
            activeConvTaskMeta = {
              ...activeConvTaskMeta,
              pendingConfirmation: false,
            };
          }
          syncChatEmptyState();
          syncViewVisibility(appStore.getState());
          return;
        }
        if (ev === "status") {
          if (data?.message) {
            appStore.updateStreamPhase("streaming", String(data.message));
          }
          return;
        }
        if (ev === "conversation_sync") {
          applyLiveConversationSync({ ...data, cid: cleanCid, requestId: reqId });
          return;
        }
        if (ev === "done") {
          activeWatchStream = null;
          lastTaskPanelObservedGenerating = false;
          clearSidebarGeneratingState({ cid: cleanCid, requestId: reqId, removeOrphanPending: false });
          const curTurns = turnRenderer?.getTurns?.() || [];
          const hasPending = computeAwaitingConfirmation(curTurns);
          if (activeConvTaskMeta) {
            activeConvTaskMeta = {
              ...activeConvTaskMeta,
              planStatusText: data?.stopped
                ? ""
                : hasPending
                  ? "Waiting for your input"
                  : activeConvTaskMeta.planStatusText && !/^getting started$|^thinking/i.test(activeConvTaskMeta.planStatusText)
                    ? activeConvTaskMeta.planStatusText
                    : "Complete",
              pendingConfirmation: hasPending && !data?.stopped,
            };
          }
          syncChatEmptyState(curTurns);
          syncViewVisibility(appStore.getState());
          void sidebarCtrl?.loadConversations?.({ force: true, silent: true });
        }
      },
      onError: () => {
        if (activeWatchStream?.requestId === reqId) {
          activeWatchStream = null;
          lastTaskPanelObservedGenerating = false;
          clearSidebarGeneratingState({ cid: cleanCid, requestId: reqId, removeOrphanPending: false });
        }
      },
      onDone: () => {
        if (activeWatchStream?.requestId === reqId) {
          activeWatchStream = null;
          lastTaskPanelObservedGenerating = false;
          clearSidebarGeneratingState({ cid: cleanCid, requestId: reqId, removeOrphanPending: false });
        }
      },
    });
    watchRecord.handle = handle;
  }

  function attachToBackgroundStream({
    cid = "",
    requestId = "",
    existingTurns = [],
    prompt = "",
    mode = "",
    model = "",
    useStudioImageEndpoint = false,
  } = {}) {
    const cleanCid = String(cid || "").trim();
    const reqId = String(requestId || "").trim();
    if (!reqId || !turnRenderer) return;
    detachedPendingJobs.delete(reqId);
    const st = appStore.getState();
    const userId = String(st.user?.id || "").trim();
    const prevTurns = Array.isArray(existingTurns) ? [...existingTurns] : turnRenderer.getTurns();
    let modelTurnIndex = -1;
    const lastTurn = prevTurns.length > 0 ? prevTurns[prevTurns.length - 1] : null;
    if (lastTurn && lastTurn.role === "model") {
      modelTurnIndex = Number(lastTurn.turnIndex);
      prevTurns[prevTurns.length - 1] = { ...lastTurn, isStreaming: true, stopped: false };
    } else {
      modelTurnIndex =
        prevTurns.length > 0 ? Math.max(...prevTurns.map((t) => Number(t.turnIndex) || 0)) + 1 : 1;
      prevTurns.push({
        turnIndex: modelTurnIndex,
        role: "model",
        markdown: "",
        isStreaming: true,
        stopped: false,
        thinking: activeConvTaskMeta?.hasComputerUse || mode === "task"
          ? { title: "Thinking it through...", text: "", steps: [], durationSec: 0, isThinking: true }
          : { title: "", text: "", steps: [], durationSec: 0, isThinking: false },
        citations: [],
        richCards: [],
        media: [],
        canvases: [],
        turnActions: { canRedo: true, canModify: true, canShare: true, canListen: true },
      });
    }
    let currentStreamCid = cleanCid;
    const pendingSidebarCid = cleanCid || `__pending__${reqId}`;
    const provisionalTitle = prompt ? deriveOptimisticTitle(prompt) : "";
    const isTaskStream = Boolean(mode === "task" || activeConvTaskMeta?.hasComputerUse);

    turnRenderer.setTurns(prevTurns, { cid: currentStreamCid });
    appStore.setActiveTurns(prevTurns);
    syncChatEmptyState(prevTurns);

    appStore.beginStream({
      userId,
      cid: currentStreamCid,
      requestId: reqId,
      statusText: UI_COPY.streaming.generatingReply,
    });
    upsertSidebarOptimisticItem({
      cid: pendingSidebarCid,
      title: provisionalTitle,
      isGenerating: true,
      activeRequestId: reqId,
      moveToTop: !cleanCid,
    });

    const streamRecord = {
      handle: null,
      requestId: reqId,
      cid: currentStreamCid,
      modelTurnIndex,
      prompt: prompt || "",
      mode: mode || appStore.getState().mode || "chat",
      model: model || appStore.getState().model || "",
      startedAt: Date.now(),
      useStudioImageEndpoint: Boolean(useStudioImageEndpoint),
      lastPayload: null,
    };
    activeChatStream = streamRecord;

    const streamHandle = api.resumeChatStream(reqId, {
      afterSeq: 0,
      validateEvent: (data) => {
        if (activeChatStream?.requestId !== reqId) return false;
        if (!currentStreamCid && data?.cid) {
          const adopted = appStore.adoptActiveStreamCid(data.userId || userId, data.cid, data.requestId || reqId);
          if (adopted) {
            currentStreamCid = String(data.cid).trim();
            appStore.recordOwnedCid?.(currentStreamCid);
            appStore.recordConversationPrefs?.(currentStreamCid, {
              mode: mode || appStore.getState().mode,
              model: model || appStore.getState().model,
            });
            upsertSidebarOptimisticItem({
              cid: currentStreamCid,
              replaceCid: pendingSidebarCid,
              title: provisionalTitle,
              isGenerating: true,
              activeRequestId: reqId,
              moveToTop: false,
            });
            if (activeChatStream && activeChatStream.requestId === reqId) {
              activeChatStream.cid = currentStreamCid;
            }
            turnRenderer?.setTurns?.(turnRenderer.getTurns(), { cid: currentStreamCid });
            if (appStore.getState().view === "chat" && appStore.getState().cid === currentStreamCid) {
              updateHashSilently(buildAppHash("chat", currentStreamCid));
            }
          }
        }
        return appStore.isActiveStreamValid(data?.userId, data?.cid, data?.requestId);
      },
      onEvent: (frame) => {
        if (activeChatStream?.requestId !== reqId) return;
        const ev = String(frame?.event || "").toLowerCase();
        const data = frame?.data && typeof frame.data === "object" ? frame.data : {};
        if (ev === "status") {
          appStore.updateStreamPhase(String(data?.phase || "streaming"), String(data?.statusText || data?.message || ""));
          const nextBadge = String(data?.taskProgressBadge || "").trim();
          const hasComp = Boolean(data?.hasComputer || data?.remoteBrowserOpen);
          if (nextBadge || hasComp) {
            activeConvTaskMeta = {
              ...(activeConvTaskMeta || {}),
              hasComputerUse: Boolean(hasComp || activeConvTaskMeta?.hasComputerUse),
              planStatusText: nextBadge || activeConvTaskMeta?.planStatusText || "",
            };
            syncViewVisibility(appStore.getState());
          }
        }
        if (ev === "route_meta") {
          if (data?.routeMeta && typeof data.routeMeta === "object") {
            activeConvRouteMeta = data.routeMeta;
            if (routeBadgeCtrl.isOpen()) routeBadgeCtrl.close();
            syncViewVisibility(appStore.getState());
          }
          return;
        }
        if (ev === "bridge_call") {
          appStore.updateStreamPhase(
            "streaming",
            `正在调用本机 ${data?.deviceName || "Windows"} 执行 ${data?.action || "bridge"}…`
          );
          return;
        }
        if (ev === "bridge_result") {
          appStore.updateStreamPhase(
            "streaming",
            `本机 ${data?.action || "bridge"} 已返回（${data?.status || "ok"}），继续生成中…`
          );
          return;
        }
        if (ev === "conversation_sync") {
          applyLiveConversationSync({ ...data, cid: currentStreamCid, requestId: reqId });
          return;
        }
        if (ev === "error") {
          handleChatStreamFailure(reqId, modelTurnIndex, String(data?.message || data?.error || "生成中断"));
          return;
        }
        turnRenderer.applyStreamEvent(modelTurnIndex, ev, data);
        if (ev === "auto_approved") {
          if (activeConvTaskMeta?.pendingConfirmation) {
            activeConvTaskMeta = {
              ...activeConvTaskMeta,
              pendingConfirmation: false,
            };
          }
          syncChatEmptyState();
          syncViewVisibility(appStore.getState());
        }
        if (ev === "action_confirmation" || ev === "interactive_cards") {
          const hasWaiting =
            Boolean(data?.waitingForUser?.active) ||
            data?.actionConfirmation?.status === "pending" ||
            (Array.isArray(data?.interactiveCards) && data.interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking));
          if (hasWaiting) {
            activeConvTaskMeta = {
              ...(activeConvTaskMeta || {}),
              hasComputerUse: Boolean(activeConvTaskMeta?.hasComputerUse),
              planStatusText:
                String(data?.waitingForUser?.message || data?.goalStatus?.label || activeConvTaskMeta?.planStatusText || "Waiting for your input").trim(),
              pendingConfirmation: true,
            };
          } else if (ev === "interactive_cards" && activeConvTaskMeta?.pendingConfirmation) {
            const nextLabel = String(data?.goalStatus?.label || "").trim();
            activeConvTaskMeta = {
              ...activeConvTaskMeta,
              pendingConfirmation: false,
              planStatusText:
                nextLabel ||
                (/waiting for your input|waiting for input/i.test(String(activeConvTaskMeta.planStatusText || ""))
                  ? ""
                  : activeConvTaskMeta.planStatusText),
            };
          }
          syncChatEmptyState();
          syncViewVisibility(appStore.getState());
        }
        if (ev === "done") {
          if (data?.routeMeta && typeof data.routeMeta === "object") {
            activeConvRouteMeta = data.routeMeta;
            if (routeBadgeCtrl.isOpen()) routeBadgeCtrl.close();
            syncViewVisibility(appStore.getState());
          }
          if (isTaskStream || activeConvTaskMeta) {
            const finalGoalLabel = String(data?.turn?.goalStatus?.label || "").trim();
            const hasPending = computeAwaitingConfirmation(turnRenderer?.getTurns?.() || [data?.turn]);
            const hasSteps = Array.isArray(data?.turn?.thinking?.steps) && data.turn.thinking.steps.length > 0;
            const prevBadge = String(activeConvTaskMeta?.planStatusText || "").trim();
            const resolvedDoneBadge = data?.stopped
              ? ""
              : finalGoalLabel ||
                (hasPending
                  ? "Waiting for your input"
                  : prevBadge && !/^getting started$/i.test(prevBadge)
                    ? prevBadge
                    : "Complete");
            activeConvTaskMeta = {
              ...(activeConvTaskMeta || {}),
              hasComputerUse: Boolean(data?.hasComputer || activeConvTaskMeta?.hasComputerUse),
              planStatusText: resolvedDoneBadge,
              pendingConfirmation: hasPending && !data?.stopped,
            };
            syncViewVisibility(appStore.getState());
          }
          finishChatStream(reqId, currentStreamCid, false);
        } else {
          scrollChatToBottom({ force: false });
        }
      },
      onError: (err) => {
        if (activeChatStream?.requestId !== reqId) return;
        turnRenderer?.updateTurn?.(modelTurnIndex, (prev) => ({
          ...prev,
          isStreaming: false,
          thinking: { ...(prev.thinking || {}), isThinking: false },
        }));
        finishChatStream(reqId, currentStreamCid, false);
        // If the background job finished just before resume connected (404), re-fetch completed conversation cleanly!
        if (Number(err?.status) === 404 && currentStreamCid && appStore.getState().cid === currentStreamCid) {
          void openConversation(currentStreamCid, { fromHistory: true });
        }
      },
      onDone: () => {
        if (activeChatStream?.requestId === reqId) {
          finishChatStream(reqId, currentStreamCid, false);
        }
      },
    });
    streamRecord.handle = streamHandle;
  }

  // ==================== CHAT STREAMING ====================
  async function handleChatSubmit(payload) {
    if (!payload || !turnRenderer) return false;
    const st = appStore.getState();
    if (st.activeStream?.active) return false;

    // Cancel any in-flight conversation load or background watch so it can never overwrite the newly submitted turn
    abortActiveWatchStream();
    abortConvLoad();

    const userId = String(st.user?.id || "").trim();
    const requestId = String(payload.requestId || generateRequestId()).trim();
    const isTemporary = Boolean(payload.temporary || st.isTemporary);
    const initialCid = String(payload.cid || st.cid || "").trim();

    chatErrorState = null;
    renderChatErrorBar();

    const rawPrevTurns = turnRenderer.getTurns();
    const replaceFromIdx =
      Number.isInteger(payload.replaceFromTurnIndex) && payload.replaceFromTurnIndex >= 0
        ? payload.replaceFromTurnIndex
        : null;
    const prevTurns =
      replaceFromIdx !== null
        ? rawPrevTurns.filter((t) => Number(t.turnIndex) < replaceFromIdx)
        : rawPrevTurns;
    const nextUserIndex =
      prevTurns.length > 0 ? Math.max(...prevTurns.map((t) => Number(t.turnIndex) || 0)) + 1 : 0;
    const modelTurnIndex = nextUserIndex + 1;
    lastFailedSubmitPayload = { ...payload, requestId, replaceFromTurnIndex: nextUserIndex };

    const previewById = new Map(
      (Array.isArray(payload.attachmentsPreview) ? payload.attachmentsPreview : []).map((a) => [
        String(a?.uploadId || ""),
        a,
      ]),
    );
    const userTurn = {
      turnIndex: nextUserIndex,
      role: "user",
      markdown: String(payload.prompt || ""),
      userAttachments: Array.isArray(payload.uploads)
        ? payload.uploads.map((u) => {
            const previewMeta = previewById.get(String(u.uploadId || "")) || null;
            return {
              mediaId: u.uploadId || "",
              kind: String(u.mimeType || "").startsWith("image/") ? "image" : "file",
              name: u.name || "附件",
              mimeType: u.mimeType || "application/octet-stream",
              size: Number(u.size) || null,
              streamUrl: "",
              previewUrl: previewMeta?.previewUrl || "",
            };
          })
        : [],
      turnActions: { canEdit: !isTemporary },
    };

    const isTaskSubmit = payload.mode === "task";
    if (isTaskSubmit) {
      activeConvTaskMeta = {
        ...(activeConvTaskMeta || {}),
        hasComputerUse: Boolean(activeConvTaskMeta?.hasComputerUse),
        planStatusText: activeConvTaskMeta?.planStatusText || "Getting started",
      };
    }

    const optimisticModelTurn = {
      turnIndex: modelTurnIndex,
      role: "model",
      markdown: "",
      isStreaming: true,
      stopped: false,
      thinking: isTaskSubmit
        ? { title: "Thinking it through...", text: "", steps: [], durationSec: 0, isThinking: true }
        : { title: "", text: "", steps: [], durationSec: 0, isThinking: false },
      citations: [],
      richCards: [],
      media: [],
      canvases: [],
      turnActions: { canRedo: true, canModify: true, canShare: true, canListen: true },
    };

    const nextTurns = [...prevTurns, userTurn, optimisticModelTurn];
    turnRenderer.setTurns(nextTurns, { cid: initialCid });
    appStore.setActiveTurns(nextTurns);
    syncChatEmptyState(nextTurns);
    syncViewVisibility(appStore.getState());
    scrollChatToBottom({ force: true });

    const provisionalTitle = deriveOptimisticTitle(payload.prompt);
    const pendingSidebarCid = initialCid || `__pending__${requestId}`;
    if (!isTemporary) {
      upsertSidebarOptimisticItem({
        cid: pendingSidebarCid,
        title: provisionalTitle,
        isGenerating: true,
        activeRequestId: requestId,
      });
    }

    appStore.beginStream({
      userId,
      cid: initialCid,
      requestId,
      statusText: UI_COPY.streaming.generatingReply,
    });

    let currentStreamCid = initialCid;
    const chatImgAspectRatio = String(payload.imageAspectRatio || payload.imageOptions?.aspectRatio || "").trim();
    const rawChatImgFmt = String(payload.imageFormat || payload.imageOptions?.format || "").trim().toLowerCase();
    const chatImgFormat = rawChatImgFmt === "gif" ? "GIF" : rawChatImgFmt === "image" ? "Image" : rawChatImgFmt;

    const streamFn = payload.useStudioImageEndpoint
      ? (opts) =>
          api.generateStudioImage(
            {
              ...(payload.studioPayload || {}),
              requestId,
              ...(initialCid ? { cid: initialCid } : {}),
            },
            opts,
          )
      : (opts) =>
          api.streamChat(
            {
              ...payload,
              cid: initialCid,
              requestId,
              temporary: isTemporary,
              ...(chatImgAspectRatio ? { imageAspectRatio: chatImgAspectRatio } : {}),
              ...(chatImgFormat ? { imageFormat: chatImgFormat } : {}),
            },
            opts,
          );

    const streamRecord = {
      handle: null,
      requestId,
      cid: currentStreamCid,
      modelTurnIndex,
      prompt: payload.prompt,
      mode: payload.mode || appStore.getState().mode || "chat",
      model: payload.model || appStore.getState().model || "",
      startedAt: Date.now(),
      useStudioImageEndpoint: Boolean(payload.useStudioImageEndpoint),
      lastPayload: { ...payload, requestId },
    };
    activeChatStream = streamRecord;

    const streamHandle = streamFn({
      validateEvent: (data) => {
          if (activeChatStream?.requestId !== requestId) return false;
          // 首次新建会话返回服务端真实 cid 时，先执行原子认领再放行三元组校验
          if (!currentStreamCid && data?.cid) {
            const adopted = appStore.adoptActiveStreamCid(data.userId || userId, data.cid, data.requestId || requestId);
            if (adopted) {
              currentStreamCid = String(data.cid).trim();
              if (!isTemporary) {
                appStore.recordOwnedCid?.(currentStreamCid);
                appStore.recordConversationPrefs?.(currentStreamCid, {
                  mode: payload.mode || appStore.getState().mode,
                  model: payload.model || appStore.getState().model,
                });
                upsertSidebarOptimisticItem({
                  cid: currentStreamCid,
                  replaceCid: pendingSidebarCid,
                  title: provisionalTitle,
                  isGenerating: true,
                  activeRequestId: requestId,
                });
              }
              if (activeChatStream && activeChatStream.requestId === requestId) {
                activeChatStream.cid = currentStreamCid;
              }
              composerCtrl?.migrateNewDraftToCid?.(currentStreamCid);
              turnRenderer?.setTurns?.(turnRenderer.getTurns(), { cid: currentStreamCid });
              if (!isTemporary && appStore.getState().view === "chat" && appStore.getState().cid === currentStreamCid) {
                updateHashSilently(buildAppHash("chat", currentStreamCid));
              }
            }
          }
          return appStore.isActiveStreamValid(data?.userId, data?.cid, data?.requestId);
        },
        onEvent: (frame) => {
          if (activeChatStream?.requestId !== requestId) return;
          const ev = String(frame?.event || "").toLowerCase();
          const data = frame?.data && typeof frame.data === "object" ? frame.data : {};
          if (ev === "queue") {
            const pos = Number(data?.position ?? data?.aheadCount ?? 0);
            const ahead = Number(data?.aheadCount ?? data?.position ?? 0);
            if (pos <= 0 && ahead <= 0) {
              appStore.clearQueueState();
              return;
            }
            appStore.setQueueState({
              userId: data?.userId || userId,
              cid: data?.cid || currentStreamCid,
              requestId: data?.requestId || requestId,
              position: pos,
              aheadCount: ahead,
            });
            return;
          }

          appStore.clearQueueState();

          if (ev === "status") {
            const phase = String(data?.phase || "streaming");
            appStore.updateStreamPhase(phase, String(data?.statusText || data?.message || ""));
            const nextBadge = String(data?.taskProgressBadge || "").trim();
            const hasComp = Boolean(data?.hasComputer || data?.remoteBrowserOpen);
            if (nextBadge || hasComp) {
              activeConvTaskMeta = {
                ...(activeConvTaskMeta || {}),
                hasComputerUse: Boolean(hasComp || activeConvTaskMeta?.hasComputerUse),
                planStatusText: nextBadge || activeConvTaskMeta?.planStatusText || "",
              };
              syncViewVisibility(appStore.getState());
            }
          }

          if (ev === "route_meta") {
            if (data?.routeMeta && typeof data.routeMeta === "object") {
              activeConvRouteMeta = data.routeMeta;
              if (routeBadgeCtrl.isOpen()) routeBadgeCtrl.close();
              syncViewVisibility(appStore.getState());
            }
            return;
          }
          if (ev === "bridge_call") {
            appStore.updateStreamPhase(
              "streaming",
              `正在调用本机 ${data?.deviceName || "Windows"} 执行 ${data?.action || "bridge"}…`
            );
            return;
          }
          if (ev === "bridge_result") {
            appStore.updateStreamPhase(
              "streaming",
              `本机 ${data?.action || "bridge"} 已返回（${data?.status || "ok"}），继续生成中…`
            );
            return;
          }
          if (ev === "conversation_sync") {
            applyLiveConversationSync({ ...data, cid: currentStreamCid, requestId });
            return;
          }
          if (ev === "error") {
            const rawServerMsg = String(data?.message || data?.error || "").trim();
            const translated = translateError(
              { status: data?.status || 500, code: data?.code, message: rawServerMsg },
              { role: appStore.getState().role },
            );
            const showDetailedTimeout =
              String(data?.code || "").toUpperCase() === "UPSTREAM_TIMEOUT" &&
              rawServerMsg.includes("上游") &&
              rawServerMsg.length <= 160;
            handleChatStreamFailure(
              requestId,
              modelTurnIndex,
              showDetailedTimeout ? rawServerMsg : translated.message,
            );
            return;
          }

          turnRenderer.applyStreamEvent(modelTurnIndex, ev, data);
          if (ev === "auto_approved") {
            if (activeConvTaskMeta?.pendingConfirmation) {
              activeConvTaskMeta = {
                ...activeConvTaskMeta,
                pendingConfirmation: false,
              };
            }
            syncChatEmptyState();
            syncViewVisibility(appStore.getState());
          }
          if (ev === "action_confirmation" || ev === "interactive_cards") {
            const hasWaiting =
              Boolean(data?.waitingForUser?.active) ||
              data?.actionConfirmation?.status === "pending" ||
              (Array.isArray(data?.interactiveCards) && data.interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking));
            if (hasWaiting) {
              activeConvTaskMeta = {
                ...(activeConvTaskMeta || {}),
                hasComputerUse: Boolean(activeConvTaskMeta?.hasComputerUse),
                planStatusText:
                  String(data?.waitingForUser?.message || data?.goalStatus?.label || activeConvTaskMeta?.planStatusText || "Waiting for your input").trim(),
                pendingConfirmation: true,
              };
            } else if (ev === "interactive_cards" && activeConvTaskMeta?.pendingConfirmation) {
              const nextLabel = String(data?.goalStatus?.label || "").trim();
              activeConvTaskMeta = {
                ...activeConvTaskMeta,
                pendingConfirmation: false,
                planStatusText:
                  nextLabel ||
                  (/waiting for your input|waiting for input/i.test(String(activeConvTaskMeta.planStatusText || ""))
                    ? ""
                    : activeConvTaskMeta.planStatusText),
              };
            }
            syncChatEmptyState();
            syncViewVisibility(appStore.getState());
          }
          if (ev === "done") {
            if (data?.routeMeta && typeof data.routeMeta === "object") {
              activeConvRouteMeta = data.routeMeta;
            }
            if (isTaskSubmit || activeConvTaskMeta) {
              const finalGoalLabel = String(data?.turn?.goalStatus?.label || "").trim();
              const hasPending = computeAwaitingConfirmation(turnRenderer?.getTurns?.() || [data?.turn]);
              const hasSteps =
                Array.isArray(data?.turn?.thinking?.steps) && data.turn.thinking.steps.length > 0;
              const prevBadge = String(activeConvTaskMeta?.planStatusText || "").trim();
              const resolvedDoneBadge = data?.stopped
                ? ""
                : finalGoalLabel ||
                  (hasPending
                    ? "Waiting for your input"
                    : prevBadge && !/^getting started$/i.test(prevBadge)
                      ? prevBadge
                      : "Complete");
              activeConvTaskMeta = {
                ...(activeConvTaskMeta || {}),
                hasComputerUse: Boolean(data?.hasComputer || activeConvTaskMeta?.hasComputerUse),
                planStatusText: resolvedDoneBadge,
                pendingConfirmation: hasPending && !data?.stopped,
              };
              syncViewVisibility(appStore.getState());
            }
            if (!isTemporary && currentStreamCid) {
              appStore.recordConversationPrefs?.(currentStreamCid, {
                mode: payload.mode || appStore.getState().mode,
                model: payload.model || appStore.getState().model,
              });
            }
            finishChatStream(requestId, currentStreamCid, isTemporary);
          } else {
            scrollChatToBottom({ force: false });
          }
        },
        onError: (err) => {
          if (
            err?.name === "AbortError" ||
            err?.code === "ABORT_ERR" ||
            err?.code === "ABORTED" ||
            err?.cancelled ||
            err?.isAbort
          ) {
            return;
          }
          // 严禁已切换离开的旧流错误污染当前正在浏览的新对话！
          if (activeChatStream?.requestId !== requestId) {
            return;
          }
          const errCodeUpper = String(err?.code || "").toUpperCase();
          const rawErrMsg = String(err?.adminDetail || err?.message || "").trim();
          const isMigrationTooLarge =
            errCodeUpper === "MIGRATION_MESSAGE_TOO_LARGE" || Boolean(err?.preserveDraft);
          if (isMigrationTooLarge && payload?.prompt) {
            const currentInput = String(composerCtrl?.getText?.() || "");
            if (!currentInput.trim()) {
              composerCtrl?.setText?.(payload.prompt);
              if (!isTemporary) {
                draftStore.saveInputText(currentStreamCid || payload.cid || "", payload.prompt, {
                  isTemporary: false,
                });
              }
            }
          }
          const translated = translateError(err, { role: appStore.getState().role });
          const showDetailedTimeout =
            errCodeUpper === "UPSTREAM_TIMEOUT" &&
            rawErrMsg.includes("上游") &&
            rawErrMsg.length <= 160;
          const displayErrMsg = isMigrationTooLarge
            ? rawErrMsg || "本轮消息超出跨槽迁移单次协议上限，未发送到上游，草稿已完整保留，请精简或拆分后再发。"
            : showDetailedTimeout
              ? rawErrMsg
              : translated.message;
          handleChatStreamFailure(
            requestId,
            modelTurnIndex,
            displayErrMsg,
          );
        },
        onDone: () => {
          if (activeChatStream?.requestId === requestId) {
            finishChatStream(requestId, currentStreamCid, isTemporary);
          }
        },
      });

    streamRecord.handle = streamHandle;

    return true;
  }

  async function handleStudioSubmitToChat(studioPayload) {
    if (!studioPayload || !studioPayload.prompt) return { ok: false, requestId: "", images: [] };
    resetToNewChat({ isTemporary: false, tempId: null, keepGem: false, fromHistory: true });
    appStore.setMode("chat");
    if (studioPayload.model) {
      appStore.setModel(studioPayload.model);
    }

    const isMobileViewport = typeof window !== "undefined" && Number(window.innerWidth) <= 768;
    if (isMobileViewport) {
      autoImageToolActive = false;
      appStore.setTools?.([]);
    } else {
      autoImageToolActive = true;
      appStore.setTools?.(["image_gen"]);
      composerCtrl?.setImageOptions?.({
        aspectRatio: studioPayload.aspectRatio || "1:1",
        format: studioPayload.outputFormat === "gif" ? "gif" : "image",
      });
    }

    activateView("chat");
    const ok = await handleChatSubmit({
      cid: "",
      prompt: studioPayload.prompt,
      mode: "chat",
      model: studioPayload.model || appStore.getState().model || "auto",
      tools: ["image_gen"],
      uploads: studioPayload.uploads || [],
      useStudioImageEndpoint: true,
      studioPayload,
    });
    return { ok: Boolean(ok), requestId: activeChatStream?.requestId || "", images: [] };
  }

  function finishChatStream(requestId, cid, isTemporary) {
    detachedPendingJobs.delete(String(requestId || "").trim());
    const isCurrentlyAttached = activeChatStream?.requestId === requestId;
    const finishedPrompt = isCurrentlyAttached ? activeChatStream.prompt || "" : "";
    const wasStudioEndpoint = Boolean(isCurrentlyAttached && activeChatStream?.useStudioImageEndpoint);
    const provisionalTitle = finishedPrompt ? deriveOptimisticTitle(finishedPrompt) : "";
    if (!isCurrentlyAttached && activeChatStream) {
      // Another stream is now active; only update sidebar row and never clobber the active view!
      if (!isTemporary && cid) {
        clearSidebarGeneratingState({ cid, requestId, removeOrphanPending: false });
      }
      return;
    }
    if (isCurrentlyAttached) {
      activeChatStream = null;
    }
    appStore.clearQueueState();
    appStore.endStream(requestId);
    const finalTurns = turnRenderer?.getTurns?.() || [];
    appStore.setActiveTurns(finalTurns);
    syncChatEmptyState(finalTurns);
    scrollChatToBottom({ force: false });

    const producedRichArtifacts =
      wasStudioEndpoint ||
      finalTurns.some(
        (t) =>
          t?.role === "model" &&
          ((Array.isArray(t?.media) && t.media.length > 0) || (Array.isArray(t?.canvases) && t.canvases.length > 0)),
      );
    if (producedRichArtifacts) {
      secondaryViewsCtrl?.invalidateCaches?.({ library: true, images: true });
    }

    if (!isTemporary && cid) {
      upsertSidebarOptimisticItem({
        cid,
        replaceCid: `__pending__${requestId}`,
        title: provisionalTitle,
        isGenerating: false,
        activeRequestId: "",
        moveToTop: false,
      });
      const needsTitleRefresh = () => {
        const list = appStore.getState()?.conversations || [];
        const match = list.find((c) => c?.cid === cid);
        const t = String(match?.title || "").trim();
        return !t || /^(untitled chat|未命名对话|新对话)$/i.test(t) || (provisionalTitle && t === provisionalTitle);
      };
      void sidebarCtrl?.loadConversations?.({ force: true, silent: true })?.then?.(() => {
        // 新建对话刚结束时 Google 异步总结标题可能需要几秒，在 4.5s 和 12.5s 轻量回刷自动切换真实标题
        if (needsTitleRefresh()) {
          scheduleWorkspaceTimeout(() => {
            if (!appStore.getState()?.activeStream?.active && needsTitleRefresh()) {
              void sidebarCtrl?.loadConversations?.({ force: true, silent: true })?.then?.(() => {
                if (needsTitleRefresh()) {
                  scheduleWorkspaceTimeout(() => {
                    if (!appStore.getState()?.activeStream?.active && needsTitleRefresh()) {
                      void sidebarCtrl?.loadConversations?.({ force: true, silent: true });
                    }
                  }, 8000);
                }
              });
            }
          }, 4500);
        }
      });
    }
  }

  function handleChatStreamFailure(requestId, modelTurnIndex, message) {
    detachedPendingJobs.delete(String(requestId || "").trim());
    const isCurrentlyAttached = activeChatStream?.requestId === requestId;
    if (!isCurrentlyAttached) {
      clearSidebarGeneratingState({ requestId, removeOrphanPending: true });
      return;
    }
    const failedCid = activeChatStream.cid || appStore.getState().cid;
    activeChatStream = null;
    appStore.clearQueueState();
    appStore.endStream(requestId);
    clearSidebarGeneratingState({ cid: failedCid, requestId, removeOrphanPending: !failedCid });
    if (activeConvTaskMeta) {
      activeConvTaskMeta = {
        ...activeConvTaskMeta,
        planStatusText: /complete|done|已完成|完成/i.test(String(activeConvTaskMeta.planStatusText || ""))
          ? activeConvTaskMeta.planStatusText
          : "",
        pendingConfirmation: false,
      };
    }

    // 完整保留已输出的半段内容（含未闭合公式代码平滑渲染与已完成图片），绝不自动重放写请求
    turnRenderer?.updateTurn?.(modelTurnIndex, (prev) => {
      const hasRealThinking = Boolean(prev.thinking?.text || prev.thinking?.steps?.length);
      return {
        ...prev,
        isStreaming: false,
        error: message || UI_COPY.feedback.serviceUnavailable,
        stopped: Boolean(prev.markdown || hasRealThinking || prev.media?.length),
        thinking: {
          ...(prev.thinking || {}),
          isThinking: false,
          title: hasRealThinking ? prev.thinking?.title : "",
          durationSec: hasRealThinking ? prev.thinking?.durationSec : 0,
        },
      };
    });

    chatErrorState = {
      message: message || UI_COPY.feedback.serviceUnavailable,
      canRetry: Boolean(lastFailedSubmitPayload),
      retryAction: () => {
        if (!lastFailedSubmitPayload) return;
        const turnsNow = turnRenderer?.getTurns?.() || [];
        let fallbackReplaceIdx = lastFailedSubmitPayload.replaceFromTurnIndex;
        if (!Number.isInteger(fallbackReplaceIdx) || fallbackReplaceIdx < 0) {
          for (let i = turnsNow.length - 1; i >= 0; i -= 1) {
            if (turnsNow[i]?.role === "user" && Number(turnsNow[i].turnIndex) <= modelTurnIndex) {
              fallbackReplaceIdx = Number(turnsNow[i].turnIndex);
              break;
            }
          }
        }
        const retryPayload = {
          ...lastFailedSubmitPayload,
          cid: appStore.getState().cid || lastFailedSubmitPayload.cid || "",
          requestId: generateRequestId(),
          ...(Number.isInteger(fallbackReplaceIdx) && fallbackReplaceIdx >= 0
            ? { replaceFromTurnIndex: fallbackReplaceIdx }
            : {}),
        };
        void handleChatSubmit(retryPayload);
      },
    };
    renderChatErrorBar();
    syncChatEmptyState();
    syncViewVisibility(appStore.getState());
    void sidebarCtrl?.loadConversations?.({ force: true, silent: true });
  }

  async function stopActiveChatStream({ fromTaskPanel = false, requestId: overrideReqId = "", cid: overrideCid = "" } = {}) {
    const active = activeChatStream;
    const watch = activeWatchStream;
    const st = appStore.getState();
    const requestId = String(
      overrideReqId || active?.requestId || watch?.requestId || st.activeStream?.requestId || ""
    ).trim();
    const cid = String(overrideCid || st.cid || active?.cid || watch?.cid || "").trim();

    abortActiveWatchStream();
    if (active?.handle) {
      try {
        active.handle.abort("USER_STOP");
      } catch {}
    }
    activeChatStream = null;

    // Also abort any in-flight turn mutation (confirm / interactive card / edit / regenerate)
    try {
      turnRenderer?.abortActiveMutation?.();
    } catch {}

    if (active && Number.isInteger(active.modelTurnIndex)) {
      turnRenderer?.updateTurn?.(active.modelTurnIndex, (prev) => ({
        ...prev,
        isStreaming: false,
        stopped: true,
        thinking: { ...(prev.thinking || {}), isThinking: false },
      }));
    } else {
      // Ensure any streaming model turn in the current conversation stops spinning immediately
      const curTurns = turnRenderer?.getTurns?.() || [];
      for (const t of curTurns) {
        if (t?.role === "model" && t.isStreaming) {
          turnRenderer?.updateTurn?.(t.turnIndex, (prev) => ({
            ...prev,
            isStreaming: false,
            stopped: true,
            thinking: { ...(prev.thinking || {}), isThinking: false },
          }));
        }
      }
    }

    appStore.clearQueueState();
    appStore.endStream(requestId || "");

    // Immediately clear local streaming UI while waiting for server stop confirmation
    clearSidebarGeneratingState({ cid, requestId, removeOrphanPending: !cid });
    if (activeConvTaskMeta) {
      activeConvTaskMeta = {
        ...activeConvTaskMeta,
        planStatusText: /complete|done|已完成|完成/i.test(String(activeConvTaskMeta.planStatusText || ""))
          ? activeConvTaskMeta.planStatusText
          : "",
        pendingConfirmation: false,
      };
    }
    const updatedTurns = turnRenderer?.getTurns?.() || [];
    appStore.setActiveTurns(updatedTurns);
    syncChatEmptyState(updatedTurns);
    syncViewVisibility(appStore.getState());

    try {
      await api.stopGeneration({ requestId, cid });
    } catch (err) {
      // Distinguish "local display stopped" vs "server stop failed": allow retrying with EXACT original requestId!
      const translated = translateError(err, { role: appStore.getState().role, context: "mutation" });
      const errMsg = `本地已停止显示，但服务端停止请求失败（任务可能仍在后台运行）：${translated.message}`;
      chatErrorState = {
        message: errMsg,
        canRetry: true,
        retryAction: () => {
          void stopActiveChatStream({ fromTaskPanel: false, requestId, cid });
        },
      };
      renderChatErrorBar();
      if (!fromTaskPanel) {
        overlayManager.toast("本地已停止显示，但服务端停止失败，可点击重试", { type: "error", durationMs: 3600 });
      }
      return { ok: false, localStopped: true, serverStopped: false, requestId, cid, error: err };
    }

    appStore.setTaskPaused(true);
    chatErrorState = null;
    renderChatErrorBar();
    if (!fromTaskPanel) {
      overlayManager.toast(UI_COPY.streaming.stoppedRetained, { type: "info" });
    }
    // Force-refresh sidebar & task list from server immediately after backend confirms stop
    clearSidebarGeneratingState({ cid, requestId, removeOrphanPending: !cid });
    void sidebarCtrl?.loadConversations?.({ force: true });
    return { ok: true, localStopped: true, serverStopped: true, requestId, cid };
  }

  async function cancelActiveChatQueue({ requestId: overrideReqId = "", cid: overrideCid = "" } = {}) {
    const active = activeChatStream;
    const st = appStore.getState();
    const requestId = String(
      overrideReqId || active?.requestId || st.queueState?.requestId || st.activeStream?.requestId || ""
    ).trim();
    const cid = String(overrideCid || st.queueState?.cid || st.cid || active?.cid || "").trim();

    try {
      await api.stopGeneration({ requestId, cid });
    } catch (err) {
      // Server rejected / timed out / offline: NEVER claim cancelled! Preserve original requestId for retry/reconciliation!
      const translated = translateError(err, { role: appStore.getState().role, context: "mutation" });
      appStore.markQueueCancelError?.(requestId, translated.message || "服务端取消排队失败");
      overlayManager.toast(`取消排队失败，服务端未确认取消：${translated.message}`, {
        type: "error",
        durationMs: 3600,
      });
      return {
        ok: false,
        cancelled: false,
        localStopped: false,
        serverStopped: false,
        requestId,
        cid,
        error: err,
      };
    }

    if (active?.handle) {
      try {
        active.handle.abort("USER_CANCEL_QUEUE");
      } catch {}
    }
    activeChatStream = null;
    appStore.clearQueueState(requestId);
    appStore.endStream(requestId || "");
    clearSidebarGeneratingState({ cid, requestId, removeOrphanPending: !cid });
    if (activeConvTaskMeta) {
      activeConvTaskMeta = { ...activeConvTaskMeta, planStatusText: "", pendingConfirmation: false };
    }
    syncChatEmptyState();
    syncViewVisibility(appStore.getState());
    void sidebarCtrl?.loadConversations?.({ force: true });
    overlayManager.toast(UI_COPY.confirmToast.actionCancelled, { type: "info" });
    return {
      ok: true,
      cancelled: true,
      localStopped: true,
      serverStopped: true,
      requestId,
      cid,
    };
  }

  function handleCanvasSynced(payload = {}) {
    if (!payload || !turnRenderer) return;
    const canvas = payload.canvas || payload;
    const targetId = canvas?.canvasId || payload?.canvasId;
    if (!targetId) return;
    const turns = turnRenderer.getTurns();
    for (const t of turns) {
      if (t.role !== "model" || !Array.isArray(t.canvases)) continue;
      const idx = t.canvases.findIndex((c) => c.canvasId === targetId);
      if (idx >= 0) {
        const nextCanvases = t.canvases.map((c, i) => (i === idx ? { ...c, ...canvas } : c));
        turnRenderer.updateTurn(t.turnIndex, { canvases: nextCanvases });
        break;
      }
    }
  }

  function handleLogoutComplete() {
    activeGemName = "";
    destroyWorkspaceShell();
    appStore.clearSession();
    syncDraftOwnerUser(null);
    updateHashSilently("#/chat", { push: false });
    renderLoginScreen();
  }

  async function mountWorkspaceShell({ initialView = "chat", initialCid = "", fromHistory = false } = {}) {
    destroyRemoteLoginMode({ stopRemote: false });
    if (currentMode !== "workspace" || !dom) {
      destroyWorkspaceShell();
      currentMode = "workspace";
      await ensureLightboxReady();
      dom = buildWorkspaceDom();

      sidebarCtrl = createSidebar({
        store: appStore,
        drafts: draftStore,
        overlays: overlayManager,
        api,
        autoLoad: false,
        onSelectConversation: (payload) => {
          const targetCid = typeof payload === "string" ? payload : payload?.cid;
          return openConversation(targetCid);
        },
        onNewChat: (payload = {}) => {
          const isTemporary = Boolean(payload?.temporary ?? payload?.isTemporary);
          const tempId = payload?.tempId ?? null;
          resetToNewChat({ isTemporary, tempId });
        },
        onNavigateView: (arg, maybeParams) => {
          const view = typeof arg === "string" ? arg : arg?.view;
          const params = typeof arg === "string" ? (maybeParams || {}) : (arg?.params || {});
          activateView(view, params);
        },
        onBeforeLeaveConversation: () => {
          taskPanel?.handleRouteLeave?.();
        },
        onPendingCidResolved: ({ requestId = "", cid = "", job = null } = {}) => {
          const cleanReq = String(requestId || "").trim();
          const cleanCid = String(cid || "").trim();
          if (!cleanCid) return;
          appStore.recordOwnedCid?.(cleanCid);
          const entry = cleanReq ? detachedPendingJobs.get(cleanReq) : null;
          if (entry) {
            entry.cid = cleanCid;
            if (job?.done || job?.stopping) {
              detachedPendingJobs.delete(cleanReq);
              if (entry.useStudioImageEndpoint) {
                secondaryViewsCtrl?.invalidateCaches?.({ library: true, images: true });
              }
            }
          }
          if (job?.mode || job?.model || entry?.mode || entry?.model) {
            appStore.recordConversationPrefs?.(cleanCid, {
              mode: job?.mode || entry?.mode || "chat",
              model: job?.model || entry?.model || "",
            });
          }
        },
        onLogout: () => {
          handleLogoutComplete();
        },
      });

      turnRenderer = createTurnRenderer({
        store: appStore,
        overlays: overlayManager,
        api,
        lightbox: sharedLightbox,
        onOpenCanvas: (canvasPayload) => {
          openCanvasInDrawer(canvasPayload);
        },
        onRemixImage: (mediaItem) => {
          remixMediaInImagesStudio(mediaItem);
        },
        onTurnsChange: (turns) => {
          appStore.setActiveTurns(turns);
          const nextPending = computeAwaitingConfirmation(turns);
          const prevPending = Boolean(activeConvTaskMeta?.pendingConfirmation);
          if (activeConvTaskMeta) {
            const lastTurn = Array.isArray(turns) && turns.length > 0 ? turns[turns.length - 1] : null;
            const lastGoalLabel = String(lastTurn?.goalStatus?.label || "").trim();
            if (prevPending !== nextPending || (lastGoalLabel && lastGoalLabel !== activeConvTaskMeta.planStatusText)) {
              activeConvTaskMeta = {
                ...activeConvTaskMeta,
                pendingConfirmation: nextPending,
                planStatusText:
                  lastGoalLabel ||
                  (!nextPending && /waiting for your (?:input|answer)|waiting for input/i.test(String(activeConvTaskMeta.planStatusText || ""))
                    ? ""
                    : activeConvTaskMeta.planStatusText),
              };
            }
          }
          if (prevPending && !nextPending) {
            clearSidebarGeneratingState({ cid: appStore.getState().cid });
          }
          syncChatEmptyState(turns);
          syncViewVisibility(appStore.getState());
        },
        onRetryTurn: (turnIdxOrObj, turnSnapshot) => {
          let retryPrompt = "";
          let matchedUserTurnIndex = null;
          const turnsList = turnRenderer?.getTurns?.() || [];
          const targetIdx =
            turnIdxOrObj && typeof turnIdxOrObj === "object"
              ? Number(turnIdxOrObj.turnIndex)
              : Number(turnIdxOrObj);
          if (turnIdxOrObj && typeof turnIdxOrObj === "object" && turnIdxOrObj.prompt) {
            retryPrompt = String(turnIdxOrObj.prompt);
          } else if (turnSnapshot?.role === "user" && turnSnapshot?.markdown) {
            retryPrompt = String(turnSnapshot.markdown);
            if (Number.isInteger(Number(turnSnapshot.turnIndex))) {
              matchedUserTurnIndex = Number(turnSnapshot.turnIndex);
            }
          } else {
            for (let i = turnsList.length - 1; i >= 0; i -= 1) {
              if (turnsList[i].role === "user" && turnsList[i].turnIndex <= targetIdx) {
                retryPrompt = String(turnsList[i].markdown || "");
                matchedUserTurnIndex = Number(turnsList[i].turnIndex);
                break;
              }
            }
          }
          const isTrailingTurn =
            Number.isFinite(targetIdx) && !turnsList.some((t) => Number(t.turnIndex) > targetIdx);
          const canReplaceInPlace =
            isTrailingTurn && Number.isInteger(matchedUserTurnIndex) && matchedUserTurnIndex >= 0;
          const preservedUploads =
            canReplaceInPlace &&
            lastFailedSubmitPayload &&
            lastFailedSubmitPayload.replaceFromTurnIndex === matchedUserTurnIndex &&
            Array.isArray(lastFailedSubmitPayload.uploads)
              ? lastFailedSubmitPayload.uploads
              : [];
          if (retryPrompt) {
            void handleChatSubmit({
              cid: appStore.getState().cid || "",
              requestId: generateRequestId(),
              prompt: retryPrompt,
              mode: appStore.getState().mode || "chat",
              model: appStore.getState().model || "",
              thinkingLevel: appStore.getState().thinkingLevel || "balanced",
              tools: [...(appStore.getState().tools || [])],
              uploads: preservedUploads,
              gemId: appStore.getState().activeGemId || null,
              temporary: Boolean(appStore.getState().isTemporary),
              ...(canReplaceInPlace ? { replaceFromTurnIndex: matchedUserTurnIndex } : {}),
            });
          }
        },
      });

      taskPanel = createTaskPanel({
        store: appStore,
        overlays: overlayManager,
        api,
        onPauseTask: (info) => stopActiveChatStream({ ...info, fromTaskPanel: true }),
        onConversationSync: (syncData) => {
          applyLiveConversationSync(syncData);
        },
        onRelease: ({ cid, reason, response } = {}) => {
          const targetCid = String(cid || "").trim();
          if (
            reason !== "conversation_changed" &&
            targetCid &&
            targetCid === appStore.getState().cid &&
            response?.watchRequestId
          ) {
            attachToWatchStream(targetCid, response.watchRequestId);
          }
        },
        onClose: ({ cid, reason } = {}) => {
          syncPanelHostVisibility();
          const targetCid = String(cid || "").trim();
          if (
            reason !== "conversation_changed" &&
            lastTaskPanelObservedGenerating &&
            targetCid &&
            targetCid === appStore.getState().cid &&
            !activeChatStream &&
            !activeWatchStream &&
            typeof api.watchConversation === "function"
          ) {
            void api
              .watchConversation(targetCid)
              .then((r) => {
                if (r?.watchRequestId && appStore.getState().cid === targetCid && !activeChatStream) {
                  attachToWatchStream(targetCid, r.watchRequestId);
                }
              })
              .catch(() => {});
          }
        },
      });

      composerCtrl = createComposer({
        store: appStore,
        drafts: draftStore,
        overlays: overlayManager,
        api,
        onSubmit: (payload) => handleChatSubmit(payload),
        onStop: (info) => stopActiveChatStream(info),
        onCancelQueue: (info) => cancelActiveChatQueue(info),
        onModeChange: () => {
          syncChatEmptyState();
          syncViewVisibility(appStore.getState());
        },
      });

      secondaryViewsCtrl = createSecondaryViews({
        store: appStore,
        drafts: draftStore,
        overlays: overlayManager,
        api,
        lightbox: sharedLightbox,
        autoLoad: false,
        onJumpToChat: (payload) => {
          const targetCid = typeof payload === "string" ? payload : payload?.cid;
          void openConversation(targetCid).finally(() => {
            if (Number(appStore.getState().unreadScheduledCount) > 0 && typeof api.getScheduledUnreadCount === "function") {
              void api
                .getScheduledUnreadCount()
                .then((res) => {
                  if (typeof res?.unreadCount === "number") {
                    appStore.setUnreadScheduledCount?.(res.unreadCount);
                  }
                })
                .catch(() => {});
            }
          });
        },
        onScheduledRunStarted: ({ cid, task }) => {
          const targetCid = String(cid || "").trim();
          if (!targetCid) return;
          appStore.recordOwnedCid?.(targetCid);
          upsertSidebarOptimisticItem({
            cid: targetCid,
            title: task?.title || "定时任务结果",
            isGenerating: true,
            moveToTop: true,
          });
          void sidebarCtrl?.loadConversations?.({ force: false });
          void openConversation(targetCid);
        },
        onSubmitToChat: (studioPayload) => handleStudioSubmitToChat(studioPayload),
        onOpenCanvas: (payload) => {
          void openCanvasFromLibrary(payload);
        },
        onNewChat: () => {
          resetToNewChat();
        },
        onBack: () => {
          activateView("chat");
        },
      });

      // 按需懒加载 canvasDrawer / personalizationViewsCtrl / adminConsoleCtrl，加速首屏加载
      if (!appStore.getState().model) {
        appStore.setModel(appStore.getState().mode === "task" ? "neon" : "auto");
      }

      // 全量显式挂载核心工作台控制器至真实 DOM 宿主
      composerCtrl.mount(dom.composerMountEl, { ambientGlowEl: dom.ambientGlowEl });
      taskPanel.mount(dom.taskHostEl, dom.workspaceSplitEl);
      turnRenderer.mount(dom.turnsHostEl);
      await sidebarCtrl.mount(dom.sidebarHostEl, dom.tempBannerHostEl);
      await secondaryViewsCtrl.mount(dom.secondaryHostEl);

      unsubscribeWorkspaceStore = appStore.subscribe((nextState) => {
        setThemeMetaColor(nextState.resolvedTheme);
        syncViewVisibility(nextState);
      });

      // 并行拉取初始状态、模型与会话列表（任何单项失败均温和降级，不阻塞工作台展示）
      const initTasks = [
        api.getGeminiStatus().then((st) => {
          if (st) appStore.setSlotStatus(st);
        }),
        api.getModels().then((res) => {
          const fetchedModels = Array.isArray(res?.models) ? res.models : [];
          if (fetchedModels.length > 0) {
            appStore.setModels(fetchedModels);
          }
          const stNow = appStore.getState();
          const currentModel = String(stNow.model || "").trim();
          const isTask = stNow.mode === "task";
          const currentInFetched =
            !fetchedModels.length ||
            fetchedModels.some((m) => String(m?.id || "").toLowerCase() === currentModel.toLowerCase());
          const hasAuto =
            !fetchedModels.length ||
            fetchedModels.some((m) => String(m?.id || "").toLowerCase() === "auto");
          const hasNeon =
            !fetchedModels.length ||
            fetchedModels.some((m) => String(m?.id || "").toLowerCase() === "neon");
          const upstreamActive = String(res?.activeModel || "").trim().toLowerCase();
          const upstreamValid =
            upstreamActive &&
            (!fetchedModels.length || fetchedModels.some((m) => String(m?.id || "").toLowerCase() === upstreamActive));
          if (!currentModel || !currentInFetched) {
            if (isTask) {
              appStore.setModel(
                upstreamValid && upstreamActive !== "auto"
                  ? upstreamActive
                  : hasNeon
                    ? "neon"
                    : fetchedModels[0]?.id || "neon",
              );
            } else {
              appStore.setModel(
                upstreamValid
                  ? upstreamActive
                  : hasAuto
                    ? "auto"
                    : hasNeon
                      ? "neon"
                      : fetchedModels[0]?.id || "neon",
              );
            }
          }
        }),
        sidebarCtrl.loadConversations({ force: true }).then(() => {
          const stNow = appStore.getState();
          const all = [...(stNow.pinnedConversations || []), ...(stNow.conversations || [])];
          if (all.some((c) => c?.isGenerating)) {
            ensureBackgroundTaskPoller();
          }
        }),
      ];
      if (typeof api.getScheduledUnreadCount === "function") {
        const pollScheduledUnread = () => {
          if (!appStore.getState().user) return;
          if (document.visibilityState === "hidden") return;
          void api
            .getScheduledUnreadCount()
            .then((res) => {
              if (!res || typeof res.unreadCount !== "number") return;
              const prev = Number(appStore.getState().unreadScheduledCount) || 0;
              const next = Math.max(0, Math.floor(res.unreadCount));
              appStore.setUnreadScheduledCount?.(next);
              if (next > prev) {
                void sidebarCtrl?.loadConversations?.({ force: false });
                if (appStore.getState().view === "scheduled") {
                  void secondaryViewsCtrl?.loadScheduledTasks?.({ force: true, refresh: true });
                }
              }
            })
            .catch(() => {});
        };
        initTasks.push(
          api.getScheduledUnreadCount().then((res) => {
            if (typeof res?.unreadCount === "number") {
              appStore.setUnreadScheduledCount?.(res.unreadCount);
            }
          }),
        );
        if (scheduledUnreadPollTimer) clearInterval(scheduledUnreadPollTimer);
        scheduledUnreadPollTimer = setInterval(pollScheduledUnread, 25_000);
      }
      if (appStore.getState().role === "admin" && typeof api.getAdminVersion === "function") {
        initTasks.push(
          api.getAdminVersion().then((vInfo) => {
            if (appStore.getState().role === "admin" && vInfo && typeof vInfo === "object") {
              appStore.setUpdateInfo(vInfo);
            }
          }),
        );
      }
      startWorkspaceEventSync();
      void Promise.allSettled(initTasks);
    }

    syncViewVisibility(appStore.getState());

    if (initialView === "chat" && initialCid) {
      await openConversation(initialCid, { fromHistory });
    } else if (initialView && initialView !== "chat") {
      activateView(initialView, {}, { fromHistory });
    } else {
      if (appStore.getState().view !== "chat") {
        activateView("chat", {}, { fromHistory });
      }
      if (appStore.getState().cid && !activeChatStream) {
        resetToNewChat({ fromHistory });
      } else {
        if (!window.location.hash) {
          updateHashSilently("#/chat", { push: false });
        }
        syncChatEmptyState();
      }
    }

    if (Array.isArray(window.__geminiPendingNativeShares) && window.__geminiPendingNativeShares.length > 0) {
      const earlyShares = window.__geminiPendingNativeShares.splice(0);
      for (const item of earlyShares) {
        void nativeShareQueue.receive(item);
      }
    }
    if (window.__geminiPendingNativeShare) {
      const queuedShare = window.__geminiPendingNativeShare;
      window.__geminiPendingNativeShare = null;
      void nativeShareQueue.receive(queuedShare);
    }
    void nativeShareQueue.drain();
  }

  async function routeCurrentHash(rawHash = window.location.hash, { fromHistory = false } = {}) {
    const parsed = parseAppHash(rawHash);
    if (parsed.kind === "remote-login") {
      if (!parsed.valid) {
        overlayManager.toast(AUTH_COPY.invalidRemoteLoginRoute, { type: "error" });
        if (serverNodeType === "slave") {
          await mountSlaveAdminOnlyShell();
        } else {
          updateHashSilently("#/chat", { push: false });
          await mountWorkspaceShell({ initialView: "chat", fromHistory: true });
        }
        return;
      }
      await mountRemoteLoginRoute(parsed.slotId, parsed.slotName, parsed.nodeId);
      return;
    }

    if (serverNodeType === "slave") {
      await mountSlaveAdminOnlyShell();
      return;
    }

    await mountWorkspaceShell({
      initialView: parsed.view,
      initialCid: parsed.cid,
      fromHistory,
    });
  }

  async function receiveNativeSharePayload(payload) {
    if (!payload || typeof payload !== "object") return false;
    if (!composerCtrl) {
      return false;
    }
    if (appStore.getState().view !== "chat") {
      activateView("chat");
    }
    const rawFiles = Array.isArray(payload.files) ? payload.files : [];
    const builtFiles = [];
    for (let i = 0; i < rawFiles.length; i += 1) {
      const f = rawFiles[i];
      if (!f || !f.base64) continue;
      try {
        const binStr = atob(String(f.base64));
        const bytes = new Uint8Array(binStr.length);
        for (let j = 0; j < binStr.length; j += 1) {
          bytes[j] = binStr.charCodeAt(j);
        }
        const mime = String(f.mimeType || "application/octet-stream").trim() || "application/octet-stream";
        const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : mime.includes("jpeg") || mime.includes("jpg") ? "jpg" : "bin";
        const name = String(f.name || `shared_${i + 1}.${ext}`).trim();
        builtFiles.push(new File([bytes], name, { type: mime }));
      } catch {
        // 忽略单个损坏分享项
      }
    }
    if (builtFiles.length > 0 && typeof composerCtrl.enqueueFiles === "function") {
      composerCtrl.enqueueFiles(builtFiles);
    }
    const sharedText = String(payload.text || "").trim();
    if (sharedText && typeof composerCtrl.setText === "function") {
      const prev = String(composerCtrl.getText?.() || "").trim();
      const merged = prev ? `${prev}\n${sharedText}` : sharedText;
      composerCtrl.setText(merged, { syncDraft: true });
    }
    dom?.composerMountEl?.querySelector?.("textarea")?.focus?.();
    if (builtFiles.length > 0) {
      overlayManager.toast(`已导入 ${builtFiles.length} 个分享文件`, { type: "info" });
    }
    return true;
  }

  const nativeShareQueue = createNativeShareQueueController({
    getBridge: () => window.GeminiAndroidBridge ?? null,
    isReady: () => Boolean(composerCtrl),
    onImport: (payload) => receiveNativeSharePayload(payload),
  });

  window.__geminiReceiveNativeShare = (payload) => {
    void nativeShareQueue.receive(payload);
  };

  async function start() {
    syncViewportHeight();
    window.addEventListener("resize", syncViewportHeight);
    window.visualViewport?.addEventListener?.("resize", syncViewportHeight);

    appStore.applyTheme();
    setThemeMetaColor(appStore.getState().resolvedTheme);
    appStore.subscribe((st) => setThemeMetaColor(st.resolvedTheme));

    const handleBrowserHistoryNavigation = (ev) => {
      const liveHash = window.location.hash || "";
      if (ev?.type !== "popstate") {
        if (expectedSilentHash && liveHash === expectedSilentHash) {
          expectedSilentHash = "";
          return;
        }
        expectedSilentHash = "";
        if (lastSilentHash && liveHash === lastSilentHash && Date.now() - lastSilentHashAt < 400) {
          return;
        }
      } else {
        expectedSilentHash = "";
      }
      const st = appStore.getState();
      if (!st.user) {
        pendingPostLoginHash = liveHash;
        return;
      }
      // Idempotent guard: if workspace is already on the exact view+cid represented by the hash, skip redundant re-open!
      if (currentMode === "workspace") {
        const parsed = parseAppHash(liveHash);
        if (
          parsed.kind === "workspace" &&
          parsed.view === st.view &&
          (parsed.view !== "chat" || (!st.isTemporary && String(parsed.cid || "") === String(st.cid || "")))
        ) {
          return;
        }
      }
      void routeCurrentHash(liveHash, { fromHistory: true });
    };
    window.addEventListener("hashchange", handleBrowserHistoryNavigation);
    window.addEventListener("popstate", handleBrowserHistoryNavigation);

    // Zero-cost tab-return sync: if user completed verification in another window/official Gemini tab
    // and switches back to an open Task conversation, gently sync latest turns and attach watch if still running.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      if (currentMode !== "workspace" || activeChatStream || activeWatchStream || convLoading) return;
      const st = appStore.getState();
      const targetCid = String(st.cid || "").trim();
      if (st.view !== "chat" || !targetCid || st.isTemporary) return;
      if (!activeConvTaskMeta?.hasComputerUse && st.mode !== "task") return;
      const now = Date.now();
      if (now - lastVisibilitySyncAt < 4000) return;
      lastVisibilitySyncAt = now;
      void api
        .getConversation(targetCid, { force: true })
        .then((data) => {
          const cur = appStore.getState();
          if (currentMode !== "workspace" || cur.view !== "chat" || String(cur.cid || "") !== targetCid) return;
          if (activeChatStream) return;
          if (data && Array.isArray(data.turns) && data.turns.length > 0) {
            applyLiveConversationSync({
              cid: targetCid,
              title: data.title || "",
              turns: data.turns,
              taskMeta: data.taskMeta || null,
              isUpstreamGenerating: Boolean(data.isUpstreamGenerating),
              requestId: String(data.activeRequestId || "").trim(),
            });
          }
          const resumeReqId = String(data?.activeRequestId || "").trim();
          if (resumeReqId && data?.isUpstreamGenerating && !activeWatchStream) {
            attachToWatchStream(targetCid, resumeReqId);
          }
        })
        .catch(() => {});
    });

    // 非阻塞探测服务健康、节点角色（master / slave）与代理态
    void api
      .getHealth()
      .then((h) => {
        if (h) {
          if (h.nodeType) {
            serverNodeType = String(h.nodeType).toLowerCase() === "slave" ? "slave" : "master";
            if (currentMode === "login" && serverNodeType === "slave") {
              const tEl = document.getElementById("gem-login-title");
              const sEl = document.getElementById("gem-login-subtitle");
              if (tEl) tEl.textContent = "从节点后台管理端（SLAVE）";
              if (sEl) sEl.textContent = "多机集群从节点 · 仅开放管理员控制台与连接密钥管理";
            }
          }
          appStore.setRelayMeta({
            mode: h.relayMode || "local-10808-stream",
            proxyReachable: Boolean(h.proxyReachable),
          });
        }
      })
      .catch(() => {});

    try {
      const me = await api.getMe();
      if (me?.nodeType) {
        serverNodeType = String(me.nodeType).toLowerCase() === "slave" ? "slave" : "master";
      }
      if (me?.user) {
        syncDraftOwnerUser(me.user);
        appStore.setUser(me.user);
        if (me.preferences?.autoApproval) {
          appStore.setAutoApproval(me.preferences.autoApproval);
        }
        if (me.relay) {
          appStore.setRelayMeta(me.relay);
        }
        await routeCurrentHash(window.location.hash, { fromHistory: true });
        return;
      }
    } catch {
      // 未登录或会话已过期
    }

    pendingPostLoginHash = window.location.hash || "";
    renderLoginScreen();
  }

  return { start };
}

const appController = createAppController();
void appController.start();
