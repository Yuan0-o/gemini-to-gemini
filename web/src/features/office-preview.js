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
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  ) {
    return "zip";
  }
  if (bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return "ole2";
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
      ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|blob):|#)/i,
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
  const src = String(tagAttrs || "");
  // If a qualified name (e.g. "r:id") is requested, match it explicitly first
  // so unprefixed siblings like id="256" cannot shadow r:id="rId2".
  if (String(name || "").includes(":")) {
    const exact = escapeRegExp(String(name));
    const em = src.match(
      new RegExp(`(?:^|\\s)${exact}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`),
    );
    if (em) return xmlUnescape(em[1] ?? em[2] ?? "");
  }
  // Fall back to matching by local name so any producer prefix resolves.
  const local = escapeRegExp(localNameOf(name));
  const m = src.match(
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
    const rawName = String(a.name || "");
    const local = a.localName || localNameOf(rawName);
    if (rawName && rawName !== local && !attrs.has(rawName)) attrs.set(rawName, a.value);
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
      const rawName = am[1];
      const local = localNameOf(rawName);
      const val = xmlUnescape(am[2] ?? am[3] ?? "");
      if (rawName && rawName !== local && !attrs.has(rawName)) attrs.set(rawName, val);
      if (!attrs.has(local)) attrs.set(local, val);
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

const treeAttr = (node, name) => {
  if (!node?.attrs) return "";
  if (node.attrs.has(name)) return node.attrs.get(name) || "";
  return node.attrs.get(localNameOf(name)) || "";
};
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
  const m = String(ref).match(/^\$?([A-Z]+)/i);
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function indexToCol(idx) {
  let n = idx + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function rowIndexFromRef(ref = "") {
  const m = String(ref).match(/^\$?[A-Z]+\$?(\d+)$/i);
  return m ? Number(m[1]) : -1;
}

const DATE_FMT_IDS = new Set([14,15,16,17,18,19,20,21,22,45,46,47]);

function formatExcelDate(num, fallback = "") {
  const d = new Date(Date.UTC(1899, 11, 30) + num * 86400000);
  return Number.isNaN(d.getTime()) ? fallback : d.toISOString().slice(0, 10);
}

function formatFormulaNumber(n) {
  if (!Number.isFinite(n)) return "";
  if (Object.is(n, -0) || Math.abs(n) === 0) return "0";
  return String(Number(n.toPrecision(12)));
}

/**
 * Translate relative cell references in an Excel shared formula from its master
 * cell (masterCol, masterRow) to a slave cell offset by (dCol, dRow).
 * Respects $ absolute locks and skips string literals and quoted sheet names.
 */
function shiftSharedFormula(formula, dCol, dRow) {
  if (dCol === 0 && dRow === 0) return formula;
  const src = String(formula || "");
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    // Skip double-quoted string literals ("...")
    if (ch === '"') {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    // Skip single-quoted sheet names ('Sheet 1'!)
    if (ch === "'") {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "'") {
          if (src[j + 1] === "'") { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    const prev = i > 0 ? src[i - 1] : "";
    if (!/[A-Za-z0-9_.]/.test(prev)) {
      const m = src.slice(i).match(/^(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])/);
      if (m) {
        const [, colAbs, colStr, rowAbs, rowStr] = m;
        const c0 = colIndex(colStr);
        const r0 = Number(rowStr);
        // Guard against unquoted sheet name prefixes like Sheet1!A1
        const after = src[i + m[0].length];
        if (after !== "!") {
          const nc = colAbs ? c0 : c0 + dCol;
          const nr = rowAbs ? r0 : r0 + dRow;
          if (nc >= 0 && nr >= 1) {
            out += `${colAbs}${indexToCol(nc)}${rowAbs}${nr}`;
            i += m[0].length;
            continue;
          }
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

class FormulaEvalError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function tokenizeFormula(expr) {
  const s = String(expr || "").trim().replace(/^=/, "");
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    // String literal
    if (ch === '"') {
      let val = "";
      i += 1;
      let closed = false;
      while (i < s.length) {
        if (s[i] === '"') {
          if (s[i + 1] === '"') { val += '"'; i += 2; continue; }
          closed = true;
          i += 1;
          break;
        }
        val += s[i];
        i += 1;
      }
      if (!closed) throw new FormulaEvalError("SYNTAX");
      tokens.push({ type: "str", value: val });
      continue;
    }
    // Quoted sheet name ('Sheet 1'!)
    if (ch === "'") {
      let name = "";
      i += 1;
      let closed = false;
      while (i < s.length) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") { name += "'"; i += 2; continue; }
          closed = true;
          i += 1;
          break;
        }
        name += s[i];
        i += 1;
      }
      if (!closed || s[i] !== "!") throw new FormulaEvalError("SYNTAX");
      i += 1; // consume '!'
      tokens.push({ type: "sheet", value: name });
      continue;
    }
    // Number literal
    if (/\d/.test(ch) || (ch === "." && /\d/.test(s[i + 1] || ""))) {
      const m = s.slice(i).match(/^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/);
      if (!m) throw new FormulaEvalError("SYNTAX");
      tokens.push({ type: "num", value: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    // Multi-char comparison operators
    const two = s.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "<>") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if ("=<>+-*/^&%".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    if ("(),:".includes(ch)) {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    // Identifier, cell ref, boolean, or unquoted sheet name
    if (/[A-Za-z_$]/.test(ch)) {
      const m = s.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_.$]*/);
      const raw = m[0];
      i += raw.length;
      if (s[i] === "!") {
        i += 1;
        tokens.push({ type: "sheet", value: raw });
        continue;
      }
      if (s[i] === "(") {
        tokens.push({ type: "func", value: raw.toUpperCase() });
        continue;
      }
      const upper = raw.toUpperCase();
      if (upper === "TRUE" || upper === "FALSE") {
        tokens.push({ type: "bool", value: upper === "TRUE" });
        continue;
      }
      if (/^\$?[A-Z]{1,3}\$?\d+$/.test(upper)) {
        const c = colIndex(upper);
        const r = rowIndexFromRef(upper);
        if (c >= 0 && r >= 1) {
          tokens.push({ type: "cell", col: c, row: r });
          continue;
        }
      }
      throw new FormulaEvalError("UNSUPPORTED");
    }
    throw new FormulaEvalError("SYNTAX");
  }
  return tokens;
}

const EXCEL_EMPTY = { kind: "empty", value: "" };

function toNumber(v) {
  if (v === EXCEL_EMPTY || v === null || v === undefined) return 0;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string") {
    const t = v.trim();
    if (!t) return 0;
    const n = Number(t);
    if (Number.isFinite(n)) return n;
  }
  throw new FormulaEvalError("VALUE");
}

function toBool(v) {
  if (v === EXCEL_EMPTY || v === null || v === undefined) return false;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const u = v.trim().toUpperCase();
    if (u === "TRUE") return true;
    if (u === "FALSE" || u === "") return false;
  }
  throw new FormulaEvalError("VALUE");
}

function toText(v) {
  if (v === EXCEL_EMPTY || v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") return formatFormulaNumber(v);
  return String(v);
}

function compareExcel(a, b, op) {
  const norm = (x) => (x === EXCEL_EMPTY ? "" : x);
  const av = norm(a);
  const bv = norm(b);
  let cmp;
  if (typeof av === "number" && typeof bv === "number") {
    cmp = av === bv ? 0 : av < bv ? -1 : 1;
  } else if (typeof av === "boolean" && typeof bv === "boolean") {
    cmp = av === bv ? 0 : av ? 1 : -1;
  } else if (typeof av === "string" && typeof bv === "string") {
    const al = av.toLowerCase();
    const bl = bv.toLowerCase();
    cmp = al === bl ? 0 : al < bl ? -1 : 1;
  } else if (a === EXCEL_EMPTY && typeof bv === "number") {
    cmp = 0 === bv ? 0 : 0 < bv ? -1 : 1;
  } else if (b === EXCEL_EMPTY && typeof av === "number") {
    cmp = av === 0 ? 0 : av < 0 ? -1 : 1;
  } else if (a === EXCEL_EMPTY && typeof bv === "boolean") {
    cmp = false === bv ? 0 : -1;
  } else if (b === EXCEL_EMPTY && typeof av === "boolean") {
    cmp = av === false ? 0 : 1;
  } else {
    // Excel type ordering: number < string < boolean
    const rank = (x) => (typeof x === "number" ? 0 : typeof x === "string" ? 1 : 2);
    cmp = rank(av) - rank(bv);
  }
  switch (op) {
    case "=": return cmp === 0;
    case "<>": return cmp !== 0;
    case "<": return cmp < 0;
    case "<=": return cmp <= 0;
    case ">": return cmp > 0;
    case ">=": return cmp >= 0;
    default: throw new FormulaEvalError("SYNTAX");
  }
}

function excelRound(num, digits = 0) {
  const d = Math.trunc(digits);
  const factor = Math.pow(10, d);
  if (!Number.isFinite(factor) || factor === 0) return 0;
  const scaled = Math.abs(num) * factor;
  // Tiny epsilon counters binary float drift like 1.005 * 100 = 100.49999999999999
  const rounded = Math.floor(scaled + 0.5 + 1e-12) / factor;
  return num < 0 ? -rounded : rounded;
}

function matchCriteria(val, criteria) {
  if (typeof criteria === "string") {
    const m = criteria.match(/^(<=|>=|<>|=|<|>)(.*)$/);
    if (m) {
      const [, op, rhsRaw] = m;
      const rhsTrim = rhsRaw.trim();
      const rhsNum = rhsTrim !== "" && Number.isFinite(Number(rhsTrim)) ? Number(rhsTrim) : rhsRaw;
      return compareExcel(val, rhsNum, op);
    }
    return compareExcel(val, criteria, "=");
  }
  return compareExcel(val, criteria, "=");
}

/**
 * Evaluate missing-result formulas across all parsed workbook sheets.
 * Saved <v> values are kept as-is; unresolved/circular formulas remain
 * as formula text and are recorded in sheet.formulaFallbacks.
 */
function evaluateWorkbookFormulas(sheetModels, dateStyles) {
  const sheetByLowerName = new Map();
  sheetModels.forEach((sm, idx) => {
    const key = sm.name.toLowerCase();
    if (!sheetByLowerName.has(key)) sheetByLowerName.set(key, idx);
  });

  const visiting = new Set();
  const memo = new Map();

  const resolveSheetIdx = (sheetName, currentSheetIdx) => {
    if (sheetName === null || sheetName === undefined) return currentSheetIdx;
    const idx = sheetByLowerName.get(String(sheetName).toLowerCase());
    if (idx === undefined) throw new FormulaEvalError("REF");
    return idx;
  };

  const evalCell = (sheetIdx, col, row) => {
    const key = `${sheetIdx}:${col}:${row}`;
    if (memo.has(key)) {
      const cached = memo.get(key);
      if (!cached.ok) throw new FormulaEvalError(cached.code);
      return cached.value;
    }
    const sm = sheetModels[sheetIdx];
    const cell = sm?.cellMap.get(`${col},${row}`);
    if (!cell) return EXCEL_EMPTY;
    if (!cell.needsEval) return cell.rawValue;
    if (visiting.has(key)) throw new FormulaEvalError("CYCLE");
    visiting.add(key);
    try {
      const value = evalFormulaExpression(cell.formula, sheetIdx);
      memo.set(key, { ok: true, value });
      return value;
    } catch (err) {
      const code = err?.code || "UNSUPPORTED";
      memo.set(key, { ok: false, code });
      throw new FormulaEvalError(code);
    } finally {
      visiting.delete(key);
    }
  };

  const iterRangeValues = (sheetIdx, c1, r1, c2, r2) => {
    const minC = Math.min(c1, c2);
    const maxC = Math.max(c1, c2);
    const minR = Math.min(r1, r2);
    const maxR = Math.max(r1, r2);
    const sm = sheetModels[sheetIdx];
    if (!sm) throw new FormulaEvalError("REF");
    const out = [];
    const area = (maxC - minC + 1) * (maxR - minR + 1);
    if (area <= 10000) {
      for (let r = minR; r <= maxR; r += 1) {
        for (let c = minC; c <= maxC; c += 1) {
          if (sm.cellMap.has(`${c},${r}`)) out.push(evalCell(sheetIdx, c, r));
          else out.push(EXCEL_EMPTY);
        }
      }
      return out;
    }
    // Large range: scan populated cells within bounds in row-major order.
    const hits = [];
    for (const cell of sm.cellMap.values()) {
      if (cell.col >= minC && cell.col <= maxC && cell.row >= minR && cell.row <= maxR) {
        hits.push(cell);
      }
    }
    hits.sort((a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col));
    for (const cell of hits) out.push(evalCell(sheetIdx, cell.col, cell.row));
    return out;
  };

  const evalFormulaExpression = (formula, currentSheetIdx) => {
    const tokens = tokenizeFormula(formula);
    if (!tokens.length) throw new FormulaEvalError("SYNTAX");
    let pos = 0;
    const peek = (off = 0) => tokens[pos + off];
    const consume = () => tokens[pos++];

    const parseComparison = () => {
      let left = parseConcat();
      while (peek()?.type === "op" && ["=", "<>", "<", "<=", ">", ">="].includes(peek().value)) {
        const op = consume().value;
        const right = parseConcat();
        left = compareExcel(left, right, op);
      }
      return left;
    };

    const parseConcat = () => {
      let left = parseAddSub();
      while (peek()?.type === "op" && peek().value === "&") {
        consume();
        const right = parseAddSub();
        left = toText(left) + toText(right);
      }
      return left;
    };

    const parseAddSub = () => {
      let left = parseMulDiv();
      while (peek()?.type === "op" && (peek().value === "+" || peek().value === "-")) {
        const op = consume().value;
        const right = parseMulDiv();
        const a = toNumber(left);
        const b = toNumber(right);
        left = op === "+" ? a + b : a - b;
      }
      return left;
    };

    const parseMulDiv = () => {
      let left = parsePower();
      while (peek()?.type === "op" && (peek().value === "*" || peek().value === "/")) {
        const op = consume().value;
        const right = parsePower();
        const a = toNumber(left);
        const b = toNumber(right);
        if (op === "/") {
          if (b === 0) throw new FormulaEvalError("DIV0");
          left = a / b;
        } else {
          left = a * b;
        }
      }
      return left;
    };

    const parsePower = () => {
      let base = parseUnary();
      if (peek()?.type === "op" && peek().value === "^") {
        consume();
        const exp = parsePower();
        const res = Math.pow(toNumber(base), toNumber(exp));
        if (!Number.isFinite(res)) throw new FormulaEvalError("NUM");
        return res;
      }
      return base;
    };

    const parseUnary = () => {
      if (peek()?.type === "op" && (peek().value === "+" || peek().value === "-")) {
        const op = consume().value;
        const v = toNumber(parseUnary());
        return op === "-" ? -v : v;
      }
      let val = parsePrimary();
      while (peek()?.type === "op" && peek().value === "%") {
        consume();
        val = toNumber(val) / 100;
      }
      return val;
    };

    // Parse a function argument without evaluating it yet when inside IF/IFERROR
    // or when it is a range.
    const skipBalancedArg = () => {
      const start = pos;
      let depth = 0;
      while (pos < tokens.length) {
        const t = tokens[pos];
        if (t.type === "(") depth += 1;
        else if (t.type === ")") {
          if (depth === 0) break;
          depth -= 1;
        } else if (t.type === "," && depth === 0) {
          break;
        }
        pos += 1;
      }
      return { start, end: pos };
    };

    const parseArgItem = () => {
      // Check for range: [sheet!]cell : [sheet!]cell
      const saved = pos;
      let sheetName = null;
      if (peek()?.type === "sheet") sheetName = consume().value;
      if (peek()?.type === "cell" && peek(1)?.type === ":") {
        const startCell = consume();
        consume(); // ':'
        if (peek()?.type === "sheet") consume(); // optional repeated sheet name
        if (peek()?.type === "cell") {
          const endCell = consume();
          const sIdx = resolveSheetIdx(sheetName, currentSheetIdx);
          return { __range: true, sheetIdx: sIdx, c1: startCell.col, r1: startCell.row, c2: endCell.col, r2: endCell.row };
        }
      }
      pos = saved;
      return { __range: false, value: parseComparison() };
    };

    const collectNumbers = (args) => {
      const nums = [];
      for (const arg of args) {
        if (arg.__range) {
          for (const v of iterRangeValues(arg.sheetIdx, arg.c1, arg.r1, arg.c2, arg.r2)) {
            if (typeof v === "number" && Number.isFinite(v)) nums.push(v);
          }
        } else if (arg.value !== EXCEL_EMPTY) {
          if (typeof arg.value === "number" && Number.isFinite(arg.value)) nums.push(arg.value);
          else if (typeof arg.value === "boolean") nums.push(arg.value ? 1 : 0);
          else if (typeof arg.value === "string" && arg.value.trim() !== "" && Number.isFinite(Number(arg.value))) {
            nums.push(Number(arg.value));
          }
        }
      }
      return nums;
    };

    const evalFunc = (name) => {
      if (consume()?.type !== "(") throw new FormulaEvalError("SYNTAX");

      // Lazy short-circuit functions: IF, IFERROR
      if (name === "IF") {
        const cond = parseComparison();
        if (consume()?.type !== ",") throw new FormulaEvalError("SYNTAX");
        const trueSlice = skipBalancedArg();
        let falseSlice = null;
        if (peek()?.type === ",") {
          consume();
          falseSlice = skipBalancedArg();
        }
        if (consume()?.type !== ")") throw new FormulaEvalError("SYNTAX");
        const branch = toBool(cond) ? trueSlice : falseSlice;
        if (!branch) return false;
        const savedPos = pos;
        const savedEnd = tokens.length;
        const sub = tokens.slice(branch.start, branch.end);
        if (!sub.length) return EXCEL_EMPTY;
        const subRes = evalSubTokens(sub);
        pos = savedPos;
        void savedEnd;
        return subRes;
      }

      if (name === "IFERROR") {
        const valSlice = skipBalancedArg();
        if (consume()?.type !== ",") throw new FormulaEvalError("SYNTAX");
        const fallbackSlice = skipBalancedArg();
        if (consume()?.type !== ")") throw new FormulaEvalError("SYNTAX");
        try {
          return evalSubTokens(tokens.slice(valSlice.start, valSlice.end));
        } catch (err) {
          if (err?.code === "CYCLE") throw err;
          return evalSubTokens(tokens.slice(fallbackSlice.start, fallbackSlice.end));
        }
      }

      const args = [];
      if (peek()?.type !== ")") {
        for (;;) {
          if (peek()?.type === "," || peek()?.type === ")") {
            args.push({ __range: false, value: EXCEL_EMPTY });
          } else {
            args.push(parseArgItem());
          }
          if (peek()?.type === ",") { consume(); continue; }
          break;
        }
      }
      if (consume()?.type !== ")") throw new FormulaEvalError("SYNTAX");

      const scalar = (idx, def) => {
        if (idx >= args.length) return def;
        if (args[idx].__range) throw new FormulaEvalError("VALUE");
        return args[idx].value;
      };

      switch (name) {
        case "SUM": {
          let sum = 0;
          for (const n of collectNumbers(args)) sum += n;
          return sum;
        }
        case "AVERAGE": {
          const nums = collectNumbers(args);
          if (!nums.length) throw new FormulaEvalError("DIV0");
          let sum = 0;
          for (const n of nums) sum += n;
          return sum / nums.length;
        }
        case "MIN": {
          const nums = collectNumbers(args);
          return nums.length ? Math.min(...nums) : 0;
        }
        case "MAX": {
          const nums = collectNumbers(args);
          return nums.length ? Math.max(...nums) : 0;
        }
        case "COUNT":
          return collectNumbers(args).length;
        case "COUNTA": {
          let count = 0;
          for (const arg of args) {
            if (arg.__range) {
              for (const v of iterRangeValues(arg.sheetIdx, arg.c1, arg.r1, arg.c2, arg.r2)) {
                if (v !== EXCEL_EMPTY && v !== "") count += 1;
              }
            } else if (arg.value !== EXCEL_EMPTY && arg.value !== "") {
              count += 1;
            }
          }
          return count;
        }
        case "ROUND": {
          if (args.length < 1 || args.length > 2) throw new FormulaEvalError("SYNTAX");
          return excelRound(toNumber(scalar(0, 0)), toNumber(scalar(1, 0)));
        }
        case "ROUNDUP": {
          const n = toNumber(scalar(0, 0));
          const d = Math.trunc(toNumber(scalar(1, 0)));
          const f = Math.pow(10, d);
          return (n < 0 ? -1 : 1) * Math.ceil(Math.abs(n) * f - 1e-12) / f;
        }
        case "ROUNDDOWN": {
          const n = toNumber(scalar(0, 0));
          const d = Math.trunc(toNumber(scalar(1, 0)));
          const f = Math.pow(10, d);
          return (n < 0 ? -1 : 1) * Math.floor(Math.abs(n) * f + 1e-12) / f;
        }
        case "ABS":
          if (args.length !== 1) throw new FormulaEvalError("SYNTAX");
          return Math.abs(toNumber(scalar(0, 0)));
        case "INT":
          if (args.length !== 1) throw new FormulaEvalError("SYNTAX");
          return Math.floor(toNumber(scalar(0, 0)));
        case "SQRT": {
          const n = toNumber(scalar(0, 0));
          if (n < 0) throw new FormulaEvalError("NUM");
          return Math.sqrt(n);
        }
        case "POWER": {
          const res = Math.pow(toNumber(scalar(0, 0)), toNumber(scalar(1, 1)));
          if (!Number.isFinite(res)) throw new FormulaEvalError("NUM");
          return res;
        }
        case "MOD": {
          const a = toNumber(scalar(0, 0));
          const b = toNumber(scalar(1, 0));
          if (b === 0) throw new FormulaEvalError("DIV0");
          return a - b * Math.floor(a / b);
        }
        case "PRODUCT": {
          const nums = collectNumbers(args);
          if (!nums.length) return 0;
          return nums.reduce((acc, n) => acc * n, 1);
        }
        case "MEDIAN": {
          const nums = collectNumbers(args).sort((a, b) => a - b);
          if (!nums.length) throw new FormulaEvalError("NUM");
          const mid = Math.floor(nums.length / 2);
          return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
        }
        case "AND": {
          let saw = false;
          for (const arg of args) {
            const vals = arg.__range
              ? iterRangeValues(arg.sheetIdx, arg.c1, arg.r1, arg.c2, arg.r2)
              : [arg.value];
            for (const v of vals) {
              if (v === EXCEL_EMPTY || (arg.__range && typeof v === "string")) continue;
              saw = true;
              if (!toBool(v)) return false;
            }
          }
          if (!saw) throw new FormulaEvalError("VALUE");
          return true;
        }
        case "OR": {
          let saw = false;
          for (const arg of args) {
            const vals = arg.__range
              ? iterRangeValues(arg.sheetIdx, arg.c1, arg.r1, arg.c2, arg.r2)
              : [arg.value];
            for (const v of vals) {
              if (v === EXCEL_EMPTY || (arg.__range && typeof v === "string")) continue;
              saw = true;
              if (toBool(v)) return true;
            }
          }
          if (!saw) throw new FormulaEvalError("VALUE");
          return false;
        }
        case "NOT":
          if (args.length !== 1) throw new FormulaEvalError("SYNTAX");
          return !toBool(scalar(0, false));
        case "LEN":
          if (args.length !== 1) throw new FormulaEvalError("SYNTAX");
          return toText(scalar(0, "")).length;
        case "CONCAT":
        case "CONCATENATE": {
          let out = "";
          for (const arg of args) {
            if (arg.__range) {
              for (const v of iterRangeValues(arg.sheetIdx, arg.c1, arg.r1, arg.c2, arg.r2)) {
                out += toText(v);
              }
            } else {
              out += toText(arg.value);
            }
          }
          return out;
        }
        case "COUNTIF": {
          if (args.length !== 2 || !args[0].__range) throw new FormulaEvalError("UNSUPPORTED");
          const crit = scalar(1, "");
          let count = 0;
          for (const v of iterRangeValues(args[0].sheetIdx, args[0].c1, args[0].r1, args[0].c2, args[0].r2)) {
            if (v !== EXCEL_EMPTY && matchCriteria(v, crit)) count += 1;
          }
          return count;
        }
        case "SUMIF": {
          if (args.length < 2 || args.length > 3 || !args[0].__range) throw new FormulaEvalError("UNSUPPORTED");
          const crit = scalar(1, "");
          const condVals = iterRangeValues(args[0].sheetIdx, args[0].c1, args[0].r1, args[0].c2, args[0].r2);
          const sumVals = args[2]?.__range
            ? iterRangeValues(args[2].sheetIdx, args[2].c1, args[2].r1, args[2].c2, args[2].r2)
            : condVals;
          let sum = 0;
          for (let k = 0; k < condVals.length; k += 1) {
            if (condVals[k] !== EXCEL_EMPTY && matchCriteria(condVals[k], crit)) {
              const sv = sumVals[k];
              if (typeof sv === "number" && Number.isFinite(sv)) sum += sv;
            }
          }
          return sum;
        }
        default:
          throw new FormulaEvalError("UNSUPPORTED");
      }
    };

    const parsePrimary = () => {
      const tok = peek();
      if (!tok) throw new FormulaEvalError("SYNTAX");
      if (tok.type === "num" || tok.type === "str" || tok.type === "bool") {
        consume();
        return tok.value;
      }
      if (tok.type === "(") {
        consume();
        const val = parseComparison();
        if (consume()?.type !== ")") throw new FormulaEvalError("SYNTAX");
        return val;
      }
      if (tok.type === "func") {
        consume();
        return evalFunc(tok.value);
      }
      if (tok.type === "sheet") {
        const sheetName = consume().value;
        const cellTok = consume();
        if (!cellTok || cellTok.type !== "cell") throw new FormulaEvalError("SYNTAX");
        const sIdx = resolveSheetIdx(sheetName, currentSheetIdx);
        return evalCell(sIdx, cellTok.col, cellTok.row);
      }
      if (tok.type === "cell") {
        consume();
        return evalCell(currentSheetIdx, tok.col, tok.row);
      }
      throw new FormulaEvalError("SYNTAX");
    };

    const evalSubTokens = (subTokens) => {
      if (!subTokens.length) throw new FormulaEvalError("SYNTAX");
      const prevTokens = tokens;
      const prevPos = pos;
      // Local mini-evaluator over subTokens via temporary closure swap
      const savedLen = prevTokens.length;
      const savedCopy = prevTokens.slice();
      prevTokens.length = 0;
      prevTokens.push(...subTokens);
      pos = 0;
      try {
        const val = parseComparison();
        if (pos !== prevTokens.length) throw new FormulaEvalError("SYNTAX");
        return val;
      } finally {
        prevTokens.length = 0;
        prevTokens.push(...savedCopy);
        pos = prevPos;
        void savedLen;
      }
    };

    const result = parseComparison();
    if (pos !== tokens.length) throw new FormulaEvalError("SYNTAX");
    return result;
  };

  sheetModels.forEach((sm, sheetIdx) => {
    for (const cell of sm.displayFormulaCells) {
      try {
        const val = evalCell(sheetIdx, cell.col, cell.row);
        let formatted;
        if (val === EXCEL_EMPTY) {
          formatted = "";
        } else if (typeof val === "boolean") {
          formatted = val ? "TRUE" : "FALSE";
        } else if (typeof val === "number") {
          formatted = dateStyles[cell.styleIdx]
            ? formatExcelDate(val, formatFormulaNumber(val))
            : formatFormulaNumber(val);
        } else {
          formatted = String(val);
        }
        sm.rows[cell.displayRowIdx][cell.col] = formatted;
      } catch {
        // Unresolved / circular / unsupported formula: show formula text greyed out.
        sm.rows[cell.displayRowIdx][cell.col] = `=${cell.formula}`;
        sm.formulaFallbacks.add(`${cell.displayRowIdx}:${cell.col}`);
      }
    }
  });
}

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
  const sheetModels = [];
  let truncated = elements(workbook, "sheet").length > PREVIEW_XLSX_MAX_SHEETS;
  const MAX_FORMULA_INDEX_ROWS = 2000;

  for (const sh of sheetEls) {
    const name = attr(sh.attrs, "name") || "Sheet";
    const rid = attr(sh.attrs, "r:id");
    const target = rels.get(rid) || `worksheets/sheet${sheetModels.length + 1}.xml`;
    const xml = xmlOf(files, resolveTarget("xl", target));
    const rows = [];
    const cellMap = new Map();
    const sharedFormulas = new Map();
    const displayFormulaCells = [];
    const formulaFallbacks = new Set();
    let sheetTruncated = false;
    let lastRowNum = 0;

    for (const rowEl of elements(xml, "row")) {
      const explicitRowNum = Number(attr(rowEl.attrs, "r"));
      const rowNum = Number.isInteger(explicitRowNum) && explicitRowNum > 0 ? explicitRowNum : lastRowNum + 1;
      lastRowNum = rowNum;

      const withinDisplay = rows.length < PREVIEW_XLSX_MAX_ROWS;
      if (!withinDisplay) {
        sheetTruncated = true;
        if (rowNum > MAX_FORMULA_INDEX_ROWS) break;
      }

      const displayRowIdx = rows.length;
      const cells = withinDisplay ? [] : null;
      let nextCol = 0;

      for (const c of elements(rowEl.inner, "c")) {
        const cellRef = attr(c.attrs, "r");
        const idx = colIndex(cellRef);
        const pos = idx >= 0 ? idx : nextCol;
        nextCol = pos + 1;
        const cRowNum = rowIndexFromRef(cellRef);
        const actualRow = cRowNum > 0 ? cRowNum : rowNum;

        const inDisplayCols = withinDisplay && pos < PREVIEW_XLSX_MAX_COLS;
        if (withinDisplay && pos >= PREVIEW_XLSX_MAX_COLS) sheetTruncated = true;

        const t = attr(c.attrs, "t");
        const v = textOf(c.inner, "v");
        const fEl = elements(c.inner, "f")[0] || null;
        let formula = fEl ? xmlUnescape(fEl.inner.replace(/<[^>]+>/g, "")).trim() : "";
        if (fEl) {
          const fType = attr(fEl.attrs, "t");
          const si = attr(fEl.attrs, "si");
          if (fType === "shared" && si !== "") {
            if (formula) {
              sharedFormulas.set(si, { formula, masterCol: pos, masterRow: actualRow });
            } else if (sharedFormulas.has(si)) {
              const master = sharedFormulas.get(si);
              formula = shiftSharedFormula(
                master.formula,
                pos - master.masterCol,
                actualRow - master.masterRow,
              );
            }
          }
        }
        const styleIdx = Number(attr(c.attrs, "s"));

        let value = "";
        let rawValue = EXCEL_EMPTY;
        let needsEval = false;

        if (t === "s") {
          value = shared[Number(v)] ?? "";
          rawValue = value;
        } else if (t === "inlineStr") {
          value = textOf(c.inner, "t");
          rawValue = value;
        } else if (t === "b") {
          value = v === "1" ? "TRUE" : "FALSE";
          rawValue = v === "1";
        } else if (t === "e" && v !== "") {
          value = v;
          rawValue = v;
        } else if (t === "str" && v !== "") {
          value = v;
          rawValue = v;
        } else if (v !== "") {
          const num = Number(v);
          if (Number.isFinite(num)) {
            rawValue = num;
            value = dateStyles[styleIdx] ? formatExcelDate(num, v) : v;
          } else {
            rawValue = v;
            value = v;
          }
        } else if (formula) {
          needsEval = true;
          value = `=${formula}`;
        }

        const cellEntry = {
          col: pos,
          row: actualRow,
          rawValue,
          formula,
          needsEval,
          styleIdx,
          displayRowIdx,
        };
        cellMap.set(`${pos},${actualRow}`, cellEntry);

        if (inDisplayCols) {
          while (cells.length < pos) cells.push("");
          cells[pos] = value;
          if (needsEval) displayFormulaCells.push(cellEntry);
        }
      }
      if (withinDisplay) rows.push(cells);
    }
    if (sheetTruncated) truncated = true;
    sheetModels.push({ name, rows, truncated: sheetTruncated, cellMap, displayFormulaCells, formulaFallbacks });
  }

  evaluateWorkbookFormulas(sheetModels, dateStyles);

  const sheets = sheetModels.map(({ name, rows, truncated: sheetTruncated, formulaFallbacks }) => ({
    name,
    rows,
    truncated: sheetTruncated,
    formulaFallbacks,
  }));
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
  const walkInto = (node, targetBlocks) => {
    if (!node || typeof node !== "object") return;
    if (node.local === "AlternateContent") {
      // Choice and Fallback describe the same shape: try Choice first; if it
      // yields nothing (e.g. an unsupported PowerPoint extension), use Fallback.
      const kids = childElements(node);
      const choice = kids.find((c) => c.local === "Choice");
      const fallback = kids.find((c) => c.local === "Fallback");
      const before = targetBlocks.length;
      if (choice) for (const child of childElements(choice)) walkInto(child, targetBlocks);
      if (targetBlocks.length === before && fallback) {
        for (const child of childElements(fallback)) walkInto(child, targetBlocks);
      }
      return;
    }
    if (node.local === "pic") {
      const blip = findDescendant(node, "blip");
      const rid = treeAttr(blip, "r:embed") || treeAttr(blip, "embed");
      const target = slideRels.get(rid)?.target || "";
      if (target) targetBlocks.push({ type: "image", path: resolveTarget(slideDir, target) });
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
        if (rows.length) targetBlocks.push({ type: "table", rows });
        return;
      }
      const paras = slideParagraphs(findDescendant(node, "txBody") || node);
      if (paras.length) targetBlocks.push({ type: "text", paras });
      return;
    }
    if (node.local === "sp" || node.local === "cxnSp") {
      const phType = placeholderType(node);
      const paras = slideParagraphs(findDescendant(node, "txBody") || node);
      if (paras.length) {
        targetBlocks.push({ type: phType === "title" || phType === "ctrTitle" ? "title" : "text", paras });
      }
      return;
    }
    // grpSp / spTree / cSld / sld and other containers: recurse in order,
    // skipping property subtrees that never contain shapes.
    for (const child of childElements(node)) {
      if (/Pr$/.test(child.local) && child.local !== "txBody") continue;
      walkInto(child, targetBlocks);
    }
  };
  walkInto(findDescendant(slideRoot, "spTree") || slideRoot, blocks);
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
    let rid = treeAttr(idNode, "r:id");
    if (!rid || !rels.has(rid)) {
      // Match any namespaced relationship id attribute (e.g. ns0:id) present in rels.
      rid = "";
      for (const [k, v] of idNode.attrs || []) {
        if (localNameOf(k) === "id" && rels.has(v)) { rid = v; break; }
      }
    }
    const target = rels.get(rid)?.target || "";
    if (target) order.push(resolveTarget("ppt", target));
  }
  if (!order.length) {
    order = Object.keys(files)
      .map(normalizeZipPath)
      .filter((p) => /^ppt\/slides\/[^/]+\.xml$/i.test(p))
      .sort((a, b) => {
        const na = Number(a.match(/(\d+)\.xml$/i)?.[1] ?? Number.MAX_SAFE_INTEGER);
        const nb = Number(b.match(/(\d+)\.xml$/i)?.[1] ?? Number.MAX_SAFE_INTEGER);
        return na !== nb ? na - nb : a.localeCompare(b);
      });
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

/** Lightweight OOXML word/document.xml fallback if mammoth fails or misses textboxes. */
function escapeHtmlText(s = "") {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function parseDocxFallbackHtml(files, { onObjectUrl } = {}) {
  const docXml = xmlOf(files, "word/document.xml");
  if (!docXml) return "";
  const root = parseXmlTree(docXml);
  if (!root) return "";
  const rels = parseRelsDetailed(xmlOf(files, "word/_rels/document.xml.rels"));
  const body = findDescendant(root, "body") || root;
  const parts = [];
  let imageCount = 0;

  const paragraphHtml = (pNode) => {
    const pPr = childElements(pNode).find((c) => c.local === "pPr");
    const pStyle = pPr ? treeAttr(childElements(pPr).find((c) => c.local === "pStyle"), "val") : "";
    const headingMatch = String(pStyle || "").match(/^(?:Heading|Title)\s*([1-6])?$/i);
    let inner = "";
    const walkInline = (node) => {
      if (!node || typeof node !== "object") return;
      if (node.local === "t" || node.local === "delText") {
        inner += escapeHtmlText(treeText(node));
        return;
      }
      if (node.local === "br") { inner += "<br>"; return; }
      if (node.local === "tab") { inner += " "; return; }
      if (node.local === "blip") {
        const rid = treeAttr(node, "r:embed") || treeAttr(node, "embed");
        const target = rels.get(rid)?.target || "";
        if (target && imageCount < 50) {
          const imgPath = resolveTarget("word", target);
          const data = officeFileEntry(files, imgPath);
          if (data) {
            imageCount += 1;
            const url = URL.createObjectURL(new Blob([data], { type: imageMime(imgPath) }));
            onObjectUrl?.(url);
            inner += `<img src="${escapeHtmlText(url)}" alt="">`;
          }
        }
        return;
      }
      if (node.local === "txbxContent") {
        // Text inside Word shapes/textboxes
        for (const tp of childElements(node)) {
          if (tp.local === "p") {
            const sub = paragraphHtml(tp);
            if (sub) parts.push(sub);
          }
        }
        return;
      }
      if (/Pr$/.test(node.local)) return;
      for (const ch of childElements(node)) walkInline(ch);
    };
    walkInline(pNode);
    if (!inner.trim()) return "";
    if (headingMatch) {
      const level = headingMatch[1] ? Math.min(6, Math.max(1, Number(headingMatch[1]))) : 1;
      return `<h${level}>${inner}</h${level}>`;
    }
    return `<p>${inner}</p>`;
  };

  const walkBlock = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.local === "p") {
      const html = paragraphHtml(node);
      if (html) parts.push(html);
      return;
    }
    if (node.local === "tbl") {
      const rows = childElements(node)
        .filter((c) => c.local === "tr")
        .map((tr) =>
          childElements(tr)
            .filter((c) => c.local === "tc")
            .map((tc) =>
              descendants(tc, "p")
                .map((p) => descendants(p, "t").map(treeText).join(""))
                .filter((s) => s.trim())
                .join("<br>")
            )
        )
        .filter((r) => r.length > 0);
      if (rows.length) {
        const trs = rows
          .map((cells, ri) =>
            `<tr>${cells.map((c) => (ri === 0 ? `<th>${escapeHtmlText(c).replace(/&lt;br&gt;/g, "<br>")}</th>` : `<td>${escapeHtmlText(c).replace(/&lt;br&gt;/g, "<br>")}</td>`)).join("")}</tr>`
          )
          .join("");
        parts.push(`<table>${trs}</table>`);
      }
      return;
    }
    if (node.local === "sdt") {
      const content = findDescendant(node, "sdtContent");
      if (content) for (const ch of childElements(content)) walkBlock(ch);
      return;
    }
    for (const ch of childElements(node)) walkBlock(ch);
  };

  walkBlock(body);
  return parts.join("");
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

  const ensureUnzipped = async () => {
    if (prefetchedFiles) return prefetchedFiles;
    const fflate = await ensureFflate();
    if (destroyed()) return null;
    if (!fflate?.unzipSync) throw new OfficePreviewUnsupported("Preview is not available for this document.");
    try {
      prefetchedFiles = unzipOffice(fflate, bytes);
    } catch (err) {
      if (err?.unsupported) throw err;
      throw new OfficePreviewUnsupported("This document could not be read.");
    }
    if (destroyed()) return null;
    return prefetchedFiles;
  };

  if (subtype === "doc" || subtype === "xls" || subtype === "ppt") {
    if (kind === "ole2") {
      throw new OfficePreviewUnsupported("Preview is not available for legacy binary Office documents.");
    }
    if (kind === "html") {
      throw new OfficePreviewUnsupported("This document could not be read.");
    }
    if (kind !== "zip") {
      throw new OfficePreviewUnsupported("Preview is not available for this document.");
    }
    // A real OOXML ZIP served with a legacy .ppt/.doc/.xls name: upgrade
    // to the modern subtype (inferred from the main part when possible)
    // instead of refusing to preview it.
    const unzipped = await ensureUnzipped();
    if (!unzipped || destroyed()) return;
    effectiveSubtype = inferOoxmlSubtype(unzipped) || LEGACY_TO_OOXML[subtype];
  }

  if (kind === "ole2") {
    throw new OfficePreviewUnsupported("This document appears to be password-protected or in a legacy format.");
  }
  if (kind !== "zip") {
    throw new OfficePreviewUnsupported("This document could not be read.");
  }

  // If the file's actual OOXML main part disagrees with the declared subtype
  // (e.g. a .pptx mislabelled as .docx or vice versa), route by real content.
  if (effectiveSubtype === "docx") {
    let html = "";
    const mammoth = await ensureMammoth();
    if (destroyed()) return;
    if (mammoth?.convertToHtml) {
      let imageCount = 0;
      const convertImage = mammoth.images?.imgElement
        ? mammoth.images.imgElement(async (image) => {
            imageCount += 1;
            if (imageCount > 50) return { src: "" };
            try {
              const raw =
                typeof image.readAsArrayBuffer === "function"
                  ? await image.readAsArrayBuffer()
                  : await image.read();
              const url = URL.createObjectURL(new Blob([raw], { type: image.contentType || "image/png" }));
              onObjectUrl?.(url);
              return { src: url, alt: image.altText || "" };
            } catch {
              return { src: "" };
            }
          })
        : undefined;
      try {
        const result = await mammoth.convertToHtml(
          { arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) },
          convertImage ? { convertImage } : {},
        );
        html = sanitizeOfficeHtml(result?.value || "");
      } catch {
        html = "";
      }
      if (destroyed()) return;
    }

    const wrap = doc.createElement("div");
    wrap.className = "gem-att-preview-docx gem-markdown";
    wrap.innerHTML = html;
    if (!wrap.textContent.trim() && !wrap.querySelector?.("img")) {
      // Fallback: inspect actual ZIP entries (handles mismatched subtype,
      // mammoth failures, or Word textboxes/shapes mammoth skips).
      const unzipped = await ensureUnzipped();
      if (!unzipped || destroyed()) return;
      const inferred = inferOoxmlSubtype(unzipped);
      if (inferred && inferred !== "docx") {
        effectiveSubtype = inferred;
      } else {
        const fallbackHtml = sanitizeOfficeHtml(parseDocxFallbackHtml(unzipped, { onObjectUrl }));
        wrap.innerHTML = fallbackHtml;
        if (!wrap.textContent.trim() && !wrap.querySelector?.("img")) {
          throw new OfficePreviewUnsupported(
            mammoth?.convertToHtml
              ? "This document has no previewable content."
              : "Preview is not available for this document.",
          );
        }
        bodyEl.replaceChildren(wrap);
        return;
      }
    } else {
      bodyEl.replaceChildren(wrap);
      return;
    }
  }

  const files = await ensureUnzipped();
  if (!files || destroyed()) return;
  const inferred = inferOoxmlSubtype(files);
  if (inferred && inferred !== effectiveSubtype) {
    effectiveSubtype = inferred;
    if (effectiveSubtype === "docx") {
      const wrap = doc.createElement("div");
      wrap.className = "gem-att-preview-docx gem-markdown";
      wrap.innerHTML = sanitizeOfficeHtml(parseDocxFallbackHtml(files, { onObjectUrl }));
      if (!wrap.textContent.trim() && !wrap.querySelector?.("img")) {
        throw new OfficePreviewUnsupported("This document has no previewable content.");
      }
      bodyEl.replaceChildren(wrap);
      return;
    }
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
        cells.forEach((cell, ci) => {
          const td = doc.createElement(ri === 0 ? "th" : "td");
          if (sheet.formulaFallbacks?.has?.(`${ri}:${ci}`)) {
            td.className = "gem-att-preview-formula-fallback";
          }
          td.textContent = cell;
          tr.appendChild(td);
        });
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
