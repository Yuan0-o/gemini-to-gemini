import test from "node:test";
import assert from "node:assert/strict";
import {
  mergePreserveUserAttachments,
  sanitizeTurnsForLocalTextCache,
  rehydrateCachedTurns,
} from "../src/local-text-cache.mjs";
import {
  isAttachmentSettleReady,
  attachmentSeenUpstream,
  attachmentSettleTimeoutMs,
} from "../src/attachment-settle.mjs";

const att = { mediaId: "att_1", kind: "file", name: "report.pdf", mimeType: "application/pdf", size: 1234, streamUrl: "" };

test("merge-preserve: snapshot that lost attachments does not erase recorded ones", () => {
  const existing = [
    { role: "user", markdown: "see attached", userAttachments: [att] },
    { role: "model", markdown: "ok" },
  ];
  const incoming = [
    { role: "user", markdown: "see attached", userAttachments: [] },
    { role: "model", markdown: "ok" },
  ];
  const merged = mergePreserveUserAttachments(incoming, existing);
  assert.equal(merged[0].userAttachments.length, 1);
  assert.equal(merged[0].userAttachments[0].name, "report.pdf");

  // Incoming attachments win when present.
  const newer = [{ role: "user", markdown: "see attached", userAttachments: [{ ...att, name: "v2.pdf" }] }];
  assert.equal(mergePreserveUserAttachments(newer, existing)[0].userAttachments[0].name, "v2.pdf");

  // Different prompt at same ordinal is not merged blindly.
  const other = [{ role: "user", markdown: "unrelated", userAttachments: [] }];
  assert.equal(mergePreserveUserAttachments(other, existing)[0].userAttachments.length, 0);
});

test("cache sanitize keeps file attachments; rehydrate signs them as file kind", () => {
  const turns = [{
    role: "user", markdown: "see attached",
    userAttachments: [{ ...att, _upstreamUrl: "https://lh3.googleusercontent.com/rd-gg/abc" }],
  }];
  const { turns: safe } = sanitizeTurnsForLocalTextCache(turns, null);
  assert.equal(safe[0].userAttachments.length, 1);
  assert.equal(safe[0].userAttachments[0]._upstreamUrl, "https://lh3.googleusercontent.com/rd-gg/abc");

  let signedMeta = null;
  const runtime = {
    slotId: "slot-1",
    signMediaToken(userId, meta) { signedMeta = meta; return { streamUrl: "/api/gemini/media/tok" }; },
  };
  const { turns: rehydrated } = rehydrateCachedTurns(safe, { runtime, userId: "u1", slotId: "slot-1" });
  assert.equal(rehydrated[0].userAttachments[0].streamUrl, "/api/gemini/media/tok");
  assert.equal(signedMeta.kind, "file");
  assert.equal(signedMeta.mimeType, "application/pdf");
});

test("attachment settle: only upstream-confirmed readiness counts", () => {
  const before = { chipCount: 0, previewImgCount: 0, readyImgs: 0, progressCount: 0, errorChips: 0 };
  // Chip present but still uploading upstream -> not ready.
  assert.equal(isAttachmentSettleReady(
    { chipCount: 1, previewImgCount: 0, readyImgs: 0, progressCount: 1, errorChips: 0 },
    before, { files: 1, images: 0 }), false);
  // No chip yet -> not ready.
  assert.equal(isAttachmentSettleReady({ ...before }, before, { files: 1, images: 0 }), false);
  // Chip present, progress done -> ready.
  assert.equal(isAttachmentSettleReady(
    { chipCount: 1, previewImgCount: 0, readyImgs: 0, progressCount: 0, errorChips: 0 },
    before, { files: 1, images: 0 }), true);
  // Two files expected, one chip -> not ready.
  assert.equal(isAttachmentSettleReady(
    { chipCount: 1, previewImgCount: 0, readyImgs: 0, progressCount: 0, errorChips: 0 },
    before, { files: 2, images: 0 }), false);
  // Image chip present but preview not loaded -> not ready.
  assert.equal(isAttachmentSettleReady(
    { chipCount: 1, previewImgCount: 1, readyImgs: 0, progressCount: 0, errorChips: 0 },
    before, { files: 1, images: 1 }), false);
  assert.equal(isAttachmentSettleReady(
    { chipCount: 1, previewImgCount: 1, readyImgs: 1, progressCount: 0, errorChips: 0 },
    before, { files: 1, images: 1 }), true);
  // Upstream error chip -> never ready.
  assert.equal(isAttachmentSettleReady(
    { chipCount: 1, previewImgCount: 0, readyImgs: 0, progressCount: 0, errorChips: 1 },
    before, { files: 1, images: 0 }), false);
  assert.equal(attachmentSeenUpstream({ ...before, chipCount: 1 }, before), true);
  assert.equal(attachmentSeenUpstream({ ...before }, before), false);
});

test("settle timeout scales with size, bounded", () => {
  assert.equal(attachmentSettleTimeoutMs(0), 45_000);
  assert.ok(attachmentSettleTimeoutMs(50 * 1024 * 1024) > 45_000);
  assert.equal(attachmentSettleTimeoutMs(500 * 1024 * 1024), 180_000);
});

import { DatabaseSync } from "node:sqlite";
import { createLocalTextCacheStore } from "../src/local-text-cache.mjs";

test("DB cache: attachments survive append, switch-away reload, and attachment-less overwrite", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = createLocalTextCacheStore(db, { enabled: true });
    const meta = [{ name: "report.pdf", mimeType: "application/pdf", size: 1234, kind: "file" }];
    // Pending placeholder (conversation created) carries attachments.
    store.upsertPendingConversation("slot-1", "conv1", {
      userId: "u1", prompt: "see attached", userAttachments: meta,
    });
    // Send completes: append must keep them (regression: hardcoded []).
    const ok = store.appendChatTurnText("slot-1", "conv1", {
      userId: "u1", prompt: "see attached",
      modelTurn: { role: "model", markdown: "got it" },
      userAttachments: meta,
    });
    assert.equal(ok, true);
    let conv = store.getConversationForUser("slot-1", "conv1", { userId: "u1", runtime: null });
    assert.equal(conv.turns[0].userAttachments.length, 1);
    assert.equal(conv.turns[0].userAttachments[0].name, "report.pdf");

    // Later upstream sync snapshot that missed the chips must not erase them.
    store.saveConversationText("slot-1", "conv1", {
      userId: "u1", title: "t",
      turns: [
        { role: "user", markdown: "see attached", userAttachments: [] },
        { role: "model", markdown: "got it" },
      ],
    });
    conv = store.getConversationForUser("slot-1", "conv1", { userId: "u1", runtime: null });
    assert.equal(conv.turns[0].userAttachments.length, 1);
  } finally {
    db.close();
  }
});
