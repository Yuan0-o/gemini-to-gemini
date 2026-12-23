import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import express from "express";

// Strictly workspace-scoped test data dir (never /tmp, never live data dir).
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOD_WORK_DIR = path.resolve(TEST_DIR, "../../..");
const DATA_ROOT = fs.mkdtempSync(path.join(MOD_WORK_DIR, ".test-gen-img-hist-"));
process.env.DATA_DIR = path.join(DATA_ROOT, "data");

const dbMod = await import("../src/db.mjs");
const relayMod = await import("../src/relay-provider.mjs");
const mediaRelayMod = await import("../src/media-stream-relay.mjs");
const assetMod = await import("../src/user-asset-store.mjs");
const slotPoolMod = await import("../src/slot-pool.mjs");
const extractorMod = await import("../src/turn-extractor.mjs");
const localCacheMod = await import("../src/local-text-cache.mjs");
const convMod = await import("../src/slot-conversations.mjs");
const migMod = await import("../src/conversation-migration.mjs");
const routesMod = await import("../src/workspace-routes.mjs");

const {
  signMediaToken,
  verifyMediaToken,
  inferSlotKindFromMediaId,
  canonicalGoogleMediaUrlKey,
} = relayMod;
const { createMediaStreamRelay } = mediaRelayMod;
const {
  UserAssetStore,
  assetStreamUrl,
  userAssetIdFor,
  matchesSlotKind,
  effectiveSlotKindOfMeta,
} = assetMod;
const { matchRecentGoogleMediaForBlob, GeminiSlotRuntime } = slotPoolMod;
const {
  normalizeConversationTurns,
  captureUnresolvedBlobMediaFromPage,
  collectUserAttachmentUrlKeysFromRawTurns,
  BROWSER_TURN_EXTRACTOR_SCRIPT,
} = extractorMod;
const {
  createLocalTextCacheStore,
  mergePreserveGeneratedMedia,
  mergePreserveUserAttachments,
  sanitizeTurnsForLocalTextCache,
  rehydrateCachedTurns,
} = localCacheMod;
const { refreshMediaTokens } = convMod;
const { createConversationMigrationManager } = migMod;
const { createWorkspaceRouter } = routesMod;

const SECRET = "d".repeat(64);
const DAY_MS = 24 * 60 * 60 * 1000;
const configStore = {
  getConfig(key, fallback = "") {
    if (key === "relay_secret") return SECRET;
    return fallback;
  },
};

const USER_JPEG_BYTES = Buffer.from("FFD8FFE0-USER-SELFIE-PHOTO-BYTES-ALPHA-001", "utf8");
const USER_JPEG_2_BYTES = Buffer.from("FFD8FFE0-USER-REF2-PHOTO-BYTES-BETA-002", "utf8");
const USER_PDF_BYTES = Buffer.from("%PDF-1.7 USER-BRIEF-DOCUMENT-BYTES", "utf8");
const USER_CLIP_BYTES = Buffer.from("USER-UPLOADED-MP4-CLIP-BYTES-003", "utf8");
const GEN_PNG_BYTES = Buffer.from("89504E47-GEMINI-GENERATED-IMAGE-BYTES-001", "utf8");
const GEN_PNG_2_BYTES = Buffer.from("89504E47-GEMINI-GENERATED-IMAGE-BYTES-002", "utf8");
const GEN_PNG_3_BYTES = Buffer.from("89504E47-GEMINI-GENERATED-IMAGE-BYTES-003", "utf8");
const GEN_PNG_4_BYTES = Buffer.from("89504E47-GEMINI-GENERATED-IMAGE-BYTES-004", "utf8");
const GEN_WEBP_BYTES = Buffer.from("RIFF-WEBP-GEMINI-GENERATED-IMAGE-BYTES-005", "utf8");
const GEN_VIDEO_BYTES = Buffer.from("FTYPMP42-GEMINI-VEO-VIDEO-BYTES-0000000123456789", "utf8");
const GEN_AUDIO_BYTES = Buffer.from("ID3-GEMINI-LYRIA-AUDIO-BYTES-0000000123456789", "utf8");
const GEN_CHART_BYTES = Buffer.from("89504E47-TASK-INLINE-BLOB-CHART-BYTES-999", "utf8");

test.after(() => {
  try { dbMod.db.close(); } catch {}
  try { fs.rmSync(DATA_ROOT, { recursive: true, force: true }); } catch {}
});

function makeAssetStore(name, opts = {}) {
  const dir = path.join(DATA_ROOT, `assets-${name}-${crypto.randomBytes(3).toString("hex")}`);
  return new UserAssetStore({ dir, ...opts });
}

class FakeRes extends Writable {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = {};
    this.chunks = [];
    this.headersSent = false;
  }
  _write(chunk, _enc, cb) {
    this.chunks.push(Buffer.from(chunk));
    cb();
  }
  setHeader(k, v) {
    this.headers[String(k).toLowerCase()] = v;
  }
  getHeader(k) {
    return this.headers[String(k).toLowerCase()];
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  body() {
    return Buffer.concat(this.chunks);
  }
}

function fakeReq({ token, userId = "u_jessica", slotId = "slot-1", role = "user", headers = {}, query = {} } = {}) {
  const req = new Readable({ read() {} });
  req.method = "GET";
  req.params = { token };
  req.query = query;
  req.headers = headers;
  req.user = { id: userId, slotId, role };
  req.complete = true;
  return req;
}

