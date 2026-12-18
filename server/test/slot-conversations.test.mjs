import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, "..");

// Strictly isolate DATA_DIR before dynamically importing any server module (NEVER touch production control.db)
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-m03-conv-test-"));
process.env.DATA_DIR = tmpDataDir;
process.env.ADMIN_INIT_PASSWORD = "M03-Isolated-Test-Password-2026!";

const { chromium } = await import("playwright");
const relay = await import("../src/relay-provider.mjs");
const conv = await import("../src/slot-conversations.mjs");

function formatBatchExecuteFrame(rpcId, payloadObj, errorBlock = null) {
  const payloadStr = payloadObj === null ? null : JSON.stringify(payloadObj);
  const entry = errorBlock !== null ? ["wrb.fr", rpcId, null, null, null, errorBlock] : ["wrb.fr", rpcId, payloadStr, null, null, null, "generic"];
  const body = JSON.stringify([entry]);
  return `)]}'\n\n${body.length}\n${body}\n`;
}

function extractTokenFromStreamUrl(streamUrl) {
  assert.equal(typeof streamUrl, "string");
  assert.ok(streamUrl.startsWith("/api/gemini/media/"), `Expected /api/gemini/media/ prefix, got: ${streamUrl}`);
  const withoutPrefix = streamUrl.slice("/api/gemini/media/".length).split("?")[0];
  return decodeURIComponent(withoutPrefix);
}

async function createOfflineTestPage(browser) {
  const context = await browser.newContext();
  // Deterministic offline sandbox: abort external image/video/audio subresource fetches outside mocked gemini.google.com
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (!/^https?:/i.test(url)) {
      return route.continue();
    }
    if (url.startsWith("https://gemini.google.com/")) {
      return route.fallback();
    }
    return route.abort("blockedbyclient");
  });
  const page = await context.newPage();
  return { context, page };
}

function buildMockRuntime(page, { slotId = "slot-m03-test", allowedUserIds = null } = {}) {
  const invalidatedCids = [];
  const markedTempIds = new Set();
  const signCalls = [];
  const convCache = new Map();
  let loginLocked = false;
  let queueTail = Promise.resolve();

  const runtime = {
    slotId,
    page,
    context: page.context(),
    convCache,
    allowedUserIds,
    invalidatedCids,
    markedTempIds,
    signCalls,
    getProxyUrl: () => "socks5h://127.0.0.1:10808",
    ensureReady: async () => true,
    enqueue: (taskFn) => {
      const run = queueTail.then(() => taskFn());
      queueTail = run.catch(() => {});
      return run;
    },
    getGoogleCookieHeader: async () => "",
    signMediaToken: (userId, meta) => {
      signCalls.push({ userId, meta });
      return relay.signMediaToken({
        userId,
        slotId: meta?.slotId || slotId,
        url: meta?.url,
        kind: meta?.kind || "image",
        filename: meta?.filename,
        mimeType: meta?.mimeType,
      });
    },
    registerAbort: () => {},
    abortRequest: () => false,
    clearAbort: () => {},
    invalidateConvCache: (cid) => {
      invalidatedCids.push(cid);
      conv.invalidateConversationCache(runtime, cid);
    },
    markTempSession: (tempId) => {
      markedTempIds.add(conv.normalizeCid(tempId));
    },
    isTempSession: (cid) => markedTempIds.has(conv.normalizeCid(cid)),
    isLoginLocked: () => loginLocked,
    setLoginLocked: (v) => {
      loginLocked = Boolean(v);
    },
  };

  return runtime;
}

