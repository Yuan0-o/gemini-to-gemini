/**
 * Inline citation badges, an expandable "Sources (N)" card drawer, four rich-card types (YouTube / Google Maps /
 * Google Workspace / Web) and the Deep Research interactive plan-approval card (M09 Frontend-Render).
 *
 * Strict safety and decoupling rules:
 * - All external links and thumbnails pass a protocol allowlist (blocking javascript:/vbscript:/data:)
 * - All user/upstream text is written via textContent to prevent DOM XSS
 * - No global Escape listener, no native alert/confirm/prompt, no direct import of M10
 */

import { UI_COPY, formatCitationsCount, formatCopy } from "../core/ui-copy.js";
import {
  createImeEnterGuard,
  isMobileTouchInputEnv,
  shouldSubmitOnEnterKeydown,
} from "../core/input-env.js";
import { Icons } from "../icons.js";
import { isSafeHref, RENDER_EXTENDED_COPY } from "./markdown-katex.js";

export const RICH_CARD_TYPES = Object.freeze(["youtube", "maps", "workspace", "web"]);

export const RESEARCH_PLAN_STATUSES = Object.freeze([
  "pending_approval",
  "editing",
  "running",
  "completed",
  "cancelled",
]);

export const ACTION_CONFIRMATION_STATUSES = Object.freeze([
  "pending",
  "executing",
  "allowed",
  "denied",
  "resolved",
]);

const YOUTUBE_PLAY_ICON_SVG = `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v14l11-7-11-7Z"/></svg>`;

const GLOBE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>`;

const STAR_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="m12 2.5 2.9 6.1 6.6.9-4.8 4.6 1.2 6.6L12 17.6 6.1 20.7l1.2-6.6-4.8-4.6 6.6-.9L12 2.5Z"/></svg>`;

function stripControlChars(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    if (c <= 31 || c === 127) continue;
    out += raw[i];
  }
  return out;
}

export function isSafeCardThumbnailUrl(url) {
  const cleaned = stripControlChars(String(url ?? "").trim());
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("//")
  ) {
    return false;
  }
  if (lower.startsWith("https://") || lower.startsWith("http://")) {
    return true;
  }
  if (cleaned.startsWith("/api/gemini/media/") || cleaned.startsWith("/api/gemini/assets/")) {
    return !cleaned.includes("..");
  }
  return false;
}

function extractDomainFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

export function normalizeCitationItem(raw, fallbackIndex = 1) {
  if (!raw || typeof raw !== "object") return null;
  const rawUrl = String(raw.url ?? "").trim();
  const safeUrl = isSafeHref(rawUrl) ? rawUrl : "";
  const rawTitle = String(raw.title ?? "").trim();
  const domain =
    String(raw.domain ?? "").trim() || (safeUrl ? extractDomainFromUrl(safeUrl) : "");
  const snippet = String(raw.snippet ?? "").trim();
  if (!safeUrl && !rawTitle && !domain) return null;

  const numIdx = Number(raw.index);
  const index =
    Number.isInteger(numIdx) && numIdx > 0
      ? numIdx
      : Math.max(1, Math.floor(Number(fallbackIndex) || 1));

  const rawFavicon = String(raw.faviconUrl ?? "").trim();
  const faviconUrl = isSafeCardThumbnailUrl(rawFavicon) ? rawFavicon : "";

  return {
    index,
    title: rawTitle || domain || `Source ${index}`,
    url: safeUrl,
    domain,
    snippet,
    faviconUrl,
  };
}

export function normalizeCitationsList(rawCitations = []) {
  if (!Array.isArray(rawCitations) || rawCitations.length === 0) return [];
  const byIndex = new Map();
  let autoIdx = 1;
  for (const raw of rawCitations) {
    const normalized = normalizeCitationItem(raw, autoIdx);
    if (!normalized) continue;
    autoIdx = Math.max(autoIdx + 1, normalized.index + 1);
    if (!byIndex.has(normalized.index)) {
      byIndex.set(normalized.index, normalized);
    }
  }
  return Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
}

export function normalizeRichCardItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rawType = String(raw.type ?? "web").trim().toLowerCase();
  const type = RICH_CARD_TYPES.includes(rawType) ? rawType : "web";
  const title = String(raw.title ?? "").trim();
  const subtitle = String(raw.subtitle ?? "").trim();
  const rawUrl = String(raw.url ?? "").trim();
  const url = isSafeHref(rawUrl) ? rawUrl : "";
  const rawThumb = String(raw.thumbnailUrl ?? "").trim();
  const thumbnailUrl = isSafeCardThumbnailUrl(rawThumb) ? rawThumb : "";
  const rawMeta = raw.meta && typeof raw.meta === "object" ? raw.meta : {};

  if (!title && !subtitle && !url) return null;

  return {
    type,
    title: title || extractDomainFromUrl(url) || RENDER_EXTENDED_COPY.webLabel,
    subtitle,
    url,
    thumbnailUrl,
    meta: {
      channel: String(rawMeta.channel ?? "").trim(),
      duration: String(rawMeta.duration ?? "").trim(),
      rating: rawMeta.rating !== undefined && rawMeta.rating !== null ? String(rawMeta.rating).trim() : "",
      address: String(rawMeta.address ?? "").trim(),
      app: String(rawMeta.app ?? "").trim(),
      owner: String(rawMeta.owner ?? "").trim(),
      domain: String(rawMeta.domain ?? "").trim() || (url ? extractDomainFromUrl(url) : ""),
    },
  };
}

export function normalizeResearchPlan(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rawStatus = String(raw.status ?? "pending_approval").trim().toLowerCase();
  const status = RESEARCH_PLAN_STATUSES.includes(rawStatus)
    ? rawStatus
    : "pending_approval";
  const title = String(raw.title ?? "").trim() || RENDER_EXTENDED_COPY.researchPlanTitle;
  const steps = Array.isArray(raw.steps)
    ? raw.steps
        .map((step) => {
          if (typeof step === "string") return step.trim();
          if (step && typeof step === "object") {
            return String(step.title ?? step.text ?? step.label ?? "").trim();
          }
          return "";
        })
        .filter(Boolean)
    : [];
  const parsedCount = Number(raw.sourcesCount);
  const sourcesCount =
    Number.isFinite(parsedCount) && parsedCount >= 0 ? Math.floor(parsedCount) : 0;

  return {
    status,
    title,
    steps,
    sourcesCount,
  };
}

export function normalizeActionConfirmation(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rawStatus = String(raw.status ?? "pending").trim().toLowerCase();
  const status = ACTION_CONFIRMATION_STATUSES.includes(rawStatus)
    ? rawStatus
    : "pending";
  const rawHeading = raw.heading ?? raw.title;
  const rawWarning = raw.warning ?? raw.warningText;
  const rawFootnote = raw.footnote ?? raw.disclaimerText;
  const heading = String(rawHeading ?? "Run Command").trim() || "Run Command";
  const warning = String(
    rawWarning ?? "This action has been flagged as potentially unsafe.",
  ).trim();
  const summary = String(raw.summary ?? "").trim();
  const command = String(raw.command ?? "").trim();
  const footnote = String(
    rawFootnote ?? "Review actions and info you may consider sensitive.",
  ).trim();
  const rawRisksUrl = String(raw.risksUrl ?? "").trim();
  const risksUrl = isSafeHref(rawRisksUrl)
    ? rawRisksUrl
    : "https://support.google.com/gemini";
  const risksLabel = String(raw.risksLabel ?? "Review risks").trim() || "Review risks";
  const allowLabel = String(raw.allowLabel ?? "Allow").trim() || "Allow";
  const denyLabel = String(raw.denyLabel ?? "Don't allow").trim() || "Don't allow";

  if (!summary && !command && !rawHeading && !rawWarning) {
    return null;
  }

  return {
    status,
    heading,
    title: heading,
    warning,
    warningText: warning,
    summary,
    command,
    footnote,
    disclaimerText: footnote,
    risksUrl,
    risksLabel,
    allowLabel,
    denyLabel,
  };
}

const EDIT_PENCIL_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
const CLOSE_X_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
const CHEVRON_LEFT_SM_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>`;
const CHEVRON_RIGHT_SM_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`;
const SCHEDULE_CLOCK_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`;
const FOLLOWUP_SPARK_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>`;

function localizeElicitationPlaceholder(raw, mode = "single") {
  const s = String(raw ?? "").trim();
  if (!s || /^add something else$/i.test(s)) return "Add something else";
  if (/^your answer$/i.test(s)) return "Your answer";
  return s;
}

