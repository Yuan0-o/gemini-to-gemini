import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { execFile } from "node:child_process";
import { SocksProxyAgent } from "socks-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";

const DEFAULT_PROXY_URL = "direct";
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function stripHostBrackets(hostname) {
  return String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
}

function isLoopbackHost(hostname) {
  const h = stripHostBrackets(hostname);
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function isPrivateIpv4(ip) {
  if (!net.isIPv4(ip)) return false;
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(rawIp) {
  const ip = rawIp.split("%")[0].toLowerCase();
  if (!net.isIPv6(ip)) return null;

  let normalized = ip;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4 = normalized.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    const octets = v4.split(".").map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;

  const full = [...left, ...new Array(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return null;
  const groups = full.map((g) => Number.parseInt(g, 16));
  if (groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

function isPrivateOrLoopbackIp(hostname) {
  const h = stripHostBrackets(hostname).replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (net.isIPv4(h)) return isPrivateIpv4(h);
  if (net.isIPv6(h)) {
    const g = parseIpv6Groups(h);
    if (!g) return true;
    const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // :: (unspecified) and ::1 (loopback)
    if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped ::ffff:0:0/96
    if (allZeroPrefix && g[5] === 0xffff) return true;
    // fc00::/7 (unique local)
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (multicast)
    if ((g[0] & 0xff00) === 0xff00) return true;
  }
  return false;
}

function normalizeRequestHeaders(headers = {}) {
  const out = {};
  if (headers && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue;
      const lower = String(key).toLowerCase().trim();
      if (!lower || lower === "host") continue;
      out[lower] = value;
    }
  }
  if (!out["user-agent"]) {
    out["user-agent"] = DEFAULT_USER_AGENT;
  }
  return out;
}

function createAbortError(reason) {
  if (reason instanceof Error && (reason.name === "AbortError" || reason.code === "ABORT_ERR")) {
    return reason;
  }
  const message =
    typeof reason === "string" && reason
      ? reason
      : reason?.message || "The operation was aborted";
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function findProfilePids(profileDir) {
  return new Promise((resolve) => {
    const pids = new Set();
    try {
      const target = fs.readlinkSync(path.join(profileDir, "SingletonLock"));
      const m = target.match(/-(\d+)$/);
      if (m) {
        const p = Number(m[1]);
        if (isPidAlive(p)) pids.add(p);
      }
    } catch {}

    execFile("pgrep", ["-f", "--", `--user-data-dir=${profileDir}`], { timeout: 2000 }, (err, stdout) => {
      if (!err && stdout) {
        for (const tok of stdout.trim().split(/\s+/)) {
          const p = Number(tok);
          if (isPidAlive(p)) pids.add(p);
        }
      }
      resolve(Array.from(pids));
    });
  });
}

/**
 * Reclaims any orphaned Chromium processes and stale SingletonLock/Socket/Cookie files
 * left behind on a slot's persistent profileDir, preventing permanent launchPersistentContext deadlocks.
 */
export async function reclaimProfileLock(profileDir) {
  if (!profileDir || !fs.existsSync(profileDir)) return { killed: [] };
  const pids = await findProfilePids(profileDir);
  if (pids.length > 0) {
    console.warn(`[SlotLock] Reclaiming ${pids.length} stale browser process(es) [${pids.join(",")}] for ${profileDir}`);
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && pids.some(isPidAlive)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const stubborn = pids.filter(isPidAlive);
    if (stubborn.length > 0) {
      for (const pid of stubborn) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      const killDeadline = Date.now() + 1000;
      while (Date.now() < killDeadline && stubborn.some(isPidAlive)) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }

  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    const lockPath = path.join(profileDir, name);
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {}
  }
  return { killed: pids };
}

/**
 * Converts huge Playwright Chromium CLI dump errors into clean, concise diagnostic messages for the UI.
 */
export function sanitizeBrowserError(err, fallback = "The browser failed to start. Please try again.") {
  const raw = String(err?.message || err || "").trim();
  if (!raw) return fallback;
  const firstLine = raw.split(/\r?\n/)[0].replace(/\s*Browser logs:.*$/i, "").trim();
  if (/Target page, context or browser has been closed/i.test(raw)) {
    if (/SingletonLock|profile.*in use|ProcessSingleton/i.test(raw)) {
      return "The browser profile was locked by an old process. The lock has been cleaned up automatically; please tap retry.";
    }
    return "The remote browser exited unexpectedly while starting. Leftover processes and lock files have been cleaned up automatically; please tap \"Restart\" to try again.";
  }
  if (/Missing X server|cannot open display|DISPLAY/i.test(raw)) {
    return "The virtual display service was not ready, so it fell back to headless mode automatically. Please tap retry.";
  }
  if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|SOCKS/i.test(raw)) {
    return "Could not connect to the local proxy server. Make sure the proxy service is running, then try again.";
  }
  if (firstLine.length > 180) return `${firstLine.slice(0, 177)}...`;
  return firstLine || fallback;
}

export const DIRECT_PROXY_VALUE = "direct";

export function isDirectProxy(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return !s || s === "direct" || s === "none" || s === "direct://";
}

export function normalizeProxyUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s || isDirectProxy(s)) return DIRECT_PROXY_VALUE;
  if (/^socks5:\/\//i.test(s)) return s.replace(/^socks5:\/\//i, "socks5h://");
  if (/^(socks5h|http|https):\/\//i.test(s)) return s;
  return `socks5h://${s}`;
}

/**
 * Masks any embedded password in a proxy URL so credentials never leak into health/overview/UI/logs.
 */
export function maskProxyUrl(raw) {
  const norm = normalizeProxyUrl(raw);
  if (isDirectProxy(norm)) return DIRECT_PROXY_VALUE;
  try {
    const parsed = new URL(norm);
    if (!parsed.password) return norm;
    const userPart = parsed.username ? `${parsed.username}:****@` : "";
    return `${parsed.protocol}//${userPart}${parsed.host}`;
  } catch {
    return norm;
  }
}

/**
 * Parses a proxy URL into structured fields for the Admin Console UI (never returns plaintext password).
 */
export function parseProxyFields(raw) {
  const norm = normalizeProxyUrl(raw);
  if (isDirectProxy(norm)) {
    return {
      mode: "direct",
      host: "",
      port: "",
      username: "",
      hasPassword: false,
    };
  }
  try {
    const parsed = new URL(norm);
    const proto = parsed.protocol.replace(/:$/, "").toLowerCase();
    const mode = proto === "http" || proto === "https" || proto === "socks5h" ? proto : "http";
    let username = "";
    try {
      username = decodeURIComponent(parsed.username || "");
    } catch {
      username = parsed.username || "";
    }
    const defaultPort = mode === "http" ? "80" : mode === "https" ? "443" : "10808";
    return {
      mode,
      host: stripHostBrackets(parsed.hostname || ""),
      port: parsed.port || defaultPort,
      username,
      hasPassword: Boolean(parsed.password),
    };
  } catch {
    return {
      mode: "http",
      host: "",
      port: "",
      username: "",
      hasPassword: false,
    };
  }
}

/**
 * Builds a normalized proxy URL from structured Admin Console fields (IP/host + port + optional username & password).
 */
export function buildProxyUrlFromFields({
  mode = "http",
  host = "",
  port = "",
  username = "",
  password = "",
  existingProxyUrl = "",
  keepExistingPassword = false,
  clearPassword = false,
} = {}) {
  const cleanMode = String(mode || "http").trim().toLowerCase();
  if (isDirectProxy(cleanMode)) {
    return DIRECT_PROXY_VALUE;
  }
  if (!["http", "https", "socks5h", "socks5"].includes(cleanMode)) {
    throw new Error("Only http, https, socks5h, or direct modes are supported");
  }
  const proto = cleanMode === "socks5" ? "socks5h" : cleanMode;
  const cleanHost = String(host ?? "").trim().replace(/^\[|\]$/g, "");
  if (!cleanHost || /[\r\n\s/\\@#?\x00-\x1f\x7f]/.test(cleanHost)) {
    throw new Error("Invalid proxy IP / host address");
  }
  const portStr = String(port ?? "").trim();
  const portNum = Number(portStr);
  if (!portStr || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error("Proxy port must be an integer between 1 and 65535");
  }

  const cleanUser = String(username ?? "").trim();
  let effectivePass = String(password ?? "");
  if (clearPassword) {
    effectivePass = "";
  } else if (!effectivePass && keepExistingPassword && existingProxyUrl && !isDirectProxy(existingProxyUrl)) {
    try {
      const prev = new URL(normalizeProxyUrl(existingProxyUrl));
      const prevUser = decodeURIComponent(prev.username || "");
      if (prev.password && (!cleanUser || cleanUser === prevUser)) {
        effectivePass = decodeURIComponent(prev.password);
      }
    } catch {}
  }

  const hostPart = cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost;
  let authPart = "";
  if (cleanUser) {
    authPart = effectivePass
      ? `${encodeURIComponent(cleanUser)}:${encodeURIComponent(effectivePass)}@`
      : `${encodeURIComponent(cleanUser)}@`;
  } else if (effectivePass) {
    throw new Error("A proxy username is required when a proxy password is provided");
  }

  return `${proto}://${authPart}${hostPart}:${portNum}`;
}

export function createProxyAgent(proxyUrl) {
  const norm = normalizeProxyUrl(proxyUrl);
  if (isDirectProxy(norm)) {
    return undefined;
  }
  if (/^socks/i.test(norm)) {
    // Force remote DNS resolution via socks5h://
    const socks5h = norm.replace(/^socks5:\/\//i, "socks5h://");
    return new SocksProxyAgent(socks5h);
  }
  return new HttpsProxyAgent(norm);
}

/**
 * Converts a configured proxy URL into Playwright Chromium launch proxy + strict remote DNS flags.
 * Supports:
 * - "direct" (no proxy, direct TLS connection)
 * - "http://[user:pass@]host:port" / "https://[user:pass@]host:port" (extracts Playwright credentials safely)
 * - "socks5h://[user:pass@]host:port" (forces 100% remote DNS resolution via MAP * ~NOTFOUND)
 */
export function toChromiumProxyConfig(proxyUrl) {
  const norm = normalizeProxyUrl(proxyUrl);
  if (isDirectProxy(norm)) {
    return {
      proxy: undefined,
      resolverRule: "",
      direct: true,
    };
  }
  // Chromium accepts socks5://host:port (with --host-resolver-rules forcing remote DNS!) or http(s)://host:port
  const serverRaw = norm.replace(/^socks5h:\/\//i, "socks5://");
  const parsed = new URL(serverRaw);
  const proxyHost = stripHostBrackets(parsed.hostname || "127.0.0.1");
  const server = `${parsed.protocol}//${parsed.host}`;
  let username = "";
  let password = "";
  try {
    username = decodeURIComponent(parsed.username || "");
  } catch {
    username = parsed.username || "";
  }
  try {
    password = decodeURIComponent(parsed.password || "");
  } catch {
    password = parsed.password || "";
  }
  const proxy = {
    server,
    ...(username ? { username, ...(password ? { password } : {}) } : {}),
  };
  const excludes = Array.from(new Set(["127.0.0.1", "localhost", "::1", proxyHost])).join(", EXCLUDE ");
  return {
    proxy,
    resolverRule: `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${excludes}`,
    direct: false,
  };
}

/**
 * Performs an HTTPS request strictly through the local proxy with remote DNS (socks5h).
 */
export function proxyRequest(targetUrl, { method = "GET", headers = {}, body = null, timeoutMs = 20000 } = {}, proxyUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const isHttps = u.protocol === "https:";
    const hostname = stripHostBrackets(u.hostname);
    const agent = isLoopbackHost(hostname) ? undefined : createProxyAgent(proxyUrl);
    const mod = isHttps ? https : http;

    const req = mod.request(
      {
        protocol: u.protocol,
        hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          ...headers,
        },
        agent,
        timeout: timeoutMs,
        maxHeaderSize: 131072,
      },
      (res) => {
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
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Proxy request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);

    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function openSingleStreamHop(urlObj, method, headers, timeoutMs, signal, proxyUrl) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError(signal.reason));
      return;
    }

    const isHttps = urlObj.protocol === "https:";
    const hostname = stripHostBrackets(urlObj.hostname);
    const agent = isLoopbackHost(hostname) ? undefined : createProxyAgent(proxyUrl);
    const mod = isHttps ? https : http;

    let settled = false;
    let headerTimer = null;
    let req = null;

    const cleanupBeforeResolve = () => {
      if (headerTimer) {
        clearTimeout(headerTimer);
        headerTimer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbortBeforeHeaders);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupBeforeResolve();
      if (req) {
        req.removeListener("error", onReqError);
        req.on("error", () => {});
        if (!req.destroyed) {
          try {
            req.destroy();
          } catch {}
        }
      }
      reject(err);
    };

    const onAbortBeforeHeaders = () => {
      fail(createAbortError(signal?.reason));
    };

    const onReqError = (err) => {
      fail(err);
    };

    if (signal) {
      signal.addEventListener("abort", onAbortBeforeHeaders, { once: true });
    }

    req = mod.request(
      {
        protocol: urlObj.protocol,
        hostname,
        port: urlObj.port || (isHttps ? 443 : 80),
        path: urlObj.pathname + urlObj.search,
        method,
        headers: { ...headers },
        agent,
        maxHeaderSize: 131072,
      },
      (res) => {
        if (settled) {
          res.on("error", () => {});
          res.destroy();
          return;
        }
        if (signal?.aborted) {
          res.on("error", () => {});
          res.destroy();
          fail(createAbortError(signal.reason));
          return;
        }
        settled = true;
        cleanupBeforeResolve();
        req.removeListener("error", onReqError);
        req.on("error", () => {});
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          req,
          res,
        });
      }
    );

    req.on("error", onReqError);

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      headerTimer = setTimeout(() => {
        const err = new Error(`Proxy stream request timed out after ${timeoutMs}ms`);
        err.code = "ETIMEDOUT";
        fail(err);
      }, timeoutMs);
    }

    req.end();
  });
}

/**
 * Opens a zero-disk, zero-buffering streaming HTTP/HTTPS request strictly through the configured
 * local proxy (enforcing socks5h:// remote DNS for all non-loopback hosts).
 * Supports safe redirect following, per-hop SSRF validation, cross-site credential stripping,
 * Range/HEAD passthrough, and immediate AbortSignal teardown.
 */
export async function proxyStreamRequest(
  targetUrl,
  {
    method = "GET",
    headers = {},
    timeoutMs = 30000,
    maxRedirects = 5,
    isAllowedRedirectHost = null,
    isSameSiteHost = null,
    signal = null,
  } = {},
  proxyUrl
) {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  let currentUrl;
  try {
    currentUrl = new URL(String(targetUrl ?? ""));
  } catch {
    const err = new Error(`Invalid target URL: ${targetUrl}`);
    err.code = "ERR_INVALID_URL";
    throw err;
  }

  if (currentUrl.protocol !== "https:" && currentUrl.protocol !== "http:") {
    const err = new Error(`Unsupported target protocol: ${currentUrl.protocol}`);
    err.code = "ERR_UNSUPPORTED_PROTOCOL";
    throw err;
  }

  const redirectLimit = Number.isInteger(maxRedirects) && maxRedirects >= 0 ? maxRedirects : 5;
  let currentMethod = String(method || "GET").toUpperCase();
  const currentHeaders = normalizeRequestHeaders(headers);

  for (let hop = 0; ; hop++) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    const { status, headers: resHeaders, req: upReq, res: upRes } = await openSingleStreamHop(
      currentUrl,
      currentMethod,
      currentHeaders,
      timeoutMs,
      signal,
      proxyUrl
    );

    const rawLocation = Array.isArray(resHeaders.location) ? resHeaders.location[0] : resHeaders.location;

    if (REDIRECT_STATUSES.has(status) && rawLocation) {
      upRes.on("error", () => {});
      upRes.destroy();

      if (hop >= redirectLimit) {
        const err = new Error(`Too many upstream redirects (limit ${redirectLimit})`);
        err.code = "ERR_TOO_MANY_REDIRECTS";
        err.status = 502;
        throw err;
      }

      let nextUrl;
      try {
        nextUrl = new URL(String(rawLocation), currentUrl);
      } catch {
        const err = new Error(`Invalid redirect location: ${rawLocation}`);
        err.code = "ERR_REDIRECT_BLOCKED";
        err.status = 403;
        throw err;
      }

      if (nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") {
        const err = new Error(`Blocked redirect to disallowed protocol: ${nextUrl.protocol}`);
        err.code = "ERR_REDIRECT_BLOCKED";
        err.status = 403;
        throw err;
      }

      if (currentUrl.protocol === "https:" && nextUrl.protocol !== "https:") {
        const err = new Error(`Blocked insecure redirect downgrade to ${nextUrl.protocol}`);
        err.code = "ERR_REDIRECT_BLOCKED";
        err.status = 403;
        throw err;
      }

      const curHost = stripHostBrackets(currentUrl.hostname);
      const nextHost = stripHostBrackets(nextUrl.hostname);
      const curLoopback = isLoopbackHost(curHost);
      const nextLoopback = isLoopbackHost(nextHost);

      if (nextUrl.protocol !== "https:" && !(curLoopback && nextLoopback)) {
        const err = new Error(`Blocked non-HTTPS redirect to non-loopback host: ${nextHost}`);
        err.code = "ERR_REDIRECT_BLOCKED";
        err.status = 403;
        throw err;
      }

      if ((!curLoopback && isPrivateOrLoopbackIp(nextHost)) || (!nextLoopback && isPrivateOrLoopbackIp(nextHost))) {
        const err = new Error(`Blocked SSRF redirect to private or loopback host: ${nextHost}`);
        err.code = "ERR_REDIRECT_BLOCKED";
        err.status = 403;
        throw err;
      }

      if (typeof isAllowedRedirectHost === "function") {
        const allowed = Boolean(await isAllowedRedirectHost(nextHost, nextUrl, currentUrl));
        if (!allowed) {
          const err = new Error(`Blocked redirect to disallowed host: ${nextHost}`);
          err.code = "ERR_REDIRECT_BLOCKED";
          err.status = 403;
          throw err;
        }
      }

      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }

      const sameSite =
        typeof isSameSiteHost === "function"
          ? Boolean(await isSameSiteHost(curHost, nextHost, currentUrl, nextUrl))
          : curHost === nextHost;
      if (!sameSite) {
        delete currentHeaders.cookie;
        delete currentHeaders.authorization;
      }

      if (status === 303 && currentMethod !== "GET" && currentMethod !== "HEAD") {
        currentMethod = "GET";
      }

      currentUrl = nextUrl;
      continue;
    }

    let aborted = false;

    const detachSignal = () => {
      if (signal) {
        signal.removeEventListener("abort", onPostHeaderAbort);
      }
    };

    const abort = () => {
      if (aborted) return;
      aborted = true;
      detachSignal();
      upReq.on("error", () => {});
      upRes.on("error", () => {});
      try {
        if (!upRes.destroyed) upRes.destroy();
      } catch {}
      try {
        if (!upReq.destroyed) upReq.destroy();
      } catch {}
    };

    const onPostHeaderAbort = () => {
      abort();
    };

    if (signal) {
      if (signal.aborted) {
        abort();
        throw createAbortError(signal.reason);
      }
      signal.addEventListener("abort", onPostHeaderAbort, { once: true });
    }

    upRes.once("end", detachSignal);
    upRes.once("close", detachSignal);

    return {
      status,
      headers: resHeaders,
      stream: upRes,
      finalUrl: currentUrl.toString(),
      abort,
    };
  }
}

