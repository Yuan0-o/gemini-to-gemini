/**
 * Lazy loaders for the two heaviest render vendors (KaTeX ~261kB, highlight.js
 * ~165kB minified). They are only needed when a message actually contains math
 * or code, so they stay out of the first-paint bundle (important on slow /
 * high-RTT links). Until loaded, callers render a plain fallback; when a
 * vendor CSS stays eager in main.js (layout must never wait on a chunk);
 * vendor arrives we dispatch `gem:render-vendors-ready` so the UI re-renders
 * the visible turns with full math/highlighting.
 */

let katexImpl = null;
let hljsImpl = null;
let katexPromise = null;
let hljsPromise = null;
let pdfjsImpl = null;
let pdfjsPromise = null;
let mammothImpl = null;
let mammothPromise = null;
let fflateImpl = null;
let fflatePromise = null;

export const RENDER_VENDORS_READY_EVENT = "gem:render-vendors-ready";

function notifyReady(kind) {
  try {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent(RENDER_VENDORS_READY_EVENT, { detail: { kind } }));
    }
  } catch {
    // Non-browser (tests): no event bus, callers await ensure* instead.
  }
}

export function getKatex() {
  return katexImpl;
}

export function getHljs() {
  return hljsImpl;
}

export function ensureKatex() {
  if (katexImpl) return Promise.resolve(katexImpl);
  if (!katexPromise) {
    katexPromise = import("katex")
      .then((mod) => {
        katexImpl = mod?.default || mod;
        notifyReady("katex");
        return katexImpl;
      })
      .catch(() => {
        katexPromise = null;
        return null;
      });
  }
  return katexPromise;
}

export function ensureHljs() {
  if (hljsImpl) return Promise.resolve(hljsImpl);
  if (!hljsPromise) {
    hljsPromise = import("highlight.js/lib/common")
      .then((mod) => {
        hljsImpl = mod?.default || mod;
        notifyReady("hljs");
        return hljsImpl;
      })
      .catch(() => {
        hljsPromise = null;
        return null;
      });
  }
  return hljsPromise;
}

/** Load both vendors (tests / attachment preview). */
export function ensureRenderVendors() {
  return Promise.all([ensureKatex(), ensureHljs()]);
}

export function ensurePdfjs() {
  if (pdfjsImpl) return Promise.resolve(pdfjsImpl);
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([
      import("pdfjs-dist/build/pdf.min.mjs"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
    ]).then(([mod, worker]) => {
      const pdfjs = mod?.default || mod;
      if (pdfjs?.GlobalWorkerOptions) pdfjs.GlobalWorkerOptions.workerSrc = worker?.default || worker;
      pdfjsImpl = pdfjs;
      notifyReady("pdfjs");
      return pdfjsImpl;
    }).catch(() => { pdfjsPromise = null; return null; });
  }
  return pdfjsPromise;
}

export function ensureMammoth() {
  if (mammothImpl) return Promise.resolve(mammothImpl);
  if (!mammothPromise) {
    mammothPromise = import("mammoth/mammoth.browser.js")
      .then((mod) => {
        mammothImpl = mod?.default || mod;
        notifyReady("mammoth");
        return mammothImpl;
      })
      .catch(() => { mammothPromise = null; return null; });
  }
  return mammothPromise;
}

export function ensureFflate() {
  if (fflateImpl) return Promise.resolve(fflateImpl);
  if (!fflatePromise) {
    fflatePromise = import("fflate")
      .then((mod) => {
        fflateImpl = mod?.default || mod;
        notifyReady("fflate");
        return fflateImpl;
      })
      .catch(() => { fflatePromise = null; return null; });
  }
  return fflatePromise;
}
