/**
 * Client-side Office preview (lazy chunk, no CDN — works from China).
 * docx via mammoth -> semantic HTML; xlsx/pptx via fflate + a small
 * OOXML reader; legacy doc/xls/ppt sniffed (HTML-masquerading files
 * rendered, OLE2 binaries fall back to download). All untrusted HTML
 * is sanitized strictly: no script/style/iframe, no event handlers,
 * images only from blob: URLs created from the archive itself.
 */
import DOMPurify from "dompurify";
import { ensureMammoth, ensureFflate } from "../render/render-vendors.js";

export const PREVIEW_OFFICE_MAX_BYTES = 15 * 1024 * 1024;
export const PREVIEW_OFFICE_MAX_UNZIPPED_BYTES = 30 * 1024 * 1024;
export const PREVIEW_OFFICE_MAX_ENTRIES = 600;
export const PREVIEW_XLSX_MAX_SHEETS = 20;
export const PREVIEW_XLSX_MAX_ROWS = 500;
export const PREVIEW_XLSX_MAX_COLS = 50;
export const PREVIEW_PPTX_MAX_SLIDES = 80;

export class OfficePreviewUnsupported extends Error {
  constructor(reason) { super(reason); this.unsupported = true; this.reason = reason; }
}

const dec = new TextDecoder("utf-8", { fatal: false });

export function sniffOfficeKind(bytes) {
  if (!bytes?.length) return "unknown";
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return "zip";
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return "ole2";
  const head = dec.decode(bytes.slice(0, 512)).replace(/^﻿/, "").trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) return "html";
  if (head.startsWith("{\\rtf")) return "rtf";
  return "unknown";
}

/* ---------- strict HTML sanitization ---------- */

const ALLOWED_TAGS = [
  "h1","h2","h3","h4","h5","h6","p","br","hr","ul","ol","li","blockquote",
  "pre","code","strong","b","em","i","u","s","sub","sup","table","thead",
  "tbody","tfoot","tr","th","td","a","img","span","div","figure","figcaption",
];

