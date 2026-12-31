const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { ClaudeCodeConnection } = require('../claude-code.cjs');

const model = 'test-gateway-model';
const token = 'test-private-gateway-token';
async function fixture(t, retryDelays = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-claude-test-'));
  fs.writeFileSync(path.join(directory, 'claude-code.json'), JSON.stringify({ ANTHROPIC_BASE_URL: 'https://example.invalid/api', ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_MODEL: model }), { mode: 0o600 });
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(directory, 'native');
  const children = [], notifications = [];
  const connection = new ClaudeCodeConnection((command, args, options) => {
    const child = new EventEmitter();
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), command, args, options, messages: [] });
    child.stdin.on('data', chunk => child.messages.push(...chunk.toString().trim().split('\n').map(JSON.parse)));
    child.send = message => child.stdout.write(JSON.stringify(message) + '\n');
    child.close = code => { if (!child.closed) { child.closed = true; child.stdout.end(); child.emit('close', code); } };
    child.kill = () => child.close(null);
    children.push(child);
    return child;
  }, { directory, retryDelays });
  connection.on('notification', message => notifications.push(message));
  const options = { mode: 'local', executablePath: process.execPath, localCwd: directory };
  t.after(() => {
    connection.disconnect();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await connection.connect(options);
  const thread = async () => (await connection.call('thread/start', { cwd: directory, model })).thread;
  const start = async (thread, text = 'Hello') => (await connection.call('turn/start', { threadId: thread.id, model, input: [{ type: 'text', text }], sandboxPolicy: { type: 'workspaceWrite' } })).turn;
  return { connection, directory, options, children, notifications, thread, start };
}

function reply(child, text) {
  child.send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'message-' + randomUUID() } } });
  child.send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  child.send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { text } } });
  child.send({ type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'text', text }] } });
  child.send({ type: 'result', subtype: 'success', is_error: false, result: text });
  child.close(0);
}

test('an order from the open Mac screen goes along with the window and without thinking, and the chat only shows the order', async t => {
  const f = await fixture(t), c = f.connection, picture = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'anBlZw==' } };
  let looks = 0;
  const asks = [];
  c.macTools = given => { asks.push(given.asks); return []; };
  c.macScreen = async () => { looks++; return [{ type: 'text', text: '<mac-screen>\nMail\n@e1 button “Send”' }, picture]; };
  const thread = await f.thread(), order = { threadId: thread.id, input: [{ type: 'text', text: 'Open Mail' }], sandboxPolicy: { type: 'workspaceWrite' } };
  const { turn } = await c.call('turn/start', { ...order, screen: true }), child = f.children.at(-1);
  await new Promise(resolve => setImmediate(resolve));
  const sent = child.messages[0].message.content;
  assert.deepEqual(sent.map(part => part.type), ['text', 'text', 'image']);
  assert.deepEqual([child.options.env.MAX_THINKING_TOKENS, JSON.parse(child.options.env.CLAUDE_CODE_EXTRA_BODY)], ['0', { thinking: { type: 'disabled' } }]);
  assert.deepEqual(turn.items.map(item => item.content), [[{ type: 'text', text: 'Open Mail' }]]);
  const look = f.notifications.find(message => message.method === 'item/completed' && message.params.item.tool === 'look');
  assert.deepEqual(look.params.item.result.content, [{ type: 'text', text: 'Mail\n@e1 button “Send”' }]);
  // A command that the chat may not run is declined without a question. A question by the AI itself still gets through.
  child.send({ type: 'control_request', request_id: 'command', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'b', input: { command: 'rm file' } } });
  child.send({ type: 'control_request', request_id: 'question', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'q', input: { questions: [{ question: 'Which one?', options: [] }] } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(child.messages.at(-1).response.request_id, 'command');
  assert.equal(child.messages.at(-1).response.response.behavior, 'deny');
  assert.deepEqual(f.notifications.filter(message => /request/i.test(message.method)).map(message => message.method), ['item/tool/requestUserInput']);
  reply(child, 'Done'); await new Promise(resolve => setImmediate(resolve));

  await f.start(await f.thread());
  const plain = f.children.at(-1);
  assert.notEqual(plain, child);
  assert.deepEqual([plain.options.env.CLAUDE_CODE_EXTRA_BODY, plain.options.env.MAX_THINKING_TOKENS, looks], [process.env.CLAUDE_CODE_EXTRA_BODY, process.env.MAX_THINKING_TOKENS, 1]);
  assert.deepEqual(asks, [false, true], 'only a written message asks before risky steps');
});

test('questions from the Mac tools reach the phone, and pictures of the Mac do not', async t => {
  const f = await fixture(t), c = f.connection;
  c.macTools = () => ['--mcp-config', 'mac'];
  const thread = await f.thread(), turn = await f.start(thread), child = f.children.at(-1);
  assert.deepEqual(child.args.slice(-2), ['--mcp-config', 'mac']);
  const ask = (id, server) => child.send({ type: 'control_request', request_id: id, request: { subtype: 'elicitation', mcp_server_name: server, message: 'Click “Send” in Mail?', mode: 'form' } });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  for (const [decision, action] of [['accept', 'accept'], ['decline', 'decline']]) {
    ask(decision, 'remote-codex-mac'); await settle();
    const question = f.notifications.filter(message => message.method === 'item/commandExecution/requestApproval').at(-1);
    assert.deepEqual([question.params.threadId, question.params.turnId, question.params.command], [thread.id, turn.id, 'Click “Send” in Mail?']);
    await c.respond(question.id, { decision }); await settle();
    assert.equal(child.messages.at(-1).response.request_id, decision);
    assert.equal(child.messages.at(-1).response.response.action, action);
  }
  ask('other', 'another-server'); await settle();
  assert.equal(child.messages.at(-1).response.subtype, 'error');
  child.send({ type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'tool_use', id: 'step', name: 'mcp__remote-codex-mac__click', input: { element: '@e1' } }] } });
  child.send({ type: 'user', uuid: randomUUID(), message: { content: [{ type: 'tool_result', tool_use_id: 'step', content: [{ type: 'text', text: 'Mail' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }] }] } });
  await settle();
  const step = f.notifications.filter(message => message.method === 'item/completed' && message.params.item.id === 'step').at(-1).params.item;
  assert.deepEqual([step.server, step.tool, step.status, step.result.content], ['Mac', 'click', 'completed', [{ type: 'text', text: 'Mail' }]]);
  reply(child, 'Done');
});

test('Claude Code launches with a private conversation MCP configuration file', async t => {
  const f = await fixture(t);
  const configPath = path.join(f.directory, 'conversation-mcp.json');
  fs.writeFileSync(configPath, '{}');
  f.connection.conversationMcp = { configPath, token: 'private-mcp-token' };
  await f.start(await f.thread());
  assert.deepEqual(f.children[0].args.slice(-2), ['--mcp-config', configPath]);
  assert.ok(!f.children[0].args.join(' ').includes('private-mcp-token'));
  reply(f.children[0], 'Done');
  fs.unlinkSync(configPath);
  await f.start(await f.thread());
  assert.ok(!f.children[1].args.includes('--mcp-config'));
  reply(f.children[1], 'Done');
});

test('Claude Code startup errors redact configured credentials from version checks', async t => {
  const f = await fixture(t);
  const executable = path.join(f.directory, 'failing-version.js');
  fs.writeFileSync(executable, 'console.error("Version check failed: " + process.env.ANTHROPIC_AUTH_TOKEN); process.exit(1);', { mode: 0o700 });
  await assert.rejects(f.connection.connect({ ...f.options, executablePath: executable }), error => {
    assert.match(error.message, /Version check failed: \[redacted\]/);
    assert.ok(!error.message.includes(token));
    assert.equal(error.stderr, undefined);
    return true;
  });
});

test('Claude Code skips damaged session snapshots without exposing their contents or disabling other chats', async t => {
  const f = await fixture(t), c = f.connection, valid = await f.thread(), diagnostics = [];
  c.disconnect();
  const invalid = randomUUID(), legacy = randomUUID();
  const files = new Map([
    [invalid, '{broken ' + token],
    [legacy, JSON.stringify({ ...valid, id: legacy, turns: [{ id: randomUUID(), items: [] }] })]
  ]);
  for (const [id, data] of files) fs.writeFileSync(path.join(c.store, id + '.json'), data);
  c.on('diagnostic', entry => diagnostics.push(entry));
  await c.connect(f.options);
  assert.deepEqual((await c.call('thread/list')).data.map(thread => thread.id), [valid.id]);
  assert.deepEqual(new Set(diagnostics.map(entry => entry.details.threadId)), new Set(files.keys()));
  assert.ok(!JSON.stringify(diagnostics).includes(token));
  for (const [id, data] of files) assert.equal(fs.readFileSync(path.join(c.store, id + '.json'), 'utf8'), data);
});

test('Claude Code accepts inline images and rejects local paths for both sends and steering', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread();
  const file = path.join(f.directory, 'text.png');
  fs.writeFileSync(file, 'not an image');
  const local = { threadId: thread.id, input: [{ type: 'localImage', path: file }] };
  await assert.rejects(c.call('turn/start', local), /attachment type/);
  assert.equal(f.children.length, 0);
  const url = 'data:image/png;base64,iVBORw0KGgo=';
  const { turn } = await c.call('turn/start', { threadId: thread.id, input: [{ type: 'image', url }] });
  assert.equal(turn.items[0].content[0].url, url);
  await assert.rejects(c.call('turn/steer', { ...local, expectedTurnId: turn.id }), /attachment type/);
  assert.equal(f.children[0].messages.length, 1);
});

test('Claude Code searches literal and rendered titles within its own catalog', async t => {
  const f = await fixture(t), c = f.connection;
  const a = await f.thread(), b = await f.thread();
  await c.call('thread/name/set', { threadId: a.id, name: ':red_circle: Regression :warning:' });
  await c.call('thread/name/set', { threadId: b.id, name: '🔴 Regression ⚠' });
  for (const searchTerm of ['🔴 Regression ⚠️', ':red_circle: Regression :warning:']) {
    const result = await c.call('thread/list', { searchTerm });
    assert.deepEqual(new Set(result.data.map(thread => thread.id)), new Set([a.id, b.id]));
  }
});

