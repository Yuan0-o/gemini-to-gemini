import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assessExpectedMediaWait,
  assessObservedMediaWait,
  assessUpstreamFinished,
  classifyGeneratedFileStreamFailure,
  downloadGeneratedFile,
  fingerprintRawTurn,
  attachFilesOnPage,
  chooseConfirmationButtonIndex,
  configurePageComposer,
  expectedMediaKindsForTools,
  resolveChatToolTiming,
  runPageStreamingLoop,
} from "../src/slot-chat-actions.mjs";
import { TurnDeltaTracker } from "../src/stream-rpc-parser.mjs";
import { X11_TOOL_SPECS, x11ReadActiveToolsOnPage } from "../src/x11-native-input.mjs";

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

  // Auto (and unspecified, which resolves to Auto) rides the slow channel.
  assert.equal(resolveChatToolTiming({ tools: [], model: "auto" }).stallTimeoutMs, 45_000);
  assert.equal(resolveChatToolTiming({ tools: [], model: "" }).stallTimeoutMs, 45_000);
  assert.equal(resolveChatToolTiming({ tools: [], model: "helium" }).stallTimeoutMs, 28_000);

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
  // Raw media dropped during extraction: bounded 20s grace, then fail.
  assert.equal(
    assessExpectedMediaWait({ ...base, rawMediaCount: 1, graceElapsedMs: 5_000 }).hold,
    true
  );
  assert.equal(
    assessExpectedMediaWait({ ...base, rawMediaCount: 1, graceElapsedMs: 21_000 }).reason,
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
  // Image-only finished upstream, extraction missed: hold longer, then
  // extraction-failed (fetch retry), never media_missing/generate.
  assert.equal(assessExpectedMediaWait({ expectKinds:["image"], graceMs:20_000, markdown:"", graceElapsedMs:30_000, upstreamFinished:true }).hold, true);
  assert.equal(assessExpectedMediaWait({ expectKinds:["image"], graceMs:20_000, markdown:"", graceElapsedMs:46_000, upstreamFinished:true }).reason, "media_extraction_failed");
  // Active generation without recognised placeholder: never fail at grace.
  assert.equal(assessExpectedMediaWait({ expectKinds:["image"], graceMs:20_000, markdown:"", graceElapsedMs:999_999, hasActiveGenerationSignal:true }).reason, "pending_media");
  // Empty reply, no active signal, grace elapsed: extraction/fetch, not generate.
  assert.equal(assessExpectedMediaWait({ expectKinds:["image"], graceMs:20_000, markdown:"", graceElapsedMs:21_000 }).reason, "media_extraction_failed");
  // No media expected: never hold.
  assert.equal(assessExpectedMediaWait({ expectKinds: [], graceElapsedMs: 999_999 }).hold, false);
});


test("assessObservedMediaWait plain-chat holds only on observed media, never fails", () => {
  assert.equal(assessObservedMediaWait({}).reason, "no_observed_media");
  assert.equal(assessObservedMediaWait({ hasPendingGenMedia: true, hasActiveGenerationSignal: true, graceElapsedMs: 999_999 }).hold, true);
  assert.equal(assessObservedMediaWait({ droppedUnresolvedBlob: 1, graceElapsedMs: 1000 }).hold, true);
  assert.equal(assessObservedMediaWait({ unresolvedBlobMedia: 1, graceElapsedMs: 1000 }).hold, true);
  assert.equal(assessObservedMediaWait({ media: [{ kind: "image" }] }).reason, "media_present");
  const expired = assessObservedMediaWait({ droppedUnresolvedBlob: 1, graceElapsedMs: 21_000 });
  assert.deepEqual([expired.hold, expired.fail, expired.reason], [false, false, "observed_media_grace_expired"]);
});

function plainLoopHarness(readSnapshot, extra = {}) {
  let cid = "cid-plain";
  const emitted = [];
  return {
    emitted,
    run: () => runPageStreamingLoop({
      runtime: { slotId: "slot-p", bindCidPage: () => {}, signMediaToken: () => "/api/gemini/media/tok", resolveBlobMediaMeta: extra.resolveBlobMediaMeta },
      page: { isClosed: () => false },
      tripletEmitter: { getCid: () => cid, setCid: (v) => { cid = v; }, getTriplet: () => ({ userId: "u-p", cid, requestId: "req-p" }), emitEvent: (event, data) => emitted.push({ event, data }) },
      controller: new AbortController(),
      tracker: new TurnDeltaTracker(),
      activeRecord: { turnIndex: 1, latestTurn: null },
      wakeup: { wait: (ms) => new Promise((r) => setTimeout(r, ms)), getMutationCount: () => 0 },
      pollIntervalMs: 15, timeoutMs: 5000, stallTimeoutMs: 0, stableTicksRequired: 2,
      expectMediaKinds: [], requestedTools: [], readSnapshot, ...extra.loop,
    }),
  };
}

