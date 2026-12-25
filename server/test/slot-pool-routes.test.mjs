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
  classifyGoogleMediaResponse,
  isGeneratedFileContentType,
  matchRecentGoogleMediaForBlob,
  parseContentRangeTotal,
} = slotPoolMod;
const { createWorkspaceRouter, findCachedGeneratedFile } = workspaceRoutesMod;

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
      currentModel: "Neon",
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
  assert.match(slotPoolSrc, /slot-task-browser/, "slot-pool.mjs wires the hardened task browser");
  assert.match(workspaceRoutesSrc, /slot-task-browser/, "workspace-routes.mjs mounts task routes");
  assert.match(slotPoolSrc, /invalidateConversationCache/, "slot-pool.mjs must forward invalidateConvCache to M03 invalidateConversationCache");
});

// ============================================================================
// TEST 2: SlotRuntimeContext Contract, 10808 Launch & 60s Cookie Snapshot
// ============================================================================

test("SlotRuntimeContext exposes all contract items, uses 10808 + /dev/shm cache, and refreshes 60s memory cookie snapshot lock-free", async () => {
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

    // Verify full SlotRuntimeContext contract surface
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
// TEST 5: suspendSlotForLogin / resumeSlotAfterLogin Drain
// ============================================================================

test("suspendSlotForLogin executes full atomic drain (lock -> reject -> abort -> close Chromium + /dev/shm -> reclaimProfileLock) and resumeSlotAfterLogin restores scheduling", async () => {
  const { profileAlpha } = seedIsolatedFixture();
  let browserClosedCount = 0;
  const reclaimedDirs = [];
  const fakeBrowser = createFakeBrowserContext({
    onClose: () => {
      browserClosedCount += 1;
    },
  });

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    reclaimProfileLockFn: async (dir) => {
      reclaimedDirs.push(dir);
      return { killed: [] };
    },
  });

  try {
    const rt = pool.getSlotRuntime("slot-alpha");
    await rt.ensureReady();

    // Seed dummy file inside /dev/shm/gemini-chrome-cache-slot-alpha
    const cacheDir = path.join(TMP_SHM_DIR, "gemini-chrome-cache-slot-alpha");
    fs.writeFileSync(path.join(cacheDir, "cache.bin"), "tmp-cache");
    assert.ok(fs.existsSync(cacheDir));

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
        { userId: "user-a", cid: "cid-live-1" }
      );
    });
    await runningStarted;

    const queuedWaiterPromise = rt.enqueue(async () => "queued", {
      userId: "user-a",
      cid: "cid-task-1",
    });

    // Execute suspendSlotForLogin -> must perform all atomic drain steps
    const suspendRes = await pool.suspendSlotForLogin("slot-alpha");
    assert.equal(suspendRes.ok, true);
    assert.equal(suspendRes.suspended, true);
    assert.equal(suspendRes.loginLocked, true);

    assert.equal(pool.isLoginLocked("slot-alpha"), true);
    assert.equal(rt.isLoginLocked(), true);
    assert.equal(activeReqCtrl.signal.aborted, true, "Active request must be aborted");
    await assert.rejects(queuedWaiterPromise, (err) => err.status === 503 && err.code === "UPSTREAM_BUSY");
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

