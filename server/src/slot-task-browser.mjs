import crypto from "node:crypto";
import { RELAY_ERROR_CODES, createRelayError } from "./relay-provider.mjs";
import { isGeminiAppUrl } from "./gemini-auth-state.mjs";

/**
 * Gemini Task-Mode Live Remote Browser Controller (M05):
 * - Read-only GET SSE live screen stream backed by Playwright CDP `Page.startScreencast`,
 *   with seamless automatic degradation to throttled `page.screenshot` when CDP is unavailable.
 * - Multi-observer fan-out with per-observer backpressure coalescing (`writableNeedDrain`),
 *   15-second `: keep-alive\n\n` heartbeats, and automatic capture teardown when all observers leave.
 * - Slot-level single-owner user-bound takeover lease via `runtime.acquireTaskLease` &
 *   `runtime.releaseTaskLease` (freezing concurrent page navigation while active).
 * - Proportional viewport input forwarding (`click`, `dblclick`, `drag`, `wheel`, `key`, `type`, `paste`)
 *   with strict 403 FORBIDDEN enforcement against non-owner input forwarding or non-owner release.
 * - Four-way automatic unlock back to AI: release button, panel close / route-switch beacon,
 *   owner SSE disconnect, and 120-second idle timeout. `releaseTask` is strictly idempotent.
 */

export const DEFAULT_TASK_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
export const DEFAULT_TASK_LEASE_TTL_MS = 120_000;
export const DEFAULT_TASK_HEARTBEAT_MS = 15_000;
export const DEFAULT_CDP_MIN_FRAME_INTERVAL_MS = 150;
export const DEFAULT_FALLBACK_CAPTURE_INTERVAL_MS = 500;
export const DEFAULT_CDP_QUALITY = 65;
export const DEFAULT_REMOTE_BROWSER_QUALITY = 72;
export const DEFAULT_CDP_STARTUP_TIMEOUT_MS = 1500;
export const DEFAULT_CLIP_TAKEOVER_INTERVAL_MS = 180;
export const DEFAULT_CLIP_ACTIVE_INTERVAL_MS = 350;
export const DEFAULT_CLIP_IDLE_INTERVAL_MS = 900;
export const DEFAULT_ACTIVITY_SYNC_THROTTLE_MS = 900;

export const SUPPORTED_TASK_INPUT_TYPES = Object.freeze([
  "click",
  "dblclick",
  "double_click",
  "drag",
  "mousedown",
  "mouseup",
  "mousemove",
  "wheel",
  "scroll",
  "key",
  "keydown",
  "press",
  "type",
  "paste",
]);

const SUPPORTED_INPUT_SET = new Set(SUPPORTED_TASK_INPUT_TYPES);
const ALLOWED_BUTTONS = new Set(["left", "middle", "right"]);
const MODIFIER_ONLY_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "NumLock", "ScrollLock"]);
const RECOGNIZED_ERROR_CODE_SET = new Set(RELAY_ERROR_CODES);
const MAX_TYPE_CHARS = 16 * 1024;
const MAX_PASTE_CHARS = 64 * 1024;
const MAX_WHEEL_DELTA = 4000;
const MIN_LEASE_TTL_MS = 20;
const MAX_LEASE_TTL_MS = 10 * 60 * 1000;

