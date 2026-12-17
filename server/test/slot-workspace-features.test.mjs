import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { DEFAULT_MAX_UPLOAD_BYTES } from "../src/upload-stream-relay.mjs";
import { signMediaToken, verifyMediaToken } from "../src/relay-provider.mjs";
import { normalizeExtractedTurn } from "../src/turn-extractor.mjs";
import {
  GEMINI_FEATURE_URLS,
  STUDIO_ASPECT_RATIOS,
  STUDIO_ATTEMPT_TIMEOUT_MS,
  STUDIO_BLOB_GRACE_MS,
  STUDIO_QUEUE_TIMEOUT_MS,
  STUDIO_STALL_TIMEOUT_MS,
  STUDIO_IMAGE_STYLES,
  assertWorkspaceNavigationAllowed,
  buildStudioImagePrompt,
  classifyWorkspaceError,
  createGem,
  createSavedInfo,
  deleteGem,
  deleteSavedInfo,
  generateStudioImage,
  getDailyBrief,
  getImagesStudio,
  listExtensions,
  listGems,
  listSavedInfo,
  normalizeDailyBriefDto,
  normalizeExtensionDto,
  normalizeGemDto,
  normalizeLibraryItem,
  normalizeSavedInfoDto,
  normalizeStudioImageParams,
  refreshDailyBrief,
  toggleExtension,
  updateGem,
  updateSavedInfo,
  upsertSavedInfo,
} from "../src/slot-workspace-features.mjs";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR = path.resolve(__dirname, "../src");
const TEST_SECRET_HEX = crypto.randomBytes(32).toString("hex");

let tempDataDir = "";

before(() => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-m05-test-"));
  process.env.DATA_DIR = tempDataDir;
});

after(async () => {
  if (tempDataDir && fs.existsSync(tempDataDir)) {
    try {
      fs.rmSync(tempDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});

function createMockRuntime({
  slotId = "slot-test-1",
  page = null,
  context = null,
  tempCids = new Set(),
  loginLocked = false,
  queuePosition = null,
} = {}) {
  const abortedRequests = new Map();
  const clearedAborts = [];
  const invalidatedCids = [];
  const signedTokens = [];

  const runtime = {
    slotId,
    page,
    context,
    _loginLocked: loginLocked,
    _abortedRequests: abortedRequests,
    _clearedAborts: clearedAborts,
    _invalidatedCids: invalidatedCids,
    _signedTokens: signedTokens,
    getProxyUrl() {
      return "socks5h://127.0.0.1:10808";
    },
    async ensureReady() {},
    async enqueue(taskFn, opts = {}) {
      if (opts?.signal?.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      if (queuePosition && typeof opts?.onQueueUpdate === "function") {
        opts.onQueueUpdate(queuePosition);
      }
      return taskFn();
    },
    async getGoogleCookieHeader() {
      return "SID=test-cookie-redacted";
    },
    signMediaToken(userId, meta = {}) {
      const signed = signMediaToken({
        userId,
        slotId,
        url: meta.url,
        kind: meta.kind || "image",
        filename: meta.filename,
        mimeType: meta.mimeType,
        ttlMs: meta.ttlMs,
        secretHex: TEST_SECRET_HEX,
      });
      signedTokens.push({ userId, slotId, meta, signed });
      return signed;
    },
    registerAbort(requestId, controller) {
      abortedRequests.set(requestId, controller);
    },
    abortRequest(requestId) {
      const ctrl = abortedRequests.get(requestId);
      if (!ctrl) return false;
      ctrl.abort();
      return true;
    },
    clearAbort(requestId) {
      abortedRequests.delete(requestId);
      clearedAborts.push(requestId);
    },
    invalidateConvCache(cid) {
      invalidatedCids.push(cid);
    },
    isTempSession(cid) {
      return tempCids.has(cid);
    },
    isLoginLocked() {
      return Boolean(runtime._loginLocked);
    },
  };
  return runtime;
}

function createScriptedPage(handler) {
  let currentUrl = "https://gemini.google.com/app";
  const visitedUrls = [];
  const actions = [];
  let viewport = { width: 1280, height: 800 };

  return {
    visitedUrls,
    actions,
    setViewport(vp) {
      viewport = { ...vp };
    },
    url() {
      return currentUrl;
    },
    viewportSize() {
      return { ...viewport };
    },
    async title() {
      return "Gemini Task Sandbox";
    },
    async goto(targetUrl) {
      visitedUrls.push(targetUrl);
      currentUrl = targetUrl;
    },
    async waitForTimeout() {},
    async evaluate(fn, arg) {
      return handler({ url: currentUrl, fn, arg });
    },
    async screenshot(opts) {
      actions.push({ kind: "screenshot", opts });
      return Buffer.from("fake-jpeg-frame-bytes", "utf8");
    },
    mouse: {
      async click(x, y, opts) {
        actions.push({ kind: "click", x, y, opts });
      },
      async dblclick(x, y, opts) {
        actions.push({ kind: "dblclick", x, y, opts });
      },
      async move(x, y, opts) {
        actions.push({ kind: "move", x, y, opts });
        if (handler && typeof handler === "object" && handler.failMoveAt && x === handler.failMoveAt.x) {
          throw new Error("simulated move error");
        }
      },
      async down(opts) {
        actions.push({ kind: "down", opts });
      },
      async up(opts) {
        actions.push({ kind: "up", opts });
      },
      async wheel(dx, dy) {
        actions.push({ kind: "wheel", dx, dy });
      },
    },
    keyboard: {
      async press(chord) {
        actions.push({ kind: "press", chord });
      },
      async type(text) {
        actions.push({ kind: "type", text });
      },
      async insertText(text) {
        actions.push({ kind: "insertText", text });
      },
    },
  };
}

// ============================================================================
// 1. Images Studio Portfolio, Reference Validation & Streaming SSE Triplets
// ============================================================================

test("getImagesStudio & normalizeStudioImageParams enforce token user/slot binding and reject legacy base64", async () => {
  const page = createScriptedPage(() => [
    {
      kind: "image",
      title: "赛博夜景",
      prompt: "赛博朋克雨夜街道",
      upstreamUrl: "https://lh3.googleusercontent.com/gg/studio-1",
      width: 1280,
      height: 720,
      cid: "c_img_1",
    },
  ]);
  const runtime = createMockRuntime({ slotId: "slot-studio-1", page });

  const portfolio = await getImagesStudio(runtime, { userId: "user-a" });
  assert.equal(portfolio.ok, true);
  assert.equal(portfolio.items.length, 1);
  assert.equal(portfolio.items[0].cid, "c_img_1");
  assert.equal(portfolio.items[0].aspectRatio, "16:9");
  assert.match(portfolio.items[0].streamUrl, /^\/api\/gemini\/media\//);
  assert.deepEqual(portfolio.supportedAspectRatios, STUDIO_ASPECT_RATIOS);
  assert.deepEqual(portfolio.supportedStyles, STUDIO_IMAGE_STYLES);

  const validToken = signMediaToken({
    userId: "user-a",
    slotId: "slot-studio-1",
    url: "https://lh3.googleusercontent.com/gg/ref-ok",
    kind: "image",
    filename: "ref.png",
    mimeType: "image/png",
    secretHex: TEST_SECRET_HEX,
  });
  const otherUserToken = signMediaToken({
    userId: "user-b",
    slotId: "slot-studio-1",
    url: "https://lh3.googleusercontent.com/gg/ref-other",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const otherSlotToken = signMediaToken({
    userId: "user-a",
    slotId: "slot-other-2",
    url: "https://lh3.googleusercontent.com/gg/ref-slot2",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const expiredToken = signMediaToken({
    userId: "user-a",
    slotId: "slot-studio-1",
    url: "https://lh3.googleusercontent.com/gg/ref-old",
    kind: "image",
    ttlMs: 1000,
    nowMs: Date.now() - 60_000,
    secretHex: TEST_SECRET_HEX,
  });

  const verifyFn = (t) => verifyMediaToken(t, { secretHex: TEST_SECRET_HEX });

  // Valid params with Chinese style alias + existing media token + new stream upload
  const normalized = normalizeStudioImageParams(
    {
      userId: "user-a",
      prompt: "把背景改成雪山日出",
      aspectRatio: "16:9",
      style: "电影感",
      outputFormat: "image",
      referenceImages: [{ streamUrl: validToken.streamUrl }],
      uploads: [{ uploadId: "up_1", uploadPath: "/contrib_service/ttl_1d/ref2", name: "extra.png", mimeType: "image/png", size: 4096 }],
    },
    { runtime, userId: "user-a", verifyMediaTokenFn: verifyFn }
  );
  assert.equal(normalized.style, "cinematic");
  assert.equal(normalized.aspectRatio, "16:9");
  assert.equal(normalized.tokenReferences.length, 1);
  assert.equal(normalized.uploadedReferences.length, 1);

  const composed = buildStudioImagePrompt({
    prompt: normalized.prompt,
    aspectRatio: normalized.aspectRatio,
    style: normalized.style,
    outputFormat: "gif",
    hasReferences: true,
  });
  assert.match(composed, /把背景改成雪山日出/);
  assert.match(composed, /16:9/);
  assert.match(composed, /cinematic/);
  assert.match(composed, /GIF/);
  assert.match(composed, /reference image/);

  // Cross-user token -> 403 FORBIDDEN
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: otherUserToken.streamUrl }] },
        { runtime, userId: "user-a", verifyMediaTokenFn: verifyFn }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );

  // Cross-slot token -> 403 FORBIDDEN
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: otherSlotToken.streamUrl }] },
        { runtime, userId: "user-a", verifyMediaTokenFn: verifyFn }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );

  // Expired token -> 410 MEDIA_TOKEN_EXPIRED
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: expiredToken.streamUrl }] },
        { runtime, userId: "user-a", verifyMediaTokenFn: verifyFn }
      ),
    (err) => err.status === 410 && err.code === "MEDIA_TOKEN_EXPIRED"
  );

  // Legacy base64 / inline upload rejected -> 400 UNSUPPORTED_FILE
  const legacyKey = "inline" + "Files";
  assert.throws(
    () => normalizeStudioImageParams({ prompt: "test", [legacyKey]: [{ data: "abc" }] }, { runtime, userId: "user-a" }),
    (err) => err.status === 400 && err.code === "UNSUPPORTED_FILE"
  );
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ dataUrl: "data:image/png;base64,AAAA" }] },
        { runtime, userId: "user-a" }
      ),
    (err) => err.status === 400 && err.code === "UNSUPPORTED_FILE"
  );
});

