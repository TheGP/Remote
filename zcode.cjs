const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { crc32 } = require('node:zlib');
const { isDeepStrictEqual } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { connectionOptions: machineOptions, executableDirectories, findNode } = require('./agent-launch.cjs');
const { rawThreadTitle, matchesTitleText } = require('./title-icons.js');
const { tokenTotals } = require('./token-usage.cjs');
const { ThreadList } = require('./thread-list.cjs');

const unconfirmedEdit = error => Object.assign(new Error(`Edit may have been submitted; check conversation history before retrying. ${error.message || error}`), { uncertain: true });
const zcodeMethods = ['model/list', 'collaborationMode/list', 'thread/list', 'thread/read', 'thread/start', 'thread/resume', 'thread/name/set', 'thread/turns/list', 'thread/items/read', 'thread/tokenUsage/read', 'thread/edit', 'thread/compact/start', 'review/start', 'turn/start', 'turn/steer', 'turn/interrupt', 'queue/delete', 'queue/resume', 'queue/sendNow', 'fs/readDirectory', 'fs/readFile', 'skills/list', 'mcpServerStatus/list', 'account/read', 'account/rateLimits/read', 'account/rateLimitResetCredit/prepare', 'account/rateLimitResetCredit/consume'];
const MAX_FRAME = 32 * 1024 * 1024;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const namespace = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
function decode(value, prefix) {
  if (typeof value !== 'string' || !value.startsWith(prefix)) throw new Error('Invalid ZCode identity.');
  try { return JSON.parse(Buffer.from(value.slice(prefix.length), 'base64url').toString()); }
  catch { throw new Error('Invalid ZCode identity.'); }
}
const canonicalThreadId = (cwd, sessionId) => 'z:' + namespace(cwd) + ':' + sessionId;
const threadId = (cwd, sessionId) => { try { cwd = fs.realpathSync(cwd); } catch {} return canonicalThreadId(cwd, sessionId); };
const modelId = (providerId, model) => 'm:' + encode([providerId, model]);
const turnId = (id, turn) => 't:' + namespace(id) + ':' + String(turn);
const rowTurnKey = row => String(row.turnId ?? row.productTurnId ?? row.rowId);
const executionForCommand = (state, commandId) => state.control.activeWorks?.find(
  work => work.sourceCommandId === commandId && work.foregroundExecutionId
)?.foregroundExecutionId;
const rowId = (id, row) => 'r:' + namespace(id) + ':' + row.rowId;
function itemRowNumber(id, itemId) {
  const prefix = 'r:' + namespace(id) + ':';
  const number = typeof itemId === 'string' && itemId.startsWith(prefix) ? itemId.slice(prefix.length) : '';
  const row = /^\d+$/.test(number) ? Number(number) : NaN;
  return Number.isSafeInteger(row) && row >= 0 && row < Number.MAX_SAFE_INTEGER ? row : null;
}
const streamFields = {
  agentMessage: { field: 'text', method: 'item/agentMessage/delta' },
  commandExecution: { field: 'aggregatedOutput', method: 'item/commandExecution/outputDelta' },
  reasoning: { field: 'summary', method: 'item/reasoning/summaryTextDelta' }
};
// renameSession stores both OpenRouter titles and manual renames as custom.
const savedTitle = meta => meta?.titleSource && meta.titleSource !== 'custom' ? '' : meta?.title || '';
const firstPromptRow = rows => rows.find(row => row.kind === 'userInput' && row.origin === 'realUser');
const titlePrompt = row => parseSkillLinks(row?.text || '').plain.slice(0, 4000);
const activePhase = phase => ['prewarming', 'running'].includes(phase);
const turnStatus = state => ({ running: 'inProgress', completedSuccess: 'completed', completedInterrupted: 'interrupted', failed: 'failed' })[state] || 'inProgress';
const terminalTurn = state => ['completedSuccess', 'completedInterrupted', 'failed'].includes(state);
const idleConversation = current => current && ['draft', 'completedSuccess', 'completedInterrupted', 'error'].includes(current.control.phase) && current.control.canStop === false
  && ![current.queue?.items, current.pendingCommands, current.pendingInteractions, current.control.activeWorks].some(items => items?.length)
  && !current.rows.window.some(row => row.kind === 'turnHeader' && !terminalTurn(row.state));
const changed = (before, after) => before !== after && JSON.stringify(before) !== JSON.stringify(after);
const skillToken = /(^|\s)\$([a-zA-Z_][\w:.-]*)(?=\s|$)/g;
const editSkillToken = /(^|[\s(])\$([a-zA-Z_][\w:.-]*)(?=$|[\s,!?;…、。！？；，\p{Pd}\p{Pe}\p{Pf}])/gu;
const skillLink = /\[\$([a-zA-Z_][\w:.-]*)\]\((?:<((?:\\[^\r\n]|[^\\>\r\n]){1,8192})>|((?:\\[^\r\n]|[^\\)<>\r\n]){1,8192}))\)/g;
const reviewPrompt = 'Review the uncommitted changes for bugs and regressions. Report actionable findings with file and line references. Do not edit files or propose an implementation plan.';
const reviewDisabledTools = ['ExitPlanMode', 'Agent', 'CreateWorkflow', 'EvalWorkflowSnippet', 'AmendWorkflow', 'FillWorkflowHole', 'ResolveWorkflowQuestion', 'ResumeWorkflowRun', 'SaveWorkflow', 'ReplyToChannel'];

function parseSkillLinks(text) {
  const skills = [];
  const plain = text.replace(skillLink, (link, name, anglePath, barePath, start) => {
    const file = (anglePath || barePath).replace(/\\(.)/g, '$1');
    if (!path.isAbsolute(file) || path.basename(file) !== 'SKILL.md') return link;
    skills.push({ name, path: file, start, end: start + link.length });
    return '$' + name;
  });
  return { plain, skills };
}

function connectionOptions(value = {}) {
  const options = machineOptions({ ...value, codexPath: '', executablePath: '' });
  const executablePath = String(value.executablePath || '').trim();
  if (executablePath && (!path.isAbsolute(executablePath) || executablePath.includes('\0'))) throw new Error('Use an absolute path to the ZCode executable.');
  const { codexPath, ...machine } = options;
  return { ...machine, executablePath };
}

function localLaunch(options, cwd) {
  if (options.mode !== 'local') throw new Error('ZCode currently supports local workspaces. Disable ZCode before connecting over SSH.');
  const directories = executableDirectories([], false);
  const candidates = options.executablePath ? [options.executablePath] : [path.join(os.homedir(), '.local/share/zcode-cli/dist/zcode.cjs'), ...directories.map(directory => path.join(directory, process.platform === 'win32' ? 'zcode.cmd' : 'zcode'))];
  const cli = candidates.find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
  if (!cli) throw new Error('ZCode CLI not found. Install ZCode and set its CLI path in Settings.');
  const node = findNode(directories);
  if (!node) throw new Error('ZCode requires Node.js 24 or later.');
  // The child runs under Node, which cannot load modules from Electron's app archive.
  const host = ['zcode-usage.mjs', 'zcode-host.mjs'].map(file => fs.readFileSync(path.join(__dirname, file), 'utf8')).join('\n');
  return { command: node, args: ['--input-type=module', '-e', host, fs.realpathSync(cli), cwd], env: { ...process.env, PATH: [path.dirname(node), ...directories].join(path.delimiter) } };
}

