import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  allowedModelIdsForTier,
  coerceModelForTier,
  inferTierFromModels,
  normalizeAccountTier,
  resolveAccountTier,
} from "../src/core/model-tier.js";
import { DEFAULT_COMPOSER_MODELS, resolveAvailableModels } from "../src/features/composer.js";

test("tier matrix: Free=Auto, Plus=+Hydrogen, Pro=+Neon, Ultra=+Carbon", () => {
  assert.deepEqual(allowedModelIdsForTier("free"), ["auto"]);
  assert.deepEqual(allowedModelIdsForTier("plus"), ["auto", "hydrogen"]);
  assert.deepEqual(allowedModelIdsForTier("pro"), ["auto", "hydrogen", "neon"]);
  assert.deepEqual(allowedModelIdsForTier("ultra"), ["auto", "hydrogen", "neon", "carbon"]);
  // Unknown tier never grants Carbon.
  assert.deepEqual(allowedModelIdsForTier(""), ["auto", "hydrogen", "neon"]);
  assert.deepEqual(allowedModelIdsForTier("bogus"), ["auto", "hydrogen", "neon"]);
});

test("tier label parsing incl. Chinese variants", () => {
  assert.equal(normalizeAccountTier("Google AI Pro"), "pro");
  assert.equal(normalizeAccountTier("Ultra"), "ultra");
  assert.equal(normalizeAccountTier("Plus"), "plus");
  assert.equal(normalizeAccountTier("免费版"), "free");
  assert.equal(normalizeAccountTier(""), "");
  assert.equal(normalizeAccountTier("Saga"), "");
});

test("menu inference + label wins", () => {
  assert.equal(inferTierFromModels([{ id: "auto" }]), "free");
  assert.equal(inferTierFromModels([{ id: "auto" }, { id: "hydrogen" }]), "plus");
  assert.equal(inferTierFromModels([{ id: "auto" }, { id: "hydrogen" }, { id: "neon" }]), "pro");
  assert.equal(
    inferTierFromModels([{ id: "auto" }, { id: "hydrogen" }, { id: "neon" }, { id: "carbon" }]),
    "ultra",
  );
  assert.equal(resolveAccountTier("Pro", [{ id: "carbon" }]), "pro");
  assert.equal(resolveAccountTier("", [{ id: "neon" }]), "pro");
});

test("coercion: over-tier models fall back to Auto", () => {
  assert.equal(coerceModelForTier("carbon", "pro"), "auto");
  assert.equal(coerceModelForTier("carbon", "ultra"), "carbon");
  assert.equal(coerceModelForTier("neon", "plus"), "auto");
  assert.equal(coerceModelForTier("hydrogen", "free"), "auto");
  assert.equal(coerceModelForTier("neon", "pro"), "neon");
  assert.equal(coerceModelForTier("", "pro"), "");
});

test("resolveAvailableModels filters by tier and fills catalog entries", () => {
  const all = [
    { id: "auto" },
    { id: "hydrogen" },
    { id: "neon" },
    { id: "carbon" },
  ];
  assert.deepEqual(resolveAvailableModels(all, "chat", "free").map((m) => m.id), ["auto"]);
  assert.deepEqual(resolveAvailableModels(all, "chat", "plus").map((m) => m.id), ["auto", "hydrogen"]);
  assert.deepEqual(resolveAvailableModels(all, "chat", "pro").map((m) => m.id), ["auto", "hydrogen", "neon"]);
  assert.deepEqual(
    resolveAvailableModels(all, "chat", "ultra").map((m) => m.id),
    ["auto", "hydrogen", "neon", "carbon"],
  );
  assert.deepEqual(resolveAvailableModels([], "chat", "pro").map((m) => m.id), ["auto", "hydrogen", "neon"]);
  const carbon = resolveAvailableModels([], "chat", "ultra").find((m) => m.id === "carbon");
  assert.equal(carbon.triggerLabel, "Carbon");
  assert.equal(carbon.subtitle, "4 Carbon");
});

test("no New badge in model menu definitions or rendering", () => {
  assert.ok(DEFAULT_COMPOSER_MODELS.every((m) => !("badge" in m)));
  const src = fs.readFileSync(new URL("../src/features/composer.js", import.meta.url), "utf8");
  assert.ok(!src.includes("gem-model-new-pill"));
  assert.ok(!src.includes('badge: "New"'));
});

test("composer textarea single-line height matches 38px buttons (vertical centering)", () => {
  const css = fs.readFileSync(new URL("../src/styles/composer-task.css", import.meta.url), "utf8");
  const ta = css.match(/\.gem-composer-ta \{([^}]*)\}/)?.[1] || "";
  assert.match(ta, /--gem-composer-single-line:\s*38px/);
  assert.match(ta, /min-height:\s*var\(--gem-composer-single-line\)/);
  assert.match(ta, /padding:\s*7px 4px/);
  assert.match(ta, /line-height:\s*24px/);
});
