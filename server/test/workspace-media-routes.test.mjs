import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import express from "express";

// Workspace-only test data dir (never /tmp, never the live data dir).
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOD_WORK_DIR = path.resolve(TEST_DIR, "../../..");
const DATA_ROOT = fs.mkdtempSync(path.join(MOD_WORK_DIR, ".test-media-routes-"));
process.env.DATA_DIR = path.join(DATA_ROOT, "data");
process.env.ADMIN_INIT_PASSWORD = "test-admin-password";

const relayMod = await import("../src/relay-provider.mjs");
const mediaRelayMod = await import("../src/media-stream-relay.mjs");
const uploadRelayMod = await import("../src/upload-stream-relay.mjs");
const rpcMod = await import("../src/stream-rpc-parser.mjs");
const routesMod = await import("../src/workspace-routes.mjs");
const dbMod = await import("../src/db.mjs");

const { signMediaToken } = relayMod;
const { createMediaStreamRelay } = mediaRelayMod;
const { createUploadStreamRelay } = uploadRelayMod;
const {
  buildStreamGenerateRequest,
  googleWireUnsupportedFeatures,
} = rpcMod;
const {
  createWorkspaceRouter,
  resolveChatTimeoutMs,
  normalizeRouteTools,
  sanitizeRequestedModel,
  filterStudioGalleryItems,
  parseMediaRefreshDescriptors,
  LONG_GENERATION_TIMEOUT_MS,
} = routesMod;

const SECRET = "a".repeat(64);
const configStore = {
  getConfig(key, fallback = "") {
    if (key === "relay_secret") return SECRET;
    return fallback;
  },
};

test.after(() => {
  try {
    dbMod.db.close();
  } catch {}
  try {
    fs.rmSync(DATA_ROOT, { recursive: true, force: true });
  } catch {}
});

function signFor(userId, { kind = "image", url = "https://lh3.googleusercontent.com/media/x.png", nowMs, ttlMs } = {}) {
  return signMediaToken({
    userId,
    slotId: "slot-1",
    url,
    kind,
    filename: "x.bin",
    mimeType: kind === "video" ? "video/mp4" : "image/png",
    secretHex: SECRET,
    ...(nowMs ? { nowMs } : {}),
    ...(ttlMs ? { ttlMs } : {}),
  });
}

// ---------- pure helpers ----------

test("resolveChatTimeoutMs gives long-generation tools a bounded 600s base", () => {
  for (const tool of ["video_gen", "music_gen", "image_gen", "deep_research", "Create Video"]) {
    assert.equal(resolveChatTimeoutMs([tool]), LONG_GENERATION_TIMEOUT_MS, tool);
    assert.ok(LONG_GENERATION_TIMEOUT_MS >= 600_000, "activity extension threshold");
  }
  assert.equal(resolveChatTimeoutMs([]), 180_000);
  assert.equal(resolveChatTimeoutMs(["canvas"]), 180_000);
  assert.deepEqual(normalizeRouteTools(["video_gen", "create video", "bogus"]), ["video_gen"]);
  assert.equal(sanitizeRequestedModel("Carbon"), "auto");
  assert.equal(sanitizeRequestedModel("neon"), "neon");
});

test("filterStudioGalleryItems keeps token-valid no-cid items, drops known-other cid", () => {
  const items = [
    { mediaId: "owned", cid: "cid-owned", streamUrl: "/api/gemini/media/bad" },
    { mediaId: "nocid-valid", cid: "", streamUrl: "/api/gemini/media/good" },
    { mediaId: "nocid-invalid", cid: "", streamUrl: "/api/gemini/media/bad" },
    { mediaId: "other", cid: "cid-other", streamUrl: "/api/gemini/media/good" },
  ];
  const verifyItem = (item) => item.streamUrl.endsWith("/good");
  const kept = filterStudioGalleryItems(items, { ownedCids: new Set(["cid-owned"]), verifyItem });
  assert.deepEqual(kept.map((i) => i.mediaId), ["owned", "nocid-valid"]);
  // Empty ownership registry: token-valid items survive instead of all dropping.
  const keptEmpty = filterStudioGalleryItems(items, { ownedCids: new Set(), verifyItem });
  assert.deepEqual(keptEmpty.map((i) => i.mediaId), ["nocid-valid", "other"]);
  // No isolation enforcement: everything passes.
  assert.equal(filterStudioGalleryItems(items, { ownedCids: null }).length, 4);
});

