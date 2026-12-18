import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, "../../.delete-permanence-test-data");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(ROOT, "data"), { recursive: true });
process.env.DATA_DIR = path.join(ROOT, "data");
process.env.LEGACY_OWNER_USERNAME = "ERA";
process.env.ADMIN_INIT_USER = "rootadmin";
process.env.ADMIN_INIT_PASSWORD = "test-password-123";

const express = (await import("express")).default;
const { db, setConfig, ensureIsolationSchema } = await import("../src/db.mjs");
const { createSlotPool } = await import("../src/slot-pool.mjs");
const { createWorkspaceRouter } = await import("../src/workspace-routes.mjs");
const { createAdminRouter } = await import("../src/admin-routes.mjs");
const { createConversationMigrationManager } = await import("../src/conversation-migration.mjs");
const migration = await import("../src/conversation-ownership-migration.mjs");
const slotConv = await import("../src/slot-conversations.mjs");

test.after(() => {
  try { db.close(); } catch {}
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const NOW = new Date().toISOString();
function seed() {
  for (const t of ["deleted_conversations", "user_media_assets", "shared_internal_conversations",
                   "user_conversations", "cached_conversation_texts", "cached_conversation_lists",
                   "conversation_turns", "slot_migration_history", "logical_conversations",
                   "system_config", "web_sessions", "users", "gemini_slots"]) {
    try { db.prepare(`DELETE FROM ${t}`).run(); } catch {}
  }
  setConfig("relay_secret", "a".repeat(64));
  for (const slotId of ["slot-1", "slot-2"]) {
    const profile = path.join(ROOT, "data", "slots", slotId, "profile");
    fs.mkdirSync(profile, { recursive: true });
    db.prepare("INSERT INTO gemini_slots(id,name,description,enabled,proxy_override,profile_dir,created_at,updated_at) VALUES (?,?,'',1,'',?,?,?)")
      .run(slotId, slotId, profile, NOW, NOW);
  }
  const addUser = db.prepare("INSERT INTO users(id,username,password_hash,role,enabled,slot_id,created_at,updated_at) VALUES (?,?, 'x:y', ?,1,'slot-1',?,?)");
  addUser.run("era", "ERA", "user", NOW, NOW);
  addUser.run("alice", "alice", "user", NOW, NOW);
  addUser.run("bob", "bob", "user", NOW, NOW);
  addUser.run("admin", "rootadmin", "admin", NOW, NOW);
}
seed();

const pool = createSlotPool({
  db, cacheBaseDir: ROOT, localTextCache: true, autoStartLocalSync: false,
  launchContextFn: async () => { throw new Error("no browser in tests"); },
  reclaimProfileLockFn: async () => ({ killed: [] }),
});
const migrationManager = createConversationMigrationManager({ dbHandle: db });

let upstreamItems = [];
let upstreamGetErrors = new Map();
let studioItems = [];
let upstreamDeleteCalls = 0;
let raceGate = null;
let raceStarted = false;

const requireAuth = (req, _res, next) => {
  const id = String(req.headers["x-test-user"] || "alice");
  const row = db.prepare("SELECT id, username, role, slot_id FROM users WHERE id = ?").get(id);
  req.user = { id, username: row?.username || id, role: row?.role || "user", slotId: row?.slot_id || "slot-1" };
  next();
};

const app = express();
app.use(createWorkspaceRouter({
  db, slotPool: pool, migrationManager, mediaStreamRelay: false, uploadStreamRelay: false,
  requireAuth,
  conversationsMod: {
    listConversations: async () => ({
      items: upstreamItems.map((i) => ({ cid: i.cid, title: i.title || "Upstream" })),
      pinnedItems: [], hasMore: false, nextCursor: null,
    }),
    getConversation: async (_rt, { cid }) => {
      if (upstreamGetErrors.has(cid)) throw upstreamGetErrors.get(cid);
      return {
        cid, title: "Chat " + cid,
        turns: [{ role: "model", markdown: "hi", media: [] }],
      };
    },
    renameConversation: async (_rt, { cid, title }) => ({ cid, title }),
    pinConversation: async (_rt, { cid, pinned }) => ({ cid, pinned }),
    // Upstream Google delete must NEVER be called: platform delete ignores it.
    deleteConversation: async () => { upstreamDeleteCalls += 1; throw Object.assign(new Error("gone"), { status: 404, code: "NOT_FOUND" }); },
    refreshMediaTokens: async (_rt, { cid }) => ({ cid, items: [], refreshed: {}, missingIds: [] }),
  },
  chatActionsMod: {
    streamChatMessage: async (_rt, params, emit) => {
      if (params.cid === "cid_race" && raceGate) {
        raceStarted = true;
        await raceGate;
      }
      const turn = { markdown: "ok", media: [] };
      emit("done", { cid: params.cid || "cid_new", turn });
      return { cid: params.cid || "cid_new", turn };
    },
  },
  workspaceFeaturesMod: {
    getImagesStudio: async () => ({ items: studioItems, total: studioItems.length, templates: [] }),
    generateStudioImage: async () => ({ cid: "cid_img", turn: { markdown: "", media: [] } }),
    listGems: async () => ({ items: [] }),
    listExtensions: async () => ({ items: [] }),
  },
}));
app.use("/api/admin", createAdminRouter({
  db, slotPool: pool, cacheBaseDir: ROOT, requireAuth,
  requireAdmin: (req, res, next) => {
    if (req.user?.role !== "admin") return res.status(403).json({ ok: false, code: "FORBIDDEN" });
    next();
  },
}));
const server = http.createServer(app);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));

