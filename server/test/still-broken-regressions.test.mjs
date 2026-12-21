import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testRoot = fs.mkdtempSync(path.join(__dirname, "..", ".still-broken-test-"));
process.env.DATA_DIR = path.join(testRoot, "data");
process.env.GENERATED_FILE_CACHE_DIR = path.join(testRoot, "file-cache");
process.env.ADMIN_INIT_USER = "rootadmin";
process.env.ADMIN_INIT_PASSWORD = "test-admin-password-123";

const {
  healGeneratedFileMetadata,
  normalizeFileFormatBadge,
  isFileExecutionSource,
  stripFileExecutionSource,
} = await import("../src/document-files.mjs");
const {
  sanitizeTurnsForLocalTextCache,
  rehydrateCachedTurns,
  buildSearchText,
} = await import("../src/local-text-cache.mjs");
const { normalizeExtractedTurn, BROWSER_TURN_EXTRACTOR_SCRIPT } =
  await import("../src/turn-extractor.mjs");
const { downloadGeneratedFile } = await import("../src/slot-chat-actions.mjs");
const { generatedFileCacheKey } = await import("../src/generated-file-cache.mjs");
const { db, setConfig, ensureIsolationSchema } = await import("../src/db.mjs");
const { createSlotPool, compareConversationOrder } = await import("../src/slot-pool.mjs");
const { createWorkspaceRouter, findCachedGeneratedFile } =
  await import("../src/workspace-routes.mjs");
const { createUploadStreamRelay } = await import("../src/upload-stream-relay.mjs");
const express = (await import("express")).default;

after(() => {
  try { db.close(); } catch {}
  fs.rmSync(testRoot, { recursive: true, force: true });
});

const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

describe("healGeneratedFileMetadata badges (docx/xlsx + legacy doc/xls)", () => {
  it("heals extensionless names, dotted stems, MIME, and downloadUrl", () => {
    const healed = healGeneratedFileMetadata(
      {
        filename: "sample_document-v2",
        fileType: "DOCX",
        mimeType: "application/octet-stream",
        downloadUrl:
          "/api/gemini/conversations/c1/generated-file?turnIndex=1&fileIndex=0&filename=sample_document-v2",
      },
      { cid: "c1", turnIndex: 1, fileIndex: 0 }
    );
    assert.equal(healed.filename, "sample_document-v2.docx");
    assert.equal(healed.format, "docx");
    assert.equal(healed.fileType, "DOCX");
    assert.equal(healed.mimeType, DOCX_MIME);
    assert.match(healed.downloadUrl, /filename=sample_document-v2\.docx/);
    assert.match(healed.downloadUrl, /format=docx/);

    assert.equal(
      healGeneratedFileMetadata({ filename: "report_v1.2", fileType: "WORD" }).filename,
      "report_v1.2.docx"
    );
    assert.equal(
      healGeneratedFileMetadata({ filename: "report", fileType: "DOCX DOCUMENT" }).filename,
      "report.docx"
    );
    assert.equal(
      healGeneratedFileMetadata({ filename: "report", fileType: "MICROSOFT WORD" }).mimeType,
      DOCX_MIME
    );
    const sheet = healGeneratedFileMetadata({ filename: "sales", fileType: "EXCEL" });
    assert.equal(sheet.filename, "sales.xlsx");
    assert.equal(sheet.mimeType, XLSX_MIME);
  });

  it("keeps legacy DOC/XLS legacy and filename extension authoritative", () => {
    const doc = healGeneratedFileMetadata({ filename: "legacy", fileType: "DOC" });
    assert.equal(doc.filename, "legacy.doc");
    assert.equal(doc.format, "doc");
    assert.equal(doc.mimeType, "application/msword");
    const xls = healGeneratedFileMetadata({ filename: "old-sheet", fileType: "XLS" });
    assert.equal(xls.filename, "old-sheet.xls");
    assert.equal(xls.mimeType, "application/vnd.ms-excel");
    // .doc name under a WORD badge stays .doc; .xlsx under XLS stays .xlsx.
    assert.equal(
      healGeneratedFileMetadata({ filename: "a.doc", fileType: "WORD", mimeType: DOCX_MIME }).mimeType,
      "application/msword"
    );
    assert.equal(
      healGeneratedFileMetadata({ filename: "b.xlsx", fileType: "XLS", mimeType: "application/vnd.ms-excel" }).mimeType,
      XLSX_MIME
    );
    assert.equal(normalizeFileFormatBadge("WORD"), "docx");
    assert.equal(normalizeFileFormatBadge("DOC"), "doc");
    assert.equal(normalizeFileFormatBadge("EXCEL"), "xlsx");
    assert.equal(normalizeFileFormatBadge("XLS"), "xls");
  });

  it("findCachedGeneratedFile matches healed vs extensionless names", () => {
    const files = [{ filename: "sample_document-v2", fileType: "DOCX", fileIndex: 3 }];
    assert.equal(
      findCachedGeneratedFile(files, { filename: "sample_document-v2.docx", fileIndex: 0 }).fileIndex,
      3
    );
    assert.equal(
      findCachedGeneratedFile([{ filename: "sales.xlsx", fileIndex: 1 }], { filename: "sales", fileIndex: 9 }).fileIndex,
      1
    );
  });

  it("cache key is upstream-v8 (stale reply-text fallback entries evicted)", () => {
    const key = generatedFileCacheKey({ cid: "c1", filename: "a.docx", format: "docx" });
    assert.match(key, /^[a-f0-9]{64}$/);
    const src = fs.readFileSync(new URL("../src/generated-file-cache.mjs", import.meta.url), "utf8");
    assert.ok(src.includes('"upstream-v8"'));
    assert.ok(!src.includes('"render-v6"'));
  });
});

