// Pure helpers shared by the AI layer and the UI.
//
// This module has no Firebase or DOM imports on purpose: every function here is
// deterministic and covered by `npm test` (Node's built-in test runner).

// ── inference source normalisation ────────────────────────────────────────
// The JS SDK reports `on_device` / `in_cloud` (lowercase). Accept the enum's
// exact spelling plus a few harmless aliases, but never let an unrecognised
// value masquerade as a real path: unknown stays unknown.
export const SOURCE = Object.freeze({
  ON_DEVICE: 'ON_DEVICE',
  IN_CLOUD: 'IN_CLOUD',
  MIXED: 'MIXED',
  ERROR: 'ERROR',
  UNKNOWN: 'UNKNOWN',
});

export function normalizeSource(value) {
  if (value == null) return SOURCE.UNKNOWN;
  const raw = String(value).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!raw) return SOURCE.UNKNOWN;
  if (['on_device', 'ondevice', 'device', 'local'].includes(raw)) return SOURCE.ON_DEVICE;
  if (['in_cloud', 'incloud', 'cloud', 'remote'].includes(raw)) return SOURCE.IN_CLOUD;
  if (['mixed', 'mixed_paths', 'mixed_path'].includes(raw)) return SOURCE.MIXED;
  if (['error', 'failed', 'failure'].includes(raw)) return SOURCE.ERROR;
  return SOURCE.UNKNOWN;
}

// A document can be summarised by several calls. `MIXED` means at least one
// call succeeded on-device and at least one succeeded in the cloud. Failed
// calls are NOT a path: they are counted and labelled separately, otherwise a
// cloud-only run with one failed chunk would falsely claim "mixed paths".
export function mergeSources(sources) {
  const paths = new Set();
  for (const source of sources || []) {
    const normalised = normalizeSource(source);
    if (normalised === SOURCE.ON_DEVICE || normalised === SOURCE.IN_CLOUD) {
      paths.add(normalised);
    }
  }
  if (paths.size === 0) return SOURCE.UNKNOWN;
  if (paths.size === 1) return [...paths][0];
  return SOURCE.MIXED;
}

// ── device availability ──────────────────────────────────────────────────
// Chrome's Prompt API has used more than one spelling for the same state
// (`readily`/`available`, `after-download`/`downloadable`). Normalise before
// deciding whether the UI should promise an on-device path.
export function normalizeAvailability(value) {
  const raw = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['available', 'readily', 'ready'].includes(raw)) return 'available';
  if (['downloadable', 'after_download', 'download_needed', 'needs_download'].includes(raw)) {
    return 'downloadable';
  }
  if (['downloading', 'download_in_progress'].includes(raw)) return 'downloading';
  if (['unavailable', 'no', 'not_available', 'absent'].includes(raw)) return 'unavailable';
  return 'unknown';
}

// ── Remote Config policy → UI mode ────────────────────────────────────────
// Remote Config is data, not code. Map every documented value (case and
// hyphen tolerant) instead of silently treating everything except
// `prefer_in_cloud` as device-first.
const POLICY_MODES = Object.freeze({
  prefer_on_device: 'PREFER_ON_DEVICE',
  on_device_first: 'PREFER_ON_DEVICE',
  device_first: 'PREFER_ON_DEVICE',
  only_on_device: 'ONLY_ON_DEVICE',
  on_device_only: 'ONLY_ON_DEVICE',
  device_only: 'ONLY_ON_DEVICE',
  prefer_in_cloud: 'PREFER_IN_CLOUD',
  cloud_first: 'PREFER_IN_CLOUD',
  only_in_cloud: 'ONLY_IN_CLOUD',
  cloud_only: 'ONLY_IN_CLOUD',
});

export function policyToMode(policy, fallback = 'PREFER_ON_DEVICE') {
  const raw = String(policy || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return POLICY_MODES[raw] || fallback;
}

// ── chunking ───────────────────────────────────────────────────────────────
// Character-based on purpose: token counts differ between on-device and cloud
// models, and countTokens() is not supported by hybrid inference.
export function chunkDocument(text, chunkSize) {
  const size = Math.max(1, Math.floor(Number(chunkSize) || 1800));
  const clean = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= size) return [clean];

  const paragraphs = clean.split(/\n{2,}/);
  const chunks = [];
  let current = '';

  const push = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };

  for (const para of paragraphs) {
    if (para.length > size) {
      // Split an oversized paragraph on sentence boundaries, then hard-split.
      const sentences = para.match(/[^.!?]+[.!?]+|\S[^.!?]*$/g) || [para];
      for (const sentence of sentences) {
        if ((current + sentence).length > size) push();
        if (sentence.length > size) {
          for (let i = 0; i < sentence.length; i += size) {
            chunks.push(sentence.slice(i, i + size).trim());
          }
        } else {
          current += sentence;
        }
      }
      continue;
    }
    if ((current + '\n\n' + para).length > size) push();
    current += (current ? '\n\n' : '') + para;
  }
  push();
  return chunks.filter(Boolean);
}

