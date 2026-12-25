import https from "node:https";
import { normalizeProxyUrl, createProxyAgent } from "./proxy-net.mjs";
import {
  DEFAULT_LOCAL_PROXY_URL,
  MAX_ATTACHMENTS_PER_MESSAGE,
  createRelayError,
  isAllowedGoogleUrl,
  sanitizeMediaFilename,
  sanitizeMimeType,
  signMediaToken as relaySignMediaToken,
} from "./relay-provider.mjs";
import {
  ALLOWED_RESEARCH_PLAN_STATUSES,
  ALLOWED_RICH_CARD_TYPES,
  classifyCanvasArtifact,
  computeAspectRatio,
  createStableId,
  extractSafeHttpUrl,
  parseDurationSeconds,
  parseHumanByteSize,
} from "./turn-extractor.mjs";

/**
 * Zero-Buffering Google StreamGenerate RPC Parser & Incremental TurnDeltaTracker (M02):
 * - Replaces legacy whole-response text buffering with an incremental
 *   `ReadableStream` / `AsyncIterable` decoder for Google's `)]}'` + length-framed JSON protocol.
 * - Handles arbitrary TCP chunk splits including multi-byte UTF-8 (Chinese/Emoji/Math) split mid-codepoint.
 * - Encodes and forwards `model`, `thinkingLevel`, `tools`, `uploads` (M01 `uploadPath` / legacy `remoteFileId`),
 *   `gemId`, and `temporary`, and extracts incremental text, thinking, citations, rich cards, media URLs
 *   (signed via M01 `/api/gemini/media/:token`), canvas metadata, and deep research plans.
 * - Implements `TurnDeltaTracker` with surrogate-pair-safe LCP revision diffing and strict
 *   `{ userId, cid, requestId }` SSE triplet emission.
 */

export const STREAM_GENERATE_ENDPOINT =
  "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";

export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024; // 16 MiB per-frame hard cap

export const SUPPORTED_THINKING_LEVELS = Object.freeze([
  "fast",
  "balanced",
  "deep",
  "low",
  "medium",
  "high",
]);

export const SUPPORTED_TOOLS = Object.freeze([
  "deep_research",
  "canvas",
  "image_gen",
  "video_gen",
  "music_gen",
  "guided_learning",
]);

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_BUILD_LABEL = "boq_gemini-web-uiserver_20261125.05_p0";

const TOOL_ALIAS_MAP = Object.freeze({
  deep_research: "deep_research",
  deepresearch: "deep_research",
  "deep-research": "deep_research",
  "deep research": "deep_research",
  深度研究: "deep_research",
  canvas: "canvas",
  画布: "canvas",
  画布协作: "canvas",
  image_gen: "image_gen",
  imagegen: "image_gen",
  "image-gen": "image_gen",
  "create image": "image_gen",
  生成图像: "image_gen",
  video_gen: "video_gen",
  videogen: "video_gen",
  "video-gen": "video_gen",
  "create video": "video_gen",
  生成视频: "video_gen",
  music_gen: "music_gen",
  musicgen: "music_gen",
  "music-gen": "music_gen",
  "create music": "music_gen",
  生成音乐: "music_gen",
  guided_learning: "guided_learning",
  guidedlearning: "guided_learning",
  "guided-learning": "guided_learning",
  "guided learning": "guided_learning",
  引导式学习: "guided_learning",
});