async function call(user, method, p, body) {
  const res = await fetch(base + p, {
    method, headers: { "x-test-user": user, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}
const own = (cid, userId, title = "Chat") =>
  pool.registerConversationOwner(cid, { slotId: "slot-1", userId, title, lastMessageAt: Date.now() });
const count = (sql, ...args) => db.prepare(sql).get(...args).c;
const tombstone = (slotId, cid) =>
  db.prepare("SELECT * FROM deleted_conversations WHERE slot_id=? AND cid=?").get(slotId, cid);

test("delete is permanent: tombstone-first, upstream ignored, never re-recorded or shown", async () => {
  own("cid_del_1", "alice", "Secret");
  pool.localTextCache.saveConversationText("slot-1", "cid_del_1", {
    userId: "alice", title: "Secret", turns: [{ role: "model", markdown: "hi" }],
  });
  pool.localTextCache.saveConversationList("slot-1", {
    items: [{ cid: "cid_del_1", title: "Secret" }], pinnedItems: [],
  });
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_del_1", ownerUserId: "alice", title: "Secret",
    activeSlotId: "slot-1", upstreamConvId: "cid_del_1",
  });
  migrationManager.appendCleanTurn("cid_del_1", { role: "user", markdown: "hi", sourceSlotId: "slot-1", sourceUpstreamCid: "cid_del_1" });
  pool.recordMediaAssets("slot-1", "alice", "cid_del_1",
    [{ mediaId: "m1", kind: "image", _upstreamUrl: "https://lh3.googleusercontent.com/x.png", mimeType: "image/png" }]);
  const share = pool.registerInternalShare("cid_del_1", { slotId: "slot-1", userId: "alice" });
  assert.ok(share.shareToken);

  const del = await call("alice", "DELETE", "/api/gemini/conversations/cid_del_1");
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.deleted, true);
  assert.equal(del.json.upstreamDeleteStatus, "skipped");
  assert.equal(upstreamDeleteCalls, 0, "Google-side delete must not be attempted");

  const tomb = tombstone("slot-1", "cid_del_1");
  assert.ok(tomb, "durable tombstone written");
  assert.equal(tomb.upstream_delete_status, "skipped");
  assert.equal(tomb.owner_user_id, "alice");
  assert.equal(tomb.deleted_by_user_id, "alice");
  for (const t of ["user_conversations", "shared_internal_conversations", "user_media_assets", "cached_conversation_texts"]) {
    assert.equal(count(`SELECT COUNT(*) c FROM ${t} WHERE slot_id='slot-1' AND cid='cid_del_1'`), 0, t);
  }
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id='cid_del_1'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM conversation_turns WHERE local_conv_id='cid_del_1'"), 0);
  const cachedList = pool.localTextCache.getConversationList("slot-1");
  assert.ok(!cachedList.items.some((i) => i.cid === "cid_del_1"));

  // Every writer is guarded, even though Google still returns the chat.
  upstreamItems = [{ cid: "cid_del_1", title: "Secret" }];
  assert.equal(pool.registerConversationOwner("cid_del_1", { slotId: "slot-1", userId: "era" }), false);
  assert.equal(pool.reassignConversationOwner("slot-1", "cid_del_1", "era"), false);
  assert.equal(pool.updateConversationMeta("slot-1", "cid_del_1", { title: "x" }), false);
  assert.equal(pool.recordMediaAssets("slot-1", "alice", "cid_del_1",
    [{ mediaId: "m2", _upstreamUrl: "https://lh3.googleusercontent.com/y.png" }]), 0);
  assert.equal(pool.localTextCache.saveConversationText("slot-1", "cid_del_1",
    { userId: "alice", title: "Secret", turns: [{ role: "model", markdown: "hi" }] }), false);
  assert.equal(pool.localTextCache.upsertPendingConversation("slot-1", "cid_del_1", { userId: "alice", prompt: "hi" }), false);
  assert.equal(pool.localTextCache.appendChatTurnText("slot-1", "cid_del_1",
    { userId: "alice", prompt: "hi", modelTurn: { role: "model", markdown: "ok" } }), false);
  pool.localTextCache.saveConversationList("slot-1", { items: upstreamItems, pinnedItems: upstreamItems });
  assert.ok(!pool.localTextCache.getConversationList("slot-1").items.some((i) => i.cid === "cid_del_1"));
  assert.equal(migrationManager.ensureLogicalConversation({
    localConvId: "cid_del_1", ownerUserId: "era", activeSlotId: "slot-1", upstreamConvId: "cid_del_1",
  }), null);
  assert.equal(migrationManager.appendCleanTurn("cid_del_1", { role: "user", markdown: "hi" }), null);

  // Legacy migration / crawl, even forced, never resurrects it to ERA.
  migration.runLegacyOwnershipMigration(db, { force: true });
  const crawl = await migration.crawlAndMigrateUpstreamUnowned(db, "slot-1", "era",
    async () => ({ items: upstreamItems, hasMore: false }), { force: true });
  assert.equal(crawl.migratedCount, 0);
  assert.equal(pool.getConversationOwner("cid_del_1", "slot-1"), null);
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE cid='cid_del_1'"), 0);

  // Restart (fresh pool, RAM wiped): still deleted everywhere.
  const pool2 = createSlotPool({
    db, cacheBaseDir: ROOT, localTextCache: true, autoStartLocalSync: false,
    launchContextFn: async () => { throw new Error("no browser"); },
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });
  assert.equal(pool2.isConversationDeleted("slot-1", "cid_del_1"), true);
  assert.equal(pool2.registerConversationOwner("cid_del_1", { slotId: "slot-1", userId: "era" }), false);
  assert.equal(pool2.isUserAuthorizedForSlot("admin", "slot-1", "cid_del_1", { userRole: "admin" }), false);
  assert.throws(
    () => pool2.assertConversationAccess({ userId: "admin", slotId: "slot-1", cid: "cid_del_1", userRole: "admin" }),
    (err) => err.status === 404
  );

  // Lists / get / share / images: invisible to owner, other users, admin.
  for (const user of ["alice", "era", "bob", "admin"]) {
    const list = await call(user, "GET", "/api/gemini/conversations?force=1&limit=100");
    const cids = [...(list.json.items || []), ...(list.json.pinnedItems || [])].map((i) => i.cid);
    assert.ok(!cids.includes("cid_del_1"), `${user} list`);
    assert.ok(!(list.json.ownedCids || []).includes("cid_del_1"), `${user} ownedCids`);
    const got = await call(user, "GET", "/api/gemini/conversations/cid_del_1");
    assert.equal(got.status, 404, `${user} get -> ${got.status}`);
  }
  const shared = await call("bob", "GET", `/api/gemini/conversations/cid_del_1?shareToken=${encodeURIComponent(share.shareToken)}`);
  assert.equal(shared.status, 404, "previously issued share token must die with the chat");
  studioItems = [{ cid: "cid_del_1", streamUrl: "/api/gemini/media/fake", title: "img" }];
  for (const user of ["alice", "admin"]) {
    const imgs = await call(user, "GET", "/api/gemini/nav/images");
    assert.ok(!(imgs.json.items || []).some((i) => i.cid === "cid_del_1"), `${user} images`);
  }
  studioItems = [];

  // Idempotent for the owner, 404 for anyone else; non-owner cannot delete live chats.
  assert.equal((await call("alice", "DELETE", "/api/gemini/conversations/cid_del_1")).status, 200);
  assert.equal((await call("bob", "DELETE", "/api/gemini/conversations/cid_del_1")).status, 404);
  own("cid_live_1", "alice");
  assert.equal((await call("bob", "DELETE", "/api/gemini/conversations/cid_live_1")).status, 403);
  assert.equal(pool.getConversationOwner("cid_live_1", "slot-1").userId, "alice");
  upstreamItems = [];
});

