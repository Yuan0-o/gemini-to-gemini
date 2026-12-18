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
  }
  // Lazy entry points exist.
  assert.match(pipeline, /ensureKatex\(\)/);
  assert.match(pipeline, /ensureHljs\(\)/);
  assert.match(preview, /ensureHljs\(\)/);
  // Secondary views JS loads on first open only.
  assert.doesNotMatch(main, /from\s+["']\.\/features\/secondary-views\.js["']/);
  assert.match(main, /import\("\.\/features\/secondary-views\.js"\)/);
  // ALL CSS is eager: workspace-views.css contains the sidebar/drawer layout,
  // so lazy CSS breaks mobile layout (regression 2026-12-18). Never lazy-load CSS.
  for (const css of ["katex/dist/katex.min.css", "highlight.js/styles/github-dark.min.css",
    "./styles.css", "./styles/media.css", "./styles/render.css",
    "./styles/composer-task.css", "./styles/workspace-views.css", "./styles/admin.css",
    "./styles/beautify.css"]) {
    assert.match(main, new RegExp(`import\\s+["']${css.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`));
  }
  assert.doesNotMatch(main, /import\("\.\/styles\//);
  const vendors = read("src/render/render-vendors.js");
  assert.doesNotMatch(vendors, /\.css/);
  // Office vendors + glue stay lazy, never statically imported up front.
  for (const src of [main, pipeline, preview]) {
    assert.doesNotMatch(src, /from\s+["']mammoth/);
    assert.doesNotMatch(src, /from\s+["']fflate["']/);
    assert.doesNotMatch(src, /from\s+["']\.\/office-preview\.js["']/);
  }
  assert.match(preview, /import\("\.\/office-preview\.js"\)/);
  assert.match(vendors, /import\("mammoth\/mammoth\.browser\.js"\)/);
  assert.match(vendors, /import\("fflate"\)/);
  const office = read("src/features/office-preview.js");
  assert.doesNotMatch(office, /\.css/);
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