export function createTaskBrowserError(status, code, message, cause = null) {
  const safeCode = RECOGNIZED_ERROR_CODE_SET.has(code) ? code : "PROXY_10808_ERROR";
  return createRelayError(status, safeCode, String(message || "任务远程控制操作失败"), cause);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizeViewport(rawViewport) {
  const w = Number(rawViewport?.width);
  const h = Number(rawViewport?.height);
  if (Number.isFinite(w) && w >= 1 && Number.isFinite(h) && h >= 1) {
    return { width: Math.round(w), height: Math.round(h) };
  }
  return { ...DEFAULT_TASK_VIEWPORT };
}

function resolveOptionalSourceViewport(payload = {}, explicitSource = null) {
  const src = explicitSource || payload?.viewport || null;
  const w = Number(src?.width ?? payload?.viewportWidth ?? payload?.sourceWidth);
  const h = Number(src?.height ?? payload?.viewportHeight ?? payload?.sourceHeight);
  if (Number.isFinite(w) && w >= 1 && Number.isFinite(h) && h >= 1) {
    return { width: w, height: h };
  }
  return null;
}

function parseFiniteCoordinate(value) {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function isTaskNavigationFrozen(runtime, nowMs = Date.now(), cid = "") {
  if (!runtime || typeof runtime.getTaskLease !== "function") return false;
  const lease = runtime.getTaskLease(cid);
  if (!lease || typeof lease !== "object" || lease.active === false || !lease.userId) return false;
  const exp = Number(lease.expiresAt);
  if (!Number.isFinite(exp) || exp <= 0) return true;
  return exp > nowMs;
}

export function mapProportionalPoint(rawPoint = {}, realViewport = DEFAULT_TASK_VIEWPORT, sourceViewport = null) {
  const vp = normalizeViewport(realViewport);
  const srcVp = resolveOptionalSourceViewport(rawPoint, sourceViewport);

  const nxVal = parseFiniteCoordinate(rawPoint?.nx ?? rawPoint?.rx);
  const nyVal = parseFiniteCoordinate(rawPoint?.ny ?? rawPoint?.ry);
  if (nxVal !== null && nyVal !== null) {
    const nx = clamp(nxVal, 0, 1);
    const ny = clamp(nyVal, 0, 1);
    return {
      x: clamp(Math.round(nx * vp.width), 0, Math.max(0, vp.width - 1)),
      y: clamp(Math.round(ny * vp.height), 0, Math.max(0, vp.height - 1)),
    };
  }

  const px = parseFiniteCoordinate(rawPoint?.x);
  const py = parseFiniteCoordinate(rawPoint?.y);
  if (px === null || py === null) {
    throw createTaskBrowserError(400, "FORBIDDEN", "缺少有效的视口坐标");
  }

  if (srcVp) {
    const scaledX = (px / srcVp.width) * vp.width;
    const scaledY = (py / srcVp.height) * vp.height;
    return {
      x: clamp(Math.round(scaledX), 0, Math.max(0, vp.width - 1)),
      y: clamp(Math.round(scaledY), 0, Math.max(0, vp.height - 1)),
    };
  }

  return {
    x: clamp(Math.round(px), 0, Math.max(0, vp.width - 1)),
    y: clamp(Math.round(py), 0, Math.max(0, vp.height - 1)),
  };
}

function normalizeButton(raw) {
  const b = String(raw ?? "left").trim().toLowerCase() || "left";
  return ALLOWED_BUTTONS.has(b) ? b : "left";
}

function normalizeRawKey(rawInput) {
  if (rawInput === null || rawInput === undefined) return "";
  const str = String(rawInput);
  if (str === " ") return "Space";
  const trimmed = str.trim();
  if (!trimmed) return "";
  if (trimmed === "Spacebar") return "Space";
  return trimmed;
}

function normalizeKeyChord(payload = {}) {
  const keyName = normalizeRawKey(payload.key);
  if (!keyName) {
    throw createTaskBrowserError(400, "FORBIDDEN", "缺少有效的按键名称");
  }
  if (MODIFIER_ONLY_KEYS.has(keyName)) {
    throw createTaskBrowserError(400, "FORBIDDEN", "不支持单独转发修饰键");
  }

  const hasNonShiftModifier = Boolean(payload.ctrlKey || payload.metaKey || payload.altKey);
  const parts = [];
  if (payload.ctrlKey) parts.push("Control");
  if (payload.metaKey) parts.push("Meta");
  if (payload.altKey) parts.push("Alt");
  if (payload.shiftKey && (keyName.length > 1 || hasNonShiftModifier)) {
    parts.push("Shift");
  }
  parts.push(keyName);
  return parts.join("+");
}

export function normalizeTaskInputPayload(payload = {}, realViewport = DEFAULT_TASK_VIEWPORT) {
  if (!payload || typeof payload !== "object") {
    throw createTaskBrowserError(400, "FORBIDDEN", "无效的任务输入载荷");
  }

  const rawType = String(payload.type ?? "").trim().toLowerCase();
  if (!SUPPORTED_INPUT_SET.has(rawType)) {
    throw createTaskBrowserError(400, "FORBIDDEN", "不支持的任务交互输入类型");
  }

  const vp = normalizeViewport(realViewport);
  const srcVp = resolveOptionalSourceViewport(payload);

  if (rawType === "click" || rawType === "dblclick" || rawType === "double_click") {
    const pt = mapProportionalPoint(payload, vp, srcVp);
    const isDouble = rawType === "dblclick" || rawType === "double_click" || Number(payload.clickCount) === 2;
    return {
      type: isDouble ? "dblclick" : "click",
      x: pt.x,
      y: pt.y,
      button: normalizeButton(payload.button),
      clickCount: isDouble ? 2 : 1,
    };
  }

  if (rawType === "drag") {
    const startPt = mapProportionalPoint(
      {
        x: payload.fromX ?? payload.startX ?? payload.x,
        y: payload.fromY ?? payload.startY ?? payload.y,
        nx: payload.fromNx ?? payload.startNx,
        ny: payload.fromNy ?? payload.startNy,
      },
      vp,
      srcVp
    );
    const endPt = mapProportionalPoint(
      {
        x: payload.toX ?? payload.endX ?? payload.x,
        y: payload.toY ?? payload.endY ?? payload.y,
        nx: payload.toNx ?? payload.endNx,
        ny: payload.toNy ?? payload.endNy,
      },
      vp,
      srcVp
    );
    const rawSteps = Number(payload.steps);
    const steps = Number.isFinite(rawSteps) ? clamp(Math.round(rawSteps), 2, 40) : 10;
    return {
      type: "drag",
      fromX: startPt.x,
      fromY: startPt.y,
      toX: endPt.x,
      toY: endPt.y,
      button: normalizeButton(payload.button),
      steps,
    };
  }

  if (rawType === "mousedown" || rawType === "mouseup" || rawType === "mousemove") {
    const pt = mapProportionalPoint(payload, vp, srcVp);
    return {
      type: rawType,
      x: pt.x,
      y: pt.y,
      button: normalizeButton(payload.button),
    };
  }

  if (rawType === "wheel" || rawType === "scroll") {
    const hasAnyCoordInput =
      payload.x !== undefined ||
      payload.y !== undefined ||
      payload.nx !== undefined ||
      payload.ny !== undefined ||
      payload.rx !== undefined ||
      payload.ry !== undefined;
    const pt = hasAnyCoordInput
      ? mapProportionalPoint(payload, vp, srcVp)
      : { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2) };
    const deltaX = clamp(Math.round(Number(payload.deltaX ?? 0) || 0), -MAX_WHEEL_DELTA, MAX_WHEEL_DELTA);
    const deltaY = clamp(Math.round(Number(payload.deltaY ?? 0) || 0), -MAX_WHEEL_DELTA, MAX_WHEEL_DELTA);
    return {
      type: "wheel",
      x: pt.x,
      y: pt.y,
      deltaX,
      deltaY,
    };
  }

  if (rawType === "key" || rawType === "keydown" || rawType === "press") {
    const chord = normalizeKeyChord(payload);
    const keyName = normalizeRawKey(payload.key);
    return {
      type: "key",
      key: keyName,
      chord,
    };
  }

  if (rawType === "type") {
    if (typeof payload.text !== "string" || payload.text.length === 0) {
      throw createTaskBrowserError(400, "FORBIDDEN", "缺少需要键入的文本内容");
    }
    if (payload.text.length > MAX_TYPE_CHARS) {
      throw createTaskBrowserError(400, "FORBIDDEN", "键入文本超出长度限制");
    }
    return {
      type: "type",
      text: payload.text,
    };
  }

  // paste
  if (typeof payload.text !== "string" || payload.text.length === 0) {
    throw createTaskBrowserError(400, "FORBIDDEN", "缺少需要粘贴的剪贴板文本内容");
  }
  if (payload.text.length > MAX_PASTE_CHARS) {
    throw createTaskBrowserError(400, "FORBIDDEN", "粘贴文本超出长度限制");
  }
  return {
    type: "paste",
    text: payload.text,
  };
}

function formatSseEvent(eventName, data) {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

function safeReadPageMeta(page) {
  let url = "";
  let viewport = { ...DEFAULT_TASK_VIEWPORT };
  let hasExplicitViewport = false;
  try {
    if (typeof page?.url === "function") {
      url = String(page.url() || "");
    }
  } catch {}
  try {
    if (typeof page?.viewportSize === "function") {
      const vp = page.viewportSize();
      if (vp && vp.width > 0 && vp.height > 0) {
        viewport = { width: Math.round(vp.width), height: Math.round(vp.height) };
        hasExplicitViewport = true;
      }
    }
  } catch {}
  return { url, viewport, hasExplicitViewport };
}

function assertRuntime(runtime) {
  if (!runtime || typeof runtime !== "object" || !String(runtime.slotId || "").trim()) {
    throw createTaskBrowserError(502, "PROXY_10808_ERROR", "账号槽位运行上下文不可用");
  }
  return runtime;
}

function computeFastFrameSignature(base64Str) {
  const s = String(base64Str || "");
  if (!s) return "";
  const len = s.length;
  if (len <= 192) return `${len}:${s}`;
  const mid = Math.floor(len / 2);
  return `${len}:${s.slice(0, 64)}:${s.slice(mid - 32, mid + 32)}:${s.slice(-64)}`;
}

function isRealGeminiConversationCid(rawCid) {
  const c = String(rawCid || "").trim();
  if (!c || c === "__pending__" || c.startsWith("temp:") || c.startsWith("pending")) {
    return false;
  }
  return /^[a-zA-Z0-9_-]{8,80}$/.test(c);
}

/**
 * Security boundary: ANY Google / Gemini host page or browser chrome URL is strictly protected.
 * Never stream full-page host pixels and never allow takeover/input outside the verified
 * sandboxed cloud browser viewport (<vnc-viewer> canvas or .iframe-container).
 */
export function isProtectedHostPageUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return false;
  if (/^(?:chrome|chrome-extension|edge|devtools):/i.test(raw)) return true;
  try {
    const u = new URL(raw);
    const h = u.hostname.toLowerCase();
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

const BLOCKED_HOST_ESCAPE_CHORDS = new Set([
  "control+l",
  "control+t",
  "control+n",
  "control+w",
  "control+u",
  "control+j",
  "control+h",
  "control+shift+i",
  "control+shift+j",
  "control+shift+n",
  "control+shift+t",
  "control+shift+delete",
  "alt+d",
  "alt+f4",
  "f12",
  "meta+l",
  "meta+t",
  "meta+n",
  "meta+w",
  "meta+q",
  "meta+alt+i",
]);

function isBlockedHostEscapeShortcut(chord) {
  const norm = String(chord || "").trim().toLowerCase();
  if (!norm) return false;
  return BLOCKED_HOST_ESCAPE_CHORDS.has(norm);
}

const EMPTY_SURFACE_INFO = Object.freeze({
  isRealDom: false,
  rect: null,
  targetKind: "full_page",
  nativeInControl: false,
  canNativeTakeControl: false,
  canOpenRemoteBrowser: false,
  pageCid: "",
  activitySig: "",
  isUpstreamGenerating: false,
  planStatusText: "",
  turnCount: 0,
});

function isEnforcedProtectedHostPage(page, surfaceInfo = null) {
  const url = safeReadPageMeta(page).url;
  if (!isProtectedHostPageUrl(url)) return false;
  // Fail-closed on EVERY real Playwright/Chromium page (even mid-navigation when evaluate returns EMPTY_SURFACE_INFO),
  // while permitting lightweight synthetic unit-test mock pages that lack Playwright's mainFrame/DOM.
  return Boolean(surfaceInfo?.isRealDom === true || typeof page?.mainFrame === "function");
}

/**
 * Inspects the Gemini page (< 1ms DOM eval) to locate the native cloud Chrome `<vnc-viewer> canvas`
 * (or `<computer-use-panel>` viewport) plus takeover state and a tiny conversation-activity fingerprint.
 * Safely returns EMPTY_SURFACE_INFO on synthetic test mocks or non-Gemini pages.
 */
export async function inspectRemoteBrowserSurface(page) {
  if (!page || typeof page.evaluate !== "function") return EMPTY_SURFACE_INFO;
  if (typeof page.isClosed === "function" && page.isClosed()) return EMPTY_SURFACE_INFO;
  try {
    const res = await page.evaluate(() => {
      const vw = Math.max(1, window.innerWidth || document.documentElement?.clientWidth || 1280);
      const vh = Math.max(1, window.innerHeight || document.documentElement?.clientHeight || 800);
      const isVisible = (el, minW = 1, minH = 1) => {
        if (!el) return null;
        const cs = window.getComputedStyle(el);
        if (!cs || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) {
          return null;
        }
        const r = el.getBoundingClientRect();
        if (!r || r.width < minW || r.height < minH) return null;
        const x = Math.max(0, Math.floor(r.left));
        const y = Math.max(0, Math.floor(r.top));
        const right = Math.min(vw, Math.ceil(r.right));
        const bottom = Math.min(vh, Math.ceil(r.bottom));
        const width = Math.max(0, right - x);
        const height = Math.max(0, bottom - y);
        if (width < minW || height < minH) return null;
        return { x, y, width, height };
      };

      let rect = null;
      let targetKind = "full_page";

      const findFirstVisible = (root, sel, minW = 120, minH = 100) => {
        try {
          const nodes = Array.from(root.querySelectorAll(sel));
          for (const el of nodes) {
            const r = isVisible(el, minW, minH);
            if (r) return r;
          }
        } catch {}
        return null;
      };

      const p1Selectors = [
        'vnc-viewer [data-test-id="vnc-viewer-screen"] canvas',
        "vnc-viewer canvas",
        "computer-use-panel canvas",
        "vnc-viewer video",
        "computer-use-panel video",
      ];
      for (const sel of p1Selectors) {
        const r = findFirstVisible(document, sel, 120, 100);
        if (r) {
          rect = r;
          targetKind = "vnc_canvas";
          break;
        }
      }

      if (!rect) {
        const shadowHosts = Array.from(document.querySelectorAll("vnc-viewer, computer-use-panel"));
        for (const host of shadowHosts) {
          if (!host?.shadowRoot) continue;
          const r = findFirstVisible(host.shadowRoot, "canvas, video, iframe", 120, 100);
          if (r) {
            rect = r;
            targetKind = "vnc_canvas";
            break;
          }
        }
      }

      if (!rect) {
        const p2Selectors = [
          "computer-use-panel .iframe-container iframe",
          "computer-use-panel .iframe-container img.screenshot:not(.screenshot-hidden)",
          "computer-use-panel .iframe-container img",
          'computer-use-panel [data-test-id="vnc-viewer-screen"]',
          "computer-use-panel .iframe-container",
        ];
        for (const sel of p2Selectors) {
          const r = findFirstVisible(document, sel, 120, 100);
          if (r) {
            rect = r;
            targetKind = "remote_browser_screen";
            break;
          }
        }
      }

      const nativeInControl = Boolean(
        isVisible(document.querySelector('button[data-test-id="relinquish-control-button"]')) ||
          isVisible(document.querySelector('button[data-test-id="mobile-relinquish-control-button"]')) ||
          document.querySelector("computer-use-panel .in-control")
      );
      const canNativeTakeControl = Boolean(
        document.querySelector('button[data-test-id="take-control-button"], button[data-test-id="mobile-take-control-button"]')
      );
      const canOpenRemoteBrowser = Boolean(
        findFirstVisible(document, 'button[data-test-id="remy-combined-metadata-button"]', 16, 16) ||
          findFirstVisible(document, 'button[data-test-id="remy-computer-use-button"]', 16, 16) ||
          findFirstVisible(document, 'button[aria-label*="remote browser" i]', 16, 16) ||
          findFirstVisible(document, 'button[aria-label*="远程浏览器"]', 16, 16) ||
          findFirstVisible(document, 'button[aria-label*="远程电脑"]', 16, 16) ||
          findFirstVisible(document, "computer-use-action-menu button", 16, 16)
      );

      // Lightweight < 1ms conversation activity fingerprint (zero heavy serialization)
      const pathMatch = String(location.pathname || "").match(/\/app\/([a-zA-Z0-9_-]+)/);
      const pageCid = pathMatch ? pathMatch[1] : "";
      const userCount = document.querySelectorAll('user-query, user-query-content, [data-role="user"]').length;
      const modelEls = document.querySelectorAll('model-response, [data-role="model"]');
      const lastModel = modelEls.length > 0 ? modelEls[modelEls.length - 1] : null;
      const lastModelText = lastModel ? String(lastModel.innerText || lastModel.textContent || "") : "";
      const stopCandidates = Array.from(
        document.querySelectorAll(
          'input-area-v2 button[aria-label*="Stop" i], input-area-v2 button[aria-label*="停止"], .send-button-container button[aria-label*="Stop" i], button.stop-button, button[data-test-id="stop-button"], button.stop-task-button'
        )
      );
      const isUpstreamGenerating = stopCandidates.some((b) => Boolean(isVisible(b, 8, 8)));
      const planPillEl = document.querySelector("remy-plan-pill button, .remy-plan-pill");
      const planStatusText = planPillEl ? String(planPillEl.textContent || "").replace(/\s+/g, " ").trim() : "";
      const turnCount = userCount + modelEls.length;
      const activitySig = `${pageCid}|${userCount}|${modelEls.length}|${lastModelText.length}|${lastModelText.slice(-48)}|${isUpstreamGenerating ? 1 : 0}|${planStatusText}`;

      return {
        __g2gSurface: true,
        rect,
        targetKind,
        nativeInControl,
        canNativeTakeControl,
        canOpenRemoteBrowser,
        pageCid,
        activitySig,
        isUpstreamGenerating,
        planStatusText,
        turnCount,
      };
    });
    if (!res || typeof res !== "object" || res.__g2gSurface !== true) {
      return EMPTY_SURFACE_INFO;
    }
    return {
      isRealDom: true,
      rect: res.rect && res.rect.width >= 100 && res.rect.height >= 80 ? res.rect : null,
      targetKind: String(res.targetKind || "full_page"),
      nativeInControl: Boolean(res.nativeInControl),
      canNativeTakeControl: Boolean(res.canNativeTakeControl),
      canOpenRemoteBrowser: Boolean(res.canOpenRemoteBrowser),
      pageCid: String(res.pageCid || ""),
      activitySig: String(res.activitySig || ""),
      isUpstreamGenerating: Boolean(res.isUpstreamGenerating),
      planStatusText: String(res.planStatusText || ""),
      turnCount: Number(res.turnCount) || 0,
    };
  } catch {
    return EMPTY_SURFACE_INFO;
  }
}

export async function ensureGeminiRemoteBrowserOpen(page) {
  let info = await inspectRemoteBrowserSurface(page);
  if (info.rect || !info.canOpenRemoteBrowser) return info;

  try {
    const openedMenu = await page.evaluate(() => {
      const btn =
        document.querySelector('button[data-test-id="remy-combined-metadata-button"]') ||
        document.querySelector('button[data-test-id="remy-computer-use-button"]') ||
        document.querySelector('button[aria-label*="remote browser" i]') ||
        document.querySelector('button[aria-label*="远程浏览器"]') ||
        document.querySelector('button[aria-label*="远程电脑"]') ||
        document.querySelector("computer-use-action-menu button");
      if (!btn) return false;
      btn.click();
      return true;
    });
    if (openedMenu !== true) return info;

    await new Promise((r) => setTimeout(r, 220));
    info = await inspectRemoteBrowserSurface(page);
    if (info.rect) return info;

    const menuAction = await page.evaluate(() => {
      const menuRoot = document.querySelector(
        '.remy-computer-use-menu, .cdk-overlay-container [role="menu"], .mat-mdc-menu-content'
      );
      if (!menuRoot) {
        return { hasMenu: false, clicked: false };
      }
      const items = Array.from(
        document.querySelectorAll(
          '.remy-computer-use-menu button[role="menuitem"], .cdk-overlay-container button[role="menuitem"], [role="menu"] button[role="menuitem"], .mat-mdc-menu-content button'
        )
      );
      let target = items.find((el) =>
        /view remote browser|remote browser|远程浏览器|查看远程浏览器|查看浏览器/i.test(
          String(el.innerText || el.textContent || "")
        )
      );
      if (!target) {
        const remyMenuItems = Array.from(
          document.querySelectorAll('.remy-computer-use-menu button[role="menuitem"], .remy-computer-use-menu button')
        );
        target = remyMenuItems.find(
          (el) => !/executed code|view code|代码/i.test(String(el.innerText || el.textContent || ""))
        );
      }
      if (!target) return { hasMenu: true, clicked: false };
      target.click();
      return { hasMenu: true, clicked: true };
    });
    if (menuAction && menuAction.hasMenu === true && menuAction.clicked !== true) {
      // Dismiss menu if "View remote browser" wasn't present (e.g., code-only task)
      await page.keyboard?.press?.("Escape").catch(() => {});
      return info;
    }

    for (let i = 0; i < 32; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      info = await inspectRemoteBrowserSurface(page);
      if (info.rect) return info;
    }
  } catch {
    // Non-fatal: fall back gracefully
  }
  return info;
}

export async function activateNativeGeminiTakeover(page) {
  let info = await ensureGeminiRemoteBrowserOpen(page);
  if (info.nativeInControl) return info;
  if (!info.canNativeTakeControl && !info.rect) return info;

  try {
    // Hover over vnc-viewer if present so scrim reveals cleanly, then click native take-control button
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
        await new Promise((r) => setTimeout(r, 120));
        info = await inspectRemoteBrowserSurface(page);
        if (info.nativeInControl) return info;
      }
    }
  } catch {
    // Ignore native takeover error
  }
  return await inspectRemoteBrowserSurface(page);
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
      await new Promise((r) => setTimeout(r, 260));
      // Move pointer away from <vnc-viewer> so Gemini's hover scrim ("Take over task") dismisses cleanly
      if (page.mouse?.move) {
        await page.mouse.move(4, 4).catch(() => {});
      }
      return { relinquishedNative: true };
    }
  } catch {
    // Ignore
  }
  return { relinquishedNative: false };
}

