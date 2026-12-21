import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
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

async function smoothMouseMove(display, x1, y1, x2, y2, { steps = 6, stepDelayMs = 22, signal = null } = {}) {
  const count = Math.max(1, Number(steps) || 1);
  for (let i = 1; i <= count; i += 1) {
    const x = Math.round(x1 + ((x2 - x1) * i) / count);
    const y = Math.round(y1 + ((y2 - y1) * i) / count);
    await xdo(display, ["mousemove", "--sync", String(x), String(y)], signal);
    if (i < count && stepDelayMs > 0) {
      await sleep(stepDelayMs, signal);
    }
  }
}

function resolveClipTmpDir() {
  try {
    if (fs.existsSync("/dev/shm") && fs.statSync("/dev/shm").isDirectory()) {
      return "/dev/shm";
    }
  } catch {}
  return os.tmpdir();
}

async function writeX11Clipboard(display, text) {
  const tmpFile = path.join(resolveClipTmpDir(), `gem-x11-clip-${crypto.randomBytes(6).toString("hex")}.txt`);
  fs.writeFileSync(tmpFile, String(text ?? ""), "utf8");
  try {
    // Redirect stdout/stderr to /dev/null via sh so xclip's background selection daemon never holds pipes open
    await runExecFile(
      "sh",
      ["-c", 'DISPLAY="$1" xclip -selection clipboard -i "$2" >/dev/null 2>&1', "--", display, tmpFile],
      { timeout: 4000 }
    );
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  }
}

