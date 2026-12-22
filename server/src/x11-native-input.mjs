import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  READ_ATTACHMENT_STATE_FN,
  evaluateAttachmentSettle,
  attachmentSettleTimeoutMs,
  attachmentSeenTimeoutMs,
} from "./attachment-settle.mjs";
import {
  COMPOSER_EDITOR_SELECTOR,
  READ_COMPOSER_TEXT_FN,
  FOCUS_COMPOSER_END_FN,
  CLEAR_COMPOSER_TEXT_FN,
  INSERT_COMPOSER_TEXT_FN,
  promptPresentInEditor,
} from "./composer-prompt.mjs";
import { inspectComposerModeInPage } from "./task-policy.mjs";

function logAttach(event, fields = {}) {
  try { console.info(`[attach] ${event}`, fields); } catch {}
}

function runExecFile(bin, args, { env = process.env, timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env, timeout }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function sleep(ms, signal = null) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      return reject(err);
    }
    const timer = setTimeout(() => {
      if (signal && onAbort) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {}
      }
      resolve();
    }, waitMs);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Serializes ONLY the short (~1.5s–3.5s) foreground X11 window/mouse/clipboard submit window
 * across concurrent tabs sharing an Xvfb display. Never blocks the 10–30s reply streaming phase.
 */
export function createX11FocusLock() {
  let chain = Promise.resolve();
  return function withX11FocusLock(fn, { signal = null } = {}) {
    if (signal?.aborted) {
      const err = new Error(String(signal.reason || "USER_STOP"));
      err.name = "AbortError";
      return Promise.reject(err);
    }
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const prev = chain;
    chain = prev.catch(() => {}).then(() => gate);

    const waitPrev =
      signal && typeof signal.addEventListener === "function"
        ? new Promise((resolve, reject) => {
            if (signal.aborted) {
              const err = new Error(String(signal.reason || "USER_STOP"));
              err.name = "AbortError";
              return reject(err);
            }
            let settled = false;
            const onAbort = () => {
              if (settled) return;
              settled = true;
              const err = new Error(String(signal.reason || "USER_STOP"));
              err.name = "AbortError";
              reject(err);
            };
            signal.addEventListener("abort", onAbort, { once: true });
            prev.catch(() => {}).then(() => {
              if (settled) return;
              settled = true;
              try {
                signal.removeEventListener("abort", onAbort);
              } catch {}
              resolve();
            });
          })
        : prev.catch(() => {});

    return waitPrev
      .then(async () => {
        if (signal?.aborted) {
          const err = new Error(String(signal.reason || "USER_STOP"));
          err.name = "AbortError";
          throw err;
        }
        return await fn();
      })
      .finally(() => {
        release();
      });
  };
}

async function xdo(display, args, signal = null) {
  if (signal?.aborted) {
    const err = new Error(String(signal.reason || "USER_STOP"));
    err.name = "AbortError";
    throw err;
  }
  await runExecFile("xdotool", args, {
    env: { ...process.env, DISPLAY: display },
    timeout: 4000,
  });
}

async function smoothMouseMove(display, x1, y1, x2, y2, { steps = 6, stepDelayMs = 22, signal = null, xdoFn = xdo } = {}) {
  const count = Math.max(1, Number(steps) || 1);
  for (let i = 1; i <= count; i += 1) {
    const x = Math.round(x1 + ((x2 - x1) * i) / count);
    const y = Math.round(y1 + ((y2 - y1) * i) / count);
    await xdoFn(display, ["mousemove", "--sync", String(x), String(y)], signal);
    if (i < count && stepDelayMs > 0) {
      await sleep(stepDelayMs, signal);
    }
  }
}

export async function spawnXclipFromBuffer(display, buf, mimeType = "", { timeout = 6000, spawnFn = spawn } = {}) {
  const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf ?? ""), "utf8");
  const safeMime = mimeType
    ? /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(String(mimeType || "").trim())
      ? String(mimeType).trim().toLowerCase()
      : "image/png"
    : "";
  const args = safeMime
    ? ["-selection", "clipboard", "-t", safeMime, "-i"]
    : ["-selection", "clipboard", "-i"];
  await new Promise((resolve, reject) => {
    let settled = false;
    let child = null;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      try {
        child?.kill?.("SIGKILL");
      } catch {}
      finish(new Error(`xclip timed out after ${timeout}ms`));
    }, Math.max(500, Number(timeout) || 6000));
    timer.unref?.();
    try {
      child = spawnFn("xclip", args, {
        env: { ...process.env, DISPLAY: display },
        stdio: ["pipe", "ignore", "ignore"],
      });
    } catch (err) {
      finish(err);
      return;
    }
    child.on("error", (err) => finish(err));
    child.on("close", (code, sig) => {
      if (code === 0) finish(null);
      else finish(new Error(`xclip exited with code=${code} signal=${sig || ""}`));
    });
    if (child.stdin) {
      child.stdin.on("error", () => {});
      try {
        child.stdin.end(payload);
      } catch (err) {
        finish(err);
      }
    } else {
      finish(new Error("xclip stdin pipe unavailable"));
    }
  });
}

async function writeX11Clipboard(display, text) {
  await spawnXclipFromBuffer(display, Buffer.from(String(text ?? ""), "utf8"), "", { timeout: 6000 });
}

async function writeX11ClipboardBinary(display, buffer, mimeType = "image/png") {
  await spawnXclipFromBuffer(display, buffer, mimeType || "image/png", { timeout: 6000 });
}

/**
 * Synchronously pre-arms CDP `Page.setInterceptFileChooserDialog({ enabled: true })`
 * before executing an external X11 click trigger, preventing native OS GTK file
 * dialogs (`GtkFileChooserDialog`) from popping up and bricking Xvfb.
 */
export async function withArmedFileChooser(
  page,
  triggerFn,
  { timeout = 6000, display = "", signal = null, xdoFn = xdo } = {}
) {
  let cdp = null;
  let chooser = null;
  try {
    const ctx = typeof page?.context === "function" ? page.context() : null;
    if (ctx && typeof ctx.newCDPSession === "function") {
      try {
        cdp = await ctx.newCDPSession(page);
        await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });
      } catch {
        if (cdp) {
          try {
            await cdp.detach();
          } catch {}
          cdp = null;
        }
      }
    }
    const chooserPromise = page.waitForEvent("filechooser", { timeout });
    chooserPromise.catch(() => {});
    await sleep(60, signal);
    await triggerFn();
    chooser = await chooserPromise;
    return chooser;
  } finally {
    if (cdp) {
      try {
        await cdp.send("Page.setInterceptFileChooserDialog", { enabled: false });
      } catch {}
      try {
        await cdp.detach();
      } catch {}
    }
    if (!chooser && display) {
      try {
        await xdoFn(display, ["key", "Escape"], null);
        await sleep(120, null);
        await xdoFn(display, ["key", "Escape"], null);
      } catch {}
    }
  }
}

/**
 * Best-effort dismissal of stray OS file chooser dialogs (GtkFileChooserDialog)
 * and modal overlays on the Xvfb display.
 */
export async function x11DismissModalsAndDialogs(display, { withLock = null, signal = null, xdoFn = xdo } = {}) {
  if (!display) return;
  const run = async () => {
    try {
      await xdoFn(
        display,
        ["search", "--name", "Open Files|打开文件|Choose File|Select File", "windowclose"],
        signal
      );
    } catch {}
    try {
      await xdoFn(display, ["key", "--clearmodifiers", "Escape"], signal);
    } catch {}
    await sleep(100, null).catch(() => {});
    try {
      await xdoFn(display, ["key", "--clearmodifiers", "Escape"], signal);
    } catch {}
  };
  try {
    if (typeof withLock === "function") {
      await withLock(run, { signal: null });
    } else {
      await run();
    }
  } catch {}
}

/**
 * In-page composer sanitizer: dismisses open image-preview lightboxes / CDK
 * dialogs, removes stale attachment chips inside the composer, clears unsent
 * text, and marks `page._gemDirty = true` if anything remains stuck.
 */
export async function clearStaleComposerAttachmentsAndText(page, { forceReload = false } = {}) {
  if (!page || typeof page.evaluate !== "function") {
    if (page && forceReload) {
      try {
        page._gemDirty = true;
      } catch {}
    }
    return { cleaned: !forceReload, state: null };
  }
  const clickCloseAndRemove = async () =>
    page
      .evaluate(() => {
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return Boolean(r && r.width > 0 && r.height > 0);
        };
        if (
          document.querySelector(
            ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane [role='menu'], .cdk-overlay-pane [role='dialog'], mat-dialog-container"
          )
        ) {
          try {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          } catch {}
          const closeBtns = Array.from(
            document.querySelectorAll(
              ".cdk-overlay-pane [role='dialog'] button[aria-label*='Close' i], mat-dialog-container button[aria-label*='Close' i], .cdk-overlay-pane button[aria-label*='关闭']"
            )
          ).filter(isVis);
          for (const b of closeBtns) {
            try {
              b.click();
            } catch {}
          }
        }
        const rich = document.querySelector("rich-textarea");
        const area =
          document.querySelector("input-area-v2") ||
          document.querySelector(".input-area-container") ||
          rich?.closest("div.input-area, div[class*='input'], form") ||
          document;
        const removeBtns = Array.from(
          area.querySelectorAll(
            'button[aria-label*="Remove" i], button[aria-label*="Delete" i], button[aria-label*="Cancel" i], [data-test-id*="remove-file"], [data-test-id*="cancel"], button[aria-label*="移除"], button[aria-label*="删除"], button[aria-label*="取消"]'
          )
        ).filter((btn) => {
          if (btn.closest("input-companion-chip, .input-companion-chip, .send-button-container")) return false;
          if (btn.matches(".stop-task-button, .stop-button, [data-test-id='stop-button']")) return false;
          const aria = String(btn.getAttribute("aria-label") || "");
          if (/cancel\s+task|取消任务|deselect|取消选择/i.test(aria)) return false;
          return true;
        });
        let clicked = 0;
        for (const btn of removeBtns) {
          try {
            btn.click();
            clicked += 1;
          } catch {}
        }
        return clicked;
      })
      .catch(() => 0);

  await clickCloseAndRemove();
  await page.evaluate(CLEAR_COMPOSER_TEXT_FN, COMPOSER_EDITOR_SELECTOR).catch(() => false);

  const deadline = Date.now() + 800;
  let state = await page.evaluate(READ_ATTACHMENT_STATE_FN, []).catch(() => null);
  while (state && (state.chipCount > 0 || state.errorChips > 0) && Date.now() < deadline) {
    await sleep(100, null).catch(() => {});
    await clickCloseAndRemove();
    state = await page.evaluate(READ_ATTACHMENT_STATE_FN, []).catch(() => null);
  }
  const dirtyRemaining = Boolean(
    forceReload || (state && (state.chipCount > 0 || state.errorChips > 0 || state.hasOverlayOrDialog))
  );
  if (dirtyRemaining) {
    try {
      page._gemDirty = true;
    } catch {}
  }
  return { cleaned: !dirtyRemaining, state };
}

const PASTEABLE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);

// Upstream tool vocabulary (English + Chinese). The account-level language can
// override the browser locale, so both must always be matched. `itemRe` finds
// the menu entry, `chipWords`/`chipPhrases` identify the specific active
// companion chip for that tool (never "any chip").
export const X11_TOOL_SPECS = Object.freeze({
  image_gen: Object.freeze({
    label: "Create image",
    itemRe:
      "(?:create\\s+images?|generate\\s+images?|^images?$|^image$|生成图像|生成图片|创建图片|创建图像|图片生成|图像生成|画图)",
    excludeRe: "(?:upload|drive|photos|notebook|canvas|video|music|deep\\s+research|上传|画布|视频|音乐|深度研究)",
    chipWords: Object.freeze(["image", "images", "图片", "图像"]),
    chipPhrases: Object.freeze(["images", "image", "图片", "图像", "生成图像", "生成图片"]),
  }),
  video_gen: Object.freeze({
    label: "Create video",
    itemRe: "(?:create\\s+videos?|generate\\s+videos?|^videos?$|^video$|生成视频|创建视频|视频生成)",
    excludeRe: "(?:upload|template|drive|photos|image|music|canvas|上传|模板|图片|图像|音乐|画布)",
    chipWords: Object.freeze(["video", "videos", "视频"]),
    chipPhrases: Object.freeze(["video", "videos", "视频", "生成视频"]),
  }),
  music_gen: Object.freeze({
    label: "Create music",
    itemRe: "(?:create\\s+music|generate\\s+music|^music$|生成音乐|创建音乐|音乐生成)",
    excludeRe: "(?:upload|template|drive|photos|image|video|canvas|上传|模板|图片|图像|视频|画布)",
    chipWords: Object.freeze(["music", "音乐"]),
    chipPhrases: Object.freeze(["music", "音乐", "生成音乐"]),
  }),
  canvas: Object.freeze({
    label: "Canvas",
    itemRe: "(?:^canvas$|canvas\\b|画布协作|画布)",
    excludeRe: "(?:upload|drive|photos|上传)",
    chipWords: Object.freeze(["canvas", "画布"]),
    chipPhrases: Object.freeze(["canvas", "画布协作", "画布"]),
  }),
  deep_research: Object.freeze({
    label: "Deep Research",
    itemRe: "(?:deep\\s+research|深度研究|深入研究)",
    excludeRe: "(?:upload|drive|photos|上传)",
    chipWords: Object.freeze(["deep research", "research", "深度研究", "深入研究"]),
    chipPhrases: Object.freeze(["deep research", "深度研究", "深入研究"]),
  }),
  guided_learning: Object.freeze({
    label: "Guided Learning",
    itemRe: "(?:guided\\s+learning|引导式学习|指导式学习)",
    excludeRe: "(?:upload|drive|photos|上传)",
    chipWords: Object.freeze(["guided learning", "learning", "引导式学习", "指导式学习"]),
    chipPhrases: Object.freeze(["guided learning", "引导式学习", "指导式学习"]),
  }),
});

