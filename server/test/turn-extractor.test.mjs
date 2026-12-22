import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

// Isolate control.db in an ephemeral temp directory BEFORE importing db-backed modules.
const tempRootDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-m02-extractor-test-"));
const tempDataDir = path.join(tempRootDir, "data");
const tempCertDir = path.join(tempRootDir, "certs");
fs.mkdirSync(tempDataDir, { recursive: true });
fs.mkdirSync(tempCertDir, { recursive: true });

process.env.DATA_DIR = tempDataDir;
process.env.ADMIN_INIT_PASSWORD = "m02-ephemeral-test-password";

const relayProvider = await import("../src/relay-provider.mjs");
const turnExtractorMod = await import("../src/turn-extractor.mjs");
const streamRpcMod = await import("../src/stream-rpc-parser.mjs");

const { verifyMediaToken, signMediaToken } = relayProvider;
const {
  BROWSER_TURN_EXTRACTOR_SCRIPT,
  getBrowserTurnExtractorScript,
  MAX_CANVAS_CONTENT_BYTES,
  createStableId,
  computeAspectRatio,
  parseHumanByteSize,
  parseDurationSeconds,
  classifyCanvasArtifact,
  extractSafeHttpUrl,
  hydrateMultiStepElicitationCard,
  resolveInteractiveGenUiFrames,
  normalizeExtractedTurn,
  normalizeConversationTurns,
} = turnExtractorMod;

const {
  STREAM_GENERATE_ENDPOINT,
  normalizeThinkingLevel,
  normalizeRpcTools,
  buildStreamGenerateRequest,
  StreamGenerateFrameDecoder,
  parseStreamGenerateEnvelope,
  parseStreamGenerateStream,
  executeStreamGenerateRpc,
  TurnDeltaTracker,
} = streamRpcMod;

const TEST_SECRET_HEX = crypto.randomBytes(32).toString("hex");
const TEST_USER_ID = "user-m02-alice";
const TEST_SLOT_ID = "slot-7caec1f7";

function extractTokenFromStreamUrl(streamUrl) {
  assert.ok(typeof streamUrl === "string" && streamUrl.startsWith("/api/gemini/media/"), `Unexpected streamUrl: ${streamUrl}`);
  return decodeURIComponent(streamUrl.slice("/api/gemini/media/".length).split("?")[0]);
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

  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", caCrt, "-days", "1", "-subj", "/CN=GeminiM02TestCA"], {
    stdio: "pipe",
  });
  execFileSync("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", srvKey, "-out", srvCsr, "-subj", "/CN=gemini.google.com"], {
    stdio: "pipe",
  });
  execFileSync("openssl", ["x509", "-req", "-in", srvCsr, "-CA", caCrt, "-CAkey", caKey, "-CAcreateserial", "-out", srvCrt, "-days", "1", "-extfile", extFile], {
    stdio: "pipe",
  });

  return {
    caPem: fs.readFileSync(caCrt, "utf8"),
    keyPem: fs.readFileSync(srvKey, "utf8"),
    certPem: fs.readFileSync(srvCrt, "utf8"),
  };
}

