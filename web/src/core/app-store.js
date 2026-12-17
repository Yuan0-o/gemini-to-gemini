/**
 * 前端核心状态机（M07 Frontend-Core）。
 * 集中管理认证与角色、三态主题（light/dark/system）、路由视图、防串台流式三元组守卫、
 * 排队态、模型/思考深度/工具开关、画布与 Task 远程面板互斥展开态及会话列表。
 */

export const THEME_MODES = Object.freeze(["light", "dark", "system"]);
export const THEME_STORAGE_KEY = "gem_ui_theme_mode";
export const OWNED_CIDS_STORAGE_PREFIX = "gem_owned_cids_v1:";
export const COMPOSER_PREFS_STORAGE_KEY = "gem_ui_composer_prefs_v1";
export const THINKING_LEVELS = Object.freeze(["fast", "balanced", "deep"]);
export const CHAT_MODES = Object.freeze(["chat", "task"]);
export const SUPPORTED_TOOLS = Object.freeze([
  "deep_research",
  "canvas",
  "image_gen",
  "video_gen",
  "music_gen",
  "guided_learning",
]);
export const WORKSPACE_VIEWS = Object.freeze([
  "chat",
  "library",
  "images",
  "gems",
  "notebooks",
  "scheduled",
  "daily-brief",
  "extensions",
  "personalization",
  "saved-info",
  "admin",
  "remote-login",
]);
export const PANEL_MODES = Object.freeze({
  NONE: "none",
  CANVAS: "canvas",
  TASK: "task",
});

const THEME_COLOR_LIGHT = "#ffffff";
const THEME_COLOR_DARK = "#131314";

function createIdleStream(epoch = 0) {
  return {
    active: false,
    userId: "",
    cid: "",
    requestId: "",
    epoch,
    phase: "idle",
    statusText: "",
    startedAt: 0,
  };
}

function createInitialCanvasState() {
  return {
    open: false,
    canvasId: "",
    title: "",
    language: "",
    kind: "document",
    content: "",
    upstreamContent: "",
    isInteractive: false,
    mode: "preview",
    fullscreen: false,
    dirty: false,
  };
}

function createInitialTaskPanelState() {
  return {
    open: false,
    cid: "",
    takeoverActive: false,
    paused: false,
    connectionState: "idle",
    leaseOwner: null,
    statusText: "",
  };
}

export function normalizeThinkingLevel(raw) {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "fast" || val === "low" || val === "quick") return "fast";
  if (val === "deep" || val === "high" || val === "max") return "deep";
  if (val === "balanced" || val === "medium" || val === "normal" || val === "auto") return "balanced";
  return "balanced";
}

function normalizeThemeMode(raw) {
  const val = String(raw ?? "").trim().toLowerCase();
  return THEME_MODES.includes(val) ? val : "system";
}

function normalizeRole(user) {
  if (!user || typeof user !== "object") return "guest";
  return user.role === "admin" ? "admin" : "user";
}

function normalizeId(value) {
  return String(value ?? "").trim();
}