describe("execution-source stripping", () => {
  const pyDocx = [
    "from docx import Document",
    'output_path = "sample.docx"',
    "doc = Document()",
    "doc.save(output_path)",
  ].join("\n");

  it("matches variable-path saves for docx/xlsx/doc/xls", () => {
    assert.equal(isFileExecutionSource(pyDocx), true);
    assert.equal(
      isFileExecutionSource('import openpyxl\npath = "sales.xlsx"\nwb = openpyxl.Workbook()\nwb.save(path)'),
      true
    );
    assert.equal(
      isFileExecutionSource('from docx import Document\np = "legacy.doc"\nDocument().save(p)'),
      true
    );
    assert.equal(
      isFileExecutionSource('import xlwt\np = "old.xls"\nwb = xlwt.Workbook()\nwb.save(p)'),
      true
    );
    assert.equal(
      isFileExecutionSource('import zipfile\nname = "a.docx"\nwith zipfile.ZipFile(name, "w") as z:\n    z.writestr("x", "y")'),
      true
    );
    assert.equal(isFileExecutionSource("from docx import Document\nprint(Document)"), false);
    assert.equal(isFileExecutionSource("print('hello')"), false);
  });

  it("strips 4-backtick CRLF fences and keeps visible code without a file", () => {
    const md = `Here is your file.\r\n\r\n\`\`\`\`python\r\n${pyDocx.replaceAll("\n", "\r\n")}\r\n\`\`\`\`\r\n\r\nDone.`;
    const stripped = stripFileExecutionSource(md, [
      { filename: "sample.docx", fileType: "DOCX" },
    ]);
    assert.ok(!stripped.includes("output_path"), stripped);
    assert.ok(stripped.includes("Done."));
    // Streaming before chip exists: execution source still stripped.
    assert.ok(!stripFileExecutionSource(md, []).includes("output_path"));
    // Canvas document file also counts; code canvas does not.
    assert.ok(!stripFileExecutionSource(md, [{ source: "canvas", filename: "s.docx", format: "docx" }]).includes("output_path"));
    assert.ok(!stripFileExecutionSource(md, [{ source: "canvas", filename: "s.py", format: "py" }]).includes("output_path"));
  });
});

