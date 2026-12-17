/**
 * Strongly isolated GenUI live-preview security sandbox (M10 Frontend-Canvas).
 * - Always builds <iframe sandbox="allow-scripts">; never allows allow-same-origin, allow-top-navigation, allow-popups, or any privilege-escalating token.
 * - Injects a strict CSP first: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;
 * - Injects an error-capture bridge for window.onerror / capture error / unhandledrejection / securitypolicyviolation,
 *   reporting via five-fold-validated postMessage only to the current preview container, triggering a gentle fallback notice and one-click switch to source, never affecting main-site state or cookie security.
 */

import { UI_COPY } from "../core/ui-copy.js";

export const GENUI_SANDBOX_ATTR = "allow-scripts";

export const GENUI_FORBIDDEN_SANDBOX_TOKENS = Object.freeze([
  "allow-same-origin",
  "allow-top-navigation",
  "allow-top-navigation-by-user-activation",
  "allow-top-navigation-to-custom-protocols",
  "allow-popups",
  "allow-popups-to-escape-sandbox",
  "allow-modals",
  "allow-forms",
  "allow-downloads",
  "allow-pointer-lock",
  "allow-storage-access-by-user-activation",
]);

export const GENUI_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";

export const GENUI_BRIDGE_PROTOCOL = "gemini-genui-sandbox-v1";

export const GENUI_BRIDGE_EVENT_TYPES = Object.freeze([
  "ready",
  "runtime_error",
  "unhandled_rejection",
  "csp_violation",
  "sandbox_restricted",
]);

export const SANDBOX_INTERACTIVE_KINDS = Object.freeze([
  "html",
  "svg",
  "chart",
  "react",
]);

export const MAX_GENUI_SOURCE_BYTES = 2 * 1024 * 1024;
export const MAX_SANDBOX_ERRORS_PER_RENDER = 20;

const FORBIDDEN_TOKEN_SET = new Set(GENUI_FORBIDDEN_SANDBOX_TOKENS);
const BRIDGE_EVENT_TYPE_SET = new Set(GENUI_BRIDGE_EVENT_TYPES);
const INTERACTIVE_LANG_MAP = Object.freeze({
  html: "html",
  htm: "html",
  xhtml: "html",
  svg: "svg",
  jsx: "react",
  tsx: "react",
  react: "react",
  chart: "chart",
  chartjs: "chart",
  echarts: "chart",
});

const UTF8_ENCODER = typeof TextEncoder === "function" ? new TextEncoder() : null;

function utf8ByteLength(text) {
  const str = String(text ?? "");
  if (UTF8_ENCODER) {
    return UTF8_ENCODER.encode(str).length;
  }
  return str.length * 2;
}

