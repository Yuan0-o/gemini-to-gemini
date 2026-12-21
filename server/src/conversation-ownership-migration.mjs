import { ensureIsolationSchema, isConversationTombstoned, normalizePrefixedConversationIds } from "./db.mjs";
import { getAllowedLocalSlotIds, isAllowed as isUserSlotAllowed } from "./user-slots.mjs";

/**
 * Legacy ownership QUARANTINE (Jessica rule, supersedes isolation plan §2.4):
 * a platform user only ever sees conversations they themselves sent.
 * Unowned upstream/cached chats are NEVER auto-assigned to ERA (or anyone):
 * they stay unassigned and admin-visible only. Rows previously mis-assigned
 * by the old legacy migration (source='legacy_migration') are quarantined
 * back to unassigned unless there is positive proof of platform activity by
 * that owner (logical turns they sent, or media assets recorded for them);
 * proven rows are upgraded to source='platform' and kept. Tombstoned cids
 * are never assigned to anyone, even under admin force.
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
    return (
      rows.find((r) => sid && (isUserSlotAllowed(db, r.id, sid) || String(r.slot_id || "") === sid)) ||
      rows[0]
    );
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

export function isTombstoned(db, slotId, cid) {
  return isConversationTombstoned(db, slotId, cid);
}

function hasPlatformProof(db, slotId, cid, userId, localConvId = "") {
  const uid = String(userId || "").trim();
  if (!uid) return false;
  try {
    if (tableExists(db, "user_media_assets")) {
      const m = db.prepare(
        "SELECT 1 AS x FROM user_media_assets WHERE slot_id = ? AND cid = ? AND user_id = ? LIMIT 1"
      ).get(slotId, cid, uid);
      if (m) return true;
    }
    if (tableExists(db, "logical_conversations") && tableExists(db, "conversation_turns")) {
      const l = db.prepare(
        `SELECT 1 AS x FROM logical_conversations l
          WHERE l.owner_user_id = ?
            AND ((l.active_slot_id = ? AND l.upstream_conv_id = ?)
                 OR l.local_conv_id = ? OR (? <> '' AND l.local_conv_id = ?))
            AND EXISTS (SELECT 1 FROM conversation_turns t WHERE t.local_conv_id = l.local_conv_id)
          LIMIT 1`
      ).get(uid, slotId, cid, cid, String(localConvId || ""), String(localConvId || ""));
      if (l) return true;
    }
  } catch {}
  return false;
}

/**
 * Quarantine mis-assigned legacy rows: unassign every
 * source='legacy_migration' ownership row that lacks proof of the owner's
 * own platform activity. Unassigned = admin-visible only; no platform user
 * (ERA included) can list or open it. Idempotent, safe on every startup.
 */
