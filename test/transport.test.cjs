const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Duplex } = require('node:stream');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CodexConnection, connectionOptions } = require('../transport.cjs');

function fixture() {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; };
  const writes = [];
  let invocation;
  child.stdin.on('data', data => {
    const message = JSON.parse(data.toString()); writes.push(message);
    if (message.method === 'initialize') queueMicrotask(() => child.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: 'test' } }) + '\n'));
  });
  const connection = new CodexConnection((...args) => { invocation = args; return child; });
  return { child, writes, connection, invocation: () => invocation };
}

test('connection options reject SSH option and shell injection', () => {
  for (const host of ['-oProxyCommand=bad', 'root@host;touch /tmp/test', 'host\nother', 'root@host $(whoami)', 'root@host/other']) assert.throws(() => connectionOptions({ host }));
  for (const port of [-1, 0, 0.5, 65536, 'not-a-port']) assert.throws(() => connectionOptions({ port }));
  assert.throws(() => connectionOptions({ cwd: 'relative/folder' }));
  assert.equal(connectionOptions({ host: 'root@warmer' }).port, 22);
});
test('saved SSH settings stay remote; local paths validate independently', () => {
  assert.equal(connectionOptions({ host: 'root@warmer' }).mode, 'ssh');
  assert.equal(connectionOptions({ mode: 'local', host: 'unused invalid host', port: 0 }).mode, 'local');
  for (const options of [{ mode: 'other' }, { mode: 'local', localCwd: 'relative' }, { mode: 'local', codexPath: 'codex;echo test' }, { mode: 'local', codexPath: '/bin/codex\0' }]) assert.throws(() => connectionOptions(options));
});
test('local connection spawns an executable directly with the local workspace', async () => {
  const f = fixture();
  await f.connection.connect({ mode: 'local', codexPath: process.execPath, localCwd: os.tmpdir() });
  const [command, args, options] = f.invocation();
  assert.equal(command, fs.realpathSync(process.execPath));
  assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
  assert.equal(options.cwd, os.tmpdir());
  assert.equal(options.shell, undefined);
  assert.equal(f.connection.ready, true);
  f.connection.disconnect();
});
test('local discovery prefers the current managed Codex over an older CLI on PATH', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-managed-'));
  const previous = process.env.CODEX_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const bin = path.join(dir, 'packages/app-server-daemon/current/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, process.platform === 'win32' ? 'codex.exe' : 'codex'));
  process.env.CODEX_HOME = dir;
  const f = fixture();
  await f.connection.connect({ mode: 'local' });
  assert.equal(f.invocation()[0], fs.realpathSync(process.execPath));
  f.connection.disconnect();
  await assert.rejects(fixture().connection.connect({ mode: 'local', codexPath: path.join(dir, 'missing-override') }), /executable not found/);
});
test('local Codex receives the conversation MCP token outside the command line', async () => {
  const f = fixture();
  f.connection.conversationMcp = { url: 'http://127.0.0.1:12345/mcp', token: 'conversation-token' };
  await f.connection.connect({ mode: 'local', codexPath: process.execPath });
  const [, args, options] = f.invocation();
  assert.ok(args.includes('mcp_servers.remote_codex_conversations.url="http://127.0.0.1:12345/mcp"'));
  assert.ok(!args.join(' ').includes('conversation-token'));
  assert.equal(options.env.REMOTE_CODEX_CONVERSATIONS_TOKEN, 'conversation-token');
  f.connection.disconnect();
});
test('SSH Codex installs only the remote shortcut command and preserves thread options', async () => {
  const f = fixture();
  const command = '/remote/node', args = ['/remote/shortcuts.cjs'];
  f.connection.conversationMcp = Promise.resolve({ command, args, configPath: '/remote/config' });
  await f.connection.connect({ mode: 'ssh' });
  for (const method of ['thread/start', 'thread/resume', 'thread/fork', 'turn/start']) {
    const params = { config: { 'features.goals': true } };
    const result = f.connection.call(method, params);
    const request = f.writes.at(-1);
    f.child.stdout.write(JSON.stringify({ id: request.id, result: {} }) + '\n');
    await result;
    assert.deepEqual(request.params.config, method === 'turn/start' ? params.config :
      { 'features.goals': true, 'mcp_servers.remote_codex_shortcuts': { command, args } });
  }
  f.connection.disconnect();
});

