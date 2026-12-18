import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { detectPreviewType } from "../src/features/attachment-preview.js";
import { applyTurnSseDelta } from "../src/render/turn-renderer.js";

test("preview types cover canvas file formats; office previews inline by subtype", () => {
  assert.equal(detectPreviewType({ name: "r.pdf" }).type, "pdf");
  assert.equal(detectPreviewType({ name: "r.md" }).type, "markdown");
  assert.equal(detectPreviewType({ name: "r.csv" }).type, "csv");
  assert.equal(detectPreviewType({ name: "main.py" }).type, "code");
  assert.equal(detectPreviewType({ name: "photo.png" }).type, "image");
  assert.equal(detectPreviewType({ name: "clip.mp4" }).type, "video");
  for (const [name, subtype] of [["r.docx","docx"],["r.doc","doc"],["r.xlsx","xlsx"],["r.pptx","pptx"],["r.odt","other"]]) {
    assert.deepEqual(detectPreviewType({ name }), { type: "office", subtype }, name);
  }
});

test("generated_files delta preserves canvas source/format/localExport", () => {
  const turn = { turnIndex: 1, role: "model", markdown: "done", generatedFiles: [] };
  const next = applyTurnSseDelta(turn, "generated_files", {
    generatedFiles: [
      {
        fileId: "gf1",
        filename: "Report.docx",
        name: "Report",
        fileType: "DOCX",
        source: "canvas",
        canvasId: "cv1",
        format: "docx",
        downloadUrl:
          "/api/gemini/conversations/c1/generated-file?turnIndex=1&fileIndex=0&source=canvas&canvasId=cv1&format=docx",
        extractionState: "ready",
      },
      {
        fileId: "gf2",
        filename: "reply.pdf",
        name: "Save reply as PDF (local export)",
        fileType: "PDF",
        source: "local-reply",
        format: "pdf",
        localExport: true,
        downloadUrl:
          "/api/gemini/conversations/c1/generated-file?turnIndex=1&fileIndex=1&source=local-reply&format=pdf",
        extractionState: "ready",
      },
    ],
  });
  assert.equal(next.generatedFiles[0].source, "canvas");
  assert.equal(next.generatedFiles[0].format, "docx");
  assert.equal(next.generatedFiles[1].localExport, true);
});

test("file chip: click previews via attachment preview, download button downloads", () => {
  const renderer = fs.readFileSync(new URL("../src/render/turn-renderer.js", import.meta.url), "utf8");
  assert.match(renderer, /data-generated-file-action", "download"/);
  assert.match(renderer, /openAttachmentPreview\(\{\s*attachment: \{\s*name: file\.filename/);
  assert.match(renderer, /fetchBlob: \(\) =>/);
  assert.match(renderer, /Local export/);
  const preview = fs.readFileSync(
    new URL("../src/features/attachment-preview.js", import.meta.url),
    "utf8"
  );
  assert.match(preview, /fetchBlobOverride/);
  assert.match(preview, /Preview is not available for office documents/);
  assert.match(preview, /import\("\.\/office-preview\.js"\)/);
});
