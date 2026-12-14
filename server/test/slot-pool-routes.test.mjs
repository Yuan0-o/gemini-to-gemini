import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

// Strictly isolate DATA_DIR BEFORE dynamically importing db.mjs / slot-pool.mjs / workspace-routes.mjs
// so live /workspace/Gemini/data/control.db and live profiles are NEVER read or written!
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "m06b-slot-pool-routes-"));
const TMP_DATA_DIR = path.join(TMP_ROOT, "data");
const TMP_SHM_DIR = path.join(TMP_ROOT, "shm");
fs.mkdirSync(TMP_DATA_DIR, { recursive: true });
fs.mkdirSync(TMP_SHM_DIR, { recursive: true });
process.env.DATA_DIR = TMP_DATA_DIR;
process.env.DEFAULT_PROXY = "socks5h://127.0.0.1:10808";
process.env.RELAY_PROVIDER = "local-10808";
process.env.ADMIN_INIT_USER = "testadmin";
process.env.ADMIN_INIT_PASSWORD = "test-init-password-not-live";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, "../src");

const expressMod = await import("express");
const express = expressMod.default;
const dbMod = await import("../src/db.mjs");
const relayMod = await import("../src/relay-provider.mjs");
const mediaRelayMod = await import("../src/media-stream-relay.mjs");
const uploadRelayMod = await import("../src/upload-stream-relay.mjs");
const slotPoolMod = await import("../src/slot-pool.mjs");
const workspaceRoutesMod = await import("../src/workspace-routes.mjs");
const taskBrowserMod = await import("../src/slot-task-browser.mjs");
const convMod = await import("../src/slot-conversations.mjs");

const { db, setConfig } = dbMod;
const { signMediaToken, RELAY_ERROR_CODES } = relayMod;
const { createMediaStreamRelay } = mediaRelayMod;
const { createUploadStreamRelay } = uploadRelayMod;
const {
  createSlotPool,
  createSlotError,
  classifySlotError,
  formatSafeErrorResponse,
  redactSensitiveErrorText,
} = slotPoolMod;
const { createWorkspaceRouter } = workspaceRoutesMod;
const { createTaskBrowserController } = taskBrowserMod;

test.after(() => {
  try {
    db.close();
  } catch {}
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

function seedIsolatedFixture() {
  const now = new Date().toISOString();
  const secret = crypto.randomBytes(32).toString("hex");
  setConfig("relay_secret", secret);
  setConfig("relay_provider", "local-10808");
  setConfig("default_proxy", "socks5h://127.0.0.1:10808");

  db.prepare("DELETE FROM user_conversations").run();
  db.prepare("DELETE FROM web_sessions").run();
  db.prepare("DELETE FROM users").run();
  db.prepare("DELETE FROM gemini_slots").run();

  const profileAlpha = path.join(TMP_DATA_DIR, "slots", "slot-alpha", "profile");
  const profileBeta = path.join(TMP_DATA_DIR, "slots", "slot-beta", "profile");
  fs.mkdirSync(profileAlpha, { recursive: true });
  fs.mkdirSync(profileBeta, { recursive: true });

  db.prepare(
    "INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, ?, 1, '', ?, ?, ?)"
  ).run("slot-alpha", "Alpha-Slot", "Isolated test slot alpha", profileAlpha, now, now);

  db.prepare(
    "INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, ?, 1, '', ?, ?, ?)"
  ).run("slot-beta", "Beta-Slot", "Isolated test slot beta", profileBeta, now, now);

  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)"
  ).run("user-a", "alice", "salt:hash", "user", "slot-alpha", now, now);

  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)"
  ).run("user-a2", "alice2", "salt:hash", "user", "slot-alpha", now, now);

  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)"
  ).run("user-b", "bob", "salt:hash", "user", "slot-beta", now, now);

  db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)"
  ).run("admin-1", "rootadmin", "salt:hash", "admin", "slot-alpha", now, now);

  return { secret, profileAlpha, profileBeta };
}

function createFakeBrowserContext({
  cookies = [
    { name: "__Secure-1PSID", value: "fake-psid-value-1234567890", domain: ".google.com", path: "/", secure: true },
    { name: "SAPISID", value: "fake-sapisid-value", domain: ".googleusercontent.com", path: "/", secure: true },
  ],
  onClose = null,
} = {}) {
  let closed = false;
  let cookiesReadCount = 0;
  let currentUrl = "https://gemini.google.com/app";
  const mouseEvents = [];
  const keyboardEvents = [];

  const page = {
    url: () => currentUrl,
    isClosed: () => closed,
    setDefaultTimeout: () => {},
    on: () => {},
    goto: async (url) => {
      currentUrl = String(url);
    },
    waitForSelector: async () => {},
    waitForTimeout: async () => {},
    viewportSize: () => ({ width: 1280, height: 800 }),
    screenshot: async () => Buffer.from("fake-jpeg-bytes"),
    mouse: {
      click: async (x, y, opts) => mouseEvents.push({ type: "click", x, y, opts }),
      dblclick: async (x, y, opts) => mouseEvents.push({ type: "dblclick", x, y, opts }),
      move: async (x, y) => mouseEvents.push({ type: "move", x, y }),
      down: async (opts) => mouseEvents.push({ type: "down", opts }),
      up: async (opts) => mouseEvents.push({ type: "up", opts }),
      wheel: async (dx, dy) => mouseEvents.push({ type: "wheel", dx, dy }),
    },
    keyboard: {
      press: async (key) => keyboardEvents.push({ type: "press", key }),
      type: async (text) => keyboardEvents.push({ type: "type", text }),
      insertText: async (text) => keyboardEvents.push({ type: "insertText", text }),
    },
    evaluate: async () => ({
      url: currentUrl,
      isSorry: false,
      hasSignInButton: false,
      googleAccount: "Google Account: Test User (test@example.com)",
      displayName: "Test User",
      tier: "Ultra",
      currentModel: "Carbon",
    }),
  };

  const context = {
    pages: () => [page],
    newPage: async () => page,
    addInitScript: async () => {},
    on: () => {},
    cookies: async () => {
      cookiesReadCount += 1;
      return cookies;
    },
    newCDPSession: async () => {
      throw new Error("CDP_UNAVAILABLE_IN_MOCK");
    },
    close: async () => {
      closed = true;
      if (typeof onClose === "function") onClose();
    },
  };

  return {
    context,
    page,
    getCookiesReadCount: () => cookiesReadCount,
    isClosed: () => closed,
    mouseEvents,
    keyboardEvents,
  };
}