async function startRouterServer(router, usersByToken) {
  const app = express();
  const requireAuth = (req, res, next) => {
    const auth = String(req.headers.authorization || "");
    const tok = auth.replace(/^Bearer\s+/i, "").trim();
    const user = usersByToken[tok];
    if (!user) {
      res.status(401).json({ ok: false, code: "SLOT_AUTH_EXPIRED", error: "Unauthorized" });
      return;
    }
    req.user = { ...user };
    next();
  };
  app.use("/api/gemini", requireAuth, router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function createFakeRuntime({ slotId = "slot-1", cid = "cid_test", rawTurns = [], blobMap = {}, page = null } = {}) {
  const rt = new GeminiSlotRuntime(
    { id: slotId, name: slotId, enabled: 1, profile_dir: path.join(DATA_ROOT, slotId) },
    { configStore, nowFn: () => Date.now() }
  );
  rt.isLoginLocked = () => false;
  rt.isTempSession = () => false;
  rt.getProxyUrl = () => "direct";
  rt.getGoogleCookieHeader = async () => "SID=fake-cookie";
  rt.invalidateConvCache = async () => {};
  let currentUrl = `https://gemini.google.com/app/${cid}`;
  const fakePage = page || {
    url: () => currentUrl,
    goto: async (u) => {
      if (u) currentUrl = u;
    },
    reload: async () => {},
    waitForSelector: async () => {},
    waitForTimeout: async () => {},
    isClosed: () => false,
    evaluate: async (fn, arg) => {
      if (arg && typeof arg === "object" && typeof arg.blobUrl === "string") {
        const buf = blobMap[arg.blobUrl];
        if (!buf) return null;
        return { b64: buf.toString("base64"), mimeType: "image/png" };
      }
      const fnStr = typeof fn === "function" ? fn.toString() : String(fn || "");
      if (fnStr.includes("extractConversationDocument") || fnStr.includes("__gemTurnExtractor") || fnStr.includes("rawTurns")) {
        return {
          rawTurns,
          title: "Test Chat",
          url: currentUrl,
          hasModel: true,
          isGenerating: false,
          signInGate: false,
          notFound: false,
          turnCount: rawTurns.length,
        };
      }
      return {
        rawTurns,
        title: "Test Chat",
        url: currentUrl,
        hasModel: true,
        isGenerating: false,
        signInGate: false,
        notFound: false,
        turnCount: rawTurns.length,
      };
    },
  };
  rt.page = fakePage;
  rt.ensureReady = async () => fakePage;
  rt.enqueue = async (fn) => fn(rt);
  rt.enqueueForCid = async (_cid, fn) => fn(rt);
  rt.runConcurrentPageTask = async (fn) => fn(rt);
  return { rt, fakePage };
}

test("1a. Jessica Reproducer (media-stream-relay cache miss): generated token NEVER serves userAttachment bytes, even for legacy token or matching filename", async () => {
  const store = makeAssetStore("repro-1a");
  const cid = "cid_jessica_1a";
  const userId = "u_jessica";
  const slotId = "slot-1";

  // Turn 0: user uploaded selfie (also test filename collision `image-1.png`)
  store.put({
    ownerUserId: userId,
    slotId,
    cid,
    turnIndex: 0,
    itemIndex: 0,
    kindOrdinal: 0,
    slotKind: "userAttachment",
    mediaId: "upl_selfie_1",
    seed: "upl_selfie_1",
    filename: "image-1.png",
    mimeType: "image/jpeg",
    kind: "image",
    source: "upload",
    buffer: USER_JPEG_BYTES,
  });

  const genUpstreamUrl = "https://lh3.googleusercontent.com/rd-gg/GEN_PHOTO_REAL_1=s0";
  let upstreamFetches = 0;

  const relay = createMediaStreamRelay({
    store: configStore,
    assetStore: store,
    getSlotContext: async () => ({
      getProxyUrl: () => "direct",
      getGoogleCookieHeader: async () => "SID=ok",
    }),
    streamRequest: async (url) => {
      upstreamFetches += 1;
      assert.equal(url, genUpstreamUrl);
      return {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(GEN_PNG_BYTES.length) },
        stream: Readable.from([GEN_PNG_BYTES]),
        abort() {},
      };
    },
  });

  // New token with explicit sk:"media", ti:1, ii:0, ko:0
  const signedGen = signMediaToken({
    userId,
    slotId,
    url: genUpstreamUrl,
    kind: "image",
    filename: "image-1.png",
    mimeType: "image/png",
    cid,
    mediaId: "med_gen_1",
    slotKind: "media",
    turnIndex: 1,
    itemIndex: 0,
    kindOrdinal: 0,
    store: configStore,
  });
  assert.equal(signedGen.payload.sk, "media");
  assert.equal(signedGen.payload.ti, 1);
  assert.equal(signedGen.payload.ii, 0);
  assert.equal(signedGen.payload.ko, 0);

  const verified = verifyMediaToken(signedGen.token, { store: configStore });
  assert.equal(verified.sk, "media");
  assert.equal(verified.ti, 1);

  const res1 = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: signedGen.token, userId, slotId }), res1);
  assert.equal(res1.statusCode, 200);
  assert.deepEqual(res1.body(), GEN_PNG_BYTES, "MUST serve genuine generated photo, never user selfie");
  assert.equal(upstreamFetches, 1);

  // Verify tee persisted generated bytes with slotKind:"media" + coordinates
  const storedGen = store.findByMedia({ cid, mediaId: "med_gen_1", slotId, slotKind: "media" });
  assert.ok(storedGen, "tee must persist generated image into UserAssetStore");
  assert.equal(storedGen.slotKind, "media");
  assert.equal(storedGen.source, "generated-media");
  assert.equal(storedGen.turnIndex, 1);
  assert.equal(storedGen.itemIndex, 0);
  assert.equal(storedGen.kindOrdinal, 0);
  assert.deepEqual(store.readBuffer(storedGen), GEN_PNG_BYTES);

  // Legacy in-flight token without sk (only mid:"med_gen_2") must ALSO never hit userAttachment
  const legacyGen = signMediaToken({
    userId,
    slotId,
    url: genUpstreamUrl,
    kind: "image",
    filename: "image-1.png",
    mimeType: "image/png",
    cid,
    mediaId: "med_gen_2",
    store: configStore,
  });
  assert.equal(inferSlotKindFromMediaId("med_gen_2"), "media");
  const res2 = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: legacyGen.token, userId, slotId }), res2);
  assert.equal(res2.statusCode, 200);
  assert.deepEqual(res2.body(), GEN_PNG_BYTES);
  assert.equal(upstreamFetches, 2);

  // Confirm userAttachment lookup rejects med_ prefix directly
  assert.equal(
    store.findUserAttachment({
      cid,
      slotId,
      ownerUserId: userId,
      kind: "image",
      filename: "image-1.png",
      mediaId: "med_gen_999",
      allowConversationWideSingleFallback: true,
    }),
    null,
    "findUserAttachment must unconditionally reject med_ IDs"
  );
});

