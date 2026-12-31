const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const readline = require('node:readline');
const { connectionOptions: machineOptions, executableDirectories, findExecutable, localCliLaunch } = require('./agent-launch.cjs');
const { rawThreadTitle, matchesTitleText } = require('./title-icons.js');
const { readClaudeTokenUsage } = require('./token-usage.cjs');
const { ThreadList } = require('./thread-list.cjs');
const { startRelay, relayed, canRelay } = require('./model-relay.cjs');
const { claudeArguments: macArguments, serverName: macServer, screenNow, screenMark } = require('./mac-tools.cjs');

const methods = ['model/list', 'collaborationMode/list', 'thread/list', 'thread/start', 'thread/read', 'thread/resume', 'thread/name/set', 'thread/archive', 'thread/unarchive', 'thread/turns/list', 'thread/tokenUsage/read', 'turn/start', 'turn/steer', 'turn/interrupt', 'fs/readDirectory', 'fs/readFile', 'skills/list'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxImageBytes = 20 * 1024 * 1024;
const historyCacheLimit = 4;
const historyCacheBytes = 64 * 1024 * 1024;
const peerReadAttempts = 3;
const steeringAckTimeoutMs = 90000;
const steeringResultGraceMs = 10000;
// Waits before Claude Code starts again after it stopped by itself. New progress starts the list from the beginning.
const retryDelaysMs = [2000, 5000, 15000, 60000], restartLimit = 10;
// Claude Code reports a result while these still work, and goes on by itself when one is done. Other tasks, such as a web server in a
// background shell, may never end.
const helperTypes = new Set(['local_agent', 'local_workflow', 'remote_agent']);
const shellWaitMs = 10 * 60000, settleMs = 10000, restMs = 1500, exitMs = 5000, helperShowMs = 2000;
const goOn = 'The app that runs you started you again, because you stopped before you were done. The user’s last message is still open. Go on with it from where you stopped. Do not repeat steps that already worked, and check first when you are not sure.';
const stillOpen = 'The server of the AI failed for a moment, so your last step got no answer. The user’s last message is still open. Go on with it from where you stopped, and do not repeat steps that already worked. Helpers that you started still work and report back by themselves.';
// A busy server sometimes says this for a moment about a model that just answered.
const modelGone = /^There['’]s an issue with the selected model/;
const isReport = event => (event.origin || event.attachment?.origin)?.kind === 'task-notification' || event.attachment?.commandMode === 'task-notification';
const pendingHistorySaves = new Map();
const configDirectory = () => path.join(os.homedir(), '.config', 'remote-codex');
const macPrefix = `mcp__${macServer}__`;
const seconds = ms => Math.floor(ms / 1000);
const timestamp = value => Number.isFinite(Date.parse(value)) ? Date.parse(value) : Date.now();
const textOf = value => typeof value === 'string' ? value : (Array.isArray(value) ? value.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '');
const blocksOf = value => typeof value === 'string' ? [{ type: 'text', text: value }] : Array.isArray(value) ? value.filter(part => typeof part?.type === 'string') : [];

function sessionMetadata(json, threadId) {
  const record = JSON.parse(json);
  if (record?.id !== threadId || typeof record.cwd !== 'string' || 'index' in record || 'loadingIndex' in record ||
      record.turns !== undefined && !Array.isArray(record.turns)) throw new Error('Invalid Claude Code metadata.');
  return record;
}

function connectionOptions(value = {}) {
  const { codexPath, ...options } = machineOptions({ ...value, codexPath: '', executablePath: '' });
  const executablePath = String(value.executablePath || '').trim();
  if (executablePath && (!path.isAbsolute(executablePath) || executablePath.includes('\0'))) throw new Error('Use an absolute path to the Claude Code executable.');
  return { ...options, executablePath };
}

function launch(options, directory) {
  const directories = executableDirectories([path.join(os.homedir(), '.local/bin'), '/usr/local/bin', '/opt/homebrew/bin']);
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const files = options.executablePath ? [options.executablePath] : directories.flatMap(dir => names.map(name => path.join(dir, name)));
  const executable = findExecutable(files);
  if (!executable) throw new Error('Claude Code executable not found. Install Claude Code or set its executable path in Settings.');
  const { command, args, env } = localCliLaunch(executable, directories, 'node_modules/@anthropic-ai/claude-code/cli.js', 'Claude Code');
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  try {
    const file = path.join(directory, 'claude-code.json');
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL']) {
      if (settings[name] === undefined) continue;
      if (typeof settings[name] !== 'string' || !settings[name].trim() || settings[name].includes('\0')) throw new Error('Invalid Claude Code configuration.');
      env[name] = settings[name];
    }
    if (settings.ANTHROPIC_BASE_URL && new URL(settings.ANTHROPIC_BASE_URL).protocol !== 'https:') throw new Error('Use an HTTPS Claude Code gateway.');
    if (settings.ANTHROPIC_AUTH_TOKEN) delete env.ANTHROPIC_API_KEY;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Invalid private Claude Code configuration.');
  }
  return { command, args, env };
}

/** The person watches the Mac and waits, so the AI acts at once instead of thinking about each click first. */
function quick(env) {
  // Models behind a gateway may think unless they are told not to. Anthropic's own models only need the first setting.
  return { ...env, MAX_THINKING_TOKENS: '0', ...(env.ANTHROPIC_BASE_URL && { CLAUDE_CODE_EXTRA_BODY: JSON.stringify({ thinking: { type: 'disabled' } }) }) };
}

function page(data, params, defaultLimit = 50) {
  const offset = params.cursor ? Number(params.cursor) : 0, limit = params.limit ?? defaultLimit;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid Claude Code history page.');
  return { data: data.slice(offset, offset + limit), nextCursor: offset + limit < data.length ? String(offset + limit) : null };
}

function latestHeader(headers) {
  let latest;
  for (const header of headers) if (!latest || header.startedAtMs >= latest.startedAtMs) latest = header;
  return latest;
}

/** What the person wrote. The picture of the Mac that goes along with a spoken order is only for the AI. */
function userContent(content) {
  const blocks = blocksOf(content), screen = blocks.findIndex(part => part.type === 'text' && part.text?.startsWith(screenMark));
  return (screen < 0 ? blocks : blocks.slice(0, screen)).flatMap(part => {
    if (part.type === 'text') return [{ type: 'text', text: part.text }];
    if (part.type === 'image' && part.source?.type === 'base64') return [{ type: 'image', url: 'data:' + part.source.media_type + ';base64,' + part.source.data }];
    return [];
  });
}
async function claudeSkills(cwd, config) {
  const skills = new Map();
  for (const root of [config, path.join(cwd, '.claude')]) {
    const directory = path.join(root, 'skills');
    const entries = await fs.promises.readdir(directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if ((!entry.isDirectory() && !entry.isSymbolicLink()) || !/^[\w.-]+$/.test(entry.name)) continue;
      const file = path.join(directory, entry.name, 'SKILL.md');
      try {
        const stat = await fs.promises.stat(file);
        if (!stat.isFile()) continue;
        const source = stat.size <= 256 * 1024 ? await fs.promises.readFile(file, 'utf8') : '';
        const header = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || '';
        const description = header.match(/^description:[ \t]*(.+)$/m)?.[1]?.trim() || '';
        skills.set(entry.name, { name: entry.name, description, path: file, enabled: true });
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
      }
    }
  }
  return { cwd, skills: [...skills.values()] };
}

function nativeInput(input) {
  const content = input.map(part => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    if (part.type === 'skill') {
      if (typeof part.name !== 'string' || !/^[\w.-]+$/.test(part.name)) throw new Error('Invalid Claude Code skill name.');
      return { type: 'text', text: `Use the Skill tool to invoke /${part.name} for this request.` };
    }
    if (part.type !== 'image') throw new Error('Claude Code does not support this attachment type.');
    const match = /^data:(image\/(?:jpeg|png|gif|webp));base64,([a-zA-Z0-9+/=]+)$/.exec(part.url || '');
    if (!match || match[2].length > Math.ceil(maxImageBytes / 3) * 4) throw new Error('Claude Code requires a supported image of at most 20 MB.');
    return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
  });
  const prompt = userContent(content.filter((_, index) => input[index].type !== 'skill'));
  return { content, prompt };
}
function assistantItem(id, part, at, status = 'completed') {
  const base = { id, startedAtMs: at };
  if (part.type === 'text') return { ...base, type: 'agentMessage', text: part.text || '' };
  if (part.type === 'thinking') return { ...base, type: 'reasoning', summary: [part.thinking || ''] };
  if (part.type !== 'tool_use') return null;
  const input = part.input || {};
  if (part.name === 'Bash') return { ...base, type: 'commandExecution', command: input.command || 'Bash', aggregatedOutput: '', status };
  if (part.name?.startsWith(macPrefix)) return { ...base, type: 'mcpToolCall', server: 'Mac', tool: part.name.slice(macPrefix.length), arguments: input, status };
  return { ...base, type: 'mcpToolCall', server: 'Claude Code', tool: part.name, arguments: input, status };
}
function toolResult(item, part, detail) {
  if (!item) return;
  const output = textOf(part.content), status = part.is_error ? 'failed' : 'completed';
  if (status === 'completed' && ['Edit', 'Write'].includes(item.tool) && typeof detail?.filePath === 'string') {
    const { filePath, structuredPatch } = detail;
    if (Array.isArray(structuredPatch) && structuredPatch.length && structuredPatch.every(hunk => Array.isArray(hunk.lines))) {
      const diff = structuredPatch.map(hunk => `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join('\n')}`).join('\n');
      return { id: item.id, startedAtMs: item.startedAtMs, type: 'fileChange', status, changes: [{ path: filePath, kind: { type: 'update' }, diff }] };
    }
    if (item.tool === 'Write' && detail.type === 'create' && typeof item.arguments?.content === 'string') {
      return { id: item.id, startedAtMs: item.startedAtMs, type: 'fileChange', status, changes: [{ path: filePath, kind: { type: 'add' }, diff: item.arguments.content }] };
    }
  }
  return item.type === 'commandExecution' ? { ...item, aggregatedOutput: output, status, exitCode: part.is_error ? 1 : 0 }
    // The person already watches the Mac, so its pictures are not sent to the phone or saved a second time.
    : { ...item, result: { content: blocksOf(part.content).filter(block => item.server !== 'Mac' || block.type === 'text') }, status };
}