test('the app scheduler is injected only into local Codex without changing user config or exposing its token in arguments', async () => {
  const f = fixture(); const scheduler = { url: 'http://127.0.0.1:12345/mcp', token: 'private-scheduler-token' };
  await f.connection.connect({ mode: 'local', codexPath: process.execPath }, scheduler);
  const [, args, options] = f.invocation();
  assert.ok(args.includes('mcp_servers.remote_codex_scheduler.url="http://127.0.0.1:12345/mcp"'));
  assert.ok(!args.join(' ').includes(scheduler.token));
  assert.equal(options.env.REMOTE_CODEX_SCHEDULER_TOKEN, scheduler.token);
  f.connection.disconnect();
  const remote = fixture(); await remote.connection.connect({ host: 'root@warmer' }, scheduler);
  assert.ok(!remote.invocation()[1].join(' ').includes('scheduler'));
  remote.connection.disconnect();
});
test('a local npm launcher with spaces is passed as one argument to Node', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-launcher-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const launcher = path.join(dir, 'codex with spaces.js');
  fs.writeFileSync(launcher, '// fixture', { mode: 0o700 });
  fs.symlinkSync(process.execPath, path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node'));
  const f = fixture();
  await f.connection.connect({ mode: 'local', codexPath: launcher });
  const [command, args, options] = f.invocation();
  assert.equal(fs.realpathSync(command), fs.realpathSync(process.execPath));
  assert.equal(args[0], fs.realpathSync(launcher));
  assert.equal(args[1], 'app-server');
  assert.equal(options.shell, undefined);
  f.connection.disconnect();
});
test('missing local Codex fails without invoking SSH', async () => {
  const f = fixture();
  await assert.rejects(f.connection.connect({ mode: 'local', codexPath: path.join(os.tmpdir(), 'missing-codex-executable') }), /executable not found/);
  assert.equal(f.invocation(), undefined);
});
test('SSH requires a trusted host and key-based auth without local shell interpolation', async () => {
  const f = fixture();
  await f.connection.connect({ host: 'root@warmer', key: '/some/key with spaces', port: 2200 });
  const [, args, options] = f.invocation();
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('/some/key with spaces'));
  assert.ok(args.includes('2200'));
  assert.equal(options.shell, undefined);
  assert.equal(f.writes[1].method, 'initialized');
  f.connection.disconnect();
});
test('shared SSH attaches a WebSocket to the daemon through stdio without opening a local port', async t => {
  const server = http.createServer();
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on('upgrade', (request, stream, head) => sockets.handleUpgrade(request, stream, head, socket => sockets.emit('connection', socket)));
  t.after(() => { for (const socket of sockets.clients) socket.terminate(); sockets.close(); server.close(); });
  let invocation, remote, restoring;
  const restoreRequested = new Promise(resolve => { restoring = resolve; });
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const stream = Duplex.from({ readable: child.stdin, writable: child.stdout });
  child.kill = () => { child.killed = true; stream.destroy(); };
  const writes = [];
  sockets.on('connection', socket => {
    remote = socket;
    socket.on('message', data => {
      const message = JSON.parse(data); writes.push(message);
      if (message.method === 'thread/settings/update' && message.params.serviceTier === null) return restoring();
      const result = message.method === 'initialize' ? { userAgent: 'shared-test' }
        : message.method === 'review/start' ? { turn: { id: 'running', status: 'inProgress' } } : { data: ['shared-history'] };
      if (message.id !== undefined) socket.send(JSON.stringify({ id: message.id, result }));
    });
  });
  const connection = new CodexConnection((...args) => { invocation = args; server.emit('connection', stream); return child; });
  t.after(() => connection.disconnect());
  await connection.connect({ host: 'root@warmer', sharedServer: true });
  assert.equal(connection.ready, true);
  assert.equal(server.listening, false);
  assert.equal(invocation[1].at(-1), 'codex app-server daemon start >/dev/null && exec codex app-server proxy');
  assert.ok(invocation[1].includes('StrictHostKeyChecking=yes'));
  assert.deepEqual(await connection.call('thread/list'), { data: ['shared-history'] });
  assert.equal(writes[1].method, 'initialized');
  const notification = new Promise(resolve => connection.once('notification', resolve));
  remote.send(JSON.stringify({ method: 'turn/completed', params: { threadId: 'shared-thread' } }));
  assert.equal((await notification).params.threadId, 'shared-thread');
  const review = connection.call('review/start', { threadId: 'shared-thread', serviceTierForTurn: 'priority' });
  await restoreRequested;
  assert.equal((await Promise.race([review, new Promise(resolve => setImmediate(resolve))]))?.turn.id, 'running');
  assert.deepEqual(writes.slice(-3).map(message => [message.method, message.params.serviceTier]), [
    ['thread/settings/update', 'priority'], ['review/start', undefined], ['thread/settings/update', null]
  ]);
  connection.disconnect();
  assert.ok(child.killed);
  assert.equal(connection.socket, null);
  assert.ok(!invocation[1].join(' ').includes('daemon stop'));
});
test('shared SSH startup errors reject initialization without silently starting a private server', async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
  const connection = new CodexConnection(() => {
    queueMicrotask(() => { child.stderr.write('error: unrecognized subcommand proxy'); child.emit('close', 1); });
    return child;
  });
  await assert.rejects(connection.connect({ host: 'root@warmer', sharedServer: true }), /unrecognized subcommand proxy/);
  assert.equal(connection.ready, false);
  assert.equal(connection.child, null);
  assert.throws(() => connectionOptions({ sharedServer: 'true' }), /Invalid shared server/);
});
test('split and coalesced JSON lines match concurrent responses by ID', async () => {
  const f = fixture(); await f.connection.connect();
  const first = f.connection.call('thread/list');
  const second = f.connection.call('model/list');
  const requests = f.writes.slice(-2);
  const data = JSON.stringify({ id: requests[1].id, result: 'models' }) + '\n' + JSON.stringify({ id: requests[0].id, result: 'threads' }) + '\n';
  f.child.stdout.write(data.slice(0, 9)); f.child.stdout.write(data.slice(9));
  assert.deepEqual(await Promise.all([first, second]), ['threads', 'models']);
  f.connection.disconnect();
});
test('SSH exit rejects requests and delivers a useful connection error', async () => {
  const f = fixture(); await f.connection.connect();
  const pending = f.connection.call('thread/list');
  const rejected = assert.rejects(pending, /Disconnected/);
  const events = []; f.connection.on('notification', message => events.push(message));
  f.child.stderr.write('Permission denied (publickey).'); f.child.emit('close', 255);
  await rejected;
  assert.match(events[0].params.message, /Permission denied/);
  assert.equal(f.connection.ready, false);
});
test('late close from an old connection cannot close the replacement', async () => {
  const f = fixture(); await f.connection.connect();
  const old = f.child;
  f.connection.disconnect();
  f.connection.child = { stdin: { end() {} }, kill() {} };
  f.connection.ready = true;
  old.emit('close', 0);
  assert.equal(f.connection.ready, true);
  f.connection.disconnect();
});
test('approval requests round trip without confusing response IDs', async () => {
  const f = fixture(); await f.connection.connect();
  f.child.stdout.write(JSON.stringify({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { command: 'pwd' } }) + '\n');
  f.connection.respond('approval-1', { decision: 'decline' });
  assert.deepEqual(f.writes.at(-1), { id: 'approval-1', result: { decision: 'decline' } });
  assert.throws(() => f.connection.respond('approval-1', { decision: 'accept' }), /no longer pending/);
  f.connection.disconnect();
});
test('a timeout clears its pending request and warns against blind retries', async () => {
  const f = fixture(); await f.connection.connect();
  await assert.rejects(f.connection.call('turn/start', {}, 15), /server may have received/);
  assert.equal(f.connection.pending.size, 0);
  f.connection.disconnect();
});
test('history responses mark the boundary between past and new stream events', async () => {
  const f = fixture(); await f.connection.connect();
  const events = [];
  f.connection.on('notification', message => events.push(message));
  const pending = f.connection.call('thread/turns/list');
  const requestId = f.writes.at(-1).id;
  f.child.stdout.write([
    { method: 'item/agentMessage/delta', params: { delta: 'Hello' } },
    { id: requestId, result: { data: [], nextCursor: null } },
    { method: 'item/agentMessage/delta', params: { delta: ' world' } }
  ].map(message => JSON.stringify(message)).join('\n') + '\n');
  const snapshot = await pending;
  assert.ok(events[0].receivedSequence < snapshot.receivedSequence);
  assert.ok(events[1].receivedSequence > snapshot.receivedSequence);
  f.connection.disconnect();
});

