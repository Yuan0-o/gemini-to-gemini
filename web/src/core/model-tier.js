// Account-tier model gating (web mirror of server/src/model-tier.mjs).
//
// Official Gemini model picker by Google AI plan:
//   Free    -> Auto only (Helium serves behind Auto, no manual entries)
//   Plus    -> Auto + Helium
//   Pro     -> Auto + Helium + Neon
//   Ultra   -> Auto + Helium + Neon + Carbon
//   Unknown -> Auto + Helium (NEVER grants Neon or Carbon)
//
// The client NEVER infers subscription tier from scraped model menus or
// DOM pills. One authoritative tier value flows server -> UI.

export const MODEL_CATALOG = Object.freeze([
  Object.freeze({ id: "auto", triggerLabel: "Auto", title: "Auto", subtitle: "Adapts to your needs", taskAllowed: false }),
  Object.freeze({ id: "helium", triggerLabel: "Helium", title: "Everyday help", subtitle: "Helium", taskAllowed: true }),
  Object.freeze({ id: "neon", triggerLabel: "Neon", title: "Deeper analysis", subtitle: "4 Neon", taskAllowed: true }),
  Object.freeze({ id: "carbon", triggerLabel: "Carbon", title: "Code & complex work", subtitle: "4 Carbon", taskAllowed: true }),
]);

export const ACCOUNT_TIERS = Object.freeze(["free", "plus", "pro", "ultra"]);

const TIER_LABELS = Object.freeze({
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  ultra: "Ultra",
});

export const TIER_SORT_RANK = Object.freeze({
  ultra: 0,
  pro: 1,
  plus: 2,
  free: 3,
  "": 4,
});

const ALLOWED_BY_TIER = Object.freeze({
  free: Object.freeze(["auto"]),
  plus: Object.freeze(["auto", "helium"]),
  pro: Object.freeze(["auto", "helium", "neon"]),
  ultra: Object.freeze(["auto", "helium", "neon", "carbon"]),
  // Unknown: fail-closed for high tiers — NEVER grants Neon or Carbon.
  "": Object.freeze(["auto", "helium"]),
});

const UPSELL_VERB_RE =
  /\b(?:upgrade|get|try|switch\s+to|unlock|compare|start\s+(?:a\s+)?(?:free\s+)?trial|learn\s+more|view\s+plans?|see\s+plans?|subscribe|explore|available\s+(?:with|on)|included\s+in|more\s+(?:usage\s+)?with|need\s+more)\b|升级|试用|获取|切换至|比较方案|了解更多|查看方案|订阅/i;
const UPSELL_TAIL_RE =
  /(?:[·•|—–-]\s*)?(?:\b(?:upgrade|get|try|switch\s+to|subscribe|explore|see\s+plans?|view\s+plans?)\b|升级|订阅).*$/i;
const PRICING_RE =
  /\$\s*\d|€\s*\d|£\s*\d|¥\s*\d|\/\s*(?:mo(?:nth)?|yr|year)\b|per\s+(?:month|year)|每月|每年/i;

export function normalizeAccountTier(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (ACCOUNT_TIERS.includes(s)) return s;
  const withoutTrial = s.replace(/\bfree\s+trial\b|免费试用/gi, " ");
  const cleaned = withoutTrial.replace(UPSELL_TAIL_RE, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (UPSELL_VERB_RE.test(cleaned) || PRICING_RE.test(cleaned)) return "";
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

export function tierSortRank(rawTier) {
  const clean = normalizeAccountTier(rawTier);
  return Object.prototype.hasOwnProperty.call(TIER_SORT_RANK, clean)
    ? TIER_SORT_RANK[clean]
    : TIER_SORT_RANK[""];
}

export function sortSlotsByTier(slots, getTier = (s) => s?.tier ?? s?.accountTier ?? "") {
  if (!Array.isArray(slots)) return [];
  return slots
    .map((slot, index) => ({ slot, index, rank: tierSortRank(getTier(slot)) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.slot);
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

// Locked/disabled/upsell menu entries are never treated as usable model entries.
export function isUnavailableModelEntry(m) {
  if (!m || typeof m !== "object") return false;
  if (m.available === false || m.disabled === true || m.locked === true || m.upsell === true) return true;
  const flags = [m.ariaDisabled, m["aria-disabled"], m.state, m.availability]
    .map((v) => String(v ?? "").trim().toLowerCase())
    .join(" ");
  if (/\b(true|disabled|locked|unavailable|upsell|upgrade)\b/.test(flags)) return true;
  const badge = String(m.badge ?? "").trim();
  const isActive = m.checked === true || m.active === true || m.selected === true || m["aria-checked"] === "true";
  if (badge && !isActive && /^(?:pro|plus|ultra)$/i.test(badge)) return true;
  const text = [m.title, m.subtitle, m.label, m.badge, m.description]
    .map((v) => String(v ?? ""))
    .join(" ")
    .toLowerCase();
  return /\b(upgrade|locked|ultra only|pro only|plus only)\b|升级|仅限\s*(ultra|pro|plus)|需要\s*(ultra|pro|plus)/.test(text);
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
