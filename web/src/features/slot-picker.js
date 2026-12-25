import { Icons } from "../icons.js";
import { accountTierLabel } from "../core/model-tier.js";

export function slotStatusMeta(slot) {
  if (!slot || slot.enabled === false || slot.status === "disabled") {
    return { status: "disabled", label: "Unavailable", selectable: false };
  }
  const st = String(slot.status || "ready").trim().toLowerCase();
  if (st === "offline") {
    return { status: "offline", label: "Node offline", selectable: false };
  }
  if (st === "signin") {
    return { status: "signin", label: "Google sign-in needed", selectable: true };
  }
  return { status: "ready", label: "Ready", selectable: true };
}

/**
 * Preselection order (Decision 4):
 * 1) Most recently used selectable slot (highest lastUsedAt > 0)
 * 2) Default selectable slot (isDefault)
 * 3) First selectable slot
 */
export function pickPreselectedSlotTarget(slots = []) {
  const list = Array.isArray(slots) ? slots : [];
  const selectable = list.filter((s) => slotStatusMeta(s).selectable);
  if (selectable.length === 0) return "";

  let bestLastUsed = null;
  for (const s of selectable) {
    const ts = Number(s.lastUsedAt || 0);
    if (ts > 0 && (!bestLastUsed || ts > Number(bestLastUsed.lastUsedAt || 0))) {
      bestLastUsed = s;
    }
  }
  if (bestLastUsed) return String(bestLastUsed.target || "");

  const def = selectable.find((s) => Boolean(s.isDefault));
  if (def) return String(def.target || "");

  return String(selectable[0].target || "");
}