function startMockSocks5hProxy(targetPort) {
  const seenTargets = [];
  const server = net.createServer((clientSock) => {
    let stage = "greeting";
    let buf = Buffer.alloc(0);
    let upstream = null;

    clientSock.on("data", (chunk) => {
      if (stage === "pipe") {
        upstream?.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        buf = buf.subarray(2 + nMethods);
        stage = "request";
        clientSock.write(Buffer.from([0x05, 0x00]));
      }
      if (stage === "request") {
        if (buf.length < 5) return;
        const atyp = buf[3];
        let host = "";
        let offset = 4;
        if (atyp === 0x03) {
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString("utf8");
          offset = 5 + len;
        } else if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = Array.from(buf.subarray(4, 8)).join(".");
          offset = 8;
        } else {
          clientSock.end();
          return;
        }
        const port = buf.readUInt16BE(offset);
        const extra = buf.subarray(offset + 2);
        seenTargets.push({ atyp, host, port });

        upstream = net.connect({ host: "127.0.0.1", port: targetPort }, () => {
          clientSock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = "pipe";
          if (extra.length > 0) upstream.write(extra);
        });
        upstream.on("data", (d) => clientSock.write(d));
        upstream.on("error", () => clientSock.destroy());
        upstream.on("close", () => clientSock.end());
      }
    });
    clientSock.on("error", () => upstream?.destroy());
    clientSock.on("close", () => upstream?.destroy());
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        proxyUrl: `socks5h://127.0.0.1:${addr.port}`,
        seenTargets,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function buildLengthFramedPacket(envelope) {
  const json = JSON.stringify(envelope);
  return `${json.length}\n${json}\n`;
}

function makeWrbFrame(innerObj, errorArr = null) {
  return [["wrb.fr", null, innerObj ? JSON.stringify(innerObj) : null, null, null, errorArr, "generic"]];
}

after(() => {
  try {
    fs.rmSync(tempRootDir, { recursive: true, force: true });
  } catch {}
});

describe("M02 Turn Extractor utilities & classification", () => {
  it("parses byte sizes, durations, aspect ratios, and safe HTTP URLs deterministically", () => {
    assert.equal(parseHumanByteSize("2.5 MB"), Math.round(2.5 * 1024 * 1024));
    assert.equal(parseHumanByteSize("512 KB"), 512 * 1024);
    assert.equal(parseHumanByteSize("840 B"), 840);
    assert.equal(parseHumanByteSize(4096), 4096);
    assert.equal(parseHumanByteSize("1.5 GiB"), Math.round(1.5 * 1024 ** 3));
    assert.equal(parseHumanByteSize(""), null);
    assert.equal(parseHumanByteSize(null), null);
    assert.equal(parseHumanByteSize("unknown"), null);

    assert.equal(parseDurationSeconds("Thought for 8.5 seconds"), 8.5);
    assert.equal(parseDurationSeconds("已思考 12 秒"), 12);
    assert.equal(parseDurationSeconds("已思考 1 分 5 秒"), 65);
    assert.equal(parseDurationSeconds("01:35"), 95);
    assert.equal(parseDurationSeconds("01:02:03"), 3723);
    assert.equal(parseDurationSeconds("12s"), 12);
    assert.equal(parseDurationSeconds("500 ms"), 0.5);
    assert.equal(parseDurationSeconds("bad"), null);

    assert.equal(computeAspectRatio(1920, 1080), "16:9");
    assert.equal(computeAspectRatio(1024, 1024), "1:1");
    assert.equal(computeAspectRatio(768, 1024), "3:4");
    assert.equal(computeAspectRatio(0, 100), "");

    assert.equal(extractSafeHttpUrl("https://example.com/path?a=1"), "https://example.com/path?a=1");
    assert.equal(extractSafeHttpUrl("javascript:alert(1)"), "");
    assert.equal(extractSafeHttpUrl("data:text/html,<h1>x</h1>"), "");
    assert.equal(extractSafeHttpUrl("https://user:pass@example.com/"), "");
    assert.equal(createStableId("med", "same-seed"), createStableId("med", "same-seed"));
    assert.notEqual(createStableId("med", "seed-a"), createStableId("med", "seed-b"));
  });

  it("classifies GenUI HTML/JS, React, Chart, static vs interactive SVG, code, document, and chip", () => {
    const reactCls = classifyCanvasArtifact({
      title: "Counter.jsx",
      content: `<!DOCTYPE html><html><body><div id="root"></div><script type="text/babel">function App(){const [n,setN]=React.useState(0);return <button onClick={()=>setN(n+1)}>{n}</button>;} ReactDOM.createRoot(document.getElementById('root')).render(<App/>);</script></body></html>`,
    });
    assert.equal(reactCls.kind, "react");
    assert.equal(reactCls.isInteractive, true);
    assert.equal(reactCls.openable, true);

    const chartCls = classifyCanvasArtifact({
      title: "Sales Chart",
      content: `<!DOCTYPE html><html><body><canvas id="c"></canvas><script>new Chart(document.getElementById('c'), {type:'bar', data:{}})</script></body></html>`,
    });
    assert.equal(chartCls.kind, "chart");
    assert.equal(chartCls.isInteractive, true);

    const htmlCls = classifyCanvasArtifact({
      title: "Interactive Calculator",
      content: `<!DOCTYPE html><html><head><style>body{font-family:sans-serif}</style></head><body><button id="b">Go</button><script>document.getElementById('b').addEventListener('click',()=>alert(1))</script></body></html>`,
    });
    assert.equal(htmlCls.kind, "html");
    assert.equal(htmlCls.isInteractive, true);

    const staticSvgCls = classifyCanvasArtifact({
      title: "Architecture Diagram",
      content: `<svg viewBox="0 0 100 100"><rect width="80" height="80" fill="blue"/></svg>`,
    });
    assert.equal(staticSvgCls.kind, "svg");
    assert.equal(staticSvgCls.isInteractive, false);

    const animSvgCls = classifyCanvasArtifact({
      title: "Animated SVG",
      content: `<svg viewBox="0 0 100 100"><circle r="10"><animate attributeName="r" from="10" to="30" dur="2s"/></circle></svg>`,
    });
    assert.equal(animSvgCls.kind, "svg");
    assert.equal(animSvgCls.isInteractive, true);

    const chipCls = classifyCanvasArtifact({ title: "Design Spec", kindHint: "chip", content: "", openable: true });
    assert.equal(chipCls.kind, "chip");
    assert.equal(chipCls.isInteractive, false);
    assert.equal(chipCls.openable, true);
  });
});

describe("M02 Browser DOM Extraction & Turn DTO Normalization (Real Headless Chromium)", () => {
  let browser;
  let page;

  before(async () => {
    browser = await chromium.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        ...(process.platform === "linux" && process.arch === "arm64" ? ["--no-zygote"] : []),
      ],
    });
    const context = await browser.newContext();
    page = await context.newPage();
  });

  after(async () => {
    await browser?.close().catch(() => {});
  });

  it("extracts aligned tables, del/s/sup/sub/details, nested lists/quotes, KaTeX/MathJax without breaking code blocks, user image attachments, media, rich cards, GenUI & dynamic iframes", async () => {
    const genUiHtml = [
      "<!DOCTYPE html><html><head><title>Solar Simulator</title>",
      '<style id="genui-host-injected-css">body{margin:99px}</style>',
      "<style>body{background:#111;color:#fff}</style></head>",
      '<body><button id="run">Start</button><canvas id="sim"></canvas>',
      '<script data-genui-host-bridge="1">window.__host=1;</script>',
      "<script>document.getElementById('run').addEventListener('click',()=>{window.__clicked=true;});</script>",
      "</body></html>",
    ].join("");

    const staticSvgSrcdoc = [
      "<!DOCTYPE html><html><head>",
      '<style id="genui-host-injected-css">.ignored{color:red}</style>',
      "<style>.box{fill:#4285f4}</style></head>",
      '<body><svg viewBox="0 0 120 60"><rect class="box" width="120" height="60"/></svg></body></html>',
    ].join("");

    const escapeAttr = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

    const fixtureHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    .col-css-center { text-align: center; }
    .col-css-right { text-align: right; }
  </style>
</head>
<body>
  <div class="conversation-container">
    <user-query>
      <img class="user-avatar" src="https://lh3.googleusercontent.com/a/avatar-photo.jpg=s32" alt="Avatar">
      <div class="file-preview" data-test-id="uploaded-file-1" data-file-name="diagram.png" data-file-size="2.4 MB" data-mime-type="image/png">
        <img data-original-src="https://lh3.googleusercontent.com/rd-gg/user-upload-thumb-1" src="blob:https://gemini.google.com/temp-blob" alt="diagram.png">
        <span class="file-name">diagram.png</span>
        <span class="file-size">2.4 MB</span>
      </div>
      <div class="attachment-card" data-file-name="no-size-photo.webp" data-mime-type="image/webp">
        <img src="https://lh3.googleusercontent.com/rd-gg/user-upload-thumb-2" alt="no-size-photo.webp">
      </div>
      <div class="query-text">
        <div class="query-text-line">请分析这张图并给出推导公式与交互演示</div>
      </div>
      <button aria-label="Edit prompt">Edit</button>
    </user-query>

    <model-response>
      <model-thoughts data-thinking-duration="已思考 1 分 5 秒">
        <div class="thoughts-header">已思考 1 分 5 秒</div>
        <div class="thoughts-body">先核对能量守恒公式，再构建表格与交互沙箱。</div>
      </model-thoughts>

      <model-response-content>
        <p>结果包含删除线 <del>旧版本</del> 与 <s>过时值</s>，化学式 H<sub>2</sub>O 与平方 x<sup>2</sup><sup class="citation" data-citation-index="1" data-source-url="https://docs.python.org/3/library/math.html" data-source-title="Python Math Docs">1</sup>。</p>

        <p>行内公式：<span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">\\alpha + \\beta = \\gamma</annotation></semantics></math></span><span class="katex-html">ALPHA_GARBAGE</span></span> 以及 <span class="math-inline" data-math="E = mc^2">RENDERED_EMC2</span> 和 MathJax v2 <span class="MathJax">MJX_GARBAGE</span><script type="math/tex">\\sqrt{2}</script>。</p>

        <div class="katex-display">
          <span class="katex">
            <span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}</annotation></semantics></math></span>
            <span class="katex-html">INT_GARBAGE</span>
          </span>
        </div>

        <mjx-container class="MathJax" display="true">
          <mjx-math>MJX3_VISUAL_GARBAGE</mjx-math>
          <mjx-assistive-mml><math><semantics><annotation encoding="application/x-tex">a^2 + b^2 = c^2</annotation></semantics></math></mjx-assistive-mml>
        </mjx-container>

        <p>行内代码保护：<code>echo $HOME && price=$10 ~~keep~~ \`tick\`</code> 绝不被公式或删除线破坏。</p>

        <code-block>
          <div class="code-block-decoration"><span>bash</span></div>
          <pre><code class="language-bash">export PATH="$HOME/bin:$PATH"
echo "Cost is $10 and \\(raw\\) ~~untouched~~ &lt;sup&gt;ok&lt;/sup&gt;"
cat &lt;&lt;'EOF'
\`\`\`nested\`\`\`
EOF</code></pre>
        </code-block>

        <table>
          <thead>
            <tr>
              <th style="text-align: left">指标</th>
              <th style="text-align: center">公式</th>
              <th align="right">金额</th>
              <th>CSS居中</th>
              <th>默认列</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><code>a | b</code></td>
              <td><span class="math-inline" data-math="x^2">x2</span></td>
              <td style="text-align: right">$10</td>
              <td class="col-css-center">中</td>
              <td><del>旧</del> H<sub>2</sub>O</td>
            </tr>
            <tr>
              <td colspan="2">合并两列</td>
              <td class="col-css-right">$20</td>
              <td class="col-css-center">齐</td>
              <td>正常</td>
            </tr>
          </tbody>
        </table>

        <details>
          <summary>展开推导细节</summary>
          <p>这里是折叠内容，含 <code>$VAR</code>。</p>
        </details>

        <ul>
          <li><input type="checkbox" checked> 已完成任务
            <ol>
              <li>嵌套子项一</li>
              <li>嵌套子项二</li>
            </ol>
          </li>
          <li><input type="checkbox"> 待办任务</li>
        </ul>

        <blockquote>
          <p>外层引用</p>
          <blockquote>
            <p>内层嵌套引用</p>
          </blockquote>
        </blockquote>

        <youtube-card data-channel="3Blue1Brown" data-duration="14:20">
          <a href="https://www.youtube.com/watch?v=aircAruvnKk">
            <img src="https://i.ytimg.com/vi/aircAruvnKk/hqdefault.jpg" alt="NN">
            <div class="card-title">Neural Networks Explained</div>
            <div class="card-subtitle">3Blue1Brown</div>
          </a>
        </youtube-card>

        <maps-card data-rating="4.8" data-address="1600 Amphitheatre Pkwy">
          <a href="https://www.google.com/maps/place/Googleplex">
            <img src="https://lh3.googleusercontent.com/p/googleplex-photo" alt="Maps">
            <div class="card-title">Googleplex</div>
            <div class="card-subtitle">Mountain View, CA</div>
          </a>
        </maps-card>

        <workspace-card data-app="Google Docs">
          <a href="https://docs.google.com/document/d/abc123">
            <div class="card-title">Q4 Architecture Plan</div>
            <div class="card-subtitle">Google Docs</div>
          </a>
        </workspace-card>

        <web-card>
          <a href="https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream">
            <img src="https://evil.example.com/should-not-sign.png" alt="Blocked">
            <div class="card-title">MDN ReadableStream</div>
            <div class="card-subtitle">Web Streams API</div>
          </a>
        </web-card>

        <generated-image data-prompt="A neon cybernetic cat" data-width="1920" data-height="1080">
          <img data-original-src="https://lh3.googleusercontent.com/gg-dl/generated-cat-1" src="blob:https://gemini.google.com/local" alt="Cyber Cat">
        </generated-image>

        <generated-image data-prompt="Blocked SSRF">
          <img src="http://127.0.0.1:8080/internal-secret.png" alt="Blocked">
        </generated-image>

        <generated-video data-prompt="Ocean waves at sunset" data-width="1280" data-height="720" data-duration="12.5s">
          <video poster="https://lh3.googleusercontent.com/gg-dl/video-poster-1">
            <source src="https://lh3.googleusercontent.com/gg-dl/generated-video-1.mp4" type="video/mp4">
          </video>
        </generated-video>

        <generated-audio data-title="Ambient Synth" data-duration="01:35" data-prompt="Calm synth pad">
          <audio>
            <source src="https://lh3.googleusercontent.com/gg-dl/generated-audio-1.mp3" type="audio/mpeg">
          </audio>
        </generated-audio>

        <genui-sandbox data-canvas-id="genui-solar-1">
          <iframe srcdoc="${escapeAttr(genUiHtml)}"></iframe>
        </genui-sandbox>

        <div class="svg-preview" data-canvas-id="svg-box-1" data-title="Static Box">
          <genui-sandbox><iframe srcdoc="${escapeAttr(staticSvgSrcdoc)}"></iframe></genui-sandbox>
        </div>

        <genui-sandbox data-canvas-id="genui-dynamic-1" data-title="Dynamic Chart">
          <iframe id="dyn-frame"></iframe>
        </genui-sandbox>

        <immersive-entry-chip data-canvas-id="chip-spec-1" data-language="markdown">
          <gem-processing-card class="completed">
            <div class="card-title">System Design Doc</div>
          </gem-processing-card>
        </immersive-entry-chip>
      </model-response-content>

      <sources-carousel>
        <source-card data-citation-index="1">
          <a href="https://docs.python.org/3/library/math.html">
            <span class="source-title">Python Math Docs</span>
            <p class="source-snippet">Mathematical functions in Python stdlib.</p>
          </a>
        </source-card>
        <source-card data-citation-index="2">
          <a href="javascript:alert(1)">
            <span class="source-title">Malicious Link</span>
          </a>
        </source-card>
        <source-card data-citation-index="3">
          <a href="https://katex.org/docs/supported.html">
            <span class="source-title">KaTeX Docs</span>
            <p class="source-snippet">Supported TeX functions.</p>
          </a>
        </source-card>
      </sources-carousel>

      <div class="draft-switcher" data-active-draft="1" data-draft-count="3">Draft 2 of 3</div>

      <deep-research-plan data-status="pending_approval" data-sources-count="42">
        <h3 class="plan-title">量子纠错编码调研计划</h3>
        <ol>
          <li class="plan-step">检索近三年表面码阈值论文</li>
          <li class="plan-step">对比超导与离子阱纠错开销</li>
        </ol>
        <button data-action="start">开始研究</button>
      </deep-research-plan>

      <message-actions>
        <button data-test-id="thumb-up" aria-pressed="true">有帮助</button>
        <button data-test-id="thumb-down" aria-pressed="false">没帮助</button>
        <button data-test-id="regenerate">重新生成</button>
        <button data-test-id="modify">调整回复</button>
        <button data-test-id="share">分享</button>
        <button data-test-id="listen">朗读</button>
      </message-actions>
    </model-response>
  </div>
</body>
</html>`;

    await page.setContent(fixtureHtml, { waitUntil: "domcontentloaded" });

    // Dynamically populate #dyn-frame via JS (no srcdoc) to test resolveInteractiveGenUiFrames!
    await page.evaluate(() => {
      const ifr = document.getElementById("dyn-frame");
      const doc = ifr.contentDocument;
      doc.open();
      doc.write(
        '<!DOCTYPE html><html><head><title>Dynamic ECharts</title></head><body><div id="chart"></div><script>const c = echarts.init(document.getElementById("chart"));</script></body></html>'
      );
      doc.close();
    });

    // Inject BROWSER_TURN_EXTRACTOR_SCRIPT and extract raw turns
    const rawTurns = await page.evaluate((scriptSrc) => {
      const extractor = eval(scriptSrc);
      return extractor.extractConversationDocument(document);
    }, getBrowserTurnExtractorScript());

    assert.equal(rawTurns.length, 2);
    assert.equal(rawTurns[0].role, "user");
    assert.equal(rawTurns[1].role, "model");

    // Resolve dynamic iframe via Playwright Frame API
    rawTurns[1].canvases = await resolveInteractiveGenUiFrames(page, rawTurns[1].canvases, { timeoutMs: 2000 });

    const registeredMedia = [];
    const normalized = normalizeConversationTurns(rawTurns, {
      userId: TEST_USER_ID,
      slotId: TEST_SLOT_ID,
      cid: "conv-m02-1",
      secretHex: TEST_SECRET_HEX,
      onMediaRegistered: (entry) => registeredMedia.push(entry),
    });

    const [userTurn, modelTurn] = normalized;

    // 1. User Turn & Historical Uploaded Image Thumbnails (fixing size:0 & lost thumbnail!)
    assert.equal(userTurn.turnIndex, 0);
    assert.equal(userTurn.role, "user");
    assert.equal(userTurn.markdown, "请分析这张图并给出推导公式与交互演示");
    assert.equal(userTurn.userAttachments.length, 2, "Avatar must be ignored; both uploaded images extracted");
    assert.equal(userTurn.userAttachments[0].kind, "image");
    assert.equal(userTurn.userAttachments[0].name, "diagram.png");
    assert.equal(userTurn.userAttachments[0].mimeType, "image/png");
    assert.equal(userTurn.userAttachments[0].size, Math.round(2.4 * 1024 * 1024));
    assert.ok(userTurn.userAttachments[0].streamUrl.startsWith("/api/gemini/media/"));
    const att0Token = extractTokenFromStreamUrl(userTurn.userAttachments[0].streamUrl);
    const att0Decoded = verifyMediaToken(att0Token, { secretHex: TEST_SECRET_HEX });
    assert.equal(att0Decoded.u, TEST_USER_ID);
    assert.equal(att0Decoded.s, TEST_SLOT_ID);
    assert.equal(att0Decoded.k, "image");
    assert.equal(att0Decoded.url, "https://lh3.googleusercontent.com/rd-gg/user-upload-thumb-1");

    // Second attachment has unknown size -> MUST be null (never fake 0!) and still have signed streamUrl
    assert.equal(userTurn.userAttachments[1].name, "no-size-photo.webp");
    assert.equal(userTurn.userAttachments[1].size, null);
    assert.ok(userTurn.userAttachments[1].streamUrl.startsWith("/api/gemini/media/"));

    // 2. Model Markdown: del/s, sup/sub, details, nested lists/quotes, KaTeX/MathJax, code-block protection, aligned tables
    const md = modelTurn.markdown;
    assert.ok(md.includes("~~旧版本~~"), "del must convert to ~~...~~");
    assert.ok(md.includes("~~过时值~~"), "s must convert to ~~...~~");
    assert.ok(md.includes("H<sub>2</sub>O"), "sub must be preserved");
    assert.ok(md.includes("x<sup>2</sup>[1]"), "semantic sup preserved & citation sup converted to [1]");
    assert.ok(md.includes("$\\alpha + \\beta = \\gamma$"), "KaTeX annotation inline TeX restored");
    assert.ok(md.includes("$E = mc^2$"), "data-math inline TeX restored");
    assert.ok(md.includes("$\\sqrt{2}$"), "MathJax v2 script inline TeX restored");
    assert.ok(md.includes("$$\n\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n$$"), "KaTeX display TeX restored");
    assert.ok(md.includes("$$\na^2 + b^2 = c^2\n$$"), "MathJax v3 display TeX restored");
    assert.ok(!md.includes("ALPHA_GARBAGE") && !md.includes("INT_GARBAGE") && !md.includes("MJX3_VISUAL_GARBAGE") && !md.includes("MJX_GARBAGE"), "Rendered math duplicate text must never leak");

    // Code protection: $HOME, $10, \(raw\), ~~untouched~~, <sup>ok</sup>, nested ``` intact
    assert.ok(md.includes("`` echo $HOME && price=$10 ~~keep~~ `tick` ``"), `Inline code must use double backticks & preserve chars: ${md}`);
    assert.ok(md.includes("````bash\n"), "Fenced code containing ``` must automatically upgrade to 4 backticks");
    assert.ok(md.includes('export PATH="$HOME/bin:$PATH"'));
    assert.ok(md.includes('echo "Cost is $10 and \\(raw\\) ~~untouched~~ <sup>ok</sup>"'));

    // Table column alignments & colspan & pipe escape
    assert.ok(md.includes("| 指标 | 公式 | 金额 | CSS居中 | 默认列 |"), `Table header missing in:\n${md}`);
    assert.ok(md.includes("| :--- | :---: | ---: | :---: | --- |"), `Table alignment row incorrect in:\n${md}`);
    assert.ok(md.includes("| `a \\| b` | $x^2$ | $10 | 中 | ~~旧~~ H<sub>2</sub>O |"));
    assert.ok(md.includes("| 合并两列 |  | $20 | 齐 | 正常 |"));

    // Details / summary, nested list & checkboxes, nested blockquote
    assert.ok(md.includes("<details>\n<summary>展开推导细节</summary>\n\n这里是折叠内容，含 `$VAR`。\n\n</details>"));
    assert.ok(md.includes("- [x] 已完成任务\n  1. 嵌套子项一\n  2. 嵌套子项二"));
    assert.ok(md.includes("- [ ] 待办任务"));
    assert.ok(md.includes("> 外层引用\n>\n> > 内层嵌套引用"));

    // Rich card / citation drawer text must NOT pollute prose markdown
    assert.ok(!md.includes("Neural Networks Explained"));
    assert.ok(!md.includes("量子纠错编码调研计划"));

    // 3. Thinking
    assert.equal(modelTurn.thinking.text, "先核对能量守恒公式，再构建表格与交互沙箱。");
    assert.equal(modelTurn.thinking.durationSec, 65);
    assert.equal(modelTurn.thinking.isThinking, false);

    // 4. Citations (deduplicated & malicious javascript: link stripped)
    assert.equal(modelTurn.citations.length, 2);
    assert.equal(modelTurn.citations[0].url, "https://docs.python.org/3/library/math.html");
    assert.equal(modelTurn.citations[0].domain, "docs.python.org");
    assert.equal(modelTurn.citations[0].snippet, "Mathematical functions in Python stdlib.");
    assert.equal(modelTurn.citations[1].url, "https://katex.org/docs/supported.html");

    // 5. Rich Cards (YouTube / Maps / Workspace / Web)
    assert.deepEqual(
      modelTurn.richCards.map((c) => c.type),
      ["youtube", "maps", "workspace", "web"]
    );
    assert.ok(modelTurn.richCards[0].thumbnailUrl.startsWith("/api/gemini/media/"), "YouTube i.ytimg.com thumbnail signed via M01");
    assert.equal(modelTurn.richCards[0].meta.duration, "14:20");
    assert.ok(modelTurn.richCards[1].thumbnailUrl.startsWith("/api/gemini/media/"), "Maps googleusercontent thumbnail signed via M01");
    assert.equal(modelTurn.richCards[1].meta.rating, "4.8");
    assert.equal(modelTurn.richCards[2].meta.app, "Google Docs");
    assert.equal(modelTurn.richCards[3].thumbnailUrl, "", "Non-Google thumbnail must NEVER be signed or leaked");

    // 6. Unified Media (Image / Video / Audio) — SSRF 127.0.0.1 image strictly dropped!
    assert.equal(modelTurn.media.length, 3);
    const [imgMed, vidMed, audMed] = modelTurn.media;
    assert.equal(imgMed.kind, "image");
    assert.equal(imgMed.aspectRatio, "16:9");
    assert.equal(imgMed.prompt, "A neon cybernetic cat");
    assert.equal(verifyMediaToken(extractTokenFromStreamUrl(imgMed.streamUrl), { secretHex: TEST_SECRET_HEX }).url, "https://lh3.googleusercontent.com/gg-dl/generated-cat-1");

    assert.equal(vidMed.kind, "video");
    assert.equal(vidMed.aspectRatio, "16:9");
    assert.equal(vidMed.durationSec, 12.5);
    assert.equal(vidMed.mimeType, "video/mp4");
    assert.ok(vidMed.posterUrl.startsWith("/api/gemini/media/"));
    assert.equal(verifyMediaToken(extractTokenFromStreamUrl(vidMed.streamUrl), { secretHex: TEST_SECRET_HEX }).k, "video");
    assert.equal(verifyMediaToken(extractTokenFromStreamUrl(vidMed.posterUrl), { secretHex: TEST_SECRET_HEX }).url, "https://lh3.googleusercontent.com/gg-dl/video-poster-1");

    assert.equal(audMed.kind, "audio");
    assert.equal(audMed.durationSec, 95);
    assert.equal(audMed.mimeType, "audio/mpeg");
    assert.equal(verifyMediaToken(extractTokenFromStreamUrl(audMed.streamUrl), { secretHex: TEST_SECRET_HEX }).k, "audio");

    // 7. Interactive GenUI, Static SVG, Dynamic ECharts Frame, and Collapsed Canvas Chip
    assert.equal(modelTurn.canvases.length, 4);
    const [genUiCanvas, svgCanvas, dynChartCanvas, chipCanvas] = modelTurn.canvases;

    assert.equal(genUiCanvas.canvasId, "genui-solar-1");
    assert.equal(genUiCanvas.kind, "html");
    assert.equal(genUiCanvas.isInteractive, true);
    assert.ok(genUiCanvas.content.includes("<script>document.getElementById('run')"), "Interactive <script> MUST be preserved");
    assert.ok(!genUiCanvas.content.includes("genui-host-injected-css"), "Host-injected CSS must be stripped");
    assert.ok(!genUiCanvas.content.includes("data-genui-host-bridge"), "Host bridge script must be stripped");

    assert.equal(svgCanvas.canvasId, "svg-box-1");
    assert.equal(svgCanvas.kind, "svg");
    assert.equal(svgCanvas.isInteractive, false);
    assert.ok(svgCanvas.content.startsWith("<svg") && svgCanvas.content.includes(".box{fill:#4285f4}"));

    assert.equal(dynChartCanvas.canvasId, "genui-dynamic-1");
    assert.equal(dynChartCanvas.kind, "chart");
    assert.equal(dynChartCanvas.isInteractive, true);
    assert.ok(dynChartCanvas.content.includes("echarts.init"));

    assert.equal(chipCanvas.canvasId, "chip-spec-1");
    assert.equal(chipCanvas.kind, "chip");
    assert.equal(chipCanvas.openable, true);

    // 8. Drafts, Feedback, Deep Research Plan, Turn Actions, and Media Registry Callback
    assert.deepEqual(modelTurn.drafts, { activeIndex: 1, totalCount: 3, canSwitch: true });
    assert.equal(modelTurn.feedbackState, "up");
    assert.deepEqual(modelTurn.deepResearchPlan, {
      status: "pending_approval",
      title: "量子纠错编码调研计划",
      steps: ["检索近三年表面码阈值论文", "对比超导与离子阱纠错开销"],
      sourcesCount: 42,
      turnIndex: 1,
    });
    assert.deepEqual(modelTurn.turnActions, {
      canEdit: false,
      canRedo: true,
      canModify: true,
      canShare: true,
      canListen: true,
    });
    assert.ok(registeredMedia.length >= 5, "onMediaRegistered must report upstream URLs for M03 token refresh");
  });

  it("strikethrough whitespace moves outside ~~ (del/s/strike/line-through span)", async () => {
    await page.setContent(`<!DOCTYPE html><html><body>
      <div class="conversation-container">
        <user-query><div class="query-text">strike test</div></user-query>
        <model-response>
          <div class="markdown"><p>before <del> text </del> mid <s> gone </s> and <strike> out </strike> plus <span style="text-decoration: line-through"> styled </span> after</p></div>
        </model-response>
      </div>
    </body></html>`, { waitUntil: "domcontentloaded" });
    const rawTurns = await page.evaluate((scriptSrc) => {
      const extractor = eval(scriptSrc);
      return extractor.extractConversationDocument(document);
    }, getBrowserTurnExtractorScript());
    const model = rawTurns.find((t) => t.role === "model");
    assert.ok(model, JSON.stringify(rawTurns));
    assert.match(model.markdown, / ~~text~~ /, model.markdown);
    assert.match(model.markdown, / ~~gone~~ /, model.markdown);
    assert.match(model.markdown, / ~~out~~ /, model.markdown);
    assert.match(model.markdown, / ~~styled~~ /, model.markdown);
  });

  it("supports SlotRuntimeContext 2-arg signMediaToken(userId, meta) contract seamlessly", () => {
    const calls = [];
    const mockRuntime = {
      slotId: TEST_SLOT_ID,
      signMediaToken(userId, meta) {
        calls.push({ userId, meta });
        return signMediaToken({
          userId,
          slotId: meta.slotId || TEST_SLOT_ID,
          url: meta.url,
          kind: meta.kind,
          filename: meta.filename,
          mimeType: meta.mimeType,
          secretHex: TEST_SECRET_HEX,
        });
      },
    };

    const dto = normalizeExtractedTurn(
      {
        role: "model",
        markdown: "Hello",
        media: [
          {
            kind: "image",
            upstreamUrl: "https://lh3.googleusercontent.com/gg-dl/runtime-signed-1",
            width: 512,
            height: 512,
          },
        ],
      },
      { userId: TEST_USER_ID, runtime: mockRuntime }
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].userId, TEST_USER_ID);
    assert.equal(dto.media[0].aspectRatio, "1:1");
    assert.ok(dto.media[0].streamUrl.startsWith("/api/gemini/media/"));
  });

  it("prevents <model-thoughts> .markdown hijacking, deduplicates nested user attachments & background-image thumbnails, extracts bare data-math & code-block without <code>, and isolates multi-turn dynamic GenUI iframes without key collision", async () => {
    const multiTurnHtml = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body>
  <div class="conversation-container">
    <user-query>
      <div class="file-preview" data-file-name="nested-shot.png" data-file-size="1.5 MB" data-mime-type="image/png">
        <div class="uploaded-image" data-file-name="nested-shot.png">
          <img data-original-src="https://lh3.googleusercontent.com/rd-gg/nested-thumb-1" src="blob:https://gemini.google.com/tmp1" alt="nested-shot.png">
        </div>
      </div>
      <div class="attachment-card" data-file-name="bg-card.jpg" data-mime-type="image/jpeg">
        <div class="thumb" style="background-image: url('https://lh3.googleusercontent.com/rd-gg/bg-thumb-2');"></div>
      </div>
      <div class="query-text"><div class="query-text-line">第一轮提问</div></div>
    </user-query>

    <model-response>
      <model-thoughts data-thinking-duration="5s">
        <div class="thoughts-header">已思考 5 秒</div>
        <div class="markdown">THINKING_INNER_MARKDOWN_MUST_NOT_HIJACK_BODY</div>
      </model-thoughts>
      <message-content>
        <p>第一轮真实正文，含裸公式 <span data-math="e^{i\\pi} + 1 = 0">RENDERED_EULER</span>。</p>
        <div data-math="\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}">RENDERED_SUM</div>
        <code-block data-language="python">
          <div class="code-block-decoration"><span>python</span></div>
          <pre>msg = "$HOME &amp;&amp; $10"</pre>
        </code-block>
        <genui-sandbox data-canvas-id="dyn-turn-1" data-title="Turn 1 Widget">
          <iframe id="dyn-t1"></iframe>
        </genui-sandbox>
      </message-content>
    </model-response>
  </div>

  <div class="conversation-container">
    <user-query>
      <div class="query-text"><div class="query-text-line">第二轮提问</div></div>
    </user-query>

    <model-response>
      <message-content>
        <p>第二轮真实正文</p>
        <generated-image data-prompt="Aspect ratio fallback" data-aspect-ratio="4:3">
          <img data-original-src="https://lh3.googleusercontent.com/gg-dl/ratio-img-2" src="blob:https://gemini.google.com/broken-blob" alt="Long broken alt text that would inflate Chromium broken image box width">
        </generated-image>
        <genui-sandbox data-canvas-id="dyn-turn-2" data-title="Turn 2 Widget">
          <iframe id="dyn-t2"></iframe>
        </genui-sandbox>
      </message-content>
    </model-response>
  </div>
</body>
</html>`;

    await page.setContent(multiTurnHtml, { waitUntil: "domcontentloaded" });
    await page.evaluate(() => {
      const f1 = document.getElementById("dyn-t1");
      f1.contentDocument.open();
      f1.contentDocument.write(
        '<!DOCTYPE html><html><head><title>Widget One</title></head><body><button id="w1">One</button><script>window.__TURN_ONE_WIDGET = true;</script></body></html>'
      );
      f1.contentDocument.close();

      const f2 = document.getElementById("dyn-t2");
      f2.contentDocument.open();
      f2.contentDocument.write(
        '<!DOCTYPE html><html><head><title>Widget Two</title></head><body><button id="w2">Two</button><script>window.__TURN_TWO_WIDGET = true;</script></body></html>'
      );
      f2.contentDocument.close();
    });

    const rawTurns = await page.evaluate((scriptSrc) => {
      const extractor = eval(scriptSrc);
      return extractor.extractConversationDocument(document);
    }, getBrowserTurnExtractorScript());

    assert.equal(rawTurns.length, 4);

    // Ensure distinct DOM frame keys were stamped across turns
    const [k1, k2] = await page.evaluate(() => [
      document.getElementById("dyn-t1").getAttribute("data-gem-genui-key"),
      document.getElementById("dyn-t2").getAttribute("data-gem-genui-key"),
    ]);
    assert.ok(k1 && k2 && k1 !== k2, `Expected distinct multi-turn iframe keys, got ${k1} vs ${k2}`);

    rawTurns[1].canvases = await resolveInteractiveGenUiFrames(page, rawTurns[1].canvases, { timeoutMs: 2000 });
    rawTurns[3].canvases = await resolveInteractiveGenUiFrames(page, rawTurns[3].canvases, { timeoutMs: 2000 });

    const turns = normalizeConversationTurns(rawTurns, {
      userId: TEST_USER_ID,
      slotId: TEST_SLOT_ID,
      cid: "conv-m02-regression",
      secretHex: TEST_SECRET_HEX,
    });

    // Nested user attachment deduplicated & background-image thumbnail signed via M01
    assert.equal(turns[0].userAttachments.length, 2, "Nested attachment container must not duplicate items");
    assert.equal(turns[0].userAttachments[0].name, "nested-shot.png");
    assert.equal(turns[0].userAttachments[0].size, Math.round(1.5 * 1024 * 1024));
    assert.equal(turns[0].userAttachments[1].name, "bg-card.jpg");
    assert.equal(turns[0].userAttachments[1].size, null, "Unknown attachment size must remain null");
    assert.ok(turns[0].userAttachments[1].streamUrl.startsWith("/api/gemini/media/"));
    assert.equal(
      verifyMediaToken(extractTokenFromStreamUrl(turns[0].userAttachments[1].streamUrl), { secretHex: TEST_SECRET_HEX }).url,
      "https://lh3.googleusercontent.com/rd-gg/bg-thumb-2"
    );

    // Turn 1 model markdown must come from <message-content>, NOT <model-thoughts> .markdown
    const md1 = turns[1].markdown;
    assert.ok(md1.includes("第一轮真实正文"), `Expected main body text in:\n${md1}`);
    assert.ok(!md1.includes("THINKING_INNER_MARKDOWN_MUST_NOT_HIJACK_BODY"), "Thinking markdown must not hijack response body");
    assert.equal(turns[1].thinking.text, "THINKING_INNER_MARKDOWN_MUST_NOT_HIJACK_BODY");
    assert.equal(turns[1].thinking.durationSec, 5);
    assert.ok(md1.includes("$e^{i\\pi} + 1 = 0$"), `Bare inline data-math missing in:\n${md1}`);
    assert.ok(md1.includes("$$\n\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}\n$$"), `Bare block data-math missing in:\n${md1}`);
    assert.ok(!md1.includes("RENDERED_EULER") && !md1.includes("RENDERED_SUM"));
    assert.ok(md1.includes('```python\nmsg = "$HOME && $10"\n```'), `Code-block without <code> must strip header chrome:\n${md1}`);

    // Multi-turn dynamic GenUI iframes must resolve independently without cross-turn collision
    assert.equal(turns[1].canvases.length, 1);
    assert.ok(turns[1].canvases[0].content.includes("__TURN_ONE_WIDGET"));
    assert.ok(!turns[1].canvases[0].content.includes("__TURN_TWO_WIDGET"));

    assert.equal(turns[3].canvases.length, 1);
    assert.ok(turns[3].canvases[0].content.includes("__TURN_TWO_WIDGET"));
    assert.ok(!turns[3].canvases[0].content.includes("__TURN_ONE_WIDGET"));

    // Broken image with explicit data-aspect-ratio must NOT be polluted by Chromium broken box width
    assert.equal(turns[3].media.length, 1);
    assert.equal(turns[3].media[0].aspectRatio, "4:3");
  });

  it("extracts universal interactive permission cards (Google Drive No thanks/Connect), waiting_for_input goal status, and active page dialogs", async () => {
    const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body>
  <div class="conversation-container">
    <user-query>
      <div class="query-text"><div class="query-text-line">然后把他整理为doc文档总结一下</div></div>
    </user-query>
    <model-response>
      <message-content>
        <p>Sure. First, I'll need your permission to turn on the Google Drive app.</p>
      </message-content>
      <action-card class="workspace-opt-in-card">
        <div class="card-header">
          <img src="https://www.gstatic.com/images/branding/product/1x/drive_2020q4_48dp.png" alt="Google Drive">
          <h3>Google Drive</h3>
        </div>
        <p>Get personalized help and insights, and ask for info from your Gmail, Docs, Drive, and other Workspace apps. <a href="https://support.google.com/gemini">Learn more</a></p>
        <div class="card-actions">
          <button type="button">No thanks</button>
          <button type="button" class="mdc-button--unelevated">Connect</button>
        </div>
      </action-card>
      <div class="goal-status-indicator">
        <mat-icon data-mat-icon-name="pause_circle">pause_circle</mat-icon>
        <span>Waiting for your input</span>
      </div>
    </model-response>
  </div>
  <div role="dialog" aria-modal="true" style="position:fixed;left:100px;top:100px;width:360px;height:220px;">
    <h2>Authorize external action</h2>
    <p>Confirm sending summary to Docs.</p>
    <input type="text" placeholder="Document name" value="News Summary">
    <button type="button">Cancel</button>
    <button type="button" class="mdc-button--raised">Allow</button>
  </div>
</body>
</html>`;

    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const rawTurns = await page.evaluate((scriptSrc) => {
      const extractor = eval(scriptSrc);
      return extractor.extractConversationDocument(document);
    }, getBrowserTurnExtractorScript());

    const turns = normalizeConversationTurns(rawTurns, {
      userId: TEST_USER_ID,
      slotId: TEST_SLOT_ID,
      cid: "conv-interactive-cards",
      secretHex: TEST_SECRET_HEX,
    });

    assert.equal(turns.length, 2);
    const modelTurn = turns[1];
    assert.ok(modelTurn.markdown.includes("Google Drive app"), "Prose before permission card must remain intact");
    assert.equal(modelTurn.goalStatus?.status, "waiting", "pause_circle + Waiting for your input must map to waiting, not complete");
    assert.equal(modelTurn.waitingForUser?.active, true);
    assert.ok(Array.isArray(modelTurn.interactiveCards) && modelTurn.interactiveCards.length >= 2, `Expected turn card + page dialog, got ${JSON.stringify(modelTurn.interactiveCards)}`);

    const driveCard = modelTurn.interactiveCards.find((c) => c.kind === "permission");
    assert.ok(driveCard, "Google Drive interactive card must be extracted");
    assert.equal(driveCard.title, "Google Drive");
    assert.deepEqual(
      driveCard.actions.map((b) => b.label),
      ["No thanks", "Connect"]
    );
    assert.equal(driveCard.links?.[0]?.url, "https://support.google.com/gemini");

    const pageDialog = modelTurn.interactiveCards.find((c) => c.kind === "dialog");
    assert.ok(pageDialog, "Visible active [role=dialog] must be captured for passthrough");
    assert.equal(pageDialog.title, "Authorize external action");
    assert.equal(pageDialog.inputs?.length, 1);
    assert.deepEqual(
      pageDialog.actions.map((b) => b.label),
      ["Cancel", "Allow"]
    );
  });

  it("ignores empty zero-height <spark-waiting-for-user-banner> placeholders during active thinking while still extracting genuinely visible waiting banners", async () => {
    const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><style>
  spark-waiting-for-user-banner { display: block; width: 313px; }
</style></head>
<body>
  <div class="conversation-container">
    <user-query><div class="query-text"><div class="query-text-line">帮我打开哔哩哔哩查看热门视频</div></div></user-query>
    <model-response>
      <spark-thinking-steps>
        <div class="header">Thinking it through...</div>
        <div class="steps-list"><div class="step-row"><span class="step-text">正在通过浏览器打开哔哩哔哩</span></div></div>
      </spark-thinking-steps>
      <spark-waiting-for-user-banner><!----></spark-waiting-for-user-banner>
      <remy-goal-status-footer style="display:block;width:313px;height:0px;overflow:hidden;"><span>Waiting for your input</span></remy-goal-status-footer>
      <message-content></message-content>
    </model-response>
  </div>
  <div class="conversation-container">
    <user-query><div class="query-text"><div class="query-text-line">继续下一步</div></div></user-query>
    <model-response>
      <spark-waiting-for-user-banner style="height:32px;line-height:32px;">Waiting for your input</spark-waiting-for-user-banner>
      <message-content><p>请确认是否继续</p></message-content>
    </model-response>
  </div>
</body>
</html>`;

    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const rawTurns = await page.evaluate((scriptSrc) => {
      const extractor = eval(scriptSrc);
      return extractor.extractConversationDocument(document);
    }, getBrowserTurnExtractorScript());

    const turns = normalizeConversationTurns(rawTurns, {
      userId: TEST_USER_ID,
      slotId: TEST_SLOT_ID,
      cid: "conv-empty-waiting-banner",
      secretHex: TEST_SECRET_HEX,
    });

    assert.equal(turns.length, 4);
    assert.equal(turns[1].waitingForUser, null, "空 0 高度 <spark-waiting-for-user-banner> 绝不可误报 Waiting for your input");
    assert.equal(turns[1].goalStatus, null, "0 高度隐藏 remy-goal-status-footer 绝不可误报 Waiting for your input");
    assert.equal(turns[3].waitingForUser?.active, true, "真实可见且非空的等待横幅必须正常提取");
    assert.equal(turns[3].goalStatus?.status, "waiting");
  });

  it("extracts bottom-docked <remy-elicitation-card> (single-select + multi-step 1/3 hydration), <remy-scheduled-task-chip>, <follow-up>, <base-video> YouTube cards, <gmail-v2>, <agentic-plan-card>, <remy-output-artifact-card>, and <generated-file-senna-preview>", async () => {
    const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body>
  <div class="conversation-container">
    <user-query><div class="query-text"><div class="query-text-line">规划日本自由行并展示所有 Task 卡片</div></div></user-query>
    <model-response>
      <message-content>
        <p>以下是综合测试结果。</p>
        <base-carousel class="has-video-cards">
          <base-video>
            <div class="base-video-card" role="button" aria-label="Play video: 金门大桥深度解说, 17:35">
              <div class="base-video-thumbnail" style="background-image: url('https://i.ytimg.com/vi/VYZjasmn3og/maxresdefault.jpg');"></div>
              <div class="base-video-timestamp-badge">17:35</div>
              <div class="base-video-title" title="金门大桥深度解说">金门大桥深度解说</div>
              <div class="base-video-subtitle">
                <span class="base-video-platform-name">YouTube</span>
                <span class="base-video-creator-name">户外天堂</span>
              </div>
            </div>
          </base-video>
        </base-carousel>
        <remy-output-artifact-card href="https://docs.google.com/document/d/abc123">
          <div class="artifact-title">调研报告文档</div>
          <div class="artifact-subtitle">Google Docs</div>
        </remy-output-artifact-card>
        <generated-file>
          <generated-file-senna-preview>
            <div class="senna-preview-container">
              <div class="title" title="weather.csv">weather</div>
              <img class="file-icon" src="https://drive-thirdparty.googleusercontent.com/32/type/text/csv">
              <table>
                <tr><th></th><th>A</th><th>B</th></tr>
                <tr><td>1</td><td>城市</td><td>平均气温(°C)</td></tr>
                <tr><td>2</td><td>北京</td><td>3.2</td></tr>
                <tr><td>3</td><td>上海</td><td>11.8</td></tr>
              </table>
            </div>
          </generated-file-senna-preview>
        </generated-file>
        <remy-scheduled-task-chip>
          <button type="button" data-test-id="remy-scheduled-task-chip">
            <span data-test-id="header-title">总结全球AI行业头条新闻</span>
            <span data-test-id="frequency-badge">每天</span>
          </button>
        </remy-scheduled-task-chip>
        <follow-up>
          <div class="follow-up-text">要不要再补充几道进阶题？</div>
          <div class="follow-up-button-container">
            <button type="button" class="follow-up-button">Yes</button>
          </div>
        </follow-up>
        <action-card>
          <gmail-v2>
            <img src="https://www.gstatic.com/images/branding/productlogos/gmail_2026/v2/web/192px.svg">
            <mat-chip-row>test@example.com</mat-chip-row>
            <input aria-label="To recipients" value="">
            <button type="button">Cc</button>
            <button type="button">Bcc</button>
            <input aria-label="Email subject" placeholder="Subject" value="本周工作进展">
            <textarea aria-label="Email message" placeholder="Message">您好，本周顺利推进。</textarea>
            <gmail-v2-export-block style="display:none;">HIDDEN_EXPORT_SHOULD_NOT_LEAK</gmail-v2-export-block>
            <button type="button">Send via Gmail</button>
          </gmail-v2>
        </action-card>
        <agentic-plan-card>
          <div class="plan-card-title">多步骤执行计划</div>
          <div data-test-id="plan-step"><div class="plan-step-title">检索资料</div></div>
          <div data-test-id="plan-step"><div class="plan-step-title">生成报告</div></div>
          <button type="button" data-test-id="confirm-button">Confirm</button>
        </agentic-plan-card>
      </message-content>
      <remy-goal-status-footer><span>Complete</span></remy-goal-status-footer>
    </model-response>
  </div>

  <input-container>
    <div class="input-area-container">
      <fieldset class="input-area-fieldset">
        <remy-elicitation-card id="test-elicit">
          <div class="qa-card" role="region">
            <div class="card-header">
              <div class="card-title" id="elicitation-card-question">您的预算范围是？</div>
              <div class="card-actions">
                <button type="button" aria-label="Previous" id="elicit-prev" disabled>Prev</button>
                <span class="pagination-text" id="elicit-pag">1/3</span>
                <button type="button" aria-label="Next" id="elicit-next">Next</button>
                <button type="button" aria-label="Close" id="elicit-close">X</button>
              </div>
            </div>
            <div class="card-options" role="listbox" id="elicit-opts">
              <div class="option-row single-select" role="option" aria-selected="false"><div class="option-prefix">1</div><span class="option-text">经济型</span></div>
              <div class="option-row single-select" role="option" aria-selected="false"><div class="option-prefix">2</div><span class="option-text">舒适型</span></div>
            </div>
            <div class="card-footer">
              <div class="elicitation-input-footer">
                <textarea class="elicitation-custom-input" placeholder="Add something else"></textarea>
                <div class="footer-actions"><button type="button" id="elicit-footer-btn">Skip</button></div>
              </div>
            </div>
          </div>
        </remy-elicitation-card>
      </fieldset>
    </div>
  </input-container>

  <script>
    const STEPS = [
      { title: "您的预算范围是？", multi: false, opts: ["经济型", "舒适型"], btn: "Skip", ph: "Add something else" },
      { title: "您感兴趣哪些旅行主题？", multi: true, opts: ["美食", "动漫", "温泉"], btn: "Skip", ph: "Add something else" },
      { title: "请填写出发城市和人数", multi: false, opts: [], btn: "Submit", ph: "Your answer" }
    ];
    let cur = 0;
    function renderStep() {
      const s = STEPS[cur];
      document.getElementById("elicitation-card-question").textContent = s.title;
      document.getElementById("elicit-pag").textContent = (cur + 1) + "/" + STEPS.length;
      document.getElementById("elicit-prev").disabled = cur <= 0;
      document.getElementById("elicit-next").disabled = cur >= STEPS.length - 1;
      document.getElementById("elicit-footer-btn").textContent = s.btn;
      const ta = document.querySelector(".elicitation-custom-input");
      ta.setAttribute("placeholder", s.ph);
      const opts = document.getElementById("elicit-opts");
      opts.innerHTML = s.opts.map((label, idx) => s.multi
        ? '<div class="option-row" role="option" aria-selected="false"><span class="multi-checkbox-wrapper"><span class="multi-checkbox"></span></span><span class="option-text">' + label + '</span></div>'
        : '<div class="option-row single-select" role="option" aria-selected="false"><div class="option-prefix">' + (idx + 1) + '</div><span class="option-text">' + label + '</span></div>'
      ).join("");
    }
    document.getElementById("elicit-next").addEventListener("click", () => { if (cur < STEPS.length - 1) { cur++; renderStep(); } });
    document.getElementById("elicit-prev").addEventListener("click", () => { if (cur > 0) { cur--; renderStep(); } });
  </script>
</body>
</html>`;

    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const hydrated = await hydrateMultiStepElicitationCard(page, { stepWaitMs: 15 });
    assert.equal(hydrated, true, "Multi-step <remy-elicitation-card> must hydrate all 3 steps");

    const rawTurns = await page.evaluate((scriptSrc) => {
      const extractor = eval(scriptSrc);
      return extractor.extractConversationDocument(document);
    }, getBrowserTurnExtractorScript());

    const turns = normalizeConversationTurns(rawTurns, {
      userId: TEST_USER_ID,
      slotId: TEST_SLOT_ID,
      cid: "conv-task-widgets-all",
      secretHex: TEST_SECRET_HEX,
    });

    assert.equal(turns.length, 2);
    const modelTurn = turns[1];

    // 1. Multi-step <remy-elicitation-card>
    const elicit = modelTurn.interactiveCards.find((c) => c.kind === "elicitation");
    assert.ok(elicit, "<remy-elicitation-card> inside <input-container> must be extracted");
    assert.equal(elicit.dismissible, true);
    assert.equal(elicit.nonBlocking, false);
    assert.equal(elicit.elicitation?.totalSteps, 3);
    assert.equal(elicit.elicitation?.questions.length, 3);
    assert.equal(elicit.elicitation.questions[0].mode, "single");
    assert.deepEqual(elicit.elicitation.questions[0].options.map((o) => o.label), ["经济型", "舒适型"]);
    assert.equal(elicit.elicitation.questions[1].mode, "multi");
    assert.deepEqual(elicit.elicitation.questions[1].options.map((o) => o.label), ["美食", "动漫", "温泉"]);
    assert.equal(elicit.elicitation.questions[2].mode, "text");
    assert.equal(elicit.elicitation.questions[2].options.length, 0);

    // 2. <remy-scheduled-task-chip>
    const sched = modelTurn.interactiveCards.find((c) => c.kind === "scheduled_task");
    assert.ok(sched, "<remy-scheduled-task-chip> must be extracted cleanly as scheduled_task");
    assert.equal(sched.title, "总结全球AI行业头条新闻");
    assert.equal(sched.body, "每天");
    assert.equal(sched.nonBlocking, true);
    assert.equal(sched.status, "resolved");

    // 3. <follow-up>
    const fu = modelTurn.interactiveCards.find((c) => c.kind === "follow_up");
    assert.ok(fu, "<follow-up> must be extracted as nonBlocking follow_up");
    assert.equal(fu.nonBlocking, true);
    assert.equal(fu.title, "要不要再补充几道进阶题？");
    assert.deepEqual(fu.actions.map((a) => a.label), ["Yes"]);

    // 4. <gmail-v2>
    const gmail = modelTurn.interactiveCards.find((c) => c.sourceTag === "gmail-v2");
    assert.ok(gmail, "<gmail-v2> draft must be extracted cleanly");
    assert.equal(gmail.title, "Gmail draft");
    assert.ok(!gmail.body.includes("HIDDEN_EXPORT_SHOULD_NOT_LEAK"));
    assert.ok(gmail.body.includes("test@example.com"));
    assert.deepEqual(gmail.actions.map((a) => a.label), ["Send via Gmail"]);
    assert.equal(gmail.inputs[0].value, "test@example.com");

    // 5. <base-video> YouTube card & <remy-output-artifact-card>
    const ytCard = modelTurn.richCards.find((rc) => rc.type === "youtube");
    assert.ok(ytCard, "<base-video> inside <base-carousel> must be extracted as YouTube richCard");
    assert.equal(ytCard.url, "https://www.youtube.com/watch?v=VYZjasmn3og");
    assert.equal(ytCard.title, "金门大桥深度解说");
    assert.equal(ytCard.meta.duration, "17:35");
    assert.equal(ytCard.meta.channel, "户外天堂");
    assert.ok(ytCard.thumbnailUrl.startsWith("/api/gemini/media/"), "YouTube thumbnail must be signed via media proxy");

    const artCard = modelTurn.richCards.find((rc) => rc.type === "workspace");
    assert.ok(artCard, "<remy-output-artifact-card> must be extracted as richCard");
    assert.equal(artCard.title, "调研报告文档");

    // 6. <remy-output-artifact-card> (Google Docs -> docx export) & <generated-file-senna-preview> (weather.csv)
    assert.equal(modelTurn.generatedFiles.length, 2);
    const docArtifact = modelTurn.generatedFiles.find((f) => f.filename === "调研报告文档.docx");
    assert.ok(docArtifact, "Google Docs <remy-output-artifact-card> must extract as downloadable .docx artifact");
    assert.equal(docArtifact.source, "artifact");
    assert.ok(docArtifact.streamUrl.startsWith("/api/gemini/media/"), "Google Docs artifact must sign normalized export URL");
    const weatherCsv = modelTurn.generatedFiles.find((f) => f.filename === "weather.csv");
    assert.ok(weatherCsv, "weather.csv <generated-file-senna-preview> must be extracted");
    assert.deepEqual(weatherCsv.previewTable, {
      headers: ["城市", "平均气温(°C)"],
      rows: [["北京", "3.2"], ["上海", "11.8"]],
    });

    // 7. <agentic-plan-card>
    assert.deepEqual(modelTurn.deepResearchPlan, {
      status: "pending_approval",
      title: "多步骤执行计划",
      steps: ["检索资料", "生成报告"],
      sourcesCount: 0,
      turnIndex: 1,
    });
  });

  it("extracts Neon Luminous <thinking-overlay> live reasoning headlines without leaking into markdown and clears cleanly on completion", async () => {
    const html = `<!doctype html>
<html>
<head><style>
  thinking-overlay { display: inline-flex; align-items: center; gap: 8px; }
  thinking-dots-animation { display: inline-block; width: 18px; height: 18px; }
  .hidden-overlay { display: none; }
</style></head>
<body>
  <user-query><div class="query-text">我要部署Qwen4-35b-a3b，帮我算token速率</div></user-query>
  <model-response id="neon-turn">
    <response-container>
      <div class="response-container-content has-thoughts">
        <div class="response-content">
          <thinking-overlay id="neon-overlay" class="enable-luminous-fast-follows ng-star-inserted">
            <thinking-dots-animation class="ng-star-inserted">
              <div lottie-animation="" class="thinking-dots-animation"><svg width="16" height="16"></svg></div>
            </thinking-dots-animation>
            <span id="overlay-status" class="ng-star-inserted">Evaluating hardware inference performance for large language models</span>
          </thinking-overlay>
        </div>
      </div>
    </response-container>
  </model-response>
</body>
</html>`;

    await page.setContent(html, { waitUntil: "domcontentloaded" });

    const extractLastModel = async () => {
      const rawTurns = await page.evaluate((scriptSrc) => {
        const extractor = eval(scriptSrc);
        return extractor.extractConversationDocument(document);
      }, getBrowserTurnExtractorScript());
      const turns = normalizeConversationTurns(rawTurns, {
        userId: TEST_USER_ID,
        slotId: TEST_SLOT_ID,
        cid: "conv-neon-overlay",
        secretHex: TEST_SECRET_HEX,
      });
      return turns.find((t) => t.role === "model");
    };

    // Phase 1: Active Neon thinking headline
    const phase1 = await extractLastModel();
    assert.ok(phase1, "Model turn must be extracted during Neon thinking-overlay");
    assert.equal(phase1.thinking.isThinking, true, "Active <thinking-overlay> must set isThinking=true");
    assert.equal(
      phase1.thinking.title,
      "Evaluating hardware inference performance for large language models",
      "Must extract live <thinking-overlay> headline into thinking.title"
    );
    assert.equal(phase1.markdown, "", "<thinking-overlay> headline must NEVER leak into markdown");

    // Phase 2: Live web-search status transition inside <thinking-overlay>
    await page.evaluate(() => {
      document.getElementById("overlay-status").textContent = "正在搜索网络";
    });
    const phase2 = await extractLastModel();
    assert.equal(phase2.thinking.isThinking, true);
    assert.equal(phase2.thinking.title, "正在搜索网络");
    assert.equal(phase2.markdown, "");

    // Phase 3: Empty placeholder <thinking-overlay><!----></thinking-overlay> must NOT trigger false positive
    await page.evaluate(() => {
      const ov = document.getElementById("neon-overlay");
      ov.innerHTML = "<!---->";
    });
    const phase3 = await extractLastModel();
    assert.equal(phase3.thinking.isThinking, false, "Empty <thinking-overlay> placeholder must not set isThinking=true");
    assert.equal(phase3.thinking.title, "");

    // Phase 4: Overlay removed and final <message-content> arrives
    await page.evaluate(() => {
      const rc = document.querySelector("#neon-turn .response-content");
      rc.innerHTML = '<message-content class="markdown"><p>RTX 3070 Laptop 约 25-35 tok/s，L4 约 40-55 tok/s。</p></message-content>';
    });
    const phase4 = await extractLastModel();
    assert.equal(phase4.thinking.isThinking, false);
    assert.equal(phase4.thinking.title, "");
    assert.ok(phase4.markdown.includes("RTX 3070 Laptop"), "Final markdown must extract cleanly after overlay disappears");
  });

  it("does NOT falsely set waitingForUser when a Complete turn only contains nonBlocking <remy-scheduled-task-chip> and <follow-up>", () => {
    const turn = normalizeExtractedTurn(
      {
        role: "model",
        markdown: "已为您创建定时任务。",
        goalStatus: { status: "complete", label: "Complete" },
        interactiveCards: [
          { sourceTag: "remy-scheduled-task-chip", kind: "scheduled_task", status: "resolved", nonBlocking: true, title: "每日AI简报", body: "每天", actions: [] },
          { sourceTag: "follow-up", kind: "follow_up", status: "pending", nonBlocking: true, title: "是否继续补充？", actions: [{ index: 0, label: "Yes", variant: "primary", role: "option" }] },
        ],
      },
      { userId: TEST_USER_ID, slotId: TEST_SLOT_ID, cid: "conv-nonblocking-only", secretHex: TEST_SECRET_HEX }
    );
    assert.equal(turn.waitingForUser, null, "nonBlocking scheduled_task & follow_up must NEVER set waitingForUser");
    assert.equal(turn.goalStatus?.status, "complete");
  });

  it("extracts 2026 Luminous <elicitations> prompt suggestions as nonBlocking follow_up and never hijacks <source-inline-chip> citation buttons inside <p>", async () => {
    const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body>
  <div class="conversation-container">
    <user-query>
      <div class="query-text"><div class="query-text-line">网上找个协同编辑表格App</div></div>
    </user-query>
    <model-response>
      <message-content>
        <div class="markdown markdown-main-panel">
          <p>将以下内容保存为项目根目录下的 <code>.ide/Dockerfile</code> 即可启动：<sources-carousel-inline><source-inline-chip><div class="source-inline-chip-container luminous-sources"><button class="button multiple-button" aria-label="View source details for citation from CNB Docs. Press Enter to open sources dialog.">CNB Docs</button></div></source-inline-chip></sources-carousel-inline></p>
          <div class="horizontal-scroll-wrapper">
            <table>
              <thead><tr><th>中间件</th><th>核心一致性机制</th></tr></thead>
              <tbody>
                <tr><td>ZooKeeper</td><td><span><response-element class="no-md"><expansion-link><button type="button" class="ec-anchor"><span class="ec-anchor-text">ZAB 协议</span><sup class="ec-cue" aria-hidden="true">?</sup></button></expansion-link></response-element></span></td></tr>
                <tr><td>etcd</td><td><span><response-element class="no-md"><expansion-link><button type="button" class="ec-anchor"><span class="ec-anchor-text">Raft 算法</span><sup class="ec-cue" aria-hidden="true">?</sup></button></expansion-link></response-element></span></td></tr>
              </tbody>
            </table>
          </div>
          <div class="attachment-container">
            <response-element class="no-md">
              <elicitations class="lm-enabled">
                <div class="elicitations-container">
                  <div aria-level="2" role="heading" class="elicitations-message">如果你想进一步缩小范围：</div>
                  <button class="elicitation-item lm-enabled">
                    <div class="elicitation-label">推荐可自托管或开源的表格方案</div>
                    <div class="elicitation-button-icon"><gem-icon><mat-icon>prompt_suggestion</mat-icon></gem-icon></div>
                  </button>
                  <button class="elicitation-item lm-enabled">
                    <div class="elicitation-label">按我的具体场景挑一款最合适的</div>
                    <div class="elicitation-button-icon"><gem-icon><mat-icon>prompt_suggestion</mat-icon></gem-icon></div>
                  </button>
                </div>
              </elicitations>
            </response-element>
          </div>
        </div>
      </message-content>
    </model-response>
  </div>
</body>
</html>`;

    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const rawTurns = await page.evaluate((scriptSrc) => {
      const extractor = eval(scriptSrc);
      return extractor.extractConversationDocument(document);
    }, getBrowserTurnExtractorScript());

    const turns = normalizeConversationTurns(rawTurns, {
      userId: TEST_USER_ID,
      slotId: TEST_SLOT_ID,
      cid: "conv-elicitations-and-inline-sources",
      secretHex: TEST_SECRET_HEX,
    });

    assert.equal(turns.length, 2);
    const modelTurn = turns[1];
    assert.ok(modelTurn.markdown.includes("将以下内容保存为项目根目录下的"), "Paragraph with inline citation chip must remain in markdown");
    assert.ok(modelTurn.markdown.includes("| ZooKeeper | ZAB 协议 |"), `Expected clean table cell without ? cue:\n${modelTurn.markdown}`);
    assert.ok(modelTurn.markdown.includes("| etcd | Raft 算法 |"), `Expected clean table cell without ? cue:\n${modelTurn.markdown}`);
    assert.ok(!modelTurn.markdown.includes("ZAB 协议?"), "ec-cue ? must be stripped from expansion-link");
    assert.ok(!modelTurn.markdown.includes("CNB Docs"), "Inline citation chip text must not leak raw domain text into markdown");
    assert.ok(!modelTurn.markdown.includes("如果你想进一步缩小范围"), "Captured <elicitations> must not duplicate into markdown");
    assert.equal(modelTurn.waitingForUser, null, "Luminous <elicitations> suggestions must NEVER trigger Waiting for your input");
    assert.equal(modelTurn.interactiveCards.length, 1, "Only <elicitations> should be extracted (no fake <p> citation card)");
    const fu = modelTurn.interactiveCards[0];
    assert.equal(fu.sourceTag, "elicitations");
    assert.equal(fu.kind, "follow_up");
    assert.equal(fu.nonBlocking, true);
    assert.equal(fu.title, "如果你想进一步缩小范围：");
    assert.deepEqual(
      fu.actions.map((a) => a.label),
      ["推荐可自托管或开源的表格方案", "按我的具体场景挑一款最合适的"]
    );
  });

  it("prefers one-time Allow over Always allow and reports pending video/music placeholders", async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="conversation-container">
        <user-query><div class="query-text">make media</div></user-query>
        <model-response>
          <p>Working on it</p>
          <generated-video><div class="video-card"><mat-spinner></mat-spinner></div></generated-video>
          <div class="music-card"><span>Creating your song</span></div>
          <generated-image></generated-image>
          <remy-confirmation-card-v2>
            <h3>Run command?</h3>
            <div class="button-group">
              <button>Always allow</button>
              <button>Allow once</button>
              <button>Don't allow</button>
            </div>
          </remy-confirmation-card-v2>
        </model-response>
      </div>
    </body></html>`;
    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const rawTurns = await page.evaluate((scriptSrc) => {
      const extractor = eval(scriptSrc);
      return extractor.extractConversationDocument(document);
    }, getBrowserTurnExtractorScript());
    const model = rawTurns.find((t) => t.role === "model");
    assert.ok(model);
    assert.equal(model.pendingMedia.video, 1);
    assert.equal(model.pendingMedia.audio, 1);
    assert.equal(model.pendingMedia.image, 1);
    assert.equal(model.pendingMedia.total, 3);
    assert.equal(model.actionConfirmation.allowLabel, "Allow once");
    assert.equal(model.actionConfirmation.allowScope, "once");
    assert.equal(model.actionConfirmation.status, "pending");

    const normalized = normalizeExtractedTurn(model, {
      userId: TEST_USER_ID,
      slotId: TEST_SLOT_ID,
      cid: "conv-pending-1",
      secretHex: TEST_SECRET_HEX,
      turnIndex: 1,
    });
    assert.equal(normalized.pendingMedia.total, 3);
    assert.equal(normalized.actionConfirmation.allowLabel, "Allow once");
    assert.equal(normalized.actionConfirmation.allowScope, "once");
  });

  it("surfaces unresolved blob / disallowed-host media drops in mediaStats and resolves blob video/audio", () => {
    const blobMap = new Map([
      ["blob:https://gemini.google.com/vid-1", { url: "https://lh3.googleusercontent.com/gg/clip.webm", mimeType: "video/webm" }],
      ["blob:https://gemini.google.com/aud-1", { url: "https://lh3.googleusercontent.com/gg/song.wav", mimeType: "audio/wav" }],
    ]);
    const runtime = {
      slotId: TEST_SLOT_ID,
      resolveBlobMediaMeta: (u) => blobMap.get(u) || null,
      resolveBlobMediaUrl: (u) => blobMap.get(u)?.url || "",
    };
    let statsSeen = null;
    const turn = normalizeExtractedTurn(
      {
        role: "model",
        markdown: "done",
        media: [
          { kind: "video", upstreamUrl: "blob:https://gemini.google.com/vid-1", posterUpstreamUrl: "blob:https://gemini.google.com/poster-1" },
          { kind: "audio", upstreamUrl: "blob:https://gemini.google.com/aud-1" },
          { kind: "video", upstreamUrl: "blob:https://gemini.google.com/unbound" },
          { kind: "image", upstreamUrl: "https://media.evil.example.net/videoplayback?id=1" },
          { kind: "image", upstreamUrl: "" },
        ],
        canvases: [{ canvasId: "c1", title: "Doc", kindHint: "document", content: "# Hi", language: "markdown" }],
        deepResearchPlan: { status: "pending_approval", title: "Plan", steps: ["a"], sourcesCount: 3 },
      },
      {
        userId: TEST_USER_ID,
        slotId: TEST_SLOT_ID,
        cid: "conv-media-stats",
        secretHex: TEST_SECRET_HEX,
        turnIndex: 4,
        runtime,
        onMediaStats: (stats) => {
          statsSeen = stats;
        },
      }
    );
    assert.equal(turn.media.length, 2);
    assert.equal(turn.media[0].kind, "video");
    assert.equal(turn.media[0].mimeType, "video/webm");
    assert.equal(turn.media[1].kind, "audio");
    assert.equal(turn.media[1].mimeType, "audio/wav");
    assert.equal(turn.mediaStats.raw, 5);
    assert.equal(turn.mediaStats.kept, 2);
    assert.equal(turn.mediaStats.blobResolved, 2);
    assert.equal(turn.mediaStats.droppedUnresolvedBlob, 1);
    assert.equal(turn.mediaStats.droppedDisallowedHost, 1);
    assert.deepEqual(turn.mediaStats.disallowedHosts, ["media.evil.example.net"]);
    assert.equal(turn.mediaStats.droppedEmpty, 1);
    assert.deepEqual(statsSeen, turn.mediaStats);
    assert.equal(turn.canvases[0].turnIndex, 4);
    assert.equal(turn.canvases[0].blockIndex, 0);
    assert.equal(turn.deepResearchPlan.turnIndex, 4);
  });

  it("extracts generated files from chips, a[download] Google hosts and blob anchors; ignores citations/thinking", async () => {
    await page.setContent(`<!DOCTYPE html><html><body>
      <div class="conversation-container">
        <user-query><div class="query-text">make files</div></user-query>
        <model-response>
          <div class="markdown"><p>Files ready</p>
            <a download="report.docx" href="https://contribution.usercontent.google.com/download/report.docx">report.docx</a>
            <a download="data.csv" href="blob:https://gemini.google.com/abc-123">data.csv</a>
            <a href="https://example.com/source">citation</a>
          </div>
          <generated-file-chip><span class="file-name">slides.pptx</span><span class="file-size">12 KB</span>
            <a download="slides.pptx" href="https://drive.usercontent.google.com/download?id=xyz">Download</a>
          </generated-file-chip>
          <div class="thinking"><a download="nope.pdf" href="https://lh3.googleusercontent.com/rd-gg-dl/nope.pdf">nope</a></div>
        </model-response>
      </div>
      <script>window.__gemBlobUrlMap = new Map([["blob:https://gemini.google.com/abc-123", "https://lh3.googleusercontent.com/rd-gg-dl/data.csv"]]);</script>
    </body></html>`);
    const rawTurns = await page.evaluate((scriptSrc) => {
      const extractor = eval(scriptSrc);
      return extractor.extractConversationDocument(document);
    }, getBrowserTurnExtractorScript());
    const turns = normalizeConversationTurns(rawTurns, {
      userId: TEST_USER_ID,
      slotId: TEST_SLOT_ID,
      cid: "conv-files",
      secretHex: TEST_SECRET_HEX,
    });
    const model = turns.find((t) => t.role === "model");
    assert.ok(model);
    const names = model.generatedFiles.map((gf) => gf.filename).sort();
    assert.deepEqual(names, ["data.csv", "report.docx", "slides.pptx"]);
    for (const gf of model.generatedFiles) {
      assert.match(gf.streamUrl, /^\/api\/gemini\/media\//, `${gf.filename} signed streamUrl`);
      assert.equal(gf.mediaId, gf.fileId);
      assert.equal(gf.extractionState, "ready");
      assert.match(gf.downloadUrl, /generated-file/);
    }
    assert.ok(!model.markdown.includes("contribution.usercontent"), "download URLs stripped from prose");
  });
});

