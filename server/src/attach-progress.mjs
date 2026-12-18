// Attachment-to-Gemini progress ticker.
//
// Emits immediately, then every `intervalMs` (default 500ms), and ALWAYS
// stops: on manual stop() (ready / failure), on abort signal (user stop /
// client disconnect), and at the hard `maxMs` cap even if nothing else
// fires. stop() is idempotent and removes the abort listener, so no exit
// path can leak the interval.
export const ATTACH_PROGRESS_INTERVAL_MS = 500;
export const ATTACH_PROGRESS_MAX_MS = 180_000;

export function startAttachProgress({
  intervalMs = ATTACH_PROGRESS_INTERVAL_MS,
  maxMs = ATTACH_PROGRESS_MAX_MS,
  signal = null,
  emit,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const startedAt = now();
  let timer = null;
  let stopped = false;
  let stopReason = "";

  const onAbort = () => stop("aborted");

  function stop(reason = "done") {
    if (stopped) return;
    stopped = true;
    stopReason = reason;
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
    }
  }

  function tick() {
    if (stopped) return;
    const elapsedMs = now() - startedAt;
    if (signal?.aborted) {
      stop("aborted");
      return;
    }
    if (elapsedMs > maxMs) {
      stop("timeout");
      return;
    }
    emit?.(elapsedMs);
  }

  if (signal?.aborted) {
    stop("aborted");
    return { stop, get stopped() { return stopped; }, get stopReason() { return stopReason; } };
  }
  if (signal && typeof signal.addEventListener === "function") {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  tick();
  if (!stopped) {
    timer = setIntervalFn(tick, intervalMs);
    timer?.unref?.();
  }
  return { stop, get stopped() { return stopped; }, get stopReason() { return stopReason; } };
}
