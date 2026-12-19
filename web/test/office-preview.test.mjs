import test from "node:test";
import assert from "node:assert/strict";
import * as fflate from "fflate";
import { buildLocalFile } from "../../server/src/document-files.mjs";
import { detectPreviewType } from "../src/features/attachment-preview.js";
import {
  sniffOfficeKind, sanitizeOfficeHtml, unzipOffice, parseXlsx, parsePptx,
  parseDocxFallbackHtml, renderOfficePreview, officeFileEntry, inferOoxmlSubtype,
  PREVIEW_OFFICE_MAX_ENTRIES, OfficePreviewUnsupported,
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
  for (let i = 0; i < PREVIEW_OFFICE_MAX_ENTRIES + 50; i += 1) many[`xl/sheet${i}.xml`] = enc.encode("<x/>");
  assert.throws(() => unzipOffice(fflate, fflate.zipSync(many)), OfficePreviewUnsupported);
  assert.throws(() => unzipOffice(fflate, new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3])));
});

function pythonPptxZip() {
  const enc = new TextEncoder();
  const entries = {
    "ppt/presentation.xml": enc.encode(
      `<p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
    ),
    // Explicit </Relationship> (not self-closing) must parse.
    "ppt/_rels/presentation.xml.rels": enc.encode(
      `<Relationships><Relationship Id="rId1" Type="urn:slide" Target="slides/slide1.xml"></Relationship></Relationships>`,
    ),
    "ppt/slides/slide1.xml": enc.encode(
      `<p:sld xmlns:p="urn:p" xmlns:a="urn:a" xmlns:r="urn:r" xmlns:mc="urn:mc"><p:cSld><p:spTree>` +
      `<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody>` +
      `<a:p><a:r><a:t>Deck Title</a:t></a:r></a:p></p:txBody></p:sp>` +
      // Self-closing <a:t .../> before a populated <a:t>: must not swallow it.
      // Plus <a:br/>, <a:fld>, and b="true".
      `<p:sp><p:txBody><a:p><a:r><a:rPr b="true"/><a:t xml:space="preserve"/></a:r>` +
      `<a:r><a:t>First line</a:t></a:r><a:br/><a:fld><a:t>Second line</a:t></a:fld></a:p></p:txBody></p:sp>` +
      `<p:grpSp><p:sp><p:txBody><a:p><a:r><a:t>Grouped</a:t></a:r></a:p></p:txBody></p:sp>` +
      `<p:grpSp><p:sp><p:txBody><a:p><a:r><a:t>Nested</a:t></a:r></a:p></p:txBody></p:sp></p:grpSp></p:grpSp>` +
      `<mc:AlternateContent><mc:Choice><p:sp><p:txBody><a:p><a:r><a:t>Choice text</a:t></a:r></a:p></p:txBody></p:sp></mc:Choice>` +
      `<mc:Fallback><p:sp><p:txBody><a:p><a:r><a:t>Fallback text</a:t></a:r></a:p></p:txBody></p:sp></mc:Fallback></mc:AlternateContent>` +
      `<p:graphicFrame><a:graphic><a:graphicData><a:tbl>` +
      `<a:tr><a:tc><a:txBody><a:p><a:r><a:t>H1</a:t></a:r></a:p></a:txBody></a:tc>` +
      `<a:tc><a:txBody><a:p><a:r><a:t>H2</a:t></a:r></a:p></a:txBody></a:tc></a:tr>` +
      `</a:tbl></a:graphicData></a:graphic></p:graphicFrame>` +
      `<p:pic><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill></p:pic>` +
      `</p:spTree></p:cSld></p:sld>`,
    ),
    "ppt/slides/_rels/slide1.xml.rels": enc.encode(
      `<Relationships>` +
      `<Relationship Id="rIdImg" Type="urn:image" Target="../media/Image1.PNG"></Relationship>` +
      `<Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide7.xml"></Relationship>` +
      `</Relationships>`,
    ),
    "ppt/media/Image1.PNG": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    "ppt/notesSlides/notesSlide7.xml": enc.encode(
      `<p:notes xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><p:spTree>` +
      `<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp>` +
      `<p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Speaker note here</a:t></a:r></a:p></p:txBody></p:sp>` +
      `</p:spTree></p:cSld></p:notes>`,
    ),
  };
  // python-pptx / Google Slides decks carry far more than 200 parts.
  for (let i = 0; i < 220; i += 1) {
    entries[`ppt/slideLayouts/slideLayout${i}.xml`] = enc.encode("<p:sldLayout/>");
  }
  return fflate.zipSync(entries);
}

