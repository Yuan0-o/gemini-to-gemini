import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const css = fs.readFileSync(path.join(WEB_ROOT, "src/styles/beautify.css"), "utf8");
const main = fs.readFileSync(path.join(WEB_ROOT, "src/main.js"), "utf8");

// Strip comments so prose can't trip the property guards.
const body = css.replace(/\/\*[\s\S]*?\*\//g, "");

test("beautify.css is imported eagerly and last", () => {
  const imports = [...main.matchAll(/^import\s+["']([^"']+\.css)["'];/gm)].map((m) => m[1]);
  assert.equal(imports[imports.length - 1], "./styles/beautify.css");
  assert.doesNotMatch(main, /import\(\s*["'][^"']*beautify/);
});

test("beautify layer touches no layout properties outside pseudo-elements", () => {
  const layoutProp = /(?:^|[;{]\s*)(width|height|min-width|max-width|min-height|max-height|padding|margin|display|flex|grid|font-size|top|left|right|bottom|inset)\s*:/;
  for (const block of body.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = block[1].trim();
    if (selector.startsWith("@")) continue;
    if (selector.includes("::before") || selector.includes("::after")) continue;
    assert.doesNotMatch(block[2], layoutProp, `layout property in: ${selector}`);
    assert.doesNotMatch(block[2], /(?:^|[;{]\s*)position\s*:/, `position in: ${selector}`);
  }
});

test("glow is fixed-px, non-interactive, home-only, alpha-capped", () => {
  assert.doesNotMatch(body, /\dvh|\dvw/);
  assert.match(body, /\.chat-pane::before[\s\S]*?width:\s*520px/);
  assert.match(body, /pointer-events:\s*none/);
  assert.match(body, /\.chat-pane\.is-empty::before/);
  // Light glow alpha <= 0.35, dark <= 0.14 (Opus spec).
  assert.match(body, /--glow-chat-1:\s*rgba\(147, 205, 255, 0\.35\)/);
  assert.match(body, /--glow-chat-1:\s*rgba\(66, 133, 244, 0\.14\)/);
});

test("aurora gradient, glass desktop-only, mobile 92% solid, reduced motion", () => {
  assert.match(body, /#4285f4, #9b72cb, #d96570/);
  assert.match(body, /background-clip:\s*text/);
  const desktop = body.slice(body.indexOf("@media (min-width: 960px)"), body.indexOf("@media (max-width: 959px)"));
  assert.match(desktop, /backdrop-filter:\s*blur\(16px\)/);
  const mobile = body.slice(body.indexOf("@media (max-width: 959px)"));
  assert.match(mobile, /backdrop-filter:\s*none/);
  assert.match(mobile, /0\.92\)/);
  assert.match(body, /prefers-reduced-motion:\s*reduce/);
  // No new webfonts.
  assert.doesNotMatch(body, /@font-face|fonts\.googleapis/);
});

test("mist/ink skin token blocks are eager in beautify.css with capped glow", () => {
  assert.match(body, /html\[data-skin="mist"\] \{/);
  assert.match(body, /html\.dark\[data-skin="ink"\] \{/);
  assert.match(body, /--sidebar-bg: #eaeff8/);
  assert.match(body, /--sidebar-bg: #0f1220/);
  assert.match(body, /--accent: #3b6fe0/);
  assert.match(body, /--accent: #8ea2ff/);
  // Every glow alpha in the ink block stays <= 0.14, mist <= 0.35.
  const ink = body.slice(body.indexOf('html.dark[data-skin="ink"]'));
  for (const m of ink.matchAll(/--glow-[a-z-]+:\s*rgba\([^)]*,\s*([0-9.]+)\)/g)) {
    assert.ok(Number(m[1]) <= 0.14, `ink glow alpha ${m[1]} exceeds 0.14`);
  }
  const mist = body.slice(body.indexOf('html[data-skin="mist"]'), body.indexOf('html.dark[data-skin="ink"]'));
  for (const m of mist.matchAll(/--glow-[a-z-]+:\s*rgba\([^)]*,\s*([0-9.]+)\)/g)) {
    assert.ok(Number(m[1]) <= 0.35, `mist glow alpha ${m[1]} exceeds 0.35`);
  }
  // Accent tokens + active-item tint live in the beautify layer.
  assert.match(body, /--accent-soft:/);
  assert.match(body, /--accent-ring:/);
  assert.match(body, /\.gem-ws-popover-item\.is-active \{[^}]*background: var\(--accent-soft\)/s);
});
