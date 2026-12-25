import test from "node:test";
import assert from "node:assert/strict";
import { createSlotPicker, formatSlotQuotaSummary, pickPreselectedSlotTarget } from "../src/features/slot-picker.js";
import { resolveCrossSlotComposerMeta } from "../src/features/composer.js";

class MockEl {
  constructor(tag) {
    this.tagName = String(tag || "div").toUpperCase();
    this.children = [];
    this.attrs = new Map();
    this.listeners = new Map();
    this.classes = new Set();
    this._className = "";
    this.textContent = "";
    this._innerHTML = "";
    this.tabIndex = 0;
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.focused = false;
    this.removed = false;
    this.scrollHeight = 100;
    this.clientHeight = 100;
    const self = this;
    this.classList = {
      toggle(cls, force) {
        if (force === undefined) {
          if (self.classes.has(cls)) self.classes.delete(cls);
          else self.classes.add(cls);
        } else if (force) {
          self.classes.add(cls);
        } else {
          self.classes.delete(cls);
        }
        return self.classes.has(cls);
      },
      contains(cls) {
        return self.classes.has(cls);
      },
      add(cls) {
        self.classes.add(cls);
      },
      remove(cls) {
        self.classes.delete(cls);
      },
    };
  }
  get childNodes() {
    return this.children;
  }
  set className(v) {
    this._className = String(v || "");
    this.classes = new Set(this._className.split(/\s+/).filter(Boolean));
  }
  get className() {
    return this._className;
  }
  set innerHTML(v) {
    this._innerHTML = String(v || "");
    if (this._innerHTML === "") this.children = [];
  }
  get innerHTML() {
    return this._innerHTML;
  }
  setAttribute(k, v) {
    this.attrs.set(String(k), String(v));
  }
  getAttribute(k) {
    return this.attrs.has(String(k)) ? this.attrs.get(String(k)) : null;
  }
  appendChild(child) {
    this.children.push(child);
    child.parent = this;
    return child;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  dispatch(type, ev = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }
  click() {
    this.dispatch("click", {});
  }
  focus() {
    this.focused = true;
  }
  remove() {
    this.removed = true;
  }
  querySelectorAll(predicate) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children || []) {
        if (predicate(ch)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
}

function mockDoc() {
  return {
    createElement: (tag) => new MockEl(tag),
  };
}

test("pickPreselectedSlotTarget: lastUsedAt > isDefault > first enabled, skips disabled/offline", () => {
  assert.equal(
    pickPreselectedSlotTarget([
      { target: "s1", enabled: true, status: "ready", isDefault: true, lastUsedAt: 0 },
      { target: "s2", enabled: true, status: "ready", isDefault: false, lastUsedAt: 500 },
      { target: "s3", enabled: false, status: "disabled", isDefault: false, lastUsedAt: 9999 },
    ]),
    "s2",
  );
  assert.equal(
    pickPreselectedSlotTarget([
      { target: "s1", enabled: true, status: "ready", isDefault: false, lastUsedAt: 0 },
      { target: "s2", enabled: true, status: "ready", isDefault: true, lastUsedAt: 0 },
    ]),
    "s2",
  );
  assert.equal(
    pickPreselectedSlotTarget([
      { target: "s0", enabled: true, status: "offline", isDefault: true, lastUsedAt: 0 },
      { target: "s1", enabled: true, status: "signin", isDefault: false, lastUsedAt: 0 },
    ]),
    "s1",
  );
  assert.equal(
    pickPreselectedSlotTarget([{ target: "s0", enabled: false, status: "disabled" }]),
    "",
  );
});

test("slot-picker: roving keyboard, skips disabled, aria roles, meta chip, tier pills, Enter & dblclick", () => {
  const doc = mockDoc();
  const selectedLog = [];
  const confirmedLog = [];
  const slots = [
    { target: "slot-a", name: "Work Pro", isRemote: false, enabled: true, status: "ready", tier: "pro", isDefault: true, lastUsedAt: 0 },
    { target: "slot-dis", name: "Archive", isRemote: false, enabled: false, status: "disabled", tier: "", isDefault: false, lastUsedAt: 0 },
    { target: "node:n1:r1", name: "Research", isRemote: true, nodeName: "tokyo-02", enabled: true, status: "ready", tier: "ultra", isDefault: false, lastUsedAt: 2000 },
  ];

  const picker = createSlotPicker({
    doc,
    slots,
    onSelect: (t) => selectedLog.push(t),
    onConfirm: (t) => confirmedLog.push(t),
  });

  // Search hidden when < 7 slots
  assert.equal(picker.searchInput.parent.hidden, true);
  // ARIA roles
  assert.equal(picker.listElement.getAttribute("role"), "radiogroup");
  assert.equal(picker.listElement.getAttribute("aria-busy"), "false");

  // Preselected by lastUsedAt -> node:n1:r1
  assert.equal(picker.getSelectedTarget(), "node:n1:r1");
  const cards = picker.listElement.children;
  assert.equal(cards.length, 3);
  assert.equal(cards[0].getAttribute("role"), "radio");
  assert.equal(cards[0].getAttribute("aria-checked"), "false");
  assert.equal(cards[0].tabIndex, -1);
  assert.equal(cards[1].getAttribute("aria-disabled"), "true");
  assert.equal(cards[1].tabIndex, -1);
  assert.equal(cards[2].getAttribute("aria-checked"), "true");
  assert.equal(cards[2].tabIndex, 0);

  // Meta chips: LAST USED on node:n1:r1, DEFAULT on slot-a
  const chips0 = cards[0].querySelectorAll((el) => el.classList.contains("gem-slot-meta-chip"));
  assert.equal(chips0.length, 1);
  assert.equal(chips0[0].textContent, "DEFAULT");
  const chips2 = cards[2].querySelectorAll((el) => el.classList.contains("gem-slot-meta-chip"));
  assert.equal(chips2.length, 1);
  assert.equal(chips2[0].textContent, "LAST USED");

  // Tier pills rendered when known, hidden when unknown
  const tier0 = cards[0].querySelectorAll((el) => el.classList.contains("gem-ws-popover-tier-badge"));
  assert.equal(tier0[0].getAttribute("data-account-tier"), "pro");
  const tier1 = cards[1].querySelectorAll((el) => el.classList.contains("gem-ws-popover-tier-badge"));
  assert.equal(tier1.length, 0);
  const tier2 = cards[2].querySelectorAll((el) => el.classList.contains("gem-ws-popover-tier-badge"));
  assert.equal(tier2[0].getAttribute("data-account-tier"), "ultra");

  // Clicking disabled card is a no-op
  cards[1].click();
  assert.equal(picker.getSelectedTarget(), "node:n1:r1");

  // ArrowDown wraps from index 2 -> index 0 (skipping disabled index 1)
  picker.listElement.dispatch("keydown", { key: "ArrowDown", preventDefault() {} });
  assert.equal(picker.getSelectedTarget(), "slot-a");
  assert.equal(cards[0].tabIndex, 0);
  assert.equal(cards[0].focused, true);

  // ArrowDown from index 0 -> skips disabled index 1 -> index 2
  picker.listElement.dispatch("keydown", { key: "ArrowDown", preventDefault() {} });
  assert.equal(picker.getSelectedTarget(), "node:n1:r1");

  // Home -> index 0, End -> index 2
  picker.listElement.dispatch("keydown", { key: "Home", preventDefault() {} });
  assert.equal(picker.getSelectedTarget(), "slot-a");
  picker.listElement.dispatch("keydown", { key: "End", preventDefault() {} });
  assert.equal(picker.getSelectedTarget(), "node:n1:r1");

  // Enter confirms current selection
  picker.listElement.dispatch("keydown", { key: "Enter", target: cards[2], preventDefault() {} });
  assert.deepEqual(confirmedLog, ["node:n1:r1"]);

  // Double-click selects and confirms
  cards[0].dispatch("dblclick", {});
  assert.equal(picker.getSelectedTarget(), "slot-a");
  assert.deepEqual(confirmedLog, ["node:n1:r1", "slot-a"]);

  // Busy state sets aria-busy and blocks interaction
  picker.setBusy(true);
  assert.equal(picker.listElement.getAttribute("aria-busy"), "true");
  assert.equal(picker.element.classList.contains("is-busy"), true);
  assert.equal(picker.searchInput.disabled, true);
  cards[2].click();
  assert.equal(picker.getSelectedTarget(), "slot-a");
  picker.listElement.dispatch("keydown", { key: "Enter", preventDefault() {} });
  assert.equal(confirmedLog.length, 2);

  picker.destroy();
});

test("slot-picker: search input appears at >=7 slots and filters by name or node", () => {
  const doc = mockDoc();
  const slots = Array.from({ length: 7 }, (_, idx) => ({
    target: `slot-${idx + 1}`,
    name: idx === 5 ? "Tokyo Lab" : `Workspace ${idx + 1}`,
    isRemote: idx === 5,
    nodeName: idx === 5 ? "tokyo-02" : "",
    enabled: true,
    status: "ready",
    tier: "",
    isDefault: idx === 0,
    lastUsedAt: 0,
  }));

  const picker = createSlotPicker({ doc, slots });
  assert.equal(picker.searchInput.parent.hidden, false, "search shown at >= 7 slots");
  assert.equal(picker.listElement.children.length, 7);

  picker.searchInput.value = "tokyo";
  picker.searchInput.dispatch("input", {});
  assert.equal(picker.listElement.children.length, 1);
  assert.equal(picker.listElement.children[0].getAttribute("data-slot-target"), "slot-6");

  // ArrowDown from search input selects the filtered card
  picker.searchInput.dispatch("keydown", { key: "ArrowDown", preventDefault() {} });
  assert.equal(picker.getSelectedTarget(), "slot-6");

  picker.destroy();
});

test("slot-picker: stale age, Checking usage, unsupported, exhausted & in-place update preserve focus (B.5)", () => {
  const nowMs = Date.parse("2026-12-25T15:00:00Z");
  const stale = formatSlotQuotaSummary(
    {
      supported: true,
      fiveHour: { leftPct: 97, usedPct: 3, exhausted: false },
      weekly: { leftPct: 92, usedPct: 8, exhausted: false },
      fetchedAt: new Date(nowMs - 12 * 60_000).toISOString(),
    },
    "ok",
    nowMs,
  );
  assert.equal(stale.stale, true);
  assert.equal(stale.text, "5h 97% · Wk 92% · 12m ago");

  const pending = formatSlotQuotaSummary(null, "pending", nowMs);
  assert.equal(pending.text, "Checking usage…");

  const unsupported = formatSlotQuotaSummary({ supported: false }, "unsupported", nowMs);
  assert.equal(unsupported.text, "Usage not tracked");

  const resetIso = new Date(2026, 11, 25, 16, 40, 0).toISOString();
  const exhausted = formatSlotQuotaSummary(
    {
      supported: true,
      fiveHour: { leftPct: 0, usedPct: 100, exhausted: true, resetAt: resetIso },
      weekly: { leftPct: 80, usedPct: 20, exhausted: false },
      fetchedAt: new Date(nowMs).toISOString(),
    },
    "ok",
    nowMs,
  );
  assert.equal(exhausted.exhausted, true);
  assert.match(exhausted.text, /5h 0% \(resets 16:40\)/);

  // In-place update preserves selected target and keyboard focus
  const doc = mockDoc();
  const slots = [
    { target: "s1", name: "Mochi", enabled: true, status: "ready", tier: "pro", isDefault: true, lastUsedAt: 0 },
    { target: "s2", name: "Pudding", enabled: true, status: "ready", tier: "pro", isDefault: false, lastUsedAt: 0 },
  ];
  const picker = createSlotPicker({ doc, slots });
  picker.focusSelected();
  picker.setQuotaChecking(true);
  const sub0Before = picker.listElement.children[0].querySelectorAll((el) => el.classList.contains("gem-slot-sub"))[0];
  assert.match(sub0Before.textContent, /Checking usage…/);

  picker.updateSlotQuota(
    "s1",
    {
      supported: true,
      fiveHour: { leftPct: 0, usedPct: 100, exhausted: true, resetAt: resetIso },
      weekly: { leftPct: 50, usedPct: 50, exhausted: false },
      fetchedAt: new Date().toISOString(),
    },
    "ok",
  );
  const sub0After = picker.listElement.children[0].querySelectorAll((el) => el.classList.contains("gem-slot-sub"))[0];
  assert.strictEqual(sub0After, sub0Before, "DOM node updated in place without rebuild");
  assert.equal(sub0After.classList.contains("is-quota-exhausted"), true);
  assert.equal(picker.getSelectedTarget(), "s1");
  assert.equal(picker.listElement.children[0].focused, true);
  picker.destroy();
});

test("resolveCrossSlotComposerMeta: nickname-safe, healthy vs exhausted auto-arm, Task/attachment explicit confirm (C.6)", () => {
  const base = {
    cid: "conv-123",
    isTemporary: false,
    mode: "chat",
    activeSlotTarget: "slot-pudding",
    activeConvOriginSlotId: "slot-mochi",
    allowedSlots: [
      { target: "slot-mochi", name: "Mochi", tier: "pro" },
      { target: "slot-pudding", name: "Pudding", tier: "pro" },
    ],
    activeConvOriginQuota: {
      supported: true,
      fiveHour: { leftPct: 80, usedPct: 20, exhausted: false },
      weekly: { leftPct: 70, usedPct: 30, exhausted: false },
    },
    activeConvHasAttachments: false,
    migrateNextSend: false,
  };

  // Same slot -> not cross-slot
  assert.equal(resolveCrossSlotComposerMeta({ ...base, activeConvOriginSlotId: "slot-pudding" }).isCrossSlot, false);

  // Healthy cross-slot -> origin continues natively by default
  const healthy = resolveCrossSlotComposerMeta(base);
  assert.equal(healthy.isCrossSlot, true);
  assert.equal(healthy.originName, "Mochi");
  assert.equal(healthy.activeName, "Pudding");
  assert.equal(healthy.originExhausted, false);
  assert.equal(healthy.willMigrate, false);

  // Exhausted normal chat -> pre-armed migration (with cancel support)
  const exhaustedQuota = {
    supported: true,
    fiveHour: { leftPct: 0, usedPct: 100, exhausted: true, resetAt: new Date(2026, 11, 25, 16, 40, 0).toISOString() },
    weekly: { leftPct: 50, usedPct: 50, exhausted: false },
  };
  const exChat = resolveCrossSlotComposerMeta({ ...base, activeConvOriginQuota: exhaustedQuota });
  assert.equal(exChat.originExhausted, true);
  assert.equal(exChat.autoArmed, true);
  assert.equal(exChat.willMigrate, true);
  assert.equal(exChat.resetClock, "16:40");

  // User clicks Cancel -> not armed
  const exCancelled = resolveCrossSlotComposerMeta({ ...base, activeConvOriginQuota: exhaustedQuota }, { exhaustionCancelled: true });
  assert.equal(exCancelled.willMigrate, false);

  // Exhausted Task chat or attachment chat -> requires explicit confirm
  const exTask = resolveCrossSlotComposerMeta({ ...base, mode: "task", activeConvOriginQuota: exhaustedQuota });
  assert.equal(exTask.requiresExplicitConfirm, true);
  assert.equal(exTask.willMigrate, false);

  const exAttach = resolveCrossSlotComposerMeta({ ...base, activeConvHasAttachments: true, activeConvOriginQuota: exhaustedQuota });
  assert.equal(exAttach.requiresExplicitConfirm, true);
  assert.equal(exAttach.willMigrate, false);

  // Missing nickname in allowedSlots never leaks raw slot id
  const fallbackMeta = resolveCrossSlotComposerMeta({ ...base, allowedSlots: [] });
  assert.equal(fallbackMeta.originName, "another workspace");
  assert.equal(fallbackMeta.activeName, "active workspace");
});

test("slot-picker: DB-vs-UI contradiction regression (Free displays Free) and Pro-first live reorder sync", () => {
  const doc = mockDoc();
  const slots = [
    { target: "s-pro-1", name: "Saga", enabled: true, status: "ready", tier: "pro", isDefault: true, lastUsedAt: 0 },
    { target: "s-pro-2", name: "Tim", enabled: true, status: "ready", tier: "pro", isDefault: false, lastUsedAt: 0 },
    { target: "s-free-1", name: "Luies", enabled: true, status: "ready", tier: "free", isDefault: false, lastUsedAt: 0 },
    { target: "s-unk-1", name: "Rorea", enabled: true, status: "ready", tier: "", isDefault: false, lastUsedAt: 0 },
  ];
  const picker = createSlotPicker({ doc, slots });

  // Server order preserved: Pro slots first, Free next, Unknown last
  assert.deepEqual(
    picker.listElement.children.map((c) => c.getAttribute("data-slot-target")),
    ["s-pro-1", "s-pro-2", "s-free-1", "s-unk-1"],
  );
  // Stored Free slot MUST display Free badge (never Pro)
  const freeBadge = picker.listElement.children[2].querySelectorAll((el) => el.classList.contains("gem-ws-popover-tier-badge"));
  assert.equal(freeBadge.length, 1);
  assert.equal(freeBadge[0].textContent, "Free");
  assert.equal(freeBadge[0].getAttribute("data-account-tier"), "free");
  // Unknown slot renders no badge until resolved
  const unkBadgeBefore = picker.listElement.children[3].querySelectorAll((el) => el.classList.contains("gem-ws-popover-tier-badge"));
  assert.equal(unkBadgeBefore.length, 0);

  // Live SSE slot_quota resolves s-unk-1 to Free in-place
  picker.updateSlotQuota("s-unk-1", { supported: true, fiveHour: { leftPct: 99, usedPct: 1, exhausted: false }, weekly: null }, "ok", "free");
  const unkBadgeAfter = picker.listElement.children[3].querySelectorAll((el) => el.classList.contains("gem-ws-popover-tier-badge"));
  assert.equal(unkBadgeAfter.length, 1);
  assert.equal(unkBadgeAfter[0].textContent, "Free");
  assert.equal(unkBadgeAfter[0].getAttribute("data-account-tier"), "free");

  // Live SSE done delivers freshly server-sorted order (e.g. s-unk-1 became Pro -> moves ahead of Free)
  picker.selectTarget("s-free-1", { notify: false });
  const changed = picker.syncSlotsIfOrderOrTierChanged([
    { target: "s-pro-1", name: "Saga", enabled: true, status: "ready", tier: "pro", isDefault: true, lastUsedAt: 0 },
    { target: "s-pro-2", name: "Tim", enabled: true, status: "ready", tier: "pro", isDefault: false, lastUsedAt: 0 },
    { target: "s-unk-1", name: "Rorea", enabled: true, status: "ready", tier: "pro", isDefault: false, lastUsedAt: 0 },
    { target: "s-free-1", name: "Luies", enabled: true, status: "ready", tier: "free", isDefault: false, lastUsedAt: 0 },
  ]);
  assert.equal(changed, true);
  assert.deepEqual(
    picker.listElement.children.map((c) => c.getAttribute("data-slot-target")),
    ["s-pro-1", "s-pro-2", "s-unk-1", "s-free-1"],
  );
  // Selection stays on s-free-1 across silent reorder
  assert.equal(picker.getSelectedTarget(), "s-free-1");
  // No-op when order & tiers already match
  assert.equal(
    picker.syncSlotsIfOrderOrTierChanged([
      { target: "s-pro-1", name: "Saga", enabled: true, status: "ready", tier: "pro", isDefault: true, lastUsedAt: 0 },
      { target: "s-pro-2", name: "Tim", enabled: true, status: "ready", tier: "pro", isDefault: false, lastUsedAt: 0 },
      { target: "s-unk-1", name: "Rorea", enabled: true, status: "ready", tier: "pro", isDefault: false, lastUsedAt: 0 },
      { target: "s-free-1", name: "Luies", enabled: true, status: "ready", tier: "free", isDefault: false, lastUsedAt: 0 },
    ]),
    false,
  );
  picker.destroy();
});
