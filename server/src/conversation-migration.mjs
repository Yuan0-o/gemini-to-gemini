import crypto from "node:crypto";
import { ensureMigrationSchema, isConversationTombstoned } from "./db.mjs";

export function renderSlotMigrationContextPrompt({
  earlySummary = "",
  recentTurns = [],
  latestUserMessage = "",
} = {}) {
  const sections = [];
  sections.push(
    "[SLOT_MIGRATION_CONTEXT]\nBelow is a context snapshot for seamlessly continuing the same conversation across accounts. Inherit the full context and reply to the final [Latest user message]. **Do not** mention or explain the slot switch/migration to the user."
  );

  if (String(earlySummary || "").trim()) {
    sections.push(`### [Key points from earlier in the conversation]\n${String(earlySummary).trim()}`);
  }

  if (Array.isArray(recentTurns) && recentTurns.length > 0) {
    const rendered = recentTurns
      .map((t) => {
        const tag = t.role === "user" ? "User" : "Assistant";
        const atts = Array.isArray(t.attachmentsMeta) ? t.attachmentsMeta : [];
        const attNotes = atts
          .map((a) => {
            const name = String(a?.name || a?.filename || "Untitled attachment").trim();
            const mime = String(a?.mimeType || a?.kind || "file").trim();
            return `[Historical cloud attachment: ${name} (${mime}) — not directly readable across slots; re-upload it if you need to view it]`;
          })
          .join("\n");
        const body = String(t.markdown || "").trim();
        const combined = [body, attNotes].filter(Boolean).join("\n");
        return `[${tag}]\n${combined}`;
      })
      .join("\n\n");
    sections.push(`### [Recent conversation, verbatim]\n${rendered}`);
  }

  sections.push(`### [Latest user message]\n${String(latestUserMessage || "").trim()}`);
  return sections.join("\n\n");
}

export const MAX_MIGRATION_CONTEXT_BYTES = 20 * 1024; // History flat-packing budget (20KB)
export const MAX_MIGRATION_TOTAL_BYTES = 64 * 1024; // Single-request migration protocol ceiling (never silently truncates latestUserMessage)
export const DEFAULT_RECENT_TURNS_MAX = 6;
export const DEFAULT_RECENT_TURNS_MIN = 4;

function normalizeConvId(raw) {
  return String(raw ?? "").trim().replace(/^c_/, "").trim();
}

function utf8Bytes(str) {
  return Buffer.byteLength(String(str ?? ""), "utf8");
}

function truncateUtf8(str, maxBytes) {
  const s = String(str ?? "");
  if (utf8Bytes(s) <= maxBytes) return s;
  const buf = Buffer.from(s, "utf8");
  let out = buf.subarray(0, Math.max(0, maxBytes - 4)).toString("utf8");
  if (out.endsWith("\uFFFD")) out = out.slice(0, -1);
  return `${out}…`;
}

/**
 * Single-layer truncation of early turns (> recent 4-6 turns):
 * strips verbose code/log blocks, preserves goals, conclusions & file paths,
 * and replaces cross-slot inaccessible cloud attachments with explicit text placeholders.
 */
export function summarizeEarlyTurnsSingleLayer(earlyTurns = [], maxBytes = 4096) {
  if (!Array.isArray(earlyTurns) || earlyTurns.length === 0) return "";
  const lines = [];
  for (const t of earlyTurns) {
    if (!t || t.isMigrationInjection || t.role === "bridge_result") continue;
    const roleTag = t.role === "user" ? "User" : "Assistant";
    let body = String(t.markdown || "").trim();

    // Strip huge fenced code/log blocks (> 180 chars) into compact single-line summaries
    body = body.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, codeBody) => {
      const len = String(codeBody || "").length;
      if (len <= 180) return `\`${String(codeBody || "").replace(/\s+/g, " ").trim()}\``;
      return `[Code/log excerpt trimmed, ${len} characters in total]`;
    });

    body = body.replace(/\s+/g, " ").trim();
    if (body.length > 260) {
      body = `${body.slice(0, 250)}…`;
    }

    // Replace cloud attachments/images that cannot be fetched across Google slots
    const atts = Array.isArray(t.attachmentsMeta) ? t.attachmentsMeta : [];
    const attNotes = atts
      .map((a) => {
        const name = String(a?.name || a?.filename || "Untitled attachment").trim();
        const mime = String(a?.mimeType || a?.kind || "file").trim();
        return `[Historical cloud attachment: ${name} (${mime}) — not directly readable across slots; re-upload it if you need to view it]`;
      })
      .join(" ");

    const entry = `- [${roleTag}] ${body}${attNotes ? ` ${attNotes}` : ""}`.trim();
    if (entry.length > 10) lines.push(entry);
  }
  const joined = lines.join("\n");
  return truncateUtf8(joined, maxBytes);
}

