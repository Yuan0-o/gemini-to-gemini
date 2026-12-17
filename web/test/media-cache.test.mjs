import test from "node:test";
import assert from "node:assert/strict";
import {
  mediaCacheKey,
  stripMediaToken,
  planEviction,
  createMediaCache,
  resolveMediaBlob,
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
  const store = new Map();
  const cachesImpl = {
    async open() {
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
  };
  const mem = new Map();
  const storage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, v),
  };
  return { cachesImpl, storage, store };
}

test("cache hit makes zero network requests; miss caches only success", async () => {
  const env = fakeCacheEnv();
  const cache = createMediaCache(env);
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
  assert.equal(env.store.size, 1);
});