async function focusRemoteBrowserCanvas(page) {
  if (!page || typeof page.evaluate !== "function") return false;
  try {
    const focused = await page.evaluate(() => {
      const canvas =
        document.querySelector('vnc-viewer [data-test-id="vnc-viewer-screen"] canvas') ||
        document.querySelector("vnc-viewer canvas") ||
        document.querySelector("computer-use-panel canvas");
      if (!canvas) return false;
      if (document.activeElement !== canvas && typeof canvas.focus === "function") {
        if (!canvas.hasAttribute("tabindex")) {
          canvas.setAttribute("tabindex", "-1");
        }
        canvas.focus();
      }
      return document.activeElement === canvas;
    });
    return focused === true;
  } catch {
    return false;
  }
}

export class SlotTaskBrowserController {
  constructor(options = {}) {
    this._leaseTtlMs = clamp(
      Number(options.leaseTtlMs ?? DEFAULT_TASK_LEASE_TTL_MS) || DEFAULT_TASK_LEASE_TTL_MS,
      MIN_LEASE_TTL_MS,
      MAX_LEASE_TTL_MS
    );
    this._heartbeatIntervalMs = Math.max(
      20,
      Number(options.heartbeatIntervalMs ?? DEFAULT_TASK_HEARTBEAT_MS) || DEFAULT_TASK_HEARTBEAT_MS
    );
    this._cdpMinFrameIntervalMs = Math.max(
      16,
      Number(options.cdpMinFrameIntervalMs ?? DEFAULT_CDP_MIN_FRAME_INTERVAL_MS) || DEFAULT_CDP_MIN_FRAME_INTERVAL_MS
    );
    this._fallbackCaptureIntervalMs = Math.max(
      25,
      Number(options.fallbackCaptureIntervalMs ?? DEFAULT_FALLBACK_CAPTURE_INTERVAL_MS) ||
        DEFAULT_FALLBACK_CAPTURE_INTERVAL_MS
    );
    this._cdpStartupTimeoutMs = Math.max(
      50,
      Number(options.cdpStartupTimeoutMs ?? DEFAULT_CDP_STARTUP_TIMEOUT_MS) || DEFAULT_CDP_STARTUP_TIMEOUT_MS
    );
    this._disconnectReleaseGraceMs = Math.max(0, Number(options.disconnectReleaseGraceMs ?? 0) || 0);
    this._nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
    this._slots = new Map();
  }

  _makeStreamKey(slotId, cid = "") {
    const sid = String(slotId || "").trim();
    const cleanCid = String(cid || "").trim();
    return cleanCid ? `${sid}::${cleanCid}` : sid;
  }

  _getStreamState(slotId, cid = "") {
    const sid = String(slotId || "").trim();
    const cleanCid = String(cid || "").trim();
    const key = this._makeStreamKey(sid, cleanCid);
    let state = this._slots.get(key);
    if (!state) {
      state = {
        key,
        slotId: sid,
        streamCid: cleanCid,
        runtime: null,
        observers: new Set(),
        mode: "idle", // "idle" | "cdp" | "fallback_screenshot" | "remote_browser_clip" | "waiting_remote_browser"
        cdpSession: null,
        cdpFrameHandler: null,
        cdpStartupTimer: null,
        cdpReceivedFirstFrame: false,
        lastBroadcastAt: 0,
        fallbackTimer: null,
        clipTimer: null,
        surfaceProbeTimer: null,
        activeCropRect: null, // { x, y, width, height, targetKind }
        activeCid: cleanCid,
        dedicatedPage: null,
        ownedDedicatedTab: false,
        pinnedPage: null,
        lastFrameSig: "",
        lastActivitySig: "",
        lastActivitySyncAt: 0,
        activitySyncInFlight: false,
        lastAutoOpenAttemptAt: 0,
        autoOpenInFlight: false,
        captureInFlight: false,
        postInputCaptureTimer: null,
        lastFrame: null,
        idleTimer: null,
        disconnectGraceTimer: null,
        activeLeaseTtlMs: null,
        disposing: false,
        inputChain: Promise.resolve(),
        startingCapture: false,
      };
      this._slots.set(key, state);
    }
    return state;
  }

  _getSlotState(slotId) {
    return this._getStreamState(slotId, "");
  }

  _getSlotStates(slotId) {
    const sid = String(slotId || "").trim();
    const out = [];
    for (const state of this._slots.values()) {
      if (state && state.slotId === sid) {
        out.push(state);
      }
    }
    return out;
  }

  _findExistingState(slotId, cid = "") {
    const sid = String(slotId || "").trim();
    const cleanCid = String(cid || "").trim();
    if (cleanCid) {
      const exact = this._slots.get(this._makeStreamKey(sid, cleanCid));
      if (exact) return exact;
      const fallback = this._slots.get(sid);
      if (fallback && (!fallback.activeCid || fallback.activeCid === cleanCid)) {
        return fallback;
      }
      return null;
    }
    const slotWide = this._slots.get(sid);
    if (slotWide) return slotWide;
    const all = this._getSlotStates(sid);
    return all.find((s) => s.observers.size > 0 || s.mode !== "idle") || all[0] || null;
  }

  _getActiveLease(runtime, cid = "") {
    if (!runtime || typeof runtime.getTaskLease !== "function") return null;
    const cleanCid = String(cid || "").trim();
    const lease = runtime.getTaskLease(cleanCid);
    if (!lease || typeof lease !== "object" || lease.active === false || !lease.userId) return null;
    const now = this._nowFn();
    const exp = Number(lease.expiresAt);
    if (Number.isFinite(exp) && exp > 0 && exp <= now) {
      return null;
    }
    return lease;
  }

  _writeObserverEvent(observer, eventName, payload, { isFrame = false } = {}) {
    if (observer.closed || observer.res.writableEnded || observer.res.destroyed) {
      return;
    }
    const serialized = formatSseEvent(eventName, payload);
    if (isFrame && (observer.res.writableNeedDrain || observer.backpressured)) {
      // Single-frame coalescing backpressure for slow consumers: keep only latest frame
      observer.pendingFramePayload = payload;
      if (!observer.drainAttached && typeof observer.res.once === "function") {
        observer.drainAttached = true;
        observer.res.once("drain", observer.onDrain);
      }
      return;
    }
    try {
      const ok = observer.res.write(serialized);
      if (isFrame && ok === false) {
        observer.backpressured = true;
        if (!observer.drainAttached && typeof observer.res.once === "function") {
          observer.drainAttached = true;
          observer.res.once("drain", observer.onDrain);
        }
      }
    } catch {
      observer.cleanup();
    }
  }

  _broadcastEvent(state, eventName, payload, { isFrame = false } = {}) {
    for (const observer of Array.from(state.observers)) {
      this._writeObserverEvent(observer, eventName, payload, { isFrame });
    }
  }

