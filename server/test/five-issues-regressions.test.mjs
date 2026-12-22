/**
 * Comprehensive regression tests covering Issues 2, 3, 4, and 5 from carbon-five-issues.md:
 * - Issue 2: Unified chronological history across Chat & Task modes and multi-slot / ZZY history
 * - Issue 3: User-sent attachments cross-device persistence (within 30d & post-30d, mixed turns, cross-slot, share/revoke)
 * - Issue 4: Task-mode Gemini-returned attachments (CDP blob: race, CDP native file capture, artifact panel, Workspace /edit->export, multimodal, inline blob media, multi-step interactive-action prefetch)
 * - Issue 5: Max 9 attachments per message (staging batch enforcement, chat send non-destructive 400, direct slot & RPC enforcement)
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Workspace-only scratch dir (never /tmp).
const testRoot = fs.mkdtempSync(path.join(__dirname, "..", ".five-issues-test-"));
process.env.DATA_DIR = path.join(testRoot, "data");
process.env.GENERATED_FILE_CACHE_DIR = path.join(testRoot, "file-cache");
process.env.USER_ASSET_DIR = path.join(testRoot, "user-assets");
process.env.ADMIN_INIT_USER = "rootadmin";
process.env.ADMIN_INIT_PASSWORD = "test-admin-password-123";

const express = (await import("express")).default;
const { db, setConfig, ensureIsolationSchema } = await import("../src/db.mjs");
const { replaceAllowed: setUserAllowedSlots, isAllowed: isUserSlotAllowed } = await import("../src/user-slots.mjs");
const { createSlotPool, compareConversationOrder, prepareConversationsForChronologicalSort } =
  await import("../src/slot-pool.mjs");
const { createConversationMigrationManager } = await import("../src/conversation-migration.mjs");
const { createWorkspaceRouter } = await import("../src/workspace-routes.mjs");
const {
  createUploadStreamRelay,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_STAGED_FILES_PER_USER,
} = await import("../src/upload-stream-relay.mjs");
const { createMediaStreamRelay } = await import("../src/media-stream-relay.mjs");
const { signMediaToken } = await import("../src/relay-provider.mjs");
const { UserAssetStore, assetStreamUrl } = await import("../src/user-asset-store.mjs");
const { GeneratedFileCache } = await import("../src/generated-file-cache.mjs");
const {
  BROWSER_TURN_EXTRACTOR_SCRIPT,
  normalizeConversationTurns,
  captureUnresolvedBlobMediaFromPage,
} = await import("../src/turn-extractor.mjs");
const { downloadGeneratedFile, streamChatMessage } = await import("../src/slot-chat-actions.mjs");
const { buildStreamGenerateRequest } = await import("../src/stream-rpc-parser.mjs");
const { buildLocalFile } = await import("../src/document-files.mjs");
const { mergePreserveUserAttachments } = await import("../src/local-text-cache.mjs");

after(() => {
  try {
    fs.rmSync(testRoot, { recursive: true, force: true });
  } catch {}
});

function setupBaseDb() {
  setConfig("relay_secret", "b".repeat(64));
  ensureIsolationSchema(db);
  const now = new Date().toISOString();
  for (const [sid, name] of [
    ["slot-1", "Slot One"],
    ["slot-2", "Slot Two"],
  ]) {
    const profile = path.join(testRoot, "data", "slots", sid, "profile");
    fs.mkdirSync(profile, { recursive: true });
    db.prepare(
      `INSERT OR IGNORE INTO gemini_slots(id,name,description,enabled,proxy_override,profile_dir,task_mode_policy,created_at,updated_at)
       VALUES (?,?,'',1,'',?,'enabled',?,?)`
    ).run(sid, name, profile, now, now);
  }
  const addUser = db.prepare(
    `INSERT OR IGNORE INTO users(id,username,password_hash,role,enabled,slot_id,created_at,updated_at)
     VALUES (?,?,'x:y',?,1,?,?,?)`
  );
  addUser.run("u_alice", "alice", "user", "slot-1", now, now);
  addUser.run("u_bob", "bob", "user", "slot-1", now, now);
  addUser.run("u_zzy", "ZZY", "user", "slot-1", now, now);
  addUser.run("u_admin", "rootadmin", "admin", "slot-1", now, now);

  // Grant u_alice and u_zzy access to BOTH slot-1 and slot-2 (account history across slots)
  setUserAllowedSlots(db, "u_alice", ["slot-1", "slot-2"], "slot-1");
  setUserAllowedSlots(db, "u_zzy", ["slot-1", "slot-2"], "slot-1");
  setUserAllowedSlots(db, "u_bob", ["slot-1"], "slot-1");
}

// ============================================================================
// Issue 2 — Unified Chronological History Across Chat & Task Modes (and Slots)
// ============================================================================
describe("Issue 2: unified chronological history across Chat, Task, and multi-slot", () => {
  let pool;
  let migrationManager;
  let server;
  let base;
  let upstreamItems = [];
  let activeSlotByUser = { u_alice: "slot-1", u_zzy: "slot-1", u_bob: "slot-1", u_admin: "slot-1" };

  before(async () => {
    setupBaseDb();
    pool = createSlotPool({
      db,
      cacheBaseDir: testRoot,
      localTextCache: true,
      autoStartLocalSync: false,
      launchContextFn: async () => {
        throw new Error("no browser");
      },
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    migrationManager = createConversationMigrationManager({ dbHandle: db });
    const app = express();
    app.use(
      createWorkspaceRouter({
        db,
        slotPool: pool,
        migrationManager,
        uploadStreamRelay: createUploadStreamRelay({ getSlotContext: (sid) => pool.getSlotContext(sid) }),
        mediaStreamRelay: false,
        requireAuth: (req, _res, next) => {
          const id = String(req.headers["x-test-user"] || "u_alice");
          const row = db.prepare("SELECT id, username, role, slot_id FROM users WHERE id = ?").get(id);
          req.user = {
            id,
            username: row?.username || id,
            role: row?.role || "user",
            slotId: activeSlotByUser[id] || row?.slot_id || "slot-1",
          };
          next();
        },
        conversationsMod: {
          listConversations: async () => ({
            items: upstreamItems.map((i) => ({ ...i })),
            pinnedItems: [],
            hasMore: false,
            nextCursor: null,
          }),
          getConversation: async (_rt, { cid }) => ({
            cid,
            title: "Chat " + cid,
            mode: cid.includes("task") ? "task" : "chat",
            turns: [
              { turnIndex: 0, role: "user", markdown: "hello" },
              { turnIndex: 1, role: "model", markdown: "world" },
            ],
          }),
          refreshMediaTokens: async () => ({ items: [] }),
        },
        chatActionsMod: {},
        workspaceFeaturesMod: {},
      })
    );
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    server?.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
  });

  async function call(user, method, p, body) {
    const res = await fetch(base + p, {
      method,
      headers: { "x-test-user": user, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  }

  it("interleaves Chat & Task strictly chronologically after MaZiqc rank sync, >2min window, and DB restart backfill", async () => {
    pool.registerConversationOwner("i2_chat_a", {
      slotId: "slot-1",
      userId: "u_alice",
      title: "Chat A",
      lastMessageAt: 1000,
      mode: "chat",
    });
    pool.registerConversationOwner("i2_task_b", {
      slotId: "slot-1",
      userId: "u_alice",
      title: "Task B",
      lastMessageAt: 2000,
      mode: "task",
    });
    pool.registerConversationOwner("i2_chat_c", {
      slotId: "slot-1",
      userId: "u_alice",
      title: "Chat C",
      lastMessageAt: 3000,
      mode: "chat",
    });
    pool.registerConversationOwner("i2_task_d", {
      slotId: "slot-1",
      userId: "u_alice",
      title: "Task D",
      lastMessageAt: 4000,
      mode: "task",
    });

    // MaZiqc only lists /app/ Chat threads [Chat C (rank 0), Chat A (rank 1)] well past the 120s grace window!
    pool.syncUpstreamRanks(
      "slot-1",
      {
        items: [
          { cid: "i2_chat_c", title: "Chat C" },
          { cid: "i2_chat_a", title: "Chat A" },
        ],
        pinnedItems: [],
      },
      { syncedAt: 200_000 }
    );

    // Simulate server restart startup backfill
    db.prepare(
      `INSERT INTO cached_conversation_lists(slot_id, items_json, pinned_json, synced_at)
       VALUES ('slot-1', ?, '[]', 200000)
       ON CONFLICT(slot_id) DO UPDATE SET items_json=excluded.items_json, synced_at=excluded.synced_at`
    ).run(JSON.stringify([{ cid: "i2_chat_c" }, { cid: "i2_chat_a" }]));
    ensureIsolationSchema(db);

    // Verify Task rows were NOT stamped with MaZiqc upstream_rank_synced_at
    const taskRows = db
      .prepare("SELECT cid, mode, upstream_rank, upstream_rank_synced_at FROM user_conversations WHERE cid IN ('i2_task_b','i2_task_d')")
      .all();
    assert.equal(taskRows.length, 2);
    for (const r of taskRows) {
      assert.equal(r.mode, "task");
      assert.equal(r.upstream_rank, null);
      assert.equal(r.upstream_rank_synced_at, 0);
    }

    const res = await call("u_alice", "GET", "/api/gemini/conversations?limit=20");
    assert.equal(res.status, 200, res.text);
    const ids = res.json.items.filter((i) => i.cid.startsWith("i2_")).map((i) => i.cid);
    assert.deepEqual(ids, ["i2_task_d", "i2_chat_c", "i2_task_b", "i2_chat_a"]);
    const taskD = res.json.items.find((i) => i.cid === "i2_task_d");
    assert.equal(taskD.mode, "task");
    assert.equal(taskD.hasTask, true);
    assert.equal(taskD.url, "https://gemini.google.com/agent/i2_task_d");
  });

  it("interleaves multi-slot ZZY history across Chat+Task+Pinned, dedupes logical rows, keeps tombstones excluded, and read backfill never bumps updated_at", async () => {
    pool.registerConversationOwner("zzy_chat_s1", {
      slotId: "slot-1",
      userId: "u_zzy",
      title: "ZZY Chat S1",
      lastMessageAt: 10_000,
      mode: "chat",
    });
    pool.registerConversationOwner("zzy_task_s1", {
      slotId: "slot-1",
      userId: "u_zzy",
      title: "ZZY Task S1",
      lastMessageAt: 20_000,
      mode: "task",
    });
    pool.registerConversationOwner("zzy_chat_s2", {
      slotId: "slot-2",
      userId: "u_zzy",
      title: "ZZY Chat S2",
      lastMessageAt: 30_000,
      mode: "chat",
    });
    pool.registerConversationOwner("zzy_task_s2", {
      slotId: "slot-2",
      userId: "u_zzy",
      title: "ZZY Task S2",
      lastMessageAt: 40_000,
      mode: "task",
    });
    // Pinned across both slots & modes
    pool.registerConversationOwner("zzy_pin_chat_s1", {
      slotId: "slot-1",
      userId: "u_zzy",
      title: "Pinned Chat S1",
      isPinned: true,
      lastMessageAt: 15_000,
      mode: "chat",
    });
    pool.registerConversationOwner("zzy_pin_task_s2", {
      slotId: "slot-2",
      userId: "u_zzy",
      title: "Pinned Task S2",
      isPinned: true,
      lastMessageAt: 35_000,
      mode: "task",
    });
    // Tombstoned conversation must stay excluded
    pool.registerConversationOwner("zzy_deleted_s1", {
      slotId: "slot-1",
      userId: "u_zzy",
      title: "Deleted",
      lastMessageAt: 99_000,
      mode: "task",
    });
    pool.markConversationDeleted("slot-1", "zzy_deleted_s1", {
      ownerUserId: "u_zzy",
      deletedByUserId: "u_zzy",
    });

    // Overlapping logical conversation row for zzy_task_s2 must not duplicate or lose mode='task'
    migrationManager.ensureLogicalConversation({
      localConvId: "zzy_task_s2",
      ownerUserId: "u_zzy",
      title: "ZZY Task S2",
      activeSlotId: "slot-2",
      upstreamConvId: "zzy_task_s2",
      mode: "task",
      updatedAt: 40_000,
    });

    const listRes = await call("u_zzy", "GET", "/api/gemini/conversations?limit=20");
    assert.equal(listRes.status, 200, listRes.text);
    const recentIds = listRes.json.items.map((i) => i.cid);
    const pinnedIds = listRes.json.pinnedItems.map((i) => i.cid);
    assert.deepEqual(pinnedIds, ["zzy_pin_task_s2", "zzy_pin_chat_s1"]);
    assert.deepEqual(recentIds, ["zzy_task_s2", "zzy_chat_s2", "zzy_task_s1", "zzy_chat_s1"]);
    assert.ok(!recentIds.includes("zzy_deleted_s1"));

    // Bob never sees ZZY's or Alice's rows
    const bobRes = await call("u_bob", "GET", "/api/gemini/conversations?limit=20");
    assert.equal(bobRes.status, 200);
    assert.equal(bobRes.json.items.filter((i) => i.cid.startsWith("zzy_") || i.cid.startsWith("i2_")).length, 0);

    // Read-time timeline backfill via GET /conversations/:cid must NOT bump logical_conversations.updated_at
    migrationManager.ensureLogicalConversation({
      localConvId: "zzy_chat_s1",
      ownerUserId: "u_zzy",
      title: "ZZY Chat S1",
      activeSlotId: "slot-1",
      upstreamConvId: "zzy_chat_s1",
      mode: "chat",
      updatedAt: 10_000,
    });
    const beforeLc = migrationManager.getLogicalConversation("zzy_chat_s1");
    assert.equal(beforeLc.updatedAt, 10_000);
    const openRes = await call("u_zzy", "GET", "/api/gemini/conversations/zzy_chat_s1");
    assert.equal(openRes.status, 200, openRes.text);
    const afterLc = migrationManager.getLogicalConversation("zzy_chat_s1");
    assert.equal(afterLc.updatedAt, 10_000, "Reading an old conversation must not bump logical_conversations.updated_at");
  });
});

// ============================================================================
// Issue 3 — User-Sent Attachments Cross-Device Failure (Within 30d & Post-30d)
// ============================================================================
describe("Issue 3: cross-device user attachments (within 30d, cross-slot, share/revoke, post-30d)", () => {
  let pool;
  let migrationManager;
  let assetStore;
  let uploadRelay;
  let mediaRelay;
  let server;
  let base;
  let activeSlotByUser = { u_alice: "slot-1", u_bob: "slot-1" };
  let simulatedUpstreamGetTurns = [];
  let refreshedMediaUrl = "https://lh3.googleusercontent.com/rd-gg-dl/fresh-rehydrate-diagram=s0";
  let upstreamImageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);

  before(async () => {
    setupBaseDb();
    assetStore = new UserAssetStore({ dir: path.join(testRoot, "i3-assets") });
    pool = createSlotPool({
      db,
      cacheBaseDir: testRoot,
      localTextCache: true,
      autoStartLocalSync: false,
      launchContextFn: async () => {
        throw new Error("no browser");
      },
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    migrationManager = createConversationMigrationManager({ dbHandle: db });
    uploadRelay = createUploadStreamRelay({ getSlotContext: (sid) => pool.getSlotContext(sid) });
    mediaRelay = createMediaStreamRelay({
      getSlotContext: (sid) => pool.getSlotContext(sid),
      assetStore,
      isSlotAllowedForUser: (uid, sid) => isUserSlotAllowed(db, uid, sid),
      isInternallyShared: (cid, sid) => {
        const clean = String(cid || "").replace(/^c_/, "");
        const row = db
          .prepare("SELECT share_token, revoked_at FROM shared_internal_conversations WHERE slot_id = ? AND cid IN (?, ?) LIMIT 1")
          .get(sid, clean, `c_${clean}`);
        return Boolean(row && row.share_token && !row.revoked_at);
      },
    });

    let sendTurnCounter = 0;
    const app = express();
    app.use(
      createWorkspaceRouter({
        db,
        slotPool: pool,
        migrationManager,
        assetStore,
        uploadStreamRelay: uploadRelay,
        mediaStreamRelay: mediaRelay,
        requireAuth: (req, _res, next) => {
          const id = String(req.headers["x-test-user"] || "u_alice");
          const row = db.prepare("SELECT id, username, role, slot_id FROM users WHERE id = ?").get(id);
          req.user = {
            id,
            username: row?.username || id,
            role: row?.role || "user",
            slotId: activeSlotByUser[id] || row?.slot_id || "slot-1",
          };
          next();
        },
        conversationsMod: {
          listConversations: async () => ({ items: [], pinnedItems: [], hasMore: false, nextCursor: null }),
          getConversation: async (_rt, { cid }) => ({
            cid,
            title: "Mixed Attachment Chat",
            mode: "chat",
            turns: simulatedUpstreamGetTurns.map((t) => ({
              ...t,
              userAttachments: Array.isArray(t.userAttachments) ? t.userAttachments.map((a) => ({ ...a })) : [],
            })),
          }),
          refreshMediaTokens: async (_rt, { cid, mediaDescriptors }) => ({
            items: (mediaDescriptors || []).map((d) => ({
              mediaId: d.mediaId,
              _upstreamUrl: refreshedMediaUrl,
              filename: "diagram.png",
              mimeType: "image/png",
              kind: d.kind || "image",
            })),
          }),
        },
        chatActionsMod: {
          streamChatMessage: async (_rt, opts, emit) => {
            sendTurnCounter += 1;
            const cid = opts.cid || "conv_i3_mixed";
            emit("meta", { cid });
            const modelTurn = {
              turnIndex: 0, // Intentionally 0 like TurnDeltaTracker to verify off-by-one fix on follow-up turn 2!
              role: "model",
              markdown: `Reply #${sendTurnCounter}`,
            };
            emit("done", { cid, turn: modelTurn });
            return { cid, stopped: false, turn: modelTurn };
          },
        },
        workspaceFeaturesMod: {},
      })
    );
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    server?.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
  });

  it("cold Device B gets all 5 mixed-turn attachments with original names & exact bytes across slots, share/revoke, and post-30d stubs", async () => {
    const pdfBytes = Buffer.from("%PDF-1.4\nreport content\n%%EOF");
    const png1Bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22]);
    const jpg2Bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x33, 0x44, 0x55]);
    const docxBytes = Buffer.from("PK\x03\x04fake-docx-spec-bytes");
    const pngChartBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb]);

    // Turn 0: stage [report.pdf, diagram.png, photo2.jpg]
    uploadRelay.storeStagedFile({ uploadId: "upl_t0_pdf", userId: "u_alice", name: "report.pdf", mimeType: "application/pdf", buffer: pdfBytes });
    uploadRelay.storeStagedFile({ uploadId: "upl_t0_png", userId: "u_alice", name: "diagram.png", mimeType: "image/png", buffer: png1Bytes });
    uploadRelay.storeStagedFile({ uploadId: "upl_t0_jpg", userId: "u_alice", name: "photo2.jpg", mimeType: "image/jpeg", buffer: jpg2Bytes });

    const send0 = await fetch(`${base}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { "x-test-user": "u_alice", "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Review these 3 files",
        uploads: [
          { uploadId: "upl_t0_pdf", uploadPath: "staged://upl_t0_pdf", name: "report.pdf", mimeType: "application/pdf", size: pdfBytes.length },
          { uploadId: "upl_t0_png", uploadPath: "staged://upl_t0_png", name: "diagram.png", mimeType: "image/png", size: png1Bytes.length },
          { uploadId: "upl_t0_jpg", uploadPath: "staged://upl_t0_jpg", name: "photo2.jpg", mimeType: "image/jpeg", size: jpg2Bytes.length },
        ],
      }),
    });
    assert.equal(send0.status, 200);
    await send0.text();

    // Follow-up Turn 2: stage [spec.docx, chart.png]
    uploadRelay.storeStagedFile({
      uploadId: "upl_t2_docx",
      userId: "u_alice",
      name: "spec.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buffer: docxBytes,
    });
    uploadRelay.storeStagedFile({ uploadId: "upl_t2_png", userId: "u_alice", name: "chart.png", mimeType: "image/png", buffer: pngChartBytes });

    const send2 = await fetch(`${base}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { "x-test-user": "u_alice", "Content-Type": "application/json" },
      body: JSON.stringify({
        cid: "conv_i3_mixed",
        prompt: "Now check spec and chart",
        uploads: [
          { uploadId: "upl_t2_docx", uploadPath: "staged://upl_t2_docx", name: "spec.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: docxBytes.length },
          { uploadId: "upl_t2_png", uploadPath: "staged://upl_t2_png", name: "chart.png", mimeType: "image/png", size: pngChartBytes.length },
        ],
      }),
    });
    assert.equal(send2.status, 200);
    await send2.text();

    // Verify off-by-one bug is FIXED: turn 2 assets MUST be persisted with turnIndex = 2 (not 3!)
    const t2Stored = assetStore.listForConversationTurn({
      cid: "conv_i3_mixed",
      slotKind: "userAttachment",
      turnIndex: 2,
    });
    assert.equal(t2Stored.length, 2, "Follow-up turn 2 assets must store turnIndex=2, not off-by-one 3");

    // Simulate hostile upstream DOM + periodic sync returning ONLY generic uploaded-image.png with ephemeral /api/gemini/media/... (omitting PDF & DOCX!)
    simulatedUpstreamGetTurns = [
      {
        turnIndex: 0,
        role: "user",
        markdown: "Review these 3 files",
        userAttachments: [
          { mediaId: "att_dom_0", kind: "image", name: "uploaded-image.png", mimeType: "image/png", streamUrl: "/api/gemini/media/ephemeral_dead_1" },
          { mediaId: "att_dom_1", kind: "image", name: "uploaded-image.png", mimeType: "image/png", streamUrl: "/api/gemini/media/ephemeral_dead_2" },
        ],
      },
      { turnIndex: 1, role: "model", markdown: "Reply #1" },
      {
        turnIndex: 2,
        role: "user",
        markdown: "Now check spec and chart",
        userAttachments: [
          { mediaId: "att_dom_2", kind: "image", name: "uploaded-image.png", mimeType: "image/png", streamUrl: "/api/gemini/media/ephemeral_dead_3" },
        ],
      },
      { turnIndex: 3, role: "model", markdown: "Reply #2" },
    ];

    // Simulate periodic syncSlotLocalTextCache overwriting localTextCache with hostile upstream turns
    pool.localTextCache.saveConversationText("slot-1", "conv_i3_mixed", {
      userId: "u_alice",
      title: "Mixed Attachment Chat",
      turns: simulatedUpstreamGetTurns,
    });

    // Cold Device B switches Alice's active slot to slot-2 and opens slot-1 conversation with force=1 (live upstream path)
    activeSlotByUser.u_alice = "slot-2";
    const coldLive = await fetch(`${base}/api/gemini/conversations/conv_i3_mixed?force=1`, {
      headers: { "x-test-user": "u_alice" },
    });
    assert.equal(coldLive.status, 200);
    const coldJson = await coldLive.json();

    const t0Atts = coldJson.turns[0].userAttachments;
    const t2Atts = coldJson.turns[2].userAttachments;
    assert.deepEqual(
      t0Atts.map((a) => a.name),
      ["report.pdf", "diagram.png", "photo2.jpg"],
      "Turn 0 must preserve all 3 original filenames in order and never drop report.pdf"
    );
    assert.deepEqual(
      t2Atts.map((a) => a.name),
      ["spec.docx", "chart.png"],
      "Turn 2 must preserve both original filenames and never drop spec.docx"
    );
    for (const a of [...t0Atts, ...t2Atts]) {
      assert.ok(a.assetId && a.streamUrl.startsWith("/api/gemini/assets/"), `Attachment ${a.name} must upgrade to durable /api/gemini/assets/ URL`);
    }

    // Download all 5 attachments from slot-2 (cross-slot account history!) -> 200 exact bytes
    const expectedBytes = [pdfBytes, png1Bytes, jpg2Bytes, docxBytes, pngChartBytes];
    const allAtts = [...t0Atts, ...t2Atts];
    for (let i = 0; i < allAtts.length; i += 1) {
      const r = await fetch(`${base}${allAtts[i].streamUrl}`, { headers: { "x-test-user": "u_alice" } });
      assert.equal(r.status, 200, `Cross-slot fetch for ${allAtts[i].name} must succeed`);
      const buf = Buffer.from(await r.arrayBuffer());
      assert.deepEqual(buf, expectedBytes[i], `Exact bytes mismatch for ${allAtts[i].name}`);
    }

    // Also test cross-slot /api/gemini/media/:token via media-stream-relay (ownerHistoryAllowed bug fix!)
    const crossSlotTok = signMediaToken({
      userId: "u_alice",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/rd-gg-dl/dead-url-now",
      kind: "image",
      filename: "diagram.png",
      mimeType: "image/png",
      cid: "conv_i3_mixed",
      mediaId: "upl_t0_png",
    });
    const mediaCrossRes = await fetch(`${base}${crossSlotTok.streamUrl}`, {
      headers: { "x-test-user": "u_alice" },
    });
    assert.equal(mediaCrossRes.status, 200, "Cross-slot media token must succeed via ownerHistoryAllowed + UserAssetStore");
    assert.deepEqual(Buffer.from(await mediaCrossRes.arrayBuffer()), png1Bytes);

    // Other user (Bob) gets 403
    const bobDenied = await fetch(`${base}${t0Atts[0].streamUrl}`, { headers: { "x-test-user": "u_bob" } });
    assert.equal(bobDenied.status, 403);

    // Internal share token lets Bob read 200, and revoking immediately cuts access back to 403
    const shareToken = "shr_test_token_i3";
    db.prepare(
      `INSERT OR REPLACE INTO shared_internal_conversations(slot_id, cid, owner_user_id, share_token, created_at, revoked_at)
       VALUES ('slot-1', 'conv_i3_mixed', 'u_alice', ?, ?, NULL)`
    ).run(shareToken, Date.now());

    const bobShared = await fetch(`${base}${t0Atts[0].streamUrl}?shareToken=${shareToken}`, {
      headers: { "x-test-user": "u_bob" },
    });
    assert.equal(bobShared.status, 200);
    assert.deepEqual(Buffer.from(await bobShared.arrayBuffer()), pdfBytes);

    db.prepare("UPDATE shared_internal_conversations SET revoked_at = ? WHERE share_token = ?").run(Date.now(), shareToken);
    const bobAfterRevoke = await fetch(`${base}${t0Atts[0].streamUrl}?shareToken=${shareToken}`, {
      headers: { "x-test-user": "u_bob" },
    });
    assert.equal(bobAfterRevoke.status, 403, "Revoked share token must immediately return 403");

    // Post-30d stub behavior: evict .bin for report.pdf -> 410 ATTACHMENT_EXPIRED
    const pdfMeta = assetStore.getMeta(t0Atts[0].assetId);
    assetStore.evictBytes(pdfMeta, "expired");
    const expiredPdfRes = await fetch(`${base}${t0Atts[0].streamUrl}`, {
      headers: { "x-test-user": "u_alice" },
    });
    assert.equal(expiredPdfRes.status, 410);
    const expiredPdfJson = await expiredPdfRes.json();
    assert.equal(expiredPdfJson.code, "ATTACHMENT_EXPIRED");
  });

  it("mergePreserveUserAttachments merges assetId/original filenames and unions missing PDF without wiping _upstreamUrl", () => {
    const existing = [
      {
        turnIndex: 0,
        role: "user",
        markdown: "check both",
        userAttachments: [
          { mediaId: "upl_1", assetId: "ast_11111111111111111111111111111111", kind: "file", itemIndex: 0, kindOrdinal: 0, name: "report.pdf", mimeType: "application/pdf", size: 400 },
          { mediaId: "upl_2", assetId: "ast_22222222222222222222222222222222", kind: "image", itemIndex: 1, kindOrdinal: 0, name: "diagram.png", mimeType: "image/png", size: 900 },
        ],
      },
    ];
    const incoming = [
      {
        turnIndex: 0,
        role: "user",
        markdown: "check both",
        userAttachments: [
          { mediaId: "att_dom_99", kind: "image", name: "uploaded-image.png", mimeType: "image/png", _upstreamUrl: "https://lh3.googleusercontent.com/rd-gg-dl/fresh" },
        ],
      },
    ];
    const merged = mergePreserveUserAttachments(incoming, existing);
    assert.equal(merged[0].userAttachments.length, 2);
    assert.equal(merged[0].userAttachments[0].name, "report.pdf");
    assert.equal(merged[0].userAttachments[0].assetId, "ast_11111111111111111111111111111111");
    assert.equal(merged[0].userAttachments[1].name, "diagram.png");
    assert.equal(merged[0].userAttachments[1].assetId, "ast_22222222222222222222222222222222");
    assert.equal(merged[0].userAttachments[1]._upstreamUrl, "https://lh3.googleusercontent.com/rd-gg-dl/fresh");
  });
});

// ============================================================================
// Issue 4 — Task-Mode Gemini-Returned Attachments Preview/Download (No 502)
// ============================================================================
describe("Issue 4: Task-mode attachment extraction, CDP blob:/native capture, artifact panel & interactive-action prefetch", () => {
  let browser = null;

  before(async () => {
    try {
      const { chromium } = await import("playwright");
      browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    } catch {
      browser = null;
    }
  });

  after(async () => {
    await browser?.close?.().catch(() => {});
  });

  it("extracts <remy-output-artifact-card> Workspace /edit -> /export?format=xlsx, subtitle-only PPTX, media/code, while excluding external web articles", async (t) => {
    if (!browser) return t.skip("no chromium");
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    try {
      await page.setContent(
        `<!doctype html><html><body>
          <user-query><div class="query-text">Create task deliverables</div></user-query>
          <model-response>
            <message-content>
              <remy-output-artifact-card href="https://docs.google.com/spreadsheets/d/SHEET_ID_123/edit?usp=sharing">
                <div class="artifact-title">Q4 Revenue</div>
                <div class="artifact-subtitle">Google Sheets</div>
              </remy-output-artifact-card>
              <remy-output-artifact-card>
                <div class="artifact-title">Sales Deck</div>
                <div class="artifact-subtitle">PPTX</div>
                <button type="button" aria-label="Download Sales Deck">Download</button>
              </remy-output-artifact-card>
              <remy-output-artifact-card>
                <div class="artifact-title">chart.png</div>
                <div class="artifact-subtitle">Image</div>
                <button type="button" aria-label="Download chart.png">Download</button>
              </remy-output-artifact-card>
              <remy-output-artifact-card href="https://example.com/news/ai-report">
                <div class="artifact-title">Daily AI News Article</div>
                <div class="artifact-subtitle">example.com</div>
              </remy-output-artifact-card>
            </message-content>
          </model-response>
        </body></html>`,
        { waitUntil: "domcontentloaded" }
      );
      const rawTurns = await page.evaluate((scriptSrc) => {
        const extractor = new Function(`return (${scriptSrc});`)();
        return extractor.extractConversationDocument(document);
      }, BROWSER_TURN_EXTRACTOR_SCRIPT);

      const registeredUrls = new Map();
      const turns = normalizeConversationTurns(rawTurns, {
        userId: "u_alice",
        slotId: "slot-1",
        cid: "task_cid_extract",
        secretHex: "b".repeat(64),
        onMediaRegistered: (rec) => registeredUrls.set(rec.mediaId, rec.upstreamUrl),
      });
      const files = turns[1].generatedFiles;
      assert.equal(files.length, 3, `Expected 3 downloadable artifacts (excluding external web article), got ${JSON.stringify(files.map((f) => f.filename))}`);
      const sheet = files.find((f) => f.filename === "Q4 Revenue.xlsx");
      assert.ok(sheet, "Google Sheets /edit card must normalize to Q4 Revenue.xlsx");
      assert.equal(
        registeredUrls.get(sheet.fileId),
        "https://docs.google.com/spreadsheets/d/SHEET_ID_123/export?format=xlsx",
        "Must normalize /edit viewer URL to /export?format=xlsx (never sign HTML viewer)"
      );
      assert.ok(files.some((f) => f.filename === "Sales Deck.pptx"), "Extensionless PPTX subtitle card must extract");
      assert.ok(files.some((f) => f.filename === "chart.png"), "Image artifact card must extract");
      assert.ok(!files.some((f) => /Daily AI News/i.test(f.filename)), "External web article must NOT become a downloadable file");
    } finally {
      await ctx.close();
    }
  });

  it("CDP blob: download race (exact 502 reproducer) returns 200 real OOXML bytes even when download.createReadStream rejects", async (t) => {
    if (!browser) return t.skip("no chromium");
    const realDocx = await buildLocalFile({ title: "Task Report", content: "# Executive Summary\n\nAll good.", format: "docx" });
    const docxB64 = realDocx.buffer.toString("base64");

    const ctx = await browser.newContext({ acceptDownloads: true });
    const page = await ctx.newPage();
    try {
      await page.setContent(
        `<!doctype html><html><body>
          <user-query><div class="query-text">Generate report.docx</div></user-query>
          <model-response>
            <remy-output-artifact-card>
              <div class="artifact-title">report.docx</div>
              <div class="artifact-subtitle">DOCX</div>
              <button type="button" id="dl-btn" aria-label="Download report.docx">Download</button>
            </remy-output-artifact-card>
          </model-response>
          <script>
            document.getElementById("dl-btn").addEventListener("click", () => {
              const bin = atob("${docxB64}");
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
              const blob = new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
              const u = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = u;
              a.download = "report.docx";
              document.body.appendChild(a);
              a.click();
              a.remove();
            });
          </script>
        </body></html>`,
        { waitUntil: "domcontentloaded" }
      );

      // Simulate connectOverCDP where Playwright Download wins fast AND download.createReadStream() rejects!
      const origWaitForEvent = page.waitForEvent.bind(page);
      page.waitForEvent = async (evName, opts) => {
        const dl = await origWaitForEvent(evName, opts);
        if (evName === "download" && dl) {
          return {
            suggestedFilename: () => dl.suggestedFilename(),
            url: () => dl.url(),
            createReadStream: async () => {
              throw new Error("createReadStream is not supported over connectOverCDP");
            },
            delete: async () => dl.delete().catch(() => {}),
            failure: async () => null,
          };
        }
        return dl;
      };

      const fileCache = new GeneratedFileCache({ dir: path.join(testRoot, "i4-cache-blob") });
      const runtime = {
        slotId: "slot-1",
        page,
        context: ctx,
        isKnownTaskCid: () => true,
        ensureReady: async () => {},
        enqueue: async (fn) => fn(runtime),
      };

      let receivedBuf = null;
      let receivedMime = "";
      const res = await downloadGeneratedFile(runtime, {
        userId: "u_alice",
        ownerUserId: "u_alice",
        cid: "task_cid_cdp_blob",
        turnIndex: 1,
        fileIndex: 0,
        filename: "report.docx",
        format: "docx",
        fileCache,
        onStreamReady: async ({ stream, mimeType }) => {
          receivedMime = mimeType;
          const chunks = [];
          for await (const ch of stream) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
          receivedBuf = Buffer.concat(chunks);
        },
      });
      assert.equal(res.ok, true);
      assert.ok(receivedBuf && receivedBuf.subarray(0, 2).toString("ascii") === "PK", "Must receive real OOXML PK bytes, never 502");
      assert.equal(receivedBuf.length, realDocx.buffer.length);
      assert.match(receivedMime, /wordprocessingml/i);
    } finally {
      await ctx.close();
    }
  });

  it("CDP Native X11 consumeNativeDownloadFile captures one-time download bytes and unlinks file immediately", async (t) => {
    if (!browser) return t.skip("no chromium");
    const realXlsx = await buildLocalFile({ title: "Sheet", content: "A,B\n1,2", format: "xlsx" });
    const nativeDlDir = path.join(testRoot, "i4-native-dl-tmp");
    fs.mkdirSync(nativeDlDir, { recursive: true });
    const fakeGuid = "guid-cdp-12345";
    const fakeFilePath = path.join(nativeDlDir, fakeGuid);

    const ctx = await browser.newContext({ acceptDownloads: true });
    const page = await ctx.newPage();
    try {
      await page.setContent(
        `<!doctype html><html><body>
          <user-query><div class="query-text">Export workbook.xlsx</div></user-query>
          <model-response>
            <generated-file>
              <div class="file-name-lr">workbook.xlsx</div>
              <button type="button" id="cdp-dl-btn" aria-label="Download workbook.xlsx">Download</button>
            </generated-file>
          </model-response>
        </body></html>`,
        { waitUntil: "domcontentloaded" }
      );

      const cdpListeners = new Map();
      const fakeCdpSession = {
        on: (ev, fn) => cdpListeners.set(ev, fn),
        off: (ev) => cdpListeners.delete(ev),
        detach: async () => {},
      };

      // Clicking the button simulates Chrome writing one-time HTTPS bytes to dlTmp/<guid>
      // while Playwright's connectOverCDP download.createReadStream() rejects.
      page.waitForEvent = async (evName) => {
        if (evName !== "download") return null;
        await new Promise((r) => setTimeout(r, 60));
        fs.writeFileSync(fakeFilePath, realXlsx.buffer);
        cdpListeners.get("Browser.downloadWillBegin")?.({
          guid: fakeGuid,
          url: "https://contribution.usercontent.google.com/one-time-token-consumed",
          suggestedFilename: "workbook.xlsx",
        });
        cdpListeners.get("Browser.downloadProgress")?.({
          guid: fakeGuid,
          state: "completed",
        });
        return {
          suggestedFilename: () => "workbook.xlsx",
          url: () => "https://contribution.usercontent.google.com/one-time-token-consumed",
          createReadStream: async () => {
            throw new Error("CDP remote connection rejects createReadStream");
          },
          delete: async () => {},
          failure: async () => null,
        };
      };

      const fileCache = new GeneratedFileCache({ dir: path.join(testRoot, "i4-cache-cdp-native") });
      const runtime = {
        slotId: "slot-1",
        page,
        context: ctx,
        _usesNativeChromeX11: true,
        _nativeDownloadDir: nativeDlDir,
        _nativeCdpBrowser: { newBrowserCDPSession: async () => fakeCdpSession },
        consumeNativeDownloadFile: (guid) => {
          const p = path.join(nativeDlDir, guid);
          if (!fs.existsSync(p)) return null;
          const b = fs.readFileSync(p);
          fs.unlinkSync(p);
          return b;
        },
        isKnownTaskCid: () => true,
        ensureReady: async () => {},
        enqueue: async (fn) => fn(runtime),
      };

      let receivedBuf = null;
      const res = await downloadGeneratedFile(runtime, {
        userId: "u_alice",
        ownerUserId: "u_alice",
        cid: "task_cid_cdp_native",
        turnIndex: 1,
        fileIndex: 0,
        filename: "workbook.xlsx",
        format: "xlsx",
        fileCache,
        onStreamReady: async ({ stream }) => {
          const chunks = [];
          for await (const ch of stream) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
          receivedBuf = Buffer.concat(chunks);
        },
      });
      assert.equal(res.ok, true);
      assert.deepEqual(receivedBuf, realXlsx.buffer, "CDP native download capture must return exact XLSX bytes without second GET");
      assert.equal(fs.existsSync(fakeFilePath), false, "CDP downloaded guid file must be unlinked immediately");
    } finally {
      await ctx.close();
    }
  });

  it("Task artifact panel (<remy-artifact-panel>) secondary Download button & Task-returned PNG blob download cleanly", async (t) => {
    if (!browser) return t.skip("no chromium");
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    ]);
    const pngB64 = pngBytes.toString("base64");

    const ctx = await browser.newContext({ acceptDownloads: true });
    const page = await ctx.newPage();
    try {
      await page.setContent(
        `<!doctype html><html><body>
          <user-query><div class="query-text">Plot chart.png</div></user-query>
          <model-response>
            <remy-output-artifact-card id="card">
              <div class="artifact-title">chart.png</div>
              <div class="artifact-subtitle">PNG</div>
            </remy-output-artifact-card>
          </model-response>
          <script>
            document.getElementById("card").addEventListener("click", () => {
              if (document.querySelector("remy-artifact-panel")) return;
              const panel = document.createElement("remy-artifact-panel");
              const btn = document.createElement("button");
              btn.type = "button";
              btn.setAttribute("aria-label", "Download");
              btn.textContent = "Download";
              btn.addEventListener("click", () => {
                const bin = atob("${pngB64}");
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                const blob = new Blob([bytes], { type: "image/png" });
                const u = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = u;
                a.download = "chart.png";
                document.body.appendChild(a);
                a.click();
                a.remove();
              });
              panel.appendChild(btn);
              document.body.appendChild(panel);
            });
          </script>
        </body></html>`,
        { waitUntil: "domcontentloaded" }
      );

      const fileCache = new GeneratedFileCache({ dir: path.join(testRoot, "i4-cache-panel") });
      const runtime = {
        slotId: "slot-1",
        page,
        context: ctx,
        isKnownTaskCid: () => true,
        ensureReady: async () => {},
        enqueue: async (fn) => fn(runtime),
      };

      let receivedBuf = null;
      const res = await downloadGeneratedFile(runtime, {
        userId: "u_alice",
        ownerUserId: "u_alice",
        cid: "task_cid_panel",
        turnIndex: 1,
        fileIndex: 0,
        filename: "chart.png",
        format: "png",
        fileCache,
        onStreamReady: async ({ stream }) => {
          const chunks = [];
          for await (const ch of stream) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
          receivedBuf = Buffer.concat(chunks);
        },
      });
      assert.equal(res.ok, true);
      assert.deepEqual(receivedBuf, pngBytes, "Must capture Task artifact panel PNG bytes cleanly");
    } finally {
      await ctx.close();
    }
  });

  it("captures inline unresolved blob: <model-response> media directly into UserAssetStore", async (t) => {
    if (!browser) return t.skip("no chromium");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x55, 0x66, 0x77, 0x88]);
    const pngB64 = pngBytes.toString("base64");
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    try {
      await page.setContent(`<!doctype html><html><body></body></html>`);
      const blobUrl = await page.evaluate((b64) => {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      }, pngB64);

      const store = new UserAssetStore({ dir: path.join(testRoot, "i4-blob-media") });
      const rawTurn = {
        role: "model",
        markdown: "Here is your inline Task chart",
        media: [{ kind: "image", upstreamUrl: blobUrl, filename: "inline-chart.png", mimeType: "image/png" }],
        unresolvedBlobMedia: { image: 1, video: 0, audio: 0, file: 0, total: 1 },
      };
      const updated = await captureUnresolvedBlobMediaFromPage(page, rawTurn, {
        runtime: { slotId: "slot-1" },
        userId: "u_alice",
        cid: "task_cid_inline_blob",
        turnIndex: 1,
        assetStore: store,
      });
      assert.equal(updated.unresolvedBlobMedia.total, 0);
      assert.ok(updated.media[0].assetId, "Captured inline blob media must have assetId");
      assert.ok(updated.media[0].streamUrl.startsWith("/api/gemini/assets/"));
      const meta = store.getMeta(updated.media[0].assetId);
      assert.deepEqual(store.readBuffer(meta), pngBytes);
    } finally {
      await ctx.close();
    }
  });

  it("multi-step Task interactive-action updates lastMessageAt, saves localTextCache, and prefetches generatedFiles", async () => {
    setupBaseDb();
    const pool = createSlotPool({
      db,
      cacheBaseDir: testRoot,
      localTextCache: true,
      autoStartLocalSync: false,
      launchContextFn: async () => {
        throw new Error("no browser");
      },
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    const migrationManager = createConversationMigrationManager({ dbHandle: db });
    pool.registerConversationOwner("task_elicit_1", {
      slotId: "slot-1",
      userId: "u_alice",
      title: "Task Elicitation",
      lastMessageAt: 5000,
      mode: "task",
    });
    pool.localTextCache.saveConversationText("slot-1", "task_elicit_1", {
      userId: "u_alice",
      title: "Task Elicitation",
      mode: "task",
      turns: [
        { turnIndex: 0, role: "user", markdown: "Build spreadsheet" },
        { turnIndex: 1, role: "model", markdown: "Waiting for your choice" },
      ],
    });

    const prefetchedCalls = [];
    const app = express();
    app.use(
      createWorkspaceRouter({
        db,
        slotPool: pool,
        migrationManager,
        uploadStreamRelay: createUploadStreamRelay({ getSlotContext: (sid) => pool.getSlotContext(sid) }),
        mediaStreamRelay: false,
        requireAuth: (req, _res, next) => {
          req.user = { id: "u_alice", username: "alice", role: "user", slotId: "slot-1" };
          next();
        },
        conversationsMod: {
          listConversations: async () => ({ items: [], pinnedItems: [], hasMore: false, nextCursor: null }),
          getConversation: async () => ({ cid: "task_elicit_1", turns: [] }),
          refreshMediaTokens: async () => ({ items: [] }),
        },
        chatActionsMod: {
          triggerInteractiveCardAction: async (_rt, opts, emit) => {
            const finalTurn = {
              turnIndex: 1,
              role: "model",
              markdown: "Done! Here is your workbook.",
              generatedFiles: [
                {
                  fileId: "gf_elicit_1",
                  mediaId: "gf_elicit_1",
                  fileIndex: 0,
                  name: "budget.xlsx",
                  filename: "budget.xlsx",
                  fileType: "XLSX",
                  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                  extractionState: "ready",
                  downloadUrl: "/api/gemini/conversations/task_elicit_1/generated-file?turnIndex=1&fileIndex=0&filename=budget.xlsx&fileId=gf_elicit_1",
                },
              ],
            };
            emit("done", { cid: opts.cid, turn: finalTurn });
            return { ok: true, cid: opts.cid, stopped: false, turn: finalTurn };
          },
          schedulePrefetchGeneratedFiles: (_rt, opts) => {
            prefetchedCalls.push(opts);
          },
        },
        workspaceFeaturesMod: {},
      })
    );
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/gemini/conversations/task_elicit_1/turns/1/interactive-action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actionLabel: "Confirm", cardKind: "elicitation", mode: "task" }),
      });
      assert.equal(resp.status, 200);
      await resp.text();

      const row = db
        .prepare("SELECT last_message_at, mode FROM user_conversations WHERE slot_id = 'slot-1' AND cid = 'task_elicit_1'")
        .get();
      assert.ok(Number(row.last_message_at) > 5000, "interactive-action must advance last_message_at");
      assert.equal(row.mode, "task");

      const cached = pool.localTextCache.getRawConversationRecord("slot-1", "task_elicit_1");
      assert.equal(cached.turns[1].generatedFiles[0].filename, "budget.xlsx", "Settled Task generatedFile must persist in localTextCache");
      assert.ok(prefetchedCalls.length >= 1, "interactive-action must invoke schedulePrefetchGeneratedFiles");
    } finally {
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(() => r()));
    }
  });
});

// ============================================================================
// Issue 5 — Max 10 Attachments Per Message (Server Staging, Send & RPC Enforcement)
// ============================================================================
describe("Issue 5: server max 10 attachments per message enforcement", () => {
  let pool;
  let uploadRelay;
  let server;
  let base;
  let streamChatCalls = 0;
  let lastStreamUploadCount = 0;

  before(async () => {
    setupBaseDb();
    pool = createSlotPool({
      db,
      cacheBaseDir: testRoot,
      localTextCache: true,
      autoStartLocalSync: false,
      launchContextFn: async () => {
        throw new Error("no browser");
      },
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    uploadRelay = createUploadStreamRelay({
      getSlotContext: () => ({
        slotId: "slot-1",
        getProxyUrl: () => "direct",
        getGoogleCookieHeader: async () => "SID=test",
      }),
      initUpload: async () => ({ uploadUrl: "https://push.clients6.google.com/upload/mock" }),
      streamPut: async ({ inputStream, onChunk }) => {
        const chunks = [];
        for await (const ch of inputStream) {
          const b = Buffer.isBuffer(ch) ? ch : Buffer.from(ch);
          chunks.push(b);
          onChunk?.(b);
        }
        return { uploadPath: `/contrib_service/files/mock_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` };
      },
    });
    const app = express();
    app.use(
      createWorkspaceRouter({
        db,
        slotPool: pool,
        uploadStreamRelay: uploadRelay,
        mediaStreamRelay: false,
        requireAuth: (req, _res, next) => {
          req.user = { id: "u_alice", username: "alice", role: "user", slotId: "slot-1" };
          next();
        },
        conversationsMod: {
          listConversations: async () => ({ items: [], pinnedItems: [], hasMore: false, nextCursor: null }),
        },
        chatActionsMod: {
          streamChatMessage: async (_rt, opts, emit) => {
            streamChatCalls += 1;
            lastStreamUploadCount = Array.isArray(opts.uploads) ? opts.uploads.length : 0;
            const cid = opts.cid || "conv_i5_ok";
            emit("done", { cid, turn: { turnIndex: 1, role: "model", markdown: `ok ${lastStreamUploadCount}` } });
            return { cid, stopped: false, turn: { turnIndex: 1, role: "model", markdown: `ok ${lastStreamUploadCount}` } };
          },
        },
        workspaceFeaturesMod: {},
      })
    );
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    server?.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
  });

  async function uploadOne(uploadId, batchId, body = "hello") {
    const buf = Buffer.from(body);
    return fetch(`${base}/api/gemini/upload/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Upload-Id": uploadId,
        ...(batchId ? { "X-Upload-Batch": batchId } : {}),
        "X-File-Name": encodeURIComponent(`${uploadId}.txt`),
        "X-File-Mime": "text/plain",
        "X-File-Size": String(buf.length),
      },
      body: buf,
    });
  }

  it("enforces 10-file cap per batch in upload staging (including default batch) and 30-file multi-batch eviction preserving active batch", async () => {
    assert.equal(MAX_ATTACHMENTS_PER_MESSAGE, 10);
    assert.equal(MAX_STAGED_FILES_PER_USER, 30);

    // Stage 6 files in an abandoned batch 'batch-old'
    for (let i = 1; i <= 6; i += 1) {
      uploadRelay.storeStagedFile({
        uploadId: `old_${i}`,
        userId: "u_alice",
        batchId: "batch-old",
        name: `old_${i}.txt`,
        mimeType: "text/plain",
        buffer: Buffer.from(`old-${i}`),
      });
    }

    // Stage 9 files in 'batch-new', verify 10th HTTP upload succeeds (abandoned batch-old must NOT block!)
    const batchNewIds = [];
    for (let i = 1; i <= 9; i += 1) {
      const uid = `bnew_${i}`;
      batchNewIds.push(uid);
      uploadRelay.storeStagedFile({
        uploadId: uid,
        userId: "u_alice",
        batchId: "batch-new",
        name: `${uid}.txt`,
        mimeType: "text/plain",
        buffer: Buffer.from(`data-${i}`),
      });
    }
    const tenthRes = await uploadOne("bnew_10", "batch-new", "data-10");
    assert.equal(tenthRes.status, 200, "10th upload in batch-new must succeed");
    batchNewIds.push("bnew_10");
    uploadRelay.storeStagedFile({
      uploadId: "bnew_10",
      userId: "u_alice",
      batchId: "batch-new",
      name: "bnew_10.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("data-10"),
    });

    // 11th upload in 'batch-new' MUST return 400 UNSUPPORTED_FILE with exact copy
    const eleventhRes = await uploadOne("bnew_11", "batch-new");
    assert.equal(eleventhRes.status, 400);
    const eleventhJson = await eleventhRes.json();
    assert.equal(eleventhJson.code, "UNSUPPORTED_FILE");
    assert.equal(eleventhJson.error, "You can attach up to 10 files per message.");

    // First 10 staged files remain 100% intact!
    const val = uploadRelay.validateStagedFiles("u_alice", batchNewIds);
    assert.equal(val.ok, true, "All first 10 staged files must remain intact after 11th is rejected");

    // DELETE #10 -> replacement #10b succeeds
    const delRes = await fetch(`${base}/api/gemini/upload/bnew_10`, { method: "DELETE" });
    assert.ok(delRes.status === 200 || delRes.status === 404);
    const replacementRes = await uploadOne("bnew_10b", "batch-new");
    assert.equal(replacementRes.status, 200, "Replacing deleted #10 must succeed");

    // Also test default no-header batch
    for (let i = 1; i <= 10; i += 1) {
      uploadRelay.storeStagedFile({
        uploadId: `def_${i}`,
        userId: "u_alice",
        name: `def_${i}.txt`,
        mimeType: "text/plain",
        buffer: Buffer.from(`def-${i}`),
      });
    }
    const defEleventh = await uploadOne("def_11", "");
    assert.equal(defEleventh.status, 400);
    const defEleventhJson = await defEleventh.json();
    assert.equal(defEleventhJson.code, "UNSUPPORTED_FILE");
    assert.equal(defEleventhJson.error, "You can attach up to 10 files per message.");

    // Multi-batch eviction guard (>30 across 4 batches): evicts oldest OTHER batches only, preserving all 10 in active batch
    const activeBatchIds = [];
    for (const batchName of ["evict-b1", "evict-b2", "evict-b3", "evict-b4-active"]) {
      for (let i = 1; i <= 10; i += 1) {
        const uid = `${batchName}_${i}`;
        if (batchName === "evict-b4-active") activeBatchIds.push(uid);
        uploadRelay.storeStagedFile({
          uploadId: uid,
          userId: "u_evict_test",
          batchId: batchName,
          name: `${uid}.txt`,
          mimeType: "text/plain",
          buffer: Buffer.from(`payload-${uid}`),
        });
      }
    }
    assert.equal(
      uploadRelay.validateStagedFiles("u_evict_test", activeBatchIds).ok,
      true,
      "All 10 files in the active 4th batch must survive >30 cross-batch eviction"
    );
    assert.equal(
      uploadRelay.peekStagedFile("u_evict_test", "evict-b1_1"),
      null,
      "Oldest files from other batches must be evicted when >30"
    );
  });

  it("POST /chat/stream with 11 uploads (all staged OR 10 staged + 1 unstaged) returns 400 WITHOUT consuming first 10; resending 10 succeeds; direct slot & RPC enforce 10 with dedupe", async () => {
    const ids = [];
    for (let i = 1; i <= 11; i += 1) {
      const uid = `send_cap_${i}`;
      ids.push(uid);
      uploadRelay.storeStagedFile({
        uploadId: uid,
        userId: "u_alice",
        batchId: i <= 10 ? "batch-send-a" : "batch-send-b",
        name: `f${i}.txt`,
        mimeType: "text/plain",
        buffer: Buffer.from(`content-${i}`),
      });
    }

    const makeUploadObj = (uid) => ({
      uploadId: uid,
      uploadPath: `staged://${uid}`,
      name: `${uid}.txt`,
      mimeType: "text/plain",
      size: 10,
    });

    const beforeCalls = streamChatCalls;
    // Case A: all 11 staged across batches -> 400 UNSUPPORTED_FILE
    const rej = await fetch(`${base}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Too many files",
        uploads: ids.map(makeUploadObj),
      }),
    });
    assert.equal(rej.status, 400);
    const rejJson = await rej.json();
    assert.equal(rejJson.code, "UNSUPPORTED_FILE");
    assert.equal(rejJson.error, "You can attach up to 10 files per message.");
    assert.equal(streamChatCalls, beforeCalls, "11-upload send must not reach streamChatMessage");

    // Case B: 10 staged + 1 unstaged staged:// -> must return 400 (NOT 410) and keep first 10 intact
    const rejMixed = await fetch(`${base}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "10 staged + 1 unstaged",
        uploads: [...ids.slice(0, 10).map(makeUploadObj), makeUploadObj("never_staged_11")],
      }),
    });
    assert.equal(rejMixed.status, 400, "10 staged + 1 unstaged must return 400 cap error, not 410");
    const rejMixedJson = await rejMixed.json();
    assert.equal(rejMixedJson.code, "UNSUPPORTED_FILE");
    assert.equal(rejMixedJson.error, "You can attach up to 10 files per message.");
    assert.equal(streamChatCalls, beforeCalls);

    // Verify NONE of the first 10 staged buffers were consumed
    const intact = uploadRelay.validateStagedFiles("u_alice", ids.slice(0, 10));
    assert.equal(intact.ok, true, "First 10 staged files must remain unconsumed after 400");

    // Resending with first 10 succeeds immediately!
    const okRes = await fetch(`${base}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Now 10 files",
        uploads: ids.slice(0, 10).map(makeUploadObj),
      }),
    });
    assert.equal(okRes.status, 200);
    await okRes.text();
    assert.equal(streamChatCalls, beforeCalls + 1);
    assert.equal(lastStreamUploadCount, 10);

    // Direct buildStreamGenerateRequest: 10 unique succeeds; 10 unique + 1 duplicate dedupes to 10 and succeeds; 11 unique throws 400
    const tenRpcUploads = Array.from({ length: 10 }, (_, i) => ({
      uploadId: `rpc_id_${i + 1}`,
      uploadPath: `/contrib_service/files/rpc_${i + 1}`,
      name: `rpc_${i + 1}.txt`,
      mimeType: "text/plain",
      size: 12,
    }));
    const req10 = buildStreamGenerateRequest({ prompt: "hi", uploads: tenRpcUploads });
    assert.ok(req10);
    const req10WithDup = buildStreamGenerateRequest({
      prompt: "hi",
      uploads: [...tenRpcUploads, { ...tenRpcUploads[0] }],
    });
    assert.ok(req10WithDup, "10 unique + 1 duplicate upload must dedupe to 10 and succeed in buildStreamGenerateRequest");

    const elevenRpcUploads = [
      ...tenRpcUploads,
      {
        uploadId: "rpc_id_11",
        uploadPath: "/contrib_service/files/rpc_11",
        name: "rpc_11.txt",
        mimeType: "text/plain",
        size: 12,
      },
    ];
    assert.throws(
      () => buildStreamGenerateRequest({ prompt: "hi", uploads: elevenRpcUploads }),
      (err) => err?.status === 400 && err?.code === "UNSUPPORTED_FILE" && /up to 10 files/i.test(err?.message || "")
    );

    // Direct streamChatMessage with 11 unique uploads rejects 400 UNSUPPORTED_FILE
    await assert.rejects(
      () =>
        streamChatMessage(
          { slotId: "slot-1" },
          { userId: "u_alice", prompt: "hi", uploads: elevenRpcUploads },
          () => {}
        ),
      (err) => err?.status === 400 && err?.code === "UNSUPPORTED_FILE" && /up to 10 files/i.test(err?.message || "")
    );
  });
});
