import { MODEL_CATALOG, allowedModelIdsForTier, normalizeModelId } from "./model-tier.mjs";

/**
 * Task/Agent mode policy + safety classification (Part 2, safe re-add).
 *
 * No GTG desktop client, no local bridge, no auto-consent anywhere in this
 * design: Task runs in Google's cloud VM, confirmation cards are clicked
 * only by a human, and account-level consent cards on shared slots are
 * admin-only (see classifyConsentCard).
 */

export const TASK_POLICIES = Object.freeze([
  "auto",
  "disabled",
  "admin_only",
  "dedicated_only",
  "enabled",
]);

export const DEFAULT_TASK_MODE_POLICY = "auto";
export const DEFAULT_TASK_TAKEOVER_POLICY = "dedicated_only";
export const TASK_MODE_DEFAULT_POLICY = DEFAULT_TASK_MODE_POLICY;
export const TASK_TAKEOVER_DEFAULT_POLICY = DEFAULT_TASK_TAKEOVER_POLICY;

export function isValidTaskPolicy(raw) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  return TASK_POLICIES.includes(s);
}

export function normalizeTaskPolicy(raw, fallback = DEFAULT_TASK_MODE_POLICY) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (TASK_POLICIES.includes(s)) return s;
  const fb = String(fallback ?? "").trim().toLowerCase();
  return TASK_POLICIES.includes(fb) ? fb : DEFAULT_TASK_MODE_POLICY;
}

export function isAdminUserLike(user) {
  return Boolean(user && (user.role === "admin" || user.isAdmin === true));
}

/**
 * Policy semantics:
 * - disabled: nobody (admin included — an explicit off switch).
 * - admin_only: platform admins only.
 * - dedicated_only: everyone on a dedicated (single-user) slot; on a shared
 *   slot only admins. This is the takeover default.
 * - auto / enabled: any bound user (shared-slot consent guard still applies
 *   to account-level cards). This is the Task-mode default.
 */
export function policyAllowsUser(policy, user, { isSharedSlot = false } = {}) {
  const p = normalizeTaskPolicy(policy);
  if (p === "disabled") return false;
  if (isAdminUserLike(user)) return true;
  if (p === "admin_only") return false;
  if (p === "dedicated_only") return !isSharedSlot;
  return true; // auto | enabled
}

function slotPolicyValue(slot, camel, snake, fallback) {
  if (!slot || typeof slot !== "object") return fallback;
  return normalizeTaskPolicy(slot[camel] ?? slot[snake], fallback);
}

export function taskModePolicyOf(slot) {
  return slotPolicyValue(slot, "taskModePolicy", "task_mode_policy", DEFAULT_TASK_MODE_POLICY);
}

export function taskTakeoverPolicyOf(slot) {
  return slotPolicyValue(
    slot,
    "taskTakeoverPolicy",
    "task_takeover_policy",
    DEFAULT_TASK_TAKEOVER_POLICY,
  );
}

export function isTaskAllowedForUser(slot, user, opts = {}) {
  return policyAllowsUser(taskModePolicyOf(slot), user, opts);
}

export function isTakeoverAllowedForUser(slot, user, opts = {}) {
  return policyAllowsUser(taskTakeoverPolicyOf(slot), user, opts);
}

export function normalizeChatMode(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "task" || s === "agent" || s === "computer") return "task";
  return "chat";
}

/**
 * Task mode cannot run on Auto (taskAllowed:false). Coerce to the highest
 * task-allowed model the slot tier may use (Carbon > Neon > Helium), keeping
 * an already-valid task model. Returns null when the tier has no
 * task-allowed model at all (Free) — callers must reject, never degrade.
 */
export function coerceTaskModel(rawModel, tier = "") {
  const allowed = new Set(allowedModelIdsForTier(tier));
  const taskModels = MODEL_CATALOG.filter((m) => m.taskAllowed && allowed.has(m.id));
  if (taskModels.length === 0) return null;
  const wanted = normalizeModelId(rawModel);
  const hit = taskModels.find((m) => m.id === wanted);
  if (hit) return hit.id;
  return taskModels[taskModels.length - 1].id;
}

export function isTaskAllowedModel(rawModel, tier = "") {
  const id = normalizeModelId(rawModel);
  const entry = MODEL_CATALOG.find((m) => m.id === id);
  return Boolean(entry?.taskAllowed && allowedModelIdsForTier(tier).includes(id));
}

// ---------------------------------------------------------------------------
// Shared-slot consent guard
// ---------------------------------------------------------------------------

// Sandbox-local cards a shared-slot user may answer for their own task.
const SANDBOX_CARD_RE =
  /remy-confirmation|remy-elicitation|elicitation|action-card|follow-up|goal|plan/i;