  _clearIdleTimer(state) {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  _clearDisconnectGraceTimer(state) {
    if (state.disconnectGraceTimer) {
      clearTimeout(state.disconnectGraceTimer);
      state.disconnectGraceTimer = null;
    }
  }

  _armIdleTimer(state, runtime, { userId, cid, ttlMs }) {
    this._clearIdleTimer(state);
    if (state.disposing) return;
    const targetCid = String(cid || state.streamCid || state.activeCid || "").trim();
    const delay = clamp(Number(ttlMs) || this._leaseTtlMs, MIN_LEASE_TTL_MS, MAX_LEASE_TTL_MS);
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (state.disposing) return;
      const currentLease = typeof runtime.getTaskLease === "function" ? runtime.getTaskLease(targetCid) : null;
      if (!currentLease || currentLease.active === false || currentLease.userId !== userId) return;
      this.releaseTask(runtime, {
        userId,
        cid: currentLease.cid || targetCid,
        force: true,
        reason: "idle_timeout",
      }).catch(() => {});
    }, delay);
    state.idleTimer.unref?.();
  }

  async _stopCapture(state, { releaseTab = false } = {}) {
    if (state.cdpStartupTimer) {
      clearTimeout(state.cdpStartupTimer);
      state.cdpStartupTimer = null;
    }
    if (state.fallbackTimer) {
      clearInterval(state.fallbackTimer);
      state.fallbackTimer = null;
    }
    if (state.clipTimer) {
      clearTimeout(state.clipTimer);
      state.clipTimer = null;
    }
    if (state.surfaceProbeTimer) {
      clearInterval(state.surfaceProbeTimer);
      state.surfaceProbeTimer = null;
    }
    if (state.postInputCaptureTimer) {
      clearTimeout(state.postInputCaptureTimer);
      state.postInputCaptureTimer = null;
    }
    const prevCid = state.activeCid || state.streamCid || "";
    state.cdpReceivedFirstFrame = false;
    state.activeCropRect = null;
    if (releaseTab) {
      state.activeCid = state.streamCid || "";
    }
    state.lastFrame = null;
    state.lastFrameSig = "";
    state.lastAutoOpenAttemptAt = 0;
    state.autoOpenInFlight = false;

    const cdp = state.cdpSession;
    const handler = state.cdpFrameHandler;
    state.cdpSession = null;
    state.cdpFrameHandler = null;
    state.mode = "idle";

    if (cdp) {
      try {
        if (handler && typeof cdp.off === "function") {
          cdp.off("Page.screencastFrame", handler);
        } else if (handler && typeof cdp.removeListener === "function") {
          cdp.removeListener("Page.screencastFrame", handler);
        }
      } catch {}
      try {
        await cdp.send("Page.stopScreencast");
      } catch {}
      try {
        await cdp.detach();
      } catch {}
    }

    if (releaseTab) {
      const pinned = state.pinnedPage;
      state.pinnedPage = null;
      if (pinned && typeof state.runtime?.unpinTaskBrowserPage === "function") {
        try {
          state.runtime.unpinTaskBrowserPage(pinned);
        } catch {}
      }
      const tabToRelease = state.dedicatedPage;
      const owned = Boolean(state.ownedDedicatedTab);
      state.dedicatedPage = null;
      state.ownedDedicatedTab = false;
      if (tabToRelease && typeof state.runtime?.releaseDedicatedTabForCid === "function") {
        try {
          await state.runtime.releaseDedicatedTabForCid(prevCid, tabToRelease, { ownedByCaller: owned });
        } catch {}
      }
      if (!state.disposing && state.observers.size === 0 && !state.idleTimer && !state.disconnectGraceTimer && state.streamCid) {
        if (this._slots.get(state.key) === state) {
          this._slots.delete(state.key);
        }
      }
    }
  }

  _maybeNotifyConversationActivity(state, runtime, page, surfaceInfo) {
    if (state.disposing || state.observers.size === 0) return;
    const sig = String(surfaceInfo?.activitySig || "").trim();
    if (!sig) return;
    const now = this._nowFn();
    if (!state.lastActivitySig) {
      // Seed baseline fingerprint; if upstream is already actively generating, trigger an immediate sync too
      state.lastActivitySig = sig;
      if (!surfaceInfo.isUpstreamGenerating) {
        return;
      }
    } else if (sig === state.lastActivitySig) {
      return;
    }
    if (state.activitySyncInFlight || now - state.lastActivitySyncAt < DEFAULT_ACTIVITY_SYNC_THROTTLE_MS) {
      return;
    }

    state.lastActivitySig = sig;
    state.lastActivitySyncAt = now;
    state.activitySyncInFlight = true;

    const observersSnapshot = Array.from(state.observers).filter(
      (obs) => obs && !obs.closed && typeof obs.onConversationActivity === "function"
    );
    if (observersSnapshot.length === 0) {
      state.activitySyncInFlight = false;
      return;
    }

    void (async () => {
      try {
        const seenKeys = new Set();
        for (const obs of observersSnapshot) {
          if (state.disposing || obs.closed) continue;
          const targetCid = String(obs.cid || surfaceInfo.pageCid || "").trim();
          const dedupKey = `${obs.userId}:${targetCid}`;
          if (!targetCid || seenKeys.has(dedupKey)) continue;
          seenKeys.add(dedupKey);
          const syncPayload = await obs.onConversationActivity({
            runtime,
            page,
            userId: obs.userId,
            cid: targetCid,
            isUpstreamGenerating: Boolean(surfaceInfo.isUpstreamGenerating),
            planStatusText: String(surfaceInfo.planStatusText || ""),
          });
          if (!syncPayload || state.disposing) continue;
          for (const targetObs of Array.from(state.observers)) {
            if (targetObs.closed) continue;
            if (targetObs.userId === obs.userId && (!targetObs.cid || targetObs.cid === targetCid)) {
              this._writeObserverEvent(targetObs, "conversation_sync", {
                ...syncPayload,
                cid: targetCid,
                timestamp: this._nowFn(),
              });
            }
          }
        }
      } catch {
        // Activity sync failure must never disrupt live remote browser streaming
      } finally {
        state.activitySyncInFlight = false;
      }
    })();
  }

  _scheduleNextClipTick(state, runtime, delayMs) {
    if (state.disposing || state.observers.size === 0 || state.mode !== "remote_browser_clip") return;
    if (state.clipTimer) {
      clearTimeout(state.clipTimer);
      state.clipTimer = null;
    }
    state.clipTimer = setTimeout(() => {
      state.clipTimer = null;
      if (state.disposing || state.observers.size === 0 || state.mode !== "remote_browser_clip") return;
      this._captureRemoteBrowserClipFrame(state, runtime).catch(() => {});
    }, Math.max(80, Number(delayMs) || DEFAULT_CLIP_ACTIVE_INTERVAL_MS));
    state.clipTimer.unref?.();
  }

  async _captureRemoteBrowserClipFrame(state, runtime, { forceBroadcast = false } = {}) {
    if (state.disposing || state.observers.size === 0 || state.mode !== "remote_browser_clip") return;
    if (state.captureInFlight) {
      this._scheduleNextClipTick(state, runtime, DEFAULT_CLIP_TAKEOVER_INTERVAL_MS);
      return;
    }
    const page = this._resolveTargetPage(state, runtime);
    if (!page) return;

    state.captureInFlight = true;
    let nextDelay = DEFAULT_CLIP_IDLE_INTERVAL_MS;
    try {
      const surface = await inspectRemoteBrowserSurface(page);
      if (state.disposing || state.observers.size === 0 || state.mode !== "remote_browser_clip") return;

      this._maybeNotifyConversationActivity(state, runtime, page, surface);

      const lease = this._getActiveLease(runtime, state.activeCid || state.streamCid);
      if (lease) {
        nextDelay = DEFAULT_CLIP_TAKEOVER_INTERVAL_MS;
      } else if (surface.isUpstreamGenerating) {
        nextDelay = DEFAULT_CLIP_ACTIVE_INTERVAL_MS;
      } else {
        nextDelay = DEFAULT_CLIP_IDLE_INTERVAL_MS;
      }

      if (!surface.rect) {
        // Remote browser closed or temporarily hidden.
        // On protected Google/Gemini host pages NEVER degrade to full-page host capture!
        state.activeCropRect = null;
        state.captureInFlight = false;
        if (isEnforcedProtectedHostPage(page, surface)) {
          await this._startWaitingRemoteBrowserMode(state, runtime, surface);
        } else {
          await this._startFallbackCapture(state, runtime);
        }
        return;
      }

      const rect = surface.rect;
      state.activeCropRect = { ...rect, targetKind: surface.targetKind };

      let base64 = "";
      if (state.cdpSession && typeof state.cdpSession.send === "function") {
        try {
          const shot = await state.cdpSession.send("Page.captureScreenshot", {
            format: "jpeg",
            quality: DEFAULT_REMOTE_BROWSER_QUALITY,
            clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
          });
          if (shot?.data) base64 = String(shot.data);
        } catch {
          base64 = "";
        }
      }
      if (!base64 && typeof page.screenshot === "function") {
        const buf = await page.screenshot({
          type: "jpeg",
          quality: DEFAULT_REMOTE_BROWSER_QUALITY,
          clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          animations: "disabled",
        });
        if (buf) {
          base64 = Buffer.isBuffer(buf) ? buf.toString("base64") : String(buf);
        }
      }

      if (!base64 || state.disposing || state.observers.size === 0) return;
      const now = this._nowFn();
      const frameSig = computeFastFrameSignature(base64);
      if (!forceBroadcast && frameSig && frameSig === state.lastFrameSig && now - state.lastBroadcastAt < 8000) {
        return;
      }

      state.lastFrameSig = frameSig;
      state.lastBroadcastAt = now;
      const { url } = safeReadPageMeta(page);
      const frame = {
        slotId: state.slotId,
        cid: lease?.cid || state.activeCid || state.streamCid || surface.pageCid || "",
        dataUrl: base64.startsWith("data:") ? base64 : `data:image/jpeg;base64,${base64}`,
        mimeType: "image/jpeg",
        viewport: { width: rect.width, height: rect.height },
        width: rect.width,
        height: rect.height,
        url,
        title: "Remote browser",
        mode: "remote_browser_clip",
        cropMode: "remote_browser",
        targetKind: surface.targetKind,
        nativeInControl: surface.nativeInControl,
        timestamp: now,
      };
      state.lastFrame = frame;
      this._broadcastEvent(state, "frame", frame, { isFrame: true });
    } catch {
      // Transient capture errors retry on next adaptive tick
    } finally {
      state.captureInFlight = false;
      if (!state.disposing && state.observers.size > 0 && state.mode === "remote_browser_clip") {
        this._scheduleNextClipTick(state, runtime, nextDelay);
      }
    }
  }

  async _startRemoteBrowserClipCapture(state, runtime, initialSurface) {
    await this._stopCapture(state);
    if (state.disposing || state.observers.size === 0) return;

    const page = this._resolveTargetPage(state, runtime);
    const context = runtime?.context;
    if (page && context && typeof context.newCDPSession === "function") {
      try {
        state.cdpSession = await context.newCDPSession(page);
      } catch {
        state.cdpSession = null;
      }
    }

    state.mode = "remote_browser_clip";
    state.activeCropRect = initialSurface?.rect
      ? { ...initialSurface.rect, targetKind: initialSurface.targetKind || "vnc_canvas" }
      : null;

    const lease = this._getActiveLease(runtime, state.activeCid || state.streamCid);
    this._broadcastEvent(state, "status", {
      slotId: state.slotId,
      cid: lease?.cid || state.activeCid || state.streamCid || initialSurface?.pageCid || "",
      mode: "remote_browser_clip",
      cropMode: "remote_browser",
      connected: true,
      takeoverActive: Boolean(lease),
      leaseOwner: lease?.userId || null,
      statusText: "已直连 Gemini 原生云端浏览器",
    });

    await this._captureRemoteBrowserClipFrame(state, runtime, { forceBroadcast: true });
  }

  async _startWaitingRemoteBrowserMode(state, runtime, surfaceInfo = null) {
    const preservedCid = state.activeCid || state.streamCid || surfaceInfo?.pageCid || "";
    await this._stopCapture(state);
    if (state.disposing || state.observers.size === 0) return;

    state.activeCid = preservedCid;
    state.mode = "waiting_remote_browser";
    state.activeCropRect = null;
    state.lastFrame = null;

    // Security: if a takeover lease was active when the cloud browser disappeared, release it immediately!
    const existingLease = this._getActiveLease(runtime, preservedCid);
    if (existingLease) {
      this.releaseTask(runtime, {
        userId: existingLease.userId,
        cid: existingLease.cid || preservedCid,
        force: true,
        reason: "remote_browser_unavailable",
      }).catch(() => {});
    }

    const waitingMsg = surfaceInfo?.isUpstreamGenerating || surfaceInfo?.canOpenRemoteBrowser
      ? "正在等待官方云端浏览器启动，就绪后将自动直连…"
      : "当前会话尚未启动官方云端浏览器（已隔离宿主机浏览器以保护账号安全）";

    this._broadcastEvent(state, "status", {
      slotId: state.slotId,
      cid: preservedCid,
      mode: "waiting_remote_browser",
      cropMode: "waiting",
      waitingForRemoteBrowser: true,
      clearFrame: true,
      connected: true,
      takeoverActive: false,
      leaseOwner: null,
      statusText: waitingMsg,
    });

    this._startSurfaceUpgradeProbe(state, runtime);
  }

  _startSurfaceUpgradeProbe(state, runtime) {
    if (state.disposing || state.surfaceProbeTimer || state.mode === "remote_browser_clip") return;
    state.surfaceProbeTimer = setInterval(async () => {
      if (state.disposing || state.observers.size === 0 || state.mode === "remote_browser_clip") {
        if (state.surfaceProbeTimer) {
          clearInterval(state.surfaceProbeTimer);
          state.surfaceProbeTimer = null;
        }
        return;
      }
      const page = this._resolveTargetPage(state, runtime);
      if (!page) return;
      const info = await inspectRemoteBrowserSurface(page);
      if (!info.activitySig && !info.rect && !info.canOpenRemoteBrowser) {
        // Synthetic test mock or non-Gemini page — stop probing cleanly with zero overhead
        if (state.mode !== "waiting_remote_browser" && state.surfaceProbeTimer) {
          clearInterval(state.surfaceProbeTimer);
          state.surfaceProbeTimer = null;
        }
        return;
      }
      this._maybeNotifyConversationActivity(state, runtime, page, info);
      if (info.rect) {
        await this._startRemoteBrowserClipCapture(state, runtime, info);
        return;
      }
      if (info.canOpenRemoteBrowser && !state.autoOpenInFlight) {
        const now = this._nowFn();
        if (now - state.lastAutoOpenAttemptAt >= 3000) {
          state.lastAutoOpenAttemptAt = now;
          state.autoOpenInFlight = true;
          try {
            const opened = await ensureGeminiRemoteBrowserOpen(page);
            if (opened?.rect && !state.disposing && state.observers.size > 0 && state.mode !== "remote_browser_clip") {
              await this._startRemoteBrowserClipCapture(state, runtime, opened);
            }
          } finally {
            state.autoOpenInFlight = false;
          }
        }
      }
    }, 1200);
    state.surfaceProbeTimer.unref?.();
  }

  _resolveTargetPage(state, runtime, preferredCid = "") {
    if (state?.dedicatedPage && !(typeof state.dedicatedPage.isClosed === "function" && state.dedicatedPage.isClosed())) {
      return state.dedicatedPage;
    }
    const hintCid = String(preferredCid || state?.activeCid || state?.streamCid || "").trim();
    const lease = this._getActiveLease(runtime, hintCid);
    const activeCid =
      hintCid ||
      lease?.cid ||
      Array.from(state?.observers || []).find((o) => o?.cid)?.cid ||
      "";
    // Multi-tab aware lookup: if activeCid is open in ANY live tab of this slot's BrowserContext, prefer that exact tab!
    if (activeCid && typeof runtime?.findOpenPageForCid === "function") {
      const openTab = runtime.findOpenPageForCid(activeCid);
      if (openTab && !(typeof openTab.isClosed === "function" && openTab.isClosed())) {
        return openTab;
      }
    }
    if (isRealGeminiConversationCid(activeCid) && typeof runtime?.context?.pages === "function") {
      try {
        const pages = runtime.context.pages();
        for (const p of pages) {
          if (!p || (typeof p.isClosed === "function" && p.isClosed())) continue;
          const u = safeReadPageMeta(p).url;
          if (u && u.includes(`/app/${activeCid}`)) {
            return p;
          }
        }
      } catch {}
    }
    if (activeCid && typeof runtime?.getPageForCid === "function") {
      const mapped = runtime.getPageForCid(activeCid);
      if (mapped && !(typeof mapped.isClosed === "function" && mapped.isClosed())) {
        return mapped;
      }
    }
    return runtime?.page || null;
  }

  async _ensurePageOnTargetCid(state, runtime, page, targetCid) {
    if (!page || !isRealGeminiConversationCid(targetCid)) return;
    if (typeof page.goto !== "function") return;
    if (!state.ownedDedicatedTab && (runtime?.busy || isTaskNavigationFrozen(runtime, this._nowFn(), targetCid))) {
      return;
    }

    const currentUrl = safeReadPageMeta(page).url;
    if (currentUrl && currentUrl.includes(`/app/${targetCid}`)) return;
    const targetOrigin =
      state.ownedDedicatedTab && runtime?._testAppOrigin
        ? String(runtime._testAppOrigin).replace(/\/+$/, "")
        : "https://gemini.google.com";
    const isBlankDedicated = Boolean(state.ownedDedicatedTab && (!currentUrl || currentUrl === "about:blank"));
    const isTestOriginUrl = Boolean(
      state.ownedDedicatedTab &&
        runtime?._testAppOrigin &&
        currentUrl &&
        currentUrl.startsWith(targetOrigin)
    );
    if (!isBlankDedicated && !isTestOriginUrl && !isGeminiAppUrl(currentUrl)) return;
    const lease = this._getActiveLease(runtime, targetCid);
    this._broadcastEvent(state, "status", {
      slotId: state.slotId,
      cid: targetCid,
      mode: state.mode,
      connected: true,
      takeoverActive: Boolean(lease),
      leaseOwner: lease?.userId || null,
      statusText: "正在定位该会话的官方云端浏览器...",
    });

    try {
      await page.goto(`${targetOrigin}/app/${encodeURIComponent(targetCid)}`, {
        waitUntil: "domcontentloaded",
        timeout: 20_000,
      });
      if (typeof runtime?.bindCidPage === "function") {
        runtime.bindCidPage(targetCid, page);
      }
      // Give Gemini Angular app a brief window to hydrate the Computer button / remote browser panel
      let hydratedTurns = false;
      let extraTicks = 0;
      for (let i = 0; i < 14; i += 1) {
        if (state.disposing || state.observers.size === 0) return;
        const info = await inspectRemoteBrowserSurface(page);
        if (info.rect || info.canOpenRemoteBrowser) return;
        if (info.turnCount > 0) {
          hydratedTurns = true;
          extraTicks += 1;
          if (extraTicks >= 3) return;
        }
        await new Promise((r) => setTimeout(r, hydratedTurns ? 300 : 250));
      }
    } catch {
      // Non-fatal: continue with current page if navigation fails
    }
  }

  async _captureFallbackFrame(state, runtime) {
    if (state.captureInFlight || state.observers.size === 0) return;
    const page = this._resolveTargetPage(state, runtime);
    if (!page || typeof page.screenshot !== "function") return;

    state.captureInFlight = true;
    try {
      const buf = await page.screenshot({
        type: "jpeg",
        quality: DEFAULT_CDP_QUALITY,
        animations: "disabled",
      });
      if (!buf || state.observers.size === 0) return;
      const base64 = Buffer.isBuffer(buf) ? buf.toString("base64") : String(buf);
      const { url, viewport } = safeReadPageMeta(page);
      let title = "";
      try {
        if (typeof page.title === "function") title = String((await page.title()) || "");
      } catch {}
      const lease = this._getActiveLease(runtime, state.activeCid || state.streamCid);
      const frame = {
        slotId: state.slotId,
        cid: lease?.cid || state.activeCid || state.streamCid || "",
        dataUrl: base64.startsWith("data:") ? base64 : `data:image/jpeg;base64,${base64}`,
        mimeType: "image/jpeg",
        viewport,
        width: viewport.width,
        height: viewport.height,
        url,
        title,
        mode: "fallback_screenshot",
        timestamp: this._nowFn(),
      };
      state.lastFrame = frame;
      state.lastBroadcastAt = frame.timestamp;
      this._broadcastEvent(state, "frame", frame, { isFrame: true });
    } catch {
      // Transient screenshot errors do not tear down observers; next tick retries cleanly
    } finally {
      state.captureInFlight = false;
    }
  }

  async _startFallbackCapture(state, runtime, fallbackIntervalMs) {
    await this._stopCapture(state);
    if (state.disposing || state.observers.size === 0) return;

    state.mode = "fallback_screenshot";
    const lease = this._getActiveLease(runtime, state.activeCid || state.streamCid);
    this._broadcastEvent(state, "status", {
      slotId: state.slotId,
      cid: lease?.cid || state.activeCid || state.streamCid || "",
      mode: "fallback_screenshot",
      connected: true,
      takeoverActive: Boolean(lease),
      leaseOwner: lease?.userId || null,
      statusText: "任务远程画面已连接（兼容帧模式）",
    });

    await this._captureFallbackFrame(state, runtime);
    if (state.disposing || state.observers.size === 0 || state.mode !== "fallback_screenshot") return;

    const interval = Math.max(25, Number(fallbackIntervalMs) || this._fallbackCaptureIntervalMs);
    state.fallbackTimer = setInterval(() => {
      if (state.disposing || state.observers.size === 0) {
        this._stopCapture(state, { releaseTab: true }).catch(() => {});
        return;
      }
      this._captureFallbackFrame(state, runtime).catch(() => {});
    }, interval);
    state.fallbackTimer.unref?.();
  }

  async _startCapture(state, runtime, { fallbackCaptureIntervalMs, cid = "" } = {}) {
    if (state.disposing || state.mode !== "idle" || state.startingCapture || state.observers.size === 0) return;
    state.startingCapture = true;
    try {
      const hintCid =
        String(cid || "").trim() ||
        state.streamCid ||
        Array.from(state.observers).find((o) => o?.cid)?.cid ||
        "";
      const lease = this._getActiveLease(runtime, hintCid);
      const targetCid = hintCid || lease?.cid || "";
      state.activeCid = targetCid;

      // Per-(slotId, cid) multi-tab isolation: acquire a dedicated tab when multi-tab mode is enabled
      // so concurrent users/conversations on the same slot never hijack each other's tab or block on runtime.busy!
      if (!state.dedicatedPage && targetCid && typeof runtime?.acquireDedicatedTabForCid === "function") {
        try {
          const tabRes = await runtime.acquireDedicatedTabForCid(targetCid);
          if (state.disposing || state.observers.size === 0) {
            if (tabRes?.page && typeof runtime.releaseDedicatedTabForCid === "function") {
              await runtime.releaseDedicatedTabForCid(targetCid, tabRes.page, {
                ownedByCaller: Boolean(tabRes.ownedByCaller),
              }).catch(() => {});
            }
            return;
          }
          if (tabRes?.page) {
            state.dedicatedPage = tabRes.page;
            state.ownedDedicatedTab = Boolean(tabRes.ownedByCaller);
          }
        } catch {
          // Fall back cleanly to _resolveTargetPage
        }
      }

      const page = this._resolveTargetPage(state, runtime, targetCid);
      const context = runtime?.context;
      if (!page) {
        return;
      }
      if (state.pinnedPage !== page) {
        if (state.pinnedPage && typeof runtime?.unpinTaskBrowserPage === "function") {
          try {
            runtime.unpinTaskBrowserPage(state.pinnedPage);
          } catch {}
        }
        state.pinnedPage = page;
        if (typeof runtime?.pinTaskBrowserPage === "function") {
          try {
            runtime.pinTaskBrowserPage(page);
          } catch {}
        }
      }

      // If this conversation was opened from cache while Chromium sat on another tab, navigate to targetCid first!
      await this._ensurePageOnTargetCid(state, runtime, page, targetCid);
      if (state.disposing || state.observers.size === 0) {
        await this._stopCapture(state, { releaseTab: true });
        return;
      }

      // Auto-open & directly connect to Gemini's native cloud Chrome (<vnc-viewer> canvas) when present!
      const initialSurface = await ensureGeminiRemoteBrowserOpen(page);
      if (state.disposing || state.observers.size === 0) {
        await this._stopCapture(state, { releaseTab: true });
        return;
      }
      if (initialSurface?.rect) {
        await this._startRemoteBrowserClipCapture(state, runtime, initialSurface);
        return;
      }

      // SECURITY BOUNDARY: On real Google/Gemini host pages, NEVER stream the raw host browser window!
      // Stay in zero-pixel waiting_remote_browser mode until official cloud Chrome (<vnc-viewer> / .iframe-container) mounts.
      if (isEnforcedProtectedHostPage(page, initialSurface)) {
        await this._startWaitingRemoteBrowserMode(state, runtime, initialSurface);
        return;
      }

      if (context && typeof context.newCDPSession === "function") {
        try {
          const cdp = await context.newCDPSession(page);
          if (state.disposing || state.observers.size === 0) {
            try {
              await cdp.detach();
            } catch {}
            return;
          }
          const { viewport } = safeReadPageMeta(page);
          state.cdpSession = cdp;
          state.mode = "cdp";
          state.cdpReceivedFirstFrame = false;

          const onFrame = (evt = {}) => {
            const sessionId = evt.sessionId;
            if (sessionId !== undefined && cdp && typeof cdp.send === "function") {
              cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
            }
            if (!evt.data || state.disposing || state.observers.size === 0) return;

            state.cdpReceivedFirstFrame = true;
            if (state.cdpStartupTimer) {
              clearTimeout(state.cdpStartupTimer);
              state.cdpStartupTimer = null;
            }

            const now = this._nowFn();
            if (state.lastBroadcastAt > 0 && now - state.lastBroadcastAt < this._cdpMinFrameIntervalMs) {
              return;
            }
            state.lastBroadcastAt = now;

            const meta = evt.metadata || {};
            const pageMeta = safeReadPageMeta(page);
            const fw = Number(meta.deviceWidth) > 0 ? Math.round(Number(meta.deviceWidth)) : pageMeta.viewport.width;
            const fh = Number(meta.deviceHeight) > 0 ? Math.round(Number(meta.deviceHeight)) : pageMeta.viewport.height;
            const lease = this._getActiveLease(runtime, state.activeCid || state.streamCid);
            const frame = {
              slotId: state.slotId,
              cid: lease?.cid || state.activeCid || state.streamCid || "",
              dataUrl: String(evt.data).startsWith("data:")
                ? String(evt.data)
                : `data:image/jpeg;base64,${evt.data}`,
              mimeType: "image/jpeg",
              viewport: { width: fw, height: fh },
              width: fw,
              height: fh,
              url: pageMeta.url,
              title: "",
              mode: "cdp",
              timestamp: now,
            };
            state.lastFrame = frame;
            this._broadcastEvent(state, "frame", frame, { isFrame: true });
          };

          state.cdpFrameHandler = onFrame;
          if (typeof cdp.on === "function") {
            cdp.on("Page.screencastFrame", onFrame);
          }

          await cdp.send("Page.startScreencast", {
            format: "jpeg",
            quality: DEFAULT_CDP_QUALITY,
            maxWidth: viewport.width,
            maxHeight: viewport.height,
            everyNthFrame: 2,
          });

          if (state.disposing || state.observers.size === 0) {
            await this._stopCapture(state, { releaseTab: true });
            return;
          }

          const lease = this._getActiveLease(runtime, state.activeCid || state.streamCid);
          const isPlainGeminiWithoutRb =
            Boolean(initialSurface?.pageCid) && !initialSurface?.rect && !initialSurface?.canOpenRemoteBrowser;
          this._broadcastEvent(state, "status", {
            slotId: state.slotId,
            cid: lease?.cid || state.activeCid || state.streamCid || "",
            mode: "cdp",
            connected: true,
            takeoverActive: Boolean(lease),
            leaseOwner: lease?.userId || null,
            statusText: isPlainGeminiWithoutRb
              ? "当前会话暂未启用官方云端浏览器（开启后将自动直连）"
              : "任务远程画面实时连接正常",
          });

          // Auto-degrade to fallback screenshot if CDP emits no frame before startup timeout
          state.cdpStartupTimer = setTimeout(() => {
            state.cdpStartupTimer = null;
            if (!state.disposing && state.mode === "cdp" && !state.cdpReceivedFirstFrame && state.observers.size > 0) {
              this._startFallbackCapture(state, runtime, fallbackCaptureIntervalMs).catch(() => {});
            }
          }, this._cdpStartupTimeoutMs);
          state.cdpStartupTimer.unref?.();
          this._startSurfaceUpgradeProbe(state, runtime);
          return;
        } catch {
          // Seamless auto-degradation when CDP session or Page.startScreencast fails
          await this._stopCapture(state);
        }
      }

      if (!state.disposing) {
        await this._startFallbackCapture(state, runtime, fallbackCaptureIntervalMs);
        this._startSurfaceUpgradeProbe(state, runtime);
      }
    } finally {
      state.startingCapture = false;
    }
  }

  _schedulePostInputRefresh(state, runtime) {
    if (state.disposing || state.observers.size === 0) return;
    if (state.postInputCaptureTimer) {
      clearTimeout(state.postInputCaptureTimer);
    }
    const triggerAt = this._nowFn();
    if (state.mode === "remote_browser_clip") {
      state.postInputCaptureTimer = setTimeout(() => {
        state.postInputCaptureTimer = null;
        if (state.disposing || state.observers.size === 0 || state.mode !== "remote_browser_clip") return;
        this._captureRemoteBrowserClipFrame(state, runtime, { forceBroadcast: true }).catch(() => {});
      }, 80);
      state.postInputCaptureTimer.unref?.();
      return;
    }
    state.postInputCaptureTimer = setTimeout(() => {
      state.postInputCaptureTimer = null;
      if (state.disposing || state.observers.size === 0) return;
      if (state.lastBroadcastAt < triggerAt) {
        this._captureFallbackFrame(state, runtime).catch(() => {});
      }
    }, 150);
    state.postInputCaptureTimer.unref?.();
  }

  async attachTaskStream(
    runtime,
    req,
    res,
    {
      userId = "",
      cid = "",
      heartbeatIntervalMs,
      fallbackCaptureIntervalMs,
      disconnectReleaseGraceMs,
      onConversationActivity = null,
    } = {}
  ) {
    assertRuntime(runtime);
    const uid = String(userId || "").trim();
    const normalizedCid = String(cid || "").trim();
    const state = this._getStreamState(runtime.slotId, normalizedCid);
    state.runtime = runtime;

    const effectiveHeartbeatMs = Math.max(
      20,
      Number(heartbeatIntervalMs ?? this._heartbeatIntervalMs) || this._heartbeatIntervalMs
    );
    const effectiveGraceMs = Math.max(
      0,
      Number(disconnectReleaseGraceMs ?? this._disconnectReleaseGraceMs) || 0
    );

    if (typeof res.setHeader === "function") {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
    } else if (typeof res.writeHead === "function") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
    }
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }

    // Cancel any pending disconnect-release grace timer when the lease owner reconnects
    const activeLeaseAtAttach = this._getActiveLease(runtime, normalizedCid);
    if (uid && activeLeaseAtAttach && activeLeaseAtAttach.userId === uid) {
      this._clearDisconnectGraceTimer(state);
    }

    const observer = {
      id: crypto.randomBytes(6).toString("hex"),
      userId: uid,
      cid: normalizedCid,
      req,
      res,
      onConversationActivity: typeof onConversationActivity === "function" ? onConversationActivity : null,
      closed: false,
      backpressured: false,
      drainAttached: false,
      pendingFramePayload: null,
      heartbeatTimer: null,
      onDrain: null,
      cleanup: null,
    };

    observer.onDrain = () => {
      observer.drainAttached = false;
      observer.backpressured = false;
      if (observer.closed || !observer.pendingFramePayload) return;
      const nextPayload = observer.pendingFramePayload;
      observer.pendingFramePayload = null;
      this._writeObserverEvent(observer, "frame", nextPayload, { isFrame: true });
    };

    const onDisconnect = () => cleanup();

    const cleanup = ({ suppressAutoRelease = false } = {}) => {
      if (observer.closed) return;
      observer.closed = true;
      if (observer.heartbeatTimer) {
        clearInterval(observer.heartbeatTimer);
        observer.heartbeatTimer = null;
      }
      if (observer.drainAttached && typeof res.off === "function") {
        res.off("drain", observer.onDrain);
      }
      observer.drainAttached = false;
      observer.pendingFramePayload = null;
      if (typeof req?.off === "function") {
        req.off("close", onDisconnect);
        req.off("aborted", onDisconnect);
      }
      if (typeof res?.off === "function") {
        res.off("close", onDisconnect);
        res.off("error", onDisconnect);
      }

      state.observers.delete(observer);

      // Auto-release lease if the disconnected observer was the owner and has no other SSE stream on this (slotId, cid)
      let pendingAutoRelease = null;
      if (!suppressAutoRelease && !state.disposing && observer.userId) {
        const currentLease = this._getActiveLease(runtime, observer.cid);
        if (currentLease && currentLease.userId === observer.userId) {
          let ownerStillWatching = false;
          for (const other of state.observers) {
            if (other.userId === observer.userId) {
              ownerStillWatching = true;
              break;
            }
          }
          if (!ownerStillWatching) {
            if (effectiveGraceMs > 0) {
              this._clearDisconnectGraceTimer(state);
              state.disconnectGraceTimer = setTimeout(() => {
                state.disconnectGraceTimer = null;
                if (state.disposing) return;
                const latestLease = this._getActiveLease(runtime, observer.cid);
                if (latestLease && latestLease.userId === observer.userId) {
                  this.releaseTask(runtime, {
                    userId: observer.userId,
                    cid: latestLease.cid || observer.cid,
                    force: true,
                    reason: "sse_disconnected",
                  }).catch(() => {});
                }
              }, effectiveGraceMs);
              state.disconnectGraceTimer.unref?.();
            } else {
              pendingAutoRelease = this.releaseTask(runtime, {
                userId: observer.userId,
                cid: currentLease.cid || observer.cid,
                force: true,
                reason: "sse_disconnected",
              }).catch(() => {});
            }
          }
        }
      }

      // Stop capture & release dedicated tab AFTER any immediate auto-release finishes relinquishing native control
      if (!state.disposing && state.observers.size === 0) {
        const stopNow = () => {
          if (!state.disposing && state.observers.size === 0) {
            this._stopCapture(state, { releaseTab: true }).catch(() => {});
          }
        };
        if (pendingAutoRelease) {
          void pendingAutoRelease.finally(stopNow);
        } else {
          stopNow();
        }
      }
    };

    observer.cleanup = cleanup;
    state.observers.add(observer);

    if (typeof req?.once === "function") {
      req.once("close", onDisconnect);
      req.once("aborted", onDisconnect);
    }
    if (typeof res?.once === "function") {
      res.once("close", onDisconnect);
      res.once("error", onDisconnect);
    }

    observer.heartbeatTimer = setInterval(() => {
      if (observer.closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(": keep-alive\n\n");
      } catch {
        cleanup();
      }
    }, effectiveHeartbeatMs);
    observer.heartbeatTimer.unref?.();

    const lease = this._getActiveLease(runtime, normalizedCid);
    this._writeObserverEvent(observer, "status", {
      slotId: state.slotId,
      cid: normalizedCid || lease?.cid || "",
      mode: state.mode,
      connected: true,
      takeoverActive: Boolean(lease),
      leaseOwner: lease?.userId || null,
      paused: false,
      statusText: lease ? "正在接管操作" : "任务远程画面连接中",
    });

    this._writeObserverEvent(observer, "lease", {
      slotId: state.slotId,
      cid: normalizedCid || lease?.cid || "",
      active: Boolean(lease),
      takeoverActive: Boolean(lease),
      status: lease ? "active" : "idle",
      leaseOwner: lease?.userId || null,
      userId: lease?.userId || null,
      expiresAt: lease?.expiresAt || null,
    });

    if (
      state.lastFrame &&
      (!normalizedCid || !state.lastFrame.cid || state.lastFrame.cid === normalizedCid)
    ) {
      this._writeObserverEvent(observer, "frame", state.lastFrame, { isFrame: true });
    }

    if (
      state.mode !== "idle" &&
      !state.startingCapture &&
      isRealGeminiConversationCid(normalizedCid) &&
      state.activeCid &&
      state.activeCid !== normalizedCid &&
      !isTaskNavigationFrozen(runtime, this._nowFn(), normalizedCid)
    ) {
      await this._stopCapture(state);
    }

    if (state.mode === "idle") {
      await this._startCapture(state, runtime, { fallbackCaptureIntervalMs, cid: normalizedCid });
    }

    return cleanup;
  }

  async takeoverTask(runtime, { userId, cid = "", ttlMs } = {}) {
    assertRuntime(runtime);
    const uid = String(userId ?? "").trim();
    if (!uid) {
      throw createTaskBrowserError(403, "FORBIDDEN", "缺少有效的用户身份标识");
    }
    if (typeof runtime.isLoginLocked === "function" && runtime.isLoginLocked()) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "当前槽位正在执行远程登录验证，暂无法接管任务");
    }
    if (typeof runtime.acquireTaskLease !== "function") {
      throw createTaskBrowserError(502, "PROXY_10808_ERROR", "槽位未提供任务接管租约能力");
    }

    const normalizedCid = String(cid ?? "").trim();
    const state = this._getStreamState(runtime.slotId, normalizedCid);
    state.runtime = runtime;
    const effectiveTtlMs = clamp(
      Number(ttlMs ?? this._leaseTtlMs) || this._leaseTtlMs,
      MIN_LEASE_TTL_MS,
      MAX_LEASE_TTL_MS
    );

    const existing = this._getActiveLease(runtime, normalizedCid);
    if (existing && existing.userId !== uid) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "当前任务窗口已由其他用户接管，请稍后再试");
    }

    let acquired;
    try {
      acquired = await runtime.acquireTaskLease(uid, normalizedCid || existing?.cid || "", effectiveTtlMs);
    } catch (err) {
      if (err && typeof err.code === "string" && RECOGNIZED_ERROR_CODE_SET.has(err.code)) {
        throw err;
      }
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "当前任务窗口已被占用，请稍后再试", err);
    }

    if (!acquired || acquired.ok === false) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "当前任务窗口已由其他用户接管，请稍后再试");
    }

    const resolvedCid = String(acquired.cid ?? (normalizedCid || existing?.cid || "")).trim();
    const expiresAt = Number(acquired.expiresAt) || this._nowFn() + effectiveTtlMs;

    state.activeLeaseTtlMs = effectiveTtlMs;
    this._clearDisconnectGraceTimer(state);

    // Automatically activate Gemini's native cloud-browser takeover ("Take over task" -> scrim-free Remote computer canvas)
    // SECURITY: On protected Google/Gemini host pages, HARD-BLOCK takeover unless a verified isolated cloud browser surface exists!
    const targetPage = this._resolveTargetPage(state, runtime, resolvedCid);
    let nativeTakeover = false;
    const isProtectedHost = isEnforcedProtectedHostPage(targetPage);
    if (targetPage && (state.activeCropRect || isProtectedHost)) {
      const surfaceAfterTakeover = await activateNativeGeminiTakeover(targetPage);
      if (surfaceAfterTakeover?.rect) {
        nativeTakeover = Boolean(surfaceAfterTakeover.nativeInControl);
        state.activeCropRect = {
          ...surfaceAfterTakeover.rect,
          targetKind: surfaceAfterTakeover.targetKind || "vnc_canvas",
        };
        if (state.observers.size > 0) {
          if (state.mode !== "remote_browser_clip") {
            await this._startRemoteBrowserClipCapture(state, runtime, surfaceAfterTakeover);
          } else {
            this._captureRemoteBrowserClipFrame(state, runtime, { forceBroadcast: true }).catch(() => {});
          }
        }
      } else if (isProtectedHost) {
        // Hard-refuse takeover over raw host Gemini browser to prevent Google account privilege escalation!
        state.activeLeaseTtlMs = null;
        if (typeof runtime.releaseTaskLease === "function") {
          try {
            await runtime.releaseTaskLease(uid, resolvedCid, true);
          } catch {}
        }
        throw createTaskBrowserError(
          409,
          "UPSTREAM_BUSY",
          "官方云端浏览器尚未启动，为防止越权操作宿主机谷歌账号，暂不允许接管"
        );
      }
    }

    this._armIdleTimer(state, runtime, { userId: uid, cid: resolvedCid, ttlMs: effectiveTtlMs });

    const payload = {
      ok: true,
      slotId: state.slotId,
      cid: resolvedCid,
      takeoverActive: true,
      nativeTakeover,
      active: true,
      status: "active",
      leaseOwner: uid,
      userId: uid,
      expiresAt,
      ttlMs: effectiveTtlMs,
    };

    this._broadcastEvent(state, "lease", payload);
    return payload;
  }

  async releaseTask(runtime, { userId = "", cid = "", force = false, reason = "user" } = {}) {
    assertRuntime(runtime);
    const uid = String(userId ?? "").trim();
    const normalizedCid = String(cid ?? "").trim();
    const now = this._nowFn();

    // Slot-wide forced release (e.g. suspendSlotForLogin / close): release EVERY per-cid lease & notify all streams
    if (force && !normalizedCid) {
      const allStates = this._getSlotStates(runtime.slotId);
      const allLeases =
        typeof runtime.getAllTaskLeases === "function"
          ? runtime.getAllTaskLeases()
          : [typeof runtime.getTaskLease === "function" ? runtime.getTaskLease() : null].filter(
              (l) => l && l.active !== false && l.userId
            );
      for (const st of allStates) {
        this._clearIdleTimer(st);
        this._clearDisconnectGraceTimer(st);
        st.activeLeaseTtlMs = null;
      }
      if (typeof runtime.releaseTaskLease === "function") {
        try {
          await runtime.releaseTaskLease("", "", true);
        } catch {}
      }
      const effectiveReason = String(reason || "slot_suspended");
      const firstCid = allLeases[0]?.cid || "";
      for (const st of allStates) {
        this._broadcastEvent(st, "lease", {
          slotId: st.slotId,
          cid: st.activeCid || st.streamCid || firstCid,
          active: false,
          takeoverActive: false,
          released: true,
          relinquishedNative: false,
          expired: false,
          status: "released",
          leaseOwner: null,
          userId: null,
          reason: effectiveReason,
        });
      }
      return {
        ok: true,
        slotId: String(runtime.slotId).trim(),
        cid: firstCid,
        released: true,
        relinquishedNative: false,
        alreadyReleased: allLeases.length === 0,
        takeoverActive: false,
        active: false,
        leaseOwner: null,
        reason: effectiveReason,
      };
    }

    let rawLease = null;
    if (normalizedCid) {
      rawLease = typeof runtime.getTaskLease === "function" ? runtime.getTaskLease(normalizedCid) : null;
    } else if (typeof runtime.getAllTaskLeases === "function") {
      const allLeases = runtime.getAllTaskLeases();
      rawLease = (uid ? allLeases.find((l) => l && l.userId === uid) : null) || (allLeases.length === 1 ? allLeases[0] : null);
      // If uid holds no lease and other users hold per-cid leases on OTHER cids (no slot-wide lease), stay idempotent 200
      if (uid && rawLease && rawLease.userId !== uid && rawLease.cid) {
        rawLease = null;
      }
    } else {
      rawLease = typeof runtime.getTaskLease === "function" ? runtime.getTaskLease() : null;
    }

    const stateCid = normalizedCid || String(rawLease?.cid || "").trim();
    const state = this._findExistingState(runtime.slotId, stateCid) || this._getStreamState(runtime.slotId, stateCid);
    state.runtime = runtime;

    // No lease at all or already inactive -> strictly idempotent 200
    if (!rawLease || typeof rawLease !== "object" || rawLease.active === false || !rawLease.userId) {
      this._clearIdleTimer(state);
      this._clearDisconnectGraceTimer(state);
      state.activeLeaseTtlMs = null;
      let relinquishedNative = false;
      if (!state.disposing && reason !== "slot_suspended" && reason !== "conversation_changed") {
        const targetPage = this._resolveTargetPage(state, runtime, stateCid);
        const pageUrl = typeof targetPage?.url === "function" ? String(targetPage.url() || "") : "";
        const testOrigin = runtime?._testAppOrigin ? String(runtime._testAppOrigin).replace(/\/+$/, "") : "";
        const onGeminiOrTest = isGeminiAppUrl(pageUrl) || Boolean(testOrigin && pageUrl.startsWith(testOrigin));
        if (targetPage && (state.activeCropRect || onGeminiOrTest)) {
          const relRes = await relinquishNativeGeminiControl(targetPage);
          relinquishedNative = Boolean(relRes?.relinquishedNative);
        }
      }
      return {
        ok: true,
        slotId: state.slotId,
        cid: normalizedCid,
        released: true,
        relinquishedNative,
        alreadyReleased: true,
        takeoverActive: false,
        active: false,
        leaseOwner: null,
        reason: String(reason || "user"),
      };
    }

    const exp = Number(rawLease.expiresAt);
    const isExpired = Number.isFinite(exp) && exp > 0 && exp <= now;

    // Active lease held by someone else & not forced -> 403 FORBIDDEN (leave original lease untouched!)
    if (!isExpired && !force && (!uid || rawLease.userId !== uid)) {
      throw createTaskBrowserError(403, "FORBIDDEN", "无权释放其他用户的任务接管锁");
    }

    const resolvedCid = String(rawLease.cid || normalizedCid || "").trim();
    const effectiveReason = isExpired && reason === "user" ? "idle_timeout" : String(reason || "user");

    let relinquishedNative = false;
    const shouldRelinquishNative =
      !state.disposing &&
      effectiveReason !== "slot_suspended" &&
      effectiveReason !== "conversation_changed";
    if (shouldRelinquishNative) {
      const targetPage = this._resolveTargetPage(state, runtime, resolvedCid);
      const pageUrl = typeof targetPage?.url === "function" ? String(targetPage.url() || "") : "";
      const testOrigin = runtime?._testAppOrigin ? String(runtime._testAppOrigin).replace(/\/+$/, "") : "";
      const onGeminiOrTest = isGeminiAppUrl(pageUrl) || Boolean(testOrigin && pageUrl.startsWith(testOrigin));
      if (targetPage && (state.activeCropRect || onGeminiOrTest)) {
        const relRes = await relinquishNativeGeminiControl(targetPage);
        relinquishedNative = Boolean(relRes?.relinquishedNative);
      }
    }

    this._clearIdleTimer(state);
    this._clearDisconnectGraceTimer(state);
    state.activeLeaseTtlMs = null;

    if (typeof runtime.releaseTaskLease === "function") {
      await runtime.releaseTaskLease(rawLease.userId, resolvedCid, Boolean(force || isExpired));
    }

    if (relinquishedNative && state.mode === "remote_browser_clip" && state.observers.size > 0) {
      const t = setTimeout(() => {
        if (!state.disposing && state.observers.size > 0 && state.mode === "remote_browser_clip") {
          this._captureRemoteBrowserClipFrame(state, runtime, { forceBroadcast: true }).catch(() => {});
        }
      }, 300);
      t.unref?.();
    }

    const isTimeout = effectiveReason === "idle_timeout";
    const broadcastPayload = {
      slotId: state.slotId,
      cid: resolvedCid,
      active: false,
      takeoverActive: false,
      released: true,
      relinquishedNative,
      expired: isTimeout,
      status: isTimeout ? "expired" : "released",
      leaseOwner: null,
      userId: null,
      reason: effectiveReason,
    };
    this._broadcastEvent(state, "lease", broadcastPayload);

    return {
      ok: true,
      slotId: state.slotId,
      cid: resolvedCid,
      released: true,
      relinquishedNative,
      alreadyReleased: isExpired && !force,
      takeoverActive: false,
      active: false,
      leaseOwner: null,
      reason: effectiveReason,
    };
  }

  async forwardTaskInput(runtime, { userId, cid = "", ...inputPayload } = {}) {
    assertRuntime(runtime);
    const uid = String(userId ?? "").trim();
    if (!uid) {
      throw createTaskBrowserError(403, "FORBIDDEN", "缺少有效的用户身份标识");
    }
    if (typeof runtime.isLoginLocked === "function" && runtime.isLoginLocked()) {
      throw createTaskBrowserError(409, "UPSTREAM_BUSY", "当前槽位正在执行远程登录验证，无法转发输入");
    }

    const normalizedCid = String(cid ?? "").trim();
    const activeLease = this._getActiveLease(runtime, normalizedCid);
    if (!activeLease) {
      throw createTaskBrowserError(403, "FORBIDDEN", "当前未持有任务接管锁，请先接管操作");
    }
    if (activeLease.userId !== uid) {
      throw createTaskBrowserError(403, "FORBIDDEN", "无权向其他用户接管的任务窗口转发输入");
    }

    if (normalizedCid && activeLease.cid && normalizedCid !== activeLease.cid) {
      throw createTaskBrowserError(403, "FORBIDDEN", "当前接管锁所属会话与请求会话不一致");
    }

    const targetCid = normalizedCid || activeLease.cid || "";
    const state = this._findExistingState(runtime.slotId, targetCid) || this._getStreamState(runtime.slotId, targetCid);
    state.runtime = runtime;
    const page = this._resolveTargetPage(state, runtime, targetCid);
    if (!page) {
      throw createTaskBrowserError(502, "PROXY_10808_ERROR", "槽位浏览器页面未就绪");
    }

    const pageMeta = safeReadPageMeta(page);
    const isProtectedHost = isEnforcedProtectedHostPage(page);
    const activeCrop =
      state.activeCropRect && state.activeCropRect.width >= 100 && state.activeCropRect.height >= 80
        ? state.activeCropRect
        : null;
    if (isProtectedHost && !activeCrop) {
      throw createTaskBrowserError(
        403,
        "FORBIDDEN",
        "官方云端浏览器未处于隔离裁剪状态，已拦截输入以防止越权操作宿主机账号"
      );
    }
    const realViewport = activeCrop
      ? { width: activeCrop.width, height: activeCrop.height }
      : pageMeta.hasExplicitViewport
        ? pageMeta.viewport
        : state.lastFrame?.viewport || DEFAULT_TASK_VIEWPORT;
    const normalizedInput = normalizeTaskInputPayload(inputPayload, realViewport);

    if (isProtectedHost && normalizedInput.type === "key" && isBlockedHostEscapeShortcut(normalizedInput.chord)) {
      throw createTaskBrowserError(403, "FORBIDDEN", "为保护宿主机浏览器安全，已拦截高危浏览器快捷键");
    }

    // Translate cropped Remote-Browser frame coordinates into real page viewport coordinates!
    const clampToCrop = (ptX, ptY, crop) => ({
      x: clamp(ptX, crop.x + 1, Math.max(crop.x + 1, crop.x + crop.width - 2)),
      y: clamp(ptY, crop.y + 1, Math.max(crop.y + 1, crop.y + crop.height - 2)),
    });
    if (activeCrop) {
      if (normalizedInput.type === "drag") {
        const sPt = clampToCrop(normalizedInput.fromX + activeCrop.x, normalizedInput.fromY + activeCrop.y, activeCrop);
        const ePt = clampToCrop(normalizedInput.toX + activeCrop.x, normalizedInput.toY + activeCrop.y, activeCrop);
        normalizedInput.fromX = sPt.x;
        normalizedInput.fromY = sPt.y;
        normalizedInput.toX = ePt.x;
        normalizedInput.toY = ePt.y;
      } else if (typeof normalizedInput.x === "number" && typeof normalizedInput.y === "number") {
        const pt = clampToCrop(normalizedInput.x + activeCrop.x, normalizedInput.y + activeCrop.y, activeCrop);
        normalizedInput.x = pt.x;
        normalizedInput.y = pt.y;
      }
    }

    // Renew lease & reset idle timeout on every authorized input, preserving custom takeover ttlMs
    const leaseCid = activeLease.cid || normalizedCid;
    const renewTtlMs = state.activeLeaseTtlMs || this._leaseTtlMs;
    const renewed =
      typeof runtime.acquireTaskLease === "function"
        ? await runtime.acquireTaskLease(uid, leaseCid, renewTtlMs)
        : activeLease;
    const leaseExpiresAt = Number(renewed?.expiresAt) || this._nowFn() + renewTtlMs;
    this._armIdleTimer(state, runtime, { userId: uid, cid: leaseCid, ttlMs: renewTtlMs });

    const dispatch = async () => {
      // Re-verify ownership right before dispatching inside serialized queue
      const latestLease = this._getActiveLease(runtime, leaseCid);
      if (!latestLease || latestLease.userId !== uid) {
        throw createTaskBrowserError(403, "FORBIDDEN", "任务接管锁已释放或失效");
      }

      // SECURITY: On protected Google/Gemini host pages, re-verify the live cloud browser viewport right before firing!
      if (isProtectedHost) {
        const liveSurface = await inspectRemoteBrowserSurface(page);
        if (!liveSurface?.rect) {
          state.activeCropRect = null;
          if (state.observers.size > 0) {
            void this._startWaitingRemoteBrowserMode(state, runtime, liveSurface);
          }
          throw createTaskBrowserError(
            403,
            "FORBIDDEN",
            "官方云端浏览器已关闭或切换，已立即拦截操作以防止误触宿主机谷歌账号"
          );
        }
        const liveRect = liveSurface.rect;
        state.activeCropRect = { ...liveRect, targetKind: liveSurface.targetKind };
        if (normalizedInput.type === "drag") {
          const sPt = clampToCrop(normalizedInput.fromX, normalizedInput.fromY, liveRect);
          const ePt = clampToCrop(normalizedInput.toX, normalizedInput.toY, liveRect);
          normalizedInput.fromX = sPt.x;
          normalizedInput.fromY = sPt.y;
          normalizedInput.toX = ePt.x;
          normalizedInput.toY = ePt.y;
        } else if (typeof normalizedInput.x === "number" && typeof normalizedInput.y === "number") {
          const pt = clampToCrop(normalizedInput.x, normalizedInput.y, liveRect);
          normalizedInput.x = pt.x;
          normalizedInput.y = pt.y;
        } else if (normalizedInput.type === "key" || normalizedInput.type === "type" || normalizedInput.type === "paste") {
          if (liveSurface.targetKind !== "vnc_canvas") {
            throw createTaskBrowserError(
              403,
              "FORBIDDEN",
              "当前云端浏览器未处于实时交互画布状态，已拦截键盘输入以保护宿主机页面"
            );
          }
        }
      }

      const mouse = page.mouse;
      const keyboard = page.keyboard;

      switch (normalizedInput.type) {
        case "click": {
          await mouse.click(normalizedInput.x, normalizedInput.y, {
            button: normalizedInput.button,
            clickCount: 1,
          });
          break;
        }
        case "dblclick": {
          if (typeof mouse.dblclick === "function") {
            await mouse.dblclick(normalizedInput.x, normalizedInput.y, { button: normalizedInput.button });
          } else {
            await mouse.click(normalizedInput.x, normalizedInput.y, {
              button: normalizedInput.button,
              clickCount: 2,
            });
          }
          break;
        }
        case "drag": {
          await mouse.move(normalizedInput.fromX, normalizedInput.fromY);
          await mouse.down({ button: normalizedInput.button });
          try {
            await mouse.move(normalizedInput.toX, normalizedInput.toY, { steps: normalizedInput.steps });
          } finally {
            await mouse.up({ button: normalizedInput.button });
          }
          break;
        }
        case "mousedown": {
          await mouse.move(normalizedInput.x, normalizedInput.y);
          await mouse.down({ button: normalizedInput.button });
          break;
        }
        case "mouseup": {
          await mouse.move(normalizedInput.x, normalizedInput.y);
          await mouse.up({ button: normalizedInput.button });
          break;
        }
        case "mousemove": {
          await mouse.move(normalizedInput.x, normalizedInput.y);
          break;
        }
        case "wheel": {
          if (typeof mouse.move === "function") {
            await mouse.move(normalizedInput.x, normalizedInput.y);
          }
          await mouse.wheel(normalizedInput.deltaX, normalizedInput.deltaY);
          break;
        }
        case "key": {
          if (activeCrop) {
            const focused = await focusRemoteBrowserCanvas(page);
            if (isProtectedHost && !focused) {
              throw createTaskBrowserError(403, "FORBIDDEN", "云端浏览器画布未获得焦点，已拦截按键以防写入宿主机页面");
            }
          }
          await keyboard.press(normalizedInput.chord);
          break;
        }
        case "type": {
          if (activeCrop) {
            const focused = await focusRemoteBrowserCanvas(page);
            if (isProtectedHost && !focused) {
              throw createTaskBrowserError(403, "FORBIDDEN", "云端浏览器画布未获得焦点，已拦截文本输入以防写入宿主机页面");
            }
          }
          const isPureAscii = /^[\x20-\x7E\r\n\t]*$/.test(normalizedInput.text);
          if (isPureAscii && typeof keyboard.type === "function") {
            await keyboard.type(normalizedInput.text);
          } else if (typeof keyboard.insertText === "function") {
            await keyboard.insertText(normalizedInput.text);
          } else {
            await keyboard.type(normalizedInput.text);
          }
          break;
        }
        case "paste": {
          if (activeCrop) {
            const focused = await focusRemoteBrowserCanvas(page);
            if (isProtectedHost && !focused) {
              throw createTaskBrowserError(403, "FORBIDDEN", "云端浏览器画布未获得焦点，已拦截粘贴以防写入宿主机页面");
            }
          }
          if (typeof keyboard.insertText === "function") {
            await keyboard.insertText(normalizedInput.text);
          } else {
            await keyboard.type(normalizedInput.text);
          }
          break;
        }
        default:
          throw createTaskBrowserError(400, "FORBIDDEN", "不支持的任务交互输入类型");
      }

      this._schedulePostInputRefresh(state, runtime);
    };

    const runPromise = state.inputChain.then(dispatch, dispatch);
    state.inputChain = runPromise.catch(() => {});
    await runPromise;

    return {
      ok: true,
      slotId: state.slotId,
      cid: leaseCid,
      type: normalizedInput.type,
      viewport: realViewport,
      leaseExpiresAt,
    };
  }

  getTaskBrowserState(runtime, cid = "") {
    assertRuntime(runtime);
    const sid = String(runtime.slotId).trim();
    const cleanCid = String(cid || "").trim();
    if (cleanCid) {
      const state = this._findExistingState(sid, cleanCid);
      const lease = this._getActiveLease(runtime, cleanCid);
      return {
        slotId: sid,
        streaming: Boolean(state && state.mode !== "idle" && state.observers.size > 0),
        mode: state ? state.mode : "idle",
        cropMode: state?.activeCropRect ? "remote_browser" : "full_page",
        observerCount: state ? state.observers.size : 0,
        takeoverActive: Boolean(lease),
        leaseOwner: lease?.userId || null,
        cid: lease?.cid || cleanCid,
        expiresAt: lease?.expiresAt || null,
        navigationFrozen: Boolean(lease),
      };
    }

    const states = this._getSlotStates(sid);
    let totalObservers = 0;
    let activeStreamCount = 0;
    let primaryState = null;
    for (const st of states) {
      totalObservers += st.observers.size;
      if (st.mode !== "idle" && st.observers.size > 0) {
        activeStreamCount += 1;
        if (!primaryState || st.mode === "remote_browser_clip") {
          primaryState = st;
        }
      } else if (!primaryState) {
        primaryState = st;
      }
    }
    const lease = this._getActiveLease(runtime);
    return {
      slotId: sid,
      streaming: activeStreamCount > 0,
      activeStreamCount,
      mode: primaryState ? primaryState.mode : "idle",
      cropMode: primaryState?.activeCropRect ? "remote_browser" : "full_page",
      observerCount: totalObservers,
      takeoverActive: Boolean(lease),
      leaseOwner: lease?.userId || null,
      cid: lease?.cid || primaryState?.activeCid || "",
      expiresAt: lease?.expiresAt || null,
      navigationFrozen: Boolean(lease),
    };
  }

  async forceReleaseTaskForSlot(runtime, reason = "slot_suspended") {
    return this.releaseTask(runtime, { force: true, reason });
  }

  async disposeTaskBrowser(runtimeOrSlotId) {
    const slotId =
      typeof runtimeOrSlotId === "string"
        ? runtimeOrSlotId.trim()
        : String(runtimeOrSlotId?.slotId || "").trim();
    if (!slotId) return;
    const states = this._getSlotStates(slotId);
    if (states.length === 0) return;

    for (const state of states) {
      state.disposing = true;
      this._clearIdleTimer(state);
      this._clearDisconnectGraceTimer(state);

      for (const observer of Array.from(state.observers)) {
        observer.cleanup({ suppressAutoRelease: true });
        try {
          if (!observer.res.writableEnded && !observer.res.destroyed) {
            observer.res.end();
          }
        } catch {}
      }

      await this._stopCapture(state, { releaseTab: true });
      this._clearIdleTimer(state);
      this._clearDisconnectGraceTimer(state);
      if (state.cdpStartupTimer) {
        clearTimeout(state.cdpStartupTimer);
        state.cdpStartupTimer = null;
      }
      if (state.fallbackTimer) {
        clearInterval(state.fallbackTimer);
        state.fallbackTimer = null;
      }
      if (state.clipTimer) {
        clearTimeout(state.clipTimer);
        state.clipTimer = null;
      }
      if (state.surfaceProbeTimer) {
        clearInterval(state.surfaceProbeTimer);
        state.surfaceProbeTimer = null;
      }
      if (state.postInputCaptureTimer) {
        clearTimeout(state.postInputCaptureTimer);
        state.postInputCaptureTimer = null;
      }
      state.activeCropRect = null;
      state.activeLeaseTtlMs = null;
      this._slots.delete(state.key);
    }
  }
}