// ── lexical grounding for questions ───────────────────────────────────────
// Cheap term-frequency ranking — no embeddings, no extra cost. The caller
// ranks ALL chunks, not just the summarised prefix.
const STOPWORDS = new Set(
  'the a an and or but of to in on for with about from by is are was were be been it its this that these those as at into than then so if not no do does did can could should would will what when where which who whom why how many much'.split(
    ' ',
  ),
);

function scoreChunk(chunk, terms) {
  // Exact word counts, not substring counts: "ai" must not match "rain".
  const counts = new Map();
  for (const word of chunk.toLowerCase().split(/[^\p{L}\p{N}']+/u)) {
    if (!word) continue;
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  let score = 0;
  for (const term of terms) score += counts.get(term) || 0;
  return score;
}

export function selectContext(chunks, question, budget) {
  const limit = Math.max(1, Math.floor(Number(budget) || 4000));
  const terms = String(question || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .filter((t) => (t.length > 1 || /^\d$/.test(t)) && !STOPWORDS.has(t));

  const ranked = (chunks || [])
    .map((chunk, index) => ({ chunk: String(chunk), index, score: terms.length ? scoreChunk(chunk, terms) : 0 }))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const picked = [];
  let used = 0;
  for (const item of ranked) {
    if (used + item.chunk.length > limit && picked.length) break;
    picked.push(item);
    used += item.chunk.length;
    if (used >= limit) break;
  }
  picked.sort((a, b) => a.index - b.index);
  return { context: picked.map((p) => p.chunk).join('\n\n'), indices: picked.map((p) => p.index) };
}

// ── Firestore note payload ───────────────────────────────────────────────
// Keep the client payload and firestore.rules in sync. Bounds here are the
// same bounds the rules enforce, so a save cannot fail because the UI sent a
// field the rules do not allow.
export const NOTE_FIELDS = Object.freeze([
  'title',
  'text',
  'summary',
  'question',
  'answer',
  'source',
  'answerSource',
  'latencyMs',
  'chunks',
  'partial',
  'createdAt',
  'updatedAt',
]);

export function notePayload(note) {
  return {
    title: String(note?.title || 'Untitled document').slice(0, 120),
    text: String(note?.text || '').slice(0, 200000),
    summary: String(note?.summary || '').slice(0, 20000),
    question: String(note?.question || '').slice(0, 500),
    answer: String(note?.answer || '').slice(0, 5000),
    source: normalizeSource(note?.source),
    answerSource: note?.answerSource ? normalizeSource(note.answerSource) : '',
    latencyMs: Math.max(0, Math.min(600000, Math.round(Number(note?.latencyMs) || 0))),
    chunks: Math.max(1, Math.min(100, Math.floor(Number(note?.chunks) || 1))),
    partial: Boolean(note?.partial),
  };
}

// ── errors ────────────────────────────────────────────────────────────────
// Keep raw SDK errors in the debug log, but never show a raw endpoint or a
// stack trace as the user-facing message.
export function friendlyError(err) {
  const code = String(err?.code || '').toLowerCase();
  const raw = String(err?.message || err || '');
  if (
    code.includes('api-not-enabled') ||
    /language ?model api not available|not available in this environment|no.*on-device model/i.test(raw)
  ) {
    return 'The on-device model is not available in this browser. Choose “Prefer on-device → cloud” or “Cloud only”, or use Chrome desktop with Gemini Nano.';
  }
  if (code.includes('quota') || /quota|rate limit|resource_exhausted|429/i.test(raw)) {
    return 'Gemini is rate-limited right now. Wait a moment and try again.';
  }
  if (code.includes('permission') || /app check|permission|unauthenticated|unauthori[sz]ed|\b401\b|\b403\b/i.test(raw)) {
    return 'Firebase rejected the request (App Check or permissions). Reload the page and try again.';
  }
  if (/failed to fetch|network|offline|err_internet|unavailable|load failed/i.test(raw)) {
    return 'Could not reach Gemini. Check your connection and try again.';
  }
  const cleaned = raw
    .replace(/https?:\/\/\S+/g, '[endpoint]')
    .split('\n')[0]
    .trim()
    .slice(0, 240);
  return cleaned || 'The request failed.';
}
