import test from "node:test";
import assert from "node:assert/strict";
import * as modelTier from "../src/model-tier.mjs";
import {
  AUTHORITATIVE_TIER_SOURCE,
  TIER_SORT_RANK,
  accountTierLabel,
  allowedModelIdsForTier,
  coerceModelForTier,
  filterModelsForTier,
  isAuthoritativeTierSource,
  isUnavailableModelEntry,
  modelsForTier,
  normalizeAccountTier,
  parseUsagePageTier,
  readVerifiedTierFromRow,
  sortSlotsByTier,
  tierSortRank,
} from "../src/model-tier.mjs";
import { readQuotaInPage } from "../src/slot-quota.mjs";
import { sanitizeRequestedModel } from "../src/workspace-routes.mjs";

test("obsolete menu-inference and chrome-badge scrapers are removed", () => {
  assert.equal("inferTierFromModels" in modelTier, false);
  assert.equal("resolveAccountTier" in modelTier, false);
  assert.equal("extractExplicitTierLabelInPage" in modelTier, false);
  assert.equal("parseUsagePlanTier" in modelTier, false);
  assert.equal("parseUsagePlanTierDetail" in modelTier, false);
});

test("server tier matrix matches official plans and unknown fails closed for Neon & Carbon", () => {
  assert.deepEqual(allowedModelIdsForTier("free"), ["auto"]);
  assert.deepEqual(allowedModelIdsForTier("plus"), ["auto", "helium"]);
  assert.deepEqual(allowedModelIdsForTier("pro"), ["auto", "helium", "neon"]);
  assert.deepEqual(allowedModelIdsForTier("ultra"), ["auto", "helium", "neon", "carbon"]);
  // Unknown tier NEVER grants Neon or Carbon
  assert.deepEqual(allowedModelIdsForTier(""), ["auto", "helium"]);
  assert.deepEqual(allowedModelIdsForTier("bogus"), ["auto", "helium"]);
});

test("sanitizeRequestedModel enforces tier server-side including unknown fail-closed", () => {
  assert.equal(sanitizeRequestedModel("carbon", "pro"), "auto");
  assert.equal(sanitizeRequestedModel("carbon", "ultra"), "carbon");
  assert.equal(sanitizeRequestedModel("neon", "free"), "auto");
  assert.equal(sanitizeRequestedModel("neon", "pro"), "neon");
  assert.equal(sanitizeRequestedModel("helium", "plus"), "helium");
  assert.equal(sanitizeRequestedModel("helium", "free"), "auto");
  // Unknown tier: blocks both Carbon and Neon, allows Auto & Helium
  assert.equal(sanitizeRequestedModel("Carbon"), "auto");
  assert.equal(sanitizeRequestedModel("neon"), "auto");
  assert.equal(sanitizeRequestedModel("helium"), "helium");
});

test("normalizeAccountTier handles valid plan labels and rejects upsell/pricing strings", () => {
  assert.equal(normalizeAccountTier("Free"), "free");
  assert.equal(normalizeAccountTier("Plus"), "plus");
  assert.equal(normalizeAccountTier("Pro"), "pro");
  assert.equal(normalizeAccountTier("Google AI Ultra"), "ultra");
  assert.equal(normalizeAccountTier("Google AI Pro (Free trial)"), "pro");
  assert.equal(normalizeAccountTier("Google AI Pro · 免费试用"), "pro");
  assert.equal(normalizeAccountTier("Google One AI Premium"), "pro");
  assert.equal(normalizeAccountTier("Gemini Advanced"), "pro");
  assert.equal(normalizeAccountTier("Google AI Pro · Upgrade to Ultra"), "pro");
  assert.equal(normalizeAccountTier("免费版"), "free");
  // Upsell / pricing strings must NEVER normalize to a paid tier
  assert.equal(normalizeAccountTier("Get Pro"), "");
  assert.equal(normalizeAccountTier("Upgrade to Google AI Pro"), "");
  assert.equal(normalizeAccountTier("Get 2x more usage with AI Plus"), "");
  assert.equal(normalizeAccountTier("Get 5x more usage with AI Ultra"), "");
  assert.equal(normalizeAccountTier("Subscribe to Google AI Plus"), "");
  assert.equal(normalizeAccountTier("Google AI Plus — $4.99/month"), "");
  assert.equal(normalizeAccountTier("$19.99/mo"), "");
  assert.equal(normalizeAccountTier(""), "");
});

