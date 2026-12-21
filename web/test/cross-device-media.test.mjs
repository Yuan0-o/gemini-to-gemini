import test from "node:test";
import assert from "node:assert/strict";

import { createApiClient, buildMediaDescriptor } from "../src/core/api-client.js";
import {
  isSafeMediaStreamUrl,
  normalizeMediaItem,
  downloadMediaItem,
} from "../src/features/media-gallery.js";
import { downloadPreviewAttachment } from "../src/features/attachment-preview.js";
import { fetchGeneratedFileBlob } from "../src/render/turn-renderer.js";

test("buildMediaDescriptor keeps stable coordinates, drops junk", () => {
  const desc = buildMediaDescriptor({
    mediaId: "med_1", kind: "image", turnIndex: 2, itemIndex: 1,
    slotKind: "media", filename: "a.png",
  });
  assert.deepEqual(desc, {
    mediaId: "med_1", kind: "image", turnIndex: 2, itemIndex: 1,
    slotKind: "media", filename: "a.png",
  });
  assert.equal(buildMediaDescriptor({ kind: "image" }), null);
  assert.deepEqual(buildMediaDescriptor({ fileId: "gfile_1", kind: "bogus", turnIndex: -1 }),
    { mediaId: "gfile_1" });
});

test("asset stream URLs are safe; normalizeMediaItem preserves descriptor fields", () => {
  assert.equal(isSafeMediaStreamUrl("/api/gemini/assets/ast_abc"), true);
  assert.equal(isSafeMediaStreamUrl("/api/gemini/media/token123"), true);
  assert.equal(isSafeMediaStreamUrl("https://evil.example/x.png"), false);
  const item = normalizeMediaItem({
    mediaId: "med_1", assetId: "ast_1", kind: "image",
    streamUrl: "/api/gemini/assets/ast_1", turnIndex: 4, itemIndex: 2,
    slotKind: "media", filename: "a.png",
  });
  assert.equal(item.assetId, "ast_1");
  assert.equal(item.turnIndex, 4);
  assert.equal(item.itemIndex, 2);
  assert.equal(item.slotKind, "media");
});

test("refreshMediaTokens sends descriptors in body", async () => {
  let captured = null;
  const api = createApiClient({
    fetchImpl: async (url, init) => {
      captured = { url: String(url), body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ ok: true, items: [], refreshed: {} }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    },
  });
  await api.refreshMediaTokens({
    cid: "cid1",
    mediaDescriptors: [{ mediaId: "med_1", kind: "image", turnIndex: 1, itemIndex: 0, slotKind: "media" }],
  });
  assert.match(captured.url, /media\/refresh/);
  assert.deepEqual(captured.body.mediaIds, ["med_1"]);
  assert.deepEqual(captured.body.media, [
    { mediaId: "med_1", kind: "image", turnIndex: 1, itemIndex: 0, slotKind: "media" },
  ]);
});

test("downloadPreviewAttachment desktop uses recovery blob, not raw href", async () => {
  let fetched = 0;
  const clicks = [];
  const doc = {
    body: { appendChild() {} },
    createElement: () => ({
      href: "", download: "",
      click() { clicks.push(this.href); },
      remove() {},
    }),
  };
  const ok = await downloadPreviewAttachment({
    name: "r.pdf",
    streamUrl: "/api/gemini/media/expired-token",
    fetchStreamBlob: async () => { fetched += 1; return new Blob(["pdf"], { type: "application/pdf" }); },
    win: {},
    doc,
  });
  assert.equal(ok, true);
  assert.equal(fetched, 1, "desktop download must go through fetchStreamBlob recovery");
  assert.equal(clicks.length, 1);
  assert.match(clicks[0], /^blob:/);
});

test("downloadMediaItem fetches via recovery with descriptor and saves blob", async () => {
  const calls = [];
  const apiClient = {
    fetchMediaWithRecovery: async (args) => {
      calls.push(args);
      return { url: args.url, response: { blob: async () => new Blob(["img"], { type: "image/png" }) } };
    },
  };
  const clicks = [];
  const doc = {
    body: { appendChild() {} },
    createElement: () => ({
      href: "", download: "",
      click() { clicks.push({ href: this.href, download: this.download }); },
      remove() {},
    }),
  };
  const ok = await downloadMediaItem(
    {
      mediaId: "med_9", kind: "image", streamUrl: "/api/gemini/assets/ast_9",
      turnIndex: 1, itemIndex: 0, slotKind: "media", filename: "g.png",
    },
    { cid: "cid9", apiClient, doc, win: {} }
  );
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].descriptor, {
    mediaId: "med_9", kind: "image", turnIndex: 1, itemIndex: 0,
    slotKind: "media", filename: "g.png",
  });
  assert.equal(clicks[0].download, "g.png");
  assert.match(clicks[0].href, /^blob:/);
});

test("fetchGeneratedFileBlob fallback uses credentials include + resolved URL", async () => {
  let captured = null;
  const api = { resolveUrl: (p) => `https://gateway.example${p}` };
  const blob = await fetchGeneratedFileBlob(
    { fileId: "gfile_1", filename: "a.csv", downloadUrl: "/api/gemini/generated-file?cid=c1&fileId=gfile_1" },
    {
      api, cid: "c1",
      fetchImpl: async (url, init) => {
        captured = { url, init };
        return new Response("a,b\n1,2", { status: 200, headers: { "content-type": "text/csv" } });
      },
    }
  );
  assert.equal(await blob.text(), "a,b\n1,2");
  assert.equal(captured.init.credentials, "include");
  assert.match(captured.url, /^https:\/\/gateway\.example\/api\/gemini\/generated-file/);
});