function truncateToUtf8Bytes(text, maxBytes) {
  const str = String(text ?? "");
  if (utf8ByteLength(str) <= maxBytes) return str;
  let low = 0;
  let high = str.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (utf8ByteLength(str.slice(0, mid)) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return str.slice(0, low);
}

function escapeHtmlText(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/<\//g, "<\\/")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeClosingScriptTags(source) {
  return String(source ?? "").replace(/<\/script/gi, "<\\/script");
}

function clipText(value, maxLen = 512) {
  const str = String(value ?? "").trim();
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen)}…`;
}

function normalizeTheme(theme) {
  return String(theme ?? "").trim().toLowerCase() === "dark" ? "dark" : "light";
}

function resolveSandboxKind({ kind = "", language = "", content = "" } = {}) {
  const normKind = String(kind ?? "").trim().toLowerCase();
  if (SANDBOX_INTERACTIVE_KINDS.includes(normKind)) {
    return normKind;
  }
  const normLang = String(language ?? "").trim().toLowerCase();
  if (INTERACTIVE_LANG_MAP[normLang]) {
    return INTERACTIVE_LANG_MAP[normLang];
  }
  const trimmed = String(content ?? "").trim();
  if (/^<svg\b/i.test(trimmed)) return "svg";
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return "html";
  return "html";
}

export function generateSandboxChannelId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `genui_${globalThis.crypto.randomUUID().replace(/-/g, "")}`;
  }
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `genui_${hex}`;
  }
  const rand = Math.random().toString(36).slice(2, 12);
  return `genui_${Date.now().toString(36)}_${rand}`;
}

export function isSandboxPreviewable({
  kind = "",
  language = "",
  content = "",
  isInteractive = false,
} = {}) {
  const normKind = String(kind ?? "").trim().toLowerCase();
  const normLang = String(language ?? "").trim().toLowerCase();

  if (normKind === "document" && isInteractive !== true) {
    return false;
  }
  if (SANDBOX_INTERACTIVE_KINDS.includes(normKind)) {
    return true;
  }
  if (isInteractive === true) {
    return true;
  }
  if (Object.prototype.hasOwnProperty.call(INTERACTIVE_LANG_MAP, normLang)) {
    return true;
  }
  if (!normKind || normKind === "chip") {
    const trimmed = String(content ?? "").trim();
    if (/^<!doctype\s+html|^<html\b|^<svg\b/i.test(trimmed)) {
      return true;
    }
  }
  return false;
}

export function sanitizeArtifactMarkupForCsp(rawHtml = "") {
  const source = String(rawHtml ?? "");
  if (!source) return "";

  const withoutMeta = source.replace(/<meta\b[^>]*>/gi, (tag) => {
    if (/\bcontent-security-policy\b/i.test(tag)) {
      return "";
    }
    if (/\bhttp-equiv\s*=\s*(?:"[^"]*refresh[^"]*"|'[^']*refresh[^']*'|refresh\b)/i.test(tag)) {
      return "";
    }
    return tag;
  });

  return withoutMeta.replace(/<base\b[^>]*>/gi, "");
}

export function buildErrorBridgeScript({ channelId = "", renderSeq = 1 } = {}) {
  const safeChannelId = escapeJsonForScript(String(channelId || ""));
  const safeProtocol = escapeJsonForScript(GENUI_BRIDGE_PROTOCOL);
  const safeRenderSeq = Number.isFinite(Number(renderSeq)) ? Math.max(1, Math.floor(Number(renderSeq))) : 1;
  const maxErrors = MAX_SANDBOX_ERRORS_PER_RENDER;

  return [
    "(function(){",
    "'use strict';",
    `var PROTOCOL=${safeProtocol};`,
    `var CHANNEL_ID=${safeChannelId};`,
    `var RENDER_SEQ=${safeRenderSeq};`,
    `var MAX_ERRORS=${maxErrors};`,
    "var errorCount=0;",
    "var readySent=false;",
    "var lastSig='';",
    "var lastSigAt=0;",
    "function clip(val,max){",
    "  var s='';",
    "  try{s=String(val==null?'':val);}catch(_){s='';}",
    "  s=s.trim();",
    "  return s.length>max?s.slice(0,max):s;",
    "}",
    "function stripQuery(url){",
    "  var s=clip(url,512);",
    "  if(!s)return '';",
    "  var q=s.indexOf('?');",
    "  if(q!==-1)s=s.slice(0,q);",
    "  var h=s.indexOf('#');",
    "  if(h!==-1)s=s.slice(0,h);",
    "  return s;",
    "}",
    "function emit(type,detail){",
    "  var d=detail&&typeof detail==='object'?detail:{};",
    "  if(type!=='ready'){",
    "    if(errorCount>=MAX_ERRORS)return;",
    "    errorCount+=1;",
    "  }",
    "  var payload={",
    "    protocol:PROTOCOL,",
    "    channelId:CHANNEL_ID,",
    "    renderSeq:RENDER_SEQ,",
    "    type:type,",
    "    message:clip(d.message||'',512),",
    "    source:stripQuery(d.source||''),",
    "    line:Number(d.line)||0,",
    "    col:Number(d.col)||0,",
    "    violatedDirective:clip(d.violatedDirective||'',128),",
    "    timestamp:Date.now()",
    "  };",
    "  try{",
    "    if(window.parent&&window.parent!==window){",
    "      window.parent.postMessage(payload,'*');",
    "    }",
    "  }catch(_){}",
    "}",
    "function emitDeduplicated(type,detail){",
    "  var sig=type+'|'+(detail.message||'')+'|'+(detail.line||0)+'|'+(detail.col||0);",
    "  var now=Date.now();",
    "  if(sig===lastSig&&now-lastSigAt<50)return;",
    "  lastSig=sig;",
    "  lastSigAt=now;",
    "  emit(type,detail);",
    "}",
    "window.onerror=function(message,source,lineno,colno,error){",
    "  var msg=(error&&error.message)?error.message:message;",
    "  emitDeduplicated('runtime_error',{",
    "    message:msg||'Script runtime error',",
    "    source:source||'',",
    "    line:lineno||0,",
    "    col:colno||0",
    "  });",
    "  return true;",
    "};",
    "window.addEventListener('error',function(ev){",
    "  if(!ev)return;",
    "  if(ev.target&&ev.target!==window){",
    "    var tag=ev.target.tagName?String(ev.target.tagName).toLowerCase():'resource';",
    "    var resUrl=ev.target.src||ev.target.href||'';",
    "    emitDeduplicated('csp_violation',{",
    "      message:'Blocked external resource: '+tag,",
    "      source:resUrl,",
    "      violatedDirective:'default-src'",
    "    });",
    "    return;",
    "  }",
    "  var msg=(ev.error&&ev.error.message)?ev.error.message:(ev.message||'Script runtime error');",
    "  emitDeduplicated('runtime_error',{",
    "    message:msg,",
    "    source:ev.filename||'',",
    "    line:ev.lineno||0,",
    "    col:ev.colno||0",
    "  });",
    "},true);",
    "window.addEventListener('unhandledrejection',function(ev){",
    "  var reason=ev?ev.reason:null;",
    "  var msg='';",
    "  if(reason&&typeof reason==='object'&&reason.message){msg=reason.message;}",
    "  else{msg=reason!=null?String(reason):'Unhandled promise rejection';}",
    "  emitDeduplicated('unhandled_rejection',{message:msg});",
    "});",
    "document.addEventListener('securitypolicyviolation',function(ev){",
    "  if(!ev)return;",
    "  var directive=ev.effectiveDirective||ev.violatedDirective||'default-src';",
    "  emit('csp_violation',{",
    "    message:'CSP violation: '+directive,",
    "    source:ev.blockedURI||ev.sourceFile||'',",
    "    line:ev.lineNumber||0,",
    "    col:ev.columnNumber||0,",
    "    violatedDirective:directive",
    "  });",
    "});",
    "function sendReady(){",
    "  if(readySent)return;",
    "  readySent=true;",
    "  emit('ready',{message:'ready'});",
    "}",
    "if(document.readyState==='complete'||document.readyState==='interactive'){",
    "  setTimeout(sendReady,0);",
    "}else{",
    "  document.addEventListener('DOMContentLoaded',sendReady,{once:true});",
    "  window.addEventListener('load',sendReady,{once:true});",
    "}",
    "})();",
  ].join("");
}

function buildSandboxBaseStyle(theme) {
  const isDark = theme === "dark";
  const bg = isDark ? "#131314" : "#ffffff";
  const fg = isDark ? "#e3e3e3" : "#1f1f1f";
  const muted = isDark ? "#9aa0a6" : "#5f6368";
  const border = isDark ? "#2d2f31" : "#e5e7eb";
  return [
    `:root{color-scheme:${isDark ? "dark" : "light"};}`,
    `html,body{margin:0;padding:0;min-height:100%;background:${bg};color:${fg};font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",Roboto,Arial,sans-serif;-webkit-font-smoothing:antialiased;}`,
    `*,*::before,*::after{box-sizing:border-box;}`,
    `.gem-svg-stage{display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;background:${bg};}`,
    `.gem-svg-stage>svg{max-width:100%;max-height:calc(100vh - 40px);height:auto;display:block;}`,
    `.gem-chart-stage{min-height:100vh;padding:20px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;}`,
    `.gem-chart-stage canvas{max-width:100%;border:1px solid ${border};border-radius:12px;}`,
    `.gem-sandbox-placeholder{padding:24px;text-align:center;color:${muted};font-size:14px;}`,
  ].join("");
}

