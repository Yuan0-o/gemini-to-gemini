import { ensureIsolationSchema } from "./db.mjs";

/**
 * ERA legacy ownership migration (Neon isolation plan §2.4/§3.2).
 * Assigns pre-existing UNOWNED conversations on a shared slot to the legacy
 * owner (env LEGACY_OWNER_USERNAME, default "ERA", or LEGACY_OWNER_USER_ID).
 * INSERT OR IGNORE everywhere: a cid already owned by anyone is never stolen.
 * Idempotent; gated by system_config `legacy_cid_migration:<slotId>`.
 */
const normCid = (c) => String(c ?? "").trim().replace(/^c_/, "").trim();
const tableExists = (db, t) => {
  try { return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t)); }
  catch { return false; }
};

export function resolveLegacyOwnerUser(db, slotId = "", { targetUsername = "", targetUserId = "", env = process.env } = {}) {
  if (!db?.prepare) return null;
  const byId = String(targetUserId || env?.LEGACY_OWNER_USER_ID || "").trim();
  try {
    if (byId) {
      const row = db.prepare("SELECT * FROM users WHERE id = ?").get(byId);
      if (row) return row;
    }
    const name = String(targetUsername || env?.LEGACY_OWNER_USERNAME || "ERA").trim() || "ERA";
    const rows = db.prepare("SELECT * FROM users WHERE lower(username) = lower(?)").all(name);
    if (!rows.length) return null;
    const sid = String(slotId || "").trim();
    return rows.find((r) => sid && String(r.slot_id || "") === sid) || rows[0];
  } catch { return null; }
}

