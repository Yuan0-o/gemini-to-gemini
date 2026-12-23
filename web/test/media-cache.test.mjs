import test from "node:test";
import assert from "node:assert/strict";
import {
  mediaCacheKey,
  stripMediaToken,
  planEviction,
  createMediaCache,
  resolveMediaBlob,
  mediaCacheNameForUser,
  mediaCacheIndexKeyForUser,
  LEGACY_MEDIA_CACHE_NAME,
  LEGACY_MEDIA_CACHE_INDEX_KEY,
  LEGACY_V2_MEDIA_CACHE_NAME_PREFIX,
  LEGACY_V2_MEDIA_CACHE_INDEX_KEY_PREFIX,
  MEDIA_CACHE_MAX_BYTES,
} from "../src/core/media-cache.js";

test("cache key is stable across token rotation", () => {
  const a = mediaCacheKey({ cid: "c1", mediaId: "med_1", streamUrl: "/api/gemini/media/TOKEN_A" });
  const b = mediaCacheKey({ cid: "c1", mediaId: "med_1", streamUrl: "/api/gemini/media/TOKEN_B?download=1" });
  assert.equal(a, b);
  assert.ok(!a.includes("TOKEN"));
  assert.equal(stripMediaToken("/api/gemini/media/abc123?download=1"), "/api/gemini/media/token");
  assert.notEqual(
    mediaCacheKey({ cid: "c1", mediaId: "med_1" }),
    mediaCacheKey({ cid: "c1", mediaId: "med_2" }),
  );
});

test("LRU eviction plan respects the 200MB cap, oldest first", () => {
  const MB = 1024 * 1024;
  const entries = [
    { key: "old", size: 120 * MB, at: 1 },
    { key: "newer", size: 60 * MB, at: 2 },
  ];
  assert.deepEqual(planEviction(entries, "incoming", 10 * MB), []);
  assert.deepEqual(planEviction(entries, "incoming", 50 * MB), ["old"]);
  assert.equal(MEDIA_CACHE_MAX_BYTES, 200 * MB);
});