export function createConversationMigrationManager({
  dbHandle,
  nowFn = () => Date.now(),
} = {}) {
  if (!dbHandle || typeof dbHandle.prepare !== "function") {
    throw new Error("createConversationMigrationManager requires a valid node:sqlite DatabaseSync handle");
  }
  ensureMigrationSchema(dbHandle);

  const now = () => Number(nowFn());

  // Per-local_conv_id async mutex locks to prevent duplicate upstream conversation creation on concurrent sends
  const migrationLocks = new Map();

  async function withMigrationLock(localConvId, fn) {
    const key = normalizeConvId(localConvId);
    if (!key) return await fn();
    const prev = migrationLocks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    migrationLocks.set(key, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (migrationLocks.get(key) === chained) {
        migrationLocks.delete(key);
      }
    }
  }

  function resolveSlotDisplayName(slotId, fallback = "") {
    if (fallback && String(fallback).trim()) return String(fallback).trim();
    const sid = String(slotId ?? "").trim();
    if (!sid) return "No slot assigned";
    try {
      const row = dbHandle.prepare("SELECT name FROM gemini_slots WHERE id = ?").get(sid);
      if (row?.name) return String(row.name);
    } catch {}
    return sid;
  }

  // Delete permanence: a logical conversation whose local id or active
  // upstream cid is tombstoned must never be recorded or shown again.
  function isLogicalTombstoned({ localConvId = "", activeSlotId = "", upstreamConvId = "" } = {}) {
    const local = normalizeConvId(localConvId);
    const upstream = normalizeConvId(upstreamConvId);
    const slot = String(activeSlotId || "").trim();
    if (local && isConversationTombstoned(dbHandle, "", local)) return true;
    // An upstream cid is a single Google chat: a tombstone for it on ANY slot
    // (e.g. an older migration hop) means this logical chat was deleted.
    if (upstream && isConversationTombstoned(dbHandle, slot, upstream)) return true;
    if (upstream && upstream !== local && isConversationTombstoned(dbHandle, "", upstream)) return true;
    // Migration hops: A -> B deleted/tombstoned on hop A must not survive on B.
    try {
      const ids = [local, upstream].filter(Boolean);
      if (ids.length) {
        const placeholders = ids.map(() => "?").join(", ");
        const hops = dbHandle.prepare(
          `SELECT from_slot_id, from_upstream_cid, to_slot_id, to_upstream_cid, local_conv_id
             FROM slot_migration_history
            WHERE local_conv_id IN (${placeholders})
               OR from_upstream_cid IN (${placeholders})
               OR to_upstream_cid IN (${placeholders})`
        ).all(...ids, ...ids, ...ids);
        for (const h of hops) {
          if (isConversationTombstoned(dbHandle, "", h.local_conv_id)) return true;
          if (h.from_upstream_cid && isConversationTombstoned(dbHandle, h.from_slot_id, h.from_upstream_cid)) return true;
          if (h.to_upstream_cid && isConversationTombstoned(dbHandle, h.to_slot_id, h.to_upstream_cid)) return true;
        }
      }
    } catch {}
    return false;
  }

  function rowIsTombstoned(row) {
    return isLogicalTombstoned({
      localConvId: row?.local_conv_id, activeSlotId: row?.active_slot_id,
      upstreamConvId: row?.upstream_conv_id,
    });
  }

  /**
   * Every (slotId, cid) pair a delete must tombstone for this conversation:
   * the logical row(s) matched by local id OR upstream cid, all migration
   * history hops, and ownership rows pointing at the local id.
   */
  function getAllUpstreamTargetsForLogicalConv(cid, { slotId = "", upstreamCid = "" } = {}) {
    const clean = normalizeConvId(cid);
    const cleanUpstream = normalizeConvId(upstreamCid);
    const sid = String(slotId || "").trim();
    const targets = [];
    const seen = new Set();
    const add = (s, c, localConvId = "", ownerUserId = "") => {
      const slot = String(s || "").trim(), cc = normalizeConvId(c);
      if (!slot || !cc) return;
      const key = `${slot}\u0000${cc}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({ slotId: slot, cid: cc, localConvId: normalizeConvId(localConvId), ownerUserId: String(ownerUserId || "") });
    };
    if (sid && clean) add(sid, clean);
    if (sid && cleanUpstream) add(sid, cleanUpstream);
    if (!clean && !cleanUpstream) return targets;
    const probeIds = Array.from(new Set(
      [clean, cleanUpstream].filter(Boolean).flatMap((c) => [c, `c_${c}`])
    ));
    const ph = probeIds.map(() => "?").join(", ");
    const localIds = new Set([clean, cleanUpstream].filter(Boolean));
    try {
      // Ownership + history discovery works even when the logical row is
      // already gone (partial cleanup / pre-tombstone deletes).
      try {
        const owned = dbHandle.prepare(
          `SELECT slot_id, cid, user_id, local_conv_id FROM user_conversations
            WHERE local_conv_id IN (${ph}) OR cid IN (${ph})`
        ).all(...probeIds, ...probeIds);
        for (const o of owned) {
          const lc = normalizeConvId(o.local_conv_id) || clean;
          if (lc) localIds.add(lc);
          add(o.slot_id, o.cid, lc, o.user_id);
          if (lc) add(o.slot_id, lc, lc, o.user_id);
        }
      } catch {}
      try {
        const hist = dbHandle.prepare(
          `SELECT local_conv_id, from_slot_id, from_upstream_cid, to_slot_id, to_upstream_cid
             FROM slot_migration_history
            WHERE local_conv_id IN (${ph}) OR from_upstream_cid IN (${ph}) OR to_upstream_cid IN (${ph})`
        ).all(...probeIds, ...probeIds, ...probeIds);
        for (const h of hist) {
          const lc = normalizeConvId(h.local_conv_id);
          if (lc) localIds.add(lc);
          add(h.from_slot_id, h.from_upstream_cid, lc);
          add(h.to_slot_id, h.to_upstream_cid, lc);
          if (lc) { add(h.from_slot_id, lc, lc); add(h.to_slot_id, lc, lc); }
        }
      } catch {}
      const localProbe = Array.from(localIds).flatMap((c) => [c, `c_${c}`]);
      const lph = localProbe.map(() => "?").join(", ");
      const rows = dbHandle.prepare(
        `SELECT * FROM logical_conversations
          WHERE local_conv_id IN (${lph}) OR upstream_conv_id IN (${ph})`
      ).all(...localProbe, ...probeIds);
      for (const row of rows) {
        const lc = normalizeConvId(row.local_conv_id);
        add(row.active_slot_id, row.upstream_conv_id, lc, row.owner_user_id);
        add(row.active_slot_id, lc, lc, row.owner_user_id);
        const hist = dbHandle.prepare(
          "SELECT from_slot_id, from_upstream_cid, to_slot_id, to_upstream_cid FROM slot_migration_history WHERE local_conv_id IN (?, ?)"
        ).all(row.local_conv_id, lc);
        for (const h of hist) {
          add(h.from_slot_id, h.from_upstream_cid, lc, row.owner_user_id);
          add(h.to_slot_id, h.to_upstream_cid, lc, row.owner_user_id);
        }
        try {
          const owned = dbHandle.prepare(
            "SELECT slot_id, cid, user_id FROM user_conversations WHERE local_conv_id IN (?, ?)"
          ).all(row.local_conv_id, lc);
          for (const o of owned) add(o.slot_id, o.cid, lc, o.user_id);
        } catch {}
      }
    } catch {}
    return targets;
  }

  function ensureLogicalConversation({
    localConvId = "",
    ownerUserId = "",
    title = "New chat",
    activeSlotId = "",
    activeSlotName = "",
    upstreamConvId = "",
    mode = "chat",
    model = "",
    pinned = false,
    touch = false,
    updatedAt = 0,
  } = {}) {
    const uid = String(ownerUserId ?? "").trim();
    const cleanUpstream = normalizeConvId(upstreamConvId);
    const cleanLocal = normalizeConvId(localConvId) || cleanUpstream || `lc_${crypto.randomBytes(8).toString("hex")}`;
    if (isLogicalTombstoned({ localConvId: cleanLocal, activeSlotId, upstreamConvId: cleanUpstream })) {
      return null;
    }
    const existing = dbHandle
      .prepare("SELECT * FROM logical_conversations WHERE local_conv_id = ?")
      .get(cleanLocal);

    const ts = now();
    const resolvedSlotName = resolveSlotDisplayName(activeSlotId, activeSlotName);

    if (existing) {
      const nextTitle =
        title && !/^(new chat|untitled chat|新对话|未命名对话)$/i.test(String(title).trim()) ? String(title).slice(0, 200) : existing.title;
      const nextSlotId = existing.active_slot_id || String(activeSlotId || "");
      const nextSlotName = existing.active_slot_name || resolvedSlotName;
      const nextUpstream = existing.upstream_conv_id || cleanUpstream;
      const cleanMode = String(mode || "").trim().toLowerCase();
      dbHandle
        .prepare(
          `UPDATE logical_conversations
           SET title = ?, active_slot_id = ?, active_slot_name = ?, upstream_conv_id = ?,
               mode = CASE WHEN ? = 'task' THEN 'task' WHEN (mode = '' OR mode IS NULL) AND ? <> '' THEN ? ELSE mode END,
               model = CASE WHEN ? <> '' THEN ? ELSE model END,
               updated_at = CASE WHEN ? = 1 THEN ? ELSE updated_at END
           WHERE local_conv_id = ?`
        )
        .run(
          nextTitle,
          nextSlotId,
          nextSlotName,
          nextUpstream,
          cleanMode,
          cleanMode,
          cleanMode,
          String(model || ""),
          String(model || ""),
          touch ? 1 : 0,
          ts,
          cleanLocal
        );
      return getLogicalConversation(cleanLocal);
    }

    dbHandle
      .prepare(
        `INSERT INTO logical_conversations(
           local_conv_id, owner_user_id, title,
           active_slot_id, active_slot_name, upstream_conv_id,
           migration_gen, pinned, mode, model,
           active_bridge_host_id, active_bridge_token_id, active_bridge_session_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, '', '', '', ?, ?)`
      )
      .run(
        cleanLocal,
        uid,
        String(title || "New chat").slice(0, 200),
        String(activeSlotId || ""),
        resolvedSlotName,
        cleanUpstream,
        pinned ? 1 : 0,
        String(mode || "chat"),
        String(model || ""),
        ts,
        Number(updatedAt) > 0 ? Number(updatedAt) : touch ? ts : 0
      );
    return getLogicalConversation(cleanLocal);
  }

  function getLogicalConversation(localConvId) {
    const cleanLocal = normalizeConvId(localConvId);
    if (!cleanLocal) return null;
    const row = dbHandle
      .prepare("SELECT * FROM logical_conversations WHERE local_conv_id = ?")
      .get(cleanLocal);
    if (!row) return null;
    if (rowIsTombstoned(row)) return null;
    return {
      localConvId: row.local_conv_id,
      ownerUserId: row.owner_user_id,
      title: row.title,
      activeSlotId: row.active_slot_id,
      activeSlotName: row.active_slot_name || resolveSlotDisplayName(row.active_slot_id),
      upstreamConvId: row.upstream_conv_id,
      migrationGen: Number(row.migration_gen || 0),
      pinned: Boolean(row.pinned),
      mode: row.mode || "chat",
      model: row.model || "",
      createdAt: Number(row.created_at || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  function listLogicalConversationsForUser(ownerUserId) {
    const uid = String(ownerUserId ?? "").trim();
    if (!uid) return [];
    const rows = dbHandle
      .prepare(
        `SELECT * FROM logical_conversations
         WHERE owner_user_id = ?
         ORDER BY pinned DESC, updated_at DESC`
      )
      .all(uid);
    return rows.filter((row) => !rowIsTombstoned(row)).map((row) => ({
      localConvId: row.local_conv_id,
      cid: row.local_conv_id,
      id: row.local_conv_id,
      ownerUserId: row.owner_user_id,
      title: row.title || "New chat",
      activeSlotId: row.active_slot_id,
      activeSlotName: row.active_slot_name || resolveSlotDisplayName(row.active_slot_id),
      upstreamConvId: row.upstream_conv_id,
      migrationGen: Number(row.migration_gen || 0),
      pinned: Boolean(row.pinned),
      mode: row.mode || "chat",
      model: row.model || "",
      updatedAt: Number(row.updated_at || 0),
    }));
  }

  function buildRouteMeta(logicalRowOrObj) {
    if (!logicalRowOrObj) return null;
    const localConvId = logicalRowOrObj.localConvId || logicalRowOrObj.local_conv_id;
    const activeSlotId = logicalRowOrObj.activeSlotId ?? logicalRowOrObj.active_slot_id ?? "";
    const activeSlotName =
      logicalRowOrObj.activeSlotName ||
      logicalRowOrObj.active_slot_name ||
      resolveSlotDisplayName(activeSlotId);
    const upstreamConvId = logicalRowOrObj.upstreamConvId ?? logicalRowOrObj.upstream_conv_id ?? "";
    const migrationGen = Number(logicalRowOrObj.migrationGen ?? logicalRowOrObj.migration_gen ?? 0);

    const historyRows = dbHandle
      .prepare(
        `SELECT migration_gen, from_slot_id, from_slot_name, from_upstream_cid,
                to_slot_id, to_slot_name, to_upstream_cid, packed_bytes, status, reason, created_at
         FROM slot_migration_history
         WHERE local_conv_id = ? AND status = 'committed'
         ORDER BY migration_gen ASC, id ASC`
      )
      .all(localConvId);

    const chain = [];
    if (historyRows.length > 0) {
      const first = historyRows[0];
      chain.push({
        gen: 0,
        slotId: first.from_slot_id,
        slotName: first.from_slot_name || resolveSlotDisplayName(first.from_slot_id),
        upstreamConvId: first.from_upstream_cid,
      });
      for (const h of historyRows) {
        chain.push({
          gen: Number(h.migration_gen || 0),
          slotId: h.to_slot_id,
          slotName: h.to_slot_name || resolveSlotDisplayName(h.to_slot_id),
          upstreamConvId: h.to_upstream_cid,
          packedBytes: Number(h.packed_bytes || 0),
          migratedAt: Number(h.created_at || 0),
        });
      }
    } else if (activeSlotId || upstreamConvId) {
      chain.push({
        gen: 0,
        slotId: activeSlotId,
        slotName: activeSlotName,
        upstreamConvId: upstreamConvId || localConvId,
      });
    }

    const shortUpstream = upstreamConvId || localConvId;
    const badgeLabel =
      migrationGen > 0
        ? `${activeSlotName} · Upstream ID: ${shortUpstream} (continued ${migrationGen} time${migrationGen === 1 ? "" : "s"})`
        : `${activeSlotName} · Upstream ID: ${shortUpstream}`;

    const chainText = chain
      .map((hop) => `${hop.slotName}:#${hop.upstreamConvId}`)
      .join(" → ");

    return {
      localConvId,
      activeSlotId,
      activeSlotName,
      upstreamConvId: shortUpstream,
      migrationGen,
      badgeLabel,
      chainText,
      migrationChain: chain,
    };
  }

  function getRouteMeta(localConvId) {
    const conv = getLogicalConversation(localConvId);
    return conv ? buildRouteMeta(conv) : null;
  }

  // ==================== CLEAN TIMELINE SINGLE SOURCE OF TRUTH ====================

  function getCleanTimeline(localConvId) {
    const cleanLocal = normalizeConvId(localConvId);
    if (!cleanLocal) return [];
    const rows = dbHandle
      .prepare(
        `SELECT id, turn_index, role, markdown, thinking_json, attachments_meta_json, extra_json,
                is_migration_injection, source_slot_id, source_upstream_cid, created_at, updated_at
         FROM conversation_turns
         WHERE local_conv_id = ? AND is_migration_injection = 0
         ORDER BY turn_index ASC, id ASC`
      )
      .all(cleanLocal);

    return rows.map((r) => {
      let thinking = {};
      let attachmentsMeta = [];
      let extra = {};
      try {
        thinking = JSON.parse(r.thinking_json || "{}");
      } catch {}
      try {
        attachmentsMeta = JSON.parse(r.attachments_meta_json || "[]");
      } catch {}
      try {
        extra = JSON.parse(r.extra_json || "{}");
      } catch {}
      return {
        id: r.id,
        turnIndex: Number(r.turn_index),
        role: r.role,
        markdown: r.markdown || "",
        thinking,
        attachmentsMeta: Array.isArray(attachmentsMeta) ? attachmentsMeta : [],
        extra,
        isMigrationInjection: false,
        sourceSlotId: r.source_slot_id || "",
        sourceUpstreamCid: r.source_upstream_cid || "",
        createdAt: Number(r.created_at || 0),
        updatedAt: Number(r.updated_at || 0),
      };
    });
  }

  function appendCleanTurn(
    localConvId,
    {
      role = "user",
      markdown = "",
      thinking = {},
      attachmentsMeta = [],
      extra = {},
      sourceSlotId = "",
      sourceUpstreamCid = "",
      isMigrationInjection = false,
      touchConversation = true,
    } = {}
  ) {
    // HARD RULE: Migration context injections MUST NEVER pollute the clean timeline!
    if (isMigrationInjection || String(markdown || "").trimStart().startsWith("[SLOT_MIGRATION_CONTEXT]")) {
      return null;
    }
    const cleanLocal = normalizeConvId(localConvId);
    if (!cleanLocal) return null;
    if (isLogicalTombstoned({ localConvId: cleanLocal, activeSlotId: sourceSlotId, upstreamConvId: sourceUpstreamCid })) {
      return null;
    }
    const safeRole = role === "user" ? "user" : "assistant";
    const maxRow = dbHandle
      .prepare(
        `SELECT COALESCE(MAX(turn_index), -1) AS max_idx
         FROM conversation_turns
         WHERE local_conv_id = ? AND is_migration_injection = 0`
      )
      .get(cleanLocal);
    const nextIdx = Number(maxRow?.max_idx ?? -1) + 1;
    const ts = now();

    dbHandle
      .prepare(
        `INSERT INTO conversation_turns(
           local_conv_id, turn_index, role, markdown, thinking_json, attachments_meta_json, extra_json,
           is_migration_injection, source_slot_id, source_upstream_cid, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
      )
      .run(
        cleanLocal,
        nextIdx,
        safeRole,
        String(markdown ?? ""),
        JSON.stringify(thinking && typeof thinking === "object" ? thinking : {}),
        JSON.stringify(Array.isArray(attachmentsMeta) ? attachmentsMeta : []),
        JSON.stringify(extra && typeof extra === "object" ? extra : {}),
        String(sourceSlotId || ""),
        String(sourceUpstreamCid || ""),
        ts,
        ts
      );

    if (touchConversation !== false) {
      dbHandle
        .prepare("UPDATE logical_conversations SET updated_at = ? WHERE local_conv_id = ?")
        .run(ts, cleanLocal);
    }

    return { localConvId: cleanLocal, turnIndex: nextIdx, role: safeRole };
  }

  function syncEditAndResendTimeline(
    localConvId,
    editTurnIndex,
    { newUserMarkdown = "", newAssistantMarkdown = "", thinking = {}, extra = {}, sourceSlotId = "", sourceUpstreamCid = "" } = {}
  ) {
    const cleanLocal = normalizeConvId(localConvId);
    const resolvedDisplayRow = resolveDisplayTurnRow(cleanLocal, editTurnIndex);
    const cutIdx = resolvedDisplayRow
      ? Number(resolvedDisplayRow.turn_index)
      : Math.max(0, Math.trunc(Number(editTurnIndex) || 0));
    const ts = now();

    dbHandle.exec("BEGIN IMMEDIATE;");
    try {
      // Truncate the edited turn and ALL subsequent turns before appending the new branch
      dbHandle
        .prepare("DELETE FROM conversation_turns WHERE local_conv_id = ? AND is_migration_injection = 0 AND turn_index >= ?")
        .run(cleanLocal, cutIdx);

      dbHandle
        .prepare(
          `INSERT INTO conversation_turns(
             local_conv_id, turn_index, role, markdown, thinking_json, attachments_meta_json, extra_json,
             is_migration_injection, source_slot_id, source_upstream_cid, created_at, updated_at
           ) VALUES (?, ?, 'user', ?, '{}', '[]', '{}', 0, ?, ?, ?, ?)`
        )
        .run(cleanLocal, cutIdx, String(newUserMarkdown ?? ""), String(sourceSlotId || ""), String(sourceUpstreamCid || ""), ts, ts);

      if (newAssistantMarkdown !== undefined && newAssistantMarkdown !== null) {
        dbHandle
          .prepare(
            `INSERT INTO conversation_turns(
               local_conv_id, turn_index, role, markdown, thinking_json, attachments_meta_json, extra_json,
               is_migration_injection, source_slot_id, source_upstream_cid, created_at, updated_at
             ) VALUES (?, ?, 'assistant', ?, ?, '[]', ?, 0, ?, ?, ?, ?)`
          )
          .run(
            cleanLocal,
            cutIdx + 1,
            String(newAssistantMarkdown ?? ""),
            JSON.stringify(thinking && typeof thinking === "object" ? thinking : {}),
            JSON.stringify(extra && typeof extra === "object" ? extra : {}),
            String(sourceSlotId || ""),
            String(sourceUpstreamCid || ""),
            ts,
            ts
          );
      }

      dbHandle.prepare("UPDATE logical_conversations SET updated_at = ? WHERE local_conv_id = ?").run(ts, cleanLocal);
      dbHandle.exec("COMMIT;");
    } catch (err) {
      try {
        dbHandle.exec("ROLLBACK;");
      } catch {}
      throw err;
    }
    return getCleanTimeline(cleanLocal);
  }

  function resolveDisplayTurnRow(localConvId, displayTurnIndex) {
    const cleanLocal = normalizeConvId(localConvId);
    const idx = Math.trunc(Number(displayTurnIndex));
    if (!cleanLocal || !Number.isInteger(idx) || idx < 0) return null;
    const rows = dbHandle
      .prepare(
        `SELECT id, turn_index, role, source_slot_id, source_upstream_cid
         FROM conversation_turns
         WHERE local_conv_id = ? AND is_migration_injection = 0 AND role != 'bridge_result'
         ORDER BY turn_index ASC`
      )
      .all(cleanLocal);
    return rows[idx] || null;
  }

  /**
   * Computes display-ready turns along with exact active-slot upstream DOM turn indices.
   * - Excludes migration injection & bridge_result from the returned display array (matching UI display order),
   *   while counting bridge_result turns on the ACTIVE (slotId, upstreamConvId) so upstream indices never drift!
   * - Marks turns belonging to older slots/upstream conversations as non-editable (`canEdit/canRedo/canModify: false`)
   *   so historical cross-slot turns can NEVER accidentally mutate the wrong turn on the new slot!
   */
  function getDisplayTimelineWithMapping(localConvId) {
    const cleanLocal = normalizeConvId(localConvId);
    if (!cleanLocal) return [];
    const logical = getLogicalConversation(cleanLocal);
    const rawTurns = getCleanTimeline(cleanLocal);
    const activeSlotId = String(logical?.activeSlotId || "");
    const activeUpstreamCid = normalizeConvId(logical?.upstreamConvId || "");
    const migrationGen = Number(logical?.migrationGen || 0);

    let activeUpstreamCounter = 0;
    const out = [];

    for (const t of rawTurns) {
      if (!t || t.isMigrationInjection) continue;
      const srcSlot = String(t.sourceSlotId || "");
      const srcUpstream = normalizeConvId(t.sourceUpstreamCid || "");
      const belongsToActiveUpstream =
        !logical || !activeSlotId
          ? true
          : migrationGen === 0 && !srcSlot
            ? true
            : srcSlot === activeSlotId && (!activeUpstreamCid || !srcUpstream || srcUpstream === activeUpstreamCid);

      let upstreamTurnIndex = null;
      if (belongsToActiveUpstream) {
        upstreamTurnIndex = activeUpstreamCounter;
        activeUpstreamCounter += 1;
      }

      if (t.role === "bridge_result") {
        // Hidden from display timeline, but its upstream DOM turn slot was already counted above!
        continue;
      }

      const displayRole = t.role === "assistant" ? "model" : t.role;
      const editableOnUpstream = belongsToActiveUpstream && upstreamTurnIndex !== null;
      const baseExtra = t.extra && typeof t.extra === "object" ? t.extra : {};
      const existingActions =
        baseExtra.turnActions && typeof baseExtra.turnActions === "object" ? baseExtra.turnActions : {};
      const turnActions = editableOnUpstream
        ? {
            canEdit: existingActions.canEdit !== undefined ? Boolean(existingActions.canEdit) : displayRole === "user",
            canRedo: existingActions.canRedo !== undefined ? Boolean(existingActions.canRedo) : displayRole === "model",
            canModify:
              existingActions.canModify !== undefined ? Boolean(existingActions.canModify) : displayRole === "model",
            canShare: existingActions.canShare !== undefined ? Boolean(existingActions.canShare) : displayRole === "model",
            canListen:
              existingActions.canListen !== undefined ? Boolean(existingActions.canListen) : displayRole === "model",
          }
        : {
            canEdit: false,
            canRedo: false,
            canModify: false,
            canShare: false,
            canListen: displayRole === "model",
          };

      out.push({
        ...baseExtra,
        turnIndex: out.length,
        logicalTurnIndex: t.turnIndex,
        upstreamTurnIndex,
        editableOnUpstream,
        sourceSlotId: srcSlot,
        sourceUpstreamCid: srcUpstream,
        role: displayRole,
        markdown: t.markdown || "",
        turnActions,
        ...(t.thinking && Object.keys(t.thinking).length > 0 ? { thinking: t.thinking } : {}),
        ...(Array.isArray(t.attachmentsMeta) && t.attachmentsMeta.length > 0
          ? { attachmentsMeta: t.attachmentsMeta }
          : {}),
      });
    }
    return out;
  }

  function resolveTurnUpstreamMapping(localConvId, displayTurnIndex) {
    const idx = Math.trunc(Number(displayTurnIndex));
    if (!Number.isInteger(idx) || idx < 0) return null;
    const display = getDisplayTimelineWithMapping(localConvId);
    if (!display.length || idx >= display.length) return null;
    const item = display[idx];
    return {
      displayTurnIndex: idx,
      logicalTurnIndex: item.logicalTurnIndex,
      upstreamTurnIndex: item.upstreamTurnIndex,
      editableOnUpstream: Boolean(item.editableOnUpstream),
      role: item.role,
      sourceSlotId: item.sourceSlotId,
      sourceUpstreamCid: item.sourceUpstreamCid,
    };
  }

  function syncRegenerateTimeline(
    localConvId,
    {
      targetTurnIndex = null,
      displayTurnIndex = null,
      truncateAfter = false,
      newAssistantMarkdown = "",
      thinking = {},
      extra = {},
      sourceSlotId = "",
      sourceUpstreamCid = "",
    } = {}
  ) {
    const cleanLocal = normalizeConvId(localConvId);
    const ts = now();

    const hasExplicitTarget =
      (targetTurnIndex !== null && targetTurnIndex !== undefined) ||
      (displayTurnIndex !== null && displayTurnIndex !== undefined);

    let targetAsst = null;
    if (targetTurnIndex !== null && targetTurnIndex !== undefined) {
      const idx = Math.trunc(Number(targetTurnIndex));
      if (!Number.isInteger(idx) || idx < 0) {
        const err = new Error("Invalid target regeneration turn index");
        err.status = 400;
        err.code = "INVALID_TURN_INDEX";
        throw err;
      }
      targetAsst = dbHandle
        .prepare(
          `SELECT id, turn_index, role FROM conversation_turns
           WHERE local_conv_id = ? AND is_migration_injection = 0 AND turn_index = ? AND role = 'assistant'
           LIMIT 1`
        )
        .get(cleanLocal, idx);
    } else if (displayTurnIndex !== null && displayTurnIndex !== undefined) {
      const resolved = resolveDisplayTurnRow(cleanLocal, displayTurnIndex);
      if (resolved && resolved.role === "assistant") {
        targetAsst = resolved;
      }
    } else {
      targetAsst = dbHandle
        .prepare(
          `SELECT id, turn_index, role FROM conversation_turns
           WHERE local_conv_id = ? AND is_migration_injection = 0 AND role = 'assistant'
           ORDER BY turn_index DESC LIMIT 1`
        )
        .get(cleanLocal);
    }

    if (hasExplicitTarget && !targetAsst) {
      const err = new Error("Could not find the corresponding assistant reply turn; sync aborted to avoid overwriting the wrong turn");
      err.status = 404;
      err.code = "TARGET_TURN_NOT_FOUND";
      throw err;
    }

    if (targetAsst) {
      dbHandle.exec("BEGIN IMMEDIATE;");
      try {
        dbHandle
          .prepare(
            `UPDATE conversation_turns
             SET markdown = ?, thinking_json = ?, extra_json = ?, source_slot_id = ?, source_upstream_cid = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            String(newAssistantMarkdown ?? ""),
            JSON.stringify(thinking && typeof thinking === "object" ? thinking : {}),
            JSON.stringify(extra && typeof extra === "object" ? extra : {}),
            String(sourceSlotId || ""),
            String(sourceUpstreamCid || ""),
            ts,
            targetAsst.id
          );
        if (truncateAfter === true) {
          dbHandle
            .prepare(
              `DELETE FROM conversation_turns
               WHERE local_conv_id = ? AND is_migration_injection = 0 AND turn_index > ?`
            )
            .run(cleanLocal, targetAsst.turn_index);
        }
        dbHandle.prepare("UPDATE logical_conversations SET updated_at = ? WHERE local_conv_id = ?").run(ts, cleanLocal);
        dbHandle.exec("COMMIT;");
      } catch (err) {
        try {
          dbHandle.exec("ROLLBACK;");
        } catch {}
        throw err;
      }
    } else {
      appendCleanTurn(cleanLocal, {
        role: "assistant",
        markdown: newAssistantMarkdown,
        thinking,
        extra,
        sourceSlotId,
        sourceUpstreamCid,
      });
    }
    return getCleanTimeline(cleanLocal);
  }

  function deleteLogicalConversation(localConvId, ownerUserId = "", { isAdmin = false, slotId = "", upstreamCid = "" } = {}) {
    const cleanLocal = normalizeConvId(localConvId);
    const cleanUpstream = normalizeConvId(upstreamCid);
    const sid = String(slotId || "").trim();
    if (!cleanLocal && !cleanUpstream) return { ok: false, deleted: false };
    // Resolve by local id OR upstream cid so no orphan logical row survives
    // when the delete request used the upstream id (or vice versa).
    let rows = [];
    try {
      const probeIds = Array.from(new Set(
        [cleanLocal, cleanUpstream].filter(Boolean).flatMap((c) => [c, `c_${c}`])
      ));
      const ph = probeIds.map(() => "?").join(", ");
      // Resolve local ids through migration hops too: deleting by an old
      // hop's upstream cid must still find (and remove) the logical row.
      const hopLocalIds = new Set();
      try {
        for (const h of dbHandle.prepare(
          `SELECT local_conv_id FROM slot_migration_history
            WHERE local_conv_id IN (${ph}) OR from_upstream_cid IN (${ph}) OR to_upstream_cid IN (${ph})`
        ).all(...probeIds, ...probeIds, ...probeIds)) {
          const lc = normalizeConvId(h.local_conv_id);
          if (lc) hopLocalIds.add(lc);
        }
      } catch {}
      try {
        for (const o of dbHandle.prepare(
          `SELECT local_conv_id FROM user_conversations WHERE local_conv_id IN (${ph}) OR cid IN (${ph})`
        ).all(...probeIds, ...probeIds)) {
          const lc = normalizeConvId(o.local_conv_id);
          if (lc) hopLocalIds.add(lc);
        }
      } catch {}
      const localProbe = Array.from(new Set([...probeIds, ...Array.from(hopLocalIds).flatMap((c) => [c, `c_${c}`])]));
      const lph = localProbe.map(() => "?").join(", ");
      rows = dbHandle.prepare(
        `SELECT local_conv_id, owner_user_id, active_slot_id, upstream_conv_id
           FROM logical_conversations
          WHERE local_conv_id IN (${lph}) OR upstream_conv_id IN (${ph})`
      ).all(...localProbe, ...probeIds);
      // NOTE: no active_slot_id filter — a cross-slot logical row is the
      // same conversation; filtering by the request slot left orphans.
      void sid;
    } catch {}
    for (const row of rows) {
      if (!isAdmin && ownerUserId && row.owner_user_id !== String(ownerUserId)) {
        const err = new Error("You do not have permission to delete this conversation");
        err.status = 403;
        err.code = "FORBIDDEN";
        throw err;
      }
    }
    const localIds = Array.from(new Set([
      ...(cleanLocal ? [cleanLocal] : []),
      ...rows.map((r) => normalizeConvId(r.local_conv_id)).filter(Boolean),
    ]));
    dbHandle.exec("BEGIN IMMEDIATE;");
    try {
      for (const id of localIds) {
        dbHandle.prepare("DELETE FROM conversation_turns WHERE local_conv_id IN (?, ?)").run(id, `c_${id}`);
        dbHandle.prepare("DELETE FROM slot_migration_history WHERE local_conv_id IN (?, ?)").run(id, `c_${id}`);
        dbHandle.prepare("DELETE FROM logical_conversations WHERE local_conv_id IN (?, ?)").run(id, `c_${id}`);
        try {
          dbHandle.prepare("DELETE FROM user_conversations WHERE local_conv_id IN (?, ?)").run(id, `c_${id}`);
        } catch {}
      }
      dbHandle.exec("COMMIT;");
    } catch (err) {
      try {
        dbHandle.exec("ROLLBACK;");
      } catch {}
      throw err;
    }
    return { ok: true, deleted: true, localConvId: cleanLocal, localConvIds: localIds };
  }

  function updateLogicalConversationMeta(localConvId, { title, pinned } = {}) {
    const cleanLocal = normalizeConvId(localConvId);
    if (!cleanLocal) return false;
    if (isLogicalTombstoned({ localConvId: cleanLocal })) return false;
    const existing = dbHandle
      .prepare("SELECT * FROM logical_conversations WHERE local_conv_id = ?")
      .get(cleanLocal);
    if (!existing) return false;
    const nextTitle = title !== undefined ? String(title).trim().slice(0, 200) || existing.title : existing.title;
    const nextPinned = pinned !== undefined ? (pinned ? 1 : 0) : existing.pinned;
    dbHandle
      .prepare("UPDATE logical_conversations SET title = ?, pinned = ? WHERE local_conv_id = ?")
      .run(nextTitle, nextPinned, cleanLocal);
    return true;
  }

  // ==================== 20KB THREE-SECTION FLAT PACKER ====================

  function packFlatMigrationContext(
    localConvId,
    latestUserMessage,
    {
      maxBytes = MAX_MIGRATION_CONTEXT_BYTES,
      maxTotalBytes = MAX_MIGRATION_TOTAL_BYTES,
    } = {}
  ) {
    const cleanTurns = getCleanTimeline(localConvId);

    // Legacy bridge_result rows (pre-removal DBs) never enter the migration context.
    const effectiveTurns = cleanTurns.filter((t) => t.role !== "bridge_result");

    const effectiveTotalLimit = Math.max(Number(maxBytes) || MAX_MIGRATION_CONTEXT_BYTES, Number(maxTotalBytes) || MAX_MIGRATION_TOTAL_BYTES);
    const minimalText = renderSlotMigrationContextPrompt({
      earlySummary: "",
      recentTurns: [],
      latestUserMessage,
    });
    const minimalBytes = utf8Bytes(minimalText);

    // HARD RULE (Group1-#3): NEVER silently truncate `latestUserMessage`!
    // If even with zero packed history the single-turn migration payload exceeds protocol ceiling,
    // reject BEFORE sending so the client keeps the draft intact and DB commits zero false records.
    if (minimalBytes > effectiveTotalLimit) {
      const err = new Error(
        `This message is too long (${utf8Bytes(latestUserMessage)} bytes). The per-request limit for cross-slot migration is ${effectiveTotalLimit} bytes. The message was not sent and your draft was kept; please shorten it or send it in parts.`
      );
      err.status = 413;
      err.code = "MIGRATION_MESSAGE_TOO_LARGE";
      err.latestBytes = utf8Bytes(latestUserMessage);
      err.maxTotalBytes = effectiveTotalLimit;
      throw err;
    }

    // Try recent window of 6 turns, then 4 turns, shrinking early summary if needed so history stays within budget
    // while ALWAYS guaranteeing 100% of `latestUserMessage` is preserved intact!
    let recentCount = Math.min(DEFAULT_RECENT_TURNS_MAX, effectiveTurns.length);
    const buildWith = (rc, earlyCapBytes, recentPerTurnMaxBytes = 0) => {
      const splitAt = Math.max(0, effectiveTurns.length - rc);
      const earlyTurns = effectiveTurns.slice(0, splitAt);
      const recentTurns = effectiveTurns.slice(splitAt).map((t) => ({
        role: t.role,
        markdown: recentPerTurnMaxBytes > 0 ? truncateUtf8(t.markdown, recentPerTurnMaxBytes) : t.markdown,
        attachmentsMeta: Array.isArray(t.attachmentsMeta) ? t.attachmentsMeta : [],
      }));
      const earlySummary = earlyCapBytes > 0 ? summarizeEarlyTurnsSingleLayer(earlyTurns, earlyCapBytes) : "";
      const text = renderSlotMigrationContextPrompt({
        earlySummary,
        recentTurns,
        latestUserMessage,
      });
      return {
        text,
        bytes: utf8Bytes(text),
        earlyTurnCount: earlyTurns.length,
        recentTurnCount: recentTurns.length,
        latestUserTruncated: false,
      };
    };

    // Normal messages: keep total packed context <= maxBytes (20KB)
    // Large latestUserMessage (minimalBytes > maxBytes but <= effectiveTotalLimit):
    // give history whatever budget fits up to min(maxBytes, effectiveTotalLimit - minimalBytes) without EVER truncating latestUserMessage!
    const targetCeiling = minimalBytes <= maxBytes ? maxBytes : effectiveTotalLimit;

    let packed = buildWith(recentCount, 4096, 0);
    if (packed.bytes > targetCeiling) {
      packed = buildWith(recentCount, 2048, 0);
    }
    if (packed.bytes > targetCeiling && recentCount > DEFAULT_RECENT_TURNS_MIN) {
      recentCount = Math.min(DEFAULT_RECENT_TURNS_MIN, effectiveTurns.length);
      packed = buildWith(recentCount, 1536, 0);
    }
    if (packed.bytes > targetCeiling) {
      const remaining = Math.max(0, targetCeiling - minimalBytes - 256);
      if (remaining >= 512) {
        const perTurnCap = Math.max(256, Math.floor((remaining * 0.8) / Math.max(1, recentCount)));
        const earlyCap = Math.max(0, Math.floor(remaining * 0.2));
        packed = buildWith(recentCount, earlyCap, perTurnCap);
      }
    }
    if (packed.bytes > targetCeiling && targetCeiling - minimalBytes >= 1200) {
      packed = buildWith(Math.min(2, effectiveTurns.length), 0, Math.max(256, Math.floor((targetCeiling - minimalBytes - 256) / 2)));
    }
    if (packed.bytes > targetCeiling) {
      // Drop packed history turns rather than EVER truncating latestUserMessage!
      packed = {
        text: minimalText,
        bytes: minimalBytes,
        earlyTurnCount: 0,
        recentTurnCount: 0,
        latestUserTruncated: false,
      };
    }
    return packed;
  }

  // ==================== LAZY MIGRATION + TWO-PHASE ATOMIC COMMIT / ROLLBACK ====================

  /**
   * Executes lazy migration ONLY when `logical.activeSlotId !== targetSlotId`.
   * Guarantees:
   * - Per-conversation mutex (rapid clicks NEVER spawn 2 upstream chats).
     * - Always creates a FRESH upstream conversation even when switching back to a previously visited slot (A -> B -> C -> A).
   * - Two-phase atomic commit: ONLY updates active_slot_id, upstream_conv_id, migration_gen & slot_migration_history
   *   AFTER the new slot creates a fresh upstream conversation and returns a valid assistant response;
   *   rolls back cleanly on failure and optionally fails over to healthy fallback slots.
   */
  async function executeLazyMigrationOrSend({
    localConvId,
    ownerUserId,
    targetSlotId,
    targetSlotName = "",
    latestUserMessage = "",
    latestAttachmentsMeta = [],
    isTemporary = false,
    sendOnSlotFn,
    fallbackSlots = [],
  } = {}) {
    if (typeof sendOnSlotFn !== "function") {
      throw new Error("executeLazyMigrationOrSend requires sendOnSlotFn");
    }

    // Temporary chats NEVER persist and NEVER migrate via DB
    if (isTemporary) {
      const res = await sendOnSlotFn({
        slotId: targetSlotId,
        upstreamConvId: "",
        prompt: latestUserMessage,
        isMigrationInjection: false,
      });
      return { migrated: false, isTemporary: true, result: res, routeMeta: null };
    }

    const cleanLocal = normalizeConvId(localConvId);
    return await withMigrationLock(cleanLocal, async () => {
      const logical = getLogicalConversation(cleanLocal);
      if (!logical) {
        // Brand-new conversation on targetSlotId (no migration needed)
        const res = await sendOnSlotFn({
          slotId: targetSlotId,
          upstreamConvId: "",
          prompt: latestUserMessage,
          isMigrationInjection: false,
        });
        const newUpstream = normalizeConvId(res?.upstreamConvId || res?.cid || "");
        const resolvedLocal = cleanLocal || newUpstream || `lc_${crypto.randomBytes(8).toString("hex")}`;
        ensureLogicalConversation({
          localConvId: resolvedLocal,
          ownerUserId,
          title: res?.title || String(latestUserMessage || "New chat").slice(0, 42),
          activeSlotId: targetSlotId,
          activeSlotName: targetSlotName,
          upstreamConvId: newUpstream || resolvedLocal,
        });
        appendCleanTurn(resolvedLocal, {
          role: "user",
          markdown: latestUserMessage,
          sourceSlotId: targetSlotId,
          sourceUpstreamCid: newUpstream || resolvedLocal,
        });
        if (res?.assistantMarkdown !== undefined) {
          appendCleanTurn(resolvedLocal, {
            role: "assistant",
            markdown: res.assistantMarkdown,
            thinking: res.thinking || {},
            extra: res.extra || {},
            sourceSlotId: targetSlotId,
            sourceUpstreamCid: newUpstream || resolvedLocal,
          });
        }
        return {
          migrated: false,
          localConvId: resolvedLocal,
          upstreamConvId: newUpstream || resolvedLocal,
          result: res,
          routeMeta: getRouteMeta(resolvedLocal),
        };
      }

      // Same slot -> normal continuation directly on logical.upstreamConvId!
      if (logical.activeSlotId === String(targetSlotId || "")) {
        const res = await sendOnSlotFn({
          slotId: logical.activeSlotId,
          upstreamConvId: logical.upstreamConvId,
          prompt: latestUserMessage,
          isMigrationInjection: false,
        });
        const finalUpstream = normalizeConvId(res?.upstreamConvId || res?.cid || logical.upstreamConvId);
        appendCleanTurn(cleanLocal, {
          role: "user",
          markdown: latestUserMessage,
          sourceSlotId: logical.activeSlotId,
          sourceUpstreamCid: finalUpstream,
        });
        if (res?.assistantMarkdown !== undefined) {
          appendCleanTurn(cleanLocal, {
            role: "assistant",
            markdown: res.assistantMarkdown,
            thinking: res.thinking || {},
            extra: res.extra || {},
            sourceSlotId: logical.activeSlotId,
            sourceUpstreamCid: finalUpstream,
          });
        }
        return {
          migrated: false,
          localConvId: cleanLocal,
          upstreamConvId: finalUpstream,
          result: res,
          routeMeta: getRouteMeta(cleanLocal),
        };
      }

      // ===== SLOT MISMATCH -> TRIGGER SEAMLESS LAZY MIGRATION =====
      // Flat-pack clean timeline (<= 20KB, zero is_migration_injection nesting)
      const packed = packFlatMigrationContext(cleanLocal, latestUserMessage);

      const candidates = [
        { slotId: String(targetSlotId), slotName: resolveSlotDisplayName(targetSlotId, targetSlotName) },
        ...(Array.isArray(fallbackSlots)
          ? fallbackSlots
              .filter((s) => s && s.slotId && String(s.slotId) !== String(targetSlotId) && String(s.slotId) !== logical.activeSlotId)
              .map((s) => ({ slotId: String(s.slotId), slotName: resolveSlotDisplayName(s.slotId, s.slotName || s.name) }))
          : []),
      ];

      let lastErr = null;
      const nextGen = logical.migrationGen + 1;

      for (const cand of candidates) {
        try {
          // PHASE 1: ALWAYS create a BRAND-NEW upstream conversation on cand.slotId (even when switching back to A!)
          const res = await sendOnSlotFn({
            slotId: cand.slotId,
            upstreamConvId: "", // Strictly empty -> forces brand-new upstream conversation!
            prompt: packed.text,
            isMigrationInjection: true,
          });
          const newUpstreamCid = normalizeConvId(res?.upstreamConvId || res?.cid || "");
          if (!newUpstreamCid) {
            throw new Error("The new slot did not return a valid new upstream conversation ID");
          }
          // Delete race: if the chat was deleted while the migration send
          // was in flight, never commit the logical row / history hop.
          if (isLogicalTombstoned({
            localConvId: cleanLocal,
            activeSlotId: logical.activeSlotId,
            upstreamConvId: logical.upstreamConvId,
          }) || isConversationTombstoned(dbHandle, cand.slotId, newUpstreamCid)) {
            const err = new Error("This chat has been deleted");
            err.status = 404;
            err.code = "NOT_FOUND";
            throw err;
          }

          // PHASE 2: Atomic single-transaction commit (ONLY after new slot succeeded!)
          const ts = now();
          dbHandle.exec("BEGIN IMMEDIATE;");
          try {
            dbHandle
              .prepare(
                `UPDATE logical_conversations
                 SET active_slot_id = ?, active_slot_name = ?, upstream_conv_id = ?,
                     migration_gen = ?, updated_at = ?
                 WHERE local_conv_id = ?`
              )
              .run(cand.slotId, cand.slotName, newUpstreamCid, nextGen, ts, cleanLocal);

            dbHandle
              .prepare(
                `INSERT INTO slot_migration_history(
                   local_conv_id, migration_gen,
                   from_slot_id, from_slot_name, from_upstream_cid,
                   to_slot_id, to_slot_name, to_upstream_cid,
                   packed_bytes, status, reason, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'committed', 'lazy_slot_switch', ?)`
              )
              .run(
                cleanLocal,
                nextGen,
                logical.activeSlotId,
                logical.activeSlotName,
                logical.upstreamConvId,
                cand.slotId,
                cand.slotName,
                newUpstreamCid,
                packed.bytes,
                ts
              );

            // Record ONLY the clean user message & assistant reply (NEVER the [SLOT_MIGRATION_CONTEXT] injection!)
            appendCleanTurn(cleanLocal, {
              role: "user",
              markdown: latestUserMessage,
              attachmentsMeta: Array.isArray(latestAttachmentsMeta) ? latestAttachmentsMeta : [],
              sourceSlotId: cand.slotId,
              sourceUpstreamCid: newUpstreamCid,
            });
            if (res?.assistantMarkdown !== undefined) {
              appendCleanTurn(cleanLocal, {
                role: "assistant",
                markdown: res.assistantMarkdown,
                thinking: res.thinking || {},
                extra: res.extra || {},
                sourceSlotId: cand.slotId,
                sourceUpstreamCid: newUpstreamCid,
              });
            }

            dbHandle.exec("COMMIT;");
          } catch (txErr) {
            try {
              dbHandle.exec("ROLLBACK;");
            } catch {}
            throw txErr;
          }

          return {
            migrated: true,
            localConvId: cleanLocal,
            fromSlotId: logical.activeSlotId,
            toSlotId: cand.slotId,
            upstreamConvId: newUpstreamCid,
            migrationGen: nextGen,
            packedBytes: packed.bytes,
            result: res,
            routeMeta: getRouteMeta(cleanLocal),
          };
        } catch (err) {
          lastErr = err;
          if (isLogicalTombstoned({
            localConvId: cleanLocal,
            activeSlotId: logical.activeSlotId,
            upstreamConvId: logical.upstreamConvId,
          })) {
            // Deleted mid-migration: no rollback audit row may resurrect it.
            throw err;
          }
          // Rollback audit log ONLY — logical_conversations & conversation_turns remain 100% untouched!
          try {
            dbHandle
              .prepare(
                `INSERT INTO slot_migration_history(
                   local_conv_id, migration_gen,
                   from_slot_id, from_slot_name, from_upstream_cid,
                   to_slot_id, to_slot_name, to_upstream_cid,
                   packed_bytes, status, reason, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, 'rolled_back', ?, ?)`
              )
              .run(
                cleanLocal,
                nextGen,
                logical.activeSlotId,
                logical.activeSlotName,
                logical.upstreamConvId,
                cand.slotId,
                cand.slotName,
                packed.bytes,
                String(err?.message || "migration_failed").slice(0, 200),
                now()
              );
          } catch {}
        }
      }

      throw lastErr || new Error("Lazy slot migration failed; state has been fully rolled back");
    });
  }

  return {
    withMigrationLock,
    ensureLogicalConversation,
    getLogicalConversation,
    getAllUpstreamTargetsForLogicalConv,
    isLogicalTombstoned,
    listLogicalConversationsForUser,
    getRouteMeta,
    getCleanTimeline,
    getDisplayTimelineWithMapping,
    resolveTurnUpstreamMapping,
    appendCleanTurn,
    syncEditAndResendTimeline,
    syncRegenerateTimeline,
    deleteLogicalConversation,
    updateLogicalConversationMeta,
    packFlatMigrationContext,
    executeLazyMigrationOrSend,
  };
}
