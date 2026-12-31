const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SharedScheduleDatabase } = require('../shared-schedules-host.cjs');
const { ConversationState } = require('../conversation-state.cjs');
const { createConversationMcp } = require('../conversation-mcp.cjs');
const { PinStore } = require('../pins.cjs');
const { DraftStore, registerDraftIpc } = require('../drafts.cjs');
const { PreferencesStore } = require('../preferences.cjs');
const { hash, stateKey } = require('../sync-state.cjs');
const { mapProjectPath } = require('../path-mapping.js');
const { EventEmitter } = require('node:events');
const { AgentPool, agentId } = require('../agent-pool.cjs');
const { rendererMethods } = require('../providers.cjs');

const machine = 'access:local';
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-conversation-state-'));
  const databases = [new SharedScheduleDatabase(path.join(directory, 'shared.sqlite')), new SharedScheduleDatabase(path.join(directory, 'shared.sqlite'))];
  const servers = new Map([['fixture-server:/shared', databases]]);
  const server = key => {
    if (!servers.has(key)) {
      const file = path.join(directory, hash(key) + '.sqlite');
      servers.set(key, [new SharedScheduleDatabase(file), new SharedScheduleDatabase(file)]);
    }
    return servers.get(key);
  };
  const clients = databases.map((database, index) => {
    const local = path.join(directory, 'computer-' + index), root = path.join(local, 'own project');
    fs.mkdirSync(root, { recursive: true });
    const pins = new PinStore(path.join(local, 'pins.json'));
    const drafts = new DraftStore(path.join(local, 'drafts'));
    const preferences = new PreferencesStore(path.join(local, 'preferences.json'));
    let options = { mode: 'local', localCwd: root }, selectedMachine = machine;
    const calls = [], bridgeCalls = [], errors = [], nativeProjects = [], skills = [], createdProjects = new Map();
    const connection = { ready: true, session: {}, supports: method => method === 'project/list' && nativeProjects.length > 0, call: async (method, params, _timeout, context) => {
      calls.push({ method, params: structuredClone(params), context });
      if (method === 'thread/name/set') return {};
      if (method === 'project/list') return { data: structuredClone(nativeProjects), nextCursor: null };
      if (method === 'skills/list') return { data: [{ cwd: params.cwds[0], skills: structuredClone(skills) }] };
      if (method === 'fs/readDirectory') return { entries: fs.readdirSync(params.path, { withFileTypes: true }).map(entry => ({ fileName: entry.name, isDirectory: entry.isDirectory() })) };
      if (method === 'project/create') {
        if (!createdProjects.has(params.idempotencyKey)) {
          const project = { id: 'native-created-' + index + '-' + createdProjects.size, provider: params.provider, name: params.name, roots: params.roots };
          createdProjects.set(params.idempotencyKey, project); nativeProjects.push(project);
        }
        return { project: createdProjects.get(params.idempotencyKey) };
      }
      throw new Error('Unexpected native agent command: ' + method);
    } };
    const shared = { enabled: true, key: 'fixture-server:/shared', state: { device: 'computer-' + index }, online: async () => {}, failed: error => errors.push(error), bridge: { call: async (method, args) => {
      const copy = structuredClone(args); bridgeCalls.push({ key: shared.key, method, args: copy });
      return server(shared.key)[index].request(method, copy, 'computer-' + index).result;
    } } };
    const makeState = () => {
      const state = new ConversationState({ directory: path.join(local, 'sync'), shared, pins, drafts, preferences, machine: () => selectedMachine, options: () => options, connection, changed() {}, log() {} });
      state.sync.soon = () => {}; return state;
    };
    let state = makeState();
    return { get state() { return state; }, shared, root, pins, drafts, preferences, get options() { return options; }, calls, bridgeCalls, errors, connection, nativeProjects, skills, restart: () => { state.sync.close(); state = makeState(); }, switchMachine: (value, nextOptions) => { selectedMachine = value; options = nextOptions; connection.session = {}; } };
  });
  t.after(() => { clients.forEach(client => client.state.sync.close()); for (const databases of servers.values()) databases.forEach(database => database.close()); fs.rmSync(directory, { recursive: true, force: true }); });
  return { a: clients[0], b: clients[1], database: databases[0] };
}

test('read-only conversation search never queues metadata or history for sync', async t => {
  const { a } = fixture(t);
  const row = { id: 'native', cwd: a.root, name: 'Read only', updatedAt: 1 };
  a.connection.call = async method => {
    assert.equal(method, 'thread/list');
    return { data: [row], nextCursor: null };
  };
  const page = await a.state.threadPage({ searchTerm: 'Read' }, { readOnly: true });
  assert.deepEqual(page.data, [row]);
  assert.deepEqual(a.state.sync.state.pending, []);
  assert.deepEqual(a.bridgeCalls, []);
});

async function conversationTools(t, client, options) {
  client.connection.machine = machine;
  const mcp = await createConversationMcp(client.connection, client.state, client.root, options);
  t.after(() => mcp.close());
  return async (name, args) => {
    const { result } = await (await fetch(mcp.url, {
      method: 'POST', headers: { Authorization: 'Bearer ' + mcp.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    })).json();
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
}

test('approved MCP workflows sync to a second desktop and can be converted back to simple shortcuts', async t => {
  const { a, b } = fixture(t);
  const call = await conversationTools(t, a, { confirmShortcut: async () => true });
  const { id } = await call('create_shortcut', { label: 'Verify', prompt: 'Run tests', workflow: { condition: 'All pass', steps: ['Fix'] } });
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.visiblePreferences().shortcuts.find(row => row.id === id).workflow.maxIterations, 5);
  await call('update_shortcut', { id, mode: 'fill', workflow: null });
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual(b.state.visiblePreferences().shortcuts.find(row => row.id === id), { id, label: 'Verify', mode: 'fill', prompt: 'Run tests' });
});

test('conversation MCP uses synced project names and cached preferences while respecting pending archives', async t => {
  const { a, b } = fixture(t);
  const project = { id: 'native', provider: 'codex', name: 'Original', roots: [{ path: a.root }] };
  const row = { id: 'chat', name: 'Test', cwd: a.root, updatedAt: 10, createdAt: 1, provider: 'codex', projectId: project.id };
  const { sharedId } = a.state.captureProject(project, true);
  a.state.captureThread(row);
  await a.state.sync.tick(); await b.state.sync.tick();
  b.state.sync.capture('project', machine, sharedId, { name: 'Renamed', provider: 'codex' });
  await b.state.sync.tick(); await a.state.sync.tick();
  a.connection.projects = new Map([[project.id, project]]);
  a.connection.call = async method => {
    if (method === 'thread/list') return { data: [row], nextCursor: null, providers: ['codex'] };
    if (method === 'thread/read') return { thread: row };
    assert.equal(method, 'thread/turns/list');
    return { data: [{ items: [{ type: 'agentMessage', text: 'x'.repeat(240000) }] }] };
  };
  const call = await conversationTools(t, a);
  const readDisk = t.mock.method(a.preferences, 'readDisk');
  const result = await call('search_conversations', { project: 'Renamed' });
  assert.equal(result.conversations[0].project, 'Renamed');
  const read = cursor => call('read_conversation', { id: row.id, cursor });
  let cursor, pages = 0;
  do {
    cursor = (await read(cursor)).nextCursor;
    pages++;
  } while (cursor);
  assert.equal(pages, 11);
  assert.ok(readDisk.mock.callCount() <= 1);
  a.state.captureProject({ ...project, name: 'Pending' }, true);
  const first = await read();
  assert.equal(first.project, 'Pending');
  a.state.sync.capture('thread', machine, row.id, null);
  await assert.rejects(read(first.nextCursor), /unavailable/);
});

test('conversation MCP expires a filtered page when a peer moves a skipped chat into the project', async t => {
  const { a, b, chat, target, local } = await mergeFixture(t);
  const folder = path.join(b.root, 'destination');
  fs.mkdirSync(folder);
  const dest = await b.state.bind(target.sharedId, folder);
  const slow = { ...chat, id: 'slow', cwd: folder, projectId: dest.id };
  b.connection.projects = new Map([[local.id, local], [dest.id, dest]]);
  let moved = false;
  b.connection.call = async (method, params, timeout, context) => {
    if (method === 'thread/list') {
      if (!params.cursor) return { data: Array.from({ length: 30 }, (_, i) => ({ id: String(i), updatedAt: 10 })), nextCursor: 'more' };
      context.bufferedThreadIds.add(chat.id);
      context.bufferedThreadIds.add(slow.id);
      return { data: [chat, slow] };
    }
    assert.equal(method, 'thread/read');
    if (!moved) {
      assert.equal(params.threadId, slow.id);
      moved = true;
      a.state.captureThreadProject(chat.id, target.id);
      await a.state.sync.tick(); await b.state.sync.tick();
    }
    return { thread: params.threadId === slow.id ? slow : chat };
  };
  const call = await conversationTools(t, b);
  const search = cursor => call('search_conversations', { project: target.name, cursor });
  const first = await search();
  await assert.rejects(search(first.nextCursor), /expired/);
  const fresh = await search((await search()).nextCursor);
  assert.ok(fresh.conversations.some(row => row.id === chat.id && row.project === target.name));
});

test('conversation MCP respects a peer clearing the project despite stale native metadata', async t => {
  const { a, b, chat, local } = await mergeFixture(t);
  b.connection.projects = new Map([[local.id, local]]);
  b.connection.call = async () => ({ data: [chat] });
  const call = await conversationTools(t, b);
  const search = project => call('search_conversations', { project });
  assert.equal((await search(local.name)).conversations[0].id, chat.id);
  a.state.captureThreadProject(chat.id, null);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual((await search(local.name)).conversations, []);
  assert.equal((await search()).conversations[0].project, null);
  b.connection.call = async () => ({ data: [{ ...chat, name: 'New title', updatedAt: chat.updatedAt + 1 }] });
  const [updated] = (await b.state.threadPage()).data;
  assert.equal(updated.projectId, null);
  assert.equal(updated.name, 'New title');
  await b.state.sync.tick(); await a.state.sync.tick();
  for (const client of [a, b]) {
    assert.equal(client.state.catalog('thread', chat.id).project, null);
    assert.equal(client.state.catalog('thread', chat.id).name, 'New title');
  }
});

test('conversation MCP keeps a project discovered after the initial chat sync', async t => {
  const { a } = fixture(t);
  const project = { id: 'late', name: 'Release planning', roots: [{ path: a.root }] };
  const chat = { id: 'chat', name: 'Chat', cwd: a.root, projectId: project.id, updatedAt: 1 };
  a.state.captureThread(chat);
  await a.state.sync.tick();
  a.connection.projects = new Map([[project.id, project]]);
  a.connection.call = async () => ({ data: [chat] });
  const { sharedId } = a.state.captureProject(project);
  const call = await conversationTools(t, a);
  const page = await call('search_conversations', { project: project.name });
  assert.deepEqual(page.conversations.map(row => row.id), [chat.id]);
  await a.state.threadPage();
  await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', chat.id).project, sharedId);
});

test('conversation MCP expires a filtered cursor when a peer clears a late-discovered project', async t => {
  const { a, b } = fixture(t);
  const project = { id: 'late', name: 'Release planning', roots: [{ path: a.root }] };
  const chat = { id: 'chat', name: 'Chat', cwd: a.root, projectId: project.id, updatedAt: 5 };
  a.state.captureThread(chat);
  await a.state.sync.tick();
  a.connection.projects = new Map([[project.id, project]]);
  a.state.captureProject(project, true);
  await a.state.sync.tick(); await b.state.sync.tick();
  a.connection.call = async (_, { cursor }) => cursor ? { data: [] } : {
    data: [chat, ...Array.from({ length: 29 }, (_, i) => ({ id: String(i), updatedAt: 1 }))], nextCursor: 'more'
  };
  const call = await conversationTools(t, a);
  const search = cursor => call('search_conversations', { project: project.name, cursor });
  const first = await search();
  assert.equal(first.conversations[0].id, chat.id);
  b.state.captureThreadProject(chat.id, null);
  await b.state.sync.tick(); await a.state.sync.tick();
  await assert.rejects(search(first.nextCursor), /expired/);
  assert.deepEqual((await search()).conversations, []);
});

test('conversation MCP keeps a filtered cursor when an unrelated ungrouped chat arrives', async t => {
  const { a, b } = fixture(t);
  a.connection.projects = new Map();
  a.connection.call = async (_, { cursor }) => cursor
    ? { data: [{ id: 'match', cwd: '/target' }] }
    : { data: Array.from({ length: 30 }, (_, i) => ({ id: String(i) })), nextCursor: 'more' };
  const call = await conversationTools(t, a);
  const search = cursor => call('search_conversations', { project: 'target', cursor });
  const first = await search();
  b.state.sync.capture('thread', machine, 'other', { id: 'other', name: 'Other', project: null });
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.deepEqual((await search(first.nextCursor)).conversations.map(row => row.id), ['match']);
});

test('read-only conversation search resolves a pending rename without writing it back', async t => {
  const { a } = fixture(t);
  const row = { id: 'chat', name: 'Before', updatedAt: 1, cwd: a.root };
  a.state.captureThread(row);
  await a.state.sync.tick();
  const [buffered] = a.state.threads([]);
  assert.equal(buffered.catalogOnly, true);
  a.state.captureThreadName(row.id, 'After');
  const pending = structuredClone(a.state.sync.state.pending);
  assert.equal(a.state.captureThread(buffered, undefined, undefined, { readOnly: true }).name, 'After');
  a.connection.call = async (_, params) => ({ data: params.searchTerm ? [] : [row], nextCursor: null });
  for (const params of [{}, { searchTerm: 'After' }]) {
    const page = await a.state.threadPage(params, { readOnly: true });
    assert.deepEqual(page.data.map(item => item.name), ['After']);
  }
  assert.deepEqual(a.state.sync.state.pending, pending);
});

test('fresh native thread capture initializes sync state before the first background tick', async t => {
  const { a, b } = fixture(t);
  assert.equal(a.state.sync.state, undefined);
  const thread = { id: 'startup-native-chat', name: 'Captured before background sync', cwd: a.root, updatedAt: 1 };
  assert.doesNotThrow(() => a.state.captureThread(thread));
  assert.equal(a.state.sync.state.pending.find(op => op.kind === 'thread').value.name, thread.name);
  assert.deepEqual(a.calls, []); assert.deepEqual(a.bridgeCalls, []);
  await a.state.tick(); await b.state.tick();
  assert.equal(b.state.catalog('thread', thread.id).name, thread.name);
});

test('a native read started before the first sync can still discover a conversation', async t => {
  const { a, b } = fixture(t);
  const thread = { id: 'first-read', name: 'First read', updatedAt: 1 };
  a.state.captureThread(thread, undefined, a.state.threadObservation());
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.catalog('thread', thread.id).name, thread.name);
});

test('catalog status identifies changed conversation groups separately from project changes', async t => {
  const { a } = fixture(t);
  const first = a.state.captureProject({ id: 'catalog-project-a', name: 'A', roots: [{ path: a.root }] }, true);
  const second = a.state.captureProject({ id: 'catalog-project-b', name: 'B', roots: [{ path: path.dirname(a.root) }] }, true);
  const chat = { id: 'catalog-chat-a', name: 'First', cwd: a.root, projectId: first.id, updatedAt: 1 };
  a.state.captureThread(chat);
  a.state.captureThread({ ...chat, id: 'catalog-chat-b', projectId: second.id });
  await a.state.tick();
  const before = a.state.status().catalogDetails;
  a.state.captureThread({ ...chat, name: 'Renamed', updatedAt: 2 });
  await a.state.tick();
  const after = a.state.status().catalogDetails;
  assert.equal(after.projects, before.projects);
  assert.notEqual(new Map(after.groups).get(first.id), new Map(before.groups).get(first.id));
  assert.equal(new Map(after.groups).get(second.id), new Map(before.groups).get(second.id));
  a.state.captureThread({ ...chat, name: 'Renamed', projectId: second.id, updatedAt: 3 });
  await a.state.tick();
  const moved = a.state.status().catalogDetails;
  assert.equal(moved.projects, after.projects);
  assert.equal(new Map(moved.groups).has(first.id), false);
  assert.notEqual(new Map(moved.groups).get(second.id), new Map(after.groups).get(second.id));
  a.state.captureProject({ ...second, name: 'Renamed project' }, true);
  await a.state.tick();
  assert.notEqual(a.state.status().catalogDetails.projects, moved.projects);
});

test('sidebar refresh shares catalog and preferences across project pages, including archive changes', async t => {
  const { a } = fixture(t);
  const first = a.state.captureProject({ id: 'batch-a', name: 'A', roots: [{ path: a.root }] }, true);
  const second = a.state.captureProject({ id: 'batch-b', name: 'B', roots: [{ path: path.dirname(a.root) }] }, true);
  a.state.captureThread({ id: 'batch-chat-a', projectId: first.id, cwd: a.root, updatedAt: 1 });
  a.state.captureThread({ id: 'batch-chat-b', projectId: second.id, cwd: a.root, updatedAt: 2 });
  await a.state.tick();
  a.connection.call = async () => ({ data: [], nextCursor: null, providers: ['codex'] });
  const read = a.preferences.read.bind(a.preferences), entries = a.state.sync.entries.bind(a.state.sync);
  let reads = 0, scans = 0;
  a.preferences.listPreferences = null;
  t.mock.method(a.preferences, 'read', () => { reads++; return read(); });
  t.mock.method(a.state.sync, 'entries', (...args) => { if (args[0] === 'thread') scans++; return entries(...args); });
  const context = { listRefresh: 'batch-1' };
  const pages = await Promise.all([first, second, { id: null }].map(project => a.state.threadPage({ projectId: project.id, limit: 5 }, context)));
  assert.deepEqual(pages.map(page => page.data.map(row => row.id)), [['batch-chat-a'], ['batch-chat-b'], []]);
  assert.equal(reads, 1); assert.equal(scans, 1);
  a.preferences.archiveThread('access:local', 'batch-chat-a');
  assert.deepEqual((await a.state.threadPage({ projectId: first.id, limit: 5 }, context)).data, []);
  assert.equal(scans, 2);
  await a.state.threadPage({ projectId: second.id, limit: 5 }, { listRefresh: 'batch-2' });
  assert.equal(scans, 3);
});

test('sync status updates omit unchanged fields and recover from an outdated base', async t => {
  const { a } = fixture(t);
  const first = a.state.statusUpdate();
  assert.ok(first.statusVersion);
  assert.deepEqual(first.ownership, []);
  assert.deepEqual(a.state.statusUpdate(first.statusVersion), { statusVersion: first.statusVersion, baseVersion: first.statusVersion });
  a.state.draftRevision++;
  const delta = a.state.statusUpdate(first.statusVersion);
  assert.equal(delta.draftRevision, 1);
  assert.equal(delta.baseVersion, first.statusVersion);
  assert.notEqual(delta.statusVersion, first.statusVersion);
  assert.equal(Object.hasOwn(delta, 'ownership'), false);
  assert.deepEqual(a.state.statusUpdate(first.statusVersion), { ...a.state.status(), statusVersion: delta.statusVersion });
});

test('shared-only titles can be searched using rendered emoji or shortcode', async t => {
  const { a, b } = fixture(t);
  const threads = [
    { id: 'encoded-title', name: ':red_circle: Regression', cwd: a.root, updatedAt: 2 },
    { id: 'literal-title', name: '🔴 Regression', cwd: a.root, updatedAt: 1 },
    { id: 'unrelated-title', name: ':red_circle: Other', cwd: a.root, updatedAt: 3 }
  ];
  for (const thread of threads) a.state.captureThread(thread);
  await a.state.tick(); await b.state.tick();
  for (const search of ['🔴 Regression', ':red_circle: Regression']) {
    assert.deepEqual(b.state.threads([], undefined, search).map(thread => thread.id).sort(), ['encoded-title', 'literal-title']);
  }
  assert.deepEqual(b.calls, []);
});

function seedThreadPage(client, rows, projectId = 'local-project') {
  const { sync } = client.state, sharedId = 'shared-project';
  sync.load();
  sync.state.bindings[JSON.stringify([machine, sharedId])] = { id: sharedId, nativeId: projectId, root: client.root, provider: 'codex' };
  const projectKey = stateKey('project', machine, sharedId);
  sync.state.entries[projectKey] = { kind: 'project', machine, id: sharedId, value: { name: 'Project', provider: 'codex' }, revision: 1 };
  return rows.map(({ id, createdAt, updatedAt, provider = 'codex' }) => {
    const value = { id, name: id, preview: '', createdAt, updatedAt, provider, project: sharedId };
    sync.state.entries[stateKey('thread', machine, id)] = { kind: 'thread', machine, id, value, revision: 1 };
    return { ...value, projectId, cwd: client.root, path: path.join(client.root, id + '.jsonl'), status: { type: 'idle' } };
  });
}

test('shared conversation pages merge bounded unique rows and promote native metadata without replacing earlier native rows', async t => {
  const { a } = fixture(t);
  const catalog = seedThreadPage(a, Array.from({ length: 765 }, (_, index) => ({ id: `chat-${index}`, createdAt: 1000 - index, updatedAt: 1000 - index })));
  const native = [...catalog.slice(2), { ...catalog[1], updatedAt: 1, status: { type: 'active' } }];
  let requests = 0;
  a.connection.call = async (method, params) => {
    assert.equal(method, 'thread/list'); assert.equal(params.limit, 30); requests++;
    const offset = Number(params.cursor || 0), end = offset + params.limit;
    return { data: native.slice(offset, end), nextCursor: end < native.length ? String(end) : null, providers: ['codex'] };
  };
  const query = { projectId: 'local-project', limit: 30, sortKey: 'updated_at' };
  const first = await a.state.threadPage(query);
  assert.equal(requests, 1); assert.equal(first.data.length, 30);
  assert.deepEqual(first.data.slice(0, 3).map(thread => thread.id), ['chat-0', 'chat-1', 'chat-2']);
  assert.equal(first.data[0].catalogOnly, true); assert.notEqual(first.data[1].remoteOnly, true);
  assert.equal(first.data[2].path, native[0].path);
  const second = await a.state.threadPage({ ...query, cursor: first.nextCursor });
  assert.equal(second.data.length, 30); assert.equal(requests, 2);
  assert.deepEqual((await a.state.threadPage({ ...query, cursor: first.nextCursor })).data, second.data);
  const seen = new Map(first.data.map(thread => [thread.id, thread]));
  let page = second;
  while (true) {
    assert.ok(page.data.length + page.updates.length <= query.limit);
    for (const thread of page.data) {
      assert.equal(seen.has(thread.id), false, 'A catalog placeholder must never reappear as another row');
      seen.set(thread.id, thread);
    }
    for (const thread of page.updates) { assert.equal(seen.get(thread.id).catalogOnly, true); seen.set(thread.id, thread); }
    if (!page.nextCursor) break;
    page = await a.state.threadPage({ ...query, cursor: page.nextCursor });
  }
  assert.equal(seen.size, 765);
  assert.equal(seen.get('chat-2').path, native[0].path);
  assert.equal(seen.get('chat-1').status.type, 'active'); assert.equal(seen.get('chat-1').catalogOnly, undefined);
  assert.equal(seen.get('chat-0').catalogOnly, true);
  a.connection.session = {};
  await assert.rejects(a.state.threadPage({ ...query, cursor: first.nextCursor }), /list expired/);
});

test('bounded project pages keep manually ordered and pinned catalog rows with newly created local chats', async t => {
  const { a } = fixture(t);
  const native = seedThreadPage(a, [
    { id: 'recent', createdAt: 200, updatedAt: 200 }, { id: 'old-activity', createdAt: 90, updatedAt: 1000 },
    { id: 'pinned', createdAt: 30, updatedAt: 30 }, { id: 'manually-first', createdAt: 10, updatedAt: 10 },
    { id: 'manually-second', createdAt: 5, updatedAt: 5 }
  ]);
  native.unshift({ ...native[0], id: 'new-local', name: 'new-local', createdAt: 201, updatedAt: 201 });
  a.preferences.update({ threadOrder: { machine, projectId: 'local-project', ids: ['manually-first', 'manually-second', 'pinned', 'old-activity'], cutoff: 100 } });
  a.pins.set(a.options, 'pinned', true);
  a.connection.call = async (method, params) => {
    assert.equal(method, 'thread/list'); assert.equal(params.sortKey, 'created_at');
    const offset = Number(params.cursor || 0), end = offset + params.limit;
    return { data: native.slice(offset, end), nextCursor: end < native.length ? String(end) : null, providers: ['codex'] };
  };
  const query = { projectId: 'local-project', limit: 4, sortKey: 'updated_at' };
  const first = await a.state.threadPage(query);
  assert.deepEqual(first.data.map(thread => thread.id), ['pinned', 'new-local', 'recent', 'manually-first']);
  assert.equal(first.data[0].catalogOnly, undefined);
  assert.equal(first.data[3].catalogOnly, true);
  const second = await a.state.threadPage({ ...query, cursor: first.nextCursor });
  assert.deepEqual(new Set(second.data.map(thread => thread.id)), new Set(['manually-second', 'old-activity']));
  assert.deepEqual(second.updates.map(thread => thread.id), ['manually-first']);
  assert.equal(second.nextCursor, null);
});

test('a reversed manual order bounds both native page requests and pending metadata promotions', async t => {
  const { a } = fixture(t);
  const native = seedThreadPage(a, Array.from({ length: 765 }, (_, index) => ({ id: `chat-${index}`, createdAt: 765 - index, updatedAt: 765 - index })));
  a.preferences.update({ threadOrder: { machine, projectId: 'local-project', ids: native.map(thread => thread.id).reverse(), cutoff: 766 } });
  let requests = 0;
  a.connection.call = async (_method, params) => {
    requests++;
    const offset = Number(params.cursor || 0), end = offset + params.limit;
    return { data: native.slice(offset, end), nextCursor: end < native.length ? String(end) : null, providers: ['codex'] };
  };
  const query = { projectId: 'local-project', limit: 30, sortKey: 'updated_at' };
  const seen = new Map();
  let cursor = null, pages = 0, updateOnlyPages = 0;
  do {
    const before = requests, page = await a.state.threadPage({ ...query, cursor });
    assert.ok(requests - before <= 2, 'A page must not scan the remaining native history to promote catalog rows');
    assert.ok(page.data.length + page.updates.length <= query.limit);
    for (const thread of page.data) {
      assert.equal(seen.has(thread.id), false);
      seen.set(thread.id, thread);
    }
    for (const thread of page.updates) {
      assert.equal(seen.get(thread.id).catalogOnly, true);
      seen.set(thread.id, thread);
    }
    if (!page.data.length && page.updates.length) updateOnlyPages++;
    assert.ok(++pages < 100, 'The native and catalog cursors must eventually finish');
    cursor = page.nextCursor;
  } while (cursor);
  assert.ok(updateOnlyPages);
  assert.deepEqual([...seen.keys()], native.map(thread => thread.id).reverse());
  assert.ok([...seen.values()].every(thread => thread.path && !thread.catalogOnly));
});

test('incomplete manual-order catalog keeps native updated_at ordering', async t => {
  const { a } = fixture(t);
  seedThreadPage(a, []);
  const native = Array.from({ length: 60 }, (_, index) => ({ id: `chat-${index}`, name: `Chat ${index}`, projectId: 'local-project', cwd: a.root, provider: 'codex', createdAt: 60 - index, updatedAt: 60 - index }));
  native.at(-1).updatedAt = 10000;
  a.preferences.update({ threadOrder: { machine, projectId: 'local-project', ids: [native.at(-1).id], cutoff: 60 } });
  a.connection.call = async (_method, params) => {
    assert.equal(params.sortKey, 'updated_at');
    const sorted = [...native].sort((a, b) => b.updatedAt - a.updatedAt), offset = Number(params.cursor || 0), end = offset + params.limit;
    return { data: sorted.slice(offset, end), nextCursor: end < sorted.length ? String(end) : null, providers: ['codex'] };
  };
  const first = await a.state.threadPage({ projectId: 'local-project', limit: 30, sortKey: 'updated_at' });
  assert.deepEqual(first.data.slice(0, 2).map(thread => thread.id), ['chat-0', 'chat-59']);
  assert.ok(first.nextCursor);
});

test('the final shared page can upgrade stale catalog metadata without adding another row', async t => {
  const { a } = fixture(t);
  const [stale, recent] = seedThreadPage(a, [
    { id: 'stale', createdAt: 1, updatedAt: 30 }, { id: 'recent', createdAt: 2, updatedAt: 20 }
  ]);
  a.connection.call = async (_method, params) => params.cursor
    ? { data: [{ ...stale, name: 'Older native title', preview: 'Older preview', updatedAt: 10 }], nextCursor: null, providers: ['codex'] }
    : { data: [recent], nextCursor: 'next-native', providers: ['codex'] };
  const query = { projectId: 'local-project', limit: 1, sortKey: 'updated_at' };
  const first = await a.state.threadPage(query);
  assert.equal(first.data[0].id, 'stale'); assert.equal(first.data[0].catalogOnly, true);
  const second = await a.state.threadPage({ ...query, cursor: first.nextCursor });
  assert.equal(second.data[0].id, 'recent');
  const last = await a.state.threadPage({ ...query, cursor: second.nextCursor });
  assert.deepEqual(last.data, []); assert.equal(last.nextCursor, null);
  assert.deepEqual(last.updates, [stale]);
  const samePage = await a.state.threadPage({ ...query, limit: 3 });
  assert.deepEqual(samePage.data, [stale, recent]);
  assert.deepEqual(samePage.updates, []);
  assert.equal(samePage.nextCursor, null);
});

test('overlapping native pages publish the latest metadata once', async t => {
  for (const limit of [1, 2]) await t.test(limit === 1 ? 'continuation' : 'same page', async t => {
    const { a } = fixture(t);
    const [row] = seedThreadPage(a, [{ id: 'overlap', createdAt: 2, updatedAt: 10 }]);
    const first = { ...row, name: 'First observation', updatedAt: 20 };
    const newest = { ...row, name: 'Latest observation', updatedAt: 30 };
    const older = { ...row, name: 'Older observation', updatedAt: 19 };
    const other = { ...row, id: 'another-chat', name: 'Other chat', updatedAt: 5 };
    a.connection.call = async (_method, { cursor }) => cursor
      ? { data: [newest, older, ...(limit === 2 ? [other] : [])], nextCursor: null, providers: ['codex'] }
      : { data: [first], nextCursor: 'next-native', providers: ['codex'] };
    const query = { projectId: row.projectId, limit };
    const initial = await a.state.threadPage(query);
    if (limit === 1) {
      assert.deepEqual(initial.data, [first]);
      await a.state.sync.tick();
      assert.equal(a.state.catalog('thread', row.id)?.name, first.name);
      assert.ok(!a.state.sync.state.pending.some(op => op.id === row.id));
      const following = await a.state.threadPage({ ...query, cursor: initial.nextCursor });
      assert.deepEqual(following.data, []);
      assert.deepEqual(following.updates, [newest]);
      assert.equal(following.nextCursor, null);
    } else {
      assert.deepEqual(initial.data, [newest, other]);
      assert.deepEqual(initial.updates, []);
    }
    assert.equal(a.state.sync.state.pending.find(op => op.id === row.id)?.value.name, newest.name);
  });
});