function normalizeElicitationClientSpec(rawElicitation) {
  if (!rawElicitation || typeof rawElicitation !== "object") return null;
  const rawQuestions = Array.isArray(rawElicitation.questions) ? rawElicitation.questions : [];
  const questions = rawQuestions
    .map((q, qIdx) => {
      if (!q || typeof q !== "object") return null;
      const options = (Array.isArray(q.options) ? q.options : [])
        .map((o, oIdx) => {
          const label = String(o?.label ?? o?.text ?? "").trim();
          if (!label) return null;
          return {
            index: Number.isInteger(o?.index) ? o.index : oIdx,
            prefix: String(o?.prefix ?? oIdx + 1).trim(),
            label,
            selected: Boolean(o?.selected),
          };
        })
        .filter(Boolean);
      const rawMode = String(q.mode || "").trim().toLowerCase();
      const mode =
        rawMode === "multi" || rawMode === "single" || rawMode === "text"
          ? rawMode
          : options.length === 0
            ? "text"
            : "single";
      return {
        index: Number.isInteger(q.index) ? q.index : qIdx,
        title: String(q.title || "Select an option to continue").trim(),
        mode,
        options,
        allowCustomInput: q.allowCustomInput !== false,
        customInputPlaceholder: localizeElicitationPlaceholder(q.customInputPlaceholder, mode),
        customInputValue: String(q.customInputValue || "").trim(),
      };
    })
    .filter(Boolean);
  if (questions.length === 0) return null;
  const totalSteps = Math.max(questions.length, Number(rawElicitation.totalSteps) || questions.length);
  const currentStepIndex = Math.max(0, Math.min(totalSteps - 1, Number(rawElicitation.currentStepIndex) || 0));
  return { currentStepIndex, totalSteps, questions };
}

export function normalizeInteractiveCardsList(rawCards) {
  if (!Array.isArray(rawCards) || rawCards.length === 0) return [];
  const out = [];
  for (let i = 0; i < rawCards.length; i += 1) {
    const c = rawCards[i];
    if (!c || typeof c !== "object") continue;
    // Code-execution result card ("...PythonCode output" + Show code) is
    // internal machinery, never a confirmation the user must answer.
    if (
      /python\s*code\s*output|analyzing\s*python\s*code/i.test(`${c.title || ""} ${c.body || ""}`) ||
      /code-execution|executable-code|python-code|tool-code/.test(String(c.sourceTag || "").toLowerCase()) ||
      (Array.isArray(c.actions) && c.actions.length > 0 &&
        !(Array.isArray(c.inputs) && c.inputs.length > 0) && !c.elicitation &&
        c.actions.every((a) => /^(?:show|hide)\s+(?:code|output|details?)\b|^显示代码$|^隐藏代码$/i.test(String(a?.label || "").trim())))
    ) continue;
    const actions = (Array.isArray(c.actions) ? c.actions : [])
      .map((a, idx) => {
        const label = String(a?.label ?? "").trim();
        if (!label) return null;
        return {
          actionId: String(a?.actionId || `act_${idx}`),
          index: Number.isInteger(a?.index) ? a.index : idx,
          label,
          ariaLabel: String(a?.ariaLabel || "").trim(),
          variant: String(a?.variant || "").toLowerCase() === "primary" ? "primary" : "secondary",
          role: String(a?.role || "option").toLowerCase(),
          disabled: Boolean(a?.disabled),
        };
      })
      .filter(Boolean);
    const inputs = (Array.isArray(c.inputs) ? c.inputs : []).map((inp, idx) => ({
      index: Number.isInteger(inp?.index) ? inp.index : idx,
      type: String(inp?.type || "text").toLowerCase(),
      name: String(inp?.name || "").trim(),
      label: String(inp?.label || "").trim(),
      placeholder: String(inp?.placeholder || "").trim(),
      value: String(inp?.value || "").trim(),
      checked: Boolean(inp?.checked),
    }));
    const kind = String(c.kind || "confirmation").trim().toLowerCase();
    const elicitation = normalizeElicitationClientSpec(c.elicitation);
    if (actions.length === 0 && inputs.length === 0 && !elicitation && kind !== "scheduled_task") continue;
    const links = (Array.isArray(c.links) ? c.links : [])
      .filter((l) => l && isSafeHref(String(l.url || "")))
      .map((l) => ({ label: String(l.label || "Learn more").trim(), url: String(l.url).trim() }));
    const nonBlocking = Boolean(c.nonBlocking) || kind === "follow_up" || kind === "scheduled_task";
    const rawStatus = String(c.status || "pending").trim().toLowerCase();
    const status =
      kind === "scheduled_task"
        ? "resolved"
        : ["pending", "executing", "resolved"].includes(rawStatus)
          ? rawStatus
          : actions.some((a) => !a.disabled) || Boolean(elicitation)
            ? "pending"
            : "resolved";
    out.push({
      cardId: String(c.cardId || `ic_${i}`),
      sourceTag: String(c.sourceTag || "").trim(),
      kind,
      status,
      nonBlocking,
      dismissible: Boolean(c.dismissible),
      dismissLabel: String(c.dismissLabel || "Close").trim(),
      submitLabel: String(c.submitLabel || "Submit").trim(),
      selectedSummary: String(c.selectedSummary || "").trim(),
      title: String(c.title || "Confirmation required").trim(),
      body: String(c.body || "").trim(),
      ...(c.scheduledTaskId ? { scheduledTaskId: String(c.scheduledTaskId).trim() } : {}),
      codeBlock: String(c.codeBlock || "").trim(),
      iconUrl: isSafeHref(String(c.iconUrl || "")) ? String(c.iconUrl).trim() : "",
      links,
      actions,
      inputs,
      ...(elicitation ? { elicitation } : {}),
      isRemyConfirm: Boolean(c.isRemyConfirm),
      selectedLabel: String(c.selectedLabel || "").trim(),
    });
  }
  return out;
}

function setSvgIcon(el, svgMarkup) {
  if (!el) return;
  el.innerHTML = svgMarkup;
}

function clearChildren(el) {
  if (!el) return;
  if (typeof el.innerHTML === "string") {
    el.innerHTML = "";
  }
  while (el.children && el.children.length > 0) {
    el.children[el.children.length - 1].remove?.();
  }
}

/**
 * Build a single inline citation badge button.
 */
export function createInlineCitationBadge(
  citation,
  { doc = globalThis.document ?? null, onSelect = null } = {},
) {
  const normalized = normalizeCitationItem(citation, 1);
  if (!normalized || !doc || typeof doc.createElement !== "function") return null;

  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = "gem-citation-badge";
  btn.setAttribute("data-action", "citation");
  btn.setAttribute("data-citation-index", String(normalized.index));
  btn.setAttribute("aria-label", normalized.title);
  btn.setAttribute("title", normalized.title);
  btn.textContent = String(normalized.index);

  if (typeof onSelect === "function") {
    btn.addEventListener("click", (ev) => {
      ev?.stopPropagation?.();
      onSelect(normalized.index, normalized);
    });
  }
  return btn;
}

/**
 * Expandable "Sources (N)" card drawer (body badges can expand it and scroll to/highlight the source).
 */