function createAbortError(reason) {
  if (reason instanceof Error && (reason.name === "AbortError" || reason.code === "ABORT_ERR")) {
    return reason;
  }
  const err = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted");
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

export function normalizeThinkingLevel(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (s === "fast" || s === "low" || s === "minimal" || s === "快速" || s === "低" || s === "极简") return "fast";
  if (s === "balanced" || s === "medium" || s === "均衡" || s === "中") return "balanced";
  if (s === "deep" || s === "high" || s === "深度思考" || s === "高") return "deep";
  return "";
}

export function normalizeRpcTools(tools) {
  if (!Array.isArray(tools)) {
    if (typeof tools === "string" && tools.trim()) {
      const mapped = TOOL_ALIAS_MAP[tools.trim().toLowerCase()];
      return mapped ? [mapped] : [];
    }
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of tools) {
    const key = String(item ?? "").trim().toLowerCase();
    const mapped = TOOL_ALIAS_MAP[key];
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out;
}

/**
 * The authentic Google JSPB wire format has no verified encoding for tools,
 * non-default thinking level, or temporary (incognito) mode: the positional
 * payload only carries prompt/files/language/conversation/gemId, and the model
 * rides in the X-Goog-Ext header as a hex mode id. Sending such a request over
 * this path would silently degrade it (a video/image/research request becomes
 * plain chat; a temporary chat lands in upstream history), so callers must
 * route it through the page composer instead or fail loudly.
 * "balanced" thinking and the "auto" model are upstream defaults, so omitting
 * them on the wire is a no-op and not treated as unsupported.
 * Returns a list of unsupported feature names ([] when the wire is faithful).
 */
export function googleWireUnsupportedFeatures({
  model = "",
  modelHeaderId = "",
  thinkingLevel = "",
  tools = [],
  temporary = false,
} = {}) {
  const unsupported = [];
  const normTools = normalizeRpcTools(tools);
  if (normTools.length > 0) unsupported.push(`tools (${normTools.join(", ")})`);
  const normThinking = normalizeThinkingLevel(thinkingLevel);
  if (normThinking && normThinking !== "balanced") {
    unsupported.push(`thinking level "${normThinking}"`);
  }
  if (Boolean(temporary)) unsupported.push("temporary chat");
  const normModel = String(model || "").trim().toLowerCase();
  const hexId = String(modelHeaderId || "").trim();
  if (normModel && normModel !== "auto" && !/^[0-9a-f]{12,32}$/i.test(hexId)) {
    unsupported.push(`model "${normModel}"`);
  }
  return unsupported;
}

function normalizeUploadEntries(uploads) {
  if (!Array.isArray(uploads)) return [];
  const out = [];
  const seenKeys = new Set();
  for (const u of uploads) {
    if (!u || typeof u !== "object") continue;
    const uploadPath = String(u.uploadPath || u.remoteFileId || "").trim();
    if (!uploadPath) continue;
    const uploadId = String(u.uploadId || "").trim();
    const dedupeKey = uploadId || uploadPath;
    if (dedupeKey && seenKeys.has(dedupeKey)) continue;
    if (dedupeKey) seenKeys.add(dedupeKey);
    out.push({
      uploadId,
      uploadPath,
      name: sanitizeMediaFilename(u.name || u.filename || "upload.bin", "upload.bin"),
      mimeType: sanitizeMimeType(u.mimeType || u.ct, "application/octet-stream"),
      size: parseHumanByteSize(u.size),
    });
  }
  return out;
}

export function buildStreamGenerateRequest({
  prompt = "",
  cid = "",
  rid = "",
  rcid = "",
  model = "",
  thinkingLevel = "",
  tools = [],
  uploads = [],
  gemId = "",
  temporary = false,
  at = "",
  bl = "",
  sid = "",
  hl = "en",
  reqId = null,
  modelHeaderId = "",
  wireFormat = "compat",
} = {}) {
  const normCidRaw = String(cid || "").trim();
  const normCid = normCidRaw ? (normCidRaw.startsWith("c_") ? normCidRaw : `c_${normCidRaw}`) : "";
  const normRid = String(rid || "").trim();
  const normRcid = String(rcid || "").trim();
  const normModel = String(model || "").trim();
  const normThinking = normalizeThinkingLevel(thinkingLevel);
  const normTools = normalizeRpcTools(tools);
  const normUploads = normalizeUploadEntries(uploads);
  if (normUploads.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw createRelayError(400, "UNSUPPORTED_FILE", "You can attach up to 10 files per message.");
  }
  const normGemId = String(gemId || "").trim();
  const isTemporary = Boolean(temporary);
  const useGoogleWire = wireFormat === "google";

  const promptText = String(prompt || "") || (normUploads.length > 0 ? "Please analyze the uploaded file." : "");
  const convTuple = normCid ? [normCid, normRid || "", normRcid || ""] : null;

  if (useGoogleWire) {
    const unsupported = googleWireUnsupportedFeatures({
      model: normModel,
      modelHeaderId,
      thinkingLevel: normThinking,
      tools: normTools,
      temporary: isTemporary,
    });
    if (unsupported.length > 0) {
      throw createRelayError(
        400,
        "UNSUPPORTED_FILE",
        `Direct-upload attachments cannot carry ${unsupported.join(
          ", "
        )}. Remove that setting or use an attachment under 50 MB.`
      );
    }
  }

  let innerPayload;
  if (useGoogleWire) {
    // Authentic Google BardFrontendService/StreamGenerate JSPB positional array (zero plain JS objects)
    const fileTuples = normUploads.map((f) => [[f.uploadPath, 1], f.name]);
    const promptTuple = [promptText, 0, null, fileTuples.length > 0 ? fileTuples : null];
    innerPayload = [promptTuple, [String(hl || "en")], convTuple];
    if (normGemId) {
      while (innerPayload.length < 19) innerPayload.push(null);
      innerPayload.push(normGemId);
    }
  } else {
    const fileTuples = normUploads.map((f) => [[f.uploadPath, 1], f.name, f.mimeType]);
    // Structured inner payload preserving Google Bard positional tuple slots while encoding
    // model, thinkingLevel, tools, gemId, and temporary flags cleanly without dropping any parameter.
    const promptTuple = [promptText, 0, null, fileTuples.length > 0 ? fileTuples : null];
    const optionsMetadata = {
      model: normModel || null,
      thinkingLevel: normThinking || null,
      tools: normTools,
      gemId: normGemId || null,
      temporary: isTemporary,
    };

    innerPayload = [
      promptTuple,
      null,
      convTuple,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      normGemId || null,
      optionsMetadata,
    ];
  }

  const fReq = JSON.stringify([null, JSON.stringify(innerPayload)]);
  const formParams = new URLSearchParams();
  formParams.set("f.req", fReq);
  if (at) formParams.set("at", String(at));
  const body = formParams.toString();

  const resolvedReqId =
    reqId !== null && reqId !== undefined && /^\d+$/.test(String(reqId))
      ? String(reqId)
      : String(Math.floor(100000 + Math.random() * 899999));

  const qs = new URLSearchParams({
    bl: String(bl || DEFAULT_BUILD_LABEL),
    "f.sid": String(sid || ""),
    hl: String(hl || "en"),
    _reqid: resolvedReqId,
    rt: "c",
  });

  const headers = {
    "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
    "X-Same-Domain": "1",
    Origin: "https://gemini.google.com",
    Referer: "https://gemini.google.com/app",
    "User-Agent": DEFAULT_USER_AGENT,
  };

  if (useGoogleWire) {
    const hexId = String(modelHeaderId || "").trim();
    if (/^[0-9a-f]{12,32}$/i.test(hexId)) {
      headers["X-Goog-Ext-525001261-Jspb"] = JSON.stringify([1, null, null, null, hexId, null, null, 0, [4]]);
    }
  } else {
    const resolvedModelHeader = String(modelHeaderId || normModel || "").trim();
    if (resolvedModelHeader) {
      headers["X-Goog-Ext-525001261-Jspb"] = JSON.stringify([resolvedModelHeader, normThinking || null, normTools]);
    }
  }

  return {
    url: `${STREAM_GENERATE_ENDPOINT}?${qs.toString()}`,
    method: "POST",
    headers,
    body,
    requestMeta: {
      cid: normCid ? normCid.replace(/^c_/, "") : "",
      model: normModel,
      thinkingLevel: normThinking,
      tools: normTools,
      uploads: normUploads,
      gemId: normGemId,
      temporary: isTemporary,
    },
  };
}

/**
 * Incremental, zero-whole-response-buffering decoder for Google `StreamGenerate` (`rt=c`) frames.
 * - Strips split `)]}'` XSSI prefix across arbitrary chunk boundaries
 * - Decodes UTF-8 incrementally via `TextDecoder({ stream: true })` (multi-byte safe)
 * - Validates optional `<length>\n` frame header against `maxFrameBytes` before buffering
 * - Uses O(n) string/escape-aware JSON bracket depth scanning to extract each frame immediately on closure
 */
export class StreamGenerateFrameDecoder {
  constructor({ maxFrameBytes = DEFAULT_MAX_FRAME_BYTES } = {}) {
    const cap = Number(maxFrameBytes);
    this._maxFrameBytes = Number.isFinite(cap) && cap >= 64 ? Math.trunc(cap) : DEFAULT_MAX_FRAME_BYTES;
    this.reset();
  }

  reset() {
    this._decoder = new TextDecoder("utf-8", { fatal: false });
    this._buffer = "";
    this._prefixDone = false;
    this._state = "EXPECT_HEADER_OR_JSON"; // "EXPECT_HEADER_OR_JSON" | "READ_JSON"
    this._scanIndex = 0;
    this._depth = 0;
    this._inString = false;
    this._escaped = false;
    this._declaredLen = null;
  }

  _checkBufferCap() {
    if (Buffer.byteLength(this._buffer, "utf8") > this._maxFrameBytes) {
      this._buffer = "";
      throw createRelayError(502, "PROXY_10808_ERROR", `Upstream streaming frame exceeds the size limit (${this._maxFrameBytes} bytes)`);
    }
  }

  _stripXssiPrefix() {
    if (this._prefixDone) return true;
    // Trim leading BOM or whitespace
    let start = 0;
    while (start < this._buffer.length) {
      const ch = this._buffer[start];
      if (ch === "\uFEFF" || ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        start += 1;
      } else {
        break;
      }
    }
    if (start > 0) {
      this._buffer = this._buffer.slice(start);
    }
    if (this._buffer.length === 0) return false;

    const XSSI = ")]}'";
    if (this._buffer.length < XSSI.length) {
      if (XSSI.startsWith(this._buffer)) {
        // Wait for remaining prefix bytes
        return false;
      }
      // Not an XSSI prefix at all (direct length/JSON)
      this._prefixDone = true;
      return true;
    }

    if (this._buffer.startsWith(XSSI)) {
      this._buffer = this._buffer.slice(XSSI.length);
      this._prefixDone = true;
      return true;
    }

    this._prefixDone = true;
    return true;
  }

  _drainFrames(frames, isFinal = false) {
    if (!this._stripXssiPrefix()) return;

    while (this._buffer.length > 0) {
      if (this._state === "EXPECT_HEADER_OR_JSON") {
        // Skip leading whitespace / blank lines between frames
        let ws = 0;
        while (ws < this._buffer.length) {
          const code = this._buffer.charCodeAt(ws);
          if (code === 32 || code === 9 || code === 10 || code === 13) ws += 1;
          else break;
        }
        if (ws > 0) {
          this._buffer = this._buffer.slice(ws);
        }
        if (this._buffer.length === 0) break;

        const first = this._buffer[0];
        if (first === "[" || first === "{") {
          this._state = "READ_JSON";
          this._scanIndex = 0;
          this._depth = 0;
          this._inString = false;
          this._escaped = false;
        } else if (first >= "0" && first <= "9") {
          const nlIdx = this._buffer.indexOf("\n");
          if (nlIdx < 0) {
            // Length header incomplete; guard against non-digit garbage
            if (!/^\d+\r?$/.test(this._buffer) || this._buffer.length > 16) {
              throw createRelayError(502, "PROXY_10808_ERROR", "Invalid upstream streaming frame length header format");
            }
            if (isFinal) {
              throw createRelayError(502, "PROXY_10808_ERROR", "Upstream streaming response truncated unexpectedly at the frame length header");
            }
            break;
          }
          const headerLine = this._buffer.slice(0, nlIdx).trim();
          if (!/^\d+$/.test(headerLine)) {
            throw createRelayError(502, "PROXY_10808_ERROR", "Upstream streaming frame length header contains invalid characters");
          }
          const declared = Number(headerLine);
          if (!Number.isSafeInteger(declared) || declared > this._maxFrameBytes) {
            throw createRelayError(502, "PROXY_10808_ERROR", `Declared upstream streaming frame size exceeds the limit (${declared} bytes)`);
          }
          this._declaredLen = declared;
          this._buffer = this._buffer.slice(nlIdx + 1);
          continue;
        } else {
          // Unexpected non-JSON line: skip until newline if present, else fail on final
          const nlIdx = this._buffer.indexOf("\n");
          if (nlIdx >= 0) {
            this._buffer = this._buffer.slice(nlIdx + 1);
            continue;
          }
          if (isFinal) {
            throw createRelayError(502, "PROXY_10808_ERROR", "Upstream streaming response contains unparsable frame content");
          }
          break;
        }
      }

      if (this._state === "READ_JSON") {
        let closedAt = -1;
        for (let i = this._scanIndex; i < this._buffer.length; i++) {
          const ch = this._buffer[i];
          if (this._inString) {
            if (this._escaped) {
              this._escaped = false;
            } else if (ch === "\\") {
              this._escaped = true;
            } else if (ch === '"') {
              this._inString = false;
            }
          } else {
            if (ch === '"') {
              this._inString = true;
            } else if (ch === "[" || ch === "{") {
              this._depth += 1;
            } else if (ch === "]" || ch === "}") {
              this._depth -= 1;
              if (this._depth === 0) {
                closedAt = i + 1;
                break;
              }
              if (this._depth < 0) {
                throw createRelayError(502, "PROXY_10808_ERROR", "Upstream streaming JSON brackets do not match");
              }
            }
          }
        }

        if (closedAt < 0) {
          this._scanIndex = this._buffer.length;
          this._checkBufferCap();
          if (isFinal) {
            throw createRelayError(502, "PROXY_10808_ERROR", "Upstream streaming JSON frame truncated mid-transfer");
          }
          break;
        }

        const rawJson = this._buffer.slice(0, closedAt);
        this._buffer = this._buffer.slice(closedAt);
        this._state = "EXPECT_HEADER_OR_JSON";
        this._scanIndex = 0;
        this._depth = 0;
        this._inString = false;
        this._escaped = false;
        this._declaredLen = null;

        let parsed;
        try {
          parsed = JSON.parse(rawJson);
        } catch (err) {
          throw createRelayError(502, "PROXY_10808_ERROR", "Failed to parse upstream streaming frame JSON", err);
        }
        frames.push(parsed);
      }
    }

    if (isFinal && this._declaredLen !== null && this._declaredLen > 0) {
      throw createRelayError(502, "PROXY_10808_ERROR", "Upstream streaming frame truncated unexpectedly after the length header");
    }
  }

  push(chunk) {
    if (chunk === null || chunk === undefined) return [];
    let text = "";
    if (typeof chunk === "string") {
      text = chunk;
    } else if (chunk instanceof Uint8Array || Buffer.isBuffer(chunk)) {
      text = this._decoder.decode(chunk, { stream: true });
    } else if (chunk instanceof ArrayBuffer) {
      text = this._decoder.decode(new Uint8Array(chunk), { stream: true });
    } else {
      throw createRelayError(502, "PROXY_10808_ERROR", "Unsupported streaming chunk data type");
    }

    if (!text) return [];
    this._buffer += text;
    this._checkBufferCap();

    const frames = [];
    this._drainFrames(frames, false);
    return frames;
  }

  flush() {
    const trailing = this._decoder.decode();
    if (trailing) {
      this._buffer += trailing;
      this._checkBufferCap();
    }
    const frames = [];
    this._drainFrames(frames, true);
    return frames;
  }
}

function mapUpstreamRpcError(rawErrorArr) {
  const serialized = JSON.stringify(rawErrorArr ?? "");
  const flatNums = [];
  const collectNums = (v, depth = 0) => {
    if (depth > 4) return;
    if (typeof v === "number" && Number.isFinite(v)) flatNums.push(v);
    else if (Array.isArray(v)) {
      for (const el of v) collectNums(el, depth + 1);
    }
  };
  collectNums(rawErrorArr);

  if (
    flatNums.includes(16) ||
    flatNums.includes(7) ||
    flatNums.includes(1013) ||
    flatNums.includes(1050) ||
    /unauthenticated|auth|login|session|cookie|expired/i.test(serialized)
  ) {
    return {
      status: 401,
      code: "SLOT_AUTH_EXPIRED",
      message: "The bound account's sign-in has expired. Please ask an administrator to verify it again.",
      raw: serialized.slice(0, 200),
    };
  }
  if (
    flatNums.includes(8) ||
    flatNums.includes(14) ||
    flatNums.includes(1037) ||
    flatNums.includes(429) ||
    flatNums.includes(503) ||
    /resource_exhausted|quota|rate|busy|unavailable/i.test(serialized)
  ) {
    return {
      status: 503,
      code: "UPSTREAM_BUSY",
      message: "The upstream service is busy. Please try again later.",
      raw: serialized.slice(0, 200),
    };
  }
  if (flatNums.includes(4) || flatNums.includes(504) || /deadline|timeout/i.test(serialized)) {
    return {
      status: 504,
      code: "UPSTREAM_TIMEOUT",
      message: "This response timed out. Click to retry.",
      raw: serialized.slice(0, 200),
    };
  }
  return {
    status: 502,
    code: "PROXY_10808_ERROR",
    message: "The local 10808 relay channel is not connected. Ask an administrator to check the proxy service.",
    raw: serialized.slice(0, 200),
  };
}

function signRpcMediaUrl(url, kind, filename, mimeType, options) {
  if (!isAllowedGoogleUrl(url)) return "";
  if (options?.signMedia === false) return "";

  const customSigner = options?.signMediaToken;
  const runtime = options?.runtime;
  const userId = String(options?.userId || "").trim();
  const slotId = String(options?.slotId || runtime?.slotId || "").trim();

  let res = null;
  try {
    if (typeof customSigner === "function") {
      if (customSigner === relaySignMediaToken || customSigner.length <= 1) {
        if (customSigner === relaySignMediaToken && (!userId || !slotId)) return "";
        res = customSigner({
          userId,
          slotId,
          url,
          kind,
          filename,
          mimeType,
          ttlMs: options?.ttlMs,
          secretHex: options?.secretHex,
          nowMs: options?.nowMs,
          store: options?.store,
        });
      } else {
        res = customSigner(userId, {
          slotId,
          url,
          kind,
          filename,
          mimeType,
          ttlMs: options?.ttlMs,
          secretHex: options?.secretHex,
          nowMs: options?.nowMs,
          store: options?.store,
        });
      }
    } else if (typeof runtime?.signMediaToken === "function") {
      res = runtime.signMediaToken(userId, { slotId, url, kind, filename, mimeType });
    } else if (userId && slotId) {
      res = relaySignMediaToken({
        userId,
        slotId,
        url,
        kind,
        filename,
        mimeType,
        ttlMs: options?.ttlMs,
        secretHex: options?.secretHex,
        nowMs: options?.nowMs,
        store: options?.store,
      });
    }
  } catch {
    return "";
  }

  if (typeof res === "string") return res.startsWith("/api/gemini/media/") ? res : "";
  if (res && typeof res.streamUrl === "string" && res.streamUrl.startsWith("/api/gemini/media/")) {
    return res.streamUrl;
  }
  if (res && typeof res.token === "string" && res.token) {
    return `/api/gemini/media/${encodeURIComponent(res.token)}`;
  }
  return "";
}

function extractCitationsFromCandidate(candidate) {
  const out = [];
  const seen = new Set();

  const pushCit = (raw) => {
    if (!raw) return;
    let url = "";
    let title = "";
    let snippet = "";
    let faviconUrl = "";
    if (Array.isArray(raw)) {
      // Common Google grounding citation tuple shapes: [start, end, [url, title, snippet, favicon]] or [url, title, snippet]
      const inner = Array.isArray(raw[2]) ? raw[2] : raw;
      for (const el of inner) {
        if (typeof el === "string") {
          const safe = extractSafeHttpUrl(el);
          if (safe && !url) url = safe;
          else if (!safe && el.trim() && !title) title = el.trim();
          else if (!safe && el.trim() && !snippet) snippet = el.trim();
        }
      }
    } else if (typeof raw === "object") {
      url = extractSafeHttpUrl(String(raw.url || raw.uri || raw.href || ""));
      title = String(raw.title || "").trim();
      snippet = String(raw.snippet || raw.description || "").trim();
      faviconUrl = extractSafeHttpUrl(String(raw.faviconUrl || raw.favicon || ""));
    }
    if (!url || seen.has(url.toLowerCase())) return;
    seen.add(url.toLowerCase());
    let domain = "";
    try {
      domain = new URL(url).hostname.replace(/^www\./, "");
    } catch {}
    out.push({
      index: out.length + 1,
      title: title || domain || url,
      url,
      domain,
      snippet,
      faviconUrl,
    });
  };

  if (Array.isArray(candidate?.[14])) {
    const list = Array.isArray(candidate[14][0]) ? candidate[14][0] : candidate[14];
    for (const item of list) pushCit(item);
  }
  if (Array.isArray(candidate?.[15])) {
    for (const item of candidate[15]) pushCit(item);
  }
  if (Array.isArray(candidate?.citations)) {
    for (const item of candidate.citations) pushCit(item);
  }
  return out;
}

function extractMediaFromCandidate(candidate, options, seedPrefix) {
  const out = [];
  const seen = new Set();

  const addMedia = ({ kind, url, posterUrl, alt, width, height, durationSec, mimeType, prompt }) => {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl || !isAllowedGoogleUrl(cleanUrl) || seen.has(cleanUrl)) return;
    seen.add(cleanUrl);

    const safeKind = kind === "video" || kind === "audio" ? kind : "image";
    const defaultExt = safeKind === "video" ? "mp4" : safeKind === "audio" ? "mp3" : "png";
    const defaultMime = safeKind === "video" ? "video/mp4" : safeKind === "audio" ? "audio/mpeg" : "image/png";
    const safeMime = sanitizeMimeType(mimeType, defaultMime);
    const filename = sanitizeMediaFilename(alt || `${safeKind}-${out.length + 1}.${defaultExt}`, `${safeKind}.${defaultExt}`);
    const streamUrl = signRpcMediaUrl(cleanUrl, safeKind, filename, safeMime, options);
    const cleanPoster = String(posterUrl || "").trim();
    const signedPoster =
      cleanPoster && isAllowedGoogleUrl(cleanPoster)
        ? signRpcMediaUrl(cleanPoster, "image", `poster-${out.length + 1}.jpg`, "image/jpeg", options)
        : "";

    const w = Number.isFinite(Number(width)) && Number(width) > 0 ? Math.round(Number(width)) : 0;
    const h = Number.isFinite(Number(height)) && Number(height) > 0 ? Math.round(Number(height)) : 0;
    const mediaId = createStableId("med", `${seedPrefix}|${safeKind}|${cleanUrl}`);

    if (typeof options?.onMediaRegistered === "function") {
      options.onMediaRegistered({
        mediaId,
        kind: safeKind,
        upstreamUrl: cleanUrl,
        posterUpstreamUrl: isAllowedGoogleUrl(cleanPoster) ? cleanPoster : "",
        filename,
        mimeType: safeMime,
        alt: String(alt || "").trim(),
        width: w,
        height: h,
        aspectRatio: computeAspectRatio(w, h),
        durationSec: parseDurationSeconds(durationSec),
        prompt: String(prompt || "").trim(),
      });
    }

    out.push({
      mediaId,
      kind: safeKind,
      streamUrl,
      posterUrl: signedPoster,
      alt: String(alt || "").trim(),
      width: w,
      height: h,
      aspectRatio: computeAspectRatio(w, h),
      durationSec: parseDurationSeconds(durationSec),
      mimeType: safeMime,
      prompt: String(prompt || "").trim(),
    });
  };

  // Google Bard image arrays: candidate[12][7][0] -> [ [ [url, w, h], alt, ... ], ... ]
  const genImgs = candidate?.[12]?.[7]?.[0];
  if (Array.isArray(genImgs)) {
    for (const entry of genImgs) {
      if (!Array.isArray(entry)) continue;
      const url = entry?.[0]?.[0];
      const w = entry?.[0]?.[1] || 0;
      const h = entry?.[0]?.[2] || 0;
      const alt = entry?.[0]?.[3] || entry?.[2] || "";
      const prompt = entry?.[1]?.[0] || "";
      if (typeof url === "string") {
        addMedia({ kind: "image", url, alt, width: w, height: h, mimeType: "image/png", prompt });
      }
    }
  }

  // Web/inline images in candidate[12][1]
  const webImgs = candidate?.[12]?.[1];
  if (Array.isArray(webImgs)) {
    for (const entry of webImgs) {
      if (!Array.isArray(entry)) continue;
      const url = entry?.[0]?.[0]?.[0] || entry?.[0]?.[0];
      const alt = entry?.[2] || "";
      if (typeof url === "string") {
        addMedia({ kind: "image", url, alt, mimeType: "image/jpeg" });
      }
    }
  }

  // Structured media array (image / video / audio) if present on candidate[12][20] or candidate.media
  const structuredMedia = [
    ...(Array.isArray(candidate?.[12]?.[20]) ? candidate[12][20] : []),
    ...(Array.isArray(candidate?.media) ? candidate.media : []),
  ];
  for (const item of structuredMedia) {
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item)) {
      const kind = String(item[0] || "image").toLowerCase();
      const url = String(item[1] || "");
      addMedia({
        kind,
        url,
        posterUrl: item[2] || "",
        mimeType: item[3] || "",
        width: item[4] || 0,
        height: item[5] || 0,
        durationSec: item[6] ?? null,
        alt: item[7] || "",
        prompt: item[8] || "",
      });
    } else {
      addMedia({
        kind: item.kind || "image",
        url: item.upstreamUrl || item.url || "",
        posterUrl: item.posterUpstreamUrl || item.posterUrl || "",
        mimeType: item.mimeType || "",
        width: item.width || 0,
        height: item.height || 0,
        durationSec: item.durationSec ?? item.duration ?? null,
        alt: item.alt || "",
        prompt: item.prompt || "",
      });
    }
  }

  return out;
}

