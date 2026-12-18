import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");

test("heavy render vendors stay out of the first-paint bundle", () => {
  const main = read("src/main.js");
  const pipeline = read("src/render/markdown-katex.js");
  const preview = read("src/features/attachment-preview.js");
  for (const src of [main, pipeline, preview]) {
    assert.doesNotMatch(src, /from\s+["']katex["']/);
    assert.doesNotMatch(src, /from\s+["']highlight\.js/);
    assert.doesNotMatch(src, /import\s+["']katex\/dist/);
    assert.doesNotMatch(src, /import\s+["']highlight\.js\/styles/);
  }
  // Lazy entry points exist.
  assert.match(pipeline, /ensureKatex\(\)/);
  assert.match(pipeline, /ensureHljs\(\)/);
  assert.match(preview, /ensureHljs\(\)/);
  // Secondary views + their CSS load on first open only.
  assert.doesNotMatch(main, /from\s+["']\.\/features\/secondary-views\.js["']/);
  assert.match(main, /import\("\.\/features\/secondary-views\.js"\)/);
  assert.doesNotMatch(main, /import\s+["']\.\/styles\/(admin|canvas|workspace-views)\.css["']/);
});

test("index.html ships an inline loading shell for instant first paint", () => {
  const html = read("index.html");
  assert.match(html, /Loading Gemini/);
});

test("background polling is throttled and pauses on hidden tabs", () => {
  const main = read("src/main.js");
  assert.match(main, /hasAnyUnresolvedPendingJob\(\) \? 4000 : 8000/);
  assert.match(main, /document\.hidden/);
});