function checkTcpOpen(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on("connect", () => finish(true));
    sock.on("error", () => finish(false));
  });
}

export async function testProxyUpstream(proxyUrl, targetUrl = "https://www.google.com/generate_204") {
  const norm = normalizeProxyUrl(proxyUrl);
  if (isDirectProxy(norm)) {
    const t0 = Date.now();
    try {
      const resp = await proxyRequest(targetUrl, { method: "GET", timeoutMs: 12000 }, norm);
      const latencyMs = Date.now() - t0;
      const ok = resp.status >= 200 && resp.status < 400;
      return { ok, tcpOpen: true, direct: true, latencyMs, httpStatus: resp.status, error: ok ? null : `HTTP ${resp.status}` };
    } catch (err) {
      return { ok: false, tcpOpen: false, direct: true, latencyMs: Date.now() - t0, httpStatus: 0, error: err.message };
    }
  }
  const parsed = new URL(norm);
  const host = stripHostBrackets(parsed.hostname || "127.0.0.1");
  const defaultPort = parsed.protocol === "https:" ? 443 : parsed.protocol === "http:" ? 80 : 10808;
  const port = Number(parsed.port || defaultPort);
  const tcpOk = await checkTcpOpen(host, port, 3000);
  if (!tcpOk) {
    return { ok: false, tcpOpen: false, latencyMs: null, httpStatus: 0, error: `TCP ${host}:${port} unreachable` };
  }
  const t0 = Date.now();
  try {
    const resp = await proxyRequest(targetUrl, { method: "GET", timeoutMs: 12000 }, norm);
    const latencyMs = Date.now() - t0;
    const ok = resp.status >= 200 && resp.status < 400;
    return { ok, tcpOpen: true, latencyMs, httpStatus: resp.status, error: ok ? null : `HTTP ${resp.status}` };
  } catch (err) {
    return { ok: false, tcpOpen: true, latencyMs: Date.now() - t0, httpStatus: 0, error: err.message };
  }
}

