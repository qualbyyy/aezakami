import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../desktop/src/desktop-agent.js', import.meta.url), 'utf8');
const repo = { connected: true, activeRepo: 'qualbyyy/aezakami', activeBranch: 'main' };
const folder = { name: 'project', path: '/project', is_git_repo: true };

function client({ github = null, ws = null, mode = 'act', caps = {}, mcp = null, responses = {} } = {}) {
  const calls = [];
  const invoke = async (name, args) => {
    if (name === 'set_trust_mode') return;
    calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
    if (!(name in responses)) throw new Error('Unexpected IPC ' + name);
    return responses[name];
  };
  const env = vm.createContext({
    window: { __TAURI__: { core: { invoke } } },
    localStorage: { getItem: () => null },
    document: { getElementById: () => null },
    github, ws, mode, caps, mcp,
  });
  // Exercise the real closure without starting the UI or exposing test APIs in the app.
  vm.runInContext(source.slice(0, source.indexOf('  hookSendChat();')) + `
    if (github) githubStatus = github;
    workspace = ws;
    agentMode = mode;
    Object.assign(agentCapabilities, caps);
    if (mcp) { mcpSnapshot = mcp; rebuildMcpToolMap(); }
    window.tools = getToolDefs(true, !!ws?.is_git_repo).map(t => t.function.name);
    window.prompt = buildAgentSystemPrompt("", workspace, true);
    window.exec = (name, args) => executeTool(name, args, [], null, { isExtended: true });
  })();`, env);
  return { calls, tools: env.window.tools, prompt: env.window.prompt,
    run: async (name, args = {}) => JSON.parse(await env.window.exec(name, args)) };
}

test('APK discovery works in plan mode with and without a local folder', async () => {
  const apk = 'Aezakami-Agent-Android-arm64.apk';
  for (const ws of [null, folder]) {
    const agent = client({ github: repo, ws, mode: 'plan', responses: {
      github_list_releases: [{ tag: 'v1', assets: [{ name: apk }] }],
      github_find_files: { matched: 0, files: [] },
      github_search_code: { matches: [], total: 0 },
    } });
    for (const name of ['github_list_releases', 'github_find_files', 'github_search_code']) {
      assert.ok(agent.tools.includes(name));
      assert.ok(agent.prompt.includes(name));
    }
    assert.doesNotMatch(agent.prompt, /github_write_file|run_command|edit_file\(/);
    const result = await agent.run('github_list_releases', { tag: 'v1', limit: '2' });
    assert.equal(result.releases[0].assets[0].name, apk);
    assert.deepEqual(agent.calls[0].args, { tag: 'v1', limit: 2, repo: repo.activeRepo });
    assert.match((await agent.run('github_find_files', { pattern: '*.apk' })).hint, /github_list_releases/);
    assert.match((await agent.run('github_search_code', { query: 'apk' })).hint, /github_find_files/);
    assert.ok((await agent.run('github_write_file')).error);
    assert.equal(agent.calls.length, 3);
  }
});

test('Android, missing workspace and missing connections block unavailable XML calls before IPC', async () => {
  const agent = client({ ws: folder, caps: { platform: 'android', terminal: false, scripts: false, git: false, mcpStdio: false } });
  for (const name of ['run_command', 'run_script', 'git_status', 'git_log', 'git_diff', 'github_list_releases', 'mcp_call_tool']) {
    assert.ok(!agent.tools.includes(name));
    assert.ok(!agent.prompt.includes(name));
    assert.ok((await agent.run(name)).error);
  }
  assert.equal(agent.calls.length, 0);
  const remote = client({ github: repo });
  assert.ok((await remote.run('read_file', { path: 'README.md' })).error);
  assert.ok((await remote.run('github_write_file', { path: 'README.md', message: 'missing content' })).error);
  assert.equal(remote.calls.length, 0);
});

test('normalized MCP names do not overwrite each other or expose disabled transports', async () => {
  const mcp = {
    servers: [{ id: 's', connected: true, transport: 'http' }, { id: 'local', connected: true, transport: 'stdio' }],
    tools: [{ serverId: 's', name: 'one.tool' }, { serverId: 's', name: 'one_tool' }, { serverId: 'local', name: 'hidden' }],
  };
  const agent = client({ mcp, caps: { mcpStdio: false } });
  const names = agent.tools.filter(n => n.startsWith('mcp__'));
  assert.equal(new Set(names).size, 2);
  assert.ok(!agent.prompt.includes('hidden'));
  assert.ok((await agent.run('mcp_call_tool', { server: 'local', tool: 'hidden' })).error);
  assert.equal(agent.calls.length, 0);
});

test('new agent & GitHub tools are gated cleanly by plan mode and Android capabilities', async () => {
  const full = client({
    ws: folder,
    github: repo,
    mode: 'act',
    responses: {
      search_text: { query: 'foo', matches: [], truncated: false },
      github_list_workflow_runs: { repo: repo.activeRepo, runs: [{ id: 77, conclusion: 'failure' }] },
      github_list_prs: { repo: repo.activeRepo, state: 'open', prs: [] },
      github_list_issues: { repo: repo.activeRepo, state: 'open', issues: [] },
    },
  });
  for (const name of [
    'replace_in_files', 'copy_file', 'mkdir_workspace', 'git_branch', 'git_commit',
    'clipboard_read', 'clipboard_write', 'web_search', 'ask_user',
    'github_edit_file', 'github_delete_file', 'github_list_issues', 'github_get_issue',
    'github_create_issue', 'github_comment_issue', 'github_list_prs', 'github_get_pr',
    'github_merge_pr', 'github_list_workflow_runs', 'github_rerun_workflow',
    'github_list_commits', 'github_compare_branches',
  ]) {
    assert.ok(full.tools.includes(name), `expected tool ${name}`);
  }
  await full.run('search_text', { query: 'foo', file_pattern: '*.rs', case_sensitive: true, context_lines: 2 });
  assert.deepEqual(full.calls[0], {
    name: 'search_text',
    args: { query: 'foo', path: null, filePattern: '*.rs', caseSensitive: true, contextLines: 2, maxResults: null },
  });
  const runs = await full.run('github_list_workflow_runs', { limit: 5 });
  assert.equal(runs.runs[0].id, 77);

  const plan = client({ ws: folder, github: repo, mode: 'plan' });
  for (const ro of ['web_search', 'ask_user', 'github_list_issues', 'github_list_prs', 'github_list_workflow_runs', 'github_list_commits', 'github_compare_branches']) {
    assert.ok(plan.tools.includes(ro), `plan mode should allow ${ro}`);
  }
  for (const rw of ['replace_in_files', 'copy_file', 'mkdir_workspace', 'git_branch', 'git_commit', 'clipboard_read', 'clipboard_write', 'github_edit_file', 'github_delete_file', 'github_merge_pr', 'github_rerun_workflow']) {
    assert.ok(!plan.tools.includes(rw), `plan mode must exclude ${rw}`);
    assert.ok((await plan.run(rw)).error);
  }
  assert.equal(plan.calls.length, 0);

  const android = client({ ws: folder, caps: { platform: 'android', terminal: false, scripts: false, git: false, clipboard: false, mcpStdio: false } });
  for (const blocked of ['clipboard_read', 'clipboard_write', 'git_branch', 'git_commit']) {
    assert.ok(!android.tools.includes(blocked), `android must exclude ${blocked}`);
    assert.ok((await android.run(blocked)).error);
  }
  assert.equal(android.calls.length, 0);
});
