import {
  canonicalGoogleMediaUrlKey,
  isAllowedGoogleUrl,
  sanitizeMediaFilename,
  sanitizeMimeType,
} from "./relay-provider.mjs";
import { isConversationTombstoned } from "./db.mjs";
import { dropSynthesizedCodeFiles, healGeneratedFileMetadata, stripFileExecutionSource } from "./document-files.mjs";
import { assetStreamUrl, getUserAssetStore, matchesSlotKind } from "./user-asset-store.mjs";
import { hasTaskTurnSignals } from "./task-policy.mjs";

/**
 * Local Text-Only Conversation Cache & Sync Store (Ubuntu LAN Engine).
 *
 * Policy:
 * - Stores ONLY lightweight text/Markdown/thinking/citations/canvas-text/metadata in local SQLite
 *   so users get <10ms instant sidebar & conversation opening (`Gemini -> Ubuntu`, `Ubuntu -> User`).
 * - STRICTLY ZERO binary files, images, videos, audio, or base64 data URLs stored on disk!
 * - Large offline files & media always stream live through the encrypted tunnel & public HTTPS gateway
 *   (`https://your-domain.example.com/api/gemini/media/:token` & `/generated-file`), using freshly re-signed tokens.
 * - Strictly enforces per-user isolation (`userId` + `slotId` + `cid`) and NEVER caches temporary chats.
 */

const MAX_CACHED_TEXT_BYTES = 2 * 1024 * 1024; // 2 MiB text cap per conversation
const MAX_CANVAS_TEXT_CHARS = 300_000;

function normalizeCid(raw) {
  return String(raw ?? "").trim().replace(/^c_/, "").trim();
}

export function isGenericConversationTitle(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return true;
  return /^(untitled chat|new chat|gemini|未命名对话|新对话)$/i.test(s);
}

export function deriveProvisionalTitleFromPrompt(prompt = "") {
  const clean = String(prompt ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "New chat";
  return clean.length > 42 ? `${clean.slice(0, 42)}…` : clean;
}

function stripDataUrl(val) {
  const s = String(val ?? "").trim();
  if (!s || /^data:/i.test(s) || /^blob:/i.test(s)) return "";
  return s;
}

function normalizeModelId(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (s === "auto" || s.includes("auto")) return "auto";
  if (s === "helium" || s.includes("helium") || s.includes("hydrogen")) return "helium";
  if (s === "neon" || s.includes("neon")) return "neon";
  if (s === "carbon" || s.includes("carbon")) return "carbon";
  return s.slice(0, 40);
}

function normalizeModeId(raw, hasComputerUse = false) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "task" || s === "computer" || s === "agent") return "task";
  if (s === "chat") return "chat";
  return hasComputerUse ? "task" : "";
}


const GENERIC_ATTACHMENT_NAME_RE =
  /^(?:uploaded[-_ ]?image(?:\.[a-z0-9]+)?|attachment(?:\.[a-z0-9]+)?|asset(?:\.[a-z0-9]+)?|image(?:\.[a-z0-9]+)?|file(?:\.[a-z0-9]+)?)$/i;

function isGenericAttachmentName(name = "") {
  const clean = String(name ?? "").trim();
  if (!clean) return true;
  return GENERIC_ATTACHMENT_NAME_RE.test(clean);
}

function inferAttachmentKind(att = {}) {
  const k = String(att?.kind || "").trim().toLowerCase();
  if (k === "image" || k === "video" || k === "audio" || k === "file") return k;
  const mime = String(att?.mimeType || "").trim().toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "file";
}

function annotateKindOrdinals(list = []) {
  const counts = new Map();
  return list.map((item, idx) => {
    const kind = inferAttachmentKind(item);
    const seqOrd = counts.get(kind) || 0;
    counts.set(kind, seqOrd + 1);
    const explicitOrd = Number(item?.kindOrdinal);
    const kindOrdinal =
      Number.isInteger(explicitOrd) && explicitOrd >= 0 ? explicitOrd : seqOrd;
    const explicitIdx = Number(item?.itemIndex);
    const itemIndex =
      Number.isInteger(explicitIdx) && explicitIdx >= 0 ? explicitIdx : idx;
    return { item, kind, kindOrdinal, itemIndex, idx };
  });
}

/**
 * Attachment persistence guard: an incoming turn snapshot from upstream DOM
 * or periodic sync must NEVER erase durable attachments, `assetId`, original
 * filenames, or missing non-image file chips that a previous snapshot already
 * recorded. Matches by assetId/mediaId, non-generic (name, kind),
 * (kind, kindOrdinal), or itemIndex, preserves fresh `_upstreamUrl`, and
 * unions any missing durable items in their original `itemIndex` order.
 */
export function mergePreserveUserAttachments(incomingTurns = [], existingTurns = []) {
  if (!Array.isArray(incomingTurns) || !Array.isArray(existingTurns)) return incomingTurns;
  const existingUserTurns = existingTurns.filter((t) => t?.role === "user");
  if (existingUserTurns.length === 0) return incomingTurns;
  let userOrdinal = -1;
  return incomingTurns.map((t) => {
    if (t?.role !== "user") return t;
    userOrdinal += 1;
    const byOrdinal = existingUserTurns[userOrdinal];
    const prompt = String(t.markdown || "").trim();
    const candidate =
      byOrdinal && Array.isArray(byOrdinal.userAttachments) && byOrdinal.userAttachments.length > 0 &&
      (!prompt || String(byOrdinal.markdown || "").trim() === prompt)
        ? byOrdinal
        : existingUserTurns.find(
            (e) => Array.isArray(e.userAttachments) && e.userAttachments.length > 0 &&
              prompt && String(e.markdown || "").trim() === prompt,
          );
    if (!candidate) return t;

    const incomingAtts = Array.isArray(t.userAttachments) ? t.userAttachments : [];
    const existingAtts = candidate.userAttachments;
    if (incomingAtts.length === 0) {
      return { ...t, userAttachments: existingAtts.map((a) => ({ ...a })) };
    }

    const incEntries = annotateKindOrdinals(incomingAtts);
    const exEntries = annotateKindOrdinals(existingAtts);
    const usedEx = new Set();
    const merged = [];

    const findMatch = (incE) => {
      const inc = incE.item || {};
      const incAssetId = String(inc.assetId || "").trim();
      const incMediaId = String(inc.mediaId || inc.id || "").trim();
      const incName = String(inc.name || inc.filename || "").trim();
      const incNameLower = incName.toLowerCase();

      // 1. Exact assetId or mediaId
      for (let j = 0; j < exEntries.length; j += 1) {
        if (usedEx.has(j)) continue;
        const ex = exEntries[j].item || {};
        if (
          (incAssetId && String(ex.assetId || "").trim() === incAssetId) ||
          (incMediaId && String(ex.mediaId || ex.id || "").trim() === incMediaId)
        ) {
          return j;
        }
      }
      // 2. Non-generic exact name + kind
      if (!isGenericAttachmentName(incName)) {
        for (let j = 0; j < exEntries.length; j += 1) {
          if (usedEx.has(j)) continue;
          const ex = exEntries[j].item || {};
          const exName = String(ex.name || ex.filename || "").trim().toLowerCase();
          if (exName && exName === incNameLower && exEntries[j].kind === incE.kind) {
            return j;
          }
        }
      }
      // 3. Same (kind, kindOrdinal)
      for (let j = 0; j < exEntries.length; j += 1) {
        if (usedEx.has(j)) continue;
        if (exEntries[j].kind === incE.kind && exEntries[j].kindOrdinal === incE.kindOrdinal) {
          return j;
        }
      }
      // 4. Same itemIndex when lengths match and kinds are compatible
      if (incEntries.length === exEntries.length) {
        const j = incE.idx;
        if (!usedEx.has(j) && exEntries[j] && exEntries[j].kind === incE.kind) {
          return j;
        }
      }
      return -1;
    };

    for (const incE of incEntries) {
      const inc = incE.item || {};
      const matchIdx = findMatch(incE);
      if (matchIdx < 0) {
        merged.push({ ...inc, _orderKey: exEntries.length + incE.idx });
        continue;
      }
      usedEx.add(matchIdx);
      const exE = exEntries[matchIdx];
      const ex = exE.item || {};
      const resolvedAssetId = String(inc.assetId || ex.assetId || "").trim();
      const incName = String(inc.name || inc.filename || "").trim();
      const exName = String(ex.name || ex.filename || "").trim();
      const resolvedName =
        isGenericAttachmentName(incName) && !isGenericAttachmentName(exName)
          ? exName
          : incName || exName || "attachment";
      const incMime = String(inc.mimeType || "").trim();
      const exMime = String(ex.mimeType || "").trim();
      const resolvedMime =
        (!incMime || incMime === "application/octet-stream" || isGenericAttachmentName(incName)) && exMime
          ? exMime
          : incMime || exMime || "application/octet-stream";
      const resolvedSize =
        Number(inc.size) > 0 ? Number(inc.size) : (Number(ex.size) > 0 ? Number(ex.size) : null);
      const resolvedUpstreamUrl = String(inc._upstreamUrl || ex._upstreamUrl || "").trim();
      const resolvedMediaId = resolvedAssetId
        ? String(ex.mediaId || inc.mediaId || "").trim()
        : String(inc.mediaId || ex.mediaId || "").trim();

      const combined = {
        ...ex,
        ...inc,
        mediaId: resolvedMediaId,
        ...(resolvedAssetId ? { assetId: resolvedAssetId } : {}),
        kind: exE.kind || incE.kind,
        kindOrdinal: exE.kindOrdinal,
        itemIndex: exE.itemIndex,
        name: resolvedName,
        mimeType: resolvedMime,
        size: resolvedSize,
        ...(resolvedUpstreamUrl ? { _upstreamUrl: resolvedUpstreamUrl } : {}),
        ...(resolvedAssetId ? { streamUrl: assetStreamUrl(resolvedAssetId) } : {}),
        _orderKey: exE.itemIndex,
      };
      merged.push(combined);
    }

    // Union missing durable items (e.g. PDF/DOCX file chip omitted by upstream DOM in mixed turn)
    for (let j = 0; j < exEntries.length; j += 1) {
      if (usedEx.has(j)) continue;
      merged.push({ ...exEntries[j].item, _orderKey: exEntries[j].itemIndex });
    }

    merged.sort((a, b) => (a._orderKey ?? 0) - (b._orderKey ?? 0));
    return {
      ...t,
      userAttachments: merged.map(({ _orderKey, ...rest }, idx) => ({
        ...rest,
        itemIndex: Number.isInteger(rest.itemIndex) && rest.itemIndex >= 0 ? rest.itemIndex : idx,
      })),
    };
  });
}

