import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, "../../data");
const DB_PATH = path.join(DATA_DIR, "control.db");
const SLOTS_DIR = path.join(DATA_DIR, "slots");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SLOTS_DIR, { recursive: true });

export const NODE_TYPE = String(process.env.NODE_TYPE || "master").trim().toLowerCase() === "slave"
  ? "slave"
  : "master";

export const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA busy_timeout = 5000;");
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

/** Canonical conversation id: Gemini's optional `c_` prefix is never stored. */
export const normalizeTombstoneCid = (c) => String(c ?? "").trim().replace(/^c_/, "").trim();
const normTombstoneCid = normalizeTombstoneCid;
/** SQL expression normalizing a cid column the same way (exact `c_` prefix). */
export const sqlNormCid = (col) => `(CASE WHEN substr(${col}, 1, 2) = 'c_' THEN substr(${col}, 3) ELSE ${col} END)`;
const dbTableExists = (targetDb, t) => {
  try { return Boolean(targetDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t)); }
  catch { return false; }
};

/**
 * Idempotent one-time normalization of legacy `c_`-prefixed ids across every
 * table that can resurrect a ghost. PK collisions keep the already-normalized
 * row and drop the prefixed duplicate. Safe on every startup / reconcile.
 */
export function normalizePrefixedConversationIds(targetDb) {
  const counts = { normalized: 0 };
  if (!targetDb?.prepare) return counts;
  const bump = (info) => { counts.normalized += Number(info?.changes || 0); };
  const simpleUpdate = (table, col, { orIgnore = false, deleteLeftovers = false } = {}) => {
    if (!dbTableExists(targetDb, table)) return;
    try {
      const cols = new Set(targetDb.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
      if (!cols.has(col)) return;
      bump(targetDb.prepare(
        `UPDATE ${orIgnore ? "OR IGNORE " : ""}${table} SET ${col} = substr(${col}, 3) WHERE substr(${col}, 1, 2) = 'c_'`
      ).run());
      if (deleteLeftovers) {
        // Rows that could not move because the normalized twin already exists.
        bump(targetDb.prepare(`DELETE FROM ${table} WHERE substr(${col}, 1, 2) = 'c_'`).run());
      }
    } catch {}
  };
  // Non-PK references first so logical/turn joins line up after the PK moves.
  simpleUpdate("user_conversations", "local_conv_id");
  simpleUpdate("user_media_assets", "cid");
  simpleUpdate("logical_conversations", "upstream_conv_id");
  simpleUpdate("conversation_turns", "source_upstream_cid");
  simpleUpdate("slot_migration_history", "from_upstream_cid");
  simpleUpdate("slot_migration_history", "to_upstream_cid");
  simpleUpdate("slot_migration_history", "local_conv_id");
  simpleUpdate("conversation_turns", "local_conv_id", { orIgnore: true, deleteLeftovers: true });
  // (slot_id, cid) primary-key tables.
  // shared_internal_conversations has a UNIQUE share_token index: moving a
  // row via INSERT..SELECT would conflict with its own token and lose the
  // share, so update in place and drop only true PK collisions.
  simpleUpdate("shared_internal_conversations", "cid", { orIgnore: true, deleteLeftovers: true });
  for (const table of ["deleted_conversations", "user_conversations",
                       "cached_conversation_texts"]) {
    if (!dbTableExists(targetDb, table)) continue;
    try {
      const cols = targetDb.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      if (!cols.includes("cid")) continue;
      const selectCols = cols.map((c) => (c === "cid" ? "substr(cid, 3) AS cid" : c)).join(", ");
      bump(targetDb.prepare(
        `INSERT OR IGNORE INTO ${table}(${cols.join(", ")}) SELECT ${selectCols} FROM ${table} WHERE substr(cid, 1, 2) = 'c_'`
      ).run());
      bump(targetDb.prepare(`DELETE FROM ${table} WHERE substr(cid, 1, 2) = 'c_'`).run());
    } catch {}
  }
  // logical_conversations: local_conv_id is the PK.
  if (dbTableExists(targetDb, "logical_conversations")) {
    try {
      const cols = targetDb.prepare("PRAGMA table_info(logical_conversations)").all().map((c) => c.name);
      if (cols.includes("local_conv_id")) {
        const selectCols = cols.map((c) => (c === "local_conv_id" ? "substr(local_conv_id, 3) AS local_conv_id" : c)).join(", ");
        bump(targetDb.prepare(
          `INSERT OR IGNORE INTO logical_conversations(${cols.join(", ")}) SELECT ${selectCols} FROM logical_conversations WHERE substr(local_conv_id, 1, 2) = 'c_'`
        ).run());
        bump(targetDb.prepare("DELETE FROM logical_conversations WHERE substr(local_conv_id, 1, 2) = 'c_'").run());
      }
    } catch {}
  }
  return counts;
}

// STRICT ZERO-BUSINESS-DATA SCHEMA (Red Line 3):
// Only accounts, system/proxy/relay config, Gemini slot metadata, cluster keys/nodes,
// web-user <-> slot bindings, and lightweight per-user conversation ID ownership.
db.exec(`
  CREATE TABLE IF NOT EXISTS system_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS gemini_slots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    proxy_override TEXT NOT NULL DEFAULT '',
    task_mode_policy TEXT NOT NULL DEFAULT 'auto',
    task_takeover_policy TEXT NOT NULL DEFAULT 'dedicated_only',
    account_tier TEXT NOT NULL DEFAULT '',
    account_tier_source TEXT NOT NULL DEFAULT '',
    account_tier_raw TEXT NOT NULL DEFAULT '',
    account_tier_updated_at INTEGER NOT NULL DEFAULT 0,
    account_tier_account TEXT NOT NULL DEFAULT '',
    quota_json TEXT NOT NULL DEFAULT '',
    quota_fetched_at INTEGER NOT NULL DEFAULT 0,
    profile_dir TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    enabled INTEGER NOT NULL DEFAULT 1,
    slot_id TEXT NULL REFERENCES gemini_slots(id) ON DELETE SET NULL,
    remote_node_id TEXT NOT NULL DEFAULT '',
    remote_slot_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS web_sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    active_slot_target TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS user_slots (
    user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slot_target    TEXT NOT NULL,
    local_slot_id  TEXT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
    remote_node_id TEXT NOT NULL DEFAULT '',
    remote_slot_id TEXT NOT NULL DEFAULT '',
    is_default     INTEGER NOT NULL DEFAULT 0,
    sort_order     INTEGER NOT NULL DEFAULT 0,
    last_used_at   INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL,
    PRIMARY KEY (user_id, slot_target)
  );
  CREATE INDEX IF NOT EXISTS idx_user_slots_local  ON user_slots(local_slot_id);
  CREATE INDEX IF NOT EXISTS idx_user_slots_remote ON user_slots(remote_node_id);

  CREATE TABLE IF NOT EXISTS user_conversations (
    slot_id TEXT NOT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
    cid TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (slot_id, cid)
  );

  CREATE INDEX IF NOT EXISTS idx_user_conversations_user_slot
    ON user_conversations(user_id, slot_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS user_scheduled_tasks (
    slot_id TEXT NOT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL DEFAULT '',
    schedule_text TEXT NOT NULL DEFAULT '',
    repeat_mode TEXT NOT NULL DEFAULT 'daily',
    run_time TEXT NOT NULL DEFAULT '',
    run_days TEXT NOT NULL DEFAULT '',
    run_date TEXT NOT NULL DEFAULT '',
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    status TEXT NOT NULL DEFAULT 'active',
    thread_cid TEXT NOT NULL DEFAULT '',
    last_run_cid TEXT NOT NULL DEFAULT '',
    last_run_subtitle TEXT NOT NULL DEFAULT '',
    last_run_at INTEGER NULL,
    has_unread_run INTEGER NOT NULL DEFAULT 0,
    run_cids_json TEXT NOT NULL DEFAULT '[]',
    auto_dispatch_at INTEGER NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (slot_id, task_id)
  );

  CREATE INDEX IF NOT EXISTS idx_user_scheduled_tasks_user_slot
    ON user_scheduled_tasks(user_id, slot_id, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_user_scheduled_tasks_dispatch
    ON user_scheduled_tasks(slot_id, status, auto_dispatch_at);

  CREATE TABLE IF NOT EXISTS cluster_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    key_prefix TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS cluster_nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    protocol TEXT NOT NULL DEFAULT 'http',
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 18848,
    base_url TEXT NOT NULL,
    api_key TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'unknown',
    latency_ms INTEGER NULL,
    last_seen_at TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    remote_slots_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

// Safe additive migration for existing control.db databases
{
  const userCols = new Set(db.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
  if (!userCols.has("remote_node_id")) {
    db.exec("ALTER TABLE users ADD COLUMN remote_node_id TEXT NOT NULL DEFAULT '';");
  }
  if (!userCols.has("remote_slot_id")) {
    db.exec("ALTER TABLE users ADD COLUMN remote_slot_id TEXT NOT NULL DEFAULT '';");
  }
  if (!userCols.has("preferences_json")) {
    db.exec("ALTER TABLE users ADD COLUMN preferences_json TEXT NOT NULL DEFAULT '{}';");
  }
  // On slave nodes, user_conversations stores Master userIds (which don't exist in Slave's local users table).
  // Rebuild user_conversations without FOREIGN KEY(user_id) if an existing Slave DB had the old FK constraint.
  try {
    const fks = db.prepare("PRAGMA foreign_key_list(user_conversations)").all();
    const hasUserFk = fks.some((fk) => String(fk?.table || "").toLowerCase() === "users");
    if (hasUserFk) {
      db.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE IF NOT EXISTS user_conversations_new (
          slot_id TEXT NOT NULL REFERENCES gemini_slots(id) ON DELETE CASCADE,
          cid TEXT NOT NULL,
          user_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (slot_id, cid)
        );
        INSERT OR IGNORE INTO user_conversations_new(slot_id, cid, user_id, created_at, updated_at)
          SELECT slot_id, cid, user_id, created_at, updated_at FROM user_conversations;
        DROP TABLE user_conversations;
        ALTER TABLE user_conversations_new RENAME TO user_conversations;
        CREATE INDEX IF NOT EXISTS idx_user_conversations_user_slot
          ON user_conversations(user_id, slot_id, updated_at DESC);
        PRAGMA foreign_keys = ON;
      `);
    }
  } catch {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}