test('Claude Code shares concurrent catalog loads and preserves a page after activity changes', async t => {
  const f = await fixture(t), c = f.connection;
  const threads = [];
  for (let i = 0; i < 4; i++) {
    const thread = await f.thread();
    c.sessions.get(thread.id).updatedAt = 100 - i;
    threads.push(thread.id);
  }
  let scans = 0;
  const discover = c.discover.bind(c);
  c.discover = () => { scans++; return discover(); };
  const query = { sortKey: 'updated_at' };
  const [first, single] = await Promise.all([c.call('thread/list', { ...query, limit: 2 }), c.call('thread/list', { ...query, limit: 1 })]);
  assert.equal(scans, 1);
  assert.deepEqual(first.data.map(row => row.id), threads.slice(0, 2));
  assert.equal(single.data[0].id, threads[0]);
  c.sessions.get(threads[2]).updatedAt = 101;
  const fresh = await c.call('thread/list', { ...query, limit: 2 });
  assert.equal(fresh.data[0].id, threads[2]);
  const rest = await c.call('thread/list', { ...query, cursor: first.nextCursor, limit: 2 });
  assert.deepEqual(rest.data.map(row => row.id), threads.slice(2));
  assert.equal(rest.nextCursor, null);
  assert.equal(scans, 2);
  await assert.rejects(c.call('thread/list', { ...query, cursor: single.nextCursor, searchTerm: 'different' }), error => error.code === 'CONVERSATION_LIST_EXPIRED');
  c.disconnect(); await c.connect(f.options);
  await assert.rejects(c.call('thread/list', { ...query, cursor: single.nextCursor }), error => error.code === 'CONVERSATION_LIST_EXPIRED');
});

test('configured Claude Code model streams a turn, resumes the native session, and reloads paginated history', async t => {
  const f = await fixture(t);
  const { connection: c } = f;
  const catalog = await c.call('model/list');
  assert.deepEqual(catalog.data.map(entry => entry.model), [model]);
  assert.ok(!JSON.stringify(catalog).includes(token));
  const thread = await f.thread(), first = await f.start(thread);
  const child = f.children[0];
  // Claude Code reaches the gateway through the relay, so it never sees the real token.
  assert.match(child.options.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(child.options.env.ANTHROPIC_AUTH_TOKEN, /^[0-9a-f]{64}$/);
  assert.equal(child.args[child.args.indexOf('--permission-mode') + 1], 'default');
  assert.equal(child.args[child.args.indexOf('--session-id') + 1], thread.id);
  assert.equal(child.messages[0].uuid, first.id);
  await c.call('thread/name/set', { threadId: thread.id, name: 'Renamed while working' });
  reply(child, 'Hello there');
  const native = path.join(f.directory, 'native', 'projects', 'workspace');
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(path.join(native, thread.id + '.jsonl'), JSON.stringify({ type: 'user', uuid: first.id, sessionId: thread.id, cwd: thread.cwd, timestamp: new Date().toISOString(), message: { content: 'Hello' } }) + '\n');
  const second = await f.start(thread, 'Again');
  assert.equal(f.children[1].args[f.children[1].args.indexOf('--resume') + 1], path.join(f.directory, 'native', 'projects', 'workspace', thread.id + '.jsonl'));
  reply(f.children[1], 'Second response');
  const brief = await c.call('thread/turns/list', { threadId: thread.id, limit: 1, itemsView: 'notLoaded' });
  assert.equal(brief.data[0].id, second.id);
  assert.deepEqual(brief.data[0].items, []);
  const older = await c.call('thread/turns/list', { threadId: thread.id, cursor: brief.nextCursor, limit: 1 });
  assert.equal(older.data[0].id, first.id);
  assert.deepEqual(older.data[0].items.map(item => item.type), ['userMessage', 'agentMessage']);
  assert.equal(older.data[0].items[1].text, 'Hello there');
  c.disconnect(); await c.connect(f.options);
  const restored = await c.call('thread/turns/list', { threadId: thread.id });
  assert.equal(restored.data[0].items[1].text, 'Second response');
  assert.equal((await c.call('thread/read', { threadId: thread.id })).thread.name, 'Renamed while working');
  await c.call('thread/archive', { threadId: thread.id });
  const [active, archived] = await Promise.all([c.call('thread/list'), c.call('thread/list', { archived: true })]);
  assert.equal(active.data.length, 0);
  assert.deepEqual(archived.data.map(row => row.id), [thread.id]);
  await assert.rejects(c.call('thread/read', { threadId: thread.id }), /not found/);
  await c.call('thread/unarchive', { threadId: thread.id });
  assert.equal((await c.call('thread/list', { archived: true })).data.length, 0);
  assert.equal((await c.call('thread/turns/list', { threadId: thread.id })).data[0].items[1].text, 'Second response');
});

test('Claude Code approvals and stop commands stay scoped to their running conversation', async t => {
  const f = await fixture(t), c = f.connection;
  const first = await f.thread(), second = await f.thread();
  const turn = await f.start(first); await f.start(second);
  const [a, b] = f.children;
  a.send({ type: 'control_request', request_id: 'tool-request', parent_tool_use_id: 'subagent', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool', input: { command: 'printf test' } } });
  const approval = f.notifications.find(message => message.method.endsWith('/requestApproval'));
  assert.equal(approval.params.threadId, first.id);
  assert.match(approval.params.command, /printf test/);
  await c.respond(approval.id, { decision: 'accept' });
  assert.equal(a.messages.at(-1).response.response.behavior, 'allow');
  assert.equal(b.messages.length, 1);
  b.send({ type: 'control_request', request_id: 'question-request', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [
    { question: 'Which option?', options: [{ label: 'First' }] },
    { question: 'Which files?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }
  ] } } });
  const question = f.notifications.find(message => message.method.endsWith('/requestUserInput'));
  assert.equal(question.params.threadId, second.id);
  assert.equal(question.params.questions[1].multiSelect, true);
  await c.respond(question.id, { answers: { '0': { answers: ['First'] }, '1': { answers: ['A', 'B'] } } });
  assert.deepEqual(b.messages.at(-1).response.response.updatedInput.answers, { 'Which option?': 'First', 'Which files?': 'A, B' });
  await c.call('turn/interrupt', { threadId: first.id, turnId: turn.id });
  assert.equal(a.messages.at(-1).request.subtype, 'interrupt');
  a.close(null);
  assert.equal((await c.call('thread/read', { threadId: second.id })).thread.status.type, 'active');
  b.send({ type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'tool_use', id: 'edit-tool', name: 'Edit', input: { file_path: '/tmp/sample.txt', old_string: 'hello', new_string: 'greetings' } }] } });
  b.send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'edit-tool', content: 'File updated' }] }, tool_use_result: { filePath: '/tmp/sample.txt', structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-hello', '+greetings'] }] } });
  reply(b, 'Finished ' + token);
  assert.ok(!JSON.stringify(f.notifications).includes(token));
  const endings = f.notifications.filter(message => message.method === 'turn/completed');
  assert.deepEqual(endings.map(message => message.params.turn.status), ['interrupted', 'completed']);
  const change = endings[1].params.turn.items.find(item => item.type === 'fileChange');
  assert.equal(change.changes[0].diff, '@@ -1,1 +1,1 @@\n-hello\n+greetings');
  await assert.rejects(c.call('turn/start', { threadId: first.id, input: [{type:'text', text:'test'}], sandboxPolicy:{type:'readOnly'} }), /read-only/);
  await assert.rejects(c.call('thread/start', { cwd: f.directory, model: '--invalid' }), /available Claude Code model/);
});

test('Claude Code steering interrupts the active query, confirms native delivery, and reloads as one turn', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), turn = await f.start(thread), child = f.children[0];
  const other = await f.thread(); await f.start(other);
  await assert.rejects(c.call('turn/steer', { threadId: thread.id, expectedTurnId: randomUUID(), input: [{ type: 'text', text: 'Wrong turn' }] }), /already finished/);
  assert.equal(child.messages.length, 1);
  const approval = { type: 'control_request', request_id: 'approval-in-each-process', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool', input: { command: 'printf test' } } };
  child.send(approval); f.children[1].send(approval);
  const requests = f.notifications.filter(event => event.method.endsWith('/requestApproval'));
  const canceled = requests.find(event => event.params.threadId === thread.id).id;
  const unaffected = requests.find(event => event.params.threadId === other.id).id;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const steering = c.call('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'Change direction' }] });
  const input = child.messages.at(-1);
  assert.equal(input.priority, 'now');
  assert.ok(child.args.includes('--replay-user-messages'));
  assert.equal(f.children[1].messages.length, 1);
  child.send({ type: 'control_cancel_request', request_id: approval.request_id });
  child.send({ type: 'control_cancel_request', request_id: approval.request_id });
  assert.equal(f.notifications.filter(event => event.method === 'serverRequest/resolved' && event.params.requestId === canceled).length, 1);
  assert.ok(c.requests.has(unaffected));
  await assert.rejects(c.respond(canceled, { decision: 'accept' }), /no longer pending/);
  child.send({ type: 'result', subtype: 'error_during_execution', is_error: true });
  assert.equal(child.stdin.writableEnded, false);
  assert.equal((await c.call('thread/read', { threadId: thread.id })).thread.status.type, 'active');
  child.send({ ...input, isReplay: true });
  assert.equal((await steering).turnId, turn.id);
  t.mock.timers.tick(90001);
  assert.equal((await c.call('thread/read', { threadId: thread.id })).thread.status.type, 'active');
  child.send({ ...input, isReplay: true });
  nativePrompt(f, thread, turn.id, 'Hello');
  nativePrompt(f, thread, input.uuid, 'Change direction', 'Changed');
  reply(child, 'Changed');
  reply(f.children[1], 'Other reply');
  c.disconnect(); await c.connect(f.options);
  const history = (await c.call('thread/turns/list', { threadId: thread.id })).data;
  assert.equal(history.length, 1);
  assert.equal(history[0].status, 'completed');
  assert.deepEqual(history[0].items.map(item => item.type), ['userMessage', 'userMessage', 'agentMessage']);
  assert.equal(history[0].items[1].id, input.uuid);
  assert.equal(history[0].items[2].text, 'Changed');
});

test('a closed Claude Code process rejects unconfirmed steering for safe queue recovery', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), turn = await f.start(thread);
  const steering = c.call('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'Still queued' }] });
  const rejected = assert.rejects(steering, /before confirming/);
  f.children[0].close(1);
  await rejected;
  const history = (await c.call('thread/turns/list', { threadId: thread.id })).data[0];
  assert.equal(history.status, 'failed');
  assert.equal(history.items.length, 1);
});