test('large UTF-8 history with Unicode line separators remains one JSON-RPC response', async () => {
  const f = fixture(); await f.connection.connect();
  const text = 'マイメロディ\u2028next\u2029paragraph 🐈\n'.repeat(12000);
  const pending = f.connection.call('thread/turns/list', { threadId: 'unicode-history', itemsView: 'full' });
  const id = f.writes.at(-1).id;
  const data = [{ id: 'history-turn', items: [{ id: 'history-reply', type: 'agentMessage', text }] }];
  const response = Buffer.from(JSON.stringify({ id, result: { data, nextCursor: null } }) + '\r\n');
  for (let offset = 0; offset < response.length; offset += 4093) f.child.stdout.write(response.subarray(offset, offset + 4093));
  assert.deepEqual((await pending).data, data);
  assert.equal(f.child.killed, undefined);
  assert.equal(f.connection.pending.size, 0);
  f.connection.disconnect();
});

test('malformed RPC diagnostics omit contents and an unterminated final frame flushes on EOF', async () => {
  const f = fixture(); await f.connection.connect(); const entries = [];
  f.connection.on('diagnostic', event => entries.push(event));
  const pending = f.connection.call('thread/read', { threadId: 'final-frame' }); const id = f.writes.at(-1).id;
  f.child.stdout.write('PRIVATE_INVALID_RESPONSE\n');
  f.child.stdout.end(JSON.stringify({ id, result: { thread: { id: 'final-frame' } } }));
  assert.equal((await pending).thread.id, 'final-frame');
  assert.ok(entries.some(event => event.event === 'rpc.invalid-message'));
  assert.ok(!JSON.stringify(entries).includes('PRIVATE_INVALID_RESPONSE'));
  f.connection.disconnect();
});

