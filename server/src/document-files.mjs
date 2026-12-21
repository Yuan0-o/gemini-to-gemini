/**
 * Document-file synthesis + local rendering.
 *
 * Gemini frequently answers a "make me a PDF/Word/Excel/…" request with a
 * Canvas document instead of a <generated-file> chip. The mirror hides the
 * Canvas UI, so those documents used to vanish. This module turns every
 * document/code canvas into a downloadable generated-file entry (format
 * inferred from the user prompt, then canvas title/type, default PDF for
 * documents, native extension preserved when known) and renders valid
 * local files for every supported format when Gemini's own export is
 * unavailable. No new dependencies: OOXML (docx/xlsx/pptx) is written as a
 * stored-method ZIP with hand-built parts; PDF prefers headless Chromium
 * (Playwright, already a server dependency) with a minimal valid PDF
 * fallback so a download never hard-fails.
 */

export const DOCUMENT_FORMAT_MIME = Object.freeze({
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  text: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  json: "application/json; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  yaml: "application/yaml; charset=utf-8",
  yml: "application/yaml; charset=utf-8",
  rtf: "application/rtf",
  zip: "application/zip",
});

export const CODE_LANGUAGE_EXT = Object.freeze({
  javascript: "js", js: "js", typescript: "ts", ts: "ts", python: "py", py: "py",
  java: "java", kotlin: "kt", scala: "scala", groovy: "groovy", c: "c", cpp: "cpp",
  "c++": "cpp", csharp: "cs", "c#": "cs", go: "go", rust: "rs", swift: "swift",
  dart: "dart", ruby: "rb", php: "php", perl: "pl", lua: "lua", r: "r",
  html: "html", css: "css", scss: "scss", json: "json", yaml: "yaml", toml: "toml",
  sql: "sql", shell: "sh", bash: "sh", sh: "sh", powershell: "ps1", tex: "tex",
  latex: "tex", svg: "svg", xml: "xml", markdown: "md", md: "md", csv: "csv",
  text: "txt", plaintext: "txt",
});

const KNOWN_EXTS = new Set([
  ...Object.keys(DOCUMENT_FORMAT_MIME),
  ...Object.values(CODE_LANGUAGE_EXT),
  "png", "jpg", "jpeg", "gif", "webp", "svg", "mp3", "mp4", "wav", "ogg",
  "epub", "odt", "ods", "odp", "key", "numbers", "pages",
]);

export function extensionOf(name = "") {
  const base = String(name || "").trim().toLowerCase().split(/[\\/]/).pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  const ext = base.slice(dot + 1);
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : "";
}

const FORMAT_ALIASES = Object.freeze({
  markdown: "md",
  text: "txt",
  htm: "html",
  yml: "yaml",
});

/** Canonical format/extension: markdown -> md, text -> txt, htm -> html, yml -> yaml. */
export function normalizeFormat(format = "") {
  const ext = String(format || "").trim().toLowerCase().replace(/^\./, "");
  return FORMAT_ALIASES[ext] || ext;
}

export function mimeForFormat(format = "") {
  return DOCUMENT_FORMAT_MIME[normalizeFormat(format)] || "application/octet-stream";
}

// Chip badges are product names as often as extensions: "WORD" /
// "DOCX DOCUMENT" / "MICROSOFT WORD" mean docx, but a bare "DOC" badge
// is the legacy .doc format (same split for EXCEL->xlsx vs XLS->xls
// and POWERPOINT->pptx vs PPT->ppt).
const FILE_BADGE_ALIASES = Object.freeze({
  word: "docx", microsoftword: "docx", msword: "docx", worddocument: "docx",
  docxdocument: "docx", docx: "docx", doc: "doc",
  excel: "xlsx", microsoftexcel: "xlsx", msexcel: "xlsx",
  excelspreadsheet: "xlsx", spreadsheet: "xlsx", xlsx: "xlsx", xls: "xls",
  powerpoint: "pptx", microsoftpowerpoint: "pptx", mspowerpoint: "pptx",
  presentation: "pptx", pptx: "pptx", ppt: "ppt",
  pdf: "pdf", csv: "csv", tsv: "tsv", markdown: "md", md: "md",
  text: "txt", plaintext: "txt", txt: "txt", html: "html", htm: "html",
  json: "json", xml: "xml", yaml: "yaml", yml: "yaml", rtf: "rtf",
  zip: "zip", epub: "epub", odt: "odt", ods: "ods", odp: "odp",
});
const MIME_TO_FORMAT = Object.freeze({
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.ms-powerpoint": "ppt",
  "text/csv": "csv", "text/tab-separated-values": "tsv",
  "text/markdown": "md", "text/plain": "txt", "text/html": "html",
  "application/json": "json", "application/xml": "xml",
  "application/rtf": "rtf", "application/zip": "zip",
});

/** Canonical format for a chip badge / format / mime value, or "". */
export function normalizeFileFormatBadge(value = "") {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  const mime = raw.split(";")[0].trim();
  if (MIME_TO_FORMAT[mime]) return MIME_TO_FORMAT[mime];
  const compact = raw.replace(/[^a-z0-9]/g, "");
  if (FILE_BADGE_ALIASES[compact]) return FILE_BADGE_ALIASES[compact];
  const tokens = raw.split(/[^a-z0-9]+/).filter(Boolean);
  // An explicit extension token ("DOCX DOCUMENT", "XLS FILE") wins over
  // a product-name token in the same badge.
  for (const token of tokens) {
    if (KNOWN_EXTS.has(token) && token !== "file") return normalizeFormat(token);
  }
  for (const token of tokens) {
    if (FILE_BADGE_ALIASES[token]) return FILE_BADGE_ALIASES[token];
  }
  if (/^[a-z0-9]{2,10}$/.test(compact) && KNOWN_EXTS.has(compact)) {
    return normalizeFormat(compact);
  }
  return "";
}

const GENERIC_MIMES = new Set([
  "", "application/octet-stream", "binary/octet-stream",
  "application/x-download", "application/force-download",
]);

/**
 * Heal one generated-file entry's metadata: extensionless chip names
 * gain the badge extension ("sample_document-v2" + DOCX, and
 * "report_v1.2" + DOCX -> "report_v1.2.docx" because ".2" is not a
 * known extension), generic MIME upgrades to the format MIME, and the
 * downloadUrl filename/format query params are patched to match.
 * Shared by live extraction, cache sanitize/rehydrate, and migrated
 * timeline turns so every path serves the same canonical file.
 */
export function healGeneratedFileMetadata(file, { cid = "", turnIndex = null, fileIndex = null, prompt = "" } = {}) {
  if (!file || typeof file !== "object") return file;
  const out = { ...file };
  const rawFilename = String(out.filename || out.name || out.label || "").trim();
  const ext = extensionOf(rawFilename);
  const knownExt = ext && KNOWN_EXTS.has(ext) ? normalizeFormat(ext) : "";
  const badgeFormat =
    normalizeFileFormatBadge(out.format) ||
    normalizeFileFormatBadge(out.fileType) ||
    normalizeFileFormatBadge(out.mimeType);
  // A known filename extension is authoritative (legacy .doc/.xls
  // stays legacy even under a WORD/EXCEL badge, and vice versa).
  const promptFormat = prompt ? inferFormatFromText(prompt, { genericFallback: false }) : "";
  let format = (knownExt === "html" && ["doc","docx","xls","xlsx","ppt","pptx"].includes(badgeFormat))
    ? badgeFormat : knownExt || badgeFormat;
  // Real PPT/DOC/XLS chip mislabelled HTML (badge+name html) but user
  // asked for office: prompt format wins over html.
  if (format === "html" && ["doc","docx","xls","xlsx","ppt","pptx"].includes(promptFormat)) format = promptFormat;
  let filename = rawFilename;
  if (filename && format && ["word", "excel", "powerpoint"].includes(ext)) {
    // A previous buggy pass appended the product badge as extension.
    filename = `${filename.slice(0, filename.length - ext.length - 1)}.${format}`;
  } else if (filename && format && knownExt === "html" && format !== "html") {
    filename = `${filename.replace(/\.html?$/i, "")}.${format}`;
  } else if (filename && format && !knownExt) {
    filename = `${filename.replace(/\.+$/, "")}.${format}`;
  }
  if (filename) out.filename = filename;
  if (out.name && String(out.name).trim() === rawFilename && filename) {
    out.name = filename;
  }
  if (format) {
    out.format = format;
    out.fileType = format.toUpperCase();
  } else if (!out.fileType) {
    out.fileType = "FILE";
  }
  const mime = String(out.mimeType || "").trim().toLowerCase().split(";")[0].trim();
  if (format && GENERIC_MIMES.has(mime)) {
    out.mimeType = mimeForFormat(format);
  } else if (format && MIME_TO_FORMAT[mime] && MIME_TO_FORMAT[mime] !== format) {
    // Same-family mismatch (msword mime on a .docx name): filename wins.
    const family = (f) => (["doc", "docx"].includes(f) ? "word"
      : ["xls", "xlsx"].includes(f) ? "excel"
      : ["ppt", "pptx"].includes(f) ? "powerpoint" : f);
    if (family(MIME_TO_FORMAT[mime]) === family(format)) {
      out.mimeType = mimeForFormat(format);
    }
  }
  const cleanCid = String(cid || "").trim().replace(/^c_/, "");
  const tIdx = Number.isInteger(Number(turnIndex)) && turnIndex !== null && Number(turnIndex) >= 0
    ? Number(turnIndex)
    : Number.isInteger(Number(out.turnIndex)) && out.turnIndex !== undefined && Number(out.turnIndex) >= 0
      ? Number(out.turnIndex) : null;
  const fIdx = Number.isInteger(Number(fileIndex)) && fileIndex !== null && Number(fileIndex) >= 0
    ? Number(fileIndex)
    : Number.isInteger(Number(out.fileIndex)) && out.fileIndex !== undefined && Number(out.fileIndex) >= 0
      ? Number(out.fileIndex) : null;
  const rawUrl = String(out.downloadUrl || out.downloadHref || "").trim();
  if (rawUrl.startsWith("/api/gemini/") && rawUrl.includes("generated-file")) {
    try {
      const url = new URL(rawUrl, "http://local.invalid");
      if (filename) url.searchParams.set("filename", filename);
      if (format) url.searchParams.set("format", format);
      const healFileId = String(out.fileId || out.mediaId || "").trim();
      if (healFileId) url.searchParams.set("fileId", healFileId);
      if (tIdx !== null && !url.searchParams.has("turnIndex")) {
        url.searchParams.set("turnIndex", String(tIdx));
      }
      if (fIdx !== null && !url.searchParams.has("fileIndex")) {
        url.searchParams.set("fileIndex", String(fIdx));
      }
      out.downloadUrl = `${url.pathname}?${url.searchParams.toString()}`;
    } catch {}
  } else if (!rawUrl && cleanCid && tIdx !== null && fIdx !== null && filename) {
    out.downloadUrl =
      `/api/gemini/conversations/${encodeURIComponent(cleanCid)}/generated-file` +
      `?turnIndex=${tIdx}&fileIndex=${fIdx}&filename=${encodeURIComponent(filename)}` +
      (String(out.fileId || out.mediaId || "").trim()
        ? `&fileId=${encodeURIComponent(String(out.fileId || out.mediaId).trim())}`
        : "") +
      (out.source ? `&source=${encodeURIComponent(String(out.source))}` : "") +
      (out.canvasId ? `&canvasId=${encodeURIComponent(String(out.canvasId))}` : "") +
      (format ? `&format=${encodeURIComponent(format)}` : "");
  }
  return out;
}

