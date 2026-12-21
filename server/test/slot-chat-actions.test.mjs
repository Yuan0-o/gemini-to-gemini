import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import { signMediaToken, verifyMediaToken } from "../src/relay-provider.mjs";
import { TurnDeltaTracker } from "../src/stream-rpc-parser.mjs";
import {
  SSE_HEARTBEAT_INTERVAL_MS,
  MUTATION_FALLBACK_POLL_MS,
  VALID_CHAT_MODES,
  VALID_THINKING_LEVELS,
  VALID_CHAT_TOOLS,
  VALID_MODIFY_STYLES,
  VALID_FEEDBACK_RATINGS,
  VALID_SHARE_MODES,
  VALID_CANVAS_EXPORT_FORMATS,
  VALID_RESEARCH_ACTIONS,
  SHARE_VISIBILITY_LABELS,
  CHAT_SSE_EVENTS,
  validateModifyStyle,
  validateFeedbackRating,
  validateShareMode,
  validateCanvasExportFormat,
  validateResearchAction,
  startSseHeartbeat,
  runPageStreamingLoop,
  streamChatMessage,
  stopGeneration,
  editUserTurn,
  regenerateTurn,
  switchDraft,
  modifyResponse,
  submitFeedback,
  createShareLink,
  openCanvas,
  syncCanvasEdit,
  exportCanvas,
  approveDeepResearch,
} from "../src/slot-chat-actions.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.resolve(__dirname, "../src/slot-chat-actions.mjs");
const TEST_SECRET_HEX = crypto.randomBytes(32).toString("hex");

// ============================================================================
// Test Helpers: Runtime Factory, Event Collector, Local SOCKS5h + TLS Stub
// ============================================================================

function createEventCollector() {
  const events = [];
  const comments = [];
  const emit = (event, data) => {
    events.push({ event, data, ts: Date.now() });
  };
  emit.writeComment = (raw) => {
    comments.push({ raw, ts: Date.now() });
  };
  return { events, comments, emit };
}

function assertAllTripletsMatch(events, expected) {
  assert.ok(events.length > 0, "Expected at least one SSE event");
  for (const ev of events) {
    if (ev.event === "heartbeat") continue;
    assert.ok(CHAT_SSE_EVENTS.includes(ev.event), `Unexpected SSE event name: ${ev.event}`);
    assert.equal(ev.data.userId, expected.userId, `Event ${ev.event} userId mismatch`);
    assert.equal(ev.data.requestId, expected.requestId, `Event ${ev.event} requestId mismatch`);
    if (expected.cid !== undefined) {
      assert.equal(ev.data.cid, expected.cid, `Event ${ev.event} cid mismatch`);
    }
  }
}

/**
 * FIFO queue + SlotRuntimeContext harness matching M06B SlotRuntimeContext contract.
 */
function createMockSlotRuntime({
  slotId = "slot-m04-test",
  page = null,
  proxyUrl = "socks5h://127.0.0.1:10808",
  cookieHeader = "__Secure-1PSID=test_cookie_value",
  appOrigin = "",
  secretHex = TEST_SECRET_HEX,
} = {}) {
  const invalidatedCids = [];
  const tempSessions = new Set();
  const activeAborts = new Map();
  const clearedAborts = [];
  const enqueueCalls = [];
  const queue = [];
  let running = false;
  let loginLocked = false;

  function broadcastQueuePositions() {
    queue.forEach((item, idx) => {
      const ahead = idx + (running ? 1 : 0);
      item.onQueuePosition?.({ position: ahead, aheadCount: ahead });
    });
  }

  async function pumpQueue() {
    if (running) return;
    const next = queue.shift();
    if (!next) return;
    if (next.signal?.aborted) {
      const err = new Error("Aborted before start");
      err.name = "AbortError";
      err.code = "ABORT_ERR";
      next.reject(err);
      pumpQueue();
      return;
    }
    running = true;
    broadcastQueuePositions();
    try {
      const val = await next.taskFn();
      next.resolve(val);
    } catch (err) {
      next.reject(err);
    } finally {
      running = false;
      pumpQueue();
    }
  }

  return {
    slotId,
    page,
    context: page ? page.context?.() : null,
    appOrigin,
    invalidatedCids,
    tempSessions,
    activeAborts,
    clearedAborts,
    enqueueCalls,
    setLoginLocked(flag) {
      loginLocked = Boolean(flag);
    },
    getQueueLength() {
      return queue.length;
    },
    getProxyUrl() {
      return proxyUrl;
    },
    async ensureReady() {
      return true;
    },
    enqueue(taskFn, opts = {}) {
      enqueueCalls.push({ ...(opts || {}) });
      const { signal = null, onQueuePosition = null } = opts || {};
      if (signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        err.code = "ABORT_ERR";
        return Promise.reject(err);
      }
      return new Promise((resolve, reject) => {
        const entry = { taskFn, signal, onQueuePosition, resolve, reject };
        if (signal) {
          const onAbort = () => {
            const idx = queue.indexOf(entry);
            if (idx >= 0) {
              queue.splice(idx, 1);
              broadcastQueuePositions();
              const err = new Error("Queue wait aborted");
              err.name = "AbortError";
              err.code = "ABORT_ERR";
              reject(err);
            }
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
        queue.push(entry);
        if (running) {
          broadcastQueuePositions();
        }
        pumpQueue();
      });
    },
    async getGoogleCookieHeader() {
      return cookieHeader;
    },
    signMediaToken(userId, meta) {
      return signMediaToken({
        userId,
        slotId,
        url: meta.url,
        kind: meta.kind || "image",
        filename: meta.filename || "media.bin",
        mimeType: meta.mimeType || "image/png",
        secretHex,
      });
    },
    registerAbort(requestId, controller) {
      activeAborts.set(requestId, controller);
    },
    abortRequest(requestId) {
      const ctrl = activeAborts.get(requestId);
      if (!ctrl) return false;
      if (!ctrl.signal.aborted) ctrl.abort("USER_STOP");
      return true;
    },
    clearAbort(requestId) {
      activeAborts.delete(requestId);
      clearedAborts.push(requestId);
    },
    invalidateConvCache(cid) {
      invalidatedCids.push(cid);
    },
    markTempSession(tempId) {
      tempSessions.add(String(tempId));
    },
    isTempSession(cid) {
      return tempSessions.has(String(cid));
    },
    isLoginLocked() {
      return loginLocked;
    },
  };
}

function generateGeminiTestCert(certDir) {
  const caKey = path.join(certDir, "ca.key");
  const caCrt = path.join(certDir, "ca.crt");
  const srvKey = path.join(certDir, "server.key");
  const srvCsr = path.join(certDir, "server.csr");
  const srvCrt = path.join(certDir, "server.crt");
  const extFile = path.join(certDir, "san.ext");

  fs.writeFileSync(
    extFile,
    [
      "basicConstraints=CA:FALSE",
      "keyUsage=digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      "subjectAltName=DNS:gemini.google.com,IP:127.0.0.1",
    ].join("\n"),
    "utf8"
  );

  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", caCrt, "-days", "1", "-subj", "/CN=GeminiM04TestCA"],
    { stdio: "pipe" }
  );
  execFileSync(
    "openssl",
    ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", srvKey, "-out", srvCsr, "-subj", "/CN=gemini.google.com"],
    { stdio: "pipe" }
  );
  execFileSync(
    "openssl",
    ["x509", "-req", "-in", srvCsr, "-CA", caCrt, "-CAkey", caKey, "-CAcreateserial", "-out", srvCrt, "-days", "1", "-extfile", extFile],
    { stdio: "pipe" }
  );

  return {
    caPem: fs.readFileSync(caCrt, "utf8"),
    keyPem: fs.readFileSync(srvKey, "utf8"),
    certPem: fs.readFileSync(srvCrt, "utf8"),
  };
}

async function startLocalSocks5hStub(targetPort) {
  const seenTargets = [];
  const openSockets = new Set();
  const server = net.createServer((clientSocket) => {
    openSockets.add(clientSocket);
    clientSocket.on("close", () => openSockets.delete(clientSocket));
    let stage = 0;
    let buf = Buffer.alloc(0);

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        buf = buf.subarray(2 + nMethods);
        stage = 1;
        clientSocket.write(Buffer.from([0x05, 0x00]));
      }
      if (stage === 1) {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let host = "";
        let offset = 4;
        if (atyp === 0x03) {
          if (buf.length < 5) return;
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString("utf8");
          offset = 5 + len;
        } else if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset = 8;
        } else {
          clientSocket.destroy();
          return;
        }
        const port = buf.readUInt16BE(offset);
        const leftover = buf.subarray(offset + 2);
        seenTargets.push({ atyp, host, port });

        clientSocket.off("data", onData);
        const upstream = net.connect({ host: "127.0.0.1", port: targetPort }, () => {
          openSockets.add(upstream);
          upstream.on("close", () => openSockets.delete(upstream));
          clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (leftover.length > 0) upstream.write(leftover);
          clientSocket.pipe(upstream);
          upstream.pipe(clientSocket);
        });
        upstream.on("error", () => clientSocket.destroy());
        clientSocket.on("error", () => upstream.destroy());
      }
    };

    clientSocket.on("data", onData);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    proxyUrl: `socks5h://127.0.0.1:${addr.port}`,
    seenTargets,
    close: () =>
      new Promise((resolve) => {
        for (const s of openSockets) s.destroy();
        openSockets.clear();
        server.close(resolve);
      }),
  };
}

function encodeStreamGenerateFrame(innerPayload) {
  const outer = JSON.stringify([["wrb.fr", null, JSON.stringify(innerPayload), null, null, null, "generic"]]);
  return `${Buffer.byteLength(outer, "utf8")}\n${outer}\n`;
}

// ============================================================================
// Shared Headless Chromium Fixture
// ============================================================================

let sharedBrowser = null;

async function createIsolatedContext() {
  const context = await sharedBrowser.newContext();
  await context.route(
    /^https?:\/\/(?!127\.0\.0\.1(?::\d+)?(?:\/|$)|localhost(?::\d+)?(?:\/|$)|\[::1\](?::\d+)?(?:\/|$))/i,
    (route) => route.abort()
  );
  return context;
}

test.before(async () => {
  sharedBrowser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      ...(process.platform === "linux" && process.arch === "arm64" ? ["--no-zygote"] : []),
    ],
  });
});

test.after(async () => {
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => {});
    sharedBrowser = null;
  }
});

// ============================================================================
// 1. Streaming Chat: MutationObserver Bridge, Triplet Tagging, Heartbeat,
//    Mode/Model/Thinking/Tools/Gem/Temp & inlineFiles Hard Guard
// ============================================================================

