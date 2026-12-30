import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const providers = readFileSync(new URL('../providers.js', import.meta.url), 'utf8');
const agent = readFileSync(new URL('../desktop/src/desktop-agent.js', import.meta.url), 'utf8');

function loadFunctions(source, start, end, globals) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  const context = vm.createContext(globals);
  vm.runInContext(source.slice(from, to), context);
  return context;
}

test('Live Mode immediately queues a complete short answer and speaks each part once', () => {
  const spoken = [];
  const session = {
    phase: 'waiting',
    speechStream: { pushSentence: (text) => { spoken.push(text); return true; } },
  };
  const env = loadFunctions(app, '  function extractVisibleLiveText(', '  function updateVoiceTranscript(', {
    liveVoice: session,
    cleanTextForSpeech: (text) => text.trim(),
    updateLiveVoiceStrip() {},
  });
  env.feedLiveVoiceDelta(session, 'Да! ');
  assert.deepEqual(spoken, ['Да!']);
  env.feedLiveVoiceDelta(session, 'Да! Слышу тебя. ');
  assert.deepEqual(spoken, ['Да!', 'Слышу тебя.']);
  env.feedLiveVoiceDelta(session, 'Да! Слышу тебя. ' + 'продолжение '.repeat(20));
  assert.ok(spoken.length > 2);
});

test('cancelable voice audio still times out while reading the body', async () => {
  const env = loadFunctions(providers, '  async function fetchWebTts(', '  async function fetchWebStatus(', {
    setTimeout, clearTimeout, AbortController, DOMException,
    getWebApiUrl: () => 'https://fixture.invalid',
    buildWebHeaders: () => ({}),
    fetchWebRaw: async (_url, _path, { signal }) => ({
      res: { ok: true, blob: () => new Promise((resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }) },
    }),
  });
  const controller = new AbortController();
  await assert.rejects(env.fetchWebTts({}, { text: 'Да', signal: controller.signal, timeoutMs: 5 }), {
    name: 'TimeoutError',
  });
  const audio = env.fetchWebTts({}, { text: 'Да', signal: controller.signal });
  controller.abort();
  await assert.rejects(audio, { name: 'AbortError' });
});

test('a queued cloud save is skipped if the chat becomes private while waiting', async () => {
  let timer, saves = 0;
  let finishPreviousSave;
  const previousSave = new Promise(resolve => { finishPreviousSave = resolve; });
  const chat = { id: 'chat', messages: [{ content: 'existing message' }] };
  const key = JSON.stringify(['account', chat.id]);
  const cloudSaves = new Map([[key, previousSave]]);
  const env = loadFunctions(app, '  function scheduleCloudChatSync(', '  function deleteChatFromCloud(', {
    cloudSaves,
    cloudSyncTimers: new Map(),
    pendingCloudDeletes: new Map(),
    setTimeout: callback => { timer = callback; return 1; },
    getRuntimeSettings: () => ({}),
    cloudChatAccount: () => 'account',
    isCloudAccountLinked: () => true,
    saveWebChat: () => { saves++; },
  });
  env.scheduleCloudChatSync(chat);
  timer();
  chat.localOnly = true;
  chat.messages.push({ content: 'private message' });
  finishPreviousSave();
  await cloudSaves.get(key);
  assert.equal(saves, 0);
});

