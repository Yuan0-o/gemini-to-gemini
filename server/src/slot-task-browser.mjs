/**
 * Hardened cloud-browser controller for Task/Agent mode (Part 2 Tier 1+2).
 *
 * Tier 1 (read-only): stream ONLY the verified <vnc-viewer>/<computer-use-panel>
 * canvas rect of Google's cloud browser. On a protected host page
 * (gemini.google.com etc.) a full-page screenshot is never taken — when the
 * cloud browser is not open we emit a waiting status instead.
 *
 * Tier 2 (takeover, policy-gated by the route): a per-(slot,cid) lease held
 * by one user, native take-control click, and input forwarding with a focus
 * lock, allowlist-based modifier chords, popup/URL-drift revocation, X11
 * input-lock coordination, idle TTL, and SSE-disconnect grace release.
 *
 * No native desktop client, no local bridge, no auto-consent: this only mirrors the
 * official cloud VM surface.
 */

export const DEFAULT_TASK_LEASE_TTL_MS = 120_000;
export const MAX_TASK_TABS_PER_SLOT = 2;
const FRAME_INTERVAL_MS = 650;
const HEARTBEAT_MS = 15_000;
const OWNER_DISCONNECT_GRACE_MS = 20_000;
const PIN_RELEASE_GRACE_MS = 15_000;
const MAX_TYPE_CHARS = 16 * 1024;

export function createTaskBrowserError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function urlMatchesConversationCid(rawUrl, cid) {
  const u = String(rawUrl || "");
  const clean = String(cid || "").replace(/^c_/, "").trim();
  if (!u || !clean) return false;
  const enc = encodeURIComponent(clean);
  return (
    u.includes(`/app/${clean}`) ||
    u.includes(`/app/${enc}`) ||
    u.includes(`/agent/${clean}`) ||
    u.includes(`/agent/${enc}`)
  );
}

export function isProtectedHostPageUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return false;
  if (/^(?:chrome|chrome-extension|edge|devtools|about):/i.test(raw)) return true;
  try {
    const h = new URL(raw).hostname.toLowerCase();
    return (
      h === "gemini.google.com" ||
      h.endsWith(".gemini.google.com") ||
      h === "accounts.google.com" ||
      h === "myaccount.google.com" ||
      h === "one.google.com" ||
      h === "myactivity.google.com"
    );
  } catch {
    return /gemini\.google\.com|accounts\.google\.com|myaccount\.google\.com/i.test(raw);
  }
}

export function mapProportionalPoint(point = {}, rect = null) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  const x = Number(point.x);
  const y = Number(point.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.round(rect.x + clamp(x, 0, 1) * rect.width),
    y: Math.round(rect.y + clamp(y, 0, 1) * rect.height),
  };
}

// ---------------------------------------------------------------------------
// Input validation (allowlist, not blocklist)
// ---------------------------------------------------------------------------

const SAFE_CTRL_KEYS = new Set([
  "a", "c", "v", "x", "z", "y",
  "arrowleft", "arrowright", "arrowup", "arrowdown",
  "home", "end", "backspace", "delete",
]);
const SAFE_BARE_KEYS = new Set([
  "enter", "backspace", "delete", "tab", " ",
  "arrowleft", "arrowright", "arrowup", "arrowdown",
  "home", "end", "pageup", "pagedown",
]);
const INPUT_TYPES = new Set([
  "pointermove", "mousemove", "click", "mousedown", "mouseup",
  "wheel", "keydown", "keyup", "key", "type", "text", "paste",
]);