test("M04.1 streamChatMessage streams incrementally via MutationObserver bridge with triplets, heartbeat, params & rejects inlineFiles", async () => {
  const context = await createIsolatedContext();
  const page = await context.newPage();

  // Serve a local simulated Gemini app server so real page.goto(/gem/<id>) and SPA pushState(/app/<cid>) work
  const appServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Gemini Simulator</title></head>
<body>
  <main>
    <div id="composer-bar">
      <button role="tab" data-mode="chat" aria-selected="true">对话</button>
      <button role="tab" data-mode="task" aria-selected="false">任务</button>
      <button data-test-id="temporary-chat-button" aria-pressed="false">临时对话</button>
      <button data-test-id="bard-mode-menu-button">Auto</button>
      <div data-test-id="gem-mode-menu">
        <gem-menu-item data-mode-id="gemini-2.5-pro">Gemini 2.5 Pro</gem-menu-item>
        <gem-menu-item value="thinking_level">Thinking</gem-menu-item>
        <div role="menu">
          <div role="menuitemradio" data-thinking-level="fast">快速</div>
          <div role="menuitemradio" data-thinking-level="balanced">均衡</div>
          <div role="menuitemradio" data-thinking-level="deep">深度思考</div>
        </div>
      </div>
      <button data-tool="deep_research" aria-pressed="false">深度研究</button>
      <button data-tool="canvas" aria-pressed="false">画布协作</button>
      <button data-tool="image_gen" aria-pressed="false">生成图像</button>
      <button data-tool="video_gen" aria-pressed="false">生成视频</button>
      <button data-tool="music_gen" aria-pressed="false">生成音乐</button>
      <button data-tool="guided_learning" aria-pressed="false">引导式学习</button>
    </div>

    <div id="turns"></div>

    <div id="input-wrap">
      <textarea data-test-id="composer-input"></textarea>
      <button data-test-id="send-button" aria-label="Send message">Send</button>
      <button data-test-id="stop-button" aria-label="Stop response" style="display:none">Stop</button>
    </div>
  </main>

  <script>
    window.__selectedState = {
      path: location.pathname,
      mode: "chat",
      model: "auto",
      thinking: "balanced",
      tools: [],
      temporary: false,
      lastPrompt: "",
    };

    document.querySelectorAll('[role="tab"]').forEach((tab) => {
      tab.addEventListener("click", () => {
        document.querySelectorAll('[role="tab"]').forEach((t) => t.setAttribute("aria-selected", "false"));
        tab.setAttribute("aria-selected", "true");
        window.__selectedState.mode = tab.getAttribute("data-mode");
      });
    });

    document.querySelector('[data-test-id="temporary-chat-button"]').addEventListener("click", (e) => {
      const next = e.currentTarget.getAttribute("aria-pressed") !== "true";
      e.currentTarget.setAttribute("aria-pressed", String(next));
      window.__selectedState.temporary = next;
    });

    document.querySelectorAll("gem-menu-item[data-mode-id]").forEach((el) => {
      el.addEventListener("click", () => {
        window.__selectedState.model = el.getAttribute("data-mode-id");
      });
    });

    document.querySelectorAll('[role="menuitemradio"][data-thinking-level]').forEach((el) => {
      el.addEventListener("click", () => {
        window.__selectedState.thinking = el.getAttribute("data-thinking-level");
      });
    });

    document.querySelectorAll("button[data-tool]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const active = btn.getAttribute("aria-pressed") !== "true";
        btn.setAttribute("aria-pressed", String(active));
        const id = btn.getAttribute("data-tool");
        if (active && !window.__selectedState.tools.includes(id)) {
          window.__selectedState.tools.push(id);
        }
      });
    });

    document.querySelector('[data-test-id="send-button"]').addEventListener("click", () => {
      const prompt = document.querySelector('[data-test-id="composer-input"]').value;
      window.__selectedState.lastPrompt = prompt;
      const turns = document.getElementById("turns");
      const stopBtn = document.querySelector('[data-test-id="stop-button"]');
      stopBtn.style.display = "inline-block";

      // Simulate SPA conversation ID creation on first message
      if (!location.pathname.includes("/app/")) {
        history.pushState({}, "", "/app/conv_m04_live_01");
      }

      const container = document.createElement("div");
      container.className = "conversation-container";
      container.innerHTML = \`
        <user-query><div class="query-text"></div></user-query>
        <model-response aria-busy="true">
          <div class="thoughts-content" data-thinking-duration="2.5s"><div class="thought-text"></div></div>
          <div class="markdown"></div>
          <div class="citations-container sources-list"></div>
          <div class="rich-cards"></div>
          <div class="media-box"></div>
          <div class="canvas-box genui-container"></div>
          <div class="plan-box"></div>
        </model-response>
      \`;
      container.querySelector(".query-text").textContent = prompt;
      turns.appendChild(container);

      const mr = container.querySelector("model-response");
      const md = mr.querySelector(".markdown");
      const th = mr.querySelector(".thought-text");

      // Stream incremental chunks spaced ~180ms apart (still much faster than the 500ms
      // fallback poll in test, so >=2 deltas proves MutationObserver push; spacing
      // is wide enough that a loaded CI runner cannot coalesce both chunks).
      setTimeout(() => {
        th.textContent = "先梳理核心公式与数据来源。";
      }, 30);

      setTimeout(() => {
        md.innerHTML = "<p>第一段结论：质能方程 $$E = mc^2$$。</p>";
      }, 80);

      setTimeout(() => {
        md.innerHTML = "<p>第一段结论：质能方程 $$E = mc^2$$。</p><p>第二段补充：附带参考与多媒体结果。</p>";
        mr.querySelector(".citations-container").innerHTML =
          '<a class="citation-source" href="https://example.org/paper" title="Relativity Paper">Relativity Paper</a>';
        mr.querySelector(".rich-cards").innerHTML =
          '<div class="rich-card" data-card-type="youtube"><a href="https://www.youtube.com/watch?v=dQw4w9WgXcQ">Physics Lecture</a></div>';
        mr.querySelector(".media-box").innerHTML =
          '<generated-image><img src="https://lh3.googleusercontent.com/rd-gg/m04-img-01=s0" alt="Generated scene" width="1024" height="768"></generated-image>';
        mr.querySelector(".plan-box").innerHTML =
          '<deep-research-plan data-status="pending_approval" data-title="物理研究计划"><ol><li>检索文献</li><li>核对公式</li></ol><button data-action="start">开始研究</button></deep-research-plan>';
      }, 260);

      setTimeout(() => {
        // Mount a dynamic GenUI iframe (empty srcdoc, populated via contentDocument)
        const iframe = document.createElement("iframe");
        iframe.className = "genui-frame";
        mr.querySelector(".canvas-box").appendChild(iframe);
        const doc = iframe.contentDocument;
        doc.open();
        doc.write(
          "<!DOCTYPE html><html><head><title>互动图表</title></head><body><button id=b>Click</button><script>window.__ok=1;</scr" +
            "ipt></body></html>"
        );
        doc.close();

        mr.setAttribute("aria-busy", "false");
        const actions = document.createElement("message-actions");
        actions.innerHTML = '<button data-test-id="regenerate">Regenerate</button>';
        mr.appendChild(actions);
        stopBtn.style.display = "none";
      }, 420);
    });
  </script>
</body>
</html>`);
  });

  await new Promise((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${appServer.address().port}`;

  try {
    const runtime = createMockSlotRuntime({ page, appOrigin: origin });

    // 1a. Legacy inlineFiles MUST be rejected immediately with 400 UNSUPPORTED_FILE
    await assert.rejects(
      () =>
        streamChatMessage(
          runtime,
          {
            userId: "u-alice",
            cid: "",
            requestId: "req-inline-bad",
            prompt: "analyze",
            inlineFiles: [{ name: "a.png", dataBase64: "AAAA" }],
          },
          () => {}
        ),
      (err) => err.status === 400 && err.code === "UNSUPPORTED_FILE"
    );

    // 1b. Invalid thinkingLevel rejected with 400.
    await assert.rejects(
      () =>
        streamChatMessage(
          runtime,
          { userId: "u-alice", prompt: "hi", thinkingLevel: "ultra-turbo" },
          () => {}
        ),
      (err) => err.status === 400
    );

    // 1c. Stream chat message with gemId, model, thinkingLevel="deep", all 6 tools, 50ms heartbeat & 500ms fallback poll
    const collector = createEventCollector();
    const res = await streamChatMessage(
      runtime,
      {
        userId: "u-alice",
        cid: "",
        requestId: "req-stream-01",
        prompt: "请解释质能方程并生成示意图",
        mode: "chat",
        model: "gemini-2.5-pro",
        thinkingLevel: "deep",
        tools: [...VALID_CHAT_TOOLS],
        gemId: "gem-physics-42",
        pollIntervalMs: 500, // Large poll interval proves MutationObserver real-time push drives updates!
        heartbeatIntervalMs: 45,
      },
      collector.emit
    );

    assert.equal(res.ok, true);
    assert.equal(res.stopped, false);
    assert.equal(res.cid, "conv_m04_live_01");
    assert.equal(res.meta.hasMutationBridge, true, "MutationObserver bridge must be installed on Chromium Page");
    assert.ok(res.meta.mutationWakeups >= 3, `Expected >=3 MutationObserver wakeups, got ${res.meta.mutationWakeups}`);

    // Verify all composer options were actually applied in Chromium DOM
    const domState = await page.evaluate(() => window.__selectedState);
    assert.equal(domState.path, "/gem/gem-physics-42");
    assert.equal(domState.model, "gemini-2.5-pro");
    assert.equal(domState.thinking, "deep");
    assert.deepEqual([...domState.tools].sort(), [...VALID_CHAT_TOOLS].sort());

    // Verify incremental deltas (never resending full prefix!)
    const deltaEvents = collector.events.filter((e) => e.event === "delta");
    assert.ok(deltaEvents.length >= 2, `Expected >=2 incremental delta events, got ${deltaEvents.length}`);
    assert.equal(
      deltaEvents.map((e) => e.data.delta).join(""),
      res.turn.markdown,
      "Joined incremental deltas must reconstruct exact final markdown without duplicate prefixes"
    );
    assert.ok(!deltaEvents[1].data.delta.includes("第一段结论"), "Second delta must NOT repeat first delta prefix");

    // Verify thinking, citations, rich_cards, signed media, GenUI canvas, research_plan, done
    assert.ok(collector.events.some((e) => e.event === "thinking"));
    assert.ok(collector.events.some((e) => e.event === "citations"));
    assert.ok(collector.events.some((e) => e.event === "rich_cards"));
    assert.ok(collector.events.some((e) => e.event === "media"));
    assert.ok(collector.events.some((e) => e.event === "canvas"));
    assert.ok(collector.events.some((e) => e.event === "research_plan"));
    const doneEvt = collector.events.find((e) => e.event === "done");
    assert.ok(doneEvt);
    assert.equal(doneEvt.data.stopped, false);

    // Every single SSE event MUST carry { userId, cid, requestId }
    assertAllTripletsMatch(collector.events, {
      userId: "u-alice",
      requestId: "req-stream-01",
    });
    assert.equal(doneEvt.data.cid, "conv_m04_live_01");

    // Verify M01 media token signature in emitted media event
    const mediaItem = res.turn.media[0];
    assert.ok(mediaItem.streamUrl.startsWith("/api/gemini/media/"));
    const token = decodeURIComponent(mediaItem.streamUrl.slice("/api/gemini/media/".length).split("?")[0]);
    const verified = verifyMediaToken(token, { secretHex: TEST_SECRET_HEX });
    assert.equal(verified.u, "u-alice");
    assert.equal(verified.s, runtime.slotId);
    assert.equal(verified.url, "https://lh3.googleusercontent.com/rd-gg/m04-img-01=s0");

    // Verify dynamic GenUI iframe content was resolved by M02 resolveInteractiveGenUiFrames
    assert.ok(res.turn.canvases.length >= 1);
    assert.ok(res.turn.canvases[0].content.includes("window.__ok=1"));

    // Verify heartbeat fired during stream and STOPPED cleanly in finally
    const beatsAtFinish = collector.comments.length;
    assert.ok(beatsAtFinish >= 2, `Expected >=2 keep-alive comments, got ${beatsAtFinish}`);
    assert.equal(collector.comments[0].raw, ": keep-alive\n\n");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(collector.comments.length, beatsAtFinish, "Heartbeat timer MUST stop in finally");

    // Verify MutationObserver & browser debounce timer cleaned up in finally
    const obsAfterStream = await page.evaluate(() => ({
      observer: window.__gemM04Observer,
      timer: window.__gemM04ObserverTimer,
    }));
    assert.equal(obsAfterStream.observer, null, "MutationObserver must be disconnected and nulled in finally");
    assert.equal(obsAfterStream.timer, null, "MutationObserver timer must be cleared and nulled in finally");

    // Verify abort handle cleared & convCache invalidated for non-temp chat
    assert.ok(runtime.clearedAborts.includes("req-stream-01"));
    assert.equal(runtime.activeAborts.size, 0);
    assert.ok(runtime.invalidatedCids.includes("conv_m04_live_01"));

    // 1d. Task + temporary is rejected outright (never degraded to chat).
    await assert.rejects(
      () => streamChatMessage(runtime, {
        userId: "u-alice", cid: "", requestId: "req-task-temp",
        prompt: "task", mode: "task", temporary: true,
      }, () => {}),
      (err) => err.status === 400,
    );
    // Temporary chat: MUST markTempSession and NEVER invalidate history convCache
    runtime.invalidatedCids.length = 0;
    const tempCollector = createEventCollector();
    const tempRes = await streamChatMessage(
      runtime,
      {
        userId: "u-alice",
        cid: "",
        requestId: "req-temp-01",
        prompt: "临时任务测试",
        mode: "chat",
        thinkingLevel: "fast",
        temporary: true,
        pollIntervalMs: 60,
      },
      tempCollector.emit
    );
    assert.equal(tempRes.ok, true);
    const tempDomState = await page.evaluate(() => window.__selectedState);
    assert.equal(tempDomState.mode, "chat");
    assert.ok(
      tempDomState.temporary === true || /temporary-chat=true/.test(page.url()),
      "temporary mode engaged upstream (toggle or temporary-chat URL)"
    );
    assert.ok(runtime.isTempSession(tempRes.cid), "Temporary chat cid must be marked in runtime");
    assert.equal(runtime.invalidatedCids.length, 0, "Temporary chat must NOT touch history convCache");
  } finally {
    await context.close();
    appServer.closeAllConnections?.();
    await new Promise((resolve) => appServer.close(resolve));
  }
});

// ============================================================================
// 2. Path A: M01 uploadPath -> M02 Zero-Buffering executeStreamGenerateRpc via
//    Real Local SOCKS5h (ATYP 0x03) + Chunked HTTPS Stub + Mid-Stream Abort
// ============================================================================

test("M04.2 streamChatMessage with uploadPath streams zero-buffering RPC via SOCKS5h and aborts cleanly", async () => {
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-m04-cert-"));
  const certs = generateGeminiTestCert(certDir);

  let capturedHeaders = null;
  let capturedBody = "";
  let releaseFrame2 = null;
  let serverSocketDestroyedOnAbort = false;
  let mode = "two-frame";

  const httpsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
    capturedHeaders = req.headers;
    const bodyChunks = [];
    req.on("data", (c) => bodyChunks.push(c));
    req.on("end", () => {
      capturedBody = Buffer.concat(bodyChunks).toString("utf8");
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.write(")]}'\n\n");

      const frame1Inner = [
        null,
        ["c_rpc_conv_99", "r_1"],
        null,
        null,
        [
          [
            "rc_1",
            ["增量块A：文件已解析。"],
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            [
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              [[[["https://lh3.googleusercontent.com/rd-gg/rpc-img-77=s0", 512, 512, "RPC chart"], ["RPC chart prompt"]]]],
            ],
          ],
        ],
      ];
      res.write(encodeStreamGenerateFrame(frame1Inner));

      if (mode === "hold-until-abort") {
        res.on("close", () => {
          serverSocketDestroyedOnAbort = true;
        });
        return;
      }

      releaseFrame2 = () => {
        const frame2Inner = [
          null,
          ["c_rpc_conv_99", "r_1"],
          null,
          null,
          [["rc_1", ["增量块A：文件已解析。增量块B：流式完成！"]]],
        ];
        res.write(encodeStreamGenerateFrame(frame2Inner));
        res.end();
      };
    });
  });

  await new Promise((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
  const socksProxy = await startLocalSocks5hStub(httpsServer.address().port);

  try {
    const runtime = createMockSlotRuntime({
      slotId: "slot-rpc-01",
      proxyUrl: socksProxy.proxyUrl,
      cookieHeader: "__Secure-1PSID=rpc_cookie_test",
    });

    const collector = createEventCollector();
    let frame1Observed = false;
    let resolveFrame1Seen;
    const frame1SeenPromise = new Promise((r) => {
      resolveFrame1Seen = r;
    });

    const wrappedEmit = (event, data) => {
      collector.emit(event, data);
      if (event === "delta" && data.delta.includes("增量块A")) {
        frame1Observed = true;
        resolveFrame1Seen();
      }
    };
    wrappedEmit.writeComment = collector.emit.writeComment;

    const streamPromise = streamChatMessage(
      runtime,
      {
        userId: "u-rpc",
        cid: "",
        requestId: "req-rpc-01",
        prompt: "总结这份上传报告",
        model: "gemini-2.5-pro",
        thinkingLevel: "deep",
        tools: ["deep_research"],
        gemId: "gem-analyst",
        temporary: false,
        uploads: [
          {
            uploadId: "up-1",
            uploadPath: "/contrib_service/ttl_1d/test-stream-file-1",
            name: "report.pdf",
            mimeType: "application/pdf",
            size: 1024 * 1024,
          },
        ],
        wizTokens: { at: "SNlM0e_valid_token", bl: "boq_test", sid: "998877" },
        tlsOptions: { ca: certs.caPem },
      },
      wrappedEmit
    );

    // Frame 1 MUST arrive BEFORE we release Frame 2 (proves zero whole-body buffering!)
    await frame1SeenPromise;
    assert.equal(frame1Observed, true);
    assert.equal(socksProxy.seenTargets[0].atyp, 0x03, "Must route via SOCKS5h ATYP 0x03");
    assert.equal(socksProxy.seenTargets[0].host, "gemini.google.com");
    releaseFrame2();

    const rpcRes = await streamPromise;
    assert.equal(rpcRes.ok, true);
    assert.equal(rpcRes.stopped, false);
    assert.equal(rpcRes.cid, "rpc_conv_99");
    assert.equal(rpcRes.turn.markdown, "增量块A：文件已解析。增量块B：流式完成！");

    // Verify all parameters were encoded into StreamGenerate RPC request
    assert.equal(capturedHeaders.cookie, "__Secure-1PSID=rpc_cookie_test");
    assert.ok(capturedHeaders["x-goog-ext-525001261-jspb"].includes("gemini-2.5-pro"));
    assert.ok(capturedHeaders["x-goog-ext-525001261-jspb"].includes("deep"));
    assert.ok(capturedBody.includes(encodeURIComponent("/contrib_service/ttl_1d/test-stream-file-1")));
    assert.ok(capturedBody.includes("gem-analyst"));

    // Verify M01 signed media URL from RPC frame
    const mediaEvt = collector.events.find((e) => e.event === "media");
    assert.ok(mediaEvt && mediaEvt.data.media.length >= 1);
    const tok = decodeURIComponent(mediaEvt.data.media[0].streamUrl.slice("/api/gemini/media/".length).split("?")[0]);
    const payload = verifyMediaToken(tok, { secretHex: TEST_SECRET_HEX });
    assert.equal(payload.u, "u-rpc");
    assert.equal(payload.s, "slot-rpc-01");
    assert.equal(payload.url, "https://lh3.googleusercontent.com/rd-gg/rpc-img-77=s0");
    assertAllTripletsMatch(collector.events, { userId: "u-rpc", requestId: "req-rpc-01" });

    // Verify G1: uploadPath RPC stream forwards requiresPageNavigation: false and userId to runtime.enqueue
    const rpcEnqueueOpts = runtime.enqueueCalls.find((c) => c.requestId === "req-rpc-01");
    assert.ok(rpcEnqueueOpts, "Expected enqueue options recorded for RPC stream");
    assert.equal(rpcEnqueueOpts.requiresPageNavigation, false);
    assert.equal(rpcEnqueueOpts.userId, "u-rpc");

    // 2b. Mid-stream abort via stopGeneration must destroy underlying 10808 RPC socket & retain Frame 1
    mode = "hold-until-abort";
    const abortCollector = createEventCollector();
    let resolveAbortReady;
    const abortReady = new Promise((r) => {
      resolveAbortReady = r;
    });
    const abortEmit = (event, data) => {
      abortCollector.emit(event, data);
      if (event === "delta" && data.delta.includes("增量块A")) resolveAbortReady();
    };
    abortEmit.writeComment = abortCollector.emit.writeComment;

    const abortedStreamPromise = streamChatMessage(
      runtime,
      {
        userId: "u-rpc",
        cid: "rpc_conv_99",
        requestId: "req-rpc-abort",
        prompt: "长报告",
        uploads: [{ uploadId: "up-2", uploadPath: "/contrib_service/ttl_1d/f2", name: "a.txt", mimeType: "text/plain" }],
        wizTokens: { at: "SNlM0e_valid_token", bl: "boq_test", sid: "998877" },
        tlsOptions: { ca: certs.caPem },
      },
      abortEmit
    );

    await abortReady;
    const stopRes = await stopGeneration(runtime, { requestId: "req-rpc-abort" });
    const abortedRes = await abortedStreamPromise;

    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.alreadyStopped, false);
    assert.equal(stopRes.stopped, true);
    assert.equal(abortedRes.stopped, true);
    assert.ok(abortedRes.turn.markdown.includes("增量块A"));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(serverSocketDestroyedOnAbort, true, "Upstream RPC socket must close immediately on stopGeneration");
  } finally {
    await socksProxy.close();
    httpsServer.closeAllConnections?.();
    await new Promise((resolve) => httpsServer.close(resolve));
    fs.rmSync(certDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. stopGeneration: Partial Output + Formulas + Media Preservation,
//    Queue Cancellation & Strict Idempotency
// ============================================================================

test("M04.3 stopGeneration clicks Stop button, retains partial text/formulas/media, cancels queue & is strictly idempotent", async () => {
  const context = await createIsolatedContext();
  const page = await context.newPage();

  await page.setContent(`<!DOCTYPE html>
<html><body>
  <main>
    <div id="turns"></div>
    <textarea data-test-id="composer-input"></textarea>
    <button data-test-id="send-button">Send</button>
    <button data-test-id="stop-button" aria-label="Stop response" style="display:none">Stop</button>
  </main>
  <script>
    window.__stopClickedCount = 0;
    let timer2 = null;
    const stopBtn = document.querySelector('[data-test-id="stop-button"]');
    stopBtn.addEventListener("click", () => {
      window.__stopClickedCount += 1;
      if (timer2) clearTimeout(timer2);
      stopBtn.style.display = "none";
      const last = document.querySelector("model-response:last-of-type");
      if (last) last.setAttribute("aria-busy", "false");
    });

    document.querySelector('[data-test-id="send-button"]').addEventListener("click", () => {
      stopBtn.style.display = "inline-block";
      const c = document.createElement("div");
      c.className = "conversation-container";
      c.innerHTML = \`
        <user-query><div class="query-text">推导积分公式</div></user-query>
        <model-response aria-busy="true">
          <div class="markdown"><p>已完成公式：$$E = mc^2$$，未闭合公式：$$\\\\int_0^\\\\infty e^{-x^2}</p></div>
          <generated-image><img src="https://lh3.googleusercontent.com/rd-gg/partial-img=s0" alt="Partial art" width="800" height="600"></generated-image>
        </model-response>
      \`;
      document.getElementById("turns").appendChild(c);
      timer2 = setTimeout(() => {
        c.querySelector(".markdown").innerHTML += "<p>这段不应在停止后出现</p>";
        stopBtn.style.display = "none";
      }, 3000);
    });
  </script>
</body></html>`);

  try {
    const runtime = createMockSlotRuntime({ page });
    const collectorA = createEventCollector();
    let resolvePartialSeen;
    const partialSeen = new Promise((r) => {
      resolvePartialSeen = r;
    });
    const emitA = (event, data) => {
      collectorA.emit(event, data);
      if (event === "delta" && data.delta.includes("E = mc^2")) resolvePartialSeen();
    };
    emitA.writeComment = collectorA.emit.writeComment;

    const streamA = streamChatMessage(
      runtime,
      {
        userId: "u-a",
        cid: "cid-stop-1",
        requestId: "req-stop-A",
        prompt: "推导积分公式",
        pollIntervalMs: 40,
      },
      emitA
    );

    await partialSeen;

    // Enqueue Request B while Request A holds the slot -> should emit `queue` event with triplet
    const collectorB = createEventCollector();
    const streamB = streamChatMessage(
      runtime,
      {
        userId: "u-b",
        cid: "cid-stop-2",
        requestId: "req-stop-B",
        prompt: "排队中的请求",
      },
      collectorB.emit
    );

    await new Promise((r) => setTimeout(r, 30));
    const queueEvt = collectorB.events.find((e) => e.event === "queue");
    assert.ok(queueEvt, "Queued request must receive queue position event");
    assert.equal(queueEvt.data.userId, "u-b");
    assert.equal(queueEvt.data.requestId, "req-stop-B");
    assert.ok(queueEvt.data.aheadCount >= 1);

    // Cancel queued Request B via stopGeneration -> immediately removed from queue without disturbing A
    const stopB = await stopGeneration(runtime, { requestId: "req-stop-B" });
    const resB = await streamB;
    assert.equal(stopB.ok, true);
    assert.equal(stopB.alreadyStopped, false);
    assert.equal(resB.stopped, true);
    assert.equal(runtime.getQueueLength(), 0);
    assert.equal(
      await page.evaluate(() => window.__stopClickedCount),
      0,
      "Cancelling queued request MUST NOT click active request's upstream Stop button"
    );
    assertAllTripletsMatch(collectorB.events, { userId: "u-b", cid: "cid-stop-2", requestId: "req-stop-B" });

    // Now concurrently invoke duplicate stopGeneration calls on active Request A -> coalesces cleanly
    const [stopA1, stopA1Dup] = await Promise.all([
      stopGeneration(runtime, { requestId: "req-stop-A" }),
      stopGeneration(runtime, { requestId: "req-stop-A" }),
    ]);
    const resA = await streamA;

    assert.equal(stopA1.ok, true);
    assert.equal(stopA1.alreadyStopped, false);
    assert.equal(stopA1.stopped, true);
    assert.deepEqual(
      { ok: stopA1Dup.ok, alreadyStopped: stopA1Dup.alreadyStopped, stopped: stopA1Dup.stopped },
      { ok: true, alreadyStopped: true, stopped: true }
    );
    assert.equal(resA.stopped, true);
    assert.equal(await page.evaluate(() => window.__stopClickedCount), 1, "Upstream Stop button must be clicked");

    assert.ok(resA.turn.markdown.includes("$$E = mc^2$$"), "Closed TeX formula must be preserved");
    assert.ok(resA.turn.markdown.includes("$$\\int_0^\\infty"), "Unclosed streaming TeX formula must be preserved");
    assert.equal(resA.turn.media.length, 1, "Completed generated image must be preserved");
    assert.ok(resA.turn.media[0].streamUrl.startsWith("/api/gemini/media/"));

    const doneEventsA = collectorA.events.filter((e) => e.event === "done");
    assert.equal(doneEventsA.length, 1, "done(stopped: true) must be emitted exactly once");
    assert.equal(doneEventsA[0].data.stopped, true);
    assert.equal(runtime.activeAborts.size, 0);

    // Strictly idempotent repeat calls on already stopped & non-existent requestId
    const stopA2 = await stopGeneration(runtime, { requestId: "req-stop-A" });
    assert.deepEqual(
      { ok: stopA2.ok, alreadyStopped: stopA2.alreadyStopped },
      { ok: true, alreadyStopped: true }
    );

    const stopMissing = await stopGeneration(runtime, { requestId: "req-does-not-exist-999" });
    assert.deepEqual(
      { ok: stopMissing.ok, alreadyStopped: stopMissing.alreadyStopped },
      { ok: true, alreadyStopped: true }
    );
  } finally {
    await context.close();
  }
});

// ============================================================================
// 4. editUserTurn: In-Place Branch Recalculation Without Appending Turns
// ============================================================================

test("M04.4 editUserTurn edits target user turn in-place, streams branch replacement & invalidates convCache", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();

  await page.setContent(`<!DOCTYPE html>
<html><body>
  <main>
    <div class="conversation-container">
      <user-query>
        <div class="query-text">原始提问</div>
        <button data-test-id="edit-turn" aria-label="编辑提问">Edit</button>
      </user-query>
      <model-response>
        <div class="markdown"><p>旧分支回答内容</p></div>
        <message-actions><button data-test-id="regenerate">Redo</button></message-actions>
      </model-response>
    </div>
    <textarea data-test-id="composer-input"></textarea>
    <button data-test-id="send-button">Send</button>
    <button data-test-id="stop-button" style="display:none">Stop</button>
  </main>
  <script>
    window.__composerUsed = false;
    document.querySelector('[data-test-id="send-button"]').addEventListener("click", () => {
      window.__composerUsed = true;
    });

    const uq = document.querySelector("user-query");
    const mr = document.querySelector("model-response");
    const stopBtn = document.querySelector('[data-test-id="stop-button"]');

    uq.querySelector('[data-test-id="edit-turn"]').addEventListener("click", () => {
      const form = document.createElement("div");
      form.className = "inline-edit-form";
      form.innerHTML = '<textarea></textarea><button data-test-id="save-edit">保存并重新生成</button>';
      form.querySelector("textarea").value = uq.querySelector(".query-text").textContent;
      uq.appendChild(form);

      form.querySelector('[data-test-id="save-edit"]').addEventListener("click", () => {
        const updatedPrompt = form.querySelector("textarea").value;
        uq.querySelector(".query-text").textContent = updatedPrompt;
        form.remove();

        stopBtn.style.display = "inline-block";
        mr.setAttribute("aria-busy", "true");
        mr.querySelector(".markdown").innerHTML = "<p>分支重算片段1：</p>";
        setTimeout(() => {
          mr.querySelector(".markdown").innerHTML = "<p>分支重算片段1：针对「" + updatedPrompt + "」的替换回复。</p>";
          mr.setAttribute("aria-busy", "false");
          stopBtn.style.display = "none";
        }, 45);
      });
    });
  </script>
</body></html>`);

  try {
    const runtime = createMockSlotRuntime({ page });

    // Editing a model turn index (1) must fail with 404 NOT_FOUND
    await assert.rejects(
      () =>
        editUserTurn(
          runtime,
          { userId: "u-edit", cid: "cid-branch-1", requestId: "req-edit-bad", turnIndex: 1, prompt: "oops" },
          () => {}
        ),
      (err) => err.status === 404 && err.code === "NOT_FOUND"
    );

    const collector = createEventCollector();
    const res = await editUserTurn(
      runtime,
      {
        userId: "u-edit",
        cid: "cid-branch-1",
        requestId: "req-edit-1",
        turnIndex: 0,
        prompt: "修改后的精确问题",
        pollIntervalMs: 40,
      },
      collector.emit
    );

    assert.equal(res.ok, true);
    assert.equal(res.branchReplaced, true);
    assert.equal(res.editedUserTurnIndex, 0);
    assert.equal(res.turnIndex, 1);
    assert.ok(res.turn.markdown.includes("修改后的精确问题"));
    assert.equal(await page.evaluate(() => window.__composerUsed), false, "Must NEVER append via bottom composer");
    assert.equal(
      await page.evaluate(() => document.querySelectorAll("user-query, model-response").length),
      2,
      "Total turn count must remain 2 (in-place branch replacement, zero duplicate turns)"
    );
    assert.ok(runtime.invalidatedCids.includes("cid-branch-1"));
    assertAllTripletsMatch(collector.events, {
      userId: "u-edit",
      cid: "cid-branch-1",
      requestId: "req-edit-1",
    });
  } finally {
    await context.close();
  }
});