test("parseMediaRefreshDescriptors keeps stable identity fields", () => {
  const descriptors = parseMediaRefreshDescriptors({
    mediaIds: ["a", { mediaId: "b", kind: "video", turnIndex: 2, itemIndex: 0, filename: "v.mp4" }, "a"],
    media: [{ mediaId: "c", kind: "bogus" }],
  });
  assert.deepEqual(descriptors.map((d) => d.mediaId), ["c", "a", "b"]);
  assert.equal(descriptors.find((d) => d.mediaId === "b").kind, "video");
  assert.equal(descriptors.find((d) => d.mediaId === "c").kind, "");
});

// ---------- RPC wire guard ----------

test("google wire refuses tools/thinking/temporary instead of silently dropping them", () => {
  assert.deepEqual(googleWireUnsupportedFeatures({ thinkingLevel: "balanced", model: "auto" }), []);
  assert.ok(googleWireUnsupportedFeatures({ tools: ["video_gen"] }).length > 0);
  assert.ok(googleWireUnsupportedFeatures({ thinkingLevel: "deep" }).length > 0);
  assert.ok(googleWireUnsupportedFeatures({ temporary: true }).length > 0);
  assert.ok(googleWireUnsupportedFeatures({ model: "neon" }).length > 0);
  assert.deepEqual(
    googleWireUnsupportedFeatures({ model: "neon", modelHeaderId: "797f3d0293f288ad" }),
    []
  );

  for (const extra of [{ tools: ["image_gen"] }, { temporary: true }, { thinkingLevel: "fast" }]) {
    assert.throws(
      () => buildStreamGenerateRequest({ prompt: "hi", wireFormat: "google", ...extra }),
      /cannot carry/,
      JSON.stringify(extra)
    );
  }
  // Plain large-attachment chat (defaults) still builds on the google wire.
  const plain = buildStreamGenerateRequest({
    prompt: "analyze",
    wireFormat: "google",
    thinkingLevel: "balanced",
    model: "auto",
    uploads: [{ uploadPath: "/contrib_service/x", name: "big.mp4" }],
  });
  assert.ok(plain.body.includes("analyze"));
  // Compat wire keeps encoding tools.
  const compat = buildStreamGenerateRequest({ prompt: "hi", tools: ["video_gen"], temporary: true });
  assert.deepEqual(compat.requestMeta.tools, ["video_gen"]);
  assert.equal(compat.requestMeta.temporary, true);
});

// ---------- staged attachments ----------

function makeUploadRelay() {
  return createUploadStreamRelay({
    getSlotContext: () => ({}),
    store: configStore,
  });
}

test("staged consume is atomic and restore makes sends resendable", () => {
  const relay = makeUploadRelay();
  relay.storeStagedFile({ uploadId: "keep", userId: "user-a", name: "keep.png", mimeType: "image/png", buffer: Buffer.from("keep") });
  relay.storeStagedFile({ uploadId: "also", userId: "user-a", name: "also.png", mimeType: "image/png", buffer: Buffer.from("also") });

  // Peek is non-destructive and user-bound.
  assert.equal(relay.peekStagedFile("user-a", "keep").name, "keep.png");
  assert.equal(relay.peekStagedFile("user-b", "keep"), null);
  assert.ok(relay.peekStagedFile("user-a", "keep"));

  // One missing item: nothing is consumed, survivors stay staged.
  const failed = relay.consumeStagedFiles("user-a", ["keep", "gone", "also"]);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.missing, ["gone"]);
  assert.ok(relay.peekStagedFile("user-a", "keep"));
  assert.ok(relay.peekStagedFile("user-a", "also"));

  const validation = relay.validateStagedFiles("user-a", ["keep", "gone"]);
  assert.equal(validation.ok, false);
  assert.deepEqual(validation.present.map((p) => p.uploadId), ["keep"]);

  // Full set consumes atomically; restore puts it back for a resend.
  const consumed = relay.consumeStagedFiles("user-a", ["keep", "also"]);
  assert.equal(consumed.ok, true);
  assert.equal(consumed.files.length, 2);
  assert.equal(relay.peekStagedFile("user-a", "keep"), null);
  for (const file of consumed.files) assert.equal(relay.restoreStagedFile("user-a", file), true);
  assert.ok(relay.peekStagedFile("user-a", "keep"));
  // Restore never overwrites an existing staged entry.
  assert.equal(relay.restoreStagedFile("user-a", consumed.files[0]), false);
});