test("stop button with no text yet counts as alive, no false stall", async () => {
  const t0 = Date.now();
  const { run } = plainLoopHarness(async () => {
    if (Date.now() - t0 < 200) return { found: true, turnIndex: 1, cid: "cid-plain", isGenerating: true, hasStopButton: true, hasActionBar: false, activeSpinnerCount: 1,
      rawTurn: { role: "model", markdown: "", media: [] } };
    return { found: true, turnIndex: 1, cid: "cid-plain", isGenerating: false, hasStopButton: false, hasActionBar: true, activeSpinnerCount: 0,
      rawTurn: { role: "model", markdown: "Slow hello.", media: [] } };
  }, { loop: { stallTimeoutMs: 60 } });
  const res = await run();
  assert.match(res.turn.markdown, /Slow hello/);
});

test("auto slow-channel guards: X11 hold, 12s cut, anti-throttling, error text", () => {
  const x11 = fs.readFileSync(new URL("../src/x11-native-input.mjs", import.meta.url), "utf8");
  assert.match(x11, /lowModel === "auto" \|\| lowModel === "neon"/);
  assert.match(x11, /promptStillInComposer/);
  const chat = fs.readFileSync(new URL("../src/slot-chat-actions.mjs", import.meta.url), "utf8");
  assert.match(chat, /x11Submitted === false && x11PromptStillInComposer/);
  assert.doesNotMatch(chat, /switch the proxy exit \/ use the Auto model/);
  const pool = fs.readFileSync(new URL("../src/slot-pool.mjs", import.meta.url), "utf8");
  for (const flag of ["--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"]) {
    assert.ok(pool.split(flag).length - 1 >= 2, `${flag} in native + persistent launch`);
  }
});

test("plain chat holds for pending single-image after text+action bar, returns image", async () => {
  const t0 = Date.now();
  const { run } = plainLoopHarness(async () => {
    if (Date.now() - t0 < 150) return { found: true, turnIndex: 1, cid: "cid-plain", isGenerating: false, hasPendingGenImage: true, hasPendingGenMedia: true, hasActiveGenerationSignal: false, hasActionBar: true, hasStopButton: false, activeSpinnerCount: 0,
      rawTurn: { role: "model", markdown: "Here is a photo:", media: [], pendingMedia: { image: 1, video: 0, audio: 0, total: 1 } } };
    return { found: true, turnIndex: 1, cid: "cid-plain", isGenerating: false, hasPendingGenMedia: false, hasActionBar: true, hasStopButton: false, activeSpinnerCount: 0,
      rawTurn: { role: "model", markdown: "Here is a photo:", media: [{ kind: "image", upstreamUrl: "https://lh3.googleusercontent.com/rd-gg/p1", url: "https://lh3.googleusercontent.com/rd-gg/p1", mimeType: "image/png" }] } };
  });
  const res = await run();
  assert.ok(Date.now() - t0 >= 150);
  assert.ok(res.turn.media.some((m) => m.kind === "image"));
});

test("plain chat delayed blob binding re-normalizes and returns image", async () => {
  const t0 = Date.now();
  const { run, emitted } = plainLoopHarness(async () => ({
    found: true, turnIndex: 1, cid: "cid-plain", isGenerating: Date.now() - t0 < 200, hasPendingGenMedia: false, hasActionBar: true, hasStopButton: false, activeSpinnerCount: 0,
    rawTurn: { role: "model", markdown: "Photo:", media: [{ kind: "image", upstreamUrl: "blob:https://gemini.google.com/abc", url: "blob:https://gemini.google.com/abc", mimeType: "image/png" }], unresolvedBlobMedia: { image: 1, video: 0, audio: 0, total: 1 } },
  }), { resolveBlobMediaMeta: () => (Date.now() - t0 < 150 ? null : { url: "https://lh3.googleusercontent.com/gg/bound", mimeType: "image/png" }) });
  const res = await run();
  assert.ok(res.turn.media.some((m) => m.kind === "image"), JSON.stringify(res.turn.media));
});