export function normalizeTaskInputPayload(payload = {}) {
  const type = String(payload?.type || "").trim().toLowerCase();
  if (!INPUT_TYPES.has(type)) {
    throw createTaskBrowserError(400, "FORBIDDEN", `Unsupported task input type: ${type || "(empty)"}`);
  }
  const modifiers = new Set(
    (Array.isArray(payload.modifiers) ? payload.modifiers : [])
      .map((m) => String(m).trim().toLowerCase())
      .filter(Boolean),
  );
  if (payload.ctrlKey) modifiers.add("control");
  if (payload.metaKey) modifiers.add("meta");
  if (payload.altKey) modifiers.add("alt");
  if (payload.shiftKey) modifiers.add("shift");
  if (modifiers.has("ctrl")) { modifiers.delete("ctrl"); modifiers.add("control"); }
  if (modifiers.has("cmd") || modifiers.has("command")) {
    modifiers.delete("cmd"); modifiers.delete("command"); modifiers.add("meta");
  }

  const out = { type, modifiers: [...modifiers] };

  if (["pointermove", "mousemove", "click", "mousedown", "mouseup", "wheel"].includes(type)) {
    const x = Number(payload.x);
    const y = Number(payload.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
      throw createTaskBrowserError(400, "FORBIDDEN", "Task pointer coordinates must be proportional (0..1)");
    }
    out.x = x;
    out.y = y;
    const button = String(payload.button || "left").trim().toLowerCase();
    if (!["left", "middle", "right"].includes(button)) {
      throw createTaskBrowserError(400, "FORBIDDEN", "Unsupported pointer button");
    }
    out.button = button;
    if (type === "wheel") {
      out.deltaX = clamp(Number(payload.deltaX) || 0, -4000, 4000);
      out.deltaY = clamp(Number(payload.deltaY) || 0, -4000, 4000);
    }
    return out;
  }

  if (type === "type" || type === "text" || type === "paste") {
    const text = String(payload.text ?? "");
    if (!text || text.length > MAX_TYPE_CHARS) {
      throw createTaskBrowserError(400, "FORBIDDEN", "Task text input is empty or too large");
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
      throw createTaskBrowserError(400, "FORBIDDEN", "Task text input contains control characters");
    }
    out.text = text;
    return out;
  }

  // Keyboard
  const key = String(payload.key || "");
  if (!key || key.length > 24) {
    throw createTaskBrowserError(400, "FORBIDDEN", "Missing task key");
  }
  const keyLower = key.toLowerCase();
  if (/^f\d{1,2}$/.test(keyLower) || keyLower === "escape" || keyLower === "esc") {
    throw createTaskBrowserError(403, "FORBIDDEN", "That key is not allowed in the remote browser");
  }
  if (modifiers.has("alt")) {
    throw createTaskBrowserError(403, "FORBIDDEN", "Alt chords are not allowed in the remote browser");
  }
  const hasCtrlOrMeta = modifiers.has("control") || modifiers.has("meta");
  if (hasCtrlOrMeta) {
    if (modifiers.has("shift") || !SAFE_CTRL_KEYS.has(keyLower)) {
      throw createTaskBrowserError(403, "FORBIDDEN", "That shortcut is not allowed in the remote browser");
    }
  } else if (key.length > 1 && !SAFE_BARE_KEYS.has(keyLower)) {
    throw createTaskBrowserError(403, "FORBIDDEN", "That key is not allowed in the remote browser");
  }
  out.key = key;
  return out;
}

// ---------------------------------------------------------------------------
// Remote-browser surface inspection / native control (adapted from upstream)
// ---------------------------------------------------------------------------

const EMPTY_SURFACE = Object.freeze({
  isRealDom: false,
  rect: null,
  targetKind: "none",
  nativeInControl: false,
  canNativeTakeControl: false,
  canOpenRemoteBrowser: false,
  pageCid: "",
  planStatusText: "",
  isUpstreamGenerating: false,
});

