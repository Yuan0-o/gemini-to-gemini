// Gemini usage quota (5-hour + weekly). Numbers/timestamps only.
const LEFT_POLARITY_RE = /\bleft\b|\bremaining\b|剩余|可用/i;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function parseResetTimes(text, nowMs) {
  const parseReset = (rawSeg) => {
    const seg = String(rawSeg).split(/weekly|current usage/i)[0];
    const now = new Date(nowMs);
    const tm = seg.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i);
    if (!tm) return null;
    let hh = Number(tm[1]);
    const mm = Number(tm[2]);
    if (/pm/i.test(tm[3] || "") && hh < 12) hh += 12;
    if (/am/i.test(tm[3] || "") && hh === 12) hh = 0;
    const md = seg.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})/i);
    const iso = seg.match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    let d;
    if (iso) d = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), hh, mm);
    else if (md) {
      d = new Date(now.getFullYear(), MONTHS[md[1].toLowerCase()], Number(md[2]), hh, mm);
      if (d.getTime() < nowMs - 86400000) d.setFullYear(d.getFullYear() + 1);
    } else {
      d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm);
      if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
    }
    return d.getTime();
  };
  return [...String(text || "").matchAll(/(?:resets?|refresh(?:es)?|重置|刷新)([^\n]{0,28})/gi)]
    .map((m) => parseReset(m[1]))
    .filter(Number.isFinite);
}

function makeWindow(usedRaw) {
  const used = Math.min(100, Math.max(0, Number(usedRaw) || 0));
  return { usedPct: used, leftPct: 100 - used, exhausted: used >= 100, resetAt: null };
}

export function parseQuotaText(text, nowMs = Date.now(), { polarityOverride = null } = {}) {
  const t = String(text || "");
  const pcts = [...t.matchAll(/(\d{1,3})\s*%/g)].map((m) => Math.min(100, Number(m[1])));
  if (pcts.length < 1) return null;
  // Page order: Current usage (5h) then Weekly limit. Percentages are
  // "used" on some locales / "left" on others; label decides.
  const isLeft = polarityOverride === null ? LEFT_POLARITY_RE.test(t) : Boolean(polarityOverride);
  const five = makeWindow(isLeft ? 100 - pcts[0] : pcts[0]);
  const weekly = pcts.length >= 2 ? makeWindow(isLeft ? 100 - pcts[1] : pcts[1]) : null;
  const times = parseResetTimes(t, nowMs);
  if (times[0]) five.resetAt = new Date(times[0]).toISOString();
  if (weekly && times[1]) weekly.resetAt = new Date(times[1]).toISOString();
  return {
    supported: true,
    fiveHour: five,
    weekly,
    blockedUntil: weekly?.exhausted ? weekly.resetAt : five.exhausted ? five.resetAt : null,
    fetchedAt: new Date(nowMs).toISOString(),
    stale: false,
    source: "dom",
  };
}

