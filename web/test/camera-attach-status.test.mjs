import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  COMPOSER_UPLOAD_ACTIONS,
  ATTACHMENT_STATUS,
  attachmentStageLabel,
} from "../src/features/composer.js";
import {
  applyTurnSseDelta,
  ATTACHMENT_READY_DISPLAY_MS,
  createAttachmentReadyClearTimer,
  clearAttachmentReadyTitle,
} from "../src/render/turn-renderer.js";

test("camera action sits directly under Upload an image", () => {
  const ids = COMPOSER_UPLOAD_ACTIONS.map((a) => a.id);
  assert.deepEqual(ids, ["upload_file", "upload_image", "take_photo", "import_folder"]);
  const cam = COMPOSER_UPLOAD_ACTIONS.find((a) => a.id === "take_photo");
  assert.equal(cam.label, "Take a photo");
  assert.equal(cam.icon, "camera");
});

test("camera input uses capture=environment and image accept", () => {
  const src = readFileSync(new URL("../src/features/composer.js", import.meta.url), "utf8");
  assert.match(src, /cameraInputEl\.accept = "image\/\*"/);
  assert.match(src, /cameraInputEl\.setAttribute\("capture", "environment"\)/);
  assert.match(src, /data-composer-input", "camera"/);
  assert.match(src, /enqueueFiles\(selected, \{ source: "camera" \}\)/);
});

test("attachment stage labels are truthful", () => {
  assert.equal(
    attachmentStageLabel({ status: ATTACHMENT_STATUS.UPLOADED, uploadStage: "staged", uploadPath: "staged://x" }),
    "Ready to send",
  );
  assert.equal(
    attachmentStageLabel({ status: ATTACHMENT_STATUS.UPLOADED, uploadStage: "google", uploadPath: "google://x" }),
    "In Gemini",
  );
  assert.match(
    attachmentStageLabel({ status: ATTACHMENT_STATUS.UPLOADING, progress: 40 }),
    /40/,
  );
});

test("uploading_attachments status is visible, then ready replaces it", () => {
  const base = { role: "model", markdown: "", thinking: { title: "", isThinking: false } };
  const uploading = applyTurnSseDelta(base, "status", {
    stage: "uploading_attachments",
    phase: "uploading_attachments",
    statusText: "Sending to Gemini… 4s",
  });
  assert.equal(uploading.thinking.title, "Sending to Gemini… 4s");
  assert.equal(uploading.thinking.isThinking, true);
  const ready = applyTurnSseDelta(uploading, "status", {
    stage: "attachments_ready",
    phase: "attachments_ready",
    statusText: "In Gemini",
  });
  assert.equal(ready.thinking.title, "In Gemini");
});

test("attachment status is monotonic: dedupe, no regress, terminal lock", () => {
  const base = { role: "model", markdown: "", thinking: { title: "", isThinking: false } };
  const tick = (t, elapsedMs) =>
    applyTurnSseDelta(t, "status", {
      stage: "uploading_attachments",
      phase: "uploading_attachments",
      elapsedMs,
      statusText: "Sending to Gemini…",
    });
  const s1 = tick(base, 400); // rounds to 0s
  assert.equal(s1.attachmentPhase, "sending");
  assert.equal(s1.thinking.title, "Sending to Gemini…");
  // Duplicate tick (same second) is a no-op: same reference, no re-render.
  assert.equal(tick(s1, 499), s1);
  const s2 = tick(s1, 1600);
  assert.equal(s2.thinking.title, "Sending to Gemini… 2s");
  // Out-of-order / lower elapsed never lowers the seconds.
  assert.equal(tick(s2, 600), s2);
  // Ready is terminal: late progress cannot overwrite it.
  const ready = applyTurnSseDelta(s2, "status", {
    stage: "attachments_ready",
    phase: "attachments_ready",
    statusText: "In Gemini",
  });
  assert.equal(ready.attachmentPhase, "ready");
  assert.equal(ready.thinking.title, "In Gemini");
  assert.equal(tick(ready, 9000), ready);
  const readyAgain = applyTurnSseDelta(ready, "status", {
    stage: "attachments_ready",
    phase: "attachments_ready",
    statusText: "In Gemini",
  });
  assert.equal(readyAgain, ready);
});

test("attachment failure is terminal and locks out progress", () => {
  const base = { role: "model", markdown: "", thinking: { title: "", isThinking: false } };
  const sending = applyTurnSseDelta(base, "status", {
    stage: "uploading_attachments",
    elapsedMs: 1000,
  });
  const failed = applyTurnSseDelta(sending, "status", {
    stage: "uploading_attachments",
    error: "Attachment failed · Retry",
  });
  assert.equal(failed.attachmentPhase, "failed");
  assert.equal(failed.thinking.title, "Failed · Retry");
  const late = applyTurnSseDelta(failed, "status", {
    stage: "uploading_attachments",
    elapsedMs: 5000,
  });
  assert.equal(late, failed);
  const lateReady = applyTurnSseDelta(failed, "status", {
    stage: "attachments_ready",
    statusText: "In Gemini",
  });
  assert.equal(lateReady, failed);
});

// --- "In Gemini" must show for exactly 2s, then clear (thinking area) ---

function fakeTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeoutFn: (fn, ms) => {
      const id = nextId++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimeoutFn: (id) => pending.delete(id),
    fireAll: () => {
      const entries = [...pending.values()];
      pending.clear();
      for (const e of entries) e.fn();
    },
    pending,
  };
}

