/**
 * Non-blocking automatic draft store (M07 Frontend-Core).
 * - Stores unsent text, pending-attachment metadata, and unsynced canvas edits in sessionStorage,
 *   keyed by platform account + cid (`gem_draft_v2:<userId>:new` /
 *   `gem_draft_v2:<userId>:cid:<cid>`), so drafts never cross accounts on a
 *   shared device. Legacy unscoped `gem_draft_v1:*` keys are deleted, never
 *   migrated (they may belong to a previous account).
 * - Temporary chats are strictly excluded: never persisted, cleared on leave.
 * - Attachment fields are allowlist-sanitized: no file contents, Blobs, Base64, or dataUrls ever enter browser storage.
 * - Never registers any page-leave interception listener.
 */

export const DRAFT_STORAGE_PREFIX = "gem_draft_v2:";
export const LEGACY_DRAFT_STORAGE_PREFIX = "gem_draft_v1:";
export const NEW_CHAT_DRAFT_SUFFIX = "new";
export const DRAFT_SCHEMA_VERSION = 2;
// Bucket used only before an account is bound (unit tests / pre-auth);
// the workspace always binds the signed-in user first, and logout purges
// every bucket including this one.
export const LOCAL_DRAFT_USER_ID = "__local__";

export function buildDraftStorageKey(userId, cid = "") {
  const uid = encodeURIComponent(String(userId ?? "").trim() || LOCAL_DRAFT_USER_ID);
  const normalized = String(cid ?? "").trim();
  return normalized
    ? `${DRAFT_STORAGE_PREFIX}${uid}:cid:${encodeURIComponent(normalized)}`
    : `${DRAFT_STORAGE_PREFIX}${uid}:${NEW_CHAT_DRAFT_SUFFIX}`;
}

const TEMP_CID_RE = /^temp[:_-]/i;

const ATTACHMENT_ALLOWED_FIELDS = Object.freeze([
  "uploadId",
  "uploadPath",
  "name",
  "mimeType",
  "size",
  "status",
  "mediaId",
  "streamUrl",
  "kind",
  "error",
  "uploadStage",
]);

export function createEmptyDraft(cid = "") {
  return {
    version: DRAFT_SCHEMA_VERSION,
    cid: String(cid ?? "").trim(),
    text: "",
    attachments: [],
    canvasEdits: {},
    updatedAt: 0,
  };
}

export function isTemporaryChatId(cid, isTemporary = false) {
  if (isTemporary === true) return true;
  const normalized = String(cid ?? "").trim();
  if (!normalized) return false;
  return TEMP_CID_RE.test(normalized);
}

function sanitizeAttachment(raw) {
  if (!raw || typeof raw !== "object") return null;
  const clean = {};
  for (const field of ATTACHMENT_ALLOWED_FIELDS) {
    if (raw[field] === undefined || raw[field] === null) continue;
    if (field === "size") {
      const n = Number(raw.size);
      clean.size = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
    } else if (typeof raw[field] === "string" || typeof raw[field] === "number" || typeof raw[field] === "boolean") {
      clean[field] = String(raw[field]);
    }
  }
  if (!clean.uploadId && !clean.mediaId && !clean.name) return null;
  return clean;
}

export const MAX_DRAFT_ATTACHMENTS = 10;
const VALID_UPLOAD_BATCH_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;

function sanitizeUploadBatchId(raw) {
  const s = String(raw ?? "").trim();
  return VALID_UPLOAD_BATCH_ID_RE.test(s) ? s : "";
}

function sanitizeAttachmentsList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const clean = sanitizeAttachment(item);
    if (clean) out.push(clean);
    if (out.length >= MAX_DRAFT_ATTACHMENTS) break;
  }
  return out;
}

function sanitizeCanvasEditEntry(canvasId, raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.canvasId ?? canvasId ?? "").trim();
  if (!id) return null;
  const content = String(raw.content ?? "");
  const upstreamContent = String(raw.upstreamContent ?? "");
  if (content === upstreamContent) return null;
  return {
    canvasId: id,
    title: String(raw.title ?? ""),
    language: String(raw.language ?? ""),
    kind: String(raw.kind ?? "document"),
    content,
    upstreamContent,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
  };
}