function collectUserUploadUrlKeysFromTurns(turns = [], mediaUrlMap = null) {
  const keys = new Set();
  if (!Array.isArray(turns)) return keys;
  for (const t of turns) {
    if (t?.role !== "user") continue;
    const atts = Array.isArray(t?.userAttachments) ? t.userAttachments : [];
    for (const a of atts) {
      const mid = String(a?.mediaId || a?.id || "").trim();
      const reg = mid && mediaUrlMap instanceof Map ? mediaUrlMap.get(mid) : null;
      for (const rawU of [reg?.url, a?._upstreamUrl, a?.upstreamUrl, a?.url, a?.src]) {
        const key = canonicalGoogleMediaUrlKey(rawU);
        if (key) keys.add(key);
      }
    }
  }
  return keys;
}

/**
 * Generated-media persistence guard: preserves durable `assetId` / `mediaId`
 * on model turns' `turn.media` across periodic background syncs without ever
 * touching user turns, resurrecting media on regenerated text-only turns, or
 * copying poisoned user-upload URLs.
 */
export function mergePreserveGeneratedMedia(incomingTurns = [], existingTurns = []) {
  if (!Array.isArray(incomingTurns) || !Array.isArray(existingTurns)) return incomingTurns;
  const incomingModelTurns = incomingTurns.filter((t) => t?.role === "model");
  const existingModelTurns = existingTurns.filter((t) => t?.role === "model");
  if (existingModelTurns.length === 0 || incomingModelTurns.length < existingModelTurns.length) {
    return incomingTurns;
  }
  const userUploadUrlKeys = new Set([
    ...collectUserUploadUrlKeysFromTurns(incomingTurns),
    ...collectUserUploadUrlKeysFromTurns(existingTurns),
  ]);

  let modelOrdinal = -1;
  return incomingTurns.map((t) => {
    if (t?.role !== "model") return t;
    modelOrdinal += 1;
    const candidate = existingModelTurns[modelOrdinal];
    if (!candidate) return t;
    const incomingMedia = Array.isArray(t.media) ? t.media : [];
    const existingMedia = Array.isArray(candidate.media) ? candidate.media : [];
    if (incomingMedia.length === 0 || existingMedia.length === 0) return t;

    const incEntries = annotateKindOrdinals(incomingMedia);
    const exEntries = annotateKindOrdinals(existingMedia);
    const usedEx = new Set();

    const findMatch = (incE) => {
      const inc = incE.item || {};
      const incAssetId = String(inc.assetId || "").trim();
      const incMediaId = String(inc.mediaId || inc.id || "").trim();
      // 1. Exact assetId or mediaId
      for (let j = 0; j < exEntries.length; j += 1) {
        if (usedEx.has(j)) continue;
        const ex = exEntries[j].item || {};
        if (
          (incAssetId && String(ex.assetId || "").trim() === incAssetId) ||
          (incMediaId && String(ex.mediaId || ex.id || "").trim() === incMediaId)
        ) {
          return j;
        }
      }
      // 2. Exact (kind, kindOrdinal)
      for (let j = 0; j < exEntries.length; j += 1) {
        if (usedEx.has(j)) continue;
        if (exEntries[j].kind === incE.kind && exEntries[j].kindOrdinal === incE.kindOrdinal) {
          return j;
        }
      }
      // 3. Exact (itemIndex, kind)
      for (let j = 0; j < exEntries.length; j += 1) {
        if (usedEx.has(j)) continue;
        if (exEntries[j].itemIndex === incE.itemIndex && exEntries[j].kind === incE.kind) {
          return j;
        }
      }
      return -1;
    };

    const nextMedia = incEntries.map((incE) => {
      const inc = incE.item || {};
      const incUpstreamRaw = String(inc._upstreamUrl || "").trim();
      const incUpstreamKey = canonicalGoogleMediaUrlKey(incUpstreamRaw);
      const safeIncUpstream =
        incUpstreamRaw && (!incUpstreamKey || !userUploadUrlKeys.has(incUpstreamKey))
          ? incUpstreamRaw
          : "";

      const matchIdx = findMatch(incE);
      if (matchIdx < 0) {
        const { _upstreamUrl: _dropU, ...restInc } = inc;
        return {
          ...restInc,
          kindOrdinal: incE.kindOrdinal,
          slotKind: "media",
          ...(safeIncUpstream ? { _upstreamUrl: safeIncUpstream } : {}),
        };
      }
      usedEx.add(matchIdx);
      const exE = exEntries[matchIdx];
      const ex = exE.item || {};
      const exSlotKind = String(ex.slotKind || "").trim();
      const exIsSafeMedia =
        (!exSlotKind || exSlotKind === "media") &&
        !/^(?:upl|att)_/i.test(String(ex.mediaId || ex.id || "").trim());
      const resolvedAssetId = String(
        inc.assetId || (exIsSafeMedia ? ex.assetId : "") || ""
      ).trim();
      const resolvedMediaId = resolvedAssetId && exIsSafeMedia
        ? String(ex.mediaId || inc.mediaId || "").trim()
        : String(inc.mediaId || (exIsSafeMedia ? ex.mediaId : "") || "").trim();
      const exUpstreamRaw = exIsSafeMedia ? String(ex._upstreamUrl || "").trim() : "";
      const exUpstreamKey = canonicalGoogleMediaUrlKey(exUpstreamRaw);
      const safeExUpstream =
        exUpstreamRaw && (!exUpstreamKey || !userUploadUrlKeys.has(exUpstreamKey))
          ? exUpstreamRaw
          : "";
      const resolvedUpstreamUrl = safeIncUpstream || safeExUpstream;
      const { _upstreamUrl: _dropExU, ...restEx } = exIsSafeMedia ? ex : {};
      const { _upstreamUrl: _dropIncU, ...restInc } = inc;

      return {
        ...restEx,
        ...restInc,
        mediaId: resolvedMediaId,
        ...(resolvedAssetId ? { assetId: resolvedAssetId } : {}),
        kind: incE.kind || exE.kind,
        kindOrdinal: incE.kindOrdinal,
        slotKind: "media",
        ...(resolvedUpstreamUrl ? { _upstreamUrl: resolvedUpstreamUrl } : {}),
        ...(resolvedAssetId ? { streamUrl: assetStreamUrl(resolvedAssetId) } : {}),
      };
    });

    return { ...t, media: nextMedia };
  });
}