function extractCanvasesFromCandidate(candidate, seedPrefix) {
  const rawList = [
    ...(Array.isArray(candidate?.[12]?.[14]) ? candidate[12][14] : []),
    ...(Array.isArray(candidate?.canvases) ? candidate.canvases : []),
  ];
  const out = [];
  const seen = new Set();

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item) continue;
    let id = "";
    let title = "";
    let language = "";
    let kindHint = "";
    let content = "";
    let openable = true;

    if (Array.isArray(item)) {
      id = String(item[0] || "").trim();
      title = String(item[1] || "").trim();
      language = String(item[2] || "").trim();
      content = String(item[3] || "");
      kindHint = String(item[4] || "").trim();
    } else if (typeof item === "object") {
      id = String(item.canvasId || item.id || "").trim();
      title = String(item.title || "").trim();
      language = String(item.language || item.lang || "").trim();
      content = String(item.content || "");
      kindHint = String(item.kind || item.kindHint || "").trim();
      if (item.openable !== undefined) openable = Boolean(item.openable);
    } else {
      continue;
    }

    if (!id && !title && !content) continue;
    const classified = classifyCanvasArtifact({ content, language, kindHint, title, openable });
    const canvasId = id || createStableId("cvs", `${seedPrefix}|${classified.kind}|${title}|${i}`);
    if (seen.has(canvasId)) continue;
    seen.add(canvasId);

    out.push({
      canvasId,
      title: title || "Canvas",
      language: classified.language,
      kind: classified.kind,
      content,
      isInteractive: classified.isInteractive,
      openable: classified.openable,
    });
  }
  return out;
}

