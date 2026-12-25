/**
 * Frontend core state machine (M07 Frontend-Core).
 * Centrally manages auth and roles, three-state theme (light/dark/system), route views, streaming cross-talk guards,
 * queue state, model/thinking-depth/tool toggles, canvas expansion, and the conversation list.
 */

import {
  accountTierLabel,
  coerceModelForTier,
  coerceTaskModel,
  filterModelsForTier,
  normalizeAccountTier,
  normalizeModelId,
} from "./model-tier.js";
import { clientScopeId } from "./auth-session.js";

export const THEME_MODES = Object.freeze(["system", "light", "rose", "dark", "jade"]);
// Each mode resolves to a light/dark family base (drives html.dark and every
// light/dark consumer) plus a skin (drives html[data-skin] token blocks).
// "system" follows the OS and always uses the default skin.
export const THEME_FAMILY = Object.freeze({
  light: Object.freeze({ base: "light", skin: "default" }),
  rose: Object.freeze({ base: "light", skin: "rose" }),
  dark: Object.freeze({ base: "dark", skin: "default" }),
  jade: Object.freeze({ base: "dark", skin: "jade" }),
});
// Single theme-color table, keyed by mode ("system" uses its resolved base).
// The FOUC inline script in index.html duplicates these values; a test keeps
// the two in sync.
export const THEME_COLOR_MAP = Object.freeze({
  light: "#f8f9fb",
  rose: "#fdf0f3",
  dark: "#0e0f13",
  jade: "#071410",
});
export function themeSkinForMode(mode) {
  return THEME_FAMILY[mode]?.skin || "default";
}
export function themeColorFor(mode, resolved) {
  return THEME_COLOR_MAP[mode] || THEME_COLOR_MAP[resolved] || THEME_COLOR_MAP.light;
}
export const THEME_STORAGE_KEY = "gem_ui_theme_mode";
export const OWNED_CIDS_STORAGE_PREFIX = "gem_owned_cids_v1:";
// Composer prefs are scoped per platform account; the legacy global key is
// deleted on sight, never migrated (its byCid map may belong to a previous
// account on a shared device).
export const COMPOSER_PREFS_STORAGE_PREFIX = "gem_ui_composer_prefs_v2:";
export const LEGACY_COMPOSER_PREFS_STORAGE_KEY = "gem_ui_composer_prefs_v1";
// Back-compat alias for the legacy global key.
export const COMPOSER_PREFS_STORAGE_KEY = LEGACY_COMPOSER_PREFS_STORAGE_KEY;

export function composerPrefsStorageKeyForUser(userId) {
  const uid = String(userId ?? "").trim();
  return uid ? `${COMPOSER_PREFS_STORAGE_PREFIX}${uid}` : "";
}
export const THINKING_LEVELS = Object.freeze(["fast", "balanced", "deep"]);
export const CHAT_MODES = Object.freeze(["chat", "task"]);
export const SUPPORTED_TOOLS = Object.freeze([
  "deep_research",
  "image_gen",
  "video_gen",
  "music_gen",
  "guided_learning",
]);
/** Upstream composer tools are single-select: selecting one clears the rest. */
export const EXCLUSIVE_TOOLS = SUPPORTED_TOOLS;
export const WORKSPACE_VIEWS = Object.freeze([
  "chat",
  "images",
  "gems",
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
export const TASK_MEDIA_TOOLS = Object.freeze(["image_gen", "video_gen", "music_gen"]);
export function createInitialTaskPanelState() {
  return { open: false, cid: "", takeoverActive: false, readOnly: true, connectionState: "idle" };
}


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


export function normalizeThinkingLevel(raw) {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "fast" || val === "low" || val === "quick" || val === "minimal") return "fast";
  if (val === "deep" || val === "high" || val === "max") return "deep";
  if (val === "balanced" || val === "medium" || val === "normal" || val === "auto") return "balanced";
  return "balanced";
}

const LEGACY_THEME_MODES = Object.freeze({ mist: "rose", ink: "jade" });
function normalizeThemeMode(raw) {
  const val = String(raw ?? "").trim().toLowerCase();
  const migrated = LEGACY_THEME_MODES[val] || val;
  return THEME_MODES.includes(migrated) ? migrated : "system";
}

function normalizeRole(user) {
  if (!user || typeof user !== "object") return "guest";
  return user.role === "admin" ? "admin" : "user";
}

function normalizeId(value) {
  return String(value ?? "").trim();
}

// Tier-aware model sanitize: Free=Auto, Plus=+Helium, Pro=+Neon,
 // Ultra=+Carbon; unknown tier never grants Carbon.
export function sanitizeModelId(id, tier = "") {
  return coerceModelForTier(id, tier);
}

// Persisted prefs keep the raw catalog id; tier coercion happens when
// the slot status/models land, so an Ultra user's Carbon pref survives.
function normalizePersistedModelId(id) {
  const clean = normalizeModelId(id);
  return ["auto", "helium", "neon", "carbon"].includes(clean) ? clean : "";
}

export function tierFromSlotStatus(slotStatus) {
  return normalizeAccountTier(
    slotStatus?.accountTier || slotStatus?.googleTier ||
      slotStatus?.health?.accountTier || slotStatus?.health?.googleTier || "",
  );
}

function normalizeSlotKey(raw) {
  return String(raw || "").trim().replace(/^local:/i, "");
}

export function effectiveTierFromState(state) {
  const activeSlotTier = tierFromSlotStatus(state?.slotStatus);
  if (state?.cid && !state?.isTemporary) {
    const activeId = normalizeSlotKey(
      state?.slotStatus?.slotId || state?.slotStatus?.id || state?.activeSlotTarget || state?.user?.slotId || ""
    );
    const originId = normalizeSlotKey(state?.activeConvOriginSlotId || "");
    const isCrossSlot = Boolean(originId && activeId && originId !== activeId);
    const convTier = normalizeAccountTier(state.activeConvSlotTier || "");
    const allowedMatchTier = (() => {
      if (!originId || !Array.isArray(state.allowedSlots)) return "";
      const match = state.allowedSlots.find((s) => normalizeSlotKey(s?.target) === originId);
      return normalizeAccountTier(match?.tier || "");
    })();
    if (isCrossSlot) {
      return convTier || allowedMatchTier || activeSlotTier;
    }
    return activeSlotTier || convTier || allowedMatchTier;
  }
  return activeSlotTier;
}

function slotBlocksNewTask(slotStatus, role, tier) {
  const policy = String(slotStatus?.taskModePolicy ?? "").toLowerCase();
  const isShared = Boolean(slotStatus?.isSharedSlot);
  const forceEnabled = policy === "enabled";
  const policyBlocks =
    policy === "disabled" ||
    (policy === "admin_only" && role !== "admin") ||
    (policy === "dedicated_only" && isShared && role !== "admin");
  const negative = !forceEnabled && Boolean(slotStatus?.taskModeNegative || slotStatus?.health?.taskModeNegative);
  const available = slotStatus?.taskModeAvailable ?? slotStatus?.health?.taskModeAvailable;
  const conclusiveNonProTier = !forceEnabled && (tier === "free" || tier === "plus");
  return policyBlocks || negative || (available === false && conclusiveNonProTier);
}

function sanitizeChatMode(mode) {
  const s = String(mode ?? "").trim().toLowerCase();
  if (s === "task" || s === "agent" || s === "computer") return "task";
  return s === "chat" ? "chat" : mode;
}
export { sanitizeChatMode };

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
    // Silently ignore private-mode or storage-quota errors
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
    // Silently ignore storage-quota or private-mode errors
  }
}

