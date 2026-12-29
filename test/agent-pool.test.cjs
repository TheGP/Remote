const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { AgentPool, agentId, agentTarget, poolOptions } = require('../agent-pool.cjs');
const { ZCodeConnection } = require('../zcode.cjs');
const { ClaudeCodeConnection } = require('../claude-code.cjs');
const { randomUUID } = require('node:crypto');
const { rendererMethods } = require('../providers.cjs');
const { AgentWakeLock } = require('../wake-lock.cjs');
const { ScheduleStore, Scheduler } = require('../scheduler.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function fixture(t) {
  const adapters = new Map();
  const registry = Object.fromEntries(['codex', 'sample'].map(id => [id, {
    id, name: id === 'codex' ? 'Codex' : 'Sample', methods: [...rendererMethods, 'fs/readFile'],
    options: value => ({ mode: value.mode || 'local', executablePath: value.executablePath || '' }),
    create() {
      const adapter = new EventEmitter();
      Object.assign(adapter, {
        ready: false, calls: [], answers: [], disconnects: 0,
        connect: async () => { adapter.ready = true; },
        call: async (method, params) => {
          adapter.calls.push({ method, params });
          if (method === 'model/list') return { data: [{ model: 'shared-model', displayName: 'Shared', isDefault: true }], nextCursor: null };
          if (method === 'turn/start') return { turn: { id: 'same-turn', status: 'inProgress' } };
          if (method === 'thread/turns/list') return { data: [{ id: 'same-turn', items: [{ id: 'same-item', text: id }] }], nextCursor: null };
          if (method === 'thread/list') return { data: [{ id: 'same-chat', updatedAt: id === 'codex' ? 20 : 30 }], nextCursor: null };
          return { thread: { id: 'same-chat', cwd: '/tmp', model: 'shared-model' } };
        },
        respond: async (nativeId, result) => { adapter.answers.push({ nativeId, result }); },
        rejectRequest: async nativeId => { adapter.answers.push({ nativeId, rejected: true }); },
        disconnect: () => { adapter.ready = false; adapter.disconnects++; adapter.emit('disconnected'); }
      });
      adapters.set(id, adapter); return adapter;
    }
  }]));
  const pool = new AgentPool(registry);
  t.after(() => pool.disconnect());
  return { pool, registry, adapters };
}

test('conversation MCP cache is invalidated for native history mutations', async t => {
  const { pool } = fixture(t);
  const invalidated = [];
  await pool.connect({ mode: 'local' }, async () => ({ invalidate: (id, archived) => invalidated.push([id, archived]), close() {} }));
  for (const method of ['thread/read', 'thread/revert', 'thread/edit', 'thread/archive']) await pool.call(method, { threadId: 'same-chat' });
  pool.notification('sample', { method: 'thread/archived', params: { threadId: 'same-chat' } });
  assert.deepEqual(invalidated, [['same-chat', false], ['same-chat', false], ['same-chat', true], [agentId('sample', 'thread', 'same-chat'), true]]);
});

test('conversation MCP credentials stay local and each endpoint closes when its connection ends', async t => {
  const { pool, adapters } = fixture(t);
  let closed = 0;
  const open = async () => ({ token: 'private', close() { closed++; } });
  await pool.connect({ mode: 'local' }, open);
  assert.equal(adapters.get('codex').conversationMcp.token, 'private');
  await pool.connect({ mode: 'ssh' }, open);
  assert.equal(closed, 1);
  assert.equal(adapters.get('codex').conversationMcp, undefined);
  assert.equal(adapters.get('sample').conversationMcp, undefined);
  pool.disconnect();
  assert.equal(closed, 2);
  const remote = Promise.resolve({ configPath: '/server/shortcuts.json' });
  await pool.connect({ mode: 'ssh' }, async () => ({ ...await open(), remote }));
  for (const adapter of adapters.values()) assert.equal(adapter.conversationMcp, remote);
});

test('SSH shortcuts register on failed startup and retry with shared backoff without restarting agents', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const { createConversationMcp } = require('../conversation-mcp.cjs');
  const { pool, adapters } = fixture(t);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shortcut-recovery-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const options = { mode: 'ssh' };
  const tunnels = [];
  const first = Promise.withResolvers();
  await pool.connect(options, () => createConversationMcp(pool, {}, home, {
    options, confirmShortcut: () => false,
    async openTunnel(options, tools, fail) {
      const tunnel = { id: options.tunnelId, generation: options.generation, fail, close() { this.closed = true; } };
      tunnels.push(tunnel);
      if (tunnels.length === 1) await first.promise;
      if (tunnels.length <= 2) throw new Error('Unavailable');
      return tunnel;
    }
  }));
  const command = adapters.get('codex').conversationMcp;
  assert.equal(command.command, 'node', 'Agent startup must not wait for SSH forwarding');
  assert.ok(command.args[1].includes(tunnels[0].id));
  first.resolve();
  await pool.conversationMcp.recoverRemote();
  for (const delay of [15000, 30000]) {
    const count = tunnels.length;
    assert.equal(pool.conversationMcp.remoteFailed, true);
    t.mock.timers.tick(delay - 1);
    await pool.recover();
    assert.equal(tunnels.length, count);
    t.mock.timers.tick(1);
    await Promise.all([pool.recover(), pool.recover()]);
    await new Promise(resolve => setImmediate(resolve)); // Settle the background attempt before advancing the clock.
    assert.equal(tunnels.length, count + 1);
  }
  assert.equal(pool.conversationMcp.remoteFailed, false);
  for (const adapter of adapters.values()) {
    assert.equal(adapter.disconnects, 0);
    assert.equal(await adapter.conversationMcp, command);
  }
  tunnels[2].fail();
  for (const adapter of adapters.values()) adapter.disconnect();
  t.mock.timers.tick(15000);
  await pool.recover();
  for (const adapter of adapters.values()) assert.equal(await adapter.conversationMcp, command);
  tunnels[2].fail();
  assert.equal(pool.conversationMcp.remoteFailed, false);
  assert.deepEqual(tunnels.map(t => t.generation), [1, 2, 3, 4]);
  assert.ok(tunnels.every(t => t.id === tunnels[0].id));
  pool.disconnect();
  await Promise.resolve();
  assert.ok(tunnels[3].closed);
});

test('agent recovery notifies the UI while the shortcut tunnel is still reconnecting', async t => {
  const { pool, adapters } = fixture(t);
  const tunnel = Promise.withResolvers(), updates = [];
  let started = false;
  await pool.connect({ mode: 'ssh' }, async () => ({
    remoteRetryDue: true,
    recoverRemote() { started = true; return tunnel.promise; },
    close() { tunnel.resolve(); }
  }));
  pool.on('notification', event => { if (event.method === 'providers/updated') updates.push(event.params.reconnected); });
  adapters.get('sample').disconnect();
  const recovery = pool.recover();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(started);
  assert.deepEqual(updates, [['sample']]);
  assert.deepEqual(await recovery, { reused: true, reconnected: ['sample'] });
});

test('parallel agents share a machine while models, chats, history and turns retain their owner', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  assert.ok(pool.listProviders().every(provider => provider.connected));
  assert.equal(pool.machine, 'access:local');
  const models = await pool.call('model/list');
  assert.deepEqual(models.data.map(model => model.model), ['shared-model', agentId('sample', 'model', 'shared-model')]);
  const sample = await pool.call('thread/start', { model: models.data[1].model });
  assert.equal(sample.thread.id, agentId('sample', 'thread', 'same-chat'));
  assert.equal(adapters.get('sample').calls.at(-1).params.model, 'shared-model');
  const results = await Promise.all([
    pool.call('turn/start', { threadId: 'same-chat', model: 'shared-model' }),
    pool.call('turn/start', { threadId: sample.thread.id, model: models.data[1].model })
  ]);
  assert.notEqual(results[0].turn.id, results[1].turn.id);
  assert.equal(adapters.get('codex').disconnects, 0); assert.equal(adapters.get('sample').disconnects, 0);
  const history = await pool.call('thread/turns/list', { threadId: sample.thread.id });
  assert.equal(history.data[0].id, agentId('sample', 'turn', 'same-turn'));
  assert.equal(history.data[0].items[0].id, agentId('sample', 'item', 'same-item'));
  await pool.call('thread/revert', { threadId: sample.thread.id, beforeTurnId: history.data[0].id });
  assert.equal(adapters.get('sample').calls.at(-1).params.beforeTurnId, 'same-turn');
  const before = adapters.get('codex').calls.length + adapters.get('sample').calls.length;
  await assert.rejects(pool.call('turn/start', { threadId: sample.thread.id, model: 'shared-model' }), /another coding agent/);
  await assert.rejects(pool.call('thread/read', { threadId: sample.thread.id }, undefined, { provider: 'codex' }), /another coding agent/);
  assert.equal(adapters.get('codex').calls.length + adapters.get('sample').calls.length, before);
});

