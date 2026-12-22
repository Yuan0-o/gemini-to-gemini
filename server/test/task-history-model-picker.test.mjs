/**
 * Regression tests for Task history continuation model picker (Carbon plan):
 * 1. Jessica/ZZY exact reproducer: pre-6f9aa08 & poisoned-chat Task threads with
 *    `Complete` badge + task steps + `hasComputerUse: false` heal across
 *    user_conversations, logical_conversations, and cached_conversation_texts
 *    without false-positive classifying plain Chat `<model-thoughts>` or Deep Research.
 * 2. Live upstream extraction of unified `/app/<cid>` non-computer-use Task thread
 *    detects Task mode, clears transient `"auto"`, remembers task CID, and prevents
 *    `saveConversationText` from downgrading `"task"` back to `"chat"`.
 * 3. Cross-slot continuation (`originSlotId`) returns the origin slot's `accountTier`
 *    and `originSlotId` for the owner while redacting `originSlotId` on shared reads.
 * 4. Continuation send-path hardening (`POST /api/gemini/chat/stream`) locks
 *    known Task conversations to `mode: "task"` and coerces `"auto"` -> tier Task model.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Workspace-only scratch dir (never /tmp).
const testRoot = fs.mkdtempSync(path.join(__dirname, "..", ".task-picker-test-"));
process.env.DATA_DIR = path.join(testRoot, "data");
process.env.GENERATED_FILE_CACHE_DIR = path.join(testRoot, "file-cache");
process.env.USER_ASSET_DIR = path.join(testRoot, "user-assets");
process.env.ADMIN_INIT_USER = "rootadmin";
process.env.ADMIN_INIT_PASSWORD = "test-admin-password-123";

const express = (await import("express")).default;
const { db, setConfig, ensureIsolationSchema } = await import("../src/db.mjs");
const { replaceAllowed: setUserAllowedSlots } = await import("../src/user-slots.mjs");
const { createSlotPool } = await import("../src/slot-pool.mjs");
const { createConversationMigrationManager } = await import("../src/conversation-migration.mjs");
const { createWorkspaceRouter } = await import("../src/workspace-routes.mjs");
const { createUploadStreamRelay } = await import("../src/upload-stream-relay.mjs");
const { getConversation } = await import("../src/slot-conversations.mjs");
const { hasTaskTurnSignals, parseExplicitChatMode } = await import("../src/task-policy.mjs");

after(() => {
  try {
    fs.rmSync(testRoot, { recursive: true, force: true });
  } catch {}
});

function setupDb() {
  setConfig("relay_secret", "c".repeat(64));
  ensureIsolationSchema(db);
  const now = new Date().toISOString();
  for (const [sid, name, tier] of [
    ["slot-1", "Slot Pro", "pro"],
    ["slot-2", "Slot Ultra", "ultra"],
  ]) {
    const profile = path.join(testRoot, "data", "slots", sid, "profile");
    fs.mkdirSync(profile, { recursive: true });
    db.prepare(
      `INSERT OR IGNORE INTO gemini_slots(id,name,description,enabled,proxy_override,profile_dir,account_tier,task_mode_policy,created_at,updated_at)
       VALUES (?,?,'',1,'',?,?,'enabled',?,?)`
    ).run(sid, name, profile, tier, now, now);
    db.prepare("UPDATE gemini_slots SET account_tier = ?, task_mode_policy = 'enabled' WHERE id = ?").run(tier, sid);
  }
  const addUser = db.prepare(
    `INSERT OR IGNORE INTO users(id,username,password_hash,role,enabled,slot_id,created_at,updated_at)
     VALUES (?,?,'x:y',?,1,?,?,?)`
  );
  addUser.run("u_zzy", "ZZY", "user", "slot-1", now, now);
  addUser.run("u_viewer", "viewer", "user", "slot-1", now, now);
  setUserAllowedSlots(db, "u_zzy", ["slot-1", "slot-2"], "slot-1");
  setUserAllowedSlots(db, "u_viewer", ["slot-1"], "slot-1");
}

describe("Task history continuation model picker — server detection, backfill, cross-slot tier & send hardening", () => {
  let pool;
  let migrationManager;
  let server;
  let base;
  const streamCalls = [];

  before(async () => {
    setupDb();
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

    // Ensure slot runtimes report their persisted tiers
    const rt1 = pool.getSlotRuntime("slot-1", { createIfMissing: true });
    rt1.accountTier = "pro";
    rt1.getAccountTier = () => "pro";
    const rt2 = pool.getSlotRuntime("slot-2", { createIfMissing: true });
    rt2.accountTier = "ultra";
    rt2.getAccountTier = () => "ultra";

    const app = express();
    app.use(
      createWorkspaceRouter({
        db,
        slotPool: pool,
        migrationManager,
        uploadStreamRelay: createUploadStreamRelay({ getSlotContext: (sid) => pool.getSlotContext(sid) }),
        mediaStreamRelay: false,
        requireAuth: (req, _res, next) => {
          const id = String(req.headers["x-test-user"] || "u_zzy");
          const row = db.prepare("SELECT id, username, role, slot_id FROM users WHERE id = ?").get(id);
          req.user = {
            id,
            username: row?.username || id,
            role: row?.role || "user",
            slotId: row?.slot_id || "slot-1",
          };
          next();
        },
        conversationsMod: {
          listConversations: async () => ({ items: [], pinnedItems: [], hasMore: false, nextCursor: null }),
          getConversation: async (_rt, { cid }) => ({
            cid,
            title: `Live ${cid}`,
            mode: "chat",
            turns: [
              { turnIndex: 0, role: "user", markdown: "hi" },
              { turnIndex: 1, role: "model", markdown: "hello" },
            ],
          }),
          refreshMediaTokens: async () => ({ items: [] }),
        },
        chatActionsMod: {
          streamChatMessage: async (runtime, opts, emit) => {
            streamCalls.push({
              slotId: runtime.slotId,
              cid: opts.cid,
              mode: opts.mode,
              model: opts.model,
              prompt: opts.prompt,
            });
            const turn = {
              turnIndex: 2,
              role: "model",
              markdown: "Continued task reply",
              thinking: { title: "Done", text: "", steps: [{ kind: "thought", text: "Executed step" }] },
              goalStatus: { status: "complete", label: "Complete" },
            };
            emit("done", { cid: opts.cid, turn });
            return { cid: opts.cid, turn, hasComputer: false, stopped: false };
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

  async function apiCall(userId, method, route, body) {
    const res = await fetch(base + route, {
      method,
      headers: {
        "x-test-user": userId,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  }

  it("0. pure helpers: parseExplicitChatMode and hasTaskTurnSignals distinguish Task from plain Chat/Deep Research", () => {
    assert.equal(parseExplicitChatMode("task"), "task");
    assert.equal(parseExplicitChatMode("agent"), "task");
    assert.equal(parseExplicitChatMode("chat"), "chat");
    assert.equal(parseExplicitChatMode(""), "");
    assert.equal(parseExplicitChatMode(null), "");

    // Plain Chat with <model-thoughts> (thinking.text, empty steps) + Deep Research + ordinary file: NOT Task
    const plainChatTurns = [
      { turnIndex: 0, role: "user", markdown: "Explain gravity" },
      {
        turnIndex: 1,
        role: "model",
        markdown: "Gravity is...",
        thinking: { title: "Thinking", text: "Let me think step by step...", steps: [] },
        deepResearchPlan: { steps: [{ title: "Search papers" }] },
        generatedFiles: [{ filename: "report.docx", source: "code_execution" }],
      },
    ];
    assert.equal(hasTaskTurnSignals(plainChatTurns, { hasComputerUse: false, planStatusText: "", mode: "chat" }), false);

    // Task with goalStatus Complete + thinking.steps (no computer use): IS Task
    const taskTurns = [
      { turnIndex: 0, role: "user", markdown: "Run report task" },
      {
        turnIndex: 1,
        role: "model",
        markdown: "Done.",
        thinking: { title: "Thinking", text: "", steps: [{ kind: "thought", text: "Step 1" }] },
        goalStatus: { status: "complete", label: "Complete" },
      },
    ];
    assert.equal(hasTaskTurnSignals(taskTurns, { hasComputerUse: false, planStatusText: "", mode: "chat" }), true);
    assert.equal(
      hasTaskTurnSignals([{ role: "model", generatedFiles: [{ filename: "out.xlsx", source: "artifact" }] }], null),
      true
    );
  });

  it("1. Jessica/ZZY reproducer: ensureIsolationSchema heals pre-6f9aa08 & poisoned-chat Task rows without false positives", async () => {
    const nowMs = Date.now();
    const taskTurnsJson = JSON.stringify([
      { turnIndex: 0, role: "user", markdown: "Build weekly summary" },
      {
        turnIndex: 1,
        role: "model",
        markdown: "Summary ready.",
        thinking: { title: "Steps", text: "", steps: [{ kind: "thought", text: "Step 1" }] },
        goalStatus: { status: "complete", label: "Complete" },
      },
    ]);
    const poisonedMetaJson = JSON.stringify({
      hasComputerUse: false,
      planStatusText: "",
      pendingConfirmation: false,
      mode: "chat",
      model: "auto",
    });

    // Seed pre-6f9aa08 Task row (mode = '') AND poisoned Task row (mode = 'chat', upstream_rank = 3)
    for (const [cid, initMode, rank] of [
      ["zzy_task_pre6f9", "", 5],
      ["zzy_task_poisoned", "chat", 3],
    ]) {
      db.prepare(
        `INSERT OR REPLACE INTO user_conversations
          (slot_id, cid, user_id, created_at, updated_at, title, is_pinned, last_message_at, snippet, local_conv_id, source, upstream_rank, upstream_rank_synced_at, mode)
         VALUES ('slot-1', ?, 'u_zzy', ?, ?, ?, 0, ?, 'Summary ready.', ?, 'platform', ?, ?, ?)`
      ).run(cid, nowMs - 20_000, nowMs - 10_000, `Task ${cid}`, nowMs - 10_000, cid, rank, nowMs - 5_000, initMode);

      db.prepare(
        `INSERT OR REPLACE INTO cached_conversation_texts
          (slot_id, cid, user_id, title, turns_json, task_meta_json, has_media, synced_at, updated_at, search_text)
         VALUES ('slot-1', ?, 'u_zzy', ?, ?, ?, 0, ?, ?, 'Summary ready.')`
      ).run(cid, `Task ${cid}`, taskTurnsJson, poisonedMetaJson, nowMs - 10_000, nowMs - 10_000);

      db.prepare(
        `INSERT OR REPLACE INTO logical_conversations
          (local_conv_id, owner_user_id, title, active_slot_id, active_slot_name, upstream_conv_id, migration_gen, pinned, mode, model, created_at, updated_at)
         VALUES (?, 'u_zzy', ?, 'slot-1', 'Slot Pro', ?, 0, 0, 'chat', 'auto', ?, ?)`
      ).run(cid, `Task ${cid}`, cid, nowMs - 20_000, nowMs - 10_000);
    }

    // Seed a plain Chat row with <model-thoughts> (must NOT become 'task')
    const plainChatTurnsJson = JSON.stringify([
      { turnIndex: 0, role: "user", markdown: "Plain question" },
      {
        turnIndex: 1,
        role: "model",
        markdown: "Plain answer",
        thinking: { title: "Thinking", text: "Just a chat thought", steps: [] },
        deepResearchPlan: { steps: [{ title: "Research step" }] },
      },
    ]);
    db.prepare(
      `INSERT OR REPLACE INTO user_conversations
        (slot_id, cid, user_id, created_at, updated_at, title, is_pinned, last_message_at, snippet, local_conv_id, source, upstream_rank, upstream_rank_synced_at, mode)
       VALUES ('slot-1', 'zzy_plain_chat', 'u_zzy', ?, ?, 'Plain Chat', 0, ?, 'Plain answer', 'zzy_plain_chat', 'platform', 0, ?, 'chat')`
    ).run(nowMs - 15_000, nowMs - 12_000, nowMs - 12_000, nowMs - 5_000);
    db.prepare(
      `INSERT OR REPLACE INTO cached_conversation_texts
        (slot_id, cid, user_id, title, turns_json, task_meta_json, has_media, synced_at, updated_at, search_text)
       VALUES ('slot-1', 'zzy_plain_chat', 'u_zzy', 'Plain Chat', ?, ?, 0, ?, ?, 'Plain answer')`
    ).run(plainChatTurnsJson, JSON.stringify({ hasComputerUse: false, planStatusText: "", mode: "chat", model: "auto" }), nowMs - 12_000, nowMs - 12_000);

    // Run idempotent startup migration
    ensureIsolationSchema(db);

    for (const cid of ["zzy_task_pre6f9", "zzy_task_poisoned"]) {
      const uc = db.prepare("SELECT mode, upstream_rank, upstream_rank_synced_at FROM user_conversations WHERE slot_id = 'slot-1' AND cid = ?").get(cid);
      assert.equal(uc.mode, "task", `${cid} user_conversations.mode healed to task`);
      assert.equal(uc.upstream_rank, null, `${cid} upstream_rank cleared for chronological interleaving`);
      assert.equal(uc.upstream_rank_synced_at, 0, `${cid} upstream_rank_synced_at cleared`);

      const lc = db.prepare("SELECT mode, model FROM logical_conversations WHERE local_conv_id = ?").get(cid);
      assert.equal(lc.mode, "task", `${cid} logical_conversations.mode healed to task`);
      assert.equal(lc.model, "", `${cid} poisoned model='auto' cleared`);

      const cc = db.prepare("SELECT task_meta_json FROM cached_conversation_texts WHERE slot_id = 'slot-1' AND cid = ?").get(cid);
      const parsedMeta = JSON.parse(cc.task_meta_json);
      assert.equal(parsedMeta.mode, "task", `${cid} cached taskMeta.mode healed to task`);
      assert.equal(parsedMeta.model, undefined, `${cid} cached taskMeta poisoned model='auto' removed`);
    }

    const plainUc = db.prepare("SELECT mode FROM user_conversations WHERE slot_id = 'slot-1' AND cid = 'zzy_plain_chat'").get();
    assert.equal(plainUc.mode, "chat", "Plain chat with model-thoughts & deep research must NOT be misclassified as task");

    // Verify GET /api/gemini/conversations and GET /api/gemini/conversations/:cid
    const listRes = await apiCall("u_zzy", "GET", "/api/gemini/conversations");
    assert.equal(listRes.status, 200);
    const items = listRes.json.items || [];
    const preItem = items.find((i) => i.cid === "zzy_task_pre6f9");
    const poisItem = items.find((i) => i.cid === "zzy_task_poisoned");
    const chatItem = items.find((i) => i.cid === "zzy_plain_chat");
    assert.equal(preItem?.mode, "task");
    assert.equal(preItem?.hasTask, true);
    assert.equal(poisItem?.mode, "task");
    assert.equal(poisItem?.hasTask, true);
    assert.equal(chatItem?.mode, "chat");
    assert.equal(chatItem?.hasTask, false);

    const detailRes = await apiCall("u_zzy", "GET", "/api/gemini/conversations/zzy_task_poisoned");
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.json.mode, "task");
    assert.equal(detailRes.json.taskMeta?.mode, "task");
    assert.notEqual(detailRes.json.model, "auto");
    assert.equal(detailRes.json.model, "neon", "Pro slot coerces Task model to neon");
    assert.equal(detailRes.json.accountTier, "pro");
    assert.equal(detailRes.json.originSlotId, "slot-1");
  });

  it("2. Live upstream extraction of unified /app/<cid> non-computer-use Task thread + monotonic localTextCache", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.route("https://gemini.google.com/**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html>
            <html>
              <head><title>Weekly Task - Google Gemini</title></head>
              <body>
                <user-query><div class="query-text">Compile Q4 report</div></user-query>
                <model-response>
                  <spark-thinking-steps>
                    <div class="thinking-header clickable" aria-expanded="true">Steps</div>
                    <div class="thinking-step"><div class="step-text">Gathering numbers</div></div>
                  </spark-thinking-steps>
                  <div class="markdown"><p>Report compiled.</p></div>
                  <remy-goal-status-footer data-test-id="remy-goal-status-footer">Complete</remy-goal-status-footer>
                </model-response>
                <input-area-v2>
                  <button data-test-id="bard-mode-menu-button">Auto</button>
                </input-area-v2>
              </body>
            </html>`,
        });
      });
      await page.goto("https://gemini.google.com/app/task_unified_1", { waitUntil: "domcontentloaded" });

      const knownTasks = new Set();
      const fakeRt = {
        slotId: "slot-1",
        page,
        isKnownTaskCid: (c) => knownTasks.has(c),
        rememberTaskCid: (c) => knownTasks.add(c),
        ensureReady: async () => {},
        runExclusive: async (fn) => fn(),
        runSerialized: async (fn) => fn(),
        isConversationOwnedByUser: () => true,
        isConversationDeleted: () => false,
      };

      const extracted = await getConversation(fakeRt, {
        userId: "u_zzy",
        cid: "task_unified_1",
        force: true,
      });

      assert.equal(extracted.mode, "task", "Unified /app/<cid> with spark-thinking-steps + Complete footer detected as task");
      assert.equal(extracted.taskMeta?.mode, "task");
      assert.equal(extracted.model, undefined, "Transient 'Auto' pill cleared on Task conversation");
      assert.equal(knownTasks.has("task_unified_1"), true, "rememberTaskCid registered");

      // Save to localTextCache, then attempt background overwrite with mode='chat', model='auto'
      pool.localTextCache.saveConversationText("slot-1", "task_unified_1", {
        userId: "u_zzy",
        title: extracted.title,
        turns: extracted.turns,
        taskMeta: extracted.taskMeta,
        model: "neon",
        mode: "task",
      });
      pool.localTextCache.saveConversationText("slot-1", "task_unified_1", {
        userId: "u_zzy",
        title: extracted.title,
        turns: [{ turnIndex: 0, role: "user", markdown: "Compile Q4 report" }, { turnIndex: 1, role: "model", markdown: "Report compiled." }],
        taskMeta: { hasComputerUse: false, planStatusText: "", mode: "chat" },
        model: "auto",
        mode: "chat",
      });

      const cached = pool.localTextCache.getConversationForUser("slot-1", "task_unified_1", {
        userId: "u_zzy",
      });
      assert.equal(cached.mode, "task", "Monotonic cache refuses chat downgrade");
      assert.equal(cached.taskMeta.mode, "task");
      assert.equal(cached.model, "neon", "Auto must not overwrite prior Task model neon");
    } finally {
      await browser.close();
    }
  });

  it("3. Cross-slot origin tier on GET /conversations/:cid & share-link redaction of originSlotId", async () => {
    const nowMs = Date.now();
    const cid = "zzy_ultra_task";
    db.prepare(
      `INSERT OR REPLACE INTO user_conversations
        (slot_id, cid, user_id, created_at, updated_at, title, is_pinned, last_message_at, snippet, local_conv_id, source, mode)
       VALUES ('slot-2', ?, 'u_zzy', ?, ?, 'Ultra Task', 0, ?, 'Ultra done', ?, 'platform', 'task')`
    ).run(cid, nowMs - 5_000, nowMs - 2_000, nowMs - 2_000, cid);

    pool.localTextCache.saveConversationText("slot-2", cid, {
      userId: "u_zzy",
      title: "Ultra Task",
      turns: [
        { turnIndex: 0, role: "user", markdown: "Deep ultra task" },
        {
          turnIndex: 1,
          role: "model",
          markdown: "Completed on Ultra",
          thinking: { title: "Steps", text: "", steps: [{ kind: "thought", text: "Analyzed" }] },
          goalStatus: { status: "complete", label: "Complete" },
        },
      ],
      taskMeta: { hasComputerUse: false, planStatusText: "Complete", mode: "task" },
      model: "carbon",
      mode: "task",
    });

    // ZZY's active slot is slot-1 (pro), while zzy_ultra_task lives on slot-2 (ultra)
    const ownerRes = await apiCall("u_zzy", "GET", `/api/gemini/conversations/${cid}`);
    assert.equal(ownerRes.status, 200);
    assert.equal(ownerRes.json.mode, "task");
    assert.equal(ownerRes.json.originSlotId, "slot-2");
    assert.equal(ownerRes.json.accountTier, "ultra");
    assert.equal(ownerRes.json.model, "carbon");

    // Create an internal share token and inspect shared-read response
    const shareToken = "tok_ultra_share_12345";
    db.prepare(
      `INSERT OR REPLACE INTO shared_internal_conversations(slot_id, cid, owner_user_id, created_at, share_token, revoked_at)
       VALUES ('slot-2', ?, 'u_zzy', ?, ?, NULL)`
    ).run(cid, nowMs, shareToken);

    const sharedRes = await apiCall("u_viewer", "GET", `/api/gemini/conversations/${cid}?shareToken=${shareToken}`);
    assert.equal(sharedRes.status, 200);
    assert.equal(sharedRes.json.readOnlyShared, true);
    assert.equal(sharedRes.json.mode, "task");
    assert.equal(sharedRes.json.accountTier, "ultra");
    assert.equal(sharedRes.json.originSlotId, undefined, "Shared read must never leak originSlotId");
  });

  it("4. Continuation send-path hardening: stale mode='chat', model='auto' on known Task thread locks to task + coerced Ultra model", async () => {
    streamCalls.length = 0;
    const res = await apiCall("u_zzy", "POST", "/api/gemini/chat/stream", {
      cid: "zzy_ultra_task",
      mode: "chat",
      model: "auto",
      prompt: "continue with step 2",
    });
    assert.equal(res.status, 200);
    assert.equal(streamCalls.length, 1);
    assert.equal(streamCalls[0].slotId, "slot-2", "Routes continuation to origin slot-2");
    assert.equal(streamCalls[0].cid, "zzy_ultra_task");
    assert.equal(streamCalls[0].mode, "task", "Server forces mode='task' on known Task continuation");
    assert.equal(streamCalls[0].model, "carbon", "Server coerces 'auto' to Ultra Task model 'carbon'");

    const uc = db.prepare("SELECT mode FROM user_conversations WHERE slot_id = 'slot-2' AND cid = 'zzy_ultra_task'").get();
    assert.equal(uc.mode, "task", "user_conversations.mode remains 'task'");
    const lc = db.prepare("SELECT mode FROM logical_conversations WHERE local_conv_id = 'zzy_ultra_task'").get();
    assert.equal(lc.mode, "task", "logical_conversations.mode remains 'task'");
  });
});