function sanitizeCanvasEditsMap(map) {
  const out = {};
  if (!map || typeof map !== "object" || Array.isArray(map)) return out;
  for (const key of Object.keys(map)) {
    const clean = sanitizeCanvasEditEntry(key, map[key]);
    if (clean) {
      out[clean.canvasId] = clean;
    }
  }
  return out;
}

function isDraftEmpty(draft) {
  if (!draft) return true;
  const hasText = typeof draft.text === "string" && draft.text.length > 0;
  const hasAttachments = Array.isArray(draft.attachments) && draft.attachments.length > 0;
  const hasCanvas =
    draft.canvasEdits &&
    typeof draft.canvasEdits === "object" &&
    Object.keys(draft.canvasEdits).length > 0;
  return !hasText && !hasAttachments && !hasCanvas;
}

function createMemoryStorageAdapter() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(index) {
      const keys = Array.from(map.keys());
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(String(key), String(value));
    },
    removeItem(key) {
      map.delete(String(key));
    },
  };
}

function resolveSessionStorage(injectedStorage) {
  if (
    injectedStorage &&
    typeof injectedStorage.getItem === "function" &&
    typeof injectedStorage.setItem === "function" &&
    typeof injectedStorage.removeItem === "function"
  ) {
    return injectedStorage;
  }
  try {
    const ss = globalThis.sessionStorage;
    if (ss && typeof ss.getItem === "function" && typeof ss.setItem === "function") {
      return ss;
    }
  } catch {
    // Fall back to in-memory storage in private mode or non-browser environments
  }
  return createMemoryStorageAdapter();
}

