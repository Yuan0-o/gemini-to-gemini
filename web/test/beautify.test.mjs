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

test("rose/jade skins: distinct pink + ink-green, diffuse animated bg", () => {
  assert.match(body, /html\[data-skin="rose"\] \{/);
  assert.match(body, /html\.dark\[data-skin="jade"\] \{/);
  assert.match(body, /--sidebar-bg: #fbe4ea/);
  assert.match(body, /--sidebar-bg: #0a1f18/);
  assert.match(body, /--accent: #d6336c/);
  assert.match(body, /--accent: #63e6be/);
  assert.doesNotMatch(body, /data-skin="mist"|data-skin="ink"/);
  // Animated diffuse background: transform-only keyframes, slow, both skins.
  assert.match(body, /@keyframes gem-diffuse-drift-a/);
  assert.match(body, /@keyframes gem-diffuse-drift-b/);
  assert.match(body, /animation: gem-diffuse-drift-a 26s/);
  assert.match(body, /animation: gem-diffuse-drift-b 32s/);
  for (const kf of body.matchAll(/@keyframes gem-diffuse[^{]*\{([\s\S]*?)\n\}/g)) {
    assert.doesNotMatch(kf[1], /(width|height|top|left|margin|padding|background-position)\s*:/);
  }
  const reduced = body.slice(body.lastIndexOf("prefers-reduced-motion"));
  assert.match(reduced, /animation: none/);
  assert.match(body, /--accent-soft:/);
  assert.match(body, /--accent-ring:/);
  assert.match(body, /\.gem-ws-popover-item\.is-active \{[^}]*background: var\(--accent-soft\)/s);
});