export function sanitizeTurnsForLocalTextCache(turns = [], mediaUrlMap = null, { cid = "" } = {}) {
  if (!Array.isArray(turns)) return { turns: [], hasMedia: false };
  let hasMedia = false;
  const userUploadUrlKeys = collectUserUploadUrlKeysFromTurns(turns, mediaUrlMap);

  const cleaned = turns.map((t, idx) => {
    const role = t?.role === "user" ? "user" : "model";
    const rawMedia = Array.isArray(t?.media) ? t.media : [];
    const mediaKindCounts = new Map();
    const media = rawMedia.map((m, mIdx) => {
      hasMedia = true;
      const mid = String(m?.mediaId || m?.id || "").trim();
      const reg = mid && mediaUrlMap instanceof Map ? mediaUrlMap.get(mid) : null;
      const candidateUpstream = String(reg?.url || m?._upstreamUrl || "").trim();
      const candidateKey = canonicalGoogleMediaUrlKey(candidateUpstream);
      const safeUpstream =
        isAllowedGoogleUrl(candidateUpstream) &&
        (!candidateKey || !userUploadUrlKeys.has(candidateKey))
          ? candidateUpstream
          : "";
      const mediaKind = String(m?.kind || reg?.kind || "image").toLowerCase();
      const seqOrd = mediaKindCounts.get(mediaKind) || 0;
      mediaKindCounts.set(mediaKind, seqOrd + 1);
      const kindOrdinal =
        Number.isInteger(Number(m?.kindOrdinal)) && Number(m.kindOrdinal) >= 0
          ? Number(m.kindOrdinal)
          : seqOrd;
      return {
        mediaId: mid,
        ...(m?.assetId ? { assetId: String(m.assetId) } : {}),
        turnIndex: Number.isInteger(t?.turnIndex) ? t.turnIndex : idx,
        itemIndex: mIdx,
        kindOrdinal,
        slotKind: "media",
        kind: mediaKind,
        name: sanitizeMediaFilename(m?.name || m?.filename || reg?.filename || "media"),
        mimeType: sanitizeMimeType(m?.mimeType || reg?.mimeType || "image/png"),
        size: Number.isFinite(Number(m?.size)) ? Number(m.size) : null,
        width: Number.isFinite(Number(m?.width)) ? Number(m.width) : null,
        height: Number.isFinite(Number(m?.height)) ? Number(m.height) : null,
        ...(m?.aspectRatio ? { aspectRatio: String(m.aspectRatio) } : {}),
        ...(Number.isFinite(Number(m?.durationSec)) ? { durationSec: Number(m.durationSec) } : {}),
        ...(stripDataUrl(m?.posterUrl) ? { posterUrl: stripDataUrl(m.posterUrl) } : {}),
        prompt: String(m?.prompt || ""),
        alt: String(m?.alt || ""),
        ...(safeUpstream ? { _upstreamUrl: safeUpstream } : {}),
      };
    });

    const rawAttachments = Array.isArray(t?.userAttachments) ? t.userAttachments : [];
    const attKindCounts = new Map();
    const userAttachments = rawAttachments.map((a, aIdx) => {
      const mid = String(a?.mediaId || a?.id || "").trim();
      const reg = mid && mediaUrlMap instanceof Map ? mediaUrlMap.get(mid) : null;
      const candidateUpstream = String(reg?.url || a?._upstreamUrl || "").trim();
      const safeUpstream = isAllowedGoogleUrl(candidateUpstream) ? candidateUpstream : "";
      const attKind = String(a?.kind || reg?.kind || "file").toLowerCase();
      const attMime = String(a?.mimeType || reg?.mimeType || "");
      const computedKindOrdinal = attKindCounts.get(attKind) || 0;
      attKindCounts.set(attKind, computedKindOrdinal + 1);
      const kindOrdinal =
        Number.isInteger(Number(a?.kindOrdinal)) && Number(a.kindOrdinal) >= 0
          ? Number(a.kindOrdinal)
          : computedKindOrdinal;
      // A just-sent user image has no upstream URL yet: flag hasMedia so
      // the next open hydrates it instead of serving a broken pill for 5m.
      if (safeUpstream || attKind === "image" || attMime.startsWith("image/")) hasMedia = true;
      return {
        mediaId: mid,
        ...(a?.assetId ? { assetId: String(a.assetId) } : {}),
        turnIndex: Number.isInteger(t?.turnIndex) ? t.turnIndex : idx,
        itemIndex: aIdx,
        kindOrdinal,
        slotKind: "userAttachment",
        kind: attKind,
        name: sanitizeMediaFilename(a?.name || a?.filename || reg?.filename || "attachment"),
        mimeType: sanitizeMimeType(a?.mimeType || reg?.mimeType || "application/octet-stream"),
        size: Number.isFinite(Number(a?.size)) ? Number(a.size) : null,
        ...(safeUpstream ? { _upstreamUrl: safeUpstream } : {}),
      };
    });

    const rawFiles = dropSynthesizedCodeFiles(
      Array.isArray(t?.generatedFiles) ? t.generatedFiles : []
    );
    const generatedFiles = rawFiles.map((f, fIdx) => {
      const safeFileIndex = Number.isInteger(f?.fileIndex) ? f.fileIndex : fIdx;
      const safeName = String(f?.name || f?.filename || f?.label || "file");
      const safeFilename = String(f?.filename || f?.name || f?.label || "file");
      const safeDownloadUrl = stripDataUrl(f?.downloadUrl || f?.downloadHref || "");
      const fileId = String(f?.fileId || f?.mediaId || f?.id || `gf_${safeFileIndex}`);
      const reg = mediaUrlMap instanceof Map ? mediaUrlMap.get(fileId) : null;
      const candidateUpstream = String(reg?.url || f?._upstreamUrl || "").trim();
      const safeUpstream = isAllowedGoogleUrl(candidateUpstream) ? candidateUpstream : "";
      if (safeUpstream) hasMedia = true;
      return healGeneratedFileMetadata({
        fileId,
        mediaId: fileId,
        turnIndex: Number.isInteger(t?.turnIndex) ? t.turnIndex : idx,
        itemIndex: fIdx,
        slotKind: "generatedFile",
        fileIndex: safeFileIndex,
        name: safeName,
        filename: safeFilename,
        fileType: String(f?.fileType || f?.kind || "").toUpperCase() || "FILE",
        mimeType: String(f?.mimeType || reg?.mimeType || "application/octet-stream"),
        size: Number.isFinite(Number(f?.size)) ? Number(f.size) : null,
        downloadUrl: safeDownloadUrl,
        extractionState: safeUpstream
          ? "ready"
          : ["ready", "pending", "unresolved"].includes(f?.extractionState)
            ? f.extractionState
            : safeDownloadUrl
              ? "ready"
              : "pending",
        ...(safeUpstream ? { _upstreamUrl: safeUpstream } : {}),
        ...(f?.sizeLabel ? { sizeLabel: String(f.sizeLabel) } : {}),
        ...(f?.previewTable && typeof f.previewTable === "object" ? { previewTable: f.previewTable } : {}),
        ...(f?.source ? { source: String(f.source) } : {}),
        ...(f?.canvasId ? { canvasId: String(f.canvasId) } : {}),
        ...(f?.canvasKind || (f?.source === "canvas" && f?.kind)
          ? { canvasKind: String(f.canvasKind || f.kind) }
          : {}),
        ...(f?.format ? { format: String(f.format) } : {}),
        ...(f?.localExport ? { localExport: true } : {}),
        ...(f?.chipLocator && typeof f.chipLocator === "object" ? { chipLocator: f.chipLocator } : {}),
        ...(Number.isInteger(f?.blockIndex) ? { blockIndex: f.blockIndex } : {}),
      }, { cid, turnIndex: Number.isInteger(t?.turnIndex) ? t.turnIndex : idx, fileIndex: safeFileIndex });
    });

    const rawCanvases = Array.isArray(t?.canvases) ? t.canvases : [];
    const canvases = rawCanvases.map((c) => {
      let content = String(c?.content ?? "");
      if (content.length > MAX_CANVAS_TEXT_CHARS) {
        content = content.slice(0, MAX_CANVAS_TEXT_CHARS);
      }
      return {
        canvasId: String(c?.canvasId || c?.id || ""),
        title: String(c?.title || ""),
        kind: String(c?.kind || "document"),
        language: String(c?.language || ""),
        isInteractive: Boolean(c?.isInteractive),
        openable: c?.openable !== false,
        content,
      };
    });

    const rawRichCards = Array.isArray(t?.richCards) ? t.richCards : [];
    const richCards = rawRichCards.map((rc) => ({
      ...rc,
      thumbnailUrl: stripDataUrl(rc?.thumbnailUrl || ""),
      streamThumbnailUrl: "",
    }));

    const thinking = t?.thinking && typeof t.thinking === "object"
      ? {
          title: String(t.thinking.title || ""),
          text: String(t.thinking.text || ""),
          steps: Array.isArray(t.thinking.steps) ? t.thinking.steps : [],
          durationSec: t.thinking.durationSec ?? null,
          isThinking: false,
        }
      : { title: "", text: "", steps: [], durationSec: null, isThinking: false };

    return {
      turnIndex: Number.isInteger(t?.turnIndex) ? t.turnIndex : idx,
      role,
      markdown: stripFileExecutionSource(String(t?.markdown ?? ""), generatedFiles),
      thinking,
      citations: Array.isArray(t?.citations) ? t.citations : [],
      richCards,
      media,
      generatedFiles,
      canvases,
      userAttachments,
      drafts: t?.drafts || { activeIndex: 0, totalCount: 1, canSwitch: false },
      feedbackState: String(t?.feedbackState || "none"),
      deepResearchPlan: t?.deepResearchPlan || null,
      actionConfirmation: t?.actionConfirmation || null,
      interactiveCards: Array.isArray(t?.interactiveCards) ? t.interactiveCards : [],
      waitingForUser: t?.waitingForUser && typeof t.waitingForUser === "object" ? t.waitingForUser : null,
      goalStatus: t?.goalStatus || null,
      turnActions: t?.turnActions || {
        canEdit: role === "user",
        canRedo: role === "model",
        canModify: role === "model",
        canShare: role === "model",
        canListen: role === "model",
      },
    };
  });

  return { turns: cleaned, hasMedia };
}