test('queued command acknowledgements and the eventual turn use the same namespaced command identity', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  const threadId = agentId('sample', 'thread', 'same-chat');
  const adapter = adapters.get('sample');
  adapter.call = async method => method === 'turn/start'
    ? { turn: { id: 'queue-command', status: 'queued' } }
    : { data: [{ id: 'native-turn', status: 'completed', sourceCommandId: 'queue-command',
      items: [{ type: 'userMessage', id: 'prompt', sourceCommandId: 'queue-command' }] }], nextCursor: null };
  const ack = await pool.call('turn/start', { threadId });
  const history = await pool.call('thread/turns/list', { threadId });
  assert.equal(history.data[0].sourceCommandId, ack.turn.id);
  assert.equal(history.data[0].items[0].sourceCommandId, ack.turn.id);
  assert.equal(pool.notification('sample', { method: 'item/started', params: { threadId: 'same-chat', turnId: 'native-turn', sourceCommandId: 'queue-command' } }).params.sourceCommandId, ack.turn.id);
  assert.equal(pool.notification('sample', { method: 'turn/completed', params: { threadId: 'same-chat', turn: { id: 'native-turn', sourceCommandId: 'queue-command', status: 'completed' } } }).params.turn.sourceCommandId, ack.turn.id);
});

test('providers without projects inherit a unique matching workspace group without changing their owner', async t => {
  const { pool, registry, adapters } = fixture(t);
  registry.sample.methods = registry.sample.methods.filter(method => !method.startsWith('project/'));
  await pool.connect({ mode: 'local' });
  const project = { id: 'rapidcode', name: 'Rapidcode', roots: [{ path: '/work/rapidcode' }] };
  adapters.get('codex').call = async () => ({ data: [project], nextCursor: null });
  await pool.call('project/list');
  const thread = { id: 'sample-chat', cwd: '/work/rapidcode/' };
  assert.equal(pool.thread('sample', thread).projectId, project.id);
  assert.equal(pool.thread('sample', thread).provider, 'sample');
  assert.equal(pool.thread('sample', thread).id, agentId('sample', 'thread', thread.id));
  assert.equal(pool.thread('codex', thread).projectId, undefined, 'native project choices must stay authoritative');
  assert.equal(pool.thread('sample', { ...thread, cwd: '/work/rapidcode-other' }).projectId, undefined);
  assert.equal(pool.thread('sample', { ...thread, projectId: 'explicit' }).projectId, agentId('sample', 'project', 'explicit'));
  pool.project('codex', { id: 'multi-root', roots: [{ path: '/work/primary' }, { path: '/work/secondary' }] });
  assert.equal(pool.thread('sample', { ...thread, cwd: '/work/secondary' }).projectId, undefined, 'secondary roots must not silently redirect a conversation to the bound primary root');
  await pool.call('turn/start', { threadId: agentId('sample', 'thread', thread.id) });
  assert.equal(adapters.get('sample').calls.at(-1).params.threadId, thread.id);
  pool.project('codex', { ...project, id: 'ambiguous-duplicate' });
  assert.equal(pool.thread('sample', thread).projectId, undefined, 'ambiguous workspaces must not choose an arbitrary project');
  pool.disconnect(); assert.equal(pool.projects.size, 0);
});

