import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { chromium } from "playwright";

import {
  assessUpstreamFinished,
  configurePageComposer,
  createShareLink,
  isTrustedPublicShareUrl,
  readModelTurnSnapshotFromPage,
  resolveChatToolTiming,
} from "../src/slot-chat-actions.mjs";
import {
  x11EnsureChatModeOnPage,
  x11SelectModelOnPage,
  x11SubmitPromptOnPage,
} from "../src/x11-native-input.mjs";
import { ensureGeminiRemoteBrowserOpen } from "../src/slot-task-browser.mjs";
import { detectTaskToggleInPage, inspectComposerModeInPage, normalizeToggleLabel } from "../src/task-policy.mjs";
import { inspectActiveGenerationOnPage } from "../src/active-generation.mjs";
import { createWorkspaceRouter } from "../src/workspace-routes.mjs";
import { createSlotPool } from "../src/slot-pool.mjs";

let sharedBrowser = null;
test.before(async () => {
  sharedBrowser = await chromium.launch({ headless: true });
});
test.after(async () => {
  if (sharedBrowser) await sharedBrowser.close().catch(() => {});
});

function makeRuntime(page, extra = {}) {
  const rt = {
    slotId: "slot-test-1",
    page,
    isTempSession: () => false,
    ensureReady: async () => {},
    getAccountTier: () => "pro",
    effectiveTaskModeAvailable: () => true,
    ...extra,
  };
  rt.enqueue = async (fn) => fn(rt);
  return rt;
}

// ============================================================================
// PART A: assessUpstreamFinished task blocking & timing
// ============================================================================

test("assessUpstreamFinished blocks settlement while taskRunning or remoteBrowserOpen is true", () => {
  const base = {
    hasObservedOutput: true,
    hasActionBar: true,
    hasStopButton: false,
    activeSpinnerCount: 0,
    hasSubstantiveBody: true,
    hasSuggestionChips: false,
    sustainedMs: 5000,
    tickHasChanges: false,
  };
  // Normal chat settles
  assert.equal(assessUpstreamFinished(base).finished, true);
  // Task running blocks
  const r1 = assessUpstreamFinished({ ...base, taskRunning: true });
  assert.equal(r1.evidence, true);
  assert.equal(r1.finished, false);
  assert.equal(r1.reason, "blocking_state");
  // Remote browser open blocks even if taskRunning is false
  const r2 = assessUpstreamFinished({ ...base, remoteBrowserOpen: true });
  assert.equal(r2.evidence, true);
  assert.equal(r2.finished, false);
  assert.equal(r2.reason, "blocking_state");
  // Once neither is running, settles
  assert.equal(assessUpstreamFinished({ ...base, taskRunning: false, remoteBrowserOpen: false }).finished, true);

  // Task timing has stallTimeoutMs === 0 and no stall retry
  const t = resolveChatToolTiming({ mode: "task", model: "neon" });
  assert.equal(t.stallTimeoutMs, 0);
  assert.equal(t.allowStallRetry, false);
});

// ============================================================================
// PART A: mat-button-toggle unwrap, descendant active check, late hydration, ligature regex
// ============================================================================

test("ensureComposerMode unwraps mat-button-toggle to inner button, catches late hydration, matches ligature regex", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    // Inner <button> holds the click listener & aria-pressed; clicking outer <mat-button-toggle> is a no-op!
    // Also mounts lazily after 350ms to verify hydration polling.
    await page.setContent(`<!DOCTYPE html>
<html><body>
  <div id="mount"></div>
  <script>
    window.__hostClicks = 0;
    window.__btnClicks = 0;
    setTimeout(() => {
      const mount = document.getElementById("mount");
      mount.innerHTML = \`
        <mat-button-toggle-group>
          <mat-button-toggle id="chat-host" class="mat-button-toggle-checked">
            <button id="chat-btn" aria-pressed="true"><mat-icon>forum</mat-icon><span>Chat</span></button>
          </mat-button-toggle>
          <mat-button-toggle id="task-host">
            <button id="task-btn" aria-pressed="false"><mat-icon>task_alt</mat-icon><span>Task</span></button>
          </mat-button-toggle>
        </mat-button-toggle-group>
      \`;
      document.getElementById("task-host").addEventListener("click", (e) => {
        if (e.target === e.currentTarget) window.__hostClicks += 1;
      });
      document.getElementById("task-btn").addEventListener("click", () => {
        window.__btnClicks += 1;
        document.getElementById("task-btn").setAttribute("aria-pressed", "true");
        document.getElementById("chat-btn").setAttribute("aria-pressed", "false");
        document.getElementById("chat-host").classList.remove("mat-button-toggle-checked");
      });
    }, 350);
  </script>
</body></html>`);

    await configurePageComposer(page, {
      cid: "",
      mode: "task",
      model: "",
      skipModelSwitch: true,
    });

    const stats = await page.evaluate(() => ({
      hostClicks: window.__hostClicks,
      btnClicks: window.__btnClicks,
      pressed: document.getElementById("task-btn").getAttribute("aria-pressed"),
    }));
    assert.equal(stats.btnClicks, 1, "inner button should receive the click");
    assert.equal(stats.hostClicks, 0, "outer mat-button-toggle host should not be clicked directly");
    assert.equal(stats.pressed, "true");

    // Verify x11EnsureChatModeOnPage detects already-active inner button without needing X11 display
    const x11Res = await x11EnsureChatModeOnPage(page, { display: "", mode: "task", waitMs: 500 });
    assert.equal(x11Res.ok, true);
    assert.equal(x11Res.active, true);

    // Verify ligature fallback regex matches without space ("task_altTask", "task_altTask Beta", "task_alt任务模式")
    const re = /^\s*(?:[a-z_]+\s*)*(Task|Tasks|Task mode|Agent|Agent mode|任务|任务模式|智能体|智能体模式)(?:\s*(?:New|Beta|Preview))?\s*$/i;
    for (const s of ["task_altTask", "task_altTask Beta", "task_alt Task New", "smart_toyAgent mode", "task_alt任务模式", "任务"]) {
      assert.match(s, re, `Fallback regex must match ${JSON.stringify(s)}`);
    }
  } finally {
    await context.close();
  }
});

// ============================================================================
// PART A: Chinese remy-plan-pill, Cancel task stop button, taskActionBarReady guard
// ============================================================================

