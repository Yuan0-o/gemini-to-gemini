// Gemini usage quota (5-hour + weekly). Numbers/timestamps only.
export function parseQuotaText(text, nowMs = Date.now()) {
  const t = String(text || "");
  const pcts = [...t.matchAll(/(\d{1,3})\s*%/g)].map(m => Math.min(100, Number(m[1])));
  if (pcts.length < 2) return null;
  // Page order: Current usage (5h) then Weekly limit. Percentages are
  // "used" on some locales / "left" on others; label decides.
  const left = /left|remaining|剩余|可用/i.test(t);
  const win = (used) => ({ usedPct: used, leftPct: 100 - used, exhausted: used >= 100, resetAt: null });
  const five = win(left ? 100 - pcts[0] : pcts[0]);
  const weekly = win(left ? 100 - pcts[1] : pcts[1]);
  const times = [...t.matchAll(/(?:resets?|refresh(?:es)?|重置|刷新)[^\d]{0,20}((?:\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]*)?(?:\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)?)/gi)]
    .map(m => Date.parse(m[1])).filter(Number.isFinite);
  if (times[0]) five.resetAt = new Date(times[0]).toISOString();
  if (times[1]) weekly.resetAt = new Date(times[1]).toISOString();
  return { supported: true, fiveHour: five, weekly,
    blockedUntil: weekly.exhausted ? weekly.resetAt : five.exhausted ? five.resetAt : null,
    fetchedAt: new Date(nowMs).toISOString(), stale: false, source: "dom" };
}
export function readQuotaInPage() {
  const bars = [...document.querySelectorAll('[role="progressbar"], mat-progress-bar, progress')];
  const vals = bars.map(b => Number(b.getAttribute("aria-valuenow") ?? b.value)).filter(Number.isFinite);
  const text = document.body?.innerText || "";
  return { vals, text: text.slice(0, 8000) };
}
export function quotaFromSnapshot(snap, nowMs = Date.now()) {
  if (snap?.vals?.length >= 2) {
    const q = parseQuotaText(`${snap.vals[0]}% ${snap.vals[1]}%`, nowMs);
    const t = parseQuotaText(snap.text, nowMs);
    if (q && t) { q.fiveHour.resetAt = t.fiveHour.resetAt; q.weekly.resetAt = t.weekly.resetAt; }
    return q;
  }
  return parseQuotaText(snap?.text, nowMs);
}
