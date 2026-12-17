import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";

// Isolate control.db in an ephemeral temp directory BEFORE dynamically importing db-backed modules.
const tempRootDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-m01-relay-test-"));
const tempDataDir = path.join(tempRootDir, "data");
const tempCertDir = path.join(tempRootDir, "certs");
fs.mkdirSync(tempDataDir, { recursive: true });
fs.mkdirSync(tempCertDir, { recursive: true });

process.env.DATA_DIR = tempDataDir;
process.env.ADMIN_INIT_PASSWORD = "m01-ephemeral-test-password";

const relayProvider = await import("../src/relay-provider.mjs");
const mediaRelayMod = await import("../src/media-stream-relay.mjs");
const uploadRelayMod = await import("../src/upload-stream-relay.mjs");
const dbMod = await import("../src/db.mjs");

const {
  RELAY_PROVIDER_LOCAL_10808,
  RELAY_MODE_LOCAL_10808,
  MEDIA_TOKEN_TTL_MS,
  isAllowedGoogleHost,
  isAllowedGoogleUrl,
  isAllowedGoogleDownloadUrl,
  isSameGoogleSite,
  signMediaToken,
  verifyMediaToken,
  maskSecret,
  buildSanitizedRelayConfig,
  updateRelayConfig,
  rotateRelaySecret,
  initGoogleResumableUpload,
} = relayProvider;

const { createMediaStreamRelay, buildContentDisposition } = mediaRelayMod;
const { createUploadStreamRelay, parseUploadRequestMeta } = uploadRelayMod;

const require = createRequire(import.meta.url);
const cjsTls = require("node:tls");

function generateTestCaAndServerCert(certDir) {
  const caKey = path.join(certDir, "ca.key");
  const caCrt = path.join(certDir, "ca.crt");
  const srvKey = path.join(certDir, "server.key");
  const srvCsr = path.join(certDir, "server.csr");
  const srvCrt = path.join(certDir, "server.crt");
  const extFile = path.join(certDir, "san.ext");

  fs.writeFileSync(
    extFile,
    [
      "basicConstraints=CA:FALSE",
      "keyUsage=digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      "subjectAltName=DNS:lh3.googleusercontent.com,DNS:push.clients6.google.com,DNS:media.gstatic.com,DNS:i.ytimg.com,DNS:evil.example.com,IP:127.0.0.1",
    ].join("\n"),
    "utf8"
  );

  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", caCrt, "-days", "1", "-subj", "/CN=GeminiM01TestCA"], {
    stdio: "pipe",
  });
  execFileSync("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", srvKey, "-out", srvCsr, "-subj", "/CN=lh3.googleusercontent.com"], {
    stdio: "pipe",
  });
  execFileSync("openssl", ["x509", "-req", "-in", srvCsr, "-CA", caCrt, "-CAkey", caKey, "-CAcreateserial", "-out", srvCrt, "-days", "1", "-extfile", extFile], {
    stdio: "pipe",
  });

  return {
    caPem: fs.readFileSync(caCrt, "utf8"),
    keyPem: fs.readFileSync(srvKey, "utf8"),
    certPem: fs.readFileSync(srvCrt, "utf8"),
  };
}