/** Heal a generatedFiles list, preserving each entry's fileIndex. */
export function healGeneratedFiles(files = [], { cid = "", turnIndex = null, prompt = "" } = {}) {
  if (!Array.isArray(files)) return [];
  return dropSynthesizedCodeFiles(files).map((file, idx) =>
    healGeneratedFileMetadata(file, {
      cid,
      prompt,
      turnIndex,
      fileIndex: Number.isInteger(Number(file?.fileIndex)) && file?.fileIndex !== undefined
        ? Number(file.fileIndex) : idx,
    })
  );
}

// Explicit format mentions. The earliest mention in the text wins (see
// inferFormatFromText), so array order only breaks ties at one position.
// Standalone "md" must match ("md文件", "给我一个md") without matching
// cmd/amd/chmod, and bare "word" in prose ("500 word markdown file")
// must not steal the match from the real format.
const FORMAT_PATTERNS = [
  ["pdf", /\bpdf\b|\.pdf\b/i],
  ["docx", /\bdocx\b|\.docx\b|(?:microsoft|ms|微软)\s*word\b|(?<!\d[\s-])word\s*(?:document|file|doc)\b|(?<!\d[\s-])word\s*(?:文档|文件)/i],
  ["doc", /\.doc\b(?!\w)/i],
  ["xlsx", /\bxlsx\b|\.xlsx\b|excel\b|spreadsheet\b|电子表格|工作表/i],
  ["xls", /\.xls\b(?!\w)/i],
  ["csv", /\bcsv\b|\.csv\b/i],
  ["tsv", /\btsv\b|\.tsv\b/i],
  // Bare "ppt" means a modern PowerPoint deck (like bare "word"/"excel"
  // -> docx/xlsx); only an explicit ".ppt" filename is legacy HTML ppt.
  ["pptx", /\bpptx\b|\.pptx\b|\bppt\b|powerpoint\b|幻灯片|演示文稿/i],
  ["ppt", /\.ppt\b(?!x)/i],
  ["md", /\bmarkdown\b|(?:^|[^a-z0-9_])\.?md(?![a-z0-9_])/i],
  ["html", /\bhtml?\b|\.html?\b|网页文件/i],
  ["json", /\bjson\b|\.json\b/i],
  ["txt", /\bplain\s*text\b|\btxt\b|\.txt\b|\btext\s+(?:file|document)\b|纯文本|文本文件/i],
  ["rtf", /\brtf\b|\.rtf\b/i],
  ["zip", /\bzip\b|\.zip\b|压缩包/i],
  ["yaml", /\byaml\b|\.ya?ml\b/i],
  ["xml", /\bxml\b|\.xml\b/i],
  ["epub", /\bepub\b|\.epub\b/i],
];

const TARGET_FORMAT_ALIASES = Object.freeze({
  pdf: "pdf", docx: "docx", doc: "doc", word: "docx",
  xlsx: "xlsx", xls: "xls", excel: "xlsx", spreadsheet: "xlsx",
  csv: "csv", tsv: "tsv", pptx: "pptx", ppt: "pptx", powerpoint: "pptx",
  md: "md", markdown: "md", html: "html", htm: "html", json: "json",
  txt: "txt", text: "txt", rtf: "rtf", zip: "zip",
  yaml: "yaml", yml: "yaml", xml: "xml", epub: "epub",
});

const ZH_TARGET_VERBS =
  "转成|转为|转换成|转换为|导出为|导出成|保存为|保存成|生成为|输出为|做成|整理成|变成|改成|换成";

/**
 * Explicit target/output format ("convert report.pdf to markdown",
 * "把 pdf 转成 markdown", "save as notes.md", "output as .MD"). The
 * last target clause wins; source formats mentioned earlier must not.
 */
function targetFormatFromText(s) {
  const candidates = [];
  const push = (index, format) => {
    if (format) candidates.push({ index, format: normalizeFormat(format) });
  };
  // Target filename: "save as notes.md" / "保存为 notes.markdown".
  const targetFileRe = new RegExp(
    `(?:\\b(?:to|as|into|in)\\s+(?:a\\s+|an\\s+|the\\s+)?|(?:${ZH_TARGET_VERBS})\\s*)` +
      "[\\w\\u4e00-\\u9fff][\\w\\u4e00-\\u9fff()-]*\\.([a-z0-9]{2,10})\\b",
    "gi"
  );
  for (const m of s.matchAll(targetFileRe)) {
    const ext = m[1].toLowerCase();
    if (KNOWN_EXTS.has(ext)) push(m.index, ext);
  }
  // English target token: "to markdown" / "as .md" / "in a pdf file".
  for (const m of s.matchAll(
    /\b(?:(?:to|as|into)\s+(?:a\s+|an\s+|the\s+)?|in\s+(?:a\s+|an\s+)?)(plain\s+text|\.?([a-z][a-z0-9]{1,9}))(?![a-z0-9_])/gi
  )) {
    if (/^plain\s+text$/i.test(m[1] || "")) push(m.index, "txt");
    else if (m[2] && TARGET_FORMAT_ALIASES[m[2].toLowerCase()]) {
      // Explicit ".ppt"/".doc"/".xls" stays legacy; bare "ppt" -> pptx.
      const token = m[2].toLowerCase();
      push(m.index, String(m[1] || "").startsWith(".") ? token : TARGET_FORMAT_ALIASES[token]);
    }
  }
  // Chinese target token: "转成 md" / "导出为 MD" / "做成表格".
  const zhTargetRe = new RegExp(
    `(?:${ZH_TARGET_VERBS})\\s*(?:一个|一份)?\\s*(?:\\.?([a-z][a-z0-9]{1,9})(?![a-z0-9_])|(表格|幻灯片|演示文稿|文档|文件))`,
    "gi"
  );
  for (const m of s.matchAll(zhTargetRe)) {
    if (m[1] && TARGET_FORMAT_ALIASES[m[1].toLowerCase()]) {
      const token = m[1].toLowerCase();
      push(m.index, m[0].toLowerCase().includes(`.${token}`) ? token : TARGET_FORMAT_ALIASES[token]);
    } else if (m[2] === "表格") push(m.index, "xlsx");
    else if (m[2] === "幻灯片" || m[2] === "演示文稿") push(m.index, "pptx");
    else if (m[2]) push(m.index, "pdf");
  }
  candidates.sort((a, b) => a.index - b.index);
  return candidates.length ? candidates[candidates.length - 1].format : "";
}

/**
 * Infer a requested file format from free text (prompt/title/subtitle).
 * Priority: explicit target/output clause > explicit filename extension
 * > earliest format mention > 表格 (xlsx) > generic 文档/文件 (pdf,
 * only with genericFallback so a bare "文档" subtitle/title cannot
 * override an explicit format elsewhere).
 */
