import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

// Workspace-only test data dir (never /tmp, never the live data dir).
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOD_WORK_DIR = path.resolve(TEST_DIR, "../../..");
const DATA_ROOT = fs.mkdtempSync(path.join(MOD_WORK_DIR, ".test-cross-device-media-"));
process.env.DATA_DIR = path.join(DATA_ROOT, "data");

const relayMod = await import("../src/relay-provider.mjs");
const mediaRelayMod = await import("../src/media-stream-relay.mjs");
const assetMod = await import("../src/user-asset-store.mjs");
const extractorMod = await import("../src/turn-extractor.mjs");
const genCacheMod = await import("../src/generated-file-cache.mjs");
const localCacheMod = await import("../src/local-text-cache.mjs");
const convMod = await import("../src/slot-conversations.mjs");
const dbMod = await import("../src/db.mjs");

const { signMediaToken, verifyMediaToken } = relayMod;
const { createMediaStreamRelay } = mediaRelayMod;
const { UserAssetStore, userAssetIdFor, assetStreamUrl, serveUserAsset } = assetMod;

const SECRET = "b".repeat(64);
const configStore = {
  getConfig(key, fallback = "") {
    if (key === "relay_secret") return SECRET;
    return fallback;
  },
};

test.after(() => {
  try { dbMod.db.close(); } catch {}
  try { fs.rmSync(DATA_ROOT, { recursive: true, force: true }); } catch {}
});

class FakeRes extends Writable {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = {};
    this.chunks = [];
    this.headersSent = false;
  }
  _write(chunk, _enc, cb) { this.chunks.push(Buffer.from(chunk)); cb(); }
  setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }
  getHeader(k) { return this.headers[String(k).toLowerCase()]; }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  body() { return Buffer.concat(this.chunks); }
}

function fakeReq({ token, userId = "user-a", slotId = "slot-1", role = "user", headers = {}, query = {} } = {}) {
  const req = new Readable({ read() {} });
  req.method = "GET";
  req.params = { token };
  req.query = query;
  req.headers = headers;
  req.user = { id: userId, slotId, role };
  req.complete = true;
  return req;
}

function signFor(userId, extra = {}) {
  return signMediaToken({
    userId,
    slotId: "slot-1",
    url: "https://lh3.googleusercontent.com/media/x.png",
    kind: "image",
    filename: "x.png",
    mimeType: "image/png",
    secretHex: SECRET,
    ...extra,
  });
}

// ---------- user asset store ----------

test("asset store: deterministic id, put/read/findByMedia, owner isolation in meta", async () => {
  const dir = path.join(DATA_ROOT, "assets1");
  const store = new UserAssetStore({ dir });
  const meta = store.put({
    ownerUserId: "alice",
    seed: "upload|upl_1",
    buffer: Buffer.from("hello-bytes"),
    cid: "cid1",
    slotId: "slot-1",
    mediaId: "upl_1",
    filename: "note.txt",
    mimeType: "text/plain",
    kind: "file",
    source: "upload",
  });
  assert.equal(meta.assetId, userAssetIdFor("alice", "upload|upl_1"));
  assert.notEqual(meta.assetId, userAssetIdFor("bob", "upload|upl_1"));
  assert.equal(assetStreamUrl(meta.assetId), `/api/gemini/assets/${meta.assetId}`);
  const found = store.findByMedia({ cid: "cid1", mediaId: "upl_1" });
  assert.equal(found.assetId, meta.assetId);
  assert.equal(found.ownerUserId, "alice");
  const buf = store.readBuffer(meta);
  assert.equal(buf.toString(), "hello-bytes");
  // Re-put heals binding, does not replace bytes or reset expiry.
  const again = store.put({
    ownerUserId: "alice", seed: "upload|upl_1", buffer: Buffer.from("other"),
    cid: "cid1", slotId: "slot-1", mediaId: "upl_1",
  });
  assert.equal(again.expiresAt, meta.expiresAt);
  assert.equal(store.readBuffer(meta).toString(), "hello-bytes");
  store.stopSweep?.();
});

