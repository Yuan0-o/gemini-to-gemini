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
import {
  inferSlotKindFromMediaId,
  sanitizeMediaFilename,
  sanitizeMimeType,
} from "./relay-provider.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const USER_ASSET_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const USER_ASSET_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const USER_ASSET_MAX_BYTES_PER_USER = 2 * 1024 * 1024 * 1024;

function envPositiveInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

export const USER_UPLOAD_FILE_TTL_MS = envPositiveInt("USER_UPLOAD_FILE_TTL_MS", USER_ASSET_TTL_MS);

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
  return crypto.createHash("sha256").update(Buffer.isBuffer(seed) ? seed : String(seed ?? "")).digest("hex");
}

export function effectiveSlotKindOfMeta(meta) {
  if (!meta || typeof meta !== "object") return "";
  const sk = norm(meta.slotKind);
  if (sk === "userAttachment" || sk === "media" || sk === "generatedFile" || sk === "richCard") {
    return sk;
  }
  const src = norm(meta.source).toLowerCase();
  const mid = norm(meta.mediaId);
  if (src === "upload" || /^(?:upl|att)_/i.test(mid)) return "userAttachment";
  if (src === "generated-media" || /^med_/i.test(mid)) return "media";
  if (src === "generated-file" || /^(?:gf|gfile)_/i.test(mid)) return "generatedFile";
  return "";
}