function buildRestrictedSignalScript({ channelId, renderSeq, reason }) {
  const payload = escapeJsonForScript({
    protocol: GENUI_BRIDGE_PROTOCOL,
    channelId: String(channelId || ""),
    renderSeq: Number(renderSeq) || 1,
    type: "sandbox_restricted",
    message: clipText(reason || "Sandbox preview restricted", 240),
    source: "",
    line: 0,
    col: 0,
    violatedDirective: "",
    timestamp: Date.now(),
  });
  return `try{if(window.parent&&window.parent!==window){window.parent.postMessage(${payload},'*');}}catch(_){}`;
}

function detectUncompiledReactOrModule(source) {
  const text = String(source ?? "").trim();
  if (!text) return false;
  if (/^\s*import\s+[\s\S]*?\bfrom\s+["'][^"']+["']/m.test(text)) {
    return true;
  }
  if (/^\s*import\s+["'][^"']+["']/m.test(text)) {
    return true;
  }
  if (/\bexport\s+(?:default\s+)?(?:function|const|let|var|class)\b/.test(text)) {
    return true;
  }
  if (!/<(?:!doctype|html|head|body|script)\b/i.test(text) && /<[A-Z][A-Za-z0-9]*[\s/>]/.test(text)) {
    return true;
  }
  return false;
}

function injectPreambleIntoHtmlDocument(sanitizedHtml, headPreamble, theme) {
  const html = String(sanitizedHtml ?? "");
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (match) => `${match}\n${headPreamble}`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (match) => `${match}\n<head>\n${headPreamble}\n</head>`);
  }
  if (/^<!doctype\b[^>]*>/i.test(html)) {
    return html.replace(
      /^<!doctype\b[^>]*>/i,
      (match) => `${match}\n<html lang="en" data-gem-theme="${theme}">\n<head>\n${headPreamble}\n</head>`,
    );
  }
  return `<!DOCTYPE html>\n<html lang="en" data-gem-theme="${theme}">\n<head>\n${headPreamble}\n</head>\n<body>\n${html}\n</body>\n</html>`;
}