test("pptx python-pptx shape: self-closing a:t, grpSp, AlternateContent, br/fld, notes rels, >200 entries", () => {
  assert.equal(PREVIEW_OFFICE_MAX_ENTRIES, 600);
  const files = unzipOffice(fflate, pythonPptxZip());
  assert.ok(Object.keys(files).length > 200);
  const { slides, total } = parsePptx(files);
  assert.equal(total, 1);
  const [slide] = slides;
  const texts = slide.blocks.flatMap((b) => (b.paras || []).map((p) => p.text));
  assert.equal(slide.blocks[0].type, "title");
  assert.deepEqual(texts, ["Deck Title", "First line\nSecond line", "Grouped", "Nested", "Choice text"]);
  assert.equal(slide.blocks[1].paras[0].bold, true);
  assert.ok(!JSON.stringify(slide).includes("Fallback text"), "AlternateContent must not duplicate");
  const table = slide.blocks.find((b) => b.type === "table");
  assert.deepEqual(table.rows, [["H1", "H2"]]);
  const image = slide.blocks.find((b) => b.type === "image");
  assert.equal(image.path, "ppt/media/Image1.PNG");
  assert.ok(officeFileEntry(files, "ppt/media/image1.png"), "uppercase media resolves case-insensitively");
  assert.deepEqual(slide.notes, ["Speaker note here"]);
});

test("pptx default-namespace and custom-prefix slides parse by localName", () => {
  const enc = new TextEncoder();
  const zip = fflate.zipSync({
    "./ppt/presentation.xml": enc.encode(
      `<presentation xmlns:r="urn:r"><sldIdLst><sldId id="256" r:id="rId1"/><sldId id="257" r:id="rId2"/></sldIdLst></presentation>`,
    ),
    "ppt/_rels/presentation.xml.rels": enc.encode(
      `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="/ppt/slides/slide2.xml"/></Relationships>`,
    ),
    "ppt/slides/slide1.xml": enc.encode(
      `<sld><cSld><spTree><sp><nvSpPr><nvPr><ph type="title"/></nvPr></nvSpPr>` +
      `<txBody><p><r><t>Default NS</t></r></p></txBody></sp></spTree></cSld></sld>`,
    ),
    "/ppt/slides/slide2.xml": enc.encode(
      `<x:sld xmlns:x="urn:x" xmlns:y="urn:y"><x:cSld><x:spTree><x:sp><x:txBody>` +
      `<y:p><y:r><y:rPr b="1"/><y:t>Custom prefix</y:t></y:r></y:p></x:txBody></x:sp></x:spTree></x:cSld></x:sld>`,
    ),
  });
  const { slides } = parsePptx(unzipOffice(fflate, zip));
  assert.equal(slides[0].blocks[0].type, "title");
  assert.equal(slides[0].blocks[0].paras[0].text, "Default NS");
  assert.equal(slides[1].blocks[0].paras[0].text, "Custom prefix");
  assert.equal(slides[1].blocks[0].paras[0].bold, true);
});

test("xlsx self-closing cells and explicit Relationship closing tags", () => {
  const enc = new TextEncoder();
  const zip = fflate.zipSync({
    "xl/workbook.xml": enc.encode(`<workbook xmlns:r="urn:r"><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": enc.encode(
      `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"></Relationship></Relationships>`,
    ),
    "xl/worksheets/sheet1.xml": enc.encode(
      `<worksheet><sheetData><row><c r="A1"/><c r="B1"><v>9</v></c><c r="C1" t="inlineStr"><is><t xml:space="preserve"/><t>tail</t></is></c></row></sheetData></worksheet>`,
    ),
  });
  const { sheets } = parseXlsx(unzipOffice(fflate, zip));
  assert.deepEqual(sheets[0].rows[0], ["", "9", "tail"]);
});

