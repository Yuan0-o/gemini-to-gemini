import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, "../../.round2-c3-test-data");
fs.rmSync(ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(ROOT, "data"), { recursive: true });
process.env.DATA_DIR = path.join(ROOT, "data");
process.env.ADMIN_INIT_USER = "rootadmin";
process.env.ADMIN_INIT_PASSWORD = "test-password-123";

const express = (await import("express")).default;
const { db, setConfig } = await import("../src/db.mjs");
const { createSlotPool } = await import("../src/slot-pool.mjs");
const { createWorkspaceRouter } = await import("../src/workspace-routes.mjs");
const { createUploadStreamRelay } = await import("../src/upload-stream-relay.mjs");
const { createConversationMigrationManager } = await import("../src/conversation-migration.mjs");

const NOW = new Date().toISOString();

function seedSlotsAndUsers() {
  setConfig("relay_secret", "b".repeat(64));
  for (const t of [
    "deleted_conversations",
    "slot_migration_history",
    "conversation_turns",
    "logical_conversations",
    "user_conversations",
    "user_slots",
    "users",
    "gemini_slots",
  ]) {
    try {
      db.prepare(`DELETE FROM ${t}`).run();
    } catch {}
  }
  const addSlot = (id, name, tier = "pro") => {
    const pdir = path.join(ROOT, "data", "slots", id, "profile");
    fs.mkdirSync(pdir, { recursive: true });
    db.prepare(
      `INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, account_tier, account_tier_source, profile_dir, created_at, updated_at)
       VALUES (?, ?, '', 1, '', ?, 'usage', ?, ?, ?)`
    ).run(id, name, tier, pdir, NOW, NOW);
  };
  addSlot("slot-mochi", "Mochi", "pro");
  addSlot("slot-pudding", "Pudding", "pro");
  addSlot("slot-otter", "Otter", "free");

  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES ('alice', 'alice', 'x:y', 'user', 1, 'slot-pudding', ?, ?)"
  ).run(NOW, NOW);
  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES ('bob', 'bob', 'x:y', 'user', 1, 'slot-pudding', ?, ?)"
  ).run(NOW, NOW);

  const allow = db.prepare(
    "INSERT INTO user_slots(user_id, slot_target, local_slot_id, remote_node_id, remote_slot_id, is_default, sort_order, last_used_at, created_at) VALUES (?, ?, ?, '', '', ?, ?, 0, ?)"
  );
  allow.run("alice", "slot-mochi", "slot-mochi", 0, 0, NOW);
  allow.run("alice", "slot-pudding", "slot-pudding", 1, 1, NOW);
  allow.run("alice", "slot-otter", "slot-otter", 0, 2, NOW);
  allow.run("bob", "slot-pudding", "slot-pudding", 1, 0, NOW);
}

seedSlotsAndUsers();

const pool = createSlotPool({
  db,
  cacheBaseDir: ROOT,
  quotaSweepIntervalMs: 0,
  localTextCache: true,
  autoStartLocalSync: false,
  launchContextFn: async () => {
    throw new Error("no browser in tests");
  },
  reclaimProfileLockFn: async () => ({ killed: [] }),
});
const uploadRelay = createUploadStreamRelay({ getSlotContext: (sid) => pool.getSlotContext(sid) });
const migrationManager = createConversationMigrationManager({ dbHandle: db });
const sendCalls = [];