test("unified error classifier maps all 9 enum codes accurately and strips stacks, paths, and credentials", () => {
  const cases = [
    { err: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:10808"), { code: "ECONNREFUSED" }), code: "PROXY_10808_ERROR", status: 502 },
    { err: Object.assign(new Error("Redirected to accounts.google.com"), { status: 401 }), code: "SLOT_AUTH_EXPIRED", status: 401 },
    { err: Object.assign(new Error("MEDIA_TOKEN_EXPIRED"), { status: 410 }), code: "MEDIA_TOKEN_EXPIRED", status: 410 },
    { err: Object.assign(new Error("Uploaded document expired"), { status: 410, code: "ATTACHMENT_EXPIRED" }), code: "ATTACHMENT_EXPIRED", status: 410 },
    { err: Object.assign(new Error("Navigation timed out after 30000ms"), { name: "TimeoutError" }), code: "UPSTREAM_TIMEOUT", status: 504 },
    { err: Object.assign(new Error("google.com/sorry captcha rate limit"), { status: 429 }), code: "UPSTREAM_BUSY", status: 429 },
    { err: Object.assign(new Error("inlineFiles rejected"), { status: 400 }), code: "UNSUPPORTED_FILE", status: 400 },
    { err: Object.assign(new Error("Cross-slot forbidden"), { status: 403 }), code: "FORBIDDEN", status: 403 },
    { err: Object.assign(new Error("Resource not found"), { status: 404 }), code: "NOT_FOUND", status: 404 },
    { err: Object.assign(new Error("shared slot"), { status: 403, code: "SHARED_SLOT_ADMIN_ONLY" }), code: "SHARED_SLOT_ADMIN_ONLY", status: 403 },
    { err: Object.assign(new Error("Couldn't switch Gemini to Task"), { status: 502, code: "TASK_TOGGLE_UNVERIFIED" }), code: "TASK_TOGGLE_UNVERIFIED", status: 502 },
    { err: Object.assign(new Error("This workspace has reached its usage quota"), { status: 429, code: "SLOT_QUOTA_EXHAUSTED" }), code: "SLOT_QUOTA_EXHAUSTED", status: 429 },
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

test("SlotPool operational contract (listSlotStatuses, getAdminOverview, resetSlot, reloadSlots, shutdownAll) cleans Chromium and /dev/shm cache", async () => {
  const { profileAlpha } = seedIsolatedFixture();
  const closedSlots = [];
  const reclaimed = [];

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
  assert.ok(closedSlots.includes("slot-alpha"), "resetSlot must close Chromium");
  assert.ok(reclaimed.includes(profileAlpha), "resetSlot must reclaim profile locks");

  // reloadSlots reconciles disabled slots
  const reloadRes = await pool.reloadSlots();
  assert.equal(reloadRes.ok, true);
  assert.equal(reloadRes.reloadedCount, 2);

  // shutdownAll aborts active requests on slot-beta, closes Chromium & deletes /dev/shm cache
  const ctrlB = new AbortController();
  rtB.registerAbort("req-shutdown-b", ctrlB);
  const shutRes = await pool.shutdownAll();
  assert.equal(shutRes.ok, true);
  assert.equal(ctrlB.signal.aborted, true, "shutdownAll must abort active requests");
  assert.equal(fs.existsSync(cacheDirB), false, "shutdownAll must delete /dev/shm cache dirs");
  assert.ok(closedSlots.includes("slot-beta"), "shutdownAll must close remaining Chromium contexts");
  assert.equal(pool.runtimes.size, 0);
});

// ============================================================================
// TEST 9: inlineFiles 400, Retired /api/relay/* 404, SSE Heartbeat & Full M03/M04/M05 Route Matrix
// ============================================================================

test("workspace routes reject inlineFiles (400), retire legacy /api/relay/* (404), send SSE keep-alive heartbeat, and wire 100% of M03/M04/M05 routes", { timeout: 120_000 }, async () => {
  seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeBrowser.context,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 15, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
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
      },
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
    assert.equal(inlineImgRes.status, 410, "images studio endpoint removed");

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
      ["GET", "/api/gemini/nav/images"],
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
    ];

    const sharedSlotGated = new Set([
      "GET /api/gemini/nav/images", "GET /api/gemini/daily-brief",
      "POST /api/gemini/daily-brief/refresh", "GET /api/gemini/gems",
      "POST /api/gemini/gems", "PATCH /api/gemini/gems/gem_1",
      "DELETE /api/gemini/gems/gem_1", "GET /api/gemini/saved-info", "POST /api/gemini/saved-info",
      "PATCH /api/gemini/saved-info/si_1", "DELETE /api/gemini/saved-info/si_1",
      "GET /api/gemini/extensions", "PATCH /api/gemini/extensions/ext_youtube",
    ]);
    for (const [method, urlPath, body] of jsonChecks) {
      const res = await fetch(`${srv.baseUrl}${urlPath}`, {
        method,
        headers: authHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (sharedSlotGated.has(`${method} ${urlPath}`)) {
        assert.equal(res.status, 410, `${method} ${urlPath} removed feature, got ${res.status}`);
        await res.text();
        continue;
      }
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

    // 6b. Canvas removed: old endpoints 410, tools:["canvas"] 400 (never bare-send)
    for (const action of ["open", "sync", "export"]) {
      const res = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_stream_1/canvas/${action}`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ canvasId: "cv_1", content: "new" }),
      });
      assert.equal(res.status, 410, `canvas/${action} expected 410, got ${res.status}`);
      await res.text();
    }
    for (const tools of [["canvas"], ["Canvas"], ["画布"], ["画布协作"], ["image_gen", "canvas"]]) {
      const res = await fetch(`${srv.baseUrl}/api/gemini/chat/stream`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ prompt: "hi", tools }),
      });
      assert.equal(res.status, 400, `tools=${JSON.stringify(tools)} expected 400, got ${res.status}`);
      assert.match(JSON.stringify(await res.json()), /Canvas tool has been removed/);
    }

    // 7. Invalid modify style fails cleanly before SSE headers (400)
    const badStyleRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_stream_1/turns/1/modify`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ style: "invalid_style_xyz" }),
    });
    assert.equal(badStyleRes.status, 400);

    // 8. Removed Scheduled/Notebooks/Library routes return 404 NOT_FOUND;
    // re-added Task routes exist but are capability/policy gated (403 here:
    // no upstream Task toggle detected on the fixture slot).
    for (const [method, urlPath, body] of [
      ["GET", "/api/gemini/nav/library"],
      ["GET", "/api/gemini/scheduled"],
      ["GET", "/api/gemini/scheduled/unread-count"],
      ["POST", "/api/gemini/scheduled", { title: "x", prompt: "y" }],
      ["GET", "/api/gemini/notebooks"],
      ["POST", "/api/gemini/notebooks", { title: "x" }],
    ]) {
      const res = await fetch(`${srv.baseUrl}${urlPath}`, {
        method,
        headers: authHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      assert.equal(res.status, 404, `${method} ${urlPath} must return 404 after removal, got ${res.status}`);
      await res.text();
    }
    const watchRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_stream_1/watch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(watchRes.status, 200, `POST /conversations/:cid/watch is restored for Task handback, got ${watchRes.status}`);
    const watchJson = await watchRes.json();
    assert.equal(watchJson.ok, true);
    assert.equal(watchJson.watchRequestId, "");
    for (const [method, urlPath, body] of [
      ["GET", "/api/gemini/task/stream?cid=cid_stream_1"],
      ["POST", "/api/gemini/task/takeover", { cid: "cid_stream_1" }],
      ["POST", "/api/gemini/task/release", { cid: "cid_stream_1" }],
      ["POST", "/api/gemini/task/input", { cid: "cid_stream_1", type: "click", x: 1, y: 1 }],
    ]) {
      const res = await fetch(`${srv.baseUrl}${urlPath}`, {
        method,
        headers: authHeaders,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      assert.equal(res.status, 403, `${method} ${urlPath} must be gated without Task capability, got ${res.status}`);
      await res.text();
    }
  } finally {
    await srv.close();
    await pool.shutdownAll();
  }
});

// ============================================================================
// TEST 10: Real (Unmocked) M03 / M04 / M05 & M06A DI Interoperability Smoke
// ============================================================================

test("real unmocked M03/M04/M05 workspace routes and M06A SlotLoginManager/createAdminRouter DI interoperate cleanly", { timeout: 120_000 }, async () => {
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

    // Canvas removed: export endpoint is 410 Gone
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
    assert.equal(expRes.status, 410);
    assert.match(JSON.stringify(await expRes.json()), /Canvas feature has been removed/);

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
// TEST 12 (G1): canvas/export Forwards userId (Including Real M04 Empty-Content Fallback)
// ============================================================================

test("POST /conversations/:cid/canvas/export is 410 Gone and never calls exportCanvas", { timeout: 120_000 }, async () => {
  seedIsolatedFixture();
  const fakeBrowser = createFakeBrowserContext();

  // Stub page.evaluate so real M04 openCanvas clickCanvasChipIfNeeded + extractOpenCanvasPanel succeed cleanly.
  // Dispatch on the evaluate argument shape, not call order: exporting a
  // different cid first runs an SPA-navigation evaluate (string cid arg),
  // which must not consume the click/extract steps.
  let fakePageUrl = "https://gemini.google.com/app/cid_export_fallback";
  fakeBrowser.page.url = () => fakePageUrl;
  fakeBrowser.page.goto = async (url) => {
    fakePageUrl = String(url);
  };
  fakeBrowser.page.waitForFunction = async () => {};
  fakeBrowser.page.evaluate = async (_fn, arg) => {
    if (typeof arg === "string") {
      // SPA conversation-link navigation probe: no link in the fake DOM,
      // so navigatePageIfNeeded falls through to page.goto.
      return false;
    }
    if (arg && typeof arg === "object" && "wantedId" in arg) {
      return { ok: true, alreadyOpen: true };
    }
    return {
      canvasId: "cv_export_1",
      title: "Fallback Export Doc",
      language: "markdown",
      kind: "document",
      content: "# Exported Via Fallback\n\nVerified userId forwarding.",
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
  pool.registerConversationOwner("cid_export_fallback", { slotId: "slot-alpha", userId: "user-a", isTemp: false });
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

  // Second verify real unmocked M04 exportCanvas empty-content fallback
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
    assert.equal(spyRes.status, 410);
    await spyRes.text();
    assert.equal(capturedExportOpts, null, "exportCanvas must never be invoked after removal");

    // Owner (user-a) exporting with empty content triggers real M04 openCanvas fallback and SUCCEEDS
    const holderRes = await fetch(`${realSrv.baseUrl}/api/gemini/conversations/cid_export_fallback/canvas/export`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ canvasId: "cv_export_1", title: "Fallback Export Doc", format: "markdown" }),
    });
    assert.equal(holderRes.status, 410);
    await holderRes.text();

    // Another account on same slot (user-a2) exporting their OWN conversation also succeeds
    const nonHolderRes = await fetch(`${realSrv.baseUrl}/api/gemini/conversations/cid_alice2_own/canvas/export`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice2", "Content-Type": "application/json" },
      body: JSON.stringify({ canvasId: "cv_export_1", title: "Fallback Export Doc", format: "markdown" }),
    });
    assert.equal(nonHolderRes.status, 410);
    await nonHolderRes.text();
  } finally {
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
    //    (400 UNSUPPORTED_FILE "Invalid upload task identifier"), NOT express.json (400 FORBIDDEN) and NOT 404 NOT_FOUND.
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
    assert.match(preJsonUploadJson.error || "", /Invalid upload task identifier/);

    // 2. Auto-mounted DELETE /api/gemini/upload/:uploadId reaches uploadStreamRelay (404 NOT_FOUND for unknown uploadId)
    const delUnknownRes = await fetch(`${srv.baseUrl}/api/gemini/upload/upl_does_not_exist`, {
      method: "DELETE",
      headers: { Authorization: "Bearer tok-alice" },
    });
    assert.equal(delUnknownRes.status, 404);
    const delUnknownJson = await delUnknownRes.json();
    assert.equal(delUnknownJson.code, "NOT_FOUND");
    assert.match(delUnknownJson.error || "", /No in-progress upload task was found/);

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
    // 1. Before creating any chat, alice2 sees ZERO conversations from the shared slot!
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
    assert.deepEqual(listA.items.map((x) => x.cid), []); // pinned chats live in pinnedItems only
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

    // 7. Images Studio is removed (410) for every account.
    const studioB = await fetch(`${srv2.baseUrl}/api/gemini/nav/images`, {
        headers: { Authorization: "Bearer tok-alice2" },
    });
    assert.equal(studioB.status, 410);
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
  db.prepare("UPDATE gemini_slots SET account_tier = 'pro', account_tier_source = 'usage' WHERE id = 'slot-alpha'").run();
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
    // 1. Start a new chat stream (no cid yet!) and abort client socket
    const clientAbort = new AbortController();
    const streamPromise = fetch(`${srv.baseUrl}/api/gemini/chat/stream`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-alice", "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId: "req_pending_live_1",
        prompt: "帮我查询资料写一个冒泡排序",
        mode: "chat",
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
    assert.equal(pendingRow.mode, "chat");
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
    assert.equal(statusPending.mode, "chat");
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
    const shareBody = await shareRes.json();
    assert.ok(shareBody.shareToken, "internal share must return a share token");
    const noTokenRes = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_shared_10`, {
      headers: { Authorization: "Bearer tok-alice2" },
    });
    assert.equal(noTokenRes.status, 403, "raw cid without shareToken must be denied");

    for (const tok of ["tok-alice2", "tok-bob"]) {
      const afterShare = await fetch(`${srv.baseUrl}/api/gemini/conversations/cid_shared_10?shareToken=${encodeURIComponent(shareBody.shareToken)}`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      assert.equal(afterShare.status, 200, `生成站内分享后，站内成员 (${tok}) 应可只读查看`);
      const afterShareBody = await afterShare.json();
      assert.equal(afterShareBody.readOnlyShared, true);
      assert.equal(afterShareBody.title, "Shared Thread");

      const mediaRefreshRes = await fetch(`${srv.baseUrl}/api/gemini/media/refresh`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ cid: "cid_shared_10", mediaIds: ["m_shared"], shareToken: shareBody.shareToken }),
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
    assert.equal(afterDelete.status, 404, "删除原会话后站内分享权限必须自动撤销（墓碑对所有人 404，不泄露存在性）");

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

test("blob media binding classifies and matches video/audio as well as image", () => {
  assert.deepEqual(
    classifyGoogleMediaResponse({ url: "https://lh3.googleusercontent.com/gg/clip.mp4", ct: "video/mp4", cl: 100 }),
    { kind: "video", isGenPath: true, cl: 100 }
  );
  assert.equal(
    classifyGoogleMediaResponse({ url: "https://lh3.googleusercontent.com/gg/song", ct: "audio/mpeg", cl: 50 })?.kind,
    "audio"
  );
  assert.equal(
    classifyGoogleMediaResponse({ url: "https://lh3.googleusercontent.com/gg/small.png", ct: "image/png", cl: 900 })?.kind,
    "image",
    "small generated images are recorded (no 8KB floor)"
  );
  assert.equal(
    classifyGoogleMediaResponse({ url: "https://lh3.googleusercontent.com/a/avatar=s64", ct: "image/png", cl: 900 }),
    null
  );
  assert.equal(parseContentRangeTotal("bytes 0-1023/4096"), 4096);
  assert.equal(parseContentRangeTotal("bytes 0-1023/*"), 0);

  const pageA = {};
  const pageB = {};
  const now = 1_000_000;
  const recent = [
    { url: "https://lh3.googleusercontent.com/gg/a.mp4", kind: "video", ct: "video/mp4", cl: 0, total: 4096, isGenPath: true, page: pageB, usedCount: 0, recordedAt: now - 1000 },
    { url: "https://lh3.googleusercontent.com/gg/b.mp4", kind: "video", ct: "video/mp4", cl: 0, total: 4096, isGenPath: true, page: pageA, usedCount: 0, recordedAt: now - 500 },
    { url: "https://lh3.googleusercontent.com/gg/c.mp3", kind: "audio", ct: "audio/mpeg", cl: 2048, total: 2048, isGenPath: true, page: pageA, usedCount: 0, recordedAt: now - 100 },
  ];
  // Range blob response: chunk cl differs, content-range total matches;
  // same page wins over an identical-length entry on another page.
  assert.equal(
    matchRecentGoogleMediaForBlob(recent, { ct: "video/mp4", cl: 1024, total: 4096, page: pageA, now })?.url,
    "https://lh3.googleusercontent.com/gg/b.mp4"
  );
  // Chunked audio with no length: most recent unused same-kind on the page.
  assert.equal(
    matchRecentGoogleMediaForBlob(recent, { ct: "audio/mpeg", cl: 0, total: 0, page: pageA, now })?.url,
    "https://lh3.googleusercontent.com/gg/c.mp3"
  );
  // No same-kind candidate -> no bind (surfaced as a miss, not a wrong bind).
  assert.equal(
    matchRecentGoogleMediaForBlob(recent, { ct: "image/png", cl: 0, total: 0, page: pageA, now }),
    null
  );
});

test("classifyGoogleMediaResponse: generated-file types, attachment disposition, download hosts", () => {
  for (const [url, ct] of [
    ["https://lh3.googleusercontent.com/rd-gg-dl/a.pdf", "application/pdf"],
    ["https://lh3.googleusercontent.com/rd-gg-dl/a.zip", "application/zip"],
    ["https://contribution.usercontent.google.com/download/a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["https://contribution.usercontent.google.com/download/a.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["https://contribution.usercontent.google.com/download/a.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ["https://drive.usercontent.google.com/download?id=x", "text/csv"],
  ]) {
    assert.equal(classifyGoogleMediaResponse({ url, ct, cl: 100 })?.kind, "file", ct);
  }
  // OOXML MIME types contain a dot inside the subtype
  // (presentationml.presentation) and must classify as files.
  for (const ct of [
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ]) {
    assert.equal(isGeneratedFileContentType(ct), true, ct);
    assert.equal(isGeneratedFileContentType(`${ct}; charset=binary`), true, ct);
  }
  assert.equal(isGeneratedFileContentType("text/html"), false);
  // Attachment disposition wins even for HTML/JSON generated files.
  assert.equal(
    classifyGoogleMediaResponse({
      url: "https://lh3.googleusercontent.com/rd-gg-dl/page.html",
      ct: "text/html",
      cl: 100,
      contentDisposition: 'attachment; filename="page.html"',
    })?.kind,
    "file"
  );
  assert.equal(
    classifyGoogleMediaResponse({
      url: "https://storage.googleapis.com/bucket/data.json",
      ct: "application/json",
      cl: 100,
      contentDisposition: 'attachment; filename="data.json"',
    })?.kind,
    "file"
  );
  // Ordinary page/RPC responses are not files.
  assert.equal(classifyGoogleMediaResponse({ url: "https://gemini.google.com/app", ct: "text/html", cl: 100 }), null);
  assert.equal(
    classifyGoogleMediaResponse({ url: "https://gemini.google.com/_/BardChatUi/data/batchexecute", ct: "application/json", cl: 100 }),
    null
  );
  // Blob binding: file blob matches recorded Google file response.
  const hit = matchRecentGoogleMediaForBlob(
    [{
      url: "https://lh3.googleusercontent.com/rd-gg-dl/a.pdf",
      kind: "file",
      ct: "application/pdf",
      cl: 100,
      total: 100,
      isGenPath: true,
      usedCount: 0,
      recordedAt: Date.now(),
    }],
    { ct: "application/pdf", cl: 100 }
  );
  assert.equal(hit?.kind, "file");
  // formatSafeErrorResponse passes retryMode through.
  const err = createSlotError(410, "MEDIA_TOKEN_EXPIRED", "expired");
  err.retryMode = "fetch";
  err.cid = "cid1";
  err.turnIndex = 1;
  const body = formatSafeErrorResponse(err);
  assert.equal(body.body.retryMode, "fetch");
  assert.equal(body.body.cid, "cid1");
});

test("findCachedGeneratedFile: exact filename wins over shifted fileIndex", () => {
  const files = [
    { filename: "other.pptx", fileIndex: 0, fileId: "gf-other", chipLocator: { kind: "clickOnly", ordinal: 0 } },
    { filename: "Deck.PPTX", fileIndex: 1, fileId: "gf-deck", chipLocator: { kind: "clickOnly", ordinal: 1 } },
  ];
  // fileIndex points at other.pptx, filename must win (case-insensitive).
  assert.equal(
    findCachedGeneratedFile(files, { filename: "deck.pptx", fileIndex: 0 })?.fileId,
    "gf-deck"
  );
  // Fallback to fileIndex only when filename empty/unmatched.
  assert.equal(findCachedGeneratedFile(files, { filename: "", fileIndex: 0 })?.fileId, "gf-other");
  assert.equal(findCachedGeneratedFile(files, { filename: "missing.pdf", fileIndex: 1 })?.fileId, "gf-deck");
  assert.equal(findCachedGeneratedFile(files, { filename: "missing.pdf", fileIndex: 9 }), null);
});

test("tier detection: single /usage source, legacy self-heal, menu never overrides tier, lifecycle invalidation", async () => {
  seedIsolatedFixture();
  const readDbRow = (id) =>
    db
      .prepare("SELECT account_tier, account_tier_source, account_tier_raw, account_tier_updated_at, account_tier_account FROM gemini_slots WHERE id = ?")
      .get(id);
  const readDbTier = (id) => String(readDbRow(id)?.account_tier || "");
  const setDbTier = (id, t, src = "usage") =>
    db
      .prepare("UPDATE gemini_slots SET account_tier = ?, account_tier_source = ?, account_tier_raw = '', account_tier_updated_at = 0 WHERE id = ?")
      .run(t, src, id);

  let fakeNow = Date.parse("2026-12-25T10:00:00Z");
  let menuModels = [
    { id: "auto", modeId: "m_auto", triggerLabel: "Auto", title: "Auto", subtitle: "", available: true, locked: false },
    { id: "helium", modeId: "m_hel", triggerLabel: "Helium", title: "Everyday help", subtitle: "Helium", available: true, locked: false },
    { id: "neon", modeId: "m_neon", triggerLabel: "Neon", title: "Deeper analysis", subtitle: "4 Neon", available: true, locked: false },
  ];
  let launchCount = 0;

  const makeMenuPage = () => ({
    url: () => "https://gemini.google.com/app",
    isClosed: () => false,
    setDefaultTimeout: () => {},
    on: () => {},
    goto: async () => {},
    waitForSelector: async () => {},
    waitForTimeout: async () => {},
    keyboard: { press: async () => {} },
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes("gem-mode-menu")) {
        return { triggerText: "Auto", models: menuModels, activeModel: "auto" };
      }
      return null;
    },
  });

  const makeCtx = () => {
    const page = makeMenuPage();
    return {
      pages: () => [page],
      newPage: async () => makeMenuPage(),
      on: () => {},
      cookies: async () => [],
      storageState: async () => ({ cookies: [], origins: [] }),
      close: async () => {},
    };
  };

  // Seed legacy poisoned rows (empty source & old 'badge' source) BEFORE pool init
  setDbTier("slot-alpha", "plus", "");
  setDbTier("slot-beta", "pro", "badge");

  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    nowFn: () => fakeNow,
    launchContextFn: async () => {
      launchCount += 1;
      return makeCtx();
    },
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 10, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  try {
    // 1. Legacy poisoned rows self-heal automatically on startup without manual SQL
    assert.equal(readDbTier("slot-alpha"), "", "legacy plus with empty source must self-heal to ''");
    assert.equal(readDbTier("slot-beta"), "", "legacy pro with 'badge' source must self-heal to ''");

    const rt = pool.getSlotRuntime("slot-alpha");
    const ctx = makeCtx();
    rt.context = ctx;
    rt.page = ctx.pages()[0];
    rt.lastHealth.googleSignedIn = true;

    // 2. Model menu scrape NEVER infers tier or poisons SQLite (unknown stays unknown; Neon/Carbon blocked)
    const m1 = await rt.getModels({ force: true });
    assert.equal(m1.accountTier, "");
    assert.equal(rt.getAccountTier(), "");
    assert.deepEqual(m1.models.map((m) => m.id), ["auto", "helium"], "unknown tier never grants Neon or Carbon");
    assert.equal(readDbTier("slot-alpha"), "", "menu scrape must never persist tier");

    // 3. DB-vs-UI contradiction regression: verified Free tier stays Free even if menu lists Neon
    rt.setUsageTier("free", { raw: "Usage limits (no paid plan badge)" });
    assert.equal(rt.getAccountTier(), "free");
    assert.equal(readDbRow("slot-alpha").account_tier, "free");
    assert.equal(readDbRow("slot-alpha").account_tier_source, "usage");

    const mFree = await rt.getModels({ force: true });
    assert.equal(mFree.accountTier, "free", "model menu must never override verified Free tier");
    assert.deepEqual(mFree.models.map((m) => m.id), ["auto"]);

    // 4. Authoritative /usage probe resolves Pro and persists source='usage'
    rt.setUsageTier("pro", { raw: "Usage limits · PRO" });
    assert.equal(rt.getAccountTier(), "pro");
    assert.equal(readDbRow("slot-alpha").account_tier, "pro");
    assert.equal(readDbRow("slot-alpha").account_tier_source, "usage");
    const mPro = await rt.getModels({ force: true });
    assert.equal(mPro.accountTier, "pro");
    assert.deepEqual(mPro.models.map((m) => m.id), ["auto", "helium", "neon"]);

    // 5. markAuthExpired clears DB, memory tier, lastHealth.accountTier, and lastModels
    rt.markAuthExpired("expired");
    assert.equal(readDbTier("slot-alpha"), "");
    assert.equal(readDbRow("slot-alpha").account_tier_source, "");
    assert.equal(rt.getAccountTier(), "");
    assert.equal(rt.lastHealth.accountTier, "");
    assert.equal(rt.lastModels, null);

    // 6. resumeSlotAfterLogin with usageTier sets DB + memory synchronously with launchCount === 0
    setDbTier("slot-alpha", "pro", "usage");
    rt.lastHealth.googleAccount = "old@gmail.com";
    await pool.resumeSlotAfterLogin("slot-alpha", {
      verifiedLogin: {
        googleSignedIn: true,
        googleAccount: "new@gmail.com",
        usageTier: "free",
        usageTierRaw: "Usage limits (no paid plan badge)",
        checkedAt: new Date(fakeNow).toISOString(),
      },
    });
    assert.equal(launchCount, 0);
    assert.equal(readDbTier("slot-alpha"), "free");
    assert.equal(readDbRow("slot-alpha").account_tier_source, "usage");
    assert.equal(rt.getAccountTier(), "free");

    // 7. resumeSlotAfterLogin with NO tier clears old occupant's DB tier
    setDbTier("slot-alpha", "pro", "usage");
    await pool.resumeSlotAfterLogin("slot-alpha", {
      skipTierProbe: true,
      verifiedLogin: {
        googleSignedIn: true,
        googleAccount: "another@gmail.com",
        checkedAt: new Date(fakeNow).toISOString(),
      },
    });
    assert.equal(launchCount, 0);
    assert.equal(readDbTier("slot-alpha"), "");
    assert.equal(rt.getAccountTier(), "");

    // 8. resetSlot clears DB account_tier
    setDbTier("slot-alpha", "pro", "usage");
    await pool.resetSlot("slot-alpha");
    assert.equal(readDbTier("slot-alpha"), "");
  } finally {
    await pool.shutdownAll();
  }
});

test("_inspectHealthUnlocked occupant change clears stale tier, lastModels, and DB account_tier (including persisted account hash)", async () => {
  seedIsolatedFixture();
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const mock = createHealthInspectPageMock({
    url: "https://gemini.google.com/app",
    cookies: [
      { name: "__Secure-1PSID", value: "g.a000valid-psid-value-1234567890", domain: ".google.com", path: "/", expires: futureExp },
      { name: "SAPISID", value: "valid-sapisid-value-123456", domain: ".google.com", path: "/", expires: futureExp },
    ],
    bodyText: "Gemini",
    elements: [
      { tagName: "DIV", className: "ql-editor" },
      {
        tagName: "A",
        attrs: {
          "aria-label": "Google Account: New User (new@gmail.com)",
          href: "https://accounts.google.com/SignOutOptions?hl=en&continue=https://gemini.google.com/app",
        },
      },
    ],
  });
  db.prepare("UPDATE gemini_slots SET account_tier = 'pro', account_tier_source = 'usage' WHERE id = 'slot-alpha'").run();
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
    rt.lastHealth.googleSignedIn = true;
    rt.lastHealth.googleAccount = "Google Account: Old User (old@gmail.com)";
    rt.setUsageTier("pro", { raw: "Usage limits · PRO", accountId: "Google Account: Old User (old@gmail.com)" });
    rt.lastModels = { models: [{ id: "auto" }, { id: "helium" }, { id: "neon" }] };

    // Occupant changed from old@gmail.com -> new@gmail.com: clears tier, models, and DB row
    const health = await rt._inspectHealthUnlocked();
    assert.equal(health.googleSignedIn, true);
    assert.equal(health.accountTier, "");
    assert.equal(rt.lastModels, null);
    const clearedRow = db
      .prepare("SELECT account_tier, account_tier_source, account_tier_account FROM gemini_slots WHERE id = 'slot-alpha'")
      .get();
    assert.equal(String(clearedRow?.account_tier || ""), "");
    assert.equal(String(clearedRow?.account_tier_source || ""), "");
    assert.equal(String(clearedRow?.account_tier_account || ""), "");

    // Also test persisted account_tier_account hash invalidation on cold boot (even when lastHealth.googleAccount is empty)
    rt.setUsageTier("pro", { raw: "Usage limits · PRO", accountId: "old@gmail.com" });
    rt.lastHealth.googleAccount = "";
    const healthAfterRestart = await rt._inspectHealthUnlocked();
    assert.equal(healthAfterRestart.accountTier, "", "persisted account hash mismatch must invalidate tier even on cold boot");
    assert.equal(
      String(db.prepare("SELECT account_tier FROM gemini_slots WHERE id = 'slot-alpha'").get()?.account_tier || ""),
      "",
    );
  } finally {
    await pool.shutdownAll();
  }
});

test("getModels parses 3-line mat-icon Neon item and locked Carbon mat-icon without inferring Ultra", async () => {
  seedIsolatedFixture();
  const makeIconItem = ({ modeId, icon, lines, radioAttrs = {} }) => {
    const makeIconNode = (text) => ({
      tagName: "MAT-ICON",
      textContent: text,
      remove() {
        this._removed = true;
      },
    });
    const makeNode = (text, includeIcons) => {
      const icons = icon ? [makeIconNode(icon)] : [];
      return {
        tagName: "GEM-MENU-ITEM",
        className: "",
        classList: { contains: () => false },
        attrs: { "data-mode-id": modeId },
        _icons: icons,
        get innerText() {
          const activeIcons = this._icons.filter((i) => !i._removed).map((i) => i.textContent);
          return [...activeIcons, ...lines].join("\n");
        },
        get textContent() {
          return this.innerText;
        },
        getAttribute(k) {
          return this.attrs[k] ?? null;
        },
        hasAttribute(k) {
          return Object.prototype.hasOwnProperty.call(this.attrs, k);
        },
        matches(sel) {
          return sel === '[role="menuitemradio"]' && this.attrs.role === "menuitemradio";
        },
        querySelector(sel) {
          if (sel === '[role="menuitemradio"]') {
            return {
              className: "",
              getAttribute: (k) => radioAttrs[k] ?? null,
              hasAttribute: (k) => Object.prototype.hasOwnProperty.call(radioAttrs, k),
            };
          }
          return null;
        },
        querySelectorAll(sel) {
          if (includeIcons && sel.includes("mat-icon")) {
            return this._icons.filter((i) => !i._removed);
          }
          return [];
        },
        cloneNode() {
          return makeNode(text, true);
        },
        closest() {
          return null;
        },
      };
    };
    return makeNode("", true);
  };

  const items = [
    makeIconItem({ modeId: "m_auto", icon: "", lines: ["Auto", "Adapts to your needs"] }),
    makeIconItem({ modeId: "m_neon", icon: "auto_awesome", lines: ["Deeper analysis", "4 Neon"] }),
    makeIconItem({ modeId: "m_carbon", icon: "lock", lines: ["Code & complex work", "4 Carbon"] }),
  ];
  const trigger = { textContent: "Auto", click() {} };
  const fakeDoc = {
    querySelector(sel) {
      if (sel.includes("bard-mode-menu-button")) return trigger;
      if (sel.includes("gem-mode-menu")) {
        return {
          querySelectorAll: (s) => (s.includes("gem-menu-item") ? items : []),
        };
      }
      return null;
    },
    querySelectorAll: () => [],
  };
  const fakePage = {
    url: () => "https://gemini.google.com/app",
    isClosed: () => false,
    setDefaultTimeout: () => {},
    on: () => {},
    keyboard: { press: async () => {} },
    evaluate: async (fn) => {
      const prevDoc = globalThis.document;
      globalThis.document = fakeDoc;
      try {
        return await fn();
      } finally {
        globalThis.document = prevDoc;
      }
    },
  };
  const fakeCtx = {
    pages: () => [fakePage],
    newPage: async () => fakePage,
    on: () => {},
    cookies: async () => [],
    storageState: async () => ({ cookies: [], origins: [] }),
    close: async () => {},
  };

  db.prepare("UPDATE gemini_slots SET account_tier = '' WHERE id = 'slot-alpha'").run();
  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    launchContextFn: async () => fakeCtx,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 10, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });
  try {
    const rt = pool.getSlotRuntime("slot-alpha");
    rt.context = fakeCtx;
    rt.page = fakePage;
    // Without verified /usage tier, menu scrape does NOT infer Pro/Ultra (stays unknown, fails closed for Neon/Carbon)
    const resUnknown = await rt.getModels({ force: true });
    assert.equal(resUnknown.syncedFromUpstream, true);
    assert.equal(resUnknown.accountTier, "");
    assert.deepEqual(resUnknown.models.map((m) => m.id), ["auto", "helium"]);
    const rawCarbon = rt._lastScrapedModels.find((m) => m.id === "carbon");
    assert.equal(rawCarbon.locked, true);
    assert.equal(rawCarbon.available, false);
    const rawNeon = rt._lastScrapedModels.find((m) => m.id === "neon");
    assert.equal(rawNeon.locked, false);

    // Once /usage verifies Pro, getModels exposes Pro models without inferring Ultra from locked Carbon
    rt.setUsageTier("pro", { raw: "Usage limits · PRO" });
    const resPro = await rt.getModels({ force: true });
    assert.equal(resPro.accountTier, "pro");
    assert.deepEqual(resPro.models.map((m) => m.id), ["auto", "helium", "neon"]);
  } finally {
    await pool.shutdownAll();
  }
});

test("getQuota records /usage plan tier even with no quota bars and ignores redirects off /usage", async () => {
  seedIsolatedFixture();
  db.prepare("UPDATE gemini_slots SET account_tier = '' WHERE id = 'slot-alpha'").run();
  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 10, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });
  try {
    const rt = pool.getSlotRuntime("slot-alpha");
    let snapToReturn = { vals: [], text: "Current plan\nGoogle AI Pro\n", url: "https://gemini.google.com/usage" };
    rt.runConcurrentPageTask = async (fn) =>
      fn({
        page: {
          goto: async () => {},
          waitForTimeout: async () => {},
          evaluate: async () => snapToReturn,
        },
      });
    await rt.getQuota({ refresh: true });
    assert.equal(rt.getAccountTier(), "pro");
    assert.equal(
      String(db.prepare("SELECT account_tier FROM gemini_slots WHERE id = 'slot-alpha'").get()?.account_tier || ""),
      "pro",
    );

    // Redirect off /usage must NOT overwrite tier
    snapToReturn = { vals: [], text: "Your plan: Google AI Ultra", url: "https://accounts.google.com/ServiceLogin" };
    await rt.getQuota({ refresh: true });
    assert.equal(rt.getAccountTier(), "pro");
    assert.equal(
      String(db.prepare("SELECT account_tier FROM gemini_slots WHERE id = 'slot-alpha'").get()?.account_tier || ""),
      "pro",
    );
  } finally {
    await pool.shutdownAll();
  }
});

test("legacy unverified account_tier row heals on first /usage probe (A.6)", async () => {
  seedIsolatedFixture();
  db.prepare(
    "UPDATE gemini_slots SET account_tier = 'plus', account_tier_source = '', account_tier_raw = '', account_tier_updated_at = 0 WHERE id = 'slot-alpha'"
  ).run();
  const pool = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    quotaSweepIntervalMs: 0,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 10, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });
  try {
    const rt = pool.getSlotRuntime("slot-alpha");
    rt.runConcurrentPageTask = async () => ({
      vals: [0, 0],
      text: "Current plan: Free\nCurrent usage 0% used\nWeekly limit 0% used",
      url: "https://gemini.google.com/usage",
    });
    await rt.getQuota({ refresh: true });
    const row = db
      .prepare("SELECT account_tier, account_tier_source, account_tier_raw, account_tier_updated_at FROM gemini_slots WHERE id = 'slot-alpha'")
      .get();
    assert.equal(rt.getAccountTier(), "free");
    assert.equal(row.account_tier, "free");
    assert.equal(row.account_tier_source, "usage");
    assert.match(row.account_tier_raw, /Current plan: Free/);
    assert.ok(row.account_tier_updated_at > 0);
  } finally {
    await pool.shutdownAll();
  }
});

test("quota persists in SQLite across restart, caps global concurrency at 2, and warms up even with explicit tier (B.5)", async () => {
  seedIsolatedFixture();
  const nowIso = new Date().toISOString();
  for (let i = 1; i <= 6; i += 1) {
    const sid = `slot-q-${i}`;
    const pdir = path.join(TMP_SHM_DIR, sid);
    fs.mkdirSync(pdir, { recursive: true });
    db.prepare(
      "INSERT OR REPLACE INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, '', 1, '', ?, ?, ?)"
    ).run(sid, `Q${i}`, pdir, nowIso, nowIso);
  }

  let fakeNow = Date.parse("2026-12-25T15:00:00Z");
  let activeFetches = 0;
  let peakFetches = 0;
  const pool1 = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    nowFn: () => fakeNow,
    quotaConcurrency: 2,
    quotaSweepIntervalMs: 0,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 10, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });

  try {
    const tasks = [];
    for (let i = 1; i <= 6; i += 1) {
      const rt = pool1.getSlotRuntime(`slot-q-${i}`);
      rt.runConcurrentPageTask = async () => {
        activeFetches += 1;
        peakFetches = Math.max(peakFetches, activeFetches);
        await new Promise((r) => setTimeout(r, 25));
        activeFetches -= 1;
        return {
          vals: [i * 10, 5],
          text: `Current usage ${i * 10}% used\nWeekly limit 5% used`,
          url: "https://gemini.google.com/usage",
        };
      };
      tasks.push(rt.getQuota({ refresh: true }));
    }
    await Promise.all(tasks);
    assert.ok(peakFetches <= 2, `expected peak concurrency <= 2, got ${peakFetches}`);
  } finally {
    await pool1.shutdownAll();
  }

  // Restart with a fresh SlotPoolManager — persisted quota must hydrate immediately
  const pool2 = createSlotPool({
    db,
    cacheBaseDir: TMP_SHM_DIR,
    nowFn: () => fakeNow,
    quotaConcurrency: 2,
    quotaSweepIntervalMs: 0,
    testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 10, httpStatus: 204 }),
    reclaimProfileLockFn: async () => ({ killed: [] }),
  });
  try {
    const rt1 = pool2.getSlotRuntime("slot-q-1");
    assert.equal(rt1._quota?.fiveHour?.usedPct, 10);
    assert.equal(rt1._quota?.fiveHour?.leftPct, 90);

    // Warmup fetches quota even when verified tier is ALREADY set
    const rtAlpha = pool2.getSlotRuntime("slot-alpha");
    rtAlpha.setUsageTier("pro", { raw: "Usage limits · PRO" });
    assert.equal(rtAlpha.getAccountTier(), "pro");
    let alphaQuotaCalled = false;
    rtAlpha.ensureReady = async () => {};
    rtAlpha.checkHealth = async () => ({ googleSignedIn: true });
    rtAlpha.getModels = async () => ({});
    rtAlpha.runConcurrentPageTask = async () => {
      alphaQuotaCalled = true;
      return {
        vals: [15, 20],
        text: "Current usage 15% used\nWeekly limit 20% used",
        url: "https://gemini.google.com/usage",
      };
    };
    pool2.modules.conversations.listConversations = async () => ({ items: [] });
    // Clear only alpha's quota timestamp so warmup sees it stale
    rtAlpha._quota = null;
    rtAlpha._quotaAt = 0;
    await pool2.warmUpEnabledSlots();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(alphaQuotaCalled, true, "warmup must fetch quota even when explicit tier is already set");
  } finally {
    await pool2.shutdownAll();
  }
});