test("admin delete notifies the actual owner, not just the admin", async () => {
  own("cid_notify", "alice");
  const ctrl = new AbortController();
  const res = await fetch(base + "/api/gemini/events", {
    headers: { "x-test-user": "alice" }, signal: ctrl.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const readUntilDeleted = (async () => {
    while (!buf.includes("conversation_deleted")) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    return buf;
  })();
  // Give the SSE subscription a tick to register before deleting.
  await new Promise((r) => setTimeout(r, 50));
  const del = await call("admin", "DELETE", "/api/gemini/conversations/cid_notify");
  assert.equal(del.status, 200, del.text);
  const frame = await Promise.race([
    readUntilDeleted,
    new Promise((_, reject) => setTimeout(() => reject(new Error("owner never notified: " + buf)), 3000)),
  ]);
  assert.ok(frame.includes("cid_notify"));
  ctrl.abort();
  assert.equal(tombstone("slot-1", "cid_notify").deleted_by_user_id, "admin");
  assert.equal(tombstone("slot-1", "cid_notify").owner_user_id, "alice");
});

test("in-flight stream completion cannot resurrect a deleted chat", async () => {
  own("cid_race", "alice");
  let release;
  raceGate = new Promise((r) => { release = r; });
  raceStarted = false;
  const streamPromise = fetch(base + "/api/gemini/chat/stream", {
    method: "POST",
    headers: { "x-test-user": "alice", "Content-Type": "application/json" },
    body: JSON.stringify({ cid: "cid_race", prompt: "hello" }),
  }).then(async (res) => ({ status: res.status, text: await res.text() }))
    .catch((err) => ({ status: 0, text: String(err) }));
  for (let i = 0; i < 100 && !raceStarted; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(raceStarted, true, "stream job in flight");

  const del = await call("alice", "DELETE", "/api/gemini/conversations/cid_race");
  assert.equal(del.status, 200, del.text);
  release();
  raceGate = null;
  await streamPromise;
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(tombstone("slot-1", "cid_race"));
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE cid='cid_race'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM cached_conversation_texts WHERE cid='cid_race'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id='cid_race'"), 0);
  const list = await call("alice", "GET", "/api/gemini/conversations?limit=100");
  assert.ok(![...list.json.items, ...(list.json.pinnedItems || [])].some((i) => i.cid === "cid_race"));
  assert.ok(!(list.json.resolvedJobs || []).some((j) => j.cid === "cid_race"));
});

test("cross-slot migrated delete tombstones every hop (local id and upstream id)", async () => {
  const ts = Date.now();
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_old", ownerUserId: "alice", title: "Migrated",
    activeSlotId: "slot-2", upstreamConvId: "cid_new",
  });
  migrationManager.appendCleanTurn("cid_old", { role: "user", markdown: "hi", sourceSlotId: "slot-1", sourceUpstreamCid: "cid_old" });
  db.prepare(`INSERT INTO slot_migration_history(local_conv_id,migration_gen,from_slot_id,from_upstream_cid,to_slot_id,to_upstream_cid,created_at)
              VALUES ('cid_old',1,'slot-1','cid_old','slot-2','cid_new',?)`).run(ts);
  db.prepare(`INSERT OR REPLACE INTO user_conversations(slot_id,cid,user_id,created_at,updated_at,local_conv_id,source)
              VALUES ('slot-2','cid_new','alice',?,?,'cid_old','platform'),
                     ('slot-1','cid_old','alice',?,?,'cid_old','platform')`).run(ts, ts, ts, ts);

  const del = await call("alice", "DELETE", "/api/gemini/conversations/cid_old");
  assert.equal(del.status, 200, del.text);
  assert.ok(tombstone("slot-1", "cid_old"));
  assert.ok(tombstone("slot-2", "cid_new"), "active upstream hop tombstoned");
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id='cid_old'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM conversation_turns WHERE local_conv_id='cid_old'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM slot_migration_history WHERE local_conv_id='cid_old'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE cid IN ('cid_old','cid_new')"), 0);
  assert.equal(migrationManager.ensureLogicalConversation({
    localConvId: "cid_old", ownerUserId: "alice", activeSlotId: "slot-2", upstreamConvId: "cid_new",
  }), null);

  // Delete via upstream id when the active slot is the bound slot.
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_local2", ownerUserId: "alice", title: "Migrated 2",
    activeSlotId: "slot-1", upstreamConvId: "cid_up2",
  });
  db.prepare(`INSERT INTO slot_migration_history(local_conv_id,migration_gen,from_slot_id,from_upstream_cid,to_slot_id,to_upstream_cid,created_at)
              VALUES ('cid_local2',1,'slot-2','cid_prev2','slot-1','cid_up2',?)`).run(ts);
  own("cid_up2", "alice");
  const del2 = await call("alice", "DELETE", "/api/gemini/conversations/cid_up2");
  assert.equal(del2.status, 200, del2.text);
  assert.ok(tombstone("slot-1", "cid_up2"));
  assert.ok(tombstone("slot-2", "cid_prev2"), "prior hop tombstoned");
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id='cid_local2'"), 0,
    "no orphan logical row when deleting by upstream id");
});