export const X11_PLUS_BUTTON_SELECTOR =
  'button[aria-label="Upload & tools"], button[aria-label*="Upload & tools" i], button[aria-label*="Open upload" i], button[aria-label*="Add files" i], button[aria-label*="Attach" i], button[aria-label*="上传和工具"], button[aria-label*="上传与工具"], button[aria-label*="添加"], button[aria-label*="上传"], button[data-test-id="tools-menu-button"]';

function logX11ToolOutcome(event, fields = {}) {
  // Tool names/outcomes only — never prompt or attachment content.
  try {
    console.info(`[x11-tools] ${event}`, fields);
  } catch {}
}

function toolActivationError(toolId, reason) {
  const spec = X11_TOOL_SPECS[toolId];
  const err = new Error(
    `Could not enable the requested ${spec?.label || toolId} tool upstream (${reason}); the message was not sent as plain chat`
  );
  err.code = "TOOL_ACTIVATION_FAILED";
  err.toolId = toolId;
  err.reason = reason;
  return err;
}

/**
 * Reads which known tools are verifiably active in the composer, by their
 * specific Deselect/Remove chip (English or Chinese), companion-chip label,
 * or checked direct toggle. A bare `input-companion-chip` proves nothing.
 */
export async function x11ReadActiveToolsOnPage(page) {
  if (!page || typeof page.evaluate !== "function") return [];
  const specs = Object.entries(X11_TOOL_SPECS).map(([id, s]) => ({
    id,
    chipWords: [...s.chipWords],
    chipPhrases: [...s.chipPhrases],
  }));
  return page
    .evaluate((toolSpecs) => {
      const isVis = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
        const r = el.getBoundingClientRect();
        return r && r.width >= 2 && r.height >= 2;
      };
      const inTurnOrNav = (el) =>
        Boolean(
          el.closest?.(
            "model-response, user-query, [data-role='model'], [data-role='user'], bard-sidenav, side-navigation-v2, mat-sidenav, nav"
          )
        );
      const root =
        document.querySelector("input-area-v2, .input-area-container, form") ||
        document.querySelector("rich-textarea")?.closest("div.input-area, div[class*='input']") ||
        document.body;
      const buttons = Array.from(root.querySelectorAll("button")).filter((b) => isVis(b) && !inTurnOrNav(b));
      const chips = Array.from(root.querySelectorAll("input-companion-chip, .input-companion-chip")).filter(
        (c) => isVis(c) && !inTurnOrNav(c)
      );
      const active = [];
      for (const spec of toolSpecs) {
        const direct = document.querySelector(`button[data-tool="${spec.id}"], [data-test-id="tool-${spec.id}"]`);
        const directChecked = Boolean(
          direct &&
            !inTurnOrNav(direct) &&
            (direct.getAttribute("aria-checked") === "true" ||
              direct.getAttribute("aria-pressed") === "true" ||
              direct.getAttribute("data-active") === "true")
        );
        const deselectBtn = buttons.find((b) => {
          const aria = String(b.getAttribute("aria-label") || "").toLowerCase();
          if (!/(deselect|remove|取消选择|移除)/.test(aria)) return false;
          return spec.chipWords.some((w) => aria.includes(w.toLowerCase()));
        });
        const chipLabel = chips.some((c) => {
          const txt = String(c.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
          return spec.chipPhrases.some((p) => txt === p.toLowerCase() || txt.startsWith(`${p.toLowerCase()} `));
        });
        // The aspect-ratio companion only exists while the image tool is on.
        const imageRatioBtn =
          spec.id === "image_gen" &&
          buttons.some((b) =>
            /aspect ratio|画幅比例|画幅/i.test(`${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`)
          );
        if (directChecked || deselectBtn || chipLabel || imageRatioBtn) active.push(spec.id);
      }
      return active;
    }, specs)
    .catch(() => []);
}

/**
 * Attaches files to Gemini's composer using 100% genuine OS X11 input (zero JS .click() / CDP click):
 * - Images (PNG/JPEG/WebP/GIF): genuine OS clipboard image paste (xclip -t image/* + xdotool ctrl+v)
 * - Other files (PDF/DOCX/ZIP/code/audio/video): genuine OS X11 click on '+' -> 'Upload files' + filechooser
 * Waits until Gemini's upload progress spinners completely settle (spinners === 0) before returning!
 */
export async function x11AttachFilesOnPage(
  page,
  stagedFiles = [],
  {
    display = ":77",
    withLock = null,
    signal = null,
    _xdo = xdo,
    _writeClipboardBinary = writeX11ClipboardBinary,
  } = {}
) {
  if (!page || !display || !Array.isArray(stagedFiles) || stagedFiles.length === 0) {
    return { ok: true, count: 0 };
  }
  const filePayloads = stagedFiles
    .filter((f) => f && Buffer.isBuffer(f.buffer) && f.buffer.length > 0)
    .map((f) => ({
      name: String(f.name || "upload.bin"),
      mimeType: String(f.mimeType || "application/octet-stream").trim().toLowerCase(),
      buffer: f.buffer,
    }));
  if (filePayloads.length === 0) {
    // Attachments were requested but none carried bytes: never submit the
    // prompt silently without them.
    throw new Error("Attachment data is missing; the message was not sent without its attachments");
  }

  const readUploadState = (names = []) =>
    page.evaluate(READ_ATTACHMENT_STATE_FN, names).catch(() => ({
      chipCount: 0, previewImgCount: 0, readyImgs: 0, progressCount: 0,
      errorChips: 0, sendEnabled: false, nameMatches: 0, hasOverlayOrDialog: false,
    }));

  // Upstream-confirmed readiness (multi-signal, see attachment-settle):
  // chips/names present, no genuine in-chip progress, stable across
  // polls. Bails early when nothing appears upstream at all so a missed
  // injection fails/falls back in ~10s instead of hanging to deadline.
  const waitForAttachmentSettle = async (before, expected, totalBytes = 0, names = []) => {
    const startedAt = Date.now();
    await sleep(350, signal);
    const deadline = startedAt + attachmentSettleTimeoutMs(totalBytes);
    const seenDeadline = startedAt + attachmentSeenTimeoutMs(totalBytes);
    let seenPreview = false;
    let stableTicks = 0;
    let lastReason = "not_seen";
    let lastState = null;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        const err = new Error(String(signal.reason || "ABORTED"));
        err.name = "AbortError";
        throw err;
      }
      const st = await readUploadState(names);
      lastState = st;
      const ev = evaluateAttachmentSettle(st, before, expected);
      lastReason = ev.reason;
      if (ev.seen) seenPreview = true;
      if (ev.reason === "upstream_error") {
        logAttach("settle_failed", { path: "x11", reason: ev.reason, elapsedMs: Date.now() - startedAt, state: st });
        return { settled: false, seenPreview: true, upstreamError: true, reason: ev.reason };
      }
      if (ev.ready) {
        stableTicks += 1;
        if (stableTicks >= 3) {
          await sleep(200, signal);
          logAttach("settled", { path: "x11", reason: ev.reason, elapsedMs: Date.now() - startedAt, files: expected.files, bytes: totalBytes });
          return { settled: true, seenPreview: true, reason: ev.reason };
        }
      } else {
        stableTicks = 0;
        if (!seenPreview && Date.now() >= seenDeadline) break;
      }
      await sleep(250, signal);
    }
    logAttach("settle_failed", { path: "x11", reason: lastReason, seenPreview, elapsedMs: Date.now() - startedAt, state: lastState });
    return { settled: false, seenPreview, reason: lastReason };
  };

  const imageFiles = filePayloads.filter((f) => PASTEABLE_IMAGE_MIMES.has(f.mimeType));
  const otherFiles = filePayloads.filter((f) => !PASTEABLE_IMAGE_MIMES.has(f.mimeType));
  const batchFiles = [];

  const runLocked = (fn) => (typeof withLock === "function" ? withLock(fn, { signal }) : fn());

  // 1. Single image only: fast OS X11 clipboard Ctrl+V paste (safe hit-target focus check).
  //    Multi-image (imageFiles.length > 1) or mixed batches route together through Step 2
  //    (withArmedFileChooser + '+' -> 'Upload files') to preserve filenames and avoid
  //    multi-image X11 INCR clipboard races.
  if (imageFiles.length === 1 && otherFiles.length === 0) {
    const img = imageFiles[0];
    const before = await readUploadState();
    let pastedViaClip = false;
    await runLocked(async () => {
      if (typeof page.bringToFront === "function") {
        await page.bringToFront().catch(() => {});
        await sleep(220, signal);
      }
      await dismissOverlayIfOpen(page, display, signal, _xdo);
      const editorSel =
        'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea';
      await page.evaluate(FOCUS_COMPOSER_END_FN, editorSel).catch(() => false);
      const edPt = await queryScreenPoint(page, editorSel, {
        scrollIntoView: true,
        checkHitTarget: true,
        preferCenter: true,
      });
      if (!edPt || !edPt.inViewport || !edPt.hitMatches) {
        return;
      }
      await smoothMouseMove(display, 240, 260, edPt.x, edPt.y, { steps: 5, signal, xdoFn: _xdo });
      await sleep(100, signal);
      await _xdo(display, ["click", "1"], signal);
      await sleep(140, signal);

      const clipMime = img.mimeType === "image/jpg" ? "image/jpeg" : img.mimeType;
      try {
        await _writeClipboardBinary(display, img.buffer, clipMime);
        await sleep(120, signal);
        await _xdo(display, ["key", "--clearmodifiers", "ctrl+v"], signal);
        await sleep(150, signal);
        pastedViaClip = true;
      } catch (clipErr) {
        logAttach("clipboard_image_write_failed", { message: String(clipErr?.message || clipErr) });
      }
    });

    if (pastedViaClip) {
      const settle = await waitForAttachmentSettle(before, { files: 1, images: 1 }, img.buffer.length, [img.name]);
      if (!settle.settled) {
        if (settle.seenPreview) {
          throw new Error(
            "The pasted image attachment did not finish uploading upstream; the message was not sent without it. Please retry."
          );
        }
        batchFiles.push(img);
      }
    } else {
      batchFiles.push(img);
    }
  } else {
    batchFiles.push(...imageFiles, ...otherFiles);
  }

  // 2. Attach batch (multi-image, non-image, or fallback single image) via
  //    synchronized CDP filechooser pre-arm + genuine OS X11 '+' -> 'Upload files'
  if (batchFiles.length > 0) {
    const before = await readUploadState();
    const openUploadMenuAndClick = async (cursorRef) => {
      const plusPt = await queryScreenPoint(page, X11_PLUS_BUTTON_SELECTOR);
      if (!plusPt || typeof page.waitForEvent !== "function") return null;
      await smoothMouseMove(display, cursorRef.x, cursorRef.y, plusPt.x, plusPt.y, {
        steps: 5,
        signal,
        xdoFn: _xdo,
      });
      cursorRef.x = plusPt.x;
      cursorRef.y = plusPt.y;
      await sleep(100, signal);
      await _xdo(display, ["click", "1"], signal);
      await sleep(450, signal);

      const overlaySel =
        '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container gem-menu-item, .cdk-overlay-container .mat-mdc-menu-item, .cdk-overlay-container button';
      let uploadPt = null;
      for (let i = 0; i < 6; i += 1) {
        uploadPt = await queryScreenPointByRegex(
          page,
          overlaySel,
          "(?:upload\\s+files?|upload\\s+image|from\\s+device|上传文件|上传图片)"
        );
        if (uploadPt) break;
        await sleep(120, signal);
      }
      if (!uploadPt) return null;
      await smoothMouseMove(display, cursorRef.x, cursorRef.y, uploadPt.x, uploadPt.y, {
        steps: 5,
        signal,
        xdoFn: _xdo,
      });
      cursorRef.x = uploadPt.x;
      cursorRef.y = uploadPt.y;
      await sleep(90, signal);
      return await withArmedFileChooser(
        page,
        () => _xdo(display, ["click", "1"], signal),
        { timeout: 6000, display, signal, xdoFn: _xdo }
      );
    };

    await runLocked(async () => {
      if (typeof page.bringToFront === "function") {
        await page.bringToFront().catch(() => {});
        await sleep(220, signal);
      }
      await dismissOverlayIfOpen(page, display, signal, _xdo);

      const cursor = { x: 240, y: 260 };
      let attachedOther = false;
      try {
        const chooser = await openUploadMenuAndClick(cursor);
        if (chooser) {
          const canMultiple =
            batchFiles.length <= 1 || (typeof chooser.isMultiple === "function" ? chooser.isMultiple() : true);
          if (canMultiple) {
            await chooser.setFiles(batchFiles);
            attachedOther = true;
          } else {
            await chooser.setFiles([batchFiles[0]]);
            let allAttached = true;
            for (let i = 1; i < batchFiles.length; i += 1) {
              await sleep(200, signal);
              await dismissOverlayIfOpen(page, display, signal, _xdo);
              const nextChooser = await openUploadMenuAndClick(cursor);
              if (!nextChooser) {
                allAttached = false;
                break;
              }
              await nextChooser.setFiles([batchFiles[i]]);
            }
            attachedOther = allAttached;
          }
        }
      } catch {}

      if (!attachedOther && typeof page.locator === "function") {
        const multiLoc = page.locator('input[type="file"][multiple]').first();
        if ((await multiLoc.count().catch(() => 0)) > 0) {
          await multiLoc.setInputFiles(batchFiles);
          attachedOther = true;
        } else {
          const inputLoc = page.locator('input[type="file"]').first();
          if ((await inputLoc.count().catch(() => 0)) > 0) {
            if (batchFiles.length > 1) {
              const enabledMulti = await inputLoc
                .evaluate((el) => {
                  try {
                    el.multiple = true;
                  } catch {}
                  return Boolean(el.multiple);
                })
                .catch(() => false);
              if (enabledMulti) {
                await inputLoc.setInputFiles(batchFiles);
              } else {
                for (const f of batchFiles) {
                  await inputLoc.setInputFiles([f]);
                }
              }
            } else {
              await inputLoc.setInputFiles(batchFiles);
            }
            attachedOther = true;
          }
        }
      }

      await dismissOverlayIfOpen(page, display, signal, _xdo);

      if (!attachedOther) {
        throw new Error("Could not trigger the upstream file upload picker via native X11");
      }
    });

    const settle = await waitForAttachmentSettle(
      before,
      { files: batchFiles.length, images: batchFiles.filter((f) => /^image\//i.test(f.mimeType)).length },
      batchFiles.reduce((n, f) => n + f.buffer.length, 0),
      batchFiles.map((f) => f.name)
    );
    if (!settle.settled) {
      throw new Error(
        settle.seenPreview
          ? "The attachment did not finish uploading upstream; the message was not sent without it. Please retry."
          : "The attachment never appeared in the upstream composer; the message was not sent without it. Please retry."
      );
    }
  }

  return { ok: true, count: filePayloads.length };
}

async function queryScreenPoint(
  page,
  selector,
  { textFilter = "", index = 0, scrollIntoView = false, checkHitTarget = false, preferCenter = false } = {}
) {
  return await page
    .evaluate(
      ({ sel, tf, idx, shouldScroll, checkHit, useCenter }) => {
        if (checkHit && typeof document.visibilityState === "string" && document.visibilityState !== "visible") {
          return null;
        }
        const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return r && r.width >= 2 && r.height >= 2;
        };
        const nodes = Array.from(document.querySelectorAll(sel)).filter(isVis);
        let el = null;
        if (tf) {
          const low = tf.toLowerCase();
          const aliases = low === "helium" ? ["helium", "hydrogen"] : [low];
          el =
            nodes.find((n) => aliases.includes(String(n.getAttribute("data-mode-id") || "").toLowerCase())) ||
            nodes.find((n) => aliases.includes(String(n.innerText || n.textContent || "").trim().toLowerCase())) ||
            nodes.find((n) => {
              const txt = String(n.textContent || "").toLowerCase();
              return aliases.some((a) => txt.includes(a));
            }) ||
            null;
        } else {
          el = nodes[idx] || nodes[0] || null;
        }
        if (!el) return null;
        if (shouldScroll) {
          try {
            el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
          } catch {}
        }
        const r = el.getBoundingClientRect();
        if (!r || r.width < 2 || r.height < 2) return null;
        const vx = useCenter ? r.left + r.width / 2 : r.left + Math.min(r.width / 2, 80);
        const vy = r.top + r.height / 2;
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const inViewport = vx >= 2 && vx <= vw - 2 && vy >= 2 && vy <= vh - 2;
        let hitMatches = true;
        if (checkHit) {
          const topEl = inViewport && typeof document.elementFromPoint === "function"
            ? document.elementFromPoint(vx, vy)
            : null;
          hitMatches = Boolean(topEl && (topEl === el || el.contains(topEl)));
        }
        return {
          x: Math.round((window.screenX || 0) + vx),
          y: Math.round((window.screenY || 0) + chromeTop + vy),
          vx: Math.round(vx),
          vy: Math.round(vy),
          inViewport,
          hitMatches,
          text: String(el.innerText || el.textContent || "").trim(),
        };
      },
      {
        sel: selector,
        tf: String(textFilter || ""),
        idx: Number(index) || 0,
        shouldScroll: Boolean(scrollIntoView),
        checkHit: Boolean(checkHitTarget),
        useCenter: Boolean(preferCenter),
      }
    )
    .catch(() => null);
}

