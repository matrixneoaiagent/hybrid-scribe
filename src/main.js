// Hybrid Scribe — UI wiring.
//
// Flow: App Check → anonymous Auth → Remote Config → device probe → user action
// → AI Logic hybrid call → badge + latency → optional Firestore save.

import { appCheckStatus, signIn, loadRemoteConfig } from './firebase.js';
import { summarizeDocument, askQuestion, MODES, CLOUD_MODEL, ON_DEVICE_TOKEN_BUDGET } from './ai.js';
import { saveNote, watchNotes, removeNote } from './notes.js';
import { friendlyError, normalizeAvailability, normalizeSource, policyToMode } from './core.js';

const $ = (id) => document.getElementById(id);

const el = {
  authChip: $('auth-chip'),
  authLabel: $('auth-label'),
  authState: $('auth-state'),
  docTitle: $('doc-title'),
  docText: $('doc-text'),
  docStats: $('doc-stats'),
  loadExample: $('load-example'),
  dropzone: $('dropzone'),
  fileInput: $('file-input'),
  dropHint: $('drop-hint'),
  mode: $('mode'),
  run: $('run'),
  policyLine: $('policy-line'),
  progress: $('progress'),
  progressBar: $('progress').firstElementChild,
  composeStatus: $('compose-status'),
  resultCard: $('result-card'),
  summaryBadge: $('summary-badge'),
  summaryLatency: $('summary-latency'),
  summaryPath: $('summary-path'),
  summaryBody: $('summary-body'),
  save: $('save'),
  question: $('question'),
  ask: $('ask'),
  answer: $('answer'),
  answerBadge: $('answer-badge'),
  answerLatency: $('answer-latency'),
  answerText: $('answer-text'),
  answerEmpty: $('answer-empty'),
  deviceState: $('device-state'),
  promptApi: $('prompt-api'),
  appcheckState: $('appcheck-state'),
  downloadModel: $('download-model'),
  deviceNote: $('device-note'),
  rcChunk: $('rc-chunk'),
  rcMax: $('rc-max'),
  rcPolicy: $('rc-policy'),
  rcQa: $('rc-qa'),
  rcMeta: $('rc-meta'),
  notesList: $('notes-list'),
  notesCount: $('notes-count'),
  notesEmpty: $('notes-empty'),
  debugCard: $('debug-card'),
  forceDevice: $('force-device'),
  debugLog: $('debug-log'),
  footerBuild: $('footer-build'),
};

const state = {
  user: null,
  config: null,
  last: null, // { title, text, summary, source, answerSource, latencyMs, chunks, question, answer }
  busy: false,
  forceDevice: false,
  appCheck: 'not initialised',
  authError: null,
  device: { promptApi: null, availability: 'unknown', note: '' },
};

const params = new URLSearchParams(location.search);
const debugMode = params.get('debug') === '1' || params.has('force-device') || params.has('force');
state.forceDevice = params.get('force-device') === '1' || params.get('force') === 'on-device';

// Keep the direct Prompt API calls consistent with the model the SDK uses:
// text in, text out, English. Passing this to availability() also avoids
// Chrome's "no output language specified" warning.
const DEVICE_OPTIONS = {
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }],
};

