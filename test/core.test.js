import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  NOTE_FIELDS,
  SOURCE,
  chunkDocument,
  friendlyError,
  mergeSources,
  normalizeAvailability,
  normalizeSource,
  notePayload,
  policyToMode,
  selectContext,
} from '../src/core.js';

// ── inference source ─────────────────────────────────────────────────────

test('normalizeSource accepts the SDK spelling and common aliases', () => {
  assert.equal(normalizeSource('on_device'), SOURCE.ON_DEVICE);
  assert.equal(normalizeSource('ON_DEVICE'), SOURCE.ON_DEVICE);
  assert.equal(normalizeSource('on-device'), SOURCE.ON_DEVICE);
  assert.equal(normalizeSource('device'), SOURCE.ON_DEVICE);
  assert.equal(normalizeSource('in_cloud'), SOURCE.IN_CLOUD);
  assert.equal(normalizeSource('IN_CLOUD'), SOURCE.IN_CLOUD);
  assert.equal(normalizeSource('in-cloud'), SOURCE.IN_CLOUD);
  assert.equal(normalizeSource('cloud'), SOURCE.IN_CLOUD);
  assert.equal(normalizeSource('mixed'), SOURCE.MIXED);
  assert.equal(normalizeSource('error'), SOURCE.ERROR);
});

test('normalizeSource never guesses an unknown value', () => {
  assert.equal(normalizeSource(undefined), SOURCE.UNKNOWN);
  assert.equal(normalizeSource(null), SOURCE.UNKNOWN);
  assert.equal(normalizeSource(''), SOURCE.UNKNOWN);
  assert.equal(normalizeSource('  '), SOURCE.UNKNOWN);
  assert.equal(normalizeSource('quantum'), SOURCE.UNKNOWN);
});

test('mergeSources reports one path when every successful call used it', () => {
  assert.equal(mergeSources([]), SOURCE.UNKNOWN);
  assert.equal(mergeSources(['on_device', 'ON_DEVICE']), SOURCE.ON_DEVICE);
  assert.equal(mergeSources(['in_cloud', 'IN_CLOUD']), SOURCE.IN_CLOUD);
  assert.equal(mergeSources(['on_device', 'in_cloud']), SOURCE.MIXED);
  assert.equal(mergeSources(['on_device', 'in_cloud', 'ON_DEVICE']), SOURCE.MIXED);
});

test('mergeSources ignores failures instead of inventing a mixed path', () => {
  // Regression: a cloud-only run with one failed chunk used to become MIXED.
  assert.equal(mergeSources(['IN_CLOUD', 'ERROR']), SOURCE.IN_CLOUD);
  assert.equal(mergeSources(['ERROR', 'ERROR']), SOURCE.UNKNOWN);
  assert.equal(mergeSources(['ON_DEVICE', 'IN_CLOUD', 'ERROR']), SOURCE.MIXED);
  assert.equal(mergeSources(['unknown', null, 'IN_CLOUD']), SOURCE.IN_CLOUD);
});

// ── device availability ─────────────────────────────────────────────────
test('normalizeAvailability maps current and older Prompt API spellings', () => {
  assert.equal(normalizeAvailability('available'), 'available');
  assert.equal(normalizeAvailability('readily'), 'available');
  assert.equal(normalizeAvailability('downloadable'), 'downloadable');
  assert.equal(normalizeAvailability('after-download'), 'downloadable');
  assert.equal(normalizeAvailability('downloading'), 'downloading');
  assert.equal(normalizeAvailability('unavailable'), 'unavailable');
  assert.equal(normalizeAvailability('no'), 'unavailable');
  assert.equal(normalizeAvailability(undefined), 'unknown');
  assert.equal(normalizeAvailability('something-new'), 'unknown');
});

// ── Remote Config policy ─────────────────────────────────────────────────
test('policyToMode maps every documented policy', () => {
  assert.equal(policyToMode('prefer_on_device'), 'PREFER_ON_DEVICE');
  assert.equal(policyToMode('only_on_device'), 'ONLY_ON_DEVICE');
  assert.equal(policyToMode('prefer_in_cloud'), 'PREFER_IN_CLOUD');
  assert.equal(policyToMode('only_in_cloud'), 'ONLY_IN_CLOUD');
});

