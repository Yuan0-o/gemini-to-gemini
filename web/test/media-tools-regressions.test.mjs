import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

import { createAppStore } from "../src/core/app-store.js";
import {
  chunkSpeakableText,
  detectTextLanguage,
  resolveRecognitionLanguage,
  resolveSpeechLanguage,
} from "../src/core/speech.js";
import {
  buildMediaRetryUrl,
  createMediaRecoveryController,
  normalizeMediaItem,
  MEDIA_STATES,
} from "../src/features/media-gallery.js";
import {
  applyTurnSseDelta,
  createTtsController,
  extractStreamErrorMessage,
  mediaToolFailureMessage,
} from "../src/render/turn-renderer.js";

test("composer tools are mutually exclusive (single-select)", () => {
  const store = createAppStore({ storage: null });
  store.toggleTool("image_gen");
  assert.deepEqual(store.getState().tools, ["image_gen"]);
  store.toggleTool("video_gen");
  assert.deepEqual(store.getState().tools, ["video_gen"]);
  store.toggleTool("music_gen");
  assert.deepEqual(store.getState().tools, ["music_gen"]);
  store.toggleTool("music_gen");
  assert.deepEqual(store.getState().tools, []);
  store.setTools(["canvas", "deep_research"]);
  assert.deepEqual(store.getState().tools, ["deep_research"]);
});

test("speech language follows browser/text, never hardcoded en-US", () => {
  assert.equal(
    resolveRecognitionLanguage({ navigatorLanguage: "zh-CN" }),
    "zh-CN",
  );
  assert.equal(detectTextLanguage("这是一个中文回复，用于测试朗读语言检测功能。"), "zh-CN");
  assert.equal(detectTextLanguage("これはテストです。日本語の返信です。"), "ja-JP");
  assert.equal(
    resolveSpeechLanguage({ text: "这是一个中文回复，用于测试朗读语言检测功能。" }),
    "zh-CN",
  );
  assert.equal(
    resolveSpeechLanguage({ text: "A plain English reply.", navigatorLanguage: "fr-FR" }),
    "fr-FR",
  );
});

test("TTS chunks long text and queues every chunk", () => {
  const long = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
  const chunks = chunkSpeakableText(long);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= 180));

  const spoken = [];
  class FakeUtterance {
    constructor(text) {
      this.text = text;
    }
  }
  const tts = createTtsController({
    speechSynthesisImpl: {
      speak: (u) => spoken.push(u),
      cancel: () => {},
    },
    SpeechSynthesisUtteranceCtor: FakeUtterance,
  });
  const res = tts.speak("t1", long);
  assert.equal(res.ok, true);
  assert.equal(spoken.length, chunks.length);
  assert.ok(tts.isSpeaking("t1"));
  for (const u of spoken) u.onend();
  assert.equal(tts.isSpeaking("t1"), false);
});

test("gallery item without cid still normalizes and manual retry reloads cache-busted", async () => {
  const item = normalizeMediaItem({
    kind: "image",
    url: "/api/gemini/media/tok_no_cid",
  });
  assert.ok(item);
  assert.equal(item.cid, "");
  assert.equal(item.streamUrl, "/api/gemini/media/tok_no_cid");
  assert.match(buildMediaRetryUrl(item.streamUrl, 42), /_retry=42/);

  let refreshCalls = 0;
  const updates = [];
  const controller = createMediaRecoveryController({
    cid: "",
    apiClient: {
      resolveRefreshedMediaUrl: async () => {
        refreshCalls += 1;
        return { ok: false };
      },
    },
    onUrlUpdated: (ev) => updates.push(ev),
  });
  controller.registerItem({ mediaId: "m_no_cid", streamUrl: item.streamUrl });
  const errRes = await controller.handleError("m_no_cid");
  assert.equal(errRes.state, MEDIA_STATES.ERROR);
  assert.equal(refreshCalls, 0);
  const retryRes = await controller.manualRetry("m_no_cid");
  assert.equal(retryRes.ok, true);
  assert.match(retryRes.streamUrl, /_retry=/);
  assert.equal(updates.length, 1);
  controller.destroy();
});

test("SSE tool/media failures and empty media done are surfaced, not success", () => {
  assert.equal(
    extractStreamErrorMessage({ toolError: { message: "Image tool did not activate" } }),
    "Image tool did not activate",
  );
  let turn = applyTurnSseDelta(
    { turnIndex: 1, role: "model", markdown: "", media: [] },
    "done",
    { turn: { markdown: "text only", media: [] }, mediaError: "media extraction failed" },
  );
  assert.equal(turn.error, "media extraction failed");
  assert.equal(turn.isStreaming, false);

  turn = applyTurnSseDelta(turn, "status", { phase: "tool_failed", message: "nope" });
  assert.equal(turn.error, "nope");

  assert.match(mediaToolFailureMessage(["image_gen"], { media: [] }), /No image was generated/);
  assert.match(mediaToolFailureMessage(["video_gen"], { media: [] }), /No video was generated/);
  assert.equal(
    mediaToolFailureMessage(["image_gen"], { media: [{ kind: "image" }] }),
    "",
  );
  // Music delivered as cover-art video counts as success.
  assert.equal(
    mediaToolFailureMessage(["music_gen"], { media: [{ kind: "video" }] }),
    "",
  );
  assert.equal(mediaToolFailureMessage(["canvas"], { media: [] }), "");
});

test("one-shot tools: cleared on accepted send, retry payload keeps original tool", () => {
  const main = fs.readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.match(main, /Tools are one-shot: clear the composer chip as soon as the send is/);
  assert.match(main, /appStore\.setTools\(\[\]\)/);
  // Retry re-sends the stored payload (with its tools), not the cleared chip.
  assert.match(main, /lastFailedSubmitPayload = \{ \.\.\.payload/);
  const composer = fs.readFileSync(new URL("../src/features/composer.js", import.meta.url), "utf8");
  assert.match(composer, /Tools are one-shot: after sending, clear every tool chip/);
  // Fresh store (refresh) starts with no tool selected.
  assert.deepEqual(createAppStore({ storage: null }).getState().tools, []);
});