describe("M03 slot-conversations engine", () => {
  let browser;

  before(async () => {
    browser = await chromium.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        ...(process.platform === "linux" && process.arch === "arm64" ? ["--no-zygote"] : []),
      ],
    });
  });

  after(async () => {
    if (browser) {
      await browser.close().catch(() => {});
    }
    try {
      fs.rmSync(tmpDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows 上 SQLite WAL/Playwright 句柄延迟释放时允许静默忽略临时目录清理错误
    }
  });

  test("pure helpers: normalizeCid, cursor encode/decode, and parseMaZiqcResponse", () => {
    assert.equal(conv.normalizeCid("  c_abc_123  "), "abc_123");
    assert.equal(conv.normalizeCid("xyz987"), "xyz987");
    assert.equal(conv.normalizeCid(""), "");

    const encoded = conv.encodeConversationCursor({
      mode: "rpc",
      token: "tok_page_2",
      offset: 15,
      query: "Quantum",
    });
    assert.ok(encoded.startsWith("cur_v1_"));
    assert.deepEqual(conv.decodeConversationCursor(encoded), {
      mode: "rpc",
      token: "tok_page_2",
      offset: 15,
      query: "Quantum",
    });
    assert.deepEqual(conv.decodeConversationCursor("raw_upstream_tok_99"), {
      mode: "rpc",
      token: "raw_upstream_tok_99",
      offset: 0,
      query: "",
    });
    assert.equal(conv.decodeConversationCursor(""), null);
    assert.equal(conv.decodeConversationCursor("cur_v1_invalid!@#"), null);

    const parsed = conv.parseMaZiqcResponse([
      [
        ["c_pin01", "Pinned Architecture", null, null, null, [1732800000, 0], true],
        ["c_reg01", "Google Account: leak@example.com", null, null, null, [1732800100, 500000000]],
        ["c_reg02", "Regular Topic", null, null, null, [1732800200, 0]],
      ],
      "next_tok_abc",
      [["c_pin02", "Pinned From Section 2"]],
    ]);

    assert.equal(parsed.nextToken, "next_tok_abc");
    assert.deepEqual(
      parsed.pinnedRows.map((r) => r.cid),
      ["pin02", "pin01"]
    );
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0].cid, "reg01");
    assert.equal(parsed.rows[0].title, "Untitled Chat");
    assert.equal(parsed.rows[0].updatedAt, 1732800100500);
    assert.equal(parsed.rows[1].cid, "reg02");
  });

  test("listConversations: >40 multi-page MaZiqc cursor stitching, pinned preservation, keyword search, empty zero-throw & DOM scroll fallback", async () => {
    const { context, page } = await createOfflineTestPage(browser);

    // Build 65 conversations: 3 pinned + 62 regular across 3 RPC pages (22 + 25 + 15)
    const pinnedState = new Map([
      ["pin_001", { cid: "pin_001", title: "Pinned Quantum Guide", pinned: true }],
      ["pin_002", { cid: "pin_002", title: "Pinned Deployment Checklist", pinned: true }],
      ["pin_003", { cid: "pin_003", title: "Pinned Team Notes", pinned: true }],
    ]);
    const regularList = [];
    for (let i = 1; i <= 62; i++) {
      const pad = String(i).padStart(3, "0");
      const title =
        i === 58
          ? "Deep Quantum Entanglement Study (Page 3)"
          : i === 12
            ? "Quantum Computing Basics"
            : `History Conversation #${pad}`;
      regularList.push({ cid: `conv_${pad}`, title, pinned: false });
    }

    let rpcMode = "normal"; // "normal" | "empty" | "unavailable" | "http500" | "rpc_timeout"
    const rpcCalls = [];

    await page.route("https://gemini.google.com/**", async (route) => {
      const req = route.request();
      const url = req.url();

      if (url.includes("/_/BardChatUi/data/batchexecute")) {
        if (rpcMode === "unavailable") {
          return route.fulfill({ status: 400, contentType: "text/plain", body: "rpc disabled" });
        }
        if (rpcMode === "http500") {
          return route.fulfill({ status: 500, contentType: "text/plain", body: "upstream 500 error" });
        }
        if (rpcMode === "rpc_timeout") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: formatBatchExecuteFrame("MaZiqc", null, [4]),
          });
        }

        const postBody = req.postData() || "";
        const params = new URLSearchParams(postBody);
        const fReq = JSON.parse(params.get("f.req") || "[]");
        const rpcId = fReq?.[0]?.[0]?.[0];
        const payload = JSON.parse(fReq?.[0]?.[0]?.[1] || "[]");
        rpcCalls.push({ rpcId, payload });

        if (rpcId === "MaZiqc") {
          if (rpcMode === "empty") {
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: formatBatchExecuteFrame("MaZiqc", [[], null]),
            });
          }

          const token = payload[1];
          const toRow = (item) => [
            `c_${item.cid}`,
            item.title,
            null,
            null,
            null,
            [1732900000, 0],
            Boolean(item.pinned),
          ];

          if (!token) {
            const p1Rows = [
              ...Array.from(pinnedState.values()).map(toRow),
              ...regularList.slice(0, 22).map(toRow),
            ];
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: formatBatchExecuteFrame("MaZiqc", [p1Rows, "tok_page_2"]),
            });
          }
          if (token === "tok_page_2") {
            const p2Rows = regularList.slice(22, 47).map(toRow);
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: formatBatchExecuteFrame("MaZiqc", [p2Rows, "tok_page_3"]),
            });
          }
          if (token === "tok_page_3") {
            const p3Rows = regularList.slice(47).map(toRow);
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: formatBatchExecuteFrame("MaZiqc", [p3Rows, null]),
            });
          }
        }
      }

      // Main app page HTML (also includes sidebar DOM with scroll-to-load support for fallback test)
      const html = `<!DOCTYPE html>
<html>
<head><title>Gemini</title></head>
<body>
  <script>
    window.WIZ_global_data = { SNlM0e: "mock-at-token-123", cfb2h: "boq_mock", FdrFJe: "999" };
  </script>
  <bard-sidenav class="sidenav-open">
    <div aria-label="Pinned chats" data-section="pinned" id="dom-pinned">
      <gem-nav-list-item data-conversation-id="c_pin_001" data-pinned="true"><span class="title-text">Pinned Quantum Guide</span></gem-nav-list-item>
      <gem-nav-list-item data-conversation-id="c_pin_002" data-pinned="true"><span class="title-text">Pinned Deployment Checklist</span></gem-nav-list-item>
      <gem-nav-list-item data-conversation-id="c_pin_003" data-pinned="true"><span class="title-text">Pinned Team Notes</span></gem-nav-list-item>
    </div>
    <div aria-label="Recent chats" id="dom-recent" style="height: 200px; overflow-y: auto;"></div>
  </bard-sidenav>
</body>
</html>`;
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
    });

    try {
      await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });
      const runtime = buildMockRuntime(page);

      // 1. Page 1 with limit=40 stitches RPC page 1 (22 reg) + part of RPC page 2 (18 reg)
      const page1 = await conv.listConversations(runtime, { cursor: "", limit: 40 });
      assert.equal(page1.pinnedItems.length, 3);
      assert.equal(page1.items.length, 40);
      assert.equal(page1.hasMore, true);
      assert.ok(typeof page1.nextCursor === "string" && page1.nextCursor.startsWith("cur_v1_"));

      // Verify zero overlap between pinnedItems and items
      const pinnedIds1 = new Set(page1.pinnedItems.map((p) => p.cid));
      for (const item of page1.items) {
        assert.equal(pinnedIds1.has(item.cid), false);
        assert.equal(item.id, item.cid);
        assert.equal(item.pinned, false);
      }

      // 2. Page 2 consumes remaining 7 from tok_page_2 + 15 from tok_page_3 = 22 regular items
      const page2 = await conv.listConversations(runtime, { cursor: page1.nextCursor, limit: 40 });
      assert.equal(page2.items.length, 22);
      assert.equal(page2.hasMore, false);
      assert.equal(page2.nextCursor, null);
      // Critical M07 app-store alignment: page 2 MUST still return pinnedItems so sidebar pinned section is never wiped!
      assert.equal(page2.pinnedItems.length, 3);

      const combinedRegular = [...page1.items, ...page2.items];
      const uniqueRegularIds = new Set(combinedRegular.map((c) => c.cid));
      assert.equal(combinedRegular.length, 62, "Must break old 40-item MaZiqc ceiling cleanly");
      assert.equal(uniqueRegularIds.size, 62, "Zero duplicate items across cursor pages");
      assert.equal(uniqueRegularIds.size + page1.pinnedItems.length, 65);
      assert.equal(combinedRegular[0].cid, "conv_001");
      assert.equal(combinedRegular[61].cid, "conv_062");

      // 3. Keyword search across >40 conversations (hits pinned + page 1 + page 3 item #58)
      const searchRes = await conv.listConversations(runtime, { query: "quantum", limit: 20 });
      assert.deepEqual(
        searchRes.pinnedItems.map((p) => p.cid),
        ["pin_001"]
      );
      assert.deepEqual(
        searchRes.items.map((r) => r.cid),
        ["conv_012", "conv_058"]
      );
      assert.equal(searchRes.hasMore, false);
      assert.equal(searchRes.nextCursor, null);

      // 4. Keyword search zero-match returns empty arrays with ZERO error
      const noMatchRes = await conv.listConversations(runtime, { q: "NonExistentKeyword_ZZZ_999" });
      assert.deepEqual(noMatchRes, { items: [], pinnedItems: [], nextCursor: null, hasMore: false });

      // 5. Empty account returns empty arrays with ZERO error
      rpcMode = "empty";
      await page.evaluate(() => {
        document.getElementById("dom-pinned").innerHTML = "";
        document.getElementById("dom-recent").innerHTML = "";
      });
      const emptyRes = await conv.listConversations(runtime, { cursor: "", limit: 40 });
      assert.deepEqual(emptyRes, { items: [], pinnedItems: [], nextCursor: null, hasMore: false });

      // 5b. Fatal upstream errors (502 PROXY_10808_ERROR & 504 UPSTREAM_TIMEOUT) MUST propagate rather than wiping sidebar
      rpcMode = "http500";
      await assert.rejects(
        () => conv.listConversations(runtime, { cursor: "", limit: 40 }),
        (err) => err.status === 502 && err.code === "PROXY_10808_ERROR"
      );
      rpcMode = "rpc_timeout";
      await assert.rejects(
        () => conv.listConversations(runtime, { cursor: "", limit: 40 }),
        (err) => err.status === 504 && err.code === "UPSTREAM_TIMEOUT"
      );

      // 6. DOM scroll pagination fallback when MaZiqc RPC is unavailable (>40 DOM items loaded on scroll)
      rpcMode = "unavailable";
      await page.evaluate(() => {
        window.WIZ_global_data = {};
        const pinned = document.getElementById("dom-pinned");
        pinned.innerHTML = `<gem-nav-list-item data-conversation-id="c_dom_pin_1" data-pinned="true"><span class="title-text">DOM Pinned One</span></gem-nav-list-item>`;
        const recent = document.getElementById("dom-recent");
        recent.innerHTML = "";
        let loaded = 0;
        const appendBatch = (count) => {
          for (let i = 0; i < count && loaded < 48; i++) {
            loaded += 1;
            const el = document.createElement("gem-nav-list-item");
            el.setAttribute("data-conversation-id", `c_dom_${String(loaded).padStart(3, "0")}`);
            el.style.display = "block";
            el.style.height = "36px";
            el.innerHTML = `<span class="title-text">DOM Chat #${loaded}</span>`;
            recent.appendChild(el);
          }
        };
        appendBatch(20);
        recent.addEventListener("scroll", () => appendBatch(15));
      });

      const domPage1 = await conv.listConversations(runtime, { cursor: "", limit: 30 });
      assert.equal(domPage1.pinnedItems.length, 1);
      assert.equal(domPage1.pinnedItems[0].cid, "dom_pin_1");
      assert.equal(domPage1.items.length, 30);
      assert.equal(domPage1.hasMore, true);
      assert.ok(domPage1.nextCursor);

      const domPage2 = await conv.listConversations(runtime, { cursor: domPage1.nextCursor, limit: 30 });
      assert.equal(domPage2.items.length, 18);
      assert.equal(domPage2.pinnedItems.length, 1);
      assert.equal(domPage2.items.length + domPage1.items.length, 48);
    } finally {
      await context.close();
    }
  });

  test("pinConversation, renameConversation, deleteConversation: upstream sync, immediate convCache invalidation & fail-closed on upstream failure", async () => {
    const { context, page } = await createOfflineTestPage(browser);

    const dbState = new Map([
      ["conv_alpha", { cid: "conv_alpha", title: "Initial Title", pinned: false }],
      ["conv_beta", { cid: "conv_beta", title: "Second Chat", pinned: true }],
    ]);
    let failNextRpcWith = null;
    const rpcLog = [];

    await page.route("https://gemini.google.com/**", async (route) => {
      const req = route.request();
      const url = req.url();

      if (url.includes("/_/BardChatUi/data/batchexecute")) {
        const params = new URLSearchParams(req.postData() || "");
        const fReq = JSON.parse(params.get("f.req") || "[]");
        const rpcId = fReq?.[0]?.[0]?.[0];
        const payload = JSON.parse(fReq?.[0]?.[0]?.[1] || "[]");
        rpcLog.push({ rpcId, payload });

        if (failNextRpcWith) {
          const mode = failNextRpcWith;
          failNextRpcWith = null;
          if (mode === "http500") {
            return route.fulfill({ status: 500, contentType: "text/plain", body: "upstream boom" });
          }
          if (mode === "rpc_not_found") {
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: formatBatchExecuteFrame(rpcId, null, [5]),
            });
          }
        }

        if (rpcId === "MaZiqc") {
          const rows = Array.from(dbState.values()).map((it) => [
            `c_${it.cid}`,
            it.title,
            null,
            null,
            null,
            [1732900000, 0],
            it.pinned,
          ]);
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: formatBatchExecuteFrame("MaZiqc", [rows, null]),
          });
        }

        if (rpcId === "aPya6c") {
          const cid = conv.normalizeCid(payload[0]);
          const pinned = Boolean(payload[1]);
          const item = dbState.get(cid);
          if (!item) {
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: formatBatchExecuteFrame("aPya6c", null, [5]),
            });
          }
          item.pinned = pinned;
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: formatBatchExecuteFrame("aPya6c", [true]),
          });
        }

        if (rpcId === "ESY5D") {
          const cid = conv.normalizeCid(payload[0]);
          const title = String(payload[1] || "");
          const item = dbState.get(cid);
          if (!item) {
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: formatBatchExecuteFrame("ESY5D", null, [5]),
            });
          }
          item.title = title;
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: formatBatchExecuteFrame("ESY5D", [title]),
          });
        }

        if (rpcId === "GzXR5e") {
          const cid = conv.normalizeCid(payload[0]);
          if (!dbState.has(cid)) {
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: formatBatchExecuteFrame("GzXR5e", null, [5]),
            });
          }
          dbState.delete(cid);
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: formatBatchExecuteFrame("GzXR5e", null),
          });
        }
      }

      const cidMatch = url.match(/\/app\/([a-zA-Z0-9_-]+)/);
      const item = cidMatch ? dbState.get(cidMatch[1]) : null;
      const html = `<!DOCTYPE html>
<html>
<head><title>${item ? item.title : "Gemini"} - Google Gemini</title></head>
<body>
  <script>window.WIZ_global_data = { SNlM0e: "at-mut-1", cfb2h: "boq", FdrFJe: "1" };</script>
  <div class="conversation-container">
    <user-query><div class="query-text">Hello</div></user-query>
    <model-response><div class="markdown"><p>Current title is ${item ? item.title : "none"}</p></div></model-response>
  </div>
</body>
</html>`;
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
    });

    try {
      await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });
      const runtime = buildMockRuntime(page);

      // Warm convCache for conv_alpha
      const firstRead = await conv.getConversation(runtime, { userId: "u1", cid: "conv_alpha" });
      assert.equal(firstRead.cached, false);
      assert.equal(runtime.convCache.has("conv_alpha"), true);
      const cachedRead = await conv.getConversation(runtime, { userId: "u1", cid: "conv_alpha" });
      assert.equal(cachedRead.cached, true);

      // Pin conv_alpha -> invalidates convCache & moves into pinnedItems
      const pinRes = await conv.pinConversation(runtime, { cid: "conv_alpha", pinned: true });
      assert.deepEqual(pinRes, { ok: true, cid: "conv_alpha", pinned: true });
      assert.ok(runtime.invalidatedCids.includes("conv_alpha"));
      assert.equal(runtime.convCache.has("conv_alpha"), false);

      const listAfterPin = await conv.listConversations(runtime);
      assert.deepEqual(
        listAfterPin.pinnedItems.map((p) => p.cid).sort(),
        ["conv_alpha", "conv_beta"]
      );
      assert.equal(listAfterPin.items.length, 0);

      // Unpin conv_alpha -> moves back into items
      const unpinRes = await conv.pinConversation(runtime, { cid: "conv_alpha", pinned: false });
      assert.deepEqual(unpinRes, { ok: true, cid: "conv_alpha", pinned: false });
      const listAfterUnpin = await conv.listConversations(runtime);
      assert.deepEqual(listAfterUnpin.pinnedItems.map((p) => p.cid), ["conv_beta"]);
      assert.deepEqual(listAfterUnpin.items.map((i) => i.cid), ["conv_alpha"]);

      // Warm cache again, then simulate upstream write failure on rename -> MUST fail closed without invalidating or echoing dirty title
      await conv.getConversation(runtime, { userId: "u1", cid: "conv_alpha" });
      assert.equal(runtime.convCache.has("conv_alpha"), true);
      const prevInvCount = runtime.invalidatedCids.length;
      failNextRpcWith = "http500";
      await assert.rejects(
        () => conv.renameConversation(runtime, { cid: "conv_alpha", title: "Dirty Should Not Persist" }),
        (err) => err.code === "PROXY_10808_ERROR" && err.status === 502
      );
      assert.equal(runtime.invalidatedCids.length, prevInvCount, "Failed write must NOT mutate cache");
      assert.equal(runtime.convCache.has("conv_alpha"), true);
      assert.equal(dbState.get("conv_alpha").title, "Initial Title");

      // Valid rename -> updates upstream and immediately invalidates convCache
      const renameRes = await conv.renameConversation(runtime, { cid: "conv_alpha", title: "Updated Clean Title" });
      assert.deepEqual(renameRes, { ok: true, cid: "conv_alpha", title: "Updated Clean Title" });
      assert.equal(runtime.convCache.has("conv_alpha"), false);
      assert.equal(runtime.invalidatedCids.length, prevInvCount + 1);
      const afterRenameRead = await conv.getConversation(runtime, { userId: "u1", cid: "conv_alpha" });
      assert.equal(afterRenameRead.cached, false);
      assert.equal(afterRenameRead.title, "Updated Clean Title");

      // Delete failure (upstream NOT_FOUND) -> fail closed
      failNextRpcWith = "rpc_not_found";
      await assert.rejects(
        () => conv.deleteConversation(runtime, { cid: "conv_alpha" }),
        (err) => err.code === "NOT_FOUND" && err.status === 404
      );
      assert.equal(runtime.convCache.has("conv_alpha"), true);

      // Valid delete -> removes upstream & immediately invalidates convCache
      const delRes = await conv.deleteConversation(runtime, { cid: "conv_alpha" });
      assert.deepEqual(delRes, { ok: true, cid: "conv_alpha", deleted: true });
      assert.equal(runtime.convCache.has("conv_alpha"), false);
      const listAfterDelete = await conv.listConversations(runtime);
      assert.deepEqual(listAfterDelete.pinnedItems.map((p) => p.cid), ["conv_beta"]);
      assert.equal(listAfterDelete.items.length, 0);
    } finally {
      await context.close();
    }
  });

  test("getConversation: M02 extraction, dynamic GenUI iframe resolution, M01 per-user token isolation on convCache hit & thinking collapse restoration", async () => {
    const { context, page } = await createOfflineTestPage(browser);

    let gotoCount = 0;
    await page.route("https://gemini.google.com/**", async (route) => {
      const url = route.request().url();
      if (url.includes("/app/conv_rich_01")) {
        gotoCount += 1;
      }
      const html = `<!DOCTYPE html>
<html>
<head><title>Rich Media & GenUI - Google Gemini</title></head>
<body>
  <div class="conversation-container">
    <user-query>
      <div class="query-text">Analyze my chart and generate media</div>
      <div class="user-attachment" data-file-name="diagram.png" data-file-size="24 KB" data-mime-type="image/png">
        <img src="https://lh3.googleusercontent.com/gg/user-upload-diagram.png?auth=u1" alt="diagram.png" />
      </div>
    </user-query>
    <model-response>
      <spark-thinking-steps>
        <button class="thinking-header clickable" aria-expanded="false" onclick="
          const expanded = this.getAttribute('aria-expanded') === 'true';
          this.setAttribute('aria-expanded', expanded ? 'false' : 'true');
          const list = this.parentElement.querySelector('.steps-list');
          if (!expanded && list.children.length === 0) {
            const row = document.createElement('div');
            row.className = 'step-row';
            row.innerHTML = '<span class=step-text>Step 1: Verified formula and assets</span>';
            list.appendChild(row);
          }
        ">Thought for 4 seconds</button>
        <div class="steps-list"></div>
      </spark-thinking-steps>
      <div class="markdown">
        <p>Result with inline math <span class="katex"><annotation encoding="application/x-tex">E=mc^2</annotation></span>.</p>
      </div>
      <generated-image>
        <img src="https://lh3.googleusercontent.com/gg/generated-photo.png?auth=g1" alt="Generated Art" width="1024" height="576" />
      </generated-image>
      <generated-video>
        <video src="https://r1---sn-test.gvt1.com/video/clip.mp4?auth=v1" poster="https://lh3.googleusercontent.com/gg/video-poster.jpg?auth=p1" duration="12"></video>
      </generated-video>
      <generated-audio>
        <audio src="https://storage.googleapis.com/gemini-music/symphony.mp3?auth=a1"></audio>
      </generated-audio>
      <youtube-card data-card-type="youtube">
        <a href="https://www.youtube.com/watch?v=dQw4w9WgXcQ">Gemini Demo Video</a>
        <img src="https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" alt="thumb" />
      </youtube-card>
      <genui-sandbox data-title="Live Counter Widget">
        <iframe id="dynamic-genui-frame"></iframe>
      </genui-sandbox>
    </model-response>
  </div>
  <script>
    const ifr = document.getElementById("dynamic-genui-frame");
    const doc = ifr.contentDocument;
    doc.open();
    doc.write("<!DOCTYPE html><html><head><title>Live Counter Widget</title></head><body><button id='btn'>Count: 0</button><script>window.__ok = true;<\\/script></body></html>");
    doc.close();
  </script>
</body>
</html>`;
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
    });

    try {
      const runtime = buildMockRuntime(page, { slotId: "slot-rich-01" });

      // First read by user-alpha -> browser extraction + M02 + M01 signing
      const resA = await conv.getConversation(runtime, { userId: "user-alpha", cid: "conv_rich_01" });
      assert.equal(resA.ok, true);
      assert.equal(resA.cached, false);
      assert.equal(resA.isTemporary, false);
      assert.equal(gotoCount, 1);
      assert.equal(resA.turns.length, 2);

      // Verify spark-thinking-steps was expanded to extract text AND restored to collapsed in finally
      const expandedAfter = await page.evaluate(() =>
        document.querySelector("spark-thinking-steps .thinking-header.clickable")?.getAttribute("aria-expanded")
      );
      assert.equal(expandedAfter, "false", "Collapsed thinking steps must be restored in finally");

      const userTurnA = resA.turns[0];
      const modelTurnA = resA.turns[1];
      assert.equal(userTurnA.role, "user");
      assert.equal(userTurnA.userAttachments.length, 1);
      assert.ok(modelTurnA.markdown.includes("$E=mc^2$"));
      assert.ok(modelTurnA.thinking.text.includes("Verified formula"));
      assert.equal(modelTurnA.media.length, 3, "Must extract image + video + audio");
      assert.equal(modelTurnA.canvases.length, 1);
      assert.ok(modelTurnA.canvases[0].content.includes("Count: 0"), "Dynamic GenUI iframe must be resolved via M02");

      // Verify EVERY signed token in resA belongs strictly to user-alpha & slot-rich-01
      const tokensA = [
        userTurnA.userAttachments[0].streamUrl,
        ...modelTurnA.media.map((m) => m.streamUrl),
        modelTurnA.media.find((m) => m.kind === "video").posterUrl,
        modelTurnA.richCards[0].thumbnailUrl,
      ];
      for (const streamUrl of tokensA) {
        const verified = relay.verifyMediaToken(extractTokenFromStreamUrl(streamUrl));
        assert.equal(verified.u, "user-alpha");
        assert.equal(verified.s, "slot-rich-01");
      }

      // Second read by user-beta within TTL -> hits convCache (NO second browser navigation),
      // yet dynamically re-signs EVERY token strictly for user-beta (zero cross-user token leak!)
      const resB = await conv.getConversation(runtime, { userId: "user-beta", cid: "conv_rich_01" });
      assert.equal(resB.cached, true);
      assert.equal(gotoCount, 1, "Cache hit must avoid extra browser extraction");

      const userTurnB = resB.turns[0];
      const modelTurnB = resB.turns[1];
      const tokensB = [
        userTurnB.userAttachments[0].streamUrl,
        ...modelTurnB.media.map((m) => m.streamUrl),
        modelTurnB.media.find((m) => m.kind === "video").posterUrl,
        modelTurnB.richCards[0].thumbnailUrl,
      ];
      for (let i = 0; i < tokensB.length; i++) {
        assert.notEqual(tokensB[i], tokensA[i], "Each user must get distinct user-bound media tokens");
        const verified = relay.verifyMediaToken(extractTokenFromStreamUrl(tokensB[i]));
        assert.equal(verified.u, "user-beta");
        assert.equal(verified.s, "slot-rich-01");
      }
    } finally {
      await context.close();
    }
  });

  test("enterTempChat & disposeTempChat: strict convCache/sidebar isolation and idempotent repeated disposal", async () => {
    const { context, page } = await createOfflineTestPage(browser);

    let tempToggleClicks = 0;
    let exitTempClicks = 0;

    await page.route("https://gemini.google.com/**", async (route) => {
      const url = route.request().url();
      if (url.includes("/_/BardChatUi/data/batchexecute")) {
        // Even if upstream leaks the tempId in MaZiqc, M03 MUST filter it out!
        const rows = [
          ["c_temp_incognito_01", "Leaked Temp Chat", null, null, null, [1732900000, 0], false],
          ["c_real_conv_01", "Normal History Chat", null, null, null, [1732900000, 0], false],
        ];
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: formatBatchExecuteFrame("MaZiqc", [rows, null]),
        });
      }

      const html = `<!DOCTYPE html>
<html>
<head><title>Gemini</title></head>
<body>
  <script>window.WIZ_global_data = { SNlM0e: "at-temp", cfb2h: "boq", FdrFJe: "1" };</script>
  <button data-test-id="temp-chat-button" onclick="
    window.__tempEntered = (window.__tempEntered || 0) + 1;
    document.body.setAttribute('data-temporary-chat', 'true');
    history.replaceState({}, '', '/app?temporary-chat=true');
  ">Temporary chat</button>
  <button data-test-id="exit-temp-chat-button" onclick="
    window.__tempExited = (window.__tempExited || 0) + 1;
    document.body.removeAttribute('data-temporary-chat');
    history.replaceState({}, '', '/app');
  ">Exit temporary chat</button>
  <div class="conversation-container">
    <user-query><div class="query-text">Private incognito question</div></user-query>
    <model-response><div class="markdown"><p>Private incognito answer</p></div></model-response>
  </div>
</body>
</html>`;
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
    });

    try {
      await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });
      const runtime = buildMockRuntime(page, { slotId: "slot-temp-01" });

      // 1. Enter temp chat
      const enterRes = await conv.enterTempChat(runtime, { tempId: "temp_incognito_01", userId: "u1" });
      assert.deepEqual(enterRes, { ok: true, tempId: "temp_incognito_01", temporary: true, active: true });
      assert.equal(runtime.isTempSession("temp_incognito_01"), true);
      tempToggleClicks = await page.evaluate(() => window.__tempEntered || 0);
      assert.equal(tempToggleClicks, 1);

      // 2. Reading temp chat MUST NEVER enter convCache (both reads return cached: false)
      const tRead1 = await conv.getConversation(runtime, { userId: "u1", cid: "temp_incognito_01" });
      assert.equal(tRead1.isTemporary, true);
      assert.equal(tRead1.cached, false);
      assert.equal(runtime.convCache.has("temp_incognito_01"), false);

      const tRead2 = await conv.getConversation(runtime, { userId: "u1", cid: "temp_incognito_01" });
      assert.equal(tRead2.isTemporary, true);
      assert.equal(tRead2.cached, false, "Temp chat must NEVER hit convCache");
      assert.equal(runtime.convCache.has("temp_incognito_01"), false);

      // 3. Sidebar list MUST strictly exclude temp chat
      const listRes = await conv.listConversations(runtime);
      assert.deepEqual(listRes.items.map((i) => i.cid), ["real_conv_01"]);
      assert.equal(listRes.pinnedItems.length, 0);

      // 4. Pin and rename reject temp chat
      await assert.rejects(
        () => conv.pinConversation(runtime, { cid: "temp_incognito_01", pinned: true }),
        (err) => err.code === "FORBIDDEN"
      );
      await assert.rejects(
        () => conv.renameConversation(runtime, { cid: "temp_incognito_01", title: "Should Fail" }),
        (err) => err.code === "FORBIDDEN"
      );

      // 5. Repeated disposeTempChat is strictly idempotent with zero errors and no redundant UI clicks
      const d1 = await conv.disposeTempChat(runtime, { tempId: "temp_incognito_01" });
      const d2 = await conv.disposeTempChat(runtime, { tempId: "temp_incognito_01" });
      const d3 = await conv.disposeTempChat(runtime, { tempId: "temp_incognito_01" });
      const dUnknown = await conv.disposeTempChat(runtime, { tempId: "temp_never_created_999" });
      const dEmpty = await conv.disposeTempChat(runtime, { tempId: "" });

      assert.deepEqual(d1, { ok: true, tempId: "temp_incognito_01", disposed: true });
      assert.deepEqual(d2, { ok: true, tempId: "temp_incognito_01", disposed: true });
      assert.deepEqual(d3, { ok: true, tempId: "temp_incognito_01", disposed: true });
      assert.deepEqual(dUnknown, { ok: true, tempId: "temp_never_created_999", disposed: true });
      assert.deepEqual(dEmpty, { ok: true, tempId: "", disposed: true });

      exitTempClicks = await page.evaluate(() => window.__tempExited || 0);
      assert.equal(exitTempClicks, 1, "Repeated disposal must not perform redundant browser exits");

      // 6. Disposed temp chat cannot be read or refreshed afterwards
      await assert.rejects(
        () => conv.getConversation(runtime, { userId: "u1", cid: "temp_incognito_01" }),
        (err) => err.code === "NOT_FOUND" && err.status === 404
      );
      await assert.rejects(
        () => conv.refreshMediaTokens(runtime, { userId: "u1", cid: "temp_incognito_01", mediaIds: ["med_1"] }),
        (err) => err.code === "NOT_FOUND" && err.status === 404
      );

      // 7. Temp session initiated directly via M04 runtime.markTempSession (without enterTempChat) exits upstream once and stays idempotent
      runtime.markTempSession("temp_m04_direct_01");
      await page.evaluate(() => {
        document.body.setAttribute("data-temporary-chat", "true");
        history.replaceState({}, "", "/app?temporary-chat=true");
      });
      const m04Read = await conv.getConversation(runtime, { userId: "u1", cid: "temp_m04_direct_01" });
      assert.equal(m04Read.isTemporary, true);
      assert.equal(m04Read.cached, false);
      assert.equal(runtime.convCache.has("temp_m04_direct_01"), false);

      const m04Disp1 = await conv.disposeTempChat(runtime, { tempId: "temp_m04_direct_01" });
      const m04Disp2 = await conv.disposeTempChat(runtime, { tempId: "temp_m04_direct_01" });
      assert.deepEqual(m04Disp1, { ok: true, tempId: "temp_m04_direct_01", disposed: true });
      assert.deepEqual(m04Disp2, { ok: true, tempId: "temp_m04_direct_01", disposed: true });
      const exitClicksAfterM04 = await page.evaluate(() => window.__tempExited || 0);
      assert.equal(exitClicksAfterM04, 2, "M04-marked temp session must trigger upstream exit once on first disposal");
      await assert.rejects(
        () => conv.getConversation(runtime, { userId: "u1", cid: "temp_m04_direct_01" }),
        (err) => err.code === "NOT_FOUND" && err.status === 404
      );
    } finally {
      await context.close();
    }
  });

  test("refreshMediaTokens: re-collects rotated upstream Google URLs after 410 expiry & secret rotation, and rejects cross-user / cross-cid / SSRF attempts", async () => {
    const { context, page } = await createOfflineTestPage(browser);

    let assetVersion = 1;
    let injectSsrf = false;

    await page.route("https://gemini.google.com/**", async (route) => {
      const imgUrl = injectSsrf
        ? "https://evil-ssrf.attacker.invalid/stolen.png"
        : `https://lh3.googleusercontent.com/gg/studio-art-42.png?auth=v${assetVersion}`;
      const vidUrl = `https://r1---sn-test.gvt1.com/media/clip-42.mp4?sig=v${assetVersion}`;
      const posterUrl = `https://lh3.googleusercontent.com/gg/poster-42.jpg?auth=v${assetVersion}`;

      const html = `<!DOCTYPE html>
<html>
<head><title>Media Refresh Test - Google Gemini</title></head>
<body>
  <div class="conversation-container">
    <user-query><div class="query-text">Create art and video</div></user-query>
    <model-response>
      <div class="markdown"><p>Here are your assets</p></div>
      <generated-image><img src="${imgUrl}" alt="Art 42" width="800" height="800" /></generated-image>
      <generated-video><video src="${vidUrl}" poster="${posterUrl}" duration="9"></video></generated-video>
    </model-response>
  </div>
</body>
</html>`;
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
    });

    try {
      const runtime = buildMockRuntime(page, { slotId: "slot-media-01" });

      // Step 1: user-owner fetches conversation and gets initial M01 tokens
      const initial = await conv.getConversation(runtime, { userId: "user-owner", cid: "conv_media_42" });
      const imgItem = initial.turns[1].media.find((m) => m.kind === "image");
      const vidItem = initial.turns[1].media.find((m) => m.kind === "video");
      assert.ok(imgItem && vidItem);

      const oldImgToken = extractTokenFromStreamUrl(imgItem.streamUrl);
      const verifiedOld = relay.verifyMediaToken(oldImgToken);
      assert.equal(verifiedOld.u, "user-owner");
      assert.equal(verifiedOld.url, "https://lh3.googleusercontent.com/gg/studio-art-42.png?auth=v1");

      // Simulate 410 expiry on old token
      assert.throws(
        () => relay.verifyMediaToken(oldImgToken, { nowMs: Date.now() + 20 * 60 * 1000 }),
        (err) => err.status === 410 && err.code === "MEDIA_TOKEN_EXPIRED"
      );

      // Step 2: Cross-user unauthorized refresh by user-attacker MUST be rejected with 403 FORBIDDEN without signing!
      const signsBeforeAttack = runtime.signCalls.length;
      await assert.rejects(
        () =>
          conv.refreshMediaTokens(runtime, {
            userId: "user-attacker",
            cid: "conv_media_42",
            mediaIds: [imgItem.mediaId],
          }),
        (err) => err.status === 403 && err.code === "FORBIDDEN"
      );
      assert.equal(runtime.signCalls.length, signsBeforeAttack, "Must NEVER sign media token for unauthorized user");

      // Step 3: actorUserId mismatch, missing userId, and cross-cid tampering all rejected with 403 FORBIDDEN
      await assert.rejects(
        () =>
          conv.refreshMediaTokens(runtime, {
            userId: "user-owner",
            actorUserId: "user-attacker",
            cid: "conv_media_42",
            mediaIds: [imgItem.mediaId],
          }),
        (err) => err.status === 403 && err.code === "FORBIDDEN"
      );
      await assert.rejects(
        () => conv.refreshMediaTokens(runtime, { userId: "", cid: "conv_media_42", mediaIds: [imgItem.mediaId] }),
        (err) => err.status === 403 && err.code === "FORBIDDEN"
      );
      await assert.rejects(
        () =>
          conv.refreshMediaTokens(runtime, {
            userId: "user-owner",
            cid: "conv_different_99",
            mediaIds: [imgItem.mediaId],
          }),
        (err) => err.status === 403 && err.code === "FORBIDDEN"
      );

      // Step 4: Rotate upstream Google query params AND rotate M01 relay_secret (old tokens now fail signature check)
      assetVersion = 2;
      const rotation = relay.rotateRelaySecret();
      assert.equal(rotation.ok, true);
      assert.throws(() => relay.verifyMediaToken(oldImgToken), (err) => err.status === 403 && err.code === "FORBIDDEN");

      // Step 5: Authorized user-owner refreshes expired/rotated media tokens seamlessly
      const refreshed = await conv.refreshMediaTokens(runtime, {
        userId: "user-owner",
        cid: "conv_media_42",
        mediaIds: [imgItem.mediaId, vidItem.mediaId],
      });

      assert.equal(refreshed.ok, true);
      assert.equal(refreshed.cid, "conv_media_42");
      assert.equal(refreshed.slotId, "slot-media-01");
      assert.equal(refreshed.userId, "user-owner");
      assert.equal(refreshed.items.length, 2);
      assert.deepEqual(refreshed.missingIds, []);

      const newImg = refreshed.refreshed[imgItem.mediaId];
      const newVid = refreshed.refreshed[vidItem.mediaId];
      assert.ok(newImg && newVid);

      const verifiedNewImg = relay.verifyMediaToken(extractTokenFromStreamUrl(newImg.streamUrl));
      assert.equal(verifiedNewImg.u, "user-owner");
      assert.equal(verifiedNewImg.s, "slot-media-01");
      assert.equal(verifiedNewImg.url, "https://lh3.googleusercontent.com/gg/studio-art-42.png?auth=v2");

      const verifiedNewVid = relay.verifyMediaToken(extractTokenFromStreamUrl(newVid.streamUrl));
      assert.equal(verifiedNewVid.u, "user-owner");
      assert.equal(verifiedNewVid.s, "slot-media-01");
      assert.equal(verifiedNewVid.url, "https://r1---sn-test.gvt1.com/media/clip-42.mp4?sig=v2");

      const verifiedNewPoster = relay.verifyMediaToken(extractTokenFromStreamUrl(newVid.posterUrl));
      assert.equal(verifiedNewPoster.u, "user-owner");
      assert.equal(verifiedNewPoster.url, "https://lh3.googleusercontent.com/gg/poster-42.jpg?auth=v2");

      // Step 6: SSRF non-Google URL injection during refresh MUST be blocked with 403 FORBIDDEN
      injectSsrf = true;
      await assert.rejects(
        () =>
          conv.refreshMediaTokens(runtime, {
            userId: "user-owner",
            cid: "conv_media_42",
            mediaIds: [imgItem.mediaId],
          }),
        (err) => err.status === 403 && err.code === "FORBIDDEN"
      );

      // Step 7: Fallback signing when runtime.signMediaToken is omitted honors runtime.configStore
      injectSsrf = false;
      assetVersion = 3;
      const isolatedSecret = "b".repeat(64);
      const isolatedStore = {
        getConfig: (key, fallback = "") => (key === "relay_secret" ? isolatedSecret : fallback),
        setConfig: () => {},
      };
      const fallbackRuntime = buildMockRuntime(page, { slotId: "slot-fallback-store" });
      delete fallbackRuntime.signMediaToken;
      fallbackRuntime.configStore = isolatedStore;
      const fbInitial = await conv.getConversation(fallbackRuntime, {
        userId: "user-iso",
        cid: "conv_media_42",
        force: true,
      });
      const fbImg = fbInitial.turns[1].media.find((m) => m.kind === "image");
      assert.ok(fbImg);
      const fbInitToken = extractTokenFromStreamUrl(fbImg.streamUrl);
      const fbInitVerified = relay.verifyMediaToken(fbInitToken, { store: isolatedStore });
      assert.equal(fbInitVerified.u, "user-iso");
      assert.equal(fbInitVerified.s, "slot-fallback-store");
      assert.throws(() => relay.verifyMediaToken(fbInitToken), (err) => err.status === 403 && err.code === "FORBIDDEN");

      const fbRefreshed = await conv.refreshMediaTokens(fallbackRuntime, {
        userId: "user-iso",
        cid: "conv_media_42",
        mediaIds: [fbImg.mediaId],
      });
      const fbToken = extractTokenFromStreamUrl(fbRefreshed.refreshed[fbImg.mediaId].streamUrl);
      const fbVerified = relay.verifyMediaToken(fbToken, { store: isolatedStore });
      assert.equal(fbVerified.u, "user-iso");
      assert.equal(fbVerified.s, "slot-fallback-store");
      assert.equal(fbVerified.url, "https://lh3.googleusercontent.com/gg/studio-art-42.png?auth=v3");
      assert.throws(() => relay.verifyMediaToken(fbToken), (err) => err.status === 403 && err.code === "FORBIDDEN");
    } finally {
      await context.close();
    }
  });

  test("refreshMediaTokens: generated file token refreshes, cross-user/cross-cid rejected", async () => {
    const { context, page } = await createOfflineTestPage(browser);
    let assetVersion = 1;
    await page.route("https://gemini.google.com/**", async (route) => {
      const html = `<!DOCTYPE html><html><body>
        <div class="conversation-container">
          <user-query><div class="query-text">make a report</div></user-query>
          <model-response>
            <div class="markdown"><p>Report ready</p>
              <a download="report.docx" href="https://contribution.usercontent.google.com/download/report.docx?auth=v${assetVersion}">report.docx</a>
            </div>
          </model-response>
        </div></body></html>`;
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
    });
    try {
      const runtime = buildMockRuntime(page, { slotId: "slot-file-01" });
      const initial = await conv.getConversation(runtime, { userId: "user-owner", cid: "conv_file_01" });
      const gf = initial.turns[1].generatedFiles[0];
      assert.ok(gf, "generated file extracted");
      assert.equal(gf.filename, "report.docx");
      assert.match(gf.streamUrl, /^\/api\/gemini\/media\//);
      const verified = relay.verifyMediaToken(extractTokenFromStreamUrl(gf.streamUrl));
      assert.equal(verified.k, "file");
      assert.equal(verified.url, "https://contribution.usercontent.google.com/download/report.docx?auth=v1");

      await assert.rejects(
        () => conv.refreshMediaTokens(runtime, { userId: "user-attacker", cid: "conv_file_01", mediaIds: [gf.mediaId] }),
        (err) => err.status === 403 && err.code === "FORBIDDEN"
      );
      await assert.rejects(
        () => conv.refreshMediaTokens(runtime, { userId: "user-owner", cid: "conv_other_99", mediaIds: [gf.mediaId] }),
        (err) => err.status === 403 && err.code === "FORBIDDEN"
      );

      assetVersion = 2;
      const refreshed = await conv.refreshMediaTokens(runtime, {
        userId: "user-owner",
        cid: "conv_file_01",
        mediaIds: [gf.mediaId],
      });
      assert.equal(refreshed.items.length, 1);
      const verifiedNew = relay.verifyMediaToken(extractTokenFromStreamUrl(refreshed.items[0].streamUrl));
      assert.equal(verifiedNew.k, "file");
      assert.equal(verifiedNew.url, "https://contribution.usercontent.google.com/download/report.docx?auth=v2");
    } finally {
      await context.close();
    }
  });

  test("concurrency guards (login lock, auth expiry, concurrent getConversation coalescing) & static compliance", async () => {
    const { context, page } = await createOfflineTestPage(browser);

    let gotoCount = 0;
    let authExpired = false;

    await page.route("https://gemini.google.com/**", async (route) => {
      if (authExpired) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: formatBatchExecuteFrame("MaZiqc", null, [16]),
        });
      }
      if (route.request().url().includes("/app/conv_coal_1")) {
        gotoCount += 1;
        await new Promise((r) => setTimeout(r, 80));
      }
      const html = `<!DOCTYPE html>
<html>
<head><title>Coalesce Test</title></head>
<body>
  <script>window.WIZ_global_data = { SNlM0e: "at-coal", cfb2h: "boq", FdrFJe: "1" };</script>
  <div class="conversation-container">
    <user-query><div class="query-text">Concurrent read test</div></user-query>
    <model-response>
      <div class="markdown"><p>Shared metadata, isolated tokens</p></div>
      <generated-image><img src="https://lh3.googleusercontent.com/gg/shared-read.png" alt="shared" /></generated-image>
    </model-response>
  </div>
</body>
</html>`;
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
    });

    try {
      await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });
      const runtime = buildMockRuntime(page, { slotId: "slot-conc-01" });

      // 1. Concurrent getConversation by two users coalesces browser extraction but issues per-user tokens
      const [r1, r2] = await Promise.all([
        conv.getConversation(runtime, { userId: "user-one", cid: "conv_coal_1" }),
        conv.getConversation(runtime, { userId: "user-two", cid: "conv_coal_1" }),
      ]);
      assert.equal(gotoCount, 1, "Concurrent reads of same non-temp cid must coalesce browser extraction");
      const tok1 = relay.verifyMediaToken(extractTokenFromStreamUrl(r1.turns[1].media[0].streamUrl));
      const tok2 = relay.verifyMediaToken(extractTokenFromStreamUrl(r2.turns[1].media[0].streamUrl));
      assert.equal(tok1.u, "user-one");
      assert.equal(tok2.u, "user-two");

      // 2. Login lock blocks all mutations and reads with 503 UPSTREAM_BUSY
      runtime.setLoginLocked(true);
      await assert.rejects(
        () => conv.listConversations(runtime),
        (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
      );
      await assert.rejects(
        () => conv.getConversation(runtime, { userId: "user-one", cid: "conv_coal_1" }),
        (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
      );
      await assert.rejects(
        () => conv.pinConversation(runtime, { cid: "conv_coal_1", pinned: true }),
        (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
      );
      await assert.rejects(
        () => conv.enterTempChat(runtime, { tempId: "temp_locked" }),
        (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
      );
      runtime.setLoginLocked(false);

      // 3. Upstream RPC auth expiry (error code 16) maps to 401 SLOT_AUTH_EXPIRED
      authExpired = true;
      await assert.rejects(
        () => conv.listConversations(runtime),
        (err) => err.status === 401 && err.code === "SLOT_AUTH_EXPIRED"
      );
    } finally {
      await context.close();
    }

    // 4. Static compliance & strict decoupling scan on server/src/slot-conversations.mjs
    const sourcePath = path.join(serverRoot, "src", "slot-conversations.mjs");
    const source = fs.readFileSync(sourcePath, "utf8");

    assert.equal(/\b(TODO|FIXME|XXX|HACK)\b/.test(source), false, "Must contain zero TODO/FIXME stubs");
    assert.equal(/node:fs|\bfs\./.test(source), false, "Must NEVER touch local filesystem");
    assert.equal(/\.text\s*\(/.test(source), false, "Must NEVER use whole-response .text() buffering");
    assert.equal(
      /slot-pool|slot-chat-actions|slot-workspace-features|slot-login-wizard|admin-routes|workspace-routes|server\.mjs|db\.mjs/.test(
        source
      ),
      false,
      "Must NEVER import or reference forbidden sibling/pool/db modules"
    );
  });
});