export function createTaskBrowserController(options = {}) {
  return new SlotTaskBrowserController(options);
}

const defaultTaskBrowserController = createTaskBrowserController();

export async function attachTaskStream(runtime, req, res, options = {}) {
  return defaultTaskBrowserController.attachTaskStream(runtime, req, res, options);
}

export async function takeoverTask(runtime, options = {}) {
  return defaultTaskBrowserController.takeoverTask(runtime, options);
}

export const takeover = takeoverTask;

export async function releaseTask(runtime, options = {}) {
  return defaultTaskBrowserController.releaseTask(runtime, options);
}

export const release = releaseTask;

export async function forwardTaskInput(runtime, options = {}) {
  return defaultTaskBrowserController.forwardTaskInput(runtime, options);
}

export const forwardInput = forwardTaskInput;

export function getTaskBrowserState(runtime, cid = "") {
  return defaultTaskBrowserController.getTaskBrowserState(runtime, cid);
}

export async function forceReleaseTaskForSlot(runtime, reason = "slot_suspended") {
  return defaultTaskBrowserController.forceReleaseTaskForSlot(runtime, reason);
}

export async function disposeTaskBrowser(runtimeOrSlotId) {
  return defaultTaskBrowserController.disposeTaskBrowser(runtimeOrSlotId);
}
