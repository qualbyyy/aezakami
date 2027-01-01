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
        if (opts.githubChip !== undefined) githubChip = opts.githubChip;
        if (opts.githubChipName !== undefined) githubChipName = opts.githubChipName;
        if (opts.github !== undefined) githubStatus = opts.github;
        if (opts.trustBtn !== undefined) trustBtn = opts.trustBtn;
      };
      window.__testUpdateUI = () => updateDesktopUI();
      window.__testGetTools = () => getToolDefs(false, false, true);
      window.__testExecuteTool = (name, args) => executeTool(name, args, [], undefined);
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
  assert.equal(emptyBtn.hidden, true);
});

test('DSML spaced double-pipe unclosed invoke with JSON body parses and strips cleanly', () => {
  const h = createHarness({ withAndroid: false });
  const tools = h.window.__AEZAKAMI_AGENT_TOOLS__;
  const screenshotPayload = [
    '< | | DSML | | calls>',
    '< | | DSML | | invoke name="tool_call">',
    '{"name":"inspect_folder","arguments":{"path":"","max_depth":3}}',
  ].join('\n');

  const calls = tools.parseXmlToolCalls(screenshotPayload);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'inspect_folder');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].args)), { path: '', max_depth: 3 });

  assert.equal(tools.stripToolCallMarkup(screenshotPayload), '');
  assert.equal(tools.stripToolCallMarkup('Готово.\n' + screenshotPayload), 'Готово.');

  const closedJsonInvoke =
    '<｜DSML｜calls><｜DSML｜invoke name="inspect_folder">{"path":"docs","max_depth":2}</｜DSML｜invoke></｜DSML｜calls>';
  const calls2 = tools.parseXmlToolCalls(closedJsonInvoke);
  assert.equal(calls2.length, 1);
  assert.equal(calls2[0].name, 'inspect_folder');
  assert.deepEqual(JSON.parse(JSON.stringify(calls2[0].args)), { path: 'docs', max_depth: 2 });
  assert.equal(tools.stripToolCallMarkup(closedJsonInvoke), '');

  const unclosedToolCall = '<tool_call>{"name":"read_file","arguments":{"path":"README.md"}}';
  const calls3 = tools.parseXmlToolCalls(unclosedToolCall);
  assert.equal(calls3.length, 1);
  assert.equal(calls3[0].name, 'read_file');
  assert.deepEqual(JSON.parse(JSON.stringify(calls3[0].args)), { path: 'README.md' });

  // Unclosed truncated invoke before a valid closed invoke must not swallow the second call or emit empty args
  const truncatedThenValid =
    '<｜DSML｜invoke name="read_file">{"path":"cut\n<｜DSML｜invoke name="inspect_folder">{"path":"src"}</｜DSML｜invoke>';
  const calls4 = tools.parseXmlToolCalls(truncatedThenValid);
  assert.equal(calls4.length, 1);
  assert.equal(calls4[0].name, 'inspect_folder');
  assert.deepEqual(JSON.parse(JSON.stringify(calls4[0].args)), { path: 'src' });
});

test('skill slash tokens are detected and expanded cleanly without breaking indentation', () => {
  const h = createHarness({ withAndroid: false });
  const tools = h.window.__AEZAKAMI_AGENT_TOOLS__;

  const text = '/Конспект и шпаргалка\n```py\ndef f():\n    return 1\n```';
  const ranges = tools.findSkillTokenRanges(text);
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].start, 0);
  assert.equal(ranges[0].token, '/Конспект и шпаргалка');

  const expanded = tools.expandSkillTokensInText(text);
  assert.match(expanded, /Конспект\.md/);
  assert.equal(expanded.includes('    return 1'), true, 'must preserve 4-space indentation');
  assert.ok(!expanded.includes('/Конспект и шпаргалка'));
});

test('updateDesktopUI shows folder and GitHub chips only for active selections', () => {
  const folderChip = makeEl('desktopFolderChip');
  const folderChipName = makeEl();
  const githubChip = makeEl('desktopGithubChip');
  const githubChipName = makeEl();
  const trustBtn = makeEl('desktopTrustBtn');
  const h = createHarness({ withAndroid: false });

  h.window.__testSetState({
    ws: null,
    mode: 'act',
    folderChip,
    folderChipName,
    githubChip,
    githubChipName,
    github: { connected: false, activeRepo: null, activeBranch: null },
    trustBtn,
  });
  h.window.__testUpdateUI();
  assert.equal(folderChip.hidden, true);
  assert.equal(githubChip.hidden, true);
  assert.equal(githubChip.dataset.active, 'false');

  h.window.__testSetState({
    ws: { name: 'aezakami', path: '/tmp/aezakami', is_git_repo: true },
    github: { connected: true, login: 'qualbyyy', activeRepo: 'qualbyyy/aezakami', activeBranch: 'main' },
  });
  h.window.__testUpdateUI();
  assert.equal(folderChip.hidden, false);
  assert.equal(folderChip.dataset.active, 'true');
  assert.equal(githubChip.hidden, false);
  assert.equal(githubChip.dataset.active, 'true');
});