test("readModelTurnSnapshotFromPage & inspectActiveGenerationOnPage recognize Chinese plan pills, Cancel task, and guard taskActionBarReady", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`<!DOCTYPE html>
<html><body>
  <header>
    <remy-plan-pill><button>正在开始</button></remy-plan-pill>
  </header>
  <main>
    <model-response>
      <div class="markdown"><p>Step 1 intermediate output</p></div>
      <message-actions><button aria-label="Copy">Copy</button></message-actions>
    </model-response>
  </main>
  <input-area-v2>
    <button aria-label="Cancel task" class="stop-task-button">Cancel</button>
  </input-area-v2>
</body></html>`);

    const snap1 = await readModelTurnSnapshotFromPage(page, {
      targetMode: "latest",
      beforeModelCount: 0,
      isTaskMode: true,
      elapsedMs: 5000,
    });
    assert.equal(snap1.hasStopButton, true, "Cancel task / stop-task-button recognized");
    assert.equal(snap1.taskProgressBadge, "正在开始", "Chinese getting started badge extracted");
    assert.equal(snap1.isGenerating, true);

    const activeInfo = await inspectActiveGenerationOnPage(page);
    assert.equal(activeInfo.isUpstreamGenerating, true);
    assert.equal(activeInfo.planStatusText, "正在开始");

    // Step 2: remove stop button, switch badge to "1/5 步" — intermediate body + action bar must STILL keep isGenerating true!
    await page.evaluate(() => {
      document.querySelector(".stop-task-button")?.remove();
      document.querySelector("remy-plan-pill button").textContent = "1/5 步";
    });
    const snap2 = await readModelTurnSnapshotFromPage(page, {
      targetMode: "latest",
      beforeModelCount: 0,
      isTaskMode: true,
      elapsedMs: 30_000,
    });
    assert.equal(snap2.hasStopButton, false);
    assert.equal(snap2.taskProgressBadge, "1/5 步");
    assert.equal(snap2.isGenerating, true, "in-progress Chinese step badge must keep isGenerating true");

    // Step 3: badge hits "已完成" -> task settles!
    await page.evaluate(() => {
      document.querySelector("remy-plan-pill button").textContent = "已完成";
    });
    const snap3 = await readModelTurnSnapshotFromPage(page, {
      targetMode: "latest",
      beforeModelCount: 0,
      isTaskMode: true,
      elapsedMs: 35_000,
    });
    assert.equal(snap3.taskProgressBadge, "已完成");
    assert.equal(snap3.isGenerating, false, "completed Chinese badge should allow settlement");
  } finally {
    await context.close();
  }
});

// ============================================================================
// PART A: workspace-routes tier-presumed taskAccess, /task/release watch, /watch, confirm-action streamJobs
// ============================================================================

test("workspace-routes: tier-presumed taskAccess, task/release watchRequestId, /conversations/:cid/watch, resumable confirm-action", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  await page.setContent(`<!DOCTYPE html>
<html><body>
  <header><remy-plan-pill><button>2 / 5 steps</button></remy-plan-pill></header>
  <input-area-v2><button aria-label="取消任务" class="stop-task-button">取消</button></input-area-v2>
  <main><user-query>run task</user-query><model-response><div class="markdown">working</div></model-response></main>
</body></html>`);

  let taskModeNegative = false;
  let slotTier = "pro";
  let taskModePolicy = "auto";
  const runtime = {
    slotId: "slot-pro-1",
    page,
    get taskModePolicy() {
      return taskModePolicy;
    },
    lastHealth: { online: true, googleSignedIn: true, taskModeAvailable: false },
    cachedGoogleProfile: {
      taskModeAvailable: false,
      get taskModeNegative() {
        return taskModeNegative;
      },
    },
    getAccountTier: () => slotTier,
    effectiveTaskModeAvailable: () => {
      if (taskModePolicy === "disabled") return false;
      if (taskModePolicy === "enabled") return true;
      return !taskModeNegative && (slotTier === "pro" || slotTier === "ultra");
    },
    findOpenPageForCid: () => page,
    getPageForCid: () => page,
    registerAbort: () => {},
    clearAbort: () => {},
    isTempSession: () => false,
  };
  const slotPool = {
    getSlotTier: () => slotTier,
    isSharedSlot: () => false,
    getSlotRuntime: () => runtime,
    localTextCache: {
      enabled: true,
      getConversationForUser: (_slotId, cid) =>
        cid === "cid-task-live" ? { cid, mode: "task", taskMeta: { hasComputerUse: true } } : null,
      invalidateConversationText: () => {},
    },
    getSlotStatus: async () => ({
      online: true,
      googleSignedIn: true,
      accountTier: slotTier,
      taskModeAvailable: false, // stale false!
    }),
    getSlotModels: async () => ({
      accountTier: slotTier,
      models: [{ id: "auto" }, { id: "helium" }, { id: "neon" }],
      taskModeAvailable: false, // stale false!
    }),
    resolveUserSlotId: () => "slot-pro-1",
    getSlotIdForUser: () => "slot-pro-1",
    canUserAccessConversation: () => true,
    registerRequestOwner: () => {},
    clearRequestOwner: () => {},
    registerConversationOwner: () => {},
    strictCidIsolation: false,
  };
  const confirmCalls = [];
  const chatActionsMod = {
    confirmTurnAction: async (_rt, opts, emit) => {
      confirmCalls.push(opts);
      emit("status", { stage: "executing_action", message: "Allowed" });
      emit("done", { stopped: false, turn: { turnIndex: 1, role: "model", markdown: "continued" } });
    },
  };
  const taskBrowserController = {
    release: async () => ({ released: true, takeoverActive: false }),
    attachStream: async () => {},
    takeover: async () => ({ takeoverActive: true }),
    forwardInput: async () => ({ ok: true }),
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: "u1", username: "alice", role: "user", slotId: "slot-pro-1" };
    next();
  });
  app.use(
    createWorkspaceRouter({
      requireAuth: (_req, _res, next) => next(),
      slotPool,
      chatActionsMod,
      taskBrowserController,
      sseHeartbeatIntervalMs: 5000,
    }),
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const reqJson = async (method, urlPath, body = null) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };

  try {
    // 1. Pro slot with stale taskModeAvailable:false -> tier-presumed true on /status & /models
    const stRes = await reqJson("GET", "/api/gemini/status");
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.taskModeAvailable, true, "Pro tier-presumed should repair stale false on /status");

    const modRes = await reqJson("GET", "/api/gemini/models");
    assert.equal(modRes.status, 200);
    assert.equal(modRes.json.taskModeAvailable, true, "Pro tier-presumed should repair stale false on /models");

    // 2. Explicit negative flag -> taskModeAvailable becomes false
    taskModeNegative = true;
    const negRes = await reqJson("GET", "/api/gemini/status");
    assert.equal(negRes.json.taskModeAvailable, false, "explicit negative disables tier presumption");
    taskModeNegative = false;

    // 2b. Under policy=auto with no detected toggle, non-task conv is gated 403 on /task/release,
    // while a known task conversation (cid-task-live) is allowed even before /app toggle scrape.
    const gatedRes = await reqJson("POST", "/api/gemini/task/release", { cid: "cid-plain-chat", reason: "user" });
    assert.equal(gatedRes.status, 403, "non-task conversation is gated 403 without detected toggle or enabled policy");

    // 2c. Explicit admin policy "enabled" forces taskModeAvailable:true on /status & /models even on free tier + stale negative,
    // and grants /task/release on that slot before upstream toggle scrape.
    slotTier = "free";
    taskModeNegative = true;
    taskModePolicy = "enabled";
    const enStatus = await reqJson("GET", "/api/gemini/status");
    assert.equal(enStatus.status, 200);
    assert.equal(enStatus.json.taskModePolicy, "enabled");
    assert.equal(enStatus.json.taskModeAvailable, true, "policy=enabled forces taskModeAvailable:true on /status");
    assert.equal(enStatus.json.taskModeNegative, false, "policy=enabled clears taskModeNegative on /status");
    const enModels = await reqJson("GET", "/api/gemini/models");
    assert.equal(enModels.status, 200);
    assert.equal(enModels.json.taskModePolicy, "enabled");
    assert.equal(enModels.json.taskModeAvailable, true, "policy=enabled forces taskModeAvailable:true on /models");
    assert.equal(enModels.json.taskModeNegative, false, "policy=enabled clears taskModeNegative on /models");
    const enRelease = await reqJson("POST", "/api/gemini/task/release", { cid: "cid-plain-chat", reason: "user" });
    assert.equal(enRelease.status, 200, "policy=enabled unlocks task context even before toggle scrape");
    slotTier = "pro";
    taskModePolicy = "auto";
    taskModeNegative = false;

    // 3. POST /task/release starts watch job and returns watchRequestId when generating / plan running
    const relRes = await reqJson("POST", "/api/gemini/task/release", { cid: "cid-task-live", reason: "user" });
    assert.equal(relRes.status, 200);
    assert.ok(relRes.json.watchRequestId, `Expected watchRequestId, got ${JSON.stringify(relRes.json)}`);
    assert.equal(relRes.json.watch.isUpstreamGenerating, true);

    // 4. POST /conversations/:cid/watch returns watchRequestId (reusing active watch job)
    const watchRes = await reqJson("POST", "/api/gemini/conversations/cid-task-live/watch", {});
    assert.equal(watchRes.status, 200);
    assert.equal(watchRes.json.watchRequestId, relRes.json.watchRequestId);
    assert.equal(watchRes.json.isUpstreamGenerating, true);

    // 5. POST /confirm-action runs via resumable streamJobs and emits SSE + status endpoint sees it
    const confRes = await reqJson("POST", "/api/gemini/conversations/cid-task-live/turns/1/confirm-action", {
      requestId: "confirm_req_test_1",
      decision: "allow",
    });
    assert.equal(confRes.status, 200);
    assert.match(confRes.text, /event: done/);
    assert.equal(confirmCalls.length, 1);
    const jobStatus = await reqJson("GET", "/api/gemini/chat/stream/confirm_req_test_1/status");
    assert.equal(jobStatus.status, 200);
    assert.equal(jobStatus.json.done, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await context.close();
  }
});