test("asset store: per-file cap, per-user LRU quota (byte-less stub), expiry sweep, purgeConversation", async () => {
  const dir = path.join(DATA_ROOT, "assets2");
  let now = 1_000_000;
  const store = new UserAssetStore({
    dir, ttlMs: 10_000, maxFileBytes: 8, maxBytesPerUser: 12, nowFn: () => now,
  });
  assert.equal(
    store.put({ ownerUserId: "alice", seed: "big", buffer: Buffer.alloc(9), cid: "c1" }),
    null, "oversized put rejected"
  );
  const a = store.put({ ownerUserId: "alice", seed: "a", buffer: Buffer.alloc(8, 1), cid: "c1", mediaId: "ma", turnIndex: 0, itemIndex: 1, kindOrdinal: 0, slotKind: "userAttachment", kind: "image", source: "upload" });
  now += 1000;
  const b = store.put({ ownerUserId: "alice", seed: "b", buffer: Buffer.alloc(8, 2), cid: "c2", mediaId: "mb" });
  // Quota 12 < 16: oldest (a) byte-evicted (.bin deleted), stub retained (.json hasBytes: false), newest kept.
  assert.equal(store.getMeta(a.assetId), null);
  const aStub = store.getStubMeta(a.assetId);
  assert.ok(aStub, "LRU eviction retains byte-less stub");
  assert.equal(aStub.hasBytes, false);
  assert.equal(aStub.evictReason, "lru_quota");
  assert.equal(fs.existsSync(store.pathsFor("alice", a.assetId).bin), false, ".bin removed on LRU eviction");
  assert.equal(fs.existsSync(store.pathsFor("alice", a.assetId).meta), true, ".json stub preserved");
  assert.ok(store.getMeta(b.assetId));

  // Re-put over byte-less stub inherits coordinates and grants fresh TTL.
  now += 500;
  const restoredA = store.put({ ownerUserId: "alice", assetId: a.assetId, buffer: Buffer.alloc(4, 9) });
  assert.equal(restoredA.assetId, a.assetId);
  assert.equal(restoredA.hasBytes, true);
  assert.equal(restoredA.turnIndex, 0);
  assert.equal(restoredA.itemIndex, 1);
  assert.equal(restoredA.kindOrdinal, 0);
  assert.equal(restoredA.kind, "image");
  assert.equal(restoredA.source, "upload");
  assert.equal(restoredA.expiresAt, now + 10_000);
  // Quota check: restoredA (4B) + b (8B) = 12B <= 12B, both live.
  assert.ok(store.getMeta(b.assetId));

  // Purge by conversation deletes BOTH .bin and .json (live and stubs).
  assert.equal(store.purgeConversation({ cid: "c2" }), 1);
  assert.equal(store.getMeta(b.assetId), null);
  assert.equal(store.getStubMeta(b.assetId), null);
  assert.equal(fs.existsSync(store.pathsFor("alice", b.assetId).meta), false);

  // Expiry: sweepExpired unlinks .bin, retains .json stub (hasBytes: false), excludes stub from quota.
  const c = store.put({ ownerUserId: "alice", seed: "c", buffer: Buffer.alloc(8, 3), cid: "c3", mediaId: "mc", kind: "image", source: "generated-media" });
  now += 20_000;
  assert.equal(store.sweepExpired(), 2, "restoredA and c evicted to stubs");
  assert.equal(store.sweepExpired(), 0, "second sweep does not double-evict existing stubs");
  assert.equal(store.getMeta(c.assetId), null, "expired live meta reads as null");
  const cStub = store.getStubMeta(c.assetId);
  assert.ok(cStub, "expired entry keeps byte-less stub");
  assert.equal(cStub.hasBytes, false);
  assert.equal(cStub.evictReason, "expired");
  assert.equal(fs.existsSync(store.pathsFor("alice", c.assetId).bin), false, ".bin deleted after expiry");
  assert.equal(fs.existsSync(store.pathsFor("alice", c.assetId).meta), true, ".json stub kept after expiry");
  // Stub counts 0 bytes toward 12B quota: putting a 12B asset does NOT fail or evict itself.
  const d = store.put({ ownerUserId: "alice", seed: "d", buffer: Buffer.alloc(8, 4), cid: "c4", mediaId: "md" });
  assert.ok(store.getMeta(d.assetId));
  // Explicit purge removes stubs too.
  assert.equal(store.purgeConversation({ cid: "c3" }), 1);
  assert.equal(store.getStubMeta(c.assetId), null);
  assert.equal(fs.existsSync(store.pathsFor("alice", c.assetId).meta), false);
  store.stopSweep?.();
});

