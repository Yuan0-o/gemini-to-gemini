/**
 * Server-side per-user asset store (cross-device media persistence).
 *
 * Uploaded attachments and Gemini-returned media bytes are persisted under
 * DATA_DIR/user-assets/<ownerHash>/<assetId>.bin with a JSON meta sidecar,
 * so a second device/browser (or the same browser after logout, which
 * purges the browser Cache API) can still load/download them after Google's
 * ephemeral upstream URLs expire.
 *
 * Isolation: every asset is owned by exactly one user id; lookups by
 * (cid, mediaId) return the meta so the caller can authorize owner / admin /
 * active internal share before serving bytes. Asset ids are deterministic
 * hashes of the owner + a stable identity seed, never of a rotating
 * upstream URL, and owner directories are hashed so user ids never become
 * path components.
 *
 * Retention: fixed TTL from first store (default 30 days, env
 * USER_ASSET_TTL_MS), per-file cap (default 50 MiB, env
 * USER_ASSET_MAX_FILE_BYTES) and a per-user quota with LRU eviction
 * (default 2 GiB, env USER_ASSET_MAX_BYTES_PER_USER). Temporary chats are
 * never persisted by callers; deleting a conversation purges its assets.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeMediaFilename, sanitizeMimeType } from "./relay-provider.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const USER_ASSET_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const USER_ASSET_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const USER_ASSET_MAX_BYTES_PER_USER = 2 * 1024 * 1024 * 1024;

function envPositiveInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

export function defaultUserAssetDir() {
  if (process.env.USER_ASSET_DIR) return process.env.USER_ASSET_DIR;
  const dataDir = process.env.DATA_DIR || path.resolve(__dirname, "../../data");
  return path.join(dataDir, "user-assets");
}

function norm(value = "") {
  return String(value ?? "").trim();
}

function normCid(value = "") {
  return norm(value).replace(/^c_/, "");
}

function sha256Hex(seed) {
  return crypto.createHash("sha256").update(String(seed ?? "")).digest("hex");
}

/**
 * Deterministic asset id for an owner + stable identity seed. The seed must
 * be URL-independent (uploadId, or slot|cid|mediaId) so re-storing the same
 * logical asset dedupes instead of piling up copies.
 */
export function userAssetIdFor(ownerUserId, seed) {
  const owner = norm(ownerUserId);
  const cleanSeed = norm(seed);
  if (!owner || !cleanSeed) return "";
  return `ast_${sha256Hex(`${owner}|${cleanSeed}`).slice(0, 32)}`;
}

export function assetStreamUrl(assetId, { download = false } = {}) {
  const id = norm(assetId);
  if (!id) return "";
  const base = `/api/gemini/assets/${encodeURIComponent(id)}`;
  return download ? `${base}?download=1` : base;
}

const ASSET_ID_RE = /^ast_[a-f0-9]{32}$/;

export class UserAssetStore {
  constructor({
    dir = defaultUserAssetDir(),
    ttlMs = envPositiveInt("USER_ASSET_TTL_MS", USER_ASSET_TTL_MS),
    maxFileBytes = envPositiveInt("USER_ASSET_MAX_FILE_BYTES", USER_ASSET_MAX_FILE_BYTES),
    maxBytesPerUser = envPositiveInt("USER_ASSET_MAX_BYTES_PER_USER", USER_ASSET_MAX_BYTES_PER_USER),
    nowFn = () => Date.now(),
  } = {}) {
    this.dir = dir;
    this.ttlMs = ttlMs;
    this.maxFileBytes = maxFileBytes;
    this.maxBytesPerUser = maxBytesPerUser;
    this.nowFn = nowFn;
    this.sweepTimer = null;
    // In-memory index assetId -> meta, built lazily from disk so lookups by
    // (cid, mediaId) do not scan the tree on every media request.
    this.index = null;
  }

  ownerDir(ownerUserId) {
    return path.join(this.dir, sha256Hex(norm(ownerUserId)).slice(0, 32));
  }

