import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import {
  classifyConsentCard,
  classifyTaskToggleCandidates,
  classifyTaskToggleEvidence,
  mergeTaskCapability,
  coerceTaskModel,
  isSharedSlotConsentBlocked,
  isTaskAllowedForUser,
  isTakeoverAllowedForUser,
  normalizeChatMode,
  policyAllowsUser,
} from "../src/task-policy.mjs";
import {
  createTaskBrowserController,
  isProtectedHostPageUrl,
  mapProportionalPoint,
  normalizeTaskInputPayload,
} from "../src/slot-task-browser.mjs";
import { ensureTaskPolicyColumns } from "../src/db.mjs";
import { resolveChatToolTiming, VALID_CHAT_MODES } from "../src/slot-chat-actions.mjs";

const user = { id: "u1", role: "user" };
const admin = { id: "a1", role: "admin" };

test("task policy matrix: defaults, shared vs dedicated, admin, disabled", () => {
  // Defaults: Task auto (any bound user incl. shared), takeover dedicated_only.
  assert.equal(isTaskAllowedForUser({}, user, { isSharedSlot: true }), true);
  assert.equal(isTaskAllowedForUser({}, user, { isSharedSlot: false }), true);
  assert.equal(isTakeoverAllowedForUser({}, user, { isSharedSlot: true }), false);
  assert.equal(isTakeoverAllowedForUser({}, user, { isSharedSlot: false }), true);
  assert.equal(isTakeoverAllowedForUser({}, admin, { isSharedSlot: true }), true);

  for (const policy of ["auto", "enabled"]) {
    assert.equal(policyAllowsUser(policy, user, { isSharedSlot: true }), true, policy);
  }
  assert.equal(policyAllowsUser("disabled", user, {}), false);
  assert.equal(policyAllowsUser("disabled", admin, {}), false, "disabled blocks admin too");
  assert.equal(policyAllowsUser("admin_only", user, {}), false);
  assert.equal(policyAllowsUser("admin_only", admin, {}), true);
  assert.equal(policyAllowsUser("dedicated_only", user, { isSharedSlot: false }), true);
  assert.equal(policyAllowsUser("dedicated_only", user, { isSharedSlot: true }), false);
  assert.equal(policyAllowsUser("nonsense", user, { isSharedSlot: true }), true, "unknown falls back to auto");
  assert.equal(
    isTaskAllowedForUser({ task_mode_policy: "disabled" }, admin, {}),
    false,
  );
});

test("task model coercion: Auto -> highest task model, Free -> null", () => {
  assert.equal(coerceTaskModel("auto", "pro"), "neon");
  assert.equal(coerceTaskModel("auto", "plus"), "helium");
  assert.equal(coerceTaskModel("auto", "ultra"), "carbon");
  assert.equal(coerceTaskModel("helium", "pro"), "helium", "valid task model kept");
  assert.equal(coerceTaskModel("carbon", "pro"), "neon", "over-tier coerced down");
  assert.equal(coerceTaskModel("auto", "free"), null);
  assert.equal(coerceTaskModel("", "free"), null);
  assert.equal(normalizeChatMode("task"), "task");
  assert.equal(normalizeChatMode("agent"), "task");
  assert.equal(normalizeChatMode("chat"), "chat");
  assert.deepEqual([...VALID_CHAT_MODES], ["chat", "task"]);
});

test("task timing: 600s floor, no stall auto-resend", () => {
  const t = resolveChatToolTiming({ mode: "task", timeoutMs: 180_000, model: "neon" });
  assert.ok(t.timeoutMs >= 600_000);
  assert.equal(t.allowStallRetry, false);
  const chat = resolveChatToolTiming({ mode: "chat", model: "auto" });
  assert.equal(chat.allowStallRetry, true);
});

