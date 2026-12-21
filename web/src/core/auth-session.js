/**
 * Auth-epoch anti-leak primitives (account isolation phase 3).
 *
 * Every authenticated "era" of this tab carries a random epoch in
 * sessionStorage (`gem_auth_epoch`), mirrored into the URL as `?s=<epoch>`
 * and into `history.state.authEpoch`. Login and logout both rotate the
 * epoch and hard-replace the document, so any history entry left behind by
 * a previous account carries a different epoch. Boot, popstate/hashchange
 * and pageshow compare the entry's epoch against the active one and, on
 * mismatch, replace to a clean route WITHOUT rendering or fetching the
 * previous account's conversation.
 *
 * The latest transition is also mirrored to localStorage
 * (`gem_auth_epoch_sync`) and broadcast on BroadcastChannel
 * (`gemini_auth_session`) so sibling tabs wipe themselves immediately when
 * another tab logs out or switches accounts. The sync mirror is only ever
 * written on a login/logout transition (never at boot), so opening a fresh
 * tab cannot bounce tabs that are already open.
 */

export const AUTH_EPOCH_KEY = "gem_auth_epoch";
export const AUTH_EPOCH_SYNC_KEY = "gem_auth_epoch_sync";
export const AUTH_BROADCAST_CHANNEL = "gemini_auth_session";
export const LOGIN_NOTICE_KEY = "gem_login_notice";

function cleanEpoch(value) {
  return String(value ?? "").trim();
}

export function generateAuthEpoch(cryptoImpl = globalThis.crypto ?? null) {
  if (cryptoImpl && typeof cryptoImpl.randomUUID === "function") {
    return cryptoImpl.randomUUID();
  }
  const rand = Math.random().toString(36).slice(2, 12);
  return `epoch-${Date.now().toString(36)}-${rand}`;
}

