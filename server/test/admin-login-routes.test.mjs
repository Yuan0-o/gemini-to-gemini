import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import express from "express";

// Ensure complete DB isolation even before any module that imports db.mjs is loaded.
const TEST_ROOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-m06a-suite-"));
if (!process.env.DATA_DIR) {
  process.env.DATA_DIR = path.join(TEST_ROOT_DIR, "env-data");
  fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
}

const {
  SlotLoginManager,
  createSlotLoginManager,
  inspectLoginPage,
  terminateChildProcess,
  startPrivateXvfb,
} = await import("../src/slot-login-wizard.mjs");
const { createAdminRouter } = await import("../src/admin-routes.mjs");
const { createSlotPool } = await import("../src/slot-pool.mjs");
const { createClusterManager } = await import("../src/cluster-manager.mjs");
const { hashPassword } = await import("../src/db.mjs");

test.after(() => {
  try {
    fs.rmSync(TEST_ROOT_DIR, { recursive: true, force: true });
  } catch {}
});

function createIsolatedDb(label) {
  const dir = path.join(TEST_ROOT_DIR, `${label}-${crypto.randomBytes(4).toString("hex")}`);
  const slotsDir = path.join(dir, "slots");
  const cacheDir = path.join(dir, "shm-cache");
  fs.mkdirSync(slotsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const dbPath = path.join(dir, "control.db");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE gemini_slots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      proxy_override TEXT NOT NULL DEFAULT '',
      profile_dir TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      enabled INTEGER NOT NULL DEFAULT 1,
      slot_id TEXT NULL REFERENCES gemini_slots(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE web_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
  `);

  const initialSecret = crypto.randomBytes(32).toString("hex");
  const setCfg = db.prepare("INSERT INTO system_config(key, value) VALUES (?, ?)");
  setCfg.run("default_proxy", "socks5h://127.0.0.1:10808");
  setCfg.run("relay_provider", "local-10808");
  setCfg.run("relay_secret", initialSecret);
  setCfg.run("site_domain", "gemini.example.com");
  setCfg.run("chunk_size_bytes", String(16 * 1024 * 1024));

  const now = new Date().toISOString();
  const slotId = "slot-alpha001";
  const profileDir = path.join(slotsDir, slotId, "profile");
  fs.mkdirSync(profileDir, { recursive: true });

  db.prepare(
    "INSERT INTO gemini_slots(id, name, description, enabled, proxy_override, profile_dir, created_at, updated_at) VALUES (?, ?, ?, 1, '', ?, ?, ?)"
  ).run(slotId, "Gemini-Slot-Alpha", "主测试槽位", profileDir, now, now);

  const adminId = "user-admin-001";
  const normalId = "user-normal-001";
  const insUser = db.prepare(
    "INSERT INTO users(id, username, password_hash, role, enabled, slot_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)"
  );
  insUser.run(adminId, "rootadmin", hashPassword("admin-pass-123"), "admin", slotId, now, now);
  insUser.run(normalId, "member1", hashPassword("member-pass-123"), "user", slotId, now, now);

  const adminToken = "tok-admin-" + crypto.randomBytes(8).toString("hex");
  const userToken = "tok-user-" + crypto.randomBytes(8).toString("hex");
  const exp = Date.now() + 3600 * 1000;
  db.prepare("INSERT INTO web_sessions(token, user_id, expires_at) VALUES (?, ?, ?)").run(adminToken, adminId, exp);
  db.prepare("INSERT INTO web_sessions(token, user_id, expires_at) VALUES (?, ?, ?)").run(userToken, normalId, exp);

  return {
    dir,
    slotsDir,
    cacheDir,
    db,
    slotId,
    profileDir,
    adminId,
    normalId,
    adminToken,
    userToken,
    initialSecret,
  };
}

class FakeChildProcess extends EventEmitter {
  constructor(pid, { ignoreSigterm = false } = {}) {
    super();
    this.pid = pid;
    this.ignoreSigterm = ignoreSigterm;
    this.signals = [];
    this.exitCode = null;
    this.signalCode = null;
  }

  kill(signal = "SIGTERM") {
    this.signals.push(signal);
    if (this.exitCode !== null || this.signalCode !== null) {
      const err = new Error("ESRCH");
      err.code = "ESRCH";
      throw err;
    }
    if (signal === "SIGTERM" && this.ignoreSigterm) {
      return true;
    }
    this.signalCode = signal;
    this.exitCode = 0;
    queueMicrotask(() => {
      this.emit("exit", 0, signal);
      this.emit("close", 0, signal);
    });
    return true;
  }
}

function createFakeSlotPool(events = []) {
  return {
    suspendCalls: [],
    resumeCalls: [],
    resetCalls: [],
    reloadCalls: 0,
    shutdownCalls: 0,
    slotStatuses: [
      {
        slotId: "slot-alpha001",
        online: true,
        googleSignedIn: true,
        googleAccount: "alpha@example.com",
        queueDepth: 3,
        busy: true,
        loginLocked: false,
      },
    ],
    listSlotStatuses() {
      return this.slotStatuses;
    },
    getAdminOverview() {
      return {
        queueDepth: 3,
        slots: this.slotStatuses,
      };
    },
    async suspendSlotForLogin(slotId) {
      events.push(`suspend:${slotId}`);
      this.suspendCalls.push(slotId);
      const st = this.slotStatuses.find((s) => s.slotId === slotId);
      if (st) st.loginLocked = true;
    },
    async resumeSlotAfterLogin(slotId) {
      events.push(`resume:${slotId}`);
      this.resumeCalls.push(slotId);
      const st = this.slotStatuses.find((s) => s.slotId === slotId);
      if (st) st.loginLocked = false;
      return { googleSignedIn: true, googleAccount: "alpha@example.com" };
    },
    async resetSlot(slotId) {
      events.push(`reset:${slotId}`);
      this.resetCalls.push(slotId);
      return { slotId, cleared: true };
    },
    async reloadSlots() {
      events.push("reloadSlots");
      this.reloadCalls += 1;
    },
    async shutdownAll() {
      this.shutdownCalls += 1;
    },
  };
}

function createFakeBrowserHarness({
  events = [],
  ignoreBrowserSigterm = false,
  ignoreXvfbSigterm = false,
  launchError = null,
  launchDelayMs = 0,
  inspectState = "email",
} = {}) {
  const launchHistory = [];
  const createdBrowsers = [];
  const createdXvfbs = [];
  const inputLog = [];
  const reclaimCalls = [];
  let nextPid = 50000;

  const fakeFsState = new Set();
  const fakeFsOps = {
    existsSync(p) {
      if (p === "/usr/bin/Xvfb") return true;
      if (p.startsWith("/tmp/.X")) return fakeFsState.has(p);
      return fs.existsSync(p);
    },
    mkdirSync(p, opts) {
      return fs.mkdirSync(p, opts);
    },
    rmSync(p, opts) {
      if (p.startsWith("/tmp/.X")) {
        fakeFsState.delete(p);
        return;
      }
      return fs.rmSync(p, opts);
    },
  };

  const spawnFn = (bin, args) => {
    const display = args[0];
    const num = Number(display.slice(1));
    const proc = new FakeChildProcess(nextPid++, { ignoreSigterm: ignoreXvfbSigterm });
    proc.display = display;
    proc.displayNum = num;
    createdXvfbs.push(proc);
    events.push(`xvfb_spawn:${display}`);
    fakeFsState.add(`/tmp/.X${num}-lock`);
    fakeFsState.add(`/tmp/.X11-unix/X${num}`);
    return proc;
  };

  const reclaimFn = async (profileDir) => {
    events.push(`reclaim:${profileDir}`);
    reclaimCalls.push(profileDir);
    for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      try {
        fs.rmSync(path.join(profileDir, name), { force: true });
      } catch {}
    }
    return { killed: [] };
  };

  const launchPersistentContext = async (profileDir, launchOpts) => {
    events.push(`launch:${profileDir}`);
    launchHistory.push({ profileDir, launchOpts });
    if (launchDelayMs > 0) {
      await new Promise((r) => setTimeout(r, launchDelayMs));
    }
    if (launchError) {
      throw launchError;
    }

    const browserProc = new FakeChildProcess(nextPid++, { ignoreSigterm: ignoreBrowserSigterm });
    createdBrowsers.push(browserProc);

    let pageClosed = false;
    const page = new EventEmitter();
    page.isClosed = () => pageClosed;
    page.url = () => "https://accounts.google.com/v3/signin";
    page.goto = async (url) => {
      events.push(`goto:${url}`);
    };
    page.waitForTimeout = async () => {};
    page.goBack = async () => {
      inputLog.push({ op: "nav:back" });
    };
    page.reload = async () => {
      inputLog.push({ op: "nav:reload" });
    };
    page.screenshot = async () => Buffer.from("fake-jpeg-frame-bytes");
    page.setViewportSize = async () => {};
    page.mouse = {
      click: async (x, y, opts) => inputLog.push({ op: "click", x, y, opts }),
      move: async (x, y) => inputLog.push({ op: "move", x, y }),
      down: async (opts) => inputLog.push({ op: "down", opts }),
      up: async (opts) => inputLog.push({ op: "up", opts }),
      wheel: async (dx, dy) => inputLog.push({ op: "wheel", dx, dy }),
    };
    page.keyboard = {
      press: async (k) => inputLog.push({ op: "key", k }),
      insertText: async (text) => inputLog.push({ op: "insertText", text }),
    };

    const cdp = new EventEmitter();
    cdp.stopped = false;
    cdp.detached = false;
    cdp.send = async (method, params) => {
      if (method === "Page.startScreencast") {
        queueMicrotask(() => {
          cdp.emit("Page.screencastFrame", {
            data: Buffer.from("cdp-frame-1").toString("base64"),
            sessionId: 1,
          });
        });
      } else if (method === "Page.stopScreencast") {
        cdp.stopped = true;
      }
      return { ok: true, method, params };
    };
    cdp.detach = async () => {
      cdp.detached = true;
    };

    const context = new EventEmitter();
    context.closed = false;
    context.pages = () => (pageClosed ? [] : [page]);
    context.newPage = async () => page;
    context.addInitScript = async () => {};
    context.cookies = async () => [];
    context.newCDPSession = async () => cdp;
    context.browser = () => ({
      process: () => browserProc,
    });
    context.close = async () => {
      context.closed = true;
      pageClosed = true;
      // Intentionally leave browserProc running when ignoreBrowserSigterm=true to verify terminateChildProcess SIGTERM->SIGKILL fallback!
      if (!ignoreBrowserSigterm && browserProc.exitCode === null) {
        browserProc.kill("SIGTERM");
      }
    };
    context._page = page;
    context._cdp = cdp;
    context._browserProc = browserProc;
    return context;
  };

  let currentInspectState = inspectState;
  const inspectLoginPageFn = async () => {
    if (currentInspectState === "signed_in") {
      return {
        state: "signed_in",
        heading: "Google 登录已完成",
        hint: "alpha@example.com",
        googleAccount: "alpha@example.com",
        url: "https://gemini.google.com/app",
      };
    }
    return {
      state: currentInspectState,
      heading: "登录 Google 账号",
      hint: "请输入邮箱",
      url: "https://accounts.google.com/v3/signin",
    };
  };

  return {
    fakeFsState,
    fakeFsOps,
    spawnFn,
    reclaimFn,
    launchPersistentContext,
    inspectLoginPageFn,
    launchHistory,
    createdBrowsers,
    createdXvfbs,
    inputLog,
    reclaimCalls,
    setInspectState(s) {
      currentInspectState = s;
    },
  };
}

function createAuthMiddleware(db) {
  return (req, res, next) => {
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) {
      res.status(401).json({ ok: false, code: "SLOT_AUTH_EXPIRED", error: "未登录" });
      return;
    }
    const row = db
      .prepare(
        `SELECT u.id, u.username, u.role, u.enabled, u.slot_id, s.expires_at
         FROM web_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token = ?`
      )
      .get(token);
    if (!row || row.expires_at < Date.now()) {
      res.status(401).json({ ok: false, code: "SLOT_AUTH_EXPIRED", error: "登录已过期" });
      return;
    }
    if (!row.enabled) {
      res.status(403).json({ ok: false, code: "FORBIDDEN", error: "账号已停用" });
      return;
    }
    req.user = {
      id: row.id,
      username: row.username,
      role: row.role,
      slotId: row.slot_id,
      token,
    };
    next();
  };
}

async function startTestServer({
  mountAtRoot = false,
  mountBeforeGlobalJson = false,
  omitRequireAdmin = false,
  proxyTestImpl = null,
  harnessOpts = {},
  activeUploadsCount = 2,
  heartbeatIntervalMs = 5000,
  removeDirFn = null,
} = {}) {
  const ctx = createIsolatedDb("srv");
  const events = [];
  const slotPool = createFakeSlotPool(events);
  const harness = createFakeBrowserHarness({ events, ...harnessOpts });

  const loginManager = createSlotLoginManager({
    db: ctx.db,
    slotPool,
    launchPersistentContext: harness.launchPersistentContext,
    spawnFn: harness.spawnFn,
    findXvfbBinaryFn: () => "/usr/bin/Xvfb",
    fsOps: harness.fakeFsOps,
    reclaimStaleProfileLocks: harness.reclaimFn,
    inspectLoginPageFn: harness.inspectLoginPageFn,
    cacheBaseDir: ctx.cacheDir,
    disconnectGraceMs: 60,
    xvfbStopTimeoutMs: 40,
    browserCloseTimeoutMs: 300,
    browserKillTimeoutMs: 80,
    heartbeatIntervalMs,
    watchIntervalMs: 5000,
    postNavigateWaitMs: 0,
  });

  const requireAuth = createAuthMiddleware(ctx.db);
  const requireAdmin = omitRequireAdmin
    ? null
    : (req, res, next) => {
        if (!req.user || req.user.role !== "admin") {
          res.status(403).json({ ok: false, code: "FORBIDDEN", error: "需要管理员权限" });
          return;
        }
        next();
      };

  const testProxyUpstreamFn =
    proxyTestImpl ||
    (async () => ({
      ok: true,
      tcpOpen: true,
      latencyMs: 37,
      httpStatus: 204,
      error: null,
    }));

  const adminRouter = createAdminRouter({
    db: ctx.db,
    slotPool,
    loginManager,
    requireAuth,
    requireAdmin,
    getActiveUploadCount: () => activeUploadsCount,
    testProxyUpstreamFn,
    reclaimProfileLockFn: harness.reclaimFn,
    slotsDir: ctx.slotsDir,
    cacheBaseDir: ctx.cacheDir,
    ...(removeDirFn ? { removeDirFn } : {}),
  });

  const app = express();
  app.get("/api/health", (req, res) => res.json({ ok: true }));
  if (mountBeforeGlobalJson) {
    if (mountAtRoot) {
      app.use(adminRouter);
    } else {
      app.use("/api/admin", adminRouter);
    }
    app.use(express.json({ limit: "2mb" }));
  } else {
    app.use(express.json({ limit: "2mb" }));
    if (mountAtRoot) {
      app.use(adminRouter);
    } else {
      app.use("/api/admin", adminRouter);
    }
  }

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const close = async () => {
    await loginManager.stopAll();
    await new Promise((resolve) => server.close(resolve));
    ctx.db.close();
  };

  return { ctx, events, slotPool, harness, loginManager, baseUrl, close };
}

async function rawHttpRequest(baseUrl, method, reqPath, { token = null, headers = {}, body = undefined } = {}) {
  const url = new URL(reqPath, baseUrl);
  return await new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

// ==================== TEST 1: RBAC FOR ALL ADMIN ENDPOINTS ====================

test("RBAC: unauthenticated returns 401 and non-admin user gets 403 FORBIDDEN on every admin route (including legacy paths & when requireAdmin omitted)", async () => {
  const srv = await startTestServer({ mountAtRoot: true, omitRequireAdmin: true });
  try {
    // Public route unaffected by root-mounted adminRouter
    const health = await rawHttpRequest(srv.baseUrl, "GET", "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    // Unauthenticated returns 401
    const unauth = await rawHttpRequest(srv.baseUrl, "GET", "/api/admin/overview");
    assert.equal(unauth.status, 401);

    const endpoints = [
      ["GET", "/api/admin/overview"],
      ["POST", "/api/admin/proxy/test", "{}"],
      ["GET", "/api/admin/users"],
      ["POST", "/api/admin/users", JSON.stringify({ username: "x", password: "password123" })],
      ["PATCH", `/api/admin/users/${srv.ctx.normalId}`, JSON.stringify({ role: "admin" })],
      ["DELETE", `/api/admin/users/${srv.ctx.normalId}`],
      ["GET", "/api/admin/slots"],
      ["POST", "/api/admin/slots", JSON.stringify({ name: "hack-slot" })],
      ["PATCH", `/api/admin/slots/${srv.ctx.slotId}`, JSON.stringify({ name: "hijack" })],
      ["DELETE", `/api/admin/slots/${srv.ctx.slotId}`],
      ["POST", `/api/admin/slots/${srv.ctx.slotId}/reset`, "{}"],
      ["POST", `/api/admin/slots/${srv.ctx.slotId}/login/start`, "{}"],
      ["POST", `/api/admin/slots/${srv.ctx.slotId}/login/stop`, ""],
      ["POST", `/api/admin/slots/${srv.ctx.slotId}/login/input`, JSON.stringify({ type: "click", x: 10, y: 10 })],
      ["GET", `/api/admin/slots/${srv.ctx.slotId}/login/stream`],
      ["GET", `/api/admin/slots/${srv.ctx.slotId}/login/status`],
      ["GET", "/api/admin/relay/config"],
      ["PUT", "/api/admin/relay/config", JSON.stringify({ site_domain: "evil.example" })],
      ["POST", "/api/admin/relay/rotate-secret", "{}"],
      // Removed legacy paths must ALSO return 403 for non-admin
      ["POST", "/api/admin/relay/deploy-command", "{}"],
      ["GET", "/api/admin/config"],
      ["PUT", "/api/admin/config", JSON.stringify({ relay_secret: "a".repeat(64) })],
    ];

    for (const [method, reqPath, body] of endpoints) {
      const res = await rawHttpRequest(srv.baseUrl, method, reqPath, {
        token: srv.ctx.userToken,
        headers: body ? { "Content-Type": "application/json" } : {},
        body,
      });
      assert.equal(res.status, 403, `Expected 403 for non-admin ${method} ${reqPath}, got ${res.status}`);
      assert.equal(res.json?.code, "FORBIDDEN", `Expected code=FORBIDDEN on ${method} ${reqPath}`);
      assert.equal(res.headers["cache-control"], "no-store, no-cache, must-revalidate, private");
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.ok(!res.text.includes(srv.ctx.initialSecret), "Must never leak relay_secret to non-admin");
    }

    assert.equal(srv.slotPool.suspendCalls.length, 0);
    assert.equal(srv.slotPool.resetCalls.length, 0);
  } finally {
    await srv.close();
  }
});

// ==================== TEST 2: REMOTE LOGIN MUTEX, 10808 PROXY, SIGTERM->SIGKILL & BEACON ====================

test("Remote login start/stop & navigator.sendBeacon (empty + text/plain) enforce suspend -> reclaim -> 10808 proxy -> SIGTERM/SIGKILL reaper -> finally resume", async () => {
  const srv = await startTestServer({
    harnessOpts: {
      ignoreBrowserSigterm: true,
      ignoreXvfbSigterm: true,
    },
  });
  try {
    // Seed stale lock files in profileDir
    for (const lockName of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      fs.writeFileSync(path.join(srv.ctx.profileDir, lockName), "stale");
    }

    // Concurrent double-click start should coalesce into a single launch and single suspendSlotForLogin
    const [r1, r2] = await Promise.all([
      rawHttpRequest(srv.baseUrl, "POST", `/api/admin/slots/${srv.ctx.slotId}/login/start`, {
        token: srv.ctx.adminToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ openRemoteBrowser: true }),
      }),
      rawHttpRequest(srv.baseUrl, "POST", `/api/admin/slots/${srv.ctx.slotId}/login/start`, {
        token: srv.ctx.adminToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ openRemoteBrowser: true }),
      }),
    ]);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r1.json.state, "remote_browser");
    assert.equal(r1.json.sessionId, r2.json.sessionId);
    assert.deepEqual(srv.slotPool.suspendCalls, [srv.ctx.slotId]);
    assert.equal(srv.harness.launchHistory.length, 1);

    // Verify strict execution order: suspend -> reclaim -> xvfb_spawn -> launch
    const suspendIdx = srv.events.findIndex((e) => e === `suspend:${srv.ctx.slotId}`);
    const reclaimIdx = srv.events.findIndex((e) => e.startsWith("reclaim:"));
    const xvfbIdx = srv.events.findIndex((e) => e.startsWith("xvfb_spawn:"));
    const launchIdx = srv.events.findIndex((e) => e.startsWith("launch:"));
    assert.ok(suspendIdx >= 0 && suspendIdx < reclaimIdx && reclaimIdx < xvfbIdx && xvfbIdx < launchIdx, `Bad lifecycle order: ${srv.events.join(" -> ")}`);

    // Verify 10808 proxy config & remote DNS rule + cache dir
    const launchOpts = srv.harness.launchHistory[0].launchOpts;
    assert.equal(launchOpts.proxy.server, "socks5://127.0.0.1:10808");
    assert.ok(
      launchOpts.args.some((a) => a.startsWith("--host-resolver-rules=MAP * ~NOTFOUND")),
      "Must pass strict remote DNS resolver rule"
    );
    assert.ok(
      launchOpts.args.includes(`--disk-cache-dir=${path.join(srv.ctx.cacheDir, `gemini-chrome-cache-${srv.ctx.slotId}`)}`),
      "Must set per-slot cache dir"
    );
    assert.ok(/^:\d+$/.test(launchOpts.env.DISPLAY) && launchOpts.env.DISPLAY !== ":0");
    assert.equal(fs.existsSync(path.join(srv.ctx.profileDir, "SingletonLock")), false);

    // Verify remote inputs: click, wheel, key, type, paste, nav
    const inputs = [
      { type: "click", x: 5000, y: -10, clickCount: 2 },
      { type: "wheel", x: 100, y: 200, deltaX: 0, deltaY: 120 },
      { type: "key", key: "Enter", ctrlKey: true },
      { type: "type", text: "secret-user-input", pressEnter: true },
      { type: "paste", text: "pasted-code-123456" },
      { type: "nav", cmd: "reload" },
    ];
    for (const payload of inputs) {
      const inpRes = await rawHttpRequest(srv.baseUrl, "POST", `/api/admin/slots/${srv.ctx.slotId}/login/input`, {
        token: srv.ctx.adminToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(inpRes.status, 200);
    }
    assert.equal(srv.harness.inputLog[0].x, 1023);
    assert.equal(srv.harness.inputLog[0].y, 0);
    assert.ok(srv.harness.inputLog.some((e) => e.op === "insertText" && e.text === "pasted-code-123456"));

    // Connect SSE stream and capture events
    const sseChunks = [];
    const sseDone = new Promise((resolve) => {
      const url = new URL(`/api/admin/slots/${srv.ctx.slotId}/login/stream`, srv.baseUrl);
      const req = http.get(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          headers: { Authorization: `Bearer ${srv.ctx.adminToken}` },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(res.headers["content-type"], /text\/event-stream/);
          res.on("data", (chunk) => sseChunks.push(chunk.toString("utf8")));
          res.on("end", () => resolve(sseChunks.join("")));
        }
      );
      req.end();
    });

    await new Promise((r) => setTimeout(r, 40));

    // Seed stale lock file again to verify stopLogin reclaims locks too
    fs.writeFileSync(path.join(srv.ctx.profileDir, "SingletonLock"), "recreated-lock");

    // Simulate pagehide navigator.sendBeacon with Content-Type: text/plain and raw text payload
    const stopBeaconRes = await rawHttpRequest(srv.baseUrl, "POST", `/api/admin/slots/${srv.ctx.slotId}/login/stop`, {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ reason: "pagehide" }),
    });
    assert.equal(stopBeaconRes.status, 200);
    assert.equal(stopBeaconRes.json.ok, true);
    assert.equal(stopBeaconRes.json.stopped, true);
    assert.equal(stopBeaconRes.json.state, "idle");

    const sseOutput = await sseDone;
    assert.match(sseOutput, /event: frame/);
    assert.match(sseOutput, /event: closed/);
    assert.match(sseOutput, /event: done/);

    // Verify stubborn Chromium & Xvfb both received SIGTERM -> escalated to SIGKILL and X11 locks removed
    const browserProc = srv.harness.createdBrowsers[0];
    const xvfbProc = srv.harness.createdXvfbs[0];
    assert.deepEqual(browserProc.signals, ["SIGTERM", "SIGKILL"]);
    assert.deepEqual(xvfbProc.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(srv.harness.fakeFsState.size, 0, "X11 lock & socket files must be cleaned");
    assert.equal(fs.existsSync(path.join(srv.ctx.profileDir, "SingletonLock")), false);
    assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);

    // Repeat stop with empty body (sendBeacon(url) without payload) must be idempotent and NOT double-resume!
    const emptyBeaconRes = await rawHttpRequest(srv.baseUrl, "POST", `/api/admin/slots/${srv.ctx.slotId}/login/stop`, {
      token: srv.ctx.adminToken,
    });
    assert.equal(emptyBeaconRes.status, 200);
    assert.equal(emptyBeaconRes.json.ok, true);
    assert.equal(emptyBeaconRes.json.alreadyStopped, true);
    assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);
  } finally {
    await srv.close();
  }
});

// ==================== TEST 3: FAILURE, CRASH, SSE DISCONNECT GRACE & STOPALL CLEANUP ====================

test("Remote login guarantees cleanup & resumeSlotAfterLogin on launch error, unexpected crash, SSE disconnect grace, and stopAll()", async () => {
  // 3A. Launch failure must clean up Xvfb, reclaim locks, and resume slot in finally
  {
    const srv = await startTestServer({
      harnessOpts: {
        launchError: new Error("ERR_PROXY_CONNECTION_FAILED to socks5://127.0.0.1:10808"),
      },
    });
    try {
      const res = await rawHttpRequest(srv.baseUrl, "POST", `/api/admin/slots/${srv.ctx.slotId}/login/start`, {
        token: srv.ctx.adminToken,
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(res.status, 502);
      assert.equal(res.json.code, "PROXY_10808_ERROR");
      assert.deepEqual(srv.slotPool.suspendCalls, [srv.ctx.slotId]);
      assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);
      assert.equal(srv.harness.fakeFsState.size, 0);
      assert.equal(srv.loginManager.hasActiveSession(srv.ctx.slotId), false);
    } finally {
      await srv.close();
    }
  }

  // 3B. Unexpected Xvfb crash must reap Chromium & resume slot automatically
  {
    const srv = await startTestServer({ harnessOpts: { ignoreBrowserSigterm: true } });
    try {
      const startRes = await srv.loginManager.startLogin(srv.ctx.slotId, srv.ctx.adminId);
      assert.equal(startRes.state, "remote_browser");
      const xvfbProc = srv.harness.createdXvfbs[0];
      const browserProc = srv.harness.createdBrowsers[0];

      // Simulate unexpected Xvfb crash
      xvfbProc.exitCode = 1;
      xvfbProc.emit("exit", 1, null);

      await new Promise((r) => setTimeout(r, 150));
      assert.equal(srv.loginManager.hasActiveSession(srv.ctx.slotId), false);
      assert.deepEqual(browserProc.signals, ["SIGTERM", "SIGKILL"]);
      assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);
    } finally {
      await srv.close();
    }
  }

  // 3C. SSE client disconnect triggers grace timeout cleanup + resumeSlotAfterLogin
  {
    const srv = await startTestServer();
    try {
      await srv.loginManager.startLogin(srv.ctx.slotId, srv.ctx.adminId);
      const url = new URL(`/api/admin/slots/${srv.ctx.slotId}/login/stream`, srv.baseUrl);
      await new Promise((resolve) => {
        const req = http.get(
          {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            headers: { Authorization: `Bearer ${srv.ctx.adminToken}` },
          },
          (res) => {
            res.once("data", () => {
              req.destroy();
              resolve();
            });
          }
        );
        req.on("error", () => {});
        req.end();
      });

      // disconnectGraceMs is 60ms in startTestServer
      await new Promise((r) => setTimeout(r, 180));
      assert.equal(srv.loginManager.hasActiveSession(srv.ctx.slotId), false);
      assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);
    } finally {
      await srv.close();
    }
  }

  // 3D. stopAll() gracefully tears down all active sessions and resumes all suspended slots
  {
    const srv = await startTestServer();
    try {
      await srv.loginManager.startLogin(srv.ctx.slotId, srv.ctx.adminId);
      assert.equal(srv.loginManager.hasActiveSession(srv.ctx.slotId), true);
      const stopAllRes = await srv.loginManager.stopAll();
      assert.equal(stopAllRes.ok, true);
      assert.deepEqual(stopAllRes.stoppedSlots, [srv.ctx.slotId]);
      assert.equal(srv.loginManager.hasActiveSession(srv.ctx.slotId), false);
      assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);
    } finally {
      await srv.close();
    }
  }

  // 3E. Unexpected browser context close triggers Xvfb SIGKILL reaper & slot resume
  {
    const srv = await startTestServer({ harnessOpts: { ignoreXvfbSigterm: true } });
    try {
      await srv.loginManager.startLogin(srv.ctx.slotId, srv.ctx.adminId);
      const session = srv.loginManager.sessions.get(srv.ctx.slotId);
      const xvfbProc = srv.harness.createdXvfbs[0];
      session.context.emit("close");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(srv.loginManager.hasActiveSession(srv.ctx.slotId), false);
      assert.deepEqual(xvfbProc.signals, ["SIGTERM", "SIGKILL"]);
      assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);
    } finally {
      await srv.close();
    }
  }

  // 3F. Preemptive stopLogin while startLogin is mid-launch aborts launch and resumes slot once
  {
    const srv = await startTestServer({ harnessOpts: { launchDelayMs: 90 } });
    try {
      const startP = srv.loginManager.startLogin(srv.ctx.slotId, srv.ctx.adminId);
      await new Promise((r) => setTimeout(r, 25));
      const stopRes = await srv.loginManager.stopLogin(srv.ctx.slotId, { reason: "pagehide" });
      await assert.rejects(startP, /Sign-in session cancelled/);
      assert.equal(stopRes.ok, true);
      assert.equal(srv.loginManager.hasActiveSession(srv.ctx.slotId), false);
      assert.deepEqual(srv.slotPool.suspendCalls, [srv.ctx.slotId]);
      assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);
    } finally {
      await srv.close();
    }
  }

  // 3G. Detecting signed_in via getStatus completes login, emits signed_in + done SSE, cleans up, and resumes slot
  {
    const srv = await startTestServer();
    try {
      await srv.loginManager.startLogin(srv.ctx.slotId, srv.ctx.adminId);
      const chunks = [];
      const streamDone = new Promise((resolve) => {
        const url = new URL(`/api/admin/slots/${srv.ctx.slotId}/login/stream`, srv.baseUrl);
        const req = http.get(
          {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            headers: { Authorization: `Bearer ${srv.ctx.adminToken}` },
          },
          (res) => {
            res.on("data", (c) => chunks.push(c.toString("utf8")));
            res.on("end", () => resolve(chunks.join("")));
          }
        );
        req.end();
      });
      await new Promise((r) => setTimeout(r, 30));
      srv.harness.setInspectState("signed_in");
      const stRes = await rawHttpRequest(srv.baseUrl, "GET", `/api/admin/slots/${srv.ctx.slotId}/login/status`, {
        token: srv.ctx.adminToken,
      });
      assert.equal(stRes.status, 200);
      assert.equal(stRes.json.state, "signed_in");
      const sseText = await streamDone;
      assert.match(sseText, /event: signed_in/);
      assert.match(sseText, /event: done/);
      assert.equal(srv.loginManager.hasActiveSession(srv.ctx.slotId), false);
      assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);
    } finally {
      await srv.close();
    }
  }
});

// ==================== TEST 4: RELAY CONFIG MASKING, NO PLAINTEXT SECRET, ROTATION & LEGACY 404 ====================

test("Relay config masking, plaintext write rejection, secret rotation (zero plaintext leak), and legacy deploy-command/config 404", async () => {
  const srv = await startTestServer();
  try {
    const initialSecret = srv.ctx.initialSecret;

    // GET /api/admin/relay/config returns masked secret and NEVER plaintext
    const getCfg = await rawHttpRequest(srv.baseUrl, "GET", "/api/admin/relay/config", {
      token: srv.ctx.adminToken,
    });
    assert.equal(getCfg.status, 200);
    assert.equal(getCfg.json.ok, true);
    assert.equal(getCfg.json.config.relayProvider, "local-10808");
    assert.equal(getCfg.json.config.relayMode, "local-10808-stream");
    assert.equal(getCfg.json.config.relaySecretConfigured, true);
    assert.equal(getCfg.json.config.relaySecretMasked, `${initialSecret.slice(0, 4)}****${initialSecret.slice(-4)}`);
    assert.ok(!getCfg.text.includes(initialSecret), "GET relay/config must NEVER leak plaintext secret");

    // PUT /api/admin/relay/config rejects plaintext secret fields & external worker switch
    for (const badPatch of [
      { relay_secret: "b".repeat(64) },
      { relaySecret: "c".repeat(64) },
      { secret: "d".repeat(64) },
      { relay_provider: "cloudflare-worker" },
      { relayProvider: "cloudflare-worker" },
      { default_proxy: "ftp://127.0.0.1:21" },
    ]) {
      const badRes = await rawHttpRequest(srv.baseUrl, "PUT", "/api/admin/relay/config", {
        token: srv.ctx.adminToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(badPatch),
      });
      assert.equal(badRes.status, 400, `Expected 400 for badPatch ${JSON.stringify(badPatch)}`);
      assert.ok(!badRes.text.includes(initialSecret));
    }

    // Secret in DB remains completely unchanged
    const secretAfterBad = srv.ctx.db.prepare("SELECT value FROM system_config WHERE key = 'relay_secret'").get().value;
    assert.equal(secretAfterBad, initialSecret);

    // Valid PUT updates proxy/domain/chunk and triggers slotPool.reloadSlots()
    const okPut = await rawHttpRequest(srv.baseUrl, "PUT", "/api/admin/relay/config", {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        default_proxy: "socks5://127.0.0.1:10809",
        site_domain: "gemini-new.example.com",
        chunk_size_bytes: 8 * 1024 * 1024,
      }),
    });
    assert.equal(okPut.status, 200);
    assert.equal(okPut.json.ok, true);
    assert.equal(okPut.json.config.defaultProxy, "socks5h://127.0.0.1:10809");
    assert.equal(okPut.json.config.siteDomain, "gemini-new.example.com");
    assert.equal(okPut.json.config.chunkSizeBytes, 8 * 1024 * 1024);
    assert.equal(okPut.json.config.relayProvider, "local-10808");
    assert.equal(srv.slotPool.reloadCalls, 1);
    assert.ok(!okPut.text.includes(initialSecret));

    // POST /api/admin/relay/rotate-secret rotates DB secret and leaks NEITHER old nor new plaintext secret
    const rotRes = await rawHttpRequest(srv.baseUrl, "POST", "/api/admin/relay/rotate-secret", {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(rotRes.status, 200);
    assert.equal(rotRes.json.ok, true);
    assert.equal(rotRes.json.invalidatedPreviousTokens, true);
    assert.ok(rotRes.json.rotatedAt);

    const newSecret = srv.ctx.db.prepare("SELECT value FROM system_config WHERE key = 'relay_secret'").get().value;
    assert.notEqual(newSecret, initialSecret);
    assert.match(newSecret, /^[0-9a-f]{64}$/);
    assert.equal(rotRes.json.relaySecretMasked, `${newSecret.slice(0, 4)}****${newSecret.slice(-4)}`);
    assert.ok(!rotRes.text.includes(initialSecret), "Rotate response must not leak old secret");
    assert.ok(!rotRes.text.includes(newSecret), "Rotate response must not leak new secret");

    // Admin hitting removed legacy endpoints MUST receive 404 NOT_FOUND with zero secret leakage
    for (const [method, legacyPath] of [
      ["POST", "/api/admin/relay/deploy-command"],
      ["GET", "/api/admin/config"],
      ["PUT", "/api/admin/config"],
      ["PUT", "/api/admin/relay/nodes"],
    ]) {
      const legacyRes = await rawHttpRequest(srv.baseUrl, method, legacyPath, {
        token: srv.ctx.adminToken,
        headers: { "Content-Type": "application/json" },
        body: method === "GET" ? undefined : "{}",
      });
      assert.equal(legacyRes.status, 404, `Expected 404 for removed ${method} ${legacyPath}`);
      assert.equal(legacyRes.json.code, "NOT_FOUND");
      assert.ok(!legacyRes.text.includes(newSecret));
      assert.ok(!legacyRes.text.includes(initialSecret));
    }
  } finally {
    await srv.close();
  }
});

// ==================== TEST 5: OVERVIEW, PROXY TEST DIAGNOSTICS, USERS CRUD & SLOTS CRUD/RESET ====================

test("Overview aggregation, 10808 proxy test diagnostics, users CRUD & slots CRUD/reset work end-to-end", async () => {
  let proxyShouldSucceed = true;
  const srv = await startTestServer({
    activeUploadsCount: 4,
    proxyTestImpl: async (proxyUrl, targetUrl) => {
      assert.equal(targetUrl, "https://www.google.com/generate_204", "Probe target must stay locked to prevent SSRF");
      if (proxyShouldSucceed) {
        return { ok: true, tcpOpen: true, latencyMs: 52, httpStatus: 204, error: null };
      }
      return { ok: false, tcpOpen: false, latencyMs: null, httpStatus: 0, error: "TCP 127.0.0.1:10808 unreachable" };
    },
  });

  try {
    // 1. Overview aggregation
    const ov = await rawHttpRequest(srv.baseUrl, "GET", "/api/admin/overview", {
      token: srv.ctx.adminToken,
    });
    assert.equal(ov.status, 200);
    assert.equal(ov.json.ok, true);
    assert.equal(ov.json.relayMode, "local-10808-stream");
    assert.equal(ov.json.storagePolicy, "zero-business-data-on-disk");
    assert.equal(ov.json.activeUploads, 4);
    assert.equal(ov.json.queueDepth, 3);
    assert.equal(ov.json.proxy.ok, true);
    assert.equal(ov.json.proxy.latencyMs, 52);
    assert.equal(ov.json.signedInSlotsCount, 1);
    assert.equal(ov.json.usersCount, 2);
    assert.equal(ov.json.slotsCount, 1);
    assert.ok(!ov.text.includes(srv.ctx.initialSecret));

    // 2. Proxy test: healthy, unreachable, and invalid URL
    const pOk = await rawHttpRequest(srv.baseUrl, "POST", "/api/admin/proxy/test", {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proxyUrl: "socks5h://127.0.0.1:10808", targetUrl: "http://169.254.169.254/latest" }),
    });
    assert.equal(pOk.status, 200);
    assert.equal(pOk.json.ok, true);
    assert.equal(pOk.json.latencyMs, 52);
    assert.equal(pOk.json.message, "Connected (latency 52 ms)");

    proxyShouldSucceed = false;
    const pFail = await rawHttpRequest(srv.baseUrl, "POST", "/api/admin/proxy/test", {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(pFail.status, 200);
    assert.equal(pFail.json.ok, false);
    assert.equal(pFail.json.code, "PROXY_10808_ERROR");

    const pBad = await rawHttpRequest(srv.baseUrl, "POST", "/api/admin/proxy/test", {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proxyUrl: "file:///etc/passwd" }),
    });
    assert.equal(pBad.status, 400);
    assert.equal(pBad.json.code, "PROXY_10808_ERROR");

    // 3. Users CRUD
    const uList = await rawHttpRequest(srv.baseUrl, "GET", "/api/admin/users", {
      token: srv.ctx.adminToken,
    });
    assert.equal(uList.status, 200);
    assert.equal(uList.json.users.length, 2);
    assert.ok(!uList.text.includes("password_hash"));

    const uCreate = await rawHttpRequest(srv.baseUrl, "POST", "/api/admin/users", {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "alice-password", role: "user", slotId: srv.ctx.slotId }),
    });
    assert.equal(uCreate.status, 201);
    const aliceId = uCreate.json.id;
    assert.equal(uCreate.json.user.username, "alice");
    assert.equal(uCreate.json.user.slotId, srv.ctx.slotId);

    // Duplicate username returns 409
    const uDup = await rawHttpRequest(srv.baseUrl, "POST", "/api/admin/users", {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "another-password" }),
    });
    assert.equal(uDup.status, 409);

    // Self-demote & self-delete rejected with 400 FORBIDDEN
    const selfDemote = await rawHttpRequest(srv.baseUrl, "PATCH", `/api/admin/users/${srv.ctx.adminId}`, {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "user" }),
    });
    assert.equal(selfDemote.status, 400);
    assert.equal(selfDemote.json.code, "FORBIDDEN");

    const selfDel = await rawHttpRequest(srv.baseUrl, "DELETE", `/api/admin/users/${srv.ctx.adminId}`, {
      token: srv.ctx.adminToken,
    });
    assert.equal(selfDel.status, 400);
    assert.equal(selfDel.json.code, "FORBIDDEN");

    // Disabling user immediately evicts their web_sessions
    srv.ctx.db
      .prepare("INSERT INTO web_sessions(token, user_id, expires_at) VALUES (?, ?, ?)")
      .run("alice-session-tok", aliceId, Date.now() + 60000);
    const uDisable = await rawHttpRequest(srv.baseUrl, "PATCH", `/api/admin/users/${aliceId}`, {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(uDisable.status, 200);
    assert.equal(uDisable.json.user.enabled, false);
    const aliceSessions = srv.ctx.db.prepare("SELECT COUNT(*) AS c FROM web_sessions WHERE user_id = ?").get(aliceId).c;
    assert.equal(aliceSessions, 0);

    const uDelete = await rawHttpRequest(srv.baseUrl, "DELETE", `/api/admin/users/${aliceId}`, {
      token: srv.ctx.adminToken,
    });
    assert.equal(uDelete.status, 200);
    assert.equal(uDelete.json.deleted, true);

    // 4. Slots CRUD + Reset (stops active login, calls slotPool.resetSlot, cleans cache dir & locks)
    const sCreate = await rawHttpRequest(srv.baseUrl, "POST", "/api/admin/slots", {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Gemini-Slot-Beta", description: "备用槽位", proxyOverride: "socks5://127.0.0.1:10808" }),
    });
    assert.equal(sCreate.status, 201);
    const betaId = sCreate.json.id;
    assert.equal(sCreate.json.slot.name, "Gemini-Slot-Beta");
    assert.equal(sCreate.json.slot.proxyOverride, "socks5h://127.0.0.1:10808");
    assert.ok(fs.existsSync(sCreate.json.slot.profile_dir));

    // Start login on beta slot, seed cache dir, then POST /reset
    await srv.loginManager.startLogin(betaId, srv.ctx.adminId);
    const betaCacheDir = path.join(srv.ctx.cacheDir, `gemini-chrome-cache-${betaId}`);
    fs.mkdirSync(betaCacheDir, { recursive: true });
    fs.writeFileSync(path.join(betaCacheDir, "cache.dat"), "temp");

    const sReset = await rawHttpRequest(srv.baseUrl, "POST", `/api/admin/slots/${betaId}/reset`, {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(sReset.status, 200);
    assert.equal(sReset.json.reset, true);
    assert.equal(sReset.json.cacheCleaned, true);
    assert.equal(fs.existsSync(betaCacheDir), false, "Slot cache dir must be cleaned on reset");
    assert.equal(srv.loginManager.hasActiveSession(betaId), false);
    assert.ok(srv.slotPool.resetCalls.includes(betaId));

    // PATCH disable + DELETE slot
    const sPatch = await rawHttpRequest(srv.baseUrl, "PATCH", `/api/admin/slots/${betaId}`, {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false, description: "已停用" }),
    });
    assert.equal(sPatch.status, 200);
    assert.equal(sPatch.json.slot.enabled, false);

    const sDel = await rawHttpRequest(srv.baseUrl, "DELETE", `/api/admin/slots/${betaId}`, {
      token: srv.ctx.adminToken,
    });
    assert.equal(sDel.status, 200);
    assert.equal(sDel.json.deleted, true);
    assert.equal(fs.existsSync(sCreate.json.slot.profile_dir), false);
  } finally {
    await srv.close();
  }
});

// ==================== TEST 6: DIRECT UNIT TESTS FOR terminateChildProcess & startPrivateXvfb ====================

test("terminateChildProcess & startPrivateXvfb: deterministic SIGTERM -> SIGKILL escalation & X11 lock cleanup", async () => {
  const stubborn = new FakeChildProcess(61234, { ignoreSigterm: true });
  const res = await terminateChildProcess(stubborn, { sigtermTimeoutMs: 30, sigkillTimeoutMs: 30 });
  assert.equal(res.exited, true);
  assert.equal(res.signalUsed, "SIGKILL");
  assert.deepEqual(stubborn.signals, ["SIGTERM", "SIGKILL"]);

  const fakeFs = new Set(["/tmp/.X90-lock"]);
  const spawned = [];
  const xvfb = await startPrivateXvfb({
    findXvfbBinaryFn: () => "/usr/bin/Xvfb",
    fsOps: {
      existsSync: (p) => fakeFs.has(p),
      rmSync: (p) => fakeFs.delete(p),
    },
    spawnFn: (bin, args) => {
      const display = args[0];
      const num = Number(display.slice(1));
      const proc = new FakeChildProcess(62000, { ignoreSigterm: true });
      spawned.push({ bin, args, proc });
      fakeFs.add(`/tmp/.X${num}-lock`);
      fakeFs.add(`/tmp/.X11-unix/X${num}`);
      return proc;
    },
    sigtermTimeoutMs: 30,
    sigkillTimeoutMs: 30,
    pollIntervalMs: 10,
  });

  assert.ok(xvfb);
  assert.equal(xvfb.display, ":91", "Must skip occupied :90 and allocate :91");
  const stopRes1 = await xvfb.stop();
  const stopRes2 = await xvfb.stop();
  assert.equal(stopRes1.exited, true);
  assert.equal(stopRes1.signalUsed, "SIGKILL");
  assert.deepEqual(stopRes1, stopRes2, "xvfb.stop() must be idempotent");
  assert.equal(fakeFs.has("/tmp/.X91-lock"), false);
  assert.equal(fakeFs.has("/tmp/.X11-unix/X91"), false);
});

// ==================== TEST 7: PRE-JSON MOUNT ORDER, SENDBEACON VARIANTS & SSE KEEP-ALIVE ====================

test("Pre-JSON mount order (matching server.mjs): sendBeacon stop variants return idempotent 200 and SSE emits ': keep-alive' heartbeat", async () => {
  const srv = await startTestServer({
    mountAtRoot: true,
    mountBeforeGlobalJson: true,
    heartbeatIntervalMs: 35,
    harnessOpts: {
      ignoreBrowserSigterm: true,
      ignoreXvfbSigterm: true,
    },
  });
  try {
    // 1. Start login session
    const startRes = await rawHttpRequest(srv.baseUrl, "POST", `/api/admin/slots/${srv.ctx.slotId}/login/start`, {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ openRemoteBrowser: true }),
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.state, "remote_browser");

    // 2. Attach SSE stream and verify ': keep-alive\n\n' comment arrives before stop
    const sseChunks = [];
    let gotKeepAlive = false;
    let resolveKeepAlive = null;
    const keepAlivePromise = new Promise((resolve) => {
      resolveKeepAlive = resolve;
    });
    const sseDone = new Promise((resolve, reject) => {
      const url = new URL(`/api/admin/slots/${srv.ctx.slotId}/login/stream`, srv.baseUrl);
      const req = http.get(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          headers: { Authorization: `Bearer ${srv.ctx.adminToken}` },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          res.on("data", (chunk) => {
            const str = chunk.toString("utf8");
            sseChunks.push(str);
            if (!gotKeepAlive && sseChunks.join("").includes(": keep-alive\n\n")) {
              gotKeepAlive = true;
              resolveKeepAlive?.();
            }
          });
          res.on("end", () => resolve(sseChunks.join("")));
        }
      );
      req.on("error", reject);
      req.end();
    });

    await Promise.race([
      keepAlivePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for ': keep-alive' SSE heartbeat")), 1500)),
    ]);
    assert.equal(gotKeepAlive, true);

    // 3. Stop via sendBeacon-style application/json Blob payload BEFORE global express.json()
    const stopJsonRes = await rawHttpRequest(srv.baseUrl, "POST", `/api/admin/slots/${srv.ctx.slotId}/login/stop`, {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "pagehide_json_beacon" }),
    });
    assert.equal(stopJsonRes.status, 200);
    assert.equal(stopJsonRes.json.ok, true);
    assert.equal(stopJsonRes.json.stopped, true);
    assert.equal(stopJsonRes.json.reason, "pagehide_json_beacon");
    assert.equal(stopJsonRes.json.state, "idle");

    const sseOutput = await sseDone;
    assert.ok(sseOutput.includes(": keep-alive\n\n"), "SSE stream must emit ': keep-alive\\n\\n' heartbeat comment");
    assert.ok(!sseOutput.includes(": ping\n\n"), "SSE stream must not emit legacy ': ping\\n\\n' comment");
    assert.match(sseOutput, /event: closed/);
    assert.match(sseOutput, /event: done/);

    // Verify stubborn child processes were reaped via SIGTERM -> SIGKILL and slot resumed once
    assert.deepEqual(srv.harness.createdBrowsers[0].signals, ["SIGTERM", "SIGKILL"]);
    assert.deepEqual(srv.harness.createdXvfbs[0].signals, ["SIGTERM", "SIGKILL"]);
    assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);

    // 4. Idempotent repeat stops with empty body, text/plain, and empty application/json must all return 200 without double-resume
    const repeatPayloads = [
      { headers: {}, body: undefined },
      { headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: "pagehide_text_beacon" },
      { headers: { "Content-Type": "application/json" }, body: "" },
    ];
    for (const variant of repeatPayloads) {
      const r = await rawHttpRequest(srv.baseUrl, "POST", `/api/admin/slots/${srv.ctx.slotId}/login/stop`, {
        token: srv.ctx.adminToken,
        headers: variant.headers,
        body: variant.body,
      });
      assert.equal(r.status, 200);
      assert.equal(r.json.ok, true);
      assert.equal(r.json.alreadyStopped, true);
      assert.equal(r.json.state, "idle");
    }
    assert.deepEqual(srv.slotPool.resumeCalls, [srv.ctx.slotId]);

    // 5. Non-stop admin JSON endpoints still enforce strict JSON parsing (malformed JSON returns 400)
    const malformedJson = await rawHttpRequest(srv.baseUrl, "POST", "/api/admin/proxy/test", {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: "{bad-json",
    });
    assert.equal(malformedJson.status, 400);
    assert.equal(malformedJson.json.code, "FORBIDDEN");
  } finally {
    await srv.close();
  }
});

test("Group3-#13: DELETE /api/admin/slots/:id surfaces disk cleanup failure, tracks retryable task inside slotsRoot, and succeeds once unlocked", async () => {
  let simulateLockedOnPosix = process.platform !== "win32";
  const srv = await startTestServer({
    removeDirFn:
      process.platform === "win32"
        ? null
        : (targetDir) => {
            if (simulateLockedOnPosix) {
              const err = new Error("EBUSY: resource busy or locked");
              err.code = "EBUSY";
              throw err;
            }
            fs.rmSync(targetDir, { recursive: true, force: true });
          },
  });
  let holderProc = null;
  try {
    const sCreate = await rawHttpRequest(srv.baseUrl, "POST", "/api/admin/slots", {
      token: srv.ctx.adminToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Gemini-Slot-Locked", description: "测试占用清理" }),
    });
    assert.equal(sCreate.status, 201);
    const slotId = sCreate.json.id;
    const profileDir = sCreate.json.slot.profile_dir;
    const lockFile = path.join(profileDir, "SingletonLock.dat");
    fs.writeFileSync(lockFile, "locked-by-test");

    if (process.platform === "win32") {
      // Spawn an isolated child process with cwd=profileDir (OS-level directory lock on Windows -> real EBUSY on fs.rmSync!)
      const { spawn } = await import("node:child_process");
      holderProc = spawn(process.execPath, ["-e", "process.stdout.write('READY'); setInterval(() => {}, 60000);"], {
        cwd: profileDir,
        stdio: ["ignore", "pipe", "ignore"],
      });
      await new Promise((resolve, reject) => {
        holderProc.stdout.once("data", () => resolve());
        holderProc.once("error", reject);
        setTimeout(resolve, 1500);
      });
    }

    const delRes = await rawHttpRequest(srv.baseUrl, "DELETE", `/api/admin/slots/${slotId}`, {
      token: srv.ctx.adminToken,
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.dbRemoved, true, "DB row must be reported removed");
    assert.equal(delRes.json.diskCleaned, false, "MUST NOT claim diskCleaned=true when profile dir could not be removed!");
    assert.ok(delRes.json.cleanupError, "MUST expose cleanupError instead of swallowing");
    assert.ok(delRes.json.cleanupTask?.id, "MUST persist a retryable cleanupTask");

    // GET /api/admin/slots exposes pendingCleanups visibly
    const listRes = await rawHttpRequest(srv.baseUrl, "GET", "/api/admin/slots", {
      token: srv.ctx.adminToken,
    });
    assert.equal(listRes.status, 200);
    assert.ok(
      Array.isArray(listRes.json.pendingCleanups) &&
        listRes.json.pendingCleanups.some((t) => t.id === delRes.json.cleanupTask.id),
      "GET /api/admin/slots must expose pending cleanup tasks"
    );

    // Retry while still locked -> fails cleanly with diskCleaned=false
    const retryLocked = await rawHttpRequest(
      srv.baseUrl,
      "POST",
      `/api/admin/slots/cleanups/${delRes.json.cleanupTask.id}/retry`,
      { token: srv.ctx.adminToken }
    );
    assert.equal(retryLocked.status, 200);
    assert.equal(retryLocked.json.diskCleaned, false);

    // Release lock -> terminate holder child (Windows) or unlock mock (POSIX) -> retry now removes residual directory cleanly!
    if (holderProc) {
      const exitWait = new Promise((resolve) => holderProc.once("exit", resolve));
      holderProc.kill("SIGKILL");
      await exitWait;
      holderProc = null;
    }
    simulateLockedOnPosix = false;

    const retryUnlocked = await rawHttpRequest(
      srv.baseUrl,
      "POST",
      `/api/admin/slots/cleanups/${delRes.json.cleanupTask.id}/retry`,
      { token: srv.ctx.adminToken }
    );
    assert.equal(retryUnlocked.status, 200);
    assert.equal(retryUnlocked.json.diskCleaned, true);
    assert.equal(fs.existsSync(profileDir), false, "residual slot profile dir must be removed after retry");

    // Safety guard: tampered path outside slotsRoot MUST NEVER be deleted!
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "outside-slots-guard-"));
    try {
      srv.ctx.db
        .prepare(
          `INSERT INTO slot_cleanup_tasks(id, slot_id, slot_name, target_dir, cache_dir, status, attempts, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, '', 'pending', 1, 'tampered', ?, ?)`
        )
        .run("cleanup_tampered", "slot-evil", "evil", outsideDir, new Date().toISOString(), new Date().toISOString());

      const tamperRes = await rawHttpRequest(
        srv.baseUrl,
        "POST",
        "/api/admin/slots/cleanups/cleanup_tampered/retry",
        { token: srv.ctx.adminToken }
      );
      assert.equal(tamperRes.status, 400);
      assert.equal(fs.existsSync(outsideDir), true, "MUST NEVER recursively delete paths outside slotsRoot!");
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    if (holderProc) {
      try { holderProc.kill("SIGKILL"); } catch {}
    }
    await srv.close();
  }
});

// ==================== MILESTONE C: REMOTE LOGIN AUTH TRUTHFULNESS, SLOT HEALTH SYNC & CLUSTER PROXY SYNC ====================

function createInspectDomPageMock({
  url = "https://accounts.google.com/v3/signin",
  cookies = [],
  bodyText = "",
  elements = [],
} = {}) {
  let currentUrl = url;
  const matchElement = (el, selector) => {
    const s = selector.trim();
    if (s === "a, button") return el.tagName === "A" || el.tagName === "BUTTON";
    if (s === "h1, [data-a11y-title-piece], #headingText") {
      return el.tagName === "H1" || Boolean(el.attrs?.["data-a11y-title-piece"]) || el.id === "headingText";
    }
    if (s === "#headingSubtext, [jsname='V67aGc'], p, .yTaH4c") {
      return el.id === "headingSubtext" || el.attrs?.jsname === "V67aGc" || el.tagName === "P" || el.className?.includes("yTaH4c");
    }
    if (s.includes(".ql-editor") && s.includes("rich-textarea")) {
      return el.className?.includes("ql-editor") || el.tagName === "RICH-TEXTAREA" || (el.attrs?.contenteditable === "true" && el.attrs?.role === "textbox");
    }
    if (s.includes("Google Account") || s.includes("Google 账号")) {
      const label = el.attrs?.["aria-label"] || "";
      return (el.tagName === "A" || el.tagName === "BUTTON") && (label.includes("Google Account") || label.includes("Google 账号"));
    }
    if (s.includes("a[href*=\"accounts.google.com\"]") || s.includes("ServiceLogin")) {
      return el.tagName === "A" && /(accounts\.google\.com|ServiceLogin|AccountChooser)/i.test(el.attrs?.href || "");
    }
    if (s.includes("input#identifierId")) return el.tagName === "INPUT" && (el.attrs?.type === "email" || el.id === "identifierId");
    if (s === 'input[type="password"]') return el.tagName === "INPUT" && el.attrs?.type === "password";
    if (s.includes("recaptcha") || s.includes("captcha")) {
      return (el.tagName === "IFRAME" && /recaptcha|captcha/i.test(`${el.attrs?.src || ""} ${el.attrs?.title || ""}`)) || Boolean(el.attrs?.["data-sitekey"]);
    }
    if (s.includes("totpPin")) return el.tagName === "INPUT" && el.attrs?.name === "totpPin";
    return false;
  };

  const makeEl = (spec) => {
    const el = {
      tagName: String(spec.tagName || "DIV").toUpperCase(),
      id: spec.id || "",
      className: spec.className || "",
      children: [],
      _rawText: spec.textContent ?? spec.innerText ?? "",
      innerText: spec.innerText ?? spec.textContent ?? "",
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
            if (tags.includes(ch.tagName) || (tags.some((t) => t.startsWith(".")) && ch.className && tags.some((t) => t.startsWith(".") && ch.className.includes(t.slice(1))))) {
              out.push(ch);
            }
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      cloneNode(deep = false) {
        const copy = makeEl({
          tagName: this.tagName,
          id: this.id,
          className: this.className,
          textContent: this._rawText,
          innerText: this.innerText,
          visible: this.offsetParent !== null,
          attrs: { ...this.attrs },
          children: deep ? this.children.map((c) => c.cloneNode(true)) : [],
        });
        return copy;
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
  const page = {
    isClosed: () => false,
    url: () => currentUrl,
    setUrl(next) {
      currentUrl = next;
    },
    evaluate: async (fn) => {
      const prevWin = globalThis.window;
      const prevDoc = globalThis.document;
      const prevLoc = globalThis.location;
      globalThis.location = { href: currentUrl };
      globalThis.window = {
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", fontSize: "16px" }),
      };
      globalThis.document = {
        body: { innerText: bodyText },
        querySelectorAll: (sel) => wrappedEls.filter((el) => matchElement(el, sel)),
        querySelector: (sel) => wrappedEls.find((el) => matchElement(el, sel)) || null,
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
    cookies: async () => cookies,
  };
  return { page, context };
}

test("Regression (Screenshot 1): inspectLoginPage rejects accountchooser & signed-out Gemini with stale PSID while preserving wizard sub-states", async () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const stalePsid = {
    name: "__Secure-1PSID",
    value: "g.a000stale-psid-value-1234567890",
    domain: ".google.com",
    path: "/",
    expires: futureExp,
  };
  const chooserUrl =
    "https://accounts.google.com/v3/signin/accountchooser?continue=https://gemini.google.com/app&ec=GAZAkgU&followup=https://gemini.google.com/app";

  // 1. Screenshot 1 exact accountchooser URL + stale PSID -> NEVER signed_in
  {
    const { page, context } = createInspectDomPageMock({
      url: chooserUrl,
      cookies: [stalePsid],
      bodyText: "选择账号\nlemimusii@gmail.com\n已退出账号",
      elements: [{ tagName: "H1", innerText: "选择账号" }],
    });
    const res = await inspectLoginPage(page, context);
    assert.notEqual(res.state, "signed_in");
    assert.equal(res.state, "waiting");
    assert.equal(res.reason, "google_account_chooser");
  }

  // 2. Signed-out Gemini /app with .ql-editor + Sign-in link + stale PSID -> NEVER signed_in
  {
    const { page, context } = createInspectDomPageMock({
      url: "https://gemini.google.com/app",
      cookies: [stalePsid],
      bodyText: "Meet Gemini, your personal AI assistant",
      elements: [
        { tagName: "DIV", className: "ql-editor" },
        { tagName: "A", textContent: "立即登录", attrs: { href: "https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app" } },
      ],
    });
    const res = await inspectLoginPage(page, context);
    assert.notEqual(res.state, "signed_in");
    assert.equal(res.state, "waiting");
  }

  // 2b. HIGH-02 & M3: <button><mat-icon>login</mat-icon><span>Sign in</span></button> + "You've been signed out" + .ql-editor + stale companion cookies
  {
    const staleSapisid = {
      name: "SAPISID",
      value: "stale-sapisid-value-123456",
      domain: ".google.com",
      path: "/",
      expires: futureExp,
    };
    const { page, context } = createInspectDomPageMock({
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
    const res = await inspectLoginPage(page, context);
    assert.notEqual(res.state, "signed_in");
    assert.equal(res.state, "waiting");
    assert.equal(res.reason, "gemini_sign_in_prompt");
  }

  // 2c. Signed-in account avatar link using SignOutOptions + aria-label="Google Account: Test User (tester@example.com)" -> MUST classify as signed_in
  {
    const { page, context } = createInspectDomPageMock({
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
    const res = await inspectLoginPage(page, context);
    assert.equal(res.state, "signed_in");
    assert.equal(res.googleAccount, "Google Account: Test User (tester@example.com)");
  }

  // 2d. ServiceLogin link without signed-in account aria-label remains rejected
  {
    const { page, context } = createInspectDomPageMock({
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
    const res = await inspectLoginPage(page, context);
    assert.notEqual(res.state, "signed_in");
    assert.equal(res.state, "waiting");
    assert.equal(res.reason, "gemini_sign_in_prompt");
  }

  // 3. Wizard sub-states (email / password / captcha_detected) remain intact on accounts.google.com
  {
    const emailMock = createInspectDomPageMock({
      url: "https://accounts.google.com/v3/signin/identifier?continue=https://gemini.google.com/app",
      cookies: [stalePsid],
      elements: [{ tagName: "INPUT", id: "identifierId", attrs: { type: "email" } }],
    });
    assert.equal((await inspectLoginPage(emailMock.page, emailMock.context)).state, "email");

    const passMock = createInspectDomPageMock({
      url: "https://accounts.google.com/v3/signin/challenge/pwd?continue=https://gemini.google.com/app",
      cookies: [stalePsid],
      elements: [{ tagName: "INPUT", attrs: { type: "password" } }],
    });
    assert.equal((await inspectLoginPage(passMock.page, passMock.context)).state, "password");

    const captchaMock = createInspectDomPageMock({
      url: "https://accounts.google.com/v3/signin/challenge/recaptcha?continue=https://gemini.google.com/app",
      cookies: [stalePsid],
      elements: [{ tagName: "IFRAME", attrs: { src: "https://www.google.com/recaptcha/api2/anchor" } }],
    });
    assert.equal((await inspectLoginPage(captchaMock.page, captchaMock.context)).state, "captcha_detected");
  }
});

test("Regression: accountchooser -> gemini.google.com/app saves storage-state.json (interactive & fast-path) and hydrates SlotPoolManager + /api/admin/slots + /api/admin/overview", async () => {
  for (const openRemoteBrowser of [true, false]) {
    const ctx = createIsolatedDb(`sync-${openRemoteBrowser ? "interactive" : "fast"}`);
    ctx.db.exec(`
      CREATE TABLE IF NOT EXISTS user_conversations (
        user_id TEXT NOT NULL,
        slot_id TEXT NOT NULL,
        cid TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, slot_id, cid)
      );
    `);

    const events = [];
    const harness = createFakeBrowserHarness({ events, inspectState: "waiting" });
    let poolLaunchCount = 0;
    const realPool = createSlotPool({
      db: ctx.db,
      cacheBaseDir: ctx.cacheDir,
      launchContextFn: async () => {
        poolLaunchCount += 1;
        throw new Error("Should not launch Chromium synchronously during resumeSlotAfterLogin");
      },
      testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 22, httpStatus: 204 }),
      reclaimProfileLockFn: async () => ({ killed: [] }),
    });

    const storageWrites = [];
    let currentStep = openRemoteBrowser ? "accountchooser" : "signed_in";
    const chooserUrl =
      "https://accounts.google.com/v3/signin/accountchooser?continue=https://gemini.google.com/app&ec=GAZAkgU";

    const wrappedLaunch = async (profileDir, launchOpts) => {
      const browserCtx = await harness.launchPersistentContext(profileDir, launchOpts);
      browserCtx.cookies = async () => [
        {
          name: "__Secure-1PSID",
          value: "g.a000genuine-psid-value-1234567890",
          domain: ".google.com",
          path: "/",
          expires: Math.floor(Date.now() / 1000) + 3600,
        },
        {
          name: "SAPISID",
          value: "genuine-sapisid-value",
          domain: ".google.com",
          path: "/",
          expires: Math.floor(Date.now() / 1000) + 3600,
        },
      ];
      browserCtx.storageState = async ({ path: outPath } = {}) => {
        const payload = { cookies: await browserCtx.cookies(), origins: [] };
        if (outPath) {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, JSON.stringify(payload), "utf8");
          storageWrites.push(outPath);
        }
        return payload;
      };
      browserCtx._page.url = () =>
        currentStep === "signed_in" ? "https://gemini.google.com/app" : chooserUrl;
      return browserCtx;
    };

    const inspectFn = async () => {
      if (currentStep === "signed_in") {
        return {
          state: "signed_in",
          heading: "Google 登录已完成",
          hint: "real-user@gmail.com",
          googleAccount: "Google Account: Real User (real-user@gmail.com)",
          url: "https://gemini.google.com/app",
        };
      }
      return {
        state: "waiting",
        reason: "google_account_chooser",
        heading: "请选择 Google 账号",
        hint: "点击账号完成登录",
        url: chooserUrl,
      };
    };

    const resumeSpyCalls = [];
    const origResume = realPool.resumeSlotAfterLogin.bind(realPool);
    realPool.resumeSlotAfterLogin = async (slotId, opts) => {
      resumeSpyCalls.push({ slotId, opts });
      return origResume(slotId, opts);
    };

    const loginManager = createSlotLoginManager({
      db: ctx.db,
      slotPool: realPool,
      launchPersistentContext: wrappedLaunch,
      spawnFn: harness.spawnFn,
      findXvfbBinaryFn: () => "/usr/bin/Xvfb",
      fsOps: harness.fakeFsOps,
      reclaimStaleProfileLocks: harness.reclaimFn,
      inspectLoginPageFn: inspectFn,
      cacheBaseDir: ctx.cacheDir,
      disconnectGraceMs: 100,
      xvfbStopTimeoutMs: 40,
      browserCloseTimeoutMs: 300,
      browserKillTimeoutMs: 80,
      heartbeatIntervalMs: 5000,
      watchIntervalMs: 5000,
      postNavigateWaitMs: 0,
    });

    const app = express();
    app.use(express.json({ limit: "2mb" }));
    app.use(
      "/api/admin",
      createAdminRouter({
        db: ctx.db,
        slotPool: realPool,
        loginManager,
        requireAuth: createAuthMiddleware(ctx.db),
        testProxyUpstreamFn: async () => ({ ok: true, tcpOpen: true, latencyMs: 22, httpStatus: 204 }),
        reclaimProfileLockFn: harness.reclaimFn,
        slotsDir: ctx.slotsDir,
        cacheBaseDir: ctx.cacheDir,
      })
    );
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const startRes = await rawHttpRequest(baseUrl, "POST", `/api/admin/slots/${ctx.slotId}/login/start`, {
        token: ctx.adminToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ openRemoteBrowser }),
      });
      assert.equal(startRes.status, 200);

      let completionPayload = startRes.json;
      if (openRemoteBrowser) {
        assert.equal(startRes.json.state, "remote_browser");
        // While on accountchooser, /login/status MUST stay waiting (not signed_in)
        const waitingRes = await rawHttpRequest(baseUrl, "GET", `/api/admin/slots/${ctx.slotId}/login/status`, {
          token: ctx.adminToken,
        });
        assert.equal(waitingRes.status, 200);
        assert.equal(waitingRes.json.state, "waiting");

        // Transition to genuine Gemini /app
        currentStep = "signed_in";
        const signedInRes = await rawHttpRequest(baseUrl, "GET", `/api/admin/slots/${ctx.slotId}/login/status`, {
          token: ctx.adminToken,
        });
        assert.equal(signedInRes.status, 200);
        completionPayload = signedInRes.json;
      }

      assert.equal(completionPayload.state, "signed_in");
      assert.equal(completionPayload.url, "https://gemini.google.com/app");

      // storage-state.json must be saved atomically
      const expectedStatePath = path.join(path.dirname(ctx.profileDir), "storage-state.json");
      assert.equal(fs.existsSync(expectedStatePath), true, `storage-state.json must exist (openRemoteBrowser=${openRemoteBrowser})`);
      const savedState = JSON.parse(fs.readFileSync(expectedStatePath, "utf8"));
      assert.ok(savedState.cookies.some((c) => c.name === "__Secure-1PSID"));
      assert.ok(storageWrites.length >= 1);

      // resumeSlotAfterLogin received verifiedLogin & did not launch Chromium
      assert.equal(resumeSpyCalls.length, 1);
      assert.equal(resumeSpyCalls[0].opts?.verifiedLogin?.googleSignedIn, true);
      assert.equal(poolLaunchCount, 0);

      // Immediate truth across listSlotStatuses(), /api/admin/slots, and /api/admin/overview
      const statuses = await realPool.listSlotStatuses();
      assert.equal(statuses[0].googleSignedIn, true);
      assert.equal(statuses[0].online, true);
      assert.match(statuses[0].googleAccount, /real-user@gmail\.com/);

      const slotsRes = await rawHttpRequest(baseUrl, "GET", "/api/admin/slots", { token: ctx.adminToken });
      assert.equal(slotsRes.status, 200);
      assert.equal(slotsRes.json.slots[0].googleSignedIn, true);
      assert.equal(slotsRes.json.slots[0].online, true);
      assert.match(slotsRes.json.slots[0].googleAccount, /real-user@gmail\.com/);

      const ovRes = await rawHttpRequest(baseUrl, "GET", "/api/admin/overview", { token: ctx.adminToken });
      assert.equal(ovRes.status, 200);
      assert.equal(ovRes.json.signedInSlotsCount, 1);
      assert.equal(ovRes.json.slotsCount, 1);
      assert.equal(ovRes.json.slots[0].googleSignedIn, true);
      assert.equal(ovRes.json.slots[0].online, true);
    } finally {
      await loginManager.stopAll();
      await realPool.shutdownAll();
      await new Promise((resolve) => server.close(resolve));
      ctx.db.close();
    }
  }
});

test("Regression: _completeLoginAndResume aborts completion if pre-completion re-verify bounces back to accounts.google.com", async () => {
  const ctx = createIsolatedDb("reverify-bounce");
  const events = [];
  const slotPool = createFakeSlotPool(events);
  const harness = createFakeBrowserHarness({ events, inspectState: "waiting" });

  let inspectCalls = 0;
  const loginManager = createSlotLoginManager({
    db: ctx.db,
    slotPool,
    launchPersistentContext: harness.launchPersistentContext,
    spawnFn: harness.spawnFn,
    findXvfbBinaryFn: () => "/usr/bin/Xvfb",
    fsOps: harness.fakeFsOps,
    reclaimStaleProfileLocks: harness.reclaimFn,
    inspectLoginPageFn: async () => {
      inspectCalls += 1;
      return {
        state: "waiting",
        reason: "google_account_chooser",
        heading: "选择账号",
        hint: "已退出账号",
        url: "https://accounts.google.com/v3/signin/accountchooser?continue=https://gemini.google.com/app",
      };
    },
    cacheBaseDir: ctx.cacheDir,
    watchIntervalMs: 5000,
    postNavigateWaitMs: 0,
  });

  try {
    await loginManager.startLogin(ctx.slotId, ctx.adminId, { openRemoteBrowser: true });
    const session = loginManager.sessions.get(ctx.slotId);
    assert.ok(session);

    const res = await loginManager._completeLoginAndResume(session, {
      state: "signed_in",
      googleAccount: "stale@example.com",
      url: "https://gemini.google.com/app",
    });

    assert.ok(inspectCalls >= 1, "Must re-verify inspectLoginPageFn before completing");
    assert.equal(session.closed, false, "Session must stay open when re-verify bounces to accounts.google.com");
    assert.equal(session.completing, false);
    assert.notEqual(res?.state, "signed_in");
    assert.equal(slotPool.resumeCalls.length, 0);
    const statePath = path.join(path.dirname(ctx.profileDir), "storage-state.json");
    assert.equal(fs.existsSync(statePath), false);
  } finally {
    await loginManager.stopAll();
    ctx.db.close();
  }
});

test("Regression: Master proxy to Slave /login/status (signed_in) and /login/stream SSE (signed_in/close) triggers clusterManager.syncNode", async () => {
  const ctx = createIsolatedDb("cluster-sync");
  const clusterManager = createClusterManager({ db: ctx.db, nodeType: "master" });
  const slotPool = createFakeSlotPool([]);

  let slaveInfoRequests = 0;
  let slaveSignedIn = false;
  let emitSseComplete = null;

  const slaveServer = http.createServer((req, res) => {
    if (req.url === "/api/cluster/v1/info") {
      slaveInfoRequests += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          nodeType: "slave",
          proxyReachable: true,
          slots: [
            {
              id: "slave-slot-1",
              slotId: "slave-slot-1",
              name: "Slave-Slot-1",
              enabled: true,
              online: slaveSignedIn,
              googleSignedIn: slaveSignedIn,
              googleEmail: slaveSignedIn ? "slave@example.com" : "",
              queueDepth: 0,
              busy: false,
            },
          ],
        })
      );
      return;
    }

    if (req.url === "/api/cluster/v1/slots/slave-slot-1/login/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          slotId: "slave-slot-1",
          state: "signed_in",
          url: "https://gemini.google.com/app",
          health: { googleSignedIn: true, googleAccount: "slave@example.com", online: true },
        })
      );
      return;
    }

    if (req.url === "/api/cluster/v1/slots/slave-slot-1/login/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      res.write(`event: meta\ndata: ${JSON.stringify({ type: "meta", state: "remote_browser" })}\n\n`);
      emitSseComplete = () => {
        res.write(
          `event: signed_in\ndata: ${JSON.stringify({
            type: "signed_in",
            slotId: "slave-slot-1",
            state: "signed_in",
            url: "https://gemini.google.com/app",
          })}\n\n`
        );
        res.end();
      };
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => slaveServer.listen(0, "127.0.0.1", resolve));
  const slavePort = slaveServer.address().port;
  const node = clusterManager.createNode({
    name: "slave-alpha",
    protocol: "http",
    host: "127.0.0.1",
    port: slavePort,
    apiKey: "cluster-key-1234567890",
  });

  const app = express();
  app.use(
    "/api/admin",
    createAdminRouter({
      db: ctx.db,
      slotPool,
      clusterManager,
      nodeType: "master",
      requireAuth: createAuthMiddleware(ctx.db),
      slotsDir: ctx.slotsDir,
      cacheBaseDir: ctx.cacheDir,
    })
  );
  const masterServer = http.createServer(app);
  await new Promise((resolve) => masterServer.listen(0, "127.0.0.1", resolve));
  const masterBaseUrl = `http://127.0.0.1:${masterServer.address().port}`;

  const waitForCondition = async (pred, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return Boolean(pred());
  };

  try {
    // 1. Proxied GET /login/status returning signed_in triggers syncNode
    slaveSignedIn = true;
    const beforeInfo1 = slaveInfoRequests;
    const stRes = await rawHttpRequest(
      masterBaseUrl,
      "GET",
      `/api/admin/cluster/nodes/${node.id}/slots/slave-slot-1/login/status`,
      { token: ctx.adminToken }
    );
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.state, "signed_in");
    assert.equal(
      await waitForCondition(() => slaveInfoRequests > beforeInfo1),
      true,
      "GET /login/status signed_in must trigger clusterManager.syncNode"
    );
    await waitForCondition(() => clusterManager.getNodeById(node.id).onlineSlotCount === 1);
    assert.equal(clusterManager.getNodeById(node.id).onlineSlotCount, 1);

    // 2. Proxied SSE /login/stream emitting event: signed_in triggers syncNode without buffering frames
    const beforeInfo2 = slaveInfoRequests;
    const ssePromise = new Promise((resolve, reject) => {
      const u = new URL(
        `/api/admin/cluster/nodes/${node.id}/slots/slave-slot-1/login/stream`,
        masterBaseUrl
      );
      const chunks = [];
      const req = http.get(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          headers: { Authorization: `Bearer ${ctx.adminToken}` },
        },
        (res) => {
          res.on("data", (c) => {
            chunks.push(c.toString("utf8"));
            if (chunks.join("").includes("event: meta") && emitSseComplete) {
              const fn = emitSseComplete;
              emitSseComplete = null;
              fn();
            }
          });
          res.on("end", () => resolve(chunks.join("")));
        }
      );
      req.on("error", reject);
    });

    const sseText = await ssePromise;
    assert.match(sseText, /event: meta/);
    assert.match(sseText, /event: signed_in/);
    assert.equal(
      await waitForCondition(() => slaveInfoRequests > beforeInfo2),
      true,
      "SSE signed_in/close must trigger clusterManager.syncNode"
    );
  } finally {
    await new Promise((resolve) => masterServer.close(resolve));
    await new Promise((resolve) => slaveServer.close(resolve));
    ctx.db.close();
  }
});

