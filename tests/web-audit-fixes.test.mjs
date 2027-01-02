import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import vm from 'node:vm';

const appSrc = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const previewSrc = readFileSync(new URL('../preview.js', import.meta.url), 'utf8');
const providersSrc = readFileSync(new URL('../providers.js', import.meta.url), 'utf8');

test('openArtifactInNewTab wraps HTML inside sandboxed iframe without allow-same-origin', () => {
  const start = appSrc.indexOf('  function escapeHtmlAttr(');
  const end = appSrc.indexOf('  function openArtifactPreview(');
  assert.ok(start > 0 && end > start, 'helpers found in app.js');
  const slice = appSrc.slice(start, end);

  let capturedHtml = '';
  const openedUrls = [];
  const env = vm.createContext({
    activeArtifactMeta: {
      blobUrl: '',
      previewKind: 'html',
      lang: 'html',
      title: 'Test <Preview>',
      filename: 'evil.html',
    },
    activeArtifactCode: '<script>alert(localStorage.getItem("secret"))</script>" onclick="x()',
    escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    window: {
      open: (url) => openedUrls.push(url),
    },
    Blob: class FakeBlob {
      constructor(parts) {
        capturedHtml = parts.join('');
      }
    },
    URL: {
      createObjectURL: () => 'blob:https://chat.qualby.ru/safe-wrapper',
      revokeObjectURL: () => {},
    },
    setTimeout: () => 0,
    showToast: () => {},
    document: { createElement: () => ({}), body: { appendChild: () => {} } },
  });

  vm.runInContext(slice, env);
  env.openArtifactInNewTab();

  assert.equal(openedUrls.length, 1);
  assert.match(capturedHtml, /<iframe\s+sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"/);
  assert.doesNotMatch(capturedHtml, /allow-same-origin/i);
  assert.doesNotMatch(capturedHtml, /<script>/i);
  assert.match(capturedHtml, /srcdoc="&lt;!doctype html&gt;/i);
  assert.match(capturedHtml, /&lt;script&gt;alert/);
});

test('extractPdfTextFromBuffer extracts Flate-compressed Cyrillic ToUnicode and UTF-16BE text', async () => {
  const windowObj = {};
  const ctx = vm.createContext({
    window: windowObj,
    navigator: { userAgent: 'node' },
    document: {},
    DecompressionStream: globalThis.DecompressionStream,
    TextDecoder: globalThis.TextDecoder,
    Uint8Array: globalThis.Uint8Array,
    DataView: globalThis.DataView,
    ArrayBuffer: globalThis.ArrayBuffer,
    URL: globalThis.URL,
    Blob: globalThis.Blob,
  });
  vm.runInContext(previewSrc, ctx);

  const cmap = [
    '/CIDInit /ProcSet findresource begin',
    'beginbfchar',
    '<0001> <041F>', // П
    '<0002> <0440>', // р
    '<0003> <0438>', // и
    '<0004> <0432>', // в
    '<0005> <0435>', // е
    '<0006> <0442>', // т
    'endbfchar',
    'end',
  ].join('\n');

  const contentStream = [
    'BT',
    '/F1 12 Tf',
    '<000100020003000400050006> Tj',
    'T*',
    '<FEFF0020041C04380440> Tj', // " Мир" in UTF-16BE
    'ET',
  ].join('\n');

  const cmapComp = deflateSync(Buffer.from(cmap, 'latin1'));
  const contentComp = deflateSync(Buffer.from(contentStream, 'latin1'));

  const pdfBytes = Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length ' + cmapComp.length + ' >>\nstream\n', 'latin1'),
    cmapComp,
    Buffer.from('\nendstream\nendobj\n2 0 obj\n<< /Filter /FlateDecode /Length ' + contentComp.length + ' >>\nstream\n', 'latin1'),
    contentComp,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);

  const extracted = await windowObj.QChatPreview.extractPdfTextFromBuffer(pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength));
  assert.match(extracted, /Привет/);
  assert.match(extracted, /Мир/);
});