export function matchesSlotKind(meta, expectedSlotKind = "") {
  const want = norm(expectedSlotKind);
  if (!want) return true;
  const actual = effectiveSlotKindOfMeta(meta);
  if (!actual) return false;
  if (want === "userAttachment") {
    return actual === "userAttachment" && norm(meta?.source).toLowerCase() !== "generated-media";
  }
  if (want === "media") {
    return (
      actual === "media" &&
      norm(meta?.source).toLowerCase() !== "upload" &&
      !/^(?:upl|att)_/i.test(norm(meta?.mediaId))
    );
  }
  return actual === want;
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
const GENERIC_ATTACHMENT_NAME_RE =
  /^(?:uploaded[-_ ]?image(?:\.[a-z0-9]+)?|attachment(?:\.[a-z0-9]+)?|asset(?:\.[a-z0-9]+)?|image(?:\.[a-z0-9]+)?|file(?:\.[a-z0-9]+)?)$/i;

export function isGenericAttachmentFilename(name = "") {
  const clean = norm(name);
  if (!clean) return true;
  return GENERIC_ATTACHMENT_NAME_RE.test(clean);
}

export class UserAssetStore {
  constructor({
    dir = defaultUserAssetDir(),
    ttlMs = envPositiveInt("USER_ASSET_TTL_MS", USER_ASSET_TTL_MS),
    uploadFileTtlMs = undefined,
    maxFileBytes = envPositiveInt("USER_ASSET_MAX_FILE_BYTES", USER_ASSET_MAX_FILE_BYTES),
    maxBytesPerUser = envPositiveInt("USER_ASSET_MAX_BYTES_PER_USER", USER_ASSET_MAX_BYTES_PER_USER),
    nowFn = () => Date.now(),
  } = {}) {
    this.dir = dir;
    this.ttlMs = ttlMs;
    this.uploadFileTtlMs =
      uploadFileTtlMs !== undefined
        ? Number(uploadFileTtlMs)
        : envPositiveInt("USER_UPLOAD_FILE_TTL_MS", ttlMs);
    this.maxFileBytes = maxFileBytes;
    this.maxBytesPerUser = maxBytesPerUser;
    this.nowFn = nowFn;
    this.sweepTimer = null;
    this.inFlight = new Map();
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
            const { bin } = this.pathsFor(meta.ownerUserId, meta.assetId);
            const hasBin = fs.existsSync(bin);
            meta.hasBytes = meta.hasBytes === false ? false : hasBin;
            this.index.set(meta.assetId, meta);
          }
        } catch {}
      }
    }
    // Self-heal poisoned generated-media entries whose SHA-256 matches a
    // userAttachment in the same conversation (RC2/RC3 artifact from <=0e73fb7).
    const groups = new Map();
    for (const meta of this.index.values()) {
      const cleanCid = normCid(meta.cid);
      if (!cleanCid) continue;
      const gKey = `${norm(meta.ownerUserId)}|${cleanCid}`;
      let list = groups.get(gKey);
      if (!list) {
        list = [];
        groups.set(gKey, list);
      }
      list.push(meta);
    }
    for (const group of groups.values()) {
      const uploadShas = new Set(
        group
          .filter((m) => matchesSlotKind(m, "userAttachment") && m.sha256)
          .map((m) => m.sha256)
      );
      if (uploadShas.size === 0) continue;
      for (const m of group) {
        if (matchesSlotKind(m, "media") && m.sha256 && uploadShas.has(m.sha256)) {
          this.deleteEntry(m);
        }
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

  /**
   * Evict payload bytes (.bin) from disk while retaining the tiny (~300 B)
   * metadata stub (.json, hasBytes: false) so post-30d / post-LRU requests
   * can transparently re-fetch from upstream ("delete as never").
   */
  evictBytes(meta, reason = "expired") {
    if (!meta?.assetId || !meta?.ownerUserId) return false;
    const { bin } = this.pathsFor(meta.ownerUserId, meta.assetId);
    let unlinked = false;
    try { fs.unlinkSync(bin); unlinked = true; } catch {}
    if (meta.hasBytes === false) return unlinked;
    meta.hasBytes = false;
    meta.evictedAt = this.nowFn();
    meta.evictReason = String(reason || "expired");
    try { this._writeMeta(meta); } catch {}
    return true;
  }

  /** Full permanent removal (conversation delete / tombstone purge). */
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

  /** Live meta for an asset id (hasBytes !== false && !expired), or null. */
  getMeta(assetId) {
    const id = norm(assetId);
    if (!ASSET_ID_RE.test(id)) return null;
    const meta = this._ensureIndex().get(id) || null;
    if (!meta) return null;
    if (meta.hasBytes === false) return null;
    if (this.isExpired(meta)) {
      this.evictBytes(meta, "expired");
      return null;
    }
    return meta;
  }

  /** Persisted byte-less metadata stub (hasBytes === false) for an asset id, or null. */
  getStubMeta(assetId) {
    const id = norm(assetId);
    if (!ASSET_ID_RE.test(id)) return null;
    const meta = this._ensureIndex().get(id) || null;
    if (!meta) return null;
    if (meta.hasBytes !== false) {
      if (this.isExpired(meta)) {
        this.evictBytes(meta, "expired");
      } else {
        return null;
      }
    }
    return meta.hasBytes === false ? meta : null;
  }

  /**
   * Find a live asset by conversation + stable media identity. Returns meta or
   * null; the caller MUST authorize (owner/admin/active share) before
   * serving, since this lookup is deliberately owner-agnostic so shared-read
   * viewers can reach the owner's stored bytes.
   */
  findByMedia({ cid = "", mediaId = "", slotId = "", slotKind = "" } = {}) {
    const cleanCid = normCid(cid);
    const mid = norm(mediaId);
    const sid = norm(slotId);
    const wantSk = inferSlotKindFromMediaId(mid, slotKind);
    if (!cleanCid || !mid) return null;
    for (const meta of Array.from(this._ensureIndex().values())) {
      if (normCid(meta.cid) !== cleanCid || norm(meta.mediaId) !== mid) continue;
      if (sid && meta.slotId && norm(meta.slotId) !== sid) continue;
      if (wantSk && !matchesSlotKind(meta, wantSk)) continue;
      if (meta.hasBytes === false) continue;
      if (this.isExpired(meta)) {
        this.evictBytes(meta, "expired");
        continue;
      }
      return meta;
    }
    return null;
  }

  /** Find a persisted byte-less stub by conversation + stable media identity. */
  findStubByMedia({ cid = "", mediaId = "", slotId = "", slotKind = "" } = {}) {
    const cleanCid = normCid(cid);
    const mid = norm(mediaId);
    const sid = norm(slotId);
    const wantSk = inferSlotKindFromMediaId(mid, slotKind);
    if (!cleanCid || !mid) return null;
    for (const meta of Array.from(this._ensureIndex().values())) {
      if (normCid(meta.cid) !== cleanCid || norm(meta.mediaId) !== mid) continue;
      if (sid && meta.slotId && norm(meta.slotId) !== sid) continue;
      if (wantSk && !matchesSlotKind(meta, wantSk)) continue;
      if (meta.hasBytes !== false) {
        if (this.isExpired(meta)) {
          this.evictBytes(meta, "expired");
        } else {
          continue;
        }
      }
      if (meta.hasBytes === false) return meta;
    }
    return null;
  }

  /** List all byte-less stubs for a conversation (lazily evicting expired live entries). */
  listStubsByConversation({ cid = "", slotId = "", ownerUserId = "" } = {}) {
    const cleanCid = normCid(cid);
    const sid = norm(slotId);
    const owner = norm(ownerUserId);
    if (!cleanCid) return [];
    const out = [];
    for (const meta of Array.from(this._ensureIndex().values())) {
      if (normCid(meta.cid) !== cleanCid) continue;
      if (sid && meta.slotId && norm(meta.slotId) !== sid) continue;
      if (owner && norm(meta.ownerUserId) !== owner) continue;
      if (meta.hasBytes !== false) {
        if (this.isExpired(meta)) this.evictBytes(meta, "expired");
        else continue;
      }
      if (meta.hasBytes === false) out.push(meta);
    }
    return out;
  }

  /**
   * List durable assets (live and optionally byte-less stubs) for a conversation
   * and optional turnIndex/slotKind, sorted deterministically by (turnIndex, itemIndex, createdAt).
   */
  listForConversationTurn({
    cid = "",
    slotId = "",
    ownerUserId = "",
    slotKind = "userAttachment",
    turnIndex = -1,
    includeStubs = true,
  } = {}) {
    const cleanCid = normCid(cid);
    const sid = norm(slotId);
    const owner = norm(ownerUserId);
    const sk = norm(slotKind);
    const wantTurn = Number.isInteger(Number(turnIndex)) && Number(turnIndex) >= 0 ? Number(turnIndex) : -1;
    if (!cleanCid) return [];
    const out = [];
    for (const meta of Array.from(this._ensureIndex().values())) {
      if (normCid(meta.cid) !== cleanCid) continue;
      if (sid && meta.slotId && norm(meta.slotId) !== sid) continue;
      if (owner && norm(meta.ownerUserId) !== owner) continue;
      if (sk && !matchesSlotKind(meta, sk)) continue;
      if (wantTurn >= 0 && Number(meta.turnIndex) !== wantTurn) continue;
      if (meta.hasBytes !== false && this.isExpired(meta)) {
        this.evictBytes(meta, "expired");
      }
      if (!includeStubs && meta.hasBytes === false) continue;
      out.push(meta);
    }
    out.sort((a, b) => {
      const ta = Number.isInteger(a.turnIndex) ? a.turnIndex : 999999;
      const tb = Number.isInteger(b.turnIndex) ? b.turnIndex : 999999;
      if (ta !== tb) return ta - tb;
      const ia = Number.isInteger(a.itemIndex) ? a.itemIndex : 999999;
      const ib = Number.isInteger(b.itemIndex) ? b.itemIndex : 999999;
      if (ia !== ib) return ia - ib;
      return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
    });
    return out;
  }

  /**
   * Coordinate-based lookup for user-uploaded attachments when upstream DOM
   * rotated `mediaId` (`att_...` instead of `upl_...`) or replaced the original
   * filename with generic `"uploaded-image.png"`.
   *
   * Priority:
   * 1. Exact `assetId` or `(cid, mediaId)` (live or stub)
   * 2. Exact `(cid, slotKind="userAttachment", turnIndex, filename)` (non-generic filename)
   * 3. Exact `(cid, slotKind="userAttachment", turnIndex, kind, kindOrdinal)`
   * 4. Exact `(cid, slotKind="userAttachment", turnIndex, itemIndex)`
   */
  findUserAttachment({
    cid = "",
    slotId = "",
    ownerUserId = "",
    turnIndex = -1,
    kind = "",
    kindOrdinal = -1,
    itemIndex = -1,
    filename = "",
    mediaId = "",
    assetId = "",
    includeStubs = true,
    allowConversationWideSingleFallback = false,
  } = {}) {
    const cleanMid = norm(mediaId);
    if (/^(?:med|gf|gfile)_/i.test(cleanMid)) return null;

    const cleanAssetId = norm(assetId);
    if (cleanAssetId) {
      const live = this.getMeta(cleanAssetId);
      if (live && matchesSlotKind(live, "userAttachment")) return live;
      if (includeStubs) {
        const stub = this.getStubMeta(cleanAssetId);
        if (stub && matchesSlotKind(stub, "userAttachment")) return stub;
      }
    }

    const cleanCid = normCid(cid);
    if (!cleanCid) return null;

    if (cleanMid) {
      const live = this.findByMedia({ cid: cleanCid, mediaId: cleanMid, slotId, slotKind: "userAttachment" });
      if (live && matchesSlotKind(live, "userAttachment")) return live;
      if (includeStubs) {
        const stub = this.findStubByMedia({ cid: cleanCid, mediaId: cleanMid, slotId, slotKind: "userAttachment" });
        if (stub && matchesSlotKind(stub, "userAttachment")) return stub;
      }
    }

    const wantTurn = Number.isInteger(Number(turnIndex)) && Number(turnIndex) >= 0 ? Number(turnIndex) : -1;
    let candidates = this.listForConversationTurn({
      cid: cleanCid,
      slotId,
      ownerUserId,
      slotKind: "userAttachment",
      turnIndex: wantTurn,
      includeStubs,
    });
    if (candidates.length === 0 && wantTurn >= 0) {
      // Legacy records persisted before turnIndex tracking carry turnIndex === -1.
      candidates = this.listForConversationTurn({
        cid: cleanCid,
        slotId,
        ownerUserId,
        slotKind: "userAttachment",
        turnIndex: -1,
        includeStubs,
      }).filter((m) => Number(m.turnIndex) < 0);
    }
    if (candidates.length === 0) return null;

    const cleanName = norm(filename);
    const cleanNameLower = cleanName.toLowerCase();
    const cleanKind = norm(kind).toLowerCase();
    const wantKindOrd = Number.isInteger(Number(kindOrdinal)) && Number(kindOrdinal) >= 0 ? Number(kindOrdinal) : -1;
    const wantItemIdx = Number.isInteger(Number(itemIndex)) && Number(itemIndex) >= 0 ? Number(itemIndex) : -1;

    // 2. Non-generic exact filename
    if (cleanName && !isGenericAttachmentFilename(cleanName)) {
      const byName = candidates.find(
        (m) =>
          norm(m.filename).toLowerCase() === cleanNameLower &&
          (!cleanKind || norm(m.kind).toLowerCase() === cleanKind)
      );
      if (byName) return byName;
      const byNameAnyKind = candidates.find((m) => norm(m.filename).toLowerCase() === cleanNameLower);
      if (byNameAnyKind) return byNameAnyKind;
    }

    // 3. Exact (kind, kindOrdinal)
    if (cleanKind && wantKindOrd >= 0) {
      const byKindOrd = candidates.find(
        (m) => norm(m.kind).toLowerCase() === cleanKind && Number(m.kindOrdinal) === wantKindOrd
      );
      if (byKindOrd) return byKindOrd;
    }

    // 4. Exact itemIndex
    if (wantItemIdx >= 0) {
      const byItemIdx = candidates.find((m) => Number(m.itemIndex) === wantItemIdx);
      if (byItemIdx) return byItemIdx;
    }

    // 5. Turnless single-item fallback ONLY when caller verified userAttachment role
    if (
      allowConversationWideSingleFallback === true &&
      wantTurn < 0 &&
      wantKindOrd < 0 &&
      wantItemIdx < 0 &&
      cleanKind &&
      (/^(?:upl|att)_/i.test(cleanMid) || cleanAssetId !== "")
    ) {
      const sameKind = candidates.filter((m) => norm(m.kind).toLowerCase() === cleanKind);
      if (sameKind.length === 1) return sameKind[0];
    }

    return null;
  }

  /**
   * Symmetric coordinate-based lookup strictly for model-generated media
   * (`slotKind: "media"`). Never scans across turns and never touches `userAttachment`.
   */
  findGeneratedMedia({
    cid = "",
    slotId = "",
    ownerUserId = "",
    turnIndex = -1,
    kind = "",
    kindOrdinal = -1,
    itemIndex = -1,
    mediaId = "",
    assetId = "",
    includeStubs = true,
  } = {}) {
    const cleanMid = norm(mediaId);
    if (/^(?:upl|att|gf|gfile)_/i.test(cleanMid)) return null;

    const cleanAssetId = norm(assetId);
    if (cleanAssetId) {
      const live = this.getMeta(cleanAssetId);
      if (live && matchesSlotKind(live, "media")) return live;
      if (includeStubs) {
        const stub = this.getStubMeta(cleanAssetId);
        if (stub && matchesSlotKind(stub, "media")) return stub;
      }
    }

    const cleanCid = normCid(cid);
    if (!cleanCid) return null;

    if (cleanMid) {
      const live = this.findByMedia({ cid: cleanCid, mediaId: cleanMid, slotId, slotKind: "media" });
      if (live && matchesSlotKind(live, "media")) return live;
      if (includeStubs) {
        const stub = this.findStubByMedia({ cid: cleanCid, mediaId: cleanMid, slotId, slotKind: "media" });
        if (stub && matchesSlotKind(stub, "media")) return stub;
      }
    }

    const wantTurn = Number.isInteger(Number(turnIndex)) && Number(turnIndex) >= 0 ? Number(turnIndex) : -1;
    if (wantTurn < 0) return null;

    const candidates = this.listForConversationTurn({
      cid: cleanCid,
      slotId,
      ownerUserId,
      slotKind: "media",
      turnIndex: wantTurn,
      includeStubs,
    });
    if (candidates.length === 0) return null;

    const cleanKind = norm(kind).toLowerCase();
    const wantKindOrd = Number.isInteger(Number(kindOrdinal)) && Number(kindOrdinal) >= 0 ? Number(kindOrdinal) : -1;
    const wantItemIdx = Number.isInteger(Number(itemIndex)) && Number(itemIndex) >= 0 ? Number(itemIndex) : -1;

    if (cleanKind && wantKindOrd >= 0) {
      const byKindOrd = candidates.find(
        (m) => norm(m.kind).toLowerCase() === cleanKind && Number(m.kindOrdinal) === wantKindOrd
      );
      if (byKindOrd) return byKindOrd;
    }

    if (wantItemIdx >= 0) {
      const byItemIdx = candidates.find(
        (m) => Number(m.itemIndex) === wantItemIdx && (!cleanKind || norm(m.kind).toLowerCase() === cleanKind)
      );
      if (byItemIdx) return byItemIdx;
    }

    if (wantKindOrd < 0 && wantItemIdx < 0 && cleanKind) {
      const sameKindInTurn = candidates.filter((m) => norm(m.kind).toLowerCase() === cleanKind);
      if (sameKindInTurn.length === 1) return sameKindInTurn[0];
    }

    return null;
  }

  /**
   * Delete generated-media (`slotKind === "media"`) entries on a specific model
   * turn (regenerate / modify) or from `minTurnIndex` onward (edit user turn),
   * never touching `userAttachment` entries.
   */
  purgeGeneratedMediaFromTurn({
    cid = "",
    slotId = "",
    ownerUserId = "",
    minTurnIndex = 0,
    exactTurnIndex = -1,
  } = {}) {
    const cleanCid = normCid(cid);
    if (!cleanCid) return 0;
    const sid = norm(slotId);
    const owner = norm(ownerUserId);
    const exact = Number.isInteger(Number(exactTurnIndex)) && Number(exactTurnIndex) >= 0 ? Number(exactTurnIndex) : -1;
    const minTurn = Number.isInteger(Number(minTurnIndex)) && Number(minTurnIndex) >= 0 ? Number(minTurnIndex) : 0;
    let removed = 0;
    for (const meta of Array.from(this._ensureIndex().values())) {
      if (normCid(meta.cid) !== cleanCid) continue;
      if (sid && meta.slotId && norm(meta.slotId) !== sid) continue;
      if (owner && norm(meta.ownerUserId) !== owner) continue;
      if (!matchesSlotKind(meta, "media")) continue;
      const tIdx = Number(meta.turnIndex);
      if (!Number.isInteger(tIdx) || tIdx < 0) continue;
      const matchesTurn = exact >= 0 ? tIdx === exact : tIdx >= minTurn;
      if (matchesTurn && this.deleteEntry(meta)) removed += 1;
    }
    return removed;
  }

  /** Read bytes for a meta previously returned by getMeta/findByMedia. */
  readBuffer(meta) {
    if (!meta?.assetId || !meta?.ownerUserId || meta.hasBytes === false) return null;
    if (this.isExpired(meta)) {
      this.evictBytes(meta, "expired");
      return null;
    }
    try {
      const buffer = fs.readFileSync(this.pathsFor(meta.ownerUserId, meta.assetId).bin);
      if (!buffer.length) {
        this.evictBytes(meta, "missing_bytes");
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
      this.evictBytes(meta, "missing_bytes");
      return null;
    }
  }

  /**
   * Cache-or-rehydrate with per-assetId in-flight dedupe (matching
   * GeneratedFileCache.ensure). Returns { meta, buffer, cached } or null.
   */
  async ensureBytes(assetId, fetcher) {
    const id = norm(assetId);
    if (!ASSET_ID_RE.test(id)) return null;
    const live = this.getMeta(id);
    if (live) {
      const buffer = this.readBuffer(live);
      if (buffer) return { meta: live, buffer, cached: true };
    }
    if (this.inFlight.has(id)) return this.inFlight.get(id);
    const promise = (async () => {
      try {
        return await fetcher();
      } finally {
        this.inFlight.delete(id);
      }
    })();
    this.inFlight.set(id, promise);
    return promise;
  }

  /**
   * Persist bytes. Identity seed defaults to slot|cid|mediaId; uploads pass
   * their uploadId so the assetId is known before the cid exists, then bind
   * the conversation afterwards. Re-put of an unexpired asset refreshes
   * binding metadata but never resets the TTL countdown. Re-put over an
   * expired/evicted byte-less stub inherits coordinates and grants a fresh
   * 30-day window. Returns meta or null when empty/oversized/unowned.
   */
  put({
    ownerUserId = "",
    slotId = "",
    cid = "",
    turnIndex = -1,
    itemIndex = -1,
    kindOrdinal = -1,
    slotKind = "",
    mediaId = "",
    seed = "",
    assetId: explicitAssetId = "",
    filename = "",
    mimeType = "",
    kind = "",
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
    const assetId =
      ASSET_ID_RE.test(norm(explicitAssetId))
        ? norm(explicitAssetId)
        : userAssetIdFor(owner, identitySeed);
    if (!assetId) return null;

    const incomingSha = sha256Hex(buffer);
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
      if (Number.isInteger(kindOrdinal) && kindOrdinal >= 0) heal("kindOrdinal", kindOrdinal);
      if (changed) {
        try { this._writeMeta(existing); } catch {}
      }
      if (matchesSlotKind(existing, "userAttachment") && normCid(existing.cid) && existing.sha256) {
        const boundCid = normCid(existing.cid);
        for (const m of Array.from(this._ensureIndex().values())) {
          if (
            m.assetId !== existing.assetId &&
            normCid(m.cid) === boundCid &&
            (!m.ownerUserId || m.ownerUserId === owner) &&
            matchesSlotKind(m, "media") &&
            m.sha256 === existing.sha256
          ) {
            this.deleteEntry(m);
          }
        }
      }
      return existing;
    }

    // If re-populating a byte-less stub, inherit any coordinates omitted by caller.
    const stub = this.getStubMeta(assetId);
    const pickStr = (val, fallback) => norm(val) || norm(fallback);
    const pickNonNeg = (val, fallback) =>
      Number.isInteger(val) && val >= 0
        ? val
        : Number.isInteger(fallback) && fallback >= 0
          ? fallback
          : -1;

    const resolvedSource = pickStr(source, stub?.source);
    const resolvedSlotKind =
      pickStr(slotKind, stub?.slotKind) ||
      inferSlotKindFromMediaId(pickStr(mediaId, stub?.mediaId)) ||
      (resolvedSource === "upload" ? "userAttachment" : resolvedSource === "generated-media" ? "media" : "");
    const resolvedCid = cleanCid || normCid(stub?.cid);

    // Poisoning guard: generated media in a conversation must NEVER have the
    // exact byte hash of a userAttachment upload in the same conversation.
    if (resolvedSlotKind === "media" && resolvedCid) {
      for (const existingUpload of this._ensureIndex().values()) {
        if (
          normCid(existingUpload.cid) === resolvedCid &&
          (!existingUpload.ownerUserId || existingUpload.ownerUserId === owner) &&
          matchesSlotKind(existingUpload, "userAttachment") &&
          existingUpload.sha256 === incomingSha
        ) {
          return null;
        }
      }
    } else if (resolvedSlotKind === "userAttachment" && resolvedCid) {
      for (const m of Array.from(this._ensureIndex().values())) {
        if (
          normCid(m.cid) === resolvedCid &&
          (!m.ownerUserId || m.ownerUserId === owner) &&
          matchesSlotKind(m, "media") &&
          m.sha256 === incomingSha
        ) {
          this.deleteEntry(m);
        }
      }
    }

    const resolvedKind = (pickStr(kind, stub?.kind) || "file").toLowerCase();
    const resolvedFilename = sanitizeMediaFilename(
      filename || stub?.filename,
      "asset.bin"
    );
    const resolvedMimeType = sanitizeMimeType(
      mimeType || stub?.mimeType,
      "application/octet-stream"
    );
    const effectiveTtlMs =
      resolvedSource === "upload" && resolvedKind === "file"
        ? this.uploadFileTtlMs
        : this.ttlMs;

    const now = this.nowFn();
    const meta = {
      assetId,
      ownerUserId: owner,
      slotId: pickStr(slotId, stub?.slotId),
      cid: resolvedCid,
      turnIndex: pickNonNeg(turnIndex, stub?.turnIndex),
      itemIndex: pickNonNeg(itemIndex, stub?.itemIndex),
      kindOrdinal: pickNonNeg(kindOrdinal, stub?.kindOrdinal),
      slotKind: resolvedSlotKind,
      mediaId: pickStr(mediaId, stub?.mediaId),
      filename: resolvedFilename,
      mimeType: resolvedMimeType,
      kind: resolvedKind,
      source: resolvedSource,
      size: buffer.length,
      sha256: incomingSha,
      hasBytes: true,
      createdAt: now,
      lastAccessAt: now,
      expiresAt: Number.isFinite(effectiveTtlMs) && effectiveTtlMs > 0
        ? now + effectiveTtlMs
        : Number.MAX_SAFE_INTEGER,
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

  /** Bind an already-stored asset (live or stub) to its conversation. */
  bindConversation(
    assetId,
    { cid = "", slotId = "", turnIndex = -1, itemIndex = -1, kindOrdinal = -1, mediaId = "" } = {}
  ) {
    const meta = this.getMeta(assetId) || this.getStubMeta(assetId);
    if (!meta) return null;
    const cleanCid = normCid(cid);
    if (cleanCid) meta.cid = cleanCid;
    if (norm(slotId)) meta.slotId = norm(slotId);
    if (Number.isInteger(turnIndex) && turnIndex >= 0) meta.turnIndex = turnIndex;
    if (Number.isInteger(itemIndex) && itemIndex >= 0) meta.itemIndex = itemIndex;
    if (Number.isInteger(kindOrdinal) && kindOrdinal >= 0) meta.kindOrdinal = kindOrdinal;
    if (norm(mediaId)) meta.mediaId = norm(mediaId);
    try { this._writeMeta(meta); } catch {}
    if (matchesSlotKind(meta, "userAttachment") && cleanCid && meta.sha256) {
      for (const m of Array.from(this._ensureIndex().values())) {
        if (
          m.assetId !== meta.assetId &&
          normCid(m.cid) === cleanCid &&
          (!m.ownerUserId || m.ownerUserId === meta.ownerUserId) &&
          matchesSlotKind(m, "media") &&
          m.sha256 === meta.sha256
        ) {
          this.deleteEntry(m);
        }
      }
    }
    return meta;
  }

  _enforceUserQuota(ownerUserId, keepAssetId = "") {
    if (!Number.isFinite(this.maxBytesPerUser) || this.maxBytesPerUser <= 0) return 0;
    const mine = Array.from(this._ensureIndex().values())
      .filter((m) => m.ownerUserId === ownerUserId && m.hasBytes !== false)
      .sort((a, b) => Number(a.lastAccessAt || a.createdAt || 0) - Number(b.lastAccessAt || b.createdAt || 0));
    let total = mine.reduce((sum, m) => sum + (Number(m.size) || 0), 0);
    let evicted = 0;
    for (const meta of mine) {
      if (total <= this.maxBytesPerUser) break;
      if (meta.assetId === keepAssetId) continue;
      total -= Number(meta.size) || 0;
      if (this.evictBytes(meta, "lru_quota")) evicted += 1;
    }
    return evicted;
  }

  /** Evict bytes (.bin) for every expired live asset, keeping stubs. Returns count evicted. */
  sweepExpired(now = this.nowFn()) {
    let removed = 0;
    for (const meta of Array.from(this._ensureIndex().values())) {
      if (meta.hasBytes !== false && this.isExpired(meta, now) && this.evictBytes(meta, "expired")) {
        removed += 1;
      }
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