export function inferFormatFromText(text = "", { genericFallback = true } = {}) {
  const s = String(text || "");
  if (!s.trim()) return "";
  const target = targetFormatFromText(s);
  if (target) return target;
  // Explicit filename extension in the text ("generate README.md").
  for (const m of s.matchAll(/[\w\u4e00-\u9fff][\w\u4e00-\u9fff()-]*\.([a-z0-9]{2,10})\b/gi)) {
    const ext = m[1].toLowerCase();
    if (KNOWN_EXTS.has(ext)) return normalizeFormat(ext);
  }
  let best = null;
  for (const [ext, re] of FORMAT_PATTERNS) {
    const m = re.exec(s);
    if (m && (!best || m.index < best.index)) best = { ext, index: m.index };
  }
  if (best) return best.ext;
  if (/表格/.test(s)) return "xlsx";
  if (genericFallback && /文档|文件/.test(s)) return "pdf";
  return "";
}

// The English span allows a dot only when it starts an extension
// (".md", "README.md") so dotted formats do not terminate the match,
// while a real sentence boundary still does.
const EN_SPAN = String.raw`(?:[^.!?\n]|\.(?=[a-z0-9]{2,10}\b)){0,90}`;
const EN_FORMAT =
  String.raw`(?<![a-z0-9_])\.?(?:pdf|docx?|xlsx?|pptx?|csv|tsv|markdown|md|txt|html?|json|zip|yaml|yml|xml|rtf|word|excel|powerpoint|file|document|spreadsheet|presentation|report)(?![a-z0-9_])`;
const FILE_REQUEST_RE = new RegExp(
  String.raw`(?:generate|create|make|build|produce|export|convert|output|write|prepare|save|give me|send me|download)${EN_SPAN}${EN_FORMAT}` +
    String.raw`|(?<![a-z0-9_])\.?(?:pdf|docx|xlsx|pptx|csv|tsv|markdown|md|txt|html?|json|zip)(?![a-z0-9_])(?:[^.!?\n]|\.(?=[a-z0-9]{2,10}\b)){0,50}\b(?:file|document|download|version)\b` +
    String.raw`|(?:生成|制作|导出|创建|输出|打包|压缩|转成|转为|转换成|转换为|做成|整理成|保存为|保存成|给我|写|变成|改成)[^。！？\n]{0,50}(?:(?<![a-z0-9_])\.?(?:pdf|word|docx?|excel|xlsx?|pptx?|csv|tsv|markdown|md|txt|html?|json|zip|yaml|yml|xml|rtf)(?![a-z0-9_])|文件|文档|表格|幻灯片|演示)`,
  "i"
);

/** Did the user clearly ask for a downloadable file? With which format? */
export function detectFileRequest(prompt = "") {
  const p = String(prompt || "");
  if (!p.trim()) return { requested: false, format: "" };
  if (/can'?t|cannot|unable/i.test(p) && !FILE_REQUEST_RE.test(p)) {
    return { requested: false, format: "" };
  }
  const requested = FILE_REQUEST_RE.test(p);
  return { requested, format: requested ? inferFormatFromText(p) : "" };
}

function cleanStem(title = "", fallback = "document") {
  const stem = String(title || "")
    .replace(/\.[a-z0-9]{1,10}$/i, "")
    // "my_notes.md (draft)" -> "my_notes (draft)", not "...md (draft).md".
    .replace(/\.([a-z0-9]{2,10})(?=\s*(?:\([^)]*\)\s*)?$)/i, (m, ext) =>
      KNOWN_EXTS.has(ext.toLowerCase()) ? "" : m
    )
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100)
    .trim();
  return stem || fallback;
}

/**
 * Decide the download format for one canvas.
 * Priority: native extension in title (incl. embedded, "notes.md
 * (draft)", normalized "notes.markdown" -> md) > explicit format in
 * the user prompt > canvas title keyword ("Markdown Notes") > canvas
 * subtitle > kind/language defaults. A bare document canvas (even
 * with language "markdown") still defaults to PDF when nothing
 * explicitly requested a format, and a generic title ("Project
 * Document") never overrides the prompt.
 */
export function inferCanvasFileFormat(canvas = {}, { prompt = "" } = {}) {
  const title = String(canvas.title || "");
  const titleExt = extensionOf(title);
  if (titleExt && KNOWN_EXTS.has(titleExt)) return normalizeFormat(titleExt);
  for (const m of title.matchAll(/[\w\u4e00-\u9fff][\w\u4e00-\u9fff()-]*\.([a-z0-9]{2,10})\b/gi)) {
    const ext = m[1].toLowerCase();
    if (KNOWN_EXTS.has(ext)) return normalizeFormat(ext);
  }
  const kind = String(canvas.kind || canvas.kindHint || "").toLowerCase();
  const language = String(canvas.language || "").toLowerCase();
  // A code canvas is source code, never the document it may generate:
  // "给我ppt" + a python code canvas must stay .py, not become a broken
  // code.ppt rendered from the script text.
  if (kind === "code" || kind === "react") {
    return CODE_LANGUAGE_EXT[language] || (kind === "react" ? "jsx" : "txt");
  }
  // Collapsed code chip (kind lost): strict code language or a generic
  // code-execution title is source code, never the requested document.
  if (kind !== "document" && kind !== "html" && kind !== "svg" && kind !== "chart" && kind !== "genui") {
    const languageExt = CODE_LANGUAGE_EXT[language] || "";
    if (languageExt && STRICT_CODE_EXTS.has(languageExt)) return languageExt;
    const stem = cleanStem(title, "").toLowerCase();
    if (GENERIC_CODE_LABELS.has(stem)) return stem === "python" ? "py" : "txt";
  }
  const promptFormat = inferFormatFromText(prompt, { genericFallback: false });
  if (promptFormat) return promptFormat;
  const subtitleFormat = inferFormatFromText(canvas.subtitle || "", { genericFallback: false });
  if (kind === "code" || kind === "react" || kind === "html" || kind === "svg" || kind === "chart" || kind === "genui") {
    // Strong native kind wins over a title keyword ("Markdown Parser"
    // code canvas stays .py); an explicit subtitle format still wins,
    // matching the previous subtitle-before-kind priority.
    if (subtitleFormat) return subtitleFormat;
    if (kind === "code" || kind === "react") {
      return CODE_LANGUAGE_EXT[language] || (kind === "react" ? "jsx" : "txt");
    }
    return kind === "svg" ? "svg" : "html";
  }
  const titleFormat = inferFormatFromText(title, { genericFallback: false });
  if (titleFormat) return titleFormat;
  if (subtitleFormat) return subtitleFormat;
  if (language && CODE_LANGUAGE_EXT[language] && language !== "markdown" && language !== "md") {
    // A document canvas whose language is a code language is code content.
    if (kind !== "document") return CODE_LANGUAGE_EXT[language];
  }
  return "pdf";
}

function isDocumentLikeCanvas(canvas = {}) {
  const kind = String(canvas.kind || canvas.kindHint || "").toLowerCase();
  if (["document", "code", "html", "svg", "react", "chart"].includes(kind)) return true;
  if (kind === "chip") {
    // Collapsed chip: document hint from title/subtitle/language, or any
    // chip at all — a collapsed immersive chip is a document/code artifact
    // the user would otherwise never see. GenUI chips carry html hints.
    return true;
  }
  return Boolean(String(canvas.content || "").trim());
}

/**
 * Turn canvases into generated-file entries (raw shape consumed by
 * normalizeGeneratedFiles). Skips canvases already represented by a real
 * file with the same stem. H3: when a file was clearly requested but no
 * file/canvas exists, offer the reply itself as a local export.
 */
// Programming-language extensions only. Document/data formats that also
// appear in CODE_LANGUAGE_EXT (md, txt, csv, html, json, xml, yaml, svg)
// must never be misclassified as code: a real .pptx next to a legitimate
// Report.md / summary.html canvas keeps both.
export const STRICT_CODE_EXTS = new Set([
  "py", "js", "ts", "jsx", "tsx", "java", "kt", "scala", "groovy", "c",
  "cpp", "cs", "go", "rs", "swift", "dart", "rb", "php", "pl", "lua", "r",
  "css", "scss", "sql", "sh", "ps1", "tex", "toml",
]);

const GENERIC_CODE_LABELS = new Set([
  "code", "python", "script", "代码", "code execution",
]);

function genericCodeStem(value = "") {
  return cleanStem(value || "", "").toLowerCase().replace(/\s+/g, " ").trim();
}

function isCodeCanvas(canvas = {}) {
  const kind = String(canvas.kind || canvas.kindHint || canvas.canvasKind || "").toLowerCase();
  if (kind === "code" || kind === "react") return true;
  const language = String(canvas.language || "").toLowerCase();
  const languageExt = CODE_LANGUAGE_EXT[language] || "";
  if (kind !== "document" && languageExt && STRICT_CODE_EXTS.has(languageExt)) {
    return true;
  }
  // Collapsed chips often lose kind/language: a script filename title
  // ("make_ppt.py") or a generic code-execution label ("code", "Python",
  // "代码") is still a code canvas, not a document.
  if (STRICT_CODE_EXTS.has(extensionOf(canvas.title || ""))) return true;
  return GENERIC_CODE_LABELS.has(genericCodeStem(canvas.title || ""));
}

/**
 * The literal "code / FILE" chip: a click-only card scraped from a
 * <code-block> Download button. Extensionless + generic code stem (or a
 * FILE fileType) is never a real generated file.
 */
