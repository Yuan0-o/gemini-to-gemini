/**
 * Lightweight DOM activity fingerprint for a Gemini conversation page.
 *
 * Extracted from the former remote-browser surface inspector so that
 * GET /api/gemini/conversations/:cid can still detect an upstream
 * generation in progress (ordinary chat and Deep Research alike) and
 * live-resume streaming for it, without any task/remote-browser code.
 */

const EMPTY_ACTIVITY_INFO = Object.freeze({
  pageCid: "",
  activitySig: "",
  isUpstreamGenerating: false,
  planStatusText: "",
  turnCount: 0,
});

/**
 * Inspects the Gemini page (< 1ms DOM eval) for a tiny conversation
 * activity fingerprint. Safely returns EMPTY_ACTIVITY_INFO on synthetic
 * test mocks, closed pages, or non-Gemini pages.
 */
export async function inspectActiveGenerationOnPage(page) {
  if (!page || typeof page.evaluate !== "function") return EMPTY_ACTIVITY_INFO;
  if (typeof page.isClosed === "function" && page.isClosed()) return EMPTY_ACTIVITY_INFO;
  try {
    const res = await page.evaluate(() => {
      const isVisible = (el, minW = 1, minH = 1) => {
        if (!el) return false;
        const cs = window.getComputedStyle(el);
        if (!cs || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return Boolean(r && r.width >= minW && r.height >= minH);
      };

      const pathMatch = String(location.pathname || "").match(/\/(?:app|agent)\/([a-zA-Z0-9_-]+)/);
      const pageCid = pathMatch ? pathMatch[1] : "";
      const userCount = document.querySelectorAll('user-query, user-query-content, [data-role="user"]').length;
      const modelEls = document.querySelectorAll('model-response, [data-role="model"]');
      const lastModel = modelEls.length > 0 ? modelEls[modelEls.length - 1] : null;
      const lastModelText = lastModel ? String(lastModel.innerText || lastModel.textContent || "") : "";
      const stopCandidates = Array.from(
        document.querySelectorAll(
          'input-area-v2 button[aria-label*="Stop" i], input-area-v2 button[aria-label*="停止"], input-area-v2 button[aria-label*="Cancel task" i], input-area-v2 button[aria-label*="取消任务"], .send-button-container button[aria-label*="Stop" i], button[aria-label*="Cancel task" i], button[aria-label*="取消任务"], button.stop-button, button[data-test-id="stop-button"], button.stop-task-button'
        )
      );
      const isUpstreamGenerating = stopCandidates.some((b) => isVisible(b, 8, 8));
      const planPillEl = document.querySelector("remy-plan-pill button, .remy-plan-pill");
      const planStatusText = planPillEl ? String(planPillEl.textContent || "").replace(/\s+/g, " ").trim() : "";
      const turnCount = userCount + modelEls.length;
      const activitySig = `${pageCid}|${userCount}|${modelEls.length}|${lastModelText.length}|${lastModelText.slice(-48)}|${isUpstreamGenerating ? 1 : 0}|${planStatusText}`;

      return {
        __g2gActivity: true,
        pageCid,
        activitySig,
        isUpstreamGenerating,
        planStatusText,
        turnCount,
      };
    });
    if (!res || typeof res !== "object" || res.__g2gActivity !== true) {
      return EMPTY_ACTIVITY_INFO;
    }
    return {
      pageCid: String(res.pageCid || ""),
      activitySig: String(res.activitySig || ""),
      isUpstreamGenerating: Boolean(res.isUpstreamGenerating),
      planStatusText: String(res.planStatusText || ""),
      turnCount: Number(res.turnCount) || 0,
    };
  } catch {
    return EMPTY_ACTIVITY_INFO;
  }
}
