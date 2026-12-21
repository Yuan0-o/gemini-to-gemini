/**
 * Task computer panel: read-only cropped stream of Gemini's remote
 * browser, with explicit human takeover. View-only unless the server
 * grants takeover (slot policy); input is forwarded only while this
 * user holds the lease. Closing, switching conversation, logout, or
 * pagehide releases control automatically. No auto-consent anywhere:
 * confirmation cards stay in the chat and are clicked by a human.
 */
import { appStore } from "../core/app-store.js";
import { apiClient } from "../core/api-client.js";
import { OVERLAY_TYPES, overlayManager } from "../core/overlay-manager.js";
import { Icons } from "../icons.js";

export const TASK_PANEL_OVERLAY_ID = "gem-task-panel";

const MAX_PASTE_CHARS = 16 * 1024;

export function proportionalPoint(ev, rect) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  const x = (Number(ev?.clientX) - rect.left) / rect.width;
  const y = (Number(ev?.clientY) - rect.top) / rect.height;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.min(1, Math.max(0, x)),
    y: Math.min(1, Math.max(0, y)),
  };
}

export function createTaskPanel(options = {}) {
  const store = options.store ?? appStore;
  const api = options.api ?? apiClient;
  const overlays = options.overlays ?? overlayManager;
  const doc = options.doc !== undefined ? options.doc : (globalThis.document ?? null);
  const win = options.win !== undefined ? options.win : (globalThis.window ?? null);
  const onClose = typeof options.onClose === "function" ? options.onClose : null;
  const onRelease = typeof options.onRelease === "function" ? options.onRelease : null;

  let containerEl = null;
  let rootEl = null;
  let imgEl = null;
  let statusEl = null;
  let planEl = null;
  let controlBtnEl = null;
  let pauseBtnEl = null;
  let viewportEl = null;

  let open = false;
  let cid = "";
  let streamHandle = null;
  let paused = false;
  let takeoverActive = false;
  let canTakeover = false;
  let readOnly = true;
  let connectionState = "idle";
  let statusText = "";
  let planStatusText = "";
  let lastObservedGenerating = false;
  let destroyed = false;
  let inputSeq = 0;

  function syncStore() {
    try {
      store.setTaskPanelState?.({
        open,
        cid,
        takeoverActive,
        readOnly: !takeoverActive,
        connectionState,
      });
    } catch {}
  }

  function setStatus(text, state = connectionState) {
    statusText = String(text || "");
    connectionState = state;
    if (statusEl) statusEl.textContent = statusText;
    syncStore();
  }

  function renderControls() {
    if (controlBtnEl) {
      if (takeoverActive) {
        controlBtnEl.textContent = "Return control";
        controlBtnEl.disabled = false;
        controlBtnEl.hidden = false;
      } else if (canTakeover) {
        controlBtnEl.textContent = "Take over";
        controlBtnEl.disabled = false;
        controlBtnEl.hidden = false;
      } else {
        controlBtnEl.textContent = "View only";
        controlBtnEl.disabled = true;
        controlBtnEl.hidden = false;
      }
    }
    if (pauseBtnEl) pauseBtnEl.textContent = paused ? "Resume stream" : "Pause stream";
    if (planEl) {
      planEl.textContent = planStatusText || "";
      planEl.hidden = !planStatusText;
    }
    if (viewportEl) {
      viewportEl.classList.toggle("is-takeover", takeoverActive);
      viewportEl.setAttribute("tabindex", takeoverActive ? "0" : "-1");
      viewportEl.setAttribute(
        "aria-label",
        takeoverActive
          ? "Gemini computer — you are in control. Click, type, and scroll here."
          : "Gemini computer — read-only view",
      );
    }
  }

  function buildDom() {
    rootEl = doc.createElement("section");
    rootEl.className = "gem-task-panel";
    rootEl.setAttribute("aria-label", "Gemini computer");

    const header = doc.createElement("div");
    header.className = "gem-task-header";
    const title = doc.createElement("span");
    title.className = "gem-task-title";
    title.innerHTML = `${Icons.monitor || ""}<span>Computer</span>`;
    header.appendChild(title);

    planEl = doc.createElement("span");
    planEl.className = "gem-task-plan";
    planEl.hidden = true;
    header.appendChild(planEl);

    pauseBtnEl = doc.createElement("button");
    pauseBtnEl.type = "button";
    pauseBtnEl.className = "gem-task-btn";
    pauseBtnEl.setAttribute("data-task-action", "pause");
    pauseBtnEl.textContent = "Pause stream";
    pauseBtnEl.addEventListener("click", () => {
      paused = !paused;
      if (paused) stopStream();
      else startStream();
      renderControls();
    });
    header.appendChild(pauseBtnEl);

    controlBtnEl = doc.createElement("button");
    controlBtnEl.type = "button";
    controlBtnEl.className = "gem-task-btn gem-task-btn-primary";
    controlBtnEl.setAttribute("data-task-action", "takeover");
    controlBtnEl.textContent = "View only";
    controlBtnEl.disabled = true;
    controlBtnEl.addEventListener("click", () => {
      if (takeoverActive) void releaseControl("returned");
      else void takeOver();
    });
    header.appendChild(controlBtnEl);

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "gem-task-btn gem-task-close";
    closeBtn.setAttribute("data-task-action", "close");
    closeBtn.setAttribute("aria-label", "Close computer panel");
    closeBtn.innerHTML = Icons.close || "×";
    closeBtn.addEventListener("click", () => close({ reason: "user" }));
    header.appendChild(closeBtn);
    rootEl.appendChild(header);

    viewportEl = doc.createElement("div");
    viewportEl.className = "gem-task-viewport";
    viewportEl.setAttribute("tabindex", "-1");
    imgEl = doc.createElement("img");
    imgEl.className = "gem-task-frame";
    imgEl.alt = "Gemini remote browser";
    imgEl.draggable = false;
    viewportEl.appendChild(imgEl);
    statusEl = doc.createElement("div");
    statusEl.className = "gem-task-status";
    statusEl.setAttribute("role", "status");
    statusEl.textContent = "Connecting…";
    viewportEl.appendChild(statusEl);
    rootEl.appendChild(viewportEl);

    const hint = doc.createElement("div");
    hint.className = "gem-task-hint";
    hint.textContent =
      "Watching Gemini's computer. Take over only if you need to type or click yourself; control returns automatically when you close this panel.";
    rootEl.appendChild(hint);

    bindInput(viewportEl);
    containerEl.innerHTML = "";
    containerEl.appendChild(rootEl);
    renderControls();
  }

  async function sendInput(input) {
    if (!takeoverActive || !cid) return false;
    const seq = ++inputSeq;
    try {
      await api.sendTaskInput(cid, input);
      return seq === inputSeq;
    } catch (err) {
      setStatus(err?.userMessage || err?.message || "Input was refused; control may have been released.");
      if (err?.status === 403) {
        takeoverActive = false;
        renderControls();
        syncStore();
      }
      return false;
    }
  }

  function bindInput(el) {
    el.addEventListener("contextmenu", (ev) => ev.preventDefault?.());
    const point = (ev) => proportionalPoint(ev, imgEl?.getBoundingClientRect?.());
    el.addEventListener("pointermove", (ev) => {
      if (!takeoverActive || ev.buttons) return;
      const p = point(ev);
      if (p) void sendInput({ type: "pointermove", ...p });
    });
    el.addEventListener("pointerdown", (ev) => {
      if (!takeoverActive) return;
      ev.preventDefault?.();
      el.focus?.();
      const p = point(ev);
      if (p) void sendInput({ type: "mousedown", ...p, button: ev.button === 2 ? "right" : ev.button === 1 ? "middle" : "left" });
    });
    el.addEventListener("pointerup", (ev) => {
      if (!takeoverActive) return;
      const p = point(ev);
      if (p) void sendInput({ type: "mouseup", ...p, button: ev.button === 2 ? "right" : ev.button === 1 ? "middle" : "left" });
    });
    el.addEventListener("wheel", (ev) => {
      if (!takeoverActive) return;
      ev.preventDefault?.();
      const p = point(ev) || { x: 0.5, y: 0.5 };
      void sendInput({ type: "wheel", ...p, deltaX: ev.deltaX || 0, deltaY: ev.deltaY || 0 });
    }, { passive: false });
    el.addEventListener("keydown", (ev) => {
      if (!takeoverActive) return;
      const key = String(ev.key || "");
      if (!key || key === "Dead") return;
      // Never forward browser/OS chords; server allowlist is authoritative.
      if (ev.altKey || ev.metaKey) return;
      if (/^F\d{1,2}$/.test(key) || key === "Escape") return;
      ev.preventDefault?.();
      void sendInput({
        type: "keydown",
        key,
        ctrlKey: Boolean(ev.ctrlKey),
        shiftKey: Boolean(ev.shiftKey),
      });
    });
    el.addEventListener("paste", (ev) => {
      if (!takeoverActive) return;
      const text = String(ev.clipboardData?.getData?.("text") || "").slice(0, MAX_PASTE_CHARS);
      if (!text) return;
      ev.preventDefault?.();
      void sendInput({ type: "paste", text });
    });
  }

  function handleFrame(frame) {
    const ev = String(frame?.event || "").toLowerCase();
    const data = frame?.data && typeof frame.data === "object" ? frame.data : {};
    if (data.cid && cid && String(data.cid) !== cid) return;
    if (typeof data.canTakeover === "boolean") canTakeover = data.canTakeover;
    if (typeof data.isUpstreamGenerating === "boolean") {
      lastObservedGenerating = data.isUpstreamGenerating;
    }
    if (typeof data.takeoverMine === "boolean") takeoverActive = data.takeoverMine;
    else if (ev === "lease") takeoverActive = Boolean(data.takeoverActive && data.takeoverMine);
    readOnly = !takeoverActive;
    if (data.planStatusText) planStatusText = String(data.planStatusText);
    if (ev === "frame" && data.image && imgEl) {
      imgEl.src = data.image;
      setStatus(
        takeoverActive
          ? "You are in control"
          : data.isUpstreamGenerating
            ? "Gemini is working…"
            : "Read-only view",
        "live",
      );
    } else if (ev === "status") {
      if (data.state === "waiting_remote_browser") {
        setStatus("Waiting for Gemini to open its browser…", "waiting");
      } else if (data.state === "error") {
        setStatus(data.message || "Task browser unavailable", "error");
      } else {
        setStatus(takeoverActive ? "You are in control" : "Read-only view", "live");
      }
    } else if (ev === "lease") {
      setStatus(takeoverActive ? "You are in control" : "Read-only view", "live");
    }
    renderControls();
  }

  function startStream() {
    if (!open || !cid || paused || streamHandle) return;
    setStatus("Connecting…", "connecting");
    streamHandle = api.openTaskStream(cid, {
      onEvent: handleFrame,
      onStatus: (status) => {
        if (status === "connecting") setStatus("Connecting…", "connecting");
      },
      onError: (err) => {
        setStatus(err?.userMessage || err?.message || "Task stream disconnected", "error");
      },
    });
    // openSseStream returns {abort, done}; tolerate promise-like handles.
    streamHandle?.done?.catch?.(() => {});
  }

  function stopStream() {
    try { streamHandle?.abort?.("TASK_PANEL_CLOSED"); } catch {}
    streamHandle = null;
  }

  async function takeOver() {
    if (!canTakeover || !cid) return false;
    try {
      const out = await api.takeoverTask(cid);
      takeoverActive = true;
      readOnly = false;
      setStatus("You are in control", "live");
      renderControls();
      viewportEl?.focus?.();
      return Boolean(out?.ok ?? true);
    } catch (err) {
      setStatus(err?.userMessage || err?.message || "Takeover was refused");
      return false;
    }
  }

  async function releaseControl(reason = "released", { useBeacon = false } = {}) {
    if (!cid) return null;
    const releaseCid = cid;
    const wasActive = takeoverActive;
    takeoverActive = false;
    readOnly = true;
    renderControls();
    syncStore();
    if (!wasActive && !useBeacon) return null;
    let response = null;
    try {
      response = await api.releaseTask(releaseCid, { reason, useBeacon });
    } catch {}
    if (!useBeacon && response) {
      try {
        onRelease?.({ cid: releaseCid, reason, response });
      } catch {}
    }
    return response;
  }

  function onPageHide() {
    if (open && takeoverActive) void releaseControl("pagehide", { useBeacon: true });
  }

  function mount(nextContainer) {
    containerEl = nextContainer ?? null;
    if (containerEl && doc) buildDom();
    if (rootEl) rootEl.hidden = !open;
  }

  function openPanel(nextCid, { canTakeover: can = undefined } = {}) {
    const clean = String(nextCid || "").trim();
    if (!clean || destroyed) return false;
    if (open && cid === clean) {
      if (typeof can === "boolean") { canTakeover = can; renderControls(); }
      return true;
    }
    if (open && cid && cid !== clean) {
      void releaseControl("conversation_switch", { useBeacon: true });
      stopStream();
    }
    cid = clean;
    open = true;
    paused = false;
    takeoverActive = false;
    lastObservedGenerating = false;
    if (typeof can === "boolean") canTakeover = can;
    if (containerEl && !rootEl) buildDom();
    if (rootEl) rootEl.hidden = false;
    try {
      overlays.register({
        id: TASK_PANEL_OVERLAY_ID,
        type: OVERLAY_TYPES.DRAWER,
        closeOnEsc: true,
        closeOnBackdrop: false,
        meta: { cid },
        onClose: ({ reason }) => close({ reason: reason || "overlay", fromOverlay: true }),
      });
    } catch {}
    win?.addEventListener?.("pagehide", onPageHide);
    syncStore();
    renderControls();
    startStream();
    return true;
  }

  function close({ reason = "user", fromOverlay = false } = {}) {
    if (!open) return;
    const wasGenerating = lastObservedGenerating;
    const closingCid = cid;
    open = false;
    void releaseControl(reason, { useBeacon: reason === "pagehide" || reason === "logout" });
    stopStream();
    win?.removeEventListener?.("pagehide", onPageHide);
    if (!fromOverlay) {
      try { overlays.unregister(TASK_PANEL_OVERLAY_ID); } catch {}
    }
    if (rootEl) rootEl.hidden = true;
    syncStore();
    try { onClose?.({ reason, cid: closingCid, wasGenerating }); } catch {}
  }

  function destroy() {
    if (destroyed) return;
    close({ reason: "destroy" });
    destroyed = true;
    if (containerEl) containerEl.innerHTML = "";
    containerEl = null;
    rootEl = null;
  }

  return {
    mount,
    open: openPanel,
    close,
    destroy,
    takeOver,
    releaseControl,
    isOpen: () => open,
    getState: () => ({
      open, cid, takeoverActive, canTakeover, readOnly, paused, connectionState, statusText, planStatusText,
    }),
  };
}
