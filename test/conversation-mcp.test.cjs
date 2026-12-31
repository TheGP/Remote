const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createConversationMcp } = require('../conversation-mcp.cjs');
const { AgentPool, agentId } = require('../agent-pool.cjs');
const { ZCodeConnection, threadId } = require('../zcode.cjs');

async function fixture(t, machine = 'access:remote:22') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-mcp-'));
  const thread = { id: 'chat', name: ':red_circle: Update', cwd: '/workspace', projectId: 'p', path: '/history/chat.jsonl', createdAt: 5, updatedAt: 6 };
  const calls = [];
  const connection = {
    ready: true, session: {}, machine, projects: new Map([['p', { name: 'App' }]]),
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'thread/list') return { data: [thread, { id: 'archived' }], nextCursor: params.cursor ? null : 'opaque' };
      if (method === 'thread/read') return { thread: { ...thread, id: params.threadId } };
      assert.equal(method, 'thread/turns/list');
      assert.equal(params.itemsView, 'full');
      if (params.cursor) return { data: [{ items: [{ type: 'agentMessage', text: 'Earlier' }] }] };
      return { data: [
        { items: [{ type: 'agentMessage', text: 'Latest' }] },
        { items: [
          { type: 'userMessage', content: [{ type: 'text', text: 'Hello' }, { type: 'image', url: 'private' }] },
          { type: 'reasoning', text: 'private' }, { type: 'commandExecution', aggregatedOutput: 'private' },
          { type: 'agentMessage', text: 'First' }
        ] }
      ], nextCursor: 'older' };
    }
  };
  const conversations = {
    machine: () => machine, shared: { enabled: false },
    threads(rows, project, search, options) {
      assert.equal(options.capture, false);
      return rows.filter(row => row.id !== 'archived');
    }
  };
  const mcp = await createConversationMcp(connection, conversations, directory);
  t.after(() => { mcp.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const post = (method, params, headers) => fetch(mcp.url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + mcp.token, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  async function call(name, args) {
    const { result } = await (await post('tools/call', { name, arguments: args })).json();
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  return { mcp, call, calls, connection, conversations, post };
}

test('only authenticated clients can search the active machine and read visible message text', async t => {
  const { post, call, calls } = await fixture(t);
  assert.equal((await post('tools/list', {}, { Authorization: '' })).status, 403);
  assert.equal((await post('tools/list', {}, { Origin: 'https://example.com' })).status, 403);
  const { result } = await (await post('tools/list')).json();
  assert.deepEqual(result.tools.map(tool => tool.name), ['search_conversations', 'read_conversation']);
  assert.ok(result.tools.every(tool => tool.annotations.readOnlyHint));
  await assert.rejects(call('schedule_task', {}));
  await assert.rejects(call('read_conversation', { path: '/other' }));
  await assert.rejects(call('search_conversations', { cursor: 'fake' }));
  assert.equal(calls.length, 0);
  const filters = { query: 'Update', project: 'app' };
  const page = await call('search_conversations', filters);
  assert.equal(page.machine, 'access:remote:22');
  assert.equal(calls[0].params.searchTerm, 'Update');
  assert.deepEqual(page.conversations, [{ id: 'chat', title: '🔴 Update', project: 'App', provider: 'codex', cwd: '/workspace', createdAt: 5, updatedAt: 6, transcriptPath: '/history/chat.jsonl' }]);
  await assert.rejects(call('search_conversations', { cursor: page.nextCursor }));
  await call('search_conversations', { ...filters, cursor: page.nextCursor });
  assert.equal(calls.at(-1).params.cursor, 'opaque');
  await assert.rejects(call('read_conversation', { id: 'archived' }), /unavailable/);
  const read = await call('read_conversation', { id: 'chat' });
  assert.equal(read.transcript, 'User: Hello\n\nAssistant: First\n\nAssistant: Latest');
  await assert.rejects(call('read_conversation', { id: 'other', cursor: read.nextCursor }));
  const earlier = await call('read_conversation', { id: 'chat', cursor: read.nextCursor });
  assert.equal(earlier.transcript + read.transcript, 'Assistant: Earlier\n\n' + read.transcript);
});

test('an archive expires buffered and in-flight searches without expiring unrelated reads', async t => {
  const { call, mcp, connection } = await fixture(t);
  const search = cursor => call('search_conversations', { cursor });
  const first = await search();
  const read = await call('read_conversation', { id: 'chat' });
  mcp.invalidate('other', true);
  await assert.rejects(search(first.nextCursor), /expired/);
  assert.match((await call('read_conversation', { id: 'chat', cursor: read.nextCursor })).transcript, /Earlier/);
  connection.call = async () => {
    mcp.invalidate('other', true);
    return { data: [{ id: 'other' }] };
  };
  await assert.rejects(search(), /expired/);
});

test('project moves expire filtered searches but leave other cursors usable', async t => {
  const { call, connection, mcp } = await fixture(t);
  const pool = new AgentPool();
  pool.conversationMcp = mcp;
  pool.connections.set('codex', { ready: true, call: async () => ({}) });
  const search = (cursor, project = 'App') => call('search_conversations', { project, cursor });
  const all = await search(undefined, '');
  const read = await call('read_conversation', { id: 'chat' });
  const filtered = await search();
  await pool.call('thread/metadata/update', { threadId: 'other', projectId: 'p' });
  await assert.rejects(search(filtered.nextCursor), /expired/);
  const list = connection.call;
  connection.call = async (...args) => {
    const result = await list(...args);
    pool.notification('codex', { method: 'thread/project/updated', params: { threadId: 'chat', projectId: '' } });
    return result;
  };
  await assert.rejects(search(), /expired/);
  assert.equal((await search(all.nextCursor, '')).conversations.length, 1);
  assert.match((await call('read_conversation', { id: 'chat', cursor: read.nextCursor })).transcript, /Earlier/);
});

test('a later search page rechecks buffered hits after an external archive', async t => {
  const { call, connection } = await fixture(t);
  const pool = new AgentPool();
  const reads = [];
  pool.connections.set('codex', {
    ready: true, provider: {}, supports: () => true,
    async call(method, params) {
      if (method === 'thread/list') return { data: Array.from({ length: 30 }, (_, i) => ({ id: String(i), updatedAt: 100 - i })) };
      if (method === 'thread/search') return { data: ['hidden', 'kept'].map(id => ({ thread: { id, updatedAt: 1, path: '/sessions/' + id } })) };
      assert.equal(method, 'thread/read');
      reads.push(params.threadId);
      return { thread: { id: params.threadId, path: params.threadId === 'hidden' ? '/archived_sessions/hidden' : '/sessions/kept' } };
    }
  });
  connection.call = pool.call.bind(pool);
  const first = await call('search_conversations', { query: 'test' });
  assert.equal(first.conversations.length, 30);
  assert.deepEqual(reads, []);
  const next = await call('search_conversations', { query: 'test', cursor: first.nextCursor });
  assert.deepEqual(next.conversations.map(row => row.id), ['kept']);
  assert.deepEqual(reads, ['hidden', 'kept']);
});

test('buffered search skips unrelated folders and keeps other hits on metadata failure', async t => {
  const { call, connection } = await fixture(t);
  const reads = [];
  connection.call = async (method, params, timeout, context) => {
    if (method === 'thread/list') {
      if (!params.cursor) return { data: [], nextCursor: 'more' };
      const data = ['unrelated', 'slow', 'missing', 'moved', 'kept'].map(id => ({ id, cwd: id === 'unrelated' ? '/other' : '/app' }));
      for (const row of data) context.bufferedThreadIds.add(row.id);
      return { data, errors: [{ provider: 'zcode' }] };
    }
    const id = params.threadId;
    reads.push(id);
    if (id === 'slow') throw new Error('Metadata timed out');
    if (id === 'missing') throw new Error('Thread not found');
    return { thread: { id, name: 'Renamed', cwd: id === 'moved' ? '/other' : '/app/new', updatedAt: 42, path: '/new' } };
  };
  const search = cursor => call('search_conversations', { project: 'App', cursor });
  const page = await search((await search()).nextCursor);
  assert.deepEqual(reads, ['slow', 'missing', 'moved', 'kept']);
  assert.deepEqual(page.unavailableProviders, ['zcode', 'codex']);
  assert.deepEqual(page.conversations, [{ id: 'kept', provider: 'codex', title: 'Renamed', project: null, cwd: '/app/new', updatedAt: 42, transcriptPath: '/new' }]);
});

test('refreshed Claude hits apply shared renames and moves after the slowest read', async t => {
  const { call, connection, conversations } = await fixture(t);
  conversations.shared.enabled = true;
  conversations.projectId = id => id;
  conversations.projectName = id => id === 'p' ? 'App' : 'Other';
  const data = ['chat', 'moved', 'slow'].map(id => ({ id, provider: 'claude', name: 'Old', projectId: 'p', cwd: '/workspace' }));
  conversations.threadPage = async params => params.cursor
    ? { data, updates: [] }
    : { data: [], updates: [], nextCursor: 'more' };
  let changed = false;
  connection.call = async (_, { threadId }) => {
    if (threadId === 'slow') {
      await new Promise(resolve => setImmediate(resolve));
      changed = true;
    }
    return { thread: { id: threadId, provider: 'claude', name: 'Native', projectId: 'p', cwd: '/new' } };
  };
  conversations.captureThread = (thread, archived, observed, options) => {
    assert.equal(options.readOnly, true);
    if (!changed) return thread;
    return { ...thread, name: 'Pending rename', projectId: thread.id === 'moved' ? 'other' : 'p' };
  };
  const search = cursor => call('search_conversations', { project: 'App', cursor });
  const page = await search((await search()).nextCursor);
  assert.deepEqual(page.conversations.map(row => row.id), ['chat', 'slow']);
  assert.equal(page.conversations[0].title, 'Pending rename');
  assert.equal(page.conversations[0].cwd, '/new');
});

test('project lookups are shared within a search and refreshed on the next request', async t => {
  const { call, conversations } = await fixture(t);
  conversations.shared.enabled = true;
  conversations.threadPage = async () => ({ data: Array.from({ length: 30 }, (_, id) => ({ id: String(id), projectId: 'p' })), updates: [] });
  conversations.projectId = t.mock.fn(() => 'shared');
  let name = 'App';
  conversations.projectName = t.mock.fn(() => name);
  assert.equal((await call('search_conversations', { project: name })).conversations.length, 30);
  assert.equal(conversations.projectId.mock.callCount(), 1);
  assert.equal(conversations.projectName.mock.callCount(), 1);
  name = 'Renamed';
  assert.equal((await call('search_conversations', { project: name })).conversations.length, 30);
});

test('project search includes shared chats that have no local folder', async t => {
  const { call, conversations } = await fixture(t);
  conversations.shared.enabled = true;
  conversations.projectName = id => id === 'shared' ? 'Remote project' : null;
  conversations.threadPage = async () => ({ data: [{ id: 'remote', sharedProject: 'shared', remoteOnly: true }], updates: [] });
  const result = await call('search_conversations', { project: 'remote project' });
  assert.equal(result.conversations[0].project, 'Remote project');
  assert.equal(result.conversations[0].cwd, null);
});

test('Claude reads request read-only history and reject chats archived during the fetch', async t => {
  const { call, connection, conversations } = await fixture(t);
  let readOnly;
  connection.call = async (method, params) => {
    if (method === 'thread/read') return { thread: { id: 'chat', provider: 'claude' } };
    readOnly = params.readOnly;
    conversations.threads = () => [];
    return { data: [{ items: [{ type: 'agentMessage', text: 'Hidden' }] }] };
  };
  await assert.rejects(call('read_conversation', { id: 'chat' }), /unavailable/);
  assert.equal(readOnly, true);
});

test('editing, replacing or archiving history invalidates split pages and in-flight reads', async t => {
  const { connection, mcp, call } = await fixture(t);
  const read = cursor => call('read_conversation', { id: 'chat', cursor });
  connection.threadAliases = new Map();
  let invalidate = false;
  connection.call = async method => {
    if (method === 'thread/read') return { thread: { id: 'chat' } };
    if (invalidate) mcp.invalidate('chat');
    return { data: [{ items: [{ type: 'agentMessage', text: 'x'.repeat(50000) }] }] };
  };
  const first = await read();
  mcp.invalidate('other');
  const second = await read(first.nextCursor);
  mcp.invalidate('chat');
  await assert.rejects(read(second.nextCursor), /changed/);
  const fresh = await read();
  connection.threadAliases.set('chat', 'replacement');
  await assert.rejects(read(fresh.nextCursor), /changed/);
  invalidate = true;
  await assert.rejects(read(), /changed/);
});

test('ZCode transcript cursors reject a changed log epoch for older turns and cached fragments', async t => {
  const { call, connection } = await fixture(t);
  const read = cursor => call('read_conversation', { id: 'chat', cursor });
  let epoch = 'one', text = 'Latest', reads = 0;
  connection.call = async method => {
    if (method === 'thread/read') return { thread: { id: 'chat', provider: 'zcode', historyEpoch: epoch } };
    reads++;
    return { data: [{ items: [{ type: 'agentMessage', text }] }], historyEpoch: epoch, nextCursor: '42' };
  };
  const first = await read();
  epoch = 'two';
  await assert.rejects(read(first.nextCursor), /changed/);
  text = 'x'.repeat(50000);
  const split = await read();
  const middle = await read(split.nextCursor);
  epoch = 'three';
  await assert.rejects(read(middle.nextCursor), /changed/);
  assert.equal(reads, 2, 'Reject stale cursors before fetching older turns');
});

test('ZCode reconnect invalidates older-turn cursors even when the log epoch is unchanged', async t => {
  const { call, connection } = await fixture(t);
  const agent = { ready: true, session: {} };
  connection.connections = new Map([['zcode', agent]]);
  const read = cursor => call('read_conversation', { id: 'chat', cursor });
  let text = 'Original', reads = 0;
  connection.call = async (method, params) => {
    if (method === 'thread/read') return { thread: { id: 'chat', provider: 'zcode', historyEpoch: 'one' } };
    reads++;
    if (params.cursor) agent.session = {}; // Reconnect during the older-turn request.
    return { data: [{ items: [{ type: 'agentMessage', text }] }], historyEpoch: 'one', nextCursor: '42' };
  };
  const first = await read();
  agent.session = {};
  text = 'Replacement';
  await assert.rejects(read(first.nextCursor), /changed/);
  assert.equal(reads, 1);
  const replacement = await read();
  assert.equal(replacement.transcript, 'Assistant: Replacement');
  await assert.rejects(read(replacement.nextCursor), /changed/);
  assert.equal(reads, 3);
});

test('subscribed ZCode fragments reuse metadata until a history change or reconnect', async t => {
  const { call, connection, conversations, mcp } = await fixture(t);
  const pool = new AgentPool();
  pool.conversationMcp = mcp;
  const agent = Object.assign(new ZCodeConnection(), { ready: true, session: {} });
  agent.on('notification', message => pool.notification('zcode', message));
  connection.connections = new Map([['zcode', agent]]);
  const cwd = process.cwd();
  const id = agentId('zcode', 'thread', threadId(cwd, 'chat'));
  const read = cursor => call('read_conversation', { id, cursor });
  let text = 'x'.repeat(1024 * 1024);
  let reads = 0, turns = 0, historyEpoch = 'one';
  connection.call = async method => {
    if (method === 'thread/read') {
      reads++;
      return { thread: { id, provider: 'zcode', historyEpoch } };
    }
    turns++;
    return { data: [{ items: [{ type: 'agentMessage', text }] }], historyEpoch };
  };
  let cursor, transcript = '';
  do {
    const page = await read(cursor);
    transcript = page.transcript + transcript;
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(transcript, 'Assistant: ' + text);
  assert.equal(reads, 1);
  assert.equal(turns, 1);
  const edited = await read();
  const state = () => ({ sessionId: 'chat', logEpoch: historyEpoch, control: { phase: 'idle' },
    rows: { window: [{ rowId: 1, turnId: 1, kind: 'assistantText', text }] } });
  const previous = state();
  text = 'recovered'.repeat(5000);
  agent.project({ cwd }, state(), previous, true);
  await assert.rejects(read(edited.nextCursor), /changed/);
  const missedEdit = await read();
  agent.session = {};
  text = 'replacement'.repeat(5000);
  await assert.rejects(read(missedEdit.nextCursor), /changed/);
  const stale = await read();
  agent.session = {};
  historyEpoch = 'two';
  await assert.rejects(read(stale.nextCursor), /changed/);
  const hidden = await read();
  conversations.threads = () => [];
  await assert.rejects(read(hidden.nextCursor), /unavailable/);
});

test('remote archive between split pages rejects cached text without reloading turns', async t => {
  const { call, connection } = await fixture(t);
  let archived = false, turns = 0;
  connection.call = async method => {
    if (method === 'thread/read') return { thread: { id: 'chat', path: archived ? '/archived_sessions/chat.jsonl' : '/sessions/chat.jsonl' } };
    turns++;
    return { data: [{ items: [{ type: 'agentMessage', text: 'x'.repeat(50000) }] }] };
  };
  const first = await call('read_conversation', { id: 'chat' });
  archived = true;
  await assert.rejects(call('read_conversation', { id: 'chat', cursor: first.nextCursor }), /unavailable/);
  assert.equal(turns, 1);
});

test('split transcript pages fetch turns once and detect external reverts and archives', async t => {
  const { call, connection, conversations, mcp } = await fixture(t, 'access:local');
  const file = path.join(path.dirname(mcp.configPath), 'chat.jsonl');
  fs.writeFileSync(file, '');
  const text = 'a'.repeat(240000);
  let activeFile = file, turns = 0, reads = 0;
  connection.call = async method => {
    if (method === 'thread/read') { reads++; return { thread: { id: 'chat', path: activeFile } }; }
    assert.equal(method, 'thread/turns/list');
    turns++;
    return { data: [{ items: [{ type: 'agentMessage', text }] }] };
  };
  let cursor, transcript = '';
  do {
    const page = await call('read_conversation', { id: 'chat', cursor });
    transcript = page.transcript + transcript;
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(turns, 1);
  assert.equal(reads, 11);
  assert.equal(transcript, 'Assistant: ' + text);
  const reverted = await call('read_conversation', { id: 'chat' });
  activeFile = file + '.replacement';
  fs.writeFileSync(activeFile, '');
  await assert.rejects(call('read_conversation', { id: 'chat', cursor: reverted.nextCursor }), /changed/);
  activeFile = file;
  const external = await call('read_conversation', { id: 'chat' });
  fs.renameSync(file, file + '.archived');
  await assert.rejects(call('read_conversation', { id: 'chat', cursor: external.nextCursor }), /unavailable/);
  fs.renameSync(file + '.archived', file);
  const first = await call('read_conversation', { id: 'chat' });
  conversations.threads = () => [];
  await assert.rejects(call('read_conversation', { id: 'chat', cursor: first.nextCursor }), /unavailable/);
});

test('long replies page without cutting emoji, stale pages and disconnected reads fail closed', async t => {
  const { call, connection } = await fixture(t);
  let text = 'Hello 🙂' + 'a'.repeat(23999);
  connection.call = async method => method === 'thread/read' ? { thread: { id: 'chat' } }
    : { data: [{ items: [{ type: 'agentMessage', text }] }] };
  const latest = await call('read_conversation', { id: 'chat' });
  assert.ok(latest.transcript.startsWith('🙂'));
  const older = { id: 'chat', cursor: latest.nextCursor };
  assert.equal((await call('read_conversation', older)).transcript + latest.transcript, 'Assistant: ' + text);
  text = 'changed';
  await assert.rejects(call('read_conversation', older), /changed/);
  connection.call = async () => { connection.session = {}; return { data: [] }; };
  await assert.rejects(call('search_conversations', {}), /Connection changed/);
});

test('unloaded history is reported without resuming the chat and old cursors expire on reconfiguration', async t => {
  const { connection, call } = await fixture(t);
  const { nextCursor } = await call('search_conversations', {});
  connection.launchOptions = [];
  await assert.rejects(call('search_conversations', { cursor: nextCursor }), /expired/);
  connection.call = async (method, params) => {
    if (method === 'thread/read') return { thread: { id: params.threadId, path: '/' + params.threadId + '/chat.jsonl' } };
    assert.equal(method, 'thread/turns/list');
    return { data: [] };
  };
  await assert.rejects(call('read_conversation', { id: 'archived_sessions' }), /unavailable/);
  assert.match((await call('read_conversation', { id: 'sessions' })).notice, /Open the chat/);
});

test('external stdio bridge connects through a private file and never prints the token', async t => {
  const { mcp } = await fixture(t);
  if (process.platform !== 'win32') assert.equal(fs.statSync(mcp.configPath).mode & 0o777, 0o600);
  const child = spawn(process.execPath, [require.resolve('../conversation-stdio.cjs'), mcp.configPath]);
  const closed = once(child, 'close');
  let stdout = '', stderr = '';
  child.stdout.on('data', data => stdout += data);
  child.stderr.on('data', data => stderr += data);
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  assert.equal((await closed)[0], 0, stderr);
  assert.equal(JSON.parse(stdout).result.tools.length, 2);
  assert.ok(!(stdout + stderr).includes(mcp.token));
  mcp.close();
  assert.equal(fs.existsSync(mcp.configPath), false);
});
