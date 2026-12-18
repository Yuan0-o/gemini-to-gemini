import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEB_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function ruleBody(css, selectorPattern) {
  const re = new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`);
  const m = css.match(re);
  return m ? m[1] : null;
}

test("app chrome disables text selection, message content stays copyable", async () => {
  const css = await fs.readFile(path.join(WEB_ROOT, "src/styles.css"), "utf8");

  const body = ruleBody(css, "(?:^|\\n)body");
  assert.ok(body, "body rule exists");
  assert.match(body, /-webkit-user-select:\s*none/);
  assert.match(body, /(?:^|;)\s*user-select:\s*none/);
  assert.match(body, /-webkit-touch-callout:\s*none/);

  // Selectable exceptions: assistant markdown, user bubble, thinking,
  // canvas body, attachment-preview content, and form fields.
  const selectable = [
    ".gem-turn-markdown",
    ".gem-user-bubble",
    ".gem-think-content",
    ".gem-canvas-body",
    ".gem-att-preview-markdown",
    ".gem-att-preview-code",
    ".gem-att-preview-table-wrap",
    ".gem-att-preview-docx",
    ".gem-att-preview-pptx",
    "input",
    "textarea",
    "select",
  ];
  const blockStart = css.indexOf(".gem-turn-markdown,");
  assert.ok(blockStart >= 0, "selectable exception block exists");
  const block = css.slice(blockStart, css.indexOf("}", blockStart));
  for (const sel of selectable) {
    assert.ok(block.includes(sel), `${sel} is selectable`);
  }
  assert.match(block, /-webkit-user-select:\s*text/);
  assert.match(block, /(?:^|;)\s*user-select:\s*text/);
  assert.match(block, /-webkit-touch-callout:\s*default/);

  // Code-block header (chrome inside a message) stays non-selectable.
  const hdr = ruleBody(css, "\\.gem-code-hdr");
  assert.ok(hdr, "code header rule exists");
  assert.match(hdr, /user-select:\s*none/);
});
