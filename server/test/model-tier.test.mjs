import test from "node:test";
import assert from "node:assert/strict";
import {
  allowedModelIdsForTier,
  coerceModelForTier,
  extractExplicitTierLabelInPage,
  filterModelsForTier,
  inferTierFromModels,
  isUnavailableModelEntry,
  modelsForTier,
  normalizeAccountTier,
  parseUsagePlanTier,
  parseUsagePlanTierDetail,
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

test("parseUsagePlanTier rejects upsell shapes and matches Free prose (A.6)", () => {
  // Two-line upsell card
  assert.equal(parseUsagePlanTier("Upgrade for higher limits\nGoogle AI Plus"), "");
  // Missing upsell verbs in old regex
  assert.equal(parseUsagePlanTier("Subscribe to Google AI Plus"), "");
  assert.equal(parseUsagePlanTier("Explore Google AI Plus"), "");
  assert.equal(parseUsagePlanTier("Available on Google AI Plus and Pro"), "");
  assert.equal(parseUsagePlanTier("Need more usage? Google AI Plus gives you higher limits"), "");
  // Generic section headers without colon
  assert.equal(parseUsagePlanTier("Subscription\nGoogle AI Plus"), "");
  assert.equal(parseUsagePlanTier("Plan\nGoogle AI Plus"), "");
  // Standalone paid tier near top (must NEVER promote Free to Plus/Pro)
  assert.equal(parseUsagePlanTier("New\nPlus\nGet higher limits"), "");
  assert.equal(parseUsagePlanTier("Pro\nTry it today"), "");
  // Pricing line
  assert.equal(parseUsagePlanTier("Google AI Plus — $9.99/mo"), "");
  // Explicit Free prose matcher & Free fallback (absence of paid plan -> "")
  assert.equal(parseUsagePlanTier("You're on the free version of Gemini\nUpgrade to Google AI Pro"), "free");
  assert.equal(parseUsagePlanTier("Current plan: Free"), "free");
  assert.equal(parseUsagePlanTier("Usage summary\n5h window 0% used"), "");
  // Detail helper returns truncated raw snippet
  const detail = parseUsagePlanTierDetail(`Current plan: ${"Google AI Pro ".repeat(15)}`);
  assert.equal(detail.tier, "pro");
  assert.ok(detail.raw.length <= 120);
});

test("isUnavailableModelEntry treats unchecked bare tier pill chips as locked (A.6)", () => {
  assert.equal(isUnavailableModelEntry({ id: "neon", badge: "PRO" }), true);
  assert.equal(isUnavailableModelEntry({ id: "helium", badge: "PLUS" }), true);
  assert.equal(isUnavailableModelEntry({ id: "carbon", badge: "ULTRA" }), true);
  assert.equal(isUnavailableModelEntry({ id: "neon", badge: "PRO", checked: true }), false);
  assert.equal(isUnavailableModelEntry({ id: "neon", upsell: true }), true);
  // Bare PRO pill on Neon means Free/Auto-only when inferring
  assert.equal(
    inferTierFromModels([{ id: "auto" }, { id: "neon", badge: "PRO" }]),
    "free",
  );
  // Carbon still never inferred
  assert.equal(inferTierFromModels([{ id: "carbon", badge: "ULTRA" }]), "");
});

test("extractExplicitTierLabelInPage rejects promo pills and one.google.com links (A.6)", () => {
  const prevDoc = globalThis.document;
  try {
    const makeEl = ({ text = "", ariaLabel = "", href = "", visible = true, ancestor = null, isAction = false } = {}) => ({
      textContent: text,
      hidden: false,
      isAction,
      offsetParent: visible ? {} : null,
      getBoundingClientRect: () => (visible ? { width: 40, height: 18 } : { width: 0, height: 0 }),
      getAttribute: (k) => {
        if (k === "aria-label") return ariaLabel;
        if (k === "href") return href;
        if (k === "aria-hidden") return "false";
        return null;
      },
      closest: (sel) => {
        if (!ancestor) return null;
        if (sel.includes("a, button") && ancestor.isAction) return ancestor;
        return null;
      },
    });

    // Case 1: Promo card sibling badge inside bard-sidenav (no direct badge selector) -> ""
    globalThis.document = {
      querySelectorAll: () => [],
    };
    assert.equal(extractExplicitTierLabelInPage(), "");

    // Case 2: Direct badge inside an upgrade / one.google.com link -> rejected
    globalThis.document = {
      querySelectorAll: () => [
        makeEl({
          text: "Google AI Plus",
          ancestor: makeEl({ text: "Google AI Plus", href: "https://one.google.com/explore-plan/gemini-plus", isAction: true }),
        }),
        makeEl({
          text: "Plus",
          ancestor: makeEl({ text: "Plus Upgrade", isAction: true }),
        }),
      ],
    };
    assert.equal(extractExplicitTierLabelInPage(), "");

    // Case 3: Genuine visible direct badge with no upsell -> accepted
    globalThis.document = {
      querySelectorAll: () => [makeEl({ text: "Pro" })],
    };
    assert.equal(extractExplicitTierLabelInPage(), "Pro");
  } finally {
    globalThis.document = prevDoc;
  }
});
