import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chromium } from "playwright";
import {
  normalizeProxyUrl,
  reclaimProfileLock,
  sanitizeBrowserError,
  toChromiumProxyConfig,
} from "./proxy-net.mjs";
import {
  classifyGeminiLoginState,
  hasValidGeminiAuthCookies,
  isGoogleAuthUrl,
} from "./gemini-auth-state.mjs";
import { normalizeAccountTier, parseUsagePlanTier } from "./model-tier.mjs";
import { readQuotaInPage } from "./slot-quota.mjs";

const GOOGLE_LOGIN_URL =
  "https://accounts.google.com/ServiceLogin?passive=1209600&osid=1&continue=https%3A%2F%2Fgemini.google.com%2Fapp&followup=https%3A%2F%2Fgemini.google.com%2Fapp&ec=GAZAkgU&hl=en";
const DEFAULT_LOCAL_PROXY_URL = "direct";
const MIN_FRAME_INTERVAL_MS = 140; // ~7 FPS cap prevents tunnel congestion
const MODIFIER_ONLY_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock", "NumLock"]);

export const LOGIN_VIEWPORT = Object.freeze({ width: 1024, height: 680 });
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_DISCONNECT_GRACE_MS = 25 * 1000;
export const DEFAULT_XVFB_STOP_TIMEOUT_MS = 800;
export const DEFAULT_BROWSER_CLOSE_TIMEOUT_MS = 3500;
export const DEFAULT_BROWSER_KILL_TIMEOUT_MS = 1500;
export const LOGIN_ERROR_CODES = Object.freeze([
  "PROXY_10808_ERROR",
  "SLOT_AUTH_EXPIRED",
  "MEDIA_TOKEN_EXPIRED",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_BUSY",
  "UNSUPPORTED_FILE",
  "FORBIDDEN",
  "NOT_FOUND",
]);

// Alias exported for callers/tests expecting the blueprint name while targeting locked proxy-net.mjs export.
export const reclaimStaleProfileLocks = reclaimProfileLock;

export function createLoginError(status, code, message, cause = null) {
  const err = new Error(String(message || "Remote sign-in operation failed"));
  err.status = Number.isInteger(status) ? status : 500;
  err.code = LOGIN_ERROR_CODES.includes(code) ? code : "UPSTREAM_BUSY";
  if (cause !== null && cause !== undefined) {
    err.cause = cause;
  }
  return err;
}

function defaultKillPid(pid, signal) {
  process.kill(pid, signal);
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isEsrchError(err) {
  return Boolean(err && (err.code === "ESRCH" || /ESRCH/i.test(String(err.message || ""))));
}

function withTimeout(promise, timeoutMs, onTimeoutMsg = "operation timed out") {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error(onTimeoutMsg);
      err.code = "ETIMEDOUT";
      reject(err);
    }, ms);
    timer.unref?.();

    Promise.resolve(promise).then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function resolveDefaultCacheBaseDir() {
  try {
    if (process.platform !== "win32" && fs.existsSync("/dev/shm") && fs.statSync("/dev/shm").isDirectory()) {
      return "/dev/shm";
    }
  } catch {}
  return os.tmpdir();
}

function defaultFindXvfbBinary(fsOps = fs) {
  for (const p of ["/usr/bin/Xvfb", "/usr/local/bin/Xvfb"]) {
    try {
      if (fsOps.existsSync(p)) return p;
    } catch {}
  }
  return null;
}

function shouldDisableChromeZygote() {
  if (process.platform !== "linux") return false;
  if (process.env.CHROME_NO_ZYGOTE === "1") return true;
  if (process.env.CHROME_NO_ZYGOTE === "0") return false;
  return process.arch === "arm64";
}

/**
 * Deterministic child-process reaper: sends SIGTERM, waits with event + polling fallback,
 * escalates to SIGKILL if still alive, and cleans up all timers/listeners immediately.
 */
export async function terminateChildProcess(
  procOrPid,
  {
    sigtermTimeoutMs = DEFAULT_XVFB_STOP_TIMEOUT_MS,
    sigkillTimeoutMs = DEFAULT_XVFB_STOP_TIMEOUT_MS,
    killFn = null,
    isAliveFn = null,
  } = {}
) {
  if (procOrPid === null || procOrPid === undefined) {
    return { pid: null, exited: true, signalUsed: "none" };
  }

  const isProcObj = typeof procOrPid === "object";
  const proc = isProcObj ? procOrPid : null;
  const pid =
    typeof procOrPid === "number"
      ? Number.isInteger(procOrPid)
        ? procOrPid
        : null
      : Number.isInteger(proc?.pid)
        ? proc.pid
        : null;

  const hasProcKill = Boolean(proc && typeof proc.kill === "function");
  const hasProcEvents = Boolean(proc && typeof proc.once === "function");
  const hasCustomKill = typeof killFn === "function";
  const hasCustomIsAlive = typeof isAliveFn === "function";

  let exitEventObserved = false;

  const isProcMarkedExited = () => {
    if (!proc) return false;
    if (proc.exitCode !== null && proc.exitCode !== undefined) return true;
    if (proc.signalCode !== null && proc.signalCode !== undefined) return true;
    return false;
  };

  const isAlreadyExited = () => {
    if (exitEventObserved || isProcMarkedExited()) return true;
    if (hasCustomIsAlive && pid !== null) {
      return !isAliveFn(pid);
    }
    if (!proc && pid !== null) {
      return !defaultIsPidAlive(pid);
    }
    if (!hasProcEvents && pid !== null) {
      return !defaultIsPidAlive(pid);
    }
    return false;
  };

  if (isAlreadyExited()) {
    return { pid, exited: true, signalUsed: "none" };
  }

  const sendSignal = (signal) => {
    if (hasCustomKill && pid !== null) {
      killFn(pid, signal);
      return;
    }
    if (hasProcKill) {
      proc.kill(signal);
      return;
    }
    if (pid !== null) {
      defaultKillPid(pid, signal);
    }
  };

  const waitForExit = (timeoutMs) => {
    if (isAlreadyExited()) return Promise.resolve(true);
    const ms = Math.max(10, Number(timeoutMs) || 800);
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      let poll = null;

      const finish = (exited) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (poll) clearInterval(poll);
        if (hasProcEvents) {
          proc.removeListener?.("exit", onExit);
          proc.removeListener?.("close", onExit);
        }
        resolve(exited);
      };

      const onExit = () => {
        exitEventObserved = true;
        finish(true);
      };

      if (hasProcEvents) {
        proc.once("exit", onExit);
        proc.once("close", onExit);
      }

      if (isAlreadyExited()) {
        finish(true);
        return;
      }

      timer = setTimeout(() => {
        finish(isAlreadyExited());
      }, ms);

      const pollInterval = Math.min(50, Math.max(10, Math.floor(ms / 5)));
      poll = setInterval(() => {
        if (isAlreadyExited()) {
          finish(true);
        }
      }, pollInterval);
    });
  };

  let signalUsed = "SIGTERM";
  try {
    sendSignal("SIGTERM");
  } catch (err) {
    if (isEsrchError(err)) {
      return { pid, exited: true, signalUsed };
    }
  }

  if (await waitForExit(sigtermTimeoutMs)) {
    return { pid, exited: true, signalUsed };
  }

  signalUsed = "SIGKILL";
  try {
    sendSignal("SIGKILL");
  } catch (err) {
    if (isEsrchError(err)) {
      return { pid, exited: true, signalUsed };
    }
  }

  const exited = await waitForExit(sigkillTimeoutMs);
  return { pid, exited, signalUsed };
}

/**
 * Spawns an isolated private Xvfb virtual display in :90..:199 (never touches :0).
 * Returns an idempotent async stop() handle that executes SIGTERM -> SIGKILL and cleans X11 lock files.
 */
export async function startPrivateXvfb({
  findXvfbBinaryFn = null,
  spawnFn = spawn,
  fsOps = fs,
  viewport = LOGIN_VIEWPORT,
  sigtermTimeoutMs = DEFAULT_XVFB_STOP_TIMEOUT_MS,
  sigkillTimeoutMs = DEFAULT_XVFB_STOP_TIMEOUT_MS,
  startupTimeoutMs = 2500,
  pollIntervalMs = 60,
  killFn = null,
  isAliveFn = null,
} = {}) {
  const bin =
    typeof findXvfbBinaryFn === "function"
      ? findXvfbBinaryFn()
      : defaultFindXvfbBinary(fsOps);
  if (!bin) return null;

  const vw = Number(viewport?.width) || LOGIN_VIEWPORT.width;
  const vh = Number(viewport?.height) || LOGIN_VIEWPORT.height;

  const cleanupDisplayFiles = (d) => {
    for (const p of [`/tmp/.X${d}-lock`, `/tmp/.X11-unix/X${d}`]) {
      try {
        fsOps.rmSync(p, { force: true });
      } catch {}
    }
  };

  for (let d = 90; d < 200; d++) {
    let busy = false;
    try {
      busy = Boolean(fsOps.existsSync(`/tmp/.X${d}-lock`) || fsOps.existsSync(`/tmp/.X11-unix/X${d}`));
    } catch {
      busy = false;
    }
    if (busy) continue;

    const display = `:${d}`;
    const proc = spawnFn(
      bin,
      [display, "-screen", "0", `${vw + 40}x${vh + 120}x24`, "-nolisten", "tcp", "-ac"],
      {
        stdio: "ignore",
        detached: false,
      }
    );

    const started = await new Promise((resolve) => {
      let done = false;
      let pollTimer = null;

      const finish = (ok) => {
        if (done) return;
        done = true;
        if (pollTimer) clearTimeout(pollTimer);
        proc.removeListener?.("exit", onFail);
        proc.removeListener?.("error", onFail);
        resolve(ok);
      };

      const onFail = () => finish(false);
      proc.once?.("exit", onFail);
      proc.once?.("error", onFail);

      const startAt = Date.now();
      const poll = () => {
        if (done) return;
        let ready = false;
        try {
          ready = Boolean(fsOps.existsSync(`/tmp/.X11-unix/X${d}`));
        } catch {
          ready = false;
        }
        if (ready) {
          finish(true);
          return;
        }
        if (Date.now() - startAt >= startupTimeoutMs) {
          finish(false);
          return;
        }
        pollTimer = setTimeout(poll, Math.max(10, Number(pollIntervalMs) || 60));
      };
      poll();
    });

    if (!started) {
      await terminateChildProcess(proc, {
        sigtermTimeoutMs: 250,
        sigkillTimeoutMs: 250,
        killFn,
        isAliveFn,
      }).catch(() => {});
      cleanupDisplayFiles(d);
      continue;
    }

    let stopPromise = null;
    const stop = () => {
      if (!stopPromise) {
        stopPromise = (async () => {
          const res = await terminateChildProcess(proc, {
            sigtermTimeoutMs,
            sigkillTimeoutMs,
            killFn,
            isAliveFn,
          });
          cleanupDisplayFiles(d);
          return {
            exited: res.exited,
            signalUsed: res.signalUsed,
            pid: res.pid,
            display,
            displayNum: d,
          };
        })();
      }
      return stopPromise;
    };

    return {
      display,
      displayNum: d,
      pid: Number.isInteger(proc?.pid) ? proc.pid : null,
      proc,
      stop,
    };
  }

  return null;
}