test("legacy migration assigns nothing to ERA; force still respects tombstones", async () => {
  pool.localTextCache.saveConversationList("slot-1", {
    items: [{ cid: "cid_one_shot", title: "Old" }, { cid: "cid_del_1", title: "Secret" }],
    pinnedItems: [],
  });
  // cached list save already strips the tombstoned cid
  assert.ok(!pool.localTextCache.getConversationList("slot-1").items.some((i) => i.cid === "cid_del_1"));
  const again = migration.runLegacyOwnershipMigration(db);
  assert.equal(again.migratedCount, 0, "migration assigns nothing on restart");
  assert.equal(pool.getConversationOwner("cid_one_shot", "slot-1"), null);
  const forced = migration.runLegacyOwnershipMigration(db, { force: true });
  assert.equal(forced.migratedCount, 0, "force assigns nothing to ERA");
  assert.equal(pool.getConversationOwner("cid_one_shot", "slot-1"), null, "unowned stays admin-only");
  assert.equal(pool.getConversationOwner("cid_del_1", "slot-1"), null, "force never resurrects tombstones");
});

test("admin audit + prune (dry-run default) cleans resurrected legacy chats permanently", async () => {
  db.prepare("DELETE FROM user_conversations WHERE source='legacy_migration'").run();
  pool.localTextCache.saveConversationList("slot-1", { items: [], pinnedItems: [] });
  const ts = Date.now();
  const ins = db.prepare(`INSERT INTO user_conversations(slot_id,cid,user_id,created_at,updated_at,title,last_message_at,source)
                          VALUES ('slot-1',?,'era',?,?,?,?,'legacy_migration')`);
  const keep = [];
  for (let i = 0; i < 53; i++) {
    const cid = `legacy_${String(i).padStart(2, "0")}`;
    if (i < 5) keep.push(cid);
    ins.run(cid, ts + i, ts + i, `Legacy ${i}`, ts + i);
  }
  own("cid_platform_1", "era");
  own("cid_platform_2", "alice");

  const audit = await call("admin", "GET", "/api/admin/slots/slot-1/legacy-migration/audit");
  assert.equal(audit.status, 200, audit.text);
  assert.equal(audit.json.counts.legacy, 53);
  assert.ok(audit.json.counts.tombstones >= 1);
  assert.equal((await call("alice", "GET", "/api/admin/slots/slot-1/legacy-migration/audit")).status, 403);

  const dry = await call("admin", "POST", "/api/admin/slots/slot-1/legacy-migration/prune", { keepCids: keep });
  assert.equal(dry.status, 200, dry.text);
  assert.equal(dry.json.dryRun, true, "dry-run is the default");
  assert.equal(dry.json.counts.candidates, 48);
  assert.equal(dry.json.counts.deleted, 0);
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE source='legacy_migration'"), 53, "dry-run mutates nothing");

  const exec = await call("admin", "POST", "/api/admin/slots/slot-1/legacy-migration/prune",
    { dryRun: false, keepCids: keep });
  assert.equal(exec.status, 200, exec.text);
  assert.equal(exec.json.counts.deleted, 48);
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE source='legacy_migration'"), 5);
  assert.ok(pool.getConversationOwner("cid_platform_1", "slot-1"));
  assert.ok(pool.getConversationOwner("cid_platform_2", "slot-1"));
  const prunedTomb = tombstone("slot-1", "legacy_10");
  assert.ok(prunedTomb);
  assert.equal(prunedTomb.reason, "legacy_cleanup");
  assert.equal(prunedTomb.upstream_delete_status, "skipped");

  // Pruned chats never come back via sync list, migration, or crawl.
  upstreamItems = [{ cid: "legacy_10", title: "Legacy 10" }, ...keep.map((cid) => ({ cid, title: cid }))];
  const quarantined = migration.runLegacyOwnershipMigration(db, { force: true });
  assert.equal(quarantined.quarantinedCount, 5, "remaining unproven legacy rows quarantined to unassigned");
  for (const cid of keep) assert.equal(pool.getConversationOwner(cid, "slot-1"), null);
  await migration.crawlAndMigrateUpstreamUnowned(db, "slot-1", "era",
    async () => ({ items: upstreamItems, hasMore: false }), { force: true });
  assert.equal(pool.getConversationOwner("legacy_10", "slot-1"), null);
  const eraList = await call("era", "GET", "/api/gemini/conversations?force=1&limit=100");
  assert.ok(!eraList.json.items.some((i) => i.cid === "legacy_10"));
  upstreamItems = [];

  // pruneMissingUpstream dry-run against an explicit upstream set (reseed legacy rows).
  for (const cid of keep) ins.run(cid, ts, ts, cid, ts);
  const missing = await call("admin", "POST", "/api/admin/slots/slot-1/legacy-migration/prune",
    { pruneMissingUpstream: true, upstreamCids: keep.slice(0, 3) });
  assert.equal(missing.status, 200, missing.text);
  assert.deepEqual(missing.json.candidateCids.sort(), keep.slice(3).sort());
  assert.equal(missing.json.counts.deleted, 0);
});