test('Claude Code terminal results settle missing steering acknowledgements even without a child close event', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), turn = await f.start(thread), child = f.children[0];
  const input = [{ type: 'text', text: 'Still queued' }];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const steering = c.call('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, input });
  const rejected = assert.rejects(steering, /before confirming/);
  const signals = [];
  child.kill = signal => signals.push(signal);
  const result = { type: 'result', subtype: 'error_during_execution', is_error: true };
  child.send(result);
  t.mock.timers.tick(9000);
  child.send({ type: 'control_request', parent_tool_use_id: 'subagent', request_id: 'late-tool', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool', input: { command: 'true' } } });
  child.send(result);
  t.mock.timers.tick(1000);
  await rejected;
  assert.deepEqual(signals, ['SIGKILL']);
  assert.equal((await c.call('thread/read', { threadId: thread.id })).thread.status.type, 'idle');
  const history = (await c.call('thread/turns/list', { threadId: thread.id })).data[0];
  assert.equal(history.status, 'failed');
  assert.match(history.error.message, /before confirming the steering message/);
  assert.equal(history.items.length, 1);
  child.close(0);
  assert.equal(f.notifications.filter(event => event.method === 'turn/completed').length, 1);
});

test('Claude Code steering acknowledgements have a deadline even without a terminal result or after new activity', async t => {
  for (const hasResult of [false, true]) await t.test(hasResult ? 'interim result' : 'no result', async t => {
    const f = await fixture(t), c = f.connection;
    const thread = await f.thread(), turn = await f.start(thread), child = f.children[0];
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const steering = c.call('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'Unconfirmed' }] });
    const rejected = assert.rejects(steering, /before confirming/);
    const sent = child.messages.at(-1), signals = [];
    child.kill = signal => signals.push(signal);
    if (hasResult) child.send({ type: 'result', subtype: 'error_during_execution', is_error: true });
    t.mock.timers.tick(5000);
    child.send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'new-message' } } });
    t.mock.timers.tick(84999);
    assert.equal((await c.call('thread/read', { threadId: thread.id })).thread.status.type, 'active');
    t.mock.timers.tick(1);
    await rejected;
    assert.deepEqual(signals, ['SIGKILL']);
    child.send({ ...sent, isReplay: true });
    child.close(0);
    assert.equal((await c.call('thread/read', { threadId: thread.id })).thread.status.type, 'idle');
    const history = (await c.call('thread/turns/list', { threadId: thread.id })).data[0];
    assert.equal(history.status, 'failed');
    assert.match(history.error.message, /timed out before confirming/);
    assert.equal(history.items.length, 1);
    assert.equal(f.notifications.filter(event => event.method === 'turn/completed').length, 1);
  });
});

test('native Claude Code history is imported without starting a turn', async t => {
  const f = await fixture(t), c = f.connection;
  const root = path.join(f.directory, 'native/projects/workspace'), id = randomUUID(), user = randomUUID(), answer = randomUUID();
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, id + '.jsonl'), [
    { type: 'user', uuid: user, sessionId: id, cwd: f.directory, timestamp: new Date().toISOString(), message: { content: 'Native question' } },
    { type: 'assistant', uuid: answer, sessionId: id, cwd: f.directory, timestamp: new Date().toISOString(), message: { id: 'native-answer', content: [{ type: 'text', text: 'Native answer' }], usage: { input_tokens: 80, output_tokens: 20, cache_read_input_tokens: 100 } } }
  ].map(JSON.stringify).join('\n') + '\n');
  const threads = await c.call('thread/list'); assert.equal(threads.data[0].id, id);
  assert.equal(threads.data[0].transcriptPath, path.join(root, id + '.jsonl'));
  assert.deepEqual(await c.call('thread/tokenUsage/read', { threadId: id }), { total: { totalTokens: 200, inputTokens: 180, outputTokens: 20, cachedInputTokens: 100 }, recorded: true });
  const history = await c.call('thread/turns/list', { threadId: id });
  assert.equal(history.data[0].items[1].text, 'Native answer'); assert.equal(f.children.length, 0);
});

function nativePrompt(f, thread, turnId, prompt, replyText) {
  const folder = path.join(f.directory, 'native', 'projects', 'workspace');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, thread.id + '.jsonl');
  const common = { sessionId: thread.id, cwd: thread.cwd, timestamp: new Date().toISOString() };
  const rows = [{ ...common, type: 'user', uuid: turnId, message: { content: prompt } }];
  if (replyText) rows.push({ ...common, type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'text', text: replyText }] } });
  fs.appendFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
  return file;
}

test('the window that went along with an order never shows up in a saved chat', async t => {
  const f = await fixture(t), c = f.connection, chat = { id: randomUUID(), cwd: f.directory };
  nativePrompt(f, chat, randomUUID(), [{ type: 'text', text: 'Open Mail' }, { type: 'text', text: '<mac-screen>\nMail\n@e1 button “Send”' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'anBlZw==' } }]);
  await c.connect(f.options);
  const [{ preview }] = (await c.call('thread/list', { cwd: f.directory, limit: 10 })).data, [turn] = (await c.call('thread/turns/list', { threadId: chat.id, limit: 10 })).data;
  assert.equal(preview, 'Open Mail');
  assert.deepEqual(turn.items[0].content, [{ type: 'text', text: 'Open Mail' }]);
});

test('Claude Code skips unreadable native files and malformed rows without blocking healthy chats', async t => {
  const f = await fixture(t), c = f.connection, diagnostics = [];
  const healthy = { id: randomUUID(), cwd: f.directory }, damaged = { id: randomUUID(), cwd: f.directory };
  const file = nativePrompt(f, healthy, randomUUID(), [null, { type: 'text', text: 'Readable' }]);
  fs.writeFileSync(file, 'null\n' + JSON.stringify({ sessionId: healthy.id, cwd: {} }) + '\n' + fs.readFileSync(file, 'utf8'));
  const denied = nativePrompt(f, damaged, randomUUID(), 'Unreadable');
  const read = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (name, ...args) => {
    if (name !== denied) return read(name, ...args);
    const stream = new PassThrough();
    process.nextTick(() => stream.destroy(Object.assign(new Error(token), { code: 'EACCES' })));
    return stream;
  });
  c.on('diagnostic', event => diagnostics.push(event));
  await c.connect(f.options);
  const threads = await c.call('thread/list');
  assert.deepEqual(threads.data.map(thread => thread.id), [healthy.id]);
  assert.equal(threads.data[0].preview, 'Readable');
  const history = await c.call('thread/turns/list', { threadId: healthy.id });
  assert.equal(history.data[0].items[0].content[0].text, 'Readable');
  await f.start(healthy);
  assert.ok(diagnostics.some(event => event.details.threadId === damaged.id && event.details.reason === 'EACCES'));
  assert.ok(!JSON.stringify(diagnostics).includes(token));
});

test('Claude Code shares oversized history reads without retaining the result or evicting smaller chats', async t => {
  const f = await fixture(t), c = f.connection, small = await f.thread(), large = await f.thread();
  const smallFile = nativePrompt(f, small, randomUUID(), 'Small'), largeFile = nativePrompt(f, large, randomUUID(), 'Large');
  await c.discover();
  const history = thread => c.call('thread/turns/list', { threadId: thread.id });
  await history(small); await history(large);
  const stat = fs.promises.stat, read = fs.createReadStream;
  t.mock.method(fs.promises, 'stat', async file => {
    const info = await stat(file);
    if (file === largeFile) info.size = 65 * 1024 * 1024;
    return info;
  });
  let reads = 0;
  t.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (file === largeFile) reads++;
    return read(file, ...args);
  });
  const pages = await Promise.all([history(large), history(large)]);
  assert.equal(pages[0].data[0].items[0].content[0].text, 'Large');
  assert.equal(reads, 1);
  assert.deepEqual([...c.historyCache.keys()], [smallFile]);
});

test('Claude Code reuses native histories across switches, invalidates changes and evicts old histories', async t => {
  const f = await fixture(t), c = f.connection;
  const threads = [], files = [];
  for (let i = 0; i < 5; i++) {
    const thread = await f.thread(); threads.push(thread);
    files.push(nativePrompt(f, thread, randomUUID(), 'Prompt ' + i, 'Reply ' + i));
  }
  await c.discover();
  const reads = [], createReadStream = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (files.includes(file)) reads.push(file);
    return createReadStream(file, ...args);
  });
  const history = index => c.call('thread/turns/list', { threadId: threads[index].id });
  await history(0); await history(1); await history(0);
  assert.deepEqual(reads, [files[0], files[1]]);
  const added = randomUUID(); nativePrompt(f, threads[0], added, 'New prompt', 'New reply');
  assert.ok((await history(0)).data.some(turn => turn.id === added));
  assert.deepEqual(reads, [files[0], files[1], files[0]]);
  await history(2); await history(3); await history(4);
  assert.equal(c.historyCache.size, 4);
  assert.ok(!c.historyCache.has(files[1]));
  await history(1);
  assert.equal(reads.filter(file => file === files[1]).length, 2);
  c.disconnect(); assert.equal(c.historyCache.size, 0);
});

test('concurrent Claude history reads share a file version and an older read cannot replace a newer cache', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), originalId = randomUUID();
  const file = nativePrompt(f, thread, originalId, 'Original prompt', 'Original reply');
  await c.discover();
  const entered = deferred(), release = deferred(), statsReady = deferred();
  let reads = 0, stats = 0;
  const createReadStream = fs.createReadStream, stat = fs.promises.stat;
  t.mock.method(fs, 'createReadStream', (name, ...args) => {
    if (name === file && ++reads === 1) {
      const stream = new PassThrough(), contents = fs.readFileSync(file);
      entered.resolve(); release.promise.then(() => stream.end(contents));
      return stream;
    }
    return createReadStream(name, ...args);
  });
  t.mock.method(fs.promises, 'stat', async (name, ...args) => {
    const result = await stat(name, ...args);
    if (name === file && ++stats === 3) statsReady.resolve();
    return result;
  });
  const history = () => c.call('thread/turns/list', { threadId: thread.id });
  const first = history(); await entered.promise;
  const second = history(), third = history();
  try {
    await statsReady.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1);
    const added = randomUUID(); nativePrompt(f, thread, added, 'New prompt', 'New reply');
    const latest = await history();
    assert.ok(latest.data.some(turn => turn.id === added));
    assert.equal(reads, 2);
    release.resolve();
    for (const result of await Promise.all([first, second, third])) assert.deepEqual(result.data.map(turn => turn.id), [originalId]);
    assert.ok((await history()).data.some(turn => turn.id === added));
    assert.equal(reads, 2);
    assert.equal(c.historyReads.size, 0);
  } finally { release.resolve(); await Promise.allSettled([first, second, third]); }
});

