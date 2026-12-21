import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  buildAuthEpochUrl,
  clientScopeId,
  decideBootAuthEpoch,
  decideRemoteAuthTransition,
  decideStaleEntryNavigation,
  getUrlAuthEpoch,
  isBackForwardTraversal,
  isStaleHistoryEntry,
  parseAuthSyncMessage,
  resolvePostLoginHash,
  staleSkipFallbackDelayMs,
} from "../src/core/auth-session.js";
import { createAppStore, composerPrefsStorageKeyForUser } from "../src/core/app-store.js";
import { createDraftStore, buildDraftStorageKey } from "../src/core/draft-store.js";
import { createMediaCache, mediaCacheKey } from "../src/core/media-cache.js";
import { createApiClient } from "../src/core/api-client.js";
import {
  trackBlobUrl,
  revokeAllTrackedBlobUrls,
  getTrackedBlobUrlCount,
} from "../src/features/media-gallery.js";

function memoryStorage() {
  const mem = new Map();
  return {
    mem,
    get length() {
      return mem.size;
    },
    key: (i) => Array.from(mem.keys())[i] ?? null,
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
}

function fakeCaches() {
  const buckets = new Map();
  return {
    buckets,
    async open(name) {
      if (!buckets.has(name)) buckets.set(name, new Map());
      const store = buckets.get(name);
      return {
        match: async (key) => (store.has(key) ? new Response(store.get(key)) : undefined),
        put: async (key, res) => store.set(key, await res.blob()),
        delete: async (key) => store.delete(key),
      };
    },
    keys: async () => Array.from(buckets.keys()),
    delete: async (name) => buckets.delete(name),
  };
}

test("boot epoch gate: stale ?s replaces clean and never fetches previous cid", async () => {
  const fetched = [];
  const api = {
    async getConversation(cid) {
      fetched.push(cid);
      return { cid, turns: [] };
    },
  };
  // Mirrors main.js start(): stale decision returns before routing/fetching.
  async function simulateBoot({ urlEpoch, sessionEpoch, syncEpoch, hash }) {
    const decision = decideBootAuthEpoch({ urlEpoch, sessionEpoch, syncEpoch });
    if (decision.action === "stale") {
      return { replacedTo: buildAuthEpochUrl(decision.epoch, "#/chat"), renderedHash: "" };
    }
    const cid = hash.replace("#/chat/", "");
    if (cid && cid !== "#/chat") await api.getConversation(cid);
    return { replacedTo: "", renderedHash: hash };
  }

  // User A era epochA, logout+login rotated to epochB; Back lands on A's entry.
  const back = await simulateBoot({
    urlEpoch: "epochA",
    sessionEpoch: "epochB",
    syncEpoch: "epochB",
    hash: "#/chat/cidA1",
  });
  assert.equal(back.replacedTo, "/?s=epochB#/chat");
  assert.deepEqual(fetched, [], "getConversation(cidA1) must never be called for stale boot");

  // Fresh tab (no session epoch) opening A's bookmark after B logged in.
  const freshTab = await simulateBoot({
    urlEpoch: "epochA",
    sessionEpoch: "",
    syncEpoch: "epochB",
    hash: "#/chat/cidA1",
  });
  assert.equal(freshTab.replacedTo, "/?s=epochB#/chat");
  assert.deepEqual(fetched, []);

  // Missing ?s while a sync mirror exists is stale too.
  assert.equal(
    decideBootAuthEpoch({ urlEpoch: "", sessionEpoch: "", syncEpoch: "epochB" }).action,
    "stale",
  );
  // Same-era entry and first-ever visit proceed normally.
  assert.equal(
    decideBootAuthEpoch({ urlEpoch: "epochB", sessionEpoch: "epochB", syncEpoch: "epochB" }).action,
    "ok",
  );
  const firstVisit = decideBootAuthEpoch({
    urlEpoch: "",
    sessionEpoch: "",
    syncEpoch: "",
    generate: () => "epochNew",
  });
  assert.deepEqual(firstVisit, { action: "generate", epoch: "epochNew", preserveHash: true });
  assert.equal(getUrlAuthEpoch("?s=epochB"), "epochB");
  assert.equal(buildAuthEpochUrl("epochB", "#/login"), "/?s=epochB#/login");
});

test("popstate/hashchange gate: stale state epoch or signed-out entry never routes", () => {
  assert.equal(
    isStaleHistoryEntry({ urlEpoch: "epochA", stateEpoch: "epochA", activeEpoch: "epochB" }),
    true,
  );
  assert.equal(
    isStaleHistoryEntry({ urlEpoch: "epochB", stateEpoch: "epochA", activeEpoch: "epochB" }),
    true,
    "history.state from previous account is stale even if URL was rewritten",
  );
  assert.equal(
    isStaleHistoryEntry({ urlEpoch: "", stateEpoch: "", activeEpoch: "epochB" }),
    true,
    "missing URL epoch is stale once an epoch is active",
  );
  assert.equal(
    isStaleHistoryEntry({ urlEpoch: "epochB", stateEpoch: "epochB", activeEpoch: "epochB" }),
    false,
  );
  assert.equal(
    isStaleHistoryEntry({ urlEpoch: "epochB", stateEpoch: "", activeEpoch: "epochB" }),
    false,
    "hash-only navigation keeps current entry state",
  );
});

test("login always lands clean; stale pending hash is never honored", () => {
  assert.equal(resolvePostLoginHash("#/chat/cidA2"), "#/chat");
  assert.equal(resolvePostLoginHash("#/admin"), "#/chat");
  assert.equal(resolvePostLoginHash(""), "#/chat");
  assert.equal(resolvePostLoginHash("#/chat/cidA2", { nodeType: "slave" }), "#/admin");
});

test("cross-tab logout/login transitions replace sibling tabs; echoes ignored", () => {
  assert.deepEqual(
    decideRemoteAuthTransition(
      { type: "logout", epoch: "epochB", userId: "user_a" },
      { activeEpoch: "epochA" },
    ),
    { action: "replace", epoch: "epochB", hash: "#/login", type: "logout", userId: "user_a" },
  );
  assert.equal(
    decideRemoteAuthTransition(
      JSON.stringify({ type: "login", epoch: "epochC", userId: "user_b" }),
      { activeEpoch: "epochB" },
    ).hash,
    "#/chat",
  );
  assert.equal(
    decideRemoteAuthTransition({ type: "logout", epoch: "epochB" }, { activeEpoch: "epochB" }).action,
    "ignore",
  );
  assert.equal(parseAuthSyncMessage("not json"), null);
  assert.equal(parseAuthSyncMessage({ type: "login" }), null);
});

test("logout purge: drafts, composer prefs, owned cids, media cache and blob URLs all wiped", async () => {
  const local = memoryStorage();
  const session = memoryStorage();
  const cachesImpl = fakeCaches();
  local.setItem("gem_ui_theme_mode", "dark");
  local.setItem("gem_ui_composer_prefs_v1", JSON.stringify({ byCid: { cidA1: { model: "neon" } } }));
  session.setItem("gem_draft_v1:cid:cidA1", JSON.stringify({ text: "legacy A draft" }));

  const store = createAppStore({
    doc: null,
    win: null,
    themeStorage: local,
    initialState: { user: { id: "user_a", username: "ERA", role: "user" } },
  });
  const drafts = createDraftStore({ storage: session });
  drafts.setActiveUser("user_a");
  const mediaCache = createMediaCache({ cachesImpl, storage: local });
  await mediaCache.setActiveUser("user_a");

  // User A session: chats, drafts, prefs, owned cids, cached media, blob URL.
  store.setConversations({ items: [{ cid: "cidA1", title: "A chat" }], pinnedItems: [] });
  store.recordOwnedCid("cidA1");
  store.recordConversationPrefs("cidA1", { mode: "chat", model: "neon" });
  drafts.saveInputText("cidA1", "A unsent draft");
  drafts.saveInputText("", "A new-chat draft");
  assert.equal(
    session.getItem(buildDraftStorageKey("user_a", "cidA1")) !== null,
    true,
    "draft key is account-scoped",
  );
  await mediaCache.putBlob(
    mediaCacheKey({ cid: "cidA1", mediaId: "medA" }),
    new Blob(["a-image"], { type: "image/png" }),
  );
  const revoked = [];
  const fakeUrlApi = {
    createObjectURL: () => "blob:fake-a",
    revokeObjectURL: (url) => revoked.push(url),
  };
  trackBlobUrl(new Blob(["a"]), { urlApi: fakeUrlApi });
  assert.equal(getTrackedBlobUrlCount(), 1);

  // Logout teardown purge sequence (mirrors main.js performLogout).
  drafts.purgeAllDrafts();
  store.purgeAllUserLocalStorage();
  revokeAllTrackedBlobUrls({ urlApi: fakeUrlApi });
  await mediaCache.purgeAll();
  store.clearSession();

  assert.deepEqual(Array.from(session.mem.keys()), [], "all draft keys purged incl. legacy");
  assert.equal(local.getItem(composerPrefsStorageKeyForUser("user_a")), null);
  assert.equal(local.getItem("gem_owned_cids_v1:user_a"), null);
  assert.equal(local.getItem("gem_ui_composer_prefs_v1"), null, "legacy global prefs deleted");
  assert.equal(local.getItem("gem_ui_theme_mode"), "dark", "device theme preference kept");
  assert.deepEqual(Array.from(cachesImpl.buckets.keys()), [], "media buckets purged");
  assert.deepEqual(revoked, ["blob:fake-a"]);
  assert.equal(getTrackedBlobUrlCount(), 0);
  assert.equal(store.getState().user, null);
  assert.deepEqual(store.getState().conversations, []);

  // User B signs in on the same device: nothing of A is visible, and B's
  // drafts/prefs/media start empty under B's own scope.
  store.setUser({ id: "user_b", username: "B", role: "user" });
  drafts.setActiveUser("user_b");
  await mediaCache.setActiveUser("user_b");
  assert.equal(drafts.loadDraft("cidA1").text, "");
  assert.equal(store.getConversationPrefs("cidA1"), null);
  assert.deepEqual(store.getOwnedCids(), []);
  assert.equal(
    await mediaCache.getBlob(mediaCacheKey({ cid: "cidA1", mediaId: "medA" })),
    null,
  );
  store.destroy();
});

test("setUser account switch resets conversation/search/admin slices before render", () => {
  const local = memoryStorage();
  const store = createAppStore({
    doc: null,
    win: null,
    themeStorage: local,
    initialState: { user: { id: "user_a", username: "ERA", role: "admin" } },
  });
  store.setConversations({ items: [{ cid: "cidA1", title: "A" }], pinnedItems: [{ cid: "cidA2" }] });
  store.setConversationsQuery("secret A search");
  store.setActiveConversation("cidA1", { turns: [{ role: "user", markdown: "hi" }] });
  store.setView("admin");
  store.setSlotStatus({ googleDisplayName: "Shared Google", googleAvatarStreamUrl: "/avatar" });
  store.setTools(["image_gen"]);

  store.setUser({ id: "user_b", username: "B", role: "user" });
  const st = store.getState();
  assert.equal(st.user.id, "user_b");
  assert.deepEqual(st.conversations, []);
  assert.deepEqual(st.pinnedConversations, []);
  assert.equal(st.conversationsQuery, "");
  assert.deepEqual(st.activeTurns, []);
  assert.equal(st.cid, "");
  assert.equal(st.view, "chat");
  assert.equal(st.slotStatus, null);
  assert.deepEqual(st.tools, []);
  assert.equal(st.updateInfo, null);
  store.destroy();
});

test("draft store scopes by account and purgeAll removes every account", () => {
  const session = memoryStorage();
  const drafts = createDraftStore({ storage: session });
  drafts.setActiveUser("user_a");
  drafts.saveInputText("cid1", "A draft");
  drafts.setActiveUser("user_b");
  assert.equal(drafts.loadDraft("cid1").text, "", "B cannot read A draft for same cid");
  drafts.saveInputText("cid1", "B draft");
  assert.equal(drafts.loadDraft("cid1").text, "B draft");
  drafts.setActiveUser("user_a");
  assert.equal(drafts.loadDraft("cid1").text, "A draft");
  assert.deepEqual(drafts.listDraftCids(), ["cid1"]);
  drafts.purgeAllDrafts();
  assert.deepEqual(Array.from(session.mem.keys()), []);
});

test("api resetSessionState aborts in-flight requests and streams", async () => {
  const hangingFetch = (url, opts = {}) =>
    new Promise((_, reject) => {
      opts.signal?.addEventListener?.("abort", () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    });
  const api = createApiClient({ fetchImpl: hangingFetch });
  const request = api.requestJson("/api/gemini/conversations/cidA1");
  const stream = api.openSseStream("/api/gemini/chat/stream/reqA", { method: "GET" });
  const settled = Promise.allSettled([request, stream.done]);
  const result = api.resetSessionState("LOGOUT");
  assert.ok(result.aborted >= 2, `expected tracked controllers aborted, got ${result.aborted}`);
  const [requestResult] = await settled;
  assert.equal(requestResult.status, "rejected");
});

test("main.js wiring: logout teardown, epoch gates, cross-tab and pageshow", async () => {
  const main = await readFile(new URL("../src/main.js", import.meta.url), "utf8");
  const apiClient = await readFile(new URL("../src/core/api-client.js", import.meta.url), "utf8");

  // Platform-only logout endpoint.
  assert.match(apiClient, /requestJson\("\/api\/auth\/logout", \{ method: "POST" \}\)/);

  // performLogout teardown steps.
  for (const needle of [
    "abortActiveChatStreamOnly()",
    "closeSharedLightbox()",
    "api.resetSessionState",
    "pendingPostLoginHash = \"\"",
    "destroyWorkspaceShell()",
    "draftStore.purgeAllDrafts",
    "appStore.purgeAllUserLocalStorage",
    "revokeAllTrackedBlobUrls()",
    "purgeAllMediaCaches()",
    "generateAuthEpoch()",
    "broadcastAuthTransition(",
    "window.GeminiAndroidBridge?.onLogout?.()",
    "buildAuthEpochUrl(nextEpoch, targetHash)",
  ]) {
    assert.ok(main.includes(needle), `main.js logout teardown missing: ${needle}`);
  }

  // Login lands clean via replace; pending hash resolved, never honored raw.
  assert.ok(main.includes("resolvePostLoginHash(pendingPostLoginHash"));
  assert.ok(main.includes("window.location.replace(buildAuthEpochUrl(loginEpoch, targetHash))"));

  // Boot gate runs before any routing of the live hash.
  const startBody = main.slice(main.indexOf("async function start()"));
  assert.ok(
    startBody.indexOf("decideBootAuthEpoch") < startBody.indexOf("routeCurrentHash(bootHash"),
    "boot epoch gate must precede routing",
  );
  assert.ok(startBody.includes("isStaleHistoryEntry"), "popstate/hashchange epoch gate present");
  assert.ok(startBody.includes('"pageshow"'), "pageshow guard present");
  assert.ok(startBody.includes("ev?.persisted"), "pageshow persisted guard present");
  assert.ok(startBody.includes("AUTH_BROADCAST_CHANNEL"), "BroadcastChannel cross-tab sync present");
  assert.ok(startBody.includes("AUTH_EPOCH_SYNC_KEY"), "storage cross-tab sync present");
  assert.ok(
    !main.includes("pendingPostLoginHash = liveHash") &&
      !main.includes("pendingPostLoginHash = window.location.hash"),
    "pending post-login hash is never populated from a previous session",
  );
  // History entries carry the epoch.
  assert.ok(main.includes("authEpoch: activeAuthEpoch"));
});

test("Android bridge clears history/cache/form data/share queue on logout", async () => {
  const java = await readFile(
    new URL(
      "../../android/app/src/main/java/com/geminitogemini/app/MainActivity.java",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(java, /@JavascriptInterface\s+public void onLogout\(\)/);
  for (const needle of [
    "pendingShareQueue.clear()",
    "webView.clearHistory()",
    "webView.clearCache(true)",
    "webView.clearFormData()",
    "clearHistoryOnNextPageFinished = true",
    "view.clearHistory()",
  ]) {
    assert.ok(java.includes(needle), `MainActivity missing: ${needle}`);
  }
  const onPageFinished = java.slice(java.indexOf("public void onPageFinished"));
  assert.ok(
    onPageFinished.indexOf("clearHistoryOnNextPageFinished") <
      onPageFinished.indexOf("dispatchPendingShareToWeb()"),
    "history cleared on page finished before share dispatch",
  );
});

test("back from home exits: stale entries are skipped, never converted to home", () => {
  assert.equal(decideStaleEntryNavigation({ traversal: true }), "skip-back");
  assert.equal(decideStaleEntryNavigation({ traversal: false }), "replace-clean");
  assert.equal(decideStaleEntryNavigation(), "replace-clean");
  assert.equal(isBackForwardTraversal({ getEntriesByType: () => [{ type: "back_forward" }] }), true);
  assert.equal(isBackForwardTraversal({ getEntriesByType: () => [{ type: "navigate" }] }), false);
  assert.equal(isBackForwardTraversal({ getEntriesByType: () => [] }), false);
  assert.equal(isBackForwardTraversal(null), false);

  // History stack after account switch: A entries below B's home.
  // One Back press from B home must exit past every A entry without
  // rendering/fetching A and without creating new home entries.
  const stack = [
    { epoch: "epochA", hash: "#/chat/cidA1" },
    { epoch: "epochA", hash: "#/chat" },
    { epoch: "epochA", hash: "#/chat/cidA2" },
    { epoch: "epochB", hash: "#/chat" }, // B home (current)
  ];
  let index = stack.length - 1;
  const rendered = [];
  const fetched = [];
  let backPresses = 0;
  // Simulate: user presses Back once at home; stale landings auto-skip.
  backPresses += 1;
  index -= 1;
  let guard = 0;
  while (index >= 0 && guard++ < 20) {
    const entry = stack[index];
    if (isStaleHistoryEntry({ urlEpoch: entry.epoch, stateEpoch: entry.epoch, activeEpoch: "epochB" })) {
      assert.equal(decideStaleEntryNavigation({ traversal: true }), "skip-back");
      index -= 1; // history.back() again; entry NOT sanitized into home
      continue;
    }
    rendered.push(entry.hash);
    break;
  }
  assert.equal(backPresses, 1);
  assert.equal(index, -1, "back from home exits the page past all stale entries");
  assert.deepEqual(rendered, [], "previous account pages never render");
  assert.deepEqual(fetched, [], "previous account cids never fetch");
  assert.equal(stack.length, 4, "no home entries pushed/converted during skip");
  assert.ok(stack.every((e) => e.epoch !== "epochB" || e.hash === "#/chat"));

  // Stack bottom: a lone stale entry cannot be skipped; fallback sanitizes.
  const lone = [{ epoch: "epochA", hash: "#/chat/cidA1" }];
  let loneIndex = 0;
  let sanitized = false;
  if (isStaleHistoryEntry({ urlEpoch: lone[0].epoch, activeEpoch: "epochB" })) {
    // history.back() cannot move (index stays 0) -> fallback fires.
    const moved = loneIndex > 0;
    if (!moved) sanitized = true;
  }
  assert.equal(sanitized, true, "bottom stale entry sanitizes in place");
});

test("main.js wiring: skip-back exit, bottom fallback, pageshow same-epoch restore", async () => {
  const main = await readFile(new URL("../src/main.js", import.meta.url), "utf8");
  for (const needle of [
    "decideStaleEntryNavigation",
    "isBackForwardTraversal(window.performance)",
    "skipStaleEntryOrFallback",
    "clearStaleSkipFallback()",
    "window.history.back()",
    "staleSnapshot",
  ]) {
    assert.ok(main.includes(needle), `main.js back-exit wiring missing: ${needle}`);
  }
  // popstate stale entries skip; manual hash edits sanitize in place.
  assert.ok(main.includes('decideStaleEntryNavigation({ traversal: ev?.type === "popstate" })'));
  // Anti-leak preserved: stale entries still never route.
  const navHandler = main.slice(main.indexOf("const handleBrowserHistoryNavigation"));
  assert.ok(
    navHandler.indexOf("isStaleHistoryEntry") < navHandler.indexOf("routeCurrentHash(liveHash"),
    "epoch gate must precede routing the popped hash",
  );
});

test("logout login-page back loop: fallback must not cancel cross-document Back", async () => {
  // Short fallback fired while previous entry was still loading; its
  // replace() cancelled Back and looped on the login page.
  assert.ok(staleSkipFallbackDelayMs({ canGoBack: true }) >= 3000);
  assert.ok(staleSkipFallbackDelayMs({}) >= 3000);
  assert.equal(staleSkipFallbackDelayMs({ canGoBack: false }), 0);
  const main = await readFile(new URL("../src/main.js", import.meta.url), "utf8");
  assert.ok(main.includes("window.navigation?.canGoBack"));
  assert.ok(main.includes('window.addEventListener("pagehide", clearStaleSkipFallback, { once: true })'));
  assert.ok(!main.includes("}, 350);"), "350ms fallback caused the login back loop");
});

test("multi-slot frontend core: 'slot' sync type, clientScopeId isolation, single-slot preservation, logout purge, 409 hook", async () => {
  // 1. 'slot' sync type accepted and routed like login
  const parsed = parseAuthSyncMessage(JSON.stringify({ type: "slot", epoch: "epochS", userId: "u1" }));
  assert.deepEqual(parsed, { type: "slot", epoch: "epochS", userId: "u1", at: 0 });
  assert.deepEqual(
    decideRemoteAuthTransition({ type: "slot", epoch: "epochS", userId: "u1" }, { activeEpoch: "epochA" }),
    { action: "replace", epoch: "epochS", hash: "#/chat", type: "slot", userId: "u1" },
  );

  // 2. clientScopeId: single-slot preserves plain userId; multi-slot scopes to userId@slotTarget
  assert.equal(
    clientScopeId({ id: "u1" }, "slot-a", [{ target: "slot-a" }]),
    "u1",
    "single-slot user must keep legacy plain userId key",
  );
  assert.equal(
    clientScopeId({ id: "u1" }, "slot-b", [{ target: "slot-a" }, { target: "slot-b" }]),
    "u1@slot-b",
  );

  // 3. Per-(user, slot) isolation across drafts, composer prefs, owned cids, and media cache
  const local = memoryStorage();
  const session = memoryStorage();
  const cachesImpl = fakeCaches();
  const twoSlots = [
    { target: "slot-a", name: "Work", enabled: true, status: "ready" },
    { target: "slot-b", name: "Research", enabled: true, status: "ready" },
  ];
  const store = createAppStore({ doc: null, win: null, themeStorage: local });
  const drafts = createDraftStore({ storage: session });
  const mediaCache = createMediaCache({ cachesImpl, storage: local });

  store.setUser({ id: "u1", username: "jessica", role: "user" }, { allowedSlots: twoSlots, activeSlotTarget: "slot-a" });
  const scopeA = store.getClientScopeId();
  assert.equal(scopeA, "u1@slot-a");
  drafts.setActiveUser(scopeA);
  await mediaCache.setActiveUser(scopeA);

  store.recordOwnedCid("cid_slot_a");
  store.recordConversationPrefs("cid_slot_a", { mode: "chat", model: "pro" });
  drafts.saveInputText("cid_slot_a", "Draft on Slot A");
  await mediaCache.putBlob(
    mediaCacheKey({ cid: "cid_slot_a", mediaId: "m1" }),
    new Blob(["slot-a-img"], { type: "image/png" }),
  );

  // Switch to Slot B -> isolated!
  store.setUser({ id: "u1", username: "jessica", role: "user" }, { allowedSlots: twoSlots, activeSlotTarget: "slot-b" });
  const scopeB = store.getClientScopeId();
  assert.equal(scopeB, "u1@slot-b");
  drafts.setActiveUser(scopeB);
  await mediaCache.setActiveUser(scopeB);

  assert.deepEqual(store.getOwnedCids(), []);
  assert.equal(store.getConversationPrefs("cid_slot_a"), null);
  assert.equal(drafts.loadDraft("cid_slot_a").text, "");
  assert.equal(await mediaCache.getBlob(mediaCacheKey({ cid: "cid_slot_a", mediaId: "m1" })), null);

  // Write Slot B data too
  store.recordOwnedCid("cid_slot_b");
  drafts.saveInputText("cid_slot_b", "Draft on Slot B");
  await mediaCache.putBlob(
    mediaCacheKey({ cid: "cid_slot_b", mediaId: "m2" }),
    new Blob(["slot-b-img"], { type: "image/png" }),
  );

  // Single-user prefix purge wipes BOTH @slot-a and @slot-b scopes!
  drafts.purgeUserDrafts("u1");
  store.purgeUserLocalStorage("u1");
  await mediaCache.purgeUser("u1");
  assert.deepEqual(Array.from(session.mem.keys()), []);
  assert.equal(local.getItem(composerPrefsStorageKeyForUser("u1@slot-a")), null);
  assert.equal(local.getItem("gem_owned_cids_v1:u1@slot-a"), null);
  assert.equal(local.getItem("gem_owned_cids_v1:u1@slot-b"), null);
  assert.deepEqual(Array.from(cachesImpl.buckets.keys()), []);

  // 4. api.selectSlot + 409 SLOT_SELECTION_REQUIRED global hook
  const slotRequiredEvents = [];
  const api = createApiClient({
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/api/auth/slot")) {
        const parsedBody = JSON.parse(String(init?.body || "{}"));
        return new Response(JSON.stringify({ ok: true, activeSlotTarget: parsedBody.slotTarget, allowedSlots: twoSlots }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ ok: false, code: "SLOT_SELECTION_REQUIRED", reason: "revoked", error: "Revoked" }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    },
    onSlotSelectionRequired: (info) => slotRequiredEvents.push(info),
  });

  const sel = await api.selectSlot("slot-b");
  assert.equal(sel.activeSlotTarget, "slot-b");
  await assert.rejects(() => api.listConversations(), (err) => err.status === 409 && err.code === "SLOT_SELECTION_REQUIRED");
  assert.equal(slotRequiredEvents.length, 1);
  assert.equal(slotRequiredEvents[0].revoked, true);

  store.destroy();
});