export function quarantineLegacyMigratedConversations(db, { slotId = "" } = {}) {
  const result = { quarantinedCount: 0, keptProvenCount: 0, quarantined: [] };
  if (!db?.prepare) return result;
  ensureIsolationSchema(db);
  const sid = String(slotId || "").trim();
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT slot_id, cid, user_id, local_conv_id FROM user_conversations
        WHERE source = 'legacy_migration' AND deleted_at IS NULL ${sid ? "AND slot_id = ?" : ""}`
    ).all(...(sid ? [sid] : []));
  } catch { return result; }
  for (const r of rows) {
    const cid = normCid(r.cid);
    if (!cid) continue;
    if (hasPlatformProof(db, r.slot_id, cid, r.user_id, r.local_conv_id)) {
      try {
        db.prepare("UPDATE user_conversations SET source = 'platform' WHERE slot_id = ? AND cid = ?")
          .run(r.slot_id, r.cid);
      } catch {}
      result.keptProvenCount += 1;
      continue;
    }
    try {
      db.prepare("DELETE FROM user_conversations WHERE slot_id = ? AND cid = ?").run(r.slot_id, r.cid);
      if (tableExists(db, "shared_internal_conversations")) {
        db.prepare("DELETE FROM shared_internal_conversations WHERE slot_id = ? AND cid = ?").run(r.slot_id, r.cid);
      }
      if (tableExists(db, "cached_conversation_texts")) {
        db.prepare("UPDATE cached_conversation_texts SET user_id = '' WHERE slot_id = ? AND cid = ? AND user_id = ?")
          .run(r.slot_id, r.cid, r.user_id);
      }
      if (tableExists(db, "logical_conversations")) {
        db.prepare(
          `UPDATE logical_conversations SET owner_user_id = ''
            WHERE owner_user_id = ? AND ((active_slot_id = ? AND upstream_conv_id = ?)
                   OR local_conv_id = ? OR (? <> '' AND local_conv_id = ?))`
        ).run(r.user_id, r.slot_id, r.cid, r.cid, String(r.local_conv_id || ""), String(r.local_conv_id || ""));
      }
    } catch {}
    result.quarantinedCount += 1;
    result.quarantined.push({ slotId: r.slot_id, cid, previousOwnerUserId: r.user_id || "" });
  }
  return result;
}

/** Unassigned (admin-only) cids known locally for a slot: cached list/texts/logical, not owned, not tombstoned. */
export function listUnassignedConversations(db, slotId) {
  const sid = String(slotId || "").trim();
  const out = new Map();
  if (!db?.prepare || !sid) return [];
  ensureIsolationSchema(db);
  const owned = new Set();
  try {
    for (const r of db.prepare("SELECT cid FROM user_conversations WHERE slot_id = ? AND deleted_at IS NULL").all(sid)) {
      owned.add(normCid(r.cid));
    }
  } catch {}
  const add = (item) => {
    const c = normCid(item?.cid || item?.id);
    if (!c || owned.has(c) || out.has(c) || isTombstoned(db, sid, c)) return;
    out.set(c, {
      cid: c, title: String(item?.title || "").trim(), pinned: Boolean(item?.pinned || item?.is_pinned),
      updatedAt: Number(item?.updatedAt || item?.updated_at || item?.last_message_at) || 0,
      ownerUserId: "", ownerUsername: "", unassigned: true,
    });
  };
  try {
    if (tableExists(db, "cached_conversation_lists")) {
      const row = db.prepare("SELECT items_json, pinned_json FROM cached_conversation_lists WHERE slot_id = ?").get(sid);
      for (const key of ["items_json", "pinned_json"]) {
        try { for (const it of JSON.parse(row?.[key] || "[]")) add({ ...it, pinned: key === "pinned_json" || it?.pinned }); } catch {}
      }
    }
    if (tableExists(db, "cached_conversation_texts")) {
      for (const r of db.prepare("SELECT cid, title, updated_at FROM cached_conversation_texts WHERE slot_id = ?").all(sid)) add(r);
    }
    if (tableExists(db, "logical_conversations")) {
      for (const r of db.prepare(
        "SELECT upstream_conv_id AS cid, title, pinned, updated_at FROM logical_conversations WHERE active_slot_id = ? AND upstream_conv_id <> ''"
      ).all(sid)) add(r);
    }
  } catch {}
  return [...out.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Cached "migration" no longer assigns anything: unowned cached chats stay
 * unassigned (admin-only). Kept for API compatibility; reports candidates.
 */
export function migrateCachedUnownedConversations(db, slotId, ownerUserId, { now = Date.now() } = {}) {
  const sid = String(slotId || "").trim();
  if (!db?.prepare || !sid) return { migratedCount: 0, skipped: true };
  const unassigned = listUnassignedConversations(db, sid);
  return { migratedCount: 0, candidates: unassigned.length, unassignedCount: unassigned.length };
}

/**
 * Upstream crawl NEVER assigns: it only counts how many upstream chats are
 * unassigned (admin-visible). ERA/platform users see only their own chats.
 */
export async function crawlAndMigrateUpstreamUnowned(db, slotId, ownerUserId, listPage, { maxPages = 50, maxItems = 2000, force = false } = {}) {
  const sid = String(slotId || "").trim();
  if (!db?.prepare || !sid || typeof listPage !== "function") return { migratedCount: 0, skipped: true };
  const prev = getLegacyMigrationState(db, sid);
  if (prev?.upstreamCrawled && !force) return { migratedCount: 0, skipped: true, alreadyCrawled: true };
  let cursor = "", seenCount = 0, unassignedCount = 0;
  const owned = new Set();
  try {
    for (const r of db.prepare("SELECT cid FROM user_conversations WHERE slot_id = ? AND deleted_at IS NULL").all(sid)) {
      owned.add(normCid(r.cid));
    }
  } catch {}
  for (let page = 0; page < maxPages && seenCount < maxItems; page += 1) {
    const res = await listPage(cursor);
    const items = [...(Array.isArray(res?.pinnedItems) ? res.pinnedItems : []),
                   ...(Array.isArray(res?.items) ? res.items : [])];
    for (const item of items) {
      seenCount += 1;
      const c = normCid(item?.cid || item?.id);
      if (c && !owned.has(c) && !isTombstoned(db, sid, c)) unassignedCount += 1;
    }
    cursor = String(res?.nextCursor || res?.cursor || "").trim();
    if (!cursor || res?.hasMore === false || items.length === 0) break;
  }
  setLegacyMigrationState(db, sid, {
    ...(prev || {}),
    version: 2, migratedCount: 0, cachedMigrated: true,
    upstreamCrawled: true, completedAt: Date.now(),
  });
  return { migratedCount: 0, seenCount, unassignedCount, upstreamCrawled: true };
}

/**
 * Startup hook: quarantine mis-assigned legacy rows on every boot
 * (idempotent). Nothing is ever auto-assigned to ERA or any platform user.
 */
export function runLegacyOwnershipMigration(db, { env = process.env, logger = console, force = false } = {}) {
  if (!db?.prepare) return { migratedCount: 0, skipped: true };
  ensureIsolationSchema(db);
  const q = quarantineLegacyMigratedConversations(db);
  let slots = [];
  try { slots = db.prepare("SELECT id FROM gemini_slots").all().map((r) => String(r.id)); } catch {}
  for (const slotId of slots) {
    const prev = getLegacyMigrationState(db, slotId);
    setLegacyMigrationState(db, slotId, {
      ...(prev || {}),
      version: 2, migratedCount: 0, cachedMigrated: true,
      upstreamCrawled: Boolean(prev?.upstreamCrawled),
      quarantinedAt: Date.now(), completedAt: Date.now(),
    });
  }
  if (q.quarantinedCount > 0) {
    logger?.log?.(`[legacy-quarantine] unassigned ${q.quarantinedCount} mis-assigned legacy chats (admin-only now); kept ${q.keptProvenCount} proven platform chats`);
  }
  return {
    migratedCount: 0, quarantinedCount: q.quarantinedCount,
    keptProvenCount: q.keptProvenCount, quarantined: q.quarantined, skipped: false,
  };
}

/**
 * Startup consistency sweep: purge any residual local rows that match a
 * durable tombstone (or a soft-deleted ownership row), across every table
 * that could resurrect a deleted chat. Idempotent; safe on every boot.
 */
export function reconcileTombstonedState(db) {
  const counts = { userConversations: 0, shared: 0, mediaAssets: 0, cachedTexts: 0, cachedLists: 0, logical: 0, orphanLogical: 0, normalized: 0 };
  if (!db?.prepare) return counts;
  ensureIsolationSchema(db);
  if (!tableExists(db, "deleted_conversations")) return counts;
  // Legacy c_-prefixed ids first, so every join below is exact.
  try { counts.normalized = normalizePrefixedConversationIds(db).normalized; } catch {}
  const normExpr = (col) => `(CASE WHEN substr(${col},1,2)='c_' THEN substr(${col},3) ELSE ${col} END)`;
  const del = (table, key) => {
    if (!tableExists(db, table)) return;
    try {
      const info = db.prepare(
        `DELETE FROM ${table} WHERE EXISTS (
           SELECT 1 FROM deleted_conversations d WHERE d.slot_id = ${table}.slot_id
             AND ${normExpr("d.cid")} = ${normExpr(`${table}.cid`)})`
      ).run();
      counts[key] = Number(info?.changes || 0);
    } catch {}
  };
  del("user_conversations", "userConversations");
  del("shared_internal_conversations", "shared");
  del("user_media_assets", "mediaAssets");
  del("cached_conversation_texts", "cachedTexts");
  // Ownership rows whose logical id is tombstoned on ANY slot.
  try {
    const info = db.prepare(
      `DELETE FROM user_conversations WHERE local_conv_id <> '' AND EXISTS (
         SELECT 1 FROM deleted_conversations d
          WHERE ${normExpr("d.cid")} = ${normExpr("user_conversations.local_conv_id")})`
    ).run();
    counts.userConversations += Number(info?.changes || 0);
  } catch {}
  // Scrub cached sidebar list JSON on every slot (cid or localConvId,
  // tombstone on any slot).
  if (tableExists(db, "cached_conversation_lists")) {
    try {
      const tomb = new Set();
      for (const r of db.prepare("SELECT cid FROM deleted_conversations").all()) {
        const c = normCid(r.cid);
        if (c) tomb.add(c);
      }
      if (tomb.size) {
        for (const row of db.prepare("SELECT slot_id, items_json, pinned_json FROM cached_conversation_lists").all()) {
          const scrub = (json) => {
            try {
              const arr = JSON.parse(json || "[]");
              const kept = (Array.isArray(arr) ? arr : []).filter(
                (i) => !tomb.has(normCid(i?.cid || i?.id)) &&
                       !tomb.has(normCid(i?.localConvId || i?.local_conv_id)));
              return { json: JSON.stringify(kept), removed: (Array.isArray(arr) ? arr.length : 0) - kept.length };
            } catch { return { json: json || "[]", removed: 0 }; }
          };
          const items = scrub(row.items_json), pinned = scrub(row.pinned_json);
          if (items.removed || pinned.removed) {
            db.prepare("UPDATE cached_conversation_lists SET items_json = ?, pinned_json = ? WHERE slot_id = ?")
              .run(items.json, pinned.json, row.slot_id);
            counts.cachedLists += items.removed + pinned.removed;
          }
        }
      }
    } catch {}
  }
  // Logical rows: tombstoned local/upstream/hop, plus orphans (active slot
  // is the owner's current slot, never migrated, no ownership row, no turns).
  if (tableExists(db, "logical_conversations")) {
    try {
      const userSlotsMap = new Map();
      try {
        for (const u of db.prepare("SELECT id, slot_id FROM users").all()) {
          const uid = String(u.id);
          const allowed = getAllowedLocalSlotIds(db, uid);
          if (allowed.size === 0 && u.slot_id) allowed.add(String(u.slot_id));
          userSlotsMap.set(uid, allowed);
        }
      } catch {}
      const rows = db.prepare("SELECT * FROM logical_conversations").all();
      for (const r of rows) {
        const local = normCid(r.local_conv_id);
        const upstream = normCid(r.upstream_conv_id);
        let dead = Boolean(
          (local && isConversationTombstoned(db, "", local)) ||
          (upstream && isConversationTombstoned(db, "", upstream))
        );
        if (!dead && tableExists(db, "slot_migration_history")) {
          try {
            for (const h of db.prepare(
              "SELECT from_slot_id, from_upstream_cid, to_slot_id, to_upstream_cid FROM slot_migration_history WHERE local_conv_id IN (?, ?)"
            ).all(r.local_conv_id, local)) {
              if ((h.from_upstream_cid && isConversationTombstoned(db, h.from_slot_id, h.from_upstream_cid)) ||
                  (h.to_upstream_cid && isConversationTombstoned(db, h.to_slot_id, h.to_upstream_cid))) {
                dead = true;
                break;
              }
            }
          } catch {}
        }
        let orphan = false;
        const ownerAllowed = userSlotsMap.get(String(r.owner_user_id));
        if (!dead && Number(r.migration_gen || 0) === 0 && r.owner_user_id &&
            ownerAllowed &&
            ownerAllowed.has(String(r.active_slot_id || ""))) {
          let hasOwnership = false, hasTurns = false;
          try {
            hasOwnership = Boolean(db.prepare(
              `SELECT 1 AS x FROM user_conversations
                WHERE local_conv_id IN (?, ?) OR (slot_id = ? AND cid IN (?, ?)) LIMIT 1`
            ).get(local, `c_${local}`, r.active_slot_id, upstream, `c_${upstream}`));
          } catch {}
          try {
            hasTurns = tableExists(db, "conversation_turns") && Boolean(db.prepare(
              "SELECT 1 AS x FROM conversation_turns WHERE local_conv_id IN (?, ?) LIMIT 1"
            ).get(local, `c_${local}`));
          } catch {}
          orphan = !hasOwnership && !hasTurns;
        }
        if (!dead && !orphan) continue;
        try { db.prepare("DELETE FROM conversation_turns WHERE local_conv_id IN (?, ?)").run(local, `c_${local}`); } catch {}
        try { db.prepare("DELETE FROM slot_migration_history WHERE local_conv_id IN (?, ?)").run(local, `c_${local}`); } catch {}
        try { db.prepare("DELETE FROM user_conversations WHERE local_conv_id IN (?, ?)").run(local, `c_${local}`); } catch {}
        const info = db.prepare("DELETE FROM logical_conversations WHERE local_conv_id = ?").run(r.local_conv_id);
        if (orphan && !dead) counts.orphanLogical += Number(info?.changes || 0);
        else counts.logical += Number(info?.changes || 0);
      }
    } catch {}
  }
  return counts;
}

function listTombstones(db, slotId) {
  if (!tableExists(db, "deleted_conversations")) return [];
  try {
    return db.prepare(
      `SELECT slot_id, cid, owner_user_id, deleted_by_user_id, deleted_at, reason, upstream_delete_status
         FROM deleted_conversations WHERE slot_id = ? ORDER BY deleted_at DESC`
    ).all(slotId).map((r) => ({
      slotId: r.slot_id, cid: normCid(r.cid), ownerUserId: r.owner_user_id || "",
      deletedByUserId: r.deleted_by_user_id || "", deletedAt: Number(r.deleted_at) || 0,
      reason: r.reason || "user_delete", upstreamDeleteStatus: r.upstream_delete_status || "skipped",
    }));
  } catch { return []; }
}

/** Admin audit of legacy-migrated rows + tombstones for one slot. */
export function auditLegacyMigratedConversations(db, slotId, { upstreamCids = null, includeAllSources = false } = {}) {
  const sid = String(slotId || "").trim();
  const upstreamSet = Array.isArray(upstreamCids)
    ? new Set(upstreamCids.map(normCid).filter(Boolean)) : null;
  let legacy = [];
  if (db?.prepare && sid) {
    ensureIsolationSchema(db);
    try {
      const rows = db.prepare(
        `SELECT uc.cid, uc.user_id, uc.title, uc.created_at, uc.updated_at, uc.last_message_at, uc.source, uc.local_conv_id, u.username
           FROM user_conversations uc LEFT JOIN users u ON u.id = uc.user_id
          WHERE uc.slot_id = ? ${includeAllSources ? "" : "AND uc.source = 'legacy_migration'"} AND uc.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM deleted_conversations d
                             WHERE (d.slot_id = uc.slot_id
                                    AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END)
                                      = (CASE WHEN substr(uc.cid,1,2)='c_' THEN substr(uc.cid,3) ELSE uc.cid END))
                                OR (uc.local_conv_id <> ''
                                    AND (CASE WHEN substr(d.cid,1,2)='c_' THEN substr(d.cid,3) ELSE d.cid END)
                                      = (CASE WHEN substr(uc.local_conv_id,1,2)='c_' THEN substr(uc.local_conv_id,3) ELSE uc.local_conv_id END)))
          ORDER BY uc.updated_at DESC`
      ).all(sid);
      legacy = rows.map((r) => {
        let hasCachedText = false, turnCount = 0;
        if (tableExists(db, "cached_conversation_texts")) {
          try {
            const c = db.prepare("SELECT turns_json FROM cached_conversation_texts WHERE slot_id = ? AND cid = ?")
              .get(sid, r.cid);
            if (c) {
              hasCachedText = true;
              try { const t = JSON.parse(c.turns_json || "[]"); turnCount = Array.isArray(t) ? t.length : 0; } catch {}
            }
          } catch {}
        }
        return {
          cid: normCid(r.cid), userId: r.user_id || "", username: r.username || "",
          source: r.source || "", localConvId: normCid(r.local_conv_id),
          title: r.title || "", createdAt: Number(r.created_at) || 0,
          updatedAt: Number(r.updated_at) || 0, lastMessageAt: Number(r.last_message_at) || 0,
          hasCachedText, turnCount,
          ...(upstreamSet ? { missingUpstream: !upstreamSet.has(normCid(r.cid)) } : {}),
        };
      });
    } catch {}
  }
  const tombstones = listTombstones(db, sid);
  const unassigned = listUnassignedConversations(db, sid);
  return {
    slotId: sid, legacy, tombstones, unassigned,
    counts: { legacy: legacy.length, tombstones: tombstones.length, unassigned: unassigned.length },
  };
}

function purgeLogicalForCid(db, slotId, cid) {
  if (!tableExists(db, "logical_conversations")) return;
  try {
    const rows = db.prepare(
      `SELECT local_conv_id FROM logical_conversations
        WHERE local_conv_id = ? OR (active_slot_id = ? AND upstream_conv_id = ?)`
    ).all(cid, slotId, cid);
    for (const r of rows) {
      try { db.prepare("DELETE FROM conversation_turns WHERE local_conv_id = ?").run(r.local_conv_id); } catch {}
      try { db.prepare("DELETE FROM slot_migration_history WHERE local_conv_id = ?").run(r.local_conv_id); } catch {}
      db.prepare("DELETE FROM logical_conversations WHERE local_conv_id = ?").run(r.local_conv_id);
    }
  } catch {}
}

/**
 * Admin prune of already-resurrected legacy chats. Dry-run by default.
 * Selection: explicit cids, OR keepCids (prune every other legacy row),
 * OR pruneMissingUpstream with the live upstream cid set. Executed prunes
 * write durable tombstones (reason 'legacy_cleanup', upstream 'skipped':
 * the Google side is ignored) and purge every local trace.
 */
export function pruneLegacyMigratedConversations(db, slotId, {
  dryRun = true, cids = null, keepCids = null, ownerUserId = "",
  pruneMissingUpstream = false, upstreamCids = null, upstreamComplete = null,
  includeAllSources = false,
  deletedByUserId = "", markDeleted = null, now = Date.now(),
} = {}) {
  const sid = String(slotId || "").trim();
  const isDryRun = dryRun !== false;
  if (pruneMissingUpstream && upstreamComplete === false) {
    // A partial upstream page must never delete valid older chats.
    return { ok: false, dryRun: isDryRun, slotId: sid, mode: "pruneMissingUpstream",
             error: "upstream list incomplete; refusing pruneMissingUpstream",
             candidateCids: [], deletedCids: [], keptCids: [] };
  }
  const audit = auditLegacyMigratedConversations(db, sid, { upstreamCids, includeAllSources });
  const legacyRows = ownerUserId
    ? audit.legacy.filter((r) => r.userId === String(ownerUserId))
    : audit.legacy;
  const tombstoned = new Set(audit.tombstones.map((t) => t.cid));
  let candidates = [];
  let mode = "none";
  if (Array.isArray(cids) && cids.length) {
    mode = "cids";
    candidates = Array.from(new Set(cids.map(normCid).filter(Boolean)));
  } else if (Array.isArray(keepCids)) {
    mode = "keepCids";
    const keep = new Set(keepCids.map(normCid).filter(Boolean));
    candidates = legacyRows.map((r) => r.cid).filter((c) => !keep.has(c));
  } else if (pruneMissingUpstream) {
    mode = "pruneMissingUpstream";
    if (!Array.isArray(upstreamCids)) {
      return { ok: false, dryRun: isDryRun, slotId: sid, mode, error: "upstreamCids required for pruneMissingUpstream",
               candidateCids: [], deletedCids: [], keptCids: legacyRows.map((r) => r.cid) };
    }
    candidates = legacyRows.filter((r) => r.missingUpstream).map((r) => r.cid);
  }
  const alreadyDeletedCids = candidates.filter((c) => tombstoned.has(c));
  const candidateCids = candidates.filter((c) => !tombstoned.has(c));
  const candidateSet = new Set(candidateCids);
  const keptCids = legacyRows.map((r) => r.cid).filter((c) => !candidateSet.has(c));
  const deletedCids = [];
  if (!isDryRun) {
    const ownerByCid = new Map(audit.legacy.map((r) => [r.cid, r.userId]));
    for (const cid of candidateCids) {
      const owner = ownerByCid.get(cid) || String(ownerUserId || "");
      if (typeof markDeleted === "function") {
        markDeleted(sid, cid, { ownerUserId: owner, deletedByUserId, reason: "legacy_cleanup", upstreamStatus: "skipped" });
      } else {
        ensureIsolationSchema(db);
        db.prepare(
          `INSERT INTO deleted_conversations
             (slot_id, cid, owner_user_id, deleted_by_user_id, deleted_at, reason, upstream_delete_status)
           VALUES (?, ?, ?, ?, ?, 'legacy_cleanup', 'skipped')
           ON CONFLICT(slot_id, cid) DO UPDATE SET deleted_at = excluded.deleted_at, reason = excluded.reason`
        ).run(sid, cid, owner, String(deletedByUserId || ""), now);
        for (const t of ["user_conversations", "shared_internal_conversations", "user_media_assets", "cached_conversation_texts"]) {
          try { db.prepare(`DELETE FROM ${t} WHERE slot_id = ? AND cid = ?`).run(sid, cid); } catch {}
        }
      }
      purgeLogicalForCid(db, sid, cid);
      deletedCids.push(cid);
    }
    if (deletedCids.length) reconcileTombstonedState(db);
  }
  return {
    ok: true, dryRun: isDryRun, slotId: sid, mode,
    candidateCids, deletedCids, keptCids, alreadyDeletedCids,
    counts: { candidates: candidateCids.length, deleted: deletedCids.length, kept: keptCids.length },
  };
}

/**
 * Ghost audit (all sources): orphan logical rows, stale cached-list entries
 * and ownership rows absent from a COMPLETE upstream list. Read-only.
 */
export function auditGhostConversations(db, slotId, { upstreamCids = null, upstreamComplete = false } = {}) {
  const sid = String(slotId || "").trim();
  const upstreamSet = Array.isArray(upstreamCids)
    ? new Set(upstreamCids.map(normCid).filter(Boolean)) : null;
  const orphanLogical = [];
  const staleCachedList = [];
  const missingUpstream = [];
  if (db?.prepare && sid) {
    ensureIsolationSchema(db);
    if (tableExists(db, "logical_conversations")) {
      try {
        for (const r of db.prepare(
          "SELECT * FROM logical_conversations WHERE active_slot_id = ?"
        ).all(sid)) {
          const local = normCid(r.local_conv_id);
          const upstream = normCid(r.upstream_conv_id);
          const tombstoned = Boolean(
            (local && isConversationTombstoned(db, "", local)) ||
            (upstream && isConversationTombstoned(db, "", upstream))
          );
          let hasOwnership = false, hasTurns = false;
          try {
            hasOwnership = Boolean(db.prepare(
              `SELECT 1 AS x FROM user_conversations
                WHERE local_conv_id IN (?, ?) OR (slot_id = ? AND cid IN (?, ?)) LIMIT 1`
            ).get(local, `c_${local}`, sid, upstream, `c_${upstream}`));
          } catch {}
          try {
            hasTurns = tableExists(db, "conversation_turns") && Boolean(db.prepare(
              "SELECT 1 AS x FROM conversation_turns WHERE local_conv_id IN (?, ?) LIMIT 1"
            ).get(local, `c_${local}`));
          } catch {}
          const orphan = Number(r.migration_gen || 0) === 0 && !hasOwnership && !hasTurns;
          if (tombstoned || orphan) {
            orphanLogical.push({
              localConvId: local, upstreamConvId: upstream,
              ownerUserId: r.owner_user_id || "", title: r.title || "",
              migrationGen: Number(r.migration_gen || 0),
              reason: tombstoned ? "tombstoned" : "orphan",
            });
          }
        }
      } catch {}
    }
    if (upstreamSet && tableExists(db, "cached_conversation_lists")) {
      try {
        const row = db.prepare("SELECT items_json, pinned_json FROM cached_conversation_lists WHERE slot_id = ?").get(sid);
        const seen = new Set();
        for (const key of ["items_json", "pinned_json"]) {
          let arr = [];
          try { arr = JSON.parse(row?.[key] || "[]"); } catch {}
          for (const it of Array.isArray(arr) ? arr : []) {
            const c = normCid(it?.cid || it?.id);
            if (!c || seen.has(c)) continue;
            seen.add(c);
            if (!upstreamSet.has(c) || isConversationTombstoned(db, "", c)) {
              staleCachedList.push({ cid: c, title: String(it?.title || "") });
            }
          }
        }
      } catch {}
    }
    if (upstreamSet) {
      const audit = auditLegacyMigratedConversations(db, sid, { upstreamCids, includeAllSources: true });
      for (const r of audit.legacy) {
        if (r.missingUpstream) missingUpstream.push(r);
      }
    }
  }
  return {
    slotId: sid, orphanLogical, staleCachedList, missingUpstream,
    upstreamComplete: Boolean(upstreamComplete),
    counts: {
      orphanLogical: orphanLogical.length,
      staleCachedList: staleCachedList.length,
      missingUpstream: missingUpstream.length,
    },
  };
}

/**
 * Admin ghost purge. Dry-run by default. Missing-upstream deletion is
 * refused unless the upstream list is known complete (hasMore === false).
 */
export function pruneGhostConversations(db, slotId, {
  dryRun = true, upstreamCids = null, upstreamComplete = false,
  pruneMissingUpstream = false, deletedByUserId = "", markDeleted = null, now = Date.now(),
} = {}) {
  const sid = String(slotId || "").trim();
  const isDryRun = dryRun !== false;
  if (pruneMissingUpstream && !upstreamComplete) {
    return { ok: false, dryRun: isDryRun, slotId: sid,
             error: "upstream list incomplete; refusing pruneMissingUpstream",
             candidateCids: [], deletedCids: [] };
  }
  if (pruneMissingUpstream && !Array.isArray(upstreamCids)) {
    return { ok: false, dryRun: isDryRun, slotId: sid,
             error: "upstreamCids required for pruneMissingUpstream",
             candidateCids: [], deletedCids: [] };
  }
  const audit = auditGhostConversations(db, sid, { upstreamCids, upstreamComplete });
  const candidateMap = new Map(); // cid -> ownerUserId
  for (const o of audit.orphanLogical) {
    if (o.upstreamConvId) candidateMap.set(o.upstreamConvId, o.ownerUserId || "");
    if (o.localConvId) candidateMap.set(o.localConvId, o.ownerUserId || "");
  }
  if (pruneMissingUpstream) {
    for (const r of audit.missingUpstream) candidateMap.set(r.cid, r.userId || "");
    for (const r of audit.staleCachedList) {
      if (!candidateMap.has(r.cid)) candidateMap.set(r.cid, "");
    }
  }
  const candidateCids = Array.from(candidateMap.keys());
  const deletedCids = [];
  if (!isDryRun && db?.prepare) {
    ensureIsolationSchema(db);
    for (const cid of candidateCids) {
      const owner = candidateMap.get(cid) || "";
      if (typeof markDeleted === "function") {
        markDeleted(sid, cid, {
          ownerUserId: owner, deletedByUserId: String(deletedByUserId || ""),
          reason: "ghost_cleanup", upstreamStatus: pruneMissingUpstream ? "not_found" : "skipped",
        });
      } else {
        db.prepare(
          `INSERT INTO deleted_conversations
             (slot_id, cid, owner_user_id, deleted_by_user_id, deleted_at, reason, upstream_delete_status)
           VALUES (?, ?, ?, ?, ?, 'ghost_cleanup', ?)
           ON CONFLICT(slot_id, cid) DO UPDATE SET deleted_at = excluded.deleted_at, reason = excluded.reason`
        ).run(sid, cid, owner, String(deletedByUserId || ""), now, pruneMissingUpstream ? "not_found" : "skipped");
        for (const t of ["user_conversations", "shared_internal_conversations", "user_media_assets", "cached_conversation_texts"]) {
          try { db.prepare(`DELETE FROM ${t} WHERE slot_id = ? AND cid IN (?, ?)`).run(sid, cid, `c_${cid}`); } catch {}
        }
        try { db.prepare("DELETE FROM user_conversations WHERE local_conv_id IN (?, ?)").run(cid, `c_${cid}`); } catch {}
      }
      purgeLogicalForCid(db, sid, cid);
      deletedCids.push(cid);
    }
    reconcileTombstonedState(db);
  }
  return {
    ok: true, dryRun: isDryRun, slotId: sid,
    orphanLogical: audit.orphanLogical,
    staleCachedList: audit.staleCachedList,
    missingUpstream: audit.missingUpstream,
    upstreamComplete: Boolean(upstreamComplete),
    candidateCids, deletedCids,
    counts: { ...audit.counts, candidates: candidateCids.length, deleted: deletedCids.length },
  };
}
