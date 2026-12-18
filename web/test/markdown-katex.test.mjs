/**
 * M09 Frontend-Render 确定性单元测试与静态合规守卫套件。
 * 覆盖：
 * 1. 阶段一代码防互伤（``` / ~~~ / `...` 内 $HOME、$10、反斜杠零误伤）与纯货币 $19.99 零误判
 * 2. 阶段二四种 LaTeX 定界符（$$...$$、\[...\]、$...$、\(...\)）准确生成 MathML/KaTeX 及白名单配置校验
 * 3. 流式未闭合代码块与公式平滑兜底及闭合无缝升级
 * 4. GFM 完整能力（del/sup/sub/details/任务列表/列对齐表格）、代码自动换行/复制与 RFC 4180 CSV/TSV 导出
 * 5. XSS 载荷全剥离（script/onerror/onload/ontoggle/javascript:/实体混淆/危险 style/KaTeX \href）
 * 6. 引用角标跳转展开“引用来源（N）”抽屉、四类富卡片与深度研究计划审批卡
 * 7. 用户轮次 M08 缩略图/文件胶囊/就地编辑零请求取消与分支重算、模型思考秒表、Canvas onOpenCanvas 解耦与 Web Speech TTS
 * 8. 全部真实上游写动作失败原子回滚、点赞撤销回 none、分享弹窗可见范围区分与三元组防串台
 * 9. 静态合规守卫（零直接 import M10、零全局 Escape 监听、零 beforeunload、零原生对话框、零 TODO/FIXME）
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { UI_COPY } from "../src/core/ui-copy.js";
import { ensureRenderVendors } from "../src/render/render-vendors.js";

// KaTeX/highlight.js are lazy chunks in production; load them for sync pipeline tests.
await ensureRenderVendors();
import { createAppStore } from "../src/core/app-store.js";
import { createOverlayManager, OVERLAY_TYPES } from "../src/core/overlay-manager.js";
import {
  RENDER_EXTENDED_COPY,
  KATEX_MATHML_TAGS,
  isStartingCurrencyDollar,
  isLikelyCurrencyExpression,
  protectCodeRegions,
  extractAndRenderLatex,
  buildDomPurifyConfig,
  sanitizeHtmlAllowlistFallback,
  renderMarkdownPipeline,
  renderMarkdown,
  serializeTableToTsv,
  serializeTableToCsv,
  bindMarkdownInteractions,
} from "../src/render/markdown-katex.js";
import {
  createCitationsDrawer,
  createRichCardsStrip,
  createResearchPlanCard,
} from "../src/render/rich-cards.js";
import {
  MODIFY_POPOVER_OVERLAY_ID,
  SHARE_MODAL_OVERLAY_ID,
  MODIFY_STYLE_OPTIONS,
  SHARE_MODE_OPTIONS,
  extractSpeakableText,
  partitionUserAttachments,
  createTtsController,
  createTurnRenderer,
} from "../src/render/turn-renderer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");

// ==================== 轻量确定性 DOM 模拟器（无浏览器依赖） ====================
class MockElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this._textContent = "";
    this._innerHTML = "";
    this.src = "";
    this.href = "";
    this.alt = "";
    this.poster = "";
    this.controls = false;
    this.playsInline = false;
    this.preload = "";
    this.scrolledIntoView = false;
    this.focusCount = 0;
    this.style = {
      top: "",
      left: "",
      display: "",
      cssText: "",
      pointerEvents: "",
      _props: new Map(),
      setProperty(k, v) {
        this._props.set(k, String(v));
      },
      getPropertyValue(k) {
        return this._props.get(k) || "";
      },
    };
    this.classList = {
      add: (...cls) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.add(c);
        this.className = Array.from(set).join(" ");
      },
      remove: (...cls) => {
        const drop = new Set(cls);
        this.className = this.className
          .split(/\s+/)
          .filter((c) => c && !drop.has(c))
          .join(" ");
      },
      contains: (c) => this.className.split(/\s+/).includes(c),
    };
  }

  get textContent() {
    if (this.children.length > 0 && !this._textContent) {
      return this.children.map((c) => c.textContent).join("");
    }
    return this._textContent;
  }

  set textContent(val) {
    this._textContent = String(val ?? "");
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHTML = String(val ?? "");
    if (this._innerHTML === "") {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
    }
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument?.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode && child.parentNode !== this) {
      child.remove();
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  replaceChild(newChild, oldChild) {
    const idx = this.children.indexOf(oldChild);
    if (idx < 0) return oldChild;
    oldChild.parentNode = null;
    newChild.parentNode = this;
    this.children.splice(idx, 1, newChild);
    return oldChild;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  setAttribute(name, value) {
    const key = String(name);
    const val = String(value);
    this.attributes.set(key, val);
    if (key === "class") this.className = val;
    if (key === "href") this.href = val;
    if (key === "src") this.src = val;
  }

  getAttribute(name) {
    const key = String(name);
    if (key === "class") return this.className;
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(String(name));
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  focus() {
    this.focusCount += 1;
  }

  scrollIntoView() {
    this.scrolledIntoView = true;
  }

  getBoundingClientRect() {
    return { top: 40, left: 60, bottom: 72, right: 120, width: 60, height: 32 };
  }

  dispatchEvent(type, event = {}) {
    const ev = {
      type,
      target: event.target ?? this,
      defaultPrevented: false,
      _stopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this._stopped = true;
      },
      ...event,
    };
    let cur = this;
    while (cur && !ev._stopped) {
      for (const fn of Array.from(cur.listeners.get(type) || [])) {
        fn(ev);
      }
      cur = cur.parentNode;
    }
    return ev;
  }

  click() {
    return this.dispatchEvent("click", { target: this });
  }

  querySelectorAll(selector) {
    const results = [];
    const matchSingle = (el, sel) => {
      const s = sel.trim();
      if (!s) return false;
      const attrMatch = s.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
      if (attrMatch) {
        const val = el.getAttribute(attrMatch[1]);
        if (attrMatch[2] === undefined) return val !== null;
        return val === attrMatch[2];
      }
      if (s.startsWith(".")) {
        return el.classList.contains(s.slice(1));
      }
      return el.tagName === s.toUpperCase();
    };
    const parts = selector.split(",").map((p) => p.trim());
    const walk = (node) => {
      for (const child of node.children) {
        for (const part of parts) {
          const tokens = part.split(/\s+/).filter(Boolean);
          const leaf = tokens[tokens.length - 1];
          if (matchSingle(child, leaf)) {
            if (tokens.length === 1) {
              results.push(child);
              break;
            }
            // 简易祖先匹配（如 "thead tr" / "tbody tr" / "pre code"）
            let anc = child.parentNode;
            let matchedAnc = false;
            while (anc && anc !== this.parentNode) {
              if (matchSingle(anc, tokens[0])) {
                matchedAnc = true;
                break;
              }
              anc = anc.parentNode;
            }
            if (matchedAnc) {
              results.push(child);
              break;
            }
          }
        }
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class MockDocument {
  constructor() {
    this.listeners = new Map();
    this.body = new MockElement("body", this);
  }
  createElement(tag) {
    return new MockElement(tag, this);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchKeydown(key) {
    const ev = {
      type: "keydown",
      key,
      defaultPrevented: false,
      isComposing: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    for (const fn of Array.from(this.listeners.get("keydown") || [])) {
      fn(ev);
    }
    return ev;
  }
}

function createMockWin(doc) {
  const listeners = new Map();
  return {
    document: doc,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchKeydown(key) {
      const ev = {
        type: "keydown",
        key,
        defaultPrevented: false,
        isComposing: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      };
      for (const fn of Array.from(listeners.get("keydown") || [])) {
        fn(ev);
      }
      return ev;
    },
  };
}

function createImmediateSseHandle(events, { failError = null } = {}) {
  return (streamOpts = {}) => {
    let aborted = false;
    const done = (async () => {
      await Promise.resolve();
      if (aborted) return;
      for (const frame of events) {
        if (aborted) return;
        if (typeof streamOpts.validateEvent === "function") {
          if (!streamOpts.validateEvent(frame.data, frame)) {
            continue;
          }
        }
        streamOpts.onEvent?.(frame);
        if (frame.event === "done") {
          streamOpts.onDone?.(frame.data);
        }
      }
      if (failError) {
        streamOpts.onError?.(failError, { userMessage: UI_COPY.feedback.actionRollback });
      }
    })();
    return {
      abort() {
        aborted = true;
      },
      done,
    };
  };
}

// ==================== 1. 阶段一代码防互伤与纯货币金额零误判 ====================
test("1. 代码围栏与行内代码中 $HOME/$10/反斜杠零误伤且 $19.99 纯货币不误判", () => {
  const md = [
    "单价 $19.99，促销从 $19.99 降到 $29.99，预算在 $10 到 $20 之间，另有 US$100。",
    "",
    "行内代码 `$HOME/bin`、`$10`、``echo $HOME && printf '\\n'`` 与 `$$a+b$$` 必须原样保留。",
    "",
    "```bash",
    "export DIR=$HOME/work",
    "echo \"price is $10 and $19.99 and $$not_math$$\"",
    "printf 'escaped \\alpha \\\\ %s\\n' \"$HOME\"",
    "```",
    "",
    "~~~sh",
    "echo $HOME $10 \\beta",
    "~~~",
    "",
    "而真正的行内公式 $E = mc^2$ 与中文紧邻公式已知$x+y=1$必须准确渲染。",
  ].join("\n");

  const stage1 = protectCodeRegions(md);
  assert.equal(stage1.fencedBlocks.length, 2);
  assert.equal(stage1.fencedBlocks[0].fenceChar, "`");
  assert.equal(stage1.fencedBlocks[1].fenceChar, "~");
  assert.equal(stage1.inlineCodes.length, 4);

  const res = renderMarkdownPipeline(md);

  // 代码中的 $HOME、$10、反斜杠与 $$not_math$$ 经 highlight.js 高亮后文本完好保留，且代码区块零 KaTeX/MathML 污染
  const codeBlockHtmlMatches = res.html.match(/<pre class="gem-code-pre">[\s\S]*?<\/pre>/g) || [];
  assert.equal(codeBlockHtmlMatches.length, 2);
  const plainBashCode = codeBlockHtmlMatches[0].replace(/<[^>]+>/g, "");
  const plainShCode = codeBlockHtmlMatches[1].replace(/<[^>]+>/g, "");
  assert.match(codeBlockHtmlMatches[0], /hljs-/);
  assert.doesNotMatch(codeBlockHtmlMatches[0], /<math|katex/);
  assert.doesNotMatch(codeBlockHtmlMatches[1], /<math|katex/);
  assert.match(plainBashCode, /export DIR=\$HOME\/work/);
  assert.match(plainBashCode, /\$10 and \$19\.99 and \$\$not_math\$\$/);
  assert.match(plainBashCode, /escaped \\alpha \\\\ %s\\n/);
  assert.match(plainShCode, /echo \$HOME \$10 \\beta/);
  assert.match(res.html, /<code class="gem-inline-code">\$HOME\/bin<\/code>/);
  assert.match(res.html, /<code class="gem-inline-code">\$10<\/code>/);
  assert.match(res.html, /<code class="gem-inline-code">\$\$a\+b\$\$<\/code>/);

  // 纯货币金额 $19.99 / $29.99 / $10 / $20 / US$100 均保留原文不进入 formulas
  assert.match(res.html, /单价 \$19\.99，促销从 \$19\.99 降到 \$29\.99，预算在 \$10 到 \$20 之间，另有 US\$100/);
  assert.equal(res.formulas.length, 2);
  assert.deepEqual(
    res.formulas.map((f) => f.tex),
    ["E = mc^2", "x+y=1"],
  );

  // 直接校验货币判别纯函数边界
  assert.equal(isLikelyCurrencyExpression("19.99", "单价 $19.99", 3, 9), true);
  assert.equal(isLikelyCurrencyExpression("19.99 降到 ", "$19.99 降到 $29.99", 0, 10), true);
  assert.equal(isLikelyCurrencyExpression("x^2 + y^2 = r^2", "$x^2 + y^2 = r^2$", 0, 16), false);
});

// ==================== 2. 四种 LaTeX 定界符与 MathML 白名单验证 ====================
test("2. 四种 LaTeX 定界符生成 MathML/KaTeX 并通过 DOMPurify 白名单配置", () => {
  const md = [
    "块级双美元：",
    "",
    "$$",
    "\\int_{0}^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}",
    "$$",
    "",
    "块级方括号：",
    "",
    "\\[\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix} = \\sqrt[3]{x_i^2}\\]",
    "",
    "行内美元：$a_1 + b_2 = c^3$，行内圆括号：\\(\\frac{1}{n}\\sum_{i=1}^n x_i\\)。",
  ].join("\n");

  let capturedConfig = null;
  const spySanitizer = (dirtyHtml, config) => {
    capturedConfig = config;
    return sanitizeHtmlAllowlistFallback(dirtyHtml, config);
  };

  const res = renderMarkdownPipeline(md, { sanitizer: spySanitizer });
  assert.equal(res.formulas.length, 4);
  assert.deepEqual(
    res.formulas.map((f) => f.delimiter),
    ["$$", "\\[", "\\(", "$"],
  );
  assert.equal(res.formulas.filter((f) => f.displayMode).length, 2);
  assert.equal(res.formulas.filter((f) => !f.displayMode).length, 2);

  // 验证 MathML 与 KaTeX 完整通过净化保留
  assert.match(res.html, /<math[\s>]/);
  assert.match(res.html, /<semantics>/);
  assert.match(res.html, /<mrow>/);
  assert.match(res.html, /<mfrac>/);
  assert.match(res.html, /<msqrt>/);
  assert.match(res.html, /<mroot>/);
  assert.match(res.html, /<mtable/);
  assert.match(res.html, /<mtr>/);
  assert.match(res.html, /<mtd>/);
  assert.match(res.html, /<annotation encoding="application\/x-tex">/);
  assert.match(res.html, /class="katex"/);

  // 验证注入白名单配置覆盖规范指定的全部 21 个 MathML 标签与 GFM 扩展标签
  assert.ok(capturedConfig, "sanitizer 应收到白名单配置");
  const requiredMathTags = [
    "math", "semantics", "mrow", "mi", "mo", "mn", "msup", "msub", "msubsup",
    "mfrac", "msqrt", "mroot", "mtable", "mtr", "mtd", "mtext", "mspace",
    "mpadded", "mstyle", "annotation",
  ];
  for (const tag of requiredMathTags) {
    assert.ok(
      capturedConfig.ALLOWED_TAGS.includes(tag) && KATEX_MATHML_TAGS.includes(tag),
      `白名单必须包含 MathML 标签 <${tag}>`,
    );
  }
  for (const gfmTag of ["del", "s", "sup", "sub", "details", "summary"]) {
    assert.ok(
      capturedConfig.ALLOWED_TAGS.includes(gfmTag) && capturedConfig.ADD_TAGS.includes(gfmTag),
      `白名单必须显式放行 <${gfmTag}>`,
    );
  }
  assert.ok(capturedConfig.ALLOWED_ATTR.includes("xmlns"));
  assert.ok(capturedConfig.ALLOWED_ATTR.includes("encoding"));
  assert.ok(capturedConfig.ALLOWED_ATTR.includes("viewBox"));
});

// ==================== 3. 流式未闭合代码块与公式平滑降级及闭合无缝升级 ====================
test("3. 未闭合流式代码块与公式平滑降级且闭合瞬间无缝升级，尾端货币不误判", () => {
  // 未闭合围栏代码块（``` 与 ~~~）
  const unclosedFenceMd = "前文\n```js\nconst total = $HOME + $10;";
  const unclosedFenceRes = renderMarkdownPipeline(unclosedFenceMd, { streaming: true });
  assert.equal(unclosedFenceRes.hasUnclosedFence, true);
  assert.match(unclosedFenceRes.html, /data-streaming="true"/);
  assert.match(unclosedFenceRes.html, /\$HOME \+ \$10/);
  assert.doesNotMatch(unclosedFenceRes.html, /<math/);

  // 补齐闭合围栏后升级为完整代码块
  const closedFenceRes = renderMarkdownPipeline(`${unclosedFenceMd}\n\`\`\``, { streaming: true });
  assert.equal(closedFenceRes.hasUnclosedFence, false);
  assert.doesNotMatch(closedFenceRes.html, /data-streaming="true"/);

  // 未闭合块级 $$、\[、行内 \( 与含公式特征的 $
  const unclosedBlockMath = renderMarkdownPipeline("推导：\n$$\\sum_{k=1}^{n} k", { streaming: true });
  assert.equal(unclosedBlockMath.hasUnclosedMath, true);
  assert.match(unclosedBlockMath.html, /data-math-streaming="true"/);

  const upgradedBlockMath = renderMarkdownPipeline("推导：\n$$\\sum_{k=1}^{n} k$$", { streaming: true });
  assert.equal(upgradedBlockMath.hasUnclosedMath, false);
  assert.doesNotMatch(upgradedBlockMath.html, /data-math-streaming="true"/);
  assert.match(upgradedBlockMath.html, /<math[\s>]/);

  const unclosedBracket = renderMarkdownPipeline("矩阵：\\[a + b", { streaming: true });
  assert.equal(unclosedBracket.hasUnclosedMath, true);
  assert.match(unclosedBracket.html, /data-math-streaming="true"/);

  const unclosedInline = renderMarkdownPipeline("公式：$\\frac{1}{2", { streaming: true });
  assert.equal(unclosedInline.hasUnclosedMath, true);
  assert.match(unclosedInline.html, /data-math-streaming="true"/);

  // 尾端纯货币 $19.99 绝对不能触发未闭合流式公式态
  const trailingPrice = renderMarkdownPipeline("当前售价为 $19.99", { streaming: true });
  assert.equal(trailingPrice.hasUnclosedMath, false);
  assert.doesNotMatch(trailingPrice.html, /data-math-streaming="true"/);
  assert.match(trailingPrice.html, /当前售价为 \$19\.99/);
});

// ==================== 4. GFM 完整能力、列对齐表格、换行切换与 CSV/TSV 导出 ====================
test("4. GFM del/sup/sub/details/任务列表/列对齐表格完整保留与代码换行/CSV导出", async () => {
  const md = [
    "包含 ~~删除线~~、<del>旧值</del>、H<sub>2</sub>O、x<sup>2</sup>。",
    "",
    "<details open><summary>查看详细推导</summary>折叠内部说明</details>",
    "",
    "- [x] 已完成任务",
    "- [ ] 待办任务",
    "",
    "| 项目 | 说明 | 价格 |",
    "| :--- | :---: | ---: |",
    "| 苹果, 红富士 | 含 \"引号\" 说明 | 19.99 |",
    "| 香蕉 | 热带水果 | 8.50 |",
  ].join("\n");

  const res = renderMarkdownPipeline(md);
  assert.match(res.html, /<del>删除线<\/del>/);
  assert.match(res.html, /<del>旧值<\/del>/);
  assert.match(res.html, /H<sub>2<\/sub>O/);
  assert.match(res.html, /x<sup>2<\/sup>/);
  assert.match(res.html, /<details[^>]*open[^>]*><summary>查看详细推导<\/summary>/);
  assert.match(res.html, /type="checkbox"/);
  assert.match(res.html, /align="left" data-align="left"/);
  assert.match(res.html, /align="center" data-align="center"/);
  assert.match(res.html, /align="right" data-align="right"/);
  assert.match(res.html, /Copy table/);
  assert.match(res.html, /Export CSV/);
  assert.equal(res.tablesCount, 1);

  // 验证 RFC 4180 CSV 与 TSV 导出（含逗号、双引号、换行与 UTF-8 BOM）
  const headers = ["项目", "说明", "价格"];
  const rows = [
    ["苹果, 红富士", '含 "引号"\n换行说明', "19.99"],
    ["香蕉", "热带水果", "8.50"],
  ];
  const csv = serializeTableToCsv(headers, rows, { includeBom: true });
  assert.ok(csv.startsWith("\uFEFF"), "CSV 应带 UTF-8 BOM");
  assert.match(csv, /"苹果, 红富士","含 ""引号""\n换行说明",19\.99/);

  const tsv = serializeTableToTsv(headers, rows);
  assert.equal(tsv.split("\n")[0], "项目\t说明\t价格");

  // 验证 bindMarkdownInteractions 代码换行切换、代码复制、表格复制与导出 CSV
  const doc = new MockDocument();
  const overlays = createOverlayManager({ doc, win: createMockWin(doc), autoAttach: false });
  const container = doc.createElement("div");

  // 构建代码块 DOM 测试换行切换与复制
  const codeBlock = doc.createElement("div");
  codeBlock.className = "gem-code-block";
  codeBlock.setAttribute("data-code-index", "0");
  codeBlock.setAttribute("data-wrap", "false");
  const wrapBtn = doc.createElement("button");
  wrapBtn.setAttribute("data-action", "toggle-wrap");
  wrapBtn.setAttribute("aria-pressed", "false");
  const wrapSpan = doc.createElement("span");
  wrapSpan.textContent = UI_COPY.streaming.enableWordWrap;
  wrapBtn.appendChild(wrapSpan);
  const copyCodeBtn = doc.createElement("button");
  copyCodeBtn.setAttribute("data-action", "copy-code");
  const pre = doc.createElement("pre");
  const code = doc.createElement("code");
  code.textContent = "echo $HOME $10";
  pre.appendChild(code);
  codeBlock.appendChild(wrapBtn);
  codeBlock.appendChild(copyCodeBtn);
  codeBlock.appendChild(pre);
  container.appendChild(codeBlock);

  // 构建表格 DOM 测试复制表格与导出 CSV
  const tableBlock = doc.createElement("div");
  tableBlock.className = "gem-table-block";
  tableBlock.setAttribute("data-table-index", "0");
  const copyTableBtn = doc.createElement("button");
  copyTableBtn.setAttribute("data-action", "copy-table");
  const exportCsvBtn = doc.createElement("button");
  exportCsvBtn.setAttribute("data-action", "export-csv");
  const tableEl = doc.createElement("table");
  const thead = doc.createElement("thead");
  const headTr = doc.createElement("tr");
  for (const h of headers) {
    const th = doc.createElement("th");
    th.textContent = h;
    headTr.appendChild(th);
  }
  thead.appendChild(headTr);
  const tbody = doc.createElement("tbody");
  const bodyTr = doc.createElement("tr");
  for (const cellVal of rows[0]) {
    const td = doc.createElement("td");
    td.textContent = cellVal;
    bodyTr.appendChild(td);
  }
  tbody.appendChild(bodyTr);
  tableEl.appendChild(thead);
  tableEl.appendChild(tbody);
  tableBlock.appendChild(copyTableBtn);
  tableBlock.appendChild(exportCsvBtn);
  tableBlock.appendChild(tableEl);
  container.appendChild(tableBlock);

  const copiedTexts = [];
  const downloads = [];
  const cleanup = bindMarkdownInteractions(container, {
    doc,
    overlays,
    copyToClipboard: async (txt) => {
      copiedTexts.push(txt);
    },
    triggerDownload: (content, filename) => {
      downloads.push({ content, filename });
    },
  });

  // 切换自动换行：开启 -> 关闭
  wrapBtn.click();
  assert.equal(codeBlock.getAttribute("data-wrap"), "true");
  assert.equal(codeBlock.classList.contains("is-wrapped"), true);
  assert.equal(wrapSpan.textContent, UI_COPY.streaming.disableWordWrap);

  wrapBtn.click();
  assert.equal(codeBlock.getAttribute("data-wrap"), "false");
  assert.equal(codeBlock.classList.contains("is-wrapped"), false);
  assert.equal(wrapSpan.textContent, UI_COPY.streaming.enableWordWrap);

  copyCodeBtn.click();
  copyTableBtn.click();
  exportCsvBtn.click();
  await Promise.resolve();

  assert.equal(copiedTexts[0], "echo $HOME $10");
  assert.match(copiedTexts[1], /项目\t说明\t价格/);
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].filename, "gemini-table-1.csv");
  assert.ok(downloads[0].content.startsWith("\uFEFF"));
  assert.ok(
    overlays.getActiveToasts().some((t) => t.message === RENDER_EXTENDED_COPY.csvExported),
  );

  cleanup();
  overlays.destroy();
});

// ==================== 5. XSS 安全净化全剥离 ====================
test("5. XSS 载荷（script/onerror/javascript:/实体混淆/危险style/KaTeX \\href）全部剥离", () => {
  const xssMd = [
    '<script>alert("xss")</script>',
    '<img src="x" onerror="alert(1)">',
    '<svg onload="alert(2)"><path d="M0 0"></path></svg>',
    '<a href="javascript:alert(3)">恶意链接</a>',
    '<a href="&#106;&#97;vascript:alert(4)">实体混淆链接</a>',
    "[Markdown 恶意链接](javascript:alert(5))",
    '<details open ontoggle="alert(6)"><summary>合法折叠</summary><del>安全删除线</del></details>',
    '<span style="background:url(javascript:alert(7));color:red">危险样式</span>',
    '<iframe src="https://evil.example"></iframe>',
  ].join("\n\n");

  const html = renderMarkdown(xssMd);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<iframe/i);
  assert.doesNotMatch(html, /\bonerror\s*=/i);
  assert.doesNotMatch(html, /\bonload\s*=/i);
  assert.doesNotMatch(html, /\bontoggle\s*=/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /alert\(/i);
  assert.doesNotMatch(html, /url\(/i);

  // KaTeX trust:false 必须彻底阻断 \href{javascript:...} 生成任何 <a> 或 href 属性，同时保留合法数学项
  const katexHrefHtml = renderMarkdown("$\\href{javascript:alert(8)}{公式恶意链接} + x^2$");
  assert.doesNotMatch(katexHrefHtml, /<a[\s>]/i);
  assert.doesNotMatch(katexHrefHtml, /\bhref\s*=/i);
  assert.match(katexHrefHtml, /<math[\s>]/);

  // 同时合法标签完好保留
  assert.match(html, /<details[^>]*open[^>]*><summary>合法折叠<\/summary><del>安全删除线<\/del><\/details>/);
});

// ==================== 6. 引用角标、来源抽屉、四类富卡片与深度研究计划审批卡 ====================
test("6. 引用抽屉联动高亮、四类富卡片与深度研究计划审批卡（开始/调整/取消）", () => {
  const doc = new MockDocument();
  const citations = [
    {
      index: 1,
      title: "Google DeepMind 技术报告",
      url: "https://deepmind.google/report",
      domain: "deepmind.google",
      snippet: "架构与评测摘要",
      faviconUrl: "https://deepmind.google/favicon.ico",
    },
    {
      index: 2,
      title: "恶意链接引用应剔除 href",
      url: "javascript:alert(1)",
      domain: "bad.example",
      snippet: "只留文本",
    },
  ];

  const drawer = createCitationsDrawer({ citations, doc });
  assert.equal(drawer.getState().expanded, false);
  const toggleBtn = drawer.element.querySelector(".gem-citations-toggle");
  assert.match(toggleBtn.textContent, /Sources \(2\)/);

  // 模拟点击正文内联角标 [1] 展开并定位高亮
  assert.equal(drawer.focusCitation(1), true);
  assert.equal(drawer.getState().expanded, true);
  assert.equal(drawer.getState().highlightedIndex, 1);
  const card1 = drawer.element.querySelector('[data-citation-index="1"]');
  const card2 = drawer.element.querySelector('[data-citation-index="2"]');
  assert.equal(card1.classList.contains("is-highlighted"), true);
  assert.equal(card1.scrolledIntoView, true);
  assert.equal(card2.getAttribute("href"), null, "非法 javascript: 引用必须剥离 href");

  // 四类富卡片（YouTube / Maps / Workspace / Web）
  const strip = createRichCardsStrip({
    doc,
    cards: [
      {
        type: "youtube",
        title: "Gemini 架构演示",
        url: "https://www.youtube.com/watch?v=abc",
        thumbnailUrl: "https://i.ytimg.com/vi/abc/hqdefault.jpg",
        meta: { channel: "Google", duration: "12:34" },
      },
      {
        type: "maps",
        title: "Googleplex",
        url: "https://maps.google.com/?q=Googleplex",
        meta: { rating: "4.7", address: "1600 Amphitheatre Pkwy" },
      },
      {
        type: "workspace",
        title: "2026 产品规划.docx",
        url: "https://docs.google.com/document/d/1",
        meta: { app: "Google Drive", owner: "产品团队" },
      },
      {
        type: "web",
        title: "安全过滤的网页卡片",
        subtitle: "摘要内容",
        url: "javascript:alert(9)",
      },
    ],
  });
  assert.equal(strip.getCards().length, 4);
  assert.ok(strip.element.querySelector(".gem-rc-youtube"));
  assert.ok(strip.element.querySelector(".gem-rc-maps"));
  assert.ok(strip.element.querySelector(".gem-rc-workspace"));
  const webCard = strip.element.querySelector(".gem-rc-web");
  assert.equal(webCard.getAttribute("href"), null);

  // 深度研究交互式计划审批卡
  const receivedActions = [];
  const planCard = createResearchPlanCard({
    doc,
    plan: {
      status: "pending_approval",
      title: "量子计算商业化进展研究",
      steps: ["检索近两年主流路线论文", "对比超导与离子阱指标"],
      sourcesCount: 18,
    },
    onApproveResearch: (payload) => receivedActions.push(payload),
  });
  assert.match(planCard.element.textContent, /18/);
  assert.match(planCard.element.textContent, /Start research/);
  assert.match(planCard.element.textContent, /Edit research plan/);
  assert.match(planCard.element.textContent, /Cancel research/);

  // 调整研究计划 -> 取消编辑（零请求）-> 再编辑并保存提交
  planCard.enterEditMode();
  assert.equal(planCard.getState().editing, true);
  planCard.cancelEditMode();
  assert.equal(planCard.getState().editing, false);
  assert.equal(receivedActions.length, 0);

  planCard.enterEditMode();
  planCard.submitEditedPlan("1. 检索最新论文\n2. 补充产业落地案例");
  assert.equal(receivedActions.length, 1);
  assert.equal(receivedActions[0].action, "edit");
  assert.deepEqual(receivedActions[0].editedPlan.steps, [
    "检索最新论文",
    "补充产业落地案例",
  ]);

  // 点击开始研究与取消研究
  planCard.element.querySelector('[data-research-action="start"]').click();
  planCard.element.querySelector('[data-research-action="cancel"]').click();
  assert.deepEqual(
    receivedActions.map((a) => a.action),
    ["edit", "start", "cancel"],
  );

  drawer.destroy();
  strip.destroy();
  planCard.destroy();
});

// ==================== 7. 轮次完整渲染、M08 联动、Canvas 解耦、思考秒表与 TTS ====================
test("7. 用户/模型轮次渲染、M08 画廊缩略图、Canvas onOpenCanvas 解耦与 Web Speech TTS", async () => {
  const doc = new MockDocument();
  const win = createMockWin(doc);
  const store = createAppStore({ initialState: { user: { id: "u1", role: "user" }, cid: "c1" } });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });

  const openedCanvases = [];
  const spokenUtterances = [];
  let cancelCount = 0;

  class MockUtterance {
    constructor(text) {
      this.text = text;
      this.lang = "";
      this.onend = null;
      this.onerror = null;
    }
  }
  const mockSpeech = {
    speak(u) {
      spokenUtterances.push(u);
    },
    cancel() {
      cancelCount += 1;
    },
  };

  let editApiCalls = 0;
  const mockApi = {
    editTurn(cid, turnIdx, body, streamOpts) {
      editApiCalls += 1;
      return createImmediateSseHandle([
        {
          event: "delta",
          data: { userId: "u1", cid, requestId: body.requestId, delta: "新分支回答" },
        },
        {
          event: "done",
          data: {
            userId: "u1",
            cid,
            requestId: body.requestId,
            turn: { turnIndex: turnIdx + 1, role: "model", markdown: "新分支回答" },
          },
        },
      ])(streamOpts);
    },
  };

  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const renderer = createTurnRenderer({
    container,
    cid: "c1",
    store,
    overlays,
    api: mockApi,
    doc,
    win,
    speechSynthesisImpl: mockSpeech,
    SpeechSynthesisUtteranceCtor: MockUtterance,
    onOpenCanvas: (canvas, ctx) => openedCanvases.push({ canvas, ctx }),
    turns: [
      {
        turnIndex: 0,
        role: "user",
        markdown: "请分析这两张图和这份报告",
        userAttachments: [
          {
            mediaId: "uimg1",
            kind: "image",
            name: "chart.png",
            mimeType: "image/png",
            size: 12345,
            streamUrl: "/api/gemini/media/tok_img_1",
          },
          {
            mediaId: "ufile1",
            kind: "file",
            name: "quarterly.pdf",
            mimeType: "application/pdf",
            size: 204800,
            streamUrl: "/api/gemini/media/tok_pdf_1",
          },
        ],
      },
      {
        turnIndex: 1,
        role: "model",
        markdown: "分析完成，结果见公式 $a^2+b^2=c^2$ [1]。",
        thinking: { text: "先核对图表坐标", durationSec: 3.5, isThinking: true },
        citations: [{ index: 1, title: "来源文档", url: "https://example.com/doc" }],
        media: [
          {
            mediaId: "mimg1",
            kind: "image",
            streamUrl: "/api/gemini/media/tok_model_1",
            alt: "生成示意图",
          },
        ],
        canvases: [
          {
            canvasId: "cv1",
            title: "交互式图表",
            language: "html",
            kind: "code",
            content: "<div>chart</div>",
            isInteractive: true,
            openable: true,
          },
        ],
        drafts: { activeIndex: 0, totalCount: 2, canSwitch: true },
        feedbackState: "none",
      },
      {
        turnIndex: 2,
        role: "user",
        markdown: "旧分支后续追问",
      },
    ],
  });

  // 校验用户附件拆分与 M08 缩略图、文件胶囊渲染
  const parts = partitionUserAttachments(renderer.getTurns()[0].userAttachments);
  assert.equal(parts.imageAttachments.length, 1);
  assert.equal(parts.fileAttachments.length, 1);
  assert.ok(container.querySelector(".gem-user-media-strip"), "用户上传图片应经 M08 画廊缩略图渲染");
  assert.ok(container.querySelector(".gem-user-file-pill"), "非图文件应渲染文件胶囊");
  assert.ok(container.querySelector(".gem-mg-root"), "模型媒体应经 M08 createMediaGallery 渲染");

  // 校验思考秒表已启动，且结束后清零
  assert.equal(renderer.getState().activeThinkingTimersCount, 1);

  // Canvas removed: historical canvases render no chip/inline card, no callback
  assert.equal(container.querySelector('[data-turn-action="open-canvas"]'), null);
  assert.equal(container.querySelector(".gem-canvas-chip"), null);
  assert.equal(container.querySelector(".gem-canvas-chip-list"), null);
  assert.equal(container.querySelector(".gem-inline-canvas"), null);
  assert.equal(openedCanvases.length, 0);

  // Web Speech TTS 朗读 -> 停止切换
  const startTts = renderer.toggleReadAloud(1);
  assert.equal(startTts.ok, true);
  assert.equal(startTts.speaking, true);
  assert.equal(spokenUtterances.length, 1);
  assert.match(spokenUtterances[0].text, /分析完成/);
  assert.equal(extractSpeakableText("```js\ncode()\n```\n正文 **高亮**"), "正文 高亮");

  const stopTts = renderer.toggleReadAloud(1);
  assert.equal(stopTts.speaking, false);
  assert.ok(cancelCount >= 2);

  // 五档风格菜单受 M07 overlayManager 托管（POPOVER 300）并支持 Escape 收起
  assert.equal(MODIFY_STYLE_OPTIONS.length, 5);
  assert.equal(renderer.openModifyMenu(1), true);
  assert.equal(overlays.has(MODIFY_POPOVER_OVERLAY_ID), true);
  assert.equal(overlays.getTop().type, OVERLAY_TYPES.POPOVER);
  win.dispatchKeydown("Escape");
  await Promise.resolve();
  assert.equal(overlays.has(MODIFY_POPOVER_OVERLAY_ID), false);
  assert.equal(renderer.getState().modifyMenuOpen, false);

  // 就地编辑点击“取消”：免拦零网络请求
  assert.equal(renderer.openUserEdit(0), true);
  assert.equal(renderer.cancelUserEdit(0), true);
  assert.equal(editApiCalls, 0);

  // 就地编辑点击“保存并重新生成”：分支截断旧后续轮次，绝不追加重复轮次
  const editResult = await renderer.submitUserEdit(0, "改写后的新问题");
  assert.equal(editResult.ok, true);
  assert.equal(editApiCalls, 1);
  const afterTurns = renderer.getTurns();
  assert.equal(afterTurns.length, 2, "旧分支后续 turnIndex=2 必须被截断而非追加重复轮次");
  assert.equal(afterTurns[0].markdown, "改写后的新问题");
  assert.equal(afterTurns[1].markdown, "新分支回答");

  // destroy 释放全部定时器、TTS 与 M08 资源
  renderer.destroy();
  assert.equal(renderer.getState().activeThinkingTimersCount, 0);
  overlays.destroy();
});

// ==================== 8. 真实上游写动作失败原子回滚、点赞撤销、分享范围与三元组防串台 ====================
test("8. 上游写动作失败原子回滚、点赞撤销 none、分享可见范围与三元组防串台", async () => {
  const doc = new MockDocument();
  const win = createMockWin(doc);
  const store = createAppStore({ initialState: { user: { id: "u1", role: "user" }, cid: "c1" } });
  const overlays = createOverlayManager({ doc, win, autoAttach: true });
  const copied = [];

  const feedbackCalls = [];
  let failNextFeedback = false;
  const shareCalls = [];
  let failNextShare = false;

  const mockApi = {
    editTurn: () => createImmediateSseHandle([], { failError: new Error("EDIT_FAIL") })(),
    regenerateTurn: (cid, idx, body, opts) =>
      createImmediateSseHandle([], { failError: new Error("REDO_FAIL") })(opts),
    modifyTurn: (cid, idx, body, opts) =>
      createImmediateSseHandle([], { failError: new Error("MOD_FAIL") })(opts),
    switchDraft: async () => {
      throw new Error("DRAFT_FAIL");
    },
    submitFeedback: async (cid, turnIdx, { rating }) => {
      feedbackCalls.push({ cid, turnIdx, rating });
      if (failNextFeedback) throw new Error("FEEDBACK_FAIL");
      return { ok: true, rating };
    },
    shareConversation: async (cid, { mode }) => {
      shareCalls.push({ cid, mode });
      if (failNextShare) throw new Error("SHARE_FAIL");
      return {
        ok: true,
        url:
          mode === "internal_link"
            ? "https://gemini.example.com/#chat/c1"
            : "https://g.co/gemini/share/pub123",
      };
    },
    approveResearchPlan: (cid, body, opts) =>
      createImmediateSseHandle([], { failError: new Error("RESEARCH_FAIL") })(opts),
  };

  const renderer = createTurnRenderer({
    cid: "c1",
    store,
    overlays,
    api: mockApi,
    doc,
    win,
    copyToClipboard: async (txt) => copied.push(txt),
    turns: [
      { turnIndex: 0, role: "user", markdown: "原始提问" },
      {
        turnIndex: 1,
        role: "model",
        markdown: "原始模型回复",
        drafts: { activeIndex: 0, totalCount: 3, canSwitch: true },
        feedbackState: "none",
        deepResearchPlan: {
          status: "pending_approval",
          title: "研究计划",
          steps: ["步骤一"],
          sourcesCount: 5,
        },
      },
    ],
  });

  // 8.1 editTurn 失败原子回滚
  const rEdit = await renderer.submitUserEdit(0, "改写但失败");
  assert.equal(rEdit.ok, false);
  assert.equal(rEdit.rolledBack, true);
  assert.equal(renderer.getTurns()[0].markdown, "原始提问");
  assert.equal(renderer.getTurns()[1].markdown, "原始模型回复");

  // 8.2 regenerateTurn 失败原子回滚
  const rRedo = await renderer.regenerateTurn(1);
  assert.equal(rRedo.ok, false);
  assert.equal(rRedo.rolledBack, true);
  assert.equal(renderer.getTurns()[1].markdown, "原始模型回复");

  // 8.3 switchDraft 失败原子回滚
  const rDraft = await renderer.switchDraft(1, 2);
  assert.equal(rDraft.ok, false);
  assert.equal(rDraft.rolledBack, true);
  assert.equal(renderer.getTurns()[1].drafts.activeIndex, 0);

  // 8.4 modifyTurn 失败原子回滚
  const rMod = await renderer.modifyTurn(1, "shorter");
  assert.equal(rMod.ok, false);
  assert.equal(rMod.rolledBack, true);
  assert.equal(renderer.getTurns()[1].markdown, "原始模型回复");

  // 8.5 approveResearchPlan 失败原子回滚
  const rPlan = await renderer.approveResearch(1, { action: "start" });
  assert.equal(rPlan.ok, false);
  assert.equal(rPlan.rolledBack, true);
  assert.equal(renderer.getTurns()[1].deepResearchPlan.status, "pending_approval");

  // 确认回滚轻提示准确
  assert.ok(
    overlays.getActiveToasts().some((t) => t.message === UI_COPY.feedback.actionRollback),
  );

  // 8.6 点赞 -> 再次点击撤销回 none -> 失败时回滚
  const fb1 = await renderer.toggleFeedback(1, "up");
  assert.equal(fb1.ok, true);
  assert.equal(fb1.rating, "up");
  assert.equal(renderer.getTurns()[1].feedbackState, "up");

  const fb2 = await renderer.toggleFeedback(1, "up");
  assert.equal(fb2.ok, true);
  assert.equal(fb2.rating, "none");
  assert.equal(renderer.getTurns()[1].feedbackState, "none");
  assert.ok(
    overlays.getActiveToasts().some((t) => t.message === UI_COPY.streaming.feedbackReverted),
  );

  failNextFeedback = true;
  const fb3 = await renderer.toggleFeedback(1, "down");
  assert.equal(fb3.ok, false);
  assert.equal(fb3.rolledBack, true);
  assert.equal(renderer.getTurns()[1].feedbackState, "none");
  assert.deepEqual(
    feedbackCalls.map((c) => c.rating),
    ["up", "none", "down"],
  );

  // 8.7 分享弹窗区分“站内登录成员可见”与“公开链接任何人可查看”，受 overlayManager 托管
  assert.equal(SHARE_MODE_OPTIONS.length, 2);
  assert.equal(renderer.openShareModal(1), true);
  assert.equal(overlays.has(SHARE_MODAL_OVERLAY_ID), true);
  assert.equal(overlays.getTop().type, OVERLAY_TYPES.MODAL);
  const modalBackdrop = doc.body.querySelector(".gem-share-backdrop");
  assert.match(modalBackdrop.textContent, /Visible to signed-in members/);
  assert.match(modalBackdrop.textContent, /Anyone with the public link can view/);

  const sh1 = await renderer.executeShare("internal_link");
  assert.equal(sh1.ok, true);
  assert.equal(sh1.copied, true);
  assert.equal(copied[0], "https://gemini.example.com/#chat/c1");
  assert.ok(overlays.getActiveToasts().some((t) => t.message === UI_COPY.streaming.linkCopied));

  const sh2 = await renderer.executeShare("upstream_public");
  assert.equal(sh2.ok, true);
  assert.equal(copied[1], "https://g.co/gemini/share/pub123");

  failNextShare = true;
  const sh3 = await renderer.executeShare("upstream_public");
  assert.equal(sh3.ok, false);
  assert.equal(sh3.rolledBack, true);
  assert.deepEqual(
    shareCalls.map((c) => c.mode),
    ["internal_link", "upstream_public", "upstream_public"],
  );

  // 按 Escape 收起分享弹窗
  win.dispatchKeydown("Escape");
  await Promise.resolve();
  assert.equal(overlays.has(SHARE_MODAL_OVERLAY_ID), false);

  // 8.8 流事件三元组 { userId, cid, requestId } 失配静默丢弃防串台
  store.beginStream({ userId: "u1", cid: "c1", requestId: "req-valid" });
  assert.equal(
    renderer.applyStreamEvent(1, "delta", { userId: "u2", cid: "c1", requestId: "req-valid", delta: "越权" }),
    false,
  );
  assert.equal(
    renderer.applyStreamEvent(1, "delta", { userId: "u1", cid: "c2", requestId: "req-valid", delta: "串会话" }),
    false,
  );
  assert.equal(
    renderer.applyStreamEvent(1, "delta", { userId: "u1", cid: "c1", requestId: "req-other", delta: "串请求" }),
    false,
  );
  assert.equal(renderer.getTurns()[1].markdown, "原始模型回复");

  assert.equal(
    renderer.applyStreamEvent(1, "delta", { userId: "u1", cid: "c1", requestId: "req-valid", delta: "（增量）" }),
    true,
  );
  assert.equal(renderer.getTurns()[1].markdown, "原始模型回复（增量）");

  renderer.destroy();
  overlays.destroy();
});

// ==================== 9. 静态合规守卫 ====================
test("9. 静态合规校验：零直接 import M10、零全局 Escape 监听、零原生弹窗与样式完整", () => {
  const sourceFiles = [
    path.join(WEB_ROOT, "src/render/markdown-katex.js"),
    path.join(WEB_ROOT, "src/render/rich-cards.js"),
    path.join(WEB_ROOT, "src/render/turn-renderer.js"),
  ];

  for (const filePath of sourceFiles) {
    const code = fs.readFileSync(filePath, "utf8");
    const rel = path.relative(WEB_ROOT, filePath);

    // 严禁直接 import M10
    assert.doesNotMatch(
      code,
      /import\s+[\s\S]*?from\s+["'][^"']*(?:canvas-drawer|genui-sandbox)[^"']*["']/,
      `${rel} 严禁直接 import M10`,
    );

    // 严禁注册全局 window/document keydown / Escape 监听
    assert.doesNotMatch(
      code,
      /(?:window|document|win|doc)\s*\.\s*addEventListener\s*\(\s*["']keydown["']/,
      `${rel} 严禁注册全局 keydown 监听`,
    );

    // 严禁 beforeunload 与原生 alert/confirm/prompt
    assert.doesNotMatch(code, /\bonbeforeunload\b|addEventListener\s*\(\s*["']beforeunload["']/, `${rel} 严禁 beforeunload`);
    assert.doesNotMatch(
      code,
      /(?:window|globalThis)\s*\.\s*(?:alert|confirm|prompt)\s*\(|\b(?<!\.)(?:alert|confirm|prompt)\s*\(/,
      `${rel} 严禁调用原生 alert/confirm/prompt`,
    );

    // 严禁残留 TODO / FIXME 空壳桩
    assert.doesNotMatch(code, /\b(?:TODO|FIXME)\b/, `${rel} 严禁留存 TODO/FIXME`);

    // 严禁旧外部中转或 base64 inlineFiles 残留
    assert.doesNotMatch(code, /inlineFiles|gemini-relay\.inc\.re|fileToBase64/, `${rel} 严禁残留旧中转逻辑`);
  }

  // 校验 render.css 关键样式契约
  const css = fs.readFileSync(path.join(WEB_ROOT, "src/styles/render.css"), "utf8");
  assert.match(css, /html\.dark\b/, "render.css 须包含 Luminous 深色样式");
  assert.match(css, /\.gem-code-block\.is-wrapped\b/, "render.css 须包含代码块自动换行样式");
  assert.match(css, /data-align="center"/, "render.css 须包含列对齐表格样式");
  assert.match(css, /\.gem-citations-drawer\b/, "render.css 须包含引用来源抽屉样式");
  assert.match(css, /\.gem-research-card\b/, "render.css 须包含深度研究审批卡样式");
  assert.match(css, /\.gem-modify-popover[\s\S]*?z-index:\s*80\b/, "风格弹出菜单 z-index 须为 80");
  assert.match(css, /\.gem-share-backdrop[\s\S]*?z-index:\s*120\b/, "分享模态框 z-index 须为 120");
  assert.match(css, /\.gem-think-pulse\[hidden\][\s\S]*?display:\s*none/, "思考脉动指示点须支持 hidden 隐藏");
  assert.match(css, /\.gem-share-result\[hidden\][\s\S]*?display:\s*none/, "分享结果区域须支持 hidden 隐藏");
});

// ==================== 10. 同行货币与公式混排高强度回归 ====================
test("10. 同行货币金额与真实公式零误吞、零 katex-error 且合法数字起始公式完整生成 MathML", () => {
  const mixedCases = [
    {
      input: "Price: $19.99; formula: $E=mc^2$",
      expectedTex: ["E=mc^2"],
      literalParts: ["$19.99"],
    },
    {
      input: "It costs $19.99 (see $x^2$).",
      expectedTex: ["x^2"],
      literalParts: ["$19.99"],
    },
    {
      input: "Total $19.99, then $a+b=c$",
      expectedTex: ["a+b=c"],
      literalParts: ["$19.99"],
    },
    {
      input: "原价 $19.99 现价 $29.99，满足 $y = ax + b$",
      expectedTex: ["y = ax + b"],
      literalParts: ["$19.99", "$29.99"],
    },
    {
      input: "$19.99/mo vs $99.99/yr",
      expectedTex: [],
      literalParts: ["$19.99/mo", "$99.99/yr"],
    },
    {
      input: "$19.99/mo vs $x^2$",
      expectedTex: ["x^2"],
      literalParts: ["$19.99/mo"],
    },
    {
      input: "Buy for $1,200.50 USD and solve $x+1=2$",
      expectedTex: ["x+1=2"],
      literalParts: ["$1,200.50 USD"],
    },
    {
      input: "Cost is $10.00. Let $f(x) = x^2$.",
      expectedTex: ["f(x) = x^2"],
      literalParts: ["$10.00."],
    },
    {
      input: "Price $50k and $x^2$",
      expectedTex: ["x^2"],
      literalParts: ["$50k"],
    },
    {
      input: "Price $100M, formula $a+b=c$",
      expectedTex: ["a+b=c"],
      literalParts: ["$100M,"],
    },
    {
      input: "Only $19.99 ($x = 1$)",
      expectedTex: ["x = 1"],
      literalParts: ["$19.99"],
    },
    {
      input: "Only $19.99($x = 1$)",
      expectedTex: ["x = 1"],
      literalParts: ["$19.99("],
    },
    {
      input: "Buy $19.99 or $29.99; then $E=mc^2$",
      expectedTex: ["E=mc^2"],
      literalParts: ["$19.99", "$29.99;"],
    },
    {
      input: "$5 + $10 = $15",
      expectedTex: [],
      literalParts: ["$5 + $10 = $15"],
    },
    {
      input: "| Item | Price | Formula |\n| :--- | :---: | ---: |\n| Pro | $19.99 | $E=mc^2$ |",
      expectedTex: ["E=mc^2"],
      literalParts: ["$19.99"],
    },
  ];

  for (const tc of mixedCases) {
    for (const streaming of [false, true]) {
      const res = renderMarkdownPipeline(tc.input, { streaming });
      assert.doesNotMatch(
        res.html,
        /katex-error/i,
        `严禁生成 katex-error（streaming=${streaming}）：${tc.input}`,
      );
      assert.deepEqual(
        res.formulas.map((f) => f.tex),
        tc.expectedTex,
        `公式提取必须精确匹配（streaming=${streaming}）：${tc.input}`,
      );
      if (tc.expectedTex.length > 0) {
        assert.match(res.html, /<math[\s>]/, `真实公式必须生成 MathML：${tc.input}`);
      } else {
        assert.doesNotMatch(res.html, /<math[\s>]/, `纯货币文本不得生成 MathML：${tc.input}`);
      }
      for (const lit of tc.literalParts) {
        assert.ok(
          res.html.includes(lit),
          `货币原文 "${lit}" 必须完整保留：${tc.input} -> ${res.html}`,
        );
      }
    }
  }

  // 合法数字起始数学公式不得被误杀，均须准确生成 MathML 且零 katex-error
  const validDigitMathCases = [
    { input: "$1+1=2$", tex: "1+1=2" },
    { input: "$5 + 10 = 15$", tex: "5 + 10 = 15" },
    { input: "$19.99 + 0.01 = 20.00$", tex: "19.99 + 0.01 = 20.00" },
    { input: "$10 + x = 20$", tex: "10 + x = 20" },
    { input: "$3.14 r^2$", tex: "3.14 r^2" },
    { input: "$0.5\\pi$", tex: "0.5\\pi" },
    { input: "$10\\text{ m}$", tex: "10\\text{ m}" },
    { input: "$1/2$", tex: "1/2" },
    { input: "$10/x$", tex: "10/x" },
    { input: "$1, 2, 3$", tex: "1, 2, 3" },
    { input: "$2(x+1)$", tex: "2(x+1)" },
    { input: "$2(xy+1)$", tex: "2(xy+1)" },
    { input: "$5+ 10 = 15$", tex: "5+ 10 = 15" },
    { input: "$3.14159 + x$", tex: "3.14159 + x" },
  ];

  for (const vc of validDigitMathCases) {
    const res = renderMarkdownPipeline(vc.input, { streaming: false });
    assert.doesNotMatch(res.html, /katex-error/i, `合法公式不得报错：${vc.input}`);
    assert.deepEqual(res.formulas.map((f) => f.tex), [vc.tex], `合法公式须被识别：${vc.input}`);
    assert.match(res.html, /<math[\s>]/, `合法公式须生成 MathML：${vc.input}`);
  }

  // 转义美元符 \$19.99 与 \$5 + x = 10 不得被解析为公式
  for (const escaped of ["\\$19.99", "\\$5 + x = 10"]) {
    const res = renderMarkdownPipeline(escaped, { streaming: false });
    assert.equal(res.formulas.length, 0, `转义美元符不得进入 formulas：${escaped}`);
    assert.doesNotMatch(res.html, /<math[\s>]|katex-error/i);
  }

  // 直接单元测试双铁律辅助函数与朗读文本提取
  assert.equal(isStartingCurrencyDollar("Price: $19.99; formula: $E=mc^2$", 7), true);
  assert.equal(isStartingCurrencyDollar("$19.99/mo vs $99.99/yr", 0), true);
  assert.equal(isStartingCurrencyDollar("$1,200.50 USD", 0), true);
  assert.equal(isStartingCurrencyDollar("$19.99 + 0.01 = 20.00$", 0), false);
  assert.equal(isStartingCurrencyDollar("$1, 2, 3$", 0), false);
  assert.equal(isStartingCurrencyDollar("$2(x+1)$", 0), false);
  assert.equal(
    isLikelyCurrencyExpression("19.99; formula: $E=mc^2", "Price: $19.99; formula: $E=mc^2$", 7, 31),
    true,
  );
  assert.equal(
    extractSpeakableText("Price: $19.99; formula: $E=mc^2$"),
    "Price: $19.99; formula: E=mc^2",
  );
});

// ==================== 11. 逐片/逐字符流式前缀递进一致性与边界守卫 ====================
test("11. 逐字符流式前缀递进渲染一致性（零跳过净化、零货币误判、零未闭合报错、终态等价）", () => {
  const streamingSamples = [
    "Price: $19.99; formula: $E=mc^2$",
    "It costs $19.99 (see $x^2$).",
    "Total $19.99, then $a+b=c$",
    "原价 $19.99 现价 $29.99，满足 $y = ax + b$",
    "$19.99/mo vs $99.99/yr",
    "$19.99/mo vs $x^2$",
    "Price: $19.99/mo (x = 1)",
    "推导：\n$$\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}$$\n说明：\\[a^2+b^2=c^2\\] 与 \\(x+y=z\\)",
    "```bash\necho $HOME $19.99\n```\n单价 $19.99 公式 $E=mc^2$",
  ];

  for (const sample of streamingSamples) {
    let sanitizeCount = 0;
    const spySanitizer = (dirtyHtml, cfg) => {
      sanitizeCount += 1;
      return sanitizeHtmlAllowlistFallback(dirtyHtml, cfg);
    };

    let lastStreamResult = null;
    for (let k = 1; k <= sample.length; k += 1) {
      const prefix = sample.slice(0, k);
      const res = renderMarkdownPipeline(prefix, {
        streaming: true,
        sanitizer: spySanitizer,
      });
      lastStreamResult = res;

      assert.doesNotMatch(
        res.html,
        /katex-error/i,
        `流式前缀 k=${k} 严禁产生 katex-error：${JSON.stringify(prefix)}`,
      );
      for (const fm of res.formulas) {
        assert.doesNotMatch(
          fm.tex,
          /^(?:19\.99|29\.99|99\.99)/,
          `流式前缀 k=${k} 货币金额严禁被误判为公式：${JSON.stringify(prefix)} -> ${fm.tex}`,
        );
      }
    }

    assert.equal(
      sanitizeCount,
      sample.length,
      `每一流式前缀均须经过阶段四安全净化（不得存在跳过净化的快路径）：${sample}`,
    );

    const finalNonStreaming = renderMarkdownPipeline(sample, {
      streaming: false,
      sanitizer: sanitizeHtmlAllowlistFallback,
    });
    assert.equal(
      lastStreamResult.html,
      finalNonStreaming.html,
      `完整终态流式输出必须与 streaming:false 严格一致：${sample}`,
    );
  }

  // 边界 1：非流式模式下孤立反引号不得误吞后续公式，也不得带 data-streaming="true"
  const orphanTick = renderMarkdownPipeline("孤立反引号 ` 之后有公式 $E=mc^2$", {
    streaming: false,
  });
  assert.doesNotMatch(orphanTick.html, /data-streaming="true"/);
  assert.deepEqual(orphanTick.formulas.map((f) => f.tex), ["E=mc^2"]);
  assert.match(orphanTick.html, /<math[\s>]/);

  // 边界 2：行首同行闭合波浪号 ~~~strike~~~ 不得被误判为代码块围栏
  const tildeStrike = renderMarkdownPipeline("~~~已划掉文本~~~ 与公式 $x^2$", {
    streaming: false,
  });
  assert.equal(tildeStrike.codeBlocks.length, 0);
  assert.doesNotMatch(tildeStrike.html, /gem-code-block/);
  assert.doesNotMatch(tildeStrike.html, /<pre[\s>]/);
  assert.match(tildeStrike.html, /<del>已划掉文本<\/del>/);
  assert.deepEqual(tildeStrike.formulas.map((f) => f.tex), ["x^2"]);

  // 边界 2b：普通 ~~text~~ 与行中 ~~~text~~~ 均渲染 <del>，代码内 ~~~ 保持字面
  const plainStrike = renderMarkdownPipeline("~~text~~ and ~~~mid~~~ end", {
    streaming: false,
  });
  assert.match(plainStrike.html, /<del>text<\/del>/);
  assert.match(plainStrike.html, /<del>mid<\/del>/);
  const codeStrike = renderMarkdownPipeline("`~~~keep~~~` code", { streaming: false });
  assert.match(codeStrike.html, /~~~keep~~~/);
  assert.doesNotMatch(codeStrike.html, /<del>/);

  // 边界 3：未闭合 \( 不得跨空行 \n\n 吞并下一段落
  const crossParaParen = extractAndRenderLatex("第一段未闭合 \\(a+b\n\n第二段正文 \\) 结束", {
    streaming: false,
  });
  assert.equal(crossParaParen.formulas.length, 0);

  // 边界 4：流式公式内含合法转义 \$ 时仍平滑进入流式预览
  const escapedDollarStreaming = renderMarkdownPipeline("公式：$\\text{\\$10} + x^2", {
    streaming: true,
  });
  assert.equal(escapedDollarStreaming.hasUnclosedMath, true);
  assert.match(escapedDollarStreaming.html, /data-math-streaming="true"/);
  assert.doesNotMatch(escapedDollarStreaming.html, /katex-error/i);
});

// ==================== 12. turn-renderer 流式四阶段净化、思考框实时创建更新与停止态守卫 ====================
test("12. turn-renderer 统一四阶段流式净化、乐观流式思考框实时更新、停止态平滑保留与引用词库对齐", async () => {
  const doc = new MockDocument();
  const win = createMockWin(doc);
  const store = createAppStore({ initialState: { user: { id: "u1", role: "user" }, cid: "c1" } });
  const overlays = createOverlayManager({ doc, win, autoAttach: false });

  const sanitizeCalls = [];
  const spySanitizer = (dirtyHtml, config) => {
    sanitizeCalls.push(dirtyHtml);
    return sanitizeHtmlAllowlistFallback(dirtyHtml, config);
  };

  const container = doc.createElement("div");
  doc.body.appendChild(container);

  const renderer = createTurnRenderer({
    container,
    cid: "c1",
    store,
    overlays,
    doc,
    win,
    sanitizer: spySanitizer,
    turns: [
      { turnIndex: 0, role: "user", markdown: "请对比价格并推导公式" },
      {
        turnIndex: 1,
        role: "model",
        markdown: "",
        thinking: { text: "", durationSec: 0, isThinking: false },
        isStreaming: true,
      },
    ],
  });

  // 初始空思考态下无 .gem-think-box
  assert.equal(container.querySelector(".gem-think-box"), null);

  // 开启活跃流三元组，先推送 thinking 事件
  store.beginStream({ userId: "u1", cid: "c1", requestId: "req-stream-1" });
  assert.equal(
    renderer.applyStreamEvent(1, "thinking", {
      userId: "u1",
      cid: "c1",
      requestId: "req-stream-1",
      delta: "步骤一：识别货币与公式边界",
      durationSec: 1.2,
      isThinking: true,
    }),
    true,
  );

  // 必须动态创建思考框并实时显示思考正文与脉动状态
  const thinkBox = container.querySelector(".gem-think-box");
  assert.ok(thinkBox, "收到 thinking 事件后必须创建 .gem-think-box");
  assert.equal(thinkBox.getAttribute("data-thinking-active"), "true");
  assert.equal(container.querySelector(".gem-think-pulse").hidden, false);
  assert.equal(container.querySelector(".gem-think-content").textContent, "步骤一：识别货币与公式边界");
  assert.equal(renderer.getState().activeThinkingTimersCount, 1);

  // 二次 thinking delta 必须原地追加更新思考正文
  renderer.applyStreamEvent(1, "thinking", {
    userId: "u1",
    cid: "c1",
    requestId: "req-stream-1",
    delta: "\n步骤二：校验流式净化",
    durationSec: 2.4,
    isThinking: true,
  });
  assert.equal(
    container.querySelector(".gem-think-content").textContent,
    "步骤一：识别货币与公式边界\n步骤二：校验流式净化",
  );

  // 推送含 XSS 载荷与同行货币+公式的流式 delta：必须经阶段四净化且自动关闭思考脉动与秒表
  const sanitizeBeforeDelta = sanitizeCalls.length;
  renderer.applyStreamEvent(1, "delta", {
    userId: "u1",
    cid: "c1",
    requestId: "req-stream-1",
    delta: '<img src="x" onerror="alert(1)">Price: $19.99; formula: $E=mc^2$',
  });
  assert.ok(sanitizeCalls.length > sanitizeBeforeDelta, "流式 delta 必须经过阶段四安全净化");
  const mdEl = container.querySelector(".gem-turn-markdown");
  assert.doesNotMatch(mdEl.innerHTML, /\bonerror\s*=|alert\(/i, "流式 delta XSS 载荷必须被剥离");
  assert.doesNotMatch(mdEl.innerHTML, /katex-error/i, "流式 delta 同行货币接公式严禁产生 katex-error");
  assert.ok(mdEl.innerHTML.includes("$19.99"));
  assert.match(mdEl.innerHTML, /<math[\s>]/);
  assert.equal(container.querySelector(".gem-think-box").getAttribute("data-thinking-active"), "false");
  assert.equal(container.querySelector(".gem-think-pulse").hidden, true);
  assert.equal(renderer.getState().activeThinkingTimersCount, 0);

  // 推送 done 终态事件：必须重建为非流式终态且与直接非流式渲染完全一致
  renderer.applyStreamEvent(1, "done", {
    userId: "u1",
    cid: "c1",
    requestId: "req-stream-1",
    stopped: false,
  });
  const finalRendered = renderMarkdownPipeline(
    '<img src="x" onerror="alert(1)">Price: $19.99; formula: $E=mc^2$',
    { streaming: false, sanitizer: sanitizeHtmlAllowlistFallback },
  );
  assert.equal(container.querySelector(".gem-turn-markdown").innerHTML, finalRendered.html);

  // 停止生成（stopped: true, isStreaming: false）必须保留未闭合公式与未闭合代码块平滑降级展示
  renderer.setTurns([
    {
      turnIndex: 0,
      role: "model",
      markdown: "中断推导：$$\\sum_{k=1}^{n} k",
      stopped: true,
      isStreaming: false,
    },
  ]);
  const stoppedHtml = container.querySelector(".gem-turn-markdown").innerHTML;
  assert.match(stoppedHtml, /data-math-streaming="true"/);
  assert.doesNotMatch(stoppedHtml, /katex-error/i);

  // 引用抽屉按钮 aria-label/title 对齐“展开来源 / 收起来源”且可见文本保持“引用来源（N）”
  const citeDrawer = createCitationsDrawer({
    doc,
    citations: [{ index: 1, title: "参考来源", url: "https://example.com" }],
  });
  const toggleBtn = citeDrawer.element.querySelector(".gem-citations-toggle");
  assert.match(toggleBtn.textContent, /Sources \(1\)/);
  assert.equal(toggleBtn.getAttribute("aria-label"), RENDER_EXTENDED_COPY.expandSources);
  assert.equal(toggleBtn.getAttribute("title"), RENDER_EXTENDED_COPY.expandSources);
  citeDrawer.setExpanded(true);
  const toggleBtnExpanded = citeDrawer.element.querySelector(".gem-citations-toggle");
  assert.equal(toggleBtnExpanded.getAttribute("aria-label"), RENDER_EXTENDED_COPY.collapseSources);
  assert.equal(toggleBtnExpanded.getAttribute("title"), RENDER_EXTENDED_COPY.collapseSources);

  citeDrawer.destroy();
  renderer.destroy();
  overlays.destroy();
});