describe("cached-turn healing (sanitize + rehydrate + search)", () => {
  const cachedTurn = {
    turnIndex: 1,
    role: "model",
    markdown:
      "Done.\n\n```python\nfrom docx import Document\noutput_path = \"sample.docx\"\ndoc = Document()\ndoc.save(output_path)\n```",
    generatedFiles: [
      {
        fileId: "gf1",
        fileIndex: 0,
        name: "sample_document-v2",
        filename: "sample_document-v2",
        fileType: "WORD",
        mimeType: "application/octet-stream",
        downloadUrl:
          "/api/gemini/conversations/conv1/generated-file?turnIndex=1&fileIndex=0&filename=sample_document-v2",
        extractionState: "ready",
      },
      {
        fileId: "gf2",
        fileIndex: 1,
        name: "sales",
        filename: "sales",
        fileType: "EXCEL",
        mimeType: "application/octet-stream",
        extractionState: "ready",
      },
      {
        fileId: "gf3",
        fileIndex: 2,
        name: "legacy",
        filename: "legacy",
        fileType: "DOC",
        mimeType: "application/octet-stream",
        extractionState: "ready",
      },
      {
        fileId: "gf4",
        fileIndex: 3,
        name: "old",
        filename: "old",
        fileType: "XLS",
        mimeType: "application/octet-stream",
        extractionState: "ready",
      },
    ],
  };

  it("rehydrate heals files and strips leaked source", () => {
    const { turns } = rehydrateCachedTurns([cachedTurn], { cid: "conv1" });
    const files = turns[0].generatedFiles;
    assert.deepEqual(
      files.map((f) => f.filename),
      ["sample_document-v2.docx", "sales.xlsx", "legacy.doc", "old.xls"]
    );
    assert.equal(files[0].mimeType, DOCX_MIME);
    assert.equal(files[1].mimeType, XLSX_MIME);
    assert.equal(files[2].mimeType, "application/msword");
    assert.equal(files[3].mimeType, "application/vnd.ms-excel");
    assert.match(files[0].downloadUrl, /filename=sample_document-v2\.docx/);
    assert.match(files[0].downloadUrl, /format=docx/);
    assert.ok(!turns[0].markdown.includes("output_path"));
  });

  it("sanitize heals before persisting and search text stays clean", () => {
    const { turns } = sanitizeTurnsForLocalTextCache([cachedTurn], null, { cid: "conv1" });
    assert.equal(turns[0].generatedFiles[0].filename, "sample_document-v2.docx");
    assert.equal(turns[0].generatedFiles[1].filename, "sales.xlsx");
    assert.ok(!turns[0].markdown.includes("output_path"));
    assert.ok(!buildSearchText(turns).includes("output_path"));
    assert.ok(!buildSearchText([cachedTurn]).includes("output_path"));
  });

  it("live extraction heals WORD/EXCEL badges and strips source", () => {
    const turn = normalizeExtractedTurn(
      {
        role: "model",
        markdown:
          "Done.\n\n```python\nimport openpyxl\np = \"sales.xlsx\"\nwb = openpyxl.Workbook()\nwb.save(p)\n```",
        generatedFiles: [
          { name: "sales", filename: "sales", fileType: "EXCEL", mimeType: "application/octet-stream" },
        ],
      },
      { cid: "conv2", turnIndex: 1 }
    );
    assert.equal(turn.generatedFiles[0].filename, "sales.xlsx");
    assert.equal(turn.generatedFiles[0].mimeType, XLSX_MIME);
    assert.match(turn.generatedFiles[0].downloadUrl, /format=xlsx/);
    assert.ok(!turn.markdown.includes("openpyxl"));
  });
});

describe("sidebar order comparator", () => {
  it("rank asc wins over poisoned timestamps; newer local send on top; unassigned not sunk", () => {
    const syncedAt = 10_000;
    const items = [
      { cid: "old-poisoned", updatedAt: 9_999, upstreamRank: 2, upstreamRankSyncedAt: syncedAt },
      { cid: "unassigned", updatedAt: 0, upstreamRank: 1, upstreamRankSyncedAt: syncedAt },
      { cid: "newest", updatedAt: 100, upstreamRank: 0, upstreamRankSyncedAt: syncedAt },
      { cid: "local-send", updatedAt: 20_000, upstreamRank: 5, upstreamRankSyncedAt: syncedAt },
      { cid: "unranked-old", updatedAt: 500, upstreamRank: null, upstreamRankSyncedAt: syncedAt },
    ];
    assert.deepEqual(
      [...items].sort(compareConversationOrder).map((i) => i.cid),
      ["local-send", "newest", "unassigned", "old-poisoned", "unranked-old"]
    );
  });
});