export function rehydrateCachedTurns(storedTurns = [], { runtime = null, userId = "", slotId = "", cid = "", sharedRead = false, ownerUserId = "", assetStore = undefined } = {}) {
  if (!Array.isArray(storedTurns)) return { turns: [], missingMediaSign: false };
  let missingMediaSign = false;
  const userUploadUrlKeys = collectUserUploadUrlKeysFromTurns(storedTurns);

  const resolvedAssetStore = assetStore === false ? null : assetStore || getUserAssetStore();
  const applyResolvedAssetMeta = (publicItem, meta, { isStub = false } = {}) => {
    const healedName =
      isGenericAttachmentName(publicItem?.name) && meta?.filename && !isGenericAttachmentName(meta.filename)
        ? meta.filename
        : publicItem?.name || meta?.filename || "attachment";
    const healedMime =
      (!publicItem?.mimeType ||
        publicItem.mimeType === "application/octet-stream" ||
        isGenericAttachmentName(publicItem?.name)) &&
      meta?.mimeType
        ? meta.mimeType
        : publicItem?.mimeType || meta?.mimeType || "application/octet-stream";
    const healedSize =
      Number(publicItem?.size) > 0 ? Number(publicItem.size) : (Number(meta?.size) > 0 ? Number(meta.size) : null);
    const base = {
      ...publicItem,
      assetId: meta.assetId,
      name: healedName,
      mimeType: healedMime,
      ...(healedSize !== null ? { size: healedSize } : {}),
      streamUrl: assetStreamUrl(meta.assetId),
    };
    if (isStub) {
      const isExpiredDocUpload =
        String(meta?.source || "").toLowerCase() === "upload" &&
        String(meta?.kind || "file").toLowerCase() === "file";
      return isExpiredDocUpload ? { ...base, assetExpired: true } : base;
    }
    return base;
  };
  const signOne = (item, { slotKind = "media", turnIndex = -1 } = {}) => {
    let upstream = String(item?._upstreamUrl || "").trim();
    const { _upstreamUrl, ...publicItem } = item || {};
    if (slotKind === "media" && upstream) {
      const upKey = canonicalGoogleMediaUrlKey(upstream);
      if (upKey && userUploadUrlKeys.has(upKey)) {
        upstream = "";
      }
    }
    const resolvedItemTurn =
      Number.isInteger(Number(publicItem.turnIndex)) && Number(publicItem.turnIndex) >= 0
        ? Number(publicItem.turnIndex)
        : turnIndex;
    const resolvedItemIdx =
      Number.isInteger(Number(publicItem.itemIndex)) && Number(publicItem.itemIndex) >= 0
        ? Number(publicItem.itemIndex)
        : -1;
    const resolvedKindOrd =
      Number.isInteger(Number(publicItem.kindOrdinal)) && Number(publicItem.kindOrdinal) >= 0
        ? Number(publicItem.kindOrdinal)
        : -1;

    // Server-persisted bytes win over re-signing a possibly-expired
    // upstream URL: assetId directly, (cid, mediaId), or role-scoped coordinate
    // lookup. Byte-less stubs (after 30d/LRU eviction) keep their asset URL so
    // the asset route can transparently re-fetch on demand ("delete as never")
    // or return a clean 410 ATTACHMENT_EXPIRED for non-refetchable uploaded docs.
    if (publicItem.assetId) {
      if (!resolvedAssetStore) {
        return { ...publicItem, streamUrl: assetStreamUrl(publicItem.assetId) };
      }
      const liveById = resolvedAssetStore.getMeta(publicItem.assetId);
      if (liveById) {
        if (matchesSlotKind(liveById, slotKind)) {
          return applyResolvedAssetMeta(publicItem, liveById, { isStub: false });
        }
        delete publicItem.assetId;
      } else {
        try {
          const stub = resolvedAssetStore.getStubMeta?.(publicItem.assetId);
          if (stub) {
            if (matchesSlotKind(stub, slotKind)) {
              return applyResolvedAssetMeta(publicItem, stub, { isStub: true });
            }
            delete publicItem.assetId;
          }
        } catch {}
      }
    }
    if (resolvedAssetStore && cid && publicItem.mediaId) {
      try {
        const meta = resolvedAssetStore.findByMedia({
          cid,
          mediaId: publicItem.mediaId,
          slotId,
          slotKind,
        });
        if (meta && matchesSlotKind(meta, slotKind)) {
          return applyResolvedAssetMeta(publicItem, meta, { isStub: false });
        }
        const stub = resolvedAssetStore.findStubByMedia?.({
          cid,
          mediaId: publicItem.mediaId,
          slotId,
          slotKind,
        });
        if (stub && matchesSlotKind(stub, slotKind)) {
          return applyResolvedAssetMeta(publicItem, stub, { isStub: true });
        }
      } catch {}
    }
    if (
      slotKind === "userAttachment" &&
      resolvedAssetStore &&
      cid &&
      typeof resolvedAssetStore.findUserAttachment === "function"
    ) {
      try {
        const found = resolvedAssetStore.findUserAttachment({
          cid,
          slotId,
          ownerUserId: ownerUserId || "",
          turnIndex: resolvedItemTurn,
          kind: inferAttachmentKind(publicItem),
          kindOrdinal: resolvedKindOrd,
          itemIndex: resolvedItemIdx,
          filename: publicItem.name || publicItem.filename || "",
          mediaId: publicItem.mediaId || "",
          includeStubs: true,
        });
        if (found) {
          return applyResolvedAssetMeta(publicItem, found, { isStub: found.hasBytes === false });
        }
      } catch {}
    } else if (
      slotKind === "media" &&
      resolvedAssetStore &&
      cid &&
      typeof resolvedAssetStore.findGeneratedMedia === "function"
    ) {
      try {
        const found = resolvedAssetStore.findGeneratedMedia({
          cid,
          slotId,
          ownerUserId: ownerUserId || "",
          turnIndex: resolvedItemTurn,
          kind: inferAttachmentKind(publicItem),
          kindOrdinal: resolvedKindOrd,
          itemIndex: resolvedItemIdx,
          mediaId: publicItem.mediaId || "",
          includeStubs: true,
        });
        if (found) {
          return applyResolvedAssetMeta(publicItem, found, { isStub: found.hasBytes === false });
        }
      } catch {}
    }
    if (!upstream || !isAllowedGoogleUrl(upstream)) {
      if (publicItem.kind === "image" || publicItem.kind === "video" || publicItem.kind === "audio") {
        missingMediaSign = true;
      }
      return { ...publicItem, streamUrl: "" };
    }
    if (typeof runtime?.signMediaToken === "function" && userId) {
      try {
        const signed = runtime.signMediaToken(userId, {
          slotId: slotId || runtime.slotId || "",
          url: upstream,
          kind: ["image", "video", "audio", "file"].includes(publicItem.kind) ? publicItem.kind : "image",
          filename: publicItem.filename || publicItem.name || "media",
          mimeType: publicItem.mimeType || "application/octet-stream",
          cid,
          mediaId: publicItem.mediaId || publicItem.fileId || "",
          slotKind,
          ...(resolvedItemTurn >= 0 ? { turnIndex: resolvedItemTurn } : {}),
          ...(resolvedItemIdx >= 0 ? { itemIndex: resolvedItemIdx } : {}),
          ...(resolvedKindOrd >= 0 ? { kindOrdinal: resolvedKindOrd } : {}),
          shared: Boolean(sharedRead),
          ownerUserId: ownerUserId || "",
        });
        const streamUrl = typeof signed === "string" ? signed : String(signed?.streamUrl || "");
        if (streamUrl) {
          return { ...publicItem, streamUrl };
        }
      } catch {}
    }
    missingMediaSign = true;
    return { ...publicItem, streamUrl: "" };
  };

  const signRichCard = (rc) => {
    const thumb = String(rc?.thumbnailUrl || "").trim();
    if (!thumb || !isAllowedGoogleUrl(thumb)) {
      return rc;
    }
    if (typeof runtime?.signMediaToken === "function" && userId) {
      try {
        const signed = runtime.signMediaToken(userId, {
          slotId: slotId || runtime.slotId || "",
          url: thumb,
          kind: "image",
          filename: "thumbnail.jpg",
          mimeType: "image/jpeg",
          slotKind: "richCard",
        });
        const streamUrl = typeof signed === "string" ? signed : String(signed?.streamUrl || "");
        if (streamUrl) {
          return { ...rc, streamThumbnailUrl: streamUrl };
        }
      } catch {}
    }
    return rc;
  };

  const turns = storedTurns.map((t, tIdx) => {
    const resolvedTurnIndex = Number.isInteger(t?.turnIndex) ? t.turnIndex : tIdx;
    const healedFiles = Array.isArray(t?.generatedFiles)
      ? dropSynthesizedCodeFiles(t.generatedFiles).map((gf, gfIdx) =>
          healGeneratedFileMetadata(gf, {
            cid,
            turnIndex: resolvedTurnIndex,
            fileIndex: Number.isInteger(gf?.fileIndex) ? gf.fileIndex : gfIdx,
          })
        )
      : [];
    const mediaKindCounts = new Map();
    const rehydratedMedia = Array.isArray(t?.media)
      ? t.media.map((m, mIdx) => {
          const kind = inferAttachmentKind(m);
          const seqOrd = mediaKindCounts.get(kind) || 0;
          mediaKindCounts.set(kind, seqOrd + 1);
          const kindOrdinal =
            Number.isInteger(Number(m?.kindOrdinal)) && Number(m.kindOrdinal) >= 0
              ? Number(m.kindOrdinal)
              : seqOrd;
          return signOne(
            { itemIndex: mIdx, kindOrdinal, ...m },
            { slotKind: "media", turnIndex: resolvedTurnIndex }
          );
        })
      : [];
    return {
    ...t,
    markdown: stripFileExecutionSource(String(t?.markdown ?? ""), healedFiles),
    media: rehydratedMedia,
    richCards: Array.isArray(t?.richCards) ? t.richCards.map(signRichCard) : [],
    userAttachments: Array.isArray(t?.userAttachments)
      ? t.userAttachments.map((a) => {
          if (a?._upstreamUrl || a?.assetId || (cid && (a?.mediaId || resolvedAssetStore))) {
            return signOne(a, { slotKind: "userAttachment", turnIndex: resolvedTurnIndex });
          }
          const { _upstreamUrl, ...rest } = a || {};
          if (rest.kind === "image" || String(rest.mimeType || "").startsWith("image/")) {
            missingMediaSign = true;
          }
          return { ...rest, streamUrl: "" };
        })
      : [],
    // Strip stale synthesized code chips ("code FILE", code.ppt) from
    // previously cached conversations without an upstream re-sync.
    generatedFiles: healedFiles.map((gf) => {
          if (gf?._upstreamUrl || gf?.assetId || (cid && (gf?.mediaId || gf?.fileId))) {
            const signed = signOne({ ...gf, kind: "file" }, { slotKind: "generatedFile", turnIndex: resolvedTurnIndex });
            const { kind: _kind, ...rest } = signed;
            return { ...rest, mediaId: rest.mediaId || rest.fileId || "" };
          }
          const { _upstreamUrl, ...rest } = gf || {};
          return { ...rest, mediaId: rest.mediaId || rest.fileId || "", streamUrl: "" };
        }),
    };
  });

  return { turns, missingMediaSign };
}