  pathsFor(ownerUserId, assetId) {
    const dir = this.ownerDir(ownerUserId);
    return { bin: path.join(dir, `${assetId}.bin`), meta: path.join(dir, `${assetId}.json`) };
  }

  _ensureIndex() {
    if (this.index) return this.index;
    this.index = new Map();
    let owners = [];
    try { owners = fs.readdirSync(this.dir); } catch { return this.index; }
    for (const owner of owners) {
      const ownerPath = path.join(this.dir, owner);
      let names = [];
      try { names = fs.readdirSync(ownerPath); } catch { continue; }
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(ownerPath, name), "utf8"));
          if (meta && ASSET_ID_RE.test(String(meta.assetId || "")) && meta.ownerUserId) {
            this.index.set(meta.assetId, meta);
          }
        } catch {}
      }
    }
    return this.index;
  }

  _writeMeta(meta) {
    const { meta: metaPath } = this.pathsFor(meta.ownerUserId, meta.assetId);
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    const tmp = `${metaPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(meta), { mode: 0o600 });
    fs.renameSync(tmp, metaPath);
    this._ensureIndex().set(meta.assetId, meta);
  }

  isExpired(meta, now = this.nowFn()) {
    return !meta || !Number.isFinite(Number(meta.expiresAt)) || now >= Number(meta.expiresAt);
  }

  deleteEntry(meta) {
    if (!meta?.assetId || !meta?.ownerUserId) return false;
    const { bin, meta: metaPath } = this.pathsFor(meta.ownerUserId, meta.assetId);
    let removed = false;
    for (const p of [bin, metaPath]) {
      try { fs.unlinkSync(p); removed = true; } catch {}
    }
    this._ensureIndex().delete(meta.assetId);
    return removed;
  }

  /** Meta for an asset id, or null (expired entries are deleted). */
  getMeta(assetId) {
    const id = norm(assetId);
    if (!ASSET_ID_RE.test(id)) return null;
    const meta = this._ensureIndex().get(id) || null;
    if (!meta) return null;
    if (this.isExpired(meta)) {
      this.deleteEntry(meta);
      return null;
    }
    return meta;
  }

  /**
   * Find an asset by conversation + stable media identity. Returns meta or
   * null; the caller MUST authorize (owner/admin/active share) before
   * serving, since this lookup is deliberately owner-agnostic so shared-read
   * viewers can reach the owner's stored bytes.
   */
  findByMedia({ cid = "", mediaId = "" } = {}) {
    const cleanCid = normCid(cid);
    const mid = norm(mediaId);
    if (!cleanCid || !mid) return null;
    for (const meta of Array.from(this._ensureIndex().values())) {
      if (normCid(meta.cid) === cleanCid && norm(meta.mediaId) === mid) {
        if (this.isExpired(meta)) {
          this.deleteEntry(meta);
          continue;
        }
        return meta;
      }
    }
    return null;
  }

  /** Read bytes for a meta previously returned by getMeta/findByMedia. */
  readBuffer(meta) {
    if (!meta?.assetId || !meta?.ownerUserId) return null;
    if (this.isExpired(meta)) {
      this.deleteEntry(meta);
      return null;
    }
    try {
      const buffer = fs.readFileSync(this.pathsFor(meta.ownerUserId, meta.assetId).bin);
      if (!buffer.length) {
        this.deleteEntry(meta);
        return null;
      }
      // LRU touch (throttled: only rewrite meta when stale by >1h).
      const now = this.nowFn();
      if (now - Number(meta.lastAccessAt || 0) > 60 * 60 * 1000) {
        meta.lastAccessAt = now;
        try { this._writeMeta(meta); } catch {}
      }
      return buffer;
    } catch {
      this.deleteEntry(meta);
      return null;
    }
  }

  /**
   * Persist bytes. Identity seed defaults to slot|cid|mediaId; uploads pass
   * their uploadId so the assetId is known before the cid exists, then bind
   * the conversation afterwards. Re-put of an unexpired asset refreshes
   * binding metadata but never resets the TTL countdown. Returns meta or
   * null when the payload is empty/oversized/unowned.
   */
  put({
    ownerUserId = "",
    slotId = "",
    cid = "",
    turnIndex = -1,
    itemIndex = -1,
    slotKind = "",
    mediaId = "",
    seed = "",
    filename = "",
    mimeType = "",
    kind = "file",
    source = "",
    buffer,
  } = {}) {
    const owner = norm(ownerUserId);
    if (!owner || !Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    if (buffer.length > this.maxFileBytes) return null;
    const cleanCid = normCid(cid);
    const identitySeed =
      norm(seed) ||
      [norm(slotId), cleanCid, norm(mediaId) || norm(filename)].join("|");
    const assetId = userAssetIdFor(owner, identitySeed);
    if (!assetId) return null;

    const existing = this.getMeta(assetId);
    if (existing) {
      // Same logical asset: heal binding fields, keep original bytes/TTL.
      let changed = false;
      const heal = (key, value) => {
        if (value !== undefined && value !== "" && value !== -1 && existing[key] !== value) {
          existing[key] = value;
          changed = true;
        }
      };
      heal("slotId", norm(slotId));
      heal("cid", cleanCid);
      heal("mediaId", norm(mediaId));
      heal("slotKind", norm(slotKind));
      if (Number.isInteger(turnIndex) && turnIndex >= 0) heal("turnIndex", turnIndex);
      if (Number.isInteger(itemIndex) && itemIndex >= 0) heal("itemIndex", itemIndex);
      if (changed) {
        try { this._writeMeta(existing); } catch {}
      }
      return existing;
    }

    const now = this.nowFn();
    const meta = {
      assetId,
      ownerUserId: owner,
      slotId: norm(slotId),
      cid: cleanCid,
      turnIndex: Number.isInteger(turnIndex) ? turnIndex : -1,
      itemIndex: Number.isInteger(itemIndex) ? itemIndex : -1,
      slotKind: norm(slotKind),
      mediaId: norm(mediaId),
      filename: sanitizeMediaFilename(filename, "asset.bin"),
      mimeType: sanitizeMimeType(mimeType, "application/octet-stream"),
      kind: norm(kind).toLowerCase() || "file",
      source: norm(source),
      size: buffer.length,
      sha256: sha256Hex(buffer),
      createdAt: now,
      lastAccessAt: now,
      expiresAt: now + this.ttlMs,
    };
    const { bin } = this.pathsFor(owner, assetId);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    const tmpBin = `${bin}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpBin, buffer, { mode: 0o600 });
    fs.renameSync(tmpBin, bin);
    this._writeMeta(meta);
    this._enforceUserQuota(owner, assetId);
    return meta;
  }

  /** Bind an already-stored asset (e.g. an upload) to its conversation. */
  bindConversation(assetId, { cid = "", slotId = "", turnIndex = -1, itemIndex = -1, mediaId = "" } = {}) {
    const meta = this.getMeta(assetId);
    if (!meta) return null;
    const cleanCid = normCid(cid);
    if (cleanCid) meta.cid = cleanCid;
    if (norm(slotId)) meta.slotId = norm(slotId);
    if (Number.isInteger(turnIndex) && turnIndex >= 0) meta.turnIndex = turnIndex;
    if (Number.isInteger(itemIndex) && itemIndex >= 0) meta.itemIndex = itemIndex;
    if (norm(mediaId)) meta.mediaId = norm(mediaId);
    try { this._writeMeta(meta); } catch {}
    return meta;
  }

  _enforceUserQuota(ownerUserId, keepAssetId = "") {
    if (!Number.isFinite(this.maxBytesPerUser) || this.maxBytesPerUser <= 0) return 0;
    const mine = Array.from(this._ensureIndex().values())
      .filter((m) => m.ownerUserId === ownerUserId)
      .sort((a, b) => Number(a.lastAccessAt || a.createdAt || 0) - Number(b.lastAccessAt || b.createdAt || 0));
    let total = mine.reduce((sum, m) => sum + (Number(m.size) || 0), 0);
    let evicted = 0;
    for (const meta of mine) {
      if (total <= this.maxBytesPerUser) break;
      if (meta.assetId === keepAssetId) continue;
      total -= Number(meta.size) || 0;
      if (this.deleteEntry(meta)) evicted += 1;
    }
    return evicted;
  }

  /** Delete every expired asset. Returns count removed. */
  sweepExpired(now = this.nowFn()) {
    let removed = 0;
    for (const meta of Array.from(this._ensureIndex().values())) {
      if (this.isExpired(meta, now) && this.deleteEntry(meta)) removed += 1;
    }
    return removed;
  }

  /**
   * Purge all assets for a conversation (delete-conversation / upstream-404
   * self-heal). Matches either the local or upstream cid the caller passes;
   * call once per alias.
   */
  purgeConversation({ cid = "", ownerUserId = "" } = {}) {
    const cleanCid = normCid(cid);
    if (!cleanCid) return 0;
    let removed = 0;
    for (const meta of Array.from(this._ensureIndex().values())) {
      if (normCid(meta.cid) !== cleanCid) continue;
      if (ownerUserId && meta.ownerUserId !== norm(ownerUserId)) continue;
      if (this.deleteEntry(meta)) removed += 1;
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

let sharedStore = null;
export function getUserAssetStore() {
  if (!sharedStore) {
    sharedStore = new UserAssetStore();
    sharedStore.startSweep();
  }
  return sharedStore;
}

/** Test hook: replace/reset the shared instance. */
export function setUserAssetStoreForTests(store) {
  if (sharedStore) sharedStore.stopSweep();
  sharedStore = store || null;
  return sharedStore;
}

/**
 * Serve asset bytes with Range support. Non-media types (and any download)
 * are forced to Content-Disposition: attachment so HTML/SVG uploads can
 * never execute on the app origin.
 */
export function serveUserAsset(req, res, meta, buffer, { download = false } = {}) {
  const filename = sanitizeMediaFilename(meta?.filename, "asset.bin");
  const mimeType = sanitizeMimeType(meta?.mimeType, "application/octet-stream");
  const inlineSafe =
    !download &&
    /^(image\/(png|jpeg|gif|webp|avif)|video\/|audio\/|application\/pdf|text\/plain)/i.test(mimeType);
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, "_").replace(/["\\;]/g, "_").trim() || "asset.bin";
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Type", mimeType);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader(
    "Content-Disposition",
    `${inlineSafe ? "inline" : "attachment"}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
  );
  const method = String(req?.method || "GET").toUpperCase();
  const range = String(req?.headers?.range || "").trim();
  const rangeMatch = range.match(/^bytes=(\d*)-(\d*)$/);
  if (rangeMatch && (rangeMatch[1] !== "" || rangeMatch[2] !== "")) {
    let start;
    let end;
    if (rangeMatch[1] === "") {
      const suffix = Number(rangeMatch[2]);
      start = Math.max(0, buffer.length - suffix);
      end = buffer.length - 1;
    } else {
      start = Number(rangeMatch[1]);
      end = rangeMatch[2] === "" ? buffer.length - 1 : Math.min(Number(rangeMatch[2]), buffer.length - 1);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= buffer.length) {
      res.statusCode = 416;
      res.setHeader("Content-Range", `bytes */${buffer.length}`);
      res.end();
      return true;
    }
    res.statusCode = 206;
    res.setHeader("Content-Range", `bytes ${start}-${end}/${buffer.length}`);
    res.setHeader("Content-Length", String(end - start + 1));
    if (method === "HEAD") res.end();
    else res.end(buffer.subarray(start, end + 1));
    return true;
  }
  res.statusCode = 200;
  res.setHeader("Content-Length", String(buffer.length));
  if (method === "HEAD") res.end();
  else res.end(buffer);
  return true;
}