test("generateStudioImage relays reference media via 10808, emits strict {userId, cid, requestId} triplets, and invalidates cache", async () => {
  const page = createScriptedPage(() => ({ at: "wiz-at-token", bl: "wiz-bl", sid: "wiz-sid" }));
  const runtime = createMockRuntime({
    slotId: "slot-gen-1",
    page,
    queuePosition: { position: 2, ahead: 1 },
  });

  const refToken = signMediaToken({
    userId: "user-a",
    slotId: "slot-gen-1",
    url: "https://lh3.googleusercontent.com/gg/source-ref-1",
    kind: "image",
    filename: "cat.png",
    mimeType: "image/png",
    secretHex: TEST_SECRET_HEX,
  });

  const events = [];
  let relayedProxyUrl = "";
  let capturedRpcRequest = null;

  const result = await generateStudioImage(
    runtime,
    {
      userId: "user-a",
      cid: "",
      requestId: "req-img-001",
      prompt: "将这只猫画成水彩插画",
      aspectRatio: "4:3",
      style: "水彩",
      referenceImages: [{ streamUrl: refToken.streamUrl }],
      uploads: [{ uploadId: "up-2", uploadPath: "/contrib_service/ttl_1d/second", name: "bg.png", mimeType: "image/png", size: 2048 }],
    },
    (eventName, data) => events.push({ event: eventName, data }),
    {
      verifyMediaTokenFn: (t) => verifyMediaToken(t, { secretHex: TEST_SECRET_HEX }),
      proxyStreamRequestFn: async (targetUrl, _opts, proxyUrl) => {
        relayedProxyUrl = proxyUrl;
        assert.equal(targetUrl, "https://lh3.googleusercontent.com/gg/source-ref-1");
        const payload = Buffer.from("binary-ref-image-bytes");
        return {
          status: 200,
          headers: { "content-length": String(payload.length), "content-type": "image/png" },
          stream: Readable.from([payload]),
          abort() {},
        };
      },
      initGoogleResumableUploadFn: async ({ filename, size, proxyUrl }) => {
        assert.equal(filename, "cat.png");
        assert.equal(size, 22);
        assert.equal(proxyUrl, "socks5h://127.0.0.1:10808");
        return { uploadUrl: "https://push.clients6.google.com/upload/?upload_id=mock-up-1" };
      },
      pipeStreamToGoogleResumablePutFn: async ({ uploadUrl, inputStream, size }) => {
        assert.match(uploadUrl, /^https:\/\/push\.clients6\.google\.com\/upload\//);
        let readLen = 0;
        for await (const chunk of inputStream) readLen += chunk.length;
        assert.equal(readLen, size);
        return { status: 200, uploadPath: "/contrib_service/ttl_1d/relayed-cat", bytesTransferred: readLen };
      },
      executeStreamGenerateRpcFn: async function* ({ request }) {
        capturedRpcRequest = request;
        yield {
          kind: "data",
          cid: "c_new_studio_42",
          rid: "r_1",
          rcid: "rc_1",
          hasText: true,
          text: "已为你生成水彩风格猫图。",
          hasThinking: true,
          thinking: { text: "构图与色彩分析", durationSec: 2, isThinking: true },
          media: [
            {
              mediaId: "med_gen_1",
              kind: "image",
              streamUrl: "/api/gemini/media/" + "A".repeat(48),
              posterUrl: "",
              alt: "水彩猫",
              width: 1200,
              height: 900,
              aspectRatio: "4:3",
              mimeType: "image/png",
              prompt: "将这只猫画成水彩插画",
            },
          ],
        };
      },
    }
  );

  assert.equal(relayedProxyUrl, "socks5h://127.0.0.1:10808");
  assert.ok(capturedRpcRequest);
  assert.match(capturedRpcRequest.body, /relayed-cat/);
  assert.match(capturedRpcRequest.body, /second/);

  assert.equal(result.ok, true);
  assert.equal(result.cid, "c_new_studio_42");
  assert.equal(result.requestId, "req-img-001");
  assert.equal(result.stopped, false);
  assert.equal(result.images.length, 1);
  assert.deepEqual(runtime._clearedAborts, ["req-img-001"]);
  assert.deepEqual(runtime._invalidatedCids, ["c_new_studio_42"]);

  const eventNames = events.map((e) => e.event);
  assert.ok(eventNames.includes("queue"));
  assert.ok(eventNames.includes("status"));
  assert.ok(eventNames.includes("thinking"));
  assert.ok(eventNames.includes("delta"));
  assert.ok(eventNames.includes("media"));
  assert.equal(eventNames[eventNames.length - 1], "done");

  for (const ev of events) {
    assert.equal(ev.data.userId, "user-a", `event ${ev.event} missing userId`);
    assert.equal(ev.data.requestId, "req-img-001", `event ${ev.event} missing requestId`);
    assert.equal(typeof ev.data.cid, "string", `event ${ev.event} missing cid`);
  }
  assert.equal(events.find((e) => e.event === "done").data.cid, "c_new_studio_42");
});

// ============================================================================
// 2-5. Daily Brief, Gems, Saved Info (/saved-info), Extensions
// ============================================================================

test("Daily Brief, Gems, Saved Info, and Extensions enforce official routes, DTO normalization, and CRUD guards", async () => {
  let briefRefreshed = false;
  let briefFailRefresh = false;
  const gemsStore = [
    { id: "gem_builtin_1", gemId: "gem_builtin_1", name: "编程伙伴", description: "内置助手", isBuiltIn: true },
    { id: "gem_custom_1", gemId: "gem_custom_1", name: "架构评审官", description: "自定义", instructions: "严格评审", isBuiltIn: false },
  ];
  const savedStore = [{ id: "si_1", content: "回复优先使用简体中文", enabled: true }];
  const extStore = [
    { id: "ext_workspace", key: "google_workspace", name: "Google Workspace", enabled: true },
    { id: "ext_youtube", key: "youtube", name: "YouTube", enabled: false },
  ];
  const page = createScriptedPage(({ url, arg }) => {
    if (url.includes("/daily-brief")) {
      if (arg === undefined && briefFailRefresh) {
        return { ok: false, status: 503, code: "UPSTREAM_BUSY", message: "简报刷新暂时不可用" };
      }
      if (arg === undefined && !briefRefreshed) {
        return {
          title: "今日简报",
          summary: "AI 与云原生核心动态",
          sections: [
            {
              title: "技术热点",
              summary: "流式架构升级",
              media: [{ kind: "image", upstreamUrl: "https://lh3.googleusercontent.com/gg/brief-img-1" }],
            },
          ],
          ok: true,
        };
      }
      return {
        ok: true,
        brief: {
          title: "今日简报（已刷新）",
          summary: "最新实时摘要",
          refreshedAt: "2026-12-01T02:00:00.000Z",
          sections: [{ title: "实时更新", summary: "新增 3 条摘要" }],
        },
      };
    }

    if (url.includes("/gems/create")) {
      const created = { id: "gem_custom_2", gemId: "gem_custom_2", ...arg, isBuiltIn: false };
      gemsStore.push(created);
      return { ok: true, gem: created };
    }
    if (url.includes("/gems/view")) {
      if (arg && arg.id && arg.patch) {
        const g = gemsStore.find((x) => x.id === arg.id);
        Object.assign(g, arg.patch);
        return { ok: true, gem: g };
      }
      if (typeof arg === "string") {
        const idx = gemsStore.findIndex((x) => x.id === arg);
        gemsStore.splice(idx, 1);
        return { ok: true, id: arg, deleted: true };
      }
      return gemsStore.map((x) => ({ ...x }));
    }

    if (url.includes("/saved-info")) {
      if (arg && typeof arg === "object" && "content" in arg) {
        if (arg.id) {
          const item = savedStore.find((s) => s.id === arg.id);
          if (!item) return { ok: false, status: 404, code: "NOT_FOUND", message: "不存在" };
          if (arg.content) item.content = arg.content;
          if (typeof arg.enabled === "boolean") item.enabled = arg.enabled;
          return { ok: true, created: false, item };
        }
        const created = { id: "si_2", content: arg.content, enabled: arg.enabled ?? true };
        savedStore.push(created);
        return { ok: true, created: true, item: created };
      }
      if (typeof arg === "string") {
        const idx = savedStore.findIndex((s) => s.id === arg);
        if (idx === -1) return { ok: false, status: 404, code: "NOT_FOUND", message: "不存在" };
        savedStore.splice(idx, 1);
        return { ok: true, id: arg, deleted: true };
      }
      return { globalEnabled: true, items: savedStore.map((x) => ({ ...x })) };
    }

    if (url.includes("/extensions")) {
      if (arg && arg.id && typeof arg.enabled === "boolean") {
        const ext = extStore.find((e) => e.id === arg.id);
        if (!ext) return { ok: false, status: 404, code: "NOT_FOUND", message: "扩展不存在" };
        ext.enabled = arg.enabled;
        return { ok: true, extension: { ...ext } };
      }
      return extStore.map((x) => ({ ...x }));
    }

    if (url.includes("/app/")) {
      return { ok: true, attached: true, payload: arg };
    }

    return null;
  });

  const runtime = createMockRuntime({ slotId: "slot-feat-1", page });

  // 4. Daily Brief
  const brief = await getDailyBrief(runtime, { userId: "user-a" });
  assert.equal(brief.ok, true);
  assert.equal(brief.sections.length, 1);
  assert.match(brief.sections[0].media[0].streamUrl, /^\/api\/gemini\/media\//);

  briefRefreshed = true;
  const refreshed = await refreshDailyBrief(runtime, { userId: "user-a" });
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.title, "今日简报（已刷新）");

  briefFailRefresh = true;
  await assert.rejects(
    () => refreshDailyBrief(runtime, { userId: "user-a" }),
    (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
  );
  briefFailRefresh = false;

  // 5. Gems Manager
  const gems = await listGems(runtime, { userId: "user-a" });
  assert.equal(gems.builtIn.length, 1);
  assert.equal(gems.custom.length, 1);
  assert.equal(gems.builtIn[0].editable, false);
  assert.equal(gems.builtIn[0].deletable, false);

  const createdGem = await createGem(runtime, {
    userId: "user-a",
    name: "代码审计专家",
    instructions: "逐行审查安全漏洞",
  });
  assert.equal(createdGem.gem.id, "gem_custom_2");

  // Built-in Gem cannot be edited or deleted -> 403 FORBIDDEN
  await assert.rejects(
    () => updateGem(runtime, { userId: "user-a", id: "gem_builtin_1", patch: { name: "篡改" } }),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  await assert.rejects(
    () => deleteGem(runtime, { userId: "user-a", id: "gem_builtin_1" }),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );

  const updatedGem = await updateGem(runtime, { userId: "user-a", id: "gem_custom_1", patch: { name: "资深架构评审官" } });
  assert.equal(updatedGem.gem.name, "资深架构评审官");
  const deletedGem = await deleteGem(runtime, { userId: "user-a", id: "gem_custom_2" });
  assert.equal(deletedGem.deleted, true);

  // 6. Saved Info (must route to /saved-info, NEVER /library)
  page.visitedUrls.length = 0;
  const infoList = await listSavedInfo(runtime, { userId: "user-a" });
  assert.equal(page.visitedUrls[0], GEMINI_FEATURE_URLS.savedInfo);
  assert.equal(infoList.globalEnabled, true);
  assert.equal(infoList.items.length, 1);

  const addedInfo = await createSavedInfo(runtime, { userId: "user-a", content: "代码注释保持精炼" });
  assert.equal(addedInfo.created, true);
  assert.equal(addedInfo.item.id, "si_2");

  const toggledInfo = await updateSavedInfo(runtime, { userId: "user-a", id: "si_2", patch: { enabled: false } });
  assert.equal(toggledInfo.created, false);
  assert.equal(toggledInfo.item.enabled, false);

  const upsertedInfo = await upsertSavedInfo(runtime, { userId: "user-a", id: "si_2", content: "更新后的偏好", enabled: true });
  assert.equal(upsertedInfo.item.content, "更新后的偏好");
  assert.equal(upsertedInfo.item.enabled, true);

  const delInfo = await deleteSavedInfo(runtime, { userId: "user-a", id: "si_2" });
  assert.equal(delInfo.deleted, true);

  // 7. Extensions
  const exts = await listExtensions(runtime, { userId: "user-a" });
  assert.equal(exts.items.length, 2);
  const toggledExt = await toggleExtension(runtime, { userId: "user-a", id: "ext_youtube", enabled: true });
  assert.equal(toggledExt.extension.enabled, true);
  await assert.rejects(
    () => toggleExtension(runtime, { userId: "user-a", id: "ext_youtube", enabled: "yes" }),
    (err) => err.status === 400 && err.code === "UNSUPPORTED_FILE"
  );

  // Pure DTO helpers sanity
  assert.equal(normalizeDailyBriefDto({}).isEmpty, true);
  assert.equal(normalizeGemDto({ name: "BuiltIn", isBuiltIn: true }).deletable, false);
  assert.equal(normalizeSavedInfoDto({ content: "Pref" }).enabled, true);
  assert.equal(normalizeExtensionDto({ name: "YouTube", enabled: 1 }).enabled, true);
  assert.equal(classifyWorkspaceError(new Error("socks5h 10808 ECONNREFUSED")).code, "PROXY_10808_ERROR");
});

test("generateStudioImage handles stop/abort cleanly and emits triplet error on upstream failure", async () => {
  const page = createScriptedPage(() => ({ at: "wiz-at", bl: "wiz-bl", sid: "wiz-sid" }));
  const runtime = createMockRuntime({ slotId: "slot-gen-err", page });

  // Abort mid-stream -> stopped: true, clearAbort invoked
  const ac = new AbortController();
  const stopEvents = [];
  const stopRes = await generateStudioImage(
    runtime,
    { userId: "user-a", cid: "c_abort_1", requestId: "req-stop-1", prompt: "一座未来城市", signal: ac.signal },
    (event, data) => stopEvents.push({ event, data }),
    {
      executeStreamGenerateRpcFn: async function* () {
        yield { kind: "data", cid: "c_abort_1", hasText: true, text: "正在绘制…" };
        ac.abort();
        yield { kind: "data", cid: "c_abort_1", hasText: true, text: "不会继续" };
      },
    }
  );
  assert.equal(stopRes.stopped, true);
  assert.ok(runtime._clearedAborts.includes("req-stop-1"));
  const doneEv = stopEvents.find((e) => e.event === "done");
  assert.equal(doneEv.data.stopped, true);
  assert.equal(doneEv.data.userId, "user-a");
  assert.equal(doneEv.data.requestId, "req-stop-1");

  // Upstream failure -> emits error event with triplet and rethrows normalized code
  const errEvents = [];
  await assert.rejects(
    () =>
      generateStudioImage(
        runtime,
        { userId: "user-a", cid: "c_err_1", requestId: "req-err-1", prompt: "失败测试" },
        (event, data) => errEvents.push({ event, data }),
        {
          executeStreamGenerateRpcFn: async function* () {
            throw new Error("socks5h 10808 ECONNREFUSED");
          },
        }
      ),
    (err) => err.status === 502 && err.code === "PROXY_10808_ERROR"
  );
  const errorEv = errEvents.find((e) => e.event === "error");
  assert.ok(errorEv);
  assert.equal(errorEv.data.userId, "user-a");
  assert.equal(errorEv.data.cid, "c_err_1");
  assert.equal(errorEv.data.requestId, "req-err-1");
  assert.equal(errorEv.data.code, "PROXY_10808_ERROR");
  assert.ok(runtime._clearedAborts.includes("req-err-1"));
});

// ============================================================================
// 3. Static Decoupling & Security Compliance Verification
// ============================================================================

test("M05 source files strictly obey module decoupling, zero TODO/FIXME, and zero legacy/disk persistence rules", () => {
  const forbiddenPattern =
    /slot-conversations\.mjs|slot-chat-actions\.mjs|slot-pool\.mjs|slot-login-wizard\.mjs|admin-routes\.mjs|workspace-routes\.mjs|db\.mjs|\bTODO\b|\bFIXME\b|inlineFiles|cloudflare-worker|control\.db/;

  for (const filename of ["slot-workspace-features.mjs"]) {
    const content = fs.readFileSync(path.join(SRC_DIR, filename), "utf8");
    assert.equal(
      forbiddenPattern.test(content),
      false,
      `${filename} matched forbidden coupling/stub/legacy pattern: ${content.match(forbiddenPattern)?.[0]}`
    );
  }
});

// ============================================================================
// 4. Rework Gap Closure: Guards (503), Token Verification, Chunked 10808,
//     Heartbeat/DOM Errors & Zero Timer/Socket Leaks
// ============================================================================

function craftEncryptedTokenWithPayload(payloadObj, secretHex = TEST_SECRET_HEX) {
  const key = Buffer.from(secretHex, "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("gemini-media-token-v1", "utf8"));
  const enc = Buffer.concat([cipher.update(JSON.stringify(payloadObj), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([1]), iv, enc, tag]).toString("base64url");
}

test("assertWorkspaceNavigationAllowed returns 503 on login lock", async () => {
  const page = createScriptedPage(() => []);
  const runtime = createMockRuntime({ slotId: "slot-guard-1", page, loginLocked: true });

  // Login lock -> 503 UPSTREAM_BUSY (aligned with M03/M04)
  assert.throws(
    () => assertWorkspaceNavigationAllowed(runtime),
    (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
  );
  await assert.rejects(
    () => getImagesStudio(runtime, { userId: "user-a" }),
    (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
  );
  runtime._loginLocked = false;
  assert.doesNotThrow(() => assertWorkspaceNavigationAllowed(runtime));
});

test("normalizeLibraryItem verifies existing media tokens strictly and normalizeExtensionDto signs Google icons", async () => {
  const page = createScriptedPage(() => [
    {
      id: "ext_maps",
      key: "google_maps",
      name: "Google Maps",
      enabled: true,
      iconUrl: "https://www.gstatic.com/images/branding/product/2x/maps_96dp.png",
    },
  ]);
  const runtime = createMockRuntime({ slotId: "slot-sec-1", page });
  const fakeStore = { getConfig: (k) => (k === "relay_secret" ? TEST_SECRET_HEX : "") };

  const valid = signMediaToken({
    userId: "user-a",
    slotId: "slot-sec-1",
    url: "https://lh3.googleusercontent.com/gg/lib-valid",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const otherUser = signMediaToken({
    userId: "user-b",
    slotId: "slot-sec-1",
    url: "https://lh3.googleusercontent.com/gg/lib-other-u",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const otherSlot = signMediaToken({
    userId: "user-a",
    slotId: "slot-sec-2",
    url: "https://lh3.googleusercontent.com/gg/lib-other-s",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const expired = signMediaToken({
    userId: "user-a",
    slotId: "slot-sec-1",
    url: "https://lh3.googleusercontent.com/gg/lib-expired",
    kind: "image",
    ttlMs: 1000,
    nowMs: Date.now() - 60_000,
    secretHex: TEST_SECRET_HEX,
  });

  // Valid token accepted via real M01 verifyMediaToken + store option
  const okItem = normalizeLibraryItem(
    { kind: "image", title: "Valid", streamUrl: valid.streamUrl, cid: "c_1" },
    { runtime, userId: "user-a", store: fakeStore }
  );
  assert.ok(okItem);
  assert.match(okItem.streamUrl, /^\/api\/gemini\/media\/[A-Za-z0-9_-]+$/);

  // Cross-user, cross-slot, forged, short, and missing-userId tokens rejected with 403 FORBIDDEN
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: otherUser.streamUrl },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: otherSlot.streamUrl },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: "/api/gemini/media/" + "Z".repeat(64) },
        { runtime, userId: "user-a", secretHex: TEST_SECRET_HEX }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: "/api/gemini/media/forged-short" },
        { runtime, userId: "user-a", secretHex: TEST_SECRET_HEX }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: valid.streamUrl },
        { runtime, userId: "", secretHex: TEST_SECRET_HEX }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );

  // Expired token propagates 410 MEDIA_TOKEN_EXPIRED
  assert.throws(
    () =>
      normalizeLibraryItem(
        { kind: "image", streamUrl: expired.streamUrl },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 410 && err.code === "MEDIA_TOKEN_EXPIRED"
  );

  // blob: URL rejected
  assert.equal(normalizeLibraryItem({ kind: "image", upstreamUrl: "blob:https://gemini.google.com/abc" }), null);

  // normalizeExtensionDto signs Google iconUrl when runtime + userId provided and never leaks raw upstream URL
  const signedExt = normalizeExtensionDto(
    { id: "ext_yt", name: "YouTube", iconUrl: "https://www.gstatic.com/youtube/icon.png", enabled: true },
    { runtime, userId: "user-a" }
  );
  assert.match(signedExt.iconUrl, /^\/api\/gemini\/media\/[A-Za-z0-9_-]+$/);
  const iconPayload = verifyMediaToken(signedExt.iconUrl.replace("/api/gemini/media/", ""), {
    secretHex: TEST_SECRET_HEX,
  });
  assert.equal(iconPayload.u, "user-a");
  assert.equal(iconPayload.s, "slot-sec-1");
  assert.equal(
    normalizeExtensionDto({ id: "ext_yt", name: "YouTube", iconUrl: "https://www.gstatic.com/youtube/icon.png" })
      .iconUrl,
    ""
  );
  assert.equal(
    normalizeExtensionDto(
      { id: "ext_evil", name: "Evil", iconUrl: "https://evil.example.com/icon.png" },
      { runtime, userId: "user-a" }
    ).iconUrl,
    ""
  );

  const extList = await listExtensions(runtime, { userId: "user-a" });
  assert.match(extList.items[0].iconUrl, /^\/api\/gemini\/media\/[A-Za-z0-9_-]+$/);
});

test("normalizeStudioImageParams uses real M01 verifyMediaToken with secretHex/store, blocks SSRF 403 & empty userId 403", () => {
  const runtime = createMockRuntime({ slotId: "slot-real-verify" });
  const fakeStore = { getConfig: (k) => (k === "relay_secret" ? TEST_SECRET_HEX : "") };

  const valid = signMediaToken({
    userId: "user-a",
    slotId: "slot-real-verify",
    url: "https://lh3.googleusercontent.com/gg/real-m01-ref",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const expired = signMediaToken({
    userId: "user-a",
    slotId: "slot-real-verify",
    url: "https://lh3.googleusercontent.com/gg/real-m01-exp",
    kind: "image",
    ttlMs: 1000,
    nowMs: Date.now() - 30_000,
    secretHex: TEST_SECRET_HEX,
  });
  const otherUser = signMediaToken({
    userId: "user-b",
    slotId: "slot-real-verify",
    url: "https://lh3.googleusercontent.com/gg/real-m01-other-u",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const otherSlot = signMediaToken({
    userId: "user-a",
    slotId: "slot-other-99",
    url: "https://lh3.googleusercontent.com/gg/real-m01-other-s",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });
  const ssrfToken = craftEncryptedTokenWithPayload({
    u: "user-a",
    s: "slot-real-verify",
    url: "https://169.254.169.254/latest/meta-data/",
    k: "image",
    fn: "meta.png",
    ct: "image/png",
    exp: Date.now() + 60_000,
  });

  // Valid via store (no custom verifyMediaTokenFn)
  const ok = normalizeStudioImageParams(
    { prompt: "海边灯塔", referenceImages: [{ streamUrl: valid.streamUrl }] },
    { runtime, userId: "user-a", store: fakeStore }
  );
  assert.equal(ok.tokenReferences.length, 1);
  assert.equal(ok.tokenReferences[0].upstreamUrl, "https://lh3.googleusercontent.com/gg/real-m01-ref");

  // Valid via secretHex
  const okSecret = normalizeStudioImageParams(
    { prompt: "海边灯塔", referenceImages: [{ mediaToken: valid.token }] },
    { runtime, userId: "user-a", secretHex: TEST_SECRET_HEX }
  );
  assert.equal(okSecret.tokenReferences.length, 1);

  // Empty userId must NEVER bypass ownership check -> 403 FORBIDDEN
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: valid.streamUrl }] },
        { runtime, userId: "", secretHex: TEST_SECRET_HEX }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );

  // 410 expired, 403 cross-user, 403 cross-slot, 403 SSRF non-Google host
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: expired.streamUrl }] },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 410 && err.code === "MEDIA_TOKEN_EXPIRED"
  );
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: otherUser.streamUrl }] },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ streamUrl: otherSlot.streamUrl }] },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
  assert.throws(
    () =>
      normalizeStudioImageParams(
        { prompt: "test", referenceImages: [{ mediaToken: ssrfToken }] },
        { runtime, userId: "user-a", store: fakeStore }
      ),
    (err) => err.status === 403 && err.code === "FORBIDDEN"
  );
});