export function buildSandboxSrcdoc({
  content = "",
  kind = "html",
  language = "",
  title = "",
  theme = "light",
  channelId = generateSandboxChannelId(),
  renderSeq = 1,
} = {}) {
  const resolvedSeq = Number.isFinite(Number(renderSeq)) ? Math.max(1, Math.floor(Number(renderSeq))) : 1;
  const resolvedChannel = String(channelId || "").trim() || generateSandboxChannelId();
  const resolvedTheme = normalizeTheme(theme);
  const resolvedKind = resolveSandboxKind({ kind, language, content });
  const safeTitle = escapeHtmlText(title || UI_COPY.canvasMedia.livePreview);

  const rawText = String(content ?? "");
  const totalBytes = utf8ByteLength(rawText);
  const truncated = totalBytes > MAX_GENUI_SOURCE_BYTES;
  const boundedSource = truncated ? truncateToUtf8Bytes(rawText, MAX_GENUI_SOURCE_BYTES) : rawText;

  const bridgeScript = buildErrorBridgeScript({
    channelId: resolvedChannel,
    renderSeq: resolvedSeq,
  });
  const baseStyle = buildSandboxBaseStyle(resolvedTheme);

  const headPreamble = [
    `<meta charset="UTF-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${GENUI_SANDBOX_CSP}">`,
    `<meta name="referrer" content="no-referrer">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1.0">`,
    `<title>${safeTitle}</title>`,
    `<script>${bridgeScript}</script>`,
    `<style data-gem-sandbox-base="1">${baseStyle}</style>`,
  ].join("\n");

  let preflightRestricted = false;
  let preflightReason = "";
  let srcdoc = "";

  if (truncated) {
    preflightRestricted = true;
    preflightReason = "SOURCE_EXCEEDS_2MIB_LIMIT";
    const signalScript = buildRestrictedSignalScript({
      channelId: resolvedChannel,
      renderSeq: resolvedSeq,
      reason: preflightReason,
    });
    srcdoc = [
      "<!DOCTYPE html>",
      `<html lang="en" data-gem-theme="${resolvedTheme}">`,
      "<head>",
      headPreamble,
      "</head>",
      "<body>",
      `<div class="gem-sandbox-placeholder"></div>`,
      `<script>${signalScript}</script>`,
      "</body>",
      "</html>",
    ].join("\n");
  } else if (resolvedKind === "svg") {
    const cleaned = sanitizeArtifactMarkupForCsp(boundedSource).trim();
    const bodyMarkup = /<svg\b/i.test(cleaned)
      ? `<div class="gem-svg-stage">${cleaned}</div>`
      : `<div class="gem-svg-stage"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"></svg></div>`;
    srcdoc = [
      "<!DOCTYPE html>",
      `<html lang="en" data-gem-theme="${resolvedTheme}">`,
      "<head>",
      headPreamble,
      "</head>",
      "<body>",
      bodyMarkup,
      "</body>",
      "</html>",
    ].join("\n");
  } else if (resolvedKind === "react") {
    if (/<(?:!doctype|html)\b/i.test(boundedSource)) {
      const cleaned = sanitizeArtifactMarkupForCsp(boundedSource);
      srcdoc = injectPreambleIntoHtmlDocument(cleaned, headPreamble, resolvedTheme);
    } else if (detectUncompiledReactOrModule(boundedSource)) {
      preflightRestricted = true;
      preflightReason = "REACT_BUNDLER_REQUIRED";
      const signalScript = buildRestrictedSignalScript({
        channelId: resolvedChannel,
        renderSeq: resolvedSeq,
        reason: preflightReason,
      });
      srcdoc = [
        "<!DOCTYPE html>",
        `<html lang="en" data-gem-theme="${resolvedTheme}">`,
        "<head>",
        headPreamble,
        "</head>",
        "<body>",
        `<div id="root"></div>`,
        `<script>${signalScript}</script>`,
        "</body>",
        "</html>",
      ].join("\n");
    } else {
      const cleaned = sanitizeArtifactMarkupForCsp(boundedSource);
      const isMarkup = /<[a-z][\s\S]*>/i.test(cleaned);
      const bodyMarkup = isMarkup
        ? `<div id="root">${cleaned}</div>`
        : `<div id="root"></div><script>${escapeClosingScriptTags(cleaned)}</script>`;
      srcdoc = [
        "<!DOCTYPE html>",
        `<html lang="en" data-gem-theme="${resolvedTheme}">`,
        "<head>",
        headPreamble,
        "</head>",
        "<body>",
        bodyMarkup,
        "</body>",
        "</html>",
      ].join("\n");
    }
  } else if (resolvedKind === "chart") {
    if (/<(?:!doctype|html|head|body|div|canvas|svg|script)\b/i.test(boundedSource)) {
      const cleaned = sanitizeArtifactMarkupForCsp(boundedSource);
      srcdoc = /<(?:!doctype|html)\b/i.test(cleaned)
        ? injectPreambleIntoHtmlDocument(cleaned, headPreamble, resolvedTheme)
        : [
            "<!DOCTYPE html>",
            `<html lang="en" data-gem-theme="${resolvedTheme}">`,
            "<head>",
            headPreamble,
            "</head>",
            "<body>",
            cleaned,
            "</body>",
            "</html>",
          ].join("\n");
    } else if (/^\s*import\s+[\s\S]*?\bfrom\s+["'][^"']+["']/m.test(boundedSource)) {
      preflightRestricted = true;
      preflightReason = "EXTERNAL_MODULE_RESTRICTED";
      const signalScript = buildRestrictedSignalScript({
        channelId: resolvedChannel,
        renderSeq: resolvedSeq,
        reason: preflightReason,
      });
      srcdoc = [
        "<!DOCTYPE html>",
        `<html lang="en" data-gem-theme="${resolvedTheme}">`,
        "<head>",
        headPreamble,
        "</head>",
        "<body>",
        `<div id="app" class="gem-chart-stage"><canvas id="chart"></canvas></div>`,
        `<script>${signalScript}</script>`,
        "</body>",
        "</html>",
      ].join("\n");
    } else {
      srcdoc = [
        "<!DOCTYPE html>",
        `<html lang="en" data-gem-theme="${resolvedTheme}">`,
        "<head>",
        headPreamble,
        "</head>",
        "<body>",
        `<div id="app" class="gem-chart-stage"><canvas id="chart" width="640" height="360"></canvas></div>`,
        `<script>${escapeClosingScriptTags(boundedSource)}</script>`,
        "</body>",
        "</html>",
      ].join("\n");
    }
  } else {
    const cleaned = sanitizeArtifactMarkupForCsp(boundedSource);
    srcdoc = /<(?:!doctype|html)\b/i.test(cleaned)
      ? injectPreambleIntoHtmlDocument(cleaned, headPreamble, resolvedTheme)
      : [
          "<!DOCTYPE html>",
          `<html lang="en" data-gem-theme="${resolvedTheme}">`,
          "<head>",
          headPreamble,
          "</head>",
          "<body>",
          cleaned,
          "</body>",
          "</html>",
        ].join("\n");
  }

  return {
    srcdoc,
    channelId: resolvedChannel,
    renderSeq: resolvedSeq,
    kind: resolvedKind,
    csp: GENUI_SANDBOX_CSP,
    truncated,
    preflightRestricted,
    preflightReason,
  };
}

