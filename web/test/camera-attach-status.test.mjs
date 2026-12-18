import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  COMPOSER_UPLOAD_ACTIONS,
  ATTACHMENT_STATUS,
  attachmentStageLabel,
} from "../src/features/composer.js";
import { applyTurnSseDelta } from "../src/render/turn-renderer.js";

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
  assert.match(
    attachmentStageLabel({ status: ATTACHMENT_STATUS.UPLOADED, uploadStage: "staged", uploadPath: "staged://x" }),
    /Ready to send · uploads to Gemini when you send/,
  );
  assert.equal(
    attachmentStageLabel({ status: ATTACHMENT_STATUS.UPLOADED, uploadStage: "google", uploadPath: "google://x" }),
    "Ready in Gemini",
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
    statusText: "Uploading attachments to Gemini… 4s",
  });
  assert.equal(uploading.thinking.title, "Uploading attachments to Gemini… 4s");
  assert.equal(uploading.thinking.isThinking, true);
  const ready = applyTurnSseDelta(uploading, "status", {
    stage: "attachments_ready",
    phase: "attachments_ready",
    statusText: "Attachments ready in Gemini",
  });
  assert.equal(ready.thinking.title, "Attachments ready in Gemini");
});
