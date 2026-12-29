const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { PreferencesStore } = require('../preferences.cjs');
const { shortcutTools } = require('../shortcut-mcp.cjs');
const { openShortcutTunnel, shortcutCommand } = require('../shortcut-tunnel.cjs');
const { createConversationMcp } = require('../conversation-mcp.cjs');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shortcut-mcp-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const preferences = new PreferencesStore(path.join(home, 'preferences.json'));
  const captures = [], proposals = [], changes = [];
  const connection = { session: {}, machine: 'local', ready: true };
  const conversations = {
    preferences, visiblePreferences: () => preferences.read(), machine: () => 'local',
    changed: () => changes.push(true), shared: { key: 'server' },
    sync: { capture: (...args) => captures.push(args) }
  };
  const confirm = async proposal => { proposals.push(proposal); return true; };
  const tools = shortcutTools(conversations, confirm, () => connection.ready);
  const call = (name, args) => tools.call({ name, arguments: args });
  return { home, call, captures, proposals, changes, preferences, conversations, connection, confirm, tools };
}

const workflow = { condition: 'Tests pass', steps: ['Fix failures'] };
test('approved shortcuts use the editor store and sync path and retain workflow settings', async t => {
  const { call, preferences, captures, changes, proposals } = fixture(t);
  const result = await call('create_shortcut', { label: 'Test', prompt: 'Run tests', workflow });
  assert.deepEqual((await call('list_shortcuts')).map(row => row.mode), ['send', 'workflow']);
  const { id } = result;
  assert.equal(proposals[0].source, 'Local agent');
  assert.equal(proposals[0].after.workflow.maxIterations, 5);
  await call('update_shortcut', { id, label: 'Verify' });
  const saved = await call('list_shortcuts', { id });
  assert.deepEqual(saved.workflow, { ...workflow, maxIterations: 5 });
  assert.equal(saved.label, 'Verify');
  assert.equal(saved.prompt, 'Run tests');
  assert.deepEqual(preferences.read().shortcuts, captures.at(-1)[3]);
  await call('update_shortcut', { id, mode: 'send', workflow: null });
  assert.deepEqual(captures.at(-1).at(-1).removedWorkflowIds, [id]);
  assert.equal(preferences.read().shortcuts[1].workflow, undefined);
  assert.equal(changes.length, 3);
  assert.equal(proposals.length, 3);
});

test('invalid or unapproved changes never write, including stale approvals', async t => {
  const { call, proposals, conversations, captures, preferences } = fixture(t);
  const args = { label: 'New', prompt: 'Test' };
  for (const patch of [{ id: 'review' }, { extra: 1 }, { workflow: null }, { workflow: { ...workflow, maxIterations: 11 } }, { mode: 'bad' }]) {
    await assert.rejects(call('create_shortcut', { ...args, ...patch }));
  }
  assert.equal(proposals.length, 0);
  let connected = true;
  for (const answer of [() => false, () => { conversations.shared.key = 'other'; return true; },
    () => { connected = false; return true; }, () => { preferences.update({ shortcuts: [] }); return true; }]) {
    connected = true;
    const tools = shortcutTools(conversations, answer, () => connected);
    await assert.rejects(tools.call({ name: 'create_shortcut', arguments: args }), /declined|changed|expired/i);
  }
  assert.deepEqual(preferences.read().shortcuts, []);
  assert.equal(captures.length, 0);
});

