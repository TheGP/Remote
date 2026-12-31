const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { EventEmitter } = require('node:events');
const { gzipSync } = require('node:zlib');
const { unconfirmedEdit } = require('./zcode.cjs');
const { spawnSsh } = require('./shared-schedules.cjs');

// Runs in the SSH login account. MCP paths refer to the remote login account.
function serve() {
  const fs = require('node:fs'), path = require('node:path');
  const lines = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = message => process.stdout.write(JSON.stringify(message) + '\n');
  let adapter, dir, closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    try { await adapter?.disconnect(); } finally { process.exit(); }
  }
  lines.on('close', close);
  process.on('SIGHUP', close);
  process.on('SIGTERM', close);
  process.stdout.on('error', close);
  process.on('exit', () => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
  lines.on('line', async line => {
    const { id, op, args } = JSON.parse(line);
    try {
      let result;
      if (op === 'connect' && !adapter) {
        const { bundle, cwd, provider } = args;
        const minimum = provider === 'zcode' ? 24 : 22;
        if (Number(process.versions.node.split('.')[0]) < minimum) throw new Error('Install Node.js ' + minimum + ' or later on the SSH server.');
        if (provider === 'claude' && !require('node:module').isBuiltin('node:sqlite')) throw new Error('Claude Code needs Node.js with SQLite support (22.13 or later) on the SSH server.');
        const files = JSON.parse(require('node:zlib').gunzipSync(Buffer.from(bundle, 'base64')));
        dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'remote-codex-agent-'));
        for (const [name, source] of Object.entries(files)) {
          fs.writeFileSync(path.join(dir, path.basename(name)), source, { flag: 'wx', mode: 0o600 });
        }
        const Agent = provider === 'claude' ? require(dir + '/claude-code.cjs').ClaudeCodeConnection : require(dir + '/zcode.cjs').ZCodeConnection;
        adapter = new Agent();
        if (args.mcp) {
          const configPath = path.join(dir, 'shortcuts.json');
          const server = { command: process.execPath, args: args.mcp.args };
          fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { remote_codex_shortcuts: server } }), { flag: 'wx', mode: 0o600 });
          adapter.conversationMcp = { command: process.execPath, configPath };
        }
        for (const event of ['notification', 'diagnostic']) adapter.on(event, value => send({ event, value }));
        result = await adapter.connect({ mode: 'local', localCwd: cwd });
      } else if (['call', 'respond', 'rejectRequest'].includes(op)) {
        result = await adapter[op](...args);
      } else throw new Error('Invalid agent request.');
      send({ id, result });
    } catch (error) {
      const message = op === 'connect' ? 'SSH server: ' + error.message.replace(/ or set its executable path in Settings| and set its CLI path in Settings/, '') : error.message;
      send({ id, error: { message, code: error.code } });
    }
  });
}

const command = "exec node -e '" + ('(' + serve.toString() + ')()').replaceAll("'", "'\\''") + "'";
const bundles = new Map();
function bundleFor(provider) {
  if (!bundles.has(provider)) {
    const names = ['agent-launch.cjs', 'thread-list.cjs', 'title-icons.js', 'token-usage.cjs',
      ...(provider === 'claude' ? ['claude-code.cjs', 'mac-tools.cjs', 'model-relay.cjs'] : ['zcode.cjs', 'zcode-usage.mjs', 'zcode-host.mjs'])];
    const files = Object.fromEntries(names.map(name => [name, fs.readFileSync(path.join(__dirname, name), 'utf8')]));
    bundles.set(provider, gzipSync(JSON.stringify(files)).toString('base64'));
  }
  return bundles.get(provider);
}

class RemoteAgent extends EventEmitter {
  constructor(spawn = spawnSsh) {
    super();
    this.spawn = spawn;
    this.pending = new Map();
    this.sequence = 0;
    this.calls = 0;
    this.ready = false;
  }
  async connect(options) {
    const { provider, cwd } = options;
    const bundle = bundleFor(provider);
    const child = this.child = this.spawn(options, command);
    let stderr = '';
    const fail = error => {
      if (this.child !== child) return;
      this.disconnect(error);
      this.emit('notification', { method: 'connection/closed', params: { message: error.message } });
    };
    child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-2048); });
    child.on('error', fail);
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') fail(error); });
    child.on('close', () => fail(new Error(stderr.trim() || 'Remote agent disconnected.')));
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', fail);
    lines.on('line', line => {
      if (this.child !== child) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.event === 'notification' || message?.event === 'diagnostic') {
        if (message.value?.method === 'connection/closed') return fail(new Error(message.value.params.message));
        this.emit(message.event, message.value);
        return;
      }
      const request = this.pending.get(message?.id);
      if (!request) return;
      clearTimeout(request.timer);
      this.pending.delete(message.id);
      if (message.error) request.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      else request.resolve(message.result);
    });
    try {
      const mcp = await this.conversationMcp;
      if (this.child !== child) throw new Error('Remote connection changed.');
      const result = await this.request('connect', { provider, cwd, bundle, mcp }, 65000);
      if (this.child !== child) throw new Error('Remote connection changed.');
      this.ready = true;
      return result;
    } catch (error) {
      if (this.child === child) this.disconnect();
      throw error;
    }
  }
  request(op, args, timeout = 90000) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      if (!this.child?.stdin.writable) throw new Error('Remote agent disconnected.');
      const line = JSON.stringify({ id, op, args }) + '\n';
      const lost = error => reject(op === 'call' && args[0] === 'thread/edit' ? unconfirmedEdit(error) : error);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        lost(new Error('Remote agent request timed out.'));
      }, timeout);
      this.pending.set(id, { resolve, reject, lost, timer });
      this.child.stdin.write(line);
    });
  }
  async call(method, params, timeout) {
    const requestId = ++this.calls;
    const details = { requestId, method, threadId: params?.threadId };
    this.emit('rpc', { ...details, phase: 'started' });
    let result;
    try { return result = await this.request('call', [method, params ?? {}, timeout], timeout ?? (method === 'thread/edit' ? 180000 : undefined)); }
    finally { this.emit('rpc', { ...details, phase: 'finished', result }); }
  }
  respond(id, result) { return this.request('respond', [id, result]); }
  rejectRequest(id) { return this.request('rejectRequest', [id]); }
  disconnect(error = new Error('Remote agent disconnected.')) {
    const child = this.child;
    this.child = null;
    this.ready = false;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 2000);
      timer.unref();
      child.once('close', () => clearTimeout(timer));
    }
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.lost(error); }
    this.pending.clear();
    this.emit('disconnected');
  }
}

module.exports = { RemoteAgent };