export function isBogusClickOnlyCodeFile(file = {}) {
  if (String(file?.source || "").toLowerCase() !== "click-only") return false;
  const filename = String(file?.filename || file?.name || "");
  const stem = genericCodeStem(filename);
  if (!GENERIC_CODE_LABELS.has(stem)) return false;
  const ext = extensionOf(filename);
  const fileType = String(file?.fileType || "").trim().toUpperCase();
  return !ext || fileType === "FILE" || ext === "file";
}

function isRealGeneratedFile(file = {}) {
  const source = String(file?.source || "").toLowerCase();
  if (source === "canvas" || source === "local-reply") return false;
  if (isBogusClickOnlyCodeFile(file)) return false;
  return true;
}

/**
 * Drop previously synthesized code-block files when a real generated
 * file exists in the same turn (cached turns re-normalized after the
 * real file arrived). Bogus extensionless click-only code chips are
 * always dropped. Real files and document-canvas files survive, and
 * surviving entries keep their original fileIndex (no renumbering).
 */
export function dropSynthesizedCodeFiles(generatedFiles = []) {
  const list = (Array.isArray(generatedFiles) ? generatedFiles : []).filter(
    (file) => !isBogusClickOnlyCodeFile(file) &&
      // Premature synthesized chips (local-reply) must never show:
      // only a real file returned by Gemini gets a chip.
      String(file?.source || "").toLowerCase() !== "local-reply"
  );
  if (!list.some(isRealGeneratedFile)) return list;
  return list.filter((file) => {
    const source = String(file?.source || "").toLowerCase();
    if (source === "local-reply") return false;
    if (source !== "canvas") return true;
    const kind = String(file?.canvasKind || file?.kind || "").toLowerCase();
    const format = normalizeFormat(file?.format || extensionOf(file?.filename || ""));
    const stem = genericCodeStem(file?.filename || file?.name || "");
    return !(
      kind === "code" ||
      kind === "react" ||
      GENERIC_CODE_LABELS.has(stem) ||
      STRICT_CODE_EXTS.has(format)
    );
  });
}

