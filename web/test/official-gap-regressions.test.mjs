import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

import { createApiClient, translateError } from "../src/core/api-client.js";
import { shouldReloadActiveConversationOnSync } from "../src/core/app-store.js";

const read = (rel) => fs.readFile(new URL(rel, import.meta.url), "utf8");

test("shareToken is sent on conversation fetch; tempId sent on streamChat", async () => {
  const calls = [];
  const client = createApiClient({
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("/chat/stream")) {
        return new Response('event: done\ndata: {"ok":true}\n\n', {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return new Response(JSON.stringify({ ok: true, turns: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    sleepImpl: async () => {},
  });
  await client.getConversation("abc123", { shareToken: "tok-xyz" });
  assert.match(calls[0].url, /shareToken=tok-xyz/);

  const stream = client.streamChat({
    cid: "",
    requestId: "r-temp",
    prompt: "hi",
    temporary: true,
    tempId: "temp_123",
  });
  await stream.done;
  const body = JSON.parse(calls[1].init.body);
  assert.equal(body.cid, "");
  assert.equal(body.tempId, "temp_123");
  assert.equal(body.temporary, true);
});

test("main parses shareToken from hash and never uses fake temp cid", async () => {
  const main = await read("../src/main.js");
  assert.match(main, /shareToken/);
  assert.match(main, /REMOVED_VIEWS/);
  assert.doesNotMatch(main, /cid: `temp_\$\{/);
});

test("error copy passthrough for actionable codes (non-admin)", () => {
  const view = translateError(
    { code: "TOOL_ACTIVATION_FAILED", status: 502, message: "Image tool could not be activated. Try again." },
    { role: "user" },
  );
  assert.match(view.message, /Image tool could not be activated/);
  const quota = translateError(
    { code: "QUOTA_EXHAUSTED", status: 429, message: "Quota exhausted. Resets in 2 hours." },
    { role: "user" },
  );
  assert.match(quota.message, /Resets in 2 hours/);
  assert.equal(quota.showRetry, false);
});

test("settle: self job_done and metadata sync do not reload open chat", () => {
  const settled = new Map([["req-1", 1000]]);
  const base = {
    eventCid: "c1",
    activeCid: "c1",
    view: "chat",
    isTemporary: false,
    recentlySettled: settled,
    now: 2000,
  };
  assert.equal(
    shouldReloadActiveConversationOnSync({ ...base, reason: "job_done", eventRequestId: "req-1" }),
    false,
  );
  assert.equal(
    shouldReloadActiveConversationOnSync({ ...base, reason: "conversation_renamed", eventRequestId: "" }),
    false,
  );
  assert.equal(
    shouldReloadActiveConversationOnSync({ ...base, reason: "job_done", eventRequestId: "req-other-device" }),
    true,
  );
  assert.equal(
    shouldReloadActiveConversationOnSync({
      ...base,
      reason: "job_done",
      eventRequestId: "req-1",
      now: 1000 + 31_000,
    }),
    true,
  );
  assert.equal(
    shouldReloadActiveConversationOnSync({ ...base, reason: "job_done", eventCid: "c2", eventRequestId: "x" }),
    false,
  );
});

test("silent sync refresh + shortcuts + a11y source guards", async () => {
  const main = await read("../src/main.js");
  assert.match(main, /silent: true/);
  assert.match(main, /isSilentInPlace/);
  assert.match(main, /recentlySettledRequestIds/);
  assert.match(main, /gem-ws-search-input/);
  const index = await read("../index.html");
  assert.doesNotMatch(index, /maximum-scale/);
  const css = await read("../src/styles.css");
  assert.match(css, /hover: none/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /safe-area-inset/);
  const composerCss = await read("../src/styles/composer-task.css");
  const at959 = composerCss.slice(composerCss.indexOf("@media (max-width: 959px)"));
  assert.match(at959.slice(0, 600), /gem-model-trigger/);
});

test("sidebar trusts server full-text matches", async () => {
  const sidebar = await read("../src/features/sidebar.js");
  assert.match(sidebar, /matchedQuery/);
});

test("user edit pencil is small and anchored below bubble bottom-right", async () => {
  const renderer = await read("../src/render/turn-renderer.js");
  const bubbleAppend = renderer.indexOf("row.appendChild(bubble)");
  const editAppend = renderer.indexOf("row.appendChild(editBtn)");
  assert.ok(bubbleAppend > -1 && editAppend > bubbleAppend, "bubble precedes edit trigger sibling");
  const renderCss = await read("../src/styles/render.css");
  assert.match(renderCss, /\.gem-user-bubble-row \{[^}]*position: relative;[^}]*width: fit-content;/s);
  assert.match(renderCss, /\.gem-user-edit-trigger \{[^}]*position: absolute;[^}]*right: 2px;[^}]*top: calc\(100% \+ 2px\);[^}]*width: 24px;[^}]*height: 24px;/s);
  assert.match(renderCss, /\.gem-user-edit-trigger svg \{[^}]*width: 13px;[^}]*height: 13px;/s);
  const css = await read("../src/styles.css");
  assert.match(css, /#app \.gem-user-edit-trigger \{\s*opacity: 0;\s*pointer-events: none;/);
  assert.match(css, /@media \(hover: none\), \(max-width: 959px\) \{[^}]*#app \.gem-user-edit-trigger \{ opacity: 0\.72; pointer-events: auto; \}/s);
});