// ---------- media relay ----------

class FakeRes extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.chunks = [];
  }
  _write(chunk, _enc, cb) {
    this.chunks.push(Buffer.from(chunk));
    cb();
  }
  setHeader(name, value) {
    this.headers[String(name).toLowerCase()] = value;
  }
  getHeader(name) {
    return this.headers[String(name).toLowerCase()];
  }
  flushHeaders() {
    this.headersSent = true;
  }
  status(code) {
    this.statusCode = code;
    return this;
  }
  json(obj) {
    this.setHeader("Content-Type", "application/json");
    this.end(JSON.stringify(obj));
    return this;
  }
}

function fakeReq({ token, userId = "user-a", slotId = "slot-1" } = {}) {
  const req = new Readable({ read() {} });
  req.method = "GET";
  req.params = { token };
  req.query = {};
  req.headers = {};
  req.user = { id: userId, slotId, role: "user" };
  req.complete = true;
  return req;
}

test("media relay signals expired tokens and logs a concise outcome", async () => {
  const logs = [];
  const relay = createMediaStreamRelay({
    getSlotContext: async () => ({ getProxyUrl: () => "", getGoogleCookieHeader: async () => "" }),
    getSecretHex: () => SECRET,
    logOutcome: (entry) => logs.push(entry),
    streamRequest: async () => {
      throw new Error("must not be called for expired token");
    },
    store: configStore,
  });
  const expired = signFor("user-a", { nowMs: Date.now() - 60_000, ttlMs: 1000 });
  const res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: expired.token }), res);
  assert.equal(res.statusCode, 410);
  assert.equal(res.headers["x-media-token-expired"], "1");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 410);
});

test("media relay aborts a stalled body via the idle watchdog", async () => {
  const logs = [];
  let upstreamAborted = false;
  const hanging = new Readable({ read() {} });
  const relay = createMediaStreamRelay({
    getSlotContext: async () => ({ getProxyUrl: () => "", getGoogleCookieHeader: async () => "" }),
    getSecretHex: () => SECRET,
    bodyIdleTimeoutMs: 40,
    logOutcome: (entry) => logs.push(entry),
    streamRequest: async () => ({
      status: 200,
      headers: { "content-type": "video/mp4" },
      stream: hanging,
      abort: () => {
        upstreamAborted = true;
        hanging.destroy();
      },
    }),
    store: configStore,
  });
  const signed = signFor("user-a", { kind: "video", url: "https://lh3.googleusercontent.com/media/v.mp4" });
  const res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: signed.token }), res);
  assert.equal(upstreamAborted, true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].kind, "video");
});

// ---------- workspace routes integration ----------