test("readVerifiedTierFromRow trusts only authoritative source='usage' rows", () => {
  assert.equal(AUTHORITATIVE_TIER_SOURCE, "usage");
  assert.equal(isAuthoritativeTierSource("usage"), true);
  assert.equal(isAuthoritativeTierSource("badge"), false);
  assert.equal(isAuthoritativeTierSource(""), false);

  assert.equal(readVerifiedTierFromRow({ account_tier: "pro", account_tier_source: "usage" }), "pro");
  assert.equal(readVerifiedTierFromRow({ account_tier: "free", account_tier_source: "usage" }), "free");
  assert.equal(readVerifiedTierFromRow({ account_tier: "pro", account_tier_source: "" }), "");
  assert.equal(readVerifiedTierFromRow({ account_tier: "plus", account_tier_source: "" }), "");
  assert.equal(readVerifiedTierFromRow({ account_tier: "pro", account_tier_source: "badge" }), "");
  assert.equal(readVerifiedTierFromRow({ account_tier: "pro", account_tier_source: "manual" }), "");
  assert.equal(readVerifiedTierFromRow({ account_tier: "bogus", account_tier_source: "usage" }), "");
  assert.equal(readVerifiedTierFromRow(null), "");
});

test("parseUsagePageTier fixture: Free /usage page with AI Plus upsell card positively detects 'free'", () => {
  const freeLines = [
    "Gemini",
    "Agent",
    "NEW",
    "New chat",
    "Library",
    "Luies",
    "Usage limits",
    "Your plan's limits determine how much you can use Gemini over time. Advanced models and features can take up more usage. Learn more",
    "Updated just now",
    "Current usage",
    "info",
    "10% used",
    "Resets at 8:49 PM",
    "Weekly limit",
    "Resets Dec 26 at 5:49 AM",
    "0% used",
    "Get 2x more usage with AI Plus",
    "$4.99",
    "$1.29/month for 3 months",
    "Upgrade",
  ];
  const freeText = freeLines.join("\n");

  // 1. Structured DOM usageHeader mode (no badge sibling next to <h1>Usage limits</h1>)
  const domRes = parseUsagePageTier({
    url: "https://gemini.google.com/usage",
    text: freeText,
    vals: [],
    usageHeader: { found: true, headingText: "Usage limits", badgeText: "", settled: true },
  });
  assert.equal(domRes.tier, "free");
  assert.equal(domRes.settled, true);
  assert.match(domRes.raw, /Usage limits/i);

  // 2. Text-only fallback mode
  const txtRes = parseUsagePageTier({
    url: "https://gemini.google.com/usage",
    text: freeText,
    vals: [],
  });
  assert.equal(txtRes.tier, "free");
  assert.equal(txtRes.settled, true);
});

test("parseUsagePageTier fixture: Pro /usage page with AI Ultra upsell card detects 'pro'", () => {
  const proLines = [
    "Gemini",
    "New chat",
    "Tim Pan",
    "Pro",
    "Usage limits",
    "PRO",
    "Your plan's limits determine how much you can use Gemini over time. Advanced models and features can take up more usage. Learn more",
    "Updated just now",
    "Current usage",
    "info",
    "0% used",
    "Resets at 7:34 PM",
    "Weekly limit",
    "Resets Jan 1 at 1:34 PM",
    "0% used",
    "Get 5x more usage with AI Ultra",
    "$99.99/month",
    "Upgrade",
    "Usage settings",
    "Extra usage",
    "Off",
  ];
  const proText = proLines.join("\n");

  const domRes = parseUsagePageTier({
    url: "https://gemini.google.com/usage",
    text: proText,
    vals: [],
    usageHeader: { found: true, headingText: "Usage limits", badgeText: "PRO", settled: true },
  });
  assert.equal(domRes.tier, "pro");
  assert.equal(domRes.settled, true);
  assert.match(domRes.raw, /PRO/);

  const txtRes = parseUsagePageTier({
    url: "https://gemini.google.com/usage",
    text: proText,
    vals: [],
  });
  assert.equal(txtRes.tier, "pro");
  assert.equal(txtRes.settled, true);
});