async function startTestServer(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    server,
    baseUrl,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function makeTestAuthMiddleware() {
  const usersByToken = {
    "tok-alice": { id: "user-a", username: "alice", role: "user", slotId: "slot-alpha" },
    "tok-alice2": { id: "user-a2", username: "alice2", role: "user", slotId: "slot-alpha" },
    "tok-bob": { id: "user-b", username: "bob", role: "user", slotId: "slot-beta" },
    "tok-admin": { id: "admin-1", username: "rootadmin", role: "admin", slotId: "slot-alpha" },
  };
  return (req, res, next) => {
    const auth = String(req.headers.authorization || "");
    const tok = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const user = usersByToken[tok];
    if (!user) {
      res.status(401).json({ ok: false, code: "SLOT_AUTH_EXPIRED", error: "未登录" });
      return;
    }
    req.user = { ...user };
    next();
  };
}

// ============================================================================
// TEST 1: Static Compliance & Architecture Boundary Verification
// ============================================================================

test("static compliance: zero M06A direct imports, zero legacy image caches, zero TODO/FIXME stubs", () => {
  const slotPoolSrc = fs.readFileSync(path.join(SRC_DIR, "slot-pool.mjs"), "utf8");
  const workspaceRoutesSrc = fs.readFileSync(path.join(SRC_DIR, "workspace-routes.mjs"), "utf8");

  for (const [name, src] of [
    ["slot-pool.mjs", slotPoolSrc],
    ["workspace-routes.mjs", workspaceRoutesSrc],
  ]) {
    assert.doesNotMatch(src, /slot-login-wizard\.mjs/, `${name} must NOT import M06A slot-login-wizard.mjs`);
    assert.doesNotMatch(src, /admin-routes\.mjs/, `${name} must NOT import M06A admin-routes.mjs`);
    assert.doesNotMatch(src, /imageBlobCache|imageIdMap|OffscreenCanvas|createMultiNodeDownloadLinks/, `${name} must NOT retain legacy image caching or old multi-node links`);
    assert.doesNotMatch(src, /page\.on\s*\(\s*["']response["']/, `${name} must NOT intercept base64 images via page.on("response")`);
    assert.doesNotMatch(src, /\b(TODO|FIXME)\b/, `${name} must NOT contain TODO/FIXME stubs`);
  }

  assert.match(slotPoolSrc, /toChromiumProxyConfig\s*\(/, "slot-pool.mjs must launch Chromium via toChromiumProxyConfig");
  assert.match(slotPoolSrc, /gemini-chrome-cache-/, "slot-pool.mjs must use /dev/shm/gemini-chrome-cache-<slotId>");
  assert.match(slotPoolSrc, /reclaimProfileLock/, "slot-pool.mjs must call proxy-net.mjs reclaimProfileLock");
  assert.match(slotPoolSrc, /forceReleaseTaskForSlot/, "slot-pool.mjs must call M05 forceReleaseTaskForSlot");
  assert.match(slotPoolSrc, /disposeTaskBrowser/, "slot-pool.mjs must call M05 disposeTaskBrowser");
  assert.match(slotPoolSrc, /invalidateConversationCache/, "slot-pool.mjs must forward invalidateConvCache to M03 invalidateConversationCache");
});

// ============================================================================
// TEST 2: SlotRuntimeContext 17-Item Contract, 10808 Launch & 60s Cookie Snapshot
// ============================================================================

test("SlotRuntimeContext exposes all 17 contract items, uses 10808 + /dev/shm cache, and refreshes 60s memory cookie snapshot lock-free", async () => {
  seedIsolatedFixture();

  let fakeNow = 1_700_000_000_000;
  let capturedLaunchOptions = null;
  let capturedProfileDir = "";
  const fakeBrowser = createFakeBrowserContext();

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    nowFn: () => fakeNow,
    cookieTtlMs: 60_000,
    launchContextFn: async (profileDir, launchOptions) => {
      capturedProfileDir = profileDir;
      capturedLaunchOptions = launchOptions;
      return fakeBrowser.context;
    },
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 12, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  try {
    const rt = pool.getSlotRuntime("slot-alpha");

    // Verify full 17-item SlotRuntimeContext contract surface
    const requiredMethods = [
      "getProxyUrl",
      "ensureReady",
      "enqueue",
      "getGoogleCookieHeader",
      "signMediaToken",
      "registerAbort",
      "abortRequest",
      "clearAbort",
      "invalidateConvCache",
      "markTempSession",
      "isTempSession",
      "isLoginLocked",
      "acquireTaskLease",
      "releaseTaskLease",
      "getTaskLease",
    ];
    assert.equal(rt.slotId, "slot-alpha");
    assert.ok("page" in rt);
    assert.ok("context" in rt);
    for (const m of requiredMethods) {
      assert.equal(typeof rt[m], "function", `SlotRuntimeContext missing method ${m}`);
    }

    assert.equal(rt.getProxyUrl(), "socks5h://127.0.0.1:10808");

    // Launch via ensureReady() and verify toChromiumProxyConfig + /dev/shm cache dir
    await rt.ensureReady();
    assert.ok(capturedLaunchOptions, "launchContextFn should have been invoked");
    assert.equal(capturedLaunchOptions.proxy.server, "socks5://127.0.0.1:10808");
    assert.ok(
      capturedLaunchOptions.args.some((a) => a.startsWith("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ")),
      "Chromium must enforce remote DNS via toChromiumProxyConfig"
    );
    const expectedCacheDir = path.join(TMP_SHM_DIR, "gemini-chrome-cache-slot-alpha");
    assert.ok(
      capturedLaunchOptions.args.includes(`--disk-cache-dir=${expectedCacheDir}`),
      "Chromium must redirect cache to gemini-chrome-cache-<slotId>"
    );
    assert.ok(fs.existsSync(expectedCacheDir), "RAM cache directory must be created");
    assert.ok(capturedProfileDir.endsWith(path.join("slot-alpha", "profile")));

    // 60s in-memory cookie snapshot (zero redundant CDP calls within 60s, refreshes after 60s, blocks non-Google hosts)
    const countAfterLaunch = fakeBrowser.getCookiesReadCount();
    const hdr1 = await rt.getGoogleCookieHeader("https://lh3.googleusercontent.com/media/1");
    assert.match(hdr1, /__Secure-1PSID=fake-psid-value-1234567890/);
    assert.match(hdr1, /SAPISID=fake-sapisid-value/);
    assert.equal(fakeBrowser.getCookiesReadCount(), countAfterLaunch, "Should serve from 60s in-memory snapshot");

    // Non-Google URL must NEVER receive cookies
    const evilHdr = await rt.getGoogleCookieHeader("https://evil.example.com/steal");
    assert.equal(evilHdr, "");

    // Advance clock past 60s -> triggers refresh once
    fakeNow += 61_000;
    const hdr2 = await rt.getGoogleCookieHeader("https://gemini.google.com/app");
    assert.match(hdr2, /__Secure-1PSID=/);
    assert.equal(fakeBrowser.getCookiesReadCount(), countAfterLaunch + 1);

    // invalidateConvCache & temp session isolation
    rt.convCache.set("cid_test_1", { title: "hello" });
    rt.invalidateConvCache("cid_test_1");
    assert.equal(rt.convCache.has("cid_test_1"), false);

    assert.equal(rt.isTempSession("temp_xyz"), false);
    rt.markTempSession("temp_xyz");
    assert.equal(rt.isTempSession("temp_xyz"), true);

    // registerAbort / abortRequest / clearAbort
    const ac = new AbortController();
    rt.registerAbort("req-abort-1", ac);
    assert.equal(rt.abortRequest("req-abort-1", "USER_STOP"), true);
    assert.equal(ac.signal.aborted, true);
    assert.equal(rt.abortRequest("req-abort-1"), false);
    rt.registerAbort("req-clear-1", new AbortController());
    assert.equal(rt.clearAbort("req-clear-1"), true);
    assert.equal(rt.clearAbort("req-clear-1"), false);
  } finally {
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 3: FIFO Queue Broadcast ({ userId, cid, requestId } + aheadCount) & AbortSignal Cancel
// ============================================================================

test("FIFO enqueue broadcasts { userId, cid, requestId } aheadCount updates and immediately dequeues on AbortSignal", async () => {
  seedIsolatedFixture();
  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  try {
    const rt = pool.getSlotRuntime("slot-alpha");

    let releaseTask1;
    const task1Started = new Promise((resolve) => {
      rt.enqueue(
        async () => {
          resolve();
          await new Promise((r) => {
            releaseTask1 = r;
          });
          return "task1-ok";
        },
        { userId: "user-a", cid: "cid-1", requestId: "req-1" }
      );
    });
    await task1Started;

    const task2Events = [];
    const task3Events = [];
    const poolBroadcasts = [];
    pool.on("queue", (ev) => poolBroadcasts.push(ev));

    let task2Executed = false;
    const ac2 = new AbortController();
    const p2 = rt.enqueue(
      async () => {
        task2Executed = true;
        return "should-never-run";
      },
      {
        userId: "user-a",
        cid: "cid-2",
        requestId: "req-2",
        signal: ac2.signal,
        onQueuePosition: (ev) => task2Events.push(ev),
      }
    );

    const p3 = rt.enqueue(
      async () => "task3-ok",
      {
        userId: "user-a2",
        cid: "cid-3",
        requestId: "req-3",
        onQueueUpdate: (ev) => task3Events.push(ev),
      }
    );

    // Immediately verify queued positions with full triplet
    assert.equal(task2Events.length, 1);
    assert.deepEqual(
      {
        userId: task2Events[0].userId,
        cid: task2Events[0].cid,
        requestId: task2Events[0].requestId,
        aheadCount: task2Events[0].aheadCount,
        position: task2Events[0].position,
      },
      { userId: "user-a", cid: "cid-2", requestId: "req-2", aheadCount: 1, position: 1 }
    );

    assert.equal(task3Events.length, 1);
    assert.deepEqual(
      {
        userId: task3Events[0].userId,
        cid: task3Events[0].cid,
        requestId: task3Events[0].requestId,
        aheadCount: task3Events[0].aheadCount,
        position: task3Events[0].position,
      },
      { userId: "user-a2", cid: "cid-3", requestId: "req-3", aheadCount: 2, position: 2 }
    );

    // Abort task 2 WHILE task 1 is STILL running -> must dequeue & reject immediately!
    ac2.abort("USER_CANCEL_QUEUE");
    await assert.rejects(p2, (err) => err.name === "AbortError" && err.status === 499);
    assert.equal(task2Executed, false, "Aborted queued task must never execute");

    // Task 3 must immediately receive updated aheadCount=1 while task 1 is still running
    assert.equal(task3Events.length, 2);
    assert.equal(task3Events[1].aheadCount, 1);
    assert.equal(task3Events[1].userId, "user-a2");
    assert.equal(task3Events[1].cid, "cid-3");
    assert.equal(task3Events[1].requestId, "req-3");

    // Now release Task 1 -> Task 3 gets aheadCount=0 and runs to completion
    releaseTask1();
    const res3 = await p3;
    assert.equal(res3, "task3-ok");
    assert.equal(task3Events[task3Events.length - 1].aheadCount, 0);
    assert.ok(poolBroadcasts.length >= 3, "Pool emitter should broadcast queue updates");
  } finally {
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 4: Lock-Free Concurrent M01 Media Streaming While Slot Queue Is Saturated
// ============================================================================

test("M01 media stream (GET/HEAD /media/:token & /images/:imgId/png) and upload stream bypass busy slot.enqueue() with zero blocking", async () => {
  const { secret } = seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  const rt = pool.getSlotRuntime("slot-alpha");
  await rt.ensureReady();

  const videoPayload = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
  const seenCookies = [];

  const mediaRelay = createMediaStreamRelay({
    getSlotContext: (slotId) => pool.getSlotContext(slotId),
    getSecretHex: () => secret,
    streamRequest: async (url, opts) => {
      seenCookies.push(opts.headers.cookie || "");
      const range = opts.headers.range;
      if (range === "bytes=0-9") {
        const slice = videoPayload.subarray(0, 10);
        return {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-length": String(slice.length),
            "content-range": `bytes 0-9/${videoPayload.length}`,
            "accept-ranges": "bytes",
          },
          stream: Readable.from([slice]),
          abort: () => {},
        };
      }
      return {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": String(videoPayload.length),
          "accept-ranges": "bytes",
        },
        stream: Readable.from([videoPayload]),
        abort: () => {},
      };
    },
  });

  const uploadRelay = createUploadStreamRelay({
    getSlotContext: (slotId) => pool.getSlotContext(slotId),
    initUpload: async () => ({
      uploadUrl: "https://push.clients6.google.com/upload/?upload_id=test-up-1",
    }),
    streamPut: async ({ inputStream, size }) => {
      let total = 0;
      for await (const chunk of inputStream) {
        total += chunk.length;
      }
      return {
        status: 200,
        uploadPath: "/contrib_service/ttl_1d/test-upload-path",
        headers: {},
        bytesTransferred: total || size,
      };
    },
  });

  const app = express();
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
      mediaStreamRelay: mediaRelay,
      uploadStreamRelay: uploadRelay,
    })
  );

  const srv = await startTestServer(app);
  let releaseBlocker;
  const blockerStarted = new Promise((resolve) => {
    rt.enqueue(
      async () => {
        resolve();
        await new Promise((r) => {
          releaseBlocker = r;
        });
      },
      { userId: "user-a", cid: "cid-busy", requestId: "req-busy" }
    );
  });

  try {
    await blockerStarted;
    assert.equal(rt.busy, true, "Slot queue must currently be busy");

    const signedVideo = rt.signMediaToken("user-a", {
      url: "https://lh3.googleusercontent.com/media/demo-video.mp4",
      kind: "video",
      filename: "demo.mp4",
      mimeType: "video/mp4",
    });

    const signedImg = rt.signMediaToken("user-a", {
      url: "https://lh3.googleusercontent.com/media/demo-img.png",
      kind: "image",
      filename: "demo.png",
      mimeType: "image/png",
    });

    // All 4 concurrent requests MUST finish IMMEDIATELY while slot.enqueue() is blocked!
    const uploadBytes = Buffer.from("stream-binary-body-12345");
    const [rRange, rHead, rLegacy, rUpload] = await Promise.all([
      fetch(`${srv.baseUrl}/api/gemini/media/${signedVideo.token}`, {
        headers: { Authorization: "Bearer tok-alice", Range: "bytes=0-9" },
      }),
      fetch(`${srv.baseUrl}/api/gemini/media/${signedVideo.token}`, {
        method: "HEAD",
        headers: { Authorization: "Bearer tok-alice" },
      }),
      fetch(`${srv.baseUrl}/api/gemini/images/${signedImg.token}/png`, {
        headers: { Authorization: "Bearer tok-alice" },
      }),
      fetch(`${srv.baseUrl}/api/gemini/upload/stream`, {
        method: "POST",
        headers: {
          Authorization: "Bearer tok-alice",
          "Content-Type": "application/octet-stream",
          "X-Upload-Id": "upl_concurrent_01",
          "X-File-Name": encodeURIComponent("report.bin"),
          "X-File-Mime": "application/octet-stream",
          "X-File-Size": String(uploadBytes.length),
        },
        body: uploadBytes,
      }),
    ]);

    assert.equal(rt.busy, true, "Slot blocker must STILL be busy after media & upload finished!");
    assert.equal(rRange.status, 206);
    assert.equal(rRange.headers.get("content-range"), `bytes 0-9/${videoPayload.length}`);
    assert.equal(rRange.headers.get("cache-control"), "private, no-store");
    assert.equal(rRange.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await rRange.text(), "0123456789");

    assert.equal(rHead.status, 200);
    assert.equal(rLegacy.status, 200);
    assert.equal((await rLegacy.arrayBuffer()).byteLength, videoPayload.length);

    assert.equal(rUpload.status, 200);
    const upJson = await rUpload.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.uploadPath, "/contrib_service/ttl_1d/test-upload-path");

    assert.ok(seenCookies.every((c) => c.includes("__Secure-1PSID=fake-psid-value-1234567890")));
  } finally {
    releaseBlocker?.();
    await srv.close();
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 5: suspendSlotForLogin / resumeSlotAfterLogin 6-Step Drain & Task Lease
// ============================================================================

test("suspendSlotForLogin executes full atomic drain (lock -> reject -> abort -> forceReleaseTask -> close Chromium + /dev/shm -> reclaimProfileLock) and resumeSlotAfterLogin restores scheduling", async () => {
  const { profileAlpha } = seedIsolatedFixture();
  let browserClosedCount = 0;
  const reclaimedDirs = [];
  const forceReleasedCalls = [];
  const disposedTaskSlots = [];
  const fakeBrowser = createFakeBrowserContext({
    onClose: () => {
      browserClosedCount += 1;
    },
  });

  const taskCtrl = createTaskBrowserController({ heartbeatIntervalMs: 50, fallbackCaptureIntervalMs: 50 });
  const wrappedTaskBrowser = {
    attachTaskStream: (...args) => taskCtrl.attachTaskStream(...args),
    takeoverTask: (...args) => taskCtrl.takeoverTask(...args),
    releaseTask: (...args) => taskCtrl.releaseTask(...args),
    forwardTaskInput: (...args) => taskCtrl.forwardTaskInput(...args),
    getTaskBrowserState: (...args) => taskCtrl.getTaskBrowserState(...args),
    forceReleaseTaskForSlot: async (rt, reason) => {
      forceReleasedCalls.push({ slotId: rt.slotId, reason });
      return taskCtrl.forceReleaseTaskForSlot(rt, reason);
    },
    disposeTaskBrowser: async (rtOrId) => {
      disposedTaskSlots.push(typeof rtOrId === "string" ? rtOrId : rtOrId.slotId);
      return taskCtrl.disposeTaskBrowser(rtOrId);
    },
  };

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    reclaimProfileLockFn: async (dir) => {
      reclaimedDirs.push(dir);
      return { killed: [] };
    },
    taskBrowser: wrappedTaskBrowser,
  });

  try {
    const rt = pool.getSlotRuntime("slot-alpha");
    await rt.ensureReady();

    // Seed dummy file inside /dev/shm/gemini-chrome-cache-slot-alpha
    const cacheDir = path.join(TMP_SHM_DIR, "gemini-chrome-cache-slot-alpha");
    fs.writeFileSync(path.join(cacheDir, "cache.bin"), "tmp-cache");
    assert.ok(fs.existsSync(cacheDir));

    // User A acquires Task lease -> freezes non-holder (user-a2) navigation!
    const leaseRes = await wrappedTaskBrowser.takeoverTask(rt, { userId: "user-a", cid: "cid-task-1", ttlMs: 60_000 });
    assert.equal(leaseRes.takeoverActive, true);
    assert.equal(rt.getTaskLease().userId, "user-a");

    // Non-holder page navigation is frozen (409 UPSTREAM_BUSY)
    await assert.rejects(
      rt.enqueue(async () => "should-block", { userId: "user-a2", cid: "cid-other", mutatesPage: true }),
      (err) => err.status === 409 && err.code === "UPSTREAM_BUSY"
    );

    // Non-holder cannot steal takeover or release lease
    await assert.rejects(
      wrappedTaskBrowser.takeoverTask(rt, { userId: "user-a2", cid: "cid-task-1" }),
      (err) => err.status === 409 && err.code === "UPSTREAM_BUSY"
    );
    await assert.rejects(
      wrappedTaskBrowser.releaseTask(rt, { userId: "user-a2", cid: "cid-task-1" }),
      (err) => err.status === 403 && err.code === "FORBIDDEN"
    );

    // Register an active AbortController + hold slot busy with a queued waiter
    const activeReqCtrl = new AbortController();
    rt.registerAbort("req-live-1", activeReqCtrl);

    let releaseRunning;
    const runningStarted = new Promise((resolve) => {
      rt.enqueue(
        async () => {
          resolve();
          await new Promise((r) => {
            releaseRunning = r;
          });
        },
        { userId: "user-a", cid: "cid-task-1", allowDuringTakeover: true }
      );
    });
    await runningStarted;

    const queuedWaiterPromise = rt.enqueue(async () => "queued", {
      userId: "user-a",
      cid: "cid-task-1",
      allowDuringTakeover: true,
    });

    // Execute suspendSlotForLogin -> must perform all 6 atomic drain steps
    const suspendRes = await pool.suspendSlotForLogin("slot-alpha");
    assert.equal(suspendRes.ok, true);
    assert.equal(suspendRes.suspended, true);
    assert.equal(suspendRes.loginLocked, true);

    assert.equal(pool.isLoginLocked("slot-alpha"), true);
    assert.equal(rt.isLoginLocked(), true);
    assert.equal(activeReqCtrl.signal.aborted, true, "Active request must be aborted");
    await assert.rejects(queuedWaiterPromise, (err) => err.status === 503 && err.code === "UPSTREAM_BUSY");
    assert.equal(rt.getTaskLease(), null, "Task takeover lease must be forcefully released");
    assert.ok(forceReleasedCalls.some((c) => c.slotId === "slot-alpha"), "M05 forceReleaseTaskForSlot must be invoked");
    assert.ok(disposedTaskSlots.includes("slot-alpha"), "M05 disposeTaskBrowser must be invoked");
    assert.equal(browserClosedCount, 1, "Resident Chromium must be closed");
    assert.equal(fs.existsSync(cacheDir), false, "/dev/shm cache directory must be removed");
    assert.ok(reclaimedDirs.includes(profileAlpha), "proxy-net reclaimProfileLock must be called on profileDir");

    // New write tasks must be rejected while login-locked
    await assert.rejects(
      rt.enqueue(async () => "nope", { userId: "user-a" }),
      (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
    );

    // Release the old mock promise so no dangling handles remain
    releaseRunning?.();

    // Resume slot after login -> unlocks scheduling
    const resumeRes = await pool.resumeSlotAfterLogin("slot-alpha");
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.resumed, true);
    assert.equal(resumeRes.loginLocked, false);
    assert.equal(pool.isLoginLocked("slot-alpha"), false);

    const afterResume = await rt.enqueue(async () => "resumed-ok", { userId: "user-a" });
    assert.equal(afterResume, "resumed-ok");
  } finally {
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 6: Cross-User & Cross-Slot Isolation (403 FORBIDDEN) + Expired Media 410
// ============================================================================

test("strict cross-user & cross-slot isolation returns 403 FORBIDDEN across conversations, temp chat, media tokens & media refresh", async () => {
  const { secret } = seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  pool.registerConversationOwner("cid_alpha_secret", {
    slotId: "slot-alpha",
    userId: "user-a",
    isTemp: false,
  });
  pool.registerConversationOwner("temp_alpha_secret", {
    slotId: "slot-alpha",
    userId: "user-a",
    isTemp: true,
  });

  const mediaRelay = createMediaStreamRelay({
    getSlotContext: (slotId) => pool.getSlotContext(slotId),
    getSecretHex: () => secret,
    streamRequest: async () => ({
      status: 200,
      headers: { "content-type": "image/png", "content-length": "3" },
      stream: Readable.from([Buffer.from("PNG")]),
      abort: () => {},
    }),
  });

  const app = express();
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
      mediaStreamRelay: mediaRelay,
      conversationsMod: {
        getConversation: async (_rt, { cid }) => ({ cid, title: "ok", turns: [] }),
        renameConversation: async (_rt, { cid, title }) => ({ cid, title }),
        pinConversation: async (_rt, { cid, pinned }) => ({ cid, pinned }),
        deleteConversation: async (_rt, { cid }) => ({ cid, deleted: true }),
        disposeTempChat: async (_rt, { tempId }) => ({ tempId, disposed: true }),
        refreshMediaTokens: async (_rt, { cid }) => ({ cid, items: [] }),
        listConversations: async () => ({ items: [], nextCursor: null, hasMore: false }),
      },
    })
  );

  const srv = await startTestServer(app);
  try {
    // 1. Cross-slot user (bob on slot-beta) trying to access alice's conversation on slot-alpha -> 403 FORBIDDEN
    for (const reqSpec of [
      { method: "GET", path: "/api/gemini/conversations/cid_alpha_secret" },
      { method: "PATCH", path: "/api/gemini/conversations/cid_alpha_secret", body: { title: "hijack" } },
      { method: "POST", path: "/api/gemini/conversations/cid_alpha_secret/pin", body: { pinned: true } },
      { method: "DELETE", path: "/api/gemini/conversations/cid_alpha_secret" },
      { method: "DELETE", path: "/api/gemini/temp/temp_alpha_secret" },
      { method: "POST", path: "/api/gemini/media/refresh", body: { cid: "cid_alpha_secret", mediaIds: ["m1"] } },
      { method: "GET", path: "/api/gemini/conversations?slotId=slot-alpha" },
    ]) {
      const res = await fetch(`${srv.baseUrl}${reqSpec.path}`, {
        method: reqSpec.method,
        headers: {
          Authorization: "Bearer tok-bob",
          ...(reqSpec.body ? { "Content-Type": "application/json" } : {}),
        },
        body: reqSpec.body ? JSON.stringify(reqSpec.body) : undefined,
      });
      assert.equal(res.status, 403, `Bob must get 403 on ${reqSpec.method} ${reqSpec.path}`);
      const j = await res.json();
      assert.equal(j.ok, false);
      assert.equal(j.code, "FORBIDDEN");
    }

    // 2. Same-slot different user (alice2 on slot-alpha) trying to access alice's owned cid -> 403 FORBIDDEN
    const sameSlotCrossUser = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_alpha_secret`, {
      headers: { Authorization: "Bearer tok-alice2" },
    });
    assert.equal(sameSlotCrossUser.status, 403);
    assert.equal((await sameSlotCrossUser.json()).code, "FORBIDDEN");

    // 3. Cross-user media token access -> 403 FORBIDDEN
    const aliceToken = signMediaToken({
      userId: "user-a",
      slotId: "slot-alpha",
      url: "https://lh3.googleusercontent.com/private/1.png",
      kind: "image",
      secretHex: secret,
    });

    const bobMedia = await fetch(`${srv.baseUrl}/api/gemini/media/${aliceToken.token}`, {
      headers: { Authorization: "Bearer tok-bob" },
    });
    assert.equal(bobMedia.status, 403);
    assert.equal((await bobMedia.json()).code, "FORBIDDEN");

    const alice2Media = await fetch(`${srv.baseUrl}/api/gemini/media/${aliceToken.token}`, {
      headers: { Authorization: "Bearer tok-alice2" },
    });
    assert.equal(alice2Media.status, 403);
    assert.equal((await alice2Media.json()).code, "FORBIDDEN");

    // 4. Expired media token -> 410 MEDIA_TOKEN_EXPIRED
    const expiredToken = signMediaToken({
      userId: "user-a",
      slotId: "slot-alpha",
      url: "https://lh3.googleusercontent.com/private/old.png",
      kind: "image",
      ttlMs: 1000,
      nowMs: Date.now() - 10_000,
      secretHex: secret,
    });
    const expiredRes = await fetch(`${srv.baseUrl}/api/gemini/media/${expiredToken.token}`, {
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(expiredRes.status, 410);
    assert.equal((await expiredRes.json()).code, "MEDIA_TOKEN_EXPIRED");
  } finally {
    await srv.close();
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 7: All 8 Error Enum Classifications & Stack/Credential Redaction
// ============================================================================

test("unified error classifier maps all 8 enum codes accurately and strips stacks, paths, and credentials", () => {
  const cases = [
    { err: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:10808"), { code: "ECONNREFUSED" }), code: "PROXY_10808_ERROR", status: 502 },
    { err: Object.assign(new Error("Redirected to accounts.google.com"), { status: 401 }), code: "SLOT_AUTH_EXPIRED", status: 401 },
    { err: Object.assign(new Error("MEDIA_TOKEN_EXPIRED"), { status: 410 }), code: "MEDIA_TOKEN_EXPIRED", status: 410 },
    { err: Object.assign(new Error("Navigation timed out after 30000ms"), { name: "TimeoutError" }), code: "UPSTREAM_TIMEOUT", status: 504 },
    { err: Object.assign(new Error("google.com/sorry captcha rate limit"), { status: 429 }), code: "UPSTREAM_BUSY", status: 429 },
    { err: Object.assign(new Error("inlineFiles rejected"), { status: 400 }), code: "UNSUPPORTED_FILE", status: 400 },
    { err: Object.assign(new Error("Cross-slot forbidden"), { status: 403 }), code: "FORBIDDEN", status: 403 },
    { err: Object.assign(new Error("Resource not found"), { status: 404 }), code: "NOT_FOUND", status: 404 },
  ];

  const seenCodes = new Set();
  for (const tc of cases) {
    const mapped = classifySlotError(tc.err);
    assert.equal(mapped.code, tc.code);
    assert.equal(mapped.status, tc.status);
    seenCodes.add(mapped.code);
  }
  assert.deepEqual(Array.from(seenCodes).sort(), [...RELAY_ERROR_CODES].sort());

  // Secret & stack leakage shield
  const dirtyErr = new Error(
    "Proxy failed with Bearer secret_token_xyz __Secure-1PSID=abc123def456 cfat_superSecretToken relay_secret=" +
      "a".repeat(64) +
      " at /workspace/Gemini/server/src/slot-pool.mjs:99:12\n    at internalFn (/root/secret.js:1:1)"
  );
  const redacted = redactSensitiveErrorText(dirtyErr.message);
  assert.doesNotMatch(redacted, /secret_token_xyz|abc123def456|cfat_superSecretToken|\/workspace\/Gemini|\/root\/|at internalFn/);
  assert.doesNotMatch(redacted, new RegExp("a".repeat(48)));

  const userResp = formatSafeErrorResponse(dirtyErr, { isAdmin: false });
  const adminResp = formatSafeErrorResponse(dirtyErr, { isAdmin: true });
  for (const resp of [userResp, adminResp]) {
    const serialized = JSON.stringify(resp.body);
    assert.doesNotMatch(serialized, /secret_token_xyz|abc123def456|cfat_superSecretToken|\/workspace\/Gemini|stack/i);
    assert.equal(resp.body.ok, false);
    assert.equal(resp.body.code, "PROXY_10808_ERROR");
  }
});

// ============================================================================
// TEST 8: M06A Operational Contract (listSlotStatuses, getAdminOverview, resetSlot, reloadSlots, shutdownAll)
// ============================================================================

test("SlotPool operational contract (listSlotStatuses, getAdminOverview, resetSlot, reloadSlots, shutdownAll) cleans tasks, Chromium, and /dev/shm cache", async () => {
  const { profileAlpha } = seedIsolatedFixture();
  const closedSlots = [];
  const disposedTasks = [];
  const reclaimed = [];

  const taskCtrl = createTaskBrowserController();
  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async (profileDir, _opts, rt) => {
      const fb = createFakeBrowserContext({ onClose: () => closedSlots.push(rt.slotId) });
      return fb.context;
    },
    reclaimProfileLockFn: async (dir) => {
      reclaimed.push(dir);
      return { killed: [] };
    },
    taskBrowser: {
      forceReleaseTaskForSlot: async (rt, reason) => taskCtrl.forceReleaseTaskForSlot(rt, reason),
      disposeTaskBrowser: async (rtOrId) => {
        disposedTasks.push(typeof rtOrId === "string" ? rtOrId : rtOrId.slotId);
        return taskCtrl.disposeTaskBrowser(rtOrId);
      },
    },
  });

  const rtA = pool.getSlotRuntime("slot-alpha");
  const rtB = pool.getSlotRuntime("slot-beta");
  await rtA.ensureReady();
  await rtB.ensureReady();

  // Verify M06A listSlotStatuses & getAdminOverview shapes
  const statuses = await pool.listSlotStatuses();
  assert.equal(statuses.length, 2);
  assert.ok(statuses.every((s) => s.slotId && s.effectiveProxy === "socks5h://127.0.0.1:10808"));

  const overview = await pool.getAdminOverview();
  assert.equal(overview.ok, true);
  assert.equal(overview.slots.length, 2);
  assert.equal(overview.onlineSlotsCount, 2);

  // Put a dummy marker file inside profileAlpha & cacheDirA to verify resetSlot cleans both
  fs.writeFileSync(path.join(profileAlpha, "Cookies"), "dummy-cookie-file");
  const cacheDirA = path.join(TMP_SHM_DIR, "gemini-chrome-cache-slot-alpha");
  const cacheDirB = path.join(TMP_SHM_DIR, "gemini-chrome-cache-slot-beta");
  assert.ok(fs.existsSync(cacheDirA));
  assert.ok(fs.existsSync(cacheDirB));

  const ctrlA = new AbortController();
  rtA.registerAbort("req-reset-a", ctrlA);

  const resetRes = await pool.resetSlot("slot-alpha");
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.reset, true);
  assert.equal(ctrlA.signal.aborted, true, "resetSlot must abort active requests");
  assert.equal(fs.existsSync(cacheDirA), false, "resetSlot must remove /dev/shm cache dir");
  assert.equal(fs.existsSync(path.join(profileAlpha, "Cookies")), false, "resetSlot must clear profile directory");
  assert.ok(fs.existsSync(profileAlpha), "resetSlot must keep empty profile directory ready");
  assert.ok(disposedTasks.includes("slot-alpha"), "resetSlot must invoke disposeTaskBrowser");
  assert.ok(closedSlots.includes("slot-alpha"), "resetSlot must close Chromium");
  assert.ok(reclaimed.includes(profileAlpha), "resetSlot must reclaim profile locks");

  // reloadSlots reconciles disabled slots
  const reloadRes = await pool.reloadSlots();
  assert.equal(reloadRes.ok, true);
  assert.equal(reloadRes.reloadedCount, 2);

  // shutdownAll aborts active requests on slot-beta, disposes task browser, closes Chromium & deletes /dev/shm cache
  const ctrlB = new AbortController();
  rtB.registerAbort("req-shutdown-b", ctrlB);
  const shutRes = await pool.shutdownAll();
  assert.equal(shutRes.ok, true);
  assert.equal(ctrlB.signal.aborted, true, "shutdownAll must abort active requests");
  assert.equal(fs.existsSync(cacheDirB), false, "shutdownAll must delete /dev/shm cache dirs");
  assert.ok(closedSlots.includes("slot-beta"), "shutdownAll must close remaining Chromium contexts");
  assert.ok(disposedTasks.includes("slot-beta"), "shutdownAll must dispose task browser");
  assert.equal(pool.runtimes.size, 0);
});

// ============================================================================
// TEST 9: inlineFiles 400, Retired /api/relay/* 404, SSE Heartbeat & Full M03/M04/M05 Route Matrix
// ============================================================================

test("workspace routes reject inlineFiles (400), retire legacy /api/relay/* (404), send SSE keep-alive heartbeat, and wire 100% of M03/M04/M05/Task routes", async () => {
  seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();
  const taskCtrl = createTaskBrowserController({ heartbeatIntervalMs: 35, fallbackCaptureIntervalMs: 40 });

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 15, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
    taskBrowser: taskCtrl,
  });

  const rt = pool.getSlotRuntime("slot-alpha");
  await rt.ensureReady();
  pool.registerConversationOwner("cid_100", { slotId: "slot-alpha", userId: "user-a", isTemp: false });

  const calls = [];
  const record = (name, payload) => {
    calls.push({ name, payload });
  };

  const app = express();
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
      sseHeartbeatIntervalMs: 35,
      conversationsMod: {
        listConversations: async (_r, opts) => {
          record("listConversations", opts);
          return { items: [{ cid: "cid_100", title: "First", pinned: false }], nextCursor: "cur_2", hasMore: true };
        },
        getConversation: async (_r, opts) => {
          record("getConversation", opts);
          return { cid: opts.cid, title: "First", turns: [] };
        },
        renameConversation: async (_r, opts) => {
          record("renameConversation", opts);
          return { cid: opts.cid, title: opts.title };
        },
        pinConversation: async (_r, opts) => {
          record("pinConversation", opts);
          return { cid: opts.cid, pinned: opts.pinned };
        },
        deleteConversation: async (_r, opts) => {
          record("deleteConversation", opts);
          return { cid: opts.cid, deleted: true };
        },
        disposeTempChat: async (_r, opts) => {
          record("disposeTempChat", opts);
          return { tempId: opts.tempId, disposed: true };
        },
        refreshMediaTokens: async (_r, opts) => {
          record("refreshMediaTokens", opts);
          return { cid: opts.cid, items: [{ mediaId: "m1", streamUrl: "/api/gemini/media/newtok" }] };
        },
      },
      chatActionsMod: {
        streamChatMessage: async (_r, opts, emit) => {
          record("streamChatMessage", opts);
          emit("status", { text: "starting" });
          // Pause long enough for at least one 35ms SSE keep-alive heartbeat comment
          await new Promise((r) => setTimeout(r, 95));
          emit("delta", { cid: "cid_stream_1", text: "Hello Gemini" });
          emit("done", { cid: "cid_stream_1", stopped: false });
          return { cid: "cid_stream_1" };
        },
        stopGeneration: async (_r, opts) => {
          record("stopGeneration", opts);
          return { stopped: true, alreadyStopped: false, requestId: opts.requestId };
        },
        editUserTurn: async (_r, opts, emit) => {
          record("editUserTurn", opts);
          emit("done", { cid: opts.cid, branchReplaced: true });
        },
        regenerateTurn: async (_r, opts, emit) => {
          record("regenerateTurn", opts);
          emit("done", { cid: opts.cid });
        },
        switchDraft: async (_r, opts) => {
          record("switchDraft", opts);
          return { cid: opts.cid, draftIndex: opts.draftIndex };
        },
        modifyResponse: async (_r, opts, emit) => {
          record("modifyResponse", opts);
          emit("done", { cid: opts.cid, style: opts.style });
        },
        submitFeedback: async (_r, opts) => {
          record("submitFeedback", opts);
          return { cid: opts.cid, rating: opts.rating };
        },
        createShareLink: async (_r, opts) => {
          record("createShareLink", opts);
          return { cid: opts.cid, mode: opts.mode, shareUrl: `${opts.baseUrl}/#c/${opts.cid}` };
        },
        openCanvas: async (_r, opts) => {
          record("openCanvas", opts);
          return { cid: opts.cid, canvasId: opts.canvasId || "cv_1", content: "<h1>Hi</h1>" };
        },
        syncCanvasEdit: async (_r, opts, emit) => {
          record("syncCanvasEdit", opts);
          emit("canvas", { canvasId: opts.canvasId, content: opts.content });
          emit("done", { cid: opts.cid });
        },
        exportCanvas: async (_r, opts) => {
          record("exportCanvas", opts);
          return { cid: opts.cid, format: opts.format, filename: "doc.md", content: "# Doc" };
        },
        approveDeepResearch: async (_r, opts, emit) => {
          record("approveDeepResearch", opts);
          emit("research_plan", { status: opts.action });
          emit("done", { cid: opts.cid });
        },
      },
      workspaceFeaturesMod: {
        getLibrary: async (_r, opts) => {
          record("getLibrary", opts);
          return { filter: opts.filter, items: [] };
        },
        getImagesStudio: async (_r, opts) => {
          record("getImagesStudio", opts);
          return { items: [] };
        },
        generateStudioImage: async (_r, opts, emit) => {
          record("generateStudioImage", opts);
          emit("media", { kind: "image" });
          emit("done", { cid: "cid_img_1" });
          return { cid: "cid_img_1" };
        },
        listScheduledTasks: async (_r, opts) => {
          record("listScheduledTasks", opts);
          return { items: [] };
        },
        createScheduledTask: async (_r, opts) => {
          record("createScheduledTask", opts);
          return { task: { id: "sch_1", title: opts.title } };
        },
        updateScheduledTask: async (_r, opts) => {
          record("updateScheduledTask", opts);
          return { task: { id: opts.id, ...opts.patch } };
        },
        deleteScheduledTask: async (_r, opts) => {
          record("deleteScheduledTask", opts);
          return { id: opts.id, deleted: true };
        },
        getDailyBrief: async (_r, opts) => {
          record("getDailyBrief", opts);
          return { brief: { summary: "Morning brief" } };
        },
        refreshDailyBrief: async (_r, opts) => {
          record("refreshDailyBrief", opts);
          return { brief: { summary: "Refreshed brief" } };
        },
        listGems: async (_r, opts) => {
          record("listGems", opts);
          return { items: [] };
        },
        createGem: async (_r, opts) => {
          record("createGem", opts);
          return { gem: { id: "gem_1", name: opts.name } };
        },
        updateGem: async (_r, opts) => {
          record("updateGem", opts);
          return { gem: { id: opts.id, ...opts.patch } };
        },
        deleteGem: async (_r, opts) => {
          record("deleteGem", opts);
          return { id: opts.id, deleted: true };
        },
        listSavedInfo: async (_r, opts) => {
          record("listSavedInfo", opts);
          return { items: [] };
        },
        createSavedInfo: async (_r, opts) => {
          record("createSavedInfo", opts);
          return { item: { id: "si_1", content: opts.content } };
        },
        updateSavedInfo: async (_r, opts) => {
          record("updateSavedInfo", opts);
          return { item: { id: opts.id, ...opts.patch } };
        },
        deleteSavedInfo: async (_r, opts) => {
          record("deleteSavedInfo", opts);
          return { id: opts.id, deleted: true };
        },
        listExtensions: async (_r, opts) => {
          record("listExtensions", opts);
          return { items: [{ id: "ext_youtube", enabled: true }] };
        },
        toggleExtension: async (_r, opts) => {
          record("toggleExtension", opts);
          return { extension: { id: opts.id, enabled: opts.enabled } };
        },
        listNotebooks: async (_r, opts) => {
          record("listNotebooks", opts);
          return { items: [] };
        },
        createNotebook: async (_r, opts) => {
          record("createNotebook", opts);
          return { notebook: { id: "nb_1", title: opts.title } };
        },
        attachNotebookSource: async (_r, opts) => {
          record("attachNotebookSource", opts);
          return { notebookId: opts.id, cid: opts.cid, attachedCount: 1 };
        },
      },
      taskBrowserMod: taskCtrl,
    })
  );

  const srv = await startTestServer(app);
  const authHeaders = { Authorization: "Bearer tok-alice", "Content-Type": "application/json" };

  try {
    // 1. Explicit inlineFiles 400 UNSUPPORTED_FILE rejection (before SSE headers!)
    const inlineChatRes = await fetch(`${srv.baseUrl}/api/gemini/chat/stream`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        prompt: "describe this",
        inlineFiles: [{ name: "a.png", mimeType: "image/png", data: "iVBORw0KGgo=" }],
      }),
    });
    assert.equal(inlineChatRes.status, 400);
    const inlineChatJson = await inlineChatRes.json();
    assert.equal(inlineChatJson.ok, false);
    assert.equal(inlineChatJson.code, "UNSUPPORTED_FILE");

    const inlineImgRes = await fetch(`${srv.baseUrl}/api/gemini/images/generate`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "cat", inlineFiles: ["data:image/png;base64,AAAA"] }),
    });
    assert.equal(inlineImgRes.status, 400);
    assert.equal((await inlineImgRes.json()).code, "UNSUPPORTED_FILE");

    // 2. Retired legacy /api/relay/* endpoints return 404 NOT_FOUND
    for (const retiredPath of ["/api/relay/upload/init", "/api/relay/download/sign"]) {
      const r = await fetch(`${srv.baseUrl}${retiredPath}`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(r.status, 404, `${retiredPath} must return 404`);
      const j = await r.json();
      assert.equal(j.ok, false);
      assert.equal(j.code, "NOT_FOUND");
    }

    // 3. Status & Models
    const statusRes = await fetch(`${srv.baseUrl}/api/gemini/status`, { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).ok, true);

    const modelsRes = await fetch(`${srv.baseUrl}/api/gemini/models`, { headers: authHeaders });
    assert.equal(modelsRes.status, 200);
    const modelsJson = await modelsRes.json();
    assert.equal(modelsJson.ok, true);
    assert.ok(Array.isArray(modelsJson.models) && modelsJson.models.length >= 2);

    // 4. Chat stream SSE with keep-alive heartbeat & { userId, cid, requestId } triplet
    const streamRes = await fetch(`${srv.baseUrl}/api/gemini/chat/stream`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ prompt: "Hello", requestId: "req_sse_1" }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get("content-type") || "", /text\/event-stream/);
    const sseText = await streamRes.text();
    assert.ok(sseText.includes(": keep-alive\n\n"), "SSE stream must emit keep-alive heartbeat comment");
    assert.ok(sseText.includes("event: delta\n"));
    assert.ok(sseText.includes('"userId":"user-a"'));
    assert.ok(sseText.includes('"requestId":"req_sse_1"'));
    assert.ok(sseText.includes('"cid":"cid_stream_1"'));
    assert.ok(sseText.includes("event: done\n"));

    // 5. Full M03 + M04 + M05 JSON & SSE route matrix verification
    const jsonChecks = [
      ["GET", "/api/gemini/conversations?cursor=&limit=40&q=hello"],
      ["GET", "/api/gemini/conversations/cid_100"],
      ["PATCH", "/api/gemini/conversations/cid_100", { title: "Renamed" }],
      ["POST", "/api/gemini/conversations/cid_100/pin", { pinned: true }],
      ["DELETE", "/api/gemini/conversations/cid_100"],
      ["DELETE", "/api/gemini/temp/temp_idemp_1"],
      ["DELETE", "/api/gemini/temp/temp_idemp_1"], // idempotent repeat
      ["POST", "/api/gemini/media/refresh", { cid: "cid_stream_1", mediaIds: ["m1"] }],
      ["POST", "/api/gemini/chat/stop", { requestId: "req_sse_1", cid: "cid_stream_1" }],
      ["POST", "/api/gemini/conversations/cid_stream_1/turns/0/draft", { draftIndex: 1 }],
      ["POST", "/api/gemini/conversations/cid_stream_1/turns/1/feedback", { rating: "up" }],
      ["POST", "/api/gemini/conversations/cid_stream_1/share", { mode: "internal_link" }],
      ["POST", "/api/gemini/conversations/cid_stream_1/canvas/open", { canvasId: "cv_1" }],
      ["POST", "/api/gemini/conversations/cid_stream_1/canvas/export", { format: "markdown", content: "# Hi" }],
      ["GET", "/api/gemini/nav/library?filter=image"],
      ["GET", "/api/gemini/nav/images"],
      ["GET", "/api/gemini/scheduled?status=active"],
      ["POST", "/api/gemini/scheduled", { title: "Daily Digest", prompt: "Summarize AI news" }],
      ["PATCH", "/api/gemini/scheduled/sch_1", { enabled: false }],
      ["DELETE", "/api/gemini/scheduled/sch_1"],
      ["GET", "/api/gemini/daily-brief"],
      ["POST", "/api/gemini/daily-brief/refresh", {}],
      ["GET", "/api/gemini/gems"],
      ["POST", "/api/gemini/gems", { name: "Code Coach", instructions: "Help with JS" }],
      ["PATCH", "/api/gemini/gems/gem_1", { name: "Code Coach v2" }],
      ["DELETE", "/api/gemini/gems/gem_1"],
      ["GET", "/api/gemini/saved-info"],
      ["POST", "/api/gemini/saved-info", { content: "Prefer concise answers" }],
      ["PATCH", "/api/gemini/saved-info/si_1", { content: "Prefer concise Chinese" }],
      ["DELETE", "/api/gemini/saved-info/si_1"],
      ["GET", "/api/gemini/extensions"],
      ["PATCH", "/api/gemini/extensions/ext_youtube", { enabled: true }],
      ["GET", "/api/gemini/notebooks"],
      ["POST", "/api/gemini/notebooks", { title: "Research Notes" }],
      ["POST", "/api/gemini/notebooks/nb_1/attach", { cid: "cid_stream_1", sourceIds: ["src_1"] }],
      ["POST", "/api/gemini/task/takeover", { cid: "cid_stream_1" }],
      ["POST", "/api/gemini/task/input", { cid: "cid_stream_1", type: "click", x: 120, y: 80 }],
      ["POST", "/api/gemini/task/release", { cid: "cid_stream_1" }],
      ["POST", "/api/gemini/task/release", { cid: "cid_stream_1" }], // idempotent repeat
    ];

    for (const [method, urlPath, body] of jsonChecks) {
      const res = await fetch(`${srv.baseUrl}${urlPath}`, {
        method,
        headers: authHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      assert.equal(res.status, 200, `${method} ${urlPath} expected 200, got ${res.status}`);
      const json = await res.json();
      assert.equal(json.ok, true, `${method} ${urlPath} expected ok:true`);
    }

    // 6. All remaining POST SSE endpoints
    const sseChecks = [
      ["/api/gemini/conversations/cid_stream_1/turns/0/edit", { requestId: "req_edit", prompt: "Edited" }],
      ["/api/gemini/conversations/cid_stream_1/turns/1/regenerate", { requestId: "req_regen" }],
      ["/api/gemini/conversations/cid_stream_1/turns/1/modify", { requestId: "req_mod", style: "shorter" }],
      ["/api/gemini/conversations/cid_stream_1/research/approve", { requestId: "req_res", action: "start" }],
      ["/api/gemini/conversations/cid_stream_1/canvas/sync", { requestId: "req_cv", canvasId: "cv_1", content: "new" }],
      ["/api/gemini/images/generate", { requestId: "req_img", prompt: "sunset mountain" }],
    ];
    for (const [urlPath, body] of sseChecks) {
      const res = await fetch(`${srv.baseUrl}${urlPath}`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, `POST ${urlPath} expected 200 SSE`);
      assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
      const txt = await res.text();
      assert.ok(txt.includes("event: done\n"), `POST ${urlPath} must emit done event`);
    }

    // 7. Invalid modify style fails cleanly before SSE headers (400)
    const badStyleRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_stream_1/turns/1/modify`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ style: "invalid_style_xyz" }),
    });
    assert.equal(badStyleRes.status, 400);

    // 8. Read-only GET /api/gemini/task/stream SSE emits status + lease + heartbeat and cleans up on client abort
    const taskStreamAc = new AbortController();
    const taskStreamRes = await fetch(`${srv.baseUrl}/api/gemini/task/stream?cid=cid_stream_1`, {
      headers: { Authorization: "Bearer tok-alice" },
      signal: taskStreamAc.signal,
    });
    assert.equal(taskStreamRes.status, 200);
    assert.match(taskStreamRes.headers.get("content-type") || "", /text\/event-stream/);
    const reader = taskStreamRes.body.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && (!collected.includes("event: lease") || !collected.includes(": keep-alive"))) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    taskStreamAc.abort();
    await reader.cancel().catch(() => {});
    assert.ok(collected.includes("event: status"), "task/stream must emit status event");
    assert.ok(collected.includes("event: lease"), "task/stream must emit lease event");
    assert.ok(collected.includes(": keep-alive"), "task/stream must emit keep-alive heartbeat");

    // Verify attachNotebookSource was called with notebookId & cid
    assert.ok(
      calls.some((c) => c.name === "attachNotebookSource" && c.payload.id === "nb_1" && c.payload.cid === "cid_stream_1")
    );
  } finally {
    await srv.close();
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 10: Real (Unmocked) M03 / M04 / M05 & M06A DI Interoperability Smoke
// ============================================================================

test("real unmocked M03/M04/M05 workspace routes and M06A SlotLoginManager/createAdminRouter DI interoperate cleanly", async () => {
  seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 11, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  const rt = pool.getSlotRuntime("slot-alpha");
  await rt.ensureReady();
  pool.registerConversationOwner("cid_real_1", { slotId: "slot-alpha", userId: "user-a", isTemp: false });

  // 1. Verify M06A SlotLoginManager & createAdminRouter accept real SlotPoolManager via DI
  const { SlotLoginManager } = await import("../src/slot-login-wizard.mjs");
  const { createAdminRouter } = await import("../src/admin-routes.mjs");
  const loginManager = new SlotLoginManager({
    db,
    slotPool: pool,
    getProxyUrl: () => "socks5h://127.0.0.1:10808",
  });

  const app = express();
  const authMw = makeTestAuthMiddleware();
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: authMw,
      sseHeartbeatIntervalMs: 50,
    })
  );
  app.use(
    createAdminRouter({
      db,
      slotPool: pool,
      loginManager,
      requireAuth: authMw,
      testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 9, httpStatus: 204 }),
      cacheBaseDir: TMP_SHM_DIR,
    })
  );

  const srv = await startTestServer(app);
  const aliceHeaders = { Authorization: "Bearer tok-alice", "Content-Type": "application/json" };
  const adminHeaders = { Authorization: "Bearer tok-admin", "Content-Type": "application/json" };

  try {
    // M06A admin overview backed by real M06B slotPool.getAdminOverview() & listSlotStatuses()
    const ovRes = await fetch(`${srv.baseUrl}/api/admin/overview`, { headers: adminHeaders });
    assert.equal(ovRes.status, 200);
    const ovJson = await ovRes.json();
    assert.equal(ovJson.ok, true);
    assert.equal(ovJson.slotsCount, 2);
    assert.equal(ovJson.relayMode, "local-10808-stream");

    // Real M03 disposeTempChat (idempotent 200 { ok: true, disposed: true })
    rt.markTempSession("temp_real_m03_1");
    const d1 = await fetch(`${srv.baseUrl}/api/gemini/temp/temp_real_m03_1`, {
      method: "DELETE",
      headers: aliceHeaders,
    });
    assert.equal(d1.status, 200);
    const d1Json = await d1.json();
    assert.equal(d1Json.ok, true);
    assert.equal(d1Json.disposed, true);

    const d2 = await fetch(`${srv.baseUrl}/api/gemini/temp/temp_real_m03_1`, {
      method: "DELETE",
      headers: aliceHeaders,
    });
    assert.equal(d2.status, 200);
    assert.equal((await d2.json()).disposed, true);

    // Real M04 stopGeneration (strictly idempotent 200)
    const stopRes = await fetch(`${srv.baseUrl}/api/gemini/chat/stop`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ requestId: "req_real_nonexistent", cid: "cid_real_1" }),
    });
    assert.equal(stopRes.status, 200);
    assert.equal((await stopRes.json()).stopped, true);

    // Real M04 exportCanvas (markdown format with direct content)
    const expRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_real_1/canvas/export`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({
        canvasId: "cv_real_1",
        title: "Architecture",
        format: "markdown",
        content: "# Architecture\n\nPure 10808 streaming.",
      }),
    });
    assert.equal(expRes.status, 200);
    const expJson = await expRes.json();
    assert.equal(expJson.ok, true);
    assert.match(expJson.content || "", /Pure 10808 streaming/);

    // Real M04 createShareLink (internal_link)
    const shareRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_real_1/share`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ mode: "internal_link" }),
    });
    assert.equal(shareRes.status, 200);
    const shareJson = await shareRes.json();
    assert.equal(shareJson.ok, true);
    assert.equal(shareJson.mode, "internal_link");

    // Real M05 Task takeover -> forwardTaskInput -> idempotent releaseTask
    const tkRes = await fetch(`${srv.baseUrl}/api/gemini/task/takeover`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ cid: "cid_real_1" }),
    });
    assert.equal(tkRes.status, 200);
    assert.equal((await tkRes.json()).takeoverActive, true);

    const inpRes = await fetch(`${srv.baseUrl}/api/gemini/task/input`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ cid: "cid_real_1", type: "click", x: 100, y: 200 }),
    });
    assert.equal(inpRes.status, 200);
    assert.equal(fakeBrowser.mouseEvents.some((e) => e.type === "click"), true);

    const rel1 = await fetch(`${srv.baseUrl}/api/gemini/task/release`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ cid: "cid_real_1" }),
    });
    assert.equal(rel1.status, 200);
    assert.equal((await rel1.json()).released, true);

    const rel2 = await fetch(`${srv.baseUrl}/api/gemini/task/release`, {
      method: "POST",
      headers: aliceHeaders,
      body: JSON.stringify({ cid: "cid_real_1" }),
    });
    assert.equal(rel2.status, 200);
    assert.equal((await rel2.json()).alreadyReleased, true);
  } finally {
    await loginManager.stopAll().catch(() => {});
    await srv.close();
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 11 (G2): Single-Flight 60s Cookie Snapshot Across All 8 Google Root Domains
// ============================================================================

test("60s cookie snapshot deduplicates concurrent refreshes (single-flight), covers all 8 Google root domains with strict domain scoping, and returns empty when locked/disposed", async () => {
  seedIsolatedFixture();

  let fakeNow = 1_700_000_000_000;
  let cookiesCalls = 0;
  let capturedSnapshotUrls = [];
  let releaseCookiesRead;

  const domainScopedCookies = [
    { name: "__Secure-1PSID", value: "google-psid-val", domain: ".google.com", path: "/", secure: true },
    { name: "GUC_TOK", value: "guc-val", domain: ".googleusercontent.com", path: "/", secure: true },
    { name: "GGPHT_TOK", value: "ggpht-val", domain: ".ggpht.com", path: "/", secure: true },
    { name: "GSTATIC_TOK", value: "gstatic-val", domain: ".gstatic.com", path: "/", secure: true },
    { name: "GVT1_TOK", value: "gvt1-val", domain: ".gvt1.com", path: "/", secure: true },
    { name: "YT_TOK", value: "yt-val", domain: ".youtube.com", path: "/", secure: true },
    { name: "YTIMG_TOK", value: "ytimg-val", domain: ".ytimg.com", path: "/", secure: true },
    { name: "GAPI_TOK", value: "gapi-val", domain: ".googleapis.com", path: "/", secure: true },
  ];

  const baseFake = createFakeBrowserContext({ cookies: domainScopedCookies });
  baseFake.context.cookies = async (urls) => {
    cookiesCalls += 1;
    capturedSnapshotUrls = Array.isArray(urls) ? [...urls] : [];
    if (releaseCookiesRead) {
      await new Promise((resolve) => {
        const done = releaseCookiesRead;
        releaseCookiesRead = null;
        done(resolve);
      });
    }
    return domainScopedCookies;
  };

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    nowFn: () => fakeNow,
    cookieTtlMs: 60_000,
    launchContextFn: async () => baseFake.context,
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  try {
    const rt = pool.getSlotRuntime("slot-alpha");
    await rt.ensureReady();

    // Verify all 8 Google allowlist root domains are requested during snapshot capture
    const expectedRoots = [
      "google.com",
      "googleusercontent.com",
      "ggpht.com",
      "gstatic.com",
      "gvt1.com",
      "youtube.com",
      "ytimg.com",
      "googleapis.com",
    ];
    for (const root of expectedRoots) {
      assert.ok(
        capturedSnapshotUrls.some((u) => {
          const host = new URL(u).hostname.toLowerCase();
          return host === root || host.endsWith(`.${root}`);
        }),
        `COOKIE_SNAPSHOT_URLS must cover Google allowlist root domain ${root}`
      );
    }

    // Expire snapshot and fire 8 concurrent lookups -> context.cookies() MUST run strictly ONCE
    fakeNow += 65_000;
    const beforeConcurrent = cookiesCalls;
    let unblockRefresh;
    releaseCookiesRead = (resolve) => {
      unblockRefresh = resolve;
    };

    const targets = [
      "https://gemini.google.com/app",
      "https://lh3.googleusercontent.com/media/img.png",
      "https://yt3.ggpht.com/avatar.jpg",
      "https://www.gstatic.com/ui/icon.svg",
      "https://edgedl.me.gvt1.com/asset/clip.mp4",
      "https://www.youtube.com/watch?v=demo",
      "https://i.ytimg.com/vi/demo/hqdefault.jpg",
      "https://storage.googleapis.com/media/file.wav",
    ];
    const pending = Promise.all(targets.map((url) => rt.getGoogleCookieHeader(url)));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(cookiesCalls, beforeConcurrent + 1, "Concurrent expired lookups must coalesce into a single CDP cookies() call");
    unblockRefresh?.();
    const results = await pending;
    assert.equal(cookiesCalls, beforeConcurrent + 1, "Single-flight refresh must not trigger redundant cookies() calls");

    // Verify strict domain scoping: .google.com auth cookie matches google/googleusercontent/ggpht only,
    // NEVER leaks to youtube.com / ytimg.com / gstatic.com / gvt1.com / googleapis.com
    assert.match(results[0], /__Secure-1PSID=google-psid-val/);
    assert.match(results[1], /__Secure-1PSID=google-psid-val/);
    assert.match(results[1], /GUC_TOK=guc-val/);
    assert.match(results[2], /__Secure-1PSID=google-psid-val/);
    assert.match(results[2], /GGPHT_TOK=ggpht-val/);

    assert.match(results[3], /GSTATIC_TOK=gstatic-val/);
    assert.doesNotMatch(results[3], /__Secure-1PSID=/, ".google.com auth cookie must not leak to gstatic.com");

    assert.match(results[4], /GVT1_TOK=gvt1-val/);
    assert.doesNotMatch(results[4], /__Secure-1PSID=/, ".google.com auth cookie must not leak to gvt1.com");

    assert.match(results[5], /YT_TOK=yt-val/);
    assert.doesNotMatch(results[5], /__Secure-1PSID=/, ".google.com auth cookie must not leak to youtube.com");

    assert.match(results[6], /YTIMG_TOK=ytimg-val/);
    assert.doesNotMatch(results[6], /__Secure-1PSID=/, ".google.com auth cookie must not leak to ytimg.com");

    assert.match(results[7], /GAPI_TOK=gapi-val/);
    assert.doesNotMatch(results[7], /__Secure-1PSID=/, ".google.com auth cookie must not leak to googleapis.com");

    // Suspended / login-locked slot must short-circuit to empty cookie string
    rt._loginLocked = true;
    assert.equal(await rt.getGoogleCookieHeader("https://gemini.google.com/app"), "");
    rt._loginLocked = false;
  } finally {
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 12 (G1): canvas/export Forwards userId (Including Real M04 Empty-Content Fallback Under Task Lease)
// ============================================================================

test("POST /conversations/:cid/canvas/export forwards userId and honors Task takeover lease in real M04 empty-content fallback", async () => {
  seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();

  // Stub page.evaluate so real M04 openCanvas clickCanvasChipIfNeeded + extractOpenCanvasPanel succeed cleanly
  let evalStep = 0;
  fakeBrowser.page.url = () => "https://gemini.google.com/app/cid_export_lease";
  fakeBrowser.page.waitForFunction = async () => {};
  fakeBrowser.page.evaluate = async () => {
    evalStep += 1;
    if (evalStep % 2 === 1) {
      return { ok: true, alreadyOpen: true };
    }
    return {
      canvasId: "cv_lease_1",
      title: "Lease Export Doc",
      language: "markdown",
      kind: "document",
      content: "# Exported Under Lease\n\nVerified userId forwarding.",
      isInteractive: false,
    };
  };

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  const rt = pool.getSlotRuntime("slot-alpha");
  await rt.ensureReady();
  pool.registerConversationOwner("cid_export_spy", { slotId: "slot-alpha", userId: "user-a", isTemp: false });
  pool.registerConversationOwner("cid_export_lease", { slotId: "slot-alpha", userId: "user-a", isTemp: false });
  pool.registerConversationOwner("cid_alice2_own", { slotId: "slot-alpha", userId: "user-a2", isTemp: false });

  // First verify spy-based userId forwarding
  let capturedExportOpts = null;
  const spyApp = express();
  spyApp.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
      chatActionsMod: {
        exportCanvas: async (_rt, opts) => {
          capturedExportOpts = opts;
          return { cid: opts.cid, format: opts.format, filename: "doc.md", content: "# Spy" };
        },
      },
    })
  );

  // Second verify real unmocked M04 exportCanvas empty-content fallback under active Task lease
  const realApp = express();
  realApp.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
    })
  );

  const spySrv = await startTestServer(spyApp);
  const realSrv = await startTestServer(realApp);

  try {
    const spyRes = await fetch(`${spySrv.baseUrl}/api/gemini/conversations/cid_export_spy/canvas/export`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ canvasId: "cv_spy", format: "markdown", content: "# Spy" }),
    });
    assert.equal(spyRes.status, 200);
    assert.equal(capturedExportOpts?.userId, "user-a", "exportCanvas must receive userId: ctx.userId");

    // User A acquires Task takeover lease on cid_export_lease
    rt.acquireTaskLease("user-a", "cid_export_lease", 60_000);

    // Lease holder (user-a) exporting with empty content triggers real M04 openCanvas fallback and SUCCEEDS
    const holderRes = await fetch(`${realSrv.baseUrl}/api/gemini/conversations/cid_export_lease/canvas/export`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ canvasId: "cv_lease_1", title: "Lease Export Doc", format: "markdown" }),
    });
    assert.equal(holderRes.status, 200, "Task lease holder must be allowed to exportCanvas via openCanvas fallback");
    const holderJson = await holderRes.json();
    assert.equal(holderJson.ok, true);
    assert.match(holderJson.content || "", /Verified userId forwarding/);

    // Non-holder on same slot (user-a2) exporting their own conversation with empty content must be frozen (409 UPSTREAM_BUSY)
    const nonHolderRes = await fetch(`${realSrv.baseUrl}/api/gemini/conversations/cid_alice2_own/canvas/export`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice2", "Content-Type": "application/json" },
      body: JSON.stringify({ canvasId: "cv_lease_1", title: "Lease Export Doc", format: "markdown" }),
    });
    assert.equal(nonHolderRes.status, 409, "Non-holder openCanvas fallback under Task takeover must return 409");
    assert.equal((await nonHolderRes.json()).code, "UPSTREAM_BUSY");
  } finally {
    rt.releaseTaskLease("user-a", "cid_export_lease", true);
    await spySrv.close();
    await realSrv.close();
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 13 (G3a + G3b): Standalone Auto-Mounted uploadStreamRelay & Pre-JSON Cross-Slot 403
// ============================================================================

test("standalone createWorkspaceRouter auto-mounts uploadStreamRelay before 2mb JSON parser and rejects cross-slot overrides on upload/media routes", async () => {
  const { secret } = seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  const rt = pool.getSlotRuntime("slot-alpha");
  await rt.ensureReady();

  // Deliberately omit both uploadStreamRelay and mediaStreamRelay -> both must auto-mount!
  const app = express();
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
    })
  );

  const srv = await startTestServer(app);
  try {
    // 1. Auto-mounted POST /api/gemini/upload/stream handles request BEFORE express.json({ limit: "2mb" }):
    //    Sending invalid JSON with Content-Type: application/json + invalid X-Upload-Id MUST hit M01 uploadStreamRelay
    //    (400 UNSUPPORTED_FILE "无效的上传任务标识"), NOT express.json (400 FORBIDDEN) and NOT 404 NOT_FOUND.
    const preJsonUploadRes = await fetch(`${srv.baseUrl}/api/gemini/upload/stream`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-alice",
        "Content-Type": "application/json",
        "X-Upload-Id": "bad upload id!!",
        "X-File-Size": "12",
      },
      body: "{not-json-at-all",
    });
    assert.equal(preJsonUploadRes.status, 400, "Auto-mounted uploadStreamRelay must handle POST /upload/stream before express.json");
    const preJsonUploadJson = await preJsonUploadRes.json();
    assert.equal(preJsonUploadJson.ok, false);
    assert.equal(preJsonUploadJson.code, "UNSUPPORTED_FILE");
    assert.match(preJsonUploadJson.error || "", /上传任务标识/);

    // 2. Auto-mounted DELETE /api/gemini/upload/:uploadId reaches uploadStreamRelay (404 NOT_FOUND for unknown uploadId)
    const delUnknownRes = await fetch(`${srv.baseUrl}/api/gemini/upload/upl_does_not_exist`, {
      method: "DELETE",
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(delUnknownRes.status, 404);
    const delUnknownJson = await delUnknownRes.json();
    assert.equal(delUnknownJson.code, "NOT_FOUND");
    assert.match(delUnknownJson.error || "", /上传任务/);

    // 3. Cross-slot override via X-Slot-Id header or ?slotId= query param on pre-JSON upload & media routes -> 403 FORBIDDEN
    const bobMediaToken = signMediaToken({
      userId: "user-b",
      slotId: "slot-beta",
      url: "https://lh3.googleusercontent.com/media/bob.png",
      kind: "image",
      secretHex: secret,
    });

    const uploadCrossHeader = await fetch(`${srv.baseUrl}/api/gemini/upload/stream`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-bob",
        "X-Slot-Id": "slot-alpha",
        "Content-Type": "application/octet-stream",
        "X-Upload-Id": "upl_cross_1",
        "X-File-Name": "evil.bin",
        "X-File-Mime": "application/octet-stream",
        "X-File-Size": "3",
      },
      body: Buffer.from("abc"),
    });
    assert.equal(uploadCrossHeader.status, 403, "X-Slot-Id cross-slot override on upload/stream must return 403");
    assert.equal((await uploadCrossHeader.json()).code, "FORBIDDEN");

    const uploadCrossQuery = await fetch(`${srv.baseUrl}/api/gemini/upload/upl_cross_1?slotId=slot-alpha`, {
      method: "DELETE",
      headers: { Authorization: "Bearer tok-bob" },
    });
    assert.equal(uploadCrossQuery.status, 403, "?slotId= cross-slot override on DELETE upload must return 403");
    assert.equal((await uploadCrossQuery.json()).code, "FORBIDDEN");

    const mediaCrossHeader = await fetch(`${srv.baseUrl}/api/gemini/media/${bobMediaToken.token}`, {
      headers: {
        Authorization: "Bearer tok-bob",
        "X-Slot-Id": "slot-alpha",
      },
    });
    assert.equal(mediaCrossHeader.status, 403, "X-Slot-Id cross-slot override on media/:token must return 403");
    assert.equal((await mediaCrossHeader.json()).code, "FORBIDDEN");

    const mediaCrossQuery = await fetch(`${srv.baseUrl}/api/gemini/media/${bobMediaToken.token}?slotId=slot-alpha`, {
      headers: { Authorization: "Bearer tok-bob" },
    });
    assert.equal(mediaCrossQuery.status, 403, "?slotId= cross-slot override on media/:token must return 403");
    assert.equal((await mediaCrossQuery.json()).code, "FORBIDDEN");
  } finally {
    await srv.close();
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 14 (G3c): POST /api/gemini/task/release text/plain sendBeacon Support
// ============================================================================

test("POST /api/gemini/task/release supports text/plain sendBeacon JSON payloads, idempotency, cross-slot guard, and 16 KiB bound", async () => {
  seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();
  const taskCtrl = createTaskBrowserController({ heartbeatIntervalMs: 50, fallbackCaptureIntervalMs: 50 });

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    reclaimProfileLockFn: async () => ({ killed: [] }),
    taskBrowser: taskCtrl,
  });

  const rt = pool.getSlotRuntime("slot-alpha");
  await rt.ensureReady();

  const app = express();
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
      taskBrowserMod: taskCtrl,
    })
  );

  const srv = await startTestServer(app);
  try {
    pool.registerConversationOwner("cid_beacon_1", { slotId: "slot-alpha", userId: "user-a", isTemp: false });
    // 1. Acquire active Task lease for user-a
    const tkRes = await fetch(`${srv.baseUrl}/api/gemini/task/takeover`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ cid: "cid_beacon_1" }),
    });
    assert.equal(tkRes.status, 200);
    assert.equal(rt.getTaskLease()?.cid, "cid_beacon_1");

    // 2. Release via text/plain;charset=UTF-8 (navigator.sendBeacon string fallback)
    const relBeacon1 = await fetch(`${srv.baseUrl}/api/gemini/task/release`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-alice",
        "Content-Type": "text/plain;charset=UTF-8",
      },
      body: JSON.stringify({ cid: "cid_beacon_1", reason: "pagehide" }),
    });
    assert.equal(relBeacon1.status, 200);
    const relBeacon1Json = await relBeacon1.json();
    assert.equal(relBeacon1Json.ok, true);
    assert.equal(relBeacon1Json.released, true);
    assert.equal(relBeacon1Json.alreadyReleased, false);
    assert.equal(relBeacon1Json.cid, "cid_beacon_1");
    assert.equal(rt.getTaskLease(), null, "Task lease must be cleared by text/plain sendBeacon release");

    // 3. Repeated text/plain beacon release is strictly idempotent (200 alreadyReleased: true)
    const relBeacon2 = await fetch(`${srv.baseUrl}/api/gemini/task/release`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-alice",
        "Content-Type": "text/plain;charset=UTF-8",
      },
      body: JSON.stringify({ cid: "cid_beacon_1" }),
    });
    assert.equal(relBeacon2.status, 200);
    const relBeacon2Json = await relBeacon2.json();
    assert.equal(relBeacon2Json.ok, true);
    assert.equal(relBeacon2Json.released, true);
    assert.equal(relBeacon2Json.alreadyReleased, true);

    // 4. Cross-slot slotId inside text/plain JSON payload still rejected with 403 FORBIDDEN
    const crossBeacon = await fetch(`${srv.baseUrl}/api/gemini/task/release`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-bob",
        "Content-Type": "text/plain;charset=UTF-8",
      },
      body: JSON.stringify({ cid: "cid_beacon_1", slotId: "slot-alpha" }),
    });
    assert.equal(crossBeacon.status, 403);
    assert.equal((await crossBeacon.json()).code, "FORBIDDEN");

    // 5. Oversized (>16 KiB) text/plain payload rejected with 413 UNSUPPORTED_FILE
    const hugeBeacon = await fetch(`${srv.baseUrl}/api/gemini/task/release`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-alice",
        "Content-Type": "text/plain;charset=UTF-8",
      },
      body: "x".repeat(20 * 1024),
    });
    assert.equal(hugeBeacon.status, 413);
    assert.equal((await hugeBeacon.json()).code, "UNSUPPORTED_FILE");
  } finally {
    await srv.close();
    await pool.shutdownAll();
  }
});


// ============================================================================
// TEST 15: Same-Slot Multi-Account Persistent SQLite CID Ownership & Privacy Isolation
// ============================================================================

test("same-slot website accounts (alice & alice2 on slot-alpha) strictly isolate conversation IDs in SQLite across restarts without storing chat content", async () => {
  seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();

  const pool1 = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  const makeAppForPool = (poolInstance) => {
    const a = express();
    a.use(
      createWorkspaceRouter({
        db,
        slotPool: poolInstance,
        requireAuth: makeTestAuthMiddleware(),
        sseHeartbeatIntervalMs: 50,
        conversationsMod: {
          listConversations: async () => ({
            items: [
              { cid: "e3c4614557b430d2", title: "Alice Secret Project", pinned: false },
              { cid: "f9b8123400112233", title: "Alice2 Private Chat", pinned: false },
              { cid: "unowned_google_99", title: "External Unbound Chat", pinned: false },
            ],
            pinnedItems: [{ cid: "e3c4614557b430d2", title: "Alice Secret Project", pinned: true }],
            nextCursor: null,
            hasMore: false,
          }),
          getConversation: async (_r, { cid }) => ({ cid, title: "Loaded", turns: [] }),
          renameConversation: async (_r, { cid, title }) => ({ cid, title }),
          pinConversation: async (_r, { cid, pinned }) => ({ cid, pinned }),
          deleteConversation: async (_r, { cid }) => ({ cid, deleted: true }),
          disposeTempChat: async (_r, { tempId }) => ({ tempId, disposed: true }),
          refreshMediaTokens: async (_r, { cid }) => ({ cid, items: [] }),
        },
        chatActionsMod: {
          streamChatMessage: async (_r, opts, emit) => {
            const mintedCid = opts.userId === "user-a" ? "e3c4614557b430d2" : "f9b8123400112233";
            emit("delta", { cid: mintedCid, delta: "Top secret reply that must never hit disk" });
            emit("done", { cid: mintedCid, stopped: false });
            return { cid: mintedCid };
          },
          stopGeneration: async () => ({ stopped: true }),
          editUserTurn: async (_r, opts, emit) => emit("done", { cid: opts.cid }),
          regenerateTurn: async (_r, opts, emit) => emit("done", { cid: opts.cid }),
          switchDraft: async (_r, opts) => ({ cid: opts.cid }),
          modifyResponse: async (_r, opts, emit) => emit("done", { cid: opts.cid }),
          submitFeedback: async (_r, opts) => ({ cid: opts.cid }),
          createShareLink: async (_r, opts) => ({ cid: opts.cid, shareUrl: "https://x" }),
          openCanvas: async (_r, opts) => ({ cid: opts.cid }),
          syncCanvasEdit: async (_r, opts, emit) => emit("done", { cid: opts.cid }),
          exportCanvas: async (_r, opts) => ({ cid: opts.cid, content: "# ok" }),
          approveDeepResearch: async (_r, opts, emit) => emit("done", { cid: opts.cid }),
          confirmTurnAction: async (_r, opts, emit) => emit("done", { cid: opts.cid }),
        },
        workspaceFeaturesMod: {
          getLibrary: async () => ({
            items: [
              { id: "lib_a", cid: "e3c4614557b430d2", title: "Alice Doc" },
              { id: "lib_b", cid: "f9b8123400112233", title: "Alice2 Doc" },
            ],
          }),
          getImagesStudio: async () => ({
            items: [
              { mediaId: "img_a", cid: "e3c4614557b430d2" },
              { mediaId: "img_b", cid: "f9b8123400112233" },
            ],
          }),
        },
      })
    );
    return a;
  };

  const srv1 = await startTestServer(makeAppForPool(pool1));
  let pool2 = null;
  let srv2 = null;

  try {
    // 1. Before creating any chat, alice2 sees ZERO conversations & ZERO library items from the shared slot!
    const initListB = await fetch(`${srv1.baseUrl}/api/gemini/conversations`, {
      headers: { Authorization: "Bearer tok-alice2" },
    });
    assert.equal(initListB.status, 200);
    const initJsonB = await initListB.json();
    assert.deepEqual(initJsonB.items, []);
    assert.deepEqual(initJsonB.ownedCids, []);

    // 2. Alice creates conversation e3c4614557b430d2 via chat/stream
    const chatA = await fetch(`${srv1.baseUrl}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Alice private prompt", requestId: "req_iso_a" }),
    });
    assert.equal(chatA.status, 200);
    await chatA.text();

    // 3. Alice2 creates conversation f9b8123400112233 on the SAME Google slot (slot-alpha)
    const chatB = await fetch(`${srv1.baseUrl}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice2", "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Alice2 private prompt", requestId: "req_iso_b" }),
    });
    assert.equal(chatB.status, 200);
    await chatB.text();

    // 4. Verify SQLite stores ONLY IDs (slot_id, cid, user_id, timestamps) and ZERO chat text!
    const dbRows = db.prepare("SELECT * FROM user_conversations ORDER BY cid ASC").all();
    assert.equal(dbRows.length, 2);
    const serializedRows = JSON.stringify(dbRows);
    assert.doesNotMatch(serializedRows, /Alice private prompt|Top secret reply|Alice Secret Project/);

    // 5. Shut down pool1 & srv1, then boot a fresh pool2 to prove SQLite persistence across restarts!
    await srv1.close();
    await pool1.shutdownAll();

    pool2 = createSlotPool({
      db,
      cacheBaseDir: TMP_SHM_DIR,
      launchContextFn: async () => fakeBrowser.context,
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    srv2 = await startTestServer(makeAppForPool(pool2));

    // 6. Alice sees ONLY e3c4614557b430d2; Alice2 sees ONLY f9b8123400112233; neither sees unowned_google_99!
    const listA = await (
      await fetch(`${srv2.baseUrl}/api/gemini/conversations`, {
        headers: { Authorization: "Bearer tok-alice" },
      })
    ).json();
    assert.deepEqual(listA.items.map((x) => x.cid), ["e3c4614557b430d2"]);
    assert.deepEqual(listA.pinnedItems.map((x) => x.cid), ["e3c4614557b430d2"]);
    assert.deepEqual(listA.ownedCids, ["e3c4614557b430d2"]);

    const listB = await (
      await fetch(`${srv2.baseUrl}/api/gemini/conversations`, {
        headers: { Authorization: "Bearer tok-alice2" },
      })
    ).json();
    assert.deepEqual(listB.items.map((x) => x.cid), ["f9b8123400112233"]);
    assert.deepEqual(listB.pinnedItems, []);
    assert.deepEqual(listB.ownedCids, ["f9b8123400112233"]);

    // 7. Library & Images Studio also isolate per-account CIDs on the shared slot
    const libB = await (
      await fetch(`${srv2.baseUrl}/api/gemini/nav/library`, {
        headers: { Authorization: "Bearer tok-alice2" },
      })
    ).json();
    assert.deepEqual(libB.items.map((x) => x.id), ["lib_b"]);

    // 8. Alice2 attempting ANY read/write/stream on Alice's e3c4614557b430d2 OR unowned_google_99 -> 403 FORBIDDEN!
    for (const blockedReq of [
      ["GET", "/api/gemini/conversations/e3c4614557b430d2"],
      ["GET", "/api/gemini/conversations/unowned_google_99"],
      ["PATCH", "/api/gemini/conversations/e3c4614557b430d2", { title: "steal" }],
      ["POST", "/api/gemini/conversations/e3c4614557b430d2/pin", { pinned: false }],
      ["DELETE", "/api/gemini/conversations/e3c4614557b430d2"],
      ["POST", "/api/gemini/chat/stream", { cid: "e3c4614557b430d2", prompt: "inject" }],
      ["POST", "/api/gemini/conversations/e3c4614557b430d2/turns/0/edit", { prompt: "inject" }],
      ["POST", "/api/gemini/conversations/e3c4614557b430d2/turns/1/confirm-action", { decision: "allow" }],
      ["GET", "/api/gemini/task/stream?cid=e3c4614557b430d2"],
    ]) {
      const [method, urlPath, body] = blockedReq;
      const r = await fetch(`${srv2.baseUrl}${urlPath}`, {
        method,
        headers: {
          Authorization: "Bearer tok-alice2",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(r.status, 403, `Alice2 must get 403 on ${method} ${urlPath}`);
    }

    // 9. Alice can still read & delete her own conversation, which removes it from SQLite
    const getOwnA = await fetch(`${srv2.baseUrl}/api/gemini/conversations/e3c4614557b430d2`, {
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(getOwnA.status, 200);

    const delOwnA = await fetch(`${srv2.baseUrl}/api/gemini/conversations/e3c4614557b430d2`, {
      method: "DELETE",
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(delOwnA.status, 200);
    assert.deepEqual(pool2.listUserConversationIds("user-a", "slot-alpha"), []);
  } finally {
    await srv1.close().catch(() => {});
    await pool1.shutdownAll().catch(() => {});
    if (srv2) await srv2.close().catch(() => {});
    if (pool2) await pool2.shutdownAll().catch(() => {});
  }
});

test("Pending stream job visibility in GET /conversations, resolvedJobs upgrade, /chat/stream/:reqId/status isolation, and __pending__ stop", async () => {
  seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();
  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    reclaimProfileLockFn: async () => ({ killed: [] }),
    strictCidIsolation: false,
  });

  let emitCidNow = null;
  let finishJobNow = null;
  const stoppedCalls = [];

  const app = express();
  app.use(express.json());
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
      sseHeartbeatIntervalMs: 30,
      conversationsMod: {
        listConversations: async () => ({
          items: [{ cid: "old_cid_1", id: "old_cid_1", title: "已有会话", pinned: false }],
          pinnedItems: [{ cid: "pin_cid_1", id: "pin_cid_1", title: "置顶会话", pinned: true }],
          hasMore: false,
          nextCursor: null,
        }),
        getConversation: async (_r, opts) => ({
          cid: opts.cid,
          title: "详情",
          turns: [{ turnIndex: 0, role: "user", markdown: "hi" }, { turnIndex: 1, role: "model", markdown: "ok" }],
        }),
      },
      chatActionsMod: {
        streamChatMessage: async (_r, opts, emit) => {
          emit("status", { phase: "submitting", message: "正在提交…" });
          const assignedCid = await new Promise((resolve) => {
            emitCidNow = resolve;
          });
          emit("delta", { cid: assignedCid, delta: "正在生成冒泡排序…" });
          await new Promise((resolve) => {
            finishJobNow = resolve;
          });
          emit("done", { cid: assignedCid, turn: { role: "model", markdown: "冒泡排序完成" } });
          return { cid: assignedCid, turn: { role: "model", markdown: "冒泡排序完成" }, stopped: false };
        },
        stopGeneration: async (_r, opts) => {
          stoppedCalls.push(opts);
          return { stopped: true, cid: opts.cid || "" };
        },
      },
    })
  );

  const srv = await startTestServer(app);
  try {
    // 1. Start a new Task stream (no cid yet!) and immediately abort client socket as if user switched window
    const clientAbort = new AbortController();
    const streamPromise = fetch(`${srv.baseUrl}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req_pending_live_1",
        prompt: "帮我查询资料写一个冒泡排序",
        mode: "task",
        model: "neon",
      }),
      signal: clientAbort.signal,
    }).catch(() => null);

    // Wait briefly until server registered streamJob (still cid === "")
    await new Promise((r) => setTimeout(r, 60));
    clientAbort.abort();
    await streamPromise;

    // 2. GET /conversations must surface __pending__req_pending_live_1 while job has no cid yet
    const listPending = await (
      await fetch(`${srv.baseUrl}/api/gemini/conversations`, {
        headers: { Authorization: "Bearer tok-alice" },
      })
    ).json();
    const pendingRow = listPending.items.find((it) => it.cid === "__pending__req_pending_live_1");
    assert.ok(pendingRow, "Pending pre-cid job must be visible in GET /conversations");
    assert.equal(pendingRow.isGenerating, true);
    assert.equal(pendingRow.isPending, true);
    assert.equal(pendingRow.mode, "task");
    assert.equal(pendingRow.model, "neon");

    // 3. GET /chat/stream/:reqId/status returns cid="" & isGenerating=true for owner, 403 for other user, 404 for unknown
    const statusPending = await (
      await fetch(`${srv.baseUrl}/api/gemini/chat/stream/req_pending_live_1/status`, {
        headers: { Authorization: "Bearer tok-alice" },
      })
    ).json();
    assert.equal(statusPending.ok, true);
    assert.equal(statusPending.cid, "");
    assert.equal(statusPending.isGenerating, true);
    assert.equal(statusPending.mode, "task");
    assert.equal(statusPending.model, "neon");

    const statusForbidden = await fetch(`${srv.baseUrl}/api/gemini/chat/stream/req_pending_live_1/status`, {
      headers: { Authorization: "Bearer tok-alice2" },
    });
    assert.equal(statusForbidden.status, 403);

    const statusMissing = await fetch(`${srv.baseUrl}/api/gemini/chat/stream/req_does_not_exist/status`, {
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(statusMissing.status, 404);

    // 4. Once Gemini assigns real cid, /status AND GET /conversations resolvedJobs immediately expose it!
    emitCidNow("real_bubble_cid_42");
    await new Promise((r) => setTimeout(r, 40));

    const statusResolved = await (
      await fetch(`${srv.baseUrl}/api/gemini/chat/stream/req_pending_live_1/status`, {
        headers: { Authorization: "Bearer tok-alice" },
      })
    ).json();
    assert.equal(statusResolved.cid, "real_bubble_cid_42");
    assert.equal(statusResolved.isGenerating, true);

    const listResolved = await (
      await fetch(`${srv.baseUrl}/api/gemini/conversations`, {
        headers: { Authorization: "Bearer tok-alice" },
      })
    ).json();
    assert.ok(
      listResolved.resolvedJobs.some(
        (j) => j.requestId === "req_pending_live_1" && j.cid === "real_bubble_cid_42" && j.isGenerating === true
      ),
      "resolvedJobs must map req_pending_live_1 -> real_bubble_cid_42"
    );
    assert.equal(
      listResolved.items.some((it) => it.cid === "__pending__req_pending_live_1"),
      false,
      "Once cid resolves, synthetic __pending__ row must be replaced by real cid"
    );
    assert.ok(listResolved.items.some((it) => it.cid === "real_bubble_cid_42" && it.isGenerating === true));

    // 5. POST /chat/stop handles __pending__<reqId> gracefully without 400 invalid cid error
    const stopRes = await fetch(`${srv.baseUrl}/api/gemini/chat/stop`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ cid: "__pending__req_pending_live_1" }),
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stoppedCalls.length, 1);
    assert.equal(stoppedCalls[0].requestId, "req_pending_live_1");

    finishJobNow();
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    if (emitCidNow) emitCidNow("cleanup_cid");
    if (finishJobNow) finishJobNow();
    await srv.close().catch(() => {});
    await pool.shutdownAll().catch(() => {});
  }
});