// ============================================================================
// PART B: Public share link hardening (shadow DOM, ligatures, overflow, copy-link, re-render, stage errors)
// ============================================================================

test("Part B share: shadow DOM trigger + shadow dialog + ligature-prefixed buttons", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`<!DOCTYPE html>
<html><body>
  <div id="top-host"></div>
  <div id="dlg-host"></div>
  <script>
    const topShadow = document.getElementById("top-host").attachShadow({ mode: "open" });
    topShadow.innerHTML = '<button id="sh"><mat-icon>share</mat-icon><span>Share</span></button>';
    topShadow.getElementById("sh").addEventListener("click", () => {
      const dlgShadow = document.getElementById("dlg-host").attachShadow({ mode: "open" });
      dlgShadow.innerHTML = \`
        <share-dialog role="dialog">
          <button id="mk">add_linkCreate public link</button>
          <div id="out"></div>
        </share-dialog>
      \`;
      dlgShadow.getElementById("mk").addEventListener("click", () => {
        setTimeout(() => {
          dlgShadow.getElementById("out").innerHTML =
            '<a href="https://gemini.google.com/share/shadow_lig_01">Open link</a>';
        }, 60);
      });
    });
  </script>
</body></html>`);

    const res = await createShareLink(makeRuntime(page), {
      userId: "u1",
      cid: "cid-shadow",
      mode: "upstream_public",
    });
    assert.equal(res.ok, true);
    assert.equal(res.url, "https://gemini.google.com/share/shadow_lig_01");
    assert.equal(isTrustedPublicShareUrl("https://gemini.google.com/share/shadow_lig_01"), true);
    assert.equal(isTrustedPublicShareUrl("https://g.co/gemini/share/abc_123"), true);
    assert.equal(isTrustedPublicShareUrl("https://evil.example/share/abc"), false);
  } finally {
    await context.close();
  }
});

test("Part B share: overflow menu (更多) -> 分享 -> re-rendering dialog requiring repeated create click", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    await page.setContent(`<!DOCTYPE html>
<html><body>
  <header>
    <button id="more" aria-label="更多选项">more_vert</button>
  </header>
  <div id="menu-root"></div>
  <div id="dlg-root"></div>
  <script>
    let createAttempts = 0;
    document.getElementById("more").addEventListener("click", () => {
      setTimeout(() => {
        document.getElementById("menu-root").innerHTML =
          '<div role="menu"><button role="menuitem" id="m-share">ios_share分享</button></div>';
        document.getElementById("m-share").addEventListener("click", () => {
          document.getElementById("menu-root").innerHTML = "";
          const renderDlg = () => {
            document.getElementById("dlg-root").innerHTML =
              '<mat-dialog-container role="dialog"><button id="cbtn">生成链接</button></mat-dialog-container>';
            document.getElementById("cbtn").addEventListener("click", () => {
              createAttempts += 1;
              if (createAttempts === 1) {
                // Simulate Angular dialog re-rendering before link is created
                renderDlg();
                return;
              }
              document.getElementById("dlg-root").innerHTML =
                '<mat-dialog-container role="dialog"><p>您的链接：https://g.co/gemini/share/zh_retry_2</p></mat-dialog-container>';
            });
          };
          renderDlg();
        });
      }, 120);
    });
  </script>
</body></html>`);

    const res = await createShareLink(makeRuntime(page), {
      userId: "u1",
      cid: "cid-zh-overflow",
      mode: "upstream_public",
    });
    assert.equal(res.ok, true);
    assert.equal(res.url, "https://g.co/gemini/share/zh_retry_2");
  } finally {
    await context.close();
  }
});

test("Part B share: direct-link dialog & copy-link button clipboard-spy flow", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    // Variant 1: dialog directly shows data-clipboard-text on Copy link button (no Create button)
    await page.setContent(`<!DOCTYPE html>
<html><body>
  <button id="sh">shareShare</button>
  <div id="dlg-root"></div>
  <script>
    if (!navigator.clipboard) {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async () => {} },
        configurable: true,
      });
    }
    document.getElementById("sh").addEventListener("click", () => {
      document.getElementById("dlg-root").innerHTML = \`
        <div role="dialog">
          <button id="copy-btn">content_copyCopy public link</button>
        </div>
      \`;
      document.getElementById("copy-btn").addEventListener("click", () => {
        navigator.clipboard.writeText("https://g.co/gemini/share/clip_only_77").catch(() => {});
      });
    });
  </script>
</body></html>`);

    const res = await createShareLink(makeRuntime(page), {
      userId: "u1",
      cid: "cid-clip",
      mode: "upstream_public",
    });
    assert.equal(res.ok, true);
    assert.equal(res.url, "https://g.co/gemini/share/clip_only_77");
  } finally {
    await context.close();
  }
});

