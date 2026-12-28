const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { Duplex } = require('node:stream');
const WebSocket = require('ws');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const { connectionOptions, executableDirectories, findExecutable, findNode, localCliLaunch } = require('./agent-launch.cjs');
const path = require('node:path');
const { version } = require('./package.json');
const { stderrDiagnostic } = require('./diagnostics.cjs');
const { tokenTotals, sumTokenTotals, readCodexTokenUsage } = require('./token-usage.cjs');

// Reconnect creates a new adapter, even when the remote daemon stays alive.
const disconnectedReviews = new Map();
const reviewKey = (options, id) => JSON.stringify([options.mode, options.host, options.port, id]);

function localLaunch(options) {
  const directories = executableDirectories([path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']);
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'];
  const managedCodex = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'packages/app-server-daemon/current/bin', names[0]);
  const candidates = options.codexPath ? [options.codexPath] : [managedCodex, ...directories.flatMap(dir => names.map(name => path.join(dir, name)))];
  const executable = findExecutable(candidates);
  if (!executable) throw new Error('Local Codex executable not found. Set its absolute path in connection settings.');
  const launch = localCliLaunch(executable, directories, 'node_modules/@openai/codex/bin/codex.js', 'Codex');
  launch.args.push('app-server', '--listen', 'stdio://');
  return launch;
}

class CodexConnection extends EventEmitter {
  constructor(spawnProcess = spawn) {
    super();
    this.pending = new Map();
    this.requests = new Map();
    this.tiers = new Map();
    this.reviewTiers = new Map();
    this.sequence = 0;
    this.receivedSequence = 0;
    this.child = null;
    this.socket = null;
    this.ready = false;
    this.spawnProcess = spawnProcess;
  }

  get session() { return this.child; }

  async connect(options, schedulerMcp = null) {
    return this.open(options, schedulerMcp, false);
  }

  async connectLocalProxy(options) {
    return this.open({ ...options, mode: 'local' }, null, true);
  }

  async open(options, schedulerMcp, localProxy) {
    options = connectionOptions(options);
    this.disconnect();
    this.options = options;
    let command, args, env, cwd;
    if (options.mode === 'local') {
      ({ command, args, env } = localLaunch(options));
      cwd = options.localCwd;
      if (localProxy) args.splice(-2, 2, 'proxy');
      if (this.conversationMcp && !localProxy) {
        args.push('-c', `mcp_servers.remote_codex_conversations.url=${JSON.stringify(this.conversationMcp.url)}`, '-c', 'mcp_servers.remote_codex_conversations.bearer_token_env_var="REMOTE_CODEX_CONVERSATIONS_TOKEN"');
        env.REMOTE_CODEX_CONVERSATIONS_TOKEN = this.conversationMcp.token;
      }
      if (schedulerMcp) {
        args.push('-c', `mcp_servers.remote_codex_scheduler.url=${JSON.stringify(schedulerMcp.url)}`, '-c', 'mcp_servers.remote_codex_scheduler.bearer_token_env_var="REMOTE_CODEX_SCHEDULER_TOKEN"');
        env.REMOTE_CODEX_SCHEDULER_TOKEN = schedulerMcp.token;
      }
    } else {
      command = process.platform === 'win32' ? 'ssh.exe' : '/usr/bin/ssh';
      args = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-p', String(options.port)];
      if (options.key) args.push('-i', options.key.replace(/^~(?=[/\\])/, os.homedir()));
      args.push(options.host, options.sharedServer ? 'codex app-server daemon start >/dev/null && exec codex app-server proxy' : 'exec codex app-server --listen stdio://');
    }
    const child = this.spawnProcess(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env, cwd } : {}) });
    this.child = child;
    this.emit('diagnostic', { event: 'process.started', details: { source: options.mode, pid: child.pid } });
    let stderr = '';
    const stderrDecoder = new StringDecoder('utf8');
    let stderrLine = '', warningWindow = Date.now(), warningCount = 0, droppedWarnings = 0;
    const warning = line => {
      if (this.child !== child) return;
      const details = stderrDiagnostic(line);
      if (!details) return;
      if (Date.now() - warningWindow >= 30000) {
        if (droppedWarnings) this.emit('diagnostic', { event: 'process.stderr.suppressed', details: { count: droppedWarnings } });
        warningWindow = Date.now(); warningCount = 0; droppedWarnings = 0;
      }
      if (++warningCount <= 20) this.emit('diagnostic', { event: 'process.stderr', details });
      else droppedWarnings++;
    };
    child.stderr.on('data', chunk => {
      const text = stderrDecoder.write(chunk);
      stderr = (stderr + text).slice(-6000);
      const lines = text.split('\n');
      for (let index = 0; index < lines.length; index++) {
        stderrLine = (stderrLine + lines[index]).slice(0, 8192);
        if (index < lines.length - 1) { warning(stderrLine); stderrLine = ''; }
      }
    });
    child.stderr.on('end', () => { warning(stderrLine + stderrDecoder.end()); stderrLine = ''; });
    const fail = error => {
      if (this.child !== child) return;
      this.disconnect();
      this.emit('notification', { method: 'connection/closed', params: { message: error.message } });
    };
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.on('close', (code, signal) => {
      if (this.child === child) this.emit('diagnostic', { event: 'process.exited', details: { exitCode: code, signal, count: droppedWarnings } });
      fail(new Error(stderr.trim() || `${options.mode === 'local' ? 'Local Codex' : 'SSH connection'} closed (${code}).`));
    });
    const tierVersions = new Map();
    const receive = line => {
      if (this.child !== child || !line.trim()) return;
      let message;
      try { message = JSON.parse(line); }
      catch { this.emit('diagnostic', { event: 'rpc.invalid-message', details: { source: 'stdout', error: 'Codex returned invalid JSON.' } }); return; }
      const receivedSequence = ++this.receivedSequence;
      if (message.method) {
        if (message.id !== undefined) this.requests.set(message.id, message);
        if (message.method === 'serverRequest/resolved') this.requests.delete(message.params.requestId);
        const { threadId, threadSettings, turn } = message.params || {};
        if (message.method === 'thread/settings/updated' && threadSettings && Object.hasOwn(threadSettings, 'serviceTier')) {
          tierVersions.set(threadId, { read: this.sequence, write: this.sequence });
          this.tiers.set(threadId, threadSettings.serviceTier);
        }
        if (message.method === 'turn/completed' && this.reviewTiers.has(threadId)) {
          const review = this.reviewTiers.get(threadId);
          if (!review.turnId) review.completed = turn?.id;
          else if (review.turnId === turn?.id) this.restoreReviewTier(threadId, review);
        }
        this.emit('notification', { ...message, receivedSequence });
      } else if (this.pending.has(message.id)) {
        const request = this.pending.get(message.id);
        this.pending.delete(message.id);
        const threadId = message.result?.thread?.id ?? request.threadId;
        const tier = message.result?.thread?.id && Object.hasOwn(message.result, 'serviceTier')
          ? message.result.serviceTier : request.serviceTier;
        if (!message.error && threadId && tier !== undefined) {
          const version = tierVersions.get(threadId) ?? { read: 0, write: 0 };
          const isWrite = request.serviceTier !== undefined;
          if (message.id > (isWrite ? version.write : version.read)) {
            // A confirmed write supersedes outstanding reads, but newer writes can still succeed.
            tierVersions.set(threadId, isWrite ? { read: this.sequence, write: message.id } : { ...version, read: message.id });
            this.tiers.set(threadId, tier);
          }
        }
        if (this.socket && disconnectedReviews.size && !message.error && request.method === 'thread/resume' && tier !== undefined) {
          const key = reviewKey(options, threadId), review = disconnectedReviews.get(key);
          if (review && !this.reviewTiers.has(threadId)) {
            disconnectedReviews.delete(key);
            this.reviewTiers.set(threadId, review);
            this.restoreReviewTier(threadId, review);
          }
        }
        clearTimeout(request.timer);
        this.emit('diagnostic', { event: message.error ? 'rpc.failed' : 'rpc.completed', details: { ...request.diagnostic, durationMs: Date.now() - request.startedAt, status: message.result?.turn?.status || message.result?.thread?.status?.type, error: message.error?.message } });
        this.emit('rpc', { phase: 'finished', requestId: message.id, method: request.method, threadId: request.threadId, result: message.result });
        if (message.error) request.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
        else request.resolve(request.method === 'thread/turns/list' ? { ...message.result, receivedSequence } : message.result);
      }
    };
    try {
      if (localProxy || options.mode === 'ssh' && options.sharedServer) {
        const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
        const socket = new WebSocket('ws://localhost/', { createConnection: () => stream, handshakeTimeout: 15000, perMessageDeflate: false });
        this.socket = socket;
        socket.on('message', data => receive(data.toString()));
        socket.on('error', fail);
        socket.on('close', () => fail(new Error('Shared server connection closed. Running tasks remain on the server.')));
        await new Promise((resolve, reject) => {
          const closed = () => reject(new Error('Shared server disconnected before initialization.'));
          socket.once('open', resolve); socket.once('error', reject); socket.once('close', closed);
        });
        if (this.child !== child) throw new Error('The shared server connection changed.');
      } else {
        const decoder = new StringDecoder('utf8');
        let fragments = [];
        child.stdout.on('data', chunk => {
          const parts = decoder.write(chunk).split('\n');
          for (let index = 0; index < parts.length - 1; index++) {
            fragments.push(parts[index]); const line = fragments.join(''); fragments = []; receive(line);
          }
          if (parts.at(-1)) fragments.push(parts.at(-1));
        });
        child.stdout.on('end', () => {
          fragments.push(decoder.end()); receive(fragments.join('')); fragments = [];
        });
      }
      const result = await this.call('initialize', { clientInfo: { name: 'remote_codex', title: 'Remote Codex', version }, capabilities: { experimentalApi: true } });
      this.write({ method: 'initialized', params: {} });
      if (options.mode === 'ssh' && this.conversationMcp) this.conversationMcp = await this.conversationMcp;
      if (this.child !== child) throw new Error('The agent connection changed.');
      this.ready = true;
      return result;
    } catch (error) {
      if (this.child === child) this.disconnect();
      throw new Error(stderr.trim() || error.message);
    }
  }

  write(message) {
    if (!this.child || this.child.stdin.destroyed) throw new Error('Connect to Codex first.');
    if (this.socket) this.socket.send(JSON.stringify(message));
    else this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  async readTokenUsage(threadId, timeout) {
    timeout = Math.min(timeout, 10000);
    if (this.options.mode === 'local') {
      const { thread } = await this.call('thread/read', { threadId, includeTurns: false }, timeout);
      return { total: thread?.id === threadId ? await readCodexTokenUsage(thread.path) : null };
    }
    const { threadUsage } = await this.call('account/usage/read', { threadId }, timeout);
    const total = threadUsage?.threadId === threadId && Array.isArray(threadUsage.groups)
      ? sumTokenTotals(threadUsage.groups.map(group => tokenTotals(group.inputTokens, group.outputTokens, group.cachedInputTokens, group.totalTokens))) : null;
    return { total, estimated: true };
  }

  // review/start has no per-turn tier in the Codex protocol.
  async startReview({ serviceTierForTurn, ...params }, timeout) {
    const { threadId } = params;
    const pending = this.reviewTiers.get(threadId);
    if (pending?.restoring) {
      const session = this.session;
      await pending.restoring;
      if (session !== this.session) throw new Error('The agent connection changed.');
    }
    const active = this.reviewTiers.get(threadId);
    if (active && (active !== pending || !active.restoring)) throw new Error('A review is already running in this conversation.');
    const tier = serviceTierForTurn === 'default' ? null : serviceTierForTurn;
    // A failed restore leaves the temporary tier unconfirmed. Explicitly set the next review's speed.
    const failed = active && this.tiers.get(threadId) === active.tier;
    const previous = failed ? active.previous : this.tiers.get(threadId) ?? null;
    if (!failed && tier === previous) {
      this.reviewTiers.delete(threadId);
      return this.call('review/start', params, timeout);
    }
    const review = { previous, tier: failed ? active.tier : tier };
    this.reviewTiers.set(threadId, review);
    try {
      await this.call('thread/settings/update', { threadId, serviceTier: tier }, timeout);
      if (this.reviewTiers.get(threadId) !== review) throw new Error('The agent connection changed.');
      review.tier = tier;
      if (this.tiers.get(threadId) !== tier) throw new Error('Review speed changed before the review started. Try again.');
      const result = await this.call('review/start', params, timeout);
      review.turnId = result.turn?.id;
      // A shared daemon can outlive this client. Restore its defaults as soon as the review has started.
      if (this.socket || result.turn?.status !== 'inProgress' || review.completed === review.turnId) this.restoreReviewTier(threadId, review);
      return result;
    } catch (error) {
      this.restoreReviewTier(threadId, review);
      throw error;
    }
  }

  restoreReviewTier(threadId, review) {
    if (this.reviewTiers.get(threadId) !== review || review.restoring) return;
    if (review.previous === review.tier || this.tiers.get(threadId) !== review.tier) {
      this.reviewTiers.delete(threadId);
      return;
    }
    review.restoring = this.call('thread/settings/update', { threadId, serviceTier: review.previous }).then(() => {
      if (this.reviewTiers.get(threadId) !== review) return;
      this.reviewTiers.delete(threadId);
    }).catch(error => {
      this.emit('diagnostic', { event: 'review.speed.restore.failed', details: { threadId, error: error.message } });
    });
  }

  call(method, params = {}, timeout = 90000) {
    if (this.options?.mode === 'ssh' && this.conversationMcp?.command && ['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
      const { command, args } = this.conversationMcp;
      params = { ...params, config: { ...params.config, 'mcp_servers.remote_codex_shortcuts': { command, args } } };
    }
    if (method === 'review/start' && params.serviceTierForTurn !== undefined) return this.startReview(params, timeout);
    if (method === 'thread/tokenUsage/read') return this.readTokenUsage(params.threadId, timeout);
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const diagnostic = { requestId: id, method, threadId: params?.threadId, turnId: params?.turnId || params?.expectedTurnId };
      const startedAt = Date.now();
      this.emit('diagnostic', { event: 'rpc.started', details: diagnostic });
      this.emit('rpc', { phase: 'started', requestId: id, method, threadId: params?.threadId });
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.emit('diagnostic', { event: 'rpc.timeout', details: { ...diagnostic, durationMs: Date.now() - startedAt } });
        this.emit('rpc', { phase: 'finished', requestId: id, method, threadId: params?.threadId });
        reject(new Error(`${method} timed out. Reconnect before retrying; the server may have received the request.`));
      }, timeout);
      const serviceTier = method === 'thread/settings/update' ? params?.serviceTier : undefined;
      this.pending.set(id, { resolve, reject, timer, method, threadId: params?.threadId, serviceTier, diagnostic, startedAt });
      try { this.write({ id, method, params }); } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.emit('diagnostic', { event: 'rpc.failed', details: { ...diagnostic, error: error.message } });
        this.emit('rpc', { phase: 'finished', requestId: id, method, threadId: params?.threadId });
        reject(error);
      }
    });
  }

  respond(id, result) {
    if (!this.requests.has(id)) throw new Error('This request is no longer pending.');
    this.write({ id, result });
    this.requests.delete(id);
  }

  rejectRequest(id) {
    this.write({ id, error: { code: -32601, message: 'This client does not support this request.' } });
    this.requests.delete(id);
  }

  disconnect() {
    const child = this.child;
    const socket = this.socket;
    this.child = null;
    this.socket = null;
    this.ready = false;
    socket?.terminate();
    if (child) { child.stdin.end(); child.kill(); }
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      this.emit('diagnostic', { event: 'rpc.disconnected', details: { ...request.diagnostic, durationMs: Date.now() - request.startedAt } });
      request.reject(new Error('Disconnected from server.'));
    }
    this.pending.clear();
    this.requests.clear();
    if (socket) for (const [id, { tier, previous }] of this.reviewTiers) {
      disconnectedReviews.set(reviewKey(this.options, id), { tier, previous });
    }
    this.tiers.clear();
    this.reviewTiers.clear();
    this.emit('disconnected');
  }
}

module.exports = { CodexConnection, connectionOptions, localLaunch, executableDirectories, findExecutable, findNode, localCliLaunch };