test("slot-conversations durable tombstone guards + runtime purge", async () => {
  const runtime = {
    slotId: "slot-1",
    convCache: new Map([["cid_gone", { cid: "cid_gone" }]]),
    isUserAuthorized: () => true,
    isDeletedCid: (cid) => cid === "cid_gone",
    isLoginLocked: () => false,
    isTempSession: () => false,
  };
  assert.equal(slotConv.isDeletedCid(runtime, { deletedCids: new Set() }, "cid_gone"), true,
    "durable tombstone wins even with empty RAM set (post-restart)");
  assert.equal(slotConv.isDeletedCid(runtime, { deletedCids: new Set() }, "cid_alive"), false);
  await assert.rejects(
    slotConv.getConversation(runtime, { userId: "alice", cid: "cid_gone" }),
    (err) => err.status === 404
  );
  await assert.rejects(
    slotConv.refreshMediaTokens(runtime, { userId: "alice", cid: "cid_gone" }),
    (err) => err.status === 404
  );
  assert.equal(slotConv.purgeConversationRuntimeState(runtime, "cid_gone"), true);
  assert.equal(runtime.convCache.has("cid_gone"), false);
});

test("soft-deleted rows backfill into tombstones; reconcile purges residuals", () => {
  const ts = Date.now();
  db.prepare(`INSERT OR REPLACE INTO user_conversations(slot_id,cid,user_id,created_at,updated_at,deleted_at,source)
              VALUES ('slot-1','cid_soft','alice',?,?,?,'platform')`).run(ts, ts, ts);
  ensureIsolationSchema(db);
  assert.ok(tombstone("slot-1", "cid_soft"));
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE cid='cid_soft'"), 0);

  // Residual rows planted after tombstoning are swept by reconcile.
  db.prepare(`INSERT OR REPLACE INTO user_conversations(slot_id,cid,user_id,created_at,updated_at,source)
              VALUES ('slot-1','cid_soft','era',?,?,'legacy_migration')`).run(ts, ts);
  db.prepare(`INSERT OR REPLACE INTO cached_conversation_texts(slot_id,cid,user_id,title,turns_json,task_meta_json,has_media,synced_at,updated_at)
              VALUES ('slot-1','cid_soft','era','x','[]','{}',0,?,?)`).run(ts, ts);
  const counts = migration.reconcileTombstonedState(db);
  assert.ok(counts.userConversations >= 1);
  assert.ok(counts.cachedTexts >= 1);
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE cid='cid_soft'"), 0);
});

// ================= Ghost-history regressions (Neon plan phases 1/2/3/5) =================

test("ghost: c_-prefixed soft-delete + legacy c_ tombstone never list or open; reconcile normalizes", async () => {
  const ts = Date.now();
  // Soft-deleted c_-prefixed ownership row -> normalized tombstone.
  db.prepare(`INSERT OR REPLACE INTO user_conversations(slot_id,cid,user_id,created_at,updated_at,deleted_at,source)
              VALUES ('slot-1','c_cid_cp','alice',?,?,?,'platform')`).run(ts, ts, ts);
  ensureIsolationSchema(db);
  assert.ok(tombstone("slot-1", "cid_cp"), "tombstone stored normalized");
  assert.equal(tombstone("slot-1", "c_cid_cp"), undefined);
  // Residual traces planted after the fact.
  db.prepare(`INSERT OR REPLACE INTO user_conversations(slot_id,cid,user_id,created_at,updated_at,source,local_conv_id)
              VALUES ('slot-1','cid_cp','alice',?,?,'platform','cid_cp')`).run(ts, ts);
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_cp_other", ownerUserId: "alice", title: "x",
    activeSlotId: "slot-1", upstreamConvId: "cid_cp_other",
  });
  // Legacy c_-prefixed tombstone on ANOTHER slot + ownership/logical on slot-1.
  db.prepare(`INSERT OR REPLACE INTO deleted_conversations(slot_id,cid,owner_user_id,deleted_by_user_id,deleted_at,reason,upstream_delete_status)
              VALUES ('slot-2','c_cid_legacy_tomb','alice','alice',?,'user_delete','skipped')`).run(ts);
  db.prepare(`INSERT OR REPLACE INTO user_conversations(slot_id,cid,user_id,created_at,updated_at,source,local_conv_id)
              VALUES ('slot-1','cid_legacy_tomb','alice',?,?,'platform','cid_legacy_tomb')`).run(ts, ts);
  db.prepare(`INSERT OR REPLACE INTO logical_conversations(local_conv_id,owner_user_id,title,active_slot_id,upstream_conv_id,migration_gen,created_at,updated_at)
              VALUES ('cid_legacy_tomb','alice','Ghost','slot-1','cid_legacy_tomb',0,?,?)`).run(ts, ts);

  db.prepare(`INSERT OR REPLACE INTO shared_internal_conversations(slot_id,cid,owner_user_id,created_at,share_token)
              VALUES ('slot-1','c_cid_share_norm','alice',?,'tok-share-norm')`).run(ts);
  upstreamItems = [{ cid: "cid_cp", title: "CP" }, { cid: "cid_legacy_tomb", title: "Ghost" }];
  const list = await call("alice", "GET", "/api/gemini/conversations?force=1&limit=100");
  const cids = [...list.json.items, ...(list.json.pinnedItems || [])].map((i) => i.cid);
  assert.ok(!cids.includes("cid_cp"), "c_ soft-deleted ghost hidden");
  assert.ok(!cids.includes("cid_legacy_tomb"), "cross-slot c_ tombstone ghost hidden");
  assert.ok(!(list.json.ownedCids || []).includes("cid_legacy_tomb"));
  assert.equal((await call("alice", "GET", "/api/gemini/conversations/cid_cp")).status, 404);
  assert.equal((await call("alice", "GET", "/api/gemini/conversations/c_cid_cp")).status, 404);
  assert.equal((await call("alice", "GET", "/api/gemini/conversations/cid_legacy_tomb")).status, 404);
  assert.equal((await call("admin", "GET", "/api/gemini/conversations/cid_legacy_tomb")).status, 404);
  upstreamItems = [];

  const counts = migration.reconcileTombstonedState(db);
  assert.ok(counts.normalized >= 1, "reconcile normalizes c_ rows");
  assert.ok(tombstone("slot-2", "cid_legacy_tomb"), "legacy tombstone normalized in place");
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE cid IN ('cid_cp','cid_legacy_tomb')"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id='cid_legacy_tomb'"), 0);
  const shareRow = db.prepare("SELECT cid, share_token FROM shared_internal_conversations WHERE share_token='tok-share-norm'").get();
  assert.equal(shareRow?.cid, "cid_share_norm", "share row normalized in place, token preserved");
});