test('project pages include workspace-only providers and keep unmatched chats in Other across pagination', async t => {
  const { pool, registry, adapters } = fixture(t);
  registry.sample.methods = registry.sample.methods.filter(method => !method.startsWith('project/'));
  await pool.connect({ mode: 'local' });
  pool.project('codex', { id: 'rapidcode', roots: [{ path: '/work/rapidcode' }] });
  const sample = [
    { id: 'outside', cwd: '/work/other', updatedAt: 40 },
    { id: 'matched-one', cwd: '/work/rapidcode', updatedAt: 10 },
    { id: 'matched-two', cwd: '/work/rapidcode', updatedAt: 5 }
  ];
  adapters.get('codex').call = async (_method, params) => ({ data: params.projectId === 'rapidcode' ? [{ id: 'native-member', projectId: 'rapidcode', updatedAt: 20 }] : [], nextCursor: null });
  adapters.get('sample').call = async (method, params) => {
    adapters.get('sample').calls.push({ method, params });
    assert.equal(params.projectId, null, 'foreign project identities must never reach the workspace-only provider');
    const offset = Number(params.cursor || 0);
    return { data: sample.slice(offset, offset + 1), nextCursor: offset + 1 < sample.length ? String(offset + 1) : null };
  };
  const found = []; let cursor;
  do {
    const page = await pool.call('thread/list', { projectId: 'rapidcode', limit: 1, cursor }, undefined, { provider: 'codex' });
    found.push(...page.data); cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(found.map(thread => thread.id), ['native-member', agentId('sample', 'thread', 'matched-one'), agentId('sample', 'thread', 'matched-two')]);
  const other = await pool.call('thread/list', { projectId: null, limit: 10 });
  assert.deepEqual(other.data.map(thread => thread.id), [agentId('sample', 'thread', 'outside')]);
});

function claudeCatalog(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-pool-claude-'));
  const claude = new ClaudeCodeConnection(undefined, { directory });
  t.after(() => { claude.disconnect(); fs.rmSync(directory, { recursive: true, force: true }); });
  fs.mkdirSync(claude.store);
  claude.ready = true; claude.session = {};
  return claude;
}

test('workspace providers share catalog loads and filter project membership before paging', async t => {
  const pool = new AgentPool(), zcode = new ZCodeConnection(), claude = claudeCatalog(t);
  pool.session = {}; zcode.ready = true; zcode.session = {}; zcode.options = { localCwd: '/tmp' };
  t.after(() => zcode.disconnect());
  const folders = ['/work/a', '/work/b', '/work/ambiguous', '/unmatched'];
  const rows = Array.from({ length: 300 }, (_, index) => ({ id: randomUUID(), cwd: folders[index % 4], name: 'Chat ' + index, preview: '', model: 'sonnet', createdAt: 400 - index, updatedAt: 400 - index }));
  const sessions = rows.map(row => ({ sessionId: row.id, workspace: { workspacePath: row.cwd }, updatedAt: row.updatedAt * 1000 }));
  for (const row of rows) claude.sessions.set(row.id, row);
  let zcodeLoads = 0, claudeLoads = 0, zcodePages = 0, claudePages = 0;
  zcode.runtime = async () => ({ cwd: '/tmp', request: async () => { zcodeLoads++; return { sessions }; } });
  claude.discover = async () => { claudeLoads++; };
  const connection = (id, methods, call) => ({ ready: true, provider: pool.catalog.registry[id], supports: method => methods.includes(method), call });
  pool.connections.set('zcode', connection('zcode', ['thread/list'], (_method, params) => { zcodePages++; return zcode.list(params); }));
  pool.connections.set('claude', connection('claude', ['thread/list'], (_method, params) => { claudePages++; return claude.call('thread/list', params); }));
  pool.connections.set('codex', connection('codex', ['thread/list', 'project/list'], async () => ({ data: [], nextCursor: null })));
  for (const [id, root] of [['a', folders[0] + '/'], ['b', folders[1]], ['duplicate-1', folders[2]], ['duplicate-2', folders[2]], ...Array.from({ length: 20 }, (_, i) => ['empty-' + i, '/empty/' + i])]) {
    pool.project('codex', { id, roots: [{ path: root }] });
  }
  const groups = [null, ...pool.projects.keys()], query = { limit: 5, sortKey: 'updated_at' };
  const pages = await Promise.all(groups.map(projectId => pool.call('thread/list', { ...query, projectId })));
  assert.equal(zcodeLoads, 1); assert.equal(claudeLoads, 1);
  assert.equal(zcodePages, groups.length); assert.equal(claudePages, groups.length);
  for (const [index, projectId] of groups.entries()) {
    const expected = projectId === 'a' ? [folders[0]] : projectId === 'b' ? [folders[1]] : projectId === null ? folders.slice(2) : [];
    assert.equal(pages[index].data.length, expected.length ? 5 : 0);
    assert.ok(pages[index].data.every(row => expected.includes(row.cwd) && (row.projectId || null) === projectId));
    if (!expected.length) assert.equal(pages[index].nextCursor, null);
  }
  const first = pages[groups.indexOf('a')];
  const next = await pool.call('thread/list', { ...query, projectId: 'a', cursor: first.nextCursor });
  assert.equal(next.data.length, 5);
  assert.ok(next.data.every(row => row.projectId === 'a' && !first.data.some(previous => previous.id === row.id)));
  assert.equal(zcodeLoads, 1); assert.equal(claudeLoads, 1);
  await pool.call('thread/list', { ...query, projectId: 'a' });
  assert.equal(zcodeLoads, 2); assert.equal(claudeLoads, 2);
  pool.project('codex', { id: 'a', roots: [{ path: '/changed' }] });
  await assert.rejects(pool.call('thread/list', { ...query, projectId: 'a', cursor: next.nextCursor }), error => error.code === 'CONVERSATION_LIST_EXPIRED');
});

test('a workspace remap during listing refreshes the first page and expires a stale continuation', async t => {
  const pool = new AgentPool(), claude = claudeCatalog(t);
  pool.session = {};
  const rows = ['/old', '/new', '/new'].map((cwd, index) => ({ id: randomUUID(), cwd, name: cwd, preview: '', model: 'sonnet', createdAt: 100 - index, updatedAt: 100 - index }));
  for (const row of rows) claude.sessions.set(row.id, row);
  let firstStarted, releaseFirst, scans = 0;
  const started = new Promise(resolve => { firstStarted = resolve; });
  const hold = new Promise(resolve => { releaseFirst = resolve; });
  claude.discover = async () => { if (++scans === 1) { firstStarted(); await hold; } };
  const native = { ready: true, provider: pool.catalog.registry.claude, supports: method => method === 'thread/list', call: (method, params) => claude.call(method, params) };
  pool.connections.set('claude', native);
  pool.project('codex', { id: 'project-a', roots: [{ path: '/old' }] });
  const query = { projectId: 'project-a', limit: 1, sortKey: 'updated_at' };
  const loading = pool.call('thread/list', query);
  await started;
  pool.project('codex', { id: 'project-a', roots: [{ path: '/new' }] });
  releaseFirst();
  const first = await loading;
  assert.equal(scans, 2);
  assert.deepEqual(first.data.map(row => row.id), [agentId('claude', 'thread', rows[1].id)]);
  assert.ok(first.nextCursor);
  let continuationStarted, releaseContinuation;
  const continuation = new Promise(resolve => { continuationStarted = resolve; });
  const wait = new Promise(resolve => { releaseContinuation = resolve; });
  native.call = async (method, params) => {
    const result = await claude.call(method, params);
    continuationStarted(); await wait; return result;
  };
  const next = pool.call('thread/list', { ...query, cursor: first.nextCursor });
  await continuation;
  pool.project('codex', { id: 'project-a', roots: [{ path: '/old' }] });
  releaseContinuation();
  await assert.rejects(next, error => error.code === 'CONVERSATION_LIST_EXPIRED');
  const refreshed = await pool.call('thread/list', query);
  assert.deepEqual(refreshed.data.map(row => row.id), [agentId('claude', 'thread', rows[0].id)]);
});

test('sidebar search merges Codex message matches and provider title matches across pages', async t => {
  const { pool, registry, adapters } = fixture(t);
  registry.codex.methods.push('thread/search');
  await pool.connect({ mode: 'local' });
  const table = '| Error Type | Occurrences | Can Fix? | Notes';
  const titleMatch = { id: 'title-match', updatedAt: 30 };
  const messageMatch = { id: 'message-match', projectId: 'rapidcode', updatedAt: 20 };
  let hasHistorySearch = true;
  let resumeHistory;
  const historyPending = new Promise(resolve => { resumeHistory = resolve; });
  adapters.get('codex').call = async (method, params) => {
    assert.equal(params.searchTerm, table);
    assert.ok(!Object.hasOwn(params, 'projectId'));
    if (method === 'thread/list') return { data: [titleMatch], nextCursor: null };
    assert.equal(method, 'thread/search');
    if (!hasHistorySearch) throw new Error('Invalid request: unknown variant `thread/search`');
    await historyPending;
    return params.cursor
      ? { data: [{ thread: messageMatch }], nextCursor: null }
      : { data: [{ thread: titleMatch }], nextCursor: 'more-history' };
  };
  const query = { limit: 1, searchTerm: table, sortKey: 'updated_at' };
  const previews = [];
  const firstPage = pool.call('thread/list', query, undefined, { onSearchTitles: rows => previews.push(...rows.map(row => row.id)) });
  await new Promise(setImmediate);
  resumeHistory();
  assert.deepEqual(previews.toSorted(), [agentId('sample', 'thread', 'same-chat'), 'title-match'].toSorted());
  const first = await firstPage;
  const second = await pool.call('thread/list', { ...query, cursor: first.nextCursor });
  const third = await pool.call('thread/list', { ...query, cursor: second.nextCursor });
  assert.deepEqual([first, second, third].flatMap(page => page.data.map(thread => thread.id)),
    ['title-match', agentId('sample', 'thread', 'same-chat'), 'message-match']);
  assert.equal(third.data[0].projectId, 'rapidcode');
  assert.equal(third.nextCursor, null);
  hasHistorySearch = false;
  const legacy = await pool.call('thread/list', { ...query, limit: 10 });
  assert.deepEqual(legacy.data.map(thread => thread.id), ['title-match', agentId('sample', 'thread', 'same-chat')]);
  assert.equal(legacy.errors, undefined);
});

test('emoji title search finds unloaded aliases and literal icons across providers and pages', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  const rows = {
    codex: [
      { id: 'unrelated', name: ':red_circle: Unrelated', updatedAt: 60 },
      { id: 'literal', name: '🔴 Regression literal', updatedAt: 50 },
      { id: 'alias', name: ':red_circle: Regression first', updatedAt: 40 }
    ],
    sample: [
      { id: 'older', name: ':large_red_circle: Regression older', updatedAt: 30 },
      { id: 'both', name: ':red_circle: 🔴 Regression duplicate', updatedAt: 20 }
    ]
  };
  for (const [id, adapter] of adapters) adapter.call = async (method, params) => {
    assert.equal(method, 'thread/list');
    const matches = rows[id].filter(row => row.name.includes(params.searchTerm));
    const offset = Number(params.cursor || 0);
    return { data: matches.slice(offset, offset + 1), nextCursor: offset + 1 < matches.length ? String(offset + 1) : null };
  };
  for (const searchTerm of ['🔴 Regression', ':red_circle: Regression']) {
    const found = [], previews = new Set(); let cursor;
    do {
      const page = await pool.call('thread/list', { searchTerm, limit: 1, cursor }, undefined, { onSearchTitles: matches => matches.forEach(row => previews.add(row.id)) });
      found.push(...page.data.map(row => row.id)); cursor = page.nextCursor;
      assert.ok(found.length <= 4);
    } while (cursor);
    const expected = ['literal', 'alias', agentId('sample', 'thread', 'older'), agentId('sample', 'thread', 'both')];
    assert.deepEqual(found, expected);
    assert.deepEqual([...previews].sort(), expected.toSorted());
  }
});

