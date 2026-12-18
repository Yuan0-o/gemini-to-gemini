/**
 * Lazy loaders for the two heaviest render vendors (KaTeX ~261kB, highlight.js
 * ~165kB minified). They are only needed when a message actually contains math
 * or code, so they stay out of the first-paint bundle (important on slow /
 * high-RTT links). Until loaded, callers render a plain fallback; when a
 * vendor arrives we dispatch `gem:render-vendors-ready` so the UI re-renders
 * the visible turns with full math/highlighting.
 */

let katexImpl = null;
let hljsImpl = null;
let katexPromise = null;
let hljsPromise = null;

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
    katexPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css").catch(() => null),
    ])
      .then(([mod]) => {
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
    hljsPromise = Promise.all([
      import("highlight.js/lib/common"),
      import("highlight.js/styles/github-dark.min.css").catch(() => null),
    ])
      .then(([mod]) => {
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