// ---- DB-backed sidebar: rank sync, register/rename/pin no-bump, pagination ----
describe("DB sidebar rank ordering", () => {
  let pool;
  let base;
  let server;
  let upstreamItems = [];

  before(async () => {
    setConfig("relay_secret", "a".repeat(64));
    ensureIsolationSchema(db);
    const now = new Date().toISOString();
    const profile = path.join(testRoot, "data", "slots", "slot-1", "profile");
    fs.mkdirSync(profile, { recursive: true });
    db.prepare(
      "INSERT OR IGNORE INTO gemini_slots(id,name,description,enabled,proxy_override,profile_dir,created_at,updated_at) VALUES ('slot-1','Shared','',1,'',?,?,?)"
    ).run(profile, now, now);
    const addUser = db.prepare(
      "INSERT OR IGNORE INTO users(id,username,password_hash,role,enabled,slot_id,created_at,updated_at) VALUES (?,?, 'x:y', ?,1,'slot-1',?,?)"
    );
    addUser.run("alice", "alice", "user", now, now);
    addUser.run("admin", "adminuser", "admin", now, now);
    pool = createSlotPool({
      db,
      cacheBaseDir: testRoot,
      localTextCache: true,
      autoStartLocalSync: false,
      launchContextFn: async () => { throw new Error("no browser in tests"); },
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    const app = express();
    app.use(createWorkspaceRouter({
      db,
      slotPool: pool,
      uploadStreamRelay: createUploadStreamRelay({ getSlotContext: (sid) => pool.getSlotContext(sid) }),
      mediaStreamRelay: false,
      requireAuth: (req, _res, next) => {
        const id = String(req.headers["x-test-user"] || "alice");
        const row = db.prepare("SELECT id, username, role, slot_id FROM users WHERE id = ?").get(id);
        req.user = { id, username: row?.username || id, role: row?.role || "user", slotId: row?.slot_id || "slot-1" };
        next();
      },
      conversationsMod: {
        listConversations: async () => ({
          items: upstreamItems.map((i) => ({ ...i })),
          pinnedItems: [],
          hasMore: false,
          nextCursor: null,
        }),
        getConversation: async (_rt, { cid }) => ({ cid, title: "Chat " + cid, turns: [] }),
        renameConversation: async (_rt, { cid, title }) => ({ cid, title }),
        pinConversation: async (_rt, { cid, pinned }) => ({ cid, pinned }),
        deleteConversation: async (_rt, { cid }) => ({ cid, deleted: true }),
        refreshMediaTokens: async () => ({ media: [] }),
      },
      chatActionsMod: {},
      workspaceFeaturesMod: {},
    }));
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
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  }

  it("rank order beats poisoned timestamps; unassigned keeps position; pagination after sort", async () => {
    // Poisoned last_message_at: older chats stamped later (pre-fix loop).
    const base_ts = Date.now() - 100_000;
    for (let i = 0; i < 6; i += 1) {
      pool.registerConversationOwner(`cid_rank_${i}`, {
        slotId: "slot-1", userId: "alice", title: `Rank ${i}`,
        lastMessageAt: base_ts + i * 1000, // i=5 (oldest upstream) has largest ts
      });
    }
    upstreamItems = [
      { cid: "cid_rank_0", title: "Rank 0", pinned: false, updatedAt: null },
      { cid: "cid_unassigned_1", title: "Unassigned", pinned: false, updatedAt: null },
      ...[1, 2, 3, 4, 5].map((i) => ({
        cid: `cid_rank_${i}`, title: `Rank ${i}`, pinned: false, updatedAt: null,
      })),
    ];
    const page1 = await call("admin", "GET", "/api/gemini/conversations?limit=3&force=1");
    assert.equal(page1.status, 200, page1.text);
    assert.deepEqual(
      page1.json.items.map((i) => i.cid),
      ["cid_rank_0", "cid_unassigned_1", "cid_rank_1"],
      JSON.stringify(page1.json.items)
    );
    assert.equal(page1.json.hasMore, true);
    const page2 = await call(
      "admin", "GET",
      `/api/gemini/conversations?limit=3&cursor=${page1.json.nextCursor}`
    );
    assert.deepEqual(
      page2.json.items.map((i) => i.cid),
      ["cid_rank_2", "cid_rank_3", "cid_rank_4"]
    );
    const page3 = await call(
      "admin", "GET",
      `/api/gemini/conversations?limit=3&cursor=${page2.json.nextCursor}`
    );
    assert.deepEqual(page3.json.items.map((i) => i.cid), ["cid_rank_5"]);
    assert.equal(page3.json.hasMore, false);

    // Alice never sees the unassigned chat.
    const alice = await call("alice", "GET", "/api/gemini/conversations?limit=10");
    assert.ok(!alice.json.items.some((i) => i.cid === "cid_unassigned_1"));
    assert.deepEqual(
      alice.json.items.map((i) => i.cid),
      ["cid_rank_0", "cid_rank_1", "cid_rank_2", "cid_rank_3", "cid_rank_4", "cid_rank_5"]
    );
  });

  it("register/rename/pin do not bump; newer local send sorts above ranked", async () => {
    const beforeRow = db.prepare(
      "SELECT last_message_at, updated_at FROM user_conversations WHERE slot_id='slot-1' AND cid='cid_rank_5'"
    ).get();
    pool.registerConversationOwner("cid_rank_5", { slotId: "slot-1", userId: "alice" });
    pool.recordSlotConversations("slot-1", ["cid_rank_5", "cid_rank_4"], "alice");
    const renamed = await call("alice", "PATCH", "/api/gemini/conversations/cid_rank_5", { title: "Renamed" });
    assert.equal(renamed.status, 200, renamed.text);
    const pinned = await call("alice", "POST", "/api/gemini/conversations/cid_rank_5/pin", { pinned: true });
    assert.equal(pinned.status, 200, pinned.text);
    const afterRow = db.prepare(
      "SELECT last_message_at, updated_at, title, is_pinned FROM user_conversations WHERE slot_id='slot-1' AND cid='cid_rank_5'"
    ).get();
    assert.equal(afterRow.last_message_at, beforeRow.last_message_at);
    assert.equal(afterRow.updated_at, beforeRow.updated_at);
    assert.equal(afterRow.title, "Renamed");
    assert.equal(afterRow.is_pinned, 1);
    await call("alice", "POST", "/api/gemini/conversations/cid_rank_5/pin", { pinned: false });

    // A real send (explicit lastMessageAt after rank sync) goes on top.
    pool.updateConversationMeta("slot-1", "cid_rank_5", { lastMessageAt: Date.now() + 1000 });
    upstreamItems = [];
    const list = await call("alice", "GET", "/api/gemini/conversations?limit=10");
    assert.equal(list.json.items[0].cid, "cid_rank_5", JSON.stringify(list.json.items.map((i) => i.cid)));
  });

  it("startup backfill ranks from cached lists", () => {
    pool.registerConversationOwner("cid_cached_a", {
      slotId: "slot-1", userId: "alice", title: "Cached A", lastMessageAt: 1000,
    });
    pool.registerConversationOwner("cid_cached_b", {
      slotId: "slot-1", userId: "alice", title: "Cached B", lastMessageAt: 999_999,
    });
    const syncedAt = Date.now();
    db.prepare(
      `INSERT INTO cached_conversation_lists(slot_id, items_json, pinned_json, synced_at)
       VALUES ('slot-1', ?, '[]', ?)
       ON CONFLICT(slot_id) DO UPDATE SET items_json=excluded.items_json, synced_at=excluded.synced_at`
    ).run(
      JSON.stringify([
        { cid: "cid_cached_a", title: "Cached A" },
        { cid: "cid_cached_b", title: "Cached B" },
      ]),
      syncedAt
    );
    // Simulate pre-rank rows, then run the startup schema/backfill.
    db.prepare(
      "UPDATE user_conversations SET upstream_rank=NULL, upstream_rank_synced_at=0 WHERE cid IN ('cid_cached_a','cid_cached_b')"
    ).run();
    ensureIsolationSchema(db);
    const rows = db.prepare(
      "SELECT cid, upstream_rank, upstream_rank_synced_at FROM user_conversations WHERE cid IN ('cid_cached_a','cid_cached_b') ORDER BY upstream_rank ASC"
    ).all();
    assert.deepEqual(rows.map((r) => [r.cid, r.upstream_rank]), [
      ["cid_cached_a", 0],
      ["cid_cached_b", 1],
    ]);
    assert.ok(rows.every((r) => r.upstream_rank_synced_at === syncedAt));
  });
});

// ---- Browser: collapsed panel, shadow chip, hover/overlay/popup download ----
describe("browser extraction + download", () => {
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
    await browser?.close().catch(() => {});
  });

  async function extract(page, html) {
    await page.setContent(`<model-response>${html}</model-response>`);
    return page.evaluate((script) => {
      const extractor = eval(script);
      return extractor.extractModelTurnElement(document.querySelector("model-response"));
    }, BROWSER_TURN_EXTRACTOR_SCRIPT);
  }

  it("collapsed mat-expansion-panel + shadow-DOM chip: source hidden", async (t) => {
    if (!browser) return t.skip("no chromium");
    const page = await browser.newPage();
    const turn = await extract(page, `
      <div class="markdown"><p>Here is your document.</p></div>
      <mat-expansion-panel>
        <mat-expansion-panel-header aria-expanded="false">Code</mat-expansion-panel-header>
        <div class="mat-expansion-panel-content" style="height:0px;overflow:hidden">
          <code-block><pre><code>from docx import Document
output_path = "sample.docx"
doc = Document()
doc.save(output_path)</code></pre></code-block>
        </div>
      </mat-expansion-panel>
      <executable-code><code-block><pre><code>import openpyxl
p = "sales.xlsx"
wb = openpyxl.Workbook()
wb.save(p)</code></pre></code-block></executable-code>
      <div id="host"></div>
      <script>
        const root = document.getElementById("host").attachShadow({ mode: "open" });
        root.innerHTML = '<generated-file><span class="file-name-lr">sample_document-v2</span><span>DOCX</span><button aria-label="Download"></button></generated-file>';
      </script>`);
    assert.ok(!String(turn.markdown).includes("output_path"), turn.markdown);
    assert.ok(!String(turn.markdown).includes("openpyxl"), turn.markdown);
    assert.ok(turn.generatedFiles.length >= 1, JSON.stringify(turn.generatedFiles));
    await page.close().catch(() => {});
  });

  function downloadRuntime(page) {
    return {
      slotId: "slot-dl-test",
      page,
      context: page.context(),
      ensureReady: async () => true,
      enqueue: (fn) => fn(),
      getProxyUrl: () => "",
      getGoogleCookieHeader: async () => "",
    };
  }
  async function collectDownload(runtime, args) {
    const chunks = [];
    let meta = {};
    const result = await downloadGeneratedFile(runtime, {
      ...args,
      _bypassCache: true,
      onStreamReady: async ({ stream, filename, mimeType }) => {
        meta = { filename, mimeType };
        for await (const c of stream) chunks.push(c);
      },
    });
    return { result, meta, buffer: Buffer.concat(chunks) };
  }
  const blobDownloadScript = (name) => `
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 7, 7, 7]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([bytes]));
    a.download = ${JSON.stringify(name)};
    document.body.appendChild(a);
    a.click();
    a.remove();`;

  it("hover-revealed download button is found after hover", async (t) => {
    if (!browser) return t.skip("no chromium");
    const page = await browser.newPage();
    await page.setContent(`
      <model-response>
        <generated-file id="chip">
          <span class="file-name-lr">sample_document-v2</span><span>DOCX</span>
          <div class="chip-lr clickable">preview</div>
        </generated-file>
      </model-response>
      <script>
        const chip = document.getElementById("chip");
        chip.addEventListener("mouseenter", () => {
          if (document.getElementById("hover-dl")) return;
          const btn = document.createElement("button");
          btn.id = "hover-dl";
          btn.className = "download-icon-button";
          btn.setAttribute("aria-label", "Download sample_document-v2.docx");
          btn.addEventListener("click", () => { ${blobDownloadScript("sample_document-v2.docx")} });
          chip.appendChild(btn);
        });
      </script>`);
    const { meta, buffer } = await collectDownload(downloadRuntime(page), {
      userId: "alice", cid: "convHover", turnIndex: 0, fileIndex: 0,
      filename: "sample_document-v2", format: "WORD",
    });
    assert.equal(meta.filename, "sample_document-v2.docx");
    assert.equal(meta.mimeType, DOCX_MIME);
    assert.equal(buffer.subarray(0, 2).toString(), "PK");
    await page.close().catch(() => {});
  });

  it("preview side-panel (immersive-panel) download fallback", async (t) => {
    if (!browser) return t.skip("no chromium");
    const page = await browser.newPage();
    await page.setContent(`
      <model-response>
        <generated-file id="chip">
          <span class="file-name-lr">sales</span><span>EXCEL</span>
          <div class="chip-lr clickable" id="chip-body">preview</div>
        </generated-file>
      </model-response>
      <script>
        document.getElementById("chip-body").addEventListener("click", () => {
          if (document.querySelector("immersive-panel")) return;
          const panel = document.createElement("immersive-panel");
          panel.innerHTML = '<button id="panel-dl" aria-label="Download"><mat-icon>file_download</mat-icon>Download</button>';
          document.body.appendChild(panel);
          document.getElementById("panel-dl").addEventListener("click", () => {
            ${blobDownloadScript("sales.xlsx")}
          });
        });
      </script>`);
    const { meta, buffer } = await collectDownload(downloadRuntime(page), {
      userId: "alice", cid: "convPanel", turnIndex: 0, fileIndex: 0,
      filename: "sales", format: "EXCEL",
    });
    assert.equal(meta.filename, "sales.xlsx");
    assert.equal(meta.mimeType, XLSX_MIME);
    assert.equal(buffer.subarray(0, 2).toString(), "PK");
    await page.close().catch(() => {});
  });

  it("popup tab to Google Docs is captured as export download", async (t) => {
    if (!browser) return t.skip("no chromium");
    const context = await browser.newContext();
    await context.route("https://docs.google.com/**", async (route) => {
      await route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>doc</body></html>" });
    });
    const page = await context.newPage();
    await page.setContent(`
      <model-response>
        <generated-file>
          <span class="file-name-lr">legacy</span><span>DOC</span>
          <button id="dl" aria-label="Download legacy.doc">Download</button>
        </generated-file>
      </model-response>
      <script>
        document.getElementById("dl").addEventListener("click", () => {
          window.open("https://docs.google.com/document/d/abc123XYZ/edit", "_blank");
        });
      </script>`);
    const { Readable } = await import("node:stream");
    let requestedUrl = "";
    const chunks = [];
    let meta = {};
    const result = await downloadGeneratedFile(downloadRuntime(page), {
      userId: "alice", cid: "convPopup", turnIndex: 0, fileIndex: 0,
      filename: "legacy", format: "DOC",
      _bypassCache: true,
      _streamRequest: async (url) => {
        requestedUrl = String(url);
        return {
          status: 200,
          headers: { "content-type": DOCX_MIME },
          stream: Readable.from([Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2])]),
          abort: () => {},
        };
      },
      onStreamReady: async ({ stream, filename, mimeType }) => {
        meta = { filename, mimeType };
        for await (const c of stream) chunks.push(c);
      },
    });
    assert.match(requestedUrl, /docs\.google\.com\/document\/d\/abc123XYZ\/export\?format=docx/);
    assert.equal(result.filename, "legacy.docx");
    assert.equal(meta.filename, "legacy.docx");
    assert.equal(Buffer.concat(chunks).subarray(0, 2).toString(), "PK");
    await context.close().catch(() => {});
  });
});