describe("M02 StreamGenerate Request Builder & Zero-Buffering UTF-8 Streaming Parser", () => {
  it("encodes and forwards model, thinkingLevel, tools, M01 uploads, gemId, and temporary flag", () => {
    assert.equal(normalizeThinkingLevel("深度思考"), "deep");
    assert.equal(normalizeThinkingLevel("medium"), "balanced");
    assert.equal(normalizeThinkingLevel("low"), "fast");
    assert.deepEqual(normalizeRpcTools(["深度研究", "canvas", "Canvas", "生成视频", "unknown"]), [
      "deep_research",
      "canvas",
      "video_gen",
    ]);

    const req = buildStreamGenerateRequest({
      prompt: "分析这段音频和图片",
      cid: "abc123",
      rid: "r_1",
      rcid: "rc_1",
      model: "neon",
      thinkingLevel: "high",
      tools: ["deep_research", "生成图像"],
      uploads: [
        { uploadId: "u1", uploadPath: "/contrib_service/ttl_1d/file1", name: "clip.mp4", mimeType: "video/mp4", size: 102400 },
        { remoteFileId: "/contrib_service/ttl_1d/legacy2", name: "photo.png", mimeType: "image/png", size: 2048 },
      ],
      gemId: "gem-coding-pro",
      temporary: true,
      at: "SNlM0e_TOKEN",
      bl: "boq_test_build",
      sid: "123456",
      reqId: "654321",
    });

    assert.ok(req.url.startsWith(`${STREAM_GENERATE_ENDPOINT}?`));
    assert.equal(req.method, "POST");
    assert.equal(req.requestMeta.cid, "abc123");
    assert.equal(req.requestMeta.model, "neon");
    assert.equal(req.requestMeta.thinkingLevel, "deep");
    assert.deepEqual(req.requestMeta.tools, ["deep_research", "image_gen"]);
    assert.equal(req.requestMeta.uploads.length, 2);
    assert.equal(req.requestMeta.uploads[0].uploadPath, "/contrib_service/ttl_1d/file1");
    assert.equal(req.requestMeta.uploads[1].uploadPath, "/contrib_service/ttl_1d/legacy2");
    assert.equal(req.requestMeta.gemId, "gem-coding-pro");
    assert.equal(req.requestMeta.temporary, true);
    assert.ok(req.headers["X-Goog-Ext-525001261-Jspb"].includes("neon"));

    const form = new URLSearchParams(req.body);
    assert.equal(form.get("at"), "SNlM0e_TOKEN");
    const outer = JSON.parse(form.get("f.req"));
    const inner = JSON.parse(outer[1]);
    assert.equal(inner[0][0], "分析这段音频和图片");
    assert.equal(inner[0][3].length, 2);
    assert.equal(inner[2][0], "c_abc123");
    assert.equal(inner[19], "gem-coding-pro");
    assert.equal(inner[20].temporary, true);
  });

  it("parses cross-chunk split UTF-8 StreamGenerate ReadableStream incrementally BEFORE later frames arrive", async () => {
    const innerFrame1 = [
      null,
      ["c_stream_99", "r_01"],
      null,
      null,
      [
        [
          "rc_01",
          ["第一段：量子计算公式 ∑∫π 🚀"],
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
          null,
          null,
          null,
          null,
          null,
          [["正在推导哈密顿量…", 2.5]],
        ],
      ],
    ];

    const mediaExt = [];
    mediaExt[7] = [
      [
        [["https://lh3.googleusercontent.com/gg-dl/rpc-img-1", 1024, 1024, "Quantum Art"], ["quantum art prompt"]],
      ],
    ];
    mediaExt[14] = [
      ["cvs_rpc_1", "Wave Visualizer", "html", "<!DOCTYPE html><body><canvas id='w'></canvas><script>console.log(1)</script></body>", "genui"],
    ];
    mediaExt[16] = [
      {
        type: "youtube",
        title: "Quantum Intro",
        subtitle: "PBS Space Time",
        url: "https://www.youtube.com/watch?v=test123",
        thumbnailUrl: "https://i.ytimg.com/vi/test123/default.jpg",
      },
    ];
    mediaExt[20] = [
      ["video", "https://lh3.googleusercontent.com/gg-dl/rpc-vid-1.mp4", "https://lh3.googleusercontent.com/gg-dl/rpc-vid-poster.jpg", "video/mp4", 1280, 720, 15, "Wave Video", "wave prompt"],
    ];

    const innerFrame2 = [
      null,
      ["c_stream_99", "r_01"],
      null,
      null,
      [
        [
          "rc_01",
          ["第一段：量子计算公式 ∑∫π 🚀\n第二段：完整结论 🧬！"],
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
          mediaExt,
          null,
          [[[0, 10, ["https://arxiv.org/abs/2401.00001", "Quantum Paper", "Surface code study"]]]],
        ],
      ],
    ];

    const part1Bytes = Buffer.from(`)]}'\n\n${buildLengthFramedPacket(makeWrbFrame(innerFrame1))}`, "utf8");
    const part2Bytes = Buffer.from(
      `${buildLengthFramedPacket(makeWrbFrame(innerFrame2))}${buildLengthFramedPacket([["e", 4, null, null, 99]])}`,
      "utf8"
    );

    let streamController = null;
    const readable = new ReadableStream({
      start(controller) {
        streamController = controller;
      },
    });

    const enqueueTinySlices = (buf, sliceSize) => {
      for (let i = 0; i < buf.length; i += sliceSize) {
        streamController.enqueue(buf.subarray(i, Math.min(buf.length, i + sliceSize)));
      }
    };

    const requestMeta = {
      cid: "stream_99",
      model: "neon",
      thinkingLevel: "deep",
      tools: ["canvas"],
      uploads: [{ uploadId: "u1", uploadPath: "/contrib_service/ttl_1d/x", name: "a.pdf", mimeType: "application/pdf", size: 500 }],
    };

    const iter = parseStreamGenerateStream(readable, {
      requestMeta,
      userId: TEST_USER_ID,
      slotId: TEST_SLOT_ID,
      secretHex: TEST_SECRET_HEX,
    })[Symbol.asyncIterator]();

    // Push ONLY part 1 in 2-byte chunks (splits ")]}'" AND splits 3-byte Chinese & 4-byte emoji UTF-8!)
    enqueueTinySlices(part1Bytes, 2);

    // Frame 1 MUST resolve immediately BEFORE part 2 is even pushed (zero whole-response buffering!)
    const firstResult = await iter.next();
    assert.equal(firstResult.done, false);
    const frame1 = firstResult.value;
    assert.equal(frame1.kind, "data");
    assert.equal(frame1.cid, "stream_99");
    assert.equal(frame1.text, "第一段：量子计算公式 ∑∫π 🚀");
    assert.equal(frame1.thinking.text, "正在推导哈密顿量…");
    assert.equal(frame1.thinking.durationSec, 2.5);
    assert.equal(frame1.model, "neon");
    assert.equal(frame1.thinkingLevel, "deep");
    assert.deepEqual(frame1.tools, ["canvas"]);
    assert.equal(frame1.uploads.length, 1);

    // Now push part 2 in 3-byte chunks and close stream
    enqueueTinySlices(part2Bytes, 3);
    streamController.close();

    const secondResult = await iter.next();
    const frame2 = secondResult.value;
    assert.equal(frame2.text, "第一段：量子计算公式 ∑∫π 🚀\n第二段：完整结论 🧬！");
    assert.equal(frame2.citations.length, 1);
    assert.equal(frame2.citations[0].url, "https://arxiv.org/abs/2401.00001");
    assert.equal(frame2.media.length, 2);
    assert.ok(frame2.media[0].streamUrl.startsWith("/api/gemini/media/"));
    assert.equal(frame2.media[1].kind, "video");
    assert.equal(frame2.media[1].aspectRatio, "16:9");
    assert.ok(frame2.media[1].posterUrl.startsWith("/api/gemini/media/"));
    assert.equal(frame2.canvases.length, 1);
    assert.equal(frame2.canvases[0].kind, "html");
    assert.equal(frame2.canvases[0].isInteractive, true);
    assert.equal(frame2.richCards.length, 1);
    assert.equal(frame2.richCards[0].type, "youtube");

    const thirdResult = await iter.next();
    assert.equal(thirdResult.value.kind, "end");
    assert.equal(thirdResult.value.done, true);

    const endResult = await iter.next();
    assert.equal(endResult.done, true);
  });

  it("maps RPC errors, enforces maxFrameBytes cap, and immediately cancels ReadableStream on AbortSignal", async () => {
    const authErrFrame = parseStreamGenerateEnvelope(makeWrbFrame(null, [16]));
    assert.equal(authErrFrame.kind, "error");
    assert.equal(authErrFrame.error.code, "SLOT_AUTH_EXPIRED");

    const busyErrFrame = parseStreamGenerateEnvelope(makeWrbFrame(null, [8]));
    assert.equal(busyErrFrame.error.code, "UPSTREAM_BUSY");

    const timeoutErrFrame = parseStreamGenerateEnvelope(makeWrbFrame(null, [4]));
    assert.equal(timeoutErrFrame.error.code, "UPSTREAM_TIMEOUT");

    const smallDecoder = new StreamGenerateFrameDecoder({ maxFrameBytes: 128 });
    assert.throws(
      () => smallDecoder.push(")]}'\n\n999999\n"),
      (err) => err.code === "PROXY_10808_ERROR" && err.status === 502
    );

    let cancelled = false;
    const hangingStream = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(")]}'\n\n", "utf8"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const ac = new AbortController();
    const consumePromise = (async () => {
      for await (const _ of parseStreamGenerateStream(hangingStream, { signal: ac.signal })) {
        // wait
      }
    })();
    setTimeout(() => ac.abort(new Error("user stopped")), 30);
    await assert.rejects(consumePromise, (err) => err.name === "AbortError" || err.code === "ABORT_ERR");
    assert.equal(cancelled, true, "ReadableStream.cancel() must be invoked on AbortSignal");
  });

  it("executes StreamGenerate RPC end-to-end via SOCKS5h remote-DNS proxy with live chunk delivery and abort teardown", async () => {
    const certs = generateGeminiTestCert(tempCertDir);
    let serverMode = "stream";
    let releaseSecondFrame = null;
    let upstreamClosedCount = 0;

    const tlsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      res.on("close", () => {
        upstreamClosedCount += 1;
      });
      if (serverMode === "401") {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("unauthorized");
        return;
      }
      if (serverMode === "429") {
        res.writeHead(429, { "Content-Type": "text/plain" });
        res.end("busy");
        return;
      }
      if (serverMode === "hang") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.write(")]}'\n\n");
        return;
      }

      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      const f1 = makeWrbFrame([null, ["c_wire1", "r_1"], null, null, [["rc_1", ["实时块一"]]]]);
      res.write(`)]}'\n\n${buildLengthFramedPacket(f1)}`);

      releaseSecondFrame = () => {
        const f2 = makeWrbFrame([null, ["c_wire1", "r_1"], null, null, [["rc_1", ["实时块一 + 实时块二"]]]]);
        res.write(buildLengthFramedPacket(f2));
        res.end(buildLengthFramedPacket([["e", 4, null, null, 10]]));
      };
    });

    await new Promise((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
    const tlsPort = tlsServer.address().port;
    const proxy = await startMockSocks5hProxy(tlsPort);

    try {
      const request = buildStreamGenerateRequest({ prompt: "hello wire", at: "token_at", model: "neon" });
      const iter = executeStreamGenerateRpc({
        request,
        proxyUrl: proxy.proxyUrl,
        cookieHeader: "__Secure-1PSID=fake_test_session",
        tlsOptions: { ca: certs.caPem },
        userId: TEST_USER_ID,
        slotId: TEST_SLOT_ID,
        secretHex: TEST_SECRET_HEX,
      })[Symbol.asyncIterator]();

      // Frame 1 MUST arrive while server is still holding Frame 2!
      const step1 = await iter.next();
      assert.equal(step1.done, false);
      assert.equal(step1.value.text, "实时块一");
      assert.equal(proxy.seenTargets[0].atyp, 0x03, "Must use SOCKS5h ATYP 0x03 remote DNS");
      assert.equal(proxy.seenTargets[0].host, "gemini.google.com");

      releaseSecondFrame();
      const step2 = await iter.next();
      assert.equal(step2.value.text, "实时块一 + 实时块二");
      const step3 = await iter.next();
      assert.equal(step3.value.kind, "end");

      // Error mapping checks: 401 -> SLOT_AUTH_EXPIRED, 429 -> UPSTREAM_BUSY
      serverMode = "401";
      await assert.rejects(
        async () => {
          for await (const _ of executeStreamGenerateRpc({
            request,
            proxyUrl: proxy.proxyUrl,
            tlsOptions: { ca: certs.caPem },
          })) {
            // noop
          }
        },
        (err) => err.code === "SLOT_AUTH_EXPIRED" && err.status === 401
      );

      serverMode = "429";
      await assert.rejects(
        async () => {
          for await (const _ of executeStreamGenerateRpc({
            request,
            proxyUrl: proxy.proxyUrl,
            tlsOptions: { ca: certs.caPem },
          })) {
            // noop
          }
        },
        (err) => err.code === "UPSTREAM_BUSY" && err.status === 503
      );

      // AbortSignal teardown on hanging stream
      serverMode = "hang";
      const closedBefore = upstreamClosedCount;
      const ac = new AbortController();
      const hangTask = (async () => {
        for await (const _ of executeStreamGenerateRpc({
          request,
          proxyUrl: proxy.proxyUrl,
          signal: ac.signal,
          tlsOptions: { ca: certs.caPem },
        })) {
          // noop
        }
      })();
      setTimeout(() => ac.abort(new Error("stop generation")), 50);
      await assert.rejects(hangTask, (err) => err.name === "AbortError" || err.code === "ABORT_ERR");
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(upstreamClosedCount > closedBefore, "Upstream socket must close immediately on AbortSignal");
    } finally {
      await proxy.close();
      await new Promise((r) => tlsServer.close(() => r()));
    }
  });

  it("detects HTTP 200 text/html login wall as SLOT_AUTH_EXPIRED, enforces mid-stream idleTimeoutMs as UPSTREAM_TIMEOUT, and normalizes socket reset to PROXY_10808_ERROR", async () => {
    const truncDecoder = new StreamGenerateFrameDecoder();
    truncDecoder.push(")]}'\n\n256\n");
    assert.throws(
      () => truncDecoder.flush(),
      (err) => err.code === "PROXY_10808_ERROR" && err.status === 502
    );

    const certs = generateGeminiTestCert(tempCertDir);
    let serverMode = "html_login";
    let upstreamClosedCount = 0;

    const tlsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      res.on("close", () => {
        upstreamClosedCount += 1;
      });
      if (serverMode === "html_login") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!DOCTYPE html><html><body><form>Sign in to Google</form></body></html>");
        return;
      }
      if (serverMode === "mid_stream_hang") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        const f1 = makeWrbFrame([null, ["c_idle1", "r_1"], null, null, [["rc_1", ["首个实时分片"]]]]);
        res.write(`)]}'\n\n${buildLengthFramedPacket(f1)}`);
        return;
      }
      if (serverMode === "mid_stream_reset") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        const f1 = makeWrbFrame([null, ["c_rst1", "r_1"], null, null, [["rc_1", ["断流前分片"]]]]);
        res.write(`)]}'\n\n${buildLengthFramedPacket(f1)}`);
        setTimeout(() => {
          req.socket.destroy();
        }, 25);
      }
    });

    await new Promise((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
    const tlsPort = tlsServer.address().port;
    const proxy = await startMockSocks5hProxy(tlsPort);

    try {
      const request = buildStreamGenerateRequest({ prompt: "health check", at: "token_at", model: "neon" });

      // 1. HTTP 200 text/html login wall -> 401 SLOT_AUTH_EXPIRED without buffering HTML body
      serverMode = "html_login";
      await assert.rejects(
        async () => {
          for await (const _ of executeStreamGenerateRpc({
            request,
            proxyUrl: proxy.proxyUrl,
            tlsOptions: { ca: certs.caPem },
          })) {
            // noop
          }
        },
        (err) => err.code === "SLOT_AUTH_EXPIRED" && err.status === 401
      );

      // 2. Mid-stream idle hang -> yields Frame 1 immediately, then rejects with 504 UPSTREAM_TIMEOUT
      serverMode = "mid_stream_hang";
      const closedBeforeIdle = upstreamClosedCount;
      const idleReceived = [];
      await assert.rejects(
        async () => {
          for await (const frame of executeStreamGenerateRpc({
            request,
            proxyUrl: proxy.proxyUrl,
            idleTimeoutMs: 120,
            tlsOptions: { ca: certs.caPem },
          })) {
            idleReceived.push(frame.text);
          }
        },
        (err) => err.code === "UPSTREAM_TIMEOUT" && err.status === 504
      );
      assert.deepEqual(idleReceived, ["首个实时分片"]);
      await new Promise((r) => setTimeout(r, 60));
      assert.ok(upstreamClosedCount > closedBeforeIdle, "Upstream connection must close on mid-stream idle timeout");

      // 3. Mid-stream abrupt TCP reset -> yields Frame 1, then normalizes to 502 PROXY_10808_ERROR
      serverMode = "mid_stream_reset";
      const resetReceived = [];
      await assert.rejects(
        async () => {
          for await (const frame of executeStreamGenerateRpc({
            request,
            proxyUrl: proxy.proxyUrl,
            idleTimeoutMs: 2000,
            tlsOptions: { ca: certs.caPem },
          })) {
            resetReceived.push(frame.text);
          }
        },
        (err) => err.code === "PROXY_10808_ERROR" && err.status === 502
      );
      assert.deepEqual(resetReceived, ["断流前分片"]);
    } finally {
      await proxy.close();
      await new Promise((r) => tlsServer.close(() => r()));
    }
  });
});

