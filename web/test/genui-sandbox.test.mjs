import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { UI_COPY } from "../src/core/ui-copy.js";
import { PANEL_MODES, createAppStore } from "../src/core/app-store.js";
import { createDraftStore } from "../src/core/draft-store.js";
import { OVERLAY_TYPES, createOverlayManager } from "../src/core/overlay-manager.js";
import { createApiClient } from "../src/core/api-client.js";

import {
  GENUI_SANDBOX_ATTR,
  GENUI_FORBIDDEN_SANDBOX_TOKENS,
  GENUI_SANDBOX_CSP,
  GENUI_BRIDGE_PROTOCOL,
  GENUI_BRIDGE_EVENT_TYPES,
  SANDBOX_INTERACTIVE_KINDS,
  MAX_GENUI_SOURCE_BYTES,
  MAX_SANDBOX_ERRORS_PER_RENDER,
  generateSandboxChannelId,
  isSandboxPreviewable,
  sanitizeArtifactMarkupForCsp,
  buildErrorBridgeScript,
  buildSandboxSrcdoc,
  validateSandboxAttributes,
  validateSandboxMessage,
  createSandboxIframeElement,
  createGenUiSandbox,
} from "../src/features/genui-sandbox.js";

import {
  CANVAS_MODES,
  CANVAS_EXPORT_FORMATS,
  CANVAS_RESIZE_LIMITS,
  CANVAS_OVERLAY_ID,
  CANVAS_EXPORT_POPOVER_ID,
  resolveCanvasFileExtension,
  sanitizeExportFilename,
  buildExportArtifact,
  normalizeCanvasPayload,
  createCanvasDrawer,
} from "../src/features/canvas-drawer.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_ROOT = path.resolve(__dirname, "..");

function createMockElement(tagName, ownerDoc) {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  const children = [];

  const el = {
    tagName: String(tagName || "div").toUpperCase(),
    parentNode: null,
    children,
    hidden: false,
    disabled: false,
    value: "",
    textContent: "",
    _innerHTML: "",
    contentWindow: tagName.toLowerCase() === "iframe" ? { __isMockIframeWindow: true } : null,
    style: {
      cssText: "",
      _props: new Map(),
      setProperty(k, v) {
        this._props.set(k, String(v));
      },
      getPropertyValue(k) {
        return this._props.get(k) || "";
      },
    },
    classList: {
      add(...names) {
        for (const n of names) classes.add(n);
      },
      remove(...names) {
        for (const n of names) classes.delete(n);
      },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
      contains(name) {
        return classes.has(name);
      },
    },
    get className() {
      return Array.from(classes).join(" ");
    },
    set className(val) {
      classes.clear();
      for (const item of String(val || "").split(/\s+/).filter(Boolean)) {
        classes.add(item);
      }
    },
    get innerHTML() {
      return this._innerHTML;
    },
    set innerHTML(val) {
      this._innerHTML = String(val ?? "");
      if (this._innerHTML === "") {
        for (const child of children) child.parentNode = null;
        children.length = 0;
      }
    },
    setAttribute(k, v) {
      attrs.set(String(k), String(v));
      if (k === "hidden") this.hidden = true;
    },
    getAttribute(k) {
      return attrs.has(String(k)) ? attrs.get(String(k)) : null;
    },
    removeAttribute(k) {
      attrs.delete(String(k));
      if (k === "hidden") this.hidden = false;
    },
    appendChild(child) {
      if (!child) return child;
      child.parentNode = el;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx !== -1) {
        children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    replaceChildren(...nextChildren) {
      for (const child of children) child.parentNode = null;
      children.length = 0;
      for (const child of nextChildren) {
        if (child) {
          child.parentNode = el;
          children.push(child);
        }
      }
    },
    remove() {
      if (el.parentNode) {
        el.parentNode.removeChild(el);
      }
    },
    contains(target) {
      if (target === el) return true;
      for (const child of children) {
        if (child.contains && child.contains(target)) return true;
      }
      return false;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = listeners.get(ev.type);
      if (!set) return;
      for (const fn of [...set]) fn(ev);
    },
    click() {
      el.dispatchEvent({ type: "click", target: el, stopPropagation() {}, preventDefault() {} });
    },
    focus() {
      ownerDoc.activeElement = el;
    },
    querySelector(selector) {
      return findFirst(el, selector);
    },
  };
  return el;
}

function matchesSimpleSelector(el, selector) {
  if (!el || typeof el !== "object") return false;
  if (selector.startsWith(".")) {
    return el.classList?.contains(selector.slice(1));
  }
  const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
  if (attrMatch) {
    return el.getAttribute?.(attrMatch[1]) === attrMatch[2];
  }
  return el.tagName === selector.toUpperCase();
}

function findFirst(root, selector) {
  for (const child of root.children || []) {
    if (matchesSimpleSelector(child, selector)) return child;
    const nested = findFirst(child, selector);
    if (nested) return nested;
  }
  return null;
}

function createMockDomEnv() {
  const winListeners = new Map();
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    documentElement: null,
    body: null,
    createElement(tag) {
      return createMockElement(tag, doc);
    },
    querySelector(sel) {
      return findFirst(doc.body, sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(docListeners.get(ev.type) || [])]) fn(ev);
    },
  };
  doc.documentElement = createMockElement("html", doc);
  doc.body = createMockElement("body", doc);

  const win = {
    innerWidth: 1440,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListeners.get(ev.type) || [])]) fn(ev);
    },
    getListenerCount(type) {
      return winListeners.get(type)?.size || 0;
    },
  };

  return { doc, win };
}

function createMockSessionStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

