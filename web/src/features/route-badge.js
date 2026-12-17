/**
 * Conversation header route badge / migration-chain popover (multi-slot route badge).
 * Follows the Gemini Luminous monochrome visual system; the popover plugs into overlayManager.
 */

import { Icons } from "../icons.js";
import { overlayManager as defaultOverlayManager, OVERLAY_TYPES } from "../core/overlay-manager.js";

export const ROUTE_META_POPOVER_OVERLAY_ID = "gem-route-meta-popover";

function setIconHtml(el, svg) {
  if (el) el.innerHTML = svg || "";
}

async function copyTextSafe(text, win = globalThis.window, doc = globalThis.document) {
  const val = String(text ?? "");
  if (!val) return false;
  try {
    if (win?.navigator?.clipboard && typeof win.navigator.clipboard.writeText === "function") {
      await win.navigator.clipboard.writeText(val);
      return true;
    }
  } catch {}
  try {
    if (doc && typeof doc.createElement === "function" && doc.body) {
      const ta = doc.createElement("textarea");
      ta.value = val;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      doc.body.appendChild(ta);
      ta.select?.();
      const ok = typeof doc.execCommand === "function" ? doc.execCommand("copy") : false;
      ta.remove?.();
      return Boolean(ok);
    }
  } catch {}
  return false;
}

/**
 * Formats concise top-bar route badge label from server routeMeta.
 */
export function formatRouteBadgeLabel(routeMeta) {
  if (!routeMeta || typeof routeMeta !== "object") return "";
  if (routeMeta.badgeLabel) return String(routeMeta.badgeLabel);
  const slotName = String(routeMeta.activeSlotName || routeMeta.activeSlotId || "Current slot");
  const upstreamId = String(routeMeta.upstreamConvId || routeMeta.localConvId || "");
  const gen = Number(routeMeta.migrationGen || 0);
  if (gen > 0) {
    return `${slotName} · Upstream ID: ${upstreamId} (continued ${gen} time${gen === 1 ? "" : "s"})`;
  }
  return `${slotName} · Upstream ID: ${upstreamId}`;
}

/**
 * Opens/closes the top-bar Route Badge Migration Chain Popover (managed by overlayManager).
 */