test('RPC diagnostics correlate sends and replies without retaining user inputs', async () => {
  const f = fixture(); const events = [];
  f.connection.on('diagnostic', event => events.push(event));
  await f.connection.connect();
  const pending = f.connection.call('turn/start', { threadId: 'log-thread', input: [{ type: 'text', text: 'PRIVATE_MESSAGE_BODY' }] });
  const request = f.writes.at(-1);
  f.child.stdout.write(JSON.stringify({ id: request.id, result: { turn: { id: 'log-turn', status: 'inProgress' } } }) + '\n');
  await pending;
  assert.ok(events.some(event => event.event === 'rpc.started' && event.details.threadId === 'log-thread' && event.details.requestId === request.id));
  assert.ok(events.some(event => event.event === 'rpc.completed' && event.details.requestId === request.id && event.details.status === 'inProgress'));
  assert.ok(!JSON.stringify(events).includes('PRIVATE_MESSAGE_BODY'));
  await assert.rejects(f.connection.call('turn/start', { threadId: 'timed-out-thread' }, 5), /timed out/);
  assert.ok(events.some(event => event.event === 'rpc.timeout' && event.details.threadId === 'timed-out-thread'));
  f.connection.disconnect();
});

test('real RPC and notification routing keeps the app awake through parallel turns and releases failures, timeouts, and disconnects', async () => {
  const { AgentWakeLock } = require('../wake-lock.cjs');
  const f = fixture(); const starts = []; const stops = [];
  const lock = new AgentWakeLock({ start: type => { starts.push(type); return starts.length; }, stop: id => stops.push(id) }, f.connection);
  await f.connection.connect(); assert.equal(starts.length, 0);
  const one = f.connection.call('turn/start', { threadId: 'one' });
  const firstRequest = f.writes.at(-1);
  f.child.stdout.write(JSON.stringify({ method: 'turn/started', params: { threadId: 'one', turn: { id: 'first' } } }) + '\n');
  f.child.stdout.write(JSON.stringify({ id: firstRequest.id, result: { turn: { id: 'first', status: 'inProgress' } } }) + '\n'); await one;
  const two = f.connection.call('turn/start', { threadId: 'two' });
  f.child.stdout.write(JSON.stringify({ id: f.writes.at(-1).id, result: { turn: { id: 'second', status: 'inProgress' } } }) + '\n'); await two;
  f.child.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'one', turn: { id: 'first', status: 'completed' } } }) + '\n');
  await assert.rejects(f.connection.call('turn/start', { threadId: 'timeout' }, 5), /timed out/);
  assert.equal(lock.pending.size, 0); assert.equal(stops.length, 0); assert.equal(lock.active.size, 1);
  f.child.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'two', turn: { id: 'second', status: 'interrupted' } } }) + '\n');
  assert.deepEqual(starts, ['prevent-app-suspension']); assert.deepEqual(stops, [1]);
  const rejected = f.connection.call('turn/start', { threadId: 'rejected' });
  f.child.stdout.write(JSON.stringify({ id: f.writes.at(-1).id, error: { message: 'Turn rejected' } }) + '\n');
  await assert.rejects(rejected, /Turn rejected/); assert.deepEqual(stops, [1, 2]);
  const disconnected = f.connection.call('review/start', { threadId: 'review' });
  f.connection.disconnect(); await assert.rejects(disconnected, /Disconnected/); assert.deepEqual(stops, [1, 2, 3]);
  await assert.rejects(f.connection.call('turn/start', { threadId: 'offline' }), /Connect to Codex/);
  assert.deepEqual(stops, [1, 2, 3, 4]); assert.equal(lock.id, null);
});