test("ready clear timer fires once at exactly 2000ms", () => {
  assert.equal(ATTACHMENT_READY_DISPLAY_MS, 2000);
  const fake = fakeTimers();
  const cleared = [];
  const timer = createAttachmentReadyClearTimer({
    setTimeoutFn: fake.setTimeoutFn,
    clearTimeoutFn: fake.clearTimeoutFn,
    onClear: (idx) => cleared.push(idx),
  });
  timer.schedule(3);
  assert.equal(fake.pending.size, 1);
  assert.equal([...fake.pending.values()][0].ms, 2000);
  assert.deepEqual(cleared, []);
  fake.fireAll();
  assert.deepEqual(cleared, [3]);
  assert.equal(timer.size, 0);
  // No dead loop: nothing rescheduled.
  assert.equal(fake.pending.size, 0);
});

test("ready clear timer: reschedule replaces, cancel/cancelAll release", () => {
  const fake = fakeTimers();
  const cleared = [];
  const timer = createAttachmentReadyClearTimer({
    setTimeoutFn: fake.setTimeoutFn,
    clearTimeoutFn: fake.clearTimeoutFn,
    onClear: (idx) => cleared.push(idx),
  });
  timer.schedule(1);
  timer.schedule(1); // replaces, never stacks
  assert.equal(fake.pending.size, 1);
  timer.schedule(2);
  assert.equal(timer.size, 2);
  assert.equal(timer.cancel(1), true);
  assert.equal(timer.cancel(99), false);
  timer.cancelAll(); // conversation switch / unmount
  assert.equal(timer.size, 0);
  assert.equal(fake.pending.size, 0);
  fake.fireAll();
  assert.deepEqual(cleared, []);
});

test("clearAttachmentReadyTitle only clears the ready label", () => {
  const base = { role: "model", markdown: "", thinking: { title: "", isThinking: false } };
  const ready = applyTurnSseDelta(base, "status", {
    stage: "attachments_ready",
    phase: "attachments_ready",
    statusText: "In Gemini",
  });
  assert.equal(ready.thinking.title, "In Gemini");
  const cleared = clearAttachmentReadyTitle(ready);
  assert.equal(cleared.thinking.title, "");
  assert.equal(cleared.attachmentPhase, "ready");
  // Real thinking title arriving within 2s is never wiped by the timer.
  const thinking = applyTurnSseDelta(ready, "thinking", { title: "Analyzing the paper" });
  assert.equal(clearAttachmentReadyTitle(thinking), thinking);
  assert.equal(thinking.thinking.title, "Analyzing the paper");
});