async function queryScreenPointByRegex(page, selector, regexSource, { excludeRegexSource = "" } = {}) {
  return await page
    .evaluate(
      ({ sel, reSrc, exSrc }) => {
        const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return r && r.width >= 2 && r.height >= 2;
        };
        const re = new RegExp(reSrc, "i");
        const ex = exSrc ? new RegExp(exSrc, "i") : null;
        const nodes = Array.from(document.querySelectorAll(sel)).filter(isVis);
        const el =
          nodes.find((n) => {
            const txt = String(n.innerText || n.textContent || "").replace(/\s+/g, " ").trim();
            const aria = String(n.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
            const combined = `${txt} ${aria}`.trim();
            if (ex && ex.test(combined)) return false;
            return re.test(txt) || re.test(aria);
          }) || null;
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          x: Math.round((window.screenX || 0) + r.left + Math.min(r.width / 2, 80)),
          y: Math.round((window.screenY || 0) + chromeTop + r.top + r.height / 2),
          text: String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim(),
          aria: String(el.getAttribute("aria-label") || "").trim(),
        };
      },
      { sel: selector, reSrc: String(regexSource || ""), exSrc: String(excludeRegexSource || "") }
    )
    .catch(() => null);
}

async function dismissOverlayIfOpen(page, display, signal = null, xdoFn = xdo) {
  const hasOverlay = await page
    .evaluate(() =>
      Boolean(
        document.querySelector(
          '.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane [role="menu"], .cdk-overlay-pane [role="dialog"], mat-dialog-container'
        )
      )
    )
    .catch(() => false);
  if (hasOverlay) {
    await xdoFn(display, ["key", "Escape"], signal);
    await sleep(120, signal);
  }
}

/**
 * Enables one Gemini composer tool (image/video/music/canvas/research/
 * guided learning) via genuine OS X11 clicks, then VERIFIES that tool's
 * specific chip is active. Returns {ok:false, reason} instead of silently
 * succeeding when the menu entry is missing or activation cannot be
 * verified. Caller must already hold the X11 focus lock.
 */
export async function x11EnableToolOnPage(
  page,
  { display, toolId = "", cursor = { x: 240, y: 260 }, signal = null, attempts = 2 } = {}
) {
  const spec = X11_TOOL_SPECS[toolId];
  if (!display || !spec) {
    return { ok: false, changed: false, cursor, toolId, reason: !spec ? "unknown_tool" : "no_display" };
  }
  const maxAttempts = Math.max(1, Math.min(3, Number(attempts) || 1));
  let lastReason = "tool_not_verified";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if ((await x11ReadActiveToolsOnPage(page)).includes(toolId)) {
      logX11ToolOutcome("tool_activation", { tool: toolId, ok: true, alreadyActive: true, attempt });
      return { ok: true, changed: false, cursor, toolId, verified: true };
    }

    const plusPt = await queryScreenPoint(page, X11_PLUS_BUTTON_SELECTOR);
    if (!plusPt) {
      lastReason = "tools_button_not_found";
      logX11ToolOutcome("tool_activation", { tool: toolId, ok: false, reason: lastReason, attempt });
      continue;
    }
    await smoothMouseMove(display, cursor.x, cursor.y, plusPt.x, plusPt.y, { steps: 5, signal });
    cursor = { x: plusPt.x, y: plusPt.y };
    await sleep(100, signal);
    await xdo(display, ["click", "1"], signal);
    await sleep(450, signal);

    const overlaySel =
      '.cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container gem-menu-item, .cdk-overlay-container button';
    let itemPt = null;
    for (let i = 0; i < 6; i += 1) {
      itemPt = await queryScreenPointByRegex(page, overlaySel, spec.itemRe, {
        excludeRegexSource: spec.excludeRe,
      });
      if (itemPt) break;
      await sleep(120, signal);
    }
    if (!itemPt) {
      const morePt = await queryScreenPointByRegex(page, overlaySel, "(?:more\\s+tools|更多工具)");
      if (morePt) {
        await smoothMouseMove(display, cursor.x, cursor.y, morePt.x, morePt.y, { steps: 4, signal });
        cursor = { x: morePt.x, y: morePt.y };
        await sleep(90, signal);
        await xdo(display, ["click", "1"], signal);
        await sleep(360, signal);
        for (let i = 0; i < 5; i += 1) {
          itemPt = await queryScreenPointByRegex(page, overlaySel, spec.itemRe, {
            excludeRegexSource: spec.excludeRe,
          });
          if (itemPt) break;
          await sleep(120, signal);
        }
      }
    }
    if (!itemPt) {
      lastReason = "tool_item_not_found";
      await dismissOverlayIfOpen(page, display, signal);
      logX11ToolOutcome("tool_activation", { tool: toolId, ok: false, reason: lastReason, attempt });
      continue;
    }

    await smoothMouseMove(display, cursor.x, cursor.y, itemPt.x, itemPt.y, { steps: 5, signal });
    cursor = { x: itemPt.x, y: itemPt.y };
    await sleep(100, signal);
    await xdo(display, ["click", "1"], signal);

    // Verify the specific chip actually appeared before claiming success.
    let verified = false;
    for (let i = 0; i < 9; i += 1) {
      await sleep(220, signal);
      if ((await x11ReadActiveToolsOnPage(page)).includes(toolId)) {
        verified = true;
        break;
      }
    }
    await dismissOverlayIfOpen(page, display, signal);
    if (verified) {
      logX11ToolOutcome("tool_activation", { tool: toolId, ok: true, changed: true, attempt });
      return { ok: true, changed: true, cursor, toolId, verified: true };
    }
    lastReason = "tool_not_verified";
    logX11ToolOutcome("tool_activation", { tool: toolId, ok: false, reason: lastReason, attempt });
  }
  return { ok: false, changed: false, cursor, toolId, reason: lastReason };
}

/**
 * Deactivates one stale composer tool via its specific Deselect/Remove chip
 * (genuine X11 click) and verifies it is gone.
 */
export async function x11DisableToolOnPage(
  page,
  { display, toolId = "", cursor = { x: 240, y: 260 }, signal = null } = {}
) {
  const spec = X11_TOOL_SPECS[toolId];
  if (!display || !spec) return { ok: false, changed: false, cursor, toolId, reason: "unknown_tool" };
  if (!(await x11ReadActiveToolsOnPage(page)).includes(toolId)) {
    return { ok: true, changed: false, cursor, toolId };
  }
  const wordRe = spec.chipWords
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"))
    .join("|");
  const chipPt = await queryScreenPointByRegex(
    page,
    "input-companion-chip button, .input-companion-wrapper button, button",
    `(?:deselect|remove|取消选择|移除).*?(?:${wordRe})`
  );
  if (!chipPt) {
    logX11ToolOutcome("tool_deactivation", { tool: toolId, ok: false, reason: "deselect_chip_not_found" });
    return { ok: false, changed: false, cursor, toolId, reason: "deselect_chip_not_found" };
  }
  await smoothMouseMove(display, cursor.x, cursor.y, chipPt.x, chipPt.y, { steps: 5, signal });
  cursor = { x: chipPt.x, y: chipPt.y };
  await sleep(100, signal);
  await xdo(display, ["click", "1"], signal);
  let gone = false;
  for (let i = 0; i < 7; i += 1) {
    await sleep(200, signal);
    if (!(await x11ReadActiveToolsOnPage(page)).includes(toolId)) {
      gone = true;
      break;
    }
  }
  logX11ToolOutcome("tool_deactivation", { tool: toolId, ok: gone, reason: gone ? undefined : "still_active" });
  return { ok: gone, changed: gone, cursor, toolId, reason: gone ? undefined : "still_active" };
}