export async function inspectLoginPage(page, context) {
  if (!page || page.isClosed?.()) {
    return { state: "closed", heading: "Sign-in session closed", hint: "" };
  }

  let cookies = [];
  try {
    cookies = await context.cookies([
      "https://gemini.google.com",
      "https://google.com",
      "https://accounts.google.com",
    ]);
  } catch {}

  const info = await page
    .evaluate(() => {
      const isVis = (el) => {
        if (!el) return false;
        if (el.hidden || el.getAttribute?.("hidden") !== null || el.getAttribute?.("aria-hidden") === "true") {
          return false;
        }
        try {
          if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
            const style = window.getComputedStyle(el);
            if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) {
              return false;
            }
          }
        } catch {}
        if (typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }
        return el.offsetParent !== null;
      };

      const SIGN_IN_TEXT_RE =
        /^(Sign in|Sign in to Gemini|Sign in to Google|Log in|Use another account|登录|立即登录|登入|使用 Google 账号登录|登录 Gemini)$/i;
      const extractCleanBtnText = (el) => {
        if (!el) return "";
        let raw = "";
        if (typeof el.cloneNode === "function") {
          try {
            const clone = el.cloneNode(true);
            clone.querySelectorAll?.("mat-icon, svg, i, .material-icons, .google-material-symbols").forEach((n) => n.remove());
            raw = clone.textContent || "";
          } catch {
            raw = el.textContent || "";
          }
        } else {
          raw = el.textContent || "";
        }
        const normalized = String(raw).replace(/\s+/g, " ").trim();
        if (SIGN_IN_TEXT_RE.test(normalized)) return normalized;
        if (typeof el.querySelectorAll === "function") {
          for (const child of el.querySelectorAll("span, a")) {
            const ct = String(child.textContent || "").replace(/\s+/g, " ").trim();
            if (SIGN_IN_TEXT_RE.test(ct)) return ct;
          }
        }
        return normalized;
      };
      const isSignedInAccountEl = (el) => {
        const aria = String(el?.getAttribute?.("aria-label") || "").replace(/\s+/g, " ").trim();
        return Boolean(
          aria &&
            /(Google Account|Google 账号|Google 账户)/i.test(aria) &&
            !/\b(not signed in|signed out|sign in)\b|未登录|已退出|立即登录|请登录/i.test(aria)
        );
      };
      const isSignInHref = (rawHref) => {
        const href = String(rawHref || "").trim();
        if (!href) return false;
        if (/SignOutOptions|ManageAccount|Logout/i.test(href)) return false;
        if (/accounts\.google\.com\/(?:ServiceLogin|v3\/signin|signin|AccountChooser|InteractiveLogin|AddSession)/i.test(href)) {
          return true;
        }
        if (/(?:^|\/)(?:ServiceLogin|AccountChooser)(?:\b|\?|#|$)/i.test(href)) {
          return true;
        }
        try {
          const u = new URL(href, location.href);
          if (u.hostname.toLowerCase() === "accounts.google.com" && (u.pathname === "/" || u.pathname === "")) {
            return true;
          }
        } catch {}
        return false;
      };
      const isSignInEl = (el) => {
        if (!isVis(el)) return false;
        if (isSignedInAccountEl(el)) return false;
        const aria = String(el.getAttribute?.("aria-label") || "").replace(/\s+/g, " ").trim();
        if (SIGN_IN_TEXT_RE.test(aria) || /\bsign\s*in\b|立即登录|使用\s*Google\s*账号登录/i.test(aria)) {
          return true;
        }
        const href = String(el.getAttribute?.("href") || el.getAttribute?.("data-href") || "");
        if (isSignInHref(href)) {
          return true;
        }
        const clean = extractCleanBtnText(el);
        if (SIGN_IN_TEXT_RE.test(clean)) return true;
        return /\b(Sign in|Sign in to Gemini|Sign in to Google|Log in)\b|(?:立即登录|使用 Google 账号登录|登录 Gemini)/i.test(
          clean
        );
      };

      const url = location.href;
      const title = typeof document.title === "string" ? document.title : "";
      const bodyText = (document.body?.innerText || "").trim();
      const h1 =
        Array.from(document.querySelectorAll("h1, [data-a11y-title-piece], #headingText"))
          .find((el) => isVis(el) && (el.innerText || "").trim())
          ?.innerText?.trim() || "";
      const subText = Array.from(document.querySelectorAll("#headingSubtext, [jsname='V67aGc'], p, .yTaH4c"))
        .filter((el) => isVis(el) && (el.innerText || "").trim().length > 4)
        .map((el) => (el.innerText || "").trim())
        .slice(0, 3)
        .join(" ")
        .slice(0, 260);

      const errEl = Array.from(
        document.querySelectorAll('[aria-live="assertive"], [jsname="B34EJ"], .o6cuMc, .Ekjuhf, .LXRPh, [role="alert"]')
      ).find((el) => isVis(el) && (el.innerText || "").trim().length > 1);
      const errorText = errEl ? (errEl.innerText || "").trim().slice(0, 220) : "";

      const onGemini = (() => {
        try {
          const h = new URL(url).hostname.toLowerCase();
          return h === "gemini.google.com" || h.endsWith(".gemini.google.com");
        } catch {
          return false;
        }
      })();
      const isSorry = /\/sorry\//i.test(url) || /unusual traffic|异常流量/i.test(bodyText);
      const hasComposer = Boolean(
        Array.from(document.querySelectorAll('.ql-editor, [contenteditable="true"][role="textbox"], rich-textarea')).find(isVis)
      );
      const signInBtn = Array.from(document.querySelectorAll("a, button")).find(isSignInEl);
      const signInLink = Array.from(
        document.querySelectorAll('a[href*="accounts.google.com"], a[href*="ServiceLogin"], a[href*="AccountChooser"]')
      ).find((el) => isVis(el) && !isSignedInAccountEl(el) && isSignInHref(el.getAttribute?.("href")));
      const acctSelector =
        'a[aria-label*="Google Account"], button[aria-label*="Google Account"], a[aria-label*="Google 账号"], button[aria-label*="Google 账号"]';
      const acctBtn = Array.from(document.querySelectorAll(acctSelector)).find((el) => isVis(el)) || null;
      const googleAccount = acctBtn ? (acctBtn.getAttribute("aria-label") || "").trim() : "";
      const hasAccountButton = Boolean(acctBtn);
      const hasAuthGateText =
        /you.?ve been signed out|you have been signed out|sign in to continue|sign in to use gemini|已退出账号|已退出登录|登录已失效|请先登录|使用前请登录/i.test(
          bodyText
        );

      const hasCaptchaEl = Boolean(
        Array.from(
          document.querySelectorAll(
            'iframe[src*="recaptcha"], iframe[src*="captcha"], iframe[title*="reCAPTCHA"], #captchaimg, img[src*="Captcha"], input[name="ca"], [data-sitekey]'
          )
        ).find((el) => isVis(el))
      );
      const captchaTextMatch =
        /verify you.?re human|i.?m not a robot|type the text you hear or see|人机验证|图形验证|输入您看到的文字|输入图中|couldn.?t sign you in|this browser or app may not be secure|此浏览器或应用可能不安全|无法让您登录|请证明您不是机器人|unusual traffic|异常流量/i.test(
          bodyText
        );
      const passkeyOnlyMatch =
        (/use your passkey|touch your security key|insert your security key|使用通行密钥|插入安全密钥|轻触安全密钥/i.test(bodyText) ||
          url.includes("/challenge/sk") ||
          url.includes("/challenge/pk")) &&
        !Array.from(document.querySelectorAll('input[type="password"], input[type="tel"], input[name="totpPin"]')).some(isVis);

      const emailInput = Array.from(document.querySelectorAll('input[type="email"], input#identifierId')).find(isVis);
      const passInput = Array.from(document.querySelectorAll('input[type="password"]')).find(isVis);
      const codeInput = Array.from(
        document.querySelectorAll(
          'input[name="totpPin"], input[name="idvPin"], input[name="Pin"], input[autocomplete="one-time-code"], input[type="tel"]'
        )
      ).find((el) => isVis(el) && el !== emailInput);

      let promptNumber = "";
      if (
        url.includes("/challenge/dp") ||
        url.includes("/challenge/az") ||
        /tap yes|check your phone|打开.*手机|检查.*手机|点击.*是|点按.*数字|确认是您本人/i.test(bodyText)
      ) {
        const numEl = Array.from(document.querySelectorAll("samp, [data-challengetype] span, div, span")).find((el) => {
          if (!isVis(el)) return false;
          const t = (el.innerText || "").trim();
          if (!/^\d{1,3}$/.test(t)) return false;
          const fsVal = parseFloat(window.getComputedStyle(el).fontSize || "0");
          return fsVal >= 28 || el.tagName === "SAMP";
        });
        if (numEl) promptNumber = (numEl.innerText || "").trim();
      }

      const challengeOptions = [];
      if (url.includes("/challenge/selection") || /choose how you want to sign in|选择登录方式/i.test(bodyText)) {
        const items = Array.from(document.querySelectorAll('[data-challengetype], [data-challengeindex], li [role="link"], li button'));
        const seen = new Set();
        for (const el of items) {
          if (!isVis(el)) continue;
          const label = (el.innerText || "").trim().replace(/\s+/g, " ");
          if (!label || label.length < 3 || seen.has(label)) continue;
          if (/try another way|尝试其他方式|help|帮助/i.test(label) && label.length < 18) continue;
          seen.add(label);
          challengeOptions.push({ index: challengeOptions.length, label: label.slice(0, 120) });
        }
      }

      const canTryAnotherWay = Boolean(
        Array.from(document.querySelectorAll("button, a, div[role='button']")).find(
          (el) => isVis(el) && /try another way|尝试其他方式/i.test((el.innerText || "").trim())
        )
      );

      const interstitialActions = [];
      if (!emailInput && !passInput && !codeInput && !promptNumber && challengeOptions.length === 0 && !onGemini) {
        for (const btn of document.querySelectorAll("button, a[role='button']")) {
          if (!isVis(btn)) continue;
          const t = (btn.innerText || "").trim();
          if (/^(not now|skip|continue|confirm|done|next|以后再说|跳过|继续|确认|完成|下一步|暂不)$/i.test(t)) {
            interstitialActions.push({ index: interstitialActions.length, label: t });
          }
        }
      }

      let googleTier = "";
      if (onGemini) {
        const UPSELL_RE = /\b(upgrade|get|try|unlock|subscribe|switch|compare|start\s+trial)\b|升级|试用|获取/i;
        const UPSELL_HREF_RE = /upgrade|upsell|plans/i;
        const TIER_TEXT_RE =
          /^(?:(?:google\s+(?:one\s+)?ai|gemini)\s+)?(?:ultra|pro|plus|free|advanced)(?:\s*plan)?$|^google\s+one\s+ai\s+premium$|^(?:免费版?|增强版|专业版|高级版|至尊版?|旗舰版?)$/i;
        const direct = document.querySelector(
          ".mavatar-tier-label, bard-sidenav .tier-label, side-navigation-v2 .tier-label, [data-test-id='tier-label'], [data-test-id='plan-badge'], [data-test-id='subscription-badge']"
        );
        if (direct) {
          const txt = String(direct.textContent || "").replace(/\s+/g, " ").trim();
          if (txt && !UPSELL_RE.test(txt)) googleTier = txt;
        }
        if (!googleTier) {
          const cleanElText = (el) => {
            try {
              if (typeof el.cloneNode === "function") {
                const clone = el.cloneNode(true);
                const icons = clone.querySelectorAll?.("mat-icon, svg, i, .material-icons, .google-material-symbols") || [];
                for (const ic of icons) ic.remove?.();
                return String(clone.textContent || "").replace(/\s+/g, " ").trim();
              }
            } catch {}
            return String(el.textContent || "").replace(/\s+/g, " ").trim();
          };
          const containers = Array.from(
            document.querySelectorAll('header, bard-sidenav, side-navigation-v2, top-bar-actions, .top-bar, [role="banner"]')
          );
          for (const container of containers) {
            for (const el of Array.from(container.querySelectorAll("span, div, a, button, p"))) {
              if (
                el.closest?.(
                  "conversations-list, .conversations-container, input-area-v2, [data-test-id='bard-mode-menu-button'], [data-test-id='gem-mode-menu'], model-response, user-query"
                )
              ) {
                continue;
              }
              if (!isVis(el)) continue;
              const txt = cleanElText(el);
              if (!txt || txt.length > 32 || !TIER_TEXT_RE.test(txt)) continue;
              const actionAncestor = el.closest?.("a, button, [role='button']");
              const checkNode = actionAncestor || el;
              const checkText = `${String(checkNode.textContent || "")} ${String(checkNode.getAttribute?.("aria-label") || "")}`;
              const href = String(checkNode.getAttribute?.("href") || "");
              if (UPSELL_RE.test(checkText) || UPSELL_HREF_RE.test(href)) continue;
              googleTier = txt;
              break;
            }
            if (googleTier) break;
          }
        }
      }

      return {
        url,
        title,
        onGemini,
        isSorry,
        hasComposer,
        hasSignInBtn: Boolean(signInBtn),
        hasSignInButton: Boolean(signInBtn),
        hasSignInLink: Boolean(signInLink),
        hasAccountButton,
        googleAccount,
        googleTier,
        hasAuthGateText,
        h1,
        subText,
        errorText,
        hasCaptchaEl,
        captchaTextMatch,
        passkeyOnlyMatch,
        hasEmailInput: Boolean(emailInput),
        hasPassInput: Boolean(passInput),
        hasCodeInput: Boolean(codeInput),
        promptNumber,
        challengeOptions,
        canTryAnotherWay,
        interstitialActions,
      };
    })
    .catch((e) => ({ error: e?.message || String(e), url: typeof page.url === "function" ? page.url() : "" }));

  const classified = classifyGeminiLoginState({
    url: info.url || (typeof page.url === "function" ? page.url() : ""),
    title: info.title || "",
    cookies,
    domInfo: info,
  });
  if (classified?.isSignedIn && info.googleTier) {
    return { ...classified, googleTier: String(info.googleTier).trim() };
  }
  return classified;
}

