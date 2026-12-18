import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assessExpectedMediaWait,
  attachFilesOnPage,
  chooseConfirmationButtonIndex,
  classifyTransientSnapshotError,
  configurePageComposer,
  expectedMediaKindsForTools,
  normalizeActionError,
  resolveChatToolTiming,
  runPageStreamingLoop,
} from "../src/slot-chat-actions.mjs";
import { TurnDeltaTracker } from "../src/stream-rpc-parser.mjs";
import { X11_TOOL_SPECS, X11_STALE_ONLY_TOOL_SPECS, x11ReadActiveToolsOnPage } from "../src/x11-native-input.mjs";

// ---------------------------------------------------------------------------
// Pure logic: timing, media-wait assessment, confirmation choice, X11 vocab
// ---------------------------------------------------------------------------

test("resolveChatToolTiming raises route timeout floor for media/research", () => {
  const video = resolveChatToolTiming({ tools: ["video_gen"], timeoutMs: 180_000 });
  assert.equal(video.timeoutMs, 600_000);
  assert.equal(video.stallTimeoutMs, 120_000);
  assert.equal(video.allowStallRetry, false);
  assert.deepEqual(video.mediaKinds, ["video"]);

  const music = resolveChatToolTiming({ tools: ["music_gen"] });
  assert.equal(music.timeoutMs, 600_000);
  assert.deepEqual(music.mediaKinds, ["audio", "video"]);

  const research = resolveChatToolTiming({ tools: ["deep_research"], timeoutMs: 180_000 });
  assert.equal(research.timeoutMs, 600_000);
  assert.equal(research.allowStallRetry, false);

  const image = resolveChatToolTiming({ tools: ["image_gen"] });
  assert.equal(image.timeoutMs, 300_000);
  assert.equal(image.stallTimeoutMs, 65_000);
  assert.equal(image.allowStallRetry, true);

  const plain = resolveChatToolTiming({ tools: [], timeoutMs: 180_000, model: "neon" });
  assert.equal(plain.timeoutMs, 180_000);
  assert.equal(plain.stallTimeoutMs, 45_000);
  assert.equal(plain.allowStallRetry, true);

  // A larger explicit timeout is honored.
  assert.equal(resolveChatToolTiming({ tools: ["video_gen"], timeoutMs: 900_000 }).timeoutMs, 900_000);
  assert.deepEqual(expectedMediaKindsForTools(["canvas"]), []);
});

test("assessExpectedMediaWait holds, fails, or settles correctly", () => {
  const base = { expectKinds: ["video"], graceMs: 90_000 };
  assert.equal(assessExpectedMediaWait({ ...base, media: [{ kind: "video" }] }).reason, "media_present");
  // Pending with active generation: hold indefinitely (loop deadline bounds).
  assert.equal(
    assessExpectedMediaWait({ ...base, hasPendingGenMedia: true, hasActiveGenerationSignal: true, graceElapsedMs: 999_999 }).hold,
    true
  );
  // Settled placeholder text, grace not yet elapsed: hold.
  assert.equal(
    assessExpectedMediaWait({ ...base, markdown: "Creating your video…", graceElapsedMs: 1000 }).hold,
    true
  );
  // Grace elapsed, still placeholder: fail, not done with media=[].
  assert.equal(
    assessExpectedMediaWait({ ...base, markdown: "Creating your video…", graceElapsedMs: 91_000 }).fail,
    true
  );
  // Raw media dropped during extraction: hold for the media grace, then fail.
  assert.equal(
    assessExpectedMediaWait({ ...base, rawMediaCount: 1, graceElapsedMs: 5_000 }).hold,
    true
  );
  assert.equal(
    assessExpectedMediaWait({ ...base, rawMediaCount: 1, graceElapsedMs: 91_000 }).reason,
    "media_extraction_failed"
  );
  // Active generation signal alone holds: text description arriving before
  // the image card must not settle text-only.
  assert.equal(
    assessExpectedMediaWait({
      expectKinds: ["image"],
      graceMs: 45_000,
      hasActiveGenerationSignal: true,
      markdown: "为您生成了一张清晨山间木屋露台的照片：远处是阿尔卑斯山。",
      graceElapsedMs: 999_999,
    }).hold,
    true
  );
  // Text claiming an image was generated, none extracted, grace elapsed:
  // extraction failure, not a text answer.
  assert.equal(
    assessExpectedMediaWait({
      expectKinds: ["image"],
      graceMs: 45_000,
      markdown: "为您生成了一张清晨山间木屋露台的照片：远处是阿尔卑斯山，前景有木质露台和花盆，画面非常宁静。",
      graceElapsedMs: 46_000,
    }).reason,
    "media_extraction_failed"
  );
  // Substantive text answer (upstream refusal) after grace: settle with text.
  const refusal = assessExpectedMediaWait({
    ...base,
    markdown: "I can't create that video because it violates policy. ".repeat(6),
    graceElapsedMs: 91_000,
  });
  assert.deepEqual([refusal.hold, refusal.fail], [false, false]);
  // Refusal settles immediately, without waiting out the grace.
  assert.equal(
    assessExpectedMediaWait({ ...base, markdown: "Sorry, I cannot generate that video for you.", graceElapsedMs: 0 }).hold,
    false
  );
  // No media expected: never hold.
  assert.equal(assessExpectedMediaWait({ expectKinds: [], graceElapsedMs: 999_999 }).hold, false);
});