test("summarizeConvCacheMedia mirrors re-signable media summaries with turn mediaIds", () => {
  const runtime = {
    slotId: "slot-cache-1",
    resolveBlobMediaUrl: (u) =>
      u === "blob:https://gemini.google.com/bound"
        ? "https://lh3.googleusercontent.com/gg/bound-cat"
        : "",
  };
  const summary = conv.summarizeConvCacheMedia(runtime, "conv_cache_1", [
    { role: "user", markdown: "draw", media: [{ kind: "image", upstreamUrl: "https://lh3.googleusercontent.com/gg/user" }] },
    {
      role: "model",
      markdown: "here",
      media: [
        { kind: "image", upstreamUrl: "https://lh3.googleusercontent.com/gg/cat", alt: "Cat", width: 512, height: 512 },
        { kind: "image", upstreamUrl: "blob:https://gemini.google.com/bound", alt: "Bound" },
        { kind: "image", upstreamUrl: "blob:https://gemini.google.com/unbound", alt: "Unbound" },
        { kind: "image", upstreamUrl: "https://evil.example.com/x.png", alt: "SSRF" },
        { kind: "video", upstreamUrl: "https://lh3.googleusercontent.com/gg/clip.mp4", mimeType: "video/mp4" },
      ],
    },
  ]);
  assert.equal(summary.turns.length, 1);
  assert.equal(summary.turns[0].turnIndex, 1);
  assert.equal(summary.media.length, 4, "user media and SSRF excluded; blob kept for later binding");
  assert.equal(summary.media[0].cid, "conv_cache_1");
  assert.match(summary.media[0].mediaId, /^med_[0-9a-f]{16}$/);
  assert.equal(summary.media[1].upstreamUrl, "https://lh3.googleusercontent.com/gg/bound-cat");
  assert.match(summary.media[1].mediaId, /^med_[0-9a-f]{16}$/);
  assert.equal(summary.media[2].upstreamUrl, "blob:https://gemini.google.com/unbound");
  assert.equal(summary.media[2].mediaId, "");
  assert.equal(summary.media[3].kind, "video");
  assert.equal("markdown" in summary.turns[0], false);
});