test('legacy interrupted turns recover native replies and migrate without rewriting older turns', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), id = randomUUID(), at = Date.now();
  const replyId = randomUUID();
  const record = { ...thread, turns: [{ id, status: 'inProgress', items: [{ id, type: 'userMessage', content: [{ type: 'text', text: 'Original' }], startedAtMs: at }, { id: replyId, type: 'agentMessage', text: 'Reply saved', startedAtMs: at + 1 }] }] };
  c.disconnect();
  const sessionFile = path.join(f.directory, 'claude-sessions', thread.id + '.json');
  fs.writeFileSync(sessionFile, JSON.stringify(record));
  const native = nativePrompt(f, thread, id, 'Original', 'Reply saved by native Claude before the crash');
  await c.connect(f.options);
  const oldTurnFile = path.join(f.directory, 'claude-sessions', thread.id, id + '.json');
  const snapshot = () => [sessionFile, oldTurnFile].map(file => fs.readFileSync(file, 'utf8'));
  const original = snapshot();
  const preview = await c.call('thread/turns/list', { threadId: thread.id, readOnly: true });
  assert.equal(preview.data[0].items[1].text, 'Reply saved by native Claude before the crash');
  assert.deepEqual(snapshot(), original);
  const history = await c.call('thread/turns/list', { threadId: thread.id });
  assert.equal(history.data[0].status, 'interrupted');
  assert.equal(history.data[0].items.length, 2);
  assert.equal(history.data[0].items[1].id, replyId);
  assert.equal(history.data[0].items[1].text, 'Reply saved by native Claude before the crash');
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile)).turns, []);
  const before = fs.readFileSync(oldTurnFile, 'utf8');
  assert.notEqual(before, original[1]);
  const next = await f.start(thread, 'Continue');
  reply(f.children[0], 'Follow-up');
  assert.equal(fs.readFileSync(oldTurnFile, 'utf8'), before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(oldTurnFile), next.id + '.json'))).status, 'completed');
  c.disconnect(); await c.connect(f.options);
  assert.equal(c.sessions.get(thread.id).turns, undefined);
  fs.unlinkSync(native);
  await c.call('thread/list');
  const restored = await c.call('thread/turns/list', { threadId: thread.id });
  assert.equal(restored.data.find(turn => turn.id === id).items[1].text, 'Reply saved by native Claude before the crash');
});

test('Claude Code refuses to silently replace missing native history but permits a failed first prompt to retry', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), first = await f.start(thread);
  f.children[0].close(1);
  const second = await f.start(thread, 'Retry first prompt');
  assert.ok(f.children[1].args.includes('--session-id'));
  reply(f.children[1], 'Completed response');
  const native = nativePrompt(f, thread, second.id, 'Retry first prompt', 'Completed response');
  await c.call('thread/list'); fs.unlinkSync(native);
  await assert.rejects(f.start(thread, 'Follow-up'), /Native Claude Code history is missing/);
  assert.equal(f.children.length, 2);
  const history = await c.call('thread/turns/list', { threadId: thread.id });
  assert.equal(history.data.find(turn => turn.id === first.id).status, 'failed');
  assert.equal(history.data.find(turn => turn.id === second.id).items[1].text, 'Completed response');
});

test('Claude Code resumes a known native file without scanning unrelated conversations', async t => {
  const f = await fixture(t), thread = await f.thread(), first = await f.start(thread);
  nativePrompt(f, thread, first.id, 'Hello', 'First response');
  reply(f.children[0], 'First response');
  await f.connection.discover();
  const scans = t.mock.method(fs.promises, 'readdir');
  await f.start(thread, 'Continue');
  assert.ok(f.children[1].args.includes('--resume'));
  assert.ok(!scans.mock.calls.some(call => call.arguments[0] === path.join(f.directory, 'native', 'projects')));
  reply(f.children[1], 'Done');
});

test('Claude Code reserves the conversation before discovering history and runs resumed turns in the mapped workspace', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), discover = c.discover.bind(c);
  let release;
  c.discover = () => new Promise(resolve => { release = resolve; });
  const pending = f.start(thread, 'First');
  await assert.rejects(f.start(thread, 'Concurrent'), /already running/);
  await assert.rejects(c.call('thread/archive', { threadId: thread.id }), /Stop Claude Code/);
  release(); const first = await pending;
  c.discover = discover;
  nativePrompt(f, thread, first.id, 'First', 'First response');
  reply(f.children[0], 'First response');
  const mapped = path.join(f.directory, 'mapped'); fs.mkdirSync(mapped);
  const second = (await c.call('turn/start', { threadId: thread.id, cwd: mapped, model, input: [{ type: 'text', text: 'Second' }] })).turn;
  assert.equal(f.children[1].options.cwd, fs.realpathSync(mapped));
  assert.equal(f.children[1].args[f.children[1].args.indexOf('--resume') + 1], path.join(f.directory, 'native', 'projects', 'workspace', thread.id + '.jsonl'));
  reply(f.children[1], 'Second response');
  const history = await c.call('thread/turns/list', { threadId: thread.id });
  assert.deepEqual(new Set(history.data.map(turn => turn.id)), new Set([first.id, second.id]));
  assert.equal((await c.call('thread/read', { threadId: thread.id })).thread.cwd, fs.realpathSync(mapped));
});

test('Claude Code redacts credentials split across streaming chunks and reports useful stderr on failure', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(); await f.start(thread);
  const child = f.children[0];
  const stream = event => child.send({ type: 'stream_event', event });
  stream({ type: 'message_start', message: { id: 'm' } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Before ' + token.slice(0, 5) } });
  stream({ type: 'content_block_delta', index: 0, delta: { text: token.slice(5, 12) } });
  const partial = await c.call('thread/turns/list', { threadId: thread.id });
  assert.equal(partial.data[0].items[1].text, 'Before ');
  stream({ type: 'content_block_delta', index: 0, delta: { text: token.slice(12) + ' after t' } });
  stream({ type: 'content_block_stop', index: 0 });
  const text = f.notifications.filter(event => event.method === 'item/agentMessage/delta').map(event => event.params.delta).join('');
  assert.equal(text, 'Before [redacted] after t');
  child.stderr.write('Gateway rejected ' + token.slice(0, 8)); child.stderr.write(token.slice(8));
  child.close(1);
  const turn = f.notifications.find(event => event.method === 'turn/completed').params.turn;
  assert.equal(turn.status, 'failed');
  assert.match(turn.error.message, /Gateway rejected \[redacted\]/);
  assert.ok(!JSON.stringify(f.notifications).includes(token));
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const tasks = (...types) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: types.map((task_type, index) => ({ task_id: 'task-' + index, task_type })) });
const says = (child, text) => child.send({ type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'text', text }] } });
const result = (text, more) => ({ type: 'result', subtype: 'success', is_error: false, result: text, ...more });
const report = { origin: { kind: 'task-notification' } };
const until = async check => {
  const deadline = Date.now() + 3000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
  assert.ok(check());
};
const last = async (f, thread) => (await f.connection.call('thread/turns/list', { threadId: thread.id })).data[0];

test('Claude Code keeps running after an answer until its helpers are done, and the message ends with their report', async t => {
  const f = await fixture(t), thread = await f.thread(), turn = await f.start(thread), child = f.children[0];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kills = []; child.kill = () => { kills.push(true); child.close(143); };
  const done = () => f.notifications.filter(event => event.method === 'turn/completed');
  child.send({ ...child.messages[0], isReplay: true });
  child.send(tasks('local_agent', 'local_agent')); says(child, 'Two helpers are on it.'); child.send(result('Two helpers are on it.'));
  t.mock.timers.tick(3600000);
  assert.equal(child.stdin.writableEnded, false);
  assert.deepEqual([kills.length, done().length], [0, 0]);
  // The first helper reports back, and right after that the second one.
  child.send(tasks('local_agent')); child.send({ type: 'system', subtype: 'status', status: 'requesting' });
  t.mock.timers.tick(60000);
  says(child, 'The first is done.'); child.send(tasks()); child.send(result('The first is done.', report));
  t.mock.timers.tick(1000);
  child.send({ type: 'system', subtype: 'status', status: 'requesting' });
  t.mock.timers.tick(60000);
  assert.deepEqual([kills.length, done().length, child.stdin.writableEnded], [0, 0, false]);
  // Until then the person can still write to it.
  const steering = f.connection.call('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'And hurry' }] });
  child.send({ ...child.messages.at(-1), isReplay: true }); await steering;
  says(child, 'All done.'); child.send(result('All done.', report));
  t.mock.timers.tick(1500);
  assert.equal(child.stdin.writableEnded, true);
  // A process that does not end by itself is closed. That is not a failure of the answer.
  t.mock.timers.tick(5000);
  assert.equal(kills.length, 1);
  assert.deepEqual(done().map(event => event.params.turn.status), ['completed']);
  assert.deepEqual((await last(f, thread)).items.filter(item => item.type === 'agentMessage').map(item => item.text), ['Two helpers are on it.', 'The first is done.', 'All done.']);
});

test('the chat shows live what a helper of Claude Code does, and keeps its report', async t => {
  const f = await fixture(t), thread = await f.thread(); await f.start(thread);
  const child = f.children[0], task = (subtype, more) => child.send({ type: 'system', subtype, task_id: 'a', tool_use_id: 'agent', ...more });
  const shown = () => f.notifications.filter(event => event.params?.item?.helper).map(event => event.params.item.helper);
  child.send({ type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'tool_use', id: 'agent', name: 'Agent', input: { prompt: 'Look at the login' } }, { type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'ls' } }] } });
  // A command that Claude Code waits for is no helper.
  child.send({ type: 'system', subtype: 'task_started', task_id: 'b', tool_use_id: 'shell', task_type: 'local_bash', is_backgrounded: false, description: 'List' });
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  task('task_started', { task_type: 'local_agent', subagent_type: 'Explore', is_backgrounded: true, description: 'Check the login' });
  assert.deepEqual(shown(), [{ kind: 'agent', type: 'Explore', title: 'Check the login', status: 'running', startedAtMs: 1000000 }]);
  for (let step = 1; step <= 30; step++) { t.mock.timers.tick(200); task('task_progress', { description: 'Reading file ' + step, usage: { tool_uses: step, total_tokens: step * 1000 } }); }
  assert.ok(shown().length <= 5, 'too much for a phone: ' + shown().length);
  assert.match(shown().at(-1).activity, /^Reading file \d+$/);
  // The tool's own result arrives while the helper works, and must not end it.
  child.send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent', content: 'Started ' + token }] } });
  assert.equal(shown().at(-1).status, 'running');
  assert.equal(shown().at(-1).steps, 30);
  task('task_updated', { patch: { status: 'completed' } }); t.mock.timers.tick(50);
  task('task_notification', { status: 'completed', summary: 'The login is fine. ' + token, usage: { tool_uses: 31, total_tokens: 7 } });
  child.send({ type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'tool_use', id: 'second', name: 'Agent', input: {} }] } });
  child.send({ type: 'system', subtype: 'task_started', task_id: 'c', tool_use_id: 'second', task_type: 'local_agent', is_backgrounded: true, description: 'Too slow' });
  child.close(1);
  const items = (await last(f, thread)).items;
  assert.deepEqual(items.find(item => item.id === 'agent').helper, { kind: 'agent', type: 'Explore', title: 'Check the login', status: 'completed', startedAtMs: 1000000, activity: '', steps: 31, tokens: 30000, endedAtMs: 1006000, report: 'The login is fine. [redacted]' });
  assert.equal(items.find(item => item.id === 'shell').helper, undefined);
  assert.equal(items.find(item => item.id === 'second').helper.status, 'stopped');
});