// ============================================================================
// 5. regenerateTurn & switchDraft
// ============================================================================

test("M04.5 regenerateTurn and switchDraft normalize via M02, invalidate convCache & enforce draft bounds", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();

  await page.setContent(`<!DOCTYPE html>
<html><body>
  <main>
    <div class="conversation-container">
      <user-query><div class="query-text">写一句标语</div></user-query>
      <model-response>
        <div class="draft-switcher" data-active-draft="0" data-draft-count="2">
          <button role="tab" data-draft-index="0" aria-selected="true">草稿 1</button>
          <button role="tab" data-draft-index="1" aria-selected="false">草稿 2</button>
        </div>
        <div class="markdown"><p>草稿一内容</p></div>
        <message-actions><button data-test-id="regenerate" aria-label="重新生成">Redo</button></message-actions>
      </model-response>
    </div>
    <button data-test-id="stop-button" style="display:none">Stop</button>
  </main>
  <script>
    const drafts = ["草稿一内容", "草稿二内容"];
    const mr = document.querySelector("model-response");
    const switcher = mr.querySelector(".draft-switcher");
    const md = mr.querySelector(".markdown");
    const stopBtn = document.querySelector('[data-test-id="stop-button"]');

    function bindTabs() {
      switcher.querySelectorAll('[role="tab"]').forEach((tab) => {
        tab.onclick = () => {
          const idx = Number(tab.getAttribute("data-draft-index"));
          switcher.setAttribute("data-active-draft", String(idx));
          switcher.querySelectorAll('[role="tab"]').forEach((t) =>
            t.setAttribute("aria-selected", String(Number(t.getAttribute("data-draft-index")) === idx))
          );
          md.innerHTML = "<p>" + drafts[idx] + "</p>";
        };
      });
    }
    bindTabs();

    mr.querySelector('[data-test-id="regenerate"]').addEventListener("click", () => {
      stopBtn.style.display = "inline-block";
      mr.setAttribute("aria-busy", "true");
      setTimeout(() => {
        drafts.push("全新重算草稿三");
        const newIdx = drafts.length - 1;
        const btn = document.createElement("button");
        btn.setAttribute("role", "tab");
        btn.setAttribute("data-draft-index", String(newIdx));
        btn.textContent = "草稿 " + (newIdx + 1);
        switcher.appendChild(btn);
        switcher.setAttribute("data-draft-count", String(drafts.length));
        switcher.setAttribute("data-active-draft", String(newIdx));
        switcher.querySelectorAll('[role="tab"]').forEach((t) =>
          t.setAttribute("aria-selected", String(Number(t.getAttribute("data-draft-index")) === newIdx))
        );
        bindTabs();
        md.innerHTML = "<p>" + drafts[newIdx] + "</p>";
        mr.setAttribute("aria-busy", "false");
        stopBtn.style.display = "none";
      }, 45);
    });
  </script>
</body></html>`);

  try {
    const runtime = createMockSlotRuntime({ page });

    const regenCollector = createEventCollector();
    const regenRes = await regenerateTurn(
      runtime,
      { userId: "u-draft", cid: "cid-draft-1", requestId: "req-regen-1", turnIndex: 1, pollIntervalMs: 35 },
      regenCollector.emit
    );

    assert.equal(regenRes.ok, true);
    assert.equal(regenRes.activeIndex, 2);
    assert.equal(regenRes.totalCount, 3);
    assert.equal(regenRes.turn.markdown, "全新重算草稿三");
    assert.equal(regenRes.turn.drafts.canSwitch, true);
    assert.ok(runtime.invalidatedCids.includes("cid-draft-1"));
    assertAllTripletsMatch(regenCollector.events, {
      userId: "u-draft",
      cid: "cid-draft-1",
      requestId: "req-regen-1",
    });

    // Switch back to draftIndex 1
    runtime.invalidatedCids.length = 0;
    const swRes = await switchDraft(runtime, {
      userId: "u-draft",
      cid: "cid-draft-1",
      turnIndex: 1,
      draftIndex: 1,
    });
    assert.equal(swRes.ok, true);
    assert.equal(swRes.activeIndex, 1);
    assert.equal(swRes.totalCount, 3);
    assert.equal(swRes.turn.markdown, "草稿二内容");
    assert.ok(runtime.invalidatedCids.includes("cid-draft-1"));

    // Out-of-bounds draftIndex -> 404 NOT_FOUND; invalid negative -> 400
    await assert.rejects(
      () => switchDraft(runtime, { userId: "u-draft", cid: "cid-draft-1", turnIndex: 1, draftIndex: 9 }),
      (err) => err.status === 404 && err.code === "NOT_FOUND"
    );
    await assert.rejects(
      () => switchDraft(runtime, { userId: "u-draft", cid: "cid-draft-1", turnIndex: 1, draftIndex: -1 }),
      (err) => err.status === 400
    );
  } finally {
    await context.close();
  }
});