test("plain chat unresolved blob grace expiry settles with text, plain text settles fast", async () => {
  const t0 = Date.now();
  const { run } = plainLoopHarness(async () => ({ found: true, turnIndex: 1, cid: "cid-plain", isGenerating: false, hasPendingGenMedia: false, hasActionBar: true, hasStopButton: false, activeSpinnerCount: 0,
    rawTurn: { role: "model", markdown: "Photo description.", media: [{ kind: "image", upstreamUrl: "blob:https://gemini.google.com/xyz", url: "blob:https://gemini.google.com/xyz" }], unresolvedBlobMedia: { image: 1, video: 0, audio: 0, total: 1 } } }),
    { loop: { observedMediaGraceMs: 120 } });
  const res = await run();
  assert.equal(res.stopped, false);
  assert.match(res.turn.markdown, /Photo description/);
  assert.ok(Date.now() - t0 < 2000);

  const t1 = Date.now();
  const fast = plainLoopHarness(async () => ({ found: true, turnIndex: 1, cid: "cid-plain", isGenerating: false, hasActionBar: true, hasStopButton: false, activeSpinnerCount: 0,
    rawTurn: { role: "model", markdown: "Hello.", media: [] } }));
  await fast.run();
  assert.ok(Date.now() - t1 < 500, "text-only must not wait media grace");
});


test("assessObservedMediaWait kind-aware grace: video/audio 90s, image 20s", () => {
  for (const kind of ["video", "audio"]) {
    assert.equal(assessObservedMediaWait({ hasPendingGenMedia: true, observedKinds: [kind], graceElapsedMs: 60_000 }).hold, true, kind);
    assert.equal(assessObservedMediaWait({ unresolvedBlobMedia: 1, observedKinds: [kind], graceElapsedMs: 89_000 }).hold, true, kind);
    const expired = assessObservedMediaWait({ hasPendingGenMedia: true, observedKinds: [kind], graceElapsedMs: 91_000 });
    assert.deepEqual([expired.hold, expired.fail], [false, false], kind);
  }
  assert.equal(assessObservedMediaWait({ hasPendingGenMedia: true, observedKinds: ["image"], graceElapsedMs: 21_000 }).hold, false);
  // Explicit grace override still wins (test harness / callers).
  assert.equal(assessObservedMediaWait({ hasPendingGenMedia: true, observedKinds: ["video"], graceMs: 120, graceElapsedMs: 200 }).hold, false);
});

test("plain chat holds for pending video/audio/music after text+action bar, returns media", async () => {
  for (const kind of ["video", "audio"]) {
    const t0 = Date.now();
    const pending = { image: 0, video: 0, audio: 0, total: 1 }; pending[kind] = 1;
    const { run, emitted } = plainLoopHarness(async () => {
      if (Date.now() - t0 < 150) return { found: true, turnIndex: 1, cid: "cid-plain", isGenerating: false,
        hasPendingGenVideo: kind === "video", hasPendingGenAudio: kind === "audio", hasPendingGenMedia: true,
        hasActiveGenerationSignal: false, hasActionBar: true, hasStopButton: false, activeSpinnerCount: 0,
        rawTurn: { role: "model", markdown: "Here you go:", media: [], pendingMedia: pending } };
      return { found: true, turnIndex: 1, cid: "cid-plain", isGenerating: false, hasPendingGenMedia: false,
        hasActionBar: true, hasStopButton: false, activeSpinnerCount: 0,
        rawTurn: { role: "model", markdown: "Here you go:", media: [{ kind, upstreamUrl: "https://lh3.googleusercontent.com/rd-gg/m1", url: "https://lh3.googleusercontent.com/rd-gg/m1", mimeType: kind === "video" ? "video/mp4" : "audio/mpeg" }] } };
    });
    const res = await run();
    assert.ok(Date.now() - t0 >= 150, kind);
    assert.ok(res.turn.media.some((m) => m.kind === kind), kind + JSON.stringify(res.turn.media));
    assert.ok(emitted.some((e) => e.event === "status" && /generating_(video|music)/.test(e.data.stage || "")), kind);
  }
});

