// Subscription-tier model gating, authoritative /usage tier parsing,
// and server-side slot ordering (rebuilt from scratch).
//
// Official Gemini model picker by Google AI plan:
//   Free    -> Auto only (Helium serves behind Auto, no manual entries)
//   Plus    -> Auto + Helium
//   Pro     -> Auto + Helium + Neon
//   Ultra   -> Auto + Helium + Neon + Carbon
//   Unknown -> Auto + Helium (NEVER grants Neon or Carbon)
//
// Helium replaced Hydrogen upstream (2026-12); legacy "hydrogen" ids
// alias to "helium" everywhere so cached prefs/conversations migrate.
//
// Single authoritative source per slot:
//   The slot's signed-in https://gemini.google.com/usage page (source = "usage").
//   - Paid plans render a plan badge right beside the primary "Usage limits"
//     heading (PLUS / PRO / ULTRA) or an explicit owned-plan line.
//   - Free accounts render a settled "Usage limits" page with NO paid plan
//     badge beside the heading (positively detectable as "free").
//   - Unsettled/loading pages, non-/usage pages, sign-in gates, and upsell-only
//     pages return "" (explicit unknown).
//   - Chrome header/sidenav badges and model-menu inference are NOT used.

export const MODEL_CATALOG = Object.freeze([
  Object.freeze({ id: "auto", triggerLabel: "Auto", title: "Auto", subtitle: "Adapts to your needs", taskAllowed: false }),
  Object.freeze({ id: "helium", triggerLabel: "Helium", title: "Everyday help", subtitle: "Helium", taskAllowed: true }),
  Object.freeze({ id: "neon", triggerLabel: "Neon", title: "Deeper analysis", subtitle: "4 Neon", taskAllowed: true }),
  Object.freeze({ id: "carbon", triggerLabel: "Carbon", title: "Code & complex work", subtitle: "4 Carbon", taskAllowed: true }),
]);

export const ACCOUNT_TIERS = Object.freeze(["free", "plus", "pro", "ultra"]);
export const AUTHORITATIVE_TIER_SOURCE = "usage";

const TIER_LABELS = Object.freeze({
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  ultra: "Ultra",
});