test('stderr warnings survive split UTF-8 lines, omit raw text, and have a bounded event rate', async () => {
  const f = fixture(); const entries = [];
  f.connection.on('diagnostic', entry => entries.push(entry));
  await f.connection.connect();
  const warning = Buffer.from('\x1b[33mWARN\x1b[0m codex_core::responses_retry: timed out PRIVATE_MESSAGE 界\n');
  f.child.stderr.write(warning.subarray(0, 5));
  f.child.stderr.write(warning.subarray(5, warning.length - 2));
  f.child.stderr.write(warning.subarray(warning.length - 2));
  assert.equal(entries.filter(entry => entry.event === 'process.stderr').length, 1);
  assert.equal(entries.at(-1).details.reason, 'timeout');
  f.child.stderr.write('INFO codex_core::client: PRIVATE_MESSAGE\n');
  assert.equal(entries.filter(entry => entry.event === 'process.stderr').length, 1);
  f.child.stderr.write(('ERROR codex_core::client: connection reset PRIVATE_TOKEN\n').repeat(30));
  assert.equal(entries.filter(entry => entry.event === 'process.stderr').length, 20);
  f.child.stderr.write('x'.repeat(100000));
  f.child.stderr.end('\nERROR codex_core::client: final warning');
  await new Promise(resolve => setImmediate(resolve));
  f.child.emit('close', 1, 'SIGTERM');
  const exit = entries.find(entry => entry.event === 'process.exited');
  assert.equal(exit.details.exitCode, 1); assert.equal(exit.details.signal, 'SIGTERM'); assert.equal(exit.details.count, 12);
  assert.ok(!JSON.stringify(entries).includes('PRIVATE_'));
  f.child.stderr.emit('data', Buffer.from('ERROR old process: timed out\n'));
  assert.equal(entries.filter(entry => entry.event === 'process.stderr').length, 20);
});

test('unterminated stderr warning is classified on EOF', async () => {
  const f = fixture(); const entries = [];
  f.connection.on('diagnostic', entry => entries.push(entry));
  await f.connection.connect();
  f.child.stderr.end('ERROR codex_core::client: status 429 PRIVATE_MESSAGE');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(entries.at(-1).details.reason, 'rate-limit');
  assert.ok(!JSON.stringify(entries).includes('PRIVATE_'));
  f.connection.disconnect();
});