test("Audit #06 & #10 & #18: 上游401区分authScope、站内分享只读放行且拦截写操作、首次启动日志不泄露强密码", async () => {
  seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();
  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 10, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  const rtAlpha = pool.getSlotRuntime("slot-alpha");
  await rtAlpha.ensureReady();
  pool.registerConversationOwner("cid_shared_10", { slotId: "slot-alpha", userId: "user-a", isTemp: false });

  let simulateUpstreamExpired = false;
  const app = express();
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
      conversationsMod: {
        listConversations: async () => {
          if (simulateUpstreamExpired) {
            const err = new Error("Redirected to accounts.google.com");
            err.status = 401;
            err.code = "SLOT_AUTH_EXPIRED";
            throw err;
          }
          return { items: [], pinnedItems: [], hasMore: false, nextCursor: "" };
        },
        getConversation: async (_r, opts) => ({
          cid: opts.cid,
          title: "Shared Thread",
          turns: [{ turnIndex: 0, role: "user", markdown: "Hello shared member" }],
        }),
        renameConversation: async (_r, opts) => ({ cid: opts.cid, title: opts.title }),
        deleteConversation: async (_r, opts) => ({ cid: opts.cid, deleted: true }),
        refreshMediaTokens: async (_r, opts) => ({
          cid: opts.cid,
          items: [{ mediaId: "m_shared", streamUrl: "/api/gemini/media/tok" }],
        }),
      },
      chatActionsMod: {
        createShareLink: async (_r, opts) => ({
          cid: opts.cid,
          mode: opts.mode,
          url: `${opts.baseUrl}/#chat/${opts.cid}`,
        }),
      },
    })
  );

  const srv = await startTestServer(app);
  try {
    // 1. Audit #06: 上游 401 必须返回 authScope === "upstream_slot"
    simulateUpstreamExpired = true;
    const up401 = await fetch(`${srv.baseUrl}/api/gemini/conversations`, {
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(up401.status, 401);
    const up401Body = await up401.json();
    assert.equal(up401Body.code, "SLOT_AUTH_EXPIRED");
    assert.equal(up401Body.authScope, "upstream_slot", "上游槽位过期必须标注 upstream_slot 而非 site");
    simulateUpstreamExpired = false;

    // 2. Audit #10: 未分享前，同槽位 alice2 与跨槽位 bob 读取 cid_shared_10 均必须 403
    const beforeShareSameSlot = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_shared_10`, {
      headers: { Authorization: "Bearer tok-alice2" },
    });
    assert.equal(beforeShareSameSlot.status, 403, "未生成站内分享前禁止同槽位他人读取");
    const beforeShareCrossSlot = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_shared_10`, {
      headers: { Authorization: "Bearer tok-bob" },
    });
    assert.equal(beforeShareCrossSlot.status, 403, "未生成站内分享前禁止跨槽位他人读取");

    // 3. 所有者 alice 生成 internal_link 后，同槽位 alice2 与跨槽位 bob 只读 GET 与 /media/refresh 均成功
    const shareRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_shared_10/share`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "internal_link" }),
    });
    assert.equal(shareRes.status, 200);

    for (const tok of ["tok-alice2", "tok-bob"]) {
      const afterShare = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_shared_10`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(afterShare.status, 200, `生成站内分享后，站内成员 (${tok}) 应可只读查看`);
      const afterShareBody = await afterShare.json();
      assert.equal(afterShareBody.readOnlyShared, true);
      assert.equal(afterShareBody.title, "Shared Thread");

      const mediaRefreshRes = await fetch(`${srv.baseUrl}/api/gemini/media/refresh`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ cid: "cid_shared_10", mediaIds: ["m_shared"] }),
      });
      assert.equal(mediaRefreshRes.status, 200, `站内分享查看者 (${tok}) 应能刷新该会话媒体令牌`);

      // 4. 即使已分享，非所有者对 PATCH / DELETE 仍必须 403
      const patchRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_shared_10`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Hijacked" }),
      });
      assert.equal(patchRes.status, 403, `站内分享必须严格只读，禁止 (${tok}) 重命名`);

      const delRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_shared_10`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(delRes.status, 403, `站内分享必须严格只读，禁止 (${tok}) 删除`);
    }

    // 5. 所有者删除会话后，站内分享自动失效
    const ownerDel = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_shared_10`, {
      method: "DELETE",
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(ownerDel.status, 200);
    const afterDelete = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_shared_10`, {
      headers: { Authorization: "Bearer tok-bob" },
    });
    assert.equal(afterDelete.status, 403, "删除原会话后站内分享权限必须自动撤销");

    // 6. Audit #18: db.mjs 使用默认用户名 + 自定义强密码初始化时，启动警告绝不打印明文强密码
    const strongSecret = "MyCustomStrongPass_998877!";
    const tmpInitDir = fs.mkdtempSync(path.join(TMP_ROOT, "db-init-sec-"));
    const { spawnSync } = await import("node:child_process");
    const dbFileUrl = new URL("../src/db.mjs", import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      ["-e", `import(${JSON.stringify(dbFileUrl)}).then(() => process.exit(0))`],
      {
        env: {
          ...process.env,
          DATA_DIR: tmpInitDir,
          ADMIN_INIT_USER: "user",
          ADMIN_INIT_PASSWORD: strongSecret,
        },
        encoding: "utf8",
      }
    );
    assert.equal(child.status, 0);
    const combinedLogs = `${child.stdout || ""}\n${child.stderr || ""}`;
    assert.ok(combinedLogs.includes("SECURITY WARNING"), "使用默认用户名仍应输出安全提醒");
    assert.equal(combinedLogs.includes(strongSecret), false, "启动日志严禁输出自定义管理员密码");
  } finally {
    await srv.close().catch(() => {});
    await pool.shutdownAll().catch(() => {});
  }
});

