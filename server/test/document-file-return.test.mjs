import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testRoot = fs.mkdtempSync(path.join(__dirname, "..", ".doc-file-test-"));
process.env.DATA_DIR = path.join(testRoot, "data");
process.env.GENERATED_FILE_CACHE_DIR = path.join(testRoot, "file-cache");

const {
  synthesizeDocumentFiles,
  dropSynthesizedCodeFiles,
  isFileExecutionSource,
  isGeneratedFileDownloadUrl,
  stripFileExecutionSource,
  inferCanvasFileFormat,
  inferFormatFromText,
  normalizeFormat,
  detectFileRequest,
  buildLocalFile,
  previewTableToMarkdown,
  buildZip,
  crc32,
  htmlToMarkdown,
  markdownToSafeHtml,
} = await import("../src/document-files.mjs");
const { GeneratedFileCache, GENERATED_FILE_CACHE_TTL_MS } = await import(
  "../src/generated-file-cache.mjs"
);
const { normalizeExtractedTurn, normalizeConversationTurns, GENERATED_FILE_CHIP_SELECTOR } =
  await import("../src/turn-extractor.mjs");
const { downloadGeneratedFile, prefetchGeneratedFiles, sanitizeFileDomProbe, nativeExportFormatAliases, normalizeTurnWithGenUi, assertGeneratedFileMagic, preserveRequestedFilename } = await import(
  "../src/slot-chat-actions.mjs"
);

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

const DOC = "# Quarterly Report\n\nRevenue grew.\n\n| Item | Amount |\n| --- | --- |\n| Sales | 42 |\n| Costs | 7 |\n\n- First\n- Second\n";

describe("format inference", () => {
  it("infers every requested format from the prompt", () => {
    const cases = [
      ["Make a PDF of this", "pdf"],
      ["Create a Word document", "docx"],
      ["Export as docx please", "docx"],
      ["Build an Excel spreadsheet", "xlsx"],
      ["Give me a CSV file", "csv"],
      ["Make a PowerPoint presentation", "pptx"],
      ["给我ppt", "pptx"],
      ["make a ppt", "pptx"],
      ["Output markdown file", "md"],
      ["Save as plain text txt", "txt"],
      ["生成一个 PDF 文件", "pdf"],
      ["做成 Excel 表格", "xlsx"],
      ["导出 Word 文档", "docx"],
      ["制作幻灯片 pptx", "pptx"],
    ];
    for (const [prompt, ext] of cases) {
      assert.equal(
        inferCanvasFileFormat({ title: "Report", kind: "document" }, { prompt }),
        ext,
        prompt
      );
    }
  });

  it("defaults document canvas to PDF and preserves native extension", () => {
    assert.equal(inferCanvasFileFormat({ title: "Report", kind: "document" }), "pdf");
    assert.equal(
      inferCanvasFileFormat({ title: "budget.xlsx", kind: "document" }, { prompt: "make a pdf" }),
      "xlsx"
    );
    assert.equal(inferCanvasFileFormat({ title: "script", kind: "code", language: "python" }), "py");
    assert.equal(inferCanvasFileFormat({ title: "page", kind: "html" }), "html");
  });

  it("recognizes standalone/dotted md and Chinese md requests (not PDF fallback)", () => {
    const mdPrompts = [
      "生成一个 md 文件", "保存为 md 文档", "生成一个 md 文档", "导出为 MD",
      "给我一个md", "转成.md", "把这段文字转成 md", "写一个 md 格式的文档",
      "保存成 md 文件", "make a md file", "make a MD document",
      "create a .md file", "export as .md please", "output as .MD",
      "generate README.md", "save as notes.md", "make a .md",
    ];
    for (const prompt of mdPrompts) {
      assert.equal(inferFormatFromText(prompt), "md", prompt);
      assert.deepEqual(detectFileRequest(prompt), { requested: true, format: "md" }, prompt);
      assert.equal(
        inferCanvasFileFormat({ title: "Report", kind: "document" }, { prompt }),
        "md",
        prompt
      );
    }
    // Chinese branch also covers txt/html/json/tsv/zip.
    for (const [prompt, ext] of [
      ["转为 txt", "txt"], ["导出为 html", "html"], ["导出 json 文件", "json"],
      ["转成 tsv", "tsv"], ["导出 zip 文件", "zip"],
    ]) {
      assert.deepEqual(detectFileRequest(prompt), { requested: true, format: ext }, prompt);
    }
  });

  it("target/output format wins over source format and filename", () => {
    for (const [prompt, ext] of [
      ["convert this pdf to markdown", "md"],
      ["把 pdf 转成 markdown", "md"],
      ["make a markdown file with a pdf link", "md"],
      ["write a 500 word markdown file", "md"],
      ["convert report.pdf to markdown", "md"],
      ["read notes.txt and output as md", "md"],
      ["convert markdown to pdf", "pdf"],
      ["export to word", "docx"],
    ]) {
      assert.equal(inferFormatFromText(prompt), ext, prompt);
    }
  });

  it("cmd/amd/chmod do not infer md; bare document canvas still defaults to pdf", () => {
    for (const prompt of ["cmd", "amd", "chmod", "run the cmd command"]) {
      assert.equal(inferFormatFromText(prompt), "", prompt);
      assert.equal(detectFileRequest(prompt).requested, false, prompt);
    }
    assert.equal(
      inferCanvasFileFormat({ title: "Report", kind: "document", language: "markdown" }),
      "pdf"
    );
    assert.equal(inferCanvasFileFormat({ title: "Report", kind: "document" }), "pdf");
  });

  it("canvas title/subtitle format hints normalize to md", () => {
    assert.equal(inferCanvasFileFormat({ title: "notes.markdown", kind: "document" }), "md");
    assert.equal(inferCanvasFileFormat({ title: "my_notes.md (draft)", kind: "document" }), "md");
    assert.equal(inferCanvasFileFormat({ title: "Markdown Notes", kind: "document" }), "md");
    assert.equal(
      inferCanvasFileFormat({ title: "Report", kind: "document", subtitle: "md" }),
      "md"
    );
    // Generic title must not override an explicit prompt format.
    assert.equal(
      inferCanvasFileFormat({ title: "Project Document", kind: "document" }, { prompt: "make a md file" }),
      "md"
    );
    assert.equal(normalizeFormat("markdown"), "md");
    assert.equal(normalizeFormat(".MD"), "md");
    assert.equal(normalizeFormat("htm"), "html");
    assert.equal(normalizeFormat("yml"), "yaml");
    assert.equal(normalizeFormat("text"), "txt");
  });

  it("detects clear file requests only", () => {
    assert.equal(detectFileRequest("Generate a PDF report").requested, true);
    assert.equal(detectFileRequest("生成一个 Excel 文件").format, "xlsx");
    assert.equal(detectFileRequest("What is a PDF?").requested, false);
    assert.equal(detectFileRequest("hello").requested, false);
  });
});

describe("synthesizeDocumentFiles", () => {
  it("turns document/code canvases into files for all formats", () => {
    for (const [prompt, ext] of [
      ["make a pdf", "pdf"],
      ["make a word doc", "docx"],
      ["make an excel file", "xlsx"],
      ["make a pptx", "pptx"],
      ["export csv", "csv"],
      ["export markdown", "md"],
    ]) {
      const [entry] = synthesizeDocumentFiles(
        { canvases: [{ canvasId: "c1", title: "Report", kind: "document", content: DOC }] },
        { prompt }
      );
      assert.equal(entry.source, "canvas");
      assert.equal(entry.filename, `Report.${ext}`);
      assert.equal(entry.format, ext);
      assert.equal(entry.extractionState, "ready");
    }
    const [code] = synthesizeDocumentFiles(
      { canvases: [{ title: "main", kind: "code", language: "python", content: "print(1)" }] },
      {}
    );
    assert.equal(code.filename, "main.py");
  });

  it("skips canvases already represented by a real file; pending stays pending", () => {
    const out = synthesizeDocumentFiles(
      {
        canvases: [{ title: "Report", kind: "document", content: DOC }],
        generatedFiles: [{ filename: "Report.pdf" }],
      },
      { prompt: "make a pdf" }
    );
    assert.equal(out.length, 0);
    // Pending canvas = Gemini has not returned the file yet: no chip.
    assert.equal(synthesizeDocumentFiles(
      { canvases: [{ title: "Report", kind: "chip", content: "", pending: true }] },
      {}
    ).length, 0);
  });

  it("does not synthesize a file from a code block when a real file exists", () => {
    // Gemini returned sample_presentation.pptx plus the python-pptx
    // script as a code canvas; only the real pptx may show.
    const out = synthesizeDocumentFiles(
      {
        canvases: [
          { title: "code", kind: "code", language: "python", content: "from pptx import Presentation" },
          { title: "code", kind: "chip", content: "from pptx import Presentation" },
        ],
        generatedFiles: [{ filename: "sample_presentation.pptx", fileType: "PPTX" }],
      },
      { prompt: "给我ppt" }
    );
    assert.equal(out.length, 0);
    // Without a real file the code canvas still becomes a .py file,
    // and the prompt format never turns the script into a .ppt.
    const [code] = synthesizeDocumentFiles(
      { canvases: [{ title: "code", kind: "code", language: "python", content: "print(1)" }] },
      { prompt: "给我ppt" }
    );
    assert.equal(code.filename, "code.py");
    // Cached turns: previously synthesized code chip dropped, real
    // file and document-canvas file kept.
    const cleaned = dropSynthesizedCodeFiles([
      { filename: "sample_presentation.pptx", fileType: "PPTX" },
      { filename: "code.ppt", name: "code", source: "canvas", format: "ppt" },
      { filename: "notes.py", source: "canvas", format: "py" },
      { filename: "Report.pdf", source: "canvas", format: "pdf" },
    ]);
    assert.deepEqual(cleaned.map((f) => f.filename), ["sample_presentation.pptx", "Report.pdf"]);
  });

  it("no premature synthesized chip before a real file", () => {
    assert.equal(synthesizeDocumentFiles({canvases:[],generatedFiles:[],markdown:"Making it"},{prompt:"make a pptx"}).length,0);
  });
});