test("plain chat delayed blob binding returns video and audio", async () => {
  for (const kind of ["video", "audio"]) {
    const t0 = Date.now();
    const unresolved = { image: 0, video: 0, audio: 0, total: 1 }; unresolved[kind] = 1;
    const { run } = plainLoopHarness(async () => ({
      found: true, turnIndex: 1, cid: "cid-plain", isGenerating: Date.now() - t0 < 200, hasPendingGenMedia: false,
      hasActionBar: true, hasStopButton: false, activeSpinnerCount: 0,
      rawTurn: { role: "model", markdown: "Done:", media: [{ kind, upstreamUrl: "blob:https://gemini.google.com/m", url: "blob:https://gemini.google.com/m", mimeType: kind === "video" ? "video/mp4" : "audio/mpeg" }], unresolvedBlobMedia: unresolved },
    }), { resolveBlobMediaMeta: () => (Date.now() - t0 < 150 ? null : { url: "https://lh3.googleusercontent.com/gg/bound-m", mimeType: kind === "video" ? "video/mp4" : "audio/mpeg" }) });
    const res = await run();
    assert.ok(res.turn.media.some((m) => m.kind === kind), kind + JSON.stringify(res.turn.media));
  }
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
  assert.ok(matches("canvas", "画布协作"));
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
    (err) => err?.code === "UPSTREAM_TIMEOUT" && /could not be extracted/.test(err.message)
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

test("assessUpstreamFinished: suggestion chips override stuck spinner, stop button blocks", () => {
  const base = { hasObservedOutput: true, hasActionBar: true, hasStopButton: false, activeSpinnerCount: 1, hasSuggestionChips: true, tickHasChanges: true };
  assert.equal(assessUpstreamFinished({ ...base, sustainedMs: 100 }).finished, false);
  assert.equal(assessUpstreamFinished({ ...base, sustainedMs: 1300 }).finished, true);
  assert.equal(assessUpstreamFinished({ ...base, hasStopButton: true, sustainedMs: 9999 }).evidence, false);
  assert.equal(assessUpstreamFinished({ ...base, deepResearchRunning: true, sustainedMs: 9999 }).finished, false);
  assert.equal(assessUpstreamFinished({ ...base, expectMediaKinds: ["image"], sustainedMs: 9999 }).finished, false);
  assert.equal(assessUpstreamFinished({ hasObservedOutput: true, hasActionBar: true, sustainedMs: 0 }).finished, true);
});

test("runPageStreamingLoop settles finished Docs-link reply with suggestion chips despite pending file", async () => {
  let cid = "cid-docs-stuck";
  const emitter = { getCid: () => cid, setCid: (v) => { cid = v; }, getTriplet: () => ({ userId: "u-d", cid, requestId: "req-d" }), emitEvent: () => {} };
  const startedAt = Date.now();
  const res = await runPageStreamingLoop({
    runtime: { slotId: "slot-d", bindCidPage: () => {} },
    page: { isClosed: () => false },
    tripletEmitter: emitter,
    controller: new AbortController(),
    tracker: new TurnDeltaTracker(),
    activeRecord: { turnIndex: 1, latestTurn: null },
    wakeup: { wait: (ms) => new Promise((r) => setTimeout(r, ms)), getMutationCount: () => 0 },
    pollIntervalMs: 15, timeoutMs: 8000, stableTicksRequired: 2, expectMediaKinds: [], requestedTools: [],
    readSnapshot: async () => ({
      found: true, turnIndex: 1, cid, isGenerating: true,
      hasPendingGenFile: true, hasPendingGenMedia: true,
      hasActiveGenerationSignal: true, hasStopButton: false, activeSpinnerCount: 1,
      hasActionBar: true, hasSubstantiveBody: true,
      rawTurn: {
        role: "model",
        markdown: "Created a Google Docs document: [doc](https://docs.google.com/document/d/x) Need a template?",
        media: [], pendingMedia: { total: 1, file: 1 },
        interactiveCards: [{ kind: "follow_up", status: "pending", nonBlocking: true, title: "Follow up", actions: [{ index: 0, label: "Yes" }] }],
      },
    }),
  });
  assert.equal(res.stopped, false);
  assert.ok(Date.now() - startedAt >= 1000, "sustain window before override");
  assert.ok(Date.now() - startedAt < 4000, "must not spin to deadline");
});

test("runPageStreamingLoop settles substantive canvas turn despite stuck generating signal", async () => {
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
    requestedTools: ["canvas"],
    readSnapshot: async () => ({
      found: true,
      turnIndex: 1,
      cid,
      isGenerating: true,
      hasActionBar: true,
      rawTurn: {
        role: "model",
        markdown: "Canvas ready.",
        media: [],
        canvases: [{ title: "Doc", content: "# Hello\n".repeat(20), language: "markdown" }],
      },
    }),
  });
  assert.equal(res.stopped, false);
  assert.ok(Date.now() - startedAt < 3000);
});