test("shared-slot consent guard: account-level blocked, sandbox + deny allowed", () => {
  const blocked = (over) =>
    isSharedSlotConsentBlocked({ isSharedSlot: true, user, ...over });
  assert.equal(blocked({ cardKind: "drive-share-confirmation-dialog", actionLabel: "Share" }), true);
  assert.equal(blocked({ cardKind: "extension-opt-in", actionLabel: "Allow" }), true);
  assert.equal(blocked({ cardTitle: "Connect to Google Drive", actionLabel: "Connect" }), true);
  assert.equal(blocked({ cardKind: "mcp-consent-card", actionLabel: "" }), true, "index-only fails closed");
  // Sandbox task cards stay answerable by the task owner.
  assert.equal(blocked({ cardKind: "remy-confirmation-card-v2", decision: "allow" }), false);
  assert.equal(blocked({ cardKind: "remy-elicitation-card", actionLabel: "Submit" }), false);
  assert.equal(blocked({ cardKind: "action-card", actionLabel: "Continue" }), false);
  // Deny/cancel always allowed, even on account-level cards.
  assert.equal(blocked({ cardKind: "drive-share-confirmation-dialog", actionLabel: "Cancel" }), false);
  assert.equal(blocked({ cardKind: "extension-opt-in", decision: "deny" }), false);
  // Dedicated slot and admin are never blocked.
  assert.equal(
    isSharedSlotConsentBlocked({ isSharedSlot: false, user, cardKind: "drive-share", actionLabel: "Share" }),
    false,
  );
  assert.equal(
    isSharedSlotConsentBlocked({ isSharedSlot: true, user: admin, cardKind: "drive-share", actionLabel: "Share" }),
    false,
  );
  assert.equal(classifyConsentCard({ cardKind: "gmail-consent" }).accountLevel, true);
});

test("capability classifier: real toggle only, upsell/disabled rejected", () => {
  assert.equal(classifyTaskToggleCandidates([{ label: "Task", visible: true }]), true);
  assert.equal(classifyTaskToggleCandidates([{ label: "Agent", visible: true }]), true);
  assert.equal(classifyTaskToggleCandidates([{ label: "", dataMode: "task", visible: true }]), true);
  assert.equal(classifyTaskToggleCandidates([{ label: "Chat", visible: true }]), false);
  assert.equal(classifyTaskToggleCandidates([{ label: "Task", visible: false }]), false);
  assert.equal(classifyTaskToggleCandidates([{ label: "Task", visible: true, disabled: true }]), false);
  assert.equal(classifyTaskToggleCandidates([{ label: "Upgrade to Task", visible: true }]), false);
  assert.equal(classifyTaskToggleCandidates([{ label: "Task — Ultra only", visible: true }]), false);
  assert.equal(classifyTaskToggleCandidates([]), false);
  // Official pill variants: icon ligature, badge, aria-label, Task mode.
  assert.equal(classifyTaskToggleCandidates([{ label: "task_alt Task", visible: true }]), true);
  assert.equal(classifyTaskToggleCandidates([{ label: "Task New", visible: true }]), true);
  assert.equal(classifyTaskToggleCandidates([{ label: "", ariaLabel: "Task mode", visible: true }]), true);
  assert.equal(classifyTaskToggleCandidates([{ label: "任务模式", visible: true }]), true);
  assert.equal(classifyTaskToggleCandidates([{ label: "", testId: "task-mode-toggle", visible: true }]), true);
  assert.equal(classifyTaskToggleCandidates([{ label: "", testId: "scheduled-task-button", visible: true }]), false);
  assert.equal(classifyTaskToggleCandidates([{ label: "Scheduled tasks", visible: true }]), false);
});

test("capability evidence tri-state: conversation page inconclusive, chat-only conclusive", () => {
  assert.deepEqual(classifyTaskToggleEvidence([]), {
    available: false, conclusive: false, hasChat: false, hasTask: false,
  });
  const chatOnly = classifyTaskToggleEvidence([{ label: "forum Chat", visible: true }]);
  assert.equal(chatOnly.available, false);
  assert.equal(chatOnly.conclusive, true);
  const both = classifyTaskToggleEvidence([
    { label: "Chat", visible: true },
    { label: "task_alt Task Beta", visible: true },
  ]);
  assert.equal(both.available, true);
  assert.equal(both.conclusive, true);
  // Sticky merge: inconclusive never clears, conclusive negative does.
  assert.equal(mergeTaskCapability(true, classifyTaskToggleEvidence([])), true);
  assert.equal(mergeTaskCapability(true, chatOnly), false);
  assert.equal(mergeTaskCapability(false, both), true);
  assert.equal(mergeTaskCapability(true, null), true);
});

