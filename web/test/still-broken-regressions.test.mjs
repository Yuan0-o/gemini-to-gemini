import test from "node:test";
import assert from "node:assert/strict";
import {
  detectPreviewType,
  extensionFromFileTypeBadge,
} from "../src/features/attachment-preview.js";
import {
  compareConversationOrder,
  partitionConversations,
} from "../src/features/sidebar.js";

test("preview falls back to fileType badge for extensionless docx/xlsx/doc/xls", () => {
  const generic = "application/octet-stream";
  assert.deepEqual(
    detectPreviewType({ name: "sample_document-v2", mimeType: generic, fileType: "DOCX" }),
    { type: "office", subtype: "docx" }
  );
  assert.deepEqual(
    detectPreviewType({ name: "report_v1.2", mimeType: generic, fileType: "WORD" }),
    { type: "office", subtype: "docx" }
  );
  assert.deepEqual(
    detectPreviewType({ name: "sales", mimeType: generic, fileType: "EXCEL" }),
    { type: "office", subtype: "xlsx" }
  );
  assert.deepEqual(
    detectPreviewType({ name: "sales", mimeType: generic, fileType: "XLSX" }),
    { type: "office", subtype: "xlsx" }
  );
  assert.deepEqual(
    detectPreviewType({ name: "legacy", mimeType: generic, fileType: "DOC" }),
    { type: "office", subtype: "doc" }
  );
  assert.deepEqual(
    detectPreviewType({ name: "old-sheet", mimeType: generic, fileType: "XLS" }),
    { type: "office", subtype: "xls" }
  );
  assert.deepEqual(
    detectPreviewType({ name: "deck", mimeType: generic, format: "POWERPOINT" }),
    { type: "office", subtype: "pptx" }
  );
  // Known filename extension wins over a conflicting badge.
  assert.deepEqual(
    detectPreviewType({ name: "a.doc", mimeType: generic, fileType: "WORD" }),
    { type: "office", subtype: "doc" }
  );
  assert.deepEqual(
    detectPreviewType({ name: "b.xlsx", mimeType: generic, fileType: "XLS" }),
    { type: "office", subtype: "xlsx" }
  );
  assert.equal(extensionFromFileTypeBadge("DOCX DOCUMENT"), "docx");
  assert.equal(extensionFromFileTypeBadge("MICROSOFT WORD"), "docx");
  assert.equal(extensionFromFileTypeBadge("FILE"), "");
});