function createSseResponse(frames, status = 200) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const frame of frames) {
        const chunk = `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`;
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

// =========================================================================
// 1. iframe 沙箱属性强隔离断言
// =========================================================================
test("1. iframe 沙箱属性强隔离：仅允许 allow-scripts，严禁提权令牌与外部 src", () => {
  assert.equal(GENUI_SANDBOX_ATTR, "allow-scripts");
  assert.ok(GENUI_FORBIDDEN_SANDBOX_TOKENS.includes("allow-same-origin"));
  assert.ok(GENUI_FORBIDDEN_SANDBOX_TOKENS.includes("allow-top-navigation"));
  assert.ok(GENUI_FORBIDDEN_SANDBOX_TOKENS.includes("allow-popups"));

  const { doc } = createMockDomEnv();
  const channelId = generateSandboxChannelId();
  const iframe = createSandboxIframeElement({
    doc,
    title: "交互应用",
    channelId,
    kind: "html",
    srcdoc: "<!DOCTYPE html><html><body>hi</body></html>",
  });

  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
  assert.equal(iframe.getAttribute("referrerpolicy"), "no-referrer");
  assert.equal(iframe.getAttribute("allow"), "");
  assert.equal(iframe.getAttribute("src"), null);
  assert.equal(iframe.getAttribute("data-sandbox-channel"), channelId);
  assert.equal(iframe.getAttribute("data-genui-kind"), "html");

  const validCheck = validateSandboxAttributes(iframe);
  assert.equal(validCheck.valid, true);
  assert.deepEqual(validCheck.violations, []);

  for (const forbidden of GENUI_FORBIDDEN_SANDBOX_TOKENS) {
    const res = validateSandboxAttributes({ sandbox: `allow-scripts ${forbidden}` });
    assert.equal(res.valid, false, `必须拦截禁止令牌 ${forbidden}`);
    assert.ok(res.violations.some((v) => v.includes(forbidden)));
  }

  const withSrc = validateSandboxAttributes({
    sandbox: "allow-scripts",
    src: "https://evil.example/app.html",
  });
  assert.equal(withSrc.valid, false);
  assert.ok(withSrc.violations.includes("forbidden_src_attribute"));

  const emptySandbox = validateSandboxAttributes({ sandbox: "" });
  assert.equal(emptySandbox.valid, false);
  assert.ok(emptySandbox.violations.includes("missing_allow_scripts"));
});

// =========================================================================
// 2. 严格 CSP 与逃逸防线断言（HTML / SVG / Chart / React）
// =========================================================================
test("2. 严格 CSP 注入与防逃逸：覆盖 HTML/SVG/Chart/React 与 2 MiB 守卫", () => {
  const expectedCsp =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";
  assert.equal(GENUI_SANDBOX_CSP, expectedCsp);
  assert.deepEqual([...SANDBOX_INTERACTIVE_KINDS], ["html", "svg", "chart", "react"]);

  // isSandboxPreviewable 判定准确性
  assert.equal(isSandboxPreviewable({ kind: "html" }), true);
  assert.equal(isSandboxPreviewable({ kind: "svg" }), true);
  assert.equal(isSandboxPreviewable({ kind: "chart" }), true);
  assert.equal(isSandboxPreviewable({ kind: "react" }), true);
  assert.equal(isSandboxPreviewable({ kind: "document", isInteractive: false }), false);
  assert.equal(isSandboxPreviewable({ kind: "code", language: "python", isInteractive: false }), false);
  assert.equal(isSandboxPreviewable({ kind: "code", language: "json", isInteractive: false }), false);

  // 剥离恶意 meta CSP / refresh / base 标签
  const hostileHtml = `<!DOCTYPE html>
<html>
  <head>
    <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline' 'unsafe-eval'">
    <meta content="0;url=https://evil.example" http-equiv="refresh">
    <base href="https://evil.example/">
  </head>
  <body><div id="ok">safe</div></body>
</html>`;
  const cleaned = sanitizeArtifactMarkupForCsp(hostileHtml);
  assert.equal(/content-security-policy/i.test(cleaned), false);
  assert.equal(/http-equiv\s*=\s*["']?refresh/i.test(cleaned), false);
  assert.equal(/<base\b/i.test(cleaned), false);

  const builtHtml = buildSandboxSrcdoc({
    content: hostileHtml,
    kind: "html",
    title: "测试页",
    channelId: "genui_test_html",
    renderSeq: 1,
  });
  assert.equal(builtHtml.csp, expectedCsp);
  assert.equal(builtHtml.preflightRestricted, false);
  assert.equal(builtHtml.truncated, false);
  assert.ok(builtHtml.srcdoc.includes(`<meta http-equiv="Content-Security-Policy" content="${expectedCsp}">`));
  // 只存在唯一注入的严格 CSP，不能被原始恶意 CSP 污染
  assert.equal(builtHtml.srcdoc.includes("default-src *"), false);
  assert.equal(builtHtml.srcdoc.includes("https://evil.example/"), false);
  assert.ok(
    builtHtml.srcdoc.indexOf('http-equiv="Content-Security-Policy"') < builtHtml.srcdoc.indexOf("<script>"),
    "CSP 必须位于首条脚本之前",
  );

  // SVG 包装与 CSP
  const builtSvg = buildSandboxSrcdoc({
    content: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>',
    kind: "svg",
    channelId: "genui_test_svg",
  });
  assert.equal(builtSvg.kind, "svg");
  assert.ok(builtSvg.srcdoc.includes(expectedCsp));
  assert.ok(builtSvg.srcdoc.includes("gem-svg-stage"));
  assert.ok(builtSvg.srcdoc.includes("<circle"));

  // Chart 纯 JS 包装与 </script> 逃逸防护
  const builtChart = buildSandboxSrcdoc({
    content: 'const label = "</script><img src=x onerror=alert(1)>"; const ctx = document.getElementById("chart");',
    kind: "chart",
    channelId: "genui_test_chart",
  });
  assert.equal(builtChart.kind, "chart");
  assert.ok(builtChart.srcdoc.includes('<canvas id="chart"'));
  assert.equal(builtChart.srcdoc.includes("</script><img"), false);
  assert.ok(builtChart.srcdoc.includes("<\\/script><img"));

  // React 未编译裸模块 JSX 触发预检受限并通知父容器降级
  const builtReact = buildSandboxSrcdoc({
    content: 'import React from "react"; export default function App(){ return <Card />; }',
    kind: "react",
    channelId: "genui_test_react",
    renderSeq: 3,
  });
  assert.equal(builtReact.kind, "react");
  assert.equal(builtReact.preflightRestricted, true);
  assert.equal(builtReact.preflightReason, "REACT_BUNDLER_REQUIRED");
  assert.ok(builtReact.srcdoc.includes("sandbox_restricted"));

  // 超 2 MiB 安全截断守卫
  const oversized = "A".repeat(MAX_GENUI_SOURCE_BYTES + 1024);
  const builtBig = buildSandboxSrcdoc({
    content: oversized,
    kind: "html",
    channelId: "genui_test_big",
  });
  assert.equal(builtBig.truncated, true);
  assert.equal(builtBig.preflightRestricted, true);
  assert.equal(builtBig.preflightReason, "SOURCE_EXCEEDS_2MIB_LIMIT");
});

// =========================================================================
// 3. 异常捕获桥模板、五重 postMessage 校验与降级状态切换断言
// =========================================================================
test("3. 异常捕获桥模板、五重 postMessage 校验与降级切换断言", () => {
  const bridge = buildErrorBridgeScript({ channelId: "genui_chan_1", renderSeq: 2 });
  assert.ok(bridge.includes("window.onerror"));
  assert.ok(bridge.includes("addEventListener('error'"));
  assert.ok(bridge.includes("addEventListener('unhandledrejection'"));
  assert.ok(bridge.includes("addEventListener('securitypolicyviolation'"));
  assert.ok(bridge.includes(GENUI_BRIDGE_PROTOCOL));
  assert.ok(bridge.includes("genui_chan_1"));
  assert.equal(bridge.includes("</script"), false);

  // 验证桥脚本为合法可执行 JS 语法
  assert.doesNotThrow(() => new Function(bridge));

  const iframeWin = { id: "iframe-win-1" };
  const validEvent = {
    origin: "null",
    source: iframeWin,
    data: {
      protocol: GENUI_BRIDGE_PROTOCOL,
      channelId: "genui_chan_1",
      renderSeq: 2,
      type: "runtime_error",
      message: "ReferenceError: Chart is not defined",
      line: 12,
      col: 4,
    },
  };

  // 五重校验全部放行
  const parsed = validateSandboxMessage(validEvent, {
    expectedSource: iframeWin,
    expectedChannelId: "genui_chan_1",
    expectedRenderSeq: 2,
  });
  assert.ok(parsed);
  assert.equal(parsed.type, "runtime_error");
  assert.equal(parsed.line, 12);

  // 拒绝非 "null" 源（同源/跨站伪造）
  assert.equal(
    validateSandboxMessage({ ...validEvent, origin: "https://gemini.example.com" }, {
      expectedSource: iframeWin,
      expectedChannelId: "genui_chan_1",
      expectedRenderSeq: 2,
    }),
    null,
  );
  // 拒绝错误 source
  assert.equal(
    validateSandboxMessage({ ...validEvent, source: { id: "other" } }, {
      expectedSource: iframeWin,
      expectedChannelId: "genui_chan_1",
      expectedRenderSeq: 2,
    }),
    null,
  );
  // 拒绝错误 protocol
  assert.equal(
    validateSandboxMessage(
      { ...validEvent, data: { ...validEvent.data, protocol: "forged" } },
      { expectedSource: iframeWin, expectedChannelId: "genui_chan_1", expectedRenderSeq: 2 },
    ),
    null,
  );
  // 拒绝错误 channelId
  assert.equal(
    validateSandboxMessage(
      { ...validEvent, data: { ...validEvent.data, channelId: "other_chan" } },
      { expectedSource: iframeWin, expectedChannelId: "genui_chan_1", expectedRenderSeq: 2 },
    ),
    null,
  );
  // 拒绝过期 renderSeq
  assert.equal(
    validateSandboxMessage(
      { ...validEvent, data: { ...validEvent.data, renderSeq: 1 } },
      { expectedSource: iframeWin, expectedChannelId: "genui_chan_1", expectedRenderSeq: 2 },
    ),
    null,
  );
  // 拒绝未知事件类型
  assert.equal(
    validateSandboxMessage(
      { ...validEvent, data: { ...validEvent.data, type: "eval_host" } },
      { expectedSource: iframeWin, expectedChannelId: "genui_chan_1", expectedRenderSeq: 2 },
    ),
    null,
  );

  // 控制器降级流与洪泛上限保护
  const { doc, win } = createMockDomEnv();
  const hostContainer = doc.createElement("div");
  let switchedToSource = 0;
  let degradedCount = 0;
  let readyCount = 0;

  const sandbox = createGenUiSandbox({
    container: hostContainer,
    doc,
    win,
    onRequestSourceView: () => {
      switchedToSource += 1;
    },
    onDegraded: () => {
      degradedCount += 1;
    },
    onReady: () => {
      readyCount += 1;
    },
  });

  const info = sandbox.render({
    content: "<div>hello</div>",
    kind: "html",
    title: "测试沙箱",
  });
  const iframe = sandbox.getIframe();
  assert.ok(iframe);
  assert.equal(sandbox.getState().status, "loading");

  // 伪造消息被静默丢弃
  win.dispatchEvent({
    type: "message",
    origin: "https://evil.example",
    source: iframe.contentWindow,
    data: {
      protocol: GENUI_BRIDGE_PROTOCOL,
      channelId: info.channelId,
      renderSeq: info.renderSeq,
      type: "runtime_error",
      message: "forged",
    },
  });
  assert.equal(sandbox.getState().status, "loading");

  // 合法 ready 消息进入 ready
  win.dispatchEvent({
    type: "message",
    origin: "null",
    source: iframe.contentWindow,
    data: {
      protocol: GENUI_BRIDGE_PROTOCOL,
      channelId: info.channelId,
      renderSeq: info.renderSeq,
      type: "ready",
      message: "ready",
    },
  });
  assert.equal(sandbox.getState().status, "ready");
  assert.equal(readyCount, 1);

  // 连续洪泛错误受 MAX_SANDBOX_ERRORS_PER_RENDER 限制，且精准展示中文降级提示与切换源码按钮
  for (let i = 0; i < MAX_SANDBOX_ERRORS_PER_RENDER + 10; i += 1) {
    win.dispatchEvent({
      type: "message",
      origin: "null",
      source: iframe.contentWindow,
      data: {
        protocol: GENUI_BRIDGE_PROTOCOL,
        channelId: info.channelId,
        renderSeq: info.renderSeq,
        type: "csp_violation",
        message: `err-${i}`,
        violatedDirective: "connect-src",
      },
    });
  }

  const degradedState = sandbox.getState();
  assert.equal(degradedState.status, "degraded");
  assert.equal(degradedState.degradedMessage, UI_COPY.canvasMedia.sandboxRestricted);
  assert.equal(degradedState.degradedMessage, "This preview is restricted in the security sandbox. Switch to source code to view it.");
  assert.equal(degradedState.errors.length, MAX_SANDBOX_ERRORS_PER_RENDER);
  assert.equal(degradedCount, 1);

  const switchBtn = hostContainer.querySelector('[data-action="switch-source"]');
  assert.ok(switchBtn);
  assert.equal(switchBtn.textContent, UI_COPY.canvasMedia.sourceCode);
  switchBtn.click();
  assert.equal(switchedToSource, 1);

  assert.equal(win.getListenerCount("message"), 1);
  sandbox.destroy();
  assert.equal(win.getListenerCount("message"), 0);
  assert.equal(sandbox.getIframe(), null);
});

// =========================================================================
// 4. 真实 Chromium 沙箱隔离实测（PLAYWRIGHT_BROWSERS_PATH=/root/.cache/ms-playwright）
// =========================================================================
test("4. 真实 Chromium 沙箱实测：CSP 拦截外链外泄、阻断同源 Cookie 读取、合规应用运行与画布交互", async () => {
  const requireFromServer = createRequire(new URL("../../server/package.json", import.meta.url));
  const { chromium } = requireFromServer("playwright");

  const exfilHits = [];
  const mimeByExt = {
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/exfil") {
      exfilHits.push({
        url: req.url,
        cookie: req.headers.cookie || "",
        method: req.method,
      });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("leaked");
      return;
    }

    if (reqUrl.pathname === "/harness.html") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "gem_host_secret=topsecret_host_cookie; Path=/",
      });
      res.end(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>M10 Sandbox Harness</title>
  <link rel="stylesheet" href="/src/styles/canvas.css">
</head>
<body>
  <div id="split" class="workspace-split">
    <div id="sandbox-root" style="width:600px;height:360px;"></div>
    <div id="drawer-root"></div>
  </div>
  <script type="module">
    import { createGenUiSandbox, validateSandboxAttributes } from "/src/features/genui-sandbox.js";
    import { createCanvasDrawer } from "/src/features/canvas-drawer.js";
    import { createAppStore } from "/src/core/app-store.js";
    import { createDraftStore } from "/src/core/draft-store.js";
    import { createOverlayManager } from "/src/core/overlay-manager.js";
    import { createApiClient } from "/src/core/api-client.js";

    window.__HOST_GUARD__ = "INTACT_HOST_STATE";
    window.__M10__ = {
      createGenUiSandbox,
      validateSandboxAttributes,
      createCanvasDrawer,
      createAppStore,
      createDraftStore,
      createOverlayManager,
      createApiClient,
    };
  </script>
</body>
</html>`);
      return;
    }

    if (reqUrl.pathname.startsWith("/src/")) {
      const safeRel = path.normalize(reqUrl.pathname.slice(1));
      const absPath = path.resolve(WEB_ROOT, safeRel);
      if (!absPath.startsWith(path.join(WEB_ROOT, "src") + path.sep)) {
        res.writeHead(403);
        res.end("forbidden");
        return;
      }
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        const ext = path.extname(absPath);
        res.writeHead(200, { "content-type": mimeByExt[ext] || "application/octet-stream" });
        fs.createReadStream(absPath).pipe(res);
        return;
      }
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let browser = null;
  try {
    const launchArgs =
      process.platform === "linux"
        ? (process.arch === "arm64" ? ["--no-sandbox", "--no-zygote"] : ["--no-sandbox"])
        : [];
    const launchOptions = { headless: true, args: launchArgs };
    // If the Playwright-bundled browser build is not installed (version skew
    // between the server package and the local browser cache), fall back to
    // the newest locally installed Chromium instead of failing to launch.
    if (!fs.existsSync(chromium.executablePath())) {
      const browsersRoot =
        process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), ".cache", "ms-playwright");
      const candidates = [];
      if (fs.existsSync(browsersRoot)) {
        for (const entry of fs.readdirSync(browsersRoot).sort().reverse()) {
          candidates.push(
            path.join(browsersRoot, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
            path.join(browsersRoot, entry, "chrome-linux64", "chrome"),
            path.join(browsersRoot, entry, "chrome-linux", "chrome"),
          );
        }
      }
      const fallbackExecutable = candidates.find((candidate) => fs.existsSync(candidate));
      if (fallbackExecutable) launchOptions.executablePath = fallbackExecutable;
    }
    browser = await chromium.launch(launchOptions);
    const context = await browser.newContext();
    const page = await context.newPage();

    const dialogsTriggered = [];
    page.on("dialog", async (dialog) => {
      dialogsTriggered.push(dialog.type());
      await dialog.dismiss();
    });

    await page.goto(`${baseUrl}/harness.html`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => Boolean(window.__M10__));

    // (a) 沙箱内尝试外链 fetch + img 外泄：CSP 彻底拦截（服务器 0 命中）并自动切入中文降级态
    const exfilResult = await page.evaluate(async (exfilUrl) => {
      const root = document.getElementById("sandbox-root");
      let sourceSwitchTriggered = 0;
      const sb = window.__M10__.createGenUiSandbox({
        container: root,
        onRequestSourceView: () => {
          sourceSwitchTriggered += 1;
        },
      });
      sb.render({
        kind: "html",
        title: "外链测试",
        content: `
          <img src="${exfilUrl}?via=img" alt="x">
          <script>
            fetch("${exfilUrl}?via=fetch").catch(function(){});
          <\/script>
        `,
      });
      const iframe = sb.getIframe();
      const attrCheck = window.__M10__.validateSandboxAttributes(iframe);

      await new Promise((resolve) => {
        const start = Date.now();
        const timer = setInterval(() => {
          if (sb.getState().status === "degraded" || Date.now() - start > 4000) {
            clearInterval(timer);
            resolve();
          }
        }, 40);
      });

      const degradedText = root.querySelector(".gem-sandbox-degraded-text")?.textContent || "";
      const switchBtn = root.querySelector('[data-action="switch-source"]');
      switchBtn?.click();

      const snapshot = sb.getState();
      sb.destroy();
      return {
        attrCheck,
        status: snapshot.status,
        degradedText,
        errorTypes: snapshot.errors.map((e) => e.type),
        sourceSwitchTriggered,
      };
    }, `${baseUrl}/exfil`);

    assert.equal(exfilHits.length, 0, "CSP 必须彻底拦截沙箱内所有外链外泄请求");
    assert.equal(exfilResult.attrCheck.valid, true);
    assert.equal(exfilResult.status, "degraded");
    assert.equal(exfilResult.degradedText, "This preview is restricted in the security sandbox. Switch to source code to view it.");
    assert.ok(exfilResult.errorTypes.includes("csp_violation"));
    assert.equal(exfilResult.sourceSwitchTriggered, 1);

    // (b) 沙箱内尝试同源读取 Cookie / parent DOM / localStorage：抛出 SecurityError，主站 Cookie 与状态 100% 完好
    const escapeResult = await page.evaluate(async () => {
      const root = document.getElementById("sandbox-root");
      const sb = window.__M10__.createGenUiSandbox({ container: root });
      sb.render({
        kind: "html",
        title: "同源逃逸测试",
        content: `<script>
          window.__stolen = window.parent.document.cookie;
          window.localStorage.setItem("pwn", "1");
        <\/script>`,
      });

      await new Promise((resolve) => {
        const start = Date.now();
        const timer = setInterval(() => {
          if (sb.getState().status === "degraded" || Date.now() - start > 4000) {
            clearInterval(timer);
            resolve();
          }
        }, 40);
      });

      const snapshot = sb.getState();
      sb.destroy();
      return {
        status: snapshot.status,
        errorCount: snapshot.errors.length,
        hostCookie: document.cookie,
        hostGuard: window.__HOST_GUARD__,
      };
    });

    assert.equal(escapeResult.status, "degraded");
    assert.ok(escapeResult.errorCount >= 1);
    assert.ok(escapeResult.hostCookie.includes("gem_host_secret=topsecret_host_cookie"));
    assert.equal(escapeResult.hostGuard, "INTACT_HOST_STATE");
    assert.equal(exfilHits.length, 0);

    // (c) 合规交互式 HTML+JS 应用正常运行并上报 ready
    await page.evaluate(async () => {
      const root = document.getElementById("sandbox-root");
      const sb = window.__M10__.createGenUiSandbox({ container: root });
      window.__ACTIVE_SB__ = sb;
      sb.render({
        kind: "html",
        title: "合规计数器",
        content: `<button id="inc-btn" type="button">0</button><script>
          var n = 0;
          document.getElementById("inc-btn").addEventListener("click", function(){
            n += 1;
            this.textContent = String(n);
          });
        <\/script>`,
      });
      await new Promise((resolve) => {
        const start = Date.now();
        const timer = setInterval(() => {
          if (sb.getState().status === "ready" || Date.now() - start > 4000) {
            clearInterval(timer);
            resolve();
          }
        }, 30);
      });
    });

    const frameLocator = page.frameLocator("#sandbox-root iframe.gem-sandbox-iframe");
    await frameLocator.locator("#inc-btn").click();
    const counterText = await frameLocator.locator("#inc-btn").textContent();
    assert.equal(counterText, "1");

    const okState = await page.evaluate(() => {
      const s = window.__ACTIVE_SB__.getState();
      window.__ACTIVE_SB__.destroy();
      return s;
    });
    assert.equal(okState.status, "ready");
    assert.equal(okState.errors.length, 0);

    // (d) 真实浏览器分屏画布工作台 + Escape LIFO 逐级收起
    const drawerE2e = await page.evaluate(async () => {
      const splitEl = document.getElementById("split");
      const drawerRoot = document.getElementById("drawer-root");
      const store = window.__M10__.createAppStore({
        initialState: { user: { id: "u1", role: "user" }, cid: "c_browser_1" },
      });
      const drafts = window.__M10__.createDraftStore();
      const overlays = window.__M10__.createOverlayManager({ autoAttach: true });
      const drawer = window.__M10__.createCanvasDrawer({
        container: drawerRoot,
        splitContainer: splitEl,
        store,
        drafts,
        overlays,
        draftDebounceMs: 0,
        renderMarkdown: (md) => `<p class="injected-md">${md}</p>`,
      });

      await drawer.open(
        {
          canvasId: "cv_browser_doc",
          title: "设计文档",
          kind: "document",
          content: "初始正文",
        },
        { cid: "c_browser_1" },
      );

      const hasInjectedMd = Boolean(drawerRoot.querySelector(".injected-md"));
      drawer.setMode("code");
      const ta = drawerRoot.querySelector(".gem-canvas-editor");
      ta.value = "已编辑正文";
      ta.dispatchEvent(new Event("input", { bubbles: true }));

      const stashVisible = !drawerRoot.querySelector(".gem-canvas-stash-bar").hidden;
      const stashText = drawerRoot.querySelector(".gem-canvas-stash-bar").textContent;

      // 打开导出菜单，测试 Escape LIFO：第一次关菜单、第二次关画布
      drawer.openExportMenu();
      const menuOpenBeforeEsc = drawer.getState().exportMenuOpen;
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      const afterFirstEsc = {
        exportMenuOpen: drawer.getState().exportMenuOpen,
        drawerOpen: drawer.getState().open,
      };
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      const afterSecondEsc = {
        drawerOpen: drawer.getState().open,
        hasCanvasClass: splitEl.classList.contains("has-canvas"),
        stashedAfterClose: drafts.getCanvasDraft("c_browser_1", "cv_browser_doc")?.content || "",
      };

      drawer.destroy();
      overlays.destroy();
      store.destroy();
      return {
        hasInjectedMd,
        stashVisible,
        stashText,
        menuOpenBeforeEsc,
        afterFirstEsc,
        afterSecondEsc,
      };
    });

    assert.equal(drawerE2e.hasInjectedMd, true);
    assert.equal(drawerE2e.stashVisible, true);
    assert.ok(drawerE2e.stashText.includes("Unsynced changes stashed"));
    assert.ok(drawerE2e.stashText.includes("Discard unsynced changes"));
    assert.equal(drawerE2e.menuOpenBeforeEsc, true);
    assert.deepEqual(drawerE2e.afterFirstEsc, { exportMenuOpen: false, drawerOpen: true });
    assert.deepEqual(drawerE2e.afterSecondEsc, {
      drawerOpen: false,
      hasCanvasClass: false,
      stashedAfterClose: "已编辑正文",
    });
    assert.deepEqual(dialogsTriggered, [], "全流程严禁触发任何浏览器原生弹窗");
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

// =========================================================================
// 5. 分屏画布解耦注入 renderMarkdown 与关闭暂存断言
// =========================================================================
test("5. 分屏画布通过回调注入 renderMarkdown，打开/关闭与草稿暂存正常", async () => {
  const { doc, win } = createMockDomEnv();
  const container = doc.createElement("div");
  const splitContainer = doc.createElement("div");
  const storage = createMockSessionStorage();

  const store = createAppStore({
    doc,
    win,
    themeStorage: storage,
    initialState: { user: { id: "u1", role: "user" }, cid: "cid_canvas_1" },
  });
  const drafts = createDraftStore({ storage });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });
  const api = createApiClient({
    fetchImpl: async (url) => {
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });

  const renderMarkdownCalls = [];
  const drawer = createCanvasDrawer({
    container,
    splitContainer,
    store,
    drafts,
    overlays,
    api,
    doc,
    win,
    renderMarkdown: (md) => {
      renderMarkdownCalls.push(md);
      return `<section data-md="1">${md}</section>`;
    },
  });

  const openRes = await drawer.open(
    {
      canvasId: "cv_doc_1",
      title: "产品架构说明",
      kind: "document",
      content: "# 标题\n正文内容",
    },
    { cid: "cid_canvas_1" },
  );

  assert.equal(openRes.opened, true);
  assert.equal(openRes.releasedTask, false);
  assert.equal(store.getState().activePanel, PANEL_MODES.CANVAS);
  assert.equal(store.getState().canvasState.open, true);
  assert.deepEqual(renderMarkdownCalls, ["# 标题\n正文内容"]);
  assert.equal(splitContainer.classList.contains("has-canvas"), true);

  // 关闭画布时未提交修改自动暂存并清理浮层
  drawer.updateContent("# 标题\n未提交修改");
  drawer.close();
  assert.equal(drawer.getState().open, false);
  assert.equal(overlays.has(CANVAS_OVERLAY_ID), false);
  assert.equal(drafts.getCanvasDraft("cid_canvas_1", "cv_doc_1")?.content, "# 标题\n未提交修改");

  drawer.destroy();
  overlays.destroy();
  store.destroy();
});

// =========================================================================
// 6. 双态切换、行内编辑、Undo/Redo、自动暂存、一键回滚、临时对话隔离与 LIFO
// =========================================================================
test("6. 双态切换、自动暂存、一键回滚、临时对话零落存与 overlayManager LIFO 收起", async () => {
  const { doc, win } = createMockDomEnv();
  const container = doc.createElement("div");
  const storage = createMockSessionStorage();

  const store = createAppStore({
    doc,
    win,
    themeStorage: storage,
    initialState: { user: { id: "u1", role: "user" }, cid: "cid_edit_1" },
  });
  const drafts = createDraftStore({ storage });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  const drawer = createCanvasDrawer({
    container,
    store,
    drafts,
    overlays,
    doc,
    win,
    draftDebounceMs: 0,
  });

  await drawer.open(
    {
      canvasId: "cv_html_1",
      title: "交互卡片",
      kind: "html",
      content: "<h1>V1</h1>",
    },
    { cid: "cid_edit_1" },
  );

  assert.deepEqual([...CANVAS_MODES], ["preview", "code"]);
  assert.equal(drawer.getState().mode, "preview");
  assert.equal(drawer.getState().dirty, false);

  // 切换源代码并编辑 + Undo/Redo
  drawer.setMode("code");
  assert.equal(drawer.getState().mode, "code");
  drawer.updateContent("<h1>V2</h1>", { immediateStash: true });
  drawer.updateContent("<h1>V3</h1>", { immediateStash: true });
  assert.equal(drawer.getState().dirty, true);
  assert.equal(drafts.getCanvasDraft("cid_edit_1", "cv_html_1")?.content, "<h1>V3</h1>");

  assert.equal(drawer.undo(), true);
  assert.equal(drawer.getState().content, "<h1>V2</h1>");
  assert.equal(drawer.redo(), true);
  assert.equal(drawer.getState().content, "<h1>V3</h1>");

  // 顶部提示条文案核验
  const stashBar = container.querySelector(".gem-canvas-stash-bar");
  assert.equal(stashBar.hidden, false);

  // 分屏比例夹紧
  assert.equal(drawer.setSplitRatio(0.95), CANVAS_RESIZE_LIMITS.maxRatio);
  assert.equal(drawer.setSplitRatio(0.1), 0.28);

  // 全屏展开与还原
  assert.equal(drawer.toggleFullscreen(), true);
  assert.equal(store.getState().canvasState.fullscreen, true);
  assert.equal(drawer.toggleFullscreen(false), false);

  // 导出菜单注册 POPOVER(300) 高于 DRAWER(100)：按 Esc 优先关导出菜单
  drawer.openExportMenu();
  assert.equal(overlays.has(CANVAS_EXPORT_POPOVER_ID), true);
  assert.equal(overlays.getTop().type, OVERLAY_TYPES.POPOVER);

  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(drawer.getState().exportMenuOpen, false);
  assert.equal(drawer.getState().open, true);

  // 免拦收起抽屉再重新打开 -> 自动恢复暂存修改
  await overlays.handleKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(drawer.getState().open, false);

  const reopenRes = await drawer.open(
    {
      canvasId: "cv_html_1",
      title: "交互卡片",
      kind: "html",
      content: "<h1>V1</h1>",
    },
    { cid: "cid_edit_1" },
  );
  assert.equal(reopenRes.restoredDraft, true);
  assert.equal(drawer.getState().content, "<h1>V3</h1>");
  assert.equal(drawer.getState().dirty, true);

  // 一键“放弃未同步修改”回滚至上游版本
  const discardRes = drawer.discardUnsyncedEdits();
  assert.equal(discardRes.discarded, true);
  assert.equal(discardRes.content, "<h1>V1</h1>");
  assert.equal(drawer.getState().dirty, false);
  assert.equal(drafts.getCanvasDraft("cid_edit_1", "cv_html_1"), null);

  // 临时对话严格零落存
  await drawer.open(
    {
      canvasId: "cv_temp_1",
      title: "临时画布",
      kind: "document",
      content: "原文",
    },
    { cid: "temp_session_99", isTemporary: true },
  );
  drawer.updateContent("临时修改", { immediateStash: true });
  drawer.close();
  assert.equal(drafts.getCanvasDraft("temp_session_99", "cv_temp_1", { isTemporary: true }), null);
  assert.equal(Object.keys(storage.dump()).some((k) => k.includes("temp_session_99")), false);

  drawer.destroy();
  overlays.destroy();
  store.destroy();
});

// =========================================================================
// 7. 流式写回上游、三元组防串台校验、失败回滚与 4 格式导出断言
// =========================================================================
test("7. syncToUpstream 三元组防串台校验、失败原子回滚不丢稿与 4 格式导出", async () => {
  const { doc, win } = createMockDomEnv();
  const container = doc.createElement("div");
  const storage = createMockSessionStorage();

  const store = createAppStore({
    doc,
    win,
    themeStorage: storage,
    initialState: { user: { id: "u_real", role: "user" }, cid: "cid_sync_1" },
  });
  const drafts = createDraftStore({ storage });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  let syncMode = "success_with_crosstalk";
  let syncFetchCount = 0;
  let exportUpstreamMode = "url";

  const fetchMock = async (url, init) => {
    const pathStr = String(url);
    if (pathStr.includes("/canvas/sync")) {
      syncFetchCount += 1;
      const body = JSON.parse(init.body);
      if (syncMode === "success_with_crosstalk") {
        return createSseResponse([
          // 串台帧 1：错误 userId，必须被静默丢弃
          {
            event: "canvas",
            data: {
              userId: "u_other",
              cid: "cid_sync_1",
              requestId: body.requestId,
              canvas: { content: "POISONED_BY_OTHER_USER" },
            },
          },
          // 串台帧 2：错误 cid，必须被静默丢弃
          {
            event: "canvas",
            data: {
              userId: "u_real",
              cid: "cid_other",
              requestId: body.requestId,
              canvas: { content: "POISONED_BY_OTHER_CID" },
            },
          },
          // 串台帧 3：错误 requestId，必须被静默丢弃
          {
            event: "done",
            data: {
              userId: "u_real",
              cid: "cid_sync_1",
              requestId: "req_stale",
              content: "POISONED_BY_STALE_REQ",
            },
          },
          // 合法帧：匹配 { userId, cid, requestId } 三元组
          {
            event: "status",
            data: {
              userId: "u_real",
              cid: "cid_sync_1",
              requestId: body.requestId,
              text: "正在同步到对话…",
            },
          },
          {
            event: "done",
            data: {
              userId: "u_real",
              cid: "cid_sync_1",
              requestId: body.requestId,
              canvas: { canvasId: "cv_sync_1", content: "上游确认版本 V2" },
            },
          },
        ]);
      }

      if (syncMode === "error_rollback") {
        return createSseResponse([
          {
            event: "delta",
            data: {
              userId: "u_real",
              cid: "cid_sync_1",
              requestId: body.requestId,
              content: "半截流式内容",
            },
          },
          {
            event: "error",
            data: {
              userId: "u_real",
              cid: "cid_sync_1",
              requestId: body.requestId,
              code: "UPSTREAM_BUSY",
              status: 503,
              message: "Upstream overloaded",
            },
          },
        ]);
      }
    }

    if (pathStr.includes("/canvas/export")) {
      const body = JSON.parse(init.body);
      if (exportUpstreamMode === "url") {
        return new Response(
          JSON.stringify({
            ok: true,
            filename: `upstream-${body.format}.md`,
            mimeType: "text/markdown;charset=utf-8",
            downloadUrl: "/api/gemini/media/tok_export_1?download=1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ code: "UPSTREAM_BUSY", error: "busy" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }

    throw new Error(`Unexpected fetch URL: ${pathStr}`);
  };

  const api = createApiClient({ fetchImpl: fetchMock });
  const downloads = [];
  const syncedCallbacks = [];

  const drawer = createCanvasDrawer({
    container,
    store,
    drafts,
    overlays,
    api,
    doc,
    win,
    draftDebounceMs: 0,
    renderMarkdown: (md) => `<article>${md}</article>`,
    triggerDownload: (artifact) => downloads.push(artifact),
    onSynced: (payload) => syncedCallbacks.push(payload),
  });

  await drawer.open(
    {
      canvasId: "cv_sync_1",
      title: "同步报告",
      kind: "document",
      content: "上游初始版本 V1",
    },
    { cid: "cid_sync_1" },
  );

  // 编辑后同步成功（且丢弃全部串台帧）
  drawer.updateContent("本地编辑 V2", { immediateStash: true });
  const okSync = await drawer.syncToUpstream();
  assert.equal(okSync.ok, true);
  assert.equal(okSync.content, "上游确认版本 V2");
  assert.equal(drawer.getState().content, "上游确认版本 V2");
  assert.equal(drawer.getState().upstreamContent, "上游确认版本 V2");
  assert.equal(drawer.getState().dirty, false);
  assert.equal(drafts.getCanvasDraft("cid_sync_1", "cv_sync_1"), null);
  assert.equal(syncedCallbacks.length, 1);
  assert.ok(overlays.getActiveToasts().some((t) => t.message === UI_COPY.confirmToast.synced));

  // 再次编辑并模拟同步失败：严禁自动重放 POST SSE，原子回滚 upstreamContent 并保留用户本地草稿不丢稿
  drawer.updateContent("本地编辑 V3", { immediateStash: true });
  syncMode = "error_rollback";
  const countBeforeFail = syncFetchCount;
  const failSync = await drawer.syncToUpstream();
  assert.equal(syncFetchCount, countBeforeFail + 1, "变更型 POST SSE 严禁自动重放");
  assert.equal(failSync.ok, false);
  assert.equal(failSync.rolledBack, true);
  assert.equal(drawer.getState().upstreamContent, "上游确认版本 V2");
  assert.equal(drawer.getState().content, "本地编辑 V3");
  assert.equal(drawer.getState().dirty, true);
  assert.equal(drafts.getCanvasDraft("cid_sync_1", "cv_sync_1")?.content, "本地编辑 V3");
  assert.equal(drawer.getState().syncError?.message, UI_COPY.feedback.actionRollback);
  assert.equal(drawer.getState().syncError?.isAdminDetailVisible, false, "普通用户严禁泄露底层错误详情");

  // 4 格式导出验证（markdown / html / source / document）
  assert.deepEqual([...CANVAS_EXPORT_FORMATS], ["markdown", "html", "source", "document"]);
  assert.equal(resolveCanvasFileExtension({ format: "markdown" }), ".md");
  assert.equal(resolveCanvasFileExtension({ format: "html" }), ".html");
  assert.equal(resolveCanvasFileExtension({ format: "document" }), ".doc");
  assert.equal(resolveCanvasFileExtension({ format: "source", language: "python" }), ".py");
  assert.equal(sanitizeExportFilename("../恶意/路径:名称?.md", ".md"), "恶意_路径_名称.md");

  for (const fmt of CANVAS_EXPORT_FORMATS) {
    const built = buildExportArtifact({
      format: fmt,
      title: "季度总结",
      kind: "document",
      content: "# 季度总结\n内容",
      renderedHtml: "<h1>季度总结</h1><p>内容</p>",
    });
    assert.equal(built.format, fmt);
    assert.ok(built.filename.length > 0);
    assert.ok(built.content.length > 0);
  }

  // 上游导出成功路径
  exportUpstreamMode = "url";
  const upExport = await drawer.exportContent("markdown", { preferUpstream: true });
  assert.equal(upExport.ok, true);
  assert.equal(upExport.source, "upstream");
  assert.equal(upExport.downloadUrl, "/api/gemini/media/tok_export_1?download=1");

  // 上游导出失败时按选项回退本地生成或提示失败
  exportUpstreamMode = "fail";
  const failExport = await drawer.exportContent("html", {
    preferUpstream: true,
    fallbackToLocalDownload: false,
  });
  assert.equal(failExport.ok, false);

  const localFallback = await drawer.exportContent("document", {
    preferUpstream: true,
    fallbackToLocalDownload: true,
  });
  assert.equal(localFallback.ok, true);
  assert.equal(localFallback.source, "local");
  assert.ok(localFallback.filename.endsWith(".doc"));
  assert.equal(downloads.length, 2);

  drawer.destroy();
  overlays.destroy();
  store.destroy();
});

// =========================================================================
// 8. 静态合规扫描断言
// =========================================================================
test("8. M10 源码静态合规扫描：零 TODO/FIXME、零原生弹窗、零重复全局 keydown、零直连 M09", () => {
  const files = [
    path.join(WEB_ROOT, "src/features/genui-sandbox.js"),
    path.join(WEB_ROOT, "src/features/canvas-drawer.js"),
    path.join(WEB_ROOT, "src/styles/canvas.css"),
  ];

  for (const absPath of files) {
    const content = fs.readFileSync(absPath, "utf8");
    const rel = path.relative(WEB_ROOT, absPath);

    assert.equal(/\b(?:TODO|FIXME|XXX|HACK)\b/.test(content), false, `${rel} 禁止残留 TODO/FIXME`);
    assert.equal(/\bbeforeunload\b/i.test(content), false, `${rel} 禁止注册 beforeunload`);
    assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(content), false, `${rel} 禁止调用原生弹窗`);
    assert.equal(
      /(?:window|document|globalThis)\s*\.\s*(?:addEventListener\s*\(\s*["']keydown["']|onkeydown\b)/.test(content),
      false,
      `${rel} 禁止重复注册全局 keydown 监听`,
    );
    assert.equal(/\.\.\/render\//.test(content), false, `${rel} 严禁直接 import M09 渲染模块`);
    assert.equal(/\blocalStorage\b/.test(content), false, `${rel} 禁止写 localStorage 存草稿`);
    assert.equal(/cfat_[A-Za-z0-9_-]{8,}/.test(content), false, `${rel} 禁止出现凭据明文`);
  }

  // 验证 canvas-drawer.js 的 normalizer 与导出常量契约完备
  const norm = normalizeCanvasPayload({ title: "Demo", kind: "svg", content: "<svg></svg>" });
  assert.equal(norm.isInteractive, true);
  assert.equal(norm.kind, "svg");
  assert.ok(GENUI_BRIDGE_EVENT_TYPES.includes("csp_violation"));
});
