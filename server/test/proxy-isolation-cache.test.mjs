import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import {
  DIRECT_PROXY_VALUE,
  isDirectProxy,
  normalizeProxyUrl,
  maskProxyUrl,
  parseProxyFields,
  buildProxyUrlFromFields,
  createProxyAgent,
  toChromiumProxyConfig,
} from "../src/proxy-net.mjs";
import { buildSanitizedRelayConfig, updateRelayConfig } from "../src/relay-provider.mjs";
import { createSlotPool, resolveSlotStorageStatePath } from "../src/slot-pool.mjs";
import { createLocalTextCacheStore, sanitizeTurnsForLocalTextCache, rehydrateCachedTurns } from "../src/local-text-cache.mjs";

test("HTTP proxy with IP+port+optional username/password, direct mode & password masking", () => {
  // 1. Direct mode
  assert.equal(normalizeProxyUrl("direct"), DIRECT_PROXY_VALUE);
  assert.equal(isDirectProxy("direct"), true);
  assert.equal(createProxyAgent("direct"), undefined);
  assert.deepEqual(toChromiumProxyConfig("direct"), {
    proxy: undefined,
    resolverRule: "",
    direct: true,
  });

  // 2. HTTP proxy without auth
  const noAuth = buildProxyUrlFromFields({ mode: "http", host: "10.0.0.8", port: "8080" });
  assert.equal(noAuth, "http://10.0.0.8:8080");
  assert.equal(maskProxyUrl(noAuth), "http://10.0.0.8:8080");
  assert.deepEqual(parseProxyFields(noAuth), {
    mode: "http",
    host: "10.0.0.8",
    port: "8080",
    username: "",
    hasPassword: false,
  });
  const chromNoAuth = toChromiumProxyConfig(noAuth);
  assert.deepEqual(chromNoAuth.proxy, { server: "http://10.0.0.8:8080" });

  // 3. HTTP proxy with username & password (special chars encoded, masked on display, split cleanly for Chromium)
  const withAuth = buildProxyUrlFromFields({
    mode: "http",
    host: "203.0.113.5",
    port: "3128",
    username: "alice@corp",
    password: "p@ss:word/1",
  });
  assert.equal(withAuth, "http://alice%40corp:p%40ss%3Aword%2F1@203.0.113.5:3128");
  assert.equal(maskProxyUrl(withAuth), "http://alice%40corp:****@203.0.113.5:3128");
  assert.equal(maskProxyUrl(withAuth).includes("word"), false, "Plaintext proxy password must never appear in masked URL");
  assert.deepEqual(parseProxyFields(withAuth), {
    mode: "http",
    host: "203.0.113.5",
    port: "3128",
    username: "alice@corp",
    hasPassword: true,
  });
  const chromAuth = toChromiumProxyConfig(withAuth);
  assert.deepEqual(chromAuth.proxy, {
    server: "http://203.0.113.5:3128",
    username: "alice@corp",
    password: "p@ss:word/1",
  });

  // 4. Relay config store round-trip with keepExistingProxyPassword and clearProxyPassword
  const kv = new Map([
    ["relay_secret", crypto.randomBytes(32).toString("hex")],
    ["default_proxy", "direct"],
  ]);
  const store = {
    getConfig: (k, fb = "") => (kv.has(k) ? kv.get(k) : fb),
    setConfig: (k, v) => kv.set(k, String(v)),
    getAllConfig: () => Object.fromEntries(kv.entries()),
  };

  const c1 = updateRelayConfig(
    { proxyMode: "http", proxyHost: "198.51.100.7", proxyPort: "8888", proxyUsername: "u1", proxyPassword: "secret-pass" },
    { store }
  );
  assert.equal(c1.defaultProxy, "http://u1:****@198.51.100.7:8888");
  assert.equal(c1.proxyConfig.hasPassword, true);
  assert.equal(kv.get("default_proxy"), "http://u1:secret-pass@198.51.100.7:8888");

  // Re-saving without password preserves stored password
  const c2 = updateRelayConfig(
    { proxyMode: "http", proxyHost: "198.51.100.7", proxyPort: "8888", proxyUsername: "u1", keepExistingProxyPassword: true },
    { store }
  );
  assert.equal(c2.proxyConfig.hasPassword, true);
  assert.equal(kv.get("default_proxy"), "http://u1:secret-pass@198.51.100.7:8888");

  // Clearing password switches cleanly to no-password auth / unauthenticated
  const c3 = updateRelayConfig(
    { proxyMode: "http", proxyHost: "198.51.100.7", proxyPort: "8888", proxyUsername: "", clearProxyPassword: true },
    { store }
  );
  assert.equal(c3.defaultProxy, "http://198.51.100.7:8888");
  assert.equal(c3.proxyConfig.hasPassword, false);
  assert.equal(kv.get("default_proxy"), "http://198.51.100.7:8888");

  // Sanitized display never leaks password
  const disp = buildSanitizedRelayConfig(null, { store });
  assert.equal(disp.proxyConfig.host, "198.51.100.7");
});