test('real transport notifications produce quiet and resumed diagnostics without sending recovery commands', async () => {
  const { TurnDiagnostics, DiagnosticLog } = require('../diagnostics.cjs');
  const f = fixture(); const entries = [];
  f.connection.on('diagnostic', entry => entries.push(entry));
  let now = 0;
  const turns = new TurnDiagnostics(f.connection, () => now);
  await f.connection.connect();
  const pending = f.connection.call('turn/start', { threadId: 'chat', input: [{ type: 'text', text: 'PRIVATE_MESSAGE' }] });
  const id = f.writes.at(-1).id;
  f.child.stdout.write(JSON.stringify({ id, result: { turn: { id: 'turn', status: 'inProgress' } } }) + '\n');
  await pending;
  const writes = f.writes.length;
  now = 60000; turns.check();
  assert.equal(entries.at(-1).event, 'turn.quiet');
  assert.equal(entries.at(-1).details.phase, 'waiting-for-output');
  assert.equal(f.writes.length, writes);
  f.child.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'chat', turnId: 'turn', delta: 'PRIVATE_REPLY' } }) + '\n');
  assert.equal(entries.at(-1).event, 'turn.first-output');
  assert.equal(entries.at(-1).details.firstOutputMs, 60000);
  f.child.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'chat', turn: { id: 'turn', status: 'completed' } } }) + '\n');
  assert.equal(entries.at(-1).event, 'turn.summary');
  assert.equal(entries.at(-1).details.reason, 'completed');
  assert.equal(f.writes.length, writes);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-codex-turn-log-'));
  try {
    const log = new DiagnosticLog(directory);
    for (const entry of entries) log.write(entry.event, entry.details);
    const text = fs.readFileSync(log.file, 'utf8');
    assert.ok(!text.includes('PRIVATE_'));
    assert.match(text, /"firstOutputMs":60000/);
    assert.match(text, /"idleMs":60000/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); f.connection.disconnect(); }
});

test('Codex review speed stays scoped to its turn, including early completion and rejected starts', async t => {
  for (const outcome of ['completed', 'early', 'rejected', 'changed', 'restoreFailed', 'restorePending']) await t.test(outcome, async t => {
    const { child, connection, writes } = fixture();
    t.after(() => connection.disconnect());
    await connection.connect();
    const threadId = 'review-chat';
    const send = message => child.stdout.write(JSON.stringify(message) + '\n');
    const reply = result => send({ id: writes.at(-1).id, result });
    const finish = id => send({ method: 'turn/completed', params: { threadId, turn: { id, status: 'completed' } } });
    const prior = outcome === 'early' ? 'priority' : null;
    const resume = connection.call('thread/resume', { threadId });
    reply({ thread: { id: threadId }, serviceTier: prior });
    await resume;
    const review = connection.call('review/start', { threadId, delivery: 'inline', serviceTierForTurn: prior ? 'default' : 'priority' });
    assert.equal(writes.at(-1).method, 'thread/settings/update');
    assert.deepEqual(writes.at(-1).params, { threadId, serviceTier: prior ? null : 'priority' });
    reply({});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes.at(-1).method, 'review/start');
    assert.deepEqual(writes.at(-1).params, { threadId, delivery: 'inline' });
    if (outcome === 'rejected') {
      send({ id: writes.at(-1).id, error: { message: 'Review rejected' } });
      await assert.rejects(review, /Review rejected/);
    } else {
      if (outcome === 'early') finish('review');
      reply({ turn: { id: 'review', status: 'inProgress' } });
      await review;
      if (outcome !== 'early') {
        finish('unrelated');
        assert.equal(writes.at(-1).method, 'review/start');
        if (outcome === 'changed') send({ method: 'thread/settings/updated', params: { threadId, threadSettings: { serviceTier: 'other' } } });
        finish('review');
      }
    }
    if (outcome === 'changed') {
      assert.equal(writes.at(-1).method, 'review/start');
    } else {
      assert.equal(writes.at(-1).method, 'thread/settings/update');
      assert.deepEqual(writes.at(-1).params, { threadId, serviceTier: prior });
      if (outcome === 'restoreFailed' || outcome === 'restorePending') {
        const restore = writes.at(-1);
        const normal = connection.call('review/start', { threadId, serviceTierForTurn: 'default' });
        assert.equal(writes.at(-1), restore);
        if (outcome === 'restoreFailed') {
          send({ id: restore.id, error: { message: 'Reset failed' } });
          await new Promise(resolve => setImmediate(resolve));
          assert.notEqual(writes.at(-1).id, restore.id);
          assert.equal(writes.at(-1).method, 'thread/settings/update');
          assert.deepEqual(writes.at(-1).params, { threadId, serviceTier: null });
        }
        reply({});
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(writes.at(-1).method, 'review/start');
        reply({ turn: { id: 'normal', status: 'completed' } });
        await normal;
        assert.equal(writes.at(-1).method, 'review/start');
        assert.equal(connection.tiers.get(threadId), null);
      } else reply({});
    }
    const next = connection.call('turn/start', { threadId, input: [] });
    assert.deepEqual(writes.at(-1).params, { threadId, input: [] });
    reply({ turn: { id: 'next' } });
    await next;
  });
});

