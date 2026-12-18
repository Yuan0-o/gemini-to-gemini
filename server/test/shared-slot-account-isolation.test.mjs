import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, "../../.isolation-test-data");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(ROOT, "data"), { recursive: true });
process.env.DATA_DIR = path.join(ROOT, "data");
process.env.LEGACY_OWNER_USERNAME = "ERA";
process.env.ADMIN_INIT_USER = "rootadmin";
process.env.ADMIN_INIT_PASSWORD = "test-password-123";

const express = (await import("express")).default;
const { db, setConfig } = await import("../src/db.mjs");
const { createSlotPool, matchRecentGoogleMediaForBlob } = await import("../src/slot-pool.mjs");
const { createWorkspaceRouter, filterStudioGalleryItems } = await import("../src/workspace-routes.mjs");
const { createUploadStreamRelay } = await import("../src/upload-stream-relay.mjs");
const migration = await import("../src/conversation-ownership-migration.mjs");
const { createLocalTextCacheStore } = await import("../src/local-text-cache.mjs");
const { stopGeneration } = await import("../src/slot-chat-actions.mjs");

test.after(() => {
  try { db.close(); } catch {}
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const NOW = new Date().toISOString();
function seed() {
  setConfig("relay_secret", "a".repeat(64));
  for (const t of ["user_media_assets", "shared_internal_conversations", "user_conversations",
                   "cached_conversation_texts", "cached_conversation_lists", "logical_conversations",
                   "system_config", "web_sessions", "users", "gemini_slots"]) {
    try { db.prepare(`DELETE FROM ${t}`).run(); } catch {}
  }
  setConfig("relay_secret", "a".repeat(64));
  const profile = path.join(ROOT, "data", "slots", "slot-1", "profile");
  fs.mkdirSync(profile, { recursive: true });
  db.prepare("INSERT INTO gemini_slots(id,name,description,enabled,proxy_override,profile_dir,created_at,updated_at) VALUES ('slot-1','Shared','',1,'',?,?,?)")
    .run(profile, NOW, NOW);
  const addUser = db.prepare("INSERT INTO users(id,username,password_hash,role,enabled,slot_id,created_at,updated_at) VALUES (?,?, 'x:y', ?,1,'slot-1',?,?)");
  addUser.run("era", "ERA", "user", NOW, NOW);
  addUser.run("alice", "alice", "user", NOW, NOW);
  addUser.run("bob", "bob", "user", NOW, NOW);
  addUser.run("newbie", "newbie", "user", NOW, NOW);
  addUser.run("admin", "rootadmin", "admin", NOW, NOW);
}
seed();

const pool = createSlotPool({
  db, cacheBaseDir: ROOT, localTextCache: true, autoStartLocalSync: false,
  launchContextFn: async () => { throw new Error("no browser in tests"); },
  reclaimProfileLockFn: async () => ({ killed: [] }),
});
const uploadRelay = createUploadStreamRelay({ getSlotContext: (sid) => pool.getSlotContext(sid) });

let studioItems = [];
const app = express();
app.use(createWorkspaceRouter({
  db, slotPool: pool, uploadStreamRelay: uploadRelay, mediaStreamRelay: false,
  requireAuth: (req, _res, next) => {
    const id = String(req.headers["x-test-user"] || "alice");
    const row = db.prepare("SELECT id, username, role, slot_id FROM users WHERE id = ?").get(id);
    req.user = { id, username: row?.username || id, role: row?.role || "user", slotId: row?.slot_id || "slot-1" };
    next();
  },
  conversationsMod: {
    listConversations: async () => ({ items: studioItems.map((i) => ({ cid: i.cid, title: i.title || "Upstream" })), pinnedItems: [], hasMore: false, nextCursor: null }),
    getConversation: async (_rt, { cid }) => ({ cid, title: "Chat " + cid, turns: [{ role: "model", markdown: "hi", media: [] }] }),
    renameConversation: async (_rt, { cid, title }) => ({ cid, title }),
    pinConversation: async (_rt, { cid, pinned }) => ({ cid, pinned }),
    deleteConversation: async (_rt, { cid }) => ({ cid, deleted: true }),
    refreshMediaTokens: async (_rt, { cid }) => ({ cid, items: [], refreshed: {}, missingIds: [] }),
  },
  chatActionsMod: {
    createShareLink: async (_rt, { cid }) => ({ cid, mode: "internal_link", url: "https://x/#/chat/" + cid }),
    streamChatMessage: async (_rt, params, emit) => {
      const turn = { markdown: "ok", media: [] };
      emit("done", { cid: params.cid || "cid_new", turn });
      return { cid: params.cid || "cid_new", turn };
    },
  },
  workspaceFeaturesMod: {
    getImagesStudio: async () => ({ items: studioItems, total: studioItems.length, templates: [] }),
    generateStudioImage: async () => ({ cid: "cid_img", turn: { markdown: "", media: [] } }),
    listSavedInfo: async () => ({ items: [{ id: "s1", text: "secret" }] }),
    createSavedInfo: async () => ({ ok: true }),
    listGems: async () => ({ items: [] }),
    createGem: async () => ({ ok: true }),
    listExtensions: async () => ({ items: [] }),
    toggleExtension: async () => ({ ok: true }),
    getDailyBrief: async () => ({ brief: "x" }),
    refreshDailyBrief: async () => ({ brief: "y" }),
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
const own = (cid, userId, title = "", ts = Date.now()) =>
  pool.registerConversationOwner(cid, { slotId: "slot-1", userId, title, lastMessageAt: ts });

test("cross-account denied list/get/patch/pin/delete/search; pagination immunity", async () => {
  for (let i = 0; i < 60; i++) own(`cid_a_${i}`, "alice", `Alice chat ${i}`, 100000 + i);
  for (let i = 0; i < 5; i++) own(`cid_b_${i}`, "bob", `Bob needle ${i}`, 1000 + i);

  const bobList = await call("bob", "GET", "/api/gemini/conversations?limit=20");
  assert.equal(bobList.status, 200);
  const bobCids = [...bobList.json.items, ...(bobList.json.pinnedItems || [])].map((i) => i.cid);
  assert.equal(bobCids.length, 5, "bob page 1 has all 5 despite alice's 60");
  assert.ok(bobCids.every((c) => c.startsWith("cid_b_")));

  const search = await call("bob", "GET", "/api/gemini/conversations?q=Alice");
  assert.equal(search.json.items.length + (search.json.pinnedItems || []).length, 0);
  const searchOwn = await call("bob", "GET", "/api/gemini/conversations?q=needle");
  assert.equal(searchOwn.json.items.length, 5);

  for (const [method, p, body] of [
    ["GET", "/api/gemini/conversations/cid_a_1"],
    ["PATCH", "/api/gemini/conversations/cid_a_1", { title: "steal" }],
    ["POST", "/api/gemini/conversations/cid_a_1/pin", { pinned: true }],
    ["DELETE", "/api/gemini/conversations/cid_a_1"],
    ["POST", "/api/gemini/media/refresh", { cid: "cid_a_1", mediaIds: ["m1"] }],
    ["POST", "/api/gemini/chat/stream", { cid: "cid_a_1", prompt: "inject" }],
    ["GET", "/api/gemini/conversations/unowned_xyz"],
  ]) {
    const r = await call("bob", method, p, body);
    assert.equal(r.status, 403, `${method} ${p} -> ${r.status} ${r.text.slice(0, 120)}`);
  }
  assert.equal(pool.getConversationOwner("cid_a_1", "slot-1").userId, "alice");
});

test("admin sees all with owner labels, scope/owner filter, no ownership steal", async () => {
  const all = await call("admin", "GET", "/api/gemini/conversations?limit=100");
  const items = [...all.json.items, ...(all.json.pinnedItems || [])];
  assert.ok(items.length >= 65);
  assert.ok(items.find((i) => i.cid === "cid_a_1")?.ownerUsername === "alice");
  const mine = await call("admin", "GET", "/api/gemini/conversations?scope=mine");
  assert.equal(mine.json.items.length, 0);
  const onlyBob = await call("admin", "GET", "/api/gemini/conversations?ownerUserId=bob&limit=100");
  assert.ok(onlyBob.json.items.every((i) => i.ownerUserId === "bob"));
  assert.equal(onlyBob.json.items.length, 5);

  const opened = await call("admin", "GET", "/api/gemini/conversations/cid_a_1?force=1");
  assert.equal(opened.status, 200, opened.text.slice(0, 200));
  assert.equal(pool.getConversationOwner("cid_a_1", "slot-1").userId, "alice", "admin read must not steal");
  const cacheRow = db.prepare("SELECT user_id FROM cached_conversation_texts WHERE slot_id='slot-1' AND cid='cid_a_1'").get();
  if (cacheRow) assert.equal(cacheRow.user_id, "alice");
  assert.equal(pool.isUserAuthorizedForSlot("admin", "slot-1", "cid_a_1", { userRole: "admin" }), true);
  assert.equal(pool.isUserAuthorizedForSlot("bob", "slot-1", "cid_a_1", { userRole: "user" }), false);
});

test("ERA sees only own chats: legacy cache/crawl never assigns saga history to ERA", async () => {
  db.prepare("INSERT OR IGNORE INTO users(id,username,password_hash,role,enabled,slot_id,created_at,updated_at) VALUES ('aaa','AAA','x:y','user',1,'slot-1',?,?)")
    .run(NOW, NOW);
  own("cid_era_own", "era", "ERA own chat");
  own("cid_aaa_1", "aaa", "AAA chat");
  // Cached unowned saga history + one already bob's.
  pool.localTextCache.saveConversationList("slot-1", {
    items: [{ cid: "legacy_1", title: "Old 1" }, { cid: "legacy_2", title: "Old 2" }, { cid: "cid_b_0", title: "Bob" }],
    pinnedItems: [{ cid: "legacy_pin", title: "Old pin", pinned: true }],
  });
  db.prepare(`INSERT OR REPLACE INTO cached_conversation_texts(slot_id,cid,user_id,title,turns_json,task_meta_json,has_media,synced_at,updated_at)
              VALUES ('slot-1','legacy_3','','Old 3','[]','{}',0,1,1)`).run();
  const first = migration.runLegacyOwnershipMigration(db);
  assert.equal(first.migratedCount, 0, "migration assigns nothing");
  for (const cid of ["legacy_1", "legacy_2", "legacy_3", "legacy_pin"]) {
    assert.equal(pool.getConversationOwner(cid, "slot-1"), null, `${cid} stays unassigned`);
  }
  assert.equal(pool.getConversationOwner("cid_b_0", "slot-1").userId, "bob");
  const second = migration.runLegacyOwnershipMigration(db, { force: true });
  assert.equal(second.migratedCount, 0, "force still assigns nothing");

  // Upstream list contains all saga history; ERA/AAA must only see their own.
  studioItems = ["legacy_1", "legacy_2", "legacy_3", "legacy_pin", "cid_era_own", "cid_aaa_1", "cid_b_0"]
    .map((cid) => ({ cid, title: "Up " + cid }));
  const eraList = await call("era", "GET", "/api/gemini/conversations?limit=100");
  const eraCids = [...eraList.json.items, ...(eraList.json.pinnedItems || [])].map((i) => i.cid);
  assert.deepEqual(eraCids, ["cid_era_own"], `ERA list must exclude legacy saga chats: ${eraCids}`);
  const aaaList = await call("aaa", "GET", "/api/gemini/conversations?limit=100");
  assert.deepEqual(aaaList.json.items.map((i) => i.cid), ["cid_aaa_1"], "AAA/ERA isolation");
  assert.equal((await call("era", "GET", "/api/gemini/conversations/legacy_1")).status, 403);
  assert.equal((await call("era", "GET", "/api/gemini/conversations/cid_aaa_1")).status, 403);
  assert.equal((await call("aaa", "GET", "/api/gemini/conversations/cid_era_own")).status, 403);

  // Admin sees unassigned chats labelled as such, and can open them.
  const adminList = await call("admin", "GET", "/api/gemini/conversations?limit=200");
  const adminItems = [...adminList.json.items, ...(adminList.json.pinnedItems || [])];
  const unassigned = adminItems.filter((i) => i.unassigned);
  assert.ok(unassigned.some((i) => i.cid === "legacy_1" && i.ownerUserId === ""), "admin sees unassigned");
  assert.equal(adminItems.find((i) => i.cid === "cid_era_own")?.ownerUsername, "ERA");
  assert.equal((await call("admin", "GET", "/api/gemini/conversations/legacy_1")).status, 200);
  assert.equal(pool.getConversationOwner("legacy_1", "slot-1"), null, "admin read must not assign");
  studioItems = [];

  // Crawl counts unassigned, assigns none; gated, and force assigns none either.
  const crawl1 = await migration.crawlAndMigrateUpstreamUnowned(db, "slot-1", "era",
    async () => ({ items: [{ cid: "legacy_up_1", title: "Up" }, { cid: "cid_a_2", title: "Alice" }], hasMore: false }),
    { force: true });
  assert.equal(crawl1.migratedCount, 0);
  assert.ok(crawl1.unassignedCount >= 1);
  assert.equal(pool.getConversationOwner("legacy_up_1", "slot-1"), null);
  assert.equal(pool.getConversationOwner("cid_a_2", "slot-1").userId, "alice");
  const crawl2 = await migration.crawlAndMigrateUpstreamUnowned(db, "slot-1", "era",
    async () => ({ items: [{ cid: "legacy_up_2", title: "Later" }], hasMore: false }));
  assert.equal(crawl2.skipped, true);
  assert.equal(pool.getConversationOwner("legacy_up_2", "slot-1"), null);
});

test("quarantine: mis-assigned legacy ERA rows unassigned unless proven ERA platform activity", async () => {
  const ts = Date.now();
  const ins = db.prepare(`INSERT INTO user_conversations(slot_id,cid,user_id,created_at,updated_at,title,last_message_at,source)
                          VALUES ('slot-1',?,'era',?,?,?,?,'legacy_migration')`);
  ins.run("cid_q_unproven", ts, ts, "Saga old", ts);
  ins.run("cid_q_proven", ts, ts, "ERA sent this", ts);
  ins.run("cid_q_media", ts, ts, "ERA generated", ts);
  db.prepare(`INSERT OR REPLACE INTO cached_conversation_texts(slot_id,cid,user_id,title,turns_json,task_meta_json,has_media,synced_at,updated_at)
              VALUES ('slot-1','cid_q_unproven','era','Saga old','[]','{}',0,1,1)`).run();
  db.prepare(`INSERT INTO logical_conversations(local_conv_id,owner_user_id,title,active_slot_id,upstream_conv_id,created_at,updated_at)
              VALUES ('cid_q_unproven','era','Saga old','slot-1','cid_q_unproven',?,?)`).run(ts, ts);
  db.prepare(`INSERT INTO logical_conversations(local_conv_id,owner_user_id,title,active_slot_id,upstream_conv_id,created_at,updated_at)
              VALUES ('cid_q_proven','era','ERA sent this','slot-1','cid_q_proven',?,?)`).run(ts, ts);
  db.prepare(`INSERT INTO conversation_turns(local_conv_id,turn_index,role,markdown,created_at,updated_at)
              VALUES ('cid_q_proven',0,'user','hello from ERA',?,?)`).run(ts, ts);
  pool.recordMediaAssets("slot-1", "era", "cid_q_media",
    [{ mediaId: "mq1", kind: "image", _upstreamUrl: "https://lh3.googleusercontent.com/q.png", mimeType: "image/png" }]);
  // Hydrate RAM owner cache with the mis-assigned row first.
  assert.equal(pool.getConversationOwner("cid_q_unproven", "slot-1")?.userId, "era");

  const q = migration.quarantineLegacyMigratedConversations(db, { slotId: "slot-1" });
  assert.equal(q.quarantinedCount, 1);
  assert.equal(q.keptProvenCount, 2);
  assert.equal(pool.getConversationOwner("cid_q_unproven", "slot-1"), null, "RAM must not resurrect quarantined row");
  assert.ok(!pool.listUserConversationIds("era", "slot-1").includes("cid_q_unproven"));
  assert.equal(pool.getConversationOwner("cid_q_proven", "slot-1")?.userId, "era", "proven ERA chat kept");
  assert.equal(pool.getConversationOwner("cid_q_media", "slot-1")?.userId, "era", "ERA media chat kept");
  const src = db.prepare("SELECT source FROM user_conversations WHERE cid='cid_q_proven'").get();
  assert.equal(src.source, "platform", "proven row upgraded out of legacy_migration");
  const cacheRow = db.prepare("SELECT user_id FROM cached_conversation_texts WHERE cid='cid_q_unproven'").get();
  assert.equal(cacheRow.user_id, "", "cached text owner cleared");
  const audit = migration.auditLegacyMigratedConversations(db, "slot-1");
  assert.ok(audit.unassigned.some((i) => i.cid === "cid_q_unproven"), "admin audit shows unassigned");
  assert.equal((await call("era", "GET", "/api/gemini/conversations/cid_q_unproven")).status, 403);
  assert.equal((await call("admin", "GET", "/api/gemini/conversations/cid_q_unproven")).status, 200);
  // Idempotent.
  assert.equal(migration.quarantineLegacyMigratedConversations(db).quarantinedCount, 0);
});

test("images studio: 0-owned empty, strict filter, sourceCid check", async () => {
  studioItems = [
    { cid: "cid_a_1", streamUrl: "/api/gemini/media/fake", title: "alice img" },
    { cid: "", streamUrl: "/api/gemini/media/fake2", title: "no cid" },
  ];
  assert.deepEqual(filterStudioGalleryItems(studioItems, { ownedCids: new Set() }), []);
  const newbie = await call("newbie", "GET", "/api/gemini/nav/images");
  assert.equal(newbie.status, 200);
  assert.deepEqual(newbie.json.items, []);
  const bobImgs = await call("bob", "GET", "/api/gemini/nav/images");
  assert.deepEqual(bobImgs.json.items, [], "bob must not see alice/no-cid images");
  const aliceImgs = await call("alice", "GET", "/api/gemini/nav/images");
  assert.equal(aliceImgs.json.items.length, 1);
  assert.equal(aliceImgs.json.items[0].cid, "cid_a_1");

  // media assets recorded for alice only
  pool.recordMediaAssets("slot-1", "alice", "cid_a_1",
    [{ mediaId: "m1", kind: "image", _upstreamUrl: "https://lh3.googleusercontent.com/x.png", mimeType: "image/png" }]);
  assert.equal(pool.listMediaAssets("slot-1", { userId: "bob" }).length, 0);
  assert.equal(pool.listMediaAssets("slot-1", { userId: "alice" }).length, 1);

  const gen = await call("bob", "POST", "/api/gemini/images/generate", {
    prompt: "x", referenceImages: [{ sourceCid: "cid_a_1", mediaId: "m1", streamUrl: "/api/gemini/media/expired", mediaToken: "bad" }],
  });
  // sourceCid guard fires (403) before any refresh/generate for bob.
  // (Expired-token path is only reached for owned source cids.)
  assert.equal(gen.status, 403, gen.text.slice(0, 160));
  studioItems = [];
});

test("share token required and revocable", async () => {
  const share = await call("alice", "POST", "/api/gemini/conversations/cid_a_3/share", { mode: "internal_link" });
  assert.equal(share.status, 200, share.text.slice(0, 200));
  assert.ok(share.json.shareToken, "share token returned");
  const noToken = await call("bob", "GET", "/api/gemini/conversations/cid_a_3");
  assert.equal(noToken.status, 403);
  const withToken = await call("bob", "GET", `/api/gemini/conversations/cid_a_3?shareToken=${encodeURIComponent(share.json.shareToken)}`);
  assert.equal(withToken.status, 200, withToken.text.slice(0, 200));
  const write = await call("bob", "PATCH", `/api/gemini/conversations/cid_a_3?shareToken=${encodeURIComponent(share.json.shareToken)}`, { title: "x" });
  assert.equal(write.status, 403);
  const revoke = await call("alice", "DELETE", "/api/gemini/conversations/cid_a_3/share");
  assert.equal(revoke.status, 200);
  const after = await call("bob", "GET", `/api/gemini/conversations/cid_a_3?shareToken=${encodeURIComponent(share.json.shareToken)}`);
  assert.equal(after.status, 403);
});

test("upload collision namespaced + uploadPath replay denied", async () => {
  assert.equal(uploadRelay.storeStagedFile({ uploadId: "u1", userId: "alice", name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("alice") }), true);
  assert.equal(uploadRelay.storeStagedFile({ uploadId: "u1", userId: "bob", name: "b.txt", mimeType: "text/plain", buffer: Buffer.from("bob!!") }), true);
  assert.equal(uploadRelay.peekStagedFile("alice", "u1").name, "a.txt");
  assert.equal(uploadRelay.peekStagedFile("bob", "u1").name, "b.txt");
  assert.equal(uploadRelay.consumeStagedFile("alice", "u1").buffer.toString(), "alice");
  assert.equal(uploadRelay.peekStagedFile("bob", "u1").name, "b.txt", "bob staged file untouched");

  uploadRelay.registerUploadPath("alice", "/contrib_service/ttl_1d/alice-file", "slot-1");
  assert.equal(uploadRelay.assertUploadPathOwner("alice", "/contrib_service/ttl_1d/alice-file"), true);
  assert.equal(uploadRelay.assertUploadPathOwner("bob", "/contrib_service/ttl_1d/alice-file"), false);
  const replay = await call("bob", "POST", "/api/gemini/chat/stream", {
    prompt: "use this", uploads: [{ uploadId: "zz", uploadPath: "/contrib_service/ttl_1d/alice-file", name: "x.txt" }],
  });
  assert.equal(replay.status, 403, replay.text.slice(0, 200));
});

test("shared-slot surfaces + status masking", async () => {
  for (const [method, p, body] of [
    ["GET", "/api/gemini/saved-info"], ["POST", "/api/gemini/saved-info", { text: "x" }],
    ["POST", "/api/gemini/gems", { name: "g" }], ["PATCH", "/api/gemini/extensions/e1", { enabled: true }],
    ["POST", "/api/gemini/daily-brief/refresh", {}],
  ]) {
    const r = await call("alice", method, p, body);
    assert.equal(r.status, 403, `${method} ${p} -> ${r.status}`);
    assert.equal(r.json.code, "SHARED_SLOT_ADMIN_ONLY");
  }
  const adminSaved = await call("admin", "GET", "/api/gemini/saved-info");
  assert.equal(adminSaved.status, 200);
  const gemsRead = await call("alice", "GET", "/api/gemini/gems");
  assert.equal(gemsRead.status, 200, "read-only gems still usable");

  pool.getSlotStatus = async () => ({
    ready: true, googleAccount: "shared@gmail.com", googleDisplayName: "Shared",
    googleAvatarUpstreamUrl: "https://lh3.googleusercontent.com/avatar.jpg",
  });
  const status = await call("alice", "GET", "/api/gemini/status");
  assert.equal(status.status, 200);
  assert.equal(status.json.googleAccount, undefined);
  assert.equal(status.json.googleAvatarStreamUrl, undefined);
  assert.equal(status.json.platformUser.username, "alice");
});

test("local cache non-overwriting user_id + admin read; blob strict page; stop no fallback", async () => {
  const cache = createLocalTextCacheStore(db, { enabled: true });
  cache.saveConversationText("slot-1", "cid_cache_1", {
    userId: "alice", title: "T", turns: [{ role: "model", markdown: "hi" }],
  });
  cache.saveConversationText("slot-1", "cid_cache_1", {
    userId: "admin", title: "T2", turns: [{ role: "model", markdown: "hi2" }],
  });
  const row = db.prepare("SELECT user_id FROM cached_conversation_texts WHERE cid='cid_cache_1'").get();
  assert.equal(row.user_id, "alice", "admin save must not overwrite owner");
  assert.equal(cache.getConversationForUser("slot-1", "cid_cache_1", { userId: "bob" }), null);
  assert.ok(cache.getConversationForUser("slot-1", "cid_cache_1", { userId: "admin", isAdmin: true }));

  const pageA = {}, pageB = {};
  const recent = [{ page: pageB, kind: "image", ct: "image/png", cl: 100, total: 100, usedCount: 0, isGenPath: true, recordedAt: Date.now() }];
  assert.equal(matchRecentGoogleMediaForBlob(recent, { ct: "image/png", cl: 100, page: pageA }), null,
    "blob on page A must not bind media from page B");
  assert.equal(matchRecentGoogleMediaForBlob(recent, { ct: "image/png", cl: 100, page: pageB }), recent[0]);

  let stopClicks = 0;
  const runtime = {
    page: { url: () => "https://gemini.google.com/app/cid_b_0", evaluate: async () => { stopClicks += 1; return true; } },
    getPageForCid: () => null,
  };
  const stopped = await stopGeneration(runtime, { cid: "cid_a_1", userId: "alice" });
  assert.equal(stopped.alreadyStopped, true);
  assert.equal(stopClicks, 0, "must never click stop on runtime.page fallback");
});