function fakeOfficeDom() {
  class El {
    constructor(tag) {
      this.tagName = tag; this.children = []; this.className = "";
      this.style = {}; this._text = "";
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

test("renderOfficePreview: OOXML ZIP with legacy .ppt subtype renders slides", async () => {
  const { doc, bodyEl } = fakeOfficeDom();
  await renderOfficePreview({ subtype: "ppt", bytes: pythonPptxZip(), doc, bodyEl });
  assert.match(bodyEl.textContent, /Deck Title/);
  assert.match(bodyEl.textContent, /Speaker note here/);
});

test("renderOfficePreview: legacy subtype infers OOXML kind from main part", async () => {
  assert.equal(inferOoxmlSubtype({ "ppt/presentation.xml": new Uint8Array(1) }), "pptx");
  assert.equal(inferOoxmlSubtype({ "word/document.xml": new Uint8Array(1) }), "docx");
  assert.equal(inferOoxmlSubtype({ "xl/workbook.xml": new Uint8Array(1) }), "xlsx");
  const { doc, bodyEl } = fakeOfficeDom();
  // .xls name, xlsx bytes -> spreadsheet renders instead of throwing.
  await renderOfficePreview({ subtype: "xls", bytes: await localBytes("xlsx"), doc, bodyEl });
  assert.match(bodyEl.textContent, /名称|甲|42/);
});

test("xlsx formula evaluator: evaluates missing-<v> formulas, shared formulas, cross-sheet refs, and marks fallbacks", async () => {
  const enc = new TextEncoder();
  const zip = fflate.zipSync({
    "xl/workbook.xml": enc.encode(
      `<workbook xmlns:r="urn:r"><sheets><sheet name="Summary" r:id="rId1"/><sheet name="Data Sheet" r:id="rId2"/></sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": enc.encode(
      `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
    ),
    "xl/worksheets/sheet1.xml": enc.encode(
      `<worksheet><sheetData>` +
      `<row r="1"><c r="A1"><v>10</v></c><c r="B1"><v>20</v></c><c r="C1"><f t="shared" si="0">A1+B1</f></c><c r="D1"><f>IF(C1&gt;25,"OK","LOW")</f></c></row>` +
      `<row r="2"><c r="A2"><v>5</v></c><c r="B2"><v>15</v></c><c r="C2"><f t="shared" si="0"/></c><c r="D2"><f>IFERROR(A2/0,99)</f></c></row>` +
      `<row r="3"><c r="A3"><f>SUM(C1:C2)</f></c><c r="B3"><f>AVERAGE(A1:B2)</f></c><c r="C3"><f>'Data Sheet'!A1*2</f></c><c r="D3"><f>SUMIF(A1:A2,"&gt;6",B1:B2)</f></c></row>` +
      `<row r="4"><c r="A4"><f>B4+1</f></c><c r="B4"><f>A4+1</f></c><c r="C4"><f>UNKNOWNFUNC(1)</f></c><c r="D4"><f>COUNTIF(A1:A2,"&gt;=5")</f></c></row>` +
      `</sheetData></worksheet>`,
    ),
    "xl/worksheets/sheet2.xml": enc.encode(
      `<worksheet><sheetData><row r="1"><c r="A1"><v>21</v></c></row></sheetData></worksheet>`,
    ),
  });
  const { sheets } = parseXlsx(unzipOffice(fflate, zip));
  assert.deepEqual(sheets[0].rows[0], ["10", "20", "30", "OK"]);
  assert.deepEqual(sheets[0].rows[1], ["5", "15", "20", "99"]);
  assert.deepEqual(sheets[0].rows[2], ["50", "12.5", "42", "20"]);
  assert.equal(sheets[0].rows[3][0], "=B4+1");
  assert.equal(sheets[0].rows[3][1], "=A4+1");
  assert.equal(sheets[0].rows[3][2], "=UNKNOWNFUNC(1)");
  assert.equal(sheets[0].rows[3][3], "2");
  assert.ok(sheets[0].formulaFallbacks.has("3:0"));
  assert.ok(sheets[0].formulaFallbacks.has("3:1"));
  assert.ok(sheets[0].formulaFallbacks.has("3:2"));
  assert.ok(!sheets[0].formulaFallbacks.has("3:3"));

  const { doc, bodyEl } = fakeOfficeDom();
  await renderOfficePreview({ subtype: "xlsx", bytes: zip, doc, bodyEl });
  const collectClasses = (node, out = []) => {
    if (node.className) out.push(node.className);
    for (const ch of node.children || []) collectClasses(ch, out);
    return out;
  };
  assert.ok(collectClasses(bodyEl).includes("gem-att-preview-formula-fallback"));
});

test("parseDocxFallbackHtml extracts headings, tables, and Word textboxes", () => {
  const enc = new TextEncoder();
  const zip = fflate.zipSync({
    "word/document.xml": enc.encode(
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
      `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Report Title</w:t></w:r></w:p>` +
      `<w:p><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Textbox Note</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r></w:p>` +
      `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>ColA</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>Val1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
      `</w:body></w:document>`,
    ),
  });
  const html = sanitizeOfficeHtml(parseDocxFallbackHtml(unzipOffice(fflate, zip)));
  assert.match(html, /<h1>Report Title<\/h1>/);
  assert.match(html, /<p>Textbox Note<\/p>/);
  assert.match(html, /<th>ColA<\/th>/);
  assert.match(html, /<td>Val1<\/td>/);
});