test("ghost: orphan same-slot logical row is not listed; owned/migrated logical rows are", async () => {
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_orphan", ownerUserId: "alice", title: "Orphan",
    activeSlotId: "slot-1", upstreamConvId: "cid_orphan_up",
  });
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_mig_pending", ownerUserId: "alice", title: "Pending migration",
    activeSlotId: "slot-2", upstreamConvId: "cid_mig_pending_up",
  });
  let list = await call("alice", "GET", "/api/gemini/conversations?limit=100");
  let cids = [...list.json.items, ...(list.json.pinnedItems || [])].map((i) => i.cid);
  assert.ok(!cids.includes("cid_orphan"), "orphan logical (gen0, no ownership/turns) hidden");
  assert.ok(cids.includes("cid_mig_pending"), "cross-slot pending-migration logical still listed");

  // Once ownership exists, the same logical row lists (clickable).
  pool.registerConversationOwner("cid_orphan_up", {
    slotId: "slot-1", userId: "alice", title: "Orphan", localConvId: "cid_orphan",
  });
  list = await call("alice", "GET", "/api/gemini/conversations?limit=100");
  cids = [...list.json.items, ...(list.json.pinnedItems || [])].map((i) => i.cid);
  assert.ok(cids.includes("cid_orphan"), "owned logical listed under local id");

  assert.equal((await call("alice", "DELETE", "/api/gemini/conversations/cid_orphan")).status, 200);
  assert.equal((await call("alice", "DELETE", "/api/gemini/conversations/cid_mig_pending")).status, 200);
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id IN ('cid_orphan','cid_mig_pending')"), 0);
});

test("ghost: admin force list never returns stale cached unassigned entries", async () => {
  pool.localTextCache.saveConversationList("slot-1", {
    items: [
      { cid: "cid_stale_cache", title: "Stale ghost" },
      { cid: "cid_fresh_unassigned", title: "Fresh unassigned" },
    ],
    pinnedItems: [],
  });
  upstreamItems = [{ cid: "cid_fresh_unassigned", title: "Fresh unassigned" }];
  const list = await call("admin", "GET", "/api/gemini/conversations?force=1&limit=100");
  const cids = [...list.json.items, ...(list.json.pinnedItems || [])].map((i) => i.cid);
  assert.ok(cids.includes("cid_fresh_unassigned"), "fresh upstream unassigned visible to admin");
  assert.ok(!cids.includes("cid_stale_cache"), "stale cached-list ghost not returned on force");
  upstreamItems = [];
});

test("ghost: upstream 404 on open self-heals (tombstone+purge); 403 does not", async () => {
  own("cid_gone404", "alice", "Gone");
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_gone404", ownerUserId: "alice", title: "Gone",
    activeSlotId: "slot-1", upstreamConvId: "cid_gone404",
  });
  migrationManager.appendCleanTurn("cid_gone404", { role: "user", markdown: "hi", sourceSlotId: "slot-1", sourceUpstreamCid: "cid_gone404" });
  pool.localTextCache.saveConversationText("slot-1", "cid_gone404", {
    userId: "alice", title: "Gone", turns: [{ role: "model", markdown: "hi" }],
  });
  upstreamGetErrors.set("cid_gone404",
    Object.assign(new Error("not found"), { status: 404, code: "NOT_FOUND" }));
  const got = await call("alice", "GET", "/api/gemini/conversations/cid_gone404?force=1");
  assert.equal(got.status, 404, got.text);
  const tomb = tombstone("slot-1", "cid_gone404");
  assert.ok(tomb, "self-heal tombstone written");
  assert.equal(tomb.reason, "upstream_not_found");
  assert.equal(tomb.upstream_delete_status, "not_found");
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE cid='cid_gone404'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id='cid_gone404'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM cached_conversation_texts WHERE cid='cid_gone404'"), 0);
  const list = await call("alice", "GET", "/api/gemini/conversations?limit=100");
  assert.ok(![...list.json.items, ...(list.json.pinnedItems || [])].some((i) => i.cid === "cid_gone404"));
  upstreamGetErrors.delete("cid_gone404");

  // Auth failure must never delete a live chat.
  own("cid_auth403", "alice", "Alive");
  upstreamGetErrors.set("cid_auth403",
    Object.assign(new Error("forbidden"), { status: 403, code: "FORBIDDEN" }));
  const got403 = await call("alice", "GET", "/api/gemini/conversations/cid_auth403?force=1");
  assert.equal(got403.status, 403, got403.text);
  assert.equal(tombstone("slot-1", "cid_auth403"), undefined, "403 must not tombstone");
  assert.ok(pool.getConversationOwner("cid_auth403", "slot-1"), "ownership intact after 403");
  upstreamGetErrors.delete("cid_auth403");
  assert.equal((await call("alice", "DELETE", "/api/gemini/conversations/cid_auth403")).status, 200);
});