test('providers.js includes extracted PDF text in message content and char estimates', () => {
  const estStart = providersSrc.indexOf('  function estimateMessagesInputChars(');
  const estEnd = providersSrc.indexOf('  function finalizeUsageStats(');
  const buildStart = providersSrc.indexOf('  function buildOpenAIMessageContent(');
  const buildEnd = providersSrc.indexOf('  async function sendBuiltinChat(');
  assert.ok(estStart > 0 && buildStart > 0);

  const env = vm.createContext({});
  vm.runInContext(providersSrc.slice(estStart, estEnd) + '\n' + providersSrc.slice(buildStart, buildEnd), env);

  const msg = {
    role: 'user',
    content: 'Суммаризируй PDF',
    attachments: [{ kind: 'pdf', name: 'report.pdf', text: 'Текст из документа' }],
  };

  const openaiContent = env.buildOpenAIMessageContent(msg);
  assert.equal(typeof openaiContent, 'string');
  assert.match(openaiContent, /<file name="report\.pdf">/);
  assert.match(openaiContent, /Текст из документа/);

  const anthropicContent = env.buildAnthropicMessageContent(msg);
  assert.equal(typeof anthropicContent, 'string');
  assert.match(anthropicContent, /<file name="report\.pdf">/);
  assert.match(anthropicContent, /Текст из документа/);

  const chars = env.estimateMessagesInputChars([msg], '');
  assert.ok(chars >= 'Суммаризируй PDF'.length + 'Текст из документа'.length);
});

test('closeTopWebLayer closes agentDownloadModal before stopChatRun', () => {
  const start = appSrc.indexOf('    function closeTopWebLayer(');
  const end = appSrc.indexOf('    window.__aezCloseTopWebLayer =');
  assert.ok(start > 0 && end > start, 'closeTopWebLayer found');
  const slice = appSrc.slice(start, end);

  const events = [];
  const makeModal = (active = false) => ({ classList: { contains: (cls) => cls === 'active' && active } });
  const hiddenEl = () => ({ hidden: true, setAttribute: () => {} });

  const env = vm.createContext({
    isAnyM3SelectOpen: () => false,
    closeAllM3Selects: () => {},
    activeChatMenuState: null,
    closeChatItemMenu: () => {},
    closeUsagePopover: () => {},
    closeMobileToolsDrawer: () => {},
    closeArtifactPreview: () => {},
    closeModelPopover: () => {},
    settleConfirm: () => {},
    closeMobileSidebar: () => {},
    closeModal: (m) => events.push(m.name),
    isChatRunning: () => true,
    stopChatRun: () => events.push('stopChatRun'),
    activeChatId: 'chat-1',
    viewingProjectId: null,
    els: {
      usagePopover: hiddenEl(),
      personaPopover: hiddenEl(),
      personaBtn: { setAttribute: () => {} },
      reasoningPopover: hiddenEl(),
      reasoningBtn: { setAttribute: () => {} },
      composerSecondaryTools: { classList: { contains: () => false } },
      lightboxModal: makeModal(false),
      artifactModal: makeModal(false),
      modelPopover: hiddenEl(),
      confirmModal: makeModal(false),
      agentDownloadModal: { name: 'agentDownloadModal', classList: { contains: (c) => c === 'active' } },
      projectModal: makeModal(false),
      personaModal: makeModal(false),
      settingsModal: makeModal(false),
      exportModal: makeModal(false),
      appShell: { classList: { contains: () => false } },
    },
  });

  vm.runInContext(slice, env);
  const closed = env.closeTopWebLayer({ allowStopRun: true });
  assert.equal(closed, true);
  assert.deepEqual(events, ['agentDownloadModal']);
});