function fakeCacheEnv() {
  const buckets = new Map(); // bucketName -> Map(key -> blob)
  const cachesImpl = {
    async open(name) {
      if (!buckets.has(name)) buckets.set(name, new Map());
      const store = buckets.get(name);
      return {
        async match(key) {
          const blob = store.get(key);
          return blob ? new Response(blob) : undefined;
        },
        async put(key, res) {
          store.set(key, await res.blob());
        },
        async delete(key) {
          return store.delete(key);
        },
      };
    },
    async keys() {
      return Array.from(buckets.keys());
    },
    async delete(name) {
      return buckets.delete(name);
    },
  };
  const mem = new Map();
  const storage = {
    get length() {
      return mem.size;
    },
    key(index) {
      return Array.from(mem.keys())[index] ?? null;
    },
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  return { cachesImpl, storage, buckets, mem };
}

test("cache hit makes zero network requests; miss caches only success", async () => {
  const env = fakeCacheEnv();
  const cache = createMediaCache({ ...env, userId: "user_a" });
  let fetches = 0;
  const fetchBlob = async () => {
    fetches += 1;
    return new Blob(["img-bytes"], { type: "image/png" });
  };
  const first = await resolveMediaBlob({ cid: "c1", mediaId: "med_1", fetchBlob, cache });
  assert.equal(first.fromCache, false);
  assert.equal(fetches, 1);
  // Token rotated / expired: still served locally, no fetch at all.
  const second = await resolveMediaBlob({
    cid: "c1",
    mediaId: "med_1",
    streamUrl: "/api/gemini/media/EXPIRED_TOKEN",
    fetchBlob,
    cache,
  });
  assert.equal(second.fromCache, true);
  assert.equal(fetches, 1, "cache hit must not hit the network");
  assert.equal(await second.blob.text(), "img-bytes");

  // Failed/empty fetch is not cached.
  const empty = await resolveMediaBlob({
    cid: "c1",
    mediaId: "med_bad",
    fetchBlob: async () => new Blob([]),
    cache,
  });
  assert.equal(empty.fromCache, false);
  assert.equal(env.buckets.get(mediaCacheNameForUser("user_a")).size, 1);
});

test("media cache bucket and index are user-scoped; user B cannot read user A media", async () => {
  const env = fakeCacheEnv();
  // Pre-existing legacy global (v1) and role-unisolated (v2) buckets/indices.
  env.buckets.set(LEGACY_MEDIA_CACHE_NAME, new Map([["legacy-key", new Blob(["legacy"])]]));
  env.mem.set(LEGACY_MEDIA_CACHE_INDEX_KEY, JSON.stringify([{ key: "legacy-key", size: 6, at: 1 }]));
  env.buckets.set(
    `${LEGACY_V2_MEDIA_CACHE_NAME_PREFIX}user_a`,
    new Map([["https://media-cache.local/m/cid_a/med_a", new Blob(["poisoned-user-upload"])]]),
  );
  env.mem.set(
    `${LEGACY_V2_MEDIA_CACHE_INDEX_KEY_PREFIX}user_a`,
    JSON.stringify([{ key: "https://media-cache.local/m/cid_a/med_a", size: 20, at: 1 }]),
  );

  const cache = createMediaCache(env);
  await cache.setActiveUser("user_a");
  assert.equal(cache.cacheName(), "gemini-media-v3:user_a");
  assert.equal(cache.indexKey(), "gemini-media-cache-index-v3:user_a");
  assert.equal(mediaCacheNameForUser("user_b"), "gemini-media-v3:user_b");
  assert.equal(mediaCacheIndexKeyForUser("user_b"), "gemini-media-cache-index-v3:user_b");
  // Legacy v1 and v2 buckets/indices deleted on first use, never migrated.
  assert.equal(env.buckets.has(LEGACY_MEDIA_CACHE_NAME), false);
  assert.equal(env.mem.has(LEGACY_MEDIA_CACHE_INDEX_KEY), false);
  assert.equal(env.buckets.has(`${LEGACY_V2_MEDIA_CACHE_NAME_PREFIX}user_a`), false);
  assert.equal(env.mem.has(`${LEGACY_V2_MEDIA_CACHE_INDEX_KEY_PREFIX}user_a`), false);

  const key = mediaCacheKey({ cid: "cid_a", mediaId: "med_a" });
  assert.equal(await cache.putBlob(key, new Blob(["a-image"], { type: "image/png" })), true);
  assert.ok(env.mem.has("gemini-media-cache-index-v3:user_a"));
  assert.equal(await (await cache.getBlob(key)).text(), "a-image");

  // Role-separated keys: userAttachment (/ua/) and generated media (/m/) never collide
  const uaKey = mediaCacheKey({ cid: "cid_a", mediaId: "shared_1", slotKind: "userAttachment" });
  const genKey = mediaCacheKey({ cid: "cid_a", mediaId: "shared_1", slotKind: "media" });
  assert.equal(uaKey, "https://media-cache.local/ua/cid_a/shared_1");
  assert.equal(genKey, "https://media-cache.local/m/cid_a/shared_1");
  assert.notEqual(uaKey, genKey);
  assert.equal(
    mediaCacheKey({ cid: "cid_a", mediaId: "upl_1" }),
    "https://media-cache.local/ua/cid_a/upl_1",
  );

  // Switch to user B: same key is a miss, B writes land in B's bucket only.
  await cache.setActiveUser("user_b");
  assert.equal(cache.cacheName(), "gemini-media-v3:user_b");
  assert.equal(await cache.getBlob(key), null, "user B must not read user A cached media");
  assert.equal(await cache.putBlob(key, new Blob(["b-image"], { type: "image/png" })), true);
  assert.equal(await (await cache.getBlob(key)).text(), "b-image");
  assert.equal(
    await env.buckets.get("gemini-media-v3:user_a").get(key).text(),
    "a-image",
    "user A bucket untouched by user B writes",
  );

  // No active user: strict no-op get/put.
  await cache.setActiveUser("");
  assert.equal(await cache.getBlob(key), null);
  assert.equal(await cache.putBlob(key, new Blob(["anon"])), false);
});

test("purgeUser and purgeAll delete buckets and index keys", async () => {
  const env = fakeCacheEnv();
  const cache = createMediaCache(env);
  await cache.setActiveUser("user_a");
  await cache.putBlob(mediaCacheKey({ cid: "c", mediaId: "m1" }), new Blob(["a"]));
  await cache.setActiveUser("user_b");
  await cache.putBlob(mediaCacheKey({ cid: "c", mediaId: "m2" }), new Blob(["b"]));
  env.buckets.set(LEGACY_MEDIA_CACHE_NAME, new Map());
  env.mem.set(LEGACY_MEDIA_CACHE_INDEX_KEY, "[]");
  env.mem.set("gem_ui_theme_mode", "dark");

  await cache.purgeUser("user_a");
  assert.equal(env.buckets.has("gemini-media-v3:user_a"), false);
  assert.equal(env.mem.has("gemini-media-cache-index-v3:user_a"), false);
  assert.equal(env.buckets.has("gemini-media-v3:user_b"), true, "other user bucket kept by purgeUser");

  await cache.purgeAll();
  assert.deepEqual(
    Array.from(env.buckets.keys()).filter((name) => name.startsWith("gemini-media-")),
    [],
    "purgeAll deletes every gemini-media bucket",
  );
  assert.deepEqual(
    Array.from(env.mem.keys()).filter((key) => key.startsWith("gemini-media-cache-index-")),
    [],
    "purgeAll deletes every index key",
  );
  assert.equal(env.mem.get("gem_ui_theme_mode"), "dark", "non-media storage preserved");
  assert.equal(cache.getActiveUser(), "");
});