test('speed notifications supersede only older requests for the same conversation', async t => {
  const { child, connection, writes } = fixture();
  t.after(() => connection.disconnect());
  await connection.connect();
  const resume = connection.call('thread/resume', { threadId: 'a' });
  const resumeId = writes.at(-1).id;
  const other = connection.call('thread/settings/update', { threadId: 'b', serviceTier: null });
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  send({ method: 'thread/settings/updated', params: { threadId: 'a', threadSettings: { serviceTier: 'priority' } } });
  send({ id: resumeId, result: { thread: { id: 'a' }, serviceTier: null } });
  send({ id: writes.at(-1).id, result: {} });
  await Promise.all([resume, other]);
  assert.equal(connection.tiers.get('a'), 'priority');
  assert.equal(connection.tiers.get('b'), null);
  const newer = connection.call('thread/settings/update', { threadId: 'a', serviceTier: null });
  send({ id: writes.at(-1).id, result: {} });
  await newer;
  assert.equal(connection.tiers.get('a'), null);
});

test('late resumes cannot undo a confirmed review speed restore without a notification', async t => {
  const { child, connection, writes } = fixture();
  t.after(() => connection.disconnect());
  await connection.connect();
  const threadId = 'late-resume';
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  const reply = (result, id = writes.at(-1).id) => send({ id, result });
  const startFast = () => connection.call('review/start', { threadId, serviceTierForTurn: 'priority' });
  const fast = startFast();
  reply({});
  await new Promise(resolve => setImmediate(resolve));
  reply({ turn: { id: 'fast', status: 'inProgress' } });
  await fast;
  const before = connection.call('thread/resume', { threadId });
  const beforeId = writes.at(-1).id;
  send({ method: 'turn/completed', params: { threadId, turn: { id: 'fast', status: 'completed' } } });
  const restore = writes.at(-1);
  assert.deepEqual(restore.params, { threadId, serviceTier: null });
  const during = connection.call('thread/resume', { threadId });
  reply({}, restore.id);
  reply({ thread: { id: threadId }, serviceTier: 'priority' }, beforeId);
  reply({ thread: { id: threadId }, serviceTier: 'priority' });
  await Promise.all([before, during]);
  assert.equal(connection.tiers.get(threadId), null);
  const next = startFast();
  assert.equal(writes.at(-1).method, 'thread/settings/update');
  assert.deepEqual(writes.at(-1).params, { threadId, serviceTier: 'priority' });
  reply({});
  await new Promise(resolve => setImmediate(resolve));
  reply({ turn: { id: 'next', status: 'completed' } });
  await next;
  reply({});
});

