/**
 * Language resolution + utterance chunking for browser Web Speech APIs.
 * The UI copy is English, but dictation/read-aloud must follow the user:
 * recognition follows the browser/UI language, TTS follows the reply text.
 */

function cleanLang(value) {
  const raw = String(value ?? "").trim();
  return /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/.test(raw) ? raw.replace(/_/g, "-") : "";
}

/** Best-effort script-based language detection for TTS text. Returns "" when unsure. */
export function detectTextLanguage(text = "") {
  const sample = String(text ?? "").slice(0, 4000);
  if (!sample.trim()) return "";
  const count = (re) => (sample.match(re) || []).length;
  const kana = count(/[\u3040-\u30ff]/g);
  const hangul = count(/[\uac00-\ud7af]/g);
  const han = count(/[\u4e00-\u9fff]/g);
  const cyrillic = count(/[\u0400-\u04ff]/g);
  const arabic = count(/[\u0600-\u06ff]/g);
  const hebrew = count(/[\u0590-\u05ff]/g);
  const thai = count(/[\u0e00-\u0e7f]/g);
  const latin = count(/[A-Za-z]/g);
  const ranked = [
    [kana, "ja-JP"],
    [hangul, "ko-KR"],
    [han, "zh-CN"],
    [cyrillic, "ru-RU"],
    [arabic, "ar-SA"],
    [hebrew, "he-IL"],
    [thai, "th-TH"],
  ].sort((a, b) => b[0] - a[0]);
  // A handful of CJK chars in an otherwise Latin reply should not flip the voice.
  if (ranked[0][0] >= 4 && ranked[0][0] * 3 >= latin) return ranked[0][1];
  if (ranked[0][0] > 0 && latin === 0) return ranked[0][1];
  return "";
}

function browserLanguage({ win = null, doc = null, navigatorLanguage = "" } = {}) {
  return (
    cleanLang(navigatorLanguage) ||
    cleanLang(win?.navigator?.language) ||
    cleanLang(globalThis.navigator?.language) ||
    cleanLang(doc?.documentElement?.lang) ||
    cleanLang(globalThis.document?.documentElement?.lang)
  );
}

/** Language for speech recognition: the speaker's browser/UI language, never hardcoded. */
export function resolveRecognitionLanguage(options = {}) {
  return browserLanguage(options);
}

/** Language for TTS: explicit override, else the text's language, else the browser's. */
export function resolveSpeechLanguage({ text = "", lang = "", ...rest } = {}) {
  return cleanLang(lang) || detectTextLanguage(text) || browserLanguage(rest);
}

export const TTS_MAX_CHUNK_CHARS = 180;

/**
 * Split long text into sentence-sized chunks. Chrome truncates/stops on a
 * single very long utterance; queued short utterances play to the end.
 */
export function chunkSpeakableText(text = "", maxChars = TTS_MAX_CHUNK_CHARS) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const limit = Math.max(40, Math.floor(Number(maxChars) || TTS_MAX_CHUNK_CHARS));
  if (clean.length <= limit) return [clean];

  const sentences = clean.match(/[^.!?。！？…]+[.!?。！？…]+["'”’)]*\s*|[^.!?。！？…]+$/g) || [clean];
  const chunks = [];
  let current = "";
  const pushHardSplit = (piece) => {
    let rest = piece.trim();
    while (rest.length > limit) {
      let cut = rest.lastIndexOf(" ", limit);
      if (cut < limit * 0.4) cut = limit;
      chunks.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    return rest;
  };
  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if (sentence.length > limit) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      current = pushHardSplit(sentence);
      continue;
    }
    if (current && current.length + 1 + sentence.length > limit) {
      chunks.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks.filter(Boolean);
}