async function writeX11ClipboardBinary(display, buffer, mimeType = "image/png") {
  const safeMime = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(String(mimeType || "").trim())
    ? String(mimeType).trim().toLowerCase()
    : "image/png";
  const ext = safeMime.includes("jpeg") || safeMime.includes("jpg")
    ? "jpg"
    : safeMime.includes("webp")
      ? "webp"
      : safeMime.includes("gif")
        ? "gif"
        : "png";
  const tmpFile = path.join(resolveClipTmpDir(), `gem-x11-bin-${crypto.randomBytes(6).toString("hex")}.${ext}`);
  fs.writeFileSync(tmpFile, buffer);
  try {
    await runExecFile(
      "sh",
      ["-c", 'DISPLAY="$1" xclip -selection clipboard -t "$2" -i "$3" >/dev/null 2>&1', "--", display, safeMime, tmpFile],
      { timeout: 6000 }
    );
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  }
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
  { display = ":77", withLock = null, signal = null } = {}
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
      errorChips: 0, sendEnabled: false, nameMatches: 0,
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

  const runLocked = (fn) => (typeof withLock === "function" ? withLock(fn, { signal }) : fn());

  // 1. Attach images via 100% genuine OS X11 clipboard Ctrl+V (release global X11 lock BEFORE network settle wait!)
  for (const img of imageFiles) {
    const before = await readUploadState();
    await runLocked(async () => {
      if (typeof page.bringToFront === "function") {
        await page.bringToFront().catch(() => {});
        await sleep(220, signal);
      }
      await dismissOverlayIfOpen(page, display, signal);
      const editorSel =
        'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea';
      const edPt = await queryScreenPoint(page, editorSel);
      if (!edPt) {
        throw new Error("Could not find the Gemini text input area to paste the image");
      }
      await smoothMouseMove(display, 240, 260, edPt.x, edPt.y, { steps: 5, signal });
      await sleep(100, signal);
      await xdo(display, ["click", "1"], signal);
      await sleep(140, signal);

      const clipMime = img.mimeType === "image/jpg" ? "image/jpeg" : img.mimeType;
      await writeX11ClipboardBinary(display, img.buffer, clipMime);
      await sleep(120, signal);
      await xdo(display, ["key", "--clearmodifiers", "ctrl+v"], signal);
      await sleep(150, signal);
    });

    const settle = await waitForAttachmentSettle(before, { files: 1, images: 1 }, img.buffer.length, [img.name]);
    if (!settle.settled) {
      if (settle.seenPreview) {
        throw new Error(
          "The pasted image attachment did not finish uploading upstream; the message was not sent without it. Please retry."
        );
      }
      otherFiles.push(img);
    }
  }

  // 2. Attach non-image files (or fallback images) via genuine OS X11 '+' -> 'Upload files' click + filechooser
  if (otherFiles.length > 0) {
    const before = await readUploadState();
    await runLocked(async () => {
      if (typeof page.bringToFront === "function") {
        await page.bringToFront().catch(() => {});
        await sleep(220, signal);
      }
      await dismissOverlayIfOpen(page, display, signal);

      let cursor = { x: 240, y: 260 };
      let attachedOther = false;
      const plusPt = await queryScreenPoint(page, X11_PLUS_BUTTON_SELECTOR);
      if (plusPt && typeof page.waitForEvent === "function") {
        await smoothMouseMove(display, cursor.x, cursor.y, plusPt.x, plusPt.y, { steps: 5, signal });
        cursor = { x: plusPt.x, y: plusPt.y };
        await sleep(100, signal);
        await xdo(display, ["click", "1"], signal);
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

        if (uploadPt) {
          await smoothMouseMove(display, cursor.x, cursor.y, uploadPt.x, uploadPt.y, { steps: 5, signal });
          cursor = { x: uploadPt.x, y: uploadPt.y };
          await sleep(90, signal);
          try {
            const chooserPromise = page.waitForEvent("filechooser", { timeout: 6000 });
            await xdo(display, ["click", "1"], signal);
            const chooser = await chooserPromise;
            await chooser.setFiles(otherFiles);
            attachedOther = true;
          } catch {}
        }
      }

      if (!attachedOther && typeof page.locator === "function") {
        const inputLoc = page.locator('input[type="file"]').first();
        if ((await inputLoc.count().catch(() => 0)) > 0) {
          await inputLoc.setInputFiles(otherFiles);
          attachedOther = true;
        }
      }

      await dismissOverlayIfOpen(page, display, signal);

      if (!attachedOther) {
        throw new Error("Could not trigger the upstream file upload picker via native X11");
      }
    });

    const settle = await waitForAttachmentSettle(
      before,
      { files: otherFiles.length, images: otherFiles.filter((f) => /^image\//i.test(f.mimeType)).length },
      otherFiles.reduce((n, f) => n + f.buffer.length, 0),
      otherFiles.map((f) => f.name)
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
          el =
            nodes.find((n) => String(n.getAttribute("data-mode-id") || "").toLowerCase() === low) ||
            nodes.find((n) => String(n.innerText || n.textContent || "").trim().toLowerCase() === low) ||
            nodes.find((n) => String(n.textContent || "").toLowerCase().includes(low)) ||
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

async function dismissOverlayIfOpen(page, display, signal = null) {
  const hasBackdrop = await page
    .evaluate(() => Boolean(document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing")))
    .catch(() => false);
  if (hasBackdrop) {
    await xdo(display, ["key", "Escape"], signal);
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

/**
 * Selects Gemini model (Auto / Helium / Neon / Carbon) via genuine OS X11 pointer clicks.
 * Caller must already hold the X11 focus lock and have called page.bringToFront().
 */
export async function x11SelectModelOnPage(page, { display, model = "", cursor = { x: 240, y: 260 }, signal = null } = {}) {
  const cleanModel = String(model || "").trim();
  if (!display || !cleanModel) return { ok: true, changed: false, cursor };

  const menuPt = await queryScreenPoint(page, '[data-test-id="bard-mode-menu-button"]');
  if (!menuPt) return { ok: false, changed: false, cursor, reason: "model_menu_not_found" };

  const lowWanted = cleanModel.toLowerCase();
  if (menuPt.text.toLowerCase().includes(lowWanted)) {
    return { ok: true, changed: false, cursor };
  }

  await smoothMouseMove(display, cursor.x, cursor.y, menuPt.x, menuPt.y, { steps: 6, signal });
  cursor = { x: menuPt.x, y: menuPt.y };
  await sleep(110, signal);
  await xdo(display, ["click", "1"], signal);
  await sleep(550, signal);

  let itemPt = null;
  for (let i = 0; i < 6; i += 1) {
    itemPt = await queryScreenPoint(
      page,
      'gem-menu-item[data-mode-id], [role="menuitem"], [role="menuitemradio"], button.bard-mode-list-button',
      { textFilter: cleanModel }
    );
    if (itemPt) break;
    await sleep(120, signal);
  }

  let changed = false;
  if (itemPt) {
    await smoothMouseMove(display, cursor.x, cursor.y, itemPt.x, itemPt.y, { steps: 5, signal });
    cursor = { x: itemPt.x, y: itemPt.y };
    await sleep(110, signal);
    await xdo(display, ["click", "1"], signal);
    changed = true;
    await sleep(600, signal);
  }

  // Ensure any lingering CDK overlay backdrop is closed via real X11 Escape
  const hasBackdrop = await page
    .evaluate(() => Boolean(document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing")))
    .catch(() => false);
  if (hasBackdrop) {
    await xdo(display, ["key", "Escape"], signal);
    await sleep(120, signal);
  }

  return itemPt
    ? { ok: true, changed, cursor }
    : { ok: false, changed: false, cursor, reason: "model_item_not_found" };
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

const MODE_TOGGLE_LABELS = Object.freeze({
  task: Object.freeze(["task", "tasks", "task mode", "agent", "agent mode", "任务", "任务模式", "智能体", "智能体模式"]),
  chat: Object.freeze(["chat", "chat mode", "对话", "对话模式", "聊天"]),
});

/**
 * Queries the Chat | Task segmented toggle on `/app` (piercing shadow roots,
 * unwrapping `<mat-button-toggle>` hosts to their clickable inner `<button>`,
 * and inspecting descendant active attributes) and activates the requested
 * mode with a genuine X11 pointer click (`isTrusted === true`) under the
 * caller's X11 lock.
 */
export async function x11EnsureChatModeOnPage(
  page,
  { display, mode = "task", cursor = { x: 240, y: 260 }, signal = null, waitMs = 2500 } = {}
) {
  const target = String(mode || "").trim().toLowerCase() === "task" ? "task" : "chat";
  const wanted = MODE_TOGGLE_LABELS[target] || MODE_TOGGLE_LABELS.chat;
  let cur = { x: Number(cursor?.x) || 240, y: Number(cursor?.y) || 260 };

  const inspectToggle = async () =>
    page
      .evaluate(({ tm, labels }) => {
        const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
        const isVis = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
          const r = el.getBoundingClientRect();
          return r && r.width > 0 && r.height > 0;
        };
        const isActiveEl = (el) => {
          if (!el) return false;
          if (
            el.getAttribute("aria-selected") === "true" ||
            el.getAttribute("aria-checked") === "true" ||
            el.getAttribute("aria-pressed") === "true" ||
            el.getAttribute("data-active") === "true"
          ) return true;
          const cls = String(el.className || "").toLowerCase();
          if (/\b(selected|active|is-active|is-selected|mdc-tab--active|mat-button-toggle-checked)\b/.test(cls)) return true;
          const parent = el.closest?.("mat-button-toggle, [role='tab'], [role='radio']");
          if (parent && parent !== el) {
            const pCls = String(parent.className || "").toLowerCase();
            if (
              parent.getAttribute("aria-selected") === "true" ||
              parent.getAttribute("aria-checked") === "true" ||
              parent.getAttribute("aria-pressed") === "true" ||
              /\b(selected|active|mat-button-toggle-checked)\b/.test(pCls)
            ) return true;
          }
          const child = el.querySelector?.("button[aria-pressed='true'], [aria-selected='true'], [aria-checked='true']");
          if (child) return true;
          return false;
        };
        const norm = (raw) =>
          String(raw || "").toLowerCase().replace(/[·•|/\\—–-]+/g, " ").split(/\s+/)
            .filter((t) => t && !t.includes("_") && !["new", "beta", "preview", "experimental", "forum", "sparkles", "bolt", "psychology", "smart"].includes(t))
            .join(" ").trim();
        const cleanText = (el) => {
          try {
            const clone = el.cloneNode(true);
            clone.querySelectorAll?.("mat-icon, svg, i, .material-icons, .google-material-symbols, [class*='icon']").forEach((n) => n.remove());
            return clone.textContent || "";
          } catch { return el.textContent || ""; }
        };
        const SEL = '[role="tab"], [role="radio"], mat-button-toggle button, button[data-mode], button, [role="button"]';
        const found = [];
        const walk = (root, depth) => {
          if (!root || depth > 6 || found.length > 400) return;
          try { found.push(...root.querySelectorAll(SEL)); } catch {}
          try {
            for (const el of root.querySelectorAll("*")) if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
          } catch {}
        };
        walk(document, 0);
        const candidates = found.filter(
          (el) => !el.closest?.("bard-sidenav, side-navigation-v2, mat-nav-list, model-response, user-query, [role='menu']") && isVis(el)
        );
        const matched = candidates.find((el) => {
          if (el.disabled === true || el.getAttribute("aria-disabled") === "true") return false;
          const dm = String(el.getAttribute("data-mode") || "").toLowerCase();
          if (dm === tm || (tm === "task" && dm === "agent")) return true;
          for (const raw of [cleanText(el), el.getAttribute("aria-label"), el.getAttribute("title")]) {
            const t = norm(raw);
            if (/\b(upgrade|locked|ultra only|pro only|plus only)\b/.test(t)) continue;
            if (labels.includes(t)) return true;
          }
          const testId = String(el.getAttribute("data-test-id") || el.getAttribute("data-testid") || "").toLowerCase();
          if (testId && !/scheduled/.test(testId) && /(mode|toggle|tab|button|switch)/.test(testId)) {
            if (tm === "task" && /(^|[-_])(task|agent)([-_]|$)/.test(testId)) return true;
            if (tm === "chat" && /(^|[-_])chat([-_]|$)/.test(testId)) return true;
          }
          return false;
        });
        if (!matched) return { found: false, active: false, point: null };
        const clickTarget = matched.tagName?.toLowerCase() === "mat-button-toggle"
          ? matched.querySelector("button") || matched
          : matched;
        const active = isActiveEl(clickTarget) || isActiveEl(matched);
        const r = clickTarget.getBoundingClientRect();
        const point = r && r.width >= 2 && r.height >= 2
          ? {
              x: Math.round((window.screenX || 0) + r.left + r.width / 2),
              y: Math.round((window.screenY || 0) + chromeTop + r.top + r.height / 2),
            }
          : null;
        return { found: true, active, point };
      }, { tm: target, labels: [...wanted] })
      .catch(() => ({ found: false, active: false, point: null }));

  let state = await inspectToggle();
  if (!state.found && waitMs > 0) {
    const deadline = Date.now() + waitMs;
    while (!state.found && Date.now() < deadline) {
      await sleep(200, signal);
      state = await inspectToggle();
    }
  }
  if (state.active) return { ok: true, found: true, active: true, cursor: cur };
  if (!state.found || !state.point || !display) {
    return { ok: false, found: Boolean(state.found), active: false, cursor: cur };
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      state = await inspectToggle();
      if (state.active) return { ok: true, found: true, active: true, cursor: cur };
      if (!state.point) break;
    }
    await smoothMouseMove(display, cur.x, cur.y, state.point.x, state.point.y, { steps: 6, signal });
    cur = { x: state.point.x, y: state.point.y };
    await sleep(90, signal);
    await xdo(display, ["click", "1"], signal);
    for (let i = 0; i < 12; i += 1) {
      await sleep(150, signal);
      state = await inspectToggle();
      if (state.active) return { ok: true, found: true, active: true, cursor: cur };
    }
  }
  return { ok: false, found: Boolean(state.found), active: Boolean(state.active), cursor: cur };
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
    enableImageTool = false,
    tools = undefined,
    imageAspectRatio = "",
    imageFormat = "",
    withLock = null,
    signal = null,
    onBeforePressEnter = null,
    attachmentCount = 0,
    expectTaskToggle = false,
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
    await xdo(display, ["mousemove", "--sync", String(cursor.x), String(cursor.y)], signal);
    await sleep(120, signal);

    // Dismiss any stray CDK overlay before interacting
    await dismissOverlayIfOpen(page, display, signal);

    // 0. In Task mode on a new conversation, ensure the Task toggle is
    // activated with a genuine X11 pointer click (`isTrusted: true`) under
    // the X11 lock before typing.
    if (mode === "task" && expectTaskToggle) {
      const modeRes = await x11EnsureChatModeOnPage(page, { display, mode: "task", cursor, signal });
      if (modeRes?.cursor) cursor = modeRes.cursor;
    }

    const warnings = [];
    // 1. Select requested model via genuine X11 pointer clicks (in Chat & Images modes)
    // Model already tier-coerced by the slot layer; Carbon reaches here
    // only on Ultra slots, where the upstream menu offers it.
    const cleanModel = String(model || "").trim();
    // Upstream author guard: NEVER select model via X11 in Task mode.
    // The model menu is a Chat-mode control; opening/clicking it flips
    // the upstream composer back to Chat, silently degrading the send.
    // Task model is applied via DOM in configurePageComposer instead.
    if (mode !== "task" && cleanModel) {
      const selRes = await x11SelectModelOnPage(page, { display, model: cleanModel, cursor, signal });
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

    await smoothMouseMove(display, cursor.x, cursor.y, edPt.x, edPt.y, { steps: 6, signal });
    cursor = { x: edPt.x, y: edPt.y };
    await sleep(110, signal);
    await xdo(display, ["click", "1"], signal);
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
          await xdo(display, ["click", "1"], signal);
          await sleep(180, signal);
        }
        await page.evaluate(CLEAR_COMPOSER_TEXT_FN, editorSel).catch(() => false);
        await page.evaluate(FOCUS_COMPOSER_END_FN, editorSel).catch(() => false);
        await sleep(60, signal);
        if (attempt < 3) {
          await writeX11Clipboard(display, textStr);
          await sleep(110, signal);
          await xdo(display, ["key", "ctrl+v"], signal);
          await sleep(280, signal);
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

    // Final Task gate: on a new conversation the upstream Task toggle
    // must still be active immediately before Enter. If anything flipped
    // it back to Chat (attach/overlay/hydration), re-activate via genuine
    // X11 click under lock and verify; abort if still not active instead
    // of silently sending a normal chat.
    if (mode === "task" && expectTaskToggle) {
      const preEnterMode = await x11EnsureChatModeOnPage(page, {
        display,
        mode: "task",
        cursor,
        signal,
        waitMs: 1200,
      });
      if (preEnterMode?.cursor) cursor = preEnterMode.cursor;
      if (!preEnterMode?.active) {
        const err = new Error("Task mode was not active upstream before sending, so the message was not sent as a chat. Please retry.");
        err.code = "TASK_TOGGLE_UNVERIFIED";
        err.toolId = "task";
        err.reason = "task_toggle_not_active_before_enter";
        throw err;
      }
      try { console.info("[task] toggle_verified_before_enter", {}); } catch {}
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
    await xdo(display, ["key", "Return"], signal);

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