test("Native Gemini Remote Browser: 自动打开并仅裁剪 <vnc-viewer> canvas、偏移映射坐标、自动接管/Give back 并触发实时 conversation_sync", async () => {
  const { chromium } = await import("playwright");
  seedIsolatedFixture();

  const browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      ...(process.platform === "linux" && process.arch === "arm64" ? ["--no-zygote"] : []),
    ],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  // Serve a faithful mock of Gemini's native Computer / <vnc-viewer> / Take over / Give back / Resume DOM
  await page.route("https://gemini.google.com/app/cid_vnc_1", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html>
<html>
<head><title>微信文章风格复刻分析 - Google Gemini</title>
<style>
  body { margin: 0; font-family: sans-serif; width: 1280px; height: 800px; position: relative; }
  .sidebar { position: fixed; left: 0; top: 0; width: 220px; height: 800px; background: #eee; }
  .chat { position: fixed; left: 220px; top: 0; width: 320px; height: 800px; background: #fff; }
  computer-use-action-menu { position: fixed; right: 20px; top: 16px; }
  .remy-computer-use-menu { position: fixed; right: 20px; top: 56px; background: #fff; border: 1px solid #ccc; display: none; }
  .remy-computer-use-menu.open { display: block; }
  computer-use-panel { display: none; position: fixed; left: 560px; top: 80px; width: 680px; height: 560px; background: #fafafa; }
  computer-use-panel.open { display: block; }
  computer-use-panel.fullscreen-panel { left: 0; top: 0; width: 1280px; height: 800px; }
  vnc-viewer canvas { display: block; position: absolute; left: 40px; top: 60px; width: 600px; height: 480px; background: #1a73e8; }
  computer-use-panel.fullscreen-panel vnc-viewer canvas { left: 200px; top: 100px; width: 880px; height: 640px; }
  button[data-test-id="relinquish-control-button"] { display: none; position: fixed; right: 24px; top: 16px; width: 100px; height: 36px; }
  computer-use-panel.fullscreen-panel button[data-test-id="relinquish-control-button"] { display: inline-block; }
  button[data-test-id="stop-button"] { display: none; width: 32px; height: 32px; }
  body.generating button[data-test-id="stop-button"] { display: inline-block; }
</style>
</head>
<body>
  <div class="sidebar">Sidebar</div>
  <div class="chat">
    <user-query><p class="query-text-line">看看这篇文章</p></user-query>
    <model-response><div class="markdown">请先完成人机验证</div></model-response>
    <div id="resumed-turns"></div>
    <input-area-v2><button data-test-id="stop-button" aria-label="Stop response">Stop</button></input-area-v2>
  </div>
  <remy-plan-pill><button class="remy-plan-pill">Waiting</button></remy-plan-pill>
  <computer-use-action-menu>
    <button data-test-id="remy-combined-metadata-button" aria-label="Open remote browser and remote computer menu">Computer</button>
  </computer-use-action-menu>
  <div class="remy-computer-use-menu" role="menu">
    <button role="menuitem" id="open-rb">View remote browser</button>
  </div>
  <computer-use-panel id="cup">
    <div class="container is-remy" id="cup-inner">
      <div class="floating-container">
        <div class="iframe-container">
          <vnc-viewer>
            <div data-test-id="vnc-viewer-screen">
              <canvas id="vnc-canvas" width="600" height="480" tabindex="-1"></canvas>
            </div>
          </vnc-viewer>
        </div>
      </div>
      <div data-test-id="scrim" class="scrim">
        <button data-test-id="take-control-button">Take over task</button>
      </div>
      <button data-test-id="relinquish-control-button">Give back</button>
    </div>
  </computer-use-panel>
  <script>
    window.__canvasClicks = [];
    window.__takeoverClicked = false;
    window.__giveBackClicked = false;
    const canvas = document.getElementById("vnc-canvas");
    const ctx2d = canvas.getContext("2d");
    ctx2d.fillStyle = "#1060b8";
    ctx2d.fillRect(0, 0, 600, 480);
    canvas.addEventListener("click", (e) => {
      window.__canvasClicks.push({ clientX: Math.round(e.clientX), clientY: Math.round(e.clientY) });
    });
    document.querySelector('[data-test-id="remy-combined-metadata-button"]').addEventListener("click", () => {
      document.querySelector(".remy-computer-use-menu").classList.add("open");
    });
    document.getElementById("open-rb").addEventListener("click", () => {
      document.querySelector(".remy-computer-use-menu").classList.remove("open");
      document.getElementById("cup").classList.add("open");
    });
    document.querySelector('[data-test-id="take-control-button"]').addEventListener("click", () => {
      window.__takeoverClicked = true;
      document.getElementById("cup").classList.add("fullscreen-panel");
      document.getElementById("cup-inner").classList.add("in-control");
    });
    document.querySelector('[data-test-id="relinquish-control-button"]').addEventListener("click", () => {
      window.__giveBackClicked = true;
      document.getElementById("cup").classList.remove("fullscreen-panel");
      document.getElementById("cup-inner").classList.remove("in-control");
      document.body.classList.add("generating");
      document.querySelector(".remy-plan-pill").textContent = "Thinking";
      document.getElementById("resumed-turns").innerHTML =
        '<user-query><p class="query-text-line">Resume</p></user-query>' +
        '<model-response><div class="markdown">验证通过，已继续分析公众号文章样式！</div></model-response>';
      setTimeout(() => {
        document.body.classList.remove("generating");
        document.querySelector(".remy-plan-pill").textContent = "Complete";
      }, 900);
    });
  </script>
</body>
</html>`,
    });
  });

  await page.route("https://gemini.google.com/app/other_hello_chat", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html><body><user-query><p>你好</p></user-query><model-response><div class="markdown">你好！有什么我可以帮你的？</div></model-response></body></html>`,
    });
  });

  // Start Chrome on an unrelated plain conversation ("你好", no Computer button!) to verify auto-navigation to cid_vnc_1
  await page.goto("https://gemini.google.com/app/other_hello_chat", { waitUntil: "domcontentloaded" });

  const taskCtrl = createTaskBrowserController({ heartbeatIntervalMs: 5000 });
  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => context,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 10, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
    taskBrowser: taskCtrl,
  });
  const rt = pool.getSlotRuntime("slot-alpha");
  rt.context = context;
  rt.page = page;
  rt.getPageForCid = () => page;
  pool.registerConversationOwner("other_hello_chat", { slotId: "slot-alpha", userId: "user-a", isTemp: false });
  pool.registerConversationOwner("cid_vnc_1", { slotId: "slot-alpha", userId: "user-a", isTemp: false });

  const app = express();
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
      taskBrowserMod: taskCtrl,
      sseHeartbeatIntervalMs: 5000,
    })
  );
  const srv = await startTestServer(app);

  try {
    // 0. SECURITY BOUNDARY TEST: Plain Gemini conversation WITHOUT cloud browser MUST NEVER leak raw host browser frames or allow takeover!
    const hostGuardAbort = new AbortController();
    const guardSse = await fetch(`${srv.baseUrl}/api/gemini/task/stream?cid=other_hello_chat`, {
      headers: { Authorization: "Bearer tok-alice" },
      signal: hostGuardAbort.signal,
    });
    assert.equal(guardSse.status, 200);
    const guardReader = guardSse.body.getReader();
    const guardDec = new TextDecoder();
    let guardBuf = "";
    let sawWaitingStatus = false;
    let leakedHostFrame = false;
    const guardDeadline = Date.now() + 3000;
    while (!sawWaitingStatus && Date.now() < guardDeadline) {
      const { value, done } = await guardReader.read();
      if (done) break;
      guardBuf += guardDec.decode(value, { stream: true });
      const blocks = guardBuf.split("\n\n");
      guardBuf = blocks.pop() || "";
      for (const b of blocks) {
        if (b.includes("event: frame")) leakedHostFrame = true;
        if (b.includes("event: status")) {
          const dl = b.split("\n").find((l) => l.startsWith("data: "));
          if (dl) {
            const parsed = JSON.parse(dl.slice(6));
            if (parsed.mode === "waiting_remote_browser" && parsed.clearFrame === true) {
              sawWaitingStatus = true;
            }
          }
        }
      }
    }
    assert.equal(sawWaitingStatus, true, "无云端浏览器的 Gemini 会话必须进入 waiting_remote_browser 安全隔离态");
    assert.equal(leakedHostFrame, false, "严禁在无云端浏览器时推送宿主机 Gemini 页面画面（防越权）");

    // Takeover on raw host Gemini page MUST be hard-blocked with 409 and leave ZERO lease!
    const blockedTk = await fetch(`${srv.baseUrl}/api/gemini/task/takeover`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ cid: "other_hello_chat" }),
    });
    assert.equal(blockedTk.status, 409, "无官方云端浏览器时必须硬拦截接管请求，严禁操控宿主机谷歌账号");
    assert.equal(rt.getTaskLease(), null, "拦截接管后不得残留任何租约");

    const blockedIn = await fetch(`${srv.baseUrl}/api/gemini/task/input`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ cid: "other_hello_chat", type: "click", nx: 0.1, ny: 0.1 }),
    });
    assert.equal(blockedIn.status, 403, "未处于隔离裁剪态时输入必须返回 403");

    hostGuardAbort.abort();
    await guardReader.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 80));

    // 1. Open GET /api/gemini/task/stream?cid=cid_vnc_1 -> auto-navigates from other_hello_chat, opens Remote browser and crops ONLY <vnc-viewer> canvas (600x480)!
    const streamAbort = new AbortController();
    const sseRes = await fetch(`${srv.baseUrl}/api/gemini/task/stream?cid=cid_vnc_1`, {
      headers: { Authorization: "Bearer tok-alice" },
      signal: streamAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let firstCroppedFrame = null;
    const deadline = Date.now() + 8000;
    while (!firstCroppedFrame && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split("\n\n");
      buf = parts.pop() || "";
      for (const block of parts) {
        if (block.includes("event: frame")) {
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
          if (dataLine) {
            const parsed = JSON.parse(dataLine.slice(6));
            if (parsed.cropMode === "remote_browser") {
              firstCroppedFrame = parsed;
              break;
            }
          }
        }
      }
    }
    assert.ok(firstCroppedFrame, "必须自动打开 Gemini 原生 Remote browser 并推送裁剪后的 remote_browser 帧");
    assert.equal(firstCroppedFrame.mode, "remote_browser_clip");
    assert.equal(firstCroppedFrame.width, 600, "裁剪宽度必须精确等于 <vnc-viewer> canvas 宽度 (600)，而非整页 1280");
    assert.equal(firstCroppedFrame.height, 480, "裁剪高度必须精确等于 <vnc-viewer> canvas 高度 (480)，而非整页 800");

    // 2. POST /api/gemini/task/takeover -> automatically clicks Gemini native "Take over task" (fullscreen canvas at 200,100 880x640)
    const tkRes = await fetch(`${srv.baseUrl}/api/gemini/task/takeover`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ cid: "cid_vnc_1" }),
    });
    assert.equal(tkRes.status, 200);
    const tkBody = await tkRes.json();
    assert.equal(tkBody.nativeTakeover, true, "接管时必须自动触发 Gemini 原生 Take over task");
    assert.equal(await page.evaluate(() => window.__takeoverClicked), true);

    // 3. POST /api/gemini/task/input click at center (nx: 0.5, ny: 0.5) -> maps to (200 + 440 = 640, 100 + 320 = 420) on canvas!
    const inRes = await fetch(`${srv.baseUrl}/api/gemini/task/input`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ cid: "cid_vnc_1", type: "click", nx: 0.5, ny: 0.5 }),
    });
    assert.equal(inRes.status, 200);
    const clicks = await page.evaluate(() => window.__canvasClicks);
    assert.equal(clicks.length, 1, "点击必须精确命中原生云端浏览器 <vnc-viewer> canvas");
    assert.ok(Math.abs(clicks[0].clientX - 640) <= 2 && Math.abs(clicks[0].clientY - 420) <= 2, `Expected ~(640,420), got ${JSON.stringify(clicks[0])}`);

    // 3b. SECURITY: Host-escape browser shortcut (Ctrl+L) MUST be blocked with 403 FORBIDDEN!
    const ctrlLRes = await fetch(`${srv.baseUrl}/api/gemini/task/input`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ cid: "cid_vnc_1", type: "key", key: "l", ctrlKey: true }),
    });
    assert.equal(ctrlLRes.status, 403, "宿主机浏览器逃逸快捷键 Ctrl+L 必须返回 403 拦截");

    // 3c. SECURITY: Out-of-bounds click coordinates MUST stay strictly clamped inside <vnc-viewer> canvas!
    const oobRes = await fetch(`${srv.baseUrl}/api/gemini/task/input`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ cid: "cid_vnc_1", type: "click", x: -500, y: -500 }),
    });
    assert.equal(oobRes.status, 200);
    const clicksAfterOob = await page.evaluate(() => window.__canvasClicks);
    assert.equal(clicksAfterOob.length, 2, "越界负坐标必须被严格钳制在云端浏览器 canvas 内部，不可点击宿主机侧边栏");
    assert.ok(clicksAfterOob[1].clientX >= 200 && clicksAfterOob[1].clientY >= 100);

    // 4. POST /api/gemini/task/release (while panel open) -> automatically clicks Gemini native "Give back", triggers Resume & returns watchRequestId!
    const relRes = await fetch(`${srv.baseUrl}/api/gemini/task/release`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ cid: "cid_vnc_1", reason: "user" }),
    });
    assert.equal(relRes.status, 200);
    const relBody = await relRes.json();
    assert.equal(relBody.relinquishedNative, true, "交还 AI 继续时必须自动点击 Gemini 原生 Give back");
    assert.equal(await page.evaluate(() => window.__giveBackClicked), true);
    assert.ok(relBody.watchRequestId && relBody.watchRequestId.startsWith("watch_"), "交还后必须返回 watchRequestId 以低开销实时同步后续对话");

    // Now close task/stream (simulating user closing right panel after clicking 交还 AI 继续)
    streamAbort.abort();
    await reader.cancel().catch(() => {});

    // 5. Subscribe to GET /api/gemini/chat/stream/:watchRequestId -> receives live conversation_sync with resumed turn and finishes with done!
    const watchRes = await fetch(`${srv.baseUrl}/api/gemini/chat/stream/${encodeURIComponent(relBody.watchRequestId)}?afterSeq=0`, {
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(watchRes.status, 200);
    const watchText = await watchRes.text();
    assert.ok(watchText.includes("event: conversation_sync"), "后台监听流必须推送 conversation_sync 实时更新");
    assert.ok(watchText.includes("验证通过，已继续分析公众号文章样式"), "conversation_sync 必须包含续跑后的新回复内容");
    assert.ok(watchText.includes("event: done"), "生成结束后监听流必须自动终止并推送 done（零常驻负载）");
  } finally {
    await taskCtrl.disposeTaskBrowser("slot-alpha").catch(() => {});
    await srv.close().catch(() => {});
    await pool.shutdownAll().catch(() => {});
    await browser.close().catch(() => {});
  }
});