test('emoji title search uses a literal candidate and skips alias scans for providers with normalized search', async t => {
  const { pool, registry, adapters } = fixture(t);
  const { rawThreadTitle, matchesTitleText } = require('../title-icons.js');
  registry.sample.normalizesTitleSearch = true;
  await pool.connect({ mode: 'local' });
  const rows = Array.from({ length: 2000 }, (_, index) => ({ id: `other-${index}`, name: `:red_circle: Other ${index}`, updatedAt: 2000 - index }));
  rows.push({ id: 'encoded', name: ':large_red_circle: Specific regression :warning:', updatedAt: 0 });
  rows.push({ id: 'literal', name: '🔴 Specific regression ⚠️', updatedAt: 0 });
  const calls = [];
  for (const [id, adapter] of adapters) adapter.call = async (method, params) => {
    assert.equal(method, 'thread/list');
    calls.push({ id, search: params.searchTerm });
    const matches = rows.filter(row => id === 'sample' ? matchesTitleText(rawThreadTitle(row), params.searchTerm) : row.name.toLowerCase().includes(params.searchTerm.toLowerCase()));
    const offset = Number(params.cursor || 0);
    return { data: matches.slice(offset, offset + params.limit), nextCursor: offset + params.limit < matches.length ? String(offset + params.limit) : null };
  };
  for (const searchTerm of ['🔴 Specific regression', ':red_circle: Specific regression ⚠️', '🔴 Specific regression :warning:']) {
    calls.length = 0;
    const result = await pool.call('thread/list', { searchTerm, limit: 50 });
    assert.deepEqual(result.data.map(row => row.id).sort(), ['encoded', 'literal', agentId('sample', 'thread', 'encoded'), agentId('sample', 'thread', 'literal')].sort());
    assert.equal(result.nextCursor, null);
    assert.equal(calls.filter(call => call.id === 'sample').length, 1);
    assert.equal(calls.length, 3, `Title search made ${calls.length} provider requests`);
    assert.ok(calls.some(call => call.id === 'codex' && call.search === 'regression'));
  }
});

test('emoji title candidates preserve normalized matches in unloaded previews and titles', async t => {
  const { pool, registry, adapters } = fixture(t);
  registry.sample.defaultEnabled = false;
  await pool.connect({ mode: 'local' });
  const rows = [
    { id: 'multiline', preview: ':red_circle:\nSpecific   regression' },
    { id: 'mixed-icons', name: '🗂️ :red_circle: Another case' },
    { id: 'unicode-case', name: ':red_circle: Étude' },
    { id: 'info', name: ':information_source:info' },
    { id: 'text-variant', name: '⚠︎' },
    { id: 'emoji-only', name: ':red_circle: :warning:' },
    { id: 'nonlatin', name: ':red_circle: 北京' },
    { id: 'unknown-emoji', name: '🗂' },
    { id: 'ordinary', name: 'Specific regression' },
    ...Array.from({ length: 2000 }, (_, index) => ({ id: `other-${index}`, name: `Specific regression ${index}` }))
  ].map((row, index, all) => ({ ...row, updatedAt: all.length - index }));
  let calls = 0;
  const asciiLower = value => value.replace(/[A-Z]/g, char => char.toLowerCase());
  adapters.get('codex').call = async (method, params) => {
    assert.equal(method, 'thread/list'); calls++;
    const matches = rows.filter(row => asciiLower(row.name || row.preview).includes(asciiLower(params.searchTerm)));
    const offset = Number(params.cursor || 0);
    return { data: matches.slice(offset, offset + params.limit), nextCursor: offset + params.limit < matches.length ? String(offset + params.limit) : null };
  };
  for (const [searchTerm, expected] of [
    ['🔴 Specific regression', ['multiline']],
    ['🗂 🔴 Another case', ['mixed-icons']],
    ['🔴 étude', ['unicode-case']],
    ['ℹinfo', ['info']],
    ['⚠️', ['text-variant', 'emoji-only']],
    ['🔴 ⚠️', ['emoji-only']],
    ['🔴 北京', ['nonlatin']],
    ['🗂️', ['mixed-icons', 'unknown-emoji']]
  ]) {
    calls = 0;
    const result = await pool.call('thread/list', { searchTerm, limit: 50 });
    assert.deepEqual(result.data.map(row => row.id), expected, searchTerm);
    assert.equal(result.nextCursor, null);
    assert.ok(calls <= 13, `Search ${searchTerm} made ${calls} requests`);
  }
});

test('completed project refreshes remove obsolete groups and partial or stale catalogs keep valid folders', async t => {
  const { pool, registry, adapters } = fixture(t);
  registry.sample.methods = registry.sample.methods.filter(method => !method.startsWith('project/'));
  await pool.connect({ mode: 'local' });
  const old = { id: 'removed', roots: [{ path: '/work/old' }] }, current = { id: 'retained', roots: [{ path: '/work/current' }] };
  pool.project('codex', old);
  adapters.get('codex').call = async () => ({ data: [current], nextCursor: null });
  await pool.call('project/list');
  assert.equal(pool.projects.has(old.id), false);
  assert.equal(pool.thread('sample', { id: 'old-workspace', cwd: '/work/old' }).projectId, undefined);
  pool.project('codex', old);
  adapters.get('codex').call = async (_method, params) => {
    if (params.cursor) throw new Error('Catalog page unavailable');
    return { data: [current], nextCursor: 'more-native-projects' };
  };
  const page = await pool.call('project/list', { limit: 1 });
  assert.ok(pool.projects.has(old.id), 'a partial project catalog must retain undiscovered groups');
  await assert.rejects(pool.call('project/list', { limit: 1, cursor: page.nextCursor }), /Catalog page unavailable/);
  assert.ok(pool.projects.has(old.id), 'a failed later catalog page must retain cached groups');
  let release, started;
  const held = new Promise(resolve => { started = resolve; });
  adapters.get('codex').call = async () => { started(); return new Promise(resolve => { release = () => resolve({ data: [old], nextCursor: null }); }); };
  const stale = pool.call('project/list'); await held;
  adapters.get('codex').call = async () => ({ data: [current], nextCursor: null });
  await pool.call('project/list'); release(); await stale;
  assert.equal(pool.projects.has(old.id), false, 'an older catalog reply must not restore a removed group');
  assert.ok(pool.projects.has(current.id));
});

test('direct message reads preserve wrapped identities and reject foreign or invalid item lists', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  for (const provider of ['codex', 'sample']) {
    const adapter = adapters.get(provider);
    adapter.call = async (method, params) => {
      adapter.calls.push({ method, params });
      return { data: [{ turnId: 'same-turn', item: { id: 'same-item', type: 'agentMessage', text: 'Pinned' }, startedAtMs: 1234 }] };
    };
    const params = { threadId: agentId(provider, 'thread', 'same-chat'), turnId: agentId(provider, 'turn', 'same-turn'), itemIds: [agentId(provider, 'item', 'same-item')] };
    const result = await pool.call('thread/items/read', params);
    assert.deepEqual(adapter.calls.at(-1), { method: 'thread/items/read', params: { threadId: 'same-chat', turnId: 'same-turn', itemIds: ['same-item'] } });
    assert.deepEqual(result.data, [{ turnId: params.turnId, item: { id: params.itemIds[0], type: 'agentMessage', text: 'Pinned' }, startedAtMs: 1234 }]);
  }
  const adapter = adapters.get('sample'), count = adapter.calls.length;
  const base = { threadId: agentId('sample', 'thread', 'same-chat'), turnId: agentId('sample', 'turn', 'same-turn') };
  for (const itemIds of [null, 'same-item', [], [null], [''], Array(101).fill('same-item')]) {
    await assert.rejects(pool.call('thread/items/read', { ...base, itemIds }), /Invalid message/);
  }
  await assert.rejects(pool.call('thread/items/read', { ...base, itemIds: ['same-item'] }), /another coding agent/);
  await assert.rejects(pool.call('thread/items/read', { ...base, itemIds: [agentId('sample', 'turn', 'same-item')] }), /Invalid item/);
  assert.equal(adapter.calls.length, count);
});

