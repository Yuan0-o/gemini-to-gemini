import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ensureMigrationSchema } from "../src/db.mjs";
import { createConversationMigrationManager, MAX_MIGRATION_CONTEXT_BYTES } from "../src/conversation-migration.mjs";

function createTestDbWithSlots() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE IF NOT EXISTS gemini_slots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1
    );
  `);
  db.prepare("INSERT INTO gemini_slots(id, name, enabled) VALUES (?, ?, 1)").run("slot_a", "槽位 A");
  db.prepare("INSERT INTO gemini_slots(id, name, enabled) VALUES (?, ?, 1)").run("slot_b", "槽位 B");
  db.prepare("INSERT INTO gemini_slots(id, name, enabled) VALUES (?, ?, 1)").run("slot_c", "槽位 C");
  ensureMigrationSchema(db);
  return db;
}

test("multi-hop lazy migration A(#1) -> B(#11, 3 turns) -> C(#23) -> back to A(#35 fresh!), clean timeline, <=20KB flat pack", async () => {
  const db = createTestDbWithSlots();
  const mgr = createConversationMigrationManager({ dbHandle: db });

  // --- Hop 0: Slot A creates conversation #1 ---
  const sendLog = [];
  const hop0 = await mgr.executeLazyMigrationOrSend({
    localConvId: "1",
    ownerUserId: "u1",
    targetSlotId: "slot_a",
    latestUserMessage: "请帮我检查 D:\\work\\repo 的构建脚本",
    sendOnSlotFn: async (req) => {
      sendLog.push(req);
      return { upstreamConvId: "1", assistantMarkdown: "好的，我先检查项目结构。" };
    },
  });
  assert.equal(hop0.migrated, false);
  assert.equal(hop0.localConvId, "1");
  assert.equal(hop0.upstreamConvId, "1");

  // Attachment turn on Slot A
  mgr.appendCleanTurn("1", {
    role: "user",
    markdown: "我上传了设计截图，请参考。",
    attachmentsMeta: [{ name: "design.png", mimeType: "image/png" }],
    sourceSlotId: "slot_a",
    sourceUpstreamCid: "1",
  });
  mgr.appendCleanTurn("1", {
    role: "assistant",
    markdown: "已记录设计截图要点。",
    sourceSlotId: "slot_a",
    sourceUpstreamCid: "1",
  });

  // --- Hop 1: User reassigned to Slot B -> Lazy migration (#1 -> #11) + 2 more turns on Slot B ---
  const hop1 = await mgr.executeLazyMigrationOrSend({
    localConvId: "1",
    ownerUserId: "u1",
    targetSlotId: "slot_b",
    latestUserMessage: "继续第 1 步，生成测试报告",
    sendOnSlotFn: async (req) => {
      sendLog.push(req);
      assert.equal(req.slotId, "slot_b");
      assert.equal(req.upstreamConvId, "", "migration MUST create fresh upstream conv");
      assert.equal(req.isMigrationInjection, true);
      assert.ok(req.prompt.includes("[SLOT_MIGRATION_CONTEXT]"));
      assert.equal(req.prompt.includes("本地桥接"), false, "migration prompt must not carry any local-bridge anchor");
      assert.ok(Buffer.byteLength(req.prompt, "utf8") <= MAX_MIGRATION_CONTEXT_BYTES);
      return { upstreamConvId: "11", assistantMarkdown: "已在槽位 B 生成第一份报告。" };
    },
  });
  assert.equal(hop1.migrated, true);
  assert.equal(hop1.localConvId, "1");
  assert.equal(hop1.upstreamConvId, "11");
  assert.equal(hop1.migrationGen, 1);
  assert.equal(hop1.routeMeta.badgeLabel, "槽位 B · Upstream ID: 11 (continued 1 time)");

  // 2 more normal turns on Slot B (total 3 turns on Slot B)
  for (let i = 2; i <= 3; i += 1) {
    const turnRes = await mgr.executeLazyMigrationOrSend({
      localConvId: "1",
      ownerUserId: "u1",
      targetSlotId: "slot_b",
      latestUserMessage: `槽位 B 第 ${i} 轮追问`,
      sendOnSlotFn: async (req) => {
        sendLog.push(req);
        assert.equal(req.upstreamConvId, "11");
        assert.equal(req.isMigrationInjection, false);
        return { upstreamConvId: "11", assistantMarkdown: `槽位 B 第 ${i} 轮答复` };
      },
    });
    assert.equal(turnRes.migrated, false);
  }

  // --- Hop 2: Switch to Slot C -> Lazy migration (#11 -> #23) ---

  const hop2 = await mgr.executeLazyMigrationOrSend({
    localConvId: "1",
    ownerUserId: "u1",
    targetSlotId: "slot_c",
    latestUserMessage: "继续在槽位 C 推进",
    sendOnSlotFn: async (req) => {
      sendLog.push(req);
      assert.equal(req.slotId, "slot_c");
      assert.equal(req.upstreamConvId, "");
      assert.equal(req.prompt.includes("本地桥接"), false);
      assert.ok(Buffer.byteLength(req.prompt, "utf8") <= MAX_MIGRATION_CONTEXT_BYTES);
      return { upstreamConvId: "23", assistantMarkdown: "槽位 C 已接续。" };
    },
  });
  assert.equal(hop2.migrated, true);
  assert.equal(hop2.upstreamConvId, "23");
  assert.equal(hop2.migrationGen, 2);

  // --- Hop 3: Switch BACK to Slot A -> MUST create BRAND-NEW upstream #35 (NEVER reuse stale #1!) ---
  const hop3 = await mgr.executeLazyMigrationOrSend({
    localConvId: "1",
    ownerUserId: "u1",
    targetSlotId: "slot_a",
    latestUserMessage: "切回槽位 A 继续",
    sendOnSlotFn: async (req) => {
      sendLog.push(req);
      assert.equal(req.slotId, "slot_a");
      assert.equal(req.upstreamConvId, "", "switching back to A MUST create brand-new upstream conversation, never reuse #1");
      assert.equal(req.isMigrationInjection, true);
      assert.ok(req.prompt.includes("Historical cloud attachment: design.png") || req.prompt.includes("槽位 C 已接续"));
      // Verify ZERO nested [SLOT_MIGRATION_CONTEXT] inside the flat packed prompt!
      const matches = req.prompt.match(/\[SLOT_MIGRATION_CONTEXT\]/g) || [];
      assert.equal(matches.length, 1, "flat packer must NEVER nest previous migration injections");
      assert.ok(Buffer.byteLength(req.prompt, "utf8") <= MAX_MIGRATION_CONTEXT_BYTES);
      return { upstreamConvId: "35", assistantMarkdown: "已在槽位 A 新建 #35 并完整接续！" };
    },
  });
  assert.equal(hop3.migrated, true);
  assert.equal(hop3.localConvId, "1");
  assert.equal(hop3.upstreamConvId, "35");
  assert.equal(hop3.migrationGen, 3);
  assert.equal(hop3.routeMeta.badgeLabel, "槽位 A · Upstream ID: 35 (continued 3 times)");
  assert.equal(hop3.routeMeta.chainText, "槽位 A:#1 → 槽位 B:#11 → 槽位 C:#23 → 槽位 A:#35");
  assert.equal(hop3.routeMeta.migrationChain.length, 4);

  // Clean timeline Single Source of Truth has ZERO migration injections!
  const clean = mgr.getCleanTimeline("1");
  assert.ok(clean.length >= 10);
  for (const t of clean) {
    assert.equal(t.isMigrationInjection, false);
    assert.equal(t.markdown.includes("[SLOT_MIGRATION_CONTEXT]"), false);
  }

  // Attempt to directly append a migration injection is blocked by hard rule
  assert.equal(mgr.appendCleanTurn("1", { role: "user", markdown: "[SLOT_MIGRATION_CONTEXT]\nhack" }), null);
});

test("flat packer enforces strict <=20KB ceiling even with 50KB history + cloud attachment placeholders", () => {
  const db = createTestDbWithSlots();
  const mgr = createConversationMigrationManager({ dbHandle: db });

  mgr.ensureLogicalConversation({
    localConvId: "big_1",
    ownerUserId: "u1",
    activeSlotId: "slot_a",
    upstreamConvId: "big_1",
  });

  // Insert 16 huge turns (~50KB total) including code fences and cloud attachments
  for (let i = 0; i < 8; i += 1) {
    mgr.appendCleanTurn("big_1", {
      role: "user",
      markdown: `问题 ${i}: ` + "测试内容".repeat(400) + "\n```js\n" + "console.log('x');\n".repeat(120) + "```",
      attachmentsMeta: i === 0 ? [{ name: "spec.pdf", mimeType: "application/pdf" }] : [],
    });
    mgr.appendCleanTurn("big_1", {
      role: "assistant",
      markdown: `回复 ${i}: ` + "详细分析结论".repeat(450),
    });
  }

  const packed = mgr.packFlatMigrationContext("big_1", "请根据以上所有内容给出最终结论");
  assert.ok(packed.bytes <= MAX_MIGRATION_CONTEXT_BYTES, `expected <= 20480 bytes, got ${packed.bytes}`);
  assert.ok(packed.text.includes("Historical cloud attachment: spec.pdf"));
  assert.ok(packed.text.includes("请根据以上所有内容给出最终结论"));
});

test("concurrent double-click mutex creates ONLY ONE upstream conversation on new slot", async () => {
  const db = createTestDbWithSlots();
  const mgr = createConversationMigrationManager({ dbHandle: db });

  mgr.ensureLogicalConversation({
    localConvId: "race_1",
    ownerUserId: "u1",
    activeSlotId: "slot_a",
    upstreamConvId: "race_1",
  });
  mgr.appendCleanTurn("race_1", { role: "user", markdown: "hello" });
  mgr.appendCleanTurn("race_1", { role: "assistant", markdown: "hi" });

  let newConvCreations = 0;
  const sendOnSlotFn = async (req) => {
    await new Promise((r) => setTimeout(r, 40));
    if (!req.upstreamConvId) {
      newConvCreations += 1;
      return { upstreamConvId: `b_fresh_${newConvCreations}`, assistantMarkdown: "migrated!" };
    }
    return { upstreamConvId: req.upstreamConvId, assistantMarkdown: "continued!" };
  };

  const [r1, r2] = await Promise.all([
    mgr.executeLazyMigrationOrSend({
      localConvId: "race_1",
      ownerUserId: "u1",
      targetSlotId: "slot_b",
      latestUserMessage: "msg 1",
      sendOnSlotFn,
    }),
    mgr.executeLazyMigrationOrSend({
      localConvId: "race_1",
      ownerUserId: "u1",
      targetSlotId: "slot_b",
      latestUserMessage: "msg 2",
      sendOnSlotFn,
    }),
  ]);

  assert.equal(newConvCreations, 1, "per-conversation mutex MUST prevent duplicate upstream chats on double-click");
  assert.equal(r1.migrated, true);
  assert.equal(r2.migrated, false);
  assert.equal(r1.upstreamConvId, "b_fresh_1");
  assert.equal(r2.upstreamConvId, "b_fresh_1");
});

test("two-phase atomic rollback on failure + failover + edit/regenerate/delete/temp-chat timeline sync", async () => {
  const db = createTestDbWithSlots();
  const mgr = createConversationMigrationManager({ dbHandle: db });

  mgr.ensureLogicalConversation({
    localConvId: "tx_1",
    ownerUserId: "u1",
    activeSlotId: "slot_a",
    upstreamConvId: "tx_1",
  });
  mgr.appendCleanTurn("tx_1", { role: "user", markdown: "初始问题" });
  mgr.appendCleanTurn("tx_1", { role: "assistant", markdown: "初始回答" });

  // 1. New slot throws 429 with no fallback -> complete rollback, zero DB pollution
  await assert.rejects(
    () =>
      mgr.executeLazyMigrationOrSend({
        localConvId: "tx_1",
        ownerUserId: "u1",
        targetSlotId: "slot_b",
        latestUserMessage: "会失败的消息",
        sendOnSlotFn: async () => {
          throw new Error("HTTP 429 rate limited");
        },
      }),
    /429/
  );
  const afterRollback = mgr.getLogicalConversation("tx_1");
  assert.equal(afterRollback.activeSlotId, "slot_a");
  assert.equal(afterRollback.upstreamConvId, "tx_1");
  assert.equal(afterRollback.migrationGen, 0);
  assert.equal(mgr.getCleanTimeline("tx_1").length, 2, "rolled back turn MUST NOT pollute clean timeline");

  // 2. Failover from failing slot_b to healthy fallback slot_c succeeds atomically!
  const failoverRes = await mgr.executeLazyMigrationOrSend({
    localConvId: "tx_1",
    ownerUserId: "u1",
    targetSlotId: "slot_b",
    fallbackSlots: [{ slotId: "slot_c", slotName: "槽位 C" }],
    latestUserMessage: "故障转移消息",
    sendOnSlotFn: async (req) => {
      if (req.slotId === "slot_b") throw new Error("slot_b timeout");
      return { upstreamConvId: "failover_99", assistantMarkdown: "槽位 C 容灾接管成功" };
    },
  });
  assert.equal(failoverRes.migrated, true);
  assert.equal(failoverRes.toSlotId, "slot_c");
  assert.equal(failoverRes.upstreamConvId, "failover_99");
  assert.equal(mgr.getCleanTimeline("tx_1").length, 4);

  // 3. Edit & Resend at turnIndex 2 truncates turns >= 2 cleanly
  const afterEdit = mgr.syncEditAndResendTimeline("tx_1", 2, {
    newUserMarkdown: "修改后的第2轮提问",
    newAssistantMarkdown: "修改后的第2轮回答",
    sourceSlotId: "slot_c",
    sourceUpstreamCid: "c_failover_99",
  });
  assert.equal(afterEdit.length, 4);
  assert.equal(afterEdit[2].markdown, "修改后的第2轮提问");
  assert.equal(afterEdit[3].markdown, "修改后的第2轮回答");

  // 4. Regenerate overwrites last assistant turn in-place
  const afterRegen = mgr.syncRegenerateTimeline("tx_1", {
    newAssistantMarkdown: "重新生成的最终回答",
    sourceSlotId: "slot_c",
    sourceUpstreamCid: "c_failover_99",
  });
  assert.equal(afterRegen.length, 4);
  assert.equal(afterRegen[3].markdown, "重新生成的最终回答");

  // 5. Temp chat NEVER persists to logical_conversations
  const tempRes = await mgr.executeLazyMigrationOrSend({
    localConvId: "tmp_999",
    ownerUserId: "u1",
    targetSlotId: "slot_c",
    latestUserMessage: "临时消息",
    isTemporary: true,
    sendOnSlotFn: async () => ({ upstreamConvId: "tmp_999", assistantMarkdown: "临时回复" }),
  });
  assert.equal(tempRes.isTemporary, true);
  assert.equal(mgr.getLogicalConversation("tmp_999"), null);

  // 6. Delete cascades across logical_conversations, conversation_turns, and slot_migration_history
  const del = mgr.deleteLogicalConversation("tx_1", "u1");
  assert.equal(del.deleted, true);
  assert.equal(mgr.getLogicalConversation("tx_1"), null);
  assert.equal(mgr.getCleanTimeline("tx_1").length, 0);
  const histCount = db.prepare("SELECT COUNT(*) AS c FROM slot_migration_history WHERE local_conv_id = ?").get("tx_1").c;
  assert.equal(histCount, 0);
});

test("Group1-#2: regenerating first assistant turn A1 updates A1 in-place without corrupting last turn A2 (plus reload, next migration, and last-turn regen control)", async () => {
  const db = createTestDbWithSlots();
  const mgr = createConversationMigrationManager({ dbHandle: db });

  mgr.ensureLogicalConversation({
    localConvId: "regen_1",
    ownerUserId: "u1",
    activeSlotId: "slot_a",
    upstreamConvId: "regen_1",
  });
  mgr.appendCleanTurn("regen_1", { role: "user", markdown: "Q1", sourceSlotId: "slot_a", sourceUpstreamCid: "regen_1" });
  mgr.appendCleanTurn("regen_1", { role: "assistant", markdown: "A1", sourceSlotId: "slot_a", sourceUpstreamCid: "regen_1" });
  mgr.appendCleanTurn("regen_1", { role: "user", markdown: "Q2", sourceSlotId: "slot_a", sourceUpstreamCid: "regen_1" });
  mgr.appendCleanTurn("regen_1", { role: "assistant", markdown: "A2", sourceSlotId: "slot_a", sourceUpstreamCid: "regen_1" });

  // Regenerate turnIndex 1 (A1) -> MUST update A1, NEVER overwrite A2!
  const afterA1 = mgr.syncRegenerateTimeline("regen_1", {
    targetTurnIndex: 1,
    newAssistantMarkdown: "新版A1",
    sourceSlotId: "slot_a",
    sourceUpstreamCid: "regen_1",
  });
  assert.deepEqual(
    afterA1.map((t) => `${t.role}:${t.markdown}`),
    ["user:Q1", "assistant:新版A1", "user:Q2", "assistant:A2"]
  );

  // Reload / fresh read from SQLite preserves exact order
  const reloaded = mgr.getCleanTimeline("regen_1");
  assert.deepEqual(
    reloaded.map((t) => `${t.role}:${t.markdown}`),
    ["user:Q1", "assistant:新版A1", "user:Q2", "assistant:A2"]
  );

  // Next migration packs 新版A1 and A2 intact
  const packed = mgr.packFlatMigrationContext("regen_1", "Q3");
  assert.ok(packed.text.includes("新版A1"));
  assert.ok(packed.text.includes("A2"));

  // Control case: regenerating the LAST assistant turn (turnIndex 3 -> A2) updates A2 only
  const afterA2 = mgr.syncRegenerateTimeline("regen_1", {
    targetTurnIndex: 3,
    newAssistantMarkdown: "新版A2",
    sourceSlotId: "slot_a",
    sourceUpstreamCid: "regen_1",
  });
  assert.deepEqual(
    afterA2.map((t) => `${t.role}:${t.markdown}`),
    ["user:Q1", "assistant:新版A1", "user:Q2", "assistant:新版A2"]
  );
});

test("Group1-#3: migration NEVER silently truncates 22,816-byte Chinese latestUserMessage; rejects before sending if over protocol ceiling", async () => {
  const db = createTestDbWithSlots();
  const mgr = createConversationMigrationManager({ dbHandle: db });

  mgr.ensureLogicalConversation({
    localConvId: "huge_msg_1",
    ownerUserId: "u1",
    activeSlotId: "slot_a",
    upstreamConvId: "huge_msg_1",
  });
  mgr.appendCleanTurn("huge_msg_1", { role: "user", markdown: "前文目标" });
  mgr.appendCleanTurn("huge_msg_1", { role: "assistant", markdown: "前文回答" });

  // Build exact 22,816-byte Chinese prompt with explicit tail marker
  const tailMarker = "<<<TAIL_MARKER_22816_END>>>";
  const prefix = "中文长指令测试内容。"; // 30 UTF-8 bytes
  const padBytes = 22816 - Buffer.byteLength(tailMarker, "utf8");
  const repeatCount = Math.floor(padBytes / Buffer.byteLength(prefix, "utf8"));
  const rem = padBytes - repeatCount * Buffer.byteLength(prefix, "utf8");
  const longPrompt = prefix.repeat(repeatCount) + "x".repeat(rem) + tailMarker;
  assert.equal(Buffer.byteLength(longPrompt, "utf8"), 22816);

  // Case A: Default protocol limit allows full 22,816-byte message -> upstream MUST receive tail marker intact ONCE
  const receivedPrompts = [];
  const res = await mgr.executeLazyMigrationOrSend({
    localConvId: "huge_msg_1",
    ownerUserId: "u1",
    targetSlotId: "slot_b",
    latestUserMessage: longPrompt,
    sendOnSlotFn: async (req) => {
      receivedPrompts.push(req.prompt);
      return { upstreamConvId: "b_long_1", assistantMarkdown: "完整收到尾标" };
    },
  });
  assert.equal(res.migrated, true);
  assert.equal(receivedPrompts.length, 1);
  assert.ok(receivedPrompts[0].includes(tailMarker), "upstream MUST receive complete latestUserMessage including tail marker");
  const cleanAfter = mgr.getCleanTimeline("huge_msg_1");
  assert.equal(cleanAfter[cleanAfter.length - 2].markdown, longPrompt);

  // Case B: Message exceeding single-request protocol limit MUST be rejected BEFORE sending, with 0 upstream calls & 0 fake DB writes
  let sendCallsWhenOverLimit = 0;
  const turnsCountBefore = mgr.getCleanTimeline("huge_msg_1").length;
  const tooBigPrompt = "超大消息不可静默截断".repeat(3000) + "<<<OVER_LIMIT_TAIL>>>"; // ~90KB UTF-8
  await assert.rejects(
    () =>
      mgr.executeLazyMigrationOrSend({
        localConvId: "huge_msg_1",
        ownerUserId: "u1",
        targetSlotId: "slot_c",
        latestUserMessage: tooBigPrompt,
        sendOnSlotFn: async () => {
          sendCallsWhenOverLimit += 1;
          return { upstreamConvId: "c_never", assistantMarkdown: "should never run" };
        },
      }),
    (err) => err && err.code === "MIGRATION_MESSAGE_TOO_LARGE" && err.status === 413
  );
  assert.equal(sendCallsWhenOverLimit, 0, "oversized migration message must NEVER be sent truncated");
  assert.equal(mgr.getLogicalConversation("huge_msg_1").activeSlotId, "slot_b", "slot must NOT flip on rejected migration");
  assert.equal(mgr.getCleanTimeline("huge_msg_1").length, turnsCountBefore, "must NOT commit fake user turn when rejected");
});

test("Group3-#10a: recent PDF attachment metadata (no content) is preserved before & after migration with cross-slot non-readable notice", async () => {
  const db = createTestDbWithSlots();
  const mgr = createConversationMigrationManager({ dbHandle: db });
  mgr.ensureLogicalConversation({
    localConvId: "att_recent_1",
    ownerUserId: "u1",
    activeSlotId: "slot_a",
    upstreamConvId: "up_att_a",
  });
  mgr.appendCleanTurn("att_recent_1", {
    role: "user",
    markdown: "请帮我分析这份财报 PDF",
    attachmentsMeta: [{ name: "Q4-report.pdf", mimeType: "application/pdf", size: 102400, kind: "document" }],
    sourceSlotId: "slot_a",
    sourceUpstreamCid: "up_att_a",
  });
  mgr.appendCleanTurn("att_recent_1", {
    role: "assistant",
    markdown: "已阅读 Q4-report.pdf，营收增长 20%。",
    sourceSlotId: "slot_a",
    sourceUpstreamCid: "up_att_a",
  });

  // Only 2 turns exist -> BOTH are in recentTurns (NOT earlySummary!)
  const packed = mgr.packFlatMigrationContext("att_recent_1", "请结合刚才的财报继续总结风险点");
  assert.ok(
    packed.text.includes("Q4-report.pdf"),
    "recent turn PDF filename MUST appear in packed migration context!"
  );
  assert.ok(
    packed.text.includes("not directly readable across slots"),
    "packed migration context MUST include cross-slot non-readable attachment explanation"
  );
});

test("Group3-#10b: cross-slot & legacy bridge_result turn mapping disables old-slot edits and maps post-migration edits to exact upstream index", async () => {
  const db = createTestDbWithSlots();
  const mgr = createConversationMigrationManager({ dbHandle: db });
  // 2 turns (Q1/A1, Q2/A2) on slot_a
  mgr.ensureLogicalConversation({
    localConvId: "map_conv_1",
    ownerUserId: "u1",
    activeSlotId: "slot_a",
    upstreamConvId: "up_slot_a",
  });
  mgr.appendCleanTurn("map_conv_1", { role: "user", markdown: "Old Q1", sourceSlotId: "slot_a", sourceUpstreamCid: "up_slot_a" });
  mgr.appendCleanTurn("map_conv_1", { role: "assistant", markdown: "Old A1", sourceSlotId: "slot_a", sourceUpstreamCid: "up_slot_a" });
  mgr.appendCleanTurn("map_conv_1", { role: "user", markdown: "Old Q2", sourceSlotId: "slot_a", sourceUpstreamCid: "up_slot_a" });
  mgr.appendCleanTurn("map_conv_1", { role: "assistant", markdown: "Old A2", sourceSlotId: "slot_a", sourceUpstreamCid: "up_slot_a" });

  // Migrate to slot_b (first post-migration pair: Q3/A3 -> upstream indices 0 and 1 on up_slot_b)
  await mgr.executeLazyMigrationOrSend({
    localConvId: "map_conv_1",
    ownerUserId: "u1",
    targetSlotId: "slot_b",
    latestUserMessage: "New Q3 on slot_b",
    sendOnSlotFn: async () => ({ upstreamConvId: "up_slot_b", assistantMarkdown: "New A3 initial" }),
  });

  // Interleaved hidden legacy bridge_result row (as stored by pre-removal DBs) + follow-up
  // assistant reply on slot_b (upstream indices 2 and 3 on up_slot_b!)
  db.prepare(
    `INSERT INTO conversation_turns(
       local_conv_id, turn_index, role, markdown, thinking_json, attachments_meta_json, extra_json,
       is_migration_injection, source_slot_id, source_upstream_cid, created_at, updated_at
     ) VALUES (?, ?, 'bridge_result', ?, '{}', '[]', '{}', 0, ?, ?, ?, ?)`
  ).run("map_conv_1", 6, "[LOCAL_BRIDGE_RESULT] ok", "slot_b", "up_slot_b", Date.now(), Date.now());
  mgr.appendCleanTurn("map_conv_1", {
    role: "assistant",
    markdown: "New A3 follow-up",
    sourceSlotId: "slot_b",
    sourceUpstreamCid: "up_slot_b",
  });
  // Second post-migration user turn Q4 + A4 (display indices 7 & 8, but upstream indices 4 & 5 on up_slot_b!)
  mgr.appendCleanTurn("map_conv_1", { role: "user", markdown: "New Q4", sourceSlotId: "slot_b", sourceUpstreamCid: "up_slot_b" });
  mgr.appendCleanTurn("map_conv_1", { role: "assistant", markdown: "New A4", sourceSlotId: "slot_b", sourceUpstreamCid: "up_slot_b" });

  assert.equal(typeof mgr.getDisplayTimelineWithMapping, "function", "must expose getDisplayTimelineWithMapping");
  assert.equal(typeof mgr.resolveTurnUpstreamMapping, "function", "must expose resolveTurnUpstreamMapping");

  const display = mgr.getDisplayTimelineWithMapping("map_conv_1");
  // Display turns exclude bridge_result: [Old Q1(0), Old A1(1), Old Q2(2), Old A2(3), New Q3(4), New A3 initial(5), New A3 follow-up(6), New Q4(7), New A4(8)]
  assert.equal(display.length, 9);

  // Old-slot turns (0..3) MUST be explicitly non-editable & non-regeneratable!
  for (let i = 0; i < 4; i += 1) {
    assert.equal(display[i].editableOnUpstream, false, `old slot turn ${i} must NOT be editable on new slot`);
    assert.equal(display[i].turnActions.canEdit, false);
    assert.equal(display[i].turnActions.canRedo, false);
    assert.equal(display[i].turnActions.canModify, false);
  }

  // Post-migration turns map to exact upstream indices accounting for bridge_result!
  const mapQ3 = mgr.resolveTurnUpstreamMapping("map_conv_1", 4);
  assert.equal(mapQ3.editableOnUpstream, true);
  assert.equal(mapQ3.upstreamTurnIndex, 0, "New Q3 is upstream index 0 on slot_b");

  const mapQ4 = mgr.resolveTurnUpstreamMapping("map_conv_1", 7);
  assert.equal(mapQ4.editableOnUpstream, true);
  assert.equal(mapQ4.upstreamTurnIndex, 4, "New Q4 must skip slot_a turns AND count bridge_result -> upstream index 4");

  // Editing New Q4 (display index 7) updates ONLY New Q4/A4 cleanly, NEVER corrupting Old Q1..A3!
  mgr.syncEditAndResendTimeline("map_conv_1", 7, {
    newUserMarkdown: "New Q4 edited",
    newAssistantMarkdown: "New A4 edited",
    sourceSlotId: "slot_b",
    sourceUpstreamCid: "up_slot_b",
  });
  const afterEdit = mgr.getDisplayTimelineWithMapping("map_conv_1");
  assert.equal(afterEdit[0].markdown, "Old Q1");
  assert.equal(afterEdit[4].markdown, "New Q3 on slot_b");
  assert.equal(afterEdit[6].markdown, "New A3 follow-up");
  assert.equal(afterEdit[7].markdown, "New Q4 edited");
  assert.equal(afterEdit[8].markdown, "New A4 edited");
});