describe("code chip suppression (pptx regression)", () => {
  it("bare ppt -> pptx, explicit .ppt stays legacy ppt", () => {
    assert.equal(inferFormatFromText("给我ppt"), "pptx");
    assert.equal(inferFormatFromText("make a ppt"), "pptx");
    assert.equal(inferFormatFromText("export as .ppt"), "ppt");
    assert.equal(inferFormatFromText("save as deck.ppt"), "ppt");
    assert.equal(inferFormatFromText("转成 ppt"), "pptx");
    assert.equal(inferFormatFromText("转成 .ppt"), "ppt");
    assert.deepEqual(detectFileRequest("给我ppt"), { requested: true, format: "pptx" });
  });

  it("code canvases (kind/chip/script-title/generic label) never synthesize beside a real pptx", () => {
    for (const canvas of [
      { title: "code", kind: "code", language: "python", content: "prs.save('deck.pptx')" },
      { title: "code", kind: "chip", content: "prs.save('deck.pptx')" },
      { title: "make_ppt.py", kind: "chip", content: "prs.save('deck.pptx')" },
      { title: "Python", kind: "chip", content: "prs.save('deck.pptx')" },
      { title: "代码", kind: "chip", content: "prs.save('deck.pptx')" },
      { title: "Code execution", kind: "chip", language: "", content: "print(1)" },
    ]) {
      const out = synthesizeDocumentFiles(
        { canvases: [canvas], generatedFiles: [{ filename: "deck.pptx", fileType: "PPTX" }] },
        { prompt: "给我ppt" }
      );
      assert.equal(out.length, 0, JSON.stringify(canvas));
    }
  });

  it("document canvases (md/html/csv/json) survive beside a real pptx", () => {
    const out = synthesizeDocumentFiles(
      {
        canvases: [
          { title: "Report.md", kind: "document", content: DOC },
          { title: "summary.html", kind: "document", content: "<p>hi</p>" },
        ],
        generatedFiles: [{ filename: "deck.pptx", fileType: "PPTX" }],
      },
      { prompt: "给我ppt" }
    );
    assert.deepEqual(out.map((f) => f.filename), ["Report.md", "summary.html"]);
    assert.deepEqual(out.map((f) => f.canvasKind), ["document", "document"]);
    const cleaned = dropSynthesizedCodeFiles([
      { filename: "deck.pptx", fileType: "PPTX", fileIndex: 1 },
      { filename: "Report.md", source: "canvas", format: "md", canvasKind: "document" },
      { filename: "summary.html", source: "canvas", format: "html", canvasKind: "document" },
      { filename: "data.csv", source: "canvas", format: "csv" },
      { filename: "notes.py", source: "canvas", format: "py", canvasKind: "chip" },
      { filename: "script", source: "canvas", format: "txt", canvasKind: "code" },
      { filename: "reply.pptx", source: "local-reply", format: "pptx" },
    ]);
    assert.deepEqual(
      cleaned.map((f) => f.filename),
      ["deck.pptx", "Report.md", "summary.html", "data.csv"]
    );
    assert.equal(cleaned[0].fileIndex, 1, "real chip index is not shifted");
  });

  it("bogus click-only code chip is dropped even alone; real click-only survives", () => {
    assert.deepEqual(
      dropSynthesizedCodeFiles([
        { filename: "code", name: "code", source: "click-only", fileType: "FILE", fileIndex: 0 },
        { filename: "deck.pptx", fileType: "PPTX", fileIndex: 1 },
      ]).map((f) => f.filename),
      ["deck.pptx"]
    );
    assert.equal(
      dropSynthesizedCodeFiles([
        { filename: "code", name: "code", source: "click-only", fileType: "FILE" },
      ]).length,
      0
    );
    assert.equal(
      dropSynthesizedCodeFiles([
        { filename: "deck.pptx", source: "click-only", fileType: "PPTX" },
      ]).length,
      1
    );
  });

  it("normalizer drops code FILE, preserves canvasKind and real fileIndex without collision", () => {
    const turn = normalizeExtractedTurn(
      {
        role: "model",
        markdown: "done",
        generatedFiles: [
          { filename: "code", name: "code", source: "click-only", fileType: "FILE", fileIndex: 0 },
          { filename: "deck.pptx", name: "deck.pptx", fileType: "PPTX", fileIndex: 1 },
        ],
        canvases: [
          { canvasId: "cv-code", title: "make_ppt.py", kindHint: "chip", content: "prs.save('deck.pptx')" },
          { canvasId: "cv-doc", title: "Report.md", kindHint: "document", content: DOC },
        ],
      },
      { cid: "convPptx", turnIndex: 1, prompt: "给我ppt" }
    );
    assert.deepEqual(turn.generatedFiles.map((f) => f.filename), ["deck.pptx", "Report.md"]);
    assert.equal(turn.generatedFiles[0].fileIndex, 1);
    assert.equal(turn.generatedFiles[1].fileIndex, 2, "synthesized index must not collide");
    assert.equal(turn.generatedFiles[1].canvasKind, "document");
  });


  it("magic-byte gate and suggested-filename preservation", () => {
    assert.equal(preserveRequestedFilename("download", "deck.pptx"), "deck.pptx");
    assert.equal(preserveRequestedFilename("download.bin", "deck.pptx"), "deck.pptx");
    assert.equal(preserveRequestedFilename("download.txt", "deck.pptx"), "deck.pptx");
    assert.equal(preserveRequestedFilename("other.pptx", "deck.pptx"), "other.pptx");
    assert.throws(
      () => assertGeneratedFileMagic(Buffer.from("<html>login</html>"), { filename: "deck.pptx" }),
      (err) => err.status === 502
    );
    assert.equal(
      assertGeneratedFileMagic(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]), { filename: "deck.pptx" }),
      true
    );
    assert.throws(
      () => assertGeneratedFileMagic(Buffer.from("<html></html>"), { filename: "r.pdf" }),
      (err) => err.status === 502
    );
  });
});