function formatResetClock(isoStr) {
  if (!isoStr) return "";
  const ts = Date.parse(isoStr);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatAgeShort(fetchedAtIso, nowMs = Date.now()) {
  if (!fetchedAtIso) return "";
  const ts = Date.parse(fetchedAtIso);
  if (!Number.isFinite(ts)) return "";
  const diffMin = Math.floor(Math.max(0, nowMs - ts) / 60_000);
  if (diffMin < 5) return "";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

export function formatSlotQuotaSummary(quota, status = "", nowMs = Date.now()) {
  const effectiveStatus = String(status || quota?.status || "").toLowerCase();
  if (quota?.supported === false || effectiveStatus === "unsupported") {
    return { text: "Usage not tracked", exhausted: false, stale: false, unsupported: true, pending: false };
  }
  if (quota?.fiveHour) {
    const five = quota.fiveHour;
    const weekly = quota.weekly;
    const fiveExhausted = Boolean(five.exhausted || Number(five.leftPct) <= 0);
    const weeklyExhausted = Boolean(weekly && (weekly.exhausted || Number(weekly.leftPct) <= 0));
    const exhausted = fiveExhausted || weeklyExhausted;
    const age = quota.stale || formatAgeShort(quota.fetchedAt, nowMs) ? formatAgeShort(quota.fetchedAt, nowMs) : "";
    let text = "";
    if (exhausted) {
      const resetAt = weeklyExhausted ? weekly?.resetAt : five?.resetAt || quota.blockedUntil;
      const clock = formatResetClock(resetAt);
      const fiveLabel = fiveExhausted && clock ? `5h 0% (resets ${clock})` : `5h ${five.leftPct}%`;
      const wkLabel = weekly
        ? weeklyExhausted && !fiveExhausted && clock
          ? `Wk 0% (resets ${clock})`
          : `Wk ${weekly.leftPct}%`
        : "Wk —";
      text = `${fiveLabel} · ${wkLabel}`;
    } else {
      text = `5h ${five.leftPct}% · Wk ${weekly?.leftPct ?? "—"}%`;
    }
    if (age) text += ` · ${age}`;
    return { text, exhausted, stale: Boolean(age), unsupported: false, pending: false };
  }
  if (effectiveStatus === "pending") {
    return { text: "Checking usage…", exhausted: false, stale: false, unsupported: false, pending: true };
  }
  return { text: "", exhausted: false, stale: false, unsupported: false, pending: false };
}

export function createSlotPicker({
  doc = globalThis.document,
  slots = [],
  selectedTarget = "",
  onSelect = null,
  onConfirm = null,
  search = "auto",
  ariaLabel = "Choose a workspace",
} = {}) {
  if (!doc || typeof doc.createElement !== "function") {
    throw new TypeError("createSlotPicker requires a document");
  }

  let currentSlots = Array.isArray(slots) ? slots.map((s) => ({ ...s })) : [];
  let query = "";
  let busy = false;
  let selected = "";
  let cards = [];

  const root = doc.createElement("div");
  root.className = "gem-slot-picker";

  const searchWrap = doc.createElement("div");
  searchWrap.className = "field gem-slot-search-field";
  const searchIcon = doc.createElement("span");
  searchIcon.className = "gem-slot-search-icon";
  searchIcon.setAttribute("aria-hidden", "true");
  searchIcon.innerHTML = Icons.search || "";
  const searchInput = doc.createElement("input");
  searchInput.type = "search";
  searchInput.className = "gem-slot-search-input";
  searchInput.placeholder = "Search workspaces";
  searchInput.setAttribute("aria-label", "Search workspaces");
  searchInput.autocomplete = "off";
  searchWrap.appendChild(searchIcon);
  searchWrap.appendChild(searchInput);
  root.appendChild(searchWrap);

  const listEl = doc.createElement("div");
  listEl.className = "gem-slot-list";
  listEl.setAttribute("role", "radiogroup");
  listEl.setAttribute("aria-label", ariaLabel);
  listEl.setAttribute("aria-busy", "false");
  root.appendChild(listEl);

  const emptyEl = doc.createElement("div");
  emptyEl.className = "gem-slot-empty";
  emptyEl.textContent = "No matching workspaces";
  emptyEl.hidden = true;
  root.appendChild(emptyEl);

  function shouldShowSearch() {
    if (typeof search === "boolean") return search;
    return currentSlots.length >= 7;
  }

  function findLastUsedWinnerTarget(list) {
    let best = null;
    for (const s of list) {
      const ts = Number(s.lastUsedAt || 0);
      if (ts > 0 && (!best || ts > Number(best.lastUsedAt || 0))) {
        best = s;
      }
    }
    return best ? String(best.target || "") : "";
  }

  function resolveInitialSelection(explicitTarget) {
    const cleanExplicit = String(explicitTarget || "").trim();
    if (cleanExplicit) {
      const match = currentSlots.find((s) => String(s.target || "") === cleanExplicit);
      if (match && slotStatusMeta(match).selectable) {
        return cleanExplicit;
      }
    }
    return pickPreselectedSlotTarget(currentSlots);
  }

  function updateScrollableState() {
    try {
      const sh = Number(listEl.scrollHeight || 0);
      const ch = Number(listEl.clientHeight || 0);
      listEl.classList.toggle("is-scrollable", sh > ch + 2);
    } catch {}
  }

  function getEnabledCards() {
    return cards.filter((c) => !c.disabledFlag);
  }

  function syncCardStates() {
    const enabledCards = getEnabledCards();
    const hasSelectedEnabled = enabledCards.some((c) => c.target === selected);
    const focusTarget = hasSelectedEnabled ? selected : (enabledCards[0]?.target || "");

    for (const item of cards) {
      const isSelected = !item.disabledFlag && item.target === selected;
      const isTabStop = !item.disabledFlag && item.target === focusTarget;
      item.el.classList.toggle("is-selected", isSelected);
      item.el.setAttribute("aria-checked", isSelected ? "true" : "false");
      item.el.tabIndex = isTabStop ? 0 : -1;
    }
  }

  function selectTarget(target, { notify = true, focus = false } = {}) {
    if (busy) return false;
    const match = cards.find((c) => c.target === target && !c.disabledFlag);
    if (!match) return false;
    const changed = selected !== target;
    selected = target;
    syncCardStates();
    if (focus) {
      match.el.focus?.();
    }
    if (notify && (changed || true)) {
      onSelect?.(selected, match.slot);
    }
    return true;
  }

  function confirmCurrent() {
    if (busy || !selected) return false;
    const slot = currentSlots.find((s) => String(s.target || "") === selected);
    if (!slot || !slotStatusMeta(slot).selectable) return false;
    onConfirm?.(selected, slot);
    return true;
  }

  function moveSelectionBy(delta) {
    if (busy) return;
    const enabledCards = getEnabledCards();
    if (enabledCards.length === 0) return;
    const curIdx = enabledCards.findIndex((c) => c.target === selected);
    let nextIdx;
    if (delta === "home") {
      nextIdx = 0;
    } else if (delta === "end") {
      nextIdx = enabledCards.length - 1;
    } else if (curIdx === -1) {
      nextIdx = delta > 0 ? 0 : enabledCards.length - 1;
    } else {
      nextIdx = (curIdx + delta + enabledCards.length) % enabledCards.length;
    }
    const next = enabledCards[nextIdx];
    if (next) {
      selectTarget(next.target, { notify: true, focus: true });
    }
  }

  function renderCards() {
    searchWrap.hidden = !shouldShowSearch();
    listEl.innerHTML = "";
    cards = [];

    const q = query.trim().toLowerCase();
    const filtered = q
      ? currentSlots.filter((s) => {
          const name = String(s.name || "").toLowerCase();
          const nodeName = String(s.nodeName || (s.isRemote ? "remote" : "local")).toLowerCase();
          const desc = String(s.description || "").toLowerCase();
          return name.includes(q) || nodeName.includes(q) || desc.includes(q);
        })
      : currentSlots;

    const lastUsedWinner = findLastUsedWinnerTarget(currentSlots);

    if (filtered.length === 0) {
      emptyEl.hidden = false;
      listEl.classList.remove("is-scrollable");
      return;
    }
    emptyEl.hidden = true;

    for (const slot of filtered) {
      const target = String(slot.target || "");
      const meta = slotStatusMeta(slot);
      const disabledFlag = !meta.selectable;

      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = disabledFlag ? "gem-slot-card is-disabled" : "gem-slot-card";
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", "false");
      btn.setAttribute("data-slot-target", target);
      btn.setAttribute("data-slot-status", meta.status);
      if (disabledFlag) {
        btn.setAttribute("aria-disabled", "true");
      }
      btn.tabIndex = -1;

      const tile = doc.createElement("span");
      tile.className = "gem-slot-tile";
      tile.setAttribute("aria-hidden", "true");
      const tileIcon = doc.createElement("span");
      tileIcon.className = "gem-slot-tile-icon";
      tileIcon.innerHTML = slot.isRemote ? (Icons.hubNodes || Icons.sparkleOutline || "") : (Icons.sparkleOutline || "");
      const dot = doc.createElement("span");
      dot.className = `gem-slot-status-dot is-${meta.status}`;
      dot.setAttribute("data-slot-status", meta.status);
      tile.appendChild(tileIcon);
      tile.appendChild(dot);

      const body = doc.createElement("span");
      body.className = "gem-slot-body";

      const topRow = doc.createElement("span");
      topRow.className = "gem-slot-top";

      const title = doc.createElement("span");
      title.className = "gem-slot-title";
      title.textContent = String(slot.name || target);
      topRow.appendChild(title);

      const trailing = doc.createElement("span");
      trailing.className = "gem-slot-trailing";

      // Only one meta chip at a time; LAST USED wins over DEFAULT.
      const isLastUsed = Boolean(lastUsedWinner && target === lastUsedWinner);
      if (isLastUsed) {
        const chip = doc.createElement("span");
        chip.className = "gem-slot-meta-chip";
        chip.setAttribute("data-meta-chip", "last-used");
        chip.textContent = "LAST USED";
        trailing.appendChild(chip);
      } else if (slot.isDefault) {
        const chip = doc.createElement("span");
        chip.className = "gem-slot-meta-chip";
        chip.setAttribute("data-meta-chip", "default");
        chip.textContent = "DEFAULT";
        trailing.appendChild(chip);
      }

      const tierText = accountTierLabel(slot.tier || "");
      let tierBadge = null;
      if (tierText) {
        tierBadge = doc.createElement("span");
        tierBadge.className = "gem-ws-popover-tier-badge";
        tierBadge.setAttribute("data-account-tier", tierText.toLowerCase());
        tierBadge.textContent = tierText;
        trailing.appendChild(tierBadge);
      }

      if ((trailing.children?.length || trailing.childNodes?.length || 0) > 0) {
        topRow.appendChild(trailing);
      }

      const sub = doc.createElement("span");
      sub.className = "gem-slot-sub";
      const loc = slot.isRemote ? (String(slot.nodeName || "").trim() || "Remote") : "";
      const qSummary = formatSlotQuotaSummary(slot.quota, slot.quotaStatus || "");
      sub.textContent = (loc ? `${loc} · ` : "") + meta.label + (qSummary.text ? ` · ${qSummary.text}` : "");
      if (qSummary.exhausted) sub.classList.add("is-quota-exhausted");
      if (qSummary.stale) sub.classList.add("is-quota-stale");

      body.appendChild(topRow);
      body.appendChild(sub);

      const radio = doc.createElement("span");
      radio.className = "gem-slot-radio";
      radio.setAttribute("aria-hidden", "true");
      const check = doc.createElement("span");
      check.className = "gem-slot-radio-check";
      check.innerHTML = Icons.check || "";
      radio.appendChild(check);

      btn.appendChild(tile);
      btn.appendChild(body);
      btn.appendChild(radio);

      btn.addEventListener("click", () => {
        if (busy || disabledFlag) return;
        selectTarget(target, { notify: true, focus: true });
      });

      btn.addEventListener("dblclick", () => {
        if (busy || disabledFlag) return;
        selectTarget(target, { notify: true, focus: true });
        confirmCurrent();
      });

      listEl.appendChild(btn);
      cards.push({
        el: btn,
        subEl: sub,
        topRowEl: topRow,
        trailingEl: trailing,
        tierBadgeEl: tierBadge,
        slot,
        target,
        disabledFlag,
        metaLabel: meta.label,
        locPrefix: loc ? `${loc} · ` : "",
      });
    }

    syncCardStates();
    updateScrollableState();
  }

  listEl.addEventListener("keydown", (ev) => {
    if (busy) {
      ev.preventDefault?.();
      return;
    }
    const key = ev?.key;
    if (key === "ArrowDown" || key === "ArrowRight") {
      ev.preventDefault?.();
      moveSelectionBy(1);
    } else if (key === "ArrowUp" || key === "ArrowLeft") {
      ev.preventDefault?.();
      moveSelectionBy(-1);
    } else if (key === "Home") {
      ev.preventDefault?.();
      moveSelectionBy("home");
    } else if (key === "End") {
      ev.preventDefault?.();
      moveSelectionBy("end");
    } else if (key === " ") {
      ev.preventDefault?.();
      const activeTarget = ev?.target?.getAttribute?.("data-slot-target");
      if (activeTarget) {
        selectTarget(activeTarget, { notify: true, focus: true });
      }
    } else if (key === "Enter") {
      ev.preventDefault?.();
      const activeTarget = ev?.target?.getAttribute?.("data-slot-target");
      if (activeTarget) {
        selectTarget(activeTarget, { notify: true, focus: false });
      }
      confirmCurrent();
    }
  });

  searchInput.addEventListener("input", () => {
    query = String(searchInput.value || "");
    renderCards();
  });

  searchInput.addEventListener("keydown", (ev) => {
    if (busy) return;
    const key = ev?.key;
    if (key === "ArrowDown") {
      ev.preventDefault?.();
      moveSelectionBy(1);
    } else if (key === "ArrowUp") {
      ev.preventDefault?.();
      moveSelectionBy(-1);
    } else if (key === "Enter") {
      ev.preventDefault?.();
      confirmCurrent();
    }
  });

  selected = resolveInitialSelection(selectedTarget);
  renderCards();

  function focusSelected() {
    const targetCard = cards.find((c) => !c.disabledFlag && c.target === selected) || getEnabledCards()[0];
    targetCard?.el?.focus?.();
  }

  function setBusy(nextBusy) {
    busy = Boolean(nextBusy);
    root.classList.toggle("is-busy", busy);
    listEl.setAttribute("aria-busy", busy ? "true" : "false");
    searchInput.disabled = busy;
  }

  function setSlots(nextSlots, { selectedTarget: nextSelected, silent = false } = {}) {
    const normalizedNext = Array.isArray(nextSlots) ? nextSlots.map((s) => ({ ...s })) : [];
    const hadFocus = Boolean(
      doc?.activeElement &&
      cards.some((c) => c.el === doc.activeElement)
    );
    currentSlots = normalizedNext;
    selected = resolveInitialSelection(nextSelected !== undefined ? nextSelected : selected);
    renderCards();
    if (hadFocus) {
      focusSelected();
    }
    if (!silent) {
      onSelect?.(selected, currentSlots.find((s) => String(s.target || "") === selected) || null);
    }
  }

  function syncSlotsIfOrderOrTierChanged(nextSlots) {
    const list = Array.isArray(nextSlots) ? nextSlots : [];
    if (!list.length) return false;
    const sameOrderAndTiers =
      list.length === currentSlots.length &&
      list.every((s, idx) => {
        const cur = currentSlots[idx];
        return (
          cur &&
          String(cur.target || "") === String(s?.target || "") &&
          String(cur.tier || "") === String(s?.tier || "") &&
          String(cur.status || "") === String(s?.status || "")
        );
      });
    if (sameOrderAndTiers) return false;
    setSlots(list, { selectedTarget: selected, silent: true });
    return true;
  }

  function updateSlotQuota(target, quota, status = "", tier = undefined) {
    const cleanTarget = String(target || "").trim();
    if (!cleanTarget) return;
    const slotObj = currentSlots.find((s) => String(s.target || "") === cleanTarget);
    if (slotObj) {
      if (quota !== undefined && quota !== null) slotObj.quota = quota;
      if (status) slotObj.quotaStatus = status;
      if (tier !== undefined) slotObj.tier = String(tier || "");
    }
    const card = cards.find((c) => c.target === cleanTarget);
    if (!card?.subEl) return;
    const effectiveQuota = quota !== undefined && quota !== null ? quota : card.slot?.quota;
    const effectiveStatus = status || card.slot?.quotaStatus || "";
    const qSummary = formatSlotQuotaSummary(effectiveQuota, effectiveStatus);
    card.subEl.textContent =
      (card.locPrefix || "") + (card.metaLabel || "") + (qSummary.text ? ` · ${qSummary.text}` : "");
    card.subEl.classList.toggle("is-quota-exhausted", Boolean(qSummary.exhausted));
    card.subEl.classList.toggle("is-quota-stale", Boolean(qSummary.stale));
    if (tier !== undefined) {
      const nextTierText = accountTierLabel(tier || "");
      if (nextTierText) {
        if (!card.tierBadgeEl) {
          const badge = doc.createElement("span");
          badge.className = "gem-ws-popover-tier-badge";
          card.trailingEl?.appendChild?.(badge);
          if (card.trailingEl && card.topRowEl && card.trailingEl.parent !== card.topRowEl && !card.trailingEl.parentNode) {
            card.topRowEl.appendChild(card.trailingEl);
          }
          card.tierBadgeEl = badge;
        }
        card.tierBadgeEl.setAttribute("data-account-tier", nextTierText.toLowerCase());
        card.tierBadgeEl.textContent = nextTierText;
      } else if (card.tierBadgeEl) {
        card.tierBadgeEl.remove?.();
        card.tierBadgeEl = null;
      }
    }
    if (card.slot) {
      if (quota !== undefined && quota !== null) card.slot.quota = quota;
      if (status) card.slot.quotaStatus = status;
      if (tier !== undefined) card.slot.tier = String(tier || "");
    }
  }

  function setQuotaChecking(checking) {
    if (!checking) return;
    for (const card of cards) {
      if (card.disabledFlag || card.slot?.isRemote) continue;
      if (!card.slot?.quota?.fiveHour && card.slot?.quota?.supported !== false) {
        updateSlotQuota(card.target, card.slot?.quota, "pending");
      }
    }
  }

  function getSelectedTarget() {
    return selected;
  }

  function getSelectedSlot() {
    return currentSlots.find((s) => String(s.target || "") === selected) || null;
  }

  function destroy() {
    cards = [];
    root.remove?.();
  }

  return {
    element: root,
    listElement: listEl,
    searchInput,
    getSelectedTarget,
    getSelectedSlot,
    selectTarget,
    focusSelected,
    setBusy,
    setSlots,
    syncSlotsIfOrderOrTierChanged,
    updateSlotQuota,
    setQuotaChecking,
    updateScrollableState,
    destroy,
  };
}