test('Android gives write and read tools priority in short contexts, respecting plan mode', () => {
  const h = createHarness();
  h.window.__testSetState({ ws: { name: 'Тест' } });
  const defs = () => Array.from(h.window.__testGetTools(), (item) => item.function);
  const essential = defs().slice(0, 3);
  assert.deepEqual(essential.map((tool) => tool.name), ['edit_file', 'read_file', 'list_dir']);
  // LiteRT keeps only the parameter types and caps descriptions at 64 chars on 2K.
  const cost = essential.reduce((total, { name, description, parameters }) => {
    const { type, properties, required } = parameters;
    const types = Object.fromEntries(Object.entries(properties).map(([key, param]) => [key, { type: param.type }]));
    const compact = { name, description, parameters: { type, properties: types, required } };
    return total + Math.ceil(JSON.stringify(compact).length / 2) + 14;
  }, 0);
  const toolBudget = Math.floor((2048 - Math.floor(2048 / 3) - 220) * 0.34);
  assert.ok(cost <= toolBudget, `Essential tools cost ${cost} of ${toolBudget} tokens`);
  const getNames = () => defs().map((tool) => tool.name);
  h.window.__testSetState({ mode: 'plan' });
  assert.ok(getNames().includes('read_file'));
  assert.ok(!getNames().includes('edit_file'));
});

test('switching agent mode off hides the selected folder until re-enabled', () => {
  const h = createHarness();
  const folderChip = makeEl();
  const folderChipName = makeEl();
  h.window.__testSetState({
    ws: { name: 'Тест', path: '/projects/Тест' },
    folderChip,
    folderChipName,
    trustBtn: makeEl(),
  });
  const agent = h.window.__AEZAKAMI_AGENT_TOOLS__;
  agent.setAgentEnabled(false);
  assert.equal(agent.isAgentActive(), false);
  assert.equal(folderChip.hidden, true);
  assert.equal(folderChip.dataset.active, 'false');
  agent.setAgentEnabled(true);
  assert.equal(agent.isAgentActive(), true);
  assert.equal(folderChip.hidden, false);
  assert.equal(folderChipName.textContent, 'Тест');
});

test('replacement retries a mistaken root label only for a specific file and skips approval with zero matches', async () => {
  const h = createHarness({
    invokeImpl: async (name, args) => {
      assert.equal(name, 'replace_in_files');
      assert.equal(args.dryRun, true);
      if (args.path === 'Тест') throw new Error('Путь не найден (Тест): No such file or directory');
      assert.equal(args.path, 'beta2-test.txt');
      return { filesChanged: 0, totalReplacements: 0, items: [], truncated: false };
    },
  });
  h.window.__testSetState({ ws: { name: 'Тест' } });
  const result = JSON.parse(await h.window.__testExecuteTool('replace_in_files', {
    target: '123', replacement: '456', path: 'Тест', file_pattern: 'beta2-test.txt',
  }));
  assert.equal(result.total_replacements, 0);
  assert.match(result.message, /Совпадений не найдено/);
  assert.equal(h.invokeCalls.length, 2);
});

test('__AEZAKAMI_ANDROID_BACK__ steps back from open + submenu before closing + menu', () => {
  const trustSub = makeEl('composerTrustSubmenu', ['composer-submenu-panel']);
  trustSub.hidden = false;
  const plusMenu = makeEl('composerSecondaryTools', ['is-open', 'has-submenu', 'has-wide-submenu']);
  plusMenu.querySelectorAll = (sel) => (sel === '.composer-submenu-panel' ? [trustSub] : []);
  const plusBtn = makeEl('mobileToolsBtn');
  plusBtn.setAttribute('aria-expanded', 'true');

  const h = createHarness({
    overlays: [],
    elements: { composerSecondaryTools: plusMenu, mobileToolsBtn: plusBtn },
  });

  // First back press exits the submenu back to the main + menu.
  assert.equal(h.window.__AEZAKAMI_ANDROID_BACK__(), true);
  assert.equal(plusMenu.classList.contains('has-submenu'), false);
  assert.equal(plusMenu.classList.contains('has-wide-submenu'), false);
  assert.equal(trustSub.hidden, true);
  assert.equal(plusMenu.classList.contains('is-open'), true);

  // Second back press closes the + menu itself.
  assert.equal(h.window.__AEZAKAMI_ANDROID_BACK__(), true);
  assert.equal(plusMenu.classList.contains('is-open'), false);
  assert.equal(plusBtn.getAttribute('aria-expanded'), 'false');
});