test("1b. Jessica Reproducer (upstream DOM re-scrape blob: + direct <img> / 304 collision + attachment-only prompt alignment)", async () => {
  const store = makeAssetStore("repro-1b");
  const cid = "cid_jessica_1b";
  const userId = "u_jessica";
  const userThumbUrl = "https://lh3.googleusercontent.com/gg/USER_UPLOAD_ABC=w400";
  const userFullUrl = "https://lh3.googleusercontent.com/gg/USER_UPLOAD_ABC=s0";
  const genBlobUrl = "blob:https://gemini.google.com/gen-photo-uuid-1";
  const fakePageObj = { id: "page-1" };

  assert.equal(
    canonicalGoogleMediaUrlKey(userThumbUrl),
    canonicalGoogleMediaUrlKey(userFullUrl),
    "FIFE resize variants must share canonical key"
  );

  // Direct HTML <img> tag load from <user-query> must NOT be heuristically bound to model's blob:
  const recent = [
    {
      url: userThumbUrl,
      kind: "image",
      ct: "image/jpeg",
      cl: 0,
      total: 0,
      isGenPath: true,
      isDirectImgTag: true,
      isFifeResizedThumb: true,
      page: fakePageObj,
      usedCount: 0,
      recordedAt: Date.now(),
    },
  ];
  const matchedMiss = matchRecentGoogleMediaForBlob(recent, {
    ct: "image/png",
    cl: 0,
    total: 0,
    page: fakePageObj,
    now: Date.now(),
  });
  assert.equal(matchedMiss, null, "must NOT bind generated blob: to direct <img> / FIFE resized <user-query> response");

  // Even if runtime._blobMediaMap somehow got poisoned before markKnownUserAttachmentUrl,
  // normalizeConversationTurns + captureUnresolvedBlobMediaFromPage reject the user upload URL
  // and capture real in-page blob bytes into UserAssetStore (slotKind:"media").
  const { rt, fakePage } = createFakeRuntime({
    slotId: "slot-1",
    blobMap: { [genBlobUrl]: GEN_PNG_BYTES },
  });
  rt.recordBlobMediaUrl(genBlobUrl, userThumbUrl, "image/png");

  const rawTurns = [
    {
      role: "user",
      markdown: "Turn this into watercolor",
      userAttachments: [
        { kind: "image", name: "selfie.jpg", upstreamUrl: userThumbUrl, mimeType: "image/jpeg" },
      ],
    },
    {
      role: "model",
      markdown: "Here is your watercolor painting:",
      media: [{ kind: "image", upstreamUrl: genBlobUrl, mimeType: "image/png" }],
      unresolvedBlobMedia: { image: 1, video: 0, audio: 0, file: 0, total: 1 },
    },
  ];

  const disallowedKeys = collectUserAttachmentUrlKeysFromRawTurns(rawTurns, rt);
  assert.ok(disallowedKeys.has(canonicalGoogleMediaUrlKey(userThumbUrl)));
  assert.equal(rt.resolveBlobMediaMeta(genBlobUrl), null, "markKnownUserAttachmentUrl must evict poisoned blob binding");

  const capturedModelRaw = await captureUnresolvedBlobMediaFromPage(fakePage, rawTurns[1], {
    runtime: rt,
    userId,
    cid,
    turnIndex: 1,
    assetStore: store,
    disallowedUserAttachmentUrlKeys: disallowedKeys,
  });
  assert.ok(capturedModelRaw.media[0].assetId, "real blob bytes must be captured into UserAssetStore");
  assert.equal(capturedModelRaw.media[0].upstreamUrl, "");
  assert.deepEqual(store.readBuffer(store.getMeta(capturedModelRaw.media[0].assetId)), GEN_PNG_BYTES);

  // Verify pre-CID empty cid refuses to write orphan assets
  const noCidCapture = await captureUnresolvedBlobMediaFromPage(fakePage, rawTurns[1], {
    runtime: rt,
    userId,
    cid: "",
    turnIndex: 1,
    assetStore: store,
    disallowedUserAttachmentUrlKeys: disallowedKeys,
  });
  assert.equal(noCidCapture.media[0].assetId, undefined, "empty cid must not write orphan asset");

  const normalized = normalizeConversationTurns([rawTurns[0], capturedModelRaw], {
    userId,
    slotId: "slot-1",
    cid,
    runtime: rt,
  });
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].userAttachments[0].slotKind, "userAttachment");
  assert.equal(normalized[1].media[0].slotKind, "media");
  assert.equal(normalized[1].media[0].kindOrdinal, 0);
  assert.equal(normalized[1].media[0].streamUrl, assetStreamUrl(capturedModelRaw.media[0].assetId));

  // Verify BROWSER_TURN_EXTRACTOR_SCRIPT preserves empty <user-query> when sibling <model-response> exists
  assert.ok(
    BROWSER_TURN_EXTRACTOR_SCRIPT.includes("if (uTurn.markdown || uTurn.userAttachments.length > 0 || mr) turns.push(uTurn)"),
    "extractConversationDocument must keep attachment-only user turn aligned when model-response exists"
  );
});

test("1c. Jessica Reproducer (refreshMediaTokens & POST /media/refresh): NEVER binds userAttachment to generated med_ ID", async () => {
  const store = makeAssetStore("repro-1c");
  const cid = "cid_jessica_1c";
  const userId = "u_jessica";
  const userThumbUrl = "https://lh3.googleusercontent.com/gg/USER_UPLOAD_ONLY=w400";
  const genBlobUrl = "blob:https://gemini.google.com/gen-blob-refresh";

  // Case A: Generated media is genuinely gone/unavailable upstream, only user attachment exists in freshList
  const { rt: rtDead } = createFakeRuntime({
    slotId: "slot-1",
    cid,
    rawTurns: [
      {
        role: "user",
        markdown: "Edit photo",
        userAttachments: [{ kind: "image", name: "image-1.png", upstreamUrl: userThumbUrl, mimeType: "image/jpeg" }],
      },
      {
        role: "model",
        markdown: "Done",
        media: [],
      },
    ],
  });

  await assert.rejects(
    () =>
      refreshMediaTokens(rtDead, {
        userId,
        cid,
        mediaIds: ["med_gen_missing_1"],
        mediaDescriptors: [
          { mediaId: "med_gen_missing_1", slotKind: "media", kind: "image", filename: "image-1.png", turnIndex: 1, itemIndex: 0, kindOrdinal: 0 },
        ],
      }),
    (err) => Number(err?.status) === 404,
    "When generated media is unavailable upstream, refresh MUST return 404 instead of substituting user upload"
  );

  // Case B: Generated media is an in-page blob: captured during extractRawConversationFromUpstream -> returns asset URL, NOT user upload
  const prevStore = assetMod.getUserAssetStore();
  assetMod.setUserAssetStoreForTests(store);
  try {
    const { rt: rtBlob } = createFakeRuntime({
      slotId: "slot-1",
      cid,
      blobMap: { [genBlobUrl]: GEN_PNG_BYTES },
      rawTurns: [
        {
          role: "user",
          markdown: "Edit photo",
          userAttachments: [{ kind: "image", name: "selfie.jpg", upstreamUrl: userThumbUrl, mimeType: "image/jpeg" }],
        },
        {
          role: "model",
          markdown: "Edited:",
          media: [{ kind: "image", upstreamUrl: genBlobUrl, mimeType: "image/png" }],
          unresolvedBlobMedia: { image: 1, video: 0, audio: 0, file: 0, total: 1 },
        },
      ],
    });

    const refreshed = await refreshMediaTokens(rtBlob, {
      userId,
      cid,
      mediaIds: ["med_gen_blob_1"],
      mediaDescriptors: [
        { mediaId: "med_gen_blob_1", slotKind: "media", kind: "image", turnIndex: 1, itemIndex: 0, kindOrdinal: 0 },
      ],
    });
    assert.equal(refreshed.items.length, 1);
    assert.equal(refreshed.items[0].slotKind, "media");
    assert.ok(refreshed.items[0].streamUrl.startsWith("/api/gemini/assets/ast_"));
    const meta = store.getMeta(refreshed.items[0].assetId);
    assert.ok(meta && matchesSlotKind(meta, "media"));
    assert.deepEqual(store.readBuffer(meta), GEN_PNG_BYTES);
  } finally {
    assetMod.setUserAssetStoreForTests(prevStore);
  }
});

test("2. Generated-Only Conversation: 4-image grid preserves distinct mediaId, kindOrdinal 0..3, assetId & exact bytes", async () => {
  const store = makeAssetStore("gen-only");
  const cid = "cid_gen_grid";
  const userId = "u_gen";
  const slotId = "slot-1";
  const genBufs = [GEN_PNG_BYTES, GEN_PNG_2_BYTES, GEN_PNG_3_BYTES, GEN_PNG_4_BYTES];

  const assets = genBufs.map((buf, i) =>
    store.put({
      ownerUserId: userId,
      slotId,
      cid,
      turnIndex: 1,
      itemIndex: i,
      kindOrdinal: i,
      slotKind: "media",
      mediaId: `med_grid_${i}`,
      filename: `image-${i + 1}.png`,
      mimeType: "image/png",
      kind: "image",
      source: "generated-media",
      buffer: buf,
    })
  );

  // Rehydrate cached turns with rotated mediaIds (coordinate lookup via findGeneratedMedia)
  const storedTurns = [
    { turnIndex: 0, role: "user", markdown: "Draw 4 cats", userAttachments: [], media: [] },
    {
      turnIndex: 1,
      role: "model",
      markdown: "Here are 4 cats:",
      media: genBufs.map((_, i) => ({
        mediaId: `med_rotated_${i}`,
        turnIndex: 1,
        itemIndex: i,
        kindOrdinal: i,
        slotKind: "media",
        kind: "image",
        name: `image-${i + 1}.png`,
        mimeType: "image/png",
      })),
    },
  ];

  const { turns } = rehydrateCachedTurns(storedTurns, {
    userId,
    slotId,
    cid,
    ownerUserId: userId,
    assetStore: store,
  });

  assert.equal(turns[1].media.length, 4);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(turns[1].media[i].assetId, assets[i].assetId);
    assert.equal(turns[1].media[i].streamUrl, assetStreamUrl(assets[i].assetId));
    assert.deepEqual(store.readBuffer(store.getMeta(turns[1].media[i].assetId)), genBufs[i]);
  }
});