export function createRouteBadgeController({
  overlays = defaultOverlayManager,
  doc = globalThis.document,
  win = globalThis.window,
} = {}) {
  let refs = null;

  function close() {
    if (refs) {
      refs.backdrop?.remove?.();
      refs.popover?.remove?.();
      refs = null;
    }
    overlays?.unregister?.(ROUTE_META_POPOVER_OVERLAY_ID);
  }

  function toggle(routeMeta, anchorEl = null) {
    if (!routeMeta || typeof routeMeta !== "object") {
      close();
      return false;
    }
    if (refs) {
      close();
      return false;
    }
    if (!doc || typeof doc.createElement !== "function") return false;

    const backdrop = doc.createElement("div");
    backdrop.className = "gem-route-popover-backdrop";
    backdrop.setAttribute("data-overlay-backdrop", ROUTE_META_POPOVER_OVERLAY_ID);
    backdrop.addEventListener("click", () => close());

    const pop = doc.createElement("div");
    pop.className = "gem-route-popover";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "Conversation slot and migration chain");
    pop.setAttribute("data-route-popover", "true");

    const hdr = doc.createElement("div");
    hdr.className = "gem-route-pop-hdr";
    const title = doc.createElement("span");
    title.className = "gem-route-pop-title";
    title.textContent = "Conversation slot route";
    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "gem-route-pop-close";
    closeBtn.setAttribute("aria-label", "Close");
    setIconHtml(closeBtn, Icons.close);
    closeBtn.addEventListener("click", () => close());
    hdr.appendChild(title);
    hdr.appendChild(closeBtn);
    pop.appendChild(hdr);

    const kv = doc.createElement("div");
    kv.className = "gem-route-pop-kv";
    const rows = [
      ["Stable logical ID", String(routeMeta.localConvId || "—")],
      ["Current hosting slot", String(routeMeta.activeSlotName || routeMeta.activeSlotId || "—")],
      ["Latest upstream conversation ID", String(routeMeta.upstreamConvId || "—")],
      ["Cross-slot continuations", `${Number(routeMeta.migrationGen || 0)}`],
    ];
    for (const [k, v] of rows) {
      const row = doc.createElement("div");
      row.className = "gem-route-pop-row";
      const kEl = doc.createElement("span");
      kEl.className = "gem-route-pop-k";
      kEl.textContent = k;
      const vEl = doc.createElement("code");
      vEl.className = "gem-route-pop-v";
      vEl.textContent = v;
      row.appendChild(kEl);
      row.appendChild(vEl);
      kv.appendChild(row);
    }
    pop.appendChild(kv);

    const chainSection = doc.createElement("div");
    chainSection.className = "gem-route-pop-chain-sec";
    const chainLabel = doc.createElement("div");
    chainLabel.className = "gem-route-pop-chain-label";
    chainLabel.textContent = "Full migration chain";
    chainSection.appendChild(chainLabel);

    const chainList = doc.createElement("div");
    chainList.className = "gem-route-pop-chain-list";
    chainList.setAttribute("data-route-chain-text", String(routeMeta.chainText || ""));
    const hops = Array.isArray(routeMeta.migrationChain) ? routeMeta.migrationChain : [];
    if (hops.length > 0) {
      hops.forEach((hop, idx) => {
        const chip = doc.createElement("span");
        chip.className = idx === hops.length - 1 ? "gem-route-hop is-current" : "gem-route-hop";
        chip.textContent = `${hop.slotName || hop.slotId}:#${hop.upstreamConvId}`;
        chainList.appendChild(chip);
        if (idx < hops.length - 1) {
          const arrow = doc.createElement("span");
          arrow.className = "gem-route-hop-arrow";
          arrow.textContent = "→";
          chainList.appendChild(arrow);
        }
      });
    } else {
      const fallback = doc.createElement("span");
      fallback.className = "gem-route-hop is-current";
      fallback.textContent = String(routeMeta.chainText || `${routeMeta.activeSlotName}:#${routeMeta.upstreamConvId}`);
      chainList.appendChild(fallback);
    }
    chainSection.appendChild(chainList);
    pop.appendChild(chainSection);

    const footer = doc.createElement("div");
    footer.className = "gem-route-pop-footer";
    const copyIdBtn = doc.createElement("button");
    copyIdBtn.type = "button";
    copyIdBtn.className = "gem-route-pop-btn gem-route-pop-btn--subtle";
    copyIdBtn.textContent = "Copy latest upstream ID";
    copyIdBtn.addEventListener("click", async () => {
      const ok = await copyTextSafe(routeMeta.upstreamConvId || routeMeta.localConvId || "", win, doc);
      overlays?.toast?.(ok ? "Copied the latest upstream conversation ID" : "Copy failed; please copy it manually", {
        type: ok ? "success" : "error",
      });
    });
    const copyChainBtn = doc.createElement("button");
    copyChainBtn.type = "button";
    copyChainBtn.className = "gem-route-pop-btn gem-route-pop-btn--subtle";
    copyChainBtn.textContent = "Copy migration chain";
    copyChainBtn.addEventListener("click", async () => {
      const text =
        routeMeta.chainText ||
        hops.map((h) => `${h.slotName || h.slotId}:#${h.upstreamConvId}`).join(" → ");
      const ok = await copyTextSafe(text, win, doc);
      overlays?.toast?.(ok ? "Copied the full migration chain" : "Copy failed; please copy it manually", {
        type: ok ? "success" : "error",
      });
    });
    footer.appendChild(copyIdBtn);
    footer.appendChild(copyChainBtn);
    pop.appendChild(footer);

    (doc.body || doc.documentElement)?.appendChild?.(backdrop);
    (doc.body || doc.documentElement)?.appendChild?.(pop);

    const rect = anchorEl?.getBoundingClientRect?.();
    const vw = Number(win?.innerWidth) || 1280;
    const vh = Number(win?.innerHeight) || 800;
    if (rect && Number.isFinite(rect.bottom)) {
      const topPos = Math.min(Math.max(12, Math.round(rect.bottom + 8)), Math.max(12, vh - 160));
      pop.style.top = `${topPos}px`;
      if (vw <= 480) {
        pop.style.left = "12px";
        pop.style.right = "12px";
      } else {
        const rightOffset = Math.max(12, Math.min(Math.round(vw - rect.right), Math.max(12, vw - 402)));
        pop.style.right = `${rightOffset}px`;
      }
    } else {
      pop.style.top = "56px";
      if (vw <= 480) {
        pop.style.left = "12px";
        pop.style.right = "12px";
      } else {
        pop.style.right = "20px";
      }
    }

    refs = { backdrop, popover: pop };
    overlays?.register?.({
      id: ROUTE_META_POPOVER_OVERLAY_ID,
      type: OVERLAY_TYPES.POPOVER,
      closeOnEsc: true,
      closeOnBackdrop: true,
      backdropEl: backdrop,
      onClose: () => {
        if (refs) {
          refs.backdrop?.remove?.();
          refs.popover?.remove?.();
          refs = null;
        }
      },
    });
    return true;
  }

  return { toggle, close, isOpen: () => Boolean(refs) };
}
