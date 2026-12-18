import test from "node:test";
import assert from "node:assert/strict";
import * as fflate from "fflate";
import { buildLocalFile } from "../../server/src/document-files.mjs";
import { detectPreviewType } from "../src/features/attachment-preview.js";
import {
  sniffOfficeKind, sanitizeOfficeHtml, unzipOffice, parseXlsx, parsePptx,
  OfficePreviewUnsupported,
} from "../src/features/office-preview.js";

const CONTENT = "# 汉武帝报告\n\n这是正文内容，包含中文。\n\n| 名称 | 数值 |\n|---|---|\n| 甲 | 42 |\n| 乙 | 7 |\n\n- 第一项\n- 第二项\n";

async function localBytes(format) {
  const { buffer } = await buildLocalFile({ title: "Report", content: CONTENT, format });
  return new Uint8Array(buffer);
}

test("office subtype detection", () => {
  assert.deepEqual(detectPreviewType({ name: "r.docx" }), { type: "office", subtype: "docx" });
  assert.deepEqual(detectPreviewType({ name: "r.xlsx" }), { type: "office", subtype: "xlsx" });
  assert.deepEqual(detectPreviewType({ name: "r.pptx" }), { type: "office", subtype: "pptx" });
  assert.deepEqual(detectPreviewType({ name: "r.doc" }), { type: "office", subtype: "doc" });
  assert.deepEqual(detectPreviewType({ name: "r.odt" }), { type: "office", subtype: "other" });
  assert.deepEqual(detectPreviewType({ name: "r.rtf" }), { type: "office", subtype: "other" });
  assert.equal(detectPreviewType({ name: "x", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }).subtype, "xlsx");
  assert.equal(detectPreviewType({ name: "x", mimeType: "application/msword" }).subtype, "doc");
});

test("sniff magic bytes", async () => {
  assert.equal(sniffOfficeKind(await localBytes("docx")), "zip");
  assert.equal(sniffOfficeKind(await localBytes("doc")), "html");
  assert.equal(sniffOfficeKind(await localBytes("xls")), "html");
  assert.equal(sniffOfficeKind(await localBytes("ppt")), "html");
  assert.equal(sniffOfficeKind(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0])), "ole2");
  assert.equal(sniffOfficeKind(new Uint8Array([1, 2, 3])), "unknown");
});

test("docx local file converts via mammoth with CJK + table", async () => {
  const mammoth = (await import("mammoth")).default;
  const bytes = await localBytes("docx");
  const { value } = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) });
  assert.match(value, /汉武帝报告/);
  assert.match(value, /<table/);
  assert.match(sanitizeOfficeHtml(value), /甲/);
});

test("xlsx local file parses sheets/rows/CJK", async () => {
  const files = unzipOffice(fflate, await localBytes("xlsx"));
  const { sheets } = parseXlsx(files);
  assert.ok(sheets.length >= 1);
  const flat = sheets.flatMap((s) => s.rows.flat()).join(" ");
  assert.match(flat, /名称|甲|42/);
});

test("xlsx sharedStrings, sparse refs, multi-sheet, deflated", () => {
  const enc = new TextEncoder();
  const zip = fflate.zipSync({
    "xl/workbook.xml": enc.encode(`<workbook xmlns:r="x"><sheets><sheet name="First" r:id="rId1"/><sheet name="Second" r:id="rId2"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": enc.encode(`<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`),
    "xl/sharedStrings.xml": enc.encode(`<sst><si><t>你好</t></si><si><t>world</t></si></sst>`),
    "xl/worksheets/sheet1.xml": enc.encode(`<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="B2"><v>3.5</v></c><c r="C2" t="inlineStr"><is><t>内联</t></is></c></row></sheetData></worksheet>`),
    "xl/worksheets/sheet2.xml": enc.encode(`<worksheet><sheetData><row><c r="A1" t="b"><v>1</v></c></row></sheetData></worksheet>`),
  }, { level: 9 });
  const { sheets } = parseXlsx(unzipOffice(fflate, zip));
  assert.deepEqual(sheets.map((s) => s.name), ["First", "Second"]);
  assert.deepEqual(sheets[0].rows[0], ["你好", "", "world"]);
  assert.deepEqual(sheets[0].rows[1], ["", "3.5", "内联"]);
  assert.deepEqual(sheets[1].rows[0], ["TRUE"]);
});

test("xlsx row cap truncates", () => {
  const enc = new TextEncoder();
  const rows = Array.from({ length: 600 }, (_, i) => `<row><c r="A${i + 1}"><v>${i}</v></c></row>`).join("");
  const zip = fflate.zipSync({
    "xl/workbook.xml": enc.encode(`<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": enc.encode(`<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`),
    "xl/worksheets/sheet1.xml": enc.encode(`<worksheet><sheetData>${rows}</sheetData></worksheet>`),
  });
  const { sheets, truncated } = parseXlsx(unzipOffice(fflate, zip));
  assert.equal(sheets[0].rows.length, 500);
  assert.equal(truncated, true);
});

test("pptx local file parses slides with title/text", async () => {
  const files = unzipOffice(fflate, await localBytes("pptx"));
  const { slides, total } = parsePptx(files);
  assert.ok(total >= 1);
  const text = JSON.stringify(slides);
  assert.match(text, /汉武帝|正文|第一项/);
});

test("pptx slide order from presentation rels + table", () => {
  const enc = new TextEncoder();
  const slide = (title) => enc.encode(`<p:sld><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`);
  const zip = fflate.zipSync({
    "ppt/presentation.xml": enc.encode(`<p:presentation><p:sldIdLst><p:sldId r:id="rId2"/><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>`),
    "ppt/_rels/presentation.xml.rels": enc.encode(`<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>`),
    "ppt/slides/slide1.xml": slide("One"),
    "ppt/slides/slide2.xml": slide("Two"),
  });
  const { slides } = parsePptx(unzipOffice(fflate, zip));
  assert.equal(slides[0].blocks[0].paras[0].text, "Two");
  assert.equal(slides[1].blocks[0].paras[0].text, "One");
});

test("sanitizer strips script/handlers/remote img/javascript links, keeps blob img", () => {
  const dirty = `<p onclick="x()">hi<script>alert(1)</script></p><img src="https://evil.test/a.png" onerror="x()"><img src="blob:https://x/1" alt="ok"><a href="javascript:alert(1)">bad</a><a href="https://example.com">good</a><style>p{}</style><iframe src="https://x"></iframe>`;
  const clean = sanitizeOfficeHtml(dirty);
  assert.doesNotMatch(clean, /script|onclick|onerror|evil\.test|javascript:|<style|<iframe/);
  assert.match(clean, /blob:https:\/\/x\/1/);
  assert.match(clean, /https:\/\/example\.com/);
  assert.match(clean, /rel="noopener noreferrer"/);
});

test("zip bomb / too many entries rejected; corrupt zip throws", () => {
  const enc = new TextEncoder();
  const big = new Uint8Array(2 * 1024 * 1024); // zeros: huge ratio
  const bomb = fflate.zipSync({ "xl/workbook.xml": big }, { level: 9 });
  assert.throws(() => unzipOffice(fflate, bomb), OfficePreviewUnsupported);
  const many = {};
  for (let i = 0; i < 250; i += 1) many[`xl/sheet${i}.xml`] = enc.encode("<x/>");
  assert.throws(() => unzipOffice(fflate, fflate.zipSync(many)), OfficePreviewUnsupported);
  assert.throws(() => unzipOffice(fflate, new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3])));
});
