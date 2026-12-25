import test from "node:test"; import assert from "node:assert/strict";
import { parseQuotaText, quotaFromSnapshot, readQuotaInPage } from "../src/slot-quota.mjs";
import { listAllowed, isAllowed } from "../src/user-slots.mjs";
test("quota parse",()=>{ const q=parseQuotaText("Current usage 38% resets 15:40 Weekly limit 12%"); assert.equal(q.fiveHour.leftPct,62); assert.equal(q.weekly.leftPct,88); assert.equal(parseQuotaText("nope"),null); });
test("ZZY all slots dynamic", async () => {
  const { default: Database } = await import("better-sqlite3").catch(()=>({default:null}));
  if (!Database) return;
  const db=new Database(":memory:");
  db.exec("CREATE TABLE users(id TEXT,username TEXT,slot_id TEXT,created_at TEXT);CREATE TABLE gemini_slots(id TEXT,enabled INT,created_at TEXT);CREATE TABLE user_slots(user_id TEXT,slot_target TEXT,local_slot_id TEXT,remote_node_id TEXT,remote_slot_id TEXT,is_default INT,sort_order INT,last_used_at INT,created_at TEXT);");
  db.prepare("INSERT INTO users VALUES('u1','ZZY','s1','')").run();
  db.prepare("INSERT INTO gemini_slots VALUES('s1',1,''),('s2',1,'')").run();
  assert.equal(listAllowed(db,"u1").length,2); assert.equal(isAllowed(db,"u1","s2"),true);
});
test("quota official reset times",()=>{ const q=parseQuotaText("Current usage 2% used\nResets at 15:18\nWeekly limit 0% used\nResets December 26 at 14:18", Date.parse("2026-12-21T12:00:00")); assert.equal(q.fiveHour.usedPct,2); assert.match(q.fiveHour.resetAt,/T15:18/); assert.match(q.weekly.resetAt,/12-26T14:18/); });
test("quotaFromSnapshot ignores extra url field and plan text (regression guard)", () => {
  const nowMs = Date.parse("2026-12-25T12:00:00Z");
  const snapWithPlan = {
    vals: [20, 10],
    text: "Current plan\nGoogle AI Pro\nCurrent usage 20% Weekly limit 10%",
    url: "https://gemini.google.com/usage",
  };
  const snapPlain = {
    vals: [20, 10],
    text: "Current usage 20% Weekly limit 10%",
  };
  assert.deepEqual(quotaFromSnapshot(snapWithPlan, nowMs), quotaFromSnapshot(snapPlain, nowMs));
});

test("quotaFromSnapshot honors remaining/left polarity on vals and supports 1-bar & unsupported (B.5)", () => {
  const nowMs = Date.parse("2026-12-25T12:00:00Z");
  const leftSnap = {
    vals: [80, 60],
    text: "Current usage 80% remaining\nWeekly limit 60% remaining",
    url: "https://gemini.google.com/usage",
  };
  const qLeft = quotaFromSnapshot(leftSnap, nowMs);
  assert.equal(qLeft.supported, true);
  assert.equal(qLeft.fiveHour.leftPct, 80);
  assert.equal(qLeft.fiveHour.usedPct, 20);
  assert.equal(qLeft.weekly.leftPct, 60);
  assert.equal(qLeft.weekly.usedPct, 40);

  // 1-bar fallback
  const oneBar = quotaFromSnapshot({ vals: [35], text: "Current usage 35% used", url: "https://gemini.google.com/usage" }, nowMs);
  assert.equal(oneBar.supported, true);
  assert.equal(oneBar.fiveHour.usedPct, 35);
  assert.equal(oneBar.fiveHour.leftPct, 65);
  assert.equal(oneBar.weekly, null);

  // Cleanly settled /usage page with zero bars -> supported: false
  const unsupported = quotaFromSnapshot({ vals: [], text: "Usage summary", url: "https://gemini.google.com/usage", settled: true }, nowMs);
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.fiveHour, null);
  assert.equal(unsupported.weekly, null);

  // Unsettled empty snapshot -> null (parse error / still loading)
  assert.equal(quotaFromSnapshot({ vals: [], text: "Usage summary", url: "https://gemini.google.com/usage" }, nowMs), null);
});

test("readQuotaInPage excludes indeterminate spinners and loading indicators (B.5)", () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  try {
    const makeBar = ({ tagName = "MAT-PROGRESS-BAR", val = null, mode = "", cls = "", inSpinner = false }) => ({
      tagName,
      className: cls,
      value: val,
      getAttribute: (k) => {
        if (k === "aria-valuenow") return val === null ? "" : String(val);
        if (k === "mode") return mode;
        return null;
      },
      closest: (sel) => (inSpinner && sel.includes("spinner") ? {} : null),
    });
    globalThis.location = { href: "https://gemini.google.com/usage" };
    globalThis.document = {
      body: { innerText: "Current usage 25% used\nWeekly limit 10% used" },
      querySelectorAll: () => [
        makeBar({ tagName: "MAT-PROGRESS-BAR", val: 0, mode: "indeterminate" }),
        makeBar({ tagName: "MAT-PROGRESS-BAR", val: 0, inSpinner: true }),
        makeBar({ tagName: "MAT-PROGRESS-SPINNER", val: 0 }),
        makeBar({ tagName: "MAT-PROGRESS-BAR", val: 25 }),
        makeBar({ tagName: "MAT-PROGRESS-BAR", val: 10 }),
      ],
    };
    const snap = readQuotaInPage();
    assert.deepEqual(snap.vals, [25, 10]);
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});
