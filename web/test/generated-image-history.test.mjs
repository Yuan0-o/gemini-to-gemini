import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createMediaCache,
  mediaCacheKey,
  resolveMediaBlob,
  LEGACY_V2_MEDIA_CACHE_NAME_PREFIX,
  LEGACY_V2_MEDIA_CACHE_INDEX_KEY_PREFIX,
  MEDIA_CACHE_NAME_PREFIX,
} from "../src/core/media-cache.js";
import { buildMediaDescriptor } from "../src/core/api-client.js";
import { createMediaGallery, MEDIA_STATES } from "../src/features/media-gallery.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(__dirname, "../src");

function fakeCacheEnv() {
  const buckets = new Map();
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

test("v3 media cache purges poisoned v2 buckets on setActiveUser and strictly isolates /ua/ vs /m/ keys", async () => {
  const env = fakeCacheEnv();
  const poisonedV2Bucket = `${LEGACY_V2_MEDIA_CACHE_NAME_PREFIX}u_alice`;
  const poisonedV2Idx = `${LEGACY_V2_MEDIA_CACHE_INDEX_KEY_PREFIX}u_alice`;
  env.buckets.set(
    poisonedV2Bucket,
    new Map([["https://media-cache.local/m/cid_1/med_1", new Blob(["USER-UPLOAD-POISON"], { type: "image/jpeg" })]])
  );
  env.mem.set(poisonedV2Idx, JSON.stringify([{ key: "https://media-cache.local/m/cid_1/med_1", size: 18, at: 1 }]));

  const cache = createMediaCache(env);
  await cache.setActiveUser("u_alice");

  assert.equal(MEDIA_CACHE_NAME_PREFIX, "gemini-media-v3:");
  assert.equal(env.buckets.has(poisonedV2Bucket), false, "poisoned v2 bucket must be deleted on load");
  assert.equal(env.mem.has(poisonedV2Idx), false, "poisoned v2 index must be deleted on load");

  // Store user attachment and generated image under same cid: keys must never collide
  const userRes = await resolveMediaBlob({
    cid: "cid_1",
    mediaId: "item_1",
    slotKind: "userAttachment",
    assetId: "ast_" + "a".repeat(32),
    fetchBlob: async () => new Blob(["USER-SELFIE"], { type: "image/jpeg" }),
    cache,
  });
  const genRes = await resolveMediaBlob({
    cid: "cid_1",
    mediaId: "item_1",
    slotKind: "media",
    assetId: "ast_" + "b".repeat(32),
    fetchBlob: async () => new Blob(["GEN-PHOTO"], { type: "image/png" }),
    cache,
  });

  assert.equal(userRes.key, "https://media-cache.local/ua/cid_1/item_1");
  assert.equal(genRes.key, "https://media-cache.local/m/cid_1/item_1");
  assert.notEqual(userRes.key, genRes.key);

  // Reopen reads back exact distinct blobs from cache
  const userHit = await resolveMediaBlob({
    cid: "cid_1",
    mediaId: "item_1",
    slotKind: "userAttachment",
    fetchBlob: async () => {
      throw new Error("should hit cache");
    },
    cache,
  });
  const genHit = await resolveMediaBlob({
    cid: "cid_1",
    mediaId: "item_1",
    slotKind: "media",
    fetchBlob: async () => {
      throw new Error("should hit cache");
    },
    cache,
  });
  assert.equal(userHit.fromCache, true);
  assert.equal(genHit.fromCache, true);
  assert.equal(await userHit.blob.text(), "USER-SELFIE");
  assert.equal(await genHit.blob.text(), "GEN-PHOTO");

  // AssetId extracted from /api/gemini/assets/ when mediaId absent
  assert.equal(
    mediaCacheKey({
      cid: "cid_1",
      slotKind: "userAttachment",
      streamUrl: `/api/gemini/assets/ast_${"1".repeat(32)}`,
    }),
    `https://media-cache.local/ua/cid_1/ast_${"1".repeat(32)}`
  );
  assert.equal(
    mediaCacheKey({
      cid: "cid_1",
      slotKind: "media",
      streamUrl: `/api/gemini/assets/ast_${"2".repeat(32)}`,
    }),
    `https://media-cache.local/m/cid_1/ast_${"2".repeat(32)}`
  );
});

test("buildMediaDescriptor always populates explicit slotKind by role or ID prefix", () => {
  assert.equal(buildMediaDescriptor({ mediaId: "med_abc", kind: "image" }).slotKind, "media");
  assert.equal(buildMediaDescriptor({ mediaId: "upl_abc", kind: "image" }).slotKind, "userAttachment");
  assert.equal(buildMediaDescriptor({ mediaId: "att_abc", kind: "image" }).slotKind, "userAttachment");
  assert.equal(buildMediaDescriptor({ fileId: "gfile_abc" }).slotKind, "generatedFile");
  assert.equal(buildMediaDescriptor({ mediaId: "gf_abc" }).slotKind, "generatedFile");
  assert.equal(
    buildMediaDescriptor({ mediaId: "custom_id", isUserAttachment: true, kind: "image" }).slotKind,
    "userAttachment"
  );
});

function createMinimalFakeDoc() {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
      this.className = "";
      this.hidden = false;
      this.disabled = false;
      this.textContent = "";
      this._innerHTML = "";
      this.src = "";
      this.href = "";
      this.alt = "";
      this.style = { setProperty() {}, getPropertyValue: () => "" };
      this.classList = {
        add: (...cls) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) s.add(c);
          this.className = Array.from(s).join(" ");
        },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this._innerHTML = String(v ?? "");
      if (this._innerHTML === "") this.children = [];
    }
    setAttribute(k, v) { this.attrs.set(String(k), String(v)); }
    getAttribute(k) { return this.attrs.has(String(k)) ? this.attrs.get(String(k)) : null; }
    appendChild(child) {
      if (child) {
        child.parentNode = this;
        this.children.push(child);
      }
      return child;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
    dispatchEvent(type) {
      const name = typeof type === "string" ? type : type?.type;
      for (const fn of Array.from(this.listeners.get(name) || [])) {
        fn({ type: name, target: this, preventDefault() {}, stopPropagation() {} });
      }
    }
    findFirst(pred) {
      if (pred(this)) return this;
      for (const c of this.children) {
        const hit = c.findFirst?.(pred);
        if (hit) return hit;
      }
      return null;
    }
  }
  const body = new FakeEl("body");
  return {
    body,
    createElement: (tag) => new FakeEl(tag),
    createTextNode: (t) => ({ textContent: String(t) }),
  };
}

