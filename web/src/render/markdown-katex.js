/**
 * Four-stage, interference-proof Markdown + LaTeX + highlight.js + DOMPurify safe rendering pipeline (M09 Frontend-Render).
 *
 * Stage 1: extract and placeholder-protect fenced code blocks (``` and ~~~; an unclosed tail block is shown smoothly as streaming code) and inline code (`...`),
 *        fully isolating $HOME, $10, $19.99 and backslashes inside code so they never clash with formulas.
 * Stage 2: in non-code regions only, parse $$...$$, \[...\], \(...\) and $...$ block-first (strictly avoiding misreading pure currency amounts such as $19.99),
 *        call katex.renderToString({ output: "htmlAndMathml", throwOnError: false, trust: false }),
 *        with smooth fallback for unclosed streaming formulas and seamless upgrade the moment they close.
 * Stage 3: render full GFM with marked, supporting column-aligned tables (:--- / :---: / ---:) with "Copy table / Export CSV",
 *        strikethrough (<del>/~~), superscript <sup>, subscript <sub>, collapsible <details>/<summary>, task lists,
 *        highlight.js syntax highlighting and code-block headers ("Copy code / Enable word wrap / Disable word wrap").
 * Stage 4: after restoring code-block and formula placeholders, sanitize with an explicit allowlist for MathML (21+ tags), the KaTeX attributes
 *        and del/s/sup/sub/details/summary, stripping script, event handlers and javascript: URLs entirely;
 *        a custom sanitizer can be injected for deterministic Node-side tests.
 *
 * Strict boundary rules: no global Escape listener, no native alert/confirm/prompt, no direct import of M10.
 */

import { Marked, Renderer } from "marked";
import DOMPurify from "dompurify";
import { getKatex, getHljs, ensureKatex, ensureHljs } from "./render-vendors.js";
import { UI_COPY } from "../core/ui-copy.js";
import { overlayManager } from "../core/overlay-manager.js";
import { saveBase64ViaAndroidBridge } from "../core/android-download-bridge.js";
import { Icons } from "../icons.js";

export const RENDER_EXTENDED_COPY = Object.freeze({
  copyTable: "Copy table",
  exportCsv: "Export CSV",
  csvExported: "CSV exported",
  saveAndRegenerate: "Save and regenerate",
  shareInternalScope: "Visible to signed-in members",
  sharePublicScope: "Anyone with the public link can view",
  copyInternalLink: "Copy internal link",
  generatePublicShareLink: "Create public share link",
  tableLabel: "Table",
  codeLabel: "Code",
  youtubeLabel: "YouTube video",
  mapsLabel: "Google Maps",
  workspaceLabel: "Google Workspace",
  webLabel: "Web source",
  researchPlanTitle: "Deep Research plan",
  researchSourcesTemplate: "About {count} sources",
  researchRunning: "Running Deep Research…",
  researchCompleted: "Deep Research complete",
  researchCancelled: "Research cancelled; back to regular chat",
  ttsUnsupported: "Text-to-speech is not supported in this browser",
  shareUnavailableTemp: "Share links are not available for temporary chats",
  expandSources: "Show sources",
  collapseSources: "Hide sources",
  cancelEdit: "Cancel editing",
});

export const KATEX_MATHML_TAGS = Object.freeze([
  "math",
  "semantics",
  "mrow",
  "mi",
  "mo",
  "mn",
  "msup",
  "msub",
  "msubsup",
  "mfrac",
  "msqrt",
  "mroot",
  "mtable",
  "mtr",
  "mtd",
  "mtext",
  "mspace",
  "mpadded",
  "mstyle",
  "annotation",
  "mover",
  "munder",
  "munderover",
  "mmultiscripts",
  "mprescripts",
  "none",
  "menclose",
  "mphantom",
]);

export const KATEX_SVG_TAGS = Object.freeze([
  "svg",
  "path",
  "line",
  "rect",
  "circle",
  "g",
  "polygon",
  "polyline",
]);

export const GFM_ALLOWED_TAGS = Object.freeze([
  "a",
  "abbr",
  "b",
  "blockquote",
  "br",
  "button",
  "caption",
  "code",
  "col",
  "colgroup",
  "dd",
  "del",
  "details",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "input",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "q",
  "s",
  "samp",
  "section",
  "small",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
  "var",
  "wbr",
]);

export const KATEX_ALLOWED_ATTRS = Object.freeze([
  "xmlns",
  "display",
  "displaystyle",
  "encoding",
  "scriptlevel",
  "columnalign",
  "columnspacing",
  "rowspacing",
  "stretchy",
  "fence",
  "accent",
  "lspace",
  "rspace",
  "mathvariant",
  "mathcolor",
  "mathbackground",
  "minsize",
  "maxsize",
  "movablelimits",
  "symmetric",
  "separator",
  "largeop",
  "linethickness",
  "numalign",
  "denomalign",
  "bevelled",
  "columnlines",
  "rowlines",
  "frame",
  "framespacing",
  "equalrows",
  "equalcolumns",
  "rowspan",
  "colspan",
  "voffset",
  "height",
  "depth",
  "width",
  "viewBox",
  "preserveAspectRatio",
  "d",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "points",
  "style",
  "class",
  "title",
  "align",
  "open",
  "start",
  "reversed",
  "type",
  "checked",
  "disabled",
  "href",
  "src",
  "alt",
  "target",
  "rel",
  "role",
  "aria-hidden",
  "aria-label",
  "aria-expanded",
  "aria-pressed",
  "aria-checked",
  "data-code-index",
  "data-lang",
  "data-wrap",
  "data-streaming",
  "data-math-display",
  "data-math-streaming",
  "data-table-index",
  "data-align",
  "data-citation-index",
  "data-action",
  "data-task-checked",
]);

export const FORBIDDEN_SANITIZE_TAGS = Object.freeze([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "form",
  "textarea",
  "select",
  "option",
  "meta",
  "base",
  "link",
  "noscript",
  "template",
  "applet",
  "frame",
  "frameset",
]);

export const FORBIDDEN_SANITIZE_ATTRS = Object.freeze([
  "onerror",
  "onload",
  "onclick",
  "onmouseover",
  "onfocus",
  "onblur",
  "ontoggle",
  "onanimationstart",
  "onmouseenter",
  "onpointerover",
  "srcdoc",
  "formaction",
]);

export const ALLOWED_URI_REGEXP =
  /^(?:(?:https?|mailto):|[/#]|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

const VOID_HTML_TAGS = new Set([
  "br",
  "col",
  "hr",
  "img",
  "input",
  "wbr",
]);

const STRIP_WITH_CONTENT_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "template",
  "applet",
  "frame",
  "frameset",
  "textarea",
  "select",
  "option",
]);

const WRAP_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M3 12h14a3 3 0 1 1 0 6h-5"/><path d="m14 15-3 3 3 3"/><path d="M3 18h5"/></svg>`;

const TABLE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/></svg>`;

const HOOKED_PURIFIERS = new WeakSet();

let nonceSeq = 0;

function generateSafeNonce(source = "") {
  const text = String(source ?? "");
  let candidate = "";
  do {
    nonceSeq += 1;
    const rand = Math.random().toString(36).slice(2, 8);
    candidate = `m${nonceSeq.toString(36)}${rand}`;
  } while (text.includes(`GEMPH${candidate}`));
  return candidate;
}

export function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeHtmlEntities(raw) {
  const input = String(raw ?? "");
  if (!input.includes("&")) return input;
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : "";
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripControlAndSpace(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 32 || code === 127) continue;
    out += raw[i];
  }
  return out;
}

export function isSafeHref(rawUrl) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return false;
  const decoded = decodeHtmlEntities(trimmed);
  const compact = stripControlAndSpace(decoded);
  if (!compact) return false;
  const lower = compact.toLowerCase();

  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("data:") ||
    lower.startsWith("file:") ||
    lower.startsWith("//")
  ) {
    return false;
  }

  if (lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("mailto:")) {
    return true;
  }

  if (compact.startsWith("/") && !compact.startsWith("//")) {
    return true;
  }

  if (compact.startsWith("#")) {
    return true;
  }

  return false;
}

function isSafeImageSrc(rawUrl) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return false;
  const decoded = decodeHtmlEntities(trimmed);
  const compact = stripControlAndSpace(decoded);
  if (!compact) return false;
  const lower = compact.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("//")
  ) {
    return false;
  }
  if (lower.startsWith("https://") || lower.startsWith("http://")) {
    return true;
  }
  if (compact.startsWith("/api/gemini/media/") || (compact.startsWith("/") && !compact.startsWith("//"))) {
    return !compact.includes("..");
  }
  return false;
}

function sanitizeInlineStyleValue(rawStyle) {
  const raw = String(rawStyle ?? "").trim();
  if (!raw) return "";
  const decoded = decodeHtmlEntities(raw);
  const compactLower = stripControlAndSpace(decoded).toLowerCase();
  if (
    compactLower.includes("javascript:") ||
    compactLower.includes("vbscript:") ||
    compactLower.includes("expression(") ||
    compactLower.includes("url(") ||
    compactLower.includes("@import") ||
    compactLower.includes("-moz-binding") ||
    compactLower.includes("behavior:")
  ) {
    return "";
  }
  // Filter each declaration after splitting on semicolons, keeping only safe style names and values
  const safeParts = [];
  for (const decl of raw.split(";")) {
    const idx = decl.indexOf(":");
    if (idx <= 0) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const val = decl.slice(idx + 1).trim();
    if (!prop || !val) continue;
    if (!/^[a-z-]+$/.test(prop)) continue;
    const valCompact = stripControlAndSpace(decodeHtmlEntities(val)).toLowerCase();
    if (
      valCompact.includes("url(") ||
      valCompact.includes("expression(") ||
      valCompact.includes("javascript:") ||
      valCompact.includes("vbscript:")
    ) {
      continue;
    }
    safeParts.push(`${prop}:${val}`);
  }
  return safeParts.join(";");
}

function countPrecedingBackslashes(str, idx) {
  let count = 0;
  let pos = idx - 1;
  while (pos >= 0 && str[pos] === "\\") {
    count += 1;
    pos -= 1;
  }
  return count;
}

function normalizeCodeLanguage(rawInfo) {
  const firstToken = String(rawInfo ?? "")
    .trim()
    .split(/\s+/)[0] || "";
  return firstToken.replace(/[^a-zA-Z0-9_+#.-]/g, "").slice(0, 32);
}

/**
 * Stage 1: extract and placeholder-protect fenced code blocks (``` and ~~~, including unclosed streaming tail blocks) and inline code (`...`).
 */