test("chooseConfirmationButtonIndex prefers one-time Allow over Always allow", () => {
  assert.equal(chooseConfirmationButtonIndex(["Always allow", "Allow once", "Deny"]), 1);
  assert.equal(chooseConfirmationButtonIndex(["始终允许", "本次允许", "拒绝"]), 1);
  assert.equal(chooseConfirmationButtonIndex(["Allow", "Always allow"]), 0);
  // Always only when it is the sole allow option.
  assert.equal(chooseConfirmationButtonIndex(["Always allow", "Deny"]), 0);
  assert.equal(chooseConfirmationButtonIndex(["Allow", "Deny"], "deny"), 1);
});

test("X11 tool vocabulary covers Chinese upstream labels", () => {
  const matches = (toolId, label) => new RegExp(X11_TOOL_SPECS[toolId].itemRe, "i").test(label);
  assert.ok(matches("image_gen", "生成图像"));
  assert.ok(matches("image_gen", "创建图片"));
  assert.ok(matches("image_gen", "Create images"));
  assert.ok(matches("video_gen", "生成视频"));
  assert.ok(matches("music_gen", "创建音乐"));
  assert.equal(X11_TOOL_SPECS.canvas, undefined);
  assert.ok(X11_STALE_ONLY_TOOL_SPECS.canvas.chipWords.includes("画布"));
  assert.ok(matches("deep_research", "深度研究"));
  assert.ok(!matches("image_gen", "生成视频"));
});

// ---------------------------------------------------------------------------
// Streaming loop: pending video placeholder must not settle without media
// ---------------------------------------------------------------------------

test("runPageStreamingLoop holds for pending video, then completes with media", async () => {
  const emitted = [];
  let cid = "cid-video";
  const emitter = {
    getCid: () => cid,
    setCid: (v) => { cid = v; },
    getTriplet: () => ({ userId: "u-v", cid, requestId: "req-v" }),
    emitEvent: (event, data) => emitted.push({ event, data }),
  };
  const startedAt = Date.now();
  const res = await runPageStreamingLoop({
    runtime: {
      slotId: "slot-v",
      bindCidPage: () => {},
      signMediaToken: () => "/api/gemini/media/fake-token",
    },
    page: { isClosed: () => false },
    tripletEmitter: emitter,
    controller: new AbortController(),
    tracker: new TurnDeltaTracker(),
    activeRecord: { turnIndex: 1, latestTurn: null },
    wakeup: { wait: (ms) => new Promise((r) => setTimeout(r, ms)), getMutationCount: () => 0 },
    pollIntervalMs: 15,
    timeoutMs: 5000,
    stallTimeoutMs: 0,
    stableTicksRequired: 2,
    expectMediaKinds: ["video"],
    mediaGraceMs: 90_000,
    requestedTools: ["video_gen"],
    readSnapshot: async () => {
      const elapsed = Date.now() - startedAt;
      if (elapsed < 150) {
        // Placeholder text + pending card, no Stop button: old code settled here.
        return {
          found: true,
          turnIndex: 1,
          cid,
          isGenerating: true,
          hasPendingGenVideo: true,
          hasPendingGenMedia: true,
          hasActiveGenerationSignal: false,
          hasActionBar: true,
          rawTurn: { role: "model", markdown: "Creating your video…", media: [] },
        };
      }
      return {
        found: true,
        turnIndex: 1,
        cid,
        isGenerating: false,
        hasPendingGenMedia: false,
        hasActionBar: true,
        rawTurn: {
          role: "model",
          markdown: "Here is your video.",
          media: [
            {
              kind: "video",
              upstreamUrl: "https://lh3.googleusercontent.com/rd-gg/video-1",
              url: "https://lh3.googleusercontent.com/rd-gg/video-1",
              mimeType: "video/mp4",
              filename: "video-1.mp4",
            },
          ],
        },
      };
    },
  });
  assert.equal(res.stopped, false);
  assert.ok(Date.now() - startedAt >= 150, "loop must not settle on the placeholder");
  assert.ok(
    (res.turn.media || []).some((m) => m.kind === "video"),
    `expected video media, got ${JSON.stringify(res.turn.media)}`
  );
  assert.ok(emitted.some((e) => e.event === "status" && e.data.stage === "generating_video"));
});