// ---------------------------------------------------------------------------
// Canvas removal (Neon surgical plan): reject explicitly, keep stale cleanup,
// and never break menu_checked media-tool verification (f46ea16 regression).
// ---------------------------------------------------------------------------

test("canvas is not a valid chat tool and streamChatMessage rejects it explicitly", { timeout: 30_000 }, async () => {
  const { VALID_CHAT_TOOLS, streamChatMessage } = await import("../src/slot-chat-actions.mjs");
  assert.equal(VALID_CHAT_TOOLS.includes("canvas"), false);
  for (const tools of [["canvas"], ["Canvas"], ["画布"], ["image_gen", "canvas"]]) {
    await assert.rejects(
      () => streamChatMessage(null, { prompt: "hi", tools }, () => {}),
      (err) => err.status === 400 && /Canvas tool has been removed/.test(err.message),
      `tools=${JSON.stringify(tools)} must reject, never bare-send`
    );
  }
});

test("image_gen verifies via menu_checked with no companion chip (no UPSTREAM_BUSY regression)", { timeout: 60_000 }, async (t) => {
  const browser = await launchChromium(t);
  if (!browser) return;
  try {
    const page = await browser.newPage();
    // Upstream variant: clicking Create image only checks the menu item
    // (aria-checked=true); no deselect/companion chip ever appears.
    await page.setContent(`<!DOCTYPE html><html><body><main>
      <div class="input-area-container">
        <div id="chips"></div>
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
        <button aria-label="Upload & tools" id="plus">+</button>
        <button data-test-id="bard-mode-menu-button">Auto</button>
      </div>
      <div id="menu" style="display:none">
        <button role="menuitemcheckbox" aria-checked="false" id="item-image">Create image</button>
        <button role="menuitemcheckbox" aria-checked="false" id="item-canvas">Canvas</button>
      </div></main>
      <script>
        const menu = document.getElementById('menu');
        document.getElementById('plus').addEventListener('click', () => {
          menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
        });
        document.getElementById('item-image').addEventListener('click', (e) => {
          e.currentTarget.setAttribute('aria-checked', 'true');
          menu.style.display = 'none';
        });
        document.getElementById('item-canvas').addEventListener('click', () => { window.__canvasClicked = true; });
      </script></body></html>`);
    const res = await configurePageComposer(page, { tools: ["image_gen"], model: "auto" });
    assert.equal(res.tools.image_gen.ok, true);
    assert.equal(await page.evaluate(() => Boolean(window.__canvasClicked)), false);
  } finally {
    await browser.close().catch(() => {});
  }
});

// ---------- generated-file settle / fingerprint / download hardening ----------

test("assessObservedMediaWait holds for pending/unresolved file, settles ready file", () => {
  const pending = assessObservedMediaWait({ pendingFileMedia: 1, observedKinds: ["file"], graceElapsedMs: 1000 });
  assert.equal(pending.hold, true);
  assert.equal(pending.graceLimitMs, 45_000);
  assert.equal(
    assessObservedMediaWait({ unresolvedFileMedia: 1, observedKinds: ["file"], graceElapsedMs: 1000 }).hold,
    true
  );
  // Media present must not bypass a pending file.
  assert.equal(
    assessObservedMediaWait({ media: [{ kind: "image" }], pendingFileMedia: 1, graceElapsedMs: 1000 }).hold,
    true
  );
  assert.equal(
    assessObservedMediaWait({
      generatedFiles: [{ filename: "a.pdf", streamUrl: "/api/gemini/media/t", extractionState: "ready" }],
    }).reason,
    "generated_file_present"
  );
  const expired = assessObservedMediaWait({ pendingFileMedia: 1, observedKinds: ["file"], graceElapsedMs: 46_000 });
  assert.equal(expired.hold, false);
  assert.equal(expired.fail, false);
});

