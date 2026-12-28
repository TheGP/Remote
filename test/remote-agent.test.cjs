const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { RemoteAgent } = require('../remote-agent.cjs');
const { AgentConnection } = require('../providers.cjs');

function fixture(t, provider) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-server-')));
  const cwd = path.join(home, "work 'with' spaces");
  const bin = path.join(home, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(cwd);
  const options = { mode: 'ssh', provider, host: 'fixture', cwd, executablePath: '/desktop/cli', localCwd: '/desktop' };
  const agent = new AgentConnection();
  const children = [];
  // Run the actual SSH command in a separate login environment.
  const connect = mcp => agent.connect(options, mcp);
  const original = RemoteAgent.prototype.connect;
  t.mock.method(RemoteAgent.prototype, 'connect', function (settings) {
    this.spawn = (_, command) => {
      assert.ok(!command.includes(cwd) && !command.includes('/desktop'));
      const child = spawn('/bin/sh', ['-c', command], { cwd: home, env: {
        HOME: home, TMPDIR: home, PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':')
      } });
      children.push(once(child, 'close'));
      return child;
    };
    return original.call(this, settings);
  });
  t.after(async () => {
    agent.disconnect();
    await Promise.all(children);
    const left = fs.readdirSync(home).filter(name => name.startsWith('remote-codex-agent-'));
    fs.rmSync(home, { recursive: true, force: true });
    assert.deepEqual(left, []);
  });
  return { home, cwd, bin, agent, connect, options };
}

test('Claude SSH uses server settings, forwards approvals and keeps history across reconnects', { timeout: 15000 }, async t => {
  const { home, cwd, bin, agent, connect, options } = fixture(t, 'claude');
  fs.mkdirSync(path.join(home, '.config/remote-codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config/remote-codex/claude-code.json'), JSON.stringify({ ANTHROPIC_MODEL: 'server-model' }));
  const configPath = path.join(home, 'shortcut-tools.json');
  fs.writeFileSync(configPath, '{}');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
if (process.argv.includes('--version')) process.exit(0);
if (process.argv[process.argv.indexOf('--mcp-config') + 1] !== ${JSON.stringify(configPath)}) process.exit(1);
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const data = JSON.parse(line);
  if (data.type === 'user') console.log(JSON.stringify({ type: 'control_request', request_id: 'ask', request: {
    subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool', input: { command: 'pwd' }
  } }));
  else console.log(JSON.stringify({ type: 'result', result: data.response.response.behavior + ' ' + process.cwd() }));
});`, { mode: 0o700 });
  await connect(Promise.resolve({ configPath }));
  const [models, { thread }] = await Promise.all([agent.call('model/list'), agent.call('thread/start')]);
  assert.equal(models.data[0].model, 'server-model');
  assert.equal(thread.cwd, cwd);
  const notification = (method, source = agent) => new Promise(resolve => {
    const receive = value => {
      if (value.method === method) { source.off('notification', receive); resolve(value); }
    };
    source.on('notification', receive);
  });
  const approval = notification('item/commandExecution/requestApproval');
  const completed = notification('turn/completed');
  await agent.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Test' }] });
  const question = await approval;
  assert.match(question.params.command, /pwd/);
  const peer = new AgentConnection();
  try {
    await peer.connect(options);
    assert.equal((await peer.call('thread/list')).data.find(row => row.id === thread.id).status.type, 'active');
    assert.equal((await peer.call('thread/read', { threadId: thread.id })).thread.status.type, 'active');
    assert.equal((await peer.call('thread/turns/list', { threadId: thread.id })).data[0].status, 'inProgress');
    await assert.rejects(peer.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Duplicate' }] }), /already running/);
    await assert.rejects(peer.call('thread/archive', { threadId: thread.id }), /already running/);
    const peerCompleted = notification('turn/completed', peer);
    await agent.respond(question.id, { decision: 'accept' });
    const turn = (await completed).params.turn;
    assert.equal(turn.status, 'completed');
    const observed = (await peerCompleted).params;
    assert.equal(observed.fromPeer, true);
    assert.equal(observed.turn.id, turn.id);
    assert.equal(observed.turn.status, 'completed');
  } finally { peer.disconnect(); }
  agent.disconnect();
  await connect();
  const history = await agent.call('thread/turns/list', { threadId: thread.id });
  assert.equal(history.data[0].items.at(-1).text, 'allow ' + cwd);
  await assert.rejects(agent.call('thread/read', { threadId: 'missing' }), /not found|Invalid/);
});

test('ZCode SSH discovers the server CLI and loads its saved conversations', { timeout: 15000 }, async t => {
  const { home, cwd, bin, agent, connect } = fixture(t, 'zcode');
  const dist = path.join(home, '.local/share/zcode-cli/dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'zcode.cjs'), '');
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh
if [ "$1" = "--input-type=module" ]; then
  [ "$6" = "$HOME/shortcut-tools.json" ] || exit 1
  exec "${process.execPath}" "${path.join(__dirname, 'fixtures/zcode-server.cjs')}"
fi
exec "${process.execPath}" "$@"
`, { mode: 0o700 });
  await connect(Promise.resolve({ command: 'node', configPath: path.join(home, 'shortcut-tools.json') }));
  const { data } = await agent.call('thread/list', { limit: 50 });
  const thread = data.find(row => row.name === 'Fixture conversation');
  assert.equal(thread.cwd, cwd);
  const history = await agent.call('thread/turns/list', { threadId: thread.id });
  assert.equal(history.data[0].items.at(-1).text, 'Saved answer');
  const closed = once(agent, 'disconnected');
  agent.adapter.child.kill();
  await closed;
  assert.equal(agent.ready, false);
});

test('a lost SSH edit reply requires checking history before retrying', async () => {
  const agent = new RemoteAgent();
  agent.child = { stdin: { writable: true, write() {}, end() {} } };
  const uncertain = error => error.uncertain && /Edit may have been submitted/.test(error.message);
  await assert.rejects(agent.call('thread/edit', {}, 5), uncertain);
  assert.equal(agent.pending.size, 0);
  const edit = agent.call('thread/edit', {});
  agent.disconnect();
  await assert.rejects(edit, uncertain);
  await assert.rejects(agent.call('thread/edit', {}), error => !error.uncertain && /disconnected/.test(error.message));
});