export function buildSearchText(turns = []) {
  if (!Array.isArray(turns)) return "";
  const parts = [];
  for (const t of turns) {
    if (t?.markdown) parts.push(stripFileExecutionSource(String(t.markdown), Array.isArray(t.generatedFiles) ? t.generatedFiles : []));
    if (t?.thinking?.text) parts.push(String(t.thinking.text));
    if (Array.isArray(t?.userAttachments)) {
      for (const a of t.userAttachments) if (a?.name) parts.push(String(a.name));
    }
  }
  return parts.join("\n").slice(0, 200_000);
}

export class LocalTextCacheStore {
  constructor(dbHandle, { enabled = true, nowFn = () => Date.now() } = {}) {
    this.db = dbHandle || null;
    this.enabled = Boolean(enabled && dbHandle && typeof dbHandle.exec === "function");
    this.nowFn = typeof nowFn === "function" ? nowFn : () => Date.now();
    if (this.enabled) {
      this._ensureSchema();
    }
  }

  _ensureSchema() {
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS cached_conversation_lists (
          slot_id TEXT PRIMARY KEY,
          items_json TEXT NOT NULL DEFAULT '[]',
          pinned_json TEXT NOT NULL DEFAULT '[]',
          synced_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cached_conversation_texts (
          slot_id TEXT NOT NULL,
          cid TEXT NOT NULL,
          user_id TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL DEFAULT '',
          turns_json TEXT NOT NULL DEFAULT '[]',
          task_meta_json TEXT NOT NULL DEFAULT '{}',
          has_media INTEGER NOT NULL DEFAULT 0,
          synced_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (slot_id, cid)
        );
        CREATE INDEX IF NOT EXISTS idx_cached_conv_texts_slot_updated
          ON cached_conversation_texts(slot_id, updated_at DESC);
      `);
      // Plain-text search column: turns_json LIKE matched JSON keys
      // ("markdown", "role", ...) causing false positives.
      const cols = this.db.prepare("PRAGMA table_info(cached_conversation_texts)").all();
      if (!cols.some((c) => c.name === "search_text")) {
        this.db.exec("ALTER TABLE cached_conversation_texts ADD COLUMN search_text TEXT NOT NULL DEFAULT ''");
      }
      const stale = this.db
        .prepare("SELECT slot_id, cid, turns_json FROM cached_conversation_texts WHERE search_text = '' LIMIT 500")
        .all();
      const upd = this.db.prepare(
        "UPDATE cached_conversation_texts SET search_text = ? WHERE slot_id = ? AND cid = ?"
      );
      for (const r of stale) {
        try {
          const turns = JSON.parse(r.turns_json || "[]");
          upd.run(buildSearchText(turns), r.slot_id, r.cid);
        } catch {}
      }
    } catch {
      this.enabled = false;
    }
  }

  /** Durable tombstone check (deleted_conversations); works even if cache writes are disabled.
   *  Any-slot: a cid tombstoned on a migration hop is dead everywhere. */
  _isTombstoned(slotId, cid) {
    return isConversationTombstoned(this.db, slotId, cid) ||
           isConversationTombstoned(this.db, "", cid);
  }

  _getTombstonedSet(slotId) {
    const sid = String(slotId ?? "").trim();
    const out = new Set();
    if (!sid || !this.db?.prepare) return out;
    try {
      for (const r of this.db.prepare("SELECT cid FROM deleted_conversations").all()) {
        const c = normalizeCid(r?.cid);
        if (c) out.add(c);
      }
    } catch {}
    return out;
  }

  _buildTitleFallbackMap(slotId) {
    const map = new Map();
    if (!this.enabled) return map;
    const sid = String(slotId ?? "").trim();
    if (!sid) return map;
    try {
      const rows = this.db
        .prepare("SELECT cid, title, turns_json FROM cached_conversation_texts WHERE slot_id = ?")
        .all(sid);
      const tombstoned = this._getTombstonedSet(sid);
      for (const r of rows) {
        const cid = normalizeCid(r?.cid);
        if (!cid || tombstoned.has(cid)) continue;
        const storedTitle = String(r?.title || "").trim();
        if (!isGenericConversationTitle(storedTitle)) {
          map.set(cid, storedTitle);
          continue;
        }
        try {
          const turns = JSON.parse(r?.turns_json || "[]");
          const firstUser = Array.isArray(turns) ? turns.find((t) => t?.role === "user" && String(t?.markdown || "").trim()) : null;
          if (firstUser) {
            map.set(cid, deriveProvisionalTitleFromPrompt(firstUser.markdown));
          }
        } catch {}
      }
    } catch {}
    return map;
  }

  resolveBetterTitle(slotId, cid, candidateTitle = "") {
    const clean = String(candidateTitle ?? "").trim();
    if (!isGenericConversationTitle(clean)) return clean;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!this.enabled || !sid || !normCid) return clean || "New chat";
    if (this._isTombstoned(sid, normCid)) return clean || "New chat";
    try {
      const row = this.db
        .prepare("SELECT title, turns_json FROM cached_conversation_texts WHERE slot_id = ? AND cid = ?")
        .get(sid, normCid);
      if (row) {
        const storedTitle = String(row.title || "").trim();
        if (!isGenericConversationTitle(storedTitle)) return storedTitle;
        try {
          const turns = JSON.parse(row.turns_json || "[]");
          const firstUser = Array.isArray(turns) ? turns.find((t) => t?.role === "user" && String(t?.markdown || "").trim()) : null;
          if (firstUser) return deriveProvisionalTitleFromPrompt(firstUser.markdown);
        } catch {}
      }
    } catch {}
    return clean || "New chat";
  }

  saveConversationList(slotId, { items = [], pinnedItems = [] } = {}) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    if (!sid) return false;
    try {
      const now = this.nowFn();
      const titleFallbacks = this._buildTitleFallbackMap(sid);
      // Also preserve any existing non-generic title in previous cached list
      const prevRow = this.db
        .prepare("SELECT items_json, pinned_json FROM cached_conversation_lists WHERE slot_id = ?")
        .get(sid);
      if (prevRow) {
        try {
          for (const prev of [...JSON.parse(prevRow.items_json || "[]"), ...JSON.parse(prevRow.pinned_json || "[]")]) {
            const pcid = normalizeCid(prev?.cid || prev?.id);
            const ptitle = String(prev?.title || "").trim();
            if (pcid && !isGenericConversationTitle(ptitle) && !titleFallbacks.has(pcid)) {
              titleFallbacks.set(pcid, ptitle);
            }
          }
        } catch {}
      }

      const resolveItemTitle = (it) => {
        const cid = normalizeCid(it?.cid || it?.id);
        const incoming = String(it?.title || "").trim();
        if (!isGenericConversationTitle(incoming)) {
          // Real upstream title arrived from Google: also upgrade cached_conversation_texts title!
          try {
            this.db
              .prepare(
                `UPDATE cached_conversation_texts SET title = ?
                 WHERE slot_id = ? AND cid = ?`
              )
              .run(incoming.slice(0, 200), sid, cid);
          } catch {}
          return incoming.slice(0, 200);
        }
        return String(titleFallbacks.get(cid) || incoming || "New chat").slice(0, 200);
      };

      // NEVER persist ephemeral isGenerating:true into SQLite disk cache;
      // live generating state is always overlaid from in-memory streamJobs / live upstream scrapes!
      const tombstoned = this._getTombstonedSet(sid);
      const safeItems = (Array.isArray(items) ? items : []).filter(
        (it) => !tombstoned.has(normalizeCid(it?.cid || it?.id))
      ).slice(0, 200).map((it, idx) => {
        const isTaskItem =
          String(it?.mode || "").trim().toLowerCase() === "task" ||
          Boolean(it?.hasTask) ||
          /\/agent\//i.test(String(it?.url || ""));
        const itemMode = isTaskItem
          ? "task"
          : String(it?.mode || "").trim().toLowerCase() === "chat"
            ? "chat"
            : "";
        return {
          cid: normalizeCid(it?.cid || it?.id),
          id: normalizeCid(it?.cid || it?.id),
          title: resolveItemTitle(it),
          upstreamRank: idx,
          pinned: Boolean(it?.pinned),
          isGenerating: false,
          hasTask: isTaskItem,
          ...(itemMode ? { mode: itemMode } : {}),
          updatedAt: it?.updatedAt ?? null,
          url: String(it?.url || ""),
          isTemp: false,
        };
      }).filter((it) => it.cid);
      const safePinned = (Array.isArray(pinnedItems) ? pinnedItems : []).filter(
        (it) => !tombstoned.has(normalizeCid(it?.cid || it?.id))
      ).slice(0, 100).map((it, idx) => {
        const isTaskItem =
          String(it?.mode || "").trim().toLowerCase() === "task" ||
          Boolean(it?.hasTask) ||
          /\/agent\//i.test(String(it?.url || ""));
        const itemMode = isTaskItem
          ? "task"
          : String(it?.mode || "").trim().toLowerCase() === "chat"
            ? "chat"
            : "";
        return {
          cid: normalizeCid(it?.cid || it?.id),
          id: normalizeCid(it?.cid || it?.id),
          title: resolveItemTitle(it),
          upstreamRank: idx,
          pinned: true,
          isGenerating: false,
          hasTask: isTaskItem,
          ...(itemMode ? { mode: itemMode } : {}),
          updatedAt: it?.updatedAt ?? null,
          url: String(it?.url || ""),
          isTemp: false,
        };
      }).filter((it) => it.cid);

      this.db
        .prepare(
          `INSERT INTO cached_conversation_lists(slot_id, items_json, pinned_json, synced_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(slot_id) DO UPDATE SET
             items_json = excluded.items_json,
             pinned_json = excluded.pinned_json,
             synced_at = excluded.synced_at`
        )
        .run(sid, JSON.stringify(safeItems), JSON.stringify(safePinned), now);
      return true;
    } catch {
      return false;
    }
  }

  upsertPendingConversation(slotId, cid, { userId = "", prompt = "", title = "", mode = "chat", model = "", userAttachments = [] } = {}) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return false;
    if (this._isTombstoned(sid, normCid)) return false;
    try {
      const now = this.nowFn();
      const normModel = normalizeModelId(model);
      const normMode = normalizeModeId(mode) || "chat";
      const provisional = !isGenericConversationTitle(title)
        ? String(title).trim().slice(0, 200)
        : deriveProvisionalTitleFromPrompt(prompt);

      const list = this.getConversationList(sid) || { items: [], pinnedItems: [] };
      const existingPinned = list.pinnedItems.find((i) => normalizeCid(i?.cid) === normCid);
      const existingItem = list.items.find((i) => normalizeCid(i?.cid) === normCid);
      const existingListIsTask = Boolean(
        existingPinned?.mode === "task" ||
          existingPinned?.hasTask ||
          /\/agent\//i.test(String(existingPinned?.url || "")) ||
          existingItem?.mode === "task" ||
          existingItem?.hasTask ||
          /\/agent\//i.test(String(existingItem?.url || ""))
      );
      const effectivePendingMode = normMode === "task" || existingListIsTask ? "task" : normMode;
      const bestTitle =
        !isGenericConversationTitle(existingPinned?.title)
          ? existingPinned.title
          : !isGenericConversationTitle(existingItem?.title)
            ? existingItem.title
            : provisional;

      if (!existingPinned) {
        const rest = list.items.filter((i) => normalizeCid(i?.cid) !== normCid);
        rest.unshift({
          cid: normCid,
          id: normCid,
          title: bestTitle,
          pinned: false,
          mode: effectivePendingMode,
          hasTask: effectivePendingMode === "task",
          updatedAt: now,
          url:
            effectivePendingMode === "task"
              ? `https://gemini.google.com/agent/${normCid}`
              : `https://gemini.google.com/app/${normCid}`,
          isTemp: false,
        });
        this.saveConversationList(sid, { items: rest, pinnedItems: list.pinnedItems });
      }