export function sanitizeOfficeHtml(html = "") {
  const src = String(html ?? "");
  if (typeof DOMPurify?.sanitize === "function") {
    const clean = DOMPurify.sanitize(src, {
      ALLOWED_TAGS,
      ALLOWED_ATTR: ["href", "src", "alt", "title", "colspan", "rowspan"],
      ALLOW_DATA_ATTR: false,
    });
    // Post-filter URIs: img only blob:, a only https/mailto/#.
    return clean
      .replace(/<img\b[^>]*>/gi, (tag) => {
        const m = tag.match(/\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
        const url = m ? (m[1] ?? m[2] ?? "") : "";
        return /^blob:/i.test(url) ? tag : "";
      })
      .replace(/<a\b([^>]*)>/gi, (tag, attrs) => {
        const m = attrs.match(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
        const url = m ? (m[1] ?? m[2] ?? "") : "";
        const safe = /^(https?:|mailto:|#)/i.test(url) ? url : "#";
        return `<a href="${safe.replace(/"/g, "&quot;")}" target="_blank" rel="noopener noreferrer">`;
      });
  }
  return sanitizeOfficeHtmlFallback(src);
}

/** String fallback (Node/tests, no DOM): same allowlist policy. */
export function sanitizeOfficeHtmlFallback(html = "") {
  let out = String(html ?? "");
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(/<(script|style|iframe|object|embed|form|link|meta|title|head|svg|math|template|noscript)\b[\s\S]*?(?:<\/\1\s*>|\/>)/gi, "");
  out = out.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)((?:\s[^>]*)?)\s*\/?>/g, (tag, name, attrs) => {
    const n = name.toLowerCase();
    if (!ALLOWED_TAGS.includes(n)) return "";
    if (tag.startsWith("</")) return `</${n}>`;
    let keep = "";
    const attrRe = /([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = attrRe.exec(attrs || ""))) {
      const k = m[1].toLowerCase();
      const v = m[2] ?? m[3] ?? "";
      if (k === "colspan" || k === "rowspan") { if (/^\d{1,3}$/.test(v)) keep += ` ${k}="${v}"`; }
      else if (k === "alt" || k === "title") keep += ` ${k}="${v.replace(/"/g, "&quot;")}"`;
      else if (n === "img" && k === "src" && /^blob:/i.test(v)) keep += ` src="${v.replace(/"/g, "&quot;")}"`;
      else if (n === "a" && k === "href" && /^(https?:|mailto:|#)/i.test(v)) keep += ` href="${v.replace(/"/g, "&quot;")}"`;
    }
    if (n === "img" && !/\ssrc=/.test(keep)) return "";
    if (n === "a") keep += ` target="_blank" rel="noopener noreferrer"`;
    return `<${n}${keep}>`;
  });
  return out;
}

/* ---------- tiny XML helpers (no DOMParser dependency) ---------- */

export function xmlUnescape(s = "") {
  return String(s ?? "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const localNameOf = (tag) => String(tag || "").split(":").pop() || "";

function attr(tagAttrs, name) {
  // Match by local name so r:id / id / any-prefix:id all resolve, and a
  // prefixed request (r:embed) matches whatever prefix the producer used.
  const local = escapeRegExp(localNameOf(name));
  const m = String(tagAttrs || "").match(
    new RegExp(`(?:^|\\s)(?:[A-Za-z_][\\w.-]*:)?${local}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`),
  );
  return m ? xmlUnescape(m[1] ?? m[2] ?? "") : "";
}

/**
 * All <tag ...>inner</tag> / <tag .../> for a local name, with any (or no)
 * namespace prefix. Self-closing tags are matched FIRST: the old regex let
 * `[^>]*` swallow the `/` of e.g. <a:t xml:space="preserve"/> and then ate
 * everything up to the next </a:t>, corrupting python-pptx slides.
 * (Non-greedy; same-tag nesting is handled by the tree parser below.)
 */
function elements(xml, tag) {
  const local = escapeRegExp(localNameOf(tag));
  const prefix = "(?:[A-Za-z_][\\w.-]*:)?";
  const out = [];
  const re = new RegExp(
    `<${prefix}${local}(\\s[^>]*?)?\\/>|<${prefix}${local}(\\s(?:[^>]*[^/>])?)?>([\\s\\S]*?)<\\/${prefix}${local}\\s*>`,
    "g",
  );
  let m;
  while ((m = re.exec(xml))) out.push({ attrs: m[1] || m[2] || "", inner: m[3] || "" });
  return out;
}

function textOf(xml, tag) {
  return elements(xml, tag).map((e) => xmlUnescape(e.inner.replace(/<[^>]+>/g, ""))).join("");
}

/** Relationship Id -> { target, type }; handles <Relationship .../> and <Relationship ...></Relationship>. */
function parseRelsDetailed(xml = "") {
  const map = new Map();
  for (const rel of elements(xml, "Relationship")) {
    const id = attr(rel.attrs, "Id");
    if (id) map.set(id, { target: attr(rel.attrs, "Target"), type: attr(rel.attrs, "Type") });
  }
  return map;
}

function parseRels(xml = "") {
  const map = new Map();
  for (const [id, rel] of parseRelsDetailed(xml)) map.set(id, rel.target);
  return map;
}

function resolveTarget(baseDir, target = "") {
  let t = String(target || "").replace(/\\/g, "/");
  if (t.startsWith("/")) return normalizeZipPath(t.slice(1));
  const parts = (baseDir ? baseDir.split("/") : []).filter(Boolean);
  for (const seg of t.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

/* ---------- XML tree (DOMParser in browser, tokenizer fallback) ----------
 * Nodes are { local, attrs: Map<localName, value>, children: [node|string] }
 * so pptx walking is by localName only: p:/a: prefixes, a default namespace
 * (<sld>), or producer-specific prefixes all parse identically. */

function domToTree(node) {
  if (!node) return null;
  if (node.nodeType === 3 || node.nodeType === 4) return node.nodeValue || "";
  if (node.nodeType !== 1) return null;
  const attrs = new Map();
  for (const a of node.attributes || []) {
    const local = a.localName || localNameOf(a.name);
    if (!attrs.has(local)) attrs.set(local, a.value);
  }
  const children = [];
  for (const child of node.childNodes || []) {
    const converted = domToTree(child);
    if (converted !== null && converted !== "") children.push(converted);
  }
  return { local: node.localName || localNameOf(node.tagName), attrs, children };
}

function parseXmlTreeFallback(xml) {
  const root = { local: "#root", attrs: new Map(), children: [] };
  const stack = [root];
  const src = String(xml || "");
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      const text = xmlUnescape(src.slice(i));
      if (text) stack[stack.length - 1].children.push(text);
      break;
    }
    if (lt > i) {
      const text = xmlUnescape(src.slice(i, lt));
      if (text) stack[stack.length - 1].children.push(text);
    }
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      const text = end === -1 ? src.slice(lt + 9) : src.slice(lt + 9, end);
      if (text) stack[stack.length - 1].children.push(text);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<?", lt) || src.startsWith("<!", lt)) {
      const end = src.indexOf(">", lt + 2);
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    // Tag end, respecting quoted attribute values.
    let j = lt + 1;
    let quote = "";
    while (j < src.length) {
      const ch = src[j];
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
      j += 1;
    }
    if (j >= src.length) break;
    const inside = src.slice(lt + 1, j);
    i = j + 1;
    if (inside.startsWith("/")) {
      const local = localNameOf(inside.slice(1).trim());
      // Pop to the matching open tag (tolerates minor malformation).
      for (let k = stack.length - 1; k > 0; k -= 1) {
        if (stack[k].local === local) { stack.length = k; break; }
      }
      continue;
    }
    const selfClosing = /\/\s*$/.test(inside);
    const body = selfClosing ? inside.replace(/\/\s*$/, "") : inside;
    const nameMatch = body.match(/^\s*([^\s/>]+)/);
    if (!nameMatch) continue;
    const attrs = new Map();
    const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let am;
    while ((am = attrRe.exec(body.slice(nameMatch[0].length)))) {
      const local = localNameOf(am[1]);
      if (!attrs.has(local)) attrs.set(local, xmlUnescape(am[2] ?? am[3] ?? ""));
    }
    const node = { local: localNameOf(nameMatch[1]), attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root.children.find((c) => typeof c === "object") || null;
}

export function parseXmlTree(xml) {
  const src = String(xml || "");
  if (!src.trim()) return null;
  if (typeof DOMParser === "function") {
    try {
      const doc = new DOMParser().parseFromString(src, "application/xml");
      if (doc?.documentElement && doc.documentElement.localName !== "parsererror") {
        return domToTree(doc.documentElement);
      }
    } catch { /* fall through to tokenizer */ }
  }
  return parseXmlTreeFallback(src);
}

const treeAttr = (node, name) => node?.attrs?.get(localNameOf(name)) || "";
const childElements = (node) => (node?.children || []).filter((c) => typeof c === "object");

function findDescendant(node, local) {
  if (!node || typeof node !== "object") return null;
  if (node.local === local) return node;
  for (const child of childElements(node)) {
    const found = findDescendant(child, local);
    if (found) return found;
  }
  return null;
}

function descendants(node, local, out = []) {
  if (!node || typeof node !== "object") return out;
  for (const child of childElements(node)) {
    if (child.local === local) out.push(child);
    descendants(child, local, out);
  }
  return out;
}

function treeText(node) {
  if (typeof node === "string") return node;
  return (node?.children || []).map(treeText).join("");
}

/* ---------- zip with caps ---------- */

/** Strip leading ./ and / (and backslashes) from a ZIP entry path. */
export function normalizeZipPath(path = "") {
  let p = String(path || "").replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  while (p.startsWith("/")) p = p.slice(1);
  return p;
}

/**
 * Case-insensitive, normalized lookup into an unzipped files map, so
 * ppt/media/Image1.PNG, ./ppt/slides/slide1.xml, /ppt/... all resolve.
 */
export function officeFileEntry(files, path) {
  if (!files || !path) return undefined;
  const wanted = normalizeZipPath(path).toLowerCase();
  for (const key of Object.keys(files)) {
    if (normalizeZipPath(key).toLowerCase() === wanted) return files[key];
  }
  return undefined;
}

export function unzipOffice(fflate, bytes) {
  let entries = 0;
  let total = 0;
  const files = fflate.unzipSync(bytes, {
    filter(file) {
      entries += 1;
      if (entries > PREVIEW_OFFICE_MAX_ENTRIES) {
        throw new OfficePreviewUnsupported("This document has too many parts to preview safely.");
      }
      const orig = Number(file.originalSize) || 0;
      total += orig;
      if (total > PREVIEW_OFFICE_MAX_UNZIPPED_BYTES) {
        throw new OfficePreviewUnsupported("This document is too large to preview safely.");
      }
      const comp = Number(file.size) || 0;
      if (orig > 1024 * 1024 && comp > 0 && orig / comp > 50) {
        throw new OfficePreviewUnsupported("This document is too large to preview safely.");
      }
      // Only inflate parts we may read (xml/rels + embedded images).
      return /\.(xml|rels|png|jpe?g|gif|webp|bmp)$/i.test(file.name);
    },
  });
  const normalized = {};
  for (const [name, data] of Object.entries(files)) {
    const key = normalizeZipPath(name);
    if (key && !(key in normalized)) normalized[key] = data;
  }
  return normalized;
}

const xmlOf = (files, path) => {
  const data = officeFileEntry(files, path);
  return data ? dec.decode(data) : "";
};

/* ---------- xlsx ---------- */

function colIndex(ref = "") {
  const m = String(ref).match(/^([A-Z]+)/i);
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

const DATE_FMT_IDS = new Set([14,15,16,17,18,19,20,21,22,45,46,47]);

export function parseXlsx(files) {
  const workbook = xmlOf(files, "xl/workbook.xml");
  if (!workbook) throw new OfficePreviewUnsupported("This spreadsheet could not be read.");
  const rels = parseRels(xmlOf(files, "xl/_rels/workbook.xml.rels"));
  const shared = elements(xmlOf(files, "xl/sharedStrings.xml"), "si")
    .map((si) => textOf(si.inner, "t"));
  // date styles: cellXfs -> numFmtId
  const styles = xmlOf(files, "xl/styles.xml");
  const cellXfs = elements(styles, "cellXfs")[0]?.inner || "";
  const dateStyles = elements(cellXfs, "xf").map((xf) => DATE_FMT_IDS.has(Number(attr(xf.attrs, "numFmtId"))));

  const sheetEls = elements(workbook, "sheet").slice(0, PREVIEW_XLSX_MAX_SHEETS);
  const sheets = [];
  let truncated = elements(workbook, "sheet").length > PREVIEW_XLSX_MAX_SHEETS;
  for (const sh of sheetEls) {
    const name = attr(sh.attrs, "name") || "Sheet";
    const rid = attr(sh.attrs, "r:id");
    const target = rels.get(rid) || `worksheets/sheet${sheets.length + 1}.xml`;
    const xml = xmlOf(files, resolveTarget("xl", target));
    const rows = [];
    let sheetTruncated = false;
    for (const rowEl of elements(xml, "row")) {
      if (rows.length >= PREVIEW_XLSX_MAX_ROWS) { sheetTruncated = true; break; }
      const cells = [];
      for (const c of elements(rowEl.inner, "c")) {
        const idx = colIndex(attr(c.attrs, "r"));
        const pos = idx >= 0 ? idx : cells.length;
        if (pos >= PREVIEW_XLSX_MAX_COLS) { sheetTruncated = true; continue; }
        const t = attr(c.attrs, "t");
        const v = textOf(c.inner, "v");
        const formula = textOf(c.inner, "f");
        let value = "";
        if (t === "s") value = shared[Number(v)] ?? "";
        else if (t === "inlineStr") value = textOf(c.inner, "t");
        else if (t === "str" || t === "e") value = v;
        else if (t === "b") value = v === "1" ? "TRUE" : "FALSE";
        else if (v !== "") {
          const num = Number(v);
          const styleIdx = Number(attr(c.attrs, "s"));
          if (Number.isFinite(num) && dateStyles[styleIdx]) {
            const d = new Date(Date.UTC(1899, 11, 30) + num * 86400000);
            value = Number.isNaN(d.getTime()) ? v : d.toISOString().slice(0, 10);
          } else value = v;
        } else if (formula) value = `=${formula}`;
        while (cells.length < pos) cells.push("");
        cells[pos] = value;
      }
      rows.push(cells);
    }
    if (sheetTruncated) truncated = true;
    sheets.push({ name, rows, truncated: sheetTruncated });
  }
  return { sheets, truncated };
}

/* ---------- pptx ---------- */

const isBoldRun = (runNode) => {
  const rPr = childElements(runNode).find((c) => c.local === "rPr");
  const b = treeAttr(rPr, "b").toLowerCase();
  return b === "1" || b === "true" || b === "on";
};

/** Paragraphs of a txBody (or any node containing a:p), in document order. */
function slideParagraphs(container) {
  const paras = [];
  if (!container) return paras;
  // a:p are direct children of txBody; fall back to descendants (tc etc.)
  // without descending into a nested paragraph.
  let pNodes = childElements(container).filter((c) => c.local === "p");
  if (!pNodes.length) pNodes = descendants(container, "p");
  for (const p of pNodes) {
    let text = "";
    let bold = false;
    for (const child of childElements(p)) {
      if (child.local === "r" || child.local === "fld") {
        if (isBoldRun(child)) bold = true;
        const t = childElements(child).find((c) => c.local === "t");
        if (t) text += treeText(t);
      } else if (child.local === "br") {
        text += "\n";
      } else if (child.local === "t") {
        text += treeText(child); // bare a:t outside a run (rare)
      }
    }
    const pPr = childElements(p).find((c) => c.local === "pPr");
    const level = Number(treeAttr(pPr, "lvl")) || 0;
    const trimmed = text.replace(/\n+$/, "");
    if (trimmed.trim()) paras.push({ text: trimmed, bold, level });
  }
  return paras;
}

function placeholderType(shapeNode) {
  const ph = findDescendant(shapeNode, "ph");
  return treeAttr(ph, "type");
}

function slideBlocks(slideRoot, slideRels, slideDir) {
  const blocks = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.local === "AlternateContent") {
      // Choice and Fallback describe the same shape: take exactly one.
      const kids = childElements(node);
      const chosen = kids.find((c) => c.local === "Choice") || kids.find((c) => c.local === "Fallback");
      if (chosen) for (const child of childElements(chosen)) walk(child);
      return;
    }
    if (node.local === "pic") {
      const blip = findDescendant(node, "blip");
      const target = slideRels.get(treeAttr(blip, "embed"))?.target || "";
      if (target) blocks.push({ type: "image", path: resolveTarget(slideDir, target) });
      return;
    }
    if (node.local === "graphicFrame") {
      const tbl = findDescendant(node, "tbl");
      if (tbl) {
        const rows = childElements(tbl)
          .filter((c) => c.local === "tr")
          .map((tr) => childElements(tr)
            .filter((c) => c.local === "tc")
            .map((tc) => slideParagraphs(findDescendant(tc, "txBody") || tc)
              .map((para) => para.text).join("\n")));
        if (rows.length) blocks.push({ type: "table", rows });
        return;
      }
      const paras = slideParagraphs(findDescendant(node, "txBody"));
      if (paras.length) blocks.push({ type: "text", paras });
      return;
    }
    if (node.local === "sp" || node.local === "cxnSp") {
      const phType = placeholderType(node);
      const paras = slideParagraphs(findDescendant(node, "txBody") || node);
      if (paras.length) {
        blocks.push({ type: phType === "title" || phType === "ctrTitle" ? "title" : "text", paras });
      }
      return;
    }
    // grpSp / spTree / cSld / sld and other containers: recurse in order,
    // skipping property subtrees that never contain shapes.
    for (const child of childElements(node)) {
      if (/Pr$/.test(child.local) && child.local !== "txBody") continue;
      walk(child);
    }
  };
  walk(findDescendant(slideRoot, "spTree") || slideRoot);
  return blocks;
}

function slideNotes(notesXml) {
  if (!notesXml) return [];
  const root = parseXmlTree(notesXml);
  if (!root) return [];
  const notes = [];
  const shapes = descendants(root, "sp");
  if (shapes.length) {
    for (const shape of shapes) {
      const phType = placeholderType(shape);
      if (["sldNum", "dt", "ftr", "hdr"].includes(phType)) continue;
      for (const para of slideParagraphs(findDescendant(shape, "txBody") || shape)) {
        notes.push(para.text);
      }
    }
    return notes.filter((t) => t.trim());
  }
  return descendants(root, "p")
    .map((p) => slideParagraphs({ children: [p] })[0]?.text || "")
    .filter((t) => t.trim() && !/^\d+$/.test(t.trim()));
}

export function parsePptx(files) {
  const presRoot = parseXmlTree(xmlOf(files, "ppt/presentation.xml"));
  const rels = parseRelsDetailed(xmlOf(files, "ppt/_rels/presentation.xml.rels"));
  let order = [];
  const sldIdLst = findDescendant(presRoot, "sldIdLst");
  for (const idNode of childElements(sldIdLst).filter((c) => c.local === "sldId")) {
    const target = rels.get(treeAttr(idNode, "id"))?.target || "";
    if (target) order.push(resolveTarget("ppt", target));
  }
  if (!order.length) {
    order = Object.keys(files)
      .map(normalizeZipPath)
      .filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
      .sort((a, b) => Number(a.match(/slide(\d+)/i)[1]) - Number(b.match(/slide(\d+)/i)[1]));
  }
  const total = order.length;
  order = order.slice(0, PREVIEW_PPTX_MAX_SLIDES);
  const slides = order.map((path) => {
    const slideDir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "ppt/slides";
    const slideFile = path.slice(path.lastIndexOf("/") + 1);
    const slideRels = parseRelsDetailed(
      xmlOf(files, `${slideDir}/_rels/${slideFile}.rels`),
    );
    const root = parseXmlTree(xmlOf(files, path));
    const blocks = root ? slideBlocks(root, slideRels, slideDir) : [];
    // Speaker notes: resolve via the slide's notesSlide relationship
    // (the notes part need not share the slide's number), path fallback.
    let notesPath = "";
    for (const rel of slideRels.values()) {
      if (/notesSlide$/i.test(rel.type || "") && rel.target) {
        notesPath = resolveTarget(slideDir, rel.target);
        break;
      }
    }
    if (!notesPath) {
      const num = slideFile.match(/slide(\d+)\.xml$/i)?.[1];
      if (num) notesPath = `ppt/notesSlides/notesSlide${num}.xml`;
    }
    const notes = slideNotes(notesPath ? xmlOf(files, notesPath) : "");
    return { blocks, notes };
  });
  return { slides, total, truncated: total > PREVIEW_PPTX_MAX_SLIDES };
}

/* ---------- renderers ---------- */

function imageMime(path = "") {
  const ext = path.split(".").pop().toLowerCase();
  return { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" }[ext] || "application/octet-stream";
}

/** Infer the OOXML subtype from the archive's main part, if present. */
export function inferOoxmlSubtype(files) {
  if (officeFileEntry(files, "ppt/presentation.xml")) return "pptx";
  if (officeFileEntry(files, "word/document.xml")) return "docx";
  if (officeFileEntry(files, "xl/workbook.xml")) return "xlsx";
  return "";
}

const LEGACY_TO_OOXML = { doc: "docx", xls: "xlsx", ppt: "pptx" };

export async function renderOfficePreview({ subtype, bytes, doc, bodyEl, onObjectUrl, isDestroyed }) {
  const destroyed = () => Boolean(isDestroyed?.());
  if (bytes.length > PREVIEW_OFFICE_MAX_BYTES) {
    throw new OfficePreviewUnsupported("This document is too large to preview.");
  }
  const kind = sniffOfficeKind(bytes);
  let effectiveSubtype = subtype;
  let prefetchedFiles = null;

  if (kind === "html") {
    const text = dec.decode(bytes.slice(0, 1024 * 1024));
    const bodyMatch = text.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    const wrap = doc.createElement("div");
    wrap.className = "gem-att-preview-docx gem-markdown";
    wrap.innerHTML = sanitizeOfficeHtml(bodyMatch ? bodyMatch[1] : text);
    bodyEl.replaceChildren(wrap);
    return;
  }
  if (subtype === "doc" || subtype === "xls" || subtype === "ppt") {
    if (kind === "ole2") {
      throw new OfficePreviewUnsupported("Preview is not available for legacy binary Office documents.");
    }
    if (kind === "html") {
      const text = dec.decode(bytes.slice(0, 1024 * 1024));
      const bodyMatch = text.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
      const wrap = doc.createElement("div");
      wrap.className = "gem-att-preview-docx gem-markdown";
      wrap.innerHTML = sanitizeOfficeHtml(bodyMatch ? bodyMatch[1] : text);
      bodyEl.replaceChildren(wrap);
      return;
    }
    if (kind !== "zip") {
      throw new OfficePreviewUnsupported("Preview is not available for this document.");
    }
    // A real OOXML ZIP served with a legacy .ppt/.doc/.xls name: upgrade
    // to the modern subtype (inferred from the main part when possible)
    // instead of refusing to preview it.
    const fflate = await ensureFflate();
    if (destroyed()) return;
    if (!fflate?.unzipSync) throw new OfficePreviewUnsupported("Preview is not available for this document.");
    try {
      prefetchedFiles = unzipOffice(fflate, bytes);
    } catch (err) {
      if (err?.unsupported) throw err;
      throw new OfficePreviewUnsupported("This document could not be read.");
    }
    if (destroyed()) return;
    effectiveSubtype = inferOoxmlSubtype(prefetchedFiles) || LEGACY_TO_OOXML[subtype];
  }

  if (kind === "ole2") {
    throw new OfficePreviewUnsupported("This document appears to be password-protected or in a legacy format.");
  }
  if (kind !== "zip") {
    throw new OfficePreviewUnsupported("This document could not be read.");
  }

  if (effectiveSubtype === "docx") {
    const mammoth = await ensureMammoth();
    if (destroyed()) return;
    if (!mammoth?.convertToHtml) throw new OfficePreviewUnsupported("Preview is not available for this document.");
    let imageCount = 0;
    const convertImage = mammoth.images?.imgElement
      ? mammoth.images.imgElement(async (image) => {
          imageCount += 1;
          if (imageCount > 50) return { src: "" };
          const buf = await image.read("arraybuffer");
          const url = URL.createObjectURL(new Blob([buf], { type: image.contentType || "image/png" }));
          onObjectUrl?.(url);
          return { src: url, alt: image.altText || "" };
        })
      : undefined;
    let result;
    try {
      result = await mammoth.convertToHtml(
        { arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) },
        convertImage ? { convertImage } : {},
      );
    } catch {
      throw new OfficePreviewUnsupported("This document could not be read.");
    }
    if (destroyed()) return;
    const wrap = doc.createElement("div");
    wrap.className = "gem-att-preview-docx gem-markdown";
    wrap.innerHTML = sanitizeOfficeHtml(result?.value || "");
    if (!wrap.textContent.trim() && !wrap.querySelector?.("img")) {
      throw new OfficePreviewUnsupported("This document has no previewable content.");
    }
    bodyEl.replaceChildren(wrap);
    return;
  }

  let files = prefetchedFiles;
  if (!files) {
    const fflate = await ensureFflate();
    if (destroyed()) return;
    if (!fflate?.unzipSync) throw new OfficePreviewUnsupported("Preview is not available for this document.");
    try {
      files = unzipOffice(fflate, bytes);
    } catch (err) {
      if (err?.unsupported) throw err;
      throw new OfficePreviewUnsupported("This document could not be read.");
    }
    if (destroyed()) return;
  }

  if (effectiveSubtype === "xlsx") {
    const { sheets, truncated } = parseXlsx(files);
    if (!sheets.length) throw new OfficePreviewUnsupported("This spreadsheet has no sheets to preview.");
    const root = doc.createElement("div");
    root.className = "gem-att-preview-xlsx";
    const tableWrap = doc.createElement("div");
    tableWrap.className = "gem-att-preview-table-wrap";
    const renderSheet = (sheet) => {
      tableWrap.replaceChildren();
      const table = doc.createElement("table");
      table.className = "gem-att-preview-table";
      sheet.rows.forEach((cells, ri) => {
        const tr = doc.createElement("tr");
        for (const cell of cells) {
          const td = doc.createElement(ri === 0 ? "th" : "td");
          td.textContent = cell;
          tr.appendChild(td);
        }
        table.appendChild(tr);
      });
      tableWrap.appendChild(table);
    };
    if (sheets.length > 1) {
      const tabs = doc.createElement("div");
      tabs.className = "gem-att-preview-xlsx-tabs";
      tabs.setAttribute("role", "tablist");
      sheets.forEach((sheet, i) => {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "gem-att-preview-xlsx-tab";
        btn.textContent = sheet.name;
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-selected", i === 0 ? "true" : "false");
        btn.addEventListener("click", () => {
          for (const b of tabs.children) b.setAttribute("aria-selected", "false");
          btn.setAttribute("aria-selected", "true");
          renderSheet(sheet);
        });
        tabs.appendChild(btn);
      });
      root.appendChild(tabs);
    }
    renderSheet(sheets[0]);
    root.appendChild(tableWrap);
    if (truncated) {
      const note = doc.createElement("div");
      note.className = "gem-att-preview-note";
      note.textContent = "Showing a preview of this spreadsheet. Download the file for the full content.";
      root.appendChild(note);
    }
    bodyEl.replaceChildren(root);
    return;
  }

  if (effectiveSubtype === "pptx") {
    const { slides, total, truncated } = parsePptx(files);
    if (!slides.length) throw new OfficePreviewUnsupported("This presentation has no slides to preview.");
    const root = doc.createElement("div");
    root.className = "gem-att-preview-pptx";
    slides.forEach((slide, i) => {
      const card = doc.createElement("section");
      card.className = "gem-att-preview-slide";
      const badge = doc.createElement("div");
      badge.className = "gem-att-preview-slide-badge";
      badge.textContent = `${i + 1} / ${total}`;
      card.appendChild(badge);
      for (const block of slide.blocks) {
        if (block.type === "image") {
          const data = officeFileEntry(files, block.path);
          if (!data) continue;
          const url = URL.createObjectURL(new Blob([data], { type: imageMime(block.path) }));
          onObjectUrl?.(url);
          const img = doc.createElement("img");
          img.className = "gem-att-preview-slide-img";
          img.src = url;
          img.alt = "";
          card.appendChild(img);
        } else if (block.type === "table") {
          const wrap = doc.createElement("div");
          wrap.className = "gem-att-preview-table-wrap";
          const table = doc.createElement("table");
          table.className = "gem-att-preview-table";
          block.rows.forEach((cells, ri) => {
            const tr = doc.createElement("tr");
            for (const cell of cells) {
              const td = doc.createElement(ri === 0 ? "th" : "td");
              td.textContent = cell;
              tr.appendChild(td);
            }
            table.appendChild(tr);
          });
          wrap.appendChild(table);
          card.appendChild(wrap);
        } else {
          for (const para of block.paras) {
            const el = doc.createElement(block.type === "title" ? "h3" : "p");
            el.className = block.type === "title" ? "gem-att-preview-slide-title" : "gem-att-preview-slide-text";
            if (para.level) el.style.marginLeft = `${Math.min(para.level, 4) * 16}px`;
            if (para.bold && block.type !== "title") {
              const strong = doc.createElement("strong");
              strong.textContent = para.text;
              el.appendChild(strong);
            } else el.textContent = para.text;
            card.appendChild(el);
          }
        }
      }
      if (slide.notes.length) {
        const details = doc.createElement("details");
        details.className = "gem-att-preview-slide-notes";
        const summary = doc.createElement("summary");
        summary.textContent = "Speaker notes";
        details.appendChild(summary);
        for (const note of slide.notes) {
          const p = doc.createElement("p");
          p.textContent = note;
          details.appendChild(p);
        }
        card.appendChild(details);
      }
      root.appendChild(card);
    });
    if (truncated) {
      const note = doc.createElement("div");
      note.className = "gem-att-preview-note";
      note.textContent = `Showing first ${slides.length} of ${total} slides. Download the file for the full content.`;
      root.appendChild(note);
    }
    bodyEl.replaceChildren(root);
    return;
  }

  throw new OfficePreviewUnsupported("Preview is not available for this document.");
}