test("ghost: cross-slot delete authorization happens before any tombstone", async () => {
  const ts = Date.now();
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_cross2", ownerUserId: "alice", title: "Cross",
    activeSlotId: "slot-2", upstreamConvId: "cid_cross2_up",
  });
  // Ownership hop owned by bob: alice must 403 with zero partial tombstones.
  db.prepare(`INSERT OR REPLACE INTO user_conversations(slot_id,cid,user_id,created_at,updated_at,local_conv_id,source)
              VALUES ('slot-2','cid_cross2_up','bob',?,?,'cid_cross2','platform')`).run(ts, ts);
  const del = await call("alice", "DELETE", "/api/gemini/conversations/cid_cross2");
  assert.equal(del.status, 403, del.text);
  assert.equal(tombstone("slot-1", "cid_cross2"), undefined, "no partial tombstone on request slot");
  assert.equal(tombstone("slot-2", "cid_cross2_up"), undefined, "no partial tombstone on active slot");
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id='cid_cross2'"), 1,
    "logical row intact after refused delete");
  db.prepare("DELETE FROM user_conversations WHERE cid='cid_cross2_up'").run();
  migrationManager.deleteLogicalConversation("cid_cross2", "alice", { isAdmin: true });
});

test("ghost: targets discovered without logical row; admin delete purges every hop", async () => {
  const ts = Date.now();
  db.prepare(`INSERT OR REPLACE INTO user_conversations(slot_id,cid,user_id,created_at,updated_at,local_conv_id,source)
              VALUES ('slot-2','cid_no_logical_up','alice',?,?,'cid_no_logical','platform')`).run(ts, ts);
  db.prepare(`INSERT INTO slot_migration_history(local_conv_id,migration_gen,from_slot_id,from_upstream_cid,to_slot_id,to_upstream_cid,created_at)
              VALUES ('cid_no_logical',1,'slot-1','cid_no_logical','slot-2','cid_no_logical_up',?)`).run(ts);
  const targets = migrationManager.getAllUpstreamTargetsForLogicalConv("cid_no_logical", { slotId: "slot-1" });
  assert.ok(targets.some((t) => t.slotId === "slot-1" && t.cid === "cid_no_logical"));
  assert.ok(targets.some((t) => t.slotId === "slot-2" && t.cid === "cid_no_logical_up"),
    "history/ownership hops found even with no logical row");
  const del = await call("admin", "DELETE", "/api/gemini/conversations/cid_no_logical");
  assert.equal(del.status, 200, del.text);
  assert.ok(tombstone("slot-1", "cid_no_logical"));
  assert.ok(tombstone("slot-2", "cid_no_logical_up"));
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE local_conv_id='cid_no_logical'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM slot_migration_history WHERE local_conv_id='cid_no_logical'"), 0);
});

test("ghost: migration commit race — delete during migration send never commits", async () => {
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_mig_race", ownerUserId: "alice", title: "Race",
    activeSlotId: "slot-2", upstreamConvId: "cid_mig_race_old",
  });
  migrationManager.appendCleanTurn("cid_mig_race", { role: "user", markdown: "hi", sourceSlotId: "slot-2", sourceUpstreamCid: "cid_mig_race_old" });
  await assert.rejects(
    migrationManager.executeLazyMigrationOrSend({
      localConvId: "cid_mig_race", ownerUserId: "alice", targetSlotId: "slot-1",
      latestUserMessage: "again",
      sendOnSlotFn: async () => {
        pool.markConversationDeleted("slot-2", "cid_mig_race_old", {
          ownerUserId: "alice", deletedByUserId: "alice", localConvId: "cid_mig_race",
        });
        return { upstreamConvId: "cid_mig_race_new", assistantMarkdown: "ok" };
      },
    }),
    (err) => err.status === 404
  );
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id='cid_mig_race'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM slot_migration_history WHERE local_conv_id='cid_mig_race'"), 0,
    "no commit/rollback history row resurrects the deleted chat");
});

test("ghost: redirect-to-home classification distinguishes missing from busy", () => {
  const bare = "https://gemini.google.com/app";
  assert.equal(slotConv.classifyPageCidMismatch({
    cid: "cid_x", landedCid: "", href: bare, rawTurnCount: 0, sidebarLinkCount: 5,
  }), "not_found");
  assert.equal(slotConv.classifyPageCidMismatch({
    cid: "cid_x", landedCid: "", href: bare, rawTurnCount: 0, notFoundText: true,
  }), "not_found");
  assert.equal(slotConv.classifyPageCidMismatch({
    cid: "cid_x", landedCid: "cid_other", href: "https://gemini.google.com/app/cid_other",
    rawTurnCount: 0, sidebarLinkCount: 5,
  }), "busy", "different chat tab is transient");
  assert.equal(slotConv.classifyPageCidMismatch({
    cid: "cid_x", landedCid: "", href: bare, rawTurnCount: 0, sidebarHasCid: true, sidebarLinkCount: 5,
  }), "busy", "cid still in sidebar: not confirmed missing");
  assert.equal(slotConv.classifyPageCidMismatch({
    cid: "cid_x", landedCid: "", href: bare, rawTurnCount: 0,
  }), "busy", "insufficient evidence never self-heals");
  assert.equal(slotConv.classifyPageCidMismatch({
    cid: "cid_x", landedCid: "cid_x", href: "https://gemini.google.com/app/cid_x", rawTurnCount: 2,
  }), "ok");
});

