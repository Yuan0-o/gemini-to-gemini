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
import { pickToolMenuItem } from "./tool-menu-match.mjs";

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
    words: Object.freeze(["create image", "create images", "generate image", "generate images", "image generation", "make image", "draw image", "images", "image", "生成图像", "生成图片", "创建图片", "创建图像", "图片生成", "图像生成", "生成图", "绘图", "作图", "画图"]),
    itemRe:
      "(?:create\\s+images?|generate\\s+images?|^images?$|^image$|生成图像|生成图片|创建图片|创建图像|图片生成|图像生成|画图)",
    excludeRe: "(?:upload|drive|photos|notebook|canvas|video|music|deep\\s+research|上传|画布|视频|音乐|深度研究)",
    chipWords: Object.freeze(["image", "images", "图片", "图像"]),
    chipPhrases: Object.freeze(["create image", "create images", "images", "image", "创建图片", "创建图像", "图片", "图像", "生成图像", "生成图片"]),
  }),
  video_gen: Object.freeze({
    label: "Create video",
    words: Object.freeze(["create video", "create videos", "generate video", "generate videos", "video generation", "videos", "video", "生成视频", "创建视频", "制作视频", "视频生成"]),
    itemRe: "(?:create\\s+videos?|generate\\s+videos?|^videos?$|^video$|生成视频|创建视频|视频生成)",
    excludeRe: "(?:upload|template|drive|photos|image|music|canvas|上传|模板|图片|图像|音乐|画布)",
    chipWords: Object.freeze(["video", "videos", "视频"]),
    chipPhrases: Object.freeze(["create video", "video", "videos", "创建视频", "视频", "生成视频"]),
  }),
  music_gen: Object.freeze({
    label: "Create music",
    words: Object.freeze(["create music", "generate music", "music generation", "music", "生成音乐", "创建音乐", "制作音乐", "音乐生成"]),
    itemRe: "(?:create\\s+music|generate\\s+music|^music$|生成音乐|创建音乐|音乐生成)",
    excludeRe: "(?:upload|template|drive|photos|image|video|canvas|上传|模板|图片|图像|视频|画布)",
    chipWords: Object.freeze(["music", "音乐"]),
    chipPhrases: Object.freeze(["create music", "music", "创建音乐", "音乐", "生成音乐"]),
  }),
  deep_research: Object.freeze({
    label: "Deep Research",
    words: Object.freeze(["deep research", "深度研究", "深入研究"]),
    itemRe: "(?:deep\\s+research|深度研究|深入研究)",
    excludeRe: "(?:upload|drive|photos|上传)",
    chipWords: Object.freeze(["deep research", "research", "深度研究", "深入研究"]),
    chipPhrases: Object.freeze(["deep research", "深度研究", "深入研究"]),
  }),
  guided_learning: Object.freeze({
    label: "Guided Learning",
    words: Object.freeze(["guided learning", "引导式学习", "指导式学习"]),
    itemRe: "(?:guided\\s+learning|引导式学习|指导式学习)",
    excludeRe: "(?:upload|drive|photos|上传)",
    chipWords: Object.freeze(["guided learning", "learning", "引导式学习", "指导式学习"]),
    chipPhrases: Object.freeze(["guided learning", "引导式学习", "指导式学习"]),
  }),
});

