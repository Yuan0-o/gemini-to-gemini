/**
 * Server cache for generated/canvas files (default 30 days, env
 * GENERATED_FILE_CACHE_TTL_MS; Google's sandbox artifacts often expire
 * within a day upstream, so a 30-day cache keeps cross-device downloads
 * instant and reliable, with transparent upstream re-fetch after expiry).
 *
 * Auto-fetched file bytes are cached on disk under DATA_DIR so re-entering
 * a conversation (or clicking preview/download) is instant. Semantics:
 * - Expiry is fixed at FIRST cache time (createdAt + TTL). Access,
 *   re-entry, and re-put of an unexpired entry never reset the countdown.
 * - After expiry the bytes + meta are deleted (cleanup sweep + lazy check
 *   on access); the next access re-fetches upstream and caches another 30 days.
 * - Keys include owner + slot + conversation + file identity, so one
 *   account can never read another account's cached file; meta is also
 *   verified against the requested identity on every read.
 * - Deleting a conversation purges all of its cached files.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const _envTtlMs = Number(process.env.GENERATED_FILE_CACHE_TTL_MS);
export const GENERATED_FILE_CACHE_TTL_MS =
  Number.isFinite(_envTtlMs) && _envTtlMs > 0 ? Math.trunc(_envTtlMs) : 30 * 24 * 60 * 60 * 1000;
export const GENERATED_FILE_CACHE_MAX_BYTES = 64 * 1024 * 1024;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function defaultCacheDir() {
  if (process.env.GENERATED_FILE_CACHE_DIR) return process.env.GENERATED_FILE_CACHE_DIR;
  const dataDir = process.env.DATA_DIR || path.resolve(__dirname, "../../data");
  return path.join(dataDir, "generated-file-cache");
}

function norm(value = "") {
  return String(value ?? "").trim();
}

export function generatedFileCacheKey({
  ownerUserId = "",
  slotId = "",
  cid = "",
  turnIndex = -1,
  fileIndex = 0,
  fileId = "",
  canvasId = "",
  source = "",
  format = "",
  filename = "",
} = {}) {
  // Canonical identity: a stable fileId (or canvasId) + format identifies
  // the file within (owner, slot, cid). Format stays in the key: the same
  // canvas exported as pdf vs docx is different bytes (and office must
  // never be served a cached pdf). Hashing turnIndex/fileIndex/source/
  // filename alongside it caused spurious misses whenever prefetch and
  // click normalized any secondary attribute differently (e.g. live
  // turnIndex vs stored turnIndex). Positional identity is only the
  // fallback when no stable id exists.
  const stableId = norm(fileId) || (norm(canvasId) ? `canvas:${norm(canvasId)}` : "");
  const stableIdentity = stableId ? `${stableId}|${norm(format).toLowerCase()}` : "";
  const identity = stableIdentity
    ? [
        "upstream-v8",
        norm(ownerUserId),
        norm(slotId),
        norm(cid).replace(/^c_/, ""),
        stableIdentity,
      ].join("|")
    : [
        "upstream-v8",
        norm(ownerUserId),
        norm(slotId),
        norm(cid).replace(/^c_/, ""),
        String(Number.isInteger(Number(turnIndex)) ? Number(turnIndex) : -1),
        String(Number.isInteger(Number(fileIndex)) && Number(fileIndex) >= 0 ? Number(fileIndex) : 0),
        norm(filename).toLowerCase(),
      ].join("|");
  return crypto.createHash("sha256").update(identity).digest("hex");
}

export class GeneratedFileCache {
  constructor({ dir = defaultCacheDir(), ttlMs = GENERATED_FILE_CACHE_TTL_MS, nowFn = () => Date.now() } = {}) {
    this.dir = dir;
    this.ttlMs = ttlMs;
    this.nowFn = nowFn;
    this.inFlight = new Map();
    this.sweepTimer = null;
  }

  pathsFor(key) {
    return {
      bin: path.join(this.dir, `${key}.bin`),
      meta: path.join(this.dir, `${key}.json`),
    };
  }

  ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  readMeta(key) {
    try {
      const raw = fs.readFileSync(this.pathsFor(key).meta, "utf8");
      const meta = JSON.parse(raw);
      return meta && typeof meta === "object" ? meta : null;
    } catch {
      return null;
    }
  }

  deleteEntry(key) {
    const { bin, meta } = this.pathsFor(key);
    let removed = false;
    for (const p of [bin, meta]) {
      try { fs.unlinkSync(p); removed = true; } catch {}
    }
    return removed;
  }

  isExpired(meta, now = this.nowFn()) {
    return !meta || !Number.isFinite(Number(meta.expiresAt)) || now >= Number(meta.expiresAt);
  }

  /**
   * Read a cached file for exactly this identity. Returns
   * { buffer, filename, mimeType, createdAt, expiresAt } or null.
   * Never extends expiry. Expired entries are deleted.
   */
  get(identity = {}) {
    const key = generatedFileCacheKey(identity);
    const meta = this.readMeta(key);
    if (!meta) return null;
    if (this.isExpired(meta)) {
      this.deleteEntry(key);
      return null;
    }
    // Defense in depth: meta must match the requesting owner/conversation.
    if (
      norm(meta.ownerUserId) !== norm(identity.ownerUserId) ||
      norm(meta.cid).replace(/^c_/, "") !== norm(identity.cid).replace(/^c_/, "")
    ) {
      return null;
    }
    try {
      const buffer = fs.readFileSync(this.pathsFor(key).bin);
      if (!buffer.length) { this.deleteEntry(key); return null; }
      return {
        buffer,
        filename: String(meta.filename || identity.filename || "download.bin"),
        mimeType: String(meta.mimeType || "application/octet-stream"),
        createdAt: Number(meta.createdAt),
        expiresAt: Number(meta.expiresAt),
        key,
      };
    } catch {
      this.deleteEntry(key);
      return null;
    }
  }

  /**
   * Store bytes if no unexpired entry exists. If one exists, it is
   * returned untouched (expiry NOT reset). Returns the stored entry.
   */
  put(identity = {}, { buffer, filename = "", mimeType = "" } = {}) {
    const existing = this.get(identity);
    if (existing) return existing;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    if (buffer.length > GENERATED_FILE_CACHE_MAX_BYTES) return null;
    const key = generatedFileCacheKey(identity);
    const now = this.nowFn();
    const meta = {
      key,
      ownerUserId: norm(identity.ownerUserId),
      slotId: norm(identity.slotId),
      cid: norm(identity.cid).replace(/^c_/, ""),
      turnIndex: Number(identity.turnIndex) || 0,
      fileIndex: Number(identity.fileIndex) || 0,
      fileId: norm(identity.fileId),
      canvasId: norm(identity.canvasId),
      source: norm(identity.source),
      format: norm(identity.format).toLowerCase(),
      filename: String(filename || identity.filename || "download.bin"),
      mimeType: String(mimeType || "application/octet-stream"),
      size: buffer.length,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.ensureDir();
    const { bin, meta: metaPath } = this.pathsFor(key);
    const tmpBin = `${bin}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpBin, buffer, { mode: 0o600 });
    fs.renameSync(tmpBin, bin);
    fs.writeFileSync(metaPath, JSON.stringify(meta), { mode: 0o600 });
    return { buffer, filename: meta.filename, mimeType: meta.mimeType, createdAt: now, expiresAt: meta.expiresAt, key };
  }

  /**
   * Cache-or-fetch with in-flight dedupe. fetcher() must resolve to
   * { buffer, filename, mimeType }. Concurrent callers share one fetch;
   * an unexpired hit never calls fetcher and never resets expiry.
   */
  async ensure(identity = {}, fetcher) {
    const hit = this.get(identity);
    if (hit) return { ...hit, cached: true };
    const key = generatedFileCacheKey(identity);
    if (this.inFlight.has(key)) return this.inFlight.get(key);
    const promise = (async () => {
      try {
        const fetched = await fetcher();
        if (!fetched?.buffer?.length) return null;
        const stored = this.put(identity, fetched);
        return stored ? { ...stored, cached: false } : { ...fetched, cached: false };
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, promise);
    return promise;
  }

  listMetas() {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return []; }
    const metas = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const key = name.slice(0, -5);
      const meta = this.readMeta(key);
      if (meta) metas.push({ key, meta });
      else this.deleteEntry(key); // orphan/corrupt meta + bytes
    }
    return metas;
  }

  /** Delete every expired entry (bytes + meta). Returns count removed. */
  sweepExpired(now = this.nowFn()) {
    let removed = 0;
    for (const { key, meta } of this.listMetas()) {
      if (this.isExpired(meta, now)) {
        if (this.deleteEntry(key)) removed += 1;
      }
    }
    return removed;
  }

  /** Purge all cached files for a conversation (delete-conversation path). */
  purgeConversation({ ownerUserId = "", slotId = "", cid = "" } = {}) {
    const cleanCid = norm(cid).replace(/^c_/, "");
    if (!cleanCid) return 0;
    let removed = 0;
    for (const { key, meta } of this.listMetas()) {
      if (norm(meta.cid).replace(/^c_/, "") !== cleanCid) continue;
      if (ownerUserId && norm(meta.ownerUserId) !== norm(ownerUserId)) continue;
      if (slotId && norm(meta.slotId) !== norm(slotId)) continue;
      if (this.deleteEntry(key)) removed += 1;
    }
    return removed;
  }

  startSweep(intervalMs = 60 * 60 * 1000) {
    if (this.sweepTimer) return this.sweepTimer;
    try { this.sweepExpired(); } catch {}
    this.sweepTimer = setInterval(() => {
      try { this.sweepExpired(); } catch {}
    }, intervalMs);
    this.sweepTimer.unref?.();
    return this.sweepTimer;
  }

  stopSweep() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}

let sharedCache = null;
export function getGeneratedFileCache() {
  if (!sharedCache) {
    sharedCache = new GeneratedFileCache();
    sharedCache.startSweep();
  }
  return sharedCache;
}

/** Test hook: replace/reset the shared instance. */
export function setGeneratedFileCacheForTests(cache) {
  if (sharedCache) sharedCache.stopSweep();
  sharedCache = cache || null;
  return sharedCache;
}
