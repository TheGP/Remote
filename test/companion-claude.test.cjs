const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { createInterface } = require('node:readline');
const { ClaudeCodeConnection } = require('../claude-code.cjs');
const { SharedAgent } = require('../android/companion/shared-agent.cjs');
const { createCompanion, readConfig, connectionFactory } = require('../android/companion/server.cjs');

const until = async (check, message) => {
  for (let attempt = 0; attempt < 200; attempt++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail(message);
};

async function fixture(t, extra = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-claude-')));
  const file = path.join(dir, 'config.json'), settings = path.join(dir, 'claude-code.json');
  const configure = model => fs.writeFileSync(settings, JSON.stringify({ ANTHROPIC_BASE_URL: 'https://example.invalid/api', ANTHROPIC_AUTH_TOKEN: 'test-private-token', ANTHROPIC_MODEL: model }), { mode: 0o600 });
  configure('first-model');
  fs.writeFileSync(file, JSON.stringify({ desktopHost: 'me@mac', workspace: dir, database: path.join(dir, 'sync.sqlite'), codex: false, claude: true, claudePath: process.execPath, ...extra }));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'native');
  const children = [];
  const spawn = (command, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), args, options, messages: [] });
    child.stdin.on('data', chunk => child.messages.push(...chunk.toString().trim().split('\n').map(JSON.parse)));
    child.send = message => child.stdout.write(JSON.stringify(message) + '\n');
    child.close = code => { if (!child.closed) { child.closed = true; child.stdout.end(); child.emit('close', code); } };
    child.kill = () => child.close(null);
    children.push(child);
    return child;
  };
  const config = readConfig(file, path.join(dir, 'm.sock'));
  const adapter = new ClaudeCodeConnection(spawn, { directory: dir });
  const claude = new SharedAgent(config, 'claude', adapter);
  const companion = createCompanion(config, connectionFactory(config, { claude }), message => assert.fail(message));
  await companion.start();
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await companion.close();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const phone = async () => {
    const socket = net.createConnection(config.socket), pending = new Map(), notifications = [];
    sockets.push(socket);
    await once(socket, 'connect');
    let sequence = 0;
    createInterface({ input: socket }).on('line', line => {
      const { id, result, error, notification } = JSON.parse(line);
      if (notification) { notifications.push(notification); return; }
      const { resolve, reject } = pending.get(id);
      if (error) reject(new Error(error)); else resolve(result);
    });
    const request = (method, params = {}) => new Promise((resolve, reject) => { pending.set(++sequence, { resolve, reject }); socket.write(JSON.stringify({ id: sequence, method, params }) + '\n'); });
    const hello = await request('initialize', { protocol: 1 });
    const leave = async () => { const { size } = claude.phones; socket.destroy(); await until(() => claude.phones.size < size, 'The phone did not detach'); };
    return { request, hello, notifications, leave, rpc: (method, params = {}, provider) => request('rpc', { method, params, provider }) };
  };
  return { dir, children, claude, companion, configure, phone, file };
}
const send = (phone, thread, text = 'Hello') => phone.rpc('turn/start', { threadId: thread.id, input: [{ type: 'text', text }], sandboxPolicy: { type: 'workspaceWrite' } });
function finish(child, text) {
  child.send({ type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'text', text }] } });
  child.send({ type: 'result', subtype: 'success', is_error: false, result: text });
  child.close(0);
}