test("Part B share: clear per-stage errors for missing trigger vs unopened dialog vs missing URL", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    // 1. No share trigger on page -> stage trigger 404
    await page.setContent(`<!DOCTYPE html><html><body><main><p>Empty</p></main></body></html>`);
    await assert.rejects(
      () =>
        createShareLink(makeRuntime(page), {
          userId: "u1",
          cid: "cid-err-1",
          mode: "upstream_public",
          triggerTimeoutMs: 450,
        }),
      (err) => err.status === 404 && /Share button/i.test(err.message),
    );

    // 2. Trigger exists but never opens dialog -> stage dialog 502
    await page.setContent(`<!DOCTYPE html><html><body><button aria-label="Share">Share</button></body></html>`);
    await assert.rejects(
      () =>
        createShareLink(makeRuntime(page), {
          userId: "u1",
          cid: "cid-err-2",
          mode: "upstream_public",
          triggerTimeoutMs: 500,
          dialogTimeoutMs: 550,
        }),
      (err) => err.status === 502 && /dialog did not open/i.test(err.message),
    );

    // 3. Dialog opens and Create is clicked, but URL never appears -> stage url 502
    await page.setContent(`<!DOCTYPE html><html><body>
      <button id="sh" aria-label="Share">Share</button>
      <div id="root"></div>
      <script>
        document.getElementById("sh").addEventListener("click", () => {
          document.getElementById("root").innerHTML = '<div role="dialog"><button>Create public link</button></div>';
        });
      </script>
    </body></html>`);
    await assert.rejects(
      () =>
        createShareLink(makeRuntime(page), {
          userId: "u1",
          cid: "cid-err-3",
          mode: "upstream_public",
          triggerTimeoutMs: 500,
          dialogTimeoutMs: 500,
          generateTimeoutMs: 1000,
        }),
      (err) => err.status === 502 && /no share URL appeared/i.test(err.message),
    );
  } finally {
    await context.close();
  }
});

test("Task toggle: model-first un-greys Task; disabled/chat-only/defer report real reason", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    // Task greyed out while Auto selected; picking Neon enables it.
    await page.setContent(`<!DOCTYPE html><html><body>
      <button data-test-id="bard-mode-menu-button">Auto</button>
      <div data-test-id="gem-mode-menu" hidden>
        <gem-menu-item data-mode-id="neon" role="menuitem">Neon</gem-menu-item>
      </div>
      <button id="chat" aria-pressed="true">Chat</button>
      <button id="task" aria-pressed="false" disabled>Task</button>
      <script>
        const menu=document.querySelector('[data-test-id="gem-mode-menu"]');
        document.querySelector('[data-test-id="bard-mode-menu-button"]').addEventListener('click',()=>{menu.hidden=false;});
        document.querySelector('[data-mode-id="neon"]').addEventListener('click',()=>{
          document.querySelector('[data-test-id="bard-mode-menu-button"]').textContent='Neon';
          document.getElementById('task').disabled=false; menu.hidden=true;
        });
        document.getElementById('task').addEventListener('click',()=>{
          document.getElementById('task').setAttribute('aria-pressed','true');
          document.getElementById('chat').setAttribute('aria-pressed','false');
        });
      </script></body></html>`);
    const evidence = [];
    const res = await configurePageComposer(page, {
      cid: "", mode: "task", model: "neon", accountTier: "pro",
      onTaskEvidence: (ev) => evidence.push(ev),
    });
    assert.equal(res.taskToggle.active, true, "model-first must un-grey and activate Task");
    assert.deepEqual(evidence, [{ available: true }]);

    // Disabled stays disabled -> reason-specific error, not account blame.
    await page.setContent(`<!DOCTYPE html><html><body>
      <button aria-pressed="true">Chat</button>
      <button aria-pressed="false" disabled>Task</button></body></html>`);
    await assert.rejects(
      () => configurePageComposer(page, { cid: "", mode: "task", model: "", skipModelSwitch: true, taskToggleWaitMs: 250 }),
      (err) => err.code === "TASK_TOGGLE_UNVERIFIED" && err.reason === "task_toggle_disabled" && /greyed out/.test(err.message),
    );

    // Chat-only pill -> conclusive negative evidence.
    await page.setContent(`<!DOCTYPE html><html><body><button aria-pressed="true">Chat</button></body></html>`);
    const neg = [];
    await assert.rejects(
      () => configurePageComposer(page, { cid: "", mode: "task", model: "", skipModelSwitch: true, taskToggleWaitMs: 250, onTaskEvidence: (ev) => neg.push(ev) }),
      (err) => err.code === "TASK_TOGGLE_UNVERIFIED" && err.reason === "task_toggle_chat_only",
    );
    assert.deepEqual(neg, [{ available: false, conclusive: true }]);

    // X11 deferral: missed DOM search must not throw; X11 gate decides.
    const deferred = await configurePageComposer(page, {
      cid: "", mode: "task", model: "", skipModelSwitch: true, deferTaskToggleToX11: true,
    });
    assert.equal(deferred.taskToggle.found, false);
  } finally {
    await context.close();
  }
});

test("Task toggle detector: preserves .button-with-icon labels, strips robot_2 ligatures, pierces shadowRoot past 500 sidenav buttons", async () => {
  assert.equal(normalizeToggleLabel("robot_2Task"), "task");
  assert.equal(normalizeToggleLabel("robot_2 Task"), "task");
  assert.equal(normalizeToggleLabel("task_altTask Beta"), "task");
  assert.equal(normalizeToggleLabel("chat_bubbleChat"), "chat");

  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    // 500 <bard-sidenav> buttons BEFORE shadow host + Material .button-with-icon wrapper + robot_2 ligature + MDC active state
    await page.setContent(`<!DOCTYPE html><html><body>
      <bard-sidenav id="nav"></bard-sidenav>
      <main>
        <div id="shadow-host"></div>
      </main>
      <script>
        const nav = document.getElementById("nav");
        const frag = document.createDocumentFragment();
        for (let i = 0; i < 500; i += 1) {
          const b = document.createElement("button");
          b.textContent = "History item " + i;
          frag.appendChild(b);
        }
        nav.appendChild(frag);
        const shadow = document.getElementById("shadow-host").attachShadow({ mode: "open" });
        shadow.innerHTML = \`
          <div class="mdc-segmented-button">
            <button id="chat-btn" class="mdc-segmented-button__segment mdc-segmented-button__segment--selected">
              <span class="button-with-icon"><google-symbol>chat_bubble</google-symbol><span>Chat</span></span>
            </button>
            <button id="task-btn" class="mdc-segmented-button__segment">
              <span class="mat-mdc-button-with-icon"><span class="tab-icon-label">robot_2Task</span></span>
            </button>
          </div>
        \`;
        shadow.getElementById("task-btn").addEventListener("click", () => {
          shadow.getElementById("chat-btn").classList.remove("mdc-segmented-button__segment--selected");
          shadow.getElementById("task-btn").classList.add("mdc-segmented-button__segment--selected");
        });
      </script>
    </body></html>`);

    const detected = await page.evaluate(detectTaskToggleInPage);
    assert.equal(detected.hasChat, true, "must detect Chat inside .button-with-icon past 500 sidenav buttons");
    assert.equal(detected.hasTask, true, "must detect Task inside .mat-mdc-button-with-icon with robot_2 ligature");
    assert.equal(detected.available, true);

    const res = await configurePageComposer(page, {
      cid: "",
      mode: "task",
      model: "",
      skipModelSwitch: true,
    });
    assert.equal(res.taskToggle.active, true, "must click and verify MDC selected state inside shadowRoot");

    const x11Res = await x11EnsureChatModeOnPage(page, { display: "", mode: "task", waitMs: 300 });
    assert.equal(x11Res.ok, true);
    assert.equal(x11Res.active, true);
  } finally {
    await context.close();
  }
});