test('simultaneous questions with identical native IDs can be answered independently and expire on reconnect', async t => {
  const { pool, adapters } = fixture(t), events = [];
  pool.on('notification', event => events.push(event));
  await pool.connect({ mode: 'local' });
  const question = { id: 1, method: 'item/tool/requestUserInput', params: { threadId: 'same-chat', turnId: 'same-turn' } };
  for (const adapter of adapters.values()) adapter.emit('notification', question);
  assert.notEqual(events[0].id, events[1].id); assert.notEqual(events[0].params.threadId, events[1].params.threadId);
  assert.ok(events.every(event => event.machine === 'access:local'));
  const old = events[1].id;
  await pool.respond(events[0].id, { text: 'codex answer' });
  await pool.respond(events[1].id, { text: 'sample answer' });
  assert.deepEqual(adapters.get('codex').answers, [{ nativeId: 1, result: { text: 'codex answer' } }]);
  assert.deepEqual(adapters.get('sample').answers, [{ nativeId: 1, result: { text: 'sample answer' } }]);
  adapters.get('sample').emit('notification', question);
  adapters.get('sample').emit('notification', { method: 'serverRequest/resolved', params: { requestId: 1 } });
  assert.equal(events.at(-1).params.requestId, events.at(-2).id);
  await pool.connect({ mode: 'local' });
  adapters.get('sample').emit('notification', question);
  assert.notEqual(events.at(-1).id, old);
  await assert.rejects(pool.respond(old, {}), /no longer pending/);
});

test('losing one agent leaves the other running and releases only its own wake lock', async t => {
  const { pool, adapters } = fixture(t), locks = new Map(), events = [];
  let lockId = 0; const stopped = [];
  pool.on('connection', ({ provider, connection }) => locks.set(provider, new AgentWakeLock({ start: () => ++lockId, stop: id => stopped.push(id) }, connection)));
  pool.on('notification', event => events.push(event));
  await pool.connect({ mode: 'local' });
  for (const adapter of adapters.values()) adapter.emit('notification', { method: 'turn/started', params: { threadId: 'same-chat', turn: { id: 'same-turn' } } });
  const survivingLock = locks.get('codex').id;
  adapters.get('sample').disconnect();
  adapters.get('sample').emit('notification', { method: 'connection/closed', params: { message: 'Sample stopped' } });
  assert.equal(events.at(-1).method, 'provider/closed'); assert.equal(events.at(-1).provider, 'sample');
  assert.equal(locks.get('sample').id, null); assert.equal(locks.get('codex').id, survivingLock);
  assert.ok(!stopped.includes(survivingLock)); assert.ok(pool.ready);
  await pool.call('thread/read', { threadId: 'same-chat' });
  await assert.rejects(pool.call('thread/read', { threadId: agentId('sample', 'thread', 'same-chat') }), /not connected/);
});

test('merged pagination retains both histories in updated order, supports repeated cursors and detects stale cursors', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  for (const [id, adapter] of adapters) adapter.call = async (_method, params) => {
    const pages = id === 'codex' ? [[{ id: 'a', updatedAt: 40 }], [{ id: 'b', updatedAt: 10 }]] : [[], [{ id: 'a', updatedAt: 30 }, { id: 'b', updatedAt: 20 }]];
    const index = Number(params.cursor || 0);
    return { data: pages[index], nextCursor: index === 0 ? '1' : null };
  };
  const query = { limit: 1, sortKey: 'updated_at' };
  const first = await pool.call('thread/list', query);
  assert.equal(first.data[0].updatedAt, 40);
  const second = await pool.call('thread/list', { ...query, cursor: first.nextCursor });
  assert.equal(second.data[0].updatedAt, 30);
  assert.deepEqual((await pool.call('thread/list', { ...query, cursor: first.nextCursor })).data, second.data);
  const third = await pool.call('thread/list', { ...query, cursor: second.nextCursor });
  const fourth = await pool.call('thread/list', { ...query, cursor: third.nextCursor });
  assert.equal(third.data[0].updatedAt, 20); assert.equal(fourth.data[0].updatedAt, 10); assert.equal(fourth.nextCursor, null);
  adapters.get('sample').disconnect();
  await assert.rejects(pool.call('thread/list', { ...query, cursor: first.nextCursor }), /list expired/);
});

test('default model and explicit service context route correctly; settings and invalid IDs fail before replacing connections', async t => {
  const { pool, registry, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  const session = pool.session;
  const id = agentId('sample', 'model', '');
  await pool.call('thread/start', { model: id });
  assert.equal(adapters.get('sample').calls.at(-1).params.model, undefined);
  await pool.call('skills/list', { cwds: ['/tmp'] }, undefined, { provider: 'sample' });
  assert.equal(adapters.get('sample').calls.at(-1).method, 'skills/list');
  assert.deepEqual(agentTarget(agentId('sample', 'thread', 'native:/聊天%'), 'thread'), { provider: 'sample', value: 'native:/聊天%' });
  assert.throws(() => agentTarget(id, 'thread'), /Invalid thread/);
  const options = poolOptions({ mode: 'local', providerOptions: { sample: { executablePath: '/tmp/sample' } } }, registry);
  assert.deepEqual(poolOptions(options, registry), options);
  await assert.rejects(pool.connect({ provider: 'missing' }), /Unsupported/);
  await assert.rejects(pool.connect({ providerOptions: { missing: {} } }), /Unsupported/);
  assert.equal(pool.session, session); assert.ok(pool.ready);
});

test('optional agent startup failure leaves a usable Codex connection and visible provider error', async t => {
  const { pool, registry } = fixture(t);
  registry.sample.create = () => Object.assign(new EventEmitter(), { ready: false, connect: async () => { throw new Error('Not installed'); }, disconnect() {} });
  await pool.connect({ mode: 'local' });
  assert.equal(pool.describe('sample').error, 'Not installed'); assert.equal(pool.describe('sample').connected, false);
  assert.ok(pool.describe('codex').connected);
  assert.equal((await pool.call('thread/list')).data.length, 1);
});

test('schedules on both agents preserve models and settings; a queued chat only blocks its own schedule', async t => {
  const { pool, adapters } = fixture(t);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-pool-schedule-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  await pool.connect({ mode: 'local' });
  const store = new ScheduleStore(path.join(directory, 'schedules.json'));
  for (const provider of ['codex', 'sample']) {
    const thread = { id: agentId(provider, 'thread', 'same-chat'), cwd: '/tmp' };
    const model = agentId(provider, 'model', 'shared-model');
    store.enqueue({ machine: pool.machine, draftId: provider, text: 'Later', images: [], input: [{ type: 'text', text: 'Later' }], access: { sandbox: 'read-only', approvalPolicy: 'never' }, mode: 'default', model, thread, turnSettings: { threadId: thread.id, model, effort: 'high', sandboxPolicy: { type: 'readOnly' } } }, 1, 1000);
  }
  let blocked = true;
  const scheduler = new Scheduler({ store, connection: pool, available: () => true, machine: () => pool.machine, blocked: threadId => blocked && threadId === 'same-chat' });
  await scheduler.tick(3601001);
  assert.deepEqual(store.tasks.map(task => task.status), ['pending', 'sent']);
  assert.ok(!adapters.get('codex').calls.some(call => call.method === 'turn/start'));
  assert.deepEqual(adapters.get('sample').calls.find(call => call.method === 'turn/start').params, { threadId: 'same-chat', model: 'shared-model', effort: 'high', sandboxPolicy: { type: 'readOnly' }, input: [{ type: 'text', text: 'Later' }] });
  blocked = false;
  await scheduler.tick(3601002);
  assert.ok(store.tasks.every(task => task.status === 'sent'));
  assert.equal(adapters.get('codex').calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(adapters.get('sample').calls.filter(call => call.method === 'turn/start').length, 1);
});

test('shared catalogs and histories preserve healthy results and identify a failing provider', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  adapters.get('sample').call = async () => { throw new Error('Sample unavailable'); };
  for (const method of ['model/list', 'collaborationMode/list', 'thread/list', 'project/list']) {
    const healthy = adapters.get('codex');
    const original = healthy.call;
    healthy.call = async () => ({ data: [method === 'model/list' ? { model: 'healthy' } : { id: 'healthy' }], nextCursor: null });
    const result = await pool.call(method);
    assert.equal(result.data.length, 1, method);
    assert.deepEqual(result.errors, [{ provider: 'sample', message: 'Sample unavailable' }]);
    healthy.call = original;
  }
  adapters.get('codex').call = async () => { throw new Error('Codex unavailable'); };
  for (const method of ['thread/list', 'model/list']) await assert.rejects(pool.call(method), error => {
    assert.match(error.message, /Codex unavailable/);
    assert.deepEqual(error.providerErrors, [{ provider: 'codex', message: 'Codex unavailable' }, { provider: 'sample', message: 'Sample unavailable' }]);
    return true;
  });
});

test('merged conversation cursors can change page size without losing buffered rows', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  for (const [provider, adapter] of adapters) {
    const rows = Array.from({ length: 6 }, (_, i) => ({ id: provider + i, updatedAt: 20 - 2 * i - Number(provider === 'sample') }));
    adapter.call = async (_method, { limit, cursor }) => {
      const start = Number(cursor || 0), end = start + limit;
      return { data: rows.slice(start, end), nextCursor: end < rows.length ? String(end) : null };
    };
  }
  const first = await pool.call('thread/list', { limit: 7 });
  const second = await pool.call('thread/list', { limit: 3, cursor: first.nextCursor });
  const last = await pool.call('thread/list', { limit: 3, cursor: second.nextCursor });
  assert.deepEqual([...first.data, ...second.data, ...last.data].map(row => row.updatedAt), Array.from({ length: 12 }, (_, i) => 20 - i));
  assert.equal(last.nextCursor, null);
});