// ============================================================================
// 6. modifyResponse: 5-Tier Enum Validation & All 5 Styles Streaming
// ============================================================================

test("M04.6 modifyResponse strictly validates 5-tier style enum (400 on invalid) and streams all 5 styles", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();

  await page.setContent(`<!DOCTYPE html>
<html><body>
  <main>
    <div class="conversation-container">
      <user-query><div class="query-text">介绍量子纠缠</div></user-query>
      <model-response>
        <div class="markdown"><p>初始回复文本</p></div>
        <message-actions>
          <button data-test-id="modify" aria-label="调整回复">Modify</button>
        </message-actions>
      </model-response>
    </div>
    <div id="modify-menu" role="menu" style="display:none">
      <button role="menuitem" data-modify-style="shorter">更简短</button>
      <button role="menuitem" data-modify-style="longer">更详细</button>
      <button role="menuitem" data-modify-style="simpler">更简洁</button>
      <button role="menuitem" data-modify-style="casual">更通俗</button>
      <button role="menuitem" data-modify-style="professional">更专业</button>
    </div>
    <button data-test-id="stop-button" style="display:none">Stop</button>
  </main>
  <script>
    const mr = document.querySelector("model-response");
    const md = mr.querySelector(".markdown");
    const menu = document.getElementById("modify-menu");
    const stopBtn = document.querySelector('[data-test-id="stop-button"]');

    mr.querySelector('[data-test-id="modify"]').addEventListener("click", () => {
      menu.style.display = "block";
    });
    menu.querySelectorAll("[data-modify-style]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const style = btn.getAttribute("data-modify-style");
        menu.style.display = "none";
        stopBtn.style.display = "inline-block";
        mr.setAttribute("aria-busy", "true");
        setTimeout(() => {
          md.innerHTML = "<p>已按【" + style + "】风格改写完成。</p>";
          mr.setAttribute("aria-busy", "false");
          stopBtn.style.display = "none";
        }, 30);
      });
    });
  </script>
</body></html>`);

  try {
    const runtime = createMockSlotRuntime({ page });

    // Strict enum validation rejects invalid values with 400 BEFORE touching runtime
    assert.throws(() => validateModifyStyle(""), (err) => err.status === 400);
    assert.throws(() => validateModifyStyle("humorous"), (err) => err.status === 400);
    await assert.rejects(
      () =>
        modifyResponse(
          runtime,
          { userId: "u-mod", cid: "cid-mod-1", requestId: "req-mod-bad", turnIndex: 1, style: "poetic" },
          () => {}
        ),
      (err) => err.status === 400
    );

    // Every single one of the 5 allowed styles must succeed with triplet SSE events
    for (const style of VALID_MODIFY_STYLES) {
      const collector = createEventCollector();
      const reqId = `req-mod-${style}`;
      const res = await modifyResponse(
        runtime,
        { userId: "u-mod", cid: "cid-mod-1", requestId: reqId, turnIndex: 1, style, pollIntervalMs: 30 },
        collector.emit
      );
      assert.equal(res.ok, true);
      assert.equal(res.style, style);
      assert.ok(res.turn.markdown.includes(`【${style}】`));
      assertAllTripletsMatch(collector.events, { userId: "u-mod", cid: "cid-mod-1", requestId: reqId });
    }
    assert.equal(runtime.invalidatedCids.filter((c) => c === "cid-mod-1").length, 5);
  } finally {
    await context.close();
  }
});

