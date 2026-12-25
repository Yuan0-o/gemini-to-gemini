import "katex/dist/katex.min.css";
import "highlight.js/styles/github-dark.min.css";
import "./styles.css";
import "./styles/media.css";
import "./styles/render.css";
import "./styles/composer-task.css";
import "./styles/workspace-views.css";
import "./styles/admin.css";
import "./styles/beautify.css";

import { Icons, geminiSparkleSvg } from "./icons.js";
import { UI_COPY, formatCopy } from "./core/ui-copy.js";
import { appStore, sanitizeModelId, shouldReloadActiveConversationOnSync, themeColorFor, THEME_STORAGE_KEY } from "./core/app-store.js";
import { createLoginThemePicker } from "./features/login-theme-picker.js";
import { createSlotPicker } from "./features/slot-picker.js";
import { draftStore } from "./core/draft-store.js";
import { overlayManager, OVERLAY_TYPES } from "./core/overlay-manager.js";
import { buildMediaDescriptor, createApiClient, generateRequestId, translateError } from "./core/api-client.js";
import { registerDefaultLightbox, revokeAllTrackedBlobUrls } from "./features/media-gallery.js";
import {
  AUTH_BROADCAST_CHANNEL,
  AUTH_EPOCH_SYNC_KEY,
  LOGIN_NOTICE_KEY,
  buildAuthEpochUrl,
  clientScopeId,
  decideBootAuthEpoch,
  decideRemoteAuthTransition,
  decideStaleEntryNavigation,
  staleSkipFallbackDelayMs,
  isBackForwardTraversal,
  generateAuthEpoch,
  getUrlAuthEpoch,
  isStaleHistoryEntry,
  parseAuthSyncMessage,
  readAuthSync,
  readSessionAuthEpoch,
  resolvePostLoginHash,
  writeAuthSync,
  writeSessionAuthEpoch,
} from "./core/auth-session.js";
import {
  purgeAllMediaCaches,
  purgeUserMediaCache,
  setActiveMediaCacheUser,
} from "./core/media-cache.js";
import { renderMarkdownPipeline } from "./render/markdown-katex.js";
import {
  createTurnRenderer,
  deriveErrorRetryMode,
  extractStreamErrorMessage,
  mediaToolFailureMessage,
} from "./render/turn-renderer.js";
import { createComposer, resolveAvailableModels, thinkingVisibleFromState, tierFromComposerState } from "./features/composer.js";
import { createTaskPanel } from "./features/task-panel.js";
import { accountTierLabel, coerceModelForTier, coerceTaskModel, normalizeAccountTier } from "./core/model-tier.js";
import { createSidebar } from "./features/sidebar.js";
import { RENDER_VENDORS_READY_EVENT } from "./render/render-vendors.js";

// Secondary views (Images Studio / Daily Brief) load on first open, not first paint.
// Removed surfaces (Images Studio / Daily Brief / Gems / Saved Info /
// Extensions): no route mounts them any more; hashes redirect to chat and
// the backend answers 410. The view-host plumbing below stays inert.
const SECONDARY_VIEWS = Object.freeze([]);

const PERSONALIZATION_VIEWS = Object.freeze([]);

const REMOVED_VIEWS = new Set([
  "images",
  "daily-brief",
  "gems",
  "saved-info",
  "extensions",
  "personalization",
]);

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

// Login page and workspace shell copy
const AUTH_COPY = Object.freeze({
  title: "Sign in to Gemini Workspace",
  subtitle: "Gemini's private twin. Chats stay local, temporary ones vanish, and media passes straight through.",
  username: "Username",
  password: "Password",
  submit: "Sign in",
  submitting: "Signing in...",
  invalidCredentials: "Incorrect username or password. Please try again.",
  sessionExpired: "Your session has expired. Please sign in again.",
  unauthorizedPage: "This account does not have access to that page.",
  invalidRemoteLoginRoute: "No matching remote sign-in slot was found. Returned to the workspace.",
  emptyFields: "Please enter your username and password.",
  slotNeedLoginHint: "The linked account sign-in has expired. Please ask an administrator to verify it again.",
  slotNeedLoginAdminAction: "Go to admin console",
  loadingConversation: "Loading conversation...",
  chatGreeting: "Hi, where should we start?",
  conversationNoAccess: "This account does not have access to that chat.",
  clearGem: "Clear Gem",
  usingGemPrefix: "Current Gem: ",
  scrollToBottom: "Scroll to bottom",
  quickPrompts: Object.freeze([
    { label: "Derive formulas and code", prompt: "Explain the core principles of the Fast Fourier Transform (FFT) using math formulas and Python code, comparing the two." },
    { label: "In-depth research plan", prompt: "Create a structured technical proposal comparing the pros and cons of common streaming architectures, with a table." },
    { label: "Creative image concept", prompt: "Come up with a high-quality image prompt for a cyberpunk cafe on a rainy night." },
  ]),
});

const ROUTE_VIEW_SET = new Set([
  "chat",
  ...SECONDARY_VIEWS,
  ...PERSONALIZATION_VIEWS,
  "personalization",
  "admin",
]);

const VIEW_TITLE_MAP = Object.freeze({
  chat: "Gemini",
  images: UI_COPY.nav.images,
  "daily-brief": UI_COPY.nav.dailyBrief,
  gems: UI_COPY.nav.gems,
  "saved-info": UI_COPY.nav.savedInfo,
  extensions: UI_COPY.nav.extensions,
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
    return { kind: "workspace", view: "chat", cid: "", shareToken: "" };
  }
  const queryIdx = clean.indexOf("?");
  const pathPart = queryIdx >= 0 ? clean.slice(0, queryIdx) : clean;
  const queryPart = queryIdx >= 0 ? clean.slice(queryIdx + 1) : "";
  let shareToken = "";
  if (queryPart) {
    try {
      shareToken = String(new URLSearchParams(queryPart).get("shareToken") || "").trim();
    } catch {
      shareToken = "";
    }
  }
  const [seg0, seg1] = pathPart.split("/");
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
    return { kind: "workspace", view: "chat", cid, shareToken };
  }
  if (REMOVED_VIEWS.has(head)) {
    return { kind: "workspace", view: "chat", cid: "", shareToken: "" };
  }
  if (ROUTE_VIEW_SET.has(head)) {
    return { kind: "workspace", view: head, cid: "", shareToken: "" };
  }
  return { kind: "workspace", view: "chat", cid: "", shareToken: "" };
}

function buildAppHash(view, cid = "", shareToken = "") {
  if (view === "chat") {
    if (!cid) return "#/chat";
    const base = `#/chat/${encodeURIComponent(cid)}`;
    return shareToken ? `${base}?shareToken=${encodeURIComponent(shareToken)}` : base;
  }
  return `#/${encodeURIComponent(view)}`;
}