export function createCitationsDrawer({
  citations = [],
  expanded = false,
  doc = globalThis.document ?? null,
  onToggle = null,
  onSelectCitation = null,
} = {}) {
  let items = normalizeCitationsList(citations);
  let isExpanded = Boolean(expanded);
  let highlightedIndex = null;
  let destroyed = false;

  const cardByIndex = new Map();

  const rootEl =
    doc && typeof doc.createElement === "function" ? doc.createElement("section") : null;
  if (rootEl) {
    rootEl.className = "gem-citations-root";
    rootEl.setAttribute("data-citations-count", String(items.length));
  }

  function render() {
    if (!rootEl || destroyed) return;
    clearChildren(rootEl);
    cardByIndex.clear();
    rootEl.setAttribute("data-citations-count", String(items.length));
    rootEl.setAttribute("data-expanded", isExpanded ? "true" : "false");

    if (items.length === 0) {
      rootEl.hidden = true;
      return;
    }
    rootEl.hidden = false;

    const toggleBtn = doc.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "gem-citations-toggle";
    const toggleActionLabel = isExpanded
      ? RENDER_EXTENDED_COPY.collapseSources
      : RENDER_EXTENDED_COPY.expandSources;
    toggleBtn.setAttribute("aria-expanded", isExpanded ? "true" : "false");
    toggleBtn.setAttribute("aria-label", toggleActionLabel);
    toggleBtn.setAttribute("title", toggleActionLabel);

    const iconsRow = doc.createElement("span");
    iconsRow.className = "gem-citations-favicons";
    for (const cite of items.slice(0, 3)) {
      const chip = doc.createElement("span");
      chip.className = "gem-citation-mini-icon";
      if (cite.faviconUrl) {
        const img = doc.createElement("img");
        img.src = cite.faviconUrl;
        img.alt = "";
        img.setAttribute("loading", "lazy");
        chip.appendChild(img);
      } else {
        setSvgIcon(chip, GLOBE_ICON_SVG);
      }
      iconsRow.appendChild(chip);
    }
    toggleBtn.appendChild(iconsRow);

    const labelEl = doc.createElement("span");
    labelEl.className = "gem-citations-toggle-label";
    labelEl.textContent = formatCitationsCount(items.length);
    toggleBtn.appendChild(labelEl);

    const chevronEl = doc.createElement("span");
    chevronEl.className = "gem-citations-chevron";
    setSvgIcon(chevronEl, isExpanded ? Icons.chevronUp : Icons.chevronDown);
    toggleBtn.appendChild(chevronEl);

    toggleBtn.addEventListener("click", () => {
      toggle();
    });
    rootEl.appendChild(toggleBtn);

    const drawerEl = doc.createElement("div");
    drawerEl.className = "gem-citations-drawer";
    drawerEl.hidden = !isExpanded;
    drawerEl.setAttribute("role", "list");

    for (const cite of items) {
      const isHighlighted = highlightedIndex === cite.index;
      const cardEl = cite.url ? doc.createElement("a") : doc.createElement("div");
      cardEl.className = `gem-citation-card${isHighlighted ? " is-highlighted" : ""}`;
      cardEl.setAttribute("role", "listitem");
      cardEl.setAttribute("data-citation-index", String(cite.index));

      if (cite.url) {
        cardEl.href = cite.url;
        cardEl.setAttribute("href", cite.url);
        if (/^https?:\/\//i.test(cite.url)) {
          cardEl.setAttribute("target", "_blank");
          cardEl.setAttribute("rel", "noopener noreferrer");
        }
      }

      const headRow = doc.createElement("div");
      headRow.className = "gem-citation-card-head";

      const numBadge = doc.createElement("span");
      numBadge.className = "gem-citation-card-index";
      numBadge.textContent = String(cite.index);
      headRow.appendChild(numBadge);

      if (cite.faviconUrl) {
        const fav = doc.createElement("img");
        fav.className = "gem-citation-card-favicon";
        fav.src = cite.faviconUrl;
        fav.alt = "";
        fav.setAttribute("loading", "lazy");
        headRow.appendChild(fav);
      } else {
        const iconSpan = doc.createElement("span");
        iconSpan.className = "gem-citation-card-favicon-fallback";
        setSvgIcon(iconSpan, GLOBE_ICON_SVG);
        headRow.appendChild(iconSpan);
      }

      const domainSpan = doc.createElement("span");
      domainSpan.className = "gem-citation-card-domain";
      domainSpan.textContent = cite.domain || RENDER_EXTENDED_COPY.webLabel;
      headRow.appendChild(domainSpan);

      cardEl.appendChild(headRow);

      const titleEl = doc.createElement("div");
      titleEl.className = "gem-citation-card-title";
      titleEl.textContent = cite.title;
      cardEl.appendChild(titleEl);

      if (cite.snippet) {
        const snippetEl = doc.createElement("div");
        snippetEl.className = "gem-citation-card-snippet";
        snippetEl.textContent = cite.snippet;
        cardEl.appendChild(snippetEl);
      }

      if (typeof onSelectCitation === "function") {
        cardEl.addEventListener("click", () => {
          onSelectCitation(cite.index, cite);
        });
      }

      cardByIndex.set(cite.index, cardEl);
      drawerEl.appendChild(cardEl);
    }

    rootEl.appendChild(drawerEl);
  }

  function updateCitations(nextList = []) {
    if (destroyed) return;
    items = normalizeCitationsList(nextList);
    if (highlightedIndex !== null && !items.some((c) => c.index === highlightedIndex)) {
      highlightedIndex = null;
    }
    render();
  }

  function setExpanded(nextExpanded) {
    if (destroyed) return;
    const resolved = Boolean(nextExpanded);
    if (isExpanded === resolved) return;
    isExpanded = resolved;
    render();
    onToggle?.(isExpanded);
  }

  function toggle() {
    setExpanded(!isExpanded);
  }

  function focusCitation(index) {
    if (destroyed) return false;
    const num = Number(index);
    if (!items.some((c) => c.index === num)) return false;
    highlightedIndex = num;
    const changedExpand = !isExpanded;
    isExpanded = true;
    render();
    if (changedExpand) {
      onToggle?.(true);
    }
    const targetCard = cardByIndex.get(num);
    targetCard?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    return true;
  }

  function getState() {
    return Object.freeze({
      count: items.length,
      expanded: isExpanded,
      highlightedIndex,
      citations: items.map((c) => ({ ...c })),
    });
  }

  function destroy() {
    destroyed = true;
    cardByIndex.clear();
    clearChildren(rootEl);
  }

  render();

  return {
    element: rootEl,
    updateCitations,
    setExpanded,
    toggle,
    focusCitation,
    getState,
    destroy,
  };
}

function resolveWorkspaceAppIcon(appName = "") {
  const lower = String(appName ?? "").trim().toLowerCase();
  if (lower.includes("gmail") || lower.includes("mail")) return Icons.gmailMini;
  if (lower.includes("calendar") || lower.includes("日历")) return Icons.calendarMini;
  if (
    lower.includes("drive") ||
    lower.includes("doc") ||
    lower.includes("sheet") ||
    lower.includes("slide") ||
    lower.includes("云端硬盘")
  ) {
    return Icons.drive;
  }
  return Icons.file;
}

/**
 * Render the strip of YouTube video cards, Google Maps place cards, Google Workspace document cards and web rich cards.
 */
export function createRichCardsStrip({
  cards = [],
  doc = globalThis.document ?? null,
} = {}) {
  let items = (Array.isArray(cards) ? cards : [])
    .map(normalizeRichCardItem)
    .filter(Boolean);
  let destroyed = false;

  const rootEl =
    doc && typeof doc.createElement === "function" ? doc.createElement("div") : null;
  if (rootEl) {
    rootEl.className = "gem-rc-strip";
    rootEl.setAttribute("role", "list");
  }

  function buildCardElement(card) {
    const isLink = Boolean(card.url);
    const el = isLink ? doc.createElement("a") : doc.createElement("div");
    el.className = `gem-rc-card gem-rc-${card.type}${isLink ? "" : " is-static"}`;
    el.setAttribute("role", "listitem");
    el.setAttribute("data-card-type", card.type);

    if (isLink) {
      el.href = card.url;
      el.setAttribute("href", card.url);
      if (/^https?:\/\//i.test(card.url)) {
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noopener noreferrer");
      }
    }

    if (card.type === "youtube") {
      const thumbWrap = doc.createElement("div");
      thumbWrap.className = "gem-rc-yt-thumb";
      if (card.thumbnailUrl) {
        const img = doc.createElement("img");
        img.src = card.thumbnailUrl;
        img.alt = card.title;
        img.setAttribute("loading", "lazy");
        thumbWrap.appendChild(img);
      }
      const playBadge = doc.createElement("span");
      playBadge.className = "gem-rc-yt-play";
      setSvgIcon(playBadge, YOUTUBE_PLAY_ICON_SVG);
      thumbWrap.appendChild(playBadge);

      if (card.meta.duration) {
        const durEl = doc.createElement("span");
        durEl.className = "gem-rc-yt-duration";
        durEl.textContent = card.meta.duration;
        thumbWrap.appendChild(durEl);
      }
      el.appendChild(thumbWrap);

      const body = doc.createElement("div");
      body.className = "gem-rc-body";

      const badgeRow = doc.createElement("div");
      badgeRow.className = "gem-rc-kicker";
      badgeRow.textContent = card.meta.channel || RENDER_EXTENDED_COPY.youtubeLabel;
      body.appendChild(badgeRow);

      const titleEl = doc.createElement("div");
      titleEl.className = "gem-rc-title";
      titleEl.textContent = card.title;
      body.appendChild(titleEl);

      if (card.subtitle) {
        const subEl = doc.createElement("div");
        subEl.className = "gem-rc-subtitle";
        subEl.textContent = card.subtitle;
        body.appendChild(subEl);
      }
      el.appendChild(body);
      return el;
    }

    if (card.type === "maps") {
      if (card.thumbnailUrl) {
        const thumb = doc.createElement("div");
        thumb.className = "gem-rc-maps-thumb";
        const img = doc.createElement("img");
        img.src = card.thumbnailUrl;
        img.alt = card.title;
        img.setAttribute("loading", "lazy");
        thumb.appendChild(img);
        el.appendChild(thumb);
      }

      const body = doc.createElement("div");
      body.className = "gem-rc-body";

      const head = doc.createElement("div");
      head.className = "gem-rc-kicker-row";
      const pinIcon = doc.createElement("span");
      pinIcon.className = "gem-rc-icon";
      setSvgIcon(pinIcon, Icons.mapsMini);
      head.appendChild(pinIcon);

      const kickerText = doc.createElement("span");
      kickerText.className = "gem-rc-kicker";
      kickerText.textContent = RENDER_EXTENDED_COPY.mapsLabel;
      head.appendChild(kickerText);

      if (card.meta.rating) {
        const ratingPill = doc.createElement("span");
        ratingPill.className = "gem-rc-rating";
        const star = doc.createElement("span");
        star.className = "gem-rc-star";
        setSvgIcon(star, STAR_ICON_SVG);
        ratingPill.appendChild(star);
        const val = doc.createElement("span");
        val.textContent = card.meta.rating;
        ratingPill.appendChild(val);
        head.appendChild(ratingPill);
      }
      body.appendChild(head);

      const titleEl = doc.createElement("div");
      titleEl.className = "gem-rc-title";
      titleEl.textContent = card.title;
      body.appendChild(titleEl);

      const addressText = card.meta.address || card.subtitle;
      if (addressText) {
        const addrEl = doc.createElement("div");
        addrEl.className = "gem-rc-subtitle";
        addrEl.textContent = addressText;
        body.appendChild(addrEl);
      }
      el.appendChild(body);
      return el;
    }

    if (card.type === "workspace") {
      const iconBox = doc.createElement("div");
      iconBox.className = "gem-rc-ws-icon";
      setSvgIcon(iconBox, resolveWorkspaceAppIcon(card.meta.app));
      el.appendChild(iconBox);

      const body = doc.createElement("div");
      body.className = "gem-rc-body";

      const kicker = doc.createElement("div");
      kicker.className = "gem-rc-kicker";
      kicker.textContent = card.meta.app || RENDER_EXTENDED_COPY.workspaceLabel;
      body.appendChild(kicker);

      const titleEl = doc.createElement("div");
      titleEl.className = "gem-rc-title";
      titleEl.textContent = card.title;
      body.appendChild(titleEl);

      const subParts = [card.meta.owner, card.subtitle].filter(Boolean);
      if (subParts.length > 0) {
        const subEl = doc.createElement("div");
        subEl.className = "gem-rc-subtitle";
        subEl.textContent = subParts.join(" · ");
        body.appendChild(subEl);
      }
      el.appendChild(body);
      return el;
    }

    // Web rich card
    if (card.thumbnailUrl) {
      const thumb = doc.createElement("div");
      thumb.className = "gem-rc-web-thumb";
      const img = doc.createElement("img");
      img.src = card.thumbnailUrl;
      img.alt = card.title;
      img.setAttribute("loading", "lazy");
      thumb.appendChild(img);
      el.appendChild(thumb);
    }

    const body = doc.createElement("div");
    body.className = "gem-rc-body";

    const kicker = doc.createElement("div");
    kicker.className = "gem-rc-kicker";
    kicker.textContent = card.meta.domain || RENDER_EXTENDED_COPY.webLabel;
    body.appendChild(kicker);

    const titleEl = doc.createElement("div");
    titleEl.className = "gem-rc-title";
    titleEl.textContent = card.title;
    body.appendChild(titleEl);

    if (card.subtitle) {
      const subEl = doc.createElement("div");
      subEl.className = "gem-rc-subtitle";
      subEl.textContent = card.subtitle;
      body.appendChild(subEl);
    }
    el.appendChild(body);
    return el;
  }

  function render() {
    if (!rootEl || destroyed) return;
    clearChildren(rootEl);
    rootEl.setAttribute("data-cards-count", String(items.length));
    if (items.length === 0) {
      rootEl.hidden = true;
      return;
    }
    rootEl.hidden = false;
    for (const card of items) {
      rootEl.appendChild(buildCardElement(card));
    }
  }

  function updateCards(nextCards = []) {
    if (destroyed) return;
    items = (Array.isArray(nextCards) ? nextCards : [])
      .map(normalizeRichCardItem)
      .filter(Boolean);
    render();
  }

  function getCards() {
    return items.map((c) => ({ ...c, meta: { ...c.meta } }));
  }

  function destroy() {
    destroyed = true;
    clearChildren(rootEl);
  }

  render();

  return {
    element: rootEl,
    updateCards,
    getCards,
    destroy,
  };
}