// ============================================================================
// 7. submitFeedback: Strict Enum, Upstream Sync, Idempotent Undo & Failure Throw
// ============================================================================

test("M04.7 submitFeedback validates enum, syncs up/down/none idempotently & throws on upstream write failure", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();

  await page.setContent(`<!DOCTYPE html>
<html><body>
  <main>
    <div class="conversation-container">
      <user-query><div class="query-text">反馈测试</div></user-query>
      <model-response>
        <div class="markdown"><p>测试回复</p></div>
        <message-actions>
          <button data-test-id="thumb-up" aria-pressed="false">有帮助</button>
          <button data-test-id="thumb-down" aria-pressed="false">没帮助</button>
        </message-actions>
      </model-response>
    </div>
  </main>
  <script>
    window.__failNextFeedback = false;
    const mr = document.querySelector("model-response");
    const up = mr.querySelector('[data-test-id="thumb-up"]');
    const down = mr.querySelector('[data-test-id="thumb-down"]');

    function toggle(btn, other) {
      if (window.__failNextFeedback) {
        mr.setAttribute("data-feedback-error", "上游反馈接口写入拒绝");
        return;
      }
      const next = btn.getAttribute("aria-pressed") !== "true";
      btn.setAttribute("aria-pressed", String(next));
      if (next) other.setAttribute("aria-pressed", "false");
    }
    up.addEventListener("click", () => toggle(up, down));
    down.addEventListener("click", () => toggle(down, up));
  </script>
</body></html>`);

  try {
    const runtime = createMockSlotRuntime({ page });

    // Invalid enum -> 400
    assert.throws(() => validateFeedbackRating("star"), (err) => err.status === 400);
    await assert.rejects(
      () => submitFeedback(runtime, { cid: "cid-fb-1", turnIndex: 1, rating: "awesome" }),
      (err) => err.status === 400
    );

    // Sync "up" -> "down" -> undo to "none" -> repeat "none" (idempotent)
    const rUp = await submitFeedback(runtime, { cid: "cid-fb-1", turnIndex: 1, rating: "up" });
    assert.equal(rUp.feedbackState, "up");
    assert.equal(rUp.unchanged, false);

    const rDown = await submitFeedback(runtime, { cid: "cid-fb-1", turnIndex: 1, rating: "down" });
    assert.equal(rDown.feedbackState, "down");

    const rUndo = await submitFeedback(runtime, { cid: "cid-fb-1", turnIndex: 1, rating: "none" });
    assert.equal(rUndo.feedbackState, "none");
    assert.equal(rUndo.unchanged, false);

    const rUndoAgain = await submitFeedback(runtime, { cid: "cid-fb-1", turnIndex: 1, rating: "none" });
    assert.equal(rUndoAgain.feedbackState, "none");
    assert.equal(rUndoAgain.unchanged, true);

    // Verify G2: submitFeedback propagates userId to runtime.enqueue
    const rWithUser = await submitFeedback(runtime, { userId: "u-fb-owner", cid: "cid-fb-1", turnIndex: 1, rating: "none" });
    assert.equal(rWithUser.feedbackState, "none");
    const lastFbEnqueue = runtime.enqueueCalls[runtime.enqueueCalls.length - 1];
    assert.equal(lastFbEnqueue.userId, "u-fb-owner");
    assert.equal(lastFbEnqueue.cid, "cid-fb-1");
    // Upstream write failure MUST throw directly (never swallow!) for frontend atomic rollback
    await page.evaluate(() => {
      window.__failNextFeedback = true;
    });
    await assert.rejects(
      () => submitFeedback(runtime, { cid: "cid-fb-1", turnIndex: 1, rating: "up" }),
      (err) => err.message.includes("上游反馈接口写入拒绝")
    );
  } finally {
    await context.close();
  }
});

// ============================================================================
// 8. createShareLink: Mode Enum Validation & Visibility Boundary Enforcement
// ============================================================================