/** Back-compat wrapper: enable the Images tool with verification. */
export async function x11EnableImageToolOnPage(page, { display, cursor = { x: 240, y: 260 }, signal = null } = {}) {
  return x11EnableToolOnPage(page, { display, toolId: "image_gen", cursor, signal });
}

/**
 * Selects an image studio / companion option (Aspect ratio or Format) via genuine OS X11 pointer clicks.
 * Caller must already hold the X11 focus lock and have called page.bringToFront().
 */
export async function x11SelectImageOptionOnPage(
  page,
  { display, buttonRegex = "", optionText = "", cursor = { x: 240, y: 260 }, signal = null } = {}
) {
  const cleanOpt = String(optionText || "").trim();
  if (!display || !buttonRegex || !cleanOpt) return { ok: true, changed: false, cursor };
  const lowOpt = cleanOpt.toLowerCase();
  if (lowOpt === "aspect ratio" || lowOpt === "format" || lowOpt === "default" || lowOpt === "默认") {
    return { ok: true, changed: false, cursor };
  }

  let btnPt = null;
  for (let i = 0; i < 6; i += 1) {
    btnPt = await queryScreenPointByRegex(
      page,
      "input-companion-chip button, .input-companion-wrapper button, main button, button",
      buttonRegex,
      { excludeRegexSource: "deselect|remove|close|关闭" }
    );
    if (btnPt) break;
    await sleep(120, signal);
  }
  if (!btnPt) {
    return { ok: false, changed: false, cursor, reason: "option_button_not_found" };
  }

  // Option labels differ by upstream language (Image/图片/静态图片, GIF/动图).
  const optionAliases =
    lowOpt === "image"
      ? ["Image", "图片", "静态图片"]
      : lowOpt === "gif"
        ? ["GIF", "动图"]
        : [cleanOpt];
  // Already selected (e.g. chip shows "16:9" or "GIF")
  const normBtnText = btnPt.text.toLowerCase();
  if (optionAliases.some((a) => normBtnText === a.toLowerCase() || normBtnText.includes(a.toLowerCase()))) {
    return { ok: true, changed: false, cursor };
  }

  await smoothMouseMove(display, cursor.x, cursor.y, btnPt.x, btnPt.y, { steps: 5, signal });
  cursor = { x: btnPt.x, y: btnPt.y };
  await sleep(100, signal);
  await xdo(display, ["click", "1"], signal);
  await sleep(400, signal);

  const overlayMenuSel =
    '.cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container .mat-mdc-menu-item, .cdk-overlay-container gem-menu-item, .cdk-overlay-container [role="option"], .cdk-overlay-container button';
  let optPt = null;
  for (let i = 0; i < 6 && !optPt; i += 1) {
    for (const alias of optionAliases) {
      optPt = await queryScreenPoint(page, overlayMenuSel, { textFilter: alias });
      if (optPt) break;
    }
    if (!optPt) await sleep(100, signal);
  }

  let changed = false;
  if (optPt) {
    await smoothMouseMove(display, cursor.x, cursor.y, optPt.x, optPt.y, { steps: 5, signal });
    cursor = { x: optPt.x, y: optPt.y };
    await sleep(95, signal);
    await xdo(display, ["click", "1"], signal);
    changed = true;
    await sleep(350, signal);
  }

  await dismissOverlayIfOpen(page, display, signal);
  return optPt
    ? { ok: true, changed, cursor }
    : { ok: false, changed: false, cursor, reason: "option_item_not_found" };
}

const UNIFIED_TASK_CACHE_TTL_MS = 4 * 60 * 60 * 1000;