test("X11 Task submission: selects model FIRST before Task toggle, aborts cleanly without pasting on miss", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!DOCTYPE html><html><body>
      <main>
        <input-area-v2>
          <rich-textarea><div contenteditable="true" role="textbox" id="ed"></div></rich-textarea>
          <button data-test-id="bard-mode-menu-button">Neon</button>
        </input-area-v2>
      </main>
    </body></html>`);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  try {
    await page.goto(`http://127.0.0.1:${port}/app`, { waitUntil: "domcontentloaded" });

    // Passive detectTaskToggleInPage on hydrated /app without any toggle (e.g. Auto / pre-hydration)
    // MUST return conclusive: false so it never poisons taskModeNegative = true!
    const zeroEv = await page.evaluate(detectTaskToggleInPage);
    assert.equal(zeroEv.isHydratedZeroState, true);
    assert.equal(zeroEv.available, false);
    assert.equal(zeroEv.conclusive, false, "passive zero-state absence must stay inconclusive");
    assert.equal(zeroEv.reason, "zero_state_no_mode_toggle");
    assert.ok(Array.isArray(zeroEv.composerControls) && zeroEv.composerControls.length > 0);

    const callOrder = [];
    const pasted = [];
    const evidenceLog = [];
    await assert.rejects(
      () =>
        x11SubmitPromptOnPage(page, {
          display: ":99",
          promptText: "DO NOT PASTE THIS",
          mode: "task",
          model: "neon",
          expectTaskToggle: true,
          onTaskEvidence: (ev) => evidenceLog.push(ev),
          _xdo: async (_disp, args) => { callOrder.push(`xdo:${args.join(" ")}`); },
          _selectModel: async (_p, opts) => {
            callOrder.push(`selectModel:${opts.model}`);
            return { ok: true, changed: true, cursor: opts.cursor };
          },
          _ensureMode: async (_p, opts) => {
            callOrder.push(`ensureMode:${opts.mode}`);
            const st = await page.evaluate(inspectComposerModeInPage, { targetMode: "task", wantPoint: true });
            return { ok: false, found: false, active: false, cursor: opts.cursor, state: st };
          },
          _writeClipboard: async (_disp, txt) => { pasted.push(txt); },
        }),
      (err) =>
        err.code === "TASK_TOGGLE_UNVERIFIED" &&
        err.reason === "zero_state_no_mode_toggle" &&
        err.showRetry === true,
    );
    assert.equal(pasted.length, 0, "must NEVER paste prompt when Task toggle fails before paste");
    const editorText = await page.evaluate(() => document.getElementById("ed").textContent || "");
    assert.equal(editorText, "", "composer editor must remain completely empty");
    const selIdx = callOrder.indexOf("selectModel:neon");
    const modeIdx = callOrder.indexOf("ensureMode:task");
    assert.ok(selIdx >= 0 && modeIdx > selIdx, `selectModel must run before ensureMode, got ${JSON.stringify(callOrder)}`);
    assert.equal(evidenceLog.length, 0, "zero-state miss must NOT emit conclusive negative evidence");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    await context.close();
  }
});

test("Task toggle detector: handles <gem-icon>, .google-symbols, <nav>, disabled:opacity-50, Traditional Chinese, radio labels, and mat-chip-option", async () => {
  // Verify single-word Material Symbol ligatures + localized badges without breaking plain "Chat" or "Schedule task"
  assert.equal(normalizeToggleLabel("Chat"), "chat");
  assert.equal(normalizeToggleLabel("Chat mode"), "chat mode");
  assert.equal(normalizeToggleLabel("forumChat"), "chat");
  assert.equal(normalizeToggleLabel("chatChat"), "chat");
  assert.equal(normalizeToggleLabel("checklistTask"), "task");
  assert.equal(normalizeToggleLabel("assignmentTasks"), "tasks");
  assert.equal(normalizeToggleLabel("boltTask"), "task");
  assert.equal(normalizeToggleLabel("Task 測試版"), "task");
  assert.equal(normalizeToggleLabel("任務 新"), "任務");
  assert.equal(normalizeToggleLabel("Schedule task"), "schedule task");

  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    // 1. Live gemini.google.com pattern: <nav> wrapper + <gem-icon> + <span class="google-symbols"> + Tailwind disabled:opacity-50
    await page.setContent(`<!DOCTYPE html><html><body>
      <main>
        <input-area-v2>
          <nav aria-label="Mode switcher">
            <button id="chat-btn" class="disabled:opacity-50 is-active" aria-pressed="true">
              <span class="google-symbols">forum</span><span>Chat</span>
            </button>
            <button id="task-btn" class="disabled:opacity-50" aria-pressed="false">
              <gem-icon><span class="google-symbols">checklist</span></gem-icon><span>Task</span><span class="badge">Labs</span>
            </button>
          </nav>
        </input-area-v2>
      </main>
    </body></html>`);

    const det1 = await page.evaluate(detectTaskToggleInPage);
    assert.equal(det1.hasChat, true, "must detect Chat with .google-symbols inside <nav> and disabled:opacity-50");
    assert.equal(det1.hasTask, true, "must detect Task with <gem-icon> inside <nav> and disabled:opacity-50");
    assert.equal(det1.hasDisabledTask, false, "disabled:opacity-50 utility class must NOT count as disabled");
    assert.equal(det1.available, true);
    assert.equal(det1.conclusive, true);

    // 2. Traditional Chinese + visible <label> wrapping opacity-0 <input type="radio">
    await page.setContent(`<!DOCTYPE html><html><body>
      <main>
        <nav>
          <label id="chat-lbl"><input type="radio" name="m" value="chat" checked style="opacity:0"><span>對話</span></label>
          <label id="task-lbl"><input type="radio" name="m" value="task" style="opacity:0"><span>任務</span><span>測試版</span></label>
        </nav>
      </main>
    </body></html>`);

    const det2 = await page.evaluate(inspectComposerModeInPage, { targetMode: "task", click: true });
    assert.equal(det2.hasChat, true, "must detect Traditional Chinese 對話");
    assert.equal(det2.hasTask, true, "must detect Traditional Chinese 任務");
    assert.equal(det2.found, true);
    assert.equal(det2.clicked, true);
    const det2After = await page.evaluate(inspectComposerModeInPage, { targetMode: "task" });
    assert.equal(det2After.active, true, "clicking radio <label> must activate Task");

    // 3. Descriptive aria-label + mat-chip-option
    await page.setContent(`<!DOCTYPE html><html><body>
      <main>
        <mat-chip-option id="chip-chat" class="mdc-evolution-chip mdc-evolution-chip--selected" aria-label="Switch to Chat mode">
          <button><span>對話模式</span></button>
        </mat-chip-option>
        <mat-chip-option id="chip-task" class="mdc-evolution-chip" aria-label="Switch to Task mode" data-test-id="remy-mode-chip">
          <button><span>Tasks</span></button>
        </mat-chip-option>
      </main>
    </body></html>`);
    const det3 = await page.evaluate(detectTaskToggleInPage);
    assert.equal(det3.hasChat, true);
    assert.equal(det3.hasTask, true);
    assert.equal(det3.available, true);
  } finally {
    await context.close();
  }
});

