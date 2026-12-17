import test from "node:test";
import assert from "node:assert/strict";
import {
  allowedModelIdsForTier,
  coerceModelForTier,
  filterModelsForTier,
  inferTierFromModels,
  modelsForTier,
  normalizeAccountTier,
  resolveAccountTier,
} from "../src/model-tier.mjs";
import { sanitizeRequestedModel } from "../src/workspace-routes.mjs";

test("server tier matrix matches official plans", () => {
  assert.deepEqual(allowedModelIdsForTier("free"), ["auto"]);
  assert.deepEqual(allowedModelIdsForTier("plus"), ["auto", "hydrogen"]);
  assert.deepEqual(allowedModelIdsForTier("pro"), ["auto", "hydrogen", "neon"]);
  assert.deepEqual(allowedModelIdsForTier("ultra"), ["auto", "hydrogen", "neon", "carbon"]);
  assert.ok(!allowedModelIdsForTier("").includes("carbon"));
});

test("sanitizeRequestedModel enforces tier server-side", () => {
  assert.equal(sanitizeRequestedModel("carbon", "pro"), "auto");
  assert.equal(sanitizeRequestedModel("carbon", "ultra"), "carbon");
  assert.equal(sanitizeRequestedModel("neon", "free"), "auto");
  assert.equal(sanitizeRequestedModel("hydrogen", "plus"), "hydrogen");
  assert.equal(sanitizeRequestedModel("Carbon"), "auto"); // unknown tier
  assert.equal(sanitizeRequestedModel("neon"), "neon");
});

test("tier detection: label parsing + menu inference fallback", () => {
  assert.equal(normalizeAccountTier("Pro"), "pro");
  assert.equal(normalizeAccountTier("Google AI Ultra"), "ultra");
  assert.equal(inferTierFromModels([{ id: "neon" }]), "pro");
  assert.equal(resolveAccountTier("", [{ id: "auto" }, { id: "hydrogen" }, { id: "neon" }]), "pro");
  assert.equal(resolveAccountTier("Pro", [{ id: "carbon" }]), "pro");
});

test("modelsForTier / filterModelsForTier catalog order + Carbon definition", () => {
  assert.deepEqual(modelsForTier("ultra").map((m) => m.id), ["auto", "hydrogen", "neon", "carbon"]);
  const carbon = modelsForTier("ultra").find((m) => m.id === "carbon");
  assert.equal(carbon.triggerLabel, "Carbon");
  assert.equal(carbon.title, "Code & complex work");
  assert.equal(carbon.subtitle, "4 Carbon");
  assert.deepEqual(
    filterModelsForTier([{ id: "carbon" }, { id: "neon" }], "pro").map((m) => m.id),
    ["auto", "hydrogen", "neon"],
  );
  assert.equal(coerceModelForTier("gemini-2.5-pro", "pro"), "gemini-2.5-pro"); // legacy upstream id passes
});