test("M04.8 createShareLink enforces mode enum, visibility labels, temp isolation & domain allowlist", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();

  await page.setContent(`<!DOCTYPE html>
<html><body>
  <main>
    <button data-test-id="share-conversation" aria-label="分享对话">Share</button>
    <div id="dialog-root"></div>
  </main>
  <script>
    window.__nextShareUrl = "https://g.co/gemini/share/m04testpublic";
    window.__shareOpened = 0;
    document.querySelector('[data-test-id="share-conversation"]').addEventListener("click", () => {
      window.__shareOpened += 1;
      const root = document.getElementById("dialog-root");
      root.innerHTML = \`
        <div role="dialog" class="share-dialog">
          <button data-test-id="create-public-link">创建公开链接</button>
          <input data-test-id="share-url" readonly value="">
          <button aria-label="关闭" class="close">Close</button>
        </div>
      \`;
      root.querySelector('[data-test-id="create-public-link"]').addEventListener("click", () => {
        setTimeout(() => {
          root.querySelector('[data-test-id="share-url"]').value = window.__nextShareUrl;
        }, 30);
      });
      root.querySelector(".close").addEventListener("click", () => {
        root.innerHTML = "";
      });
    });
  </script>
</body></html>`);

  try {
    const runtime = createMockSlotRuntime({ page });

    // Invalid mode -> 400
    assert.throws(() => validateShareMode("anyone"), (err) => err.status === 400);
    await assert.rejects(
      () => createShareLink(runtime, { cid: "cid-share-1", mode: "public_world" }),
      (err) => err.status === 400
    );

    // internal_link: zero upstream mutation, internal visibility label
    const internalRes = await createShareLink(runtime, {
      cid: "cid-share-1",
      mode: "internal_link",
      baseUrl: "https://gemini.example.com/",
    });
    assert.equal(internalRes.ok, true);
    assert.equal(internalRes.mode, "internal_link");
    assert.equal(internalRes.url, "https://gemini.example.com/#chat/cid-share-1");
    assert.equal(internalRes.isPublic, false);
    assert.equal(internalRes.visibilityLabel, SHARE_VISIBILITY_LABELS.internal_link);
    assert.equal(await page.evaluate(() => window.__shareOpened), 0);

    // upstream_public: triggers real upstream share dialog & closes it cleanly
    const publicRes = await createShareLink(runtime, { userId: "u-share-owner", cid: "cid-share-1", mode: "upstream_public" });
    assert.equal(publicRes.ok, true);
    assert.equal(publicRes.mode, "upstream_public");
    assert.equal(publicRes.url, "https://g.co/gemini/share/m04testpublic");
    assert.equal(publicRes.isPublic, true);
    assert.equal(publicRes.visibilityLabel, SHARE_VISIBILITY_LABELS.upstream_public);
    assert.equal(await page.evaluate(() => document.querySelector('[role="dialog"]') === null), true);

    // Verify G2: createShareLink(upstream_public) propagates userId to runtime.enqueue
    const lastShareEnqueue = runtime.enqueueCalls[runtime.enqueueCalls.length - 1];
    assert.equal(lastShareEnqueue.userId, "u-share-owner");
    assert.equal(lastShareEnqueue.cid, "cid-share-1");
    // Temporary conversation MUST be blocked from upstream_public sharing
    runtime.markTempSession("temp-conv-1");
    await assert.rejects(
      () => createShareLink(runtime, { cid: "temp-conv-1", mode: "upstream_public" }),
      (err) => err.status === 400 && err.code === "FORBIDDEN"
    );

    // Untrusted non-Google share URL MUST be rejected with 403 FORBIDDEN
    await page.evaluate(() => {
      window.__nextShareUrl = "https://phishing.example.net/steal";
    });
    await assert.rejects(
      () => createShareLink(runtime, { cid: "cid-share-1", mode: "upstream_public" }),
      (err) => err.status === 403 && err.code === "FORBIDDEN"
    );
  } finally {
    await context.close();
  }
});


test("public share link: slow-mounting dialog create button is still clicked", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  await page.setContent(`<!DOCTYPE html><html><body>
    <button aria-label="Share conversation">Share</button>
    <div id="root"></div>
    <script>
      document.querySelector("button").addEventListener("click", () => {
        setTimeout(() => {
          document.getElementById("root").innerHTML =
            '<div role="dialog"><button id="create">Create public link</button></div>';
          document.getElementById("create").addEventListener("click", () => {
            setTimeout(() => {
              document.querySelector('[role="dialog"]').innerHTML =
                '<input readonly value="https://g.co/gemini/share/slowmount1">';
            }, 200);
          });
        }, 700);
      });
    </script></body></html>`);
  try {
    const runtime = createMockSlotRuntime({ page });
    const res = await createShareLink(runtime, { userId: "u1", cid: "cid-slow", mode: "upstream_public" });
    assert.equal(res.url, "https://g.co/gemini/share/slowmount1");
  } finally {
    await context.close();
  }
});

// ============================================================================
// 9. openCanvas / syncCanvasEdit / exportCanvas (4 Formats, Pure Memory)
// ============================================================================

test("M04.9 openCanvas, syncCanvasEdit SSE write-back & exportCanvas all 4 formats without disk I/O", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();

  await page.setContent(`<!DOCTYPE html>
<html><body>
  <main>
    <div class="conversation-container">
      <user-query><div class="query-text">写一段排序算法</div></user-query>
      <model-response>
        <div class="markdown"><p>已在画布中创建排序代码。</p></div>
        <immersive-entry-chip data-canvas-id="cv-sort-01">
          <button aria-label="Open Canvas">quicksort.py</button>
        </immersive-entry-chip>
      </model-response>
    </div>
    <div id="panel-host"></div>
  </main>
  <script>
    window.__failNextCanvasSync = false;
    window.__canvasCode = "def quicksort(arr):\\n    return sorted(arr)";

    document.querySelector("immersive-entry-chip button").addEventListener("click", () => {
      const host = document.getElementById("panel-host");
      host.innerHTML = \`
        <immersive-panel data-canvas-id="cv-sort-01" data-language="python" data-kind="code">
          <div class="title-container"><span class="title">quicksort.py</span></div>
          <textarea data-test-id="canvas-editor"></textarea>
          <input data-test-id="canvas-instruction-input" value="">
          <button data-test-id="canvas-sync-submit">同步修改</button>
        </immersive-panel>
      \`;
      const panel = host.querySelector("immersive-panel");
      const editor = panel.querySelector('[data-test-id="canvas-editor"]');
      editor.value = window.__canvasCode;

      panel.querySelector('[data-test-id="canvas-sync-submit"]').addEventListener("click", () => {
        if (window.__failNextCanvasSync) {
          panel.setAttribute("data-canvas-sync-error", "上游画布写入冲突");
          return;
        }
        const instr = panel.querySelector('[data-test-id="canvas-instruction-input"]').value;
        panel.setAttribute("aria-busy", "true");
        setTimeout(() => {
          const base = editor.value;
          editor.value = base + "\\n# synced: " + instr;
          window.__canvasCode = editor.value;
          panel.setAttribute("aria-busy", "false");
        }, 40);
      });
    });
  </script>
</body></html>`);

  try {
    const runtime = createMockSlotRuntime({ page });

    // 9a. openCanvas clicks collapsed chip and returns normalized Canvas DTO
    const opened = await openCanvas(runtime, {
      userId: "u-cv",
      cid: "cid-cv-1",
      canvasId: "cv-sort-01",
      turnIndex: 1,
    });
    assert.equal(opened.ok, true);
    assert.equal(opened.canvas.canvasId, "cv-sort-01");
    assert.equal(opened.canvas.title, "quicksort.py");
    assert.equal(opened.canvas.language, "python");
    assert.ok(opened.canvas.content.includes("def quicksort"));

    // 9b. syncCanvasEdit writes inline edit + instruction back via SSE with triplet & invalidates cache
    const syncCollector = createEventCollector();
    const syncRes = await syncCanvasEdit(
      runtime,
      {
        userId: "u-cv",
        cid: "cid-cv-1",
        requestId: "req-cv-sync-1",
        canvasId: "cv-sort-01",
        title: "quicksort.py",
        language: "python",
        kind: "code",
        content: "def quicksort(arr):\n    if len(arr) <= 1: return arr\n    return sorted(arr)",
        instruction: "补充类型注释",
        pollIntervalMs: 35,
      },
      syncCollector.emit
    );

    assert.equal(syncRes.ok, true);
    assert.ok(syncRes.content.includes("if len(arr) <= 1"));
    assert.ok(syncRes.content.includes("# synced: 补充类型注释"));
    assert.ok(runtime.invalidatedCids.includes("cid-cv-1"));
    const cvEvt = syncCollector.events.find((e) => e.event === "canvas");
    assert.ok(cvEvt && cvEvt.data.canvas && Array.isArray(cvEvt.data.canvases));
    assertAllTripletsMatch(syncCollector.events, {
      userId: "u-cv",
      cid: "cid-cv-1",
      requestId: "req-cv-sync-1",
    });

    // 9c. Upstream canvas sync failure emits error triplet and throws
    await page.evaluate(() => {
      window.__failNextCanvasSync = true;
    });
    const failCollector = createEventCollector();
    await assert.rejects(
      () =>
        syncCanvasEdit(
          runtime,
          {
            userId: "u-cv",
            cid: "cid-cv-1",
            requestId: "req-cv-sync-err",
            canvasId: "cv-sort-01",
            instruction: "冲突修改",
          },
          failCollector.emit
        ),
      (err) => err.message.includes("上游画布写入冲突")
    );
    const errEvt = failCollector.events.find((e) => e.event === "error");
    assert.ok(errEvt);
    assert.equal(errEvt.data.requestId, "req-cv-sync-err");

    // 9d. exportCanvas validates 4 formats strictly (400 on invalid) and exports all 4 in pure RAM
    assert.throws(() => validateCanvasExportFormat("pdf"), (err) => err.status === 400);
    await assert.rejects(
      () => exportCanvas(runtime, { cid: "cid-cv-1", format: "docx", content: "hi" }),
      (err) => err.status === 400
    );

    const expMd = await exportCanvas(runtime, {
      cid: "cid-cv-1",
      canvasId: "cv-sort-01",
      title: "quicksort.py",
      language: "python",
      kind: "code",
      format: "markdown",
      content: syncRes.content,
    });
    assert.equal(expMd.filename, "quicksort.md");
    assert.equal(expMd.mimeType, "text/markdown; charset=utf-8");
    assert.ok(expMd.content.startsWith("```python\n"));
    assert.ok(expMd.byteLength > 0);

    const expHtml = await exportCanvas(runtime, {
      cid: "cid-cv-1",
      canvasId: "cv-sort-01",
      title: "quicksort.py",
      language: "python",
      kind: "code",
      format: "html",
      content: syncRes.content,
    });
    assert.equal(expHtml.filename, "quicksort.html");
    assert.equal(expHtml.mimeType, "text/html; charset=utf-8");
    assert.ok(expHtml.content.includes("<!DOCTYPE html>"));

    const expSource = await exportCanvas(runtime, {
      cid: "cid-cv-1",
      canvasId: "cv-sort-01",
      title: "quicksort.py",
      language: "python",
      kind: "code",
      format: "source",
      content: syncRes.content,
    });
    assert.equal(expSource.filename, "quicksort.py");
    assert.equal(expSource.mimeType, "text/x-python; charset=utf-8");
    assert.equal(expSource.content, syncRes.content);

    // Also test on-demand content pull from openCanvas when content is omitted
    const expDoc = await exportCanvas(runtime, {
      userId: "u-cv-export",
      cid: "cid-cv-1",
      canvasId: "cv-sort-01",
      title: "quicksort.py",
      format: "document",
    });
    assert.equal(expDoc.filename, "quicksort.doc");
    assert.equal(expDoc.mimeType, "application/msword; charset=utf-8");
    assert.ok(expDoc.content.includes("urn:schemas-microsoft-com:office:word"));
    assert.ok(expDoc.content.includes("def quicksort"));

    // Verify G3: exportCanvas forwards userId to openCanvas fallback
    const lastExportEnqueue = runtime.enqueueCalls[runtime.enqueueCalls.length - 1];
    assert.equal(lastExportEnqueue.userId, "u-cv-export");
    assert.equal(lastExportEnqueue.cid, "cid-cv-1");
    const expDocHolder = await exportCanvas(runtime, {
      userId: "u-cv-holder",
      cid: "cid-cv-1",
      canvasId: "cv-sort-01",
      title: "quicksort.py",
      format: "document",
    });
    assert.equal(expDocHolder.ok, true);
    assert.ok(expDocHolder.content.includes("def quicksort"));
  } finally {
    await context.close();
  }
});

