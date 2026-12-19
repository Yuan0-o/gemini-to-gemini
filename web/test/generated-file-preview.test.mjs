import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as fflate from "fflate";
import { detectPreviewType } from "../src/features/attachment-preview.js";
import { renderOfficePreview, OfficePreviewUnsupported } from "../src/features/office-preview.js";
import {
  applyTurnSseDelta,
  assertOfficeBlobMagic,
  createCachedBlobFetcher,
  fetchGeneratedFileBlob,
} from "../src/render/turn-renderer.js";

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
  assert.equal(next.generatedFiles.length, 1); // local-reply chip dropped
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

test("cached blob fetcher: rejection clears cache so retry succeeds", async () => {
  let calls = 0;
  const fetchBlob = createCachedBlobFetcher(async () => {
    calls += 1;
    if (calls === 1) throw new Error("transient 410");
    return new Blob(["deck"]);
  });
  await assert.rejects(fetchBlob(), /transient 410/);
  const blob = await fetchBlob();
  assert.equal(await blob.text(), "deck");
  assert.equal(calls, 2, "retry after rejection must re-fetch, not replay the failure");
  // Success stays cached/shared.
  assert.equal(await fetchBlob(), blob);
  assert.equal(calls, 2);
});

test("cached blob fetcher: concurrent calls share one fetch", async () => {
  let calls = 0;
  const fetchBlob = createCachedBlobFetcher(async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return new Blob(["x"]);
  });
  const [a, b] = await Promise.all([fetchBlob(), fetchBlob()]);
  assert.equal(a, b);
  assert.equal(calls, 1);
});

function fakeDom() {
  class El {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.className = "";
      this.style = {};
      this._text = "";
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
    setAttribute() {}
    appendChild(c) { this.children.push(c); return c; }
    append(...cs) { this.children.push(...cs); }
    replaceChildren(...cs) { this.children = [...cs]; this._text = ""; }
    querySelector() { return null; }
    addEventListener() {}
  }
  return { doc: { createElement: (t) => new El(t) }, bodyEl: new El("div") };
}

test("assertOfficeBlobMagic & fetchGeneratedFileBlob serve exact upstream bytes for all 6 Office formats and reject HTML/502/410 with retryMode fetch", async () => {
  const enc = new TextEncoder();
  const pk = (tag) => new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...enc.encode(tag)]);
  const ole2 = (tag) => new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...enc.encode(tag)]);
  const rtf = enc.encode("{\\rtf1\\ansi upstream rtf}");
  const officeXml = enc.encode(
    '<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"></Workbook>'
  );
  const htmlLogin = enc.encode("<!DOCTYPE html><html><body>Sign in</body></html>");

  const validCases = [
    { fmt: "docx", bytes: pk("exact-docx") },
    { fmt: "xlsx", bytes: pk("exact-xlsx") },
    { fmt: "pptx", bytes: pk("exact-pptx") },
    { fmt: "doc", bytes: ole2("exact-doc") },
    { fmt: "xls", bytes: ole2("exact-xls") },
    { fmt: "ppt", bytes: ole2("exact-ppt") },
  ];
  for (const { fmt, bytes } of validCases) {
    const file = {
      filename: `report.${fmt}`,
      format: fmt,
      downloadUrl: `/api/gemini/conversations/c1/generated-file?filename=report.${fmt}&format=${fmt}`,
    };
    const blob = await fetchGeneratedFileBlob(file, {
      cid: "c1",
      fetchImpl: async () => new Response(bytes, { status: 200 }),
    });
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes, `${fmt} exact upstream bytes`);

    // HTML sign-in page must be rejected with retryMode: "fetch"
    await assert.rejects(
      fetchGeneratedFileBlob(file, {
        cid: "c1",
        fetchImpl: async () => new Response(htmlLogin, { status: 200 }),
      }),
      (err) => err.retryMode === "fetch",
      `${fmt} must reject HTML`
    );

    // Upstream 502 and 410 must surface retryMode: "fetch" cleanly
    for (const status of [502, 410]) {
      await assert.rejects(
        fetchGeneratedFileBlob(file, {
          cid: "c1",
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                ok: false,
                code: status === 410 ? "MEDIA_TOKEN_EXPIRED" : "UPSTREAM_BUSY",
                retryMode: "fetch",
                error: "Upstream file download failed",
              }),
              { status, headers: { "Content-Type": "application/json" } }
            ),
        }),
        (err) => err.status === status && err.retryMode === "fetch",
        `${fmt} HTTP ${status} must propagate retryMode: fetch`
      );
    }
  }
  // Legacy doc/xls/ppt also accept valid RTF and Office-XML
  for (const fmt of ["doc", "xls", "ppt"]) {
    await assertOfficeBlobMagic(new Blob([rtf]), { filename: `a.${fmt}`, format: fmt });
    await assertOfficeBlobMagic(new Blob([officeXml]), { filename: `a.${fmt}`, format: fmt });
  }
});

test("renderOfficePreview removes HTML masquerade for all Office subtypes and previews real upstream OOXML", async () => {
  const enc = new TextEncoder();
  const htmlBytes = enc.encode("<!DOCTYPE html><html><body><p>Sign in page</p></body></html>");
  for (const subtype of ["docx", "xlsx", "pptx", "doc", "xls", "ppt"]) {
    const { doc, bodyEl } = fakeDom();
    await assert.rejects(
      renderOfficePreview({ subtype, bytes: htmlBytes, doc, bodyEl }),
      OfficePreviewUnsupported,
      `${subtype} must never render HTML masquerade`
    );
  }
  // Real upstream OOXML xlsx renders cleanly
  const xlsxZip = fflate.zipSync({
    "xl/workbook.xml": enc.encode(`<workbook xmlns:r="urn:r"><sheets><sheet name="Q4" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": enc.encode(`<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`),
    "xl/worksheets/sheet1.xml": enc.encode(`<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>Revenue</t></is></c><c r="B1"><v>999</v></c></row></sheetData></worksheet>`),
  });
  const { doc, bodyEl } = fakeDom();
  await renderOfficePreview({ subtype: "xlsx", bytes: xlsxZip, doc, bodyEl });
  assert.match(bodyEl.textContent, /Revenue/);
  assert.match(bodyEl.textContent, /999/);

  // Legacy OLE2 doc/xls/ppt cleanly reports unsupported preview (still downloadable as real bytes)
  const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  for (const subtype of ["doc", "xls", "ppt"]) {
    const dom = fakeDom();
    await assert.rejects(
      renderOfficePreview({ subtype, bytes: ole2, doc: dom.doc, bodyEl: dom.bodyEl }),
      OfficePreviewUnsupported
    );
  }
});

test("turn-renderer shares memoized blob fetcher between preview and download with inline Retry download", () => {
  const renderer = fs.readFileSync(new URL("../src/render/turn-renderer.js", import.meta.url), "utf8");
  assert.match(renderer, /const sharedFetchBlob = createCachedBlobFetcher\(/);
  assert.match(renderer, /const blob = await sharedFetchBlob\(\);/);
  assert.match(renderer, /fetchBlob: \(\) => sharedFetchBlob\(\)/);
  assert.match(renderer, /retryBtn\.textContent = "Retry download"/);
});
