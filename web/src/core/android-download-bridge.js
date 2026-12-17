/**
 * Cross-bridge helpers for Android WebView native download verification (#12)
 * and bounded FIFO native share delivery with explicit web-side ACK (#11).
 */

let downloadReqSeq = 0;

function generateDownloadRequestId() {
  downloadReqSeq += 1;
  return `adr_dl_${Date.now().toString(36)}_${downloadReqSeq.toString(36)}`;
}

function ensureDownloadResultRouter(win) {
  if (!win || typeof win !== "object") return null;
  if (!(win.__geminiAndroidDownloadPending instanceof Map)) {
    win.__geminiAndroidDownloadPending = new Map();
  }
  if (typeof win.__geminiAndroidDownloadResult !== "function") {
    win.__geminiAndroidDownloadResult = (requestId, rawResult) => {
      const id = String(requestId || "").trim();
      const pending = win.__geminiAndroidDownloadPending;
      if (!id || !(pending instanceof Map)) return false;
      const entry = pending.get(id);
      if (!entry) return false;
      pending.delete(id);
      clearTimeout(entry.timer);

      let parsed = rawResult;
      if (typeof rawResult === "string") {
        try {
          parsed = JSON.parse(rawResult);
        } catch {
          parsed = { ok: false, error: rawResult };
        }
      }
      if (!parsed || typeof parsed !== "object") {
        entry.reject(new Error("Android export returned an invalid result"));
        return true;
      }
      if (parsed.ok === true) {
        entry.resolve({
          ok: true,
          requestId: id,
          savedName: String(parsed.savedName || entry.filename || ""),
          bytesWritten: Number(parsed.bytesWritten || 0),
        });
      } else {
        const err = new Error(String(parsed.error || "Failed to save file"));
        err.code = parsed.cancelled ? "EXPORT_CANCELLED" : "EXPORT_FAILED";
        err.cancelled = Boolean(parsed.cancelled);
        entry.reject(err);
      }
      return true;
    };
  }
  return win.__geminiAndroidDownloadPending;
}

/**
 * Saves a base64-encoded file via Android native WebView bridge and ONLY resolves
 * after the native layer confirms bytes have actually been written & verified on disk.
 */
export async function saveBase64ViaAndroidBridge(
  androidBridge,
  {
    filename = "export.bin",
    mimeType = "application/octet-stream",
    base64 = "",
    win = globalThis.window ?? null,
    timeoutMs = 30000,
  } = {},
) {
  if (!androidBridge) {
    throw new Error("Android download bridge is unavailable");
  }
  const safeFilename = String(filename || "export.bin");
  const safeMime = String(mimeType || "application/octet-stream");
  const safeB64 = String(base64 || "");
  if (!safeB64) {
    throw new Error("Exported file is empty");
  }

  // Preferred verified async contract: native calls window.__geminiAndroidDownloadResult(requestId, result)
  if (typeof androidBridge.saveBase64FileAsync === "function") {
    const targetWin = win && typeof win === "object" ? win : globalThis;
    const pending = ensureDownloadResultRouter(targetWin);
    const requestId = generateDownloadRequestId();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        const err = new Error("Timed out waiting for the system to save the file. Check storage permission and try again.");
        err.code = "EXPORT_TIMEOUT";
        reject(err);
      }, Math.max(1000, Number(timeoutMs) || 30000));
      timer.unref?.();

      pending.set(requestId, {
        resolve,
        reject,
        timer,
        filename: safeFilename,
      });

      try {
        const accepted = androidBridge.saveBase64FileAsync(requestId, safeFilename, safeMime, safeB64);
        if (accepted === false) {
          clearTimeout(timer);
          pending.delete(requestId);
          reject(new Error("Native export request was rejected"));
        }
      } catch (err) {
        clearTimeout(timer);
        pending.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err || "Failed to invoke native save")));
      }
    });
  }

  // Legacy synchronous fallback (if running inside an older APK without saveBase64FileAsync)
  if (typeof androidBridge.saveBase64File === "function") {
    const ok = androidBridge.saveBase64File(safeFilename, safeMime, safeB64);
    if (ok === false) {
      throw new Error("Failed to save file");
    }
    return { ok: true, savedName: safeFilename, legacy: true };
  }

  throw new Error("Android download bridge is missing its save method");
}