test('policyToMode is case and hyphen tolerant', () => {
  assert.equal(policyToMode('PREFER_IN_CLOUD'), 'PREFER_IN_CLOUD');
  assert.equal(policyToMode('cloud-first'), 'PREFER_IN_CLOUD');
  assert.equal(policyToMode('Only On Device'), 'ONLY_ON_DEVICE');
});

test('policyToMode falls back visibly instead of silently choosing device-first', () => {
  assert.equal(policyToMode('nonsense'), 'PREFER_ON_DEVICE');
  assert.equal(policyToMode(''), 'PREFER_ON_DEVICE');
  assert.equal(policyToMode(undefined), 'PREFER_ON_DEVICE');
  assert.equal(policyToMode('nonsense', null), null);
});

// ── chunking ─────────────────────────────────────────────────────────────

test('chunkDocument keeps a short document in one chunk', () => {
  assert.deepEqual(chunkDocument('A short note.', 1800), ['A short note.']);
});

test('chunkDocument normalises CRLF and trims', () => {
  assert.deepEqual(chunkDocument('  line one\r\nline two  ', 1800), ['line one\nline two']);
});

test('chunkDocument returns no chunks for empty input', () => {
  assert.deepEqual(chunkDocument('', 1800), []);
  assert.deepEqual(chunkDocument('   \n\n  ', 1800), []);
  assert.deepEqual(chunkDocument(null, 1800), []);
});

test('chunkDocument respects the chunk size for paragraph text', () => {
  const para = (n) => `Paragraph ${n}. ` + 'A factual sentence with a number 41 and a date 2026. '.repeat(8);
  const doc = [1, 2, 3, 4, 5].map(para).join('\n\n');
  const chunks = chunkDocument(doc, 220);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0);
    assert.ok(chunk.length <= 220, `chunk was ${chunk.length} chars`);
  }
  // No non-whitespace content is lost at a boundary.
  const squash = (s) => s.replace(/\s+/g, '');
  assert.equal(chunks.map(squash).join(''), squash(doc));
});

test('chunkDocument hard-splits an oversized unpunctuated paragraph', () => {
  const doc = 'x'.repeat(250);
  const chunks = chunkDocument(doc, 100);
  assert.deepEqual(
    chunks.map((c) => c.length),
    [100, 100, 50],
  );
});

test('chunkDocument handles invalid chunk sizes without crashing', () => {
  assert.deepEqual(chunkDocument('short', 'not-a-number'), ['short']);
  assert.deepEqual(chunkDocument('short', 0), ['short']);
});

// ── question context ─────────────────────────────────────────────────────

test('selectContext finds the relevant chunk beyond the summarised prefix', () => {
  // Regression: Q&A used to slice to maxChunks, so facts near the end of a
  // long document were silently invisible.
  const chunks = Array.from({ length: 12 }, (_, i) => `Section ${i + 1}. Routine survey notes ${i + 1}.`);
  chunks[11] = 'Final section. The final vault code is ZX-9147. This code is only recorded here.';
  const { indices, context } = selectContext(chunks, 'What is the final vault code?', 4000);
  assert.ok(indices.includes(11), `picked ${indices.join(', ')}`);
  assert.match(context, /ZX-9147/);
});

test('selectContext respects the context budget when a chunk fits', () => {
  const chunks = Array.from({ length: 10 }, (_, i) => `chunk ${i} ` + 'word '.repeat(20));
  const { context } = selectContext(chunks, 'word 3', 250);
  assert.ok(context.length <= 250, `context was ${context.length} chars`);
});

test('selectContext keeps accented words when ranking', () => {
  const chunks = ['Routine notes about weather and detectors.', 'El código de la bóveda es ZX-9147.'];
  const { indices, context } = selectContext(chunks, '¿Cuál es el código de la bóveda?', 38);
  assert.deepEqual(indices, [1]);
  assert.match(context, /ZX-9147/);
});

test('selectContext keeps short acronyms like AI and UK', () => {
  const chunks = ['Routine weather log. We recorded wind and rain.', 'The AI note about the UK says the model is on-device.'];
  const { indices, context } = selectContext(chunks, 'What does the AI note say about the UK?', 45);
  assert.deepEqual(indices, [1]);
  assert.match(context, /on-device/);
});