function indexPrompts(rows) {
  const byTurn = new Map(), byCommand = new Map();
  for (const row of rows) {
    if (row.kind !== 'userInput' || !row.sourceCommandId) continue;
    const key = rowTurnKey(row);
    if (!byTurn.has(key)) byTurn.set(key, row.sourceCommandId);
    if (!byCommand.has(row.sourceCommandId)) byCommand.set(row.sourceCommandId, row);
  }
  return { byTurn, byCommand };
}
function mapItem(id, row) {
  const base = { id: rowId(id, row), historyRowId: row.rowId, startedAtMs: row.createdAt };
  if (row.kind === 'userInput') {
    const { plain, skills } = parseSkillLinks(row.text);
    return { ...base, type: 'userMessage', canEdit: row.actions?.canEdit === true && row.text !== reviewPrompt, attachmentCount: row.attachments?.length || 0, ...(skills.length ? { editText: row.text } : {}), content: [{ type: 'text', text: plain }, ...skills.map(({ name, path }) => ({ type: 'skill', name, path }))] };
  }
  if (row.kind === 'assistantText') return { ...base, type: 'agentMessage', text: row.text };
  if (row.kind === 'reasoning') return { ...base, type: 'reasoning', summary: [row.text], content: [] };
  if (row.kind === 'timelineMarker' && row.marker?.type === 'compact') {
    const status = { running: 'inProgress', failed: 'failed', cancelled: 'interrupted' }[row.marker.status] || 'completed';
    return { ...base, type: 'contextCompaction', status, origin: row.marker.origin };
  }
  if (row.kind !== 'toolCall') return null;
  const status = ['inputStreaming', 'pendingApproval', 'running'].includes(row.status) ? 'inProgress' : row.status === 'error' ? 'failed' : 'completed';
  const display = row.output?.display || row.display;
  if (display?.kind === 'file_diff') {
    const diff = display.structuredPatch.map(hunk => `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join('\n')}`).join('\n');
    return { ...base, type: 'fileChange', status, changes: [{ path: display.filePath, kind: { type: 'update' }, diff }] };
  }
  const input = row.input || {};
  const output = typeof row.output === 'string' ? row.output : row.output?.text ?? row.output?.content ?? row.outputPreview?.text ?? row.error?.message ?? '';
  if (/^(bash|shell|execute|runcommand)$/i.test(row.toolName)) return { ...base, type: 'commandExecution', command: input.command || row.inputText || row.toolName, aggregatedOutput: typeof output === 'string' ? output : JSON.stringify(output), status, exitCode: row.status === 'error' ? 1 : status === 'inProgress' ? null : 0 };
  return { ...base, type: 'mcpToolCall', server: 'ZCode', tool: row.toolName, arguments: input, result: typeof output === 'string' ? { content: [{ type: 'text', text: output }] } : output, status };
}