export function getLegacyMigrationState(db, slotId) {
  try {
    const row = db.prepare("SELECT value FROM system_config WHERE key = ?").get(`legacy_cid_migration:${slotId}`);
    return row ? JSON.parse(row.value || "{}") : null;
  } catch { return null; }
}
function setLegacyMigrationState(db, slotId, state) {
  try {
    db.prepare("INSERT INTO system_config(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(`legacy_cid_migration:${slotId}`, JSON.stringify(state));
  } catch {}
}

function insertUnowned(db, slotId, ownerUserId, item, now) {
  const cid = normCid(item?.cid || item?.id);
  if (!cid) return 0;
  const title = String(item?.title || "").trim().slice(0, 200);
  const pinned = item?.pinned || item?.is_pinned ? 1 : 0;
  const ts = Number(item?.updatedAt || item?.last_message_at || item?.updated_at) || now;
  try {
    const info = db.prepare(
      `INSERT OR IGNORE INTO user_conversations
         (slot_id, cid, user_id, created_at, updated_at, title, is_pinned, pinned_at, last_message_at, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'legacy_migration')`
    ).run(slotId, cid, ownerUserId, ts, ts, title, pinned, pinned ? ts : null, ts);
    if (Number(info?.changes || 0) > 0) {
      if (tableExists(db, "cached_conversation_texts")) {
        db.prepare("UPDATE cached_conversation_texts SET user_id = ? WHERE slot_id = ? AND cid = ? AND (user_id = '' OR user_id IS NULL)")
          .run(ownerUserId, slotId, cid);
      }
      if (tableExists(db, "logical_conversations")) {
        db.prepare("UPDATE logical_conversations SET owner_user_id = ? WHERE active_slot_id = ? AND upstream_conv_id = ? AND (owner_user_id = '' OR owner_user_id IS NULL)")
          .run(ownerUserId, slotId, cid);
      }
      return 1;
    }
  } catch {}
  return 0;
}

/** Synchronous cached migration; safe to run at every startup. */
export function migrateCachedUnownedConversations(db, slotId, ownerUserId, { now = Date.now() } = {}) {
  const sid = String(slotId || "").trim();
  const uid = String(ownerUserId || "").trim();
  if (!db?.prepare || !sid || !uid) return { migratedCount: 0, skipped: true };
  ensureIsolationSchema(db);
  const seen = new Map();
  const add = (item) => { const c = normCid(item?.cid || item?.id); if (c && !seen.has(c)) seen.set(c, item); };
  try {
    if (tableExists(db, "cached_conversation_lists")) {
      const row = db.prepare("SELECT items_json, pinned_json FROM cached_conversation_lists WHERE slot_id = ?").get(sid);
      for (const key of ["items_json", "pinned_json"]) {
        try { for (const it of JSON.parse(row?.[key] || "[]")) add({ ...it, pinned: key === "pinned_json" || it?.pinned }); } catch {}
      }
    }
    if (tableExists(db, "cached_conversation_texts")) {
      const rows = db.prepare(
        `SELECT cid, title, updated_at FROM cached_conversation_texts WHERE slot_id = ?
           AND ((user_id = '' OR user_id IS NULL)
             OR cid NOT IN (SELECT cid FROM user_conversations WHERE slot_id = ?))`
      ).all(sid, sid);
      // Only claim rows that are unowned in cache AND not owned elsewhere:
      // INSERT OR IGNORE enforces the latter; a cache row naming another
      // user must not be claimed, so re-check user_id here.
      const ownedCache = new Set(
        db.prepare("SELECT cid FROM cached_conversation_texts WHERE slot_id = ? AND user_id <> '' AND user_id <> ?").all(sid, uid)
          .map((r) => normCid(r.cid))
      );
      for (const r of rows) if (!ownedCache.has(normCid(r.cid))) add(r);
    }
    if (tableExists(db, "logical_conversations")) {
      const rows = db.prepare(
        "SELECT upstream_conv_id AS cid, title, pinned, updated_at FROM logical_conversations WHERE active_slot_id = ? AND (owner_user_id = '' OR owner_user_id IS NULL) AND upstream_conv_id <> ''"
      ).all(sid);
      for (const r of rows) add(r);
    }
  } catch {}
  let migratedCount = 0;
  for (const item of seen.values()) migratedCount += insertUnowned(db, sid, uid, item, now);
  return { migratedCount, candidates: seen.size };
}

/**
 * One-time upstream crawl (gated by system_config upstreamCrawled).
 * `listPage(cursor)` -> { items, pinnedItems, nextCursor, hasMore }.
 * Never re-runs automatically once upstreamCrawled; post-migration unowned
 * upstream chats stay unowned (admin-visible/assignable), not auto-claimed.
 */
export async function crawlAndMigrateUpstreamUnowned(db, slotId, ownerUserId, listPage, { maxPages = 50, maxItems = 2000, force = false } = {}) {
  const sid = String(slotId || "").trim();
  const uid = String(ownerUserId || "").trim();
  if (!db?.prepare || !sid || !uid || typeof listPage !== "function") return { migratedCount: 0, skipped: true };
  const prev = getLegacyMigrationState(db, sid);
  if (prev?.upstreamCrawled && !force) return { migratedCount: 0, skipped: true, alreadyCrawled: true };
  let cursor = "", migratedCount = 0, seenCount = 0;
  for (let page = 0; page < maxPages && seenCount < maxItems; page += 1) {
    const res = await listPage(cursor);
    const items = [...(Array.isArray(res?.pinnedItems) ? res.pinnedItems.map((i) => ({ ...i, pinned: true })) : []),
                   ...(Array.isArray(res?.items) ? res.items : [])];
    for (const item of items) { seenCount += 1; migratedCount += insertUnowned(db, sid, uid, item, Date.now()); }
    cursor = String(res?.nextCursor || res?.cursor || "").trim();
    if (!cursor || res?.hasMore === false || items.length === 0) break;
  }
  setLegacyMigrationState(db, sid, {
    version: 1, targetUserId: uid, migratedCount: (prev?.migratedCount || 0) + migratedCount,
    upstreamCrawled: true, completedAt: Date.now(),
  });
  return { migratedCount, seenCount, upstreamCrawled: true };
}

/** Startup hook: cached migration for every slot the legacy owner is bound to (or all slots if unbound). */
export function runLegacyOwnershipMigration(db, { env = process.env, logger = console } = {}) {
  if (!db?.prepare) return { migratedCount: 0, skipped: true };
  ensureIsolationSchema(db);
  let slots = [];
  try { slots = db.prepare("SELECT id FROM gemini_slots").all().map((r) => String(r.id)); } catch {}
  let total = 0, ran = false;
  for (const slotId of slots) {
    const owner = resolveLegacyOwnerUser(db, slotId, { env });
    if (!owner) continue;
    if (owner.slot_id && String(owner.slot_id) !== slotId) continue;
    const { migratedCount } = migrateCachedUnownedConversations(db, slotId, owner.id);
    total += migratedCount; ran = true;
    const prev = getLegacyMigrationState(db, slotId);
    setLegacyMigrationState(db, slotId, {
      version: 1, targetUserId: owner.id, targetUsername: owner.username,
      migratedCount: (prev?.migratedCount || 0) + migratedCount,
      upstreamCrawled: Boolean(prev?.upstreamCrawled), completedAt: Date.now(),
    });
    if (migratedCount > 0) logger?.log?.(`[legacy-migration] slot ${slotId}: assigned ${migratedCount} unowned chats to ${owner.username}`);
  }
  if (!ran) logger?.warn?.("[legacy-migration] legacy owner user not found yet; will retry on next startup / admin trigger");
  return { migratedCount: total, skipped: !ran };
}