      const existingText = this.getRawConversationRecord(sid, normCid);
      if (!existingText || !Array.isArray(existingText.turns) || existingText.turns.length === 0) {
        const userTurn = {
          turnIndex: 0,
          role: "user",
          markdown: String(prompt ?? ""),
          thinking: { title: "", text: "", steps: [], durationSec: null, isThinking: false },
          citations: [],
          richCards: [],
          media: [],
          generatedFiles: [],
          canvases: [],
          userAttachments: Array.isArray(userAttachments) ? userAttachments : [],
          drafts: { activeIndex: 0, totalCount: 1, canSwitch: false },
          feedbackState: "none",
          deepResearchPlan: null,
          actionConfirmation: null,
          interactiveCards: [],
          waitingForUser: null,
          goalStatus: null,
          turnActions: { canEdit: true, canRedo: false, canModify: false, canShare: false, canListen: false },
        };
        this.saveConversationText(sid, normCid, {
          userId,
          title: bestTitle,
          turns: [userTurn],
          model: normModel,
          mode: normMode,
          taskMeta: {},
        });
      } else {
        // Existing conversation: append the in-flight user turn if history
        // does not have it yet, so leaving/returning mid-generation never
        // eats the user's message. Deduped against the tail user turn.
        const turns = [...existingText.turns];
        const promptText = String(prompt ?? "").trim();
        const lastUser = [...turns].reverse().find((x) => x?.role === "user");
        const tail = turns[turns.length - 1];
        const alreadyThere =
          lastUser &&
          String(lastUser.markdown || "").trim() === promptText &&
          (tail === lastUser || tail?.role === "model");
        if (promptText && !alreadyThere) {
          turns.push({
            turnIndex: turns.length,
            role: "user",
            markdown: String(prompt ?? ""),
            thinking: { title: "", text: "", steps: [], durationSec: null, isThinking: false },
            citations: [], richCards: [], media: [], generatedFiles: [], canvases: [],
            userAttachments: Array.isArray(userAttachments) ? userAttachments : [],
            pending: true,
            turnActions: { canEdit: true, canRedo: false, canModify: false, canShare: false, canListen: false },
          });
        }
        this.saveConversationText(sid, normCid, {
          userId: userId || existingText.userId,
          title: bestTitle,
          turns,
          model: normModel || existingText.taskMeta?.model || "",
          mode: normMode,
          taskMeta: {
            ...(existingText.taskMeta || {}),
            mode: normMode,
          },
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  getConversationList(slotId) {
    if (!this.enabled) return null;
    const sid = String(slotId ?? "").trim();
    if (!sid) return null;
    try {
      const row = this.db
        .prepare("SELECT items_json, pinned_json, synced_at FROM cached_conversation_lists WHERE slot_id = ?")
        .get(sid);
      if (!row) return null;
      const rawItems = JSON.parse(row.items_json || "[]");
      const rawPinned = JSON.parse(row.pinned_json || "[]");
      const hasGeneric = [...(Array.isArray(rawItems) ? rawItems : []), ...(Array.isArray(rawPinned) ? rawPinned : [])]
        .some((it) => isGenericConversationTitle(it?.title));
      const fallbacks = hasGeneric ? this._buildTitleFallbackMap(sid) : null;
      const heal = (arr) =>
        (Array.isArray(arr) ? arr : []).map((it, idx) => {
          const cid = normalizeCid(it?.cid || it?.id);
          const nextTitle =
            fallbacks && isGenericConversationTitle(it?.title) && fallbacks.has(cid)
              ? fallbacks.get(cid)
              : it?.title;
          return {
            ...it, title: nextTitle, isGenerating: false,
            upstreamRank: idx,
            upstreamRankSyncedAt: Number(it?.upstreamRankSyncedAt) || Number(row.synced_at || 0),
          };
        });
      const tombstoned = this._getTombstonedSet(sid);
      const notDeleted = (arr) => heal(arr).filter((it) => !tombstoned.has(normalizeCid(it?.cid || it?.id)));
      return {
        items: notDeleted(rawItems),
        pinnedItems: notDeleted(rawPinned),
        nextCursor: null,
        hasMore: false,
        syncedAt: Number(row.synced_at || 0),
        fromLocalTextCache: true,
      };
    } catch {
      return null;
    }
  }

  saveConversationText(
    slotId,
    cid,
    { userId = "", title = "", turns = [], taskMeta = null, model = "", mode = "", mediaUrlMap = null } = {}
  ) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return false;
    if (this._isTombstoned(sid, normCid)) return false;
    try {
      const existingRec = this.getRawConversationRecord(sid, normCid);
      const mergedTurns = existingRec?.turns?.length
        ? mergePreserveGeneratedMedia(
            mergePreserveUserAttachments(turns, existingRec.turns),
            existingRec.turns
          )
        : turns;
      const { turns: safeTurns, hasMedia } = sanitizeTurnsForLocalTextCache(mergedTurns, mediaUrlMap, { cid: normCid });
      const turnsJson = JSON.stringify(safeTurns);
      if (Buffer.byteLength(turnsJson, "utf8") > MAX_CACHED_TEXT_BYTES) {
        return false;
      }
      const hasComputerUse = Boolean(taskMeta?.hasComputerUse || existingRec?.taskMeta?.hasComputerUse);
      const inferredTask =
        hasComputerUse ||
        normalizeModeId(mode) === "task" ||
        normalizeModeId(taskMeta?.mode) === "task" ||
        normalizeModeId(existingRec?.taskMeta?.mode) === "task" ||
        hasTaskTurnSignals(safeTurns, taskMeta);
      const resolvedMode = inferredTask
        ? "task"
        : normalizeModeId(mode || taskMeta?.mode || existingRec?.taskMeta?.mode || "", false);
      let resolvedModel = normalizeModelId(model || taskMeta?.model || existingRec?.taskMeta?.model || "");
      if (resolvedMode === "task" && resolvedModel === "auto") {
        const prevModel = normalizeModelId(existingRec?.taskMeta?.model || "");
        resolvedModel = prevModel && prevModel !== "auto" ? prevModel : "";
      }
      const turnGoalLabel =
        [...safeTurns]
          .reverse()
          .find((t) => t?.role === "model" && t?.goalStatus?.label)?.goalStatus?.label || "";
      const prevPlanStatus = String(existingRec?.taskMeta?.planStatusText || "").trim();
      const incomingPlanStatus = String(taskMeta?.planStatusText || "").trim();
      const resolvedPlanStatus =
        incomingPlanStatus ||
        String(turnGoalLabel || "").trim() ||
        (/complete|done|已完成|完成/i.test(prevPlanStatus) ? prevPlanStatus : "");
      const taskMetaObj = {
        hasComputerUse,
        planStatusText: resolvedPlanStatus,
        pendingConfirmation: Boolean(taskMeta?.pendingConfirmation),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedMode ? { mode: resolvedMode } : {}),
      };
      const taskMetaJson = JSON.stringify(taskMetaObj);
      const now = this.nowFn();
      const safeTitle = String(title || "").trim().slice(0, 200);
      const safeUid = String(userId || "").trim();
      this.db
        .prepare(
          `INSERT INTO cached_conversation_texts(slot_id, cid, user_id, title, turns_json, task_meta_json, has_media, synced_at, updated_at, search_text)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(slot_id, cid) DO UPDATE SET
             user_id = CASE WHEN cached_conversation_texts.user_id <> '' THEN cached_conversation_texts.user_id ELSE excluded.user_id END,
             title = CASE WHEN excluded.title <> '' AND lower(excluded.title) <> 'untitled chat' THEN excluded.title ELSE COALESCE(NULLIF(cached_conversation_texts.title, ''), excluded.title) END,
             turns_json = excluded.turns_json,
             task_meta_json = excluded.task_meta_json,
             has_media = excluded.has_media,
             synced_at = excluded.synced_at,
             updated_at = excluded.updated_at,
             search_text = excluded.search_text`
        )
        .run(sid, normCid, safeUid, safeTitle, turnsJson, taskMetaJson, hasMedia ? 1 : 0, now, now, buildSearchText(safeTurns));
      return true;
    } catch {
      return false;
    }
  }

  markConversationStopped(slotId, cid) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return false;
    if (this._isTombstoned(sid, normCid)) return false;
    try {
      let updatedAny = false;
      let removedPlaceholder = false;
      const rec = this.getRawConversationRecord(sid, normCid);
      if (rec) {
        const isOnlyPendingUserTurn =
          Array.isArray(rec.turns) && rec.turns.length === 1 && rec.turns[0]?.role === "user";
        if (isOnlyPendingUserTurn) {
          // Stopped before any model output arrived: drop the empty 1-turn placeholder so live fetch heals cleanly
          this.db.prepare("DELETE FROM cached_conversation_texts WHERE slot_id = ? AND cid IN (?, ?)").run(sid, normCid, `c_${normCid}`);
          updatedAny = true;
          // Never-completed chat (no logical turns either): also drop it
          // from the cached sidebar list instead of leaving a ghost row.
          try {
            const turnRow = this.db.prepare(
              "SELECT COUNT(*) AS c FROM conversation_turns WHERE local_conv_id IN (?, ?)"
            ).get(normCid, `c_${normCid}`);
            removedPlaceholder = Number(turnRow?.c || 0) === 0;
          } catch { removedPlaceholder = true; }
        } else {
          const prevMeta = rec.taskMeta && typeof rec.taskMeta === "object" ? rec.taskMeta : {};
          const nextMeta = {
            ...prevMeta,
            planStatusText: /complete|done|已完成|完成/i.test(String(prevMeta.planStatusText || ""))
              ? prevMeta.planStatusText
              : "",
            pendingConfirmation: false,
          };
          this.db
            .prepare("UPDATE cached_conversation_texts SET task_meta_json = ?, updated_at = ? WHERE slot_id = ? AND cid = ?")
            .run(JSON.stringify(nextMeta), this.nowFn(), sid, normCid);
          updatedAny = true;
        }
      }
      const list = this.getConversationList(sid);
      if (list) {
        const clearGen = (arr) =>
          (Array.isArray(arr) ? arr : [])
            .filter((it) => !(removedPlaceholder && normalizeCid(it?.cid || it?.id) === normCid))
            .map((it) =>
              normalizeCid(it?.cid || it?.id) === normCid ? { ...it, isGenerating: false } : it
            );
        this.saveConversationList(sid, {
          items: clearGen(list.items),
          pinnedItems: clearGen(list.pinnedItems),
        });
        updatedAny = true;
      }
      return updatedAny;
    } catch {
      return false;
    }
  }

