// Browser-local media cache (Cache API), scoped per platform account.
//
// Generated media stream URLs carry a 15-minute token, and the upstream
// ephemeral Google URL behind them can refuse a fetch immediately, which
// used to surface as an instant "media link has expired" spinner. Once a
// media blob has loaded successfully we keep it in the user's browser
// under a stable, token-independent key (conversationId + mediaId), so
// reopening/refreshing a chat renders from disk with no network request
// and no token expiry at all. Capacity is capped (default 200 MB) with
// LRU eviction; failed responses are never cached.
//
// Account isolation: the Cache API bucket and its localStorage LRU index
// are namespaced by the active platform userId
// (`gemini-media-v2:<userId>` / `gemini-media-cache-index-v2:<userId>`),
// so one account can never read another account's cached media on a
// shared device. With no active user, get/put are strict no-ops. The
// legacy global bucket (`gemini-media-v1`) is deleted on first use, and
// logout purges every `gemini-media-*` bucket and index key.

export const LEGACY_MEDIA_CACHE_NAME = "gemini-media-v1";
export const LEGACY_MEDIA_CACHE_INDEX_KEY = "gemini-media-cache-index-v1";
export const LEGACY_V2_MEDIA_CACHE_NAME_PREFIX = "gemini-media-v2:";
export const LEGACY_V2_MEDIA_CACHE_INDEX_KEY_PREFIX = "gemini-media-cache-index-v2:";
export const MEDIA_CACHE_NAME_PREFIX = "gemini-media-v3:";
export const MEDIA_CACHE_INDEX_KEY_PREFIX = "gemini-media-cache-index-v3:";
// Back-compat alias: the pre-isolation global bucket name.
export const MEDIA_CACHE_NAME = LEGACY_MEDIA_CACHE_NAME;
export const MEDIA_CACHE_MAX_BYTES = 200 * 1024 * 1024;
export const MEDIA_CACHE_MAX_ITEM_BYTES = 64 * 1024 * 1024;
const KEY_ORIGIN = "https://media-cache.local";

function cleanUserId(userId) {
  return String(userId ?? "").trim();
}

export function mediaCacheNameForUser(userId) {
  const uid = cleanUserId(userId);
  return uid ? `${MEDIA_CACHE_NAME_PREFIX}${uid}` : "";
}

export function mediaCacheIndexKeyForUser(userId) {
  const uid = cleanUserId(userId);
  return uid ? `${MEDIA_CACHE_INDEX_KEY_PREFIX}${uid}` : "";
}

/** Token-independent stable key: role-separated /ua/ (userAttachment) vs /m/ (generated media). */
export function mediaCacheKey({ cid = "", mediaId = "", slotKind = "", assetId = "", streamUrl = "" } = {}) {
  const c = String(cid || "").trim();
  const m = String(mediaId || "").trim();
  const resolvedAssetId =
    String(assetId || "").trim() ||
    (String(streamUrl || "").match(/\/api\/gemini\/assets\/(ast_[a-f0-9]{32})\b/)?.[1] || "");
  const isUserAtt =
    String(slotKind || "").trim() === "userAttachment" || /^(?:upl|att)_/i.test(m);
  const ns = isUserAtt ? "ua" : "m";
  const idPart = m || resolvedAssetId;
  if (idPart) return `${KEY_ORIGIN}/${ns}/${encodeURIComponent(c || "-")}/${encodeURIComponent(idPart)}`;
  const stripped = stripMediaToken(streamUrl);
  if (!stripped) return "";
  return `${KEY_ORIGIN}/u/${encodeURIComponent(stripped)}`;
}

/** Remove the signed token segment / query from a media stream URL. */
export function stripMediaToken(streamUrl = "") {
  const raw = String(streamUrl || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw, "https://gemini.local");
    u.pathname = u.pathname.replace(/\/api\/gemini\/media\/[^/]+/, "/api/gemini/media/token");
    u.search = "";
    u.hash = "";
    return u.pathname;
  } catch {
    return raw.replace(/\/api\/gemini\/media\/[^/?#]+/, "/api/gemini/media/token").split("?")[0];
  }
}

/**
 * Pure LRU eviction plan: given index entries [{key,size,at}] and the size
 * about to be added, return keys to evict (oldest first) so the total
 * stays within maxBytes. The incoming key itself is never evicted.
 */
export function planEviction(entries = [], incomingKey = "", incomingSize = 0, maxBytes = MEDIA_CACHE_MAX_BYTES) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && e.key && e.key !== incomingKey)
    .sort((a, b) => (a.at || 0) - (b.at || 0));
  let total = list.reduce((sum, e) => sum + (Number(e.size) || 0), 0) + (Number(incomingSize) || 0);
  const evict = [];
  for (const entry of list) {
    if (total <= maxBytes) break;
    evict.push(entry.key);
    total -= Number(entry.size) || 0;
  }
  return evict;
}