test("runPageStreamingLoop fails instead of done with media=[] after grace", async () => {
  let cid = "cid-video-2";
  const emitter = {
    getCid: () => cid,
    setCid: (v) => { cid = v; },
    getTriplet: () => ({ userId: "u-v", cid, requestId: "req-v2" }),
    emitEvent: () => {},
  };
  await assert.rejects(
    () =>
      runPageStreamingLoop({
        runtime: { slotId: "slot-v", bindCidPage: () => {} },
        page: { isClosed: () => false },
        tripletEmitter: emitter,
        controller: new AbortController(),
        tracker: new TurnDeltaTracker(),
        activeRecord: { turnIndex: 1, latestTurn: null },
        wakeup: { wait: (ms) => new Promise((r) => setTimeout(r, ms)), getMutationCount: () => 0 },
        pollIntervalMs: 15,
        timeoutMs: 5000,
        stableTicksRequired: 2,
        expectMediaKinds: ["video"],
        mediaGraceMs: 120,
        requestedTools: ["video_gen"],
        readSnapshot: async () => ({
          found: true,
          turnIndex: 1,
          cid,
          isGenerating: false,
          hasPendingGenMedia: false,
          hasActionBar: true,
          rawTurn: { role: "model", markdown: "Creating your video, please wait…", media: [] },
        }),
      }),
    (err) => err?.code === "UPSTREAM_TIMEOUT" && /did not finish generating/.test(err.message)
  );
});

// ---------------------------------------------------------------------------
// Attachment settle timeout must throw (fake page, no browser needed)
// ---------------------------------------------------------------------------