  appendChatTurnText(
    slotId,
    cid,
    {
      userId = "",
      prompt = "",
      modelTurn = null,
      title = "",
      model = "",
      mode = "",
      hasComputerUse = false,
      stopped = false,
      isContinuation = false,
      mediaUrlMap = null,
      userAttachments = [],
    } = {}
  ) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid || !modelTurn) return false;
    if (this._isTombstoned(sid, normCid)) return false;
    try {
      const existing = this.getRawConversationRecord(sid, normCid);
      // Do not truncate older uncached conversations by overwriting with only the latest turn!
      if (isContinuation && (!existing || !Array.isArray(existing.turns) || existing.turns.length === 0)) {
        return false;
      }
      let prevTurns = Array.isArray(existing?.turns) ? [...existing.turns] : [];
      // If upsertPendingConversation already saved the pending user prompt turn at the tail, avoid duplicating it
      const lastPrev = prevTurns.length > 0 ? prevTurns[prevTurns.length - 1] : null;
      let inheritedAttachments = [];
      if (lastPrev && lastPrev.role === "user" && String(lastPrev.markdown || "").trim() === String(prompt ?? "").trim()) {
        inheritedAttachments = Array.isArray(lastPrev.userAttachments) ? lastPrev.userAttachments : [];
        prevTurns.pop();
      }
      const nextUserIdx = prevTurns.length;
      const userTurn = {
        turnIndex: nextUserIdx,
        role: "user",
        markdown: String(prompt ?? ""),
        thinking: { title: "", text: "", steps: [], durationSec: null, isThinking: false },
        citations: [],
        richCards: [],
        media: [],
        generatedFiles: [],
        canvases: [],
        userAttachments: Array.isArray(userAttachments) && userAttachments.length > 0
          ? userAttachments
          : inheritedAttachments,
        drafts: { activeIndex: 0, totalCount: 1, canSwitch: false },
        feedbackState: "none",
        deepResearchPlan: null,
        actionConfirmation: null,
        interactiveCards: [],
        waitingForUser: null,
        goalStatus: null,
        turnActions: { canEdit: true, canRedo: false, canModify: false, canShare: false, canListen: false },
      };
      const normalizedModel = {
        ...modelTurn,
        turnIndex: nextUserIdx + 1,
        role: "model",
      };
      const merged = [...prevTurns, userTurn, normalizedModel];
      const hasTaskSteps = Array.isArray(normalizedModel?.thinking?.steps) && normalizedModel.thinking.steps.length > 0;
      const hasPendingCard =
        normalizedModel?.actionConfirmation?.status === "pending" ||
        (Array.isArray(normalizedModel?.interactiveCards) &&
          normalizedModel.interactiveCards.some((c) => c?.status === "pending" && !c?.nonBlocking)) ||
        Boolean(normalizedModel?.waitingForUser?.active);
      const resolvedHasComputerUse = Boolean(hasComputerUse || existing?.taskMeta?.hasComputerUse);
      const isTask = Boolean(
        mode === "task" ||
          resolvedHasComputerUse ||
          existing?.taskMeta?.mode === "task" ||
          hasTaskSteps ||
          hasPendingCard ||
          hasTaskTurnSignals(merged, existing?.taskMeta)
      );
      const resolvedMode = isTask ? "task" : (normalizeModeId(mode || existing?.taskMeta?.mode || "", false) || "chat");
      let resolvedModel = normalizeModelId(model || existing?.taskMeta?.model || "");
      if (resolvedMode === "task" && resolvedModel === "auto") {
        const prevModel = normalizeModelId(existing?.taskMeta?.model || "");
        resolvedModel = prevModel && prevModel !== "auto" ? prevModel : "";
      }
      const nextPlanLabel = stopped
        ? ""
        : hasPendingCard
          ? normalizedModel?.waitingForUser?.message || normalizedModel?.goalStatus?.label || "Waiting for your input"
          : normalizedModel?.goalStatus?.label || (isTask ? "Complete" : "");
      const nextTaskMeta = isTask
        ? {
            hasComputerUse: resolvedHasComputerUse,
            planStatusText: nextPlanLabel,
            pendingConfirmation: hasPendingCard && !stopped,
            ...(resolvedModel ? { model: resolvedModel } : {}),
            mode: resolvedMode,
          }
        : {
            hasComputerUse: false,
            planStatusText: "",
            pendingConfirmation: false,
            ...(resolvedModel ? { model: resolvedModel } : {}),
            mode: resolvedMode,
          };
      const resolvedTitle = !isGenericConversationTitle(title)
        ? String(title).trim().slice(0, 200)
        : !isGenericConversationTitle(existing?.title)
          ? existing.title
          : deriveProvisionalTitleFromPrompt(prompt);
      const saved = this.saveConversationText(sid, normCid, {
        userId: userId || existing?.userId || "",
        title: resolvedTitle,
        turns: merged,
        taskMeta: nextTaskMeta,
        model: resolvedModel,
        mode: resolvedMode,
        mediaUrlMap,
      });
      // Ensure the conversation immediately exists at the top of cached_conversation_lists with a non-Untitled title
      if (saved) {
        const list = this.getConversationList(sid) || { items: [], pinnedItems: [] };
        const inPinnedIdx = list.pinnedItems.findIndex((i) => normalizeCid(i?.cid) === normCid);
        if (inPinnedIdx >= 0) {
          const prevPinned = list.pinnedItems[inPinnedIdx];
          const nextPinnedTitle = !isGenericConversationTitle(prevPinned?.title) ? prevPinned.title : resolvedTitle;
          const pinnedIsTask =
            resolvedMode === "task" ||
            prevPinned?.mode === "task" ||
            Boolean(prevPinned?.hasTask) ||
            /\/agent\//i.test(String(prevPinned?.url || ""));
          const nextPinnedMode = pinnedIsTask ? "task" : resolvedMode;
          const nextPinned = list.pinnedItems.map((it, idx) =>
            idx === inPinnedIdx
              ? {
                  ...it,
                  title: nextPinnedTitle,
                  mode: nextPinnedMode,
                  hasTask: pinnedIsTask,
                  url: pinnedIsTask
                    ? `https://gemini.google.com/agent/${normCid}`
                    : String(it?.url || `https://gemini.google.com/app/${normCid}`),
                  isGenerating: false,
                  updatedAt: this.nowFn(),
                }
              : it
          );
          this.saveConversationList(sid, { items: list.items, pinnedItems: nextPinned });
        } else {
          const existingListItem = list.items.find((i) => normalizeCid(i?.cid) === normCid);
          const listTitle = !isGenericConversationTitle(existingListItem?.title) ? existingListItem.title : resolvedTitle;
          const itemIsTask =
            resolvedMode === "task" ||
            existingListItem?.mode === "task" ||
            Boolean(existingListItem?.hasTask) ||
            /\/agent\//i.test(String(existingListItem?.url || ""));
          const nextItemMode = itemIsTask ? "task" : resolvedMode;
          const rest = list.items.filter((i) => normalizeCid(i?.cid) !== normCid);
          rest.unshift({
            cid: normCid,
            id: normCid,
            title: listTitle,
            pinned: false,
            mode: nextItemMode,
            hasTask: itemIsTask,
            isGenerating: false,
            updatedAt: this.nowFn(),
            url: itemIsTask
              ? `https://gemini.google.com/agent/${normCid}`
              : `https://gemini.google.com/app/${normCid}`,
            isTemp: false,
          });
          this.saveConversationList(sid, { items: rest, pinnedItems: list.pinnedItems });
        }
      }
      return saved;
    } catch {
      return false;
    }
  }

  getRawConversationRecord(slotId, cid) {
    if (!this.enabled) return null;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return null;
    if (this._isTombstoned(sid, normCid)) return null;
    try {
      const row = this.db
        .prepare(
          "SELECT slot_id, cid, user_id, title, turns_json, task_meta_json, has_media, synced_at, updated_at FROM cached_conversation_texts WHERE slot_id = ? AND cid = ?"
        )
        .get(sid, normCid);
      if (!row) return null;
      return {
        slotId: row.slot_id,
        cid: row.cid,
        userId: row.user_id || "",
        title: row.title || "Gemini",
        turns: JSON.parse(row.turns_json || "[]"),
        taskMeta: JSON.parse(row.task_meta_json || "{}"),
        hasMedia: Boolean(row.has_media),
        syncedAt: Number(row.synced_at || 0),
        updatedAt: Number(row.updated_at || 0),
      };
    } catch {
      return null;
    }
  }

  getConversationForUser(slotId, cid, { userId = "", runtime = null, allowSharedRead = false, isAdmin = false, assetStore = undefined } = {}) {
    const rec = this.getRawConversationRecord(slotId, cid);
    if (!rec || !Array.isArray(rec.turns) || rec.turns.length === 0) return null;
    const uid = String(userId || "").trim();
    if (!isAdmin && !allowSharedRead && rec.userId && uid && rec.userId !== uid) {
      return null;
    }
    const { turns, missingMediaSign } = rehydrateCachedTurns(rec.turns, {
      runtime,
      userId: uid,
      slotId: rec.slotId,
      cid: rec.cid,
      sharedRead: Boolean(allowSharedRead),
      ownerUserId: rec.userId || "",
      ...(assetStore !== undefined ? { assetStore } : {}),
    });
    if (missingMediaSign) {
      // Fall back to live upstream extraction when a media URL was not yet captured for token re-signing
      return null;
    }
    const cachedList = this.getConversationList(slotId);
    const pinned = Boolean(cachedList?.pinnedItems?.some((p) => normalizeCid(p?.cid) === rec.cid));
    const listTitle =
      cachedList?.items?.find((i) => normalizeCid(i?.cid) === rec.cid)?.title ||
      cachedList?.pinnedItems?.find((i) => normalizeCid(i?.cid) === rec.cid)?.title ||
      "";
    const resolvedTitle =
      rec.title && !/^(gemini|untitled chat)$/i.test(rec.title)
        ? rec.title
        : listTitle || rec.title || "Gemini";

    const isTask =
      normalizeModeId(rec.taskMeta?.mode || "", Boolean(rec.taskMeta?.hasComputerUse)) === "task" ||
      hasTaskTurnSignals(turns, rec.taskMeta);
    const cachedMode = isTask ? "task" : normalizeModeId(rec.taskMeta?.mode || "", false);
    let cachedModel = normalizeModelId(rec.taskMeta?.model || "");
    if (cachedMode === "task" && cachedModel === "auto") {
      cachedModel = "";
    }
    return {
      cid: rec.cid,
      slotId: rec.slotId,
      title: resolvedTitle,
      pinned,
      isTemporary: false,
      isUpstreamGenerating: false,
      ...(cachedModel ? { model: cachedModel } : {}),
      ...(cachedMode ? { mode: cachedMode } : {}),
      taskMeta: {
        hasComputerUse: Boolean(rec.taskMeta?.hasComputerUse),
        planStatusText: String(rec.taskMeta?.planStatusText || ""),
        pendingConfirmation: Boolean(rec.taskMeta?.pendingConfirmation),
        ...(cachedModel ? { model: cachedModel } : {}),
        ...(cachedMode ? { mode: cachedMode } : {}),
      },
      turns,
      ownerUserId: rec.userId || "",
      hasMedia: Boolean(rec.hasMedia),
      syncedAt: rec.syncedAt,
      fromLocalTextCache: true,
    };
  }

  updateCachedMediaUrls(slotId, cid, mediaUrlMap) {
    if (!this.enabled || !(mediaUrlMap instanceof Map) || mediaUrlMap.size === 0) return false;
    const rec = this.getRawConversationRecord(slotId, cid);
    if (!rec || !Array.isArray(rec.turns) || rec.turns.length === 0) return false;
    return this.saveConversationText(slotId, cid, {
      userId: rec.userId,
      title: rec.title,
      turns: rec.turns,
      taskMeta: rec.taskMeta,
      mediaUrlMap,
    });
  }

  updateTitle(slotId, cid, title) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    const cleanTitle = String(title ?? "").trim().slice(0, 200);
    if (!sid || !normCid || !cleanTitle) return false;
    if (this._isTombstoned(sid, normCid)) return false;
    try {
      this.db
        .prepare("UPDATE cached_conversation_texts SET title = ?, updated_at = ? WHERE slot_id = ? AND cid = ?")
        .run(cleanTitle, this.nowFn(), sid, normCid);
      const list = this.getConversationList(sid);
      if (list) {
        const patchArr = (arr) => arr.map((it) => (normalizeCid(it?.cid) === normCid ? { ...it, title: cleanTitle } : it));
        this.saveConversationList(sid, {
          items: patchArr(list.items),
          pinnedItems: patchArr(list.pinnedItems),
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  updatePinned(slotId, cid, pinned) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return false;
    if (this._isTombstoned(sid, normCid)) return false;
    try {
      const list = this.getConversationList(sid);
      if (!list) return false;
      const inPinned = list.pinnedItems.find((i) => normalizeCid(i?.cid) === normCid);
      const inItems = list.items.find((i) => normalizeCid(i?.cid) === normCid);
      const target = inPinned || inItems;
      if (!target) return false;
      const restPinned = list.pinnedItems.filter((i) => normalizeCid(i?.cid) !== normCid);
      const restItems = list.items.filter((i) => normalizeCid(i?.cid) !== normCid);
      // Pin/unpin is not a message: never bump to the top of a section.
      // The next upstream sync restores the true chronological rank.
      if (pinned) {
        restPinned.push({ ...target, pinned: true });
      } else {
        restItems.push({ ...target, pinned: false });
      }
      this.saveConversationList(sid, { items: restItems, pinnedItems: restPinned });
      return true;
    } catch {
      return false;
    }
  }

  invalidateConversationText(slotId, cid) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return false;
    try {
      this.db.prepare("DELETE FROM cached_conversation_texts WHERE slot_id = ? AND cid = ?").run(sid, normCid);
      return true;
    } catch {
      return false;
    }
  }

  deleteConversation(slotId, cid) {
    if (!this.enabled) return false;
    const sid = String(slotId ?? "").trim();
    const normCid = normalizeCid(cid);
    if (!sid || !normCid) return false;
    try {
      this.db.prepare("DELETE FROM cached_conversation_texts WHERE slot_id = ? AND cid = ?").run(sid, normCid);
      const list = this.getConversationList(sid);
      if (list) {
        this.saveConversationList(sid, {
          items: list.items.filter((i) => normalizeCid(i?.cid) !== normCid),
          pinnedItems: list.pinnedItems.filter((i) => normalizeCid(i?.cid) !== normCid),
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  getCachedCidsNeedingSync(slotId, candidateCids = [], { staleAfterMs = 15 * 60_000, maxCount = 2 } = {}) {
    if (!this.enabled) return [];
    const sid = String(slotId ?? "").trim();
    if (!sid || !Array.isArray(candidateCids) || candidateCids.length === 0) return [];
    const now = this.nowFn();
    const out = [];
    const tombstoned = this._getTombstonedSet(sid);
    for (const raw of candidateCids) {
      const cid = normalizeCid(raw);
      if (!cid || tombstoned.has(cid)) continue;
      const row = this.db
        .prepare("SELECT title, synced_at, turns_json FROM cached_conversation_texts WHERE slot_id = ? AND cid = ?")
        .get(sid, cid);
      if (
        !row ||
        !row.turns_json ||
        row.turns_json === "[]" ||
        /^untitled chat$/i.test(String(row.title || "").trim()) ||
        now - Number(row.synced_at || 0) >= staleAfterMs
      ) {
        out.push(cid);
        if (out.length >= maxCount) break;
      }
    }
    return out;
  }
}

export function createLocalTextCacheStore(dbHandle, opts = {}) {
  return new LocalTextCacheStore(dbHandle, opts);
}
