import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const providersSource = readFileSync(new URL('../providers.js', import.meta.url), 'utf8');
const desktopAgentSource = readFileSync(new URL('../desktop/src/desktop-agent.js', import.meta.url), 'utf8');

function createProvidersEnv({ localBridge = null, fetchImpl = null, desktopHttpFetch = null } = {}) {
  const windowObj = {
    QCHAT_DEFAULTS: { defaultModel: 'deepseek-v4.1-flash-free' },
    location: { protocol: 'https:' },
    QChatLocalBridge: localBridge || undefined,
    QChatDesktopHttp: desktopHttpFetch ? { fetch: desktopHttpFetch } : undefined,
  };
  const ctx = vm.createContext({
    window: windowObj,
    fetch: fetchImpl || (async () => { throw new Error('offline'); }),
    TextDecoder,
    TextEncoder,
    ReadableStream,
    Headers,
    URL,
    URLSearchParams,
    DOMException,
    setTimeout,
    clearTimeout,
    Date,
    Promise,
  });
  vm.runInContext(providersSource, ctx);
  return { providers: windowObj.QChatProviders, window: windowObj };
}

function makeSseStream(events) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(enc.encode(`data: ${ev}\n\n`));
      }
      controller.close();
    },
  });
}

function createAgentEnv({ androidLocalBridge = null, invokeImpl = async () => ({ servers: [] }) } = {}) {
  const events = [];
  const windowObj = {
    __TAURI__: { core: { invoke: invokeImpl } },
    AndroidLocalLlmBridge: androidLocalBridge || undefined,
    QChatProviders: {
      isLocalEndpoint: (u) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(String(u || '')),
      getPreset: (id) => ({ id, type: id === 'local_llm' ? 'local' : 'openai', requiresKey: false }),
      normalizeBaseUrl: (u) => String(u || '').trim().replace(/\/+$/, ''),
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: () => {},
    dispatchEvent: (ev) => events.push(ev),
  };

  const makeNode = (tag = 'div') => {
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      innerHTML: '',
      hidden: false,
      disabled: false,
      value: '',
      type: '',
      style: {},
      dataset: {},
      children: [],
      listeners: {},
      setAttribute() {},
      addEventListener(name, fn) {
        this.listeners[name] = this.listeners[name] || [];
        this.listeners[name].push(fn);
      },
      append(...items) {
        for (const it of items) this.children.push(it);
      },
      appendChild(it) {
        this.children.push(it);
        return it;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      remove() {},
    };
    return node;
  };

  const documentObj = {
    documentElement: { style: { setProperty: () => {} }, dataset: {} },
    body: makeNode('body'),
    getElementById: () => null,
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement: (tag) => makeNode(tag),
  };

  const env = vm.createContext({
    window: windowObj,
    document: documentObj,
    localStorage: { getItem: () => '{}', setItem: () => {} },
    sessionStorage: { getItem: () => '{}', setItem: () => {} },
    navigator: { maxTouchPoints: 0 },
    CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
    setTimeout: () => 0,
    clearTimeout: () => {},
    MutationObserver: class { observe() {} },
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Promise,
  });

  vm.runInContext(
    desktopAgentSource.slice(0, desktopAgentSource.indexOf('  hookSendChat();')) + '})();',
    env
  );

  return { window: windowObj, events, makeNode };
}

test('providers.js registers local_llm preset with Локально badge and zero-cost offline streaming', async () => {
  const fetchCalls = [];
  const localBridge = {
    resolveEndpoint: async (settings) => ({
      baseUrl: 'http://127.0.0.1:43123/v1',
      apiKey: 'local-secret',
      model: settings.model || 'gemma-4-e2b-it',
    }),
  };

  const desktopHttpFetch = async (url, init) => {
    fetchCalls.push({ url, init });
    if (String(url).includes('duckduckgo') || String(url).includes('wikipedia')) {
      throw new TypeError('Failed to fetch (offline)');
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: makeSseStream([
        JSON.stringify({ choices: [{ delta: { reasoning_content: 'Думаю локально.' } }] }),
        JSON.stringify({ choices: [{ delta: { content: 'Привет с устройства!' } }] }),
        '[DONE]',
      ]),
    };
  };

  const { providers } = createProvidersEnv({ localBridge, desktopHttpFetch });
  const localPreset = providers.getPreset('local_llm');
  assert.equal(localPreset.type, 'local');
  assert.equal(localPreset.badge, 'Локально');
  assert.equal(localPreset.requiresKey, false);

  const deltas = [];
  const result = await providers.sendChat({
    settings: {
      providerId: 'local_llm',
      model: 'gemma-4-e2b-it',
      baseUrl: '',
      apiKey: '',
      stream: true,
      searchProvider: 'ddg',
    },
    messages: [{ role: 'user', content: 'Поищи в интернете способы проверить работу офлайн' }],
    webSearch: true, // Should gracefully ignore offline search failure for local models
    onDelta: (t) => deltas.push(t),
  });

  assert.equal(result.text, '<think>Думаю локально.</think>\n\nПривет с устройства!');
  assert.equal(result.usage.costRub, 0);
  assert.equal(result.usage.priced, true);
  assert.ok(fetchCalls.some((c) => c.url === 'http://127.0.0.1:43123/v1/chat/completions'));
  const localCall = fetchCalls.find((c) => c.url.includes('/chat/completions'));
  assert.equal(localCall.init.headers.Authorization, 'Bearer local-secret');
});

test('desktop-agent.js allows local_llm offline without registration or API key and exposes Android LiteRT-LM models', async () => {
  const androidState = {
    platform: 'android',
    engine: 'litert-lm',
    baseUrl: 'http://127.0.0.1:51234/v1',
    hasHfToken: false,
    storage: { usedModelsBytes: 2_481_885_184, freeBytes: 40_000_000_000, totalBytes: 128_000_000_000 },
    runtime: {
      loadedModelId: 'gemma-4-e2b-it',
      loadedBackend: 'GPU',
      loadedContextTokens: 4096,
      preferredBackend: 'auto',
      soc: 'SM8750',
      npuHardwareDetected: true,
      thermalLevel: 'none',
      thermalLabel: 'Норма',
      availRamBytes: 6_500_000_000,
      totalRamBytes: 12_000_000_000,
    },
    models: [
      { id: 'gemma-4-e2b-it', name: 'Gemma 4 E2B', role: 'chat', engine: 'litert-lm', downloaded: true, loaded: true, sizeBytes: 2_481_885_184 },
      { id: 'qwen-gguf', name: 'Qwen GGUF', role: 'chat', engine: 'llama-cpp', downloaded: true, loaded: false },
      { id: 'embeddinggemma-270m', name: 'EmbeddingGemma 270M', role: 'embedding', downloaded: true, loaded: false, sizeBytes: 187_600_000 },
      { id: 'gemma-4-e4b-it', name: 'Gemma 4 E4B', role: 'chat', downloaded: false, loaded: false, sizeBytes: 3_486_048_256 },
    ],
  };

  const androidLocalBridge = {
    isAvailable: () => true,
    getBridgeInfo: () => JSON.stringify({ baseUrl: 'http://127.0.0.1:51234/v1', apiKey: 'tok123' }),
    getStateJson: () => JSON.stringify(androidState),
    startDownload: () => true,
    pauseDownload: () => true,
    cancelDownload: () => true,
    deleteModel: () => true,
    unloadModel: () => true,
    setPreferredBackend: () => true,
    setHfToken: () => true,
  };

  const { window, makeNode } = createAgentEnv({ androidLocalBridge });

  assert.equal(window.__AEZAKAMI_AGENT_TOOLS__.canUseDesktopAgent({ providerId: 'local_llm', model: 'gemma-4-e2b-it' }), true);
  assert.equal(window.QChatLocalBridge.platform, 'android');

  const entries = window.QChatLocalBridge.getModelEntries();
  assert.equal(entries.length, 2);
  assert.equal(entries[0].id, 'gemma-4-e2b-it');
  assert.equal(entries[0].badge, 'Локально');
  assert.equal(entries[0].subLabel, 'LiteRT-LM · GPU');
  assert.equal(entries[1].subLabel, 'llama.cpp');
  const liteRtSnapshot = androidState.runtime;
  androidState.runtime = { ...liteRtSnapshot, loadedModelId: 'qwen-gguf', loadedBackend: 'CPU · llama.cpp' };
  const switched = window.QChatLocalBridge.getModelEntries();
  assert.equal(switched[0].subLabel, 'LiteRT-LM');
  assert.equal(switched[1].subLabel, 'llama.cpp · CPU');
  androidState.runtime = liteRtSnapshot;

  const resolved = await window.QChatLocalBridge.resolveEndpoint({ providerId: 'local_llm', model: '' });
  assert.equal(resolved.baseUrl, 'http://127.0.0.1:51234/v1');
  assert.equal(resolved.apiKey, 'tok123');
  assert.equal(resolved.model, 'gemma-4-e2b-it');

  const panel = makeNode('div');
  window.QChatLocalBridge.renderSettingsPanel(panel, { activeModel: 'gemma-4-e2b-it' });
  assert.ok(panel.children.length >= 2);
});

test('desktop-agent.js discovers Ollama, LM Studio, and llama.cpp servers under Локально on PC', async () => {
  const { window } = createAgentEnv({
    invokeImpl: async (cmd) => {
      if (cmd === 'discover_local_llm_servers') {
        return {
          servers: [
            { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', online: true, models: ['gemma4:e2b', 'qwen2.5:7b'] },
            { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', online: true, models: ['llama-3.2-3b'] },
            { id: 'llamacpp', name: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1', online: false, models: [] },
          ],
        };
      }
      return null;
    },
  });

  await window.QChatLocalBridge.refresh({ force: true });
  const entries = window.QChatLocalBridge.getModelEntries();
  assert.equal(entries.length, 3);
  assert.deepEqual(
    Array.from(entries, (e) => `${e.subLabel}:${e.id}`),
    ['Ollama:gemma4:e2b', 'Ollama:qwen2.5:7b', 'LM Studio:llama-3.2-3b']
  );

  const resolved = await window.QChatLocalBridge.resolveEndpoint({
    providerId: 'local_llm',
    model: 'llama-3.2-3b',
    baseUrl: '',
  });
  assert.equal(resolved.baseUrl, 'http://127.0.0.1:1234/v1');
  assert.equal(resolved.model, 'llama-3.2-3b');
});

test('Android Gradle, Manifest, ProGuard, and Kotlin LiteRT-LM files are configured without bundling models', () => {
  const appGradle = readFileSync(new URL('../desktop/src-tauri/gen/android/app/build.gradle.kts', import.meta.url), 'utf8');
  const rootGradle = readFileSync(new URL('../desktop/src-tauri/gen/android/build.gradle.kts', import.meta.url), 'utf8');
  const buildSrcGradle = readFileSync(new URL('../desktop/src-tauri/gen/android/buildSrc/build.gradle.kts', import.meta.url), 'utf8');
  const proguard = readFileSync(new URL('../desktop/src-tauri/gen/android/app/proguard-rules.pro', import.meta.url), 'utf8');
  const manifest = readFileSync(new URL('../desktop/src-tauri/gen/android/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  const netCfg = readFileSync(new URL('../desktop/src-tauri/gen/android/app/src/main/res/xml/network_security_config.xml', import.meta.url), 'utf8');

  assert.match(appGradle, /com\.google\.ai\.edge\.litertlm:litertlm-android:0\.21\.0/);
  assert.match(appGradle, /com\.google\.ai\.edge\.litert:litert-npu-runtime-qualcomm:2\.5\.0/);
  assert.match(appGradle, /com\.qualcomm\.qti:qnn-runtime:2\.53\.0/);
  const rootKotlinVer = rootGradle.match(/org\.jetbrains\.kotlin:kotlin-gradle-plugin:([^")]+)/)?.[1];
  const buildSrcKotlinVer = buildSrcGradle.match(/org\.jetbrains\.kotlin:kotlin-gradle-plugin:([^")]+)/)?.[1];
  assert.equal(rootKotlinVer, '2.4.0');
  assert.equal(buildSrcKotlinVer, rootKotlinVer, 'buildSrc/build.gradle.kts must pin the same kotlin-gradle-plugin version as build.gradle.kts');
  const rootAgpVer = rootGradle.match(/com\.android\.tools\.build:gradle:([^")]+)/)?.[1];
  const buildSrcAgpVer = buildSrcGradle.match(/com\.android\.tools\.build:gradle:([^")]+)/)?.[1];
  assert.equal(buildSrcAgpVer, rootAgpVer, 'buildSrc/build.gradle.kts must pin the same AGP version as build.gradle.kts');
  assert.match(proguard, /-keep class com\.google\.ai\.edge\.litertlm\.\*\*/);
  assert.match(proguard, /-keep class ru\.qualby\.aezakamiai\.AndroidLocalLlmBridge/);
  assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.match(manifest, /android\.permission\.WAKE_LOCK/);
  assert.match(netCfg, /127\.0\.0\.1/);

  const engineKt = readFileSync(
    new URL('../desktop/src-tauri/gen/android/app/src/main/java/ru/qualby/aezakamiai/LiteRtLocalEngine.kt', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(
    engineKt,
    /level\s*>=\s*ComponentCallbacks2\.TRIM_MEMORY_RUNNING_CRITICAL/,
    'onTrimMemory must not treat TRIM_MEMORY_UI_HIDDEN (20) as RUNNING_CRITICAL (15)'
  );

  for (const kt of [
    'LocalModelCatalog.kt',
    'LocalModelDownloader.kt',
    'LiteRtLocalEngine.kt',
    'LlamaCppNative.kt',
    'LlamaCppLocalEngine.kt',
    'LocalOpenAiBridgeServer.kt',
    'AndroidLocalLlmBridge.kt',
  ]) {
    assert.equal(
      existsSync(new URL(`../desktop/src-tauri/gen/android/app/src/main/java/ru/qualby/aezakamiai/${kt}`, import.meta.url)),
      true,
      `Expected ${kt} to exist`
    );
  }

  for (const cpp of ['CMakeLists.txt', 'aezakami_llama_jni.cpp']) {
    assert.equal(
      existsSync(new URL(`../desktop/src-tauri/gen/android/app/src/main/cpp/${cpp}`, import.meta.url)),
      true,
      `Expected native ${cpp} to exist`
    );
  }

  const llamaEngineKt = readFileSync(
    new URL('../desktop/src-tauri/gen/android/app/src/main/java/ru/qualby/aezakamiai/LlamaCppLocalEngine.kt', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(
    llamaEngineKt,
    /level\s*>=\s*ComponentCallbacks2\.TRIM_MEMORY_RUNNING_CRITICAL/,
    'LlamaCppLocalEngine.onTrimMemory must not treat TRIM_MEMORY_UI_HIDDEN (20) as RUNNING_CRITICAL (15)'
  );
  assert.match(llamaEngineKt, /LiteRtLocalEngine\.unload\(/, 'LlamaCppLocalEngine must unload LiteRT before loading GGUF');
  assert.match(engineKt, /LlamaCppLocalEngine\.unload\(/, 'LiteRtLocalEngine must unload llama.cpp before loading LiteRT');

  assert.match(proguard, /LlamaCppNative/, 'ProGuard must keep LlamaCppNative JNI class');
});

test('stripTrailingRawSources removes raw trailing source titles while keeping prose intact', () => {
  const appSrc = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const normMatch = appSrc.match(/function normalizeSourceCompareText\(str\)\s*\{[\s\S]*?\n  \}/);
  const stripMatch = appSrc.match(/function stripTrailingRawSources\(text, sources\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(normMatch && stripMatch, 'Expected stripTrailingRawSources helpers in app.js');

  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`${normMatch[0]}\n${stripMatch[0]}\nglobalThis.stripTrailingRawSources = stripTrailingRawSources;`, ctx);

  const sources = [
    { title: '«42, братуха»: что значит мем, откуда взялся, группировка | РБК Тренды', url: 'https://trends.rbc.ru/trends/social/123' },
    { title: 'Кто такой 5opka, откуда взялся мем «42 братуха» и в чём его смысл?', url: 'https://example.ru/5opka' },
    { title: '42, братуха — интернет-мем', url: 'https://memepedia.ru/42-bratuha' },
    { title: 'Кто такие 42 БРАТУХА? Обзор субкультуры нового времени.', url: 'https://dzen.ru/a/42' },
  ];

  const dirty = [
    'Мем «42, братуха» появился на стримах 5opka как локальная шутка с отсылкой к «Автостопом по галактике».',
    '',
    'Источники:',
    '«42, братуха»: что значит мем, откуда взялся, группировка | РБК Тренды',
    'Кто такой 5opka, откуда взялся мем «42 братуха» и в чём его смысл?',
    '42, братуха — интернет-мем',
    'Кто такие 42 БРАТУХА? Обзор субкультуры нового времени.',
  ].join('\n');

  assert.equal(
    ctx.stripTrailingRawSources(dirty, sources),
    'Мем «42, братуха» появился на стримах 5opka как локальная шутка с отсылкой к «Автостопом по галактике».'
  );

  const cleanProse = 'Фраза «42, братуха» стала популярна в 2024 году благодаря стримеру 5opka и его аудитории.';
  assert.equal(ctx.stripTrailingRawSources(cleanProse, sources), cleanProse);
});

test('desktop-agent.js agentEnabled toggle disables and restores agent mode', () => {
  const { window } = createAgentEnv();
  const tools = window.__AEZAKAMI_AGENT_TOOLS__;
  assert.equal(typeof tools.setAgentEnabled, 'function');
  assert.equal(typeof tools.isAgentActive, 'function');
  tools.setAgentEnabled(false);
  assert.equal(tools.isAgentActive(), false);
  tools.setAgentEnabled(true);
});


test('web search distinguishes conversation, supplied text, and external evidence', () => {
  const { providers } = createProvidersEnv();
  const cases = [
    ['ВСЕМ ХОРОШЕГО ДНЯ', false],
    ['Сегодня устал, хочется выдохнуть', false],
    ['Как ты думаешь, мне взять перерыв?', false],
    ['Переведи: "найди в интернете источники"', false],
    ['Покажи файлы в рабочей папке', false],
    ['Кто такие передвижники', true],
    ['Какая сейчас погода в Казани?', true],
    ['Найди официальную документацию по WebGPU', true],
    ['Поищи в интернете отзывы о книге', true],
    ['Search the web for museum opening hours', true],
    ['What is the latest release of llama.cpp?', true],
  ];
  for (const [content, expected] of cases) {
    assert.equal(providers.shouldRunWebSearch(content, [{role:'user',content}]), expected, content);
  }
  const content = 'Поищи в интернете отзывы о книге';
  assert.equal(providers.shouldRunWebSearch(content, [{role:'user',content}], false), false);
  const followup = 'Поищи в интернете';
  assert.equal(providers.shouldRunWebSearch(followup, [
    { role: 'user', content: 'Книга про историю фотографии' }, { role: 'user', content: followup },
  ]), true);
  assert.equal(providers.shouldRunWebSearch('История фотографии', [{role:'user',content:'История фотографии'}], 'required'), true);
  assert.equal(providers.shouldRunWebSearch('Что на фото?', [{
    role: 'user', content: 'Что на фото?', attachments: [{kind:'image',dataUrl:'data:image/png;base64,AA=='}],
  }]), false);
});

test('local evidence is bounded and deduplicated without changing source cards', () => {
  const { providers } = createProvidersEnv();
  const sources = [
    { title: 'Первый', url: 'https://example.org/article?utm_source=source', snippet: 'Факт. '.repeat(120) },
    { title: 'Дубликат', url: 'https://example.org/article', snippet: 'Повтор' },
    { title: 'Второй', url: 'https://example.net/resources', snippet: 'Другой источник' },
  ];
  const compact = providers.compactSearchEvidence(sources, {maxChars: 420, maxResults: 3});
  assert.ok(compact.length <= 420);
  assert.match(compact, /Первый/);
  assert.match(compact, /Второй/);
  assert.doesNotMatch(compact, /Дубликат|https:/);
  assert.equal(sources.length, 3);
});