test('an equal-timestamp rename survives overlapping provider pages across the cursor chain', async t => {
  for (const limit of [1, 2]) await t.test(limit === 1 ? 'continuation' : 'same page', async t => {
    const { a } = fixture(t);
    const [row] = seedThreadPage(a, [{ id: 'renamed-overlap', createdAt: 2, updatedAt: 20 }]);
    const other = { ...row, id: 'older-chat', name: 'Older chat', createdAt: 1, updatedAt: 10 };
    let reply;
    a.connection.call = (_method, { cursor }) => cursor
      ? Promise.resolve({ data: limit === 2 ? [row, other] : [row], nextCursor: null, providers: ['codex'] })
      : new Promise(resolve => { reply = resolve; });
    const query = { projectId: row.projectId, limit };
    const listing = a.state.threadPage(query);
    if (limit === 2) a.state.captureThread({ ...row, name: 'Current title' });
    reply({ data: [row], nextCursor: 'next-native', providers: ['codex'] });
    const first = await listing;
    if (limit === 1) {
      assert.equal(first.data[0].name, row.name);
      a.state.captureThread({ ...row, name: 'Current title' });
      const next = await a.state.threadPage({ ...query, cursor: first.nextCursor });
      assert.deepEqual(next.data, []);
      assert.deepEqual(next.updates.map(item => [item.id, item.name]), [[row.id, 'Current title']]);
      assert.equal(next.nextCursor, null);
    } else {
      assert.deepEqual(first.data.map(item => [item.id, item.name]), [[row.id, 'Current title'], [other.id, other.name]]);
      assert.deepEqual(first.updates, []);
    }
    const pending = a.state.sync.state.pending.find(op => op.id === row.id)?.value;
    assert.equal(pending?.name, 'Current title');
    assert.equal(pending?.updatedAt, row.updatedAt);
  });
});

test('a buffered native row applies a rename made between cursor requests', async t => {
  const { a } = fixture(t);
  const [catalog] = seedThreadPage(a, [{ id: 'catalog-first', createdAt: 2, updatedAt: 20 }]);
  const buffered = { ...catalog, id: 'older-native', name: 'Old title', createdAt: 1, updatedAt: 10, cwd: path.join(a.root, 'worktree') };
  let reads = 0;
  a.connection.call = async () => {
    reads++;
    return { data: [buffered], nextCursor: null, providers: ['codex'] };
  };
  const query = { projectId: catalog.projectId, limit: 1 };
  const first = await a.state.threadPage(query);
  assert.deepEqual(first.data.map(row => row.id), [catalog.id]);
  a.state.captureThread({ ...buffered, name: 'Renamed while buffered' });
  const next = await a.state.threadPage({ ...query, cursor: first.nextCursor });
  assert.deepEqual(next.data, [{ ...buffered, name: 'Renamed while buffered' }]);
  assert.equal(next.nextCursor, null);
  assert.equal(reads, 1);
});

test('a buffered native row reflects a second rename that restores the original title', async t => {
  const { a } = fixture(t);
  const [catalog, buffered] = seedThreadPage(a, [
    { id: 'catalog-first', createdAt: 2, updatedAt: 20 }, { id: 'older-native', createdAt: 1, updatedAt: 10 }
  ]);
  let reply;
  a.connection.call = () => new Promise(resolve => { reply = resolve; });
  const query = { projectId: catalog.projectId, limit: 1 };
  const listing = a.state.threadPage(query);
  a.state.captureThread({ ...buffered, name: 'Temporary title' });
  reply({ data: [buffered], nextCursor: null, providers: ['codex'] });
  const first = await listing;
  assert.deepEqual(first.data.map(row => row.id), [catalog.id]);
  a.state.captureThread(buffered);
  await a.state.sync.tick();
  assert.ok(!a.state.sync.state.pending.some(op => op.id === buffered.id));
  const next = await a.state.threadPage({ ...query, cursor: first.nextCursor });
  assert.deepEqual(next.data.map(row => row.name), [buffered.name]);
});

test('a delayed native page cannot upload a reverted title after sync drains the outbox', async t => {
  const { a, b } = fixture(t);
  const [original] = seedThreadPage(a, [{ id: 'reverted-title', createdAt: 2, updatedAt: 10 }]);
  const temporary = { ...original, name: 'Temporary title' };
  let reply;
  a.connection.call = () => new Promise(resolve => { reply = resolve; });
  const listing = a.state.threadPage({ projectId: original.projectId, limit: 1 });
  a.state.captureThreadName(original.id, temporary.name);
  a.state.captureThreadName(original.id, original.name);
  await a.state.sync.tick();
  assert.equal(a.state.sync.state.pending.length, 0);
  reply({ data: [temporary], nextCursor: null, providers: ['codex'] });
  assert.deepEqual((await listing).data, [original]);
  assert.equal(a.state.sync.state.pending.length, 0);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.catalog('thread', original.id)?.name, original.name);
});

test('a delayed native page preserves a peer title received after the list started', async t => {
  const { a, b } = fixture(t);
  const [original] = seedThreadPage(a, [{ id: 'peer-title', createdAt: 2, updatedAt: 10 }]);
  let reply;
  a.connection.call = () => new Promise(resolve => { reply = resolve; });
  const listing = a.state.threadPage({ projectId: original.projectId, limit: 1 });
  b.state.sync.capture('thread', machine, original.id, { ...a.state.catalog('thread', original.id), name: 'Peer title' });
  await b.state.sync.tick(); await a.state.sync.tick();
  reply({ data: [original], nextCursor: null, providers: ['codex'] });
  assert.deepEqual((await listing).data, [{ ...original, name: 'Peer title' }]);
  assert.equal(a.state.sync.state.pending.length, 0);
});

test('a rename merges into the latest server project and preview', async t => {
  const { a, b } = fixture(t);
  const oldProject = a.state.captureProject({ id: 'old-project', name: 'Old project', roots: [{ path: a.root }] }, true);
  const thread = { id: 'renamed-chat', name: 'Old title', preview: 'Old preview', createdAt: 1, updatedAt: 10 };
  a.state.captureThread({ ...thread, cwd: a.root, projectId: oldProject.id });
  await a.state.sync.tick(); await b.state.sync.tick();
  const newProject = b.state.captureProject({ id: 'new-project', name: 'New project', roots: [{ path: b.root }] }, true);
  b.state.captureThread({ ...thread, cwd: b.root, projectId: newProject.id, preview: 'New reply', updatedAt: 20 });
  await b.state.sync.tick();
  assert.equal(a.state.catalog('thread', thread.id).project, oldProject.sharedId);
  a.state.captureThreadName(thread.id, 'New title');
  await a.state.sync.tick(); await b.state.sync.tick();
  for (const client of [a, b]) {
    assert.deepEqual(client.state.catalog('thread', thread.id), { ...thread, name: 'New title', preview: 'New reply', updatedAt: 20, provider: 'codex', project: newProject.sharedId });
  }
});

test('a newer local preview keeps the manual title when a peer also updates the preview', async t => {
  const { a, b, chat, local } = await mergeFixture(t);
  a.state.captureThreadName(chat.id, 'Manual title');
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.catalog('thread', chat.id).name, 'Manual title');
  assert.deepEqual(b.state.status().manualTitles, [[chat.id, 'Manual title']]);
  a.state.captureThread({ id: chat.id, name: 'Manual title', updatedAt: 2, preview: 'Peer reply' });
  await a.state.sync.tick();
  b.connection.call = async () => ({ data: [{ ...chat, updatedAt: 3, preview: 'Next reply' }], nextCursor: null });
  await b.state.threadPage({ projectId: local.id });
  await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
  const row = a.state.catalog('thread', chat.id);
  assert.deepEqual([row.name, row.preview, row.project], ['Manual title', 'Next reply', local.sharedId]);
  assert.equal(b.state.sync.pending(), false);
  b.restart();
  const page = await b.state.threadPage({ projectId: local.id });
  assert.equal(page.data[0].name, 'Manual title');
  assert.equal(b.state.sync.pending(), false);
});

test('keeping a saved title resolves an ambiguous legacy rename for both clients', async t => {
  const { a, b, database } = fixture(t);
  const chat = { id: 'choice', name: 'Saved', updatedAt: 1 };
  a.state.captureThread(chat);
  await a.state.sync.tick();
  const key = stateKey('thread', machine, chat.id);
  database.db.prepare('INSERT INTO sync_thread_titles VALUES(?,?,1,NULL)').run(key, chat.name);
  database.db.prepare("UPDATE sync_entries SET value=json_set(value,'$.name','Alternate'),revision=revision+1 WHERE key=?").run(key);
  await b.state.sync.tick();
  const version = database.state.get(key).revision;
  assert.deepEqual(b.state.status().conflicts, [{ key, version, kind: 'thread', titles: ['Saved', 'Alternate'] }]);
  await b.state.resolveTitle(key, chat.name, version);
  assert.deepEqual(b.calls.map(call => [call.method, call.params]), [['thread/name/set', { threadId: chat.id, name: chat.name }]]);
  assert.deepEqual(b.state.status().conflicts, []);
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.deepEqual(a.state.status().conflicts, []);
  assert.equal(database.state.get(key).titleChoices, undefined);
  assert.equal(database.state.get(key).value.name, chat.name);
  database.db.prepare("UPDATE sync_entries SET value=json_set(value,'$.name','Another'),revision=revision+1 WHERE key=?").run(key);
  await b.state.sync.tick();
  const stale = b.state.status().conflicts[0];
  a.state.captureThreadName(chat.id, 'Newer manual edit');
  await a.state.sync.tick();
  await assert.rejects(b.state.resolveTitle(key, chat.name, stale.version), /title changed/);
  assert.equal(database.state.get(key).value.name, 'Newer manual edit');
  assert.equal(b.state.catalog('thread', chat.id).name, 'Newer manual edit');
  assert.equal(b.calls.length, 1);
});

test('a newer rename during title verification replaces the choice before it reaches the provider or UI', async t => {
  const { a, b, database } = fixture(t);
  const chat = { id: 'late-rename', name: 'Saved', updatedAt: 1 };
  a.state.captureThread(chat);
  await a.state.sync.tick();
  const key = stateKey('thread', machine, chat.id);
  database.db.prepare('INSERT INTO sync_thread_titles VALUES(?,?,1,NULL)').run(key, chat.name);
  database.db.prepare("UPDATE sync_entries SET value=json_set(value,'$.name','Alternate'),revision=revision+1 WHERE key=?").run(key);
  await b.state.sync.tick();
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    if (method === 'state-get' && args.kind === 'thread') {
      await a.state.sync.tick();
      a.state.captureThreadName(chat.id, 'Newer title');
      await a.state.sync.tick();
    }
    return call(method, args);
  };
  const save = b.state.sync.saveAsync.bind(b.state.sync);
  let retry;
  b.state.sync.saveAsync = async () => {
    await save();
    if (!retry && b.state.sync.state.pendingTitles?.[key]) retry = b.state.saveProviderTitle(key);
  };
  const result = await b.state.resolveTitle(key, 'Alternate', database.state.get(key).revision);
  await retry;
  assert.ok(retry);
  assert.equal(b.bridgeCalls.filter(call => call.method === 'state-get' && call.args.kind === 'thread').length, 1);
  assert.equal(result.name, 'Newer title');
  assert.equal(b.state.catalog('thread', chat.id).name, 'Newer title');
  assert.equal(b.state.sync.state.pendingTitles[key], undefined);
  assert.deepEqual(b.calls, []);
  b.restart();
  assert.equal(b.state.catalog('thread', chat.id).name, 'Newer title');
});

test('a replacement title waits for the older provider write and survives its failure', async t => {
  const { a } = fixture(t);
  const id = 'replacement-title', key = stateKey('thread', machine, id);
  a.state.captureThread({ id, name: 'Original', updatedAt: 1 });
  await a.state.sync.tick();
  const first = Promise.withResolvers(), started = Promise.withResolvers(), names = [];
  a.connection.call = async (method, params) => {
    assert.equal(method, 'thread/name/set');
    names.push(params.name);
    if (names.length === 1) { started.resolve(); return first.promise; }
  };
  const rename = async name => {
    a.state.captureThreadName(id, name);
    await a.state.sync.tick();
    const { revision } = a.state.sync.receivedEntry(key);
    (a.state.sync.state.pendingTitles ||= {})[key] = { name, revision };
  };
  await rename('First');
  const older = a.state.saveProviderTitle(key);
  await started.promise;
  await rename('Second');
  const newer = a.state.saveProviderTitle(key);
  assert.deepEqual(names, ['First']);
  first.reject(new Error('Old write failed'));
  await assert.rejects(older, /Old write failed/);
  await newer;
  assert.deepEqual(names, ['First', 'Second']);
  assert.equal(a.state.sync.state.pendingTitles[key], undefined);
});

test('a resolved title retries the provider rename after restart unless superseded', async t => {
  for (const superseded of [false, true]) {
    const { a, b, database } = fixture(t);
    const chat = { id: 'provider-title', name: 'Saved', updatedAt: 1 };
    a.state.captureThread(chat);
    await a.state.sync.tick();
    const key = stateKey('thread', machine, chat.id);
    database.db.prepare('INSERT INTO sync_thread_titles VALUES(?,?,1,NULL)').run(key, chat.name);
    database.db.prepare("UPDATE sync_entries SET value=json_set(value,'$.name','Alternate'),revision=revision+1 WHERE key=?").run(key);
    await b.state.sync.tick();
    const version = database.state.get(key).revision;
    const call = b.connection.call;
    b.connection.call = async () => { throw new Error('Provider disconnected'); };
    await assert.rejects(b.state.resolveTitle(key, 'Alternate', version), /Provider disconnected/);
    assert.equal(database.state.get(key).value.name, 'Alternate');
    b.restart();
    b.connection.call = call;
    if (superseded) {
      await a.state.sync.tick();
      a.state.captureThreadName(chat.id, 'New title');
      await a.state.sync.tick();
    }
    await b.state.tick();
    await b.state.tick();
    assert.deepEqual(b.calls.filter(call => call.method === 'thread/name/set').map(call => call.params),
      superseded ? [] : [{ threadId: chat.id, name: 'Alternate' }]);
    assert.equal(b.state.sync.state.pendingTitles[key], undefined);
    if (!superseded) {
      database.db.prepare("UPDATE sync_entries SET value=json_set(value,'$.name','Saved'),revision=revision+1 WHERE key=?").run(key);
      assert.equal(database.state.get(key).titleChoices, undefined);
    }
  }
});

test('a new provider observation can restore an earlier automatic title without a preview conflict', async t => {
  const { a, b, chat } = await mergeFixture(t);
  b.state.captureThread({ ...chat, name: 'Generated' });
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', chat.id).name, 'Generated');
  assert.equal(b.state.captureThread(chat).name, chat.name);
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', chat.id).name, chat.name);
});

test('a peer preview alone cannot reject a newly generated title', async t => {
  const { a, b, chat } = await mergeFixture(t);
  a.state.captureThread({ id: chat.id, name: chat.name, updatedAt: 2, preview: 'Peer reply' });
  await a.state.sync.tick();
  const generated = { ...chat, name: 'Generated title', updatedAt: 3, preview: 'Next reply' };
  b.state.captureThread(generated);
  await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', chat.id).name, generated.name);
  b.restart();
  assert.equal(b.state.captureThread({ ...generated, updatedAt: 4 }).name, generated.name);
});

test('a preview conflict preserves a title saved before manual renames were tracked', async t => {
  const { a, b, chat, local } = await mergeFixture(t);
  a.state.captureThread({ id: chat.id, name: 'Saved title', updatedAt: 1 });
  await a.state.sync.tick(); await b.state.sync.tick();
  a.state.captureThread({ id: chat.id, name: 'Saved title', updatedAt: 2, preview: 'Peer reply' });
  await a.state.sync.tick();
  b.state.captureThread({ ...chat, updatedAt: 3, preview: 'Next reply' });
  await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
  const row = a.state.catalog('thread', chat.id);
  assert.deepEqual([row.name, row.preview], ['Saved title', 'Next reply']);
  b.restart();
  b.connection.call = async () => ({ data: [{ ...chat, updatedAt: 4, preview: 'Later reply' }], nextCursor: null });
  const page = await b.state.threadPage({ projectId: local.id });
  assert.equal(page.data[0].name, 'Saved title');
  await b.state.sync.tick(); await a.state.sync.tick();
  const refreshed = a.state.catalog('thread', chat.id);
  assert.deepEqual([refreshed.name, refreshed.preview], ['Saved title', 'Later reply']);
  const updated = { ...chat, name: 'New provider title', updatedAt: 5, preview: 'Another reply' };
  b.connection.call = async () => ({ data: [updated], nextCursor: null });
  assert.equal((await b.state.threadPage({ projectId: local.id })).data[0].name, updated.name);
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', chat.id).name, updated.name);
});

test('a second rename and move with sync off survive restart and a stale provider refresh', async t => {
  const { a, b, chat, target } = await mergeFixture(t);
  const folder = path.join(b.root, 'target');
  fs.mkdirSync(folder);
  const dest = await b.state.bind(target.sharedId, folder);
  a.state.captureThreadName(chat.id, 'First title');
  await a.state.sync.tick(); await b.state.sync.tick();
  b.shared.enabled = false;
  const calls = b.bridgeCalls.length;
  b.state.captureThreadName(chat.id, 'New title');
  b.state.captureThreadProject(chat.id, dest.id);
  await b.state.sync.tick();
  assert.equal(b.bridgeCalls.length, calls);
  b.restart();
  b.shared.enabled = true;
  b.connection.call = async () => ({ data: [{ ...chat, updatedAt: 2 }], nextCursor: null });
  const page = await b.state.threadPage({ projectId: dest.id });
  assert.equal(page.data[0].name, 'New title');
  assert.equal(b.state.threadBinding(chat.id).root, folder);
  await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
  const row = a.state.catalog('thread', chat.id);
  assert.deepEqual([row.name, row.project], ['New title', target.sharedId]);
});

test('a rename keeps an earlier catalog update queued for the same conversation', async t => {
  const { a, b } = fixture(t);
  const thread = { id: 'pending-catalog', name: 'Old title', preview: 'First reply', createdAt: 1, updatedAt: 10, cwd: a.root };
  a.state.captureThread(thread);
  a.state.captureThreadName(thread.id, 'New title');
  await a.state.sync.tick(); await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(a.state.sync.pending(), false);
  const { name, preview } = b.state.catalog('thread', thread.id);
  assert.deepEqual([name, preview], ['New title', thread.preview]);
});

test('a list update queued behind a rename cannot overwrite newer peer metadata', async t => {
  for (const [scenario, updatedAt, legacy] of [['older', 15, false], ['equal timestamp', 20, false], ['legacy outbox', 15, true], ['legacy outbox with equal timestamp', 20, true]]) await t.test(scenario, async t => {
    const { a, b } = fixture(t);
    const oldProject = a.state.captureProject({ id: 'old-project', name: 'Old project', roots: [{ path: a.root }] }, true);
    const thread = { id: 'renamed-chat', name: 'Old title', preview: 'Old preview', createdAt: 1, updatedAt: 10, provider: 'codex' };
    a.state.captureThread({ ...thread, cwd: a.root, projectId: oldProject.id });
    await a.state.sync.tick(); await b.state.sync.tick();
    const newProject = b.state.captureProject({ id: 'new-project', name: 'New project', roots: [{ path: b.root }] }, true);
    b.state.captureThread({ ...thread, cwd: b.root, projectId: newProject.id, preview: 'Peer reply', updatedAt: 20 });
    await b.state.sync.tick();
    a.state.captureThreadName(thread.id, 'New title');
    if (legacy) {
      a.state.sync.capture('thread', machine, thread.id, { ...thread, name: 'New title', project: oldProject.sharedId, preview: 'Intermediate reply', updatedAt });
      a.restart();
    } else {
      a.connection.call = async () => ({ data: [{ ...thread, name: 'New title', cwd: a.root, projectId: oldProject.id, preview: 'Intermediate reply', updatedAt }], nextCursor: null, providers: ['codex'] });
      await a.state.threadPage({ projectId: oldProject.id, limit: 1 });
    }
    a.state.sync.load();
    assert.deepEqual(a.state.sync.state.pending.map(op => op.kind), ['threadName', 'thread']);
    await a.state.sync.tick(); await a.state.sync.tick(); await b.state.sync.tick();
    assert.equal(a.state.sync.pending(), false);
    assert.deepEqual(b.state.catalog('thread', thread.id), { ...thread, name: 'New title', project: newProject.sharedId, preview: 'Peer reply', updatedAt: 20 });
  });
});

test('a list update queued behind a rename publishes after an unchanged acknowledgement', async t => {
  for (const scenario of ['rename only', 'earlier catalog write still pending', 'legacy outbox']) await t.test(scenario, async t => {
    const { a, b } = fixture(t);
    const earlier = scenario === 'earlier catalog write still pending';
    const thread = { id: 'renamed-chat', name: 'Old title', preview: '', createdAt: 1, updatedAt: 10, cwd: a.root };
    a.state.captureThread(thread);
    await a.state.sync.tick();
    if (earlier) a.state.captureThread({ ...thread, preview: 'Earlier reply', updatedAt: 15 });
    a.state.captureThreadName(thread.id, 'New title');
    a.state.captureThread({ ...thread, name: 'New title', preview: 'New reply', updatedAt: 20 });
    if (scenario === 'legacy outbox') {
      delete a.state.sync.state.pending.at(-1).observedThreadRevision;
      a.state.sync.savePending();
      a.restart();
    }
    await a.state.sync.tick(); await a.state.sync.tick();
    if (earlier) await a.state.sync.tick();
    await b.state.sync.tick();
    assert.equal(a.state.sync.pending(), false);
    assert.equal(b.state.catalog('thread', thread.id).preview, 'New reply');
  });
});

test('a confirmed rename survives until the first catalog entry is created', async t => {
  for (const restart of [false, true]) await t.test(restart ? 'restart before the first list' : 'rename during the first list', async t => {
    const { a, b } = fixture(t);
    const original = { id: 'uncataloged-chat', name: 'Old title', cwd: a.root, updatedAt: 10, createdAt: 5, provider: 'codex', projectId: null };
    let reply;
    a.connection.call = () => new Promise(resolve => { reply = resolve; });
    let listing = restart ? null : a.state.threadPage({ limit: 1 });
    a.state.captureThreadName(original.id, 'Manual title');
    await a.state.sync.tick();
    assert.equal(a.state.catalog('thread', original.id), undefined);
    if (restart) { a.restart(); listing = a.state.threadPage({ limit: 1 }); }
    reply({ data: [original], nextCursor: null, providers: ['codex'] });
    assert.deepEqual((await listing).data, [{ ...original, name: 'Manual title' }]);
    await a.state.sync.tick(); await b.state.sync.tick();
    assert.equal(a.state.sync.pending(), false);
    assert.equal(b.state.catalog('thread', original.id)?.name, 'Manual title');
  });
});

test('a rename waiting for catalog metadata stays with its sync destination', async t => {
  const { a, b } = fixture(t);
  const original = a.shared.key;
  const thread = { id: 'parked-title', name: 'Old title', createdAt: 1, updatedAt: 10, cwd: a.root };
  a.state.captureThreadName(thread.id, 'Manual title');
  assert.equal(a.state.sync.pending(), true);
  assert.equal(a.state.sync.pending({ excludeWaitingTitles: true }), false);
  a.shared.key = 'fixture-server:/different-folder';
  await a.state.sync.tick();
  assert.equal(a.state.sync.pending(), false);
  assert.equal(a.state.catalog('thread', thread.id), undefined);
  a.restart(); a.shared.key = original;
  assert.equal(a.state.sync.pending(), true);
  assert.equal(a.state.sync.pending({ excludeWaitingTitles: true }), false);
  a.state.captureThread(thread);
  assert.equal(a.state.sync.pending({ excludeWaitingTitles: true }), true);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.catalog('thread', thread.id).name, 'Manual title');
});

test('a larger conversation refresh cursor supports normal-sized subsequent pages', async t => {
  const { a } = fixture(t);
  const rows = seedThreadPage(a, Array.from({ length: 12 }, (_, i) => ({ id: 'sized-' + i, createdAt: 100 - i, updatedAt: 100 - i })));
  a.connection.call = async (_method, { cursor, limit }) => {
    const start = Number(cursor || 0), end = start + limit;
    return { data: rows.slice(start, end), nextCursor: end < rows.length ? String(end) : null, providers: ['codex'] };
  };
  const query = { projectId: 'local-project', sortKey: 'updated_at' };
  const first = await a.state.threadPage({ ...query, limit: 7 });
  const second = await a.state.threadPage({ ...query, limit: 3, cursor: first.nextCursor });
  const last = await a.state.threadPage({ ...query, limit: 3, cursor: second.nextCursor });
  assert.deepEqual([...first.data, ...second.data, ...last.data].map(row => row.id), rows.map(row => row.id));
  assert.equal(last.nextCursor, null);
});

test('native metadata capture yields to other work and checks the connection before continuing', async t => {
  const { a } = fixture(t);
  const rows = seedThreadPage(a, Array.from({ length: 60 }, (_, i) => ({ id: 'yield-' + i, createdAt: 100 - i, updatedAt: 100 - i })));
  a.connection.call = async () => ({ data: rows, nextCursor: null, providers: ['codex'] });
  const capture = a.state.captureThread.bind(a.state);
  let time = 0, captured = 0, yieldedAfter, switched = false;
  t.mock.method(performance, 'now', () => time);
  t.mock.method(a.state, 'captureThread', (...args) => {
    captured++; time += 10;
    if (captured === 1) setImmediate(() => {
      yieldedAfter = captured;
      a.preferences.archiveThread(machine, rows[0].id);
    });
    if (switched) assert.fail('A stale request captured a conversation after the connection changed');
    return capture(...args);
  });
  const query = { projectId: 'local-project', limit: 60 };
  const page = await a.state.threadPage(query);
  assert.equal(yieldedAfter, 2);
  assert.deepEqual(page.data.map(row => row.id), rows.slice(1).map(row => row.id));

  t.mock.method(a.state, 'captureThread', (...args) => {
    time += 20;
    assert.equal(switched, false);
    setImmediate(() => { switched = true; a.connection.session = {}; });
    return capture(...args);
  });
  await assert.rejects(a.state.threadPage(query), /Conversation connection changed/);
  assert.equal(switched, true);
});

test('a delayed native list preserves renames and worktree paths for native and cached rows', async t => {
  for (const catalogOnly of [false, true]) await t.test(catalogOnly ? 'cached row' : 'native row', async t => {
    const { a } = fixture(t);
    const [row] = seedThreadPage(a, [{ id: 'late-rename', createdAt: 1, updatedAt: 1 }]);
    row.cwd = path.join(a.root, 'nested-worktree');
    let reply;
    a.connection.call = () => new Promise(resolve => { reply = resolve; });
    const listing = a.state.threadPage({ projectId: row.projectId, limit: 1 });
    const renamed = a.state.captureThread({ ...row, name: 'Renamed during the native request' });
    const pending = a.state.sync.state.pending.find(op => op.id === row.id);
    assert.equal(pending.value.updatedAt, row.updatedAt);
    reply({ data: catalogOnly ? [] : [row], nextCursor: null, providers: ['codex'] });
    const page = await listing;
    assert.equal(a.state.sync.state.pending.find(op => op.id === row.id), pending);
    assert.equal(page.data[0].name, renamed.name);
    assert.equal(page.data[0].cwd, catalogOnly ? a.root : row.cwd);
    assert.equal(Boolean(page.data[0].catalogOnly), catalogOnly);
  });
});

test('a yielded all-projects refresh preserves metadata queued after its native page arrived', async t => {
  const { a } = fixture(t);
  const rows = seedThreadPage(a, Array.from({ length: 3 }, (_, i) => ({ id: 'rename-' + i, createdAt: 100 - i, updatedAt: 100 - i })));
  a.connection.call = async () => ({ data: rows, nextCursor: null, providers: ['codex'] });
  const capture = a.state.captureThread.bind(a.state), target = rows.at(-1);
  const destinationRoot = path.dirname(a.root);
  const project = a.state.captureProject({ id: 'move-destination', name: 'Destination', roots: [{ path: destinationRoot }] }, true);
  let time = 0, renamed;
  t.mock.method(performance, 'now', () => time);
  t.mock.method(a.state, 'captureThread', (row, ...args) => {
    if (row === rows[0]) setImmediate(() => {
      renamed = capture({ ...target, name: 'Renamed while refreshing', projectId: project.id, cwd: destinationRoot });
    });
    time += 20;
    return capture(row, ...args);
  });
  const page = await a.state.threadPage({ limit: rows.length });
  assert.equal(renamed?.updatedAt, target.updatedAt);
  const queued = a.state.sync.state.pending.find(op => op.id === target.id)?.value;
  const listed = page.data.find(row => row.id === target.id);
  assert.equal(queued?.name, renamed.name);
  assert.equal(queued?.project, project.sharedId);
  assert.equal(listed?.name, renamed.name);
  assert.equal(listed?.projectId, project.id);
  assert.equal(listed?.cwd, destinationRoot);
});

test('empty native pages advance within the work budget and repeated native cursors are rejected across pages', async t => {
  const { a } = fixture(t);
  seedThreadPage(a, []);
  let requests = 0;
  a.connection.call = async () => { requests++; return { data: [], nextCursor: 'next', providers: ['codex'] }; };
  const query = { projectId: 'local-project', limit: 30, sortKey: 'updated_at' };
  const first = await a.state.threadPage(query);
  assert.equal(requests, 2);
  assert.deepEqual(first.data, []);
  assert.ok(first.nextCursor);
  await assert.rejects(a.state.threadPage({ ...query, cursor: first.nextCursor }), /repeated a list cursor/);
  assert.equal(requests, 2);
});

test('fresh shared pages expire older snapshots while preserving recent cursors and retries', async t => {
  const { a } = fixture(t);
  const native = seedThreadPage(a, Array.from({ length: 120 }, (_, index) => ({ id: `chat-${index}`, createdAt: 120 - index, updatedAt: 120 - index })));
  let releaseFirst;
  const firstWait = new Promise(resolve => { releaseFirst = resolve; });
  let calls = 0;
  a.connection.call = async (_method, params) => {
    if (++calls === 1) await firstWait;
    const offset = Number(params.cursor || 0), end = offset + params.limit;
    return { data: native.slice(offset, end), nextCursor: end < native.length ? String(end) : null, providers: ['codex'] };
  };
  const query = { projectId: 'local-project', limit: 30, sortKey: 'updated_at' };
  const delayed = a.state.threadPage(query);
  const second = await a.state.threadPage(query), third = await a.state.threadPage(query);
  releaseFirst();
  const first = await delayed;
  assert.ok(a.state.threadPages.has(first.nextCursor));
  assert.ok(a.state.threadPages.has(second.nextCursor));
  assert.ok(a.state.threadPages.has(third.nextCursor));
  let latest;
  for (let i = 0; i < 12; ++i) latest = await a.state.threadPage(query);
  assert.equal(new Set([...a.state.threadPages.values()].map(page => page.catalog)).size, 2);
  await assert.rejects(a.state.threadPage({ ...query, cursor: first.nextCursor }), /list expired/);
  const continuation = await a.state.threadPage({ ...query, cursor: latest.nextCursor });
  assert.deepEqual((await a.state.threadPage({ ...query, cursor: latest.nextCursor })).data, continuation.data);
});

test('shared title previews are bounded and still searchable when the native provider is unavailable', async t => {
  const { a } = fixture(t);
  seedThreadPage(a, Array.from({ length: 5 }, (_, index) => ({ id: `match-${index}`, createdAt: index, updatedAt: index })));
  let calls = 0;
  a.connection.call = async () => { calls++; throw Object.assign(new Error('Provider unavailable'), { providerErrors: [{ provider: 'codex', message: 'Provider unavailable' }] }); };
  const query = { searchTerm: 'match', limit: 2 };
  const previews = [];
  const first = await a.state.threadPage(query, { onSearchTitles: threads => previews.push(...threads) });
  assert.equal(previews.length, 2); assert.equal(calls, 1);
  assert.equal(first.errors[0].provider, 'codex'); assert.ok(!first.failed);
  const second = await a.state.threadPage({ ...query, cursor: first.nextCursor });
  assert.equal(second.data.length, 2); assert.equal(second.data.some(thread => first.data.some(row => row.id === thread.id)), false); assert.equal(calls, 1);
  const last = await a.state.threadPage({ ...query, cursor: second.nextCursor });
  assert.equal(last.data.length, 1); assert.equal(last.nextCursor, null);
  const nativeOnly = await a.state.threadPage(query, { nativeOnly: true });
  assert.equal(nativeOnly.data.length, 0); assert.equal(nativeOnly.failed, true);
});