test("generateStudioImage enforces chunked/length validation, destroys upstream socket on abort/PUT failure, clears heartbeat & fails on broken DOM fallback", async () => {
  const page = createScriptedPage(() => ({ at: "wiz-at", bl: "wiz-bl", sid: "wiz-sid" }));
  const fakeStore = { getConfig: (k) => (k === "relay_secret" ? TEST_SECRET_HEX : "") };
  const runtime = createMockRuntime({ slotId: "slot-chunk-1", page });
  const refToken = signMediaToken({
    userId: "user-a",
    slotId: "slot-chunk-1",
    url: "https://lh3.googleusercontent.com/gg/chunk-ref",
    kind: "image",
    secretHex: TEST_SECRET_HEX,
  });

  // 1. Invalid length / chunked cases must reject and immediately destroy upstream socket
  const badHeaderCases = [
    { name: "empty content-length", headers: { "content-length": "" }, status: 502, code: "PROXY_10808_ERROR" },
    { name: "zero content-length", headers: { "content-length": "0" }, status: 502, code: "PROXY_10808_ERROR" },
    { name: "chunked without range", headers: { "transfer-encoding": "chunked" }, status: 502, code: "PROXY_10808_ERROR" },
    {
      name: "conflicting chunked + content-length",
      headers: { "transfer-encoding": "chunked", "content-length": "22" },
      status: 502,
      code: "PROXY_10808_ERROR",
    },
    {
      name: "chunked partial content-range",
      headers: { "transfer-encoding": "chunked", "content-range": "bytes 0-10/22" },
      status: 502,
      code: "PROXY_10808_ERROR",
    },
    {
      name: "exceeds 2 GiB cap",
      headers: { "content-length": String(DEFAULT_MAX_UPLOAD_BYTES + 1) },
      status: 413,
      code: "UNSUPPORTED_FILE",
    },
  ];

  for (const tc of badHeaderCases) {
    let abortCalled = false;
    let streamDestroyed = false;
    let seenIdentityHeader = "";
    await assert.rejects(
      () =>
        generateStudioImage(
          runtime,
          { userId: "user-a", prompt: tc.name, referenceImages: [{ streamUrl: refToken.streamUrl }] },
          null,
          {
            store: fakeStore,
            proxyStreamRequestFn: async (_url, opts) => {
              seenIdentityHeader = opts?.headers?.["Accept-Encoding"] || "";
              const stream = new Readable({ read() {} });
              const origDestroy = stream.destroy.bind(stream);
              stream.destroy = (...a) => {
                streamDestroyed = true;
                return origDestroy(...a);
              };
              return {
                status: 200,
                headers: tc.headers,
                stream,
                abort() {
                  abortCalled = true;
                },
              };
            },
          }
        ),
      (err) => err.status === tc.status && err.code === tc.code,
      `failed case: ${tc.name}`
    );
    assert.equal(seenIdentityHeader, "identity", `missing Accept-Encoding: identity in ${tc.name}`);
    assert.equal(abortCalled, true, `upstream.abort() not called in ${tc.name}`);
    assert.equal(streamDestroyed, true, `upstream.stream.destroy() not called in ${tc.name}`);
  }

  // 2. Chunked WITH exact full Content-Range bytes 0-(N-1)/N passes, forwards store, signs raw RPC media, triggers & clears heartbeat
  const payloadBuf = Buffer.from("0123456789abcdefghijkl"); // 22 bytes
  let passedInitStore = null;
  let passedPutStore = null;
  const heartbeats = [];

  const okChunkRes = await generateStudioImage(
    runtime,
    { userId: "user-a", prompt: "chunked ok", referenceImages: [{ streamUrl: refToken.streamUrl }] },
    null,
    {
      store: fakeStore,
      heartbeatIntervalMs: 25,
      onHeartbeat: (line) => heartbeats.push(line),
      proxyStreamRequestFn: async () => ({
        status: 200,
        headers: {
          "Transfer-Encoding": "chunked",
          "Content-Range": `bytes 0-${payloadBuf.length - 1}/${payloadBuf.length}`,
          "Content-Type": "image/jpeg",
        },
        stream: Readable.from([payloadBuf]),
        abort() {},
      }),
      initGoogleResumableUploadFn: async ({ size, store }) => {
        assert.equal(size, payloadBuf.length);
        passedInitStore = store;
        return { uploadUrl: "https://push.clients6.google.com/upload/?id=chunk-ok" };
      },
      pipeStreamToGoogleResumablePutFn: async ({ inputStream, size, store }) => {
        passedPutStore = store;
        let len = 0;
        for await (const c of inputStream) len += c.length;
        assert.equal(len, size);
        return { status: 200, uploadPath: "/contrib_service/ttl_1d/chunked-ok", bytesTransferred: len };
      },
      executeStreamGenerateRpcFn: async function* () {
        await new Promise((r) => setTimeout(r, 70));
        yield {
          kind: "data",
          cid: "c_chunk_ok",
          hasText: true,
          text: "done",
          media: [
            {
              mediaId: "med_raw_1",
              kind: "image",
              upstreamUrl: "https://lh3.googleusercontent.com/gg/raw-rpc-out",
              mimeType: "image/png",
            },
          ],
        };
      },
    }
  );
  assert.equal(passedInitStore, fakeStore);
  assert.equal(passedPutStore, fakeStore);
  assert.equal(okChunkRes.images.length, 1);
  assert.match(okChunkRes.images[0].streamUrl, /^\/api\/gemini\/media\/[A-Za-z0-9_-]+$/);
  const hbCountAtFinish = heartbeats.length;
  assert.ok(hbCountAtFinish >= 1, `expected >=1 heartbeat, got ${hbCountAtFinish}`);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(heartbeats.length, hbCountAtFinish, "heartbeat timer must be cleared in finally");

  // 3. Mid-PUT error MUST destroy upstream socket (no socket leak)
  let putErrAborted = false;
  let putErrStreamDestroyed = false;
  await assert.rejects(
    () =>
      generateStudioImage(
        runtime,
        { userId: "user-a", prompt: "put error", referenceImages: [{ streamUrl: refToken.streamUrl }] },
        null,
        {
          store: fakeStore,
          proxyStreamRequestFn: async () => {
            const stream = new Readable({ read() {} });
            const origDestroy = stream.destroy.bind(stream);
            stream.destroy = (...a) => {
              putErrStreamDestroyed = true;
              return origDestroy(...a);
            };
            return {
              status: 200,
              headers: { "Content-Length": "22", "Content-Type": "image/png" },
              stream,
              abort() {
                putErrAborted = true;
              },
            };
          },
          initGoogleResumableUploadFn: async () => ({
            uploadUrl: "https://push.clients6.google.com/upload/?id=put-err",
          }),
          pipeStreamToGoogleResumablePutFn: async () => {
            throw new Error("socks5h 10808 ECONNRESET during PUT");
          },
        }
      ),
    (err) => err.status === 502 && err.code === "PROXY_10808_ERROR"
  );
  assert.equal(putErrAborted, true);
  assert.equal(putErrStreamDestroyed, true);

  // 4. Client AbortSignal during PUT immediately destroys upstream socket
  const abortAc = new AbortController();
  let clientAbortCalled = false;
  let clientAbortStreamDestroyed = false;
  const abortedRes = await generateStudioImage(
    runtime,
    {
      userId: "user-a",
      prompt: "client abort",
      referenceImages: [{ streamUrl: refToken.streamUrl }],
      signal: abortAc.signal,
    },
    null,
    {
      store: fakeStore,
      proxyStreamRequestFn: async () => {
        const stream = new Readable({ read() {} });
        const origDestroy = stream.destroy.bind(stream);
        stream.destroy = (...a) => {
          clientAbortStreamDestroyed = true;
          return origDestroy(...a);
        };
        return {
          status: 200,
          headers: { "content-length": "22", "content-type": "image/png" },
          stream,
          abort() {
            clientAbortCalled = true;
          },
        };
      },
      initGoogleResumableUploadFn: async () => ({
        uploadUrl: "https://push.clients6.google.com/upload/?id=abort-put",
      }),
      pipeStreamToGoogleResumablePutFn: async ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              const e = new Error("aborted");
              e.name = "AbortError";
              reject(e);
            },
            { once: true }
          );
          setTimeout(() => abortAc.abort(), 15);
        }),
    }
  );
  assert.equal(abortedRes.stopped, true);
  assert.equal(clientAbortCalled, true);
  assert.equal(clientAbortStreamDestroyed, true);

  // 5. DOM fallback when /images form is unavailable throws explicit 503 UPSTREAM_BUSY (never silent ok)
  const brokenDomPage = createScriptedPage(({ url }) => {
    if (url.includes("/images")) return { submitted: false, reason: "no_studio_input" };
    return { at: "", bl: "", sid: "" };
  });
  const brokenDomRuntime = createMockRuntime({ slotId: "slot-dom-fail", page: brokenDomPage });
  await assert.rejects(
    () =>
      generateStudioImage(brokenDomRuntime, { userId: "user-a", prompt: "dom fallback fail" }, null, {
        executeStreamGenerateRpcFn: async function* () {
          yield { kind: "data", cid: "c_no_img", hasText: true, text: "no image returned" };
        },
      }),
    (err) => err.status === 503 && err.code === "UPSTREAM_BUSY"
  );
});