describe("local rendering", () => {
  it("builds valid files for every format", async () => {
    const pdf = await buildLocalFile({
      title: "Report",
      content: DOC,
      format: "pdf",
      chromiumLauncher: { launch: async () => { throw new Error("no browser in test"); } },
    });
    assert.equal(pdf.buffer.subarray(0, 4).toString(), "%PDF");
    assert.ok(pdf.buffer.length > 200);

    for (const [format, part] of [
      ["docx", "word/document.xml"],
      ["xlsx", "xl/worksheets/sheet1.xml"],
      ["pptx", "ppt/slides/slide1.xml"],
    ]) {
      const built = await buildLocalFile({ title: "Report", content: DOC, format });
      assert.equal(built.buffer.subarray(0, 2).toString(), "PK", format);
      assert.ok(built.buffer.includes(Buffer.from(part)), `${format} contains ${part}`);
      assert.ok(built.buffer.includes(Buffer.from("[Content_Types].xml")));
    }
    const pptx = await buildLocalFile({ title: "Report", content: DOC, format: "pptx" });
    for (const part of [
      "ppt/slideMasters/slideMaster1.xml",
      "ppt/slideLayouts/slideLayout1.xml",
      "ppt/theme/theme1.xml",
      "ppt/slides/_rels/slide1.xml.rels",
    ]) {
      assert.ok(pptx.buffer.includes(Buffer.from(part)), `pptx contains ${part}`);
    }
    const docx = await buildLocalFile({ title: "Report", content: DOC, format: "docx" });
    assert.ok(docx.buffer.includes(Buffer.from("Quarterly Report")));
    const xlsx = await buildLocalFile({ title: "Report", content: DOC, format: "xlsx" });
    assert.ok(xlsx.buffer.includes(Buffer.from("Sales")));
    assert.ok(xlsx.buffer.includes(Buffer.from("<v>42</v>")));

    const csv = await buildLocalFile({ title: "Report", content: DOC, format: "csv" });
    assert.match(csv.buffer.toString(), /Item,Amount\r\nSales,42/);
    const md = await buildLocalFile({ title: "Report", content: DOC, format: "md" });
    assert.match(md.buffer.toString(), /# Quarterly Report/);
    const code = await buildLocalFile({ title: "main", content: "print(1)", format: "py" });
    assert.equal(code.buffer.toString(), "print(1)");
    const doc = await buildLocalFile({ title: "Report", content: DOC, format: "doc" });
    assert.match(doc.buffer.toString(), /urn:schemas-microsoft-com:office:word/);
    const json = await buildLocalFile({ title: "data", content: '{"a":1}', format: "json" });
    assert.deepEqual(JSON.parse(json.buffer.toString()), { a: 1 });
  });

  it("xls/xlsx fallback strips execution code, keeps table layout and genuine code", async () => {
    const leak = [
      "Creating a traditional Excel file using Python libraries",
      "```python",
      "import pkgutil",
      "mods = [m.name for m in pkgutil.iter_modules()]",
      "print(mods)",
      "```",
      "| Item | Amount | Note |",
      "| --- | --- | --- |",
      "| Sales | 42 | a\\|b |",
      "| Costs | 7 |",
    ].join("\n");
    const xls = await buildLocalFile({ title: "Budget", content: leak, format: "xls" });
    const xlsText = xls.buffer.toString();
    assert.ok(!xlsText.includes("pkgutil"), xlsText);
    assert.match(xlsText, /<tr><td>Item<\/td><td>Amount<\/td><td>Note<\/td><\/tr>/);
    assert.match(xlsText, /<tr><td>Sales<\/td><td>42<\/td><td>a\|b<\/td><\/tr>/);
    assert.match(xlsText, /<tr><td>Costs<\/td><td>7<\/td><td><\/td><\/tr>/);
    const xlsx = await buildLocalFile({ title: "Budget", content: leak, format: "xlsx" });
    assert.ok(!xlsx.buffer.includes(Buffer.from("pkgutil")));
    assert.ok(xlsx.buffer.includes(Buffer.from("Sales")));
    // Separator-less pipe table (previewTable/htmlToMarkdown shape).
    const bare = "| A | B |\n| 1 | 2 |\n| 3 |";
    const bareXls = await buildLocalFile({ title: "T", content: bare, format: "xls" });
    assert.match(bareXls.buffer.toString(), /<tr><td>A<\/td><td>B<\/td><\/tr><tr><td>1<\/td><td>2<\/td><\/tr><tr><td>3<\/td><td><\/td><\/tr>/);
    // Genuine user-requested code survives in md/docx fallback.
    const genuine = "# Code\n\n```python\ndef fib(n):\n    return n if n < 2 else fib(n-1) + fib(n-2)\n```";
    const md = await buildLocalFile({ title: "Code", content: genuine, format: "md" });
    assert.ok(md.buffer.toString().includes("def fib"));
    const docx = await buildLocalFile({ title: "Code", content: genuine, format: "docx" });
    assert.ok(docx.buffer.includes(Buffer.from("fib")));
  });

  it("previewTable with merged-title header keeps all columns in xlsx fallback", async () => {
    // Dashboard sheet: first row is a merged title (1 cell), data rows wide.
    const md = previewTableToMarkdown({
      headers: ["Budget dashboard"],
      rows: [
        ["Category", "Budget", "Actual"],
        ["Rent", "3000", "3000"],
        ["Food", "1500", "1200"],
      ],
    });
    assert.match(md, /\| Budget dashboard \|  \|  \|/);
    assert.match(md, /\| Category \| Budget \| Actual \|/);
    const xlsx = await buildLocalFile({ title: "Budget", content: md, format: "xlsx" });
    for (const cell of ["Category", "Budget", "Actual", "Rent", "Food"]) {
      assert.ok(xlsx.buffer.includes(Buffer.from(cell)), cell);
    }
    // Multi-column cells land in B/C columns, not stacked in column A.
    assert.ok(xlsx.buffer.includes(Buffer.from('r="B3"')));
    assert.ok(xlsx.buffer.includes(Buffer.from('r="C4"')));
    const xls = await buildLocalFile({ title: "Budget", content: md, format: "xls" });
    assert.match(xls.buffer.toString(), /<tr><td>Category<\/td><td>Budget<\/td><td>Actual<\/td><\/tr>/);
  });

  it("zip writer produces a readable stored archive", () => {
    const zip = buildZip([{ name: "a.txt", data: "hello" }]);
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.equal(crc32(Buffer.from("hello")), 0x3610a686);
    assert.ok(zip.includes(Buffer.from("a.txt")));
  });
});

describe("30-day generated-file cache", () => {
  it("default TTL is 30 days and expiry is fixed at first cache; access/re-put never resets it", () => {
    assert.equal(GENERATED_FILE_CACHE_TTL_MS, 30 * 24 * 60 * 60 * 1000);
    let now = 1_000_000;
    const cache = new GeneratedFileCache({ dir: path.join(testRoot, "c1"), nowFn: () => now });
    const id = { ownerUserId: "alice", slotId: "s1", cid: "conv1", turnIndex: 1, fileIndex: 0, filename: "r.pdf", format: "pdf", source: "canvas" };
    const first = cache.put(id, { buffer: Buffer.from("v1"), filename: "r.pdf", mimeType: "application/pdf" });
    assert.equal(first.expiresAt, now + GENERATED_FILE_CACHE_TTL_MS);
    now += 12 * 60 * 60 * 1000;
    const hit = cache.get(id);
    assert.equal(hit.buffer.toString(), "v1");
    assert.equal(hit.expiresAt, first.expiresAt, "access must not reset countdown");
    const reput = cache.put(id, { buffer: Buffer.from("v2"), filename: "r.pdf" });
    assert.equal(reput.buffer.toString(), "v1");
    assert.equal(reput.expiresAt, first.expiresAt, "re-put must not reset countdown");
  });

  it("after expiry bytes+meta are deleted and ensure re-fetches for another day", async () => {
    let now = 5_000_000;
    const dir = path.join(testRoot, "c2");
    const cache = new GeneratedFileCache({ dir, nowFn: () => now });
    const id = { ownerUserId: "alice", slotId: "s1", cid: "conv2", filename: "r.pdf" };
    let fetches = 0;
    const fetcher = async () => ({ buffer: Buffer.from(`fetch-${++fetches}`), filename: "r.pdf", mimeType: "application/pdf" });
    const a = await cache.ensure(id, fetcher);
    assert.equal(a.buffer.toString(), "fetch-1");
    const b = await cache.ensure(id, fetcher);
    assert.equal(b.cached, true);
    assert.equal(fetches, 1);
    now += GENERATED_FILE_CACHE_TTL_MS + 1;
    assert.equal(cache.get(id), null, "expired entry is gone");
    assert.equal(fs.readdirSync(dir).length, 0, "bytes+meta deleted");
    const c = await cache.ensure(id, fetcher);
    assert.equal(c.buffer.toString(), "fetch-2", "re-entry after expiry re-fetches");
    assert.equal(c.expiresAt, now + GENERATED_FILE_CACHE_TTL_MS);
  });

  it("cross-account access is denied and conversation purge removes entries", () => {
    const cache = new GeneratedFileCache({ dir: path.join(testRoot, "c3") });
    const alice = { ownerUserId: "alice", slotId: "s1", cid: "conv3", filename: "r.pdf" };
    cache.put(alice, { buffer: Buffer.from("secret"), filename: "r.pdf" });
    assert.equal(cache.get({ ...alice, ownerUserId: "bob" }), null);
    assert.equal(cache.get({ ...alice, cid: "other" }), null);
    assert.equal(cache.purgeConversation({ cid: "conv3" }), 1);
    assert.equal(cache.get(alice), null);
  });

  it("sweep deletes only expired entries", () => {
    let now = 9_000_000;
    const cache = new GeneratedFileCache({ dir: path.join(testRoot, "c4"), nowFn: () => now });
    cache.put({ ownerUserId: "a", cid: "old", filename: "a.pdf" }, { buffer: Buffer.from("x"), filename: "a.pdf" });
    now += GENERATED_FILE_CACHE_TTL_MS + 1;
    cache.put({ ownerUserId: "a", cid: "new", filename: "b.pdf" }, { buffer: Buffer.from("y"), filename: "b.pdf" });
    assert.equal(cache.sweepExpired(), 1);
    assert.ok(cache.get({ ownerUserId: "a", cid: "new", filename: "b.pdf" }));
  });
});

describe("normalizer synthesis (live + history)", () => {
  it("canvas document becomes a downloadable file chip, canvas UI data kept server-side", () => {
    const turn = normalizeExtractedTurn(
      {
        role: "model",
        markdown: "Your document is ready.",
        canvases: [{ canvasId: "cv1", title: "Report", kindHint: "document", language: "markdown", content: DOC }],
        generatedFiles: [],
      },
      { cid: "conv9", turnIndex: 1, prompt: "Create a Word document" }
    );
    assert.equal(turn.generatedFiles.length, 1);
    const file = turn.generatedFiles[0];
    assert.equal(file.filename, "Report.docx");
    assert.equal(file.source, "canvas");
    assert.equal(file.extractionState, "ready");
    assert.match(file.downloadUrl, /source=canvas&canvasId=cv1&format=docx/);
    assert.equal(file.canvasContent, undefined, "content must not leak to client DTO");
  });

  it("history path infers format from the preceding user prompt", () => {
    const turns = normalizeConversationTurns(
      [
        { role: "user", markdown: "Make an Excel spreadsheet of sales" },
        {
          role: "model",
          markdown: "Done",
          canvases: [{ title: "Sales", kindHint: "document", content: DOC }],
        },
      ],
      { cid: "conv10" }
    );
    assert.equal(turns[1].generatedFiles[0].filename, "Sales.xlsx");
  });

  it("no synthesized chip in history when nothing produced", () => {
    const turns=normalizeConversationTurns([{role:"user",markdown:"Generate a PDF report"},{role:"model",markdown:"Working"}],{cid:"conv11"});
    assert.equal(turns[1].generatedFiles.length,0);
  });
});

describe("download branch + auto-prefetch + cache integration", () => {
  function fakeRuntime(cache) {
    return {
      slotId: "slot-doc-test",
      page: null,
      context: { pages: () => [] },
      ensureReady: async () => true,
      enqueue: (fn) => fn(),
      generatedFileCache: cache,
    };
  }
  async function collect(runtime, args) {
    const chunks = [];
    let meta = {};
    const result = await downloadGeneratedFile(runtime, {
      ...args,
      onStreamReady: async ({ stream, filename, mimeType }) => {
        meta = { filename, mimeType };
        for await (const c of stream) chunks.push(c);
      },
    });
    return { result, meta, buffer: Buffer.concat(chunks) };
  }

  it("non-office canvas caches with isolation; office canvas never synthesizes locally", async () => {
    let now = 20_000_000;
    const cache = new GeneratedFileCache({ dir: path.join(testRoot, "c5"), nowFn: () => now });
    const runtime = fakeRuntime(cache);
    const pdfArgs = {
      userId: "alice",
      cid: "convDl1",
      turnIndex: 1,
      fileIndex: 0,
      filename: "Report.pdf",
      source: "canvas",
      canvasId: "cv1",
      format: "pdf",
      title: "Report",
      canvasContent: DOC,
      _useCache: true,
    };
    const first = await collect(runtime, pdfArgs);
    assert.equal(first.buffer.subarray(0, 4).toString("latin1"), "%PDF");
    assert.equal(first.result.cached, false);
    now += 60_000;
    const second = await collect(runtime, { ...pdfArgs, canvasContent: "" });
    assert.equal(second.result.cached, true, "second access hits 1-day cache");
    assert.deepEqual(second.buffer, first.buffer);
    // Cross-account: bob cannot read alice's cached file (and has no content).
    await assert.rejects(
      collect(runtime, { ...pdfArgs, userId: "bob", canvasContent: "" }),
      (err) => err.status === 404 && err.retryMode === "fetch"
    );
    // After expiry, re-access re-fetches and re-caches.
    now += GENERATED_FILE_CACHE_TTL_MS;
    const third = await collect(runtime, pdfArgs);
    assert.equal(third.result.cached, false);
    assert.equal(third.buffer.subarray(0, 4).toString("latin1"), "%PDF");

    // Office canvas without upstream native/Docs export must fail cleanly (502, retryMode: fetch),
    // never synthesize a fake docx from markdown.
    await assert.rejects(
      collect(runtime, {
        userId: "alice",
        cid: "convDl1",
        turnIndex: 1,
        fileIndex: 1,
        filename: "Report.docx",
        source: "canvas",
        canvasId: "cv1",
        format: "docx",
        title: "Report",
        canvasContent: DOC,
        _useCache: true,
      }),
      (err) => err.status === 502 && err.retryMode === "fetch"
    );
  });

  it("local-reply fallback downloads are rejected cleanly with retryMode fetch", async () => {
    const cache = new GeneratedFileCache({ dir: path.join(testRoot, "c6") });
    const runtime = fakeRuntime(cache);
    await assert.rejects(
      collect(runtime, {
        userId: "alice",
        cid: "convDl2",
        turnIndex: 1,
        filename: "reply.csv",
        source: "local-reply",
        format: "csv",
        title: "Reply",
        canvasContent: DOC,
        _useCache: true,
      }),
      (err) => err.status === 404 && err.retryMode === "fetch"
    );
  });

  it("prefetch auto-fetches ready files once; re-entry does not refetch", async () => {
    const cache = new GeneratedFileCache({ dir: path.join(testRoot, "c7") });
    const runtime = fakeRuntime(cache);
    const turns = [
      {
        turnIndex: 1,
        role: "model",
        markdown: "done",
        canvases: [{ canvasId: "cv9", title: "Report", kind: "document", content: DOC }],
        generatedFiles: [
          {
            fileId: "gf1",
            fileIndex: 0,
            filename: "Report.pdf",
            name: "Report",
            source: "canvas",
            canvasId: "cv9",
            format: "pdf",
            extractionState: "ready",
          },
        ],
      },
    ];
    const first = await prefetchGeneratedFiles(runtime, { userId: "alice", cid: "convPrefetch", turns });
    assert.equal(first.fetched, 1);
    const second = await prefetchGeneratedFiles(runtime, { userId: "alice", cid: "convPrefetch", turns });
    assert.equal(second.fetched, 0);
    assert.equal(second.skipped, 1);
  });
});

describe("DOM probe sanitization", () => {
  it("probe output contains no URLs, emails, or long raw text", () => {
    const probe = sanitizeFileDomProbe({
      turnTags: { "immersive-entry-chip": 1, "evil tag with spaces and ?query=secret": 2 },
      testIds: ["generated-file-chip", "https://example.com/x?token=abc"],
      buttons: [{ kind: "download", hasExt: true, ext: "pdf" }, { kind: "weird", ext: "a@b.com" }],
      anchors: [{ host: "docs.google.com", firstSegment: "document", hasDownload: false }],
      panelOpen: true,
      panelSizeBucket: "large",
      shadowHosts: 3,
    });
    const serialized = JSON.stringify(probe);
    assert.ok(!serialized.includes("?"), serialized);
    assert.ok(!serialized.includes("@"), serialized);
    assert.ok(!serialized.includes("token"), serialized);
    for (const value of serialized.match(/"([^"]*)"/g) || []) {
      assert.ok(value.length <= 44, value);
    }
    assert.equal(probe.turnTags["immersive-entry-chip"], 1);
  });

  it("shared selector covers extractor chip kinds", () => {
    for (const sel of ["generated-file", "file-download-chip", "[data-test-id*='download-file']", "a[download]"]) {
      assert.ok(GENERATED_FILE_CHIP_SELECTOR.includes(sel), sel);
    }
  });
});

