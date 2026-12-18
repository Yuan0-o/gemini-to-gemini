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
export const PREVIEW_OFFICE_MAX_ENTRIES = 200;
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

function attr(tagAttrs, name) {
  const m = String(tagAttrs || "").match(new RegExp(`(?:^|\\s)${name.replace(/[:]/g, "\\:")}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  return m ? xmlUnescape(m[1] ?? m[2] ?? "") : "";
}

/** All <prefix:tag ...>inner</prefix:tag> (non-greedy; OOXML parts we read don't nest same-tag except p:sp/a:p handled by callers). */
function elements(xml, tag) {
  const out = [];
  const re = new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}>|<${tag}(\\s[^>]*)?/>`, "g");
  let m;
  while ((m = re.exec(xml))) out.push({ attrs: m[1] || m[3] || "", inner: m[2] || "" });
  return out;
}

function textOf(xml, tag) {
  return elements(xml, tag).map((e) => xmlUnescape(e.inner.replace(/<[^>]+>/g, ""))).join("");
}

function parseRels(xml = "") {
  const map = new Map();
  const re = /<Relationship\b([^>]*)\/>/g;
  let m;
  while ((m = re.exec(xml))) map.set(attr(m[1], "Id"), attr(m[1], "Target"));
  return map;
}

function resolveTarget(baseDir, target = "") {
  let t = String(target || "").replace(/\\/g, "/");
  if (t.startsWith("/")) return t.slice(1);
  const parts = (baseDir ? baseDir.split("/") : []).filter(Boolean);
  for (const seg of t.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

/* ---------- zip with caps ---------- */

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
  return files;
}

const xmlOf = (files, path) => (files[path] ? dec.decode(files[path]) : "");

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

function slideParagraphs(spInner) {
  const paras = [];
  for (const p of elements(spInner, "a:p")) {
    let text = "";
    let bold = false;
    for (const r of elements(p.inner, "a:r")) {
      text += textOf(r.inner, "a:t");
      const rPr = r.inner.match(/<a:rPr\b([^>]*)/);
      if (rPr && /\bb="1"/.test(rPr[1])) bold = true;
    }
    // bare a:t outside runs (rare)
    if (!text) text = textOf(p.inner, "a:t");
    const pPr = p.inner.match(/<a:pPr\b([^>]*)/);
    const level = pPr ? Number(attr(pPr[1], "lvl")) || 0 : 0;
    if (text.trim()) paras.push({ text, bold, level });
  }
  return paras;
}

export function parsePptx(files) {
  const pres = xmlOf(files, "ppt/presentation.xml");
  const rels = parseRels(xmlOf(files, "ppt/_rels/presentation.xml.rels"));
  let order = [];
  const sldIdLst = elements(pres, "p:sldIdLst")[0]?.inner || "";
  for (const id of elements(sldIdLst, "p:sldId")) {
    const target = rels.get(attr(id.attrs, "r:id"));
    if (target) order.push(resolveTarget("ppt", target));
  }
  if (!order.length) {
    order = Object.keys(files)
      .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
      .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
  }
  const total = order.length;
  order = order.slice(0, PREVIEW_PPTX_MAX_SLIDES);
  const slides = order.map((path) => {
    const xml = xmlOf(files, path);
    const slideRels = parseRels(xmlOf(files, path.replace(/slides\/(slide\d+\.xml)$/, "slides/_rels/$1.rels")));
    const blocks = [];
    // shapes in document order: split by p:sp / p:graphicFrame / p:pic
    const shapeRe = /<p:(sp|graphicFrame|pic)\b[^>]*>([\s\S]*?)<\/p:\1>/g;
    let m;
    while ((m = shapeRe.exec(xml))) {
      const [, kind, inner] = m;
      if (kind === "pic") {
        const blip = inner.match(/<a:blip\b([^>]*)/);
        const target = blip ? slideRels.get(attr(blip[1], "r:embed")) : "";
        if (target) blocks.push({ type: "image", path: resolveTarget("ppt/slides", target) });
        continue;
      }
      if (inner.includes("<a:tbl")) {
        const rows = elements(inner, "a:tr").map((tr) =>
          elements(tr.inner, "a:tc").map((tc) => textOf(tc.inner, "a:t")));
        if (rows.length) blocks.push({ type: "table", rows });
        continue;
      }
      const ph = inner.match(/<p:ph\b([^>]*)/);
      const phType = ph ? attr(ph[1], "type") : "";
      const paras = slideParagraphs(inner);
      if (paras.length) {
        blocks.push({ type: phType === "title" || phType === "ctrTitle" ? "title" : "text", paras });
      }
    }
    const notesPath = path.replace("ppt/slides/slide", "ppt/notesSlides/notesSlide");
    const notesXml = xmlOf(files, notesPath);
    const notes = notesXml
      ? elements(notesXml, "a:p").map((p) => textOf(p.inner, "a:t")).filter((t) => t.trim() && !/^\d+$/.test(t.trim()))
      : [];
    return { blocks, notes };
  });
  return { slides, total, truncated: total > PREVIEW_PPTX_MAX_SLIDES };
}

/* ---------- renderers ---------- */

function imageMime(path = "") {
  const ext = path.split(".").pop().toLowerCase();
  return { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" }[ext] || "application/octet-stream";
}

export async function renderOfficePreview({ subtype, bytes, doc, bodyEl, onObjectUrl, isDestroyed }) {
  const destroyed = () => Boolean(isDestroyed?.());
  if (bytes.length > PREVIEW_OFFICE_MAX_BYTES) {
    throw new OfficePreviewUnsupported("This document is too large to preview.");
  }
  const kind = sniffOfficeKind(bytes);

  if (subtype === "doc" || subtype === "xls" || subtype === "ppt") {
    if (kind === "ole2") {
      throw new OfficePreviewUnsupported("Preview is not available for legacy binary Office documents.");
    }
    if (kind !== "html") {
      throw new OfficePreviewUnsupported("Preview is not available for this document.");
    }
    const text = dec.decode(bytes.slice(0, 1024 * 1024));
    const bodyMatch = text.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    const wrap = doc.createElement("div");
    wrap.className = "gem-att-preview-docx gem-markdown";
    wrap.innerHTML = sanitizeOfficeHtml(bodyMatch ? bodyMatch[1] : text);
    bodyEl.replaceChildren(wrap);
    return;
  }

  if (kind === "ole2") {
    throw new OfficePreviewUnsupported("This document appears to be password-protected or in a legacy format.");
  }
  if (kind !== "zip") {
    throw new OfficePreviewUnsupported("This document could not be read.");
  }

  if (subtype === "docx") {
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

  const fflate = await ensureFflate();
  if (destroyed()) return;
  if (!fflate?.unzipSync) throw new OfficePreviewUnsupported("Preview is not available for this document.");
  let files;
  try {
    files = unzipOffice(fflate, bytes);
  } catch (err) {
    if (err?.unsupported) throw err;
    throw new OfficePreviewUnsupported("This document could not be read.");
  }
  if (destroyed()) return;

  if (subtype === "xlsx") {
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

  if (subtype === "pptx") {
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
          const data = files[block.path];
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
