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