class WorkspaceRuntime extends EventEmitter {
  constructor(owner, cwd) {
    super(); this.owner = owner; this.cwd = cwd; this.workspace = { workspacePath: cwd, workspaceKey: cwd };
    this.pending = new Map(); this.topics = new Map(); this.fragments = new Map(); this.reviews = new Map(); this.sequence = 0; this.closed = false;
  }
  async start() {
    const launch = localLaunch(this.owner.options, this.cwd);
    if (this.owner.conversationMcp?.command) launch.args.push(this.owner.conversationMcp.configPath);
    const child = this.owner.spawnProcess(launch.command, launch.args, { stdio: ['pipe', 'pipe', 'pipe'], cwd: this.cwd, env: launch.env, windowsHide: true });
    this.child = child;
    const decoder = new StringDecoder('utf8'); let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += decoder.write(chunk);
      if (Buffer.byteLength(buffer) > MAX_FRAME) { this.fail(new Error('ZCode returned an oversized protocol frame.')); return; }
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        try { this.receive(JSON.parse(line)); } catch (error) { this.fail(new Error('Invalid ZCode protocol frame: ' + error.message)); return; }
      }
    });
    child.stderr.on('data', () => {});
    child.on('error', () => this.fail(new Error('Could not start ZCode. Check its CLI path and Node.js installation.')));
    child.stdin.on('error', () => this.fail(new Error('ZCode connection closed.')));
    child.on('close', () => this.fail(new Error('ZCode runtime closed.')));
    this.owner.emit('diagnostic', { event: 'process.started', details: { provider: 'zcode', pid: child.pid } });
    await this.wait(() => this.hostReady, 45000);
    await this.request('runtime/capabilities', {});
    const catalog = await this.request('remote-codex/catalog', {});
    this.catalog = catalog;
    await this.subscribe('workspace-config/' + this.cwd);
    await this.subscribe('sessions-index/' + this.cwd);
    return this;
  }
  write(message) {
    if (this.closed || !this.child || this.child.stdin.destroyed) throw new Error('ZCode is disconnected.');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  request(method, params = {}, timeout = 45000) {
    return new Promise((resolve, reject) => {
      const id = 'remote-codex:' + ++this.sequence;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out; check the conversation before retrying.`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  async skills(sessionId) {
    const result = await this.request('skills/referenceCatalog', { workspace: this.workspace, ...(sessionId ? { sessionId } : {}) });
    return result.skills;
  }
  async reconcileReview(sessionId, slot) {
    const review = this.reviews.get(sessionId);
    if (!review?.uncertain) return;
    const key = { sessionId, commandId: review.commandId };
    const lookup = async () => {
      const response = await this.request('v4/commands/query', { commands: [key] }, 5000).catch(() => null);
      return response?.results?.find(item => item.key.sessionId === sessionId && item.key.commandId === review.commandId);
    };
    let entry = await lookup();
    let refreshed = false;
    if (entry?.result === 'unknown' && !entry.turn && this.reviews.get(sessionId) === review) {
      refreshed = await this.refreshConversation('conversation/' + sessionId, slot).catch(() => false);
      if (refreshed && this.reviews.get(sessionId) === review) entry = await lookup();
    }
    if (this.reviews.get(sessionId) !== review) return;
    const pending = [slot.state.queue?.items, slot.state.pendingCommands, slot.state.control.activeWorks].some(items => items?.some(item => item.sourceCommandId === review.commandId || item.commandId === review.commandId));
    const failed = ['failed', 'rejected', 'stale', 'noop'].includes(entry?.result?.status) && entry.result.reasonCode !== 'fault.command.queryUnavailable';
    const current = refreshed && slot.state;
    const idle = idleConversation(current);
    if (terminalTurn(entry?.turn?.state) || !entry?.turn && (failed && !pending || entry?.result === 'unknown' && idle)) this.reviews.delete(sessionId);
  }
  async refreshConversation(topic, slot) {
    const { subscriptionId, recoverySnapshot } = slot;
    if (!subscriptionId || slot.subscribing) return false;
    const { ack } = await this.request('v4/conversation/resync', { topic, connectionId: this.owner.clientId, subscriptionId, base: null, forceSnapshot: true }, 5000);
    if (ack.subscriptionId !== subscriptionId || ack.mode !== 'snapshot' || ack.logEpoch !== slot.epoch) return false;
    await this.wait(() => slot.subscriptionId !== subscriptionId || slot.recoverySnapshot !== recoverySnapshot, 5000);
    return slot.subscriptionId === subscriptionId;
  }
  wait(predicate, timeout = 45000) {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.removeListener('state', changed); this.removeListener('closed', closed); };
      const changed = () => { if (predicate()) { cleanup(); resolve(); } };
      const closed = () => { cleanup(); reject(new Error('ZCode is disconnected.')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error('ZCode did not publish its conversation state in time.')); }, timeout);
      this.on('state', changed); this.on('closed', closed);
      if (this.closed) closed();
    });
  }
  receive(message) {
    if (this.closed) return;
    if (message.method === 'remote-codex/ready') {
      if (message.params?.shortcuts) this.shortcutSessions = new Map();
      this.hostReady = true; this.emit('state'); return;
    }
    if (message.method === 'remote-codex/error') { this.fail(new Error(message.params?.message || 'ZCode host failed.')); return; }
    if (!message.method && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id); this.pending.delete(message.id); clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || 'ZCode request failed.')); else pending.resolve(message.result);
      return;
    }
    if (message.method === 'v4/conversation/frame') { this.frame(message.params); return; }
    if (message.id !== undefined && message.method) {
      if (['interaction/requestPermission', 'interaction/requestUserInput'].includes(message.method)) return;
      this.write({ id: message.id, error: { code: -32601, message: 'Remote does not support this host request.' } });
      const sessionId = message.params?.sessionId;
      this.owner.notify('error', { threadId: typeof sessionId === 'string' && sessionId ? threadId(this.cwd, sessionId) : undefined, message: `ZCode requested an unsupported host feature: ${message.method}` });
    }
  }
  configureShortcuts(sessionId) {
    if (!this.shortcutSessions.has(sessionId)) {
      const setup = this.request('session/resume', { workspace: this.workspace, sessionId }, 2000).then(() => true, () => {
        this.shortcutSessions.delete(sessionId);
        this.owner.emit('diagnostic', { event: 'zcode.shortcuts.unavailable', details: { provider: 'zcode' } });
      });
      this.shortcutSessions.set(sessionId, setup);
    }
    return this.shortcutSessions.get(sessionId);
  }
  async subscribe(topic, force = false, retryShortcuts = false) {
    if (this.shortcutSessions && topic.startsWith('conversation/') && (retryShortcuts || !this.topics.has(topic))) {
      await this.configureShortcuts(topic.slice('conversation/'.length));
    }
    let slot = this.topics.get(topic);
    if (slot?.state && !force) return slot;
    if (slot?.subscribing) { await slot.subscribing; return slot; }
    slot ||= { state: null, seq: null, buffered: [] };
    this.topics.set(topic, slot);
    const oldId = slot.subscriptionId; slot.subscriptionId = null;
    const subscribing = (async () => {
      const result = await this.request('v4/conversation/subscribe', { topic, workspace: this.workspace, connectionId: this.owner.clientId, clientMode: 'desktop-continuous' });
      slot.subscriptionId = result.ack.subscriptionId; slot.epoch = result.ack.logEpoch;
      slot.seq = null;
      for (const frame of slot.buffered.splice(0)) this.frame(frame);
      await this.wait(() => slot.seq !== null);
      if (oldId && oldId !== slot.subscriptionId) this.request('v4/conversation/unsubscribe', { topic, connectionId: this.owner.clientId, subscriptionId: oldId }).catch(() => {});
      return slot;
    })();
    slot.subscribing = subscribing;
    try { return await subscribing; } finally { if (slot.subscribing === subscribing) slot.subscribing = null; }
  }
  frame(wire) {
    const slot = this.topics.get(wire?.topic);
    if (!slot) return;
    if (!slot.subscriptionId) { if (slot.buffered.length >= 256) throw new Error('Too many frames before subscription acknowledgment.'); slot.buffered.push(wire); return; }
    if (wire.subscriptionId !== slot.subscriptionId) return;
    let frame;
    if (wire.wireVersion !== 3) throw new Error('Unsupported ZCode wire version.');
    if (wire.kind === 'complete') frame = wire.frame;
    else if (wire.kind === 'fragment') {
      if (!Number.isSafeInteger(wire.fragmentCount) || wire.fragmentCount < 1 || wire.fragmentCount > 1024 || !Number.isSafeInteger(wire.fragmentIndex) || wire.fragmentIndex < 0 || wire.fragmentIndex >= wire.fragmentCount || !Number.isSafeInteger(wire.logicalBytes) || wire.logicalBytes > MAX_FRAME || wire.logicalBytes < 1) throw new Error('Invalid fragmented frame.');
      const key = wire.subscriptionId + ':' + wire.logicalFrameId;
      let parts = this.fragments.get(key);
      if (!parts) {
        if (this.fragments.size >= 8) throw new Error('Too many unfinished fragmented frames.');
        parts = { chunks: new Map(), bytes: 0, count: wire.fragmentCount, size: wire.logicalBytes, checksum: wire.checksum?.value }; this.fragments.set(key, parts);
      }
      if (parts.count !== wire.fragmentCount || parts.size !== wire.logicalBytes || parts.checksum !== wire.checksum?.value || wire.checksum?.algorithm !== 'crc32') throw new Error('Inconsistent fragmented frame.');
      if (!parts.chunks.has(wire.fragmentIndex)) { const chunk = Buffer.from(wire.dataBase64, 'base64'); parts.chunks.set(wire.fragmentIndex, chunk); parts.bytes += chunk.length; }
      if (parts.bytes > parts.size) throw new Error('Oversized fragmented frame.');
      if (parts.chunks.size !== parts.count) return;
      const buffer = Buffer.concat(Array.from({ length: parts.count }, (_, index) => parts.chunks.get(index)));
      this.fragments.delete(key);
      if (buffer.length !== parts.size || crc32(buffer).toString(16).padStart(8, '0') !== parts.checksum) throw new Error('Invalid fragmented frame checksum.');
      frame = JSON.parse(buffer.toString('utf8'));
    } else throw new Error('Unknown ZCode frame kind.');
    if (frame?.topic !== wire.topic || frame.subscriptionId !== wire.subscriptionId || !Number.isSafeInteger(frame.toSeq) || !Number.isSafeInteger(frame.fromSeq)) throw new Error('Invalid logical frame.');
    const recoverySnapshot = wire.deliveryKind === 'recovery' && frame.payload?.kind === 'snapshot';
    if (slot.seq !== null && (frame.toSeq < slot.seq || frame.toSeq === slot.seq && !recoverySnapshot)) return;
    const previous = slot.state;
    if (frame.payload?.kind === 'snapshot') {
      if (frame.payload.snapshot.logEpoch !== slot.epoch) return this.recoverTopic(wire.topic);
      slot.state = frame.payload.snapshot;
      if (recoverySnapshot) slot.recoverySnapshot = wire.logicalFrameId;
    } else if (frame.payload?.kind === 'deltas') {
      if (slot.seq === null || frame.fromSeq !== slot.seq) return this.recoverTopic(wire.topic);
      slot.state = { ...slot.state };
      if (slot.state.rows) slot.state.rows = { ...slot.state.rows, window: [...slot.state.rows.window] };
      for (const delta of frame.payload.deltas) this.apply(slot.state, delta);
    } else throw new Error('Unknown logical frame payload.');
    slot.seq = frame.toSeq;
    if (wire.topic.startsWith('conversation/')) {
      slot.state.seq = frame.toSeq;
      this.owner.project(this, slot.state, previous, frame.payload.kind === 'snapshot');
    } else if (wire.topic.startsWith('sessions-index/')) this.owner.emit('notification', { method: 'thread/list/updated', params: {} });
    this.emit('state');
  }
  recoverTopic(topic) {
    const slot = this.topics.get(topic);
    if (slot.subscribing) return;
    this.owner.emit('diagnostic', { event: 'zcode.subscription.recovering', details: { provider: 'zcode' } });
    this.subscribe(topic, true).catch(error => this.fail(error));
  }
  apply(state, delta) {
    if (delta.op === 'state.updated') Object.assign(state, delta.patch);
    else if (delta.op === 'config.updated') state.config = delta.config;
    else if (delta.op === 'session.upserted') { state.sessions = state.sessions.filter(session => session.sessionId !== delta.session.sessionId); state.sessions.push(delta.session); }
    else if (delta.op === 'session.removed') state.sessions = state.sessions.filter(session => session.sessionId !== delta.sessionId);
    else if (delta.op === 'row.removed') {
      this.owner.notify('thread/historyChanged', { threadId: canonicalThreadId(this.cwd, state.sessionId) });
      const before = state.rows.window.length;
      state.rows.window = state.rows.window.filter(row => row.rowId < delta.fromRowId);
      if (state.rows.firstRowId !== null && delta.fromRowId <= state.rows.firstRowId) { state.rows.totalCount = 0; state.rows.firstRowId = null; }
      else state.rows.totalCount = Math.max(0, state.rows.totalCount - before + state.rows.window.length);
    }
    else if (['row.appended', 'row.upserted'].includes(delta.op)) {
      const index = state.rows.window.findIndex(row => row.rowId === delta.row.rowId);
      if (index >= 0) state.rows.window[index] = delta.row;
      else if (delta.op === 'row.appended') { state.rows.window.push(delta.row); state.rows.totalCount++; state.rows.firstRowId ??= delta.row.rowId; }
    } else if (delta.op === 'row.delta') {
      const index = state.rows.window.findIndex(row => row.rowId === delta.rowId);
      if (index < 0) return;
      if (!['text', 'inputText', 'output.text', 'summaryText'].includes(delta.path)) throw new Error('Unsupported stream path.');
      const row = state.rows.window[index] = { ...state.rows.window[index] };
      if (delta.path === 'output.text') row.output = { ...row.output, text: (row.output?.text || '') + delta.append };
      else row[delta.path] = (row[delta.path] || '') + delta.append;
    }
  }
  async command(sessionId, type, payload, commandId = randomUUID()) {
    const state = this.topics.get('conversation/' + sessionId)?.state;
    const ack = await this.request('v4/command', { workspace: this.workspace, commandId, clientId: this.owner.clientId, sessionId, type, payload, issuedAt: Date.now(), ...(state ? { baseRevision: state.revision, baseLogEpoch: state.logEpoch } : {}) }, 90000);
    if (!['accepted', 'duplicate', 'noop'].includes(ack.status)) throw Object.assign(new Error(ack.message || ack.reasonCode || `ZCode rejected ${type}.`), { nativeStatus: ack.status, code: ack.reasonCode });
    return { ...ack, commandId };
  }
  async cancelQueuedStep(sessionId, slot, commandId) {
    const queued = () => slot.state.queue?.items?.find(item => item.sourceCommandId === commandId);
    const running = () => executionForCommand(slot.state, commandId);
    await this.wait(() => queued() || running());
    for (let attempt = 0; attempt < 2 && !running(); attempt++) {
      const queueItemId = queued()?.queueItemId;
      if (!queueItemId) break;
      try {
        const removed = await this.command(sessionId, 'deleteQueueItem', { queueItemId });
        if (removed.status !== 'noop') return 'The step was removed.';
        break;
      } catch (error) {
        if (running()) break;
        if (error.nativeStatus !== 'stale' || attempt || !await this.refreshConversation('conversation/' + sessionId, slot)) throw error;
      }
    }
    await this.wait(running, 5000);
    const expectedForegroundExecutionId = running();
    if (!expectedForegroundExecutionId) throw new Error('The workflow step is no longer active.');
    const stopped = await this.command(sessionId, 'stop', { expectedForegroundExecutionId });
    if (stopped.status === 'noop') throw new Error('ZCode did not confirm the stop.');
    return 'The step started before removal and was stopped.';
  }
  async upload(sessionId, part) {
    let bytes, mime, fileName;
    if (part.type === 'image') {
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(part.url || '');
      if (!match || match[2].length > Math.ceil(20 * 1024 * 1024 / 3) * 4) throw new Error('Attach a PNG, JPEG, WebP or GIF image under 20 MB.');
      mime = match[1]; bytes = Buffer.from(match[2], 'base64'); fileName = 'image.' + mime.split('/')[1];
    } else {
      if (!path.isAbsolute(part.path || '')) throw new Error('Use an absolute image path.');
      const stat = await fs.promises.stat(part.path);
      if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new Error('Image exceeds 20 MB.');
      const extension = path.extname(part.path).toLowerCase(); mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[extension];
      if (!mime) throw new Error('Unsupported image type.');
      bytes = await fs.promises.readFile(part.path); fileName = path.basename(part.path);
    }
    if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error('Image must be between 1 byte and 20 MB.');
    const uploadId = randomUUID(), connectionId = this.owner.clientId, chunkSize = 512 * 1024, totalChunks = Math.ceil(bytes.length / chunkSize);
    const params = { workspace: this.workspace, connectionId, uploadId, sessionId, fileName, mime, totalBytes: bytes.length, totalChunks, checksum: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
    try {
      const begin = await this.request('v4/attachment/begin', params);
      let ref = begin.ref;
      if (begin.state !== 'committed') {
        for (let index = begin.nextChunkIndex || 0; index < totalChunks; index++) await this.request('v4/attachment/chunk', { connectionId, uploadId, sessionId, chunkIndex: index, dataBase64: bytes.subarray(index * chunkSize, (index + 1) * chunkSize).toString('base64') });
        ref = (await this.request('v4/attachment/commit', { connectionId, uploadId, sessionId })).ref;
      }
      if (typeof ref !== 'string' || !ref) throw new Error('ZCode did not return an attachment reference.');
      return { ref, fileName, mime, bytes: bytes.length };
    } catch (error) { await this.request('v4/attachment/abort', { connectionId, uploadId, sessionId }, 5000).catch(() => {}); throw error; }
  }
  fail(error) {
    if (this.closed) return;
    this.close(); this.emit('failure', error);
  }
  close() {
    if (this.closed) return;
    this.closed = true; const child = this.child; this.child = null;
    if (child) { child.stdin.end(); child.kill(); }
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('ZCode disconnected.')); }
    this.pending.clear(); this.fragments.clear(); this.emit('closed');
  }
}

class ZCodeConnection extends EventEmitter {
  constructor(spawnProcess = spawn) {
    super(); this.spawnProcess = spawnProcess; this.runtimes = new Map(); this.targets = new Map(); this.requests = new Map(); this.sequence = 0; this.receivedSequence = 0; this.ready = false;
    this.rowSequences = new WeakMap();
    this.threadList = new ThreadList();
  }
  async connect(value) {
    const options = connectionOptions(value);
    if (options.mode !== 'local') throw new Error('ZCode currently supports local workspaces. Disable ZCode before connecting over SSH.');
    this.disconnect(); this.options = options; this.clientId = randomUUID(); this.session = {};
    const session = this.session;
    await this.runtime(options.localCwd);
    if (session !== this.session) throw new Error('ZCode connection changed.');
    this.ready = true; return { connected: true };
  }
  async runtime(cwd) {
    if (!path.isAbsolute(cwd) || cwd.includes('\0')) throw new Error('Use an absolute ZCode workspace folder.');
    cwd = fs.realpathSync(cwd);
    let entry = this.runtimes.get(cwd);
    if (!entry) {
      const runtime = new WorkspaceRuntime(this, cwd);
      entry = { runtime }; this.runtimes.set(cwd, entry);
      runtime.on('failure', error => {
        if (this.runtimes.get(cwd)?.runtime !== runtime) return;
        this.runtimes.delete(cwd);
        for (const slot of runtime.topics.values()) if (slot.state?.sessionId) {
          const id = threadId(cwd, slot.state.sessionId);
          this.notify('thread/historyChanged', { threadId: id });
          this.notify('error', { threadId: id, message: error.message });
          this.notify('thread/status/changed', { threadId: id, status: { type: 'idle' } });
        }
        for (const [id, request] of this.requests) if (request.runtime === runtime) { this.requests.delete(id); this.notify('serverRequest/resolved', { requestId: id }); }
        if (![...this.runtimes.values()].some(entry => entry.runtime.started && !entry.runtime.closed)) {
          this.ready = false; this.emit('notification', { method: 'connection/closed', params: { message: error.message } });
        }
      });
      entry.loading = runtime.start().then(value => { runtime.started = true; return value; }).catch(error => { if (this.runtimes.get(cwd) === entry) this.runtimes.delete(cwd); runtime.close(); throw error; });
    }
    return entry.loading;
  }
  async target(id) {
    if (this.targets.has(id)) return this.targets.get(id);
    const match = /^z:([0-9a-f]{24}):(.+)$/.exec(id || '');
    if (!match) throw new Error('Invalid ZCode conversation identity.');
    const cwd = [...this.runtimes.keys()].find(cwd => namespace(cwd) === match[1]);
    if (cwd) return { cwd, sessionId: match[2] };
    const runtime = await this.runtime(this.options.localCwd);
    const { sessions } = await runtime.request('session/list', { sessionIds: [match[2]], limit: 10000 });
    for (const session of sessions) this.summary(runtime, session);
    if (!this.targets.has(id)) throw new Error('ZCode conversation workspace is unavailable.');
    return this.targets.get(id);
  }
  notify(method, params, id) { this.emit('notification', { method, params, ...(id !== undefined ? { id } : {}), receivedSequence: ++this.receivedSequence }); }
  summary(runtime, session, folders = new Map()) {
    const folder = session.workspace?.workspacePath || runtime.cwd;
    let cwd = folders.get(folder);
    if (!cwd) {
      cwd = folder;
      try { cwd = fs.realpathSync(cwd); } catch {}
      folders.set(folder, cwd);
    }
    const id = canonicalThreadId(cwd, session.sessionId);
    const slot = this.runtimes.get(cwd)?.runtime.topics.get('conversation/' + session.sessionId);
    const current = slot?.state;
    this.targets.set(id, { cwd, sessionId: session.sessionId });
    const model = session.model?.modelId ? modelId(session.model.providerId, session.model.modelId) : undefined;
    const meta = current?.meta?.title ? current.meta : session.meta || session;
    const name = savedTitle(meta);
    const rows = current?.rows || session.rows;
    let preview = '', needsTitlePrompt = false;
    if (!name) {
      if (!rows) preview = meta.title || '';
      else if (rows.window[0]?.rowId === rows.firstRowId) preview = titlePrompt(firstPromptRow(rows.window));
      else if (slot?.opening && slot.opening.epoch === current.logEpoch && slot.opening.firstRowId === rows.firstRowId) preview = slot.opening.text;
      else if (Number.isSafeInteger(rows.firstRowId)) {
        preview = meta.title || '';
        needsTitlePrompt = true;
      }
    }
    return { id, name, preview, ...(needsTitlePrompt && { needsTitlePrompt }), cwd, model, createdAt: Math.floor((session.createdAt || Date.now()) / 1000), updatedAt: Math.floor((session.updatedAt || session.lastActivityAt || Date.now()) / 1000), status: { type: activePhase(current?.control.phase || session.phase || session.status) ? 'active' : 'idle' }, source: 'zcode' };
  }
  async list(params) {
    const session = this.session, current = () => this.ready && this.session === session;
    return this.threadList.list(params, async ({ search, sort, direction }) => {
      const runtime = await this.runtime(this.options.localCwd), result = await runtime.request('session/list', { limit: 10000 });
      if (!current() || runtime.closed) throw new Error('ZCode connection changed.');
      const folders = new Map();
      const archived = params.archived && new Set(params.archivedIds);
      const data = result.sessions.map(entry => this.summary(runtime, entry, folders))
        .filter(thread => !archived || archived.has(thread.id))
        .filter(thread => !search || (thread.name + thread.preview).toLowerCase().includes(search) || matchesTitleText(rawThreadTitle(thread), search));
      return data.sort((a, b) => direction * (a[sort] - b[sort]));
    }, current);
  }
  thread(runtime, snapshot) {
    const summary = this.summary(runtime, { ...snapshot, title: snapshot.meta?.title, phase: snapshot.control.phase });
    return { ...summary, model: snapshot.config?.model ? modelId(snapshot.config.provider, snapshot.config.model) : undefined, reasoningEffort: snapshot.config?.thought, historyMode: 'paginated', compacting: snapshot.control.activeWorks?.some(work => work.kind === 'compact') === true };
  }
  turns(id, rows, historySequence, historyEpoch, itemsView) {
    const turns = new Map();
    for (const row of rows) {
      const key = rowTurnKey(row);
      if (!turns.has(key)) turns.set(key, { id: turnId(id, key), status: 'completed', statusKnown: false, items: [] });
      const turn = turns.get(key);
      turn.historyEndRowId = row.rowId;
      if (row.sourceCommandId && (row.kind === 'turnHeader' || row.kind === 'userInput' && !turn.sourceCommandId)) turn.sourceCommandId = row.sourceCommandId;
      if (row.kind === 'turnHeader') { turn.status = turnStatus(row.state); delete turn.statusKnown; turn.startedAtMs = row.startedAt; turn.completedAtMs = row.endedAt; }
      else if (itemsView !== 'notLoaded') {
        const item = mapItem(id, row);
        if (item) turn.items.push({ ...item, historySequence, historyEpoch,
          ...(row.kind === 'userInput' && row.sourceCommandId && { sourceCommandId: row.sourceCommandId }) });
      }
    }
    return [...turns.values()];
  }
  project(runtime, state, previous, snapshot = false) {
    const id = canonicalThreadId(runtime.cwd, state.sessionId), beforeRows = new Map((previous?.rows.window || []).map(row => [row.rowId, row]));
    const historySequence = state.seq, historyEpoch = state.logEpoch;
    if (previous && (snapshot || previous.logEpoch !== historyEpoch)) this.notify('thread/historyChanged', { threadId: id });
    let prompts, workContinues;
    for (const row of state.rows.window) {
      const before = beforeRows.get(row.rowId);
      if (before === row) continue;
      const key = turnId(id, rowTurnKey(row));
      if (row.kind === 'turnHeader') {
        if (row.sourceCommandId && runtime.reviews.get(state.sessionId)?.commandId === row.sourceCommandId && terminalTurn(row.state)) runtime.reviews.delete(state.sessionId);
        if (before?.state === 'running' && row.sourceCommandId && row.sourceCommandId !== before.sourceCommandId) {
          this.notify('turn/commandUpdated', { threadId: id, turn: { id: key, historyEpoch, sourceCommandId: row.sourceCommandId } });
        }
        if ((!before || before.state !== row.state) && (previous || row.state === 'running')) {
          const status = turnStatus(row.state);
          const stopped = status === 'interrupted' || status === 'failed';
          if (stopped || !row.sourceCommandId) prompts ||= indexPrompts(state.rows.window);
          const sourceCommandId = row.sourceCommandId || prompts.byTurn.get(rowTurnKey(row));
          // The terminal header can arrive in the same frame as the first user row.
          const prompt = stopped && prompts.byCommand.get(sourceCommandId);
          if (status === 'completed') workContinues ??= Boolean(state.queue?.autoDrain && state.queue.items?.length) ||
            state.rows.window.some(item => item.kind === 'turnHeader' && item.state === 'running');
          this.notify(row.state === 'running' ? 'turn/started' : 'turn/completed', { threadId: id, ...(status === 'completed' && { workContinues }),
            turn: { id: key, status, historyEpoch, ...(sourceCommandId && { sourceCommandId }),
            ...(prompt && { items: [mapItem(id, prompt)] }), ...(row.state === 'failed' && state.control.lastError ? { error: { message: state.control.lastError.message } } : {}) } });
        }
        continue;
      }
      const baseSequence = before && (this.rowSequences.get(before) ?? previous?.seq);
      if (previous?.logEpoch === historyEpoch && isDeepStrictEqual(before, row)) {
        this.rowSequences.set(row, baseSequence);
        continue;
      }
      this.rowSequences.set(row, historySequence);
      if (!previous) continue;
      const item = mapItem(id, row); if (!item) continue;
      const stream = streamFields[item.type];
      if (stream && before && row.kind === before.kind && row.state === before.state && row.status === before.status &&
          typeof historyEpoch === 'string' && previous.logEpoch === historyEpoch && Number.isSafeInteger(baseSequence) && historySequence > previous.seq) {
        const old = mapItem(id, before), { field, method } = stream;
        const reasoning = field === 'summary';
        const beforeText = reasoning ? old?.summary?.[0] : old?.[field];
        const text = reasoning ? item.summary[0] : item[field];
        if (typeof beforeText === 'string' && typeof text === 'string' && text.length > beforeText.length && text.startsWith(beforeText) &&
            isDeepStrictEqual({ ...item, [field]: old[field] }, old)) {
          this.notify(method, { threadId: id, turnId: key, itemId: item.id, ...(reasoning && { summaryIndex: 0 }),
            offset: beforeText.length, delta: text.slice(beforeText.length), baseSequence, previousSequence: previous.seq, historySequence, historyEpoch });
          continue;
        }
      }
      this.notify((item.type === 'contextCompaction' ? item.status === 'inProgress' : !before) ? 'item/started' : 'item/completed', { threadId: id, turnId: key,
        ...(!before && row.kind === 'userInput' && !savedTitle(state.meta) && state.rows.window[0]?.rowId === state.rows.firstRowId &&
          firstPromptRow(state.rows.window) === row && { firstPrompt: true }),
        ...(row.kind === 'userInput' && row.sourceCommandId && { sourceCommandId: row.sourceCommandId }), item: { ...item, historySequence, historyEpoch } });
    }
    const name = savedTitle(state.meta);
    if (name && savedTitle(previous?.meta) !== name) this.notify('thread/name/updated', { threadId: id, threadName: name });
    const phase = state.control.phase;
    if (previous && previous.control.phase !== phase) this.notify('thread/status/changed', { threadId: id, status: { type: activePhase(phase) ? 'active' : 'idle' } });
    const usage = state.usage?.contextWindow, cumulative = state.usage?.cumulative;
    if (usage && changed(previous?.usage?.contextWindow, usage) || cumulative && changed(previous?.usage?.cumulative, cumulative)) {
      const total = cumulative && tokenTotals(cumulative.inputTokens, cumulative.outputTokens, cumulative.cacheReadTokens, cumulative.totalTokens);
      this.notify('thread/tokenUsage/updated', { threadId: id, tokenUsage: { ...(usage && { modelContextWindow: usage.maxTokens, last: { totalTokens: usage.usedTokens } }), ...(total && { total }) } });
    }
    const pending = new Set();
    for (const interaction of state.pendingInteractions || []) {
      const requestId = id + ':interaction:' + interaction.interactionId; pending.add(requestId);
      if (this.requests.has(requestId)) continue;
      const native = interaction.payload;
      const request = { runtime, state, interaction, threadId: id }; this.requests.set(requestId, request);
      const header = state.rows.window.filter(row => row.kind === 'turnHeader').at(-1);
      const params = { threadId: id, turnId: header ? turnId(id, header.turnId ?? header.productTurnId ?? header.rowId) : null, itemId: rowId(id, { rowId: interaction.anchorRowId }) };
      if (native.kind === 'userInput') {
        if (native.schema && !native.questions?.length) {
          request.structured = true;
          this.notify('mcpServer/elicitation/request', { ...params, message: native.prompt, requestedSchema: native.schema }, requestId); continue;
        }
        request.questions = native.questions?.length ? native.questions : [{ question: native.prompt, header: 'Question', options: (native.options || []).map(option => ({ label: option.label, value: option.optionId })) }];
        this.notify('item/tool/requestUserInput', { ...params, questions: request.questions.map((question, index) => ({
          id: String(index), header: question.header, question: question.question, isSecret: native.sensitive === true,
          multiSelect: question.multiSelect === true, options: (question.options || []).map(option => ({ label: option.label, description: option.description || '' }))
        })) }, requestId);
      } else if (native.kind === 'permission') {
        if (runtime.reviews.has(state.sessionId)) {
          this.rejectRequest(requestId).catch(error => this.notify('error', { threadId: id, message: `Could not decline an approval during read-only review: ${error.message}` }));
          continue;
        }
        let command = native.toolName;
        if (native.toolName === 'Bash') {
          const proposedCommand = native.detail?.command;
          command = typeof proposedCommand === 'string' && proposedCommand.trim() ? proposedCommand : 'Bash command unavailable';
        }
        this.notify('item/commandExecution/requestApproval', { ...params, command, reason: native.summary, availableDecisions: ['accept', 'decline'] }, requestId);
      } else this.notify('error', { threadId: id, message: `ZCode requested an unsupported interaction: ${interaction.kind}` });
    }
    for (const [requestId, request] of this.requests) if (request.threadId === id && !pending.has(requestId)) { this.requests.delete(requestId); this.notify('serverRequest/resolved', { requestId }); }
    if (changed(previous?.queue, state.queue)) this.notify('provider/queue/updated', { threadId: id, queue: state.queue });
  }
  async call(method, params = {}, timeout) {
    const requestId = ++this.sequence;
    this.emit('rpc', { phase: 'started', requestId, method, threadId: params.threadId });
    let result;
    try { result = await this.operation(method, params, timeout); return result; }
    finally { this.emit('rpc', { phase: 'finished', requestId, method, threadId: params.threadId, result }); }
  }
  async operation(method, params) {
    if (!this.ready) throw new Error('Connect to ZCode first.');
    if (!zcodeMethods.includes(method)) throw new Error(`ZCode does not support ${method}.`);
    if (method === 'skills/list') {
      const target = params.threadId ? await this.target(params.threadId) : null;
      const cwds = target ? [target.cwd] : params.cwds?.length ? params.cwds : [this.options.localCwd];
      const data = await Promise.all(cwds.map(async cwd => {
        const runtime = await this.runtime(cwd || this.options.localCwd);
        if (target) await runtime.subscribe('conversation/' + target.sessionId);
        return { cwd: runtime.cwd, skills: await runtime.skills(target?.sessionId) };
      }));
      return { data };
    }
    if (method === 'mcpServerStatus/list') {
      const cwd = params.threadId ? (await this.target(params.threadId)).cwd : params.cwd || this.options.localCwd;
      const runtime = await this.runtime(cwd);
      const result = await runtime.request('mcp/list', { workspace: runtime.workspace, mode: 'connect' });
      return { data: Object.entries(result.statuses).map(([name, status]) => ({ name, status: status.status, toolCount: status.toolCount })), nextCursor: null };
    }
    if (method.startsWith('account/')) {
      const runtime = await this.runtime(this.options.localCwd);
      const modelSelection = params.model ? this.selection(params.model) : null;
      if (method.startsWith('account/rateLimitResetCredit/')) {
        const prepareOnly = method === 'account/rateLimitResetCredit/prepare';
        return runtime.request('remote-codex/use-reset', { modelSelection, creditId: params.creditId, idempotencyKey: params.idempotencyKey,
          windowEnd: params.windowEnd, ticket: params.ticket, ...(prepareOnly && { prepareOnly }) });
      }
      if (method === 'account/read') return runtime.request('remote-codex/account', { modelSelection });
      return runtime.request('remote-codex/usage', { modelSelection, includeResets: params.excludeResetCreditDetails === false });
    }
    if (method === 'model/list' || method === 'collaborationMode/list') {
      const runtime = await this.runtime(this.options.localCwd), catalog = await runtime.request('remote-codex/catalog', {});
      if (method === 'collaborationMode/list') return { data: [{ mode: 'default', name: 'Default' }, { mode: 'plan', name: 'Plan' }], nextCursor: null };
      return { data: catalog.models.map(model => ({ model: modelId(model.providerId, model.modelId), displayName: `${model.modelId} · ${model.providerName || model.providerId}`, isDefault: catalog.defaultModelSelection?.providerId === model.providerId && catalog.defaultModelSelection?.modelId === model.modelId, supportedReasoningEfforts: (model.reasoningLevels || []).map(reasoningEffort => ({ reasoningEffort })) })), nextCursor: null };
    }
    if (method === 'thread/list') {
      return this.list(params);
    }
    if (method === 'thread/start') {
      if (params.sandbox === 'read-only') throw new Error('ZCode does not provide a read-only filesystem sandbox. Choose Ask before changes.');
      const runtime = await this.runtime(params.cwd || this.options.localCwd), sessionId = randomUUID();
      const selection = params.model ? this.selection(params.model, params.reasoningEffort) : undefined;
      await runtime.command(null, 'createSession', { workspaceId: runtime.cwd, sessionId, config: { ...(selection ? { modelSelection: selection } : {}), mode: params.sandbox === 'danger-full-access' ? 'yolo' : 'build', followupMode: 'queue' } });
      runtime.shortcutSessions?.set(sessionId, true);
      const slot = await runtime.subscribe('conversation/' + sessionId);
      return { thread: this.thread(runtime, slot.state) };
    }
    if (method === 'fs/readDirectory') {
      const dir = params.path || params.directory || this.options.localCwd;
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      return { entries: entries.map(entry => ({ fileName: entry.name, isDirectory: entry.isDirectory(), path: path.join(dir, entry.name) })) };
    }
    if (method === 'fs/readFile') {
      const stat = await fs.promises.stat(params.path);
      if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new Error('File exceeds 20 MB.');
      return { dataBase64: (await fs.promises.readFile(params.path)).toString('base64') };
    }
    const target = await this.target(params.threadId), runtime = await this.runtime(target.cwd);
    const retryShortcuts = ['thread/resume', 'turn/start', 'review/start', 'thread/edit'].includes(method);
    const slot = await runtime.subscribe('conversation/' + target.sessionId, false, retryShortcuts);
    if (method === 'thread/read' || method === 'thread/resume') {
      const { rows, meta, logEpoch } = slot.state, { firstRowId } = rows;
      // Long snapshots contain only the tail. Never title a chat from a follow-up.
      if (method === 'thread/read' && params.loadTitlePrompt && !savedTitle(meta) && Number.isSafeInteger(firstRowId) && rows.window[0]?.rowId !== firstRowId &&
          (slot.opening?.epoch !== logEpoch || slot.opening?.firstRowId !== firstRowId)) {
        const page = await runtime.request('v4/conversation/rowsRange', { workspace: runtime.workspace, sessionId: target.sessionId,
          clientMode: 'desktop-continuous', beforeRowId: firstRowId + 8, limit: 8 }, 1500).catch(() => null);
        if (page?.atLogEpoch === logEpoch && page?.rows?.[0]?.rowId === firstRowId) {
          const row = firstPromptRow(page.rows);
          if (row) slot.opening = { epoch: logEpoch, firstRowId, text: titlePrompt(row) };
        }
      }
      const thread = this.thread(runtime, slot.state);
      thread.historyEpoch = slot.state.logEpoch;
      // Sync may replace the display preview after this read.
      return { thread, titlePrompt: thread.needsTitlePrompt ? '' : thread.preview, queuedMessageCount: slot.state.queue?.items?.length || 0 };
    }
    if (method === 'thread/tokenUsage/read') {
      const usage = slot.state.usage?.cumulative;
      return { total: usage ? tokenTotals(usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.totalTokens) : null };
    }
    if (method === 'thread/turns/list') {
      const result = await runtime.request('v4/conversation/rowsRange', { workspace: runtime.workspace, sessionId: target.sessionId, clientMode: 'desktop-continuous', ...(params.cursor ? { beforeRowId: Number(params.cursor) } : {}), limit: 200 });
      const turns = this.turns(params.threadId, result.rows, result.atSeq, result.atLogEpoch, params.itemsView).reverse();
      const newest = slot.state.rows.window.at(-1), latest = turns[0];
      const work = slot.state.control.activeWorks?.find(work => ['primaryTurn', 'goalContinuation'].includes(work.kind));
      if (!params.cursor && slot.state.control.phase === 'running' && work && newest?.createdAt >= work.startedAt && latest?.id === turnId(params.threadId, newest.turnId ?? newest.productTurnId ?? newest.rowId) && latest.statusKnown === false) {
        latest.status = 'inProgress'; delete latest.statusKnown;
        latest.startedAtMs = work.startedAt;
      }
      const data = Number.isSafeInteger(params.limit) && params.limit > 0 ? turns.slice(0, params.limit) : turns;
      const truncated = data.length < turns.length;
      const firstRow = truncated
        ? result.rows.find(row => turnId(params.threadId, row.turnId ?? row.productTurnId ?? row.rowId) === data.at(-1).id)
        : result.rows[0];
      if (!truncated && result.hasMore && firstRow && firstRow.kind !== 'turnHeader') data.at(-1).historyStartRowId = firstRow.rowId;
      return { data, historyEpoch: result.atLogEpoch, nextCursor: firstRow && (truncated || result.hasMore) ? String(firstRow.rowId) : null, receivedSequence: this.receivedSequence };
    }
    if (method === 'thread/items/read') {
      if (!Array.isArray(params.itemIds) || !params.itemIds.length || params.itemIds.length > 100) throw new Error('Invalid message identities.');
      const data = [];
      for (const itemId of params.itemIds) {
        const number = itemRowNumber(params.threadId, itemId);
        if (number === null) throw new Error('Invalid ZCode message identity.');
        let row = slot.state.rows.window.find(row => row.rowId === number);
        let historySequence = slot.state.seq, historyEpoch = slot.state.logEpoch;
        if (!row) {
          const page = await runtime.request('v4/conversation/rowsRange', { workspace: runtime.workspace, sessionId: target.sessionId, clientMode: 'desktop-continuous', beforeRowId: number + 1, limit: 1 });
          row = page.rows.find(row => row.rowId === number);
          historySequence = page.atSeq; historyEpoch = page.atLogEpoch;
        }
        if (!row || turnId(params.threadId, row.turnId ?? row.productTurnId ?? row.rowId) !== params.turnId) continue;
        const item = mapItem(params.threadId, row);
        if (item) data.push({ turnId: params.turnId, item: { ...item, historySequence, historyEpoch } });
      }
      return { data };
    }
    if (method === 'thread/name/set') { await runtime.command(target.sessionId, 'renameSession', { title: params.name }); return {}; }
    if (method === 'thread/compact/start') { await runtime.command(target.sessionId, 'compact', {}); return {}; }
    if (method === 'queue/delete') {
      const item = slot.state.queue?.items.find(item => item.queueItemId === params.queueItemId);
      const review = runtime.reviews.get(target.sessionId);
      const deletingReview = review && item?.sourceCommandId === review.commandId;
      if (deletingReview) review.uncertain = true;
      const ack = await runtime.command(target.sessionId, 'deleteQueueItem', { queueItemId: params.queueItemId });
      if (deletingReview && ack.status === 'accepted' && runtime.reviews.get(target.sessionId) === review) runtime.reviews.delete(target.sessionId);
      return {};
    }
    if (method === 'queue/resume') { await runtime.command(target.sessionId, 'setAutoDrain', { autoDrain: true }); return {}; }
    if (method === 'queue/sendNow') {
      const item = slot.state.queue?.items.find(item => item.queueItemId === params.queueItemId);
      if (!item || item.editLock || item.dispatch && item.dispatch.state !== 'queued') throw new Error('This ZCode message is no longer available to send.');
      if (runtime.reviews.has(target.sessionId)) {
        await runtime.reconcileReview(target.sessionId, slot);
        const review = runtime.reviews.get(target.sessionId);
        if (review && item.sourceCommandId !== review.commandId) throw new Error('Wait for the read-only review to finish before sending another message.');
      }
      const ack = await runtime.command(target.sessionId, 'sendQueuedNow', { queueItemId: item.queueItemId });
      if (ack.status === 'noop') throw new Error('ZCode did not send this queued message.');
      return {};
    }
    if (method === 'turn/interrupt') {
      const rows = slot.state.rows.window, header = rows.findLast(row => row.kind === 'turnHeader');
      const currentId = header && turnId(params.threadId, rowTurnKey(header));
      const expected = params.expectedRun;
      const executionId = expected ? executionForCommand(slot.state, expected.commandId)
        : slot.state.control.activeWorks?.find(work => work.foregroundExecutionId)?.foregroundExecutionId;
      if (expected) {
        if (!executionId || !expected.historyEpoch || expected.historyEpoch !== slot.state.logEpoch ||
            header?.state !== 'running' || currentId !== params.turnId) return { skipped: true };
        const owner = header.sourceCommandId || indexPrompts(rows).byTurn.get(rowTurnKey(header));
        if (!owner || owner !== expected.commandId) return { skipped: true };
      } else if (params.turnId && header && currentId !== params.turnId) throw new Error('This ZCode turn already finished.');
      try {
        const ack = await runtime.command(target.sessionId, 'stop', executionId ? { expectedForegroundExecutionId: executionId } : {});
        return expected && ack.status === 'noop' ? { skipped: true } : {};
      } catch (error) {
        if (expected && ['rejected', 'stale'].includes(error.nativeStatus)) return { skipped: true };
        throw error;
      }
    }
    if (['turn/start', 'turn/steer', 'thread/edit', 'review/start'].includes(method)) {
      const steering = method === 'turn/steer';
      const editing = method === 'thread/edit';
      const reviewing = method === 'review/start';
      if (runtime.reviews.has(target.sessionId)) {
        await runtime.reconcileReview(target.sessionId, slot);
        if (runtime.reviews.has(target.sessionId)) throw new Error('Wait for the read-only review to finish before sending another message.');
      }
      const requireIdle = () => {
        if (activePhase(slot.state.control.phase) || slot.state.control.activeWorks?.length || slot.state.pendingInteractions?.length || slot.state.pendingCommands?.length) throw new Error('Wait for the running task to finish.');
        if (slot.state.queue?.items?.length) throw new Error('Send or remove native queued messages first.');
      };
      if (reviewing) {
        if (params.target?.type !== 'uncommittedChanges' || params.delivery && params.delivery !== 'inline') throw new Error('ZCode can review uncommitted changes in this conversation.');
        requireIdle();
      }
      let editRow;
      if (editing) {
        requireIdle();
        const targetRowId = itemRowNumber(params.threadId, params.itemId);
        if (targetRowId === null) throw new Error('Reopen the message editor before editing this ZCode message.');
        editRow = slot.state.rows.window.find(row => row.rowId === targetRowId);
        if (!editRow) {
          const page = await runtime.request('v4/conversation/rowsRange', { workspace: runtime.workspace, sessionId: target.sessionId, clientMode: 'desktop-continuous', beforeRowId: targetRowId + 1, limit: 1 });
          editRow = page.rows.find(row => row.rowId === targetRowId);
        }
        if (editRow?.kind === 'userInput' && editRow.text === reviewPrompt) throw new Error('Run /review again to repeat this read-only review.');
        if (editRow?.kind !== 'userInput' || editRow.origin !== 'realUser' || editRow.actions?.canEdit !== true || !editRow.entityId || turnId(params.threadId, editRow.turnId ?? editRow.productTurnId ?? editRow.rowId) !== params.beforeTurnId) throw new Error('ZCode can only edit its latest user message. Reload the conversation and reopen the editor.');
      }
      if (params.sandboxPolicy?.type === 'readOnly') throw new Error('ZCode does not provide a read-only filesystem sandbox. Choose Ask before changes.');
      const input = reviewing ? [] : params.input || [];
      if (input.some(part => !['text', 'image', 'localImage', 'skill'].includes(part.type))) throw new Error('This message contains an unsupported ZCode input.');
      let text = reviewing ? reviewPrompt : input.filter(part => part.type === 'text').map(part => part.text).join('\n');
      const prompt = parseSkillLinks(text);
      const referenced = new Map();
      for (const part of [...prompt.skills, ...input.filter(part => part.type === 'skill')]) {
        if (referenced.has(part.name) && referenced.get(part.name) !== part.path) throw new Error(`More than one ZCode skill is named $${part.name}. Choose one in the slash menu.`);
        referenced.set(part.name, part.path);
      }
      const previous = editing ? new Map(parseSkillLinks(editRow.text).skills.map(skill => [skill.name, skill.path])) : new Map();
      const tokenPattern = previous.size ? editSkillToken : skillToken;
      const nameForToken = token => {
        const trimmed = token.replace(/[.:]+$/, '');
        return previous.has(token) || referenced.has(token) || !previous.has(trimmed) ? token : trimmed;
      };
      const names = new Set([...referenced.keys(), ...Array.from(prompt.plain.matchAll(tokenPattern), match => nameForToken(match[2]))]);
      for (const name of names) if (previous.has(name) && !referenced.has(name)) referenced.set(name, previous.get(name));
      if (names.size) {
        const skills = await runtime.skills(target.sessionId);
        const links = new Map();
        for (const name of names) {
          const matches = skills.filter(skill => skill.enabled && skill.name === name && (!referenced.has(name) || skill.path === referenced.get(name)));
          if (matches.length > 1) throw new Error(`More than one ZCode skill is named $${name}. Choose one in the slash menu.`);
          const skill = matches[0];
          if (!skill) {
            if (referenced.has(name)) throw new Error(`Skill $${name} is unavailable in this ZCode conversation.`);
            continue;
          }
          const targetPath = skill.path.replace(/([\\>])/g, '\\$1');
          links.set(name, `[$${name}](<${targetPath}>)`);
        }
        const rewrite = part => part.replace(tokenPattern, (token, prefix, rawName) => {
          const name = nameForToken(rawName);
          return links.has(name) ? prefix + links.get(name) + rawName.slice(name.length) : token;
        });
        let offset = 0;
        const segments = [];
        for (const mention of prompt.skills) {
          segments.push(rewrite(text.slice(offset, mention.start)), links.get(mention.name));
          offset = mention.end;
        }
        text = segments.join('') + rewrite(text.slice(offset));
      }
      const attachments = [];
      for (const part of input.filter(part => ['image', 'localImage'].includes(part.type))) attachments.push(await runtime.upload(target.sessionId, part));
      const effort = params.collaborationMode?.settings?.reasoning_effort || params.effort;
      const model = params.collaborationMode?.settings?.model || params.model
        || (effort && slot.state.config?.model ? modelId(slot.state.config.provider, slot.state.config.model) : undefined);
      const selection = model ? this.selection(model, effort) : undefined;
      if (runtime.reviews.has(target.sessionId)) throw new Error('Wait for the read-only review to finish before sending another message.');
      const workflowStep = method === 'turn/start' && params.workflowStep === true;
      if (editing || workflowStep) requireIdle();
      let ack;
      const review = reviewing ? { commandId: randomUUID(), uncertain: false } : null;
      if (review) runtime.reviews.set(target.sessionId, review);
      try {
        ack = await runtime.command(target.sessionId, editing ? 'editUserQuery' : 'sendText', {
          ...(editing ? { target: { rowId: editRow.rowId, entityId: editRow.entityId }, newText: text, workspaceMode: 'preserve' } : { text }),
          ...(attachments.length ? { attachments } : {}), ...(selection ? { modelSelection: selection } : {}),
          ...(steering ? { requestedDelivery: 'guide' } : {
            planEnabled: reviewing || params.collaborationMode?.mode === 'plan',
            mode: !reviewing && params.sandboxPolicy?.type === 'dangerFullAccess' ? 'yolo' : 'build'
          }),
          ...(reviewing ? { toolDisallowlist: reviewDisabledTools } : {})
        }, review?.commandId ?? params.commandId);
      } catch (error) {
        if (review && runtime.reviews.get(target.sessionId) === review) {
          if (['rejected', 'stale'].includes(error.nativeStatus)) runtime.reviews.delete(target.sessionId);
          else review.uncertain = true;
        }
        if (editing && !['rejected', 'stale'].includes(error.nativeStatus)) throw unconfirmedEdit(error);
        throw error;
      }
      if (steering && ack.status === 'noop') throw new Error('ZCode did not accept the steering message.');
      if (review && ack.status === 'noop') {
        if (runtime.reviews.get(target.sessionId) === review) runtime.reviews.delete(target.sessionId);
        throw new Error('ZCode did not start the review.');
      }
      if (editing) {
        if (ack.result?.disposition === 'blocked') throw new Error(ack.result.reasonCode || 'ZCode blocked this edit.');
        if (ack.result?.type !== 'editUserQuery' || ack.result.disposition !== 'rewind' || ack.result.sessionId !== target.sessionId) throw unconfirmedEdit(new Error('ZCode did not confirm an edit in this conversation.'));
      }
      if (ack.result?.delivery === 'queue' || ack.result?.delivery === 'guide') {
        if (!workflowStep) return { ...(editing ? { thread: this.thread(runtime, slot.state) } : {}), turn: { id: ack.commandId, status: 'queued' } };
        // Workflows cannot leave an unattended step in the native queue.
        let result;
        try { result = await runtime.cancelQueuedStep(target.sessionId, slot, ack.commandId); }
        catch (error) {
          const message = 'Could not confirm cancellation of the ZCode workflow step. Check the queue and conversation. ' + error.message;
          this.notify('error', { threadId: params.threadId, message });
          throw new Error(message);
        }
        throw new Error('ZCode unexpectedly queued the workflow step. ' + result);
      }
      const queuedEdit = () => editing && slot.state.queue?.items?.some(item => item.sourceCommandId === ack.commandId);
      try { await runtime.wait(() => slot.state.rows.window.some(row => row.sourceCommandId === ack.commandId) || queuedEdit()); }
      catch (error) { if (review) review.uncertain = true; if (editing) throw unconfirmedEdit(error); throw error; }
      if (queuedEdit()) return { thread: this.thread(runtime, slot.state), turn: { id: ack.commandId, status: 'queued' } };
      const row = slot.state.rows.window.find(row => row.sourceCommandId === ack.commandId);
      const key = row.turnId ?? row.productTurnId ?? row.rowId;
      const header = slot.state.rows.window.find(row => row.kind === 'turnHeader' && String(row.turnId ?? row.productTurnId ?? row.rowId) === String(key));
      if (workflowStep && header?.sourceCommandId && header.sourceCommandId !== ack.commandId) throw new Error('ZCode switched to another task. Check the conversation.');
      const turn = { id: turnId(params.threadId, key), status: header ? turnStatus(header.state) : 'inProgress', historyEpoch: slot.state.logEpoch, sourceCommandId: header?.sourceCommandId || ack.commandId };
      const user = method === 'turn/start' && slot.state.rows.window.find(row => row.kind === 'userInput' && row.sourceCommandId === ack.commandId);
      if (user) turn.items = [mapItem(params.threadId, user)];
      if (editing && header?.state === 'failed' && slot.state.control.lastError) turn.error = { message: slot.state.control.lastError.message };
      return { ...(editing && { thread: this.thread(runtime, slot.state) }), turn };
    }
    throw new Error(`ZCode does not support ${method}.`);
  }
  selection(model, effort) {
    const selection = decode(model, 'm:');
    if (!Array.isArray(selection) || selection.length !== 2 || selection.some(value => typeof value !== 'string' || !value)) throw new Error('Invalid ZCode model selection.');
    const metadata = [...this.runtimes.values()].flatMap(entry => entry.runtime.catalog?.models || []).find(model => model.providerId === selection[0] && model.modelId === selection[1]);
    const level = effort || metadata?.defaultReasoningLevel;
    if (effort && metadata?.reasoningLevels && !metadata.reasoningLevels.includes(effort)) throw new Error('This ZCode model does not support the selected reasoning level.');
    return { providerId: selection[0], modelId: selection[1], ...(level ? { options: { reasoningLevel: level } } : {}) };
  }
  async respond(id, result) {
    const request = this.requests.get(id);
    if (!request) throw new Error('This ZCode request is no longer pending.');
    let answer;
    if (request.interaction.kind === 'userInput') {
      if (request.structured) {
        if (!['accept', 'decline', 'cancel'].includes(result.action)) throw new Error('Invalid ZCode interaction response.');
        await request.runtime.command(request.state.sessionId, 'resolveInteraction', { interactionId: request.interaction.interactionId, answer: { action: result.action, ...(result.content ? { content: result.content } : {}) } }); return;
      }
      const answers = {};
      for (const [index, question] of request.questions.entries()) {
        const values = result.answers?.[String(index)]?.answers || [];
        const mapped = values.map(value => question.options?.find(option => option.label === value)?.value ?? value);
        answers[question.question] = question.multiSelect ? mapped : mapped.join('\n');
      }
      answer = { action: 'accept', content: { answers } };
    } else {
      if (result.decision === 'accept' && request.runtime.reviews.has(request.state.sessionId)) throw new Error('Read-only reviews cannot approve tool execution.');
      const kind = result.decision === 'accept' ? 'allowOnce' : 'deny';
      const option = request.interaction.payload.options.find(option => option.kind === kind);
      if (!option) throw new Error('ZCode did not offer this permission decision.');
      answer = { optionId: option.optionId };
    }
    await request.runtime.command(request.state.sessionId, 'resolveInteraction', { interactionId: request.interaction.interactionId, answer });
  }
  async rejectRequest(id) {
    const request = this.requests.get(id);
    if (!request) throw new Error('This ZCode request is no longer pending.');
    if (request.interaction.kind === 'permission') return this.respond(id, { decision: 'decline' });
    await request.runtime.command(request.state.sessionId, 'resolveInteraction', { interactionId: request.interaction.interactionId, answer: { action: 'decline' } });
  }
  releaseIdleWorkspaces() {
    if (!this.ready || this.requests.size) return;
    for (const [cwd, { runtime }] of this.runtimes) {
      if (!runtime.started || runtime.pending.size || runtime.reviews.size) continue;
      const busy = [...runtime.topics].some(([topic, { state, subscribing }]) =>
        subscribing || topic.startsWith('conversation/') && (!idleConversation(state) || state.backgroundWorks?.length || state.goal) ||
        topic.startsWith('sessions-index/') && state?.sessions?.some(session => activePhase(session.phase) || session.hasBackgroundWork));
      if (busy) continue;
      this.runtimes.delete(cwd);
      runtime.close();
    }
  }
  disconnect() {
    this.ready = false; this.session = null;
    for (const entry of this.runtimes.values()) entry.runtime.close();
    this.runtimes.clear(); this.targets.clear(); this.requests.clear(); this.threadList.clear(); this.emit('disconnected');
  }
}

module.exports = { unconfirmedEdit, ZCodeConnection, connectionOptions, zcodeMethods, localLaunch, threadId, modelId };
