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

const TASK_LABELS = new Set(["task", "tasks", "task mode", "agent", "agent mode", "任务", "任务模式", "智能体", "智能体模式"]);
const CHAT_LABELS = new Set(["chat", "chat mode", "对话", "对话模式", "聊天"]);
const UPSELL_RE = /\b(upgrade|locked|ultra only|pro only|plus only|get task|try task)\b|升级|解锁/;

/** Strip icon-ligature tokens (task_alt, forum, auto_awesome…) and
 * New/Beta badges Google renders inside the pill buttons. */
export function normalizeToggleLabel(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[·•|/\\—–-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t && !t.includes("_") && !["new", "beta", "preview", "experimental", "forum", "sparkles", "bolt", "psychology", "smart"].includes(t))
    .join(" ")
    .trim();
}

function candidateMode(c) {
  const dataMode = String(c.dataMode || "").trim().toLowerCase();
  if (dataMode === "task" || dataMode === "agent") return "task";
  if (dataMode === "chat") return "chat";
  for (const raw of [c.label, c.ariaLabel, c.title]) {
    const label = normalizeToggleLabel(raw);
    if (!label || UPSELL_RE.test(label)) continue;
    if (TASK_LABELS.has(label)) return "task";
    if (CHAT_LABELS.has(label)) return "chat";
  }
  const testId = String(c.testId || "").toLowerCase();
  if (testId && !/scheduled/.test(testId)) {
    if (/(^|[-_])(task|agent)([-_]|$)/.test(testId) && /(mode|toggle|tab|button|switch)/.test(testId)) return "task";
    if (/(^|[-_])chat([-_]|$)/.test(testId) && /(mode|toggle|tab|button|switch)/.test(testId)) return "chat";
  }
  return "";
}

/**
 * Tri-state evidence. The Chat|Task pill only exists on upstream's
 * new-chat zero state, so "neither toggle seen" (slot page sitting in a
 * conversation) is INCONCLUSIVE and must not clear a previously detected
 * capability. Chat-only pill rendered => conclusive negative.
 */
export function classifyTaskToggleEvidence(candidates = []) {
  let hasChat = false;
  let hasTask = false;
  let upsell = false;
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || typeof c !== "object") continue;
    if (c.visible === false || c.disabled === true || c.ariaDisabled === true) continue;
    const label = normalizeToggleLabel(c.label || c.ariaLabel || "");
    if (UPSELL_RE.test(label) && /\btask\b|任务/.test(label)) upsell = true;
    const mode = candidateMode(c);
    if (mode === "task") hasTask = true;
    if (mode === "chat") hasChat = true;
  }
  return {
    available: hasTask,
    conclusive: hasTask || hasChat || upsell,
    hasChat,
    hasTask,
  };
}

export function classifyTaskToggleCandidates(candidates = []) {
  return classifyTaskToggleEvidence(candidates).available;
}

/** Merge tri-state evidence into a sticky capability flag. */
export function mergeTaskCapability(previous, evidence) {
  if (evidence === true) return true;
  if (evidence === false || !evidence || typeof evidence !== "object") return Boolean(previous);
  if (evidence.available === true) return true;
  if (evidence.conclusive === true) return false;
  return Boolean(previous);
}

/**
 * Self-contained in-page detector (serialized by Playwright evaluate).
 * Mirrors classifyTaskToggleEvidence; keep the two in sync. Pierces
 * shadow DOM, strips icon ligatures, reads aria-label/title/test-id.
 * Returns tri-state evidence, never a bare false for "pill not on page".
 */
export function detectTaskToggleInPage() {
  const TASK = ["task", "tasks", "task mode", "agent", "agent mode", "任务", "任务模式", "智能体", "智能体模式"];
  const CHAT = ["chat", "chat mode", "对话", "对话模式", "聊天"];
  const UPSELL = /\b(upgrade|locked|ultra only|pro only|plus only|get task|try task)\b|升级|解锁/;
  const norm = (raw) =>
    String(raw || "")
      .toLowerCase()
      .replace(/[·•|/\\—–-]+/g, " ")
      .split(/\s+/)
      .filter((t) => t && !t.includes("_") && !["new", "beta", "preview", "experimental", "forum", "sparkles", "bolt", "psychology", "smart"].includes(t))
      .join(" ")
      .trim();
  const isVis = (el) => {
    if (!el) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    } catch {}
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const cleanText = (el) => {
    try {
      const clone = el.cloneNode(true);
      clone.querySelectorAll?.("mat-icon, svg, i, .material-icons, .google-material-symbols, [class*='icon']").forEach((n) => n.remove());
      return clone.textContent || "";
    } catch {
      return el.textContent || "";
    }
  };
  const SEL =
    'button[data-mode], [role="tab"], [role="radio"], mat-button-toggle button, mat-button-toggle, button, [role="button"]';
  const found = [];
  const walk = (root, depth) => {
    if (!root || depth > 6 || found.length > 400) return;
    let els = [];
    try { els = Array.from(root.querySelectorAll(SEL)); } catch {}
    for (const el of els) found.push(el);
    let all = [];
    try { all = Array.from(root.querySelectorAll("*")); } catch {}
    for (const el of all) {
      if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
    }
  };
  walk(document, 0);
  let hasChat = false;
  let hasTask = false;
  let upsell = false;
  for (const el of found) {
    if (el.closest?.("bard-sidenav, side-navigation-v2, mat-nav-list, model-response, user-query, [role='menu']")) continue;
    if (!isVis(el)) continue;
    const disabled =
      el.disabled === true ||
      el.getAttribute("aria-disabled") === "true" ||
      el.hasAttribute("disabled") ||
      /\b(disabled|locked)\b/.test(String(el.className || "").toLowerCase());
    if (disabled) continue;
    const dm = String(el.getAttribute("data-mode") || "").trim().toLowerCase();
    if (dm === "task" || dm === "agent") { hasTask = true; continue; }
    if (dm === "chat") { hasChat = true; continue; }
    let matched = false;
    for (const raw of [cleanText(el), el.getAttribute("aria-label"), el.getAttribute("title")]) {
      const label = norm(raw);
      if (!label) continue;
      if (UPSELL.test(label) && /\btask\b|任务/.test(label)) upsell = true;
      if (UPSELL.test(label)) continue;
      if (TASK.includes(label)) { hasTask = true; matched = true; break; }
      if (CHAT.includes(label)) { hasChat = true; matched = true; break; }
    }
    if (matched) continue;
    const testId = String(el.getAttribute("data-test-id") || el.getAttribute("data-testid") || "").toLowerCase();
    if (testId && !/scheduled/.test(testId) && /(mode|toggle|tab|button|switch)/.test(testId)) {
      if (/(^|[-_])(task|agent)([-_]|$)/.test(testId)) hasTask = true;
      else if (/(^|[-_])chat([-_]|$)/.test(testId)) hasChat = true;
    }
  }
  return { available: hasTask, conclusive: hasTask || hasChat || upsell, hasChat, hasTask };
}
