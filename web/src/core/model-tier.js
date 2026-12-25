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
// model menu the upstream page actually offers. Carbon is Ultra-only
// and requires an explicit Ultra label: upstream menus can show Carbon
// as a locked upsell entry on Pro accounts, so mere menu presence must
// never infer Ultra. Unknown tier never grants Carbon.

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
  // Strip trial qualifiers so "Google AI Pro (Free trial)" does not match "free".
  const cleaned = s.replace(/\bfree\s+trial\b|免费试用/gi, " ");
  // A label mentioning several plans (e.g. "Google AI Pro · Upgrade to
  // Ultra") describes the lower, owned plan plus an upsell target.
  // Return the lowest mentioned tier so upsell copy can never grant
  // Carbon to a Pro account.
  const mentioned = [];
  if (/\bfree\b|免费/.test(cleaned)) mentioned.push("free");
  if (/\bplus\b|增强版/.test(cleaned)) mentioned.push("plus");
  if (/\bpro\b|\bgoogle\s+one\s+ai\s+premium\b|\bgemini\s+advanced\b|专业版|高级版/.test(cleaned)) mentioned.push("pro");
  if (/\bultra\b|至尊|旗舰/.test(cleaned)) mentioned.push("ultra");
  return mentioned[0] || "";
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

// Task mode cannot run on Auto: keep a valid task model, else pick the
// highest task-allowed tier model; null when the tier has none (Free).
export function coerceTaskModel(rawModel, tier = "") {
  const allowed = new Set(allowedModelIdsForTier(tier));
  const taskModels = MODEL_CATALOG.filter((m) => m.taskAllowed && allowed.has(m.id));
  if (taskModels.length === 0) return null;
  const wanted = normalizeModelId(rawModel);
  const hit = taskModels.find((m) => m.id === wanted);
  return hit ? hit.id : taskModels[taskModels.length - 1].id;
}

export function isTaskAllowedModel(rawModel, tier = "") {
  const id = normalizeModelId(rawModel);
  const entry = MODEL_CATALOG.find((m) => m.id === id);
  return Boolean(entry?.taskAllowed && allowedModelIdsForTier(tier).includes(id));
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
    if (m && typeof m === "object" && isUnavailableModelEntry(m)) continue;
    const id = normalizeModelId(m?.id ?? m);
    if (id && allowed.includes(id) && !byId.has(id)) byId.set(id, m);
  }
  return allowed.map((id) => {
    const scraped = byId.get(id);
    const catalog = MODEL_CATALOG.find((m) => m.id === id);
    return scraped && typeof scraped === "object"
      ? { ...catalog, ...scraped, id, triggerLabel: catalog.triggerLabel, title: catalog.title, subtitle: catalog.subtitle, taskAllowed: catalog.taskAllowed }
      : { ...catalog };
  });
}

// Locked/disabled/upsell menu entries are not entitlement. Upstream
// shows Carbon (and sometimes Neon) as an upgrade teaser on lower
// plans, so those entries must not raise the inferred tier.
export function isUnavailableModelEntry(m) {
  if (!m || typeof m !== "object") return false;
  if (m.available === false || m.disabled === true || m.locked === true) return true;
  const flags = [m.ariaDisabled, m["aria-disabled"], m.state, m.availability]
    .map((v) => String(v ?? "").trim().toLowerCase())
    .join(" ");
  if (/\b(true|disabled|locked|unavailable|upsell|upgrade)\b/.test(flags)) return true;
  const text = [m.title, m.subtitle, m.label, m.badge, m.description]
    .map((v) => String(v ?? ""))
    .join(" ")
    .toLowerCase();
  return /\b(upgrade|locked|ultra only|pro only|plus only)\b|升级|仅限\s*(ultra|pro|plus)|需要\s*(ultra|pro|plus)/.test(text);
}

// Infer entitlement from the upstream menu itself, capped at Pro:
// Neon means Pro, a manual Helium entry means Plus, Auto-only means
// Free. Carbon in the menu never infers Ultra (locked upsell on Pro);
// only an explicit Ultra account label grants Carbon. Returns "" when
// the list carries no signal.
export function inferTierFromModels(models) {
  const ids = new Set(
    (Array.isArray(models) ? models : [])
      .filter((m) => !isUnavailableModelEntry(m))
      .map((m) => normalizeModelId(m?.id ?? m))
      .filter(Boolean),
  );
  if (ids.has("neon")) return "pro";
  if (ids.has("helium")) return "plus";
  if (ids.has("auto")) return "free";
  return "";
}

// Effective tier: explicit label wins; otherwise menu inference.
export function resolveAccountTier(rawTier, models) {
  return normalizeAccountTier(rawTier) || inferTierFromModels(models);
}