test("Real Chromium multi-tab concurrency: per-(slotId, cid) isolated Computer streams, concurrent takeovers, zero tab leaks, and strict hasComputerUse alignment", async () => {
  seedIsolatedFixture();
  const { chromium } = await import("playwright");
  const { getConversation } = await import("../src/slot-conversations.mjs");
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });

  const makeMockGeminiPage = ({ cid, buttonKind, canvasW, canvasH, hasComputerButton = true }) => `<!doctype html>
<html>
<head><title>Task ${cid} - Google Gemini</title><style>
  html, body { margin: 0; padding: 0; width: 1280px; height: 800px; font-family: sans-serif; }
  .top-bar { position: fixed; top: 8px; right: 16px; display: flex; gap: 8px; }
  computer-use-panel { display: none; position: fixed; left: 560px; top: 80px; width: ${canvasW}px; height: ${canvasH}px; }
  computer-use-panel.open { display: block; }
  vnc-viewer canvas { display: block; width: ${canvasW}px; height: ${canvasH}px; background: #1e293b; }
</style></head>
<body>
  <div class="top-bar">
    ${
      hasComputerButton
        ? buttonKind === "direct"
          ? `<button data-test-id="remy-computer-use-button" aria-label="Open remote browser and remote computer menu">Computer</button>`
          : `<button data-test-id="remy-combined-metadata-button" aria-label="Open remote browser">Computer</button>`
        : ""
    }
    <remy-plan-pill><button>Complete</button></remy-plan-pill>
  </div>
  <main>
    <user-query><div class="query-text">Task prompt ${cid}</div></user-query>
    <model-response><div class="markdown">Task reply ${cid}</div></model-response>
  </main>
  <input-area-v2><button data-test-id="bard-mode-menu-button">Neon</button></input-area-v2>
  <div class="remy-computer-use-menu" style="display:none;position:fixed;right:24px;top:52px;">
    <button role="menuitem" id="open-rb">View remote browser</button>
  </div>
  <computer-use-panel id="cup">
    <vnc-viewer>
      <div data-test-id="vnc-viewer-screen"><canvas id="vnc-canvas" width="${canvasW}" height="${canvasH}"></canvas></div>
    </vnc-viewer>
    <button data-test-id="take-control-button">Take over task</button>
    <button data-test-id="relinquish-control-button" style="display:none;">Give back</button>
  </computer-use-panel>
  <script>
    window.__cid = ${JSON.stringify(cid)};
    window.__clicks = [];
    window.__takeover = false;
    const cup = document.getElementById("cup");
    const canvas = document.getElementById("vnc-canvas");
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = ${JSON.stringify(canvasW === 600 ? "#0f766e" : "#4338ca")};
    ctx.fillRect(0, 0, ${canvasW}, ${canvasH});
    canvas.addEventListener("click", (ev) => window.__clicks.push({ cid: window.__cid, x: ev.clientX, y: ev.clientY }));
    const directBtn = document.querySelector('button[data-test-id="remy-computer-use-button"]');
    if (directBtn) {
      directBtn.addEventListener("click", () => {
        setTimeout(() => cup.classList.add("open"), 280);
      });
    }
    const comboBtn = document.querySelector('button[data-test-id="remy-combined-metadata-button"]');
    if (comboBtn) {
      comboBtn.addEventListener("click", () => {
        document.querySelector(".remy-computer-use-menu").style.display = "block";
      });
    }
    document.getElementById("open-rb").addEventListener("click", () => {
      document.querySelector(".remy-computer-use-menu").style.display = "none";
      cup.classList.add("open");
    });
    document.querySelector('button[data-test-id="take-control-button"]').addEventListener("click", () => {
      window.__takeover = true;
      cup.classList.add("in-control");
      document.querySelector('button[data-test-id="relinquish-control-button"]').style.display = "inline-block";
    });
    document.querySelector('button[data-test-id="relinquish-control-button"]').addEventListener("click", () => {
      window.__takeover = false;
      cup.classList.remove("in-control");
      document.querySelector('button[data-test-id="relinquish-control-button"]').style.display = "none";
    });
  </script>
</body>
</html>`;

  await context.route("https://gemini.google.com/app/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/app/cid_vnc_a")) {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: makeMockGeminiPage({ cid: "cid_vnc_a", buttonKind: "direct", canvasW: 600, canvasH: 480 }),
      });
      return;
    }
    if (url.includes("/app/cid_vnc_b")) {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: makeMockGeminiPage({ cid: "cid_vnc_b", buttonKind: "menu", canvasW: 500, canvasH: 400 }),
      });
      return;
    }
    if (url.includes("/app/cid_plain_task")) {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: makeMockGeminiPage({
          cid: "cid_plain_task",
          buttonKind: "none",
          canvasW: 400,
          canvasH: 300,
          hasComputerButton: false,
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<html><body><main>Idle primary Gemini page</main></body></html>",
    });
  });

  const primaryPage = await context.newPage();
  await primaryPage.goto("https://gemini.google.com/app/cid_other_busy", { waitUntil: "domcontentloaded" });

  const taskCtrl = createTaskBrowserController({ heartbeatIntervalMs: 5000 });
  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    maxConcurrentTabs: 4,
    launchContextFn: async () => context,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 10, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
    taskBrowser: taskCtrl,
  });
  const rt = pool.getSlotRuntime("slot-alpha");
  rt.context = context;
  rt.page = primaryPage;

  pool.registerConversationOwner("cid_vnc_a", { slotId: "slot-alpha", userId: "user-a", isTemp: false });
  pool.registerConversationOwner("cid_vnc_b", { slotId: "slot-alpha", userId: "user-a2", isTemp: false });
  pool.registerConversationOwner("cid_plain_task", { slotId: "slot-alpha", userId: "user-a", isTemp: false });

  const app = express();
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
      taskBrowserMod: taskCtrl,
      sseHeartbeatIntervalMs: 5000,
    })
  );
  const srv = await startTestServer(app);

  const readFirstCroppedFrame = async (url, token, abortCtrl) => {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: abortCtrl.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const blocks = buf.split("\n\n");
      buf = blocks.pop() || "";
      for (const block of blocks) {
        if (block.includes("event: frame")) {
          const dl = block.split("\n").find((l) => l.startsWith("data: "));
          if (dl) {
            const parsed = JSON.parse(dl.slice(6));
            if (parsed.cropMode === "remote_browser") {
              return { frame: parsed, reader };
            }
          }
        }
      }
    }
    throw new Error(`Timed out waiting for cropped remote_browser frame from ${url}`);
  };

  const acA = new AbortController();
  const acB = new AbortController();
  let readerA = null;
  let readerB = null;
  try {
    // 1. Verify strict hasComputerUse alignment via real Chromium getConversation!
    const plainTaskConv = await getConversation(rt, { userId: "user-a", cid: "cid_plain_task", force: true });
    assert.equal(plainTaskConv.mode, "task", "无云端浏览器的任务仍需保持 Task 模式");
    assert.equal(plainTaskConv.model, "neon", "任务模型 Neon 必须保持");
    assert.equal(plainTaskConv.taskMeta?.planStatusText, "Complete");
    assert.equal(
      plainTaskConv.taskMeta?.hasComputerUse,
      false,
      "官方无 Computer 按钮的任务绝不可伪造 hasComputerUse: true"
    );

    const browserTaskConv = await getConversation(rt, { userId: "user-a", cid: "cid_vnc_a", force: true });
    assert.equal(browserTaskConv.mode, "task");
    assert.equal(
      browserTaskConv.taskMeta?.hasComputerUse,
      true,
      "官方存在 remy-computer-use-button 时必须识别 hasComputerUse: true"
    );

    // Move primaryPage back to another busy conversation and mark primary slot busy!
    await primaryPage.goto("https://gemini.google.com/app/cid_other_busy", { waitUntil: "domcontentloaded" });
    rt._runningEntry = { id: 999, cid: "cid_other_busy" };
    assert.equal(rt.busy, true);

    // 2. Open BOTH cid_vnc_a (User A, direct remy-computer-use-button) AND cid_vnc_b (User A2, combined button) IN PARALLEL while primary slot is busy!
    const [resA, resB] = await Promise.all([
      readFirstCroppedFrame(`${srv.baseUrl}/api/gemini/task/stream?cid=cid_vnc_a`, "tok-alice", acA),
      readFirstCroppedFrame(`${srv.baseUrl}/api/gemini/task/stream?cid=cid_vnc_b`, "tok-alice2", acB),
    ]);
    readerA = resA.reader;
    readerB = resB.reader;

    assert.equal(resA.frame.width, 600, "cid_vnc_a 必须独立裁剪为 600x480");
    assert.equal(resA.frame.height, 480);
    assert.equal(resB.frame.width, 500, "cid_vnc_b 必须独立裁剪为 500x400");
    assert.equal(resB.frame.height, 400);
    assert.equal(context.pages().length, 3, "必须为 cid_vnc_a 和 cid_vnc_b 分别打开独立专用标签页（共 3 页）");
    assert.ok(primaryPage.url().includes("cid_other_busy"), "主标签页不得被后台 Computer 浏览打断或跳转");

    // 3. Concurrent independent takeovers on the SAME slot for DIFFERENT cids BOTH succeed (200)!
    const [tkA, tkB] = await Promise.all([
      fetch(`${srv.baseUrl}/api/gemini/task/takeover`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
        body: JSON.stringify({ cid: "cid_vnc_a" }),
      }),
      fetch(`${srv.baseUrl}/api/gemini/task/takeover`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-alice2", "Content-Type": "application/json" },
        body: JSON.stringify({ cid: "cid_vnc_b" }),
      }),
    ]);
    assert.equal(tkA.status, 200, "用户 A 接管 cid_vnc_a 必须成功");
    assert.equal(tkB.status, 200, "同一槽位用户 A2 并发接管 cid_vnc_b 必须同时成功（无跨会话锁冲突）");

    // 4. Same-cid mutex (409) & non-owner release rejection (403) remain strictly enforced!
    await assert.rejects(
      () => taskCtrl.takeoverTask(rt, { userId: "user-a2", cid: "cid_vnc_a" }),
      (err) => err.status === 409 && err.code === "UPSTREAM_BUSY"
    );
    await assert.rejects(
      () => taskCtrl.releaseTask(rt, { userId: "user-a2", cid: "cid_vnc_a" }),
      (err) => err.status === 403 && err.code === "FORBIDDEN"
    );

    // 5. Concurrent input forwarding routes clicks to the EXACT isolated tab with zero cross-talk!
    const [inA, inB] = await Promise.all([
      fetch(`${srv.baseUrl}/api/gemini/task/input`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
        body: JSON.stringify({ cid: "cid_vnc_a", type: "click", nx: 0.5, ny: 0.5 }),
      }),
      fetch(`${srv.baseUrl}/api/gemini/task/input`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-alice2", "Content-Type": "application/json" },
        body: JSON.stringify({ cid: "cid_vnc_b", type: "click", nx: 0.5, ny: 0.5 }),
      }),
    ]);
    assert.equal(inA.status, 200);
    assert.equal(inB.status, 200);

    const tabA = rt.findOpenPageForCid("cid_vnc_a");
    const tabB = rt.findOpenPageForCid("cid_vnc_b");
    assert.ok(tabA && tabB && tabA !== tabB && tabA !== primaryPage && tabB !== primaryPage);
    const clicksA = await tabA.evaluate(() => window.__clicks);
    const clicksB = await tabB.evaluate(() => window.__clicks);
    assert.equal(clicksA.length, 1, "Tab A 必须收到且仅收到用户 A 的点击");
    assert.equal(clicksA[0].cid, "cid_vnc_a");
    assert.equal(clicksB.length, 1, "Tab B 必须收到且仅收到用户 A2 的点击");
    assert.equal(clicksB[0].cid, "cid_vnc_b");

    // 6. Disconnect both streams -> BOTH dedicated tabs close cleanly with ZERO tab leak!
    rt._runningEntry = null;
    acA.abort();
    acB.abort();
    await readerA.cancel().catch(() => {});
    await readerB.cancel().catch(() => {});

    const closeDeadline = Date.now() + 3000;
    while (context.pages().length > 1 && Date.now() < closeDeadline) {
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(context.pages().length, 1, "关闭所有 Computer 观察流后必须自动回收专用标签页，零泄漏");
    assert.equal(rt.getAllTaskLeases().length, 0, "断开后所有接管锁必须自动释放");
  } finally {
    rt._runningEntry = null;
    acA.abort();
    acB.abort();
    await readerA?.cancel?.().catch(() => {});
    await readerB?.cancel?.().catch(() => {});
    await taskCtrl.disposeTaskBrowser("slot-alpha").catch(() => {});
    await srv.close().catch(() => {});
    await pool.shutdownAll().catch(() => {});
    await browser.close().catch(() => {});
  }
});