test("Extended static compliance: zero node:fs, res.text(), disk write APIs, or raw selector interpolation", () => {
  const extendedForbidden = /node:fs|res\.text\(|writeFile|createWriteStream/;
  const rawSelectorInterpolation = /document\.querySelector\(\s*`\[data-[^`]*\$\{/;
  for (const filename of ["slot-workspace-features.mjs"]) {
    const content = fs.readFileSync(path.join(SRC_DIR, filename), "utf8");
    assert.equal(
      extendedForbidden.test(content),
      false,
      `${filename} matched forbidden fs/buffer pattern: ${content.match(extendedForbidden)?.[0]}`
    );
    assert.equal(
      rawSelectorInterpolation.test(content),
      false,
      `${filename} contains unescaped selector interpolation: ${content.match(rawSelectorInterpolation)?.[0]}`
    );
  }
});

test("Node-side blob: media resolution signs resolved Google HTTPS images with exact MIME and drops unresolved blob: URLs", async () => {
  const secretHex = crypto.randomBytes(32).toString("hex");
  const blobResolved = "blob:https://gemini.google.com/036e42b7-1111-2222-3333-444455556666";
  const blobUnresolved = "blob:https://gemini.google.com/99999999-aaaa-bbbb-cccc-dddddddddddd";
  const fakeRuntime = {
    slotId: "slot-blob-test",
    resolveBlobMediaMeta(u) {
      if (u === blobResolved) {
        return {
          url: "https://lh3.googleusercontent.com/rd-gg/AJWXcNf_sample_catgirl",
          mimeType: "image/webp",
        };
      }
      return null;
    },
    resolveBlobMediaUrl(u) {
      return this.resolveBlobMediaMeta(u)?.url || "";
    },
    signMediaToken(userId, meta) {
      return signMediaToken({ ...meta, userId, slotId: this.slotId, secretHex });
    },
  };

  const turn = normalizeExtractedTurn(
    {
      role: "model",
      markdown: "",
      media: [
        { kind: "image", upstreamUrl: blobResolved, alt: "Anime catgirl", width: 1376, height: 768 },
        { kind: "image", upstreamUrl: blobUnresolved, alt: "Unmapped blob", width: 512, height: 512 },
      ],
    },
    { runtime: fakeRuntime, userId: "user-blob", slotId: "slot-blob-test" }
  );

  assert.equal(turn.media.length, 1, "Resolved blob: image must be signed while unresolved blob: must be dropped");
  assert.match(turn.media[0].streamUrl, /^\/api\/gemini\/media\//);
  assert.equal(turn.media[0].mimeType, "image/webp");
  assert.equal(turn.media[0].width, 1376);
  assert.equal(turn.media[0].height, 768);

  const token = turn.media[0].streamUrl.replace(/^\/api\/gemini\/media\//, "");
  const verified = verifyMediaToken(token, { secretHex, expectedUserId: "user-blob", expectedSlotId: "slot-blob-test" });
  assert.equal(verified.url, "https://lh3.googleusercontent.com/rd-gg/AJWXcNf_sample_catgirl");
  assert.equal(verified.ct, "image/webp");
  assert.match(verified.fn, /\.webp$/);
});

test("getImagesStudio signs official gstatic template thumbnails through /api/gemini/media/:token without leaking Google URLs", async () => {
  const secretHex = crypto.randomBytes(32).toString("hex");
  const mockPage = {
    url: () => "https://gemini.google.com/images",
    goto: async () => {},
    waitForSelector: async () => {},
    evaluate: async () => ({
      items: [],
      templates: [
        {
          key: "wood",
          label: "Wood",
          upstreamUrl: "https://www.gstatic.com/bard-robin-zs/discovery/discosurf/wood_thumb.webp",
        },
        {
          key: "evil",
          label: "Evil",
          upstreamUrl: "https://evil.example.com/ssrf.png",
        },
      ],
    }),
  };
  const runtime = {
    slotId: "slot-tpl-1",
    page: mockPage,
    enqueue: (fn) => fn(),
    ensureReady: async () => {},
    signMediaToken: (userId, meta) => signMediaToken({ ...meta, userId, slotId: "slot-tpl-1", secretHex }),
  };

  const res = await getImagesStudio(runtime, { userId: "user-tpl", secretHex });
  assert.equal(res.ok, true);
  assert.equal(res.templates.length, 1);
  assert.equal(res.templates[0].label, "Wood");
  assert.match(res.templates[0].streamUrl, /^\/api\/gemini\/media\//);
  assert.equal(res.templates[0].streamUrl.includes("gstatic.com"), false);
});

test("getImagesStudio merges convCache media summaries for gallery/reference picker", async () => {
  const page = createScriptedPage(() => ({ items: [], templates: [] }));
  const runtime = createMockRuntime({ slotId: "slot-gallery-1", page });
  runtime.convCache = new Map([
    [
      "conv_gallery_1",
      {
        cid: "conv_gallery_1",
        title: "Cats",
        at: 123,
        updatedAt: 123,
        turnCount: 2,
        turns: [
          {
            turnIndex: 1,
            role: "model",
            media: [
              {
                kind: "image",
                mediaId: "med_cached_1",
                upstreamUrl: "https://lh3.googleusercontent.com/gg/cached-cat",
                alt: "Cached cat",
                prompt: "a cat",
                width: 1024,
                height: 1024,
                mimeType: "image/png",
                turnIndex: 1,
                cid: "conv_gallery_1",
              },
              {
                kind: "image",
                mediaId: "",
                upstreamUrl: "blob:https://gemini.google.com/unbound-cat",
                alt: "Unbound cat",
                turnIndex: 1,
                cid: "conv_gallery_1",
              },
            ],
          },
        ],
        media: [
          {
            kind: "image",
            mediaId: "med_cached_1",
            upstreamUrl: "https://lh3.googleusercontent.com/gg/cached-cat",
            alt: "Cached cat",
            prompt: "a cat",
            width: 1024,
            height: 1024,
            mimeType: "image/png",
            turnIndex: 1,
            cid: "conv_gallery_1",
          },
          {
            kind: "image",
            mediaId: "",
            upstreamUrl: "blob:https://gemini.google.com/unbound-cat",
            alt: "Unbound cat",
            turnIndex: 1,
            cid: "conv_gallery_1",
          },
          {
            kind: "video",
            mediaId: "med_vid_1",
            upstreamUrl: "https://lh3.googleusercontent.com/gg/clip.mp4",
            turnIndex: 1,
            cid: "conv_gallery_1",
          },
        ],
      },
    ],
  ]);
  const portfolio = await getImagesStudio(runtime, { userId: "user-a" });
  assert.equal(portfolio.items.length, 1, "cached image visible; unbound blob and video excluded");
  assert.equal(portfolio.items[0].mediaId, "med_cached_1");
  assert.equal(portfolio.items[0].cid, "conv_gallery_1");
  assert.equal(portfolio.items[0].turnIndex, 1);
  assert.match(portfolio.items[0].streamUrl, /^\/api\/gemini\/media\//);
});

test("Studio queue timeout covers stall + retry attempt and blob grace is generous", () => {
  assert.ok(STUDIO_BLOB_GRACE_MS >= 10_000);
  assert.ok(
    STUDIO_QUEUE_TIMEOUT_MS >= STUDIO_STALL_TIMEOUT_MS + STUDIO_ATTEMPT_TIMEOUT_MS + 60_000,
    "outer queue timeout must not guillotine the second attempt"
  );
});

test("generateStudioImage errors instead of silently dropping an expired reference upload", async () => {
  const page = createScriptedPage(() => ({}));
  page.locator = () => ({ first: () => ({ click: async () => {} }) });
  const runtime = createMockRuntime({ slotId: "slot-studio-ref", page });
  const events = [];
  await assert.rejects(
    () =>
      generateStudioImage(
        runtime,
        {
          userId: "user-a",
          prompt: "edit this",
          uploads: [{ uploadId: "upl-1", uploadPath: "staged://upl-1", name: "ref.png" }],
        },
        (event, data) => events.push({ event, data })
      ),
    (err) => err.code === "UNSUPPORTED_FILE" && /re-upload/i.test(err.message)
  );
  assert.ok(events.some((e) => e.event === "error"));
});