test('shared project pages include other agents mapped to the same folder and respect an explicit provider filter', async t => {
  const { a } = fixture(t);
  const foreign = agentId('sample', 'thread', 'chat');
  const native = seedThreadPage(a, [
    { id: 'codex-chat', createdAt: 100, updatedAt: 100 },
    { id: foreign, provider: 'sample', createdAt: 200, updatedAt: 200 }
  ]);
  a.connection.call = async () => ({ data: [native[0]], nextCursor: null, providers: ['codex'] });
  const query = { projectId: 'local-project', limit: 5 };
  const mixed = await a.state.threadPage(query, { provider: 'codex' });
  assert.deepEqual(mixed.data.map(thread => thread.id), [foreign, 'codex-chat']);
  const filtered = await a.state.threadPage({ ...query, provider: 'codex' }, { provider: 'codex' });
  assert.deepEqual(filtered.data.map(thread => thread.id), ['codex-chat']);
});

test('app archives hide provider chats across restart and sync without provider archive support', async t => {
  const { a, b } = fixture(t), id = agentId('sample', 'thread', 'archive-me');
  const thread = { id, provider: 'sample', name: 'Keep its native history', cwd: a.root, updatedAt: 1 };
  a.state.archive(id);
  assert.equal(a.state.sync.state.pending.find(op => op.kind === 'thread' && op.id === id).value, null, 'archiving an uncatalogued chat must create a tombstone');
  assert.deepEqual(a.state.threads([thread], null), []);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual(b.state.threads([thread], null), []);
  a.restart(); b.restart();
  a.shared.enabled = false; b.shared.enabled = false;
  assert.deepEqual(a.state.threads([thread], null), []);
  assert.deepEqual(b.state.threads([thread], null), []);
  assert.deepEqual(a.calls, []); assert.deepEqual(b.calls, []);
  a.switchMachine('access:other-host:22');
  assert.deepEqual(a.state.threads([thread], null), [thread], 'archives must stay machine scoped');
});

test('only an explicit restore makes archived chats visible again locally and across sync', async t => {
  const { a, b } = fixture(t), id = agentId('sample', 'thread', 'restore-me');
  const thread = { id, provider: 'sample', name: 'Keep history', cwd: a.root, updatedAt: 1 };
  a.state.archive(id);
  await a.state.sync.tick(); await b.state.sync.tick();
  a.state.captureThread(thread);
  assert.deepEqual(a.state.threads([thread], null), []);
  a.state.restore(thread);
  assert.deepEqual(a.state.threads([thread], null).map(row => row.id), [id]);
  await a.state.sync.tick(); await b.state.sync.tick();
  b.restart();
  assert.deepEqual(b.state.threads([thread], null).map(row => row.id), [id]);
  b.state.archive(id);
  b.state.restore(thread);
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.deepEqual(a.state.threads([thread], null).map(row => row.id), [id]);
});

test('a first sync after archive keeps the title and a cleared project through restore', async t => {
  const { a, b } = fixture(t), id = 'archived-before-first-sync';
  const thread = { id, name: 'Original title', provider: 'codex', project: null };
  a.state.sync.capture('thread', machine, id, thread);
  await a.state.sync.tick();
  a.state.archive(id);
  await a.state.sync.tick(); await b.state.sync.tick();
  b.restart();
  assert.deepEqual(b.state.archivedThread(id), thread);
  assert.equal(b.state.catalog('thread', id), null);
  b.state.projectId = () => 'stale-folder';
  b.state.restore({ id, projectId: 'old-local-folder' });
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', id).name, thread.name);
  assert.equal(a.state.catalog('thread', id).project, null);
  assert.equal(a.state.sync.receivedEntry(stateKey('thread', machine, id)).archivedThread, undefined);
});

test('a pending restore stays visible across restart and keeps its project and later rename', async t => {
  const { a, b } = fixture(t), id = 'pending-restore';
  const thread = { id, provider: 'codex', name: 'Shared title', project: 'shared-folder' };
  a.state.sync.capture('thread', machine, id, thread);
  await a.state.sync.tick();
  a.state.archive(id);
  await a.state.sync.tick(); await b.state.sync.tick();
  b.state.restore(b.state.archivedThread(id));
  assert.equal(b.state.threads([], undefined)[0].name, thread.name);
  b.state.captureThreadName(id, 'New title');
  b.restart();
  assert.equal(b.state.threads([], undefined)[0].name, 'New title');
  assert.equal(b.state.threadRecord(id).project, thread.project);
  await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', id).name, 'New title');
});

test('archive keeps a pending manual rename and restore rejects a stale provider title', async t => {
  const { a, b } = fixture(t), id = 'manual-archive';
  const thread = { id, provider: 'codex', name: 'Provider title', updatedAt: 1 };
  a.state.captureThread(thread);
  await a.state.sync.tick();
  a.state.captureThreadName(id, 'Manual title');
  a.state.archive(id);
  await a.state.sync.tick(); await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.archivedThread(id).name, 'Manual title');
  b.state.restore(thread);
  await b.state.sync.tick();
  assert.equal(b.state.hasManualTitle(id), true);
  assert.equal(b.state.captureThread({ ...thread, updatedAt: 2 }, undefined, b.state.threadObservation()).name, 'Manual title');
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', id).name, 'Manual title');
});

test('archiving before the first upload preserves pending metadata for other computers', async t => {
  const { a, b } = fixture(t), id = 'archived-before-upload';
  const thread = { id, name: 'Pending title', provider: 'codex', project: 'project' };
  a.state.sync.capture('thread', machine, id, thread);
  a.state.archive(id);
  assert.deepEqual(a.state.archivedThread(id), thread);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual(b.state.archivedThread(id), thread);
});

test('undo survives an in-flight archive acknowledgement but cannot overwrite a later archive', async t => {
  const { a, b } = fixture(t), id = 'undo-archive', key = stateKey('thread', machine, id);
  const thread = { id, name: 'History', provider: 'codex' };
  const call = a.shared.bridge.call;
  let undo = true;
  a.shared.bridge.call = async (method, args) => {
    const response = await call(method, args);
    if (undo && method === 'state-push') { undo = false; a.state.restore(thread); }
    return response;
  };
  a.state.archive(id);
  await a.state.sync.tick(); await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.catalog('thread', id)?.name, thread.name);
  a.state.archive(id); await a.state.sync.tick(); await b.state.sync.tick();
  b.restart();
  assert.equal(b.state.archivedThread(id).name, thread.name);
  a.state.restore(thread);
  b.state.restore({ ...thread, name: 'Old native name' }); await b.state.sync.tick();
  assert.equal(b.state.catalog('thread', id).name, thread.name);
  b.state.archive(id); await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.sync.receivedEntry(key).value, null);
  assert.deepEqual(a.state.threads([thread], null), []);
});

test('a received archive hides both native and shared rows even when the preference write fails', async t => {
  const { a, b } = fixture(t), id = 'archive-write-failure', key = stateKey('thread', machine, id);
  const thread = { id, provider: 'codex', name: 'Archive me', cwd: a.root, createdAt: 1, updatedAt: 1 };
  a.state.captureThread(thread); await a.state.tick(); await b.state.tick();
  const revision = b.state.sync.state.entries[key].revision;
  const write = t.mock.method(b.preferences, 'write', () => { throw new Error('Disk full'); });
  a.state.archive(id); await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.sync.state.entries[key].revision, revision);
  assert.equal(b.state.sync.queueErrors()[0].key, key);
  assert.equal(b.state.catalog('thread', id), null);
  assert.deepEqual(b.state.threads([], null, '', { capture: false }), []);
  assert.deepEqual(b.state.threads([thread], null), []);
  b.connection.call = async () => ({ data: [thread], nextCursor: null, providers: ['codex'] });
  assert.deepEqual((await b.state.threadPage({ limit: 5 })).data, []);
  b.restart(); b.shared.enabled = false;
  assert.deepEqual(b.state.threads([thread], null), []);
  write.mock.restore(); b.shared.enabled = true;
  await b.state.sync.hydrate();
  assert.deepEqual(b.preferences.read().archivedThreads[machine], [id]);
  assert.deepEqual(b.state.sync.queueErrors(), []);
});

test('saved app archives retry failed outbox writes after restart in an already seeded namespace', async t => {
  const { a, b } = fixture(t), id = agentId('sample', 'thread', 'archive-outbox-failure');
  const thread = { id, provider: 'sample', name: 'Archive me', cwd: a.root, updatedAt: 1 };
  a.state.captureThread(thread); await a.state.tick(); await b.state.tick();
  assert.equal(a.state.sync.state.seeded, true);
  const outbox = a.state.sync.file + '.outbox', rename = fs.renameSync;
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === outbox) throw new Error('Disk full writing archive outbox');
    return rename(from, to);
  });
  a.state.archive(id);
  assert.match(a.state.sync.error, /Disk full/);
  assert.deepEqual(a.preferences.read().archivedThreads[machine], [id]);
  failure.mock.restore(); a.restart();
  await a.state.tick(); await b.state.tick();
  assert.equal(a.state.catalog('thread', id), null); assert.equal(b.state.catalog('thread', id), null);
  assert.deepEqual(b.state.threads([thread], null), []);
});

test('re-enabling sharing retries uncaptured archives without replacing a pending tombstone each poll', async t => {
  const { a, b } = fixture(t), id = agentId('sample', 'thread', 'archive-reenable');
  const thread = { id, provider: 'sample', name: 'Archive me', cwd: a.root, updatedAt: 1 };
  a.state.captureThread(thread); await a.state.tick(); await b.state.tick();
  a.shared.enabled = false; await a.state.tick();
  const failure = t.mock.method(a.state.sync, 'capture', () => { throw new Error('Archive capture failed'); });
  a.state.archive(id); failure.mock.restore();
  assert.equal(a.state.sync.state.pending.some(op => op.kind === 'thread'), false);
  a.shared.enabled = true;
  const paused = t.mock.method(a.state.sync, 'tick', async () => {});
  await a.state.tick();
  const pending = a.state.sync.state.pending.find(op => op.kind === 'thread' && op.id === id);
  assert.equal(pending.value, null);
  await a.state.tick();
  assert.deepEqual(a.state.sync.state.pending.filter(op => op.kind === 'thread' && op.id === id), [pending]);
  paused.mock.restore(); await a.state.tick(); await b.state.tick();
  assert.equal(b.state.catalog('thread', id), null);
  assert.deepEqual(b.state.threads([thread], null), []);
});

test('late native metadata cannot replace local archives or pending archive tombstones', async t => {
  for (const remembered of [false, true]) await t.test(String(remembered), async t => {
    const { a, b } = fixture(t), id = agentId('sample', 'thread', 'archive-late-metadata');
    const thread = { id, provider: 'sample', name: 'Old title', cwd: a.root, updatedAt: 1 };
    a.state.captureThread(thread); await a.state.tick(); await b.state.tick();
    if (remembered) a.preferences.archiveThread(machine, id);
    else a.state.sync.capture('thread', machine, id, null);
    const pending = a.state.sync.state.pending.find(op => op.kind === 'thread' && op.id === id);
    a.state.captureThread({ ...thread, name: 'Late native title', updatedAt: 2 });
    assert.equal(a.state.sync.state.pending.find(op => op.kind === 'thread' && op.id === id), pending);
    await a.state.tick(); await b.state.tick();
    assert.equal(a.state.catalog('thread', id), null); assert.equal(b.state.catalog('thread', id), null);
    assert.deepEqual(b.state.threads([thread], null), []);
  });
});

test('archiving wins over peer metadata queued before the archive reaches that computer', async t => {
  const { a, b } = fixture(t), id = agentId('sample', 'thread', 'archived-during-rename');
  const thread = { id, provider: 'sample', name: 'Before archive', cwd: a.root, updatedAt: 1 };
  a.state.captureThread(thread); await a.state.sync.tick(); await b.state.sync.tick();
  b.state.captureThread({ ...thread, name: 'Queued peer metadata', updatedAt: 2 });
  a.state.archive(id); await a.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', id), null); assert.equal(b.state.catalog('thread', id), null);
  assert.deepEqual(b.preferences.read().archivedThreads[machine], [id]);
  assert.deepEqual(a.state.threads([thread], null), []); assert.deepEqual(b.state.threads([thread], null), []);
  assert.equal(b.state.sync.state.pending.some(op => op.kind === 'thread'), false);
});

test('an observed shared archive persists locally even while that chat has queued metadata', async t => {
  const { a, b } = fixture(t), id = agentId('sample', 'thread', 'archive-pending-metadata');
  const thread = { id, provider: 'sample', name: 'Archive me', cwd: a.root, updatedAt: 1 };
  a.state.captureThread(thread); await a.state.sync.tick(); await b.state.sync.tick();
  b.state.captureThread({ ...thread, updatedAt: 2 });
  a.state.archive(id); await a.state.sync.tick();
  const key = stateKey('thread', machine, id);
  await b.state.sync.applyEntry(a.state.sync.state.entries[key]);
  b.shared.enabled = false;
  assert.deepEqual(b.state.threads([thread], null), []);
  assert.equal(b.state.sync.state.pending.some(op => op.key === key), false);
});

test('workspace-only chats keep their shared project when its provider is disabled, restarted, and enabled again', async t => {
  const { a, b } = fixture(t), calls = [], pools = [];
  const nativeProject = { id: 'native-rapidcode', name: 'Rapidcode', roots: [{ path: a.root }] };
  const settings = { mode: 'local', localCwd: a.root };
  const config = enabled => ({ ...settings, providerOptions: { codex: { enabled }, sample: { enabled: true } } });
  const registry = Object.fromEntries(['codex', 'sample'].map(provider => [provider, {
    id: provider, name: provider, methods: rendererMethods.filter(method => provider === 'codex' || !method.startsWith('project/')),
    options: value => ({ mode: value.mode || 'local' }),
    create() {
      const adapter = new EventEmitter();
      Object.assign(adapter, { ready: false, connect: async () => { adapter.ready = true; }, disconnect: () => { calls.push({ provider, method: 'disconnect' }); adapter.ready = false; adapter.emit('disconnected'); }, call: async (method, params) => {
        calls.push({ provider, method, params });
        if (method === 'project/list') return { data: [nativeProject], nextCursor: null };
        if (method === 'thread/list') return { data: provider === 'sample' ? [{ id: 'hi', name: 'hi', cwd: a.root, updatedAt: 1 }] : [], nextCursor: null };
        if (method === 'turn/start') return { turn: { id: 'still-sample', status: 'inProgress' } };
        throw new Error('Unexpected native request: ' + method);
      } });
      return adapter;
    }
  }]));
  let pool = new AgentPool(registry); pools.push(pool); a.state.connection = pool;
  t.after(() => pools.forEach(pool => pool.disconnect()));
  const projects = async () => { a.state.nativeProjects.clear(); return a.state.projects((await pool.call('project/list')).data); };
  const members = async projectId => projectId.includes('sync-project:') ? a.state.threads([], projectId) : a.state.threads((await pool.call('thread/list', { projectId })).data, projectId);
  await pool.connect(config(true));
  const [before] = await projects(), id = agentId('sample', 'thread', 'hi');
  assert.deepEqual((await members(before.id)).map(thread => thread.id), [id]);
  await a.state.sync.tick(); await b.state.sync.tick();
  const sample = pool.connections.get('sample');
  await pool.reconfigure(config(false));
  const [disabled] = await projects();
  assert.equal(disabled.id, before.id); assert.equal(disabled.sharedId, before.sharedId);
  assert.equal(disabled.needsFolder, undefined); assert.equal(disabled.roots[0].path, a.root);
  assert.deepEqual((await members(disabled.id)).map(thread => thread.id), [id]);
  assert.equal(pool.connections.get('sample'), sample); assert.equal(sample.ready, true);
  assert.equal(calls.some(call => call.provider === 'sample' && call.method === 'disconnect'), false);
  await pool.call('turn/start', { threadId: id });
  assert.equal(calls.findLast(call => call.method === 'turn/start').provider, 'sample');
  assert.equal(a.state.threadBinding(id).provider, 'sample');
  b.connection.listProviders = () => [{ id: 'codex', connected: false }];
  assert.equal(b.state.projects([])[0].needsFolder, true, 'another computer must still choose its own folder');
  assert.deepEqual(b.state.threads([], b.state.projects([])[0].id).map(thread => thread.id), [id], 'the other computer shows the chat inside its unmapped shared project');
  pool.disconnect(); a.restart(); pool = new AgentPool(registry); pools.push(pool); a.state.connection = pool;
  await pool.connect(config(false));
  const [restarted] = await projects();
  assert.equal(restarted.id, before.id); assert.deepEqual((await members(restarted.id)).map(thread => thread.id), [id]);
  await pool.reconfigure(config(true));
  const restored = await projects();
  assert.deepEqual(restored.map(project => project.id), [before.id]);
  assert.deepEqual((await members(before.id)).map(thread => thread.id), [id]);
});

test('shared project catalogs require an explicit local folder mapping before running a peer conversation', async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'native-project-0', provider: 'codex', name: 'Shared project', roots: [{ path: a.root }] });
  a.state.captureThread({ id: 'shared-chat', projectId: project.id, cwd: a.root, name: 'Shared conversation', createdAt: 1, updatedAt: 2 });
  await a.state.tick(); await b.state.tick();
  const peer = b.state.projects([]).find(entry => entry.sharedId === project.sharedId);
  assert.ok(peer); assert.equal(peer.name, project.name); assert.equal(peer.needsFolder, true); assert.deepEqual(peer.roots, []);
  const conversation = b.state.threads([], peer.id).find(entry => entry.id === 'shared-chat');
  assert.ok(conversation); assert.equal(conversation.cwd, ''); assert.equal(conversation.needsFolder, true);
  assert.throws(() => b.state.threadBinding(conversation.id), /Choose this shared project/);
  assert.deepEqual(b.calls, []);
  const catalog = b.state.catalog('project', project.sharedId);
  assert.equal(catalog.roots, undefined); assert.equal(JSON.stringify(catalog).includes(a.root), false);
  const mapped = await b.state.bind(project.sharedId, b.root);
  assert.equal(b.state.threadBinding(conversation.id).root, b.root);
  assert.equal(a.state.threadBinding(conversation.id).root, a.root);
  const local = b.state.threads([], mapped.id).find(entry => entry.id === conversation.id);
  assert.equal(local.cwd, b.root); assert.equal(local.projectId, mapped.id); assert.equal(local.needsFolder, false);
  assert.deepEqual(b.calls.map(call => call.method), ['fs/readDirectory', 'project/create']);
  assert.equal(b.calls[0].params.path, b.root); assert.equal(b.calls[0].context.provider, 'codex');
  assert.deepEqual(b.calls[1].params.roots, [{ path: b.root }]);
  assert.equal(b.calls[1].params.idempotencyKey, hash(JSON.stringify([project.sharedId, b.root])));
});

test('each device publishes a separate project path row and peer file links require an explicit local folder', async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'path-native-project', provider: 'codex', name: 'Path project', roots: [{ path: a.root }] });
  a.state.captureThread({ id: 'path-chat', projectId: project.id, name: 'Path chat', cwd: a.root });
  await a.state.tick(); await b.state.tick();
  const sourceId = JSON.stringify([project.sharedId, a.shared.state.device]);
  assert.deepEqual(b.state.catalog('projectPath', sourceId), { roots: [a.root] });
  assert.equal(b.state.binding(project.sharedId), undefined);
  assert.throws(() => b.state.fileMapping('path-chat'), /Choose this shared project/);
  assert.deepEqual(b.calls, []);
  await b.state.bind(project.sharedId, b.root);
  const peerId = JSON.stringify([project.sharedId, b.shared.state.device]);
  assert.deepEqual(b.state.sync.state.pending.find(op => op.kind === 'projectPath' && op.id === peerId).value, { roots: [b.root] });
  assert.equal(mapProjectPath(path.join(a.root, 'src', 'a.ts'), b.state.fileMapping('path-chat')), path.join(b.root, 'src', 'a.ts'));
  await b.state.tick(); await a.state.tick();
  for (const client of [a, b]) {
    assert.deepEqual(client.state.catalog('projectPath', sourceId), { roots: [a.root] });
    assert.deepEqual(client.state.catalog('projectPath', peerId), { roots: [b.root] });
    assert.equal(client.state.sync.entries('projectPath', machine).length, 2);
    assert.equal(client.state.fileMapping('path-chat').root, client.root);
  }
  assert.equal(mapProjectPath(path.join(b.root, 'src', 'a.ts'), a.state.fileMapping('path-chat')), path.join(a.root, 'src', 'a.ts'));
  assert.equal(mapProjectPath(path.join(a.root + '-sibling', 'a.ts'), b.state.fileMapping('path-chat')), path.join(a.root + '-sibling', 'a.ts'));
});

test('reobserving an unchanged pending project path preserves its operation and outbox', t => {
  const { a } = fixture(t);
  const project = a.state.captureProject({ id: 'native-project', provider: 'codex', name: 'Project', roots: [{ path: a.root }] });
  const sync = a.state.sync, key = stateKey('projectPath', machine, JSON.stringify([project.sharedId, a.shared.state.device]));
  const original = sync.state.pending.find(op => op.key === key), sequence = sync.state.sequence;
  for (let index = 0; index < 5; index++) a.state.captureProjectPath(project.sharedId, a.root);
  assert.equal(sync.state.pending.find(op => op.key === key), original);
  assert.equal(sync.state.sequence, sequence);
  original.sent = true;
  a.state.captureProjectPath(project.sharedId, a.root);
  assert.equal(sync.state.pending.filter(op => op.key === key).length, 1);
  assert.equal(sync.state.sequence, sequence);
  const moved = path.join(a.root, 'moved');
  a.state.captureProjectPath(project.sharedId, moved);
  const updated = sync.state.pending.findLast(op => op.key === key);
  assert.deepEqual(updated.value, { roots: [moved, a.root] });
  assert.equal(updated.parent, original.opId);
});

test('moving and explicitly remapping project folders retains each device’s current and historical roots', async t => {
  const { a, b } = fixture(t);
  const native = { id: 'moving-native-project', provider: 'codex', name: 'Moving project', roots: [{ path: a.root }] };
  const project = a.state.captureProject(native);
  a.state.captureThread({ id: 'moving-chat', projectId: native.id, name: 'Moving chat', cwd: a.root });
  await a.state.tick(); await b.state.tick(); await b.state.bind(project.sharedId, b.root);
  await b.state.tick(); await a.state.tick();
  const movedA = path.join(path.dirname(a.root), 'moved source'), movedB = path.join(path.dirname(b.root), 'moved destination');
  fs.mkdirSync(movedA); fs.mkdirSync(movedB);
  a.state.captureProject({ ...native, roots: [{ path: movedA }] });
  await a.state.tick(); await b.state.tick();
  assert.deepEqual(b.state.catalog('projectPath', JSON.stringify([project.sharedId, a.shared.state.device])), { roots: [movedA, a.root] });
  assert.equal(b.state.binding(project.sharedId).root, b.root);
  for (const root of [a.root, movedA]) assert.equal(mapProjectPath(path.join(root, 'src', 'a.ts'), b.state.fileMapping('moving-chat')), path.join(b.root, 'src', 'a.ts'));
  await b.state.bind(project.sharedId, movedB); await b.state.tick(); await a.state.tick();
  assert.deepEqual(a.state.catalog('projectPath', JSON.stringify([project.sharedId, b.shared.state.device])), { roots: [movedB, b.root] });
  assert.equal(a.state.binding(project.sharedId).root, movedA); assert.equal(b.state.binding(project.sharedId).root, movedB);
  for (const root of [a.root, movedA, b.root]) assert.equal(mapProjectPath(path.join(root, 'src', 'a.ts'), b.state.fileMapping('moving-chat')), path.join(movedB, 'src', 'a.ts'));
  for (const root of [b.root, movedB]) assert.equal(mapProjectPath(path.join(root, 'src', 'a.ts'), a.state.fileMapping('moving-chat')), path.join(movedA, 'src', 'a.ts'));
});

test('the first tick migrates persisted local project bindings into device path rows without native project discovery', async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'legacy-native-project', provider: 'codex', name: 'Legacy project', roots: [{ path: a.root }] });
  a.state.sync.state.pending = a.state.sync.state.pending.filter(op => op.kind !== 'projectPath');
  a.state.sync.save(); a.restart();
  assert.equal(a.state.sync.state, undefined);
  assert.equal(a.state.binding(project.sharedId).root, a.root);
  assert.equal(a.state.sync.state.pending.some(op => op.kind === 'projectPath'), false);
  await a.state.tick(); await b.state.tick();
  assert.deepEqual(b.state.catalog('projectPath', JSON.stringify([project.sharedId, a.shared.state.device])), { roots: [a.root] });
  assert.deepEqual(a.calls, []); assert.deepEqual(b.calls, []);
  assert.equal(b.state.binding(project.sharedId), undefined);
});

test('peer-owned project path hints cannot change a chosen local binding or execute the advertised folder', async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'hint-native-project', provider: 'codex', name: 'Hint project', roots: [{ path: a.root }] });
  a.state.captureThread({ id: 'hint-chat', projectId: project.id, name: 'Hint chat' });
  await a.state.tick(); await b.state.tick(); await b.state.bind(project.sharedId, b.root); await b.state.tick();
  const saved = structuredClone(b.state.binding(project.sharedId)), calls = b.calls.length, advertised = '/foreign/computer/advertised-root';
  a.state.sync.capture('projectPath', machine, JSON.stringify([project.sharedId, a.shared.state.device]), { roots: [advertised, a.root] });
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual(b.state.binding(project.sharedId), saved);
  assert.equal(b.calls.length, calls);
  const mapping = b.state.fileMapping('hint-chat');
  assert.equal(mapping.root, b.root); assert.ok(mapping.roots.includes(advertised));
  assert.equal(mapProjectPath(advertised + '/src/a.ts', mapping), path.join(b.root, 'src', 'a.ts'));
});

test('project path histories and file mappings stay isolated between sync destinations', async t => {
  const { a, b } = fixture(t);
  const native = { id: 'namespace-path-project', provider: 'codex', name: 'Namespace paths', roots: [{ path: a.root }] };
  const project = a.state.captureProject(native);
  a.state.captureThread({ id: 'namespace-path-chat', projectId: native.id, name: 'Namespace path chat' });
  await a.state.tick(); await b.state.tick(); await b.state.bind(project.sharedId, b.root); await b.state.tick(); await a.state.tick();
  const originalKey = a.shared.key, otherRoot = path.join(path.dirname(a.root), 'other namespace');
  a.shared.key = 'fixture-server:/path-isolation';
  assert.equal(a.state.fileMapping('namespace-path-chat'), null); assert.equal(a.state.binding(project.sharedId), undefined);
  const other = a.state.captureProject({ ...native, roots: [{ path: otherRoot }] });
  a.state.captureThread({ id: 'namespace-path-chat', projectId: native.id, name: 'Other namespace chat' });
  await a.state.tick(); await b.state.tick();
  assert.notEqual(other.sharedId, project.sharedId);
  assert.deepEqual(a.state.fileMapping('namespace-path-chat'), { root: otherRoot, roots: [otherRoot] });
  assert.equal(b.state.fileMapping('namespace-path-chat').roots.includes(otherRoot), false);
  a.shared.key = originalKey; await a.state.tick();
  const restored = a.state.fileMapping('namespace-path-chat');
  assert.equal(restored.root, a.root); assert.ok(restored.roots.includes(b.root)); assert.equal(restored.roots.includes(otherRoot), false);
});

test('project path histories and file mappings stay isolated between local and SSH machine identities', async t => {
  const { a, b } = fixture(t), localOptions = a.options;
  const native = { id: 'machine-path-project', provider: 'codex', name: 'Machine paths', roots: [{ path: a.root }] };
  const local = a.state.captureProject(native);
  a.state.captureThread({ id: 'machine-path-chat', projectId: native.id, name: 'Local path chat' });
  await a.state.tick(); await b.state.tick(); await b.state.bind(local.sharedId, b.root); await b.state.tick(); await a.state.tick();
  const remoteMachine = 'access:other-host:22', remoteRoot = '/srv/ssh-only-project';
  a.switchMachine(remoteMachine, { mode: 'ssh', host: 'other-host', port: 22 });
  const remote = a.state.captureProject({ ...native, roots: [{ path: remoteRoot }] });
  a.state.captureThread({ id: 'machine-path-chat', projectId: native.id, name: 'SSH path chat' });
  await a.state.tick(); await b.state.tick();
  assert.deepEqual(a.state.fileMapping('machine-path-chat'), { root: remoteRoot, roots: [remoteRoot] });
  assert.equal(b.state.fileMapping('machine-path-chat').roots.includes(remoteRoot), false);
  assert.deepEqual(b.state.catalog('projectPath', JSON.stringify([remote.sharedId, a.shared.state.device]), remoteMachine), { roots: [remoteRoot] });
  a.switchMachine(machine, localOptions); await a.state.tick();
  const mapping = a.state.fileMapping('machine-path-chat');
  assert.equal(mapping.root, a.root); assert.ok(mapping.roots.includes(b.root)); assert.equal(mapping.roots.includes(remoteRoot), false);
});

async function pendingShortcutReduction(t, size, { firstSyncPending = false, initialWorkflows = [{ maxIterations: 50 }] } = {}) {
  const { saveShortcuts } = require('../shortcut-mcp.cjs');
  const { a, b } = fixture(t);
  const shortcuts = Array.from({ length: 5 }, (_, i) => ({ id: String(i), label: 'Review', prompt: 'Check', mode: 'fill',
    workflow: { condition: 'Clean', steps: Array(10).fill('a'.repeat(20000)), maxIterations: 10 } }));
  const initial = structuredClone(shortcuts);
  initialWorkflows.forEach((workflow, i) => Object.assign(initial[i].workflow, workflow));
  saveShortcuts(a.state, { shortcuts: initial }, null);
  if (firstSyncPending) a.state.sync.state.pending[0].sent = true;
  else { await a.state.sync.tick(); await b.state.sync.tick(); }
  for (const item of shortcuts.slice(1)) {
    item.prompt += 'x'.repeat(Math.min(20000 - item.prompt.length, size - Buffer.byteLength(JSON.stringify(shortcuts))));
  }
  const queue = (values, previous) => {
    saveShortcuts(a.state, { shortcuts: values }, previous);
    const pending = a.state.sync.state.pending.at(-1);
    assert.equal(pending.explicitWorkflowLimits, true);
    delete pending.explicitWorkflowLimits;
    return pending;
  };
  const interruptedSave = () => {
    const rename = fs.renameSync;
    const failure = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === a.preferences.file) throw new Error('Rename interrupted');
      return rename(from, to);
    });
    try { return queue(shortcuts, initial); } finally { failure.mock.restore(); }
  };
  return { a, b, initial, shortcuts, queue, interruptedSave };
}

test('upgrading an unflagged full shortcut list preserves the last explicit reduction to ten', async t => {
  for (const size of [1048480, 1048576]) {
    const { a, b, initial, shortcuts, queue } = await pendingShortcutReduction(t, size);
    const pending = queue(shortcuts, initial);
    if (size === 1048576) pending.error = 'Keep saved shortcuts within 1 MiB for sync.';
    a.state.sync.savePending();
    a.restart();
    await a.state.sync.tick(); await b.state.sync.tick();
    assert.deepEqual(a.state.sync.queueErrors(), []);
    assert.equal(a.state.sync.state.pending.length, 0);
    assert.equal(a.preferences.read().shortcuts[0].workflow.maxIterations, 10);
    assert.equal(b.preferences.read().shortcuts[0].workflow.maxIterations, 10);
  }
});