test("task input allowlist", () => {
  assert.equal(normalizeTaskInputPayload({ type: "keydown", key: "c", ctrlKey: true }).key, "c");
  assert.equal(normalizeTaskInputPayload({ type: "keydown", key: "v", metaKey: true }).key, "v");
  assert.equal(normalizeTaskInputPayload({ type: "keydown", key: "Tab" }).key, "Tab");
  assert.equal(normalizeTaskInputPayload({ type: "paste", text: "hello" }).text, "hello");
  assert.deepEqual(
    mapProportionalPoint({ x: 0.5, y: 0.5 }, { x: 100, y: 50, width: 800, height: 600 }),
    { x: 500, y: 350 },
  );
  for (const bad of [
    { type: "keydown", key: "l", ctrlKey: true },
    { type: "keydown", key: "t", ctrlKey: true },
    { type: "keydown", key: "F12" },
    { type: "keydown", key: "Escape" },
    { type: "keydown", key: "a", altKey: true },
    { type: "click", x: 1.5, y: 0.5 },
    { type: "paste", text: "x".repeat(16 * 1024 + 1) },
    { type: "paste", text: "bad\u0001char" },
    { type: "eval", text: "1+1" },
  ]) {
    assert.throws(() => normalizeTaskInputPayload(bad), undefined, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(isProtectedHostPageUrl("https://gemini.google.com/app/abc"), true);
  assert.equal(isProtectedHostPageUrl("https://accounts.google.com/"), true);
  assert.equal(isProtectedHostPageUrl("https://example.com/"), false);
});

// --- Controller with a mock page -------------------------------------------

function mockPage({ rect = { x: 10, y: 20, width: 800, height: 600 } } = {}) {
  const page = {
    __rect: rect,
    __nativeInControl: false,
    screenshots: [],
    keys: [],
    clicks: [],
    url: () => "https://gemini.google.com/app/cid-task-1",
    isClosed: () => false,
    context: () => ({ pages: () => [page] }),
    mouse: {
      move: async () => {},
      click: async (x, y, opts) => page.clicks.push({ x, y, opts }),
      down: async () => {},
      up: async () => {},
      wheel: async () => {},
    },
    keyboard: {
      press: async (k) => page.keys.push(k),
      down: async (k) => page.keys.push(k),
      up: async () => {},
      insertText: async (t) => page.keys.push(t),
      type: async (t) => page.keys.push(t),
    },
    screenshot: async (opts) => {
      page.screenshots.push(opts);
      return Buffer.from("jpeg-bytes");
    },
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes("__g2gSurface")) {
        return {
          __g2gSurface: true,
          rect: page.__rect,
          targetKind: page.__rect ? "vnc_canvas" : "none",
          nativeInControl: page.__nativeInControl,
          canNativeTakeControl: true,
          canOpenRemoteBrowser: false,
          pageCid: "cid-task-1",
          planStatusText: "Working",
          isUpstreamGenerating: true,
        };
      }
      if (src.includes("take-control-button")) {
        page.__nativeInControl = true;
        return true;
      }
      if (src.includes("relinquish-control-button")) {
        page.__nativeInControl = false;
        return true;
      }
      return true; // focus lock
    },
  };
  return page;
}

function mockRuntime(page) {
  return {
    slotId: "slot-task-test",
    page,
    findOpenPageForCid: () => page,
  };
}