test("sidebar partition respects upstream rank, unassigned position, newer local send", () => {
  const syncedAt = 10_000;
  const { recent, earlier, unpinned, pinned } = partitionConversations(
    [
      { cid: "pin-old", title: "Pin old", updatedAt: 9_999, upstreamRank: 1, upstreamRankSyncedAt: syncedAt },
      { cid: "pin-new", title: "Pin new", updatedAt: 100, upstreamRank: 0, upstreamRankSyncedAt: syncedAt },
    ],
    [
      { cid: "old-poisoned", title: "Old", updatedAt: 9_999, upstreamRank: 2, upstreamRankSyncedAt: syncedAt },
      { cid: "unassigned", title: "Unassigned", updatedAt: 0, upstreamRank: 1, upstreamRankSyncedAt: syncedAt },
      { cid: "newest", title: "Newest", updatedAt: 100, upstreamRank: 0, upstreamRankSyncedAt: syncedAt },
      { cid: "local-send", title: "Local", updatedAt: 20_000, upstreamRank: 5, upstreamRankSyncedAt: syncedAt },
      { cid: "unranked-old", title: "Unranked", updatedAt: 500, upstreamRank: null, upstreamRankSyncedAt: syncedAt },
    ],
    { now: 25_000 }
  );
  assert.deepEqual(pinned.map((i) => i.cid), ["pin-new", "pin-old"]);
  assert.deepEqual(
    recent.map((i) => i.cid),
    ["local-send", "newest", "unassigned", "old-poisoned", "unranked-old"]
  );
  assert.deepEqual(earlier, []);
  assert.deepEqual(unpinned.map((i) => i.cid), recent.map((i) => i.cid));

  // Explicit 3-day split with real timestamps + rank clamping
  const realNow = Date.UTC(2026, 11, 22, 10, 0, 0);
  const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
  const split = partitionConversations(
    [],
    [
      { cid: "exact-3d", title: "Exact 3d", updatedAt: realNow - THREE_DAYS },
      { cid: "over-3d", title: "Over 3d", updatedAt: realNow - THREE_DAYS - 1 },
      { cid: "fresh-1h", title: "Fresh", updatedAt: realNow - 3_600_000 },
    ],
    { now: realNow }
  );
  assert.deepEqual(split.recent.map((i) => i.cid), ["fresh-1h", "exact-3d"]);
  assert.deepEqual(split.earlier.map((i) => i.cid), ["over-3d"]);

  // No rank info at all: plain chronological fallback still works.
  const plain = [
    { cid: "a", updatedAt: 100 },
    { cid: "b", updatedAt: 300 },
  ].sort(compareConversationOrder);
  assert.deepEqual(plain.map((i) => i.cid), ["b", "a"]);

  // Issue 2: Chat + Task chronological interleaving across slots after MaZiqc rank sync
  const { recent: interleaved, pinned: interleavedPinned } = partitionConversations(
    [
      { cid: "pin-chat-s1", title: "Pin Chat", mode: "chat", originSlotId: "slot-1", updatedAt: 1500, upstreamRank: 0, upstreamRankSyncedAt: 10_000 },
      { cid: "pin-task-s2", title: "Pin Task", mode: "task", hasTask: true, originSlotId: "slot-2", updatedAt: 2500, upstreamRank: null, upstreamRankSyncedAt: 0 },
    ],
    [
      { cid: "chat-a", title: "Chat A", mode: "chat", originSlotId: "slot-1", updatedAt: 1000, upstreamRank: 1, upstreamRankSyncedAt: 10_000 },
      { cid: "task-b", title: "Task B", mode: "task", hasTask: true, originSlotId: "slot-1", updatedAt: 2000, upstreamRank: null, upstreamRankSyncedAt: 0 },
      { cid: "chat-c", title: "Chat C", mode: "chat", originSlotId: "slot-1", updatedAt: 3000, upstreamRank: 0, upstreamRankSyncedAt: 10_000 },
      { cid: "task-d", title: "Task D", mode: "task", hasTask: true, originSlotId: "slot-2", updatedAt: 4000, upstreamRank: null, upstreamRankSyncedAt: 0 },
      { cid: "chat-e-s2", title: "Chat E", mode: "chat", originSlotId: "slot-2", updatedAt: 2500, upstreamRank: 0, upstreamRankSyncedAt: 10_000 },
    ],
    { now: 25_000 }
  );
  assert.deepEqual(interleavedPinned.map((i) => i.cid), ["pin-task-s2", "pin-chat-s1"]);
  assert.deepEqual(
    interleaved.map((i) => i.cid),
    ["task-d", "chat-c", "chat-e-s2", "task-b", "chat-a"]
  );
});

test("no inline xlsx previewTable expansion; click preview only", async () => {
  const src = await import("node:fs").then(fs=>fs.readFileSync(new URL("../src/render/turn-renderer.js", import.meta.url),"utf8"));
  assert.ok(!src.includes("gem-generated-file-table-preview"));
});