for (const peerEdit of [false, true]) {
  test('a lost legacy shortcut receipt ' + (peerEdit ? 'protects a newer peer edit' : 'retries the reduction to ten'), async t => {
    const { a, b, initial, shortcuts, queue } = await pendingShortcutReduction(t, 1048480);
    const pending = queue(shortcuts, initial);
    pending.sent = true;
    a.state.sync.savePending();
    const [receipt] = await a.shared.bridge.call('state-push', { operations: [pending] });
    assert.equal(receipt.current.value[0].workflow.maxIterationsV2, 50);
    if (peerEdit) {
      await b.state.sync.tick();
      const newer = b.preferences.read().shortcuts;
      newer[0].workflow.maxIterations = 33;
      b.state.sync.capture('shortcuts', machine, 'shortcuts', newer);
      await b.state.sync.tick();
    }
    a.restart();
    await a.state.sync.tick(); await a.state.sync.tick(); await b.state.sync.tick();
    assert.equal(a.state.sync.conflicts().length, peerEdit ? 1 : 0);
    assert.equal(a.state.sync.state.pending.length, peerEdit ? 1 : 0);
    assert.equal(a.preferences.read().shortcuts[0].workflow.maxIterations, 10);
    assert.equal(b.preferences.read().shortcuts[0].workflow.maxIterations, peerEdit ? 33 : 10);
  });
}

test('a recovered 1 MiB edit from nine to ten does not inherit extra limit markers', async t => {
  const { a, b, shortcuts, interruptedSave } = await pendingShortcutReduction(t, 1048576, { initialWorkflows: [{ maxIterations: 9 }] });
  interruptedSave().error = 'Keep saved shortcuts within 1 MiB for sync.';
  a.state.sync.savePending();
  a.restart();
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual(a.state.sync.queueErrors(), []);
  assert.equal(a.state.sync.state.pending.length, 0);
  assert.deepEqual(b.preferences.read().shortcuts, shortcuts);
});

test('recovering a legacy edit keeps workflow settings omitted by the old desktop', async t => {
  const initialWorkflow = { maxIterations: 9, evaluationPrompt: 'Check for warnings', usePreviousReply: false };
  const { a, b, interruptedSave } = await pendingShortcutReduction(t, 1048480, { initialWorkflows: [initialWorkflow] });
  interruptedSave();
  a.state.sync.savePending();
  a.restart();
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(a.state.sync.state.pending.length, 0);
  for (const client of [a, b]) {
    const { workflow } = client.preferences.read().shortcuts[0];
    assert.equal(workflow.evaluationPrompt, initialWorkflow.evaluationPrompt);
    assert.equal(workflow.usePreviousReply, false);
    assert.equal(workflow.maxIterations, 10);
  }
});

test('an oversized legacy merge keeps both versions for conflict resolution', async t => {
  const initialWorkflows = [{ maxIterations: 9, evaluationPrompt: 'Keep this prompt' }];
  const { a, b, interruptedSave } = await pendingShortcutReduction(t, 1048576, { initialWorkflows });
  interruptedSave();
  a.state.sync.savePending();
  for (let i = 0; i < 2; i++) {
    a.restart();
    await a.state.sync.tick(); await b.state.sync.tick();
    const [conflict] = a.state.sync.conflicts();
    assert.equal(conflict.local[0].workflow.maxIterations, 10);
    assert.equal(conflict.remote.value[0].workflow.evaluationPrompt, 'Keep this prompt');
    assert.equal(b.preferences.read().shortcuts[0].workflow.evaluationPrompt, 'Keep this prompt');
  }
});

test('a full legacy edit keeps an unchanged hidden limit through an offline restart and retry', async t => {
  const initialWorkflows = [{ maxIterations: 50 }, { maxIterations: 9 }];
  const { a, b, initial, interruptedSave } = await pendingShortcutReduction(t, 1048576, { initialWorkflows });
  interruptedSave();
  initial[0].workflow.maxIterations = 10;
  fs.writeFileSync(a.preferences.file, JSON.stringify({ ...a.preferences.read(), shortcuts: initial }));
  a.state.sync.savePending();
  a.restart();
  const offline = t.mock.method(a.shared, 'online', async () => { throw new Error('Offline'); });
  await assert.rejects(a.state.sync.tick(), /Offline/);
  offline.mock.restore();
  a.restart();
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual(a.state.sync.queueErrors(), []);
  assert.equal(a.state.sync.state.pending.length, 0);
  for (const client of [a, b]) {
    const saved = client.preferences.read().shortcuts;
    assert.equal(saved[0].workflow.maxIterations, 50);
    assert.equal(saved[1].workflow.maxIterations, 10);
    assert.equal(Buffer.byteLength(JSON.stringify(saved)), 1048576);
  }
});

for (const { scenario, lostReceipt = true, limit, index = 0, peerEdit } of [
  { scenario: 'a failed push and a prompt edit', lostReceipt: false },
  { scenario: 'a lost receipt and a prompt edit' },
  { scenario: 'a lost receipt and another workflow edit', limit: 9, index: 1 },
  { scenario: 'a lost receipt and a second reduction', limit: 9 },
  { scenario: 'a lost receipt and an increase', limit: 25 },
  { scenario: 'a lost receipt and a newer peer edit', limit: 25, peerEdit: true },
]) {
  test('a full shortcut list recovers after ' + scenario, async t => {
    const { a, b, initial, shortcuts, queue } = await pendingShortcutReduction(t, 1048576);
    let previous = initial;
    if (lostReceipt) {
      previous = structuredClone(shortcuts);
      previous[0].workflow.maxIterations = 50;
      const { saveShortcuts } = require('../shortcut-mcp.cjs');
      saveShortcuts(a.state, { shortcuts: previous }, initial);
      await a.state.sync.tick(); await b.state.sync.tick();
    }
    const parent = queue(shortcuts, previous);
    parent.sent = true;
    const edited = structuredClone(shortcuts);
    if (limit) edited[index].workflow.maxIterations = limit;
    else edited[1].prompt = edited[1].prompt.slice(1);
    assert.equal(queue(edited, shortcuts).parent, parent.opId);
    if (lostReceipt) {
      const [receipt] = await a.shared.bridge.call('state-push', { operations: [parent] });
      assert.equal(receipt.current.value[0].workflow.maxIterations, 10);
      if (peerEdit) {
        await b.state.sync.tick();
        const newer = b.preferences.read().shortcuts;
        newer[0].workflow.maxIterations = 33;
        b.state.sync.capture('shortcuts', machine, 'shortcuts', newer);
        await b.state.sync.tick();
      }
    } else parent.error = 'Keep saved shortcuts within 1 MiB for sync.';
    a.state.sync.savePending();
    a.restart();
    await a.state.sync.tick(); await b.state.sync.tick();
    if (peerEdit) {
      assert.equal(a.state.sync.conflicts().length, 1);
      assert.equal(a.preferences.read().shortcuts[0].workflow.maxIterations, limit);
      assert.equal(b.preferences.read().shortcuts[0].workflow.maxIterations, 33);
      return;
    }
    assert.equal(a.state.sync.conflicts().length, 0);
    assert.equal(b.preferences.read().shortcuts[0].workflow.maxIterations, 10);
    await a.state.sync.tick(); await b.state.sync.tick();
    assert.equal(a.state.sync.state.pending.length, 0);
    assert.deepEqual(b.preferences.read().shortcuts, edited);
  });
}

test('a temporary preference read failure retries shortcut recovery on the next load', async t => {
  const { a, b, initial, shortcuts, queue } = await pendingShortcutReduction(t, 1048480);
  queue(shortcuts, initial);
  a.state.sync.savePending();
  a.restart();
  const failure = t.mock.method(a.preferences, 'readDisk', () => { throw new Error('Read failed'); });
  assert.throws(() => a.state.sync.load(), /Read failed/);
  failure.mock.restore();
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(a.state.sync.state.pending.length, 0);
  assert.equal(b.preferences.read().shortcuts[0].workflow.maxIterations, 10);
});

for (const [choice, scenario] of [['local', 'first sync pending'], ['remote', 'missing key'], ['local', 'existing server copy']]) {
  test('an interrupted shortcut preference save keeps both versions until choosing ' + choice + ' with ' + scenario, async t => {
    const { a, b, initial, shortcuts, interruptedSave } = await pendingShortcutReduction(t, 1048480, { firstSyncPending: scenario === 'first sync pending' });
    const pending = interruptedSave();
    if (scenario === 'missing key') delete pending.key;
    a.state.sync.savePending();
    a.restart();
    await a.state.sync.tick();
    assert.equal(a.state.sync.conflicts().length, 1);
    a.restart();
    await a.state.sync.tick(); await b.state.sync.tick();
    const [conflict] = a.state.sync.conflicts();
    assert.equal(conflict.local[0].workflow.maxIterations, 10);
    assert.equal(conflict.remote.value[0].workflow.maxIterations, 50);
    assert.equal(b.preferences.read().shortcuts[0].workflow.maxIterations, 50);
    await a.state.sync.resolve(conflict.key, choice, conflict.version);
    await a.state.sync.tick(); await b.state.sync.tick();
    assert.deepEqual(a.state.sync.conflicts(), []);
    assert.deepEqual(a.preferences.read().shortcuts, choice === 'local' ? shortcuts : initial);
    assert.deepEqual(b.preferences.read().shortcuts, a.preferences.read().shortcuts);
  });
}

test('a legacy desktop reorder without an explicit ten keeps the higher synced limit', async t => {
  const { a, b } = fixture(t);
  const flow = { id: 'review', label: 'Review', prompt: 'Check', mode: 'fill',
    workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 50 } };
  const simple = { id: 'reply', label: 'Reply', prompt: 'Answer' };
  a.state.sync.capture('shortcuts', machine, 'shortcuts', [flow, simple]);
  await a.state.sync.tick(); await b.state.sync.tick();
  const shortcuts = [simple, { ...flow, workflow: { ...flow.workflow, maxIterations: 10 } }];
  fs.writeFileSync(b.preferences.file, JSON.stringify({ ...b.preferences.read(), shortcuts }));
  b.state.sync.capture('shortcuts', machine, 'shortcuts', shortcuts, false, undefined, false, { localShortcutMove: true });
  b.state.sync.state.pending[0].value = shortcuts;
  b.state.sync.savePending();
  b.restart();
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.deepEqual(a.preferences.read().shortcuts, [simple, flow]);
});

test('legacy edits keep the visible limit with or without a restart, while reorders keep the hidden limit', async t => {
  for (const restart of [false, true]) {
    const { a, b } = fixture(t);
    const original = ['steps', 'prompt', 'unchanged'].map(id => ({ id, label: 'Review', prompt: 'Check', mode: 'fill',
      workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 50, evaluationPrompt: 'Check for warnings' } }));
    a.state.sync.capture('shortcuts', machine, 'shortcuts', original);
    await a.state.sync.tick(); await b.state.sync.tick();
    const shortcuts = original.map(item => ({ ...item, workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 10 } })).reverse();
    shortcuts[1].prompt = 'Review again';
    shortcuts[2].workflow.steps = ['Different task'];
    fs.writeFileSync(b.preferences.file, JSON.stringify({ ...b.preferences.read(), shortcuts }));
    b.state.sync.capture('shortcuts', machine, 'shortcuts', shortcuts, false, undefined, false, { localShortcutMove: true });
    b.state.sync.state.pending[0].value = shortcuts;
    b.state.sync.savePending();
    if (restart) b.restart();
    await b.state.sync.tick(); await a.state.sync.tick();
    assert.equal(b.state.sync.state.pending.length, 0);
    for (const client of [a, b]) {
      const saved = client.preferences.read().shortcuts;
      assert.deepEqual(saved.map(item => item.workflow.maxIterations), [50, 10, 10]);
      assert.ok(saved.every(item => item.workflow.evaluationPrompt === 'Check for warnings'));
      assert.equal(saved[1].prompt, 'Review again');
      assert.deepEqual(saved[2].workflow.steps, ['Different task']);
    }
  }
});

test('legacy shortcut reorders recover before a later reorder or edit on restart', async t => {
  for (const { maxIterations, edit, pushed } of [
    { maxIterations: 10 }, { maxIterations: 50 },
    { maxIterations: 50, edit: true }, { maxIterations: 50, edit: true, pushed: true },
  ]) {
    const { a, b } = fixture(t);
    const flow = { id: 'review', label: 'Review', prompt: 'Check', mode: 'fill',
      workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 10 } };
    const first = { id: 'first', label: 'First', prompt: 'One' }, last = { id: 'last', label: 'Last', prompt: 'Two' };
    const original = { ...flow, workflow: { ...flow.workflow, maxIterations } };
    a.state.sync.capture('shortcuts', machine, 'shortcuts', [original, first, last]);
    await a.state.sync.tick(); await b.state.sync.tick();
    const edited = { ...flow, workflow: { ...flow.workflow, steps: ['New task'] } };
    const final = edit ? [first, edited, last] : [first, last, flow];
    for (const shortcuts of [[first, flow, last], final]) {
      b.state.sync.capture('shortcuts', machine, 'shortcuts', shortcuts, false, undefined, false, { localShortcutMove: true });
      const op = b.state.sync.state.pending.at(-1);
      op.value = shortcuts;
      if (shortcuts !== final) {
        op.sent = true;
        if (pushed) await b.shared.bridge.call('state-push', { operations: [op] });
      }
    }
    fs.writeFileSync(b.preferences.file, JSON.stringify({ ...b.preferences.read(), shortcuts: final }));
    b.state.sync.savePending();
    b.restart();
    await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
    assert.equal(b.state.sync.conflicts().length, 0);
    assert.equal(b.state.sync.state.pending.length, 0);
    for (const client of [a, b]) assert.deepEqual(client.preferences.read().shortcuts, edit ? final : [first, last, original]);
  }
});

test('upgrading restores only an exact legacy shortcut copy and respects pending conversions', async t => {
  const { a, b } = fixture(t);
  const simple = { id: 'review', label: 'Review', prompt: 'Check', mode: 'fill' };
  const partial = { ...simple, workflow: { condition: 'Clean', steps: ['Fix'], maxIterations: 5 } };
  const beforeRules = { ...simple, workflow: { ...partial.workflow, usePreviousReply: true, previousReplyPrompt: 'Start on errors.', evaluationPrompt: 'Require clean tests.' } };
  const flow = { ...simple, workflow: { ...beforeRules.workflow, responseRules: require('../workflow-rules.js').defaultResponseRules } };
  a.preferences.update({ shortcuts: [flow] });
  await a.state.tick(); await b.state.tick();
  b.preferences.update({ shortcuts: [{ ...simple, prompt: 'Local edit' }] });
  b.restart();
  assert.equal(b.state.visiblePreferences().shortcuts[0].prompt, 'Local edit');
  b.preferences.update({ shortcuts: [simple] });
  b.restart();
  assert.deepEqual(b.state.visiblePreferences().shortcuts, [flow]);
  assert.deepEqual(b.preferences.read().shortcuts, [flow]);
  b.preferences.update({ shortcuts: [beforeRules] });
  b.restart();
  assert.deepEqual(b.state.visiblePreferences().shortcuts, [flow]);
  b.preferences.update({ shortcuts: [partial] });
  b.restart();
  assert.deepEqual(b.state.visiblePreferences().shortcuts, [flow]);
  b.preferences.update({ shortcuts: [{ ...partial, workflow: { ...partial.workflow, maxIterations: 3 } }] });
  b.restart();
  assert.equal(b.state.visiblePreferences().shortcuts[0].workflow.maxIterations, 3);
  b.preferences.update({ shortcuts: [simple] });
  b.state.sync.capture('shortcuts', 'access:local', 'shortcuts', [simple]);
  b.restart();
  assert.deepEqual(b.state.visiblePreferences().shortcuts, [simple]);
});

test('real local pin, message-pin, unread, completion and shortcut stores receive synced metadata', async t => {
  const { a, b } = fixture(t);
  a.pins.set(a.options, 'shared-chat', true);
  a.preferences.update({ conversationState: { machine, unread: ['shared-chat'], completions: { 'shared-chat': 'completed' } } });
  const pin = { machine, threadId: 'shared-chat', itemId: 'reply-a', turnId: 'turn-a', preview: 'Pinned response', pinned: true };
  a.preferences.update({ messagePin: pin });
  const shortcuts = [{ id: 'review', label: 'Review', prompt: '$cr ur changes', mode: 'fill' }];
  a.preferences.update({ shortcuts });
  await a.state.tick(); await b.state.tick();
  assert.deepEqual(b.pins.get(b.options), ['shared-chat']);
  const prefs = b.preferences.read();
  assert.deepEqual(prefs.conversationStates[machine], { unread: ['shared-chat'], completions: { 'shared-chat': 'completed' } });
  assert.deepEqual(prefs.messagePins[machine]['shared-chat'], a.preferences.read().messagePins[machine]['shared-chat']);
  assert.deepEqual(prefs.shortcuts, shortcuts);
  b.state.sync.capture('pin', machine, 'shared-chat', false);
  b.state.sync.capture('messagePin', machine, JSON.stringify(['shared-chat', pin.itemId]), null);
  b.state.sync.capture('unread', machine, 'shared-chat', false);
  b.state.sync.capture('completion', machine, 'shared-chat', null);
  await b.state.tick(); await a.state.tick();
  assert.deepEqual(a.pins.get(a.options), []);
  const cleared = a.preferences.read();
  assert.deepEqual(cleared.conversationStates[machine], { unread: [], completions: {} });
  assert.equal(cleared.messagePins[machine]?.['shared-chat'], undefined);
  assert.deepEqual(a.calls, []); assert.deepEqual(b.calls, []);
});

test('a re-pin moves to the front on an offline peer and keeps its position after restart', async t => {
  const { a, b } = fixture(t), threadId = 'shared-chat';
  const save = (itemId, pinned = true) => {
    const saved = a.preferences.update({ messagePin: { machine, threadId, itemId, turnId: 'turn-' + itemId, preview: itemId, pinned } });
    const pin = pinned ? saved.messagePins[machine][threadId].find(value => value.itemId === itemId) : null;
    a.state.sync.capture('messagePin', machine, JSON.stringify([threadId, itemId]), pin);
    return pin;
  };
  const order = ({ preferences }) => preferences.read().messagePins[machine][threadId].toReversed().map(pin => pin.itemId);
  await a.state.tick();
  const first = save('first'); save('second');
  await a.state.tick(); await b.state.tick();
  assert.deepEqual(order(b), ['second', 'first']);
  save('first', false);
  await a.state.tick();
  const rePinned = save('first');
  assert.ok(rePinned.pinId && rePinned.pinId !== first.pinId);
  await a.state.tick(); await b.state.tick();
  for (const client of [a, b]) {
    assert.deepEqual(order(client), ['first', 'second']);
    client.restart();
    await client.state.tick();
    assert.deepEqual(order(client), ['first', 'second']);
  }
  // Both actions can also be combined in the outbox before either reaches the server.
  save('second', false); save('second');
  await a.state.tick(); await b.state.tick();
  assert.deepEqual(order(a), ['second', 'first']);
  assert.deepEqual(order(b), ['second', 'first']);
});

test('a malformed legacy bookmark rank does not stall the next sync entry', async t => {
  const { b } = fixture(t), threadId = 'shared-chat';
  const id = JSON.stringify([threadId, 'item']);
  const entries = [
    { kind: 'messagePin', machine, id, key: stateKey('messagePin', machine, id), revision: 1, value: { itemId: 'item', turnId: 'turn', preview: 'Bookmark', pinOrder: 'invalid' } },
    { kind: 'note', machine, id: threadId, key: stateKey('note', machine, threadId), revision: 2, value: 'Keep syncing' }
  ];
  const call = b.shared.bridge.call;
  b.shared.bridge.call = (method, args) => method === 'state-pull' && args.cursor === 0 ? { entries, cursor: 2, more: false } : call(method, args);
  await b.state.sync.tick();
  const prefs = b.preferences.read();
  assert.deepEqual(prefs.messagePins[machine][threadId], [{ itemId: 'item', turnId: 'turn', preview: 'Bookmark' }]);
  assert.equal(prefs.conversationNotes[machine][threadId], 'Keep syncing');
  assert.equal(b.state.sync.state.cursor, 2);
});

test('shared drafts and image attachments use the receiving computer\'s mapped root and clear safely', async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'native-project-0', provider: 'codex', name: 'Shared project', roots: [{ path: a.root }] });
  const targetA = { machine, kind: 'composer', cwd: a.root, projectId: project.id, threadId: null };
  const bytes = Buffer.from('Draft attachment content 世界🙂');
  a.drafts.save(targetA, { text: 'Continue this work', images: [{ name: 'preview.png', url: 'data:image/png;base64,' + bytes.toString('base64') }], hours: 24, repeatHours: 6, model: 'saved-model', effort: '', explicitDefault: true, mode: 'plan', access: 'read-only' });
  await a.state.tick(); await b.state.tick();
  assert.deepEqual(b.drafts.list(), []);
  assert.deepEqual(b.calls, []);
  const mapped = await b.state.bind(project.sharedId, b.root);
  const targetB = { ...targetA, cwd: b.root, projectId: mapped.id };
  const received = b.drafts.read(targetB);
  assert.equal(received.text, 'Continue this work'); assert.equal(received.target.cwd, b.root); assert.equal(received.target.projectId, mapped.id);
  assert.equal(received.hours, 24); assert.equal(received.repeatHours, 6); assert.equal(received.model, 'saved-model'); assert.equal(received.effort, ''); assert.equal(received.explicitDefault, true); assert.equal(received.mode, 'plan'); assert.equal(received.access, 'read-only');
  assert.deepEqual(Buffer.from(received.images[0].url.split(',')[1], 'base64'), bytes);
  assert.equal(b.drafts.list().some(entry => entry.target.cwd === a.root), false);
  a.drafts.save(targetA, { effort: 'high', explicitDefault: false, inheritEffort: true, repeatHours: 0 });
  a.state.captureDraft(targetA);
  await a.state.tick(); await b.state.tick();
  assert.equal(b.drafts.read(targetB).repeatHours, 0);
  assert.equal(b.drafts.read(targetB).inheritEffort, true);
  assert.equal(b.drafts.read(targetB).explicitDefault, false);
  a.drafts.clear(targetA); a.state.captureDraft(targetA);
  await a.state.tick(); await b.state.tick();
  assert.equal(b.drafts.read(targetB), null);
  assert.ok(b.calls.every(call => ['fs/readDirectory', 'project/create'].includes(call.method)));
  assert.deepEqual(a.calls, []);
});

function draftIpc(client) {
  const ipc = new EventEmitter(), errors = [];
  ipc.handle = ipc.on;
  const retry = registerDraftIpc(ipc, client.state.drafts, () => {}, error => errors.push(error.message),
    (target, stale) => client.state.captureDraft(target, false, stale), () => client.shared.key, undefined,
    target => client.state.promptReserved(target));
  return { ipc, retry, errors };
}

test('a draft survives restart when no more files can be written after the local save', async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', threadId: 'restart', cwd: a.root };
  a.drafts.save(target, { text: 'Original' });
  await a.state.tick(); await b.state.tick();
  const { ipc, errors } = draftIpc(a), event = {};
  const failure = t.mock.method(a.state.sync, 'savePending', () => {
    t.mock.method(a.drafts, 'write', () => { throw new Error('No space left'); });
    throw new Error('Outbox unavailable');
  });
  ipc.emit('save-draft', event, target, { text: 'Latest' });
  assert.equal(event.returnValue.value, true);
  assert.deepEqual(errors, ['Outbox unavailable']);
  failure.mock.restore();
  const peer = { ...target, cwd: b.root };
  b.drafts.save(peer, { text: 'Peer' }); b.state.captureDraft(peer); await b.state.tick();
  a.restart();
  a.state.drafts = new DraftStore(a.drafts.directory);
  const { retry } = draftIpc(a);
  await a.state.tick();
  assert.equal(a.state.drafts.read(target).text, 'Latest');
  retry(); await a.state.tick();
  const [conflict] = a.state.sync.conflicts();
  assert.equal(conflict.local.text, 'Latest');
  assert.equal(conflict.remote.value.text, 'Peer');
});

for (const edited of [false, true]) test(`an unreadable draft capture survives startup and retries after a peer ${edited ? 'edit' : 'read'}`, async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', threadId: 'unreadable', cwd: a.root };
  a.drafts.save(target, { text: 'Original' });
  await a.state.tick(); await b.state.tick();
  const { ipc, errors } = draftIpc(a);
  const failure = t.mock.method(a.state.sync, 'savePending', () => { throw new Error('Outbox unavailable'); });
  ipc.emit('save-draft', {}, target, { text: 'Latest' });
  assert.deepEqual(errors, ['Outbox unavailable']);
  failure.mock.restore();
  a.restart();
  const read = fs.readFileSync;
  const io = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && path.dirname(file) === a.drafts.captureDirectory) throw Object.assign(new Error('Temporary read failure'), { code: 'EIO' });
    return read(file, ...args);
  });
  t.mock.method(console, 'error', () => {});
  a.state.drafts = new DraftStore(a.drafts.directory);
  const drafts = a.state.drafts;
  const { retry } = draftIpc(a);
  await a.state.tick();
  assert.equal(drafts.read(target).text, 'Latest');
  const peer = { ...target, cwd: b.root };
  if (edited) { b.drafts.save(peer, { text: 'Peer' }); b.state.captureDraft(peer); }
  await b.state.tick();
  retry(); await a.state.tick();
  assert.equal(drafts.read(target).text, 'Latest');
  io.mock.restore();
  retry(); await a.state.tick();
  if (!edited) {
    await b.state.tick();
    assert.deepEqual(a.state.sync.conflicts(), []);
    assert.equal(b.drafts.read(peer).text, 'Latest');
    return;
  }
  const [conflict] = a.state.sync.conflicts();
  assert.equal(conflict.local.text, 'Latest');
  assert.equal(conflict.remote.value.text, 'Peer');
});

for (const scenario of ['cached history', 'a peer edit', 'a cached peer edit', 'consumption', 'consumption with a cached peer edit',
  'recreation after deletion', 'only a peer edit', 'only a cached peer edit', 'a damaged draft', 'missing metadata',
  'an old deletion before enabling sync', 'a projectless cached peer edit', 'a projectless peer edit',
  'a projectless peer edit after retry']) test(`a returning offline draft survives rollback and ${scenario} on restart`, async t => {
  const edited = scenario.includes('peer edit'), consumed = scenario.startsWith('consumption');
  const { MachineProfiles } = require('../machine-profiles.cjs');
  const { ScheduleStore } = require('../scheduler.cjs');
  const { a, b } = fixture(t);
  const profiles = new MachineProfiles(path.dirname(a.drafts.directory));
  const ssh = { mode: 'ssh', host: 'user@studio', port: '2222', cwd: '/project' };
  const [, { id }] = profiles.update({ action: 'add', options: ssh });
  const projectless = scenario.includes('projectless'), unsynced = scenario.includes('before enabling sync');
  const key = profiles.key(id), target = { machine: key, kind: 'composer', threadId: projectless ? null : 'moved', cwd: ssh.cwd };
  a.switchMachine(key, ssh); b.switchMachine(key, ssh);
  if (unsynced) {
    b.drafts.save(target, { text: 'Old' }); await b.state.tick();
    b.drafts.clear(target); b.state.captureDraft(target); await b.state.tick();
    a.shared.enabled = false;
  }
  a.drafts.save(target, { text: 'Original' });
  await a.state.tick(); await b.state.tick();

  const unchanged = scenario.startsWith('only '), earlyRetry = scenario.endsWith('after retry');
  const missing = scenario === 'missing metadata', damaged = missing || scenario === 'a damaged draft';
  const other = { ...target, threadId: 'other' };
  if (scenario === 'recreation after deletion') {
    a.drafts.clear(target); a.state.captureDraft(target);
    await a.state.tick(); await b.state.tick();
  }
  if (damaged) {
    a.drafts.save(other, { text: 'Keep' }); a.state.captureDraft(other);
    await a.state.tick(); await b.state.tick();
  }
  const secondary = profiles.directory(id);
  profiles.importEndpoint(id, ssh, new PreferencesStore(path.join(secondary, 'preferences.json')),
    new ScheduleStore(), new Map([['primary', { drafts: a.drafts, conversations: a.state }]]), await profiles.transferFiles(id, key));
  const offline = new DraftStore(path.join(secondary, 'drafts'));
  const local = consumed ? undefined : unchanged || unsynced || projectless ? 'Original' : 'Latest';
  const damagedFile = path.join(offline.folder(other), 'draft.json');
  if (damaged) {
    await profiles.transferFiles('primary', key); // Cache the valid identity before the damage.
    if (missing) fs.unlinkSync(damagedFile);
    else fs.writeFileSync(damagedFile, '{');
  }
  if (consumed) {
    const ipc = new EventEmitter(), event = {};
    ipc.handle = ipc.on;
    registerDraftIpc(ipc, offline, () => {}, assert.fail, assert.fail, () => null, () => false);
    ipc.emit('consume-draft', event, target, offline.read(target).revision);
    assert.equal(event.returnValue.value, true);
  } else if (local === 'Latest') offline.save(target, { text: local });
  if (edited) {
    b.drafts.save(target, { text: 'Peer' }); b.state.captureDraft(target); await b.state.tick();
    if (projectless) {
      // The peer must also confirm replacing an unmapped draft.
      await b.state.sync.resolve(b.state.sync.conflicts()[0].key, 'local');
      await b.state.tick();
    }
  }
  if (unsynced || scenario.includes('cached peer')) {
    a.shared.enabled = true;
    a.switchMachine('access:local', { mode: 'local', localCwd: a.root });
    await a.state.tick();
    a.switchMachine(key, ssh);
  }
  profiles.update({ action: 'remove', id });
  const moveBack = async () => profiles.importEndpoint('primary', ssh, a.preferences, new ScheduleStore(),
    new Map(), await profiles.transferFiles('primary', key), a.state);
  const rollback = await moveBack();
  rollback();
  assert.equal(a.drafts.pendingCaptures.size, 0);
  assert.equal(offline.read(target)?.text, local);
  await moveBack();
  assert.equal(a.drafts.read(target)?.text, local);
  a.restart();
  a.state.drafts = new DraftStore(a.drafts.directory);
  if (earlyRetry) draftIpc(a).retry();
  await a.state.tick();
  assert.equal(a.state.drafts.read(target)?.text, unchanged ? 'Peer' : local);
  draftIpc(a).retry();
  if (earlyRetry) {
    a.state.drafts.save(target, { text: 'Edited after return' });
    a.state.captureDraft(target);
  }
  await a.state.tick(); await b.state.tick();
  assert.equal(b.drafts.read(target)?.text, edited ? 'Peer' : unsynced ? undefined : local);
  if (damaged) {
    if (!missing) assert.equal(fs.readFileSync(damagedFile, 'utf8'), '{');
    assert.equal(b.drafts.read(other).text, 'Keep');
  }
  if (unsynced || edited && !unchanged) {
    const [conflict] = a.state.sync.conflicts();
    assert.equal(conflict.local?.text, earlyRetry ? 'Edited after return' : local);
    assert.equal(conflict.remote.value?.text, unsynced ? undefined : 'Peer');
    if (projectless) {
      await a.state.sync.resolve(conflict.key, 'remote');
      assert.equal(a.state.drafts.read(target).text, 'Peer');
      assert.equal(a.state.drafts.read(target).target.cwd, ssh.cwd);
    }
  } else assert.deepEqual(a.state.sync.conflicts(), []);
});

test('unmapped project edits protect the peer draft until an explicit choice', async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', threadId: 'unmapped', cwd: a.root };
  a.drafts.save(target, { text: 'Original' });
  await a.state.tick(); await b.state.tick();
  const project = b.state.captureProject({ id: 'peer-project', provider: 'codex', name: 'Other', roots: [{ path: b.root }] });
  const peer = { ...target, cwd: b.root, projectId: project.id };
  b.drafts.save(peer, { text: 'Peer' }); b.state.captureDraft(peer);
  await b.state.tick(); await a.state.tick();
  assert.equal(a.drafts.read(target).text, 'Original');
  a.drafts.save(target, { text: 'Local edit' }); a.state.captureDraft(target);
  await a.state.tick(); await b.state.tick();
  assert.equal(b.drafts.read(peer).text, 'Peer');
  const [conflict] = a.state.sync.conflicts();
  await a.state.sync.resolve(conflict.key, 'remote', conflict.version);
  assert.equal(a.drafts.read(target).text, 'Peer');
  assert.equal(a.drafts.read(target).target.cwd, a.root);
});

