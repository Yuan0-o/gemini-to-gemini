import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";

import {
  ensureMigrationSchema,
  ensureMultiSlotSchema,
  hashPassword,
} from "../src/db.mjs";
import {
  formatTarget,
  isAllowed,
  listAllowed,
  parseTarget,
  replaceAllowed,
} from "../src/user-slots.mjs";
import { createServerRuntime } from "../src/server.mjs";
import { SlotPoolManager } from "../src/slot-pool.mjs";
import {
  CLUSTER_KEY_HEADER,
  CLUSTER_SLOT_ID_HEADER,
  CLUSTER_USER_ID_HEADER,
  CLUSTER_USER_ROLE_HEADER,
} from "../src/cluster-manager.mjs";

function createTestDb({ withMultiSlot = true } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE gemini_slots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      proxy_override TEXT NOT NULL DEFAULT '',
      task_mode_policy TEXT NOT NULL DEFAULT 'auto',
      task_takeover_policy TEXT NOT NULL DEFAULT 'dedicated_only',
      profile_dir TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      enabled INTEGER NOT NULL DEFAULT 1,
      slot_id TEXT NULL REFERENCES gemini_slots(id) ON DELETE SET NULL,
      remote_node_id TEXT NOT NULL DEFAULT '',
      remote_slot_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE web_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE user_conversations (
      slot_id TEXT NOT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
      cid TEXT NOT NULL,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (slot_id, cid)
    );
    CREATE TABLE cluster_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      last_used_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE cluster_nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      protocol TEXT NOT NULL DEFAULT 'http',
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 18848,
      base_url TEXT NOT NULL,
      api_key TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'unknown',
      latency_ms INTEGER NULL,
      last_seen_at TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      remote_slots_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  ensureMigrationSchema(db);
  if (withMultiSlot) {
    ensureMultiSlotSchema(db);
  }
  return db;
}

function createFakeSlotPool(db) {
  const pool = new SlotPoolManager({
    db,
    configStore: {
      getConfig: (_k, fb = "") => fb,
      setConfig: () => {},
      getAllConfig: () => ({}),
    },
    autoReconcile: false,
  });
  const fakeRuntimes = new Map();
  const makeFakeRt = (slotId, { tier = "", signedIn = true } = {}) => ({
    slotId,
    lastHealth: {
      online: true,
      googleSignedIn: signedIn,
      googleAccount: "secret@gmail.com",
      googleTier: tier,
      lastCheckedAt: Date.now(),
    },
    cachedGoogleProfile: { displayName: "Secret", tier, taskModeAvailable: false },
    getAccountTier: () => tier,
    isLoginLocked: () => false,
    isTempSession: () => false,
    registerAbort: () => {},
    clearAbort: () => {},
    enqueue: async (_meta, fn) => fn({}),
  });
  pool.setFakeSlot = (slotId, opts) => {
    const rt = makeFakeRt(slotId, opts);
    fakeRuntimes.set(slotId, rt);
    pool.runtimes.set(slotId, rt);
    return rt;
  };
  const origGet = pool.getSlotRuntime.bind(pool);
  pool.getSlotRuntime = (slotId, opts = {}) => {
    if (fakeRuntimes.has(slotId)) return fakeRuntimes.get(slotId);
    if (opts?.createIfMissing === false) return null;
    const rt = makeFakeRt(slotId, {});
    fakeRuntimes.set(slotId, rt);
    pool.runtimes.set(slotId, rt);
    return rt;
  };
  pool.listSlotStatuses = async () =>
    Array.from(fakeRuntimes.values()).map((rt) => ({
      slotId: rt.slotId,
      online: rt.lastHealth.online,
      googleSignedIn: rt.lastHealth.googleSignedIn,
      googleAccount: rt.lastHealth.googleAccount,
      accountTier: rt.getAccountTier(),
    }));
  pool.shutdownAll = async () => {};
  pool._origGetSlotRuntime = origGet;
  return pool;
}