// ============================================================================
// 10. approveDeepResearch: start / edit / cancel State Transitions
// ============================================================================

test("M04.10 approveDeepResearch validates actions and handles start, edit & cancel state transitions", async () => {
  const context = await createIsolatedContext();
  const page = await context.newPage();

  const buildPlanHtml = () => `<!DOCTYPE html>
<html><body>
  <main>
    <div class="conversation-container">
      <user-query><div class="query-text">深度调研固态电池技术</div></user-query>
      <model-response>
        <deep-research-plan data-status="pending_approval" data-title="固态电池研究计划" data-sources-count="0">
          <ol class="steps">
            <li class="plan-step">分析硫化物电解质路线</li>
            <li class="plan-step">对比量产成本</li>
          </ol>
          <button data-action="start">开始研究</button>
          <button data-action="edit">调整研究计划</button>
          <button data-action="cancel">取消研究</button>
        </deep-research-plan>
        <div class="markdown"></div>
        <div class="citations-container sources-list"></div>
      </model-response>
    </div>
    <button data-test-id="stop-button" style="display:none">Stop</button>
  </main>
  <script>
    (() => {
      const mr = document.querySelector("model-response");
      const plan = mr.querySelector("deep-research-plan");
      const md = mr.querySelector(".markdown");
      const cites = mr.querySelector(".citations-container");
      const stopBtn = document.querySelector('[data-test-id="stop-button"]');

      plan.querySelector('[data-action="start"]').addEventListener("click", () => {
        stopBtn.style.display = "inline-block";
        mr.setAttribute("aria-busy", "true");
        plan.setAttribute("data-status", "running");
        setTimeout(() => {
          md.innerHTML = "<h2>固态电池研究报告</h2><p>第一部分：电解质电导率突破。</p>";
        }, 30);
        setTimeout(() => {
          plan.setAttribute("data-status", "completed");
          plan.setAttribute("data-sources-count", "12");
          md.innerHTML = "<h2>固态电池研究报告</h2><p>第一部分：电解质电导率突破。</p><p>第二部分：2027 年装车量产预测。</p>";
          cites.innerHTML = '<a class="citation-source" href="https://example.edu/battery" title="Battery Review">Battery Review</a>';
          mr.setAttribute("aria-busy", "false");
          stopBtn.style.display = "none";
        }, 70);
      });

      plan.querySelector('[data-action="edit"]').addEventListener("click", () => {
        plan.setAttribute("data-status", "editing");
        const box = document.createElement("div");
        box.innerHTML = '<textarea></textarea><button data-action="submit-edit">提交计划</button>';
        plan.appendChild(box);
        box.querySelector('[data-action="submit-edit"]').addEventListener("click", () => {
          const lines = box.querySelector("textarea").value.split("\\n").filter(Boolean);
          plan.querySelector(".steps").innerHTML = lines.map((l) => '<li class="plan-step">' + l + "</li>").join("");
          box.remove();
          stopBtn.style.display = "inline-block";
          mr.setAttribute("aria-busy", "true");
          setTimeout(() => {
            plan.setAttribute("data-status", "pending_approval");
            md.innerHTML = "<p>已更新研究计划，共 " + lines.length + " 个步骤。</p>";
            mr.setAttribute("aria-busy", "false");
            stopBtn.style.display = "none";
          }, 40);
        });
      });

      plan.querySelector('[data-action="cancel"]').addEventListener("click", () => {
        plan.setAttribute("data-status", "cancelled");
        plan.classList.add("cancelled");
        md.innerHTML = "<p>已取消深度研究，已切回普通对话模式。</p>";
      });
    })();
  </script>
</body></html>`;

  try {
    const runtime = createMockSlotRuntime({ page });

    // Enum validation & missing editedPlan validation
    assert.throws(() => validateResearchAction("pause"), (err) => err.status === 400);
    await assert.rejects(
      () =>
        approveDeepResearch(
          runtime,
          { userId: "u-dr", cid: "cid-dr-1", requestId: "req-dr-bad", action: "restart" },
          () => {}
        ),
      (err) => err.status === 400
    );
    await assert.rejects(
      () =>
        approveDeepResearch(
          runtime,
          { userId: "u-dr", cid: "cid-dr-1", requestId: "req-dr-empty-edit", action: "edit", editedPlan: "   " },
          () => {}
        ),
      (err) => err.status === 400
    );

    // 10a. edit action
    await page.setContent(buildPlanHtml());
    const editCollector = createEventCollector();
    const editRes = await approveDeepResearch(
      runtime,
      {
        userId: "u-dr",
        cid: "cid-dr-1",
        requestId: "req-dr-edit",
        action: "edit",
        editedPlan: ["调研氧化物电解质", "对比半固态方案", "梳理专利格局"],
        pollIntervalMs: 35,
      },
      editCollector.emit
    );
    assert.equal(editRes.ok, true);
    assert.equal(editRes.action, "edit");
    assert.equal(editRes.deepResearchPlan.steps.length, 3);
    assert.ok(editRes.turn.markdown.includes("3 个步骤"));
    assertAllTripletsMatch(editCollector.events, {
      userId: "u-dr",
      cid: "cid-dr-1",
      requestId: "req-dr-edit",
    });

    // 10b. start action -> streams report & citations
    await page.setContent(buildPlanHtml());
    const startCollector = createEventCollector();
    const startRes = await approveDeepResearch(
      runtime,
      {
        userId: "u-dr",
        cid: "cid-dr-1",
        requestId: "req-dr-start",
        action: "start",
        pollIntervalMs: 35,
      },
      startCollector.emit
    );
    assert.equal(startRes.ok, true);
    assert.equal(startRes.action, "start");
    assert.equal(startRes.deepResearchPlan.status, "completed");
    assert.equal(startRes.deepResearchPlan.sourcesCount, 12);
    assert.ok(startRes.turn.markdown.includes("固态电池研究报告"));
    assert.equal(startRes.turn.citations.length, 1);
    assert.ok(startCollector.events.some((e) => e.event === "research_plan"));
    assert.ok(startCollector.events.some((e) => e.event === "citations"));
    assertAllTripletsMatch(startCollector.events, {
      userId: "u-dr",
      cid: "cid-dr-1",
      requestId: "req-dr-start",
    });

    // 10c. cancel action -> smoothly falls back to normal chat mode
    await page.setContent(buildPlanHtml());
    const cancelCollector = createEventCollector();
    const cancelRes = await approveDeepResearch(
      runtime,
      {
        userId: "u-dr",
        cid: "cid-dr-1",
        requestId: "req-dr-cancel",
        action: "cancel",
      },
      cancelCollector.emit
    );
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.action, "cancel");
    assert.equal(cancelRes.mode, "chat");
    assert.equal(cancelRes.deepResearchPlan.status, "cancelled");
    assert.ok(runtime.invalidatedCids.includes("cid-dr-1"));
    assertAllTripletsMatch(cancelCollector.events, {
      userId: "u-dr",
      cid: "cid-dr-1",
      requestId: "req-dr-cancel",
    });
  } finally {
    await context.close();
  }
});

// ============================================================================
// 11. Concurrency Isolation, Login Lock (503) & Static Gate
// ============================================================================