test("Regression (HIGH-01 & M1): stopLogin racing _completeLoginAndResume returns idle, concurrent completing callers get full payload, and storageState failure refuses signed_in", async () => {
  // 1. stopLogin racing with _completeLoginAndResume in-flight re-verify -> stopped idle, NEVER signed_in or verifiedLogin resume
  {
    const ctx = createIsolatedDb("race-stop-complete");
    const events = [];
    const resumeArgCalls = [];
    const slotPool = createFakeSlotPool(events);
    slotPool.resumeSlotAfterLogin = async (slotId, opts) => {
      resumeArgCalls.push({ slotId, opts });
      return { ok: true, slotId, resumed: true, loginLocked: false };
    };
    const harness = createFakeBrowserHarness({ events, inspectState: "waiting" });

    let inspectCalls = 0;
    let releaseInspect;
    const inspectStarted = new Promise((r) => {
      releaseInspect = r;
    });
    const loginManager = createSlotLoginManager({
      db: ctx.db,
      slotPool,
      launchPersistentContext: async (dir, opts) => {
        const b = await harness.launchPersistentContext(dir, opts);
        b.storageState = async ({ path: outPath } = {}) => {
          if (outPath) fs.writeFileSync(outPath, JSON.stringify({ cookies: [], origins: [] }), "utf8");
          return { cookies: [], origins: [] };
        };
        return b;
      },
      spawnFn: harness.spawnFn,
      findXvfbBinaryFn: () => "/usr/bin/Xvfb",
      fsOps: harness.fakeFsOps,
      reclaimStaleProfileLocks: harness.reclaimFn,
      inspectLoginPageFn: async () => {
        inspectCalls += 1;
        if (inspectCalls === 1) {
          releaseInspect();
          await new Promise((r) => setTimeout(r, 40));
        }
        return {
          state: "signed_in",
          googleAccount: "race@example.com",
          url: "https://gemini.google.com/app",
        };
      },
      cacheBaseDir: ctx.cacheDir,
      watchIntervalMs: 5000,
      postNavigateWaitMs: 0,
    });

    try {
      await loginManager.startLogin(ctx.slotId, ctx.adminId, { openRemoteBrowser: true });
      const session = loginManager.sessions.get(ctx.slotId);
      const completeP = loginManager._completeLoginAndResume(session);
      await inspectStarted;
      const stopRes = await loginManager.stopLogin(ctx.slotId, { reason: "manual_stop" });
      const completeRes = await completeP;

      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.stopped, true);
      assert.equal(stopRes.state, "idle");
      assert.equal(completeRes.state, "idle");
      assert.equal(completeRes.stopped, true);
      assert.equal(
        resumeArgCalls.some((c) => Boolean(c.opts?.verifiedLogin)),
        false,
        "stopLogin race must NEVER resume slot with verifiedLogin"
      );
      const statePath = path.join(path.dirname(ctx.profileDir), "storage-state.json");
      assert.equal(fs.existsSync(statePath), false);
    } finally {
      await loginManager.stopAll();
      ctx.db.close();
    }
  }

  // 2. Concurrent _completeLoginAndResume callers while storageState is in flight both get full url/googleAccount/health
  {
    const ctx = createIsolatedDb("concurrent-completing");
    const events = [];
    const slotPool = createFakeSlotPool(events);
    const harness = createFakeBrowserHarness({ events, inspectState: "signed_in" });
    const loginManager = createSlotLoginManager({
      db: ctx.db,
      slotPool,
      launchPersistentContext: async (dir, opts) => {
        const b = await harness.launchPersistentContext(dir, opts);
        b.storageState = async ({ path: outPath } = {}) => {
          await new Promise((r) => setTimeout(r, 35));
          const payload = { cookies: [{ name: "__Secure-1PSID", value: "g.a000valid-1234567890" }], origins: [] };
          if (outPath) fs.writeFileSync(outPath, JSON.stringify(payload), "utf8");
          return payload;
        };
        b._page.url = () => "https://gemini.google.com/app";
        return b;
      },
      spawnFn: harness.spawnFn,
      findXvfbBinaryFn: () => "/usr/bin/Xvfb",
      fsOps: harness.fakeFsOps,
      reclaimStaleProfileLocks: harness.reclaimFn,
      inspectLoginPageFn: async () => ({
        state: "signed_in",
        googleAccount: "concurrent@example.com",
        url: "https://gemini.google.com/app",
      }),
      cacheBaseDir: ctx.cacheDir,
      watchIntervalMs: 5000,
      postNavigateWaitMs: 0,
    });

    try {
      await loginManager.startLogin(ctx.slotId, ctx.adminId, { openRemoteBrowser: true });
      const session = loginManager.sessions.get(ctx.slotId);
      const [resA, resB] = await Promise.all([
        loginManager._completeLoginAndResume(session),
        loginManager._completeLoginAndResume(session),
      ]);

      for (const r of [resA, resB]) {
        assert.equal(r.ok, true);
        assert.equal(r.state, "signed_in");
        assert.equal(r.url, "https://gemini.google.com/app");
        assert.equal(r.googleAccount, "concurrent@example.com");
        assert.equal(r.health?.googleSignedIn, true);
      }
    } finally {
      await loginManager.stopAll();
      ctx.db.close();
    }
  }

  // 3. storage-state persistence failure refuses signed_in & does not pass verifiedLogin
  {
    const ctx = createIsolatedDb("persist-fail");
    const events = [];
    const resumeArgCalls = [];
    const slotPool = createFakeSlotPool(events);
    slotPool.resumeSlotAfterLogin = async (slotId, opts) => {
      resumeArgCalls.push({ slotId, opts });
      return { ok: true, slotId, resumed: true, loginLocked: false };
    };
    const harness = createFakeBrowserHarness({ events, inspectState: "signed_in" });
    const loginManager = createSlotLoginManager({
      db: ctx.db,
      slotPool,
      launchPersistentContext: async (dir, opts) => {
        const b = await harness.launchPersistentContext(dir, opts);
        b.storageState = async () => {
          throw new Error("EACCES: disk write failed");
        };
        b._page.url = () => "https://gemini.google.com/app";
        return b;
      },
      spawnFn: harness.spawnFn,
      findXvfbBinaryFn: () => "/usr/bin/Xvfb",
      fsOps: harness.fakeFsOps,
      reclaimStaleProfileLocks: harness.reclaimFn,
      inspectLoginPageFn: async () => ({
        state: "signed_in",
        googleAccount: "fail@example.com",
        url: "https://gemini.google.com/app",
      }),
      cacheBaseDir: ctx.cacheDir,
      watchIntervalMs: 5000,
      postNavigateWaitMs: 0,
    });

    try {
      await loginManager.startLogin(ctx.slotId, ctx.adminId, { openRemoteBrowser: true });
      const session = loginManager.sessions.get(ctx.slotId);
      const res = await loginManager._completeLoginAndResume(session);
      assert.equal(res.ok, false);
      assert.notEqual(res.state, "signed_in");
      assert.equal(res.state, "waiting");
      assert.equal(
        resumeArgCalls.some((c) => Boolean(c.opts?.verifiedLogin)),
        false,
        "Persistence failure must NOT resume slot with verifiedLogin"
      );
    } finally {
      await loginManager.stopAll();
      ctx.db.close();
    }
  }
});