async function startRouter({ chat = {}, features = {}, conversations = {}, uploadRelay } = {}) {
  const runtime = {
    slotId: "slot-1",
    registerAbort() {},
    clearAbort() {},
  };
  const slotPool = {
    configStore,
    strictCidIsolation: true,
    localTextCache: { enabled: false },
    getSlotRuntime: () => runtime,
    getSlotContext: () => runtime,
    listUserConversationIds: () => ["cid-owned"],
    registerRequestOwner() {},
    clearRequestOwner() {},
    registerConversationOwner() {},
  };
  const app = express();
  app.use(
    createWorkspaceRouter({
      slotPool,
      requireAuth: (req, _res, next) => {
        req.user = { id: "user-a", slotId: "slot-1", role: "user" };
        next();
      },
      mediaStreamRelay: false,
      uploadStreamRelay: uploadRelay || makeUploadRelay(),
      chatActionsMod: chat,
      workspaceFeaturesMod: features,
      conversationsMod: conversations,
    })
  );
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function postJson(baseUrl, routePath, body) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

test("chat/stream passes 600s timeout for video and rejects RPC tool degradation", async () => {
  const calls = [];
  const srv = await startRouter({
    chat: {
      streamChatMessage: async (_runtime, params, emit) => {
        calls.push(params);
        const turn = { markdown: "ok", media: [{ mediaId: "m1", kind: "video" }] };
        emit("done", { cid: "cid-owned", turn });
        return { cid: "cid-owned", turn };
      },
    },
  });
  try {
    const ok = await postJson(srv.baseUrl, "/api/gemini/chat/stream", {
      prompt: "make a video",
      tools: ["video_gen"],
    });
    assert.equal(ok.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].timeoutMs, LONG_GENERATION_TIMEOUT_MS);

    // Large direct-upload attachment + tool would fall to RPC: clear 400, no send.
    const rejected = await postJson(srv.baseUrl, "/api/gemini/chat/stream", {
      prompt: "animate this",
      tools: ["video_gen"],
      uploads: [{ uploadId: "big1", uploadPath: "/contrib_service/ttl_1d/big", name: "big.mp4", mimeType: "video/mp4", size: 80_000_000 }],
    });
    assert.equal(rejected.status, 400);
    assert.match(rejected.text, /cannot carry tools/);
    assert.equal(calls.length, 1, "degraded request must not be sent");

    // Temporary + large attachment is likewise refused (privacy).
    const tempRejected = await postJson(srv.baseUrl, "/api/gemini/chat/stream", {
      prompt: "secret",
      temporary: true,
      uploads: [{ uploadId: "big1", uploadPath: "/contrib_service/ttl_1d/big", name: "big.mp4" }],
    });
    assert.equal(tempRejected.status, 400);
    assert.equal(calls.length, 1);
  } finally {
    await srv.close();
  }
});

test("chat/stream expired attachment is per-item and survivors stay resendable", async () => {
  const uploadRelay = makeUploadRelay();
  uploadRelay.storeStagedFile({ uploadId: "keep1", userId: "user-a", name: "keep.png", mimeType: "image/png", buffer: Buffer.from("keep") });
  let chatCalls = 0;
  const srv = await startRouter({
    uploadRelay,
    chat: {
      streamChatMessage: async () => {
        chatCalls += 1;
        throw Object.assign(new Error("upstream boom"), { code: "UPSTREAM_TIMEOUT", status: 504 });
      },
    },
  });
  try {
    const missing = await postJson(srv.baseUrl, "/api/gemini/chat/stream", {
      prompt: "edit these",
      tools: ["image_gen"],
      uploads: [
        { uploadId: "keep1", uploadPath: "staged://keep1", name: "keep.png", mimeType: "image/png" },
        { uploadId: "gone1", uploadPath: "staged://gone1", name: "gone.png", mimeType: "image/png" },
      ],
    });
    assert.equal(missing.status, 410);
    assert.match(missing.text, /gone\.png/);
    assert.equal(chatCalls, 0);
    assert.ok(uploadRelay.peekStagedFile("user-a", "keep1"), "survivor must not be consumed");

    // Failed send restores the staged attachment for an identical resend.
    const failed = await postJson(srv.baseUrl, "/api/gemini/chat/stream", {
      prompt: "edit this",
      tools: ["image_gen"],
      uploads: [{ uploadId: "keep1", uploadPath: "staged://keep1", name: "keep.png", mimeType: "image/png" }],
    });
    assert.equal(failed.status, 200); // SSE error frame
    assert.match(failed.text, /error/);
    assert.equal(chatCalls, 1);
    assert.ok(uploadRelay.peekStagedFile("user-a", "keep1"), "staged file restored after failure");
  } finally {
    await srv.close();
  }
});