function readAttr(target, name) {
  if (!target || typeof target !== "object") return null;
  if (typeof target.getAttribute === "function") {
    return target.getAttribute(name);
  }
  if (Object.prototype.hasOwnProperty.call(target, name)) {
    return target[name];
  }
  return null;
}

export function validateSandboxAttributes(iframeOrAttrs) {
  const violations = [];
  if (!iframeOrAttrs || typeof iframeOrAttrs !== "object") {
    return { valid: false, sandbox: "", violations: ["missing_iframe_element"] };
  }

  const rawSandbox = readAttr(iframeOrAttrs, "sandbox");
  const normalizedSandbox = String(rawSandbox ?? "").trim().replace(/\s+/g, " ");
  const tokens = normalizedSandbox
    ? normalizedSandbox
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
    : [];

  if (!tokens.includes(GENUI_SANDBOX_ATTR)) {
    violations.push("missing_allow_scripts");
  }

  for (const token of tokens) {
    if (FORBIDDEN_TOKEN_SET.has(token)) {
      violations.push(`forbidden_sandbox_token:${token}`);
    } else if (token !== GENUI_SANDBOX_ATTR) {
      violations.push(`unexpected_sandbox_token:${token}`);
    }
  }

  const rawSrc = readAttr(iframeOrAttrs, "src");
  if (rawSrc !== null && rawSrc !== undefined && String(rawSrc).trim() !== "") {
    violations.push("forbidden_src_attribute");
  }

  return {
    valid: violations.length === 0,
    sandbox: normalizedSandbox,
    violations,
  };
}

