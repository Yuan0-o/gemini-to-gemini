import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";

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
    return { ok: true, count: 0 };
  }

  const readUploadState = () =>
    page
      .evaluate(() => {
        const area =
          document.querySelector("input-area-v2, .input-area-container, form") ||
          document.querySelector("rich-textarea")?.closest("div.input-area, div[class*='input']") ||
          document;
        const previews = area.querySelectorAll(
          'uploader-file-preview, xap-deferred-image-loader, .file-preview, .file-preview-container, [data-test-id*="file-preview"], button[aria-label*="Remove file" i], button[aria-label*="Remove image" i], button[aria-label*="移除"]'
        ).length;
        const previewImgs = Array.from(
          area.querySelectorAll(
            'uploader-file-preview img, .file-preview img, .file-preview-container img, [data-test-id*="file-preview"] img, input-area-v2 img[src^="blob:"], input-area-v2 img[src^="data:"], input-area-v2 img[src^="https://"]'
          )
        );
        const readyImgs = previewImgs.filter((im) => im.complete && (im.naturalWidth || 0) > 0).length;
        const spinners = Array.from(
          area.querySelectorAll(
            'mat-progress-spinner, mat-spinner, [role="progressbar"], .loading-indicator, .uploading'
          )
        ).filter((el) => {
          const st = window.getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
        }).length;
        return {
          previewCount: previews + previewImgs.length,
          readyImgs,
          spinners,
        };
      })
      .catch(() => ({ previewCount: 0, readyImgs: 0, spinners: 0 }));

  const waitForAttachmentSettle = async (beforeCount, expectImg = false) => {
    // Allow Gemini Angular UI time to mount upload spinner before checking spinners === 0
    await sleep(900, signal);
    const deadline = Date.now() + 28_000;
    let seenPreview = false;
    let stableTicks = 0;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        const err = new Error(String(signal.reason || "ABORTED"));
        err.name = "AbortError";
        throw err;
      }
      const st = await readUploadState();
      if (st.previewCount > beforeCount) {
        seenPreview = true;
      }
      const imgOk = !expectImg || st.readyImgs > 0;
      if (seenPreview && st.spinners === 0 && imgOk) {
        stableTicks += 1;
        if (stableTicks >= 3) {
          await sleep(400, signal);
          return true;
        }
      } else {
        stableTicks = 0;
      }
      await sleep(250, signal);
    }
    return seenPreview;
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

    const ok = await waitForAttachmentSettle(before.previewCount, true);
    if (!ok) {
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
      const plusPt = await queryScreenPoint(
        page,
        'button[aria-label="Upload & tools"], button[aria-label*="Open upload" i], button[aria-label*="Add files" i], button[aria-label*="Attach" i], button[aria-label*="添加"], button[aria-label*="上传"], button[data-test-id="tools-menu-button"]'
      );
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

    await waitForAttachmentSettle(
      before.previewCount,
      otherFiles.some((f) => /^image\//i.test(f.mimeType))
    );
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
 * Enables the Gemini "Images / Create images" tool in Chat Mode via genuine OS X11 clicks.
 * Caller must already hold the X11 focus lock and have called page.bringToFront().
 */
export async function x11EnableImageToolOnPage(page, { display, cursor = { x: 240, y: 260 }, signal = null } = {}) {
  if (!display) return { ok: false, changed: false, cursor };

  const alreadyActive = await page
    .evaluate(() => {
      const isVis = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
        const r = el.getBoundingClientRect();
        return r && r.width >= 2 && r.height >= 2;
      };
      const chip = document.querySelector(
        'button[aria-label="Deselect Images"], button[aria-label*="Deselect" i][aria-label*="Image" i], input-companion-chip button'
      );
      if (chip && isVis(chip)) return true;
      const ratioBtn = Array.from(document.querySelectorAll("button")).find(
        (b) => isVis(b) && /aspect ratio|画幅比例/i.test(`${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`)
      );
      return Boolean(ratioBtn);
    })
    .catch(() => false);

  if (alreadyActive) {
    return { ok: true, changed: false, cursor };
  }

  const plusPt = await queryScreenPoint(
    page,
    'button[aria-label="Upload & tools"], button[aria-label*="Open upload" i], button[aria-label*="Add files" i], button[aria-label*="添加"], button[data-test-id="tools-menu-button"]'
  );
  if (!plusPt) {
    return { ok: false, changed: false, cursor };
  }

  await smoothMouseMove(display, cursor.x, cursor.y, plusPt.x, plusPt.y, { steps: 5, signal });
  cursor = { x: plusPt.x, y: plusPt.y };
  await sleep(100, signal);
  await xdo(display, ["click", "1"], signal);
  await sleep(450, signal);

  const overlaySel =
    '.cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container [role="menuitem"], .cdk-overlay-container gem-menu-item, .cdk-overlay-container button';
  const imgItemRe = "(?:create\\s+images?|generate\\s+images?|^images?$|图像生成|生成图片|画图)";
  const excludeRe = "(?:upload|drive|photos|notebook|canvas|video|deep\\s+research|上传)";

  let itemPt = null;
  for (let i = 0; i < 5; i += 1) {
    itemPt = await queryScreenPointByRegex(page, overlaySel, imgItemRe, { excludeRegexSource: excludeRe });
    if (itemPt) break;
    await sleep(100, signal);
  }

  if (!itemPt) {
    const morePt = await queryScreenPointByRegex(page, overlaySel, "(?:more\\s+tools|更多工具)");
    if (morePt) {
      await smoothMouseMove(display, cursor.x, cursor.y, morePt.x, morePt.y, { steps: 4, signal });
      cursor = { x: morePt.x, y: morePt.y };
      await sleep(90, signal);
      await xdo(display, ["click", "1"], signal);
      await sleep(360, signal);
      for (let i = 0; i < 4; i += 1) {
        itemPt = await queryScreenPointByRegex(page, overlaySel, imgItemRe, { excludeRegexSource: excludeRe });
        if (itemPt) break;
        await sleep(100, signal);
      }
    }
  }

  let changed = false;
  if (itemPt) {
    await smoothMouseMove(display, cursor.x, cursor.y, itemPt.x, itemPt.y, { steps: 5, signal });
    cursor = { x: itemPt.x, y: itemPt.y };
    await sleep(100, signal);
    await xdo(display, ["click", "1"], signal);
    changed = true;
    await sleep(480, signal);
  }

  await dismissOverlayIfOpen(page, display, signal);
  return { ok: true, changed, cursor };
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
    return { ok: false, changed: false, cursor };
  }

  // Already selected (e.g. chip shows "16:9" or "GIF")
  const normBtnText = btnPt.text.toLowerCase();
  if (normBtnText === lowOpt || normBtnText.includes(lowOpt)) {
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
  for (let i = 0; i < 6; i += 1) {
    optPt = await queryScreenPoint(page, overlayMenuSel, { textFilter: cleanOpt });
    if (optPt) break;
    await sleep(100, signal);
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
  return { ok: true, changed, cursor };
}

/**
 * Selects Gemini model (Auto / Hydrogen / Neon) via genuine OS X11 pointer clicks.
 * Caller must already hold the X11 focus lock and have called page.bringToFront().
 */
export async function x11SelectModelOnPage(page, { display, model = "", cursor = { x: 240, y: 260 }, signal = null } = {}) {
  const cleanModel = String(model || "").trim();
  if (!display || !cleanModel) return { ok: true, changed: false, cursor };

  const menuPt = await queryScreenPoint(page, '[data-test-id="bard-mode-menu-button"]');
  if (!menuPt) return { ok: false, changed: false, cursor };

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

  return { ok: true, changed, cursor };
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
 */
export async function x11SubmitPromptOnPage(
  page,
  {
    display,
    promptText = "",
    mode = "chat",
    model = "",
    enableImageTool = false,
    imageAspectRatio = "",
    imageFormat = "",
    withLock = null,
    signal = null,
    onBeforePressEnter = null,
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

    // 1. Select requested model via genuine X11 pointer clicks (in Chat & Images modes)
    const rawModel = String(model || "").trim();
    const cleanModel = rawModel.toLowerCase() === "carbon" ? "Auto" : rawModel;
    if (cleanModel) {
      const selRes = await x11SelectModelOnPage(page, { display, model: cleanModel, cursor, signal });
      if (selRes?.cursor) cursor = selRes.cursor;
    }

    // 1.5 Enable Images companion tool via genuine X11 clicks (when requested in Chat mode)
    if (enableImageTool) {
      const imgToolRes = await x11EnableImageToolOnPage(page, { display, cursor, signal });
      if (imgToolRes?.cursor) cursor = imgToolRes.cursor;
    }

    // 1.6 Apply Aspect ratio & Format dropdown options via genuine X11 clicks (Images studio or Chat + Images)
    if (imageAspectRatio) {
      const ratioRes = await x11SelectImageOptionOnPage(page, {
        display,
        buttonRegex: "aspect\\s+ratio|画幅比例|^(?:1:1|9:16|3:4|4:3|16:9)$",
        optionText: imageAspectRatio,
        cursor,
        signal,
      });
      if (ratioRes?.cursor) cursor = ratioRes.cursor;
    }
    if (imageFormat) {
      const fmtRes = await x11SelectImageOptionOnPage(page, {
        display,
        buttonRegex: "^format$|^image$|^gif$|输出格式",
        optionText: imageFormat,
        cursor,
        signal,
      });
      if (fmtRes?.cursor) cursor = fmtRes.cursor;
    }

    // 2. Locate and click composer editor via genuine X11 pointer click
    const editorSel =
      'rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea[data-test-id="composer-input"], rich-textarea textarea, textarea';
    const edPt = await queryScreenPoint(page, editorSel);
    if (!edPt) {
      throw new Error("Could not find the upstream chat input box");
    }

    await smoothMouseMove(display, cursor.x, cursor.y, edPt.x, edPt.y, { steps: 6, signal });
    cursor = { x: edPt.x, y: edPt.y };
    await sleep(110, signal);
    await xdo(display, ["click", "1"], signal);
    await sleep(220, signal);

    // 3. Populate prompt text cleanly via X11 clipboard + Ctrl+V (supports full UTF-8/Chinese & multi-line prompts)
    if (textStr.length > 0) {
      const existingEditorText = await page
        .evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!el) return "";
          return String(el.value !== undefined ? el.value : el.innerText || el.textContent || "").trim();
        }, editorSel)
        .catch(() => "");

      await writeX11Clipboard(display, textStr);
      await sleep(110, signal);
      if (existingEditorText) {
        await xdo(display, ["key", "ctrl+a"], signal);
        await sleep(60, signal);
        await xdo(display, ["key", "BackSpace"], signal);
        await sleep(60, signal);
      }
      await xdo(display, ["key", "ctrl+v"], signal);
      await sleep(280, signal);

      // Verify paste actually landed inside editor; retry click + paste once if needed
      const landed = await page
        .evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!el) return "";
          return String(el.value !== undefined ? el.value : el.innerText || el.textContent || "").trim();
        }, editorSel)
        .catch(() => "");

      if (!landed) {
        await xdo(display, ["click", "1"], signal);
        await sleep(180, signal);
        await writeX11Clipboard(display, textStr);
        await sleep(100, signal);
        await xdo(display, ["key", "ctrl+v"], signal);
        await sleep(260, signal);
      }
    }

    if (typeof onBeforePressEnter === "function") {
      await onBeforePressEnter();
    }

    const prePath = String(page.url?.() || "");
    const preModelCount = await page
      .evaluate(() => document.querySelectorAll("model-response, [data-role='model']").length)
      .catch(() => 0);

    const preEditorText = await page
      .evaluate((sel) => {
        const el = document.querySelector(sel);
        return el ? String(el.value !== undefined ? el.value : el.innerText || el.textContent || "").trim() : "";
      }, editorSel)
      .catch(() => "");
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

    return { ok: true, submitted, elapsedMs: Date.now() - submitAt };
  };

  return typeof withLock === "function" ? await withLock(run, { signal }) : await run();
}