test('selectContext counts whole words, not substrings', () => {
  const chunks = ['Heavy rain all night.', 'The AI model answered.'];
  const { indices } = selectContext(chunks, 'What did the AI say?', 30);
  assert.deepEqual(indices, [1]);
});

test('selectContext keeps decimal and single-digit number terms', () => {
  const chunks = ['General survey notes with no measurements.', 'Air temperature was 9.1 C at dusk.'];
  const { indices } = selectContext(chunks, 'What was the temperature at 9.1 C?', 40);
  assert.deepEqual(indices, [1]);
});

test('selectContext falls back to the first chunks when the question has no terms', () => {
  const chunks = ['alpha', 'beta', 'gamma'];
  const { indices } = selectContext(chunks, 'what is it?', 100);
  assert.deepEqual(indices, [0, 1, 2]);
});

test('selectContext returns nothing for an empty document', () => {
  assert.deepEqual(selectContext([], 'anything', 4000), { context: '', indices: [] });
});

// ── Firestore payload ────────────────────────────────────────────────────

test('notePayload returns exactly the documented fields', () => {
  const payload = notePayload({ title: 't', text: 'x', summary: 's', source: 'IN_CLOUD' });
  const expected = NOTE_FIELDS.filter((f) => f !== 'createdAt' && f !== 'updatedAt');
  assert.deepEqual(Object.keys(payload), expected);
});

test('notePayload normalises and bounds every field', () => {
  const payload = notePayload({
    title: 'x'.repeat(200),
    text: 'y'.repeat(210000),
    summary: 'z'.repeat(25000),
    question: 'q'.repeat(600),
    answer: 'a'.repeat(6000),
    source: 'in_cloud',
    answerSource: 'on_device',
    latencyMs: 9999999,
    chunks: 0,
    partial: 1,
  });
  assert.equal(payload.title.length, 120);
  assert.equal(payload.text.length, 200000);
  assert.equal(payload.summary.length, 20000);
  assert.equal(payload.question.length, 500);
  assert.equal(payload.answer.length, 5000);
  assert.equal(payload.source, SOURCE.IN_CLOUD);
  assert.equal(payload.answerSource, SOURCE.ON_DEVICE);
  assert.equal(payload.latencyMs, 600000);
  assert.equal(payload.chunks, 1);
  assert.equal(payload.partial, true);
});

test('notePayload defaults an unknown source and missing answer path honestly', () => {
  const payload = notePayload({ text: 'hello' });
  assert.equal(payload.title, 'Untitled document');
  assert.equal(payload.source, SOURCE.UNKNOWN);
  assert.equal(payload.answerSource, '');
  assert.equal(payload.latencyMs, 0);
  assert.equal(payload.chunks, 1);
  assert.equal(payload.partial, false);
});

test('firestore.rules allows exactly the fields the client writes', () => {
  const rules = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
  for (const field of NOTE_FIELDS) {
    assert.match(rules, new RegExp(`'${field}'`), `rules missing ${field}`);
  }
});

// ── errors ───────────────────────────────────────────────────────────────

test('friendlyError explains the on-device-only failure', () => {
  const message = friendlyError({ code: 'AI/api-not-enabled', message: 'Local LanguageModel API not available' });
  assert.match(message, /on-device model is not available/i);
});

test('friendlyError explains network failures without leaking the endpoint', () => {
  const message = friendlyError({
    message:
      'AI: Error fetching from https://firebasevertexai.googleapis.com/v1beta/projects/x/models/y:generateContent: Failed to fetch (AI/error)',
  });
  assert.match(message, /could not reach gemini/i);
  assert.doesNotMatch(message, /https?:\/\//);
});

test('friendlyError maps quota and App Check failures', () => {
  assert.match(friendlyError({ code: 'AI/quota-exceeded' }), /rate-limited/i);
  assert.match(friendlyError({ message: '401 App Check token is invalid' }), /App Check|permissions/i);
});

test('friendlyError trims an unknown message and strips URLs', () => {
  const message = friendlyError({
    message: 'Something odd happened at https://example.com/secret\nsecond line',
  });
  assert.equal(message, 'Something odd happened at [endpoint]');
  assert.ok(message.length <= 240);
});