// ── small helpers ─────────────────────────────────────────────────────────
const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`);
const fmtDate = (d) =>
  d ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

function badgeKind(source) {
  const normalised = normalizeSource(source);
  if (normalised === 'ON_DEVICE') return 'device';
  if (normalised === 'IN_CLOUD') return 'cloud';
  if (normalised === 'MIXED') return 'mixed';
  if (normalised === 'ERROR') return 'error';
  return 'unknown';
}

function labelFor(source) {
  return (
    {
      ON_DEVICE: 'on-device',
      IN_CLOUD: 'in cloud',
      MIXED: 'mixed paths',
      ERROR: 'failed',
      UNKNOWN: 'unknown',
    }[normalizeSource(source)] || 'unknown'
  );
}

function setBadge(node, source) {
  node.className = `badge ${badgeKind(source)}`;
  node.textContent = labelFor(source);
}

function clearBadge(node) {
  node.className = 'badge unknown';
  node.textContent = '—';
}

function debug(msg) {
  const line = `${new Date().toISOString().slice(11, 19)}  ${msg}`;
  el.debugLog.textContent = `${line}\n${el.debugLog.textContent}`.slice(0, 4000);
  if (debugMode) console.debug('[hybrid]', msg);
}

function setProgress(ratio, visible = true) {
  el.progress.hidden = !visible;
  el.progressBar.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
}

function updateDocStats() {
  const chars = el.docText.value.length;
  const words = el.docText.value.trim() ? el.docText.value.trim().split(/\s+/).length : 0;
  el.docStats.textContent = `${chars.toLocaleString()} characters · ${words.toLocaleString()} words`;
  if (!el.docTitle.value && chars === 0) el.docTitle.placeholder = 'e.g. Field notes — Kilkenny bat survey';
}

// A summary belongs to the exact text it was generated from. If the document
// changes, detach it rather than letting Ask/Save silently use the old text.
function markDocumentChanged() {
  if (!state.last || el.docText.value === state.last.text) return;
  state.last = null;
  el.resultCard.hidden = true;
  el.save.disabled = true;
  clearBadge(el.summaryBadge);
  clearBadge(el.answerBadge);
  el.summaryLatency.textContent = '';
  el.summaryPath.textContent = '';
  el.summaryBody.textContent = '';
  el.answerLatency.textContent = '';
  el.answerText.textContent = '';
  el.answer.hidden = true;
  el.answerEmpty.hidden = true;
  el.composeStatus.textContent = 'Document changed — summarise again before asking or saving.';
  debug('document changed; previous summary detached');
}

// ── boot ──────────────────────────────────────────────────────────────────
function switchView(name) {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('is-active', tab.dataset.view === name);
  });
  $('view-scribe').hidden = name !== 'scribe';
  $('view-how').hidden = name !== 'how';
  if (name === 'how') window.scrollTo({ top: 0, behavior: 'smooth' });
}

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => switchView(tab.dataset.view));
});

el.footerBuild.textContent = `v0.2.1 · ${new Date().getFullYear()}`;

state.appCheck = appCheckStatus;
el.appcheckState.textContent = state.appCheck;
debug(`App Check: ${state.appCheck}`);

// Auth + Firestore subscription.
signIn().then((user) => {
  state.user = user;
  el.authChip.classList.add('is-ready');
  el.authLabel.textContent = 'anonymous session';
  el.authState.textContent = `${user.uid.slice(0, 6)}…`;
  debug(`Auth: anonymous uid ${user.uid.slice(0, 8)}…`);
  const unsub = watchNotes(
    user.uid,
    (notes) => renderNotes(notes),
    (err) => {
      console.warn('[notes] snapshot failed', err);
      el.notesEmpty.hidden = false;
      el.notesEmpty.textContent = `Could not load saved documents (${err?.code || 'error'}).`;
    },
  );
  addEventListener('pagehide', unsub, { once: true });
}).catch((err) => {
  state.authError = err;
  el.authLabel.textContent = 'offline (no session)';
  el.authState.textContent = err?.code || 'anonymous sign-in failed';
  debug(`Auth error: ${err?.code || ''} ${err?.message || err}`);
});

// Remote Config: drives chunking + default policy.
loadRemoteConfig().then((config) => {
  state.config = config;
  el.rcChunk.textContent = `${config.chunkSize} chars`;
  el.rcMax.textContent = String(config.maxChunks);
  el.rcQa.textContent = `${config.qaContextChars} chars`;
  el.rcMeta.textContent = `${config.status} · ${config.fetchedInMs} ms`;

  // Map every documented policy, not only prefer_in_cloud. An unknown value
  // is surfaced instead of silently becoming device-first.
  const modeKey = policyToMode(config.policy, null);
  if (modeKey) {
    el.mode.value = modeKey;
    el.rcPolicy.textContent = config.policy;
  } else {
    el.mode.value = 'PREFER_ON_DEVICE';
    el.rcPolicy.textContent = `${config.policy || '(empty)'} (unrecognised)`;
    debug(`Remote Config policy "${config.policy}" is not recognised; using device-first`);
  }
  updatePolicyLine();
  updateDeviceNote();
  debug(`Remote Config: ${config.status} chunk=${config.chunkSize} max=${config.maxChunks} policy=${config.policy}`);
});

function updatePolicyLine() {
  const c = state.config;
  if (!c) return;
  const mode = selectedMode();
  const policy =
    mode === 'ONLY_IN_CLOUD'
      ? 'cloud only'
      : mode === 'PREFER_IN_CLOUD'
        ? 'cloud first'
        : mode === 'ONLY_ON_DEVICE'
          ? 'device only'
          : 'device first';
  el.policyLine.textContent =
    `Policy: ${policy} · ` +
    `chunks of ${c.chunkSize} chars, summary cap ${c.maxChunks} · on-device window ${ON_DEVICE_TOKEN_BUDGET.toLocaleString()} tokens`;
}

function selectedMode() {
  return state.forceDevice ? 'PREFER_ON_DEVICE' : el.mode.value;
}

// The device note must agree with the selected mode. "Requests fall back to
// the cloud" is false in ONLY_ON_DEVICE mode, where the request fails loudly.
function updateDeviceNote() {
  const mode = selectedMode();
  const onlyDevice = mode === 'ONLY_ON_DEVICE';
  const cloudOnly = mode === 'ONLY_IN_CLOUD';
  const preferCloud = mode === 'PREFER_IN_CLOUD';
  const availability = state.device.availability;

  if (state.device.promptApi === null) {
    el.deviceNote.textContent = 'Checking whether this browser can run Gemini Nano…';
    return;
  }

  if (!state.device.promptApi) {
    el.deviceNote.textContent = onlyDevice
      ? 'This browser has no Chrome Prompt API. On-device-only requests will fail; choose a hybrid or cloud mode.'
      : 'This browser has no Chrome Prompt API. Every request will be served by Gemini in the cloud.';
    return;
  }

  if (availability === 'downloadable') {
    el.deviceNote.textContent = onlyDevice
      ? 'The on-device model is downloadable but not installed. On-device-only requests will fail until you download it.'
      : 'The on-device model can be downloaded (a few hundred MB, one time). Requests use the cloud until it is ready.';
  } else if (availability === 'downloading') {
    el.deviceNote.textContent = onlyDevice
      ? 'The on-device model is still downloading. On-device-only requests will fail until it finishes.'
      : 'Model download in progress — requests use the cloud until it finishes.';
  } else if (availability === 'available') {
    if (cloudOnly) {
      el.deviceNote.textContent = 'The on-device model is ready, but this mode uses Gemini in the cloud only.';
    } else if (preferCloud) {
      el.deviceNote.textContent = 'The on-device model is ready as a fallback if the cloud is unavailable.';
    } else {
      el.deviceNote.textContent = 'On-device model ready. Requests marked “on-device” never leave this machine.';
    }
  } else if (availability === 'unavailable') {
    el.deviceNote.textContent = onlyDevice
      ? 'Chrome reports the on-device model as unavailable. On-device-only requests will fail; choose a hybrid or cloud mode.'
      : 'Chrome reports the on-device model as unavailable on this build. Requests are served by Gemini in the cloud.';
  } else {
    el.deviceNote.textContent = state.device.note || 'Could not determine the on-device model status.';
  }
}

el.mode.addEventListener('change', () => {
  updatePolicyLine();
  updateDeviceNote();
});

// Device capability probe.
async function probeDevice() {
  if (typeof self.LanguageModel === 'undefined') {
    state.device = { promptApi: false, availability: 'absent', note: '' };
    el.deviceState.textContent = 'not available';
    el.promptApi.textContent = 'absent';
    updateDeviceNote();
    return;
  }
  state.device.promptApi = true;
  el.promptApi.textContent = 'present';
  try {
    const raw = await self.LanguageModel.availability(DEVICE_OPTIONS);
    const availability = normalizeAvailability(raw);
    state.device.availability = availability;
    state.device.note = '';
    el.deviceState.textContent = availability;
    el.downloadModel.hidden = availability !== 'downloadable';
    updateDeviceNote();
    debug(`LanguageModel.availability() = ${raw} → ${availability}`);
  } catch (err) {
    state.device.availability = 'probe failed';
    state.device.note = String(err?.message || err);
    el.deviceState.textContent = 'probe failed';
    updateDeviceNote();
  }
}
probeDevice();

el.downloadModel.addEventListener('click', async () => {
  el.downloadModel.disabled = true;
  el.downloadModel.textContent = 'Downloading…';
  try {
    const session = await self.LanguageModel.create({
      ...DEVICE_OPTIONS,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          state.device.availability = 'downloading';
          el.deviceState.textContent = `downloading ${Math.round(e.loaded * 100)}%`;
          updateDeviceNote();
        });
      },
    });
    session.destroy?.();
    await probeDevice();
  } catch (err) {
    state.device.availability = 'download failed';
    state.device.note = String(err?.message || err);
    el.deviceState.textContent = 'download failed';
    updateDeviceNote();
  } finally {
    el.downloadModel.disabled = false;
    el.downloadModel.textContent = 'Download on-device model';
  }
});

// Debug panel.
if (debugMode) {
  el.debugCard.hidden = false;
  el.forceDevice.checked = state.forceDevice;
}
el.forceDevice.addEventListener('change', () => {
  state.forceDevice = el.forceDevice.checked;
  if (state.forceDevice) {
    el.mode.value = 'PREFER_ON_DEVICE';
    updatePolicyLine();
  }
  updateDeviceNote();
  debug(`force on-device = ${state.forceDevice}`);
});

// ── document input ────────────────────────────────────────────────────────
const EXAMPLE = {
  title: 'Kilkenny bat survey — field notes',
  text: `Kilkenny Bat Survey — field notes, 12-14 November 2026

