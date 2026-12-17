import test from "node:test";
import assert from "node:assert/strict";
import { createOverlayManager } from "../src/core/overlay-manager.js";
import {
  ROUTE_META_POPOVER_OVERLAY_ID,
  createRouteBadgeController,
  formatRouteBadgeLabel,
} from "../src/features/route-badge.js";

function createFakeDom() {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag || "div").toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.className = "";
      this._text = "";
      this.value = "";
      this.disabled = false;
      this.type = "";
    }
    set textContent(v) {
      this._text = String(v ?? "");
      this.children = [];
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join("");
    }
    set innerHTML(v) {
      this._text = String(v ?? "");
      this.children = [];
    }
    get innerHTML() {
      return this._text;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    click() {
      const fns = this.listeners.get("click") || [];
      for (const fn of fns) fn({ target: this, currentTarget: this, stopPropagation() {}, preventDefault() {} });
    }
    findAll(pred) {
      const out = [];
      const walk = (n) => {
        if (pred(n)) out.push(n);
        for (const c of n.children) walk(c);
      };
      walk(this);
      return out;
    }
  }
  const body = new FakeEl("body");
  return {
    body,
    documentElement: body,
    createElement: (tag) => new FakeEl(tag),
  };
}

test("Route Badge formats concise label and clicking opens overlayManager migration chain popover", () => {
  const doc = createFakeDom();
  const copied = [];
  const win = {
    innerWidth: 1280,
    navigator: {
      clipboard: {
        writeText: async (txt) => {
          copied.push(txt);
        },
      },
    },
  };
  const overlays = createOverlayManager({ doc, win });
  const ctrl = createRouteBadgeController({ overlays, doc, win });

  const meta = {
    localConvId: "1",
    activeSlotId: "slot_b",
    activeSlotName: "槽位 B",
    upstreamConvId: "11",
    migrationGen: 1,
    badgeLabel: "槽位 B · 官网 ID: 11（已接续 1 次）",
    chainText: "槽位 A:#1 → 槽位 B:#11",
    migrationChain: [
      { gen: 0, slotId: "slot_a", slotName: "槽位 A", upstreamConvId: "1" },
      { gen: 1, slotId: "slot_b", slotName: "槽位 B", upstreamConvId: "11" },
    ],
  };

  assert.equal(formatRouteBadgeLabel(meta), "槽位 B · 官网 ID: 11（已接续 1 次）");

  ctrl.toggle(meta);
  assert.equal(ctrl.isOpen(), true);
  assert.equal(overlays.has(ROUTE_META_POPOVER_OVERLAY_ID), true);

  const pop = doc.body.findAll((el) => el.getAttribute("data-route-popover") === "true")[0];
  assert.ok(pop);
  assert.ok(pop.textContent.includes("槽位 A:#1"));
  assert.ok(pop.textContent.includes("槽位 B:#11"));

  // Close via overlayManager (LIFO ESC behavior)
  overlays.closeTop();
  assert.equal(ctrl.isOpen(), false);
  assert.equal(overlays.has(ROUTE_META_POPOVER_OVERLAY_ID), false);
});