test('first title uses one cloud request without tools and preserves a manual rename', async () => {
  const start = appSrc.indexOf('  function makeChatTitle(');
  const end = appSrc.indexOf('  let toastClearTimer', start);
  const message = { role: 'user', content: 'Как оформить рекламу' };
  const chat = { id: 'one', title: message.content };
  const requests = [];
  let finishRequest;
  const ctx = vm.createContext({
    AbortController, URL, setTimeout, clearTimeout,
    chats: [chat], activeChatId: chat.id,
    isLocalProviderId: (id) => id === 'local_llm' || id === 'ollama',
    isLocalEndpoint: (url) => url?.includes('localhost'),
    cloudChatAccount: () => 'same-account',
    getRuntimeSettings: () => ({}),
    stripThinkBlocks: (text) => text,
    closeUnclosedThink: (text) => text,
    updateHeaderStatus() {}, saveChats() {}, scheduleCloudChatSync() {}, renderChatList() {},
    sendChat(options) {
      requests.push(options);
      return new Promise((resolve) => {
        finishRequest = (result) => {
          options.onDelta(result.text);
          resolve(result);
        };
      });
    },
  });
  vm.runInContext(appSrc.slice(start, end), ctx);
  for (const config of [
    { providerId: 'local_llm' },
    { providerId: 'ollama', baseUrl: 'https://example.com' },
    { providerId: 'custom', baseUrl: 'http://192.168.1.10:1234' },
  ]) await ctx.generateFirstChatTitle(chat, message, config);
  assert.equal(requests.length, 0);

  const cloud = { providerId: 'qualby_builtin', activeProjectId: 'project' };
  const first = ctx.generateFirstChatTitle(chat, message, cloud);
  await ctx.generateFirstChatTitle(chat, message, cloud);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].skipDesktopAgent, true);
  assert.equal(requests[0].settings.activeProjectId, '');
  finishRequest({ text: '"Оформление рекламы"' });
  await first;
  assert.equal(chat.title, 'Оформление рекламы');

  const renamed = { id: 'two', title: message.content };
  ctx.chats.push(renamed);
  const second = ctx.generateFirstChatTitle(renamed, message, { providerId: 'openai', baseUrl: 'https://api.openai.com' });
  renamed.title = 'Моё название';
  renamed.titleManuallySet = true;
  finishRequest({ text: 'Автоматическое название' });
  await second;
  assert.equal(renamed.title, 'Моё название');
});

test('thinking text remains stable during idle updates and reflects the current phase', () => {
  const markdownSrc = readFileSync(new URL('../markdown.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({
    window: {},
    document: {},
    setInterval() { assert.fail('The thinking label must never start a phrase ticker'); },
  });
  vm.runInContext(markdownSrc, ctx);
  const render = ctx.window.QChatMarkdown.renderMarkdown;
  assert.match(render('', { streaming: true }), /Жду ответ…/);
  assert.match(render('<think>Первая мысль', { streaming: true, elapsedSec: 9 }), /Размышляю…/);
  assert.match(render('<think>Первая мысль', { streaming: true, elapsedSec: 16 }), /Размышляю…/);
  assert.match(render('', { streaming: true, stalled: true }), /Давно нет ответа/);
  assert.match(render('<think>Готово</think>Ответ'), /Размышления/);
});

test('custom accents keep links readable on light and OLED surfaces', () => {
  const source = readFileSync(new URL('../theme-init.js', import.meta.url), 'utf8');
  const colors = new Map();
  const window = { matchMedia: () => ({ matches: false }) };
  const ctx = vm.createContext({
    window,
    localStorage: { getItem: () => null },
    document: {
      documentElement: {
        dataset: {},
        style: {
          setProperty: (role, value) => colors.set(role, value),
          removeProperty: (role) => colors.delete(role),
        },
      },
      querySelectorAll: () => [],
    },
  });
  vm.runInContext(source, ctx);
  function brightness(hex) {
    return hex.slice(1).match(/../g).reduce((total, pair, index) => {
      const value = parseInt(pair, 16) / 255;
      const channel = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      return total + channel * [0.2126, 0.7152, 0.0722][index];
    }, 0);
  }
  for (const [theme, themeAccent] of [['light', '#A9C7FF'], ['oled', '#000000']]) {
    window.QChatAppearance.apply({ theme, themeAccent });
    const ink = brightness(colors.get('--md-primary')) + 0.05;
    for (const role of ['--md-surface', '--md-surface-container-highest']) {
      const surface = brightness(colors.get(role)) + 0.05;
      assert.ok(Math.max(ink, surface) / Math.min(ink, surface) >= 4.5, `${theme}: ${role}`);
    }
    if (theme === 'oled') assert.equal(colors.get('--md-surface'), '#000000');
  }
});