test("ghost: stopped never-completed placeholder leaves cached list too", () => {
  pool.localTextCache.saveConversationList("slot-1", {
    items: [{ cid: "cid_stop_ghost", title: "Stopped" }, { cid: "cid_stop_keep", title: "Keep" }],
    pinnedItems: [],
  });
  pool.localTextCache.saveConversationText("slot-1", "cid_stop_ghost", {
    userId: "alice", title: "Stopped", turns: [{ role: "user", markdown: "hi" }],
  });
  pool.localTextCache.markConversationStopped("slot-1", "cid_stop_ghost");
  const list = pool.localTextCache.getConversationList("slot-1");
  assert.ok(!list.items.some((i) => i.cid === "cid_stop_ghost"), "ghost removed from cached list");
  assert.ok(list.items.some((i) => i.cid === "cid_stop_keep"));
  assert.equal(count("SELECT COUNT(*) c FROM cached_conversation_texts WHERE cid='cid_stop_ghost'"), 0);
});

test("ghost: reconcile purges orphan logical rows (owner current slot, gen0, no ownership/turns)", () => {
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_recon_orphan", ownerUserId: "alice", title: "Orphan",
    activeSlotId: "slot-1", upstreamConvId: "cid_recon_orphan_up",
  });
  const counts = migration.reconcileTombstonedState(db);
  assert.ok(counts.orphanLogical >= 1);
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id='cid_recon_orphan'"), 0);
});

test("ghost: admin purge-ghosts dry-run, incomplete refusal, executed purge (all sources)", async () => {
  own("cid_ghost_platform", "alice", "Ghost platform");
  migrationManager.ensureLogicalConversation({
    localConvId: "cid_ghost_orphan", ownerUserId: "alice", title: "Ghost orphan",
    activeSlotId: "slot-1", upstreamConvId: "cid_ghost_orphan_up",
  });
  pool.localTextCache.saveConversationList("slot-1", {
    items: [{ cid: "cid_ghost_cached", title: "Ghost cached" }],
    pinnedItems: [],
  });
  // Complete upstream set = every current ownership cid except the ghost,
  // so executed purge touches only planted ghosts.
  const keepUpstream = db.prepare(
    "SELECT cid FROM user_conversations WHERE slot_id='slot-1' AND cid <> 'cid_ghost_platform'"
  ).all().map((r) => r.cid);

  const refused = await call("admin", "POST", "/api/admin/slots/slot-1/conversations/purge-ghosts", {
    dryRun: false, pruneMissingUpstream: true,
    upstreamCids: keepUpstream, upstreamComplete: false,
  });
  assert.equal(refused.status, 400, refused.text);
  assert.ok(pool.getConversationOwner("cid_ghost_platform", "slot-1"), "incomplete list deletes nothing");

  const audit = await call("admin", "GET", "/api/admin/slots/slot-1/conversations/ghost-audit");
  assert.equal(audit.status, 200, audit.text);
  assert.ok(audit.json.orphanLogical.some((o) => o.localConvId === "cid_ghost_orphan"));

  const dry = await call("admin", "POST", "/api/admin/slots/slot-1/conversations/purge-ghosts", {
    pruneMissingUpstream: true, upstreamCids: keepUpstream, upstreamComplete: true,
  });
  assert.equal(dry.status, 200, dry.text);
  assert.equal(dry.json.dryRun, true, "dry-run is the default");
  for (const cid of ["cid_ghost_platform", "cid_ghost_cached", "cid_ghost_orphan"]) {
    assert.ok(dry.json.candidateCids.includes(cid), `candidate ${cid}`);
  }
  assert.equal(dry.json.counts.deleted, 0);
  assert.ok(pool.getConversationOwner("cid_ghost_platform", "slot-1"), "dry-run mutates nothing");

  const exec = await call("admin", "POST", "/api/admin/slots/slot-1/conversations/purge-ghosts", {
    dryRun: false, pruneMissingUpstream: true,
    upstreamCids: keepUpstream, upstreamComplete: true,
  });
  assert.equal(exec.status, 200, exec.text);
  assert.ok(exec.json.deletedCids.includes("cid_ghost_platform"));
  assert.equal(count("SELECT COUNT(*) c FROM user_conversations WHERE cid='cid_ghost_platform'"), 0);
  assert.equal(count("SELECT COUNT(*) c FROM logical_conversations WHERE local_conv_id='cid_ghost_orphan'"), 0);
  assert.ok(tombstone("slot-1", "cid_ghost_platform"));
  assert.ok(tombstone("slot-1", "cid_ghost_cached"));
  const cached = pool.localTextCache.getConversationList("slot-1");
  assert.ok(!cached.items.some((i) => i.cid === "cid_ghost_cached"));
  const list = await call("alice", "GET", "/api/gemini/conversations?limit=100");
  assert.ok(![...list.json.items, ...(list.json.pinnedItems || [])]
    .some((i) => ["cid_ghost_platform", "cid_ghost_orphan"].includes(i.cid)));
});