// Google-account-level consent surfaces: approving these mutates the shared
// Google account (Drive/Gmail/Workspace/Photos/extensions/MCP/sharing), so
// on a shared slot only an admin may click an affirmative action.
const ACCOUNT_CONSENT_RE =
  /drive-share|share-confirmation|extension-opt-in|workspace-extension|workspace-opt-in|photos-consent|mcp-consent|gmail|google drive|google workspace|google photos|connect (?:to )?(?:google|drive|gmail|workspace)|workspace extension|extension permission|account (?:access|permission|consent)|share (?:this )?(?:file|document|folder)|sharing settings/i;

export function classifyConsentCard({ cardKind = "", cardTitle = "", actionLabel = "", selectorText = "" } = {}) {
  const kind = String(cardKind || "").trim().toLowerCase();
  const haystack = `${kind} ${cardTitle} ${selectorText}`.trim();
  if (ACCOUNT_CONSENT_RE.test(haystack)) {
    return { accountLevel: true, sandbox: false, reason: "google_account_consent" };
  }
  if (kind && SANDBOX_CARD_RE.test(kind)) {
    return { accountLevel: false, sandbox: true, reason: "sandbox_card" };
  }
  // Unknown card kinds with an affirmative account-ish label fail closed on
  // shared slots; plain elicitation choices (no kind, neutral label) pass.
  const label = String(actionLabel || "").trim().toLowerCase();
  if (/\b(connect|share|grant|authorize|allow access)\b/.test(label) && /\b(google|drive|gmail|workspace|photos|account)\b/.test(haystack.toLowerCase())) {
    return { accountLevel: true, sandbox: false, reason: "google_account_consent" };
  }
  return { accountLevel: false, sandbox: true, reason: "sandbox_card" };
}

const NEGATIVE_ACTION_RE =
  /^(deny|decline|no|no thanks|cancel|dismiss|reject|not now|skip|close)\b/i;

export function isAffirmativeCardAction(actionLabel = "", decision = "") {
  const d = String(decision || "").trim().toLowerCase();
  if (d) return d === "allow";
  const label = String(actionLabel || "").trim();
  if (!label) return true; // index-only click: fail closed on shared slots
  return !NEGATIVE_ACTION_RE.test(label);
}

/**
 * Returns true when this click must be blocked: shared slot + non-admin +
 * affirmative action on a Google-account-level consent card.
 */
export function isSharedSlotConsentBlocked({
  isSharedSlot = false,
  user = null,
  cardKind = "",
  cardTitle = "",
  actionLabel = "",
  decision = "",
  selectorText = "",
} = {}) {
  if (!isSharedSlot || isAdminUserLike(user)) return false;
  if (!isAffirmativeCardAction(actionLabel, decision)) return false;
  return classifyConsentCard({ cardKind, cardTitle, actionLabel, selectorText }).accountLevel;
}

// ---------------------------------------------------------------------------
// Upstream Task capability detection
// ---------------------------------------------------------------------------

/**
 * Pure classifier over scraped toggle candidates. A real Task/Agent toggle
 * is visible, enabled, not an upsell, and labelled exactly Task/Agent (or
 * carries data-mode="task"/"agent"). Anything else => not available; the UI
 * must never claim Task mode the account does not have.
 */
export function classifyTaskToggleCandidates(candidates = []) {
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || typeof c !== "object") continue;
    if (c.visible === false || c.disabled === true || c.ariaDisabled === true) continue;
    const label = String(c.label || "").replace(/\s+/g, " ").trim().toLowerCase();
    const dataMode = String(c.dataMode || "").trim().toLowerCase();
    if (/\b(upgrade|locked|ultra only|pro only|plus only|get task|try task)\b/.test(label)) continue;
    if (dataMode === "task" || dataMode === "agent") return true;
    if (label === "task" || label === "agent" || label === "任务" || label === "智能体") return true;
  }
  return false;
}

/**
 * Self-contained in-page detector (serialized by Playwright evaluate).
 * Mirrors classifyTaskToggleCandidates; keep the two in sync.
 */
export function detectTaskToggleInPage() {
  const isVis = (el) => {
    if (!el) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    } catch {}
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const candidates = Array.from(
    document.querySelectorAll(
      'button[data-mode], [role="tab"], [role="radio"], mat-button-toggle button, mat-button-toggle, button',
    ),
  ).filter(
    (el) =>
      !el.closest("bard-sidenav, side-navigation-v2, mat-nav-list, model-response, user-query") &&
      isVis(el),
  );
  for (const el of candidates) {
    const disabled =
      el.disabled === true ||
      el.getAttribute("aria-disabled") === "true" ||
      el.hasAttribute("disabled") ||
      /\b(disabled|locked)\b/.test(String(el.className || "").toLowerCase());
    if (disabled) continue;
    const dataMode = String(el.getAttribute("data-mode") || "").trim().toLowerCase();
    const label = String(el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (/\b(upgrade|locked|ultra only|pro only|plus only|get task|try task)\b/.test(label)) continue;
    if (dataMode === "task" || dataMode === "agent") return true;
    if (label === "task" || label === "agent" || label === "任务" || label === "智能体") return true;
  }
  return false;
}