test('Android chat jobs share one foreground service until the last run finishes', async () => {
  const events = [];
  const env = loadFunctions(agent, '  async function withAndroidChatService(', '  function hookSendChat(', {
    androidAgentRuns: new Map(),
    androidBridge: {
      startAgentService: () => { events.push('start'); return true; },
      stopAgentService: () => events.push('stop'),
    },
    tr: (_key, fallback) => fallback,
    notifyUserIfHidden: () => events.push('done'),
    createAbortError: () => new DOMException('Stopped', 'AbortError'),
    AbortController,
  });
  const outer = new AbortController();
  const first = env.withAndroidChatService(outer.signal, signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  let finish;
  const second = env.withAndroidChatService(undefined, () => new Promise(resolve => { finish = resolve; }));
  assert.deepEqual(events, ['start']);
  outer.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.deepEqual(events, ['start']);
  finish({ text: 'Done' });
  await second;
  assert.deepEqual(events, ['start', 'done', 'stop']);
});

test('switching accounts cannot upload a chat owned by the former account', () => {
  let scheduled = false;
  const env = loadFunctions(app, '  function scheduleCloudChatSync(', '  function deleteChatFromCloud(', {
    isCloudAccountLinked: () => true,
    getRuntimeSettings: () => ({}),
    cloudChatAccount: () => 'account-b',
    setTimeout: () => { scheduled = true; },
  });
  env.scheduleCloudChatSync({ id: 'chat-a', cloudAccount: 'account-a', messages: [{ content: 'private' }] });
  assert.equal(scheduled, false);
});

test('a stale model list cannot overwrite the changed provider or manual model', async () => {
  let finishFetch;
  let provider = 'openai';
  const els = { modelInput: { value: '' }, fetchModelsBtn: {}, healthStatus: {} };
  const shown = [];
  const env = loadFunctions(app, '  function connectionFormStillCurrent(', '  // ===== ЭКСПОРТ =====', {
    els, connectionFormRevision: 0,
    collectFormSettings: () => ({ providerId: provider, model: els.modelInput.value }),
    isBuiltinMode: () => false,
    fetchModels: () => new Promise(resolve => { finishFetch = resolve; }),
    saveModelsCache: () => {},
    updateDatalist: models => shown.push(...models),
  });
  const stale = env.handleFetchModels();
  provider = 'anthropic';
  els.modelInput.value = 'chosen';
  finishFetch(['old-result']);
  await stale;
  assert.deepEqual(shown, []);
  assert.equal(els.modelInput.value, 'chosen');

  els.modelInput.value = '';
  const current = env.handleFetchModels();
  els.modelInput.value = 'manual';
  finishFetch(['new-result']);
  await current;
  assert.deepEqual(shown, ['new-result']);
  assert.equal(els.modelInput.value, 'manual');
});

test('full reset waits for the attachment-store transaction to commit', async () => {
  const ids = new Set(['pdf']);
  let cleared = false;
  const transaction = { objectStore: () => ({ clear: () => { cleared = true; } }) };
  const env = loadFunctions(app, '  async function clearStoredAttachments(', '  function revokeAttachmentBlobUrl(', {
    openMediaDb: async () => ({ transaction: () => transaction }),
    MEDIA_STORE_NAME: 'attachments',
    persistedAttachmentIds: ids,
  });
  const pending = env.clearStoredAttachments();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cleared, true);
  assert.equal(ids.has('pdf'), true);
  transaction.oncomplete();
  await pending;
  assert.equal(ids.size, 0);
});

test('Live Mode waits for native playback before starting the next sentence', async () => {
  const requests = [];
  let seq = 0;
  const idleSpeechHandler = () => {};
  const window = {
    __aezAndroidSpeechEvent: idleSpeechHandler,
    AndroidAgentBridge: { enqueueSpeech: (id, text) => requests.push({ id, text }) },
  };
  const env = loadFunctions(app, '  function createLiveSpeechStream(', '  let liveWakeLock', {
    window, AbortController, setTimeout, clearTimeout,
    speechStopEpoch: 0, speechJob: null, activeNeuralAbort: null,
    stopSpeaking() {},
    uid: () => 'speech-' + ++seq,
    detectSpeechLang: () => ({ bcp47: 'ru-RU' }),
    cleanTextForSpeech: text => text,
    splitTtsChunks: text => [text],
  });
  const stream = env.createLiveSpeechStream(true);
  stream.pushSentence('Первое.');
  stream.pushSentence('Second.');
  const finished = stream.finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.map(item => item.text), ['Первое.']);
  window.__aezAndroidSpeechEvent(requests[0].id, 'done');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.map(item => item.text), ['Первое.', 'Second.']);
  assert.notEqual(requests[0].id, requests[1].id);
  window.__aezAndroidSpeechEvent(requests[1].id, 'done');
  assert.equal(await finished, true);
  assert.equal(window.__aezAndroidSpeechEvent, idleSpeechHandler);
});