test('a sessionless approval ignores unscoped cancellation and ends on disconnect', { timeout: 8000 }, async t => {
  const { connection, conversations, home, preferences } = fixture(t);
  const started = Promise.withResolvers(), closed = Promise.withResolvers();
  const mcp = await createConversationMcp(connection, conversations, home, {
    confirmShortcut(proposal, signal) {
      started.resolve(signal);
      signal.addEventListener('abort', () => closed.resolve(true));
      return closed.promise;
    }
  });
  t.after(() => mcp.close());
  const controller = new AbortController();
  const headers = { Authorization: 'Bearer ' + mcp.token, 'Content-Type': 'application/json' };
  const request = fetch(mcp.url, { method: 'POST', signal: controller.signal, headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_shortcut', arguments: { id: 'review', label: 'Oops' } } }) });
  const signal = await started.promise;
  await fetch(mcp.url, { method: 'POST', headers, body: JSON.stringify(cancel) });
  assert.equal(signal.aborted, false);
  controller.abort();
  await assert.rejects(request);
  await closed.promise;
  assert.equal(preferences.read().shortcuts, undefined);
});

test('a large valid workflow reaches approval and the transport still bounds request size', async t => {
  const { connection, conversations, home, preferences, confirm } = fixture(t);
  const mcp = await createConversationMcp(connection, conversations, home, { confirmShortcut: confirm });
  t.after(() => mcp.close());
  const post = body => fetch(mcp.url, { method: 'POST', body,
    headers: { Authorization: 'Bearer ' + mcp.token, 'Content-Type': 'application/json' } });
  const steps = Array(4).fill('x'.repeat(17000));
  const args = { label: 'Large', prompt: 'Check', workflow: { ...workflow, steps } };
  const result = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_shortcut', arguments: args } }));
  assert.equal(result.status, 200);
  assert.deepEqual(preferences.read().shortcuts[1].workflow.steps, steps);
  assert.equal((await post('x'.repeat(2 * 1024 * 1024 + 1))).status, 413);
});

const create = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_shortcut', arguments: { prompt: 'Check', label: 'Test' } } };
const cancel = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } };

async function approvalFixture(t) {
  const { connection, conversations, home, preferences } = fixture(t);
  const approvals = [];
  let started;
  const mcp = await createConversationMcp(connection, conversations, home, {
    confirmShortcut(proposal, signal) {
      approvals.push(signal);
      started.resolve(signal);
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(true)));
    }
  });
  t.after(() => mcp.close());
  return { mcp, approvals, preferences, next() { started = Promise.withResolvers(); return started.promise; } };
}

test('HTTP clients can cancel only their own approval with the same request ID', { timeout: 8000 }, async t => {
  const { mcp, next, preferences } = await approvalFixture(t);
  const post = (msg, session) => fetch(mcp.url, { method: 'POST', body: JSON.stringify(msg),
    headers: { Authorization: 'Bearer ' + mcp.token, 'Content-Type': 'application/json', ...(session && { 'Mcp-Session-Id': session }) } });
  const initialize = async () => (await post({ jsonrpc: '2.0', id: 0, method: 'initialize' })).headers.get('mcp-session-id');
  const [first, second] = await Promise.all([initialize(), initialize()]);
  assert.ok(first && second);
  assert.notEqual(first, second);
  const firstStarted = next(), a = post(create, first);
  const firstSignal = await firstStarted;
  const secondStarted = next(), b = post(create, second);
  const secondSignal = await secondStarted;
  await post(cancel);
  await post({ ...cancel, params: { requestId: 2 } }, first);
  assert.equal(firstSignal.aborted, false);
  assert.equal((await post(cancel, first)).status, 202);
  assert.ok((await (await a).json()).result.isError);
  assert.ok(firstSignal.aborted);
  assert.equal(secondSignal.aborted, false);
  await post(cancel, second);
  assert.ok((await (await b).json()).result.isError);
  assert.ok(secondSignal.aborted);
  assert.equal(preferences.read().shortcuts, undefined);
});

for (const reason of ['cancellation', 'input closing']) test('stdio drops active and queued approvals on ' + reason, { timeout: 8000 }, async t => {
  const { mcp, next, approvals, preferences } = await approvalFixture(t);
  const child = spawn(process.execPath, [require.resolve('../conversation-stdio.cjs'), mcp.configPath]);
  t.after(() => child.kill());
  const closed = once(child, 'close');
  const started = next();
  child.stdin.write(JSON.stringify(create) + '\n');
  const signal = await started;
  const aborted = once(signal, 'abort');
  child.stdin.write(JSON.stringify({ ...create, id: 2, params: { name: 'update_shortcut', arguments: { id: 'review', label: 'Change' } } }) + '\n');
  if (reason === 'cancellation') {
    child.stdin.write(JSON.stringify({ ...cancel, params: { requestId: 2 } }) + '\n');
    child.stdin.write(JSON.stringify(cancel) + '\n');
    const pong = once(child.stdout, 'data');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }) + '\n');
    assert.equal(JSON.parse((await pong)[0]).id, 3);
  }
  child.stdin.end();
  await aborted;
  assert.equal((await closed)[0], 0);
  assert.equal(approvals.length, 1);
  assert.equal(preferences.read().shortcuts, undefined);
});

