import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import { READ_ATTACHMENT_STATE_FN, evaluateAttachmentSettle } from "../src/attachment-settle.mjs";
import {
  spawnXclipFromBuffer,
  withArmedFileChooser,
  x11AttachFilesOnPage,
  x11SubmitPromptOnPage,
  clearStaleComposerAttachmentsAndText,
} from "../src/x11-native-input.mjs";
import { streamChatMessage, attachFilesOnPage } from "../src/slot-chat-actions.mjs";
import { createSlotPool } from "../src/slot-pool.mjs";
import { DatabaseSync } from "node:sqlite";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../..");

// Minimal valid 1x1 PNG buffer for real Chromium <img> decoding (naturalWidth === 1)
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TINY_PNG_BUF = Buffer.from(TINY_PNG_B64, "base64");

let sharedBrowser = null;
test.before(async () => {
  sharedBrowser = await chromium.launch({ headless: true });
});
test.after(async () => {
  if (sharedBrowser) await sharedBrowser.close().catch(() => {});
});

/**
 * Starts a local HTTP fixture server mimicking Gemini's `/app` and `/app/<cid>`
 * composer with `.file-preview-container > uploader-file-preview` chips,
 * hover-hidden Remove buttons, file upload picker, and turn submission.
 */
async function startComposerFixtureServer({
  failSecondMultiAttach = false,
  keepUrlOnFailure = false,
} = {}) {
  let reqCount = 0;
  const pageLoads = [];
  const server = http.createServer((req, res) => {
    const urlPath = String(req.url || "/app").split("?")[0];
    pageLoads.push(urlPath);
    const cidMatch = urlPath.match(/^\/app\/([a-zA-Z0-9_-]+)/);
    const existingCid = cidMatch ? cidMatch[1] : "";
    const loadId = ++reqCount;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!DOCTYPE html>
<html>
<head>
<style>
  .file-preview-container { display: flex; gap: 8px; min-height: 24px; }
  uploader-file-preview { display: inline-flex; width: 64px; height: 64px; position: relative; }
  uploader-file-preview img { width: 48px; height: 48px; display: block; }
  .hover-remove-btn { opacity: 0; width: 20px; height: 20px; }
  .cdk-overlay-pane { position: fixed; top: 80px; left: 80px; background: #fff; border: 1px solid #ccc; padding: 8px; }
</style>
</head>
<body>
  <main id="chat-root" data-load-id="${loadId}">
    ${
      existingCid
        ? `<user-query><p>Prior turn in ${existingCid}</p></user-query>
           <model-response><div class="markdown"><p>Prior reply in ${existingCid}</p></div><message-actions><button aria-label="Copy">Copy</button></message-actions></model-response>`
        : ""
    }
  </main>
  <input-area-v2>
    <div class="file-preview-container" data-test-id="file-preview-container" id="preview-row"></div>
    <button id="plus-btn" aria-label="Upload & tools">+</button>
    <input id="file-input" type="file" multiple style="display:none" />
    <rich-textarea>
      <div class="ql-editor" contenteditable="true" role="textbox" id="ed" style="min-width:200px;min-height:40px;"></div>
    </rich-textarea>
    <button id="send-btn" data-test-id="send-button" aria-label="Send message">Send</button>
    <button data-test-id="bard-mode-menu-button">Neon</button>
  </input-area-v2>
  <div class="cdk-overlay-container" id="overlay-root"></div>
  <script>
    window.__pngDataUrl = "data:image/png;base64,${TINY_PNG_B64}";
    window.__attachBatches = [];
    window.__submittedTurns = [];
    window.__forcedFailNextMulti = ${JSON.stringify(Boolean(failSecondMultiAttach))};
    window.__keepUrlOnFailure = ${JSON.stringify(Boolean(keepUrlOnFailure))};
    let cidCounter = 1;

    const previewRow = document.getElementById("preview-row");
    const fileInput = document.getElementById("file-input");
    const overlayRoot = document.getElementById("overlay-root");
    const ed = document.getElementById("ed");
    const sendBtn = document.getElementById("send-btn");
    const main = document.getElementById("chat-root");

    function appendChip(name, { isError = false } = {}) {
      const chip = document.createElement("uploader-file-preview");
      chip.setAttribute("data-name", name);
      if (isError) {
        chip.className = "upload-error";
        chip.innerHTML = '<span>Upload failed: ' + name + '</span>';
      } else {
        const loader = document.createElement("xap-deferred-image-loader");
        const img = document.createElement("img");
        img.src = window.__pngDataUrl;
        loader.appendChild(img);
        const rm = document.createElement("button");
        rm.className = "hover-remove-btn";
        rm.setAttribute("aria-label", "Remove attachment");
        rm.textContent = "x";
        rm.addEventListener("click", () => chip.remove());
        chip.appendChild(loader);
        chip.appendChild(rm);
      }
      previewRow.appendChild(chip);
    }

    document.getElementById("plus-btn").addEventListener("click", () => {
      overlayRoot.innerHTML =
        '<div class="cdk-overlay-backdrop cdk-overlay-backdrop-showing"></div>' +
        '<div class="cdk-overlay-pane"><div role="menu">' +
        '<button role="menuitem" id="upload-files-item">Upload files</button>' +
        '</div></div>';
      document.getElementById("upload-files-item").addEventListener("click", () => {
        overlayRoot.innerHTML = "";
        fileInput.click();
      });
    });

    fileInput.addEventListener("change", () => {
      const files = Array.from(fileInput.files || []);
      window.__attachBatches.push(files.map((f) => f.name));
      if (window.__forcedFailNextMulti && files.length >= 3) {
        // Simulate mid-attach failure: 2 partial chips + 1 .upload-error + open dialog overlay
        appendChip(files[0].name);
        appendChip(files[1].name);
        appendChip(files[2].name, { isError: true });
        overlayRoot.innerHTML =
          '<div class="cdk-overlay-backdrop cdk-overlay-backdrop-showing"></div>' +
          '<div class="cdk-overlay-pane"><div role="dialog"><span>Lightbox stuck</span></div></div>';
        sendBtn.disabled = true;
        fileInput.value = "";
        return;
      }
      for (const f of files) {
        appendChip(f.name);
      }
      fileInput.value = "";
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") overlayRoot.innerHTML = "";
    });

    sendBtn.addEventListener("click", () => {
      if (sendBtn.disabled) return;
      const text = (ed.innerText || ed.textContent || "").trim();
      const chips = Array.from(previewRow.querySelectorAll("uploader-file-preview")).map((c) =>
        c.getAttribute("data-name")
      );
      window.__submittedTurns.push({ text, chips });
      previewRow.innerHTML = "";
      ed.textContent = "";
      if (!location.pathname.startsWith("/app/")) {
        history.replaceState({}, "", "/app/cid_turn_" + (cidCounter++));
      }
      const uq = document.createElement("user-query");
      uq.innerHTML = "<p>" + text + "</p>";
      const mr = document.createElement("model-response");
      mr.innerHTML =
        '<div class="markdown"><p>Reply to: ' + text + ' (attachments=' + chips.length + ')</p></div>' +
        '<message-actions><button aria-label="Copy">Copy</button></message-actions>';
      main.appendChild(uq);
      main.appendChild(mr);
    });
  </script>
</body>
</html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin, pageLoads };
}

function makeImg(name) {
  return { name, mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BUF) };
}

function makeImgPair(names) {
  const stagedFiles = names.map((name) => makeImg(name));
  const uploads = names.map((name, idx) => ({
    uploadPath: `staged://test_${idx}_${name}`,
    name,
    mimeType: "image/png",
    size: TINY_PNG_BUF.length,
  }));
  return { uploads, stagedFiles };
}

function makeRuntime(page, origin, extra = {}) {
  const rt = {
    slotId: "slot-photo-test",
    appOrigin: origin,
    page,
    isTempSession: () => false,
    ensureReady: async () => {},
    getAccountTier: () => "pro",
    effectiveTaskModeAvailable: () => true,
    registerAbort: () => {},
    clearAbort: () => {},
    ...extra,
  };
  rt.enqueue = async (fn) => fn(rt);
  return rt;
}

// ============================================================================
// TEST A: 1 image -> 3 images -> plain text new chat (happy path)
// ============================================================================

test("Test A (Bug 1 happy path): 1 image -> 3 images in single .file-preview-container -> plain text new chat", async () => {
  const { server, origin } = await startComposerFixtureServer();
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  const rt = makeRuntime(page, origin);
  try {
    await page.goto(`${origin}/app`, { waitUntil: "domcontentloaded" });

    // Unit-verify READ_ATTACHMENT_STATE_FN directly on 1 chip vs 3 chips inside 1 .file-preview-container
    const emptyState = await page.evaluate(READ_ATTACHMENT_STATE_FN, []);
    assert.equal(emptyState.chipCount, 0);

    // Turn 1: attach 1 image in new chat -> succeeds with chipCount === 1
    const r1 = await streamChatMessage(
      rt,
      {
        userId: "u1",
        cid: "",
        prompt: "Describe photo 1",
        model: "neon",
        ...makeImgPair(["photo1.png"]),
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.equal(r1.ok, true);
    assert.ok(r1.cid, "Turn 1 must establish a conversation cid");
    assert.match(r1.turn.markdown, /attachments=1/);
    assert.equal(page._gemDirty, false, "clean completion clears _gemDirty");

    // Turn 2: attach 3 images in SAME conversation inside 1 .file-preview-container -> all 3 settle, zero duplicate re-attach
    const batchesBeforeTurn2 = await page.evaluate(() => window.__attachBatches.length);
    const r2 = await streamChatMessage(
      rt,
      {
        userId: "u1",
        cid: r1.cid,
        prompt: "Compare all 3 photos",
        model: "neon",
        ...makeImgPair(["p1.png", "p2.png", "p3.png"]),
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.equal(r2.ok, true);
    assert.match(r2.turn.markdown, /attachments=3/);
    const batchesAfterTurn2 = await page.evaluate(() => window.__attachBatches.length);
    assert.equal(
      batchesAfterTurn2 - batchesBeforeTurn2,
      1,
      "3 images must settle in 1 single attach pass without duplicate pre-send re-attach"
    );

    // Turn 3: open New Chat (cid: "") and send plain text -> succeeds cleanly
    const r3 = await streamChatMessage(
      rt,
      {
        userId: "u1",
        cid: "",
        prompt: "Plain text in new chat",
        model: "neon",
        stagedFiles: [],
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.equal(r3.ok, true);
    assert.match(r3.turn.markdown, /Plain text in new chat \(attachments=0\)/);
    assert.equal(page._gemDirty, false);
  } finally {
    await context.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Test A2: READ_ATTACHMENT_STATE_FN counts 3 leaf chips inside 1 .file-preview-container & hover-hidden remove buttons; non-multiple <input> handles 3 files", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`<!DOCTYPE html><html><head><style>
      .file-preview-container { display: flex; }
      uploader-file-preview { display: inline-block; width: 40px; height: 40px; }
      .rm { opacity: 0; width: 12px; height: 12px; }
    </style></head><body>
      <input-area-v2>
        <div class="file-preview-container" data-test-id="file-preview-container">
          <uploader-file-preview><xap-deferred-image-loader><img src="data:image/png;base64,${TINY_PNG_B64}" width="20" height="20"></xap-deferred-image-loader><button class="rm" aria-label="Remove attachment">x</button></uploader-file-preview>
          <uploader-file-preview><xap-deferred-image-loader><img src="data:image/png;base64,${TINY_PNG_B64}" width="20" height="20"></xap-deferred-image-loader><button class="rm" aria-label="Delete">x</button></uploader-file-preview>
          <uploader-file-preview><xap-deferred-image-loader><img src="data:image/png;base64,${TINY_PNG_B64}" width="20" height="20"></xap-deferred-image-loader><button class="rm" aria-label="删除">x</button></uploader-file-preview>
        </div>
        <input-companion-chip><button aria-label="Remove image tool">Images</button></input-companion-chip>
        <button class="stop-task-button" aria-label="Cancel task">Cancel</button>
        <button data-test-id="send-button" aria-label="Send message">Send</button>
        <input id="single-only" type="file" />
      </input-area-v2>
    </body></html>`);

    const st = await page.evaluate(READ_ATTACHMENT_STATE_FN, []);
    assert.equal(st.chipCount, 3, "must count 3 inner chips inside 1 .file-preview-container, not 1");
    assert.equal(st.previewImgCount, 3, "must count all 3 xap-deferred-image-loader preview images");
    assert.equal(st.readyImgs, 3, "all 3 images decoded");
    assert.equal(st.hasOverlayOrDialog, false);

    const before = { chipCount: 0, previewImgCount: 0, readyImgs: 0, progressCount: 0, errorChips: 0, sendEnabled: false, nameMatches: 0 };
    const ev = evaluateAttachmentSettle(st, before, { files: 3, images: 3 });
    assert.equal(ev.ready, true);
    assert.equal(ev.reason, "chips_settled");

    // Verify non-multiple <input type="file"> fallback does not throw on 3 files
    await page.setContent(`<!DOCTYPE html><html><head><style>
      uploader-file-preview { display: inline-block; width: 32px; height: 32px; }
    </style></head><body>
      <input-area-v2>
        <div class="file-preview-container" id="row"></div>
        <input id="non-multi" type="file" />
        <button data-test-id="send-button" aria-label="Send message">Send</button>
      </input-area-v2>
      <script>
        const inp = document.getElementById("non-multi");
        inp.addEventListener("change", () => {
          for (const f of Array.from(inp.files || [])) {
            const c = document.createElement("uploader-file-preview");
            c.innerHTML = '<img src="data:image/png;base64,${TINY_PNG_B64}" width="16" height="16">';
            document.getElementById("row").appendChild(c);
          }
        });
      </script>
    </body></html>`);
    await attachFilesOnPage(page, [makeImg("a.png"), makeImg("b.png"), makeImg("c.png")]);
    const stAfter = await page.evaluate(READ_ATTACHMENT_STATE_FN, []);
    assert.equal(stAfter.chipCount, 3, "non-multiple <input type=file> fallback must attach all 3 files");
  } finally {
    await context.close();
  }
});

// ============================================================================
// TEST B: 1 image -> forced 3-image mid-attach failure -> New Chat & same-cid recovery
// ============================================================================

test("Test B (Bug 1 forced-failure self-healing): 1 image OK -> 3-image mid-attach error -> plain text New Chat (same /app URL!) & same-cid both recover cleanly", async () => {
  const { server, origin, pageLoads } = await startComposerFixtureServer({ failSecondMultiAttach: true });
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  const dismissCalls = [];
  const rt = makeRuntime(page, origin, {
    nativeX11Display: ":77",
    _forceX11DismissForTest: true,
    _x11DismissModals: async (disp) => {
      dismissCalls.push(disp);
    },
  });

  try {
    // 1) Turn 1: 1 image on /app -> succeeds (note: use DOM path since URL is 127.0.0.1, not gemini.google.com)
    await page.goto(`${origin}/app`, { waitUntil: "domcontentloaded" });
    const r1 = await streamChatMessage(
      rt,
      {
        userId: "u1",
        cid: "",
        prompt: "First photo OK",
        model: "neon",
        ...makeImgPair(["ok1.png"]),
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.equal(r1.ok, true);
    const existingCid = r1.cid;
    assert.ok(existingCid);

    // 2a) Forced 3-image mid-attach failure on /app (URL stays /app, leaves 2 chips + .upload-error + open dialog + disabled Send)
    await page.goto(`${origin}/app`, { waitUntil: "domcontentloaded" });
    await assert.rejects(
      () =>
        streamChatMessage(
          rt,
          {
            userId: "u1",
            cid: "",
            prompt: "Three photos failing on /app",
            model: "neon",
            ...makeImgPair(["f1.png", "f2.png", "f3.png"]),
            pollIntervalMs: 40,
          },
          () => {}
        ),
      /upload|attachment|retry|busy/i
    );
    assert.ok(dismissCalls.length >= 1, "forced failure must invoke X11 modal/dialog Escape dismissal");
    assert.equal(page._gemDirty, true, "forced failure must keep page._gemDirty === true");

    // 3a) Turn 3 (New Chat on /app when URL ALREADY is /app!): navigatePageIfNeeded MUST reload cleanly and plain text succeeds!
    const loadsBeforeNewChat = pageLoads.length;
    const rNewChat = await streamChatMessage(
      rt,
      {
        userId: "u1",
        cid: "",
        prompt: "Recovered plain text in New Chat",
        model: "neon",
        stagedFiles: [],
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.equal(rNewChat.ok, true);
    assert.ok(pageLoads.length > loadsBeforeNewChat, "dirty /app page must reload cleanly on New Chat");
    assert.match(rNewChat.turn.markdown, /Recovered plain text in New Chat \(attachments=0\)/);
    assert.equal(page._gemDirty, false);

    // 2b) Forced 3-image mid-attach failure on existing /app/<cid>
    await assert.rejects(
      () =>
        streamChatMessage(
          rt,
          {
            userId: "u1",
            cid: existingCid,
            prompt: "Three photos failing in existing cid",
            model: "neon",
            ...makeImgPair(["e1.png", "e2.png", "e3.png"]),
            pollIntervalMs: 40,
          },
          () => {}
        ),
      /upload|attachment|retry|busy/i
    );
    assert.equal(page._gemDirty, true);

    // 3b) Turn 3 (same-cid plain text recovery): MUST reload /app/<cid> and succeed!
    const loadsBeforeSameCid = pageLoads.length;
    const rSameCid = await streamChatMessage(
      rt,
      {
        userId: "u1",
        cid: existingCid,
        prompt: "Recovered plain text in same cid",
        model: "neon",
        stagedFiles: [],
        pollIntervalMs: 40,
      },
      () => {}
    );
    assert.equal(rSameCid.ok, true);
    assert.ok(pageLoads.length > loadsBeforeSameCid, "dirty /app/<cid> must reload cleanly on same-cid retry");
    assert.match(rSameCid.turn.markdown, /Recovered plain text in same cid \(attachments=0\)/);
    assert.equal(page._gemDirty, false);
  } finally {
    await context.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Test B2: SlotRuntime._releasePooledPage self-heals dirty this.page and replaces wedged primary tab", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE gemini_slots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      proxy_override TEXT NOT NULL DEFAULT '',
      task_mode_policy TEXT NOT NULL DEFAULT 'auto',
      task_takeover_policy TEXT NOT NULL DEFAULT 'dedicated_only',
      account_tier TEXT NOT NULL DEFAULT '',
      profile_dir TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `);
  db.prepare(
    "INSERT INTO gemini_slots(id, name, enabled, task_mode_policy, task_takeover_policy, account_tier, profile_dir, created_at, updated_at) VALUES ('s1', 'S1', 1, 'auto', 'dedicated_only', 'pro', '', '2026-01-01', '2026-01-01')"
  ).run();

  const pool = createSlotPool({ db, maxConcurrentTabs: 2 });
  try {
    const rt = pool.getSlotRuntime("s1");

    // Case 1: responsive dirty primary page navigates back to /app and clears _gemDirty
    const navigatedTo = [];
    const responsivePage = {
      _gemDirty: true,
      isClosed: () => false,
      url: () => "https://gemini.google.com/app/cid_poisoned",
      evaluate: async () => true,
      goto: async (u) => {
        navigatedTo.push(u);
      },
    };
    rt.page = responsivePage;
    rt._releasePooledPage(responsivePage, { recycle: false });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(navigatedTo.length, 1);
    assert.equal(navigatedTo[0], "https://gemini.google.com/app");
    assert.equal(responsivePage._gemDirty, false);
    assert.equal(rt._primaryPageInUse, false);

    // Case 2: wedged primary page (evaluate rejects / goto throws) is replaced via context.newPage()
    let closedWedged = false;
    const freshPage = {
      isClosed: () => false,
      setDefaultTimeout: () => {},
      evaluate: async () => true,
    };
    const wedgedPage = {
      _gemDirty: true,
      isClosed: () => false,
      url: () => "https://gemini.google.com/app",
      evaluate: async () => {
        throw new Error("Target wedged");
      },
      close: async () => {
        closedWedged = true;
      },
    };
    rt.context = { newPage: async () => freshPage };
    rt.page = wedgedPage;
    rt._releasePooledPage(wedgedPage, { recycle: false });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(rt.page, freshPage, "wedged primary tab must be swapped with a fresh replacement page");
    assert.equal(closedWedged, true, "wedged tab must be closed");
    assert.equal(rt._primaryPageInUse, false);
  } finally {
    await pool.shutdownAll();
    db.close();
  }
});

// ============================================================================
// TEST C: Clipboard zero-/tmp & ENOSPC-proof piping + CDP filechooser pre-arm
// ============================================================================

test("Test C (Bug 1 static + unit): x11-native-input never touches /tmp or os.tmpdir, pipes xclip stdin directly, and pre-arms CDP before X11 click", async () => {
  // 1. Static check: zero /tmp, zero os.tmpdir(), zero resolveClipTmpDir, zero writeFileSync in x11-native-input.mjs
  const src = fs.readFileSync(path.join(REPO_ROOT, "server/src/x11-native-input.mjs"), "utf8");
  assert.doesNotMatch(src, /os\.tmpdir/, "x11-native-input.mjs must NEVER reference os.tmpdir()");
  assert.doesNotMatch(src, /\/tmp\b/, "x11-native-input.mjs must NEVER reference /tmp");
  assert.doesNotMatch(src, /resolveClipTmpDir/, "resolveClipTmpDir must be deleted");
  assert.doesNotMatch(src, /writeFileSync/, "x11-native-input.mjs must NEVER write temp clipboard files");

  // 2. Unit check: spawnXclipFromBuffer pipes payload directly to child.stdin with stdio: ["pipe", "ignore", "ignore"]
  let capturedSpawn = null;
  let writtenBytes = null;
  const fakeSpawn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = (buf) => {
      writtenBytes = Buffer.from(buf);
      process.nextTick(() => child.emit("close", 0, null));
    };
    child.kill = () => {};
    capturedSpawn = { bin, args, opts };
    return child;
  };
  await spawnXclipFromBuffer(":77", TINY_PNG_BUF, "image/png", { spawnFn: fakeSpawn });
  assert.equal(capturedSpawn.bin, "xclip");
  assert.deepEqual(capturedSpawn.args, ["-selection", "clipboard", "-t", "image/png", "-i"]);
  assert.deepEqual(capturedSpawn.opts.stdio, ["pipe", "ignore", "ignore"]);
  assert.equal(capturedSpawn.opts.env.DISPLAY, ":77");
  assert.deepEqual(writtenBytes, TINY_PNG_BUF);

  // 3. Unit check: withArmedFileChooser awaits CDP Page.setInterceptFileChooserDialog({ enabled: true }) BEFORE triggerFn clicks
  const timeline = [];
  const fakeCdp = {
    send: async (method, params) => {
      timeline.push(`cdp:${method}:${params?.enabled}`);
    },
    detach: async () => {
      timeline.push("cdp:detach");
    },
  };
  const fakePage = {
    context: () => ({
      newCDPSession: async () => {
        timeline.push("cdp:newSession");
        return fakeCdp;
      },
    }),
    waitForEvent: (ev) => {
      timeline.push(`waitForEvent:${ev}`);
      return new Promise((resolve) => {
        fakePage._resolveChooser = resolve;
      });
    },
  };
  const chooserObj = { setFiles: async () => {} };
  const gotChooser = await withArmedFileChooser(
    fakePage,
    async () => {
      timeline.push("trigger:xdotool_click");
      fakePage._resolveChooser(chooserObj);
    },
    { timeout: 2000, display: ":77", xdoFn: async () => {} }
  );
  assert.equal(gotChooser, chooserObj);
  const armIdx = timeline.indexOf("cdp:Page.setInterceptFileChooserDialog:true");
  const clickIdx = timeline.indexOf("trigger:xdotool_click");
  const disarmIdx = timeline.indexOf("cdp:Page.setInterceptFileChooserDialog:false");
  assert.ok(armIdx >= 0 && clickIdx > armIdx, `CDP intercept must arm BEFORE click, got ${JSON.stringify(timeline)}`);
  assert.ok(disarmIdx > clickIdx, `CDP intercept must disarm in finally, got ${JSON.stringify(timeline)}`);

  // 4. Real Chromium check: withArmedFileChooser + real CDP session intercepts real <input type="file"> click
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`<!DOCTYPE html><html><body>
      <button id="open-btn">Upload files</button>
      <input id="inp" type="file" multiple style="display:none" />
      <script>
        window.__got = [];
        document.getElementById("open-btn").addEventListener("click", () => document.getElementById("inp").click());
        document.getElementById("inp").addEventListener("change", (e) => {
          window.__got = Array.from(e.target.files || []).map((f) => f.name);
        });
      </script>
    </body></html>`);
    const realChooser = await withArmedFileChooser(
      page,
      () => page.click("#open-btn"),
      { timeout: 4000 }
    );
    await realChooser.setFiles([makeImg("real1.png"), makeImg("real2.png"), makeImg("real3.png")]);
    const names = await page.evaluate(() => window.__got);
    assert.deepEqual(names, ["real1.png", "real2.png", "real3.png"]);

    // 5. Clipboard ENOSPC/error in x11SubmitPromptOnPage falls cleanly through to attempt 3 (INSERT_COMPOSER_TEXT_FN)
    await page.setContent(`<!DOCTYPE html><html><body>
      <input-area-v2>
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox" id="ed" style="width:200px;height:40px;"></div></rich-textarea>
      </input-area-v2>
      <script>
        window.__submitted = false;
        document.getElementById("ed").addEventListener("keydown", () => { window.__submitted = true; });
      </script>
    </body></html>`);
    let entered = false;
    const submitRes = await x11SubmitPromptOnPage(page, {
      display: ":99",
      promptText: "Fallback prompt survives xclip error",
      mode: "chat",
      model: "",
      _writeClipboard: async () => {
        throw new Error("xclip failed (simulated ENOSPC)");
      },
      _xdo: async (_disp, args) => {
        if (args[0] === "key" && args[1] === "Return") {
          entered = true;
          await page.evaluate(() => {
            const mr = document.createElement("model-response");
            mr.textContent = "ok";
            document.body.appendChild(mr);
          });
        }
      },
    });
    assert.equal(entered, true, "xclip error must not abort send; must fall through to attempt 3 insertText + Return");
    assert.equal(submitRes.submitted, true);

    // 6. Verify clearStaleComposerAttachmentsAndText cleans chips & marks _gemDirty on stuck error chip
    await page.setContent(`<!DOCTYPE html><html><head><style>
      uploader-file-preview { display: inline-block; width: 30px; height: 30px; }
    </style></head><body>
      <input-area-v2>
        <div class="file-preview-container">
          <uploader-file-preview class="upload-error"><span>Stuck error</span></uploader-file-preview>
        </div>
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox">leftover text</div></rich-textarea>
      </input-area-v2>
    </body></html>`);
    const cleanRes = await clearStaleComposerAttachmentsAndText(page);
    assert.equal(cleanRes.cleaned, false);
    assert.equal(page._gemDirty, true);

    // 7. Verify x11AttachFilesOnPage routes 1 image via clipboard and 3 images as a single batch via filechooser
    await page.setContent(`<!DOCTYPE html><html><head><style>
      .file-preview-container { display: flex; }
      uploader-file-preview { display: inline-block; width: 32px; height: 32px; }
    </style></head><body>
      <input-area-v2>
        <div class="file-preview-container" id="row"></div>
        <button id="plus" aria-label="Upload & tools">+</button>
        <input id="inp" type="file" multiple style="display:none" />
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox" id="ed" style="width:200px;height:40px;"></div></rich-textarea>
        <button data-test-id="send-button" aria-label="Send message">Send</button>
      </input-area-v2>
      <div class="cdk-overlay-container" id="ov"></div>
      <script>
        window.__clipPastes = 0;
        window.__pickerBatches = [];
        document.getElementById("plus").addEventListener("click", () => {
          document.getElementById("ov").innerHTML =
            '<div class="cdk-overlay-pane"><div role="menu"><button role="menuitem" id="up">Upload files</button></div></div>';
          document.getElementById("up").addEventListener("click", () => {
            document.getElementById("ov").innerHTML = "";
            document.getElementById("inp").click();
          });
        });
        document.getElementById("inp").addEventListener("change", () => {
          const files = Array.from(document.getElementById("inp").files || []);
          window.__pickerBatches.push(files.map((f) => f.name));
          for (const f of files) {
            const c = document.createElement("uploader-file-preview");
            c.innerHTML = '<img src="data:image/png;base64,${TINY_PNG_B64}" width="16" height="16">';
            document.getElementById("row").appendChild(c);
          }
          document.getElementById("inp").value = "";
        });
      </script>
    </body></html>`);

    let clipCalls = 0;
    let lastPt = { x: 0, y: 0 };
    const simXdo = async (_disp, args) => {
      if (args[0] === "mousemove") {
        lastPt = { x: Number(args[2]), y: Number(args[3]) };
      } else if (args[0] === "click") {
        // Translate simulated X11 coords back into viewport clicks
        await page.evaluate(({ x, y }) => {
          const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
          const vx = x - (window.screenX || 0);
          const vy = y - (window.screenY || 0) - chromeTop;
          const el = document.elementFromPoint(vx, vy);
          if (el) el.click();
        }, lastPt);
      } else if (args[0] === "key" && args.includes("ctrl+v")) {
        await page.evaluate((b64) => {
          window.__clipPastes += 1;
          const c = document.createElement("uploader-file-preview");
          c.innerHTML = '<img src="data:image/png;base64,' + b64 + '" width="16" height="16">';
          document.getElementById("row").appendChild(c);
        }, TINY_PNG_B64);
      }
    };

    const oneRes = await x11AttachFilesOnPage(page, [makeImg("single.png")], {
      display: ":99",
      _xdo: simXdo,
      _writeClipboardBinary: async () => { clipCalls += 1; },
    });
    assert.equal(oneRes.ok, true);
    assert.equal(clipCalls, 1, "single image uses fast clipboard paste");

    // Clear row then attach 3 images -> MUST batch via filechooser, ZERO clipboard calls!
    await page.evaluate(() => { document.getElementById("row").innerHTML = ""; });
    const threeRes = await x11AttachFilesOnPage(page, [makeImg("m1.png"), makeImg("m2.png"), makeImg("m3.png")], {
      display: ":99",
      _xdo: simXdo,
      _writeClipboardBinary: async () => { clipCalls += 1; },
    });
    assert.equal(threeRes.ok, true);
    assert.equal(clipCalls, 1, "3 images must route via batch filechooser, NOT 3 sequential clipboard transfers");
    const pickerBatches = await page.evaluate(() => window.__pickerBatches);
    assert.deepEqual(pickerBatches, [["m1.png", "m2.png", "m3.png"]]);
  } finally {
    await context.close();
  }
});