export const INSPECT_TASK_COMPANION_CHIP_FN = () => {
  const isVis = (el) => {
    if (!el) return false;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return Boolean(r && r.width >= 2 && r.height >= 2);
  };
  const root =
    document.querySelector("input-area-v2, .input-area-container, form") ||
    document.querySelector("rich-textarea")?.closest("div.input-area, div[class*='input']") ||
    document.body;
  const chips = Array.from(root.querySelectorAll("input-companion-chip, .input-companion-chip")).filter(isVis);
  const hasChip = chips.some((c) => {
    const txt = String(c.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    return /^(?:task|tasks|task\s+mode|agent|agent\s+mode|任务|任务模式|任務|任務模式|智能体|智能体模式)(?:\s|$)/i.test(
      txt
    );
  });
  const hasDeselect = Array.from(root.querySelectorAll("button")).filter(isVis).some((b) => {
    const aria = String(b.getAttribute("aria-label") || "").toLowerCase();
    return /(deselect|remove|取消选择|移除)/.test(aria) && /(task|agent|任务|任務|智能体)/.test(aria);
  });
  const ed = root.querySelector(
    'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], rich-textarea, textarea'
  );
  const ph = String(
    ed?.getAttribute?.("data-placeholder") ||
      ed?.getAttribute?.("placeholder") ||
      ed?.getAttribute?.("aria-label") ||
      ""
  );
  const hasTaskPlaceholder = /\b(?:task|agent|hand off)\b|任务|任務|交接/i.test(ph);
  return {
    hasChip: Boolean(hasChip || hasDeselect),
    hasTaskPlaceholder,
  };
};

export const FIND_OVERLAY_TASK_ITEM_FN = (opts) => {
  const doClick = Boolean(opts && opts.click);
  const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
  const isVis = (el) => {
    if (!el) return false;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return Boolean(r && r.width >= 2 && r.height >= 2);
  };
  const cleanLabel = (el) => {
    const clone = el.cloneNode(true);
    clone
      .querySelectorAll?.(
        "mat-icon, gem-icon, google-symbol, svg, i.material-icons, .material-icons, .google-symbols, .material-symbols-outlined, .material-symbols-rounded, .material-symbols-sharp, md-icon, g-icon, .mat-pseudo-checkbox"
      )
      .forEach((n) => n.remove());
    return String(clone.textContent || "").replace(/\s+/g, " ").trim();
  };
  const sel =
    opts && opts.selector
      ? String(opts.selector)
      : '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container gem-menu-item, .cdk-overlay-container button';
  const nodes = Array.from(document.querySelectorAll(sel)).filter(isVis);
  const INCLUDE_RE =
    /^(?:task|tasks|task\s+mode|agent|agent\s+mode|任务|任务模式|任務|任務模式|智能体|智能体模式)(?:\s*(?:new|beta|preview|labs|新|测试版|实验))?$/i;
  const EXCLUDE_RE = /scheduled|定时|排程/i;
  const items = [];
  let hit = null;
  for (const n of nodes) {
    const txt = cleanLabel(n);
    const aria = String(n.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
    const label = txt || aria;
    if (label && items.length < 30) items.push(label.slice(0, 60));
    if (hit) continue;
    const combined = `${txt} ${aria}`.trim();
    if (EXCLUDE_RE.test(combined)) continue;
    if ((txt && INCLUDE_RE.test(txt)) || (aria && INCLUDE_RE.test(aria))) {
      hit = n;
    }
  }
  if (!hit) return { found: false, clicked: false, point: null, items };
  if (doClick) {
    hit.click();
    return { found: true, clicked: true, point: null, text: cleanLabel(hit), items };
  }
  const r = hit.getBoundingClientRect();
  return {
    found: true,
    clicked: false,
    text: cleanLabel(hit),
    point: {
      x: Math.round((window.screenX || 0) + r.left + Math.min(r.width / 2, 80)),
      y: Math.round((window.screenY || 0) + chromeTop + r.top + r.height / 2),
    },
    items,
  };
};

export const FIND_SETTINGS_TASK_ITEM_FN = (opts) => {
  const doClick = Boolean(opts && opts.click);
  const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
  const isVis = (el) => {
    if (!el) return false;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return Boolean(r && r.width >= 2 && r.height >= 2);
  };
  const cleanLabel = (el) => {
    const clone = el.cloneNode(true);
    clone
      .querySelectorAll?.(
        "mat-icon, gem-icon, google-symbol, svg, i.material-icons, .material-icons, .google-symbols, .material-symbols-outlined, .material-symbols-rounded, .material-symbols-sharp, md-icon, g-icon"
      )
      .forEach((n) => n.remove());
    return String(clone.textContent || "").replace(/\s+/g, " ").trim();
  };
  const sel =
    '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container button, .cdk-overlay-container a, .cdk-overlay-container gem-menu-item, [role="menu"] [role="menuitem"], [role="menu"] button, [role="menu"] a';
  const nodes = Array.from(document.querySelectorAll(sel)).filter(isVis);
  const SETTINGS_RE = /^(?:task\s+settings|tasks|agent\s+settings|任务设置|任务|任務設定|智能体设置)$/i;
  const EXCLUDE_RE = /scheduled|定时|排程/i;
  const items = [];
  let hit = null;
  for (const n of nodes) {
    const txt = cleanLabel(n);
    const aria = String(n.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
    const label = txt || aria;
    if (label && items.length < 30) items.push(label.slice(0, 60));
    if (hit) continue;
    const combined = `${txt} ${aria}`.trim();
    if (EXCLUDE_RE.test(combined)) continue;
    if ((txt && SETTINGS_RE.test(txt)) || (aria && SETTINGS_RE.test(aria))) {
      hit = n;
    }
  }
  if (!hit) return { found: false, clicked: false, point: null, items };
  if (doClick) {
    hit.click();
    return { found: true, clicked: true, point: null, text: cleanLabel(hit), items };
  }
  const r = hit.getBoundingClientRect();
  return {
    found: true,
    clicked: false,
    text: cleanLabel(hit),
    point: {
      x: Math.round((window.screenX || 0) + r.left + Math.min(r.width / 2, 80)),
      y: Math.round((window.screenY || 0) + chromeTop + r.top + r.height / 2),
    },
    items,
  };
};

/**
 * Strictly read-only inspection of Gemini's `Settings -> Task settings` panel.
 * NEVER clicks or toggles any switch or checkbox (strict no auto-consent).
 */
export const INSPECT_TASK_SETTINGS_PANEL_FN = () => {
  const isVis = (el) => {
    if (!el) return false;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return Boolean(r && r.width >= 2 && r.height >= 2);
  };
  const SWITCH_RE = /use\s+task\s+mode|hand\s+off\s+work|task\s+mode|使用任务模式|任务模式|交接工作/i;
  const PANEL_RE = /task\s+settings|agent\s+settings|任务设置|任務設定|use\s+task\s+mode|hand\s+off\s+work/i;

  const dialogRoots = Array.from(
    document.querySelectorAll('[role="dialog"], mat-dialog-container, .cdk-overlay-pane')
  ).filter(isVis);
  const root = dialogRoots[dialogRoots.length - 1] || document.querySelector("main") || document.body;
  if (!root) return { found: false, enabled: null, matchedSwitch: false };

  const readChecked = (sw) => {
    if (!sw) return null;
    const aria = sw.getAttribute?.("aria-checked");
    if (aria === "true") return true;
    if (aria === "false") return false;
    const tag = String(sw.tagName || "").toLowerCase();
    if (tag === "input" && typeof sw.checked === "boolean") return sw.checked;
    const cls = String(sw.className || "").toLowerCase();
    if (/\b(?:mdc-switch--selected|mat-mdc-slide-toggle-checked|mat-checked)\b/.test(cls)) return true;
    if (/\b(?:mdc-switch--unselected)\b/.test(cls)) return false;
    const inner = sw.querySelector?.('[role="switch"], input[type="checkbox"], button[aria-checked]');
    if (inner && inner !== sw) return readChecked(inner);
    return null;
  };

  const contextTextFor = (sw) => {
    const pieces = [];
    const aria = String(sw.getAttribute?.("aria-label") || "").trim();
    if (aria) pieces.push(aria);
    const labelledBy = String(sw.getAttribute?.("aria-labelledby") || "").trim().split(/\s+/).filter(Boolean);
    for (const id of labelledBy) {
      const ref = document.getElementById(id);
      if (ref) pieces.push(String(ref.textContent || "").trim());
    }
    const own = String(sw.textContent || "").replace(/\s+/g, " ").trim();
    if (own) pieces.push(own);
    let cur = sw.parentElement;
    for (let depth = 0; depth < 4 && cur && cur !== document.body; depth += 1) {
      const t = String(cur.textContent || "").replace(/\s+/g, " ").trim();
      if (t.length <= 420) pieces.push(t);
      cur = cur.parentElement;
    }
    return pieces.join(" ");
  };

  const switches = Array.from(
    root.querySelectorAll('[role="switch"], mat-slide-toggle, input[type="checkbox"]')
  ).filter((el) => {
    // Skip nested <input> inside <mat-slide-toggle> so each toggle is evaluated once via its host/switch.
    const parentToggle = el.parentElement?.closest?.("mat-slide-toggle, [role='switch']");
    return !parentToggle || parentToggle === el;
  });

  for (const sw of switches) {
    const ctx = contextTextFor(sw);
    if (!SWITCH_RE.test(ctx)) continue;
    const state = readChecked(sw);
    if (typeof state === "boolean") {
      return { found: true, enabled: state, matchedSwitch: true };
    }
  }

  const rootText = String(root.textContent || "").replace(/\s+/g, " ").trim();
  if (PANEL_RE.test(rootText)) {
    const states = switches.map(readChecked).filter((v) => typeof v === "boolean");
    if (states.includes(false)) {
      return { found: true, enabled: false, matchedSwitch: true };
    }
    return { found: true, enabled: true, matchedSwitch: states.length > 0 };
  }

  return { found: false, enabled: null, matchedSwitch: false };
};

export const READ_MODEL_MENU_TEXT_FN = () => {
  const btn = document.querySelector('[data-test-id="bard-mode-menu-button"]');
  return String(btn?.innerText || btn?.textContent || "").replace(/\s+/g, " ").trim();
};

/**
 * Selects Gemini model (Auto / Helium / Neon / Carbon) via genuine OS X11 pointer clicks.
 * Caller must already hold the X11 focus lock and have called page.bringToFront().
 */
export async function x11SelectModelOnPage(
  page,
  { display, model = "", modelMeta = null, cursor = { x: 240, y: 260 }, signal = null, _xdo = xdo } = {}
) {
  const cleanModel = String(model || "").trim();
  if (!display || !cleanModel) return { ok: true, changed: false, cursor };

  const lowWanted = cleanModel.toLowerCase();
  const wantedModeId = String(modelMeta?.modeId || "").trim().toLowerCase();
  const wantedTitle = String(modelMeta?.title || "").trim().toLowerCase();
  const wantedSubtitle = String(modelMeta?.subtitle || "").trim().toLowerCase();
  const isAutoText = (txt) => /(?:^|\b)auto(?:\b|$)|自动|自動/i.test(String(txt || "").trim());
  const matchesWantedText = (txt) => {
    const t = String(txt || "").trim().toLowerCase();
    if (!t) return false;
    if (lowWanted === "auto") return isAutoText(t);
    if (t.includes(lowWanted)) return true;
    if (lowWanted === "helium" && t.includes("hydrogen")) return true;
    if (wantedTitle && t.includes(wantedTitle)) return true;
    return false;
  };

  let menuPt = await queryScreenPoint(page, '[data-test-id="bard-mode-menu-button"]', {
    checkHitTarget: true,
    preferCenter: true,
  });
  if (menuPt && !menuPt.hitMatches) {
    await dismissOverlayIfOpen(page, display, signal, _xdo);
    menuPt =
      (await queryScreenPoint(page, '[data-test-id="bard-mode-menu-button"]', {
        checkHitTarget: true,
        preferCenter: true,
      })) || menuPt;
  }
  if (!menuPt) return { ok: false, changed: false, cursor, reason: "model_menu_not_found" };

  if (matchesWantedText(menuPt.text) && (lowWanted === "auto" || !isAutoText(menuPt.text))) {
    return { ok: true, changed: false, cursor, currentModelText: menuPt.text };
  }

  const isMenuOpen = () =>
    page
      .evaluate(() => {
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return Boolean(r && r.width >= 2 && r.height >= 2);
        };
        return Array.from(
          document.querySelectorAll('[data-test-id="gem-mode-menu"], .cdk-overlay-pane [role="menu"]')
        ).some(isVis);
      })
      .catch(() => false);

  await smoothMouseMove(display, cursor.x, cursor.y, menuPt.x, menuPt.y, { steps: 6, signal, xdoFn: _xdo });
  cursor = { x: menuPt.x, y: menuPt.y };
  await sleep(110, signal);
  await _xdo(display, ["click", "1"], signal);

  let menuOpened = false;
  for (let w = 0; w < 5; w += 1) {
    await sleep(90, signal);
    if (await isMenuOpen()) {
      menuOpened = true;
      break;
    }
  }
  if (!menuOpened) {
    // First click on bare Xvfb can be consumed by window focus: retry once.
    await _xdo(display, ["click", "1"], signal);
    for (let w = 0; w < 5; w += 1) {
      await sleep(90, signal);
      if (await isMenuOpen()) {
        menuOpened = true;
        break;
      }
    }
  }

  const findModelItemPoint = () =>
    page
      .evaluate(
        ({ wanted, modeId, title, subtitle }) => {
          const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
          const isVis = (el) => {
            if (!el) return false;
            const st = window.getComputedStyle(el);
            if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
            const r = el.getBoundingClientRect();
            return Boolean(r && r.width >= 2 && r.height >= 2);
          };
          const nodes = Array.from(
            document.querySelectorAll(
              'gem-menu-item[data-mode-id], [role="menuitem"], [role="menuitemradio"], button.bard-mode-list-button'
            )
          ).filter(isVis);
          const aliases = wanted === "helium" ? ["helium", "hydrogen"] : [wanted];
          const hit =
            (modeId &&
              nodes.find((n) => String(n.getAttribute("data-mode-id") || "").trim().toLowerCase() === modeId)) ||
            nodes.find((n) => aliases.includes(String(n.getAttribute("data-mode-id") || "").trim().toLowerCase())) ||
            nodes.find((n) => aliases.includes(String(n.innerText || n.textContent || "").trim().toLowerCase())) ||
            nodes.find((n) => {
              const t = String(n.innerText || n.textContent || "").toLowerCase();
              return aliases.some((a) => t.includes(a));
            }) ||
            (title &&
              nodes.find((n) => String(n.innerText || n.textContent || "").toLowerCase().includes(title))) ||
            (subtitle &&
              nodes.find((n) => String(n.innerText || n.textContent || "").toLowerCase().includes(subtitle))) ||
            null;
          if (!hit) return null;
          const r = hit.getBoundingClientRect();
          return {
            x: Math.round((window.screenX || 0) + r.left + Math.min(r.width / 2, 80)),
            y: Math.round((window.screenY || 0) + chromeTop + r.top + r.height / 2),
            text: String(hit.innerText || hit.textContent || "").trim(),
          };
        },
        { wanted: lowWanted, modeId: wantedModeId, title: wantedTitle, subtitle: wantedSubtitle }
      )
      .catch(() => null);

  let itemPt = null;
  for (let i = 0; i < 6; i += 1) {
    itemPt = await findModelItemPoint();
    if (itemPt) break;
    await sleep(120, signal);
  }

  let changed = false;
  if (itemPt) {
    await smoothMouseMove(display, cursor.x, cursor.y, itemPt.x, itemPt.y, { steps: 5, signal, xdoFn: _xdo });
    cursor = { x: itemPt.x, y: itemPt.y };
    await sleep(110, signal);
    await _xdo(display, ["click", "1"], signal);
    changed = true;
    await sleep(600, signal);
  }

  // Close any lingering CDK overlay menu or backdrop via real X11 Escape
  await dismissOverlayIfOpen(page, display, signal, _xdo);

  let afterText = await page.evaluate(READ_MODEL_MENU_TEXT_FN).catch(() => "");
  const needsDomFallback =
    lowWanted !== "auto" && (isAutoText(afterText) || (!itemPt && !matchesWantedText(afterText)));

  if (needsDomFallback) {
    const domRes = await page
      .evaluate(
        async ({ wanted, modeId, title, subtitle }) => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const aliases = wanted === "helium" ? ["helium", "hydrogen"] : [wanted];
          const findItem = () => {
            const nodes = Array.from(
              document.querySelectorAll(
                'gem-menu-item[data-mode-id], [role="menuitem"], [role="menuitemradio"], button.bard-mode-list-button'
              )
            );
            return (
              (modeId &&
                nodes.find((n) => String(n.getAttribute("data-mode-id") || "").trim().toLowerCase() === modeId)) ||
              nodes.find((n) => aliases.includes(String(n.getAttribute("data-mode-id") || "").trim().toLowerCase())) ||
              nodes.find((n) => {
                const t = String(n.innerText || n.textContent || "").toLowerCase();
                return aliases.some((a) => t.includes(a));
              }) ||
              (title &&
                nodes.find((n) => String(n.innerText || n.textContent || "").toLowerCase().includes(title))) ||
              (subtitle &&
                nodes.find((n) => String(n.innerText || n.textContent || "").toLowerCase().includes(subtitle))) ||
              null
            );
          };
          let hit = findItem();
          if (!hit) {
            const trigger = document.querySelector('[data-test-id="bard-mode-menu-button"]');
            if (trigger) {
              trigger.click();
              for (let k = 0; k < 10 && !hit; k += 1) {
                await wait(50);
                hit = findItem();
              }
            }
          }
          if (!hit) return false;
          hit.click();
          await wait(120);
          return true;
        },
        { wanted: lowWanted, modeId: wantedModeId, title: wantedTitle, subtitle: wantedSubtitle }
      )
      .catch(() => false);
    if (domRes) {
      changed = true;
      await sleep(500, signal);
    }
    await dismissOverlayIfOpen(page, display, signal, _xdo);
    afterText = await page.evaluate(READ_MODEL_MENU_TEXT_FN).catch(() => "");
  }

  const switchedOk =
    lowWanted === "auto"
      ? Boolean(itemPt || changed || isAutoText(afterText))
      : !isAutoText(afterText) && (Boolean(itemPt || changed) || matchesWantedText(afterText));

  return switchedOk
    ? { ok: true, changed, cursor, currentModelText: afterText }
    : {
        ok: false,
        changed: false,
        cursor,
        currentModelText: afterText,
        reason: isAutoText(afterText) ? "model_stuck_on_auto" : "model_item_not_found",
      };
}

/**
 * Clicks an arbitrary page selector using real X11 mouse trajectory & click.
 */
export async function x11ClickElementOnPage(
  page,
  { display, selector, textFilter = "", index = 0, withLock = null, signal = null, verifyDelivery = false } = {}
) {
  if (!display || !selector) return false;
  const run = async () => {
    await page.bringToFront().catch(() => {});
    await sleep(220, signal);
    let pt = await queryScreenPoint(page, selector, {
      textFilter,
      index,
      scrollIntoView: true,
      checkHitTarget: true,
      preferCenter: true,
    });
    if (!pt) return false;
    if (!pt.inViewport || !pt.hitMatches) {
      await sleep(140, signal);
      pt = await queryScreenPoint(page, selector, {
        textFilter,
        index,
        scrollIntoView: true,
        checkHitTarget: true,
        preferCenter: true,
      });
      if (!pt || !pt.inViewport || !pt.hitMatches) return false;
    }

    // Brief layout-stability check so freshly-animating confirmation cards finish expanding before mouse travel
    await sleep(80, signal);
    const ptStable = await queryScreenPoint(page, selector, {
      textFilter,
      index,
      checkHitTarget: true,
      preferCenter: true,
    });
    if (!ptStable || !ptStable.inViewport || !ptStable.hitMatches) return false;
    if (Math.abs(ptStable.x - pt.x) > 2 || Math.abs(ptStable.y - pt.y) > 2) {
      await sleep(120, signal);
      const ptSettled = await queryScreenPoint(page, selector, {
        textFilter,
        index,
        scrollIntoView: true,
        checkHitTarget: true,
        preferCenter: true,
      });
      if (!ptSettled || !ptSettled.inViewport || !ptSettled.hitMatches) return false;
      pt = ptSettled;
    } else {
      pt = ptStable;
    }

    await xdo(display, ["mousemove", "--sync", "240", "260"], signal);
    await sleep(100, signal);
    await smoothMouseMove(display, 240, 260, pt.x, pt.y, { steps: 6, signal });
    await sleep(100, signal);

    // Re-verify coordinates immediately before clicking so mid-travel scroll/layout shifts never miss the target
    const ptFinal = await queryScreenPoint(page, selector, {
      textFilter,
      index,
      checkHitTarget: true,
      preferCenter: true,
    });
    if (!ptFinal || !ptFinal.inViewport || !ptFinal.hitMatches) return false;
    if (Math.abs(ptFinal.x - pt.x) > 2 || Math.abs(ptFinal.y - pt.y) > 2) {
      await xdo(display, ["mousemove", "--sync", String(ptFinal.x), String(ptFinal.y)], signal);
      await sleep(60, signal);
    }

    if (!verifyDelivery) {
      await xdo(display, ["click", "1"], signal);
      return true;
    }

    const probeKey = `__gem_x11_click_${crypto.randomBytes(4).toString("hex")}`;
    const armed = await page
      .evaluate(
        ({ sel, tf, idx, key }) => {
          const isVis = (el) => {
            if (!el) return false;
            const st = window.getComputedStyle(el);
            if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
            const r = el.getBoundingClientRect();
            return r && r.width >= 2 && r.height >= 2;
          };
          const nodes = Array.from(document.querySelectorAll(sel)).filter(isVis);
          let el = null;
          if (tf) {
            const low = tf.toLowerCase();
            el =
              nodes.find((n) => String(n.getAttribute("data-mode-id") || "").toLowerCase() === low) ||
              nodes.find((n) => String(n.innerText || n.textContent || "").trim().toLowerCase() === low) ||
              nodes.find((n) => String(n.textContent || "").toLowerCase().includes(low)) ||
              null;
          } else {
            el = nodes[idx] || nodes[0] || null;
          }
          if (!el) return false;
          const state = { fired: false, trusted: false, el };
          const onClick = (ev) => {
            state.fired = true;
            state.trusted = Boolean(ev && ev.isTrusted);
          };
          el.addEventListener("click", onClick, { capture: true, once: true });
          state.cleanup = () => {
            try {
              el.removeEventListener("click", onClick, true);
            } catch {}
          };
          window[key] = state;
          return true;
        },
        { sel: selector, tf: String(textFilter || ""), idx: Number(index) || 0, key: probeKey }
      )
      .catch(() => false);
    if (!armed) return false;

    try {
      await xdo(display, ["click", "1"], signal);
      await sleep(120, signal);
      const delivered = await page
        .evaluate((key) => {
          const state = window[key];
          try {
            state?.cleanup?.();
          } catch {}
          try {
            delete window[key];
          } catch {}
          if (!state) return false;
          if (state.fired) return true;
          const el = state.el;
          if (!el || !el.isConnected) return true;
          if (el.disabled || el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled")) {
            return true;
          }
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return true;
          const r = el.getBoundingClientRect();
          if (!r || r.width < 2 || r.height < 2) return true;
          return false;
        }, probeKey)
        .catch(() => false);
      return Boolean(delivered);
    } finally {
      await page
        .evaluate((key) => {
          const state = window[key];
          if (state) {
            try {
              state.cleanup?.();
            } catch {}
            try {
              delete window[key];
            } catch {}
          }
        }, probeKey)
        .catch(() => {});
    }
  };
  return typeof withLock === "function" ? await withLock(run, { signal }) : await run();
}

/**
 * 4-stage authentic Task activation waterfall on `/app` via genuine OS X11
 * pointer clicks (`isTrusted === true`) under the caller's X11 lock:
 *   Stage 1 — Inline composer / zero-state / visible sidenav top entry
 *   Stage 2 — Collapsed sidenav drawer top Agent/Task entry
 *   Stage 3 — `+` ("Upload & tools") menu / `gem-mode-menu` Task/Agent item
 *   Stage 4 — Read-only `Settings -> Task settings` verification for Google's
 *             unified Chat+Task cohort (strict no auto-consent; never clicks
 *             switches; zero fake Task).
 */
export async function x11EnsureChatModeOnPage(
  page,
  {
    display,
    mode = "task",
    cursor = { x: 240, y: 260 },
    signal = null,
    waitMs = 5000,
    runtime = null,
    onTaskEvidence = null,
    _xdo = xdo,
  } = {}
) {
  const target = String(mode || "").trim().toLowerCase() === "task" ? "task" : "chat";
  let cur = { x: Number(cursor?.x) || 240, y: Number(cursor?.y) || 260 };

  const inspectToggle = async () =>
    page
      .evaluate(inspectComposerModeInPage, { targetMode: target, wantPoint: true })
      .catch(() => ({
        found: false,
        active: false,
        disabled: false,
        point: null,
        chatFound: false,
        upgradeFound: false,
        isAgentPath: false,
        isHydratedZeroState: false,
        currentModelText: "",
        composerControls: [],
      }));

  // Stage 1: Inline Composer / Zero-State / Visible Sidenav Top Entry
  let state = await inspectToggle();
  if (!state.found && !state.disabled && !state.chatFound && !state.upgradeFound && waitMs > 0) {
    const deadline = Date.now() + waitMs;
    while (!state.found && !state.disabled && !state.chatFound && !state.upgradeFound && Date.now() < deadline) {
      await sleep(200, signal);
      state = await inspectToggle();
    }
  }
  if (state.active) {
    return {
      ok: true,
      found: true,
      active: true,
      activationKind: state.isAgentPath ? "agent_route" : "toggle",
      cursor: cur,
      state,
    };
  }
  const chatOnly = Boolean(state.chatFound && !state.found) || Boolean(state.upgradeFound && !state.found);
  if (state.disabled || chatOnly) {
    // Affirmative Chat-only or disabled Task pill: fail fast, never run fallback stages.
    return { ok: false, found: Boolean(state.found), active: false, cursor: cur, state };
  }

  if (state.found && !state.disabled && state.point && display) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        state = await inspectToggle();
        if (state.active) {
          return {
            ok: true,
            found: true,
            active: true,
            activationKind: state.isAgentPath ? "agent_route" : "toggle",
            cursor: cur,
            state,
          };
        }
        if (!state.point || state.disabled) break;
      }
      await smoothMouseMove(display, cur.x, cur.y, state.point.x, state.point.y, { steps: 6, signal, xdoFn: _xdo });
      cur = { x: state.point.x, y: state.point.y };
      await sleep(90, signal);
      await _xdo(display, ["click", "1"], signal);
      for (let i = 0; i < 12; i += 1) {
        await sleep(150, signal);
        state = await inspectToggle();
        if (state.active) {
          return {
            ok: true,
            found: true,
            active: true,
            activationKind: state.isAgentPath ? "agent_route" : "toggle",
            cursor: cur,
            state,
          };
        }
      }
    }
    return { ok: false, found: Boolean(state.found), active: Boolean(state.active), cursor: cur, state };
  }

  // Non-task mode or missing display cannot run X11 fallback stages.
  if (target !== "task" || !display) {
    return { ok: false, found: Boolean(state.found), active: false, cursor: cur, state };
  }

  const sidenavControls = [];
  let plusMenuItems = [];
  let settingsMenuItems = [];

  // Stage 2: Collapsed Sidenav Drawer Top Agent / Task Entry
  try {
    const sidenavCollapsed = await page
      .evaluate(() => {
        const nav = document.querySelector("bard-sidenav, side-navigation-v2, mat-sidenav");
        if (!nav) return true;
        const st = window.getComputedStyle(nav);
        const r = nav.getBoundingClientRect();
        return st.display === "none" || st.visibility === "hidden" || r.width < 120 || r.height < 40;
      })
      .catch(() => false);

    if (sidenavCollapsed) {
      const menuBtnPt = await queryScreenPoint(
        page,
        '[data-test-id="side-nav-menu-button"], button[aria-label*="Main menu" i], button[aria-label*="主菜单"]'
      );
      if (menuBtnPt) {
        await smoothMouseMove(display, cur.x, cur.y, menuBtnPt.x, menuBtnPt.y, { steps: 5, signal, xdoFn: _xdo });
        cur = { x: menuBtnPt.x, y: menuBtnPt.y };
        await sleep(90, signal);
        await _xdo(display, ["click", "1"], signal);
        await sleep(350, signal);

        const s2 = await inspectToggle();
        if (Array.isArray(s2?.composerControls)) {
          sidenavControls.push(...s2.composerControls.slice(0, 15));
        }
        if (s2.active) {
          return {
            ok: true,
            found: true,
            active: true,
            activationKind: s2.isAgentPath ? "agent_route" : "toggle",
            cursor: cur,
            state: s2,
          };
        }
        if (s2.found && !s2.disabled && s2.point) {
          await smoothMouseMove(display, cur.x, cur.y, s2.point.x, s2.point.y, { steps: 5, signal, xdoFn: _xdo });
          cur = { x: s2.point.x, y: s2.point.y };
          await sleep(90, signal);
          await _xdo(display, ["click", "1"], signal);
          for (let i = 0; i < 12; i += 1) {
            await sleep(150, signal);
            const s2After = await inspectToggle();
            if (s2After.active) {
              return {
                ok: true,
                found: true,
                active: true,
                activationKind: s2After.isAgentPath ? "agent_route" : "toggle",
                cursor: cur,
                state: s2After,
              };
            }
          }
        }
        // Close drawer if Agent/Task entry wasn't found or didn't activate
        await _xdo(display, ["key", "Escape"], signal).catch(() => {});
        await sleep(150, signal);
      }
    }
  } catch {}

  // Stage 3: `+` ("Upload & tools") Menu / `gem-mode-menu` Task/Agent Tool Item
  try {
    const plusPt = await queryScreenPoint(page, X11_PLUS_BUTTON_SELECTOR);
    if (plusPt) {
      await smoothMouseMove(display, cur.x, cur.y, plusPt.x, plusPt.y, { steps: 5, signal, xdoFn: _xdo });
      cur = { x: plusPt.x, y: plusPt.y };
      await sleep(90, signal);
      await _xdo(display, ["click", "1"], signal);
      await sleep(400, signal);

      const scan = await page.evaluate(FIND_OVERLAY_TASK_ITEM_FN, { click: false }).catch(() => ({
        found: false,
        point: null,
        items: [],
      }));
      if (Array.isArray(scan?.items)) plusMenuItems = scan.items;

      if (scan?.found && scan.point) {
        await smoothMouseMove(display, cur.x, cur.y, scan.point.x, scan.point.y, { steps: 5, signal, xdoFn: _xdo });
        cur = { x: scan.point.x, y: scan.point.y };
        await sleep(90, signal);
        await _xdo(display, ["click", "1"], signal);
        await sleep(200, signal);
        await dismissOverlayIfOpen(page, display, signal, _xdo);

        for (let i = 0; i < 9; i += 1) {
          await sleep(200, signal);
          const chipState = await page.evaluate(INSPECT_TASK_COMPANION_CHIP_FN).catch(() => ({
            hasChip: false,
            hasTaskPlaceholder: false,
          }));
          const togAfter = await inspectToggle();
          if (togAfter.active || chipState.hasChip || chipState.hasTaskPlaceholder) {
            return {
              ok: true,
              found: true,
              active: true,
              activationKind: togAfter.active ? (togAfter.isAgentPath ? "agent_route" : "toggle") : "tool_chip",
              cursor: cur,
              state: togAfter,
            };
          }
        }
      } else {
        await _xdo(display, ["key", "Escape"], signal).catch(() => {});
        await sleep(150, signal);
      }
    }

    // Stage 3b: check `gem-mode-menu` (model menu) for a Task/Agent entry if `+` menu had none
    const modeMenuPt = await queryScreenPoint(page, '[data-test-id="bard-mode-menu-button"]');
    if (modeMenuPt) {
      await smoothMouseMove(display, cur.x, cur.y, modeMenuPt.x, modeMenuPt.y, { steps: 5, signal, xdoFn: _xdo });
      cur = { x: modeMenuPt.x, y: modeMenuPt.y };
      await sleep(90, signal);
      await _xdo(display, ["click", "1"], signal);
      await sleep(350, signal);

      const modeScan = await page
        .evaluate(FIND_OVERLAY_TASK_ITEM_FN, {
          click: false,
          selector:
            '[data-test-id="gem-mode-menu"] [role="menuitem"], [data-test-id="gem-mode-menu"] [role="menuitemradio"], [data-test-id="gem-mode-menu"] gem-menu-item, .cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container gem-menu-item',
        })
        .catch(() => ({ found: false, point: null, items: [] }));
      if (modeScan?.found && modeScan.point) {
        await smoothMouseMove(display, cur.x, cur.y, modeScan.point.x, modeScan.point.y, {
          steps: 5,
          signal,
          xdoFn: _xdo,
        });
        cur = { x: modeScan.point.x, y: modeScan.point.y };
        await sleep(90, signal);
        await _xdo(display, ["click", "1"], signal);
        await sleep(200, signal);
        await dismissOverlayIfOpen(page, display, signal, _xdo);

        for (let i = 0; i < 9; i += 1) {
          await sleep(200, signal);
          const chipState = await page.evaluate(INSPECT_TASK_COMPANION_CHIP_FN).catch(() => ({
            hasChip: false,
            hasTaskPlaceholder: false,
          }));
          const togAfter = await inspectToggle();
          if (togAfter.active || chipState.hasChip || chipState.hasTaskPlaceholder) {
            return {
              ok: true,
              found: true,
              active: true,
              activationKind: togAfter.active ? (togAfter.isAgentPath ? "agent_route" : "toggle") : "tool_chip",
              cursor: cur,
              state: togAfter,
            };
          }
        }
      } else {
        await _xdo(display, ["key", "Escape"], signal).catch(() => {});
        await sleep(150, signal);
        await dismissOverlayIfOpen(page, display, signal, _xdo);
      }
    }
  } catch {}

  // Stage 4: Read-Only `Settings -> Task settings` Verification for Google's Unified Chat+Task Cohort
  try {
    const modelText = await page.evaluate(READ_MODEL_MENU_TEXT_FN).catch(() => state.currentModelText || "");
    const modelStillAuto = /(?:^|\b)auto(?:\b|$)|自动|自動/i.test(String(modelText || "").trim());
    if (!modelStillAuto) {
      const cached = runtime?.cachedGoogleProfile?.unifiedTaskMode;
      const now = Date.now();
      if (
        cached &&
        cached.verified === true &&
        now - (Number(cached.checkedAt) || 0) < UNIFIED_TASK_CACHE_TTL_MS
      ) {
        if (cached.enabled === true) {
          try {
            onTaskEvidence?.({ available: true });
          } catch {}
          return {
            ok: true,
            found: true,
            active: true,
            activationKind: "unified_verified",
            cursor: cur,
            state,
          };
        }
        return {
          ok: false,
          found: false,
          active: false,
          reason: "task_settings_off",
          showRetry: false,
          cursor: cur,
          state,
        };
      }

      const settingsPt = await queryScreenPoint(
        page,
        '[data-test-id="settings-and-help-button"], button[aria-label*="Settings" i], button[aria-label*="设置"], button[aria-label*="設定"]'
      );
      if (settingsPt) {
        await smoothMouseMove(display, cur.x, cur.y, settingsPt.x, settingsPt.y, { steps: 5, signal, xdoFn: _xdo });
        cur = { x: settingsPt.x, y: settingsPt.y };
        await sleep(90, signal);
        await _xdo(display, ["click", "1"], signal);
        await sleep(400, signal);

        const settingsScan = await page.evaluate(FIND_SETTINGS_TASK_ITEM_FN, { click: false }).catch(() => ({
          found: false,
          point: null,
          items: [],
        }));
        if (Array.isArray(settingsScan?.items)) settingsMenuItems = settingsScan.items;

        if (settingsScan?.found && settingsScan.point) {
          await smoothMouseMove(display, cur.x, cur.y, settingsScan.point.x, settingsScan.point.y, {
            steps: 5,
            signal,
            xdoFn: _xdo,
          });
          cur = { x: settingsScan.point.x, y: settingsScan.point.y };
          await sleep(90, signal);
          await _xdo(display, ["click", "1"], signal);
          await sleep(450, signal);

          // Strictly read-only inspection (NEVER click/toggle any switch).
          const panelRes = await page.evaluate(INSPECT_TASK_SETTINGS_PANEL_FN).catch(() => ({
            found: false,
            enabled: null,
          }));
          await _xdo(display, ["key", "Escape"], signal).catch(() => {});
          await sleep(120, signal);
          await dismissOverlayIfOpen(page, display, signal, _xdo);

          if (panelRes?.found && panelRes.enabled === true) {
            if (runtime && typeof runtime === "object") {
              if (!runtime.cachedGoogleProfile || typeof runtime.cachedGoogleProfile !== "object") {
                runtime.cachedGoogleProfile = {};
              }
              runtime.cachedGoogleProfile.unifiedTaskMode = {
                verified: true,
                enabled: true,
                checkedAt: Date.now(),
              };
            }
            try {
              onTaskEvidence?.({ available: true });
            } catch {}
            return {
              ok: true,
              found: true,
              active: true,
              activationKind: "unified_verified",
              cursor: cur,
              state,
            };
          }
          if (panelRes?.found && panelRes.enabled === false) {
            if (runtime && typeof runtime === "object") {
              if (!runtime.cachedGoogleProfile || typeof runtime.cachedGoogleProfile !== "object") {
                runtime.cachedGoogleProfile = {};
              }
              runtime.cachedGoogleProfile.unifiedTaskMode = {
                verified: true,
                enabled: false,
                checkedAt: Date.now(),
              };
            }
            return {
              ok: false,
              found: false,
              active: false,
              reason: "task_settings_off",
              showRetry: false,
              cursor: cur,
              state,
            };
          }
        } else {
          await _xdo(display, ["key", "Escape"], signal).catch(() => {});
          await sleep(120, signal);
          await dismissOverlayIfOpen(page, display, signal, _xdo);
        }
      }
    }
  } catch {}

  if (runtime && typeof runtime === "object") {
    runtime.lastTaskToggleDiag = {
      url: String(page.url?.() || ""),
      currentModelText: String(state?.currentModelText || ""),
      composerControls: Array.isArray(state?.composerControls) ? state.composerControls : [],
      sidenavControls,
      plusMenuItems,
      settingsMenuItems,
      at: Date.now(),
    };
  }
  return { ok: false, found: Boolean(state.found), active: false, cursor: cur, state };
}