Site A (river meadow). Two Anabat detectors deployed at 17:40 on 12 November. Air temperature 9.1 C at dusk, falling to 4.4 C by 23:00. Wind SW 2 m/s. First pass by a common pipistrelle (Pipistrellus pipistrellus) at 18:12, 34 minutes after sunset. Peak activity between 18:30 and 19:10 with 41 passes recorded.

Site B (churchyard). Detector one failed at 21:05 due to water ingress; replaced on 13 November. Lesser horseshoe (Rhinolophus hipposideros) recorded twice, at 19:48 and 20:31, both near the north porch. This is the first record for the churchyard since 2019.

Weather on 13 November: rain from 16:00 to 20:15, survey suspended. On 14 November conditions improved: 7.8 C, calm, clear. Soprano pipistrelle activity high along the eastern hedgerow, 63 passes in 90 minutes.

Conclusion: the river meadow remains the primary foraging corridor. The churchyard should be resurveyed in spring 2027, with two detectors and a spare battery pack. Recommend no lighting changes near the north porch until the lesser horseshoe roost status is confirmed.`,
};

el.loadExample.addEventListener('click', () => {
  el.docTitle.value = EXAMPLE.title;
  el.docText.value = EXAMPLE.text;
  markDocumentChanged();
  updateDocStats();
});

el.docText.addEventListener('input', () => {
  updateDocStats();
  markDocumentChanged();
});
updateDocStats();

async function readFile(file) {
  const textLike = /\.(txt|md|markdown|csv|tsv|json|log)$/i.test(file.name) || (file.type || '').startsWith('text/');
  if (!textLike) {
    el.dropHint.textContent = `${file.name} is not a text file. Drop .txt, .md, .csv or .json.`;
    return;
  }
  try {
    const text = await file.text();
    const truncated = text.length > 200000;
    el.docText.value = text.slice(0, 200000);
    if (!el.docTitle.value) {
      el.docTitle.value = file.name.replace(/\.[^.]+$/, '').slice(0, 120);
    }
    el.dropHint.textContent =
      `Loaded ${file.name} · ${(file.size / 1024).toFixed(1)} KB` +
      (truncated ? ' · truncated to 200,000 characters' : '');
    markDocumentChanged();
    updateDocStats();
    debug(`Loaded file ${file.name} (${file.size} bytes)${truncated ? ' — truncated' : ''}`);
  } catch (err) {
    el.dropHint.textContent = `Could not read ${file.name}: ${err?.message || err}`;
    debug(`file error: ${err?.message || err}`);
  }
}

el.dropzone.addEventListener('click', (event) => {
  if (event.target === el.docText) return;
  el.fileInput.click();
});
el.dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target === el.dropzone) el.fileInput.click();
});
el.fileInput.addEventListener('change', () => {
  if (el.fileInput.files?.[0]) readFile(el.fileInput.files[0]);
});

['dragenter', 'dragover'].forEach((type) =>
  el.dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    el.dropzone.classList.add('is-drag');
  }),
);
['dragleave', 'drop'].forEach((type) =>
  el.dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    el.dropzone.classList.remove('is-drag');
  }),
);
el.dropzone.addEventListener('drop', (event) => {
  const file = event.dataTransfer?.files?.[0];
  if (file) readFile(file);
});

// ── summarise ─────────────────────────────────────────────────────────────
function currentMode() {
  const key = state.forceDevice ? 'PREFER_ON_DEVICE' : el.mode.value;
  return { key, value: MODES[key] };
}

el.run.addEventListener('click', async () => {
  if (state.busy) return;
  const text = el.docText.value.trim();
  if (text.length < 40) {
    el.composeStatus.textContent = 'Add a document first (at least a paragraph).';
    return;
  }
  state.busy = true;
  el.run.disabled = true;
  el.run.textContent = 'Working…';
  el.composeStatus.textContent = '';

  // Clear the previous result before starting: a failed run must not leave an
  // old summary, badge or Save button looking like the new answer.
  state.last = null;
  el.answer.hidden = true;
  el.answerEmpty.hidden = true;
  clearBadge(el.summaryBadge);
  clearBadge(el.answerBadge);
  el.summaryLatency.textContent = '';
  el.summaryPath.textContent = '';
  el.summaryBody.textContent = '';
  el.answerLatency.textContent = '';
  el.answerText.textContent = '';
  el.save.disabled = true;
  el.resultCard.hidden = false;
  setProgress(0.02);

  const mode = currentMode();
  const config = state.config || { chunkSize: 1800, maxChunks: 6, qaContextChars: 4000, summaryStyle: 'bullets' };
  if (state.forceDevice) debug('Debug: forcing PREFER_ON_DEVICE request');

  try {
    const result = await summarizeDocument({
      text,
      mode: mode.value,
      chunkSize: config.chunkSize,
      maxChunks: config.maxChunks,
      style: config.summaryStyle,
      onProgress: ({ done, total, label }) => {
        setProgress(total ? done / total : 0.1);
        el.composeStatus.textContent = label;
      },
    });

    setProgress(1, false);
    renderSummary(result, text, mode.key);

    if (el.docText.value.trim() !== text) {
      // The user edited the document while the request was in flight. Keep the
      // result visible for comparison, but do not attach it to the new text.
      state.last = null;
      el.save.disabled = true;
      el.answer.hidden = true;
      el.answerEmpty.hidden = true;
      el.composeStatus.textContent =
        'Document changed during the run — summarise again before asking or saving.';
      debug('document changed during summary; result detached');
    } else {
      const summarised = result.chunks - result.mapFailures;
      let status;
      if (result.mapFailures || result.reduceFailed) {
        const parts = [
          `Partial: ${summarised} of ${result.chunks} part${result.chunks === 1 ? '' : 's'} summarised`,
        ];
        if (result.mapFailures) parts.push(`${result.mapFailures} failed`);
        if (result.reduceFailed) parts.push('merge failed; showing the part summaries');
        status = `${parts.join(' · ')}.`;
      } else {
        status = `Done: ${result.chunks} of ${result.totalChunks} chunk${result.totalChunks === 1 ? '' : 's'} summarised.`;
      }
      if (result.truncated) {
        status += ` Summary truncated to ${result.chunks} of ${result.totalChunks} chunks; questions still search the whole document.`;
      }
      el.composeStatus.textContent = status;
    }

    debug(
      `summary: requested ${mode.key} → ${result.source} · ${result.perCall
        .map((c) => `${c.source}/${c.latencyMs}ms`)
        .join(', ')}`,
    );
  } catch (err) {
    setProgress(0, false);
    el.resultCard.hidden = true;
    el.composeStatus.textContent = `Failed: ${friendlyError(err)}`;
    debug(`summary error: ${err?.code || ''} ${err?.message || err}`);
  } finally {
    state.busy = false;
    el.run.disabled = false;
    el.run.textContent = 'Summarise';
  }
});

function renderSummary(result, text, requestedMode) {
  const deviceCalls = result.perCall.filter((c) => c.source === 'ON_DEVICE').length;
  const cloudCalls = result.perCall.filter((c) => c.source === 'IN_CLOUD').length;
  const totalCalls = result.perCall.length;
  const answeredCalls = deviceCalls + cloudCalls;
  const failedCalls = totalCalls - answeredCalls;

  state.last = {
    title: el.docTitle.value.trim() || 'Untitled document',
    text,
    summary: result.summary,
    source: result.source,
    answerSource: '',
    latencyMs: result.latencyMs,
    chunks: result.chunks,
    question: '',
    answer: '',
    failedCalls,
    partial: result.partial,
  };

  setBadge(el.summaryBadge, result.source);
  if (deviceCalls > 0) probeDevice();
  el.summaryLatency.textContent = `${fmtMs(result.latencyMs)} total`;
  el.summaryPath.innerHTML = '';
  const detail = document.createElement('span');
  detail.innerHTML =
    `requested <code>${requestedMode}</code> · answered ${answeredCalls} of ${totalCalls} call${totalCalls === 1 ? '' : 's'} ` +
    `(${deviceCalls} on-device, ${cloudCalls} cloud${failedCalls ? `, ${failedCalls} failed` : ''}) · cloud model <code>${CLOUD_MODEL}</code>`;
  el.summaryPath.append(detail);

  el.summaryBody.textContent = result.summary;
  el.save.disabled = false;
}

// ── ask ───────────────────────────────────────────────────────────────────
el.question.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el.ask.click();
});

el.ask.addEventListener('click', async () => {
  if (state.busy) return;
  const question = el.question.value.trim();
  if (!question) {
    el.question.focus();
    return;
  }
  if (!state.last) {
    el.composeStatus.textContent = 'Summarise the document first.';
    return;
  }
  const note = state.last;
  state.busy = true;
  el.ask.disabled = true;
  el.ask.textContent = 'Asking…';
  el.save.disabled = true;
  clearBadge(el.answerBadge);
  el.answerLatency.textContent = '';
  el.answerText.textContent = '';
  el.answer.hidden = true;
  el.answerEmpty.hidden = true;
  const mode = currentMode();
  const config = state.config || { chunkSize: 1800, maxChunks: 6, qaContextChars: 4000 };

  try {
    const result = await askQuestion({
      text: note.text,
      question,
      mode: mode.value,
      chunkSize: config.chunkSize,
      contextChars: config.qaContextChars,
    });
    const stillCurrent = state.last === note && el.docText.value.trim() === note.text;
    setBadge(el.answerBadge, result.source);
    el.answerLatency.textContent =
      `${fmtMs(result.latencyMs)} · chunks ${result.usedChunks.join(', ')}` +
      (stillCurrent ? '' : ' · document changed since the summary');
    el.answerText.textContent = result.text;
    el.answer.hidden = false;
    el.answerEmpty.hidden = true;
    if (stillCurrent) {
      note.question = question;
      note.answer = result.text;
      note.answerSource = result.source;
      el.save.disabled = false;
    } else {
      el.save.disabled = true;
      debug('document changed during question; answer not attached to the note');
    }
    debug(`ask: requested ${mode.key} → ${result.source} in ${result.latencyMs} ms`);
  } catch (err) {
    // A failed question is not the previous answer: clear its badge/latency so
    // the UI never attributes a stale path or timing to the error.
    if (state.last) {
      state.last.answer = '';
      state.last.answerSource = '';
      el.save.disabled = false;
    }
    setBadge(el.answerBadge, 'ERROR');
    el.answerLatency.textContent = '';
    el.answerText.textContent = friendlyError(err);
    el.answer.hidden = false;
    el.answerEmpty.hidden = true;
    debug(`ask error: ${err?.code || ''} ${err?.message || err}`);
  } finally {
    state.busy = false;
    el.ask.disabled = false;
    el.ask.textContent = 'Ask';
  }
});

// ── save / notes ──────────────────────────────────────────────────────────
el.save.addEventListener('click', async () => {
  if (!state.last) return;
  if (!state.user) {
    el.save.textContent = 'Sign-in unavailable';
    el.composeStatus.textContent =
      'Not signed in — saving needs the anonymous Firebase session. Reload the page to retry.';
    setTimeout(() => {
      el.save.textContent = 'Save to Firestore';
    }, 2200);
    return;
  }
  el.save.disabled = true;
  el.save.textContent = 'Saving…';
  try {
    state.last.title = el.docTitle.value.trim() || 'Untitled document';
    const write = saveNote(state.user.uid, state.last);

    // Firestore resolves addDoc after the server acknowledges the write, which
    // never happens while offline. The note is already in the local cache, so
    // report that honestly instead of leaving "Saving…" on screen forever.
    if (!navigator.onLine) {
      write.catch((err) => {
        el.composeStatus.textContent = `Saved locally, but syncing failed: ${friendlyError(err)}`;
        debug(`offline save sync error: ${err?.code || ''} ${err?.message || err}`);
      });
      el.save.textContent = 'Saved offline';
      el.composeStatus.textContent =
        'Saved in the local Firestore cache; it will sync when the network returns.';
      setTimeout(() => {
        el.save.textContent = 'Save to Firestore';
      }, 1800);
      return;
    }

    let writeError = null;
    const tracked = write.catch((err) => {
      writeError = err;
      throw err;
    });
    const outcome = await Promise.race([
      tracked.then(
        () => 'saved',
        () => 'failed',
      ),
      new Promise((resolve) => setTimeout(() => resolve('queued'), 8000)),
    ]);
    if (outcome === 'failed') throw writeError || new Error('Save failed');
    if (outcome === 'queued') {
      tracked.catch((err) => {
        el.composeStatus.textContent = `Saved locally, but syncing failed: ${friendlyError(err)}`;
        debug(`late save sync error: ${err?.code || ''} ${err?.message || err}`);
      });
      el.save.textContent = 'Saved locally';
      el.composeStatus.textContent =
        'Saved in the local Firestore cache; it will sync when the network returns.';
      debug('save queued locally');
    } else {
      el.save.textContent = 'Saved';
    }
    setTimeout(() => {
      el.save.textContent = 'Save to Firestore';
    }, 1800);
  } catch (err) {
    el.save.textContent = 'Save failed';
    debug(`save error: ${err?.code || ''} ${err?.message || err}`);
    setTimeout(() => {
      el.save.textContent = 'Save to Firestore';
      el.save.disabled = false;
    }, 2200);
  }
});

function renderNotes(notes) {
  el.notesList.innerHTML = '';
  el.notesCount.textContent = String(notes.length);
  el.notesEmpty.hidden = notes.length > 0;
  if (notes.length === 0) {
    el.notesEmpty.textContent = 'Summaries you keep are stored in Firestore under your anonymous user id.';
  }
  for (const note of notes) {
    const li = document.createElement('li');
    li.className = 'note';

    const load = document.createElement('button');
    load.className = 'load';
    load.type = 'button';
    load.textContent = note.title;
    load.title = note.title;
    load.addEventListener('click', () => {
      if (state.busy) return;
      el.docTitle.value = note.title;
      el.docText.value = note.text;
      updateDocStats();
      el.resultCard.hidden = false;
      el.composeStatus.textContent = '';
      setBadge(el.summaryBadge, note.source);
      el.summaryLatency.textContent = `${fmtMs(note.latencyMs || 0)} total`;
      el.summaryPath.textContent =
        `restored from Firestore · ${note.chunks || 1} chunk(s)` + (note.partial ? ' · partial when saved' : '');
      el.summaryBody.textContent = note.summary;
      state.last = {
        title: note.title,
        text: note.text,
        summary: note.summary,
        source: note.source,
        answerSource: note.answerSource || '',
        latencyMs: note.latencyMs || 0,
        chunks: note.chunks || 1,
        partial: Boolean(note.partial),
        question: note.question || '',
        answer: note.answer || '',
      };
      if (note.answer) {
        // Older notes did not store the answer path. Say so instead of
        // reusing the summary path, which may be a different model.
        if (note.answerSource) {
          setBadge(el.answerBadge, note.answerSource);
        } else {
          el.answerBadge.className = 'badge unknown';
          el.answerBadge.textContent = 'not recorded';
        }
        el.answerLatency.textContent = 'saved answer';
        el.answerText.textContent = note.answer;
        el.answer.hidden = false;
        el.answerEmpty.hidden = true;
      } else {
        clearBadge(el.answerBadge);
        el.answerLatency.textContent = '';
        el.answer.hidden = true;
        el.answerEmpty.hidden = false;
      }
      el.question.value = note.question || '';
      el.save.disabled = true;
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    const meta = document.createElement('span');
    meta.className = 'meta';
    const kind = document.createElement('span');
    kind.className = `badge ${badgeKind(note.source)}`;
    kind.textContent = labelFor(note.source);
    meta.append(kind, document.createTextNode(fmtDate(note.createdAt)));

    const del = document.createElement('button');
    del.className = 'del';
    del.type = 'button';
    del.title = 'Delete';
    del.textContent = '×';
    del.addEventListener('click', async () => {
      if (!state.user) return;
      del.disabled = true;
      await removeNote(state.user.uid, note.id).catch((err) => debug(`delete error: ${err?.message}`));
    });

    li.append(load, del, meta);
    el.notesList.append(li);
  }
}

// Kick off auth UI state even if the network is slow.
setTimeout(() => {
  if (!state.user && !state.authError) {
    el.authLabel.textContent = 'offline (no session)';
    el.authState.textContent = 'anonymous sign-in pending';
  }
}, 6000);

// ── offline app shell ─────────────────────────────────────────────────────
// Firestore's IndexedDB cache only helps if the page itself can load. The
// service worker pre-caches index.html and the hashed Vite assets, then serves
// the cached shell for navigations when the network is down.
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((registration) => debug(`Service worker: ${registration.scope}`))
      .catch((err) => debug(`Service worker registration failed: ${err?.message || err}`));
  });
}