test('a background shell that never ends does not keep a message open forever, and a finished helper without a report ends it soon', async t => {
  const f = await fixture(t), shell = await f.thread(), quiet = await f.thread();
  await f.start(shell); await f.start(quiet);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.children[0].send(tasks('local_bash')); says(f.children[0], 'The server runs.'); f.children[0].send(result('The server runs.'));
  f.children[1].send(tasks('local_agent')); says(f.children[1], 'Working.'); f.children[1].send(result('Working.')); f.children[1].send(tasks());
  t.mock.timers.tick(10000); t.mock.timers.tick(1500); t.mock.timers.tick(5000);
  assert.deepEqual([(await last(f, shell)).status, (await last(f, quiet)).status], ['inProgress', 'completed']);
  t.mock.timers.tick(600000); t.mock.timers.tick(1500); t.mock.timers.tick(5000);
  assert.equal((await last(f, shell)).status, 'completed');
});

test('a report about helpers of an earlier message is not taken for the answer', async t => {
  const f = await fixture(t), thread = await f.thread(); await f.start(thread, 'Second question');
  const child = f.children[0];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  child.send(result('', { num_turns: 0, ...report }));
  t.mock.timers.tick(60000);
  assert.equal(child.closed, undefined);
  assert.equal(child.stdin.writableEnded, false);
  child.send({ ...child.messages[0], isReplay: true });
  reply(child, 'Second answer');
  const turn = await last(f, thread);
  assert.deepEqual([turn.status, turn.items.at(-1).text], ['completed', 'Second answer']);
});

test('Claude Code starts again by itself after a crash and goes on in the same message', async t => {
  const f = await fixture(t, [1, 1]), thread = await f.thread(), turn = await f.start(thread, 'Do two steps');
  // It dies before it saved anything, so the message is sent again as it was.
  f.children[0].close(1);
  assert.equal((await f.connection.call('thread/read', { threadId: thread.id })).thread.status.type, 'active');
  const notice = f.notifications.find(event => event.method === 'error').params;
  assert.deepEqual([notice.willRetry, notice.turnId], [true, turn.id]);
  assert.match(notice.error.message, /exit code 1[^]*Trying again by itself \(1 of 2\)/);
  await until(() => f.children[1]?.messages.length);
  assert.deepEqual(f.children[1].messages, f.children[0].messages);
  assert.ok(f.children[1].args.includes('--session-id'));
  // Now a step is done and saved. Claude Code only gets a hidden message to go on.
  const file = nativePrompt(f, thread, turn.id, 'Do two steps');
  f.children[1].send({ type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'tool_use', id: 'one', name: 'Bash', input: { command: 'one' } }] } });
  f.children[1].send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'one', content: 'ok' }] } });
  f.children[1].send({ type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'tool_use', id: 'two', name: 'Bash', input: { command: 'two' } }] } });
  f.children[1].close(null);
  await until(() => f.children[2]?.messages.length);
  const [hidden] = f.children[2].messages;
  assert.equal(hidden.isSynthetic, true);
  assert.notEqual(hidden.uuid, turn.id);
  assert.match(hidden.message.content[0].text, /Go on with it from where you stopped/);
  assert.equal(f.children[2].args[f.children[2].args.indexOf('--resume') + 1], file);
  // What the old process still says does not count.
  f.children[1].emit('close', 1);
  f.children[2].send({ ...hidden, isReplay: true });
  reply(f.children[2], 'Both steps are done');
  const saved = await last(f, thread);
  assert.deepEqual([saved.id, saved.status, saved.error], [turn.id, 'completed', undefined]);
  assert.deepEqual(saved.items.map(item => item.type + ':' + (item.status || '')), ['userMessage:', 'commandExecution:completed', 'commandExecution:failed', 'agentMessage:']);
  assert.equal(f.notifications.filter(event => event.method === 'turn/completed').length, 1);
  assert.equal(f.notifications.filter(event => event.method === 'turn/started').length, 1);
});

test('Claude Code tries again after passing API errors and empty answers, but not after errors that would stay', async t => {
  const f = await fixture(t, [1]), error = (text, status) => ({ type: 'result', subtype: 'success', is_error: true, result: text, ...(status && { api_error_status: status }) });
  for (const [prompt, answer, tries] of [
    ['a', error('API Error: API returned an empty or malformed response (HTTP 200)'), true], ['b', error('API Error: 529 Overloaded', 529), true], ['c', error('API Error: 429 slow down', 429), true],
    ['d', { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [] }, true], ['e', result(''), true],
    ['f', error('API Error: 400 prompt is too long', 400), false], ['g', error('API Error: 401 wrong key', 401), false], ['h', error('Not logged in'), false], ['/compact', result(''), false], ['i', result('Fine'), false]]) {
    const thread = await f.thread(); await f.start(thread, prompt);
    const child = f.children.at(-1), before = f.children.length;
    if (answer.is_error) child.send({ type: 'assistant', uuid: randomUUID(), message: { model: '<synthetic>', content: [{ type: 'text', text: answer.result || '' }] } });
    child.send(answer); child.close(answer.is_error ? 1 : 0);
    if (!tries) { await new Promise(resolve => setTimeout(resolve, 15)); assert.equal(f.children.length, before, prompt); continue; }
    await until(() => f.children.length > before && f.children.at(-1).messages.length);
    reply(f.children.at(-1), 'Now it worked');
    const turn = await last(f, thread);
    assert.deepEqual([turn.status, turn.items.filter(item => item.text?.startsWith('API Error')).length], ['completed', 0], prompt);
  }
});

const gone = `There's an issue with the selected model (${model}). It may not exist or you may not have access to it.`;
const fails = (child, text, status) => {
  child.send({ type: 'assistant', uuid: randomUUID(), message: { model: '<synthetic>', content: [{ type: 'text', text }] } });
  child.send({ type: 'result', subtype: 'success', is_error: true, result: text, api_error_status: status });
};

test('a model that just answered and is suddenly unknown is asked again, but a wrong model name fails at once', async t => {
  const f = await fixture(t, [1]), wrong = await f.thread(); await f.start(wrong);
  fails(f.children[0], gone, 404); f.children[0].close(1);
  const failed = await last(f, wrong);
  assert.deepEqual([failed.status, failed.items.length], ['failed', 1]);
  assert.match(failed.error.message, /HTTP 404[^]*issue with the selected model/);
  // It worked a moment ago in the same message.
  const thread = await f.thread(), { id } = await f.start(thread); says(f.children[1], 'Step one.');
  nativePrompt(f, thread, id, 'Hello', 'Step one.');
  fails(f.children[1], gone, 404); f.children[1].close(1);
  await until(() => f.children[2]?.messages.length);
  says(f.children[2], 'Step two.'); f.children[2].send(result('Step two.')); f.children[2].close(0);
  const turn = await last(f, thread);
  assert.deepEqual([turn.status, turn.items.slice(1).map(item => item.text)], ['completed', ['Step one.', 'Step two.']]);
  // And here in the message before.
  await f.start(thread, 'Next');
  fails(f.children[3], gone, 404); f.children[3].close(1);
  await until(() => f.children[4]?.messages.length);
});

test('the main agent goes on after a passing error while its helpers keep working', async t => {
  const f = await fixture(t, [1000, 5000]), thread = await f.thread(), turn = await f.start(thread), child = f.children[0];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kills = []; child.kill = () => { kills.push(true); child.close(143); };
  const notices = () => f.notifications.filter(event => event.method === 'error').map(event => event.params);
  child.send({ ...child.messages[0], isReplay: true });
  child.send(tasks('local_agent', 'local_agent')); says(child, 'Two helpers are on it.');
  fails(child, gone, 404);
  assert.deepEqual([notices().length, notices()[0].willRetry, notices()[0].turnId], [1, true, turn.id]);
  t.mock.timers.tick(999); assert.equal(child.messages.length, 1);
  t.mock.timers.tick(1); assert.equal(child.messages.length, 2);
  const [, hidden] = child.messages;
  assert.equal(hidden.isSynthetic, true);
  assert.match(hidden.message.content[0].text, /Helpers that you started still work/);
  // It fails once more, and before the next try a helper reports back, which wakes the main agent as well.
  child.send({ ...hidden, isReplay: true }); fails(child, 'API Error: 529 Overloaded', 529);
  assert.equal(notices().length, 2);
  child.send(tasks('local_agent')); child.send({ type: 'system', subtype: 'status', status: 'requesting' });
  t.mock.timers.tick(60000);
  assert.equal(child.messages.length, 2);
  says(child, 'The first is done.'); child.send(result('The first is done.', report));
  t.mock.timers.tick(3600000);
  assert.deepEqual([f.children.length, kills.length, child.stdin.writableEnded], [1, 0, false]);
  // The person can stop it while it waits for the next try.
  fails(child, gone, 404);
  await f.connection.call('turn/interrupt', { threadId: thread.id, turnId: turn.id });
  t.mock.timers.tick(5000);
  assert.deepEqual([child.messages.filter(message => message.type === 'user').length, kills.length], [2, 1]);
  const saved = await last(f, thread);
  assert.deepEqual([saved.status, saved.items.slice(1).map(item => item.text)], ['interrupted', ['Two helpers are on it.', 'The first is done.']]);
});

