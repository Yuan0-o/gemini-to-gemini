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
  deriveErrorRetryMode,
  extractStreamErrorMessage,
  fetchGeneratedFileBlob,
  mediaToolFailureMessage,
} from "../src/render/turn-renderer.js";
import { createApiClient } from "../src/core/api-client.js";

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

test("generated_files SSE delta preserves streamUrl/mediaId/size/state", () => {
  const turn = { turnIndex: 1, role: "model", markdown: "done", generatedFiles: [] };
  const next = applyTurnSseDelta(turn, "generated_files", {
    generatedFiles: [{
      fileId: "gfile_1",
      mediaId: "gfile_1",
      filename: "report.docx",
      fileType: "DOCX",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      size: 2048,
      streamUrl: "/api/gemini/media/tok1",
      downloadUrl: "/api/gemini/conversations/c1/generated-file?turnIndex=1&fileIndex=0",
      extractionState: "ready",
    }],
  });
  assert.equal(next.generatedFiles.length, 1);
  assert.equal(next.generatedFiles[0].streamUrl, "/api/gemini/media/tok1");
  assert.equal(next.generatedFiles[0].mediaId, "gfile_1");
  assert.equal(next.generatedFiles[0].size, 2048);
  assert.equal(next.generatedFiles[0].extractionState, "ready");
});

test("fetchGeneratedFileBlob prefers streamUrl?download=1 via fetchMediaWithRecovery, falls back", async () => {
  const calls = [];
  const api = {
    fetchMediaWithRecovery: async (opts) => {
      calls.push(opts);
      return { response: new Response(new Uint8Array([0x50,0x4b,0x03,0x04])), url: opts.url, refreshed: false };
    },
  };
  const file = {
    fileId: "gfile_1",
    mediaId: "gfile_1",
    filename: "report.docx",
    streamUrl: "/api/gemini/media/tok1",
    downloadUrl: "/api/gemini/conversations/c1/generated-file?turnIndex=1&fileIndex=0",
  };
  const blob = await fetchGeneratedFileBlob(file, { api, cid: "c1" });
  assert.equal((await blob.arrayBuffer()).byteLength, 4);
  assert.equal(calls[0].url, "/api/gemini/media/tok1?download=1");
  assert.equal(calls[0].cid, "c1");
  assert.equal(calls[0].mediaId, "gfile_1");

  const fallbackApi = {
    fetchMediaWithRecovery: async () => {
      throw new Error("expired");
    },
  };
  const blob2 = await fetchGeneratedFileBlob(file, {
    api: fallbackApi,
    cid: "c1",
    fetchImpl: async (url) => {
      assert.match(String(url), /generated-file/);
      return new Response(new Uint8Array([0x50,0x4b,0x03,0x04,1]), { status: 200 });
    },
  });
  assert.equal((await blob2.arrayBuffer()).byteLength, 5);
});

test("deriveErrorRetryMode: fetch for extraction/expired with cid, generate otherwise", () => {
  assert.equal(deriveErrorRetryMode({ retryMode: "fetch", cid: "c1" }), "fetch");
  assert.equal(deriveErrorRetryMode({ retryMode: "generate", code: "MEDIA_TOKEN_EXPIRED", cid: "c1" }), "generate");
  assert.equal(deriveErrorRetryMode({ code: "MEDIA_TOKEN_EXPIRED", cid: "c1" }), "fetch");
  assert.equal(deriveErrorRetryMode({ message: "The generated file could not be extracted", cid: "c1" }), "fetch");
  assert.equal(deriveErrorRetryMode({ code: "MEDIA_TOKEN_EXPIRED" }), "generate");
  assert.equal(deriveErrorRetryMode({ code: "UPSTREAM_TIMEOUT", message: "timed out", cid: "c1" }), "generate");
  // SSE error delta stores retry mode on the turn.
  const turn = applyTurnSseDelta(
    { turnIndex: 1, role: "model", markdown: "" },
    "error",
    { code: "MEDIA_TOKEN_EXPIRED", retryMode: "fetch", cid: "c1", message: "expired" }
  );
  assert.equal(turn.errorRetryMode, "fetch");
  assert.equal(turn.errorCode, "MEDIA_TOKEN_EXPIRED");
});

test("fetchMediaWithRecovery preserves ?download=1 across token refresh", async () => {
  const urls = [];
  const client = createApiClient({
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      if (String(url) === "/api/gemini/media/refresh" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ ok: true, items: [{ mediaId: "gfile_1", streamUrl: "/api/gemini/media/tok-fresh" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (String(url).includes("tok-expired")) {
        return new Response(JSON.stringify({ ok: false, code: "MEDIA_TOKEN_EXPIRED", error: "expired" }), {
          status: 410,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    },
  });
  const res = await client.fetchMediaWithRecovery({
    url: "/api/gemini/media/tok-expired?download=1",
    cid: "c1",
    mediaId: "gfile_1",
  });
  assert.equal(res.refreshed, true);
  assert.ok(urls.includes("/api/gemini/media/tok-fresh?download=1"), urls.join(","));
});