test("3. User-Only Conversation: single photo, 3 photos, mixed [report.pdf, diagram.png], and duplicate upload bytes across turns all work", async () => {
  const store = makeAssetStore("user-only");
  const cid = "cid_user_only";
  const userId = "u_user_only";
  const slotId = "slot-1";

  const aPdf = store.put({
    ownerUserId: userId,
    slotId,
    cid,
    turnIndex: 0,
    itemIndex: 0,
    kindOrdinal: 0,
    slotKind: "userAttachment",
    mediaId: "upl_pdf_0",
    seed: "upl_pdf_0",
    filename: "report.pdf",
    mimeType: "application/pdf",
    kind: "file",
    source: "upload",
    buffer: USER_PDF_BYTES,
  });
  const aImg0 = store.put({
    ownerUserId: userId,
    slotId,
    cid,
    turnIndex: 0,
    itemIndex: 1,
    kindOrdinal: 0,
    slotKind: "userAttachment",
    mediaId: "upl_img_0",
    seed: "upl_img_0",
    filename: "diagram.png",
    mimeType: "image/png",
    kind: "image",
    source: "upload",
    buffer: USER_JPEG_BYTES,
  });
  // Legitimate duplicate upload of identical USER_JPEG_BYTES on Turn 2 must be allowed
  const aImg2 = store.put({
    ownerUserId: userId,
    slotId,
    cid,
    turnIndex: 2,
    itemIndex: 0,
    kindOrdinal: 0,
    slotKind: "userAttachment",
    mediaId: "upl_img_2",
    seed: "upl_img_2",
    filename: "diagram-again.png",
    mimeType: "image/png",
    kind: "image",
    source: "upload",
    buffer: USER_JPEG_BYTES,
  });
  assert.ok(aPdf && aImg0 && aImg2, "duplicate userAttachment uploads across turns must be permitted");

  // media-stream-relay serves userAttachment token with sk:"userAttachment" even when mediaId rotated to att_...
  const relay = createMediaStreamRelay({
    store: configStore,
    assetStore: store,
    getSlotContext: async () => ({
      getProxyUrl: () => "direct",
      getGoogleCookieHeader: async () => "SID=ok",
    }),
    streamRequest: async () => {
      throw new Error("should serve from UserAssetStore without upstream fetch");
    },
  });

  const attToken = signMediaToken({
    userId,
    slotId,
    url: "https://lh3.googleusercontent.com/gg/EXPIRED_USER_IMG=s0",
    kind: "image",
    filename: "uploaded-image.png",
    mimeType: "image/png",
    cid,
    mediaId: "att_rotated_0",
    slotKind: "userAttachment",
    turnIndex: 0,
    itemIndex: 1,
    kindOrdinal: 0,
    store: configStore,
  });

  const res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: attToken.token, userId, slotId }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body(), USER_JPEG_BYTES);
});