test("media-gallery sends slotKind:'media' on refresh and shows retryable ERROR state when generated image is unavailable", async () => {
  const doc = createMinimalFakeDoc();

  const seenDescriptors = [];
  const apiClient = {
    fetchMediaWithRecovery: async ({ descriptor }) => {
      seenDescriptors.push(descriptor);
      const err = new Error("Not found");
      err.status = 404;
      err.code = "NOT_FOUND";
      throw err;
    },
    refreshMediaTokens: async () => {
      const err = new Error("Not found");
      err.status = 404;
      err.code = "NOT_FOUND";
      throw err;
    },
  };

  const gallery = createMediaGallery({
    doc,
    cid: "cid_err_1",
    apiClient,
    items: [
      {
        mediaId: "med_missing_1",
        slotKind: "media",
        kind: "image",
        turnIndex: 1,
        itemIndex: 0,
        kindOrdinal: 0,
        streamUrl: "/api/gemini/assets/ast_" + "9".repeat(32),
      },
    ],
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.ok(seenDescriptors.length >= 1, "gallery must call fetchMediaWithRecovery");
  assert.equal(seenDescriptors[0].slotKind, "media");
  assert.equal(seenDescriptors[0].mediaId, "med_missing_1");

  const imgEl = gallery.element.findFirst((el) => el.tagName === "IMG");
  assert.ok(imgEl);
  imgEl.dispatchEvent("error");
  await new Promise((r) => setTimeout(r, 25));

  const cardEl = gallery.element.findFirst((el) => el.getAttribute("data-media-state") !== null);
  assert.ok(cardEl);
  assert.equal(cardEl.getAttribute("data-media-state"), MEDIA_STATES.ERROR);

  gallery.destroy();
});

test("main.js retryFetchTurn passes explicit slotKind mediaDescriptors and CSS stays eager (never lazy-loading workspace-views.css)", () => {
  const mainSrc = fs.readFileSync(path.join(WEB_SRC_DIR, "main.js"), "utf8");
  assert.ok(
    mainSrc.includes("mediaDescriptors") && mainSrc.includes('slotKind: "media"') && mainSrc.includes('slotKind: "generatedFile"'),
    "retryFetchTurn must pass role-explicit mediaDescriptors to refreshMediaTokens"
  );
  assert.ok(
    mainSrc.includes('import "./styles/workspace-views.css"') || mainSrc.includes("workspace-views.css"),
    "workspace-views.css import must remain eager"
  );
  assert.equal(
    /import\(\s*["'][^"']*workspace-views\.css["']\s*\)/.test(mainSrc),
    false,
    "workspace-views.css must NEVER be lazy-loaded"
  );
});