function mockRes() {
  const res = {
    statusCode: 0,
    headers: {},
    chunks: [],
    writableEnded: false,
    destroyed: false,
    setHeader(k, v) { res.headers[k] = v; },
    flushHeaders() {},
    write(chunk) { res.chunks.push(String(chunk)); return true; },
    end() { res.writableEnded = true; },
    on() {},
  };
  return res;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("controller: cropped-only frames; no rect -> waiting, no screenshot", async () => {
  const page = mockPage();
  const runtime = mockRuntime(page);
  const controller = createTaskBrowserController({ frameIntervalMs: 50 });
  const res = mockRes();
  const observer = await controller.attachStream(runtime, { on() {} }, res, {
    userId: "u1", cid: "cid-task-1", readOnly: true, canTakeover: false,
  });
  await sleep(160);
  observer.close();
  assert.ok(page.screenshots.length >= 1, "frames captured");
  for (const shot of page.screenshots) {
    assert.deepEqual(shot.clip, { x: 10, y: 20, width: 800, height: 600 }, "clip-only screenshot");
  }
  assert.ok(res.chunks.join("").includes("event: frame"));
  await controller.dispose(runtime);

  const page2 = mockPage({ rect: null });
  const runtime2 = { ...mockRuntime(page2), slotId: "slot-task-test-2" };
  const controller2 = createTaskBrowserController({ frameIntervalMs: 50 });
  const res2 = mockRes();
  const observer2 = await controller2.attachStream(runtime2, { on() {} }, res2, {
    userId: "u1", cid: "cid-task-1", readOnly: true, canTakeover: false,
  });
  await sleep(160);
  observer2.close();
  assert.equal(page2.screenshots.length, 0, "never screenshot the host page");
  assert.ok(res2.chunks.join("").includes("waiting_remote_browser"));
  await controller2.dispose(runtime2);
});

test("controller: lease ownership, cross-user input/release rejected, idle release", async () => {
  const page = mockPage();
  const runtime = mockRuntime(page);
  const controller = createTaskBrowserController({ leaseTtlMs: 120, frameIntervalMs: 50 });

  const lease = await controller.takeover(runtime, { userId: "u1", cid: "cid-task-1" });
  assert.equal(lease.takeoverActive, true);
  assert.equal(lease.takeoverUserId, "u1");

  await assert.rejects(
    () => controller.takeover(runtime, { userId: "u2", cid: "cid-task-1" }),
    (err) => err.status === 409,
  );
  await assert.rejects(
    () => controller.forwardInput(runtime, {
      userId: "u2", cid: "cid-task-1", input: { type: "click", x: 0.5, y: 0.5 },
    }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => controller.release(runtime, { userId: "u2", cid: "cid-task-1" }),
    (err) => err.status === 403,
  );

  const ok = await controller.forwardInput(runtime, {
    userId: "u1", cid: "cid-task-1", input: { type: "click", x: 0.5, y: 0.5 },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(page.clicks.at(-1), { x: 410, y: 320, opts: { button: "left" } });

  await assert.rejects(
    () => controller.forwardInput(runtime, {
      userId: "u1", cid: "cid-task-1", input: { type: "keydown", key: "l", ctrlKey: true },
    }),
    (err) => err.status === 403,
  );

  // Idle TTL releases automatically.
  await sleep(260);
  assert.equal(controller.getState(runtime, "cid-task-1").takeoverActive, false);
  await controller.dispose(runtime);
});

test("db: task policy columns added idempotently with safe defaults", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE gemini_slots (id TEXT PRIMARY KEY, name TEXT)");
  db.prepare("INSERT INTO gemini_slots(id, name) VALUES (?, ?)").run("s1", "Slot 1");
  ensureTaskPolicyColumns(db);
  ensureTaskPolicyColumns(db);
  const row = db.prepare("SELECT task_mode_policy, task_takeover_policy FROM gemini_slots WHERE id = ?").get("s1");
  assert.equal(row.task_mode_policy, "auto");
  assert.equal(row.task_takeover_policy, "dedicated_only");
  db.close();
});

test("task send chain: X11 model-first -> Task toggle before paste; thinking never flips Task back to Chat", async () => {
  const { readFileSync } = await import("node:fs");
  const x11 = readFileSync(new URL("../src/x11-native-input.mjs", import.meta.url), "utf8");
  const chat = readFileSync(new URL("../src/slot-chat-actions.mjs", import.meta.url), "utf8");
  // In Task mode, step 1 (post-toggle) never touches model/image menus;
  // step 0 selects model BEFORE touching Task toggle.
  assert.match(x11, /if \(mode !== "task" && cleanModel\)/);
  assert.match(x11, /if \(mode !== "task" && imageAspectRatio\)/);
  assert.match(x11, /if \(mode !== "task" && imageFormat\)/);
  const taskBlockIdx = x11.indexOf('if (mode === "task" && expectTaskToggle)');
  const taskSelectIdx = x11.indexOf("_selectModel(page", taskBlockIdx);
  const taskToggleIdx = x11.indexOf("_ensureMode(page", taskBlockIdx);
  assert.ok(taskBlockIdx > 0 && taskSelectIdx > taskBlockIdx && taskToggleIdx > taskSelectIdx, "X11 Task must select model BEFORE touching Task toggle");
  // Final gate before Enter on new task conversations.
  assert.match(x11, /expectTaskToggle/);
  assert.match(x11, /task_toggle_not_active_before_enter/);
  assert.match(chat, /expectTaskToggle: mode === "task" && !initialCid/);
  // Thinking menu never opens in Task; X11 skips untrusted DOM model switch.
  assert.match(chat, /const cleanThinking = mode === "task" \? ""/);
  assert.match(chat, /skipModelSwitch: Boolean\(nativeX11Display\)/);
  // Task and Auto both preserve slow-channel foreground hold.
  assert.match(x11, /mode === "task" \|\|/);
  assert.match(x11, /lowModel === "auto"/);
});