test("code-execution card never becomes Waiting-for-input; probing code stripped in delta", async () => {
  const { cloneTurnSnapshot, applyTurnSseDelta, stripExecutionLeak } =
    await import("../src/render/turn-renderer.js");
  const probe = "for pkg in ['xlwt', 'openpyxl']:\n    m = __import__(pkg)\n    print(pkg, \"AVAILABLE\")";
  assert.ok(!stripExecutionLeak("```python\n" + probe + "\n```").includes("xlwt"));
  const turn = cloneTurnSnapshot({
    role: "model", markdown: "Generating…",
    interactiveCards: [{
      kind: "confirmation", status: "pending", nonBlocking: false,
      title: "Generating a legacy excel spreadsheetPythonCode output",
      body: probe, actions: [{ label: "Show code", index: 0 }], inputs: [],
    }],
    waitingForUser: { active: true, message: "Waiting for your input" },
    goalStatus: { status: "waiting", label: "Waiting for your input" },
  }, 1);
  assert.deepEqual(turn.interactiveCards, []);
  assert.equal(turn.waitingForUser, null);
  assert.equal(turn.goalStatus, null);
  const streamed = applyTurnSseDelta(
    { role: "model", markdown: "", thinking: {}, interactiveCards: [] },
    "delta",
    { delta: "```python\n" + probe + "\n```" },
  );
  assert.ok(!streamed.markdown.includes("xlwt"), streamed.markdown);
  const pkgProbe = "import pkgutil\nmods = [m.name for m in pkgutil.iter_modules(\nprint(mods)";
  assert.ok(!stripExecutionLeak("```python\n" + pkgProbe).includes("pkgutil"));
  assert.ok(!stripExecutionLeak("```python\nimport internal_thing\nrun()", { thinking: true }).includes("internal_thing"));
  const thinkStreamed = applyTurnSseDelta(
    { role: "model", markdown: "", thinking: {}, interactiveCards: [] },
    "thinking",
    { delta: "```python\n" + pkgProbe },
  );
  assert.ok(!String(thinkStreamed.thinking.text || "").includes("pkgutil"));
});

test("thinking level caret: down initially, up when expanded", async () => {
  const css = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/styles/composer-task.css", import.meta.url), "utf8"));
  assert.ok(css.includes(".gem-thinking-trigger.is-expanded .gem-thinking-caret"));
  assert.ok(!/^\.gem-thinking-caret \{\s*transform: rotate\(180deg\);/m.test(css));
});

test("temporary chat button has extra spacing from avatar", async () => {
  const fs = await import("node:fs");
  const css = fs.readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const main = fs.readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
  assert.ok(main.includes("desktop-temp-btn"));
  assert.match(css, /\.desktop-temp-btn \{\s*margin-right: 10px;/);
  assert.match(css, /\.mobile-temp-btn \{\s*margin-right: 8px;/);
});

test("stripExecutionLeak strips unfenced Python file-gen blocks, unclosed fences with hasFile, and toggle chrome", async () => {
  const { stripExecutionLeak, applyTurnSseDelta } = await import("../src/render/turn-renderer.js");
  const unfenced =
    "Here is your report.\n\nfrom docx.shared import Inches\nfrom docx import Document\ndoc = Document()\ndoc.save('/mnt/data/out.docx')\n\nAll done.";
  const cleanedUnfenced = stripExecutionLeak(unfenced);
  assert.equal(cleanedUnfenced, "Here is your report.\n\nAll done.");

  const withToggle =
    "Summary ready.\n\nShow code\n```python\nimport subprocess\nsubprocess.run(['libreoffice', '--headless', '--convert-to', 'pdf', 'a.docx'])\n```\nHide code\n\nDownload below.";
  const cleanedToggle = stripExecutionLeak(withToggle);
  assert.equal(cleanedToggle, "Summary ready.\n\nDownload below.");

  const streaming = stripExecutionLeak("Preparing file...\n```python\nimport openpyxl\nwb = ", { hasFile: true });
  assert.equal(streaming, "Preparing file...");

  // Arriving generated_files event retroactively strips leaked code from markdown.
  const turn = applyTurnSseDelta(
    { turnIndex: 0, role: "assistant", markdown: "Done.\n```python\nTraceback (most recent call last):\nModuleNotFoundError: No module named 'docx'\n```", generatedFiles: [] },
    "generated_files",
    { generatedFiles: [{ id: "f1", filename: "report.docx", format: "docx", streamUrl: "/api/media/f1" }] },
  );
  assert.equal(turn.markdown, "Done.");
});