test('Claude Code gives up after its tries, says why, and can be stopped while it waits', async t => {
  const f = await fixture(t, [1, 60000]), stopped = await f.thread(), turn = await f.start(stopped);
  const warning = '[claude-code:unrecognized_model] {"model":"' + model + '","query_source":"sdk"}\n';
  f.children[0].close(1); await until(() => f.children[1]?.messages.length); f.children[1].close(1);
  await assert.rejects(f.connection.call('turn/steer', { threadId: stopped.id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'Hello?' }] }), /starting again/);
  await f.connection.call('turn/interrupt', { threadId: stopped.id, turnId: turn.id });
  assert.equal((await last(f, stopped)).status, 'interrupted');
  f.connection.retryDelays = [1];
  const thread = await f.thread(); await f.start(thread);
  f.children[2].close(1); await until(() => f.children[3]?.messages.length);
  f.children[3].stderr.write(warning); await new Promise(resolve => setImmediate(resolve)); f.children[3].close(137);
  const failed = await last(f, thread);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.message, 'Claude Code did not finish successfully.\nIt stopped before it was done (exit code 137).');
  assert.equal(f.children.length, 4);
});

test('reports of helpers and hidden messages never show up as if the person wrote them', async t => {
  const f = await fixture(t), thread = await f.thread(), id = randomUUID();
  const file = nativePrompt(f, thread, id, 'Start helpers', 'On it');
  const row = more => fs.appendFileSync(file, JSON.stringify({ sessionId: thread.id, cwd: thread.cwd, timestamp: new Date().toISOString(), uuid: randomUUID(), ...more }) + '\n');
  row({ type: 'user', ...report, message: { content: '<task-notification>done</task-notification>' } });
  row({ type: 'assistant', message: { content: [{ type: 'text', text: 'They are done' }] } });
  row({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } });
  row({ type: 'user', isMeta: true, message: { content: 'Go on' } });
  await f.connection.call('thread/list', {});
  const { data } = await f.connection.call('thread/turns/list', { threadId: thread.id });
  assert.deepEqual(data.map(turn => turn.items.map(item => item.text || item.content[0].text)), [['Start helpers', 'On it', 'They are done']]);
});

test('an older native discovery cannot erase history found by a newer send', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), first = await f.start(thread);
  reply(f.children[0], 'Completed');
  const folder = path.join(f.directory, 'native', 'projects', 'workspace');
  fs.mkdirSync(folder, { recursive: true });
  const original = fs.promises.readdir, oldScan = deferred(), releaseScan = deferred();
  let hold = true;
  fs.promises.readdir = async function(dir, ...options) {
    const entries = await original.call(this, dir, ...options);
    if (hold && dir === folder) { hold = false; oldScan.resolve(); await releaseScan.promise; }
    return entries;
  };
  try {
    const listing = c.call('thread/list');
    await oldScan.promise;
    const file = nativePrompt(f, thread, first.id, 'Hello', 'Completed');
    const originalLoad = c.loadIndex.bind(c), starting = deferred(), releaseStart = deferred();
    c.loadIndex = async record => { const index = await originalLoad(record); starting.resolve(); await releaseStart.promise; return index; };
    const send = f.start(thread, 'Continue');
    await starting.promise;
    releaseScan.resolve(); await listing;
    releaseStart.resolve(); await send;
    assert.equal(c.native.get(thread.id).file, file);
    assert.equal(f.children[1].args[f.children[1].args.indexOf('--resume') + 1], file);
    reply(f.children[1], 'Continued');
  } finally { fs.promises.readdir = original; releaseScan.resolve(); }
});

test('history snapshots include a turn started while an older page is loading', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), first = await f.start(thread);
  reply(f.children[0], 'First reply');
  nativePrompt(f, thread, first.id, 'Hello', 'First reply');
  c.disconnect(); await c.connect(f.options);
  const entered = deferred(), release = deferred(), original = c.readSavedTurn.bind(c);
  c.readSavedTurn = async (id, turnId) => { entered.resolve(); await release.promise; return original(id, turnId); };
  const pending = c.call('thread/turns/list', { threadId: thread.id, limit: 1 });
  await entered.promise;
  const second = await f.start(thread, 'Second prompt');
  const started = f.notifications.find(message => message.method === 'turn/started' && message.params.turn.id === second.id);
  release.resolve();
  const history = await pending;
  assert.equal(history.data[0].id, second.id);
  assert.equal(history.data[0].items[0].content[0].text, 'Second prompt');
  assert.ok(history.receivedSequence >= started.receivedSequence);
  reply(f.children[1], 'Second reply');
  assert.equal(history.data[0].status, 'inProgress');
  assert.equal(history.data[0].items.length, 1);
});

test('a disconnected history read cannot overwrite a replacement connection turn index', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), id = randomUUID(), at = Date.now();
  const sessionFile = path.join(f.directory, 'claude-sessions', thread.id + '.json');
  c.disconnect();
  fs.writeFileSync(sessionFile, JSON.stringify({ ...thread, turns: [{ id, status: 'interrupted', items: [{ id, type: 'userMessage', startedAtMs: at, content: [{ type: 'text', text: 'Old prompt' }] }] }] }));
  nativePrompt(f, thread, id, 'Old prompt', 'Recovered reply');
  await c.connect(f.options);
  await c.call('thread/turns/list', { threadId: thread.id, itemsView: 'notLoaded' });
  const entered = deferred(), release = deferred(), read = c.readSavedTurn.bind(c);
  c.readSavedTurn = async (...args) => { entered.resolve(); await release.promise; return read(...args); };
  const rejected = assert.rejects(c.call('thread/turns/list', { threadId: thread.id }), /connection changed/);
  await entered.promise;
  c.disconnect();
  const replacement = new ClaudeCodeConnection(c.spawnProcess, { directory: f.directory, retryDelays: [] });
  try {
    await replacement.connect(f.options);
    const next = (await replacement.call('turn/start', { threadId: thread.id, model, input: [{ type: 'text', text: 'New failed message' }] })).turn;
    f.children.at(-1).close(1);
    release.resolve(); await rejected;
    const metadata = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    assert.ok(metadata.turnIndex.some(turn => turn.id === next.id));
    replacement.disconnect(); await replacement.connect(f.options);
    const history = (await replacement.call('thread/turns/list', { threadId: thread.id })).data;
    assert.equal(history.find(turn => turn.id === next.id).status, 'failed');
    assert.equal(history.find(turn => turn.id === id).items[1].text, 'Recovered reply');
  } finally { release.resolve(); replacement.disconnect(); }
});

test('failed Claude replacements remove temporary snapshots on every retry', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread();
  const turn = await f.start(thread), file = c.turnFile(thread.id, turn.id);
  const rename = fs.renameSync;
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw new Error('Temporary rename failure');
    rename(from, to);
  });
  reply(f.children[0], 'Saved after retry');
  c.flushSaves();
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  assert.equal((await c.readSavedTurn(thread.id, turn.id)).status, 'inProgress');
  failure.mock.restore();
  c.flushSaves();
  assert.equal((await c.readSavedTurn(thread.id, turn.id)).status, 'completed');
});

test('a failed completed-turn write retries while idle and survives reopening', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), turn = await f.start(thread);
  const original = c.saveTurn.bind(c), retried = deferred();
  let failed = false;
  c.saveTurn = (id, value) => {
    if (value.id === turn.id && value.status === 'completed') {
      if (!failed) { failed = true; throw new Error('Transient write failure'); }
      original(id, value); retried.resolve(); return;
    }
    return original(id, value);
  };
  reply(f.children[0], 'Saved on retry');
  assert.equal(c.pendingSaves.size, 1);
  const retryError = f.notifications.find(message => message.method === 'error');
  assert.equal(retryError.params.willRetry, true);
  let timeout;
  try { await Promise.race([retried.promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('History was not retried while idle')), 3000); })]); }
  finally { clearTimeout(timeout); }
  assert.equal(c.pendingSaves.size, 0);
  c.disconnect(); await c.connect(f.options);
  const saved = (await c.call('thread/turns/list', { threadId: thread.id })).data[0];
  assert.equal(saved.status, 'completed');
  assert.equal(saved.items[1].text, 'Saved on retry');
});

test('dirty completed turns survive replacing a disconnected provider in the same process', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), turn = await f.start(thread);
  const save = c.saveTurn.bind(c);
  c.saveTurn = (id, value) => { if (value.id === turn.id && value.status === 'completed') throw new Error('Temporary disk error'); return save(id, value); };
  reply(f.children[0], 'Retained across reconnect');
  c.disconnect();
  const replacement = new ClaudeCodeConnection(undefined, { directory: f.directory });
  try {
    await replacement.connect(f.options);
    const saved = (await replacement.call('thread/turns/list', { threadId: thread.id })).data[0];
    assert.equal(saved.status, 'completed');
    assert.equal(saved.items[1].text, 'Retained across reconnect');
    assert.equal(replacement.pendingSaves.size, 0);
  } finally { replacement.disconnect(); }
});

test('a valid turn index reads only the requested page and detects history written by an older adapter', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), record = c.sessions.get(thread.id), at = Date.now();
  const turns = Array.from({ length: 80 }, (_, n) => { const id = randomUUID(); return { id, status: 'completed', items: [{ id, type: 'userMessage', startedAtMs: at + n, content: [{ type: 'text', text: String(n) }] }] }; });
  for (const turn of turns) { record.indexStamp = c.saveIndexedTurn(record, turn); record.index.set(turn.id, c.header(turn)); }
  c.saveMetadata(record);
  c.disconnect(); await c.connect(f.options);
  const read = c.readSavedTurn.bind(c), reads = [];
  c.readSavedTurn = async (id, turnId) => { reads.push(turnId); return read(id, turnId); };
  const brief = await c.call('thread/turns/list', { threadId: thread.id, limit: 1, itemsView: 'notLoaded' });
  assert.equal(brief.data[0].id, turns.at(-1).id);
  assert.equal(reads.length, 0);
  const latest = await c.call('thread/turns/list', { threadId: thread.id, limit: 1 });
  assert.equal(latest.data[0].id, turns.at(-1).id);
  assert.deepEqual(reads, [turns.at(-1).id]);
  const older = await c.call('thread/turns/list', { threadId: thread.id, cursor: latest.nextCursor, limit: 79 });
  assert.deepEqual(older.data.map(turn => turn.id), turns.slice(0, -1).reverse().map(turn => turn.id));
  assert.equal(c.sessions.get(thread.id).turns.size, 0);
  // The previous version writes turns without updating the index.
  const id = randomUUID(), extra = { id, status: 'completed', items: [{ id, type: 'userMessage', startedAtMs: at + 100, content: [{ type: 'text', text: 'Older adapter' }] }] };
  c.disconnect(); c.saveTurn(thread.id, extra);
  await c.connect(f.options);
  const updated = await c.call('thread/turns/list', { threadId: thread.id, limit: 1, itemsView: 'notLoaded' });
  assert.equal(updated.data[0].id, extra.id);
  const disk = JSON.parse(fs.readFileSync(path.join(f.directory, 'claude-sessions', thread.id + '.json'), 'utf8'));
  assert.deepEqual(disk.turns, []);
  assert.equal(disk.turnIndex.length, turns.length + 1);
  c.disconnect(); await c.connect(f.options);
  reads.length = 0;
  assert.equal((await c.call('thread/turns/list', { threadId: thread.id, limit: 1 })).data[0].id, extra.id);
  assert.deepEqual(reads, [extra.id]);
});

