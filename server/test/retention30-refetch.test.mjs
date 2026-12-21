import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import express from "express";

// Workspace-only test data dir (never /tmp, never the live data dir).
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOD_WORK_DIR = path.resolve(TEST_DIR, "../../..");
const DATA_ROOT = fs.mkdtempSync(path.join(MOD_WORK_DIR, ".test-retention30-"));
process.env.DATA_DIR = path.join(DATA_ROOT, "data");

const dbMod = await import("../src/db.mjs");
const relayMod = await import("../src/relay-provider.mjs");
const mediaRelayMod = await import("../src/media-stream-relay.mjs");
const assetMod = await import("../src/user-asset-store.mjs");
const extractorMod = await import("../src/turn-extractor.mjs");
const genCacheMod = await import("../src/generated-file-cache.mjs");
const localCacheMod = await import("../src/local-text-cache.mjs");
const convMod = await import("../src/slot-conversations.mjs");
const chatMod = await import("../src/slot-chat-actions.mjs");
const migMod = await import("../src/conversation-migration.mjs");
const routesMod = await import("../src/workspace-routes.mjs");

const { signMediaToken, verifyMediaToken } = relayMod;
const { createMediaStreamRelay } = mediaRelayMod;
const { UserAssetStore, USER_ASSET_TTL_MS, USER_UPLOAD_FILE_TTL_MS, assetStreamUrl } = assetMod;
const { GeneratedFileCache, GENERATED_FILE_CACHE_TTL_MS } = genCacheMod;
const { upgradeGoogleFifeUrl, normalizeExtractedTurn } = extractorMod;
const { refreshMediaTokens } = convMod;
const { downloadGeneratedFile, serializePreviewTableDelimited } = chatMod;
const { createConversationMigrationManager } = migMod;
const { createWorkspaceRouter } = routesMod;

const SECRET = "c".repeat(64);
const DAY_MS = 24 * 60 * 60 * 1000;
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

// ============================================================================
// 1. Unified 30-day TTL constants & FIFE URL upgrade
// ============================================================================

test("30d unified retention TTLs & FIFE /gg/ upgrade (leaves /rd-gg/ untouched)", () => {
  assert.equal(USER_ASSET_TTL_MS, 30 * DAY_MS);
  assert.equal(USER_UPLOAD_FILE_TTL_MS, 30 * DAY_MS);
  assert.equal(GENERATED_FILE_CACHE_TTL_MS, 30 * DAY_MS);

  const up1 = upgradeGoogleFifeUrl("https://lh3.googleusercontent.com/gg/USER_IMG_001=w400-h400");
  assert.equal(up1.url, "https://lh3.googleusercontent.com/gg/USER_IMG_001=s0");
  assert.equal(up1.fallbackUrl, "https://lh3.googleusercontent.com/gg/USER_IMG_001=w400-h400");

  const up2 = upgradeGoogleFifeUrl("https://lh3.googleusercontent.com/gg/USER_IMG_002=s512-rj?authuser=0");
  assert.equal(up2.url, "https://lh3.googleusercontent.com/gg/USER_IMG_002=s0?authuser=0");
  assert.equal(up2.fallbackUrl, "https://lh3.googleusercontent.com/gg/USER_IMG_002=s512-rj?authuser=0");

  // Signed /rd-gg/, /gg-dl/, /rd-gg-dl/, /rd-gg-film/ MUST NOT be mutated.
  for (const untouchable of [
    "https://lh3.googleusercontent.com/rd-gg/SIGNED=w400-h400",
    "https://lh3.googleusercontent.com/gg-dl/SIGNED=s512",
    "https://lh3.googleusercontent.com/rd-gg-dl/SIGNED=w200",
    "https://lh3.googleusercontent.com/rd-gg-film/SIGNED=s300",
    "https://lh3.googleusercontent.com/gg/ALREADY=s0",
  ]) {
    const out = upgradeGoogleFifeUrl(untouchable);
    assert.equal(out.url, untouchable);
    assert.equal(out.fallbackUrl, "");
  }
});

// ============================================================================
// 2. Media relay 206 Range persistence (complete + partial) & FIFE =s0 fallback
// ============================================================================