async function listenApp(app) {
  const server = await new Promise((resolve) => {
    const s = http.createServer(app);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = server.address().port;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function createMemoryAssetStore() {
  const map = new Map();
  return {
    put(meta, buf) {
      map.set(meta.assetId, { meta, buf: Buffer.from(buf) });
    },
    getMeta(id) {
      return map.get(id)?.meta || null;
    },
    readBuffer(meta) {
      return map.get(meta.assetId)?.buf || null;
    },
    findByMedia() {
      return null;
    },
  };
}

// ============================================================================
// 1. DB Schema, Backfill, Helpers, Node Delete
// ============================================================================
test("multi-slot DB backfill migrates legacy users and existing sessions idempotently", () => {
  const db = createTestDb({ withMultiSlot: false });
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO gemini_slots(id, name, enabled, profile_dir, created_at, updated_at) VALUES (?, ?, 1, '/p/a', ?, ?)"
  ).run("slot-a", "Slot A", now, now);
  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, ?, ?, ?)"
  ).run("u-local", "alice", hashPassword("pass1234"), "slot-a", now, now);
  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, remote_node_id, remote_slot_id, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, NULL, 'node-1', 'rslot-1', ?, ?)"
  ).run("u-remote", "bob", hashPassword("pass1234"), now, now);
  db.prepare(
    "INSERT INTO web_sessions(token, user_id, expires_at) VALUES (?, ?, ?)"
  ).run("tok-local", "u-local", Date.now() + 3600_000);
  db.prepare(
    "INSERT INTO web_sessions(token, user_id, expires_at) VALUES (?, ?, ?)"
  ).run("tok-remote", "u-remote", Date.now() + 3600_000);

  // Before migration: helpers fall back cleanly to legacy users.slot_*
  assert.equal(isAllowed(db, "u-local", "slot-a"), true);
  assert.equal(isAllowed(db, "u-local", "slot-b"), false);
  assert.equal(listAllowed(db, "u-remote")[0].target, "node:node-1:rslot-1");

  // Run idempotent migration twice
  ensureMultiSlotSchema(db);
  ensureMultiSlotSchema(db);

  const localRows = listAllowed(db, "u-local");
  assert.equal(localRows.length, 1);
  assert.equal(localRows[0].target, "slot-a");
  assert.equal(localRows[0].isDefault, true);

  const remoteRows = listAllowed(db, "u-remote");
  assert.equal(remoteRows.length, 1);
  assert.equal(remoteRows[0].target, "node:node-1:rslot-1");
  assert.equal(remoteRows[0].isDefault, true);

  const sessLocal = db.prepare("SELECT active_slot_target FROM web_sessions WHERE token = ?").get("tok-local");
  const sessRemote = db.prepare("SELECT active_slot_target FROM web_sessions WHERE token = ?").get("tok-remote");
  assert.equal(sessLocal.active_slot_target, "slot-a");
  assert.equal(sessRemote.active_slot_target, "node:node-1:rslot-1");

  // Target parse/format helpers
  assert.equal(formatTarget({ slotId: "slot-a" }), "slot-a");
  assert.equal(formatTarget({ remoteNodeId: "n1", remoteSlotId: "s1" }), "node:n1:s1");
  assert.deepEqual(parseTarget("node:n1:s1"), {
    target: "node:n1:s1",
    isRemote: true,
    localSlotId: null,
    remoteNodeId: "n1",
    remoteSlotId: "s1",
  });
});

