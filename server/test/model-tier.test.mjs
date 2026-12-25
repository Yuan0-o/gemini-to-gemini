import test from "node:test";
import assert from "node:assert/strict";
import {
  allowedModelIdsForTier,
  coerceModelForTier,
  filterModelsForTier,
  inferTierFromModels,
  modelsForTier,
  normalizeAccountTier,
  parseUsagePlanTier,
  resolveAccountTier,
} from "../src/model-tier.mjs";
import { sanitizeRequestedModel } from "../src/workspace-routes.mjs";

test("server tier matrix matches official plans", () => {
  assert.deepEqual(allowedModelIdsForTier("free"), ["auto"]);
  assert.deepEqual(allowedModelIdsForTier("plus"), ["auto", "helium"]);
  assert.deepEqual(allowedModelIdsForTier("pro"), ["auto", "helium", "neon"]);
  assert.deepEqual(allowedModelIdsForTier("ultra"), ["auto", "helium", "neon", "carbon"]);
  assert.ok(!allowedModelIdsForTier("").includes("carbon"));
});

test("sanitizeRequestedModel enforces tier server-side", () => {
  assert.equal(sanitizeRequestedModel("carbon", "pro"), "auto");
  assert.equal(sanitizeRequestedModel("carbon", "ultra"), "carbon");
  assert.equal(sanitizeRequestedModel("neon", "free"), "auto");
  assert.equal(sanitizeRequestedModel("helium", "plus"), "helium");
  assert.equal(sanitizeRequestedModel("Carbon"), "auto"); // unknown tier
  assert.equal(sanitizeRequestedModel("neon"), "neon");
});

test("tier detection: label parsing + menu inference fallback", () => {
  assert.equal(normalizeAccountTier("Pro"), "pro");
  assert.equal(normalizeAccountTier("Google AI Ultra"), "ultra");
  assert.equal(inferTierFromModels([{ id: "neon" }]), "pro");
  assert.equal(resolveAccountTier("", [{ id: "auto" }, { id: "helium" }, { id: "neon" }]), "pro");
  assert.equal(resolveAccountTier("Pro", [{ id: "carbon" }]), "pro");
  // Locked Carbon upsell in a Pro menu must never infer Ultra.
  assert.equal(
    inferTierFromModels([{ id: "auto" }, { id: "helium" }, { id: "neon" }, { id: "carbon" }]),
    "pro",
  );
  assert.equal(
    resolveAccountTier("", [{ id: "auto" }, { id: "helium" }, { id: "neon" }, { id: "carbon", locked: true }]),
    "pro",
  );
  assert.equal(inferTierFromModels([{ id: "carbon" }]), "");
  assert.equal(normalizeAccountTier("Google AI Pro · Upgrade to Ultra"), "pro");
  assert.deepEqual(
    filterModelsForTier([{ id: "carbon", locked: true }, { id: "neon" }], "pro").map((m) => m.id),
    ["auto", "helium", "neon"],
  );
});

test("modelsForTier / filterModelsForTier catalog order + Carbon definition", () => {
  assert.deepEqual(modelsForTier("ultra").map((m) => m.id), ["auto", "helium", "neon", "carbon"]);
  const carbon = modelsForTier("ultra").find((m) => m.id === "carbon");
  assert.equal(carbon.triggerLabel, "Carbon");
  assert.equal(carbon.title, "Code & complex work");
  assert.equal(carbon.subtitle, "4 Carbon");
  assert.deepEqual(
    filterModelsForTier([{ id: "carbon" }, { id: "neon" }], "pro").map((m) => m.id),
    ["auto", "helium", "neon"],
  );
  assert.equal(coerceModelForTier("gemini-2.5-pro", "pro"), "gemini-2.5-pro"); // legacy upstream id passes
});

test("legacy hydrogen aliases to helium", () => {
  assert.equal(coerceModelForTier("hydrogen", "plus"), "helium");
  assert.equal(sanitizeRequestedModel("4 Hydrogen", "pro"), "helium");
  assert.equal(inferTierFromModels([{ id: "auto" }, { id: "hydrogen" }]), "plus");
  const filtered = filterModelsForTier(
    [{ id: "hydrogen", triggerLabel: "Hydrogen", modeId: "abc123abc123" }],
    "plus",
  );
  assert.deepEqual(filtered.map((m) => m.id), ["auto", "helium"]);
  const helium = filtered.find((m) => m.id === "helium");
  assert.equal(helium.triggerLabel, "Helium");
  assert.equal(helium.modeId, "abc123abc123");
});

test("normalizeAccountTier handles trial qualifiers and legacy Pro names", () => {
  assert.equal(normalizeAccountTier("Google AI Pro (Free trial)"), "pro");
  assert.equal(normalizeAccountTier("Google AI Pro · 免费试用"), "pro");
  assert.equal(normalizeAccountTier("Google One AI Premium"), "pro");
  assert.equal(normalizeAccountTier("Gemini Advanced"), "pro");
  assert.equal(normalizeAccountTier("Google AI Pro · Upgrade to Ultra"), "pro");
});

test("parseUsagePlanTier extracts owned plan and rejects upsell-only text", () => {
  assert.equal(
    parseUsagePlanTier("Current plan\nGoogle AI Pro\nCurrent usage 12%\nUpgrade to Google AI Ultra"),
    "pro",
  );
  assert.equal(parseUsagePlanTier("Your plan: Google AI Ultra\nCurrent usage 5%"), "ultra");
  assert.equal(parseUsagePlanTier("当前方案：Google AI Plus\n升级到 Google AI Pro"), "plus");
  assert.equal(parseUsagePlanTier("Google AI Pro · Family plan\nCurrent usage 0%"), "pro");
  assert.equal(parseUsagePlanTier("Free\nUpgrade to Google AI Pro\nGet Google AI Ultra"), "free");
  assert.equal(parseUsagePlanTier("Usage\nUpgrade to Google AI Pro\nGet Google AI Ultra"), "");
  assert.equal(parseUsagePlanTier("Google AI Pro (Free trial)"), "pro");
});