for (const action of ['clear', 'consume', 'edit during download']) test(`a projectless conflict keeps its local target after ${action}`, async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', cwd: a.root, itemId: 'prompt-1' };
  await a.state.tick(); await b.state.tick();
  a.drafts.save(target, { text: 'Local' }); a.state.captureDraft(target);
  b.drafts.save(target, { text: 'Peer' }); b.state.captureDraft(target);
  await b.state.tick(); await a.state.tick();
  if (action !== 'edit during download') {
    const event = {};
    draftIpc(a).ipc.emit(action === 'clear' ? 'clear-draft' : 'consume-draft', event, target,
      action === 'consume' ? a.drafts.read(target).revision : undefined);
    assert.equal(a.drafts.read(target), null);
    a.restart();
    await a.state.tick();
  }
  const sync = a.state.sync, [conflict] = sync.conflicts();
  assert.equal(conflict.remote.value.text, 'Peer');
  if (action !== 'edit during download') {
    assert.equal(a.state.status().conflicts[0].local, null);
    assert.equal(a.drafts.newChatDrafts({ ...target, itemId: null }).target.itemId, null);
  }
  assert.deepEqual(a.state.status().conflicts[0].workspace, { cwd: a.root, projectId: null, itemId: target.itemId });
  assert.ok(!JSON.stringify(a.bridgeCalls).includes(a.root));
  if (action === 'edit during download') {
    const pause = t.mock.method(sync, 'images', async () => {
      const disk = sync.readState(sync.file);
      assert.equal(disk.conflicts[conflict.key].remote.value.text, 'Peer');
      assert.equal(disk.pending.at(-1).value.text, 'Local');
      a.drafts.save(target, { text: 'Newer' }); a.state.captureDraft(target);
      return [];
    });
    await assert.rejects(sync.resolve(conflict.key, 'remote', conflict.version), /changed/);
    pause.mock.restore();
    assert.equal(sync.conflicts()[0].local.text, 'Newer');
    assert.equal(a.drafts.read(target).text, 'Newer');
  }
  const other = { ...target, threadId: 'unrelated' };
  a.drafts.save(other, { text: 'Unrelated' });
  fs.writeFileSync(path.join(a.drafts.folder(other), 'draft.json'), '{');
  await sync.resolve(conflict.key, 'remote', sync.conflicts()[0].version);
  assert.equal(a.drafts.read(target).text, 'Peer');
  assert.deepEqual(sync.conflicts(), []);
});

for (const choice of ['local', 'remote']) test('identical forced save after autosave keeps the ' + choice + ' draft choice usable after restart', async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', cwd: a.root };
  await a.state.tick(); await b.state.tick();
  const { ipc } = draftIpc(a), event = { sender: {} };
  const args = [event, target, { text: 'Original', inheritEffort: true, effort: 'high' }, { text: null }, 'a'.repeat(36)];
  ipc.emit('autosave-draft', ...args);
  const original = a.state.sync.state.pending.find(op => op.kind === 'draft');
  ipc.emit('save-draft', ...args);
  assert.equal(event.returnValue.value, true);
  assert.deepEqual(a.state.sync.state.pending.filter(op => op.kind === 'draft').map(op => op.opId), [original.opId]);
  draftIpc(b).ipc.emit('save-draft', {}, target, { text: 'Peer' });
  await b.state.tick();
  a.restart();
  await a.state.tick();
  const [conflict] = a.state.sync.conflicts();
  await a.state.sync.resolve(conflict.key, choice, conflict.version);
  assert.equal(a.drafts.read(target).text, choice === 'local' ? 'Original' : 'Peer');
  assert.deepEqual(a.state.sync.conflicts(), []);
});

test('a stale draft choice cannot overwrite a newer write in the same slot', async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', cwd: a.root };
  await a.state.tick(); await b.state.tick();
  draftIpc(a).ipc.emit('save-draft', {}, target, { text: 'Original' });
  draftIpc(b).ipc.emit('save-draft', {}, target, { text: 'Peer' });
  await b.state.tick(); await a.state.tick();
  const [conflict] = a.state.sync.conflicts();
  for (const text of ['Newer', 'Original']) {
    const saved = a.drafts.save(target, { text });
    for (const choice of ['local', 'remote']) {
      await assert.rejects(a.state.sync.resolve(conflict.key, choice, conflict.version), /another draft/i);
      assert.equal(a.drafts.metadata(target).writeId, saved.writeId);
    }
  }
  assert.deepEqual(a.state.sync.conflicts(), [conflict]);
});

test('mapping a project keeps an old folder conflict out of the active prompt', async t => {
  const { a, b } = fixture(t);
  const local = { machine, kind: 'composer', cwd: a.root, projectId: 'project-a', itemId: 'prompt-1' };
  await a.state.tick(); await b.state.tick();
  const left = draftIpc(a).ipc, right = draftIpc(b).ipc;
  left.emit('save-draft', {}, local, { text: 'Original' });
  right.emit('save-draft', {}, { ...local, projectId: null }, { text: 'Folder peer' });
  await b.state.tick(); await a.state.tick();
  const [old] = a.state.status().conflicts;
  assert.equal(old.workspace.itemId, local.itemId);
  await assert.rejects(a.state.sync.resolve(old.key, 'discard', old.version), /no longer an old folder conflict/);

  const project = a.state.captureProject({ id: local.projectId, provider: 'codex', name: 'Project', roots: [{ path: a.root }] });
  await a.state.tick(); await b.state.tick();
  const peer = { ...local, cwd: b.root, projectId: (await b.state.bind(project.sharedId, b.root)).id };
  right.emit('save-draft', {}, peer, { text: 'Project peer' });
  left.emit('save-draft', {}, local, { text: 'New local' });
  await b.state.tick(); await a.state.tick();
  const active = a.state.status().conflicts.filter(entry => entry.workspace);
  assert.deepEqual(active.map(entry => entry.local), ['New local']);
  await assert.rejects(a.state.sync.resolve(active[0].key, 'discard', active[0].version), /no longer an old folder conflict/);
  await a.state.sync.resolve(active[0].key, 'remote', active[0].version);
  assert.equal(a.drafts.read(local).text, 'Project peer');
  assert.deepEqual(a.state.status().conflicts[0].previousWorkspace, old.workspace);
  const cwd = path.join(a.root, 'moved');
  fs.mkdirSync(cwd);
  const mapped = await a.state.bind(project.sharedId, cwd);
  assert.notEqual(mapped.id, local.projectId);
  a.restart();
  const [previous] = a.state.status().conflicts;
  assert.equal(previous.key, old.key);
  assert.deepEqual(previous.previousWorkspace, { ...old.workspace, projectId: mapped.id });
  assert.equal(previous.workspace, undefined);
  for (const choice of ['local', 'remote']) {
    await assert.rejects(a.state.sync.resolve(old.key, choice, previous.version), /destination changed/);
  }
  assert.equal(a.drafts.read(local).text, 'Project peer');
  const folder = { ...local, projectId: null };
  assert.ok(a.state.promptReserved(folder));
  await assert.rejects(a.state.sync.resolve(old.key, 'discard', 'stale'), /versions changed/);
  const failure = t.mock.method(a.state.sync, 'saveAsync', async () => { throw new Error('Disk full'); });
  await assert.rejects(a.state.sync.resolve(old.key, 'discard', previous.version), /Disk full/);
  failure.mock.restore();
  assert.deepEqual(a.state.status().conflicts, [previous]);
  await a.state.sync.resolve(old.key, 'discard', previous.version);
  a.restart(); await a.state.tick(); await b.state.tick();
  assert.deepEqual(a.state.sync.conflicts(), []);
  assert.equal(a.state.promptReserved(folder), false);
  assert.equal(a.drafts.read(local).text, 'Project peer');
  assert.equal(b.drafts.read(folder).text, 'Folder peer');
  assert.equal(a.state.catalog('draft', a.state.draftIdentity(folder).id).text, 'Folder peer');
});

test('opening an existing main or numbered prompt skips sync slot checks', async t => {
  const { a } = fixture(t);
  const base = { machine, kind: 'composer', cwd: a.root };
  const reserved = t.mock.method(a.state, 'promptReserved');
  const { ipc } = draftIpc(a), event = {};
  for (const itemId of [null, 'prompt-1']) {
    a.drafts.save({ ...base, itemId }, { text: itemId || 'Main' });
    for (const mode of ['new-chat-preview', 'choose-provider', 'new-chat']) {
      ipc.emit('read-draft', event, base, mode);
      assert.equal(event.returnValue.value.draft.text, itemId || 'Main');
    }
  }
  assert.equal(reserved.mock.callCount(), 0);
});

test('a consumed main prompt stays reserved when a new chat opens after restart', async t => {
  const { a, b } = fixture(t);
  const base = { machine, kind: 'composer', cwd: a.root };
  await a.state.tick(); await b.state.tick();
  const { ipc } = draftIpc(a), event = {};
  ipc.emit('save-draft', {}, base, { text: 'Original' });
  draftIpc(b).ipc.emit('save-draft', {}, base, { text: 'Peer' });
  await b.state.tick(); await a.state.tick();
  ipc.emit('consume-draft', {}, base, a.drafts.read(base).revision);
  a.restart();
  a.state.drafts = new DraftStore(a.drafts.directory);
  const cold = draftIpc(a).ipc;
  cold.emit('read-draft', event, base, 'new-chat');
  const { target, draft } = event.returnValue.value;
  assert.equal(draft, null);
  assert.equal(target.itemId, 'prompt-1');
  const [conflict] = a.state.status().conflicts;
  cold.emit('save-draft', {}, target, { text: 'New task' });
  assert.deepEqual(a.state.status().conflicts, [conflict]);
  await a.state.sync.resolve(conflict.key, 'remote', conflict.version);
  assert.equal(a.drafts.read(base).text, 'Peer');
  assert.equal(a.drafts.read(target).text, 'New task');
});

test('new prompts survive an unreadable sync outbox and retry after recovery', async t => {
  const { a } = fixture(t);
  const base = { machine, kind: 'composer', cwd: a.root };
  await a.state.tick();
  const outbox = a.state.sync.file + '.outbox';
  a.restart();
  fs.writeFileSync(outbox, '{');
  const { ipc, errors, retry } = draftIpc(a), event = {};
  ipc.emit('save-draft', {}, base, { text: 'Main' });
  ipc.emit('save-new-prompt', event, base, { text: 'New task' });
  assert.ifError(event.returnValue.error);
  const { target } = event.returnValue.value;
  assert.notEqual(target.itemId, 'prompt-1');
  assert.ok(errors.length);
  assert.equal(a.drafts.read(base).text, 'Main');
  assert.equal(new DraftStore(a.drafts.directory).read(target).text, 'New task');
  assert.equal(fs.readFileSync(outbox, 'utf8'), '{');
  fs.unlinkSync(outbox);
  retry();
  await a.state.tick();
  assert.equal(a.state.catalog('draft', a.state.draftIdentity(target).id).text, 'New task');
});

test('a cleared conflict reserves its prompt slot across restart until resolved', async t => {
  const { a, b } = fixture(t);
  const base = { machine, kind: 'composer', cwd: a.root };
  await a.state.tick(); await b.state.tick();
  const { ipc } = draftIpc(a), event = {};
  ipc.emit('save-draft', {}, base, { text: 'Main' });
  ipc.emit('save-new-prompt', event, base, { text: 'Local' });
  const original = event.returnValue.value.target;
  draftIpc(b).ipc.emit('save-new-prompt', {}, base, { text: 'Peer' });
  await b.state.tick(); await a.state.tick();
  ipc.emit('clear-draft', {}, original);
  a.restart();
  a.state.drafts = new DraftStore(a.drafts.directory);
  const cold = draftIpc(a).ipc;
  cold.emit('read-draft', event, base, 'new-chat');
  assert.equal(event.returnValue.value.draft.text, 'Main');
  const [conflict] = a.state.status().conflicts;
  cold.emit('save-new-prompt', event, base, { text: 'New task' });
  const next = event.returnValue.value.target;
  assert.equal(next.itemId, 'prompt-2');
  assert.deepEqual(a.state.status().conflicts, [conflict]);
  await a.state.sync.resolve(conflict.key, 'remote', conflict.version);
  assert.equal(a.drafts.read(original).text, 'Peer');
  assert.equal(a.drafts.read(next).text, 'New task');
  assert.equal(a.drafts.read(base).text, 'Main');
  cold.emit('clear-draft', {}, next);
  cold.emit('clear-draft', {}, original);
  cold.emit('save-new-prompt', event, base, { text: 'After resolution' });
  assert.equal(event.returnValue.value.target.itemId, original.itemId);
});

test('a legacy folder conflict recovers the correct numbered prompt only after the unverified slot is cleared', async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', cwd: a.root, itemId: 'prompt-1' };
  await a.state.tick(); await b.state.tick();
  a.drafts.save(target, { text: 'Local' }); a.state.captureDraft(target);
  b.drafts.save(target, { text: 'Peer' }); b.state.captureDraft(target);
  await b.state.tick(); await a.state.tick();
  const other = { ...target, cwd: b.root };
  a.drafts.save(other, { text: 'Unrelated' });
  delete a.state.sync.state.pending.findLast(op => op.kind === 'draft').localDraftTarget;
  a.state.sync.savePending(); a.restart(); await a.state.tick();
  a.state.drafts = new DraftStore(a.drafts.directory);
  const { ipc } = draftIpc(a);
  ipc.emit('read-draft', {}, other);
  assert.equal(a.state.status().conflicts[0].workspace, undefined);
  ipc.emit('read-draft', {}, { ...target, itemId: null }, 'new-chat');
  const [conflict] = a.state.status().conflicts;
  assert.deepEqual(conflict.workspace, { cwd: a.root, projectId: null, itemId: target.itemId });
  assert.equal(conflict.detached, true);
  await assert.rejects(a.state.sync.resolve(conflict.key, 'remote', conflict.version), /another draft/i);
  ipc.emit('clear-draft', {}, target);
  assert.deepEqual(a.state.status().conflicts, [conflict]);
  await a.state.sync.resolve(conflict.key, 'remote', conflict.version);
  assert.equal(a.drafts.read(target).text, 'Peer');
  assert.equal(a.drafts.read(other).text, 'Unrelated');
  assert.ok(!JSON.stringify(a.bridgeCalls).includes(a.root));
});

test('a legacy folder conflict cannot replace another prompt at the same path', async t => {
  const { a, b } = fixture(t);
  const base = { machine, kind: 'composer', cwd: a.root };
  await a.state.tick(); await b.state.tick();
  const { ipc } = draftIpc(a), event = {};
  ipc.emit('save-new-prompt', event, base, { text: 'Unrelated' });
  const other = event.returnValue.value.target;
  ipc.emit('save-new-prompt', event, { ...base, projectId: 'unbound' }, { text: 'Local' });
  const original = event.returnValue.value.target;
  draftIpc(b).ipc.emit('save-new-prompt', {}, base, { text: 'Peer' });
  await b.state.tick(); await a.state.tick();
  delete a.state.sync.state.pending.findLast(op => op.kind === 'draft').localDraftTarget;
  a.state.sync.savePending(); a.restart(); await a.state.tick();
  a.state.drafts = new DraftStore(a.drafts.directory);
  const cold = draftIpc(a).ipc;
  cold.emit('read-draft', event, base, 'new-chat');
  const [conflict] = a.state.status().conflicts;
  assert.equal(conflict.local, 'Local');
  for (const choice of ['remote', 'local']) {
    await assert.rejects(a.state.sync.resolve(conflict.key, choice, conflict.version), /another draft/i);
  }
  assert.equal(a.drafts.read(other).text, 'Unrelated');
  assert.equal(a.drafts.read(original).text, 'Local');
  a.drafts.save(other, { text: 'Local', hours: 24 });
  await assert.rejects(a.state.sync.resolve(conflict.key, 'remote', conflict.version), /another draft/i);
  assert.equal(a.drafts.read(other).hours, 24);
  a.drafts.save(other, { text: 'Local' }, undefined, { replace: true });
  for (const choice of ['remote', 'local']) {
    await assert.rejects(a.state.sync.resolve(conflict.key, choice, conflict.version), /another draft/i);
  }
  cold.emit('clear-draft', {}, other);
  assert.deepEqual(a.state.status().conflicts, [conflict]);
  await a.state.sync.resolve(conflict.key, 'remote', conflict.version);
  assert.equal(a.drafts.read(other).text, 'Peer');
  assert.equal(a.drafts.read(original).text, 'Local');
});

test('keeping a local draft restores it after an interrupted remote choice', async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', cwd: a.root, itemId: 'prompt-1' };
  await a.state.tick(); await b.state.tick();
  a.drafts.save(target, { text: 'Local', images: [{ name: 'local.png', url: 'data:image/png;base64,YQ==' }] });
  a.state.captureDraft(target);
  b.drafts.save(target, { text: 'Shared', hours: 24, model: 'peer-model' }); b.state.captureDraft(target);
  await b.state.tick(); await a.state.tick();
  const sync = a.state.sync, [conflict] = sync.conflicts();
  t.mock.method(sync, 'saveAsync', async () => { throw new Error('Interrupted checkpoint'); });
  await assert.rejects(sync.resolve(conflict.key, 'remote', conflict.version), /Interrupted checkpoint/);
  assert.equal(a.drafts.read(target).text, 'Shared');
  a.restart(); await a.state.tick();
  await a.state.sync.resolve(conflict.key, 'local', conflict.version);
  assert.equal(a.drafts.read(target).text, 'Local');
  assert.equal(a.drafts.read(target).images[0].name, 'local.png');
  assert.equal(a.drafts.read(target).hours, undefined);
  assert.equal(a.drafts.read(target).model, undefined);
  await a.state.tick();
  assert.equal(a.state.sync.receivedEntry(conflict.key).value.text, 'Local');
  assert.deepEqual(a.state.sync.conflicts(), []);
});

test('identical seeds and recovered uploads keep projectless drafts editable', async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', cwd: a.root };
  for (const client of [a, b]) {
    client.drafts.save(target, { text: 'Same' });
    await client.state.tick();
  }
  const sync = b.state.sync;
  const edit = (text, images = []) => { b.drafts.save(target, { text, images }); b.state.captureDraft(target); };
  edit('First edit'); await b.state.tick();
  assert.deepEqual(sync.conflicts(), []);
  edit('Image', [{ name: 'a.png', url: 'data:image/png;base64,YQ==' }]);
  const op = sync.state.pending[0];
  fs.unlinkSync(sync.blobFile(op.value.images[0].hash));
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    const result = await call(method, args);
    if (method === 'blob-prepare') edit('Removed image');
    return result;
  };
  await b.state.tick(); await b.state.tick();
  assert.equal(sync.receivedEntry(op.key).value.text, 'Removed image');
  edit('Next edit'); await b.state.tick();
  assert.deepEqual(sync.conflicts(), []);
  assert.equal(sync.receivedEntry(op.key).value.text, 'Next edit');
});

for (const choice of ['local', 'remote']) test(`legacy draft conflict in the original project accepts the ${choice} choice`, async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'project-a', provider: 'codex', name: 'Project', roots: [{ path: a.root }] });
  const local = { machine, kind: 'composer', cwd: a.root, projectId: project.id };
  a.drafts.save(local, { text: 'Original' });
  await a.state.tick(); await b.state.tick();
  const peer = { ...local, cwd: b.root, projectId: (await b.state.bind(project.sharedId, b.root)).id };
  b.drafts.save(peer, { text: 'Peer' }); b.state.captureDraft(peer);
  a.drafts.save(local, { text: 'Local' }); a.state.captureDraft(local);
  delete a.state.sync.state.pending.findLast(op => op.kind === 'draft').localDraftTarget;
  a.state.sync.savePending(); a.restart();
  await b.state.tick(); await a.state.tick();
  if (choice === 'local') draftIpc(a).ipc.emit('save-draft', {}, local, { text: 'Latest' });
  const [conflict] = a.state.sync.conflicts();
  assert.equal(conflict.local.text, choice === 'local' ? 'Latest' : 'Local');
  await a.state.sync.resolve(conflict.key, choice, conflict.version);
  assert.equal(a.drafts.read(local).text, choice === 'local' ? 'Latest' : 'Peer');
  assert.deepEqual(a.state.sync.conflicts(), []);
  assert.ok(!JSON.stringify(a.bridgeCalls).includes('writeId'));
});

for (const action of ['edit', 'delete']) for (const scenario of ['empty destination', 'newer original', 'recreated original', 'occupied destination', 'legacy destination', 'legacy same folder', 'identical destination', 'interrupted choice']) {
  test(`choosing a shared draft after project remapping: ${action}, ${scenario}`, async t => {
    const { a, b } = fixture(t);
    const project = a.state.captureProject({ id: 'project-a', provider: 'codex', name: 'My project', roots: [{ path: a.root }] });
    const local = { machine, kind: 'composer', cwd: a.root, projectId: project.id, itemId: 'prompt-1' };
    const cwd = scenario === 'legacy same folder' ? a.root : path.join(a.root, 'new');
    fs.mkdirSync(cwd, { recursive: true });
    const legacy = scenario.startsWith('legacy ');
    const identical = scenario === 'identical destination';
    const occupied = scenario === 'occupied destination' || legacy || identical;
    const otherText = identical ? (action === 'edit' ? 'Peer' : 'Local') : 'Unrelated';
    if (occupied) {
      a.nativeProjects.push({ id: 'other', provider: 'codex', name: 'Other', roots: [{ path: cwd }] });
      a.drafts.save({ ...local, cwd, projectId: 'other' }, { text: otherText });
    }
    a.drafts.save(local, { text: 'Original' });
    await a.state.tick(); await b.state.tick();
    const peer = { ...local, cwd: b.root, projectId: (await b.state.bind(project.sharedId, b.root)).id };
    if (action === 'edit') b.drafts.save(peer, { text: 'Peer' });
    else b.drafts.clear(peer);
    b.state.captureDraft(peer);
    if (identical && action === 'edit') a.drafts.clear(local);
    else a.drafts.save(local, { text: 'Local' });
    a.state.captureDraft(local);
    if (legacy) {
      delete a.state.sync.state.pending.findLast(op => op.kind === 'draft').localDraftTarget;
      a.state.sync.savePending();
      a.restart();
    }
    await b.state.tick(); await a.state.tick();
    const [conflict] = a.state.sync.conflicts();
    const mapped = await a.state.bind(project.sharedId, cwd);
    const current = { ...local, cwd, projectId: mapped.id };
    assert.deepEqual(a.state.status().conflicts[0].workspace, { cwd, projectId: mapped.id, itemId: local.itemId });
    if (scenario === 'recreated original') {
      a.drafts.clear(local);
      a.drafts.save(local, { text: 'Local' });
    }
    if (scenario === 'newer original') a.drafts.save(local, { text: 'Newer' });
    if (occupied) {
      await a.state.tick();
      if (scenario === 'legacy same folder') {
        assert.equal(a.state.sync.conflicts()[0].localDraftTarget.projectId, project.id);
        a.restart(); await a.state.tick();
      }
      for (const choice of ['remote', 'local']) {
        await assert.rejects(a.state.sync.resolve(conflict.key, choice, conflict.version), /another draft/i);
      }
    } else if (scenario === 'interrupted choice') {
      t.mock.method(a.state.sync, 'saveAsync', async () => { throw new Error('Interrupted checkpoint'); });
      await assert.rejects(a.state.sync.resolve(conflict.key, 'remote', conflict.version), /Interrupted checkpoint/);
      a.restart(); await a.state.tick();
      await a.state.sync.resolve(conflict.key, 'local', conflict.version);
    } else await a.state.sync.resolve(conflict.key, 'remote', conflict.version);
    a.restart(); await a.state.tick();
    if (occupied) {
      assert.equal(a.drafts.read(current).text, otherText);
      assert.equal(a.drafts.read(local)?.text, conflict.local?.text);
      assert.deepEqual(a.state.sync.conflicts(), [conflict]);
      draftIpc(a).ipc.emit('clear-draft', {}, current);
      await a.state.tick();
      assert.deepEqual(a.state.sync.conflicts(), [conflict]);
      await a.state.sync.resolve(conflict.key, 'local', conflict.version);
      assert.equal(a.drafts.read(current)?.text, conflict.local?.text);
      assert.equal(a.state.sync.state.pending.findLast(op => op.key === conflict.key).localDraftTarget.cwd, cwd);
      assert.deepEqual(a.state.sync.conflicts(), []);
    } else {
      const peerText = action === 'edit' ? 'Peer' : undefined;
      assert.equal(a.drafts.read(current)?.text, scenario === 'interrupted choice' ? 'Local' : peerText);
      assert.equal(a.drafts.read(local)?.text, scenario === 'newer original' ? 'Newer' : scenario === 'recreated original' ? 'Local' : undefined);
      assert.deepEqual(a.state.sync.conflicts(), []);
    }
  });
}

test('acknowledging an older draft upload keeps the latest local edit without a conflict', async t => {
  const { a, b } = fixture(t);
  await a.state.tick();
  const { ipc, retry, errors } = draftIpc(a), event = {};
  const target = { machine, kind: 'composer', threadId: 'own-upload', cwd: a.root };
  ipc.emit('save-draft', event, target, { text: 'First' });
  const failure = t.mock.method(a.state.sync, 'savePending', () => { throw new Error('Outbox unavailable'); });
  ipc.emit('save-draft', event, target, { text: 'Latest' });
  assert.deepEqual(errors, ['Outbox unavailable']);
  failure.mock.restore();
  await a.state.tick();
  assert.equal(a.drafts.read(target).text, 'Latest');
  retry(); await a.state.tick(); await b.state.tick();
  assert.deepEqual(a.state.sync.conflicts(), []);
  assert.equal(b.drafts.read({ ...target, cwd: b.root }).text, 'Latest');
});

for (const remove of [false, true]) test(`a failed draft outbox write survives a peer ${remove ? 'deletion' : 'edit'} before retry`, async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'native-project', provider: 'codex', name: 'Shared', roots: [{ path: a.root }] });
  await a.state.tick(); await b.state.tick();
  const mapped = await b.state.bind(project.sharedId, b.root);
  const base = { machine, kind: 'composer', cwd: b.root, projectId: mapped.id, threadId: null };
  const peer = { ...base, cwd: a.root, projectId: project.id, itemId: 'prompt-1' };
  const { ipc, retry, errors } = draftIpc(b), event = {};
  const failure = t.mock.method(b.state.sync, 'savePending', () => { throw new Error('Outbox unavailable'); });
  ipc.emit('save-new-prompt', event, base, { text: 'Local' });
  const local = event.returnValue.value.target;
  assert.deepEqual(errors, ['Outbox unavailable']);
  failure.mock.restore();
  a.drafts.save(peer, { text: 'Peer' }); a.state.captureDraft(peer); await a.state.tick();
  if (remove) { a.drafts.clear(peer); a.state.captureDraft(peer); await a.state.tick(); }
  await b.state.tick();
  assert.equal(b.drafts.read(local).text, 'Local');
  retry(); await b.state.tick();
  const [conflict] = b.state.sync.conflicts();
  assert.equal(conflict.local.text, 'Local');
  assert.equal(conflict.remote.value?.text ?? null, remove ? null : 'Peer');
  await b.state.sync.resolve(conflict.key, 'remote');
  assert.equal(b.drafts.read(local)?.text ?? null, remove ? null : 'Peer');
});

test('different inherited draft efforts sync freely while explicit reasoning edits still conflict', async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'reasoning-draft-project', provider: 'codex', name: 'Shared project', roots: [{ path: a.root }] });
  const targetA = { machine, kind: 'composer', cwd: a.root, projectId: project.id };
  const baseline = { text: 'Shared draft', model: '', effort: 'high', inheritEffort: true, explicitDefault: false };
  a.drafts.save(targetA, baseline);
  await a.state.tick(); await b.state.tick();
  const mapped = await b.state.bind(project.sharedId, b.root);
  const targetB = { ...targetA, cwd: b.root, projectId: mapped.id };
  const remoteDraft = () => a.state.catalog('draft', a.state.draftIdentity(targetA).id);
  assert.equal(remoteDraft().effort, '');
  assert.equal(b.drafts.read(targetB).inheritEffort, true);

  const ipc = new EventEmitter();
  ipc.handle = ipc.on;
  registerDraftIpc(ipc, b.drafts, () => {}, () => {}, (target, stale) => b.state.captureDraft(target, false, stale));

  let typed = baseline;
  for (const pullBeforeSave of [false, true]) {
    const baselineOnB = typed;
    const pushes = a.bridgeCalls.filter(call => call.method === 'state-push').length;
    a.drafts.save(targetA, { effort: 'low' }); a.state.captureDraft(targetA);
    await a.state.tick();
    assert.equal(a.bridgeCalls.filter(call => call.method === 'state-push').length, pushes);
    if (pullBeforeSave) await b.state.tick();

    typed = { ...baselineOnB, text: pullBeforeSave ? 'Edited after pulling' : 'Edited before pulling' };
    const save = {};
    ipc.emit('save-draft', save, targetB, typed, baselineOnB);
    assert.equal(save.returnValue.value, true);
    await b.state.tick(); await a.state.tick();
    assert.deepEqual(b.state.sync.conflicts(), []);
    assert.equal(a.drafts.read(targetA).text, typed.text);
    assert.equal(remoteDraft().effort, '');
  }

  a.drafts.save(targetA, { effort: 'low', inheritEffort: false }); a.state.captureDraft(targetA);
  await a.state.tick(); await b.state.tick();
  assert.equal(b.drafts.read(targetB).inheritEffort, false);

  const secondSave = {};
  ipc.emit('save-draft', secondSave, targetB, { text: 'Another local edit' }, typed);
  assert.equal(secondSave.returnValue.value, true);
  await b.state.tick();
  const [conflict] = b.state.sync.conflicts();
  assert.equal(conflict.local.text, 'Another local edit');
  assert.equal(conflict.remote.value.inheritEffort, false);
  assert.equal(conflict.remote.value.effort, 'low');
});

test('unmapped projectless composer drafts never reuse a peer computer\'s folder automatically', async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', cwd: a.root, threadId: null, projectId: null };
  a.drafts.save(target, { text: 'Private folder draft', images: [] });
  await a.state.tick(); await b.state.tick();
  assert.deepEqual(b.drafts.list(), []);
  assert.deepEqual(b.calls, []);
  assert.equal(b.state.sync.entries('draft', machine).length, 1);
});

test('native projects are loaded before existing local drafts are seeded into shared identities', async t => {
  const { a, b } = fixture(t);
  const project = { id: 'existing-native-project', provider: 'codex', name: 'Existing project', roots: [{ path: a.root }] };
  a.nativeProjects.push(project);
  const target = { machine, kind: 'composer', cwd: a.root, projectId: project.id, threadId: null };
  a.drafts.save(target, { text: 'Draft saved before enabling sync', images: [], model: 'saved-model' });
  await a.state.tick(); await b.state.tick();
  const id = a.state.projectId(project.id);
  const entry = a.state.sync.entries('draft', machine)[0];
  assert.ok(id); assert.equal(entry.value.project, id); assert.deepEqual(JSON.parse(entry.id)[1], ['project', id]);
  assert.equal(a.calls[0].method, 'project/list');
  assert.deepEqual(b.drafts.list(), []);
  const mapped = await b.state.bind(id, b.root);
  assert.equal(b.drafts.read({ ...target, cwd: b.root, projectId: mapped.id }).text, 'Draft saved before enabling sync');
  assert.ok(a.calls.every(call => call.method === 'project/list'));
});