test("4. Mixed Multi-Turn & Sibling Kinds (image/video 206/audio/file) + mergePreserveGeneratedMedia + purgeGeneratedMediaFromTurn", async () => {
  const store = makeAssetStore("mixed-multi");
  const cid = "cid_mixed_multi";
  const userId = "u_mixed";
  const slotId = "slot-1";

  // Turn 0 user: [brief.pdf, ref1.jpg]
  const u0Pdf = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 0, itemIndex: 0, kindOrdinal: 0,
    slotKind: "userAttachment", mediaId: "upl_brief", seed: "upl_brief",
    filename: "brief.pdf", mimeType: "application/pdf", kind: "file", source: "upload", buffer: USER_PDF_BYTES,
  });
  const u0Img = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 0, itemIndex: 1, kindOrdinal: 0,
    slotKind: "userAttachment", mediaId: "upl_ref1", seed: "upl_ref1",
    filename: "ref1.jpg", mimeType: "image/jpeg", kind: "image", source: "upload", buffer: USER_JPEG_BYTES,
  });
  // Turn 1 model: [gen1.png, gen2.png] + summary.docx (generatedFile)
  const m1Gen1 = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 1, itemIndex: 0, kindOrdinal: 0,
    slotKind: "media", mediaId: "med_gen1", filename: "gen1.png", mimeType: "image/png",
    kind: "image", source: "generated-media", buffer: GEN_PNG_BYTES,
  });
  const m1Gen2 = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 1, itemIndex: 1, kindOrdinal: 1,
    slotKind: "media", mediaId: "med_gen2", filename: "gen2.png", mimeType: "image/png",
    kind: "image", source: "generated-media", buffer: GEN_PNG_2_BYTES,
  });
  // Turn 2 user: [ref2.png, clip.mp4]
  const u2Img = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 2, itemIndex: 0, kindOrdinal: 0,
    slotKind: "userAttachment", mediaId: "upl_ref2", seed: "upl_ref2",
    filename: "ref2.png", mimeType: "image/png", kind: "image", source: "upload", buffer: USER_JPEG_2_BYTES,
  });
  const u2Vid = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 2, itemIndex: 1, kindOrdinal: 0,
    slotKind: "userAttachment", mediaId: "upl_clip", seed: "upl_clip",
    filename: "clip.mp4", mimeType: "video/mp4", kind: "video", source: "upload", buffer: USER_CLIP_BYTES,
  });

  // Turn 3 model: veo.mp4 via complete 206 Range tee + gen3.webp + lyria.mp3
  const relay = createMediaStreamRelay({
    store: configStore,
    assetStore: store,
    getSlotContext: async () => ({
      getProxyUrl: () => "direct",
      getGoogleCookieHeader: async () => "SID=ok",
    }),
    streamRequest: async () => ({
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-length": String(GEN_VIDEO_BYTES.length),
        "content-range": `bytes 0-${GEN_VIDEO_BYTES.length - 1}/${GEN_VIDEO_BYTES.length}`,
      },
      stream: Readable.from([GEN_VIDEO_BYTES]),
      abort() {},
    }),
  });
  const veoTok = signMediaToken({
    userId, slotId, cid, mediaId: "med_veo_3", slotKind: "media",
    turnIndex: 3, itemIndex: 0, kindOrdinal: 0, kind: "video",
    filename: "veo.mp4", mimeType: "video/mp4",
    url: "https://lh3.googleusercontent.com/rd-gg-film/VEO_CLIP_3",
    store: configStore,
  });
  const resVeo = new FakeRes();
  await relay.handleMediaRequest(
    fakeReq({ token: veoTok.token, userId, slotId, headers: { range: "bytes=0-" } }),
    resVeo
  );
  assert.equal(resVeo.statusCode, 206);
  assert.deepEqual(resVeo.body(), GEN_VIDEO_BYTES);

  const m3Veo = store.findGeneratedMedia({ cid, slotId, ownerUserId: userId, turnIndex: 3, kind: "video", kindOrdinal: 0 });
  assert.ok(m3Veo, "complete 206 Range tee must persist slotKind:media with turnIndex/kindOrdinal");
  assert.equal(m3Veo.slotKind, "media");
  assert.deepEqual(store.readBuffer(m3Veo), GEN_VIDEO_BYTES);

  const m3Img = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 3, itemIndex: 1, kindOrdinal: 0,
    slotKind: "media", mediaId: "med_gen3", filename: "gen3.webp", mimeType: "image/webp",
    kind: "image", source: "generated-media", buffer: GEN_WEBP_BYTES,
  });
  const m3Aud = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 3, itemIndex: 2, kindOrdinal: 0,
    slotKind: "media", mediaId: "med_lyria3", filename: "lyria.mp3", mimeType: "audio/mpeg",
    kind: "audio", source: "generated-media", buffer: GEN_AUDIO_BYTES,
  });

  // Simulate background refresh overwriting turns without assetIds -> mergePreserveGeneratedMedia preserves them
  const existingTurns = [
    { turnIndex: 0, role: "user", markdown: "Brief", userAttachments: [{ mediaId: "upl_brief", assetId: u0Pdf.assetId, kind: "file", name: "brief.pdf" }, { mediaId: "upl_ref1", assetId: u0Img.assetId, kind: "image", name: "ref1.jpg" }] },
    { turnIndex: 1, role: "model", markdown: "Draft 1", media: [{ mediaId: "med_gen1", assetId: m1Gen1.assetId, kind: "image", kindOrdinal: 0 }, { mediaId: "med_gen2", assetId: m1Gen2.assetId, kind: "image", kindOrdinal: 1 }], generatedFiles: [{ fileId: "gf_summary", filename: "summary.docx" }] },
    { turnIndex: 2, role: "user", markdown: "Animate", userAttachments: [{ mediaId: "upl_ref2", assetId: u2Img.assetId, kind: "image", name: "ref2.png" }, { mediaId: "upl_clip", assetId: u2Vid.assetId, kind: "video", name: "clip.mp4" }] },
    { turnIndex: 3, role: "model", markdown: "Video + art + music", media: [{ mediaId: "med_veo_3", assetId: m3Veo.assetId, kind: "video", kindOrdinal: 0 }, { mediaId: "med_gen3", assetId: m3Img.assetId, kind: "image", kindOrdinal: 0 }, { mediaId: "med_lyria3", assetId: m3Aud.assetId, kind: "audio", kindOrdinal: 0 }] },
  ];
  const incomingBgTurns = [
    { turnIndex: 0, role: "user", markdown: "Brief", userAttachments: [{ mediaId: "att_dom_0", kind: "image", name: "uploaded-image.png" }] },
    { turnIndex: 1, role: "model", markdown: "Draft 1", media: [{ mediaId: "med_dom_1a", kind: "image" }, { mediaId: "med_dom_1b", kind: "image" }], generatedFiles: [{ fileId: "gf_summary", filename: "summary.docx" }] },
    { turnIndex: 2, role: "user", markdown: "Animate", userAttachments: [{ mediaId: "att_dom_2", kind: "image", name: "uploaded-image.png" }] },
    { turnIndex: 3, role: "model", markdown: "Video + art + music", media: [{ mediaId: "med_dom_v", kind: "video" }, { mediaId: "med_dom_i", kind: "image" }, { mediaId: "med_dom_a", kind: "audio" }] },
  ];

  const merged = mergePreserveGeneratedMedia(
    mergePreserveUserAttachments(incomingBgTurns, existingTurns),
    existingTurns
  );
  assert.equal(merged[0].userAttachments[0].assetId, u0Pdf.assetId);
  assert.equal(merged[0].userAttachments[1].assetId, u0Img.assetId);
  assert.equal(merged[1].media[0].assetId, m1Gen1.assetId);
  assert.equal(merged[1].media[1].assetId, m1Gen2.assetId);
  assert.equal(merged[2].userAttachments[0].assetId, u2Img.assetId);
  assert.equal(merged[2].userAttachments[1].assetId, u2Vid.assetId);
  assert.equal(merged[3].media[0].assetId, m3Veo.assetId);
  assert.equal(merged[3].media[1].assetId, m3Img.assetId);
  assert.equal(merged[3].media[2].assetId, m3Aud.assetId);

  // Regenerating turn 3 purges ONLY turn 3 generated media, keeping turn 1 generated media and all userAttachments
  const purged = store.purgeGeneratedMediaFromTurn({ cid, slotId, exactTurnIndex: 3 });
  assert.equal(purged, 3);
  assert.equal(store.getMeta(m3Veo.assetId), null);
  assert.equal(store.getMeta(m3Img.assetId), null);
  assert.equal(store.getMeta(m3Aud.assetId), null);
  assert.ok(store.getMeta(m1Gen1.assetId), "earlier model turn generated media preserved");
  assert.ok(store.getMeta(u0Img.assetId) && store.getMeta(u2Vid.assetId), "all userAttachments preserved");
});