export function protectCodeRegions(markdown, nonceOrOptions = undefined) {
  const normalized = String(markdown ?? "").replace(/\r\n?/g, "\n");
  let requestedNonce = undefined;
  let streaming = true;
  if (typeof nonceOrOptions === "string") {
    requestedNonce = nonceOrOptions;
  } else if (nonceOrOptions && typeof nonceOrOptions === "object") {
    requestedNonce = nonceOrOptions.nonce;
    if (nonceOrOptions.streaming !== undefined) {
      streaming = Boolean(nonceOrOptions.streaming);
    }
  }
  const safeNonce =
    typeof requestedNonce === "string" &&
    /^[a-zA-Z0-9]+$/.test(requestedNonce) &&
    !normalized.includes(`GEMPH${requestedNonce}`)
      ? requestedNonce
      : generateSafeNonce(normalized);

  const fencedBlocks = [];
  const inlineCodes = [];

  const lines = normalized.split("\n");
  const outLines = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceLang = "";
  let fenceQuotePrefix = "";
  let fenceBuffer = [];

  const openFenceRegex = /^((?: {0,3}>[ \t]?)*)( {0,3})(`{3,}|~{3,})(.*)$/;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (!inFence) {
      const m = line.match(openFenceRegex);
      if (m) {
        const quotePrefix = m[1] || "";
        const marker = m[3];
        const info = m[4] || "";
        const ch = marker[0];
        // CommonMark: a backtick fence's info string cannot contain backticks; a same-line closing tilde run (e.g. ~~~strike~~~) must not be mistaken for a fence
        if (
          !(ch === "`" && info.includes("`")) &&
          !(ch === "~" && /~{3,}/.test(info))
        ) {
          inFence = true;
          fenceChar = ch;
          fenceLen = marker.length;
          fenceLang = normalizeCodeLanguage(info);
          fenceQuotePrefix = quotePrefix;
          fenceBuffer = [];
          continue;
        }
      }
      outLines.push(line);
      continue;
    }

    // Check for the closing fence
    let restLine = line;
    if (fenceQuotePrefix) {
      const expectedDepth = (fenceQuotePrefix.match(/>/g) || []).length;
      const stripRe = new RegExp(`^(?: {0,3}>[ \\t]?){0,${expectedDepth}}`);
      restLine = line.replace(stripRe, "");
    }
    const closeMatch = restLine.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if (
      closeMatch &&
      closeMatch[1][0] === fenceChar &&
      closeMatch[1].length >= fenceLen
    ) {
      const index = fencedBlocks.length;
      const placeholder = `GEMPH${safeNonce}FB${index}Z`;
      fencedBlocks.push({
        index,
        placeholder,
        lang: fenceLang,
        code: fenceBuffer.join("\n"),
        fenceChar,
        unclosed: false,
        blockquotePrefix: fenceQuotePrefix,
      });
      outLines.push(`${fenceQuotePrefix}${placeholder}`);
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
      fenceLang = "";
      fenceQuotePrefix = "";
      fenceBuffer = [];
      continue;
    }

    fenceBuffer.push(restLine);
  }

  // An unclosed fenced code block at end of file is always placeholder-protected (isolating $HOME/$10/backslashes); unclosed is only flagged while streaming
  if (inFence) {
    const index = fencedBlocks.length;
    const placeholder = `GEMPH${safeNonce}FB${index}Z`;
    fencedBlocks.push({
      index,
      placeholder,
      lang: fenceLang,
      code: fenceBuffer.join("\n"),
      fenceChar,
      unclosed: Boolean(streaming),
      blockquotePrefix: fenceQuotePrefix,
    });
    outLines.push(`${fenceQuotePrefix}${placeholder}`);
  }

  const afterFences = outLines.join("\n");

  // Extract inline code (following CommonMark multi-backtick matching; an unclosed tail backtick run is only protected when streaming:true)
  let result = "";
  let pos = 0;
  const totalLen = afterFences.length;

  while (pos < totalLen) {
    const ch = afterFences[pos];
    if (ch !== "`" || countPrecedingBackslashes(afterFences, pos) % 2 === 1) {
      result += ch;
      pos += 1;
      continue;
    }

    let runEnd = pos;
    while (runEnd < totalLen && afterFences[runEnd] === "`") {
      runEnd += 1;
    }
    const tickLen = runEnd - pos;

    // Search forward for a closing backtick run of exactly tickLen
    let search = runEnd;
    let foundCloseStart = -1;
    let foundCloseEnd = -1;
    while (search < totalLen) {
      if (afterFences[search] !== "`") {
        search += 1;
        continue;
      }
      let closeEnd = search;
      while (closeEnd < totalLen && afterFences[closeEnd] === "`") {
        closeEnd += 1;
      }
      if (closeEnd - search === tickLen) {
        foundCloseStart = search;
        foundCloseEnd = closeEnd;
        break;
      }
      search = closeEnd;
    }

    if (foundCloseStart >= 0) {
      const rawInner = afterFences.slice(runEnd, foundCloseStart);
      let code = rawInner;
      if (
        code.length >= 2 &&
        code.startsWith(" ") &&
        code.endsWith(" ") &&
        /[^ ]/.test(code)
      ) {
        code = code.slice(1, -1);
      }
      const index = inlineCodes.length;
      const placeholder = `GEMPH${safeNonce}IC${index}Z`;
      inlineCodes.push({
        index,
        placeholder,
        code,
        raw: afterFences.slice(pos, foundCloseEnd),
        unclosed: false,
      });
      result += placeholder;
      pos = foundCloseEnd;
      continue;
    }

    // No closing backtick found: only protect as streaming inline code when streaming === true and it is in the tail segment (no blank line after it)
    const tail = afterFences.slice(runEnd);
    if (streaming && tail.length > 0 && !tail.includes("\n\n")) {
      const index = inlineCodes.length;
      const placeholder = `GEMPH${safeNonce}IC${index}Z`;
      inlineCodes.push({
        index,
        placeholder,
        code: tail,
        raw: afterFences.slice(pos),
        unclosed: true,
      });
      result += placeholder;
      pos = totalLen;
      break;
    }

    result += afterFences.slice(pos, runEnd);
    pos = runEnd;
  }

  // Same-line ~~~strike~~~ (line-start or mid-line) is strikethrough,
  // not a tilde fence: rewrite triple-tilde runs to ~~ so marked
  // renders <del> instead of a <pre><code> block with a bogus
  // "language-strike~~~" info string. Runs after code protection, so
  // ~~~ inside fenced/inline code stays literal; whitespace just
  // inside the runs moves outside (GFM forbids it inside ~~).
  result = result.replace(
    /(?<!\\)~{3,}(\s*)((?:(?!~{3,})[^\n])+?)(\s*)~{3,}/g,
    (whole, lead, inner, trail) =>
      inner.trim() ? `${lead}~~${inner.trim()}~~${trail}` : whole
  );

  return {
    text: result,
    nonce: safeNonce,
    fencedBlocks,
    inlineCodes,
  };
}

const CURRENCY_CODES_PATTERN =
  "(?:USD|CNY|RMB|EUR|GBP|JPY|HKD|CAD|AUD|SGD|TWD|KRW|INR|CHF|元|美元|美金|块|万|亿|千|百)";

const BILLING_UNIT_RE =
  /^\/(?:mo|mos|month|months|yr|yrs|year|years|day|days|wk|wks|week|weeks|hr|hrs|hour|hours|user|users|seat|seats|each|ea|item|unit|gb|tb|mb|月|年|天|周|次|人)(?![A-Za-z0-9_])/i;

const INLINE_MATH_WORDS_RE =
  /^(?:sin|cos|tan|cot|sec|csc|log|ln|exp|lim|max|min|sup|inf|det|dim|gcd|lcm|mod|deg|arg|sgn|arcsin|arccos|arctan|sinh|cosh|tanh|dx|dy|dz|dt|dr|du|dv|px|em|rem|cm|mm|km|kg|mg|ms|hz|khz|mhz|ghz)$/i;

const CURRENCY_PURE_RE = new RegExp(
  `^\\d[\\d,]*(?:\\.\\d{1,2})?(?:\\s*(?:${CURRENCY_CODES_PATTERN}|k|K|m|M|b|B|bn|mn|BN|MN)|\\/(?:mo|mos|month|months|yr|yrs|year|years|day|days|wk|wks|week|weeks|hr|hrs|hour|hours|user|users|seat|seats|each|ea|item|unit|gb|tb|mb|月|年|天|周|次|人))?$`,
  "i",
);

const CURRENCY_PREFIX_RE = new RegExp(
  `^\\d[\\d,]*(?:\\.\\d{1,2})?(?:(?:\\s*${CURRENCY_CODES_PATTERN})|(?:k|K|m|M|b|B|bn|mn|BN|MN)(?=[\\s,，;；。！？!?:：、.)）\\]}–—~\\/]|$)|\\/(?:mo|mos|month|months|yr|yrs|year|years|day|days|wk|wks|week|weeks|hr|hrs|hour|hours|user|users|seat|seats|each|ea|item|unit|gb|tb|mb|月|年|天|周|次|人))?(?:[\\s,，;；。！？!?:：、.\\-–—~)）\\]}（(|]|$)`,
  "i",
);