test('a Mac without Codex offers only Claude Code to phones', async t => {
  const f = await fixture(t), phone = await f.phone();
  assert.deepEqual(phone.hello.agents.map(agent => agent.id), ['claude']);
  const [claude] = phone.hello.agents;
  assert.deepEqual([claude.id, claude.enabled, claude.connected, claude.error], ['claude', true, true, null]);
  assert.ok(claude.methods.includes('turn/start') && !claude.methods.includes('thread/archive'));
  assert.deepEqual((await phone.rpc('model/list')).data.map(model => model.model), ['agent:claude:model:first-model']);
  assert.deepEqual((await phone.rpc('project/list')).data, []);
  fs.mkdirSync(path.join(f.dir, 'site'));
  assert.ok((await phone.rpc('fs/readDirectory', { path: f.dir }, 'claude')).entries.some(entry => entry.fileName === 'site' && entry.isDirectory));
  const { thread } = await phone.rpc('thread/start', { provider: 'claude', cwd: path.join(f.dir, 'site') });
  assert.match(thread.id, /^agent:claude:thread:/);
  await send(phone, thread);
  assert.match(f.children[0].options.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  finish(f.children[0], 'Hi there');
  await until(() => phone.notifications.some(message => message.method === 'turn/completed'), 'The reply did not finish');
  const list = await phone.rpc('thread/list', { sortKey: 'updated_at' });
  assert.deepEqual(list.data.map(row => [row.id, row.preview]), [[thread.id, 'Hello']]);
  assert.ok(!JSON.stringify([phone.hello, phone.notifications, list]).includes('test-private-token'));
});

test('a reply and its question survive the phone leaving and returning', async t => {
  const f = await fixture(t), first = await f.phone();
  const { thread } = await first.rpc('thread/start', { provider: 'claude', cwd: f.dir });
  await send(first, thread);
  const [child] = f.children;
  await first.leave();
  child.send({ type: 'control_request', request_id: 'ask', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool', input: { command: 'ls' } } });
  await until(() => f.claude.questions.size === 1, 'The question was lost');
  assert.equal(child.closed, undefined);

  f.configure('second-model');
  const second = await f.phone();
  assert.equal(child.closed, undefined, 'Returning must not stop the running reply');
  assert.equal((await second.rpc('model/list')).data[0].nativeModel, 'first-model');
  assert.equal((await second.rpc('thread/read', { threadId: thread.id })).thread.status.type, 'active');
  await until(() => second.notifications.some(message => message.id), 'The question was not repeated');
  const question = second.notifications.find(message => message.id);
  assert.deepEqual([question.method, question.params.threadId, question.params.command], ['item/commandExecution/requestApproval', thread.id, 'Bash\nls']);
  await second.request('respond', { id: question.id, result: { decision: 'accept' } });
  assert.deepEqual(child.messages.at(-1).response, { subtype: 'success', request_id: 'ask', response: { behavior: 'allow', updatedInput: { command: 'ls' } } });
  assert.equal(f.claude.questions.size, 0);
  finish(child, 'Done');
  await until(() => second.notifications.some(message => message.method === 'turn/completed'), 'The reply did not finish');
  const { data: [turn] } = await second.rpc('thread/turns/list', { threadId: thread.id });
  assert.deepEqual([turn.status, turn.items.at(-1).text], ['completed', 'Done']);

  await second.leave();
  assert.equal((await (await f.phone()).rpc('model/list')).data[0].nativeModel, 'second-model', 'An idle return must load changed settings');
});

test('two phones share one Claude Code conversation', async t => {
  const f = await fixture(t), [first, second] = await Promise.all([f.phone(), f.phone()]);
  const { thread } = await first.rpc('thread/start', { provider: 'claude', cwd: f.dir });
  await send(first, thread);
  finish(f.children[0], 'Shared');
  await until(() => [first, second].every(phone => phone.notifications.some(message => message.method === 'turn/completed')), 'Both phones must see the reply');
  await first.leave();
  assert.equal((await second.rpc('thread/list')).data.length, 1);
});

test('an iPhone that lost its connection can find out how the answer went', async t => {
  const f = await fixture(t), phone = await f.phone();
  const { thread } = await phone.rpc('thread/start', { cwd: f.dir }, 'claude');
  const { turn } = await send(phone, thread);
  await phone.leave();
  const watch = await f.phone(), latest = itemsView => watch.rpc('thread/turns/list', { threadId: thread.id, limit: 1, sortDirection: 'desc', itemsView }, 'claude');
  await watch.rpc('thread/read', { threadId: thread.id, includeTurns: false }, 'claude');
  const running = await latest('notLoaded');
  assert.deepEqual(running.data.map(({ id, status, items }) => [id, status, items]), [[turn.id, 'inProgress', []]]);
  finish(f.children[0], 'All done.');
  await until(() => watch.notifications.some(message => message.method === 'turn/completed'), 'The end of the answer did not arrive');
  const { params } = watch.notifications.find(message => message.method === 'turn/completed');
  assert.deepEqual([params.threadId, params.turn.id, params.turn.status, params.turn.items.findLast(item => item.type === 'agentMessage').text], [thread.id, turn.id, 'completed', 'All done.']);
  const [done] = (await latest('full')).data;
  assert.deepEqual([done.id, done.status, done.items.at(-1).text], [turn.id, 'completed', 'All done.']);
});

test('answers the sign of life that the iPhone asks for', async t => {
  const f = await fixture(t), socket = net.createConnection(path.join(f.dir, 'm.sock'));
  t.after(() => socket.destroy());
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const ask = async line => { socket.write(line + '\n'); return JSON.parse((await lines.next()).value); };
  await ask('{"id":1,"method":"initialize","params":{"protocol":1}}');
  assert.deepEqual(await ask('{"id":9007199254740991,"method":"ping"}'), { id: Number.MAX_SAFE_INTEGER, error: 'Unsupported mobile operation.' });
  assert.equal((await ask('{"id":2,"method":"metadata"}')).error, undefined);
});

test('stopping the companion ends its Claude Code process', async t => {
  const f = await fixture(t), phone = await f.phone();
  const { thread } = await phone.rpc('thread/start', { provider: 'claude', cwd: f.dir });
  await send(phone, thread);
  f.claude.close();
  assert.equal(f.children[0].closed, true);
});

test('the companion configuration must name at least one valid agent', async t => {
  const f = await fixture(t), saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  for (const [patch, message] of [[{ claude: false }, /Turn on Codex, Claude Code or ZCode/], [{ claude: 'yes' }, /Invalid companion/], [{ claudePath: 'claude' }, /Invalid companion/]]) {
    fs.writeFileSync(f.file, JSON.stringify({ ...saved, ...patch }));
    assert.throws(() => readConfig(f.file, '/tmp/x.sock'), message);
  }
});

test('ZCode and Claude share the phone connection, and ZCode keeps working after the phone leaves', async t => {
  const { providers } = require('../providers.cjs');
  const { ZCodeConnection } = require('../zcode.cjs');
  const { spawn } = require('node:child_process');
  const children = [];
  t.mock.method(providers.zcode, 'create', options => {
    assert.equal(options.mode, 'local');
    return new ZCodeConnection((_command, _args, launch) => {
      const child = spawn(process.execPath, [path.join(__dirname, 'fixtures/zcode-server.cjs')],
        { cwd: launch.cwd, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
      children.push(child);
      return child;
    });
  });
  const f = await fixture(t, { zcode: true, zcodePath: process.execPath });
  const first = await f.phone();
  assert.deepEqual(first.hello.agents.map(agent => agent.id), ['claude', 'zcode']);
  const zcode = first.hello.agents[1];
  assert.equal(zcode.connected, true, zcode.error);
  assert.ok(zcode.methods.includes('thread/edit') && zcode.methods.includes('queue/sendNow'));
  const models = (await first.rpc('model/list')).data;
  const model = models.find(entry => entry.provider === 'zcode').model;
  assert.match(model, /^agent:zcode:model:/);
  const { thread } = await first.rpc('thread/start', { cwd: f.dir, model }, 'zcode');
  assert.match(thread.id, /^agent:zcode:thread:/);
  const { turn } = await send(first, thread, 'hold this input');
  await first.leave();
  const second = await f.phone();
  const { thread: restored } = await second.rpc('thread/read', { threadId: thread.id });
  assert.equal(restored.status.type, 'active');
  assert.equal(children.length, 1);
  await second.rpc('turn/interrupt', { threadId: thread.id, turnId: turn.id });
  await assert.rejects(second.rpc('thread/edit', { threadId: thread.id }), /Reopen the message editor/);
  await assert.rejects(second.rpc('account/rateLimitResetCredit/consume', {}, 'zcode'), /Unsupported/);
  assert.equal((await second.rpc('account/rateLimits/read', { model }, 'zcode')).rateLimits.primary.usedPercent, 35);
});