test("fingerprintRawTurn changes when a generated file mounts or resolves", () => {
  const base = { markdown: "done", generatedFiles: [], pendingMedia: { file: 1, total: 1 } };
  const mounted = {
    markdown: "done",
    generatedFiles: [{ filename: "a.pdf", upstreamUrl: "https://lh3.googleusercontent.com/rd-gg-dl/a.pdf", extractionState: "ready" }],
    pendingMedia: { file: 0, total: 0 },
  };
  assert.notEqual(fingerprintRawTurn(base), fingerprintRawTurn(mounted));
  assert.equal(fingerprintRawTurn(mounted), fingerprintRawTurn({ ...mounted }));
});

test("classifyGeneratedFileStreamFailure maps expired links to 410 fetch, auth to 401", () => {
  assert.deepEqual(classifyGeneratedFileStreamFailure(403), { status: 410, code: "MEDIA_TOKEN_EXPIRED", retryMode: "fetch" });
  assert.deepEqual(classifyGeneratedFileStreamFailure(404), { status: 410, code: "MEDIA_TOKEN_EXPIRED", retryMode: "fetch" });
  assert.deepEqual(classifyGeneratedFileStreamFailure(401), { status: 401, code: "SLOT_AUTH_EXPIRED", retryMode: "generate" });
  assert.deepEqual(classifyGeneratedFileStreamFailure(200, { authExpired: true }), { status: 401, code: "SLOT_AUTH_EXPIRED", retryMode: "generate" });
});

function fakeDownloadRuntime({ slotId, directUrl, cookieCalls }) {
  const page = {
    url: () => "https://gemini.google.com/app/cidfile1",
    isClosed: () => false,
    waitForSelector: async () => {},
    evaluate: async (fn, arg) => {
      if (arg && typeof arg === "object" && "fName" in arg) {
        return { ok: true, fallbackName: "report.docx", directUrl };
      }
      if (typeof arg === "string") return undefined;
      return true;
    },
    locator: () => {
      throw new Error("direct href path must not click");
    },
    waitForEvent: async () => {
      throw new Error("direct href path must not wait for download");
    },
  };
  return {
    slotId,
    page,
    context: { pages: () => [page] },
    ensureReady: async () => true,
    enqueue: (fn) => fn(),
    getProxyUrl: () => "",
    getGoogleCookieHeader: async (url, opts) => {
      cookieCalls.push(opts || {});
      return opts?.forceRefresh ? "fresh=1" : "stale=1";
    },
  };
}

test("downloadGeneratedFile streams direct href, force-refreshes cookie once on 403", async () => {
  const { Readable } = await import("node:stream");
  const cookieCalls = [];
  const runtime = fakeDownloadRuntime({
    slotId: "slot-dl-direct",
    directUrl: "https://contribution.usercontent.google.com/download/report.docx",
    cookieCalls,
  });
  let streamCalls = 0;
  const chunks = [];
  const result = await downloadGeneratedFile(runtime, {
    userId: "u1",
    cid: "cidfile1",
    turnIndex: 1,
    fileIndex: 0,
    filename: "report.docx",
    onStreamReady: async ({ stream, filename, mimeType }) => {
      assert.equal(filename, "report.docx");
      assert.match(mimeType, /wordprocessingml/);
      for await (const c of stream) chunks.push(c);
    },
    _streamRequest: async (url, opts) => {
      streamCalls += 1;
      if (opts.headers.Cookie === "stale=1") {
        return { status: 403, headers: {}, stream: Readable.from([]), abort: () => {} };
      }
      return {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
        stream: Readable.from([Buffer.from("docx-bytes")]),
        abort: () => {},
      };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(streamCalls, 2);
  assert.equal(cookieCalls.filter((c) => c.forceRefresh).length, 1);
  assert.equal(Buffer.concat(chunks).toString(), "docx-bytes");
});

test("downloadGeneratedFile expired direct URL returns 410 fetch, not 401", async () => {
  const { Readable } = await import("node:stream");
  const cookieCalls = [];
  const runtime = fakeDownloadRuntime({
    slotId: "slot-dl-expired",
    directUrl: "https://drive.usercontent.google.com/download?id=gone",
    cookieCalls,
  });
  await assert.rejects(
    () =>
      downloadGeneratedFile(runtime, {
        userId: "u1",
        cid: "cidfile1",
        turnIndex: 1,
        fileIndex: 0,
        filename: "report.docx",
        onStreamReady: async () => {},
        _streamRequest: async () => ({ status: 403, headers: {}, stream: Readable.from([]), abort: () => {} }),
      }),
    (err) => err.status === 410 && err.code === "MEDIA_TOKEN_EXPIRED" && err.retryMode === "fetch"
  );
});