test("serveUserAsset: range, suffix range, 416, attachment for html/svg/download", async () => {
  const meta = { filename: "pic.png", mimeType: "image/png", kind: "image" };
  const buf = Buffer.from("0123456789");
  let res = new FakeRes();
  serveUserAsset({ headers: { range: "bytes=2-5" }, method: "GET" }, res, meta, buf, {});
  assert.equal(res.statusCode, 206);
  assert.equal(res.body().toString(), "2345");
  assert.match(String(res.headers["content-range"]), /bytes 2-5\/10/);

  res = new FakeRes();
  serveUserAsset({ headers: { range: "bytes=-3" }, method: "GET" }, res, meta, buf, {});
  assert.equal(res.statusCode, 206);
  assert.equal(res.body().toString(), "789");

  res = new FakeRes();
  serveUserAsset({ headers: { range: "bytes=99-100" }, method: "GET" }, res, meta, buf, {});
  assert.equal(res.statusCode, 416);

  res = new FakeRes();
  serveUserAsset({ headers: {}, method: "GET" }, res,
    { filename: "evil.html", mimeType: "text/html", kind: "file" }, Buffer.from("<script>1</script>"), {});
  assert.match(String(res.headers["content-disposition"]), /attachment/);
  assert.equal(res.headers["x-content-type-options"], "nosniff");

  res = new FakeRes();
  serveUserAsset({ headers: {}, method: "GET" }, res, meta, buf, { download: true });
  assert.match(String(res.headers["content-disposition"]), /attachment/);
});

// ---------- media token claims ----------

test("media token: cid/mediaId/shared/owner claims round-trip; legacy token still verifies", () => {
  const signed = signFor("viewer", {
    cid: "cid9", mediaId: "med_abc", shared: true, ownerUserId: "owner1",
  });
  const payload = verifyMediaToken(signed.token, { secretHex: SECRET });
  assert.equal(payload.c, "cid9");
  assert.equal(payload.mid, "med_abc");
  assert.equal(payload.sh, 1);
  assert.equal(payload.ow, "owner1");

  const legacy = signFor("user-a");
  const legacyPayload = verifyMediaToken(legacy.token, { secretHex: SECRET });
  assert.equal(legacyPayload.c, "");
  assert.equal(legacyPayload.mid, "");
  assert.equal(legacyPayload.sh, 0);
  assert.equal(legacyPayload.ow, "");
});

// ---------- stable media ids ----------

test("turn extractor: media/attachment ids stable across upstream URL rotation, coordinates annotated", () => {
  const makeTurn = (suffix) => ({
    role: "assistant",
    markdown: "hi",
    media: [
      { kind: "image", url: `https://lh3.googleusercontent.com/rd-gg/a.png?sig=${suffix}`, filename: "a.png" },
      { kind: "image", url: `https://lh3.googleusercontent.com/rd-gg/b.png?sig=${suffix}`, filename: "b.png" },
    ],
    userAttachments: [
      { kind: "file", name: "report.pdf", url: `https://lh3.googleusercontent.com/up/report.pdf?sig=${suffix}` },
    ],
  });
  const opts = { slotId: "slot-1", cid: "cid-stable", turnIndex: 3 };
  const first = extractorMod.normalizeExtractedTurn(makeTurn("v1"), opts);
  const second = extractorMod.normalizeExtractedTurn(makeTurn("v2-rotated"), opts);
  assert.deepEqual(first.media.map((m) => m.mediaId), second.media.map((m) => m.mediaId));
  assert.notEqual(first.media[0].mediaId, first.media[1].mediaId);
  assert.equal(first.media[0].turnIndex, 3);
  assert.equal(first.media[0].itemIndex, 0);
  assert.equal(first.media[1].itemIndex, 1);
  assert.equal(first.media[0].slotKind, "media");
  const att1 = first.userAttachments?.[0];
  const att2 = second.userAttachments?.[0];
  if (att1 && att2) {
    assert.equal(att1.mediaId, att2.mediaId);
    assert.equal(att1.slotKind, "userAttachment");
  }
});