function extractRichCardsFromCandidate(candidate, options) {
  const rawCards = [
    ...(Array.isArray(candidate?.[12]?.[16]) ? candidate[12][16] : []),
    ...(Array.isArray(candidate?.richCards) ? candidate.richCards : []),
  ];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawCards.length; i++) {
    const raw = rawCards[i];
    if (!raw || typeof raw !== "object") continue;
    const typeRaw = String(raw.type || "").trim().toLowerCase();
    const type = ALLOWED_RICH_CARD_TYPES.includes(typeRaw) ? typeRaw : "web";
    const url = extractSafeHttpUrl(String(raw.url || ""));
    const title = String(raw.title || "").trim();
    if (!url && !title) continue;
    const key = `${type}|${url || title}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const rawThumb = String(raw.thumbnailUrl || "").trim();
    const thumbnailUrl =
      rawThumb && isAllowedGoogleUrl(rawThumb)
        ? signRpcMediaUrl(rawThumb, "image", `card-${i + 1}.jpg`, "image/jpeg", options)
        : "";
    out.push({
      type,
      title: title || url,
      subtitle: String(raw.subtitle || "").trim(),
      url,
      thumbnailUrl,
      meta: raw.meta && typeof raw.meta === "object" ? { ...raw.meta } : {},
    });
  }
  return out;
}

function extractResearchPlanFromCandidate(candidate) {
  const raw = candidate?.[12]?.[18] || candidate?.deepResearchPlan || null;
  if (!raw || typeof raw !== "object") return null;
  const rawStatus = String(raw.status || "").trim().toLowerCase();
  const status = ALLOWED_RESEARCH_PLAN_STATUSES.includes(rawStatus) ? rawStatus : "pending_approval";
  const steps = Array.isArray(raw.steps) ? raw.steps.map((s) => String(s ?? "").trim()).filter(Boolean) : [];
  const sourcesCount = Number.isFinite(Number(raw.sourcesCount)) ? Math.max(0, Math.trunc(Number(raw.sourcesCount))) : 0;
  return {
    status,
    title: String(raw.title || "Deep research plan").trim(),
    steps,
    sourcesCount,
  };
}

/**
 * Parses a single decoded outer `StreamGenerate` JSON envelope array into structured incremental metadata.
 */
export function parseStreamGenerateEnvelope(outerFrame, options = {}) {
  if (!Array.isArray(outerFrame) || outerFrame.length === 0) return null;

  const reqMeta = options.requestMeta && typeof options.requestMeta === "object" ? options.requestMeta : {};
  const baseMeta = {
    model: String(reqMeta.model || ""),
    thinkingLevel: normalizeThinkingLevel(reqMeta.thinkingLevel || ""),
    tools: normalizeRpcTools(reqMeta.tools || []),
    uploads: normalizeUploadEntries(reqMeta.uploads || []),
    gemId: String(reqMeta.gemId || ""),
    temporary: Boolean(reqMeta.temporary),
  };

  let cid = String(reqMeta.cid || "").replace(/^c_/, "");
  let rid = "";
  let rcid = "";
  let text = null;
  let thinkingText = null;
  let thinkingDurationSec = null;
  let isThinking = false;
  let draftsCount = 0;
  let citations = [];
  let richCards = [];
  let media = [];
  let canvases = [];
  let deepResearchPlan = null;
  let rpcError = null;
  let isEnd = false;
  let hasContent = false;

  const tuples = Array.isArray(outerFrame[0]) ? outerFrame : [outerFrame];

  for (const tuple of tuples) {
    if (!Array.isArray(tuple) || tuple.length === 0) continue;
    const tag = tuple[0];

    if (tag === "e") {
      isEnd = true;
      continue;
    }

    if (tag !== "wrb.fr") continue;

    if (tuple[5] !== null && tuple[5] !== undefined) {
      rpcError = mapUpstreamRpcError(tuple[5]);
    }

    const innerRaw = tuple[2];
    if (typeof innerRaw !== "string" || !innerRaw.trim()) continue;

    let parsed;
    try {
      parsed = JSON.parse(innerRaw);
    } catch {
      continue;
    }

    hasContent = true;
    if (parsed?.[1]?.[0]) {
      cid = String(parsed[1][0]).replace(/^c_/, "");
    }
    if (parsed?.[1]?.[1]) {
      rid = String(parsed[1][1]);
    }

    const candidates = Array.isArray(parsed?.[4]) ? parsed[4] : [];
    if (candidates.length > draftsCount) {
      draftsCount = candidates.length;
    }

    const candidate = candidates[0];
    if (candidate) {
      if (typeof candidate[0] === "string") {
        rcid = candidate[0];
      }
      const candText = candidate?.[1]?.[0];
      if (typeof candText === "string") {
        text = candText;
      }
      const candThought = candidate?.[37]?.[0]?.[0];
      if (typeof candThought === "string") {
        thinkingText = candThought;
      }
      const candThinkDur = candidate?.[37]?.[0]?.[1];
      if (candThinkDur !== undefined && candThinkDur !== null) {
        thinkingDurationSec = parseDurationSeconds(candThinkDur);
      }

      const seedPrefix = `${options.slotId || ""}|${cid}|${rcid}`;
      const cits = extractCitationsFromCandidate(candidate);
      if (cits.length > 0) citations = cits;

      const rCards = extractRichCardsFromCandidate(candidate, options);
      if (rCards.length > 0) richCards = rCards;

      const med = extractMediaFromCandidate(candidate, options, seedPrefix);
      if (med.length > 0) media = med;

      const cvs = extractCanvasesFromCandidate(candidate, seedPrefix);
      if (cvs.length > 0) canvases = cvs;

      const plan = extractResearchPlanFromCandidate(candidate);
      if (plan) deepResearchPlan = plan;
    }
  }

  if (rpcError && !hasContent) {
    return {
      kind: "error",
      error: rpcError,
      cid,
      rid,
      rcid,
      ...baseMeta,
    };
  }

  if (!hasContent && isEnd) {
    return {
      kind: "end",
      done: true,
      cid,
      rid,
      rcid,
      ...baseMeta,
    };
  }

  if (!hasContent) return null;

  isThinking = Boolean(thinkingText && (!text || text.length === 0) && !isEnd);

  return {
    kind: rpcError ? "error" : "data",
    done: isEnd,
    error: rpcError,
    cid,
    rid,
    rcid,
    text: text ?? "",
    hasText: text !== null,
    thinking: {
      text: thinkingText ?? "",
      durationSec: thinkingDurationSec,
      isThinking,
    },
    hasThinking: thinkingText !== null,
    drafts: {
      activeIndex: 0,
      totalCount: Math.max(1, draftsCount),
      canSwitch: draftsCount > 1,
    },
    citations,
    richCards,
    media,
    canvases,
    deepResearchPlan,
    ...baseMeta,
  };
}

/**
 * Zero-buffering incremental parser consuming a Web `ReadableStream` or Node `Readable` / `AsyncIterable`.
 * Yields each parsed `StreamGenerate` frame immediately upon arrival and immediately tears down
 * the underlying stream/reader when `options.signal` aborts.
 */
export async function* parseStreamGenerateStream(stream, options = {}) {
  const { signal = null, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES, onFrame = null } = options || {};

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
  if (!stream) {
    throw createRelayError(502, "PROXY_10808_ERROR", "Missing a readable upstream response stream");
  }

  const decoder = new StreamGenerateFrameDecoder({ maxFrameBytes });

  const emitFrames = async function* (rawFrames) {
    for (const outer of rawFrames) {
      if (signal?.aborted) throw createAbortError(signal.reason);
      const parsed = parseStreamGenerateEnvelope(outer, options);
      if (!parsed) continue;
      if (typeof onFrame === "function") {
        await onFrame(parsed);
      }
      yield parsed;
    }
  };

  // Path 1: Web ReadableStream (has .getReader)
  if (typeof stream.getReader === "function") {
    const reader = stream.getReader();
    let onAbort = null;
    if (signal) {
      onAbort = () => {
        reader.cancel(createAbortError(signal.reason)).catch(() => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      while (true) {
        if (signal?.aborted) throw createAbortError(signal.reason);
        const { done, value } = await reader.read();
        if (signal?.aborted) throw createAbortError(signal.reason);
        if (done) break;
        const decoded = decoder.push(value);
        yield* emitFrames(decoded);
      }
      const trailing = decoder.flush();
      yield* emitFrames(trailing);
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      try {
        reader.releaseLock();
      } catch {}
    }
    return;
  }

  // Path 2: Node Readable / AsyncIterable
  if (typeof stream[Symbol.asyncIterator] === "function") {
    let onAbort = null;
    if (signal) {
      onAbort = () => {
        if (typeof stream.destroy === "function" && !stream.destroyed) {
          stream.destroy(createAbortError(signal.reason));
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      for await (const chunk of stream) {
        if (signal?.aborted) throw createAbortError(signal.reason);
        const decoded = decoder.push(chunk);
        yield* emitFrames(decoded);
      }
      if (signal?.aborted) throw createAbortError(signal.reason);
      const trailing = decoder.flush();
      yield* emitFrames(trailing);
    } catch (err) {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      throw err;
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
    return;
  }

  throw createRelayError(502, "PROXY_10808_ERROR", "Unsupported upstream response stream type");
}

const RECOGNIZED_RELAY_ERROR_CODES = new Set([
  "PROXY_10808_ERROR",
  "SLOT_AUTH_EXPIRED",
  "MEDIA_TOKEN_EXPIRED",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_BUSY",
  "UNSUPPORTED_FILE",
  "FORBIDDEN",
  "NOT_FOUND",
  "SLOT_QUOTA_EXHAUSTED",
]);

/**
 * Executes a `StreamGenerate` POST RPC strictly via the local 10808 SOCKS5h proxy (zero whole-body buffering)
 * and yields incremental parsed frames as chunks arrive over the wire.
 */
export async function* executeStreamGenerateRpc({
  request,
  proxyUrl = DEFAULT_LOCAL_PROXY_URL,
  cookieHeader = "",
  signal = null,
  timeoutMs = 120000,
  idleTimeoutMs = null,
  tlsOptions = {},
  httpsRequest = https.request,
  agent: customAgent = null,
  ...parseOptions
} = {}) {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
  if (!request || typeof request.url !== "string" || !isAllowedGoogleUrl(request.url)) {
    throw createRelayError(403, "FORBIDDEN", "Blocked by security policy: the StreamGenerate target is not on the allowed Google HTTPS allowlist");
  }

  const u = new URL(request.url);
  const bodyBuf = Buffer.from(String(request.body || ""), "utf8");
  const normalizedProxy = normalizeProxyUrl(proxyUrl || DEFAULT_LOCAL_PROXY_URL);
  const agent = customAgent || createProxyAgent(normalizedProxy);

  const reqHeaders = {
    ...(request.headers || {}),
    "Content-Length": String(bodyBuf.length),
  };
  if (cookieHeader && String(cookieHeader).trim()) {
    reqHeaders.Cookie = String(cookieHeader).trim();
  }

  const effectiveTimeout = Math.max(500, Number(timeoutMs) || 120000);
  const parsedIdle = Number(idleTimeoutMs);
  const effectiveIdleTimeout =
    idleTimeoutMs !== null && idleTimeoutMs !== undefined && Number.isFinite(parsedIdle) && parsedIdle > 0
      ? Math.max(50, Math.trunc(parsedIdle))
      : effectiveTimeout;

  let req = null;
  let res = null;
  let timeoutHandle = null;
  let idleTimer = null;
  let idleTimedOut = false;
  let abortListener = null;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const responsePromise = new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      fn(val);
    };

    timeoutHandle = setTimeout(() => {
      const err = createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.");
      if (req && !req.destroyed) req.destroy(err);
      finish(reject, err);
    }, effectiveTimeout);
    timeoutHandle.unref?.();

    req = httpsRequest(
      {
        protocol: "https:",
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: request.method || "POST",
        headers: reqHeaders,
        agent,
        maxHeaderSize: 131072,
        ...tlsOptions,
      },
      (incoming) => {
        res = incoming;
        finish(resolve, incoming);
      }
    );

    if (signal) {
      abortListener = () => {
        clearIdleTimer();
        const abortErr = createAbortError(signal.reason);
        if (res && !res.destroyed) res.destroy(abortErr);
        if (req && !req.destroyed) req.destroy(abortErr);
        finish(reject, abortErr);
      };
      signal.addEventListener("abort", abortListener, { once: true });
    }

    req.on("error", (err) => {
      if (signal?.aborted || err?.name === "AbortError" || err?.code === "ABORT_ERR") {
        finish(reject, createAbortError(signal?.reason || err));
        return;
      }
      if (err?.code === "UPSTREAM_TIMEOUT") {
        finish(reject, err);
        return;
      }
      finish(
        reject,
        createRelayError(502, "PROXY_10808_ERROR", "The local 10808 relay channel is not connected. Ask an administrator to check the proxy service.", err)
      );
    });

    req.write(bodyBuf);
    req.end();
  });

  try {
    const incoming = await responsePromise;
    const status = incoming.statusCode || 0;

    if (status === 401 || status === 403) {
      incoming.destroy();
      throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
    }
    if (status === 429 || status === 503) {
      incoming.destroy();
      throw createRelayError(503, "UPSTREAM_BUSY", "The upstream service is busy. Please try again later.");
    }
    if (status === 408 || status === 504) {
      incoming.destroy();
      throw createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.");
    }
    if (status < 200 || status >= 300) {
      incoming.destroy();
      throw createRelayError(502, "PROXY_10808_ERROR", `Upstream StreamGenerate returned an unexpected status code: HTTP ${status}`);
    }

    const contentType = String(incoming.headers?.["content-type"] || "").toLowerCase();
    if (contentType.includes("text/html")) {
      incoming.destroy();
      throw createRelayError(401, "SLOT_AUTH_EXPIRED", "The bound account's sign-in has expired. Please ask an administrator to verify it again.");
    }

    const resetIdleTimer = () => {
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        const err = createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.");
        if (incoming && !incoming.destroyed) incoming.destroy(err);
        if (req && !req.destroyed) req.destroy(err);
      }, effectiveIdleTimeout);
      idleTimer.unref?.();
    };

    // Wrap incoming stream without attaching a flowing 'data' listener, resetting idle timeout per chunk.
    const monitoredStream = {
      destroy(err) {
        clearIdleTimer();
        if (incoming && !incoming.destroyed) incoming.destroy(err);
      },
      get destroyed() {
        return Boolean(incoming?.destroyed);
      },
      async *[Symbol.asyncIterator]() {
        resetIdleTimer();
        try {
          for await (const chunk of incoming) {
            if (idleTimedOut) {
              throw createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.");
            }
            resetIdleTimer();
            yield chunk;
          }
        } finally {
          clearIdleTimer();
        }
      },
    };

    yield* parseStreamGenerateStream(monitoredStream, {
      ...parseOptions,
      signal,
      requestMeta: parseOptions.requestMeta || request.requestMeta || {},
    });
  } catch (err) {
    if (signal?.aborted || err?.name === "AbortError" || err?.code === "ABORT_ERR") {
      throw createAbortError(signal?.reason || err);
    }
    if (idleTimedOut || err?.code === "UPSTREAM_TIMEOUT") {
      throw err?.code === "UPSTREAM_TIMEOUT"
        ? err
        : createRelayError(504, "UPSTREAM_TIMEOUT", "This response timed out. Click to retry.", err);
    }
    if (err && typeof err.code === "string" && RECOGNIZED_RELAY_ERROR_CODES.has(err.code)) {
      throw err;
    }
    throw createRelayError(502, "PROXY_10808_ERROR", "The local 10808 relay channel is not connected. Ask an administrator to check the proxy service.", err);
  } finally {
    clearIdleTimer();
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    if (signal && abortListener) {
      signal.removeEventListener("abort", abortListener);
      abortListener = null;
    }
    if (res && !res.destroyed && !res.complete) {
      res.destroy();
    }
    if (req && !req.destroyed && (!req.writableEnded || (res && !res.complete))) {
      req.destroy();
    }
  }
}

/**
 * Computes exact incremental delta between `prev` and `next` without splitting UTF-16 surrogate pairs.
 */
function computeStringDelta(prev, next) {
  if (next === prev) {
    return { delta: "", reset: false, replaceFrom: prev.length, changed: false };
  }
  if (next.startsWith(prev)) {
    return {
      delta: next.slice(prev.length),
      reset: false,
      replaceFrom: prev.length,
      changed: true,
    };
  }
  const minLen = Math.min(prev.length, next.length);
  let lcp = 0;
  while (lcp < minLen && prev.charCodeAt(lcp) === next.charCodeAt(lcp)) {
    lcp += 1;
  }
  // Never split a UTF-16 surrogate pair (high surrogate 0xD800..0xDBFF immediately before lcp)
  if (lcp > 0) {
    const code = prev.charCodeAt(lcp - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lcp -= 1;
    }
  }
  return {
    delta: next.slice(lcp),
    reset: true,
    replaceFrom: lcp,
    changed: true,
  };
}

function stableJsonKey(obj) {
  try {
    return JSON.stringify(obj);
  } catch {
    return "";
  }
}

/**
 * Stateful per-request incremental diff tracker (`TurnDeltaTracker`).
 * Computes exact `deltaText` and `deltaThinking` (never re-sending full text on append ticks),
 * deduplicated structural diffs for citations/richCards/media/canvases/deepResearchPlan,
 * and standard SSE events carrying the mandatory `{ userId, cid, requestId }` triplet.
 */
export class TurnDeltaTracker {
  constructor({ initialText = "", initialThinking = "", meta = {} } = {}) {
    this._initialText = String(initialText || "");
    this._initialThinking = String(initialThinking || "");
    this._initialMeta = meta && typeof meta === "object" ? { ...meta } : {};
    this.reset();
  }

  reset() {
    this._text = this._initialText;
    this._thinkingText = this._initialThinking;
    this._thinkingDurationSec = null;
    this._isThinking = false;
    this._citations = [];
    this._citationKeys = new Set();
    this._richCards = [];
    this._richCardKeys = new Set();
    this._media = [];
    this._mediaFingerprints = new Map();
    this._canvases = [];
    this._canvasFingerprints = new Map();
    this._generatedFiles = [];
    this._generatedFileFingerprints = new Map();
    this._deepResearchPlan = null;
    this._deepResearchPlanKey = "";
    this._drafts = { activeIndex: 0, totalCount: 1, canSwitch: false };
    this._feedbackState = "none";
    this._meta = { ...this._initialMeta };
    this._metaKey = stableJsonKey(this._meta);
  }

  push(snapshot) {
    const src = snapshot && typeof snapshot === "object" ? snapshot : {};

    // 1. Text delta
    const hasNextText =
      src.markdown !== undefined ||
      (src.text !== undefined && src.hasText !== false);
    const nextText = hasNextText ? String(src.markdown ?? src.text ?? "") : this._text;
    const textDiff = computeStringDelta(this._text, nextText);
    if (textDiff.changed) {
      this._text = nextText;
    }

    // 2. Thinking delta + status/duration changes
    let nextThinkingText = this._thinkingText;
    let nextDurationSec = this._thinkingDurationSec;
    let nextIsThinking = this._isThinking;

    if (typeof src.thinking === "string") {
      nextThinkingText = src.thinking;
    } else if (src.thinking && typeof src.thinking === "object") {
      if (src.thinking.text !== undefined && src.hasThinking !== false) {
        nextThinkingText = String(src.thinking.text ?? "");
      }
      if (src.thinking.durationSec !== undefined && (src.thinking.durationSec !== null || src.hasThinking !== false)) {
        nextDurationSec = parseDurationSeconds(src.thinking.durationSec);
      }
      if (src.thinking.isThinking !== undefined) {
        nextIsThinking = Boolean(src.thinking.isThinking);
      }
    } else if (src.thoughts !== undefined) {
      nextThinkingText = String(src.thoughts ?? "");
    }

    const thinkingDiff = computeStringDelta(this._thinkingText, nextThinkingText);
    const thinkingMetaChanged =
      nextDurationSec !== this._thinkingDurationSec || nextIsThinking !== this._isThinking;
    const thinkingChanged = thinkingDiff.changed || thinkingMetaChanged;
    if (thinkingDiff.changed) this._thinkingText = nextThinkingText;
    if (thinkingMetaChanged) {
      this._thinkingDurationSec = nextDurationSec;
      this._isThinking = nextIsThinking;
    }

    // 3. Citations deduplicated delta
    const newCitations = [];
    if (Array.isArray(src.citations)) {
      for (const c of src.citations) {
        if (!c || typeof c !== "object") continue;
        const key = String(c.url || c.title || "").toLowerCase();
        if (!key || this._citationKeys.has(key)) continue;
        this._citationKeys.add(key);
        const clone = { ...c };
        this._citations.push(clone);
        newCitations.push(clone);
      }
    }
    const citationsChanged = newCitations.length > 0;

    // 4. RichCards deduplicated delta
    const newRichCards = [];
    if (Array.isArray(src.richCards)) {
      for (const rc of src.richCards) {
        if (!rc || typeof rc !== "object") continue;
        const key = `${rc.type || "web"}|${rc.url || rc.title || ""}`.toLowerCase();
        if (!key || this._richCardKeys.has(key)) continue;
        this._richCardKeys.add(key);
        const clone = { ...rc, meta: rc.meta ? { ...rc.meta } : {} };
        this._richCards.push(clone);
        newRichCards.push(clone);
      }
    }
    const richCardsChanged = newRichCards.length > 0;

    // 5. Media upsert delta (supports progressive metadata updates such as dimensions, duration, poster, or signed URL)
    const newMedia = [];
    if (Array.isArray(src.media)) {
      for (const m of src.media) {
        if (!m || typeof m !== "object") continue;
        const key = String(m.mediaId || m.streamUrl || "").trim();
        if (!key) continue;
        const clone = { ...m };
        const fpObj = {
          ...clone,
          streamUrl: typeof clone.streamUrl === "string"
            ? clone.streamUrl.replace(/^\/api\/gemini\/media\/[^?]+/, "/api/gemini/media/__signed__")
            : clone.streamUrl,
          posterUrl: typeof clone.posterUrl === "string"
            ? clone.posterUrl.replace(/^\/api\/gemini\/media\/[^?]+/, "/api/gemini/media/__signed__")
            : clone.posterUrl,
        };
        const fp = stableJsonKey(fpObj);
        if (this._mediaFingerprints.get(key) === fp) continue;
        this._mediaFingerprints.set(key, fp);
        const existingIdx = this._media.findIndex(
          (item) => String(item.mediaId || item.streamUrl || "").trim() === key
        );
        if (existingIdx >= 0) {
          this._media[existingIdx] = clone;
        } else {
          this._media.push(clone);
        }
        newMedia.push(clone);
      }
    }
    const mediaChanged = newMedia.length > 0;

    // 6. Canvases upsert delta (supports live streaming updates to same canvasId!)
    const updatedCanvases = [];
    if (Array.isArray(src.canvases)) {
      for (const cv of src.canvases) {
        if (!cv || typeof cv !== "object") continue;
        const id = String(cv.canvasId || cv.id || "").trim();
        if (!id) continue;
        const fp = stableJsonKey(cv);
        if (this._canvasFingerprints.get(id) === fp) continue;
        this._canvasFingerprints.set(id, fp);
        const clone = { ...cv, canvasId: id };
        const existingIdx = this._canvases.findIndex((item) => item.canvasId === id);
        if (existingIdx >= 0) {
          this._canvases[existingIdx] = clone;
        } else {
          this._canvases.push(clone);
        }
        updatedCanvases.push(clone);
      }
    }
    const canvasesChanged = updatedCanvases.length > 0;

    // 6b. Generated files upsert delta (late-mounting file chips must
    // stream live, not only appear in done).
    const updatedGeneratedFiles = [];
    if (Array.isArray(src.generatedFiles)) {
      for (const gf of src.generatedFiles) {
        if (!gf || typeof gf !== "object") continue;
        const key = String(gf.fileId || gf.mediaId || gf.filename || gf.name || "").trim();
        if (!key) continue;
        const clone = { ...gf };
        const fpObj = {
          ...clone,
          streamUrl:
            typeof clone.streamUrl === "string"
              ? clone.streamUrl.replace(/^\/api\/gemini\/media\/[^?]+/, "/api/gemini/media/__signed__")
              : clone.streamUrl,
        };
        const fp = stableJsonKey(fpObj);
        if (this._generatedFileFingerprints.get(key) === fp) continue;
        this._generatedFileFingerprints.set(key, fp);
        let existingIdx = this._generatedFiles.findIndex(
          (item) => String(item.fileId || item.mediaId || item.filename || item.name || "").trim() === key
        );
        if (existingIdx < 0) {
          // cid "" -> "<id>" transition changes fileId; match the stale
          // pre-cid row by (fileIndex, filename) when it had no URL yet.
          existingIdx = this._generatedFiles.findIndex(
            (item) =>
              !item.downloadUrl &&
              !item.streamUrl &&
              Number(item.fileIndex ?? -1) === Number(gf.fileIndex ?? -2) &&
              String(item.filename || item.name || "").trim().toLowerCase() ===
                String(gf.filename || gf.name || "").trim().toLowerCase() &&
              String(gf.filename || gf.name || "").trim() !== ""
          );
          if (existingIdx >= 0) {
            const staleKey = String(
              this._generatedFiles[existingIdx].fileId ||
                this._generatedFiles[existingIdx].mediaId ||
                this._generatedFiles[existingIdx].filename ||
                this._generatedFiles[existingIdx].name ||
                ""
            ).trim();
            if (staleKey && staleKey !== key) this._generatedFileFingerprints.delete(staleKey);
          }
        }
        if (existingIdx >= 0) this._generatedFiles[existingIdx] = clone;
        else this._generatedFiles.push(clone);
        updatedGeneratedFiles.push(clone);
      }
    }
    const generatedFilesChanged = updatedGeneratedFiles.length > 0;

    // 7. Deep Research Plan change detection
    let researchPlanChanged = false;
    if (src.deepResearchPlan && typeof src.deepResearchPlan === "object") {
      const nextKey = stableJsonKey(src.deepResearchPlan);
      if (nextKey !== this._deepResearchPlanKey) {
        this._deepResearchPlanKey = nextKey;
        this._deepResearchPlan = {
          ...src.deepResearchPlan,
          steps: Array.isArray(src.deepResearchPlan.steps) ? [...src.deepResearchPlan.steps] : [],
        };
        researchPlanChanged = true;
      }
    }

    // 8. Drafts & feedback
    if (src.drafts && typeof src.drafts === "object") {
      this._drafts = {
        activeIndex: Number(src.drafts.activeIndex) || 0,
        totalCount: Math.max(1, Number(src.drafts.totalCount) || 1),
        canSwitch: Boolean(src.drafts.canSwitch),
      };
    }
    if (typeof src.feedbackState === "string") {
      this._feedbackState = src.feedbackState;
    }

    // 9. Meta updates (cid, rid, rcid, model, thinkingLevel, tools, uploads, gemId, temporary)
    const nextMeta = { ...this._meta };
    for (const field of ["cid", "rid", "rcid", "model", "thinkingLevel", "tools", "uploads", "gemId", "temporary"]) {
      if (src[field] !== undefined && src[field] !== "") {
        nextMeta[field] = Array.isArray(src[field]) ? [...src[field]] : src[field];
      }
    }
    const nextMetaKey = stableJsonKey(nextMeta);
    const metaChanged = nextMetaKey !== this._metaKey;
    if (metaChanged) {
      this._meta = nextMeta;
      this._metaKey = nextMetaKey;
    }

    const hasChanges = Boolean(
      textDiff.changed ||
        thinkingChanged ||
        citationsChanged ||
        richCardsChanged ||
        mediaChanged ||
        canvasesChanged ||
        generatedFilesChanged ||
        researchPlanChanged ||
        metaChanged
    );

    return {
      hasChanges,
      deltaText: textDiff.delta,
      textReset: textDiff.reset,
      replaceFrom: textDiff.replaceFrom,
      deltaThinking: thinkingDiff.delta,
      thinkingReset: thinkingDiff.reset,
      thinkingReplaceFrom: thinkingDiff.replaceFrom,
      thinking: {
        text: this._thinkingText,
        durationSec: this._thinkingDurationSec,
        isThinking: this._isThinking,
      },
      thinkingChanged,
      citationsChanged,
      newCitations,
      citations: this._citations.map((c) => ({ ...c })),
      richCardsChanged,
      newRichCards,
      richCards: this._richCards.map((rc) => ({ ...rc, meta: rc.meta ? { ...rc.meta } : {} })),
      mediaChanged,
      newMedia,
      media: this._media.map((m) => ({ ...m })),
      canvasesChanged,
      updatedCanvases,
      canvases: this._canvases.map((cv) => ({ ...cv })),
      generatedFilesChanged,
      updatedGeneratedFiles,
      generatedFiles: this._generatedFiles.map((gf) => ({ ...gf })),
      researchPlanChanged,
      deepResearchPlan: this._deepResearchPlan
        ? { ...this._deepResearchPlan, steps: [...this._deepResearchPlan.steps] }
        : null,
      metaChanged,
      meta: { ...this._meta },
    };
  }

  toSseEvents(diff, { userId = "", cid = "", requestId = "" } = {}) {
    if (!diff || !diff.hasChanges) return [];
    const resolvedCid = String(cid || diff.meta?.cid || this._meta?.cid || "");
    const triplet = {
      userId: String(userId || ""),
      cid: resolvedCid,
      requestId: String(requestId || ""),
    };

    const events = [];

    if (diff.thinkingChanged) {
      events.push({
        event: "thinking",
        data: {
          ...triplet,
          delta: diff.deltaThinking,
          reset: diff.thinkingReset,
          replaceFrom: diff.thinkingReplaceFrom,
          durationSec: diff.thinking.durationSec,
          isThinking: diff.thinking.isThinking,
        },
      });
    }

    if (diff.deltaText || diff.textReset) {
      events.push({
        event: "delta",
        data: {
          ...triplet,
          delta: diff.deltaText,
          reset: diff.textReset,
          replaceFrom: diff.replaceFrom,
        },
      });
    }

    if (diff.citationsChanged) {
      events.push({
        event: "citations",
        data: {
          ...triplet,
          citations: diff.citations,
          added: diff.newCitations,
        },
      });
    }

    if (diff.richCardsChanged) {
      events.push({
        event: "rich_cards",
        data: {
          ...triplet,
          richCards: diff.richCards,
          added: diff.newRichCards,
        },
      });
    }

    if (diff.mediaChanged) {
      events.push({
        event: "media",
        data: {
          ...triplet,
          media: diff.media,
          added: diff.newMedia,
        },
      });
    }

    if (diff.generatedFilesChanged) {
      events.push({
        event: "generated_files",
        data: {
          ...triplet,
          generatedFiles: diff.generatedFiles,
          updated: diff.updatedGeneratedFiles,
        },
      });
    }

    if (diff.canvasesChanged) {
      events.push({
        event: "canvas",
        data: {
          ...triplet,
          canvases: diff.canvases,
          updated: diff.updatedCanvases,
        },
      });
    }

    if (diff.researchPlanChanged && diff.deepResearchPlan) {
      events.push({
        event: "research_plan",
        data: {
          ...triplet,
          deepResearchPlan: diff.deepResearchPlan,
        },
      });
    }

    return events;
  }

  getSnapshot() {
    return {
      markdown: this._text,
      thinking: {
        text: this._thinkingText,
        durationSec: this._thinkingDurationSec,
        isThinking: this._isThinking,
      },
      citations: this._citations.map((c) => ({ ...c })),
      richCards: this._richCards.map((rc) => ({ ...rc, meta: rc.meta ? { ...rc.meta } : {} })),
      media: this._media.map((m) => ({ ...m })),
      canvases: this._canvases.map((cv) => ({ ...cv })),
      generatedFiles: this._generatedFiles.map((gf) => ({ ...gf })),
      drafts: { ...this._drafts },
      feedbackState: this._feedbackState,
      deepResearchPlan: this._deepResearchPlan
        ? { ...this._deepResearchPlan, steps: [...this._deepResearchPlan.steps] }
        : null,
      meta: { ...this._meta },
    };
  }

  finalize({ userId = "", cid = "", requestId = "", stopped = false, turn = null } = {}) {
    const snap = this.getSnapshot();
    const resolvedCid = String(cid || snap.meta?.cid || "");
    const resolvedTurn = turn || {
      turnIndex: 0,
      role: "model",
      markdown: snap.markdown,
      thinking: {
        ...snap.thinking,
        isThinking: false,
      },
      citations: snap.citations,
      richCards: snap.richCards,
      media: snap.media,
      generatedFiles: snap.generatedFiles,
      canvases: snap.canvases,
      userAttachments: [],
      drafts: snap.drafts,
      feedbackState: snap.feedbackState,
      deepResearchPlan: snap.deepResearchPlan,
      turnActions: {
        canEdit: false,
        canRedo: true,
        canModify: true,
        canShare: true,
        canListen: true,
      },
    };

    return {
      event: "done",
      data: {
        userId: String(userId || ""),
        cid: resolvedCid,
        requestId: String(requestId || ""),
        stopped: Boolean(stopped),
        turn: resolvedTurn,
        meta: snap.meta,
      },
    };
  }
}