export function validateSandboxMessage(
  event,
  { expectedSource = null, expectedChannelId = "", expectedRenderSeq = undefined } = {},
) {
  if (!event || typeof event !== "object") return null;
  // Must come from the opaque sandbox origin without allow-same-origin (the string "null")
  if (event.origin !== "null") return null;
  if (!expectedSource || event.source !== expectedSource) return null;

  const data = event.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.protocol !== GENUI_BRIDGE_PROTOCOL) return null;

  const expectedCid = String(expectedChannelId ?? "").trim();
  const actualCid = String(data.channelId ?? "").trim();
  if (!expectedCid || actualCid !== expectedCid) return null;

  const seq = Number(data.renderSeq);
  if (!Number.isFinite(seq) || seq < 1) return null;
  if (expectedRenderSeq !== undefined && seq !== Number(expectedRenderSeq)) return null;

  const type = String(data.type ?? "").trim();
  if (!BRIDGE_EVENT_TYPE_SET.has(type)) return null;

  return {
    type,
    channelId: actualCid,
    renderSeq: Math.floor(seq),
    message: clipText(data.message || "", 512),
    source: clipText(data.source || "", 512),
    line: Number.isFinite(Number(data.line)) ? Math.max(0, Math.floor(Number(data.line))) : 0,
    col: Number.isFinite(Number(data.col)) ? Math.max(0, Math.floor(Number(data.col))) : 0,
    violatedDirective: clipText(data.violatedDirective || "", 128),
    timestamp: Number.isFinite(Number(data.timestamp)) ? Number(data.timestamp) : Date.now(),
  };
}

export function createSandboxIframeElement({
  doc = globalThis.document,
  title = "",
  channelId = "",
  kind = "html",
  srcdoc = "",
} = {}) {
  if (!doc || typeof doc.createElement !== "function") {
    throw new TypeError("createSandboxIframeElement requires a valid document instance");
  }

  const iframe = doc.createElement("iframe");
  iframe.className = "gem-sandbox-iframe";
  iframe.setAttribute("sandbox", GENUI_SANDBOX_ATTR);
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.setAttribute("allow", "");
  iframe.setAttribute("data-sandbox-channel", String(channelId || ""));
  iframe.setAttribute("data-genui-kind", String(kind || "html"));
  const resolvedTitle = String(title || UI_COPY.canvasMedia.livePreview);
  iframe.setAttribute("title", resolvedTitle);
  iframe.setAttribute("aria-label", resolvedTitle);
  if (typeof iframe.removeAttribute === "function") {
    iframe.removeAttribute("src");
  }

  const check = validateSandboxAttributes(iframe);
  if (!check.valid) {
    throw new Error(`GenUI sandbox attribute validation failed: ${check.violations.join(", ")}`);
  }

  iframe.setAttribute("srcdoc", String(srcdoc ?? ""));
  return iframe;
}

