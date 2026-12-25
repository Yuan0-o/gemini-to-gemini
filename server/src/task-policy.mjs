import { MODEL_CATALOG, allowedModelIdsForTier, normalizeModelId } from "./model-tier.mjs";

/**
 * Task/Agent mode policy + safety classification (Part 2, safe re-add).
 *
 * No native desktop client, no local bridge, no auto-consent anywhere in this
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

export function parseExplicitChatMode(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "task" || s === "agent" || s === "computer") return "task";
  if (s === "chat") return "chat";
  return "";
}

/**
 * Returns true when turns or taskMeta carry strictly Task/Remy-exclusive
 * signals. Plain Chat `<model-thoughts>` (`thinking.text` with empty `steps`),
 * `<deep-research-plan>` (`deepResearchPlan.steps`), and ordinary generated
 * files (`source !== "artifact"`) are deliberately excluded.
 */
export function hasTaskTurnSignals(turns = [], taskMeta = null) {
  if (taskMeta && typeof taskMeta === "object") {
    if (parseExplicitChatMode(taskMeta.mode) === "task") return true;
    if (Boolean(taskMeta.hasComputerUse)) return true;
    if (Boolean(String(taskMeta.planStatusText || "").trim())) return true;
    if (Boolean(taskMeta.pendingConfirmation)) return true;
  }
  if (!Array.isArray(turns) || turns.length === 0) return false;
  for (const t of turns) {
    if (!t || typeof t !== "object") continue;
    if (Array.isArray(t?.thinking?.steps) && t.thinking.steps.length > 0) return true;
    if (t?.goalStatus && (t.goalStatus.label || t.goalStatus.status)) return true;
    if (t?.actionConfirmation) return true;
    if (Boolean(t?.waitingForUser?.active)) return true;
    if (
      Array.isArray(t?.interactiveCards) &&
      t.interactiveCards.some((c) => /^remy-/i.test(String(c?.sourceTag || c?.kind || "")))
    ) {
      return true;
    }
    if (
      Array.isArray(t?.generatedFiles) &&
      t.generatedFiles.some((f) => String(f?.source || "").toLowerCase() === "artifact")
    ) {
      return true;
    }
  }
  return false;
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

const TASK_LABELS = new Set([
  "task",
  "tasks",
  "task mode",
  "agent",
  "agent mode",
  "任务",
  "任务模式",
  "任務",
  "任務模式",
  "智能体",
  "智能体模式",
  "智慧體",
  "智慧體模式",
]);
const CHAT_LABELS = new Set([
  "chat",
  "chat mode",
  "对话",
  "对话模式",
  "對話",
  "對話模式",
  "聊天",
]);
const TASK_DESC_RE =
  /^(?:switch to|select|use|切换到|切換到|开启|開啟)\s*(?:task|tasks|task mode|agent|agent mode|任务|任务模式|任務|任務模式|智能体|智能体模式|智慧體|智慧體模式)(?:\b|(?=$|[\s,，。：:()（）]))/i;
const CHAT_DESC_RE =
  /^(?:switch to|select|use|切换到|切換到|开启|開啟)\s*(?:chat|chat mode|对话|对话模式|對話|對話模式|聊天)(?:\b|(?=$|[\s,，。：:()（）]))/i;
const UPSELL_RE = /\b(upgrade|locked|ultra only|pro only|plus only|get task|try task)\b|升级|升級|解锁|解鎖/;
const TOGGLE_NOISE_TOKENS = new Set([
  "new",
  "beta",
  "preview",
  "experimental",
  "labs",
  "新",
  "测试版",
  "測試版",
  "实验",
  "實驗",
  "预览",
  "預覽",
  "抢先体验",
  "搶先體驗",
  "check",
  "done",
  "work",
  "terminal",
  "splitscreen",
  "spark",
  "chat_spark",
  "laptop_chromebook",
  "devices",
  "explore",
  "assistant",
  "forum",
  "checklist",
  "assignment",
  "sparkles",
  "bolt",
  "computer",
  "web",
  "psychology",
  "smart",
  "task_alt",
  "robot_2",
  "chat_bubble",
  "chat_bubble_outline",
  "auto_awesome",
  "smart_toy",
  "rocket_launch",
  "wand_stars",
  "fact_check",
  "pending_actions",
  "desktop_windows",
]);
const TOGGLE_LIGATURE_PREFIX_RE =
  /^(?:(?:task_alt|robot_2|chat_bubble_outline|chat_bubble|chat_spark|auto_awesome|smart_toy|rocket_launch|wand_stars|fact_check|pending_actions|desktop_windows|laptop_chromebook)\s*|(?:check|done|work|terminal|splitscreen|spark|devices|explore|assistant|forum|checklist|assignment|bolt|sparkles|computer|web|schedule|smart|psychology|labs)(?=[A-Z\u4e00-\u9fff])|chat(?=[A-Z\u4e00-\u9fff]|\s+(?:chat|对话|對話|聊天)(?:\b|$))|[a-z][a-z0-9]*_[a-z0-9_]+(?=[A-Z\u4e00-\u9fff]|\s|$)\s*)/;

/** Strip icon-ligature tokens (task_alt, robot_2, chat_bubble, forum, auto_awesome…)
 * and New/Beta/localized badges Google renders inside the pill buttons. */
export function normalizeToggleLabel(raw) {
  let s = String(raw || "").trim();
  for (let i = 0; i < 4; i += 1) {
    const next = s.replace(TOGGLE_LIGATURE_PREFIX_RE, "");
    if (next === s) break;
    s = next.trimStart();
  }
  return s
    .toLowerCase()
    .replace(/[·•|/\\—–-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t && !TOGGLE_NOISE_TOKENS.has(t) && !/^[a-z0-9]+_[a-z0-9_]+$/.test(t))
    .join(" ")
    .trim();
}

function candidateMode(c) {
  const dataMode = String(c.dataMode || "").trim().toLowerCase();
  if (dataMode === "task" || dataMode === "tasks" || dataMode === "agent") return "task";
  if (dataMode === "chat") return "chat";
  const fields = [
    { raw: c.label, descriptive: false },
    { raw: c.ariaLabel, descriptive: true },
    { raw: c.title, descriptive: true },
  ];
  for (const { raw, descriptive } of fields) {
    const label = normalizeToggleLabel(raw);
    if (!label || UPSELL_RE.test(label)) continue;
    if (TASK_LABELS.has(label)) return "task";
    if (CHAT_LABELS.has(label)) return "chat";
    if (descriptive && !/scheduled/.test(label)) {
      if (TASK_DESC_RE.test(label)) return "task";
      if (CHAT_DESC_RE.test(label)) return "chat";
    }
  }
  const testId = String(c.testId || "").toLowerCase();
  if (
    testId &&
    !/scheduled|stop|cancel|plan|confirm|control|browser|takeover|relinquish/.test(testId) &&
    /(mode|toggle|tab|button|switch|pill|chip)/.test(testId)
  ) {
    if (/(^|[-_])(tasks?|agent|remy|spark)([-_]|$)/.test(testId)) return "task";
    if (/(^|[-_])chat([-_]|$)/.test(testId)) return "chat";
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
    if (UPSELL_RE.test(label) && /\b(tasks?|agent)\b|任务|任務|智能体/.test(label)) upsell = true;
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
 * Unified self-contained in-page inspector/detector (serialized by Playwright
 * evaluate — MUST NOT reference module-scope helpers).
 *
 * Shared across `slot-pool.mjs` (`detectTaskToggleInPage`),
 * `slot-chat-actions.mjs` (`ensureComposerMode`), and `x11-native-input.mjs`
 * (`x11EnsureChatModeOnPage`).
 *
 * - Strips only leaf icon tags in `cleanText` (never `[class*='icon']`, which
 *   deletes Angular Material/MDC wrappers like `.button-with-icon`).
 * - Strips recognized icon ligatures (including digits like `robot_2`).
 * - Walks prioritized composer roots first (`input-area-v2`, `zero-state`,
 *   `chat-window`, `main`, then `document.body`), skipping sidebar/history/turn
 *   containers *before* collecting or recursing, counting only visible
 *   composer-zone candidates toward a 1000 cap so shadowRoots are always walked.
 * - Unwraps `mat-button-toggle` / `mdc-segmented-button` hosts to inner `<button>`.
 * - Checks broadened active states (ARIA, data-state, MDC/Material classes).
 * - Computes `isHydratedZeroState` + visible `composerControls` snapshot for
 *   diagnostics, without marking passive zero-state absence (`!hasChat && !hasTask`)
 *   as `conclusive: true` negative.
 */
export function inspectComposerModeInPage(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const targetMode = o.targetMode === "task" || o.targetMode === "chat" ? o.targetMode : "";
  const doClick = Boolean(o.click);
  const wantPoint = Boolean(o.wantPoint);

  const TASK = [
    "task",
    "tasks",
    "task mode",
    "agent",
    "agent mode",
    "任务",
    "任务模式",
    "任務",
    "任務模式",
    "智能体",
    "智能体模式",
    "智慧體",
    "智慧體模式",
  ];
  const CHAT = ["chat", "chat mode", "对话", "对话模式", "對話", "對話模式", "聊天"];
  const TASK_DESC_RE =
    /^(?:switch to|select|use|切换到|切換到|开启|開啟)\s*(?:task|tasks|task mode|agent|agent mode|任务|任务模式|任務|任務模式|智能体|智能体模式|智慧體|智慧體模式)(?:\b|(?=$|[\s,，。：:()（）]))/i;
  const CHAT_DESC_RE =
    /^(?:switch to|select|use|切换到|切換到|开启|開啟)\s*(?:chat|chat mode|对话|对话模式|對話|對話模式|聊天)(?:\b|(?=$|[\s,，。：:()（）]))/i;
  const UPSELL = /\b(upgrade|locked|ultra only|pro only|plus only|get task|try task)\b|升级|升級|解锁|解鎖/;
  const NOISE_TOKENS = new Set([
    "new",
    "beta",
    "preview",
    "experimental",
    "labs",
    "新",
    "测试版",
    "測試版",
    "实验",
    "實驗",
    "预览",
    "預覽",
    "抢先体验",
    "搶先體驗",
    "check",
    "done",
    "work",
    "terminal",
    "splitscreen",
    "spark",
    "chat_spark",
    "laptop_chromebook",
    "devices",
    "explore",
    "assistant",
    "forum",
    "checklist",
    "assignment",
    "sparkles",
    "bolt",
    "computer",
    "web",
    "psychology",
    "smart",
    "task_alt",
    "robot_2",
    "chat_bubble",
    "chat_bubble_outline",
    "auto_awesome",
    "smart_toy",
    "rocket_launch",
    "wand_stars",
    "fact_check",
    "pending_actions",
    "desktop_windows",
  ]);
  const LIGATURE_PREFIX_RE =
    /^(?:(?:task_alt|robot_2|chat_bubble_outline|chat_bubble|chat_spark|auto_awesome|smart_toy|rocket_launch|wand_stars|fact_check|pending_actions|desktop_windows|laptop_chromebook)\s*|(?:check|done|work|terminal|splitscreen|spark|devices|explore|assistant|forum|checklist|assignment|bolt|sparkles|computer|web|schedule|smart|psychology|labs)(?=[A-Z\u4e00-\u9fff])|chat(?=[A-Z\u4e00-\u9fff]|\s+(?:chat|对话|對話|聊天)(?:\b|$))|[a-z][a-z0-9]*_[a-z0-9_]+(?=[A-Z\u4e00-\u9fff]|\s|$)\s*)/;

  const norm = (raw) => {
    let s = String(raw || "").trim();
    for (let i = 0; i < 4; i += 1) {
      const next = s.replace(LIGATURE_PREFIX_RE, "");
      if (next === s) break;
      s = next.trimStart();
    }
    return s
      .toLowerCase()
      .replace(/[·•|/\\—–-]+/g, " ")
      .split(/\s+/)
      .filter((t) => t && !NOISE_TOKENS.has(t) && !/^[a-z0-9]+_[a-z0-9_]+$/.test(t))
      .join(" ")
      .trim();
  };

  const isVis = (el) => {
    if (!el) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    } catch {}
    try {
      const r = el.getBoundingClientRect();
      return Boolean(r && r.width > 0 && r.height > 0);
    } catch {
      return false;
    }
  };

  const LEAF_ICON_SEL =
    "mat-icon, gem-icon, google-symbol, svg, i.material-icons, .material-icons, .google-symbols, .google-material-symbols, .material-symbols-outlined, .material-symbols-rounded, .material-symbols-sharp, .google-material-icons, md-icon, g-icon, .mat-pseudo-checkbox, .mdc-segmented-button__graphic, .mat-button-toggle-checkbox-wrapper, [data-mat-icon-type], [aria-hidden='true'].icon";
  const cleanText = (el) => {
    try {
      const parts = [];
      const walkText = (node, depth) => {
        if (!node || depth > 12) return;
        if (node.nodeType === 3) {
          const v = String(node.nodeValue || "").trim();
          if (v) parts.push(v);
          return;
        }
        if (node.nodeType === 1) {
          if (node !== el) {
            try {
              if (node.matches && node.matches(LEAF_ICON_SEL)) return;
            } catch {}
            try {
              if (node.getAttribute && node.getAttribute("aria-hidden") === "true") {
                const hiddenTxt = String(node.textContent || "").trim();
                if (!hiddenTxt || /^[a-z0-9_]{1,28}$/.test(hiddenTxt)) return;
              }
            } catch {}
          }
          const tag = String(node.tagName || "").toLowerCase();
          if (tag === "script" || tag === "style" || tag === "noscript") return;
          if (tag === "slot" && typeof node.assignedNodes === "function" && node.assignedNodes().length > 0) {
            return;
          }
          if (node.shadowRoot) {
            const sKids = node.shadowRoot.childNodes;
            if (sKids && sKids.length) {
              for (let i = 0; i < sKids.length; i += 1) {
                walkText(sKids[i], depth + 1);
              }
            }
          }
        }
        const kids = node.childNodes;
        if (kids && kids.length) {
          for (let i = 0; i < kids.length; i += 1) {
            walkText(kids[i], depth + 1);
          }
        }
      };
      walkText(el, 0);
      return parts.join(" ");
    } catch {
      return el.textContent || "";
    }
  };

  const SKIP_CLOSEST_SEL =
    "conversations-list, .conversations-container, .conversation-items-container, [data-test-id='conversation'], [data-test-id*='conversation-item' i], .recent-conversations, model-response, user-query, [role='menu']";
  const shouldSkipNode = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || "").toLowerCase();
    if (
      tag === "conversations-list" ||
      tag === "model-response" ||
      tag === "user-query" ||
      tag === "script" ||
      tag === "style" ||
      tag === "noscript"
    ) {
      return true;
    }
    try {
      if (el.getAttribute("role") === "menu") return true;
      if (
        el.matches &&
        el.matches(
          ".conversations-container, .conversation-items-container, [data-test-id='conversation'], [data-test-id*='conversation-item' i], .recent-conversations"
        )
      ) {
        return true;
      }
    } catch {}
    return false;
  };

  const MATCH_SEL =
    'button[data-mode], [data-mode], [role="tab"], [role="radio"], [role="option"], [role="switch"], mat-button-toggle, mat-chip-option, .mdc-evolution-chip, mdc-segmented-button, .mdc-segmented-button__segment, md-segmented-button, md-outlined-segmented-button, md-chip-option, a[href], [mat-tab-link], [jsaction*="click"], [mattooltip], [data-tooltip], button, [role="button"], label, [data-test-id*="mode" i], [data-test-id*="task" i], [data-test-id*="agent" i], [data-test-id*="remy" i]';
  const visitedSubtrees = new Set();
  const seenCandidates = new Set();
  const candidates = [];

  const walk = (root, shadowDepth) => {
    if (!root || shadowDepth > 8 || candidates.length >= 1000) return;
    if (visitedSubtrees.has(root)) return;
    visitedSubtrees.add(root);
    const stack = [root];
    while (stack.length > 0 && candidates.length < 1000) {
      const cur = stack.pop();
      if (!cur) continue;
      if (cur.nodeType === 1) {
        if (cur !== root && visitedSubtrees.has(cur)) continue;
        if (shouldSkipNode(cur)) continue;
        try {
          if (cur.matches && cur.matches(MATCH_SEL) && !seenCandidates.has(cur) && isVis(cur)) {
            seenCandidates.add(cur);
            candidates.push(cur);
          }
        } catch {}
        if (cur.shadowRoot) {
          walk(cur.shadowRoot, shadowDepth + 1);
        }
      }
      const children = cur.children;
      if (children && children.length) {
        for (let i = children.length - 1; i >= 0; i -= 1) {
          stack.push(children[i]);
        }
      }
    }
  };

  for (const sel of ["input-area-v2", "zero-state", "chat-window", "main"]) {
    try {
      for (const el of document.querySelectorAll(sel)) {
        if (!el.closest?.(SKIP_CLOSEST_SEL)) walk(el, 0);
      }
    } catch {}
  }
  walk(document.body || document.documentElement || document, 0);

  const classTokens = (node) => {
    const raw = typeof node?.className === "string" ? node.className : String(node?.getAttribute?.("class") || "");
    return raw ? raw.toLowerCase().split(/\s+/).filter(Boolean) : [];
  };
  const radioForLabel = (el) => {
    if (!el || String(el.tagName || "").toLowerCase() !== "label") return null;
    try {
      if (el.control && String(el.control.tagName || "").toLowerCase() === "input") return el.control;
    } catch {}
    try {
      const inner = el.querySelector?.('input[type="radio"], input[type="checkbox"]');
      if (inner) return inner;
    } catch {}
    try {
      const forId = el.getAttribute("for");
      if (forId) {
        const root = el.getRootNode?.() || document;
        const target = root.getElementById?.(forId) || document.getElementById?.(forId);
        if (target && String(target.tagName || "").toLowerCase() === "input") return target;
      }
    } catch {}
    return null;
  };

  const DISABLED_CLASSES = new Set([
    "is-disabled",
    "disabled",
    "locked",
    "mat-mdc-button-disabled",
    "mdc-segmented-button__segment--disabled",
    "mat-button-toggle-disabled",
    "mdc-evolution-chip--disabled",
    "mat-mdc-chip-disabled",
  ]);
  const hasDisabledClass = (node) => classTokens(node).some((tok) => DISABLED_CLASSES.has(tok));

  const isDisabledEl = (el) => {
    if (!el) return true;
    if (
      el.disabled === true ||
      el.getAttribute("aria-disabled") === "true" ||
      el.hasAttribute("disabled") ||
      hasDisabledClass(el)
    ) {
      return true;
    }
    const radio = radioForLabel(el);
    if (radio && (radio.disabled === true || radio.getAttribute("aria-disabled") === "true" || radio.hasAttribute("disabled"))) {
      return true;
    }
    const host = el.closest?.("mat-button-toggle, mat-chip-option, .mdc-evolution-chip, mdc-segmented-button, .mdc-segmented-button__segment");
    if (host && (host.getAttribute("aria-disabled") === "true" || host.hasAttribute("disabled") || hasDisabledClass(host))) {
      return true;
    }
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "mat-button-toggle" || tag === "mat-chip-option" || tag === "mdc-segmented-button") {
      const innerBtn = el.querySelector?.("button");
      if (
        innerBtn &&
        (innerBtn.disabled === true ||
          innerBtn.getAttribute("aria-disabled") === "true" ||
          innerBtn.hasAttribute("disabled") ||
          hasDisabledClass(innerBtn))
      ) {
        return true;
      }
    }
    return false;
  };

  const unwrapTarget = (el) => {
    if (!el) return el;
    const tag = String(el.tagName || "").toLowerCase();
    const toks = classTokens(el);
    if (
      tag !== "button" &&
      (tag === "mat-button-toggle" ||
        tag === "mat-chip-option" ||
        tag === "mdc-segmented-button" ||
        tag === "md-segmented-button" ||
        tag === "md-outlined-segmented-button" ||
        tag === "md-chip-option" ||
        toks.includes("mdc-segmented-button") ||
        toks.includes("mdc-evolution-chip"))
    ) {
      const inner = el.querySelector?.("button") || el.shadowRoot?.querySelector?.("button");
      if (inner && isVis(inner)) return inner;
    }
    return el;
  };

  const ACTIVE_CLASSES = new Set([
    "selected",
    "active",
    "is-active",
    "is-selected",
    "mdc-tab--active",
    "mat-button-toggle-checked",
    "mdc-segmented-button__segment--selected",
    "mdc-evolution-chip--selected",
    "mat-mdc-chip-selected",
  ]);
  const isNodeActive = (node) => {
    if (!node) return false;
    if (
      node.selected === true ||
      node.hasAttribute?.("selected") ||
      node.getAttribute("aria-selected") === "true" ||
      node.getAttribute("aria-checked") === "true" ||
      node.getAttribute("aria-pressed") === "true" ||
      node.getAttribute("aria-current") === "true" ||
      node.getAttribute("aria-current") === "page" ||
      node.getAttribute("data-active") === "true" ||
      node.getAttribute("data-state") === "active"
    ) {
      return true;
    }
    return classTokens(node).some((tok) => ACTIVE_CLASSES.has(tok));
  };
  const isActiveEl = (el) => {
    if (!el) return false;
    if (isNodeActive(el)) return true;
    const radio = radioForLabel(el);
    if (radio && radio.checked === true) return true;
    const parent = el.closest?.(
      "mat-button-toggle, mat-chip-option, .mdc-evolution-chip, mdc-segmented-button, .mdc-segmented-button__segment, md-segmented-button, md-outlined-segmented-button, md-chip-option, [role='tab'], [role='radio'], [role='option'], [role='switch']"
    );
    if (parent && parent !== el && isNodeActive(parent)) return true;
    const activeChildSel =
      "button[aria-pressed='true'], [aria-selected='true'], [aria-checked='true'], [aria-current='true'], [aria-current='page'], [data-state='active'], [data-active='true'], .mdc-segmented-button__segment--selected, .mat-button-toggle-checked, .mdc-evolution-chip--selected, .mat-mdc-chip-selected, input[type='radio']:checked, input[type='checkbox']:checked";
    const child = el.querySelector?.(activeChildSel) || el.shadowRoot?.querySelector?.(activeChildSel);
    return Boolean(child);
  };

  const describedByText = (el) => {
    const ids = String(el.getAttribute?.("aria-describedby") || "").trim().split(/\s+/).filter(Boolean);
    if (!ids.length) return "";
    const root = el.getRootNode?.() || document;
    const chunks = [];
    for (const id of ids) {
      const tip = root.getElementById?.(id) || document.getElementById?.(id);
      if (tip) {
        const t = String(tip.textContent || "").trim();
        if (t) chunks.push(t);
      }
    }
    return chunks.join(" ");
  };

  const classifyEl = (el) => {
    const dm = String(el.getAttribute("data-mode") || "").trim().toLowerCase();
    if (dm === "task" || dm === "tasks" || dm === "agent") return "task";
    if (dm === "chat") return "chat";
    const hrefRaw = String(el.getAttribute("href") || "").trim();
    if (hrefRaw) {
      if (/^(?:https:\/\/gemini\.google\.com)?\/(?:u\/\d+\/)?agent(?:\/|\?|$)/i.test(hrefRaw)) {
        return "task";
      }
      // Never misclassify conversation/gem deep links (e.g. a history item titled "Task").
      if (/^(?:https:\/\/gemini\.google\.com)?\/(?:u\/\d+\/)?(?:app|gem)\/[^/?#]+/i.test(hrefRaw)) {
        return "";
      }
    }
    const fields = [
      { raw: cleanText(el), descriptive: false },
      { raw: el.getAttribute("aria-label"), descriptive: true },
      { raw: el.getAttribute("title"), descriptive: true },
      { raw: el.getAttribute("mattooltip"), descriptive: true },
      { raw: el.getAttribute("data-tooltip"), descriptive: true },
      { raw: describedByText(el), descriptive: true },
    ];
    for (const { raw, descriptive } of fields) {
      const label = norm(raw);
      if (!label) continue;
      if (UPSELL.test(label)) {
        if (/\b(tasks?|agent)\b|任务|任務|智能体/.test(label)) return "upsell";
        continue;
      }
      if (TASK.includes(label)) return "task";
      if (CHAT.includes(label)) return "chat";
      if (descriptive && !/scheduled/.test(label)) {
        if (TASK_DESC_RE.test(label)) return "task";
        if (CHAT_DESC_RE.test(label)) return "chat";
      }
    }
    const testId = String(el.getAttribute("data-test-id") || el.getAttribute("data-testid") || "").toLowerCase();
    if (
      testId &&
      !/scheduled|stop|cancel|plan|confirm|control|browser|takeover|relinquish/.test(testId) &&
      /(mode|toggle|tab|button|switch|pill|chip)/.test(testId)
    ) {
      if (/(^|[-_])(tasks?|agent|remy|spark)([-_]|$)/.test(testId)) return "task";
      if (/(^|[-_])chat([-_]|$)/.test(testId)) return "chat";
    }
    return "";
  };

  let hasChat = false;
  let hasTask = false;
  let hasDisabledTask = false;
  let upsell = false;
  const targetMatches = [];

  for (const el of candidates) {
    const kind = classifyEl(el);
    const disabled = isDisabledEl(el);
    if (kind === "upsell") {
      if (!disabled) upsell = true;
      continue;
    }
    if (kind === "task") {
      if (disabled) hasDisabledTask = true;
      else hasTask = true;
    } else if (kind === "chat") {
      if (!disabled) hasChat = true;
    }
    if (targetMode && kind === targetMode) {
      targetMatches.push(el);
    }
  }

  const pathname = String(window.location?.pathname || "");
  const isAgentPath = /^(?:\/u\/\d+)?\/agent(?:\/|$)/i.test(pathname);
  const isAppZeroPath = /^\/(?:u\/\d+\/)?app\/?$/i.test(pathname);
  if (isAgentPath) {
    hasTask = true;
  }
  const hasConversationTurns = Boolean(
    document.querySelector("user-query, model-response, [data-role='user'], [data-role='model']")
  );
  let hasVisibleEditor = false;
  try {
    const eds = document.querySelectorAll(
      'rich-textarea [contenteditable="true"], [contenteditable="true"][role="textbox"], div.ql-editor[contenteditable="true"], input-area-v2 textarea'
    );
    for (const ed of eds) {
      if (isVis(ed)) {
        hasVisibleEditor = true;
        break;
      }
    }
  } catch {}
  const modeMenuBtn = document.querySelector('[data-test-id="bard-mode-menu-button"]');
  const hasVisibleModeMenu = Boolean(modeMenuBtn && isVis(modeMenuBtn));
  const currentModelText = String(modeMenuBtn?.textContent || "").trim().replace(/\s+/g, " ");
  const isHydratedZeroState = Boolean(
    isAppZeroPath && !hasConversationTurns && hasVisibleEditor && hasVisibleModeMenu
  );

  const composerControls = [];
  if (isHydratedZeroState && !hasTask) {
    for (const el of candidates) {
      if (composerControls.length >= 25) break;
      const tag = String(el.tagName || "").toLowerCase();
      const txt = cleanText(el).trim().replace(/\s+/g, " ").slice(0, 40);
      const aria = String(el.getAttribute("aria-label") || "").trim().slice(0, 40);
      const tid = String(el.getAttribute("data-test-id") || el.getAttribute("data-testid") || "").trim().slice(0, 40);
      const dis = isDisabledEl(el) ? "disabled" : "";
      const summary = [tag, txt, aria, tid, dis].filter(Boolean).join("|");
      if (summary) composerControls.push(summary);
    }
  }

  const available = hasTask;
  const conclusive = hasTask || hasChat || upsell;
  const reason = hasTask
    ? "task_toggle_found"
    : hasDisabledTask
      ? "task_toggle_disabled"
      : upsell
        ? "task_upsell"
        : hasChat
          ? "chat_only_toggle"
          : isHydratedZeroState
            ? "zero_state_no_mode_toggle"
            : "inconclusive";

  let found = false;
  let active = false;
  let clicked = false;
  let disabled = false;
  let point = null;

  if (targetMode) {
    if (targetMode === "task" && isAgentPath) {
      found = true;
      active = true;
      disabled = false;
    } else {
      const enabledTab = targetMatches.find((el) => !isDisabledEl(el)) || null;
      disabled = !enabledTab && targetMatches.length > 0;
      if (enabledTab) {
        found = true;
        const clickTarget = unwrapTarget(enabledTab);
        active = isActiveEl(clickTarget) || isActiveEl(enabledTab);
        if (doClick && !active) {
          clickTarget.click();
          clicked = true;
        }
        if (wantPoint) {
          const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
          const r = clickTarget.getBoundingClientRect();
          if (r && r.width >= 2 && r.height >= 2) {
            point = {
              x: Math.round((window.screenX || 0) + r.left + r.width / 2),
              y: Math.round((window.screenY || 0) + chromeTop + r.top + r.height / 2),
            };
          }
        }
      }
    }
  }

  return {
    available,
    conclusive,
    hasChat,
    hasTask,
    hasDisabledTask,
    isAgentPath,
    isHydratedZeroState,
    reason,
    currentModelText,
    composerControls,
    found,
    active,
    clicked,
    disabled,
    point,
    chatFound: targetMode === "task" ? hasChat : false,
    upgradeFound: targetMode === "task" ? upsell : false,
  };
}

/**
 * Self-contained in-page detector (serialized by Playwright evaluate).
 * Alias for `inspectComposerModeInPage` so all 3 detectors share one implementation.
 */
export const detectTaskToggleInPage = inspectComposerModeInPage;
