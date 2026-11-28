// Hybrid inference layer.
//
// One GenerativeModel per inference mode. `PREFER_ON_DEVICE` asks Chrome for a
// Gemini Nano session and transparently falls back to the cloud-hosted model
// when the device has none (or the document exceeds the ~9,216-token on-device
// window). `response.inferenceSource` reports which path actually answered.
//
// Source aggregation and chunking live in ./core.js so they can be tested
// without a browser or a Firebase project.

import { getAI, getGenerativeModel, GoogleAIBackend, InferenceMode } from 'firebase/ai';
import { app } from './firebase.js';
import {
  SOURCE,
  chunkDocument,
  mergeSources,
  normalizeSource,
  selectContext,
} from './core.js';

const ai = getAI(app, { backend: new GoogleAIBackend() });

export const MODES = {
  PREFER_ON_DEVICE: InferenceMode.PREFER_ON_DEVICE,
  ONLY_ON_DEVICE: InferenceMode.ONLY_ON_DEVICE,
  PREFER_IN_CLOUD: InferenceMode.PREFER_IN_CLOUD,
  ONLY_IN_CLOUD: InferenceMode.ONLY_IN_CLOUD,
};

const CLOUD_MODEL = 'gemini-3.5-flash-lite';
const ON_DEVICE_TOKEN_BUDGET = 9216; // documented on-device limit

export function buildModel(mode, { temperature = 0.4 } = {}) {
  return getGenerativeModel(ai, {
    mode,
    inCloudParams: {
      model: CLOUD_MODEL,
      generationConfig: { temperature, maxOutputTokens: 700 },
    },
    onDeviceParams: {
      createOptions: {
        expectedInputs: [{ type: 'text', languages: ['en'] }],
        expectedOutputs: [{ type: 'text', languages: ['en'] }],
        initialPrompts: [
          {
            role: 'system',
            content: [
              {
                type: 'text',
                value:
                  'You are Hybrid Scribe, a concise research assistant. Answer only from the provided document. Never invent names, numbers or dates.',
              },
            ],
          },
        ],
      },
    },
  });
}

// Chrome requires a user gesture before a Prompt API session can be created.
// Fire-and-forget for the PREFER_* modes: the request falls back to cloud while
// the model downloads. `ONLY_ON_DEVICE` awaits instead, so failures surface.
export async function warmDeviceModel(model, onProgress) {
  if (!model.initializeDeviceModel) return;
  const p = model.initializeDeviceModel((progress) => onProgress?.(progress));
  return p;
}

function shouldWarmDevice(mode) {
  // `ONLY_IN_CLOUD` must not warm or download the device model from our side:
  // no prompt, no download, no local session.
  return mode !== InferenceMode.ONLY_IN_CLOUD;
}

// PREFER_* modes warm the device in the background so the first request can
// fall back to cloud while a model downloads. ONLY_ON_DEVICE awaits the
// initialization instead: a missing model must fail loudly, and a machine that
// has the model must actually use it rather than racing the first request.
async function prepareDevice(model, mode, onProgress) {
  if (!shouldWarmDevice(mode)) return;
  if (mode === InferenceMode.ONLY_ON_DEVICE) {
    await warmDeviceModel(model, (progress) => {
      const pct = Math.max(0, Math.min(100, Math.round((Number(progress) || 0) * 100)));
      onProgress?.({
        phase: 'device',
        done: pct,
        total: 100,
        label: `Preparing the on-device model ${pct}%`,
      });
    });
    return;
  }
  warmDeviceModel(model).catch(() => {});
}

async function runOnce(model, prompt, label = 'call') {
  const started = performance.now();
  const result = await model.generateContent(prompt);
  const response = result.response;
  const latencyMs = Math.round(performance.now() - started);
  // The SDK reports 'on_device' | 'in_cloud' (lowercase); normalise for the UI.
  // An unrecognised value stays UNKNOWN rather than being guessed.
  const source = normalizeSource(response.inferenceSource);
  const text = response.text().trim();
  if (!text) {
    throw new Error('The model returned an empty response.');
  }
  if (source === SOURCE.UNKNOWN && response.inferenceSource != null) {
    console.debug(`[ai] ${label}: unrecognised inferenceSource=${String(response.inferenceSource)}`);
  }
  console.debug(`[ai] ${label}: ${source} in ${latencyMs}ms (${text.length} chars)`);
  return { text, source, latencyMs };
}