async function mentions(file, text) {
  let rest = '';
  for await (const chunk of fs.createReadStream(file, { encoding: 'latin1', highWaterMark: 1 << 20 })) {
    if ((rest + chunk).includes(text)) return true;
    rest = chunk.slice(-text.length);
  }
  return false;
}

async function nativeTurns(file) {
  const turns = [], tools = new Map();
  let turn;
  if (!file) return turns;
  const stream = fs.createReadStream(file);
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event?.uuid || event.isSidechain || isReport(event)) continue;
      const content = blocksOf(event.message?.content), at = timestamp(event.timestamp);
      if (event.type === 'user') {
        for (const part of content.filter(part => part.type === 'tool_result')) {
          const ref = tools.get(part.tool_use_id);
          if (ref) ref.turn.items[ref.index] = toolResult(ref.turn.items[ref.index], part, event.toolUseResult || event.tool_use_result);
        }
        const prompt = userContent(content);
        if (!prompt.length || event.isMeta || event.isCompactSummary || event.isVisibleInTranscriptOnly) continue;
        turn = { id: event.uuid, status: 'completed', items: [{ id: event.uuid, type: 'userMessage', content: prompt, startedAtMs: at }] };
        turns.push(turn);
      } else if (event.type === 'attachment' && event.attachment?.type === 'queued_command' && event.attachment.source_uuid && !event.attachment.isMeta) {
        const id = event.attachment.source_uuid, prompt = userContent(event.attachment.prompt);
        if (prompt.length) {
          turn = { id, status: 'completed', items: [{ id, type: 'userMessage', content: prompt, startedAtMs: at }] };
          turns.push(turn);
        }
      } else if (event.type === 'assistant' && turn) {
        // Claude Code writes this itself when it finds a message without an answer.
        if (event.message?.model === '<synthetic>' && textOf(content) === 'No response requested.') continue;
        content.forEach((part, index) => {
          const item = assistantItem(part.type === 'tool_use' ? part.id : event.uuid + ':' + index, part, at, part.type === 'tool_use' ? 'inProgress' : 'completed');
          if (!item || turn.items.some(entry => entry.id === item.id)) return;
          if (part.type === 'tool_use') tools.set(part.id, { turn, index: turn.items.length });
          turn.items.push(item);
        });
      }
    }
  } finally { lines.close(); stream.destroy(); }
  return turns;
}

function workspace(folder) {
  if (!path.isAbsolute(folder)) throw new Error('Choose an absolute Claude Code workspace.');
  const cwd = fs.realpathSync(folder);
  if (!fs.statSync(cwd).isDirectory()) throw new Error('Choose a valid Claude Code workspace.');
  return cwd;
}

function recoveredTurn(native, saved) {
  if (!native || !['interrupted', 'failed'].includes(saved.status)) return saved;
  const used = new Set();
  const text = item => item.type === 'agentMessage' ? item.text : item.type === 'reasoning' ? item.summary?.join('\n') : undefined;
  const items = native.items.map(item => {
    const nativeText = text(item);
    const match = saved.items.find(entry => {
      if (used.has(entry)) return false;
      if (entry.id === item.id) return true;
      const savedText = text(entry);
      return entry.type === item.type && nativeText && savedText && (nativeText.startsWith(savedText) || savedText.startsWith(nativeText));
    });
    if (!match) return item;
    used.add(match);
    if (match.type === 'userMessage' || (text(match)?.length || 0) > (nativeText?.length || 0) || match.status === 'completed' && item.status === 'inProgress') return match;
    return { ...item, ...(match.helper && { helper: match.helper }), id: match.id, startedAtMs: match.startedAtMs };
  });
  return { ...saved, items: [...items, ...saved.items.filter(item => !used.has(item))] };
}

/** What Claude Code itself said about a failure. It also warns about every model name that it does not know, which is harmless. */
const said = run => run.stderr.split('\n').filter(line => !line.startsWith('[claude-code:unrecognized_model]')).join('\n').trim();
const ended = code => 'It stopped before it was done' + (code ? ` (exit code ${code}).` : '.');
/** Why it is worth trying again, or nothing when the same would happen again, for example after a wrong password. */
function problem(run, code) {
  const { result } = run;
  if (!result) return 'Claude Code stopped before it was done' + (code ? ` (exit code ${code}).` : '.');
  const text = typeof result.result === 'string' ? result.result.trim() : '', status = result.api_error_status;
  if (result.is_error) {
    if (result.subtype === 'error_during_execution') return 'Claude Code stopped before it was done.';
    const passes = text.startsWith('API Error') && (!status || status >= 500 || status === 408 || status === 429) || run.hasAnswered && modelGone.test(text);
    return passes ? text.slice(0, 300) : '';
  }
  // An order for the Mac is often done without a word, and so are commands such as /compact.
  return text || run.isOrder || textOf(run.content).startsWith('/') || run.turn.items.at(-1).type === 'agentMessage' ? '' : 'The AI sent an empty answer.';
}