// DOM extraction tests need a real Chromium; skip gracefully on local
// Playwright/browser mismatch (CI provides a matching browser).
describe("browser extraction: shadow DOM, click-only, artifact, panel scope", () => {
  let browser = null;
  let page = null;
  before(async () => {
    try {
      const { chromium } = await import("playwright");
      browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
      page = await browser.newPage();
    } catch {
      browser = null;
    }
  });
  after(async () => {
    await browser?.close().catch(() => {});
  });

  async function extract(html) {
    const { BROWSER_TURN_EXTRACTOR_SCRIPT } = await import("../src/turn-extractor.mjs");
    await page.setContent(`<model-response>${html}</model-response>`);
    return page.evaluate((script) => {
      const extractor = eval(script);
      return extractor.extractModelTurnElement(document.querySelector("model-response"));
    }, BROWSER_TURN_EXTRACTOR_SCRIPT);
  }

  it("finds a generated-file inside shadow DOM", async (t) => {
    if (!page) return t.skip("no chromium");
    const turn = await extract(`
      <div class="markdown"><p>done</p></div>
      <div id="host"></div>
      <script>
        const root = document.getElementById("host").attachShadow({ mode: "open" });
        root.innerHTML = '<generated-file><span class="file-name-lr">shadow.pdf</span><button aria-label="Download shadow.pdf"></button></generated-file>';
      </script>`);
    assert.ok(
      turn.generatedFiles.some((f) => f.filename === "shadow.pdf"),
      JSON.stringify(turn.generatedFiles)
    );
    assert.ok(turn.generatedFileStats.shadowHosts >= 1);
  });

  it("click-only cards carry chipLocator ordinal", async (t) => {
    if (!page) return t.skip("no chromium");
    const turn = await extract(`
      <div class="markdown"><p>done</p></div>
      <div class="card"><span>first.pdf</span><button aria-label="Download"></button></div>
      <div class="card"><span>second.xlsx</span><button aria-label="Download"></button></div>`);
    const clickOnly = turn.generatedFiles.filter((f) => f.chipLocator?.kind === "clickOnly");
    assert.equal(clickOnly.length, 2, JSON.stringify(turn.generatedFiles));
    assert.deepEqual(clickOnly.map((f) => f.chipLocator.ordinal), [0, 1]);
    assert.equal(turn.generatedFileStats.clickOnlyCards, 2);
  });

  it("code-block Download button + real pptx extracts only the pptx (no code FILE)", async (t) => {
    if (!page) return t.skip("no chromium");
    const turn = await extract(`
      <div class="markdown"><p>done</p></div>
      <code-block>
        <div class="header"><span>python</span><button aria-label="Download code"></button></div>
        <pre><code>from pptx import Presentation
prs = Presentation()
prs.save("deck.pptx")</code></pre>
      </code-block>
      <generated-file>
        <span class="file-name-lr">deck.pptx</span>
        <button aria-label="Download deck.pptx"></button>
      </generated-file>`);
    assert.deepEqual(
      turn.generatedFiles.map((f) => f.filename),
      ["deck.pptx"],
      JSON.stringify(turn.generatedFiles)
    );
    assert.equal(turn.generatedFileStats.clickOnlyCards, 0);
  });

  it("nested file chip inside generated-file extracts once", async (t) => {
    if (!page) return t.skip("no chromium");
    const turn = await extract(`
      <div class="markdown"><p>done</p></div>
      <generated-file>
        <div data-test-id="file-chip">
          <span class="file-name-lr">nested.pdf</span>
          <button aria-label="Download nested.pdf"></button>
        </div>
      </generated-file>
      <generated-file>
        <file-preview-chip>
          <span class="file-name-lr">second.pdf</span>
          <button aria-label="Download second.pdf"></button>
        </file-preview-chip>
      </generated-file>`);
    assert.deepEqual(
      turn.generatedFiles.map((f) => f.filename),
      ["nested.pdf", "second.pdf"],
      JSON.stringify(turn.generatedFiles)
    );
  });

  it("downloadGeneratedFile: icon name, code-block first, shadow ligature button, generic suggested name", async (t) => {
    if (!page) return t.skip("no chromium");
    // Fresh page: setContent <script> only executes on a page's first
    // setContent, and earlier extraction tests already used the shared one.
    const dlPage = await browser.newPage();
    await dlPage.setContent(`
      <model-response>
        <code-block>
          <button aria-label="Download code"></button>
          <pre><code>prs.save("deck.pptx")</code></pre>
        </code-block>
        <generated-file>
          <span class="file-name-lr"><mat-icon>description</mat-icon>deck.pptx</span>
          <div class="chip-lr clickable" id="preview-chip">preview</div>
          <div id="dl-host"></div>
        </generated-file>
        <generated-file>
          <span class="file-name-lr">other.pptx</span>
          <button aria-label="Download other.pptx" id="other-btn"></button>
        </generated-file>
      </model-response>
      <script>
        window.__previewOpened = false;
        document.getElementById("preview-chip").addEventListener("click", () => { window.__previewOpened = true; });
        const root = document.getElementById("dl-host").attachShadow({ mode: "open" });
        root.innerHTML = "<button id='dl-btn'><mat-icon>download</mat-icon></button>";
        root.getElementById("dl-btn").addEventListener("click", () => {
          const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 9, 9]);
          const a = document.createElement("a");
          a.href = URL.createObjectURL(new Blob([bytes]));
          a.download = "download";
          document.body.appendChild(a);
          a.click();
          a.remove();
        });
        document.getElementById("other-btn").addEventListener("click", () => {
          const a = document.createElement("a");
          a.href = URL.createObjectURL(new Blob([new Uint8Array([1, 2, 3])]));
          a.download = "other.pptx";
          document.body.appendChild(a);
          a.click();
          a.remove();
        });
      </script>`);
    const runtime = {
      slotId: "slot-pptx-dl",
      page: dlPage,
      context: { pages: () => [dlPage] },
      ensureReady: async () => true,
      enqueue: (fn) => fn(),
      getProxyUrl: () => "",
      getGoogleCookieHeader: async () => "",
    };
    const chunks = [];
    let meta = {};
    const result = await downloadGeneratedFile(runtime, {
      userId: "alice",
      cid: "convPptxDl",
      turnIndex: 0,
      fileIndex: 1,
      filename: "deck.pptx",
      _bypassCache: true,
      onStreamReady: async ({ stream, filename, mimeType }) => {
        meta = { filename, mimeType };
        for await (const c of stream) chunks.push(c);
      },
    });
    assert.equal(result.filename, "deck.pptx");
    assert.equal(meta.filename, "deck.pptx");
    assert.match(meta.mimeType, /presentationml\.presentation/);
    assert.equal(Buffer.concat(chunks).subarray(0, 2).toString(), "PK");
    assert.equal(await dlPage.evaluate(() => window.__previewOpened), false);
    await dlPage.close().catch(() => {});
  });

  it("corrupt HTML for .pptx is rejected 502 and not cached", async () => {
    const { Readable } = await import("node:stream");
    const cache = new GeneratedFileCache({ dir: path.join(testRoot, "c-pptx-poison") });
    const fakePage = {
      url: () => "https://gemini.google.com/app/convPoison",
      isClosed: () => false,
      waitForSelector: async () => {},
      evaluate: async (fn, arg) => {
        if (arg && typeof arg === "object" && "fName" in arg) {
          return {
            ok: true,
            fallbackName: "deck.pptx",
            directUrl: "https://contribution.usercontent.google.com/download/deck.pptx",
          };
        }
        return undefined;
      },
      locator: () => { throw new Error("direct href path must not click"); },
      waitForEvent: async () => { throw new Error("direct href path must not wait"); },
    };
    const runtime = {
      slotId: "slot-poison",
      page: fakePage,
      context: { pages: () => [fakePage] },
      ensureReady: async () => true,
      enqueue: (fn) => fn(),
      generatedFileCache: cache,
      getProxyUrl: () => "",
      getGoogleCookieHeader: async () => "",
    };
    await assert.rejects(
      downloadGeneratedFile(runtime, {
        userId: "alice",
        cid: "convPoison",
        turnIndex: 1,
        fileIndex: 0,
        filename: "deck.pptx",
        format: "pptx",
        _useCache: true,
        onStreamReady: async () => { throw new Error("must not stream poisoned file"); },
        _streamRequest: async () => ({
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          stream: Readable.from([Buffer.from("<html>login</html>")]),
          abort: () => {},
        }),
      }),
      (err) => err.status === 502
    );
    assert.equal(
      cache.get({
        ownerUserId: "alice", slotId: "slot-poison", cid: "convPoison",
        turnIndex: 1, fileIndex: 0, filename: "deck.pptx", format: "pptx",
      }),
      null,
      "poisoned entry must not be cached"
    );
  });

  it("artifact card with .pdf becomes a file", async (t) => {
    if (!page) return t.skip("no chromium");
    const turn = await extract(`
      <div class="markdown"><p>done</p></div>
      <remy-output-artifact-card>
        <a href="https://docs.google.com/document/d/abc123/export?format=pdf">
          <span class="artifact-title">report.pdf</span>
        </a>
      </remy-output-artifact-card>`);
    assert.ok(
      turn.generatedFiles.some((f) => f.filename === "report.pdf" && f.source === "artifact"),
      JSON.stringify(turn.generatedFiles)
    );
  });

  it("side panel is scoped to the matching canvas title", async (t) => {
    if (!page) return t.skip("no chromium");
    const { BROWSER_TURN_EXTRACTOR_SCRIPT } = await import("../src/turn-extractor.mjs");
    await page.setContent(`
      <model-response>
        <div class="markdown"><p>done</p></div>
        <immersive-entry-chip>
          <inline-preview><div class="inline-preview-container">
            <div class="title-container"><span class="title">My Report</span></div>
          </div></inline-preview>
        </immersive-entry-chip>
      </model-response>
      <immersive-panel>
        <div class="title-container"><span class="title">Other Doc</span></div>
        <immersive-editor><div class="ProseMirror"><p>WRONG DOCUMENT CONTENT HERE</p></div></immersive-editor>
      </immersive-panel>
      <immersive-panel>
        <div class="title-container"><span class="title">My Report</span></div>
        <immersive-editor><div class="ProseMirror"><p>RIGHT DOCUMENT CONTENT HERE</p></div></immersive-editor>
      </immersive-panel>`);
    const turn = await page.evaluate((script) => {
      const extractor = eval(script);
      return extractor.extractModelTurnElement(document.querySelector("model-response"));
    }, BROWSER_TURN_EXTRACTOR_SCRIPT);
    const canvas = turn.canvases.find((c) => c.title === "My Report");
    assert.ok(canvas, JSON.stringify(turn.canvases));
    assert.match(canvas.content, /RIGHT DOCUMENT/);
    assert.doesNotMatch(canvas.content, /WRONG/);
  });

  it("spinning canvas chip counts as pending file", async (t) => {
    if (!page) return t.skip("no chromium");
    const turn = await extract(`
      <div class="markdown"><p>working</p></div>
      <immersive-entry-chip>
        <gem-processing-card>
          <span class="card-title">Report</span>
          <mat-progress-spinner></mat-progress-spinner>
        </gem-processing-card>
      </immersive-entry-chip>`);
    assert.ok(turn.pendingMedia.file >= 1, JSON.stringify(turn.pendingMedia));
    assert.ok(turn.canvases.some((c) => c.pending));
  });
});