test('a failed provider during pagination does not discard the other provider’s remaining history', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  adapters.get('codex').call = async (_method, params) => ({ data: [{ id: params.cursor ? 'older' : 'newer', updatedAt: params.cursor ? 10 : 40 }], nextCursor: params.cursor ? null : 'next' });
  let sampleCalls = 0;
  adapters.get('sample').call = async () => {
    if (++sampleCalls > 1) throw new Error('Sample page unavailable');
    return { data: [{ id: 'sample', updatedAt: 30 }], nextCursor: 'next' };
  };
  const first = await pool.call('thread/list', { limit: 1 });
  const second = await pool.call('thread/list', { limit: 1, cursor: first.nextCursor });
  const third = await pool.call('thread/list', { limit: 1, cursor: second.nextCursor });
  assert.equal(first.data[0].id, 'newer'); assert.equal(second.data[0].provider, 'sample'); assert.equal(third.data[0].id, 'older');
  assert.deepEqual(third.errors, [{ provider: 'sample', message: 'Sample page unavailable' }]);
  assert.equal(third.nextCursor, null);
});

test('a failed last provider page can be retried on the same merged cursor', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  adapters.get('codex').call = async () => ({ data: [], nextCursor: null });
  let failing = true;
  adapters.get('sample').call = async (_method, params) => {
    if (!params.cursor) return { data: [{ id: 'recent' }], nextCursor: 'older' };
    if (failing) throw new Error('Older page unavailable');
    return { data: [{ id: 'older' }], nextCursor: null };
  };
  const first = await pool.call('thread/list', { limit: 1 });
  const params = { limit: 1, cursor: first.nextCursor };
  await assert.rejects(pool.call('thread/list', params), error => {
    assert.deepEqual(error.providerErrors, [{ provider: 'sample', message: 'Older page unavailable' }]);
    return true;
  });
  failing = false;
  const retry = await pool.call('thread/list', params);
  assert.equal(retry.data[0].id, agentId('sample', 'thread', 'older'));
  assert.equal(retry.nextCursor, null);
  assert.deepEqual(retry.providers, ['sample']);
});

test('recovery retries only the failed agent, coalesces requests, and preserves active chats and questions', async t => {
  const { pool, adapters, registry } = fixture(t), events = [];
  pool.on('notification', event => events.push(event));
  await pool.connect({ mode: 'local' });
  const codex = adapters.get('codex'), sample = adapters.get('sample'), session = pool.session, driverSession = pool.connectionFor('codex').session;
  codex.emit('notification', { method: 'turn/started', params: { threadId: 'same-chat', turn: { id: 'running' } } });
  codex.emit('notification', { id: 1, method: 'item/tool/requestUserInput', params: { threadId: 'same-chat' } });
  const questionId = events.at(-1).id;
  sample.disconnect();
  sample.emit('notification', { method: 'connection/closed', params: { message: 'Sample stopped' } });
  const create = registry.sample.create; let finish;
  registry.sample.create = () => {
    const adapter = create();
    adapter.connect = async () => { await new Promise(resolve => { finish = resolve; }); adapter.ready = true; };
    return adapter;
  };
  const first = pool.recover(), second = pool.recover();
  assert.equal(first, second); finish();
  assert.deepEqual(await first, { reused: true, reconnected: ['sample'] });
  assert.equal(pool.session, session); assert.equal(pool.connectionFor('codex').session, driverSession);
  assert.equal(adapters.get('codex'), codex); assert.equal(codex.disconnects, 0); assert.ok(codex.ready);
  await pool.respond(questionId, { text: 'Still pending' });
  assert.equal(codex.answers[0].result.text, 'Still pending');
  assert.equal(events.at(-1).method, 'providers/updated'); assert.deepEqual(events.at(-1).params.reconnected, ['sample']);
  const count = events.length;
  assert.deepEqual(await pool.recover(), { reused: true, reconnected: [] }); assert.equal(events.length, count);
});

test('failed recovery reports its provider without closing healthy agents or accepting late recovery results', async t => {
  const { pool, adapters, registry } = fixture(t), events = [];
  pool.on('notification', event => events.push(event));
  await pool.connect({ mode: 'local' });
  adapters.get('sample').disconnect();
  const create = registry.sample.create;
  registry.sample.create = () => { const adapter = create(); adapter.connect = async () => { throw new Error('Retry failed'); }; return adapter; };
  await pool.recover();
  assert.ok(pool.describe('codex').connected); assert.equal(adapters.get('codex').disconnects, 0);
  assert.equal(pool.describe('sample').error, 'Retry failed'); assert.equal(events.at(-1).method, 'providers/updated');
  let finish;
  registry.sample.create = () => { const adapter = create(); adapter.connect = async () => { await new Promise(resolve => { finish = resolve; }); adapter.ready = true; }; return adapter; };
  const pending = pool.recover();
  registry.sample.create = create;
  await pool.connect({ mode: 'local' });
  const count = events.length; finish();
  await assert.rejects(pending, /connections changed/);
  assert.equal(events.length, count); assert.ok(pool.describe('sample').connected); assert.equal(pool.describe('sample').error, null);
});

test('recovery does not restart an agent whose initial connection is still pending', async t => {
  const { pool, adapters, registry } = fixture(t);
  const create = registry.sample.create; let finish;
  registry.sample.create = () => {
    const adapter = create();
    adapter.connect = async () => { await new Promise(resolve => { finish = resolve; }); adapter.ready = true; };
    return adapter;
  };
  const connecting = pool.connect({ mode: 'local' });
  await Promise.resolve();
  const sample = adapters.get('sample');
  assert.ok(pool.ready); assert.equal(sample.ready, false);
  assert.deepEqual(await pool.recover(), { reused: true, reconnected: [] });
  assert.equal(adapters.get('sample'), sample); assert.equal(sample.disconnects, 0);
  finish(); await connecting;
  assert.ok(pool.describe('sample').connected);
});

test('agent enable preferences validate before mutation and respect descriptor defaults', async t => {
  const { pool, adapters, registry } = fixture(t);
  registry.sample.defaultEnabled = false;
  await pool.connect({ mode: 'local' });
  assert.equal(pool.describe('sample').enabled, false); assert.equal(adapters.has('sample'), false);
  const session = pool.session;
  for (const enabled of ['false', 0, null]) {
    await assert.rejects(pool.reconfigure({ mode: 'local', providerOptions: { sample: { enabled } } }), /Invalid agent settings/);
  }
  await assert.rejects(pool.reconfigure({ mode: 'local', providerOptions: { missing: { enabled: true } } }), /Unsupported coding agent/);
  assert.equal(pool.session, session); assert.equal(adapters.get('codex').disconnects, 0);
  const options = poolOptions({ mode: 'local', providerOptions: { codex: { enabled: false }, sample: { enabled: true, executablePath: process.execPath } } }, registry);
  assert.deepEqual(poolOptions(JSON.parse(JSON.stringify(options)), registry), options);
  await pool.reconfigure(options);
  assert.equal(pool.describe('codex').enabled, false); assert.equal(pool.describe('sample').connected, true);
});

