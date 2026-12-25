import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../desktop/src/desktop-agent.js', import.meta.url), 'utf8');

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      const next = force === undefined ? !set.has(c) : Boolean(force);
      if (next) set.add(c);
      else set.delete(c);
      return next;
    },
  };
}

function makeEl(id = '', initialClasses = []) {
  const attrs = {};
  let clicked = false;
  let removed = false;
  return {
    id,
    hidden: false,
    textContent: '',
    dataset: {},
    classList: createClassList(initialClasses),
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k]; },
    querySelector() { return null; },
    click() { clicked = true; },
    remove() { removed = true; },
    get _clicked() { return clicked; },
    get _removed() { return removed; },
  };
}

function createHarness({ androidSaveResult = 'Download/report.pdf', withAndroid = true, overlays = [], elements = {}, invokeImpl = async () => '' } = {}) {
  const saveCalls = [];
  const invokeCalls = [];
  const toast = makeEl('toast');
  const toastText = makeEl('toastText');
  const allEls = { toast, toastText, ...elements };

  const androidBridge = withAndroid
    ? {
        isAvailable: () => true,
        getWindowInsets: () => '{}',
        setSystemBarsTheme: () => {},
        saveBase64File: (b64, filename, mime) => {
          saveCalls.push({ b64, filename, mime });
          return androidSaveResult;
        },
      }
    : undefined;

  const invoke = async (name, args) => {
    if (name === 'set_trust_mode') return;
    invokeCalls.push({ name, args });
    return invokeImpl(name, args);
  };

  const windowObj = {
    __TAURI__: { core: { invoke } },
    AndroidAgentBridge: androidBridge,
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: () => {},
    visualViewport: null,
  };

  const documentObj = {
    documentElement: { style: { setProperty: () => {} }, dataset: {} },
    body: { classList: createClassList(), appendChild: () => {} },
    getElementById: (id) => allEls[id] || null,
    querySelectorAll: (sel) => (String(sel).includes('.agent-confirm-overlay') ? overlays : []),
    querySelector: () => null,
    createElement: () => makeEl(),
  };

  const env = vm.createContext({
    window: windowObj,
    document: documentObj,
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { maxTouchPoints: 0 },
    btoa: (bin) => Buffer.from(bin, 'binary').toString('base64'),
    setTimeout: () => 0,
    clearTimeout: () => {},
    MutationObserver: class { observe() {} },
    Uint8Array,
    Promise,
  });

  vm.runInContext(
    source.slice(0, source.indexOf('  hookSendChat();')) + `
      window.__testSetState = (opts) => {
        if (opts.ws !== undefined) workspace = opts.ws;
        if (opts.mode !== undefined) agentMode = opts.mode;
        if (opts.planBadge !== undefined) planModeBadge = opts.planBadge;
        if (opts.emptyBtn !== undefined) emptyFolderBtn = opts.emptyBtn;
        if (opts.folderChip !== undefined) folderChip = opts.folderChip;
        if (opts.folderChipName !== undefined) folderChipName = opts.folderChipName;
        if (opts.trustBtn !== undefined) trustBtn = opts.trustBtn;
      };
      window.__testUpdateUI = () => updateDesktopUI();
    })();`,
    env
  );

  return { window: windowObj, saveCalls, invokeCalls, toast, toastText };
}

test('__AEZAKAMI_ANDROID_BACK__ closes overlays and composer + menu before exiting', () => {
  const plusMenu = makeEl('composerSecondaryTools', ['is-open']);
  const plusBtn = makeEl('mobileToolsBtn');
  plusBtn.setAttribute('aria-expanded', 'true');
  const confirmOverlay = makeEl('ov1', ['agent-confirm-overlay']);

  const h = createHarness({
    overlays: [confirmOverlay],
    elements: { composerSecondaryTools: plusMenu, mobileToolsBtn: plusBtn },
  });

  assert.equal(h.window.__aezCloseTopOverlay(), true);
  assert.equal(confirmOverlay._removed, true);

  // After overlay is removed, next back press should close the + menu.
  h.overlaysCleared = true;
  const h2 = createHarness({
    overlays: [],
    elements: { composerSecondaryTools: plusMenu, mobileToolsBtn: plusBtn },
  });
  assert.equal(h2.window.__AEZAKAMI_ANDROID_BACK__(), true);
  assert.equal(plusMenu.classList.contains('is-open'), false);
  assert.equal(plusBtn.getAttribute('aria-expanded'), 'false');

  // With nothing open, back returns false so Android moves app to background.
  assert.equal(h2.window.__AEZAKAMI_ANDROID_BACK__(), false);
});

test('__aezSaveBlob calls AndroidAgentBridge.saveBase64File and updates toast', async () => {
  const h = createHarness({ androidSaveResult: 'Download/отчёт.pdf', withAndroid: true });
  const fakeBlob = {
    type: 'application/pdf',
    arrayBuffer: async () => new Uint8Array([37, 80, 68, 70]).buffer,
  };
  const ok = await h.window.__aezSaveBlob(fakeBlob, 'отчёт.pdf');
  assert.equal(ok, true);
  assert.equal(h.saveCalls.length, 1);
  assert.equal(h.saveCalls[0].b64, Buffer.from('%PDF').toString('base64'));
  assert.equal(h.saveCalls[0].filename, 'отчёт.pdf');
  assert.equal(h.saveCalls[0].mime, 'application/pdf');
  assert.match(h.toastText.textContent, /отчёт\.pdf/);
  assert.equal(h.toast.classList.contains('visible'), true);

  const webOnly = createHarness({ withAndroid: false });
  assert.equal(await webOnly.window.__aezSaveBlob(fakeBlob, 'отчёт.pdf'), false);
});

test('__aezExtractPdfText invokes extract_pdf_base64 IPC', async () => {
  const h = createHarness({
    withAndroid: false,
    invokeImpl: async (name, args) => {
      assert.equal(name, 'extract_pdf_base64');
      assert.equal(args.base64Data, Buffer.from('PDFDATA').toString('base64'));
      return 'Extracted PDF text';
    },
  });
  const pdfBytes = new Uint8Array(Buffer.from('PDFDATA'));
  const text = await h.window.__aezExtractPdfText(pdfBytes);
  assert.equal(text, 'Extracted PDF text');
});

test('updateDesktopUI shows План badge only when plan mode is active', () => {
  const planBadge = makeEl('desktopPlanBadge');
  const emptyBtn = makeEl('desktopEmptyFolderBtn');
  const folderChip = makeEl('desktopFolderChip');
  const folderChipName = makeEl();
  const trustBtn = makeEl('desktopTrustBtn');
  const h = createHarness({ withAndroid: false });

  h.window.__testSetState({
    ws: { name: 'proj', path: '/tmp/proj', is_git_repo: false },
    mode: 'plan',
    planBadge,
    emptyBtn,
    folderChip,
    folderChipName,
    trustBtn,
  });
  h.window.__testUpdateUI();
  assert.equal(planBadge.hidden, false);
  assert.equal(emptyBtn.hidden, true);

  h.window.__testSetState({ mode: 'act', ws: null });
  h.window.__testUpdateUI();
  assert.equal(planBadge.hidden, true);
  assert.equal(emptyBtn.hidden, false);
});