const METADATA_ONLY_SYNC_REASONS = new Set([
  "conversation_renamed",
  "conversation_pinned",
  "conversation_unpinned",
]);

/**
 * Decide whether a workspace_sync event should reload the open
 * conversation. Self-triggered job_done (this tab just streamed the
 * reply) and metadata-only events must not wipe/reload the thread —
 * that was the post-reply "Loading conversation..." stutter.
 */
export function shouldReloadActiveConversationOnSync({
  reason = "",
  eventCid = "",
  eventRequestId = "",
  activeCid = "",
  view = "chat",
  isTemporary = false,
  activeRequestId = "",
  watchRequestId = "",
  recentlySettled = null,
  now = Date.now(),
  ttlMs = 30_000,
} = {}) {
  if (view !== "chat" || isTemporary) return false;
  const cid = String(eventCid || "").trim();
  if (!cid || cid !== String(activeCid || "").trim()) return false;
  if (METADATA_ONLY_SYNC_REASONS.has(String(reason || ""))) return false;
  const reqId = String(eventRequestId || "").trim();
  if (reqId) {
    if (reqId === String(activeRequestId || "").trim()) return false;
    if (reqId === String(watchRequestId || "").trim()) return false;
    const settledAt =
      recentlySettled instanceof Map
        ? recentlySettled.get(reqId)
        : recentlySettled?.[reqId];
    if (Number.isFinite(Number(settledAt)) && now - Number(settledAt) < ttlMs) {
      return false;
    }
  }
  return true;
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

  if (typeof options.onBeforeCloseCanvas === "function") {
    canvasCloseHooks.add(options.onBeforeCloseCanvas);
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
    const family = THEME_FAMILY[mode];
    if (family) return family.base;
    return detectSystemDark() ? "dark" : "light";
  }

  const initialAllowedSlots = Array.isArray(initial.allowedSlots) ? [...initial.allowedSlots] : [];
  const initialActiveSlotTarget = String(initial.activeSlotTarget ?? "").trim();
  let activeComposerUserId = clientScopeId(
    initial.user ?? null,
    initialActiveSlotTarget,
    initialAllowedSlots.length ? initialAllowedSlots : null,
  );

  function deleteLegacyComposerPrefs() {
    try {
      themeStorage?.removeItem?.(LEGACY_COMPOSER_PREFS_STORAGE_KEY);
    } catch {}
  }

  function readComposerPrefs() {
    deleteLegacyComposerPrefs();
    const key = composerPrefsStorageKeyForUser(activeComposerUserId);
    if (!key) return { mode: "", model: "", byCid: {} };
    try {
      const raw = themeStorage?.getItem?.(key);
      if (!raw) return { mode: "", model: "", chatModel: "", taskModel: "", byCid: {} };
      const parsed = JSON.parse(raw);
      const rawByCid = parsed?.byCid && typeof parsed.byCid === "object" ? parsed.byCid : {};
      const byCid = {};
      for (const [cidKey, entry] of Object.entries(rawByCid)) {
        byCid[cidKey] =
          entry && typeof entry === "object"
            ? { ...entry, mode: sanitizeChatMode(entry.mode), model: normalizePersistedModelId(entry.model) }
            : entry;
      }
      const cleanMode = sanitizeChatMode(parsed?.mode);
      const legacyModel = normalizePersistedModelId(parsed?.model);
      return {
        mode: CHAT_MODES.includes(cleanMode) ? cleanMode : "",
        model: legacyModel,
        // Separate per-mode choices: Task's forced Neon/Carbon must not
        // overwrite the user's Chat model (and vice versa).
        chatModel: normalizePersistedModelId(parsed?.chatModel) ||
          (cleanMode !== "task" ? legacyModel : ""),
        taskModel: normalizePersistedModelId(parsed?.taskModel) ||
          (cleanMode === "task" ? legacyModel : ""),
        thinkingLevel: normalizeThinkingLevel(parsed?.thinkingLevel),
        byCid,
      };
    } catch {
      return { mode: "", model: "", chatModel: "", taskModel: "", byCid: {} };
    }
  }

  function writeComposerPrefs(prefs) {
    deleteLegacyComposerPrefs();
    const key = composerPrefsStorageKeyForUser(activeComposerUserId);
    if (!key) return;
    try {
      themeStorage?.setItem?.(key, JSON.stringify(prefs));
    } catch {}
  }

  function listThemeStorageKeys() {
    const keys = [];
    try {
      if (themeStorage && typeof themeStorage.length === "number" && typeof themeStorage.key === "function") {
        for (let i = 0; i < themeStorage.length; i += 1) {
          const k = themeStorage.key(i);
          if (typeof k === "string") keys.push(k);
        }
      }
    } catch {}
    return keys;
  }

  function removeThemeStorageKey(key) {
    if (!key) return;
    try {
      themeStorage?.removeItem?.(key);
    } catch {}
  }

  /** Remove one account's owned-cid list + composer prefs (including any @slot scopes; theme is kept). */
  function purgeUserLocalStorage(userId = activeComposerUserId) {
    const uid = normalizeId(userId);
    if (uid) {
      const baseUid = uid.includes("@") ? uid.split("@")[0] : uid;
      removeThemeStorageKey(`${OWNED_CIDS_STORAGE_PREFIX}${uid}`);
      removeThemeStorageKey(composerPrefsStorageKeyForUser(uid));
      removeThemeStorageKey(`${OWNED_CIDS_STORAGE_PREFIX}${baseUid}`);
      removeThemeStorageKey(composerPrefsStorageKeyForUser(baseUid));
      for (const key of listThemeStorageKeys()) {
        if (
          key.startsWith(`${OWNED_CIDS_STORAGE_PREFIX}${baseUid}@`) ||
          key.startsWith(`${COMPOSER_PREFS_STORAGE_PREFIX}${baseUid}@`)
        ) {
          removeThemeStorageKey(key);
        }
      }
    }
    deleteLegacyComposerPrefs();
  }

  /** Remove every account's owned-cid lists + composer prefs (logout). */
  function purgeAllUserLocalStorage() {
    for (const key of listThemeStorageKeys()) {
      if (
        key.startsWith(OWNED_CIDS_STORAGE_PREFIX) ||
        key.startsWith(COMPOSER_PREFS_STORAGE_PREFIX)
      ) {
        removeThemeStorageKey(key);
      }
    }
    if (activeComposerUserId) purgeUserLocalStorage(activeComposerUserId);
    deleteLegacyComposerPrefs();
  }

  function recordConversationPrefs(cid, { mode = "", model = "" } = {}) {
    const cleanCid = normalizeId(cid);
    const coercedMode = sanitizeChatMode(mode);
    const cleanMode = CHAT_MODES.includes(coercedMode) ? coercedMode : "";
    const cleanModel = normalizePersistedModelId(model);
    if (!cleanCid || (!cleanMode && !cleanModel)) return;
    const prefs = readComposerPrefs();
    const byCid = { ...(prefs.byCid || {}) };
    const prev = byCid[cleanCid] && typeof byCid[cleanCid] === "object" ? byCid[cleanCid] : {};
    byCid[cleanCid] = {
      mode: cleanMode || sanitizeChatMode(prev.mode) || "",
      model: cleanModel || normalizePersistedModelId(prev.model) || "",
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
    const cleanMode = sanitizeChatMode(entry.mode);
    return {
      mode: CHAT_MODES.includes(cleanMode) ? cleanMode : "",
      model: normalizePersistedModelId(entry.model),
    };
  }

  const persistedPrefs = readComposerPrefs();
  const initialModeValue = CHAT_MODES.includes(sanitizeChatMode(initial.mode))
    ? sanitizeChatMode(initial.mode)
    : persistedPrefs.mode || "chat";
  const initialModelValue =
    sanitizeModelId(initial.model, tierFromSlotStatus(initial.slotStatus)) ||
    (initialModeValue === "task" ? persistedPrefs.taskModel : persistedPrefs.chatModel) ||
    persistedPrefs.model ||
    "";
  let memoryZeroPrefs = {
    mode: persistedPrefs.mode || initialModeValue || "chat",
    chatModel: persistedPrefs.chatModel || (initialModeValue !== "task" ? normalizePersistedModelId(initialModelValue) : ""),
    taskModel: persistedPrefs.taskModel || (initialModeValue === "task" ? normalizePersistedModelId(initialModelValue) : ""),
  };

  const initialUser = initial.user ?? null;
  const initialOwnedCids = activeComposerUserId
    ? safeReadOwnedCidsStorage(themeStorage, activeComposerUserId)
    : sanitizeOwnedCidList(initial.ownedCids);
  let state = {
    user: initialUser,
    role: normalizeRole(initialUser),
    allowedSlots: initialAllowedSlots,
    activeSlotTarget: initialActiveSlotTarget,
    slotSelectionRequired: Boolean(initial.slotSelectionRequired),
    slotRevoked: Boolean(initial.slotRevoked),
    slotStatus: initial.slotStatus ?? null,
    activeConvSlotTier: normalizeAccountTier(initial.activeConvSlotTier || ""),
    activeConvOriginSlotId: normalizeId(initial.activeConvOriginSlotId),
    activeConvOriginQuota: initial.activeConvOriginQuota || null,
    activeConvHasAttachments: Boolean(initial.activeConvHasAttachments),
    migrateNextSend: Boolean(initial.migrateNextSend),
    relay: initial.relay ?? { mode: "local-10808-stream", proxyReachable: null },
    themeMode: initialThemeMode,
    resolvedTheme: resolveTheme(initialThemeMode),
    themeSkin: themeSkinForMode(initialThemeMode),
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
    mode: initialModeValue,
    model: initialModelValue,
    models: Array.isArray(initial.models)
      ? filterModelsForTier(initial.models, tierFromSlotStatus(initial.slotStatus))
      : [],
    thinkingLevel: normalizeThinkingLevel(initial.thinkingLevel ?? persistedPrefs.thinkingLevel),
    tools: Array.isArray(initial.tools)
      ? initial.tools.filter((t) => SUPPORTED_TOOLS.includes(t)).slice(-1)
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
        // One subscriber failing must not break state broadcasts
      }
    }
  }

  function commit(patch) {
    const prevState = state;
    state = { ...state, ...patch };
    emit(prevState);
  }

  // Recently-deleted cids (60s TTL): stale in-flight list responses, SSE
  // replays and detached-job pollers must never resurrect a deleted chat.
  const RECENTLY_DELETED_TTL_MS = 60_000;
  const recentlyDeletedCids = new Map();
  const cleanDeletedCid = (cid) => String(cid ?? "").replace(/^c_/, "").trim();
  function pruneRecentlyDeleted(now = Date.now()) {
    for (const [k, at] of recentlyDeletedCids) {
      if (now - at > RECENTLY_DELETED_TTL_MS) recentlyDeletedCids.delete(k);
    }
    while (recentlyDeletedCids.size > 256) {
      recentlyDeletedCids.delete(recentlyDeletedCids.keys().next().value);
    }
  }
  function markRecentlyDeleted(cid) {
    const clean = cleanDeletedCid(cid);
    if (!clean || clean.startsWith("__pending__")) return false;
    pruneRecentlyDeleted();
    recentlyDeletedCids.set(clean, Date.now());
    return true;
  }
  function clearRecentlyDeleted(cid) {
    return recentlyDeletedCids.delete(cleanDeletedCid(cid));
  }
  function isRecentlyDeleted(cid) {
    const clean = cleanDeletedCid(cid);
    if (!clean) return false;
    pruneRecentlyDeleted();
    return recentlyDeletedCids.has(clean);
  }
  /** Immediately strip a cid from both sidebar lists + owned set. */
  function removeConversation(cid, { markDeleted = false } = {}) {
    const clean = cleanDeletedCid(cid);
    if (!clean) return false;
    if (markDeleted) markRecentlyDeleted(clean);
    const uid = activeComposerUserId || normalizeId(state.user?.id);
    const nextOwned = (state.ownedCids || []).filter((item) => cleanDeletedCid(item) !== clean);
    if (uid && nextOwned.length !== (state.ownedCids || []).length) {
      safeWriteOwnedCidsStorage(themeStorage, uid, nextOwned);
    }
    commit({
      conversations: (state.conversations || []).filter((c) => cleanDeletedCid(c?.cid || c?.id) !== clean),
      pinnedConversations: (state.pinnedConversations || []).filter((c) => cleanDeletedCid(c?.cid || c?.id) !== clean),
      ownedCids: nextOwned,
    });
    return true;
  }

  function applyThemeToDocument(mode, resolved) {
    if (!doc) return;
    const isDark = resolved === "dark";
    const skin = themeSkinForMode(mode);
    const root = doc.documentElement;
    if (root) {
      if (root.classList && typeof root.classList.toggle === "function") {
        root.classList.toggle("dark", isDark);
      }
      if (typeof root.setAttribute === "function") {
        root.setAttribute("data-theme-mode", mode);
        root.setAttribute("data-theme", resolved);
        root.setAttribute("data-skin", skin);
      }
      if (root.dataset && typeof root.dataset === "object") {
        root.dataset.themeMode = mode;
        root.dataset.theme = resolved;
        root.dataset.skin = skin;
      }
      // Keep the pre-CSS canvas color + native control scheme matched
      // across runtime switches and visibility-hidden auth reloads.
      if (root.style && typeof root.style === "object") {
        if (typeof root.style.setProperty === "function") {
          root.style.setProperty("--boot-bg", themeColorFor(mode, resolved));
        }
        try { root.style.colorScheme = resolved; } catch {}
      }
    }
    if (typeof doc.querySelector === "function") {
      const meta = doc.querySelector('meta[name="theme-color"]');
      if (meta && typeof meta.setAttribute === "function") {
        meta.setAttribute("content", themeColorFor(mode, resolved));
      }
    }
  }

  function applyTheme() {
    const resolved = resolveTheme(state.themeMode);
    const skin = themeSkinForMode(state.themeMode);
    if (resolved !== state.resolvedTheme || skin !== state.themeSkin) {
      commit({ resolvedTheme: resolved, themeSkin: skin });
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
        // Lifecycle hook errors must not block panel switches or lock release
      }
    }
  }

  function getState() {
    return state;
  }

  function subscribe(listener, selector = null) {
    if (typeof listener !== "function") {
      throw new TypeError("subscribe requires a function listener");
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

  function getClientScopeId() {
    return activeComposerUserId;
  }

  function setSlotSelectionState({ allowedSlots, activeSlotTarget, slotSelectionRequired, slotRevoked } = {}) {
    const patch = {};
    if (Array.isArray(allowedSlots)) patch.allowedSlots = allowedSlots.map((s) => ({ ...s }));
    if (activeSlotTarget !== undefined) patch.activeSlotTarget = String(activeSlotTarget || "").trim();
    if (slotSelectionRequired !== undefined) patch.slotSelectionRequired = Boolean(slotSelectionRequired);
    if (slotRevoked !== undefined) patch.slotRevoked = Boolean(slotRevoked);
    if (Object.keys(patch).length > 0) commit(patch);
  }

  function setUser(user, slotMeta = null) {
    const nextUser = user && typeof user === "object" ? { ...user } : null;
    const nextRole = normalizeRole(nextUser);
    const nextAllowedSlots = Array.isArray(slotMeta?.allowedSlots)
      ? slotMeta.allowedSlots.map((s) => ({ ...s }))
      : Array.isArray(nextUser?.allowedSlots)
        ? nextUser.allowedSlots.map((s) => ({ ...s }))
        : state.allowedSlots;
    const nextActiveSlotTarget =
      slotMeta && slotMeta.activeSlotTarget !== undefined
        ? String(slotMeta.activeSlotTarget || "").trim()
        : nextUser?.activeSlotTarget !== undefined
          ? String(nextUser.activeSlotTarget || "").trim()
          : (nextUser?.id === state.user?.id ? state.activeSlotTarget : "");
    const prevScopeId = activeComposerUserId;
    const nextScopeId = clientScopeId(
      nextUser,
      nextActiveSlotTarget,
      nextAllowedSlots.length ? nextAllowedSlots : null,
    );
    const accountChanged = prevScopeId !== nextScopeId;
    activeComposerUserId = nextScopeId;
    const patch = {
      user: nextUser,
      role: nextRole,
      allowedSlots: nextUser ? nextAllowedSlots : [],
      activeSlotTarget: nextUser ? nextActiveSlotTarget : "",
      slotSelectionRequired:
        slotMeta && slotMeta.slotSelectionRequired !== undefined
          ? Boolean(slotMeta.slotSelectionRequired)
          : (nextUser ? state.slotSelectionRequired : false),
      slotRevoked:
        slotMeta && slotMeta.slotRevoked !== undefined
          ? Boolean(slotMeta.slotRevoked)
          : (nextUser ? state.slotRevoked : false),
      ownedCids: nextScopeId ? safeReadOwnedCidsStorage(themeStorage, nextScopeId) : [],
      ownedCidsSynced: false,
    };
    if (accountChanged) {
      // Never render the previous account's slices under a new identity:
      // conversations, turns, search, studio/admin params, slot identity,
      // model/tool/gem selections all reset before the next render. The
      // new account's own composer prefs (mode/model) are restored.
      streamEpoch += 1;
      const prefs = readComposerPrefs();
      patch.activeStream = createIdleStream(streamEpoch);
      patch.queueState = null;
      patch.conversations = [];
      patch.pinnedConversations = [];
      patch.conversationsCursor = null;
      patch.conversationsHasMore = false;
      patch.conversationsQuery = "";
      patch.conversationsLoading = false;
      patch.conversationsError = null;
      patch.activeTurns = [];
      patch.cid = "";
      patch.isTemporary = false;
      patch.tempId = null;
      patch.view = "chat";
      patch.viewParams = {};
      patch.mobileDrawerOpen = false;
      patch.slotStatus = null;
      patch.activeConvSlotTier = "";
      patch.activeConvOriginSlotId = "";
      patch.activeConvOriginQuota = null;
      patch.activeConvHasAttachments = false;
      patch.migrateNextSend = false;
      patch.models = [];
      patch.mode = prefs.mode || "chat";
      patch.model = (patch.mode === "task" ? prefs.taskModel : prefs.chatModel) || prefs.model || "";
      memoryZeroPrefs = {
        mode: patch.mode,
        chatModel: prefs.chatModel || "",
        taskModel: prefs.taskModel || "",
      };
      patch.tools = [];
      patch.activeGemId = null;
      patch.activePanel = PANEL_MODES.NONE;
      patch.canvasState = createInitialCanvasState();
      patch.taskPanelState = createInitialTaskPanelState();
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
    if (isRecentlyDeleted(clean)) return false;
    const uid = activeComposerUserId || normalizeId(state.user?.id);
    const next = sanitizeOwnedCidList([clean, ...(state.ownedCids || [])]);
    if (uid) {
      safeWriteOwnedCidsStorage(themeStorage, uid, next);
    }
    commit({ ownedCids: next });
    return true;
  }

  function syncOwnedCids(serverOwnedCids) {
    if (!Array.isArray(serverOwnedCids)) return false;
    const uid = activeComposerUserId || normalizeId(state.user?.id);
    const next = sanitizeOwnedCidList(serverOwnedCids).filter((c) => !isRecentlyDeleted(c));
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
    const uid = activeComposerUserId || normalizeId(state.user?.id);
    const next = (state.ownedCids || []).filter((item) => item !== clean);
    if (uid) {
      safeWriteOwnedCidsStorage(themeStorage, uid, next);
    }
    commit({ ownedCids: next });
    return true;
  }

  function setSlotStatus(slotStatus) {
    let next = slotStatus && typeof slotStatus === "object" ? { ...slotStatus } : slotStatus;
    // Merge, don't replace, tier & Task metadata for the same slot: a partial
    // status refresh without tier/Task fields (e.g. from admin-console or auth
    // handlers) must not wipe a known tier, taskModePolicy, or capability flag.
    // Only carry over for the same slot — a switch must never inherit metadata.
    const prev = state.slotStatus;
    if (next && typeof next === "object" && prev && typeof prev === "object") {
      const idOf = (s) => normalizeSlotKey(s?.slotId || s?.id || s?.target);
      const prevId = idOf(prev);
      const nextId = idOf(next);
      const activeId = normalizeSlotKey(state.activeSlotTarget || state.user?.slotId);
      const sameSlot =
        prevId && nextId
          ? prevId === nextId
          : !prevId && !nextId
            ? true
            : prevId
              ? !activeId || prevId === activeId
              : !activeId || nextId === activeId;
      if (sameSlot) {
        const hasExplicitTierField =
          Object.prototype.hasOwnProperty.call(next, "accountTier") ||
          Object.prototype.hasOwnProperty.call(next, "googleTier");
        if (next.googleSignedIn !== false && !hasExplicitTierField && !tierFromSlotStatus(next)) {
          const prevTier = tierFromSlotStatus(prev);
          if (prevTier) {
            next = {
              ...next,
              accountTier: prevTier,
              health: { ...(next.health || {}), accountTier: prevTier },
            };
          }
        }
        const merged = { ...next };
        const mergedHealth = next.health && typeof next.health === "object" ? { ...next.health } : null;
        if (merged.taskModePolicy === undefined && prev.taskModePolicy !== undefined) {
          merged.taskModePolicy = prev.taskModePolicy;
        }
        if (merged.taskTakeoverPolicy === undefined && prev.taskTakeoverPolicy !== undefined) {
          merged.taskTakeoverPolicy = prev.taskTakeoverPolicy;
        }
        if (merged.isSharedSlot === undefined && prev.isSharedSlot !== undefined) {
          merged.isSharedSlot = prev.isSharedSlot;
        }
        if (merged.taskTakeoverAvailable === undefined && prev.taskTakeoverAvailable !== undefined) {
          merged.taskTakeoverAvailable = prev.taskTakeoverAvailable;
        }
        const nextAvail = merged.taskModeAvailable ?? mergedHealth?.taskModeAvailable;
        const prevAvail = prev.taskModeAvailable ?? prev.health?.taskModeAvailable;
        if (nextAvail === undefined && prevAvail !== undefined) {
          merged.taskModeAvailable = prevAvail;
          if (mergedHealth) mergedHealth.taskModeAvailable = prevAvail;
        }
        const nextNeg = merged.taskModeNegative ?? mergedHealth?.taskModeNegative;
        const prevNeg = prev.taskModeNegative ?? prev.health?.taskModeNegative;
        if (nextNeg === undefined && prevNeg !== undefined) {
          merged.taskModeNegative = prevNeg;
          if (mergedHealth) mergedHealth.taskModeNegative = prevNeg;
        }
        if (mergedHealth) merged.health = mergedHealth;
        next = merged;
      }
    }
    const tier = tierFromSlotStatus(next);
    const nextStatePreview = { ...state, slotStatus: next };
    const effectiveTier = effectiveTierFromState(nextStatePreview);
    const savedCidPref = state.cid && !state.isTemporary ? getConversationPrefs(state.cid) : null;
    const savedModelCandidate =
      savedCidPref?.model && (!savedCidPref.mode || savedCidPref.mode === state.mode)
        ? savedCidPref.model
        : "";
    let nextModel = state.model;
    if (effectiveTier) {
      if (state.mode === "task") {
        const policy = String(next?.taskModePolicy ?? state.slotStatus?.taskModePolicy ?? "").toLowerCase();
        const forceEnabled = policy === "enabled";
        const wanted =
          savedModelCandidate === "carbon" && effectiveTier === "ultra"
            ? "carbon"
            : state.model || savedModelCandidate;
        nextModel =
          coerceTaskModel(wanted, effectiveTier) ||
          (forceEnabled ? coerceTaskModel(wanted, "plus") : "") ||
          state.model;
      } else if (savedModelCandidate === "carbon" && effectiveTier === "ultra") {
        nextModel = "carbon";
      } else if (state.model) {
        nextModel = sanitizeModelId(state.model, effectiveTier);
      }
    }
    const resolvedActiveId = normalizeSlotKey(
      next?.slotId || next?.id || next?.target || state.activeSlotTarget || state.user?.slotId || ""
    );
    const originId = normalizeSlotKey(state.activeConvOriginSlotId || "");
    const isSameSlotConv = Boolean(
      state.cid && !state.isTemporary && (!originId || !resolvedActiveId || originId === resolvedActiveId)
    );
    const patch = {
      slotStatus: next,
      ...(tier ? { models: filterModelsForTier(state.models, tier) } : {}),
      ...(tier && isSameSlotConv ? { activeConvSlotTier: tier } : {}),
      ...(effectiveTier && nextModel !== state.model ? { model: nextModel } : {}),
    };
    if (state.mode === "task") {
      const policy = String(next?.taskModePolicy ?? state.slotStatus?.taskModePolicy ?? "").toLowerCase();
      const forceEnabled = policy === "enabled";
      const taskModel =
        coerceTaskModel(patch.model || state.model, effectiveTier) ||
        (forceEnabled ? coerceTaskModel(patch.model || state.model, "plus") : null);
      if (taskModel) patch.model = taskModel;
      const shouldResetToChat = slotBlocksNewTask(next || state.slotStatus, state.role, tier || tierFromSlotStatus(state.slotStatus));
      if (shouldResetToChat && !state.cid && (state.activeTurns || []).length === 0) {
        patch.mode = "chat";
      }
    }
    commit(patch);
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


  function clearSession() {
    closeCanvasPanel({ reason: "logout" });
    activeComposerUserId = "";
    streamEpoch += 1;
    memoryZeroPrefs = { mode: "chat", chatModel: "", taskModel: "" };
    commit({
      user: null,
      role: "guest",
      allowedSlots: [],
      activeSlotTarget: "",
      slotSelectionRequired: false,
      slotRevoked: false,
      slotStatus: null,
      activeConvSlotTier: "",
      activeConvOriginSlotId: "",
      activeConvOriginQuota: null,
      activeConvHasAttachments: false,
      migrateNextSend: false,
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
      mode: "chat",
      model: "",
      models: [],
      tools: [],
      activeGemId: null,
      activePanel: PANEL_MODES.NONE,
      canvasState: createInitialCanvasState(),
      taskPanelState: createInitialTaskPanelState(),
      });
  }

  function setThemeMode(mode) {
    if (!THEME_MODES.includes(mode)) {
      throw new RangeError(`Unsupported theme mode: ${String(mode)}`);
    }
    safeWriteThemeStorage(themeStorage, mode);
    const resolved = resolveTheme(mode);
    commit({
      themeMode: mode,
      resolvedTheme: resolved,
      themeSkin: themeSkinForMode(mode),
    });
    applyThemeToDocument(mode, resolved);
    return resolved;
  }

  // Cross-tab sync: another tab wrote gem_ui_theme_mode; adopt it
  // without re-writing storage (that would echo the storage event).
  function syncThemeFromStorage() {
    const mode = normalizeThemeMode(safeReadThemeStorage(themeStorage));
    if (mode === state.themeMode) {
      applyThemeToDocument(mode, resolveTheme(mode));
      return mode;
    }
    const resolved = resolveTheme(mode);
    commit({ themeMode: mode, resolvedTheme: resolved, themeSkin: themeSkinForMode(mode) });
    applyThemeToDocument(mode, resolved);
    return mode;
  }

  function setView(view, params = {}) {
    if (!WORKSPACE_VIEWS.includes(view)) {
      throw new RangeError(`Unsupported workspace view: ${String(view)}`);
    }
    if (view !== "chat") {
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

    if (cidChanged && state.canvasState.open) {
      closeCanvasPanel({ reason: "conversation_change" });
    }

    streamEpoch += 1;
    const patch = {
      cid: nextCid,
      ...(cidChanged
        ? {
            taskPanelState: createInitialTaskPanelState(),
            activeConvSlotTier: "",
            activeConvOriginSlotId: "",
          }
        : {}),
      ...(nextTemp && state.mode === "task" ? { mode: "chat" } : {}),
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
    if (state.canvasState.open) {
      closeCanvasPanel({ reason: "new_conversation" });
    }
    const isTemp = Boolean(temporary);
    const resolvedTempId = isTemp ? (normalizeId(tempId) || generateFallbackId("temp")) : null;
    const prefs = readComposerPrefs();
    const tier = tierFromSlotStatus(state.slotStatus);
    const prefMode = prefs.mode || memoryZeroPrefs.mode || "chat";
    const prefChatModel = prefs.chatModel || memoryZeroPrefs.chatModel || "";
    const prefTaskModel = prefs.taskModel || memoryZeroPrefs.taskModel || "";
    let nextMode;
    let nextModel;
    if (isTemp) {
      nextMode = "chat";
      const wantedChat = prefChatModel || "auto";
      nextModel = (tier ? sanitizeModelId(wantedChat, tier) : wantedChat) || "auto";
    } else {
      nextMode = prefMode === "task" ? "task" : "chat";
      if (nextMode === "task" && slotBlocksNewTask(state.slotStatus, state.role, tier)) {
        nextMode = "chat";
      }
      if (nextMode === "task") {
        const forceEnabled = String(state.slotStatus?.taskModePolicy ?? "").toLowerCase() === "enabled";
        const wantedTask = prefTaskModel || (state.mode === "task" ? state.model : "");
        nextModel =
          coerceTaskModel(wantedTask, tier) ||
          (forceEnabled ? coerceTaskModel(wantedTask, "plus") : "") ||
          coerceTaskModel("neon", tier || "pro") ||
          "helium";
      } else {
        const wantedChat = prefChatModel || "auto";
        nextModel = (tier ? sanitizeModelId(wantedChat, tier) : wantedChat) || "auto";
      }
    }
    streamEpoch += 1;
    commit({
      view: "chat",
      viewParams: {},
      cid: "",
      isTemporary: isTemp,
      tempId: resolvedTempId,
      activeConvSlotTier: "",
      activeConvOriginSlotId: "",
      activeConvOriginQuota: null,
      activeConvHasAttachments: false,
      migrateNextSend: false,
      activeTurns: [],
      activeStream: createIdleStream(streamEpoch),
      queueState: null,
      mobileDrawerOpen: false,
      taskPanelState: createInitialTaskPanelState(),
      mode: nextMode,
      model: nextModel,
      ...(nextMode === "task"
        ? { tools: (state.tools || []).filter((t) => !TASK_MEDIA_TOOLS.includes(t)) }
        : {}),
    });
  }

  function setActiveTurns(turns) {
    commit({ activeTurns: Array.isArray(turns) ? [...turns] : [] });
  }

  function setConversations({ items, pinnedItems, nextCursor, hasMore, append = false } = {}) {
    const patch = {};
    const notDeleted = (arr) => (Array.isArray(arr) ? arr : [])
      .filter((c) => !isRecentlyDeleted(c?.cid || c?.id));
    if (items !== undefined) {
      patch.conversations = dedupeConversations(notDeleted(state.conversations), notDeleted(items), Boolean(append));
    }
    if (pinnedItems !== undefined) {
      patch.pinnedConversations = dedupeConversations(notDeleted(state.pinnedConversations), notDeleted(pinnedItems), false);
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
    mode = sanitizeChatMode(mode);
    if (!CHAT_MODES.includes(mode)) {
      throw new RangeError(`Unsupported input mode: ${String(mode)}`);
    }
    const prefs = readComposerPrefs();
    const patch = { mode };
    const tier = effectiveTierFromState(state);
    // Remember the outgoing mode's model, restore the incoming mode's.
    const outgoingModel = normalizePersistedModelId(state.model);
    const nextPrefs = {
      ...prefs,
      mode,
      ...(state.mode === "task" && outgoingModel ? { taskModel: outgoingModel } : {}),
      ...(state.mode !== "task" && outgoingModel ? { chatModel: outgoingModel } : {}),
    };
    if (mode === "task") {
      // Auto cannot run Task; media tools are Chat-only.
      const wanted = prefs.taskModel || memoryZeroPrefs.taskModel || state.model;
      const forceEnabled = String(state.slotStatus?.taskModePolicy ?? "").toLowerCase() === "enabled";
      const taskModel = coerceTaskModel(wanted, tier) || (forceEnabled ? coerceTaskModel(wanted, "plus") : null);
      if (taskModel) patch.model = taskModel;
      patch.tools = (state.tools || []).filter((t) => !TASK_MEDIA_TOOLS.includes(t));
      if (patch.model) nextPrefs.taskModel = patch.model;
    } else {
      const wanted = prefs.chatModel || memoryZeroPrefs.chatModel || "";
      if (wanted) patch.model = sanitizeModelId(wanted, tier) || wanted;
      if (patch.model) nextPrefs.chatModel = patch.model;
    }
    if (patch.model) nextPrefs.model = patch.model;
    memoryZeroPrefs = {
      mode,
      chatModel: nextPrefs.chatModel || memoryZeroPrefs.chatModel || "",
      taskModel: nextPrefs.taskModel || memoryZeroPrefs.taskModel || "",
    };
    writeComposerPrefs(nextPrefs);
    if (state.cid) {
      recordConversationPrefs(state.cid, { mode, ...(patch.model ? { model: patch.model } : {}) });
    }
    commit(patch);
  }

  function applyConversationContext({
    cid = "",
    mode = "",
    model = "",
    accountTier = "",
    originSlotId = "",
    originSlotQuota = undefined,
    hasAttachments = undefined,
    persistCidPrefs = true,
  } = {}) {
    const cleanCid = normalizeId(cid || state.cid);
    const sameCid = Boolean(cleanCid && cleanCid === state.cid);
    const cleanOriginSlotId =
      normalizeId(originSlotId) || (sameCid ? state.activeConvOriginSlotId : "");
    const cleanConvTier =
      normalizeAccountTier(accountTier) || (sameCid ? state.activeConvSlotTier : "");
    const nextOriginQuota =
      originSlotQuota !== undefined
        ? originSlotQuota
        : sameCid
          ? state.activeConvOriginQuota
          : null;
    const nextHasAttachments =
      hasAttachments !== undefined
        ? Boolean(hasAttachments)
        : sameCid
          ? Boolean(state.activeConvHasAttachments)
          : false;

    const lookupAllowedSlotTier = (slotId) => {
      if (!slotId || !Array.isArray(state.allowedSlots)) return "";
      const match = state.allowedSlots.find((s) => {
        const t = String(s?.target || "").trim();
        return t === slotId || t === `local:${slotId}`;
      });
      return normalizeAccountTier(match?.tier || "");
    };
    const tier = cleanConvTier || lookupAllowedSlotTier(cleanOriginSlotId) || tierFromSlotStatus(state.slotStatus);

    const parsedMode = sanitizeChatMode(mode);
    const nextMode =
      parsedMode === "task"
        ? "task"
        : parsedMode === "chat"
          ? "chat"
          : state.mode;

    const prefs = readComposerPrefs();
    const savedCid = cleanCid ? getConversationPrefs(cleanCid) : null;
    const rawIncomingModel = normalizePersistedModelId(model);
    const rawWanted =
      rawIncomingModel ||
      (savedCid && (!savedCid.mode || savedCid.mode === nextMode) ? savedCid.model : "");

    let nextModel;
    let nextTools = state.tools;
    if (nextMode === "task") {
      const wantedTask =
        (rawWanted && rawWanted !== "auto" ? rawWanted : "") ||
        prefs.taskModel ||
        memoryZeroPrefs.taskModel ||
        (state.mode === "task" && state.model !== "auto" ? state.model : "");
      nextModel =
        coerceTaskModel(wantedTask, tier) ||
        coerceTaskModel("neon", tier || "pro") ||
        "helium";
      nextTools = (state.tools || []).filter((t) => !TASK_MEDIA_TOOLS.includes(t));
    } else {
      const wantedChat = rawWanted || prefs.chatModel || memoryZeroPrefs.chatModel || "auto";
      nextModel = (tier ? sanitizeModelId(wantedChat, tier) : wantedChat) || "auto";
    }

    if (persistCidPrefs && cleanCid && !state.isTemporary) {
      const modelToPersist = !tier && rawWanted === "carbon" ? "carbon" : nextModel;
      recordConversationPrefs(cleanCid, { mode: nextMode, model: modelToPersist });
    }

    commit({
      mode: nextMode,
      model: nextModel,
      activeConvSlotTier: cleanConvTier,
      activeConvOriginSlotId: cleanOriginSlotId,
      activeConvOriginQuota: nextOriginQuota,
      activeConvHasAttachments: nextHasAttachments,
      migrateNextSend: sameCid ? state.migrateNextSend : false,
      tools: nextTools,
    });
  }

  function setMigrateNextSend(flag) {
    commit({ migrateNextSend: Boolean(flag) });
  }

  function updateActiveConvOriginQuota(quota) {
    commit({ activeConvOriginQuota: quota || null });
  }

  function setTaskPanelState(patch = {}) {
    const next = { ...state.taskPanelState, ...(patch && typeof patch === "object" ? patch : {}) };
    next.open = Boolean(next.open);
    next.cid = normalizeId(next.cid);
    next.takeoverActive = Boolean(next.takeoverActive);
    next.readOnly = next.readOnly !== false;
    next.connectionState = String(next.connectionState || "idle");
    commit({
      taskPanelState: next,
      activePanel: next.open
        ? PANEL_MODES.TASK
        : state.activePanel === PANEL_MODES.TASK
          ? PANEL_MODES.NONE
          : state.activePanel,
    });
    return { ...next };
  }

  function setModel(modelId) {
    const tier = effectiveTierFromState(state);
    const forceEnabled = String(state.slotStatus?.taskModePolicy ?? "").toLowerCase() === "enabled";
    const cleanModel =
      state.mode === "task"
        ? coerceTaskModel(modelId, tier) ||
          (forceEnabled ? coerceTaskModel(modelId, "plus") : "") ||
          sanitizeModelId(modelId, tier)
        : sanitizeModelId(modelId, tier);
    if (cleanModel) {
      const prefs = readComposerPrefs();
      memoryZeroPrefs = {
        ...memoryZeroPrefs,
        ...(state.mode === "task" ? { taskModel: cleanModel } : { chatModel: cleanModel }),
      };
      writeComposerPrefs({
        ...prefs,
        model: cleanModel,
        ...(state.mode === "task" ? { taskModel: cleanModel } : { chatModel: cleanModel }),
      });
      if (state.cid) {
        recordConversationPrefs(state.cid, { model: cleanModel });
      }
    }
    commit({ model: cleanModel });
  }

  function setModels(models, tier = tierFromSlotStatus(state.slotStatus)) {
    const cleanTier = normalizeAccountTier(tier);
    const nextSlotStatus =
      cleanTier && state.slotStatus
        ? {
            ...state.slotStatus,
            accountTier: cleanTier,
            googleTier: accountTierLabel(cleanTier),
            health: {
              ...(state.slotStatus.health || {}),
              accountTier: cleanTier,
              googleTier: accountTierLabel(cleanTier),
            },
          }
        : state.slotStatus;
    const isSameSlotConv = (() => {
      if (!state.cid || state.isTemporary) return false;
      const activeId = normalizeSlotKey(
        nextSlotStatus?.slotId || nextSlotStatus?.id || state.activeSlotTarget || state.user?.slotId || ""
      );
      const originId = normalizeSlotKey(state.activeConvOriginSlotId || "");
      return !originId || !activeId || originId === activeId;
    })();
    const effectiveTier = effectiveTierFromState({
      ...state,
      slotStatus: nextSlotStatus,
    }) || cleanTier;
    const savedCidPref = state.cid && !state.isTemporary ? getConversationPrefs(state.cid) : null;
    const savedModelCandidate =
      savedCidPref?.model && (!savedCidPref.mode || savedCidPref.mode === state.mode)
        ? savedCidPref.model
        : "";
    let nextModel = state.model;
    if (effectiveTier) {
      if (state.mode === "task") {
        const forceEnabled = String(nextSlotStatus?.taskModePolicy ?? "").toLowerCase() === "enabled";
        const wanted =
          savedModelCandidate === "carbon" && effectiveTier === "ultra"
            ? "carbon"
            : state.model || savedModelCandidate;
        nextModel =
          coerceTaskModel(wanted, effectiveTier) ||
          (forceEnabled ? coerceTaskModel(wanted, "plus") : "") ||
          state.model;
      } else if (savedModelCandidate === "carbon" && effectiveTier === "ultra") {
        nextModel = "carbon";
      } else if (state.model) {
        nextModel = sanitizeModelId(state.model, effectiveTier);
      }
    }
    commit({
      models: Array.isArray(models) ? filterModelsForTier(models, tier) : [],
      ...(nextModel !== state.model ? { model: nextModel } : {}),
      ...(cleanTier && state.slotStatus ? { slotStatus: nextSlotStatus } : {}),
      ...(cleanTier && isSameSlotConv ? { activeConvSlotTier: cleanTier } : {}),
    });
  }

  function setThinkingLevel(level) {
    const clean = normalizeThinkingLevel(level);
    commit({ thinkingLevel: clean });
    const prefs = readComposerPrefs();
    writeComposerPrefs({ ...prefs, thinkingLevel: clean });
  }

  function toggleTool(toolId) {
    const normalized = String(toolId ?? "").trim();
    if (!SUPPORTED_TOOLS.includes(normalized)) {
      throw new RangeError(`Unsupported tool toggle: ${normalized}`);
    }
    const exists = state.tools.includes(normalized);
    // Mutually exclusive: turning a tool on turns every other tool off, so the
    // chip shown here always matches the single tool sent upstream.
    const nextTools = exists ? [] : [normalized];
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
    // Keep only the last requested tool (single-select upstream).
    if (unique.length > 1) unique.splice(0, unique.length - 1);
    commit({ tools: unique });
    return [...unique];
  }

  function setActiveGem(gemId) {
    commit({ activeGemId: gemId ? normalizeId(gemId) : null });
  }

  function registerPanelLifecycleHooks({ onBeforeCloseCanvas } = {}) {
    if (typeof onBeforeCloseCanvas === "function") canvasCloseHooks.add(onBeforeCloseCanvas);
    return () => {
      if (typeof onBeforeCloseCanvas === "function") canvasCloseHooks.delete(onBeforeCloseCanvas);
    };
  }

  function openCanvasPanel(canvasPayload = {}) {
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
  }

  setupSystemThemeListener();
  applyThemeToDocument(state.themeMode, state.resolvedTheme);

  return {
    getState,
    subscribe,
    setUser,
    setSlotSelectionState,
    getClientScopeId,
    getOwnedCids,
    hasOwnedCid,
    recordOwnedCid,
    syncOwnedCids,
    removeOwnedCid,
    removeConversation,
    markRecentlyDeleted,
    clearRecentlyDeleted,
    isRecentlyDeleted,
    setSlotStatus,
    setRelayMeta,
    purgeUserLocalStorage,
    purgeAllUserLocalStorage,
    clearSession,
    setThemeMode,
    syncThemeFromStorage,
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
    applyConversationContext,
    setMigrateNextSend,
    updateActiveConvOriginQuota,
    setTaskPanelState,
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
    destroy,
  };
}

export const appStore = createAppStore();