test("M04.11 enforces multi-slot concurrency isolation, login lock guards & strict static compliance", async () => {
  const ctx1 = await sharedBrowser.newContext();
  const ctx2 = await sharedBrowser.newContext();
  const page1 = await ctx1.newPage();
  const page2 = await ctx2.newPage();

  const makeSimpleChatHtml = (tag) => `<!DOCTYPE html>
<html><body>
  <main>
    <div id="turns"></div>
    <textarea data-test-id="composer-input"></textarea>
    <button data-test-id="send-button">Send</button>
    <button data-test-id="stop-button" style="display:none">Stop</button>
  </main>
  <script>
    const stopBtn = document.querySelector('[data-test-id="stop-button"]');
    document.querySelector('[data-test-id="send-button"]').addEventListener("click", () => {
      stopBtn.style.display = "inline-block";
      const c = document.createElement("div");
      c.className = "conversation-container";
      c.innerHTML = '<user-query><div class="query-text">hi</div></user-query><model-response aria-busy="true"><div class="markdown"><p>${tag}-part1</p></div></model-response>';
      document.getElementById("turns").appendChild(c);
      setTimeout(() => {
        c.querySelector(".markdown").innerHTML = "<p>${tag}-part1-${tag}-part2</p>";
        c.querySelector("model-response").setAttribute("aria-busy", "false");
        stopBtn.style.display = "none";
      }, 50);
    });
  </script>
</body></html>`;

  try {
    await page1.setContent(makeSimpleChatHtml("SLOT1"));
    await page2.setContent(makeSimpleChatHtml("SLOT2"));

    const rt1 = createMockSlotRuntime({ slotId: "slot-1", page: page1 });
    const rt2 = createMockSlotRuntime({ slotId: "slot-2", page: page2 });

    // Concurrent streaming across 2 isolated runtimes -> zero crosstalk!
    const col1 = createEventCollector();
    const col2 = createEventCollector();
    const [r1, r2] = await Promise.all([
      streamChatMessage(rt1, { userId: "u-1", cid: "c-1", requestId: "req-1", prompt: "A", pollIntervalMs: 30 }, col1.emit),
      streamChatMessage(rt2, { userId: "u-2", cid: "c-2", requestId: "req-2", prompt: "B", pollIntervalMs: 30 }, col2.emit),
    ]);

    assert.equal(r1.turn.markdown, "SLOT1-part1-SLOT1-part2");
    assert.equal(r2.turn.markdown, "SLOT2-part1-SLOT2-part2");
    assertAllTripletsMatch(col1.events, { userId: "u-1", cid: "c-1", requestId: "req-1" });
    assertAllTripletsMatch(col2.events, { userId: "u-2", cid: "c-2", requestId: "req-2" });

    // Login lock active -> 503 UPSTREAM_BUSY
    rt1.setLoginLocked(true);
    await assert.rejects(
      () => streamChatMessage(rt1, { userId: "u-1", cid: "c-1", requestId: "req-lock", prompt: "blocked" }, () => {}),
      (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
    );
    rt1.setLoginLocked(false);

    // Page streamChatMessage sets requiresPageNavigation: true; uploadPath RPC stream sets requiresPageNavigation: false
    const pageStreamEnqueue = rt1.enqueueCalls.find((c) => c.requestId === "req-1");
    assert.equal(pageStreamEnqueue?.requiresPageNavigation, true);
    const rpcCollector = createEventCollector();
    const rpcUploadRes = await streamChatMessage(
      rt1,
      {
        userId: "u-1",
        cid: "cid-different",
        requestId: "req-rpc-upload",
        prompt: "上传文件走 RPC 通道",
        uploads: [{ uploadId: "up-rpc", uploadPath: "/contrib_service/ttl_1d/rpc-ok", name: "note.txt", mimeType: "text/plain" }],
        wizTokens: { at: "SNlM0e_rpc_token", bl: "boq_test", sid: "112233" },
        executeRpc: async function* () {
          yield { kind: "chunk", cid: "cid-different", markdown: "RPC OK" };
          yield { kind: "end", cid: "cid-different" };
        },
      },
      rpcCollector.emit
    );
    assert.equal(rpcUploadRes.ok, true);
    assert.equal(rpcUploadRes.turn.markdown, "RPC OK");
    const rpcEnqueue = rt1.enqueueCalls.find((c) => c.requestId === "req-rpc-upload");
    assert.equal(rpcEnqueue?.requiresPageNavigation, false);
    assert.equal(rpcEnqueue?.userId, "u-1");

    // Post-enqueue TOCTOU guard: login lock activated while request sits in queue -> 503 UPSTREAM_BUSY upon dequeue
    let releaseBlocker;
    const blockerDone = rt1.enqueue(() => new Promise((r) => { releaseBlocker = r; }));
    const toctouCollector = createEventCollector();
    const queuedLockPromise = streamChatMessage(
      rt1,
      { userId: "u-1", cid: "c-1", requestId: "req-toctou-lock", prompt: "queued then locked", pollIntervalMs: 30 },
      toctouCollector.emit
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(toctouCollector.events.some((e) => e.event === "queue"));
    rt1.setLoginLocked(true);
    releaseBlocker();
    await blockerDone;
    await assert.rejects(
      () => queuedLockPromise,
      (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
    );
    assert.equal(rt1.activeAborts.size, 0);
    rt1.setLoginLocked(false);

    // Heartbeat utility standalone check (including AbortSignal auto-stop)
    const hbCtrl = new AbortController();
    const hbComments = [];
    const hb = startSseHeartbeat({ writeComment: (raw) => hbComments.push(raw) }, { intervalMs: 25, signal: hbCtrl.signal });
    await new Promise((r) => setTimeout(r, 70));
    hbCtrl.abort();
    const countAfterAbort = hb.getCount();
    assert.ok(countAfterAbort >= 1);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(hb.getCount(), countAfterAbort);
    hb.stop();

    // Constant & enum sanity check
    assert.equal(SSE_HEARTBEAT_INTERVAL_MS, 15_000);
    assert.equal(MUTATION_FALLBACK_POLL_MS, 80);
    assert.deepEqual([...VALID_CHAT_MODES], ["chat", "task"]);
    assert.deepEqual([...VALID_THINKING_LEVELS], ["fast", "balanced", "deep"]);
    assert.deepEqual([...VALID_MODIFY_STYLES], ["shorter", "longer", "simpler", "casual", "professional"]);
    assert.deepEqual([...VALID_FEEDBACK_RATINGS], ["up", "down", "none"]);
    assert.deepEqual([...VALID_SHARE_MODES], ["upstream_public", "internal_link"]);
    assert.deepEqual([...VALID_CANVAS_EXPORT_FORMATS], ["markdown", "html", "source", "document"]);
    assert.deepEqual([...VALID_RESEARCH_ACTIONS], ["start", "edit", "cancel"]);

    // Static compliance gate on server/src/slot-chat-actions.mjs
    const srcText = fs.readFileSync(SRC_PATH, "utf8");
    const forbiddenRe =
      /slot-conversations|slot-workspace-features|slot-pool|slot-login-wizard|admin-routes|workspace-routes|server\.mjs|db\.mjs|node:fs|\bfs\.|res\.text\(|response\.text\(|TODO|FIXME|XXX|HACK/;
    const match = srcText.match(forbiddenRe);
    assert.equal(match, null, `Forbidden pattern found in slot-chat-actions.mjs: ${match?.[0]}`);

    // Verify all Node-side setInterval/setTimeout in slot-chat-actions.mjs call .unref and clearInterval/clearTimeout
    const srcLines = srcText.split("\n");
    const nodeTimers = [];
    for (let i = 0; i < srcLines.length; i += 1) {
      const line = srcLines[i];
      if (!/\bset(?:Interval|Timeout)\s*\(/.test(line)) continue;
      if (/new Promise\(\(r\)\s*=>\s*setTimeout\(r,\s*ms\)\)/.test(line)) continue;
      if (/window\.__gemM04ObserverTimer\s*=/.test(line)) continue;
      const nearby = srcLines.slice(i, Math.min(srcLines.length, i + 4)).join("\n");
      nodeTimers.push({ lineNo: i + 1, hasUnref: /\.unref\??\.\(\)/.test(nearby) });
    }
    assert.ok(nodeTimers.length >= 5, `Expected >=5 Node timers audited, got ${nodeTimers.length}`);
    for (const nt of nodeTimers) {
      assert.equal(nt.hasUnref, true, `Node timer at line ${nt.lineNo} MUST call .unref()`);
    }
    assert.ok(srcText.includes("clearInterval("), "Must clearInterval in cleanup paths");
    assert.ok(srcText.includes("clearTimeout("), "Must clearTimeout in cleanup paths");
  } finally {
    await ctx1.close();
    await ctx2.close();
  }
});

test("runPageStreamingLoop streams live Neon <thinking-overlay> headlines past stallTimeoutMs without false UPSTREAM_STREAM_STALL", async () => {
  const mkWakeup = () => ({
    wait: (ms) => new Promise((r) => setTimeout(r, ms)),
    getMutationCount: () => 0,
  });
  const mkEmitter = () => {
    const emitted = [];
    let cid = "cid-neon-live";
    return {
      emitted,
      getCid: () => cid,
      setCid: (v) => {
        cid = v;
      },
      getTriplet: () => ({ userId: "u-neon", cid, requestId: "req-neon" }),
      emitEvent: (event, data) => emitted.push({ event, data }),
    };
  };
  const fakePage = { isClosed: () => false };
  const fakeRuntime = { slotId: "slot-neon", bindCidPage: () => {} };

  // Case 1: Neon thinks for >220ms (> stallTimeoutMs=110ms) with live title transitions before emitting final answer
  const startedAt = Date.now();
  const emitter = mkEmitter();
  const controller = new AbortController();
  const activeRecord = { turnIndex: 1, latestTurn: null };
  const res = await runPageStreamingLoop({
    runtime: fakeRuntime,
    page: fakePage,
    tripletEmitter: emitter,
    controller,
    tracker: new TurnDeltaTracker(),
    activeRecord,
    wakeup: mkWakeup(),
    pollIntervalMs: 20,
    timeoutMs: 5000,
    stallTimeoutMs: 110,
    stableTicksRequired: 2,
    readSnapshot: async () => {
      const elapsed = Date.now() - startedAt;
      if (elapsed < 70) {
        return {
          found: true,
          turnIndex: 1,
          cid: "cid-neon-live",
          isGenerating: true,
          rawTurn: {
            role: "model",
            markdown: "",
            thinking: { title: "Calculating GPU token speeds", text: "", steps: [], isThinking: true },
          },
        };
      }
      if (elapsed < 160) {
        return {
          found: true,
          turnIndex: 1,
          cid: "cid-neon-live",
          isGenerating: true,
          rawTurn: {
            role: "model",
            markdown: "",
            thinking: { title: "正在搜索网络", text: "", steps: [], isThinking: true },
          },
        };
      }
      if (elapsed < 230) {
        return {
          found: true,
          turnIndex: 1,
          cid: "cid-neon-live",
          isGenerating: true,
          rawTurn: {
            role: "model",
            markdown: "",
            thinking: { title: "Synthesizing current engineering specifications", text: "", steps: [], isThinking: true },
          },
        };
      }
      return {
        found: true,
        turnIndex: 1,
        cid: "cid-neon-live",
        isGenerating: false,
        hasActionBar: true,
        rawTurn: {
          role: "model",
          markdown: "RTX 3070 Laptop / T4 / L4 速率对比已完成。",
          thinking: { title: "", text: "", steps: [], isThinking: false },
        },
      };
    },
  });

  assert.equal(res.stopped, false);
  assert.ok(res.turn.markdown.includes("RTX 3070 Laptop"));
  assert.equal(res.turn.thinking.isThinking, false);
  assert.equal(res.turn.thinking.title, "");

  const thinkingEvents = emitter.emitted.filter((e) => e.event === "thinking");
  const titles = thinkingEvents.map((e) => e.data.title);
  assert.ok(titles.includes("Calculating GPU token speeds"), `Expected first Neon headline in ${JSON.stringify(titles)}`);
  assert.ok(titles.includes("正在搜索网络"), `Expected web search headline in ${JSON.stringify(titles)}`);
  assert.ok(
    titles.includes("Synthesizing current engineering specifications"),
    `Expected third Neon headline in ${JSON.stringify(titles)}`
  );
  assert.equal(
    thinkingEvents[thinkingEvents.length - 1].data.isThinking,
    false,
    "Final thinking event when overlay clears must set isThinking=false"
  );

  // Case 2: Truly silent dead upstream (no thinking-overlay, no content) STILL fires UPSTREAM_STREAM_STALL
  const deadEmitter = mkEmitter();
  await assert.rejects(
    () =>
      runPageStreamingLoop({
        runtime: fakeRuntime,
        page: fakePage,
        tripletEmitter: deadEmitter,
        controller: new AbortController(),
        tracker: new TurnDeltaTracker(),
        activeRecord: { turnIndex: 1, latestTurn: null },
        wakeup: mkWakeup(),
        pollIntervalMs: 20,
        timeoutMs: 5000,
        stallTimeoutMs: 80,
        stableTicksRequired: 2,
        readSnapshot: async () => ({
          found: true,
          turnIndex: 1,
          cid: "cid-neon-live",
          isGenerating: true,
          rawTurn: {
            role: "model",
            markdown: "",
            thinking: { title: "", text: "", steps: [], isThinking: false },
          },
        }),
      }),
    (err) => err?.code === "UPSTREAM_STREAM_STALL"
  );
});
