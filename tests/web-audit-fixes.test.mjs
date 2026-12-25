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