test("media relay: Range 206 complete and partial responses persist Veo video into UserAssetStore; FIFE =s0 falls back on 403", async () => {
  const store = new UserAssetStore({ dir: path.join(DATA_ROOT, "relay-206") });
  const videoBytes = Buffer.from("0123456789abcdef");

  // Case A: Complete 206 (bytes 0-15/16) persists directly via tee.
  let calls = 0;
  const relayA = createMediaStreamRelay({
    getSlotContext: async () => ({ getProxyUrl: () => "", getGoogleCookieHeader: async () => "" }),
    getSecretHex: () => SECRET,
    store: configStore,
    assetStore: store,
    streamRequest: async () => {
      calls += 1;
      return {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": `bytes 0-${videoBytes.length - 1}/${videoBytes.length}`,
          "content-length": String(videoBytes.length),
        },
        stream: Readable.from([videoBytes]),
        abort: () => {},
      };
    },
  });
  const tokA = signMediaToken({
    userId: "alice",
    slotId: "slot-1",
    url: "https://lh3.googleusercontent.com/rd-gg-film/veo1.mp4",
    kind: "video",
    filename: "veo1.mp4",
    mimeType: "video/mp4",
    cid: "cid-veo",
    mediaId: "med_veo_1",
    secretHex: SECRET,
  });
  let res = new FakeRes();
  await relayA.handleMediaRequest(
    fakeReq({ token: tokA.token, userId: "alice", headers: { range: "bytes=0-" } }),
    res
  );
  assert.equal(res.statusCode, 206);
  assert.deepEqual(res.body(), videoBytes);
  const storedA = store.findByMedia({ cid: "cid-veo", mediaId: "med_veo_1" });
  assert.ok(storedA, "complete 206 range must persist video bytes in UserAssetStore");
  assert.deepEqual(store.readBuffer(storedA), videoBytes);
  assert.equal(calls, 1);

  // Case B: Partial 206 (bytes 0-3/16) triggers deduped background non-Range fetch to persist full bytes.
  const reqHeadersSeen = [];
  const relayB = createMediaStreamRelay({
    getSlotContext: async () => ({ getProxyUrl: () => "", getGoogleCookieHeader: async () => "" }),
    getSecretHex: () => SECRET,
    store: configStore,
    assetStore: store,
    streamRequest: async (_url, opts) => {
      reqHeadersSeen.push(opts.headers);
      if (opts.headers?.range) {
        return {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-3/${videoBytes.length}`,
            "content-length": "4",
          },
          stream: Readable.from([videoBytes.subarray(0, 4)]),
          abort: () => {},
        };
      }
      return {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": String(videoBytes.length) },
        stream: Readable.from([videoBytes]),
        abort: () => {},
      };
    },
  });
  const tokB = signMediaToken({
    userId: "alice",
    slotId: "slot-1",
    url: "https://lh3.googleusercontent.com/rd-gg-film/veo2.mp4",
    kind: "video",
    filename: "veo2.mp4",
    mimeType: "video/mp4",
    cid: "cid-veo",
    mediaId: "med_veo_2",
    secretHex: SECRET,
  });
  res = new FakeRes();
  await relayB.handleMediaRequest(
    fakeReq({ token: tokB.token, userId: "alice", headers: { range: "bytes=0-3" } }),
    res
  );
  assert.equal(res.statusCode, 206);
  assert.equal(res.body().toString(), "0123");
  // Wait briefly for background non-Range fetch to finish.
  for (let i = 0; i < 30 && !store.findByMedia({ cid: "cid-veo", mediaId: "med_veo_2" }); i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const storedB = store.findByMedia({ cid: "cid-veo", mediaId: "med_veo_2" });
  assert.ok(storedB, "partial 206 triggers background full fetch into UserAssetStore");
  assert.deepEqual(store.readBuffer(storedB), videoBytes);
  assert.equal(reqHeadersSeen.length, 2);

  // Case C: FIFE =s0 fallback to raw URL when =s0 returns 403.
  const urlsTried = [];
  const relayC = createMediaStreamRelay({
    getSlotContext: async () => ({ getProxyUrl: () => "", getGoogleCookieHeader: async () => "SID=abc" }),
    getSecretHex: () => SECRET,
    store: configStore,
    assetStore: false,
    streamRequest: async (u) => {
      urlsTried.push(u);
      if (u.endsWith("=s0")) {
        return { status: 403, headers: {}, stream: Readable.from([]), abort: () => {} };
      }
      return {
        status: 200,
        headers: { "content-type": "image/png" },
        stream: Readable.from([Buffer.from("fallback-img-bytes")]),
        abort: () => {},
      };
    },
  });
  const tokC = signMediaToken({
    userId: "alice",
    slotId: "slot-1",
    url: "https://lh3.googleusercontent.com/gg/PIC1=s0",
    fallbackUrl: "https://lh3.googleusercontent.com/gg/PIC1=w400-h400",
    kind: "image",
    filename: "pic.png",
    mimeType: "image/png",
    secretHex: SECRET,
  });
  res = new FakeRes();
  await relayC.handleMediaRequest(fakeReq({ token: tokC.token, userId: "alice" }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body().toString(), "fallback-img-bytes");
  assert.ok(urlsTried.some((u) => u.endsWith("=s0")));
  assert.ok(urlsTried.some((u) => u.endsWith("=w400-h400")));
  store.stopSweep?.();
});

// ============================================================================
// 3. Mixed [PDF, PNG] kindOrdinal matching + clipboard duplicate names across turns
// ============================================================================

test("refreshMediaTokens matches mixed [report.pdf, diagram.png] via kindOrdinal and upgrades /gg/ FIFE URL to =s0", async () => {
  const fakeRuntime = {
    slotId: "slot-1",
    page: {
      url: () => "https://gemini.google.com/app/cid_mix1",
      goto: async () => {},
      waitForSelector: async () => {},
      waitForTimeout: async () => {},
      evaluate: async (_fn, arg) => {
        // When called with the extractor script string, return simulated Gemini DOM rawTurns:
        // Turn 0 originally had [report.pdf (itemIndex 0), diagram.png (itemIndex 1)],
        // but Gemini mounts the image FIRST (aIdx 0) renamed to "uploaded-image.png" with =w400-h400!
        // Turn 2 has a second clipboard screenshot also named "image.png" (kindOrdinal 0).
        if (typeof arg === "string") {
          return {
            title: "Mixed uploads",
            rawTurns: [
              {
                role: "user",
                markdown: "Analyze report and diagram",
                userAttachments: [
                  {
                    kind: "image",
                    name: "uploaded-image.png",
                    mimeType: "image/png",
                    upstreamUrl: "https://lh3.googleusercontent.com/gg/DIAGRAM_TURN0=w400-h400",
                  },
                  {
                    kind: "file",
                    name: "report.pdf",
                    mimeType: "application/pdf",
                    upstreamUrl: "",
                  },
                ],
              },
              { role: "model", markdown: "Here is my analysis." },
              {
                role: "user",
                markdown: "Now check this screenshot",
                userAttachments: [
                  {
                    kind: "image",
                    name: "uploaded-image.png",
                    mimeType: "image/png",
                    upstreamUrl: "https://lh3.googleusercontent.com/gg/CLIP_TURN2=s512",
                  },
                ],
              },
            ],
          };
        }
        return { clicked: [], thoughtClicked: [] };
      },
    },
    ensureReady: async () => true,
    enqueue: (fn) => fn(fakeRuntime),
    signMediaToken: (uid, meta) => signMediaToken({ ...meta, userId: uid, slotId: "slot-1", secretHex: SECRET }),
  };

  const refreshed = await refreshMediaTokens(fakeRuntime, {
    userId: "alice",
    cid: "cid_mix1",
    mediaIds: ["upl_diag_0", "upl_clip_2"],
    mediaDescriptors: [
      {
        mediaId: "upl_diag_0",
        kind: "image",
        turnIndex: 0,
        itemIndex: 1, // shifted vs DOM aIdx=0!
        kindOrdinal: 0,
        slotKind: "userAttachment",
        filename: "diagram.png", // Gemini renamed to "uploaded-image.png"!
      },
      {
        mediaId: "upl_clip_2",
        kind: "image",
        turnIndex: 2,
        itemIndex: 0,
        kindOrdinal: 0,
        slotKind: "userAttachment",
        filename: "image.png",
      },
    ],
  });

  assert.equal(refreshed.items.length, 2);
  assert.equal(refreshed.missingIds.length, 0);
  const tok0 = refreshed.refreshed.upl_diag_0.streamUrl.split("/").pop();
  const tok2 = refreshed.refreshed.upl_clip_2.streamUrl.split("/").pop();
  const p0 = verifyMediaToken(tok0, { secretHex: SECRET });
  const p2 = verifyMediaToken(tok2, { secretHex: SECRET });
  assert.equal(p0.url, "https://lh3.googleusercontent.com/gg/DIAGRAM_TURN0=s0");
  assert.equal(p0.fb, "https://lh3.googleusercontent.com/gg/DIAGRAM_TURN0=w400-h400");
  assert.equal(p2.url, "https://lh3.googleusercontent.com/gg/CLIP_TURN2=s0");
  assert.equal(p2.fb, "https://lh3.googleusercontent.com/gg/CLIP_TURN2=s512");
});

// ============================================================================
// 4. Post-30d "delete as never" end-to-end on /api/gemini/assets/:assetId
//    + coalescing + 206 Range + uploaded PDF 410 + migrated chat + security
// ============================================================================

test("post-30d /assets/:assetId: coalesced re-fetch, 206 video, uploaded image vs PDF 410, migrated chat, and pre-fetch security", async () => {
  const db = dbMod.db;
  const nowStart = 1_700_000_000_000;
  let clock = nowStart;
  const assetStore = new UserAssetStore({
    dir: path.join(DATA_ROOT, "assets-e2e"),
    ttlMs: 30 * DAY_MS,
    nowFn: () => clock,
  });

  // Seed slots & users in DB for migration + isolation checks.
  db.prepare("INSERT OR REPLACE INTO gemini_slots(id, name, enabled, profile_dir, created_at, updated_at) VALUES (?, ?, 1, '/p/a', ?, ?)").run("slot-a", "Slot A", nowStart, nowStart);
  db.prepare("INSERT OR REPLACE INTO gemini_slots(id, name, enabled, profile_dir, created_at, updated_at) VALUES (?, ?, 1, '/p/b', ?, ?)").run("slot-b", "Slot B", nowStart, nowStart);

  const migrationManager = createConversationMigrationManager({ dbHandle: db, nowFn: () => clock });
  migrationManager.ensureLogicalConversation({
    localConvId: "lc_mig1",
    ownerUserId: "alice",
    title: "Migrated Chat",
    activeSlotId: "slot-a",
    upstreamConvId: "up_slot_a",
  });
  const migImg = assetStore.put({
    ownerUserId: "alice",
    slotId: "slot-a",
    cid: "up_slot_a",
    turnIndex: 1,
    itemIndex: 0,
    slotKind: "media",
    mediaId: "med_mig_1",
    filename: "migrated.png",
    mimeType: "image/png",
    kind: "image",
    source: "generated-media",
    buffer: Buffer.from("mig-v1"),
  });
  migrationManager.appendCleanTurn("lc_mig1", {
    role: "user",
    markdown: "draw me a cat",
    sourceSlotId: "slot-a",
    sourceUpstreamCid: "up_slot_a",
  });
  migrationManager.appendCleanTurn("lc_mig1", {
    role: "assistant",
    markdown: "Here is your cat.",
    extra: {
      media: [{ mediaId: "med_mig_1", assetId: migImg.assetId, kind: "image", filename: "migrated.png", turnIndex: 1, itemIndex: 0, slotKind: "media" }],
      generatedFiles: [{
        fileId: "gfile_mig_1",
        mediaId: "gfile_mig_1",
        fileIndex: 0,
        filename: "report.pdf",
        name: "report.pdf",
        source: "canvas",
        canvasId: "cvs_mig_1",
        format: "pdf",
        blockIndex: 0,
        chipLocator: { kind: "canvas", ordinal: 0 },
      }],
      canvases: [{
        canvasId: "cvs_mig_1",
        blockIndex: 0,
        title: "Report",
        kind: "document",
        content: "# Migrated Report\n\nBody text.",
      }],
    },
    sourceSlotId: "slot-a",
    sourceUpstreamCid: "up_slot_a",
  });
  // Simulate committed migration to slot-b (migration_gen = 1).
  db.prepare(
    `UPDATE logical_conversations SET active_slot_id = 'slot-b', upstream_conv_id = 'up_slot_b', migration_gen = 1 WHERE local_conv_id = 'lc_mig1'`
  ).run();
  db.prepare(
    `INSERT INTO slot_migration_history(local_conv_id, migration_gen, from_slot_id, from_slot_name, from_upstream_cid, to_slot_id, to_slot_name, to_upstream_cid, packed_bytes, status, reason, created_at)
     VALUES ('lc_mig1', 1, 'slot-a', 'Slot A', 'up_slot_a', 'slot-b', 'Slot B', 'up_slot_b', 100, 'committed', 'test', ?)`
  ).run(nowStart);

  // Seed 4 concurrent generated images + 1 Veo video + 1 uploaded image + 1 uploaded PDF + 1 tombstoned asset.
  const quadImgs = [0, 1, 2, 3].map((i) =>
    assetStore.put({
      ownerUserId: "alice",
      slotId: "slot-a",
      cid: "cid_quad",
      turnIndex: 1,
      itemIndex: i,
      slotKind: "media",
      mediaId: `med_q_${i}`,
      filename: `q${i}.png`,
      mimeType: "image/png",
      kind: "image",
      source: "generated-media",
      buffer: Buffer.from(`old-img-${i}`),
    })
  );
  const veoVid = assetStore.put({
    ownerUserId: "alice",
    slotId: "slot-a",
    cid: "cid_vid",
    turnIndex: 1,
    itemIndex: 0,
    slotKind: "media",
    mediaId: "med_vid_1",
    filename: "clip.mp4",
    mimeType: "video/mp4",
    kind: "video",
    source: "generated-media",
    buffer: Buffer.from("OLDVIDEOBYTES"),
  });
  const uplImg = assetStore.put({
    ownerUserId: "alice",
    slotId: "slot-a",
    cid: "cid_upl",
    turnIndex: 0,
    itemIndex: 1,
    kindOrdinal: 0,
    slotKind: "userAttachment",
    mediaId: "upl_img_1",
    seed: "upload|upl_img_1",
    filename: "diagram.png",
    mimeType: "image/png",
    kind: "image",
    source: "upload",
    buffer: Buffer.from("OLD-DIAGRAM"),
  });
  const uplPdf = assetStore.put({
    ownerUserId: "alice",
    slotId: "slot-a",
    cid: "cid_upl",
    turnIndex: 0,
    itemIndex: 0,
    kindOrdinal: 0,
    slotKind: "userAttachment",
    mediaId: "upl_pdf_1",
    seed: "upload|upl_pdf_1",
    filename: "contract.pdf",
    mimeType: "application/pdf",
    kind: "file",
    source: "upload",
    buffer: Buffer.from("%PDF-1.4 old"),
  });
  const deletedAsset = assetStore.put({
    ownerUserId: "alice",
    slotId: "slot-a",
    cid: "cid_tomb",
    turnIndex: 1,
    itemIndex: 0,
    slotKind: "media",
    mediaId: "med_tomb_1",
    filename: "gone.png",
    mimeType: "image/png",
    kind: "image",
    source: "generated-media",
    buffer: Buffer.from("tomb-bytes"),
  });

  // Advance clock past 30 days and sweep: .bin files deleted on disk, .json stubs kept.
  clock += 31 * DAY_MS;
  assert.equal(assetStore.sweepExpired(), 9);
  for (const m of [...quadImgs, veoVid, uplImg, uplPdf, migImg, deletedAsset]) {
    assert.equal(fs.existsSync(assetStore.pathsFor("alice", m.assetId).bin), false);
    assert.equal(fs.existsSync(assetStore.pathsFor("alice", m.assetId).meta), true);
    assert.equal(assetStore.getMeta(m.assetId), null);
    assert.equal(assetStore.getStubMeta(m.assetId)?.hasBytes, false);
  }

  let refreshCalls = [];
  let streamCalls = [];
  let downloadGenFileCalls = [];
  let shareActive = true;
  const tombstonedCids = new Set(["cid_tomb"]);
  const runtimes = {
    "slot-a": {
      slotId: "slot-a",
      getProxyUrl: () => "",
      getGoogleCookieHeader: async () => "SID=slot-a",
    },
    "slot-b": {
      slotId: "slot-b",
      getProxyUrl: () => "",
      getGoogleCookieHeader: async () => "SID=slot-b",
    },
  };
  const fakeSlotPool = {
    db,
    configStore,
    localTextCache: { enabled: false }, // Test LOCAL_TEXT_CACHE=0 too!
    getSlotById: (id) => runtimes[id] || null,
    getSlotRuntime: (id) => runtimes[id] || null,
    isConversationDeleted: (_slotId, cid) => tombstonedCids.has(String(cid || "").replace(/^c_/, "")),
    isInternallyShared: (cid, slotId, tok) =>
      shareActive && tok === "valid-share-tok" && cid === "cid_quad" && slotId === "slot-a",
    isUserAuthorizedForSlot: () => true,
  };

  const router = createWorkspaceRouter({
    db,
    slotPool: fakeSlotPool,
    requireAuth: (_req, _res, next) => next(),
    mediaStreamRelay: false,
    uploadStreamRelay: false,
    migrationManager,
    assetStore,
    conversationsMod: {
      getConversation: async () => ({ ok: true, cid: "lc_mig1", turns: [] }),
      refreshMediaTokens: async (rt, opts) => {
        // Delay slightly so concurrent callers coalesce!
        await new Promise((r) => setTimeout(r, 25));
        refreshCalls.push({ slotId: rt.slotId, cid: opts.cid, mediaIds: opts.mediaIds, descriptors: opts.mediaDescriptors });
        const items = opts.mediaIds.map((mid) => {
          const url = `https://lh3.googleusercontent.com/rd-gg/fresh_${rt.slotId}_${opts.cid}_${mid}`;
          const signed = signMediaToken({
            userId: opts.userId,
            slotId: rt.slotId,
            url,
            kind: mid.includes("vid") ? "video" : "image",
            filename: `${mid}.bin`,
            mimeType: mid.includes("vid") ? "video/mp4" : "image/png",
            cid: opts.cid,
            mediaId: mid,
            secretHex: SECRET,
          });
          return {
            mediaId: mid,
            kind: mid.includes("vid") ? "video" : "image",
            streamUrl: signed.streamUrl,
            filename: `${mid}.bin`,
            mimeType: mid.includes("vid") ? "video/mp4" : "image/png",
          };
        });
        return { ok: true, cid: opts.cid, slotId: rt.slotId, items, refreshed: Object.fromEntries(items.map((x) => [x.mediaId, x])), missingIds: [] };
      },
    },
    chatActionsMod: {
      downloadGeneratedFile: async (rt, opts) => {
        downloadGenFileCalls.push({
          slotId: rt.slotId,
          cid: opts.cid,
          turnIndex: opts.turnIndex,
          fileId: opts.fileId,
          canvasId: opts.canvasId,
          canvasContent: opts.canvasContent,
          chipLocator: opts.chipLocator,
        });
        const buf = Buffer.from("%PDF-1.4 migrated-refetched");
        await opts.onStreamReady({
          stream: Readable.from([buf]),
          filename: opts.filename || "report.pdf",
          mimeType: "application/pdf",
          contentLength: String(buf.length),
          pipeline: (await import("node:stream/promises")).pipeline,
        });
        return { ok: true, filename: "report.pdf", mimeType: "application/pdf" };
      },
    },
    streamRequest: async (url) => {
      streamCalls.push(url);
      const isVid = url.includes("med_vid_1");
      const payload = isVid ? Buffer.from("FRESH_VEO_MP4_DATA") : Buffer.from(`FRESH_BYTES:${url}`);
      return {
        status: 200,
        headers: { "content-type": isVid ? "video/mp4" : "image/png" },
        stream: Readable.from([payload]),
        abort: () => {},
      };
    },
  });

  const srv = await startRouterServer(router, {
    "tok-alice-a": { id: "alice", slotId: "slot-a", role: "user" },
    "tok-alice-b": { id: "alice", slotId: "slot-b", role: "user" },
    "tok-bob-a": { id: "bob", slotId: "slot-a", role: "user" },
    "tok-bob-b": { id: "bob", slotId: "slot-b", role: "user" },
  });

  try {
    // A. Security FIRST: cross-user on expired stub -> 403 BEFORE any upstream fetch!
    const bobRes = await fetch(`${srv.baseUrl}/api/gemini/assets/${quadImgs[0].assetId}`, {
      headers: { Authorization: "Bearer tok-bob-a" },
    });
    assert.equal(bobRes.status, 403);
    assert.equal(refreshCalls.length, 0, "cross-user 403 must run BEFORE any upstream fetch");

    // B. Security: revoked shareToken on expired stub -> 403 BEFORE any upstream fetch!
    shareActive = false;
    const revokedRes = await fetch(
      `${srv.baseUrl}/api/gemini/assets/${quadImgs[0].assetId}?shareToken=valid-share-tok`,
      { headers: { Authorization: "Bearer tok-bob-b" } }
    );
    assert.equal(revokedRes.status, 403);
    assert.equal(refreshCalls.length, 0, "revoked shareToken must not trigger upstream fetch");

    // C. Security: tombstoned conversation on expired stub -> 404 BEFORE any upstream fetch AND purges stub!
    const tombRes = await fetch(`${srv.baseUrl}/api/gemini/assets/${deletedAsset.assetId}`, {
      headers: { Authorization: "Bearer tok-alice-a" },
    });
    assert.equal(tombRes.status, 404);
    assert.equal(refreshCalls.length, 0, "tombstoned chat must not trigger upstream fetch");
    assert.equal(assetStore.getStubMeta(deletedAsset.assetId), null, "tombstone check purges leftover stub");
    assert.equal(fs.existsSync(assetStore.pathsFor("alice", deletedAsset.assetId).meta), false);

    // D. Unknown/legacy assetId (no stub) -> 410 MEDIA_TOKEN_EXPIRED + X-Media-Token-Expired: 1
    const unknownRes = await fetch(`${srv.baseUrl}/api/gemini/assets/ast_${"f".repeat(32)}`, {
      headers: { Authorization: "Bearer tok-alice-a" },
    });
    assert.equal(unknownRes.status, 410);
    assert.equal(unknownRes.headers.get("x-media-token-expired"), "1");
    assert.equal((await unknownRes.json()).code, "MEDIA_TOKEN_EXPIRED");

    // E. Non-image user upload PDF after 30d -> 410 ATTACHMENT_EXPIRED with ZERO upstream calls!
    const pdfRes = await fetch(`${srv.baseUrl}/api/gemini/assets/${uplPdf.assetId}`, {
      headers: { Authorization: "Bearer tok-alice-a" },
    });
    assert.equal(pdfRes.status, 410);
    assert.equal((await pdfRes.json()).code, "ATTACHMENT_EXPIRED");
    assert.equal(refreshCalls.length, 0, "non-image uploaded PDF must not open upstream page");

    // F. 4 concurrent expired generated images in same chat coalesce into ONE refreshMediaTokens call!
    const quadResponses = await Promise.all(
      quadImgs.map((m) =>
        fetch(`${srv.baseUrl}/api/gemini/assets/${m.assetId}`, {
          headers: { Authorization: "Bearer tok-alice-a" },
        })
      )
    );
    for (let i = 0; i < 4; i += 1) {
      assert.equal(quadResponses[i].status, 200);
      const txt = await quadResponses[i].text();
      assert.match(txt, new RegExp(`FRESH_BYTES:.*med_q_${i}`));
      const freshMeta = assetStore.getMeta(quadImgs[i].assetId);
      assert.ok(freshMeta, "re-fetched image must be re-cached on disk");
      assert.equal(freshMeta.expiresAt, clock + 30 * DAY_MS, "fresh 30d window granted");
    }
    assert.equal(refreshCalls.length, 1, "4 concurrent expired assets must coalesce into 1 upstream refresh");

    // G. Active shareToken can read re-cached or expired asset (200).
    shareActive = true;
    const sharedRes = await fetch(
      `${srv.baseUrl}/api/gemini/assets/${quadImgs[0].assetId}?shareToken=valid-share-tok`,
      { headers: { Authorization: "Bearer tok-bob-b" } }
    );
    assert.equal(sharedRes.status, 200);

    // H. Expired Veo video at T=31d with Range: bytes=0-4 transparently re-fetches and streams 206!
    const vidRes = await fetch(`${srv.baseUrl}/api/gemini/assets/${veoVid.assetId}`, {
      headers: { Authorization: "Bearer tok-alice-a", Range: "bytes=0-4" },
    });
    assert.equal(vidRes.status, 206);
    assert.equal(vidRes.headers.get("content-range"), "bytes 0-4/18");
    assert.equal(await vidRes.text(), "FRESH");
    assert.ok(assetStore.getMeta(veoVid.assetId), "Veo video re-cached for 30d");

    // I. Expired user-uploaded image re-fetches with turnIndex/kindOrdinal descriptor and re-caches!
    refreshCalls = [];
    const uplImgRes = await fetch(`${srv.baseUrl}/api/gemini/assets/${uplImg.assetId}`, {
      headers: { Authorization: "Bearer tok-alice-a" },
    });
    assert.equal(uplImgRes.status, 200);
    assert.match(await uplImgRes.text(), /FRESH_BYTES:.*upl_img_1/);
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].descriptors[0].turnIndex, 0);
    assert.equal(refreshCalls[0].descriptors[0].kindOrdinal, 0);
    assert.equal(refreshCalls[0].descriptors[0].slotKind, "userAttachment");
    assert.equal(assetStore.getMeta(uplImg.assetId)?.source, "upload");

    // J. Migrated conversation (active on slot-b) at T=31d:
    //    1) GET /conversations/lc_mig1 preserves /api/gemini/assets/:assetId (never blanks streamUrl:"")
    //    2) GET /assets/:migImg re-fetches from origin slot-a + up_slot_a!
    //    3) GET /conversations/lc_mig1/generated-file (with LOCAL_TEXT_CACHE=0!) recovers extra_json
    //       and routes to origin slot-a + up_slot_a!
    const convRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/lc_mig1`, {
      headers: { Authorization: "Bearer tok-alice-b" },
    });
    assert.equal(convRes.status, 200);
    const convJson = await convRes.json();
    const migTurn = convJson.turns.find((t) => Array.isArray(t.media) && t.media.length > 0);
    assert.equal(migTurn.media[0].streamUrl, assetStreamUrl(migImg.assetId), "migrated timeline must keep asset URL after 30d");

    refreshCalls = [];
    const migAssetRes = await fetch(`${srv.baseUrl}/api/gemini/assets/${migImg.assetId}`, {
      headers: { Authorization: "Bearer tok-alice-b" },
    });
    assert.equal(migAssetRes.status, 200);
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].slotId, "slot-a", "migrated asset re-fetches from origin source_slot_id");
    assert.equal(refreshCalls[0].cid, "up_slot_a", "migrated asset re-fetches from origin source_upstream_cid");

    const gfRes = await fetch(
      `${srv.baseUrl}/api/gemini/conversations/lc_mig1/generated-file?turnIndex=1&fileIndex=0&filename=report.pdf`,
      { headers: { Authorization: "Bearer tok-alice-b" } }
    );
    assert.equal(gfRes.status, 200);
    assert.equal(await gfRes.text(), "%PDF-1.4 migrated-refetched");
    assert.equal(downloadGenFileCalls.length, 1);
    assert.equal(downloadGenFileCalls[0].slotId, "slot-a", "migrated generated-file routes to origin source_slot_id");
    assert.equal(downloadGenFileCalls[0].cid, "up_slot_a", "migrated generated-file routes to origin source_upstream_cid");
    assert.equal(downloadGenFileCalls[0].fileId, "gfile_mig_1", "LOCAL_TEXT_CACHE=0 recovers fileId from clean timeline");
    assert.equal(downloadGenFileCalls[0].canvasId, "cvs_mig_1");
    assert.match(downloadGenFileCalls[0].canvasContent, /Migrated Report/);
    assert.deepEqual(downloadGenFileCalls[0].chipLocator, { kind: "canvas", ordinal: 0 });
  } finally {
    await srv.close();
    assetStore.stopSweep?.();
  }
});

// ============================================================================
// 5. Local text cache rehydration preserves expired upload chip + assetExpired
// ============================================================================

test("local text cache: expired non-image upload stub emits assetExpired:true + assetUrl while preserving chip metadata", () => {
  let clock = 5_000_000;
  const store = new UserAssetStore({
    dir: path.join(DATA_ROOT, "assets-ltc-stub"),
    ttlMs: 30 * DAY_MS,
    nowFn: () => clock,
  });
  const pdf = store.put({
    ownerUserId: "alice",
    seed: "upload|upl_doc_30",
    buffer: Buffer.from("%PDF-1.4"),
    cid: "cid-ltc",
    slotId: "slot-1",
    mediaId: "upl_doc_30",
    filename: "spec.pdf",
    mimeType: "application/pdf",
    kind: "file",
    source: "upload",
  });
  const img = store.put({
    ownerUserId: "alice",
    seed: "slot-1|cid-ltc|med_gen_30",
    buffer: Buffer.from("png"),
    cid: "cid-ltc",
    slotId: "slot-1",
    mediaId: "med_gen_30",
    filename: "art.png",
    mimeType: "image/png",
    kind: "image",
    source: "generated-media",
  });

  const turns = [
    {
      role: "user",
      markdown: "read spec",
      turnIndex: 0,
      userAttachments: [
        { mediaId: "upl_doc_30", assetId: pdf.assetId, kind: "file", name: "spec.pdf", mimeType: "application/pdf", size: 8 },
      ],
    },
    {
      role: "assistant",
      markdown: "done",
      turnIndex: 1,
      media: [{ mediaId: "med_gen_30", assetId: img.assetId, kind: "image", filename: "art.png" }],
    },
  ];
  const sanitized = localCacheMod.sanitizeTurnsForLocalTextCache(turns, null, { cid: "cid-ltc" });
  // Expire past 30 days.
  clock += 31 * DAY_MS;
  assert.equal(store.sweepExpired(), 2);

  const rehydrated = localCacheMod.rehydrateCachedTurns(sanitized.turns, {
    userId: "alice",
    slotId: "slot-1",
    cid: "cid-ltc",
    assetStore: store,
  });
  const att = rehydrated.turns[0].userAttachments[0];
  assert.equal(att.name, "spec.pdf");
  assert.equal(att.size, 8);
  assert.equal(att.assetExpired, true);
  assert.equal(att.streamUrl, `/api/gemini/assets/${pdf.assetId}`);
  const med = rehydrated.turns[1].media[0];
  assert.equal(med.streamUrl, `/api/gemini/assets/${img.assetId}`);
  assert.equal(med.assetExpired, undefined);
  assert.equal(rehydrated.missingMediaSign, false, "stub-backed assets keep GET /conversations fast without forced reload");
  store.stopSweep?.();
});

// ============================================================================
// 6. Python sandbox CSV/TSV previewTable safety net & dead-chip 410 ATTACHMENT_EXPIRED
// ============================================================================

test("downloadGeneratedFile: CSV/TSV previewTable fallback only after upstream expires; dead binary chip returns 410 ATTACHMENT_EXPIRED (retryMode: generate)", async () => {
  const csvBuf = serializePreviewTableDelimited(
    { headers: ["Name", "Note"], rows: [["Alice", 'a, "b"'], ["Bob", "ok"]] },
    ","
  );
  assert.equal(csvBuf.toString("utf8"), 'Name,Note\r\nAlice,"a, ""b"""\r\nBob,ok\r\n');

  const cache = new GeneratedFileCache({ dir: path.join(DATA_ROOT, "gen-sandbox") });
  // Fake page with model-response present, but sandbox <generated-file> chip is gone (expired).
  const expiredChipPage = {
    url: () => "https://gemini.google.com/app/convSandbox1",
    goto: async () => {},
    waitForSelector: async () => {},
    evaluate: async (_fn, arg) => {
      if (arg && typeof arg === "object" && arg.chipSelector) {
        return { ok: false, turnsPresent: true, message: "chip gone" };
      }
      return false;
    },
  };
  const runtime = {
    slotId: "slot-sandbox",
    page: expiredChipPage,
    context: { pages: () => [expiredChipPage] },
    ensureReady: async () => true,
    enqueue: (fn) => fn(runtime),
    generatedFileCache: cache,
  };

  // CSV with previewTable falls back losslessly after upstream chip expired.
  const csvChunks = [];
  const csvRes = await downloadGeneratedFile(runtime, {
    userId: "alice",
    cid: "convSandbox1",
    turnIndex: 1,
    fileIndex: 0,
    filename: "sales.csv",
    source: "generated",
    format: "csv",
    previewTable: { headers: ["Item", "Qty"], rows: [["Pen", "3"], ["Book", "5"]] },
    _useCache: true,
    onStreamReady: async ({ stream }) => {
      for await (const c of stream) csvChunks.push(c);
    },
  });
  assert.equal(csvRes.ok, true);
  assert.equal(Buffer.concat(csvChunks).toString("utf8"), "Item,Qty\r\nPen,3\r\nBook,5\r\n");

  // Binary ZIP/DOCX chip without previewTable (or Office format even if previewTable passed) MUST NOT synthesize -> 410 ATTACHMENT_EXPIRED, retryMode: "generate"!
  await assert.rejects(
    downloadGeneratedFile(runtime, {
      userId: "alice",
      cid: "convSandbox1",
      turnIndex: 1,
      fileIndex: 1,
      filename: "bundle.zip",
      source: "generated",
      format: "zip",
      _useCache: false,
    }),
    (err) => err.status === 410 && err.code === "ATTACHMENT_EXPIRED" && err.retryMode === "generate"
  );
  await assert.rejects(
    downloadGeneratedFile(runtime, {
      userId: "alice",
      cid: "convSandbox1",
      turnIndex: 1,
      fileIndex: 2,
      filename: "sheet.xlsx",
      source: "generated",
      format: "xlsx",
      previewTable: { headers: ["A"], rows: [["1"]] },
      _useCache: false,
    }),
    (err) => err.status === 410 && err.code === "ATTACHMENT_EXPIRED" && err.retryMode === "generate",
    "Office formats must NEVER synthesize from previewTable"
  );
});

// ============================================================================
// 7. Static checks: video/audio hydration selectors & zero Task toggle clicks in re-fetch
// ============================================================================

test("slot-conversations waits for video/audio hydration and re-fetch paths have zero Task toggle reliance", () => {
  const convSrc = fs.readFileSync(new URL("../src/slot-conversations.mjs", import.meta.url), "utf8");
  assert.match(convSrc, /generated-video, generated-audio, music-card, model-response video, model-response audio/);
  assert.match(convSrc, /avReady/);
  assert.doesNotMatch(convSrc, /ensureComposerMode|taskToggle|qWymEb|kwDCne/);

  const routesSrc = fs.readFileSync(new URL("../src/workspace-routes.mjs", import.meta.url), "utf8");
  const rehydrateSlice = routesSrc.slice(
    routesSrc.indexOf("const rehydrateExpiredAsset ="),
    routesSrc.indexOf("geminiSubRouter.get(\"/assets/:assetId\"")
  );
  assert.ok(rehydrateSlice.length > 200);
  assert.doesNotMatch(rehydrateSlice, /ensureComposerMode|taskToggle|qWymEb|kwDCne/);
});

// ============================================================================
// 8. Cold index load missing .bin -> stub, unviewed turn.media prefetch, and Canvas 31d re-cache
// ============================================================================

test("UserAssetStore reload marks missing .bin as stub; scheduleMediaPrefetch warms unviewed turn.media; Canvas re-fetches at T=31d", async () => {
  // A. Disk reload when .bin is missing marks hasBytes:false stub instead of dropping metadata.
  const reloadDir = path.join(DATA_ROOT, "reload-stub");
  let clock = 2_000_000;
  const s1 = new UserAssetStore({ dir: reloadDir, ttlMs: 30 * DAY_MS, nowFn: () => clock });
  const m = s1.put({
    ownerUserId: "alice",
    slotId: "slot-a",
    cid: "cid_reload",
    turnIndex: 1,
    itemIndex: 0,
    slotKind: "media",
    mediaId: "med_reload_1",
    filename: "pic.png",
    mimeType: "image/png",
    kind: "image",
    source: "generated-media",
    buffer: Buffer.from("img-bytes"),
  });
  fs.unlinkSync(s1.pathsFor("alice", m.assetId).bin);
  s1.stopSweep?.();

  const s2 = new UserAssetStore({ dir: reloadDir, ttlMs: 30 * DAY_MS, nowFn: () => clock });
  assert.equal(s2.getMeta(m.assetId), null, "missing .bin is not live");
  const stub = s2.getStubMeta(m.assetId);
  assert.ok(stub, "missing .bin reloads as byte-less stub");
  assert.equal(stub.hasBytes, false);
  assert.equal(stub.mediaId, "med_reload_1");
  s2.stopSweep?.();

  // B. Unviewed turn.media is prefetched into UserAssetStore via scheduleMediaPrefetch on live getConversation.
  const prefetchStore = new UserAssetStore({ dir: path.join(DATA_ROOT, "prefetch-media"), ttlMs: 30 * DAY_MS });
  const signedUnviewed = signMediaToken({
    userId: "alice",
    slotId: "slot-a",
    url: "https://lh3.googleusercontent.com/rd-gg/unviewed_art.png",
    kind: "image",
    filename: "unviewed_art.png",
    mimeType: "image/png",
    cid: "cid_unviewed",
    mediaId: "med_unviewed_1",
    secretHex: SECRET,
  });
  let prefetchHttpCalls = 0;
  const rtA = {
    slotId: "slot-a",
    getProxyUrl: () => "",
    getGoogleCookieHeader: async () => "SID=abc",
  };
  const router = createWorkspaceRouter({
    db: dbMod.db,
    slotPool: {
      db: dbMod.db,
      configStore,
      localTextCache: { enabled: false },
      getSlotById: () => rtA,
      getSlotRuntime: () => rtA,
      isConversationDeleted: () => false,
      isUserAuthorizedForSlot: () => true,
    },
    requireAuth: (_req, _res, next) => next(),
    mediaStreamRelay: false,
    uploadStreamRelay: false,
    assetStore: prefetchStore,
    conversationsMod: {
      getConversation: async () => ({
        ok: true,
        cid: "cid_unviewed",
        title: "Unviewed Art",
        turns: [
          {
            role: "model",
            turnIndex: 1,
            markdown: "Here is your image.",
            media: [
              {
                mediaId: "med_unviewed_1",
                kind: "image",
                filename: "unviewed_art.png",
                mimeType: "image/png",
                streamUrl: signedUnviewed.streamUrl,
              },
            ],
          },
        ],
      }),
    },
    streamRequest: async () => {
      prefetchHttpCalls += 1;
      return {
        status: 200,
        headers: { "content-type": "image/png" },
        stream: Readable.from([Buffer.from("PREFETCHED_PNG_BYTES")]),
        abort: () => {},
      };
    },
  });
  const srv = await startRouterServer(router, {
    "tok-alice": { id: "alice", slotId: "slot-a", role: "user" },
  });
  try {
    const convRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_unviewed`, {
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(convRes.status, 200);
    for (let i = 0; i < 40 && !prefetchStore.findByMedia({ cid: "cid_unviewed", mediaId: "med_unviewed_1" }); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const cached = prefetchStore.findByMedia({ cid: "cid_unviewed", mediaId: "med_unviewed_1" });
    assert.ok(cached, "unviewed turn.media must be prefetched into UserAssetStore");
    assert.equal(prefetchStore.readBuffer(cached).toString(), "PREFETCHED_PNG_BYTES");
    assert.equal(prefetchHttpCalls, 1);
  } finally {
    await srv.close();
    prefetchStore.stopSweep?.();
  }

  // C. Canvas PDF in GeneratedFileCache: stored at T=0, deleted after T=31d, transparently re-fetched & re-cached for T+30d.
  let genClock = 3_000_000;
  const genDir = path.join(DATA_ROOT, "gen-canvas-31d");
  const genCache = new GeneratedFileCache({ dir: genDir, nowFn: () => genClock });
  const fakeRt = {
    slotId: "slot-canvas-31d",
    page: null,
    context: { pages: () => [] },
    ensureReady: async () => true,
    enqueue: (fn) => fn(fakeRt),
    generatedFileCache: genCache,
  };
  const pdfArgs = {
    userId: "alice",
    cid: "convCanvas31",
    turnIndex: 1,
    fileIndex: 0,
    filename: "Spec.pdf",
    source: "canvas",
    canvasId: "cv31",
    format: "pdf",
    title: "Spec",
    canvasContent: "# Spec\n\nValid canvas content.",
    _useCache: true,
  };
  const runDownload = async (args) => {
    const chunks = [];
    const res = await downloadGeneratedFile(fakeRt, {
      ...args,
      onStreamReady: async ({ stream }) => {
        for await (const c of stream) chunks.push(c);
      },
    });
    return { res, buf: Buffer.concat(chunks) };
  };
  const first = await runDownload(pdfArgs);
  assert.equal(first.buf.subarray(0, 4).toString("latin1"), "%PDF");
  assert.equal(first.res.cached, false);
  assert.equal(first.res.cacheExpiresAt, genClock + 30 * DAY_MS);

  // Advance T = 31d -> sweep deletes .bin+.json from disk.
  genClock += 31 * DAY_MS;
  assert.equal(genCache.sweepExpired(), 1);
  assert.equal(fs.readdirSync(genDir).length, 0);

  // Re-access transparently re-fetches and caches for another 30 days.
  const second = await runDownload(pdfArgs);
  assert.equal(second.buf.subarray(0, 4).toString("latin1"), "%PDF");
  assert.equal(second.res.cached, false);
  assert.equal(second.res.cacheExpiresAt, genClock + 30 * DAY_MS);
  genCache.stopSweep?.();
});