/** Idempotent multi-slot schema & legacy backfill. Safe on injected/test DBs. */
export function ensureMultiSlotSchema(targetDb) {
  if (!targetDb?.prepare || typeof targetDb.exec !== "function") return;
  try {
    const hasUsers = dbTableExists(targetDb, "users");
    const hasSlots = dbTableExists(targetDb, "gemini_slots");
    if (hasUsers) {
      const localSlotFk = hasSlots ? "REFERENCES gemini_slots(id) ON DELETE CASCADE" : "";
      targetDb.exec(`
        CREATE TABLE IF NOT EXISTS user_slots (
          user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          slot_target    TEXT NOT NULL,
          local_slot_id  TEXT NULL ${localSlotFk},
          remote_node_id TEXT NOT NULL DEFAULT '',
          remote_slot_id TEXT NOT NULL DEFAULT '',
          is_default     INTEGER NOT NULL DEFAULT 0,
          sort_order     INTEGER NOT NULL DEFAULT 0,
          last_used_at   INTEGER NOT NULL DEFAULT 0,
          created_at     TEXT NOT NULL,
          PRIMARY KEY (user_id, slot_target)
        );
        CREATE INDEX IF NOT EXISTS idx_user_slots_local  ON user_slots(local_slot_id);
        CREATE INDEX IF NOT EXISTS idx_user_slots_remote ON user_slots(remote_node_id);
      `);
    }
    if (dbTableExists(targetDb, "web_sessions")) {
      const sessCols = new Set(targetDb.prepare("PRAGMA table_info(web_sessions)").all().map((c) => c.name));
      if (!sessCols.has("active_slot_target")) {
        targetDb.exec("ALTER TABLE web_sessions ADD COLUMN active_slot_target TEXT NOT NULL DEFAULT '';");
      }
    }
    if (hasUsers && dbTableExists(targetDb, "user_slots")) {
      const uCols = new Set(targetDb.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
      const hasRemoteCols = uCols.has("remote_node_id") && uCols.has("remote_slot_id");
      const users = targetDb
        .prepare(
          hasRemoteCols
            ? "SELECT id, slot_id, remote_node_id, remote_slot_id, created_at FROM users"
            : "SELECT id, slot_id, '' AS remote_node_id, '' AS remote_slot_id, created_at FROM users"
        )
        .all();
      const hasAnyRow = targetDb.prepare("SELECT 1 AS x FROM user_slots WHERE user_id = ? LIMIT 1");
      const insRow = targetDb.prepare(
        `INSERT OR IGNORE INTO user_slots(
           user_id, slot_target, local_slot_id, remote_node_id, remote_slot_id,
           is_default, sort_order, last_used_at, created_at
         ) VALUES (?, ?, ?, ?, ?, 1, 0, 0, ?)`
      );
      const hasSessions = dbTableExists(targetDb, "web_sessions");
      const updSessions = hasSessions
        ? targetDb.prepare(
            "UPDATE web_sessions SET active_slot_target = ? WHERE user_id = ? AND (active_slot_target IS NULL OR active_slot_target = '')"
          )
        : null;
      const nowIso = new Date().toISOString();
      for (const u of users) {
        if (hasAnyRow.get(u.id)) continue;
        const rn = String(u.remote_node_id || "").trim();
        const rs = String(u.remote_slot_id || "").trim();
        const sid = String(u.slot_id || "").trim();
        let target = "";
        let localSlotId = null;
        let remoteNodeId = "";
        let remoteSlotId = "";
        if (rn && rs) {
          target = `node:${rn}:${rs}`;
          remoteNodeId = rn;
          remoteSlotId = rs;
        } else if (sid) {
          target = sid;
          localSlotId = sid;
        }
        if (!target) continue;
        try {
          insRow.run(u.id, target, localSlotId, remoteNodeId, remoteSlotId, String(u.created_at || nowIso));
          if (updSessions) {
            updSessions.run(target, u.id);
          }
        } catch {}
      }
    }
  } catch {}
}
ensureMultiSlotSchema(db);

/** Idempotent Task-mode slot policy columns (safe defaults: Task auto,
 * takeover dedicated-only). Works on injected/test DBs too. */
export function ensureTaskPolicyColumns(targetDb) {
  if (!targetDb?.prepare) return;
  try {
    const cols = new Set(targetDb.prepare("PRAGMA table_info(gemini_slots)").all().map((c) => c.name));
    if (!cols.size) return;
    if (!cols.has("task_mode_policy")) {
      targetDb.exec("ALTER TABLE gemini_slots ADD COLUMN task_mode_policy TEXT NOT NULL DEFAULT 'auto';");
    }
    if (!cols.has("task_takeover_policy")) {
      targetDb.exec("ALTER TABLE gemini_slots ADD COLUMN task_takeover_policy TEXT NOT NULL DEFAULT 'dedicated_only';");
    }
    if (!cols.has("account_tier")) {
      targetDb.exec("ALTER TABLE gemini_slots ADD COLUMN account_tier TEXT NOT NULL DEFAULT '';");
    }
    if (!cols.has("account_tier_source")) {
      targetDb.exec("ALTER TABLE gemini_slots ADD COLUMN account_tier_source TEXT NOT NULL DEFAULT '';");
    }
    if (!cols.has("account_tier_raw")) {
      targetDb.exec("ALTER TABLE gemini_slots ADD COLUMN account_tier_raw TEXT NOT NULL DEFAULT '';");
    }
    if (!cols.has("account_tier_updated_at")) {
      targetDb.exec("ALTER TABLE gemini_slots ADD COLUMN account_tier_updated_at INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cols.has("account_tier_account")) {
      targetDb.exec("ALTER TABLE gemini_slots ADD COLUMN account_tier_account TEXT NOT NULL DEFAULT '';");
    }
    if (!cols.has("quota_json")) {
      targetDb.exec("ALTER TABLE gemini_slots ADD COLUMN quota_json TEXT NOT NULL DEFAULT '';");
    }
    if (!cols.has("quota_fetched_at")) {
      targetDb.exec("ALTER TABLE gemini_slots ADD COLUMN quota_fetched_at INTEGER NOT NULL DEFAULT 0;");
    }
    healLegacyAccountTierRows(targetDb);
  } catch {}
}

/**
 * Self-heal legacy or poisoned tier rows without manual SQL:
 * Only rows with account_tier_source = 'usage' and a valid tier ('free'|'plus'|'pro'|'ultra')
 * are authoritative. Legacy rows (empty source, old 'badge' source, or invalid tier values)
 * are reset to explicit unknown ('') so the slot re-probes /usage automatically.
 */
export function healLegacyAccountTierRows(targetDb) {
  if (!targetDb?.prepare) return 0;
  try {
    const cols = new Set(targetDb.prepare("PRAGMA table_info(gemini_slots)").all().map((c) => c.name));
    if (!cols.has("account_tier") || !cols.has("account_tier_source")) return 0;
    const hasRaw = cols.has("account_tier_raw");
    const hasUpdated = cols.has("account_tier_updated_at");
    const hasAccount = cols.has("account_tier_account");
    const sets = ["account_tier = ''", "account_tier_source = ''"];
    if (hasRaw) sets.push("account_tier_raw = ''");
    if (hasUpdated) sets.push("account_tier_updated_at = 0");
    if (hasAccount) sets.push("account_tier_account = ''");
    const res = targetDb
      .prepare(
        `UPDATE gemini_slots
         SET ${sets.join(", ")}
         WHERE (account_tier != '' AND (lower(trim(account_tier_source)) != 'usage' OR lower(trim(account_tier)) NOT IN ('free', 'plus', 'pro', 'ultra')))
            OR (account_tier = '' AND account_tier_source != '')`
      )
      .run();
    const healed = Number(res?.changes || 0);
    if (healed > 0) {
      try {
        console.info("[tier] self-healed legacy/unverified DB rows", { clearedCount: healed });
      } catch {}
    }
    return healed;
  } catch {
    return 0;
  }
}
ensureTaskPolicyColumns(db);

export function ensureIsolationSchema(targetDb) {
  if (!targetDb || typeof targetDb.exec !== "function") return;
  try {
    targetDb.exec(`
      CREATE TABLE IF NOT EXISTS user_conversations (
        slot_id TEXT NOT NULL, cid TEXT NOT NULL, user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (slot_id, cid));
      CREATE TABLE IF NOT EXISTS shared_internal_conversations (
        slot_id TEXT NOT NULL, cid TEXT NOT NULL, owner_user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY (slot_id, cid));
      CREATE TABLE IF NOT EXISTS user_media_assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT, slot_id TEXT NOT NULL, user_id TEXT NOT NULL,
        cid TEXT NOT NULL DEFAULT '', media_id TEXT NOT NULL DEFAULT '',
        url_hash TEXT NOT NULL, upstream_url TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'image', prompt TEXT NOT NULL DEFAULT '',
        mime_type TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
        UNIQUE(slot_id, user_id, url_hash));
      CREATE INDEX IF NOT EXISTS idx_user_media_assets_owner ON user_media_assets(slot_id, user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_user_media_assets_cid ON user_media_assets(slot_id, cid);
      CREATE TABLE IF NOT EXISTS deleted_conversations (
        slot_id TEXT NOT NULL,
        cid TEXT NOT NULL,
        owner_user_id TEXT NOT NULL DEFAULT '',
        deleted_by_user_id TEXT NOT NULL DEFAULT '',
        deleted_at INTEGER NOT NULL,
        reason TEXT NOT NULL DEFAULT 'user_delete',
        upstream_delete_status TEXT NOT NULL DEFAULT 'skipped',
        upstream_delete_attempts INTEGER NOT NULL DEFAULT 0,
        upstream_deleted_at INTEGER NULL,
        last_upstream_error TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (slot_id, cid)
      );
      CREATE INDEX IF NOT EXISTS idx_deleted_conversations_slot_status
        ON deleted_conversations(slot_id, upstream_delete_status, deleted_at DESC);
    `);
    const addCols=(table,cols)=>{
      const have=new Set(targetDb.prepare(`PRAGMA table_info(${table})`).all().map(c=>c.name));
      if(!have.size) return;
      for(const [n,d] of cols) if(!have.has(n)) targetDb.exec(`ALTER TABLE ${table} ADD COLUMN ${n} ${d};`);
    };
    addCols("user_conversations",[["title","TEXT NOT NULL DEFAULT ''"],["is_pinned","INTEGER NOT NULL DEFAULT 0"],["pinned_at","INTEGER"],["last_message_at","INTEGER NOT NULL DEFAULT 0"],["snippet","TEXT NOT NULL DEFAULT ''"],["deleted_at","INTEGER"],["source","TEXT NOT NULL DEFAULT 'platform'"],["local_conv_id","TEXT NOT NULL DEFAULT ''"],["upstream_rank","INTEGER"],["upstream_rank_synced_at","INTEGER NOT NULL DEFAULT 0"],["mode","TEXT NOT NULL DEFAULT ''"]]);
    addCols("shared_internal_conversations",[["share_token","TEXT NOT NULL DEFAULT ''"],["revoked_at","INTEGER"]]);
    targetDb.exec(`
      CREATE INDEX IF NOT EXISTS idx_user_conversations_user_list ON user_conversations(slot_id, user_id, deleted_at, is_pinned DESC, last_message_at DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_user_conversations_slot_list ON user_conversations(slot_id, deleted_at, is_pinned DESC, last_message_at DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_user_conversations_local_conv ON user_conversations(local_conv_id);
      CREATE INDEX IF NOT EXISTS idx_user_conversations_rank ON user_conversations(slot_id, user_id, deleted_at, is_pinned DESC, upstream_rank ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_shared_internal_token ON shared_internal_conversations(share_token) WHERE share_token <> '';
    `);
    // Backfill share tokens for legacy rows (raw cid alone must never grant access).
    try {
      const rows=targetDb.prepare("SELECT slot_id,cid FROM shared_internal_conversations WHERE share_token=''").all();
      const upd=targetDb.prepare("UPDATE shared_internal_conversations SET share_token=? WHERE slot_id=? AND cid=? AND share_token=''");
      for(const r of rows) upd.run(crypto.randomBytes(24).toString("base64url"),r.slot_id,r.cid);
    } catch {}
    // Delete permanence: any pre-existing soft-deleted row becomes a durable
    // tombstone (upstream Google side is ignored by design: status 'skipped'),
    // then every local trace of that exact (slot_id, cid) pair is purged.
    try {
      const softDeleted = targetDb.prepare(
        "SELECT slot_id, cid, user_id, deleted_at FROM user_conversations WHERE deleted_at IS NOT NULL"
      ).all();
      if (softDeleted.length) {
        const ins = targetDb.prepare(`INSERT INTO deleted_conversations
            (slot_id, cid, owner_user_id, deleted_by_user_id, deleted_at, reason, upstream_delete_status)
          VALUES (?, ?, ?, ?, ?, 'user_delete', 'skipped')
          ON CONFLICT(slot_id, cid) DO NOTHING`);
        for (const r of softDeleted) {
          const clean = normTombstoneCid(r.cid);
          if (clean) ins.run(r.slot_id, clean, r.user_id || "", r.user_id || "", r.deleted_at);
        }
        for (const t of ["shared_internal_conversations", "user_media_assets", "cached_conversation_texts"]) {
          try { targetDb.exec(`DELETE FROM ${t} WHERE EXISTS (
            SELECT 1 FROM deleted_conversations d WHERE d.slot_id = ${t}.slot_id
              AND ${sqlNormCid("d.cid")} = ${sqlNormCid(`${t}.cid`)})`); } catch {}
        }
        targetDb.exec("DELETE FROM user_conversations WHERE deleted_at IS NOT NULL;");
        // Ownership rows linked to a tombstoned logical id (any slot) are ghosts.
        try { targetDb.exec(`DELETE FROM user_conversations WHERE local_conv_id <> '' AND EXISTS (
          SELECT 1 FROM deleted_conversations d
           WHERE ${sqlNormCid("d.cid")} = ${sqlNormCid("user_conversations.local_conv_id")})`); } catch {}
      }
    } catch {}
    // Idempotent meta backfill where source tables already exist.
    try { targetDb.exec(`UPDATE user_conversations SET
      updated_at=CASE WHEN updated_at=0 AND created_at>0 THEN created_at ELSE updated_at END
      WHERE updated_at=0 AND created_at>0;`); } catch {}
    try { targetDb.exec(`UPDATE user_conversations SET
      title=CASE WHEN title='' THEN COALESCE((SELECT title FROM cached_conversation_texts c WHERE c.slot_id=user_conversations.slot_id AND c.cid=user_conversations.cid),'') ELSE title END,
      last_message_at=CASE WHEN last_message_at=0 THEN updated_at ELSE last_message_at END
      WHERE title='' OR (last_message_at=0 AND updated_at>0);`); } catch {}
    try { targetDb.exec(`UPDATE user_conversations SET last_message_at=updated_at WHERE last_message_at=0 AND updated_at>0;`); } catch {}
    // Backfill & heal mode='task' across cached_conversation_lists, user_conversations,
    // logical_conversations, and cached_conversation_texts (including pre-6f9aa08 rows
    // with mode='' or poisoned mode='chat' after follow-ups from the Chat picker).
    const taskCacheWhere = `(
      c.task_meta_json LIKE '%"mode":"task"%'
      OR c.task_meta_json LIKE '%"hasComputerUse":true%'
      OR (c.task_meta_json LIKE '%"planStatusText":"%' AND c.task_meta_json NOT LIKE '%"planStatusText":""%')
      OR c.task_meta_json LIKE '%"pendingConfirmation":true%'
      OR c.turns_json LIKE '%"goalStatus":{%"%'
      OR (c.turns_json LIKE '%"steps":[{%' AND json_valid(c.turns_json) AND EXISTS (
        SELECT 1 FROM json_each(c.turns_json) jt
         WHERE json_array_length(json_extract(jt.value, '$.thinking.steps')) > 0
      ))
      OR c.turns_json LIKE '%"actionConfirmation":{%"%'
      OR c.turns_json LIKE '%"waitingForUser":{"active":true%'
      OR c.turns_json LIKE '%"source":"artifact"%'
      OR c.turns_json LIKE '%"remy-%'
    )`;
    const taskTurnWhere = `(
      ct.thinking_json LIKE '%"steps":[{%'
      OR ct.extra_json LIKE '%"goalStatus":{%"%'
      OR ct.extra_json LIKE '%"source":"artifact"%'
    )`;
    // 1. Heal user_conversations.mode='task' from cached_conversation_lists before rank backfill.
    try {
      const listsForTask = targetDb.prepare(
        "SELECT slot_id, items_json, pinned_json FROM cached_conversation_lists"
      ).all();
      const markTaskFromList = targetDb.prepare(
        `UPDATE user_conversations SET mode = 'task', upstream_rank = NULL, upstream_rank_synced_at = 0
          WHERE slot_id = ? AND cid IN (?, ?) AND mode <> 'task'`
      );
      for (const row of listsForTask) {
        for (const key of ["pinned_json", "items_json"]) {
          let arr = [];
          try { arr = JSON.parse(row[key] || "[]"); } catch {}
          for (const it of (Array.isArray(arr) ? arr : [])) {
            const isTask =
              String(it?.mode || "").toLowerCase() === "task" ||
              it?.hasTask === true ||
              (typeof it?.url === "string" && /\/agent\//i.test(it.url));
            if (!isTask) continue;
            const cid = normTombstoneCid(it?.cid || it?.id);
            if (cid) markTaskFromList.run(row.slot_id, cid, `c_${cid}`);
          }
        }
      }
    } catch {}
    // 2. Heal user_conversations.mode='task' from logical_conversations, conversation_turns, cached_conversation_texts.
    try { targetDb.exec(`UPDATE user_conversations SET mode='task'
      WHERE mode <> 'task' AND EXISTS (
        SELECT 1 FROM logical_conversations l
         WHERE ((user_conversations.local_conv_id <> '' AND ${sqlNormCid("l.local_conv_id")} = ${sqlNormCid("user_conversations.local_conv_id")})
                OR (l.active_slot_id = user_conversations.slot_id AND ${sqlNormCid("l.upstream_conv_id")} = ${sqlNormCid("user_conversations.cid")}))
           AND l.mode = 'task'
      );`); } catch {}
    try { targetDb.exec(`UPDATE user_conversations SET mode='task'
      WHERE mode <> 'task' AND EXISTS (
        SELECT 1 FROM conversation_turns ct
         WHERE ((user_conversations.local_conv_id <> '' AND ${sqlNormCid("ct.local_conv_id")} = ${sqlNormCid("user_conversations.local_conv_id")})
                OR ${sqlNormCid("ct.local_conv_id")} = ${sqlNormCid("user_conversations.cid")})
           AND ${taskTurnWhere}
      );`); } catch {}
    try { targetDb.exec(`UPDATE user_conversations SET mode='task'
      WHERE mode <> 'task' AND EXISTS (
        SELECT 1 FROM cached_conversation_texts c
         WHERE c.slot_id = user_conversations.slot_id
           AND ${sqlNormCid("c.cid")} = ${sqlNormCid("user_conversations.cid")}
           AND ${taskCacheWhere}
      );`); } catch {}
    // 3. Heal logical_conversations.mode='task' (and clear poisoned model='auto' on Task rows).
    try { targetDb.exec(`UPDATE logical_conversations SET mode='task'
      WHERE mode <> 'task' AND EXISTS (
        SELECT 1 FROM user_conversations uc
         WHERE uc.mode = 'task' AND (
           (uc.local_conv_id <> '' AND ${sqlNormCid("uc.local_conv_id")} = ${sqlNormCid("logical_conversations.local_conv_id")})
           OR (uc.slot_id = logical_conversations.active_slot_id AND ${sqlNormCid("uc.cid")} = ${sqlNormCid("logical_conversations.upstream_conv_id")})
           OR (uc.slot_id = logical_conversations.active_slot_id AND ${sqlNormCid("uc.cid")} = ${sqlNormCid("logical_conversations.local_conv_id")})
         )
      );`); } catch {}
    try { targetDb.exec(`UPDATE logical_conversations SET mode='task'
      WHERE mode <> 'task' AND EXISTS (
        SELECT 1 FROM conversation_turns ct
         WHERE ${sqlNormCid("ct.local_conv_id")} = ${sqlNormCid("logical_conversations.local_conv_id")}
           AND ${taskTurnWhere}
      );`); } catch {}
    try { targetDb.exec(`UPDATE logical_conversations SET mode='task'
      WHERE mode <> 'task' AND EXISTS (
        SELECT 1 FROM cached_conversation_texts c
         WHERE c.slot_id = logical_conversations.active_slot_id
           AND (${sqlNormCid("c.cid")} = ${sqlNormCid("logical_conversations.upstream_conv_id")}
                OR ${sqlNormCid("c.cid")} = ${sqlNormCid("logical_conversations.local_conv_id")})
           AND ${taskCacheWhere}
      );`); } catch {}
    try { targetDb.exec(`UPDATE logical_conversations SET model = '' WHERE mode = 'task' AND lower(model) = 'auto';`); } catch {}
    // 4. Heal cached_conversation_texts.task_meta_json for Task rows (without touching updated_at).
    try {
      const taskCacheRows = targetDb.prepare(
        `SELECT c.slot_id, c.cid, c.task_meta_json
           FROM cached_conversation_texts c
          WHERE (c.task_meta_json NOT LIKE '%"mode":"task"%' OR lower(c.task_meta_json) LIKE '%"model":"auto"%')
            AND (
              EXISTS (
                SELECT 1 FROM user_conversations uc
                 WHERE uc.slot_id = c.slot_id
                   AND ${sqlNormCid("uc.cid")} = ${sqlNormCid("c.cid")}
                   AND uc.mode = 'task'
              )
              OR ${taskCacheWhere}
            )
          LIMIT 2000`
      ).all();
      const updCacheMeta = targetDb.prepare(
        "UPDATE cached_conversation_texts SET task_meta_json = ? WHERE slot_id = ? AND cid = ?"
      );
      for (const r of taskCacheRows) {
        let meta = {};
        try { meta = JSON.parse(r.task_meta_json || "{}"); } catch {}
        if (!meta || typeof meta !== "object") meta = {};
        meta.mode = "task";
        if (String(meta.model || "").trim().toLowerCase() === "auto") {
          delete meta.model;
        }
        updCacheMeta.run(JSON.stringify(meta), r.slot_id, r.cid);
      }
    } catch {}
    // 5. Clear upstream_rank on all Task rows AFTER all backfills so they interleave chronologically.
    try { targetDb.exec(`UPDATE user_conversations SET upstream_rank = NULL, upstream_rank_synced_at = 0 WHERE mode = 'task';`); } catch {}
    // Startup rank backfill: cached sidebar lists are in true upstream
    // newest-first order, so their array index heals pre-rank rows whose
    // last_message_at was poisoned by list-sync loop stamping. Only
    // rows older than the cached sync are stamped, so a local send made
    // after that sync keeps sorting above the ranked list. Task rows
    // (/agent/) live in a separate namespace and are excluded.
    try {
      const lists = targetDb.prepare(
        "SELECT slot_id, items_json, pinned_json, synced_at FROM cached_conversation_lists"
      ).all();
      const updRank = targetDb.prepare(
        `UPDATE user_conversations SET upstream_rank = ?, upstream_rank_synced_at = ?
          WHERE slot_id = ? AND cid IN (?, ?) AND mode <> 'task'
            AND (upstream_rank IS NULL OR upstream_rank_synced_at < ?)`
      );
      const stampUnlisted = targetDb.prepare(
        `UPDATE user_conversations SET upstream_rank_synced_at = ?
          WHERE slot_id = ? AND mode <> 'task' AND upstream_rank_synced_at < ?
            AND COALESCE(NULLIF(last_message_at, 0), updated_at) <= ?`
      );
      for (const row of lists) {
        const syncedAt = Number(row.synced_at || 0);
        if (!syncedAt) continue;
        for (const key of ["pinned_json", "items_json"]) {
          let arr = [];
          try { arr = JSON.parse(row[key] || "[]"); } catch {}
          let chatRank = 0;
          for (const it of (Array.isArray(arr) ? arr : [])) {
            const isTask = String(it?.mode || "").toLowerCase() === "task" || it?.hasTask === true || (typeof it?.url === "string" && /\/agent\//i.test(it.url));
            if (isTask) continue;
            const cid = normTombstoneCid(it?.cid || it?.id);
            if (cid) updRank.run(chatRank++, syncedAt, row.slot_id, cid, `c_${cid}`, syncedAt);
          }
        }
        stampUnlisted.run(syncedAt, row.slot_id, syncedAt, syncedAt);
      }
    } catch {}
    try { targetDb.exec(`UPDATE user_conversations SET
      title=CASE WHEN title='' THEN COALESCE((SELECT title FROM logical_conversations l WHERE l.active_slot_id=user_conversations.slot_id AND l.upstream_conv_id=user_conversations.cid),'') ELSE title END,
      is_pinned=CASE WHEN is_pinned=0 THEN COALESCE((SELECT pinned FROM logical_conversations l WHERE l.active_slot_id=user_conversations.slot_id AND l.upstream_conv_id=user_conversations.cid),0) ELSE is_pinned END
      WHERE title='' OR is_pinned=0;`); } catch {}
  } catch {}
}
/** Durable delete-permanence check. Empty slotId matches a tombstone on any slot.
 *  Legacy `c_`-prefixed tombstone rows match too (pre-normalization DBs). */
export function isConversationTombstoned(targetDb, slotId, cid) {
  const cleanCid = normTombstoneCid(cid);
  const sid = String(slotId ?? "").trim();
  if (!targetDb?.prepare || !cleanCid) return false;
  try {
    const row = sid
      ? targetDb.prepare("SELECT 1 AS x FROM deleted_conversations WHERE slot_id = ? AND cid IN (?, ?)").get(sid, cleanCid, `c_${cleanCid}`)
      : targetDb.prepare("SELECT 1 AS x FROM deleted_conversations WHERE cid IN (?, ?) LIMIT 1").get(cleanCid, `c_${cleanCid}`);
    return Boolean(row);
  } catch { return false; }
}

export function getConversationTombstone(targetDb, slotId, cid) {
  const cleanCid = normTombstoneCid(cid);
  const sid = String(slotId ?? "").trim();
  if (!targetDb?.prepare || !cleanCid) return null;
  try {
    const row = sid
      ? targetDb.prepare("SELECT * FROM deleted_conversations WHERE slot_id = ? AND cid IN (?, ?) ORDER BY deleted_at DESC LIMIT 1").get(sid, cleanCid, `c_${cleanCid}`)
      : targetDb.prepare("SELECT * FROM deleted_conversations WHERE cid IN (?, ?) ORDER BY deleted_at DESC LIMIT 1").get(cleanCid, `c_${cleanCid}`);
    if (!row) return null;
    return {
      slotId: row.slot_id, cid: normTombstoneCid(row.cid),
      ownerUserId: row.owner_user_id || "", deletedByUserId: row.deleted_by_user_id || "",
      deletedAt: Number(row.deleted_at) || 0, reason: row.reason || "user_delete",
      upstreamDeleteStatus: row.upstream_delete_status || "skipped",
      upstreamDeleteAttempts: Number(row.upstream_delete_attempts) || 0,
      upstreamDeletedAt: row.upstream_deleted_at ? Number(row.upstream_deleted_at) : null,
      lastUpstreamError: row.last_upstream_error || "",
    };
  } catch { return null; }
}

export function getUserByUsernameCaseInsensitive(username, targetDb=db) {
  const name=String(username??"").trim(); if(!name||!targetDb?.prepare) return null;
  try { return targetDb.prepare("SELECT * FROM users WHERE lower(username)=lower(?) LIMIT 1").get(name)||null; } catch { return null; }
}

export function ensureMigrationSchema(targetDb) {
  if (!targetDb || typeof targetDb.exec !== "function") return;
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS logical_conversations (
      local_conv_id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT 'New chat',
      active_slot_id TEXT NOT NULL DEFAULT '',
      active_slot_name TEXT NOT NULL DEFAULT '',
      upstream_conv_id TEXT NOT NULL DEFAULT '',
      migration_gen INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL DEFAULT 'chat',
      model TEXT NOT NULL DEFAULT '',
      active_bridge_host_id TEXT NOT NULL DEFAULT '',
      active_bridge_token_id TEXT NOT NULL DEFAULT '',
      active_bridge_session_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_logical_conv_owner
      ON logical_conversations(owner_user_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_logical_conv_upstream
      ON logical_conversations(active_slot_id, upstream_conv_id);

    CREATE TABLE IF NOT EXISTS conversation_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      local_conv_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'bridge_result')),
      markdown TEXT NOT NULL DEFAULT '',
      thinking_json TEXT NOT NULL DEFAULT '{}',
      attachments_meta_json TEXT NOT NULL DEFAULT '[]',
      extra_json TEXT NOT NULL DEFAULT '{}',
      is_migration_injection INTEGER NOT NULL DEFAULT 0,
      source_slot_id TEXT NOT NULL DEFAULT '',
      source_upstream_cid TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (local_conv_id, turn_index, is_migration_injection)
    );

    CREATE INDEX IF NOT EXISTS idx_conv_turns_clean
      ON conversation_turns(local_conv_id, is_migration_injection, turn_index ASC);

    CREATE TABLE IF NOT EXISTS slot_migration_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      local_conv_id TEXT NOT NULL,
      migration_gen INTEGER NOT NULL,
      from_slot_id TEXT NOT NULL,
      from_slot_name TEXT NOT NULL DEFAULT '',
      from_upstream_cid TEXT NOT NULL,
      to_slot_id TEXT NOT NULL,
      to_slot_name TEXT NOT NULL DEFAULT '',
      to_upstream_cid TEXT NOT NULL,
      packed_bytes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'committed'
        CHECK (status IN ('committed', 'rolled_back')),
      reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_slot_mig_conv
      ON slot_migration_history(local_conv_id, migration_gen ASC);
  `);

  try {
    const ucCols = new Set(targetDb.prepare("PRAGMA table_info(user_conversations)").all().map((c) => c.name));
    if (ucCols.size > 0 && !ucCols.has("local_conv_id")) {
      targetDb.exec("ALTER TABLE user_conversations ADD COLUMN local_conv_id TEXT NOT NULL DEFAULT '';");
    }
  } catch {}


  ensureTaskPolicyColumns(targetDb);
  ensureIsolationSchema(targetDb);
  try {
    const uCols = new Set(targetDb.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
    if (uCols.size > 0 && !uCols.has("preferences_json")) {
      targetDb.exec("ALTER TABLE users ADD COLUMN preferences_json TEXT NOT NULL DEFAULT '{}';");
    }
  } catch {}
}

ensureMigrationSchema(db);

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, expected] = stored.split(":");
  const actualBuf = crypto.scryptSync(String(password), salt, 32);
  const expectedBuf = Buffer.from(expected, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function getConfig(key, fallback = "") {
  const row = db.prepare("SELECT value FROM system_config WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

export function setConfig(key, value) {
  db.prepare(
    "INSERT INTO system_config(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, String(value));
}

export function getAllConfig() {
  const rows = db.prepare("SELECT key, value FROM system_config").all();
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

// Seed default system config & initial admin account + default slot (atomic across concurrent starts)
function seedDefaults() {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const defaults = {
      default_proxy: process.env.DEFAULT_PROXY || process.env.DEFAULT_PROXY_URL || process.env.PROXY_URL || "direct",
      relay_provider: process.env.RELAY_PROVIDER || "local-10808",
      relay_base_url: process.env.RELAY_BASE_URL || "",
      relay_secret: process.env.RELAY_SECRET || crypto.randomBytes(32).toString("hex"),
      site_domain: process.env.SITE_DOMAIN || "",
      chunk_size_bytes: String(16 * 1024 * 1024),
    };
    const insertCfg = db.prepare("INSERT OR IGNORE INTO system_config(key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(defaults)) {
      insertCfg.run(k, String(v));
    }

    const now = new Date().toISOString();
    const existingAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
    if (!existingAdmin) {
      const adminUser = String(process.env.ADMIN_INIT_USER || "user").trim() || "user";
      const envAdminPw = String(process.env.ADMIN_INIT_PASSWORD || "").trim();
      const adminPw = envAdminPw || "password";
      const info = db
        .prepare(
          "INSERT OR IGNORE INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, 'admin', 1, NULL, ?, ?)"
        )
        .run(crypto.randomUUID(), adminUser, hashPassword(adminPw), now, now);
      if (info.changes > 0) {
        if (!envAdminPw || adminPw === "password") {
          console.warn(
            `[DB Bootstrap] [SECURITY WARNING] Initialized admin account "${adminUser}" using the default password. PLEASE CHANGE BOTH USERNAME AND PASSWORD IMMEDIATELY!`
          );
        } else if (adminUser === "user") {
          console.warn(
            `[DB Bootstrap] [SECURITY WARNING] Initialized admin account "${adminUser}" from ADMIN_INIT_PASSWORD (default username in use). PLEASE RENAME THE ADMIN USERNAME IMMEDIATELY!`
          );
        } else {
          console.log(`[DB Bootstrap] Initialized admin account "${adminUser}" from ADMIN_INIT_PASSWORD.`);
        }
      }
    }

    const slotCount = db.prepare("SELECT COUNT(*) as c FROM gemini_slots").get().c;
    if (slotCount === 0) {
      const slotId = "slot-" + crypto.randomBytes(4).toString("hex");
      const profileDir = path.join(SLOTS_DIR, slotId, "profile");
      fs.mkdirSync(profileDir, { recursive: true });
      const slotInfo = db
        .prepare(
          "INSERT OR IGNORE INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, ?, 1, '', ?, ?, ?)"
        )
        .run(slotId, "Gemini-Slot-1", "Default Gemini browser session slot #1", profileDir, now, now);
      if (slotInfo.changes > 0) {
        db.prepare("UPDATE users SET slot_id = ? WHERE role = 'admin' AND slot_id IS NULL").run(slotId);
        try {
          const admins = db.prepare("SELECT id FROM users WHERE role = 'admin' AND slot_id = ?").all(slotId);
          const insAdminSlot = db.prepare(
            `INSERT OR IGNORE INTO user_slots(
               user_id, slot_target, local_slot_id, remote_node_id, remote_slot_id,
               is_default, sort_order, last_used_at, created_at
             ) VALUES (?, ?, ?, '', '', 1, 0, 0, ?)`
          );
          for (const a of admins) {
            insAdminSlot.run(a.id, slotId, slotId, now);
          }
        } catch {}
      }
    }

    // Optional Slave node pre-seeded connection key for zero-click Docker Compose cluster deployments
    const envSlaveKey = String(process.env.SLAVE_INIT_KEY || "").trim();
    if (NODE_TYPE === "slave" && envSlaveKey && envSlaveKey.length >= 12) {
      const keyCount = db.prepare("SELECT COUNT(*) as c FROM cluster_keys").get().c;
      if (keyCount === 0) {
        const keyHash = crypto.createHash("sha256").update(envSlaveKey).digest("hex");
        const prefix = envSlaveKey.length > 12 ? `${envSlaveKey.slice(0, 10)}...` : `${envSlaveKey.slice(0, 4)}...`;
        db.prepare(
          "INSERT OR IGNORE INTO cluster_keys(id, name, key_hash, key_prefix, enabled, created_at, last_used_at) VALUES (?, ?, ?, ?, 1, ?, '')"
        ).run("ck-" + crypto.randomBytes(4).toString("hex"), "Environment-initialized key", keyHash, prefix, now);
        console.log(`[DB Bootstrap] Seeded initial Slave cluster connection key from SLAVE_INIT_KEY (${prefix}).`);
      }
    }
    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {}
    throw err;
  }
}

seedDefaults();
ensureMultiSlotSchema(db);

export const Paths = { DATA_DIR, DB_PATH, SLOTS_DIR };
