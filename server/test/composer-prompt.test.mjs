import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeComposerText,
  promptPresentInEditor,
  READ_COMPOSER_TEXT_FN,
  CLEAR_COMPOSER_TEXT_FN,
  INSERT_COMPOSER_TEXT_FN,
} from "../src/composer-prompt.mjs";

test("chip file name alone never satisfies a real prompt (the bug)", () => {
  // Editor read back only the attachment chip name: paste never landed.
  assert.equal(promptPresentInEditor("数学1.pdf 139 KB", "解题"), false);
  assert.equal(promptPresentInEditor("", "解题"), false);
  assert.equal(promptPresentInEditor("   ", "解题"), false);
});

test("prompt present with chip text around it passes", () => {
  assert.equal(promptPresentInEditor("数学1.pdf 解题", "解题"), true);
  assert.equal(promptPresentInEditor("解题", "解题"), true);
  assert.equal(promptPresentInEditor("数学1.pdf\n解题\n139 KB", "解题"), true);
});

test("whitespace / multiline normalization", () => {
  assert.equal(normalizeComposerText("  a\n\n b\t c "), "a b c");
  assert.equal(promptPresentInEditor("line one\nline   two", "line one line two"), true);
  assert.equal(promptPresentInEditor("hello world", "hello\nworld"), true);
});

test("empty prompt is trivially present (attachment-only send)", () => {
  assert.equal(promptPresentInEditor("数学1.pdf", ""), true);
  assert.equal(promptPresentInEditor("", "   "), true);
});

// Minimal fake DOM for the in-page functions.
function fakeEditor({ text = "", chipText = "" } = {}) {
  const nodes = [];
  if (chipText) {
    nodes.push({
      nodeType: 1,
      textContent: chipText,
      matches: (sel) => sel.includes("file-preview"),
      querySelector: () => null,
      remove() {
        this.removed = true;
      },
    });
  }
  if (text) {
    nodes.push({
      nodeType: 3,
      textContent: text,
      remove() {
        this.removed = true;
      },
    });
  }
  const editor = {
    tagName: "DIV",
    childNodes: nodes,
    get innerText() {
      return nodes.filter((n) => !n.removed).map((n) => n.textContent).join(" ");
    },
    get textContent() {
      return this.innerText;
    },
    focus() {},
    dispatchEvent() {
      return true;
    },
    appendChild(node) {
      nodes.push(node);
    },
  };
  return editor;
}

function withFakeDocument(editor, fn) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevEvent = globalThis.Event;
  globalThis.document = {
    querySelector: () => editor,
    execCommand: () => false,
    createTextNode: (t) => ({
      nodeType: 3,
      textContent: t,
      remove() {
        this.removed = true;
      },
    }),
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
  };
  globalThis.window = { getSelection: () => ({ removeAllRanges() {}, addRange() {} }) };
  globalThis.Event = class Event {
    constructor(type) {
      this.type = type;
    }
  };
  try {
    return fn();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.Event = prevEvent;
  }
}

test("clear removes text but preserves attachment chip", () => {
  const editor = fakeEditor({ text: "stale draft", chipText: "数学1.pdf" });
  withFakeDocument(editor, () => {
    assert.equal(CLEAR_COMPOSER_TEXT_FN("sel"), true);
    const after = READ_COMPOSER_TEXT_FN("sel");
    assert.match(after, /数学1\.pdf/);
    assert.doesNotMatch(after, /stale draft/);
    // Chip alone still does not satisfy the prompt...
    assert.equal(promptPresentInEditor(after, "解题"), false);
    // ...until the prompt is inserted, chip intact.
    const inserted = INSERT_COMPOSER_TEXT_FN({ sel: "sel", text: "解题" });
    assert.equal(promptPresentInEditor(inserted, "解题"), true);
    assert.match(inserted, /数学1\.pdf/);
  });
});

test("submit paths gate on prompt presence, no ctrl+a clear", () => {
  const x11 = readFileSync(new URL("../src/x11-native-input.mjs", import.meta.url), "utf8");
  assert.match(x11, /promptPresentInEditor\(landed, textStr\)/);
  assert.match(x11, /prompt_missing_before_send/);
  assert.match(x11, /PROMPT_NOT_IN_COMPOSER/);
  assert.doesNotMatch(x11, /key", "ctrl\+a"/);

  const dom = readFileSync(new URL("../src/slot-chat-actions.mjs", import.meta.url), "utf8");
  assert.match(dom, /promptPresentInEditor\(landed, textStr\)/);
  assert.match(dom, /prompt_missing_before_send/);
  assert.match(dom, /attachmentCount: validStagedFiles\.length/);
});