describe("false Waiting-for-input from code-execution card", () => {
  const probe = "for pkg in ['xlwt', 'xlrd', 'xlutils', 'openpyxl', 'pandas']:\n    try:\n        m = __import__(pkg)\n        print(pkg, \"AVAILABLE\")\n    except ImportError:\n        print(pkg, \"NOT available\")";
  it("strips library-probing execution code and PythonCode output", () => {
    assert.equal(isFileExecutionSource(probe), true);
    const md = "Working on it.\n\n```python\n" + probe + "\n```\n\nGenerating a legacy excel spreadsheetPythonCode output\n" + probe;
    const out = stripFileExecutionSource(md, [], { force: true });
    assert.ok(!out.includes("xlwt"), out);
    assert.ok(!out.includes("PythonCode"), out);
  });
  it("strips pkgutil probing during streaming and all code in thinking", () => {
    const pkgProbe = "import pkgutil\nmods = [m.name for m in pkgutil.iter_modules(\nprint(mods)";
    assert.equal(isFileExecutionSource(pkgProbe), true);
    // Closed and trailing-unclosed (streaming) fences, no file chip yet.
    assert.ok(!stripFileExecutionSource("```python\n" + pkgProbe + "\n```", []).includes("pkgutil"));
    assert.ok(!stripFileExecutionSource("Creating file\n\n```python\n" + pkgProbe, []).includes("pkgutil"));
    // Thinking: any fenced code hidden, even unrecognized/partial.
    const think = normalizeExtractedTurn({
      role: "model", markdown: "ok",
      thinking: { title: "Creating a traditional Excel file using Python libraries",
        text: "```python\n" + pkgProbe,
        steps: [{ kind: "tool", text: "```python\nimport something_internal\nrun()" }] },
    }, { turnIndex: 1 });
    assert.ok(!think.thinking.text.includes("pkgutil"), think.thinking.text);
    assert.deepEqual(think.thinking.steps, []);
    // User-requested ordinary code in reply markdown survives.
    const userCode = "```python\ndef fib(n):\n    return n if n < 2 else fib(n-1) + fib(n-2)\n```";
    assert.ok(stripFileExecutionSource(userCode, []).includes("fib"));
  });
  it("drops cached bogus card and its derived waiting/goal state", () => {
    const turn = normalizeExtractedTurn({
      role: "model", markdown: "Generating…",
      interactiveCards: [{
        kind: "confirmation", status: "pending", nonBlocking: false,
        title: "Generating a legacy excel spreadsheetPythonCode output",
        body: probe, codeBlock: probe,
        actions: [{ label: "Show code", index: 0 }], inputs: [],
      }],
      waitingForUser: { active: true, message: "Waiting for your input" },
      goalStatus: { status: "waiting", label: "Waiting for your input" },
    }, { turnIndex: 1 });
    assert.deepEqual(turn.interactiveCards, []);
    assert.equal(turn.waitingForUser, null);
    assert.equal(turn.goalStatus, null);
  });
  it("keeps genuine pending confirmation waiting", () => {
    const turn = normalizeExtractedTurn({
      role: "model", markdown: "Allow?",
      interactiveCards: [{
        kind: "permission", status: "pending", nonBlocking: false,
        title: "Google Drive", body: "Connect?",
        actions: [{ label: "No thanks", index: 0 }, { label: "Connect", index: 1 }], inputs: [],
      }],
      waitingForUser: { active: true, message: "Waiting for your input" },
      goalStatus: { status: "waiting", label: "Waiting for your input" },
    }, { turnIndex: 1 });
    assert.equal(turn.interactiveCards.length, 1);
    assert.equal(turn.waitingForUser?.active, true);
  });
});