test("5. Cross-Device Cold Open, Cross-Slot (ZZY All Slots), Migrated Timeline & Internal Share + Revocation", async () => {
  const store = makeAssetStore("cross-device");
  const localCache = createLocalTextCacheStore(dbMod.db, { enabled: true });
  const migMgr = createConversationMigrationManager({ dbHandle: dbMod.db });
  const cid = "cid_cross_dev_5";
  const ownerId = "u_zzy";
  const viewerId = "u_viewer";

  // Seed DB gemini_slots + users + user_slots + user_conversations so cross-slot ZZY owner routing works end-to-end
  const isoNow = new Date().toISOString();
  const numNow = Date.now();
  dbMod.db.prepare(
    `INSERT OR REPLACE INTO gemini_slots(id, name, profile_dir, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`
  ).run("slot-1", "Slot 1", path.join(DATA_ROOT, "slot-1"), isoNow, isoNow);
  dbMod.db.prepare(
    `INSERT OR REPLACE INTO gemini_slots(id, name, profile_dir, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`
  ).run("slot-2", "Slot 2", path.join(DATA_ROOT, "slot-2"), isoNow, isoNow);
  dbMod.db.prepare(
    `INSERT OR REPLACE INTO users(id, username, password_hash, role, slot_id, enabled, created_at, updated_at) VALUES (?, ?, 'hash', 'user', 'slot-2', 1, ?, ?)`
  ).run(ownerId, "zzy", isoNow, isoNow);
  dbMod.db.prepare(
    `INSERT OR REPLACE INTO users(id, username, password_hash, role, slot_id, enabled, created_at, updated_at) VALUES (?, ?, 'hash', 'user', 'slot-2', 1, ?, ?)`
  ).run(viewerId, "viewer", isoNow, isoNow);
  dbMod.db.prepare(
    `INSERT OR REPLACE INTO user_slots(user_id, slot_target, local_slot_id, is_default, created_at) VALUES (?, ?, ?, ?, ?)`
  ).run(ownerId, "slot-1", "slot-1", 0, isoNow);
  dbMod.db.prepare(
    `INSERT OR REPLACE INTO user_slots(user_id, slot_target, local_slot_id, is_default, created_at) VALUES (?, ?, ?, ?, ?)`
  ).run(ownerId, "slot-2", "slot-2", 1, isoNow);
  dbMod.db.prepare(
    `INSERT OR REPLACE INTO user_slots(user_id, slot_target, local_slot_id, is_default, created_at) VALUES (?, ?, ?, ?, ?)`
  ).run(viewerId, "slot-2", "slot-2", 1, isoNow);
  dbMod.db.prepare(
    `INSERT OR REPLACE INTO user_conversations(slot_id, cid, user_id, mode, created_at, updated_at) VALUES (?, ?, ?, 'chat', ?, ?)`
  ).run("slot-1", cid, ownerId, numNow, numNow);

  const userAsset = store.put({
    ownerUserId: ownerId,
    slotId: "slot-1",
    cid,
    turnIndex: 0,
    itemIndex: 0,
    kindOrdinal: 0,
    slotKind: "userAttachment",
    mediaId: "upl_cross_0",
    seed: "upl_cross_0",
    filename: "portrait.jpg",
    mimeType: "image/jpeg",
    kind: "image",
    source: "upload",
    buffer: USER_JPEG_BYTES,
  });
  const genAsset = store.put({
    ownerUserId: ownerId,
    slotId: "slot-1",
    cid,
    turnIndex: 1,
    itemIndex: 0,
    kindOrdinal: 0,
    slotKind: "media",
    mediaId: "med_cross_1",
    filename: "generated.png",
    mimeType: "image/png",
    kind: "image",
    source: "generated-media",
    buffer: GEN_PNG_BYTES,
  });

  // Save conversation in localTextCache on slot-1 (upstream URLs are dead/expired)
  localCache.saveConversationText("slot-1", cid, {
    userId: ownerId,
    title: "Cross Device Photo Edit",
    turns: [
      {
        turnIndex: 0,
        role: "user",
        markdown: "Make it studio lighting",
        userAttachments: [
          {
            mediaId: "att_dom_rotated",
            turnIndex: 0,
            itemIndex: 0,
            kindOrdinal: 0,
            slotKind: "userAttachment",
            kind: "image",
            name: "uploaded-image.png",
            mimeType: "image/jpeg",
          },
        ],
      },
      {
        turnIndex: 1,
        role: "model",
        markdown: "Done!",
        media: [
          {
            mediaId: "med_dom_rotated",
            turnIndex: 1,
            itemIndex: 0,
            kindOrdinal: 0,
            slotKind: "media",
            kind: "image",
            name: "image-1.png",
            mimeType: "image/png",
          },
        ],
      },
    ],
  });

  const { rt: rt1 } = createFakeRuntime({ slotId: "slot-1" });
  const { rt: rt2 } = createFakeRuntime({ slotId: "slot-2" });
  let shareActive = true;
  const shareToken = "shr_internal_cross_5";

  const slotPool = {
    configStore,
    db: dbMod.db,
    localTextCache: localCache,
    getSlot: (id) => (id === "slot-1" ? rt1 : id === "slot-2" ? rt2 : null),
    getSlotById: (id) => (id === "slot-1" ? rt1 : id === "slot-2" ? rt2 : null),
    getSlotRuntime: (id) => (id === "slot-1" ? rt1 : id === "slot-2" ? rt2 : null),
    getSlotRecord: (id) => ({ id, name: id, enabled: 1 }),
    getConversationOwner: (c) => (c === cid ? { slotId: "slot-1", userId: ownerId, mode: "chat" } : null),
    resolveConversationOriginSlot: () => "slot-1",
    isUserAllowedOnSlot: (uid, sid) => uid === ownerId && (sid === "slot-1" || sid === "slot-2"),
    isUserAuthorizedForSlot: (uid, sid) => uid === ownerId && (sid === "slot-1" || sid === "slot-2"),
    getInternalShare: (c) =>
      shareActive && c === cid ? { shareToken, cid, slotId: "slot-1", ownerUserId: ownerId, active: true } : null,
    getInternalShareByToken: (tok) =>
      shareActive && tok === shareToken ? { shareToken, cid, slotId: "slot-1", ownerUserId: ownerId, active: true } : null,
    isInternallyShared: (c, sid, tok) =>
      Boolean(shareActive && c === cid && sid === "slot-1" && (!tok || tok === shareToken)),
    isConversationInternallyShared: (c, sid) => Boolean(shareActive && c === cid && sid === "slot-1"),
    updateConversationMeta: () => {},
  };

  const router = createWorkspaceRouter({
    db: dbMod.db,
    slotPool,
    requireAuth: (_req, _res, next) => next(),
    mediaStreamRelay: false,
    uploadStreamRelay: false,
    assetStore: store,
    migrationManager: migMgr,
    conversationsMod: {
      getConversation: async () => {
        throw new Error("should serve from localTextCache + UserAssetStore without hitting expired upstream");
      },
    },
    streamRequest: async () => {
      throw new Error("upstream /rd-gg/ expired to 403 — must serve durable assets");
    },
  });

  const srv = await startRouterServer(router, {
    tok_zzy_slot2: { id: ownerId, slotId: "slot-2", role: "user" },
    tok_viewer: { id: viewerId, slotId: "slot-2", role: "user" },
  });
  try {
    // Cold Device B (owner active on slot-2, chat lives on slot-1)
    const convRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/${cid}`, {
      headers: { Authorization: "Bearer tok_zzy_slot2" },
    });
    const convBodyText = await convRes.text();
    assert.equal(convRes.status, 200, `unexpected convRes status=${convRes.status}: ${convBodyText}`);
    const convData = JSON.parse(convBodyText);
    assert.equal(convData.turns[0].userAttachments[0].streamUrl, assetStreamUrl(userAsset.assetId));
    assert.equal(convData.turns[1].media[0].streamUrl, assetStreamUrl(genAsset.assetId));

    // Fetch both asset URLs as owner on slot-2
    const uResp = await fetch(`${srv.baseUrl}${convData.turns[0].userAttachments[0].streamUrl}`, {
      headers: { Authorization: "Bearer tok_zzy_slot2" },
    });
    assert.equal(uResp.status, 200);
    assert.deepEqual(Buffer.from(await uResp.arrayBuffer()), USER_JPEG_BYTES);

    const gResp = await fetch(`${srv.baseUrl}${convData.turns[1].media[0].streamUrl}`, {
      headers: { Authorization: "Bearer tok_zzy_slot2" },
    });
    assert.equal(gResp.status, 200);
    assert.deepEqual(Buffer.from(await gResp.arrayBuffer()), GEN_PNG_BYTES);

    // Internal share read by viewer on slot-2 -> 200 for generated asset, then 403 after share revocation
    const shRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/${cid}?shareToken=${shareToken}`, {
      headers: { Authorization: "Bearer tok_viewer" },
    });
    assert.equal(shRes.status, 200);
    const shData = await shRes.json();
    assert.ok(shData.turns[1].media[0].streamUrl.includes(`shareToken=${shareToken}`));

    const shImg = await fetch(`${srv.baseUrl}${shData.turns[1].media[0].streamUrl}`, {
      headers: { Authorization: "Bearer tok_viewer" },
    });
    assert.equal(shImg.status, 200);
    assert.deepEqual(Buffer.from(await shImg.arrayBuffer()), GEN_PNG_BYTES);

    shareActive = false;
    const shRevoked = await fetch(`${srv.baseUrl}${shData.turns[1].media[0].streamUrl}`, {
      headers: { Authorization: "Bearer tok_viewer" },
    });
    assert.equal(shRevoked.status, 403, "revoked internal share must immediately return 403");

    // Migrated logical conversation (formatCleanTimelineTurns): verify strict slotKind separation on cold Device B
    const migLocalCid = "lc_mig_cross_5";
    migMgr.ensureLogicalConversation({
      localConvId: migLocalCid,
      ownerUserId: ownerId,
      title: "Migrated Photo Edit",
      activeSlotId: "slot-1",
      upstreamConvId: cid,
      mode: "chat",
    });
    migMgr.appendCleanTurn(migLocalCid, {
      role: "user",
      markdown: "Make it studio lighting",
      attachmentsMeta: [
        { mediaId: "upl_cross_0", kind: "image", name: "portrait.jpg", mimeType: "image/jpeg", itemIndex: 0, kindOrdinal: 0 },
      ],
      sourceSlotId: "slot-1",
      sourceUpstreamCid: cid,
    });
    migMgr.appendCleanTurn(migLocalCid, {
      role: "assistant",
      markdown: "Done!",
      extra: {
        media: [
          { mediaId: "med_cross_1", kind: "image", mimeType: "image/png", itemIndex: 0, kindOrdinal: 0 },
        ],
      },
      sourceSlotId: "slot-1",
      sourceUpstreamCid: cid,
    });
    const migRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/${migLocalCid}`, {
      headers: { Authorization: "Bearer tok_zzy_slot2" },
    });
    assert.equal(migRes.status, 200);
    const migData = await migRes.json();
    assert.equal(migData.turns[0].userAttachments[0].streamUrl, assetStreamUrl(userAsset.assetId));
    assert.equal(migData.turns[1].media[0].streamUrl, assetStreamUrl(genAsset.assetId));
  } finally {
    await srv.close();
  }
});

test("6. Task Mode & Post-30d Stub Re-Fetch / Clean Error (strict role separation on stub rehydration)", async () => {
  let fakeNow = Date.now();
  const store = makeAssetStore("task-30d", { ttlMs: 30 * DAY_MS, nowFn: () => fakeNow });
  const cid = "cid_task_30d";
  const userId = "u_task";
  const slotId = "slot-1";
  const userUrl = "https://lh3.googleusercontent.com/gg/TASK_USER_REF=s0";
  const genBlobUrl = "blob:https://gemini.google.com/task-chart-blob";

  const userStubSeed = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 0, itemIndex: 0, kindOrdinal: 0,
    slotKind: "userAttachment", mediaId: "upl_task_img", seed: "upl_task_img",
    filename: "ref.jpg", mimeType: "image/jpeg", kind: "image", source: "upload", buffer: USER_JPEG_BYTES,
  });
  const docStubSeed = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 0, itemIndex: 1, kindOrdinal: 0,
    slotKind: "userAttachment", mediaId: "upl_task_pdf", seed: "upl_task_pdf",
    filename: "spec.pdf", mimeType: "application/pdf", kind: "file", source: "upload", buffer: USER_PDF_BYTES,
  });
  const genStubSeed = store.put({
    ownerUserId: userId, slotId, cid, turnIndex: 1, itemIndex: 0, kindOrdinal: 0,
    slotKind: "media", mediaId: "med_task_chart",
    filename: "chart.png", mimeType: "image/png", kind: "image", source: "generated-media", buffer: GEN_CHART_BYTES,
  });

  // Advance clock > 30 days and sweepExpired -> all 3 become byte-less stubs
  fakeNow += 31 * DAY_MS;
  assert.equal(store.sweepExpired(fakeNow), 3);
  assert.equal(store.getMeta(genStubSeed.assetId), null);
  assert.ok(store.getStubMeta(genStubSeed.assetId));

  let upstreamGenAvailable = true;
  const { rt } = createFakeRuntime({ slotId });
  rt.rememberTaskCid?.(cid);

  const slotPool = {
    configStore,
    db: dbMod.db,
    getSlot: () => rt,
    getSlotById: () => rt,
    getSlotRuntime: () => rt,
    getSlotRecord: () => ({ id: slotId, name: slotId, enabled: 1 }),
    getConversationOwner: () => ({ slotId, userId, mode: "task" }),
    isUserAllowedOnSlot: () => true,
    isUserAuthorizedForSlot: () => true,
  };

  const router = createWorkspaceRouter({
    db: dbMod.db,
    slotPool,
    requireAuth: (_req, _res, next) => next(),
    mediaStreamRelay: false,
    uploadStreamRelay: false,
    assetStore: store,
    conversationsMod: {
      refreshMediaTokens: async (_rt, { mediaDescriptors }) => {
        const items = [];
        const refreshed = {};
        const missingIds = [];
        for (const d of mediaDescriptors || []) {
          if (d.slotKind === "media") {
            if (upstreamGenAvailable) {
              // Simulate captureUnresolvedBlobMediaFromPage re-capturing Task inline blob
              const freshMeta = store.put({
                ownerUserId: userId,
                slotId,
                cid,
                turnIndex: 1,
                itemIndex: 0,
                kindOrdinal: 0,
                slotKind: "media",
                mediaId: "med_task_chart_fresh",
                filename: "chart.png",
                mimeType: "image/png",
                kind: "image",
                source: "generated-media",
                buffer: GEN_CHART_BYTES,
              });
              const it = {
                mediaId: d.mediaId,
                assetId: freshMeta.assetId,
                slotKind: "media",
                kind: "image",
                streamUrl: assetStreamUrl(freshMeta.assetId),
                filename: "chart.png",
                mimeType: "image/png",
              };
              items.push(it);
              refreshed[d.mediaId] = it;
            } else {
              missingIds.push(d.mediaId);
            }
          } else if (d.slotKind === "userAttachment") {
            const tok = signMediaToken({
              userId, slotId, cid, mediaId: d.mediaId, slotKind: "userAttachment",
              kind: "image", filename: "ref.jpg", mimeType: "image/jpeg", url: userUrl, store: configStore,
            });
            const it = {
              mediaId: d.mediaId,
              slotKind: "userAttachment",
              kind: "image",
              streamUrl: tok.streamUrl,
              filename: "ref.jpg",
              mimeType: "image/jpeg",
            };
            items.push(it);
            refreshed[d.mediaId] = it;
          }
        }
        if (items.length === 0) {
          const e = new Error("Not found");
          e.status = 404;
          e.code = "NOT_FOUND";
          throw e;
        }
        return { ok: true, cid, items, refreshed, missingIds };
      },
    },
    streamRequest: async (url) => {
      assert.equal(url, userUrl);
      return {
        status: 200,
        headers: { "content-type": "image/jpeg", "content-length": String(USER_JPEG_BYTES.length) },
        stream: Readable.from([USER_JPEG_BYTES]),
        abort() {},
      };
    },
  });

  const srv = await startRouterServer(router, {
    tok_task: { id: userId, slotId, role: "user" },
  });
  try {
    // Re-fetch expired Task generated chart stub -> succeeds from blob re-capture with GEN_CHART_BYTES
    const genRes = await fetch(`${srv.baseUrl}${assetStreamUrl(genStubSeed.assetId)}`, {
      headers: { Authorization: "Bearer tok_task" },
    });
    assert.equal(genRes.status, 200);
    assert.deepEqual(Buffer.from(await genRes.arrayBuffer()), GEN_CHART_BYTES);

    // Re-fetch expired user reference image stub -> succeeds with USER_JPEG_BYTES
    const userRes = await fetch(`${srv.baseUrl}${assetStreamUrl(userStubSeed.assetId)}`, {
      headers: { Authorization: "Bearer tok_task" },
    });
    assert.equal(userRes.status, 200);
    assert.deepEqual(Buffer.from(await userRes.arrayBuffer()), USER_JPEG_BYTES);

    // Expired uploaded PDF document still returns 410 ATTACHMENT_EXPIRED
    const docRes = await fetch(`${srv.baseUrl}${assetStreamUrl(docStubSeed.assetId)}`, {
      headers: { Authorization: "Bearer tok_task" },
    });
    assert.equal(docRes.status, 410);
    const docJson = await docRes.json();
    assert.equal(docJson.code, "ATTACHMENT_EXPIRED");

    // Now expire again and make upstream generated media unavailable -> MUST return 410/404 clean error, NEVER USER_JPEG_BYTES
    fakeNow += 31 * DAY_MS;
    store.sweepExpired(fakeNow);
    upstreamGenAvailable = false;
    const deadGenRes = await fetch(`${srv.baseUrl}${assetStreamUrl(genStubSeed.assetId)}`, {
      headers: { Authorization: "Bearer tok_task" },
    });
    assert.ok(deadGenRes.status === 410 || deadGenRes.status === 404, `expected 410/404, got ${deadGenRes.status}`);
    const deadBuf = Buffer.from(await deadGenRes.arrayBuffer());
    assert.notDeepEqual(deadBuf, USER_JPEG_BYTES, "unavailable generated media must NEVER fall back to user upload bytes");
  } finally {
    await srv.close();
  }
});

test("7. Self-Heal of Pre-Existing Poisoned 0e73fb7 State (UserAssetStore SHA-256 purge + localTextCache URL strip)", async () => {
  const dir = path.join(DATA_ROOT, `assets-poison-${crypto.randomBytes(3).toString("hex")}`);
  const cid = "cid_poisoned_0e73fb7";
  const userId = "u_alice";
  const slotId = "slot-1";
  const userUploadUrl = "https://lh3.googleusercontent.com/gg/ALICE_UPLOAD_XYZ=w400";
  const userUploadUrlS0 = "https://lh3.googleusercontent.com/gg/ALICE_UPLOAD_XYZ=s0";

  // Seed disk with legitimate userAttachment AND a poisoned generated-media asset with identical USER_JPEG_BYTES
  const store1 = new UserAssetStore({ dir });
  const legitUpload = store1.put({
    ownerUserId: userId, slotId, cid, turnIndex: 0, itemIndex: 0, kindOrdinal: 0,
    slotKind: "userAttachment", mediaId: "upl_alice_0", seed: "upl_alice_0",
    filename: "alice.jpg", mimeType: "image/jpeg", kind: "image", source: "upload", buffer: USER_JPEG_BYTES,
  });
  assert.ok(legitUpload);

  // Runtime put() guard must immediately reject writing USER_JPEG_BYTES as slotKind:"media" in same cid
  const blockedPoison = store1.put({
    ownerUserId: userId, slotId, cid, turnIndex: 1, itemIndex: 0, kindOrdinal: 0,
    slotKind: "media", mediaId: "med_poison_live",
    filename: "image-1.png", mimeType: "image/png", kind: "image", source: "generated-media", buffer: USER_JPEG_BYTES,
  });
  assert.equal(blockedPoison, null, "UserAssetStore.put() must block writing userAttachment byte hash into slotKind:media");

  // Simulate pre-existing on-disk poisoned sidecar from <=0e73fb7
  const poisonedId = userAssetIdFor(userId, `${slotId}|${cid}|med_poison_disk`);
  const { bin: pBin, meta: pMeta } = store1.pathsFor(userId, poisonedId);
  fs.mkdirSync(path.dirname(pBin), { recursive: true });
  fs.writeFileSync(pBin, USER_JPEG_BYTES);
  fs.writeFileSync(
    pMeta,
    JSON.stringify({
      assetId: poisonedId,
      ownerUserId: userId,
      slotId,
      cid,
      turnIndex: 1,
      itemIndex: 0,
      kindOrdinal: 0,
      slotKind: "media",
      mediaId: "med_poison_disk",
      filename: "image-1.png",
      mimeType: "image/png",
      kind: "image",
      source: "generated-media",
      size: USER_JPEG_BYTES.length,
      sha256: legitUpload.sha256,
      hasBytes: true,
      createdAt: Date.now(),
      lastAccessAt: Date.now(),
      expiresAt: Date.now() + 30 * DAY_MS,
    })
  );

  // Reload fresh UserAssetStore -> _ensureIndex() automatically deletes poisoned entry while keeping user upload
  const store2 = new UserAssetStore({ dir });
  assert.equal(store2.getMeta(poisonedId), null, "poisoned generated-media asset must be deleted on index load");
  assert.equal(fs.existsSync(pBin), false, "poisoned .bin file must be unlinked");
  assert.ok(store2.getMeta(legitUpload.assetId), "legitimate user upload must remain intact");
  assert.equal(effectiveSlotKindOfMeta(legitUpload), "userAttachment");

  // local-text-cache sanitize + rehydrate strip poisoned _upstreamUrl (even across =w400 vs =s0 FIFE suffix!)
  const poisonedTurns = [
    {
      turnIndex: 0,
      role: "user",
      markdown: "Enhance",
      userAttachments: [
        { mediaId: "upl_alice_0", assetId: legitUpload.assetId, kind: "image", name: "alice.jpg", _upstreamUrl: userUploadUrl },
      ],
    },
    {
      turnIndex: 1,
      role: "model",
      markdown: "Enhanced:",
      media: [
        { mediaId: "med_alice_1", kind: "image", name: "image-1.png", _upstreamUrl: userUploadUrlS0 },
      ],
    },
  ];

  const sanitized = sanitizeTurnsForLocalTextCache(poisonedTurns, null, { cid });
  assert.equal(sanitized.turns[1].media[0]._upstreamUrl, undefined, "sanitizeTurnsForLocalTextCache must strip user-upload URL from turn.media");

  const rehydrated = rehydrateCachedTurns(poisonedTurns, {
    runtime: {
      slotId,
      signMediaToken: (uid, meta) => signMediaToken({ ...meta, userId: uid, store: configStore }),
    },
    userId,
    slotId,
    cid,
    ownerUserId: userId,
    assetStore: store2,
  });
  assert.equal(rehydrated.turns[1].media[0].streamUrl, "", "rehydrateCachedTurns must strip poisoned user-upload URL from model turn");
  assert.equal(rehydrated.missingMediaSign, true, "missingMediaSign must trigger clean upstream re-extraction");
  assert.equal(rehydrated.turns[0].userAttachments[0].streamUrl, assetStreamUrl(legitUpload.assetId));
});