const PROSE_WORDS_RE =
  /\b(?:and|or|to|from|for|per|off|plus|tax|only|down|up|cost|price|prices|usd|cny|rmb|eur|gbp|jpy|hkd|cad|aud|sgd|twd|krw|inr|chf|each|every|mo|yr|month|months|year|years|day|days|week|weeks|total|budget|discount|save|saving|about|around|between|see|then|vs|approx|formula|equation|value|result|where|when|with|while|than|less|more|user|users|seat|seats|incl|excl)\b/i;

const EXPLICIT_MATH_TOKEN_RE = /(\\[a-zA-Z]+|[\^_{}=<>±×÷∑∫√∞≠≤≥≈])/u;

function hasUnescapedDollar(str) {
  const s = String(str ?? "");
  for (let k = 0; k < s.length; k += 1) {
    if (s[k] === "$" && countPrecedingBackslashes(s, k) % 2 === 0) {
      return true;
    }
  }
  return false;
}

function hasUnbalancedOpenParen(str) {
  const s = String(str ?? "");
  if (!s.includes("(")) return false;
  if (s.includes("\\left") || s.includes("\\right") || s.includes("]")) {
    return false;
  }
  let depth = 0;
  for (let k = 0; k < s.length; k += 1) {
    if (s[k] === "(") depth += 1;
    else if (s[k] === ")") depth -= 1;
    if (depth < 0) return true;
  }
  return depth > 0;
}

/**
 * Pass 2D rule (a): currency pre-rejection at the opening `$`.
 * If the opening `$` is immediately followed by a currency amount and a non-math boundary (e.g. $19.99, $19.99;, $19.99/mo, $1,200.50 USD,
 * $19.99 (see $x^2$), $50k and, $10.00.), emit a literal "$" at once and advance i += 1;
 * never kill a legitimate number-led formula (e.g. $1+1=2$, $5 + 10 = 15$, $19.99 + 0.01 = 20.00$,
 * $3.14 r^2$, $0.5\pi$, $10\text{ m}$, $1/2$, $10/x$, $1, 2, 3$, $2(x+1)$).
 */