/**
 * Deep Research interactive plan-approval card:
 * Shows the step list, source count and "Start research", "Adjust research plan" (inline edit + cancel with no request) and "Cancel research" buttons.
 */
export function createResearchPlanCard({
  plan = null,
  disabled = false,
  doc = globalThis.document ?? null,
  onApproveResearch = null,
} = {}) {
  let currentPlan = normalizeResearchPlan(plan);
  let isBusy = Boolean(disabled);
  let editing = currentPlan?.status === "editing";
  let draftText = currentPlan ? currentPlan.steps.join("\n") : "";
  let destroyed = false;
  let textareaEl = null;

  const rootEl =
    doc && typeof doc.createElement === "function" ? doc.createElement("section") : null;
  if (rootEl) {
    rootEl.className = "gem-research-card";
  }

  function render() {
    if (!rootEl || destroyed) return;
    clearChildren(rootEl);
    textareaEl = null;

    if (!currentPlan) {
      rootEl.hidden = true;
      return;
    }

    rootEl.hidden = false;
    rootEl.setAttribute("data-research-status", currentPlan.status);
    rootEl.setAttribute("data-busy", isBusy ? "true" : "false");

    const header = doc.createElement("div");
    header.className = "gem-research-hdr";

    const titleWrap = doc.createElement("div");
    titleWrap.className = "gem-research-title-wrap";
    const iconSpan = doc.createElement("span");
    iconSpan.className = "gem-research-icon";
    setSvgIcon(iconSpan, Icons.deepResearch);
    titleWrap.appendChild(iconSpan);

    const titleEl = doc.createElement("div");
    titleEl.className = "gem-research-title";
    titleEl.textContent = currentPlan.title;
    titleWrap.appendChild(titleEl);
    header.appendChild(titleWrap);

    if (currentPlan.sourcesCount > 0) {
      const sourcesPill = doc.createElement("span");
      sourcesPill.className = "gem-research-sources";
      sourcesPill.textContent = formatCopy(RENDER_EXTENDED_COPY.researchSourcesTemplate, {
        count: currentPlan.sourcesCount,
      });
      header.appendChild(sourcesPill);
    }
    rootEl.appendChild(header);

    if (editing && (currentPlan.status === "pending_approval" || currentPlan.status === "editing")) {
      const editorWrap = doc.createElement("div");
      editorWrap.className = "gem-research-editor";

      textareaEl = doc.createElement("textarea");
      textareaEl.className = "gem-research-textarea";
      textareaEl.value = draftText;
      textareaEl.setAttribute("rows", String(Math.max(3, currentPlan.steps.length + 1)));
      textareaEl.disabled = isBusy;
      textareaEl.addEventListener("input", () => {
        draftText = String(textareaEl?.value ?? "");
      });
      editorWrap.appendChild(textareaEl);

      const editorActions = doc.createElement("div");
      editorActions.className = "gem-research-actions";

      const saveBtn = doc.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "gem-research-btn is-primary";
      saveBtn.setAttribute("data-research-action", "save-edit");
      saveBtn.disabled = isBusy;
      saveBtn.textContent = UI_COPY.workspace.save;
      saveBtn.addEventListener("click", () => {
        submitEditedPlan();
      });
      editorActions.appendChild(saveBtn);

      const cancelEditBtn = doc.createElement("button");
      cancelEditBtn.type = "button";
      cancelEditBtn.className = "gem-research-btn";
      cancelEditBtn.setAttribute("data-research-action", "cancel-edit");
      cancelEditBtn.disabled = isBusy;
      cancelEditBtn.textContent = UI_COPY.confirmToast.cancel;
      cancelEditBtn.addEventListener("click", () => {
        cancelEditMode();
      });
      editorActions.appendChild(cancelEditBtn);

      editorWrap.appendChild(editorActions);
      rootEl.appendChild(editorWrap);
      return;
    }

    if (currentPlan.steps.length > 0) {
      const listEl = doc.createElement("ol");
      listEl.className = "gem-research-steps";
      for (const step of currentPlan.steps) {
        const li = doc.createElement("li");
        li.className = "gem-research-step";
        li.textContent = step;
        listEl.appendChild(li);
      }
      rootEl.appendChild(listEl);
    }

    if (currentPlan.status === "pending_approval" || currentPlan.status === "editing") {
      const actionsRow = doc.createElement("div");
      actionsRow.className = "gem-research-actions";

      const startBtn = doc.createElement("button");
      startBtn.type = "button";
      startBtn.className = "gem-research-btn is-primary";
      startBtn.setAttribute("data-research-action", "start");
      startBtn.disabled = isBusy;
      startBtn.textContent = UI_COPY.streaming.startResearch;
      startBtn.addEventListener("click", () => {
        if (isBusy) return;
        onApproveResearch?.({ action: "start" });
      });
      actionsRow.appendChild(startBtn);

      const editBtn = doc.createElement("button");
      editBtn.type = "button";
      editBtn.className = "gem-research-btn";
      editBtn.setAttribute("data-research-action", "edit");
      editBtn.disabled = isBusy;
      editBtn.textContent = UI_COPY.streaming.editResearchPlan;
      editBtn.addEventListener("click", () => {
        if (isBusy) return;
        enterEditMode();
      });
      actionsRow.appendChild(editBtn);

      const cancelBtn = doc.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "gem-research-btn is-ghost";
      cancelBtn.setAttribute("data-research-action", "cancel");
      cancelBtn.disabled = isBusy;
      cancelBtn.textContent = UI_COPY.streaming.cancelResearch;
      cancelBtn.addEventListener("click", () => {
        if (isBusy) return;
        onApproveResearch?.({ action: "cancel" });
      });
      actionsRow.appendChild(cancelBtn);

      rootEl.appendChild(actionsRow);
      return;
    }

    const statusBar = doc.createElement("div");
    statusBar.className = `gem-research-status is-${currentPlan.status}`;
    if (currentPlan.status === "running") {
      const spin = doc.createElement("span");
      spin.className = "gem-research-status-icon";
      setSvgIcon(spin, Icons.spinnerRing);
      statusBar.appendChild(spin);
      const txt = doc.createElement("span");
      txt.textContent = RENDER_EXTENDED_COPY.researchRunning;
      statusBar.appendChild(txt);
    } else if (currentPlan.status === "completed") {
      const ok = doc.createElement("span");
      ok.className = "gem-research-status-icon";
      setSvgIcon(ok, Icons.check);
      statusBar.appendChild(ok);
      const txt = doc.createElement("span");
      txt.textContent = RENDER_EXTENDED_COPY.researchCompleted;
      statusBar.appendChild(txt);
    } else {
      const txt = doc.createElement("span");
      txt.textContent = RENDER_EXTENDED_COPY.researchCancelled;
      statusBar.appendChild(txt);
    }
    rootEl.appendChild(statusBar);
  }

  function updatePlan(nextPlan) {
    if (destroyed) return;
    currentPlan = normalizeResearchPlan(nextPlan);
    if (!currentPlan || currentPlan.status === "running" || currentPlan.status === "completed" || currentPlan.status === "cancelled") {
      editing = false;
    } else if (currentPlan.status === "editing") {
      editing = true;
    }
    if (!editing && currentPlan) {
      draftText = currentPlan.steps.join("\n");
    }
    render();
  }

  function setBusy(busy) {
    if (destroyed) return;
    isBusy = Boolean(busy);
    render();
  }

  function enterEditMode() {
    if (destroyed || !currentPlan || isBusy) return false;
    editing = true;
    draftText = currentPlan.steps.join("\n");
    render();
    textareaEl?.focus?.();
    return true;
  }

  function cancelEditMode() {
    if (destroyed || !editing) return false;
    editing = false;
    draftText = currentPlan ? currentPlan.steps.join("\n") : "";
    render();
    return true;
  }

  function submitEditedPlan(editedTextOrSteps = undefined) {
    if (destroyed || !currentPlan || isBusy) return false;
    let steps;
    if (Array.isArray(editedTextOrSteps)) {
      steps = editedTextOrSteps.map((s) => String(s ?? "").trim()).filter(Boolean);
    } else {
      const rawText =
        editedTextOrSteps !== undefined
          ? String(editedTextOrSteps)
          : String(textareaEl?.value ?? draftText);
      steps = rawText
        .split(/\r?\n/)
        .map((s) => s.replace(/^\s*\d+[.)、]\s*/, "").trim())
        .filter(Boolean);
    }
    if (steps.length === 0) return false;
    editing = false;
    draftText = steps.join("\n");
    render();
    onApproveResearch?.({
      action: "edit",
      editedPlan: {
        title: currentPlan.title,
        steps,
      },
    });
    return true;
  }

  function getState() {
    return Object.freeze({
      plan: currentPlan ? { ...currentPlan, steps: [...currentPlan.steps] } : null,
      busy: isBusy,
      editing,
    });
  }

  function destroy() {
    destroyed = true;
    textareaEl = null;
    clearChildren(rootEl);
  }

  render();

  return {
    element: rootEl,
    updatePlan,
    setBusy,
    enterEditMode,
    cancelEditMode,
    submitEditedPlan,
    getState,
    destroy,
  };
}