test("images/generate sanitizes Carbon, passes timeout, renews expired reference", async () => {
  const expiredRef = signFor("user-a", { nowMs: Date.now() - 60_000, ttlMs: 1000 });
  const renewedRef = signFor("user-a", { url: "https://lh3.googleusercontent.com/media/renewed.png" });
  let studioParams = null;
  const srv = await startRouter({
    conversations: {
      refreshMediaTokens: async (_runtime, params) => {
        assert.deepEqual(params.mediaIds, ["ref1"]);
        assert.equal(params.mediaDescriptors[0].kind, "image");
        return {
          items: [{ mediaId: "ref1", kind: "image", streamUrl: renewedRef.streamUrl, posterUrl: "" }],
          refreshed: {},
          missingIds: [],
        };
      },
    },
    features: {
      generateStudioImage: async (_runtime, params, emit) => {
        studioParams = params;
        const turn = { markdown: "", media: [{ mediaId: "out1", kind: "image" }] };
        emit("done", { cid: "cid-owned", turn });
        return { cid: "cid-owned", turn };
      },
    },
  });
  try {
    const res = await postJson(srv.baseUrl, "/api/gemini/images/generate", {
      prompt: "remix",
      model: "carbon",
      referenceImages: [
        {
          mediaId: "ref1",
          mediaToken: expiredRef.token,
          streamUrl: expiredRef.streamUrl,
          sourceCid: "cid-owned",
          name: "ref.png",
        },
      ],
    });
    assert.equal(res.status, 200);
    assert.ok(studioParams, "studio generation must run after renewal");
    assert.equal(studioParams.model, "auto");
    assert.equal(studioParams.timeoutMs, LONG_GENERATION_TIMEOUT_MS);
    assert.equal(studioParams.referenceImages[0].streamUrl, renewedRef.streamUrl);
  } finally {
    await srv.close();
  }
});

test("images/generate expired reference without source is a clear 410, not a silent drop", async () => {
  const expiredRef = signFor("user-a", { nowMs: Date.now() - 60_000, ttlMs: 1000 });
  let studioCalls = 0;
  const srv = await startRouter({
    features: {
      generateStudioImage: async () => {
        studioCalls += 1;
        return { cid: "cid-owned", turn: { markdown: "", media: [] } };
      },
    },
  });
  try {
    const res = await postJson(srv.baseUrl, "/api/gemini/images/generate", {
      prompt: "remix",
      referenceImages: [{ mediaToken: expiredRef.token, streamUrl: expiredRef.streamUrl, name: "old.png" }],
    });
    assert.equal(res.status, 410);
    assert.match(res.text, /old\.png/);
    assert.equal(studioCalls, 0);
  } finally {
    await srv.close();
  }
});