// ============================================================================
// MILESTONE C: SlotPool Auth Truthfulness, Health Hydration, Storage Guard & Runtime Expiry
// ============================================================================

function createHealthInspectPageMock({
  url = "https://gemini.google.com/app",
  cookies = [],
  bodyText = "",
  elements = [],
} = {}) {
  let currentUrl = url;
  const matchEl = (el, sel) => {
    const s = sel.trim();
    if (s === "a, button") return el.tagName === "A" || el.tagName === "BUTTON";
    if (s.includes("Google Account") || s.includes("Google 账号")) {
      const label = el.attrs?.["aria-label"] || "";
      return (el.tagName === "A" || el.tagName === "BUTTON") && (label.includes("Google Account") || label.includes("Google 账号"));
    }
    if (s.includes("a[href*=\"accounts.google.com\"]") || s.includes("ServiceLogin")) {
      return el.tagName === "A" && /(accounts\.google\.com|ServiceLogin|AccountChooser)/i.test(el.attrs?.href || "");
    }
    if (s.includes(".ql-editor") && s.includes("rich-textarea")) {
      return el.className?.includes("ql-editor") || el.tagName === "RICH-TEXTAREA" || (el.attrs?.contenteditable === "true" && el.attrs?.role === "textbox");
    }
    if (s.includes("mavatar-user-name")) return el.className?.includes("mavatar-user-name");
    if (s.includes("mavatar-tier-label")) return el.className?.includes("mavatar-tier-label");
    if (s.includes("bard-mode-menu-button")) return el.attrs?.["data-test-id"] === "bard-mode-menu-button";
    return false;
  };
  const makeEl = (spec) => {
    const el = {
      tagName: String(spec.tagName || "DIV").toUpperCase(),
      className: spec.className || "",
      children: [],
      _rawText: spec.textContent ?? "",
      offsetParent: spec.visible === false ? null : {},
      attrs: spec.attrs || {},
      get textContent() {
        if (this.children.length > 0) {
          return this.children.map((c) => c.textContent).join("");
        }
        return this._rawText;
      },
      set textContent(val) {
        this._rawText = String(val ?? "");
      },
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
      },
      getBoundingClientRect() {
        return spec.visible === false ? { width: 0, height: 0 } : { width: 120, height: 32 };
      },
      querySelectorAll(subSel) {
        const tags = String(subSel || "")
          .split(",")
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean);
        const out = [];
        const walk = (node) => {
          for (const ch of node.children || []) {
            if (tags.includes(ch.tagName) || (ch.className && tags.some((t) => t.startsWith(".") && ch.className.includes(t.slice(1))))) {
              out.push(ch);
            }
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      cloneNode(deep = false) {
        return makeEl({
          tagName: this.tagName,
          className: this.className,
          textContent: this._rawText,
          visible: this.offsetParent !== null,
          attrs: { ...this.attrs },
          children: deep ? this.children.map((c) => c.cloneNode(true)) : [],
        });
      },
      remove() {
        if (this._parent) {
          this._parent.children = this._parent.children.filter((c) => c !== this);
        }
      },
    };
    if (Array.isArray(spec.children)) {
      el.children = spec.children.map((c) => {
        const child = typeof c.cloneNode === "function" ? c : makeEl(c);
        child._parent = el;
        return child;
      });
    }
    return el;
  };
  const wrappedEls = elements.map(makeEl);

  let activeCookies = cookies;
  const page = {
    url: () => currentUrl,
    isClosed: () => false,
    setDefaultTimeout: () => {},
    on: () => {},
    goto: async (nextUrl) => {
      // Simulate Google accountchooser redirect when requested URL is /app during signed-out case if needed
      if (!String(nextUrl).startsWith("https://gemini.google.com")) {
        currentUrl = String(nextUrl);
      }
    },
    waitForSelector: async () => {},
    waitForTimeout: async () => {},
    evaluate: async (fn) => {
      const prevWin = globalThis.window;
      const prevDoc = globalThis.document;
      const prevLoc = globalThis.location;
      globalThis.location = { href: currentUrl };
      globalThis.window = {
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      };
      globalThis.document = {
        body: { innerText: bodyText },
        querySelectorAll: (sel) => wrappedEls.filter((el) => matchEl(el, sel)),
        querySelector: (sel) => wrappedEls.find((el) => matchEl(el, sel)) || null,
      };
      try {
        return fn();
      } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
        globalThis.location = prevLoc;
      }
    },
  };
  const context = {
    pages: () => [page],
    newPage: async () => page,
    addInitScript: async () => {},
    on: () => {},
    cookies: async () => activeCookies,
    storageState: async ({ path: outPath } = {}) => {
      const data = { cookies: activeCookies, origins: [] };
      if (outPath) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify(data), "utf8");
      }
      return data;
    },
    newCDPSession: async () => {
      throw new Error("CDP_UNAVAILABLE_IN_MOCK");
    },
    close: async () => {},
  };
  return {
    context,
    page,
    setUrl: (u) => {
      currentUrl = u;
    },
    setCookies: (c) => {
      activeCookies = c;
    },
  };
}