export async function inspectRemoteBrowserSurface(page) {
  if (!page || typeof page.evaluate !== "function") return EMPTY_SURFACE;
  if (typeof page.isClosed === "function" && page.isClosed()) return EMPTY_SURFACE;
  try {
    const res = await page.evaluate(() => {
      const vw = Math.max(1, window.innerWidth || document.documentElement?.clientWidth || 1280);
      const vh = Math.max(1, window.innerHeight || document.documentElement?.clientHeight || 800);
      const visibleRect = (el, minW = 120, minH = 100) => {
        if (!el) return null;
        const cs = window.getComputedStyle(el);
        if (!cs || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return null;
        const r = el.getBoundingClientRect();
        if (!r || r.width < minW || r.height < minH) return null;
        const x = Math.max(0, Math.floor(r.left));
        const y = Math.max(0, Math.floor(r.top));
        const width = Math.max(0, Math.min(vw, Math.ceil(r.right)) - x);
        const height = Math.max(0, Math.min(vh, Math.ceil(r.bottom)) - y);
        return width >= minW && height >= minH ? { x, y, width, height } : null;
      };
      const firstVisible = (root, sel, minW, minH) => {
        try {
          for (const el of root.querySelectorAll(sel)) {
            const r = visibleRect(el, minW, minH);
            if (r) return r;
          }
        } catch {}
        return null;
      };
      let rect = null;
      let targetKind = "none";
      for (const sel of [
        'vnc-viewer [data-test-id="vnc-viewer-screen"] canvas',
        "vnc-viewer canvas",
        "computer-use-panel canvas",
        "vnc-viewer video",
        "computer-use-panel video",
      ]) {
        rect = firstVisible(document, sel);
        if (rect) { targetKind = "vnc_canvas"; break; }
      }
      if (!rect) {
        for (const host of document.querySelectorAll("vnc-viewer, computer-use-panel")) {
          if (!host?.shadowRoot) continue;
          rect = firstVisible(host.shadowRoot, "canvas, video, iframe");
          if (rect) { targetKind = "vnc_canvas"; break; }
        }
      }
      if (!rect) {
        for (const sel of [
          "computer-use-panel .iframe-container iframe",
          "computer-use-panel .iframe-container img.screenshot:not(.screenshot-hidden)",
          'computer-use-panel [data-test-id="vnc-viewer-screen"]',
          "computer-use-panel .iframe-container",
        ]) {
          rect = firstVisible(document, sel);
          if (rect) { targetKind = "remote_browser_screen"; break; }
        }
      }
      const nativeInControl = Boolean(
        visibleRect(document.querySelector('button[data-test-id="relinquish-control-button"]'), 8, 8) ||
          visibleRect(document.querySelector('button[data-test-id="mobile-relinquish-control-button"]'), 8, 8) ||
          document.querySelector("computer-use-panel .in-control"),
      );
      const canNativeTakeControl = Boolean(
        document.querySelector('button[data-test-id="take-control-button"], button[data-test-id="mobile-take-control-button"]'),
      );
      const canOpenRemoteBrowser = Boolean(
        firstVisible(document, 'button[data-test-id="remy-combined-metadata-button"]', 16, 16) ||
          firstVisible(document, 'button[data-test-id="remy-computer-use-button"]', 16, 16) ||
          firstVisible(document, 'button[aria-label*="remote browser" i]', 16, 16) ||
          firstVisible(document, 'button[aria-label*="远程浏览器"]', 16, 16) ||
          firstVisible(document, 'button[aria-label*="遠端瀏覽器"]', 16, 16) ||
          firstVisible(document, 'button[aria-label*="远程电脑"]', 16, 16) ||
          firstVisible(document, 'button[aria-label*="远程计算机"]', 16, 16) ||
          firstVisible(document, "computer-use-action-menu button", 16, 16),
      );
      const pathMatch = String(location.pathname || "").match(/\/(?:app|agent)\/([a-zA-Z0-9_-]+)/);
      const planEl = document.querySelector("remy-plan-pill button, .remy-plan-pill");
      const stopBtn = Array.from(
        document.querySelectorAll(
          'input-area-v2 button[aria-label*="Stop" i], input-area-v2 button[aria-label*="停止"], input-area-v2 button[aria-label*="Cancel task" i], input-area-v2 button[aria-label*="取消任务"], button[aria-label*="Cancel task" i], button[aria-label*="取消任务"], button.stop-button, button[data-test-id="stop-button"], button.stop-task-button',
        ),
      ).some((b) => Boolean(visibleRect(b, 8, 8)));
      return {
        __g2gSurface: true,
        rect,
        targetKind,
        nativeInControl,
        canNativeTakeControl,
        canOpenRemoteBrowser,
        pageCid: pathMatch ? pathMatch[1] : "",
        planStatusText: planEl ? String(planEl.textContent || "").replace(/\s+/g, " ").trim() : "",
        isUpstreamGenerating: stopBtn,
      };
    });
    if (!res || res.__g2gSurface !== true) return EMPTY_SURFACE;
    return {
      isRealDom: true,
      rect: res.rect && res.rect.width >= 100 && res.rect.height >= 80 ? res.rect : null,
      targetKind: String(res.targetKind || "none"),
      nativeInControl: Boolean(res.nativeInControl),
      canNativeTakeControl: Boolean(res.canNativeTakeControl),
      canOpenRemoteBrowser: Boolean(res.canOpenRemoteBrowser),
      pageCid: String(res.pageCid || ""),
      planStatusText: String(res.planStatusText || ""),
      isUpstreamGenerating: Boolean(res.isUpstreamGenerating),
    };
  } catch {
    return EMPTY_SURFACE;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function ensureGeminiRemoteBrowserOpen(page) {
  let info = await inspectRemoteBrowserSurface(page);
  if (info.rect || !info.canOpenRemoteBrowser) return info;
  try {
    const opened = await page.evaluate(() => {
      const btn =
        document.querySelector('button[data-test-id="remy-combined-metadata-button"]') ||
        document.querySelector('button[data-test-id="remy-computer-use-button"]') ||
        document.querySelector('button[aria-label*="remote browser" i]') ||
        document.querySelector('button[aria-label*="远程浏览器"]') ||
        document.querySelector('button[aria-label*="遠端瀏覽器"]') ||
        document.querySelector('button[aria-label*="远程电脑"]') ||
        document.querySelector('button[aria-label*="远程计算机"]') ||
        document.querySelector("computer-use-action-menu button");
      if (!btn) return false;
      btn.click();
      return true;
    });
    if (opened !== true) return info;
    await sleep(220);
    info = await inspectRemoteBrowserSurface(page);
    if (info.rect) return info;
    const menuAction = await page.evaluate(() => {
      const items = Array.from(
        document.querySelectorAll(
          '.remy-computer-use-menu button[role="menuitem"], .cdk-overlay-container button[role="menuitem"], [role="menu"] button[role="menuitem"], .mat-mdc-menu-content button',
        ),
      );
      if (!items.length) return { hasMenu: false, clicked: false };
      const target =
        items.find((el) =>
          /view remote browser|remote browser|远程浏览器|查看远程浏览器|查看浏览器|遠端瀏覽器|查看遠端瀏覽器/i.test(
            String(el.innerText || el.textContent || ""),
          ),
        ) ||
        Array.from(document.querySelectorAll('.remy-computer-use-menu button[role="menuitem"]')).find(
          (el) => !/executed code|view code|代码|程式碼/i.test(String(el.innerText || el.textContent || "")),
        );
      if (!target) return { hasMenu: true, clicked: false };
      target.click();
      return { hasMenu: true, clicked: true };
    });
    if (menuAction?.hasMenu && !menuAction.clicked) {
      await page.keyboard?.press?.("Escape").catch(() => {});
      return info;
    }
    for (let i = 0; i < 24; i += 1) {
      await sleep(200);
      info = await inspectRemoteBrowserSurface(page);
      if (info.rect) return info;
    }
  } catch {}
  return info;
}

export async function activateNativeGeminiTakeover(page) {
  let info = await ensureGeminiRemoteBrowserOpen(page);
  if (info.nativeInControl) return info;
  if (!info.canNativeTakeControl && !info.rect) return info;
  try {
    if (info.rect && page.mouse?.move) {
      await page.mouse
        .move(info.rect.x + Math.round(info.rect.width / 2), info.rect.y + Math.round(info.rect.height / 2))
        .catch(() => {});
    }
    const clicked = await page.evaluate(() => {
      const btn =
        document.querySelector('button[data-test-id="take-control-button"]') ||
        document.querySelector('button[data-test-id="mobile-take-control-button"]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    });
    if (clicked === true) {
      for (let i = 0; i < 8; i += 1) {
        await sleep(120);
        info = await inspectRemoteBrowserSurface(page);
        if (info.nativeInControl) return info;
      }
    }
  } catch {}
  return inspectRemoteBrowserSurface(page);
}

export async function relinquishNativeGeminiControl(page) {
  if (!page || typeof page.evaluate !== "function") return { relinquishedNative: false };
  if (typeof page.isClosed === "function" && page.isClosed()) return { relinquishedNative: false };
  try {
    const clicked = await page.evaluate(() => {
      const btn =
        document.querySelector('button[data-test-id="relinquish-control-button"]') ||
        document.querySelector('button[data-test-id="mobile-relinquish-control-button"]');
      if (!btn || btn.disabled) return false;
      const r = btn.getBoundingClientRect();
      if (!r || r.width <= 0 || r.height <= 0) return false;
      btn.click();
      return true;
    });
    if (clicked === true) {
      await sleep(200);
      await page.mouse?.move?.(4, 4).catch(() => {});
      return { relinquishedNative: true };
    }
  } catch {}
  return { relinquishedNative: false };
}

/**
 * Focus lock: focus the cloud-browser canvas and verify focus is strictly
 * there (or its shadow-root canvas). Any host element holding focus fails.
 */
export async function focusRemoteBrowserCanvas(page) {
  if (!page || typeof page.evaluate !== "function") return false;
  try {
    const focused = await page.evaluate(() => {
      let canvas =
        document.querySelector('vnc-viewer [data-test-id="vnc-viewer-screen"] canvas') ||
        document.querySelector("vnc-viewer canvas") ||
        document.querySelector("computer-use-panel canvas");
      let host = null;
      if (!canvas) {
        for (const h of document.querySelectorAll("vnc-viewer, computer-use-panel")) {
          const c = h.shadowRoot?.querySelector("canvas");
          if (c) { canvas = c; host = h; break; }
        }
      }
      if (!canvas) return false;
      if (typeof canvas.focus === "function") {
        if (!canvas.hasAttribute("tabindex")) canvas.setAttribute("tabindex", "-1");
        canvas.focus();
      }
      if (document.activeElement === canvas) return true;
      if (host && document.activeElement === host && host.shadowRoot?.activeElement === canvas) return true;
      return false;
    });
    return focused === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

const normCid = (c) => String(c ?? "").trim().replace(/^c_/, "");

export class SlotTaskBrowserController {
  constructor(options = {}) {
    this.leaseTtlMs = clamp(Number(options.leaseTtlMs) || DEFAULT_TASK_LEASE_TTL_MS, 20, 600_000);
    this.frameIntervalMs = Math.max(50, Number(options.frameIntervalMs) || FRAME_INTERVAL_MS);
    this.maxTaskTabs = Math.max(1, Number(options.maxTaskTabs) || MAX_TASK_TABS_PER_SLOT);
    this._slots = new Map(); // slotId -> state
  }

  _state(runtime) {
    const slotId = String(runtime?.slotId || runtime?.id || "default");
    let st = this._slots.get(slotId);
    if (!st) {
      st = {
        slotId,
        runtime,
        leases: new Map(), // cid -> lease
        observers: new Set(),
        loops: new Map(), // cid -> {timer, busy, lastEnsureAt}
        pinned: new Map(), // cid -> page (dedicated tabs we opened)
        pinTimers: new Map(),
      };
      this._slots.set(slotId, st);
    }
    st.runtime = runtime;
    return st;
  }

  getState(runtime, cid = "") {
    const st = this._slots.get(String(runtime?.slotId || runtime?.id || "default"));
    const clean = normCid(cid);
    const lease = clean && st ? st.leases.get(clean) : null;
    return {
      slotId: st?.slotId || "",
      cid: clean,
      takeoverActive: Boolean(lease && lease.expiresAt > Date.now()),
      takeoverUserId: lease && lease.expiresAt > Date.now() ? lease.userId : "",
      observerCount: st ? [...st.observers].filter((o) => !clean || o.cid === clean).length : 0,
      pinnedTabs: st ? st.pinned.size : 0,
    };
  }

  async _resolvePage(runtime, st, cid, { create = false } = {}) {
    const open = runtime?.findOpenPageForCid?.(cid);
    if (open && !(typeof open.isClosed === "function" && open.isClosed())) return open;
    const pinned = st.pinned.get(cid);
    if (pinned && !(typeof pinned.isClosed === "function" && pinned.isClosed())) return pinned;
    if (pinned) st.pinned.delete(cid);
    const primary = runtime?.page || null;
    const primaryUrl = primary && typeof primary.url === "function" ? String(primary.url() || "") : "";
    if (primary && urlMatchesConversationCid(primaryUrl, cid)) return primary;
    if (!create) {
      // Synthetic/test runtimes without a context: fall back to their page.
      if (primary && !runtime?.context) return primary;
      return null;
    }
    if (runtime?.context && typeof runtime.context.newPage === "function") {
      if (st.pinned.size >= this.maxTaskTabs) {
        throw createTaskBrowserError(
          409,
          "UPSTREAM_BUSY",
          `Too many task browsers open on this slot (max ${this.maxTaskTabs}). Close one and retry.`,
        );
      }
      const page = await runtime.context.newPage();
      st.pinned.set(cid, page);
      try { runtime.pinTaskPage?.(cid, page); } catch {}
      try { runtime.bindCidPage?.(cid, page); } catch {}
      const origin = primaryUrl && /^https?:\/\//.test(primaryUrl)
        ? new URL(primaryUrl).origin
        : "https://gemini.google.com";
      const preferAgent = Boolean(runtime?.isKnownTaskCid?.(cid));
      const firstPath = preferAgent ? `/agent/${encodeURIComponent(cid)}` : `/app/${encodeURIComponent(cid)}`;
      await page.goto(`${origin}${firstPath}`, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      }).catch(() => {});
      const landed = typeof page.url === "function" ? String(page.url() || "") : "";
      if (landed && !urlMatchesConversationCid(landed, cid)) {
        const altPath = preferAgent ? `/app/${encodeURIComponent(cid)}` : `/agent/${encodeURIComponent(cid)}`;
        await page.goto(`${origin}${altPath}`, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        }).catch(() => {});
      }
      return page;
    }
    return primary;
  }

  _broadcast(st, cid, event, data) {
    const lease = st.leases.get(cid);
    for (const obs of [...st.observers]) {
      if (obs.cid !== cid) continue;
      const mine = Boolean(lease && lease.expiresAt > Date.now() && lease.userId === obs.userId);
      obs.send(event, {
        ...data,
        ...(data && "readOnly" in data
          ? { readOnly: !(mine && obs.canTakeover), canTakeover: Boolean(obs.canTakeover), takeoverMine: mine }
          : { takeoverMine: mine }),
      });
    }
  }

  _leasePayload(st, cid) {
    const lease = st.leases.get(cid);
    const active = Boolean(lease && lease.expiresAt > Date.now());
    return {
      cid,
      takeoverActive: active,
      takeoverUserId: active ? lease.userId : "",
      expiresAt: active ? lease.expiresAt : null,
    };
  }

  async attachStream(runtime, req, res, { userId = "", cid = "", readOnly = true, canTakeover = false } = {}) {
    const clean = normCid(cid);
    if (!clean) throw createTaskBrowserError(400, "FORBIDDEN", "Missing conversation id for task stream");
    const st = this._state(runtime);
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "private, no-store, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.flushHeaders?.();

    const observer = {
      cid: clean,
      canTakeover: Boolean(canTakeover),
      userId: String(userId || ""),
      closed: false,
      send: (event, data) => {
        if (observer.closed || res.writableEnded || res.destroyed) return false;
        try {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          return true;
        } catch {
          return false;
        }
      },
      close: () => {
        if (observer.closed) return;
        observer.closed = true;
        clearInterval(heartbeat);
        st.observers.delete(observer);
        this._onObserverGone(runtime, st, observer);
        try { if (!res.writableEnded) res.end(); } catch {}
      },
    };
    const heartbeat = setInterval(() => {
      if (observer.closed || res.writableEnded || res.destroyed) { observer.close(); return; }
      try { res.write(": ping\n\n"); } catch { observer.close(); }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    st.observers.add(observer);
    req?.on?.("close", () => observer.close());
    res.on?.("close", () => observer.close());
    observer.send("status", {
      cid: clean,
      state: "connecting",
      readOnly: Boolean(readOnly),
      canTakeover: Boolean(canTakeover),
      ...this._leasePayload(st, clean),
    });
    this._ensureLoop(runtime, st, clean, readOnly);
    return observer;
  }

  _onObserverGone(runtime, st, observer) {
    const { cid, userId } = observer;
    const lease = st.leases.get(cid);
    if (lease && lease.userId === userId) {
      // Owner SSE disconnect grace: brief reconnects keep the lease.
      clearTimeout(lease.disconnectTimer);
      lease.disconnectTimer = setTimeout(() => {
        if (st.leases.get(cid) === lease) {
          void this.release(runtime, { userId, cid, reason: "owner_disconnected" }).catch(() => {});
        }
      }, OWNER_DISCONNECT_GRACE_MS);
      lease.disconnectTimer.unref?.();
    }
    const stillObserved = [...st.observers].some((o) => o.cid === cid);
    if (!stillObserved) {
      const loop = st.loops.get(cid);
      if (loop) { clearInterval(loop.timer); st.loops.delete(cid); }
      if (!st.leases.has(cid)) this._schedulePinRelease(runtime, st, cid);
    }
  }

  _schedulePinRelease(runtime, st, cid) {
    const page = st.pinned.get(cid);
    if (!page) return;
    clearTimeout(st.pinTimers.get(cid));
    const timer = setTimeout(() => {
      st.pinTimers.delete(cid);
      if ([...st.observers].some((o) => o.cid === cid) || st.leases.has(cid)) return;
      st.pinned.delete(cid);
      try { runtime.unpinTaskPage?.(cid, page); } catch {}
      try { runtime.unbindCidPage?.(cid, page); } catch {}
      if (page !== runtime.page) void page.close?.().catch(() => {});
    }, PIN_RELEASE_GRACE_MS);
    timer.unref?.();
    st.pinTimers.set(cid, timer);
  }

  _ensureLoop(runtime, st, cid, readOnly) {
    if (st.loops.has(cid)) return;
    const loop = { busy: false, lastEnsureAt: 0, timer: null };
    const tick = async () => {
      if (loop.busy) return;
      if (![...st.observers].some((o) => o.cid === cid)) return;
      loop.busy = true;
      try {
        await this._captureAndBroadcast(runtime, st, cid, readOnly, loop);
      } catch {}
      loop.busy = false;
    };
    loop.timer = setInterval(() => void tick(), this.frameIntervalMs);
    loop.timer.unref?.();
    st.loops.set(cid, loop);
    void tick();
  }

  async _captureAndBroadcast(runtime, st, cid, readOnly, loop) {
    const page = await this._resolvePage(runtime, st, cid, { create: true }).catch((err) => {
      this._broadcast(st, cid, "status", {
        cid, state: "error", readOnly: Boolean(readOnly),
        message: err?.message || "Task browser unavailable",
        ...this._leasePayload(st, cid),
      });
      return null;
    });
    if (!page) {
      this._broadcast(st, cid, "status", {
        cid, state: "waiting_remote_browser", readOnly: Boolean(readOnly),
        ...this._leasePayload(st, cid),
      });
      return;
    }
    let info = await inspectRemoteBrowserSurface(page);
    if (!info.rect && Date.now() - loop.lastEnsureAt > 5000) {
      loop.lastEnsureAt = Date.now();
      info = await ensureGeminiRemoteBrowserOpen(page);
    }
    if (!info.rect) {
      // Fail closed: never screenshot the host page.
      this._broadcast(st, cid, "status", {
        cid,
        state: "waiting_remote_browser",
        readOnly: Boolean(readOnly),
        planStatusText: info.planStatusText || "",
        isUpstreamGenerating: Boolean(info.isUpstreamGenerating),
        ...this._leasePayload(st, cid),
      });
      return;
    }
    let shot = null;
    try {
      shot = await page.screenshot({ type: "jpeg", quality: 72, clip: info.rect });
    } catch {
      shot = null;
    }
    if (!shot) return;
    const base64 = Buffer.isBuffer(shot) ? shot.toString("base64") : String(shot);
    this._broadcast(st, cid, "frame", {
      cid,
      image: `data:image/jpeg;base64,${base64}`,
      width: info.rect.width,
      height: info.rect.height,
      readOnly: Boolean(readOnly),
      nativeInControl: Boolean(info.nativeInControl),
      canTakeControl: Boolean(info.canNativeTakeControl),
      planStatusText: info.planStatusText || "",
      isUpstreamGenerating: Boolean(info.isUpstreamGenerating),
      ts: Date.now(),
      ...this._leasePayload(st, cid),
    });
  }

  async takeover(runtime, { userId = "", cid = "" } = {}) {
    const clean = normCid(cid);
    const uid = String(userId || "");
    if (!clean || !uid) throw createTaskBrowserError(400, "FORBIDDEN", "Missing task takeover identity");
    const st = this._state(runtime);
    const existing = st.leases.get(clean);
    if (existing && existing.expiresAt > Date.now() && existing.userId !== uid) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "Another user is controlling this task browser");
    }
    const page = await this._resolvePage(runtime, st, clean, { create: true });
    if (!page) throw createTaskBrowserError(409, "UPSTREAM_BUSY", "Task browser page is not available");
    const info = await activateNativeGeminiTakeover(page);
    if (!info.rect) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "The remote browser is not open yet");
    }
    clearTimeout(existing?.timer);
    clearTimeout(existing?.disconnectTimer);
    const lease = {
      cid: clean,
      userId: uid,
      page,
      expiresAt: Date.now() + this.leaseTtlMs,
      timer: null,
      disconnectTimer: null,
    };
    lease.timer = setTimeout(() => {
      if (st.leases.get(clean) === lease) {
        void this.release(runtime, { userId: uid, cid: clean, reason: "idle_ttl" }).catch(() => {});
      }
    }, this.leaseTtlMs);
    lease.timer.unref?.();
    st.leases.set(clean, lease);
    const payload = { ok: true, ...this._leasePayload(st, clean), nativeInControl: Boolean(info.nativeInControl) };
    this._broadcast(st, clean, "lease", payload);
    return payload;
  }

  async release(runtime, { userId = "", cid = "", reason = "released", force = false } = {}) {
    const clean = normCid(cid);
    const uid = String(userId || "");
    const st = this._state(runtime);
    const lease = st.leases.get(clean);
    if (!lease) return { ok: true, released: false, ...this._leasePayload(st, clean) };
    if (!force && lease.userId !== uid) {
      throw createTaskBrowserError(403, "FORBIDDEN", "Only the user controlling this task browser can release it");
    }
    clearTimeout(lease.timer);
    clearTimeout(lease.disconnectTimer);
    st.leases.delete(clean);
    await relinquishNativeGeminiControl(lease.page).catch(() => {});
    const payload = { ok: true, released: true, reason, ...this._leasePayload(st, clean) };
    this._broadcast(st, clean, "lease", payload);
    if (![...st.observers].some((o) => o.cid === clean)) {
      this._schedulePinRelease(runtime, st, clean);
    }
    return payload;
  }

  async forwardInput(runtime, { userId = "", cid = "", input = {} } = {}) {
    const clean = normCid(cid);
    const uid = String(userId || "");
    const st = this._state(runtime);
    const lease = st.leases.get(clean);
    if (!lease || lease.expiresAt <= Date.now()) {
      if (lease) st.leases.delete(clean);
      throw createTaskBrowserError(403, "FORBIDDEN", "Take over the task browser before sending input");
    }
    if (lease.userId !== uid) {
      throw createTaskBrowserError(403, "FORBIDDEN", "Another user is controlling this task browser");
    }
    const normalized = normalizeTaskInputPayload(input);
    const page = lease.page;
    if (!page || (typeof page.isClosed === "function" && page.isClosed())) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "Task browser page closed");
    }
    const urlBefore = typeof page.url === "function" ? String(page.url() || "") : "";
    if (urlBefore && !urlMatchesConversationCid(urlBefore, clean)) {
      await this.release(runtime, { userId: uid, cid: clean, reason: "url_drift", force: true }).catch(() => {});
      throw createTaskBrowserError(403, "FORBIDDEN", "Task browser navigated away; control released");
    }
    const pagesBefore = page.context?.()?.pages?.()?.length ?? runtime?.context?.pages?.()?.length ?? null;

    const info = await inspectRemoteBrowserSurface(page);
    if (!info.rect) {
      throw createTaskBrowserError(403, "FORBIDDEN", "Remote browser surface is not visible; input refused");
    }

    const dispatch = async () => {
      const isKeyboard = ["keydown", "keyup", "key", "type", "text", "paste"].includes(normalized.type);
      if (isKeyboard) {
        const focused = await focusRemoteBrowserCanvas(page);
        if (!focused) {
          throw createTaskBrowserError(403, "FORBIDDEN", "Remote browser canvas does not hold focus; input refused");
        }
      }
      if (normalized.type === "wheel") {
        const pt = mapProportionalPoint(normalized, info.rect);
        await page.mouse.move(pt.x, pt.y);
        await page.mouse.wheel(normalized.deltaX, normalized.deltaY);
      } else if (["pointermove", "mousemove"].includes(normalized.type)) {
        const pt = mapProportionalPoint(normalized, info.rect);
        await page.mouse.move(pt.x, pt.y);
      } else if (normalized.type === "click") {
        const pt = mapProportionalPoint(normalized, info.rect);
        await page.mouse.click(pt.x, pt.y, { button: normalized.button });
      } else if (normalized.type === "mousedown" || normalized.type === "mouseup") {
        const pt = mapProportionalPoint(normalized, info.rect);
        await page.mouse.move(pt.x, pt.y);
        if (normalized.type === "mousedown") await page.mouse.down({ button: normalized.button });
        else await page.mouse.up({ button: normalized.button });
      } else if (["type", "text", "paste"].includes(normalized.type)) {
        if (typeof page.keyboard?.insertText === "function") await page.keyboard.insertText(normalized.text);
        else await page.keyboard.type(normalized.text);
      } else {
        const mods = normalized.modifiers.filter((m) => m !== "shift" || normalized.key.length > 1);
        const chord = [...mods.map((m) => (m === "control" ? "Control" : m === "meta" ? "Meta" : "Shift")), normalized.key]
          .filter((v, i, a) => a.indexOf(v) === i)
          .join("+");
        if (normalized.type === "keydown") await page.keyboard.down(chord);
        else if (normalized.type === "keyup") await page.keyboard.up(chord);
        else await page.keyboard.press(chord);
      }
    };

    if (runtime?.nativeX11Display && typeof runtime.withX11InputLock === "function") {
      await runtime.withX11InputLock(dispatch);
    } else {
      await dispatch();
    }

    // Popup / URL-drift guard after dispatch.
    const urlAfter = typeof page.url === "function" ? String(page.url() || "") : "";
    const pagesAfter = page.context?.()?.pages?.()?.length ?? runtime?.context?.pages?.()?.length ?? null;
    if ((urlAfter && !urlMatchesConversationCid(urlAfter, clean)) ||
        (pagesBefore !== null && pagesAfter !== null && pagesAfter > pagesBefore)) {
      try {
        const pages = page.context?.()?.pages?.() || runtime?.context?.pages?.() || [];
        for (const p of pages) {
          if (p !== page && p !== runtime.page && !st.pinned.has(clean)) continue;
          if (p !== page && ![...st.pinned.values()].includes(p) && p !== runtime.page) {
            void p.close?.().catch(() => {});
          }
        }
      } catch {}
      await this.release(runtime, { userId: uid, cid: clean, reason: "popup_or_drift", force: true }).catch(() => {});
      throw createTaskBrowserError(403, "FORBIDDEN", "Task browser spawned a popup or navigated away; control released");
    }

    // Sliding idle TTL.
    lease.expiresAt = Date.now() + this.leaseTtlMs;
    clearTimeout(lease.timer);
    lease.timer = setTimeout(() => {
      if (st.leases.get(clean) === lease) {
        void this.release(runtime, { userId: uid, cid: clean, reason: "idle_ttl" }).catch(() => {});
      }
    }, this.leaseTtlMs);
    lease.timer.unref?.();
    return { ok: true, ...this._leasePayload(st, clean) };
  }

  async forceReleaseSlot(runtime, reason = "slot_suspended") {
    const st = this._slots.get(String(runtime?.slotId || runtime?.id || "default"));
    if (!st) return { ok: true, released: 0 };
    let released = 0;
    for (const [cid, lease] of [...st.leases.entries()]) {
      clearTimeout(lease.timer);
      clearTimeout(lease.disconnectTimer);
      st.leases.delete(cid);
      await relinquishNativeGeminiControl(lease.page).catch(() => {});
      released += 1;
      this._broadcast(st, cid, "lease", { ok: true, released: true, reason, ...this._leasePayload(st, cid) });
    }
    return { ok: true, released };
  }

  async dispose(runtimeOrSlotId) {
    const slotId = typeof runtimeOrSlotId === "string"
      ? runtimeOrSlotId
      : String(runtimeOrSlotId?.slotId || runtimeOrSlotId?.id || "default");
    const st = this._slots.get(slotId);
    if (!st) return { ok: true };
    await this.forceReleaseSlot(st.runtime, "disposed").catch(() => {});
    for (const obs of [...st.observers]) obs.close();
    for (const loop of st.loops.values()) clearInterval(loop.timer);
    for (const timer of st.pinTimers.values()) clearTimeout(timer);
    for (const [cid, page] of st.pinned.entries()) {
      try { st.runtime?.unpinTaskPage?.(cid, page); } catch {}
      if (page !== st.runtime?.page) void page.close?.().catch(() => {});
    }
    this._slots.delete(slotId);
    return { ok: true };
  }
}

export function createTaskBrowserController(options = {}) {
  return new SlotTaskBrowserController(options);
}

const defaultController = createTaskBrowserController();
export const taskBrowserController = defaultController;
export const attachTaskStream = (runtime, req, res, opts) => defaultController.attachStream(runtime, req, res, opts);
export const takeoverTask = (runtime, opts) => defaultController.takeover(runtime, opts);
export const releaseTask = (runtime, opts) => defaultController.release(runtime, opts);
export const forwardTaskInput = (runtime, opts) => defaultController.forwardInput(runtime, opts);
export const getTaskBrowserState = (runtime, cid) => defaultController.getState(runtime, cid);
export const forceReleaseTaskForSlot = (runtime, reason) => defaultController.forceReleaseSlot(runtime, reason);
export const disposeTaskBrowser = (runtimeOrSlotId) => defaultController.dispose(runtimeOrSlotId);
