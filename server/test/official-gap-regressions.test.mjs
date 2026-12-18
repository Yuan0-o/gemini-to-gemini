import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

import { createExtendableDeadline, isGeneratedFileDownloadUrl } from "../src/slot-pool.mjs";
import { promptOrReplySuggestsFile, assessObservedMediaWait } from "../src/slot-chat-actions.mjs";
import { buildSearchText } from "../src/local-text-cache.mjs";
import { TurnDeltaTracker } from "../src/stream-rpc-parser.mjs";

const read = (rel) => fs.readFile(new URL(rel, import.meta.url), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("extendable deadline: extension prevents timeout, expiry fires once", async () => {
  let fired = 0;
  const d = createExtendableDeadline(60, () => { fired += 1; });
  await sleep(30);
  assert.equal(d.extendTimeout(120), true);
  await sleep(60);
  assert.equal(fired, 0, "extended deadline must not fire at original time");
  assert.equal(d.timedOut, false);
  d.clear();

  let fired2 = 0;
  const d2 = createExtendableDeadline(40, () => { fired2 += 1; });
  // Deadline timers are unref'd; keep a ref'd sleep so the loop stays up.
  await Promise.all([assert.rejects(d2.promise), sleep(80)]);
  assert.equal(fired2, 1);
  assert.equal(d2.timedOut, true);
});

test("promptOrReplySuggestsFile: bilingual, no leading dot needed, refusals excluded", () => {
  assert.equal(promptOrReplySuggestsFile({ prompt: "generate a 3-page PDF intro to GPT" }), true);
  assert.equal(promptOrReplySuggestsFile({ prompt: "生成一份3页的PDF文档" }), true);
  assert.equal(promptOrReplySuggestsFile({ markdown: "I've created the 3-page PDF document for you." }), true);
  assert.equal(promptOrReplySuggestsFile({ markdown: "文档已生成，可以下载了" }), true);
  assert.equal(promptOrReplySuggestsFile({ prompt: "what is a PDF?", markdown: "A PDF is a format. I can't generate files." }), false);
  assert.equal(promptOrReplySuggestsFile({ prompt: "hello", markdown: "Hi there!" }), false);
});

test("observed file grace is 45s", () => {
  const hold = assessObservedMediaWait({
    pendingFileMedia: 1,
    observedKinds: ["file"],
    graceElapsedMs: 30_000,
  });
  assert.equal(hold.hold, true);
  const expired = assessObservedMediaWait({
    pendingFileMedia: 1,
    observedKinds: ["file"],
    graceElapsedMs: 46_000,
  });
  assert.equal(expired.hold, false);
  assert.equal(expired.reason, "observed_media_grace_expired");
});

test("generated-file download URL classifier covers gg/fife/storage/export", () => {
  assert.equal(isGeneratedFileDownloadUrl("https://lh3.googleusercontent.com/gg/abc"), true);
  assert.equal(isGeneratedFileDownloadUrl("https://lh3.googleusercontent.com/fife/abc"), true);
  assert.equal(isGeneratedFileDownloadUrl("https://storage.googleapis.com/bucket/f.pdf"), true);
  assert.equal(isGeneratedFileDownloadUrl("https://docs.google.com/document/d/x/export?format=pdf"), true);
  assert.equal(isGeneratedFileDownloadUrl("https://example.com/f.pdf"), false);
});

test("search_text is plain text, not JSON keys", () => {
  const text = buildSearchText([
    { role: "user", markdown: "hello world" },
    { role: "model", markdown: "answer", thinking: { text: "reasoning" } },
  ]);
  assert.match(text, /hello world/);
  assert.match(text, /reasoning/);
  assert.doesNotMatch(text, /"markdown"/);
});

test("TurnDeltaTracker does not duplicate generated file on cid transition", () => {
  const tracker = new TurnDeltaTracker();
  tracker.push({
    role: "model",
    markdown: "done",
    generatedFiles: [{ fileId: "gf_temp_0", fileIndex: 0, filename: "report.pdf", downloadUrl: "" }],
  });
  const diff = tracker.push({
    role: "model",
    markdown: "done",
    generatedFiles: [
      { fileId: "gf_c123_0", fileIndex: 0, filename: "report.pdf", downloadUrl: "/api/gemini/media/x" },
    ],
  });
  assert.equal(diff.generatedFiles.length, 1);
  assert.equal(diff.generatedFiles[0].fileId, "gf_c123_0");
});

test("excluded-feature gate + temp/research wiring source guards", async () => {
  const routes = await read("../src/workspace-routes.mjs");
  assert.match(routes, /410/);
  assert.match(routes, /allowUnownedTemp/);
  assert.match(routes, /registerTempAlias/);
  const actions = await read("../src/slot-chat-actions.mjs");
  assert.match(actions, /hasPendingGenFile/);
  assert.match(actions, /generating_file/);
  assert.match(actions, /generated_file_missing_after_done/);
  assert.match(actions, /temporary-chat=true/);
});
