import test from "node:test";
import assert from "node:assert/strict";
import {
  detectPreviewType,
  parseCsvPreview,
  truncateTextPreview,
  createPreviewHistory,
  downloadPreviewAttachment,
  fileExtension,
} from "../src/features/attachment-preview.js";
import { partitionUserAttachments } from "../src/render/turn-renderer.js";

test("preview type detection by extension and mime", () => {
  assert.equal(detectPreviewType({ name: "cat.png", mimeType: "image/png" }).type, "image");
  assert.equal(detectPreviewType({ name: "clip.mp4", mimeType: "" }).type, "video");
  assert.equal(detectPreviewType({ name: "song.mp3", mimeType: "audio/mpeg" }).type, "audio");
  assert.equal(detectPreviewType({ name: "paper.pdf", mimeType: "application/octet-stream" }).type, "pdf");
  assert.equal(detectPreviewType({ name: "README.md", mimeType: "text/plain" }).type, "markdown");
  assert.equal(detectPreviewType({ name: "notes", mimeType: "text/x-markdown" }).type, "markdown");
  assert.equal(detectPreviewType({ name: "notes", mimeType: "text/markdown; charset=utf-8" }).type, "markdown");
  assert.equal(detectPreviewType({ name: "data.csv", mimeType: "" }).type, "csv");
  assert.equal(detectPreviewType({ name: "data.tsv", mimeType: "" }).delimiter, "\t");
  assert.deepEqual(detectPreviewType({ name: "main.py", mimeType: "application/octet-stream" }),
    { type: "code", language: "python" });
  assert.deepEqual(detectPreviewType({ name: "app.tsx", mimeType: "" }),
    { type: "code", language: "typescript" });
  // HTML previews as code, never executed.
  assert.equal(detectPreviewType({ name: "page.html", mimeType: "text/html" }).type, "code");
  assert.equal(detectPreviewType({ name: "notes.txt", mimeType: "text/plain" }).type, "text");
  assert.equal(detectPreviewType({ name: "report.docx", mimeType: "" }).type, "office");
  assert.equal(detectPreviewType({ name: "sheet.xlsx", mimeType: "" }).type, "office");
  assert.equal(detectPreviewType({ name: "bundle.zip", mimeType: "" }).type, "archive");
  assert.equal(detectPreviewType({ name: "firmware.bin", mimeType: "application/octet-stream" }).type, "unknown");
  assert.equal(fileExtension("Dockerfile"), "dockerfile");
  assert.equal(detectPreviewType({ name: "Dockerfile", mimeType: "" }).type, "code");
});

test("csv preview parsing handles quotes, delimiters, bounds", () => {
  const { rows, truncated } = parseCsvPreview('a,b\n"x,y","he said ""hi"""\n1,2\n');
  assert.deepEqual(rows, [["a", "b"], ["x,y", 'he said "hi"'], ["1", "2"]]);
  assert.equal(truncated, false);
  const many = parseCsvPreview(Array.from({ length: 600 }, (_, i) => `${i}`).join("\n"));
  assert.equal(many.rows.length, 500);
  assert.equal(many.truncated, true);
  const tsv = parseCsvPreview("a\tb\n1\t2", { delimiter: "\t" });
  assert.deepEqual(tsv.rows, [["a", "b"], ["1", "2"]]);
});

test("text preview truncation keeps line bound and reports total", () => {
  const src = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
  const out = truncateTextPreview(src);
  assert.equal(out.lines.length, 4000);
  assert.equal(out.totalLines, 5000);
  assert.equal(out.truncated, true);
  assert.equal(truncateTextPreview("a\nb").truncated, false);
});

