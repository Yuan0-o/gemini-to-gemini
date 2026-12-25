/**
 * Responsive collapsible sidebar, cursor-paginated pinned/history conversations, temporary-chat privacy banner, and navigation controller (M12 Frontend-Workspace).
 * - History supports cursor pagination beyond 40 items, deduped pinned/recent sections, and live keyword filtering; pagination failures keep the existing list with a gentle retry bar.
 * - Temporary chats show a persistent privacy banner and never enter history or the draft cache; switching away, closing the banner, or hiding the page destroys the context idempotently without blocking.
 * - Personalization goes straight to saved-info; the admin console is hidden and blocked unless role === "admin".
 * - All drawers, item menus, settings menus, and the rename dialog are hosted by the M07 overlayManager: no duplicate global keyboard listeners, no native dialogs.
 */

import { Icons, geminiSparkleSvg } from "../icons.js";
import { UI_COPY } from "../core/ui-copy.js";
import { accountTierLabel, normalizeAccountTier } from "../core/model-tier.js";
import { createSlotPicker, slotStatusMeta } from "./slot-picker.js";
import { THEME_OPTIONS } from "../core/theme-options.js";
import {
  THEME_MODES,
  WORKSPACE_VIEWS,
  appStore as defaultAppStore,
} from "../core/app-store.js";
import {
  draftStore as defaultDraftStore,
  isTemporaryChatId,
} from "../core/draft-store.js";
import {
  OVERLAY_TYPES,
  overlayManager as defaultOverlayManager,
} from "../core/overlay-manager.js";
import {
  apiClient as defaultApiClient,
  translateError,
} from "../core/api-client.js";

export const SIDEBAR_DRAWER_OVERLAY_ID = "gem-sidebar-mobile-drawer";
export const SIDEBAR_ITEM_MENU_OVERLAY_ID = "gem-sidebar-conv-menu";
export const SIDEBAR_SETTINGS_MENU_OVERLAY_ID = "gem-sidebar-settings-menu";
export const SIDEBAR_RENAME_MODAL_OVERLAY_ID = "gem-sidebar-rename-modal";
export const SIDEBAR_SLOT_MODAL_OVERLAY_ID = "gem-sidebar-slot-modal";
export const SIDEBAR_DEFAULT_PAGE_LIMIT = 40;
export const SIDEBAR_SEARCH_DEBOUNCE_MS = 220;
export const SIDEBAR_RECENT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
export const SIDEBAR_SECTIONS_STORAGE_KEY = "gem_ui_sidebar_sections_v1";
export const DEFAULT_SIDEBAR_SECTION_COLLAPSED = Object.freeze({
  recent: false,
  earlier: true,
});

let sidebarInstanceUid = 0;

export const SIDEBAR_NAV_ITEMS = Object.freeze([
  Object.freeze({
    key: "admin",
    targetView: "admin",
    label: UI_COPY.nav.adminConsole,
    icon: "shield",
    adminOnly: true,
  }),
]);

export const SIDEBAR_THEME_OPTIONS = THEME_OPTIONS;

function normalizeText(value) {
  return String(value ?? "").trim();
}

function setIconHtml(el, svg) {
  if (el && "innerHTML" in el) {
    el.innerHTML = String(svg || "");
  }
}

function cloneList(list) {
  return Array.isArray(list) ? list.map((item) => ({ ...item })) : [];
}

function normalizeConversationItem(raw, pinnedFallback = false) {
  if (!raw || typeof raw !== "object") return null;
  const cid = normalizeText(raw.cid ?? raw.id);
  if (!cid) return null;
  if (
    raw.isTemp === true ||
    raw.isTemporary === true ||
    raw.temporary === true ||
    isTemporaryChatId(cid)
  ) {
    return null;
  }
  const title = normalizeText(raw.title ?? raw.name) || "Untitled chat";
  return {
    ...raw,
    cid,
    title,
    pinned: raw.pinned !== undefined ? Boolean(raw.pinned) : Boolean(pinnedFallback),
  };
}

function matchesConversationQuery(item, needle) {
  if (!needle) return true;
  // Server full-text search already matched the body; re-filtering by
  // title/snippet here silently dropped every body-text hit.
  if (item.matchedQuery) return true;
  const hay = [
    item.title,
    item.snippet,
    item.preview,
    item.cid,
  ]
    .filter((v) => typeof v === "string" && v.length > 0)
    .join(" ")
    .toLowerCase();
  return hay.includes(needle);
}

export function isAdminRole(userOrRole) {
  if (userOrRole === "admin") return true;
  if (userOrRole && typeof userOrRole === "object") {
    return userOrRole.role === "admin";
  }
  return false;
}

export function resolveNavTargetView(navKeyOrView) {
  const key = normalizeText(navKeyOrView).toLowerCase();
  if (!key) return "chat";
  if (key === "personalization") return "saved-info";
  const navMatch = SIDEBAR_NAV_ITEMS.find((item) => item.key === key);
  if (navMatch) return navMatch.targetView;
  if (WORKSPACE_VIEWS.includes(key)) return key;
  return "chat";
}

export function getVisibleNavItems(userOrRole) {
  const admin = isAdminRole(userOrRole);
  return Object.freeze(
    SIDEBAR_NAV_ITEMS.filter((item) => !item.adminOnly || admin),
  );
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    if (raw >= 1e9 && raw < 1e12) return Math.trunc(raw * 1000);
    return Math.trunc(raw);
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return 0;
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0) return 0;
      if (n >= 1e9 && n < 1e12) return Math.trunc(n * 1000);
      return Math.trunc(n);
    }
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return 0;
}

export function resolveConversationTimestampMs(item) {
  if (!item || typeof item !== "object") return 0;
  const candidates = [
    item.lastMessageAt,
    item.last_message_at,
    item.updatedAt,
    item.updated_at,
    item.createdAt,
    item.created_at,
  ];
  for (const cand of candidates) {
    const ts = parseTimestampMs(cand);
    if (ts > 0) return ts;
  }
  return 0;
}

function isTaskConversationItem(it) {
  if (!it || typeof it !== "object") return false;
  if (String(it.mode || "").trim().toLowerCase() === "task") return true;
  if (it.hasTask === true) return true;
  if (typeof it.url === "string" && /\/agent\//i.test(it.url)) return true;
  return false;
}

/**
 * Compute cycle-free monotonic chronological sort keys (`_sortTs`, `_sortSubGroup`)
 * across Chat threads (which carry per-slot `upstreamRank` from MaZiqc), Task threads
 * (`/agent/<cid>`, never listed by MaZiqc), unassigned upstream chats (`updatedAt: 0`),
 * and multi-slot account history. Mirrors server `prepareConversationsForChronologicalSort`.
 */
export function prepareConversationsForChronologicalSort(items) {
  if (!Array.isArray(items) || items.length === 0) return items;
  const rankOf = (it) =>
    it?.upstreamRank === null || it?.upstreamRank === undefined || it?.upstreamRank === ""
      ? null
      : Number.isFinite(Number(it.upstreamRank))
        ? Number(it.upstreamRank)
        : null;

  const nonEmptySlots = new Set();
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const rawKey = String(it.originSlotId || it.slotId || "").trim();
    if (rawKey) nonEmptySlots.add(rawKey);
  }
  const singleSlotFallback = nonEmptySlots.size === 1 ? Array.from(nonEmptySlots)[0] : "__default__";

  const bySlot = new Map();
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const key = String(it.originSlotId || it.slotId || "").trim() || singleSlotFallback;
    if (!bySlot.has(key)) bySlot.set(key, []);
    bySlot.get(key).push(it);
  }

  for (const slotItems of bySlot.values()) {
    const ranked = [];
    const syncedOutUnranked = [];
    const chronological = [];

    for (const it of slotItems) {
      const updatedAt = resolveConversationTimestampMs(it);
      const syncedAt = Number(it.upstreamRankSyncedAt) || 0;
      const isTask = isTaskConversationItem(it);
      const rank = rankOf(it);
      const isPostSyncSend = updatedAt > 0 && updatedAt > syncedAt;

      if (isTask || isPostSyncSend) {
        chronological.push({ it, updatedAt, isPostSyncSend, isTask });
      } else if (rank !== null) {
        ranked.push({ it, rank, updatedAt });
      } else if (syncedAt > 0) {
        syncedOutUnranked.push({ it, updatedAt });
      } else {
        chronological.push({ it, updatedAt, isPostSyncSend: false, isTask: false });
      }
    }

    ranked.sort((a, b) => a.rank - b.rank);
    const n = ranked.length;
    const suffixMax = new Array(n).fill(0);
    for (let k = n - 1; k >= 0; k -= 1) {
      const raw = ranked[k].updatedAt;
      suffixMax[k] = k === n - 1 ? raw : Math.max(raw, suffixMax[k + 1]);
    }

    let prevEff = null;
    for (let k = 0; k < n; k += 1) {
      const raw = ranked[k].updatedAt;
      const cand = raw > 0 ? raw : suffixMax[k];
      const eff = prevEff !== null ? Math.min(cand, prevEff) : cand;
      prevEff = eff;
      ranked[k].it._sortTs = eff;
      ranked[k].it._sortSubGroup = 1;
    }
    const lastRankedEff = prevEff;

    for (const entry of syncedOutUnranked) {
      const raw = entry.updatedAt;
      entry.it._sortTs = lastRankedEff !== null ? Math.min(raw, lastRankedEff) : raw;
      entry.it._sortSubGroup = 2;
    }

    for (const entry of chronological) {
      entry.it._sortTs = entry.updatedAt;
      entry.it._sortSubGroup = entry.isTask ? 1 : (entry.isPostSyncSend ? 0 : 1);
    }
  }

  return items;
}

/**
 * Sidebar chronological order (mirrors the server comparator): when prepared via
 * `prepareConversationsForChronologicalSort`, compares monotonic `_sortTs` first
 * for cycle-free interleaving across Chat, Task, and all slots. Standalone calls
 * keep full compatibility with direct unit tests.
 */
export function compareConversationOrder(a, b) {
  const rankOf = (it) =>
    it?.upstreamRank === null || it?.upstreamRank === undefined || it?.upstreamRank === ""
      ? null
      : Number.isFinite(Number(it.upstreamRank))
        ? Number(it.upstreamRank)
        : null;
  const aUpdated = Number(a?.updatedAt) || 0;
  const bUpdated = Number(b?.updatedAt) || 0;

  if (Number.isFinite(a?._sortTs) && Number.isFinite(b?._sortTs)) {
    if (a._sortTs !== b._sortTs && (a._sortTs > 0 || b._sortTs > 0)) {
      return b._sortTs - a._sortTs;
    }
    const sa = Number.isFinite(a._sortSubGroup) ? a._sortSubGroup : 1;
    const sb = Number.isFinite(b._sortSubGroup) ? b._sortSubGroup : 1;
    if (sa !== sb) return sa - sb;
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== null && rb !== null && ra !== rb) return ra - rb;
    if (ra !== null && rb === null) return -1;
    if (ra === null && rb !== null) return 1;
    if (aUpdated !== bUpdated) return bUpdated - aUpdated;
    return String(a?.cid || "").localeCompare(String(b?.cid || ""));
  }

  const aIsTask = isTaskConversationItem(a);
  const bIsTask = isTaskConversationItem(b);
  if ((aIsTask || bIsTask) && aUpdated > 0 && bUpdated > 0) {
    if (aUpdated !== bUpdated) return bUpdated - aUpdated;
  }
  const aOrigin = String(a?.originSlotId || a?.slotId || "");
  const bOrigin = String(b?.originSlotId || b?.slotId || "");
  if (aOrigin && bOrigin && aOrigin !== bOrigin && aUpdated && bUpdated) {
    return bUpdated - aUpdated;
  }
  const groupOf = (it) => {
    const updatedAt = Number(it?.updatedAt) || 0;
    const syncedAt = Number(it?.upstreamRankSyncedAt) || 0;
    if (updatedAt > 0 && updatedAt > syncedAt) return 0;
    return rankOf(it) !== null ? 1 : 2;
  };
  const ga = groupOf(a);
  const gb = groupOf(b);
  if (ga !== gb) return ga - gb;
  if (ga === 1) {
    const rankDiff = rankOf(a) - rankOf(b);
    if (rankDiff !== 0) return rankDiff;
  }
  return bUpdated - aUpdated;
}

export function partitionConversations(
  pinnedItems = [],
  recentItems = [],
  { query = "", now = Date.now() } = {},
) {
  const needle = normalizeText(query).toLowerCase();
  const pinned = [];
  const unpinned = [];
  const seenCids = new Set();

  if (Array.isArray(pinnedItems)) {
    for (const raw of pinnedItems) {
      const item = normalizeConversationItem(raw, true);
      if (!item || seenCids.has(item.cid)) continue;
      seenCids.add(item.cid);
      if (matchesConversationQuery(item, needle)) {
        pinned.push({ ...item, pinned: true });
      }
    }
  }

  if (Array.isArray(recentItems)) {
    for (const raw of recentItems) {
      const item = normalizeConversationItem(raw, false);
      if (!item || seenCids.has(item.cid)) continue;
      seenCids.add(item.cid);
      if (item.pinned) {
        if (matchesConversationQuery(item, needle)) {
          pinned.push({ ...item, pinned: true });
        }
      } else if (matchesConversationQuery(item, needle)) {
        unpinned.push({ ...item, pinned: false });
      }
    }
  }

  prepareConversationsForChronologicalSort(pinned);
  prepareConversationsForChronologicalSort(unpinned);
  pinned.sort(compareConversationOrder);
  unpinned.sort(compareConversationOrder);

  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cutoffMs = nowMs - SIDEBAR_RECENT_WINDOW_MS;
  const recent = [];
  const earlier = [];
  let seenEarlier = false;

  for (const item of unpinned) {
    const isActivePending =
      item.isPending === true ||
      item.isGenerating === true ||
      String(item.cid || "").startsWith("__pending__");
    if (isActivePending) {
      recent.push(item);
      continue;
    }
    const effectiveTs =
      Number(item._sortTs) > 0
        ? Number(item._sortTs)
        : resolveConversationTimestampMs(item);
    if (effectiveTs > 0) {
      if (effectiveTs >= cutoffMs) {
        recent.push(item);
      } else {
        seenEarlier = true;
        earlier.push(item);
      }
    } else if (seenEarlier) {
      earlier.push(item);
    } else {
      recent.push(item);
    }
  }

  for (const it of pinned) {
    delete it._sortTs;
    delete it._sortSubGroup;
  }
  for (const it of unpinned) {
    delete it._sortTs;
    delete it._sortSubGroup;
  }
  return {
    pinned,
    recent,
    earlier,
    unpinned,
    total: pinned.length + unpinned.length,
  };
}

