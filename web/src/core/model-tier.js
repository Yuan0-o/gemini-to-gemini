// Account-tier model gating (web mirror of server/src/model-tier.mjs).
//
// Official Gemini model picker by Google AI plan:
//   Free  -> Auto only (Helium serves behind Auto, no manual entries)
//   Plus  -> Auto + Helium
//   Pro   -> Auto + Helium + Neon
//   Ultra -> Auto + Helium + Neon + Carbon
// Helium replaced Hydrogen upstream (2026-12); legacy "hydrogen" ids
// alias to "helium" everywhere so cached prefs/conversations migrate.
//
// Tier is detected from the slot's signed-in Google account (tier label
// scraped from the Gemini page) and, as a fallback, inferred from the
// model menu the upstream page actually offers. Unknown tier never
// grants Carbon: it allows up to Neon so a Pro slot whose label scrape
// missed still works, while Carbon stays Ultra-only.

export const MODEL_CATALOG = Object.freeze([
  Object.freeze({ id: "auto", triggerLabel: "Auto", title: "Auto", subtitle: "Adapts to your needs", taskAllowed: false }),
  Object.freeze({ id: "helium", triggerLabel: "Helium", title: "Everyday help", subtitle: "Helium", taskAllowed: true }),
  Object.freeze({ id: "neon", triggerLabel: "Neon", title: "Deeper analysis", subtitle: "4 Neon", taskAllowed: true }),
  Object.freeze({ id: "carbon", triggerLabel: "Carbon", title: "Code & complex work", subtitle: "4 Carbon", taskAllowed: true }),
]);

export const ACCOUNT_TIERS = Object.freeze(["free", "plus", "pro", "ultra"]);

const TIER_LABELS = Object.freeze({ free: "Free", plus: "Plus", pro: "Pro", ultra: "Ultra" });

const ALLOWED_BY_TIER = Object.freeze({
  free: Object.freeze(["auto"]),
  plus: Object.freeze(["auto", "helium"]),
  pro: Object.freeze(["auto", "helium", "neon"]),
  ultra: Object.freeze(["auto", "helium", "neon", "carbon"]),
  // Unknown: never Carbon.
  "": Object.freeze(["auto", "helium", "neon"]),
});

export function normalizeAccountTier(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (ACCOUNT_TIERS.includes(s)) return s;
  if (/\bultra\b|至尊|旗舰/.test(s)) return "ultra";
  if (/\bpro\b|专业版|高级版/.test(s)) return "pro";
  if (/\bplus\b|增强版/.test(s)) return "plus";
  if (/\bfree\b|免费/.test(s)) return "free";
  return "";
}

export function accountTierLabel(tier) {
  return TIER_LABELS[normalizeAccountTier(tier)] || "";
}

export function allowedModelIdsForTier(tier) {
  return [...(ALLOWED_BY_TIER[normalizeAccountTier(tier)] || ALLOWED_BY_TIER[""])];
}

export function normalizeModelId(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  // Legacy alias: Hydrogen was replaced by Helium upstream.
  if (s.includes("hydrogen")) return "helium";
  const hit = MODEL_CATALOG.find((m) => s === m.id || s.includes(m.id));
  return hit ? hit.id : s;
}

// Coerce a requested model to one the tier may use. Empty stays empty
// (caller defaults); over-tier catalog ids fall back to Auto. Non-catalog
// ids (legacy upstream mode ids like gemini-2.5-pro) pass through: the
// upstream menu itself decides whether they exist for the account.
export function coerceModelForTier(rawModel, tier) {
  const raw = String(rawModel ?? "").trim();
  if (!raw) return "";
  const id = normalizeModelId(raw);
  if (!MODEL_CATALOG.some((m) => m.id === id)) return raw;
  return allowedModelIdsForTier(tier).includes(id) ? id : "auto";
}

export function modelsForTier(tier) {
  const allowed = new Set(allowedModelIdsForTier(tier));
  return MODEL_CATALOG.filter((m) => allowed.has(m.id)).map((m) => ({ ...m }));
}

// Filter/merge a scraped upstream model list down to the tier's models,
// keeping catalog order and filling any missing entry from the catalog.
export function filterModelsForTier(models, tier) {
  const allowed = allowedModelIdsForTier(tier);
  const byId = new Map();
  for (const m of Array.isArray(models) ? models : []) {
    const id = normalizeModelId(m?.id ?? m);
    if (id && allowed.includes(id) && !byId.has(id)) byId.set(id, m);
  }
  return allowed.map((id) => {
    const scraped = byId.get(id);
    const catalog = MODEL_CATALOG.find((m) => m.id === id);
    return scraped && typeof scraped === "object"
      ? { ...catalog, ...scraped, id, triggerLabel: catalog.triggerLabel, title: catalog.title, subtitle: catalog.subtitle }
      : { ...catalog };
  });
}

// Infer entitlement from the upstream menu itself: Carbon offered means
// Ultra, Neon means Pro, a manual Helium entry means Plus, Auto-only
// means Free. Returns "" when the list carries no signal.
export function inferTierFromModels(models) {
  const ids = new Set(
    (Array.isArray(models) ? models : []).map((m) => normalizeModelId(m?.id ?? m)).filter(Boolean),
  );
  if (ids.has("carbon")) return "ultra";
  if (ids.has("neon")) return "pro";
  if (ids.has("helium")) return "plus";
  if (ids.has("auto")) return "free";
  return "";
}

// Effective tier: explicit label wins; otherwise menu inference.
export function resolveAccountTier(rawTier, models) {
  return normalizeAccountTier(rawTier) || inferTierFromModels(models);
}