export function createGenUiSandbox({
  container = null,
  doc = globalThis.document ?? null,
  win = globalThis.window ?? null,
  onRequestSourceView = null,
  onDegraded = null,
  onReady = null,
  onStateChange = null,
} = {}) {
  let hostContainer = null;
  let hostEl = null;
  let frameWrapEl = null;
  let degradedEl = null;
  let degradedMsgEl = null;
  let switchSourceBtn = null;
  let retryBtn = null;
  let iframeEl = null;

  let destroyed = false;
  let listenerAttached = false;
  let renderSeq = 0;
  let lastRenderInput = null;

  const state = {
    status: "idle",
    channelId: "",
    renderSeq: 0,
    kind: "html",
    degradedMessage: "",
    errors: [],
    hasIframe: false,
  };

  function getSnapshot() {
    return Object.freeze({
      status: state.status,
      channelId: state.channelId,
      renderSeq: state.renderSeq,
      kind: state.kind,
      degradedMessage: state.degradedMessage,
      errors: Object.freeze(state.errors.map((item) => Object.freeze({ ...item }))),
      hasIframe: state.hasIframe,
    });
  }

  function notifyStateChange() {
    if (typeof onStateChange === "function") {
      try {
        onStateChange(getSnapshot());
      } catch {
        // Status-callback errors must not break the sandbox flow
      }
    }
  }

  function syncDomStatus() {
    if (!hostEl) return;
    const isDegraded = state.status === "degraded";
    hostEl.setAttribute("data-sandbox-status", state.status);
    hostEl.classList?.toggle?.("is-degraded", isDegraded);
    if (degradedEl) {
      degradedEl.hidden = !isDegraded;
      if (isDegraded) {
        degradedEl.removeAttribute?.("hidden");
      } else {
        degradedEl.setAttribute?.("hidden", "");
      }
    }
    if (degradedMsgEl) {
      degradedMsgEl.textContent = state.degradedMessage || UI_COPY.canvasMedia.sandboxRestricted;
    }
    if (iframeEl) {
      if (isDegraded) {
        iframeEl.setAttribute("aria-hidden", "true");
      } else {
        iframeEl.removeAttribute?.("aria-hidden");
      }
    }
  }

  function ensureHostDom() {
    if (!doc || typeof doc.createElement !== "function" || !hostContainer) return;
    if (hostEl && hostEl.parentNode === hostContainer) return;

    hostEl = doc.createElement("div");
    hostEl.className = "gem-sandbox-host";
    hostEl.setAttribute("data-sandbox-status", state.status);

    frameWrapEl = doc.createElement("div");
    frameWrapEl.className = "gem-sandbox-frame-wrap";

    degradedEl = doc.createElement("div");
    degradedEl.className = "gem-sandbox-degraded";
    degradedEl.setAttribute("role", "status");
    degradedEl.setAttribute("aria-live", "polite");
    degradedEl.hidden = true;
    degradedEl.setAttribute("hidden", "");

    const cardEl = doc.createElement("div");
    cardEl.className = "gem-sandbox-degraded-card";

    degradedMsgEl = doc.createElement("p");
    degradedMsgEl.className = "gem-sandbox-degraded-text";
    degradedMsgEl.textContent = UI_COPY.canvasMedia.sandboxRestricted;

    const actionsEl = doc.createElement("div");
    actionsEl.className = "gem-sandbox-degraded-actions";

    switchSourceBtn = doc.createElement("button");
    switchSourceBtn.type = "button";
    switchSourceBtn.className = "gem-sandbox-switch-source-btn";
    switchSourceBtn.setAttribute("data-action", "switch-source");
    switchSourceBtn.textContent = UI_COPY.canvasMedia.sourceCode;
    switchSourceBtn.addEventListener("click", () => {
      if (typeof onRequestSourceView === "function") {
        onRequestSourceView({
          channelId: state.channelId,
          renderSeq: state.renderSeq,
          errors: state.errors.slice(),
        });
      }
    });

    retryBtn = doc.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "gem-sandbox-retry-btn";
    retryBtn.setAttribute("data-action", "retry-sandbox");
    retryBtn.textContent = UI_COPY.feedback.clickToRetry;
    retryBtn.addEventListener("click", () => {
      reload();
    });

    actionsEl.appendChild(switchSourceBtn);
    actionsEl.appendChild(retryBtn);
    cardEl.appendChild(degradedMsgEl);
    cardEl.appendChild(actionsEl);
    degradedEl.appendChild(cardEl);

    hostEl.appendChild(frameWrapEl);
    hostEl.appendChild(degradedEl);

    if (typeof hostContainer.replaceChildren === "function") {
      hostContainer.replaceChildren(hostEl);
    } else {
      hostContainer.innerHTML = "";
      hostContainer.appendChild(hostEl);
    }
    syncDomStatus();
  }

  function removeCurrentIframe() {
    if (iframeEl) {
      try {
        iframeEl.setAttribute("srcdoc", "");
      } catch {
        // Ignore iframe cleanup errors during teardown
      }
      if (typeof iframeEl.remove === "function") {
        iframeEl.remove();
      } else if (iframeEl.parentNode && typeof iframeEl.parentNode.removeChild === "function") {
        iframeEl.parentNode.removeChild(iframeEl);
      }
    }
    iframeEl = null;
    state.hasIframe = false;
  }

  function triggerDegraded(errorInfo = {}) {
    if (destroyed) return;
    if (state.errors.length < MAX_SANDBOX_ERRORS_PER_RENDER) {
      state.errors.push({
        type: String(errorInfo.type || "sandbox_restricted"),
        message: clipText(errorInfo.message || "", 512),
        source: clipText(errorInfo.source || "", 512),
        line: Number(errorInfo.line) || 0,
        col: Number(errorInfo.col) || 0,
        violatedDirective: clipText(errorInfo.violatedDirective || "", 128),
        timestamp: Number(errorInfo.timestamp) || Date.now(),
      });
    }
    const wasAlreadyDegraded = state.status === "degraded";
    state.status = "degraded";
    state.degradedMessage = UI_COPY.canvasMedia.sandboxRestricted;
    syncDomStatus();
    notifyStateChange();

    if (!wasAlreadyDegraded && typeof onDegraded === "function") {
      try {
        onDegraded({
          message: state.degradedMessage,
          error: state.errors[state.errors.length - 1] || null,
          channelId: state.channelId,
          renderSeq: state.renderSeq,
        });
      } catch {
        // Fallback-callback errors are not rethrown
      }
    }
  }

  function handleWindowMessage(event) {
    if (destroyed || !iframeEl || !state.channelId) return;
    const expectedSource = iframeEl.contentWindow ?? null;
    const validated = validateSandboxMessage(event, {
      expectedSource,
      expectedChannelId: state.channelId,
      expectedRenderSeq: state.renderSeq,
    });
    if (!validated) return;

    if (validated.type === "ready") {
      if (state.status === "loading") {
        state.status = "ready";
        syncDomStatus();
        notifyStateChange();
        if (typeof onReady === "function") {
          try {
            onReady(validated);
          } catch {
            // Ignore ready-callback errors
          }
        }
      }
      return;
    }

    if (state.errors.length >= MAX_SANDBOX_ERRORS_PER_RENDER) {
      return;
    }
    triggerDegraded(validated);
  }

  function attachMessageListener() {
    if (listenerAttached || !win || typeof win.addEventListener !== "function") return;
    win.addEventListener("message", handleWindowMessage);
    listenerAttached = true;
  }

  function detachMessageListener() {
    if (!listenerAttached || !win || typeof win.removeEventListener !== "function") return;
    win.removeEventListener("message", handleWindowMessage);
    listenerAttached = false;
  }

  function mount(containerEl) {
    if (destroyed) return;
    hostContainer = containerEl ?? null;
    attachMessageListener();
    ensureHostDom();
    if (iframeEl && frameWrapEl && iframeEl.parentNode !== frameWrapEl) {
      if (typeof frameWrapEl.replaceChildren === "function") {
        frameWrapEl.replaceChildren(iframeEl);
      } else {
        frameWrapEl.innerHTML = "";
        frameWrapEl.appendChild(iframeEl);
      }
    }
    syncDomStatus();
  }

  function render({
    content = "",
    kind = "html",
    language = "",
    title = "",
    theme = "light",
  } = {}) {
    if (destroyed) {
      return { channelId: "", renderSeq, status: "idle" };
    }

    attachMessageListener();
    ensureHostDom();
    removeCurrentIframe();

    renderSeq += 1;
    const channelId = generateSandboxChannelId();
    lastRenderInput = {
      content: String(content ?? ""),
      kind: String(kind ?? "html"),
      language: String(language ?? ""),
      title: String(title ?? ""),
      theme: normalizeTheme(theme),
    };

    const built = buildSandboxSrcdoc({
      ...lastRenderInput,
      channelId,
      renderSeq,
    });

    state.channelId = built.channelId;
    state.renderSeq = built.renderSeq;
    state.kind = built.kind;
    state.errors = [];
    state.degradedMessage = "";
    state.status = "loading";

    if (doc && typeof doc.createElement === "function") {
      const nextIframe = createSandboxIframeElement({
        doc,
        title: lastRenderInput.title || UI_COPY.canvasMedia.livePreview,
        channelId: built.channelId,
        kind: built.kind,
        srcdoc: built.srcdoc,
      });
      iframeEl = nextIframe;
      state.hasIframe = true;
      if (frameWrapEl) {
        if (typeof frameWrapEl.replaceChildren === "function") {
          frameWrapEl.replaceChildren(nextIframe);
        } else {
          frameWrapEl.innerHTML = "";
          frameWrapEl.appendChild(nextIframe);
        }
      }
    }

    syncDomStatus();
    notifyStateChange();

    if (built.preflightRestricted) {
      triggerDegraded({
        type: "sandbox_restricted",
        message: built.preflightReason || "Sandbox preflight restricted",
      });
    }

    return {
      channelId: state.channelId,
      renderSeq: state.renderSeq,
      status: state.status,
    };
  }

  function reload() {
    if (destroyed || !lastRenderInput) return;
    render(lastRenderInput);
  }

  function setTheme(theme) {
    if (destroyed) return;
    const normalized = normalizeTheme(theme);
    if (!lastRenderInput) return;
    if (lastRenderInput.theme === normalized && state.status !== "idle") return;
    lastRenderInput = { ...lastRenderInput, theme: normalized };
    if (state.status !== "idle") {
      render(lastRenderInput);
    }
  }

  function clear() {
    renderSeq += 1;
    removeCurrentIframe();
    state.status = "idle";
    state.channelId = "";
    state.renderSeq = renderSeq;
    state.degradedMessage = "";
    state.errors = [];
    syncDomStatus();
    notifyStateChange();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    detachMessageListener();
    clear();
    if (hostEl && typeof hostEl.remove === "function") {
      hostEl.remove();
    }
    hostEl = null;
    frameWrapEl = null;
    degradedEl = null;
    degradedMsgEl = null;
    switchSourceBtn = null;
    retryBtn = null;
    hostContainer = null;
    lastRenderInput = null;
  }

  attachMessageListener();
  if (container) {
    mount(container);
  }

  return {
    mount,
    render,
    reload,
    setTheme,
    triggerDegraded,
    getState: getSnapshot,
    getIframe: () => iframeEl,
    clear,
    destroy,
  };
}
