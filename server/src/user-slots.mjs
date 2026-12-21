import {
  formatCompositeSlotTarget,
  parseCompositeSlotTarget,
} from "./cluster-manager.mjs";

export function parseTarget(rawTarget, explicitNodeId = "", explicitRemoteSlotId = "") {
  const parsed = parseCompositeSlotTarget(rawTarget, explicitNodeId, explicitRemoteSlotId);
  const target = formatCompositeSlotTarget({
    slotId: parsed.localSlotId,
    remoteNodeId: parsed.remoteNodeId,
    remoteSlotId: parsed.remoteSlotId,
  });
  return {
    target,
    isRemote: Boolean(parsed.isRemote),
    localSlotId: parsed.localSlotId || null,
    remoteNodeId: String(parsed.remoteNodeId || "").trim(),
    remoteSlotId: String(parsed.remoteSlotId || "").trim(),
  };
}

export function formatTarget({ slotId = null, localSlotId = null, remoteNodeId = "", remoteSlotId = "" } = {}) {
  return formatCompositeSlotTarget({
    slotId: localSlotId ?? slotId ?? null,
    remoteNodeId,
    remoteSlotId,
  });
}

export function hasUserSlotsTable(db) {
  if (!db?.prepare) return false;
  try {
    return Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='user_slots'").get()
    );
  } catch {
    return false;
  }
}

export function hasSessionActiveSlotColumn(db) {
  if (!db?.prepare) return false;
  try {
    const cols = db.prepare("PRAGMA table_info(web_sessions)").all();
    return cols.some((c) => c.name === "active_slot_target");
  } catch {
    return false;
  }
}