export function readQuotaInPage() {
  const isSpinner = (el) => {
    if (!el) return true;
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "mat-progress-spinner" || tag === "mat-spinner") return true;
    if (el.closest?.("mat-progress-spinner, mat-spinner, .loading-indicator, .spinner, [aria-busy='true']")) {
      return true;
    }
    const mode = String(el.getAttribute?.("mode") || "").toLowerCase();
    if (mode === "indeterminate") return true;
    const cls = String(el.className || "").toLowerCase();
    if (/\bspinner\b|\bindeterminate\b|\bloading\b/.test(cls)) return true;
    return false;
  };
  const isVisible = (el) => {
    if (!el || el.hidden || el.getAttribute?.("aria-hidden") === "true") return false;
    if (typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      if (r && r.width === 0 && r.height === 0) return false;
    } else if (el.offsetParent === null) {
      return false;
    }
    return true;
  };
  const bars = [...document.querySelectorAll('[role="progressbar"], mat-progress-bar, progress')];
  const vals = bars
    .filter((b) => !isSpinner(b))
    .map((b) => {
      const rawAttr = b.getAttribute?.("aria-valuenow");
      if (rawAttr === null || rawAttr === undefined || rawAttr === "") {
        return typeof b.value === "number" && Number.isFinite(b.value) ? b.value : NaN;
      }
      return Number(rawAttr);
    })
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
  const text = document.body?.innerText || "";

  // Extract authoritative plan badge from the /usage "Usage limits" primary header.
  // Paid accounts render a non-interactive badge sibling next to <h1>Usage limits</h1>
  // (e.g. <span>PRO</span>); Free accounts render <h1>Usage limits</h1> with no badge sibling.
  const USAGE_HEADING_RE = /^(?:usage\s+limits?|用量上限|用量限制|使用限额|使用上限|使用量上限|使用量限制)$/i;
  const PURE_PLAN_BADGE_RE =
    /^(?:(?:google\s+(?:one\s+)?ai|gemini|ai)\s+)?(?:ultra|pro|plus|free|advanced)(?:\s*(?:plan|tier))?$|^google\s+one\s+ai\s+premium$|^(?:免费版?|增强版|专业版|高级版|至尊版?|旗舰版?)$/i;
  const UPSELL_RE = /\b(?:upgrade|get|try|unlock|subscribe|switch|compare|explore|learn\s+more)\b|升级|试用|获取|订阅/i;
  const UPSELL_HREF_RE = /one\.google\.com|\/subscriptions|upgrade|upsell|plans/i;
  const USAGE_BODY_RE =
    /\b(?:your\s+plan(?:'s)?\s+limits|current\s+usage|weekly\s+limit|usage\s+(?:is\s+)?not\s+(?:available|tracked)|usage\s+isn'?t\s+(?:available|tracked)|updated\s+just\s+now)\b|\b\d{1,3}\s*%\s*(?:used|left|remaining)\b|当前用量|每周限|方案限|已使用|剩余\s*\d{1,3}\s*%|用量不可用|使用量不可用/i;
  const SIGN_IN_RE =
    /\b(?:sign\s+in\s+to\s+(?:continue|use\s+gemini)|you(?:'ve|\s+have)\s+been\s+signed\s+out)\b|请先登录|使用前请登录|已退出登录/i;

  const headings = [...document.querySelectorAll('h1, [role="heading"][aria-level="1"]')];
  let headingEl = headings.find((h) => isVisible(h) && USAGE_HEADING_RE.test(String(h.textContent || "").replace(/\s+/g, " ").trim())) || null;
  if (!headingEl) {
    headingEl =
      [...document.querySelectorAll('h2, [role="heading"]')].find(
        (h) => isVisible(h) && USAGE_HEADING_RE.test(String(h.textContent || "").replace(/\s+/g, " ").trim()),
      ) || null;
  }

  let usageHeader = { found: false, headingText: "", badgeText: "", settled: false };
  if (headingEl) {
    const headingText = String(headingEl.textContent || "").replace(/\s+/g, " ").trim();
    let badgeText = "";
    const parent = headingEl.parentElement;
    if (parent && parent.children) {
      for (const child of [...parent.children]) {
        if (child === headingEl || !isVisible(child)) continue;
        if (child.closest?.("a, button, [role='button']") || child.querySelector?.("a, button, [role='button']")) {
          continue;
        }
        const href = String(child.getAttribute?.("href") || "");
        const txt = String(child.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length > 40) continue;
        if (UPSELL_RE.test(txt) || UPSELL_HREF_RE.test(href)) continue;
        if (!PURE_PLAN_BADGE_RE.test(txt)) continue;
        badgeText = txt;
        break;
      }
    }
    const settled = Boolean(!SIGN_IN_RE.test(text) && (vals.length >= 1 || USAGE_BODY_RE.test(text)));
    usageHeader = { found: true, headingText, badgeText, settled };
  }

  return {
    vals,
    text: text.slice(0, 8000),
    url: typeof location !== "undefined" ? String(location.href || "") : "",
    usageHeader,
  };
}

export function quotaFromSnapshot(snap, nowMs = Date.now()) {
  const text = String(snap?.text || "");
  const isLeft = LEFT_POLARITY_RE.test(text);
  const vals = Array.isArray(snap?.vals)
    ? snap.vals.map(Number).filter((n) => Number.isFinite(n) && n >= 0 && n <= 100)
    : [];
  if (vals.length >= 2) {
    const q = parseQuotaText(`${vals[0]}% ${vals[1]}%`, nowMs, { polarityOverride: isLeft });
    const t = parseQuotaText(text, nowMs);
    if (q && t) {
      q.fiveHour.resetAt = t.fiveHour?.resetAt || null;
      if (q.weekly) q.weekly.resetAt = t.weekly?.resetAt || null;
      q.blockedUntil = q.weekly?.exhausted ? q.weekly.resetAt : q.fiveHour.exhausted ? q.fiveHour.resetAt : null;
    }
    return q;
  }
  const fromText = parseQuotaText(text, nowMs);
  if (fromText) return fromText;
  if (vals.length === 1) {
    const q = parseQuotaText(`${vals[0]}%`, nowMs, { polarityOverride: isLeft });
    const times = parseResetTimes(text, nowMs);
    if (q && times[0]) q.fiveHour.resetAt = new Date(times[0]).toISOString();
    if (q) q.blockedUntil = q.fiveHour.exhausted ? q.fiveHour.resetAt : null;
    return q;
  }
  const onUsagePage = /gemini\.google\.com\/usage/i.test(String(snap?.url || ""));
  if (onUsagePage && snap?.settled === true) {
    return {
      supported: false,
      fiveHour: null,
      weekly: null,
      blockedUntil: null,
      fetchedAt: new Date(nowMs).toISOString(),
      stale: false,
      source: "dom",
    };
  }
  return null;
}