test('renaming a Claude chat cannot mark an outdated index current after an external write', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread();
  const add = () => {
    const id = randomUUID();
    c.saveTurn(thread.id, { id, status: 'completed', items: [{ id, type: 'userMessage', startedAtMs: Date.now(), content: [] }] });
    return id;
  };
  const history = async () => (await c.call('thread/turns/list', { threadId: thread.id })).data.map(turn => turn.id);
  const first = add();
  assert.deepEqual(await history(), [first]);
  const second = add();
  await c.call('thread/name/set', { threadId: thread.id, name: 'Renamed' });
  c.disconnect(); await c.connect(f.options);
  assert.deepEqual(new Set(await history()), new Set([first, second]));
});

for (const archived of [false, true]) test('a Claude index rebuild respects a concurrent ' + (archived ? 'archive' : 'rename'), async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread(), id = randomUUID();
  c.saveTurn(thread.id, { id, status: 'completed', items: [{ id, type: 'userMessage', startedAtMs: Date.now(), content: [] }] });
  const file = path.join(c.store, thread.id + '.json'), read = c.readSavedTurn.bind(c);
  t.mock.method(c, 'readSavedTurn', async (...args) => {
    const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...metadata, name: 'Peer name', archived, updatedAt: 123 }));
    return read(...args);
  });
  const page = c.call('thread/turns/list', { threadId: thread.id, itemsView: 'notLoaded' });
  if (archived) await assert.rejects(page, /not found/);
  else assert.equal((await page).data[0].id, id);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.name, 'Peer name');
  assert.equal(saved.archived, archived);
  assert.equal(saved.updatedAt, 123);
  assert.deepEqual((await c.call('thread/list')).data.map(row => row.name), archived ? [] : ['Peer name']);
});

test('a dirty turn does not prevent subsequent turns from being persisted', async t => {
  const f = await fixture(t), c = f.connection;
  const thread = await f.thread(), first = await f.start(thread), save = c.saveTurn.bind(c);
  c.saveTurn = (id, turn) => { if (turn.id === first.id && turn.status === 'completed') throw new Error('First turn cannot be saved yet'); return save(id, turn); };
  reply(f.children[0], 'First reply');
  nativePrompt(f, thread, first.id, 'Hello', 'First reply');
  const second = await f.start(thread, 'Next');
  reply(f.children[1], 'Second reply');
  const folder = path.join(f.directory, 'claude-sessions', thread.id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder, second.id + '.json'), 'utf8')).status, 'completed');
  assert.equal(c.pendingSaves.get(thread.id).turns.size, 1);
  const record = c.sessions.get(thread.id);
  assert.deepEqual([...record.turns.keys()], [first.id]);
  const page = await c.call('thread/turns/list', { threadId: thread.id });
  assert.equal(page.data.find(turn => turn.id === first.id).items[1].text, 'First reply');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.directory, 'claude-sessions', thread.id + '.json'), 'utf8')).indexStamp, null);
  c.saveTurn = save; c.flushSaves();
  assert.equal(record.turns.size, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder, first.id + '.json'), 'utf8')).status, 'completed');
  assert.equal(c.pendingSaves.size, 0);
});

test('a peer cannot undo a Claude archive or rename with a cached turn index', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread(), archived = await f.thread();
  const peer = new ClaudeCodeConnection(c.spawnProcess, { directory: f.directory });
  await peer.connect(f.options);
  try {
    await c.call('thread/name/set', { threadId: thread.id, name: 'Peer name' });
    await c.call('thread/archive', { threadId: archived.id });
    await assert.rejects(peer.call('thread/name/set', { threadId: archived.id, name: 'Stale' }), /not found/);
    await assert.rejects(peer.call('turn/start', { threadId: archived.id, input: [{ type: 'text', text: 'Stale' }] }), /not found/);
    await peer.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Fresh' }] });
    assert.equal(f.children.length, 1);
    reply(f.children[0], 'Complete');
    await c.connect(f.options);
    assert.deepEqual((await c.call('thread/list')).data.map(row => row.name), ['Peer name']);
  } finally { peer.disconnect(); }
});

test('a Claude peer tracks only the live turn and reuses the updated index across pages', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread(), threadId = thread.id;
  const record = c.sessions.get(threadId), id = randomUUID();
  const orphan = { id, status: 'inProgress', items: [{ id, type: 'userMessage', startedAtMs: Date.now() - 1000, content: [] }] };
  record.indexStamp = c.saveIndexedTurn(record, orphan);
  record.index.set(id, c.header(orphan));
  c.saveMetadata(record);
  const peer = new ClaudeCodeConnection(c.spawnProcess, { directory: f.directory });
  await peer.connect(f.options);
  try {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const headers = { threadId, itemsView: 'notLoaded', limit: 1 };
    assert.equal((await peer.call('thread/turns/list', headers)).data[0].status, 'interrupted');
    const read = t.mock.method(peer, 'readSavedTurn');
    const turn = await f.start(thread);
    await peer.call('thread/resume', { threadId });
    const latest = await peer.call('thread/turns/list', headers);
    assert.equal(latest.data[0].status, 'inProgress');
    assert.equal(latest.data[0].fromPeer, true);
    assert.equal((await peer.call('thread/turns/list', { ...headers, cursor: latest.nextCursor })).data[0].status, 'interrupted');
    assert.equal(read.mock.callCount(), 0);
    assert.deepEqual((await peer.call('thread/turns/list', { threadId })).data.map(row => row.status), ['inProgress', 'interrupted']);
    const events = [];
    peer.on('notification', event => events.push(event));
    t.mock.timers.tick(1000);
    assert.equal(events.length, 0);
    f.children[0].close(1);
    t.mock.timers.tick(2000);
    assert.deepEqual(events.map(event => event.method), ['turn/completed', 'thread/status/changed']);
    assert.equal(events[0].params.turn.id, turn.id);
    assert.equal(events[0].params.turn.status, 'failed');
    assert.equal(events[1].params.status.type, 'idle');
    assert.equal(peer.peerChecks.size, 0);
  } finally { peer.disconnect(); }
});

test('opening a Claude conversation before its first turn is saved still delivers the peer reply', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread(), threadId = thread.id;
  const peer = new ClaudeCodeConnection(c.spawnProcess, { directory: f.directory });
  await peer.connect(f.options);
  t.after(() => peer.disconnect());
  t.mock.timers.enable({ apis: ['setInterval'] });
  const events = [];
  peer.on('notification', event => events.push(event));
  for (const failed of [true, false]) {
    const gate = deferred();
    t.mock.method(c, 'discover', async () => {
      await gate.promise;
      if (failed) throw new Error('Startup failed');
    }, { times: 1 });
    const starting = f.start(thread);
    assert.equal((await peer.call('thread/read', { threadId })).thread.status.type, 'active');
    assert.deepEqual((await peer.call('thread/turns/list', { threadId })).data, []);
    gate.resolve();
    if (failed) {
      await assert.rejects(starting, /Startup failed/);
      t.mock.timers.tick(3000);
      assert.deepEqual(events.splice(0).map(event => event.method), ['thread/status/changed']);
    } else {
      const turn = await starting;
      reply(f.children[0], 'Peer reply');
      t.mock.method(peer, 'readMetadata', () => { throw new Error('Temporary read failure'); }, { times: 1 });
      t.mock.timers.tick(1000);
      assert.equal(events.length, 0);
      t.mock.timers.tick(1000);
      assert.deepEqual(events.map(event => event.method), ['turn/completed', 'thread/status/changed']);
      assert.equal(events[0].params.turn.id, turn.id);
      assert.equal(events[0].params.fromPeer, true);
    }
  }
});

async function observedClaudeTurn(t) {
  const f = await fixture(t), c = f.connection, thread = await f.thread(), threadId = thread.id;
  const peer = new ClaudeCodeConnection(c.spawnProcess, { directory: f.directory });
  await peer.connect(f.options);
  t.after(() => peer.disconnect());
  t.mock.timers.enable({ apis: ['setInterval'] });
  const first = await f.start(thread);
  nativePrompt(f, thread, first.id, 'Hello', 'First reply');
  const page = await peer.call('thread/turns/list', { threadId, itemsView: 'notLoaded' });
  assert.equal(page.data[0].status, 'inProgress');
  const events = [];
  peer.on('notification', event => events.push(event));
  return { f, c, peer, thread, threadId, first, events };
}

test('a Claude queued send checks the verified completion under the writer lock', async t => {
  const { f, c, peer, thread, threadId, first } = await observedClaudeTurn(t);
  reply(f.children[0], 'First reply');
  const [verified] = (await peer.call('thread/turns/list', { threadId, itemsView: 'notLoaded' })).data;
  assert.equal(verified.status, 'completed');
  assert.equal(verified.fromPeer, true);
  const send = expectedCompletedTurnId => peer.call('turn/start', { threadId, expectedCompletedTurnId, input: [{ type: 'text', text: 'Follow up' }] });
  const next = await f.start(thread, 'Another task');
  await c.call('turn/interrupt', { threadId, turnId: next.id });
  f.children[1].close(null);
  await assert.rejects(send(first.id), /history changed/);
  await assert.rejects(send(next.id), /history changed/);
  assert.equal(f.children.length, 2);
  const last = await f.start(thread, 'Resume');
  reply(f.children[2], 'Done');
  assert.equal((await send(last.id)).turn.status, 'inProgress');
  assert.equal(f.children.length, 4);
});

test('a Claude observer catches a newer manual stop between polls', async t => {
  const { f, c, peer, thread, threadId, events } = await observedClaudeTurn(t);
  reply(f.children[0], 'First reply');
  const next = await f.start(thread, 'Next');
  await c.call('turn/interrupt', { threadId, turnId: next.id });
  f.children[1].close(null);
  t.mock.timers.tick(1000);
  assert.deepEqual(events.map(({ method, params }) => [method, params.turn?.id, params.turn?.status || params.status.type]), [
    ['turn/started', next.id, 'inProgress'],
    ['turn/completed', next.id, 'interrupted'],
    ['thread/status/changed', undefined, 'idle']
  ]);
  assert.equal(peer.peerChecks.size, 0);
});