test("Regression: _inspectHealthUnlocked rejects accountchooser & signed-out .ql-editor + sign-in link with stale PSID", async () => {
  seedIsolatedFixture();
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const stalePsid = {
    name: "__Secure-1PSID",
    value: "g.a000stale-psid-value-1234567890",
    domain: ".google.com",
    path: "/",
    expires: futureExp,
  };

  // Case 1: Redirected / sitting on accounts.google.com/v3/signin/accountchooser?continue=https://gemini.google.com/app
  {
    const chooserUrl =
      "https://accounts.google.com/v3/signin/accountchooser?continue=https://gemini.google.com/app&ec=GAZAkgU";
    const mock = createHealthInspectPageMock({
      url: chooserUrl,
      cookies: [stalePsid],
      bodyText: "选择账号\n已退出账号",
      elements: [],
    });
    const pool = createSlotPool({
      db,
      cacheBaseDir: TMP_SHM_DIR,
      launchContextFn: async () => mock.context,
      testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 12, httpStatus: 204 }),
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    try {
      const rt = pool.getSlotRuntime("slot-alpha");
      rt.context = mock.context;
      rt.page = mock.page;
      rt.cachedGoogleProfile = { displayName: "Old Cached", tier: "Ultra", avatarUrl: "" };
      rt.lastHealth.googleSignedIn = true;
      rt.lastHealth.googleAccount = "stale@example.com";

      const health = await rt._inspectHealthUnlocked();
      assert.equal(health.googleSignedIn, false);
      assert.equal(health.googleAccount, "");
      assert.equal(health.googleDisplayName, "");
      assert.equal(rt.getStatusSnapshot().googleSignedIn, false);
      assert.equal(rt.getStatusSnapshot().googleAccount, "");
    } finally {
      await pool.shutdownAll();
    }
  }

  // Case 2: On gemini.google.com/app with .ql-editor + Sign-in link (a[href*="accounts.google.com"]) + stale PSID
  {
    const mock = createHealthInspectPageMock({
      url: "https://gemini.google.com/app",
      cookies: [stalePsid],
      bodyText: "Sign in to Gemini",
      elements: [
        { tagName: "DIV", className: "ql-editor" },
        {
          tagName: "A",
          textContent: "立即登录",
          attrs: { href: "https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app" },
        },
      ],
    });
    const pool = createSlotPool({
      db,
      cacheBaseDir: TMP_SHM_DIR,
      launchContextFn: async () => mock.context,
      testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 12, httpStatus: 204 }),
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    try {
      const rt = pool.getSlotRuntime("slot-alpha");
      rt.context = mock.context;
      rt.page = mock.page;
      const health = await rt._inspectHealthUnlocked();
      assert.equal(health.googleSignedIn, false);
      assert.equal(health.googleAccount, "");
    } finally {
      await pool.shutdownAll();
    }
  }
});