/**
 * Submits a Gemini prompt on a live desktop Chrome tab using genuine OS X11 pointer/clipboard/Return events,
 * bypassing Google BotGuard CDP synthetic-input checks on 4 Neon while keeping full multi-tab concurrency.
 *
 * `tools` interface: pass an array (possibly empty) in chat mode to reconcile
 * composer tools before typing — stale tools are deactivated, each requested
 * tool is enabled and verified, and a tool that cannot be verified throws an
 * error with `code === "TOOL_ACTIVATION_FAILED"` BEFORE the prompt is typed
 * (callers may then fall back to DOM activation and resubmit with
 * `tools: undefined` to skip reconciliation). `enableImageTool: true` is the
 * legacy shorthand for `tools: ["image_gen"]`.
 */
export async function x11SubmitPromptOnPage(
  page,
  {
    display,
    promptText = "",
    mode = "chat",
    model = "",
    modelMeta = null,
    runtime = null,
    enableImageTool = false,
    tools = undefined,
    imageAspectRatio = "",
    imageFormat = "",
    withLock = null,
    signal = null,
    onBeforePressEnter = null,
    onTaskEvidence = null,
    attachmentCount = 0,
    expectTaskToggle = false,
    _xdo = xdo,
    _selectModel = x11SelectModelOnPage,
    _ensureMode = x11EnsureChatModeOnPage,
    _writeClipboard = writeX11Clipboard,
  } = {}
) {
  const textStr = String(promptText ?? "");
  if (!display) {
    throw new Error("X11 display is required for native input");
  }

  const run = async () => {
    await page.bringToFront().catch(() => {});
    await sleep(260, signal);

    let cursor = { x: 240, y: 260 };
    await _xdo(display, ["mousemove", "--sync", String(cursor.x), String(cursor.y)], signal);
    await sleep(120, signal);

    // Dismiss any stray CDK overlay before interacting
    await dismissOverlayIfOpen(page, display, signal, _xdo);

    const warnings = [];
    const cleanModel = String(model || "").trim();
    let taskActivationKind = "";

    // 0. In Task mode on a new conversation:
    //    First ensure clean zero-state /app (at most one quick navigation if
    //    not), then switch away from Auto to effectivePageModel via genuine
    //    X11 click BEFORE touching Task, then run the 4-stage authentic Task
    //    activation waterfall. Fail fast BEFORE pasting any prompt text if
    //    Task cannot be verified.
    if (mode === "task" && expectTaskToggle) {
      const pageInfo = await page
        .evaluate(() => ({
          pathname: String(window.location?.pathname || ""),
          href: String(window.location?.href || ""),
          hasTurns: Boolean(
            document.querySelector("user-query, model-response, [data-role='user'], [data-role='model']")
          ),
        }))
        .catch(() => ({ pathname: "", href: "", hasTurns: false }));
      const onCleanApp =
        /^\/(?:u\/\d+\/)?(?:app|agent)\/?$/i.test(pageInfo.pathname) && !pageInfo.hasTurns;
      if (!onCleanApp && typeof page.goto === "function" && /gemini\.google\.com/i.test(pageInfo.href)) {
        try {
          const origin = new URL(pageInfo.href).origin;
          await page.goto(`${origin}/app`, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
          await sleep(600, signal);
          await dismissOverlayIfOpen(page, display, signal, _xdo);
        } catch {}
      }

      if (cleanModel) {
        const selRes = await _selectModel(page, {
          display,
          model: cleanModel,
          modelMeta,
          cursor,
          signal,
          _xdo,
        });
        if (selRes?.cursor) cursor = selRes.cursor;
        if (!selRes?.ok) {
          warnings.push(`task_model_select_failed:${selRes?.reason || "unknown"}`);
          console.warn("[x11-tools] task model selection failed before toggle", {
            model: cleanModel,
            reason: selRes?.reason || "unknown",
          });
        }
      }

      const modeRes = await _ensureMode(page, {
        display,
        mode: "task",
        cursor,
        signal,
        waitMs: 5000,
        runtime,
        onTaskEvidence,
        _xdo,
      });
      if (modeRes?.cursor) cursor = modeRes.cursor;
      if (modeRes?.active) {
        taskActivationKind = String(modeRes.activationKind || "toggle");
        try { onTaskEvidence?.({ available: true }); } catch {}
      } else {
        const st = modeRes?.state || {};
        const taskSettingsOff = modeRes?.reason === "task_settings_off";
        const chatOnly = Boolean(st.chatFound && !st.found) || Boolean(st.upgradeFound && !st.found);
        const zeroStateUnavailable =
          !taskSettingsOff && Boolean(st.isHydratedZeroState) && !st.found && !st.disabled && !chatOnly;
        if (chatOnly) {
          try {
            onTaskEvidence?.({
              available: false,
              conclusive: true,
            });
          } catch {}
        } else if (zeroStateUnavailable) {
          try {
            console.info("[task] zero_state_controls", {
              currentModelText: String(st.currentModelText || ""),
              controls: Array.isArray(st.composerControls) ? st.composerControls.slice(0, 25) : [],
            });
          } catch {}
        }
        const reason = taskSettingsOff
          ? "task_settings_off"
          : st.disabled
            ? "task_toggle_disabled"
            : chatOnly
              ? "task_toggle_chat_only"
              : zeroStateUnavailable
                ? "zero_state_no_mode_toggle"
                : st.found
                  ? "task_toggle_clicked_not_active"
                  : "task_toggle_missing";
        const message = taskSettingsOff
          ? "Task mode is turned off in this Google account's Gemini Task settings upstream, so nothing was sent."
          : st.disabled
            ? "Task is greyed out upstream for this model or account, so the message was not sent. Please switch to Chat or try another model."
            : chatOnly
              ? "Task mode is not available on this account upstream, so the message was not sent as a chat. Please switch to Chat."
              : zeroStateUnavailable
                ? "Couldn't find Gemini's Chat/Task switch on the page yet, so nothing was sent. Please retry."
                : st.found
                  ? "Gemini's Task switch was clicked but did not stay active, so the message was not sent. Please retry."
                  : "Couldn't switch Gemini to Task, so nothing was sent. Please retry.";
        try {
          console.info("[task] x11_toggle_unverified_before_paste", {
            reason,
            found: Boolean(st.found),
            disabled: Boolean(st.disabled),
            chatFound: Boolean(st.chatFound),
            isHydratedZeroState: Boolean(st.isHydratedZeroState),
            currentModelText: st.currentModelText || "",
            url: String(page.url?.() || "").slice(0, 120),
          });
        } catch {}
        const err = new Error(message);
        err.code = "TASK_TOGGLE_UNVERIFIED";
        err.status = 502;
        err.toolId = "task";
        err.reason = reason;
        err.showRetry = !(taskSettingsOff || st.disabled || chatOnly);
        err.taskToggle = st;
        throw err;
      }
    }

    // 1. Select requested model via genuine X11 pointer clicks (in Chat & Images modes).
    // Model already tier-coerced by the slot layer; Carbon reaches here
    // only on Ultra slots, where the upstream menu offers it.
    // In Task mode, model selection already ran in step 0 BEFORE Task toggle;
    // never open the model menu AFTER Task is toggled (it flips back to Chat).
    if (mode !== "task" && cleanModel) {
      const selRes = await _selectModel(page, {
        display,
        model: cleanModel,
        modelMeta,
        cursor,
        signal,
        _xdo,
      });
      if (selRes?.cursor) cursor = selRes.cursor;
      if (!selRes?.ok) {
        warnings.push(`model_select_failed:${selRes?.reason || "unknown"}`);
        console.warn("[x11-tools] model selection failed; continuing with upstream model", {
          reason: selRes?.reason || "unknown",
        });
      }
    }

    // 1.5 Reconcile composer tools: deactivate stale tools, enable + verify
    // each requested tool. A requested tool that cannot be verified aborts
    // BEFORE typing so the prompt is never sent as plain chat.
    const requestedTools = Array.isArray(tools)
      ? [...new Set(tools.filter((t) => X11_TOOL_SPECS[t]))]
      : enableImageTool
        ? ["image_gen"]
        : null;
    if (mode === "chat" && requestedTools) {
      const activeBefore = await x11ReadActiveToolsOnPage(page);
      for (const staleId of activeBefore.filter((t) => !requestedTools.includes(t))) {
        const disRes = await x11DisableToolOnPage(page, { display, toolId: staleId, cursor, signal });
        if (disRes?.cursor) cursor = disRes.cursor;
        if (!disRes?.ok) throw toolActivationError(staleId, `stale_tool_not_removed:${disRes?.reason || "unknown"}`);
      }
      for (const toolId of requestedTools) {
        const toolRes = await x11EnableToolOnPage(page, { display, toolId, cursor, signal, attempts: 2 });
        if (toolRes?.cursor) cursor = toolRes.cursor;
        if (!toolRes?.ok) throw toolActivationError(toolId, toolRes?.reason || "tool_not_verified");
      }
      // Mutual exclusion: upstream may drop an earlier tool when a later one
      // is enabled. Re-verify the full set; retry the dropped ones once.
      let activeAfter = await x11ReadActiveToolsOnPage(page);
      let missing = requestedTools.filter((t) => !activeAfter.includes(t));
      if (missing.length > 0) {
        for (const toolId of missing) {
          const toolRes = await x11EnableToolOnPage(page, { display, toolId, cursor, signal, attempts: 1 });
          if (toolRes?.cursor) cursor = toolRes.cursor;
        }
        activeAfter = await x11ReadActiveToolsOnPage(page);
        missing = requestedTools.filter((t) => !activeAfter.includes(t));
        if (missing.length > 0) {
          throw toolActivationError(missing[0], `mutual_exclusion:${missing.join(",")}`);
        }
      }
      if (requestedTools.length > 0) {
        logX11ToolOutcome("tools_ready", { tools: requestedTools, active: activeAfter });
      }
    }

    // 1.6 Apply Aspect ratio & Format dropdown options via genuine X11 clicks (Images studio or Chat + Images)
    if (mode !== "task" && imageAspectRatio) {
      const ratioRes = await x11SelectImageOptionOnPage(page, {
        display,
        buttonRegex: "aspect\\s+ratio|画幅比例|画幅|^(?:1:1|9:16|3:4|4:3|16:9)$",
        optionText: imageAspectRatio,
        cursor,
        signal,
      });
      if (ratioRes?.cursor) cursor = ratioRes.cursor;
      if (!ratioRes?.ok) {
        warnings.push(`aspect_ratio_failed:${ratioRes?.reason || "unknown"}`);
        console.warn("[x11-tools] aspect ratio selection failed; continuing with upstream default", {
          reason: ratioRes?.reason || "unknown",
        });
      }
    }
    if (mode !== "task" && imageFormat) {
      const fmtRes = await x11SelectImageOptionOnPage(page, {
        display,
        buttonRegex: "^format$|^image$|^gif$|输出格式|^格式$|静态图片|^图片$|^动图$",
        optionText: imageFormat,
        cursor,
        signal,
      });
      if (fmtRes?.cursor) cursor = fmtRes.cursor;
      if (!fmtRes?.ok) {
        warnings.push(`image_format_failed:${fmtRes?.reason || "unknown"}`);
        console.warn("[x11-tools] image format selection failed; continuing with upstream default", {
          reason: fmtRes?.reason || "unknown",
        });
      }
    }

    // 2. Locate and click composer editor via genuine X11 pointer click
    const editorSel = COMPOSER_EDITOR_SELECTOR;
    const edPt = await queryScreenPoint(page, editorSel);
    if (!edPt) {
      throw new Error("Could not find the upstream chat input box");
    }

    await smoothMouseMove(display, cursor.x, cursor.y, edPt.x, edPt.y, { steps: 6, signal, xdoFn: _xdo });
    cursor = { x: edPt.x, y: edPt.y };
    await sleep(110, signal);
    await _xdo(display, ["click", "1"], signal);
    await sleep(220, signal);

    // 3. Populate prompt text via X11 clipboard + Ctrl+V, then READ BACK
    // the composer and require it to contain the prompt. The old check
    // ("editor non-empty") passed on the attachment chip's file name
    // alone when the paste missed, sending the file without the prompt.
    // Clearing is DOM text-only (chips preserved) — Ctrl+A+Backspace can
    // delete a chip and drop focus so the paste goes nowhere.
    const readComposerText = () =>
      page.evaluate(READ_COMPOSER_TEXT_FN, editorSel).catch(() => "");
    if (textStr.trim().length > 0) {
      let verified = false;
      for (let attempt = 1; attempt <= 3 && !verified; attempt += 1) {
        if (attempt > 1) {
          await _xdo(display, ["click", "1"], signal);
          await sleep(180, signal);
        }
        await page.evaluate(CLEAR_COMPOSER_TEXT_FN, editorSel).catch(() => false);
        await page.evaluate(FOCUS_COMPOSER_END_FN, editorSel).catch(() => false);
        await sleep(60, signal);
        if (attempt < 3) {
          try {
            await _writeClipboard(display, textStr);
            await sleep(110, signal);
            await _xdo(display, ["key", "ctrl+v"], signal);
            await sleep(280, signal);
          } catch (clipErr) {
            logAttach("clipboard_write_failed", {
              attempt,
              message: String(clipErr?.message || clipErr),
            });
          }
        } else {
          // Last resort: in-page insertText (preserves chips/Quill state).
          await page
            .evaluate(INSERT_COMPOSER_TEXT_FN, { sel: editorSel, text: textStr })
            .catch(() => "");
          await sleep(150, signal);
        }
        const landed = await readComposerText();
        verified = promptPresentInEditor(landed, textStr);
        if (!verified) {
          logAttach("prompt_paste_retry", {
            attempt,
            promptChars: textStr.length,
            editorChars: String(landed || "").length,
            attachments: Number(attachmentCount) || 0,
          });
        }
      }
      if (!verified) {
        const landed = await readComposerText();
        logAttach("prompt_missing_before_send", {
          promptChars: textStr.length,
          editorChars: String(landed || "").length,
          attachments: Number(attachmentCount) || 0,
        });
        const err = new Error(
          "The prompt text did not reach the Gemini composer, so the message was not sent without it. Please retry."
        );
        err.code = "PROMPT_NOT_IN_COMPOSER";
        throw err;
      }
      logAttach("prompt_verified", {
        promptChars: textStr.length,
        attachments: Number(attachmentCount) || 0,
      });
    }

    // Final Task gate: on a new conversation the upstream Task activation
    // must still be active immediately before Enter. Accept verified unified
    // Task mode (model still non-Auto), active Task/Agent companion chip,
    // `/agent` pathname, or active Chat|Task toggle; abort if lost instead of
    // silently sending a normal chat.
    if (mode === "task" && expectTaskToggle) {
      let preEnterOk = false;
      if (taskActivationKind === "unified_verified") {
        const curModelTxt = await page.evaluate(READ_MODEL_MENU_TEXT_FN).catch(() => "");
        preEnterOk = !/(?:^|\b)auto(?:\b|$)|自动|自動/i.test(String(curModelTxt || "").trim());
      } else if (taskActivationKind === "tool_chip") {
        const chipSt = await page.evaluate(INSPECT_TASK_COMPANION_CHIP_FN).catch(() => ({
          hasChip: false,
          hasTaskPlaceholder: false,
        }));
        preEnterOk = Boolean(chipSt.hasChip || chipSt.hasTaskPlaceholder);
      }
      if (!preEnterOk) {
        const curPath = await page.evaluate(() => String(window.location?.pathname || "")).catch(() => "");
        if (/^(?:\/u\/\d+)?\/agent(?:\/|$)/i.test(curPath)) {
          preEnterOk = true;
        }
      }
      if (!preEnterOk) {
        const preEnterMode = await _ensureMode(page, {
          display,
          mode: "task",
          cursor,
          signal,
          waitMs: 1200,
          runtime,
          onTaskEvidence,
          _xdo,
        });
        if (preEnterMode?.cursor) cursor = preEnterMode.cursor;
        preEnterOk = Boolean(preEnterMode?.active);
      }
      if (!preEnterOk) {
        const err = new Error("Task mode was not active upstream before sending, so the message was not sent as a chat. Please retry.");
        err.code = "TASK_TOGGLE_UNVERIFIED";
        err.toolId = "task";
        err.reason = "task_toggle_not_active_before_enter";
        throw err;
      }
      try { console.info("[task] toggle_verified_before_enter", { activationKind: taskActivationKind || "toggle" }); } catch {}
    }

    if (typeof onBeforePressEnter === "function") {
      await onBeforePressEnter();
    }

    const prePath = String(page.url?.() || "");
    const preModelCount = await page
      .evaluate(() => document.querySelectorAll("model-response, [data-role='model']").length)
      .catch(() => 0);

    const preEditorText = String((await readComposerText()) || "").trim();
    // Final atomicity gate: attachment + prompt go together or not at all.
    if (textStr.trim().length > 0 && !promptPresentInEditor(preEditorText, textStr)) {
      logAttach("prompt_missing_before_send", {
        promptChars: textStr.length,
        editorChars: preEditorText.length,
        attachments: Number(attachmentCount) || 0,
        stage: "pre_enter",
      });
      const err = new Error(
        "The prompt text did not reach the Gemini composer, so the message was not sent without it. Please retry."
      );
      err.code = "PROMPT_NOT_IN_COMPOSER";
      throw err;
    }
    const hadTextBeforeEnter = preEditorText.length > 0;

    // 4. Submit with real X11 Return key (with real X11 Send-button click fallback if Return didn't submit)
    await _xdo(display, ["key", "Return"], signal);

    const lowModel = cleanModel.toLowerCase();
    // Auto rides the same slow preview channel as Neon/Carbon; a 600ms
    // hold let the other slot's window steal foreground mid-handshake.
    const isPreviewWebChannel =
      mode === "task" ||
      (mode === "chat" || mode === "images") &&
      (lowModel === "auto" || lowModel === "neon" || lowModel === "carbon" || !lowModel);
    // Keep foreground visibility long enough for processSession + BotGuard handshake (~3.0s)
    const minVisibleHoldMs = isPreviewWebChannel ? 3000 : 600;
    const maxConfirmMs = isPreviewWebChannel ? 3400 : 1800;
    const submitAt = Date.now();
    let submitted = false;
    let triedSendClick = false;
    let lastEditorText = preEditorText;

    while (Date.now() - submitAt < maxConfirmMs) {
      await sleep(220, signal);
      const st = await page
        .evaluate(
          ({ beforeCount, beforeUrl, sel }) => {
            const stop = Array.from(
              document.querySelectorAll(
                'button[aria-label*="Stop" i], button[aria-label*="停止"], button[aria-label*="Cancel task" i], button[aria-label*="取消任务"], button[data-test-id="stop-button"], button.stop-button, button.stop-task-button'
              )
            ).find((b) => {
              if (!b || b.disabled) return false;
              if (
                b.closest(
                  "bard-sidenav, side-navigation-v2, conversations-list, mat-sidenav, nav, .conversations-container, .conversation-items-container, model-response, user-query"
                )
              ) {
                return false;
              }
              const r = b.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return false;
              const aria = String(b.getAttribute("aria-label") || "").trim();
              return aria.length <= 64 && !/^(?:more\s+options|open\s+menu|更多选项|菜单)/i.test(aria);
            });
            const stopVis = Boolean(stop);
            const mCount = document.querySelectorAll("model-response, [data-role='model']").length;
            const ed = document.querySelector(sel);
            const edVal = ed ? String(ed.value !== undefined ? ed.value : ed.innerText || ed.textContent || "").trim() : "";
            return {
              stopVis,
              mCount,
              urlChanged: String(location.href || "") !== beforeUrl,
              edEmpty: !edVal,
              edText: edVal,
            };
          },
          { beforeCount: preModelCount, beforeUrl: prePath, sel: editorSel }
        )
        .catch(() => null);

      if (st && typeof st.edText === "string") lastEditorText = st.edText;
      if (st && (st.stopVis || st.urlChanged || st.mCount > preModelCount || (hadTextBeforeEnter && st.edEmpty))) {
        submitted = true;
      }

      if (!submitted && !triedSendClick && Date.now() - submitAt >= 900) {
        triedSendClick = true;
        const sendPt = await queryScreenPoint(
          page,
          'button[data-test-id="send-button"], button[aria-label="Send message"], button[aria-label="Submit"], button[aria-label="Send"], button[aria-label="发送消息"], button[aria-label="发送"], button.send-button'
        );
        if (sendPt) {
          await smoothMouseMove(display, cursor.x, cursor.y, sendPt.x, sendPt.y, { steps: 4, signal });
          cursor = { x: sendPt.x, y: sendPt.y };
          await sleep(80, signal);
          await xdo(display, ["click", "1"], signal);
        }
      }

      if (submitted && Date.now() - submitAt >= minVisibleHoldMs) {
        break;
      }
    }

    // Only a prompt still sitting in the composer proves the send never
    // happened; an unconfirmed-but-gone prompt may be generating upstream.
    const promptStillInComposer =
      !submitted && textStr.trim().length > 0 && promptPresentInEditor(lastEditorText, textStr);
    return { ok: true, submitted, promptStillInComposer, elapsedMs: Date.now() - submitAt, warnings };
  };

  return typeof withLock === "function" ? await withLock(run, { signal }) : await run();
}