test("attachFilesOnPage throws on settle timeout instead of submitting bare", async () => {
  const fakePage = {
    isClosed: () => false,
    evaluate: async () => ({ previewCount: 0, spinnerCount: 0, imgReady: false }),
    locator: () => ({
      first: () => ({
        count: async () => 1,
        setInputFiles: async () => {},
      }),
    }),
    waitForTimeout: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
  };
  await assert.rejects(
    () =>
      attachFilesOnPage(
        fakePage,
        [{ name: "a.pdf", mimeType: "application/pdf", buffer: Buffer.from("x") }],
        null,
        { settleTimeoutMs: 250 }
      ),
    (err) => /not sent without it/.test(err.message)
  );
  // Missing bytes: immediate clear error.
  await assert.rejects(
    () => attachFilesOnPage(fakePage, [{ name: "a.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(0) }]),
    (err) => /not sent without its attachments/.test(err.message)
  );
});

// ---------------------------------------------------------------------------
// DOM tool activation against a synthetic composer (real Chromium if present)
// ---------------------------------------------------------------------------

async function launchChromium(t) {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    t.skip("playwright not installed");
    return null;
  }
  const args = ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"];
  try {
    return await chromium.launch({ headless: true, args });
  } catch {
    // Fall back to any already-downloaded Chromium build (no downloads).
    const cache = path.join(os.homedir(), ".cache", "ms-playwright");
    try {
      for (const dir of fs.readdirSync(cache).sort().reverse()) {
        for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
          const exe = path.join(cache, dir, rel);
          if (fs.existsSync(exe)) {
            return await chromium.launch({ headless: true, args, executablePath: exe });
          }
        }
      }
    } catch {}
    t.skip("no usable Chromium build available");
    return null;
  }
}

const COMPOSER_HTML = `<!DOCTYPE html><html><body>
<main>
  <div class="input-area-container">
    <div id="chips"></div>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button aria-label="上传和工具" id="plus">+</button>
    <button data-test-id="bard-mode-menu-button">Auto</button>
  </div>
  <div id="menu" style="display:none">
    <button role="menuitem" id="item-upload-video">上传视频</button>
    <button role="menuitem" id="item-video">生成视频</button>
    <button role="menuitem" id="item-image">生成图像</button>
  </div>
</main>
<script>
  const menu = document.getElementById('menu');
  const chips = document.getElementById('chips');
  document.getElementById('plus').addEventListener('click', () => {
    menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
  });
  const addChip = (label) => {
    const b = document.createElement('button');
    b.setAttribute('aria-label', label);
    b.textContent = 'x';
    b.addEventListener('click', () => b.remove());
    chips.appendChild(b);
  };
  window.__addChip = addChip;
  document.getElementById('item-video').addEventListener('click', () => { addChip('取消选择视频'); menu.style.display='none'; });
  document.getElementById('item-image').addEventListener('click', () => { addChip('取消选择图像'); menu.style.display='none'; });
  document.getElementById('item-upload-video').addEventListener('click', () => { window.__uploadClicked = true; });
</script>
</body></html>`;

test("configurePageComposer activates Chinese-labelled tool, removes stale, fails loudly", async (t) => {
  const browser = await launchChromium(t);
  if (!browser) return;
  try {
    const page = await browser.newPage();
    await page.setContent(COMPOSER_HTML);
    // Stale canvas chip from a previous turn must be removed; video enabled
    // via the Chinese menu entry (not the 上传视频 decoy) and verified.
    await page.evaluate(() => window.__addChip("取消选择画布"));
    const res = await configurePageComposer(page, { tools: ["video_gen"], model: "auto" });
    assert.equal(res.tools.video_gen.ok, true);
    const state = await page.evaluate(() => ({
      uploadClicked: Boolean(window.__uploadClicked),
      chips: Array.from(document.querySelectorAll("#chips button")).map((b) => b.getAttribute("aria-label")),
    }));
    assert.equal(state.uploadClicked, false);
    assert.deepEqual(state.chips, ["取消选择视频"]);
    assert.deepEqual(await x11ReadActiveToolsOnPage(page), ["video_gen"]);

    // Plain message next: stale video chip removed, nothing requested.
    await configurePageComposer(page, { tools: [], model: "auto" });
    assert.deepEqual(await x11ReadActiveToolsOnPage(page), []);

    // Requested tool with no menu entry: clear error, never plain-chat send.
    await assert.rejects(
      () => configurePageComposer(page, { tools: ["music_gen"], model: "auto" }),
      (err) => /music_gen/.test(err.message) && /not sent as plain chat/.test(err.message)
    );
  } finally {
    await browser.close().catch(() => {});
  }
});

test("runPageStreamingLoop waits for upstream finish after media arrives, then settles", async () => {
  // Standard: upstream truly finished. Phase 1: media already arrived
  // but stop button/spinner still present -> must keep waiting.
  // Phase 2: stop/spinner gone + action bar (only false-positive pending
  // placeholder remains) -> settle promptly, no deadline spin.
  let cid = "cid-img-stuck";
  const emitter = {
    getCid: () => cid,
    setCid: (v) => { cid = v; },
    getTriplet: () => ({ userId: "u-i", cid, requestId: "req-i" }),
    emitEvent: () => {},
  };
  const startedAt = Date.now();
  const res = await runPageStreamingLoop({
    runtime: { slotId: "slot-i", bindCidPage: () => {}, signMediaToken: () => "/api/gemini/media/fake" },
    page: { isClosed: () => false },
    tripletEmitter: emitter,
    controller: new AbortController(),
    tracker: new TurnDeltaTracker(),
    activeRecord: { turnIndex: 1, latestTurn: null },
    wakeup: { wait: (ms) => new Promise((r) => setTimeout(r, ms)), getMutationCount: () => 0 },
    pollIntervalMs: 15,
    timeoutMs: 5000,
    stableTicksRequired: 2,
    expectMediaKinds: ["image"],
    mediaGraceMs: 20_000,
    requestedTools: ["image_gen"],
    readSnapshot: async () => ({
      found: true,
      turnIndex: 1,
      cid,
      isGenerating: true,
      hasPendingGenImage: true, // unmapped blob placeholder (false positive)
      hasPendingGenMedia: true,
      // Upstream still generating for the first 250ms despite media arrival.
      hasActiveGenerationSignal: Date.now() - startedAt < 250,
      hasStopButton: Date.now() - startedAt < 250,
      activeSpinnerCount: Date.now() - startedAt < 250 ? 1 : 0,
      hasActionBar: true,
      rawTurn: {
        role: "model",
        markdown: "Here is your image.",
        media: [{
          kind: "image",
          upstreamUrl: "https://lh3.googleusercontent.com/rd-gg/img-1",
          url: "https://lh3.googleusercontent.com/rd-gg/img-1",
          mimeType: "image/png",
          filename: "img-1.png",
        }],
      },
    }),
  });
  assert.equal(res.stopped, false);
  assert.ok(Date.now() - startedAt >= 250, "must not settle on media arrival while upstream generating");
  assert.ok(Date.now() - startedAt < 2000, "must settle promptly once upstream finished");
  assert.ok((res.turn.media || []).some((m) => m.kind === "image"));
});

test("runPageStreamingLoop settles substantive turn despite stuck generating signal", async () => {
  let cid = "cid-canvas-stuck";
  const emitter = {
    getCid: () => cid,
    setCid: (v) => { cid = v; },
    getTriplet: () => ({ userId: "u-c", cid, requestId: "req-c" }),
    emitEvent: () => {},
  };
  const startedAt = Date.now();
  const res = await runPageStreamingLoop({
    runtime: { slotId: "slot-c", bindCidPage: () => {} },
    page: { isClosed: () => false },
    tripletEmitter: emitter,
    controller: new AbortController(),
    tracker: new TurnDeltaTracker(),
    activeRecord: { turnIndex: 1, latestTurn: null },
    wakeup: { wait: (ms) => new Promise((r) => setTimeout(r, ms)), getMutationCount: () => 0 },
    pollIntervalMs: 15,
    timeoutMs: 5000,
    stableTicksRequired: 2,
    expectMediaKinds: [],
    requestedTools: [],
    readSnapshot: async () => ({
      found: true,
      turnIndex: 1,
      cid,
      isGenerating: true,
      hasActionBar: true,
      rawTurn: {
        role: "model",
        markdown: "Ready.",
        media: [],
      },
    }),
  });
  assert.equal(res.stopped, false);
  assert.ok(Date.now() - startedAt < 3000);
});

test("Canvas tool removed: not enableable, stale chip still detected", async (t) => {
  assert.equal(X11_TOOL_SPECS.canvas, undefined);
  const browser = await launchChromium(t);
  if (!browser) return;
  try {
    const page = await browser.newPage();
    await page.setContent(COMPOSER_HTML);
    await page.evaluate(() => window.__addChip("取消选择画布"));
    assert.deepEqual(await x11ReadActiveToolsOnPage(page), ["canvas"]);
    // Plain send removes the stale Canvas chip instead of being hijacked.
    await configurePageComposer(page, { tools: [], model: "auto" });
    assert.deepEqual(await x11ReadActiveToolsOnPage(page), []);
  } finally {
    await browser.close().catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Regression: f46ea16 strict matching + menu_checked removal broke image_gen
// (tool_not_verified x3, 2026-12-18). Menu labels with icon ligatures /
// descriptions must match, upload/other-tool decoys must not, and a checked
// menu entry verifies media tools when the chip signal is missed.
// ---------------------------------------------------------------------------

test("tool-menu-match scores real-world menu labels and rejects decoys", async () => {
  const { pickToolMenuItem, chipMatchesTool, normalizeToolLabel } = await import(
    "../src/tool-menu-match.mjs"
  );
  const image = { id: "image_gen", words: [...X11_TOOL_SPECS.image_gen.words], chipWords: [...X11_TOOL_SPECS.image_gen.chipWords], chipPhrases: [...X11_TOOL_SPECS.image_gen.chipPhrases] };
  const others = ["video_gen", "music_gen", "deep_research", "guided_learning"].map((id) => ({
    id, words: [...X11_TOOL_SPECS[id].words], chipWords: [...X11_TOOL_SPECS[id].chipWords], chipPhrases: [...X11_TOOL_SPECS[id].chipPhrases],
  }));
  const pick = (cands) => pickToolMenuItem(cands, image, others)?.candidate?.text;
  assert.equal(pick([{ text: "photo_library Create image" }]), "photo_library Create image");
  assert.equal(pick([{ text: "Create images · Describe what you want to see" }]), "Create images · Describe what you want to see");
  assert.equal(pick([{ text: "", aria: "生成图片" }]), "");
  assert.equal(pick([{ text: "生成图片使用文字描述创作" }]), "生成图片使用文字描述创作");
  assert.equal(pick([{ text: "Upload image" }, { text: "Create video from an image" }]), undefined);
  assert.equal(pick([{ text: "上传图片" }, { text: "生成视频" }]), undefined);
  assert.equal(normalizeToolLabel("photo_library  Create   image"), "create image");

  assert.ok(chipMatchesTool({ text: "image Create image close" }, image, others));
  assert.ok(chipMatchesTool({ text: "", aria: "Create image, deselect" }, image, others));
  assert.ok(chipMatchesTool({ text: "生成图片" }, image, others));
  assert.ok(!chipMatchesTool({ text: "Create video" }, image, others));
  assert.ok(!chipMatchesTool({ text: "image.png", aria: "Remove image.png" }, image, others));
});

const IMAGE_MENU_HTML = `<!DOCTYPE html><html><body>
<form id="search-form"><input type="search"></form>
<main>
  <div class="input-area-container">
    <div id="chips"></div>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
    <button aria-label="Upload & tools" id="plus">+</button>
    <button data-test-id="bard-mode-menu-button">Auto</button>
  </div>
  <div id="menu" style="display:none">
    <button role="menuitem" id="item-upload">Upload image</button>
    <button role="menuitemcheckbox" aria-checked="false" id="item-image">photo_library Create image · Describe it</button>
  </div>
</main>
<script>
  const menu = document.getElementById('menu');
  document.getElementById('plus').addEventListener('click', () => {
    menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
  });
  // Upstream marks the entry checked but renders no recognizable chip:
  // menu_checked must verify (this is what f46ea16 removed for media).
  document.getElementById('item-image').addEventListener('click', (e) => {
    const el = e.currentTarget;
    el.setAttribute('aria-checked', el.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
    window.__imageClicks = (window.__imageClicks || 0) + 1;
  });
</script>
</body></html>`;

test("configurePageComposer: icon+description image label verifies via checked entry, no toggle-off", async (t) => {
  const browser = await launchChromium(t);
  if (!browser) return;
  try {
    const page = await browser.newPage();
    await page.setContent(IMAGE_MENU_HTML);
    const res = await configurePageComposer(page, { tools: ["image_gen"], model: "auto" });
    assert.equal(res.tools.image_gen.ok, true);
    assert.match(res.tools.image_gen.signal, /menu_checked/);
    // Second configure (retry / next turn): entry already checked, must
    // NOT click again and toggle the tool off.
    const res2 = await configurePageComposer(page, { tools: ["image_gen"], model: "auto" });
    assert.equal(res2.tools.image_gen.ok, true);
    const clicks = await page.evaluate(() => window.__imageClicks || 0);
    assert.equal(clicks, 1);
  } finally {
    await browser.close().catch(() => {});
  }
});

test("tool activation failure carries TOOL_ACTIVATION_FAILED, not UPSTREAM_BUSY", async (t) => {
  const { RELAY_ERROR_CODES } = await import("../src/relay-provider.mjs");
  assert.ok(RELAY_ERROR_CODES.includes("TOOL_ACTIVATION_FAILED"));
  const browser = await launchChromium(t);
  if (!browser) return;
  try {
    const page = await browser.newPage();
    await page.setContent(COMPOSER_HTML);
    await assert.rejects(
      () => configurePageComposer(page, { tools: ["music_gen"], model: "auto" }),
      (err) => err?.code === "TOOL_ACTIVATION_FAILED"
    );
  } finally {
    await browser.close().catch(() => {});
  }
});

test("normalizeActionError: busy only on evidence, known codes preserved", () => {
  // Known code without status keeps its identity (was masked as busy).
  const toolErr = new Error("Could not enable the requested Create image tool upstream (tool_not_verified)");
  toolErr.code = "TOOL_ACTIVATION_FAILED";
  const normalizedTool = normalizeActionError(toolErr);
  assert.equal(normalizedTool.code, "TOOL_ACTIVATION_FAILED");
  assert.equal(normalizedTool.status, 502);

  // Unknown throw is not upstream busy.
  const unknown = normalizeActionError(new Error("Execution context was destroyed, most likely because of a navigation"));
  assert.notEqual(unknown.code, "UPSTREAM_BUSY");

  // Positive busy evidence still maps to busy.
  assert.equal(normalizeActionError(new Error("429 Too Many Requests")).code, "UPSTREAM_BUSY");
  const locked = new Error("slot locked");
  locked.status = 423;
  assert.equal(normalizeActionError(new Error("rate limit exceeded")).code, "UPSTREAM_BUSY");
});

test("classifyTransientSnapshotError categories", () => {
  assert.equal(
    classifyTransientSnapshotError(new Error("Execution context was destroyed, most likely because of a navigation")),
    "context_destroyed"
  );
  assert.equal(classifyTransientSnapshotError(new Error("Frame was detached")), "frame_detached");
  assert.equal(classifyTransientSnapshotError(new Error("something else broke")), null);
});

test("runPageStreamingLoop survives transient snapshot navigation errors, returns image", async () => {
  let cid = "cid-image-transient";
  const emitter = {
    getCid: () => cid,
    setCid: (v) => { cid = v; },
    getTriplet: () => ({ userId: "u-i", cid, requestId: "req-i" }),
    emitEvent: () => {},
  };
  let calls = 0;
  const res = await runPageStreamingLoop({
    runtime: {
      slotId: "slot-i",
      bindCidPage: () => {},
      signMediaToken: () => "/api/gemini/media/fake-token",
    },
    page: { isClosed: () => false },
    tripletEmitter: emitter,
    controller: new AbortController(),
    tracker: new TurnDeltaTracker(),
    activeRecord: { turnIndex: 1, latestTurn: null },
    wakeup: { wait: (ms) => new Promise((r) => setTimeout(r, ms)), getMutationCount: () => 0 },
    pollIntervalMs: 15,
    timeoutMs: 5000,
    stallTimeoutMs: 0,
    stableTicksRequired: 2,
    expectMediaKinds: ["image"],
    mediaGraceMs: 45_000,
    requestedTools: ["image_gen"],
    readSnapshot: async () => {
      calls += 1;
      // Navigation to /app/<cid> destroys the execution context for a
      // few polls right after send, while upstream generates.
      if (calls <= 3) {
        throw new Error("Execution context was destroyed, most likely because of a navigation");
      }
      if (calls <= 6) {
        return {
          found: true,
          turnIndex: 1,
          cid,
          isGenerating: true,
          hasPendingGenImage: true,
          hasPendingGenMedia: true,
          hasActiveGenerationSignal: true,
          hasStopButton: true,
          activeSpinnerCount: 1,
          hasActionBar: false,
          rawTurn: { role: "model", markdown: "为您生成了一张照片：", media: [] },
        };
      }
      return {
        found: true,
        turnIndex: 1,
        cid,
        isGenerating: false,
        hasPendingGenMedia: false,
        hasActiveGenerationSignal: false,
        hasStopButton: false,
        activeSpinnerCount: 0,
        hasActionBar: true,
        rawTurn: {
          role: "model",
          markdown: "为您生成了一张照片：",
          media: [
            {
              kind: "image",
              upstreamUrl: "https://lh3.googleusercontent.com/rd-gg/image-1",
              url: "https://lh3.googleusercontent.com/rd-gg/image-1",
              mimeType: "image/png",
              filename: "image-1.png",
            },
          ],
        },
      };
    },
  });
  assert.equal(res.stopped, false);
  assert.ok(
    (res.turn.media || []).some((m) => m.kind === "image"),
    `expected image media, got ${JSON.stringify(res.turn.media)}`
  );
});

test("resolveMissingTools: menu_checked-verified tool is not missing", async () => {
  const { resolveMissingTools } = await import("../src/x11-native-input.mjs");
  // Activation verified via checked menu entry; chip reader sees nothing.
  // Old chip-only recheck threw mutual_exclusion before typing, so the
  // prompt never reached Gemini and the error surfaced as UPSTREAM_BUSY.
  assert.deepEqual(resolveMissingTools(["image_gen"], [], new Set(["image_gen"])), []);
  assert.deepEqual(resolveMissingTools(["image_gen"], ["image_gen"], new Set()), []);
  assert.deepEqual(resolveMissingTools(["image_gen", "deep_research"], ["image_gen"], new Set()), [
    "deep_research",
  ]);
  assert.deepEqual(
    resolveMissingTools(["image_gen", "deep_research"], [], new Set(["image_gen", "deep_research"])),
    []
  );
});