test('SSH stdio forwards only shortcuts, survives tunnel replacement and removes private files on disconnect', { skip: process.platform === 'win32', timeout: 12000 }, async t => {
  const { home, tools, preferences, proposals } = fixture(t);
  let failures = 0;
  async function open(generation) {
    let child, socketPath, forward;
    const options = { host: 'fixture', port: 22, tunnelId: 'test-session', generation };
    const handlers = generation === 2 ? { ...tools, call() { throw new Error('Obsolete tunnel'); } } : tools;
    const tunnel = await openShortcutTunnel(options, handlers, () => failures++, (_, args) => {
      const [socket, host, port] = args[args.indexOf('-R') + 1].split(':');
      socketPath = socket;
      forward = net.createServer(client => {
        const server = net.connect(Number(port), host);
        client.pipe(server).pipe(client);
      }).listen(socket);
      child = spawn('/bin/sh', ['-c', args.at(-1)], { env: { HOME: home, PATH: process.env.PATH } });
      return child;
    });
    t.after(() => { tunnel?.close(); forward.close(); });
    assert.ok(tunnel);
    return { child, socketPath, async close() {
      tunnel.close();
      await once(child, 'close');
      assert.ok(!fs.existsSync(socketPath));
    } };
  }
  const { command, args } = shortcutCommand('test-session', tools.tools);
  const relay = spawn(command, args, { env: { HOME: home, PATH: process.env.PATH } });
  t.after(() => relay.kill());
  const lines = require('node:readline').createInterface({ input: relay.stdout })[Symbol.asyncIterator]();
  async function rpc(id, method, params) {
    relay.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    if (id === undefined) return;
    const response = JSON.parse((await lines.next()).value);
    assert.equal(response.id, id);
    return response;
  }
  const init = await rpc(1, 'initialize', { protocolVersion: '2025-11-25' });
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert.ok(init.result.capabilities.tools);
  await rpc(undefined, 'notifications/initialized');
  const list = await rpc(2, 'tools/list');
  assert.deepEqual(list.result.tools.map(tool => tool.name), ['list_shortcuts', 'create_shortcut', 'update_shortcut']);
  assert.deepEqual((await rpc(3, 'ping')).result, {});
  const read = id => rpc(id, 'tools/call', { name: 'list_shortcuts' });
  assert.match((await read(4)).error.message, /interrupted/);
  const first = await open(1);
  const dir = path.join(home, '.remote-codex-mcp-test-session');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, fs.readdirSync(dir)[0])).mode & 0o777, 0o600);
  assert.ok((await rpc(5, 'tools/call', { name: 'read_conversation', arguments: { id: 'secret' } })).result.isError);
  await rpc(6, 'tools/call', { name: 'create_shortcut', arguments: { label: 'From SSH', prompt: 'Read notes' } });
  assert.equal(proposals[0].source, 'fixture');
  assert.equal(preferences.read().shortcuts[1].label, 'From SSH');
  first.child.kill();
  await once(first.child, 'close');
  assert.equal(failures, 1);
  assert.match((await read(7)).error.message, /interrupted/);
  const current = await open(3);
  assert.notEqual(current.socketPath, first.socketPath);
  const late = await open(2);
  assert.equal(JSON.parse((await read(8)).result.content[0].text)[1].label, 'From SSH');
  await late.close();
  assert.equal(JSON.parse((await read(9)).result.content[0].text)[1].label, 'From SSH');
  relay.stdin.end();
  assert.deepEqual(await once(relay, 'close'), [0, null]);
  await current.close();
  assert.equal(failures, 1);
  assert.ok(!fs.existsSync(dir));
});