/**
 * Safe command-execution confirmation card (1:1 replica of the official remy-confirmation-card-v2):
 * Shows the Run Command title, high-risk warning, collapsible gray command summary box, Review risks link and Don't allow / Allow buttons.
 */
export function createActionConfirmationCard({
  confirmation = null,
  disabled = false,
  doc = globalThis.document ?? null,
  onConfirmAction = null,
} = {}) {
  let current = normalizeActionConfirmation(confirmation);
  let isBusy = Boolean(disabled);
  let expanded = false;
  let destroyed = false;

  const rootEl =
    doc && typeof doc.createElement === "function" ? doc.createElement("section") : null;
  if (rootEl) {
    rootEl.className = "gem-confirm-card";
  }

  function render() {
    if (!rootEl || destroyed) return;
    clearChildren(rootEl);

    if (!current) {
      rootEl.hidden = true;
      return;
    }

    rootEl.hidden = false;
    rootEl.setAttribute("data-confirm-status", current.status);
    rootEl.setAttribute("data-busy", isBusy ? "true" : "false");

    const headingEl = doc.createElement("div");
    headingEl.className = "gem-confirm-heading";
    headingEl.textContent = current.heading;
    rootEl.appendChild(headingEl);

    if (current.warning) {
      const warningEl = doc.createElement("div");
      warningEl.className = "gem-confirm-warning";
      warningEl.textContent = current.warning;
      rootEl.appendChild(warningEl);
    }

    if (current.summary || current.command) {
      const cmdBox = doc.createElement("div");
      cmdBox.className = `gem-confirm-cmd-box${expanded ? " is-expanded" : ""}`;
      cmdBox.setAttribute("data-expanded", expanded ? "true" : "false");

      const headRow = doc.createElement("div");
      headRow.className = "gem-confirm-cmd-head";

      const summaryEl = doc.createElement("div");
      summaryEl.className = "gem-confirm-cmd-summary";
      summaryEl.textContent = current.summary || current.heading;
      headRow.appendChild(summaryEl);

      if (current.command) {
        const chevronBtn = doc.createElement("button");
        chevronBtn.type = "button";
        chevronBtn.className = "gem-confirm-cmd-chevron";
        chevronBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
        chevronBtn.setAttribute("aria-label", expanded ? "Hide command details" : "Show command details");
        setSvgIcon(chevronBtn, expanded ? Icons.chevronUp : Icons.chevronDown);
        chevronBtn.addEventListener("click", (ev) => {
          ev?.stopPropagation?.();
          expanded = !expanded;
          render();
        });
        headRow.appendChild(chevronBtn);

        cmdBox.addEventListener("click", () => {
          expanded = !expanded;
          render();
        });
      }

      cmdBox.appendChild(headRow);

      if (current.command) {
        const codeEl = doc.createElement("div");
        codeEl.className = "gem-confirm-cmd-code";
        const displayCmd =
          current.command.startsWith("`") && current.command.endsWith("`")
            ? current.command
            : `\`${current.command}\``;
        codeEl.textContent = displayCmd;
        cmdBox.appendChild(codeEl);
      }

      rootEl.appendChild(cmdBox);
    }

    if (current.footnote || current.risksUrl) {
      const footEl = doc.createElement("div");
      footEl.className = "gem-confirm-footnote";
      if (current.footnote) {
        const noteSpan = doc.createElement("span");
        noteSpan.textContent = `${current.footnote} `;
        footEl.appendChild(noteSpan);
      }
      if (current.risksUrl && isSafeHref(current.risksUrl)) {
        const linkEl = doc.createElement("a");
        linkEl.className = "gem-confirm-risks-link";
        linkEl.href = current.risksUrl;
        linkEl.setAttribute("href", current.risksUrl);
        linkEl.setAttribute("target", "_blank");
        linkEl.setAttribute("rel", "noopener noreferrer");
        linkEl.textContent = current.risksLabel || "Review risks";
        footEl.appendChild(linkEl);
      }
      rootEl.appendChild(footEl);
    }

    if (current.status === "pending" || current.status === "executing") {
      const actionsRow = doc.createElement("div");
      actionsRow.className = "gem-confirm-actions";

      const buttonsLocked = isBusy || current.status === "executing";

      const denyBtn = doc.createElement("button");
      denyBtn.type = "button";
      denyBtn.className = "gem-confirm-btn is-deny";
      denyBtn.setAttribute("data-confirm-decision", "deny");
      denyBtn.disabled = buttonsLocked;
      denyBtn.textContent = current.denyLabel;
      denyBtn.addEventListener("click", () => {
        if (buttonsLocked) return;
        onConfirmAction?.("deny");
      });
      actionsRow.appendChild(denyBtn);

      const allowBtn = doc.createElement("button");
      allowBtn.type = "button";
      allowBtn.className = "gem-confirm-btn is-allow";
      allowBtn.setAttribute("data-confirm-decision", "allow");
      allowBtn.disabled = buttonsLocked;
      allowBtn.textContent = current.allowLabel;
      allowBtn.addEventListener("click", () => {
        if (buttonsLocked) return;
        onConfirmAction?.("allow");
      });
      actionsRow.appendChild(allowBtn);

      rootEl.appendChild(actionsRow);
    } else {
      const statusEl = doc.createElement("div");
      statusEl.className = `gem-confirm-resolved is-${current.status}`;
      statusEl.textContent =
        current.status === "allowed"
          ? current.allowLabel
          : current.status === "denied"
            ? current.denyLabel
            : "Done";
      rootEl.appendChild(statusEl);
    }
  }

  function updateConfirmation(nextConfirmation) {
    if (destroyed) return;
    current = normalizeActionConfirmation(nextConfirmation);
    render();
  }

  function setBusy(busy) {
    if (destroyed) return;
    isBusy = Boolean(busy);
    render();
  }

  function destroy() {
    destroyed = true;
    clearChildren(rootEl);
  }

  render();

  return {
    element: rootEl,
    updateConfirmation,
    setBusy,
    destroy,
  };
}