function classifyLoginError(err, fallback = "Failed to start the remote sign-in browser. Please try again.") {
  if (err && Number.isInteger(err.status) && LOGIN_ERROR_CODES.includes(err.code)) {
    return err;
  }
  const raw = String(err?.message || err || "");
  if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|SOCKS|10808|ECONNREFUSED|proxy/i.test(raw)) {
    return createLoginError(
      502,
      "PROXY_10808_ERROR",
      sanitizeBrowserError(err, "The local 10808 relay channel is not connected. Ask an administrator to check the proxy service."),
      err
    );
  }
  if (/ETIMEDOUT|timeout|timed out/i.test(raw)) {
    return createLoginError(504, "UPSTREAM_TIMEOUT", sanitizeBrowserError(err, "The remote sign-in browser timed out while starting. Please try again."), err);
  }
  if (/登录会话已取消|sign-in session cancelled|cancelled|aborted/i.test(raw)) {
    return createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled", err);
  }
  return createLoginError(Number.isInteger(err?.status) ? err.status : 500, "UPSTREAM_BUSY", sanitizeBrowserError(err, fallback), err);
}

function formatSseFrame(eventName, payload) {
  const safeEvent = String(eventName || payload?.type || "message").replace(/[\r\n]/g, "");
  return `event: ${safeEvent}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function extractBrowserProcess(context) {
  if (!context || typeof context !== "object") return null;
  try {
    if (typeof context.browser === "function") {
      const browser = context.browser();
      if (browser && typeof browser.process === "function") {
        const proc = browser.process();
        if (proc) return proc;
      }
    }
  } catch {}
  try {
    if (typeof context.process === "function") {
      const proc = context.process();
      if (proc) return proc;
    }
  } catch {}
  return context._browserProcess || null;
}

function resolveDbHandle(dbInput) {
  if (!dbInput) return null;
  if (typeof dbInput.prepare === "function") return dbInput;
  if (dbInput.db && typeof dbInput.db.prepare === "function") return dbInput.db;
  return null;
}

export class SlotLoginManager {
  constructor(options = {}) {
    if (!options || typeof options !== "object") {
      throw new TypeError("SlotLoginManager requires a dependency-injected options object { db, slotPool, getProxyUrl }");
    }

    const {
      db = null,
      slotPool = null,
      getProxyUrl = null,
      launchPersistentContext = null,
      spawnFn = spawn,
      findXvfbBinaryFn = null,
      fsOps = fs,
      reclaimProfileLockFn = null,
      reclaimStaleProfileLocks: injectedReclaimStale = null,
      inspectLoginPageFn = inspectLoginPage,
      killFn = null,
      isAliveFn = null,
      cacheBaseDir = resolveDefaultCacheBaseDir(),
      idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
      disconnectGraceMs = DEFAULT_DISCONNECT_GRACE_MS,
      xvfbStopTimeoutMs = DEFAULT_XVFB_STOP_TIMEOUT_MS,
      browserCloseTimeoutMs = DEFAULT_BROWSER_CLOSE_TIMEOUT_MS,
      browserKillTimeoutMs = DEFAULT_BROWSER_KILL_TIMEOUT_MS,
      heartbeatIntervalMs = 15000,
      watchIntervalMs = 2000,
      postNavigateWaitMs = 1200,
    } = options;

    if (
      !slotPool ||
      typeof slotPool.suspendSlotForLogin !== "function" ||
      typeof slotPool.resumeSlotAfterLogin !== "function"
    ) {
      throw new TypeError(
        "SlotLoginManager requires slotPool with suspendSlotForLogin(slotId) and resumeSlotAfterLogin(slotId)"
      );
    }

    this._dbInput = db;
    this.db = resolveDbHandle(db);
    this.slotPool = slotPool;
    this.getProxyUrl = typeof getProxyUrl === "function" ? getProxyUrl : null;
    this.launchPersistentContext =
      typeof launchPersistentContext === "function"
        ? launchPersistentContext
        : (profileDir, launchOpts) => chromium.launchPersistentContext(profileDir, launchOpts);
    this.spawnFn = spawnFn;
    this.findXvfbBinaryFn = findXvfbBinaryFn;
    this.fsOps = fsOps;
    this.reclaimLocksFn =
      typeof injectedReclaimStale === "function"
        ? injectedReclaimStale
        : typeof reclaimProfileLockFn === "function"
          ? reclaimProfileLockFn
          : reclaimProfileLock;
    this.inspectLoginPageFn = typeof inspectLoginPageFn === "function" ? inspectLoginPageFn : inspectLoginPage;
    this.killFn = typeof killFn === "function" ? killFn : null;
    this.isAliveFn = typeof isAliveFn === "function" ? isAliveFn : null;
    this.cacheBaseDir = String(cacheBaseDir || resolveDefaultCacheBaseDir());
    this.idleTimeoutMs = Number(idleTimeoutMs) > 0 ? Number(idleTimeoutMs) : DEFAULT_IDLE_TIMEOUT_MS;
    this.disconnectGraceMs = Number(disconnectGraceMs) > 0 ? Number(disconnectGraceMs) : DEFAULT_DISCONNECT_GRACE_MS;
    this.xvfbStopTimeoutMs = Number(xvfbStopTimeoutMs) > 0 ? Number(xvfbStopTimeoutMs) : DEFAULT_XVFB_STOP_TIMEOUT_MS;
    this.browserCloseTimeoutMs =
      Number(browserCloseTimeoutMs) > 0 ? Number(browserCloseTimeoutMs) : DEFAULT_BROWSER_CLOSE_TIMEOUT_MS;
    this.browserKillTimeoutMs =
      Number(browserKillTimeoutMs) > 0 ? Number(browserKillTimeoutMs) : DEFAULT_BROWSER_KILL_TIMEOUT_MS;
    this.heartbeatIntervalMs = Number(heartbeatIntervalMs) > 0 ? Number(heartbeatIntervalMs) : 15000;
    this.watchIntervalMs = Number(watchIntervalMs) > 0 ? Number(watchIntervalMs) : 2000;
    this.postNavigateWaitMs = Number(postNavigateWaitMs) >= 0 ? Number(postNavigateWaitMs) : 1200;

    /** @type {Map<string, any>} */
    this.sessions = new Map();
    /** @type {Map<string, Promise<any>>} */
    this._startingPromises = new Map();
    /** @type {Map<string, AbortController>} */
    this._startingAbortControllers = new Map();
    /** @type {Map<string, Promise<any>>} */
    this._slotMutexes = new Map();
    /** @type {Set<string>} */
    this._suspendedSlots = new Set();
  }

  _withSlotMutex(slotId, taskFn) {
    const key = String(slotId);
    const prev = this._slotMutexes.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(taskFn);
    const tail = next.catch(() => {});
    this._slotMutexes.set(key, tail);
    tail.finally(() => {
      if (this._slotMutexes.get(key) === tail) {
        this._slotMutexes.delete(key);
      }
    });
    return next;
  }

  _getDbConfig(key, fallback = "") {
    if (this._dbInput && typeof this._dbInput.getConfig === "function") {
      try {
        const val = this._dbInput.getConfig(key, fallback);
        if (val !== undefined && val !== null && val !== "") return val;
      } catch {}
    }
    if (this.db) {
      try {
        const row = this.db.prepare("SELECT value FROM system_config WHERE key = ?").get(String(key));
        if (row && row.value !== undefined && row.value !== null && row.value !== "") {
          return row.value;
        }
      } catch {}
    }
    return fallback;
  }

  _getSlotRow(slotId) {
    const id = String(slotId || "").trim();
    if (!id) {
      throw createLoginError(404, "NOT_FOUND", "Slot does not exist");
    }
    if (!this.db) {
      throw createLoginError(500, "UPSTREAM_BUSY", "The sign-in manager is missing a database connection");
    }
    const row = this.db.prepare("SELECT * FROM gemini_slots WHERE id = ?").get(id);
    if (!row) {
      throw createLoginError(404, "NOT_FOUND", "Slot does not exist");
    }
    const rawProxy = this.getProxyUrl
      ? this.getProxyUrl(id, row)
      : row.proxy_override || this._getDbConfig("default_proxy", DEFAULT_LOCAL_PROXY_URL);
    const proxyUrl = normalizeProxyUrl(rawProxy || DEFAULT_LOCAL_PROXY_URL);
    return { row, proxyUrl };
  }

  async _suspendSlotOnce(slotId) {
    const id = String(slotId);
    if (this._suspendedSlots.has(id)) return;
    await this.slotPool.suspendSlotForLogin(id);
    this._suspendedSlots.add(id);
  }

  async _resumeSlotOnce(slotId, { swallowError = false, resumeOptions = undefined } = {}) {
    const id = String(slotId);
    if (!this._suspendedSlots.has(id)) return null;
    this._suspendedSlots.delete(id);
    try {
      if (resumeOptions !== undefined) {
        return await this.slotPool.resumeSlotAfterLogin(id, resumeOptions);
      }
      return await this.slotPool.resumeSlotAfterLogin(id);
    } catch (err) {
      if (swallowError) {
        console.warn(`[SlotLogin] resumeSlotAfterLogin(${id}) warning:`, err?.message || err);
        return null;
      }
      throw err;
    }
  }

  async _reclaimLocks(profileDir) {
    if (!profileDir) return { killed: [] };
    try {
      return await this.reclaimLocksFn(profileDir);
    } catch {
      return { killed: [] };
    }
  }

  _touch(session) {
    if (!session || session.completing || session.closed) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      this.stopLogin(session.slotId, {
        reason: "idle_timeout",
        cancel: true,
        sessionId: session.sessionId,
      }).catch(() => {});
    }, this.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  _clearTimers(session) {
    if (!session) return;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
    if (session.watchTimer) {
      clearTimeout(session.watchTimer);
      session.watchTimer = null;
    }
    if (session.fallbackSnapTimer) {
      clearTimeout(session.fallbackSnapTimer);
      session.fallbackSnapTimer = null;
    }
    if (session.frameAckTimers) {
      for (const t of session.frameAckTimers) {
        clearTimeout(t);
      }
      session.frameAckTimers.clear();
    }
  }

  _detachCrashListeners(session) {
    if (!session) return;
    if (session.context && session._onContextClose) {
      session.context.removeListener?.("close", session._onContextClose);
      session._onContextClose = null;
    }
    if (session.xvfb?.proc && session._onXvfbExit) {
      session.xvfb.proc.removeListener?.("exit", session._onXvfbExit);
      session._onXvfbExit = null;
    }
  }

  _attachCrashListeners(session) {
    if (!session) return;
    this._detachCrashListeners(session);

    if (session.context && typeof session.context.once === "function") {
      session._onContextClose = () => {
        if (!session.closed && !session.completing && !session.closingContext) {
          this._handleUnexpectedExit(session.slotId, session.sessionId, "browser_exited");
        }
      };
      session.context.once("close", session._onContextClose);
    }

    if (session.xvfb?.proc && typeof session.xvfb.proc.once === "function") {
      session._onXvfbExit = () => {
        if (!session.closed && !session.completing && !session.closingContext) {
          this._handleUnexpectedExit(session.slotId, session.sessionId, "xvfb_exited");
        }
      };
      session.xvfb.proc.once("exit", session._onXvfbExit);
    }
  }

  _handleUnexpectedExit(slotId, sessionId, reason) {
    this.stopLogin(slotId, {
      reason,
      cancel: true,
      sessionId,
      skipRewarm: true,
    }).catch(() => {});
  }

  _emitEvent(session, payload) {
    if (!session) return;
    const enriched = {
      slotId: session.slotId,
      sessionId: session.sessionId,
      ...payload,
    };
    session.emitter.emit("event", enriched);
  }

  _endAllStreams(session, terminalEventName, terminalPayload) {
    if (!session) return;
    const payload = {
      slotId: session.slotId,
      sessionId: session.sessionId,
      ...terminalPayload,
    };
    const streams = Array.from(session.activeStreams || []);
    session.activeStreams?.clear?.();
    session.sseClients = 0;

    for (const stream of streams) {
      try {
        stream.finish(terminalEventName, payload);
      } catch {}
    }
    session.emitter.emit("event", payload);
  }

  async _stopScreencast(session) {
    if (!session) return;
    if (session.watchTimer) {
      clearTimeout(session.watchTimer);
      session.watchTimer = null;
    }
    if (session.fallbackSnapTimer) {
      clearTimeout(session.fallbackSnapTimer);
      session.fallbackSnapTimer = null;
    }
    if (session.frameAckTimers) {
      for (const t of session.frameAckTimers) clearTimeout(t);
      session.frameAckTimers.clear();
    }
    if (session.cdp) {
      const cdp = session.cdp;
      session.cdp = null;
      await withTimeout(
        Promise.resolve(cdp.send?.("Page.stopScreencast")).catch(() => {}),
        800,
        "stopScreencast timeout"
      ).catch(() => {});
      await withTimeout(
        Promise.resolve(cdp.detach?.()).catch(() => {}),
        800,
        "cdp detach timeout"
      ).catch(() => {});
    }
  }

  async _closeContextOnly(session, fallbackProfileDir = "") {
    if (!session) {
      if (fallbackProfileDir) {
        await this._reclaimLocks(fallbackProfileDir);
      }
      return;
    }
    session.closingContext = true;
    this._clearTimers(session);
    this._detachCrashListeners(session);
    await this._stopScreencast(session);
    session.lastFrame = null;

    const context = session.context;
    const browserProc = session.browserProc || extractBrowserProcess(context);
    const browserPid = session.browserPid || (Number.isInteger(browserProc?.pid) ? browserProc.pid : null);
    const xvfb = session.xvfb;
    const profileDir = session.profileDir || fallbackProfileDir;

    session.context = null;
    session.page = null;
    session.browserProc = null;
    session.browserPid = null;
    session.xvfb = null;

    if (context && typeof context.close === "function") {
      await withTimeout(
        Promise.resolve(context.close()).catch(() => {}),
        this.browserCloseTimeoutMs,
        "browser context close timeout"
      ).catch(() => {});
    }

    if (browserProc || browserPid) {
      const killBudget = Math.max(50, Math.floor(this.browserKillTimeoutMs / 2));
      await terminateChildProcess(browserProc || browserPid, {
        sigtermTimeoutMs: killBudget,
        sigkillTimeoutMs: killBudget,
        killFn: this.killFn,
        isAliveFn: this.isAliveFn,
      }).catch(() => {});
    }

    if (xvfb && typeof xvfb.stop === "function") {
      await Promise.resolve(xvfb.stop()).catch(() => {});
    }

    if (profileDir) {
      await this._reclaimLocks(profileDir);
    }
  }

  async _launchBrowserContext({ slotId, profileDir, proxyUrl, session, signal }) {
    this.fsOps.mkdirSync(profileDir, { recursive: true });
    const cacheDir = path.join(this.cacheBaseDir, `gemini-chrome-cache-${slotId}`);
    this.fsOps.mkdirSync(cacheDir, { recursive: true });

    const assertNotCancelled = () => {
      if (session?.closed || signal?.aborted) {
        throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
      }
    };

    assertNotCancelled();
    await this._reclaimLocks(profileDir);
    assertNotCancelled();

    const { proxy, resolverRule } = toChromiumProxyConfig(proxyUrl);

    const attemptLaunch = async (wantXvfb) => {
      let xvfb = null;
      if (wantXvfb) {
        xvfb = await startPrivateXvfb({
          findXvfbBinaryFn: this.findXvfbBinaryFn,
          spawnFn: this.spawnFn,
          fsOps: this.fsOps,
          viewport: LOGIN_VIEWPORT,
          sigtermTimeoutMs: this.xvfbStopTimeoutMs,
          sigkillTimeoutMs: this.xvfbStopTimeoutMs,
          killFn: this.killFn,
          isAliveFn: this.isAliveFn,
        });
        if (xvfb && session) {
          session.xvfb = xvfb;
        }
        if (session?.closed || signal?.aborted) {
          if (xvfb) await xvfb.stop().catch(() => {});
          if (session && session.xvfb === xvfb) session.xvfb = null;
          throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
        }
      }
      const useXvfb = Boolean(xvfb);

      const env = {
        ...process.env,
        LANG: "en_US.UTF-8",
        NO_PROXY: "localhost,127.0.0.1,::1",
        no_proxy: "localhost,127.0.0.1,::1",
      };
      delete env.DISPLAY;
      delete env.XAUTHORITY;
      if (useXvfb) {
        env.DISPLAY = xvfb.display;
      }

      const args = [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        ...(shouldDisableChromeZygote() ? ["--no-zygote"] : []),
        "--disable-blink-features=AutomationControlled",
        "--disable-infobars",
        "--disable-gpu",
        `--disk-cache-dir=${cacheDir}`,
        "--disk-cache-size=1",
        "--media-cache-size=1",
        ...(resolverRule ? [resolverRule] : []),
      ];
      if (useXvfb) {
        args.push(`--window-size=${LOGIN_VIEWPORT.width},${LOGIN_VIEWPORT.height}`, "--window-position=0,0");
      } else {
        args.push("--headless=new");
      }

      let context;
      try {
        context = await this.launchPersistentContext(profileDir, {
          headless: !useXvfb,
          ...(proxy ? { proxy } : {}),
          args,
          ignoreDefaultArgs: ["--enable-automation"],
          env,
          viewport: { width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height },
          locale: "en-US",
          timezoneId: "Asia/Shanghai",
          acceptDownloads: false,
        });
      } catch (err) {
        if (xvfb) {
          await xvfb.stop().catch(() => {});
          if (session && session.xvfb === xvfb) session.xvfb = null;
        }
        await this._reclaimLocks(profileDir);
        throw err;
      }

      const browserProc = extractBrowserProcess(context);
      const browserPid = Number.isInteger(browserProc?.pid) ? browserProc.pid : null;
      if (session) {
        session.context = context;
        session.xvfb = xvfb;
        session.browserProc = browserProc;
        session.browserPid = browserPid;
      }

      if (session?.closed || signal?.aborted) {
        await this._closeContextOnly(session, profileDir).catch(() => {});
        throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
      }

      if (typeof context.addInitScript === "function") {
        await context
          .addInitScript(() => {
            Object.defineProperty(navigator, "webdriver", { get: () => undefined });
          })
          .catch(() => {});
      }

      const pages = typeof context.pages === "function" ? context.pages() : [];
      const page = pages[0] || (await context.newPage());
      if (session) {
        session.page = page;
      }
      return {
        context,
        page,
        xvfb,
        browserProc,
        browserPid,
        engine: useXvfb ? "xvfb-virtual" : "headless-new",
      };
    };

    const hasXvfb = Boolean(
      typeof this.findXvfbBinaryFn === "function"
        ? this.findXvfbBinaryFn()
        : defaultFindXvfbBinary(this.fsOps)
    );
    if (hasXvfb) {
      try {
        return await attemptLaunch(true);
      } catch (err) {
        if (session?.closed || signal?.aborted) throw err;
        console.warn(`[SlotLogin] Xvfb launch failed on ${slotId}, retrying with --headless=new:`, err?.message || err);
        await this._reclaimLocks(profileDir);
        return await attemptLaunch(false);
      }
    }
    return await attemptLaunch(false);
  }

  _bindPopupPageHandlers(session, context) {
    if (!context || typeof context.on !== "function") return;
    context.on("page", async (newPage) => {
      if (session.closed || session.completing) return;
      session.page = newPage;
      await newPage.setViewportSize?.({ width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height }).catch?.(() => {});
      if (session.remoteMode) {
        await this._attachScreencast(session, newPage);
      }
      newPage.once?.("close", async () => {
        if (session.closed || session.completing || !session.context) return;
        const remaining = (session.context.pages?.() || []).filter((p) => !p.isClosed?.());
        if (remaining.length > 0) {
          session.page = remaining[remaining.length - 1];
          if (session.remoteMode) {
            await this._attachScreencast(session, session.page);
          }
        }
      });
    });
  }

  _scheduleWatchLoop(session) {
    if (session.closed || session.completing || !session.remoteMode) return;
    session.watchTimer = setTimeout(async () => {
      if (session.closed || session.completing || !session.remoteMode) return;
      try {
        if (!session.page || session.page.isClosed?.()) {
          const pages = (session.context?.pages?.() || []).filter((p) => !p.isClosed?.());
          if (pages.length > 0) {
            session.page = pages[0];
            await this._attachScreencast(session, session.page);
          } else {
            await this.stopLogin(session.slotId, {
              reason: "page_closed",
              cancel: true,
              sessionId: session.sessionId,
            });
            return;
          }
        }
        const inspected = await this.inspectLoginPageFn(session.page, session.context);
        if (session.closed || session.completing) return;
        if (inspected?.state === "signed_in") {
          await this._completeLoginAndResume(session, inspected);
          return;
        }
        const nextUrl = inspected?.url || "";
        const nextHeading = inspected?.heading || "";
        const nextState = inspected?.state || "remote_browser";
        const metaSig = `${nextState}|${nextUrl}|${nextHeading}`;
        if (session._lastWatchMetaSig !== metaSig) {
          session._lastWatchMetaSig = metaSig;
          this._emitEvent(session, {
            type: "meta",
            url: nextUrl,
            heading: nextHeading,
            state: nextState,
          });
        }
      } catch {}
      this._scheduleWatchLoop(session);
    }, this.watchIntervalMs);
    session.watchTimer.unref?.();
  }

  async _attachScreencast(session, page) {
    await this._stopScreencast(session);
    if (!page || page.isClosed?.() || !session.context || session.closed || session.completing) return;

    if (typeof session.context.newCDPSession === "function") {
      try {
        const cdp = await session.context.newCDPSession(page);
        session.cdp = cdp;
        cdp.on?.("Page.screencastFrame", (ev) => {
          if (session.closed || session.completing) return;
          const now = Date.now();
          session.lastFrame = ev.data;
          session.lastFrameAt = now;
          this._emitEvent(session, {
            type: "frame",
            data: ev.data,
            url: page.isClosed?.() ? "" : typeof page.url === "function" ? page.url() : "",
            width: LOGIN_VIEWPORT.width,
            height: LOGIN_VIEWPORT.height,
          });
          const waitMs = Math.max(0, MIN_FRAME_INTERVAL_MS - (Date.now() - now));
          const ackTimer = setTimeout(() => {
            session.frameAckTimers?.delete(ackTimer);
            if (session.cdp === cdp && !session.closed) {
              Promise.resolve(cdp.send?.("Page.screencastFrameAck", { sessionId: ev.sessionId })).catch(() => {});
            }
          }, waitMs || MIN_FRAME_INTERVAL_MS);
          ackTimer.unref?.();
          session.frameAckTimers?.add(ackTimer);
        });
        await cdp.send?.("Page.startScreencast", {
          format: "jpeg",
          quality: 60,
          maxWidth: LOGIN_VIEWPORT.width,
          maxHeight: LOGIN_VIEWPORT.height,
          everyNthFrame: 2,
        });
      } catch {}
    }

    await this._pushSnapshot(session);
    this._scheduleWatchLoop(session);
  }

  async _pushSnapshot(session) {
    if (!session || session.closed || session.completing || !session.page || session.page.isClosed?.()) return;
    if (typeof session.page.screenshot !== "function") return;
    try {
      const buf = await session.page.screenshot({ type: "jpeg", quality: 62 });
      const b64 = Buffer.isBuffer(buf) ? buf.toString("base64") : String(buf || "");
      if (!b64 || session.closed || session.completing) return;
      session.lastFrame = b64;
      session.lastFrameAt = Date.now();
      this._emitEvent(session, {
        type: "frame",
        data: b64,
        url: typeof session.page.url === "function" ? session.page.url() : "",
        width: LOGIN_VIEWPORT.width,
        height: LOGIN_VIEWPORT.height,
      });
    } catch {}
  }

  async _enterRemoteBrowserMode(session, reason = "", signal = null) {
    if (session.closed || session.completing || signal?.aborted) {
      throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
    }
    session.remoteMode = true;
    session.escalationReason = reason;

    if (!session.context || !session.page || session.page.isClosed?.()) {
      const launched = await this._launchBrowserContext({
        slotId: session.slotId,
        profileDir: session.profileDir,
        proxyUrl: session.proxyUrl,
        session,
        signal,
      });
      if (session.closed || session.completing || signal?.aborted) {
        await this._closeContextOnly(session);
        throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
      }
      session.context = launched.context;
      session.page = launched.page;
      session.xvfb = launched.xvfb;
      session.browserProc = launched.browserProc;
      session.browserPid = launched.browserPid;
      session.engine = launched.engine;
      this._bindPopupPageHandlers(session, launched.context);
      this._attachCrashListeners(session);

      const existingCookies =
        typeof launched.context.cookies === "function"
          ? await launched.context
              .cookies(["https://gemini.google.com", "https://google.com", "https://accounts.google.com"])
              .catch(() => [])
          : [];
      const { hasPsid: hasExistingPsid } = hasValidGeminiAuthCookies(existingCookies);
      const startTargetUrl = hasExistingPsid ? "https://gemini.google.com/app" : GOOGLE_LOGIN_URL;
      if (typeof launched.page.goto === "function") {
        await launched.page.goto(startTargetUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      }
      if (session.closed || session.completing || signal?.aborted) {
        await this._closeContextOnly(session);
        throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
      }
      if (this.postNavigateWaitMs > 0 && typeof launched.page.waitForTimeout === "function") {
        await launched.page.waitForTimeout(this.postNavigateWaitMs).catch(() => {});
      }
      if (session.closed || session.completing || signal?.aborted) {
        await this._closeContextOnly(session);
        throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
      }
      if (hasExistingPsid) {
        const preCheck = await this.inspectLoginPageFn(launched.page, launched.context).catch(() => null);
        const cur = typeof launched.page.url === "function" ? launched.page.url() : "";
        if (
          preCheck?.state !== "signed_in" &&
          !cur.includes("/sorry/") &&
          !isGoogleAuthUrl(cur) &&
          typeof launched.page.goto === "function"
        ) {
          await launched.page.goto(GOOGLE_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
          if (this.postNavigateWaitMs > 0 && typeof launched.page.waitForTimeout === "function") {
            await launched.page.waitForTimeout(Math.min(this.postNavigateWaitMs, 1000)).catch(() => {});
          }
        }
      }
      if (session.email && !session.closed && typeof launched.page.locator === "function") {
        try {
          const emailBox = launched.page.locator('input[type="email"], input#identifierId').first();
          if (await emailBox.isVisible({ timeout: 1200 })) {
            await emailBox.fill(session.email);
          }
        } catch {}
      }
    }

    if (session.closed || session.completing || signal?.aborted) {
      await this._closeContextOnly(session);
      throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
    }

    await this._attachScreencast(session, session.page);

    return {
      ok: true,
      slotId: session.slotId,
      state: "remote_browser",
      sessionId: session.sessionId,
      remoteMode: true,
      engine: session.engine,
      viewport: { width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height },
      reason,
      url: typeof session.page?.url === "function" ? session.page.url() : "",
      heading: "Remote interactive sign-in browser is ready",
      hint: reason
        ? `Detected ${reason}. A separate remote sign-in browser has been opened on this page. Complete verification and sign-in directly in the view below; once you reach Gemini it will be saved automatically.`
        : "Complete Google sign-in and verification directly in the remote browser view below; once you reach Gemini it will be saved automatically.",
    };
  }

  async _persistSessionStorageState(session) {
    if (!session?.context || typeof session.context.storageState !== "function" || !session.profileDir) {
      return false;
    }
    const resolvedProf = path.resolve(session.profileDir);
    const statePath =
      path.basename(resolvedProf) === "profile"
        ? path.join(path.dirname(resolvedProf), "storage-state.json")
        : path.join(resolvedProf, "storage-state.json");
    const tmpPath = `${statePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}`;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      await session.context.storageState({ path: tmpPath });
      if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size <= 0) {
        return false;
      }
      fs.renameSync(tmpPath, statePath);
      try {
        fs.chmodSync(statePath, 0o600);
      } catch {}
      return fs.existsSync(statePath) && fs.statSync(statePath).size > 0;
    } catch {
      return false;
    } finally {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.rmSync(tmpPath, { force: true });
        }
      } catch {}
    }
  }

  async _finalizeVerifiedLoginUnlocked(session, verified) {
    if (!session) return { ok: true, state: "idle" };
    if (session._donePayload) {
      return session._donePayload;
    }
    if (
      this.sessions.get(session.slotId) !== session ||
      session.stopped ||
      (session.closed && !session.completing)
    ) {
      return { ok: true, slotId: session.slotId, state: "idle", stopped: true };
    }
    if (session.completing) {
      return session._donePayload || { ok: true, slotId: session.slotId, state: "signed_in", sessionId: session.sessionId };
    }
    session.completing = true;
    session.closed = true;
    const slotId = session.slotId;
    const verifiedUrl =
      String(verified?.url || "").trim() ||
      (session.page && typeof session.page.url === "function" ? String(session.page.url() || "") : "");
    const verifiedAccount = String(verified?.googleAccount || "").trim() || "Google Account Active";
    const verifiedTier = normalizeAccountTier(verified?.googleTier || "");
    const checkedAt = new Date().toISOString();

    this._emitEvent(session, {
      type: "signed_in_saving",
      heading: "Google sign-in succeeded. Persisting and restoring the slot...",
    });

    const storageRequired = Boolean(
      session.context && typeof session.context.storageState === "function" && session.profileDir
    );
    let storageSaved = !storageRequired;
    let usageTier = "";
    let resumeResult = null;
    try {
      if (storageRequired) {
        storageSaved = await this._persistSessionStorageState(session);
      }
      if (
        storageSaved &&
        !verifiedTier &&
        session.context &&
        typeof session.context.newPage === "function"
      ) {
        let usagePage = null;
        try {
          usagePage = await session.context.newPage();
          await usagePage.goto("https://gemini.google.com/usage", { waitUntil: "domcontentloaded", timeout: 10_000 });
          await usagePage.waitForTimeout?.(1200);
          const snap = await usagePage.evaluate(readQuotaInPage);
          if (/gemini\.google\.com\/usage/i.test(String(snap?.url || ""))) {
            usageTier = parseUsagePlanTier(snap?.text || "");
          }
        } catch {} finally {
          await usagePage?.close?.().catch(() => {});
        }
      }
      await this._closeContextOnly(session, session.profileDir);

      // In shared-browser low-disk mode, prune temporary Chromium profile caches immediately after exporting storage-state.json
      if (storageSaved && process.env.SHARED_BROWSER === "1" && session.profileDir) {
        const pruneTargets = [
          "Default/Cache",
          "Default/Code Cache",
          "Default/GPUCache",
          "Default/Service Worker",
          "ShaderCache",
          "GrShaderCache",
          "GraphiteDawnCache",
          "Crashpad",
        ];
        for (const rel of pruneTargets) {
          try {
            fs.rmSync(path.join(session.profileDir, rel), { recursive: true, force: true });
          } catch {}
        }
      }

      if (this.sessions.get(slotId) === session) {
        this.sessions.delete(slotId);
      }
    } finally {
      if (storageSaved) {
        resumeResult = await this._resumeSlotOnce(slotId, {
          swallowError: true,
          resumeOptions: {
            verifiedLogin: {
              googleSignedIn: true,
              googleAccount: verifiedAccount,
              googleTier: verifiedTier,
              usageTier,
              url: verifiedUrl,
              checkedAt,
            },
          },
        });
      } else {
        resumeResult = await this._resumeSlotOnce(slotId, { swallowError: true });
      }
    }

    if (!storageSaved) {
      const failPayload = {
        ok: false,
        slotId,
        state: "waiting",
        sessionId: session.sessionId,
        remoteMode: false,
        url: verifiedUrl,
        heading: "Failed to save the sign-in state",
        hint: "Could not write the slot auth state file (storage-state.json). Check disk permissions and try again.",
        error: "Failed to persist the sign-in state. Please try again.",
      };
      session._donePayload = failPayload;
      this._endAllStreams(session, "closed", {
        type: "closed",
        reason: "storage_state_persist_failed",
        state: "idle",
        error: failPayload.error,
      });
      return failPayload;
    }

    const googleAccount =
      (verifiedAccount && verifiedAccount !== "Google Account Active" ? verifiedAccount : "") ||
      resumeResult?.googleAccount ||
      verifiedAccount ||
      "Google Account Active";
    const health =
      resumeResult && typeof resumeResult === "object"
        ? {
            ...resumeResult,
            googleSignedIn: resumeResult.googleSignedIn ?? true,
            googleAccount: resumeResult.googleAccount || googleAccount,
            online: resumeResult.online ?? true,
          }
        : { googleSignedIn: true, googleAccount, online: true };

    const donePayload = {
      ok: true,
      slotId,
      state: "signed_in",
      sessionId: session.sessionId,
      remoteMode: false,
      url: verifiedUrl,
      googleAccount,
      heading: "Google sign-in succeeded and was saved automatically",
      hint: `The sign-in state was written to the slot's isolated auth directory and background operation has resumed (${googleAccount})`,
      health,
    };

    session._donePayload = donePayload;
    this._endAllStreams(session, "signed_in", { type: "signed_in", ...donePayload });
    return donePayload;
  }

  async _completeLoginAndResume(session, inspected = null) {
    if (!session) return { ok: true, state: "idle" };
    if (session._donePayload) {
      return session._donePayload;
    }
    if (session._completingPromise) {
      return await session._completingPromise;
    }
    if (
      this.sessions.get(session.slotId) !== session ||
      session.stopped ||
      (session.closed && !session.completing)
    ) {
      return { ok: true, slotId: session.slotId, state: "idle", stopped: true };
    }
    if (session.completing) {
      return session._donePayload || { ok: true, slotId: session.slotId, state: "signed_in", sessionId: session.sessionId };
    }

    // Re-verify live page/cookie state BEFORE setting completing/closed or emitting signed_in_saving
    let verified = inspected;
    if (session.page && !session.page.isClosed?.() && session.context) {
      try {
        verified = await this.inspectLoginPageFn(session.page, session.context);
      } catch {
        verified = null;
      }
    }
    if (
      this.sessions.get(session.slotId) !== session ||
      session.stopped ||
      (session.closed && !session.completing)
    ) {
      return { ok: true, slotId: session.slotId, state: "idle", stopped: true };
    }
    if (verified?.state !== "signed_in") {
      return {
        ok: true,
        slotId: session.slotId,
        active: !session.closed,
        state: verified?.state || "waiting",
        reason: verified?.reason || "",
        heading: verified?.heading || "Waiting for the Google page to respond...",
        hint: verified?.hint || "Please complete Google sign-in and open the Gemini home page.",
        url: verified?.url || (typeof session.page?.url === "function" ? session.page.url() : ""),
        sessionId: session.sessionId,
        remoteMode: Boolean(session.remoteMode),
      };
    }

    const runPromise = this._withSlotMutex(session.slotId, async () => {
      return await this._finalizeVerifiedLoginUnlocked(session, verified);
    });
    session._completingPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      if (session._completingPromise === runPromise) {
        session._completingPromise = null;
      }
    }
  }

  /**
   * Standard contract method (shared_contracts.md):
   * Suspends normal traffic on the slot, reclaims stale locks, launches isolated Xvfb+Chromium via 10808,
   * and guarantees full resource cleanup + resumeSlotAfterLogin on any failure or cancellation.
   */
  async startLogin(slotId, adminUserId = null, options = {}) {
    const id = String(slotId || "").trim();
    const {
      email = "",
      openRemoteBrowser = true,
    } = options && typeof options === "object" ? options : {};

    // Validate slot exists before coalescing or acquiring locks
    this._getSlotRow(id);

    const inFlight = this._startingPromises.get(id);
    if (inFlight) {
      if (openRemoteBrowser) {
        return await inFlight;
      }
      throw createLoginError(409, "UPSTREAM_BUSY", "This slot is starting the sign-in browser. Please try again shortly.");
    }

    const existing = this.sessions.get(id);
    if (
      existing &&
      !existing.closed &&
      !existing.completing &&
      openRemoteBrowser &&
      existing.remoteMode &&
      existing.page &&
      !existing.page.isClosed?.()
    ) {
      this._touch(existing);
      if (existing.disconnectTimer) {
        clearTimeout(existing.disconnectTimer);
        existing.disconnectTimer = null;
      }
      return {
        ok: true,
        slotId: id,
        state: "remote_browser",
        sessionId: existing.sessionId,
        remoteMode: true,
        engine: existing.engine,
        viewport: { width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height },
        url: typeof existing.page.url === "function" ? existing.page.url() : "",
        heading: "Reconnected to the in-progress remote sign-in browser",
        hint: "Continue completing Google sign-in and verification; once you reach Gemini the sign-in state will be saved automatically.",
      };
    }

    const abortController = new AbortController();
    this._startingAbortControllers.set(id, abortController);

    const runLaunch = async () => {
      const sessionId = crypto.randomBytes(6).toString("hex");
      try {
        return await this._withSlotMutex(id, async () => {
          let session = null;
          let profileDirForCleanup = "";
          let startedOk = false;

          try {
            if (abortController.signal.aborted) {
              throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
            }

            const prev = this.sessions.get(id);
            if (prev) {
              prev.stopped = true;
              prev.closed = true;
              prev.abortController?.abort?.(new Error("replaced_by_new_session"));
              this._endAllStreams(prev, "closed", { type: "closed", reason: "replaced_by_new_session", state: "idle" });
              await this._closeContextOnly(prev);
              if (this.sessions.get(id) === prev) {
                this.sessions.delete(id);
              }
            }

            const { row, proxyUrl } = this._getSlotRow(id);
            profileDirForCleanup = row.profile_dir;

            // Step 1: Drain & suspend regular chat traffic and acquire slot login lock
            await this._suspendSlotOnce(id);
            if (abortController.signal.aborted) {
              throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
            }

            session = {
              sessionId,
              slotId: id,
              slotName: row.name,
              adminUserId: adminUserId ? String(adminUserId) : null,
              startedAt: Date.now(),
              profileDir: row.profile_dir,
              proxyUrl,
              email: String(email || "").trim(),
              remoteMode: Boolean(openRemoteBrowser),
              engine: "",
              xvfb: null,
              browserProc: null,
              browserPid: null,
              escalationReason: "",
              completing: false,
              closingContext: false,
              closed: false,
              stopped: false,
              _donePayload: null,
              _completingPromise: null,
              abortController,
              context: null,
              page: null,
              cdp: null,
              lastFrame: null,
              lastFrameAt: 0,
              sseClients: 0,
              activeStreams: new Set(),
              frameAckTimers: new Set(),
              emitter: new EventEmitter(),
              watchTimer: null,
              idleTimer: null,
              disconnectTimer: null,
              fallbackSnapTimer: null,
              _onContextClose: null,
              _onXvfbExit: null,
            };
            session.emitter.setMaxListeners(30);
            this.sessions.set(id, session);
            this._touch(session);

            if (openRemoteBrowser) {
              const res = await this._enterRemoteBrowserMode(session, "", abortController.signal);
              startedOk = true;
              return res;
            }

            const launched = await this._launchBrowserContext({
              slotId: id,
              profileDir: row.profile_dir,
              proxyUrl,
              session,
              signal: abortController.signal,
            });
            if (session.closed || abortController.signal.aborted) {
              throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
            }
            session.context = launched.context;
            session.page = launched.page;
            session.xvfb = launched.xvfb;
            session.browserProc = launched.browserProc;
            session.browserPid = launched.browserPid;
            session.engine = launched.engine;
            this._bindPopupPageHandlers(session, launched.context);
            this._attachCrashListeners(session);

            if (typeof launched.page.goto === "function") {
              await launched.page.goto(GOOGLE_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
            }
            if (this.postNavigateWaitMs > 0 && typeof launched.page.waitForTimeout === "function") {
              await launched.page.waitForTimeout(this.postNavigateWaitMs).catch(() => {});
            }
            if (session.closed || session.stopped || abortController.signal.aborted) {
              throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
            }

            const inspected = await this.inspectLoginPageFn(launched.page, launched.context);
            if (session.closed || session.stopped || abortController.signal.aborted) {
              throw createLoginError(409, "UPSTREAM_BUSY", "Sign-in session cancelled");
            }
            if (inspected?.state === "signed_in") {
              const p = this._finalizeVerifiedLoginUnlocked(session, inspected);
              session._completingPromise = p;
              const donePayload = await p;
              if (session._completingPromise === p) session._completingPromise = null;
              startedOk = true;
              return donePayload;
            }
            if (inspected?.state === "captcha_detected") {
              const res = await this._enterRemoteBrowserMode(session, inspected.reason, abortController.signal);
              startedOk = true;
              return res;
            }
            if (session.email && inspected?.state === "email") {
              startedOk = true;
              return await this.submit(id, { action: "email", value: session.email });
            }
            startedOk = true;
            return {
              ok: true,
              slotId: id,
              ...inspected,
              sessionId,
              remoteMode: false,
              engine: session.engine,
              viewport: { width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height },
            };
          } catch (err) {
            throw classifyLoginError(err);
          } finally {
            if (!startedOk) {
              if (session) {
                session.closed = true;
                this._endAllStreams(session, "closed", {
                  type: "closed",
                  reason: abortController.signal.aborted ? "cancelled" : "start_failed",
                  state: "idle",
                });
                await this._closeContextOnly(session, profileDirForCleanup).catch(() => {});
                if (this.sessions.get(id) === session) {
                  this.sessions.delete(id);
                }
              } else if (profileDirForCleanup) {
                await this._reclaimLocks(profileDirForCleanup);
              }
              await this._resumeSlotOnce(id, { swallowError: true });
            }
          }
        });
      } finally {
        if (this._startingPromises.get(id) === launchPromise) {
          this._startingPromises.delete(id);
        }
        if (this._startingAbortControllers.get(id) === abortController) {
          this._startingAbortControllers.delete(id);
        }
      }
    };

    const launchPromise = runLaunch();
    this._startingPromises.set(id, launchPromise);
    return await launchPromise;
  }

  /**
   * Standard contract method (shared_contracts.md):
   * Unified idempotent stop path for manual stop, pagehide sendBeacon, SSE disconnect,
   * unexpected browser/Xvfb exit, and server stopAll().
   * Always tears down Chromium & Xvfb (SIGTERM -> SIGKILL), cleans profile locks,
   * closes SSE streams, and calls slotPool.resumeSlotAfterLogin(slotId) in finally.
   */
  async stopLogin(slotId, options = {}) {
    const id = String(slotId || "").trim();
    const {
      reason = "manual_stop",
      cancel = true,
      sessionId = null,
    } = options && typeof options === "object" ? options : {};

    // Preempt any in-flight startLogin BEFORE waiting on the per-slot mutex
    const preSession = this.sessions.get(id);
    const hadInFlight = this._startingAbortControllers.has(id);
    let preemptedActive = false;

    if (preSession) {
      if (sessionId && preSession.sessionId !== sessionId) {
        return {
          ok: true,
          slotId: id,
          stopped: false,
          ignored: true,
          cancelled: Boolean(cancel),
          reason,
          state: preSession.remoteMode ? "remote_browser" : "active",
        };
      }
      if (preSession.completing) {
        if (preSession._completingPromise) {
          await preSession._completingPromise.catch(() => {});
        }
        return {
          ok: true,
          slotId: id,
          stopped: false,
          cancelled: false,
          reason,
          state: preSession._donePayload?.state || "signed_in",
        };
      }
      preSession.stopped = true;
      preSession.closed = true;
      preSession.abortController?.abort?.(new Error(reason));
      preemptedActive = true;
    }

    if (hadInFlight && !sessionId) {
      this._startingAbortControllers.get(id)?.abort?.(new Error(reason));
      preemptedActive = true;
    }

    return await this._withSlotMutex(id, async () => {
      const session = this.sessions.get(id);
      if (session) {
        if (sessionId && session.sessionId !== sessionId) {
          return {
            ok: true,
            slotId: id,
            stopped: false,
            ignored: true,
            cancelled: Boolean(cancel),
            reason,
            state: session.remoteMode ? "remote_browser" : "active",
          };
        }
        if (session.completing) {
          return {
            ok: true,
            slotId: id,
            stopped: false,
            cancelled: false,
            reason,
            state: session._donePayload?.state || "signed_in",
          };
        }
      }

      const wasSuspended = this._suspendedSlots.has(id);
      const stoppedSomething = Boolean(session || wasSuspended || preemptedActive);
      let profileDir = session?.profileDir || "";
      if (!profileDir && this.db) {
        try {
          const row = this.db.prepare("SELECT profile_dir FROM gemini_slots WHERE id = ?").get(id);
          if (row?.profile_dir) profileDir = row.profile_dir;
        } catch {}
      }

      try {
        if (session) {
          session.stopped = true;
          session.closed = true;
          this._endAllStreams(session, "closed", {
            type: "closed",
            reason,
            cancelled: Boolean(cancel),
            state: "idle",
          });
          await this._closeContextOnly(session, profileDir);
          if (this.sessions.get(id) === session) {
            this.sessions.delete(id);
          }
        } else if (profileDir) {
          await this._reclaimLocks(profileDir);
        }
      } finally {
        await this._resumeSlotOnce(id, { swallowError: true });
      }

      return {
        ok: true,
        slotId: id,
        stopped: stoppedSomething,
        alreadyStopped: !stoppedSomething,
        cancelled: Boolean(cancel),
        reason,
        state: "idle",
      };
    });
  }

  /**
   * Standard contract method (shared_contracts.md):
   * Attaches an Express SSE response stream with backpressure drop-frame protection,
   * heartbeat, terminal done frame (preventing client auto-reconnect loop), and disconnect grace cleanup.
   */
  attachStream(slotId, req, res) {
    const id = String(slotId || "").trim();

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-store, no-cache, no-transform, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const session = this.sessions.get(id);
    if (!session || session.closed) {
      const closedPayload = { type: "closed", slotId: id, reason: "no_session", state: "idle" };
      if (!res.writableEnded && !res.destroyed) {
        res.write(formatSseFrame("closed", closedPayload));
        res.write(formatSseFrame("done", { type: "done", slotId: id, reason: "no_session", state: "idle" }));
        res.end();
      }
      return () => {};
    }

    this._touch(session);
    session.sseClients += 1;
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }

    let pendingFrame = null;
    let cleaned = false;

    const safeWrite = (chunk) => {
      if (cleaned || res.writableEnded || res.destroyed) return false;
      try {
        res.write(chunk);
        return true;
      } catch {
        return false;
      }
    };

    const sendObj = (obj) => {
      if (cleaned || res.writableEnded || res.destroyed) return;
      if (obj.type === "frame" && res.writableNeedDrain) {
        pendingFrame = obj;
        return;
      }
      safeWrite(formatSseFrame(obj.type || "message", obj));
    };

    const onDrain = () => {
      if (pendingFrame && !cleaned && !res.writableEnded && !res.destroyed) {
        const frame = pendingFrame;
        pendingFrame = null;
        safeWrite(formatSseFrame("frame", frame));
      }
    };
    res.on?.("drain", onDrain);

    const hb = setInterval(() => {
      if (!cleaned && !res.writableEnded && !res.destroyed && !res.writableNeedDrain) {
        safeWrite(": keep-alive\n\n");
      }
    }, this.heartbeatIntervalMs);
    hb.unref?.();

    const streamHandle = {
      send: sendObj,
      finish: (eventName, payload) => {
        if (cleaned) return;
        pendingFrame = null;
        if (!res.writableEnded && !res.destroyed) {
          safeWrite(formatSseFrame(eventName || payload?.type || "closed", payload));
          safeWrite(
            formatSseFrame("done", {
              type: "done",
              slotId: id,
              sessionId: session.sessionId,
              reason: payload?.reason || eventName || "closed",
              state: payload?.state || "idle",
            })
          );
          try {
            res.end();
          } catch {}
        }
        cleanup({ fromTerminal: true });
      },
    };

    const onEmitterEvent = (obj) => {
      if (!obj || obj.type === "closed" || obj.type === "signed_in") return;
      sendObj(obj);
    };

    const cleanup = ({ fromTerminal = false } = {}) => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(hb);
      pendingFrame = null;
      res.removeListener?.("drain", onDrain);
      req?.removeListener?.("close", onDisconnect);
      res?.removeListener?.("close", onDisconnect);
      session.emitter.off("event", onEmitterEvent);

      if (session.activeStreams.has(streamHandle)) {
        session.activeStreams.delete(streamHandle);
        session.sseClients = Math.max(0, session.sseClients - 1);
      }

      if (!fromTerminal && session.sseClients === 0 && !session.closed && !session.completing) {
        if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
        session.disconnectTimer = setTimeout(() => {
          session.disconnectTimer = null;
          if (session.sseClients === 0 && !session.closed && !session.completing) {
            this.stopLogin(id, {
              reason: "sse_disconnected",
              cancel: true,
              sessionId: session.sessionId,
            }).catch(() => {});
          }
        }, this.disconnectGraceMs);
        session.disconnectTimer.unref?.();
      }
    };

    const onDisconnect = () => cleanup({ fromTerminal: false });

    session.activeStreams.add(streamHandle);
    session.emitter.on("event", onEmitterEvent);
    req?.once?.("close", onDisconnect);
    res?.once?.("close", onDisconnect);

    // Send initial metadata + cached frame (or trigger an immediate snapshot)
    sendObj({
      type: "meta",
      slotId: id,
      sessionId: session.sessionId,
      engine: session.engine,
      state: session.remoteMode ? "remote_browser" : "active",
      viewport: { width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height },
      url: session.page && !session.page.isClosed?.() && typeof session.page.url === "function" ? session.page.url() : "",
    });

    if (session.lastFrame) {
      sendObj({
        type: "frame",
        slotId: id,
        sessionId: session.sessionId,
        data: session.lastFrame,
        url: session.page && !session.page.isClosed?.() && typeof session.page.url === "function" ? session.page.url() : "",
        width: LOGIN_VIEWPORT.width,
        height: LOGIN_VIEWPORT.height,
      });
    } else {
      this._pushSnapshot(session).catch(() => {});
    }

    return onDisconnect;
  }

  /**
   * Standard contract method (shared_contracts.md):
   * Forwards pointer/keyboard/paste/navigation input to the isolated remote login page.
   * Never logs payload.text or password input.
   */
  async sendInput(slotId, payload = {}) {
    const id = String(slotId || "").trim();
    const session = this.sessions.get(id);
    if (!session || session.closed || session.completing || !session.page || session.page.isClosed?.()) {
      throw createLoginError(404, "NOT_FOUND", "There is no in-progress remote sign-in browser session");
    }
    this._touch(session);

    const page = session.page;
    const type = String(payload?.type || "").trim().toLowerCase();
    const beforeFrameAt = session.lastFrameAt;

    const clampX = (v, fallback = 0) =>
      Math.max(0, Math.min(LOGIN_VIEWPORT.width - 1, Math.round(Number.isFinite(Number(v)) ? Number(v) : fallback)));
    const clampY = (v, fallback = 0) =>
      Math.max(0, Math.min(LOGIN_VIEWPORT.height - 1, Math.round(Number.isFinite(Number(v)) ? Number(v) : fallback)));

    if (type === "click") {
      const x = clampX(payload.x, 0);
      const y = clampY(payload.y, 0);
      const clickCount = Math.min(2, Math.max(1, Math.round(Number(payload.clickCount || 1))));
      const button = ["left", "right", "middle"].includes(payload.button) ? payload.button : "left";
      await page.mouse.click(x, y, { button, clickCount });
    } else if (type === "mousedown") {
      const x = clampX(payload.x, 0);
      const y = clampY(payload.y, 0);
      const button = ["left", "right", "middle"].includes(payload.button) ? payload.button : "left";
      await page.mouse.move(x, y);
      await page.mouse.down({ button });
    } else if (type === "mouseup") {
      const x = clampX(payload.x, 0);
      const y = clampY(payload.y, 0);
      const button = ["left", "right", "middle"].includes(payload.button) ? payload.button : "left";
      await page.mouse.move(x, y);
      await page.mouse.up({ button });
    } else if (type === "mousemove") {
      const x = clampX(payload.x, 0);
      const y = clampY(payload.y, 0);
      await page.mouse.move(x, y);
    } else if (type === "wheel") {
      const x = clampX(payload.x, LOGIN_VIEWPORT.width / 2);
      const y = clampY(payload.y, LOGIN_VIEWPORT.height / 2);
      await page.mouse.move(x, y);
      await page.mouse.wheel(Number(payload.deltaX || 0), Number(payload.deltaY || 0));
    } else if (type === "key") {
      const k = String(payload.key || "");
      if (k && !MODIFIER_ONLY_KEYS.has(k)) {
        const mods = [];
        if (payload.ctrlKey || payload.metaKey) mods.push("Control");
        if (payload.altKey) mods.push("Alt");
        if (payload.shiftKey && k.length > 1) mods.push("Shift");
        const chord = mods.length ? `${mods.join("+")}+${k}` : k;
        await page.keyboard.press(chord).catch(async () => {
          if (k.length === 1) await page.keyboard.insertText(k);
        });
      }
    } else if (type === "type" || type === "paste") {
      // Never log payload.text (may contain Google passwords or 2FA secrets)
      const txt = String(payload.text || "");
      if (txt) {
        await page.keyboard.insertText(txt);
      }
      if (type === "type" && payload.pressEnter) {
        await page.keyboard.press("Enter");
      }
    } else if (type === "nav") {
      const cmd = String(payload.cmd || "").trim().toLowerCase();
      if (cmd === "back") {
        await page.goBack?.({ timeout: 15000 }).catch?.(() => {});
      } else if (cmd === "reload") {
        await page.reload?.({ waitUntil: "domcontentloaded", timeout: 25000 }).catch?.(() => {});
      } else if (cmd === "login_home") {
        await page.goto?.(GOOGLE_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 30000 }).catch?.(() => {});
      } else {
        throw createLoginError(400, "FORBIDDEN", "Unsupported remote navigation command");
      }
    } else {
      throw createLoginError(400, "FORBIDDEN", "Unsupported remote input type");
    }

    if (session.fallbackSnapTimer) clearTimeout(session.fallbackSnapTimer);
    session.fallbackSnapTimer = setTimeout(() => {
      session.fallbackSnapTimer = null;
      if (!session.closed && !session.completing && session.lastFrameAt <= beforeFrameAt) {
        this._pushSnapshot(session).catch(() => {});
      }
    }, 300);
    session.fallbackSnapTimer.unref?.();

    return { ok: true, slotId: id };
  }

  /**
   * Non-blocking snapshot for admin overview & slot list aggregation.
   */
  getLoginStateSnapshot(slotId) {
    const id = String(slotId || "").trim();
    const session = this.sessions.get(id);
    if (!session || session.closed) {
      return {
        ok: true,
        slotId: id,
        active: false,
        state: "idle",
        remoteMode: false,
        sseClients: 0,
      };
    }
    return {
      ok: true,
      slotId: id,
      active: true,
      state: session.completing ? "signed_in" : session.remoteMode ? "remote_browser" : "active",
      remoteMode: Boolean(session.remoteMode),
      sessionId: session.sessionId,
      engine: session.engine,
      adminUserId: session.adminUserId,
      startedAt: session.startedAt,
      sseClients: session.sseClients,
    };
  }

  /**
   * Standard contract method (shared_contracts.md):
   * Inspects live login session state; auto-completes and resumes slot once signed_in is detected.
   */
  async getStatus(slotId) {
    const id = String(slotId || "").trim();
    const session = this.sessions.get(id);
    if (!session || session.closed) {
      return {
        ok: true,
        slotId: id,
        active: false,
        state: "idle",
        remoteMode: false,
      };
    }
    this._touch(session);

    if (!session.page || session.page.isClosed?.()) {
      const remaining = (session.context?.pages?.() || []).filter((p) => !p.isClosed?.());
      if (remaining.length > 0) {
        session.page = remaining[0];
      } else {
        await this.stopLogin(id, { reason: "page_closed", cancel: true, sessionId: session.sessionId });
        return {
          ok: true,
          slotId: id,
          active: false,
          state: "idle",
          remoteMode: false,
        };
      }
    }

    const inspected = await this.inspectLoginPageFn(session.page, session.context);
    if (inspected?.state === "signed_in") {
      return await this._completeLoginAndResume(session, inspected);
    }

    if (session.remoteMode) {
      return {
        ok: true,
        slotId: id,
        active: true,
        state: inspected?.state || "remote_browser",
        sessionId: session.sessionId,
        remoteMode: true,
        engine: session.engine,
        viewport: { width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height },
        reason: inspected?.reason || session.escalationReason,
        heading: inspected?.heading || "Remote interactive sign-in browser is running",
        hint:
          inspected?.hint ||
          `Current page: ${inspected?.heading || inspected?.url || "accounts.google.com"}. Once you sign in to Gemini it will be saved automatically.`,
        url: inspected?.url || "",
        adminUserId: session.adminUserId,
        startedAt: session.startedAt,
        sseClients: session.sseClients,
      };
    }

    if (inspected?.state === "captcha_detected") {
      return await this._enterRemoteBrowserMode(session, inspected.reason);
    }

    return {
      ok: true,
      slotId: id,
      active: true,
      ...inspected,
      sessionId: session.sessionId,
      remoteMode: false,
      engine: session.engine,
      viewport: { width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height },
      adminUserId: session.adminUserId,
      startedAt: session.startedAt,
      sseClients: session.sseClients,
    };
  }

  /**
   * Standard contract method (shared_contracts.md):
   * Graceful shutdown reaper across all active, starting, and suspended login slots.
   */
  async stopAll() {
    const allSlotIds = Array.from(
      new Set([
        ...this.sessions.keys(),
        ...this._startingPromises.keys(),
        ...this._startingAbortControllers.keys(),
        ...this._suspendedSlots.values(),
      ])
    );

    // Abort all in-flight launches first so concurrent stops proceed immediately
    for (const slotId of allSlotIds) {
      this._startingAbortControllers.get(slotId)?.abort?.(new Error("server_shutdown"));
      const session = this.sessions.get(slotId);
      if (session) {
        session.stopped = true;
        session.closed = true;
        session.abortController?.abort?.(new Error("server_shutdown"));
      }
    }

    await Promise.allSettled(
      allSlotIds.map((slotId) =>
        this.stopLogin(slotId, {
          reason: "server_shutdown",
          cancel: true,
          skipRewarm: true,
        })
      )
    );

    return { ok: true, stoppedSlots: allSlotIds };
  }

  // --- Optional step-by-step wizard & backward-compatible aliases ---
  async submit(slotId, { action, value = "", index = 0 } = {}) {
    const id = String(slotId || "").trim();
    const session = this.sessions.get(id);
    if (!session || session.closed || session.completing || !session.page || session.page.isClosed?.()) {
      throw createLoginError(404, "NOT_FOUND", "This slot has no in-progress sign-in session. Please start again.");
    }
    this._touch(session);

    if (session.remoteMode) {
      return await this.getStatus(id);
    }

    const page = session.page;
    if (action === "email") {
      const emailStr = String(value || "").trim();
      if (!emailStr) throw createLoginError(400, "FORBIDDEN", "Enter your Google email or phone number");
      session.email = emailStr;
      const input = page.locator('input[type="email"], input#identifierId').first();
      await input.waitFor({ state: "visible", timeout: 10000 });
      await input.fill(emailStr);
      const nextBtn = page.locator('#identifierNext button, button:has-text("下一步"), button:has-text("Next")').first();
      if ((await nextBtn.count()) > 0) await nextBtn.click();
      else await input.press("Enter");
      await page.waitForTimeout(2600);
    } else if (action === "password") {
      const pwStr = String(value || "");
      if (!pwStr) throw createLoginError(400, "FORBIDDEN", "Enter your password");
      const input = page.locator('input[type="password"]').first();
      await input.waitFor({ state: "visible", timeout: 10000 });
      await input.fill(pwStr);
      const nextBtn = page.locator('#passwordNext button, button:has-text("下一步"), button:has-text("Next")').first();
      if ((await nextBtn.count()) > 0) await nextBtn.click();
      else await input.press("Enter");
      await page.waitForTimeout(3000);
    } else if (action === "code") {
      const codeStr = String(value || "").trim();
      if (!codeStr) throw createLoginError(400, "FORBIDDEN", "Enter the verification code");
      const input = page
        .locator(
          'input[name="totpPin"], input[name="idvPin"], input[name="Pin"], input[autocomplete="one-time-code"], input[type="tel"]'
        )
        .first();
      await input.waitFor({ state: "visible", timeout: 10000 });
      await input.fill(codeStr);
      const nextBtn = page
        .locator(
          '#totpNext button, #idvPreregisteredPhoneNext button, button:has-text("下一步"), button:has-text("Next"), button:has-text("验证"), button:has-text("Verify")'
        )
        .first();
      if ((await nextBtn.count()) > 0) await nextBtn.click();
      else await input.press("Enter");
      await page.waitForTimeout(3000);
    } else if (action === "try_another_way") {
      const btn = page
        .locator('button:has-text("尝试其他方式"), button:has-text("Try another way"), a:has-text("Try another way")')
        .first();
      if ((await btn.count()) > 0) {
        await btn.click();
        await page.waitForTimeout(2200);
      }
    } else if (action === "choose_method") {
      await page.evaluate((targetIdx) => {
        const isVis = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const items = Array.from(document.querySelectorAll('[data-challengetype], [data-challengeindex], li [role="link"], li button'));
        const filtered = [];
        const seen = new Set();
        for (const el of items) {
          if (!isVis(el)) continue;
          const label = (el.innerText || "").trim().replace(/\s+/g, " ");
          if (!label || label.length < 3 || seen.has(label)) continue;
          if (/try another way|尝试其他方式|help|帮助/i.test(label) && label.length < 18) continue;
          seen.add(label);
          filtered.push(el);
        }
        if (filtered[targetIdx]) filtered[targetIdx].click();
      }, Number(index || 0));
      await page.waitForTimeout(2500);
    } else if (action === "interstitial_action") {
      await page.evaluate((targetIdx) => {
        const isVis = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const btns = Array.from(document.querySelectorAll("button, a[role='button']")).filter(
          (b) =>
            isVis(b) &&
            /^(not now|skip|continue|confirm|done|next|以后再说|跳过|继续|确认|完成|下一步|暂不)$/i.test(
              (b.innerText || "").trim()
            )
        );
        if (btns[targetIdx]) btns[targetIdx].click();
      }, Number(index || 0));
      await page.waitForTimeout(2400);
    }

    const inspected = await this.inspectLoginPageFn(page, session.context);
    if (inspected?.state === "signed_in") {
      return await this._completeLoginAndResume(session, inspected);
    }
    if (inspected?.state === "captcha_detected") {
      return await this._enterRemoteBrowserMode(session, inspected.reason);
    }
    return {
      ok: true,
      slotId: id,
      ...inspected,
      sessionId: session.sessionId,
      remoteMode: false,
      engine: session.engine,
      viewport: { width: LOGIN_VIEWPORT.width, height: LOGIN_VIEWPORT.height },
    };
  }

  async popRemoteBrowser(slotId, reason = "") {
    const id = String(slotId || "").trim();
    const session = this.sessions.get(id);
    if (!session || session.closed) {
      return await this.startLogin(id, null, { openRemoteBrowser: true });
    }
    this._touch(session);
    return await this._enterRemoteBrowserMode(session, reason);
  }

  hasActiveSession(slotId) {
    const s = this.sessions.get(String(slotId || "").trim());
    return Boolean(s && !s.closed);
  }

  listActiveSessions() {
    const out = [];
    for (const s of this.sessions.values()) {
      if (!s || s.closed) continue;
      out.push({
        slotId: s.slotId,
        sessionId: s.sessionId,
        adminUserId: s.adminUserId,
        startedAt: s.startedAt,
        remoteMode: Boolean(s.remoteMode),
        sseClients: s.sseClients,
      });
    }
    return out;
  }

  async start(slotId, opts = {}) {
    return await this.startLogin(slotId, null, opts);
  }

  async finish(slotId, opts = {}) {
    return await this.stopLogin(slotId, opts);
  }

  async shutdownAll() {
    return await this.stopAll();
  }
}

export function createSlotLoginManager(options = {}) {
  return new SlotLoginManager(options);
}