test("nav/images keeps token-valid no-cid items for the shared user", async () => {
  const valid = signFor("user-a");
  const srv = await startRouter({
    features: {
      getImagesStudio: async () => ({
        items: [
          { mediaId: "nocid", cid: "", streamUrl: valid.streamUrl },
          { mediaId: "other", cid: "cid-other", streamUrl: valid.streamUrl },
          { mediaId: "owned", cid: "cid-owned", streamUrl: valid.streamUrl },
          { mediaId: "bad", cid: "", streamUrl: "/api/gemini/media/not-a-token" },
        ],
        total: 4,
      }),
    },
  });
  try {
    const res = await fetch(`${srv.baseUrl}/api/gemini/nav/images`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.deepEqual(json.items.map((i) => i.mediaId), ["nocid", "owned"]);
  } finally {
    await srv.close();
  }
});

test("media/refresh rejects kind-mismatched positional substitutes and clears expired posters", async () => {
  const expiredPoster = signFor("user-a", { nowMs: Date.now() - 60_000, ttlMs: 1000 });
  const fresh = signFor("user-a", { kind: "video", url: "https://lh3.googleusercontent.com/media/v.mp4" });
  const srv = await startRouter({
    conversations: {
      refreshMediaTokens: async (_runtime, params) => {
        assert.equal(params.mediaDescriptors[0].kind, "video");
        return {
          items: [
            // Wrong kind for the requested video: positional mis-match.
            { mediaId: "vid1", kind: "image", streamUrl: fresh.streamUrl, posterUrl: "" },
            { mediaId: "vid2", kind: "video", streamUrl: fresh.streamUrl, posterUrl: expiredPoster.streamUrl },
          ],
          refreshed: {},
          missingIds: [],
        };
      },
    },
  });
  try {
    const res = await postJson(srv.baseUrl, "/api/gemini/media/refresh", {
      cid: "cid-owned",
      mediaIds: [
        { mediaId: "vid1", kind: "video" },
        { mediaId: "vid2", kind: "video" },
      ],
    });
    assert.equal(res.status, 200);
    const json = JSON.parse(res.text);
    assert.deepEqual(json.items.map((i) => i.mediaId), ["vid2"]);
    assert.ok(json.missingIds.includes("vid1"));
    assert.equal(json.items[0].posterUrl, "", "expired poster cleared, media kept");
  } finally {
    await srv.close();
  }
});

// ---------- generated-file return (kind:"file") ----------

test("sign/verify accept kind file for Google URLs, reject SSRF", () => {
  const signed = signMediaToken({
    userId: "user-a",
    slotId: "slot-1",
    url: "https://lh3.googleusercontent.com/rd-gg-dl/report.docx",
    kind: "file",
    filename: "report.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    secretHex: SECRET,
  });
  const payload = relayMod.verifyMediaToken(signed.token, { secretHex: SECRET });
  assert.equal(payload.k, "file");
  assert.equal(payload.fn, "report.docx");
  assert.throws(
    () =>
      signMediaToken({
        userId: "user-a",
        slotId: "slot-1",
        url: "https://evil.example.com/report.docx",
        kind: "file",
        secretHex: SECRET,
      }),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.equal(
    parseMediaRefreshDescriptors({ mediaIds: [{ mediaId: "f1", kind: "file" }] })[0].kind,
    "file"
  );
});

test("media relay serves generated .html file as attachment, not auth expiry", async () => {
  let markAuthExpiredCalls = 0;
  const relay = createMediaStreamRelay({
    getSlotContext: async () => ({
      getProxyUrl: () => "",
      getGoogleCookieHeader: async () => "",
      markAuthExpired: () => {
        markAuthExpiredCalls += 1;
      },
    }),
    getSecretHex: () => SECRET,
    logOutcome: () => {},
    streamRequest: async () => ({
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "content-length": "13" },
      stream: Readable.from([Buffer.from("<h1>hi</h1>\n")]),
      abort: () => {},
    }),
    store: configStore,
  });
  const signed = signMediaToken({
    userId: "user-a",
    slotId: "slot-1",
    url: "https://lh3.googleusercontent.com/rd-gg-dl/page.html",
    kind: "file",
    filename: "page.html",
    mimeType: "text/html",
    secretHex: SECRET,
  });
  const res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: signed.token }), res);
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers["content-disposition"] || ""), /^attachment; filename="page\.html"/);
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["cache-control"], "private, no-store");
  assert.equal(Buffer.concat(res.chunks).toString(), "<h1>hi</h1>\n");
  assert.equal(markAuthExpiredCalls, 0);
});

test("media relay maps expired contribution/drive file URL 403 to 410", async () => {
  const relay = createMediaStreamRelay({
    getSlotContext: async () => ({
      getProxyUrl: () => "",
      getGoogleCookieHeader: async () => "cookie=1",
      markAuthExpired: () => {
        throw new Error("must not mark auth expired");
      },
    }),
    getSecretHex: () => SECRET,
    logOutcome: () => {},
    streamRequest: async () => ({
      status: 403,
      headers: { "content-type": "text/html" },
      stream: Readable.from([]),
      abort: () => {},
    }),
    store: configStore,
  });
  const signed = signMediaToken({
    userId: "user-a",
    slotId: "slot-1",
    url: "https://drive.usercontent.google.com/download?id=abc",
    kind: "file",
    filename: "a.pdf",
    mimeType: "application/pdf",
    secretHex: SECRET,
  });
  const res = new FakeRes();
  await relay.handleMediaRequest(fakeReq({ token: signed.token }), res);
  assert.equal(res.statusCode, 410);
});