const app = express();
app.use(
  createWorkspaceRouter({
    db,
    slotPool: pool,
    uploadStreamRelay: uploadRelay,
    mediaStreamRelay: false,
    migrationManager,
    requireAuth: (req, _res, next) => {
      const uid = String(req.headers["x-test-user"] || "alice");
      const activeSlot = String(req.headers["x-test-active-slot"] || "slot-pudding");
      req.user = { id: uid, username: uid, role: "user", slotId: activeSlot };
      next();
    },
    conversationsMod: {
      listConversations: async () => ({ items: [], pinnedItems: [], hasMore: false, nextCursor: null }),
      getConversation: async (_rt, { cid }) => ({ cid, title: "Origin Chat", turns: [{ role: "user", markdown: "Hello" }, { role: "model", markdown: "Hi" }] }),
      renameConversation: async (_rt, { cid, title }) => ({ cid, title }),
      pinConversation: async (_rt, { cid, pinned }) => ({ cid, pinned }),
      deleteConversation: async (_rt, { cid }) => ({ cid, deleted: true }),
      refreshMediaTokens: async () => ({ items: [], refreshed: {}, missingIds: [] }),
    },
    chatActionsMod: {
      streamChatMessage: async (rt, params, emit) => {
        sendCalls.push({ slotId: rt.slotId, cid: params.cid, prompt: params.prompt, model: params.model, mode: params.mode });
        const outCid = params.cid || `migrated_${rt.slotId}_${Date.now()}`;
        const turn = { role: "model", markdown: `Reply from ${rt.slotId}`, thinking: {} };
        emit?.("done", { cid: outCid, turn });
        return { cid: outCid, turn, stopped: false };
      },
      stopGeneration: async () => ({ ok: true }),
    },
  })
);

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await pool.shutdownAll();
  try {
    db.close();
  } catch {}
  fs.rmSync(ROOT, { recursive: true, force: true });
});

