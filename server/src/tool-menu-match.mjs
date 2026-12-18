// Pure matching logic for upstream Gemini composer tools (image/video/music/
// research/guided learning). The upstream "+" menu and companion chips vary
// by account language and UI revision: labels may carry a Material icon
// ligature prefix ("photo_library Create image"), a description line
// ("Create image · Describe what you want"), or live only in aria-label.
// Matching must therefore score normalized text+aria, never require the
// label to start the string, and never let an upload entry or another
// tool's entry win. The DOM path in slot-chat-actions.mjs mirrors this
// logic in-page; keep the two in sync.

const ICON_LIGATURES = new Set([
  "imagesmode",
  "photo_library",
  "add_photo_alternate",
  "movie",
  "videocam",
  "smart_display",
  "music_note",
  "library_music",
  "queue_music",
  "travel_explore",
  "menu_book",
  "auto_awesome",
  "close",
  "check",
  "expand_more",
  "arrow_drop_down",
]);

const FILE_NAME_RE = /\.(png|jpe?g|gif|webp|bmp|svg|mp4|mov|mp3|wav|pdf|docx?|xlsx?|pptx?|txt|md|csv|zip)\b/i;

/** Lowercase, collapse whitespace, strip leading icon ligatures. */
export function normalizeToolLabel(raw) {
  let text = String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  // Strip one or two leading Material icon ligature tokens, but never the
  // whole label ("image" alone is a real menu label).
  for (let i = 0; i < 2; i += 1) {
    const space = text.indexOf(" ");
    if (space <= 0) break;
    const head = text.slice(0, space);
    if (!ICON_LIGATURES.has(head)) break;
    const rest = text.slice(space + 1).trim();
    if (!rest) break;
    text = rest;
  }
  return text;
}

function phraseScore(hay, phrase) {
  const p = String(phrase || "").toLowerCase();
  if (!hay || !p) return 0;
  if (hay === p) return 100 + p.length;
  const firstSegment = hay.split(/[·|•\-–—:：]/)[0].trim();
  if (firstSegment === p) return 95 + p.length;
  if (hay.startsWith(`${p} `) || hay.startsWith(`${p}·`)) return 85 + p.length;
  // CJK phrases have no word boundaries; Latin phrases need a boundary so
  // "image" does not match inside another word.
  const isCjk = /[㐀-鿿]/.test(p);
  if (isCjk) return hay.includes(p) ? 70 + p.length : 0;
  const idx = hay.indexOf(p);
  if (idx < 0) return 0;
  const before = idx === 0 ? " " : hay[idx - 1];
  const after = hay[idx + p.length] || " ";
  const boundary = /[\s·|•\-–—:：,，()（）/]/.test(before) && /[\s·|•\-–—:：,，()（）/]/.test(after);
  return boundary ? 60 + p.length : 0;
}

const UPLOAD_PRIMARY_RE = /^(upload|add files?|attach|上传|添加文件|添加附件)/;

/**
 * Score one menu candidate for a tool spec.
 * spec: { id, words: [...phrases], excludeWords?: [...] }
 * otherSpecs: specs of the other tools, for cross-tool guards.
 * Returns 0 when the candidate must not be chosen.
 */
export function scoreToolMenuItem(candidate, spec, otherSpecs = []) {
  if (!candidate || !spec) return 0;
  const dataTool = String(candidate.dataTool || "").toLowerCase();
  if (dataTool && dataTool === spec.id) return 1000;
  const texts = [candidate.text, candidate.aria, candidate.title]
    .map((t) => normalizeToolLabel(t))
    .filter(Boolean);
  if (texts.length === 0) return 0;
  let best = 0;
  for (const hay of texts) {
    if (UPLOAD_PRIMARY_RE.test(hay)) continue;
    let score = 0;
    for (const word of spec.words || []) {
      score = Math.max(score, phraseScore(hay, word));
    }
    if (score === 0) continue;
    // Cross-tool guard: another tool's strong phrase in the same label
    // ("Create video from an image") beats a bare word of this tool.
    for (const other of otherSpecs) {
      if (!other || other.id === spec.id) continue;
      for (const word of other.words || []) {
        if (String(word).length < 4) continue;
        const otherScore = phraseScore(hay, word);
        if (otherScore > score) {
          score = 0;
          break;
        }
      }
      if (score === 0) break;
    }
    best = Math.max(best, score);
  }
  return best;
}

/** Pick the best candidate; returns { candidate, score } or null. */
export function pickToolMenuItem(candidates, spec, otherSpecs = []) {
  let best = null;
  let bestScore = 0;
  for (const candidate of candidates || []) {
    const score = scoreToolMenuItem(candidate, spec, otherSpecs);
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best ? { candidate: best, score: bestScore } : null;
}

/**
 * Does a companion chip prove this tool is active?
 * chip: { text, aria } — aria is the chip's own or its deselect button's
 * aria-label. Attachment chips (file names) never count.
 */
export function chipMatchesTool(chip, spec, otherSpecs = []) {
  if (!chip || !spec) return false;
  const text = normalizeToolLabel(chip.text);
  const aria = normalizeToolLabel(chip.aria);
  if (FILE_NAME_RE.test(text) || FILE_NAME_RE.test(aria)) return false;
  // Deselect/remove/clear/close button naming the tool, either word order
  // ("Deselect Create image" / "Create image, deselect" / 取消选择图片）.
  if (/(deselect|remove|clear|close|取消选择|移除|清除|关闭)/.test(aria)) {
    if ((spec.chipWords || []).some((w) => aria.includes(String(w).toLowerCase()))) return true;
  }
  for (const hay of [text, aria]) {
    if (!hay) continue;
    let score = 0;
    for (const phrase of spec.chipPhrases || []) {
      score = Math.max(score, phraseScore(hay, phrase));
    }
    if (score === 0) continue;
    let beaten = false;
    for (const other of otherSpecs) {
      if (!other || other.id === spec.id) continue;
      for (const phrase of other.chipPhrases || []) {
        if (String(phrase).length < 4) continue;
        if (phraseScore(hay, phrase) > score) {
          beaten = true;
          break;
        }
      }
      if (beaten) break;
    }
    if (!beaten) return true;
  }
  return false;
}