function listStorageKeys(storage) {
  const keys = [];
  try {
    if (storage && typeof storage.length === "number" && typeof storage.key === "function") {
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (typeof k === "string") keys.push(k);
      }
    }
  } catch {
    // Enumeration is best-effort; known keys are removed explicitly too.
  }
  return keys;
}

export function createMediaCache({
  cachesImpl = globalThis.caches ?? null,
  storage = globalThis.localStorage ?? null,
  maxBytes = MEDIA_CACHE_MAX_BYTES,
  maxItemBytes = MEDIA_CACHE_MAX_ITEM_BYTES,
  now = () => Date.now(),
  userId = "",
} = {}) {
  const available = Boolean(cachesImpl && typeof cachesImpl.open === "function");
  let activeUserId = cleanUserId(userId);
  let legacyPurged = false;

  function cacheName() {
    return mediaCacheNameForUser(activeUserId);
  }

  function indexKey() {
    return mediaCacheIndexKeyForUser(activeUserId);
  }

  function readIndex() {
    const key = indexKey();
    if (!key) return [];
    try {
      const raw = storage?.getItem?.(key);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((e) => e && e.key) : [];
    } catch {
      return [];
    }
  }

  function writeIndex(entries) {
    const key = indexKey();
    if (!key) return;
    try {
      storage?.setItem?.(key, JSON.stringify(entries.slice(-2000)));
    } catch {
      // Quota/private-mode: cache still works, eviction just loses history.
    }
  }

  async function deleteBucket(name) {
    if (!name || !cachesImpl || typeof cachesImpl.delete !== "function") return false;
    try {
      return Boolean(await cachesImpl.delete(name));
    } catch {
      return false;
    }
  }

  function removeIndexKey(key) {
    if (!key) return;
    try {
      storage?.removeItem?.(key);
    } catch {}
  }

  /** Delete pre-v3 global (v1) and role-unisolated (v2) buckets/indices. */
  async function purgeLegacy() {
    if (activeUserId) {
      removeIndexKey(`${LEGACY_V2_MEDIA_CACHE_INDEX_KEY_PREFIX}${activeUserId}`);
      await deleteBucket(`${LEGACY_V2_MEDIA_CACHE_NAME_PREFIX}${activeUserId}`);
    }
    if (legacyPurged) return;
    legacyPurged = true;
    removeIndexKey(LEGACY_MEDIA_CACHE_INDEX_KEY);
    for (const key of listStorageKeys(storage)) {
      if (key.startsWith(LEGACY_V2_MEDIA_CACHE_INDEX_KEY_PREFIX)) removeIndexKey(key);
    }
    await deleteBucket(LEGACY_MEDIA_CACHE_NAME);
    if (cachesImpl && typeof cachesImpl.keys === "function") {
      try {
        const names = await cachesImpl.keys();
        await Promise.all(
          (Array.isArray(names) ? names : [])
            .filter((name) => String(name).startsWith(LEGACY_V2_MEDIA_CACHE_NAME_PREFIX))
            .map((name) => deleteBucket(name)),
        );
      } catch {}
    }
  }

  /**
   * Switch the active account bucket. Switching users never exposes the
   * previous bucket: reads/writes only ever open the active user's bucket.
   */
  async function setActiveUser(nextUserId) {
    activeUserId = cleanUserId(nextUserId);
    await purgeLegacy();
    return activeUserId;
  }

  function getActiveUser() {
    return activeUserId;
  }

  /** Delete one account's bucket + index (including any @slot scopes) and the legacy global pair. */
  async function purgeUser(targetUserId) {
    const uid = cleanUserId(targetUserId);
    if (uid) {
      const baseUid = uid.includes("@") ? uid.split("@")[0] : uid;
      removeIndexKey(mediaCacheIndexKeyForUser(uid));
      await deleteBucket(mediaCacheNameForUser(uid));
      const idxBasePrefix = `${MEDIA_CACHE_INDEX_KEY_PREFIX}${baseUid}@`;
      const idxExact = mediaCacheIndexKeyForUser(baseUid);
      for (const key of listStorageKeys(storage)) {
        if (key === idxExact || key.startsWith(idxBasePrefix)) removeIndexKey(key);
      }
      if (cachesImpl && typeof cachesImpl.keys === "function") {
        try {
          const names = await cachesImpl.keys();
          const bucketBasePrefix = `${MEDIA_CACHE_NAME_PREFIX}${baseUid}@`;
          const bucketExact = mediaCacheNameForUser(baseUid);
          await Promise.all(
            (Array.isArray(names) ? names : [])
              .filter((name) => String(name) === bucketExact || String(name).startsWith(bucketBasePrefix))
              .map((name) => deleteBucket(name)),
          );
        } catch {}
      }
      if (uid === activeUserId || activeUserId.startsWith(`${baseUid}@`) || activeUserId === baseUid) {
        activeUserId = "";
      }
    }
    legacyPurged = true;
    removeIndexKey(LEGACY_MEDIA_CACHE_INDEX_KEY);
    await deleteBucket(LEGACY_MEDIA_CACHE_NAME);
  }

  /** Delete every gemini-media bucket and index key on this device. */
  async function purgeAll() {
    activeUserId = "";
    legacyPurged = true;
    for (const key of listStorageKeys(storage)) {
      if (key.startsWith("gemini-media-cache-index-")) removeIndexKey(key);
    }
    removeIndexKey(LEGACY_MEDIA_CACHE_INDEX_KEY);
    if (cachesImpl && typeof cachesImpl.keys === "function") {
      try {
        const names = await cachesImpl.keys();
        await Promise.all(
          (Array.isArray(names) ? names : [])
            .filter((name) => String(name).startsWith("gemini-media-"))
            .map((name) => deleteBucket(name)),
        );
        return;
      } catch {
        // Fall through to deleting the buckets we know about.
      }
    }
    await deleteBucket(LEGACY_MEDIA_CACHE_NAME);
  }

  async function getBlob(key) {
    if (!available || !key || !activeUserId) return null;
    try {
      const cache = await cachesImpl.open(cacheName());
      const res = await cache.match(key);
      if (!res || !res.ok) return null;
      const blob = await res.blob();
      if (!blob || blob.size === 0) return null;
      // Touch LRU timestamp.
      const entries = readIndex();
      const hit = entries.find((e) => e.key === key);
      if (hit) {
        hit.at = now();
        writeIndex(entries);
      }
      return blob;
    } catch {
      return null;
    }
  }

  async function putBlob(key, blob) {
    if (!available || !key || !activeUserId || !blob || !(blob.size > 0) || blob.size > maxItemBytes) {
      return false;
    }
    try {
      const cache = await cachesImpl.open(cacheName());
      const entries = readIndex().filter((e) => e.key !== key);
      const evictKeys = planEviction(entries, key, blob.size, maxBytes);
      for (const evictKey of evictKeys) {
        await cache.delete(evictKey).catch(() => {});
      }
      const kept = entries.filter((e) => !evictKeys.includes(e.key));
      await cache.put(
        key,
        new Response(blob, {
          headers: { "Content-Type": blob.type || "application/octet-stream" },
        }),
      );
      kept.push({ key, size: blob.size, at: now() });
      writeIndex(kept);
      return true;
    } catch {
      return false;
    }
  }

  return {
    available,
    getBlob,
    putBlob,
    setActiveUser,
    getActiveUser,
    purgeUser,
    purgeAll,
    cacheName,
    indexKey,
  };
}