test("SlotPoolManager: taskModePolicy=enabled forces effectiveTaskModeAvailable, reloadSlots syncs policy + clears stale negative, getSlotTier falls back to verified DB only", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE gemini_slots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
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
      profile_dir TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "g2g-task-hidden-"));
  const profileDir = path.join(tmpRoot, "p1");
  const cacheBaseDir = path.join(tmpRoot, "cache");
  db.prepare(
    "INSERT INTO gemini_slots(id, name, enabled, task_mode_policy, task_takeover_policy, account_tier, account_tier_source, profile_dir, created_at, updated_at) VALUES (?, ?, 1, 'auto', 'dedicated_only', 'pro', 'usage', ?, '2026-01-01', '2026-01-01')"
  ).run("slot-1", "Slot 1", profileDir);
  db.prepare(
    "INSERT INTO gemini_slots(id, name, enabled, task_mode_policy, task_takeover_policy, account_tier, account_tier_source, profile_dir, created_at, updated_at) VALUES (?, ?, 1, 'auto', 'dedicated_only', 'pro', '', ?, '2026-01-01', '2026-01-01')"
  ).run("slot-unverified", "Slot Unverified", profileDir);

  const pool = createSlotPool({ db, cacheBaseDir });
  try {
    // Cold runtime tier lookup falls back to verified SQLite account_tier (source='usage')
    assert.equal(pool.getSlotTier("slot-1"), "pro", "cold slot must fall back to verified DB account_tier");
    // Unverified legacy row (source='') self-heals to ''
    assert.equal(pool.getSlotTier("slot-unverified"), "", "unverified DB tier must not be trusted");

    const rt = pool.getSlotRuntime("slot-1");
    rt.lastHealth.googleSignedIn = true;
    // Passive inconclusive zero-state evidence must NOT poison taskModeNegative
    rt._applyTaskEvidence({
      available: false,
      conclusive: false,
      isHydratedZeroState: true,
      reason: "zero_state_no_mode_toggle",
    });
    assert.equal(Boolean(rt.cachedGoogleProfile.taskModeNegative), false);
    assert.equal(rt.effectiveTaskModeAvailable(true), true, "Pro slot stays available on passive zero-state miss");

    // Simulate stale negative (e.g. from chat-only observation) on a free slot
    rt.setUsageTier("free", { raw: "Usage limits (no paid plan badge)" });
    rt._applyTaskEvidence({ available: false, conclusive: true, hasChat: true, hasTask: false });
    assert.equal(rt.cachedGoogleProfile.taskModeNegative, true);
    assert.equal(rt.effectiveTaskModeAvailable(true), false);

    // Admin updates DB to task_mode_policy = 'enabled' and calls reloadSlots()
    db.prepare("UPDATE gemini_slots SET task_mode_policy = 'enabled' WHERE id = ?").run("slot-1");
    await pool.reloadSlots();

    assert.equal(rt.taskModePolicy, "enabled", "reloadSlots must sync rt.taskModePolicy");
    assert.equal(rt.cachedGoogleProfile.taskModeNegative, false, "reloadSlots must clear stale taskModeNegative on policy change");
    assert.equal(rt.effectiveTaskModeAvailable(true), true, "policy=enabled forces effectiveTaskModeAvailable(true) even on free tier");
    assert.equal(rt.lastHealth.taskModeAvailable, true, "reloadSlots recomputes lastHealth.taskModeAvailable");
    assert.equal(rt.lastHealth.taskModeNegative, false, "reloadSlots recomputes lastHealth.taskModeNegative");
    assert.equal(rt.effectiveTaskModeAvailable(false), false, "signed-out slot still returns false");

    // Admin disables Task
    db.prepare("UPDATE gemini_slots SET task_mode_policy = 'disabled' WHERE id = ?").run("slot-1");
    await pool.reloadSlots();
    assert.equal(rt.taskModePolicy, "disabled");
    assert.equal(rt.effectiveTaskModeAvailable(true), false, "policy=disabled always returns false");
    assert.equal(rt.lastHealth.taskModeAvailable, false);
  } finally {
    await pool.shutdownAll();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// BUG 2 REGRESSION SUITE: Native Task Detection, 4-Stage Waterfall, Plan Pills, Chinese Browser
// ============================================================================

test("Bug 2 Task detector: M3 check/work ligatures, shadow-DOM md-outlined-segmented-button, top-of-bard-sidenav /agent link (ignoring history 'Task'), and '+' Task mode menu", async () => {
  assert.equal(normalizeToggleLabel("check Chat"), "chat");
  assert.equal(normalizeToggleLabel("done Chat"), "chat");
  assert.equal(normalizeToggleLabel("work Task"), "task");
  assert.equal(normalizeToggleLabel("terminalTask"), "task");

  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    // (a) M3 segmented buttons with check & work ligatures inside .mdc-segmented-button__graphic & .material-symbols-sharp
    await page.setContent(`<!DOCTYPE html><html><body>
      <main>
        <input-area-v2>
          <div class="mdc-segmented-button">
            <button id="m3-chat" class="mdc-segmented-button__segment mdc-segmented-button__segment--selected" aria-pressed="true">
              <span class="mdc-segmented-button__graphic">check</span>
              <span>Chat</span>
            </button>
            <button id="m3-task" class="mdc-segmented-button__segment" aria-pressed="false">
              <span class="material-symbols-sharp">work</span>
              <span>Task</span>
            </button>
          </div>
        </input-area-v2>
      </main>
    </body></html>`);
    const detM3 = await page.evaluate(inspectComposerModeInPage, { targetMode: "task", wantPoint: true });
    assert.equal(detM3.hasChat, true, "must strip check graphic and match Chat");
    assert.equal(detM3.hasTask, true, "must strip work material-symbols-sharp icon and match Task");
    assert.equal(detM3.found, true);
    assert.ok(detM3.point, "must return clickable coordinates for Task");

    // (b) Shadow-DOM custom element <md-outlined-segmented-button> with "Task" inside shadowRoot
    await page.setContent(`<!DOCTYPE html><html><body>
      <main>
        <input-area-v2>
          <md-outlined-segmented-button id="md-chat" selected></md-outlined-segmented-button>
          <md-outlined-segmented-button id="md-task"></md-outlined-segmented-button>
        </input-area-v2>
      </main>
      <script>
        const sChat = document.getElementById("md-chat").attachShadow({ mode: "open" });
        sChat.innerHTML = '<button aria-pressed="true"><span class="label">Chat</span></button>';
        const sTask = document.getElementById("md-task").attachShadow({ mode: "open" });
        sTask.innerHTML = '<button aria-pressed="false"><span class="label">Task</span></button>';
        sTask.querySelector("button").addEventListener("click", () => {
          document.getElementById("md-chat").removeAttribute("selected");
          sChat.querySelector("button").setAttribute("aria-pressed", "false");
          document.getElementById("md-task").setAttribute("selected", "");
          sTask.querySelector("button").setAttribute("aria-pressed", "true");
        });
      </script>
    </body></html>`);
    const detShadow = await page.evaluate(inspectComposerModeInPage, { targetMode: "task", click: true });
    assert.equal(detShadow.hasChat, true, "shadow-piercing cleanText must read Chat inside shadowRoot");
    assert.equal(detShadow.hasTask, true, "shadow-piercing cleanText must read Task inside shadowRoot");
    assert.equal(detShadow.found, true);
    assert.equal(detShadow.clicked, true);
    const detShadowAfter = await page.evaluate(inspectComposerModeInPage, { targetMode: "task" });
    assert.equal(detShadowAfter.active, true);

    // (c) Top-of-<bard-sidenav> <a href="/agent">Agent</a> detected while history items titled "Task" are ignored
    await page.setContent(`<!DOCTYPE html><html><body>
      <bard-sidenav>
        <nav class="top-nav">
          <a id="agent-link" href="/agent">Agent</a>
        </nav>
        <conversations-list>
          <a href="/app/hist1">Task</a>
          <button>Task</button>
        </conversations-list>
        <div class="conversations-container">
          <a href="/app/hist2">Agent</a>
        </div>
      </bard-sidenav>
      <main><input-area-v2><rich-textarea><div contenteditable="true"></div></rich-textarea></input-area-v2></main>
    </body></html>`);
    const detNav = await page.evaluate(inspectComposerModeInPage, { targetMode: "task", wantPoint: true });
    assert.equal(detNav.hasTask, true, "top-of-sidenav <a href='/agent'>Agent</a> must be found");
    assert.equal(detNav.found, true);
    assert.ok(detNav.point);

    // Without top /agent link, history items titled "Task" MUST still be ignored!
    await page.setContent(`<!DOCTYPE html><html><body>
      <bard-sidenav>
        <a href="/app/hist_direct">Task</a>
        <conversations-list>
          <button>Task</button>
        </conversations-list>
      </bard-sidenav>
      <main><input-area-v2><rich-textarea><div contenteditable="true"></div></rich-textarea></input-area-v2></main>
    </body></html>`);
    const detHistOnly = await page.evaluate(inspectComposerModeInPage, { targetMode: "task" });
    assert.equal(detHistOnly.hasTask, false, "conversation history items titled 'Task' must never false-match");
    assert.equal(detHistOnly.found, false);

    // (d) Stage 3 '+' tools menu 'Task mode' item activates Task and verifies companion chip (ignores 'Scheduled tasks')
    await page.setContent(`<!DOCTYPE html><html><body>
      <main>
        <input-area-v2>
          <div id="chips"></div>
          <button id="plus" aria-label="Upload & tools">+</button>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox" style="width:200px;height:40px;"></div></rich-textarea>
          <button data-test-id="bard-mode-menu-button">Neon</button>
        </input-area-v2>
      </main>
      <div class="cdk-overlay-container" id="ov"></div>
      <script>
        document.getElementById("plus").addEventListener("click", () => {
          document.getElementById("ov").innerHTML =
            '<div class="cdk-overlay-pane"><div role="menu">' +
            '<button role="menuitem" id="sched">Scheduled tasks</button>' +
            '<button role="menuitem" id="tm">Task mode</button>' +
            '</div></div>';
          document.getElementById("tm").addEventListener("click", () => {
            document.getElementById("ov").innerHTML = "";
            document.getElementById("chips").innerHTML =
              '<input-companion-chip><span>Task mode</span><button aria-label="Deselect Task">x</button></input-companion-chip>';
          });
        });
      </script>
    </body></html>`);
    let lastPt = { x: 0, y: 0 };
    const simXdo = async (_disp, args) => {
      if (args[0] === "mousemove") {
        lastPt = { x: Number(args[2]), y: Number(args[3]) };
      } else if (args[0] === "click") {
        await page.evaluate(({ x, y }) => {
          const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
          const el = document.elementFromPoint(x - (window.screenX || 0), y - (window.screenY || 0) - chromeTop);
          if (el) el.click();
        }, lastPt);
      } else if (args[0] === "key" && args.includes("Escape")) {
        await page.evaluate(() => { document.getElementById("ov").innerHTML = ""; });
      }
    };
    const stage3Res = await x11EnsureChatModeOnPage(page, {
      display: ":99",
      mode: "task",
      waitMs: 100,
      _xdo: simXdo,
    });
    assert.equal(stage3Res.ok, true);
    assert.equal(stage3Res.active, true);
    assert.equal(stage3Res.activationKind, "tool_chip");
  } finally {
    await context.close();
  }
});