// ---------- media relay asset-first / tee / shared ----------

test("media relay: tee-on-200 persists, second request serves asset after upstream dies", async () => {
  const store = new UserAssetStore({ dir: path.join(DATA_ROOT, "assets-relay") });
  let upstreamCalls = 0;
  const relay = createMediaStreamRelay({
    getSlotContext: async () => ({ getProxyUrl: () => "", getGoogleCookieHeader: async () => "" }),
    getSecretHex: () => SECRET,
    store: configStore,
    assetStore: store,
    streamRequest: async () => {
      upstreamCalls += 1;
      if (upstreamCalls > 1) throw new Error("upstream expired");
      return {
        status: 200,
        headers: { "content-type": "image/png" },
        stream: Readable.from([Buffer.from("png-bytes")]),
        abort: () => {},
      };
    },
  });
  const signed = signFor("user-a", { cid: "cid-tee", mediaId: "med_tee" });
  let res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: signed.token }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body().toString(), "png-bytes");
  const stored = store.findByMedia({ cid: "cid-tee", mediaId: "med_tee" });
  assert.ok(stored, "tee persisted generated media");
  assert.equal(stored.ownerUserId, "user-a");

  res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: signed.token }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body().toString(), "png-bytes");
  assert.equal(upstreamCalls, 1, "asset-first: no second upstream fetch");

  // Cross-user token cannot read the asset.
  const other = signFor("user-b", { cid: "cid-tee", mediaId: "med_tee" });
  res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: other.token, userId: "user-b" }), res);
  assert.notEqual(res.body().toString(), "png-bytes");
  store.stopSweep?.();
});

test("media relay: cross-slot shared token allowed only while share active", async () => {
  const store = new UserAssetStore({ dir: path.join(DATA_ROOT, "assets-shared") });
  store.put({
    ownerUserId: "owner1", seed: "slot-1|cid-sh|med_sh", buffer: Buffer.from("shared-bytes"),
    cid: "cid-sh", slotId: "slot-1", mediaId: "med_sh", filename: "s.png",
    mimeType: "image/png", kind: "image", source: "generated-media",
  });
  let shareActive = true;
  const relay = createMediaStreamRelay({
    getSlotContext: async () => ({ getProxyUrl: () => "", getGoogleCookieHeader: async () => "" }),
    getSecretHex: () => SECRET,
    store: configStore,
    assetStore: store,
    isInternallyShared: async (cid, slotId) => shareActive && cid === "cid-sh" && slotId === "slot-1",
    streamRequest: async () => { throw new Error("must not fetch upstream"); },
  });
  // Viewer is bound to slot-2, token issued for slot-1 with shared claim.
  const shared = signFor("viewer", { cid: "cid-sh", mediaId: "med_sh", shared: true, ownerUserId: "owner1" });
  let res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: shared.token, userId: "viewer", slotId: "slot-2" }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body().toString(), "shared-bytes");

  // Revoked share cuts access.
  shareActive = false;
  res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: shared.token, userId: "viewer", slotId: "slot-2" }), res);
  assert.equal(res.statusCode, 403);

  // Non-shared cross-slot token stays 403 even while share active.
  shareActive = true;
  const plain = signFor("viewer", { cid: "cid-sh", mediaId: "med_sh" });
  res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: plain.token, userId: "viewer", slotId: "slot-2" }), res);
  assert.equal(res.statusCode, 403);
  store.stopSweep?.();
});

// ---------- local text cache asset rehydration ----------