/**
 * Boot Order Guard (Wait-for-Proxy):
 * Polls until the configured proxy (or direct host network) is reachable to Google.
 */
export async function waitForProxyReady(proxyUrl, { maxWaitMs = 90000, intervalMs = 2000 } = {}) {
  const norm = normalizeProxyUrl(proxyUrl);
  const isDirect = isDirectProxy(norm);
  const safeDisplay = isDirect ? "direct (native network)" : maskProxyUrl(norm);
  const effectiveMaxWaitMs = isDirect ? Math.min(maxWaitMs, 6000) : maxWaitMs;
  const deadline = Date.now() + effectiveMaxWaitMs;
  let attempt = 0;
  console.log(`[BootGuard] Probing upstream via ${safeDisplay} -> https://www.google.com/generate_204 ...`);
  while (Date.now() < deadline) {
    attempt++;
    const res = await testProxyUpstream(norm, "https://www.google.com/generate_204");
    if (res.ok) {
      console.log(
        `[BootGuard] Upstream via ${safeDisplay} READY on attempt #${attempt} (HTTP ${res.httpStatus}, RTT ${res.latencyMs}ms)`
      );
      return res;
    }
    console.log(`[BootGuard] Attempt #${attempt} not ready yet: ${res.error}`);
    if (Date.now() + intervalMs >= deadline) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  console.warn(`[BootGuard] Upstream probe via ${safeDisplay} did not succeed; starting web server so Admin Console remains accessible.`);
  return { ok: false, error: "Upstream probe timeout" };
}