describe("strikethrough conversion + native export aliases + re-sync format", () => {
  it("htmlToMarkdown preserves del/s/strike/line-through as ~~...~~", () => {
    const md = htmlToMarkdown(
      "<!DOCTYPE html><html><body><p>a <del> old </del> b <s>gone</s> " +
        '<strike>out</strike> <span style="text-decoration: line-through">styled</span></p>' +
        "<ul><li><del> item </del> x</li></ul></body></html>"
    );
    assert.match(md, /~~old~~/);
    assert.match(md, /~~gone~~/);
    assert.match(md, /~~out~~/);
    assert.match(md, /~~styled~~/);
    assert.match(md, /- ~~item~~/);
  });

  it("markdownToSafeHtml renders ~~a~b~~ and keeps `~~keep~~` in code", () => {
    const html = markdownToSafeHtml("~~a~b~~ and `~~keep~~` and ~~x~~");
    assert.match(html, /<del>a~b<\/del>/);
    assert.match(html, /<code>~~keep~~<\/code>/);
    assert.match(html, /<del>x<\/del>/);
    assert.match(html, /del,s\{text-decoration:line-through\}/);
  });

  it("buildDocx emits <w:strike/> runs; buildLocalFile normalizes markdown format", async () => {
    const docx = await buildLocalFile({
      title: "Report",
      content: "Hello ~~old~~ new and `~~keep~~` code.\n",
      format: "docx",
    });
    const xml = docx.buffer.toString();
    assert.ok(xml.includes("<w:strike/>"), "docx strike run");
    assert.ok(xml.includes("~~keep~~"), "code span stays literal");
    const md = await buildLocalFile({ title: "notes", content: "# Hi\n", format: "markdown" });
    assert.equal(md.filename, "notes.md");
    assert.equal(md.format, "md");
  });

  it("native export aliases cover md<->Markdown and txt<->plain text", () => {
    assert.deepEqual(nativeExportFormatAliases("md"), ["md", "markdown"]);
    assert.deepEqual(nativeExportFormatAliases("markdown"), ["md", "markdown"]);
    assert.ok(nativeExportFormatAliases("txt").includes("plain text"));
    assert.ok(nativeExportFormatAliases("docx").includes("word"));
  });

  it("re-normalization without prompt recovers preceding user prompt (md survives)", async () => {
    const nodes = [
      { tagName: "USER-QUERY", textContent: "生成一个 md 文件", getAttribute: () => null },
      { tagName: "MODEL-RESPONSE", textContent: "done", getAttribute: () => null },
    ];
    const prevDocument = globalThis.document;
    globalThis.document = { querySelectorAll: () => nodes };
    try {
      const page = { isClosed: () => false, evaluate: async (fn, arg) => fn(arg) };
      const turn = await normalizeTurnWithGenUi(
        page,
        {
          role: "model",
          markdown: "done",
          canvases: [{ canvasId: "cv-md", title: "Report", kindHint: "document", language: "markdown", content: DOC }],
          generatedFiles: [],
        },
        { runtime: { slotId: "slot-md" }, userId: "alice", cid: "convMd", turnIndex: 1, resolveFrames: false }
      );
      assert.equal(turn.generatedFiles[0].filename, "Report.md");
      assert.equal(turn.generatedFiles[0].format, "md");
    } finally {
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    }
  });
});