test("Bug 2 Stage 4: Unified Settings -> Task settings read-only verification (ON passes without clicking switch; OFF rejects task_settings_off before paste)", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  const makeSimXdo = () => {
    let lastPt = { x: 0, y: 0 };
    return async (_disp, args) => {
      if (args[0] === "mousemove") {
        lastPt = { x: Number(args[2]), y: Number(args[3]) };
      } else if (args[0] === "click") {
        await page.evaluate(({ x, y }) => {
          const chromeTop = Math.max(0, (window.outerHeight || 800) - (window.innerHeight || 713));
          const el = document.elementFromPoint(x - (window.screenX || 0), y - (window.screenY || 0) - chromeTop);
          if (el) el.click();
        }, lastPt);
      } else if (args[0] === "key" && args.includes("Escape")) {
        await page.evaluate(() => {
          const ov = document.getElementById("ov");
          if (ov) ov.innerHTML = "";
        });
      }
    };
  };

  const renderUnifiedSettingsPage = async (checked) => {
    await page.setContent(`<!DOCTYPE html><html><body>
      <main>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox" id="ed" style="width:200px;height:40px;"></div></rich-textarea>
          <button data-test-id="bard-mode-menu-button">Neon</button>
        </input-area-v2>
        <button data-test-id="settings-and-help-button" aria-label="Settings & help">Settings</button>
      </main>
      <div class="cdk-overlay-container" id="ov"></div>
      <script>
        window.__switchClicks = 0;
        document.querySelector('[data-test-id="settings-and-help-button"]').addEventListener("click", () => {
          document.getElementById("ov").innerHTML =
            '<div class="cdk-overlay-pane"><div role="menu">' +
            '<button role="menuitem" id="ts-item">Task settings</button>' +
            '</div></div>';
          document.getElementById("ts-item").addEventListener("click", () => {
            document.getElementById("ov").innerHTML =
              '<div class="cdk-overlay-pane"><div role="dialog">' +
              '<h2>Task settings</h2>' +
              '<div class="setting-row"><span>Use task mode to hand off work</span>' +
              '<button id="task-sw" role="switch" aria-checked="${checked ? "true" : "false"}">Toggle</button></div>' +
              '</div></div>';
            document.getElementById("task-sw").addEventListener("click", () => {
              window.__switchClicks += 1;
            });
          });
        });
      </script>
    </body></html>`);
  };

  try {
    // 1) Switch is ON -> passes with activationKind: "unified_verified", caches profile, NEVER clicks switch!
    await renderUnifiedSettingsPage(true);
    const rtOn = { cachedGoogleProfile: {} };
    const evidence = [];
    const resOn = await x11EnsureChatModeOnPage(page, {
      display: ":99",
      mode: "task",
      waitMs: 100,
      runtime: rtOn,
      onTaskEvidence: (ev) => evidence.push(ev),
      _xdo: makeSimXdo(),
    });
    assert.equal(resOn.ok, true);
    assert.equal(resOn.active, true);
    assert.equal(resOn.activationKind, "unified_verified");
    assert.equal(rtOn.cachedGoogleProfile.unifiedTaskMode?.verified, true);
    assert.equal(rtOn.cachedGoogleProfile.unifiedTaskMode?.enabled, true);
    assert.deepEqual(evidence, [{ available: true }]);
    assert.equal(await page.evaluate(() => window.__switchClicks), 0, "strict no auto-consent: switch must NEVER be clicked");

    // 2) Switch is OFF -> x11SubmitPromptOnPage rejects with TASK_TOGGLE_UNVERIFIED (reason: "task_settings_off", showRetry: false) BEFORE paste!
    await renderUnifiedSettingsPage(false);
    const rtOff = { cachedGoogleProfile: {} };
    const pasted = [];
    await assert.rejects(
      () =>
        x11SubmitPromptOnPage(page, {
          display: ":99",
          promptText: "NEVER PASTE WHEN TASK SETTINGS OFF",
          mode: "task",
          model: "neon",
          runtime: rtOff,
          expectTaskToggle: true,
          _xdo: makeSimXdo(),
          _selectModel: async (_p, opts) => ({ ok: true, changed: false, cursor: opts.cursor }),
          _writeClipboard: async (_d, txt) => pasted.push(txt),
        }),
      (err) =>
        err.code === "TASK_TOGGLE_UNVERIFIED" &&
        err.reason === "task_settings_off" &&
        err.showRetry === false &&
        /turned off.*Task settings/i.test(err.message)
    );
    assert.equal(pasted.length, 0, "must NEVER paste prompt when Task settings switch is OFF");
    assert.equal(await page.evaluate(() => window.__switchClicks), 0, "strict no auto-consent: OFF switch must NEVER be toggled");
  } finally {
    await context.close();
  }
});