// Canvas was removed as a tool; this spec exists ONLY so a leftover
// upstream Canvas chip is detected and removed before plain sends.
export const X11_STALE_ONLY_TOOL_SPECS = Object.freeze({
  canvas: Object.freeze({
    label: "Canvas",
    chipWords: Object.freeze(["canvas", "画布"]),
    chipPhrases: Object.freeze(["canvas", "画布协作", "画布"]),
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

/**
 * Tools still missing after mutual-exclusion re-verification. A tool
 * counts as present when its chip is readable OR its re-enable call
 * verified it (chip or checked menu entry) — menu_checked activation
 * means the chip reader cannot see it, not that it is off.
 */
export function resolveMissingTools(requestedTools = [], activeAfter = [], reverified = new Set()) {
  const active = new Set(activeAfter || []);
  const reverifiedSet = reverified instanceof Set ? reverified : new Set(reverified || []);
  return (requestedTools || []).filter((t) => !active.has(t) && !reverifiedSet.has(t));
}

function toolActivationError(toolId, reason) {
  const spec = X11_TOOL_SPECS[toolId];
  const err = new Error(
    `Could not enable the requested ${spec?.label || toolId} tool upstream (${reason}); the message was not sent as plain chat`
  );
  err.code = "TOOL_ACTIVATION_FAILED";
  err.status = 502;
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
  const specs = Object.entries({ ...X11_TOOL_SPECS, ...X11_STALE_ONLY_TOOL_SPECS }).map(([id, s]) => ({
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
            "model-response, user-query, [data-role='model'], [data-role='user'], bard-sidenav, side-navigation-v2, mat-sidenav, nav, .cdk-overlay-container, [role='menu']"
          )
        );
      // Never a bare first <form>: an unrelated form earlier in the DOM
      // would scope chip search away from the real composer.
      const root =
        document.querySelector("input-area-v2, .input-area-container") ||
        document.querySelector("rich-textarea")?.closest("form, div.input-area, div[class*='input']") ||
        document.body;
      const norm = (v) => String(v || "").replace(/\s+/g, " ").trim().toLowerCase();
      const fileRe = /\.(png|jpe?g|gif|webp|bmp|svg|mp4|mov|mp3|wav|pdf|docx?|xlsx?|pptx?|txt|md|csv|zip)\b/i;
      const phraseHit = (hay, phrase) => {
        const p = String(phrase || "").toLowerCase();
        if (!hay || !p) return 0;
        if (hay === p) return 100 + p.length;
        if (hay.startsWith(p + " ") || hay.startsWith(p + "·")) return 85 + p.length;
        if (/[\u3400-\u9fff]/.test(p)) return hay.includes(p) ? 70 + p.length : 0;
        const idx = hay.indexOf(p);
        if (idx < 0) return 0;
        const before = idx === 0 ? " " : hay[idx - 1];
        const after = hay[idx + p.length] || " ";
        return /[\s·|•\-–—:：,，()（）/]/.test(before) && /[\s·|•\-–—:：,，()（）/]/.test(after)
          ? 60 + p.length
          : 0;
      };
      const chipSel = "input-companion-chip, .input-companion-chip, [class*='companion-chip'], [data-test-id*='companion-chip']";
      const collect = (scope) => ({
        buttons: Array.from(scope.querySelectorAll("button")).filter((b) => isVis(b) && !inTurnOrNav(b)),
        chips: Array.from(scope.querySelectorAll(chipSel)).filter((c) => isVis(c) && !inTurnOrNav(c)),
      });
      let { buttons, chips } = collect(root);
      if (root !== document.body && chips.length === 0) {
        // Composer root guess missed the chips; fall back to document scope
        // (turns/nav/menus still excluded).
        ({ buttons, chips } = collect(document.body));
      }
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
          const aria = norm(b.getAttribute("aria-label"));
          if (!/(deselect|remove|clear|close|取消选择|移除|清除|关闭)/.test(aria)) return false;
          if (fileRe.test(aria)) return false;
          return spec.chipWords.some((w) => aria.includes(w.toLowerCase()));
        });
        const chipLabel = chips.some((c) => {
          const hays = [norm(c.textContent), norm(c.getAttribute("aria-label"))].filter(Boolean);
          return hays.some((hay) => {
            if (fileRe.test(hay)) return false;
            let score = 0;
            for (const phrase of spec.chipPhrases) score = Math.max(score, phraseHit(hay, phrase));
            if (score === 0) return false;
            for (const other of toolSpecs) {
              if (other.id === spec.id) continue;
              for (const phrase of other.chipPhrases) {
                if (String(phrase).length >= 4 && phraseHit(hay, phrase) > score) return false;
              }
            }
            return true;
          });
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
 * Collects visible "+"-menu candidates (labels only) and picks the best
 * match for a tool in Node via tool-menu-match scoring. Returns the click
 * point, checked state, and labels seen for diagnostics.
 */
export async function queryToolMenuItemPoint(page, toolId) {
  const spec = X11_TOOL_SPECS[toolId];
  if (!page || !spec) return null;
  const candidates = await page
    .evaluate(() => {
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
      const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
      const sel =
        '.cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container [role="menuitemradio"], ' +
        '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container gem-menu-item, ' +
        '.cdk-overlay-container .mat-mdc-menu-item, [role="menu"] [role="menuitemcheckbox"], ' +
        '[role="menu"] [role="menuitemradio"], [role="menu"] [role="menuitem"], [role="menu"] gem-menu-item, ' +
        'gem-menu-item, button[data-tool]';
      const nodes = Array.from(document.querySelectorAll(sel)).filter((el) => isVis(el) && !inTurnOrNav(el));
      return nodes.slice(0, 40).map((el) => {
        const r = el.getBoundingClientRect();
        return {
          text: String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120),
          aria: String(el.getAttribute("aria-label") || "").trim().slice(0, 120),
          title: String(el.getAttribute("title") || "").trim().slice(0, 80),
          dataTool: String(el.getAttribute("data-tool") || ""),
          checked:
            el.getAttribute("aria-checked") === "true" ||
            el.getAttribute("aria-pressed") === "true" ||
            el.getAttribute("data-active") === "true" ||
            Boolean(el.querySelector?.('[aria-checked="true"]')),
          x: Math.round((window.screenX || 0) + r.left + Math.min(r.width / 2, 80)),
          y: Math.round((window.screenY || 0) + chromeTop + r.top + r.height / 2),
          inViewport: r.top >= 0 && r.bottom <= (window.innerHeight || 713) && r.left >= 0,
        };
      });
    })
    .catch(() => []);
  const labelsSeen = (candidates || [])
    .map((c) => (c.text || c.aria || "").slice(0, 40))
    .filter(Boolean)
    .slice(0, 12);
  const otherSpecs = Object.entries(X11_TOOL_SPECS)
    .filter(([id]) => id !== toolId)
    .map(([id, s]) => ({ id, words: [...s.words] }));
  const picked = pickToolMenuItem(candidates || [], { id: toolId, words: [...spec.words] }, otherSpecs);
  if (!picked) return { point: null, labelsSeen };
  return {
    point: { x: picked.candidate.x, y: picked.candidate.y, checked: picked.candidate.checked, inViewport: picked.candidate.inViewport },
    score: picked.score,
    label: (picked.candidate.text || picked.candidate.aria || "").slice(0, 60),
    labelsSeen,
  };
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
  const overlaySel =
    '.cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container gem-menu-item, .cdk-overlay-container button, [role="menu"] [role="menuitemcheckbox"], [role="menu"] [role="menuitem"], [role="menu"] gem-menu-item, [role="menu"] button, gem-menu-item';
  const waitChip = async (ticks = 12) => {
    for (let i = 0; i < ticks; i += 1) {
      await sleep(250, signal);
      if ((await x11ReadActiveToolsOnPage(page)).includes(toolId)) return true;
    }
    return false;
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if ((await x11ReadActiveToolsOnPage(page)).includes(toolId)) {
      logX11ToolOutcome("tool_activation", { tool: toolId, ok: true, signal: "chip", alreadyActive: true, attempt });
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

    let found = null;
    for (let i = 0; i < 10 && !found?.point; i += 1) {
      found = await queryToolMenuItemPoint(page, toolId);
      if (!found?.point) await sleep(150, signal);
    }
    if (!found?.point) {
      const morePt = await queryScreenPointByRegex(page, overlaySel, "(?:more\\s+tools|更多工具)");
      if (morePt) {
        await smoothMouseMove(display, cursor.x, cursor.y, morePt.x, morePt.y, { steps: 4, signal });
        cursor = { x: morePt.x, y: morePt.y };
        await sleep(420, signal); // hover may open the submenu
        for (let i = 0; i < 4 && !found?.point; i += 1) {
          found = await queryToolMenuItemPoint(page, toolId);
          if (!found?.point) await sleep(150, signal);
        }
        if (!found?.point) {
          await xdo(display, ["click", "1"], signal);
          await sleep(420, signal);
          for (let i = 0; i < 6 && !found?.point; i += 1) {
            found = await queryToolMenuItemPoint(page, toolId);
            if (!found?.point) {
              await xdo(display, ["click", "5"], signal).catch(() => {}); // wheel down
              await sleep(160, signal);
            }
          }
        }
      } else {
        // No More-tools entry: item may be below the fold in the main menu.
        for (let i = 0; i < 4 && !found?.point; i += 1) {
          await xdo(display, ["click", "5"], signal).catch(() => {});
          await sleep(160, signal);
          found = await queryToolMenuItemPoint(page, toolId);
        }
      }
    }
    if (!found?.point) {
      lastReason = "tool_item_not_found";
      await dismissOverlayIfOpen(page, display, signal);
      logX11ToolOutcome("tool_activation", {
        tool: toolId, ok: false, reason: lastReason, attempt, menuLabels: found?.labelsSeen || [],
      });
      continue;
    }

    const itemPt = found.point;
    if (itemPt.checked) {
      // Already on upstream; clicking would toggle it OFF. The chip signal
      // was simply missed by the reader — checked menu entry verifies it.
      await dismissOverlayIfOpen(page, display, signal);
      logX11ToolOutcome("tool_activation", {
        tool: toolId, ok: true, signal: "menu_checked", label: found.label, attempt,
      });
      return { ok: true, changed: false, cursor, toolId, verified: true };
    }

    await smoothMouseMove(display, cursor.x, cursor.y, itemPt.x, itemPt.y, { steps: 5, signal });
    cursor = { x: itemPt.x, y: itemPt.y };
    await sleep(100, signal);
    await xdo(display, ["click", "1"], signal);

    if (await waitChip()) {
      await dismissOverlayIfOpen(page, display, signal);
      logX11ToolOutcome("tool_activation", {
        tool: toolId, ok: true, signal: "chip", label: found.label, changed: true, attempt,
      });
      return { ok: true, changed: true, cursor, toolId, verified: true };
    }
    await dismissOverlayIfOpen(page, display, signal);

    // Chip never appeared: reopen the menu once. A checked entry proves the
    // tool is on (chip rendering differs); an unchecked entry gets one
    // more genuine click before giving up this attempt.
    const plusPt2 = await queryScreenPoint(page, X11_PLUS_BUTTON_SELECTOR);
    if (plusPt2) {
      await smoothMouseMove(display, cursor.x, cursor.y, plusPt2.x, plusPt2.y, { steps: 4, signal });
      cursor = { x: plusPt2.x, y: plusPt2.y };
      await sleep(100, signal);
      await xdo(display, ["click", "1"], signal);
      await sleep(450, signal);
      const recheck = await queryToolMenuItemPoint(page, toolId);
      if (recheck?.point?.checked) {
        await dismissOverlayIfOpen(page, display, signal);
        logX11ToolOutcome("tool_activation", {
          tool: toolId, ok: true, signal: "menu_checked_reopen", label: recheck.label, attempt,
        });
        return { ok: true, changed: true, cursor, toolId, verified: true };
      }
      if (recheck?.point) {
        await smoothMouseMove(display, cursor.x, cursor.y, recheck.point.x, recheck.point.y, { steps: 4, signal });
        cursor = { x: recheck.point.x, y: recheck.point.y };
        await sleep(100, signal);
        await xdo(display, ["click", "1"], signal);
        if (await waitChip(8)) {
          await dismissOverlayIfOpen(page, display, signal);
          logX11ToolOutcome("tool_activation", {
            tool: toolId, ok: true, signal: "chip_after_reclick", label: recheck.label, attempt,
          });
          return { ok: true, changed: true, cursor, toolId, verified: true };
        }
      }
      await dismissOverlayIfOpen(page, display, signal);
    }
    lastReason = "tool_not_verified";
    logX11ToolOutcome("tool_activation", {
      tool: toolId, ok: false, reason: lastReason, label: found.label, menuLabels: found.labelsSeen, attempt,
    });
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
  const spec = X11_TOOL_SPECS[toolId] || X11_STALE_ONLY_TOOL_SPECS[toolId];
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
 * Selects Gemini model (Auto / Hydrogen / Neon) via genuine OS X11 pointer clicks.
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

    const warnings = [];
    // 1. Select requested model via genuine X11 pointer clicks (in Chat & Images modes)
    // Model already tier-coerced by the slot layer; Carbon reaches here
    // only on Ultra slots, where the upstream menu offers it.
    const cleanModel = String(model || "").trim();
    if (cleanModel) {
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
      const verifiedTools = new Set();
      for (const toolId of requestedTools) {
        const toolRes = await x11EnableToolOnPage(page, { display, toolId, cursor, signal, attempts: 2 });
        if (toolRes?.cursor) cursor = toolRes.cursor;
        if (!toolRes?.ok) throw toolActivationError(toolId, toolRes?.reason || "tool_not_verified");
        verifiedTools.add(toolId);
      }
      // Mutual exclusion: upstream may drop an earlier tool when a later one
      // is enabled. Only relevant with >1 requested tool. The chip reader
      // alone must NOT decide missing: activation often verifies via the
      // checked menu entry (menu_checked_reopen) precisely because the
      // chip is not readable, so a chip-only recheck declared every such
      // tool "missing", threw mutual_exclusion before typing, and the
      // prompt never reached Gemini (masked as UPSTREAM_BUSY). A missing
      // tool is re-enabled once; that call's own verification (chip OR
      // checked menu entry) is the verdict.
      let activeAfter = await x11ReadActiveToolsOnPage(page);
      if (requestedTools.length > 1) {
        let missing = requestedTools.filter((t) => !activeAfter.includes(t));
        if (missing.length > 0) {
          const reverified = new Set();
          for (const toolId of missing) {
            const toolRes = await x11EnableToolOnPage(page, { display, toolId, cursor, signal, attempts: 1 });
            if (toolRes?.cursor) cursor = toolRes.cursor;
            if (toolRes?.ok) reverified.add(toolId);
          }
          activeAfter = await x11ReadActiveToolsOnPage(page);
          missing = resolveMissingTools(requestedTools, activeAfter, reverified);
          if (missing.length > 0) {
            throw toolActivationError(missing[0], `mutual_exclusion:${missing.join(",")}`);
          }
        }
      }
      const staleAfter = activeAfter.filter((t) => !requestedTools.includes(t));
      if (staleAfter.length > 0) {
        throw toolActivationError(staleAfter[0], `stale_tool_still_active:${staleAfter.join(",")}`);
      }
      if (requestedTools.length > 0) {
        logX11ToolOutcome("tools_ready", {
          tools: requestedTools,
          active: activeAfter,
          verified: [...verifiedTools],
        });
      }
    }

    // 1.6 Apply Aspect ratio & Format dropdown options via genuine X11 clicks (Images studio or Chat + Images)
    if (imageAspectRatio) {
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
    if (imageFormat) {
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
        err.status = 502;
        throw err;
      }
      logAttach("prompt_verified", {
        promptChars: textStr.length,
        attachments: Number(attachmentCount) || 0,
      });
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
      err.status = 502;
      throw err;
    }
    const hadTextBeforeEnter = preEditorText.length > 0;

    // 4. Submit with real X11 Return key (with real X11 Send-button click fallback if Return didn't submit)
    await xdo(display, ["key", "Return"], signal);

    const lowModel = cleanModel.toLowerCase();
    const isPreviewWebChannel = (mode === "chat" || mode === "images") && (lowModel === "neon" || !lowModel);
    // Keep foreground visibility long enough for processSession + BotGuard handshake (~3.0s for Neon)
    const minVisibleHoldMs = isPreviewWebChannel ? 3000 : 600;
    const maxConfirmMs = isPreviewWebChannel ? 3400 : 1800;
    const submitAt = Date.now();
    let submitted = false;
    let triedSendClick = false;

    while (Date.now() - submitAt < maxConfirmMs) {
      await sleep(220, signal);
      const st = await page
        .evaluate(
          ({ beforeCount, beforeUrl, sel }) => {
            const stop = Array.from(
              document.querySelectorAll(
                'button[aria-label*="Stop" i], button[aria-label*="停止"], button[data-test-id="stop-button"], button.stop-button'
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
            };
          },
          { beforeCount: preModelCount, beforeUrl: prePath, sel: editorSel }
        )
        .catch(() => null);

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

    return { ok: true, submitted, elapsedMs: Date.now() - submitAt, warnings };
  };

  return typeof withLock === "function" ? await withLock(run, { signal }) : await run();
}