describe("HTML canvas documents", () => {
  const HTML = '<!DOCTYPE html><html lang="zh-CN" data-bard-pagination-done="1"><head><script data-bard-client-injected="true">evil()</script></head><body><h1>刘备生平传略</h1><p>Formatted body text</p><table><tr><th>Item</th><th>Amount</th></tr><tr><td>Sales</td><td>42</td></tr></table></body></html>';
  it("renders formatted PDF, not raw HTML source", async () => {
    const pdf = await buildLocalFile({ title: "刘备", content: HTML, format: "pdf" });
    assert.equal(pdf.buffer.subarray(0, 4).toString(), "%PDF");
    assert.ok(!pdf.buffer.includes(Buffer.from("DOCTYPE")));
    assert.ok(!pdf.buffer.includes(Buffer.from("data-bard")));
    assert.ok(!pdf.buffer.includes(Buffer.from("evil")));
  });
  it("converts HTML for other formats without scripts", async () => {
    for (const format of ["docx", "xlsx", "pptx", "csv", "md", "html"]) {
      const built = await buildLocalFile({ title: "刘备", content: HTML, format });
      assert.ok(!built.buffer.includes(Buffer.from("data-bard")), format);
      assert.ok(!built.buffer.includes(Buffer.from("evil")), format);
    }
    const md = await buildLocalFile({ title: "x", content: HTML, format: "md" });
    assert.match(md.buffer.toString(), /# 刘备生平传略/);
    assert.match(md.buffer.toString(), /Formatted body text/);
  });
});

describe("file execution source leak", () => {
  const code = "from docx import Document\ndoc = Document()\ndoc.save('sample_document-v2.docx')";
  const md = "Here is your file.\n\n```python\n" + code + "\n```";
  it("strips python-docx source when real docx chip exists", () => {
    const out = stripFileExecutionSource(md, [{ filename: "sample_document-v2.docx", source: "dom" }]);
    assert.ok(!out.includes("from docx"));
    assert.ok(out.includes("Here is your file."));
  });
  it("strips execution code even before chip exists (streaming)", () => {
    assert.ok(!stripFileExecutionSource(md, []).includes("from docx"));
    assert.ok(!stripFileExecutionSource("AnalyzingPythonCode\n"+code, []).includes("from docx"));
  });
  it("normalizeExtractedTurn heals cached leaked turn", () => {
    const turn = normalizeExtractedTurn({
      role: "model", markdown: md,
      generatedFiles: [{ filename: "sample_document-v2.docx", format: "docx", source: "dom", fileIndex: 0 }],
    }, { turnIndex: 1 });
    assert.ok(!turn.markdown.includes("from docx"));
    assert.equal(turn.generatedFiles.length, 1);
  });
});

describe("extensionless docx chip", () => {
  it("heals filename extension from DOCX badge for preview/download", () => {
    const turn = normalizeExtractedTurn({
      role: "model", markdown: "file",
      generatedFiles: [{ name: "sample_document-v2", filename: "sample_document-v2", fileType: "DOCX", source: "dom", fileIndex: 0 }],
    }, { turnIndex: 1, cid: "abc123" });
    assert.equal(turn.generatedFiles[0].filename, "sample_document-v2.docx");
    assert.ok(turn.generatedFiles[0].downloadUrl.includes("sample_document-v2.docx"));
  });
});

describe("upstream Office binary validation, 3-way capture & zero reply-text fallback", () => {
  const PK_BYTES = (tag) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(tag)]);
  const OLE2_BYTES = (tag) => Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.from(tag)]);
  const RTF_BYTES = Buffer.from("{\\rtf1\\ansi Real upstream RTF document}");
  const OFFICE_XML_BYTES = Buffer.from(
    '<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"></Workbook>'
  );
  const HTML_SIGNIN = Buffer.from("<!DOCTYPE html><html><body>Sign in to Google</body></html>");
  const HTML_ERR = Buffer.from("<html><head><title>403 Forbidden</title></head><body>Denied</body></html>");

  it("assertGeneratedFileMagic enforces PK for docx/xlsx/pptx and OLE2/ZIP/RTF/Office-XML (no HTML) for doc/xls/ppt", () => {
    for (const fmt of ["docx", "xlsx", "pptx"]) {
      assert.equal(assertGeneratedFileMagic(PK_BYTES(fmt), { filename: `file.${fmt}`, format: fmt }), true);
      for (const bad of [HTML_SIGNIN, HTML_ERR, OLE2_BYTES(fmt), Buffer.from("plain reply text")]) {
        assert.throws(
          () => assertGeneratedFileMagic(bad, { filename: `file.${fmt}`, format: fmt }),
          (err) => err.status === 502 && err.retryMode === "fetch",
          `${fmt} must reject non-PK bytes`
        );
      }
    }
    for (const fmt of ["doc", "xls", "ppt"]) {
      assert.equal(assertGeneratedFileMagic(OLE2_BYTES(fmt), { filename: `file.${fmt}`, format: fmt }), true);
      assert.equal(assertGeneratedFileMagic(PK_BYTES(fmt), { filename: `file.${fmt}`, format: fmt }), true);
      assert.equal(assertGeneratedFileMagic(RTF_BYTES, { filename: `file.${fmt}`, format: fmt }), true);
      assert.equal(assertGeneratedFileMagic(OFFICE_XML_BYTES, { filename: `file.${fmt}`, format: fmt }), true);
      for (const bad of [HTML_SIGNIN, HTML_ERR, Buffer.from("plain reply text"), Buffer.from('{"error":"denied"}')]) {
        assert.throws(
          () => assertGeneratedFileMagic(bad, { filename: `file.${fmt}`, format: fmt }),
          (err) => err.status === 502 && err.retryMode === "fetch",
          `${fmt} must reject HTML/text`
        );
      }
    }
  });

  it("all 6 Office formats serve exact upstream bytes and fail cleanly (502/410, retryMode: fetch) with zero reply-text fallback", async () => {
    const { Readable } = await import("node:stream");
    const cache = new GeneratedFileCache({ dir: path.join(testRoot, "c-office-6fmt") });
    const cases = [
      { fmt: "docx", bytes: PK_BYTES("upstream-docx-exact-payload-1") },
      { fmt: "xlsx", bytes: PK_BYTES("upstream-xlsx-exact-payload-2") },
      { fmt: "pptx", bytes: PK_BYTES("upstream-pptx-exact-payload-3") },
      { fmt: "doc", bytes: OLE2_BYTES("upstream-doc-exact-payload-4") },
      { fmt: "xls", bytes: OLE2_BYTES("upstream-xls-exact-payload-5") },
      { fmt: "ppt", bytes: OLE2_BYTES("upstream-ppt-exact-payload-6") },
    ];
    for (const { fmt, bytes } of cases) {
      const filename = `exact_v1.2.${fmt}`;
      const fakePage = {
        url: () => `https://gemini.google.com/app/convExact_${fmt}`,
        isClosed: () => false,
        waitForSelector: async () => {},
        evaluate: async (_fn, arg) => {
          if (arg && typeof arg === "object" && "fName" in arg) {
            return {
              ok: true,
              fallbackName: filename,
              directUrl: `https://contribution.usercontent.google.com/download/${filename}`,
            };
          }
          return undefined;
        },
        locator: () => { throw new Error("direct href path must not click"); },
        waitForEvent: async () => { throw new Error("direct href path must not wait"); },
      };
      const runtime = {
        slotId: `slot-exact-${fmt}`,
        page: fakePage,
        context: { pages: () => [fakePage] },
        ensureReady: async () => true,
        enqueue: (fn) => fn(),
        generatedFileCache: cache,
        getProxyUrl: () => "",
        getGoogleCookieHeader: async () => "",
      };
      // 1. Valid upstream bytes -> exact byte-for-byte delivery & cached
      const chunks = [];
      const res = await downloadGeneratedFile(runtime, {
        userId: "alice",
        cid: `convExact_${fmt}`,
        turnIndex: 1,
        fileIndex: 0,
        filename,
        format: fmt,
        canvasContent: "# Fake reply text that must NEVER be served",
        _useCache: true,
        _streamRequest: async () => ({
          status: 200,
          headers: { "content-type": "application/octet-stream" },
          stream: Readable.from([bytes]),
          abort: () => {},
        }),
        onStreamReady: async ({ stream }) => {
          for await (const c of stream) chunks.push(c);
        },
      });
      assert.equal(res.ok, true, fmt);
      assert.deepEqual(Buffer.concat(chunks), bytes, `${fmt} must return exact upstream bytes`);

      // 2. Corrupt HTML from upstream -> 502 with retryMode: "fetch", NOT cached, zero reply-text fallback
      await assert.rejects(
        downloadGeneratedFile(runtime, {
          userId: "alice",
          cid: `convBadHtml_${fmt}`,
          turnIndex: 1,
          fileIndex: 0,
          filename,
          format: fmt,
          canvasContent: "# Fake reply text that must NEVER be served",
          _useCache: true,
          _streamRequest: async () => ({
            status: 200,
            headers: { "content-type": "application/octet-stream" },
            stream: Readable.from([HTML_SIGNIN]),
            abort: () => {},
          }),
          onStreamReady: async () => { throw new Error("must not stream HTML"); },
        }),
        (err) => err.status === 502 && err.retryMode === "fetch",
        `${fmt} HTML must fail 502 fetch`
      );
      assert.equal(
        cache.get({
          ownerUserId: "alice",
          slotId: `slot-exact-${fmt}`,
          cid: `convBadHtml_${fmt}`,
          turnIndex: 1,
          fileIndex: 0,
          filename,
          format: fmt,
        }),
        null
      );

      // 3. Upstream 403/expired link -> 410 MEDIA_TOKEN_EXPIRED with retryMode: "fetch"
      await assert.rejects(
        downloadGeneratedFile(runtime, {
          userId: "alice",
          cid: `convExpired_${fmt}`,
          turnIndex: 1,
          fileIndex: 0,
          filename,
          format: fmt,
          canvasContent: "# Fake reply text that must NEVER be served",
          _useCache: true,
          _streamRequest: async () => ({
            status: 403,
            headers: {},
            stream: Readable.from([]),
            abort: () => {},
          }),
          onStreamReady: async () => { throw new Error("must not stream expired"); },
        }),
        (err) => err.status === 410 && err.code === "MEDIA_TOKEN_EXPIRED" && err.retryMode === "fetch",
        `${fmt} expired URL must fail 410 fetch`
      );
    }
  });

  it("consumes download.createReadStream() directly without secondary streamDirectHttpsUrl GET", async () => {
    const { Readable } = await import("node:stream");
    const exactBytes = PK_BYTES("one-time-usercontent-direct-stream");
    let deleted = false;
    let streamRequests = 0;
    const fakeDownload = {
      url: () => "https://contribution.usercontent.google.com/download/one-time-token-xyz",
      suggestedFilename: () => "quarterly_v1.2.docx",
      createReadStream: async () => Readable.from([exactBytes]),
      delete: async () => { deleted = true; },
      failure: async () => null,
    };
    const fakePage = {
      url: () => "https://gemini.google.com/app/convDirectStream",
      isClosed: () => false,
      context: () => ({ on: () => {}, off: () => {} }),
      on: () => {},
      off: () => {},
      waitForSelector: async () => {},
      keyboard: { press: async () => {} },
      evaluate: async (_fn, arg) => {
        if (arg && typeof arg === "object" && "fName" in arg) {
          return { ok: true, fallbackName: "quarterly_v1.2.docx", directUrl: "", candidateCount: 1, hasExplicit: true };
        }
        return false;
      },
      locator: () => ({
        first: () => ({
          hover: async () => {},
          click: async () => {},
        }),
      }),
      waitForEvent: async (ev) => (ev === "download" ? fakeDownload : null),
    };
    const runtime = {
      slotId: "slot-direct-stream",
      page: fakePage,
      context: { pages: () => [fakePage] },
      ensureReady: async () => true,
      enqueue: (fn) => fn(),
      getProxyUrl: () => "",
      getGoogleCookieHeader: async () => "",
    };
    const chunks = [];
    const res = await downloadGeneratedFile(runtime, {
      userId: "alice",
      cid: "convDirectStream",
      turnIndex: 1,
      fileIndex: 0,
      filename: "quarterly_v1.2.docx",
      format: "docx",
      _bypassCache: true,
      _streamRequest: async () => {
        streamRequests += 1;
        throw new Error("must not issue secondary GET when download.createReadStream() succeeds");
      },
      onStreamReady: async ({ stream }) => {
        for await (const c of stream) chunks.push(c);
      },
    });
    assert.equal(res.ok, true);
    assert.equal(streamRequests, 0, "secondary streamDirectHttpsUrl GET must not run");
    assert.equal(deleted, true, "temp download cleaned up");
    assert.deepEqual(Buffer.concat(chunks), exactBytes);
  });

  it("3-way capture (response + in-page Blob hook + two-step Export menu + dotted filename)", async (t) => {
    let browser = null;
    try {
      const { chromium } = await import("playwright");
      browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    } catch {
      return t.skip("no chromium");
    }
    try {
      const mkRuntime = (p) => ({
        slotId: "slot-3way",
        page: p,
        context: p.context(),
        ensureReady: async () => true,
        enqueue: (fn) => fn(),
        getProxyUrl: () => "",
        getGoogleCookieHeader: async () => "",
      });

      // (a) page.on("response") capture + dotted filename stemOf matching (report_v1.2 vs report_v1.2.xlsx)
      {
        const context = await browser.newContext();
        const xlsxBytes = PK_BYTES("response-captured-xlsx-v1.2");
        await context.route("https://contribution.usercontent.google.com/**", async (route) => {
          await route.fulfill({
            status: 200,
            headers: {
              "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              "content-disposition": 'attachment; filename="report_v1.2.xlsx"',
            },
            body: xlsxBytes,
          });
        });
        const p = await context.newPage();
        await p.setContent(`
          <model-response>
            <generated-file>
              <span class="file-name-lr">report_v1.2</span><span>XLSX</span>
              <div class="download-icon-button">
                <button id="real-btn" aria-label="Download report_v1.2.xlsx">Download</button>
              </div>
            </generated-file>
          </model-response>
          <script>
            document.getElementById("real-btn").addEventListener("click", () => {
              fetch("https://contribution.usercontent.google.com/download/report_v1.2.xlsx");
            });
          </script>`);
        const chunks = [];
        let meta = {};
        await downloadGeneratedFile(mkRuntime(p), {
          userId: "alice",
          cid: "convRespCap",
          turnIndex: 0,
          fileIndex: 0,
          filename: "report_v1.2.xlsx",
          format: "xlsx",
          _bypassCache: true,
          onStreamReady: async ({ stream, filename, mimeType }) => {
            meta = { filename, mimeType };
            for await (const c of stream) chunks.push(c);
          },
        });
        assert.equal(meta.filename, "report_v1.2.xlsx");
        assert.deepEqual(Buffer.concat(chunks), xlsxBytes);
        await context.close().catch(() => {});
      }

      // (b) In-page URL.createObjectURL + <a download href="blob:..."> hook when Chromium download does not fire
      {
        const p = await browser.newPage();
        const docxBytes = PK_BYTES("blob-hook-captured-docx-bytes");
        await p.setContent(`
          <model-response>
            <generated-file>
              <span class="file-name-lr">memo.docx</span>
              <button id="blob-btn" aria-label="Download memo.docx">Download</button>
            </generated-file>
          </model-response>
          <script>
            document.getElementById("blob-btn").addEventListener("click", () => {
              const raw = new Uint8Array(${JSON.stringify(Array.from(docxBytes))});
              const blob = new Blob([raw], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = "memo.docx";
              // Prevent Chromium's native download event so the in-page Blob hook must capture it.
              a.addEventListener("click", (e) => e.preventDefault());
              document.body.appendChild(a);
              a.click();
              URL.revokeObjectURL(url);
              a.remove();
            });
          </script>`);
        const chunks = [];
        let meta = {};
        await downloadGeneratedFile(mkRuntime(p), {
          userId: "alice",
          cid: "convBlobHook",
          turnIndex: 0,
          fileIndex: 0,
          filename: "memo.docx",
          format: "docx",
          _bypassCache: true,
          onStreamReady: async ({ stream, filename, mimeType }) => {
            meta = { filename, mimeType };
            for await (const c of stream) chunks.push(c);
          },
        });
        assert.equal(meta.filename, "memo.docx");
        assert.deepEqual(Buffer.concat(chunks), docxBytes);
        await p.close().catch(() => {});
      }

      // (c) Two-step Export menu -> format item click before Escape
      {
        const p = await browser.newPage();
        const pptxBytes = PK_BYTES("two-step-export-menu-pptx");
        await p.setContent(`
          <model-response>
            <generated-file>
              <span class="file-name-lr">slides.pptx</span>
              <div class="chip-lr clickable" id="chip-open">slides.pptx</div>
            </generated-file>
          </model-response>
          <script>
            document.getElementById("chip-open").addEventListener("click", () => {
              if (document.querySelector("immersive-panel")) return;
              const panel = document.createElement("immersive-panel");
              panel.innerHTML = '<button id="export-trigger" aria-label="Export">Export</button>';
              document.body.appendChild(panel);
              document.getElementById("export-trigger").addEventListener("click", () => {
                if (document.querySelector("[role='menu']")) return;
                const menu = document.createElement("div");
                menu.setAttribute("role", "menu");
                menu.innerHTML = '<button role="menuitem" id="fmt-pptx">Download as PowerPoint (.pptx)</button>';
                document.body.appendChild(menu);
                document.getElementById("fmt-pptx").addEventListener("click", () => {
                  const raw = new Uint8Array(${JSON.stringify(Array.from(pptxBytes))});
                  const a = document.createElement("a");
                  a.href = URL.createObjectURL(new Blob([raw]));
                  a.download = "slides.pptx";
                  document.body.appendChild(a);
                  a.click();
                  a.remove();
                });
              });
            });
          </script>`);
        const chunks = [];
        let meta = {};
        await downloadGeneratedFile(mkRuntime(p), {
          userId: "alice",
          cid: "convTwoStep",
          turnIndex: 0,
          fileIndex: 0,
          filename: "slides.pptx",
          format: "pptx",
          _bypassCache: true,
          onStreamReady: async ({ stream, filename, mimeType }) => {
            meta = { filename, mimeType };
            for await (const c of stream) chunks.push(c);
          },
        });
        assert.equal(meta.filename, "slides.pptx");
        assert.deepEqual(Buffer.concat(chunks), pptxBytes);
        await p.close().catch(() => {});
      }
    } finally {
      await browser.close().catch(() => {});
    }
  });

  it("source guard: zero fallbackContent wiring in workspace-routes/slot-chat-actions and cache is upstream-v8", () => {
    const routesSrc = fs.readFileSync(new URL("../src/workspace-routes.mjs", import.meta.url), "utf8");
    const actionsSrc = fs.readFileSync(new URL("../src/slot-chat-actions.mjs", import.meta.url), "utf8");
    const cacheSrc = fs.readFileSync(new URL("../src/generated-file-cache.mjs", import.meta.url), "utf8");
    assert.ok(!routesSrc.includes("fallbackContent"), "workspace-routes must not wire fallbackContent");
    assert.ok(!actionsSrc.includes("fallbackContent"), "slot-chat-actions must not wire fallbackContent");
    assert.ok(!actionsSrc.includes("office fetch deadline"), "15s office fetch deadline race must be removed");
    assert.ok(cacheSrc.includes('"upstream-v8"'), "cache key prefix must be upstream-v8");
  });

  it("strips unfenced execution blocks, /mnt/data/, libreoffice, toggle chrome, and matches rd-gg download URLs", () => {
    assert.equal(isFileExecutionSource("from docx.shared import Pt\nprint('hi')"), true);
    assert.equal(isFileExecutionSource("out = '/mnt/data/report.xlsx'"), true);
    assert.equal(
      isFileExecutionSource("import subprocess\nsubprocess.run(['soffice', '--headless', '--convert-to', 'pdf', 'a.docx'])"),
      true
    );
    assert.equal(
      isFileExecutionSource("File saved to report.docx"),
      true
    );
    assert.equal(
      isGeneratedFileDownloadUrl("https://lh3.googleusercontent.com/rd-gg/abc123"),
      true
    );

    const unfenced = "Intro.\n\nfrom openpyxl.styles import Font\nimport openpyxl\nwb = openpyxl.Workbook()\nwb.save('a.xlsx')\n\nDone.";
    assert.equal(stripFileExecutionSource(unfenced, []), "Intro.\n\nDone.");

    const withChrome = "Result:\n\nShow code\n```python\nfrom docx import Document\nDocument().save('x.docx')\n```\nHide code\n\nEnjoy.";
    assert.equal(stripFileExecutionSource(withChrome, []), "Result:\n\nEnjoy.");

    const unclosedWithFile = "Working...\n```python\nimport os\n";
    assert.equal(
      stripFileExecutionSource(unclosedWithFile, [{ filename: "a.docx", format: "docx" }]),
      "Working..."
    );
  });
});