test("Bug 2 model switch + plan pill + Chinese remote browser: x11SelectModelOnPage escapes Auto, Thinking/思考中/Waiting pills stay generating, Chinese remote browser opens", async () => {
  const context = await sharedBrowser.newContext();
  const page = await context.newPage();
  try {
    // 1. x11SelectModelOnPage matches opaque data-mode-id and escapes Auto via DOM fallback if X11 click misses
    await page.setContent(`<!DOCTYPE html><html><body>
      <button data-test-id="bard-mode-menu-button" id="mbtn">Auto</button>
      <div data-test-id="gem-mode-menu" id="mmenu" style="display:none">
        <gem-menu-item data-mode-id="797f3d0293f288ad" role="menuitem" id="m-neon">Pro Experimental</gem-menu-item>
      </div>
      <script>
        document.getElementById("mbtn").addEventListener("click", () => {
          document.getElementById("mmenu").style.display = "block";
        });
        document.getElementById("m-neon").addEventListener("click", () => {
          document.getElementById("mbtn").textContent = "Neon";
          document.getElementById("mmenu").style.display = "none";
        });
      </script>
    </body></html>`);
    const selRes = await x11SelectModelOnPage(page, {
      display: ":99",
      model: "neon",
      modelMeta: { id: "neon", modeId: "797f3d0293f288ad", title: "Pro Experimental" },
      // Simulate missed X11 click so DOM fallback verifies non-Auto recovery
      _xdo: async () => {},
    });
    assert.equal(selRes.ok, true);
    assert.equal(await page.evaluate(() => document.getElementById("mbtn").textContent), "Neon");

    // 2. <remy-plan-pill> showing "Thinking" / "思考中" / "Waiting" keeps isGenerating === true across intermediate <message-actions>
    await page.setContent(`<!DOCTYPE html><html><body>
      <header><remy-plan-pill><button id="pill">Thinking</button></remy-plan-pill></header>
      <main>
        <model-response>
          <div class="markdown"><p>Intermediate task note</p></div>
          <message-actions><button aria-label="Copy">Copy</button></message-actions>
        </model-response>
      </main>
    </body></html>`);
    for (const label of ["Thinking", "思考中", "Waiting", "Browsing"]) {
      await page.evaluate((t) => { document.getElementById("pill").textContent = t; }, label);
      const snap = await readModelTurnSnapshotFromPage(page, {
        targetMode: "latest",
        beforeModelCount: 0,
        isTaskMode: true,
        elapsedMs: 30_000,
      });
      assert.equal(snap.taskProgressBadge, label);
      assert.equal(snap.isGenerating, true, `<remy-plan-pill> "${label}" must keep isGenerating === true`);
    }
    for (const doneLabel of ["Complete", "已完成"]) {
      await page.evaluate((t) => { document.getElementById("pill").textContent = t; }, doneLabel);
      const snapDone = await readModelTurnSnapshotFromPage(page, {
        targetMode: "latest",
        beforeModelCount: 0,
        isTaskMode: true,
        elapsedMs: 35_000,
      });
      assert.equal(snapDone.taskProgressBadge, doneLabel);
      assert.equal(snapDone.isGenerating, false, `<remy-plan-pill> "${doneLabel}" must allow settlement`);
    }

    // 3. ensureGeminiRemoteBrowserOpen opens "查看远程浏览器" on Chinese-locale DOM
    await page.setContent(`<!DOCTYPE html><html><body>
      <header>
        <computer-use-action-menu>
          <button id="cu-btn" aria-label="远程电脑" style="width:90px;height:32px;">电脑</button>
        </computer-use-action-menu>
      </header>
      <div class="cdk-overlay-container" id="ov"></div>
      <div id="panel-slot"></div>
      <script>
        document.getElementById("cu-btn").addEventListener("click", () => {
          document.getElementById("ov").innerHTML =
            '<div class="remy-computer-use-menu" role="menu">' +
            '<button role="menuitem" id="code-item">查看代码</button>' +
            '<button role="menuitem" id="rb-item">查看远程浏览器</button>' +
            '</div>';
          document.getElementById("rb-item").addEventListener("click", () => {
            document.getElementById("ov").innerHTML = "";
            document.getElementById("panel-slot").innerHTML =
              '<computer-use-panel><vnc-viewer><canvas width="400" height="300" style="width:400px;height:300px;display:block;"></canvas></vnc-viewer></computer-use-panel>';
          });
        });
      </script>
    </body></html>`);
    const surf = await ensureGeminiRemoteBrowserOpen(page);
    assert.ok(surf.rect, "ensureGeminiRemoteBrowserOpen must open 查看远程浏览器 and return visible canvas rect");
    assert.equal(surf.rect.width, 400);
    assert.equal(surf.rect.height, 300);
  } finally {
    await context.close();
  }
});
