// Browser-local media cache (Cache API).
//
// Generated media stream URLs carry a 15-minute token, and the upstream
// ephemeral Google URL behind them can refuse a fetch immediately, which
// used to surface as an instant "media link has expired" spinner. Once a
// media blob has loaded successfully we keep it in the user's browser
// under a stable, token-independent key (conversationId + mediaId), so
// reopening/refreshing a chat renders from disk with no network request
// and no token expiry at all. Capacity is capped (default 200 MB) with
// LRU eviction; failed responses are never cached.

export const MEDIA_CACHE_NAME = "gemini-media-v1";
export const MEDIA_CACHE_MAX_BYTES = 200 * 1024 * 1024;
export const MEDIA_CACHE_MAX_ITEM_BYTES = 64 * 1024 * 1024;
const INDEX_KEY = "gemini-media-cache-index-v1";
const KEY_ORIGIN = "https://media-cache.local";

/** Token-independent stable key: cid + mediaId preferred, else URL sans token. */
export function mediaCacheKey({ cid = "", mediaId = "", streamUrl = "" } = {}) {
  const c = String(cid || "").trim();
  const m = String(mediaId || "").trim();
  if (m) return `${KEY_ORIGIN}/m/${encodeURIComponent(c || "-")}/${encodeURIComponent(m)}`;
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

function readIndex(storage) {
  try {
    const raw = storage?.getItem?.(INDEX_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((e) => e && e.key) : [];
  } catch {
    return [];
  }
}

function writeIndex(storage, entries) {
  try {
    storage?.setItem?.(INDEX_KEY, JSON.stringify(entries.slice(-2000)));
  } catch {
    // Quota/private-mode: cache still works, eviction just loses history.
  }
}

export function createMediaCache({
  cachesImpl = globalThis.caches ?? null,
  storage = globalThis.localStorage ?? null,
  maxBytes = MEDIA_CACHE_MAX_BYTES,
  maxItemBytes = MEDIA_CACHE_MAX_ITEM_BYTES,
  now = () => Date.now(),
} = {}) {
  const available = Boolean(cachesImpl && typeof cachesImpl.open === "function");

  async function getBlob(key) {
    if (!available || !key) return null;
    try {
      const cache = await cachesImpl.open(MEDIA_CACHE_NAME);
      const res = await cache.match(key);
      if (!res || !res.ok) return null;
      const blob = await res.blob();
      if (!blob || blob.size === 0) return null;
      // Touch LRU timestamp.
      const entries = readIndex(storage);
      const hit = entries.find((e) => e.key === key);
      if (hit) {
        hit.at = now();
        writeIndex(storage, entries);
      }
      return blob;
    } catch {
      return null;
    }
  }

  async function putBlob(key, blob) {
    if (!available || !key || !blob || !(blob.size > 0) || blob.size > maxItemBytes) return false;
    try {
      const cache = await cachesImpl.open(MEDIA_CACHE_NAME);
      const entries = readIndex(storage).filter((e) => e.key !== key);
      for (const evictKey of planEviction(entries, key, blob.size, maxBytes)) {
        await cache.delete(evictKey).catch(() => {});
      }
      const kept = entries.filter(
        (e) => !planEviction(entries, key, blob.size, maxBytes).includes(e.key),
      );
      await cache.put(
        key,
        new Response(blob, {
          headers: { "Content-Type": blob.type || "application/octet-stream" },
        }),
      );
      kept.push({ key, size: blob.size, at: now() });
      writeIndex(storage, kept);
      return true;
    } catch {
      return false;
    }
  }

  return { available, getBlob, putBlob };
}

export const defaultMediaCache = createMediaCache();

/**
 * Cache-first media resolution.
 * - Hit: returns { blob, fromCache:true } with ZERO network requests.
 * - Miss: calls fetchBlob() (which renews expired tokens), caches only a
 *   successful non-empty blob, returns { blob, fromCache:false }.
 */
export async function resolveMediaBlob({ cid = "", mediaId = "", streamUrl = "", fetchBlob, cache = defaultMediaCache } = {}) {
  const key = mediaCacheKey({ cid, mediaId, streamUrl });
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