test('explicitly mapping to a preexisting native project merges its catalog and known thread membership', async t => {
  const { a, b } = fixture(t);
  const shared = a.state.captureProject({ id: 'native-project-0', provider: 'codex', name: 'Shared project', roots: [{ path: a.root }] });
  a.state.captureThread({ id: 'peer-chat', name: 'Peer chat', cwd: a.root, projectId: shared.id });
  await a.state.tick();
  const local = { id: 'already-local-project', provider: 'codex', name: 'Existing local project', roots: [{ path: b.root }] };
  b.nativeProjects.push(local);
  await b.state.tick();
  const previous = b.state.projectId(local.id);
  assert.ok(previous); assert.notEqual(previous, shared.sharedId);
  b.state.captureThread({ id: 'local-chat', name: 'Local chat', cwd: b.root, projectId: local.id });
  await b.state.sync.tick();
  const mapped = await b.state.bind(shared.sharedId, b.root);
  await b.state.tick(); await a.state.tick();
  assert.equal(mapped.id, local.id); assert.equal(mapped.sharedId, shared.sharedId);
  assert.equal(b.state.binding(previous), undefined); assert.equal(b.state.catalog('project', previous), null);
  assert.equal(b.state.catalog('thread', 'local-chat').project, shared.sharedId);
  assert.equal(b.state.threadBinding('local-chat').root, b.root); assert.equal(b.state.threadBinding('peer-chat').root, b.root);
  const catalog = b.state.projects([local]);
  assert.equal(catalog.length, 1); assert.equal(catalog[0].sharedId, shared.sharedId);
  assert.ok(b.calls.every(call => ['project/list', 'fs/readDirectory'].includes(call.method)));
});

test('a project merge preserves a queued rename and concurrent peer changes', async t => {
  const { a, b } = fixture(t);
  const target = a.state.captureProject({ id: 'target', provider: 'codex', name: 'Shared project', roots: [{ path: a.root }] });
  await a.state.tick();
  const local = { id: 'local', provider: 'codex', name: 'Existing project', roots: [{ path: b.root }] };
  b.nativeProjects.push(local);
  await b.state.tick();
  const previous = b.state.projectId(local.id);
  const thread = { id: 'local-chat', name: 'Local chat', preview: 'Old reply', createdAt: 1, updatedAt: 10 };
  b.state.captureThread({ ...thread, cwd: b.root, projectId: local.id });
  await b.state.sync.tick(); await a.state.sync.tick();
  a.state.captureThread({ ...thread, cwd: a.root, preview: 'Peer reply' });
  a.state.captureThread({ ...thread, id: 'peer-chat', cwd: a.root, projectId: 'sync-project:' + previous });
  await a.state.sync.tick();
  b.state.captureThreadName(thread.id, 'Renamed');
  await b.state.bind(target.sharedId, b.root);
  b.restart();
  await b.state.sync.tick(); await a.state.sync.tick();
  for (const client of [a, b]) {
    assert.equal(client.state.catalog('project', previous), null);
    const row = client.state.catalog('thread', thread.id);
    assert.deepEqual([row.name, row.project, row.preview], ['Renamed', target.sharedId, 'Peer reply']);
    assert.equal(client.state.catalog('thread', 'peer-chat').project, target.sharedId);
    assert.equal(client.state.threadBinding(thread.id).root, client.root);
  }
});

test('a project merge waits for a local preview queued behind a rename', async t => {
  const { a, b } = fixture(t);
  const target = a.state.captureProject({ id: 'target', name: 'Shared project', roots: [{ path: a.root }] });
  await a.state.tick();
  const local = b.state.captureProject({ id: 'local', name: 'Existing project', roots: [{ path: b.root }] });
  const thread = { id: 'local-chat', name: 'Original', cwd: b.root, projectId: local.id, updatedAt: 1 };
  b.state.captureThread(thread);
  await b.state.sync.tick();
  b.state.captureThreadName(thread.id, 'Renamed');
  b.state.captureThread({ ...thread, preview: 'Local reply', updatedAt: 2 });
  await b.state.bind(target.sharedId, b.root);
  assert.equal(b.state.threadBinding(thread.id).root, b.root);
  await b.state.sync.tick(); await b.state.sync.tick(); await b.state.sync.tick();
  await a.state.sync.tick();
  const row = a.state.catalog('thread', thread.id);
  assert.deepEqual([row.name, row.project, row.preview], ['Renamed', target.sharedId, 'Local reply']);
  assert.equal(a.state.catalog('project', local.sharedId), null);
});

async function mergeFixture(t) {
  const { a, b } = fixture(t);
  const target = a.state.captureProject({ id: 'target', name: 'Target', roots: [{ path: a.root }] });
  const second = a.state.captureProject({ id: 'second', name: 'Second', roots: [{ path: path.dirname(a.root) }] });
  await a.state.tick();
  const local = b.state.captureProject({ id: 'local', name: 'Local', roots: [{ path: b.root }] });
  const chat = { id: 'chat', name: 'Chat', cwd: b.root, projectId: local.id, updatedAt: 1 };
  b.state.captureThread(chat);
  await b.state.sync.tick(); await a.state.sync.tick();
  return { a, b, target, second, local, chat };
}

test('chained redirects choose the same local folder in one pull or separate pulls', async t => {
  for (const incremental of [true, false]) await t.test(incremental ? 'separate' : 'combined', async t => {
    const { a, b, target, local, chat } = await mergeFixture(t);
    const root = path.join(a.root, 'source');
    fs.mkdirSync(root);
    const native = await a.state.bind(local.sharedId, root);
    const final = b.state.captureProject({ id: 'final', name: 'Final', roots: [{ path: path.dirname(b.root) }] });
    await b.state.sync.tick(); await a.state.sync.tick();
    await b.state.bind(target.sharedId, b.root);
    await b.state.sync.tick();
    if (incremental) await a.state.sync.tick();
    await b.state.bind(final.sharedId, b.root);
    await b.state.sync.tick(); await a.state.sync.tick();
    a.restart();
    assert.equal(a.state.threadBinding(chat.id).root, a.root);
    assert.equal(a.state.captureProject(target).sharedId, final.sharedId);
    assert.equal(a.state.captureProject(native).sharedId, local.sharedId);
  });
});

test('an unsynced worktree chat keeps its native working directory on send', async t => {
  const { a } = fixture(t);
  const project = a.state.captureProject({ id: 'project', name: 'Project', roots: [{ path: a.root }] });
  const cwd = path.join(a.root, 'worktrees', 'feature');
  fs.mkdirSync(cwd, { recursive: true });
  const thread = { id: 'worktree', name: 'Feature', cwd, projectId: project.id, updatedAt: 1 };
  a.state.captureThread(thread);
  a.connection.call = async () => ({ data: [thread], nextCursor: null });
  const page = await a.state.threadPage({ projectId: project.id });
  assert.equal(page.data[0].cwd, cwd);
  assert.equal(a.state.threadBinding(thread.id), null);
  a.restart();
  assert.equal(a.state.threadBinding(thread.id), null);
});

test('a preview queued during a move cannot repeat that move after another computer moves the chat', async t => {
  const { a, b, chat, target, second } = await mergeFixture(t);
  const folder = path.join(b.root, 'target'), third = path.join(b.root, 'third');
  fs.mkdirSync(folder); fs.mkdirSync(third);
  const dest = await b.state.bind(target.sharedId, folder);
  await b.state.bind(second.sharedId, third);
  await b.state.sync.tick();
  b.state.captureThreadProject(chat.id, dest.id);
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    const result = await call(method, args);
    if (method === 'state-push') b.state.captureThread({ ...chat, cwd: folder, projectId: dest.id, preview: 'New reply', updatedAt: 2 });
    return result;
  };
  await b.state.sync.tick();
  b.shared.bridge.call = call;
  b.restart();
  await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', chat.id).project, target.sharedId);
  a.state.captureThreadProject(chat.id, second.id);
  await a.state.sync.tick();
  await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(b.state.threadBinding(chat.id).root, third);
  const row = a.state.catalog('thread', chat.id);
  assert.deepEqual([row.project, row.preview], [second.sharedId, 'New reply']);
  assert.equal(b.state.sync.pending(), false);
});

for (const source of ['sidebar', 'saved outbox']) test(`a peer rename cannot restore a stale send folder from the ${source}`, async t => {
  const { a, b, chat, local, target } = await mergeFixture(t);
  const folder = path.join(b.root, 'target');
  fs.mkdirSync(folder);
  await b.state.bind(target.sharedId, folder);
  await b.state.sync.tick();
  a.state.captureThreadProject(chat.id, target.id);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.threadBinding(chat.id).root, folder);

  const stale = { ...chat, preview: 'New reply', updatedAt: 2 };
  b.connection.call = async () => ({ data: [stale], nextCursor: null });
  if (source === 'saved outbox') {
    b.state.captureThread(stale);
    b.restart();
  } else await b.state.threadPage({ projectId: local.id });
  a.state.captureThreadName(chat.id, 'Peer title');
  await a.state.sync.tick();
  await b.state.sync.tick(); await b.state.sync.tick();
  b.restart();
  assert.equal(b.state.threadBinding(chat.id).root, folder);
  assert.deepEqual((await b.state.threadPage({ projectId: local.id })).data, []);
  await b.state.sync.tick(); await a.state.sync.tick();
  const row = a.state.catalog('thread', chat.id);
  assert.deepEqual([row.project, row.name, row.preview], [target.sharedId, 'Peer title', 'New reply']);
});

for (const [timing, updatedAt] of [['before', 2], ['before', 3], ['after', 2], ['after', 3]]) test(`a peer reply ${timing} move confirmation keeps the newest preview across restart (local time ${updatedAt})`, async t => {
  const { a, b, chat, target } = await mergeFixture(t);
  const folder = path.join(b.root, 'target');
  fs.mkdirSync(folder);
  const dest = await b.state.bind(target.sharedId, folder);
  await b.state.sync.tick();
  b.state.captureThreadProject(chat.id, dest.id);
  const peerReply = async () => {
    a.state.captureThread({ id: chat.id, name: 'Peer title', preview: 'Peer reply', updatedAt: 2 });
    await a.state.sync.tick();
  };
  if (timing === 'before') await peerReply();
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    const result = await call(method, args);
    if (method === 'state-push') b.state.captureThread({ ...chat, cwd: folder, projectId: dest.id, preview: 'Local reply', updatedAt });
    return result;
  };
  await b.state.sync.tick();
  b.shared.bridge.call = call;
  b.restart();
  if (timing === 'after') {
    await a.state.sync.tick();
    await peerReply();
  }
  await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
  const row = a.state.catalog('thread', chat.id);
  assert.deepEqual([row.project, row.name, row.preview], [target.sharedId, 'Peer title', updatedAt === 2 ? 'Peer reply' : 'Local reply']);
  assert.equal(b.state.sync.pending(), false);
  assert.equal(b.state.threadBinding(chat.id).root, folder);
});

test('an in-flight sidebar request excludes a chat moved and synced before the response', async t => {
  const { b, chat, local, target } = await mergeFixture(t);
  const folder = path.join(b.root, 'target');
  fs.mkdirSync(folder);
  const dest = await b.state.bind(target.sharedId, folder);
  await b.state.sync.tick();
  let release;
  b.connection.call = () => new Promise(resolve => { release = resolve; });
  const list = b.state.threadPage({ projectId: local.id });
  b.state.captureThreadProject(chat.id, dest.id);
  await b.state.sync.tick();
  release({ data: [chat], nextCursor: null });
  assert.deepEqual((await list).data, []);
  b.connection.call = async () => ({ data: [], nextCursor: null });
  const destination = await b.state.threadPage({ projectId: dest.id });
  assert.deepEqual(destination.data.map(row => row.id), [chat.id]);
});

async function pendingMove(t) {
  const { a, b, target, local, chat } = await mergeFixture(t);
  const oldRoot = path.join(b.root, 'other');
  fs.mkdirSync(oldRoot);
  const old = b.state.captureProject({ id: 'other', name: 'Other', roots: [{ path: oldRoot }] });
  const moving = { ...chat, id: 'moving', projectId: old.id, cwd: oldRoot };
  b.state.captureThread(moving);
  await b.state.sync.tick();
  await b.state.bind(target.sharedId, b.root);
  b.state.captureThreadProject(moving.id, local.id);
  return { a, b, target, local, old, moving };
}

test('a pending move replaces the old sidebar entry offline, including after restart', async t => {
  const { b, local, old, moving } = await pendingMove(t);
  b.restart();
  b.connection.call = async () => ({ data: [], nextCursor: null });
  const list = async projectId => (await b.state.threadPage({ projectId }, { listRefresh: 'offline' })).data.filter(row => row.id === moving.id);
  assert.deepEqual(await list(old.id), []);
  assert.deepEqual((await list(local.id)).map(row => row.cwd), [b.root]);
  assert.equal(new Map(b.state.status().catalogDetails.groups).has(old.id), false);
  b.connection.call = async () => ({ data: [moving], nextCursor: null });
  assert.deepEqual(await list(old.id), []);
});

for (const pulled of [false, true]) test(`a peer rename ${pulled ? 'pulled' : 'unseen'} during a merge keeps the explicit move and newer local preview`, async t => {
  const { a, b, target, local, moving } = await pendingMove(t);
  await a.state.sync.tick();
  a.state.captureThreadName(moving.id, 'Peer title');
  await a.state.sync.tick();
  if (pulled) await b.state.sync.tick();
  b.state.captureThread({ ...moving, projectId: local.id, preview: 'New reply', updatedAt: 2 });
  for (let i = 0; i < 3; i++) await b.state.sync.tick();
  await a.state.sync.tick();
  b.restart();
  assert.equal(b.state.threadBinding(moving.id).root, b.root);
  assert.equal(b.state.sync.pending(), false);
  const row = a.state.catalog('thread', moving.id);
  assert.deepEqual([row.project, row.name, row.preview], [target.sharedId, 'Peer title', 'New reply']);
});

test('an explicit move during a merge changes the send folder immediately and after restart', async t => {
  const { a, b, target, local, moving } = await pendingMove(t);
  assert.equal(b.state.threadBinding(moving.id).root, b.root);
  b.restart();
  b.connection.call = async () => ({ data: [{ ...moving, projectId: local.id, updatedAt: 2 }], nextCursor: null });
  await b.state.threadPage({ projectId: local.id });
  assert.equal(b.state.threadBinding(moving.id).root, b.root);
  await b.state.sync.tick();
  b.state.captureThread({ ...moving, projectId: local.id, preview: 'After merge', updatedAt: 3 });
  await b.state.sync.tick(); await a.state.sync.tick();
  b.restart();
  assert.equal(b.state.sync.pending(), false);
  assert.equal(a.state.catalog('thread', moving.id).preview, 'After merge');
  assert.equal(a.state.catalog('thread', moving.id).project, target.sharedId);
  assert.equal(b.state.threadBinding(moving.id).root, b.root);
});

for (const scenario of ['local merge', 'remote merge', 'remote merge and rename', 'remote merge and late rename']) test(`a lost upload confirmation before a ${scenario} preserves the next preview`, async t => {
  const remote = scenario !== 'local merge';
  const { a, b, target, chat, local } = await mergeFixture(t);
  const source = path.join(a.root, 'source');
  if (remote) {
    fs.mkdirSync(source);
    await a.state.bind(local.sharedId, source);
    await a.state.sync.tick();
  }
  const fresh = { ...chat, id: 'fresh', preview: 'First' };
  b.state.captureThread(fresh);
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    const result = await call(method, args);
    if (method === 'state-push') throw new Error('Lost confirmation');
    return result;
  };
  await assert.rejects(b.state.sync.tick(), /Lost confirmation/);
  b.shared.bridge.call = call;
  b.state.captureThread({ ...fresh, name: 'Provider title', updatedAt: 2, preview: 'Newest' });
  await b.state.bind(target.sharedId, b.root);
  if (remote) {
    await a.state.bind(target.sharedId, source);
    await a.state.sync.tick();
  }
  b.restart();
  if (scenario === 'remote merge and late rename') await b.state.sync.tick();
  if (scenario.includes('rename')) {
    a.state.captureThreadName(fresh.id, 'Peer title');
    await a.state.sync.tick();
  }
  for (let i = 0; i < 3; i++) await b.state.sync.tick();
  await a.state.sync.tick();
  assert.equal(b.state.sync.pending(), false);
  const row = a.state.catalog('thread', fresh.id);
  assert.equal(row.name, scenario.includes('rename') ? 'Peer title' : 'Provider title');
  assert.deepEqual([row.project, row.preview], [target.sharedId, 'Newest']);
});

test('unsynced chats remain searchable after restart while the provider is offline', async t => {
  const { a } = fixture(t);
  const project = a.state.captureProject({ id: 'project', name: 'Project', roots: [{ path: a.root }] });
  await a.state.sync.tick();
  const cwd = path.join(a.root, 'worktrees', 'feature');
  fs.mkdirSync(cwd, { recursive: true });
  const thread = { id: 'new', name: 'Rare needle', projectId: project.id, cwd, updatedAt: 1 };
  a.state.captureThread({ ...thread, cwd: undefined });
  const originalId = a.state.sync.state.pending.at(-1).opId;
  a.state.captureThread(thread);
  assert.equal(a.state.sync.state.pending.at(-1).opId, originalId);
  a.restart();
  assert.equal(a.state.threads([], project.id)[0].cwd, cwd);
  a.state.captureThread({ ...thread, cwd: undefined, preview: 'Updated', updatedAt: 2 });
  a.state.captureThreadName(thread.id, 'Renamed needle');
  a.restart();
  a.connection.call = async () => { throw new Error('Provider unavailable'); };
  const page = await a.state.threadPage({ projectId: project.id, searchTerm: 'needle' });
  assert.deepEqual(page.data.map(row => row.id), [thread.id]);
  assert.equal(page.data[0].cwd, cwd);
  assert.equal(a.state.threadBinding(thread.id), null);
  await a.state.sync.tick(); await a.state.sync.tick();
  assert.equal(JSON.stringify(a.bridgeCalls).includes(cwd), false);
});

test('refreshing after an interrupted pull preserves the winning project for a new chat', async t => {
  const { a, b, target, second, local, chat } = await mergeFixture(t);
  const root = path.join(a.root, 'source'), other = path.join(path.dirname(b.root), 'unrelated');
  fs.mkdirSync(root); fs.mkdirSync(other);
  await b.state.bind(target.sharedId, other);
  await b.state.sync.tick();
  await a.state.bind(local.sharedId, root);
  await a.state.sync.tick();
  await a.state.bind(second.sharedId, root);
  await b.state.bind(target.sharedId, b.root);
  const fresh = { ...chat, id: 'fresh' };
  b.state.captureThread(fresh);
  await a.state.sync.tick();
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    if (method === 'state-pull') throw new Error('Connection lost');
    return call(method, args);
  };
  await assert.rejects(b.state.sync.tick(), /Connection lost/);
  b.shared.bridge.call = call;
  b.restart();
  assert.equal(b.state.threadBinding(fresh.id)?.root || fresh.cwd, b.root);
  b.connection.call = async () => ({ data: [{ ...fresh, preview: 'After restart', updatedAt: 2 }], nextCursor: null });
  await b.state.threadPage({ projectId: local.id });
  await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
  b.restart();
  assert.equal(b.state.threadBinding(fresh.id).root, b.root);
  const row = a.state.catalog('thread', fresh.id);
  assert.deepEqual([row.project, row.preview], [second.sharedId, 'After restart']);
  assert.equal(b.state.binding(target.sharedId).root, other);
});

test('new chats keep the original source when a peer wins the first of two queued merges', async t => {
  const { a, b, target, second, local, chat } = await mergeFixture(t);
  const root = path.join(a.root, 'source');
  fs.mkdirSync(root);
  const final = a.state.captureProject({ id: 'final', name: 'Final', roots: [{ path: path.join(a.root, 'final') }] });
  await a.state.bind(local.sharedId, root);
  await a.state.sync.tick(); await b.state.sync.tick();
  await a.state.bind(second.sharedId, root);
  await b.state.bind(target.sharedId, b.root);
  const fresh = { ...chat, id: 'fresh' };
  b.state.captureThread(fresh);
  await b.state.bind(final.sharedId, b.root);
  b.restart();
  b.state.captureThread({ ...fresh, preview: 'Updated', updatedAt: 2 });
  b.state.captureThread({ ...chat, id: 'later' });
  await a.state.sync.tick();
  for (let i = 0; i < 4; i++) await b.state.sync.tick();
  await a.state.sync.tick();
  b.restart();
  assert.equal(b.state.sync.pending(), false);
  for (const id of [chat.id, fresh.id, 'later']) {
    assert.equal(a.state.catalog('thread', id).project, second.sharedId);
    assert.equal(b.state.threadBinding(id).root, b.root);
  }
  assert.equal(b.state.projectId(local.id), second.sharedId);
  assert.equal(a.state.catalog('thread', fresh.id).preview, 'Updated');
});

test('a new chat during competing merges follows the winner instead of a restored folder', async t => {
  const { a, b, target, second, local, chat } = await mergeFixture(t);
  const root = path.join(a.root, 'source'), original = path.join(path.dirname(b.root), 'unrelated');
  fs.mkdirSync(root); fs.mkdirSync(original);
  await b.state.bind(target.sharedId, original);
  await b.state.sync.tick();
  await a.state.bind(local.sharedId, root);
  await a.state.sync.tick();
  await a.state.bind(second.sharedId, root);
  await b.state.bind(target.sharedId, b.root);
  const fresh = { ...chat, id: 'new' };
  b.state.captureThread(fresh);
  await a.state.sync.tick();
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    if (method === 'state-push') b.state.captureThread({ ...fresh, updatedAt: 2, preview: 'New reply' });
    return call(method, args);
  };
  await b.state.sync.tick();
  b.shared.bridge.call = call;
  await b.state.sync.tick();
  b.restart();
  assert.equal(b.state.threadBinding(fresh.id).root, b.root);
  const row = b.state.catalog('thread', fresh.id);
  assert.deepEqual([row.project, row.preview], [second.sharedId, 'New reply']);
  assert.equal(b.state.binding(target.sharedId).root, original);
});

test('a competing merge keeps the server destination after reopening the native chat', async t => {
  const { a, b, target, second, local, chat } = await mergeFixture(t);
  const root = path.join(a.root, 'source');
  fs.mkdirSync(root);
  await a.state.bind(local.sharedId, root);
  await a.state.sync.tick();
  await a.state.bind(second.sharedId, root);
  await b.state.bind(target.sharedId, b.root);
  await b.state.bind(target.sharedId, b.root);
  b.restart();
  assert.equal((await b.state.bind(target.sharedId, b.root)).id, local.id);
  await a.state.sync.tick(); await b.state.sync.tick();
  b.restart();
  assert.equal(b.state.threadBinding(chat.id).root, b.root);
  assert.equal(b.state.projectId(local.id), second.sharedId);
  b.state.captureThread(chat);
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.catalog('thread', chat.id).project, second.sharedId);
});

test('a queued preview follows the winning project without overwriting a peer edit', async t => {
  const { a, b, target, second, local, chat } = await mergeFixture(t);
  const root = path.join(a.root, 'source');
  fs.mkdirSync(root);
  await a.state.bind(local.sharedId, root);
  const other = { ...chat, id: 'edited' };
  b.state.captureThread(other);
  await b.state.sync.tick(); await a.state.sync.tick();
  await a.state.bind(second.sharedId, root);
  await b.state.bind(target.sharedId, b.root);
  b.state.captureThread({ ...chat, updatedAt: 2, preview: 'New reply' });
  b.state.captureThread({ ...other, updatedAt: 2, preview: 'Local reply' });
  a.state.captureThreadName(other.id, 'Peer title');
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.threadBinding(chat.id).root, b.root);
  await b.state.sync.tick(); await a.state.sync.tick();
  const row = a.state.catalog('thread', chat.id);
  assert.deepEqual([row.project, row.preview], [second.sharedId, 'New reply']);
  assert.equal(a.state.catalog('thread', other.id).name, 'Peer title');
});

test('a new chat in a merged native group stays listed offline in the destination', async t => {
  const { a, b, local, second, chat } = await mergeFixture(t);
  const root = path.join(a.root, 'source');
  fs.mkdirSync(root);
  const native = await a.state.bind(local.sharedId, root);
  await a.state.sync.tick();
  await b.state.bind(second.sharedId, b.root);
  await b.state.sync.tick(); await a.state.sync.tick();
  const fresh = { ...chat, id: 'fresh', projectId: native.id, cwd: root };
  const context = { listRefresh: 'offline' };
  a.connection.call = async (method, params) => ({ data: params.projectId === native.id ? [fresh] : [], nextCursor: null });
  const old = await a.state.threadPage({ projectId: native.id }, context);
  assert.equal(old.data.some(row => row.id === fresh.id), false);
  const page = await a.state.threadPage({ projectId: second.id }, context);
  assert.equal(page.data.find(row => row.id === fresh.id)?.cwd, path.dirname(a.root));
  a.restart();
  assert.equal(a.state.threadBinding(fresh.id).root, path.dirname(a.root));
  assert.equal(a.state.threads([], second.id).filter(row => row.id === fresh.id).length, 1);
  a.state.archive(fresh.id);
  assert.equal(a.state.threads([], second.id).some(row => row.id === fresh.id), false);
});

test('a preview written during a redirected merge reaches the final project', async t => {
  const { a, b, target, second, chat } = await mergeFixture(t);
  a.state.captureProject(target);
  await b.state.bind(target.sharedId, b.root);
  await a.state.bind(second.sharedId, a.root);
  await a.state.sync.tick();
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    if (method === 'state-push') b.state.captureThread({ ...chat, updatedAt: 2, preview: 'New reply' });
    return call(method, args);
  };
  await b.state.sync.tick();
  b.shared.bridge.call = call;
  b.restart();
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(b.state.sync.pending(), false);
  const row = a.state.catalog('thread', chat.id);
  assert.deepEqual([row.project, row.preview], [second.sharedId, 'New reply']);
});

test('a concurrent merge of the destination keeps the chosen local folder', async t => {
  const { a, b, target, second, local, chat } = await mergeFixture(t);
  a.state.captureProject(target);
  await b.state.bind(target.sharedId, b.root);
  await a.state.bind(second.sharedId, a.root);
  await a.state.sync.tick();
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    if (method === 'state-pull') throw new Error('Connection lost');
    return call(method, args);
  };
  await assert.rejects(b.state.sync.tick(), /Connection lost/);
  b.restart();
  assert.equal(b.state.threadBinding(chat.id).root, b.root);
  b.shared.bridge.call = call;
  await b.state.sync.tick();
  assert.equal(b.state.threadBinding(chat.id).root, b.root);
  b.restart();
  assert.equal(b.state.catalog('thread', chat.id).project, second.sharedId);
  assert.equal(b.state.threadBinding(chat.id).root, b.root);
  assert.equal(b.state.projectId(local.id), second.sharedId);
  assert.equal(b.state.captureProject(local).sharedId, second.sharedId);
});

test('startup repairs a cached folder left behind by a peer merge', async t => {
  const { a, b, target, local, chat } = await mergeFixture(t);
  const oldBindings = structuredClone(b.state.sync.state.bindings);
  const source = await a.state.bind(local.sharedId, path.dirname(path.dirname(a.root)));
  await a.state.bind(target.sharedId, source.roots[0].path);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.threadBinding(chat.id).root, b.root);
  b.state.sync.state.bindings = oldBindings;
  b.state.sync.save();
  b.restart();
  assert.equal(b.state.binding(target.sharedId).root, b.root);
  assert.equal(b.state.binding(local.sharedId), undefined);
  assert.equal(b.state.threadBinding(chat.id).root, b.root);
});

test('a preview captured after mapping survives the project merge', async t => {
  const { a, b, target, chat } = await mergeFixture(t);
  await b.state.bind(target.sharedId, b.root);
  b.state.captureThread({ ...chat, updatedAt: 2, preview: 'New message' });
  await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
  const row = a.state.catalog('thread', chat.id);
  assert.deepEqual([row.project, row.preview], [target.sharedId, 'New message']);
});

test('a preview captured during a merge survives a restart, including after a failed pull', async t => {
  for (const interrupted of [false, true]) await t.test(interrupted ? 'failed pull' : 'successful pull', async t => {
    const { a, b, target, chat } = await mergeFixture(t);
    await b.state.bind(target.sharedId, b.root);
    const call = b.shared.bridge.call;
    b.shared.bridge.call = async (method, args) => {
      if (method === 'state-push') b.state.captureThread({ ...chat, updatedAt: 2, preview: 'During merge' });
      if (interrupted && method === 'state-pull') throw new Error('Connection lost');
      return call(method, args);
    };
    if (interrupted) await assert.rejects(b.state.sync.tick(), /Connection lost/);
    else await b.state.sync.tick();
    b.shared.bridge.call = call;
    b.restart();
    await b.state.sync.tick(); await b.state.sync.tick(); await a.state.sync.tick();
    assert.equal(b.state.sync.pending(), false);
    const row = a.state.catalog('thread', chat.id);
    assert.deepEqual([row.project, row.preview], [target.sharedId, 'During merge']);
  });
});

test('a project merge keeps local sending available after an interrupted pull and restart', async t => {
  const { b, target, second, local, chat } = await mergeFixture(t);
  await b.state.bind(target.sharedId, b.root);
  await b.state.bind(second.sharedId, b.root);
  const call = b.shared.bridge.call;
  b.shared.bridge.call = async (method, args) => {
    if (method === 'state-pull') throw new Error('Connection lost');
    return call(method, args);
  };
  await assert.rejects(b.state.sync.tick(), /Connection lost/);
  b.restart();
  assert.equal(b.state.catalog('project', local.sharedId), null);
  assert.equal(b.state.threadBinding(chat.id).root, b.root);
  await assert.rejects(b.state.sync.tick(), /Connection lost/);
  b.restart();
  assert.equal(b.state.threadBinding(chat.id).id, second.sharedId);
  b.shared.bridge.call = call;
  await b.state.sync.tick();
  assert.equal(b.state.catalog('thread', chat.id).project, second.sharedId);
  assert.equal(b.state.binding(local.sharedId), undefined);
});

test('a project merge retains its folder if a peer edit moves a chat past an interrupted page', async t => {
  const { a, b, target, local, chat } = await mergeFixture(t);
  await b.state.bind(target.sharedId, b.root);
  const call = b.shared.bridge.call;
  let first = true;
  b.shared.bridge.call = async (method, args) => {
    if (method !== 'state-pull') return call(method, args);
    if (!first) throw new Error('Second page failed');
    first = false;
    a.state.captureThreadName(chat.id, 'Peer rename');
    await a.state.sync.tick();
    const page = await call(method, args);
    const entries = page.entries.filter(entry => entry.id !== chat.id);
    return { entries, cursor: entries.at(-1).revision, more: true };
  };
  await assert.rejects(b.state.sync.tick(), /Second page failed/);
  b.restart();
  assert.equal(b.state.threadBinding(chat.id).root, b.root);
  b.shared.bridge.call = call;
  await b.state.sync.tick();
  assert.equal(b.state.catalog('thread', chat.id).name, 'Peer rename');
  assert.equal(b.state.binding(local.sharedId), undefined);
});

test('chained project merges wait for the first move and keep the final folder usable', async t => {
  const { b, target, second, local, chat } = await mergeFixture(t);
  b.state.captureThread({ ...chat, updatedAt: 2, preview: 'Pending preview' });
  await b.state.bind(target.sharedId, b.root);
  await b.state.bind(second.sharedId, b.root);
  b.restart();
  for (let i = 0; i < 3; i++) {
    assert.equal(b.state.threadBinding(chat.id).id, second.sharedId);
    await b.state.sync.tick();
  }
  assert.equal(b.state.sync.pending(), false);
  assert.equal(b.state.catalog('project', local.sharedId), null);
  const row = b.state.catalog('thread', chat.id);
  assert.deepEqual([row.project, row.preview], [second.sharedId, 'Pending preview']);
});