test("parseUsagePageTier isolates sidebar chat titles from main /usage content", () => {
  // Free account with a recent chat titled "Current plan: Google AI Pro" in the left sidebar
  const textWithPoisonedSidebar = [
    "Gemini",
    "New chat",
    "Recent",
    "Current plan: Google AI Pro",
    "Usage limits",
    "Your plan's limits determine how much you can use Gemini over time.",
    "Updated just now",
    "Current usage",
    "2% used",
    "Get 2x more usage with AI Plus",
    "$4.99/month",
    "Upgrade",
  ].join("\n");

  const domRes = parseUsagePageTier({
    url: "https://gemini.google.com/usage",
    text: textWithPoisonedSidebar,
    vals: [],
    usageHeader: { found: true, headingText: "Usage limits", badgeText: "", settled: true },
  });
  assert.equal(domRes.tier, "free");

  const txtRes = parseUsagePageTier({
    url: "https://gemini.google.com/usage",
    text: textWithPoisonedSidebar,
    vals: [],
  });
  assert.equal(txtRes.tier, "free");
});

test("parseUsagePageTier rejects upsell-only, unsettled, sign-in, and non-/usage pages as explicit unknown", () => {
  // Upsell-only page (no Usage limits heading, no owned-plan line)
  const upsellOnly = [
    "Upgrade for higher limits",
    "Get 2x more usage with AI Plus",
    "Subscribe to Google AI Plus",
    "Explore Google AI Pro",
    "Available on Google AI Plus and Pro",
    "Google AI Plus — $4.99/month",
    "PRO",
    "Try it today",
    "Get Pro",
  ].join("\n");
  assert.equal(parseUsagePageTier({ url: "https://gemini.google.com/usage", text: upsellOnly }).tier, "");
  assert.equal(parseUsagePageTier("Upgrade for higher limits\nGoogle AI Plus").tier, "");
  assert.equal(parseUsagePageTier("Subscribe to Google AI Plus").tier, "");
  assert.equal(parseUsagePageTier("Need more usage? Google AI Plus gives you higher limits").tier, "");
  assert.equal(parseUsagePageTier("Subscription\nGoogle AI Plus").tier, "");
  assert.equal(parseUsagePageTier("Plan\nGoogle AI Plus").tier, "");
  assert.equal(parseUsagePageTier("New\nPlus\nGet higher limits").tier, "");
  assert.equal(parseUsagePageTier("Pro\nTry it today").tier, "");
  assert.equal(parseUsagePageTier("Google AI Plus — $9.99/mo").tier, "");

  // Unsettled / loading /usage page (header rendered, body not settled yet) -> unknown, NEVER false Free
  const unsettledDom = parseUsagePageTier({
    url: "https://gemini.google.com/usage",
    text: "Gemini\nUsage limits",
    vals: [],
    usageHeader: { found: true, headingText: "Usage limits", badgeText: "", settled: false },
  });
  assert.equal(unsettledDom.tier, "");
  assert.equal(unsettledDom.settled, false);

  const unsettledTxt = parseUsagePageTier({
    url: "https://gemini.google.com/usage",
    text: "Gemini\nUsage limits",
    vals: [],
  });
  assert.equal(unsettledTxt.tier, "");
  assert.equal(unsettledTxt.settled, false);

  // Sign-in gate on /usage -> unknown
  assert.equal(
    parseUsagePageTier({
      url: "https://gemini.google.com/usage",
      text: "Usage limits\nSign in to continue\n0% used",
      usageHeader: { found: true, headingText: "Usage limits", badgeText: "", settled: false },
    }).tier,
    "",
  );

  // Wrong URL (redirected off /usage) -> unknown
  assert.equal(
    parseUsagePageTier({
      url: "https://gemini.google.com/app",
      text: "Usage limits\nPRO\nCurrent usage 0% used",
      usageHeader: { found: true, headingText: "Usage limits", badgeText: "PRO", settled: true },
    }).tier,
    "",
  );
});