test('a Claude observer keeps watching when the next task starts during a metadata read', async t => {
  const { f, c, peer, thread, threadId, events } = await observedClaudeTurn(t);
  reply(f.children[0], 'First reply');
  const read = peer.readMetadata.bind(peer);
  let starting;
  t.mock.method(peer, 'readMetadata', id => {
    const snapshot = read(id);
    starting = f.start(thread, 'Next');
    return snapshot;
  }, { times: 1 });
  t.mock.timers.tick(1000);
  const next = await starting;
  assert.equal(events.length, 0);
  await c.call('turn/interrupt', { threadId, turnId: next.id });
  f.children[1].close(null);
  t.mock.timers.tick(1000);
  assert.equal(events[1].params.turn.id, next.id);
  assert.equal(events[1].params.turn.status, 'interrupted');
  assert.equal(events[1].params.fromPeer, true);
});

test('a Claude observer discards a failed final read when another task finished during it', async t => {
  const { f, c, peer, thread, threadId, events } = await observedClaudeTurn(t);
  const save = t.mock.method(c, 'saveMetadata', () => { throw new Error('Temporary write failure'); });
  reply(f.children[0], 'First reply');
  const gate = deferred();
  t.mock.method(peer, 'readMetadata', () => { throw new Error('Temporary read failure'); }, { times: 2 });
  t.mock.method(peer, 'readSavedTurn', async () => { await gate.promise; throw new Error('Read failed'); });
  t.mock.timers.tick(2000);
  const poll = peer.pollPeer(threadId, peer.peerChecks.get(threadId));
  save.mock.restore();
  c.flushSaves();
  const next = await f.start(thread, 'Next');
  reply(f.children[1], 'Second reply');
  gate.resolve();
  await poll;
  assert.equal(events.length, 0);
  t.mock.timers.tick(1000);
  assert.equal(events[1].params.turn.id, next.id);
  assert.equal(events[1].params.turn.status, 'completed');
});

test('a local Claude start retires the peer observer and reads fresh metadata once', async t => {
  const { f, peer, threadId, events } = await observedClaudeTurn(t);
  reply(f.children[0], 'First reply');
  const read = t.mock.method(peer, 'readMetadata');
  const { turn } = await peer.call('turn/start', { threadId, input: [{ type: 'text', text: 'Second' }] });
  assert.equal(read.mock.callCount(), 1);
  reply(f.children[1], 'Second reply');
  t.mock.timers.tick(1000);
  assert.deepEqual(events.filter(event => event.method === 'turn/completed').map(event => event.params.turn.id), [turn.id]);
  assert.equal(peer.peerChecks.size, 0);
});

test('a Claude observer retries transient reads without interrupting a completed turn', async t => {
  const { f, peer, events } = await observedClaudeTurn(t);
  reply(f.children[0], 'First reply');
  t.mock.method(peer, 'readMetadata', () => { throw new Error('Temporary read failure'); }, { times: 1 });
  t.mock.timers.tick(1000);
  assert.equal(events.length, 0);
  t.mock.timers.tick(1000);
  assert.equal(events[0].params.turn.status, 'completed');
  assert.equal(peer.peerChecks.size, 0);
});

test('a Claude observer verifies the saved turn when the metadata write failed', { timeout: 5000 }, async t => {
  const { f, c, peer, first, events } = await observedClaudeTurn(t);
  const save = t.mock.method(c, 'saveMetadata', () => { throw new Error('Temporary write failure'); });
  reply(f.children[0], 'First reply');
  const read = t.mock.method(peer, 'readSavedTurn');
  const notified = new Promise(resolve => peer.once('notification', resolve));
  t.mock.timers.tick(1000);
  const event = await notified;
  assert.equal(event.params.turn.id, first.id);
  assert.equal(event.params.turn.status, 'completed');
  assert.equal(read.mock.callCount(), 1);
  save.mock.restore();
  c.flushSaves();
  t.mock.timers.tick(1000);
  assert.equal(events.length, 2);
});

test('a Claude observer waits for a pending turn write and never assumes a failed lock check means idle', async t => {
  const { f, c, peer, threadId, events } = await observedClaudeTurn(t);
  const lock = t.mock.method(peer, 'sessionLock', () => { throw new Error('Lock unavailable'); });
  t.mock.timers.tick(4000);
  assert.equal(events.length, 0);
  lock.mock.restore();
  const save = t.mock.method(c, 'saveTurn', () => { throw new Error('Temporary write failure'); });
  reply(f.children[0], 'First reply');
  await peer.pollPeer(threadId, peer.peerChecks.get(threadId));
  assert.equal(events.length, 0);
  save.mock.restore();
  c.flushSaves();
  t.mock.timers.tick(1000);
  assert.equal(events[0].params.turn.status, 'completed');
});

test('Claude keeps the session locked until the disconnected CLI closes', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread();
  const peer = new ClaudeCodeConnection(c.spawnProcess, { directory: f.directory });
  await peer.connect(f.options);
  try {
    await f.start(thread);
    const child = f.children[0];
    child.kill = () => true;
    const closed = c.disconnect();
    const start = () => peer.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Next' }] });
    assert.equal((await peer.call('thread/list')).data[0].status.type, 'active');
    await assert.rejects(start(), /already running/);
    child.close(null);
    await closed;
    assert.equal((await peer.call('thread/list')).data[0].status.type, 'idle');
    await start();
  } finally { peer.disconnect(); }
});

test('Claude idle retries preserve a newer peer turn and workspace', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread();
  const peer = new ClaudeCodeConnection(c.spawnProcess, { directory: f.directory });
  await peer.connect(f.options);
  try {
    const first = await f.start(thread), save = c.saveTurn;
    nativePrompt(f, thread, first.id, 'Hello', 'First reply');
    c.saveTurn = () => { throw new Error('Temporary storage failure'); };
    reply(f.children[0], 'First reply');
    const cwd = path.join(f.directory, 'moved');
    fs.mkdirSync(cwd);
    const { turn } = await peer.call('turn/start', { threadId: thread.id, cwd, input: [{ type: 'text', text: 'Next' }] });
    reply(f.children[1], 'Second reply');
    c.saveTurn = save;
    c.flushSaves();
    const saved = c.readMetadata(thread.id);
    assert.equal(saved.cwd, fs.realpathSync(cwd));
    assert.deepEqual(saved.turnIndex.map(entry => [entry.id, entry.status]), [[first.id, 'completed'], [turn.id, 'completed']]);
    assert.equal(c.pendingSaves.size, 0);
  } finally { peer.disconnect(); }
});

test('Claude restart requires every acknowledged steering prompt in order', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread();
  const turn = await f.start(thread), child = f.children[0];
  const params = { threadId: thread.id, expectedTurnId: turn.id };
  nativePrompt(f, thread, turn.id, 'Hello');
  const prompts = [];
  for (const text of ['Change scope', 'Wait for approval']) {
    const steering = c.call('turn/steer', { ...params, input: [{ type: 'text', text }] });
    const sent = child.messages.at(-1);
    child.send({ ...sent, isReplay: true });
    await steering;
    prompts.push([sent.uuid, text]);
  }
  await c.connect(f.options);
  const resume = () => c.call('turn/start', { ...params, input: [{ type: 'text', text: 'Continue' }] });
  for (const prompt of prompts) {
    await assert.rejects(resume(), /did not confirm/);
    nativePrompt(f, thread, ...prompt);
  }
  await resume();
  assert.equal(f.children.length, 2);
});

test('Claude restart needs the interrupted prompt in the current native history', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread();
  const turn = await f.start(thread);
  await c.connect(f.options);
  const resume = () => c.call('turn/start', { threadId: thread.id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'Continue' }] });
  await assert.rejects(resume(), /did not confirm the interrupted prompt/);
  nativePrompt(f, thread, randomUUID(), 'Older task');
  await assert.rejects(resume(), /did not confirm the interrupted prompt/);
  assert.equal(f.children.length, 1);
  nativePrompt(f, thread, turn.id, 'Hello');
  await resume();
  assert.equal(f.children.length, 2);
  assert.ok(f.children[1].args.includes('--resume'));
});

test('Claude discovery bounds parallel metadata reads even on a filtered search', async t => {
  const f = await fixture(t), c = f.connection;
  for (let i = 0; i < 40; i++) nativePrompt(f, { id: randomUUID(), cwd: f.directory }, randomUUID(), 'Hello');
  await c.discover();
  let active = 0, peak = 0;
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async file => {
    peak = Math.max(peak, ++active);
    try { return await stat(file); } finally { active--; }
  });
  await c.call('thread/list', { searchTerm: 'missing', limit: 1 });
  assert.ok(peak > 1 && peak <= 32);
});

test('Claude Code resolves linked user and workspace skills and sends skill requests to the CLI', async t => {
  const f = await fixture(t), c = f.connection, thread = await f.thread();
  const personal = path.join(f.directory, 'native', 'skills');
  const shared = path.join(f.directory, 'shared');
  fs.mkdirSync(personal, { recursive: true });
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'SKILL.md'), '---\nname: cr\ndescription: Review code\n---\nPrivate instructions');
  fs.symlinkSync(shared, path.join(personal, 'cr'), 'junction');
  const query = { cwds: [thread.cwd] };
  const [{ skills }] = (await c.call('skills/list', query)).data;
  assert.deepEqual(skills, [{ name: 'cr', description: 'Review code', enabled: true, path: path.join(personal, 'cr', 'SKILL.md') }]);
  const project = path.join(thread.cwd, '.claude', 'skills', 'cr');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'SKILL.md'), 'Review this project');
  const [scope] = (await c.call('skills/list', query)).data;
  assert.equal(scope.skills.length, 1);
  assert.equal(scope.skills[0].path, path.join(project, 'SKILL.md'));
  const input = [{ type: 'text', text: '$cr review changes' }, { type: 'skill', name: 'cr', path: scope.skills[0].path }];
  const { turn } = await c.call('turn/start', { threadId: thread.id, input });
  assert.deepEqual(turn.items[0].content, [input[0]]);
  assert.equal((await c.call('thread/read', { threadId: thread.id })).thread.preview, input[0].text);
  const content = f.children[0].messages[0].message.content;
  assert.deepEqual(content[0], input[0]);
  assert.match(content[1].text, /Skill tool.*\/cr/);
  const steering = c.call('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, input });
  const sent = f.children[0].messages.at(-1);
  assert.deepEqual(sent.message.content, content);
  f.children[0].send({ ...sent, isReplay: true });
  await steering;
  reply(f.children[0], 'Done');
  c.disconnect(); await c.connect(f.options);
  const { data } = await c.call('thread/turns/list', { threadId: thread.id });
  assert.deepEqual(data[0].items.filter(item => item.type === 'userMessage').map(item => item.content), [[input[0]], [input[0]]]);
});