test('a chat created offline follows project merges on another computer', async t => {
  const { a, b, target, local, chat, second } = await mergeFixture(t);
  const root = path.join(a.root, 'offline');
  fs.mkdirSync(root);
  const native = await a.state.bind(local.sharedId, root);
  await a.state.sync.tick();
  const offline = { ...chat, id: 'offline', projectId: native.id, cwd: root };
  a.state.captureThread(offline);
  await b.state.bind(target.sharedId, b.root);
  await b.state.bind(second.sharedId, b.root);
  await b.state.sync.tick(); await b.state.sync.tick();
  a.restart();
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.catalog('thread', offline.id).project, second.sharedId);
  assert.equal(b.state.threadBinding(offline.id).root, b.root);
  a.state.captureThread(offline);
  assert.equal(a.state.sync.pending(), false);
  a.connection.call = async (method, params) => ({ data: !params.projectId || params.projectId === native.id ? [offline] : [], nextCursor: null });
  const oldPage = await a.state.threadPage({ projectId: native.id });
  const newPage = await a.state.threadPage({ projectId: second.id });
  assert.equal(oldPage.data.some(row => row.id === offline.id), false);
  const folder = a.state.threadBinding(offline.id).root;
  assert.equal(folder, path.dirname(a.root));
  assert.equal(newPage.data.find(row => row.id === offline.id).cwd, folder);
  const global = await a.state.threadPage({});
  for (const rows of [global.data, a.state.threads([offline])]) {
    const shown = rows.find(row => row.id === offline.id);
    assert.deepEqual([shown.projectId, shown.cwd], [second.id, folder]);
  }
  assert.equal(a.state.sync.pending(), false);
});

test('remapping a shared project uses a root-specific create key and never reuses the old native folder', async t => {
  const { a, b } = fixture(t);
  const shared = a.state.captureProject({ id: 'native-project-0', provider: 'codex', name: 'Shared project', roots: [{ path: a.root }] });
  a.state.captureThread({ id: 'shared-chat', name: 'Shared chat', cwd: a.root, projectId: shared.id });
  await a.state.tick(); await b.state.tick();
  const first = await b.state.bind(shared.sharedId, b.root);
  const other = path.join(path.dirname(b.root), 'remapped project'); fs.mkdirSync(other);
  const second = await b.state.bind(shared.sharedId, other);
  assert.notEqual(second.id, first.id); assert.equal(second.roots[0].path, other);
  assert.equal(b.state.threadBinding('shared-chat').root, other); assert.equal(a.state.threadBinding('shared-chat').root, a.root);
  const creates = b.calls.filter(call => call.method === 'project/create');
  assert.equal(creates.length, 2); assert.notEqual(creates[0].params.idempotencyKey, creates[1].params.idempotencyKey);
  assert.equal(creates[1].params.idempotencyKey, hash(JSON.stringify([shared.sharedId, other])));
  assert.equal((await b.state.bind(shared.sharedId, other)).id, second.id);
  assert.equal(b.calls.filter(call => call.method === 'project/create').length, 2);
});

test('switching back to a machine hydrates cached pins and drafts even without newer server revisions', async t => {
  const { a, b } = fixture(t), localOptions = b.options;
  const targetA = { machine, kind: 'composer', cwd: a.root, threadId: 'cached-chat', projectId: null };
  a.pins.set(a.options, 'cached-chat', true);
  a.drafts.save(targetA, { text: 'Cached shared draft', images: [], effort: 'high' });
  await a.state.tick();
  b.switchMachine('access:other-host:22', { mode: 'ssh', host: 'other-host', port: 22 });
  await b.state.tick();
  const cursor = b.state.sync.state.cursor;
  assert.ok(cursor > 0); assert.deepEqual(b.pins.get(localOptions), []); assert.deepEqual(b.drafts.list(), []);
  const targetB = { ...targetA, cwd: b.root };
  b.drafts.save(targetB, { text: 'Existing local context', images: [] });
  b.switchMachine(machine, localOptions); await b.state.tick();
  assert.equal(b.state.sync.state.cursor, cursor);
  assert.deepEqual(b.pins.get(localOptions), ['cached-chat']);
  assert.equal(b.drafts.read(targetB).text, 'Cached shared draft');
  assert.equal(b.drafts.read(targetB).target.cwd, b.root);
  assert.deepEqual(b.calls, []);
});

test('cached hydration reconciles changed preferences once and scans draft tombstones only once', async t => {
  const { a } = fixture(t), { state, preferences, drafts } = a;
  const sync = state.sync; sync.load();
  let revision = 0;
  function remember(kind, id, value) {
    const key = stateKey(kind, machine, id);
    sync.state.entries[key] = { key, kind, machine, id, value, revision: ++revision };
  }
  preferences.update({ conversationState: { machine, unread: ['old'], completions: { old: 'failed' } } });
  preferences.update({ conversationNote: { machine, threadId: 'local-note', text: 'Local pending note' } });
  remember('unread', 'old', false); remember('unread', 'new', true);
  remember('completion', 'old', null); remember('completion', 'new', 'completed');
  remember('note', 'local-note', 'Older remote note');
  sync.capture('note', machine, 'local-note', 'Local pending note');
  remember('note', 'remote-note', 'Remote note');
  const keep = { machine, kind: 'composer', cwd: a.root, threadId: 'keep-draft' };
  const clear = { ...keep, threadId: 'clear-draft' };
  drafts.save(keep, { text: 'Keep me', images: [] });
  drafts.save(clear, { text: 'Clear me', images: [] });
  for (let index = 0; index < 25; index++) remember('draft', JSON.stringify(['composer', `absent-${index}`, null]), null);
  remember('draft', state.draftIdentity(clear).id, null);
  remember('draft', state.draftIdentity(keep).id, null);
  state.captureDraft(keep);
  let writes = 0, scans = 0;
  const write = preferences.write.bind(preferences), list = drafts.list.bind(drafts);
  preferences.write = (...args) => { writes++; return write(...args); };
  drafts.list = () => { scans++; return list(); };
  await sync.hydrate();
  assert.equal(writes, 1); assert.equal(scans, 1);
  const saved = preferences.read();
  assert.deepEqual(saved.conversationStates[machine], { unread: ['new'], completions: { new: 'completed' } });
  assert.deepEqual(saved.conversationNotes[machine], { 'local-note': 'Local pending note', 'remote-note': 'Remote note' });
  assert.equal(drafts.read(clear), null); assert.equal(drafts.read(keep).text, 'Keep me');
  await sync.hydrate();
  assert.equal(writes, 1); assert.equal(scans, 2);
});

test('cached hydration retains all merged bookmarks and valid metadata despite an invalid entry', async t => {
  const { a } = fixture(t), { state, preferences } = a;
  const sync = state.sync; sync.load();
  let revision = 0;
  function remember(kind, id, value) {
    const key = stateKey(kind, machine, id);
    sync.state.entries[key] = { key, kind, machine, id, value, revision: ++revision };
    return key;
  }
  remember('note', 'first-note', 'First shared note');
  const invalid = remember('note', 'x'.repeat(201), 'Invalid local note identity');
  remember('unread', 'valid-thread', true);
  for (let i = 0; i < 51; i++) remember('messagePin', JSON.stringify(['merged-thread', `pin-${i}`]), { turnId: 'turn', preview: 'Shared bookmark', pinOrder: i });
  remember('note', 'last-note', 'Last shared note');
  let writes = 0, checkpoints = 0;
  const write = preferences.write.bind(preferences), checkpoint = sync.saveAsync.bind(sync);
  preferences.write = (...args) => { writes++; return write(...args); };
  sync.saveAsync = (...args) => { checkpoints++; return checkpoint(...args); };
  await sync.hydrate();
  assert.deepEqual(preferences.read().messagePins[machine]['merged-thread'].length, 51);
  assert.deepEqual(preferences.read().conversationNotes[machine], { 'first-note': 'First shared note', 'last-note': 'Last shared note' });
  assert.deepEqual(preferences.read().conversationStates[machine].unread, ['valid-thread']);
  assert.equal(sync.queueErrors().length, 1);
  assert.equal(sync.queueErrors()[0].key, invalid);
  assert.match(sync.queueErrors()[0].message, /Invalid conversation note/);
  assert.equal(writes, 1); assert.equal(checkpoints, 1);
  await sync.hydrate();
  assert.equal(writes, 1); assert.equal(checkpoints, 1);
  a.restart();
  assert.equal(a.state.sync.queueErrors()[0].key, invalid);
});

test('a failed preference batch keeps remote values unobserved until a durable local apply', async t => {
  const { a, b } = fixture(t), { preferences } = b;
  const threadId = 'failed-note', key = stateKey('note', machine, threadId), unseen = stateKey('note', machine, 'unseen');
  const savedKey = stateKey('note', machine, 'saved');
  a.state.sync.capture('note', machine, 'saved', 'Already applied');
  await a.state.sync.tick(); await b.state.sync.tick();
  const savedRevision = b.state.sync.state.entries[savedKey].revision;
  a.state.sync.capture('note', machine, threadId, 'Remote note');
  await a.state.sync.tick();
  const write = preferences.write.bind(preferences);
  preferences.write = () => { throw new Error('Disk full'); };
  await b.state.sync.tick();
  assert.equal(b.state.sync.queueErrors()[0].key, key);
  const sync = b.state.sync;
  sync.state.entries[unseen] = { key: unseen, kind: 'note', machine, id: 'unseen', revision: 123, value: 'Another remote note' };
  await sync.hydrate();
  assert.deepEqual(new Set(sync.queueErrors().map(error => error.key)), new Set([key, unseen]));
  assert.deepEqual(preferences.read().conversationNotes?.[machine], { saved: 'Already applied' });
  assert.equal(sync.state.entries[savedKey].revision, savedRevision);
  b.restart();
  assert.deepEqual(new Set(b.state.sync.queueErrors().map(error => error.key)), new Set([key, unseen]));
  preferences.write = write;
  preferences.update({ conversationNote: { machine, threadId: 'saved', text: 'Updated saved note' } });
  b.state.sync.capture('note', machine, 'saved', 'Updated saved note');
  assert.equal(b.state.sync.state.pending.find(op => op.key === savedKey).base, savedRevision);
  preferences.update({ conversationNote: { machine, threadId, text: 'Local edit' } });
  b.state.sync.capture('note', machine, threadId, 'Local edit');
  assert.equal(b.state.sync.state.pending.find(op => op.key === key).base, 0);
  await b.state.sync.tick();
  assert.equal(b.state.sync.conflicts().length, 1);
  assert.equal(b.state.sync.conflicts()[0].remote.value, 'Remote note');
});

test('inbound errors outlive an older checkpoint during hydration, close or destination change', async t => {
  for (const outcome of ['hydrate', 'close', 'switch']) await t.test(outcome, async t => {
    const { a } = fixture(t), { state } = a, sync = state.sync;
    sync.load();
    const invalid = 'x'.repeat(201), key = stateKey('note', machine, invalid);
    sync.state.entries[key] = { key, kind: 'note', machine, id: invalid, revision: 1, value: 'Unapplied note' };
    const target = { machine, kind: 'composer', threadId: 'slow-draft', cwd: '' };
    const id = state.draftIdentity(target).id, draftKey = stateKey('draft', machine, id);
    sync.state.entries[draftKey] = { key: draftKey, kind: 'draft', machine, id, revision: 2, value: { target, text: 'Remote draft', images: [] } };
    let release;
    sync.images = () => new Promise(resolve => { release = resolve; });
    const previousSave = sync.saveAsync(), file = sync.file;
    const hydration = sync.hydrate();
    assert.ok(release);
    assert.equal(sync.queueErrors()[0].key, key);
    await previousSave;
    assert.equal(sync.dirty, true);
    if (outcome === 'hydrate') {
      release([]);
      await hydration;
    } else {
      const interrupted = assert.rejects(hydration, { code: 'SYNC_DESTINATION_CHANGED' });
      if (outcome === 'close') sync.close();
      else { a.shared.key = 'another-server:/shared'; sync.load(); }
      release([]);
      await interrupted;
    }
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).applyErrors[key].revision, 1);
  });
});

test('hydration removes overflow pins explicitly unpinned by a pending local edit', async t => {
  const { a } = fixture(t), { state, preferences } = a, sync = state.sync;
  sync.load();
  const threadId = 'merged-pins';
  for (let index = 0; index < 52; index++) {
    const itemId = `pin-${index}`, id = JSON.stringify([threadId, itemId]), key = stateKey('messagePin', machine, id);
    const value = { itemId, turnId: 'turn', preview: itemId, pinOrder: index };
    preferences.update({ messagePin: { ...value, machine, threadId, pinned: true } }, { fromSync: true });
    sync.state.entries[key] = { key, kind: 'messagePin', machine, id, revision: index + 1, value };
  }
  const remove = JSON.stringify([threadId, 'pin-0']), repin = JSON.stringify([threadId, 'pin-1']);
  sync.capture('messagePin', machine, remove, null);
  sync.capture('messagePin', machine, repin, null);
  const earlier = sync.state.pending.at(-1); earlier.sent = true;
  sync.capture('messagePin', machine, repin, sync.state.entries[earlier.key].value);
  const legacyId = 'legacy:bookmark', legacyKey = stateKey('messagePin', machine, legacyId);
  sync.state.entries[legacyKey] = { key: legacyKey, kind: 'messagePin', machine, id: legacyId, revision: 123, value: { itemId: 'bookmark', turnId: 'turn', preview: 'Legacy' } };
  sync.capture('messagePin', machine, legacyId, null);
  const pending = structuredClone(sync.state.pending);
  await sync.hydrate();
  const pins = preferences.read().messagePins[machine][threadId];
  assert.equal(pins.length, 51);
  assert.ok(!pins.some(pin => pin.itemId === 'pin-0'));
  assert.ok(pins.some(pin => pin.itemId === 'pin-1'));
  assert.deepEqual(sync.state.pending, pending);
  assert.equal(sync.state.entries[stateKey('messagePin', machine, remove)].value.itemId, 'pin-0');
});

test('pending bookmark deletions are repaired locally without a connection or enabled sync', async t => {
  for (const mode of ['disabled', 'offline', 'preferences']) await t.test(mode, async t => {
    const { a } = fixture(t), { preferences } = a, sync = a.state.sync;
    const threadId = 'offline-pins';
    sync.load();
    for (let index = 0; index < 51; index++) {
      const itemId = `pin-${index}`, id = JSON.stringify([threadId, itemId]), key = stateKey('messagePin', machine, id);
      const value = { itemId, turnId: 'turn', preview: itemId, pinOrder: index };
      preferences.update({ messagePin: { ...value, machine, threadId, pinned: true } }, { fromSync: true });
      sync.state.entries[key] = { key, kind: 'messagePin', machine, id, revision: index + 1, value };
    }
    sync.capture('messagePin', machine, JSON.stringify([threadId, 'pin-0']), null);
    sync.save(); a.restart();
    a.shared.enabled = mode !== 'disabled'; a.connection.ready = false;
    if (mode === 'preferences') assert.equal(a.state.visiblePreferences().messagePins[machine][threadId].length, 50);
    else await a.state.tick();
    assert.equal(preferences.read().messagePins[machine][threadId].length, 50);
    assert.ok(!preferences.read().messagePins[machine][threadId].some(pin => pin.itemId === 'pin-0'));
    assert.deepEqual(a.bridgeCalls, []);
  });
});

test('cached bookmark deletions repair old overflow offline and respect newer local edits', async t => {
  const { a } = fixture(t), { preferences } = a, sync = a.state.sync, threadId = 'overflow';
  const pins = Array.from({ length: 52 }, (_, index) => ({ itemId: `pin-${index}`, turnId: 'turn', preview: `pin-${index}`, pinOrder: index }));
  preferences.write({ ...preferences.read(), messagePins: { [machine]: { [threadId]: pins } } });
  sync.load();
  const [deleted, repinned, uploadFailed] = pins.map(pin => {
    const id = JSON.stringify([threadId, pin.itemId]);
    return { key: stateKey('messagePin', machine, id), kind: 'messagePin', machine, id, revision: pin.pinOrder + 1, value: pin };
  });
  sync.state.entries[deleted.key] = { ...deleted, value: null };
  sync.save(); a.restart();
  a.shared.enabled = false; a.connection.ready = false;
  await a.state.tick();
  assert.equal(preferences.read().messagePins[machine][threadId].length, 51);
  assert.ok(!preferences.read().messagePins[machine][threadId].some(pin => pin.itemId === deleted.value.itemId));
  const restarted = a.state.sync;
  restarted.state.entries[repinned.key] = { ...repinned, value: null };
  restarted.state.entries[uploadFailed.key] = uploadFailed;
  restarted.capture('messagePin', machine, repinned.id, repinned.value);
  restarted.capture('messagePin', machine, uploadFailed.id, null);
  const pending = restarted.state.pending.at(-1);
  Object.assign(pending, { error: 'Server disk full', retryable: true, retryAt: Date.now() + 60000 });
  restarted.save(); a.restart();
  const visible = a.state.visiblePreferences().messagePins[machine][threadId];
  assert.ok(visible.some(pin => pin.itemId === repinned.value.itemId));
  assert.ok(!visible.some(pin => pin.itemId === uploadFailed.value.itemId));
  assert.equal(visible.length, 50);
  assert.deepEqual(a.bridgeCalls, []);
});

test('a saved bookmark survives an outbox write failure and is delivered after restarting offline', async t => {
  const { a, b } = fixture(t), threadId = 'repin-after-failure', itemId = 'message', id = JSON.stringify([threadId, itemId]);
  const pin = { machine, threadId, itemId, turnId: 'turn', preview: 'Bookmark', pinned: true };
  const first = a.preferences.update({ messagePin: pin }).messagePins[machine][threadId][0];
  a.state.sync.capture('messagePin', machine, id, first);
  await a.state.sync.tick(); await b.state.sync.tick();
  a.state.sync.capture('messagePin', machine, id, null);
  await a.state.sync.tick(); await b.state.sync.tick();
  b.shared.enabled = false;
  const saved = b.preferences.update({ messagePin: pin }, { messagePinNamespace: b.shared.key });
  const newPin = saved.messagePins[machine][threadId][0];
  const operationId = saved.messagePinChanges[stateKey('messagePin', machine, id)].opId;
  const outbox = b.state.sync.file + '.outbox', rename = fs.renameSync;
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === outbox) throw new Error('Disk full writing outbox');
    return rename(from, to);
  });
  assert.deepEqual(b.state.visiblePreferences(saved).messagePins[machine][threadId], [newPin]);
  assert.equal(b.state.sync.state.pending.length, 0);
  assert.equal(b.preferences.read().messagePinChanges[stateKey('messagePin', machine, id)].opId, operationId);
  b.restart();
  assert.deepEqual(b.state.visiblePreferences().messagePins[machine][threadId], [newPin]);
  failure.mock.restore();
  await b.state.tick();
  assert.equal(b.state.sync.state.pending[0].opId, operationId);
  assert.equal(b.preferences.read().messagePinChanges, undefined);
  b.shared.enabled = true; await b.state.sync.tick(); await a.state.sync.tick();
  assert.deepEqual(a.preferences.read().messagePins[machine][threadId], [newPin]);
});

test('a bookmark synced to another server survives an older cached deletion while offline and during hydration', async t => {
  const { a, b } = fixture(t), threadId = 'server-switch-pin', itemId = 'message', id = JSON.stringify([threadId, itemId]);
  const pin = { machine, threadId, itemId, turnId: 'turn', preview: 'Bookmark', pinned: true };
  a.state.sync.capture('messagePin', machine, id, { itemId, turnId: 'turn', preview: 'Old' });
  await a.state.sync.tick(); await b.state.sync.tick();
  a.state.sync.capture('messagePin', machine, id, null);
  await a.state.sync.tick(); await b.state.sync.tick();
  const originalServer = b.shared.key;
  b.shared.key = 'fixture-server:/replacement';
  const saved = b.preferences.update({ messagePin: pin }, { messagePinNamespace: b.shared.key });
  const newPin = saved.messagePins[machine][threadId][0];
  b.state.visiblePreferences(saved);
  await b.state.sync.tick();
  assert.equal(b.state.sync.pending(), false);
  b.shared.key = originalServer; b.shared.enabled = false;
  assert.deepEqual(b.state.visiblePreferences().messagePins[machine][threadId], [newPin]);
  assert.deepEqual(b.preferences.read().messagePins[machine][threadId], [newPin]);
  b.shared.enabled = true; await b.state.sync.hydrate();
  assert.deepEqual(b.preferences.read().messagePins[machine][threadId], [newPin]);
});

test('cross-server bookmarks remain safe after merging enough pins to put them in overflow', async t => {
  for (const legacy of [false, true]) await t.test(legacy ? 'older cache without source records' : 'recorded source', async t => {
    const { a, b } = fixture(t), threadId = 'server-switch-overflow', itemId = 'local-pin', id = JSON.stringify([threadId, itemId]), key = stateKey('messagePin', machine, id);
    a.state.sync.capture('messagePin', machine, id, { itemId, turnId: 'turn', preview: 'Old' });
    await a.state.sync.tick(); await b.state.sync.tick();
    a.state.sync.capture('messagePin', machine, id, null);
    await a.state.sync.tick(); await b.state.sync.tick();
    const originalServer = b.shared.key, otherServer = 'fixture-server:/replacement';
    b.shared.key = otherServer;
    const saved = b.preferences.update({ messagePin: { machine, threadId, itemId, turnId: 'turn', preview: 'New pin', pinned: true } }, { messagePinNamespace: otherServer });
    const local = saved.messagePins[machine][threadId][0];
    b.state.visiblePreferences(saved); await b.state.sync.tick();
    a.shared.key = otherServer;
    for (let index = 1; index <= 51; index++) {
      const itemId = `peer-${index}`;
      a.state.sync.capture('messagePin', machine, JSON.stringify([threadId, itemId]), { itemId, turnId: 'turn', preview: itemId, pinOrder: local.pinOrder + index });
    }
    await a.state.sync.tick(); await a.state.sync.tick(); await b.state.sync.tick();
    const stored = b.preferences.readDisk();
    assert.ok(stored.messagePinOverflow[machine][threadId].some(pin => pin.itemId === itemId));
    if (legacy) { delete stored.messagePinSources; fs.writeFileSync(b.preferences.file, JSON.stringify(stored)); }
    b.restart(); b.shared.key = originalServer; b.shared.enabled = false;
    const visible = b.state.visiblePreferences();
    assert.equal(visible.messagePins[machine][threadId].length, 52);
    assert.ok(visible.messagePins[machine][threadId].some(pin => pin.itemId === itemId));
    assert.equal(b.preferences.read().messagePinSources[key].namespace, hash(otherServer));
  });
});

test('a failed deletion from one server cannot erase a newer bookmark from another during recovery', async t => {
  for (const mode of ['hydrate', 'retry']) await t.test(mode, async t => {
    const { a, b } = fixture(t), threadId = 'foreign-failed-delete', itemId = 'pin', id = JSON.stringify([threadId, itemId]), key = stateKey('messagePin', machine, id);
    const pin = { machine, threadId, itemId, turnId: 'turn', preview: 'New bookmark', pinned: true };
    a.state.sync.capture('messagePin', machine, id, { itemId, turnId: 'turn', preview: 'Old bookmark' });
    await a.state.sync.tick(); await b.state.sync.tick();
    const failure = t.mock.method(b.preferences, 'write', () => { throw new Error('Disk full'); });
    a.state.sync.capture('messagePin', machine, id, null);
    await a.state.sync.tick(); await b.state.sync.tick();
    assert.equal(b.state.sync.queueErrors()[0].key, key);
    failure.mock.restore();
    const original = b.shared.key, other = 'fixture-server:/other';
    b.shared.key = other;
    b.state.visiblePreferences(b.preferences.update({ messagePin: { ...pin, pinned: false } }, { messagePinNamespace: other }));
    const saved = b.state.visiblePreferences(b.preferences.update({ messagePin: pin }, { messagePinNamespace: other }));
    const newer = saved.messagePins[machine][threadId][0];
    await b.state.sync.tick();
    b.restart(); b.shared.key = original; b.shared.enabled = false;
    assert.deepEqual(b.state.visiblePreferences().messagePins[machine][threadId], [newer]);
    b.shared.enabled = true;
    if (mode === 'hydrate') await b.state.sync.hydrate();
    else { b.state.sync.retry(key); await b.state.sync.tick(); }
    assert.deepEqual(b.preferences.read().messagePins[machine][threadId], [newer]);
    assert.equal(b.preferences.read().messagePinSources[key].namespace, hash(other));
    assert.deepEqual(b.state.sync.queueErrors(), []);
    assert.equal(b.state.sync.state.entries[key].value, null);
    a.state.sync.capture('messagePin', machine, id, { itemId, turnId: 'turn', preview: 'Different pin on the original server', pinId: 'original-server-repin' });
    await a.state.sync.tick(); await b.state.sync.tick();
    a.state.sync.capture('messagePin', machine, id, null);
    await a.state.sync.tick(); await b.state.sync.tick();
    assert.deepEqual(b.preferences.read().messagePins[machine][threadId], [newer]);
    assert.equal(b.preferences.read().messagePinSources[key].namespace, hash(other));
  });
});

test('legacy source matching preserves enriched local identities when peer bookmarks omit IDs and order', async t => {
  const { a, b } = fixture(t), threadId = 'legacy-foreign-pin', itemId = 'pin', id = JSON.stringify([threadId, itemId]), key = stateKey('messagePin', machine, id);
  const legacy = { itemId, turnId: 'turn', preview: 'Legacy bookmark' };
  a.state.sync.capture('messagePin', machine, id, legacy);
  await a.state.sync.tick(); await b.state.sync.tick();
  a.state.sync.capture('messagePin', machine, id, null);
  await a.state.sync.tick(); await b.state.sync.tick();
  const original = b.shared.key, other = 'fixture-server:/legacy';
  // An older local client enriched the bookmark before receiving the rankless peer record.
  const local = b.preferences.update({ messagePin: { ...legacy, machine, threadId, pinned: true } }).messagePins[machine][threadId][0];
  a.shared.key = other; b.shared.key = other;
  a.state.sync.capture('messagePin', machine, id, legacy);
  for (let index = 1; index <= 51; index++) {
    const itemId = `peer-${index}`;
    a.state.sync.capture('messagePin', machine, JSON.stringify([threadId, itemId]), { itemId, turnId: 'turn', preview: itemId, pinOrder: local.pinOrder + index });
  }
  await a.state.sync.tick(); await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual(b.state.sync.state.entries[key].value, legacy);
  const disk = b.preferences.readDisk();
  assert.ok(disk.messagePinOverflow[machine][threadId].some(pin => pin.pinId === local.pinId));
  delete disk.messagePinSources; fs.writeFileSync(b.preferences.file, JSON.stringify(disk));
  b.restart(); b.shared.key = original; b.shared.enabled = false;
  const visible = b.state.visiblePreferences();
  assert.ok(visible.messagePins[machine][threadId].some(pin => pin.pinId === local.pinId));
  assert.equal(b.preferences.read().messagePinSources[key].namespace, hash(other));
});

test('a matching applied bookmark on the active server wins over an older mirror without provenance', async t => {
  for (const mode of ['hydrated', 'live deletion', 'retry']) await t.test(mode, async t => {
    const { a, b } = fixture(t), threadId = 'mirrored-legacy-pin', itemId = 'pin', id = JSON.stringify([threadId, itemId]), key = stateKey('messagePin', machine, id);
    const pin = { itemId, turnId: 'turn', preview: 'Mirrored bookmark', pinId: 'same-generation', pinOrder: 10 };
    const active = b.shared.key, other = 'fixture-server:/mirror';
    a.state.sync.capture('messagePin', machine, id, pin);
    await a.state.sync.tick(); await b.state.sync.tick();
    b.shared.key = other;
    b.state.sync.capture('messagePin', machine, id, pin); await b.state.sync.tick();
    const stored = b.preferences.readDisk(); delete stored.messagePinSources;
    fs.writeFileSync(b.preferences.file, JSON.stringify(stored));
    b.restart(); b.shared.key = active;
    if (mode === 'hydrated') {
      await b.state.sync.hydrate();
      assert.equal(b.preferences.read().messagePinSources[key].namespace, hash(active));
    }
    a.state.sync.capture('messagePin', machine, id, null);
    const failure = mode === 'retry' && t.mock.method(b.preferences, 'write', () => { throw new Error('Disk full'); });
    await a.state.sync.tick(); await b.state.sync.tick();
    if (failure) {
      assert.equal(b.state.sync.queueErrors()[0].key, key);
      failure.mock.restore(); b.state.sync.retry(key); await b.state.sync.tick();
    }
    assert.equal(b.preferences.read().messagePins?.[machine]?.[threadId], undefined);
    assert.deepEqual(b.state.sync.queueErrors(), []);
  });
});

test('an active legacy record cannot claim a newer foreign bookmark with its own generation', async t => {
  const { a, b } = fixture(t), threadId = 'ambiguous-legacy-pin', itemId = 'pin', id = JSON.stringify([threadId, itemId]), key = stateKey('messagePin', machine, id);
  const legacy = { itemId, turnId: 'turn', preview: 'Bookmark' }, active = b.shared.key, other = 'fixture-server:/foreign';
  a.state.sync.capture('messagePin', machine, id, legacy);
  await a.state.sync.tick(); await b.state.sync.tick();
  b.shared.key = other;
  b.preferences.update({ messagePin: { ...legacy, machine, threadId, pinned: false } });
  const local = b.preferences.update({ messagePin: { ...legacy, machine, threadId, pinned: true } }).messagePins[machine][threadId][0];
  b.state.sync.capture('messagePin', machine, id, local); await b.state.sync.tick();
  const stored = b.preferences.readDisk(); delete stored.messagePinSources;
  fs.writeFileSync(b.preferences.file, JSON.stringify(stored));
  b.restart(); b.shared.key = active;
  a.state.sync.capture('messagePin', machine, id, null);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual(b.preferences.read().messagePins[machine][threadId], [local]);
  assert.equal(b.preferences.read().messagePinSources[key].namespace, hash(other));
});

test('an exact foreign bookmark identity takes priority over an earlier rankless mirror', async t => {
  const { a, b } = fixture(t), threadId = 'foreign-pin-identity', itemId = 'pin', id = JSON.stringify([threadId, itemId]), key = stateKey('messagePin', machine, id);
  const legacy = { itemId, turnId: 'turn', preview: 'Bookmark' }, active = b.shared.key;
  const [mirror, origin] = ['fixture-server:/mirror', 'fixture-server:/origin'].sort((left, right) => hash(left).localeCompare(hash(right)));
  a.state.sync.capture('messagePin', machine, id, legacy);
  await a.state.sync.tick(); await b.state.sync.tick();
  a.shared.key = mirror; b.shared.key = mirror;
  a.state.sync.capture('messagePin', machine, id, legacy);
  await a.state.sync.tick(); await b.state.sync.tick();
  b.shared.key = origin;
  b.preferences.update({ messagePin: { ...legacy, machine, threadId, pinned: false } });
  const local = b.preferences.update({ messagePin: { ...legacy, machine, threadId, pinned: true } }).messagePins[machine][threadId][0];
  b.state.sync.capture('messagePin', machine, id, local); await b.state.sync.tick();
  const stored = b.preferences.readDisk(); delete stored.messagePinSources;
  fs.writeFileSync(b.preferences.file, JSON.stringify(stored));
  b.restart(); a.shared.key = active; b.shared.key = active;
  a.state.sync.capture('messagePin', machine, id, null);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual(b.preferences.read().messagePins[machine][threadId], [local]);
  assert.equal(b.preferences.read().messagePinSources[key].namespace, hash(origin));
  a.shared.key = mirror; b.shared.key = mirror;
  a.state.sync.capture('messagePin', machine, id, null);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.deepEqual(b.preferences.read().messagePins[machine][threadId], [local]);
  a.shared.key = origin; b.shared.key = origin;
  await a.state.sync.tick();
  a.state.sync.capture('messagePin', machine, id, null);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.preferences.read().messagePins?.[machine]?.[threadId], undefined);
  assert.deepEqual(b.state.sync.queueErrors(), []);
});

