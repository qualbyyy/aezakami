import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const sync = app.slice(app.indexOf('  const cloudSyncTimers'), app.indexOf('  let webStatusRequestSeq'));

function client(chats, remote, storage = new Map(), fetchChats) {
  let online = false;
  const env = vm.createContext({
    chats, webStatus: { telegramId: 1 }, STORAGE_KEYS: { cloudChatDeletes: 'pending' },
    localStorage: { getItem: (key) => storage.get(key) },
    safeParse: (value, fallback) => value ? JSON.parse(value) : fallback,
    safeStorageSet: (_, key, value) => storage.set(key, value),
    isCloudAccountLinked: () => true, getRuntimeSettings: () => ({ webApiUrl: 'worker' }),
    fetchWebChats: fetchChats || (async () => ({ chats: remote.slice(), deletedChatIds: [] })),
    readyChats: new Set(), clearTimeout,
    deleteWebChat: async () => {
      if (!online) throw new Error('offline');
      remote.length = 0;
    },
    getActiveChat: () => null, activeChatId: null, isChatRunning: () => false,
    saveChats() {}, renderChatList() {}, renderMessages() {},
    revokeChatBlobUrls() {}, deleteChatAttachmentsFromIdb() {},
  });
  vm.runInContext(sync, env);
  return { env, goOnline: () => { online = true; } };
}

test('a newer clipped cloud snapshot keeps the older local prefix', async () => {
  const messages = Array.from({ length: 61 }, (_, id) => ({ id: String(id), content: 'message' }));
  const local = { id: 'chat', updatedAt: 1, messages };
  const { env } = client([local], [{ ...local, updatedAt: 2, messages: messages.slice(1) }]);
  await env.pullAndMergeCloudChats();
  assert.equal(local.messages.length, 61);
  assert.equal(local.messages[0].id, '0');
});

test('failed deletion stays hidden after restart and retries on the next sync', async () => {
  const remote = [{ id: 'chat', updatedAt: 2, messages: [{ id: '1', content: 'message' }] }];
  const storage = new Map();
  const first = client([], remote, storage);
  await first.env.deleteChatFromCloud({ id: 'chat' });
  const restarted = client([], remote, storage);
  await restarted.env.pullAndMergeCloudChats();
  assert.equal(restarted.env.chats.length, 0);
  assert.equal(remote.length, 1);
  restarted.goOnline();
  await restarted.env.pullAndMergeCloudChats();
  assert.equal(remote.length, 0);
  assert.equal(restarted.env.chats.length, 0);
});

test('a pull already in flight cannot resurrect a concurrently deleted chat', async () => {
  const deleted = { id: 'chat', updatedAt: 2, messages: [{ id: '1', content: 'message' }] };
  const remote = [deleted];
  const { env, goOnline } = client([], remote);
  goOnline();
  let completeFetch;
  env.fetchWebChats = () => new Promise((resolve) => { completeFetch = resolve; });
  const pull = env.pullAndMergeCloudChats();
  await Promise.resolve();
  await env.deleteChatFromCloud({ id: 'chat' });
  completeFetch({ chats: [deleted], deletedChatIds: [] });
  await pull;
  assert.equal(env.chats.length, 0);
});

test('a newer clipped cloud message keeps the complete local text', async () => {
  const content = 'x'.repeat(17000);
  const local = { id: 'chat', updatedAt: 1, messages: [{ id: '1', content }] };
  const { env } = client([local], [], new Map(), async () => ({
    chats: [{ ...local, updatedAt: 2, messages: [{ id: '1', content: content.slice(0, 16000), contentTruncated: true }] }],
    deletedChatIds: [],
  }));
  await env.pullAndMergeCloudChats();
  assert.equal(local.updatedAt, 2);
  assert.equal(local.messages[0].content, content);
});

test('explicit cloud deletions remove local copies without removing other chats', async () => {
  const { env } = client([
    { id: 'deleted', messages: [{ id: '1' }] },
    { id: 'retained', messages: [{ id: '2' }] },
  ], [], new Map(), async () => ({ chats: [], deletedChatIds: ['deleted'] }));
  await env.pullAndMergeCloudChats();
  assert.deepEqual(Array.from(env.chats, (chat) => chat.id), ['retained']);
});

test('cloud pull preserves local projectId when remote omits it and applies explicit remote projectId', async () => {
  const localKeep = { id: 'keep', projectId: 'proj-local', updatedAt: 1, messages: [{ id: '1', content: 'hi' }] };
  const localUpdate = { id: 'upd', projectId: 'proj-old', updatedAt: 1, messages: [{ id: '2', content: 'hi' }] };
  const { env } = client([localKeep, localUpdate], [
    { id: 'keep', updatedAt: 2, messages: [{ id: '1', content: 'hi' }] },
    { id: 'upd', projectId: 'proj-new', updatedAt: 2, messages: [{ id: '2', content: 'hi' }] },
    { id: 'fresh', projectId: 'proj-fresh', updatedAt: 3, messages: [{ id: '3', content: 'yo' }] },
  ]);
  await env.pullAndMergeCloudChats();
  assert.equal(localKeep.projectId, 'proj-local');
  assert.equal(localUpdate.projectId, 'proj-new');
  const fresh = env.chats.find((c) => c.id === 'fresh');
  assert.equal(fresh?.projectId, 'proj-fresh');
});