// ============================================================================
// 2. Auth: 0 / 1 / 2+ slots, POST /api/auth/slot, concurrent sessions, revoke, handoff
// ============================================================================
test("multi-slot auth: auto-bind, picker gate, /api/auth/slot, concurrent sessions, revoke, handoff", async (t) => {
  const db = createTestDb();
  const now = new Date().toISOString();
  const addSlot = db.prepare(
    "INSERT INTO gemini_slots(id, name, description, enabled, profile_dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  addSlot.run("slot-a", "Work Pro", "Local pro", 1, "/p/a", now, now);
  addSlot.run("slot-b", "Research Ultra", "Local ultra", 1, "/p/b", now, now);
  addSlot.run("slot-disabled", "Archive", "Disabled slot", 0, "/p/d", now, now);

  db.prepare(
    `INSERT INTO cluster_nodes(id, name, protocol, host, port, base_url, api_key, enabled, status, remote_slots_json, created_at, updated_at)
     VALUES (?, ?, 'http', '127.0.0.1', 19999, 'http://127.0.0.1:19999', 'key-12345678', 1, 'offline', ?, ?, ?)`
  ).run(
    "node-off",
    "tokyo-02",
    JSON.stringify([{ slotId: "rslot-1", name: "Tokyo Ultra", enabled: true, online: false, googleSignedIn: false, tier: "ultra" }]),
    now,
    now
  );

  const addUser = db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, NULL, ?, ?)"
  );
  addUser.run("u-admin", "admin", hashPassword("adminpass"), "admin", now, now);
  addUser.run("u-zero", "unbound", hashPassword("pass1234"), "user", now, now);
  addUser.run("u-one", "single", hashPassword("pass1234"), "user", now, now);
  addUser.run("u-multi", "jessica", hashPassword("pass1234"), "user", now, now);

  replaceAllowed(db, "u-admin", ["slot-a"], "slot-a");
  // u-one has 1 enabled + 1 disabled -> should auto-bind the enabled one!
  replaceAllowed(db, "u-one", ["slot-a", "slot-disabled"], "slot-a");
  // u-multi has 2 enabled local + 1 disabled local + 1 offline remote
  replaceAllowed(db, "u-multi", ["slot-a", "slot-b", "slot-disabled", "node:node-off:rslot-1"], "slot-a");

  const pool = createFakeSlotPool(db);
  pool.setFakeSlot("slot-a", { tier: "pro", signedIn: true });
  pool.setFakeSlot("slot-b", { tier: "ultra", signedIn: true });

  const prevSecret = process.env.GATEWAY_SHARED_SECRET;
  process.env.GATEWAY_SHARED_SECRET = "gw-test-secret-0123456789";

  const runtime = createServerRuntime({
    dbInstance: db,
    slotPoolInstance: pool,
    startClusterSync: false,
    x11ReadinessProbeFn: async () => ({ ready: true }),
    workspaceRouterOverrides: {
      chatApi: {
        listConversations: async (rt) => ({ items: [{ cid: `cid_${rt.slotId}`, title: `Chat on ${rt.slotId}` }], pinnedItems: [] }),
      },
    },
  });
  const srv = await listenApp(runtime.app);
  t.after(async () => {
    runtime.stopBackgroundTimers();
    await srv.close();
    if (prevSecret === undefined) delete process.env.GATEWAY_SHARED_SECRET;
    else process.env.GATEWAY_SHARED_SECRET = prevSecret;
  });

  const apiReq = async (method, urlPath, { token = "", body = null, headers = {} } = {}) => {
    const res = await fetch(`${srv.baseUrl}${urlPath}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json, headers: res.headers };
  };

  // A) Allowed = 0 -> unbound 403 behavior
  const loginZero = await apiReq("POST", "/api/auth/login", { body: { username: "unbound", password: "pass1234" } });
  assert.equal(loginZero.status, 200);
  assert.equal(loginZero.json.slotSelectionRequired, false);
  const convZero = await apiReq("GET", "/api/gemini/conversations", { token: loginZero.json.token });
  assert.equal(convZero.status, 403);

  // B) Exactly 1 enabled (+ 1 disabled) -> auto-bind, no picker, disabled still listed
  const loginOne = await apiReq("POST", "/api/auth/login", { body: { username: "single", password: "pass1234" } });
  assert.equal(loginOne.status, 200);
  assert.equal(loginOne.json.slotSelectionRequired, false);
  assert.equal(loginOne.json.activeSlotTarget, "slot-a");
  assert.equal(loginOne.json.allowedSlots.length, 2);
  assert.equal(loginOne.json.allowedSlots.find((s) => s.target === "slot-disabled").status, "disabled");
  // Safe fields only: never leak Google email
  assert.equal(JSON.stringify(loginOne.json.allowedSlots).includes("secret@gmail.com"), false);

  // C) 2+ enabled -> slotSelectionRequired=true, /api/gemini/* -> 409, /api/auth/me -> 200
  const login1 = await apiReq("POST", "/api/auth/login", { body: { username: "jessica", password: "pass1234" } });
  assert.equal(login1.status, 200);
  assert.equal(login1.json.slotSelectionRequired, true);
  assert.equal(login1.json.activeSlotTarget, "");
  const tok1 = login1.json.token;

  const mePending = await apiReq("GET", "/api/auth/me", { token: tok1 });
  assert.equal(mePending.status, 200);
  assert.equal(mePending.json.slotSelectionRequired, true);
  assert.equal(mePending.json.slotRevoked, false);
  assert.equal(mePending.json.allowedSlots.length, 4);
  assert.equal(mePending.json.allowedSlots.find((s) => s.target === "slot-a").tier, "pro");
  assert.equal(mePending.json.allowedSlots.find((s) => s.target === "slot-b").tier, "ultra");
  assert.equal(mePending.json.allowedSlots.find((s) => s.target === "node:node-off:rslot-1").status, "offline");

  const blockedGem = await apiReq("GET", "/api/gemini/conversations", { token: tok1 });
  assert.equal(blockedGem.status, 409);
  assert.equal(blockedGem.json.code, "SLOT_SELECTION_REQUIRED");
  assert.equal(blockedGem.json.reason, "required");

  // D) POST /api/auth/slot error cases: not allowed (403), disabled (403), offline remote (503)
  const selNotAllowed = await apiReq("POST", "/api/auth/slot", { token: tok1, body: { slotTarget: "slot-unknown" } });
  assert.equal(selNotAllowed.status, 403);
  const selDisabled = await apiReq("POST", "/api/auth/slot", { token: tok1, body: { slotTarget: "slot-disabled" } });
  assert.equal(selDisabled.status, 403);
  const selOffline = await apiReq("POST", "/api/auth/slot", { token: tok1, body: { slotTarget: "node:node-off:rslot-1" } });
  assert.equal(selOffline.status, 503);
  assert.equal(selOffline.json.code, "UPSTREAM_BUSY");

  // E) Two concurrent sessions: Session 1 -> Slot A, Session 2 -> Slot B (never mutates users.slot_id)
  const sel1 = await apiReq("POST", "/api/auth/slot", { token: tok1, body: { slotTarget: "slot-a" } });
  assert.equal(sel1.status, 200);
  assert.equal(sel1.json.activeSlotTarget, "slot-a");

  const login2 = await apiReq("POST", "/api/auth/login", {
    body: { username: "jessica", password: "pass1234", slotTarget: "slot-b" },
  });
  assert.equal(login2.status, 200);
  assert.equal(login2.json.slotSelectionRequired, false);
  assert.equal(login2.json.activeSlotTarget, "slot-b");
  const tok2 = login2.json.token;

  const me1 = await apiReq("GET", "/api/auth/me", { token: tok1 });
  const me2 = await apiReq("GET", "/api/auth/me", { token: tok2 });
  assert.equal(me1.json.activeSlotTarget, "slot-a");
  assert.equal(me2.json.activeSlotTarget, "slot-b");
  // users.slot_id stayed on default slot-a
  const userRow = db.prepare("SELECT slot_id FROM users WHERE id = 'u-multi'").get();
  assert.equal(userRow.slot_id, "slot-a");

  // F) Admin revokes Slot B -> Session 2's next request gets 409 SLOT_SELECTION_REQUIRED reason:"revoked"
  replaceAllowed(db, "u-multi", ["slot-a"], "slot-a");
  const revokedRes = await apiReq("GET", "/api/gemini/conversations", { token: tok2 });
  assert.equal(revokedRes.status, 409);
  assert.equal(revokedRes.json.code, "SLOT_SELECTION_REQUIRED");
  assert.equal(revokedRes.json.reason, "revoked");
  const meRevoked = await apiReq("GET", "/api/auth/me", { token: tok2 });
  assert.equal(meRevoked.status, 200);
  assert.equal(meRevoked.json.slotSelectionRequired, true);
  assert.equal(meRevoked.json.slotRevoked, true);
  // Session 1 on Slot A keeps working!
  const okAfterRevoke = await apiReq("GET", "/api/auth/me", { token: tok1 });
  assert.equal(okAfterRevoke.json.activeSlotTarget, "slot-a");
  assert.equal(okAfterRevoke.json.slotSelectionRequired, false);

  // G) Node delete cleans user_slots rows for that remote_node_id
  replaceAllowed(db, "u-multi", ["slot-a", "slot-b", "node:node-off:rslot-1"], "slot-a");
  runtime.clusterManager.deleteNode("node-off");
  assert.equal(isAllowed(db, "u-multi", "node:node-off:rslot-1"), false);
  assert.equal(listAllowed(db, "u-multi").length, 2);

  // H) Handoff with multiple slots -> /api/auth/me says slotSelectionRequired=true
  const handoffIssue = await apiReq("POST", "/api/auth/handoff/issue", {
    headers: { "x-gateway-secret": "gw-test-secret-0123456789" },
    body: { username: "jessica", password: "pass1234" },
  });
  assert.equal(handoffIssue.status, 200);
  assert.equal(handoffIssue.json.slotSelectionRequired, true);
  const handoffConsume = await apiReq("GET", `/api/auth/handoff?t=${encodeURIComponent(handoffIssue.json.ticket)}`);
  assert.equal(handoffConsume.status, 303);
  const setCookie = handoffConsume.headers.get("set-cookie") || "";
  const m = setCookie.match(/g_session=([^;]+)/);
  assert.ok(m, "handoff sets g_session cookie");
  const meHandoff = await apiReq("GET", "/api/auth/me", { token: m[1] });
  assert.equal(meHandoff.status, 200);
  assert.equal(meHandoff.json.slotSelectionRequired, true);
});

// ============================================================================
// 3. Isolation: logical list merge, orphan on default only, direct 404, assets, failover, slave fromCluster
// ============================================================================
test("multi-slot isolation: logical conversations, orphans, assets, failover, slave fromCluster, isSharedSlot", async (t) => {
  const db = createTestDb();
  const now = new Date().toISOString();
  const nowMs = Date.now();
  const addSlot = db.prepare(
    "INSERT INTO gemini_slots(id, name, enabled, profile_dir, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)"
  );
  addSlot.run("slot-a", "Slot A", "/p/a", now, now);
  addSlot.run("slot-b", "Slot B", "/p/b", now, now);
  addSlot.run("slot-c", "Slot C", "/p/c", now, now);

  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, 'slot-a', ?, ?)"
  ).run("u-1", "jessica", hashPassword("pass1234"), now, now);
  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'user', 1, 'slot-b', ?, ?)"
  ).run("u-2", "bob", hashPassword("pass1234"), now, now);

  // u-1 has [slot-a (default), slot-b]; u-2 has [slot-b]
  replaceAllowed(db, "u-1", ["slot-a", "slot-b"], "slot-a");
  replaceAllowed(db, "u-2", ["slot-b"], "slot-b");

  const pool = createFakeSlotPool(db);
  pool.setFakeSlot("slot-a", { tier: "pro" });
  pool.setFakeSlot("slot-b", { tier: "ultra" });
  pool.setFakeSlot("slot-c", { tier: "pro" });

  // SlotPoolManager: isUserAuthorizedForSlot & isSharedSlot use user_slots
  assert.equal(pool.isUserAuthorizedForSlot("u-1", "slot-a"), true);
  assert.equal(pool.isUserAuthorizedForSlot("u-1", "slot-b"), true);
  assert.equal(pool.isUserAuthorizedForSlot("u-1", "slot-c"), false);
  assert.equal(pool.isSharedSlot("slot-a"), false);
  assert.equal(pool.isSharedSlot("slot-b"), true); // both u-1 and u-2 have slot-b

  // Seed conversations owned by u-1:
  // - conv_on_a: on slot-a (allowed)
  // - conv_on_b: on slot-b (allowed)
  // - conv_orphan_c: on slot-c (NOT in u-1's allow-list -> orphan, visible ONLY on default slot-a!)
  db.prepare(
    "INSERT INTO user_conversations(slot_id, cid, user_id, created_at, updated_at, title, local_conv_id) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("slot-a", "conv_on_a", "u-1", nowMs, nowMs, "Alpha Chat", "conv_on_a");
  db.prepare(
    "INSERT INTO logical_conversations(local_conv_id, owner_user_id, title, active_slot_id, upstream_conv_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("conv_on_a", "u-1", "Alpha Chat", "slot-a", "conv_on_a", nowMs, nowMs);

  db.prepare(
    "INSERT INTO user_conversations(slot_id, cid, user_id, created_at, updated_at, title, local_conv_id) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("slot-b", "conv_on_b", "u-1", nowMs, nowMs, "Beta Chat", "conv_on_b");
  db.prepare(
    "INSERT INTO logical_conversations(local_conv_id, owner_user_id, title, active_slot_id, upstream_conv_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("conv_on_b", "u-1", "Beta Chat", "slot-b", "conv_on_b", nowMs, nowMs);

  db.prepare(
    "INSERT INTO logical_conversations(local_conv_id, owner_user_id, title, active_slot_id, upstream_conv_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("conv_orphan_c", "u-1", "Orphan C Chat", "slot-c", "conv_orphan_c", nowMs, nowMs);

  // Seed asset on slot-a owned by u-1
  const assetStore = createMemoryAssetStore();
  assetStore.put(
    {
      assetId: "asset_a1",
      ownerUserId: "u-1",
      slotId: "slot-a",
      cid: "conv_on_a",
      filename: "report.txt",
      mimeType: "text/plain",
      size: 5,
    },
    "hello"
  );

  const streamSlots = [];
  const runtime = createServerRuntime({
    dbInstance: db,
    slotPoolInstance: pool,
    startClusterSync: false,
    workspaceRouterOverrides: {
      assetStore,
      conversationsMod: {
        listConversations: async () => ({ items: [], pinnedItems: [] }),
        getConversation: async (rt, opts) => ({ cid: opts.cid, title: "Loaded", turns: [], _slot: rt.slotId }),
      },
      chatActionsMod: {
        streamChatMessage: async (rt, opts, emit) => {
          streamSlots.push({ slotId: rt.slotId, cid: opts.cid });
          emit("done", { cid: opts.cid, stopped: false });
          return { cid: opts.cid, turn: { markdown: "ok" } };
        },
      },
    },
  });
  const srv = await listenApp(runtime.app);
  t.after(async () => {
    runtime.stopBackgroundTimers();
    await srv.close();
  });

  const loginA = await fetch(`${srv.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "jessica", password: "pass1234", slotTarget: "slot-a" }),
  }).then((r) => r.json());
  const loginB = await fetch(`${srv.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "jessica", password: "pass1234", slotTarget: "slot-b" }),
  }).then((r) => r.json());

  // Account history on Slot B: own chats from BOTH allowed slots, NOT orphan (revoked slot-c)
  const listB = await fetch(`${srv.baseUrl}/api/gemini/conversations`, {
    headers: { Authorization: `Bearer ${loginB.token}` },
  }).then((r) => r.json());
  const cidsB = (listB.items || []).map((x) => x.cid);
  assert.equal(cidsB.includes("conv_on_b"), true);
  assert.equal(cidsB.includes("conv_on_a"), true, "Slot A history shows while Slot B active");
  assert.equal(listB.items.find((x) => x.cid === "conv_on_a")?.originSlotId, "slot-a");
  assert.equal(listB.ownedCids.includes("conv_on_a"), true);
  assert.equal(cidsB.includes("conv_orphan_c"), false, "Orphan logical conversation must not appear on non-default Slot B");

  // On Slot A (default): account history + orphan, incl conv_on_b
  const listA = await fetch(`${srv.baseUrl}/api/gemini/conversations`, {
    headers: { Authorization: `Bearer ${loginA.token}` },
  }).then((r) => r.json());
  const cidsA = (listA.items || []).map((x) => x.cid);
  assert.equal(cidsA.includes("conv_on_a"), true);
  assert.equal(cidsA.includes("conv_orphan_c"), true, "Orphan logical conversation appears on default slot");
  assert.equal(cidsA.includes("conv_on_b"), true, "Slot B history shows while Slot A active");

  // Direct hit on Slot B for Slot A's conversation -> 200, served from origin slot-a
  const directAOnB = await fetch(`${srv.baseUrl}/api/gemini/conversations/conv_on_a`, {
    headers: { Authorization: `Bearer ${loginB.token}` },
  });
  assert.equal(directAOnB.status, 200);
  assert.equal((await directAOnB.json())._slot, "slot-a");

  // Continuation while Slot B active routes to origin slot-a
  const cont = await fetch(`${srv.baseUrl}/api/gemini/chat/stream`, {
    method: "POST",
    headers: { Authorization: `Bearer ${loginB.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ cid: "conv_on_a", prompt: "continue", requestId: "req_cont_a" }),
  });
  assert.equal(cont.status, 200);
  await cont.text();
  assert.deepEqual(streamSlots.at(-1), { slotId: "slot-a", cid: "conv_on_a" });

  // Other user (bob, slot-b only) cannot open jessica's slot-a chat or asset
  const loginBob = await fetch(`${srv.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "bob", password: "pass1234" }),
  }).then((r) => r.json());
  const bobDirect = await fetch(`${srv.baseUrl}/api/gemini/conversations/conv_on_a`, {
    headers: { Authorization: `Bearer ${loginBob.token}` },
  });
  assert.equal(bobDirect.status, 403);
  const bobList = await fetch(`${srv.baseUrl}/api/gemini/conversations`, {
    headers: { Authorization: `Bearer ${loginBob.token}` },
  }).then((r) => r.json());
  assert.equal((bobList.items || []).some((x) => x.cid === "conv_on_a" || x.cid === "conv_on_b"), false);

  // Direct hit on Slot B for orphan -> 404
  const directOrphanOnB = await fetch(`${srv.baseUrl}/api/gemini/conversations/conv_orphan_c`, {
    headers: { Authorization: `Bearer ${loginB.token}` },
  });
  assert.equal(directOrphanOnB.status, 404);

  // Asset account-history: owner from Slot B -> 200; bob -> 403; shareToken -> 200
  const assetOnA = await fetch(`${srv.baseUrl}/api/gemini/assets/asset_a1`, {
    headers: { Authorization: `Bearer ${loginA.token}` },
  });
  assert.equal(assetOnA.status, 200);

  const assetOnB = await fetch(`${srv.baseUrl}/api/gemini/assets/asset_a1`, {
    headers: { Authorization: `Bearer ${loginB.token}` },
  });
  assert.equal(assetOnB.status, 200, "owner attachment loads while another allowed slot active");
  const assetBob = await fetch(`${srv.baseUrl}/api/gemini/assets/asset_a1`, {
    headers: { Authorization: `Bearer ${loginBob.token}` },
  });
  assert.equal(assetBob.status, 403);

  const share = pool.registerInternalShare("conv_on_a", { slotId: "slot-a", userId: "u-1" });
  const assetOnBShared = await fetch(
    `${srv.baseUrl}/api/gemini/assets/asset_a1?shareToken=${encodeURIComponent(share.shareToken)}`,
    { headers: { Authorization: `Bearer ${loginB.token}` } }
  );
  assert.equal(assetOnBShared.status, 200);

  // Verify failover path in workspace-routes never mutates users.slot_id
  const wsRoutesSrc = (await import("node:fs")).readFileSync(
    new URL("../src/workspace-routes.mjs", import.meta.url),
    "utf8"
  );
  assert.equal(wsRoutesSrc.includes("UPDATE users SET slot_id"), false, "failover must never overwrite users.slot_id");

  // Slave fromCluster path: forwarded user does NOT exist in slave's DB and still succeeds!
  const slaveDb = createTestDb();
  slaveDb.prepare(
    "INSERT INTO gemini_slots(id, name, enabled, profile_dir, created_at, updated_at) VALUES (?, ?, 1, '/p/s1', ?, ?)"
  ).run("slave-slot-1", "Slave 1", now, now);
  const slavePool = createFakeSlotPool(slaveDb);
  slavePool.setFakeSlot("slave-slot-1", { tier: "pro" });
  const slaveRuntime = createServerRuntime({
    nodeType: "slave",
    dbInstance: slaveDb,
    slotPoolInstance: slavePool,
    startClusterSync: false,
    workspaceRouterOverrides: {
      chatApi: { listConversations: async () => ({ items: [], pinnedItems: [] }) },
    },
  });
  const createdKey = slaveRuntime.clusterManager.createKey({ name: "master-link" });
  const slaveSrv = await listenApp(slaveRuntime.app);
  t.after(async () => {
    slaveRuntime.stopBackgroundTimers();
    await slaveSrv.close();
  });

  const slaveConvRes = await fetch(`${slaveSrv.baseUrl}/api/gemini/conversations`, {
    headers: {
      [CLUSTER_KEY_HEADER]: createdKey.key,
      [CLUSTER_USER_ID_HEADER]: "master-only-user-id",
      [CLUSTER_USER_ROLE_HEADER]: "user",
      [CLUSTER_SLOT_ID_HEADER]: "slave-slot-1",
    },
  });
  assert.equal(slaveConvRes.status, 200);
});

// ============================================================================
// 4. Admin API: legacy slotId compat, allowedSlots + single default, /slots bound count
// ============================================================================
test("multi-slot admin API: legacy slotId compat, allowedSlots CRUD, single default, /slots counts", async (t) => {
  const db = createTestDb();
  const now = new Date().toISOString();
  const addSlot = db.prepare(
    "INSERT INTO gemini_slots(id, name, enabled, profile_dir, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)"
  );
  addSlot.run("slot-a", "Slot A", "/p/a", now, now);
  addSlot.run("slot-b", "Slot B", "/p/b", now, now);

  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'admin', 1, 'slot-a', ?, ?)"
  ).run("u-admin", "admin", hashPassword("adminpass"), now, now);
  replaceAllowed(db, "u-admin", ["slot-a"], "slot-a");

  const pool = createFakeSlotPool(db);
  const runtime = createServerRuntime({
    dbInstance: db,
    slotPoolInstance: pool,
    startClusterSync: false,
  });
  const srv = await listenApp(runtime.app);
  t.after(async () => {
    runtime.stopBackgroundTimers();
    await srv.close();
  });

  const loginAdmin = await fetch(`${srv.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "adminpass" }),
  }).then((r) => r.json());
  const headers = {
    Authorization: `Bearer ${loginAdmin.token}`,
    "Content-Type": "application/json",
  };

  // Legacy payload with single slotId
  const createLegacy = await fetch(`${srv.baseUrl}/api/admin/users`, {
    method: "POST",
    headers,
    body: JSON.stringify({ username: "legacy_u", password: "pass1234", slotId: "slot-a" }),
  }).then((r) => r.json());
  assert.equal(createLegacy.ok, true);
  assert.equal(createLegacy.user.defaultSlotTarget, "slot-a");
  assert.equal(createLegacy.user.allowedSlots.length, 1);
  assert.equal(createLegacy.user.allowedSlots[0].isDefault, true);

  // Multi-slot payload with duplicates and explicit defaultSlotTarget
  const createMulti = await fetch(`${srv.baseUrl}/api/admin/users`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      username: "multi_u",
      password: "pass1234",
      allowedSlots: ["slot-a", "slot-b", "slot-a"],
      defaultSlotTarget: "slot-b",
    }),
  }).then((r) => r.json());
  assert.equal(createMulti.ok, true);
  assert.equal(createMulti.user.allowedSlots.length, 2);
  assert.equal(createMulti.user.defaultSlotTarget, "slot-b");
  assert.equal(createMulti.user.effectiveSlotTarget, "slot-b");
  assert.equal(createMulti.user.allowedSlots.filter((a) => a.isDefault).length, 1);
  assert.equal(createMulti.user.allowedSlots.find((a) => a.isDefault).target, "slot-b");

  // PATCH changing defaultSlotTarget and removing a slot
  const patchMulti = await fetch(`${srv.baseUrl}/api/admin/users/${createMulti.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ allowedSlots: ["slot-a", "slot-b"], defaultSlotTarget: "slot-a" }),
  }).then((r) => r.json());
  assert.equal(patchMulti.ok, true);
  assert.equal(patchMulti.user.defaultSlotTarget, "slot-a");
  assert.equal(patchMulti.user.slotId, "slot-a");

  // GET /api/admin/slots bound-user count uses user_slots
  // slot-a: admin, legacy_u, multi_u = 3; slot-b: multi_u = 1
  const slotsRes = await fetch(`${srv.baseUrl}/api/admin/slots`, { headers }).then((r) => r.json());
  assert.equal(slotsRes.ok, true);
  const slotA = slotsRes.slots.find((s) => s.id === "slot-a");
  const slotB = slotsRes.slots.find((s) => s.id === "slot-b");
  assert.equal(slotA.boundUsersCount, 3);
  assert.equal(slotB.boundUsersCount, 1);
});

test("cold slot exposes verified DB account_tier, heals legacy unverified rows, hides signed-out tier, and orders Pro before Free", async (t) => {
  const db = createTestDb();
  const now = new Date().toISOString();
  const addSlot = db.prepare(
    "INSERT INTO gemini_slots(id, name, enabled, profile_dir, account_tier, account_tier_source, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)"
  );
  addSlot.run("slot-free", "Verified Free", "/p/free", "free", "usage", "2026-01-01T00:00:01Z", now);
  addSlot.run("slot-legacy", "Legacy Poisoned", "/p/legacy", "plus", "", "2026-01-01T00:00:02Z", now);
  addSlot.run("slot-cold", "Cold Pro", "/p/cold", "pro", "usage", "2026-01-01T00:00:03Z", now);
  addSlot.run("slot-out", "Signed Out", "/p/out", "pro", "usage", "2026-01-01T00:00:04Z", now);

  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'admin', 1, 'slot-cold', ?, ?)"
  ).run("u-admin", "admin", hashPassword("adminpass"), now, now);
  replaceAllowed(db, "u-admin", ["slot-free", "slot-legacy", "slot-cold", "slot-out"], "slot-cold");

  const realPool = new SlotPoolManager({
    db,
    cacheBaseDir: "/home/hatch/workspace/tier-fix-20261225/test-cache-multi-slot",
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 10, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  // Legacy poisoned row (account_tier='plus', source='') must self-heal automatically to ''
  const healedRow = db.prepare("SELECT account_tier, account_tier_source FROM gemini_slots WHERE id = 'slot-legacy'").get();
  assert.equal(healedRow.account_tier, "");
  assert.equal(healedRow.account_tier_source, "");

  const coldList = await realPool.listSlotStatuses();
  const coldEntry = coldList.find((s) => s.slotId === "slot-cold");
  const freeEntry = coldList.find((s) => s.slotId === "slot-free");
  const legacyEntry = coldList.find((s) => s.slotId === "slot-legacy");
  assert.equal(coldEntry.accountTier, "pro");
  assert.equal(coldEntry.googleTier, "Pro");
  assert.equal(freeEntry.accountTier, "free");
  assert.equal(freeEntry.googleTier, "Free");
  assert.equal(legacyEntry.accountTier, "");
  // Server-side ordering: Pro slots first (stable), then Free, then Unknown
  assert.deepEqual(
    coldList.map((s) => s.slotId),
    ["slot-cold", "slot-out", "slot-free", "slot-legacy"],
  );

  const signedOutRt = {
    slotId: "slot-out",
    disposed: false,
    _quota: null,
    cachedGoogleProfile: {},
    lastHealth: {
      online: true,
      googleSignedIn: false,
      googleTier: "Pro",
      lastCheckedAt: now,
    },
    getAccountTier: () => "pro",
  };
  const poolWrapper = Object.create(realPool);
  poolWrapper.getSlotRuntime = (id) => (id === "slot-out" ? signedOutRt : null);
  poolWrapper.getSlotContext = poolWrapper.getSlotRuntime;
  poolWrapper.runtimes = new Map([["slot-out", signedOutRt]]);

  const runtime = createServerRuntime({
    dbInstance: db,
    slotPoolInstance: poolWrapper,
    startClusterSync: false,
  });
  const srv = await listenApp(runtime.app);
  t.after(async () => {
    runtime.stopBackgroundTimers();
    await srv.close();
    await realPool.shutdownAll();
  });

  const login = await fetch(`${srv.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "adminpass" }),
  }).then((r) => r.json());
  const me = await fetch(`${srv.baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${login.token}` },
  }).then((r) => r.json());
  const allowedCold = me.allowedSlots.find((s) => s.target === "slot-cold");
  const allowedFree = me.allowedSlots.find((s) => s.target === "slot-free");
  const allowedLegacy = me.allowedSlots.find((s) => s.target === "slot-legacy");
  const allowedOut = me.allowedSlots.find((s) => s.target === "slot-out");
  assert.equal(allowedCold.tier, "pro");
  assert.equal(allowedFree.tier, "free");
  assert.equal(allowedLegacy.tier, "");
  assert.equal(allowedOut.status, "signin");
  assert.equal(allowedOut.tier, "");
  // /api/auth/me must order Pro first, then Free, then Unknown (stable within tier)
  assert.deepEqual(
    me.allowedSlots.map((s) => s.target),
    ["slot-cold", "slot-free", "slot-legacy", "slot-out"],
  );

  // /api/admin/slots must agree on tier and Pro-first ordering
  const adminSlots = await fetch(`${srv.baseUrl}/api/admin/slots`, {
    headers: { Authorization: `Bearer ${login.token}` },
  }).then((r) => r.json());
  assert.equal(adminSlots.ok, true);
  assert.deepEqual(
    adminSlots.slots.map((s) => s.id),
    ["slot-cold", "slot-free", "slot-legacy", "slot-out"],
  );
  assert.equal(adminSlots.slots.find((s) => s.id === "slot-free")?.tier, "free");
  assert.equal(adminSlots.slots.find((s) => s.id === "slot-cold")?.tier, "pro");
});