async function postChat(body, { user = "alice", activeSlot = "slot-pudding" } = {}) {
  const res = await fetch(`${baseUrl}/api/gemini/chat/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-test-user": user,
      "x-test-active-slot": activeSlot,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

test("C.6: origin routing default, migrateToActiveSlot, exhaustion 429, Task guards, cross-user denial & delete permanence", async () => {
  seedSlotsAndUsers();
  sendCalls.length = 0;

  // Register Alice's conversation on origin slot Mochi
  pool.registerConversationOwner("conv_mochi_1", { slotId: "slot-mochi", userId: "alice", mode: "chat" });
  const mochiRt = pool.getSlotRuntime("slot-mochi");
  mochiRt._quota = {
    supported: true,
    fiveHour: { usedPct: 20, leftPct: 80, exhausted: false, resetAt: null },
    weekly: { usedPct: 10, leftPct: 90, exhausted: false, resetAt: null },
    blockedUntil: null,
    fetchedAt: new Date().toISOString(),
  };
  mochiRt._quotaAt = Date.now();

  // 1. GET /conversations/:cid exposes originSlotQuota + activeSlotId
  const getRes = await fetch(`${baseUrl}/api/gemini/conversations/conv_mochi_1`, {
    headers: { "x-test-user": "alice", "x-test-active-slot": "slot-pudding" },
  });
  const getJson = await getRes.json();
  assert.equal(getRes.status, 200);
  assert.equal(getJson.originSlotId, "slot-mochi");
  assert.equal(getJson.activeSlotId, "slot-pudding");
  assert.equal(getJson.originSlotQuota?.fiveHour?.leftPct, 80);

  // 2. Without migrateToActiveSlot, healthy origin continues natively on Mochi
  const nativeSend = await postChat({ cid: "conv_mochi_1", prompt: "Stay on origin", mode: "chat", model: "neon" });
  assert.equal(nativeSend.status, 200);
  assert.equal(sendCalls.at(-1).slotId, "slot-mochi");

  // 3. When origin fresh quota is exhausted, native send returns 429 SLOT_QUOTA_EXHAUSTED
  mochiRt._quota = {
    supported: true,
    fiveHour: { usedPct: 100, leftPct: 0, exhausted: true, resetAt: "2026-12-25T16:40:00Z" },
    weekly: { usedPct: 50, leftPct: 50, exhausted: false, resetAt: null },
    blockedUntil: "2026-12-25T16:40:00Z",
    fetchedAt: new Date().toISOString(),
  };
  mochiRt._quotaAt = Date.now();
  const exRes = await postChat({ cid: "conv_mochi_1", prompt: "Blocked on Mochi", mode: "chat", model: "neon" });
  assert.equal(exRes.status, 429);
  assert.equal(exRes.json?.code, "SLOT_QUOTA_EXHAUSTED");
  assert.equal(exRes.json?.canMigrateToActiveSlot, true);

  // 4. Bob (unauthorized cross-user) is denied migrateToActiveSlot
  const bobRes = await postChat(
    { cid: "conv_mochi_1", prompt: "Hijack", mode: "chat", migrateToActiveSlot: true },
    { user: "bob", activeSlot: "slot-pudding" }
  );
  assert.equal(bobRes.status, 403);

  // 5. With migrateToActiveSlot: true, Alice migrates to her active slot Pudding
  const migRes = await postChat({
    cid: "conv_mochi_1",
    prompt: "Rescue on Pudding",
    mode: "chat",
    model: "neon",
    migrateToActiveSlot: true,
  });
  assert.equal(migRes.status, 200, `expected 200, got ${migRes.status}: ${migRes.text}`);
  assert.equal(sendCalls.at(-1).slotId, "slot-pudding");
  assert.match(sendCalls.at(-1).prompt, /Rescue on Pudding/);

  const lc = db.prepare("SELECT active_slot_id, upstream_conv_id, migration_gen FROM logical_conversations WHERE local_conv_id = 'conv_mochi_1'").get();
  assert.equal(lc.active_slot_id, "slot-pudding");
  assert.ok(lc.migration_gen >= 1);

  // Destination user_conversations row carries local_conv_id for sidebar dedup
  const destUc = db.prepare("SELECT local_conv_id FROM user_conversations WHERE slot_id = 'slot-pudding' AND cid = ?").get(lc.upstream_conv_id);
  assert.equal(destUc?.local_conv_id, "conv_mochi_1");

  // 6. Deleting after user-triggered migration tombstones BOTH origin and new hops
  const delRes = await fetch(`${baseUrl}/api/gemini/conversations/conv_mochi_1`, {
    method: "DELETE",
    headers: { "x-test-user": "alice", "x-test-active-slot": "slot-pudding" },
  });
  assert.equal(delRes.status, 200);
  const tombOld = db.prepare("SELECT 1 FROM deleted_conversations WHERE slot_id = 'slot-mochi' AND cid = 'conv_mochi_1'").get();
  const tombNew = db.prepare("SELECT 1 FROM deleted_conversations WHERE slot_id = 'slot-pudding' AND cid = ?").get(lc.upstream_conv_id);
  assert.ok(tombOld, "origin hop must be tombstoned");
  assert.ok(tombNew, "migrated hop must be tombstoned");

  // 7. Task chat -> Free slot (Otter) rejected cleanly (403) without degrading to Chat
  pool.registerConversationOwner("conv_task_1", { slotId: "slot-mochi", userId: "alice", mode: "task" });
  const taskToFree = await postChat(
    { cid: "conv_task_1", prompt: "Move task to free", mode: "task", model: "neon", migrateToActiveSlot: true },
    { user: "alice", activeSlot: "slot-otter" }
  );
  assert.equal(taskToFree.status, 403);

  // 8. Task chat with pending confirmation rejected cleanly (409)
  pool.localTextCache.saveConversationText("slot-mochi", "conv_task_pending", {
    userId: "alice",
    title: "Pending Task",
    mode: "task",
    taskMeta: { pendingConfirmation: true },
    turns: [{ role: "model", markdown: "Confirm?", actionConfirmation: { status: "pending" } }],
  });
  pool.registerConversationOwner("conv_task_pending", { slotId: "slot-mochi", userId: "alice", mode: "task" });
  const taskPendingRes = await postChat(
    { cid: "conv_task_pending", prompt: "Move pending task", mode: "task", model: "neon", migrateToActiveSlot: true },
    { user: "alice", activeSlot: "slot-pudding" }
  );
  assert.equal(taskPendingRes.status, 409);
});