test("Regression: resumeSlotAfterLogin synchronously hydrates lastHealth without launching Chromium, resetSlot & markAuthExpired clear it, and persistStorageState guards against signed-out overwrite", async () => {
  const { profileAlpha } = seedIsolatedFixture();
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const pastExp = Math.floor(Date.now() / 1000) - 60;

  let launchCount = 0;
  const mock = createHealthInspectPageMock({
    url: "https://gemini.google.com/app",
    cookies: [
      {
        name: "__Secure-1PSID",
        value: "g.a000valid-psid-value-1234567890",
        domain: ".google.com",
        path: "/",
        expires: futureExp,
      },
    ],
  });

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => {
      launchCount += 1;
      return mock.context;
    },
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 15, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  try {
    await pool.suspendSlotForLogin("slot-alpha");

    // 1. resumeSlotAfterLogin with verifiedLogin synchronously hydrates rt.lastHealth without launching Chromium
    const checkedAt = new Date().toISOString();
    const res = await pool.resumeSlotAfterLogin("slot-alpha", {
      verifiedLogin: {
        googleSignedIn: true,
        googleAccount: "Google Account: Verified (verified@example.com)",
        url: "https://gemini.google.com/app",
        checkedAt,
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.resumed, true);
    assert.equal(res.googleSignedIn, true);
    assert.equal(res.googleAccount, "Google Account: Verified (verified@example.com)");
    assert.equal(launchCount, 0, "resumeSlotAfterLogin must NOT launch Chromium");

    const rt = pool.getSlotRuntime("slot-alpha");
    const snap = rt.getStatusSnapshot();
    assert.equal(snap.googleSignedIn, true);
    assert.equal(snap.online, true);
    assert.equal(snap.googleAccount, "Google Account: Verified (verified@example.com)");
    assert.equal(snap.lastError, null);

    const listed = await pool.listSlotStatuses();
    const alphaStatus = listed.find((s) => s.slotId === "slot-alpha");
    assert.equal(alphaStatus.googleSignedIn, true);
    assert.equal(alphaStatus.online, true);
    assert.equal(alphaStatus.googleAccount, "Google Account: Verified (verified@example.com)");

    // 2. persistStorageState refuses to overwrite valid saved state when googleSignedIn === false or PSID expired
    const statePath = path.join(path.dirname(profileAlpha), "storage-state.json");
    const sentinel = JSON.stringify({ sentinel: "must-not-be-overwritten" });
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, sentinel, "utf8");

    rt.context = mock.context;
    rt.page = mock.page;

    // 2a. googleSignedIn === false -> refuse overwrite
    rt.lastHealth.googleSignedIn = false;
    rt._cookieSnapshot.cookies = [
      { name: "__Secure-1PSID", value: "g.a000valid-psid-value-1234567890", expires: futureExp },
    ];
    const savedWhileSignedOut = await rt.persistStorageState({ force: true });
    assert.equal(savedWhileSignedOut, false);
    assert.equal(fs.readFileSync(statePath, "utf8"), sentinel);

    // 2b. Expired PSID -> refuse overwrite even if lastHealth.googleSignedIn is true
    rt.lastHealth.googleSignedIn = true;
    rt._cookieSnapshot.cookies = [
      { name: "__Secure-1PSID", value: "g.a000expired-psid-1234567890", expires: pastExp },
    ];
    mock.setCookies([
      { name: "__Secure-1PSID", value: "g.a000expired-psid-1234567890", expires: pastExp },
    ]);
    const savedWhileExpired = await rt.persistStorageState({ force: true });
    assert.equal(savedWhileExpired, false);
    assert.equal(fs.readFileSync(statePath, "utf8"), sentinel);

    // 2c. Valid PSID + googleSignedIn === true -> writes cleanly
    rt._cookieSnapshot.cookies = [
      { name: "__Secure-1PSID", value: "g.a000valid-psid-value-1234567890", expires: futureExp },
    ];
    mock.setCookies([
      { name: "__Secure-1PSID", value: "g.a000valid-psid-value-1234567890", expires: futureExp },
    ]);
    const savedValid = await rt.persistStorageState({ force: true });
    assert.equal(savedValid, true);
    assert.notEqual(fs.readFileSync(statePath, "utf8"), sentinel);

    // 3. markAuthExpired invalidates googleSignedIn & clears googleAccount
    rt.markAuthExpired("SLOT_AUTH_EXPIRED");
    assert.equal(rt.lastHealth.googleSignedIn, false);
    assert.equal(rt.lastHealth.online, false);
    assert.equal(rt.lastHealth.googleAccount, "");
    assert.equal(rt.getStatusSnapshot().googleSignedIn, false);

    // 4. resetSlot clears lastHealth & removes storage-state.json
    await pool.resumeSlotAfterLogin("slot-alpha", {
      verifiedLogin: {
        googleSignedIn: true,
        googleAccount: "before-reset@example.com",
        url: "https://gemini.google.com/app",
        checkedAt,
      },
    });
    const resetRes = await pool.resetSlot("slot-alpha");
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.reset, true);
    assert.equal(fs.existsSync(statePath), false);
    const afterResetList = await pool.listSlotStatuses();
    const afterReset = afterResetList.find((s) => s.slotId === "slot-alpha");
    assert.equal(afterReset.googleSignedIn, false);
    assert.equal(afterReset.googleAccount, "");
    assert.equal(afterReset.online, false);
  } finally {
    await pool.shutdownAll();
  }
});

test("Regression: Slave /api/cluster/v1/info omits 'Not Signed In' as googleEmail when googleSignedIn is false", async () => {
  const { createServerRuntime } = await import("../src/server.mjs");
  const { CLUSTER_KEY_HEADER } = await import("../src/cluster-manager.mjs");
  seedIsolatedFixture();

  const mockPool = {
    db,
    configStore: {
      getConfig: (_k, fb = "") => fb,
      setConfig: () => {},
      getAllConfig: () => ({}),
    },
    getSlotRuntime: () => null,
    getSlotContext: () => null,
    async listSlotStatuses() {
      return [
        {
          slotId: "slot-alpha",
          id: "slot-alpha",
          name: "Alpha-Slot",
          enabled: true,
          online: true,
          googleSignedIn: false,
          googleAccount: "Not Signed In",
          busy: false,
          queueDepth: 0,
        },
        {
          slotId: "slot-beta",
          id: "slot-beta",
          name: "Beta-Slot",
          enabled: true,
          online: true,
          googleSignedIn: true,
          googleAccount: "beta@example.com",
          busy: false,
          queueDepth: 0,
        },
      ];
    },
    async shutdownAll() {},
  };

  const mockLoginManager = {
    getLoginStateSnapshot: () => ({ active: false, state: "idle", remoteMode: false, sseClients: 0 }),
    stopAll: async () => {},
  };

  const runtime = createServerRuntime({
    nodeType: "slave",
    dbInstance: db,
    slotPoolInstance: mockPool,
    loginManagerInstance: mockLoginManager,
    startClusterSync: false,
  });
  runtime.setBootProxyResult({ ok: true });
  const key = runtime.clusterManager.createKey({ name: "slave-info-test-key" });
  const srv = await startTestServer(runtime.app);

  try {
    const res = await fetch(`${srv.baseUrl}/api/cluster/v1/info`, {
      headers: { [CLUSTER_KEY_HEADER]: key.key },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    const alpha = body.slots.find((s) => s.slotId === "slot-alpha");
    const beta = body.slots.find((s) => s.slotId === "slot-beta");
    assert.equal(alpha.googleSignedIn, false);
    assert.equal(alpha.googleEmail, "");
    assert.equal(beta.googleSignedIn, true);
    assert.equal(beta.googleEmail, "beta@example.com");
  } finally {
    runtime.stopBackgroundTimers?.();
    await srv.close();
  }
});

test("Regression (HIGH-02 & M3): _inspectHealthUnlocked rejects nested <button><mat-icon>login</mat-icon><span>Sign in</span></button> + 'Youve been signed out' + bare 'Google Account'", async () => {
  seedIsolatedFixture();
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const stalePsid = {
    name: "__Secure-1PSID",
    value: "g.a000stale-psid-value-1234567890",
    domain: ".google.com",
    path: "/",
    expires: futureExp,
  };
  const staleSapisid = {
    name: "SAPISID",
    value: "stale-sapisid-value-123456",
    domain: ".google.com",
    path: "/",
    expires: futureExp,
  };

  // Case 1: Nested mat-icon + span Sign in button + "You've been signed out" + .ql-editor + stale companion cookies
  {
    const mock = createHealthInspectPageMock({
      url: "https://gemini.google.com/app",
      cookies: [stalePsid, staleSapisid],
      bodyText: "You've been signed out\nSign in to continue",
      elements: [
        { tagName: "DIV", className: "ql-editor" },
        {
          tagName: "BUTTON",
          children: [
            { tagName: "MAT-ICON", textContent: "login" },
            { tagName: "SPAN", textContent: "Sign in" },
          ],
        },
      ],
    });
    const pool = createSlotPool({
      db,
      cacheBaseDir: TMP_SHM_DIR,
      launchContextFn: async () => mock.context,
      testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 12, httpStatus: 204 }),
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    try {
      const rt = pool.getSlotRuntime("slot-alpha");
      rt.context = mock.context;
      rt.page = mock.page;
      const health = await rt._inspectHealthUnlocked();
      assert.equal(health.googleSignedIn, false);
      assert.equal(health.googleAccount, "");
    } finally {
      await pool.shutdownAll();
    }
  }

  // Case 2: Bare aria-label="Google Account" (or "Not Signed In" / "未登录") without composer/companion cookie -> NOT signed_in
  for (const bareLabel of ["Google Account", "Not Signed In", "未登录"]) {
    const mock = createHealthInspectPageMock({
      url: "https://gemini.google.com/app",
      cookies: [stalePsid],
      bodyText: "Gemini",
      elements: [{ tagName: "A", attrs: { "aria-label": bareLabel } }],
    });
    const pool = createSlotPool({
      db,
      cacheBaseDir: TMP_SHM_DIR,
      launchContextFn: async () => mock.context,
      testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 12, httpStatus: 204 }),
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    try {
      const rt = pool.getSlotRuntime("slot-alpha");
      rt.context = mock.context;
      rt.page = mock.page;
      const health = await rt._inspectHealthUnlocked();
      assert.equal(health.googleSignedIn, false, `Bare label "${bareLabel}" must not mark slot signed in`);
      assert.equal(health.googleAccount, "");
    } finally {
      await pool.shutdownAll();
    }
  }

  // Case 3: Signed-in avatar link with SignOutOptions + Google Account aria-label -> googleSignedIn: true; ServiceLogin remains false
  {
    const mock = createHealthInspectPageMock({
      url: "https://gemini.google.com/app",
      cookies: [stalePsid],
      bodyText: "Gemini",
      elements: [
        { tagName: "DIV", className: "ql-editor" },
        {
          tagName: "A",
          attrs: {
            "aria-label": "Google Account: Test User (tester@example.com)",
            href: "https://accounts.google.com/SignOutOptions?hl=en&continue=https://gemini.google.com/app",
          },
        },
      ],
    });
    const pool = createSlotPool({
      db,
      cacheBaseDir: TMP_SHM_DIR,
      launchContextFn: async () => mock.context,
      testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 12, httpStatus: 204 }),
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    try {
      const rt = pool.getSlotRuntime("slot-alpha");
      rt.context = mock.context;
      rt.page = mock.page;
      const health = await rt._inspectHealthUnlocked();
      assert.equal(health.googleSignedIn, true);
      assert.equal(health.googleAccount, "Google Account: Test User (tester@example.com)");
    } finally {
      await pool.shutdownAll();
    }
  }

  {
    const mock = createHealthInspectPageMock({
      url: "https://gemini.google.com/app",
      cookies: [stalePsid],
      bodyText: "Gemini",
      elements: [
        { tagName: "DIV", className: "ql-editor" },
        {
          tagName: "A",
          textContent: "Sign in",
          attrs: {
            href: "https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app",
          },
        },
      ],
    });
    const pool = createSlotPool({
      db,
      cacheBaseDir: TMP_SHM_DIR,
      launchContextFn: async () => mock.context,
      testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 12, httpStatus: 204 }),
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });
    try {
      const rt = pool.getSlotRuntime("slot-alpha");
      rt.context = mock.context;
      rt.page = mock.page;
      const health = await rt._inspectHealthUnlocked();
      assert.equal(health.googleSignedIn, false);
      assert.equal(health.googleAccount, "");
    } finally {
      await pool.shutdownAll();
    }
  }
});

test("Regression (HIGH-03 & M2): media-stream-relay and upload-stream-relay invoke slotCtx.markAuthExpired on upstream 401 SLOT_AUTH_EXPIRED", async () => {
  const { secret } = seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 12, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  const rt = pool.getSlotRuntime("slot-alpha");
  await rt.ensureReady();

  const markCalls = [];
  const origMark = rt.markAuthExpired.bind(rt);
  rt.markAuthExpired = (reason) => {
    markCalls.push(reason);
    return origMark(reason);
  };

  const mediaRelay = createMediaStreamRelay({
    getSlotContext: (slotId) => pool.getSlotContext(slotId),
    getSecretHex: () => secret,
    streamRequest: async () => ({
      status: 401,
      headers: { "content-type": "application/json" },
      stream: Readable.from([Buffer.from("Unauthorized")]),
      abort: () => {},
    }),
  });

  const uploadRelay = createUploadStreamRelay({
    getSlotContext: (slotId) => pool.getSlotContext(slotId),
    initUpload: async () => {
      const err = new Error("Upstream returned 401 Unauthorized");
      err.status = 401;
      err.code = "SLOT_AUTH_EXPIRED";
      throw err;
    },
    streamPut: async () => ({ status: 401, uploadPath: "", headers: {}, bytesTransferred: 0 }),
  });

  const app = express();
  app.use(
    createWorkspaceRouter({
      db,
      slotPool: pool,
      requireAuth: makeTestAuthMiddleware(),
      mediaStreamRelay: mediaRelay,
      uploadStreamRelay: uploadRelay,
    })
  );
  const srv = await startTestServer(app);

  try {
    // 1. Media relay upstream 401 -> invokes markAuthExpired & flips slot status to signed out
    await pool.resumeSlotAfterLogin("slot-alpha", {
      verifiedLogin: {
        googleSignedIn: true,
        googleAccount: "active@example.com",
        url: "https://gemini.google.com/app",
        checkedAt: new Date().toISOString(),
      },
    });
    assert.equal((await pool.listSlotStatuses()).find((s) => s.slotId === "slot-alpha").googleSignedIn, true);

    const signedImg = rt.signMediaToken("user-a", {
      url: "https://lh3.googleusercontent.com/media/expired-test.png",
      kind: "image",
      filename: "expired.png",
      mimeType: "image/png",
    });
    const mediaRes = await fetch(`${srv.baseUrl}/api/gemini/media/${signedImg.token}`, {
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(mediaRes.status, 401);
    const mediaBody = await mediaRes.json();
    assert.equal(mediaBody.code, "SLOT_AUTH_EXPIRED");
    assert.equal(markCalls.length, 1);
    const afterMedia = (await pool.listSlotStatuses()).find((s) => s.slotId === "slot-alpha");
    assert.equal(afterMedia.googleSignedIn, false);
    assert.equal(afterMedia.online, false);

    // 2. Upload relay upstream 401 -> invokes markAuthExpired & flips slot status to signed out
    await pool.resumeSlotAfterLogin("slot-alpha", {
      verifiedLogin: {
        googleSignedIn: true,
        googleAccount: "active@example.com",
        url: "https://gemini.google.com/app",
        checkedAt: new Date().toISOString(),
      },
    });
    const upBytes = Buffer.from("payload-bytes");
    const upRes = await fetch(`${srv.baseUrl}/api/gemini/upload/stream`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok-alice",
        "Content-Type": "application/octet-stream",
        "X-Upload-Id": "upl_auth_expired_01",
        "X-File-Name": encodeURIComponent("doc.bin"),
        "X-File-Mime": "application/octet-stream",
        "X-File-Size": String(upBytes.length),
      },
      body: upBytes,
    });
    assert.equal(upRes.status, 401);
    const upBody = await upRes.json();
    assert.equal(upBody.code, "SLOT_AUTH_EXPIRED");
    assert.equal(markCalls.length, 2);
    const afterUpload = (await pool.listSlotStatuses()).find((s) => s.slotId === "slot-alpha");
    assert.equal(afterUpload.googleSignedIn, false);
    assert.equal(afterUpload.online, false);
  } finally {
    await srv.close();
    await pool.shutdownAll();
  }
});
