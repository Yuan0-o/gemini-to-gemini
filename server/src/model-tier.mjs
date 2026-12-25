// Account-tier model gating.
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

const USAGE_UPSELL_BEFORE_RE =
  /\b(upgrade|get|try|switch\s+to|unlock|compare|start\s+(?:a\s+)?(?:free\s+)?trial|learn\s+more|view\s+plans?|see\s+plans?|subscribe|explore|available\s+(?:with|on)|included\s+in|more\s+with|need\s+more)\b|升级|试用|获取|切换至|比较方案|了解更多|查看方案|订阅/i;
const USAGE_LABEL_PREFIX_RE =
  /^(?:(?:current|your|active)\s+plan|当前方案|您的方案|当前订阅|订阅方案|会员等级)\s*[:：]?\s*(.*)$|^(?:plan|subscription|membership|方案)\s*[:：]\s*(.+)$/i;
const USAGE_EXPLICIT_PLAN_RE =
  /\b(?:google\s+(?:one\s+)?ai\s+(?:ultra|pro|plus|free)|google\s+one\s+ai\s+premium|gemini\s+(?:advanced|ultra|pro|plus|free))\b|google\s+ai\s*(?:至尊版?|旗舰版?|专业版|高级版|增强版|免费版)/i;
const USAGE_FREE_PROSE_RE =
  /\b(?:you(?:'re|\s+are)\s+on\s+(?:the\s+)?free\s+(?:plan|tier|version)(?:\s+of\s+gemini)?|free\s+(?:plan|tier|version)|gemini\s+free)\b|免费版/i;
const USAGE_PRICING_RE =
  /\$\s*\d|€\s*\d|£\s*\d|¥\s*\d|\/\s*(?:mo(?:nth)?|yr|year)\b|per\s+(?:month|year)|每月|每年/i;
const USAGE_MULTI_PLAN_RE =
  /\b(?:and|or)\s+(?:google\s+(?:one\s+)?ai\s+)?(?:ultra|pro|plus)\b/i;
const USAGE_GENERIC_HEADER_RE = /^(?:plans?|subscriptions?|memberships?|方案|订阅)$/i;
const USAGE_STANDALONE_FREE_RE = /^(?:free|免费版?)$/i;

function truncateTierRaw(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim().slice(0, 120);
}

function stripUsageUpsellTail(line) {
  return String(line || "")
    .replace(/(?:[·•|—–-]\s*)?(?:\b(?:upgrade|get|try|switch\s+to|subscribe|explore|see\s+plans?|view\s+plans?)\b|升级|订阅).*$/i, "")
    .trim();
}

function isUsageUpsellLine(line, matchIndex = line.length) {
  return USAGE_UPSELL_BEFORE_RE.test(String(line || "").slice(0, matchIndex));
}

// Parse the owned plan tier from gemini.google.com/usage body text,
// returning both the normalized tier and a <=120-char raw matched snippet.
// Upsell copy ("Upgrade to Google AI Ultra", "Subscribe to Google AI Plus",
// two-line promo cards, pricing lines) must never promote the tier.
// Free /usage pages may omit "Free" entirely: absence of a paid plan
// returns "" and never promotes to plus/pro/ultra.
export function parseUsagePlanTierDetail(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return { tier: "", raw: "" };

  // Pass 1: Strict labeled plan line (highest confidence).
  // Generic section headers ("Plan", "Subscription", "Membership") without a colon are ignored.
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(USAGE_LABEL_PREFIX_RE);
    if (!m) continue;
    const inlineCandidate = (m[1] || m[2] || "").trim();
    const usedNextLine = !inlineCandidate;
    const candidate = inlineCandidate || lines[i + 1] || "";
    if (!candidate) continue;
    if (new RegExp("^\\s*(?:" + USAGE_UPSELL_BEFORE_RE.source + ")", "i").test(candidate)) continue;
    if (USAGE_PRICING_RE.test(candidate)) continue;
    const tier = normalizeAccountTier(stripUsageUpsellTail(candidate));
    if (tier) {
      return {
        tier,
        raw: truncateTierRaw(usedNextLine ? `${lines[i]} ${candidate}` : lines[i]),
      };
    }
  }

  // Pass 2: Explicit product plan name on a non-upsell, non-pricing, non-multi-plan line.
  // Also rejects matches immediately following an upsell line (two-line promo cards).
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const prevLine = i > 0 ? lines[i - 1] : "";
    if (USAGE_PRICING_RE.test(line)) continue;
    if (prevLine && (USAGE_UPSELL_BEFORE_RE.test(prevLine) || USAGE_GENERIC_HEADER_RE.test(prevLine))) continue;

    const freeMatch = line.match(USAGE_FREE_PROSE_RE);
    if (freeMatch && !isUsageUpsellLine(line, freeMatch.index)) {
      return { tier: "free", raw: truncateTierRaw(line) };
    }

    const m = line.match(USAGE_EXPLICIT_PLAN_RE);
    if (!m || isUsageUpsellLine(line, m.index)) continue;
    const afterMatch = line.slice(m.index + m[0].length);
    if (USAGE_MULTI_PLAN_RE.test(afterMatch)) continue;
    const tier = normalizeAccountTier(stripUsageUpsellTail(line.slice(m.index))) || normalizeAccountTier(m[0]);
    if (tier) return { tier, raw: truncateTierRaw(line) };
  }

  // Pass 3: Standalone "Free" line near top of page (first 15 lines) when no upsell precedes it.
  // Paid tiers (Plus/Pro/Ultra) are NEVER matched standalone to prevent promo pills from promoting Free accounts.
  const topLines = lines.slice(0, 15);
  for (let i = 0; i < topLines.length; i += 1) {
    const line = topLines[i];
    if (!USAGE_STANDALONE_FREE_RE.test(line)) continue;
    if (i > 0 && USAGE_UPSELL_BEFORE_RE.test(topLines[i - 1])) continue;
    const tier = normalizeAccountTier(line);
    if (tier === "free") return { tier: "free", raw: truncateTierRaw(line) };
  }

  return { tier: "", raw: "" };
}