function readLegacyUserSlotEntry(db, userId) {
  const uid = String(userId ?? "").trim();
  if (!db?.prepare || !uid) return [];
  try {
    const cols = new Set(db.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
    if (!cols.size) return [];
    const hasRemote = cols.has("remote_node_id") && cols.has("remote_slot_id");
    const row = db
      .prepare(
        hasRemote
          ? "SELECT id, slot_id, remote_node_id, remote_slot_id, created_at FROM users WHERE id = ?"
          : "SELECT id, slot_id, '' AS remote_node_id, '' AS remote_slot_id, created_at FROM users WHERE id = ?"
      )
      .get(uid);
    if (!row) return [];
    const parsed = parseTarget(row.slot_id || "", row.remote_node_id || "", row.remote_slot_id || "");
    if (!parsed.target) return [];
    return [
      {
        userId: uid,
        target: parsed.target,
        slotTarget: parsed.target,
        localSlotId: parsed.localSlotId,
        remoteNodeId: parsed.remoteNodeId,
        remoteSlotId: parsed.remoteSlotId,
        isRemote: parsed.isRemote,
        isDefault: true,
        sortOrder: 0,
        lastUsedAt: 0,
        createdAt: String(row.created_at || ""),
      },
    ];
  } catch {
    return [];
  }
}

export const PRIMARY_ALL_SLOTS_USERNAME = "zzy";
export function isPrimaryAllSlotsUser(db, userId) {
  try {
    const row = db.prepare("SELECT username FROM users WHERE id = ?").get(String(userId||""));
    return String(row?.username||"").trim().toLowerCase() === PRIMARY_ALL_SLOTS_USERNAME;
  } catch { return false; }
}
function mergePrimaryAllSlots(db, uid, entries) {
  if (!isPrimaryAllSlotsUser(db, uid)) return entries;
  try {
    const slots = db.prepare("SELECT id FROM gemini_slots WHERE enabled = 1 ORDER BY created_at ASC, id ASC").all();
    const seen = new Set(entries.map(e=>e.target));
    const out=[...entries];
    for (const r of slots) {
      const id=String(r.id||"").trim(); if(!id||seen.has(id)) continue;
      out.push({userId:uid,target:id,slotTarget:id,localSlotId:id,remoteNodeId:"",remoteSlotId:"",isRemote:false,isDefault:out.length===0,sortOrder:out.length,lastUsedAt:0,createdAt:""});
    }
    return out;
  } catch { return entries; }
}
export function listAllowed(db, userId) {
  const uid = String(userId ?? "").trim();
  if (!db?.prepare || !uid) return [];
  if (!hasUserSlotsTable(db)) {
    return mergePrimaryAllSlots(db, uid, readLegacyUserSlotEntry(db, uid));
  }
  try {
    const rows = db
      .prepare(
        `SELECT user_id, slot_target, local_slot_id, remote_node_id, remote_slot_id,
                is_default, sort_order, last_used_at, created_at
         FROM user_slots
         WHERE user_id = ?
         ORDER BY sort_order ASC, created_at ASC, slot_target ASC`
      )
      .all(uid);
    if (!rows.length) {
      return mergePrimaryAllSlots(db, uid, readLegacyUserSlotEntry(db, uid));
    }
    return mergePrimaryAllSlots(db, uid, rows.map((r) => {
      const remoteNodeId = String(r.remote_node_id || "").trim();
      const remoteSlotId = String(r.remote_slot_id || "").trim();
      const isRemote = Boolean(remoteNodeId && remoteSlotId);
      const localSlotId = isRemote ? null : (String(r.local_slot_id || "").trim() || null);
      const target = String(r.slot_target || "").trim() || formatTarget({ localSlotId, remoteNodeId, remoteSlotId });
      return {
        userId: uid,
        target,
        slotTarget: target,
        localSlotId,
        remoteNodeId,
        remoteSlotId,
        isRemote,
        isDefault: Boolean(r.is_default),
        sortOrder: Number(r.sort_order || 0),
        lastUsedAt: Number(r.last_used_at || 0),
        createdAt: String(r.created_at || ""),
      };
    }));
  } catch {
    return [];
  }
}

export function getDefaultTarget(db, userId) {
  const allowed = listAllowed(db, userId);
  if (!allowed.length) return "";
  const def = allowed.find((a) => a.isDefault) || allowed[0];
  return def ? def.target : "";
}

export function getDefaultLocalSlotId(db, userId) {
  const allowed = listAllowed(db, userId);
  if (!allowed.length) return "";
  const def = allowed.find((a) => a.isDefault) || allowed[0];
  if (def && !def.isRemote && def.localSlotId) return def.localSlotId;
  const firstLocal = allowed.find((a) => !a.isRemote && a.localSlotId);
  return firstLocal?.localSlotId || "";
}

export function getAllowedLocalSlotIds(db, userId) {
  const allowed = listAllowed(db, userId);
  const set = new Set();
  for (const item of allowed) {
    if (!item.isRemote && item.localSlotId) {
      set.add(item.localSlotId);
    }
  }
  return set;
}

export function isAllowed(db, userId, targetOrSlotId) {
  const uid = String(userId ?? "").trim();
  const raw = String(targetOrSlotId ?? "").trim();
  if (!db?.prepare || !uid || !raw) return false;
  const parsed = parseTarget(raw);
  if (!parsed.target) return false;
  if (!parsed.isRemote && isPrimaryAllSlotsUser(db, uid)) {
    try { return Boolean(db.prepare("SELECT 1 AS x FROM gemini_slots WHERE id = ? AND enabled = 1").get(parsed.localSlotId)); } catch {}
  }
  if (!hasUserSlotsTable(db)) {
    const legacy = readLegacyUserSlotEntry(db, uid);
    return legacy.some((item) => item.target === parsed.target || (!parsed.isRemote && item.localSlotId === parsed.localSlotId));
  }
  try {
    const row = db
      .prepare("SELECT 1 AS x FROM user_slots WHERE user_id = ? AND slot_target = ? LIMIT 1")
      .get(uid, parsed.target);
    if (row) return true;
    const anyRow = db
      .prepare("SELECT 1 AS x FROM user_slots WHERE user_id = ? LIMIT 1")
      .get(uid);
    if (anyRow) return false;
    const legacy = readLegacyUserSlotEntry(db, uid);
    return legacy.some((item) => item.target === parsed.target || (!parsed.isRemote && item.localSlotId === parsed.localSlotId));
  } catch {
    return false;
  }
}

export function touchLastUsed(db, userId, slotTarget, nowMs = Date.now()) {
  const uid = String(userId ?? "").trim();
  const target = String(slotTarget ?? "").trim();
  if (!db?.prepare || !uid || !target || !hasUserSlotsTable(db)) return false;
  try {
    const info = db
      .prepare("UPDATE user_slots SET last_used_at = ? WHERE user_id = ? AND slot_target = ?")
      .run(Math.max(0, Math.floor(Number(nowMs) || Date.now())), uid, target);
    return Number(info?.changes || 0) > 0;
  } catch {
    return false;
  }
}

export function replaceAllowed(db, userId, targets = [], defaultTarget = "") {
  const uid = String(userId ?? "").trim();
  if (!db?.prepare || !uid) return { entries: [], defaultEntry: null };

  const deduped = [];
  const seen = new Set();
  for (const raw of Array.isArray(targets) ? targets : []) {
    const parsed =
      raw && typeof raw === "object"
        ? parseTarget(raw.target ?? raw.slotTarget ?? raw.slotId ?? raw.localSlotId ?? "", raw.remoteNodeId ?? "", raw.remoteSlotId ?? "")
        : parseTarget(raw);
    if (!parsed.target || seen.has(parsed.target)) continue;
    seen.add(parsed.target);
    deduped.push(parsed);
  }

  const normalizedDefault = parseTarget(defaultTarget || "").target;
  const effectiveDefaultTarget =
    deduped.length === 0
      ? ""
      : normalizedDefault && seen.has(normalizedDefault)
        ? normalizedDefault
        : deduped[0].target;

  const defaultEntry = deduped.find((d) => d.target === effectiveDefaultTarget) || null;
  const nowIso = new Date().toISOString();

  const mirrorToUsers = () => {
    try {
      const uCols = new Set(db.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
      if (!uCols.size) return;
      const slotIdVal = defaultEntry && !defaultEntry.isRemote ? defaultEntry.localSlotId : null;
      const rNodeVal = defaultEntry && defaultEntry.isRemote ? defaultEntry.remoteNodeId : "";
      const rSlotVal = defaultEntry && defaultEntry.isRemote ? defaultEntry.remoteSlotId : "";
      if (uCols.has("remote_node_id") && uCols.has("remote_slot_id")) {
        db.prepare("UPDATE users SET slot_id = ?, remote_node_id = ?, remote_slot_id = ? WHERE id = ?").run(
          slotIdVal,
          rNodeVal,
          rSlotVal,
          uid
        );
      } else {
        db.prepare("UPDATE users SET slot_id = ? WHERE id = ?").run(slotIdVal, uid);
      }
    } catch {}
  };

  if (!hasUserSlotsTable(db)) {
    mirrorToUsers();
    return {
      entries: defaultEntry
        ? [
            {
              userId: uid,
              ...defaultEntry,
              slotTarget: defaultEntry.target,
              isDefault: true,
              sortOrder: 0,
              lastUsedAt: 0,
              createdAt: nowIso,
            },
          ]
        : [],
      defaultEntry,
    };
  }

  const sp = "sp_user_slots_replace";
  db.exec(`SAVEPOINT ${sp};`);
  try {
    const existingRows = db
      .prepare("SELECT slot_target, last_used_at, created_at FROM user_slots WHERE user_id = ?")
      .all(uid);
    const metaByTarget = new Map(
      existingRows.map((r) => [
        String(r.slot_target),
        {
          lastUsedAt: Number(r.last_used_at || 0),
          createdAt: String(r.created_at || nowIso),
        },
      ])
    );

    db.prepare("DELETE FROM user_slots WHERE user_id = ?").run(uid);

    const ins = db.prepare(
      `INSERT INTO user_slots(
         user_id, slot_target, local_slot_id, remote_node_id, remote_slot_id,
         is_default, sort_order, last_used_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    deduped.forEach((item, idx) => {
      const prev = metaByTarget.get(item.target);
      ins.run(
        uid,
        item.target,
        item.isRemote ? null : item.localSlotId,
        item.isRemote ? item.remoteNodeId : "",
        item.isRemote ? item.remoteSlotId : "",
        item.target === effectiveDefaultTarget ? 1 : 0,
        idx,
        prev ? prev.lastUsedAt : 0,
        prev ? prev.createdAt : nowIso
      );
    });

    mirrorToUsers();
    db.exec(`RELEASE SAVEPOINT ${sp};`);
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
      db.exec(`RELEASE SAVEPOINT ${sp};`);
    } catch {}
    throw err;
  }

  return {
    entries: listAllowed(db, uid),
    defaultEntry,
  };
}