test('incoming legacy bookmark deletions read other server caches once per page', async t => {
  const { a, b } = fixture(t), threadId = 'batched-pin-source', original = b.shared.key;
  const pins = Array.from({ length: 50 }, (_, index) => ({ itemId: `pin-${index}`, turnId: 'turn', preview: `Bookmark ${index}`, pinOrder: index }));
  for (const pin of pins) a.state.sync.capture('messagePin', machine, JSON.stringify([threadId, pin.itemId]), pin);
  await a.state.sync.tick();
  for (const pin of pins) a.state.sync.capture('messagePin', machine, JSON.stringify([threadId, pin.itemId]), null);
  await a.state.sync.tick();
  b.preferences.write({ ...b.preferences.read(), messagePins: { [machine]: { [threadId]: pins } } });
  b.shared.key = 'fixture-server:/other-cache'; b.state.sync.load(); b.state.sync.save();
  b.shared.key = original; b.state.sync.load();
  const lookups = [], lookup = b.state.sync.otherMessagePinSources.bind(b.state.sync);
  t.mock.method(b.state.sync, 'otherMessagePinSources', keys => { lookups.push([...keys]); return lookup(keys); });
  await b.state.sync.tick();
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0].length, pins.length);
  assert.equal(b.preferences.read().messagePins[machine][threadId], undefined);
  assert.deepEqual(b.state.sync.queueErrors(), []);
});

test('retrying a saved bookmark intent after an acknowledged upload cannot undo a later peer deletion', async t => {
  const { a, b } = fixture(t), threadId = 'bookmark-receipt', itemId = 'message', id = JSON.stringify([threadId, itemId]), key = stateKey('messagePin', machine, id);
  const saved = b.preferences.update({ messagePin: { machine, threadId, itemId, turnId: 'turn', preview: 'Bookmark', pinned: true } }, { messagePinNamespace: b.shared.key });
  const operationId = saved.messagePinChanges[key].opId;
  const failed = t.mock.method(b.preferences, 'write', () => { throw new Error('Disk full clearing bookmark intent'); });
  b.state.visiblePreferences(saved);
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(b.state.sync.pending(), false);
  assert.equal(b.preferences.read().messagePinChanges[key].opId, operationId);
  a.state.sync.capture('messagePin', machine, id, null);
  await a.state.sync.tick(); await b.state.sync.tick();
  failed.mock.restore(); b.restart();
  b.state.visiblePreferences();
  assert.equal(b.state.sync.state.pending[0].opId, operationId);
  await b.state.sync.tick(); await a.state.sync.tick();
  assert.equal(a.state.sync.state.entries[key].value, null);
  assert.equal(b.preferences.read().messagePins[machine][threadId], undefined);
  assert.equal(b.preferences.read().messagePinChanges, undefined);
});

test('skipping a failed shared draft on another machine retains its error until applied', async t => {
  const { a } = fixture(t), { state, drafts, options } = a;
  const sync = state.sync; sync.load();
  const target = { machine, kind: 'composer', threadId: 'failed-draft', cwd: '' };
  const id = state.draftIdentity(target).id, key = stateKey('draft', machine, id);
  sync.state.entries[key] = { key, id, kind: 'draft', machine, revision: 1, value: { target, text: 'Remote draft', images: [] } };
  const images = sync.images.bind(sync);
  sync.images = async () => { throw new Error('Failed to load shared images'); };
  await sync.hydrate(); assert.equal(sync.queueErrors()[0].key, key);
  a.switchMachine('access:other-machine', options); sync.images = images;
  await sync.hydrate(); assert.equal(sync.queueErrors()[0].key, key);
  a.switchMachine(machine, options);
  await sync.hydrate(); assert.deepEqual(sync.queueErrors(), []);
  assert.equal(drafts.read(target).text, 'Remote draft');
});

test('a late failure of the first hydration cannot undo a second successful hydration of the same draft', async t => {
  const { a } = fixture(t), { state, drafts } = a, sync = state.sync;
  sync.load();
  const target = { machine, kind: 'composer', threadId: 'concurrent-draft', cwd: '' };
  const id = state.draftIdentity(target).id, key = stateKey('draft', machine, id);
  sync.state.entries[key] = { key, kind: 'draft', machine, id, revision: 1, value: { target, text: 'Remote draft', images: [] } };
  let failFirst;
  sync.images = () => failFirst ? Promise.resolve([]) : new Promise((resolve, reject) => { failFirst = () => reject(new Error('Earlier image read failed')); });
  const first = sync.hydrate();
  await sync.hydrate();
  assert.equal(drafts.read(target).text, 'Remote draft');
  failFirst(); await first;
  assert.deepEqual(sync.queueErrors(), []);
  assert.equal(sync.state.entries[key].revision, 1);
  drafts.save(target, { text: 'New local draft', images: [] });
  state.captureDraft(target);
  assert.equal(sync.state.pending.find(op => op.key === key).base, 1);
});

test('legacy draft replay is recognized only when the saved local draft matches', async t => {
  for (const scenario of ['matches', 'different-text', 'omitted-reasoning-flags']) await t.test(scenario, t => {
    const { a } = fixture(t), { state, drafts } = a, sync = state.sync;
    const matches = scenario === 'matches';
    sync.load();
    const target = { machine, kind: 'composer', threadId: 'legacy-recovered-draft', cwd: '' };
    const id = state.draftIdentity(target).id, key = stateKey('draft', machine, id);
    const entry = { key, kind: 'draft', machine, id, revision: 1, value: { target, text: 'Recovered draft', images: [] } };
    drafts.save(target, { text: scenario === 'different-text' ? 'Unrelated draft' : entry.value.text, images: [], ...(scenario === 'omitted-reasoning-flags' && { explicitDefault: true, inheritEffort: true }) });
    sync.state.cursor = 1;
    sync.state.applyErrors = { [key]: { revision: 1, message: 'Earlier failure', entry } };
    sync.save();
    const file = sync.file, saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.cursor = 1; saved.entries[key] = entry;
    a.restart(); fs.writeFileSync(file, JSON.stringify(saved)); a.state.sync.load();
    assert.equal(a.state.sync.queueErrors().length, matches ? 0 : 1);
    assert.equal(a.state.sync.state.entries[key]?.revision, matches ? 1 : undefined);
  });
});

test('hydrating an unchanged draft is a no-op and a changed session cannot apply a delayed draft', async t => {
  const { a, b } = fixture(t);
  const target = { machine, kind: 'composer', threadId: 'shared-draft', cwd: a.root };
  a.drafts.save(target, { text: 'Shared draft', images: [] });
  await a.state.tick(); await b.state.tick();
  const localTarget = { ...target, cwd: b.root }, sync = b.state.sync;
  assert.equal(b.drafts.read(localTarget).text, 'Shared draft');
  const revision = b.state.draftRevision;
  await sync.hydrate();
  assert.equal(b.state.draftRevision, revision);
  const id = b.state.draftIdentity(localTarget).id, key = stateKey('draft', machine, id);
  const entry = { ...sync.state.entries[key], value: { ...sync.state.entries[key].value, text: 'Delayed update' }, revision: sync.state.entries[key].revision + 1 };
  let release;
  sync.images = () => new Promise(resolve => { release = resolve; });
  const pending = sync.applyEntry(entry);
  b.connection.session = {};
  release([]);
  await assert.rejects(pending, { code: 'SYNC_DESTINATION_CHANGED' });
  assert.equal(b.drafts.read(localTarget).text, 'Shared draft');
  assert.equal(b.state.draftRevision, revision);
});

test('explicitly clearing projectId ungroups a synced thread while partial metadata preserves its group', async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'native-project-0', provider: 'codex', name: 'Shared project', roots: [{ path: a.root }] });
  a.state.captureThread({ id: 'shared-chat', name: 'Grouped chat', projectId: project.id, updatedAt: 1 });
  await a.state.tick(); await b.state.tick();
  a.state.captureThread({ id: 'shared-chat', name: 'Partial metadata', updatedAt: 2 });
  await a.state.tick(); await b.state.tick();
  assert.equal(b.state.catalog('thread', 'shared-chat').project, project.sharedId);
  a.state.captureThread({ id: 'shared-chat', name: 'Ungrouped chat', projectId: null, updatedAt: 3 });
  await a.state.tick(); await b.state.tick();
  assert.equal(a.state.catalog('thread', 'shared-chat').project, null); assert.equal(b.state.catalog('thread', 'shared-chat').project, null);
  assert.equal(b.state.threads([], null)[0].id, 'shared-chat'); assert.equal(b.state.threadBinding('shared-chat'), null);
});

test('a conversation sharing another provider’s project keeps filesystem and scheduled calls on its own provider', async t => {
  const { a } = fixture(t);
  const project = a.state.captureProject({ id: 'native-rapidcode', provider: 'codex', name: 'Rapidcode', roots: [{ path: a.root }] });
  const id = 'agent:zcode:thread:shared-root-chat';
  a.state.captureThread({ id, provider: 'zcode', name: 'hi', projectId: project.id, updatedAt: 1 });
  await a.state.tick();
  assert.equal(a.state.threadBinding(id).provider, 'zcode');
  assert.equal(a.state.threadBinding(id).root, a.root);
  const task = { machine, threadId: id, cwd: a.root, message: { thread: { id, provider: 'zcode', cwd: a.root, projectId: project.id }, input: [{ type: 'text', text: 'Follow up' }], turnSettings: { threadId: id } } };
  const prepared = await a.state.scheduledTask(task);
  assert.equal(prepared.cwd, a.root);
  assert.equal(prepared.message.turnSettings.cwd, undefined, 'folder grouping must not add Codex-only settings to ZCode');
  assert.equal(a.calls.findLast(call => call.method === 'fs/readDirectory').context.provider, 'zcode');
});

test('scheduled task preparation requires an active machine and maps only local folders, skills and sandbox roots', async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'native-project-0', provider: 'codex', name: 'Shared project', roots: [{ path: a.root }] });
  a.state.captureThread({ id: 'scheduled-chat', name: 'Scheduled chat', projectId: project.id, updatedAt: 1 });
  const task = { id: 'mapped-schedule', machine, threadId: 'scheduled-chat', cwd: a.root, originDevice: a.shared.state.device, message: { machine, thread: { id: 'scheduled-chat', cwd: a.root, projectId: project.id }, text: '$cr review changes', images: [], input: [{ type: 'text', text: '$cr review changes' }, { type: 'skill', name: 'cr', path: path.join(a.root, '.agents/skills/cr/SKILL.md') }], turnSettings: { threadId: 'scheduled-chat', cwd: a.root, approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [a.root] } } } };
  assert.equal(await b.state.scheduledTask(task), null); assert.deepEqual(b.calls, []);
  await a.state.tick(); await b.state.tick();
  assert.equal(await b.state.scheduledTask(task), null); assert.deepEqual(b.calls, []);
  const mapped = await b.state.bind(project.sharedId, b.root);
  const skillPath = path.join(b.root, '.agents/skills/cr/SKILL.md'); b.skills.push({ name: 'cr', path: skillPath, enabled: true });
  const prepared = await b.state.scheduledTask(task);
  assert.equal(prepared.cwd, b.root); assert.equal(prepared.sourceCwd, a.root);
  assert.equal(prepared.message.thread.cwd, b.root); assert.equal(prepared.message.thread.projectId, mapped.id);
  assert.equal(prepared.message.turnSettings.cwd, b.root); assert.deepEqual(prepared.message.turnSettings.sandboxPolicy.writableRoots, [b.root]);
  assert.equal(prepared.message.input.find(part => part.type === 'skill').path, skillPath);
  assert.equal(task.cwd, a.root); assert.equal(task.message.thread.cwd, a.root); assert.deepEqual(task.message.turnSettings.sandboxPolicy.writableRoots, [a.root]);
  b.connection.session = {};
  const count = b.calls.length;
  assert.equal(await b.state.scheduledTask(task), null); assert.equal(b.calls.length, count);
  await b.state.tick(); assert.ok(await b.state.scheduledTask(task));
  b.skills.length = 0;
  await assert.rejects(b.state.scheduledTask(task), /Install the scheduled skill/);
  b.switchMachine('access:other-host:22', { mode: 'ssh', host: 'other-host', port: 22 });
  const after = b.calls.length;
  assert.equal(await b.state.scheduledTask(task), null); assert.equal(b.calls.length, after);
  assert.ok(b.calls.every(call => ['project/list', 'fs/readDirectory', 'project/create', 'skills/list'].includes(call.method)));
});

for (const restart of [false, true]) test(`disabled conversation edits and clears survive peer changes${restart ? ' and restart while disabled' : ''}`, async t => {
  const { a, b } = fixture(t);
  const editA = { machine, kind: 'composer', cwd: a.root, threadId: 'disabled-edit', projectId: null };
  const clearA = { ...editA, threadId: 'disabled-clear' };
  const editB = { ...editA, cwd: b.root }, clearB = { ...clearA, cwd: b.root };
  const initialShortcuts = [{ id: 'initial', label: 'Initial', prompt: 'Initial shortcut' }];
  const localShortcuts = [{ id: 'local', label: 'Local', prompt: 'Keep local shortcut' }];
  const peerShortcuts = [{ id: 'peer', label: 'Peer', prompt: 'Peer changed shortcut' }];
  a.drafts.save(editA, { text: 'Initial editable draft', images: [] });
  a.drafts.save(clearA, { text: 'Initial draft to clear', images: [] });
  a.pins.set(a.options, 'disabled-edit', true); a.preferences.update({ shortcuts: initialShortcuts });
  await a.state.tick(); await b.state.tick();
  a.shared.enabled = false;
  const calls = a.bridgeCalls.length;
  a.drafts.save(editA, { text: 'Typed while sharing was disabled', images: [] }); a.state.captureDraft(editA);
  a.drafts.clear(clearA); a.state.captureDraft(clearA);
  a.pins.set(a.options, 'disabled-edit', false); a.state.sync.capture('pin', machine, 'disabled-edit', false);
  a.preferences.update({ shortcuts: localShortcuts }); a.state.sync.capture('shortcuts', machine, 'shortcuts', localShortcuts);
  await a.state.tick();
  if (restart) { a.restart(); a.connection.session = {}; await a.state.tick(); }
  assert.equal(a.bridgeCalls.length, calls);
  b.drafts.save(editB, { text: 'Peer edited the same draft', images: [] }); b.state.captureDraft(editB);
  b.drafts.save(clearB, { text: 'Peer replaced the cleared draft', images: [] }); b.state.captureDraft(clearB);
  b.preferences.update({ shortcuts: peerShortcuts }); b.state.sync.capture('shortcuts', machine, 'shortcuts', peerShortcuts);
  await b.state.tick();
  a.shared.enabled = true; await a.state.tick(); await b.state.tick();
  assert.equal(a.drafts.read(editA).text, 'Typed while sharing was disabled'); assert.equal(a.drafts.read(clearA), null);
  assert.deepEqual(a.preferences.read().shortcuts, localShortcuts);
  assert.deepEqual(a.pins.get(a.options), []); assert.deepEqual(b.pins.get(b.options), []);
  const conflicts = a.state.sync.conflicts();
  const edited = conflicts.find(conflict => conflict.key === stateKey('draft', machine, a.state.draftIdentity(editA).id));
  const cleared = conflicts.find(conflict => conflict.key === stateKey('draft', machine, a.state.draftIdentity(clearA).id));
  const shortcuts = conflicts.find(conflict => conflict.key === stateKey('shortcuts', machine, 'shortcuts'));
  assert.equal(edited.local.text, 'Typed while sharing was disabled'); assert.equal(edited.remote.value.text, 'Peer edited the same draft');
  assert.equal(cleared.local, null); assert.equal(cleared.remote.value.text, 'Peer replaced the cleared draft');
  assert.deepEqual(shortcuts.local, localShortcuts); assert.deepEqual(shortcuts.remote.value, peerShortcuts);
});

test('initially disabled conversation sharing uploads nothing until explicitly enabled', async t => {
  const { a, b } = fixture(t); a.shared.enabled = false;
  const project = { id: 'never-synced-project', provider: 'codex', name: 'Local project', roots: [{ path: a.root }] };
  a.nativeProjects.push(project);
  const target = { machine, kind: 'composer', cwd: a.root, projectId: project.id, threadId: null };
  a.drafts.save(target, { text: 'Keep this local until sharing is enabled', images: [] });
  a.pins.set(a.options, 'never-synced-chat', true);
  a.state.captureDraft(target); await a.state.tick(); await b.state.tick();
  assert.deepEqual(a.bridgeCalls, []); assert.deepEqual(a.calls, []);
  assert.equal(b.state.sync.entries('draft', machine).length, 0); assert.deepEqual(b.pins.get(b.options), []);
  a.shared.enabled = true; await a.state.tick(); await b.state.tick();
  assert.equal(b.state.sync.entries('draft', machine)[0].value.text, 'Keep this local until sharing is enabled');
  assert.equal(b.state.sync.entries('project', machine)[0].value.name, project.name);
  assert.deepEqual(b.pins.get(b.options), ['never-synced-chat']);
  assert.deepEqual(b.drafts.list(), []);
});

test('changing sync destination seeds a fresh namespace and returning restores its cached project, pins and draft', async t => {
  const { a, b } = fixture(t);
  const project = { id: 'namespace-project', provider: 'codex', name: 'Namespace project', roots: [{ path: a.root }] };
  a.nativeProjects.push(project);
  const target = { machine, kind: 'composer', cwd: a.root, projectId: project.id, threadId: null };
  a.drafts.save(target, { text: 'Old server draft', images: [] }); a.pins.set(a.options, 'namespace-chat', true);
  await a.state.tick(); await b.state.tick();
  const previousKey = a.shared.key, previousId = a.state.projectId(project.id), previousCursor = a.state.sync.state.cursor, session = a.connection.session;
  a.shared.key = 'fixture-server:/different-folder'; await a.state.tick();
  assert.equal(a.connection.session, session); assert.equal(a.state.sync.namespace, a.shared.key);
  assert.equal(a.state.sync.state.seeded, true);
  assert.equal(a.state.sync.entries('project', machine).length, 1); assert.equal(a.state.sync.entries('draft', machine).length, 1);
  assert.equal(a.state.sync.entries('pin', machine).find(entry => entry.id === 'namespace-chat').value, true);
  assert.notEqual(a.state.projectId(project.id), previousId);
  a.pins.set(a.options, 'namespace-chat', false); a.state.sync.capture('pin', machine, 'namespace-chat', false);
  a.drafts.save(target, { text: 'Only the new server draft', images: [] }); a.state.captureDraft(target); await a.state.tick();
  a.shared.key = previousKey; await a.state.tick();
  assert.equal(a.connection.session, session); assert.equal(a.state.projectId(project.id), previousId);
  assert.equal(a.state.sync.state.cursor, previousCursor);
  assert.deepEqual(a.pins.get(a.options), ['namespace-chat']); assert.equal(a.drafts.read(target).text, 'Old server draft');
  await b.state.tick();
  assert.equal(b.state.sync.entries('draft', machine)[0].value.text, 'Old server draft');
  assert.ok(a.calls.every(call => call.method === 'project/list'));
});

test('a renamed project immediately uses its pending local name while sync is offline', async t => {
  const { a } = fixture(t);
  const project = { id: 'renamed-native-project', provider: 'codex', name: 'Old project name', roots: [{ path: a.root }] };
  a.nativeProjects.push(project); await a.state.tick();
  const previous = a.state.projectId(project.id), count = a.bridgeCalls.length;
  a.shared.online = async () => { throw new Error('Sync server offline'); };
  const renamed = a.state.captureProject({ ...project, name: 'New project name' }, true);
  assert.equal(renamed.name, 'New project name'); assert.equal(renamed.sharedId, previous);
  assert.equal(a.state.projects([{ ...project, name: 'New project name' }])[0].name, 'New project name');
  assert.equal(a.state.projects([project])[0].name, 'New project name');
  assert.equal(a.bridgeCalls.length, count);
  assert.equal(a.state.sync.state.pending.findLast(op => op.kind === 'project').value.name, 'New project name');
});

test('an explicit project rename while sharing is disabled stays journaled through restart and re-enable', async t => {
  const { a, b } = fixture(t);
  const project = { id: 'paused-project', provider: 'codex', name: 'Original name', roots: [{ path: a.root }] };
  a.nativeProjects.push(project); await a.state.tick(); await b.state.tick();
  const id = a.state.projectId(project.id), calls = a.bridgeCalls.length;
  a.shared.enabled = false; project.name = 'Renamed while disabled';
  assert.equal(a.state.captureProject(project, true).name, project.name);
  await a.state.tick(); assert.equal(a.bridgeCalls.length, calls);
  a.restart(); a.shared.enabled = true;
  await a.state.tick(); await b.state.tick();
  assert.equal(a.state.projects([project])[0].name, project.name);
  assert.equal(b.state.catalog('project', id).name, project.name);
});

test('typing from an unseen editor version preserves the remote draft as a conflict even after its revision was pulled', async t => {
  const { a, b } = fixture(t);
  const targetA = { machine, kind: 'edit-message', threadId: 'editor-chat', itemId: 'turn', cwd: a.root };
  const targetB = { ...targetA, cwd: b.root };
  a.drafts.save(targetA, { text: 'Original' }); await a.state.tick(); await b.state.tick();
  a.drafts.save(targetA, { text: 'Peer changed the draft' }); a.state.captureDraft(targetA);
  await a.state.tick(); await b.state.tick();
  b.drafts.save(targetB, { text: 'Original plus local typing' }); b.state.captureDraft(targetB, false, true);
  await b.state.tick(); await a.state.tick();
  const conflict = b.state.sync.conflicts()[0];
  assert.equal(conflict.local.text, 'Original plus local typing'); assert.equal(conflict.remote.value.text, 'Peer changed the draft');
  assert.equal(a.drafts.read(targetA).text, 'Peer changed the draft');
  b.drafts.save(targetB, { text: 'Keep typing locally' }); b.state.captureDraft(targetB);
  await b.state.tick(); assert.equal(b.state.sync.conflicts()[0].local.text, 'Keep typing locally');
  await b.state.sync.resolve(conflict.key, 'local'); await b.state.tick(); await a.state.tick();
  assert.equal(a.drafts.read(targetA).text, 'Keep typing locally');
});

test('typing while a remote draft image downloads keeps the original applied revision for conflict detection', async t => {
  const { a, b } = fixture(t);
  const targetA = { machine, kind: 'composer', threadId: 'image-race-chat', cwd: a.root };
  const targetB = { ...targetA, cwd: b.root };
  a.drafts.save(targetA, { text: 'Original', images: [] }); await a.state.tick(); await b.state.tick();
  a.drafts.save(targetA, { text: 'Peer text with image', images: [{ name: 'remote.png', url: 'data:image/png;base64,aW1hZ2U=' }] }); a.state.captureDraft(targetA); await a.state.tick();
  const original = b.shared.bridge.call; let release, began;
  const held = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { began = resolve; });
  b.shared.bridge.call = async (method, args) => { if (method === 'blob-get') { began(); await held; } return original(method, args); };
  const pulling = b.state.tick(); await started;
  b.drafts.save(targetB, { text: 'Original plus local typing' }); b.state.captureDraft(targetB);
  release(); await pulling; await b.state.tick();
  const conflict = b.state.sync.conflicts()[0];
  assert.equal(b.drafts.read(targetB).text, 'Original plus local typing');
  assert.equal(conflict.local.text, 'Original plus local typing'); assert.equal(conflict.remote.value.text, 'Peer text with image');
});


test('cancelling a stale open editor preserves the newer shared draft instead of silently deleting it', async t => {
  const { a, b } = fixture(t);
  const ta = { machine, kind: 'edit-message', threadId: 'cancel-chat', itemId: 'cancel-turn', cwd: a.root }, tb = { ...ta, cwd: b.root };
  a.drafts.save(ta, { text: 'Original' }); await a.state.tick(); await b.state.tick();
  a.drafts.save(ta, { text: 'New peer draft' }); a.state.captureDraft(ta); await a.state.tick(); await b.state.tick();
  b.drafts.clear(tb); b.state.captureDraft(tb, false, true); await b.state.tick(); await a.state.tick();
  assert.equal(b.state.sync.conflicts()[0].local, null);
  assert.equal(b.state.sync.conflicts()[0].remote.value.text, 'New peer draft');
  assert.equal(a.drafts.read(ta).text, 'New peer draft');
});


test('manual finished marks seed, sync, undo and restart without changing unread markers', async t => {
  const { a, b } = fixture(t);
  a.preferences.update({ finishedThread: { machine, threadId: 'done-chat', finished: true } });
  b.preferences.update({ conversationState: { machine, unread: ['done-chat'], completions: {} } });
  await a.state.tick(); await b.state.tick();
  assert.deepEqual(b.preferences.read().finishedThreads[machine], ['done-chat']);
  assert.deepEqual(b.preferences.read().conversationStates[machine].unread, ['done-chat']);
  b.restart();
  b.preferences.update({ finishedThread: { machine, threadId: 'done-chat', finished: false } });
  b.state.sync.capture('finished', machine, 'done-chat', false);
  await b.state.tick(); await a.state.tick();
  assert.deepEqual(a.preferences.read().finishedThreads[machine], []);
  a.restart();
  assert.deepEqual(a.preferences.read().finishedThreads[machine], []);
  assert.deepEqual(b.errors, []); assert.deepEqual(a.errors, []);
});


test('interrupted markers seed legacy-compatible failed wire values and decode locally on another computer', async t => {
  const { a, b } = fixture(t);
  a.preferences.update({ conversationState: { machine, unread: [], completions: { 'interrupted-chat': 'interrupted', 'failed-chat': 'failed' } } });
  await a.state.tick();
  const wire = a.state.catalog('completion', 'interrupted-chat');
  assert.deepEqual(wire, { status: 'failed', reason: 'interrupted' });
  await b.state.tick();
  assert.equal(b.preferences.read().conversationStates[machine].completions['interrupted-chat'], 'interrupted');
  assert.equal(b.preferences.read().conversationStates[machine].completions['failed-chat'], 'failed');
  b.state.sync.capture('completion', machine, 'interrupted-chat', null); await b.state.tick(); await a.state.tick();
  assert.equal(a.preferences.read().conversationStates[machine].completions['interrupted-chat'], undefined);
  assert.equal(a.preferences.read().conversationStates[machine].completions['failed-chat'], 'failed');
});

test('conversation notes seed, sync and delete without native agent operations', async t => {
  const { a, b } = fixture(t);
  a.preferences.update({ conversationNote: { machine, threadId: 'shared-note-chat', text: 'A reminder\n<b>literal text</b>' } });
  await a.state.tick(); await b.state.tick();
  assert.equal(b.preferences.read().conversationNotes[machine]['shared-note-chat'], 'A reminder\n<b>literal text</b>');
  b.preferences.update({ conversationNote: { machine, threadId: 'shared-note-chat', text: '' } });
  b.state.sync.capture('note', machine, 'shared-note-chat', null); await b.state.tick(); await a.state.tick();
  assert.equal(a.preferences.read().conversationNotes[machine]['shared-note-chat'], undefined);
  assert.deepEqual(a.calls, []); assert.deepEqual(b.calls, []);
});

test('a new local history snapshot preserves its native project before the shared thread catalog is committed', t => {
  const { a } = fixture(t);
  a.connection.supports = method => method === 'thread/list';
  const project = a.state.captureProject({ id: 'native-project', provider: 'codex', name: 'Rapidcode', roots: [{ path: a.root }] });
  const thread = { id: 'fresh-project-chat', projectId: project.id, cwd: a.root, name: 'New analysis', createdAt: 200, updatedAt: 250, provider: 'codex' };
  a.state.sync.state.localHistory = { [thread.id]: { path: path.join(a.root, 'fixture-history.jsonl'), digest: 'fixture', revision: 0 } };
  a.state.history.context();
  a.state.history.owners.set(thread.id, { owner: a.shared.state.device, epoch: 1 });
  assert.equal(a.state.catalog('thread', thread.id), undefined);
  const captured = a.state.captureThread(thread);
  assert.equal(captured.projectId, project.id); assert.equal(captured.cwd, a.root);
  assert.equal(a.state.sync.state.pending.find(op => op.kind === 'thread' && op.id === thread.id).value.project, project.sharedId);
  const originalOrder = { [project.id]: ['older-chat', thread.id] };
  a.preferences.update({ threadOrder: { machine, projectId: project.id, ids: originalOrder[project.id], cutoff: 200 } });
  a.state.captureThread({ ...thread, name: 'Renamed analysis', updatedAt: 1000 });
  assert.deepEqual(a.preferences.read().threadOrders[machine], originalOrder);
  const ungrouped = a.state.captureThread({ ...thread, projectId: null, updatedAt: 1001 });
  assert.equal(ungrouped.projectId, null);
  assert.equal(a.state.sync.state.pending.find(op => op.kind === 'thread' && op.id === thread.id).value.project, null);
  assert.deepEqual(a.calls, []);
});

test('explicit native null or empty project metadata clears a committed history catalog association', async t => {
  for (const projectId of [null, '']) {
    const { a, b } = fixture(t);
    const project = a.state.captureProject({ id: 'committed-native-project', provider: 'codex', name: 'Rapidcode', roots: [{ path: a.root }] });
    const thread = { id: 'committed-project-chat', projectId: project.id, cwd: a.root, name: 'Grouped analysis', updatedAt: 1 };
    a.state.captureThread(thread);
    await a.state.sync.tick(); await b.state.sync.tick();
    assert.equal(a.state.catalog('thread', thread.id).project, project.sharedId);
    a.connection.supports = method => method === 'thread/list';
    a.state.history.context();
    a.state.sync.state.localHistory[thread.id] = { path: path.join(a.root, 'fixture-history.jsonl'), digest: 'fixture', revision: 0 };
    a.state.history.owners.set(thread.id, { owner: a.shared.state.device, epoch: 1 });
    const result = a.state.captureThread({ ...thread, projectId, updatedAt: 2 });
    assert.equal(result.projectId, projectId);
    assert.equal(a.state.sync.state.pending.find(op => op.kind === 'thread' && op.id === thread.id).value.project, null);
    await a.state.sync.tick(); await b.state.sync.tick();
    assert.equal(a.state.catalog('thread', thread.id).project, null);
    assert.equal(b.state.catalog('thread', thread.id).project, null);
    assert.deepEqual(a.calls, []); assert.deepEqual(b.calls, []);
  }
});

test('unknown nonempty native project metadata retains the shared association until its mapping arrives', async t => {
  const { a, b } = fixture(t);
  const project = a.state.captureProject({ id: 'known-native-project', provider: 'codex', name: 'Rapidcode', roots: [{ path: a.root }] });
  const thread = { id: 'unknown-project-chat', projectId: project.id, cwd: a.root, name: 'Analysis', updatedAt: 1 };
  a.state.captureThread(thread); await a.state.sync.tick(); await b.state.sync.tick();
  const partial = { ...thread, projectId: 'not-listed-yet', updatedAt: 2 };
  assert.equal(a.state.captureThread(partial).projectId, partial.projectId);
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.equal(b.state.catalog('thread', thread.id).project, project.sharedId);
  const mapped = a.state.captureProject({ id: partial.projectId, provider: 'codex', name: 'New project', roots: [{ path: path.join(a.root, 'new-folder') }] });
  a.state.captureThread({ ...partial, updatedAt: 3 });
  await a.state.sync.tick(); await b.state.sync.tick();
  assert.notEqual(mapped.sharedId, project.sharedId);
  assert.equal(b.state.catalog('thread', thread.id).project, mapped.sharedId);
  assert.deepEqual(a.calls, []); assert.deepEqual(b.calls, []);
});