test("Shared single-browser multi-context reuse isolates multiple Google slots & persists storage-state.json", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-shared-browser-"));
  const db = new DatabaseSync(path.join(tmpDir, "control.db"));
  db.exec(`
    CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE gemini_slots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      proxy_override TEXT NOT NULL DEFAULT '',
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
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO system_config(key, value) VALUES (?, ?)").run("default_proxy", "http://u1:p1@127.0.0.1:8888");
  const now = new Date().toISOString();
  const profA = path.join(tmpDir, "slots", "slot-a", "profile");
  const profB = path.join(tmpDir, "slots", "slot-b", "profile");
  fs.mkdirSync(profA, { recursive: true });
  fs.mkdirSync(profB, { recursive: true });
  db.prepare(
    "INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, '', 1, '', ?, ?, ?)"
  ).run("slot-a", "Slot A", profA, now, now);
  db.prepare(
    "INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, '', 1, '', ?, ?, ?)"
  ).run("slot-b", "Slot B", profB, now, now);

  // Pre-seed storage-state.json for slot-a to test auto-login hydration
  const stateA = resolveSlotStorageStatePath(profA);
  fs.writeFileSync(
    stateA,
    JSON.stringify({ cookies: [{ name: "__Secure-1PSID", value: "fake-psid-value-12345", domain: ".google.com", path: "/" }], origins: [] })
  );

  let browserLaunches = 0;
  const createdContexts = [];
  const fakeBrowser = {
    isConnected: () => true,
    process: () => ({ pid: 42424 }),
    contexts: () => createdContexts.filter((c) => !c._closed),
    on: () => {},
    close: async () => {
      for (const c of createdContexts) c._closed = true;
    },
    newContext: async (opts) => {
      const ctx = {
        _closed: false,
        _opts: opts,
        browser: () => fakeBrowser,
        addInitScript: async () => {},
        on: () => {},
        cookies: async () => [{ name: "__Secure-1PSID", value: "psid-live-abcdef123456", domain: ".google.com", path: "/" }],
        storageState: async ({ path: outPath }) => {
          fs.writeFileSync(outPath, JSON.stringify({ cookies: [{ name: "__Secure-1PSID", value: "psid-saved" }], origins: [] }));
        },
        pages: () => [],
        newPage: async () => ({
          isClosed: () => false,
          setDefaultTimeout: () => {},
          on: () => {},
          goto: async () => {},
          waitForSelector: async () => {},
          url: () => "https://gemini.google.com/app",
        }),
        close: async () => {
          ctx._closed = true;
        },
      };
      createdContexts.push(ctx);
      return ctx;
    },
  };

  const pool = createSlotPool({
    db,
    cacheBaseDir: path.join(tmpDir, "shm"),
    sharedBrowser: true,
    launchBrowserFn: async (opts) => {
      browserLaunches += 1;
      assert.deepEqual(opts.proxy, { server: "http://per-context" });
      return fakeBrowser;
    },
  });

  try {
    const rtA = pool.getSlotRuntime("slot-a");
    const rtB = pool.getSlotRuntime("slot-b");
    await Promise.all([rtA.ensureReady(), rtB.ensureReady()]);

    assert.equal(browserLaunches, 1, "Multiple Google slots must reuse ONE single shared Chromium process!");
    assert.equal(createdContexts.length, 2, "Each Google account slot must receive its own isolated BrowserContext");
    const optsA = createdContexts.find((c) => c._opts.storageState === stateA)?._opts;
    assert.ok(optsA, "Slot A must auto-load persisted storage-state.json");
    assert.deepEqual(optsA.proxy, { server: "http://127.0.0.1:8888", username: "u1", password: "p1" });

    // Status snapshot must mask proxy password!
    const snapA = rtA.getStatusSnapshot();
    assert.equal(snapA.effectiveProxy, "http://u1:****@127.0.0.1:8888");
    assert.equal(snapA.browserPid, 42424);

    // Changing global proxy in DB & reloading slots must recycle contexts onto the new proxy
    db.prepare("UPDATE system_config SET value = ? WHERE key = 'default_proxy'").run("direct");
    await pool.reloadSlots();
    assert.equal(rtA.context, null, "Global proxy change must recycle running slot context");
    assert.ok(fs.existsSync(resolveSlotStorageStatePath(profB)), "Slot B storage-state.json must be auto-saved on recycle");

    // Priority queue: high-priority interactive chat jumps ahead of queued low-priority background tasks,
    // while keeping strict FIFO ordering within the same priority tier.
    const execOrder = [];
    let releaseBlocker;
    const blockerDone = new Promise((r) => {
      releaseBlocker = r;
    });
    const pBlock = rtA.enqueue(async () => {
      execOrder.push("running");
      await blockerDone;
    });
    const pLow1 = rtA.enqueue(async () => execOrder.push("low-1"), { priority: "low" });
    const pLow2 = rtA.enqueue(async () => execOrder.push("low-2"), { priority: "low" });
    const pNorm = rtA.enqueue(async () => execOrder.push("normal-1"));
    const pHigh1 = rtA.enqueue(async () => execOrder.push("high-1"), { priority: "high" });
    const pHigh2 = rtA.enqueue(async () => execOrder.push("high-2"), { priority: "high" });
    releaseBlocker();
    await Promise.all([pBlock, pLow1, pLow2, pNorm, pHigh1, pHigh2]);
    assert.deepEqual(execOrder, ["running", "high-1", "high-2", "normal-1", "low-1", "low-2"]);
  } finally {
    await pool.shutdownAll();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("LocalTextCacheStore persists text-only conversations, strips binary/data URLs, re-signs media tokens & isolates users", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-text-cache-"));
  const db = new DatabaseSync(path.join(tmpDir, "control.db"));
  try {
    const store = createLocalTextCacheStore(db, { enabled: true });
    assert.equal(store.enabled, true);

    store.saveConversationList("slot-1", {
      items: [{ cid: "abc123", title: "Bilibili 热点", pinned: false }],
      pinnedItems: [{ cid: "pin999", title: "置顶对话", pinned: true }],
    });
    const list = store.getConversationList("slot-1");
    assert.equal(list.items.length, 1);
    assert.equal(list.pinnedItems.length, 1);
    assert.equal(list.fromLocalTextCache, true);

    const mediaUrlMap = new Map([
      ["med_1", { url: "https://lh3.googleusercontent.com/gg/sample-img", kind: "image", filename: "shot.png", mimeType: "image/png" }],
    ]);
    const saved = store.saveConversationText("slot-1", "abc123", {
      userId: "user-A",
      title: "Bilibili 热点",
      turns: [
        { turnIndex: 0, role: "user", markdown: "看看热点" },
        {
          turnIndex: 1,
          role: "model",
          markdown: "今日热点表格内容",
          thinking: { title: "完成思考", text: "检索过程", steps: [{ label: "打开 B 站" }], durationSec: 4 },
          media: [{ mediaId: "med_1", kind: "image", name: "shot.png", streamUrl: "data:image/png;base64,AAAA" }],
          generatedFiles: [
            {
              name: "report.zip",
              sizeLabel: "2.0 MB",
              downloadHref: "https://googleusercontent.com/dl/report.zip",
              previewTable: { headers: ["City", "Temp"], rows: [["SH", "24"]], totalRows: 1 },
            },
          ],
          richCards: [
            { title: "卡片", thumbnailUrl: "data:image/jpeg;base64,BBBB" },
            {
              type: "youtube",
              title: "金门大桥",
              url: "https://www.youtube.com/watch?v=abc123def45",
              thumbnailUrl: "https://i.ytimg.com/vi/abc123def45/hqdefault.jpg",
            },
          ],
        },
      ],
      taskMeta: { hasComputerUse: true, planStatusText: "Complete" },
      mediaUrlMap,
    });
    assert.equal(saved, true);

    // Ensure ZERO base64 data URLs were written into SQLite
    const rawRow = db.prepare("SELECT turns_json FROM cached_conversation_texts WHERE slot_id='slot-1' AND cid='abc123'").get();
    assert.equal(rawRow.turns_json.includes("data:image/"), false, "Local text cache must NEVER write base64 blobs to disk");

    const fakeRuntime = {
      slotId: "slot-1",
      signMediaToken: (uid, meta) => `/api/gemini/media/signed_${uid}_${encodeURIComponent(meta.filename)}`,
    };

    // User A reads cleanly with freshly re-signed media streamUrl, richCard thumbnail, previewTable, and NO leaked _upstreamUrl
    const convA = store.getConversationForUser("slot-1", "abc123", { userId: "user-A", runtime: fakeRuntime });
    assert.ok(convA);
    assert.equal(convA.fromLocalTextCache, true);
    assert.equal(convA.turns[1].markdown, "今日热点表格内容");
    assert.equal(convA.turns[1].media[0].streamUrl, "/api/gemini/media/signed_user-A_shot.png");
    assert.equal("_upstreamUrl" in convA.turns[1].media[0], false, "Must never leak _upstreamUrl to client JSON");
    assert.equal(convA.turns[1].generatedFiles[0].name, "report.zip");
    assert.deepEqual(convA.turns[1].generatedFiles[0].previewTable, {
      headers: ["City", "Temp"],
      rows: [["SH", "24"]],
      totalRows: 1,
    });
    assert.equal(convA.turns[1].richCards[1].streamThumbnailUrl, "/api/gemini/media/signed_user-A_thumbnail.jpg");

    // Non-blocking interactive cards (follow_up / scheduled_task) must NOT set pendingConfirmation=true on append
    const appendedOk = store.appendChatTurnText("slot-1", "sched999", {
      userId: "user-A",
      prompt: "创建定时任务",
      mode: "task",
      model: "neon",
      modelTurn: {
        role: "model",
        markdown: "已为你创建定时任务",
        interactiveCards: [
          { cardId: "ic_1", kind: "scheduled_task", status: "resolved", nonBlocking: true, title: "每周汇报", body: "每周" },
          { cardId: "ic_2", kind: "follow_up", status: "pending", nonBlocking: true, title: "继续？", actions: [{ label: "Yes" }] },
        ],
      },
    });
    assert.equal(appendedOk, true);
    const convSched = store.getConversationForUser("slot-1", "sched999", { userId: "user-A", runtime: fakeRuntime });
    assert.equal(convSched.taskMeta.pendingConfirmation, false);
    assert.equal(convSched.turns[1].interactiveCards.length, 2);
    store.deleteConversation("slot-1", "sched999");

    // User B on the SAME slot MUST NOT access User A's cached text!
    const convB = store.getConversationForUser("slot-1", "abc123", { userId: "user-B", runtime: fakeRuntime });
    assert.equal(convB, null, "Cross-user text cache access must be strictly blocked");

    // Rename & delete sync both text and list cache
    store.updateTitle("slot-1", "abc123", "重命名后的标题");
    assert.equal(store.getConversationForUser("slot-1", "abc123", { userId: "user-A", runtime: fakeRuntime }).title, "重命名后的标题");
    assert.equal(store.getConversationList("slot-1").items[0].title, "重命名后的标题");

    store.deleteConversation("slot-1", "abc123");
    assert.equal(store.getConversationForUser("slot-1", "abc123", { userId: "user-A", runtime: fakeRuntime }), null);
    assert.equal(store.getConversationList("slot-1").items.length, 0);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SlotPool shared-slot isolation & persistent full-Chromium launch options", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-iso-test-"));
  const db = new DatabaseSync(path.join(tmpDir, "control.db"));
  db.exec(`
    CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE gemini_slots (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT DEFAULT '',
      profile_dir TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL, slot_id TEXT, enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE user_conversations (
      slot_id TEXT NOT NULL, cid TEXT NOT NULL, user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (slot_id, cid)
    );
  `);
  const now = Date.now();
  const profShared = path.join(tmpDir, "slot-shared", "profile");
  const profSolo = path.join(tmpDir, "slot-solo", "profile");
  fs.mkdirSync(profShared, { recursive: true });
  fs.mkdirSync(profSolo, { recursive: true });
  db.prepare("INSERT INTO gemini_slots VALUES (?, ?, '', ?, 1, ?, ?)").run("slot-shared", "Shared", profShared, now, now);
  db.prepare("INSERT INTO gemini_slots VALUES (?, ?, '', ?, 1, ?, ?)").run("slot-solo", "Solo", profSolo, now, now);
  db.prepare("INSERT INTO users VALUES (?, ?, 'x', 'admin', ?, 1, ?, ?)").run("u-a", "alice", "slot-shared", now, now);
  db.prepare("INSERT INTO users VALUES (?, ?, 'x', 'user', ?, 1, ?, ?)").run("u-b", "bob", "slot-shared", now, now);
  db.prepare("INSERT INTO users VALUES (?, ?, 'x', 'user', ?, 1, ?, ?)").run("u-c", "carol", "slot-solo", now, now);

  let capturedLaunch = null;
  const fakePage = {
    isClosed: () => false,
    url: () => "https://gemini.google.com/app",
    goto: async () => {},
    evaluate: async () => ({}),
    on: () => {},
  };
  const fakeCtx = {
    pages: () => [fakePage],
    newPage: async () => fakePage,
    addInitScript: async () => {},
    cookies: async () => [],
    storageState: async () => ({ cookies: [], origins: [] }),
    close: async () => {},
    on: () => {},
  };

  const pool = createSlotPool({
    db,
    sharedBrowserMode: false,
    cacheBaseDir: path.join(tmpDir, "shm"),
    configStore: {
      getConfig: (k) => (k === "default_proxy" ? "direct" : null),
      setConfig: () => {},
      getAllConfig: () => ({ default_proxy: "direct" }),
    },
    launchContextFn: async (_dir, opts) => {
      capturedLaunch = opts;
      return fakeCtx;
    },
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 5, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  try {
    assert.equal(pool.isSharedSlot("slot-shared"), true);
    assert.equal(pool.isSharedSlot("slot-solo"), false);

    // Register ownership on shared slot -> bob must get 403 FORBIDDEN on alice's cid and unowned temp cid
    pool.registerConversationOwner("cid_alice_1", { slotId: "slot-shared", userId: "u-a", isTemp: false });
    const rtShared = pool.getSlotRuntime("slot-shared");
    rtShared.markTempSession("temp_unowned_1");
    assert.doesNotThrow(() => pool.assertConversationAccess({ userId: "u-a", slotId: "slot-shared", cid: "cid_alice_1" }));
    assert.throws(
      () => pool.assertConversationAccess({ userId: "u-b", slotId: "slot-shared", cid: "cid_alice_1" }),
      (e) => e.status === 403 && e.code === "FORBIDDEN"
    );
    assert.throws(
      () => pool.assertConversationAccess({ userId: "u-b", slotId: "slot-shared", cid: "temp_unowned_1" }),
      (e) => e.status === 403 && e.code === "FORBIDDEN"
    );

    // Persistent Chromium launch uses full chromium channel + non-Headless UA + WebGL enabled
    await rtShared.ensureReady();
    assert.equal(capturedLaunch.channel, "chromium");
    assert.ok(capturedLaunch.userAgent && !capturedLaunch.userAgent.includes("HeadlessChrome"));
    assert.equal(capturedLaunch.args.includes("--disable-webgl"), false);
  } finally {
    await pool.shutdownAll();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SlotRuntime multi-tab concurrent pool executes distinct chats in parallel with ZERO queueing while serializing same cid", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-multitab-"));
  const db = new DatabaseSync(path.join(tmpDir, "control.db"));
  db.exec(`
    CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE gemini_slots (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, note TEXT DEFAULT '',
      profile_dir TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL, slot_id TEXT, enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE user_conversations (
      slot_id TEXT NOT NULL, cid TEXT NOT NULL, user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (slot_id, cid)
    );
  `);
  const now = Date.now();
  const prof = path.join(tmpDir, "slot-mt", "profile");
  fs.mkdirSync(prof, { recursive: true });
  db.prepare("INSERT INTO gemini_slots VALUES (?, ?, '', ?, 1, ?, ?)").run("slot-mt", "MT", prof, now, now);

  let pageSeq = 0;
  const makePage = () => {
    const id = ++pageSeq;
    let closed = false;
    return {
      __tabId: id,
      isClosed: () => closed,
      close: async () => { closed = true; },
      setDefaultTimeout: () => {},
      url: () => "https://gemini.google.com/app",
      goto: async () => {},
      evaluate: async () => ({}),
      on: () => {},
    };
  };
  const primaryPage = makePage();
  const fakeCtx = {
    pages: () => [primaryPage],
    newPage: async () => makePage(),
    addInitScript: async () => {},
    cookies: async () => [],
    storageState: async () => ({ cookies: [], origins: [] }),
    close: async () => {},
    on: () => {},
  };

  const pool = createSlotPool({
    db,
    sharedBrowserMode: false,
    maxConcurrentTabs: 3,
    cacheBaseDir: path.join(tmpDir, "shm"),
    configStore: {
      getConfig: (k) => (k === "default_proxy" ? "direct" : null),
      setConfig: () => {},
      getAllConfig: () => ({ default_proxy: "direct" }),
    },
    launchContextFn: async () => fakeCtx,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 5, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  try {
    const rt = pool.getSlotRuntime("slot-mt");
    let concurrentNow = 0;
    let maxConcurrentObserved = 0;
    const usedTabIds = new Set();
    let releaseBarrier;
    const barrier = new Promise((r) => { releaseBarrier = r; });

    const runOne = (cid) =>
      rt.runConcurrentPageTask(
        async (scopedRt) => {
          concurrentNow += 1;
          maxConcurrentObserved = Math.max(maxConcurrentObserved, concurrentNow);
          usedTabIds.add(scopedRt.page.__tabId);
          if (concurrentNow === 3) releaseBarrier();
          await barrier;
          concurrentNow -= 1;
          return scopedRt.page.__tabId;
        },
        { cid }
      );

    // 3 distinct chats run SIMULTANEOUSLY across 3 dedicated tabs with ZERO queueing!
    const results = await Promise.all([runOne(""), runOne("cid-a"), runOne("cid-b")]);
    assert.equal(maxConcurrentObserved, 3, "All 3 concurrent chats must run in parallel without FIFO queueing");
    assert.equal(usedTabIds.size, 3, "Each concurrent chat must get its own isolated tab");
    assert.equal(results.length, 3);

    // Same cid MUST still serialize cleanly so two turns on the exact same conversation never race
    const order = [];
    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    const p1 = rt.runConcurrentPageTask(
      async () => {
        order.push("t1-start");
        await firstGate;
        order.push("t1-end");
      },
      { cid: "same-cid" }
    );
    const p2 = rt.runConcurrentPageTask(
      async () => {
        order.push("t2-start");
        order.push("t2-end");
      },
      { cid: "same-cid" }
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(order, ["t1-start"]);
    releaseFirst();
    await Promise.all([p1, p2]);
    assert.deepEqual(order, ["t1-start", "t1-end", "t2-start", "t2-end"]);

    // Mutual exclusion on primary page: legacy enqueue() must NOT touch primary page while runConcurrentPageTask holds it,
    // and runConcurrentPageTask must grab an extra tab immediately when enqueue() holds primary page.
    const mxLog = [];
    let releasePrimary;
    const primaryGate = new Promise((r) => { releasePrimary = r; });
    const concOnPrimary = rt.runConcurrentPageTask(async (scopedRt) => {
      mxLog.push(`conc:${scopedRt.page.__tabId}`);
      await primaryGate;
      mxLog.push("conc:done");
    });
    await new Promise((r) => setTimeout(r, 15));
    const legacyQueued = rt.enqueue(async () => {
      mxLog.push("legacy:start");
      return "legacy-ok";
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(mxLog, ["conc:1"], "Legacy enqueue must wait until primary tab is released");
    releasePrimary();
    await Promise.all([concOnPrimary, legacyQueued]);
    assert.deepEqual(mxLog, ["conc:1", "conc:done", "legacy:start"]);

    // X11 focus lock serializes short foreground submits cleanly and recovers on errors/aborts
    const x11Log = [];
    let releaseX1;
    const x1Gate = new Promise((r) => { releaseX1 = r; });
    const x1 = rt.withX11InputLock(async () => {
      x11Log.push("x1:start");
      await x1Gate;
      x11Log.push("x1:end");
      return "x1-ok";
    });
    const x2 = rt.withX11InputLock(async () => {
      x11Log.push("x2:start");
      return "x2-ok";
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(x11Log, ["x1:start"]);
    releaseX1();
    const [r1, r2] = await Promise.all([x1, x2]);
    assert.equal(r1, "x1-ok");
    assert.equal(r2, "x2-ok");
    assert.deepEqual(x11Log, ["x1:start", "x1:end", "x2:start"]);

    // Bug #5 regression: aborting a queued same-cid task in runConcurrentPageTask rejects immediately instead of hanging
    let releaseBlocker;
    const blockerGate = new Promise((r) => { releaseBlocker = r; });
    const blockingTask = rt.runConcurrentPageTask(
      async () => {
        await blockerGate;
        return "blocker-done";
      },
      { cid: "abort-chain-cid" }
    );
    await new Promise((r) => setTimeout(r, 15));
    const ac = new AbortController();
    const queuedAbortable = rt.runConcurrentPageTask(
      async () => "should-never-run",
      { cid: "abort-chain-cid", signal: ac.signal }
    );
    ac.abort(new Error("user clicked another conversation"));
    await assert.rejects(queuedAbortable, (err) => err?.name === "AbortError" || err?.code === "ABORT_ERR");
    releaseBlocker();
    assert.equal(await blockingTask, "blocker-done");

    // Bug #1 / #2 / #3 / #4 regression: local-text-cache preserves generatedFiles schema, interactiveCards, model/mode, and markConversationStopped
    const cache = createLocalTextCacheStore(db, { enabled: true });
    cache.saveConversationList("slot-mt", {
      items: [{ cid: "conv-cache-regression", title: "新闻热点整理", isGenerating: true, hasTask: true }],
      pinnedItems: [],
    });
    cache.saveConversationText("slot-mt", "conv-cache-regression", {
      userId: "u-cache-1",
      title: "新闻热点整理",
      isGenerating: true,
      hasTask: true,
      model: "neon",
      mode: "task",
      taskMeta: { hasComputerUse: true, planStatusText: "Waiting for your input", pendingConfirmation: true },
      turns: [
        { turnIndex: 0, role: "user", markdown: "整理成 zip 和 doc" },
        {
          turnIndex: 1,
          role: "model",
          markdown: "已整理并等待授权",
          generatedFiles: [
            {
              fileId: "file_0_0",
              fileIndex: 0,
              name: "news_hotspots_2026-12-04",
              filename: "news_hotspots_2026-12-04.zip",
              fileType: "ZIP",
              mimeType: "application/zip",
              downloadUrl: "/api/gemini/conversations/conv-cache-regression/generated-file?turnIndex=1&fileIndex=0",
            },
          ],
          interactiveCards: [
            {
              cardId: "card_0",
              kind: "permission",
              status: "pending",
              title: "Google Drive",
              body: "Allow Google Drive",
              actions: [
                { actionId: "act_0", index: 0, label: "No thanks", variant: "secondary", role: "dismiss", disabled: false },
                { actionId: "act_1", index: 1, label: "Connect", variant: "primary", role: "confirm", disabled: false },
              ],
            },
          ],
          waitingForUser: { active: true, message: "Waiting for your input" },
          goalStatus: { status: "waiting", label: "Waiting for your input" },
        },
      ],
    });

    const cachedBeforeStop = cache.getConversationForUser("slot-mt", "conv-cache-regression", {
      userId: "u-cache-1",
      isAdmin: false,
    });
    assert.ok(cachedBeforeStop, "Cached conversation should be readable by owner");
    assert.equal(cachedBeforeStop.model, "neon");
    assert.equal(cachedBeforeStop.mode, "chat", "legacy task mode must coerce to chat");
    assert.equal(cachedBeforeStop.turns[1].generatedFiles[0].fileType, "ZIP");
    assert.equal(cachedBeforeStop.turns[1].generatedFiles[0].filename, "news_hotspots_2026-12-04.zip");
    assert.equal(cachedBeforeStop.turns[1].generatedFiles[0].fileIndex, 0);
    assert.equal(cachedBeforeStop.turns[1].interactiveCards[0].title, "Google Drive");
    assert.equal(cachedBeforeStop.turns[1].waitingForUser.active, true);

    cache.markConversationStopped("slot-mt", "conv-cache-regression");
    const listAfterStop = cache.getConversationList("slot-mt");
    const stoppedRow = listAfterStop.items.find((i) => i.cid === "conv-cache-regression");
    assert.equal(stoppedRow.isGenerating, false);

    // 7. saveConversationList must NEVER persist isGenerating:true into SQLite disk cache
    cache.saveConversationList("slot-mt", {
      items: [{ cid: "conv-no-spin", title: "测试", isGenerating: true }],
      pinnedItems: [{ cid: "conv-pin-1", title: "置顶", pinned: true, isGenerating: true }],
    });
    const hydratedList = cache.getConversationList("slot-mt");
    assert.equal(hydratedList.items.find((i) => i.cid === "conv-no-spin").isGenerating, false);
    assert.equal(hydratedList.pinnedItems.find((i) => i.cid === "conv-pin-1").isGenerating, false);

    // 8. markConversationStopped must delete incomplete 1-turn [userTurn] placeholders so live fetch heals cleanly
    cache.upsertPendingConversation("slot-mt", "conv-pending-only", {
      userId: "u-cache-1",
      prompt: "写一个冒泡排序",
      mode: "task",
      model: "neon",
    });
    assert.ok(cache.getRawConversationRecord("slot-mt", "conv-pending-only"));
    cache.markConversationStopped("slot-mt", "conv-pending-only");
    assert.equal(cache.getRawConversationRecord("slot-mt", "conv-pending-only"), null);

    // 9. appendChatTurnText must update pinned item title & keep isGenerating:false
    cache.appendChatTurnText("slot-mt", "conv-pin-1", {
      userId: "u-cache-1",
      prompt: "测试置顶追问",
      modelTurn: { role: "model", markdown: "置顶回复完成" },
      model: "neon",
      mode: "chat",
    });
    const listAfterPinnedAppend = cache.getConversationList("slot-mt");
    assert.equal(listAfterPinnedAppend.pinnedItems.find((i) => i.cid === "conv-pin-1").isGenerating, false);
  } finally {
    await pool.shutdownAll();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SlotRuntime.runConcurrentPageTask never double-checks-out primary page when an aborted task is still in-flight", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "g2g-tab-race-"));
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE gemini_slots (
      id TEXT PRIMARY KEY, name TEXT, description TEXT, proxy_override TEXT,
      enabled INTEGER DEFAULT 1, profile_dir TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE users (
      id TEXT PRIMARY KEY, username TEXT, role TEXT, slot_id TEXT
    );
    CREATE TABLE user_conversations (
      slot_id TEXT NOT NULL, cid TEXT NOT NULL, user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (slot_id, cid)
    );
  `);
  const now = new Date().toISOString();
  const prof = path.join(tmpDir, "slot-race", "profile");
  fs.mkdirSync(prof, { recursive: true });
  db.prepare("INSERT INTO gemini_slots VALUES (?, ?, '', '', 1, ?, ?, ?)").run("slot-race", "RaceSlot", prof, now, now);

  let extraTabsCreated = 0;
  let primaryPageRef = null;
  const makeMockPage = (name) => ({
    _name: name,
    isClosed: () => false,
    setDefaultTimeout: () => {},
    url: () => "https://gemini.google.com/app",
    goto: async () => {},
    evaluate: async () => ({}),
    on: () => {},
    close: async () => {},
  });
  primaryPageRef = makeMockPage("primary");
  const fakeCtx = {
    pages: () => [primaryPageRef],
    newPage: async () => {
      extraTabsCreated += 1;
      return makeMockPage(`extra-${extraTabsCreated}`);
    },
    addInitScript: async () => {},
    cookies: async () => [],
    storageState: async () => ({ cookies: [], origins: [] }),
    close: async () => {},
    on: () => {},
  };

  const pool = createSlotPool({
    db,
    sharedBrowserMode: false,
    maxConcurrentTabs: 4,
    cacheBaseDir: path.join(tmpDir, "shm"),
    configStore: {
      getConfig: (k) => (k === "default_proxy" ? "direct" : null),
      setConfig: () => {},
      getAllConfig: () => ({ default_proxy: "direct" }),
    },
    launchContextFn: async () => fakeCtx,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 5, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  try {
    const rt = await pool.getSlotRuntime("slot-race");
    await rt.ensureReady();

    let releaseTaskA;
    const taskACtrl = new AbortController();
    const taskAPromise = rt.runConcurrentPageTask(
      async (scoped) => {
        assert.equal(scoped.page, primaryPageRef);
        await new Promise((r) => {
          releaseTaskA = r;
        });
        return "A-done";
      },
      { signal: taskACtrl.signal, cid: "cid-a" }
    );

    // Wait a tick so Task A has acquired primaryPageRef
    await new Promise((r) => setTimeout(r, 20));
    taskACtrl.abort("USER_SWITCH");
    await assert.rejects(taskAPromise, /USER_SWITCH|aborted/i);

    // Immediately launch Task B while Task A is STILL unsettled on primaryPageRef!
    let pageSeenByB = null;
    await rt.runConcurrentPageTask(
      async (scoped) => {
        pageSeenByB = scoped.page;
        return "B-done";
      },
      { cid: "cid-b" }
    );

    assert.notEqual(
      pageSeenByB,
      primaryPageRef,
      "Task B must NOT collide on primaryPageRef while aborted Task A is still mid-flight"
    );
    assert.ok(extraTabsCreated >= 1, "Task B should transparently get an isolated extra tab");

    // Once Task A finally settles, primaryPageRef becomes reusable again
    releaseTaskA();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(rt._primaryPageInUse, false);
  } finally {
    await pool.shutdownAll();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("local text cache preserves generated-file _upstreamUrl and re-signs streamUrl", () => {
  const upstream = "https://contribution.usercontent.google.com/download/report.docx";
  const { turns: stored, hasMedia } = sanitizeTurnsForLocalTextCache([
    {
      turnIndex: 1,
      role: "model",
      markdown: "done",
      generatedFiles: [{
        fileId: "gfile_1",
        mediaId: "gfile_1",
        fileIndex: 0,
        name: "report",
        filename: "report.docx",
        fileType: "DOCX",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        size: 2048,
        downloadUrl: "/api/gemini/conversations/c1/generated-file?turnIndex=1&fileIndex=0",
        _upstreamUrl: upstream,
      }],
    },
  ]);
  assert.equal(hasMedia, true);
  assert.equal(stored[0].generatedFiles[0]._upstreamUrl, upstream);
  const signCalls = [];
  const { turns: pub } = rehydrateCachedTurns(stored, {
    userId: "u1",
    slotId: "slot-1",
    runtime: {
      slotId: "slot-1",
      signMediaToken: (userId, meta) => {
        signCalls.push({ userId, meta });
        return { streamUrl: "/api/gemini/media/fresh-token" };
      },
    },
  });
  const gf = pub[0].generatedFiles[0];
  assert.equal(gf.streamUrl, "/api/gemini/media/fresh-token");
  assert.equal(gf._upstreamUrl, undefined, "upstream URL must not leak publicly");
  assert.equal(gf.mediaId, "gfile_1");
  assert.equal(gf.filename, "report.docx");
  assert.equal(signCalls[0].meta.kind, "file");
  assert.equal(signCalls[0].meta.url, upstream);
});