// Slot listing order (ascending sort key):
//   Ultra (0) > Pro (1) > Plus (2) > Free (3) > Unknown (4)
// Paid tiers strictly precede Free; Unknown sits last so unverified or
// signed-out slots never float above verified Pro/Free slots.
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
const SIGN_IN_GATE_RE =
  /\b(?:sign\s+in\s+to\s+(?:continue|use\s+gemini)|you(?:'ve|\s+have)\s+been\s+signed\s+out)\b|请先登录|使用前请登录|已退出登录|已退出账号/i;
const PURE_PLAN_BADGE_RE =
  /^(?:(?:google\s+(?:one\s+)?ai|gemini|ai)\s+)?(?:ultra|pro|plus|free|advanced)(?:\s*(?:plan|tier))?$|^google\s+one\s+ai\s+premium$|^(?:免费版?|增强版|专业版|高级版|至尊版?|旗舰版?)$/i;
const USAGE_LABEL_PREFIX_RE =
  /^(?:(?:current|your|active)\s+plan|当前方案|您的方案|当前订阅|订阅方案|会员等级)\s*[:：]?\s*(.*)$|^(?:plan|subscription|membership|方案)\s*[:：]\s*(.+)$/i;
const USAGE_FREE_PROSE_RE =
  /\b(?:you(?:'re|\s+are)\s+on\s+(?:the\s+)?free\s+(?:plan|tier|version)(?:\s+of\s+gemini)?|free\s+(?:plan|tier|version)|gemini\s+free)\b|免费版/i;
const USAGE_HEADING_LINE_RE =
  /^(usage\s+limits?|用量上限|用量限制|使用限额|使用上限|使用量上限|使用量限制)(?:\s+(.+))?$/i;
const USAGE_BODY_MARKER_RE =
  /\b(?:your\s+plan(?:'s)?\s+limits|current\s+usage|weekly\s+limit|usage\s+(?:is\s+)?not\s+(?:available|tracked)|usage\s+isn'?t\s+(?:available|tracked)|updated\s+just\s+now)\b|\b\d{1,3}\s*%\s*(?:used|left|remaining)\b|当前用量|每周限|方案限|已使用|剩余\s*\d{1,3}\s*%|用量不可用|使用量不可用/i;

function truncateTierRaw(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim().slice(0, 120);
}

function stripUpsellTail(line) {
  return String(line || "").replace(UPSELL_TAIL_RE, "").trim();
}

export function isAuthoritativeTierSource(source) {
  return String(source || "").trim().toLowerCase() === AUTHORITATIVE_TIER_SOURCE;
}

export function normalizeAccountTier(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (ACCOUNT_TIERS.includes(s)) return s;
  // Strip trial qualifiers ("Google AI Pro (Free trial)") and trailing upsell clauses
  // ("Google AI Pro · Upgrade to Ultra") before checking for upsell verbs.
  const withoutTrial = s.replace(/\bfree\s+trial\b|免费试用/gi, " ");
  const cleaned = stripUpsellTail(withoutTrial).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  // Reject upsell/pricing strings outright so "Get Pro" / "Upgrade to Pro" / "$19.99/mo"
  // can never normalize to a paid tier.
  if (UPSELL_VERB_RE.test(cleaned) || PRICING_RE.test(cleaned)) return "";
  const mentioned = [];
  if (/\bfree\b|免费/.test(cleaned)) mentioned.push("free");
  if (/\bplus\b|增强版/.test(cleaned)) mentioned.push("plus");
  if (/\bpro\b|\bgoogle\s+one\s+ai\s+premium\b|\bgemini\s+advanced\b|专业版|高级版/.test(cleaned)) mentioned.push("pro");
  if (/\bultra\b|至尊|旗舰/.test(cleaned)) mentioned.push("ultra");
  return mentioned[0] || "";
}

export function readVerifiedTierFromRow(row) {
  if (!row || typeof row !== "object") return "";
  if (!isAuthoritativeTierSource(row.account_tier_source)) return "";
  return normalizeAccountTier(row.account_tier || "");
}

function parsePurePlanBadge(raw) {
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 40) return "";
  if (UPSELL_VERB_RE.test(clean) || PRICING_RE.test(clean)) return "";
  if (!PURE_PLAN_BADGE_RE.test(clean)) return "";
  return normalizeAccountTier(clean);
}

function parseExplicitLabeledPlan(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = line.match(USAGE_LABEL_PREFIX_RE);
    if (m) {
      const inlineCandidate = (m[1] || m[2] || "").trim();
      const usedNextLine = !inlineCandidate;
      const candidate = inlineCandidate || lines[i + 1] || "";
      if (!candidate || PRICING_RE.test(candidate)) continue;
      if (new RegExp("^\\s*(?:" + UPSELL_VERB_RE.source + ")", "i").test(candidate)) continue;
      const tier = normalizeAccountTier(candidate);
      if (tier) {
        return {
          tier,
          raw: truncateTierRaw(usedNextLine ? `${line} ${candidate}` : line),
          settled: true,
        };
      }
      continue;
    }
    if (!PRICING_RE.test(line)) {
      const freeMatch = line.match(USAGE_FREE_PROSE_RE);
      if (freeMatch && !UPSELL_VERB_RE.test(line.slice(0, freeMatch.index))) {
        return { tier: "free", raw: truncateTierRaw(line), settled: true };
      }
    }
  }
  return null;
}

function hasSettledUsageBody(text, vals) {
  if (Array.isArray(vals) && vals.length >= 1) return true;
  if (USAGE_BODY_MARKER_RE.test(String(text || ""))) return true;
  return false;
}

// Parse the authoritative subscription tier from a gemini.google.com/usage
// DOM snapshot ({ url, text, vals, usageHeader }) or raw body text.
// Returns { tier: "free"|"plus"|"pro"|"ultra"|"", raw: string, settled: boolean }.
export function parseUsagePageTier(input) {
  const isObj = Boolean(input && typeof input === "object");
  const url = isObj ? String(input.url || "").trim() : "";
  const text = isObj ? String(input.text || "") : String(input || "");
  const vals = isObj && Array.isArray(input.vals) ? input.vals : [];
  const usageHeader = isObj && input.usageHeader && typeof input.usageHeader === "object" ? input.usageHeader : null;

  if (url && !/gemini\.google\.com\/usage/i.test(url)) {
    return { tier: "", raw: "", settled: false };
  }
  if (SIGN_IN_GATE_RE.test(text)) {
    return { tier: "", raw: "", settled: false };
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Locate the primary "Usage limits" heading in text so left-sidebar chrome
  // (including chat titles and sidenav badges) above the heading can never
  // pollute main /usage plan detection.
  const headingIdx = lines.findIndex((l) => USAGE_HEADING_LINE_RE.test(l));
  const mainLines = headingIdx >= 0 ? lines.slice(headingIdx) : lines;
  const afterHeadingLines = headingIdx >= 0 ? lines.slice(headingIdx + 1) : lines;
  const afterHeadingText = afterHeadingLines.join("\n");

  // 1. Structured DOM heading check (primary when running in Playwright):
  //    Paid plans render a visible non-upsell plan pill beside <h1>Usage limits</h1>;
  //    Free accounts render a settled <h1>Usage limits</h1> with NO plan pill.
  if (usageHeader && usageHeader.found === true) {
    const headingLabel = truncateTierRaw(usageHeader.headingText || "Usage limits");
    if (usageHeader.badgeText) {
      const badgeTier = parsePurePlanBadge(usageHeader.badgeText);
      if (badgeTier) {
        return {
          tier: badgeTier,
          raw: truncateTierRaw(`${headingLabel} · ${usageHeader.badgeText}`),
          settled: true,
        };
      }
    }
    const labeled = parseExplicitLabeledPlan(afterHeadingLines);
    if (labeled) return labeled;

    if (usageHeader.settled === true || hasSettledUsageBody(afterHeadingText, vals)) {
      return {
        tier: "free",
        raw: truncateTierRaw(`${headingLabel} (no paid plan badge)`),
        settled: true,
      };
    }
    return { tier: "", raw: "", settled: false };
  }

  if (!lines.length) return { tier: "", raw: "", settled: false };

  // 2. Real /usage text layout anchored on the "Usage limits" heading:
  //    Paid:  "Usage limits" followed immediately by a pure plan token ("PRO" / "PLUS" / "ULTRA")
  //    Free:  "Usage limits" followed directly by usage description/meters (no paid badge)
  if (headingIdx >= 0) {
    const m = lines[headingIdx].match(USAGE_HEADING_LINE_RE);
    const headingText = m[1];
    const inlineTail = (m[2] || "").trim();
    if (inlineTail) {
      const inlineTier = parsePurePlanBadge(inlineTail);
      if (inlineTier) {
        return { tier: inlineTier, raw: truncateTierRaw(`${headingText} · ${inlineTail}`), settled: true };
      }
    }
    const nextLine = lines[headingIdx + 1] || "";
    const nextBadgeTier = parsePurePlanBadge(nextLine);
    if (nextBadgeTier) {
      return { tier: nextBadgeTier, raw: truncateTierRaw(`${headingText} · ${nextLine}`), settled: true };
    }
    const labeledAfterHeading = parseExplicitLabeledPlan(afterHeadingLines);
    if (labeledAfterHeading) return labeledAfterHeading;
    if (hasSettledUsageBody(afterHeadingText, vals)) {
      return {
        tier: "free",
        raw: truncateTierRaw(`${headingText} (no paid plan badge)`),
        settled: true,
      };
    }
    return { tier: "", raw: "", settled: false };
  }

  // 3. Explicit owned-plan label lines (e.g. "Current plan: Google AI Pro" / "You're on the free plan").
  const labeled = parseExplicitLabeledPlan(mainLines);
  if (labeled) return labeled;

  // No Usage limits heading and no explicit owned-plan line (e.g., upsell-only or unrelated page):
  // strictly unknown.
  return { tier: "", raw: "", settled: false };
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
      ? { ...catalog, ...scraped, id, triggerLabel: catalog.triggerLabel, title: catalog.title, subtitle: catalog.subtitle }
      : { ...catalog };
  });
}