test("parseUsagePageTier supports explicit owned-plan lines and Plus/Ultra badges", () => {
  assert.equal(
    parseUsagePageTier("Current plan\nGoogle AI Pro\nCurrent usage 12%\nUpgrade to Google AI Ultra").tier,
    "pro",
  );
  assert.equal(parseUsagePageTier("Your plan: Google AI Ultra\nCurrent usage 5%").tier, "ultra");
  assert.equal(parseUsagePageTier("当前方案：Google AI Plus\n升级到 Google AI Pro").tier, "plus");
  assert.equal(parseUsagePageTier("You're on the free version of Gemini\nUpgrade to Google AI Pro").tier, "free");
  assert.equal(parseUsagePageTier("Current plan: Free").tier, "free");
  assert.equal(
    parseUsagePageTier({
      url: "https://gemini.google.com/usage",
      text: "Usage limits\nULTRA\nCurrent usage 1% used",
      usageHeader: { found: true, headingText: "Usage limits", badgeText: "ULTRA", settled: true },
    }).tier,
    "ultra",
  );
  const longDetail = parseUsagePageTier(`Current plan: ${"Google AI Pro ".repeat(15)}`);
  assert.equal(longDetail.tier, "pro");
  assert.ok(longDetail.raw.length <= 120);
});