export function createDraftStore({ storage = null, keyPrefix = DRAFT_STORAGE_PREFIX, userId = "" } = {}) {
  let activeUserId = String(userId ?? "").trim();
  const primaryStorage = resolveSessionStorage(storage);
  const fallbackStorage = createMemoryStorageAdapter();
  const deletedKeys = new Set();
  const temporaryIds = new Set();

  function flushPendingPrimaryDeletes() {
    if (deletedKeys.size === 0) return;
    for (const k of Array.from(deletedKeys)) {
      try {
        primaryStorage.removeItem(k);
        deletedKeys.delete(k);
      } catch {
        // Keep tombstone until primary storage becomes writable/accessible again
      }
    }
  }

  function safeGetItem(key) {
    const k = String(key);
    if (deletedKeys.has(k)) return null;
    const fb = fallbackStorage.getItem(k);
    if (fb !== null) return fb;
    try {
      return primaryStorage.getItem(k);
    } catch {
      return null;
    }
  }

  function safeSetItem(key, value) {
    const k = String(key);
    const v = String(value);
    deletedKeys.delete(k);
    try {
      primaryStorage.setItem(k, v);
      // Primary succeeded: remove any stale fallback shadow for this key and flush tombstones
      fallbackStorage.removeItem(k);
      flushPendingPrimaryDeletes();
    } catch {
      // Per-key fallback: NEVER switch globally so other drafts in primaryStorage remain readable!
      // Best-effort remove stale copy of THIS key from primaryStorage so old content won't survive reload.
      try {
        primaryStorage.removeItem(k);
      } catch {
        // ignore if primary remove also fails
      }
      fallbackStorage.setItem(k, v);
    }
  }

  function safeRemoveItem(key) {
    const k = String(key);
    fallbackStorage.removeItem(k);
    try {
      primaryStorage.removeItem(k);
      deletedKeys.delete(k);
    } catch {
      deletedKeys.add(k);
    }
  }

  function listMatchingKeys(prefixes = [keyPrefix]) {
    const wanted = (Array.isArray(prefixes) ? prefixes : [prefixes]).filter(Boolean);
    const matches = (k) =>
      typeof k === "string" && wanted.some((prefix) => k.startsWith(prefix)) && !deletedKeys.has(k);
    const seen = new Set();
    try {
      if (typeof primaryStorage.length === "number" && typeof primaryStorage.key === "function") {
        for (let i = 0; i < primaryStorage.length; i += 1) {
          const k = primaryStorage.key(i);
          if (matches(k)) seen.add(k);
        }
      } else if (typeof Object.keys === "function") {
        for (const k of Object.keys(primaryStorage)) {
          if (matches(k)) seen.add(k);
        }
      }
    } catch {
      // Fallback keys still enumerated below
    }
    for (let i = 0; i < fallbackStorage.length; i += 1) {
      const k = fallbackStorage.key(i);
      if (matches(k)) seen.add(k);
    }
    return Array.from(seen);
  }

  function activeUserKeyPrefix() {
    const uid = encodeURIComponent(activeUserId || LOCAL_DRAFT_USER_ID);
    return `${keyPrefix}${uid}:`;
  }

  function purgeLegacyDraftKeys() {
    for (const k of listMatchingKeys([LEGACY_DRAFT_STORAGE_PREFIX])) {
      safeRemoveItem(k);
    }
  }

  /** Bind drafts to a platform account; legacy unscoped drafts are deleted. */
  function setActiveUser(nextUserId) {
    activeUserId = String(nextUserId ?? "").trim();
    purgeLegacyDraftKeys();
    return activeUserId;
  }

  function getActiveUser() {
    return activeUserId;
  }

  function normalizeCid(cid) {
    return String(cid ?? "").trim();
  }

  function getStorageKey(cid = "") {
    const normalized = normalizeCid(cid);
    if (!normalized) {
      return `${activeUserKeyPrefix()}${NEW_CHAT_DRAFT_SUFFIX}`;
    }
    return `${activeUserKeyPrefix()}cid:${encodeURIComponent(normalized)}`;
  }

  function checkTemporary(cid, opts = {}) {
    const normalized = normalizeCid(cid);
    if (isTemporaryChatId(normalized, Boolean(opts?.isTemporary))) return true;
    if (normalized && temporaryIds.has(normalized)) return true;
    return false;
  }

  function markTemporary(tempId) {
    const normalized = normalizeCid(tempId);
    if (!normalized) return;
    temporaryIds.add(normalized);
    safeRemoveItem(getStorageKey(normalized));
  }

  function loadDraft(cid = "", opts = {}) {
    const normalized = normalizeCid(cid);
    if (checkTemporary(normalized, opts)) {
      return createEmptyDraft(normalized);
    }
    const key = getStorageKey(normalized);
    const raw = safeGetItem(key);
    if (!raw) {
      return createEmptyDraft(normalized);
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") {
        safeRemoveItem(key);
        return createEmptyDraft(normalized);
      }
      return {
        version: DRAFT_SCHEMA_VERSION,
        cid: normalized,
        text: typeof parsed.text === "string" ? parsed.text : "",
        attachments: sanitizeAttachmentsList(parsed.attachments),
        canvasEdits: sanitizeCanvasEditsMap(parsed.canvasEdits),
        uploadBatchId: sanitizeUploadBatchId(parsed.uploadBatchId),
        updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : 0,
      };
    } catch {
      safeRemoveItem(key);
      return createEmptyDraft(normalized);
    }
  }

  function saveDraft(cid = "", patch = {}, opts = {}) {
    const normalized = normalizeCid(cid);
    const key = getStorageKey(normalized);

    if (checkTemporary(normalized, opts)) {
      safeRemoveItem(key);
      return {
        saved: false,
        skippedTemporary: true,
        removedEmpty: false,
        draft: createEmptyDraft(normalized),
      };
    }

    const current = loadDraft(normalized, opts);
    const safePatch = patch && typeof patch === "object" ? patch : {};
    const nextDraft = {
      version: DRAFT_SCHEMA_VERSION,
      cid: normalized,
      text: safePatch.text !== undefined ? String(safePatch.text ?? "") : current.text,
      attachments:
        safePatch.attachments !== undefined
          ? sanitizeAttachmentsList(safePatch.attachments)
          : current.attachments,
      canvasEdits:
        safePatch.canvasEdits !== undefined
          ? sanitizeCanvasEditsMap(safePatch.canvasEdits)
          : current.canvasEdits,
      uploadBatchId:
        safePatch.uploadBatchId !== undefined
          ? sanitizeUploadBatchId(safePatch.uploadBatchId)
          : sanitizeUploadBatchId(current.uploadBatchId),
      updatedAt: Date.now(),
    };

    if (isDraftEmpty(nextDraft)) {
      safeRemoveItem(key);
      return {
        saved: false,
        skippedTemporary: false,
        removedEmpty: true,
        draft: createEmptyDraft(normalized),
      };
    }

    safeSetItem(key, JSON.stringify(nextDraft));
    return {
      saved: true,
      skippedTemporary: false,
      removedEmpty: false,
      draft: nextDraft,
    };
  }

  function saveInputText(cid, text, opts = {}) {
    return saveDraft(cid, { text: String(text ?? "") }, opts);
  }

  function saveAttachments(cid, attachments, opts = {}) {
    return saveDraft(cid, { attachments: Array.isArray(attachments) ? attachments : [] }, opts);
  }

  function saveCanvasDraft(cid, canvasEdit, opts = {}) {
    const normalized = normalizeCid(cid);
    if (checkTemporary(normalized, opts)) {
      safeRemoveItem(getStorageKey(normalized));
      return {
        saved: false,
        skippedTemporary: true,
        removedEmpty: false,
        draft: createEmptyDraft(normalized),
      };
    }
    if (!canvasEdit || typeof canvasEdit !== "object") {
      return {
        saved: false,
        skippedTemporary: false,
        removedEmpty: false,
        draft: loadDraft(normalized, opts),
      };
    }
    const canvasId = String(canvasEdit.canvasId ?? "").trim();
    if (!canvasId) {
      return {
        saved: false,
        skippedTemporary: false,
        removedEmpty: false,
        draft: loadDraft(normalized, opts),
      };
    }
    const current = loadDraft(normalized, opts);
    const nextCanvasEdits = { ...current.canvasEdits };
    const sanitized = sanitizeCanvasEditEntry(canvasId, canvasEdit);
    if (sanitized) {
      nextCanvasEdits[canvasId] = sanitized;
    } else {
      delete nextCanvasEdits[canvasId];
    }
    return saveDraft(normalized, { canvasEdits: nextCanvasEdits }, opts);
  }

  function getCanvasDraft(cid, canvasId, opts = {}) {
    const id = String(canvasId ?? "").trim();
    if (!id) return null;
    const draft = loadDraft(cid, opts);
    return draft.canvasEdits[id] ? { ...draft.canvasEdits[id] } : null;
  }

  function hasUnsyncedCanvasEdit(cid, canvasId = null, opts = {}) {
    const draft = loadDraft(cid, opts);
    if (canvasId !== null && canvasId !== undefined && String(canvasId).trim() !== "") {
      return Boolean(draft.canvasEdits[String(canvasId).trim()]);
    }
    return Object.keys(draft.canvasEdits).length > 0;
  }

  function discardCanvasDraft(cid, canvasId = null, opts = {}) {
    const normalized = normalizeCid(cid);
    if (checkTemporary(normalized, opts)) {
      safeRemoveItem(getStorageKey(normalized));
      return { discarded: false, draft: createEmptyDraft(normalized) };
    }
    const current = loadDraft(normalized, opts);
    const nextCanvasEdits = { ...current.canvasEdits };
    let discarded = false;
    if (canvasId !== null && canvasId !== undefined && String(canvasId).trim() !== "") {
      const targetId = String(canvasId).trim();
      if (Object.prototype.hasOwnProperty.call(nextCanvasEdits, targetId)) {
        delete nextCanvasEdits[targetId];
        discarded = true;
      }
    } else if (Object.keys(nextCanvasEdits).length > 0) {
      for (const k of Object.keys(nextCanvasEdits)) delete nextCanvasEdits[k];
      discarded = true;
    }
    const res = saveDraft(normalized, { canvasEdits: nextCanvasEdits }, opts);
    return { discarded, draft: res.draft };
  }

  function discardDraft(cid, opts = {}) {
    const normalized = normalizeCid(cid);
    const key = getStorageKey(normalized);
    const existed = safeGetItem(key) !== null;
    safeRemoveItem(key);
    return existed || checkTemporary(normalized, opts);
  }

  function clearTemporaryDraft(tempId) {
    const normalized = normalizeCid(tempId);
    if (!normalized) return;
    temporaryIds.delete(normalized);
    safeRemoveItem(getStorageKey(normalized));
  }

  function migrateNewDraftToCid(newCid, { isTemporary = false } = {}) {
    const targetCid = normalizeCid(newCid);
    const newKey = getStorageKey("");
    const existingNew = loadDraft("", { isTemporary: false });
    safeRemoveItem(newKey);

    if (!targetCid || checkTemporary(targetCid, { isTemporary })) {
      if (targetCid) safeRemoveItem(getStorageKey(targetCid));
      return createEmptyDraft(targetCid);
    }
    if (isDraftEmpty(existingNew)) {
      return loadDraft(targetCid);
    }
    const res = saveDraft(targetCid, {
      text: existingNew.text,
      attachments: existingNew.attachments,
      canvasEdits: existingNew.canvasEdits,
    });
    return res.draft;
  }

  function listDraftCids() {
    const userPrefix = activeUserKeyPrefix();
    const keys = listMatchingKeys([userPrefix]);
    const out = [];
    for (const k of keys) {
      const suffix = k.slice(userPrefix.length);
      if (suffix === NEW_CHAT_DRAFT_SUFFIX) {
        out.push("");
      } else if (suffix.startsWith("cid:")) {
        try {
          out.push(decodeURIComponent(suffix.slice(4)));
        } catch {
          out.push(suffix.slice(4));
        }
      }
    }
    return out;
  }

  /** Remove one account's drafts (including any @slot scopes) plus legacy unscoped keys. */
  function purgeUserDrafts(userId) {
    const raw = String(userId ?? "").trim() || LOCAL_DRAFT_USER_ID;
    const baseUid = raw.includes("@") ? raw.split("@")[0] : raw;
    const uid = encodeURIComponent(raw);
    const baseEnc = encodeURIComponent(baseUid);
    const prefixes = [`${keyPrefix}${uid}:`, `${keyPrefix}${baseEnc}:`, `${keyPrefix}${baseEnc}%40`, LEGACY_DRAFT_STORAGE_PREFIX];
    const keys = listMatchingKeys(prefixes);
    for (const k of keys) safeRemoveItem(k);
    return keys.length;
  }

  /** Remove every account's drafts plus legacy unscoped keys (logout). */
  function purgeAllDrafts() {
    const keys = listMatchingKeys([keyPrefix, LEGACY_DRAFT_STORAGE_PREFIX]);
    for (const k of keys) {
      safeRemoveItem(k);
    }
    temporaryIds.clear();
    return keys.length;
  }

  function clearAllDrafts() {
    return purgeAllDrafts();
  }

  return {
    setActiveUser,
    getActiveUser,
    markTemporary,
    getStorageKey,
    loadDraft,
    saveDraft,
    saveInputText,
    saveAttachments,
    saveCanvasDraft,
    getCanvasDraft,
    hasUnsyncedCanvasEdit,
    discardCanvasDraft,
    discardDraft,
    clearTemporaryDraft,
    migrateNewDraftToCid,
    listDraftCids,
    clearAllDrafts,
    purgeUserDrafts,
    purgeAllDrafts,
  };
}

export const draftStore = createDraftStore();