export function parseUsagePlanTier(text) {
  return parseUsagePlanTierDetail(text).tier;
}

// Strict chrome badge extractor run inside the Gemini page context.
// Only checks verified direct badge selectors with visibility, tier-text,
// and upsell/one.google.com/subscriptions exclusion — never sweeps arbitrary
// header/sidenav text nodes that catch promo pills.
export function extractExplicitTierLabelInPage() {
  const UPSELL_RE =
    /\b(upgrade|get|try|unlock|subscribe|switch|compare|start\s+trial|explore|see\s+plans?|view\s+plans?)\b|升级|试用|获取|订阅/i;
  const UPSELL_HREF_RE = /one\.google\.com|\/subscriptions|upgrade|upsell|plans/i;
  const TIER_TEXT_RE =
    /^(?:(?:google\s+(?:one\s+)?ai|gemini)\s+)?(?:ultra|pro|plus|free|advanced)(?:\s*plan)?$|^google\s+one\s+ai\s+premium$|^(?:免费版?|增强版|专业版|高级版|至尊版?|旗舰版?)$/i;
  const isElVisible = (el) => {
    if (!el || el.hidden || el.getAttribute?.("aria-hidden") === "true") return false;
    if (typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      if (r && r.width === 0 && r.height === 0) return false;
    } else if (el.offsetParent === null) {
      return false;
    }
    return true;
  };
  const directNodes = document.querySelectorAll(
    ".mavatar-tier-label, bard-sidenav .tier-label, side-navigation-v2 .tier-label, [data-test-id='tier-label'], [data-test-id='plan-badge'], [data-test-id='subscription-badge']"
  );
  for (const direct of directNodes) {
    if (!isElVisible(direct)) continue;
    const txt = String(direct.textContent || "").replace(/\s+/g, " ").trim();
    if (!txt || txt.length > 32 || !TIER_TEXT_RE.test(txt)) continue;
    const actionAncestor = direct.closest?.("a, button, [role='button']");
    const checkNode = actionAncestor || direct;
    const checkText = `${String(checkNode.textContent || "")} ${String(checkNode.getAttribute?.("aria-label") || "")}`;
    const selfHref = String(direct.getAttribute?.("href") || "");
    const ancestorHref = String(checkNode.getAttribute?.("href") || "");
    if (UPSELL_RE.test(checkText) || UPSELL_HREF_RE.test(selfHref) || UPSELL_HREF_RE.test(ancestorHref)) {
      continue;
    }
    return txt;
  }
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
    if (m && typeof m === "object" && isUnavailableModelEntry(m)) continue;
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

// Locked/disabled/upsell menu entries are not entitlement. Upstream
// shows Carbon (and sometimes Neon) as an upgrade teaser on lower
// plans, so those entries must not raise the inferred tier.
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