function setThemeMetaColor(stateOrResolved) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  const mode = stateOrResolved && typeof stateOrResolved === "object" ? stateOrResolved.themeMode : "";
  const resolved = stateOrResolved && typeof stateOrResolved === "object"
    ? stateOrResolved.resolvedTheme
    : stateOrResolved;
  meta.setAttribute("content", themeColorFor(mode, resolved));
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
    throw new Error("#app mount container not found");
  }

  let sharedLightbox = null;
  let currentMode = "boot"; // boot | login | remote-login | workspace | slave-admin
  let cleanupLoginScreen = null;
  function destroyLoginScreen() {
    const cleanup = cleanupLoginScreen;
    cleanupLoginScreen = null;
    try { cleanup?.(); } catch {}
  }
  let serverNodeType = "master"; // master | slave
  let pendingPostLoginHash = "";
  let activeAuthEpoch = "";
  let authTransitionInFlight = false;
  let authBroadcastChannel = null;
  let lastKnownUserId = "";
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
  let taskPanelCtrl = null;
  let composerCtrl = null;
  let secondaryViewsCtrl = null;
  let personalizationViewsCtrl = null;
  let adminConsoleCtrl = null;
  let remoteLoginCtrl = null;

  // Workspace DOM refs
  let dom = null;
  let unsubscribeWorkspaceStore = null;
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
  let activeGemName = "";
  let activeConvTaskMeta = null;
  let lastRenderedMobileAvatarUrl = null;
  let autoImageToolActive = false;
  let convLoadEpoch = 0;
  let convLoadController = null;
  let chatErrorState = null; // { message, canRetry, retryAction }
  let lastFailedSubmitPayload = null;
  let convLoading = false;

  function normalizeGatewayLoginUrl(raw){const clean=String(raw||"").trim().replace(/\/+$/,"");if(!clean)return"";try{const parsed=new URL(clean);if(parsed.protocol!=="http:"&&parsed.protocol!=="https:")return"";if(typeof window!=="undefined"&&window.location?.origin&&parsed.origin===window.location.origin)return"";return clean;}catch{return"";}}
  function unregisterEscapeSw(){try{navigator.serviceWorker?.getRegistrations?.().then(rs=>Promise.all((rs||[]).filter(r=>String(r.active?.scriptURL||r.installing?.scriptURL||r.waiting?.scriptURL||"").includes("/sw-escape.js")).map(r=>r.unregister?.().catch(()=>{})))).catch(()=>{});}catch{}}
  let gatewayLoginUrl="";
  function applyGatewayLoginUrl(raw,{persist=true}={}){const next=normalizeGatewayLoginUrl(raw);gatewayLoginUrl=next;api.setGatewayMode?.(Boolean(next));if(persist){try{if(next)localStorage.setItem("og_gateway_login_url",next);else{localStorage.removeItem("og_gateway_login_url");localStorage.removeItem("og_force_logout_pending");}}catch{}}if(next){try{navigator.serviceWorker?.register("/sw-escape.js",{scope:"/"});}catch{}}else unregisterEscapeSw();return next;}
  try{const cachedGw=localStorage.getItem("og_gateway_login_url")||"";if(cachedGw){gatewayLoginUrl=normalizeGatewayLoginUrl(cachedGw);if(!gatewayLoginUrl){localStorage.removeItem("og_gateway_login_url");localStorage.removeItem("og_force_logout_pending");}}}catch{}
  let coolingModalShown=false;
  function forceCoolingLogoutAndRedirect(){ if(!gatewayLoginUrl) return; try{localStorage.setItem("og_force_logout_pending","1");}catch{} void performLogout({callServer:false,force:true,redirectUrl:`${gatewayLoginUrl}/?reauth=1&reason=cooling`}); }
  function onNodeCooling(){ if(!gatewayLoginUrl||coolingModalShown||currentMode==="login")return; coolingModalShown=true; const go=()=>forceCoolingLogoutAndRedirect(); try{const r=overlayManager.confirm?.({title:"当前服务器已进入冷却，无法继续使用",message:"退出并回登录页切换其他账号",confirmText:"退出并回登录页切换其他账号",cancelText:"取消"}); if(r?.then){r.then(ok=>{coolingModalShown=false;if(ok)go();}); return;}}catch{} go(); }
  const api = createApiClient({
    onNodeCooling,
    getRole: () => appStore.getState().role,
    onUnauthorized: (err) => {
      if (err?.authScope === "upstream_slot") {
        const st = appStore.getState();
        appStore.setSlotStatus({
          ...(st.slotStatus || {}),
          googleSignedIn: false,
          accountTier: "",
          googleTier: "",
          health: { ...(st.slotStatus?.health || {}), googleSignedIn: false, accountTier: "", googleTier: "" },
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
        accountTier: "",
        googleTier: "",
        health: { ...(st.slotStatus?.health || {}), googleSignedIn: false, accountTier: "", googleTier: "" },
      });
    },
    onSlotSelectionRequired: ({ revoked = false } = {}) => {
      void requireSlotSelection({ revoked: Boolean(revoked) });
    },
    onMediaRefreshing: ({ message }) => {
      if (message) {
        overlayManager.toast(message, { type: "info", durationMs: 2000 });
      }
    },
  });

  if(gatewayLoginUrl)api.setGatewayMode?.(true);
  const DRAFT_OWNER_STORAGE_KEY = "gem_draft_owner_uid";

  function safeSessionStorage() {
    try {
      return window.sessionStorage ?? null;
    } catch {
      return null;
    }
  }

  function safeLocalStorage() {
    try {
      return window.localStorage ?? null;
    } catch {
      return null;
    }
  }

  function epochUrl(hash = "#/chat") {
    return buildAuthEpochUrl(activeAuthEpoch, hash);
  }

  // Back-from-home exit: landing on a previous account's entry during
  // Back/Forward traversal skips it by continuing Back (never rendering or
  // fetching it), so Back exits the page instead of converting each stale
  // entry into another home entry. If Back cannot move (stack bottom),
  // the fallback sanitizes the entry in place after a short grace period.
  let staleSkipFallbackTimer = null;
  let staleSkipSteps = 0;
  function clearStaleSkipFallback() {
    if (staleSkipFallbackTimer) {
      clearTimeout(staleSkipFallbackTimer);
      staleSkipFallbackTimer = null;
    }
  }
  function skipStaleEntryOrFallback(fallback) {
    staleSkipSteps += 1;
    if (staleSkipSteps > 50) {
      staleSkipSteps = 0;
      clearStaleSkipFallback();
      fallback();
      return;
    }
    clearStaleSkipFallback();
    let canGoBack = null;
    try {
      if (typeof window.navigation?.canGoBack === "boolean") canGoBack = window.navigation.canGoBack;
    } catch {}
    if (canGoBack === false) {
      staleSkipSteps = 0;
      fallback();
      return;
    }
    staleSkipFallbackTimer = setTimeout(() => {
      staleSkipFallbackTimer = null;
      fallback();
    }, staleSkipFallbackDelayMs({ canGoBack }));
    staleSkipFallbackTimer?.unref?.();
    // Traversal committed (document unloading): never let the fallback
    // replace() cancel the Back navigation and loop on the login page.
    try {
      window.addEventListener("pagehide", clearStaleSkipFallback, { once: true });
    } catch {}
    try {
      window.history.back();
    } catch {
      clearStaleSkipFallback();
      fallback();
    }
  }

  function broadcastAuthTransition(type, epoch, userId = "") {
    const message = { type, epoch, userId: String(userId || ""), at: Date.now() };
    writeAuthSync(safeLocalStorage(), message);
    try {
      if (!authBroadcastChannel && typeof BroadcastChannel === "function") {
        authBroadcastChannel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
      }
      authBroadcastChannel?.postMessage?.(message);
    } catch {}
    return message;
  }

  // Bind per-account (and per-slot when multi-slot) browser stores (drafts + media cache).
  // Scoping isolates accounts & workspaces; logout additionally purges.
  function syncDraftOwnerUser(user, slotMeta = null) {
    const nextUid = String(user?.id || "").trim();
    lastKnownUserId = nextUid;
    const st = appStore.getState();
    const activeTarget =
      slotMeta && slotMeta.activeSlotTarget !== undefined
        ? slotMeta.activeSlotTarget
        : st.activeSlotTarget;
    const allowedList = Array.isArray(slotMeta?.allowedSlots)
      ? slotMeta.allowedSlots
      : st.allowedSlots;
    const scopeId = nextUid
      ? clientScopeId(user, activeTarget, allowedList && allowedList.length ? allowedList : null)
      : "";
    draftStore.setActiveUser?.(scopeId);
    void setActiveMediaCacheUser(scopeId).catch(() => {});
    try {
      window.sessionStorage?.removeItem?.(DRAFT_OWNER_STORAGE_KEY);
    } catch {}
  }

  let slotSelectionInFlight = false;
  async function requireSlotSelection({ revoked = false } = {}) {
    if (authTransitionInFlight || slotSelectionInFlight || currentMode === "slot-picker") return;
    slotSelectionInFlight = true;
    try {
      abortActiveChatStreamOnly();
      abortConvLoad();
      closeSharedLightbox();
      taskPanelCtrl?.close?.({ reason: "slot_selection" });
      destroyRemoteLoginMode({ stopRemote: false });
      destroyWorkspaceShell();

      let me = null;
      try {
        me = await api.getMe();
      } catch {
        me = null;
      }
      if (!me?.user) {
        renderLoginScreen({ notice: revoked ? UI_COPY.feedback.slotSelectionRevoked : "" });
        return;
      }
      const slots = Array.isArray(me.allowedSlots) ? me.allowedSlots : [];
      const slotMeta = {
        allowedSlots: slots,
        activeSlotTarget: String(me.activeSlotTarget || "").trim(),
        slotSelectionRequired: true,
        slotRevoked: Boolean(revoked || me.slotRevoked),
      };
      syncDraftOwnerUser(me.user, slotMeta);
      appStore.setUser(me.user, slotMeta);
      renderSlotPickerScreen({
        user: me.user,
        allowedSlots: slots,
        revoked: Boolean(revoked || me.slotRevoked),
      });
    } finally {
      slotSelectionInFlight = false;
    }
  }

  let slotSwitchInFlight = false;
  async function switchWorkspaceSlot(targetSlot) {
    if (authTransitionInFlight || slotSwitchInFlight) return { ok: false };
    const cleanTarget = String(targetSlot || "").trim();
    if (!cleanTarget) return { ok: false };
    const st = appStore.getState();
    const currentTarget = String(st.activeSlotTarget || st.user?.slotId || "").trim();
    if (cleanTarget === currentTarget) return { ok: true, unchanged: true };

    const slots = Array.isArray(st.allowedSlots) ? st.allowedSlots : [];
    const targetObj = slots.find((s) => String(s.target || "") === cleanTarget);
    if (targetObj && (!targetObj.enabled || targetObj.status === "disabled" || targetObj.status === "offline")) {
      overlayManager.toast(
        targetObj.status === "offline"
          ? "The node hosting this workspace is currently offline."
          : "This workspace is currently unavailable.",
        { type: "error", durationMs: 3200 },
      );
      return { ok: false };
    }

    const isStreaming = Boolean(activeChatStream || st.activeStream?.active);
    if (isStreaming) {
      const currentObj = slots.find((s) => String(s.target || "") === currentTarget);
      const currentName = String(currentObj?.name || st.user?.slotName || "your current workspace");
      const confirmed = await overlayManager.confirm({
        title: UI_COPY.confirmToast.switchWorkspaceTitle,
        message: formatCopy(UI_COPY.confirmToast.switchWorkspaceMessageTemplate, { current: currentName }),
        confirmText: UI_COPY.confirmToast.switchWorkspaceConfirm,
        cancelText: UI_COPY.confirmToast.cancel,
      });
      if (!confirmed) return { ok: false, cancelled: true };
    }

    slotSwitchInFlight = true;
    try {
      await api.selectSlot(cleanTarget);
    } catch (err) {
      slotSwitchInFlight = false;
      const translated = translateError(err, { role: st.role, context: "auth_slot" });
      overlayManager.toast(translated.message || UI_COPY.feedback.serviceUnavailable, {
        type: "error",
        durationMs: 3600,
      });
      return { ok: false, error: err };
    }

    // Server accepted the switch: detach client SSE only (do NOT call /chat/stop;
    // server generation keeps running in the previous slot), rotate epoch, and hard-replace.
    authTransitionInFlight = true;
    try {
      abortActiveChatStreamOnly();
      abortConvLoad();
      closeSharedLightbox();
      taskPanelCtrl?.close?.({ reason: "slot_switch" });
      api.resetSessionState?.("SLOT_SWITCH");
      const nextEpoch = generateAuthEpoch();
      activeAuthEpoch = nextEpoch;
      writeSessionAuthEpoch(safeSessionStorage(), nextEpoch);
      broadcastAuthTransition("slot", nextEpoch, st.user?.id || "");
      window.location.replace(buildAuthEpochUrl(nextEpoch, "#/chat"));
      return { ok: true, epoch: nextEpoch };
    } catch {
      authTransitionInFlight = false;
      slotSwitchInFlight = false;
      return { ok: false };
    }
  }

  function closeSharedLightbox() {
    if (!sharedLightbox) return;
    const lightbox = sharedLightbox;
    sharedLightbox = null;
    registerDefaultLightbox(null);
    try {
      void lightbox.close?.("logout");
    } catch {}
    try {
      void lightbox.destroy?.();
    } catch {}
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
        if (realCid && appStore.isRecentlyDeleted?.(realCid)) {
          detachedPendingJobs.delete(reqId);
          clearSidebarGeneratingState({ cid: realCid, requestId: reqId, removeOrphanPending: true });
          continue;
        }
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
            title: entry.title || statusRes?.provisionalTitle || "New chat",
            mode: statusRes?.mode || entry.mode || "",
            model: statusRes?.model || entry.model || "",
            isGenerating: Boolean(statusRes?.isGenerating),
            activeRequestId: statusRes?.isGenerating ? reqId : "",
            moveToTop: false,
          });
        }
        if (statusRes?.done || statusRes?.stopping) {
          detachedPendingJobs.delete(reqId);
          clearSidebarGeneratingState({ cid: realCid || entry.cid, requestId: reqId, removeOrphanPending: !realCid && !entry.cid });
          if (entry.useStudioImageEndpoint) {
            secondaryViewsCtrl?.invalidateCaches?.({ images: true });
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
    const desiredInterval = hasAnyUnresolvedPendingJob() ? 4000 : 8000;
    if (bgRunningPollTimer && bgRunningPollIntervalMs === desiredInterval) return;
    if (bgRunningPollTimer) {
      clearInterval(bgRunningPollTimer);
      bgRunningPollTimer = null;
      bgRunningPollIntervalMs = 0;
    }
    bgRunningPollIntervalMs = desiredInterval;
    bgRunningPollTimer = setInterval(async () => {
      if (typeof document !== "undefined" && document.hidden) return;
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
      const nextDesired = hasAnyUnresolvedPendingJob() ? 4000 : 8000;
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
    const targetUrl = epochUrl(target);
    const alreadyThere =
      window.location.hash === target &&
      getUrlAuthEpoch(window.location.search) === activeAuthEpoch;
    if (alreadyThere) return;
    expectedSilentHash = target;
    const parsed = parseAppHash(target);
    const historyState = {
      authEpoch: activeAuthEpoch,
      view: parsed.kind === "workspace" ? parsed.view : parsed.kind,
      cid: parsed.kind === "workspace" ? parsed.cid || "" : "",
    };
    try {
      if (push) {
        window.history.pushState(historyState, "", targetUrl);
      } else {
        window.history.replaceState(historyState, "", targetUrl);
      }
    } catch {
      // Fall through to location.hash below
    }
    // Under Chromium history IPC throttling, pushState/replaceState may silently no-op; verify and fallback!
    if (window.location.hash !== target) {
      expectedSilentHash = target;
      if (push) {
        window.location.hash = target;
      } else {
        // Replace, never push an extra entry the Back button must cross.
        window.location.replace(targetUrl);
      }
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
    // A dangling confirm (e.g. logout) must not survive shell teardown.
    void overlayManager.closeByType?.(OVERLAY_TYPES.CONFIRM, "destroy");
    clearAllWorkspaceTimers();
    detachedPendingJobs.clear();
    abortActiveChatStreamOnly();
    abortConvLoad();
    closeSharedLightbox();
    revokeAllTrackedBlobUrls();
    if (unsubscribeWorkspaceStore) {
      unsubscribeWorkspaceStore();
      unsubscribeWorkspaceStore = null;
    }
    try {
      taskPanelCtrl?.destroy?.();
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
      adminConsoleCtrl?.destroy?.();
    } catch {}
    try {
      sidebarCtrl?.destroy?.();
    } catch {}
    stopWorkspaceEventSync();
    lastVisibleTopView = "";
    sidebarCtrl = null;
    turnRenderer = null;
    canvasDrawer = null;
    taskPanelCtrl = null;
    composerCtrl = null;
    secondaryViewsCtrl = null;
    personalizationViewsCtrl = null;
    adminConsoleCtrl = null;
    dom = null;
    activeGemName = "";
    activeConvTaskMeta = null;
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

  const recentlySettledRequestIds = new Map();
  function recordSettledRequest(requestId) {
    const id = String(requestId || "").trim();
    if (!id) return;
    const now = Date.now();
    recentlySettledRequestIds.set(id, now);
    for (const [key, at] of recentlySettledRequestIds) {
      if (now - at > 60_000) recentlySettledRequestIds.delete(key);
    }
    while (recentlySettledRequestIds.size > 64) {
      recentlySettledRequestIds.delete(recentlySettledRequestIds.keys().next().value);
    }
  }

  function evictDeletedConversation(targetCid) {
    const clean = String(targetCid || "").replace(/^c_/, "").trim();
    if (!clean) return;
    // Immediate eviction: a later SSE event must not drop this deletion
    // via the debounce timer, and pollers must not re-insert it.
    if (typeof sidebarCtrl?.evictConversation === "function") {
      sidebarCtrl.evictConversation(clean, { markDeleted: true });
    } else {
      appStore.removeConversation?.(clean, { markDeleted: true });
    }
    appStore.removeOwnedCid?.(clean);
    for (const [reqId, entry] of Array.from(detachedPendingJobs.entries())) {
      if (String(entry?.cid || "").replace(/^c_/, "").trim() === clean) {
        detachedPendingJobs.delete(reqId);
      }
    }
    secondaryViewsCtrl?.invalidateCaches?.({ images: true });
    if (appStore.getState().cid === clean) {
      resetToNewChat({ fromHistory: true });
    }
  }

  function scheduleSilentCrossDeviceSync(ev = {}) {
    if (currentMode !== "workspace" || !dom) return;
    const immediateCid = String(ev?.cid || "").trim();
    if (ev?.reason === "conversation_deleted" && immediateCid) {
      evictDeletedConversation(immediateCid);
    }
    if (workspaceSyncDebounceTimer) clearTimeout(workspaceSyncDebounceTimer);
    workspaceSyncDebounceTimer = setTimeout(() => {
      workspaceSyncDebounceTimer = null;
      if (currentMode !== "workspace" || !dom) return;
      void sidebarCtrl?.loadConversations?.({ silent: true, force: false });
      const st = appStore.getState();
      const targetCid = String(ev?.cid || "").trim();
      const eventReqId = String(ev?.requestId || "").trim();
      if (ev?.reason === "conversation_deleted" && targetCid) {
        return; // already evicted immediately above
      }
      if (
        !convLoading &&
        !activeChatStream &&
        shouldReloadActiveConversationOnSync({
          reason: ev?.reason || "",
          eventCid: targetCid,
          eventRequestId: eventReqId,
          activeCid: st.cid,
          view: st.view,
          isTemporary: st.isTemporary,
          activeRequestId: activeChatStream?.requestId || "",
          watchRequestId: activeWatchStream?.requestId || "",
          recentlySettled: recentlySettledRequestIds,
        })
      ) {
        void openConversation(st.cid, { fromHistory: true, silent: true });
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
    if (currentMode === "login" || currentMode === "boot" || authTransitionInFlight) return;
    void performLogout({
      callServer: false,
      force: true,
      notice: AUTH_COPY.sessionExpired,
    });
  }

  /**
   * Full account teardown + hard document replace. Used for explicit
   * logout (sidebar already POSTed, or callServer here), session expiry,
   * and cross-tab transitions (epochOverride/targetHash, no broadcast).
   * The replace destroys every JS closure/DOM/blob of the previous
   * account and rotates the auth epoch so Back can never re-enter it.
   */
  async function performLogout({
    callServer = false,
    force = false,
    prevUserId = "",
    notice = "",
    targetHash = "#/login",
    epochOverride = "",
    broadcast = true,
    purgeAll = true,
    redirectUrl = "",
  } = {}) {
    if (authTransitionInFlight) return { ok: false, inFlight: true };
    authTransitionInFlight = true;
    destroyLoginScreen();
    const prevUid =
      String(prevUserId || "").trim() ||
      lastKnownUserId ||
      String(appStore.getState().user?.id || "").trim();
    try {
      // Sever everything in flight first: chat/watch streams, conversation
      // loads, lightbox, and every tracked api-client request/upload.
      abortActiveChatStreamOnly();
      abortConvLoad();
      closeSharedLightbox();
      taskPanelCtrl?.close?.({ reason: "logout" });
      api.resetSessionState?.("LOGOUT");

      if (callServer) {
        try {
          await api.logout();
        } catch (err) {
          if (Number(err?.status || 0) !== 401 && !force) {
            overlayManager.toast(
              "Log out did not reach the server, so this session may still be active. Check your connection and try again.",
              { type: "error", durationMs: 4200 },
            );
            authTransitionInFlight = false;
            return { ok: false, error: err };
          }
        }
      }

      pendingPostLoginHash = "";
      destroyRemoteLoginMode({ stopRemote: false });
      destroyWorkspaceShell();
      rootEl.innerHTML = "";
      try {
        if (document.body) document.body.style.visibility = "hidden";
      } catch {}
      appStore.clearSession();
      syncDraftOwnerUser(null);

      // Purge per-account browser stores on this device. Cross-tab login
      // transitions purge only the previous account, never the new
      // account's freshly written stores in the sibling tab.
      if (purgeAll) {
        draftStore.purgeAllDrafts?.();
        appStore.purgeAllUserLocalStorage?.();
      } else {
        draftStore.purgeUserDrafts?.(prevUid);
        appStore.purgeUserLocalStorage?.(prevUid);
      }
      revokeAllTrackedBlobUrls();
      await Promise.race([
        Promise.resolve(
          purgeAll ? purgeAllMediaCaches() : purgeUserMediaCache(prevUid),
        ).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
      try {
        const registrations = await navigator.serviceWorker?.getRegistrations?.();
        await Promise.all((registrations || []).filter(r=>!gatewayLoginUrl||!String(r.active?.scriptURL||r.installing?.scriptURL||r.waiting?.scriptURL||"").includes("/sw-escape.js")).map((reg) => reg.unregister?.().catch(() => {})));
      } catch {}

      const nextEpoch = String(epochOverride || "").trim() || generateAuthEpoch();
      activeAuthEpoch = nextEpoch;
      writeSessionAuthEpoch(safeSessionStorage(), nextEpoch);
      if (notice) {
        try {
          safeSessionStorage()?.setItem?.(LOGIN_NOTICE_KEY, String(notice));
        } catch {}
      }
      if (broadcast) {
        broadcastAuthTransition(
          targetHash === "#/login" ? "logout" : "login",
          nextEpoch,
          prevUid,
        );
      }
      const gwTarget=normalizeGatewayLoginUrl(gatewayLoginUrl);window.location.replace(redirectUrl || (gwTarget && targetHash==="#/login" && !window.location.search.includes("local=1") ? `${gwTarget}/?reauth=1` : buildAuthEpochUrl(nextEpoch, targetHash)));
      return { ok: true, epoch: nextEpoch };
    } catch {
      // Teardown must never strand the previous account's DOM: fall back
      // to a plain login render if the hard replace itself failed.
      authTransitionInFlight = false;
      try {
        if (document.body) document.body.style.visibility = "";
      } catch {}
      pendingPostLoginHash = "";
      renderLoginScreen();
      return { ok: false };
    }
  }

  // ==================== LOGIN SCREEN ====================
  function renderSlotPickerScreen({
    user,
    allowedSlots = [],
    revoked = false,
    notice = "",
    existingCard = null,
    existingThemePicker = null,
    prefillUsername = "",
  } = {}) {
    let card = existingCard;
    let themePicker = existingThemePicker;

    if (!card) {
      destroyLoginScreen();
      rootEl.innerHTML = "";
      const shell = document.createElement("div");
      shell.className = "login-shell";
      const glow = document.createElement("div");
      glow.className = "lm-glow";
      shell.appendChild(glow);

      card = document.createElement("div");
      card.className = "login-card is-slot-step";
      themePicker = createLoginThemePicker({ doc: document, store: appStore });
      card.appendChild(themePicker.element);
      shell.appendChild(card);
      rootEl.appendChild(shell);
    } else {
      card.classList.add("is-slot-step");
    }

    currentMode = "slot-picker";

    const mountStep2 = () => {
      // Preserve the theme picker node in-place inside .login-card
      for (const child of Array.from(card.childNodes)) {
        if (themePicker?.element && child === themePicker.element) continue;
        child.remove?.();
      }

      const backBtn = document.createElement("button");
      backBtn.type = "button";
      backBtn.className = "gem-slot-back";
      backBtn.setAttribute("aria-label", "Use a different account");
      backBtn.setAttribute("title", "Use a different account");
      const backIcon = document.createElement("span");
      backIcon.className = "gem-slot-back-icon";
      backIcon.setAttribute("aria-hidden", "true");
      backIcon.innerHTML = Icons.chevronRight || "";
      backBtn.appendChild(backIcon);
      card.appendChild(backBtn);

      const stepWrap = document.createElement("div");
      stepWrap.className = "gem-slot-step-body gem-login-step-in";

      const brand = document.createElement("div");
      brand.className = "login-brand gem-slot-brand";

      const sparkleWrap = document.createElement("div");
      sparkleWrap.innerHTML = geminiSparkleSvg(32);
      brand.appendChild(sparkleWrap);

      const h1 = document.createElement("h1");
      h1.id = "gem-slot-picker-title";
      h1.setAttribute("aria-live", "polite");
      h1.textContent = "Choose a workspace";
      brand.appendChild(h1);

      const sub = document.createElement("p");
      sub.className = "gem-slot-account-line";
      const subPrefix = document.createTextNode("Signed in as ");
      const subName = document.createElement("strong");
      subName.textContent = String(user?.username || prefillUsername || "Account");
      sub.appendChild(subPrefix);
      sub.appendChild(subName);
      brand.appendChild(sub);

      stepWrap.appendChild(brand);

      const errBanner = document.createElement("div");
      errBanner.className = "err-banner";
      errBanner.setAttribute("role", "alert");
      const initialNotice = revoked
        ? UI_COPY.feedback.slotSelectionRevoked
        : String(notice || "").trim();
      if (initialNotice) {
        errBanner.textContent = initialNotice;
        errBanner.hidden = false;
      } else {
        errBanner.hidden = true;
      }
      stepWrap.appendChild(errBanner);

      let submitting = false;
      const continueBtn = document.createElement("button");
      continueBtn.type = "button";
      continueBtn.className = "btn-primary gem-login-submit";
      continueBtn.textContent = "Continue";

      const handleConfirm = async (target) => {
        const chosen = String(target || picker.getSelectedTarget() || "").trim();
        if (submitting || !chosen) return;
        submitting = true;
        picker.setBusy(true);
        continueBtn.disabled = true;
        continueBtn.textContent = "Opening workspace…";
        errBanner.hidden = true;

        try {
          const res = await api.selectSlot(chosen);
          const freshMe = await api.getMe().catch(() => null);
          const nextUser = freshMe?.user || user;
          const nextSlots = Array.isArray(freshMe?.allowedSlots)
            ? freshMe.allowedSlots
            : (Array.isArray(res?.allowedSlots) ? res.allowedSlots : allowedSlots);
          const nextTarget = String(res?.activeSlotTarget || freshMe?.activeSlotTarget || chosen).trim();
          const slotMeta = {
            allowedSlots: nextSlots,
            activeSlotTarget: nextTarget,
            slotSelectionRequired: false,
            slotRevoked: false,
          };
          syncDraftOwnerUser(nextUser, slotMeta);
          appStore.setUser(nextUser, slotMeta);
          if (freshMe?.relay) appStore.setRelayMeta(freshMe.relay);

          const targetHash = resolvePostLoginHash(pendingPostLoginHash, {
            nodeType: serverNodeType,
          });
          pendingPostLoginHash = "";
          const loginEpoch = generateAuthEpoch();
          activeAuthEpoch = loginEpoch;
          writeSessionAuthEpoch(safeSessionStorage(), loginEpoch);
          broadcastAuthTransition("login", loginEpoch, nextUser?.id || "");
          window.location.replace(buildAuthEpochUrl(loginEpoch, targetHash));
          return;
        } catch (err) {
          const translated = translateError(err, { role: user?.role || "user", context: "auth_slot" });
          errBanner.textContent = translated.message || UI_COPY.feedback.serviceUnavailable;
          errBanner.hidden = false;
          try {
            const refreshed = await api.getMe();
            if (Array.isArray(refreshed?.allowedSlots)) {
              picker.setSlots(refreshed.allowedSlots);
            }
          } catch {}
          submitting = false;
          picker.setBusy(false);
          continueBtn.textContent = "Continue";
          continueBtn.disabled = !picker.getSelectedTarget();
          picker.focusSelected();
        }
      };

      const picker = createSlotPicker({
        doc: document,
        slots: allowedSlots,
        onSelect: (selTarget) => {
          if (!submitting) continueBtn.disabled = !selTarget;
        },
        onConfirm: (selTarget) => {
          void handleConfirm(selTarget);
        },
      });
      stepWrap.appendChild(picker.element);

      // Fetch quota for ALL picker slots on login progressively via SSE (fallback to REST).
      picker.setQuotaChecking?.(true);
      let loginQuotaStream = null;
      if (typeof api.streamSlotQuotas === "function") {
        loginQuotaStream = api.streamSlotQuotas({
          onSnapshot: (snap) => {
            if (submitting) {
              loginQuotaStream?.abort?.();
              return;
            }
            if (Array.isArray(snap?.allowedSlots) && snap.allowedSlots.length) {
              appStore.setSlotSelectionState?.({ allowedSlots: snap.allowedSlots });
              picker.syncSlotsIfOrderOrTierChanged?.(snap.allowedSlots);
              for (const s of snap.allowedSlots) {
                if (s?.target && (s.quota || s.quotaStatus)) {
                  picker.updateSlotQuota?.(s.target, s.quota, s.quotaStatus || "", s.tier);
                }
              }
            }
          },
          onSlotQuota: ({ target, quota, status, tier }) => {
            if (submitting) {
              loginQuotaStream?.abort?.();
              return;
            }
            picker.updateSlotQuota?.(target, quota, status || "", tier);
          },
          onDone: (done) => {
            if (submitting) return;
            if (Array.isArray(done?.allowedSlots) && done.allowedSlots.length) {
              appStore.setSlotSelectionState?.({ allowedSlots: done.allowedSlots });
              picker.syncSlotsIfOrderOrTierChanged?.(done.allowedSlots);
            }
          },
        });
      } else {
        void api.getSlotQuotas?.().then((r) => {
          if (submitting) return;
          if (Array.isArray(r?.allowedSlots) && r.allowedSlots.length) {
            appStore.setSlotSelectionState?.({ allowedSlots: r.allowedSlots });
            picker.syncSlotsIfOrderOrTierChanged?.(r.allowedSlots);
            for (const s of r.allowedSlots) {
              if (s?.target) picker.updateSlotQuota?.(s.target, s.quota, s.quotaStatus || "", s.tier);
            }
          }
        }).catch(() => {});
      }

      continueBtn.disabled = !picker.getSelectedTarget();
      continueBtn.addEventListener("click", () => {
        void handleConfirm(picker.getSelectedTarget());
      });
      stepWrap.appendChild(continueBtn);

      const switchAccBtn = document.createElement("button");
      switchAccBtn.type = "button";
      switchAccBtn.className = "gem-slot-different-account";
      switchAccBtn.textContent = "Use a different account";
      stepWrap.appendChild(switchAccBtn);

      const handleDifferentAccount = async () => {
        if (submitting) return;
        submitting = true;
        picker.setBusy(true);
        backBtn.disabled = true;
        switchAccBtn.disabled = true;
        try {
          await api.logout();
        } catch {}
        appStore.clearSession();
        syncDraftOwnerUser(null);
        renderLoginScreen({
          prefillUsername: String(user?.username || prefillUsername || ""),
        });
      };

      backBtn.addEventListener("click", () => {
        void handleDifferentAccount();
      });
      switchAccBtn.addEventListener("click", () => {
        void handleDifferentAccount();
      });

      card.appendChild(stepWrap);
      cleanupLoginScreen = () => {
        picker.destroy();
        themePicker?.destroy?.();
      };
      requestAnimationFrame(() => {
        picker.updateScrollableState();
        picker.focusSelected();
      });
    };

    if (existingCard) {
      const reducedMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (reducedMotion) {
        mountStep2();
      } else {
        for (const child of Array.from(card.childNodes)) {
          if (themePicker?.element && child === themePicker.element) continue;
          child.classList?.add?.("gem-login-step-out");
        }
        setTimeout(() => {
          if (currentMode !== "slot-picker") return;
          mountStep2();
        }, 150);
      }
    } else {
      mountStep2();
    }
  }

  function renderLoginScreen({ notice = "", prefillUsername = "" } = {}) {
    destroyLoginScreen();
    currentMode = "login";
    rootEl.innerHTML = "";

    const shell = document.createElement("div");
    shell.className = "login-shell";

    const glow = document.createElement("div");
    glow.className = "lm-glow";
    shell.appendChild(glow);

    const card = document.createElement("div");
    card.className = "login-card";

    // Small theme button in the card's top-right corner; click
    // expands the five-theme menu.
    const themePicker = createLoginThemePicker({ doc: document, store: appStore });
    card.appendChild(themePicker.element);
    cleanupLoginScreen = () => themePicker.destroy();

    const brand = document.createElement("div");
    brand.className = "login-brand";

    const sparkleWrap = document.createElement("div");
    sparkleWrap.innerHTML = geminiSparkleSvg(40);
    brand.appendChild(sparkleWrap);

    const h1 = document.createElement("h1");
    h1.id = "gem-login-title";
    h1.textContent = serverNodeType === "slave" ? "Slave node admin (SLAVE)" : AUTH_COPY.title;
    brand.appendChild(h1);

    const sub = document.createElement("p");
    sub.id = "gem-login-subtitle";
    sub.textContent =
      serverNodeType === "slave"
        ? "Cluster slave node · Admin console and connection secret management only"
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
    if (prefillUsername) userInput.value = String(prefillUsername);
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

    if (prefillUsername) passInput.focus();
    else userInput.focus();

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
        const slotMeta = {
          allowedSlots: Array.isArray(me.allowedSlots)
            ? me.allowedSlots
            : (Array.isArray(loginRes?.allowedSlots) ? loginRes.allowedSlots : []),
          activeSlotTarget: String(me.activeSlotTarget ?? loginRes?.activeSlotTarget ?? "").trim(),
          slotSelectionRequired: Boolean(me.slotSelectionRequired ?? loginRes?.slotSelectionRequired),
          slotRevoked: Boolean(me.slotRevoked),
        };
        syncDraftOwnerUser(me.user, slotMeta);
        appStore.setUser(me.user, slotMeta);
        if (me.relay) {
          appStore.setRelayMeta(me.relay);
        }
        if (slotMeta.slotSelectionRequired && serverNodeType !== "slave") {
          renderSlotPickerScreen({
            user: me.user,
            allowedSlots: slotMeta.allowedSlots,
            revoked: slotMeta.slotRevoked,
            existingCard: card,
            existingThemePicker: themePicker,
            prefillUsername: username,
          });
          return;
        }
        // Always land clean: a pending hash may belong to a previous
        // account and is never honored. Rotating the epoch + replacing
        // the document also drops the login entry from Back history.
        const targetHash = resolvePostLoginHash(pendingPostLoginHash, {
          nodeType: serverNodeType,
        });
        pendingPostLoginHash = "";
        const loginEpoch = generateAuthEpoch();
        activeAuthEpoch = loginEpoch;
        writeSessionAuthEpoch(safeSessionStorage(), loginEpoch);
        broadcastAuthTransition("login", loginEpoch, me.user.id);
        window.location.replace(buildAuthEpochUrl(loginEpoch, targetHash));
        return;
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

  async function ensureSecondaryViews() {
    if (secondaryViewsCtrl) return secondaryViewsCtrl;
    const mod = await import("./features/secondary-views.js");
    secondaryViewsCtrl = mod.createSecondaryViews({
      store: appStore,
      drafts: draftStore,
      overlays: overlayManager,
      api,
      lightbox: sharedLightbox,
      autoLoad: false,
      onJumpToChat: (payload) => {
        const targetCid = typeof payload === "string" ? payload : payload?.cid;
        void openConversation(targetCid);
      },
      onSubmitToChat: (studioPayload) => handleStudioSubmitToChat(studioPayload),
      onNewChat: () => {
        resetToNewChat();
      },
      onBack: () => {
        activateView("chat");
      },
    });
    if (dom?.secondaryHostEl) {
    }
    return secondaryViewsCtrl;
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
      onBack: () => {
        activateView("chat");
      },
    });
    if (dom?.personalizationHostEl) {
      await personalizationViewsCtrl.mount(dom.personalizationHostEl);
    }
    return personalizationViewsCtrl;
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
          void performLogout({ callServer: false, force: true });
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
        void performLogout({ callServer: true });
      },
    });
    return adminConsoleCtrl;
  }

  // ==================== REMOTE LOGIN STANDALONE VIEW ====================
  async function mountRemoteLoginRoute(slotId, slotName = "", nodeId = "") {
    destroyLoginScreen();
    destroyWorkspaceShell();
    destroyRemoteLoginMode({ stopRemote: false });

    const cleanSlotId = String(slotId || "").trim();
    const cleanSlotName = String(slotName || "").trim();
    const cleanNodeId = String(nodeId || "").trim();
    const user = appStore.getState().user;
    if (!user) {
      pendingPostLoginHash = "";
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
    destroyLoginScreen();
    destroyRemoteLoginMode({ stopRemote: false });
    const user = appStore.getState().user;
    if (!user || user.role !== "admin") {
      overlayManager.toast("This is the slave node admin. Administrators only.", { type: "error" });
      await performLogout({ callServer: true, force: true });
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

    document.title = "Slave node admin · Gemini";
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

    const mobileStepPillEl = document.createElement("span");
    mobileStepPillEl.className = "hdr-status-pill mobile-step-pill";
    mobileStepPillEl.hidden = true;

    const mobileConvMenuBtn = document.createElement("button");
    mobileConvMenuBtn.type = "button";
    mobileConvMenuBtn.className = "mobile-hdr-icon-btn";
    mobileConvMenuBtn.title = "Chat actions";
    mobileConvMenuBtn.setAttribute("aria-label", "Chat actions");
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
    mobileAvatarBtn.title = "Settings and account";
    mobileAvatarBtn.setAttribute("aria-label", "Settings and account");
    const mobileAvatarInner = document.createElement("span");
    mobileAvatarInner.className = "mobile-avatar-inner";
    mobileAvatarInner.textContent = "G";
    mobileAvatarBtn.appendChild(mobileAvatarInner);
    mobileAvatarBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      sidebarCtrl?.openSettingsMenu?.(mobileAvatarBtn, { includeTheme: true });
    });

    const mobileComputerBtn = document.createElement("button");
    mobileComputerBtn.type = "button";
    mobileComputerBtn.className = "mobile-hdr-icon-btn mobile-computer-btn";
    mobileComputerBtn.title = "Computer";
    mobileComputerBtn.setAttribute("aria-label", "Open Gemini computer");
    mobileComputerBtn.setAttribute("data-top-action", "computer");
    mobileComputerBtn.hidden = true;
    setIconHtml(mobileComputerBtn, Icons.monitor);
    mobileComputerBtn.addEventListener("click", () => toggleTaskPanel());

    mobileRight.appendChild(mobileComputerBtn);
    mobileRight.appendChild(mobileTempBtn);
    mobileRight.appendChild(mobileNewChatBtn);
    mobileRight.appendChild(mobileStepPillEl);
    mobileRight.appendChild(mobileConvMenuBtn);
    mobileRight.appendChild(mobileAvatarBtn);
    mobileHeaderEl.appendChild(mobileLeft);
    mobileHeaderEl.appendChild(mobileRight);
    mainStageEl.appendChild(mobileHeaderEl);

    // Desktop floating top-right utility bar
    const desktopTopRightEl = document.createElement("div");
    desktopTopRightEl.className = "desktop-top-right";

    const desktopStepPillEl = document.createElement("span");
    desktopStepPillEl.className = "top-pill-btn status-pill-ro";
    desktopStepPillEl.hidden = true;

    const desktopConvMenuBtn = document.createElement("button");
    desktopConvMenuBtn.type = "button";
    desktopConvMenuBtn.className = "top-icon-circle-btn";
    desktopConvMenuBtn.title = "Chat actions";
    desktopConvMenuBtn.setAttribute("aria-label", "Chat actions");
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

    const desktopTempBtn = document.createElement("button");
    desktopTempBtn.type = "button";
    desktopTempBtn.className = "top-icon-circle-btn desktop-temp-btn";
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

    // Desktop chat-page avatar: sole theme-menu entry on wide screens
    // (sidebar footer no longer carries theme adjustment).
    const desktopAvatarBtn = document.createElement("button");
    desktopAvatarBtn.type = "button";
    desktopAvatarBtn.className = "mobile-avatar-ring-btn desktop-avatar-ring-btn";
    desktopAvatarBtn.title = "Settings and account";
    desktopAvatarBtn.setAttribute("aria-label", "Settings and account");
    const desktopAvatarInner = document.createElement("span");
    desktopAvatarInner.className = "mobile-avatar-inner";
    desktopAvatarInner.textContent = "G";
    desktopAvatarBtn.appendChild(desktopAvatarInner);
    desktopAvatarBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      sidebarCtrl?.openSettingsMenu?.(desktopAvatarBtn, { includeTheme: true });
    });

    const desktopComputerBtn = document.createElement("button");
    desktopComputerBtn.type = "button";
    desktopComputerBtn.className = "top-pill-btn computer-pill-btn";
    desktopComputerBtn.title = "Computer";
    desktopComputerBtn.setAttribute("aria-label", "Open Gemini computer");
    desktopComputerBtn.setAttribute("data-top-action", "computer");
    desktopComputerBtn.hidden = true;
    const desktopComputerIco = document.createElement("span");
    desktopComputerIco.className = "gem-inline-ico";
    setIconHtml(desktopComputerIco, Icons.monitor);
    const desktopComputerLbl = document.createElement("span");
    desktopComputerLbl.textContent = "Computer";
    desktopComputerBtn.appendChild(desktopComputerIco);
    desktopComputerBtn.appendChild(desktopComputerLbl);
    desktopComputerBtn.addEventListener("click", () => toggleTaskPanel());

    desktopTopRightEl.appendChild(desktopComputerBtn);
    desktopTopRightEl.appendChild(desktopStepPillEl);
    desktopTopRightEl.appendChild(desktopConvMenuBtn);
    desktopTopRightEl.appendChild(desktopTempBtn);
    desktopTopRightEl.appendChild(desktopAdminBtn);
    desktopTopRightEl.appendChild(desktopAvatarBtn);

    // Slot status warning banner (non-intrusive)
    const slotBannerEl = document.createElement("div");
    slotBannerEl.className = "gem-slot-banner";
    slotBannerEl.setAttribute("role", "alert");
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
    chatErrorBarEl.setAttribute("role", "alert");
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

    const disclaimerEl = document.createElement("p");
    disclaimerEl.className = "gem-chat-disclaimer";
    disclaimerEl.textContent = "Gemini is an AI tool and can make mistakes. Please verify important information.";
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

    const adminHostEl = document.createElement("section");
    adminHostEl.className = "gem-view-host";
    adminHostEl.hidden = true;

    mainStageEl.appendChild(secondaryHostEl);
    mainStageEl.appendChild(personalizationHostEl);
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
      mobileModelCaretSpan,
      mobileTempBtn,
      mobileNewChatBtn,
      mobileStepPillEl,
      mobileConvMenuBtn,
      mobileComputerBtn,
      mobileAvatarBtn,
      mobileAvatarInner,
      desktopAvatarBtn,
      desktopAvatarInner,
      desktopTopRightEl,
      desktopStepPillEl,
      desktopConvMenuBtn,
      desktopComputerBtn,
      desktopTempBtn,
      desktopAdminBtn,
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
      btn.textContent = chatErrorState.retryLabel || UI_COPY.feedback.clickToRetry;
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
    const taskOpen = Boolean(taskPanelCtrl?.isOpen?.() || st.taskPanelState?.open);
    dom.canvasHostEl.hidden = !canvasOpen;
    if (dom.taskHostEl) dom.taskHostEl.hidden = !taskOpen;
    dom.workspaceSplitEl.classList.toggle("has-canvas", canvasOpen);
    dom.workspaceSplitEl.classList.toggle("has-task", taskOpen);
  }

  function taskTakeoverAvailable(state = appStore.getState()) {
    return Boolean(
      state?.slotStatus?.taskTakeoverAvailable ??
        state?.slotStatus?.health?.taskTakeoverAvailable,
    );
  }

  function toggleTaskPanel() {
    const st = appStore.getState();
    const cid = String(st.cid || "").trim();
    if (!cid || st.isTemporary) return;
    if (taskPanelCtrl?.isOpen?.()) {
      taskPanelCtrl.close({ reason: "user" });
      syncPanelHostVisibility();
      syncViewVisibility(appStore.getState());
      return;
    }
    if (!taskPanelCtrl) {
      taskPanelCtrl = createTaskPanel({
        store: appStore,
        api,
        overlays: overlayManager,
        onRelease: ({ cid: targetCid, reason, response } = {}) => {
          const clean = String(targetCid || "").trim();
          if (
            reason !== "conversation_switch" &&
            reason !== "conversation_changed" &&
            clean &&
            clean === appStore.getState().cid &&
            response?.watchRequestId
          ) {
            attachToWatchStream(clean, response.watchRequestId);
          }
        },
        onClose: ({ cid: targetCid, reason, wasGenerating } = {}) => {
          syncPanelHostVisibility();
          syncViewVisibility(appStore.getState());
          const clean = String(targetCid || "").trim();
          if (
            reason !== "conversation_switch" &&
            reason !== "conversation_changed" &&
            reason !== "destroy" &&
            wasGenerating &&
            clean &&
            clean === appStore.getState().cid &&
            !activeChatStream &&
            !activeWatchStream &&
            typeof api.watchConversation === "function"
          ) {
            void api
              .watchConversation(clean)
              .then((r) => {
                if (r?.watchRequestId && appStore.getState().cid === clean && !activeChatStream) {
                  attachToWatchStream(clean, r.watchRequestId);
                }
              })
              .catch(() => {});
          }
        },
      });
      if (dom?.taskHostEl) taskPanelCtrl.mount(dom.taskHostEl);
    }
    // Canvas and Computer share the split slot.
    if (st.canvasState?.open) {
      try { canvasDrawer?.close?.({ reason: "task_panel" }); } catch {}
      appStore.closeCanvasPanel?.({ reason: "task_panel" });
    }
    taskPanelCtrl.open(cid, { canTakeover: taskTakeoverAvailable(st) });
    syncPanelHostVisibility();
    syncViewVisibility(appStore.getState());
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
          (c) =>
            c && !c.nonBlocking && (c.status === "pending" || c.status === "executing") &&
            !/python\s*code\s*output|analyzing\s*python\s*code/i.test(`${c.title || ""} ${c.body || ""}`) &&
            !(Array.isArray(c.actions) && c.actions.length > 0 &&
              c.actions.every((a) => /^(?:show|hide)\s+(?:code|output|details?)\b/i.test(String(a?.label || "").trim()))),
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
    const awaitingConf = computeAwaitingConfirmation(list) || Boolean(activeConvTaskMeta?.pendingConfirmation);
    dom.chatPaneEl.setAttribute("data-mode", appStore.getState().mode || "chat");
    dom.chatPaneEl.classList.toggle("has-messages", hasMessages);
    dom.chatPaneEl.classList.toggle("is-empty", !hasMessages);
    dom.zeroStateWrapEl.hidden = hasMessages;
    if (dom.zeroTitleEl) {
      dom.zeroTitleEl.textContent = AUTH_COPY.chatGreeting;
    }
    dom.threadScrollEl.hidden = !hasMessages;
    if (!hasMessages) {
      dom.scrollBottomBtn?.classList?.remove?.("visible");
      if (dom.threadScrollEl) {
        dom.threadScrollEl.scrollTop = 0;
      }
    }
    dom.convLoadingEl.hidden = !convLoading;
    composerCtrl?.setHasMessages?.(hasMessages);
    composerCtrl?.setAwaitingConfirmation?.(awaitingConf);
  }

  function syncMobileAvatar(state) {
    const avatarInners = [dom?.mobileAvatarInner, dom?.desktopAvatarInner].filter(Boolean);
    if (avatarInners.length === 0) return;
    const avatarUrl = String(
      state?.slotStatus?.googleAvatarStreamUrl ||
        state?.slotStatus?.health?.googleAvatarStreamUrl ||
        "",
    ).trim();
    const displayName = String(
      state?.user?.username ||
        state?.slotStatus?.googleDisplayName ||
        state?.slotStatus?.health?.googleDisplayName ||
        "G",
    ).trim();
    const initial = (displayName[0] || "G").toUpperCase();

    if (avatarUrl && avatarUrl !== lastRenderedMobileAvatarUrl) {
      lastRenderedMobileAvatarUrl = avatarUrl;
      for (const inner of avatarInners) {
        inner.innerHTML = "";
        const img = document.createElement("img");
        img.src = avatarUrl;
        img.alt = "";
        img.addEventListener("error", () => {
          lastRenderedMobileAvatarUrl = "";
          inner.innerHTML = "";
          inner.textContent = initial;
        });
        inner.appendChild(img);
      }
    } else if (!avatarUrl) {
      lastRenderedMobileAvatarUrl = "";
      for (const inner of avatarInners) {
        inner.innerHTML = "";
        inner.textContent = initial;
      }
    }
  }

  function syncViewVisibility(state) {
    if (!dom) return;
    const view = state.view || "chat";
    const isChat = view === "chat";
    const isImages = view === "images";
    const hasCid = Boolean(state.cid && !state.isTemporary);
    const currentTurns = turnRenderer?.getTurns?.() || [];
    const hasActiveThread = currentTurns.length > 0 || hasCid || Boolean(state.activeStream?.active);
    const isSecondary = SECONDARY_VIEWS.includes(view);
    const isPersonal = PERSONALIZATION_VIEWS.includes(view);
    const isAdminView = view === "admin";

    dom.workspaceSplitEl.hidden = !isChat;
    dom.secondaryHostEl.hidden = !isSecondary;
    dom.personalizationHostEl.hidden = !isPersonal;
    dom.adminHostEl.hidden = !isAdminView;

    // Trigger smooth one-shot enter animation ONLY on actual top-level view switches (zero white flash!)
    if (lastVisibleTopView !== view) {
      const targetEl = isChat
        ? dom.workspaceSplitEl
        : isSecondary
          ? dom.secondaryHostEl
          : isPersonal
            ? dom.personalizationHostEl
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
      dom.chatPaneEl.setAttribute("data-mode", appStore.getState().mode || "chat");
    }
    if (dom.zeroTitleEl) {
      dom.zeroTitleEl.textContent = AUTH_COPY.chatGreeting;
    }
    if (isChat || isImages) {
      dom.mobileBrandSpan.textContent = "Gemini";
    } else {
      dom.mobileBrandSpan.textContent = VIEW_TITLE_MAP[view] || "Gemini";
    }
    if (dom.mobileModelSubWrap && dom.mobileModelNameSpan) {
      const availableModels = resolveAvailableModels(state.models, state.mode, tierFromComposerState(state));
      const activeModel =
        state.mode === "task"
          ? availableModels.find((m) => m.id === state.model) || availableModels[availableModels.length - 1] || null
          : availableModels.find((m) => m.id === state.model) ||
            availableModels.find((m) => m.id === "auto") ||
            availableModels[0] ||
            null;
      const modelMenuUseful = availableModels.length > 1 || thinkingVisibleFromState(state);
      dom.mobileModelNameSpan.textContent = activeModel?.triggerLabel || (state.mode === "task" ? "Neon" : "Auto");
      dom.mobileModelSubWrap.hidden = !(isChat || isImages);
      if (dom.mobileModelCaretSpan) {
        dom.mobileModelCaretSpan.hidden = !modelMenuUseful;
      }
      if (dom.mobileTitleBtn) {
        dom.mobileTitleBtn.setAttribute("aria-disabled", String((isChat || isImages) && !modelMenuUseful));
      }
    }

    syncMobileAvatar(state);

    // 1:1 with the official site: the zero state (Chat or Task) never shows the [Computer] or [Getting started] pills.
    // Only show the [Computer] and progress pills, per real state, in existing chats or running Task turns.
    const stepText = hasActiveThread ? String(activeConvTaskMeta?.planStatusText || "").trim() : "";
    const showTempShortcut = isChat && (!hasActiveThread || Boolean(state.isTemporary));

    if (dom.desktopStepPillEl) {
      dom.desktopStepPillEl.textContent = stepText;
      dom.desktopStepPillEl.hidden = !isChat || !hasActiveThread || !stepText;
    }
    if (dom.desktopConvMenuBtn) {
      dom.desktopConvMenuBtn.hidden = !isChat || !hasActiveThread;
    }
    const showComputer = Boolean(
      isChat &&
        state.cid &&
        !state.isTemporary &&
        (activeConvTaskMeta?.hasComputerUse || state.taskPanelState?.open),
    );
    if (dom.desktopComputerBtn) dom.desktopComputerBtn.hidden = !showComputer;
    if (dom.mobileComputerBtn) dom.mobileComputerBtn.hidden = !showComputer;
    dom.desktopTempBtn.hidden = !showTempShortcut;
    dom.desktopTempBtn.classList.toggle("is-active", Boolean(state.isTemporary));
    dom.desktopAdminBtn.hidden = true;
    dom.desktopTopRightEl.hidden = !isChat;

    const hideMobileRightOnCleanViews = isImages;
    if (dom.mobileTempBtn) {
      dom.mobileTempBtn.hidden = hideMobileRightOnCleanViews || !showTempShortcut;
      dom.mobileTempBtn.classList.toggle("is-active", Boolean(state.isTemporary));
    }
    if (dom.mobileNewChatBtn) {
      dom.mobileNewChatBtn.hidden = hideMobileRightOnCleanViews || (isChat && !hasActiveThread);
    }
    if (dom.mobileStepPillEl) {
      dom.mobileStepPillEl.textContent = stepText;
      dom.mobileStepPillEl.hidden = hideMobileRightOnCleanViews || !isChat || !hasActiveThread || !stepText;
    }
    if (dom.mobileConvMenuBtn) {
      dom.mobileConvMenuBtn.hidden = hideMobileRightOnCleanViews || !isChat || !hasActiveThread;
    }
    if (dom.mobileAvatarBtn) {
      dom.mobileAvatarBtn.hidden = hideMobileRightOnCleanViews;
    }

    dom.ambientGlowEl.classList.toggle("view-flat", !isChat && view !== "daily-brief");

    renderActiveGemBadge(state);
    renderSlotStatusBanner(state);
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


  function remixMediaInImagesStudio() {
    // Images Studio was removed; the lightbox remix entry is hidden and
    // any stale callback lands back in chat instead of a removed view.
    activateView("chat");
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


  function openRemoteLoginPopup(slotId, slotName = "", nodeId = "") {
    const cleanSlotId = String(slotId || "").trim();
    if (!cleanSlotId) return;
    const cleanSlotName = String(slotName || "").trim();
    const cleanNodeId = String(nodeId || "").trim();
    const targetHash = buildRemoteLoginHash(cleanSlotId, cleanSlotName, cleanNodeId);
    const url = `${window.location.origin}${window.location.pathname}?s=${encodeURIComponent(activeAuthEpoch)}${targetHash}`;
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

  // Official shortcuts: Cmd/Ctrl+K search, Cmd/Ctrl+Shift+O new chat,
  // Esc stops generation when no overlay is open.
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("keydown", (ev) => {
      if (!ev || ev.defaultPrevented || ev.isComposing) return;
      const mod = ev.metaKey || ev.ctrlKey;
      const key = String(ev.key || "").toLowerCase();
      if (mod && key === "k") {
        ev.preventDefault?.();
        const input = document.querySelector?.(".gem-ws-search-input");
        if (input && input.offsetParent !== null) {
          input.focus?.();
          input.select?.();
        } else {
          document.querySelector?.(".gem-ws-search-toggle-btn")?.click?.();
          setTimeout(() => {
            const next = document.querySelector?.(".gem-ws-search-input");
            next?.focus?.();
            next?.select?.();
          }, 60);
        }
      } else if (mod && ev.shiftKey && key === "o") {
        ev.preventDefault?.();
        resetToNewChat();
      } else if (ev.key === "Escape") {
        if (document.querySelector?.("[data-overlay-id]")) return;
        const stopBtn = document.querySelector?.(
          '[data-composer-action="primary-action"].stop-ready'
        );
        if (stopBtn) {
          ev.preventDefault?.();
          stopBtn.click?.();
        }
      }
    });
  }

  function resetToNewChat({ isTemporary = false, tempId = null, keepGem = false, fromHistory = false } = {}) {
    activeShareToken = "";
    taskPanelCtrl?.close?.({ reason: "conversation_switch" });
    const prevView = appStore.getState().view;
    abortActiveChatStreamOnly({ keepRunningInBackground: Boolean(activeChatStream) });
    abortConvLoad();
    activeConvTaskMeta = null;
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
    // tempId is a client-side session handle, never a cid: passing it as
    // cid made the server 403 non-admins, navigated upstream to a fake
    // /app/temp_<uuid>, and dropped every SSE frame on triplet mismatch.
    turnRenderer?.setConversation?.({
      cid: "",
      isTemporary,
      turns: [],
    });
    composerCtrl?.syncFromConversation?.({
      cid: "",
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

  let activeShareToken = "";
  const isSidebarTask = (it) =>
    Boolean(
      it &&
        (String(it.mode || "").trim().toLowerCase() === "task" ||
          it.hasTask === true ||
          /\/agent\//i.test(String(it.url || ""))),
    );
  async function openConversation(cid, { fromHistory = false, shareToken = null, silent = false, sidebarItem = null } = {}) {
    if (shareToken !== null && shareToken !== undefined) {
      activeShareToken = String(shareToken || "").trim();
    }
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
              title: detachedMeta?.title || statusRes?.provisionalTitle || "New chat",
              mode: statusRes?.mode || detachedMeta?.mode || "",
              model: statusRes?.model || detachedMeta?.model || "",
              isGenerating: Boolean(statusRes?.isGenerating),
              activeRequestId: statusRes?.isGenerating ? reqId : "",
              moveToTop: false,
            });
            return await openConversation(resolvedCid, { fromHistory });
          }

          if (statusRes && !statusRes.done && !statusRes.stopping) {
            abortActiveChatStreamOnly({ keepRunningInBackground: Boolean(activeChatStream) });
            abortConvLoad();
            activeConvTaskMeta = null;
            chatErrorState = null;
            lastFailedSubmitPayload = null;
            appStore.setView("chat");
            appStore.startNewConversation({ temporary: false });
            const rawTargetMode = String(statusRes.mode || detachedMeta?.mode || "").trim();
            const targetMode = rawTargetMode === "task" ? "task" : rawTargetMode === "chat" ? "chat" : "";
            const resumeTier = tierFromComposerState(appStore.getState());
            const rawTargetModel = statusRes.model || detachedMeta?.model || "";
            const targetModel =
              targetMode === "task"
                ? coerceTaskModel(rawTargetModel, resumeTier) || sanitizeModelId(rawTargetModel, resumeTier)
                : sanitizeModelId(rawTargetModel, resumeTier);
            if (targetMode === "task") {
              activeConvTaskMeta = {
                ...(activeConvTaskMeta || {}),
                hasComputerUse: Boolean(activeConvTaskMeta?.hasComputerUse),
                planStatusText: activeConvTaskMeta?.planStatusText || "Getting started",
              };
            }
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
    if (taskPanelCtrl?.isOpen?.() && taskPanelCtrl.getState?.().cid !== cleanCid) {
      taskPanelCtrl.close({ reason: "conversation_switch" });
    }
    const shouldKeepBg = Boolean(activeChatStream && (!activeChatStream.cid || activeChatStream.cid !== cleanCid));
    abortActiveChatStreamOnly({ keepRunningInBackground: shouldKeepBg });
    abortConvLoad();
    activeConvTaskMeta = null;
    chatErrorState = null;
    lastFailedSubmitPayload = null;

    const curSt0 = appStore.getState();
    const isSilentInPlace = Boolean(
      silent &&
        curSt0.view === "chat" &&
        curSt0.cid === cleanCid &&
        !curSt0.isTemporary &&
        (turnRenderer?.getTurns?.()?.length || 0) > 0,
    );
    const myEpoch = ++convLoadEpoch;
    const ctrl = new AbortController();
    convLoadController = ctrl;
    if (!isSilentInPlace) convLoading = true;

    const curSt = appStore.getState();
    const knownSidebarItem =
      sidebarItem ||
      [...(curSt.pinnedConversations || []), ...(curSt.conversations || [])].find((c) => c?.cid === cleanCid) ||
      null;
    const savedPrefs = appStore.getConversationPrefs?.(cleanCid) || null;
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
    if (!isSilentInPlace && (knownSidebarItem || savedPrefs)) {
      const preMode =
        isSidebarTask(knownSidebarItem) || savedPrefs?.mode === "task"
          ? "task"
          : String(knownSidebarItem?.mode || "").trim().toLowerCase() === "chat" || savedPrefs?.mode === "chat"
            ? "chat"
            : "";
      if (preMode || knownSidebarItem?.originSlotId || savedPrefs?.model) {
        appStore.applyConversationContext?.({
          cid: cleanCid,
          mode: preMode,
          model: knownSidebarItem?.model || savedPrefs?.model || "",
          originSlotId: knownSidebarItem?.originSlotId || "",
          persistCidPrefs: false,
        });
      }
    }
    updateHashSilently(buildAppHash("chat", cleanCid, activeShareToken), { push: !fromHistory });
    if (!isSilentInPlace) {
      turnRenderer?.setConversation?.({ cid: cleanCid, isTemporary: false, turns: [] });
      syncChatEmptyState([]);
    }
    composerCtrl?.syncFromConversation?.({ cid: cleanCid, isTemporary: false, tempId: null });
    renderChatErrorBar();
    syncViewVisibility(appStore.getState());

    try {
      const data = await api.getConversation(cleanCid, {
        signal: ctrl.signal,
        shareToken: activeShareToken,
      });
      if (myEpoch !== convLoadEpoch || ctrl.signal.aborted) return;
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

      // Restore conversation's real model, mode, and origin slot tier authoritatively without polluting global zero-state prefs.
      const isAuthoritativeTask = Boolean(
        String(data?.mode || "").trim().toLowerCase() === "task" ||
          String(data?.taskMeta?.mode || "").trim().toLowerCase() === "task" ||
          hasTaskSignals ||
          isSidebarTask(knownSidebarItem) ||
          savedPrefs?.mode === "task",
      );
      const detectedMode = isAuthoritativeTask ? "task" : "chat";
      const rawModelCandidate =
        data?.model || data?.taskMeta?.model || savedPrefs?.model || knownSidebarItem?.model || "";
      const convHasAttachments = turns.some(
        (t) =>
          (Array.isArray(t?.attachments) && t.attachments.length > 0) ||
          (Array.isArray(t?.userAttachments) && t.userAttachments.length > 0) ||
          (Array.isArray(t?.media) && t.media.length > 0)
      );
      appStore.applyConversationContext?.({
        cid: cleanCid,
        mode: detectedMode,
        model: rawModelCandidate,
        accountTier: data?.accountTier || "",
        originSlotId: data?.originSlotId || knownSidebarItem?.originSlotId || "",
        originSlotQuota: data?.originSlotQuota ?? null,
        hasAttachments: convHasAttachments,
        persistCidPrefs: !data?.readOnlyShared,
      });
      const detectedModel = appStore.getState().model || "";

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
      if (detectedMode !== "task" && hasGeneratedImages && !isMobileViewport) {
        if (!appStore.getState().tools.includes("image_gen")) {
          autoImageToolActive = true;
          appStore.setTools([...appStore.getState().tools, "image_gen"]);
        }
      } else if (autoImageToolActive) {
        autoImageToolActive = false;
        appStore.setTools(appStore.getState().tools.filter((t) => t !== "image_gen"));
      }
      appStore.setActiveTurns(turns);
      if (isSilentInPlace) {
        turnRenderer?.setTurns?.(turns, { cid: cleanCid });
      } else {
        turnRenderer?.setConversation?.({ cid: cleanCid, isTemporary: false, turns });
      }
      syncChatEmptyState(turns);
      syncViewVisibility(appStore.getState());
      scrollChatToBottom({ force: !isSilentInPlace });

      // If this session is still running on the server (e.g. browser closed/refreshed after publishing), auto-reconnect read-only SSE to keep receiving live progress.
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
        // Not ours / no access: evict from sidebar immediately, then reload.
        if (typeof sidebarCtrl?.evictConversation === "function") {
          sidebarCtrl.evictConversation(cleanCid, { markDeleted: false });
        } else {
          appStore.removeConversation?.(cleanCid, { markDeleted: false });
        }
        appStore.removeOwnedCid?.(cleanCid);
        overlayManager.toast(AUTH_COPY.conversationNoAccess, { type: "error" });
        void sidebarCtrl?.loadConversations?.({ force: true, silent: true });
        resetToNewChat({ fromHistory: true });
        return;
      }
      if (Number(err?.status) === 404 || String(err?.code || "").toUpperCase() === "NOT_FOUND") {
        // Deleted (or gone) chat opened directly: drop it everywhere now,
        // mark recently-deleted so stale lists cannot resurrect it.
        evictDeletedConversation(cleanCid);
        void sidebarCtrl?.loadConversations?.({ force: true, silent: true });
        resetToNewChat({ fromHistory: true });
        return;
      }
      if (isSilentInPlace) {
        // Transient sync failure: keep the rendered turns, no error bar.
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
    const view = REMOVED_VIEWS.has(rawView) ? "chat" : rawView;
    const st = appStore.getState();
    const prevView = st.view;

    if (view === "admin" && st.role !== "admin") {
      overlayManager.toast(AUTH_COPY.unauthorizedPage, { type: "error" });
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
    }

    appStore.setView(view, params);
    updateHashSilently(buildAppHash(view, view === "chat" ? appStore.getState().cid : ""), {
      push: !fromHistory,
    });

    if (prevView === "admin" && view !== "admin") {
      void refreshSlotStatus({ force: true });
    }

    if (SECONDARY_VIEWS.includes(view)) {
      void ensureSecondaryViews().then((ctrl) => {
        if (!ctrl || appStore.getState().view !== view) return;
        void ctrl.setView?.(view, params);
        if (view === "images") {
          void ctrl.loadImagesStudio?.();
        } else if (view === "daily-brief") {
          void ctrl.loadDailyBrief?.();
        }
      });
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
        }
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
    if (!clean) return "New chat";
    return clean.length > 36 ? `${clean.slice(0, 36)}…` : clean;
  }

  function upsertSidebarOptimisticItem({
    cid = "",
    replaceCid = "",
    title = "",
    mode = "",
    model = "",
    isGenerating = false,
    activeRequestId = "",
    moveToTop = true,
  } = {}) {
    const targetCid = String(cid || "").trim();
    if (!targetCid) return;
    if (appStore.isRecentlyDeleted?.(targetCid)) return;
    const st = appStore.getState();
    const pinned = Array.isArray(st.pinnedConversations) ? [...st.pinnedConversations] : [];
    const items = Array.isArray(st.conversations) ? [...st.conversations] : [];
    const oldCid = String(replaceCid || "").trim();
    const incomingMode = String(mode || "").trim().toLowerCase();
    const resolveItemMode = (prev) => {
      if (incomingMode === "task" || isSidebarTask(prev)) return "task";
      if (incomingMode === "chat") return "chat";
      return String(prev?.mode || "").trim().toLowerCase() === "chat" ? "chat" : "";
    };

    const pinnedIdx = pinned.findIndex((c) => c?.cid === targetCid || (oldCid && c?.cid === oldCid));
    if (pinnedIdx >= 0) {
      const prev = pinned[pinnedIdx];
      const resolvedMode = resolveItemMode(prev);
      pinned[pinnedIdx] = {
        ...prev,
        cid: targetCid,
        title: title && (!prev.title || /^(untitled chat|new chat|未命名对话|新对话)$/i.test(prev.title)) ? title : prev.title,
        ...(resolvedMode ? { mode: resolvedMode, hasTask: resolvedMode === "task" } : {}),
        ...(model ? { model } : {}),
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
    const resolvedMode = resolveItemMode(prev);
    const nextItem = {
      ...(prev || {}),
      cid: targetCid,
      id: targetCid,
      title:
        prev?.title && !/^(untitled chat|new chat|未命名对话|新对话)$/i.test(String(prev.title).trim())
          ? prev.title
          : title || prev?.title || "New chat",
      pinned: false,
      ...(resolvedMode ? { mode: resolvedMode, hasTask: resolvedMode === "task" } : {}),
      ...(model ? { model } : {}),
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
    const syncIsTask = Boolean(
      String(syncData.mode || "").trim().toLowerCase() === "task" ||
        String(rawTaskMeta?.mode || "").trim().toLowerCase() === "task" ||
        hasComputerUse ||
        planStatusText ||
        hasPendingCard ||
        hasSteps,
    );
    if (syncIsTask) {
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
      if (appStore.getState().mode !== "task") {
        appStore.applyConversationContext?.({
          cid: targetCid,
          mode: "task",
          model: syncData.model || rawTaskMeta?.model || "",
          accountTier: syncData.accountTier || "",
          originSlotId: syncData.originSlotId || "",
        });
      }
    }

    if (isGenerating) {
      upsertSidebarOptimisticItem({
        cid: targetCid,
        title: String(syncData.title || "").trim(),
        mode: syncIsTask ? "task" : String(syncData.mode || "").trim(),
        model: String(syncData.model || rawTaskMeta?.model || "").trim(),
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
          clearSidebarGeneratingState({ cid: cleanCid, requestId: reqId, removeOrphanPending: false });
        }
      },
      onDone: () => {
        if (activeWatchStream?.requestId === reqId) {
          activeWatchStream = null;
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
        thinking: activeConvTaskMeta?.hasComputerUse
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
      mode: mode || appStore.getState().mode || "",
      model: model || appStore.getState().model || "",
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
              mode: mode || appStore.getState().mode || "",
              model: model || appStore.getState().model || "",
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
          const hasComp = Boolean(data?.hasComputer || data?.remoteBrowserOpen || data?.taskMeta?.hasComputerUse);
          if (nextBadge || hasComp) {
            activeConvTaskMeta = {
              ...(activeConvTaskMeta || {}),
              hasComputerUse: Boolean(hasComp || activeConvTaskMeta?.hasComputerUse),
              planStatusText: nextBadge || activeConvTaskMeta?.planStatusText || "",
            };
            syncViewVisibility(appStore.getState());
          }
        }
        if (ev === "conversation_sync") {
          applyLiveConversationSync({ ...data, cid: currentStreamCid, requestId: reqId });
          return;
        }
        if (ev === "error") {
          handleChatStreamFailure(reqId, modelTurnIndex, String(data?.message || data?.error || "Generation interrupted"), data);
          return;
        }
        turnRenderer.applyStreamEvent(modelTurnIndex, ev, data);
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
          if (activeConvTaskMeta) {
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
  // A finished turn that was asked to create media but produced none (or that
  // carries a server tool/media failure) must not read as success: mark the
  // turn and show the retryable error bar. Returns true when surfaced.
  /**
   * Fetch-retry: upstream already generated the turn/file; only extraction
   * or download failed. Re-extract from the existing cid (and refresh media
   * tokens when ids are known) — NEVER handleChatSubmit / resend prompt /
   * regenerate.
   */
  async function retryFetchTurn(cid, turnIndex, mediaIds = []) {
    const cleanCid = String(cid || appStore.getState().cid || "").trim();
    if (!cleanCid) return false;
    try {
      const data = await api.getConversation(cleanCid, { force: true, shareToken: activeShareToken });
      let turns = Array.isArray(data?.turns) ? data.turns : [];
      const ids = (Array.isArray(mediaIds) ? mediaIds : []).map((id) => String(id || "").trim()).filter(Boolean);
      if (ids.length > 0 && typeof api.refreshMediaTokens === "function") {
        try {
          const itemById = new Map();
          for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
            const t = turns[tIdx];
            const resolvedTurnIdx = Number.isInteger(t?.turnIndex) && t.turnIndex >= 0 ? t.turnIndex : tIdx;
            const mediaKindCounts = new Map();
            for (let mIdx = 0; mIdx < (Array.isArray(t?.media) ? t.media.length : 0); mIdx += 1) {
              const m = t.media[mIdx];
              const mid = String(m?.mediaId || "").trim();
              const k = String(m?.kind || "image").trim().toLowerCase();
              const ord = mediaKindCounts.get(k) || 0;
              mediaKindCounts.set(k, ord + 1);
              if (mid && !itemById.has(mid)) {
                itemById.set(mid, {
                  ...m,
                  slotKind: "media",
                  turnIndex: Number.isInteger(m?.turnIndex) && m.turnIndex >= 0 ? m.turnIndex : resolvedTurnIdx,
                  itemIndex: Number.isInteger(m?.itemIndex) && m.itemIndex >= 0 ? m.itemIndex : mIdx,
                  kindOrdinal: Number.isInteger(m?.kindOrdinal) && m.kindOrdinal >= 0 ? m.kindOrdinal : ord,
                });
              }
            }
            for (let fIdx = 0; fIdx < (Array.isArray(t?.generatedFiles) ? t.generatedFiles.length : 0); fIdx += 1) {
              const gf = t.generatedFiles[fIdx];
              const fid = String(gf?.mediaId || gf?.fileId || "").trim();
              if (fid && !itemById.has(fid)) {
                itemById.set(fid, {
                  ...gf,
                  mediaId: fid,
                  kind: "file",
                  slotKind: "generatedFile",
                  turnIndex: Number.isInteger(gf?.turnIndex) && gf.turnIndex >= 0 ? gf.turnIndex : resolvedTurnIdx,
                  itemIndex: Number.isInteger(gf?.itemIndex) && gf.itemIndex >= 0 ? gf.itemIndex : fIdx,
                });
              }
            }
          }
          const mediaDescriptors = ids
            .map((id) => {
              const matched = itemById.get(id);
              if (matched) return buildMediaDescriptor(matched);
              const fallbackSlotKind = /^(?:gf|gfile)_/i.test(id) ? "generatedFile" : "media";
              return buildMediaDescriptor({
                mediaId: id,
                slotKind: fallbackSlotKind,
                ...(Number.isInteger(Number(turnIndex)) && Number(turnIndex) >= 0 ? { turnIndex: Number(turnIndex) } : {}),
              });
            })
            .filter(Boolean);
          const refreshed = await api.refreshMediaTokens({
            cid: cleanCid,
            mediaIds: ids,
            mediaDescriptors,
            shareToken: activeShareToken,
          });
          const byId = new Map(
            (Array.isArray(refreshed?.items) ? refreshed.items : []).map((it) => [it.mediaId, it])
          );
          if (byId.size > 0) {
            turns = turns.map((t) => ({
              ...t,
              media: (Array.isArray(t.media) ? t.media : []).map((m) =>
                byId.has(m.mediaId) ? { ...m, streamUrl: byId.get(m.mediaId).streamUrl || m.streamUrl } : m
              ),
              generatedFiles: (Array.isArray(t.generatedFiles) ? t.generatedFiles : []).map((gf) => {
                const hit = byId.get(gf.mediaId || gf.fileId);
                return hit ? { ...gf, streamUrl: hit.streamUrl || gf.streamUrl, extractionState: "ready" } : gf;
              }),
            }));
          }
        } catch {
          // Re-extracted turns already carry fresh signed URLs; refresh is best-effort.
        }
      }
      chatErrorState = null;
      renderChatErrorBar();
      appStore.setActiveTurns(turns);
      turnRenderer?.setConversation?.({ cid: cleanCid, isTemporary: false, turns });
      syncChatEmptyState(turns);
      return true;
    } catch (err) {
      const translated = translateError(err, { role: appStore.getState().role });
      chatErrorState = {
        message: translated.message,
        canRetry: true,
        retryLabel: "Retry fetch",
        retryAction: () => {
          void retryFetchTurn(cleanCid, turnIndex, mediaIds);
        },
      };
      renderChatErrorBar();
      return false;
    }
  }

  function surfaceMediaToolFailure({ tools = [], modelTurnIndex, data = {} } = {}) {
    const serverError = extractStreamErrorMessage(data);
    const turn = (turnRenderer?.getTurns?.() || []).find(
      (t) => Number(t.turnIndex) === Number(modelTurnIndex),
    );
    const failure =
      serverError || mediaToolFailureMessage(tools, turn || data?.turn || {});
    if (!failure) return false;
    const cid = String(data?.cid || appStore.getState().cid || "").trim();
    let retryMode = deriveErrorRetryMode({
      retryMode: data?.retryMode,
      code: data?.code,
      message: failure,
      cid,
      turn,
    });
    // A generated file/media chip exists but extraction/download failed:
    // re-fetch, do not regenerate.
    if (
      cid &&
      retryMode !== "fetch" &&
      ((Array.isArray(turn?.generatedFiles) && turn.generatedFiles.length > 0) ||
        (Array.isArray(data?.turn?.generatedFiles) && data.turn.generatedFiles.length > 0))
    ) {
      retryMode = "fetch";
    }
    const mediaIds = [
      ...(Array.isArray(turn?.generatedFiles) ? turn.generatedFiles.map((gf) => gf.mediaId || gf.fileId) : []),
      ...(Array.isArray(turn?.media) ? turn.media.map((m) => m.mediaId) : []),
    ].filter(Boolean);
    chatErrorState = {
      message: failure,
      canRetry: retryMode === "fetch" ? Boolean(cid) : Boolean(lastFailedSubmitPayload),
      retryLabel: retryMode === "fetch" ? "Retry fetch" : UI_COPY.feedback.clickToRetry,
      retryAction: () => {
        if (retryMode === "fetch" && cid) {
          void retryFetchTurn(cid, modelTurnIndex, mediaIds);
          return;
        }
        if (!lastFailedSubmitPayload) return;
        const retryPayload = {
          ...lastFailedSubmitPayload,
          cid: appStore.getState().cid || lastFailedSubmitPayload.cid || "",
          requestId: generateRequestId(),
        };
        void handleChatSubmit(retryPayload);
      },
    };
    turnRenderer?.updateTurn?.(modelTurnIndex, (prev) => ({
      ...prev,
      isStreaming: false,
      error: failure,
      errorRetryMode: retryMode,
      ...(data?.code ? { errorCode: String(data.code) } : {}),
      thinking: { ...(prev.thinking || {}), isThinking: false },
    }));
    renderChatErrorBar();
    return true;
  }

  async function handleChatSubmit(payload) {
    if (!payload || !turnRenderer) return false;
    const submitTier = tierFromComposerState(appStore.getState());
    const resolvedMode = payload.useStudioImageEndpoint ? "chat" : (payload.mode === "task" ? "task" : "chat");
    const resolvedModel = payload.model
      ? resolvedMode === "task"
        ? coerceTaskModel(payload.model, submitTier) || sanitizeModelId(payload.model, submitTier)
        : sanitizeModelId(payload.model, submitTier)
      : undefined;
    payload = {
      ...payload,
      mode: resolvedMode,
      ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
    };
    const isTaskSubmit = resolvedMode === "task";
    const st = appStore.getState();
    if (st.activeStream?.active) return false;

    // Cancel any in-flight conversation load or background watch so it can never overwrite the newly submitted turn
    abortActiveWatchStream();
    abortConvLoad();

    const userId = String(st.user?.id || "").trim();
    const requestId = String(payload.requestId || generateRequestId()).trim();
    const isTemporary = Boolean(payload.temporary || st.isTemporary);
    const rawInitialCid = String(payload.cid || st.cid || "").trim();
    // A temp_<uuid> handle is not an upstream cid; the first temporary
    // message goes out with cid "" (+ tempId) so stream validation and
    // upstream navigation stay correct.
    const initialCid = isTemporary && /^temp[_-]/i.test(rawInitialCid) ? "" : rawInitialCid;
    const tempId = String(payload.tempId || st.tempId || "").trim();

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
              name: u.name || "Attachment",
              mimeType: u.mimeType || "application/octet-stream",
              size: Number(u.size) || null,
              streamUrl: "",
              previewUrl: previewMeta?.previewUrl || "",
              ...(previewMeta?._fileRef ? { _fileRef: previewMeta._fileRef } : {}),
            };
          })
        : [],
      turnActions: { canEdit: !isTemporary },
    };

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
        mode: payload.mode || appStore.getState().mode || "",
        model: payload.model || appStore.getState().model || "",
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
              ...(isTemporary && tempId ? { tempId } : {}),
              ...(chatImgAspectRatio ? { imageAspectRatio: chatImgAspectRatio } : {}),
              ...(chatImgFormat ? { imageFormat: chatImgFormat } : {}),
              ...(payload.migrateToActiveSlot === true ? { migrateToActiveSlot: true } : {}),
            },
            opts,
          );
    if (payload.migrateToActiveSlot === true) {
      appStore.setMigrateNextSend?.(false);
    }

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
          // When a new conversation first returns its real server cid, atomically claim it before allowing triplet validation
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
                  mode: payload.mode || appStore.getState().mode || "",
                  model: payload.model || appStore.getState().model || "",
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
            const hasComp = Boolean(data?.hasComputer || data?.remoteBrowserOpen || data?.taskMeta?.hasComputerUse);
            if (nextBadge || hasComp) {
              activeConvTaskMeta = {
                ...(activeConvTaskMeta || {}),
                hasComputerUse: Boolean(hasComp || activeConvTaskMeta?.hasComputerUse),
                planStatusText: nextBadge || activeConvTaskMeta?.planStatusText || "",
              };
              syncViewVisibility(appStore.getState());
            }
          }

          if (ev === "conversation_sync") {
            applyLiveConversationSync({ ...data, cid: currentStreamCid, requestId });
            return;
          }
          if (ev === "error") {
            const rawServerMsg = String(data?.message || data?.error || "").trim();
            const translated = translateError(
              {
                status: data?.status || 500,
                code: data?.code,
                message: rawServerMsg,
                reason: data?.reason,
                showRetry: data?.showRetry,
              },
              { role: appStore.getState().role },
            );
            const showDetailedTimeout =
              String(data?.code || "").toUpperCase() === "UPSTREAM_TIMEOUT" &&
              /upstream/i.test(rawServerMsg) &&
              rawServerMsg.length <= 160;
            handleChatStreamFailure(
              requestId,
              modelTurnIndex,
              showDetailedTimeout ? rawServerMsg : translated.message,
              { ...data, showRetry: translated.showRetry },
            );
            return;
          }

          turnRenderer.applyStreamEvent(modelTurnIndex, ev, data);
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
            if (payload.migrateToActiveSlot === true && !data?.stopped) {
              const stAfter = appStore.getState();
              const nextOrigin = String(stAfter.activeSlotTarget || stAfter.user?.slotId || "").trim();
              if (nextOrigin) {
                appStore.applyConversationContext?.({
                  cid: currentStreamCid || stAfter.cid,
                  originSlotId: nextOrigin,
                  originSlotQuota: null,
                  persistCidPrefs: false,
                });
              }
            }
            if (data?.hasComputer || data?.taskMeta?.hasComputerUse) {
              activeConvTaskMeta = {
                ...(activeConvTaskMeta || {}),
                ...(data.taskMeta && typeof data.taskMeta === "object" ? data.taskMeta : {}),
                hasComputerUse: true,
              };
              syncViewVisibility(appStore.getState());
            }
            if (activeConvTaskMeta) {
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
            if (!data?.stopped) {
              surfaceMediaToolFailure({
                tools: payload.useStudioImageEndpoint ? ["image_gen"] : payload.tools || [],
                modelTurnIndex,
                data,
              });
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
          // A stale stream the user already switched away from must never pollute the chat now being viewed.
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
            /upstream/i.test(rawErrMsg) &&
            rawErrMsg.length <= 160;
          const displayErrMsg = isMigrationTooLarge
            ? rawErrMsg || "This message is too long and was not sent. Your draft has been kept in full; please shorten or split it and send again."
            : showDetailedTimeout
              ? rawErrMsg
              : translated.message;
          handleChatStreamFailure(requestId, modelTurnIndex, displayErrMsg, {
            ...(err && typeof err === "object" ? err : {}),
            code: err?.code,
            reason: err?.reason,
            showRetry: translated.showRetry,
          });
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

    // One-shot: the studio payload carries tools:["image_gen"] itself, so
    // the composer selection stays clear on every viewport (no sticky chip).
    autoImageToolActive = false;
    appStore.setTools?.([]);
    composerCtrl?.setImageOptions?.({
      aspectRatio: studioPayload.aspectRatio || "1:1",
      format: studioPayload.outputFormat === "gif" ? "gif" : "image",
    });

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
    recordSettledRequest(requestId);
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
      secondaryViewsCtrl?.invalidateCaches?.({ images: true });
    }

    if (!isTemporary && cid) {
      upsertSidebarOptimisticItem({
        cid,
        replaceCid: `__pending__${requestId}`,
        title: provisionalTitle,
        mode: appStore.getState().mode || "",
        model: appStore.getState().model || "",
        isGenerating: false,
        activeRequestId: "",
        moveToTop: false,
      });
      const needsTitleRefresh = () => {
        const list = appStore.getState()?.conversations || [];
        const match = list.find((c) => c?.cid === cid);
        const t = String(match?.title || "").trim();
        return !t || /^(untitled chat|new chat|未命名对话|新对话)$/i.test(t) || (provisionalTitle && t === provisionalTitle);
      };
      void sidebarCtrl?.loadConversations?.({ force: true, silent: true })?.then?.(() => {
        // Right after a new chat finishes, Google's async title summary may take a few seconds; light-refresh at 4.5s and 12.5s to pick up the real title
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

  function handleChatStreamFailure(requestId, modelTurnIndex, message, meta = {}) {
    recordSettledRequest(requestId);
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

    const errCodeUpper = String(meta?.code || "").toUpperCase();
    const errReasonLower = String(meta?.reason || "").trim().toLowerCase();
    const curSlot = appStore.getState().slotStatus || {};
    const curSlotPolicy = String(curSlot.taskModePolicy || "").trim().toLowerCase();
    if (
      errCodeUpper === "TASK_TOGGLE_UNVERIFIED" &&
      errReasonLower === "task_toggle_chat_only" &&
      curSlotPolicy !== "enabled"
    ) {
      appStore.setSlotStatus({
        ...curSlot,
        taskModeAvailable: false,
        taskModeNegative: true,
        health: {
          ...(curSlot.health || {}),
          taskModeAvailable: false,
          taskModeNegative: true,
        },
      });
      if (!failedCid) {
        appStore.setMode("chat");
      }
    }

    const retryMode = deriveErrorRetryMode({
      retryMode: meta?.retryMode,
      code: meta?.code,
      message: message || "",
      cid: meta?.cid || failedCid,
    });
    const allowRetry = meta?.showRetry !== false;
    const isQuotaRetryMigrate =
      errCodeUpper === "SLOT_QUOTA_EXHAUSTED" &&
      Boolean(meta?.canMigrateToActiveSlot || (appStore.getState().activeConvOriginSlotId && appStore.getState().activeConvOriginSlotId !== (appStore.getState().activeSlotTarget || appStore.getState().user?.slotId)));
    const activeSlotNickname = (() => {
      const st = appStore.getState();
      const target = String(st.activeSlotTarget || st.user?.slotId || "").trim();
      const allowed = Array.isArray(st.allowedSlots) ? st.allowedSlots : [];
      const found = allowed.find((s) => String(s?.target || "").trim() === target);
      return String(found?.name || "").trim() || "active workspace";
    })();
    chatErrorState = {
      message: message || UI_COPY.feedback.serviceUnavailable,
      canRetry: allowRetry
        ? isQuotaRetryMigrate
          ? Boolean(lastFailedSubmitPayload)
          : retryMode === "fetch"
            ? Boolean(failedCid)
            : Boolean(lastFailedSubmitPayload)
        : false,
      retryLabel: isQuotaRetryMigrate
        ? `Retry on ${activeSlotNickname}`
        : retryMode === "fetch"
          ? "Retry fetch"
          : UI_COPY.feedback.clickToRetry,
      retryAction: () => {
        if (isQuotaRetryMigrate && lastFailedSubmitPayload) {
          void handleChatSubmit({
            ...lastFailedSubmitPayload,
            requestId: generateRequestId(),
            migrateToActiveSlot: true,
          });
          return;
        }
        if (retryMode === "fetch" && failedCid) {
          const turnsNow = turnRenderer?.getTurns?.() || [];
          const failedTurn = turnsNow.find((t) => Number(t.turnIndex) === Number(modelTurnIndex));
          const mediaIds = [
            ...(Array.isArray(failedTurn?.generatedFiles)
              ? failedTurn.generatedFiles.map((gf) => gf.mediaId || gf.fileId)
              : []),
            ...(Array.isArray(failedTurn?.media) ? failedTurn.media.map((m) => m.mediaId) : []),
          ].filter(Boolean);
          void retryFetchTurn(failedCid, modelTurnIndex, mediaIds);
          return;
        }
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
    // Keep all partial output (including smooth rendering of unclosed formulas/code and finished images); never auto-replay the write request
    turnRenderer?.updateTurn?.(modelTurnIndex, (prev) => {
      const hasRealThinking = Boolean(prev.thinking?.text || prev.thinking?.steps?.length);
      return {
        ...prev,
        isStreaming: false,
        error: message || UI_COPY.feedback.serviceUnavailable,
        errorRetryMode: retryMode,
        ...(meta?.code ? { errorCode: String(meta.code) } : {}),
        stopped: Boolean(prev.markdown || hasRealThinking || prev.media?.length),
        thinking: {
          ...(prev.thinking || {}),
          isThinking: false,
          title: hasRealThinking ? prev.thinking?.title : "",
          durationSec: hasRealThinking ? prev.thinking?.durationSec : 0,
        },
      };
    });

    renderChatErrorBar();
    syncChatEmptyState();
    syncViewVisibility(appStore.getState());
    void sidebarCtrl?.loadConversations?.({ force: true, silent: true });
  }

  async function stopActiveChatStream({ requestId: overrideReqId = "", cid: overrideCid = "" } = {}) {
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
      const errMsg = `Stopped locally, but the server stop request failed (the task may still be running in the background): ${translated.message}`;
      chatErrorState = {
        message: errMsg,
        canRetry: true,
        retryAction: () => {
          void stopActiveChatStream({ requestId, cid });
        },
      };
      renderChatErrorBar();
      overlayManager.toast("Stopped locally, but stopping on the server failed. Click to retry.", { type: "error", durationMs: 3600 });
      return { ok: false, localStopped: true, serverStopped: false, requestId, cid, error: err };
    }

    chatErrorState = null;
    renderChatErrorBar();
    overlayManager.toast(UI_COPY.streaming.stoppedRetained, { type: "info" });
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
      appStore.markQueueCancelError?.(requestId, translated.message || "Server failed to cancel the queue");
      overlayManager.toast(`Queue cancellation failed; the server did not confirm: ${translated.message}`, {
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

  function handleLogoutComplete(opts = {}) {
    if(opts?.offlineForce && gatewayLoginUrl){forceCoolingLogoutAndRedirect();return;}
    void performLogout({callServer:false,force:true,prevUserId:String(opts?.userId||"").trim()});
  }

  async function mountWorkspaceShell({ initialView = "chat", initialCid = "", initialShareToken = "", fromHistory = false } = {}) {
    destroyLoginScreen();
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
          const item = typeof payload === "object" && payload ? payload.item || null : null;
          return openConversation(targetCid, { sidebarItem: item, shareToken: "" });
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
        onPendingCidResolved: ({ requestId = "", cid = "", job = null } = {}) => {
          const cleanReq = String(requestId || "").trim();
          const cleanCid = String(cid || "").trim();
          if (!cleanCid || appStore.isRecentlyDeleted?.(cleanCid)) return;
          appStore.recordOwnedCid?.(cleanCid);
          const entry = cleanReq ? detachedPendingJobs.get(cleanReq) : null;
          if (entry) {
            entry.cid = cleanCid;
            if (job?.done || job?.stopping) {
              detachedPendingJobs.delete(cleanReq);
              if (entry.useStudioImageEndpoint) {
                secondaryViewsCtrl?.invalidateCaches?.({ images: true });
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
        onConversationDeleted: (targetCid = "") => {
          const clean = String(targetCid || "").replace(/^c_/, "").trim();
          if (clean) {
            for (const [reqId, entry] of Array.from(detachedPendingJobs.entries())) {
              if (String(entry?.cid || "").replace(/^c_/, "").trim() === clean) {
                detachedPendingJobs.delete(reqId);
              }
            }
          }
          secondaryViewsCtrl?.invalidateCaches?.({ images: true });
        },
        onSwitchSlot: (targetSlot) => switchWorkspaceSlot(targetSlot),
        onLogout: (opts) => {
          handleLogoutComplete(opts);
        },
      });

      turnRenderer = createTurnRenderer({
        store: appStore,
        overlays: overlayManager,
        api,
        lightbox: sharedLightbox,
        // Canvas removed: never wire the drawer (canvas-drawer.js stays unloaded).
        onOpenCanvas: null,
        shouldSuppressTurnError: (turn) =>
          Boolean(chatErrorState && turn?.error && chatErrorState.message === turn.error),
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
          const retryCid = String(appStore.getState().cid || "").trim();
          const snapshotTurn =
            turnSnapshot && typeof turnSnapshot === "object"
              ? turnSnapshot
              : turnIdxOrObj && typeof turnIdxOrObj === "object"
                ? turnIdxOrObj
                : null;
          const retryMode = deriveErrorRetryMode({
            retryMode: snapshotTurn?.errorRetryMode,
            code: snapshotTurn?.errorCode,
            message: snapshotTurn?.error || "",
            cid: retryCid,
            turn: snapshotTurn,
          });
          if (retryMode === "fetch" && retryCid) {
            const targetTurnIndex =
              turnIdxOrObj && typeof turnIdxOrObj === "object"
                ? Number(turnIdxOrObj.turnIndex)
                : Number(turnIdxOrObj);
            const mediaIds = [
              ...(Array.isArray(snapshotTurn?.generatedFiles)
                ? snapshotTurn.generatedFiles.map((gf) => gf.mediaId || gf.fileId)
                : []),
              ...(Array.isArray(snapshotTurn?.media)
                ? snapshotTurn.media.map((m) => m.mediaId)
                : []),
            ].filter(Boolean);
            void retryFetchTurn(retryCid, targetTurnIndex, mediaIds);
            return;
          }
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
          // One-shot chip clear emptied the composer selection on send, so
          // retry must re-send the failed payload's original tools.
          const preservedTools =
            canReplaceInPlace &&
            lastFailedSubmitPayload &&
            lastFailedSubmitPayload.replaceFromTurnIndex === matchedUserTurnIndex &&
            Array.isArray(lastFailedSubmitPayload.tools) &&
            lastFailedSubmitPayload.tools.length > 0
              ? [...lastFailedSubmitPayload.tools]
              : [...(appStore.getState().tools || [])];
          if (retryPrompt) {
            void handleChatSubmit({
              cid: appStore.getState().cid || "",
              requestId: generateRequestId(),
              prompt: retryPrompt,
              mode: appStore.getState().mode || "chat",
              model: appStore.getState().model || "",
              thinkingLevel: appStore.getState().thinkingLevel || "balanced",
              tools: preservedTools,
              uploads: preservedUploads,
              gemId: appStore.getState().activeGemId || null,
              temporary: Boolean(appStore.getState().isTemporary),
              ...(canReplaceInPlace ? { replaceFromTurnIndex: matchedUserTurnIndex } : {}),
            });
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


      // Lazy-load canvasDrawer / personalizationViewsCtrl / adminConsoleCtrl on demand for faster first paint
      if (!appStore.getState().model) {
        const stBoot = appStore.getState();
        appStore.setModel(
          stBoot.mode === "task"
            ? coerceTaskModel("auto", tierFromComposerState(stBoot)) || "neon"
            : "auto",
        );
      }

      // Explicitly mount all core workspace controllers into their real DOM hosts
      composerCtrl.mount(dom.composerMountEl, { ambientGlowEl: dom.ambientGlowEl });
      turnRenderer.mount(dom.turnsHostEl);
      if (typeof window !== "undefined" && !window.__gemRenderVendorsListener) {
        window.__gemRenderVendorsListener = true;
        window.addEventListener(RENDER_VENDORS_READY_EVENT, () => {
          // KaTeX/highlight.js chunk arrived: upgrade plain fallbacks in place.
          try {
            if (turnRenderer) turnRenderer.setTurns(turnRenderer.getTurns(), { cid: appStore.getState().cid || "" });
          } catch {}
        });
      }
      await sidebarCtrl.mount(dom.sidebarHostEl, dom.tempBannerHostEl);

      unsubscribeWorkspaceStore = appStore.subscribe((nextState) => {
        setThemeMetaColor(nextState);
        syncViewVisibility(nextState);
      });

      // Fetch initial state, models, and conversation list in parallel (any single failure degrades gracefully without blocking the workspace)
      const initTasks = [
        api.getGeminiStatus().then((st) => {
          if (st) appStore.setSlotStatus(st);
        }),
        api.getModels().then((res) => {
          const accountTier = normalizeAccountTier(res?.accountTier || "");
          const fetchedModels = Array.isArray(res?.models) ? res.models : [];
          if (fetchedModels.length > 0) {
            appStore.setModels(fetchedModels, accountTier);
          }
          {
            const st = appStore.getState();
            appStore.setSlotStatus({
              ...(st.slotStatus || {}),
              ...(res?.slotId ? { slotId: res.slotId } : {}),
              ...(accountTier ? { accountTier, googleTier: accountTierLabel(accountTier) } : {}),
              ...(typeof res?.taskModePolicy === "string" && res.taskModePolicy
                ? { taskModePolicy: res.taskModePolicy }
                : {}),
              ...(typeof res?.taskTakeoverPolicy === "string" && res.taskTakeoverPolicy
                ? { taskTakeoverPolicy: res.taskTakeoverPolicy }
                : {}),
              ...(typeof res?.taskModeAvailable === "boolean"
                ? { taskModeAvailable: res.taskModeAvailable }
                : {}),
              ...(typeof res?.taskModeNegative === "boolean"
                ? { taskModeNegative: res.taskModeNegative }
                : {}),
              ...(typeof res?.taskTakeoverAvailable === "boolean"
                ? { taskTakeoverAvailable: res.taskTakeoverAvailable }
                : {}),
            });
          }
          const stNow = appStore.getState();
          const effectiveTier = tierFromComposerState(stNow) || accountTier;
          const availForCurrent = resolveAvailableModels(fetchedModels, stNow.mode, effectiveTier);
          const currentModel = String(stNow.model || "").trim();
          const currentInAvail =
            availForCurrent.length === 0 ||
            availForCurrent.some((m) => String(m?.id || "").toLowerCase() === currentModel.toLowerCase());
          const hasAuto = availForCurrent.some((m) => String(m?.id || "").toLowerCase() === "auto");
          const hasNeon = availForCurrent.some((m) => String(m?.id || "").toLowerCase() === "neon");
          const isOpenThread = Boolean(stNow.cid && !stNow.isTemporary);
          const rawUpstreamActive = String(res?.activeModel || "").trim().toLowerCase();
          const upstreamActive = coerceModelForTier(rawUpstreamActive, effectiveTier);
          const upstreamValid =
            !isOpenThread &&
            upstreamActive &&
            availForCurrent.some((m) => String(m?.id || "").toLowerCase() === upstreamActive);
          if (stNow.mode === "task") {
            const taskValid =
              currentModel &&
              currentModel.toLowerCase() !== "auto" &&
              currentInAvail;
            if (!taskValid) {
              const coerced = coerceTaskModel(
                currentModel || (isOpenThread ? "" : upstreamActive) || "auto",
                effectiveTier,
              );
              if (coerced) {
                appStore.setModel(coerced);
              }
            }
          } else if (!currentModel || !currentInAvail) {
            appStore.setModel(
              upstreamValid
                ? upstreamActive
                : hasAuto
                  ? "auto"
                  : hasNeon
                    ? "neon"
                    : availForCurrent[0]?.id || "neon",
            );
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
      startWorkspaceEventSync();
      void Promise.allSettled(initTasks);
    }

    syncViewVisibility(appStore.getState());

    if (initialView === "chat" && initialCid) {
      await openConversation(initialCid, { fromHistory, shareToken: initialShareToken });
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
      initialShareToken: parsed.shareToken || "",
      fromHistory,
    });
  }

  async function start() {
    syncViewportHeight();
    window.addEventListener("resize", syncViewportHeight);
    window.visualViewport?.addEventListener?.("resize", syncViewportHeight);

    appStore.applyTheme();
    setThemeMetaColor(appStore.getState());
    appStore.subscribe((st) => setThemeMetaColor(st));

    const healthPromise=api.getHealth().then(h=>{if(h&&typeof h==="object"&&"gatewayLoginUrl" in h)applyGatewayLoginUrl(h.gatewayLoginUrl||"");return h;}).catch(()=>null);
    const waitHealthIfGatewayCached=async(ms=2500)=>{if(!gatewayLoginUrl)return;await Promise.race([healthPromise,new Promise(r=>setTimeout(r,ms))]);};
    try{const isHandoff=window.location.hash.includes("gw_handoff=1")||window.location.search.includes("gw_handoff=1"); if(isHandoff){localStorage.removeItem("og_force_logout_pending"); history.replaceState(null,"",window.location.pathname+window.location.hash.replace(/[?&]gw_handoff=1/,""));} else if(localStorage.getItem("og_force_logout_pending")==="1"){await waitHealthIfGatewayCached();await api.logout().catch(()=>{});localStorage.removeItem("og_force_logout_pending");if(gatewayLoginUrl&&!window.location.search.includes("local=1")){window.location.replace(`${gatewayLoginUrl}/?reauth=1`);return;}}}catch{}
    // ---- Auth-epoch boot gate (before rendering or fetching anything) ----
    // A stale ?s= means Back crossed a logout/login document boundary into
    // a previous account's entry: replace clean without ever routing,
    // rendering, or fetching that entry's cid. getMe only decides whether
    // the clean landing is chat or login.
    const bootDecision = decideBootAuthEpoch({
      urlEpoch: getUrlAuthEpoch(window.location.search),
      sessionEpoch: readSessionAuthEpoch(safeSessionStorage()),
      syncEpoch: readAuthSync(safeLocalStorage())?.epoch || "",
    });
    activeAuthEpoch = bootDecision.epoch;
    writeSessionAuthEpoch(safeSessionStorage(), activeAuthEpoch);
    if (bootDecision.action === "stale") {
      rootEl.innerHTML = "";
      try {
        if (document.body) document.body.style.visibility = "hidden";
      } catch {}
      pendingPostLoginHash = "";
      const replaceCleanLanding = async () => {
        let landingHash = "#/login";
        try {
          const me = await api.getMe();
          if (me?.nodeType) {
            serverNodeType = String(me.nodeType).toLowerCase() === "slave" ? "slave" : "master";
          }
          if (me?.user) {
            landingHash = resolvePostLoginHash("", { nodeType: serverNodeType });
          }
        } catch {
          landingHash = "#/login";
        }
        window.location.replace(buildAuthEpochUrl(activeAuthEpoch, landingHash));
      };
      // Back crossed into a previous account's entry: keep going Back so
      // the user exits, instead of replacing this entry with home and
      // trapping them behind every remaining stale entry.
      if (decideStaleEntryNavigation({ traversal: isBackForwardTraversal(window.performance) }) === "skip-back") {
        skipStaleEntryOrFallback(() => void replaceCleanLanding());
        return;
      }
      await replaceCleanLanding();
      return;
    }
    if (getUrlAuthEpoch(window.location.search) !== activeAuthEpoch) {
      try {
        window.history.replaceState(
          { authEpoch: activeAuthEpoch, view: "chat", cid: "" },
          "",
          epochUrl(window.location.hash || "#/chat"),
        );
      } catch {}
    }

    const handleBrowserHistoryNavigation = (ev) => {
      if (ev?.type === "popstate" && overlayManager.consumeBackPop?.()) {
        // Back that only dismissed a closeOnBack confirm dialog (or popped
        // its marker after Cancel/Esc) must never re-route or wipe a temp chat.
        return;
      }
      if (authTransitionInFlight) return;
      if (ev?.type === "popstate") {
        if (overlayManager.getTop?.()?.type === OVERLAY_TYPES.CONFIRM) {
          void overlayManager.closeByType?.(OVERLAY_TYPES.CONFIRM, "navigation");
        }
      }
      // A popstate means a pending skip-back actually moved; cancel its
      // stack-bottom fallback (a fresh one is armed below if still stale).
      if (ev?.type === "popstate") {
        clearStaleSkipFallback();
        if (!isStaleHistoryEntry({
          urlEpoch: getUrlAuthEpoch(window.location.search),
          stateEpoch: ev?.state?.authEpoch || window.history.state?.authEpoch || "",
          activeEpoch: activeAuthEpoch,
        })) {
          staleSkipSteps = 0;
        }
      }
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
      // Epoch gate: a popped entry from a previous account era (or any
      // entry while signed out) is replaced clean in place and NEVER
      // routed — its cid is neither rendered nor fetched.
      const staleEntry = isStaleHistoryEntry({
        urlEpoch: getUrlAuthEpoch(window.location.search),
        stateEpoch: ev?.state?.authEpoch || window.history.state?.authEpoch || "",
        activeEpoch: activeAuthEpoch,
      });
      if (staleEntry || !st.user) {
        pendingPostLoginHash = "";
        const safeHash = st.user
          ? resolvePostLoginHash("", { nodeType: serverNodeType })
          : "#/login";
        const sanitizeInPlace = () => {
          expectedSilentHash = safeHash;
          try {
            window.history.replaceState(
              { authEpoch: activeAuthEpoch, view: "chat", cid: "" },
              "",
              epochUrl(safeHash),
            );
          } catch {}
          if (!st.user) {
            if (currentMode !== "login") {
              destroyWorkspaceShell();
              renderLoginScreen();
            }
          } else if (currentMode === "workspace" && serverNodeType !== "slave") {
            resetToNewChat({ fromHistory: true });
          } else if (st.user) {
            void routeCurrentHash(safeHash, { fromHistory: true });
          }
        };
        // Back/Forward into a previous account's entry (or a signed-out
        // chat entry): skip it by continuing Back so Back from home exits
        // the page. Never render/fetch the stale cid. Manual hash edits
        // sanitize in place instead.
        if (decideStaleEntryNavigation({ traversal: ev?.type === "popstate" }) === "skip-back") {
          skipStaleEntryOrFallback(sanitizeInPlace);
        } else {
          sanitizeInPlace();
        }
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

    // bfcache guard: a persisted restore (or epoch mismatch) must never
    // resurrect a previous account's DOM snapshot.
    window.addEventListener("pageshow", (ev) => {
      if (authTransitionInFlight) return;
      const urlEpoch = getUrlAuthEpoch(window.location.search);
      const sessionEpoch = readSessionAuthEpoch(safeSessionStorage());
      const staleSnapshot = Boolean(sessionEpoch && sessionEpoch !== urlEpoch);
      if (!ev?.persisted && urlEpoch === activeAuthEpoch) return;
      // bfcache restore of the CURRENT account's own page is safe and must
      // not be replaced with home (that converted Back targets into home
      // entries and trapped the user). Only a snapshot from a previous
      // account era (session epoch moved on) is wiped.
      if (ev?.persisted && !staleSnapshot && urlEpoch === activeAuthEpoch) return;
      rootEl.innerHTML = "";
      try {
        if (document.body) document.body.style.visibility = "hidden";
      } catch {}
      abortActiveChatStreamOnly();
      abortConvLoad();
      closeSharedLightbox();
      const hasUser = Boolean(appStore.getState().user);
      const replaceClean = () => {
        window.location.replace(
          buildAuthEpochUrl(
            sessionEpoch || activeAuthEpoch,
            hasUser && !staleSnapshot
              ? resolvePostLoginHash("", { nodeType: serverNodeType })
              : staleSnapshot
                ? "#/chat"
                : "#/login",
          ),
        );
      };
      if (ev?.persisted) {
        // Back restored a previous account's snapshot: keep going Back to
        // exit; sanitize in place only if Back cannot move.
        skipStaleEntryOrFallback(replaceClean);
      } else {
        replaceClean();
      }
    });
    window.addEventListener("pagehide", () => {
      if (!authTransitionInFlight) return;
      try {
        if (document.body) document.body.style.visibility = "hidden";
      } catch {}
    });

    // Cross-tab sync: another tab logging out / switching accounts wipes
    // this tab immediately, even though its DOM still shows the old user.
    const handleRemoteAuthMessage = (rawMessage) => {
      if (authTransitionInFlight) return;
      const decision = decideRemoteAuthTransition(rawMessage, {
        activeEpoch: activeAuthEpoch,
      });
      if (decision.action !== "replace") return;
      void performLogout({
        callServer: false,
        force: true,
        targetHash: decision.hash,
        epochOverride: decision.epoch,
        broadcast: false,
        purgeAll: decision.hash === "#/login",
      });
    };
    if (typeof BroadcastChannel === "function") {
      try {
        authBroadcastChannel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
        authBroadcastChannel.onmessage = (ev) => handleRemoteAuthMessage(ev?.data ?? ev);
      } catch {
        authBroadcastChannel = null;
      }
    }
    window.addEventListener("storage", (ev) => {
      if (ev?.key === THEME_STORAGE_KEY) {
        appStore.syncThemeFromStorage?.();
        return;
      }
      if (ev?.key !== AUTH_EPOCH_SYNC_KEY) return;
      handleRemoteAuthMessage(parseAuthSyncMessage(ev.newValue));
    });

    // Zero-cost tab-return sync: if user completed verification in another window/official Gemini tab
    // and switches back to an open Task conversation, gently sync latest turns and attach watch if still running.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      if (currentMode !== "workspace" || activeChatStream || activeWatchStream || convLoading) return;
      const st = appStore.getState();
      const targetCid = String(st.cid || "").trim();
      if (st.view !== "chat" || !targetCid || st.isTemporary) return;
      if (!activeConvTaskMeta?.hasComputerUse) return;
      const now = Date.now();
      if (now - lastVisibilitySyncAt < 4000) return;
      lastVisibilitySyncAt = now;
      void api
        .getConversation(targetCid, { force: true, shareToken: activeShareToken })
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

    let lastCoolingProbe=0; const coolingProbe=()=>{if(!gatewayLoginUrl||currentMode==="login"||Date.now()-lastCoolingProbe<10000)return;lastCoolingProbe=Date.now();api.getHealth().catch(e=>{if(e?.code==="NODE_COOLING")onNodeCooling();});};
    document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible")coolingProbe();});
    window.addEventListener("pageshow",e=>{if(e.persisted)coolingProbe();});
    // Non-blocking probe of service health, node role (master / slave), and proxy state
    void healthPromise
      .then((h) => {
        if (h) {
          if (h.nodeType) {
            serverNodeType = String(h.nodeType).toLowerCase() === "slave" ? "slave" : "master";
            if (currentMode === "login" && serverNodeType === "slave") {
              const tEl = document.getElementById("gem-login-title");
              const sEl = document.getElementById("gem-login-subtitle");
              if (tEl) tEl.textContent = "Slave node admin (SLAVE)";
              if (sEl) sEl.textContent = "Cluster slave node · Admin console and connection secret management only";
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
        const slotMeta = {
          allowedSlots: Array.isArray(me.allowedSlots) ? me.allowedSlots : [],
          activeSlotTarget: String(me.activeSlotTarget || "").trim(),
          slotSelectionRequired: Boolean(me.slotSelectionRequired),
          slotRevoked: Boolean(me.slotRevoked),
        };
        syncDraftOwnerUser(me.user, slotMeta);
        appStore.setUser(me.user, slotMeta);
        if (me.relay) {
          appStore.setRelayMeta(me.relay);
        }
        if (slotMeta.slotSelectionRequired && serverNodeType !== "slave") {
          renderSlotPickerScreen({
            user: me.user,
            allowedSlots: slotMeta.allowedSlots,
            revoked: slotMeta.slotRevoked,
          });
          return;
        }
        const bootHash = String(window.location.hash || "");
        if (/^#\/?login\b/i.test(bootHash)) {
          // Signed in but sitting on the login entry: land clean.
          const cleanHash = resolvePostLoginHash("", { nodeType: serverNodeType });
          updateHashSilently(cleanHash, { push: false });
          await routeCurrentHash(cleanHash, { fromHistory: true });
        } else {
          await routeCurrentHash(bootHash, { fromHistory: true });
        }
        return;
      }
    } catch {
      // Not signed in or session expired
    }

    pendingPostLoginHash = "";
    updateHashSilently("#/login", { push: false });
    let loginNotice = "";
    try {
      loginNotice = String(safeSessionStorage()?.getItem?.(LOGIN_NOTICE_KEY) || "");
      safeSessionStorage()?.removeItem?.(LOGIN_NOTICE_KEY);
    } catch {}
    await waitHealthIfGatewayCached();
    if(gatewayLoginUrl && !window.location.search.includes("local=1")){window.location.replace(`${gatewayLoginUrl}/?reauth=1`);return;}
    renderLoginScreen({ notice: loginNotice });
  }

  return { start };
}

const appController = createAppController();
void appController.start();