/** True for code-execution source that produced a generated document file. */
export function isFileExecutionSource(code = "") {
  const c = String(code || "");
  if (!c) return false;
  const docLib =
    /(?:\bfrom\s+(?:docx|pptx|openpyxl|xlsxwriter|reportlab|fpdf|weasyprint|pandas|matplotlib|zipfile|xlwt|xlrd|pypdf|pypdf2|fitz|pdfplumber|pdfkit|olefile|odf|odfpy|lxml|cairosvg|tabulate)\b|\bimport\s+(?:docx|pptx|openpyxl|xlsxwriter|reportlab|fpdf|weasyprint|pandas|matplotlib|zipfile|xlwt|xlrd|pypdf|pypdf2|fitz|pdfplumber|pdfkit|olefile|odf|odfpy|lxml|cairosvg|tabulate)\b|require\(\s*['"](?:docx|pptxgenjs|exceljs|jszip)['"]\s*\))/i.test(c);
  const extRef = /\.(?:docx?|xlsx?|pptx?|pdf|csv|tsv|zip|png|jpe?g|rtf|epub)\b/i.test(c);
  const saveCall =
    /(?:\.save|savefig|to_excel|to_csv|to_parquet|writeFileSync|writeFile|createWriteStream|\.writestr|ZipFile\s*\(|open\s*\([^)]*['"][wa]b?['"])/i.test(c);
  // Literal-path save: doc.save("a.docx") / df.to_excel("a.xlsx").
  const literalSave =
    /(?:\.save|savefig|to_excel|to_csv|to_parquet|writeFileSync|writeFile|createWriteStream)\s*\([^)]*\.(?:docx?|xlsx?|pptx?|pdf|csv|tsv|zip|png|jpe?g|rtf|epub)\b/i.test(c);
  if (literalSave && (docLib || /\.save\s*\(/i.test(c))) return true;
  // Variable-path save: output_path = "a.doc"; doc.save(output_path),
  // with open(path, "wb"), ZipFile(path) — the extension lives outside
  // the save call, so require a doc/file library + an extension
  // reference + a save/write call together.
  if (docLib && extRef && saveCall) return true;
  // Extensionless variable path with an unambiguous exporter call.
  if (docLib && /(?:to_excel|to_csv|savefig)\s*\(/i.test(c)) return true;
  if (docLib && /\b(?:Document|Workbook|Presentation|ExcelWriter|SimpleDocTemplate|FPDF|load_workbook|open_workbook)\s*\(/i.test(c)) return true;
  // Office styling/layout submodule imports only appear in real file-generation scripts
  // (also catches early streaming lines before Document()/Workbook() is emitted).
  if (
    /\bfrom\s+(?:docx\.(?:shared|enum|oxml|table|section)|pptx\.(?:util|dml|enum|chart|oxml)|openpyxl\.(?:styles|utils|chart|drawing|worksheet|formatting)|reportlab\.(?:lib|platypus|pdfgen|pdfbase|graphics))\b/i.test(c)
  ) {
    return true;
  }
  // Sandbox file paths (/mnt/data/...) or headless office conversion commands
  if (/['"]\/mnt\/data\/[^'"]+['"]/.test(c)) return true;
  if (
    /\b(?:libreoffice|soffice|pandoc|wkhtmltopdf|pdftoppm|unoconv)\b/i.test(c) &&
    /\b(?:subprocess|os\.system|os\.popen|check_output|check_call)\b|--headless|--convert-to/i.test(c)
  ) {
    return true;
  }
  // PIL / Pillow image creation written to disk in sandbox
  if (/\bfrom\s+PIL\s+import\b|\bimport\s+PIL\b/i.test(c) && extRef && saveCall) return true;
  // Environment probing before generating a file: iterating quoted library
  // names with __import__/find_spec and printing AVAILABLE, or scanning
  // matplotlib fonts. Internal machinery, never reply content.
  const docLibMention =
    /['"](?:docx|pptx|openpyxl|xlsxwriter|xlwt|xlrd|xlutils|reportlab|fpdf|pandas|pypdf|fitz)['"]/i.test(c);
  if (docLibMention && /(?:__import__|importlib|find_spec|AVAILABLE|NOT available)/i.test(c)) return true;
  if (/matplotlib\.font_manager|fontManager\.ttflist|chinese_fonts/i.test(c)) return true;
  // Generic environment probing (pkgutil listing installed modules,
  // find_spec/__import__ availability checks, pip/which/font scans):
  // internal execution machinery regardless of which library it probes.
  const envProbe =
    /\bpkgutil\b|\biter_modules\s*\(|\bfind_spec\s*\(|\bimportlib\.metadata\b|\bdistributions\s*\(\)|\bshutil\.which\s*\(/i.test(c) ||
    (/__import__\s*\(/i.test(c) && /(?:print\s*\(|ImportError|AVAILABLE)/i.test(c)) ||
    (/\bexcept\s+(?:ImportError|ModuleNotFoundError)\b/i.test(c) && /\bprint\s*\(/i.test(c)) ||
    (/\bsys\.(?:modules|path|version|executable)\b/i.test(c) && /\bprint\s*\(/i.test(c)) ||
    (/\bsubprocess\b/i.test(c) && /\bpip\b|\bwhich\b|['"]-c['"]/i.test(c)) ||
    (/(?:os\.listdir|glob\.glob|\.glob\s*\()/i.test(c) && /font/i.test(c));
  if (envProbe) return true;
  if (
    /Analyzing\s*Python\s*Code|Executing\s*Python\s*Code|Running\s*Python\s*Code|Python\s*Code\s*output|Code\s*execution\s*output/i.test(c)
  ) {
    return true;
  }
  if (
    /^\s*(?:File\s+(?:saved|created|generated)\s+(?:to|at)|Successfully\s+(?:created|saved|generated)|Saved\s+to)\b[^\n]*\.(?:docx?|xlsx?|pptx?|pdf|csv|zip)\b/im.test(c)
  ) {
    return true;
  }
  return false;
}

const SHOW_CODE_ACTION_RE =
  /^(?:show|hide)\s+(?:code|output|details?)\b|^显示代码$|^隐藏代码$|^查看代码$/i;

/** Code-execution result card masquerading as a confirmation card. */
export function isCodeExecutionCard(card = {}) {
  if (!card || typeof card !== "object") return false;
  const title = String(card.title || "");
  const body = String(card.body || "");
  const sourceTag = String(card.sourceTag || "").toLowerCase();
  if (/python\s*code\s*output|analyzing\s*python\s*code/i.test(`${title} ${body}`)) return true;
  if (/code-execution|executable-code|python-code|tool-code|analysis-code/.test(sourceTag)) return true;
  const actions = Array.isArray(card.actions) ? card.actions : [];
  const inputs = Array.isArray(card.inputs) ? card.inputs : [];
  return (
    actions.length > 0 &&
    inputs.length === 0 &&
    !card.elicitation &&
    actions.every((a) => SHOW_CODE_ACTION_RE.test(String(a?.label || "").trim()))
  );
}

const DOCUMENT_FILE_FORMATS = new Set([
  "pdf", "docx", "doc", "xlsx", "xls", "pptx", "ppt", "csv", "tsv",
  "md", "txt", "html", "rtf", "zip", "epub", "odt", "ods", "odp",
]);

function hasGeneratedDocumentFile(generatedFiles = []) {
  if (!Array.isArray(generatedFiles)) return false;
  return generatedFiles.some((file) => {
    if (!file || isBogusClickOnlyCodeFile(file)) return false;
    if (isRealGeneratedFile(file)) return true;
    // Canvas/local-reply document files are real downloads too; a code
    // canvas (.py) is not, so user-requested code stays visible.
    const format =
      normalizeFileFormatBadge(file.format) ||
      normalizeFileFormatBadge(file.fileType) ||
      normalizeFormat(extensionOf(file.filename || file.name || ""));
    return DOCUMENT_FILE_FORMATS.has(format);
  });
}

/**
 * Strip leaked code-execution source fenced blocks from reply markdown when
 * the turn already carries a real generated file (heals cached turns).
 * Visible user-requested code without a generated file is untouched.
 * Handles 3+ backtick fences (the extractor emits longer fences when
 * the code itself contains ```), CRLF, and trailing-space fences.
 */
function stripUnfencedExecutionBlocks(md = "") {
  const src = String(md || "");
  if (!/(?:^|\n)[ \t]*(?:import|from)\s+[a-zA-Z_]/m.test(src)) return src;
  const blocks = src.split(/(\r?\n[ \t]*\r?\n)/);
  let changed = false;
  for (let i = 0; i < blocks.length; i += 2) {
    const seg = blocks[i];
    if (!seg || seg.includes("```")) continue;
    const lines = seg.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) continue;
    const startsWithImport =
      /^[ \t]*(?:import|from)\s+[a-zA-Z_][\w.]*/.test(lines[0]) ||
      (/^[ \t]*#/.test(lines[0]) && /^[ \t]*(?:import|from)\s+[a-zA-Z_][\w.]*/.test(lines[1] || ""));
    if (startsWithImport && isFileExecutionSource(seg)) {
      blocks[i] = "";
      changed = true;
    }
  }
  return changed ? blocks.join("") : src;
}

export function stripFileExecutionSource(markdown = "", generatedFiles = [], { force = false, thinking = false } = {}) {
  let md = String(markdown || "");
  const hasFile = hasGeneratedDocumentFile(generatedFiles);
  const strict = Boolean(force || hasFile);
  // AnalyzingPythonCode / code-execution tool sections (code + output) are
  // internal machinery, never reply/thinking content — strip incl. streaming tail.
  md = md.replace(/(^|\n)[ \t]*(?:Analyzing\s*Python\s*Code|AnalyzingPythonCode|Executing\s*Python\s*Code|Running\s*Python\s*Code|正在分析\s*Python\s*代码)[\s\S]*$/i, "$1");
  md = md.replace(/(^|\n)[^\n]*(?:Python\s*Code\s*output|Code\s*execution\s*output)[^\n]*[\s\S]*$/i, "$1");
  md = stripUnfencedExecutionBlocks(md);
  if (!md.includes("```")) {
    const cleaned = md.replace(/(?:\r?\n){3,}/g, "\n\n").trim();
    return cleaned === String(markdown || "").trim() ? String(markdown || "") : cleaned;
  }
  // Thinking is internal reasoning: fenced code there is execution
  // machinery (probing/scripts), never shown — even partial streaming.
  const isExec = (code, { unclosed = false } = {}) =>
    thinking ||
    isFileExecutionSource(code) ||
    (strict &&
      /(?:docx|pptx|openpyxl|xlsxwriter|xlwt|xlrd|reportlab|fpdf|weasyprint|pypdf|fitz|libreoffice|soffice|pandoc|matplotlib\.font_manager|\/mnt\/data\/|zipfile\.ZipFile|Traceback\s*\(most recent call last\)|ModuleNotFoundError|File\s+(?:saved|created)\b|Successfully\s+(?:created|saved)\b)/i.test(code)) ||
    (unclosed &&
      strict &&
      /^\s*(?:#!|#|import\s+[a-zA-Z_]|from\s+[a-zA-Z_][\w.]*\s+import\b|pip\s+install|libreoffice|soffice|python3?\s)/i.test(code));
  let stripped = md.replace(
    /(^|\r?\n)(`{3,})[^\r\n]*\r?\n([\s\S]*?)\r?\n\2`*[ \t]*(?=\r?\n|$)/g,
    (whole, prefix, _fence, code) => (isExec(code) ? prefix : whole)
  );
  // Streaming: trailing unclosed fence must never leak execution source.
  stripped = stripped.replace(
    /(^|\r?\n)(`{3,})[^\r\n]*\r?\n([\s\S]*)$/,
    (whole, prefix, _fence, code) => (isExec(code, { unclosed: true }) ? prefix : whole)
  );
  if (stripped !== md) {
    // Drop orphaned tool-toggle chrome left immediately around stripped code blocks.
    stripped = stripped.replace(
      /(^|\r?\n)[ \t]*(?:Show\s+code|Hide\s+code|Show\s+output|Hide\s+output|Code\s+execution|Python\s+code|显示代码|隐藏代码|查看代码)[ \t]*(?=\r?\n|$)/gi,
      "$1"
    );
  }
  if (stripped === md && md === String(markdown || "")) return md;
  return stripped.replace(/(?:\r?\n){3,}/g, "\n\n").trim();
}

export function synthesizeDocumentFiles(
  { canvases = [], generatedFiles = [], markdown = "" } = {},
  { prompt = "", turnIndex = 0 } = {}
) {
  const out = [];
  const hasRealFile = (Array.isArray(generatedFiles) ? generatedFiles : []).some(isRealGeneratedFile);
  const existingStems = new Set(
    (Array.isArray(generatedFiles) ? generatedFiles : []).map((f) =>
      cleanStem(f?.filename || f?.name || "").toLowerCase()
    )
  );
  const list = Array.isArray(canvases) ? canvases : [];
  list.forEach((canvas, idx) => {
    if (!canvas || typeof canvas !== "object" || canvas.pending || !isDocumentLikeCanvas(canvas)) return;
    // Gemini often shows the python-pptx script next to the real .pptx.
    // The script is reply content, not a second file: when a real
    // generated file exists, never synthesize one from a code block.
    if (hasRealFile && isCodeCanvas(canvas)) return;
    const title = String(canvas.title || "").trim() || "Document";
    const stem = cleanStem(title, "document");
    if (existingStems.has(stem.toLowerCase())) return;
    const format = inferCanvasFileFormat(canvas, { prompt });
    const filename = `${stem}.${format}`;
    out.push({
      source: "canvas",
      canvasId: String(canvas.canvasId || canvas.id || ""),
      blockIndex: Number.isInteger(canvas.blockIndex) ? canvas.blockIndex : idx,
      turnIndex,
      title,
      name: title,
      filename,
      fileType: format.toUpperCase(),
      format,
      mimeType: mimeForFormat(format),
      language: String(canvas.language || ""),
      kind: String(canvas.kind || canvas.kindHint || ""),
      canvasKind: String(canvas.kind || canvas.kindHint || ""),
      // Content rides along server-side only; normalizeGeneratedFiles
      // strips it from the client DTO. It lets the download branch render
      // locally without re-opening the upstream panel.
      canvasContent: String(canvas.content || ""),
      extractionState: canvas.pending ? "pending" : "ready",
    });
    existingStems.add(stem.toLowerCase());
  });

  return out;
}

// ---------------------------------------------------------------------------
// Markdown -> safe HTML (allowlist by construction: escape first, then add
// only known tags; no scripts, styles, handlers, or external resources).
// ---------------------------------------------------------------------------

export function escapeHtml(s = "") {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineMd(text = "") {
  let s = escapeHtml(text);
  // Protect inline code spans first so `~~keep~~` / `**keep**` inside
  // backticks are never rewritten by the emphasis/strike passes.
  const codeSpans = [];
  s = s.replace(/`([^`]+)`/g, (_, code) => {
    codeSpans.push(code);
    return `\uE000${codeSpans.length - 1}\uE001`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  // Strikethrough: allow a single ~ inside (~~a~b~~), forbid whitespace
  // directly inside the delimiters and crossing lines (GFM rules).
  s = s.replace(/~~(?=\S)((?:(?!~~)[^\n])*?\S)~~/g, "<del>$1</del>");
  // Links: keep text only (no external hrefs in rendered documents).
  s = s.replace(/\[([^\]]+)\]\((?:[^)]*)\)/g, "$1");
  s = s.replace(/\uE000(\d+)\uE001/g, (_, n) => `<code>${codeSpans[Number(n)] ?? ""}</code>`);
  return s;
}

export function parseMarkdownTable(lines, start) {
  const splitRow = (line) =>
    line.trim().replace(/^\||\|$/g, "")
      .replace(/\\\|/g, "\uE002").split("|")
      .map((c) => c.trim().replace(/\uE002/g, "|"));
  if (start + 1 >= lines.length) return null;
  if (!lines[start].includes("|")) return null;
  const hasSeparator = /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[start + 1]) && lines[start + 1].includes("-");
  // Separator-less pipe tables (previewTable fallback, htmlToMarkdown
  // output): consecutive lines that both start and end with a pipe.
  const pipeRow = (line) => /^\s*\|.*\|\s*$/.test(line || "");
  if (!hasSeparator && !(pipeRow(lines[start]) && pipeRow(lines[start + 1]))) return null;
  const headers = splitRow(lines[start]);
  const rows = [];
  let i = start + (hasSeparator ? 2 : 1);
  while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
    const row = splitRow(lines[i]);
    while (row.length < headers.length) row.push("");
    rows.push(row.slice(0, Math.max(headers.length, row.length)));
    i += 1;
  }
  return { headers, rows, next: i };
}

/**
 * Senna previewTable -> markdown table for local xls/xlsx fallback.
 * Width is the widest row, NOT headers.length: a dashboard sheet's first
 * row is a merged title (1 cell) while data rows have many columns —
 * truncating rows to the header width collapsed the preview to 1 column.
 */
export function previewTableToMarkdown(previewTable) {
  const headers = Array.isArray(previewTable?.headers) ? previewTable.headers : [];
  const rows = Array.isArray(previewTable?.rows) ? previewTable.rows : [];
  if (!headers.length && !rows.length) return "";
  const width = Math.max(headers.length, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)), 1);
  const esc = (c) => String(c ?? "").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
  const line = (r) => `| ${Array.from({ length: width }, (_, i) => esc(Array.isArray(r) ? r[i] : "")).join(" | ")} |`;
  return [line(headers), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.map(line)].join("\n");
}

/** All markdown tables in a document as {headers, rows} (for csv/xlsx). */
export function extractMarkdownTables(content = "") {
  const lines = String(content || "").split(/\r?\n/);
  const tables = [];
  for (let i = 0; i < lines.length; i += 1) {
    const t = parseMarkdownTable(lines, i);
    if (t) {
      tables.push({ headers: t.headers, rows: t.rows });
      i = t.next - 1;
    }
  }
  return tables;
}

export function markdownToSafeHtml(content = "", { title = "" } = {}) {
  const lines = String(content || "").split(/\r?\n/);
  const out = [];
  let i = 0;
  let listTag = "";
  const closeList = () => {
    if (listTag) { out.push(`</${listTag}>`); listTag = ""; }
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      closeList();
      const buf = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i += 1; }
      i += 1;
      out.push(`<pre><code>${escapeHtml(buf.join("\n"))}</code></pre>`);
      continue;
    }
    const table = parseMarkdownTable(lines, i);
    if (table) {
      closeList();
      const head = table.headers.map((h) => `<th>${inlineMd(h)}</th>`).join("");
      const body = table.rows
        .map((r) => `<tr>${table.headers.map((_, c) => `<td>${inlineMd(r[c] || "")}</td>`).join("")}</tr>`)
        .join("");
      out.push(`<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
      i = table.next;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      out.push(`<h${level}>${inlineMd(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { closeList(); out.push("<hr>"); i += 1; continue; }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      const tag = ul ? "ul" : "ol";
      if (listTag !== tag) { closeList(); out.push(`<${tag}>`); listTag = tag; }
      out.push(`<li>${inlineMd((ul || ol)[1])}</li>`);
      i += 1;
      continue;
    }
    closeList();
    if (/^\s*>\s?/.test(line)) {
      out.push(`<blockquote>${inlineMd(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
      i += 1;
      continue;
    }
    if (line.trim()) out.push(`<p>${inlineMd(line.trim())}</p>`);
    i += 1;
  }
  closeList();
  const body = out.join("\n");
  return [
    "<!DOCTYPE html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${escapeHtml(title || "Document")}</title>`,
    "<style>body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;max-width:820px;margin:40px auto;padding:0 24px;line-height:1.65;color:#1f1f1f}table{border-collapse:collapse;margin:16px 0}th,td{border:1px solid #ccc;padding:6px 10px;text-align:left}pre{background:#f5f7fa;padding:16px;border-radius:8px;overflow:auto;white-space:pre-wrap}code{font-family:ui-monospace,monospace}blockquote{border-left:3px solid #ccc;margin:16px 0;padding-left:16px;color:#444}del,s{text-decoration:line-through}</style>",
    `</head><body>${title ? `<h1>${escapeHtml(title)}</h1>` : ""}${body}</body></html>`,
  ].join("\n");
}


// Canvas document content often arrives as a full HTML document (iframe
// srcdoc with Bard-injected scripts). It must be rendered as HTML, never
// escaped as markdown text.
export function isHtmlDocument(content = "") {
  const s = String(content || "").trimStart();
  return /^<!doctype\s+html/i.test(s) || /^<html[\s>]/i.test(s) ||
    (/<body[\s>]/i.test(s) && /<\/(?:p|div|h[1-6]|li|tr)>/i.test(s));
}

export function sanitizeCanvasHtml(content = "", { title = "" } = {}) {
  let s = String(content || "");
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
  s = s.replace(/<script\b[^>]*\/?>/gi, "");
  s = s.replace(/<(?:iframe|object|embed|form|link|meta|base)\b[^>]*>(?:[\s\S]*?<\/\1\s*>)?/gi, "");
  s = s.replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  s = s.replace(/\s(?:href|src|action)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, "");
  const body = s.match(/<body[^>]*>([\s\S]*?)<\/body\s*>/i);
  const styles = [...s.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)]
    .map((m) => m[1]).join("\n")
    .replace(/@import[^;]+;/gi, "").replace(/url\([^)]*\)/gi, "none");
  const inner = body ? body[1] : s.replace(/<!doctype[^>]*>/gi,"").replace(/<\/?(?:html|head)[^>]*>/gi,"");
  return ["<!DOCTYPE html>",'<html lang="en"><head><meta charset="utf-8">',
    `<title>${escapeHtml(title || "Document")}</title>`,
    "<style>body{font-family:system-ui,-apple-system,'Segoe UI','Noto Sans CJK SC','Microsoft YaHei',sans-serif;max-width:820px;margin:40px auto;padding:0 24px;line-height:1.65;color:#1f1f1f}table{border-collapse:collapse;margin:16px 0}th,td{border:1px solid #ccc;padding:6px 10px}img{max-width:100%}del,s{text-decoration:line-through}</style>",
    styles ? `<style>${styles}</style>` : "",
    `</head><body>${inner}</body></html>`].join("\n");
}

function decodeEntities(s="") {
  return String(s).replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&").replace(/&lt;/gi,"<")
    .replace(/&gt;/gi,">").replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'")
    .replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi,(_,n)=>String.fromCodePoint(parseInt(n,16)));
}

export function htmlToMarkdown(content = "") {
  let s = sanitizeCanvasHtml(content);
  const body = s.match(/<body[^>]*>([\s\S]*?)<\/body\s*>/i);
  s = body ? body[1] : s;
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi,"");
  // Strikethrough -> ~~...~~ before any tag stripping drops it, with
  // leading/trailing whitespace moved outside the delimiters (GFM
  // forbids whitespace directly inside ~~). Inner tags are stripped
  // by the later passes, leaving the markers around the text.
  const strikeWrap = (inner) => {
    const m = String(inner).match(/^(\s*)([\s\S]*?)(\s*)$/);
    return m[2] ? `${m[1]}~~${m[2]}~~${m[3]}` : "";
  };
  s = s.replace(/<(del|s|strike)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, _tag, inner) => strikeWrap(inner));
  s = s.replace(
    /<span\b[^>]*\bstyle\s*=\s*(?:"[^"]*text-decoration(?:-line)?\s*:[^";]*line-through[^"]*"|'[^']*text-decoration(?:-line)?\s*:[^';]*line-through[^']*')[^>]*>([\s\S]*?)<\/span>/gi,
    (_, inner) => strikeWrap(inner)
  );
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,(_,l,x)=>`\n${"#".repeat(+l)} ${x.replace(/<[^>]+>/g,"").trim()}\n`);
  s = s.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi,(_,row)=>{
    const cells=[...row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(m=>m[1].replace(/<[^>]+>/g,"").trim());
    return cells.length?`\n| ${cells.join(" | ")} |`:"";
  });
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi,(_,x)=>`\n- ${x.replace(/<[^>]+>/g,"").trim()}`);
  s = s.replace(/<\/(?:p|div|section|article|blockquote|pre|table|ul|ol)>/gi,"\n\n");
  s = s.replace(/<br\s*\/?>/gi,"\n").replace(/<[^>]+>/g,"");
  return decodeEntities(s).replace(/[ \t]+\n/g,"\n").replace(/\n{3,}/g,"\n\n").trim();
}

function stripMarkdownInline(text = "", { trim = true } = {}) {
  const out = String(text || "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "");
  return trim ? out.trim() : out;
}

/** Split markdown into heading/paragraph/list/table/code blocks. */
export function markdownBlocks(content = "") {
  const lines = String(content || "").split(/\r?\n/);
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const buf = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i += 1; }
      i += 1;
      blocks.push({ type: "code", text: buf.join("\n") });
      continue;
    }
    const table = parseMarkdownTable(lines, i);
    if (table) {
      blocks.push({ type: "table", headers: table.headers, rows: table.rows });
      i = table.next;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: stripMarkdownInline(heading[2]), raw: heading[2] });
      i += 1;
      continue;
    }
    const item = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (item) {
      blocks.push({ type: "list", text: stripMarkdownInline(item[1]), raw: item[1] });
      i += 1;
      continue;
    }
    if (line.trim() && !/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      const rawPara = line.replace(/^\s*>\s?/, "");
      blocks.push({ type: "paragraph", text: stripMarkdownInline(rawPara), raw: rawPara });
    }
    i += 1;
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// ZIP writer (stored method) + CRC32 — enough for valid OOXML packages.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** entries: [{name, data: Buffer|string}] -> ZIP Buffer (stored). */
export function buildZip(entries = []) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ""), "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
}

const xmlEscape = escapeHtml;

/** DOCX runs for one markdown line, with ~~strike~~ as <w:strike/>. */
function docxRunsXml(rawText = "") {
  const run = (text, strike = false) =>
    `<w:r>${strike ? "<w:rPr><w:strike/></w:rPr>" : ""}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`;
  const runs = [];
  for (const part of String(rawText || "").split(/(`[^`]+`|~~(?=\S)(?:(?!~~)[^\n])*?\S~~)/g)) {
    if (!part) continue;
    if (/^`[^`]+`$/.test(part)) {
      runs.push(run(part.slice(1, -1)));
    } else if (part.length > 4 && part.startsWith("~~") && part.endsWith("~~")) {
      runs.push(run(stripMarkdownInline(part.slice(2, -2), { trim: false }), true));
    } else {
      const text = stripMarkdownInline(part, { trim: false });
      if (text) runs.push(run(text));
    }
  }
  return runs.length ? runs.join("") : run("");
}

function buildDocx({ title, content }) {
  const blocks = markdownBlocks(content);
  const paras = [];
  if (title) paras.push({ style: "Title", text: title });
  for (const b of blocks) {
    if (b.type === "table") {
      const rows = [b.headers, ...b.rows];
      const trs = rows
        .map(
          (r) =>
            `<w:tr>${r.map((c) => `<w:tc><w:p>${docxRunsXml(c)}</w:p></w:tc>`).join("")}</w:tr>`
        )
        .join("");
      paras.push({ raw: `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>${trs}</w:tbl>` });
    } else if (b.type === "code") {
      for (const line of b.text.split("\n")) paras.push({ text: line, mono: true });
    } else if (b.type === "heading") {
      paras.push({ style: `Heading${Math.min(b.level, 3)}`, text: b.text, mdRaw: b.raw ?? b.text });
    } else if (b.type === "list") {
      paras.push({ text: `• ${b.text}`, mdRaw: `• ${b.raw ?? b.text}` });
    } else {
      paras.push({ text: b.text, mdRaw: b.raw ?? b.text });
    }
  }
  if (paras.length === 0) paras.push({ text: "" });
  const body = paras
    .map((p) =>
      p.raw
        ? p.raw
        : `<w:p>${p.style ? `<w:pPr><w:pStyle w:val="${p.style}"/></w:pPr>` : ""}${p.mdRaw != null ? docxRunsXml(p.mdRaw) : `<w:r>${p.mono ? '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr>' : ""}<w:t xml:space="preserve">${xmlEscape(p.text)}</w:t></w:r>`}</w:p>`
    )
    .join("");
  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    body +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>';
  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:sz w:val="44"/></w:rPr></w:style>' +
    [1, 2, 3].map((n) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:rPr><w:b/><w:sz w:val="${36 - n * 4}"/></w:rPr></w:style>`).join("") +
    "</w:styles>";
  return buildZip([
    {
      name: "[Content_Types].xml",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    },
    {
      name: "_rels/.rels",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    },
    {
      name: "word/_rels/document.xml.rels",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    },
    { name: "word/document.xml", data: documentXml },
    { name: "word/styles.xml", data: stylesXml },
  ]);
}

function sheetRowsFromContent(content = "", title = "") {
  const tables = extractMarkdownTables(content);
  if (tables.length > 0) {
    const rows = [];
    tables.forEach((t, idx) => {
      if (idx > 0) rows.push([]);
      const width = Math.max(t.headers.length, ...t.rows.map((r) => r.length));
      const pad = (r) => { const out = r.map(stripMarkdownInline); while (out.length < width) out.push(""); return out; };
      rows.push(pad(t.headers));
      for (const r of t.rows) rows.push(pad(r));
    });
    return rows;
  }
  const blocks = markdownBlocks(content);
  const rows = [];
  if (title) rows.push([title]);
  for (const b of blocks) {
    if (b.type === "table") continue;
    for (const line of String(b.text || "").split("\n")) {
      if (!line.trim()) continue;
      // Genuine code stays verbatim as single-cell rows (never comma-split).
      if (b.type === "code") { rows.push([line]); continue; }
      // Split simple delimited lines into cells.
      rows.push(
        line.includes("\t") ? line.split("\t")
        : line.includes(" | ") ? line.split(" | ").map((c) => c.trim())
        : line.includes(",") ? line.split(",").map((c) => c.trim())
        : [line]
      );
    }
  }
  const width = Math.max(1, ...rows.map((r) => r.length));
  for (const r of rows) while (r.length < width) r.push("");
  return rows.length ? rows : [[""]];
}

function colName(n) {
  let s = "";
  let x = n;
  do {
    s = String.fromCharCode(65 + (x % 26)) + s;
    x = Math.floor(x / 26) - 1;
  } while (x >= 0);
  return s;
}

function buildXlsx({ title, content }) {
  const rows = sheetRowsFromContent(content, title);
  const sheetRows = rows
    .map((r, ri) => {
      const cells = r
        .map((c, ci) => {
          const v = String(c ?? "");
          const ref = `${colName(ci)}${ri + 1}`;
          if (/^-?\d+(?:\.\d+)?$/.test(v.trim()) && v.trim() !== "") {
            return `<c r="${ref}"><v>${v.trim()}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(v)}</t></is></c>`;
        })
        .join("");
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join("");
  return buildZip([
    {
      name: "[Content_Types].xml",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    },
    {
      name: "_rels/.rels",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    },
    {
      name: "xl/workbook.xml",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
        sheetRows +
        "</sheetData></worksheet>",
    },
  ]);
}

function slidesFromContent(content = "", title = "") {
  const blocks = markdownBlocks(content);
  const slides = [];
  let current = { title: title || "Presentation", bullets: [] };
  let started = false;
  for (const b of blocks) {
    if (b.type === "heading" && b.level <= 2) {
      if (started || current.bullets.length) slides.push(current);
      current = { title: b.text, bullets: [] };
      started = true;
    } else if (b.type === "table") {
      current.bullets.push(b.headers.join(" | "));
      for (const r of b.rows) current.bullets.push(r.map(stripMarkdownInline).join(" | "));
    } else if (b.text) {
      for (const line of String(b.text).split("\n")) if (line.trim()) current.bullets.push(line.trim());
    }
  }
  slides.push(current);
  return slides.filter((s) => s.title || s.bullets.length).slice(0, 100);
}

function buildPptx({ title, content }) {
  const slides = slidesFromContent(content, title);
  const slideXml = (slide) => {
    const bulletParas = slide.bullets
      .slice(0, 30)
      .map(
        (b) =>
          `<a:p><a:pPr lvl="0"/><a:r><a:rPr lang="en-US" sz="1800"/><a:t>${xmlEscape(b)}</a:t></a:r></a:p>`
      )
      .join("");
    return (
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>' +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="3200" b="1"/><a:t>${xmlEscape(slide.title)}</a:t></a:r></a:p></p:txBody></p:sp>` +
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="1600200"/><a:ext cx="8229600" cy="4572000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>${bulletParas || "<a:p/>"}</p:txBody></p:sp>` +
      "</p:spTree></p:cSld></p:sld>"
    );
  };
  const overrides = slides
    .map(
      (_, i) =>
        `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    )
    .join("");
  const sldIds = slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join("");
  const presRels =
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
    slides
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`
      )
      .join("");
  // Minimal master/layout/theme parts: without them PowerPoint/WPS/
  // Keynote open locally synthesized decks with a repair warning.
  const relsXml = (inner) =>
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    inner +
    "</Relationships>";
  const spTree =
    "<p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree>";
  const slideMasterXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<p:cSld>${spTree}</p:cSld>` +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
    "<p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>";
  const slideLayoutXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" type="blank" preserve="1">' +
    `<p:cSld name="Blank">${spTree}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
  const themeXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme"><a:themeElements>' +
    '<a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>' +
    '<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
    '<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
    '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
    '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
    "</a:themeElements></a:theme>";
  return buildZip([
    {
      name: "[Content_Types].xml",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
        overrides +
        "</Types>",
    },
    {
      name: "_rels/.rels",
      data: relsXml(
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
      ),
    },
    {
      name: "ppt/presentation.xml",
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>' +
        sldIds +
        '</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>',
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      data: relsXml(presRels),
    },
    { name: "ppt/slideMasters/slideMaster1.xml", data: slideMasterXml },
    {
      name: "ppt/slideMasters/_rels/slideMaster1.xml.rels",
      data: relsXml(
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>'
      ),
    },
    { name: "ppt/slideLayouts/slideLayout1.xml", data: slideLayoutXml },
    {
      name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
      data: relsXml(
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>'
      ),
    },
    { name: "ppt/theme/theme1.xml", data: themeXml },
    ...slides.flatMap((s, i) => [
      { name: `ppt/slides/slide${i + 1}.xml`, data: slideXml(s) },
      {
        name: `ppt/slides/_rels/slide${i + 1}.xml.rels`,
        data: relsXml(
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
        ),
      },
    ]),
  ]);
}

function csvEscape(v = "") {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildCsv(content = "", { title = "", delimiter = "," } = {}) {
  const rows = sheetRowsFromContent(content, title);
  return rows.map((r) => r.map(csvEscape).join(delimiter)).join("\r\n") + "\r\n";
}

/** Minimal valid PDF (text lines, Latin-1 safe) — fallback only. */
export function buildMinimalPdf({ title = "", content = "" } = {}) {
  const blocks = markdownBlocks(content);
  const lines = [];
  if (title) lines.push(title, "");
  for (const b of blocks) {
    if (b.type === "table") {
      lines.push(b.headers.join(" | "));
      for (const r of b.rows) lines.push(r.map(stripMarkdownInline).join(" | "));
    } else if (b.text) {
      for (const line of String(b.text).split("\n")) {
        // Wrap at ~95 chars.
        let rest = line;
        while (rest.length > 95) { lines.push(rest.slice(0, 95)); rest = rest.slice(95); }
        lines.push(rest);
      }
    }
    lines.push("");
  }
  const pdfEscape = (s) =>
    String(s).replace(/[^\x20-\x7E]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const perPage = 46;
  const pages = [];
  for (let i = 0; i < Math.max(lines.length, 1); i += perPage) {
    pages.push(lines.slice(i, i + perPage));
  }
  const objects = [];
  const addObj = (body) => { objects.push(body); return objects.length; };
  const fontId = 3;
  const pageIds = [];
  const contentIds = [];
  // Reserve: 1 catalog, 2 pages, 3 font; then page/content pairs.
  pages.forEach((_, i) => {
    pageIds.push(4 + i * 2);
    contentIds.push(5 + i * 2);
  });
  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[2] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  pages.forEach((pageLines, i) => {
    objects[pageIds[i] - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentIds[i]} 0 R >>`;
    const stream = [
      "BT /F1 11 Tf 48 794 Td 15 TL",
      ...pageLines.map((l) => `(${pdfEscape(l)}) Tj T*`),
      "ET",
    ].join("\n");
    objects[contentIds[i] - 1] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  });
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((body, idx) => {
    offsets[idx + 1] = Buffer.byteLength(pdf);
    pdf += `${idx + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

/**
 * Render a PDF via a separate headless Chromium (network blocked, JS off)
 * when Playwright is available; otherwise the minimal PDF fallback.
 * `chromiumLauncher` is injectable for tests.
 */
export async function renderPdfBuffer({ title = "", content = "", html = "", chromiumLauncher = null } = {}) {
  const docHtml = html ? sanitizeCanvasHtml(html, { title }) : isHtmlDocument(content) ? sanitizeCanvasHtml(content, { title }) : markdownToSafeHtml(content, { title });
  try {
    let chromium = chromiumLauncher;
    if (!chromium) {
      const pw = await import("playwright");
      chromium = pw.chromium;
    }
    const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    try {
      const context = await browser.newContext({ javaScriptEnabled: false });
      const page = await context.newPage();
      await page.route("**/*", (route) => route.abort());
      await page.setContent(docHtml, { waitUntil: "load", timeout: 15_000 });
      const buf = await page.pdf({ format: "A4", printBackground: false });
      if (buf && buf.length > 0 && buf.subarray(0, 4).toString() === "%PDF") {
        return Buffer.from(buf);
      }
    } finally {
      await browser.close().catch(() => {});
    }
  } catch {}
  return buildMinimalPdf({ title, content: isHtmlDocument(content) ? htmlToMarkdown(content) : content });
}

/**
 * Build a valid local file for `format` from canvas/reply content.
 * Returns { filename, mimeType, buffer, format }.
 */
export async function buildLocalFile({
  title = "Document",
  content = "",
  format = "pdf",
  language = "",
  chromiumLauncher = null,
} = {}) {
  const fmt = normalizeFileFormatBadge(format) || normalizeFormat(format || "pdf");
  const stem = cleanStem(title, "document");
  const filename = `${stem}.${fmt}`;
  const mimeType = mimeForFormat(fmt);
  const rawBody = String(content ?? "");
  let body = isHtmlDocument(rawBody) && !["pdf","html","htm","doc"].includes(fmt) ? htmlToMarkdown(rawBody) : rawBody;
  // Fallback content is often the raw reply markdown, which can carry
  // leaked code-execution source (pkgutil/xlwt probing, save scripts).
  // Strip execution blocks for document formats; genuine user-requested
  // code blocks (no execution markers) survive. Code/text formats keep
  // content verbatim except unambiguous execution source.
  if (!isHtmlDocument(body)) {
    const documentFmt = ["pdf","docx","doc","xlsx","xls","pptx","ppt","csv","tsv","rtf","odt","ods","odp"].includes(fmt);
    body = stripFileExecutionSource(body, [], { force: documentFmt });
  }
  let buffer;
  switch (fmt) {
    case "pdf":
      buffer = await renderPdfBuffer({ title, content: body, chromiumLauncher });
      break;
    case "docx":
      buffer = buildDocx({ title, content: body });
      break;
    case "xlsx":
      buffer = buildXlsx({ title, content: body });
      break;
    case "pptx":
      buffer = buildPptx({ title, content: body });
      break;
    case "doc":
      buffer = Buffer.from(
        (isHtmlDocument(body) ? sanitizeCanvasHtml(body, { title }) : markdownToSafeHtml(body, { title })).replace(
          "<html",
          '<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"'
        ),
        "utf8"
      );
      break;
    case "xls": {
      const rows = sheetRowsFromContent(body, title);
      const trs = rows.map((r) => `<tr>${r.map((c) => `<td>${xmlEscape(c)}</td>`).join("")}</tr>`).join("");
      buffer = Buffer.from(
        `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="utf-8"></head><body><table>${trs}</table></body></html>`,
        "utf8"
      );
      break;
    }
    case "ppt":
      buffer = Buffer.from(markdownToSafeHtml(body, { title }), "utf8");
      break;
    case "csv":
      buffer = Buffer.from(buildCsv(body, { title }), "utf8");
      break;
    case "tsv":
      buffer = Buffer.from(buildCsv(body, { title, delimiter: "\t" }), "utf8");
      break;
    case "md":
    case "markdown":
      buffer = Buffer.from(body.endsWith("\n") ? body : `${body}\n`, "utf8");
      break;
    case "html":
    case "htm":
      buffer = Buffer.from(
        isHtmlDocument(body) ? sanitizeCanvasHtml(body, { title }) : markdownToSafeHtml(body, { title }),
        "utf8"
      );
      break;
    case "json": {
      let out = body.trim();
      try { out = JSON.stringify(JSON.parse(out), null, 2); } catch {
        out = JSON.stringify({ title, content: body }, null, 2);
      }
      buffer = Buffer.from(`${out}\n`, "utf8");
      break;
    }
    case "rtf": {
      const text = markdownBlocks(body)
        .map((b) => (b.type === "table" ? [b.headers.join(" | "), ...b.rows.map((r) => r.join(" | "))].join("\n") : b.text || ""))
        .join("\n\n");
      const rtfEscape = (s) =>
        String(s).replace(/\\/g, "\\\\").replace(/\{/g, "\\{").replace(/\}/g, "\\}")
          .replace(/[^\x20-\x7E]/g, (ch) => `\\u${ch.charCodeAt(0)}?`)
          .replace(/\n/g, "\\par\n");
      buffer = Buffer.from(
        `{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Helvetica;}}\\f0\\fs22 ${rtfEscape(title)}\\par\\par ${rtfEscape(text)}}`,
        "utf8"
      );
      break;
    }
    default:
      // Code/text/unknown extension: preserve content verbatim.
      buffer = Buffer.from(body, "utf8");
      break;
  }
  return { filename, mimeType, buffer, format: fmt, language };
}

export const KNOWN_FILE_EXTENSION_RE =
  /\.(?:pdf|docx?|xlsx?|pptx?|zip|csv|tsv|txt|md|markdown|json|html?|xml|yaml|yml|rtf|epub|odt|ods|odp|png|jpe?g|webp|gif|svg|mp4|mp3|wav|bin)$/i;

export function stripKnownFileExtension(name = "") {
  return String(name || "").trim().replace(KNOWN_FILE_EXTENSION_RE, "");
}

// Non-AV generated-file MIME types (documents/archives/data). Scripts and
// HTML are only "file" when explicitly an attachment / download path, so
// ordinary page/script responses never bind as generated files.
const GENERATED_FILE_MIME_RE =
  /^(?:application\/(?:pdf|zip|x-zip-compressed|gzip|x-gzip|x-tar|x-7z-compressed|vnd\.rar|x-rar-compressed|msword|vnd\.ms-excel|vnd\.ms-powerpoint|vnd\.openxmlformats-officedocument\.[a-z0-9.-]+|epub\+zip|rtf|sql)|text\/(?:csv))$/i;

export function isGeneratedFileContentType(ct) {
  const clean = String(ct || "").split(";")[0].trim().toLowerCase();
  return GENERATED_FILE_MIME_RE.test(clean);
}

export function isGeneratedFileDownloadUrl(rawUrl) {
  return /googleusercontent\.com\/(?:rd-gg-dl|rd-gg|gg-dl|gg|fife)\/|(?:[a-z0-9-]+\.)?usercontent\.google\.com\/|storage\.(?:googleapis|cloud\.google)\.com\/|docs\.google\.com\/[^?#]*\/export\b|drive\.google\.com\/uc\b[^?#]*export=download/i.test(
    String(rawUrl || "")
  );
}