function fakeWin() {
  const listeners = new Map();
  const stack = [{ state: null, url: "https://x.test/#/chat/c1" }];
  const win = {
    location: { href: "https://x.test/#/chat/c1" },
    history: {
      get state() { return stack[stack.length - 1].state; },
      pushState(state, _t, url) { stack.push({ state, url }); },
      back() {
        if (stack.length > 1) stack.pop();
        for (const fn of listeners.get("popstate") || []) fn();
      },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    _stack: stack,
    _firePop() { for (const fn of listeners.get("popstate") || []) fn(); },
  };
  return win;
}

test("preview history: back closes preview, close button goes through history", () => {
  const win = fakeWin();
  let closed = 0;
  const ctl = createPreviewHistory({ win, onPopClose: () => { closed += 1; } });
  ctl.push();
  assert.equal(win._stack.length, 2);
  assert.equal(win._stack[1].url, "https://x.test/#/chat/c1"); // same URL: conversation untouched
  // Phone/browser back:
  win.history.back();
  assert.equal(closed, 1);
  assert.equal(ctl.active, false);

  // Visible back button: requestClose issues history.back, pop closes once.
  const ctl2 = createPreviewHistory({ win, onPopClose: () => { closed += 1; } });
  ctl2.push();
  assert.equal(ctl2.requestClose(), true);
  assert.equal(closed, 2);
  assert.equal(win._stack.length, 1);
});

test("attachmentsMeta fallback keeps history attachments visible", () => {
  const meta = [{ name: "report.pdf", mimeType: "application/pdf", size: 1234, kind: "file" }];
  const fromMeta = partitionUserAttachments([], meta);
  assert.equal(fromMeta.fileAttachments.length, 1);
  assert.equal(fromMeta.fileAttachments[0].name, "report.pdf");
  const real = [{ name: "a.txt", mimeType: "text/plain", size: 3, kind: "file", streamUrl: "/api/gemini/media/tok" }];
  const fromReal = partitionUserAttachments(real, meta);
  assert.equal(fromReal.fileAttachments.length, 1);
  assert.equal(fromReal.fileAttachments[0].name, "a.txt");
});

test("PDF preview renders via PDF.js canvas, not sandboxed iframe (Android Chrome)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/features/attachment-preview.js", import.meta.url), "utf8");
  assert.match(src, /ensurePdfjs/);
  assert.match(src, /gem-att-preview-pdf-page/);
  assert.doesNotMatch(src, /sandbox.*allow-same-origin allow-scripts/);
  const vendors = readFileSync(new URL("../src/render/render-vendors.js", import.meta.url), "utf8");
  assert.match(vendors, /pdf\.worker\.min\.mjs\?url/);
});

test("markdown preview wrapper carries gem-turn-markdown typography (del/s strike)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/features/attachment-preview.js", import.meta.url), "utf8");
  assert.match(src, /gem-att-preview-markdown gem-turn-markdown/);
  assert.match(src, /text\/x-markdown/);
});

function fakeDownloadDoc() {
  const anchors = [];
  const doc = {
    body: { appendChild() {} },
    createElement(tag) {
      const el = { tag, href: "", download: "", clicked: false, click() { this.clicked = true; }, remove() {} };
      anchors.push(el);
      return el;
    },
  };
  return { doc, anchors };
}

test("preview download: fetchBlobOverride wins even when streamUrl is set", async () => {
  const { doc, anchors } = fakeDownloadDoc();
  let overrideCalls = 0;
  const ok = await downloadPreviewAttachment({
    name: "deck.pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    streamUrl: "/api/gemini/media/signed-token",
    fetchBlobOverride: async () => { overrideCalls += 1; return new Blob(["pptx-bytes"]); },
    win: {},
    doc,
  });
  assert.equal(ok, true);
  assert.equal(overrideCalls, 1, "generated-file recovery chain must not be bypassed by streamUrl");
  assert.equal(anchors.length, 1);
  assert.match(anchors[0].href, /^blob:/);
  assert.equal(anchors[0].download, "deck.pptx");
  assert.equal(anchors[0].clicked, true);
});

test("preview download: Android bridge saves the override blob, no anchor click", async () => {
  const { doc, anchors } = fakeDownloadDoc();
  const saved = [];
  const win = { btoa: globalThis.btoa };
  win.AndroidDownloadBridge = {
    saveBase64FileAsync(requestId, filename, mimeType, base64) {
      saved.push({ filename, mimeType, base64 });
      win.__geminiAndroidDownloadResult(requestId, { ok: true, savedName: filename, bytesWritten: 5 });
      return true;
    },
  };
  let overrideCalls = 0;
  const ok = await downloadPreviewAttachment({
    name: "deck.pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    streamUrl: "/api/gemini/media/signed-token",
    fetchBlobOverride: async () => { overrideCalls += 1; return new Blob(["hello"]); },
    win,
    doc,
  });
  assert.equal(ok, true);
  assert.equal(overrideCalls, 1);
  assert.deepEqual(saved, [{
    filename: "deck.pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    base64: "aGVsbG8=",
  }]);
  assert.equal(anchors.length, 0, "Android WebView must not rely on <a download>");
});

test("preview download: GeminiAndroidBridge legacy bridge + streamUrl-only fetch", async () => {
  const { doc, anchors } = fakeDownloadDoc();
  const saved = [];
  const win = {
    btoa: globalThis.btoa,
    GeminiAndroidBridge: {
      saveBase64File(filename, mimeType, base64) { saved.push({ filename, mimeType, base64 }); return true; },
    },
  };
  let streamFetches = 0;
  const ok = await downloadPreviewAttachment({
    name: "photo.png",
    mimeType: "image/png",
    streamUrl: "/api/gemini/media/signed-token",
    fetchStreamBlob: async () => { streamFetches += 1; return new Blob(["img"]); },
    win,
    doc,
  });
  assert.equal(ok, true);
  assert.equal(streamFetches, 1);
  assert.deepEqual(saved, [{ filename: "photo.png", mimeType: "image/png", base64: "aW1n" }]);
  assert.equal(anchors.length, 0);
});