test('disabled agents stay stopped while unrelated chats and questions survive disabling and reenabling', async t => {
  const { pool, adapters } = fixture(t), events = [];
  pool.on('notification', event => events.push(event));
  await pool.connect({ mode: 'local' });
  const session = pool.session, codex = adapters.get('codex'), sample = adapters.get('sample');
  const codexSession = pool.connectionFor('codex').session;
  codex.emit('notification', { method: 'turn/started', params: { threadId: 'running', turn: { id: 'turn' } } });
  codex.emit('notification', { id: 1, method: 'item/tool/requestUserInput', params: { threadId: 'running' } });
  const questionId = events.at(-1).id;
  const options = { mode: 'local', providerOptions: { sample: { enabled: false } } };
  const disabled = await pool.reconfigure(options);
  assert.equal(disabled.connected, true); assert.equal(sample.disconnects, 1);
  assert.equal(pool.describe('sample').enabled, false); assert.equal(pool.describe('sample').connected, false);
  assert.equal(pool.session, session); assert.equal(pool.connectionFor('codex').session, codexSession);
  assert.deepEqual(await pool.recover(), { reused: true, reconnected: [] });
  assert.equal(adapters.get('sample'), sample);
  await pool.respond(questionId, { text: 'Keep working' });
  assert.equal(codex.answers[0].result.text, 'Keep working'); assert.equal(codex.disconnects, 0);
  const enabled = await pool.reconfigure({ mode: 'local', providerOptions: { sample: { enabled: true } } });
  assert.deepEqual(enabled.reconnected, ['sample']); assert.notEqual(adapters.get('sample'), sample);
  assert.equal(pool.session, session); assert.equal(adapters.get('codex'), codex); assert.equal(codex.disconnects, 0);
  assert.ok(events.some(event => event.method === 'provider/closed' && event.params.reconfigured && event.params.disabled));
});

test('all agents may be disabled and later enabled without recovery relaunching disabled adapters', async t => {
  const { pool, adapters } = fixture(t);
  const off = { mode: 'local', providerOptions: { codex: { enabled: false }, sample: { enabled: false } } };
  assert.equal((await pool.connect(off)).connected, false); assert.equal(adapters.size, 0);
  const session = pool.session;
  assert.ok(pool.listProviders().every(provider => !provider.enabled && !provider.connected));
  assert.deepEqual(await pool.recover(), { reused: true, reconnected: [] });
  await pool.reconfigure({ ...off, providerOptions: { ...off.providerOptions, codex: { enabled: true } } });
  assert.ok(pool.ready); assert.equal(adapters.has('sample'), false); assert.equal(pool.session, session);
  await pool.reconfigure(off);
  assert.equal(pool.ready, false); assert.equal(adapters.get('codex').disconnects, 1);
  await pool.recover(); assert.equal(adapters.has('sample'), false);
});

test('changing one executable restarts only that agent and rejects physical changes before stopping drivers', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  const codex = adapters.get('codex'), sample = adapters.get('sample'), session = pool.session;
  await pool.reconfigure({ mode: 'local', providerOptions: { sample: { executablePath: process.execPath } } });
  assert.equal(sample.disconnects, 1); assert.notEqual(adapters.get('sample'), sample);
  assert.equal(adapters.get('codex'), codex); assert.equal(codex.disconnects, 0); assert.equal(pool.session, session);
  await assert.rejects(pool.reconfigure({ mode: 'ssh' }), /requires a new connection/);
  assert.equal(codex.disconnects, 0); assert.equal(pool.session, session);
});

test('registered ZCode stays disabled by default and preserves its executable setting offline', async t => {
  const pool = new AgentPool(); t.after(() => pool.disconnect());
  const initial = pool.listProviders().find(provider => provider.id === 'zcode');
  assert.equal(initial.available, true); assert.equal(initial.enabled, false);
  const options = poolOptions({ mode: 'local', providerOptions: { codex: { enabled: false }, zcode: { enabled: false, executablePath: process.execPath } } });
  assert.deepEqual(poolOptions(JSON.parse(JSON.stringify(options))), options);
  assert.equal((await pool.connect(options)).connected, false);
  assert.equal(pool.connections.size, 0); assert.deepEqual(pool.launchOptions, []);
  const zcode = pool.describe('zcode');
  assert.equal(zcode.enabled, false); assert.equal(zcode.available, true); assert.equal(zcode.connected, false);
  await pool.recover(); assert.equal(pool.connections.size, 0);
});

test('disabled agent warnings are removed and do not follow a full machine reconnect', async t => {
  const { pool } = fixture(t);
  await pool.connect({ mode: 'local' });
  pool.errors.set('sample', 'Old machine failure');
  assert.equal(pool.describe('sample').error, 'Old machine failure');
  const off = { mode: 'local', providerOptions: { sample: { enabled: false } } };
  assert.equal(pool.listProviders(off).find(provider => provider.id === 'sample').error, null);
  await pool.connect(off);
  assert.equal(pool.describe('sample').error, null); assert.equal(pool.errors.has('sample'), false);
});

test('disabling an agent during recovery ignores its late initialization and leaves healthy work untouched', async t => {
  const { pool, registry, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  const codex = adapters.get('codex'); adapters.get('sample').disconnect();
  const create = registry.sample.create; let finish;
  registry.sample.create = () => {
    const adapter = create(); adapter.connect = async () => { await new Promise(resolve => { finish = resolve; }); adapter.ready = true; }; return adapter;
  };
  const recovery = pool.recover();
  await pool.reconfigure({ mode: 'local', providerOptions: { sample: { enabled: false } } });
  finish(); await recovery;
  assert.equal(pool.describe('sample').enabled, false); assert.equal(pool.describe('sample').connected, false);
  assert.equal(pool.describe('sample').error, null); assert.equal(adapters.get('codex'), codex); assert.equal(codex.disconnects, 0);
});

test('synced Codex aliases route native calls and normalize replies and events while preserving turn and item IDs', async t => {
  const { pool, adapters } = fixture(t), events = [];
  pool.on('notification', event => events.push(event));
  await pool.connect({ mode: 'local' });
  pool.setThreadAliases({ 'logical-chat': { nativeId: 'native-current', retiredNativeIds: ['native-retired'] } });
  const codex = adapters.get('codex');
  codex.call = async (method, params) => {
    codex.calls.push({ method, params });
    if (method === 'thread/turns/list') return { data: [{ id: 'stable-turn', items: [{ id: 'stable-item', type: 'agentMessage', text: 'Pinned answer' }] }], nextCursor: null };
    return { thread: { id: params.threadId, cwd: '/tmp', turns: [{ id: 'stable-turn', items: [{ id: 'stable-item', type: 'agentMessage', text: 'Pinned answer' }] }] } };
  };
  const result = await pool.call('thread/resume', { threadId: 'logical-chat', excludeTurns: true });
  assert.equal(codex.calls.at(-1).params.threadId, 'native-current');
  assert.equal(result.thread.id, 'logical-chat');
  assert.equal(result.thread.turns[0].id, 'stable-turn'); assert.equal(result.thread.turns[0].items[0].id, 'stable-item');
  for (const alias of ['native-current', 'native-retired']) {
    const linked = await pool.call('thread/read', { threadId: alias });
    assert.equal(codex.calls.at(-1).params.threadId, 'native-current');
    assert.equal(linked.thread.id, 'logical-chat');
    assert.equal(linked.requestedThreadId, alias);
  }
  const history = await pool.call('thread/turns/list', { threadId: 'logical-chat' });
  assert.equal(codex.calls.at(-1).params.threadId, 'native-current');
  assert.equal(history.data[0].id, 'stable-turn'); assert.equal(history.data[0].items[0].id, 'stable-item');
  codex.emit('notification', { method: 'item/completed', params: { threadId: 'native-current', turnId: 'stable-turn', item: { id: 'stable-item', type: 'agentMessage', text: 'Pinned answer' }, thread: { id: 'native-current' }, turn: { id: 'stable-turn', items: [{ id: 'stable-item' }] } } });
  const event = events.at(-1);
  assert.equal(event.params.threadId, 'logical-chat'); assert.equal(event.params.thread.id, 'logical-chat');
  assert.equal(event.params.turnId, 'stable-turn'); assert.equal(event.params.turn.id, 'stable-turn');
  assert.equal(event.params.item.id, 'stable-item'); assert.equal(event.params.turn.items[0].id, 'stable-item');
  const count = events.length;
  for (const id of ['native-retired', 'logical-chat']) {
    const stale = { method: 'turn/completed', params: { threadId: id, turn: { id: 'stable-turn', status: 'completed' } } };
    assert.equal(pool.notification('codex', stale), null);
    codex.emit('notification', stale);
    assert.equal(events.length, count);
  }
  const sample = adapters.get('sample');
  await pool.call('thread/read', { threadId: agentId('sample', 'thread', 'logical-chat') });
  assert.equal(sample.calls.at(-1).params.threadId, 'logical-chat');
  sample.emit('notification', { method: 'item/completed', params: { threadId: 'native-current', turnId: 'stable-turn', item: { id: 'stable-item' } } });
  assert.equal(events.at(-1).params.threadId, agentId('sample', 'thread', 'native-current'));
  assert.equal(events.at(-1).params.item.id, agentId('sample', 'item', 'stable-item'));
});

test('conversation lists expose only the active Codex alias and preserve colliding IDs from other providers', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  pool.setThreadAliases({ 'logical-chat': { nativeId: 'native-current', retiredNativeIds: ['native-retired'] } });
  const rows = ['logical-chat', 'native-retired', 'native-current', 'unrelated-chat'].map((id, index) => ({ id, updatedAt: 100 - index, path: '/fixture/' + id }));
  for (const adapter of adapters.values()) adapter.call = async () => ({ data: rows, nextCursor: null });
  const merged = await pool.call('thread/list', { limit: 50 });
  const codex = merged.data.filter(thread => thread.provider === 'codex'), sample = merged.data.filter(thread => thread.provider === 'sample');
  assert.deepEqual(codex.map(thread => thread.id).sort(), ['logical-chat', 'unrelated-chat']);
  assert.equal(codex.find(thread => thread.id === 'logical-chat').path, '/fixture/native-current');
  assert.deepEqual(sample.map(thread => thread.id), rows.map(thread => agentId('sample', 'thread', thread.id)));
  const direct = await pool.call('thread/list', { provider: 'codex', limit: 50 });
  assert.deepEqual(direct.data.map(thread => thread.id), ['logical-chat', 'unrelated-chat']);
});