test('overlapping speed writes keep the latest successful choice in either reply order', async t => {
  const { child, connection, writes } = fixture();
  t.after(() => connection.disconnect());
  await connection.connect();
  for (const reversed of [false, true]) {
    const threadId = String(reversed);
    const update = serviceTier => connection.call('thread/settings/update', { threadId, serviceTier });
    const pending = [update('priority'), update(null)];
    const requests = writes.slice(-2);
    for (const { id } of reversed ? requests.reverse() : requests) child.stdout.write(JSON.stringify({ id, result: {} }) + '\n');
    await Promise.all(pending);
    assert.equal(connection.tiers.get(threadId), null);
    const fresh = connection.call('thread/resume', { threadId });
    child.stdout.write(JSON.stringify({ id: writes.at(-1).id, result: { thread: { id: threadId }, serviceTier: 'priority' } }) + '\n');
    await fresh;
    assert.equal(connection.tiers.get(threadId), 'priority');
  }
});

for (const order of ['before', 'after']) test(`a speed notification ${order} a restore reply wins for the next review`, async t => {
  const { child, connection, writes } = fixture();
  t.after(() => connection.disconnect());
  await connection.connect();
  const threadId = 'batch';
  const send = (...messages) => child.stdout.write(messages.map(message => JSON.stringify(message) + '\n').join(''));
  const reply = result => ({ id: writes.at(-1).id, result });
  const change = serviceTier => ({ method: 'thread/settings/updated', params: { threadId, threadSettings: { serviceTier } } });
  const fast = connection.call('review/start', { threadId, serviceTierForTurn: 'priority' });
  send(reply({}));
  await new Promise(resolve => setImmediate(resolve));
  send(reply({ turn: { id: 'fast', status: 'completed' } }));
  await fast;
  assert.deepEqual(writes.at(-1).params, { threadId, serviceTier: null });
  if (order === 'before') send(change(null), change('priority'), reply({}));
  else send(change(null), reply({}), change('priority'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connection.tiers.get(threadId), 'priority');
  const normal = connection.call('review/start', { threadId, serviceTierForTurn: 'default' });
  assert.equal(writes.at(-1).method, 'thread/settings/update');
  assert.deepEqual(writes.at(-1).params, { threadId, serviceTier: null });
  send(reply({}));
  await new Promise(resolve => setImmediate(resolve));
  send(reply({ turn: { id: 'normal', status: 'completed' } }));
  await normal;
  assert.deepEqual(writes.at(-1).params, { threadId, serviceTier: 'priority' });
  send(reply({}));
});

test('a conflicting speed update before review start does not run or undo the newer setting', async t => {
  const { child, connection, writes } = fixture();
  t.after(() => connection.disconnect());
  await connection.connect();
  const threadId = 'changed-before-start';
  const review = connection.call('review/start', { threadId, serviceTierForTurn: 'priority' });
  const update = writes.at(-1);
  child.stdout.write([
    JSON.stringify({ id: update.id, result: {} }),
    JSON.stringify({ method: 'thread/settings/updated', params: { threadId, threadSettings: { serviceTier: null } } })
  ].join('\n') + '\n');
  await assert.rejects(review, /speed changed/);
  assert.equal(writes.at(-1), update);
  assert.equal(connection.tiers.get(threadId), null);
  assert.equal(connection.reviewTiers.has(threadId), false);
});

test('a lost shared review acknowledgement restores only the unchanged temporary tier on reconnect', async t => {
  const connect = async () => {
    const f = fixture();
    await f.connection.connect({ host: 'shared-review' });
    f.connection.socket = { send: line => f.child.stdin.write(line), terminate() {} };
    t.after(() => f.connection.disconnect());
    return { ...f, reply: result => f.child.stdout.write(JSON.stringify({ id: f.writes.at(-1).id, result }) + '\n') };
  };
  for (const tier of ['priority', 'other']) {
    const threadId = 'review-' + tier;
    const first = await connect();
    const review = first.connection.call('review/start', { threadId, serviceTierForTurn: 'priority' });
    first.reply({});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(first.writes.at(-1).method, 'review/start');
    first.connection.disconnect();
    await assert.rejects(review, /Disconnected/);
    const next = await connect();
    const resume = next.connection.call('thread/resume', { threadId });
    next.reply({ thread: { id: threadId }, serviceTier: tier });
    await resume;
    if (tier === 'other') assert.equal(next.writes.at(-1).method, 'thread/resume');
    else {
      assert.deepEqual(next.writes.at(-1).params, { threadId, serviceTier: null });
      next.reply({});
    }
  }
});