test("readQuotaInPage DOM extraction: Pro header skips icon/upsell siblings; Free header yields empty badgeText", () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  try {
    const makeEl = ({ tagName = "SPAN", text = "", href = "", visible = true, isAction = false, children = [] } = {}) => {
      const el = {
        tagName,
        textContent: text,
        hidden: false,
        children,
        parentElement: null,
        offsetParent: visible ? {} : null,
        getBoundingClientRect: () => (visible ? { width: 40, height: 18 } : { width: 0, height: 0 }),
        getAttribute: (k) => {
          if (k === "href") return href;
          if (k === "aria-hidden") return "false";
          return null;
        },
        closest: (sel) => (isAction && sel.includes("a, button") ? el : null),
        querySelector: () => null,
      };
      for (const ch of children) ch.parentElement = el;
      return el;
    };

    globalThis.location = { href: "https://gemini.google.com/usage" };

    // Case 1: Pro header with an icon sibling before the real PRO badge and an interactive Upgrade link
    const h1Pro = makeEl({ tagName: "H1", text: "Usage limits" });
    const iconSib = makeEl({ tagName: "SPAN", text: "info" });
    const upsellSib = makeEl({ tagName: "A", text: "Upgrade", href: "https://one.google.com/plans", isAction: true });
    const proBadge = makeEl({ tagName: "SPAN", text: "PRO" });
    makeEl({ tagName: "DIV", children: [h1Pro, iconSib, upsellSib, proBadge] });

    globalThis.document = {
      body: { innerText: "Usage limits\nPRO\nYour plan's limits\nCurrent usage 1% used" },
      querySelectorAll: (sel) => (sel.includes("h1") ? [h1Pro] : []),
    };
    const proSnap = readQuotaInPage();
    assert.equal(proSnap.usageHeader.found, true);
    assert.equal(proSnap.usageHeader.badgeText, "PRO");
    assert.equal(proSnap.usageHeader.settled, true);
    assert.equal(parseUsagePageTier(proSnap).tier, "pro");

    // Case 2: Free header with NO plan badge sibling (only an interactive Get Plus upsell button)
    const h1Free = makeEl({ tagName: "H1", text: "Usage limits" });
    const freeUpsellBtn = makeEl({ tagName: "BUTTON", text: "Plus", isAction: true });
    makeEl({ tagName: "DIV", children: [h1Free, freeUpsellBtn] });

    globalThis.document = {
      body: { innerText: "Usage limits\nYour plan's limits\nCurrent usage 10% used\nGet 2x more usage with AI Plus\nUpgrade" },
      querySelectorAll: (sel) => (sel.includes("h1") ? [h1Free] : []),
    };
    const freeSnap = readQuotaInPage();
    assert.equal(freeSnap.usageHeader.found, true);
    assert.equal(freeSnap.usageHeader.badgeText, "");
    assert.equal(freeSnap.usageHeader.settled, true);
    assert.equal(parseUsagePageTier(freeSnap).tier, "free");
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test("sortSlotsByTier orders Ultra > Pro > Plus > Free > Unknown stably within tier", () => {
  assert.deepEqual(TIER_SORT_RANK, { ultra: 0, pro: 1, plus: 2, free: 3, "": 4 });
  assert.equal(tierSortRank("ultra"), 0);
  assert.equal(tierSortRank("pro"), 1);
  assert.equal(tierSortRank("plus"), 2);
  assert.equal(tierSortRank("free"), 3);
  assert.equal(tierSortRank(""), 4);
  assert.equal(tierSortRank("unknown"), 4);

  const input = [
    { id: "s1", tier: "free" },
    { id: "s2", tier: "" },
    { id: "s3", tier: "pro" },
    { id: "s4", tier: "free" },
    { id: "s5", tier: "pro" },
    { id: "s6", tier: "ultra" },
    { id: "s7", tier: "plus" },
    { id: "s8", tier: "pro" },
    { id: "s9", tier: "" },
  ];
  const sorted = sortSlotsByTier(input);
  assert.deepEqual(
    sorted.map((s) => s.id),
    ["s6", "s3", "s5", "s8", "s7", "s1", "s4", "s2", "s9"],
  );
  // Does not mutate caller array
  assert.equal(input[0].id, "s1");
});

test("modelsForTier / filterModelsForTier catalog order, locked upsell chips, and hydrogen alias", () => {
  assert.equal(accountTierLabel("free"), "Free");
  assert.equal(accountTierLabel("plus"), "Plus");
  assert.equal(accountTierLabel("pro"), "Pro");
  assert.equal(accountTierLabel("ultra"), "Ultra");
  assert.equal(accountTierLabel(""), "");

  assert.deepEqual(modelsForTier("ultra").map((m) => m.id), ["auto", "helium", "neon", "carbon"]);
  const carbon = modelsForTier("ultra").find((m) => m.id === "carbon");
  assert.equal(carbon.triggerLabel, "Carbon");
  assert.equal(carbon.title, "Code & complex work");
  assert.equal(carbon.subtitle, "4 Carbon");

  assert.deepEqual(
    filterModelsForTier([{ id: "carbon", locked: true }, { id: "neon" }], "pro").map((m) => m.id),
    ["auto", "helium", "neon"],
  );
  assert.deepEqual(
    filterModelsForTier([{ id: "auto" }, { id: "helium" }, { id: "neon" }], "free").map((m) => m.id),
    ["auto"],
  );
  assert.equal(coerceModelForTier("gemini-2.5-pro", "pro"), "gemini-2.5-pro");

  // Bare PRO/PLUS/ULTRA badge chips on unchecked menu items are unavailable upsells
  assert.equal(isUnavailableModelEntry({ id: "neon", badge: "PRO" }), true);
  assert.equal(isUnavailableModelEntry({ id: "helium", badge: "PLUS" }), true);
  assert.equal(isUnavailableModelEntry({ id: "carbon", badge: "ULTRA" }), true);
  assert.equal(isUnavailableModelEntry({ id: "neon", badge: "PRO", checked: true }), false);
  assert.equal(isUnavailableModelEntry({ id: "neon", upsell: true }), true);

  // Legacy hydrogen -> helium alias
  assert.equal(coerceModelForTier("hydrogen", "plus"), "helium");
  assert.equal(sanitizeRequestedModel("4 Hydrogen", "pro"), "helium");
  const filtered = filterModelsForTier(
    [{ id: "hydrogen", triggerLabel: "Hydrogen", modeId: "abc123abc123" }],
    "plus",
  );
  assert.deepEqual(filtered.map((m) => m.id), ["auto", "helium"]);
  const helium = filtered.find((m) => m.id === "helium");
  assert.equal(helium.triggerLabel, "Helium");
  assert.equal(helium.modeId, "abc123abc123");
});