describe("M02 TurnDeltaTracker incremental diffing, SSE triplet contract & concurrency isolation", () => {
  it("computes exact deltaText and deltaThinking without resending full text, handles surrogate-safe revisions, and preserves partial output on stop", () => {
    const tracker = new TurnDeltaTracker();
    const ctx = { userId: "u-100", cid: "cid-100", requestId: "req-100" };

    // Tick 1: thinking starts
    const d1 = tracker.push({
      thinking: { text: "步骤一：", durationSec: 1.2, isThinking: true },
      markdown: "",
    });
    assert.equal(d1.hasChanges, true);
    assert.equal(d1.deltaThinking, "步骤一：");
    assert.equal(d1.deltaText, "");
    const e1 = tracker.toSseEvents(d1, ctx);
    assert.equal(e1.length, 1);
    assert.equal(e1[0].event, "thinking");
    assert.equal(e1[0].data.userId, "u-100");
    assert.equal(e1[0].data.cid, "cid-100");
    assert.equal(e1[0].data.requestId, "req-100");

    // Tick 2: thinking appends + answer starts
    const d2 = tracker.push({
      thinking: { text: "步骤一：完成推理。", durationSec: 3.4, isThinking: false },
      markdown: "Hi 🚀a",
      citations: [{ index: 1, title: "Doc", url: "https://example.com/1", domain: "example.com", snippet: "", faviconUrl: "" }],
    });
    assert.equal(d2.deltaThinking, "完成推理。", "Must ONLY send appended thinking delta");
    assert.equal(d2.deltaText, "Hi 🚀a");
    assert.equal(d2.textReset, false);
    assert.equal(d2.citationsChanged, true);

    // Tick 3: identical snapshot -> zero changes, zero events
    const d3 = tracker.push({
      thinking: { text: "步骤一：完成推理。", durationSec: 3.4, isThinking: false },
      markdown: "Hi 🚀a",
      citations: [{ index: 1, title: "Doc", url: "https://example.com/1", domain: "example.com", snippet: "", faviconUrl: "" }],
    });
    assert.equal(d3.hasChanges, false);
    assert.deepEqual(tracker.toSseEvents(d3, ctx), []);

    // Tick 4: non-prefix revision across UTF-16 surrogate pair boundary ("Hi 🚀a" -> "Hi 🛸a")
    const d4 = tracker.push({
      markdown: "Hi 🛸a",
      canvases: [{ canvasId: "c1", title: "App", language: "html", kind: "html", content: "<h1>v1</h1>", isInteractive: true, openable: true }],
    });
    assert.equal(d4.textReset, true);
    assert.equal(d4.replaceFrom, 3, "Must NOT split UTF-16 high/low surrogate pair at index 4");
    assert.equal(d4.deltaText, "🛸a");
    assert.equal(d4.canvasesChanged, true);

    // Tick 5: live canvas update to same canvasId triggers updatedCanvases
    const d5 = tracker.push({
      markdown: "Hi 🛸a!",
      canvases: [{ canvasId: "c1", title: "App", language: "html", kind: "html", content: "<h1>v2</h1>", isInteractive: true, openable: true }],
    });
    assert.equal(d5.textReset, false);
    assert.equal(d5.deltaText, "!");
    assert.equal(d5.canvasesChanged, true);
    assert.equal(d5.updatedCanvases[0].content, "<h1>v2</h1>");

    const e5 = tracker.toSseEvents(d5, ctx);
    assert.deepEqual(
      e5.map((e) => e.event),
      ["delta", "canvas"]
    );
    for (const ev of e5) {
      assert.equal(ev.data.userId, "u-100");
      assert.equal(ev.data.cid, "cid-100");
      assert.equal(ev.data.requestId, "req-100");
    }

    // Finalize with stopped: true preserves all partial content
    const doneEv = tracker.finalize({ ...ctx, stopped: true });
    assert.equal(doneEv.event, "done");
    assert.equal(doneEv.data.stopped, true);
    assert.equal(doneEv.data.userId, "u-100");
    assert.equal(doneEv.data.cid, "cid-100");
    assert.equal(doneEv.data.requestId, "req-100");
    assert.equal(doneEv.data.turn.markdown, "Hi 🛸a!");
    assert.equal(doneEv.data.turn.thinking.text, "步骤一：完成推理。");
    assert.equal(doneEv.data.turn.canvases[0].content, "<h1>v2</h1>");
  });

  it("isolates concurrent TurnDeltaTracker instances across interleaved users with zero leakage", () => {
    const tA = new TurnDeltaTracker();
    const tB = new TurnDeltaTracker();

    const a1 = tA.push({ markdown: "Alice-1", cid: "cid-A" });
    const b1 = tB.push({ markdown: "Bob-1", cid: "cid-B" });
    const a2 = tA.push({ markdown: "Alice-1-2" });
    const b2 = tB.push({ markdown: "Bob-1-2" });

    assert.equal(a1.deltaText, "Alice-1");
    assert.equal(b1.deltaText, "Bob-1");
    assert.equal(a2.deltaText, "-2");
    assert.equal(b2.deltaText, "-2");
    assert.equal(tA.getSnapshot().markdown, "Alice-1-2");
    assert.equal(tB.getSnapshot().markdown, "Bob-1-2");
    assert.equal(tA.getSnapshot().meta.cid, "cid-A");
    assert.equal(tB.getSnapshot().meta.cid, "cid-B");
  });

  it("emits progressive media metadata updates in-place by mediaId without duplicating items or re-emitting on identical snapshots", () => {
    const tracker = new TurnDeltaTracker();
    const ctx = { userId: "u-media", cid: "cid-media", requestId: "req-media" };

    const mInitial = {
      mediaId: "med_prog_1",
      kind: "video",
      streamUrl: "/api/gemini/media/tok-video-1",
      posterUrl: "",
      alt: "Demo clip",
      width: 0,
      height: 0,
      aspectRatio: "",
      durationSec: null,
      mimeType: "video/mp4",
      prompt: "Ocean waves",
    };

    const d1 = tracker.push({ media: [mInitial] });
    assert.equal(d1.hasChanges, true);
    assert.equal(d1.mediaChanged, true);
    assert.equal(d1.newMedia.length, 1);
    assert.equal(d1.media.length, 1);

    const d2 = tracker.push({ media: [{ ...mInitial }] });
    assert.equal(d2.hasChanges, false);
    assert.equal(d2.mediaChanged, false);
    assert.deepEqual(tracker.toSseEvents(d2, ctx), []);

    const mCompleted = {
      ...mInitial,
      posterUrl: "/api/gemini/media/tok-poster-1",
      width: 1920,
      height: 1080,
      aspectRatio: "16:9",
      durationSec: 12.5,
    };

    const d3 = tracker.push({ media: [mCompleted] });
    assert.equal(d3.hasChanges, true);
    assert.equal(d3.mediaChanged, true);
    assert.equal(d3.media.length, 1, "Updated mediaId must replace in-place without duplicating entries");
    assert.equal(d3.newMedia.length, 1);
    assert.equal(d3.newMedia[0].aspectRatio, "16:9");
    assert.equal(d3.newMedia[0].posterUrl, "/api/gemini/media/tok-poster-1");
    assert.equal(d3.newMedia[0].durationSec, 12.5);

    const e3 = tracker.toSseEvents(d3, ctx);
    assert.equal(e3.length, 1);
    assert.equal(e3[0].event, "media");
    assert.equal(e3[0].data.userId, "u-media");
    assert.equal(e3[0].data.cid, "cid-media");
    assert.equal(e3[0].data.requestId, "req-media");
    assert.equal(e3[0].data.media.length, 1);
    assert.equal(e3[0].data.media[0].aspectRatio, "16:9");

    const d4 = tracker.push({ media: [{ ...mCompleted }] });
    assert.equal(d4.hasChanges, false);
    assert.deepEqual(tracker.toSseEvents(d4, ctx), []);
  });
});