export function isStartingCurrencyDollar(text, openIdx = 0) {
  const src = String(text ?? "");
  if (openIdx < 0 || openIdx >= src.length) return false;
  if (src[openIdx] !== "$" || src[openIdx + 1] === "$") return false;

  const rest = src.slice(openIdx + 1);
  const numMatch = rest.match(
    /^(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?![0-9])/,
  );
  if (!numMatch) return false;

  const numStr = numMatch[1];
  const afterNum = rest.slice(numStr.length);

  // 1. End of file or newline
  if (afterNum === "" || /^\r?\n/.test(afterNum)) return true;

  // 2. Currency code or Chinese amount unit (e.g. $1,200.50 USD, or a Chinese currency unit right after the amount)
  if (
    /^\s*(?:USD|CNY|RMB|EUR|GBP|JPY|HKD|CAD|AUD|SGD|TWD|KRW|INR|CHF|元|美元|美金|块|万|亿|千|百)(?![A-Za-z0-9_\\^])/i.test(
      afterNum,
    )
  ) {
    return true;
  }

  // 3. Billing-period unit (e.g. $19.99/mo, $99.99/yr; never kill $1/2$ or $10/x$)
  if (BILLING_UNIT_RE.test(afterNum)) return true;

  // 4. Financial magnitude suffix followed by a non-math separator (e.g. $50k and, $100M,, $5B.)
  if (
    /^(?:k|K|m|M|b|B|bn|mn|BN|MN)(?=[\s,，;；。！？!?:：、)）\]}–—~\/|]|$|\.(?:\s|$))/.test(
      afterNum,
    )
  ) {
    return true;
  }

  // 4b. Amount plus sign (e.g. $5+, $5+,, $5+ per month; do not kill $5+ 10 = 15$ or $5+x=10$)
  if (
    /^\+(?:$|\r?\n|[,，;；。！？!?:：、)）\]}–—~\/|]|\s*(?:[\u4e00-\u9fff]|$)|\s+[A-Za-z]{2,}(?![A-Za-z0-9_\\^]))/.test(
      afterNum,
    )
  ) {
    const plusWordMatch = afterNum.match(/^\+\s+([A-Za-z]{2,})(?![A-Za-z0-9_\\^])/);
    if (!plusWordMatch || !INLINE_MATH_WORDS_RE.test(plusWordMatch[1])) {
      return true;
    }
  }

  // 5. Operator directly joining the next dollar amount (e.g. $10-$20, $19.99+$10, $19.99=$20, $10~$20)
  if (/^[+\-–—~*/=]\s*\$/.test(afterNum)) return true;

  // 6. Immediately followed by non-math punctuation (e.g. $19.99;, $10.00., $10.00!, |$19.99|)
  if (/^[，;；。！？!?:：、)）\]}（【「『–—~|]/.test(afterNum)) return true;
  if (/^\.(?=\s|$|[^0-9])/.test(afterNum)) return true;

  // 7. Immediately followed by an ASCII comma: then EOF/newline/$/Chinese text/punctuation or a non-math English word (e.g. $19.99, then; do not kill $1, 2, 3$)
  if (afterNum[0] === ",") {
    const afterComma = afterNum.slice(1);
    if (
      afterComma === "" ||
      /^\r?\n/.test(afterComma) ||
      /^\s*(?:\$|[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]|[;；。！？!?:：、)）\]}|])/.test(
        afterComma,
      )
    ) {
      return true;
    }
    const commaWord = afterComma.match(/^\s*([A-Za-z]{2,})(?![A-Za-z0-9_\\^])/);
    if (commaWord && !INLINE_MATH_WORDS_RE.test(commaWord[1])) {
      return true;
    }
  }

  // 8. Immediately followed by a parenthesis leading into a dollar amount, Chinese text or a non-math English word (e.g. $19.99($x^2$); do not kill $2(x+1)$)
  if (afterNum[0] === "(") {
    if (/^\(\s*(?:\$|[\u4e00-\u9fff])/.test(afterNum)) return true;
    const parenWord = afterNum.match(/^\(\s*([A-Za-z]{3,})(?![A-Za-z0-9_\\^])/);
    if (parenWord && !INLINE_MATH_WORDS_RE.test(parenWord[1])) {
      return true;
    }
  }

  // 9. Natural-language/amount/punctuation boundary after following whitespace (e.g. $19.99 (see $x^2$), $19.99 vs, $5 + $10, | $19.99 |)
  if (/^[ \t]/.test(afterNum)) {
    const afterSpace = afterNum.replace(/^[ \t]+/, "");
    if (afterSpace === "" || /^\r?\n/.test(afterSpace)) return true;
    if (/^[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(afterSpace)) return true;
    if (/^(?:[+\-–—~*/=]\s*\$|\$)/.test(afterSpace)) return true;
    if (/^[，;；。！？!?:：、)）\]}|–—~]/.test(afterSpace)) return true;
    if (/^\(\s*(?:\$|[\u4e00-\u9fff])/.test(afterSpace)) return true;
    const spaceParenWord = afterSpace.match(/^\(\s*([A-Za-z]{2,})(?![A-Za-z0-9_\\^])/);
    if (spaceParenWord && !INLINE_MATH_WORDS_RE.test(spaceParenWord[1])) {
      return true;
    }
    if (/^\[\s*(?:\$|[\u4e00-\u9fff])/.test(afterSpace)) return true;
    const wordMatch = afterSpace.match(/^([A-Za-z]{2,})(?![A-Za-z0-9_\\^])/);
    if (wordMatch && !INLINE_MATH_WORDS_RE.test(wordMatch[1])) {
      return true;
    }
  }

  return false;
}

/**
 * Decide whether a candidate single-dollar span `$inner$` is a pure currency amount or a natural-language amount fragment, strictly avoiding misreads.
 */
export function isLikelyCurrencyExpression(inner, fullText = "", openIdx = 0, closeIdx = -1) {
  const content = String(inner ?? "");
  const trimmed = content.trim();
  if (!trimmed) return true;

  // Rule 0: no unescaped `$` anywhere inside (prevents swallowing a later formula across segments)
  if (hasUnescapedDollar(content)) return true;

  // Rule 1: whitespace immediately after the opening `$` or immediately before the closing `$`
  if (/^\s/.test(content) || /\s$/.test(content)) return true;

  // Rule 2: ASCII letter or digit immediately before the opening `$` (e.g. US$10, CA$20, foo$bar)
  if (openIdx > 0 && fullText && /[A-Za-z0-9]/.test(fullText[openIdx - 1])) {
    return true;
  }

  // Rule 3: ASCII digit immediately after the closing `$` (e.g. "$10-$20")
  if (closeIdx >= 0 && fullText && closeIdx + 1 < fullText.length) {
    if (/[0-9]/.test(fullText[closeIdx + 1])) {
      return true;
    }
  }

  // Rule 4: contains a placeholder (prevents an amount `$10` from pairing across inline code with a later `$`)
  if (/GEMPH[a-zA-Z0-9]+(?:FB|IC|MB|MI)\d+Z/.test(content)) {
    return true;
  }

  // Rule 5: pure currency amount (e.g. $19.99, $100, $1,200.50 USD, $19.99/mo, or an amount with a Chinese currency unit)
  if (CURRENCY_PURE_RE.test(trimmed)) {
    return true;
  }

  // Rule 6: starts with a numeric amount followed by natural-language punctuation/Chinese text/English currency words/an unclosed opening parenthesis (and is not clearly LaTeX math)
  if (CURRENCY_PREFIX_RE.test(trimmed)) {
    const hasCjkWithoutTextCmd =
      /[\u4e00-\u9fff]/.test(trimmed) && !/\\(?:text|mathrm|operatorname)\{/.test(trimmed);
    const hasProseWord = PROSE_WORDS_RE.test(trimmed);
    const hasUnbalancedParen = hasUnbalancedOpenParen(trimmed);
    const hasBillingSuffix = /^\d[\d,]*(?:\.\d{1,2})?\/(?:mo|mos|month|months|yr|yrs|year|years|day|days|wk|wks|week|weeks|hr|hrs|hour|hours|user|users|seat|seats|each|ea|item|unit|gb|tb|mb|月|年|天|周|次|人)(?![A-Za-z0-9_])/i.test(
      trimmed,
    );
    const hasMathOp = /([\\^_{}=<>+/*]|\\[a-zA-Z]+)/.test(trimmed);
    const isMathSeq =
      /^-?\d+(?:\.\d+)?(?:\s*,\s+(?:-?\d+(?:\.\d+)?|[A-Za-z]))+$/.test(trimmed) ||
      /^\d+(?:\.\d+)?\s+[A-Za-z]$/.test(trimmed);
    if (
      hasCjkWithoutTextCmd ||
      hasProseWord ||
      hasUnbalancedParen ||
      hasBillingSuffix ||
      (!hasMathOp && !isMathSeq)
    ) {
      return true;
    }
  }

  // Rule 7: spans multiple lines with no explicit math notation
  if (trimmed.includes("\n") && !EXPLICIT_MATH_TOKEN_RE.test(trimmed)) {
    return true;
  }

  return false;
}

function renderKatexFormula(tex, displayMode, katexImpl) {
  const engine =
    katexImpl && typeof katexImpl.renderToString === "function" ? katexImpl : getKatex();
  if (!engine) {
    // KaTeX chunk not loaded yet: show the TeX source and load it; the UI
    // re-renders on gem:render-vendors-ready.
    void ensureKatex();
    return renderStreamingMathFallback(tex, displayMode);
  }
  const rendered = engine.renderToString(tex, {
    displayMode: Boolean(displayMode),
    output: "htmlAndMathml",
    throwOnError: false,
    strict: "ignore",
    trust: false,
  });
  if (displayMode) {
    return `<div class="gem-math-block" data-math-display="block">${rendered}</div>`;
  }
  return `<span class="gem-math-inline" data-math-display="inline">${rendered}</span>`;
}

function renderStreamingMathFallback(rawTex, displayMode) {
  const safe = escapeHtml(String(rawTex ?? "").trim());
  if (displayMode) {
    return `<div class="gem-math-block gem-math-streaming" data-math-display="block" data-math-streaming="true"><code class="gem-math-streaming-code">${safe}</code></div>`;
  }
  return `<span class="gem-math-inline gem-math-streaming" data-math-display="inline" data-math-streaming="true"><code class="gem-math-streaming-code">${safe}</code></span>`;
}

/**
 * Stage 2: in the non-code regions left after Stage 1 placeholder protection, parse $$...$$, \[...\], \(...\) and $...$ block-first,
 * render HTML+MathML with KaTeX, and degrade unclosed streaming formulas smoothly.
 */
export function extractAndRenderLatex(
  text,
  { nonce = undefined, katexImpl = undefined, streaming = true } = {},
) {
  const input = String(text ?? "");
  const safeNonce =
    typeof nonce === "string" && /^[a-zA-Z0-9]+$/.test(nonce)
      ? nonce
      : generateSafeNonce(input);

  const formulas = [];

  function registerFormula({ displayMode, delimiter, tex, unclosed }) {
    const index = formulas.length;
    const prefix = displayMode ? "MB" : "MI";
    const placeholder = `GEMPH${safeNonce}${prefix}${index}Z`;
    const html = unclosed
      ? renderStreamingMathFallback(tex, displayMode)
      : renderKatexFormula(tex, displayMode, katexImpl);
    formulas.push({
      index,
      placeholder,
      displayMode: Boolean(displayMode),
      delimiter,
      tex,
      html,
      unclosed: Boolean(unclosed),
    });
    return placeholder;
  }

  // Pass 2A: block $$...$$
  let stage = "";
  let i = 0;
  while (i < input.length) {
    if (
      input[i] === "$" &&
      input[i + 1] === "$" &&
      countPrecedingBackslashes(input, i) % 2 === 0
    ) {
      let j = i + 2;
      let closeIdx = -1;
      while (j < input.length - 1) {
        if (
          input[j] === "$" &&
          input[j + 1] === "$" &&
          countPrecedingBackslashes(input, j) % 2 === 0
        ) {
          closeIdx = j;
          break;
        }
        j += 1;
      }

      if (closeIdx >= 0) {
        const inner = input.slice(i + 2, closeIdx).trim();
        if (inner) {
          const ph = registerFormula({
            displayMode: true,
            delimiter: "$$",
            tex: inner,
            unclosed: false,
          });
          stage += ph;
          i = closeIdx + 2;
          continue;
        }
        stage += "$$";
        i += 2;
        continue;
      }

      // Unclosed streaming $$...
      const tail = input.slice(i + 2);
      if (streaming && tail.trim().length > 0 && !/GEMPH[a-zA-Z0-9]+FB\d+Z/.test(tail)) {
        const ph = registerFormula({
          displayMode: true,
          delimiter: "$$",
          tex: tail,
          unclosed: true,
        });
        stage += ph;
        i = input.length;
        break;
      }
      stage += "$$";
      i += 2;
      continue;
    }
    stage += input[i];
    i += 1;
  }

  // Pass 2B: block \[...\]
  let stageB = "";
  i = 0;
  while (i < stage.length) {
    if (
      stage[i] === "\\" &&
      stage[i + 1] === "[" &&
      countPrecedingBackslashes(stage, i) % 2 === 0
    ) {
      let j = i + 2;
      let closeIdx = -1;
      while (j < stage.length - 1) {
        if (
          stage[j] === "\\" &&
          stage[j + 1] === "]" &&
          countPrecedingBackslashes(stage, j) % 2 === 0
        ) {
          closeIdx = j;
          break;
        }
        j += 1;
      }

      if (closeIdx >= 0) {
        const inner = stage.slice(i + 2, closeIdx).trim();
        if (inner) {
          const ph = registerFormula({
            displayMode: true,
            delimiter: "\\[",
            tex: inner,
            unclosed: false,
          });
          stageB += ph;
          i = closeIdx + 2;
          continue;
        }
      } else if (streaming) {
        const tail = stage.slice(i + 2);
        if (tail.trim().length > 0 && !/GEMPH[a-zA-Z0-9]+FB\d+Z/.test(tail)) {
          const ph = registerFormula({
            displayMode: true,
            delimiter: "\\[",
            tex: tail,
            unclosed: true,
          });
          stageB += ph;
          i = stage.length;
          break;
        }
      }
    }
    stageB += stage[i];
    i += 1;
  }

  // Pass 2C: inline \(...\)
  let stageC = "";
  i = 0;
  while (i < stageB.length) {
    if (
      stageB[i] === "\\" &&
      stageB[i + 1] === "(" &&
      countPrecedingBackslashes(stageB, i) % 2 === 0
    ) {
      let j = i + 2;
      let closeIdx = -1;
      while (j < stageB.length - 1) {
        if (stageB[j] === "\n" && stageB[j + 1] === "\n") {
          break;
        }
        if (
          stageB[j] === "\\" &&
          stageB[j + 1] === ")" &&
          countPrecedingBackslashes(stageB, j) % 2 === 0
        ) {
          closeIdx = j;
          break;
        }
        j += 1;
      }

      if (closeIdx >= 0) {
        const inner = stageB.slice(i + 2, closeIdx).trim();
        if (inner) {
          const ph = registerFormula({
            displayMode: false,
            delimiter: "\\(",
            tex: inner,
            unclosed: false,
          });
          stageC += ph;
          i = closeIdx + 2;
          continue;
        }
      } else if (streaming) {
        const tail = stageB.slice(i + 2);
        if (tail.trim().length > 0 && !tail.includes("\n\n") && !/GEMPH[a-zA-Z0-9]+FB\d+Z/.test(tail)) {
          const ph = registerFormula({
            displayMode: false,
            delimiter: "\\(",
            tex: tail,
            unclosed: true,
          });
          stageC += ph;
          i = stageB.length;
          break;
        }
      }
    }
    stageC += stageB[i];
    i += 1;
  }

  // Pass 2D: inline $...$ (two hard rules: opening currency pre-rejection + a single span must never cross an inner unescaped $)
  let stageD = "";
  i = 0;
  while (i < stageC.length) {
    if (
      stageC[i] === "$" &&
      stageC[i + 1] !== "$" &&
      countPrecedingBackslashes(stageC, i) % 2 === 0
    ) {
      // Rule (a): the opening `$` must not be preceded by a letter/digit, followed by whitespace, or directly form a currency amount
      const prevChar = i > 0 ? stageC[i - 1] : "";
      const nextChar = i + 1 < stageC.length ? stageC[i + 1] : "";
      if (
        !nextChar ||
        /\s/.test(nextChar) ||
        /[A-Za-z0-9]/.test(prevChar) ||
        isStartingCurrencyDollar(stageC, i)
      ) {
        stageD += "$";
        i += 1;
        continue;
      }

      // Rule (b): within the current paragraph, only check the first unescaped `$` encountered; stop scanning whether it passes or fails, never swallow a later real formula across segments
      let j = i + 1;
      let closeIdx = -1;
      while (j < stageC.length) {
        if (stageC[j] === "\n" && stageC[j + 1] === "\n") {
          break;
        }
        if (
          stageC[j] === "$" &&
          countPrecedingBackslashes(stageC, j) % 2 === 0
        ) {
          if (stageC[j + 1] === "$") {
            break;
          }
          const candidateInner = stageC.slice(i + 1, j);
          if (!isLikelyCurrencyExpression(candidateInner, stageC, i, j)) {
            closeIdx = j;
          }
          break;
        }
        j += 1;
      }

      if (closeIdx >= 0) {
        const inner = stageC.slice(i + 1, closeIdx).trim();
        const ph = registerFormula({
          displayMode: false,
          delimiter: "$",
          tex: inner,
          unclosed: false,
        });
        stageD += ph;
        i = closeIdx + 1;
        continue;
      }

      // Unclosed streaming single `$`: degrade smoothly only when the tail segment has no later unescaped `$`, shows clear LaTeX syntax, and is not a currency amount
      if (streaming) {
        const tail = stageC.slice(i + 1);
        const trimmedTail = tail.trim();
        const hasLaterDollar = hasUnescapedDollar(tail);
        if (
          trimmedTail.length > 0 &&
          !hasLaterDollar &&
          !tail.includes("\n\n") &&
          !/GEMPH[a-zA-Z0-9]+(?:FB|IC|MB|MI)\d+Z/.test(tail) &&
          EXPLICIT_MATH_TOKEN_RE.test(trimmedTail) &&
          !CURRENCY_PURE_RE.test(trimmedTail) &&
          !CURRENCY_PREFIX_RE.test(trimmedTail)
        ) {
          const ph = registerFormula({
            displayMode: false,
            delimiter: "$",
            tex: tail,
            unclosed: true,
          });
          stageD += ph;
          i = stageC.length;
          break;
        }
      }

      stageD += "$";
      i += 1;
      continue;
    }

    stageD += stageC[i];
    i += 1;
  }

  return {
    text: stageD,
    formulas,
  };
}

function highlightCodeSafe(code, lang) {
  const raw = String(code ?? "");
  const normalizedLang = String(lang ?? "").trim().toLowerCase();
  const hljs = getHljs();
  if (!hljs && normalizedLang) void ensureHljs();
  if (normalizedLang && hljs?.getLanguage(normalizedLang)) {
    try {
      return {
        highlightedHtml: hljs.highlight(raw, {
          language: normalizedLang,
          ignoreIllegals: true,
        }).value,
        resolvedLang: normalizedLang,
      };
    } catch {
      return {
        highlightedHtml: escapeHtml(raw),
        resolvedLang: normalizedLang,
      };
    }
  }
  return {
    highlightedHtml: escapeHtml(raw),
    resolvedLang: normalizedLang || "plaintext",
  };
}

/**
 * Build Luminous code-block HTML with a header language label, "Copy code" and "Enable word wrap / Disable word wrap".
 */
export function buildCodeBlockHtml(block, { allowCanvasAction = false } = {}) {
  const index = Number.isFinite(Number(block?.index)) ? Number(block.index) : 0;
  const rawLang = String(block?.lang ?? "").trim();
  const code = String(block?.code ?? "");
  const unclosed = Boolean(block?.unclosed);

  const { highlightedHtml, resolvedLang } = highlightCodeSafe(code, rawLang);
  const displayLang = rawLang || RENDER_EXTENDED_COPY.codeLabel;
  const streamingAttr = unclosed ? ' data-streaming="true"' : "";
  const streamingCls = unclosed ? " is-streaming" : "";
  const streamingDot = unclosed
    ? `<span class="gem-code-streaming-pill" aria-hidden="true"></span>`
    : "";

  const canvasBtnHtml = allowCanvasAction
    ? `<button type="button" class="gem-code-btn" data-action="open-code-canvas" data-code-index="${index}" aria-label="${escapeHtml(UI_COPY.canvasMedia.openCanvas)}" title="${escapeHtml(UI_COPY.canvasMedia.openCanvas)}">${Icons.canvas}<span>${escapeHtml(UI_COPY.canvasMedia.openCanvas)}</span></button>`
    : "";

  return [
    `<div class="gem-code-block${streamingCls}" data-code-index="${index}" data-lang="${escapeHtml(resolvedLang)}" data-wrap="false"${streamingAttr}>`,
    `<div class="gem-code-hdr">`,
    `<div class="gem-code-lang-group"><span class="gem-code-lang">${escapeHtml(displayLang)}</span>${streamingDot}</div>`,
    `<div class="gem-code-actions">`,
    `<button type="button" class="gem-code-btn" data-action="toggle-wrap" data-code-index="${index}" aria-pressed="false" aria-label="${escapeHtml(UI_COPY.streaming.enableWordWrap)}" title="${escapeHtml(UI_COPY.streaming.enableWordWrap)}">${WRAP_ICON_SVG}<span>${escapeHtml(UI_COPY.streaming.enableWordWrap)}</span></button>`,
    `<button type="button" class="gem-code-btn" data-action="copy-code" data-code-index="${index}" aria-label="${escapeHtml(UI_COPY.streaming.copyCode)}" title="${escapeHtml(UI_COPY.streaming.copyCode)}">${Icons.copy}<span>${escapeHtml(UI_COPY.streaming.copyCode)}</span></button>`,
    canvasBtnHtml,
    `</div>`,
    `</div>`,
    `<pre class="gem-code-pre"><code class="hljs language-${escapeHtml(resolvedLang)}">${highlightedHtml}</code></pre>`,
    `</div>`,
  ].join("");
}

/**
 * Build the DOMPurify allowlist config explicitly allowing MathML, the required KaTeX attributes and del/s/sup/sub/details/summary.
 */
export function buildDomPurifyConfig() {
  const allowedTags = Array.from(
    new Set([...GFM_ALLOWED_TAGS, ...KATEX_MATHML_TAGS, ...KATEX_SVG_TAGS]),
  );
  const addTags = Array.from(
    new Set([...KATEX_MATHML_TAGS, "del", "s", "sup", "sub", "details", "summary"]),
  );
  const allowedAttr = Array.from(new Set(KATEX_ALLOWED_ATTRS));
  const forbidTags = Array.from(new Set(FORBIDDEN_SANITIZE_TAGS));
  const forbidAttr = Array.from(new Set(FORBIDDEN_SANITIZE_ATTRS));

  return Object.freeze({
    USE_PROFILES: Object.freeze({
      html: true,
      mathMl: true,
      svg: true,
    }),
    ALLOWED_TAGS: Object.freeze(allowedTags),
    ADD_TAGS: Object.freeze(addTags),
    ALLOWED_ATTR: Object.freeze(allowedAttr),
    ADD_ATTR: Object.freeze(allowedAttr),
    FORBID_TAGS: Object.freeze(forbidTags),
    FORBID_ATTR: Object.freeze(forbidAttr),
    ALLOWED_URI_REGEXP,
    ALLOW_DATA_ATTR: false,
    RETURN_TRUSTED_TYPE: false,
  });
}

function parseAttributesString(rawAttrStr) {
  const attrs = [];
  const str = String(rawAttrStr ?? "");
  const attrRe =
    /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attrRe.exec(str)) !== null) {
    const name = match[1];
    if (!name) continue;
    const hasValue = match[2] !== undefined || match[3] !== undefined || match[4] !== undefined;
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.push({ name, value, hasValue });
  }
  return attrs;
}

/**
 * Same-spec strict-allowlist HTML/MathML sanitizer fallback for Node environments without a browser DOM.
 */
export function sanitizeHtmlAllowlistFallback(dirtyHtml, config = buildDomPurifyConfig()) {
  let html = String(dirtyHtml ?? "");
  if (!html) return "";

  const allowedTagSet = new Set(
    [...(config?.ALLOWED_TAGS || []), ...(config?.ADD_TAGS || [])].map((t) =>
      String(t).toLowerCase(),
    ),
  );
  const forbidTagSet = new Set(
    (config?.FORBID_TAGS || FORBIDDEN_SANITIZE_TAGS).map((t) => String(t).toLowerCase()),
  );
  const allowedAttrList = [
    ...(config?.ALLOWED_ATTR || KATEX_ALLOWED_ATTRS),
    ...(config?.ADD_ATTR || []),
  ];
  const allowedAttrCanonical = new Map();
  for (const attr of allowedAttrList) {
    allowedAttrCanonical.set(String(attr).toLowerCase(), String(attr));
  }
  const forbidAttrSet = new Set(
    (config?.FORBID_ATTR || FORBIDDEN_SANITIZE_ATTRS).map((a) => String(a).toLowerCase()),
  );

  // 1. Remove HTML comments
  html = html.replace(/<!--[\s\S]*?-->/g, "");

  // 2. Repeatedly strip every dangerous container tag and its inner text (prevents nested reconstruction bypasses)
  const stripTagNames = Array.from(
    new Set([...STRIP_WITH_CONTENT_TAGS, ...forbidTagSet]),
  ).filter((t) => STRIP_WITH_CONTENT_TAGS.has(t));
  const blockStripRe = new RegExp(
    `<(${stripTagNames.join("|")})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>`,
    "gi",
  );
  const orphanStripRe = new RegExp(
    `<\\/?(${stripTagNames.join("|")})(?:\\s[^>]*)?>`,
    "gi",
  );
  let prev;
  let guard = 0;
  do {
    prev = html;
    html = html.replace(blockStripRe, "").replace(orphanStripRe, "");
    guard += 1;
  } while (html !== prev && guard < 10);

  // 3. Filter tags one by one against the allowlist and attribute rules
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(\s[^<>]*?)?\s*(\/?)>/g;
  return html.replace(tagRe, (_, closingSlash, rawTagName, rawAttrs = "", selfClosing = "") => {
    const tag = rawTagName.toLowerCase();
    if (forbidTagSet.has(tag) || !allowedTagSet.has(tag)) {
      return "";
    }

    if (closingSlash) {
      if (VOID_HTML_TAGS.has(tag)) return "";
      return `</${tag}>`;
    }

    const parsedAttrs = parseAttributesString(rawAttrs);
    const outAttrs = [];
    const seen = new Set();

    let isCheckboxInput = false;
    let hasBlankTarget = false;
    let hasRel = false;

    for (const attr of parsedAttrs) {
      const lowerName = attr.name.toLowerCase();
      // Never allow any on* event handler or banned attribute
      if (lowerName.startsWith("on") || forbidAttrSet.has(lowerName)) {
        continue;
      }
      if (!allowedAttrCanonical.has(lowerName)) {
        continue;
      }
      const canonicalName = allowedAttrCanonical.get(lowerName);
      if (seen.has(lowerName)) continue;

      if (lowerName === "href") {
        if (!isSafeHref(attr.value)) continue;
        seen.add(lowerName);
        outAttrs.push(`href="${escapeHtml(decodeHtmlEntities(attr.value).trim())}"`);
        continue;
      }

      if (lowerName === "src") {
        if (!isSafeImageSrc(attr.value)) continue;
        seen.add(lowerName);
        outAttrs.push(`src="${escapeHtml(decodeHtmlEntities(attr.value).trim())}"`);
        continue;
      }

      if (lowerName === "style") {
        const cleanStyle = sanitizeInlineStyleValue(attr.value);
        if (!cleanStyle) continue;
        seen.add(lowerName);
        outAttrs.push(`style="${escapeHtml(cleanStyle)}"`);
        continue;
      }

      if (tag === "input" && lowerName === "type") {
        if (String(attr.value).trim().toLowerCase() !== "checkbox") {
          return "";
        }
        isCheckboxInput = true;
        seen.add(lowerName);
        outAttrs.push('type="checkbox"');
        continue;
      }

      if (lowerName === "target") {
        const tVal = String(attr.value).trim().toLowerCase();
        if (tVal === "_blank") {
          hasBlankTarget = true;
          seen.add(lowerName);
          outAttrs.push('target="_blank"');
        }
        continue;
      }

      if (lowerName === "rel") {
        hasRel = true;
        seen.add(lowerName);
        outAttrs.push(`rel="${escapeHtml(attr.value)}"`);
        continue;
      }

      if (lowerName === "align") {
        const alignVal = String(attr.value).trim().toLowerCase();
        if (alignVal !== "left" && alignVal !== "center" && alignVal !== "right") {
          continue;
        }
        seen.add(lowerName);
        outAttrs.push(`align="${alignVal}"`);
        continue;
      }

      seen.add(lowerName);
      if (!attr.hasValue && (lowerName === "open" || lowerName === "checked" || lowerName === "disabled" || lowerName === "reversed")) {
        outAttrs.push(canonicalName);
      } else {
        outAttrs.push(`${canonicalName}="${escapeHtml(decodeHtmlEntities(attr.value))}"`);
      }
    }

    if (tag === "input") {
      if (!isCheckboxInput) return "";
      if (!seen.has("disabled")) {
        outAttrs.push("disabled");
      }
    }

    if (tag === "a" && hasBlankTarget && !hasRel) {
      outAttrs.push('rel="noopener noreferrer"');
    }

    const attrSegment = outAttrs.length > 0 ? ` ${outAttrs.join(" ")}` : "";
    const closeMark = selfClosing && !VOID_HTML_TAGS.has(tag) ? " /" : "";
    return `<${tag}${attrSegment}${closeMark}>`;
  });
}

function ensureDomPurifyHooks(domPurifyImpl) {
  if (!domPurifyImpl || typeof domPurifyImpl.addHook !== "function") return;
  if (HOOKED_PURIFIERS.has(domPurifyImpl)) return;
  HOOKED_PURIFIERS.add(domPurifyImpl);

  domPurifyImpl.addHook("uponSanitizeAttribute", (node, data) => {
    const name = String(data?.attrName || "").toLowerCase();
    if (name.startsWith("on")) {
      data.keepAttr = false;
      return;
    }
    if (name === "href" && !isSafeHref(data.attrValue)) {
      data.keepAttr = false;
      return;
    }
    if (name === "src" && !isSafeImageSrc(data.attrValue)) {
      data.keepAttr = false;
      return;
    }
    if (name === "style") {
      const cleaned = sanitizeInlineStyleValue(data.attrValue);
      if (!cleaned) {
        data.keepAttr = false;
      } else {
        data.attrValue = cleaned;
      }
      return;
    }
    if (node?.tagName?.toUpperCase?.() === "INPUT" && name === "type") {
      if (String(data.attrValue || "").toLowerCase() !== "checkbox") {
        data.keepAttr = false;
      }
    }
  });

  domPurifyImpl.addHook("afterSanitizeAttributes", (node) => {
    const tag = node?.tagName?.toUpperCase?.() || "";
    if (tag === "A" && node.getAttribute?.("target") === "_blank") {
      node.setAttribute("rel", "noopener noreferrer");
    }
    if (tag === "INPUT") {
      if (node.getAttribute?.("type") !== "checkbox") {
        node.remove?.();
      } else {
        node.setAttribute?.("disabled", "");
      }
    }
  });
}

/**
 * Stage 4: sanitize (injected sanitizer first -> browser DOMPurify -> Node strict-allowlist fallback).
 */
export function sanitizeRenderedHtml(
  dirtyHtml,
  { sanitizer = null, domPurifyImpl = DOMPurify } = {},
) {
  const html = String(dirtyHtml ?? "");
  const config = buildDomPurifyConfig();

  if (typeof sanitizer === "function") {
    const injectedResult = sanitizer(html, config);
    if (typeof injectedResult === "string") {
      return injectedResult;
    }
  }

  if (
    domPurifyImpl &&
    typeof domPurifyImpl.sanitize === "function" &&
    domPurifyImpl.isSupported !== false
  ) {
    ensureDomPurifyHooks(domPurifyImpl);
    return String(domPurifyImpl.sanitize(html, config) ?? "");
  }

  return sanitizeHtmlAllowlistFallback(html, config);
}

function injectInlineCitationBadges(html, citations = []) {
  if (!Array.isArray(citations) || citations.length === 0) {
    return { html, referenced: [] };
  }
  const byIndex = new Map();
  for (const item of citations) {
    const idx = Number(item?.index);
    if (Number.isInteger(idx) && idx > 0) {
      byIndex.set(idx, item);
    }
  }
  if (byIndex.size === 0) {
    return { html, referenced: [] };
  }

  const referencedSet = new Set();
  let insideAnchorDepth = 0;
  let insideButtonDepth = 0;

  const replaced = String(html).replace(/(<[^>]+>)|([^<]+)/g, (segment, tagPart, textPart) => {
    if (tagPart) {
      const tagMatch = tagPart.match(/^<(\/?)([a-zA-Z0-9-]+)/);
      if (tagMatch) {
        const isClosing = Boolean(tagMatch[1]);
        const tagName = tagMatch[2].toLowerCase();
        if (tagName === "a") {
          insideAnchorDepth = Math.max(0, insideAnchorDepth + (isClosing ? -1 : 1));
        } else if (tagName === "button") {
          insideButtonDepth = Math.max(0, insideButtonDepth + (isClosing ? -1 : 1));
        }
      }
      return tagPart;
    }

    if (insideAnchorDepth > 0 || insideButtonDepth > 0) {
      return textPart;
    }

    return textPart.replace(/\[(\d{1,3})\]/g, (full, numStr) => {
      const idx = Number.parseInt(numStr, 10);
      const cite = byIndex.get(idx);
      if (!cite) return full;
      referencedSet.add(idx);
      const label = cite.title || cite.domain || `Source ${idx}`;
      return `<button type="button" class="gem-citation-badge" data-action="citation" data-citation-index="${idx}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${idx}</button>`;
    });
  });

  return {
    html: replaced,
    referenced: Array.from(referencedSet).sort((a, b) => a - b),
  };
}

function createMarkdownParser({ onTableRendered }) {
  const renderer = new Renderer();

  renderer.table = function renderTable(token) {
    const tableIndex = onTableRendered();
    const aligns = Array.isArray(token?.align) ? token.align : [];
    const headerCells = Array.isArray(token?.header) ? token.header : [];
    const bodyRows = Array.isArray(token?.rows) ? token.rows : [];

    const renderCellAttrs = (alignVal) => {
      const normalized =
        alignVal === "left" || alignVal === "center" || alignVal === "right"
          ? alignVal
          : "";
      if (!normalized) return "";
      return ` align="${normalized}" data-align="${normalized}"`;
    };

    const headHtml = headerCells
      .map((cell, idx) => {
        const alignVal = cell?.align || aligns[idx] || null;
        const inner = cell?.tokens ? this.parser.parseInline(cell.tokens) : escapeHtml(cell?.text ?? "");
        return `<th${renderCellAttrs(alignVal)}>${inner}</th>`;
      })
      .join("");

    const rowsHtml = bodyRows
      .map((row) => {
        const cols = (Array.isArray(row) ? row : [])
          .map((cell, idx) => {
            const alignVal = cell?.align || aligns[idx] || null;
            const inner = cell?.tokens
              ? this.parser.parseInline(cell.tokens)
              : escapeHtml(cell?.text ?? "");
            return `<td${renderCellAttrs(alignVal)}>${inner}</td>`;
          })
          .join("");
        return `<tr>${cols}</tr>`;
      })
      .join("");

    return [
      `<div class="gem-table-block" data-table-index="${tableIndex}">`,
      `<div class="gem-table-hdr">`,
      `<div class="gem-table-title">${TABLE_ICON_SVG}<span>${escapeHtml(RENDER_EXTENDED_COPY.tableLabel)}</span></div>`,
      `<div class="gem-table-actions">`,
      `<button type="button" class="gem-table-btn" data-action="copy-table" data-table-index="${tableIndex}" aria-label="${escapeHtml(RENDER_EXTENDED_COPY.copyTable)}" title="${escapeHtml(RENDER_EXTENDED_COPY.copyTable)}">${Icons.copy}<span>${escapeHtml(RENDER_EXTENDED_COPY.copyTable)}</span></button>`,
      `<button type="button" class="gem-table-btn" data-action="export-csv" data-table-index="${tableIndex}" aria-label="${escapeHtml(RENDER_EXTENDED_COPY.exportCsv)}" title="${escapeHtml(RENDER_EXTENDED_COPY.exportCsv)}">${Icons.download}<span>${escapeHtml(RENDER_EXTENDED_COPY.exportCsv)}</span></button>`,
      `</div>`,
      `</div>`,
      `<div class="gem-table-scroll">`,
      `<table class="gem-md-table" data-table-index="${tableIndex}">`,
      `<thead><tr>${headHtml}</tr></thead>`,
      `<tbody>${rowsHtml}</tbody>`,
      `</table>`,
      `</div>`,
      `</div>`,
    ].join("");
  };

  renderer.link = function renderLink(token) {
    const href = String(token?.href ?? "").trim();
    const title = token?.title ? ` title="${escapeHtml(token.title)}"` : "";
    const text = token?.tokens ? this.parser.parseInline(token.tokens) : escapeHtml(token?.text ?? "");
    if (!isSafeHref(href)) {
      return `<span class="gem-unsafe-link">${text}</span>`;
    }
    const isExternal = /^https?:\/\//i.test(href);
    const targetRel = isExternal ? ' target="_blank" rel="noopener noreferrer"' : "";
    return `<a href="${escapeHtml(href)}"${title}${targetRel}>${text}</a>`;
  };

  renderer.image = function renderImage(token) {
    const src = String(token?.href ?? "").trim();
    const alt = escapeHtml(token?.text ?? "");
    const title = token?.title ? ` title="${escapeHtml(token.title)}"` : "";
    if (!isSafeImageSrc(src)) {
      return `<span class="gem-unsafe-image">${alt}</span>`;
    }
    return `<img src="${escapeHtml(src)}" alt="${alt}"${title}>`;
  };

  renderer.listitem = function renderListItem(token) {
    const body = this.parser.parse(token?.tokens || []);
    if (token?.task) {
      const checked = Boolean(token.checked);
      const checkedAttr = checked ? " checked" : "";
      const stripped = body.replace(/^<p>/, "").replace(/<\/p>\s*$/, "");
      return `<li class="gem-task-item" data-task-checked="${checked ? "true" : "false"}"><input type="checkbox" class="gem-task-checkbox" disabled${checkedAttr}> <span class="gem-task-label">${stripped}</span></li>\n`;
    }
    return `<li>${body}</li>\n`;
  };

  return new Marked({
    gfm: true,
    breaks: true,
    renderer,
  });
}

/**
 * Orchestrate the full four-stage interference-proof rendering pipeline.
 */
export function renderMarkdownPipeline(markdown, options = {}) {
  const {
    streaming = true,
    citations = [],
    sanitizer = null,
    domPurifyImpl = DOMPurify,
    katexImpl = undefined,
    allowCanvasAction = false,
  } = options || {};

  const source = String(markdown ?? "");
  if (!source) {
    return {
      html: "",
      codeBlocks: [],
      formulas: [],
      tablesCount: 0,
      hasUnclosedFence: false,
      hasUnclosedMath: false,
      citationsReferenced: [],
    };
  }

  // Stage 1: extract and placeholder-protect fenced code blocks and inline code (strict streaming/non-streaming unclosed boundaries)
  const stage1 = protectCodeRegions(source, { streaming });

  // Stage 2: parse the four LaTeX delimiters block-first in non-code regions
  const stage2 = extractAndRenderLatex(stage1.text, {
    nonce: stage1.nonce,
    katexImpl,
    streaming,
  });

  // Stage 3: marked renders full GFM + column-aligned table headers + inline citation badges
  let tablesCount = 0;
  const parser = createMarkdownParser({
    onTableRendered: () => {
      const idx = tablesCount;
      tablesCount += 1;
      return idx;
    },
  });

  let html = String(parser.parse(stage2.text) ?? "");

  const citationPass = injectInlineCitationBadges(html, citations);
  html = citationPass.html;

  // Stage 4: restore block/inline placeholders and sanitize
  const blockPlaceholders = new Map();
  for (const fb of stage1.fencedBlocks) {
    blockPlaceholders.set(
      fb.placeholder,
      buildCodeBlockHtml(fb, { allowCanvasAction }),
    );
  }
  for (const fm of stage2.formulas) {
    if (fm.displayMode) {
      blockPlaceholders.set(fm.placeholder, fm.html);
    }
  }

  // Auto-unwrap `<p>BLOCK_PLACEHOLDER</p>` so a block-level div is not nested inside a p and breaks layout
  const blockPhRe = new RegExp(
    `<p>\\s*(GEMPH${stage1.nonce}(?:FB|MB)\\d+Z)\\s*<\\/p>`,
    "g",
  );
  html = html.replace(blockPhRe, (_, ph) => blockPlaceholders.get(ph) ?? ph);

  // Restore remaining block placeholders (e.g. inside lists, quotes or table cells)
  const anyBlockPhRe = new RegExp(`GEMPH${stage1.nonce}(?:FB|MB)\\d+Z`, "g");
  html = html.replace(anyBlockPhRe, (ph) => blockPlaceholders.get(ph) ?? ph);

  // Restore inline-code placeholders
  const inlineCodeMap = new Map();
  for (const ic of stage1.inlineCodes) {
    const streamAttr = ic.unclosed ? ' data-streaming="true"' : "";
    const streamCls = ic.unclosed ? " is-streaming" : "";
    inlineCodeMap.set(
      ic.placeholder,
      `<code class="gem-inline-code${streamCls}"${streamAttr}>${escapeHtml(ic.code)}</code>`,
    );
  }
  if (inlineCodeMap.size > 0) {
    const icRe = new RegExp(`GEMPH${stage1.nonce}IC\\d+Z`, "g");
    html = html.replace(icRe, (ph) => inlineCodeMap.get(ph) ?? ph);
  }

  // Restore inline-formula placeholders
  const inlineMathMap = new Map();
  for (const fm of stage2.formulas) {
    if (!fm.displayMode) {
      inlineMathMap.set(fm.placeholder, fm.html);
    }
  }
  if (inlineMathMap.size > 0) {
    const miRe = new RegExp(`GEMPH${stage1.nonce}MI\\d+Z`, "g");
    html = html.replace(miRe, (ph) => inlineMathMap.get(ph) ?? ph);
  }

  const sanitizedHtml = sanitizeRenderedHtml(html, {
    sanitizer,
    domPurifyImpl,
  });

  return {
    html: sanitizedHtml,
    codeBlocks: stage1.fencedBlocks.map((fb) => ({
      index: fb.index,
      lang: fb.lang,
      code: fb.code,
      unclosed: fb.unclosed,
    })),
    formulas: stage2.formulas.map((fm) => ({
      index: fm.index,
      delimiter: fm.delimiter,
      displayMode: fm.displayMode,
      tex: fm.tex,
      unclosed: fm.unclosed,
    })),
    tablesCount,
    hasUnclosedFence: stage1.fencedBlocks.some((fb) => fb.unclosed),
    hasUnclosedMath: stage2.formulas.some((fm) => fm.unclosed),
    citationsReferenced: citationPass.referenced,
  };
}

/**
 * Convenient single entry point (100% compatible with the M10 createCanvasDrawer({ renderMarkdown }) callback contract).
 */
export function renderMarkdown(markdown, options = {}) {
  return renderMarkdownPipeline(markdown, options).html;
}

/**
 * Extract header and row data from a table DOM element.
 */
export function extractTableDataFromElement(tableEl) {
  if (!tableEl) return { headers: [], rows: [] };

  const headers = [];
  const rows = [];

  const getCells = (trEl) => {
    if (!trEl) return [];
    if (typeof trEl.querySelectorAll === "function") {
      return Array.from(trEl.querySelectorAll("th, td"));
    }
    return (trEl.children || []).filter((child) => {
      const tag = String(child?.tagName || "").toUpperCase();
      return tag === "TH" || tag === "TD";
    });
  };

  const readCellText = (cell) =>
    String(cell?.textContent ?? "")
      .replace(/\r\n?/g, "\n")
      .trim();

  const theadRows =
    typeof tableEl.querySelectorAll === "function"
      ? Array.from(tableEl.querySelectorAll("thead tr"))
      : [];
  const tbodyRows =
    typeof tableEl.querySelectorAll === "function"
      ? Array.from(tableEl.querySelectorAll("tbody tr"))
      : [];

  if (theadRows.length > 0) {
    for (const cell of getCells(theadRows[0])) {
      headers.push(readCellText(cell));
    }
  }

  for (const tr of tbodyRows) {
    rows.push(getCells(tr).map(readCellText));
  }

  // Fallback: if the DOM has no thead/tbody nesting, read all tr directly
  if (headers.length === 0 && rows.length === 0 && typeof tableEl.querySelectorAll === "function") {
    const allTr = Array.from(tableEl.querySelectorAll("tr"));
    allTr.forEach((tr, idx) => {
      const values = getCells(tr).map(readCellText);
      if (idx === 0) headers.push(...values);
      else rows.push(values);
    });
  }

  return { headers, rows };
}

/**
 * Serialize table data as TSV (for "Copy table" pasting into a spreadsheet).
 */
export function serializeTableToTsv(headers = [], rows = []) {
  const cleanCell = (val) =>
    String(val ?? "")
      .replace(/\t/g, " ")
      .replace(/\r?\n/g, " ");

  const lines = [];
  if (Array.isArray(headers) && headers.length > 0) {
    lines.push(headers.map(cleanCell).join("\t"));
  }
  if (Array.isArray(rows)) {
    for (const row of rows) {
      lines.push((Array.isArray(row) ? row : []).map(cleanCell).join("\t"));
    }
  }
  return lines.join("\n");
}

function escapeCsvCell(value) {
  const str = String(value ?? "");
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serialize table data as strict RFC 4180 CSV (with a UTF-8 BOM by default so Excel does not garble non-ASCII text).
 */
export function serializeTableToCsv(headers = [], rows = [], { includeBom = true } = {}) {
  const lines = [];
  if (Array.isArray(headers) && headers.length > 0) {
    lines.push(headers.map(escapeCsvCell).join(","));
  }
  if (Array.isArray(rows)) {
    for (const row of rows) {
      lines.push((Array.isArray(row) ? row : []).map(escapeCsvCell).join(","));
    }
  }
  const body = lines.join("\r\n");
  return includeBom ? `\uFEFF${body}` : body;
}

async function defaultCopyText(text, { win = globalThis.window ?? null, doc = globalThis.document ?? null } = {}) {
  const value = String(text ?? "");
  const nav = win?.navigator ?? globalThis.navigator ?? null;
  if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
    await nav.clipboard.writeText(value);
    return true;
  }
  if (doc && typeof doc.createElement === "function" && doc.body && typeof doc.execCommand === "function") {
    const ta = doc.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;opacity:0;pointer-events:none;left:-9999px;";
    doc.body.appendChild(ta);
    ta.select?.();
    let ok = false;
    try {
      ok = Boolean(doc.execCommand("copy"));
    } finally {
      ta.remove?.();
    }
    return ok;
  }
  return false;
}

function encodeUtf8ToBase64(text) {
  const str = String(text ?? "");
  if (typeof TextEncoder === "function" && typeof btoa === "function") {
    const bytes = new TextEncoder().encode(str);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }
  if (typeof Buffer !== "undefined") {
    return Buffer.from(str, "utf8").toString("base64");
  }
  return "";
}

async function defaultTriggerCsvDownload(
  csvContent,
  filename,
  { doc = globalThis.document ?? null, win = globalThis.window ?? null } = {},
) {
  const androidBridge = win?.__geminiAndroidDownload ?? globalThis.window?.__geminiAndroidDownload ?? null;
  if (
    androidBridge &&
    (typeof androidBridge.saveBase64FileAsync === "function" ||
      typeof androidBridge.saveBase64File === "function")
  ) {
    const b64 = encodeUtf8ToBase64(csvContent);
    if (!b64) {
      throw new Error("Nothing to export");
    }
    // Group3-#12: STRICTLY await real disk write completion from Android before returning success!
    return await saveBase64ViaAndroidBridge(androidBridge, {
      filename: String(filename || "table.csv"),
      mimeType: "text/csv;charset=utf-8",
      base64: b64,
      win: win ?? globalThis.window ?? null,
    });
  }
  const urlApi = win?.URL ?? globalThis.URL ?? null;
  const BlobCtor = win?.Blob ?? globalThis.Blob ?? null;
  if (!doc || !urlApi || typeof urlApi.createObjectURL !== "function" || !BlobCtor) {
    return false;
  }
  const blob = new BlobCtor([csvContent], { type: "text/csv;charset=utf-8;" });
  const objectUrl = urlApi.createObjectURL(blob);
  const link = doc.createElement("a");
  link.href = objectUrl;
  link.setAttribute("download", filename);
  link.style.display = "none";
  doc.body?.appendChild?.(link);
  link.click?.();
  link.remove?.();
  if (typeof urlApi.revokeObjectURL === "function") {
    setTimeout(() => {
      try {
        urlApi.revokeObjectURL(objectUrl);
      } catch {
        // Ignore release errors
      }
    }, 1000).unref?.();
  }
  return true;
}

function findClosest(startEl, predicate, stopEl) {
  let cur = startEl;
  while (cur) {
    if (predicate(cur)) return cur;
    if (cur === stopEl) break;
    cur = cur.parentNode ?? null;
  }
  return null;
}

function findDescendant(rootEl, predicate) {
  if (!rootEl) return null;
  for (const child of rootEl.children || []) {
    if (predicate(child)) return child;
    const nested = findDescendant(child, predicate);
    if (nested) return nested;
  }
  return null;
}

/**
 * Bind single-container delegated clicks (no global listeners):
 * - Code-block "Copy code" and "Enable word wrap / Disable word wrap"
 * - Table "Copy table" and "Export CSV"
 * - Inline citation badge click-to-jump
 * - Optional code-block "Open in Canvas" callback
 */
export function bindMarkdownInteractions(
  containerEl,
  {
    doc = globalThis.document ?? null,
    win = globalThis.window ?? null,
    overlays = overlayManager,
    copyToClipboard = null,
    triggerDownload = null,
    onCitationClick = null,
    onOpenCodeInCanvas = null,
  } = {},
) {
  if (!containerEl || typeof containerEl.addEventListener !== "function") {
    return () => {};
  }

  const copyFn =
    typeof copyToClipboard === "function"
      ? copyToClipboard
      : (text) => defaultCopyText(text, { win, doc });

  const downloadFn =
    typeof triggerDownload === "function"
      ? triggerDownload
      : (content, filename) => defaultTriggerCsvDownload(content, filename, { doc, win });

  const onClick = async (event) => {
    const rawTarget = event?.target ?? null;
    if (!rawTarget) return;

    const actionEl = findClosest(
      rawTarget,
      (el) => Boolean(el?.getAttribute?.("data-action")),
      containerEl,
    );
    if (!actionEl) return;

    const action = actionEl.getAttribute("data-action");
    if (!action) return;

    if (action === "copy-code") {
      const codeBlock = findClosest(
        actionEl,
        (el) => el?.getAttribute?.("data-code-index") !== null && String(el.className || "").includes("gem-code-block"),
        containerEl,
      );
      const codeEl =
        codeBlock?.querySelector?.("pre code") ||
        findDescendant(codeBlock, (el) => String(el?.tagName || "").toUpperCase() === "CODE");
      const text = codeEl ? String(codeEl.textContent ?? "") : "";
      try {
        await copyFn(text);
        overlays?.toast?.(UI_COPY.streaming.copiedToClipboard, { type: "success" });
      } catch {
        overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
      }
      return;
    }

    if (action === "toggle-wrap") {
      const codeBlock = findClosest(
        actionEl,
        (el) => String(el?.className || "").includes("gem-code-block"),
        containerEl,
      );
      if (!codeBlock) return;
      const isCurrentlyWrapped =
        codeBlock.getAttribute?.("data-wrap") === "true" ||
        Boolean(codeBlock.classList?.contains?.("is-wrapped"));
      const nextWrapped = !isCurrentlyWrapped;
      codeBlock.setAttribute?.("data-wrap", nextWrapped ? "true" : "false");
      if (nextWrapped) {
        codeBlock.classList?.add?.("is-wrapped");
      } else if (typeof codeBlock.classList?.remove === "function") {
        codeBlock.classList.remove("is-wrapped");
      } else {
        codeBlock.className = String(codeBlock.className || "")
          .split(/\s+/)
          .filter((c) => c && c !== "is-wrapped")
          .join(" ");
      }

      const nextLabel = nextWrapped
        ? UI_COPY.streaming.disableWordWrap
        : UI_COPY.streaming.enableWordWrap;
      actionEl.setAttribute?.("aria-pressed", nextWrapped ? "true" : "false");
      actionEl.setAttribute?.("aria-label", nextLabel);
      actionEl.setAttribute?.("title", nextLabel);
      const labelSpan =
        actionEl.querySelector?.("span") ||
        findDescendant(actionEl, (el) => String(el?.tagName || "").toUpperCase() === "SPAN");
      if (labelSpan) {
        labelSpan.textContent = nextLabel;
      } else {
        actionEl.textContent = nextLabel;
      }
      return;
    }

    if (action === "open-code-canvas") {
      const codeBlock = findClosest(
        actionEl,
        (el) => String(el?.className || "").includes("gem-code-block"),
        containerEl,
      );
      const codeEl =
        codeBlock?.querySelector?.("pre code") ||
        findDescendant(codeBlock, (el) => String(el?.tagName || "").toUpperCase() === "CODE");
      const code = codeEl ? String(codeEl.textContent ?? "") : "";
      const language = codeBlock?.getAttribute?.("data-lang") || "plaintext";
      onOpenCodeInCanvas?.({ code, language });
      return;
    }

    if (action === "copy-table" || action === "export-csv") {
      const tableBlock = findClosest(
        actionEl,
        (el) => String(el?.className || "").includes("gem-table-block"),
        containerEl,
      );
      const tableEl =
        tableBlock?.querySelector?.("table") ||
        findDescendant(tableBlock, (el) => String(el?.tagName || "").toUpperCase() === "TABLE");
      const { headers, rows } = extractTableDataFromElement(tableEl);

      if (action === "copy-table") {
        const tsv = serializeTableToTsv(headers, rows);
        try {
          await copyFn(tsv);
          overlays?.toast?.(UI_COPY.streaming.copiedToClipboard, { type: "success" });
        } catch {
          overlays?.toast?.(UI_COPY.feedback.actionRollback, { type: "error" });
        }
        return;
      }

      const tableIdx = Number(tableBlock?.getAttribute?.("data-table-index") || 0) + 1;
      const csv = serializeTableToCsv(headers, rows, { includeBom: true });
      const filename = `gemini-table-${tableIdx}.csv`;
      try {
        const res = await downloadFn(csv, filename);
        if (res === false || (res && typeof res === "object" && res.ok === false)) {
          throw new Error(res?.error || UI_COPY.feedback.actionRollback);
        }
        overlays?.toast?.(RENDER_EXTENDED_COPY.csvExported, { type: "success" });
      } catch (err) {
        const msg = String(err?.message || "").trim();
        overlays?.toast?.(msg || UI_COPY.feedback.actionRollback, { type: "error" });
      }
      return;
    }

    if (action === "citation") {
      const idx = Number.parseInt(actionEl.getAttribute("data-citation-index") || "", 10);
      if (Number.isInteger(idx) && idx > 0) {
        onCitationClick?.(idx, actionEl);
      }
    }
  };

  containerEl.addEventListener("click", onClick);
  return () => {
    containerEl.removeEventListener?.("click", onClick);
  };
}