/**
 * Generic interactive confirmation / extension authorization / dialog passthrough card component (1:1 with official cards such as Google Drive Connect / No thanks).
 */
export function createInteractiveCardsStrip({
  cards = [],
  disabled = false,
  doc = globalThis.document ?? null,
  win = doc?.defaultView ?? globalThis.window ?? null,
  isMobile = undefined,
  onTriggerAction = null,
} = {}) {
  let currentCards = normalizeInteractiveCardsList(cards);
  let isBusy = Boolean(disabled);
  let destroyed = false;
  const elicitStateByCardId = new Map();
  const activeImeGuards = [];

  function cleanupImeGuards() {
    while (activeImeGuards.length > 0) {
      const guard = activeImeGuards.pop();
      guard?.destroy?.();
    }
  }

  const rootEl = doc && typeof doc.createElement === "function" ? doc.createElement("div") : null;
  if (rootEl) {
    rootEl.className = "gem-interactive-cards-list";
  }

  function ensureElicitState(card) {
    const spec = card.elicitation;
    let st = elicitStateByCardId.get(card.cardId);
    if (!st || st.totalSteps !== spec.questions.length) {
      const answersByStep = new Map();
      spec.questions.forEach((q, idx) => {
        const preSel = new Set();
        (q.options || []).forEach((o) => {
          if (o.selected) preSel.add(o.index);
        });
        answersByStep.set(idx, {
          selectedIndices: preSel,
          customText: String(q.customInputValue || ""),
        });
      });
      st = {
        activeStep: Math.max(0, Math.min(spec.questions.length - 1, spec.currentStepIndex || 0)),
        totalSteps: spec.questions.length,
        answersByStep,
      };
      elicitStateByCardId.set(card.cardId, st);
    }
    return st;
  }

  function renderElicitationCard(card) {
    const spec = card.elicitation;
    const state = ensureElicitState(card);
    const totalSteps = spec.questions.length;
    const stepIdx = Math.max(0, Math.min(totalSteps - 1, state.activeStep));
    const question = spec.questions[stepIdx] || spec.questions[0];
    const stepAns = state.answersByStep.get(stepIdx) || { selectedIndices: new Set(), customText: "" };
    if (!state.answersByStep.has(stepIdx)) state.answersByStep.set(stepIdx, stepAns);

    const sec = doc.createElement("section");
    sec.className = "gem-elicit-card";
    sec.setAttribute("data-interactive-card-id", card.cardId);
    sec.setAttribute("data-interactive-kind", "elicitation");
    sec.setAttribute("data-interactive-status", card.status);
    sec.setAttribute("role", "region");
    sec.setAttribute("aria-label", question.title || card.title);

    const locked = isBusy || card.status === "executing";

    if (card.status === "executing") {
      const execHead = doc.createElement("div");
      execHead.className = "gem-elicit-resolved is-executing";
      const spinSpan = doc.createElement("span");
      spinSpan.className = "gem-btn-inline-spin";
      setSvgIcon(spinSpan, Icons.spinnerRing);
      execHead.appendChild(spinSpan);
      const txt = doc.createElement("span");
      txt.textContent = card.selectedLabel
        ? card.selectedLabel === "Dismissed"
          ? "Dismissing selection card…"
          : `Submitting selection: ${card.selectedLabel}…`
        : "Submitting selection…";
      execHead.appendChild(txt);
      sec.appendChild(execHead);
      return sec;
    }

    if (card.status === "resolved") {
      const resolvedHead = doc.createElement("div");
      resolvedHead.className = "gem-elicit-resolved";
      const iconSpan = doc.createElement("span");
      iconSpan.className = "gem-elicit-resolved-icon";
      setSvgIcon(iconSpan, Icons.check);
      resolvedHead.appendChild(iconSpan);
      const txt = doc.createElement("span");
      txt.textContent = card.selectedLabel
        ? card.selectedLabel === "Dismissed"
          ? "Selection card dismissed"
          : `Selected: ${card.selectedLabel}`
        : card.selectedSummary
          ? `Selected: ${card.selectedSummary}`
          : "Selection submitted";
      resolvedHead.appendChild(txt);
      sec.appendChild(resolvedHead);
      return sec;
    }

    // Header: Question Title + optional multi-step pager (‹ 1/3 ›) + Close (×)
    const header = doc.createElement("div");
    header.className = "gem-elicit-header";

    const titleEl = doc.createElement("div");
    titleEl.className = "gem-elicit-title";
    titleEl.textContent = question.title;
    header.appendChild(titleEl);

    const headActions = doc.createElement("div");
    headActions.className = "gem-elicit-header-actions";

    if (totalSteps > 1) {
      const pager = doc.createElement("div");
      pager.className = "gem-elicit-pager";

      const prevBtn = doc.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "gem-elicit-icon-btn";
      prevBtn.setAttribute("aria-label", "Previous question");
      prevBtn.setAttribute("data-elicit-nav", "prev");
      prevBtn.disabled = locked || stepIdx <= 0;
      setSvgIcon(prevBtn, CHEVRON_LEFT_SM_SVG);
      prevBtn.addEventListener("click", () => {
        if (prevBtn.disabled) return;
        state.activeStep = Math.max(0, stepIdx - 1);
        render();
      });
      pager.appendChild(prevBtn);

      const pageLbl = doc.createElement("span");
      pageLbl.className = "gem-elicit-page-text";
      pageLbl.textContent = `${stepIdx + 1}/${totalSteps}`;
      pager.appendChild(pageLbl);

      const nextBtn = doc.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "gem-elicit-icon-btn";
      nextBtn.setAttribute("aria-label", "Next question");
      nextBtn.setAttribute("data-elicit-nav", "next");
      nextBtn.disabled = locked || stepIdx >= totalSteps - 1;
      setSvgIcon(nextBtn, CHEVRON_RIGHT_SM_SVG);
      nextBtn.addEventListener("click", () => {
        if (nextBtn.disabled) return;
        state.activeStep = Math.min(totalSteps - 1, stepIdx + 1);
        render();
      });
      pager.appendChild(nextBtn);

      headActions.appendChild(pager);
    }

    if (card.dismissible) {
      const closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "gem-elicit-icon-btn gem-elicit-close-btn";
      closeBtn.setAttribute("aria-label", "Dismiss selection card");
      closeBtn.setAttribute("data-elicit-dismiss", "true");
      closeBtn.disabled = locked;
      setSvgIcon(closeBtn, CLOSE_X_SVG);
      closeBtn.addEventListener("click", () => {
        if (closeBtn.disabled) return;
        onTriggerAction?.({
          cardId: card.cardId,
          cardTitle: card.title,
          cardKind: "elicitation",
          actionLabel: "Dismissed",
          elicitationAction: "dismiss",
        });
      });
      headActions.appendChild(closeBtn);
    }

    header.appendChild(headActions);
    sec.appendChild(header);

    const buildAllAnswersPayload = () => {
      const answers = [];
      const summaryParts = [];
      spec.questions.forEach((q, qIdx) => {
        const ans = state.answersByStep.get(qIdx) || { selectedIndices: new Set(), customText: "" };
        const selIndices = Array.from(ans.selectedIndices).sort((a, b) => a - b);
        const selLabels = selIndices
          .map((idx) => (q.options || []).find((o) => o.index === idx)?.label || "")
          .filter(Boolean);
        const customText = String(ans.customText || "").trim();
        answers.push({
          stepIndex: qIdx,
          selectedIndices: selIndices,
          selectedLabels: selLabels,
          customText,
        });
        const joined = [...selLabels, ...(customText ? [customText] : [])].join(", ");
        if (joined) summaryParts.push(joined);
      });
      return {
        answers,
        summaryLabel: summaryParts.join(" / ").slice(0, 120) || "Submit",
      };
    };

    const submitElicitation = () => {
      if (locked) return;
      const { answers, summaryLabel } = buildAllAnswersPayload();
      const firstSelected = answers[0]?.selectedIndices?.[0];
      onTriggerAction?.({
        cardId: card.cardId,
        cardTitle: card.title,
        cardKind: "elicitation",
        actionIndex: Number.isInteger(firstSelected) ? firstSelected : -1,
        actionLabel: summaryLabel,
        elicitationAction: "submit",
        elicitationAnswers: answers,
      });
    };

    // Options list (single-select numbered badges OR multi-select checkboxes)
    if (Array.isArray(question.options) && question.options.length > 0) {
      const optsList = doc.createElement("div");
      optsList.className = `gem-elicit-options ${question.mode === "multi" ? "is-multi" : "is-single"}`;
      optsList.setAttribute("role", "listbox");
      if (question.mode === "multi") optsList.setAttribute("aria-multiselectable", "true");

      for (const opt of question.options) {
        const isSelected = stepAns.selectedIndices.has(opt.index);
        const rowBtn = doc.createElement("button");
        rowBtn.type = "button";
        rowBtn.className = `gem-elicit-option${question.mode === "multi" ? " is-multi" : " is-single"}${isSelected ? " is-selected" : ""}`;
        rowBtn.setAttribute("role", "option");
        rowBtn.setAttribute("aria-selected", isSelected ? "true" : "false");
        rowBtn.setAttribute("data-elicit-option-index", String(opt.index));
        rowBtn.disabled = locked;

        if (question.mode === "multi") {
          const cb = doc.createElement("span");
          cb.className = `gem-elicit-checkbox${isSelected ? " is-checked" : ""}`;
          cb.setAttribute("aria-hidden", "true");
          if (isSelected) setSvgIcon(cb, Icons.check);
          rowBtn.appendChild(cb);
        } else {
          const numBadge = doc.createElement("span");
          numBadge.className = "gem-elicit-num";
          numBadge.setAttribute("aria-hidden", "true");
          numBadge.textContent = opt.prefix || String(opt.index + 1);
          rowBtn.appendChild(numBadge);
        }

        const optText = doc.createElement("span");
        optText.className = "gem-elicit-opt-text";
        optText.textContent = opt.label;
        rowBtn.appendChild(optText);

        rowBtn.addEventListener("click", () => {
          if (locked) return;
          if (question.mode === "multi") {
            if (stepAns.selectedIndices.has(opt.index)) {
              stepAns.selectedIndices.delete(opt.index);
            } else {
              stepAns.selectedIndices.add(opt.index);
            }
            render();
          } else {
            if (stepAns.selectedIndices.has(opt.index) && stepAns.selectedIndices.size === 1) {
              stepAns.selectedIndices.clear();
            } else {
              stepAns.selectedIndices.clear();
              stepAns.selectedIndices.add(opt.index);
              stepAns.customText = "";
            }
            // On multi-step single-select, selecting an option smoothly advances to next step
            if (totalSteps > 1 && stepIdx < totalSteps - 1 && stepAns.selectedIndices.size > 0) {
              state.activeStep = stepIdx + 1;
            }
            render();
          }
        });

        optsList.appendChild(rowBtn);
      }
      sec.appendChild(optsList);
    }

    // Footer: pencil icon + inline custom textarea + Next/Skip/Submit pill button
    const footer = doc.createElement("div");
    footer.className = "gem-elicit-footer";

    const isLastStep = stepIdx >= totalSteps - 1;
    const stepHasAnswer = stepAns.selectedIndices.size > 0 || String(stepAns.customText || "").trim().length > 0;
    const anyStepHasAnswer = spec.questions.some((_, qIdx) => {
      const a = state.answersByStep.get(qIdx);
      return Boolean(a && (a.selectedIndices.size > 0 || String(a.customText || "").trim().length > 0));
    });

    if (question.allowCustomInput) {
      const inputWrap = doc.createElement("div");
      inputWrap.className = "gem-elicit-input-wrap";

      const editIcon = doc.createElement("span");
      editIcon.className = "gem-elicit-edit-icon";
      setSvgIcon(editIcon, EDIT_PENCIL_SVG);
      inputWrap.appendChild(editIcon);

      const mobileEnv = isMobileTouchInputEnv({ win, override: isMobile });
      const ta = doc.createElement("textarea");
      ta.className = "gem-elicit-input";
      ta.rows = 1;
      ta.placeholder = question.customInputPlaceholder || "Add something else";
      ta.value = stepAns.customText || "";
      ta.disabled = locked;
      ta.enterKeyHint = mobileEnv ? "enter" : "send";
      ta.setAttribute("enterkeyhint", mobileEnv ? "enter" : "send");
      ta.setAttribute("aria-label", ta.placeholder);
      ta.setAttribute("data-elicit-custom-input", "true");
      const taImeGuard = createImeEnterGuard(ta);
      activeImeGuards.push(taImeGuard);

      const updateSubmitVisual = () => {
        const curHas = stepAns.selectedIndices.size > 0 || String(stepAns.customText || "").trim().length > 0;
        const anyHas = spec.questions.some((_, qIdx) => {
          const a = state.answersByStep.get(qIdx);
          return Boolean(a && (a.selectedIndices.size > 0 || String(a.customText || "").trim().length > 0));
        });
        if (!isLastStep) {
          submitBtn.textContent = curHas ? "Next" : "Skip";
          submitBtn.classList.toggle("is-active", curHas);
        } else {
          submitBtn.classList.toggle("is-active", anyHas);
        }
      };

      ta.addEventListener("input", () => {
        stepAns.customText = String(ta.value ?? "");
        if (question.mode === "single" && stepAns.customText.trim()) {
          // Typing custom text clears single-select radio highlight
          if (stepAns.selectedIndices.size > 0) {
            stepAns.selectedIndices.clear();
            sec.querySelectorAll(".gem-elicit-option.is-selected").forEach((el) => {
              el.classList.remove("is-selected");
              el.setAttribute("aria-selected", "false");
            });
          }
        }
        updateSubmitVisual();
      });
      ta.addEventListener("keydown", (ev) => {
        const mobileNow = isMobileTouchInputEnv({ win, override: isMobile });
        if (!shouldSubmitOnEnterKeydown(ev, { mobile: mobileNow, imeGuard: taImeGuard })) return;
        ev.preventDefault?.();
        if (locked) return;
        if (!isLastStep) {
          state.activeStep = Math.min(totalSteps - 1, stepIdx + 1);
          render();
        } else if (String(ta.value || "").trim() || anyStepHasAnswer) {
          submitElicitation();
        }
      });

      inputWrap.appendChild(ta);
      footer.appendChild(inputWrap);
    }

    const submitBtn = doc.createElement("button");
    submitBtn.type = "button";
    submitBtn.className = `gem-elicit-submit-btn${(isLastStep ? anyStepHasAnswer : stepHasAnswer) ? " is-active" : ""}`;
    submitBtn.setAttribute("data-elicit-submit", isLastStep ? "submit" : "next");
    submitBtn.disabled = locked;
    if (card.status === "executing") {
      submitBtn.innerHTML = `<span class="gem-btn-inline-spin">${Icons.spinnerRing}</span><span>Submitting…</span>`;
    } else if (!isLastStep) {
      submitBtn.textContent = stepHasAnswer ? "Next" : "Skip";
    } else {
      const rawSubmit = String(card.submitLabel || "").trim();
      submitBtn.textContent =
        !rawSubmit || /^(submit|skip|next|add option|跳过|下一步|添加选项)$/i.test(rawSubmit)
          ? "Submit"
          : rawSubmit;
    }
    submitBtn.addEventListener("click", () => {
      if (submitBtn.disabled) return;
      if (!isLastStep) {
        state.activeStep = Math.min(totalSteps - 1, stepIdx + 1);
        render();
        return;
      }
      const { answers } = buildAllAnswersPayload();
      const hasAny = answers.some((a) => a.selectedIndices.length > 0 || Boolean(a.customText));
      if (!hasAny) return;
      submitElicitation();
    });
    footer.appendChild(submitBtn);
    sec.appendChild(footer);

    return sec;
  }

  function renderScheduledTaskChip(card) {
    const chip = doc.createElement("div");
    chip.className = "gem-scheduled-task-chip";
    chip.setAttribute("data-interactive-card-id", card.cardId);
    chip.setAttribute("data-interactive-kind", "scheduled_task");
    chip.setAttribute("data-interactive-status", "resolved");
    if (card.scheduledTaskId) {
      chip.setAttribute("data-scheduled-task-id", String(card.scheduledTaskId));
    }

    const left = doc.createElement("div");
    left.className = "gem-scheduled-task-left";
    const ico = doc.createElement("span");
    ico.className = "gem-scheduled-task-icon";
    setSvgIcon(ico, SCHEDULE_CLOCK_SVG);
    left.appendChild(ico);

    const title = doc.createElement("span");
    title.className = "gem-scheduled-task-title";
    title.textContent = card.title;
    left.appendChild(title);
    chip.appendChild(left);

    if (card.body) {
      const badge = doc.createElement("span");
      badge.className = "gem-scheduled-task-freq";
      badge.textContent = card.body;
      chip.appendChild(badge);
    }
    return chip;
  }

  function renderFollowUpCard(card) {
    const PROMPT_SUGGESTION_ARROW_SVG =
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M19 15l-6 6-1.42-1.42L15.17 16H4V4h2v10h9.17l-3.59-3.58L13 9l6 6z"/></svg>';
    const sec = doc.createElement("section");
    sec.className = "gem-followup-card";
    sec.setAttribute("data-interactive-card-id", card.cardId);
    sec.setAttribute("data-interactive-kind", "follow_up");
    sec.setAttribute("data-interactive-status", card.status);

    if (card.title) {
      const titleEl = doc.createElement("div");
      titleEl.className = "gem-followup-title";
      titleEl.textContent = card.title;
      sec.appendChild(titleEl);
    }

    if (card.status === "pending" || card.status === "executing") {
      const row = doc.createElement("div");
      row.className = "gem-followup-actions";
      const locked = isBusy || card.status === "executing";
      for (const act of card.actions) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "gem-followup-btn";
        btn.setAttribute("data-interactive-action-index", String(act.index));
        btn.setAttribute("data-interactive-action-label", act.label);
        btn.disabled = locked || Boolean(act.disabled);

        const lbl = doc.createElement("span");
        lbl.className = "gem-followup-btn-label";
        lbl.textContent = act.label;
        btn.appendChild(lbl);

        const ico = doc.createElement("span");
        ico.className = "gem-followup-btn-icon";
        if (card.status === "executing" && card.selectedLabel === act.label) {
          ico.innerHTML = `<span class="gem-btn-inline-spin">${Icons.spinnerRing}</span>`;
        } else {
          setSvgIcon(ico, PROMPT_SUGGESTION_ARROW_SVG);
        }
        btn.appendChild(ico);

        btn.addEventListener("click", () => {
          if (btn.disabled) return;
          onTriggerAction?.({
            cardId: card.cardId,
            cardTitle: card.title,
            cardKind: "follow_up",
            actionIndex: act.index,
            actionLabel: act.label,
            inputValues: null,
          });
        });
        row.appendChild(btn);
      }
      sec.appendChild(row);
    } else {
      const resolvedEl = doc.createElement("div");
      resolvedEl.className = "gem-confirm-resolved is-resolved";
      resolvedEl.textContent = card.selectedLabel ? `Selected: ${card.selectedLabel}` : "Continued";
      sec.appendChild(resolvedEl);
    }
    return sec;
  }

  function render() {
    if (!rootEl || destroyed) return;
    cleanupImeGuards();
    clearChildren(rootEl);
    if (!currentCards.length) {
      rootEl.hidden = true;
      return;
    }
    rootEl.hidden = false;

    for (const card of currentCards) {
      if (card.kind === "elicitation" && card.elicitation) {
        rootEl.appendChild(renderElicitationCard(card));
        continue;
      }
      if (card.kind === "scheduled_task") {
        rootEl.appendChild(renderScheduledTaskChip(card));
        continue;
      }
      if (card.kind === "follow_up") {
        rootEl.appendChild(renderFollowUpCard(card));
        continue;
      }

      const sec = doc.createElement("section");
      sec.className = "gem-interactive-card";
      sec.setAttribute("data-interactive-card-id", card.cardId);
      sec.setAttribute("data-interactive-kind", card.kind);
      sec.setAttribute("data-interactive-status", card.status);

      const header = doc.createElement("div");
      header.className = "gem-interactive-card-head";
      if (card.iconUrl) {
        const iconImg = doc.createElement("img");
        iconImg.className = "gem-interactive-card-icon";
        iconImg.src = card.iconUrl;
        iconImg.alt = "";
        iconImg.loading = "lazy";
        iconImg.referrerPolicy = "no-referrer";
        header.appendChild(iconImg);
      }
      const titleEl = doc.createElement("div");
      titleEl.className = "gem-interactive-card-title";
      titleEl.textContent = card.title;
      header.appendChild(titleEl);
      sec.appendChild(header);

      if (card.body || card.links.length > 0) {
        const bodyEl = doc.createElement("div");
        bodyEl.className = "gem-interactive-card-body";
        if (card.body) {
          const textNode = doc.createElement("span");
          textNode.textContent = card.body;
          bodyEl.appendChild(textNode);
        }
        for (const lnk of card.links) {
          const a = doc.createElement("a");
          a.className = "gem-interactive-card-link";
          a.href = lnk.url;
          a.setAttribute("href", lnk.url);
          a.setAttribute("target", "_blank");
          a.setAttribute("rel", "noopener noreferrer");
          a.textContent = lnk.label;
          bodyEl.appendChild(doc.createTextNode(" "));
          bodyEl.appendChild(a);
        }
        sec.appendChild(bodyEl);
      }

      if (card.codeBlock) {
        const codeEl = doc.createElement("pre");
        codeEl.className = "gem-interactive-card-code";
        codeEl.textContent = card.codeBlock;
        sec.appendChild(codeEl);
      }

      const inputEls = [];
      if (card.inputs.length > 0) {
        const inputsWrap = doc.createElement("div");
        inputsWrap.className = "gem-interactive-card-inputs";
        for (const inp of card.inputs) {
          const row = doc.createElement("label");
          row.className = "gem-interactive-card-input-row";
          if (inp.type === "checkbox" || inp.type === "radio") {
            const box = doc.createElement("input");
            box.type = inp.type;
            box.checked = Boolean(inp.checked);
            if (inp.name) box.name = `${card.cardId}_${inp.name}`;
            box.disabled = isBusy || card.status !== "pending";
            row.appendChild(box);
            const span = doc.createElement("span");
            span.textContent = inp.label || inp.name || "Option";
            row.appendChild(span);
            inputEls.push({ meta: inp, el: box });
          } else {
            if (inp.label) {
              const span = doc.createElement("span");
              span.className = "gem-interactive-card-input-label";
              span.textContent = inp.label;
              row.appendChild(span);
            }
            const field = doc.createElement(inp.type === "textarea" ? "textarea" : "input");
            if (inp.type !== "textarea") field.type = inp.type === "number" ? "number" : "text";
            field.className = "gem-interactive-card-input";
            field.value = inp.value || "";
            if (inp.placeholder) field.placeholder = inp.placeholder;
            field.disabled = isBusy || card.status !== "pending";
            row.appendChild(field);
            inputEls.push({ meta: inp, el: field });
          }
          inputsWrap.appendChild(row);
        }
        sec.appendChild(inputsWrap);
      }

      if (card.status === "pending" || card.status === "executing") {
        const actionsRow = doc.createElement("div");
        actionsRow.className = "gem-interactive-card-actions";
        const locked = isBusy || card.status === "executing";
        for (const act of card.actions) {
          const btn = doc.createElement("button");
          btn.type = "button";
          btn.className = `gem-interactive-card-btn ${act.variant === "primary" ? "is-primary" : "is-secondary"}`;
          btn.setAttribute("data-interactive-action-index", String(act.index));
          btn.setAttribute("data-interactive-action-label", act.label);
          btn.disabled = locked || Boolean(act.disabled);
          if (card.status === "executing" && card.selectedLabel && card.selectedLabel === act.label) {
            const spinEl = doc.createElement("span");
            spinEl.className = "gem-btn-inline-spin";
            spinEl.innerHTML = Icons.spinnerRing;
            const labelEl = doc.createElement("span");
            labelEl.textContent = String(act.label || "");
            btn.appendChild(spinEl);
            btn.appendChild(labelEl);
          } else {
            btn.textContent = act.label;
          }
          btn.addEventListener("click", () => {
            if (btn.disabled) return;
            const inputValues = {};
            for (const item of inputEls) {
              const v =
                item.meta.type === "checkbox" || item.meta.type === "radio"
                  ? Boolean(item.el.checked)
                  : String(item.el.value ?? "");
              inputValues[String(item.meta.index)] = v;
              if (item.meta.name) inputValues[item.meta.name] = v;
            }
            onTriggerAction?.({
              cardId: card.cardId,
              cardTitle: card.title,
              cardKind: card.kind,
              actionIndex: act.index,
              actionLabel: act.label,
              inputValues: inputEls.length > 0 ? inputValues : null,
            });
          });
          actionsRow.appendChild(btn);
        }
        sec.appendChild(actionsRow);
      } else {
        const resolvedEl = doc.createElement("div");
        resolvedEl.className = "gem-confirm-resolved is-resolved";
        resolvedEl.textContent = card.selectedLabel ? `Selected: ${card.selectedLabel}` : "Done";
        sec.appendChild(resolvedEl);
      }

      rootEl.appendChild(sec);
    }
  }

  function updateCards(nextCards) {
    if (destroyed) return;
    currentCards = normalizeInteractiveCardsList(nextCards);
    render();
  }

  function setBusy(busy) {
    if (destroyed) return;
    isBusy = Boolean(busy);
    render();
  }

  function destroy() {
    destroyed = true;
    cleanupImeGuards();
    elicitStateByCardId.clear();
    clearChildren(rootEl);
  }

  render();

  return {
    element: rootEl,
    updateCards,
    setBusy,
    destroy,
  };
}