function listenServer(server, opts = { host: "127.0.0.1", port: 0 }) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts, () => {
      server.off("error", reject);
      resolve(server.address());
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

/**
 * Local SOCKS5h proxy stub that asserts remote DNS (ATYP 0x03) and tunnels matching hostnames
 * to local TLS mock servers with instant bidirectional close propagation.
 */
function createSocks5hStub(routeMap) {
  const connections = [];
  const activeSockets = new Set();

  const server = net.createServer((clientSock) => {
    activeSockets.add(clientSock);
    clientSock.once("close", () => activeSockets.delete(clientSock));

    let buf = Buffer.alloc(0);
    let stage = 0;

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        const nmethods = buf[1];
        if (buf.length < 2 + nmethods) return;
        buf = buf.subarray(2 + nmethods);
        stage = 1;
        clientSock.write(Buffer.from([0x05, 0x00]));
      }
      if (stage === 1) {
        if (buf.length < 4) return;
        const ver = buf[0];
        const cmd = buf[1];
        const atyp = buf[3];
        if (ver !== 0x05 || cmd !== 0x01 || atyp !== 0x03) {
          connections.push({ ver, cmd, atyp, domain: null, port: null, accepted: false });
          clientSock.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        if (buf.length < 5) return;
        const len = buf[4];
        if (buf.length < 5 + len + 2) return;
        const domain = buf.subarray(5, 5 + len).toString("utf8");
        const port = buf.readUInt16BE(5 + len);
        const remaining = buf.subarray(5 + len + 2);
        buf = Buffer.alloc(0);
        stage = 2;
        clientSock.off("data", onData);

        const targetPort = routeMap.get(domain.toLowerCase());
        if (!targetPort) {
          connections.push({ ver, cmd, atyp, domain, port, accepted: false });
          clientSock.end(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }

        connections.push({ ver, cmd, atyp, domain, port, accepted: true });
        const upstreamSock = net.createConnection({ host: "127.0.0.1", port: targetPort }, () => {
          clientSock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (remaining.length > 0) upstreamSock.write(remaining);
          clientSock.pipe(upstreamSock);
          upstreamSock.pipe(clientSock);
        });

        activeSockets.add(upstreamSock);
        upstreamSock.once("close", () => activeSockets.delete(upstreamSock));
        upstreamSock.on("error", () => clientSock.destroy());
        clientSock.on("error", () => upstreamSock.destroy());
        clientSock.once("close", () => upstreamSock.destroy());
        upstreamSock.once("close", () => clientSock.destroy());
      }
    };

    clientSock.on("data", onData);
  });

  return {
    server,
    connections,
    destroyAll() {
      for (const s of activeSockets) {
        try {
          s.destroy();
        } catch {}
      }
      activeSockets.clear();
    },
  };
}

function httpRequestSimple(port, { method = "GET", reqPath = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on("error", reject);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

function readNextChunk(stream) {
  return new Promise((resolve, reject) => {
    const onData = (chunk) => {
      cleanup();
      resolve(chunk);
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("error", onError);
      stream.off("end", onEnd);
    };
    stream.on("data", onData);
    stream.on("error", onError);
    stream.on("end", onEnd);
  });
}

function createMemoryStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getConfig(key, fallback = "") {
      return map.has(key) ? map.get(key) : fallback;
    },
    setConfig(key, value) {
      map.set(key, String(value));
    },
    getAllConfig() {
      return Object.fromEntries(map.entries());
    },
  };
}

describe("M01 relay-provider: allowlist, AES-256-GCM tokens, sanitized config & secret rotation", () => {
  it("enforces strict Google HTTPS allowlist and rejects HTTP, IPs, private hosts, spoofing, and non-443 ports", () => {
    const allowedUrls = [
      "https://google.com/images/logo.png",
      "https://gemini.google.com/app",
      "https://push.clients6.google.com/upload/",
      "https://lh3.googleusercontent.com/a/photo=s0",
      "https://yt3.ggpht.com/avatar.jpg",
      "https://fonts.gstatic.com/s/font.woff2",
      "https://r1---sn-abc.gvt1.com/videoplayback",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://i.ytimg.com/vi/abc123/hqdefault.jpg",
      "https://storage.googleapis.com/bucket/item.mp4",
      "https://LH3.GOOGLEUSERCONTENT.COM:443/upper",
    ];
    for (const url of allowedUrls) {
      assert.equal(isAllowedGoogleUrl(url), true, `Expected allowed URL: ${url}`);
      assert.equal(isAllowedGoogleDownloadUrl(url), true, `Expected allowed download URL: ${url}`);
    }

    const rejectedUrls = [
      "http://lh3.googleusercontent.com/a/photo",
      "file:///etc/passwd",
      "ftp://google.com/file",
      "https://127.0.0.1/secret",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/internal",
      "https://192.168.1.1/admin",
      "https://[::1]/secret",
      "https://[::ffff:127.0.0.1]/secret",
      "https://localhost/media",
      "https://sub.localhost/media",
      "https://evilgoogle.com/img.png",
      "https://google.com.evil.com/img.png",
      "https://googleusercontent.com.attacker.net/img.png",
      "https://google.com@evil.com/img.png",
      "https://user:pass@lh3.googleusercontent.com/img.png",
      "https://lh3.googleusercontent.com:8443/img.png",
      "https://lh3.googleusercontent.com./img.png",
      "https://2130706433/img.png",
      "https://0x7f000001/img.png",
      "",
    ];
    for (const url of rejectedUrls) {
      assert.equal(isAllowedGoogleUrl(url), false, `Expected rejected URL: ${url}`);
      assert.equal(isAllowedGoogleDownloadUrl(url), false, `Expected rejected download URL: ${url}`);
    }

    assert.equal(isAllowedGoogleHost("127.0.0.1"), false);
    assert.equal(isAllowedGoogleHost("[::1]"), false);
    assert.equal(isSameGoogleSite("lh3.googleusercontent.com", "lh5.googleusercontent.com"), true);
    assert.equal(isSameGoogleSite("gemini.google.com", "lh3.googleusercontent.com"), false);
  });

  it("signs & verifies AES-256-GCM 15-minute media tokens and enforces tamper 403 and expiration 410", () => {
    const secretHex = crypto.randomBytes(32).toString("hex");
    const t0 = 1_750_000_000_000;

    const signed = signMediaToken({
      userId: "user-alice",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/gen/img-1",
      kind: "image",
      filename: "../中文 图片.png",
      mimeType: "image/png; charset=binary",
      nowMs: t0,
      secretHex,
    });

    assert.equal(signed.expiresAt, t0 + MEDIA_TOKEN_TTL_MS);
    assert.equal(signed.streamUrl, `/api/gemini/media/${encodeURIComponent(signed.token)}`);
    assert.equal(signed.payload.u, "user-alice");
    assert.equal(signed.payload.s, "slot-1");
    assert.equal(signed.payload.k, "image");
    assert.equal(signed.payload.fn, "_中文 图片.png");
    assert.equal(signed.payload.ct, "image/png");

    // Valid before expiry
    const verified = verifyMediaToken(signed.token, { secretHex, nowMs: t0 + MEDIA_TOKEN_TTL_MS - 1 });
    assert.deepEqual(verified, signed.payload);

    // Expired at/after TTL -> 410 MEDIA_TOKEN_EXPIRED
    assert.throws(
      () => verifyMediaToken(signed.token, { secretHex, nowMs: t0 + MEDIA_TOKEN_TTL_MS }),
      (err) => err.status === 410 && err.code === "MEDIA_TOKEN_EXPIRED"
    );

    // Tampered token byte -> 403 FORBIDDEN
    const rawBuf = Buffer.from(signed.token, "base64url");
    rawBuf[rawBuf.length - 1] ^= 0xff;
    const tampered = rawBuf.toString("base64url");
    assert.throws(
      () => verifyMediaToken(tampered, { secretHex, nowMs: t0 + 1000 }),
      (err) => err.status === 403 && err.code === "FORBIDDEN"
    );

    // Wrong key -> 403 FORBIDDEN
    const otherSecret = crypto.randomBytes(32).toString("hex");
    assert.throws(
      () => verifyMediaToken(signed.token, { secretHex: otherSecret, nowMs: t0 + 1000 }),
      (err) => err.status === 403 && err.code === "FORBIDDEN"
    );

    // Disallowed URL at signing -> 403 FORBIDDEN
    assert.throws(
      () =>
        signMediaToken({
          userId: "user-alice",
          slotId: "slot-1",
          url: "https://127.0.0.1/evil.png",
          secretHex,
        }),
      (err) => err.status === 403 && err.code === "FORBIDDEN"
    );
  });

  it("builds sanitized relay config DTO without plaintext relay_secret and rotates secret cleanly", () => {
    const initialSecret = crypto.randomBytes(32).toString("hex");
    const legacyNodeSecret = crypto.randomBytes(32).toString("hex");
    const store = createMemoryStore({
      default_proxy: "socks5://127.0.0.1:10808",
      relay_provider: "cloudflare-worker",
      relay_secret: initialSecret,
      site_domain: "gemini.example.com",
      chunk_size_bytes: String(16 * 1024 * 1024),
      relay_nodes: JSON.stringify([
        {
          id: "cf-primary",
          name: "Legacy Worker",
          provider: "cloudflare-worker",
          baseUrl: "https://relay.example.com",
          secret: legacyNodeSecret,
          enabled: true,
        },
      ]),
    });

    const dto = buildSanitizedRelayConfig(null, { store });
    const serialized = JSON.stringify(dto);
    assert.equal(dto.relayMode, RELAY_MODE_LOCAL_10808);
    assert.equal(dto.relayProvider, RELAY_PROVIDER_LOCAL_10808);
    assert.equal(dto.defaultProxy, "socks5h://127.0.0.1:10808");
    assert.equal(dto.externalWorkerRequired, false);
    assert.equal(dto.storagePolicy, "zero-business-data-on-disk");
    assert.equal(dto.relaySecretConfigured, true);
    assert.equal(dto.relaySecretMasked, maskSecret(initialSecret));
    assert.equal(serialized.includes(initialSecret), false);
    assert.equal(serialized.includes(legacyNodeSecret), false);
    assert.equal(dto.legacyNodes[0].hasCustomSecret, true);
    assert.equal("secret" in dto.legacyNodes[0], false);

    // Reject plaintext relay_secret update via updateRelayConfig
    assert.throws(
      () => updateRelayConfig({ relay_secret: crypto.randomBytes(32).toString("hex") }, { store }),
      (err) => err.status === 400 && err.code === "FORBIDDEN"
    );

    // Sign token before rotation
    const preRotateToken = signMediaToken({
      userId: "user-1",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/before-rotate",
      store,
    });
    assert.equal(verifyMediaToken(preRotateToken.token, { store }).u, "user-1");

    // Rotate secret explicitly
    const rotated = rotateRelaySecret({ store });
    const rotatedSerialized = JSON.stringify(rotated);
    const newSecretStored = store.getConfig("relay_secret");
    assert.notEqual(newSecretStored, initialSecret);
    assert.equal(rotated.ok, true);
    assert.equal(rotated.invalidatedPreviousTokens, true);
    assert.notEqual(rotated.relaySecretFingerprint, dto.relaySecretFingerprint);
    assert.equal(rotatedSerialized.includes(initialSecret), false);
    assert.equal(rotatedSerialized.includes(newSecretStored), false);
    assert.equal(store.getConfig("relay_provider"), RELAY_PROVIDER_LOCAL_10808);

    // Old token must fail immediately after rotation
    assert.throws(
      () => verifyMediaToken(preRotateToken.token, { store }),
      (err) => err.status === 403 && err.code === "FORBIDDEN"
    );

    // New token works seamlessly
    const postRotateToken = signMediaToken({
      userId: "user-1",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/after-rotate",
      store,
    });
    assert.equal(verifyMediaToken(postRotateToken.token, { store }).url, "https://lh3.googleusercontent.com/after-rotate");
  });
});

describe("M01 end-to-end streaming media & upload relay via local SOCKS5h proxy stub", () => {
  let certs;
  let originalTlsConnect;
  let mediaTlsServer;
  let uploadTlsServer;
  let socksStub;
  let socksProxyUrl;
  let appServer;
  let appPort;
  let testSecretHex;

  // Observable state for upstream assertions
  let mediaUpstreamHits = 0;
  let lastMediaHeaders = null;
  let slowStreamRelease = null;
  let hangStreamClosePromiseResolvers = [];

  let uploadInitRequests = [];
  let uploadPutState = {
    chunksReceived: [],
    firstChunkSeenPromise: null,
    resolveFirstChunk: null,
    holdBackpressure: false,
    releaseBackpressure: null,
    closeResolvers: [],
  };

  function resetUploadPutState() {
    let resolveFirst;
    const firstChunkSeenPromise = new Promise((r) => {
      resolveFirst = r;
    });
    uploadPutState = {
      chunksReceived: [],
      firstChunkSeenPromise,
      resolveFirstChunk: resolveFirst,
      holdBackpressure: false,
      releaseBackpressure: null,
      closeResolvers: [],
    };
  }

  let legacyImageMap = new Map();
  let uploadRelayInstance;
  let prevNativeX11;

  before(async () => {
    prevNativeX11 = process.env.CHROME_NATIVE_X11;
    process.env.CHROME_NATIVE_X11 = "0";
    certs = generateTestCaAndServerCert(tempCertDir);
    testSecretHex = crypto.randomBytes(32).toString("hex");
    dbMod.setConfig("relay_secret", testSecretHex);
    dbMod.setConfig("relay_provider", RELAY_PROVIDER_LOCAL_10808);

    // Inject ephemeral test CA into Node's CJS tls.connect ONLY for this test process so untouched
    // proxyStreamRequest + SocksProxyAgent still enforces full TLS verification against our test CA.
    originalTlsConnect = cjsTls.connect;
    const combinedCa = [...cjsTls.rootCertificates, certs.caPem];
    cjsTls.connect = function patchedTlsConnect(options, ...rest) {
      if (options && typeof options === "object" && !options.ca && !options.secureContext) {
        return originalTlsConnect.call(this, { ...options, ca: combinedCa }, ...rest);
      }
      return originalTlsConnect.call(this, options, ...rest);
    };

    const samplePayload = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-VIDEO-AUDIO-IMAGE");

    // 1. Local TLS Google Media stub (lh3.googleusercontent.com:443)
    mediaTlsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      mediaUpstreamHits++;
      lastMediaHeaders = { ...req.headers };

      if (req.url === "/range-media.mp4") {
        const total = samplePayload.length;
        const range = req.headers.range;
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Type", "video/mp4");
        res.setHeader("ETag", '"etag-media-001"');

        if (range) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(range);
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
          const slice = samplePayload.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Content-Length": String(slice.length),
          });
          if (req.method === "HEAD") return res.end();
          return res.end(slice);
        }

        res.writeHead(200, { "Content-Length": String(total) });
        if (req.method === "HEAD") return res.end();
        return res.end(samplePayload);
      }

      if (req.url === "/chunked-image.webp") {
        res.writeHead(200, {
          "Content-Type": "image/webp",
          ETag: '"etag-chunked-webp"',
        });
        res.write(Buffer.from("RIFF-FIRST-CHUNK|"));
        slowStreamRelease = () => {
          if (!res.destroyed && !res.writableEnded) {
            res.end(Buffer.from("SECOND-CHUNK-END"));
          }
        };
        return;
      }

      if (req.url === "/hang-video.mp4") {
        res.writeHead(200, { "Content-Type": "video/mp4" });
        res.write(Buffer.from("FIRST-VIDEO-FRAME"));
        res.on("close", () => {
          while (hangStreamClosePromiseResolvers.length > 0) {
            hangStreamClosePromiseResolvers.shift()();
          }
        });
        return;
      }

      if (req.url === "/redir-evil") {
        res.writeHead(302, { Location: "https://evil.example.com/steal" });
        return res.end();
      }

      if (req.url === "/redir-private-ssrf") {
        res.writeHead(302, { Location: "https://127.0.0.1/internal" });
        return res.end();
      }

      if (req.url === "/login-html-page") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end("<html><body>Sign in to Google</body></html>");
      }

      res.writeHead(404);
      res.end("not found");
    });

    // 2. Local TLS Google Resumable Upload stub (push.clients6.google.com:443)
    uploadTlsServer = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      if (req.method === "POST" && req.url === "/upload/evil-url") {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, {
            "x-goog-upload-status": "active",
            "x-goog-upload-url": "https://127.0.0.1/ssrf-upload",
          });
          res.end();
        });
        return;
      }

      if (req.method === "POST" && req.url === "/upload/") {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          uploadInitRequests.push({
            headers: { ...req.headers },
            body: Buffer.concat(chunks).toString("utf8"),
          });
          const sessionId = `sess-${uploadInitRequests.length}`;
          res.writeHead(200, {
            "x-goog-upload-status": "active",
            "x-goog-upload-chunk-granularity": "262144",
            "x-goog-upload-url": `https://push.clients6.google.com/upload/?upload_id=${sessionId}`,
          });
          res.end();
        });
        return;
      }

      if (req.method === "PUT" && req.url.startsWith("/upload/?upload_id=")) {
        const state = uploadPutState;
        const notifyClose = () => {
          while (state.closeResolvers.length > 0) {
            state.closeResolvers.shift()();
          }
        };
        req.on("aborted", notifyClose);
        res.on("close", notifyClose);

        req.on("data", (chunk) => {
          state.chunksReceived.push(Buffer.from(chunk));
          if (state.resolveFirstChunk) {
            const fn = state.resolveFirstChunk;
            state.resolveFirstChunk = null;
            fn(Buffer.from(chunk));
          }
          if (state.holdBackpressure) {
            req.pause();
            state.releaseBackpressure = () => {
              state.holdBackpressure = false;
              if (!req.destroyed) req.resume();
            };
          }
        });

        req.on("end", () => {
          const all = Buffer.concat(state.chunksReceived);
          const hash = crypto.createHash("sha256").update(all).digest("hex").slice(0, 12);
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`/contrib_service/ttl_1d/streamed-${all.length}-${hash}`);
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const mediaAddr = await listenServer(mediaTlsServer);
    const uploadAddr = await listenServer(uploadTlsServer);

    const routeMap = new Map([
      ["lh3.googleusercontent.com", mediaAddr.port],
      ["push.clients6.google.com", uploadAddr.port],
      ["evil.example.com", mediaAddr.port],
    ]);
    socksStub = createSocks5hStub(routeMap);
    const socksAddr = await listenServer(socksStub.server);
    socksProxyUrl = `socks5h://127.0.0.1:${socksAddr.port}`;
    dbMod.setConfig("default_proxy", socksProxyUrl);

    // 3. Express test app mounting M01 media & upload relays with zero-queue mock SlotRuntimeContext
    const app = express();
    const mockAuth = (req, res, next) => {
      const uid = req.headers["x-test-user"] || "user-a";
      const role = req.headers["x-test-role"] || "user";
      const slotId = req.headers["x-test-slot"] || "slot-1";
      req.user = { id: String(uid), role: String(role), slotId: String(slotId) };
      next();
    };

    const getSlotContext = async (slotId) => ({
      slotId,
      getProxyUrl: () => socksProxyUrl,
      getGoogleCookieHeader: async () => "__Secure-1PSID=test-cookie-value",
      enqueue() {
        throw new Error("M01 media/upload relays MUST NEVER enter slot.enqueue()");
      },
    });

    const mediaRelay = createMediaStreamRelay({
      getSlotContext,
      getSecretHex: () => testSecretHex,
      resolveLegacyImage: async (imgId) => legacyImageMap.get(imgId) || null,
      upstreamTimeoutMs: 10000,
    });
    mediaRelay.registerMediaRoutes(app, mockAuth);

    uploadRelayInstance = createUploadStreamRelay({
      getSlotContext,
      initTimeoutMs: 10000,
      idleTimeoutMs: 10000,
      finalizeTimeoutMs: 10000,
      tlsOptions: { ca: combinedCa },
    });
    uploadRelayInstance.registerUploadRoutes(app, mockAuth);

    appServer = http.createServer(app);
    const appAddr = await listenServer(appServer);
    appPort = appAddr.port;
  });

  after(async () => {
    if (prevNativeX11 === undefined) delete process.env.CHROME_NATIVE_X11;
    else process.env.CHROME_NATIVE_X11 = prevNativeX11;
    if (originalTlsConnect) {
      cjsTls.connect = originalTlsConnect;
    }
    uploadRelayInstance?.abortAll();
    socksStub?.destroyAll();
    await closeServer(appServer);
    await closeServer(socksStub?.server);
    await closeServer(mediaTlsServer);
    await closeServer(uploadTlsServer);
    try {
      dbMod.db.close();
    } catch {}
    fs.rmSync(tempRootDir, { recursive: true, force: true });
  });

  it("streams media incrementally over SOCKS5h ATYP 0x03 with Range/206/HEAD/?download=1 and legacy route", async () => {
    socksStub.connections.length = 0;

    // 1. Incremental chunked streaming (first chunk arrives BEFORE upstream sends second chunk)
    const chunkedSigned = signMediaToken({
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/chunked-image.webp",
      kind: "image",
      filename: "生成的图片.webp",
      mimeType: "image/webp",
      secretHex: testSecretHex,
    });

    const streamedResult = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: appPort,
          method: "GET",
          path: `${chunkedSigned.streamUrl}?download=1`,
          headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
        },
        async (res) => {
          try {
            const first = await readNextChunk(res);
            assert.equal(first.toString("utf8"), "RIFF-FIRST-CHUNK|");
            // Upstream has NOT released second chunk yet -> proves zero whole-body buffering!
            assert.equal(typeof slowStreamRelease, "function");
            slowStreamRelease();
            const rest = [];
            for await (const c of res) rest.push(c);
            resolve({
              status: res.statusCode,
              headers: res.headers,
              fullText: first.toString("utf8") + Buffer.concat(rest).toString("utf8"),
            });
          } catch (e) {
            reject(e);
          }
        }
      );
      req.on("error", reject);
      req.end();
    });

    assert.equal(streamedResult.status, 200);
    assert.equal(streamedResult.fullText, "RIFF-FIRST-CHUNK|SECOND-CHUNK-END");
    assert.equal(streamedResult.headers["content-type"], "image/webp");
    assert.equal(streamedResult.headers["etag"], '"etag-chunked-webp"');
    assert.equal(streamedResult.headers["cache-control"], "private, no-store");
    assert.equal(streamedResult.headers["x-content-type-options"], "nosniff");
    assert.equal(
      streamedResult.headers["content-disposition"],
      buildContentDisposition("生成的图片.webp", { attachment: true })
    );
    assert.equal(lastMediaHeaders.cookie, "__Secure-1PSID=test-cookie-value");

    // Verify SOCKS5h ATYP 0x03 remote DNS resolution was used
    assert.ok(
      socksStub.connections.some((c) => c.atyp === 0x03 && c.domain === "lh3.googleusercontent.com" && c.port === 443)
    );

    // 2. Range/206 passthrough
    const rangeSigned = signMediaToken({
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/range-media.mp4",
      kind: "video",
      filename: "clip.mp4",
      mimeType: "video/mp4",
      secretHex: testSecretHex,
    });

    const rangeResp = await httpRequestSimple(appPort, {
      method: "GET",
      reqPath: rangeSigned.streamUrl,
      headers: {
        "x-test-user": "user-a",
        "x-test-slot": "slot-1",
        Range: "bytes=4-15",
      },
    });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.body.toString("utf8"), "456789ABCDEF");
    assert.equal(rangeResp.headers["content-range"], "bytes 4-15/54");
    assert.equal(rangeResp.headers["accept-ranges"], "bytes");
    assert.equal(rangeResp.headers["content-length"], "12");
    assert.equal(rangeResp.headers["content-type"], "video/mp4");
    assert.equal(rangeResp.headers["etag"], '"etag-media-001"');
    assert.equal(rangeResp.headers["cache-control"], "private, no-store");
    assert.equal(rangeResp.headers["x-content-type-options"], "nosniff");

    // 3. HEAD metadata passthrough (empty body)
    const headResp = await httpRequestSimple(appPort, {
      method: "HEAD",
      reqPath: rangeSigned.streamUrl,
      headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
    });
    assert.equal(headResp.status, 200);
    assert.equal(headResp.body.length, 0);
    assert.equal(headResp.headers["content-length"], "54");
    assert.equal(headResp.headers["accept-ranges"], "bytes");
    assert.equal(headResp.headers["etag"], '"etag-media-001"');
    assert.equal(headResp.headers["cache-control"], "private, no-store");
    assert.equal(headResp.headers["x-content-type-options"], "nosniff");

    // 4. Legacy /api/gemini/images/:imgId/png streams original image directly (no RAM transcoding)
    legacyImageMap.set("img_abcdef1234", {
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/range-media.mp4",
      filename: "legacy-original.png",
      mimeType: "image/png",
    });
    const legacyResp = await httpRequestSimple(appPort, {
      method: "GET",
      reqPath: "/api/gemini/images/img_abcdef1234/png",
      headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
    });
    assert.equal(legacyResp.status, 200);
    assert.equal(legacyResp.body.length, 54);
    assert.equal(legacyResp.headers["cache-control"], "private, no-store");
    assert.equal(legacyResp.headers["x-content-type-options"], "nosniff");
  });

  it("enforces cross-user 403 isolation, 410 expired tokens, and SSRF redirect blocking", async () => {
    const aliceToken = signMediaToken({
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/range-media.mp4",
      kind: "image",
      secretHex: testSecretHex,
    });

    // Cross-user access -> 403 FORBIDDEN with ZERO upstream hits
    const hitsBefore = mediaUpstreamHits;
    const crossResp = await httpRequestSimple(appPort, {
      method: "GET",
      reqPath: aliceToken.streamUrl,
      headers: { "x-test-user": "user-b", "x-test-slot": "slot-1" },
    });
    assert.equal(crossResp.status, 403);
    assert.equal(JSON.parse(crossResp.body.toString("utf8")).code, "FORBIDDEN");
    assert.equal(mediaUpstreamHits, hitsBefore);

    // Cross-user access on legacy image route -> 403 FORBIDDEN with ZERO upstream hits
    const legacyCross = await httpRequestSimple(appPort, {
      method: "GET",
      reqPath: "/api/gemini/images/img_abcdef1234/png",
      headers: { "x-test-user": "user-b", "x-test-slot": "slot-1" },
    });
    assert.equal(legacyCross.status, 403);
    assert.equal(JSON.parse(legacyCross.body.toString("utf8")).code, "FORBIDDEN");
    assert.equal(mediaUpstreamHits, hitsBefore);

    // Expired token -> 410 MEDIA_TOKEN_EXPIRED
    const expiredToken = signMediaToken({
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/range-media.mp4",
      nowMs: Date.now() - MEDIA_TOKEN_TTL_MS - 5000,
      secretHex: testSecretHex,
    });
    const expiredResp = await httpRequestSimple(appPort, {
      method: "GET",
      reqPath: expiredToken.streamUrl,
      headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
    });
    assert.equal(expiredResp.status, 410);
    assert.equal(JSON.parse(expiredResp.body.toString("utf8")).code, "MEDIA_TOKEN_EXPIRED");
    assert.equal(mediaUpstreamHits, hitsBefore);

    // Redirect to non-Google host -> blocked with 403 FORBIDDEN
    const redirEvil = signMediaToken({
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/redir-evil",
      secretHex: testSecretHex,
    });
    const evilResp = await httpRequestSimple(appPort, {
      method: "GET",
      reqPath: redirEvil.streamUrl,
      headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
    });
    assert.equal(evilResp.status, 403);
    assert.equal(JSON.parse(evilResp.body.toString("utf8")).code, "FORBIDDEN");

    // Redirect to private loopback IP (SSRF) -> blocked with 403 FORBIDDEN
    const redirSsrf = signMediaToken({
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/redir-private-ssrf",
      secretHex: testSecretHex,
    });
    const ssrfResp = await httpRequestSimple(appPort, {
      method: "GET",
      reqPath: redirSsrf.streamUrl,
      headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
    });
    assert.equal(ssrfResp.status, 403);
    assert.equal(JSON.parse(ssrfResp.body.toString("utf8")).code, "FORBIDDEN");
  });

  it("immediately aborts upstream media stream when client disconnects mid-transfer", async () => {
    const hangToken = signMediaToken({
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/hang-video.mp4",
      kind: "video",
      secretHex: testSecretHex,
    });

    const upstreamClosed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Upstream did not close after client disconnect")), 3000);
      hangStreamClosePromiseResolvers.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: appPort,
          method: "GET",
          path: hangToken.streamUrl,
          headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
        },
        async (res) => {
          try {
            const first = await readNextChunk(res);
            assert.equal(first.toString("utf8"), "FIRST-VIDEO-FRAME");
            req.destroy();
            resolve();
          } catch (e) {
            reject(e);
          }
        }
      );
      req.on("error", () => {});
      req.end();
    });

    assert.equal(await upstreamClosed, true);
  });

  it("streams upload via SOCKS5h PUT with backpressure, enforces cross-user cancel 403, and aborts on DELETE or disconnect", async () => {
    // 1. Validate upload meta parser
    const parsedMeta = parseUploadRequestMeta({
      headers: {
        "x-upload-id": "upl_meta_test_01",
        "x-file-name": encodeURIComponent("测试报告.pdf"),
        "x-file-mime": "application/pdf",
        "x-file-size": "1024",
      },
    });
    assert.deepEqual(parsedMeta, {
      uploadId: "upl_meta_test_01",
      filename: "测试报告.pdf",
      mimeType: "application/pdf",
      size: 1024,
    });

    // 2. Streaming PUT with backpressure + cross-user DELETE 403 rejection + successful completion
    resetUploadPutState();
    uploadInitRequests.length = 0;
    socksStub.connections.length = 0;
    uploadPutState.holdBackpressure = true;

    const part1 = Buffer.alloc(64 * 1024, 0x41); // 64 KiB 'A'
    const part2 = Buffer.alloc(64 * 1024, 0x42); // 64 KiB 'B'
    const totalSize = part1.length + part2.length;
    const uploadId = "upl_stream_ok_01";

    const uploadDonePromise = new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: appPort,
          method: "POST",
          path: "/api/gemini/upload/stream",
          headers: {
            "x-test-user": "user-a",
            "x-test-slot": "slot-1",
            "x-upload-id": uploadId,
            "x-file-name": encodeURIComponent("演示文档.bin"),
            "x-file-mime": "application/octet-stream",
            "x-file-size": String(totalSize),
            "content-length": String(totalSize),
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            resolve({
              status: res.statusCode,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            });
          });
        }
      );
      req.on("error", reject);
      req.write(part1);

      // Wait until upstream actually receives part1 BEFORE client finishes sending part2 -> proves zero whole-file buffering!
      uploadPutState.firstChunkSeenPromise
        .then(async () => {
          assert.equal(uploadRelayInstance.hasActiveUpload(uploadId), true);

          // Cross-user cancel MUST fail with 403 FORBIDDEN and NOT interrupt user-a's upload
          const forbiddenCancel = await httpRequestSimple(appPort, {
            method: "DELETE",
            reqPath: `/api/gemini/upload/${uploadId}`,
            headers: { "x-test-user": "user-b", "x-test-slot": "slot-1" },
          });
          assert.equal(forbiddenCancel.status, 403);
          assert.equal(JSON.parse(forbiddenCancel.body.toString("utf8")).code, "FORBIDDEN");
          assert.equal(uploadRelayInstance.hasActiveUpload(uploadId), true);

          // Release upstream backpressure and send final part
          uploadPutState.releaseBackpressure?.();
          req.end(part2);
        })
        .catch(reject);
    });

    const uploadResp = await uploadDonePromise;
    const expectedHash = crypto.createHash("sha256").update(Buffer.concat([part1, part2])).digest("hex").slice(0, 12);
    assert.equal(uploadResp.status, 200);
    assert.deepEqual(uploadResp.body, {
      ok: true,
      stage: "google",
      uploadId,
      uploadPath: `/contrib_service/ttl_1d/streamed-${totalSize}-${expectedHash}`,
      name: "演示文档.bin",
      mimeType: "application/octet-stream",
      size: totalSize,
    });
    assert.equal(uploadRelayInstance.getActiveUploadCount(), 0);
    assert.equal(uploadInitRequests.length, 1);
    assert.equal(uploadInitRequests[0].headers["x-goog-upload-command"], "start");
    assert.equal(uploadInitRequests[0].headers.cookie, "__Secure-1PSID=test-cookie-value");
    assert.ok(
      socksStub.connections.some((c) => c.atyp === 0x03 && c.domain === "push.clients6.google.com" && c.port === 443)
    );

    // 3. Mid-stream cancellation via DELETE /api/gemini/upload/:uploadId immediately aborts upstream PUT
    resetUploadPutState();
    const cancelId = "upl_cancel_delete_02";
    const upstreamAbortedByDelete = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Upstream PUT did not close on DELETE cancel")), 3000);
      uploadPutState.closeResolvers.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    const reqDeleteTest = http.request({
      host: "127.0.0.1",
      port: appPort,
      method: "POST",
      path: "/api/gemini/upload/stream",
      headers: {
        "x-test-user": "user-a",
        "x-test-slot": "slot-1",
        "x-upload-id": cancelId,
        "x-file-name": encodeURIComponent("big-video.mp4"),
        "x-file-mime": "video/mp4",
        "x-file-size": String(10 * 1024 * 1024),
        "content-length": String(10 * 1024 * 1024),
      },
    });
    reqDeleteTest.on("error", () => {});
    const postCancelRespPromise = new Promise((resolve) => {
      reqDeleteTest.on("response", (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      });
      reqDeleteTest.on("close", () => resolve({ status: 499, text: "" }));
    });
    reqDeleteTest.write(Buffer.alloc(16 * 1024, 0x55));

    await uploadPutState.firstChunkSeenPromise;
    assert.equal(uploadRelayInstance.hasActiveUpload(cancelId), true);

    const delResp = await httpRequestSimple(appPort, {
      method: "DELETE",
      reqPath: `/api/gemini/upload/${cancelId}`,
      headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
    });
    assert.equal(delResp.status, 200);
    assert.deepEqual(JSON.parse(delResp.body.toString("utf8")), {
      ok: true,
      uploadId: cancelId,
      cancelled: true,
    });
    assert.equal(await upstreamAbortedByDelete, true);
    reqDeleteTest.destroy();
    await postCancelRespPromise;
    assert.equal(uploadRelayInstance.getActiveUploadCount(), 0);

    // Repeating DELETE on already-cleaned uploadId returns 404 NOT_FOUND
    const delAgain = await httpRequestSimple(appPort, {
      method: "DELETE",
      reqPath: `/api/gemini/upload/${cancelId}`,
      headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
    });
    assert.equal(delAgain.status, 404);
    assert.equal(JSON.parse(delAgain.body.toString("utf8")).code, "NOT_FOUND");

    // 4. Client socket disconnect mid-upload immediately aborts upstream PUT and cleans registry
    resetUploadPutState();
    const dropId = "upl_client_drop_03";
    const upstreamAbortedByDrop = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Upstream PUT did not close on client drop")), 3000);
      uploadPutState.closeResolvers.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    const reqDrop = http.request({
      host: "127.0.0.1",
      port: appPort,
      method: "POST",
      path: "/api/gemini/upload/stream",
      headers: {
        "x-test-user": "user-a",
        "x-test-slot": "slot-1",
        "x-upload-id": dropId,
        "x-file-name": encodeURIComponent("drop.bin"),
        "x-file-mime": "application/octet-stream",
        "x-file-size": String(5 * 1024 * 1024),
        "content-length": String(5 * 1024 * 1024),
      },
    });
    reqDrop.on("error", () => {});
    reqDrop.write(Buffer.alloc(16 * 1024, 0x66));

    await uploadPutState.firstChunkSeenPromise;
    reqDrop.destroy();

    assert.equal(await upstreamAbortedByDrop, true);
    // Allow microtask/event cleanup in finally block
    for (let i = 0; i < 20 && uploadRelayInstance.getActiveUploadCount() > 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(uploadRelayInstance.getActiveUploadCount(), 0);
  });

  it("initializes Google resumable upload directly via local SOCKS5h proxy and validates returned URL", async () => {
    const combinedCa = [...cjsTls.rootCertificates, certs.caPem];
    const res = await initGoogleResumableUpload({
      filename: "direct-init.png",
      size: 2048,
      mimeType: "image/png",
      cookieHeader: "__Secure-1PSID=abc",
      proxyUrl: socksProxyUrl,
      tlsOptions: { ca: combinedCa },
    });
    assert.ok(res.uploadUrl.startsWith("https://push.clients6.google.com/upload/?upload_id="));
    assert.equal(res.status, "active");
    assert.equal(res.chunkGranularity, 262144);
    assert.equal(res.proxyUrl, socksProxyUrl);

    // Reject upstream-returned non-Google/SSRF x-goog-upload-url
    await assert.rejects(
      () =>
        initGoogleResumableUpload({
          filename: "evil-redirect.png",
          size: 100,
          mimeType: "image/png",
          proxyUrl: socksProxyUrl,
          endpointUrl: "https://push.clients6.google.com/upload/evil-url",
          tlsOptions: { ca: combinedCa },
        }),
      (err) => err.status === 403 && err.code === "FORBIDDEN"
    );
  });

  it("handles concurrent non-blocking media streams, auth-expired HTML detection, duplicate uploadId 409, and 0-byte upload", async () => {
    // 1. Concurrent media streaming: stream B finishes while stream A is held open mid-transfer
    const slowToken = signMediaToken({
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/chunked-image.webp",
      kind: "image",
      secretHex: testSecretHex,
    });
    const fastToken = signMediaToken({
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/range-media.mp4",
      kind: "video",
      secretHex: testSecretHex,
    });

    slowStreamRelease = null;
    const streamADone = new Promise((resolve, reject) => {
      const reqA = http.request(
        {
          host: "127.0.0.1",
          port: appPort,
          method: "GET",
          path: slowToken.streamUrl,
          headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
        },
        async (resA) => {
          try {
            const firstA = await readNextChunk(resA);
            assert.equal(firstA.toString("utf8"), "RIFF-FIRST-CHUNK|");

            // While stream A is STILL open mid-body, stream B must complete concurrently without waiting!
            const respB = await httpRequestSimple(appPort, {
              method: "GET",
              reqPath: fastToken.streamUrl,
              headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
            });
            assert.equal(respB.status, 200);
            assert.equal(respB.body.length, 54);

            // Now let stream A finish
            slowStreamRelease?.();
            const restA = [];
            for await (const c of resA) restA.push(c);
            resolve(firstA.toString("utf8") + Buffer.concat(restA).toString("utf8"));
          } catch (e) {
            reject(e);
          }
        }
      );
      reqA.on("error", reject);
      reqA.end();
    });
    assert.equal(await streamADone, "RIFF-FIRST-CHUNK|SECOND-CHUNK-END");

    // 2. Upstream 200 text/html (login interstitial) -> 401 SLOT_AUTH_EXPIRED
    const htmlToken = signMediaToken({
      userId: "user-a",
      slotId: "slot-1",
      url: "https://lh3.googleusercontent.com/login-html-page",
      kind: "image",
      secretHex: testSecretHex,
    });
    const htmlResp = await httpRequestSimple(appPort, {
      method: "GET",
      reqPath: htmlToken.streamUrl,
      headers: { "x-test-user": "user-a", "x-test-slot": "slot-1" },
    });
    assert.equal(htmlResp.status, 401);
    assert.equal(JSON.parse(htmlResp.body.toString("utf8")).code, "SLOT_AUTH_EXPIRED");

    // 3. Duplicate active uploadId -> 409 UPSTREAM_BUSY without disturbing active entry
    resetUploadPutState();
    const dupId = "upl_dup_conflict_04";
    const activeReq = http.request({
      host: "127.0.0.1",
      port: appPort,
      method: "POST",
      path: "/api/gemini/upload/stream",
      headers: {
        "x-test-user": "user-a",
        "x-test-slot": "slot-1",
        "x-upload-id": dupId,
        "x-file-name": encodeURIComponent("dup.bin"),
        "x-file-mime": "application/octet-stream",
        "x-file-size": "32768",
        "content-length": "32768",
      },
    });
    const activeDone = new Promise((resolve, reject) => {
      activeReq.on("error", reject);
      activeReq.on("response", (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      });
    });
    activeReq.write(Buffer.alloc(16384, 0x31));
    await uploadPutState.firstChunkSeenPromise;

    const dupResp = await httpRequestSimple(appPort, {
      method: "POST",
      reqPath: "/api/gemini/upload/stream",
      headers: {
        "x-test-user": "user-a",
        "x-test-slot": "slot-1",
        "x-upload-id": dupId,
        "x-file-name": encodeURIComponent("dup.bin"),
        "x-file-mime": "application/octet-stream",
        "x-file-size": "4",
        "content-length": "4",
      },
      body: Buffer.from("test"),
    });
    assert.equal(dupResp.status, 409);
    assert.equal(JSON.parse(dupResp.body.toString("utf8")).code, "UPSTREAM_BUSY");
    assert.equal(uploadRelayInstance.hasActiveUpload(dupId), true);

    activeReq.end(Buffer.alloc(16384, 0x32));
    const finishedActive = await activeDone;
    assert.equal(finishedActive.status, 200);
    assert.equal(finishedActive.body.ok, true);
    assert.equal(uploadRelayInstance.getActiveUploadCount(), 0);

    // 4. Zero-byte upload succeeds cleanly
    resetUploadPutState();
    const zeroResp = await httpRequestSimple(appPort, {
      method: "POST",
      reqPath: "/api/gemini/upload/stream",
      headers: {
        "x-test-user": "user-a",
        "x-test-slot": "slot-1",
        "x-upload-id": "upl_zero_byte_05",
        "x-file-name": encodeURIComponent("empty.txt"),
        "x-file-mime": "text/plain",
        "x-file-size": "0",
        "content-length": "0",
      },
      body: Buffer.alloc(0),
    });
    assert.equal(zeroResp.status, 200);
    const zeroJson = JSON.parse(zeroResp.body.toString("utf8"));
    assert.equal(zeroJson.ok, true);
    assert.equal(zeroJson.size, 0);
    assert.equal(zeroJson.name, "empty.txt");
    assert.equal(uploadRelayInstance.getActiveUploadCount(), 0);
  });
});