class ClaudeCodeConnection extends EventEmitter {
  constructor(spawnProcess = spawn, { directory = configDirectory(), macTools = macArguments, macScreen = screenNow, relay = startRelay, retryDelays = retryDelaysMs } = {}) {
    super();
    this.spawnProcess = spawnProcess;
    this.directory = directory;
    this.macTools = macTools;
    this.macScreen = macScreen;
    this.startRelay = relay;
    this.retryDelays = retryDelays;
    this.relay = null;
    this.store = path.join(directory, 'claude-sessions');
    this.sessions = new Map();
    this.native = new Map();
    this.nativeMetadata = new Map();
    this.tokenUsageCache = new Map();
    this.threadList = new ThreadList();
    this.historyCache = new Map();
    this.historyReads = new Map();
    this.runs = new Map();
    this.locks = new Map();
    this.closing = new Map();
    this.peerChecks = new Map();
    this.pendingSaves = new Map();
    this.discoverySequence = 0;
    this.appliedDiscovery = 0;
    this.requests = new Map();
    this.sequence = 0;
    this.receivedSequence = 0;
    this.ready = false;
  }
  async connect(value) {
    this.disconnect();
    this.pendingSaves = pendingHistorySaves.get(this.store) || this.pendingSaves;
    this.options = connectionOptions(value);
    if (this.options.mode !== 'local') throw new Error('Claude Code currently supports local workspaces.');
    const session = this.session = {};
    this.launch = launch(this.options, this.directory);
    this.secrets = [...new Set([this.launch.env.ANTHROPIC_AUTH_TOKEN, this.launch.env.ANTHROPIC_API_KEY].filter(Boolean))];
    try { await promisify(execFile)(this.launch.command, [...this.launch.args, '--version'], { env: this.launch.env, timeout: 10000, windowsHide: true }); }
    catch (error) {
      if (this.session !== session) throw new Error('Claude Code connection changed.');
      throw new Error(this.redact(error.message));
    }
    if (this.session !== session) throw new Error('Claude Code connection changed.');
    this.flushSaves();
    this.sessions.clear();
    fs.mkdirSync(this.store, { recursive: true, mode: 0o700 });
    for (const file of await fs.promises.readdir(this.store)) {
      if (!file.endsWith('.json') || !uuid.test(file.slice(0, -5))) continue;
      const threadId = file.slice(0, -5);
      try {
        let record = sessionMetadata(await fs.promises.readFile(path.join(this.store, file), 'utf8'), threadId);
        if (this.session !== session) throw new Error('Claude Code connection changed.');
        // Migrate the old session snapshot only after every turn is saved separately.
        if (record.turns?.length) this.withWriter(threadId, () => {
          record = this.readMetadata(threadId);
          if (!record.turns?.length) return;
          for (const turn of record.turns) {
            if (!Array.isArray(turn?.items) || !turn.items.length) throw new Error('Invalid Claude Code turn.');
            if (!fs.existsSync(this.turnFile(record.id, turn.id))) this.saveTurn(record.id, turn);
          }
          record.indexStamp = null;
          this.saveMetadata(record);
        });
        delete record.turns;
        this.sessions.set(record.id, record);
      } catch (error) {
        if (this.session !== session) throw new Error('Claude Code connection changed.');
        this.emit('diagnostic', { event: 'claude.session.load.failed', details: { threadId, reason: error.code || 'invalid snapshot' } });
      }
    }
    for (const [id, pending] of this.pendingSaves) { pending.reported = false; this.sessions.set(id, pending.record); }
    await this.discover();
    if (this.session !== session) throw new Error('Claude Code connection changed.');
    this.ready = true;
    this.flushSaves();
  }
  notify(method, params, id) {
    if (!this.ready) return;
    params = this.redact(params);
    this.emit('notification', { method, params, ...(id === undefined ? {} : { id }), receivedSequence: ++this.receivedSequence });
  }
  redact(value) {
    if (typeof value === 'string') {
      for (const secret of this.secrets || []) value = value.replaceAll(secret, '[redacted]');
      return value;
    }
    if (Array.isArray(value)) return value.map(entry => this.redact(entry));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [this.redact(key), this.redact(entry)]));
    return value;
  }
  writeJson(file, value) {
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(this.redact(value)), { mode: 0o600 });
      fs.renameSync(temp, file);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      throw error;
    }
  }
  // SQLite releases the exclusive file lock even if the SSH bridge dies.
  sessionLock(id) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(this.store, id + '.lock'));
    try { db.exec('BEGIN EXCLUSIVE'); return db; }
    catch (error) {
      db.close();
      if (error.errcode === 5) return null;
      throw error;
    }
  }
  releaseSession(id, child) {
    const lock = this.locks.get(id);
    this.locks.delete(id);
    const release = () => {
      try { fs.rmSync(path.join(this.store, id + '.running'), { force: true }); }
      catch (error) { this.emit('diagnostic', { event: 'claude.marker.remove.failed', details: { threadId: id, reason: error.code } }); }
      finally { lock.close(); }
    };
    if (!child || child.exitCode != null || child.signalCode != null) return release();
    // A kill request does not mean the CLI has stopped writing native history.
    const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
    timer.unref();
    this.closing.set(id, new Promise(resolve => {
      const exited = () => {
        child.off('exit', exited);
        child.off('close', exited);
        clearTimeout(timer);
        release();
        this.closing.delete(id);
        resolve();
      };
      child.once('exit', exited);
      child.once('close', exited);
    }));
  }
  peerRunning(id) {
    if (this.locks.has(id) || this.closing.has(id) || !fs.existsSync(path.join(this.store, id + '.lock'))) return false;
    const lock = this.sessionLock(id);
    lock?.close();
    return !lock;
  }
  stopPeerCheck(id) {
    clearInterval(this.peerChecks.get(id)?.timer);
    this.peerChecks.delete(id);
  }
  async pollPeer(id, check) {
    const current = () => this.peerChecks.get(id) === check && !this.locks.has(id) && !this.closing.has(id);
    if (check.reading || !current()) return;
    const report = error => {
      if (!check.reported) this.emit('diagnostic', { event: 'claude.peer.check.failed', details: { threadId: id, reason: error.code } });
      check.reported = true;
    };
    const watchedId = check.turnId || check.pendingTurnId;
    let saved, stamp;
    try {
      if (this.peerRunning(id)) return;
      if (watchedId) {
        stamp = this.indexStamp(id);
        const metadata = this.readMetadata(id);
        const headers = metadata?.turnIndex || [];
        saved = headers.find(turn => turn.id === watchedId);
        if (saved) {
          check.turnId = saved.id;
          saved = latestHeader(headers);
        }
        if (check.turnId && (!saved || saved.status === 'inProgress' || metadata.indexStamp !== stamp)) {
          check.reading = true;
          saved = this.header(await this.readSavedTurn(id, saved?.id || check.turnId));
        }
      }
    } catch (error) {
      if (!current()) return;
      report(error);
      if (stamp === undefined) return;
      saved = null;
    } finally { check.reading = false; }
    if (!current()) return;
    if (watchedId) {
      // Validate both successful and failed reads against the same history before releasing the queue.
      let lock;
      try {
        lock = this.sessionLock(id);
        if (!lock || this.indexStamp(id) !== stamp) { check.retries = 0; return; }
      } catch (error) { return report(error); }
      finally { lock?.close(); }
      // Let the writer retry a pending save before treating the turn as abandoned.
      if ((!saved || saved.status === 'inProgress') && ++check.retries < peerReadAttempts) return;
      if (check.turnId) saved ||= { id: check.turnId, status: 'interrupted' };
    }
    this.stopPeerCheck(id);
    if (saved) {
      // A second task can start and finish between polls. Match its completion to its own start.
      if (saved.id !== check.turnId) this.notify('turn/started', { threadId: id, turn: { id: saved.id, status: 'inProgress', fromPeer: true } });
      // Only a confirmed completion can release queued messages.
      const turn = ['completed', 'failed'].includes(saved.status) ? saved : { id: saved.id, status: 'interrupted' };
      this.notify('turn/completed', { threadId: id, turn, fromPeer: true });
    }
    this.notify('thread/status/changed', { threadId: id, status: { type: 'idle' } });
  }
  observePeer(id, headers) {
    if (!this.peerRunning(id)) return;
    let check = this.peerChecks.get(id);
    if (!check) {
      check = { retries: 0 };
      check.timer = setInterval(() => this.pollPeer(id, check), 1000);
      check.timer.unref();
      this.peerChecks.set(id, check);
    }
    if (!headers) return true;
    let turnId;
    try { turnId = fs.readFileSync(path.join(this.store, id + '.running'), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (headers.some(header => header.id === turnId && header.status === 'inProgress')) {
      if (check.turnId !== turnId) check.retries = 0;
      check.turnId = turnId;
      return turnId;
    }
    // The writer publishes the ID before startup succeeds. Only a saved turn can complete.
    if (!check.turnId && uuid.test(turnId)) check.pendingTurnId = turnId;
    return true;
  }
  withWriter(id, write) {
    if (this.locks.has(id)) return write();
    const lock = this.sessionLock(id);
    if (!lock) throw new Error('This Claude Code conversation is already running on another connection.');
    try { return write(); } finally { lock.close(); }
  }
  readMetadata(id) {
    try { return sessionMetadata(fs.readFileSync(path.join(this.store, id + '.json'), 'utf8'), id); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  refreshMetadata(record) {
    const latest = this.readMetadata(record.id);
    if (!latest) return;
    const { turns, turnIndex, indexStamp, ...fields } = latest;
    Object.assign(record, fields);
    return latest;
  }
  saveMetadata(record) {
    const { turns, index, loadingIndex, ...metadata } = record;
    if (index) {
      metadata.turnIndex = [...index.values()];
      if (this.pendingSaves.get(record.id)?.turns.size) metadata.indexStamp = null;
    }
    // The original Claude adapter requires a turns array to recognize saved metadata.
    this.writeJson(path.join(this.store, record.id + '.json'), { ...metadata, turns: [] });
  }
  turnFile(id, turnId) {
    if (!uuid.test(id) || !uuid.test(turnId)) throw new Error('Invalid Claude Code turn identity.');
    return path.join(this.store, id, turnId + '.json');
  }
  saveTurn(id, turn) {
    const file = this.turnFile(id, turn.id);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.writeJson(file, turn);
  }
  saveIndexedTurn(record, turn) {
    const current = record.indexStamp === this.indexStamp(record.id);
    this.saveTurn(record.id, turn);
    return current ? this.indexStamp(record.id) : null;
  }
  indexStamp(id) {
    try {
      const stat = fs.statSync(path.join(this.store, id));
      return `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    } catch (error) { if (error.code === 'ENOENT') return 'missing'; throw error; }
  }
  header(turn) {
    const steeredIds = turn.items.filter(item => item.type === 'userMessage' && item.id !== turn.id).map(item => item.id);
    return { id: turn.id, status: turn.status, startedAtMs: turn.items[0].startedAtMs, hasReply: turn.items.some(item => item.type !== 'userMessage'), ...(steeredIds.length && { steeredIds }), ...(turn.error ? { error: turn.error } : {}) };
  }
  async readSavedTurn(id, turnId) {
    const turn = JSON.parse(await fs.promises.readFile(this.turnFile(id, turnId), 'utf8'));
    if (turn.id !== turnId || !Array.isArray(turn.items) || !turn.items.length) throw new Error('Invalid saved Claude Code turn.');
    return turn;
  }
  async loadIndex(record, refreshed, readOnly = false) {
    let stamp = this.indexStamp(record.id);
    if (record.index && record.indexStamp === stamp) return record.index;
    const session = this.session;
    if (!record.loadingIndex) record.loadingIndex = (async () => {
      const snapshot = refreshed || (record.indexStamp === stamp ? record : this.readMetadata(record.id));
      let headers = snapshot?.turnIndex;
      const rebuild = snapshot?.indexStamp !== stamp || !Array.isArray(headers) || headers.some(entry => !uuid.test(entry?.id || '') || !Number.isFinite(entry.startedAtMs));
      while (rebuild) {
        let files;
        try { files = await fs.promises.readdir(path.join(this.store, record.id)); }
        catch (error) { if (error.code === 'ENOENT') files = []; else throw error; }
        const ids = files.filter(file => file.endsWith('.json') && uuid.test(file.slice(0, -5))).map(file => file.slice(0, -5));
        headers = [];
        for (let offset = 0; offset < ids.length; offset += 32) {
          const turns = await Promise.all(ids.slice(offset, offset + 32).map(id => this.readSavedTurn(record.id, id)));
          headers.push(...turns.map(turn => this.header(turn)));
        }
        const updated = this.indexStamp(record.id);
        if (updated === stamp || this.session !== session) break;
        stamp = updated;
      }
      if (this.session !== session) throw new Error('Claude Code connection changed.');
      record.indexStamp = stamp;
      delete record.turnIndex;
      record.index = new Map(headers.map(entry => [entry.id, entry]));
      record.turns ||= new Map();
      for (const turn of record.turns.values()) record.index.set(turn.id, this.header(turn));
      if (rebuild && !readOnly && this.sessions.get(record.id) === record && !this.pendingSaves.has(record.id)) {
        // A peer may have renamed or archived the chat during the scan.
        try {
          this.withWriter(record.id, () => {
            const latest = this.refreshMetadata(record);
            if (latest && !latest.turns?.length && !record.archived) this.saveMetadata(record);
          });
        } catch (error) {
          this.emit('diagnostic', { event: 'claude.index.save.failed', details: { threadId: record.id, reason: error.code || 'invalid snapshot' } });
        }
      }
      return record.index;
    })().finally(() => { delete record.loadingIndex; });
    return record.loadingIndex;
  }
  persist(record, turn) {
    let pending = this.pendingSaves.get(record.id);
    if (!pending) {
      this.pendingSaves.set(record.id, pending = { record, turns: new Map(), changed: new Set() });
      pendingHistorySaves.set(this.store, this.pendingSaves);
    }
    if (turn) {
      this.sessions.set(record.id, record);
      record.index.set(turn.id, this.header(turn));
      record.turns.set(turn.id, turn);
      pending.turns.set(turn.id, this.redact(turn));
      pending.changed.add(turn.id);
    }
    this.flushSaves(record.id);
  }
  flushSaves(id) {
    for (const [threadId, pending] of this.pendingSaves) {
      if (id && threadId !== id) continue;
      let failure;
      try {
        this.withWriter(threadId, () => {
          if (!this.locks.has(threadId)) {
            const { record, changed } = pending;
            const { updatedAt, nativeHistory } = record;
            const latest = this.refreshMetadata(record);
            if (latest) {
              record.updatedAt = Math.max(updatedAt || 0, latest.updatedAt || 0);
              record.nativeHistory ||= nativeHistory;
              for (const header of latest.turnIndex || []) {
                if (!changed.has(header.id)) record.index.set(header.id, header);
              }
            }
          }
          for (const [turnId, turn] of pending.turns) {
            try {
              pending.record.indexStamp = this.saveIndexedTurn(pending.record, turn);
              pending.turns.delete(turnId);
              if (turn.status !== 'inProgress') pending.record.turns.delete(turnId);
            } catch (error) { failure ||= error; }
          }
          this.saveMetadata(pending.record);
        });
      } catch (error) { failure ||= error; }
      if (!failure) this.pendingSaves.delete(threadId);
      else if (!pending.reported) {
        pending.reported = true;
        this.notify('error', { threadId, willRetry: true, error: { message: 'Could not save Claude Code conversation history. Retrying: ' + failure.message } });
      }
    }
    if (this.pendingSaves.size && this.ready && !this.saveRetry) {
      this.saveRetry = setTimeout(() => { this.saveRetry = null; this.flushSaves(); }, 1000);
      this.saveRetry.unref();
    }
    if (!this.pendingSaves.size) {
      if (pendingHistorySaves.get(this.store) === this.pendingSaves) pendingHistorySaves.delete(this.store);
      clearTimeout(this.saveRetry); this.saveRetry = null;
    }
  }
  async discover(threadId) {
    const known = this.native.get(threadId);
    if (known && (await fs.promises.lstat(known.file).catch(() => null))?.isFile()) return this.native;
    const session = this.session, sequence = ++this.discoverySequence;
    const root = path.join(this.launch.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
    let directories;
    try { directories = await fs.promises.readdir(root, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') directories = []; else throw error; }
    const native = new Map(), metadata = new Map();
    for (const directory of directories.filter(entry => entry.isDirectory())) {
      const folder = path.join(root, directory.name);
      const files = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => []);
      for (let offset = 0; offset < files.length; offset += 32) {
        await Promise.all(files.slice(offset, offset + 32).map(async entry => {
          const id = entry.name.slice(0, -6);
          if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !uuid.test(id)) return;
          const file = path.join(folder, entry.name), stat = await fs.promises.stat(file).catch(() => null);
          if (stat && (!native.has(id) || native.get(id).mtime < stat.mtimeMs)) {
            native.set(id, { file, mtime: stat.mtimeMs, createdAt: stat.birthtimeMs });
          }
        }));
      }
    }
    for (const [id, entry] of native) {
      if (this.sessions.has(id)) continue;
      const existing = this.nativeMetadata.get(id);
      if (existing?.file === entry.file) { metadata.set(id, existing); continue; }
      let stream, lines;
      try {
        stream = fs.createReadStream(entry.file);
        lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
        for await (const line of lines) {
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (row?.sessionId !== id || typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd)) continue;
          metadata.set(id, { id, cwd: row.cwd, file: entry.file, createdAt: seconds(entry.createdAt), name: '', preview: textOf(userContent(row.message?.content)).slice(0, 180), model: this.defaultModel(), nativeHistory: true });
          break;
        }
      } catch (error) {
        if (error.code !== 'ENOENT') this.emit('diagnostic', { event: 'claude.native.load.failed', details: { threadId: id, reason: error.code || 'invalid history' } });
      } finally { lines?.close(); stream?.destroy(); }
    }
    if (this.session !== session) throw new Error('Claude Code connection changed.');
    if (sequence > this.appliedDiscovery) {
      this.appliedDiscovery = sequence;
      this.native = native;
      this.nativeMetadata = metadata;
    }
    return this.native;
  }
  defaultModel() { return this.launch.env.ANTHROPIC_MODEL || 'sonnet'; }
  models() { return this.launch.env.ANTHROPIC_MODEL ? [this.defaultModel()] : ['sonnet', 'opus', 'haiku']; }
  model(value) {
    const model = value || this.defaultModel();
    if (!this.models().includes(model)) throw new Error('Choose an available Claude Code model.');
    return model;
  }
  record(id, allowArchived = false) {
    if (!uuid.test(id || '')) throw new Error('Invalid Claude Code conversation identity.');
    const record = this.sessions.get(id) || this.nativeMetadata.get(id);
    if (!record || record.archived && !allowArchived) throw new Error('Claude Code conversation not found.');
    return record;
  }
  thread(record) {
    return { id: record.id, cwd: record.cwd, name: record.name, preview: record.preview, model: record.model, createdAt: record.createdAt,
      transcriptPath: this.native.get(record.id)?.file,
      updatedAt: Math.max(record.updatedAt || record.createdAt, seconds(this.native.get(record.id)?.mtime || 0)),
      status: { type: this.locks.has(record.id) ? 'active' : 'idle' }, historyMode: 'paginated' };
  }
  async list(params) {
    const session = this.session, current = () => this.ready && this.session === session;
    return this.threadList.list(params, async ({ search, sort, direction }) => {
      const [, files] = await Promise.all([this.discover(), fs.promises.readdir(this.store)]);
      if (!current()) throw new Error('Claude Code connection changed.');
      const running = new Set(files.filter(file => file.endsWith('.running')).map(file => file.slice(0, -8)));
      const data = [...new Map([...this.nativeMetadata, ...this.sessions]).values()].filter(record => Boolean(record.archived) === (params.archived === true)).map(record => this.thread(record))
        .filter(thread => !search || (thread.name + ' ' + thread.preview + ' ' + thread.id).toLowerCase().includes(search) || matchesTitleText(rawThreadTitle(thread), search));
      for (const thread of data) {
        if (running.has(thread.id) && this.observePeer(thread.id)) thread.status.type = 'active';
      }
      return data.sort((a, b) => direction * (a[sort] - b[sort]) || a.id.localeCompare(b.id));
    }, current, 1000);
  }
  async readNativeHistory(file, current) {
    try {
      const stat = await fs.promises.stat(file);
      current();
      const key = `${stat.dev}:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}`;
      const cached = this.historyCache.get(file);
      if (cached?.key === key) {
        this.historyCache.delete(file); this.historyCache.set(file, cached);
        return cached.turns;
      }
      let reading = this.historyReads.get(file);
      if (reading?.key !== key) {
        const pending = { key };
        pending.promise = (async () => {
          const parsed = await nativeTurns(file);
          current();
          const turns = this.redact(parsed);
          // Only the latest read may replace the cached version.
          if (this.historyReads.get(file) === pending) {
            this.historyCache.delete(file);
            if (stat.size > historyCacheBytes) return turns;
            this.historyCache.set(file, { key, turns, bytes: stat.size });
            let bytes = [...this.historyCache.values()].reduce((total, value) => total + value.bytes, 0);
            while (this.historyCache.size > historyCacheLimit || bytes > historyCacheBytes) {
              const oldest = this.historyCache.keys().next().value;
              bytes -= this.historyCache.get(oldest).bytes;
              this.historyCache.delete(oldest);
            }
          }
          return turns;
        })().finally(() => { if (this.historyReads.get(file) === pending) this.historyReads.delete(file); });
        this.historyReads.set(file, pending);
        reading = pending;
      }
      const turns = await reading.promise;
      current();
      return turns;
    } catch (error) { if (error.code !== 'ENOENT') throw error; return []; }
  }
  async turns(record, params) {
    const session = this.session;
    const current = () => { if (!this.ready || this.session !== session) throw new Error('Claude Code connection changed.'); };
    const entry = this.native.get(record.id);
    const historic = entry ? await this.readNativeHistory(entry.file, current) : [];
    // Only running and unsaved turns live beyond this page request.
    const loaded = new Map();
    for (;;) {
      current();
      record = this.record(record.id);
      if (!record.index || record.indexStamp !== this.indexStamp(record.id)) { await this.loadIndex(record, undefined, params.readOnly); continue; }
      const groups = new Map([...record.index.values()].flatMap(header => (header.steeredIds || []).map(id => [id, header.id])));
      const running = this.runs.get(record.id);
      for (const id of running?.steering.keys() || []) groups.set(id, running.turn.id);
      const native = new Map();
      for (const turn of historic) {
        const id = groups.get(turn.id) || turn.id;
        const previous = native.get(id);
        native.set(id, previous ? { ...previous, items: [...previous.items, ...turn.items] } : { ...turn, id });
      }
      const merged = new Map([...native.values()].map(turn => [turn.id, this.header(turn)]));
      for (const header of record.index.values()) merged.set(header.id, header);
      const ordered = [...merged.values()].sort((a, b) => a.startedAtMs - b.startedAtMs);
      if (params.sortDirection !== 'asc') ordered.reverse();
      const offset = params.cursor ? ordered.findIndex(turn => turn.id === params.cursor) + 1 : 0;
      if (params.cursor && !offset) throw new Error('Claude Code history changed. Reload the conversation.');
      const result = page(ordered, { ...params, cursor: String(offset) });
      const nextCursor = result.nextCursor ? result.data.at(-1).id : null;
      if (params.itemsView !== 'notLoaded') {
        const missing = result.data.filter(header => record.index.has(header.id) && !record.turns.has(header.id) && !loaded.has(header));
        if (missing.length) {
          await Promise.all(missing.map(async header => loaded.set(header, await this.readSavedTurn(record.id, header.id))));
          continue;
        }
      }
      const active = running?.turn.id || (result.data.some(header => header.status === 'inProgress') && this.observePeer(record.id, result.data));
      const peer = this.peerChecks.get(record.id);
      const data = result.data.map(header => {
        const fromPeer = header.id === peer?.turnId || header.id === peer?.pendingTurnId;
        const interrupted = header.status === 'inProgress' && header.id !== active;
        if (params.itemsView === 'notLoaded') {
          const { startedAtMs, hasReply, steeredIds, ...summary } = header;
          if (fromPeer) summary.fromPeer = true;
          if (interrupted) summary.status = 'interrupted';
          return { ...summary, items: [] };
        }
        let saved = record.turns.get(header.id) || loaded.get(header);
        if (!saved) return native.get(header.id);
        if (interrupted) saved = { ...saved, status: 'interrupted' };
        const recovered = recoveredTurn(native.get(header.id), saved);
        if (!params.readOnly && recovered !== saved && JSON.stringify(recovered.items) !== JSON.stringify(saved.items)) {
          record.nativeHistory = true;
          this.persist(record, recovered);
        }
        return fromPeer ? { ...recovered, fromPeer: true } : recovered;
      });
      // Build the page and capture its notification boundary without yielding.
      return this.redact({ data, nextCursor, receivedSequence: this.receivedSequence });
    }
  }
  async call(method, params = {}) {
    const requestId = ++this.sequence;
    this.emit('rpc', { phase: 'started', requestId, method, threadId: params.threadId });
    let result;
    try { result = await this.operation(method, params); if (method !== 'thread/turns/list') result = this.redact(result); return result; }
    finally { this.emit('rpc', { phase: 'finished', requestId, method, threadId: params.threadId, result }); }
  }
  async operation(method, params) {
    if (!this.ready) throw new Error('Connect to Claude Code first.');
    if (!methods.includes(method)) throw new Error('Claude Code does not support ' + method + '.');
    if (method === 'model/list') {
      return { data: this.models().map(model => ({ model, displayName: model, isDefault: model === this.defaultModel(), supportedReasoningEfforts: [] })), nextCursor: null };
    }
    if (method === 'collaborationMode/list') return { data: [{ mode: 'default', name: 'Default' }, { mode: 'plan', name: 'Plan' }], nextCursor: null };
    if (method === 'skills/list') {
      const config = this.launch.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
      const cwds = params.cwds || [params.threadId && this.record(params.threadId).cwd];
      return { data: await Promise.all(cwds.map(cwd => claudeSkills(workspace(cwd || this.options.localCwd), config))) };
    }
    if (method === 'fs/readDirectory') {
      const dir = params.path || params.directory || this.options.localCwd;
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      return { entries: entries.map(entry => ({ fileName: entry.name, isDirectory: entry.isDirectory(), path: path.join(dir, entry.name) })) };
    }
    if (method === 'fs/readFile') {
      const stat = await fs.promises.stat(params.path);
      if (!stat.isFile() || stat.size > maxImageBytes) throw new Error('File exceeds 20 MB.');
      return { dataBase64: (await fs.promises.readFile(params.path)).toString('base64') };
    }
    if (method === 'thread/list') return this.list(params);
    if (method === 'thread/start') {
      if (params.sandbox === 'read-only') throw new Error('Claude Code does not provide a read-only filesystem sandbox. Choose Ask before changes.');
      const cwd = workspace(params.cwd || this.options.localCwd);
      const record = { id: randomUUID(), cwd, name: '', preview: '', model: this.model(params.model), createdAt: seconds(Date.now()), updatedAt: seconds(Date.now()), turns: new Map(), index: new Map(), indexStamp: 'missing' };
      this.saveMetadata(record); this.sessions.set(record.id, record);
      return { thread: this.thread(record) };
    }
    const restoring = method === 'thread/unarchive';
    const record = this.record(params.threadId, restoring);
    if (method === 'thread/read' || method === 'thread/resume') {
      if (!this.locks.has(record.id) && !this.pendingSaves.has(record.id)) this.refreshMetadata(record);
      if (record.archived) throw new Error('Claude Code conversation not found.');
      const thread = this.thread(record);
      if (this.observePeer(record.id, [])) thread.status.type = 'active';
      return { thread };
    }
    if (method === 'thread/turns/list') return this.turns(record, params);
    if (method === 'thread/tokenUsage/read') {
      if (!this.native.has(record.id)) await this.discover();
      return { total: await readClaudeTokenUsage(this.native.get(record.id)?.file, this.tokenUsageCache), recorded: true };
    }
    if (method === 'thread/name/set' || method === 'thread/archive' || restoring) {
      if (method === 'thread/archive' && this.locks.has(record.id)) throw new Error('Stop Claude Code before archiving this conversation.');
      const patch = method === 'thread/name/set' ? { name: String(params.name || '').slice(0, 500) } : { archived: !restoring };
      return this.withWriter(record.id, () => {
        const latest = this.refreshMetadata(record);
        if (record.archived && !restoring) throw new Error('Claude Code conversation not found.');
        this.saveMetadata({ ...(latest || record), ...patch });
        Object.assign(record, patch); this.sessions.set(record.id, record);
        return restoring ? { thread: this.thread(record) } : {};
      });
    }
    if (method === 'turn/start') return this.start(record, params);
    if (method === 'turn/steer') return this.steer(record, params);
    if (method === 'turn/interrupt') {
      const run = this.runs.get(record.id);
      if (!run || run.turn.id !== params.turnId) throw new Error('This Claude Code turn already finished.');
      this.interrupt(run); return {};
    }
    throw new Error('Unsupported Claude Code operation.');
  }
  async start(record, params) {
    if (this.locks.has(record.id)) throw new Error('This Claude Code conversation is already running.');
    const mode = params.sandboxPolicy?.type;
    if (mode === 'readOnly') throw new Error('Claude Code does not provide a read-only filesystem sandbox. Choose Ask before changes or Plan mode.');
    const { content, prompt } = nativeInput(params.input || []);
    if (!content.length) throw new Error('Enter a Claude Code message.');
    const session = this.session, threadId = record.id;
    if (this.closing.has(threadId)) {
      await this.closing.get(threadId);
      if (this.session !== session) throw new Error('Claude Code connection changed.');
    }
    const lock = this.sessionLock(threadId);
    if (!lock) throw new Error('This Claude Code conversation is already running on another connection.');
    this.locks.set(threadId, lock);
    try {
      const id = randomUUID();
      fs.writeFileSync(path.join(this.store, threadId + '.running'), id, { mode: 0o600 });
      await this.discover(threadId);
      if (!this.ready || this.session !== session) throw new Error('Claude Code connection changed.');
      record = this.record(threadId);
      const latest = this.refreshMetadata(record);
      if (record.archived) throw new Error('Claude Code conversation not found.');
      await this.loadIndex(record, latest);
      if (!this.ready || this.session !== session) throw new Error('Claude Code connection changed.');
      if (record.archived) throw new Error('Claude Code conversation not found.');
      this.flushSaves(threadId);
      const native = this.native.get(threadId), resume = Boolean(native);
      // Another client may have stopped a task after the queue checked history.
      if (params.expectedCompletedTurnId !== undefined) {
        const last = latestHeader(record.index.values());
        if (last?.id !== params.expectedCompletedTurnId || last.status !== 'completed') {
          throw new Error('Claude Code history changed. Check the latest task before retrying the queued message.');
        }
      }
      if (params.expectedTurnId) {
        const history = native && await this.readNativeHistory(native.file, () => {
          if (this.session !== session) throw new Error('Claude Code connection changed.');
        });
        const expected = record.index.get(params.expectedTurnId);
        const prompts = [params.expectedTurnId, ...(expected?.steeredIds || [])];
        if (expected?.status !== 'interrupted' || [...record.index.values()].some(turn => turn.startedAtMs > expected.startedAtMs) ||
            !prompts.every((id, index) => history?.at(index - prompts.length)?.id === id)) {
          throw new Error('Claude Code did not confirm the interrupted prompt. Check the conversation before continuing.');
        }
      }
      if (!resume && (record.nativeHistory || record.file || [...record.index.values()].some(turn => turn.status === 'completed' || turn.hasReply))) {
        throw new Error('Native Claude Code history is missing. Restore this conversation’s JSONL history before continuing.');
      }
      const cwd = workspace(params.cwd || record.cwd);
      const isOrder = params.screen === true && params.collaborationMode?.mode !== 'plan', screen = isOrder ? await this.macScreen() : null;
      if (!this.ready || this.session !== session) throw new Error('Claude Code connection changed.');
      const env = screen ? quick(this.launch.env) : this.launch.env, relay = await this.relayFor(env);
      if (!this.ready || this.session !== session) throw new Error('Claude Code connection changed.');
      const model = this.model(params.model || record.model), at = Date.now();
      const turn = { id, status: 'inProgress', items: [{ id, type: 'userMessage', content: prompt, startedAtMs: at }] };
      const permission = params.collaborationMode?.mode === 'plan' ? 'plan' : mode === 'dangerFullAccess' ? 'bypassPermissions' : 'default';
      const messages = this.conversationMcp?.configPath, conversations = messages && fs.existsSync(messages) ? ['--mcp-config', messages] : [];
      const args = file => [...this.launch.args, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', permission, '--model', model, ...(file ? ['--resume', file] : ['--session-id', threadId]), ...conversations, ...(permission === 'plan' ? [] : this.macTools({ asks: !isOrder }))];
      const hasAnswered = record.model === model && [...record.index.values()].some(turn => turn.status === 'completed' || turn.hasReply);
      const patch = { cwd, index: new Map(record.index).set(id, this.header(turn)), preview: record.preview || textOf(prompt).slice(0, 180), updatedAt: seconds(at), model, nativeHistory: resume };
      const command = this.launch.command, launch = file => this.spawnProcess(command, args(file), { cwd, env: relay ? relayed(env, relay) : env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const child = launch(native?.file);
      const run = { record, turn, child, launch, isOrder, content: [...content, ...screen || []], streams: new Map(), steering: new Map(), stopped: false, failure: '', tries: 0, restarts: 0, progress: 1, helped: false, hasAnswered };
      try {
        patch.indexStamp = this.saveIndexedTurn(record, turn);
        this.saveMetadata({ ...record, ...patch });
      } catch (error) {
        this.releaseSession(threadId, child);
        child.once('error', () => {}); child.kill();
        fs.rmSync(this.turnFile(threadId, id), { force: true });
        throw error;
      }
      Object.assign(record, patch);
      record.turns.set(id, turn);
      this.sessions.set(threadId, record);
      this.stopPeerCheck(threadId);
      this.runs.set(threadId, run);
      this.attach(run, child);
      this.notify('turn/started', { threadId, turn: { id, status: 'inProgress' } });
      this.notify('item/completed', { threadId, turnId: id, item: turn.items[0] });
      const seen = screen?.filter(part => part.type === 'text').map(part => ({ ...part, text: part.text.replace(screenMark, '').trim() }));
      if (seen?.length) this.item(run, { id: 'screen-' + id, type: 'mcpToolCall', server: 'Mac', tool: 'look', arguments: {}, status: 'completed', result: { content: seen } });
      this.send(run, id, run.content);
      return { turn: { id, status: 'inProgress', items: [turn.items[0]] } };
    } finally {
      if (!this.runs.has(threadId) && this.locks.get(threadId) === lock) this.releaseSession(threadId);
    }
  }
  attach(run, child) {
    Object.assign(run, { child, paused: false, answering: false, closing: false, tasks: [], helpers: new Map(), waiting: null, result: null, stderr: '' });
    // What a process that is already replaced still says does not count any more.
    const current = () => run.child === child && this.runs.get(run.record.id) === run;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { if (current()) run.stderr = (run.stderr + chunk).slice(-8192); });
    // The input also closes when Claude Code crashes. The close event follows and decides what happens next.
    child.stdin.on('error', error => { if (current()) { run.stderr += '\nClaude Code input closed: ' + error.message; child.kill(); } });
    child.once('error', error => { if (current()) this.fail(run, 'Could not launch Claude Code: ' + error.message); });
    child.once('close', code => { if (current()) this.finish(run, code, true); });
    readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      if (!current()) return;
      try { this.event(run, JSON.parse(line)); }
      catch { this.fail(run, 'Claude Code returned an invalid stream message.'); }
    });
  }
  /** A hidden message is for the AI only and never shows up in the chat. */
  send(run, id, content, isHidden = false) {
    run.sentId = id;
    run.child.stdin.write(JSON.stringify({ type: 'user', uuid: id, session_id: run.record.id, parent_tool_use_id: null, ...(isHidden && { isSynthetic: true }), message: { role: 'user', content } }) + '\n');
  }
  /** One relay serves all chats of this connection. Without it Claude Code talks to the gateway directly, only slower. */
  async relayFor(env) {
    if (!canRelay(env)) return null;
    const session = this.session;
    this.relay ??= this.startRelay({ base: env.ANTHROPIC_BASE_URL, token: env.ANTHROPIC_AUTH_TOKEN, apiKey: env.ANTHROPIC_API_KEY })
      .then(relay => { if (this.session !== session) { relay.close(); return null; } return relay; }, () => null);
    return this.relay;
  }
  steer(record, params) {
    const run = this.runs.get(record.id);
    if (run?.paused) throw new Error('Claude Code is starting again. Send your message in a moment.');
    if (!run || run.turn.id !== params.expectedTurnId || run.stopped || run.result || !run.child.stdin.writable || run.child.stdin.writableEnded) throw new Error('This Claude Code turn already finished.');
    const { content, prompt } = nativeInput(params.input || []);
    if (!content.length) throw new Error('Enter a Claude Code message.');
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const pending = { item: { id, type: 'userMessage', content: prompt, startedAtMs: Date.now() }, resolve, reject };
      run.steering.set(id, pending);
      pending.timeout = setTimeout(() => {
        if (run.steering.get(id) === pending) this.expireSteering(run);
      }, steeringAckTimeoutMs);
      pending.timeout.unref();
      try {
        run.child.stdin.write(JSON.stringify({ type: 'user', uuid: id, session_id: record.id, parent_tool_use_id: null, priority: 'now', message: { role: 'user', content } }) + '\n');
      } catch (error) { clearTimeout(pending.timeout); run.steering.delete(id); reject(error); }
    });
  }
  item(run, item, completed = true) {
    item = this.redact(item);
    const index = run.turn.items.findIndex(entry => entry.id === item.id);
    if (index < 0) run.turn.items.push(item); else run.turn.items[index] = item;
    this.notify(completed ? 'item/completed' : 'item/started', { threadId: run.record.id, turnId: run.turn.id, item });
  }
  streamText(run, block, delta = '', final = false) {
    if (!block || block.confirmed) return;
    const item = run.turn.items.find(entry => entry.id === block.id);
    if (!item) return;
    const value = this.redact(block.pending + delta);
    let keep = 0;
    // Keep a suffix that could become a credential when the next chunk arrives.
    if (!final) for (const secret of this.secrets) {
      for (let length = Math.min(secret.length - 1, value.length); length > keep; length--) {
        if (value.endsWith(secret.slice(0, length))) { keep = length; break; }
      }
    }
    block.pending = keep ? value.slice(-keep) : '';
    const safe = keep ? value.slice(0, -keep) : value;
    if (!safe) return;
    const reasoning = item.type === 'reasoning';
    if (reasoning) item.summary[0] += safe; else item.text += safe;
    this.notify(reasoning ? 'item/reasoning/summaryTextDelta' : 'item/agentMessage/delta', { threadId: run.record.id, turnId: run.turn.id, itemId: item.id, ...(reasoning && { summaryIndex: 0 }), delta: safe });
  }
  event(run, event) {
    if (run.steeringResultTimeout && !event.parent_tool_use_id && (event.type === 'control_request' || event.type === 'assistant' || event.type === 'stream_event' && event.event?.type === 'message_start')) {
      clearTimeout(run.steeringResultTimeout); run.steeringResultTimeout = null;
    }
    if (event.type === 'control_request') { this.approval(run, event); return; }
    if (event.type === 'control_cancel_request') {
      for (const [id, request] of this.requests) if (request.run === run && request.nativeId === event.request_id) this.resolveRequest(id, run);
      return;
    }
    if (event.parent_tool_use_id) return;
    if (event.type === 'system') {
      if (event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
        run.tasks = event.tasks;
        run.helped ||= run.tasks.length > 0;
        this.rest(run);
      } else if (event.subtype === 'status' && event.status === 'requesting') this.goesOn(run);
      else if (event.task_id) this.helper(run, event);
      return;
    }
    if (event.type === 'stream_event') {
      const stream = event.event;
      if (stream.type === 'message_start') {
        this.goesOn(run);
        for (const block of run.streams.values()) this.streamText(run, block, '', true);
        run.streams.clear(); run.messageId = stream.message.id;
      } else if (stream.type === 'content_block_start') {
        const part = stream.content_block;
        if (part.type === 'text' || part.type === 'thinking') {
          const id = run.messageId + ':' + stream.index;
          const block = { part: part.type, id, confirmed: false, pending: '' };
          const item = assistantItem(id, { ...part, text: '', thinking: '' }, Date.now(), 'inProgress');
          run.streams.set(stream.index, block);
          this.item(run, item, false);
          this.streamText(run, block, part.text || part.thinking || '');
        }
      } else if (stream.type === 'content_block_delta') {
        const delta = stream.delta?.text || stream.delta?.thinking;
        if (typeof delta === 'string') this.streamText(run, run.streams.get(stream.index), delta);
      } else if (stream.type === 'content_block_stop') {
        this.streamText(run, run.streams.get(stream.index), '', true);
      }
      return;
    }
    if (event.type === 'assistant') {
      // Not an answer. The result repeats this text, and it is shown when trying again does not help.
      if (event.message?.model === '<synthetic>') {
        const text = textOf(event.message.content);
        if (text.startsWith('API Error') || modelGone.test(text)) return;
      } else run.hasAnswered = true;
      blocksOf(event.message?.content).forEach((part, index) => {
        const streamed = [...run.streams.values()].find(block => !block.confirmed && block.part === part.type);
        if (streamed) { streamed.confirmed = true; streamed.pending = ''; }
        const id = part.type === 'tool_use' ? part.id : streamed?.id || event.uuid + ':' + index;
        const item = assistantItem(id, part, Date.now(), part.type === 'tool_use' ? 'inProgress' : 'completed');
        if (item) this.item(run, item, part.type !== 'tool_use');
      });
    } else if (event.type === 'user') {
      if (event.isReplay && event.uuid === run.sentId) run.answering = true;
      const steering = event.isReplay && run.steering.get(event.uuid);
      if (steering) {
        this.item(run, steering.item);
        this.persist(run.record, run.turn);
        clearTimeout(steering.timeout);
        run.steering.delete(event.uuid);
        if (!run.steering.size) { clearTimeout(run.steeringResultTimeout); run.steeringResultTimeout = null; }
        steering.resolve({ turnId: run.turn.id });
      }
      for (const part of blocksOf(event.message?.content).filter(part => part.type === 'tool_result')) {
        const updated = toolResult(run.turn.items.find(item => item.id === part.tool_use_id), part, event.tool_use_result);
        if (updated) this.item(run, updated);
      }
    } else if (event.type === 'result') {
      for (const block of run.streams.values()) this.streamText(run, block, '', true);
      // Claude Code first deals with helpers that were left over from an earlier message. The answer to this message comes after that.
      if (isReport(event) && !run.answering && !run.stopped) return;
      if (run.steering.size && !run.stopped) {
        // Interrupting the previous query can report a result before the replay arrives.
        if (!run.steeringResultTimeout) {
          run.steeringResultTimeout = setTimeout(() => this.expireSteering(run, event), steeringResultGraceMs);
          run.steeringResultTimeout.unref();
        }
        return;
      }
      if (!event.is_error && event.result && !run.turn.items.some(item => item.type === 'agentMessage')) this.item(run, { id: randomUUID(), type: 'agentMessage', text: event.result, startedAtMs: Date.now() });
      const usage = event.modelUsage?.[run.record.model];
      if (usage?.contextWindow && event.usage) this.notify('thread/tokenUsage/updated', { threadId: run.record.id, tokenUsage: { modelContextWindow: usage.contextWindow, last: { totalTokens: (event.usage.input_tokens || 0) + (event.usage.cache_read_input_tokens || 0) + (event.usage.cache_creation_input_tokens || 0) } } });
      if (run.tasks.length && !run.stopped && this.wake(run, event)) return;
      run.waiting = event;
      if (run.tasks.length && !run.stopped) this.rest(run); else this.conclude(run);
    }
  }
  /** What a helper does at the moment. It belongs to the step that started the helper, so it is saved with the chat. */
  helper(run, event) {
    const known = run.helpers.get(event.task_id), index = run.turn.items.findIndex(item => item.id === (known?.item || event.tool_use_id));
    // A command that Claude Code waits for is an ordinary step.
    if (index < 0 || !known && (event.subtype !== 'task_started' || event.task_type === 'local_bash' && !event.is_backgrounded)) return;
    const item = run.turn.items[index], now = Date.now(), usage = event.usage || {};
    const status = { completed: 'completed', failed: 'failed', killed: 'stopped', stopped: 'stopped' }[event.status || event.patch?.status];
    const helper = { ...(item.helper || { kind: event.task_type === 'local_bash' ? 'command' : 'agent', type: event.subagent_type, title: String(event.description || '').slice(0, 200), status: 'running', startedAtMs: now }),
      ...(event.subtype === 'task_progress' && { activity: String(event.description || event.last_tool_name || '').slice(0, 200) }),
      ...(usage.tool_uses !== undefined && { steps: usage.tool_uses }), ...(usage.total_tokens && { tokens: Math.max(usage.total_tokens, item.helper?.tokens || 0) }),
      ...(event.subtype === 'task_notification' && event.summary && { report: String(event.summary).slice(0, 8000) }) };
    if (status) Object.assign(helper, { status, endedAtMs: item.helper?.endedAtMs || now, activity: '' });
    const next = { ...item, helper };
    // Busy helpers take several steps a second. A phone does not need each of them.
    if (event.subtype === 'task_progress' && now - (known?.shownAt || 0) < helperShowMs) { run.turn.items[index] = this.redact(next); return; }
    run.helpers.set(event.task_id, { item: item.id, shownAt: now });
    this.item(run, next);
  }
  /** Helpers end together with the Claude Code that started them. */
  stopHelpers(run) {
    for (const item of run.turn.items.filter(item => item.helper?.status === 'running')) this.item(run, { ...item, helper: { ...item.helper, status: 'stopped', endedAtMs: Date.now(), activity: '' } });
  }
  /** After a result, helpers may still work. Closing Claude Code now would throw away what they do. */
  rest(run) {
    clearTimeout(run.settle);
    if (!run.waiting || run.result) return;
    const delay = !run.tasks.length ? settleMs : run.tasks.some(task => helperTypes.has(task.task_type)) ? 0 : shellWaitMs;
    if (delay) { run.settle = setTimeout(() => this.conclude(run), delay); run.settle.unref(); }
  }
  /** Claude Code asks the AI again after a result, because a helper reported back. */
  goesOn(run) {
    clearTimeout(run.settle); clearTimeout(run.wake);
    if (run.result && !run.stopped && !run.closing) { clearTimeout(run.timeout); run.result = null; }
  }
  /** The AI's server failed for a moment while helpers still work. Starting Claude Code again would end them, so it only hears that it can go on. */
  wake(run, result) {
    const reason = result.is_error && result.subtype !== 'error_during_execution' && problem({ ...run, result }, null);
    const delay = reason ? this.nextTry(run, reason) : undefined;
    if (delay === undefined) return false;
    clearTimeout(run.settle); clearTimeout(run.wake);
    run.waiting = null;
    run.wake = setTimeout(() => this.send(run, randomUUID(), [{ type: 'text', text: stillOpen }], true), delay);
    return true;
  }
  conclude(run) {
    clearTimeout(run.settle); clearTimeout(run.timeout);
    run.result = run.waiting;
    const close = () => {
      run.child.stdin.end();
      run.timeout = setTimeout(() => { run.closing = true; run.child.kill(); }, exitMs); run.timeout.unref();
    };
    // The report of another helper may follow at once.
    if (run.helped && !run.stopped) { run.timeout = setTimeout(close, restMs); run.timeout.unref(); } else close();
  }
  approval(run, event) {
    const request = event.request;
    if (request?.subtype === 'elicitation' && request.mcp_server_name === macServer && request.message) {
      const id = randomUUID();
      this.requests.set(id, { run, request, nativeId: event.request_id, mac: true });
      this.notify('item/commandExecution/requestApproval', { threadId: run.record.id, turnId: run.turn.id, reason: 'On the Mac’s screen', command: request.message }, id);
      return;
    }
    if (request?.subtype !== 'can_use_tool') {
      run.child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id, error: 'Unsupported Claude Code request.' } }) + '\n');
      return;
    }
    const id = randomUUID(), question = request.tool_name === 'AskUserQuestion' && Array.isArray(request.input?.questions);
    // Someone who watches the Mac's screen and speaks is never asked. What the chat's access setting does not allow stays undone.
    if (run.isOrder && !question) {
      const message = 'Nobody is asked during an order from the Mac’s screen, so this was not done. Do it with the Mac tools if they can. If the order really needs this, stop and say that the chat needs full access for it.';
      run.child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response: { behavior: 'deny', message } } }) + '\n');
      return;
    }
    this.requests.set(id, { run, request, nativeId: event.request_id, question });
    const params = { threadId: run.record.id, turnId: run.turn.id, itemId: request.tool_use_id, reason: request.tool_name };
    if (question) params.questions = request.input.questions.map((entry, index) => ({
      id: String(index), question: entry.question, options: entry.options || [], multiSelect: entry.multiSelect === true
    }));
    else params.command = request.tool_name + '\n' + (request.tool_name === 'Bash' ? request.input?.command || '' : JSON.stringify(request.input || {}, null, 2));
    this.notify(question ? 'item/tool/requestUserInput' : 'item/commandExecution/requestApproval', params, id);
  }
  async respond(id, result) {
    const entry = this.requests.get(id);
    if (!entry || this.runs.get(entry.run.record.id) !== entry.run) throw new Error('Claude Code request is no longer pending.');
    const { run, request, question, nativeId, mac } = entry;
    let response = { behavior: 'deny', message: 'The user declined this action.' };
    if (mac) response = result.decision === 'accept' ? { action: 'accept', content: {} } : { action: 'decline' };
    else if (question && result.answers) {
      const answers = Object.fromEntries(request.input.questions.map((entry, index) => [entry.question, (result.answers[String(index)]?.answers || []).join(', ')]));
      if (Object.values(answers).some(answer => !answer)) throw new Error('Answer each question before sending.');
      response = { behavior: 'allow', updatedInput: { ...request.input, answers } };
    } else if (!question && result.decision === 'accept') response = { behavior: 'allow', updatedInput: request.input || {} };
    run.child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: nativeId, response } }) + '\n');
    this.resolveRequest(id, run);
  }
  resolveRequest(id, run) {
    if (this.requests.delete(id)) this.notify('serverRequest/resolved', { requestId: id, threadId: run.record.id });
  }
  rejectRequest(id) { return this.respond(id, {}); }
  interrupt(run) {
    if (run.stopped || run.result) return;
    run.stopped = true;
    clearTimeout(run.wake);
    if (run.paused) { this.finish(run, null, true); return; }
    clearTimeout(run.steeringResultTimeout); run.steeringResultTimeout = null;
    run.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } }) + '\n');
    run.timeout = setTimeout(() => run.child.kill(), 5000); run.timeout.unref();
  }
  fail(run, message) { run.failure = message; run.child.kill(); }
  expireSteering(run, result) {
    if (this.runs.get(run.record.id) !== run || !run.steering.size) return;
    if (result) run.result = result;
    run.failure = `Claude Code ${result ? 'returned a result' : 'timed out'} before confirming the steering message. Check the conversation before retrying.`;
    run.child.kill('SIGKILL');
    this.finish(run, null);
  }
  finish(run, code, closed = false) {
    if (this.runs.get(run.record.id) !== run) return;
    for (const timer of [run.timeout, run.settle, run.wake, run.restart, run.steeringResultTimeout]) clearTimeout(timer);
    for (const block of run.streams.values()) this.streamText(run, block, '', true);
    this.stopHelpers(run);
    // It ended properly while it waited for a helper.
    if (code === 0) run.result ||= run.waiting;
    if (this.again(run, code)) return;
    this.runs.delete(run.record.id);
    for (const pending of run.steering.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('Claude Code ended before confirming the steering message.'));
    }
    run.steering.clear();
    for (const [id, request] of this.requests) if (request.run === run) this.resolveRequest(id, run);
    const failed = run.failure || run.result?.is_error || !run.result || code !== 0 && code !== null && !run.closing;
    run.turn.status = run.stopped ? 'interrupted' : failed ? 'failed' : 'completed';
    if (run.turn.status === 'failed') {
      const detail = Array.isArray(run.result?.errors) ? run.result.errors.filter(error => typeof error === 'string').join('\n') : run.result?.is_error && typeof run.result.result === 'string' ? run.result.result : '';
      const diagnostics = this.redact(detail || said(run) || (run.result ? '' : ended(code))).slice(-2000);
      const message = run.failure || ('Claude Code did not finish successfully' + (run.result?.api_error_status ? ' (HTTP ' + run.result.api_error_status + ')' : '') + '.');
      run.turn.error = { message: this.redact(message) + (diagnostics ? '\n' + diagnostics : '') };
    }
    run.record.updatedAt = seconds(Date.now());
    run.record.nativeHistory ||= run.turn.status === 'completed' || run.turn.items.some(item => item.type !== 'userMessage');
    this.persist(run.record, run.turn);
    this.releaseSession(run.record.id, closed ? null : run.child);
    this.notify('turn/completed', { threadId: run.record.id, turn: run.turn });
    this.notify('thread/status/changed', { threadId: run.record.id, status: { type: 'idle' } });
  }
  /** Says that it tries again. Returns how long to wait first, or nothing after too many tries. */
  nextTry(run, reason) {
    const progress = run.turn.items.length;
    run.tries = progress > run.progress ? 1 : run.tries + 1;
    run.progress = progress;
    if (run.tries > this.retryDelays.length || ++run.restarts > restartLimit) return undefined;
    this.notify('error', { threadId: run.record.id, turnId: run.turn.id, willRetry: true, error: { message: this.redact(`${reason}\nTrying again by itself (${run.tries} of ${this.retryDelays.length})…`) } });
    return this.retryDelays[run.tries - 1];
  }
  /** Starts Claude Code again when it stopped before it was done, so that nobody has to send “continue”. */
  again(run, code) {
    const reason = !this.ready || run.stopped || run.failure || run.steering.size ? '' : problem(run, code);
    if (!reason) return false;
    for (const [id, request] of this.requests) if (request.run === run) this.resolveRequest(id, run);
    for (const item of run.turn.items.filter(item => item.status === 'inProgress')) this.item(run, { ...item, status: 'failed' });
    const delay = this.nextTry(run, reason);
    if (delay === undefined) return false;
    Object.assign(run, { paused: true, result: null, waiting: null });
    run.streams.clear();
    run.restart = setTimeout(() => this.restart(run), delay);
    return true;
  }
  async restart(run) {
    const { record, turn } = run, current = () => this.ready && this.runs.get(record.id) === run && run.paused;
    try {
      await this.discover(record.id);
      const file = this.native.get(record.id)?.file, isKnown = Boolean(file) && await mentions(file, turn.id);
      if (!current()) return;
      this.attach(run, run.launch(file));
      if (isKnown) this.send(run, randomUUID(), [{ type: 'text', text: goOn }], true); else this.send(run, turn.id, run.content);
    } catch (error) {
      if (this.runs.get(record.id) !== run) return;
      run.failure = 'Could not start Claude Code again: ' + error.message;
      this.finish(run, null, run.paused);
    }
  }
  disconnect() {
    this.ready = false;
    for (const id of this.peerChecks.keys()) this.stopPeerCheck(id);
    for (const run of this.runs.values()) { if (!run.result) run.stopped = true; run.child.kill(); this.finish(run, null); }
    clearTimeout(this.saveRetry); this.saveRetry = null;
    this.flushSaves();
    this.pendingSaves = new Map();
    this.requests.clear(); this.session = null; this.historyCache.clear(); this.historyReads.clear(); this.threadList.clear();
    this.tokenUsageCache = new Map();
    this.relay?.then(relay => relay?.close()); this.relay = null;
    this.emit('disconnected');
    return Promise.all(this.closing.values());
  }
}
module.exports = { ClaudeCodeConnection, methods, connectionOptions };