export const defaultMediaCache = createMediaCache();

export function setActiveMediaCacheUser(userId, cache = defaultMediaCache) {
  return cache.setActiveUser(userId);
}

export function purgeUserMediaCache(userId, cache = defaultMediaCache) {
  return cache.purgeUser(userId);
}

export function purgeAllMediaCaches(cache = defaultMediaCache) {
  return cache.purgeAll();
}

/**
 * Cache-first media resolution.
 * - Hit: returns { blob, fromCache:true } with ZERO network requests.
 * - Miss: calls fetchBlob() (which renews expired tokens), caches only a
 *   successful non-empty blob, returns { blob, fromCache:false }.
 * With no active account the cache is bypassed entirely (fetch still runs).
 */
export async function resolveMediaBlob({
  cid = "",
  mediaId = "",
  slotKind = "",
  assetId = "",
  streamUrl = "",
  fetchBlob,
  cache = defaultMediaCache,
} = {}) {
  const key = mediaCacheKey({ cid, mediaId, slotKind, assetId, streamUrl });
  if (key) {
    const cached = await cache.getBlob(key);
    if (cached) return { blob: cached, fromCache: true, key };
  }
  if (typeof fetchBlob !== "function") return { blob: null, fromCache: false, key };
  const blob = await fetchBlob();
  if (blob && blob.size > 0 && key) {
    await cache.putBlob(key, blob);
  }
  return { blob: blob || null, fromCache: false, key };
}