test('markdown.js renders LaTeX formulas alongside currency dollars without breaking prices or XSS', () => {
  const markdownSrc = readFileSync(new URL('../markdown.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ window: {}, document: {} });
  vm.runInContext(markdownSrc, ctx);
  const render = ctx.window.QChatMarkdown.renderMarkdown;

  const prices = render('- Вход за 1М: $0.2688 $\\rightarrow$ $0.60\n- Выход за 1М: $1.2096 $\\rightarrow$ $1.80');
  assert.match(prices, /\$0\.2688 <span class="math-inline">→<\/span> \$0\.60/);
  assert.match(prices, /\$1\.2096 <span class="math-inline">→<\/span> \$1\.80/);
  assert.doesNotMatch(prices, /\\rightarrow/);

  const currencyOnly = render('Цена выросла с $10 до $20 (диапазон $5-$10).');
  assert.match(currencyOnly, /\$10 до \$20/);
  assert.match(currencyOnly, /\$5-\$10/);
  assert.doesNotMatch(currencyOnly, /class="math-inline"/);

  const richMath = render('Формула $\\alpha + \\beta \\le \\gamma$, $E = mc^2$, $x_1 \\in \\mathbb{R}$, \\(a \\neq b\\).\n\n$$\nx = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}\n$$');
  assert.match(richMath, /α \+ β ≤ γ/);
  assert.match(richMath, /E = mc<sup>2<\/sup>/);
  assert.match(richMath, /x<sub>1<\/sub> ∈ <span class="math-bb">ℝ<\/span>/);
  assert.match(richMath, /a ≠ b/);
  assert.match(richMath, /class="math-display"/);
  assert.match(richMath, /class="math-frac"/);
  assert.match(richMath, /class="math-sqrt"/);

  const codeUntouched = render('Код `const x = "$0.5 $\\rightarrow$ $1";` и XSS $\\text{<img src=x onerror=alert(1)>}$');
  assert.match(codeUntouched, /<code>const x = &quot;\$0\.5 \$\\rightarrow\$ \$1&quot;;<\/code>/);
  assert.doesNotMatch(codeUntouched, /<img/);
  assert.match(codeUntouched, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('preview.js renders Android native PDF pages via PdfRenderer bridge and closes session on cleanup', async () => {
  const previewSrc = readFileSync(new URL('../preview.js', import.meta.url), 'utf8');
  const closed = [];
  const renderedPages = [];
  function makeEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      innerHTML: '',
      src: '',
      alt: '',
      type: '',
      dataset: {},
      children: [],
      clientWidth: 390,
      listeners: {},
      appendChild(child) { this.children.push(child); return child; },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
    };
    return el;
  }
  const win = {
    devicePixelRatio: 2,
    AndroidAgentBridge: {
      openPdfPreview(b64) {
        assert.ok(b64.length > 0);
        return JSON.stringify({ id: 'pdf-sess-1', pageCount: 2 });
      },
      renderPdfPage(id, idx, width) {
        renderedPages.push({ id, idx, width });
        return `data:image/jpeg;base64,PAGE_${idx}`;
      },
      closePdfPreview(id) {
        closed.push(id);
      },
    },
  };
  const ctx = vm.createContext({
    window: win,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 15; SM-S931B)' },
    document: { createElement: makeEl },
    requestAnimationFrame: (fn) => fn(),
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    Uint8Array,
    JSON,
  });
  vm.runInContext(previewSrc, ctx);
  const container = makeEl('div');
  const cleanup = ctx.window.QChatPreview.renderPdfView(container, '', 'test.pdf', {
    pdfBytes: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(renderedPages.length, 2);
  assert.equal(renderedPages[0].id, 'pdf-sess-1');
  assert.equal(renderedPages[0].idx, 0);
  assert.equal(renderedPages[1].idx, 1);
  assert.equal(typeof cleanup, 'function');
  cleanup();
  assert.deepEqual(closed, ['pdf-sess-1']);

  // Fallback mobile browser card must not contain em-dash
  const mobileCtx = vm.createContext({
    window: {},
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
    document: { createElement: makeEl },
    Uint8Array,
  });
  vm.runInContext(previewSrc, mobileCtx);
  const fbContainer = makeEl('div');
  mobileCtx.window.QChatPreview.renderPdfView(fbContainer, 'blob:fake', 'doc.pdf', { plainText: 'Hello PDF' });
  const serialized = JSON.stringify(fbContainer);
  assert.doesNotMatch(serialized, /—/);
  assert.match(serialized, /Hello PDF/);
});

test('Android TinyASR dictation defaults to enabled when no preference is stored', () => {
  const appSrc = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /function localDictationPrefs\(\)[\s\S]{0,360}return \{ enabled: true, language: "ru" \}/);
});

test('Settings modal footer with Save/Check and credits stays pinned outside scrollable modal-body', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  const modalStart = html.indexOf('id="settingsModal"');
  const exportStart = html.indexOf('id="exportModal"');
  assert.ok(modalStart >= 0 && exportStart > modalStart);
  const settingsBlock = html.slice(modalStart, exportStart);
  const footerIdx = settingsBlock.indexOf('id="settingsModalFooter"');
  const actionsIdx = settingsBlock.indexOf('id="settingsModalActions"');
  const creditsIdx = settingsBlock.indexOf('class="settings-credits"');
  assert.ok(footerIdx > 0 && actionsIdx > footerIdx && creditsIdx > actionsIdx);
  assert.match(css, /#settingsModal \.modal-body\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /#settingsModal \.settings-modal-footer\s*\{[^}]*flex-shrink:\s*0/);
});

test('Live Mode uses unified M3 Expressive scallop overlay, streaming TTS, and symmetrical 5-bar icon', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const speechKt = readFileSync(
    new URL('../desktop/src-tauri/gen/android/app/src/main/java/ru/qualby/aezakamiai/AndroidSpeechOutput.kt', import.meta.url),
    'utf8'
  );
  assert.match(html, /id="liveVoiceOverlay"/);
  assert.match(html, /id="liveVoiceEmblem"/);
  assert.match(html, /<line x1="4" y1="10\.5" x2="4" y2="13\.5"\/>\s*<line x1="8" y1="7" x2="8" y2="17"\/>\s*<line x1="12" y1="4" x2="12" y2="20"\/>\s*<line x1="16" y1="7" x2="16" y2="17"\/>\s*<line x1="20" y1="10\.5" x2="20" y2="13\.5"\/>/);
  assert.match(appSrc, /runtime\.reasoningEffort = "none"/);
  assert.match(appSrc, /function feedLiveVoiceDelta\(/);
  assert.match(appSrc, /bridge\.enqueueSpeech\(/);
  assert.match(speechKt, /fun enqueue\(/);
});

test('markdown.js preserves multiplication, snake_case, and repeated delimiters while rendering bold-italic', () => {
  const markdownSrc = readFileSync(new URL('../markdown.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ window: {}, document: {} });
  vm.runInContext(markdownSrc, ctx);
  const render = ctx.window.QChatMarkdown.renderMarkdown;

  const out = render('2 * 3 * 4 = 24, my__var__name, ***жирный курсив***, *курсив*, __жирный__, см. *** и ***** и _____ и ~~~~~');
  assert.match(out, /2 \* 3 \* 4 = 24/);
  assert.match(out, /my__var__name/);
  assert.match(out, /<strong><em>жирный курсив<\/em><\/strong>/);
  assert.match(out, /<em>курсив<\/em>/);
  assert.match(out, /<strong>жирный<\/strong>/);
  assert.match(out, /см\. \*\*\* и \*\*\*\*\* и _____ и ~~~~~/);
  assert.doesNotMatch(out, /<em>\*<\/em>|<strong>\*<\/strong>|<strong>_<\/strong>|<del>~<\/del>/);
});

test('one-click Telegram login passes JSON headers, abortable timeout signal, settings options, and HTTP status on 403', async () => {
  const providersSrc = readFileSync(new URL('../providers.js', import.meta.url), 'utf8');
  const seenCalls = [];
  const ctx = vm.createContext({
    window: { QCHAT_DEFAULT_CONFIG: { webApiUrl: 'https://nethers-gemini.qualbyy.workers.dev/web', yandexProxyUrl: 'https://functions.yandexcloud.net/relay' } },
    URL,
    URLSearchParams,
    AbortSignal,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    fetch: async (url, init) => {
      seenCalls.push({ url: String(url), init });
      if (String(init?.body || '').includes('banned_code')) {
        return {
          ok: false,
          status: 403,
          json: async () => ({ error: 'Доступ ограничен администратором.' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ code: 'abcdefghijkl1234', pollSecret: 'secret_0123456789abcdef0123456789abcdef', botUrl: 'https://t.me/bot?start=login_x' }),
      };
    },
  });
  vm.runInContext(providersSrc, ctx);
  const settings = {
    webApiUrl: 'https://nethers-gemini.qualbyy.workers.dev/web',
    proxyMode: 'custom',
    customProxyUrl: 'https://proxy.example.com/relay',
    useCustomProxyForBuiltin: true,
  };
  await ctx.window.QChatProviders.startTelegramLogin(settings, 'chat.qualby.ru');
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].url, 'https://proxy.example.com/relay');
  assert.equal(seenCalls[0].init.headers['Content-Type'], 'application/json');
  assert.ok(seenCalls[0].init.signal instanceof AbortSignal);

  await assert.rejects(
    () => ctx.window.QChatProviders.pollTelegramLogin(settings, 'banned_code1234', 'secret_0123456789abcdef0123456789abcdef'),
    (err) => err?.status === 403 && /Доступ ограничен/.test(err?.message || '')
  );
});

test('all locale files include persona.mode_* keys and contain no em-dashes', () => {
  for (const lang of ['ru', 'en', 'de', 'es', 'zh']) {
    const raw = readFileSync(new URL(`../locales/${lang}.json`, import.meta.url), 'utf8');
    const json = JSON.parse(raw);
    for (const key of ['persona.mode_aria', 'persona.mode_active_tip', 'persona.mode_choose', 'persona.mode_active_aria']) {
      assert.ok(typeof json[key] === 'string' && json[key].length > 0, `${lang}.json missing ${key}`);
    }
    const withEmDash = Object.entries(json).filter(([, v]) => typeof v === 'string' && v.includes('—')).map(([k]) => k);
    assert.deepEqual(withEmDash, [], `${lang}.json has em-dashes in: ${withEmDash.join(', ')}`);
  }
});

test('markdown.js renders Live Window HTML artifact card with live thumbnail, human title, and overflow menu', () => {
  const markdownSrc = readFileSync(new URL('../markdown.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ window: {}, document: {} });
  vm.runInContext(markdownSrc, ctx);
  const render = ctx.window.QChatMarkdown.renderMarkdown;

  const html = render('```html landing.html\n<!doctype html><html><head><title>Кофейня Смена</title></head><body><h1>Привет</h1></body></html>\n```');
  assert.match(html, /class="code-block artifact-card is-ready is-web"/);
  assert.match(html, /class="artifact-live-thumb"/);
  assert.match(html, /class="artifact-thumb-iframe" sandbox=""/);
  assert.match(html, /<div class="artifact-card-title">Кофейня Смена<\/div>/);
  assert.match(html, /<div class="artifact-card-meta">landing\.html · /);
  assert.match(html, /class="artifact-more-btn"/);
  assert.match(html, /class="artifact-more-menu" role="menu" hidden/);

  // Streaming HTML block must NOT render live thumbnail yet
  const streamingHtml = render('```html landing.html\n<!doctype html><html><body><h1>Пишу', { streaming: true });
  assert.match(streamingHtml, /artifact-card is-generating/);
  assert.doesNotMatch(streamingHtml, /artifact-live-thumb/);
});

test('desktop-agent mid-run steering drains text notes for active chat and exposes session edits bar helpers', () => {
  const appSrc = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const agentSrc = readFileSync(new URL('../desktop/src/desktop-agent.js', import.meta.url), 'utf8');
  assert.match(appSrc, /window\.__aezDrainSteeringForChat\s*=/);
  assert.match(appSrc, /Подруливание · подхватит на следующем шаге/);
  assert.match(appSrc, /aria-label", "Отправить сейчас"/);
  assert.doesNotMatch(appSrc, /nowBtn\.textContent\s*=\s*"Сейчас"/);
  assert.match(agentSrc, /function drainMidRunSteering\(apiMessages, steps, msgId, runChatId = null\)/);
  assert.match(agentSrc, /function collectSessionEdits\(\)/);
  assert.match(agentSrc, /function refreshSessionEditsBar\(\)/);
  assert.match(agentSrc, /agent-session-edits-bar/);
  assert.match(agentSrc, /aez-icon-btn/);
  assert.doesNotMatch(agentSrc, /openBtn\.textContent\s*=\s*"Открыть"/);
});

test('formatDiffHtml parses unified hunks, dual line numbers, strips headers, falls back cleanly, and escapes HTML', () => {
  const agentSrc = readFileSync(new URL('../desktop/src/desktop-agent.js', import.meta.url), 'utf8');
  const escMatch = agentSrc.match(/function escHtml\(str\)[\s\S]*?\n  \}/);
  const splitMatch = agentSrc.match(/function splitDisplayPath\(rawPath\)[\s\S]*?\n  \}/);
  const diffMatch = agentSrc.match(/function formatDiffHtml\(diff, opts = \{\}\)[\s\S]*?\n  \}/);
  assert.ok(escMatch && splitMatch && diffMatch, 'expected diff helpers to exist');

  const ctx = vm.createContext({});
  vm.runInContext(`${escMatch[0]}\n${splitMatch[0]}\n${diffMatch[0]}`, ctx);

  const unified = [
    '--- a/src/ui/composer.js',
    '+++ b/src/ui/composer.js',
    '@@ -12,3 +12,4 @@ function renderComposer()',
    ' const height = 36;',
    '-const label = "<script>";',
    '+const label = "safe";',
    '+const icon = true;',
  ].join('\n');

  const html = ctx.formatDiffHtml(unified);
  assert.match(html, /class="aez-diff" role="region"/);
  assert.match(html, /class="aez-file-dir">src\/ui\/<\/span><span class="aez-file-name">composer\.js<\/span>/);
  assert.match(html, /class="agent-diff-line-add">\+2<\/span><span class="agent-diff-line-del">-1<\/span>/);
  assert.match(html, /class="aez-diff-hunk-badge">@@ -12,3 \+12,4 @@<\/span>/);
  assert.match(html, /class="aez-diff-hunk-ctx">function renderComposer\(\)<\/span>/);
  assert.match(html, /<span class="aez-diff-ln is-old">12<\/span><span class="aez-diff-ln is-new">12<\/span>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /--- a\/src/);
  assert.doesNotMatch(html, /\+\+\+ b\/src/);

  const plainHtml = ctx.formatDiffHtml('-old line\n+new line');
  assert.match(plainHtml, /class="aez-diff aez-diff--plain"/);
  assert.match(plainHtml, /class="aez-diff-row is-del"/);
  assert.match(plainHtml, /class="aez-diff-row is-add"/);
});
