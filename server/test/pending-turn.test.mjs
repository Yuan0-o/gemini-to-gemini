import test from "node:test";
import assert from "node:assert/strict";
import { ensurePendingUserTurn } from "../src/pending-turn.mjs";

const job = {
  done: false,
  stopping: false,
  prompt: "explain this file",
  attachmentsMeta: [{ name: "math.pdf", mimeType: "application/pdf", size: 139000, kind: "file" }],
};
const history = [
  { turnIndex: 0, role: "user", markdown: "hi" },
  { turnIndex: 1, role: "model", markdown: "hello" },
];

test("pending user turn restored when history lacks it", () => {
  const out = ensurePendingUserTurn(history, job);
  assert.equal(out.length, 3);
  assert.equal(out[2].role, "user");
  assert.equal(out[2].markdown, "explain this file");
  assert.equal(out[2].userAttachments[0].name, "math.pdf");
});

test("inserted before trailing streaming model turn", () => {
  const out = ensurePendingUserTurn(
    [...history, { turnIndex: 2, role: "model", markdown: "partial", isStreaming: true }],
    job,
  );
  assert.deepEqual(out.map((t) => t.role), ["user", "model", "user", "model"]);
  assert.equal(out[3].markdown, "partial");
});

test("no duplicate when already present; attachments healed", () => {
  const turns = [...history, { turnIndex: 2, role: "user", markdown: "explain this file", userAttachments: [] }];
  const out = ensurePendingUserTurn(turns, job);
  assert.equal(out.length, 3);
  assert.equal(out[2].userAttachments[0].name, "math.pdf");
});

test("done job does not inject", () => {
  assert.equal(ensurePendingUserTurn(history, { ...job, done: true }).length, 2);
});