/** Extract the `?s=` epoch from a search string, full URL, or Location-like. */
export function getUrlAuthEpoch(input = "") {
  const raw =
    input && typeof input === "object"
      ? String(input.search ?? input.href ?? "")
      : String(input ?? "");
  if (!raw) return "";
  try {
    const url = new URL(raw, "https://gemini.local");
    return cleanEpoch(url.searchParams.get("s"));
  } catch {
    const match = raw.match(/[?&]s=([^&#]+)/);
    if (!match) return "";
    try {
      return cleanEpoch(decodeURIComponent(match[1]));
    } catch {
      return cleanEpoch(match[1]);
    }
  }
}

/** Canonical epoch URL: `/?s=<epoch>#/chat` (hash defaults to clean chat). */
export function buildAuthEpochUrl(epoch, hash = "#/chat") {
  const cleanHash = String(hash || "#/chat").trim() || "#/chat";
  const normalizedHash = cleanHash.startsWith("#") ? cleanHash : `#${cleanHash}`;
  return `/?s=${encodeURIComponent(cleanEpoch(epoch))}${normalizedHash}`;
}

export function readSessionAuthEpoch(storage) {
  try {
    return cleanEpoch(storage?.getItem?.(AUTH_EPOCH_KEY));
  } catch {
    return "";
  }
}

export function writeSessionAuthEpoch(storage, epoch) {
  try {
    if (cleanEpoch(epoch)) storage?.setItem?.(AUTH_EPOCH_KEY, cleanEpoch(epoch));
    else storage?.removeItem?.(AUTH_EPOCH_KEY);
  } catch {
    // Private-mode storage failures must not block the transition itself;
    // the URL epoch still gates history entries for this document.
  }
}

/** Parse a sync-mirror / broadcast payload into { type, epoch, userId }. */
export function parseAuthSyncMessage(raw) {
  let data = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return null;
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object") return null;
  const epoch = cleanEpoch(data.epoch);
  const type = String(data.type ?? "").trim().toLowerCase();
  if (!epoch || (type !== "login" && type !== "logout" && type !== "slot")) return null;
  return {
    type,
    epoch,
    userId: String(data.userId ?? "").trim(),
    at: Number(data.at) || 0,
  };
}

/**
 * Per-(user, slot) storage scope identifier. Single-slot accounts keep their
 * plain `userId` key so existing browser-local drafts/prefs/media stay intact;
 * multi-slot accounts are scoped as `${userId}@${activeSlotTarget}`.
 */
export function clientScopeId(user, activeSlotTarget = "", allowedSlots = null) {
  const uid = String(typeof user === "string" ? user : (user?.id ?? "")).trim();
  if (!uid) return "";
  const target = String(activeSlotTarget || user?.activeSlotTarget || "").trim();
  if (!target) return uid;
  const slots = Array.isArray(allowedSlots)
    ? allowedSlots
    : (Array.isArray(user?.allowedSlots) ? user.allowedSlots : null);
  if (slots && slots.length <= 1) return uid;
  return `${uid}@${target}`;
}

export function readAuthSync(storage) {
  try {
    return parseAuthSyncMessage(storage?.getItem?.(AUTH_EPOCH_SYNC_KEY));
  } catch {
    return null;
  }
}

export function writeAuthSync(storage, message) {
  const parsed = parseAuthSyncMessage(message);
  if (!parsed) return null;
  try {
    storage?.setItem?.(
      AUTH_EPOCH_SYNC_KEY,
      JSON.stringify({ ...parsed, at: parsed.at || Date.now() }),
    );
  } catch {
    // BroadcastChannel still carries the transition when storage is blocked.
  }
  return parsed;
}

/**
 * Decide what boot should do with the epoch triple.
 * - session epoch present: URL must match it exactly, else the entry is a
 *   leftover from a previous account era -> stale (replace clean).
 * - no session epoch but a sync mirror exists (another tab already went
 *   through login/logout on this device): a URL epoch that differs from
 *   the mirror, or a missing URL epoch, is stale -> adopt the mirror epoch
 *   and replace clean. This is what stops a fresh tab / back-navigation
 *   from fetching the previous account's cid.
 * - no session, no mirror, URL epoch present: adopt it (first visit via a
 *   link that already carries an epoch).
 * - nothing anywhere: generate a fresh epoch and preserve the hash (very
 *   first visit; deep links still work before any account transition).
 */
export function decideBootAuthEpoch({
  urlEpoch = "",
  sessionEpoch = "",
  syncEpoch = "",
  generate = () => generateAuthEpoch(),
} = {}) {
  const url = cleanEpoch(urlEpoch);
  const session = cleanEpoch(sessionEpoch);
  const sync = cleanEpoch(syncEpoch);
  if (session) {
    if (url === session) return { action: "ok", epoch: session, preserveHash: true };
    return { action: "stale", epoch: session, preserveHash: false };
  }
  if (sync) {
    if (url === sync) return { action: "adopt-url", epoch: sync, preserveHash: true };
    return { action: "stale", epoch: sync, preserveHash: false };
  }
  if (url) return { action: "adopt-url", epoch: url, preserveHash: true };
  return { action: "generate", epoch: cleanEpoch(generate()), preserveHash: true };
}

/**
 * Same-document history gate: an entry is stale when its URL epoch or its
 * history.state epoch differs from the active epoch. A missing state epoch
 * alone is not stale (hash-only navigations keep the current entry state),
 * but a missing/mismatched URL epoch always is.
 */
export function isStaleHistoryEntry({ urlEpoch = "", stateEpoch = "", activeEpoch = "" } = {}) {
  const active = cleanEpoch(activeEpoch);
  if (!active) return false;
  if (cleanEpoch(urlEpoch) !== active) return true;
  const state = cleanEpoch(stateEpoch);
  return Boolean(state) && state !== active;
}

/**
 * Post-login landing is ALWAYS the clean home route. A pending hash saved
 * before login may belong to a previous account (`#/chat/<cidA>`, `#/admin`)
 * and is never honored.
 */
/**
 * What to do when navigation lands on a stale (previous-account) entry.
 * Traversal (Back/Forward) must SKIP the entry by continuing Back, so Back
 * from the new account's home exits the page instead of converting every
 * stale entry into another home entry the user has to back through one by
 * one (the stuck-at-home trap). The stale entry is never rendered/fetched
 * either way. Non-traversal landings (fresh tab, bookmark, manual hash)
 * replace clean in place. Callers arm a short fallback timer: if Back
 * cannot move (stack bottom), they sanitize in place instead.
 */
export function decideStaleEntryNavigation({ traversal = false } = {}) {
  return traversal ? "skip-back" : "replace-clean";
}

/**
 * Grace period before a skip-back falls back to sanitizing in place.
 * Back across a logout boundary is a cross-document navigation (the ?s=
 * epoch differs): the current document stays alive while the previous
 * entry loads, so a short timer fires mid-navigation, its replace()
 * cancels the Back, and the user loops on the login page forever.
 * Only fall back quickly when the Navigation API proves there is
 * nowhere to go back to; otherwise wait long enough for the traversal
 * to commit (pagehide cancels the timer in the caller).
 */
export function staleSkipFallbackDelayMs({ canGoBack = null } = {}) {
  return canGoBack === false ? 0 : 4000;
}

export function isBackForwardTraversal(perf = globalThis.performance ?? null) {
  try {
    const entries = perf?.getEntriesByType?.("navigation");
    return entries?.[0]?.type === "back_forward";
  } catch {
    return false;
  }
}

export function resolvePostLoginHash(_pendingHash = "", { nodeType = "master" } = {}) {
  return String(nodeType).toLowerCase() === "slave" ? "#/admin" : "#/chat";
}

/**
 * Cross-tab transition decision. Returns a replace instruction when a
 * sibling tab logged out (land on login) or logged in / switched accounts
 * (land on clean chat under the new epoch), or ignore for malformed /
 * already-applied messages.
 */
export function decideRemoteAuthTransition(message, { activeEpoch = "" } = {}) {
  const parsed = parseAuthSyncMessage(message);
  if (!parsed) return { action: "ignore", epoch: cleanEpoch(activeEpoch), hash: "" };
  if (parsed.epoch === cleanEpoch(activeEpoch)) {
    return { action: "ignore", epoch: parsed.epoch, hash: "" };
  }
  return {
    action: "replace",
    epoch: parsed.epoch,
    hash: parsed.type === "logout" ? "#/login" : "#/chat",
    type: parsed.type,
    userId: parsed.userId,
  };
}