describe("generated-file normalization & tracker SSE", () => {
  it("signs streamUrl, registers kind file, keeps fallback, pending/unresolved counts", () => {
    const registered = [];
    const turn = normalizeExtractedTurn(
      {
        role: "model",
        markdown: "done",
        generatedFiles: [
          {
            name: "report",
            filename: "report.docx",
            upstreamUrl: "https://contribution.usercontent.google.com/download/report.docx",
            size: "2 KB",
          },
          { name: "blob", filename: "data.csv", upstreamUrl: "blob:https://gemini.google.com/abc" },
        ],
        pendingMedia: { file: 1, total: 1 },
        unresolvedBlobMedia: { file: 1, total: 1 },
      },
      {
        userId: TEST_USER_ID,
        slotId: TEST_SLOT_ID,
        cid: "conv-files",
        turnIndex: 1,
        secretHex: TEST_SECRET_HEX,
        onMediaRegistered: (r) => registered.push(r),
        runtime: { slotId: TEST_SLOT_ID, resolveBlobMediaMeta: () => null },
      }
    );
    assert.equal(turn.generatedFiles.length, 2);
    assert.match(turn.generatedFiles[0].streamUrl, /^\/api\/gemini\/media\//);
    assert.match(turn.generatedFiles[0].downloadUrl, /generated-file/);
    assert.equal(turn.generatedFiles[0].size, 2048);
    assert.equal(turn.generatedFiles[0].extractionState, "ready");
    assert.equal(turn.generatedFiles[1].extractionState, "unresolved");
    assert.equal(turn.pendingMedia.file, 1);
    assert.equal(turn.unresolvedBlobMedia.file, 1);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].kind, "file");
    assert.equal(registered[0].mediaId, turn.generatedFiles[0].fileId);
  });

  it("TurnDeltaTracker emits generated_files once, again on update, snapshot includes files", () => {
    const tracker = new TurnDeltaTracker();
    const ctx = { userId: "u1", cid: "cid1", requestId: "r1" };
    const gf = { fileId: "gfile_1", mediaId: "gfile_1", filename: "a.pdf", streamUrl: "/api/gemini/media/tok1", extractionState: "ready" };
    const d1 = tracker.push({ markdown: "hi", generatedFiles: [gf] });
    assert.equal(d1.generatedFilesChanged, true);
    const e1 = tracker.toSseEvents(d1, ctx);
    assert.ok(e1.some((e) => e.event === "generated_files" && e.data.generatedFiles.length === 1));
    const d2 = tracker.push({ markdown: "hi", generatedFiles: [{ ...gf, streamUrl: "/api/gemini/media/tok2" }] });
    assert.equal(d2.generatedFilesChanged, false, "re-signing alone is not a change");
    const d3 = tracker.push({ markdown: "hi", generatedFiles: [{ ...gf, extractionState: "pending" }] });
    assert.equal(d3.generatedFilesChanged, true);
    assert.equal(tracker.getSnapshot().generatedFiles.length, 1);
    assert.equal(tracker.finalize({}).data.turn.generatedFiles.length, 1);
  });
});
