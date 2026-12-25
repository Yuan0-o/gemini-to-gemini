import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  accountTierLabel,
  allowedModelIdsForTier,
  coerceModelForTier,
  inferTierFromModels,
  normalizeAccountTier,
  resolveAccountTier,
} from "../src/core/model-tier.js";
import { DEFAULT_COMPOSER_MODELS, THINKING_LEVEL_OPTIONS, resolveAvailableModels } from "../src/features/composer.js";

test("tier matrix: Free=Auto, Plus=+Helium, Pro=+Neon, Ultra=+Carbon", () => {
  assert.deepEqual(allowedModelIdsForTier("free"), ["auto"]);
  assert.deepEqual(allowedModelIdsForTier("plus"), ["auto", "helium"]);
  assert.deepEqual(allowedModelIdsForTier("pro"), ["auto", "helium", "neon"]);
  assert.deepEqual(allowedModelIdsForTier("ultra"), ["auto", "helium", "neon", "carbon"]);
  // Unknown tier never grants Carbon.
  assert.deepEqual(allowedModelIdsForTier(""), ["auto", "helium", "neon"]);
  assert.deepEqual(allowedModelIdsForTier("bogus"), ["auto", "helium", "neon"]);
});

test("tier label parsing incl. Chinese variants", () => {
  assert.equal(normalizeAccountTier("Google AI Pro"), "pro");
  assert.equal(normalizeAccountTier("Google AI Pro (Free trial)"), "pro");
  assert.equal(normalizeAccountTier("Google AI Pro · 免费试用"), "pro");
  assert.equal(normalizeAccountTier("Google One AI Premium"), "pro");
  assert.equal(normalizeAccountTier("Gemini Advanced"), "pro");
  assert.equal(normalizeAccountTier("Ultra"), "ultra");
  assert.equal(normalizeAccountTier("Plus"), "plus");
  assert.equal(normalizeAccountTier("免费版"), "free");
  assert.equal(normalizeAccountTier(""), "");
  assert.equal(normalizeAccountTier("Saga"), "");
});

test("menu inference + label wins", () => {
  assert.equal(inferTierFromModels([{ id: "auto" }]), "free");
  assert.equal(inferTierFromModels([{ id: "auto" }, { id: "helium" }]), "plus");
  assert.equal(inferTierFromModels([{ id: "auto" }, { id: "helium" }, { id: "neon" }]), "pro");
  // Carbon in the menu is a locked upsell on Pro; never infer Ultra.
  assert.equal(
    inferTierFromModels([{ id: "auto" }, { id: "helium" }, { id: "neon" }, { id: "carbon" }]),
    "pro",
  );
  assert.equal(inferTierFromModels([{ id: "carbon" }]), "");
  assert.equal(normalizeAccountTier("Google AI Pro · Upgrade to Ultra"), "pro");
  assert.equal(resolveAccountTier("Pro", [{ id: "carbon" }]), "pro");
  assert.equal(resolveAccountTier("", [{ id: "neon" }]), "pro");
});

test("coercion: over-tier models fall back to Auto", () => {
  assert.equal(coerceModelForTier("carbon", "pro"), "auto");
  assert.equal(coerceModelForTier("carbon", "ultra"), "carbon");
  assert.equal(coerceModelForTier("neon", "plus"), "auto");
  assert.equal(coerceModelForTier("helium", "free"), "auto");
  assert.equal(coerceModelForTier("neon", "pro"), "neon");
  assert.equal(coerceModelForTier("", "pro"), "");
});

test("resolveAvailableModels filters by tier and fills catalog entries", () => {
  const all = [
    { id: "auto" },
    { id: "helium" },
    { id: "neon" },
    { id: "carbon" },
  ];
  assert.deepEqual(resolveAvailableModels(all, "chat", "free").map((m) => m.id), ["auto"]);
  assert.deepEqual(resolveAvailableModels(all, "chat", "plus").map((m) => m.id), ["auto", "helium"]);
  assert.deepEqual(resolveAvailableModels(all, "chat", "pro").map((m) => m.id), ["auto", "helium", "neon"]);
  assert.deepEqual(
    resolveAvailableModels(all, "chat", "ultra").map((m) => m.id),
    ["auto", "helium", "neon", "carbon"],
  );
  assert.deepEqual(resolveAvailableModels([], "chat", "pro").map((m) => m.id), ["auto", "helium", "neon"]);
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

test("legacy hydrogen aliases to helium (catalog, coercion, menu)", () => {
  assert.equal(coerceModelForTier("hydrogen", "plus"), "helium");
  assert.equal(coerceModelForTier("4 Hydrogen", "pro"), "helium");
  assert.equal(coerceModelForTier("hydrogen", "free"), "auto");
  assert.equal(inferTierFromModels([{ id: "auto" }, { id: "hydrogen" }]), "plus");
  const models = resolveAvailableModels(
    [{ id: "hydrogen", label: "Hydrogen", triggerLabel: "Hydrogen" }],
    "chat",
    "plus",
  );
  assert.deepEqual(models.map((m) => m.id), ["auto", "helium"]);
  const helium = models.find((m) => m.id === "helium");
  assert.equal(helium.triggerLabel, "Helium");
  assert.equal(DEFAULT_COMPOSER_MODELS.find((m) => m.id === "helium").subtitle, "Helium");
  assert.ok(!DEFAULT_COMPOSER_MODELS.some((m) => m.id === "hydrogen"));
});

test("three thinking levels: Low / Medium / High", () => {
  assert.deepEqual(THINKING_LEVEL_OPTIONS.map((o) => o.id), ["fast", "balanced", "deep"]);
  assert.deepEqual(THINKING_LEVEL_OPTIONS.map((o) => o.label), ["Low", "Medium", "High"]);
});

test("sidebar footer tier label reflects slot Google plan; unlock matches tier", () => {
  assert.equal(accountTierLabel("free"), "Free");
  assert.equal(accountTierLabel("plus"), "Plus");
  assert.equal(accountTierLabel("pro"), "Pro");
  assert.equal(accountTierLabel("ultra"), "Ultra");
  assert.deepEqual(allowedModelIdsForTier("free"), ["auto"]);
  assert.deepEqual(allowedModelIdsForTier("plus"), ["auto", "helium"]);
  assert.deepEqual(allowedModelIdsForTier("pro"), ["auto", "helium", "neon"]);
  assert.deepEqual(allowedModelIdsForTier("ultra"), ["auto", "helium", "neon", "carbon"]);
  const src = fs.readFileSync(new URL("../src/features/sidebar.js", import.meta.url), "utf8");
  assert.ok(src.includes("accountTierLabel(state.slotStatus?.accountTier)"));
});