// ── higher-level operations ────────────────────────────────────────────────
export async function summarizeDocument({ text, mode, chunkSize, maxChunks, style = 'bullets', onProgress }) {
  const allChunks = chunkDocument(text, chunkSize);
  if (allChunks.length === 0) {
    const err = new Error('The document is empty.');
    err.code = 'hybrid/empty-document';
    throw err;
  }

  const chunkLimit = Math.max(1, Math.floor(Number(maxChunks) || 6));
  const truncated = allChunks.length > chunkLimit;
  const chunks = allChunks.slice(0, chunkLimit);
  const model = buildModel(mode, { temperature: 0.35 });
  const started = performance.now();

  // Kick off the device model download without blocking the first request in
  // hybrid modes. ONLY_ON_DEVICE awaits it and fails loudly if it cannot.
  await prepareDevice(model, mode, onProgress);

  const calls = [];
  const summaries = new Map();
  let firstError = null;

  for (let i = 0; i < chunks.length; i += 1) {
    onProgress?.({
      phase: 'map',
      done: i,
      total: chunks.length + (chunks.length > 1 ? 1 : 0),
      label: `Summarising part ${i + 1} of ${chunks.length}`,
    });
    const prompt =
      `Summarise this part of a document in 3-5 short ${style === 'prose' ? 'sentences' : 'bullet points'}. ` +
      `Keep every name, number, date and conclusion. Reply with the summary only.\n\n` +
      `PART ${i + 1}/${chunks.length}\n${chunks[i]}`;
    try {
      const out = await runOnce(model, prompt, `map ${i + 1}/${chunks.length}`);
      calls.push({ ...out, phase: 'map' });
      summaries.set(i, out.text);
    } catch (err) {
      calls.push({
        source: SOURCE.ERROR,
        latencyMs: 0,
        text: '',
        phase: 'map',
        error: String(err?.message || err),
        errorCode: err?.code || '',
      });
      if (!firstError) firstError = err;
    }
  }

  const mapFailures = chunks.length - summaries.size;
  if (summaries.size === 0) {
    const err = new Error(firstError?.message || 'All inference calls failed');
    err.code = firstError?.code || 'hybrid/all-failed';
    err.cause = firstError;
    throw err;
  }

  const successful = [...summaries.entries()].sort((a, b) => a[0] - b[0]);
  let finalText;
  let reduceFailed = false;

  if (successful.length === 1) {
    // One part is already a complete summary of the part that worked; calling
    // the reduce model again would only add latency and cost.
    finalText = successful[0][1];
  } else {
    onProgress?.({
      phase: 'reduce',
      done: chunks.length,
      total: chunks.length + 1,
      label: 'Merging summaries',
    });
    const reducePrompt =
      `Merge these partial summaries into one set of at most 8 ${style === 'prose' ? 'sentences' : 'bullet points'}. ` +
      `Remove duplicates, keep all names, numbers and dates, and note any disagreement between parts. ` +
      `Reply with the merged summary only.\n\n${successful
        .map(([i, s]) => `PART ${i + 1}/${chunks.length}:\n${s}`)
        .join('\n\n')}`;
    try {
      const reduced = await runOnce(model, reducePrompt, 'reduce');
      calls.push({ ...reduced, phase: 'reduce' });
      finalText = reduced.text;
    } catch (err) {
      reduceFailed = true;
      calls.push({
        source: SOURCE.ERROR,
        latencyMs: 0,
        text: '',
        phase: 'reduce',
        error: String(err?.message || err),
        errorCode: err?.code || '',
      });
      // Degrade honestly: keep the successful part summaries instead of
      // silently pretending the merge succeeded.
      finalText = successful.map(([, s]) => s).join('\n\n');
    }
  }

  const totalLatency = Math.round(performance.now() - started);
  const failedCalls = calls.filter((c) => c.source === SOURCE.ERROR).length;
  return {
    summary: finalText,
    source: mergeSources(calls.map((c) => c.source)),
    perCall: calls.map((c) => ({
      source: c.source,
      latencyMs: c.latencyMs,
      phase: c.phase,
      error: c.error,
    })),
    latencyMs: totalLatency,
    chunks: chunks.length,
    totalChunks: allChunks.length,
    truncated,
    requestedMode: mode,
    failedCalls,
    mapFailures,
    reduceFailed,
    partial: failedCalls > 0,
  };
}

export async function askQuestion({ text, question, mode, chunkSize, contextChars, onProgress }) {
  const allChunks = chunkDocument(text, chunkSize);
  if (allChunks.length === 0) {
    const err = new Error('The document is empty.');
    err.code = 'hybrid/empty-document';
    throw err;
  }

  // Rank ALL chunks, not just the summarised prefix: a question about the end
  // of a long document must still find its excerpt. The context budget keeps
  // the request bounded.
  const { context, indices } = selectContext(allChunks, question, contextChars);
  const model = buildModel(mode, { temperature: 0.2 });
  await prepareDevice(model, mode, onProgress);
  onProgress?.({ phase: 'ask', done: 0, total: 1, label: 'Answering from the document' });

  const prompt =
    `Answer the question using only the document excerpts below. ` +
    `If the answer is not in them, say "The document does not say." ` +
    `Quote numbers and names exactly and keep the answer under 120 words.\n\n` +
    `QUESTION: ${question}\n\nEXCERPTS:\n${context}`;

  const out = await runOnce(model, prompt, 'ask');
  return { ...out, usedChunks: indices, totalChunks: allChunks.length };
}

export { ON_DEVICE_TOKEN_BUDGET, CLOUD_MODEL, chunkDocument, mergeSources, normalizeSource, selectContext };