/**
 * Bounded FIFO share queue controller for Web <-> Android MainActivity share bridge (#11).
 * Ensures consecutive shares arriving before composer mount are delivered in order A -> B,
 * each acknowledged ONLY AFTER actual web import succeeds, and never duplicated on reload.
 */
export function createNativeShareQueueController({
  getBridge = () => globalThis.window?.GeminiAndroidBridge ?? null,
  isReady = () => false,
  onImport,
  maxQueueItems = 10,
} = {}) {
  const localQueue = [];
  const importedIds = new Set();
  let draining = false;

  function enqueuePayload(payload) {
    if (!payload || typeof payload !== "object") return false;
    const sid = String(payload.shareId || "").trim();
    if (sid && importedIds.has(sid)) {
      // Already imported: idempotently ack native side so it won't redeliver
      try {
        getBridge()?.ackPendingShare?.(sid);
      } catch {}
      return false;
    }
    if (sid && localQueue.some((item) => String(item?.shareId || "").trim() === sid)) {
      return false;
    }
    while (localQueue.length >= maxQueueItems) {
      localQueue.shift();
    }
    localQueue.push(payload);
    return true;
  }

  function pullOneFromNativeBridge() {
    const bridge = getBridge();
    if (!bridge) return null;
    try {
      const raw =
        typeof bridge.peekPendingShare === "function"
          ? bridge.peekPendingShare()
          : typeof bridge.consumePendingShare === "function"
            ? bridge.consumePendingShare()
            : "";
      if (!raw || typeof raw !== "string") return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  async function drain() {
    if (draining || !isReady() || typeof onImport !== "function") return 0;
    draining = true;
    let importedCount = 0;
    try {
      // First drain any payloads buffered in memory before composer mounted
      while (localQueue.length > 0 && isReady()) {
        const next = localQueue[0];
        const sid = String(next?.shareId || "").trim();
        if (sid && importedIds.has(sid)) {
          localQueue.shift();
          try {
            getBridge()?.ackPendingShare?.(sid);
          } catch {}
          continue;
        }
        const ok = await onImport(next);
        if (!ok) break;
        localQueue.shift();
        if (sid) {
          importedIds.add(sid);
          try {
            getBridge()?.ackPendingShare?.(sid);
          } catch {}
        }
        importedCount += 1;
      }

      // Then pull & acknowledge any remaining items queued on the Android native side
      const bridge = getBridge();
      const supportsPeekAck =
        bridge && typeof bridge.peekPendingShare === "function" && typeof bridge.ackPendingShare === "function";
      let safety = 0;
      while (safety < maxQueueItems + 2 && isReady()) {
        safety += 1;
        const nativePayload = pullOneFromNativeBridge();
        if (!nativePayload) break;
        const sid = String(nativePayload.shareId || "").trim();
        if (sid && importedIds.has(sid)) {
          if (supportsPeekAck) {
            bridge.ackPendingShare(sid);
            continue;
          }
          break;
        }
        const ok = await onImport(nativePayload);
        if (!ok) {
          if (!supportsPeekAck) enqueuePayload(nativePayload);
          break;
        }
        if (sid) importedIds.add(sid);
        if (supportsPeekAck && sid) {
          bridge.ackPendingShare(sid);
        }
        importedCount += 1;
        if (!supportsPeekAck) break;
      }
    } finally {
      draining = false;
    }
    return importedCount;
  }

  async function receive(payload) {
    enqueuePayload(payload);
    if (isReady()) {
      await drain();
      return true;
    }
    return false;
  }

  return {
    receive,
    drain,
    getPendingCount: () => localQueue.length,
    hasImported: (shareId) => importedIds.has(String(shareId || "").trim()),
  };
}