function generateFallbackId(prefix) {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function dedupeConversations(existing, incoming, append) {
  const result = [];
  const indexByCid = new Map();

  const pushItem = (item) => {
    if (!item || typeof item !== "object") return;
    const cid = normalizeId(item.cid ?? item.id);
    if (!cid) return;
    const normalized = { ...item, cid };
    if (indexByCid.has(cid)) {
      result[indexByCid.get(cid)] = normalized;
    } else {
      indexByCid.set(cid, result.length);
      result.push(normalized);
    }
  };

  if (append && Array.isArray(existing)) {
    for (const item of existing) pushItem(item);
  }
  if (Array.isArray(incoming)) {
    for (const item of incoming) pushItem(item);
  }
  return result;
}

function safeReadThemeStorage(storage) {
  if (!storage || typeof storage.getItem !== "function") return null;
  try {
    return storage.getItem(THEME_STORAGE_KEY);
  } catch {
    return null;
  }
}

function safeWriteThemeStorage(storage, value) {
  if (!storage || typeof storage.setItem !== "function") return;
  try {
    storage.setItem(THEME_STORAGE_KEY, value);
  } catch {
    // 隐私模式或存储配额异常静默忽略
  }
}

const VALID_OWNED_CID_RE = /^[a-zA-Z0-9_-]{3,128}$/;

function sanitizeOwnedCidList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const clean = String(raw ?? "").replace(/^c_/, "").trim();
    if (!clean || /^temp[:_-]/i.test(clean) || !VALID_OWNED_CID_RE.test(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function safeReadOwnedCidsStorage(storage, userId) {
  const uid = normalizeId(userId);
  if (!uid || !storage || typeof storage.getItem !== "function") return [];
  try {
    const raw = storage.getItem(`${OWNED_CIDS_STORAGE_PREFIX}${uid}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return sanitizeOwnedCidList(parsed);
    if (parsed && Array.isArray(parsed.cids)) return sanitizeOwnedCidList(parsed.cids);
    return [];
  } catch {
    return [];
  }
}

function safeWriteOwnedCidsStorage(storage, userId, cids) {
  const uid = normalizeId(userId);
  if (!uid || !storage || typeof storage.setItem !== "function") return;
  try {
    const sanitized = sanitizeOwnedCidList(cids);
    storage.setItem(
      `${OWNED_CIDS_STORAGE_PREFIX}${uid}`,
      JSON.stringify({ v: 1, cids: sanitized }),
    );
  } catch {
    // 存储配额或隐私模式异常静默忽略
  }
}

export function createAppStore(options = {}) {
  const doc = options.doc !== undefined ? options.doc : (globalThis.document ?? null);
  const win = options.win !== undefined ? options.win : (globalThis.window ?? null);
  const matchMediaFn =
    typeof options.matchMedia === "function"
      ? options.matchMedia
      : win && typeof win.matchMedia === "function"
        ? win.matchMedia.bind(win)
        : null;

  let themeStorage = options.themeStorage !== undefined ? options.themeStorage : null;
  if (options.themeStorage === undefined) {
    try {
      themeStorage = globalThis.localStorage ?? null;
    } catch {
      themeStorage = null;
    }
  }

  let streamEpoch = 0;
  let destroyed = false;

  const listeners = new Set();
  const canvasCloseHooks = new Set();
  const taskCloseHooks = new Set();

  if (typeof options.onBeforeCloseCanvas === "function") {
    canvasCloseHooks.add(options.onBeforeCloseCanvas);
  }
  if (typeof options.onBeforeCloseTask === "function") {
    taskCloseHooks.add(options.onBeforeCloseTask);
  }

  const storedTheme = safeReadThemeStorage(themeStorage);
  const initial = options.initialState && typeof options.initialState === "object" ? options.initialState : {};
  const initialThemeMode = normalizeThemeMode(initial.themeMode ?? storedTheme ?? "system");

  let mediaQueryList = null;
  let mediaQueryListener = null;

  function detectSystemDark() {
    if (!mediaQueryList && matchMediaFn) {
      try {
        mediaQueryList = matchMediaFn("(prefers-color-scheme: dark)");
      } catch {
        mediaQueryList = null;
      }
    }
    return Boolean(mediaQueryList && mediaQueryList.matches);
  }

  function resolveTheme(mode) {
    if (mode === "dark") return "dark";
    if (mode === "light") return "light";
    return detectSystemDark() ? "dark" : "light";
  }

  function readComposerPrefs() {
    try {
      const raw = themeStorage?.getItem?.(COMPOSER_PREFS_STORAGE_KEY);
      if (!raw) return { mode: "", model: "", byCid: {} };
      const parsed = JSON.parse(raw);
      return {
        mode: CHAT_MODES.includes(parsed?.mode) ? parsed.mode : "",
        model: String(parsed?.model ?? "").trim(),
        byCid: parsed?.byCid && typeof parsed.byCid === "object" ? parsed.byCid : {},
      };
    } catch {
      return { mode: "", model: "", byCid: {} };
    }
  }

  function writeComposerPrefs(prefs) {
    try {
      themeStorage?.setItem?.(COMPOSER_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {}
  }

  function recordConversationPrefs(cid, { mode = "", model = "" } = {}) {
    const cleanCid = normalizeId(cid);
    const cleanMode = CHAT_MODES.includes(mode) ? mode : "";
    const cleanModel = String(model ?? "").trim();
    if (!cleanCid || (!cleanMode && !cleanModel)) return;
    const prefs = readComposerPrefs();
    const byCid = { ...(prefs.byCid || {}) };
    const prev = byCid[cleanCid] && typeof byCid[cleanCid] === "object" ? byCid[cleanCid] : {};
    byCid[cleanCid] = {
      mode: cleanMode || prev.mode || "",
      model: cleanModel || prev.model || "",
      at: Date.now(),
    };
    const keys = Object.keys(byCid);
    if (keys.length > 80) {
      keys
        .sort((a, b) => Number(byCid[a]?.at || 0) - Number(byCid[b]?.at || 0))
        .slice(0, keys.length - 80)
        .forEach((k) => delete byCid[k]);
    }
    writeComposerPrefs({ ...prefs, byCid });
  }

  function getConversationPrefs(cid) {
    const cleanCid = normalizeId(cid);
    if (!cleanCid) return null;
    const prefs = readComposerPrefs();
    const entry = prefs.byCid?.[cleanCid];
    if (!entry || typeof entry !== "object") return null;
    return {
      mode: CHAT_MODES.includes(entry.mode) ? entry.mode : "",
      model: String(entry.model ?? "").trim(),
    };
  }

  const persistedPrefs = readComposerPrefs();

  const initialUser = initial.user ?? null;
  const initialOwnedCids = initialUser?.id
    ? safeReadOwnedCidsStorage(themeStorage, initialUser.id)
    : sanitizeOwnedCidList(initial.ownedCids);
  let state = {
    user: initialUser,
    role: normalizeRole(initialUser),
    updateInfo: normalizeRole(initialUser) === "admin" && initial.updateInfo ? { ...initial.updateInfo } : null,
    unreadScheduledCount: Math.max(0, Number(initial.unreadScheduledCount) || 0),
    slotStatus: initial.slotStatus ?? null,
    relay: initial.relay ?? { mode: "local-10808-stream", proxyReachable: null },
    themeMode: initialThemeMode,
    resolvedTheme: resolveTheme(initialThemeMode),
    view: WORKSPACE_VIEWS.includes(initial.view) ? initial.view : "chat",
    viewParams: initial.viewParams && typeof initial.viewParams === "object" ? { ...initial.viewParams } : {},
    sidebarCollapsed: Boolean(initial.sidebarCollapsed),
    mobileDrawerOpen: Boolean(initial.mobileDrawerOpen),
    cid: normalizeId(initial.cid),
    isTemporary: Boolean(initial.isTemporary),
    tempId: initial.tempId ? normalizeId(initial.tempId) : null,
    ownedCids: initialOwnedCids,
    ownedCidsSynced: Boolean(initial.ownedCidsSynced),
    activeTurns: Array.isArray(initial.activeTurns) ? [...initial.activeTurns] : [],
    conversations: Array.isArray(initial.conversations) ? dedupeConversations([], initial.conversations, false) : [],
    pinnedConversations: Array.isArray(initial.pinnedConversations)
      ? dedupeConversations([], initial.pinnedConversations, false)
      : [],
    conversationsCursor: initial.conversationsCursor ?? null,
    conversationsHasMore: Boolean(initial.conversationsHasMore),
    conversationsQuery: String(initial.conversationsQuery ?? ""),
    conversationsLoading: Boolean(initial.conversationsLoading),
    conversationsError: initial.conversationsError ?? null,
    activeStream: createIdleStream(0),
    queueState: null,
    mode: CHAT_MODES.includes(initial.mode) ? initial.mode : persistedPrefs.mode || "chat",
    model: String(initial.model ?? "") || persistedPrefs.model || "",
    models: Array.isArray(initial.models) ? [...initial.models] : [],
    thinkingLevel: normalizeThinkingLevel(initial.thinkingLevel),
    tools: Array.isArray(initial.tools)
      ? initial.tools.filter((t) => SUPPORTED_TOOLS.includes(t))
      : [],
    activeGemId: initial.activeGemId ? normalizeId(initial.activeGemId) : null,
    activePanel: PANEL_MODES.NONE,
    canvasState: createInitialCanvasState(),
    taskPanelState: createInitialTaskPanelState(),
  };

  function emit(prevState) {
    if (destroyed) return;
    for (const sub of [...listeners]) {
      try {
        if (typeof sub.selector === "function") {
          const nextSelected = sub.selector(state);
          if (!Object.is(nextSelected, sub.lastSelected)) {
            const prevSelected = sub.lastSelected;
            sub.lastSelected = nextSelected;
            sub.listener(nextSelected, prevSelected, state);
          }
        } else {
          sub.listener(state, prevState);
        }
      } catch {
        // 单个订阅者异常不影响状态广播完整性
      }
    }
  }

  function commit(patch) {
    const prevState = state;
    state = { ...state, ...patch };
    emit(prevState);
  }

  function applyThemeToDocument(mode, resolved) {
    if (!doc) return;
    const isDark = resolved === "dark";
    const root = doc.documentElement;
    if (root) {
      if (root.classList && typeof root.classList.toggle === "function") {
        root.classList.toggle("dark", isDark);
      }
      if (typeof root.setAttribute === "function") {
        root.setAttribute("data-theme-mode", mode);
        root.setAttribute("data-theme", resolved);
      }
      if (root.dataset && typeof root.dataset === "object") {
        root.dataset.themeMode = mode;
        root.dataset.theme = resolved;
      }
    }
    if (typeof doc.querySelector === "function") {
      const meta = doc.querySelector('meta[name="theme-color"]');
      if (meta && typeof meta.setAttribute === "function") {
        meta.setAttribute("content", isDark ? THEME_COLOR_DARK : THEME_COLOR_LIGHT);
      }
    }
  }

  function applyTheme() {
    const resolved = resolveTheme(state.themeMode);
    if (resolved !== state.resolvedTheme) {
      commit({ resolvedTheme: resolved });
    }
    applyThemeToDocument(state.themeMode, resolved);
    return resolved;
  }

  function setupSystemThemeListener() {
    if (!matchMediaFn) return;
    try {
      mediaQueryList = mediaQueryList || matchMediaFn("(prefers-color-scheme: dark)");
    } catch {
      mediaQueryList = null;
    }
    if (!mediaQueryList) return;
    mediaQueryListener = (event) => {
      if (destroyed) return;
      const matches = event && typeof event.matches === "boolean"
        ? event.matches
        : Boolean(mediaQueryList.matches);
      if (state.themeMode === "system") {
        const nextResolved = matches ? "dark" : "light";
        if (nextResolved !== state.resolvedTheme) {
          commit({ resolvedTheme: nextResolved });
        }
        applyThemeToDocument("system", nextResolved);
      }
    };
    if (typeof mediaQueryList.addEventListener === "function") {
      mediaQueryList.addEventListener("change", mediaQueryListener);
    } else if (typeof mediaQueryList.addListener === "function") {
      mediaQueryList.addListener(mediaQueryListener);
    }
  }

  function invokeHooks(hookSet, payload) {
    for (const hook of [...hookSet]) {
      try {
        hook(payload);
      } catch {
        // 生命周期钩子异常不阻断面板切换或锁释放
      }
    }
  }

  function getState() {
    return state;
  }

  function subscribe(listener, selector = null) {
    if (typeof listener !== "function") {
      throw new TypeError("subscribe 需要提供函数监听器");
    }
    const entry = {
      listener,
      selector: typeof selector === "function" ? selector : null,
      lastSelected: typeof selector === "function" ? selector(state) : undefined,
    };
    listeners.add(entry);
    return () => {
      listeners.delete(entry);
    };
  }

  function setUser(user) {
    const nextUser = user && typeof user === "object" ? { ...user } : null;
    const nextRole = normalizeRole(nextUser);
    const prevUserId = normalizeId(state.user?.id);
    const nextUserId = normalizeId(nextUser?.id);
    const patch = {
      user: nextUser,
      role: nextRole,
      ownedCids: nextUserId ? safeReadOwnedCidsStorage(themeStorage, nextUserId) : [],
      ownedCidsSynced: false,
    };
    if (!nextUserId) {
      streamEpoch += 1;
      patch.activeStream = createIdleStream(streamEpoch);
      patch.queueState = null;
      patch.conversations = [];
      patch.pinnedConversations = [];
      patch.activeTurns = [];
      patch.cid = "";
      patch.updateInfo = null;
      patch.unreadScheduledCount = 0;
    } else if (prevUserId && prevUserId !== nextUserId) {
      streamEpoch += 1;
      patch.activeStream = createIdleStream(streamEpoch);
      patch.queueState = null;
      patch.activeTurns = [];
      patch.cid = "";
      patch.updateInfo = null;
      patch.unreadScheduledCount = 0;
    } else if (nextRole !== "admin") {
      patch.updateInfo = null;
    }
    commit(patch);
  }

  function getOwnedCids() {
    return Array.isArray(state.ownedCids) ? [...state.ownedCids] : [];
  }

  function hasOwnedCid(cid) {
    const clean = String(cid ?? "").replace(/^c_/, "").trim();
    if (!clean) return false;
    return Array.isArray(state.ownedCids) && state.ownedCids.includes(clean);
  }

  function recordOwnedCid(cid) {
    const clean = String(cid ?? "").replace(/^c_/, "").trim();
    if (!clean || /^temp[:_-]/i.test(clean) || !VALID_OWNED_CID_RE.test(clean)) return false;
    const uid = normalizeId(state.user?.id);
    const next = sanitizeOwnedCidList([clean, ...(state.ownedCids || [])]);
    if (uid) {
      safeWriteOwnedCidsStorage(themeStorage, uid, next);
    }
    commit({ ownedCids: next });
    return true;
  }

  function syncOwnedCids(serverOwnedCids) {
    if (!Array.isArray(serverOwnedCids)) return false;
    const uid = normalizeId(state.user?.id);
    const next = sanitizeOwnedCidList(serverOwnedCids);
    if (uid) {
      safeWriteOwnedCidsStorage(themeStorage, uid, next);
    }
    commit({
      ownedCids: next,
      ownedCidsSynced: true,
    });
    return true;
  }

  function removeOwnedCid(cid) {
    const clean = String(cid ?? "").replace(/^c_/, "").trim();
    if (!clean) return false;
    const uid = normalizeId(state.user?.id);
    const next = (state.ownedCids || []).filter((item) => item !== clean);
    if (uid) {
      safeWriteOwnedCidsStorage(themeStorage, uid, next);
    }
    commit({ ownedCids: next });
    return true;
  }

  function setSlotStatus(slotStatus) {
    commit({ slotStatus: slotStatus && typeof slotStatus === "object" ? { ...slotStatus } : slotStatus });
  }

  function setUpdateInfo(info) {
    if (state.role !== "admin" || !info || typeof info !== "object") {
      if (state.updateInfo !== null) {
        commit({ updateInfo: null });
      }
      return;
    }
    const releaseUrl = String(info.releaseUrl || "").trim();
    commit({
      updateInfo: {
        currentVersion: String(info.currentVersion || "").trim(),
        latestVersion: info.latestVersion ? String(info.latestVersion).trim() : null,
        hasUpdate: Boolean(info.hasUpdate),
        releaseUrl: releaseUrl.startsWith("https://github.com/") ? releaseUrl : "",
        releaseName: String(info.releaseName || "").trim(),
        checkedAt: info.checkedAt || null,
      },
    });
  }

  function setUnreadScheduledCount(count) {
    const next = Math.max(0, Math.floor(Number(count) || 0));
    if (state.unreadScheduledCount !== next) {
      commit({ unreadScheduledCount: next });
    }
  }

  function setRelayMeta(relay) {
    commit({ relay: relay && typeof relay === "object" ? { ...state.relay, ...relay } : state.relay });
  }

  function closeCanvasPanel({ reason = "user" } = {}) {
    if (!state.canvasState.open) return;
    const snapshot = {
      cid: state.cid,
      canvasState: { ...state.canvasState },
      reason,
    };
    invokeHooks(canvasCloseHooks, snapshot);
    const nextCanvas = {
      ...state.canvasState,
      open: false,
      fullscreen: false,
    };
    commit({
      canvasState: nextCanvas,
      activePanel: state.activePanel === PANEL_MODES.CANVAS ? PANEL_MODES.NONE : state.activePanel,
    });
  }

  function closeTaskPanel({ reason = "user" } = {}) {
    if (!state.taskPanelState.open && !state.taskPanelState.takeoverActive) return;
    const snapshot = {
      cid: state.taskPanelState.cid || state.cid,
      takeoverActive: Boolean(state.taskPanelState.takeoverActive),
      leaseOwner: state.taskPanelState.leaseOwner,
      reason,
    };
    const nextTask = {
      ...state.taskPanelState,
      open: false,
      takeoverActive: false,
      leaseOwner: null,
      connectionState: "idle",
    };
    commit({
      taskPanelState: nextTask,
      activePanel: state.activePanel === PANEL_MODES.TASK ? PANEL_MODES.NONE : state.activePanel,
    });
    invokeHooks(taskCloseHooks, snapshot);
  }

  function clearSession() {
    closeTaskPanel({ reason: "logout" });
    closeCanvasPanel({ reason: "logout" });
    streamEpoch += 1;
    commit({
      user: null,
      role: "guest",
      updateInfo: null,
      unreadScheduledCount: 0,
      slotStatus: null,
      view: "chat",
      viewParams: {},
      cid: "",
      isTemporary: false,
      tempId: null,
      ownedCids: [],
      ownedCidsSynced: false,
      activeTurns: [],
      conversations: [],
      pinnedConversations: [],
      conversationsCursor: null,
      conversationsHasMore: false,
      conversationsQuery: "",
      conversationsLoading: false,
      conversationsError: null,
      activeStream: createIdleStream(streamEpoch),
      queueState: null,
      activeGemId: null,
      activePanel: PANEL_MODES.NONE,
      canvasState: createInitialCanvasState(),
      taskPanelState: createInitialTaskPanelState(),
    });
  }

  function setThemeMode(mode) {
    if (!THEME_MODES.includes(mode)) {
      throw new RangeError(`不支持的主题模式: ${String(mode)}`);
    }
    safeWriteThemeStorage(themeStorage, mode);
    const resolved = resolveTheme(mode);
    commit({
      themeMode: mode,
      resolvedTheme: resolved,
    });
    applyThemeToDocument(mode, resolved);
    return resolved;
  }

  function setView(view, params = {}) {
    if (!WORKSPACE_VIEWS.includes(view)) {
      throw new RangeError(`不支持的工作区视图: ${String(view)}`);
    }
    if (view !== "chat") {
      closeTaskPanel({ reason: "route_change" });
      closeCanvasPanel({ reason: "route_change" });
    }
    commit({
      view,
      viewParams: params && typeof params === "object" ? { ...params } : {},
      mobileDrawerOpen: false,
    });
  }

  function setSidebarCollapsed(collapsed) {
    commit({ sidebarCollapsed: Boolean(collapsed) });
  }

  function setMobileDrawerOpen(open) {
    commit({ mobileDrawerOpen: Boolean(open) });
  }

  function setActiveConversation(cid, { isTemporary = false, tempId = null, turns = null } = {}) {
    const nextCid = normalizeId(cid);
    const nextTemp = Boolean(isTemporary);
    const nextTempId = nextTemp ? (normalizeId(tempId) || nextCid || generateFallbackId("temp")) : null;
    const cidChanged = nextCid !== state.cid || nextTemp !== state.isTemporary;

    if (cidChanged && state.taskPanelState.open) {
      closeTaskPanel({ reason: "conversation_change" });
    }
    if (cidChanged && state.canvasState.open) {
      closeCanvasPanel({ reason: "conversation_change" });
    }

    streamEpoch += 1;
    const patch = {
      cid: nextCid,
      isTemporary: nextTemp,
      tempId: nextTempId,
      activeStream: createIdleStream(streamEpoch),
      queueState: null,
    };
    if (Array.isArray(turns)) {
      patch.activeTurns = [...turns];
    } else if (cidChanged) {
      patch.activeTurns = [];
    }
    commit(patch);
  }

  function startNewConversation({ temporary = false, tempId = null } = {}) {
    if (state.taskPanelState.open) {
      closeTaskPanel({ reason: "new_conversation" });
    }
    if (state.canvasState.open) {
      closeCanvasPanel({ reason: "new_conversation" });
    }
    const isTemp = Boolean(temporary);
    const resolvedTempId = isTemp ? (normalizeId(tempId) || generateFallbackId("temp")) : null;
    streamEpoch += 1;
    commit({
      view: "chat",
      viewParams: {},
      cid: "",
      isTemporary: isTemp,
      tempId: resolvedTempId,
      activeTurns: [],
      activeStream: createIdleStream(streamEpoch),
      queueState: null,
      mobileDrawerOpen: false,
    });
  }

  function setActiveTurns(turns) {
    commit({ activeTurns: Array.isArray(turns) ? [...turns] : [] });
  }

  function setConversations({ items, pinnedItems, nextCursor, hasMore, append = false } = {}) {
    const patch = {};
    if (items !== undefined) {
      patch.conversations = dedupeConversations(state.conversations, items, Boolean(append));
    }
    if (pinnedItems !== undefined) {
      patch.pinnedConversations = dedupeConversations(state.pinnedConversations, pinnedItems, false);
    }
    if (nextCursor !== undefined) {
      patch.conversationsCursor = nextCursor;
    }
    if (hasMore !== undefined) {
      patch.conversationsHasMore = Boolean(hasMore);
    }
    commit(patch);
  }

  function setConversationsQuery(query) {
    commit({ conversationsQuery: String(query ?? "") });
  }

  function setConversationsLoading(loading, error = null) {
    commit({
      conversationsLoading: Boolean(loading),
      conversationsError: error ?? null,
    });
  }

  function beginStream({ userId, cid, requestId, statusText = "" } = {}) {
    const resolvedUserId = normalizeId(userId ?? state.user?.id);
    const resolvedCid = normalizeId(cid !== undefined ? cid : state.cid);
    const resolvedRequestId = normalizeId(requestId) || generateFallbackId("req");
    streamEpoch += 1;

    const nextStream = {
      active: true,
      userId: resolvedUserId,
      cid: resolvedCid,
      requestId: resolvedRequestId,
      epoch: streamEpoch,
      phase: "streaming",
      statusText: String(statusText ?? ""),
      startedAt: Date.now(),
    };

    commit({
      activeStream: nextStream,
      queueState: null,
    });
    return { ...nextStream };
  }

  function isActiveStreamValid(userId, cid, requestId) {
    const active = state.activeStream;
    if (!active || !active.active) return false;

    const currentUserId = normalizeId(state.user?.id);
    if (!currentUserId || !active.userId || currentUserId !== active.userId) {
      return false;
    }

    const evUserId = normalizeId(userId);
    if (!evUserId || evUserId !== active.userId) {
      return false;
    }

    const evRequestId = normalizeId(requestId);
    if (!evRequestId || !active.requestId || evRequestId !== active.requestId) {
      return false;
    }

    const streamCid = normalizeId(active.cid);
    const currentCid = normalizeId(state.cid);
    const eventCid = normalizeId(cid);

    if (streamCid !== "") {
      return eventCid === streamCid && currentCid === streamCid;
    }
    return currentCid === "";
  }

  function adoptActiveStreamCid(userId, newCid, requestId) {
    const trimmedNewCid = normalizeId(newCid);
    if (!trimmedNewCid) return false;
    if (state.view !== "chat") return false;
    const active = state.activeStream;
    if (!active || !active.active) return false;
    if (normalizeId(active.cid) !== "" || normalizeId(state.cid) !== "") return false;
    if (!isActiveStreamValid(userId, "", requestId)) return false;

    const nextStream = { ...active, cid: trimmedNewCid };
    const nextQueue =
      state.queueState && state.queueState.requestId === active.requestId
        ? { ...state.queueState, cid: trimmedNewCid }
        : state.queueState;

    const cleanNewCid = trimmedNewCid.replace(/^c_/, "").trim();
    let nextOwnedCids = state.ownedCids;
    if (!state.isTemporary && cleanNewCid && !/^temp[:_-]/i.test(cleanNewCid) && VALID_OWNED_CID_RE.test(cleanNewCid)) {
      nextOwnedCids = sanitizeOwnedCidList([cleanNewCid, ...(state.ownedCids || [])]);
      const uid = normalizeId(state.user?.id);
      if (uid) {
        safeWriteOwnedCidsStorage(themeStorage, uid, nextOwnedCids);
      }
    }

    commit({
      cid: trimmedNewCid,
      ownedCids: nextOwnedCids,
      activeStream: nextStream,
      queueState: nextQueue,
    });
    return true;
  }

  function guardStreamEvent(payload) {
    if (!payload || typeof payload !== "object") return false;
    return isActiveStreamValid(payload.userId, payload.cid, payload.requestId);
  }

  function updateStreamPhase(arg1, arg2, arg3, arg4, arg5) {
    // Support BOTH 2-arg (phase, statusText) and 5-arg (userId, cid, requestId, phase, statusText) signatures
    let phase;
    let statusText;
    if (arguments.length <= 2) {
      if (!state.activeStream.active) return false;
      phase = arg1;
      statusText = arg2;
    } else {
      if (!isActiveStreamValid(arg1, arg2, arg3)) return false;
      phase = arg4;
      statusText = arg5;
    }
    const nextStream = {
      ...state.activeStream,
      phase: String(phase ?? state.activeStream.phase),
      statusText: statusText !== undefined ? String(statusText ?? "") : state.activeStream.statusText,
    };
    commit({ activeStream: nextStream });
    return true;
  }

  function endStream(requestId) {
    const targetReqId = normalizeId(requestId);
    if (targetReqId && state.activeStream.requestId && targetReqId !== state.activeStream.requestId) {
      return;
    }
    const nextQueue =
      !targetReqId || !state.queueState || state.queueState.requestId === targetReqId
        ? null
        : state.queueState;
    commit({
      activeStream: createIdleStream(streamEpoch),
      queueState: nextQueue,
    });
  }

  function setQueueState({ userId, cid, requestId, position = 0, aheadCount = 0, cancelError = "" } = {}) {
    if (!isActiveStreamValid(userId, cid, requestId)) return false;
    const safePos = Number.isFinite(Number(position)) ? Math.max(0, Math.floor(Number(position))) : 0;
    const safeAhead = Number.isFinite(Number(aheadCount)) ? Math.max(0, Math.floor(Number(aheadCount))) : safePos;
    commit({
      queueState: {
        userId: normalizeId(userId),
        cid: normalizeId(cid),
        requestId: normalizeId(requestId),
        position: safePos,
        aheadCount: safeAhead,
        cancelError: String(cancelError || "").trim(),
      },
      activeStream: {
        ...state.activeStream,
        phase: "queued",
      },
    });
    return true;
  }

  function markQueueCancelError(requestId, cancelError = "") {
    if (!state.queueState) return false;
    const targetReqId = normalizeId(requestId);
    if (targetReqId && state.queueState.requestId && targetReqId !== state.queueState.requestId) {
      return false;
    }
    commit({
      queueState: {
        ...state.queueState,
        cancelError: String(cancelError || "").trim(),
      },
    });
    return true;
  }

  function clearQueueState(requestId) {
    const targetReqId = normalizeId(requestId);
    if (!state.queueState) return;
    if (targetReqId && state.queueState.requestId && targetReqId !== state.queueState.requestId) {
      return;
    }
    commit({ queueState: null });
  }

  function setMode(mode) {
    if (!CHAT_MODES.includes(mode)) {
      throw new RangeError(`不支持的输入模式: ${String(mode)}`);
    }
    const prefs = readComposerPrefs();
    writeComposerPrefs({ ...prefs, mode });
    if (state.cid) {
      recordConversationPrefs(state.cid, { mode });
    }
    commit({ mode });
  }

  function setModel(modelId) {
    const cleanModel = String(modelId ?? "").trim();
    if (cleanModel) {
      const prefs = readComposerPrefs();
      writeComposerPrefs({ ...prefs, model: cleanModel });
      if (state.cid) {
        recordConversationPrefs(state.cid, { model: cleanModel });
      }
    }
    commit({ model: cleanModel });
  }

  function setModels(models) {
    commit({ models: Array.isArray(models) ? [...models] : [] });
  }

  function setThinkingLevel(level) {
    commit({ thinkingLevel: normalizeThinkingLevel(level) });
  }

  function toggleTool(toolId) {
    const normalized = String(toolId ?? "").trim();
    if (!SUPPORTED_TOOLS.includes(normalized)) {
      throw new RangeError(`不支持的工具开关: ${normalized}`);
    }
    const exists = state.tools.includes(normalized);
    const nextTools = exists
      ? state.tools.filter((t) => t !== normalized)
      : [...state.tools, normalized];
    commit({ tools: nextTools });
    return [...nextTools];
  }

  function setTools(tools) {
    const unique = [];
    if (Array.isArray(tools)) {
      for (const t of tools) {
        const normalized = String(t ?? "").trim();
        if (SUPPORTED_TOOLS.includes(normalized) && !unique.includes(normalized)) {
          unique.push(normalized);
        }
      }
    }
    commit({ tools: unique });
    return [...unique];
  }

  function setActiveGem(gemId) {
    commit({ activeGemId: gemId ? normalizeId(gemId) : null });
  }

  function registerPanelLifecycleHooks({ onBeforeCloseCanvas, onBeforeCloseTask } = {}) {
    if (typeof onBeforeCloseCanvas === "function") canvasCloseHooks.add(onBeforeCloseCanvas);
    if (typeof onBeforeCloseTask === "function") taskCloseHooks.add(onBeforeCloseTask);
    return () => {
      if (typeof onBeforeCloseCanvas === "function") canvasCloseHooks.delete(onBeforeCloseCanvas);
      if (typeof onBeforeCloseTask === "function") taskCloseHooks.delete(onBeforeCloseTask);
    };
  }

  function openCanvasPanel(canvasPayload = {}) {
    if (state.taskPanelState.open || state.taskPanelState.takeoverActive) {
      closeTaskPanel({ reason: "canvas_opened" });
    }
    const content = String(canvasPayload.content ?? "");
    const upstreamContent =
      canvasPayload.upstreamContent !== undefined
        ? String(canvasPayload.upstreamContent ?? "")
        : content;
    const nextCanvas = {
      open: true,
      canvasId: normalizeId(canvasPayload.canvasId) || generateFallbackId("canvas"),
      title: String(canvasPayload.title ?? ""),
      language: String(canvasPayload.language ?? ""),
      kind: String(canvasPayload.kind ?? "document"),
      content,
      upstreamContent,
      isInteractive: Boolean(canvasPayload.isInteractive),
      mode: canvasPayload.mode === "code" ? "code" : "preview",
      fullscreen: Boolean(canvasPayload.fullscreen),
      dirty: canvasPayload.dirty !== undefined ? Boolean(canvasPayload.dirty) : content !== upstreamContent,
    };
    commit({
      activePanel: PANEL_MODES.CANVAS,
      canvasState: nextCanvas,
    });
  }

  function updateCanvasContent(content, { markDirty = true } = {}) {
    const nextContent = String(content ?? "");
    const nextDirty = markDirty ? nextContent !== state.canvasState.upstreamContent : false;
    commit({
      canvasState: {
        ...state.canvasState,
        content: nextContent,
        upstreamContent: markDirty ? state.canvasState.upstreamContent : nextContent,
        dirty: nextDirty,
      },
    });
  }

  function setCanvasMode(mode) {
    const normalized = mode === "code" ? "code" : "preview";
    commit({
      canvasState: {
        ...state.canvasState,
        mode: normalized,
      },
    });
  }

  function setCanvasFullscreen(fullscreen) {
    commit({
      canvasState: {
        ...state.canvasState,
        fullscreen: Boolean(fullscreen),
      },
    });
  }

  function openTaskPanel(taskPayload = {}) {
    if (state.canvasState.open) {
      closeCanvasPanel({ reason: "task_opened" });
    }
    const nextTask = {
      open: true,
      cid: normalizeId(taskPayload.cid ?? state.cid),
      takeoverActive: Boolean(taskPayload.takeoverActive),
      paused: Boolean(taskPayload.paused),
      connectionState: String(taskPayload.connectionState ?? "connecting"),
      leaseOwner: taskPayload.leaseOwner ?? null,
      statusText: String(taskPayload.statusText ?? ""),
    };
    commit({
      activePanel: PANEL_MODES.TASK,
      taskPanelState: nextTask,
    });
  }

  function setTaskTakeover(active, leaseOwner = null) {
    commit({
      taskPanelState: {
        ...state.taskPanelState,
        takeoverActive: Boolean(active),
        leaseOwner: active ? (leaseOwner ?? state.user?.id ?? null) : null,
      },
    });
  }

  function setTaskPaused(paused) {
    commit({
      taskPanelState: {
        ...state.taskPanelState,
        paused: Boolean(paused),
      },
    });
  }

  function setTaskConnectionState(connState) {
    commit({
      taskPanelState: {
        ...state.taskPanelState,
        connectionState: String(connState ?? "idle"),
      },
    });
  }

  function destroy() {
    destroyed = true;
    if (mediaQueryList && mediaQueryListener) {
      if (typeof mediaQueryList.removeEventListener === "function") {
        mediaQueryList.removeEventListener("change", mediaQueryListener);
      } else if (typeof mediaQueryList.removeListener === "function") {
        mediaQueryList.removeListener(mediaQueryListener);
      }
    }
    mediaQueryListener = null;
    listeners.clear();
    canvasCloseHooks.clear();
    taskCloseHooks.clear();
  }

  setupSystemThemeListener();
  applyThemeToDocument(state.themeMode, state.resolvedTheme);

  return {
    getState,
    subscribe,
    setUser,
    getOwnedCids,
    hasOwnedCid,
    recordOwnedCid,
    syncOwnedCids,
    removeOwnedCid,
    setSlotStatus,
    setUpdateInfo,
    setUnreadScheduledCount,
    setRelayMeta,
    clearSession,
    setThemeMode,
    applyTheme,
    setView,
    setSidebarCollapsed,
    setMobileDrawerOpen,
    setActiveConversation,
    startNewConversation,
    setActiveTurns,
    setConversations,
    setConversationsQuery,
    setConversationsLoading,
    beginStream,
    isActiveStreamValid,
    adoptActiveStreamCid,
    guardStreamEvent,
    updateStreamPhase,
    endStream,
    setQueueState,
    markQueueCancelError,
    clearQueueState,
    setMode,
    setModel,
    setModels,
    recordConversationPrefs,
    getConversationPrefs,
    setThinkingLevel,
    toggleTool,
    setTools,
    setActiveGem,
    registerPanelLifecycleHooks,
    openCanvasPanel,
    updateCanvasContent,
    setCanvasMode,
    setCanvasFullscreen,
    closeCanvasPanel,
    openTaskPanel,
    setTaskTakeover,
    setTaskPaused,
    setTaskConnectionState,
    closeTaskPanel,
    destroy,
  };
}

export const appStore = createAppStore();