test("local cache: assetId preserved; non-image attachment + generated media rehydrate to asset URL", async () => {
  const store = new UserAssetStore({ dir: path.join(DATA_ROOT, "assets-cache") });
  const upload = store.put({
    ownerUserId: "alice", seed: "upload|upl_9", buffer: Buffer.from("pdf-bytes"),
    cid: "cid-cache", slotId: "slot-1", mediaId: "upl_9", filename: "r.pdf",
    mimeType: "application/pdf", kind: "file", source: "upload",
  });
  store.put({
    ownerUserId: "alice", seed: "slot-1|cid-cache|med_gen", buffer: Buffer.from("img"),
    cid: "cid-cache", slotId: "slot-1", mediaId: "med_gen", filename: "g.png",
    mimeType: "image/png", kind: "image", source: "generated-media",
  });
  const turns = [{
    role: "user", markdown: "see file", turnIndex: 0,
    userAttachments: [{
      mediaId: "upl_9", assetId: upload.assetId, kind: "file", name: "r.pdf",
      filename: "r.pdf", mimeType: "application/pdf", turnIndex: 0, itemIndex: 0,
      slotKind: "userAttachment",
    }],
  }, {
    role: "assistant", markdown: "done", turnIndex: 1,
    media: [{ mediaId: "med_gen", kind: "image", filename: "g.png", turnIndex: 1, itemIndex: 0, slotKind: "media" }],
  }];
  const sanitized = localCacheMod.sanitizeTurnsForLocalTextCache(turns, null, { cid: "cid-cache" });
  assert.equal(sanitized.turns[0].userAttachments[0].assetId, upload.assetId);
  const rehydrated = localCacheMod.rehydrateCachedTurns(sanitized.turns, {
    userId: "alice", slotId: "slot-1", cid: "cid-cache", assetStore: store,
  });
  const att = rehydrated.turns[0].userAttachments[0];
  assert.equal(att.streamUrl, `/api/gemini/assets/${upload.assetId}`);
  const media = rehydrated.turns[1].media[0];
  assert.match(media.streamUrl, /^\/api\/gemini\/assets\/ast_/);
  assert.equal(rehydrated.missingMediaSign, false);
  store.stopSweep?.();
});

// ---------- generated-file cache canonical key ----------

test("generated-file cache: fileId+format canonical, positional fallback, 30d TTL", () => {
  const base = { ownerUserId: "alice", slotId: "slot-1", cid: "cid1", fileId: "gfile_1", format: "pdf" };
  const k1 = genCacheMod.generatedFileCacheKey({ ...base, turnIndex: 1, fileIndex: 0, filename: "A.pdf", source: "canvas" });
  const k2 = genCacheMod.generatedFileCacheKey({ ...base, turnIndex: 5, fileIndex: 2, filename: "renamed.pdf", source: "generated" });
  assert.equal(k1, k2, "secondary attributes must not drift the key");
  const kDocx = genCacheMod.generatedFileCacheKey({ ...base, format: "docx" });
  assert.notEqual(k1, kDocx, "format stays in key (office never served cached pdf)");
  const kOtherOwner = genCacheMod.generatedFileCacheKey({ ...base, ownerUserId: "bob" });
  assert.notEqual(k1, kOtherOwner);
  const pos1 = genCacheMod.generatedFileCacheKey({ ownerUserId: "alice", slotId: "s", cid: "c", turnIndex: 1, fileIndex: 0, filename: "a.csv" });
  const pos2 = genCacheMod.generatedFileCacheKey({ ownerUserId: "alice", slotId: "s", cid: "c", turnIndex: 1, fileIndex: 0, filename: "b.csv" });
  assert.notEqual(pos1, pos2);
  assert.equal(genCacheMod.GENERATED_FILE_CACHE_TTL_MS, 30 * 24 * 60 * 60 * 1000);
  assert.equal(assetMod.USER_ASSET_TTL_MS, 30 * 24 * 60 * 60 * 1000);
  assert.equal(assetMod.USER_UPLOAD_FILE_TTL_MS, 30 * 24 * 60 * 60 * 1000);
});

// ---------- registry hydration ----------

test("registerCachedMedia hydrates registry from cached _upstreamUrl turns", () => {
  const runtime = { slotId: "slot-1" };
  const turns = [{
    role: "assistant", turnIndex: 1,
    media: [{ mediaId: "med_h1", kind: "image", _upstreamUrl: "https://lh3.googleusercontent.com/rd-gg/h.png?sig=1" }],
    userAttachments: [{ mediaId: "att_h1", kind: "file", _upstreamUrl: "https://lh3.googleusercontent.com/up/f.pdf?sig=1" }],
    generatedFiles: [{ fileId: "gfile_h1", mediaId: "gfile_h1", _upstreamUrl: "https://lh3.googleusercontent.com/dl/f.docx?sig=1" }],
  }];
  const count = convMod.registerCachedMedia(runtime, { userId: "alice", cid: "cid-hydrate", turns });
  assert.equal(count, 3);
});