export function generateTempChatId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `temp_${globalThis.crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `temp_${Date.now().toString(36)}_${rand}`;
}

export function createSidebar(options = {}) {
  const {
    container: initialContainer = null,
    bannerContainer: initialBannerContainer = null,
    store = defaultAppStore,
    drafts = defaultDraftStore,
    overlays = defaultOverlayManager,
    api = defaultApiClient,
    doc = globalThis.document ?? null,
    win = globalThis.window ?? null,
    storage: explicitStorage,
    nowFn = () => Date.now(),
    pageLimit = SIDEBAR_DEFAULT_PAGE_LIMIT,
    searchDebounceMs = SIDEBAR_SEARCH_DEBOUNCE_MS,
    autoLoad = true,
    onSelectConversation = null,
    onNewChat = null,
    onNavigateView = null,
    onBeforeLeaveConversation = null,
    onTempChatDisposed = null,
    onPendingCidResolved = null,
    onConversationDeleted = null,
    onSwitchSlot = null,
    onLogout = null,
    onStateChange = null,
  } = options || {};

  const resolvedLimit =
    Number.isFinite(Number(pageLimit)) && Number(pageLimit) > 0
      ? Math.floor(Number(pageLimit))
      : SIDEBAR_DEFAULT_PAGE_LIMIT;
  const resolvedDebounce =
    Number.isFinite(Number(searchDebounceMs)) && Number(searchDebounceMs) >= 0
      ? Math.floor(Number(searchDebounceMs))
      : SIDEBAR_SEARCH_DEBOUNCE_MS;

  let containerEl = initialContainer || null;
  let bannerHostEl = initialBannerContainer || null;
  let destroyed = false;
  let mounted = false;

  let listRequestSeq = 0;
  let paginationSeq = 0;
  let selectSeq = 0;
  let inFlightPagination = false;
  let searchTimer = null;
  let pendingSearchResolve = null;
  let paginationError = null;
  let listError = null;
  let lastFailedMode = ""; // "initial" | "more"
  let loadingMore = false;

  const pendingItemIds = new Set();
  const disposedTempIds = new Set();
  // Recently-deleted guard (store-owned when available, local fallback):
  // stale list/pagination/resolvedJobs responses must not resurrect ghosts.
  const localRecentlyDeleted = new Map();
  const cleanCidKey = (cid) => normalizeText(cid).replace(/^c_/, "");
  function markRecentlyDeleted(cid) {
    const clean = cleanCidKey(cid);
    if (!clean) return;
    localRecentlyDeleted.set(clean, Date.now());
    store.markRecentlyDeleted?.(clean);
  }
  function clearRecentlyDeleted(cid) {
    const clean = cleanCidKey(cid);
    localRecentlyDeleted.delete(clean);
    store.clearRecentlyDeleted?.(clean);
  }
  function isRecentlyDeleted(cid) {
    const clean = cleanCidKey(cid);
    if (!clean) return false;
    if (store.isRecentlyDeleted?.(clean)) return true;
    const at = localRecentlyDeleted.get(clean);
    if (!at) return false;
    if (Date.now() - at > 60_000) { localRecentlyDeleted.delete(clean); return false; }
    return true;
  }
  function evictConversation(cid, { markDeleted = true } = {}) {
    const clean = cleanCidKey(cid);
    if (!clean) return false;
    if (markDeleted) markRecentlyDeleted(clean);
    listRequestSeq += 1;
    paginationSeq += 1;
    inFlightPagination = false;
    loadingMore = false;
    if (typeof store.removeConversation === "function") {
      store.removeConversation(clean, { markDeleted: false });
    } else {
      const st = store.getState();
      store.setConversations({
        items: cloneList(st.conversations).filter((c) => cleanCidKey(c.cid) !== clean),
        pinnedItems: cloneList(st.pinnedConversations).filter((c) => cleanCidKey(c.cid) !== clean),
        append: false,
      });
      store.removeOwnedCid?.(clean);
    }
    render();
    emitStateChange();
    return true;
  }

  let activeTempId = "";
  let prevStoreTempId = "";
  let prevStoreIsTemporary = false;

  let openMenuCid = "";
  let renameTargetCid = "";
  let settingsMenuOpen = false;
  let lastSettingsAnchorEl = null;
  let logoutInFlight = false;

  let rootEl = null;
  let scrimEl = null;
  let searchInputEl = null;
  let scrollAreaEl = null;
  let inlineBannerHostEl = null;
  let activePopoverEl = null;
  let activeSettingsPopoverEl = null;
  let activeRenameBackdropEl = null;
  let activeSlotModalBackdropEl = null;
  let activeSlotModalPicker = null;
  let activeSlotQuotaStream = null;
  let unsubscribeStore = null;
  let lastSidebarStoreSig = "";
  let lastSidebarStructureSig = "";
  let pagehideBound = false;
  let resizeBound = false;
  let storageBound = false;
  let searchExpanded = false;
  let moreExpanded = false;

  const instanceId = ++sidebarInstanceUid;
  const sectionStorage =
    explicitStorage !== undefined
      ? explicitStorage
      : win && win.localStorage
        ? win.localStorage
        : options?.win === undefined
          ? (globalThis.localStorage ?? null)
          : null;

  function readPersistedSectionCollapsed(stStore) {
    const fallback = {
      recent: DEFAULT_SIDEBAR_SECTION_COLLAPSED.recent,
      earlier: DEFAULT_SIDEBAR_SECTION_COLLAPSED.earlier,
    };
    if (!stStore || typeof stStore.getItem !== "function") return fallback;
    try {
      const raw = stStore.getItem(SIDEBAR_SECTIONS_STORAGE_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(String(raw));
      if (!parsed || typeof parsed !== "object") return fallback;
      return {
        recent: typeof parsed.recentCollapsed === "boolean" ? parsed.recentCollapsed : fallback.recent,
        earlier: typeof parsed.earlierCollapsed === "boolean" ? parsed.earlierCollapsed : fallback.earlier,
      };
    } catch {
      return fallback;
    }
  }

  function writePersistedSectionCollapsed(stStore, next) {
    if (!stStore || typeof stStore.setItem !== "function") return;
    try {
      stStore.setItem(
        SIDEBAR_SECTIONS_STORAGE_KEY,
        JSON.stringify({
          v: 1,
          recentCollapsed: Boolean(next?.recent),
          earlierCollapsed: Boolean(next?.earlier),
        }),
      );
    } catch {
      // Ignore storage quota/privacy-mode errors
    }
  }

  let sectionCollapsed = readPersistedSectionCollapsed(sectionStorage);
  let lastWasSearching = Boolean(normalizeText(store.getState().conversationsQuery));
  let searchCollapseOverrides = { recent: null, earlier: null };

  function isSearchActive(st) {
    return Boolean(normalizeText(st?.conversationsQuery));
  }

  function syncSearchOverrideLifecycle(searching) {
    const nextSearching = Boolean(searching);
    if (nextSearching !== lastWasSearching) {
      searchCollapseOverrides = { recent: null, earlier: null };
      lastWasSearching = nextSearching;
    }
  }

  function isSectionEffectiveCollapsed(sectionKey, st) {
    const searching = isSearchActive(st);
    syncSearchOverrideLifecycle(searching);
    if (searching) {
      return searchCollapseOverrides[sectionKey] !== null
        ? Boolean(searchCollapseOverrides[sectionKey])
        : false;
    }
    return Boolean(sectionCollapsed[sectionKey]);
  }

  function toggleSectionCollapsed(sectionKey) {
    if (sectionKey !== "recent" && sectionKey !== "earlier") return false;
    const st = store.getState();
    const searching = isSearchActive(st);
    syncSearchOverrideLifecycle(searching);
    const nextCollapsed = !isSectionEffectiveCollapsed(sectionKey, st);
    if (searching) {
      searchCollapseOverrides[sectionKey] = nextCollapsed;
    } else {
      sectionCollapsed = {
        ...sectionCollapsed,
        [sectionKey]: nextCollapsed,
      };
      writePersistedSectionCollapsed(sectionStorage, sectionCollapsed);
    }
    render();
    emitStateChange();
    return nextCollapsed;
  }

  function handleWindowStorage(ev) {
    if (destroyed) return;
    if (ev && ev.key && ev.key !== SIDEBAR_SECTIONS_STORAGE_KEY) return;
    sectionCollapsed = readPersistedSectionCollapsed(sectionStorage);
    render();
    emitStateChange();
  }

  function computeSidebarStructureSignature(st) {
    if (!st || typeof st !== "object") return "";
    const u = st.user && typeof st.user === "object"
      ? `${st.user.id || ""}|${st.user.username || ""}|${st.user.role || ""}|${st.user.displayName || ""}|${st.user.avatarUrl || ""}|${st.user.tier || ""}`
      : "";
    const slot = st.slotStatus && typeof st.slotStatus === "object"
      ? `${st.slotStatus.googleDisplayName || ""}|${st.slotStatus.accountTier || ""}|${st.slotStatus.googleTier || ""}|${st.slotStatus.health?.googleTier || ""}|${st.slotStatus.googleAvatarStreamUrl || ""}`
      : "||||";
    const packList = (arr) =>
      Array.isArray(arr)
        ? arr
            .map(
              (c) =>
                `${c?.cid || ""}:${c?.title || ""}:${c?.pinned ? 1 : 0}:${c?.isGenerating ? 1 : 0}:${c?.pendingConfirmation ? 1 : 0}:${c?.hasTask ? 1 : 0}:${c?.activeRequestId || ""}:${Number(c?.updatedAt) || 0}:${c?.upstreamRank ?? ""}`,
            )
            .join(",")
        : "";
    const hasAnyConversations =
      (Array.isArray(st.pinnedConversations) && st.pinnedConversations.length > 0) ||
      (Array.isArray(st.conversations) && st.conversations.length > 0);
    return [
      st.isTemporary ? 1 : 0,
      st.tempId || "",
      st.sidebarCollapsed ? 1 : 0,
      st.mobileDrawerOpen ? 1 : 0,
      st.themeMode || "",
      st.resolvedTheme || "",
      st.conversationsQuery || "",
      hasAnyConversations ? 0 : st.conversationsLoading ? 1 : 0,
      st.conversationsHasMore ? 1 : 0,
      isSectionEffectiveCollapsed("recent", st) ? 1 : 0,
      isSectionEffectiveCollapsed("earlier", st) ? 1 : 0,
      u,
      slot,
      packList(st.pinnedConversations),
      packList(st.conversations),
    ].join("||");
  }

  function computeSidebarStoreSignature(st) {
    if (!st || typeof st !== "object") return "";
    return `${st.view || ""}||${st.cid || ""}||${computeSidebarStructureSignature(st)}`;
  }

  function syncActiveHighlightsInPlace(state) {
    if (!rootEl || !rootEl.children || rootEl.children.length === 0 || typeof rootEl.querySelectorAll !== "function") {
      return false;
    }
    const isNewChatActive = state.view === "chat" && !state.cid && !state.isTemporary;
    const newChatEl = rootEl.querySelector?.('[data-sidebar-action="new-chat"]');
    if (newChatEl) {
      newChatEl.className = isNewChatActive ? "gem-ws-new-chat-btn is-active" : "gem-ws-new-chat-btn";
    }
    const tempChatEl = rootEl.querySelector?.('[data-sidebar-action="temp-chat"]');
    if (tempChatEl) {
      tempChatEl.className = state.isTemporary ? "gem-ws-temp-chat-btn is-active" : "gem-ws-temp-chat-btn";
    }
    const navButtons = rootEl.querySelectorAll(".gem-ws-nav-item");
    for (const btn of navButtons) {
      const targetView = btn.getAttribute?.("data-target-view") || "";
      const active = Boolean(targetView && state.view === targetView);
      btn.className = active ? "gem-ws-nav-item is-active" : "gem-ws-nav-item";
    }
    const convRows = rootEl.querySelectorAll(".gem-ws-conv-item");
    for (const row of convRows) {
      const rowCid = row.getAttribute?.("data-cid") || "";
      const active = !state.isTemporary && state.view === "chat" && Boolean(rowCid && rowCid === state.cid);
      row.className = active ? "gem-ws-conv-item is-active" : "gem-ws-conv-item";
    }
    const partitioned = partitionConversations(
      state.pinnedConversations,
      state.conversations,
      { query: state.conversationsQuery, now: nowFn() },
    );
    const activeChatCid = !state.isTemporary && state.view === "chat" && state.cid ? state.cid : "";
    for (const sectionKey of ["recent", "earlier"]) {
      const toggleBtn = rootEl.querySelector?.(`[data-section-toggle="${sectionKey}"]`);
      if (!toggleBtn) continue;
      const isCollapsed = isSectionEffectiveCollapsed(sectionKey, state);
      const hasActiveInside = Boolean(
        isCollapsed &&
          activeChatCid &&
          partitioned[sectionKey].some((it) => it.cid === activeChatCid),
      );
      toggleBtn.className = hasActiveInside
        ? "gem-ws-section-toggle has-active-conv"
        : "gem-ws-section-toggle";
      toggleBtn.setAttribute("data-has-active", hasActiveInside ? "true" : "false");
      if (hasActiveInside) {
        toggleBtn.setAttribute("title", "Contains current chat");
      } else {
        toggleBtn.removeAttribute?.("title");
      }
      const activeDot = toggleBtn.querySelector?.(".gem-ws-section-active-dot");
      if (activeDot) {
        activeDot.hidden = !hasActiveInside;
      }
      const srNote = toggleBtn.querySelector?.(".gem-ws-sr-only");
      if (srNote) {
        srNote.textContent = hasActiveInside ? " (contains current chat)" : "";
      }
    }
    return true;
  }

  function getRole() {
    return isAdminRole(store.getState().user) ? "admin" : "user";
  }

  function translateSidebarError(err, context = "") {
    return translateError(err, { role: getRole(), context });
  }

  function emitStateChange() {
    if (typeof onStateChange === "function" && !destroyed) {
      try {
        onStateChange(getState());
      } catch {
        // State-listener callback errors must not affect the main flow
      }
    }
  }

  function syncActiveTempFromStore(state) {
    const isTemp = Boolean(state?.isTemporary);
    const nextTempId = isTemp ? normalizeText(state?.tempId || state?.cid) : "";
    if (isTemp && nextTempId) {
      activeTempId = nextTempId;
      disposedTempIds.delete(nextTempId);
      drafts?.markTemporary?.(nextTempId);
    }
    prevStoreIsTemporary = isTemp;
    prevStoreTempId = nextTempId;
  }

  async function disposeActiveTempChat({
    tempId = "",
    reason = "leave",
    useBeacon = false,
  } = {}) {
    const state = store.getState();
    const candidate = normalizeText(
      tempId || activeTempId || (state.isTemporary ? state.tempId || state.cid : ""),
    );
    if (!candidate) {
      return { ok: true, disposed: true, tempId: "" };
    }

    drafts?.clearTemporaryDraft?.(candidate);

    if (disposedTempIds.has(candidate)) {
      if (activeTempId === candidate) activeTempId = "";
      return { ok: true, disposed: true, tempId: candidate };
    }

    disposedTempIds.add(candidate);
    if (activeTempId === candidate) {
      activeTempId = "";
    }

    try {
      await api.disposeTempChat(candidate, { useBeacon: Boolean(useBeacon) });
    } catch {
      // Non-blocking destroy: network hiccups fall back silently and never block switching away or closing
    }

    try {
      onTempChatDisposed?.({
        tempId: candidate,
        reason,
        useBeacon: Boolean(useBeacon),
      });
    } catch {
      // Ignore callback errors
    }

    emitStateChange();
    return { ok: true, disposed: true, tempId: candidate };
  }

  function notifyBeforeLeave(reason) {
    const state = store.getState();
    if (!state.isTemporary && state.view === "chat") {
      try {
        onBeforeLeaveConversation?.({
          cid: state.cid,
          isTemporary: false,
          tempId: null,
          reason,
        });
      } catch {
        // Draft hook errors must never block navigation
      }
    }
  }

  function clearSearchTimer(resolvePending = true) {
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (resolvePending && pendingSearchResolve) {
      const resolve = pendingSearchResolve;
      pendingSearchResolve = null;
      resolve({ ok: false, superseded: true });
    }
  }

  function closeConversationMenu() {
    openMenuCid = "";
    if (activePopoverEl) {
      activePopoverEl.remove?.();
      activePopoverEl = null;
    }
    if (overlays?.has?.(SIDEBAR_ITEM_MENU_OVERLAY_ID)) {
      overlays.unregister(SIDEBAR_ITEM_MENU_OVERLAY_ID);
    }
  }

  function closeSettingsMenu() {
    settingsMenuOpen = false;
    if (activeSettingsPopoverEl) {
      activeSettingsPopoverEl.remove?.();
      activeSettingsPopoverEl = null;
    }
    if (overlays?.has?.(SIDEBAR_SETTINGS_MENU_OVERLAY_ID)) {
      overlays.unregister(SIDEBAR_SETTINGS_MENU_OVERLAY_ID);
    }
  }

  function closeRenameModal() {
    renameTargetCid = "";
    if (activeRenameBackdropEl) {
      activeRenameBackdropEl.remove?.();
      activeRenameBackdropEl = null;
    }
    if (overlays?.has?.(SIDEBAR_RENAME_MODAL_OVERLAY_ID)) {
      overlays.unregister(SIDEBAR_RENAME_MODAL_OVERLAY_ID);
    }
  }

  function closeSlotSwitchModal() {
    if (activeSlotQuotaStream) {
      activeSlotQuotaStream.abort?.();
      activeSlotQuotaStream = null;
    }
    if (activeSlotModalPicker) {
      activeSlotModalPicker.destroy?.();
      activeSlotModalPicker = null;
    }
    if (activeSlotModalBackdropEl) {
      activeSlotModalBackdropEl.remove?.();
      activeSlotModalBackdropEl = null;
    }
    if (overlays?.has?.(SIDEBAR_SLOT_MODAL_OVERLAY_ID)) {
      overlays.unregister(SIDEBAR_SLOT_MODAL_OVERLAY_ID);
    }
  }

  function closeMobileDrawerInternal() {
    if (overlays?.has?.(SIDEBAR_DRAWER_OVERLAY_ID)) {
      overlays.unregister(SIDEBAR_DRAWER_OVERLAY_ID);
    }
    if (store.getState().mobileDrawerOpen) {
      store.setMobileDrawerOpen(false);
    }
  }

  function setMobileDrawerOpen(open) {
    const next = Boolean(open);
    const changed = Boolean(store.getState().mobileDrawerOpen) !== next;
    store.setMobileDrawerOpen(next);
    if (!unsubscribeStore || !changed) {
      render();
    }
    if (next) {
      overlays?.register?.({
        id: SIDEBAR_DRAWER_OVERLAY_ID,
        type: OVERLAY_TYPES.DRAWER,
        closeOnEsc: true,
        closeOnBackdrop: true,
        backdropEl: scrimEl,
        onClose: () => {
          if (store.getState().mobileDrawerOpen) {
            store.setMobileDrawerOpen(false);
          }
          if (!unsubscribeStore) {
            render();
          }
        },
      });
    } else if (overlays?.has?.(SIDEBAR_DRAWER_OVERLAY_ID)) {
      overlays.unregister(SIDEBAR_DRAWER_OVERLAY_ID);
    }
    emitStateChange();
  }

  function toggleCollapse(nextCollapsed) {
    const current = Boolean(store.getState().sidebarCollapsed);
    const target = nextCollapsed !== undefined ? Boolean(nextCollapsed) : !current;
    store.setSidebarCollapsed(target);
    render();
    emitStateChange();
    return target;
  }

  async function loadConversations({ force = false, query, silent = false } = {}) {
    if (destroyed) {
      return { ok: false, items: [], pinnedItems: [], hasMore: false, nextCursor: null };
    }
    const state = store.getState();
    const resolvedQuery = query !== undefined ? String(query ?? "") : String(state.conversationsQuery ?? "");
    if (query !== undefined && resolvedQuery !== state.conversationsQuery) {
      store.setConversationsQuery(resolvedQuery);
    }

    const hadItems =
      (Array.isArray(state.conversations) && state.conversations.length > 0) ||
      (Array.isArray(state.pinnedConversations) && state.pinnedConversations.length > 0);
    const shouldShowLoading = !silent && (!hadItems || query !== undefined);

    const seq = ++listRequestSeq;
    paginationSeq += 1;
    inFlightPagination = false;
    loadingMore = false;
    listError = null;
    paginationError = null;
    if (shouldShowLoading) {
      store.setConversationsLoading(true, null);
      if (!unsubscribeStore) {
        render();
      }
    }

    try {
      const res = await api.listConversations({
        cursor: "",
        limit: resolvedLimit,
        q: resolvedQuery,
        ...(force ? { force: true } : {}),
      });
      if (destroyed || seq !== listRequestSeq) {
        return { ok: false, stale: true, items: [], pinnedItems: [], hasMore: false, nextCursor: null };
      }

      if (Array.isArray(res?.ownedCids)) {
        store.syncOwnedCids?.(res.ownedCids);
      }

      const rawPinned = (Array.isArray(res?.pinnedItems) ? [...res.pinnedItems] : [])
        .filter((it) => !isRecentlyDeleted(it?.cid || it?.id));
      const rawItems = (Array.isArray(res?.items)
        ? [...res.items]
        : Array.isArray(res?.conversations)
          ? [...res.conversations]
          : []).filter((it) => !isRecentlyDeleted(it?.cid || it?.id));
      const resolvedJobs = Array.isArray(res?.resolvedJobs) ? res.resolvedJobs : [];

      if (!resolvedQuery) {
        const resolvedByReqId = new Map();
        const serverCidSet = new Set(
          [...rawPinned, ...rawItems].map((it) => normalizeText(it?.cid || it?.id)).filter(Boolean),
        );
        const pendingReqIds = new Set(
          (Array.isArray(store.getState().conversations) ? store.getState().conversations : [])
            .map((c) => normalizeText(c?.cid))
            .filter((c) => c.startsWith("__pending__"))
            .map((c) => c.slice("__pending__".length).trim())
            .filter(Boolean)
        );
        for (const rj of resolvedJobs) {
          const reqId = normalizeText(rj?.requestId);
          const realCid = normalizeText(rj?.cid);
          if (!reqId || !realCid || isRecentlyDeleted(realCid)) continue;
          resolvedByReqId.set(reqId, rj);
          // Only inject generating jobs (or ones replacing a local pending
          // row): arbitrary done jobs from the server ring buffer must not
          // re-insert chats the list no longer contains.
          const mayInject = Boolean(rj.isGenerating) || pendingReqIds.has(reqId);
          if (mayInject && !serverCidSet.has(realCid)) {
            serverCidSet.add(realCid);
            rawItems.unshift({
              cid: realCid,
              id: realCid,
              title: normalizeText(rj.title) || "New chat",
              pinned: false,
              updatedAt: Date.now(),
              isTemp: false,
              isGenerating: Boolean(rj.isGenerating),
              activeRequestId: rj.isGenerating ? reqId : "",
              mode: rj.mode || "chat",
              model: rj.model || "",
            });
          }
        }

        // Reconcile local optimistic __pending__<reqId> items against resolvedJobs & server items
        const curItems = Array.isArray(store.getState().conversations) ? store.getState().conversations : [];
        const now = Date.now();
        for (const localItem of curItems) {
          const lCid = normalizeText(localItem?.cid);
          if (!lCid.startsWith("__pending__")) continue;
          const reqId = lCid.slice("__pending__".length).trim() || normalizeText(localItem?.activeRequestId);
          if (reqId && resolvedByReqId.has(reqId)) {
            const jobInfo = resolvedByReqId.get(reqId);
            if (typeof onPendingCidResolved === "function") {
              try {
                onPendingCidResolved({ requestId: reqId, cid: normalizeText(jobInfo.cid), job: jobInfo });
              } catch {}
            }
            continue;
          }
          // If server did not return this pending item yet (e.g. POST /chat/stream just left client <15s ago), preserve it briefly
          const alreadyInServer = rawItems.some(
            (it) => normalizeText(it?.cid) === lCid || (reqId && normalizeText(it?.activeRequestId) === reqId),
          );
          const ageMs = now - Number(localItem?.updatedAt || 0);
          if (!alreadyInServer && localItem?.isGenerating && ageMs >= 0 && ageMs < 15_000) {
            rawItems.unshift(localItem);
          }
        }
      }

      const partitioned = partitionConversations(rawPinned, rawItems, { query: "", now: nowFn() });
      const nextCursor = res?.nextCursor ? String(res.nextCursor) : null;
      const hasMore = Boolean(res?.hasMore && nextCursor);

      store.setConversations({
        items: partitioned.unpinned,
        pinnedItems: partitioned.pinned,
        nextCursor,
        hasMore,
        append: false,
      });
      if (store.getState().conversationsLoading || store.getState().conversationsError) {
        store.setConversationsLoading(false, null);
      }
      listError = null;
      paginationError = null;
      lastFailedMode = "";
      if (!unsubscribeStore) {
        render();
      }
      emitStateChange();

      return {
        ok: true,
        items: partitioned.unpinned,
        pinnedItems: partitioned.pinned,
        hasMore,
        nextCursor,
        resolvedJobs,
      };
    } catch (err) {
      if (destroyed || seq !== listRequestSeq) {
        return { ok: false, stale: true, items: [], pinnedItems: [], hasMore: false, nextCursor: null };
      }
      const translated = translateSidebarError(err, "list");
      listError = translated;
      paginationError = translated;
      lastFailedMode = "initial";
      // Keep the existing list and pinned section; never clear displayed conversations
      store.setConversationsLoading(false, translated);
      if (!unsubscribeStore || silent) {
        render();
      }
      emitStateChange();
      return {
        ok: false,
        items: cloneList(store.getState().conversations),
        pinnedItems: cloneList(store.getState().pinnedConversations),
        hasMore: Boolean(store.getState().conversationsHasMore),
        nextCursor: store.getState().conversationsCursor ?? null,
        error: translated,
      };
    }
  }

  async function loadMoreConversations() {
    if (destroyed) {
      return { ok: false, appended: 0, hasMore: false, nextCursor: null };
    }
    const state = store.getState();
    const cursor = normalizeText(state.conversationsCursor);
    if (!state.conversationsHasMore || !cursor) {
      return {
        ok: true,
        appended: 0,
        hasMore: false,
        nextCursor: null,
      };
    }
    if (inFlightPagination) {
      return {
        ok: false,
        busy: true,
        appended: 0,
        hasMore: Boolean(state.conversationsHasMore),
        nextCursor: cursor,
      };
    }

    const seq = listRequestSeq;
    const pSeq = ++paginationSeq;
    inFlightPagination = true;
    loadingMore = true;
    paginationError = null;
    render();

    const prevCount = state.conversations.length;
    const prevPinned = cloneList(state.pinnedConversations);
    const prevPinnedCount = prevPinned.length;
    const prevQuery = String(state.conversationsQuery ?? "");

    try {
      const res = await api.listConversations({
        cursor,
        limit: resolvedLimit,
        q: prevQuery,
      });

      if (destroyed || seq !== listRequestSeq || pSeq !== paginationSeq) {
        return { ok: false, stale: true, appended: 0, hasMore: false, nextCursor: null };
      }

      if (Array.isArray(res?.ownedCids)) {
        store.syncOwnedCids?.(res.ownedCids);
      }

      const livePinned = cloneList(store.getState().pinnedConversations);
      const pinnedIdSet = new Set(livePinned.map((p) => p.cid));
      const respPinnedRaw = (Array.isArray(res?.pinnedItems) ? res.pinnedItems : [])
        .filter((it) => !isRecentlyDeleted(it?.cid || it?.id));
      const respPinned = [];
      for (const raw of respPinnedRaw) {
        const norm = normalizeConversationItem(raw, true);
        if (norm && !pinnedIdSet.has(norm.cid)) {
          respPinned.push({ ...norm, pinned: true });
          pinnedIdSet.add(norm.cid);
        }
      }

      const rawIncoming = (Array.isArray(res?.items)
        ? res.items
        : Array.isArray(res?.conversations)
          ? res.conversations
          : []).filter((it) => !isRecentlyDeleted(it?.cid || it?.id));
      const cleanIncoming = [];
      for (const raw of rawIncoming) {
        const norm = normalizeConversationItem(raw, false);
        if (!norm) continue;
        if (pinnedIdSet.has(norm.cid)) continue;
        if (norm.pinned) {
          respPinned.push({ ...norm, pinned: true });
          pinnedIdSet.add(norm.cid);
        } else {
          cleanIncoming.push({ ...norm, pinned: false });
        }
      }

      const nextCursor = res?.nextCursor ? String(res.nextCursor) : null;
      const hasMore = Boolean(res?.hasMore && nextCursor);

      // Prevent app-store setConversations(pinnedItems: []) from accidentally clearing the pinned section
      const shouldUpdatePinned = respPinned.length > 0;
      const mergedPinned = shouldUpdatePinned
        ? partitionConversations([...livePinned, ...respPinned], [], { query: "" }).pinned
        : undefined;

      store.setConversations({
        items: cleanIncoming,
        pinnedItems: mergedPinned,
        nextCursor,
        hasMore,
        append: true,
      });

      paginationError = null;
      listError = null;
      lastFailedMode = "";
      inFlightPagination = false;
      loadingMore = false;

      const latestState = store.getState();
      const appended =
        Math.max(0, latestState.conversations.length - prevCount) +
        Math.max(0, latestState.pinnedConversations.length - prevPinnedCount);
      render();
      emitStateChange();

      return {
        ok: true,
        appended,
        hasMore,
        nextCursor,
      };
    } catch (err) {
      if (destroyed || seq !== listRequestSeq || pSeq !== paginationSeq) {
        return { ok: false, stale: true, appended: 0, hasMore: false, nextCursor: null };
      }
      inFlightPagination = false;
      loadingMore = false;
      const translated = translateSidebarError(err, "pagination");
      paginationError = translated;
      lastFailedMode = "more";
      // Fully preserve existing conversations, pinnedConversations, conversationsCursor, and conversationsHasMore
      render();
      emitStateChange();
      return {
        ok: false,
        appended: 0,
        hasMore: Boolean(store.getState().conversationsHasMore),
        nextCursor: store.getState().conversationsCursor ?? null,
        error: translated,
      };
    }
  }

  async function retryLoadMore() {
    if (lastFailedMode === "initial") {
      return loadConversations({ force: true });
    }
    if (store.getState().conversationsCursor && store.getState().conversationsHasMore) {
      return loadMoreConversations();
    }
    return loadConversations({ force: true });
  }

  async function setSearchQuery(query, { immediate = false } = {}) {
    const nextQuery = String(query ?? "");
    store.setConversationsQuery(nextQuery);
    clearSearchTimer(true);
    if (!unsubscribeStore) {
      render();
    }
    emitStateChange();

    if (destroyed) return;
    if (immediate || resolvedDebounce === 0) {
      await loadConversations({ query: nextQuery });
      return;
    }

    await new Promise((resolve) => {
      pendingSearchResolve = resolve;
      searchTimer = setTimeout(() => {
        searchTimer = null;
        const finish = pendingSearchResolve;
        pendingSearchResolve = null;
        void loadConversations({ query: nextQuery }).then(
          (res) => finish?.(res),
          () => finish?.({ ok: false }),
        );
      }, resolvedDebounce);
      searchTimer.unref?.();
    });
  }

  async function startNewChat() {
    closeConversationMenu();
    closeSettingsMenu();
    closeRenameModal();
    closeSlotSwitchModal();
    notifyBeforeLeave("new_chat");

    const state = store.getState();
    if (state.isTemporary || activeTempId) {
      await disposeActiveTempChat({ reason: "new_chat" });
    }

    store.setActiveGem(null);
    store.startNewConversation({ temporary: false });
    closeMobileDrawerInternal();
    try {
      onNewChat?.({ temporary: false, tempId: null });
    } catch {
      // Ignore callback errors
    }
    render();
    emitStateChange();
  }

  async function enterTempChat(tempId = "") {
    closeConversationMenu();
    closeSettingsMenu();
    closeRenameModal();
    closeSlotSwitchModal();
    notifyBeforeLeave("enter_temp_chat");

    const state = store.getState();
    if (state.isTemporary || activeTempId) {
      await disposeActiveTempChat({ reason: "replace_temp_chat" });
    }

    const nextTempId = normalizeText(tempId) || generateTempChatId();
    activeTempId = nextTempId;
    disposedTempIds.delete(nextTempId);
    drafts?.markTemporary?.(nextTempId);

    store.setActiveGem(null);
    store.startNewConversation({ temporary: true, tempId: nextTempId });
    prevStoreIsTemporary = true;
    prevStoreTempId = nextTempId;
    closeMobileDrawerInternal();

    try {
      onNewChat?.({ temporary: true, tempId: nextTempId });
    } catch {
      // Ignore callback errors
    }
    render();
    emitStateChange();
    return { tempId: nextTempId };
  }

  async function exitTempChat({ reason = "banner_close", useBeacon = false } = {}) {
    const disposed = await disposeActiveTempChat({ reason, useBeacon });
    store.startNewConversation({ temporary: false });
    prevStoreIsTemporary = false;
    prevStoreTempId = "";
    try {
      onNewChat?.({ temporary: false, fromTempExit: true });
    } catch {
      // Ignore callback errors
    }
    render();
    emitStateChange();
    return disposed;
  }

  async function selectConversation(cid) {
    const targetCid = normalizeText(cid);
    if (!targetCid || targetCid === "__pending__") return;
    const isPendingWithReq = targetCid.startsWith("__pending__");
    const pendingRequestId = isPendingWithReq ? targetCid.slice("__pending__".length).trim() : "";
    const seq = ++selectSeq;
    closeConversationMenu();
    closeSettingsMenu();
    closeRenameModal();
    closeSlotSwitchModal();
    notifyBeforeLeave("select_conversation");

    const state = store.getState();
    if (state.isTemporary || activeTempId) {
      await disposeActiveTempChat({ reason: "select_conversation" });
      if (destroyed || seq !== selectSeq) return;
    }

    const latestState = store.getState();
    const item =
      latestState.pinnedConversations.find((c) => c.cid === targetCid) ||
      latestState.conversations.find((c) => c.cid === targetCid) ||
      null;

    // Never write a synthetic __pending__<reqId> into store.cid (that breaks adoptActiveStreamCid & URL hash!).
    // Delegate directly to onSelectConversation so the host resolves real cid / re-attaches cleanly.
    if (isPendingWithReq) {
      if (!pendingRequestId) return;
      closeMobileDrawerInternal();
      if (typeof onSelectConversation === "function") {
        await onSelectConversation({
          cid: targetCid,
          item,
          isPending: true,
          requestId: pendingRequestId,
        });
        if (destroyed || seq !== selectSeq) return;
      }
      emitStateChange();
      return;
    }

    if (latestState.view !== "chat") {
      store.setView("chat");
    }
    if (latestState.cid !== targetCid || latestState.isTemporary) {
      store.setActiveConversation(targetCid, { isTemporary: false });
    }
    closeMobileDrawerInternal();

    if (typeof onSelectConversation === "function") {
      await onSelectConversation({ cid: targetCid, item });
      if (destroyed || seq !== selectSeq) return;
    }
    if (!unsubscribeStore) {
      render();
    }
    emitStateChange();
  }

  async function navigateToView(navKeyOrView, params = {}) {
    const state = store.getState();
    const targetView = resolveNavTargetView(navKeyOrView);

    if (targetView === "admin" && !isAdminRole(state.user)) {
      return {
        allowed: false,
        view: state.view,
      };
    }

    closeConversationMenu();
    closeSettingsMenu();
    closeRenameModal();
    closeSlotSwitchModal();
    notifyBeforeLeave("navigate_view");

    if (state.isTemporary || activeTempId) {
      await disposeActiveTempChat({ reason: "navigate_view" });
      if (store.getState().isTemporary || store.getState().tempId) {
        store.setActiveConversation("", { isTemporary: false, tempId: null });
      }
      prevStoreIsTemporary = false;
      prevStoreTempId = "";
      activeTempId = "";
    }

    store.setView(targetView, params && typeof params === "object" ? params : {});
    closeMobileDrawerInternal();

    try {
      onNavigateView?.({
        view: targetView,
        navKey: normalizeText(navKeyOrView),
        params: params && typeof params === "object" ? { ...params } : {},
      });
    } catch {
      // Ignore callback errors
    }

    render();
    emitStateChange();
    return {
      allowed: true,
      view: targetView,
    };
  }

  function findConversationByCid(cid) {
    const state = store.getState();
    const pinnedMatch = state.pinnedConversations.find((c) => c.cid === cid);
    if (pinnedMatch) return { item: pinnedMatch, isPinned: true };
    const recentMatch = state.conversations.find((c) => c.cid === cid);
    if (recentMatch) return { item: recentMatch, isPinned: false };
    return { item: null, isPinned: false };
  }

  function insertAtIndex(list, item, index) {
    const copy = cloneList(list);
    const pos = Number.isInteger(index) && index >= 0 ? Math.min(index, copy.length) : 0;
    copy.splice(pos, 0, { ...item });
    return copy;
  }

  async function renameConversation(cid, nextTitle) {
    const targetCid = normalizeText(cid);
    const trimmed = normalizeText(nextTitle);
    if (!targetCid || !trimmed) {
      return { ok: false, error: { message: "Title cannot be empty" } };
    }
    if (pendingItemIds.has(targetCid)) {
      return { ok: false, busy: true };
    }

    const found = findConversationByCid(targetCid);
    if (!found.item) {
      return { ok: false, error: { message: "Chat not found" } };
    }
    if (found.item.title === trimmed) {
      closeRenameModal();
      return { ok: true };
    }

    const prevTitle = found.item.title;
    const liveBefore = store.getState();
    pendingItemIds.add(targetCid);
    const nextPinned = cloneList(liveBefore.pinnedConversations).map((c) =>
      c.cid === targetCid ? { ...c, title: trimmed } : c,
    );
    const nextRecent = cloneList(liveBefore.conversations).map((c) =>
      c.cid === targetCid ? { ...c, title: trimmed } : c,
    );
    store.setConversations({ items: nextRecent, pinnedItems: nextPinned, append: false });
    closeRenameModal();
    render();

    try {
      await api.renameConversation(targetCid, trimmed);
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      emitStateChange();
      return { ok: true };
    } catch (err) {
      // Per-item atomic rollback: restore only the target chat title, keeping concurrent edits to others
      const liveNow = store.getState();
      const restoredPinned = cloneList(liveNow.pinnedConversations).map((c) =>
        c.cid === targetCid ? { ...c, title: prevTitle } : c,
      );
      const restoredRecent = cloneList(liveNow.conversations).map((c) =>
        c.cid === targetCid ? { ...c, title: prevTitle } : c,
      );
      store.setConversations({ items: restoredRecent, pinnedItems: restoredPinned, append: false });
      const translated = translateSidebarError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { ok: false, rolledBack: true, error: translated };
    } finally {
      pendingItemIds.delete(targetCid);
    }
  }

  async function togglePinConversation(cid) {
    const targetCid = normalizeText(cid);
    if (!targetCid) return { ok: false };
    if (pendingItemIds.has(targetCid)) return { ok: false, busy: true };

    const found = findConversationByCid(targetCid);
    if (!found.item) return { ok: false };

    const wasPinned = found.isPinned;
    const nextPinnedFlag = !wasPinned;
    const state = store.getState();
    const prevPinned = cloneList(state.pinnedConversations);
    const prevRecent = cloneList(state.conversations);
    const prevIndex = wasPinned
      ? prevPinned.findIndex((c) => c.cid === targetCid)
      : prevRecent.findIndex((c) => c.cid === targetCid);
    const prevItem = { ...found.item, pinned: wasPinned };

    let nextPinnedList;
    let nextRecentList;
    if (nextPinnedFlag) {
      nextRecentList = prevRecent.filter((c) => c.cid !== targetCid);
      nextPinnedList = [{ ...found.item, pinned: true }, ...prevPinned.filter((c) => c.cid !== targetCid)];
    } else {
      nextPinnedList = prevPinned.filter((c) => c.cid !== targetCid);
      nextRecentList = [{ ...found.item, pinned: false }, ...prevRecent.filter((c) => c.cid !== targetCid)];
    }

    pendingItemIds.add(targetCid);
    closeConversationMenu();
    store.setConversations({ items: nextRecentList, pinnedItems: nextPinnedList, append: false });
    render();

    try {
      await api.pinConversation(targetCid, nextPinnedFlag);
      overlays?.toast?.(UI_COPY.confirmToast.saved, { type: "success" });
      emitStateChange();
      return { ok: true, pinned: nextPinnedFlag };
    } catch (err) {
      // Per-item atomic rollback: move only the target chat back to its original section/position, without overwriting concurrent successful writes
      const liveNow = store.getState();
      const curPinned = cloneList(liveNow.pinnedConversations).filter((c) => c.cid !== targetCid);
      const curRecent = cloneList(liveNow.conversations).filter((c) => c.cid !== targetCid);
      const restoredPinned = wasPinned ? insertAtIndex(curPinned, prevItem, prevIndex) : curPinned;
      const restoredRecent = wasPinned ? curRecent : insertAtIndex(curRecent, prevItem, prevIndex);
      store.setConversations({ items: restoredRecent, pinnedItems: restoredPinned, append: false });
      const translated = translateSidebarError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { ok: false, pinned: wasPinned, rolledBack: true, error: translated };
    } finally {
      pendingItemIds.delete(targetCid);
    }
  }

  async function deleteConversation(cid) {
    const targetCid = normalizeText(cid);
    if (!targetCid) return { confirmed: false, ok: false };
    if (pendingItemIds.has(targetCid)) return { confirmed: false, ok: false, busy: true };

    closeConversationMenu();
    pendingItemIds.add(targetCid);

    let confirmed = false;
    try {
      confirmed = Boolean(await overlays.confirmHighRiskAction("deleteConversation"));
    } catch {
      confirmed = false;
    }

    if (!confirmed) {
      pendingItemIds.delete(targetCid);
      return { confirmed: false, ok: false };
    }

    const liveBefore = store.getState();
    const liveFound = findConversationByCid(targetCid);
    const wasPinned = liveFound.isPinned;
    const prevIndex = wasPinned
      ? liveBefore.pinnedConversations.findIndex((c) => c.cid === targetCid)
      : liveBefore.conversations.findIndex((c) => c.cid === targetCid);
    const prevItem = liveFound.item ? { ...liveFound.item, pinned: wasPinned } : null;

    // Invalidate in-flight list/pagination responses so a stale response
    // landing after this optimistic removal cannot resurrect the chat.
    listRequestSeq += 1;
    paginationSeq += 1;
    inFlightPagination = false;
    loadingMore = false;
    markRecentlyDeleted(targetCid);
    const nextPinned = cloneList(liveBefore.pinnedConversations).filter((c) => c.cid !== targetCid);
    const nextRecent = cloneList(liveBefore.conversations).filter((c) => c.cid !== targetCid);
    store.setConversations({ items: nextRecent, pinnedItems: nextPinned, append: false });
    render();

    try {
      await api.deleteConversation(targetCid);
      store.removeOwnedCid?.(targetCid);
      // Deleted chat media must vanish from Images Studio immediately.
      try { onConversationDeleted?.(targetCid); } catch {}
      drafts?.discardDraft?.(targetCid);
      const latestState = store.getState();
      if (latestState.cid === targetCid && !latestState.isTemporary) {
        if (latestState.view === "chat") {
          store.startNewConversation({ temporary: false });
          try {
            onNewChat?.({ temporary: false, deletedCid: targetCid });
          } catch {
            // Ignore callback errors
          }
        } else {
          store.setActiveConversation("", { isTemporary: false, tempId: null });
        }
      }
      overlays?.toast?.(UI_COPY.confirmToast.conversationDeleted, { type: "success" });
      render();
      emitStateChange();
      return { confirmed: true, ok: true };
    } catch (err) {
      if (Number(err?.status) === 404 || String(err?.code || "").toUpperCase() === "NOT_FOUND") {
        // Already deleted upstream/server: treat as deleted, never roll back.
        store.removeOwnedCid?.(targetCid);
        try { onConversationDeleted?.(targetCid); } catch {}
        drafts?.discardDraft?.(targetCid);
        const latestState = store.getState();
        if (latestState.cid === targetCid && !latestState.isTemporary) {
          if (latestState.view === "chat") {
            store.startNewConversation({ temporary: false });
            try { onNewChat?.({ temporary: false, deletedCid: targetCid }); } catch {}
          } else {
            store.setActiveConversation("", { isTemporary: false, tempId: null });
          }
        }
        overlays?.toast?.(UI_COPY.confirmToast.conversationDeleted, { type: "success" });
        render();
        emitStateChange();
        return { confirmed: true, ok: true, alreadyDeleted: true };
      }
      clearRecentlyDeleted(targetCid);
      // Per-item atomic rollback: restore only the deleted target chat, keeping concurrent changes to others
      if (prevItem) {
        const liveNow = store.getState();
        const curPinned = cloneList(liveNow.pinnedConversations);
        const curRecent = cloneList(liveNow.conversations);
        const alreadyExists =
          curPinned.some((c) => c.cid === targetCid) || curRecent.some((c) => c.cid === targetCid);
        if (!alreadyExists) {
          const restoredPinned = wasPinned ? insertAtIndex(curPinned, prevItem, prevIndex) : curPinned;
          const restoredRecent = wasPinned ? curRecent : insertAtIndex(curRecent, prevItem, prevIndex);
          store.setConversations({ items: restoredRecent, pinnedItems: restoredPinned, append: false });
        }
      }
      const translated = translateSidebarError(err, "mutation");
      overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      render();
      emitStateChange();
      return { confirmed: true, ok: false, rolledBack: true, error: translated };
    } finally {
      pendingItemIds.delete(targetCid);
    }
  }

  function openConversationMenu(cid, anchorEl = null) {
    const targetCid = normalizeText(cid);
    if (!targetCid) return;
    if (openMenuCid === targetCid && overlays?.has?.(SIDEBAR_ITEM_MENU_OVERLAY_ID)) {
      closeConversationMenu();
      return;
    }

    closeConversationMenu();
    closeSettingsMenu();

    const found = findConversationByCid(targetCid);
    if (!found.item) return;
    openMenuCid = targetCid;

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      const wrap = doc.createElement("div");
      wrap.className = "gem-ws-popover-backdrop";
      wrap.setAttribute("data-overlay-backdrop", SIDEBAR_ITEM_MENU_OVERLAY_ID);
      wrap.setAttribute("data-sidebar-menu-cid", targetCid);

      const menu = doc.createElement("div");
      menu.className = "gem-ws-popover gem-ws-conv-menu";
      menu.setAttribute("role", "menu");
      menu.setAttribute("data-menu-cid", targetCid);

      if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
        const rect = anchorEl.getBoundingClientRect();
        if (rect && Number.isFinite(rect.bottom)) {
          const vw = Number(win?.innerWidth) || 1280;
          const vh = Number(win?.innerHeight) || 800;
          const preferredLeft = Math.round((rect.right || rect.left || 0) - 176);
          const clampedLeft = Math.max(12, Math.min(vw - 188, preferredLeft));
          const top =
            rect.bottom + 150 > vh
              ? Math.max(12, Math.round(rect.top - 142))
              : Math.round(rect.bottom + 4);
          menu.style.top = `${top}px`;
          menu.style.left = `${clampedLeft}px`;
        }
      }

      const actions = [
        {
          action: "rename",
          label: UI_COPY.nav.rename,
          icon: Icons.pencil,
          danger: false,
          onClick: () => {
            closeConversationMenu();
            openRenameModal(targetCid);
          },
        },
        {
          action: found.isPinned ? "unpin" : "pin",
          label: found.isPinned ? UI_COPY.nav.unpin : UI_COPY.nav.pin,
          icon: Icons.pin,
          danger: false,
          onClick: () => {
            void togglePinConversation(targetCid);
          },
        },
        {
          action: "delete",
          label: UI_COPY.nav.deleteChat,
          icon: Icons.trash,
          danger: true,
          onClick: () => {
            void deleteConversation(targetCid);
          },
        },
      ];

      for (const act of actions) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = act.danger
          ? "gem-ws-popover-item gem-ws-popover-item--danger"
          : "gem-ws-popover-item";
        btn.setAttribute("role", "menuitem");
        btn.setAttribute("data-menu-action", act.action);

        const iconSpan = doc.createElement("span");
        iconSpan.className = "gem-ws-icon";
        setIconHtml(iconSpan, act.icon);
        const labelSpan = doc.createElement("span");
        labelSpan.textContent = act.label;

        btn.appendChild(iconSpan);
        btn.appendChild(labelSpan);
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          act.onClick();
        });
        menu.appendChild(btn);
      }

      wrap.appendChild(menu);
      const host = doc.body || containerEl;
      host?.appendChild?.(wrap);
      activePopoverEl = wrap;
      backdropEl = wrap;
    }

    overlays?.register?.({
      id: SIDEBAR_ITEM_MENU_OVERLAY_ID,
      type: OVERLAY_TYPES.POPOVER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl,
      meta: { cid: targetCid },
      onClose: () => {
        openMenuCid = "";
        if (activePopoverEl) {
          activePopoverEl.remove?.();
          activePopoverEl = null;
        }
      },
    });
  }

  function openRenameModal(cid) {
    const targetCid = normalizeText(cid);
    if (!targetCid) return;
    const found = findConversationByCid(targetCid);
    if (!found.item) return;

    closeRenameModal();
    renameTargetCid = targetCid;

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      const backdrop = doc.createElement("div");
      backdrop.className = "gem-ws-modal-backdrop";
      backdrop.setAttribute("data-overlay-backdrop", SIDEBAR_RENAME_MODAL_OVERLAY_ID);
      backdrop.setAttribute("data-rename-modal-cid", targetCid);

      const card = doc.createElement("div");
      card.className = "gem-ws-modal-card gem-ws-modal-card--sm";
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "true");

      const header = doc.createElement("div");
      header.className = "gem-ws-modal-header";
      const titleEl = doc.createElement("h3");
      titleEl.className = "gem-ws-modal-title";
      titleEl.textContent = UI_COPY.nav.rename;
      const closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "gem-ws-icon-btn";
      closeBtn.setAttribute("aria-label", UI_COPY.workspace.close);
      setIconHtml(closeBtn, Icons.close);
      closeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeRenameModal();
      });
      header.appendChild(titleEl);
      header.appendChild(closeBtn);

      const form = doc.createElement("form");
      form.className = "gem-ws-modal-form";

      const input = doc.createElement("input");
      input.type = "text";
      input.className = "gem-ws-input";
      input.name = "title";
      input.value = found.item.title || "";
      input.setAttribute("maxlength", "180");
      input.setAttribute("data-rename-input", "true");

      const footer = doc.createElement("div");
      footer.className = "gem-ws-modal-footer";

      const cancelBtn = doc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "gem-ws-btn gem-ws-btn--ghost";
      cancelBtn.textContent = UI_COPY.confirmToast.cancel;
      cancelBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeRenameModal();
      });

      const saveBtn = doc.createElement("button");
      saveBtn.type = "submit";
      saveBtn.className = "gem-ws-btn gem-ws-btn--primary";
      saveBtn.textContent = UI_COPY.workspace.save;

      footer.appendChild(cancelBtn);
      footer.appendChild(saveBtn);
      form.appendChild(input);
      form.appendChild(footer);

      form.addEventListener("submit", (ev) => {
        ev.preventDefault?.();
        void renameConversation(targetCid, input.value);
      });

      card.appendChild(header);
      card.appendChild(form);
      backdrop.appendChild(card);
      const host = doc.body || containerEl;
      host?.appendChild?.(backdrop);
      activeRenameBackdropEl = backdrop;
      backdropEl = backdrop;
      input.focus?.();
    }

    overlays?.register?.({
      id: SIDEBAR_RENAME_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: false,
      backdropEl,
      meta: { cid: targetCid },
      onClose: () => {
        renameTargetCid = "";
        if (activeRenameBackdropEl) {
          activeRenameBackdropEl.remove?.();
          activeRenameBackdropEl = null;
        }
      },
    });
  }

  function setThemeMode(mode) {
    const target = THEME_MODES.includes(mode) ? mode : "system";
    const resolved = store.setThemeMode(target);
    render();
    emitStateChange();
    return resolved;
  }

  function openSlotSwitchModal() {
    const currentState = store.getState();
    const allowedSlots = Array.isArray(currentState.allowedSlots) ? currentState.allowedSlots : [];
    if (allowedSlots.length < 2) return;
    const activeTarget = normalizeText(currentState.activeSlotTarget || currentState.user?.slotId);

    closeSlotSwitchModal();

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      const backdrop = doc.createElement("div");
      backdrop.className = "gem-ws-modal-backdrop";
      backdrop.setAttribute("data-overlay-backdrop", SIDEBAR_SLOT_MODAL_OVERLAY_ID);
      backdrop.setAttribute("data-slot-switch-modal", "true");

      const card = doc.createElement("div");
      card.className = "gem-ws-modal-card gem-ws-modal-card--sm gem-ws-slot-modal";
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "true");
      card.setAttribute("aria-label", "Switch workspace");

      const header = doc.createElement("div");
      header.className = "gem-ws-modal-header";
      const titleEl = doc.createElement("h3");
      titleEl.className = "gem-ws-modal-title";
      titleEl.textContent = "Switch workspace";
      const closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "gem-ws-icon-btn";
      closeBtn.setAttribute("aria-label", UI_COPY.workspace.close);
      setIconHtml(closeBtn, Icons.close);
      closeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeSlotSwitchModal();
      });
      header.appendChild(titleEl);
      header.appendChild(closeBtn);

      const footer = doc.createElement("div");
      footer.className = "gem-ws-modal-footer";

      const cancelBtn = doc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "gem-ws-btn gem-ws-btn--ghost";
      cancelBtn.textContent = UI_COPY.confirmToast.cancel;
      cancelBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        closeSlotSwitchModal();
      });

      const switchBtn = doc.createElement("button");
      switchBtn.type = "button";
      switchBtn.className = "gem-ws-btn gem-ws-btn--primary";
      switchBtn.textContent = UI_COPY.confirmToast.switchWorkspaceConfirm;

      const confirmTarget = (chosen) => {
        const nextTarget = normalizeText(chosen);
        if (!nextTarget || nextTarget === activeTarget) {
          closeSlotSwitchModal();
          return;
        }
        closeSlotSwitchModal();
        void onSwitchSlot?.(nextTarget);
      };

      const picker = createSlotPicker({
        doc,
        slots: allowedSlots,
        selectedTarget: activeTarget,
        search: "auto",
        ariaLabel: "Switch workspace",
        onSelect: (chosen) => {
          switchBtn.disabled = !chosen || chosen === activeTarget;
        },
        onConfirm: (chosen) => confirmTarget(chosen),
      });
      activeSlotModalPicker = picker;
      picker.setQuotaChecking?.(true);
      if (typeof api.streamSlotQuotas === "function") {
        activeSlotQuotaStream = api.streamSlotQuotas({
          onSnapshot: (snap) => {
            if (activeSlotModalPicker !== picker) return;
            if (Array.isArray(snap?.allowedSlots) && snap.allowedSlots.length) {
              store.setSlotSelectionState?.({ allowedSlots: snap.allowedSlots });
              picker.syncSlotsIfOrderOrTierChanged?.(snap.allowedSlots);
              for (const s of snap.allowedSlots) {
                if (s?.target && (s.quota || s.quotaStatus)) {
                  picker.updateSlotQuota?.(s.target, s.quota, s.quotaStatus || "", s.tier);
                }
              }
            }
          },
          onSlotQuota: ({ target, quota, status, tier }) => {
            if (activeSlotModalPicker !== picker) return;
            picker.updateSlotQuota?.(target, quota, status || "", tier);
          },
          onDone: (done) => {
            if (activeSlotModalPicker !== picker) return;
            if (Array.isArray(done?.allowedSlots) && done.allowedSlots.length) {
              store.setSlotSelectionState?.({ allowedSlots: done.allowedSlots });
              picker.syncSlotsIfOrderOrTierChanged?.(done.allowedSlots);
            }
          },
        });
      } else {
        void api.getSlotQuotas?.().then((r) => {
          if (activeSlotModalPicker !== picker) return;
          if (Array.isArray(r?.allowedSlots) && r.allowedSlots.length) {
            store.setSlotSelectionState?.({ allowedSlots: r.allowedSlots });
            picker.syncSlotsIfOrderOrTierChanged?.(r.allowedSlots);
            for (const s of r.allowedSlots) {
              if (s?.target) picker.updateSlotQuota?.(s.target, s.quota, s.quotaStatus || "", s.tier);
            }
          }
        }).catch(() => {});
      }
      switchBtn.disabled = !picker.getSelectedTarget() || picker.getSelectedTarget() === activeTarget;
      switchBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        confirmTarget(picker.getSelectedTarget());
      });

      footer.appendChild(cancelBtn);
      footer.appendChild(switchBtn);

      card.appendChild(header);
      card.appendChild(picker.element);
      card.appendChild(footer);
      backdrop.appendChild(card);

      backdrop.addEventListener("click", (ev) => {
        if (ev.target === backdrop) {
          closeSlotSwitchModal();
        }
      });

      const host = doc.body || containerEl;
      host?.appendChild?.(backdrop);
      activeSlotModalBackdropEl = backdrop;
      backdropEl = backdrop;
      picker.focusSelected();
    }

    overlays?.register?.({
      id: SIDEBAR_SLOT_MODAL_OVERLAY_ID,
      type: OVERLAY_TYPES.MODAL,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl,
      onClose: () => {
        if (activeSlotModalPicker) {
          activeSlotModalPicker.destroy?.();
          activeSlotModalPicker = null;
        }
        if (activeSlotModalBackdropEl) {
          activeSlotModalBackdropEl.remove?.();
          activeSlotModalBackdropEl = null;
        }
      },
    });
  }

  function openSettingsMenu(anchorEl = null, { includeTheme = true } = {}) {
    if (anchorEl) lastSettingsAnchorEl = anchorEl;
    if (settingsMenuOpen && overlays?.has?.(SIDEBAR_SETTINGS_MENU_OVERLAY_ID)) {
      closeSettingsMenu();
      return;
    }
    // Sidebar-footer popover (includeTheme: false): quota + workspace
    // switch for every signed-in user. Top-right avatar (includeTheme:
    // true): theme switching only (+ log out).
    closeConversationMenu();
    closeSettingsMenu();
    settingsMenuOpen = true;

    let backdropEl = null;
    if (doc && typeof doc.createElement === "function") {
      const wrap = doc.createElement("div");
      wrap.className = "gem-ws-popover-backdrop";
      wrap.setAttribute("data-overlay-backdrop", SIDEBAR_SETTINGS_MENU_OVERLAY_ID);

      const menu = doc.createElement("div");
      menu.className = "gem-ws-popover gem-ws-settings-menu";
      menu.setAttribute("role", "menu");
      menu.setAttribute("data-settings-source", includeTheme ? "header" : "sidebar");

      if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
        const rect = anchorEl.getBoundingClientRect();
        if (rect && Number.isFinite(rect.top)) {
          const vw = Number(win?.innerWidth) || 1280;
          const vh = Number(win?.innerHeight) || 800;
          if (rect.top < vh * 0.45) {
            menu.style.top = `${Math.round((rect.bottom || rect.top) + 6)}px`;
            menu.style.bottom = "auto";
            menu.style.left = `${Math.max(12, Math.min(vw - 212, Math.round((rect.right || rect.left) - 200)))}px`;
          } else {
            menu.style.bottom = `${Math.max(12, Math.round(vh - rect.top + 6))}px`;
            menu.style.left = `${Math.max(12, Math.min(vw - 212, Math.round(rect.left)))}px`;
          }
        }
      }

      const currentState = store.getState();
      const currentTheme = currentState.themeMode;

      const sections = [];
      if (!includeTheme && currentState.user) {
        // Platform account header: who is signed in on THIS platform
        // (never the shared Google slot identity).
        const accountHeader = doc.createElement("div");
        accountHeader.className = "gem-ws-popover-account";
        accountHeader.setAttribute("data-account-header", "true");
        const accountName = doc.createElement("span");
        accountName.className = "gem-ws-popover-account-name";
        accountName.setAttribute("data-account-username", "true");
        accountName.textContent =
          normalizeText(currentState.user.username) || "Account";
        accountHeader.appendChild(accountName);
        const tierBadgeText =
          accountTierLabel(currentState.slotStatus?.accountTier) ||
          accountTierLabel(currentState.slotStatus?.googleTier) ||
          accountTierLabel(currentState.slotStatus?.health?.googleTier) ||
          "";
        if (tierBadgeText) {
          const tierBadge = doc.createElement("span");
          tierBadge.className = "gem-ws-popover-tier-badge";
          tierBadge.setAttribute("data-account-tier", tierBadgeText.toLowerCase());
          tierBadge.textContent = tierBadgeText;
          accountHeader.appendChild(tierBadge);
        }
        const usage = doc.createElement("div");
        usage.className = "gem-ws-popover-usage";
        usage.setAttribute("data-quota-rows", "true");
        const quotaRow = (label, w, weekly, loading = false) => {
          const row = doc.createElement("div");
          row.className = loading ? "gem-quota-row is-loading" : "gem-quota-row";
          if (loading) row.setAttribute("data-quota-loading", "true");
          const head = doc.createElement("div");
          head.className = "gem-quota-head";
          const name = doc.createElement("span");
          name.className = "gem-quota-name";
          name.textContent = label;
          const pct = doc.createElement("span");
          pct.className = "gem-quota-pct";
          pct.textContent = loading ? "Fetching..." : w ? `${w.usedPct}% used` : "—";
          head.appendChild(name); head.appendChild(pct);
          row.appendChild(head);
          if (!weekly) {
            const bar = doc.createElement("div");
            bar.className = "gem-quota-bar";
            const fill = doc.createElement("span");
            fill.className = "gem-quota-bar-fill";
            fill.style.width = `${w ? Math.max(0, Math.min(100, w.usedPct)) : 0}%`;
            bar.appendChild(fill); row.appendChild(bar);
          }
          const reset = doc.createElement("div");
          reset.className = "gem-quota-reset";
          if (loading) {
            reset.textContent = "Fetching...";
          } else if (w?.resetAt) {
            const d = new Date(w.resetAt);
            const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
            reset.textContent = weekly
              ? `Resets ${d.toLocaleDateString([], { month: "long", day: "numeric" })} at ${time}`
              : `Resets at ${time}`;
          }
          row.appendChild(reset);
          return row;
        };
        // Full-size skeleton from first paint: same two rows/bar/reset
        // lines as the loaded card, values read Fetching... until the
        // on-demand quota fetch lands (no narrow-then-wide jump).
        usage.setAttribute("aria-busy", "true");
        usage.appendChild(quotaRow("Current usage", null, false, true));
        usage.appendChild(quotaRow("Weekly limit", null, true, true));
        const settleQuota = (render) => {
          usage.removeAttribute?.("aria-busy");
          usage.textContent = "";
          render();
        };
        if (typeof api.getQuota !== "function") {
          void Promise.resolve().then(() => settleQuota(() => { usage.textContent = "Usage unavailable"; }));
        } else {
          api.getQuota().then((r) => {
            const q = r?.quota;
            const cleanTier = normalizeAccountTier(r?.accountTier || "");
            if (cleanTier) {
              const badgeText = accountTierLabel(cleanTier);
              const curState = store.getState();
              const curSlotStatus = curState.slotStatus || {};
              store.setSlotStatus({
                ...curSlotStatus,
                ...(r?.slotId ? { slotId: r.slotId } : {}),
                accountTier: cleanTier,
                googleTier: badgeText,
                health: {
                  ...(curSlotStatus.health || {}),
                  accountTier: cleanTier,
                  googleTier: badgeText,
                },
              });
              const existingBadge = accountHeader.querySelector?.("[data-account-tier]");
              if (existingBadge) {
                existingBadge.setAttribute("data-account-tier", badgeText.toLowerCase());
                existingBadge.textContent = badgeText;
              } else if (badgeText) {
                const tierBadge = doc.createElement("span");
                tierBadge.className = "gem-ws-popover-tier-badge";
                tierBadge.setAttribute("data-account-tier", badgeText.toLowerCase());
                tierBadge.textContent = badgeText;
                accountHeader.appendChild(tierBadge);
              }
            }
            settleQuota(() => {
              if (q?.fiveHour) {
                usage.appendChild(quotaRow("Current usage", q.fiveHour, false));
                usage.appendChild(quotaRow("Weekly limit", q.weekly, true));
              } else {
                usage.textContent = "Usage unavailable";
              }
            });
          }).catch(() => settleQuota(() => { usage.textContent = "Usage unavailable"; }));
        }
        sections.push([accountHeader, usage]);
      }

      // Workspace switcher section: sidebar-footer popover, 2+ allowed slots.
      if (!includeTheme && currentState.user) {
        const allowedSlots = Array.isArray(currentState.allowedSlots) ? currentState.allowedSlots : [];
        if (allowedSlots.length >= 2) {
          const activeTarget = normalizeText(currentState.activeSlotTarget || currentState.user?.slotId);
          const workspaceSection = [];
          const wsLabel = doc.createElement("div");
          wsLabel.className = "gem-ws-popover-label";
          wsLabel.textContent = "WORKSPACE";
          workspaceSection.push(wsLabel);

          const buildSlotRow = (slot) => {
            const target = normalizeText(slot.target);
            const meta = slotStatusMeta(slot);
            const isActive = Boolean(activeTarget && target === activeTarget) || Boolean(slot.isActive);
            const isDisabled = !meta.selectable;

            const btn = doc.createElement("button");
            btn.type = "button";
            btn.className = isActive
              ? "gem-ws-popover-item is-active"
              : isDisabled
                ? "gem-ws-popover-item is-disabled"
                : "gem-ws-popover-item";
            btn.setAttribute("role", "menuitemradio");
            btn.setAttribute("aria-checked", isActive ? "true" : "false");
            btn.setAttribute("data-slot-target", target);
            if (isDisabled) btn.setAttribute("aria-disabled", "true");

            const iconSpan = doc.createElement("span");
            iconSpan.className = "gem-ws-icon gem-ws-slot-icon";
            setIconHtml(iconSpan, slot.isRemote ? Icons.hubNodes : Icons.sparkleOutline);
            const dot = doc.createElement("span");
            dot.className = `gem-ws-slot-dot is-${meta.status}`;
            dot.setAttribute("data-slot-status", meta.status);
            dot.setAttribute("aria-hidden", "true");
            iconSpan.appendChild(dot);

            const nameSpan = doc.createElement("span");
            nameSpan.className = "gem-ws-popover-slot-name";
            nameSpan.textContent = normalizeText(slot.name) || target;

            btn.appendChild(iconSpan);
            btn.appendChild(nameSpan);

            if (isDisabled) {
              const statusSpan = doc.createElement("span");
              statusSpan.className = "gem-ws-popover-slot-status";
              statusSpan.textContent = meta.label;
              btn.appendChild(statusSpan);
            } else {
              const tierText = accountTierLabel(slot.tier || "");
              if (tierText) {
                const tierBadge = doc.createElement("span");
                tierBadge.className = "gem-ws-popover-tier-badge";
                tierBadge.setAttribute("data-account-tier", tierText.toLowerCase());
                tierBadge.textContent = tierText;
                btn.appendChild(tierBadge);
              }
              const checkSpan = doc.createElement("span");
              checkSpan.className = "gem-ws-popover-check";
              checkSpan.setAttribute("aria-hidden", "true");
              if (isActive) setIconHtml(checkSpan, Icons.check);
              btn.appendChild(checkSpan);
            }

            btn.addEventListener("click", (ev) => {
              ev.stopPropagation?.();
              if (isDisabled) return;
              closeSettingsMenu();
              if (!isActive) {
                void onSwitchSlot?.(target, slot);
              }
            });
            return btn;
          };

          if (allowedSlots.length <= 5) {
            for (const slot of allowedSlots) {
              workspaceSection.push(buildSlotRow(slot));
            }
          } else {
            const activeSlot =
              allowedSlots.find((s) => normalizeText(s.target) === activeTarget || s.isActive) ||
              allowedSlots[0];
            if (activeSlot) {
              workspaceSection.push(buildSlotRow(activeSlot));
            }
            const moreBtn = doc.createElement("button");
            moreBtn.type = "button";
            moreBtn.className = "gem-ws-popover-item";
            moreBtn.setAttribute("role", "menuitem");
            moreBtn.setAttribute("data-sidebar-action", "open-slot-modal");
            const moreLabel = doc.createElement("span");
            moreLabel.className = "gem-ws-popover-slot-name";
            moreLabel.textContent = "Switch workspace…";
            const moreArrow = doc.createElement("span");
            moreArrow.className = "gem-ws-popover-check";
            moreArrow.setAttribute("aria-hidden", "true");
            setIconHtml(moreArrow, Icons.chevronRight);
            moreBtn.appendChild(moreLabel);
            moreBtn.appendChild(moreArrow);
            moreBtn.addEventListener("click", (ev) => {
              ev.stopPropagation?.();
              closeSettingsMenu();
              openSlotSwitchModal();
            });
            workspaceSection.push(moreBtn);
          }

          sections.push(workspaceSection);
        }
      }
      const navSection = [];
      const quickNavSpecs = [
        ...(isAdminRole(currentState.user)
          ? [{ key: "admin", label: UI_COPY.nav.adminConsole, icon: Icons.shield }]
          : []),
      ];
      for (const qItem of quickNavSpecs) {
        const navBtn = doc.createElement("button");
        navBtn.type = "button";
        navBtn.className = "gem-ws-popover-item";
        navBtn.setAttribute("role", "menuitem");
        const navIco = doc.createElement("span");
        navIco.className = "gem-ws-icon";
        setIconHtml(navIco, qItem.icon);
        const navTxt = doc.createElement("span");
        navTxt.textContent = qItem.label;
        navBtn.appendChild(navIco);
        navBtn.appendChild(navTxt);
        navBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          closeSettingsMenu();
          void navigateToView(qItem.key);
        });
        navSection.push(navBtn);
      }
      if (navSection.length > 0) sections.push(navSection);

      const themeSection = [];
      for (const opt of includeTheme ? SIDEBAR_THEME_OPTIONS : []) {
        const isActive = currentTheme === opt.mode;
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = isActive
          ? "gem-ws-popover-item is-active"
          : "gem-ws-popover-item";
        btn.setAttribute("role", "menuitemradio");
        btn.setAttribute("aria-checked", isActive ? "true" : "false");
        btn.setAttribute("data-theme-mode", opt.mode);

        const iconSpan = doc.createElement("span");
        iconSpan.className = "gem-ws-icon";
        setIconHtml(iconSpan, Icons[opt.icon] || Icons.sunMoon);
        const textSpan = doc.createElement("span");
        textSpan.textContent = opt.label;
        btn.appendChild(iconSpan);
        btn.appendChild(textSpan);
        if (isActive) {
          const checkSpan = doc.createElement("span");
          checkSpan.className = "gem-ws-popover-check";
          checkSpan.setAttribute("aria-hidden", "true");
          setIconHtml(checkSpan, Icons.check);
          btn.appendChild(checkSpan);
        }
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          setThemeMode(opt.mode);
          closeSettingsMenu();
        });
        themeSection.push(btn);
      }
      if (themeSection.length > 0) sections.push(themeSection);

      // Avatar popover (includeTheme): Log out at the bottom for ALL
      // authenticated platform users. Sidebar-footer popover keeps its
      // admin-only shape. This signs out of the platform account only;
      // the shared Google slot session is untouched.
      if (includeTheme ? Boolean(currentState.user) : isAdminRole(currentState.user)) {
        const logoutBtn = doc.createElement("button");
        logoutBtn.type = "button";
        logoutBtn.className = "gem-ws-popover-item gem-ws-popover-item--danger";
        logoutBtn.setAttribute("role", "menuitem");
        logoutBtn.setAttribute("data-sidebar-action", "logout");
        logoutBtn.setAttribute("data-action", "logout");
        logoutBtn.setAttribute("title", "Log out of this account");
        logoutBtn.setAttribute("aria-label", "Log out of this account");
        const logoutIcon = doc.createElement("span");
        logoutIcon.className = "gem-ws-icon";
        setIconHtml(logoutIcon, Icons.logout);
        const logoutLabel = doc.createElement("span");
        logoutLabel.textContent = UI_COPY.nav.logout;
        logoutBtn.appendChild(logoutIcon);
        logoutBtn.appendChild(logoutLabel);
        logoutBtn.addEventListener("click", (ev) => {
          ev.stopPropagation?.();
          const anchor = lastSettingsAnchorEl;
          closeSettingsMenu();
          void logout({ returnFocusTo: anchor });
        });
        sections.push([logoutBtn]);
      }

      sections.forEach((section, idx) => {
        if (idx > 0) {
          const sep = doc.createElement("div");
          sep.className = "gem-ws-popover-sep";
          menu.appendChild(sep);
        }
        for (const item of section) menu.appendChild(item);
      });

      wrap.appendChild(menu);
      const host = doc.body || containerEl;
      host?.appendChild?.(wrap);
      activeSettingsPopoverEl = wrap;
      backdropEl = wrap;
    }

    overlays?.register?.({
      id: SIDEBAR_SETTINGS_MENU_OVERLAY_ID,
      type: OVERLAY_TYPES.POPOVER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl,
      onClose: () => {
        settingsMenuOpen = false;
        if (activeSettingsPopoverEl) {
          activeSettingsPopoverEl.remove?.();
          activeSettingsPopoverEl = null;
        }
      },
    });
  }

  async function logout({ skipConfirm = false, returnFocusTo = null } = {}) {
    if (logoutInFlight) return { ok: false, confirmed: false, busy: true };
    logoutInFlight = true;
    try {
      closeConversationMenu();
      closeSettingsMenu();

      if (!skipConfirm) {
        // Single confirmation choke point for BOTH logout triggers (avatar
        // popover + sidebar footer). Cancel has zero side effects: the
        // mobile drawer, temp chat, drafts and session are untouched.
        if (typeof overlays?.confirmAction !== "function") {
          return { ok: false, confirmed: false };
        }
        const isTemp = Boolean(store.getState().isTemporary || activeTempId);
        let confirmed = false;
        try {
          confirmed = await overlays.confirmAction({
            title: UI_COPY.confirmToast.logoutTitle,
            message: isTemp
              ? UI_COPY.confirmToast.confirmLogoutTempChat
              : UI_COPY.confirmToast.confirmLogout,
            confirmText: UI_COPY.nav.logout,
            cancelText: UI_COPY.confirmToast.cancel,
            danger: true,
            closeOnEsc: true,
            closeOnBackdrop: false,
            closeOnBack: true,
            returnFocusTo: returnFocusTo || lastSettingsAnchorEl,
          });
        } catch {
          confirmed = false;
        }
        if (!confirmed) return { ok: false, confirmed: false };
      }

      closeRenameModal();
      closeMobileDrawerInternal();

      if (store.getState().isTemporary || activeTempId) {
        await disposeActiveTempChat({ reason: "logout" });
      }
      try {
        await api.logout();
      } catch (err) {
        if ((err?.code === "NODE_COOLING" || Number(err?.status || 0) >= 500 || Number(err?.status || 0) === 0) && (()=>{try{return Boolean(localStorage.getItem("og_gateway_login_url"));}catch{return false;}})()) {
          const prevUserId2 = normalizeText(store.getState().user?.id);
          try { localStorage.setItem("og_force_logout_pending","1"); } catch {}
          try { onLogout?.({ userId: prevUserId2, offlineForce: true }); } catch {}
          return { ok: true, confirmed: true, offlineForce: true };
        }
        if (Number(err?.status || 0) !== 401) {
          const translated = translateError(err, { role: store.getState().role });
          overlays?.toast?.("Log out did not reach the server, so this session may still be active. Check your connection and try again.", {
            type: "error",
            durationMs: 4200,
          });
          return {
            ok: false,
            confirmed: true,
            error: translated.message || "Log out did not reach the server. Please try again.",
          };
        }
      }
      const prevUserId = normalizeText(store.getState().user?.id);
      if (typeof drafts?.purgeAllDrafts === "function") drafts.purgeAllDrafts();
      else drafts?.clearAllDrafts?.();
      store.purgeUserLocalStorage?.(prevUserId);
      store.clearSession();
      try {
        onLogout?.({ userId: prevUserId });
      } catch {
        // Ignore callback errors
      }
      render();
      emitStateChange();
      return { ok: true, confirmed: true };
    } finally {
      logoutInFlight = false;
    }
  }

  function handleWindowResize() {
    if (destroyed) return;
    const width = Number(win?.innerWidth) || 0;
    if (width >= 960 && store.getState().mobileDrawerOpen) {
      closeMobileDrawerInternal();
      render();
    }
  }

  function handlePageHide() {
    const state = store.getState();
    const targetTempId = normalizeText(
      activeTempId || (state.isTemporary ? state.tempId || state.cid : ""),
    );
    if (targetTempId) {
      void disposeActiveTempChat({
        tempId: targetTempId,
        reason: "pagehide",
        useBeacon: true,
      });
    }
  }

  function renderTempBanner(targetHost = null) {
    const host = targetHost || bannerHostEl || inlineBannerHostEl;
    if (!host || !doc || typeof doc.createElement !== "function") return null;
    host.innerHTML = "";

    const state = store.getState();
    if (!state.isTemporary || state.view !== "chat") {
      host.hidden = true;
      return null;
    }

    host.hidden = false;
    const banner = doc.createElement("div");
    banner.className = "gem-ws-temp-banner";
    banner.setAttribute("role", "status");
    banner.setAttribute("data-temp-chat-banner", "true");
    banner.setAttribute("data-temp-id", state.tempId || activeTempId || "");

    const left = doc.createElement("div");
    left.className = "gem-ws-temp-banner-main";

    const badgeIcon = doc.createElement("span");
    badgeIcon.className = "gem-ws-temp-banner-icon";
    setIconHtml(badgeIcon, Icons.tempChat);

    const textEl = doc.createElement("span");
    textEl.className = "gem-ws-temp-banner-text";
    textEl.textContent = UI_COPY.emptyStates.tempChatBanner;

    left.appendChild(badgeIcon);
    left.appendChild(textEl);

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "gem-ws-temp-banner-close";
    closeBtn.setAttribute("data-temp-banner-close", "true");
    closeBtn.setAttribute("aria-label", UI_COPY.workspace.close);
    const closeLabel = doc.createElement("span");
    closeLabel.textContent = UI_COPY.workspace.close;
    const closeIcon = doc.createElement("span");
    closeIcon.className = "gem-ws-icon";
    setIconHtml(closeIcon, Icons.close);
    closeBtn.appendChild(closeLabel);
    closeBtn.appendChild(closeIcon);
    closeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      void exitTempChat({ reason: "banner_close" });
    });

    banner.appendChild(left);
    banner.appendChild(closeBtn);
    host.appendChild(banner);
    return banner;
  }

  function renderConversationRow(item, isPinned, activeCid) {
    const row = doc.createElement("div");
    const isActive = !store.getState().isTemporary && store.getState().view === "chat" && activeCid === item.cid;
    row.className = isActive ? "gem-ws-conv-item is-active" : "gem-ws-conv-item";
    row.setAttribute("data-cid", item.cid);
    row.setAttribute("data-pinned", isPinned ? "true" : "false");

    const selectBtn = doc.createElement("button");
    selectBtn.type = "button";
    selectBtn.className = "gem-ws-conv-select";
    selectBtn.setAttribute("data-conv-select", item.cid);
    selectBtn.setAttribute("title", item.title);

    if (isPinned) {
      const pinIcon = doc.createElement("span");
      pinIcon.className = "gem-ws-conv-pin-badge";
      setIconHtml(pinIcon, Icons.pin);
      selectBtn.appendChild(pinIcon);
    }

    const titleSpan = doc.createElement("span");
    titleSpan.className = "gem-ws-conv-title";
    titleSpan.textContent = item.title;
    selectBtn.appendChild(titleSpan);

    const curState = store.getState();
    const activeTarget = String(curState?.activeSlotTarget || curState?.user?.slotId || "").trim();
    const itemOriginSlot = String(item.originSlotId || "").trim();
    if (itemOriginSlot && activeTarget && itemOriginSlot !== activeTarget) {
      const allowedList = Array.isArray(curState?.allowedSlots) ? curState.allowedSlots : [];
      const match = allowedList.find((s) => {
        const t = String(s?.target || "").trim();
        return t === itemOriginSlot || t === `local:${itemOriginSlot}`;
      });
      const slotLabel = String(match?.name || "").trim();
      if (slotLabel) {
        const slotPill = doc.createElement("span");
        slotPill.className = "gem-ws-conv-slot-pill";
        slotPill.setAttribute("data-origin-slot", itemOriginSlot);
        slotPill.textContent = slotLabel;
        selectBtn.appendChild(slotPill);
      }
    }

    selectBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      void selectConversation(item.cid);
    });

    row.appendChild(selectBtn);

    if (item.pendingConfirmation) {
      const flagBadge = doc.createElement("span");
      flagBadge.className = "gem-ws-conv-flag-badge";
      flagBadge.setAttribute("title", "Waiting for confirmation");
      setIconHtml(
        flagBadge,
        `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4v17"/><path d="M5 4h11l-2.2 4.5L16 13H5"/></svg>`,
      );
      row.appendChild(flagBadge);
    } else if (item.isGenerating) {
      const spinBadge = doc.createElement("span");
      spinBadge.className = "gem-ws-conv-spin-badge";
      setIconHtml(spinBadge, Icons.spinnerRing);
      row.appendChild(spinBadge);
    }

    const menuBtn = doc.createElement("button");
    menuBtn.type = "button";
    menuBtn.className = "gem-ws-conv-menu-btn";
    menuBtn.setAttribute("aria-label", `${item.title} actions menu`);
    menuBtn.setAttribute("data-conv-menu-trigger", item.cid);
    setIconHtml(menuBtn, Icons.dotsVertical);
    menuBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      openConversationMenu(item.cid, menuBtn);
    });

    row.appendChild(menuBtn);
    return row;
  }

  function render() {
    if (destroyed || !doc || typeof doc.createElement !== "function") return;
    renderTempBanner();

    if (!containerEl) return;
    const state = store.getState();
    const collapsed = Boolean(state.sidebarCollapsed);
    const mobileOpen = Boolean(state.mobileDrawerOpen);
    const visibleNav = getVisibleNavItems(state.user);
    const searching = isSearchActive(state);
    syncSearchOverrideLifecycle(searching);
    const partitioned = partitionConversations(
      state.pinnedConversations,
      state.conversations,
      { query: state.conversationsQuery, now: nowFn() },
    );

    const prevActive = doc.activeElement;
    const wasSearchFocused = Boolean(
      prevActive &&
        (prevActive === searchInputEl ||
          prevActive.getAttribute?.("data-sidebar-search") === "true"),
    );
    const focusedToggleKey = prevActive?.getAttribute?.("data-section-toggle") || "";
    const prevSelStart = wasSearchFocused ? prevActive.selectionStart : null;
    const prevSelEnd = wasSearchFocused ? prevActive.selectionEnd : null;

    // Keep the <aside> and backdrop nodes persistent; only toggle .is-collapsed / .is-mobile-open in place for smooth desktop/mobile expand-collapse animation
    const shellMounted = Boolean(
      rootEl && scrimEl && rootEl.parentNode === containerEl && scrimEl.parentNode === containerEl
    );
    if (!shellMounted) {
      containerEl.innerHTML = "";
      scrimEl = doc.createElement("div");
      scrimEl.className = "gem-ws-sidebar-scrim";
      scrimEl.setAttribute("data-overlay-backdrop", SIDEBAR_DRAWER_OVERLAY_ID);
      scrimEl.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        setMobileDrawerOpen(false);
      });

      rootEl = doc.createElement("aside");
      rootEl.className = "gem-ws-sidebar";
      rootEl.setAttribute("aria-label", "Gemini main navigation");

      containerEl.appendChild(scrimEl);
      containerEl.appendChild(rootEl);
    }

    scrimEl.className = mobileOpen ? "gem-ws-sidebar-scrim is-open" : "gem-ws-sidebar-scrim";
    scrimEl.setAttribute("aria-hidden", mobileOpen ? "false" : "true");

    const prevScrollTop =
      scrollAreaEl && Number.isFinite(Number(scrollAreaEl.scrollTop)) ? Number(scrollAreaEl.scrollTop) : 0;

    rootEl.className = [
      "gem-ws-sidebar",
      collapsed ? "is-collapsed" : "",
      mobileOpen ? "is-mobile-open" : "",
    ]
      .filter(Boolean)
      .join(" ");
    rootEl.setAttribute("data-collapsed", collapsed ? "true" : "false");
    rootEl.innerHTML = "";
    lastSidebarStoreSig = computeSidebarStoreSignature(state);
    lastSidebarStructureSig = computeSidebarStructureSignature(state);

    // Top bar: expanded shows Gemini on the left + search/collapse on the right; collapsed shows the sparkle button on top (click to expand, 1:1 with off_desk_sidebar_collapsed.png)
    const topBar = doc.createElement("div");
    topBar.className = "gem-ws-sidebar-top";

    const brand = doc.createElement("button");
    brand.type = "button";
    brand.className = "gem-ws-sidebar-brand";
    brand.setAttribute("aria-label", collapsed ? UI_COPY.nav.expandSidebar : "Gemini");
    brand.addEventListener("click", () => {
      if (collapsed && !mobileOpen) {
        toggleCollapse();
      } else {
        void navigateToView("chat");
      }
    });
    const brandIcon = doc.createElement("span");
    brandIcon.className = "gem-ws-brand-sparkle";
    setIconHtml(brandIcon, geminiSparkleSvg(20));
    const brandText = doc.createElement("span");
    brandText.className = "gem-ws-brand-name";
    brandText.textContent = "Gemini";
    brand.appendChild(brandIcon);
    brand.appendChild(brandText);

    const topIcons = doc.createElement("div");
    topIcons.className = "gem-ws-top-icons";

    const searchToggleBtn = doc.createElement("button");
    searchToggleBtn.type = "button";
    const isSearchOpen = searchExpanded || Boolean(normalizeText(state.conversationsQuery));
    searchToggleBtn.className = isSearchOpen
      ? "gem-ws-icon-btn gem-ws-search-toggle-btn is-active"
      : "gem-ws-icon-btn gem-ws-search-toggle-btn";
    searchToggleBtn.setAttribute("aria-label", UI_COPY.nav.searchChats);
    searchToggleBtn.setAttribute("title", UI_COPY.nav.searchChats);
    searchToggleBtn.setAttribute("data-sidebar-action", "toggle-search");
    setIconHtml(searchToggleBtn, Icons.search);
    searchToggleBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      if (collapsed) {
        store.setSidebarCollapsed(false);
        searchExpanded = true;
      } else {
        searchExpanded = !searchExpanded;
      }
      render();
      if (searchExpanded && searchInputEl) {
        searchInputEl.focus?.();
      }
    });

    const toggleBtn = doc.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "gem-ws-icon-btn gem-ws-collapse-btn";
    const collapseLabel = collapsed ? UI_COPY.nav.expandSidebar : UI_COPY.nav.collapseSidebar;
    toggleBtn.setAttribute("aria-label", collapseLabel);
    toggleBtn.setAttribute("title", collapseLabel);
    toggleBtn.setAttribute("data-sidebar-action", "toggle-collapse");
    const desktopIco = doc.createElement("span");
    desktopIco.className = "gem-ws-collapse-ico-desktop";
    setIconHtml(desktopIco, Icons.sidebarToggle);
    const mobileCloseIco = doc.createElement("span");
    mobileCloseIco.className = "gem-ws-collapse-ico-mobile";
    setIconHtml(mobileCloseIco, Icons.close);
    toggleBtn.appendChild(desktopIco);
    toggleBtn.appendChild(mobileCloseIco);
    toggleBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      if (store.getState().mobileDrawerOpen) {
        setMobileDrawerOpen(false);
      } else {
        toggleCollapse();
      }
    });

    const brandGroup = doc.createElement("div");
    brandGroup.className = "gem-ws-brand-group";
    brandGroup.appendChild(brand);

    topIcons.appendChild(searchToggleBtn);
    topIcons.appendChild(toggleBtn);
    topBar.appendChild(brandGroup);
    topBar.appendChild(topIcons);

    // Core action row: single-line New chat pill (desktop temporary chat lives in the top-right bar; DOM kept for the mobile drawer and self-tests)
    const primaryActions = doc.createElement("div");
    primaryActions.className = "gem-ws-primary-actions";

    const isNewChatActive = state.view === "chat" && !state.cid && !state.isTemporary;
    const newChatBtn = doc.createElement("button");
    newChatBtn.type = "button";
    newChatBtn.className = isNewChatActive
      ? "gem-ws-new-chat-btn is-active"
      : "gem-ws-new-chat-btn";
    newChatBtn.setAttribute("data-sidebar-action", "new-chat");
    const newChatIcon = doc.createElement("span");
    newChatIcon.className = "gem-ws-icon";
    setIconHtml(newChatIcon, Icons.newChat);
    const newChatLabel = doc.createElement("span");
    newChatLabel.className = "gem-ws-nav-label";
    newChatLabel.textContent = UI_COPY.nav.newChat;
    newChatBtn.appendChild(newChatIcon);
    newChatBtn.appendChild(newChatLabel);
    newChatBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      void startNewChat();
    });

    const tempChatBtn = doc.createElement("button");
    tempChatBtn.type = "button";
    tempChatBtn.className = state.isTemporary
      ? "gem-ws-temp-chat-btn is-active"
      : "gem-ws-temp-chat-btn";
    tempChatBtn.setAttribute("data-sidebar-action", "temp-chat");
    tempChatBtn.setAttribute("aria-label", UI_COPY.nav.tempChat);
    tempChatBtn.setAttribute("title", UI_COPY.nav.tempChat);
    const tempIcon = doc.createElement("span");
    tempIcon.className = "gem-ws-icon";
    setIconHtml(tempIcon, Icons.tempChat);
    const tempLabel = doc.createElement("span");
    tempLabel.className = "gem-ws-temp-label";
    tempLabel.textContent = UI_COPY.nav.tempChat;
    tempChatBtn.appendChild(tempIcon);
    tempChatBtn.appendChild(tempLabel);
    tempChatBtn.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      void enterTempChat();
    });

    primaryActions.appendChild(newChatBtn);
    primaryActions.appendChild(tempChatBtn);

    // Embedded temporary-banner fallback slot (when no external bannerContainer is provided)
    inlineBannerHostEl = doc.createElement("div");
    inlineBannerHostEl.className = "gem-ws-inline-temp-banner-host";
    if (!bannerHostEl) {
      renderTempBanner(inlineBannerHostEl);
    } else {
      inlineBannerHostEl.hidden = true;
    }

    // Search chats (expands when the top-bar search icon is clicked or a keyword exists)
    const searchWrap = doc.createElement("div");
    searchWrap.className = isSearchOpen ? "gem-ws-search is-expanded" : "gem-ws-search";
    const searchIcon = doc.createElement("span");
    searchIcon.className = "gem-ws-search-icon";
    setIconHtml(searchIcon, Icons.search);
    const searchInput = doc.createElement("input");
    searchInput.type = "search";
    searchInput.className = "gem-ws-search-input";
    searchInput.value = state.conversationsQuery || "";
    searchInput.setAttribute("placeholder", UI_COPY.nav.searchChats);
    searchInput.setAttribute("aria-label", UI_COPY.nav.searchChats);
    searchInput.setAttribute("data-sidebar-search", "true");
    searchInput.addEventListener("input", (ev) => {
      const val = ev?.target?.value ?? searchInput.value ?? "";
      void setSearchQuery(val);
    });
    searchInputEl = searchInput;
    searchWrap.appendChild(searchIcon);
    searchWrap.appendChild(searchInput);

    const navList = doc.createElement("nav");
    navList.className = "gem-ws-nav-list";
    navList.setAttribute("aria-label", "Workspace features");

    const buildNavButton = (item, customLabel = "", customIcon = "") => {
      const btn = doc.createElement("button");
      btn.type = "button";
      const isActive = state.view === item.targetView;
      btn.className = isActive ? "gem-ws-nav-item is-active" : "gem-ws-nav-item";
      btn.setAttribute("data-nav-key", item.key);
      btn.setAttribute("data-target-view", item.targetView);
      btn.setAttribute("title", item.label);

      const iconSpan = doc.createElement("span");
      iconSpan.className = "gem-ws-icon";
      setIconHtml(iconSpan, customIcon || Icons[item.icon] || Icons.sparkleOutline);
      const labelSpan = doc.createElement("span");
      labelSpan.className = "gem-ws-nav-label";
      labelSpan.textContent = customLabel || item.label;

      btn.appendChild(iconSpan);
      btn.appendChild(labelSpan);
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void navigateToView(item.key);
      });
      return btn;
    };

    for (const item of visibleNav) {
      navList.appendChild(buildNavButton(item));
    }


    // History scroll area: pinned + collapsible Recent & Earlier + skeleton/empty + pagination and error retry bar
    const scrollArea = doc.createElement("div");
    scrollArea.className = "gem-ws-conv-scroll";

    if (partitioned.pinned.length > 0) {
      const pinnedSec = doc.createElement("section");
      pinnedSec.className = "gem-ws-conv-section";
      pinnedSec.setAttribute("data-section", "pinned");
      const heading = doc.createElement("h4");
      heading.className = "gem-ws-section-title gem-ws-section-static-title";
      heading.textContent = UI_COPY.nav.pinnedSection;
      pinnedSec.appendChild(heading);

      const pinnedBody = doc.createElement("div");
      pinnedBody.className = "gem-ws-section-body";
      pinnedBody.setAttribute("role", "group");
      pinnedBody.setAttribute("aria-label", UI_COPY.nav.pinnedSection);
      for (const item of partitioned.pinned) {
        pinnedBody.appendChild(renderConversationRow(item, true, state.cid));
      }
      pinnedSec.appendChild(pinnedBody);
      scrollArea.appendChild(pinnedSec);
    }

    const activeChatCid = !state.isTemporary && state.view === "chat" && state.cid ? state.cid : "";
    const renderCollapsibleHistorySection = (sectionKey, label, items) => {
      const isCollapsed = isSectionEffectiveCollapsed(sectionKey, state);
      const hasActiveInside = Boolean(
        isCollapsed && activeChatCid && items.some((it) => it.cid === activeChatCid),
      );
      const bodyId = `gem-ws-sec-${instanceId}-${sectionKey}`;

      const sec = doc.createElement("section");
      sec.className = "gem-ws-conv-section";
      sec.setAttribute("data-section", sectionKey);
      sec.setAttribute("data-collapsed", isCollapsed ? "true" : "false");

      const heading = doc.createElement("h4");
      heading.className = "gem-ws-section-heading";

      const toggleBtn = doc.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = hasActiveInside
        ? "gem-ws-section-toggle has-active-conv"
        : "gem-ws-section-toggle";
      toggleBtn.setAttribute("data-section-toggle", sectionKey);
      toggleBtn.setAttribute("data-has-active", hasActiveInside ? "true" : "false");
      toggleBtn.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
      toggleBtn.setAttribute("aria-controls", bodyId);
      if (hasActiveInside) {
        toggleBtn.setAttribute("title", "Contains current chat");
      }

      const labelSpan = doc.createElement("span");
      labelSpan.className = "gem-ws-section-label";
      labelSpan.textContent = label;

      const srNote = doc.createElement("span");
      srNote.className = "gem-ws-sr-only";
      srNote.textContent = hasActiveInside ? " (contains current chat)" : "";

      const trail = doc.createElement("span");
      trail.className = "gem-ws-section-trail";

      const activeDot = doc.createElement("span");
      activeDot.className = "gem-ws-section-active-dot";
      activeDot.setAttribute("aria-hidden", "true");
      activeDot.hidden = !hasActiveInside;

      const chev = doc.createElement("span");
      chev.className = "gem-ws-section-chev";
      chev.setAttribute("aria-hidden", "true");
      setIconHtml(chev, Icons.chevronDown);

      trail.appendChild(activeDot);
      trail.appendChild(chev);
      toggleBtn.appendChild(labelSpan);
      toggleBtn.appendChild(srNote);
      toggleBtn.appendChild(trail);
      toggleBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        toggleSectionCollapsed(sectionKey);
      });

      heading.appendChild(toggleBtn);
      sec.appendChild(heading);

      const body = doc.createElement("div");
      body.className = "gem-ws-section-body";
      body.id = bodyId;
      body.setAttribute("id", bodyId);
      body.setAttribute("role", "group");
      body.setAttribute("aria-label", label);
      body.hidden = isCollapsed;
      if (!isCollapsed) {
        for (const item of items) {
          body.appendChild(renderConversationRow(item, false, state.cid));
        }
      }
      sec.appendChild(body);
      scrollArea.appendChild(sec);
    };

    if (partitioned.recent.length > 0) {
      renderCollapsibleHistorySection("recent", UI_COPY.nav.recentSection, partitioned.recent);
    }
    if (partitioned.earlier.length > 0) {
      renderCollapsibleHistorySection("earlier", UI_COPY.nav.earlierSection, partitioned.earlier);
    }

    if (partitioned.total === 0) {
      if (state.conversationsLoading) {
        const skel = doc.createElement("div");
        skel.className = "gem-ws-conv-skeleton";
        skel.setAttribute("data-sidebar-skeleton", "true");
        skel.setAttribute("role", "status");
        skel.setAttribute("aria-busy", "true");
        skel.setAttribute("aria-label", UI_COPY.nav.loadingChats);

        const skelHead = doc.createElement("div");
        skelHead.className = "gem-ws-conv-skeleton-head";
        skel.appendChild(skelHead);

        for (const pct of ["78%", "62%", "84%", "54%"]) {
          const skelRow = doc.createElement("div");
          skelRow.className = "gem-ws-conv-skeleton-row";
          const skelBar = doc.createElement("span");
          skelBar.className = "gem-ws-conv-skeleton-bar";
          skelBar.style?.setProperty?.("width", pct);
          skelRow.appendChild(skelBar);
          skel.appendChild(skelRow);
        }
        scrollArea.appendChild(skel);
      } else {
        const emptyEl = doc.createElement("p");
        emptyEl.className = "gem-ws-conv-empty";
        emptyEl.setAttribute("data-sidebar-empty", searching ? "search" : "history");
        emptyEl.textContent = searching
          ? UI_COPY.emptyStates.noSearchMatch
          : UI_COPY.emptyStates.noHistory;
        scrollArea.appendChild(emptyEl);
      }
    }

    // Bottom cursor pagination and gentle error retry bar (pagination failures keep the existing list)
    const activeErr = paginationError || listError;
    if (activeErr) {
      const errStrip = doc.createElement("div");
      errStrip.className = "gem-ws-error-strip gem-ws-error-strip--compact";
      errStrip.setAttribute("role", "alert");
      errStrip.setAttribute("data-sidebar-pagination-error", "true");

      const errMsg = doc.createElement("span");
      errMsg.className = "gem-ws-error-text";
      errMsg.textContent = activeErr.message || UI_COPY.feedback.serviceUnavailable;

      const retryBtn = doc.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "gem-ws-retry-btn";
      retryBtn.setAttribute("data-sidebar-retry", "true");
      retryBtn.textContent = UI_COPY.feedback.clickToRetry;
      retryBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void retryLoadMore();
      });

      errStrip.appendChild(errMsg);
      errStrip.appendChild(retryBtn);
      scrollArea.appendChild(errStrip);
    }

    const tailSectionExpanded =
      partitioned.earlier.length > 0
        ? !isSectionEffectiveCollapsed("earlier", state)
        : !isSectionEffectiveCollapsed("recent", state);
    if (state.conversationsHasMore && state.conversationsCursor && tailSectionExpanded) {
      const moreBtn = doc.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "gem-ws-load-more-btn";
      moreBtn.setAttribute("data-sidebar-load-more", "true");
      moreBtn.disabled = loadingMore || state.conversationsLoading;
      moreBtn.textContent = UI_COPY.nav.loadMoreChats;
      moreBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void loadMoreConversations();
      });
      scrollArea.appendChild(moreBtn);
    }

    // Bottom: halo avatar + account/tier (inert, left) and gear/Log out
    // (right). Theme adjustment lives only in the chat-page avatar popover.
    const footer = doc.createElement("div");
    footer.className = "gem-ws-sidebar-footer";

    const footerRow = doc.createElement("div");
    footerRow.className = "gem-ws-footer-actions";

    const displayName =
      normalizeText(state.user?.username) ||
      normalizeText(state.slotStatus?.googleDisplayName) ||
      normalizeText(state.slotStatus?.health?.googleDisplayName) ||
      "Gemini User";
    // Authoritative server-provided Google plan label (Pro/Ultra/Free/Plus).
    const tierText =
      accountTierLabel(state.slotStatus?.accountTier) ||
      accountTierLabel(state.slotStatus?.googleTier) ||
      accountTierLabel(state.slotStatus?.health?.googleTier) ||
      "";
    const avatarInitial = (displayName[0] || "G").toUpperCase();
    const avatarStreamUrl =
      normalizeText(state.slotStatus?.googleAvatarStreamUrl) ||
      normalizeText(state.slotStatus?.health?.googleAvatarStreamUrl) ||
      "";

    const profileLeft = doc.createElement("button");
    profileLeft.type = "button";
    profileLeft.className = "gem-ws-profile-left";
    profileLeft.setAttribute("data-sidebar-action", "quota-workspace");
    profileLeft.setAttribute("aria-label", "Usage and workspace");
    profileLeft.setAttribute("title", "Usage and workspace");
    profileLeft.addEventListener("click", (ev) => {
      ev.stopPropagation?.();
      openSettingsMenu(profileLeft, { includeTheme: false });
    });
    const avatarEl = doc.createElement("span");
    avatarEl.className = avatarStreamUrl
      ? "gem-ws-profile-avatar has-img"
      : "gem-ws-profile-avatar";
    if (avatarStreamUrl) {
      const avatarImg = doc.createElement("img");
      avatarImg.draggable = false;
      avatarImg.className = "gem-ws-profile-avatar-img";
      avatarImg.src = avatarStreamUrl;
      avatarImg.alt = "";
      avatarImg.addEventListener("error", () => {
        avatarImg.remove?.();
        avatarEl.classList?.remove?.("has-img");
        avatarEl.textContent = avatarInitial;
      });
      avatarEl.appendChild(avatarImg);
    } else {
      avatarEl.textContent = avatarInitial;
    }
    const metaCol = doc.createElement("span");
    metaCol.className = "gem-ws-profile-meta gem-ws-nav-label";
    const nameLine = doc.createElement("span");
    nameLine.className = "gem-ws-profile-name";
    nameLine.textContent = displayName;
    const tierLine = doc.createElement("span");
    tierLine.className = "gem-ws-profile-tier";
    tierLine.textContent = tierText;
    metaCol.appendChild(nameLine);
    if (tierText) metaCol.appendChild(tierLine);
    // Google Pro rainbow halo ring, same as the top-right avatar.
    const avatarRing = doc.createElement("span");
    avatarRing.className = "gem-ws-profile-avatar-ring";
    avatarRing.appendChild(avatarEl);
    profileLeft.appendChild(avatarRing);
    profileLeft.appendChild(metaCol);

    footerRow.appendChild(profileLeft);

    // Right side, vertically centered with the halo avatar + name: admin
    // gear (unchanged) and a visible Log out pill for every signed-in user.
    // The profile block stays inert; only these buttons are interactive.
    const footerRight = doc.createElement("div");
    footerRight.className = "gem-ws-footer-right";
    if (isAdminRole(state.user)) {
      const settingsBtn = doc.createElement("button");
      settingsBtn.type = "button";
      settingsBtn.className = "gem-ws-icon-btn gem-ws-footer-gear-btn";
      settingsBtn.setAttribute("data-sidebar-action", "settings-menu");
      settingsBtn.setAttribute("aria-label", "Settings and account");
      settingsBtn.setAttribute("title", "Settings and account");
      const gearIcon = doc.createElement("span");
      gearIcon.className = "gem-ws-icon";
      setIconHtml(gearIcon, Icons.gear);
      settingsBtn.appendChild(gearIcon);
      const openSidebarSettings = (ev) => {
        ev.stopPropagation?.();
        openSettingsMenu(settingsBtn, { includeTheme: false });
      };
      settingsBtn.addEventListener("click", openSidebarSettings);
      footerRight.appendChild(settingsBtn);
    }
    if (state.user) {
      const logoutBtn = doc.createElement("button");
      logoutBtn.type = "button";
      logoutBtn.className = "gem-ws-footer-btn gem-ws-footer-btn--logout gem-ws-footer-logout-btn";
      logoutBtn.setAttribute("data-sidebar-action", "logout");
      logoutBtn.setAttribute("data-footer-logout", "true");
      logoutBtn.setAttribute("title", UI_COPY.nav.logout);
      logoutBtn.setAttribute("aria-label", "Log out of this account");
      const logoutIcon = doc.createElement("span");
      logoutIcon.className = "gem-ws-icon";
      setIconHtml(logoutIcon, Icons.logout);
      const logoutText = doc.createElement("span");
      logoutText.className = "gem-ws-nav-label gem-ws-footer-logout-label";
      logoutText.textContent = UI_COPY.nav.logout;
      logoutBtn.appendChild(logoutIcon);
      logoutBtn.appendChild(logoutText);
      logoutBtn.addEventListener("click", (ev) => {
        ev.stopPropagation?.();
        void logout({ returnFocusTo: logoutBtn });
      });
      footerRight.appendChild(logoutBtn);
    }
    if (footerRight.children.length > 0) footerRow.appendChild(footerRight);

    footer.appendChild(footerRow);

    rootEl.appendChild(topBar);
    rootEl.appendChild(primaryActions);
    rootEl.appendChild(inlineBannerHostEl);
    rootEl.appendChild(searchWrap);
    if (visibleNav.length > 0) rootEl.appendChild(navList);
    rootEl.appendChild(scrollArea);
    rootEl.appendChild(footer);
    scrollAreaEl = scrollArea;
    if (prevScrollTop > 0) {
      scrollAreaEl.scrollTop = prevScrollTop;
    }

    if (wasSearchFocused && searchInputEl) {
      searchInputEl.focus?.();
      if (
        typeof searchInputEl.setSelectionRange === "function" &&
        Number.isInteger(prevSelStart) &&
        Number.isInteger(prevSelEnd)
      ) {
        try {
          searchInputEl.setSelectionRange(prevSelStart, prevSelEnd);
        } catch {
          // Ignore selection-restore errors for non-text controls
        }
      }
    } else if (focusedToggleKey) {
      rootEl.querySelector?.(`[data-section-toggle="${focusedToggleKey}"]`)?.focus?.();
    }
  }

  async function mount(nextContainer = null, nextBanner = null) {
    if (destroyed) return;
    if (nextContainer) containerEl = nextContainer;
    if (nextBanner) bannerHostEl = nextBanner;

    syncActiveTempFromStore(store.getState());

    if (!unsubscribeStore) {
      unsubscribeStore = store.subscribe((nextState) => {
        if (destroyed) return;
        const wasTemp = prevStoreIsTemporary;
        const oldTempId = prevStoreTempId;
        const nowTemp = Boolean(nextState.isTemporary);
        const newTempId = nowTemp ? normalizeText(nextState.tempId || nextState.cid) : "";
        const leftTempToOtherView = nowTemp && nextState.view !== "chat";

        // When external state switches away from a temporary chat, destroy it idempotently without blocking
        if (wasTemp && oldTempId && (!nowTemp || newTempId !== oldTempId || nextState.view !== "chat")) {
          void disposeActiveTempChat({ tempId: oldTempId, reason: "route_or_chat_leave" });
        }

        if (leftTempToOtherView) {
          prevStoreIsTemporary = false;
          prevStoreTempId = "";
          activeTempId = "";
          store.setActiveConversation("", { isTemporary: false, tempId: null });
          return;
        }

        if (nowTemp && newTempId && nextState.view === "chat") {
          activeTempId = newTempId;
          drafts?.markTemporary?.(newTempId);
        } else if (!nowTemp) {
          activeTempId = "";
        }
        prevStoreIsTemporary = nowTemp && nextState.view === "chat";
        prevStoreTempId = nowTemp && nextState.view === "chat" ? newTempId : "";

        // Update only when state the sidebar cares about changes; view/cid highlight changes just toggle .is-active in place (never rebuild DOM and swallow fast clicks)
        const nextSig = computeSidebarStoreSignature(nextState);
        if (nextSig !== lastSidebarStoreSig) {
          const nextStructSig = computeSidebarStructureSignature(nextState);
          if (nextStructSig === lastSidebarStructureSig && syncActiveHighlightsInPlace(nextState)) {
            lastSidebarStoreSig = nextSig;
          } else {
            render();
          }
        }
      });
    }

    if (!pagehideBound && win && typeof win.addEventListener === "function") {
      win.addEventListener("pagehide", handlePageHide);
      pagehideBound = true;
    }
    if (!resizeBound && win && typeof win.addEventListener === "function") {
      win.addEventListener("resize", handleWindowResize);
      resizeBound = true;
    }
    if (!storageBound && win && typeof win.addEventListener === "function") {
      win.addEventListener("storage", handleWindowStorage);
      storageBound = true;
    }

    mounted = true;
    render();
    if (autoLoad) {
      await loadConversations();
    }
  }

  function getState() {
    const s = store.getState();
    const partitioned = partitionConversations(
      s.pinnedConversations,
      s.conversations,
      { query: s.conversationsQuery, now: nowFn() },
    );
    return Object.freeze({
      mounted,
      destroyed,
      view: s.view,
      cid: s.cid,
      isTemporary: Boolean(s.isTemporary),
      tempId: s.isTemporary ? s.tempId || activeTempId || null : null,
      sidebarCollapsed: Boolean(s.sidebarCollapsed),
      mobileDrawerOpen: Boolean(s.mobileDrawerOpen),
      themeMode: s.themeMode,
      resolvedTheme: s.resolvedTheme,
      role: getRole(),
      visibleNavKeys: Object.freeze(getVisibleNavItems(s.user).map((i) => i.key)),
      pinnedCount: partitioned.pinned.length,
      recentCount: partitioned.recent.length,
      earlierCount: partitioned.earlier.length,
      totalCount: partitioned.total,
      recentCollapsed: isSectionEffectiveCollapsed("recent", s),
      earlierCollapsed: isSectionEffectiveCollapsed("earlier", s),
      hasMore: Boolean(s.conversationsHasMore),
      cursor: s.conversationsCursor ?? null,
      query: s.conversationsQuery,
      loading: Boolean(s.conversationsLoading),
      loadingMore,
      paginationError: paginationError ? { ...paginationError } : null,
      listError: listError ? { ...listError } : null,
      openMenuCid,
      renameTargetCid,
      settingsMenuOpen,
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    logoutInFlight = false;
    // Never leave a dangling confirm dialog behind on shell teardown.
    void overlays?.closeByType?.(OVERLAY_TYPES.CONFIRM, "destroy");
    listRequestSeq += 1;
    paginationSeq += 1;
    inFlightPagination = false;
    loadingMore = false;
    clearSearchTimer(true);
    searchInputEl = null;
    closeConversationMenu();
    closeSettingsMenu();
    closeRenameModal();
    closeSlotSwitchModal();
    if (overlays?.has?.(SIDEBAR_DRAWER_OVERLAY_ID)) {
      overlays.unregister(SIDEBAR_DRAWER_OVERLAY_ID);
    }
    if (unsubscribeStore) {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    if (pagehideBound && win && typeof win.removeEventListener === "function") {
      win.removeEventListener("pagehide", handlePageHide);
      pagehideBound = false;
    }
    if (resizeBound && win && typeof win.removeEventListener === "function") {
      win.removeEventListener("resize", handleWindowResize);
      resizeBound = false;
    }
    if (storageBound && win && typeof win.removeEventListener === "function") {
      win.removeEventListener("storage", handleWindowStorage);
      storageBound = false;
    }
    if (containerEl) {
      containerEl.innerHTML = "";
    }
    if (bannerHostEl) {
      bannerHostEl.innerHTML = "";
    }
  }

  return {
    mount,
    render,
    renderTempBanner,
    loadConversations,
    loadMoreConversations,
    retryLoadMore,
    setSearchQuery,
    startNewChat,
    enterTempChat,
    exitTempChat,
    disposeActiveTempChat,
    selectConversation,
    navigateToView,
    toggleCollapse,
    toggleSectionCollapsed,
    setMobileDrawerOpen,
    openConversationMenu,
    closeConversationMenu,
    openRenameModal,
    closeRenameModal,
    openSlotSwitchModal,
    closeSlotSwitchModal,
    renameConversation,
    togglePinConversation,
    deleteConversation,
    evictConversation,
    isRecentlyDeleted,
    setThemeMode,
    openSettingsMenu,
    closeSettingsMenu,
    logout,
    handlePageHide,
    getState,
    destroy,
  };
}