test('disconnect clears Codex aliases and saved aliases can be restored without changing other providers', async t => {
  const { pool, adapters } = fixture(t);
  const records = { 'logical-chat': { nativeId: 'native-current', retiredNativeIds: ['native-retired'] } };
  const persisted = JSON.stringify(records);
  await pool.connect({ mode: 'local' }); pool.setThreadAliases(records);
  pool.disconnect();
  assert.equal(pool.threadIdentity('codex', 'native-current'), 'native-current');
  assert.equal(pool.threadIdentity('codex', 'native-retired'), 'native-retired');
  assert.equal(pool.nativeParams('codex', { threadId: 'logical-chat' }).threadId, 'logical-chat');
  await pool.connect({ mode: 'local' });
  assert.equal(pool.threadIdentity('codex', 'native-current'), 'native-current');
  pool.setThreadAliases(JSON.parse(persisted));
  await pool.call('thread/read', { threadId: 'logical-chat' });
  assert.equal(adapters.get('codex').calls.at(-1).params.threadId, 'native-current');
  assert.equal(pool.threadIdentity('codex', 'native-retired'), 'logical-chat');
  assert.equal(pool.threadIdentity('sample', 'native-current'), agentId('sample', 'thread', 'native-current'));
  pool.setThreadAliases({});
  assert.equal(pool.threadIdentity('codex', 'native-current'), 'native-current');
});

test('alias replacement invalidates buffered native conversation pages', async t => {
  const { pool, adapters } = fixture(t);
  await pool.connect({ mode: 'local' });
  adapters.get('codex').call = async () => ({ data: [{ id: 'logical-chat', updatedAt: 100 }, { id: 'native-retired', updatedAt: 90 }, { id: 'native-current', updatedAt: 80 }], nextCursor: null });
  adapters.get('sample').call = async () => ({ data: [{ id: 'sample-chat', updatedAt: 200 }], nextCursor: null });
  const first = await pool.call('thread/list', { limit: 1 });
  assert.ok(first.nextCursor);
  pool.setThreadAliases({ 'logical-chat': { nativeId: 'native-current', retiredNativeIds: ['native-retired'] } });
  await assert.rejects(pool.call('thread/list', { limit: 1, cursor: first.nextCursor }), /list expired/);
});

test('an evicted ZCode snapshot expires the entire retained project cursor', async t => {
  const pool = new AgentPool(), zcode = new ZCodeConnection();
  t.after(() => zcode.disconnect());
  pool.session = {}; zcode.ready = true; zcode.session = {}; zcode.options = { localCwd: '/tmp' };
  const folders = ['/tmp/project-a', '/tmp/project-b'];
  const sessions = Array.from({ length: 8 }, (_, index) => ({ sessionId: `z-${index}`, workspace: { workspacePath: folders[Math.floor(index / 4)] }, updatedAt: (100 - index) * 1000 }));
  zcode.runtime = async () => ({ cwd: '/tmp', request: async () => ({ sessions }) });
  const connection = (id, methods, call) => ({ ready: true, provider: { id, normalizesTitleSearch: true }, supports: method => methods.includes(method), call });
  pool.connections.set('zcode', connection('zcode', ['thread/list'], (method, params) => zcode.list(params)));
  pool.connections.set('codex', connection('codex', ['thread/list', 'project/list'], async (method, params) => ({ data: [{ id: `c-${params.projectId}-${params.cursor || 0}`, projectId: params.projectId, updatedAt: 1 }], nextCursor: Number(params.cursor || 0) < 3 ? String(Number(params.cursor || 0) + 1) : null })));
  pool.project('codex', { id: 'A', roots: [{ path: folders[0] }] });
  pool.project('codex', { id: 'B', roots: [{ path: folders[1] }] });
  const params = { limit: 1, sortKey: 'updated_at' };
  const first = await pool.call('thread/list', { ...params, projectId: 'A' });
  assert.equal(first.data[0].provider, 'zcode');
  const nativeCursor = pool.pages.get(first.nextCursor).cursors.get('zcode');
  for (let index = 0; index < 33; index++) await pool.call('thread/list', { ...params, projectId: 'B' });
  assert.ok(pool.pages.has(first.nextCursor));
  const expired = error => error.code === 'CONVERSATION_LIST_EXPIRED' && error.providerErrors === undefined;
  await assert.rejects(pool.call('thread/list', { ...params, projectId: 'A', cursor: first.nextCursor }), expired);
  const reloaded = await pool.call('thread/list', { ...params, projectId: 'A' });
  assert.equal(reloaded.data[0].id, first.data[0].id);
  const next = await pool.call('thread/list', { ...params, projectId: 'A', cursor: reloaded.nextCursor });
  assert.equal(next.data[0].provider, 'zcode');
  assert.notEqual(next.data[0].id, first.data[0].id);
  pool.connections.delete('codex');
  await assert.rejects(pool.call('thread/list', { ...params, cursor: nativeCursor }), expired);
});

test('ZCode workflow and quit guards target only the native command of that provider', t => {
  const { pool } = fixture(t);
  const params = { expectedRun: { commandId: agentId('zcode', 'turn', 'owner:1'), historyEpoch: 'log' } };
  assert.deepEqual(pool.nativeParams('zcode', params).expectedRun, { commandId: 'owner:1', historyEpoch: 'log' });
  assert.throws(() => pool.nativeParams('zcode', { expectedRun: { commandId: 'agent:claude:turn:other' } }), /another coding agent/);
});

test('Claude follow-ups use the verified native turn ID', t => {
  const { pool } = fixture(t);
  const params = { expectedCompletedTurnId: agentId('claude', 'turn', 'completed') };
  assert.equal(pool.nativeParams('claude', params).expectedCompletedTurnId, 'completed');
  assert.throws(() => pool.nativeParams('zcode', params), /another coding agent/);
});
